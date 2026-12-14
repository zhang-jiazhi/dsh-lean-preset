import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as normalizerPlugin from '../tool-call-normalizer.mjs'
import * as routerPlugin from '../subagent-model-router.mjs'
import {
  buildPriorityChain,
  classifyFailoverError,
  normalizeConfig,
  parsePriorityEntry,
  resolveConfiguredEffort,
  resolveSupportedEffort,
  routeKey,
  RouteHealthTracker,
} from '../subagent-model-router.mjs'
import {
  runtime,
  mountAgentLoopTestDependencies,
  mountAgentLoopTestHarness,
} from './runtime-helper.mjs'

const { Context } = await runtime('@deepseek-ai/cordis')
const { createScope, bindScopeParent, scopeOf } = await runtime('@deepseek-ai/dsh-scope')
const { LlmAdapter, LlmError, resolveRetryPolicy } = await runtime('@deepseek-ai/dsh-llm')
const llmRetryMod = await runtime('@deepseek-ai/dsh-llm-retry')
const { default: SubagentRuntime } = await runtime('@deepseek-ai/dsh-subagent')
const spawnProviderMod = await runtime('@deepseek-ai/dsh-subagent-spawn-in-process')
const forkProviderMod = await runtime('@deepseek-ai/dsh-subagent-fork-in-process')
const toolSubagentMod = await runtime('@deepseek-ai/dsh-tool-subagent')
const modelSelectionMod = await runtime('@deepseek-ai/dsh-tool-subagent/model-selection-settings')
const persistenceMod = await runtime('@deepseek-ai/dsh-session-persistence-jsonl')

// ── Unit tests ────────────────────────────────────────────────────────────────

test('parsePriorityEntry preserves model ids that contain slashes', () => {
  assert.deepEqual(
    parsePriorityEntry('cliproxyapi/cline-pass/deepseek-v4.1-flash-1017'),
    { provider: 'cliproxyapi', model: 'cline-pass/deepseek-v4.1-flash-1017' },
  )
  assert.deepEqual(
    parsePriorityEntry({ provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash' }),
    { provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash' },
  )
  assert.equal(parsePriorityEntry('invalid-without-slash'), undefined)
  assert.equal(parsePriorityEntry('/missing-provider'), undefined)
  assert.equal(parsePriorityEntry('missing-model/'), undefined)
})

test('buildPriorityChain puts defaultModel first, adopts allowedModels when default is unset, and scopes priorityOrder', () => {
  const r1 = { provider: 'cliproxyapi', model: 'cline-pass/deepseek-v4.1-flash-1017' }
  const r2 = { provider: 'cliproxyapi', model: 'gemini-4-hydrogen-xhigh' }
  const r3 = { provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash' }

  // Default unset + allowedModels enabled: allowedModels take effect in order.
  const noDefault = buildPriorityChain({ defaultRoute: undefined, allowedRoutes: [r1, r2, r3] })
  assert.deepEqual(noDefault.routes, [r1, r2, r3])
  assert.equal(noDefault.defaultKey, undefined)
  assert.equal(noDefault.allowedKeys.size, 3)

  // Default set + allowedModels enabled: defaultModel is #1, deduplicated against allowedModels.
  const withDefault = buildPriorityChain({ defaultRoute: r3, allowedRoutes: [r1, r2, r3] })
  assert.deepEqual(withDefault.routes, [r3, r1, r2])
  assert.equal(withDefault.defaultKey, routeKey(r3))

  // priorityOrder reorders ONLY authorized allowedModels, keeps UI defaultModel #1, ignores unlisted routes.
  const reordered = buildPriorityChain({
    defaultRoute: r2,
    allowedRoutes: [r1, r2, r3],
    priorityOrder: ['unauthorized/secret', 'workbuddy-relay/cn:deepseek-v4.1-flash', 'cliproxyapi/cline-pass/deepseek-v4.1-flash-1017'],
  })
  assert.deepEqual(reordered.routes, [r2, r3, r1])

  // Disabled and no default: empty chain (no-op).
  const empty = buildPriorityChain({ defaultRoute: undefined, allowedRoutes: undefined })
  assert.deepEqual(empty.routes, [])
})

test('classifyFailoverError catches concurrency/rate-limit/quota/transient and excludes context/abort/tool-arg errors', () => {
  // Exact production error from session-5252cee9
  assert.deepEqual(
    classifyFailoverError({ code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later' }),
    { eligible: true, category: 'rate-limit' },
  )
  assert.deepEqual(
    classifyFailoverError({ code: 'RATE_LIMIT', message: 'Too many requests', providerRetryAfterMs: 20_000 }),
    { eligible: true, category: 'rate-limit', retryAfterMs: 20_000 },
  )
  assert.deepEqual(classifyFailoverError({ code: 'QUOTA', message: 'Insufficient balance' }), { eligible: true, category: 'quota-auth' })
  assert.deepEqual(classifyFailoverError({ code: 'UNKNOWN_MODEL', message: 'model not found' }), { eligible: true, category: 'quota-auth' })
  assert.deepEqual(classifyFailoverError({ code: 'TIMEOUT', message: 'request timed out' }), { eligible: true, category: 'transient' })
  assert.deepEqual(classifyFailoverError({ code: 'PI_AI_ERROR', message: '502 Bad Gateway' }), { eligible: true, category: 'transient' })

  // Must NOT trigger failover (compaction / cancellation / model-fixable errors).
  for (const failure of [
    { code: 'ABORTED', message: 'aborted' },
    { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context length exceeded' },
    { code: 'PI_AI_ERROR', message: 'This model maximum context length is 128000 tokens' },
    { code: 'IMAGE_OFFLOAD_REQUIRED', message: 'offload 1 image' },
    { code: 'CONTENT_REFUSED', message: 'refused' },
    { code: 'INVALID_TOOL_ARGUMENTS', message: 'bad json' },
  ]) {
    assert.equal(classifyFailoverError(failure).eligible, false, `must not failover on ${JSON.stringify(failure)}`)
  }
})

test('RouteHealthTracker cools failed routes, resists stale in-flight recovery, and avoids all-cooling deadlock', async () => {
  let clock = 1_000_000
  const tracker = new RouteHealthTracker({
    now: () => clock,
    rateLimitCooldownMs: 30_000,
    maxCooldownMs: 120_000,
    preflightOkTtlMs: 10_000,
    preflightErrorTtlMs: 20_000,
  })
  const r1 = { provider: 'p1', model: 'm1' }
  const r2 = { provider: 'p2', model: 'm2' }
  const r3 = { provider: 'p3', model: 'm3' }

  // Record failure on r1 at t=1_000_000 (cooldown until 1_030_000).
  tracker.recordFailure(r1, { eligible: true, category: 'rate-limit' })
  assert.deepEqual(tracker.orderCandidates([r1, r2, r3]).ordered, [r2, r3, r1])

  // An earlier in-flight request that started BEFORE t=1_000_000 must NOT clear the cooldown.
  tracker.recordSuccess(r1, 999_500, 1_005_000)
  assert.equal(tracker.isCooling(r1, 1_005_000), true)

  // A request started AFTER the failure DOES clear cooldown.
  tracker.recordSuccess(r1, 1_001_000, 1_006_000)
  assert.equal(tracker.isCooling(r1, 1_006_000), false)

  // All routes cooling: earliest cooldown expiry goes first (no deadlock).
  clock = 2_000_000
  tracker.recordFailure(r1, { eligible: true, category: 'rate-limit', retryAfterMs: 60_000 })
  tracker.recordFailure(r2, { eligible: true, category: 'rate-limit', retryAfterMs: 15_000 })
  tracker.recordFailure(r3, { eligible: true, category: 'rate-limit', retryAfterMs: 30_000 })
  assert.deepEqual(tracker.orderCandidates([r1, r2, r3]).ordered, [r2, r3, r1])

  // Cooldown expiry restores strict priority order.
  clock = 2_070_000
  assert.deepEqual(tracker.orderCandidates([r1, r2, r3]).ordered, [r1, r2, r3])

  // Preflight cache deduplicates and invalidates cleanly.
  let resolves = 0
  const fakeLlm = {
    async resolveCallConfig({ provider, model }) {
      resolves += 1
      if (model === 'missing') throw new LlmError('unknown model', 'UNKNOWN_MODEL')
      return { provider, model }
    },
  }
  const [a, b] = await Promise.all([
    tracker.checkPreflight(fakeLlm, r1),
    tracker.checkPreflight(fakeLlm, r1),
  ])
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(resolves, 1)
  const miss = await tracker.checkPreflight(fakeLlm, { provider: 'p1', model: 'missing' })
  assert.equal(miss.ok, false)
  assert.equal(miss.code, 'UNKNOWN_MODEL')
  tracker.invalidatePreflight()
  await tracker.checkPreflight(fakeLlm, r1)
  assert.equal(resolves, 3)
})

// ── Real-SDK End-to-End Integration Harness ───────────────────────────────────

class ScriptedAdapter extends LlmAdapter {
  constructor(providerId, models, handler, retryPolicy, reasoningByModel = {}, extraMetaByModel = {}) {
    super()
    this.providerId = providerId
    this.models = models
    this.handler = handler
    this.retryPolicy = retryPolicy
    this.reasoningByModel = reasoningByModel
    this.extraMetaByModel = extraMetaByModel
    this.calls = []
    this.resolveModelCalls = 0
  }

  async listModels() {
    return this.models.map(id => ({ id, name: id }))
  }

  providerRetryPolicy() {
    return this.retryPolicy ? resolveRetryPolicy(this.retryPolicy, `test.${this.providerId}`) : undefined
  }

  async resolveModel(provider, model) {
    this.resolveModelCalls += 1
    if (!this.models.includes(model)) {
      throw new LlmError(`unknown model "${model}" for provider "${this.providerId}"`, 'UNKNOWN_MODEL')
    }
    const efforts = this.reasoningByModel[model]
    const extra = this.extraMetaByModel[model] ?? {}
    return {
      provider,
      id: model,
      name: model,
      ...(Array.isArray(efforts) && efforts.length > 0
        ? {
            reasoning: {
              efforts: efforts.map(id => ({ id, name: id })),
              ...(extra.defaultEffort !== undefined ? { defaultEffort: extra.defaultEffort } : {}),
            },
          }
        : {}),
      ...(extra.contextWindow !== undefined ? { context: { contextWindow: extra.contextWindow } } : {}),
    }
  }

  async *stream(options) {
    const callIndex = this.calls.length + 1
    this.calls.push({
      provider: options.provider,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
      sessionId: options.sessionId,
      messageCount: options.messages.length,
    })
    const action = await this.handler(options, callIndex)
    if (action.kind === 'error') {
      yield { type: 'finish', reason: { kind: 'error', failure: action.failure } }
      return
    }
    if (action.kind === 'tool-calls') {
      for (let i = 0; i < action.calls.length; i++) {
        const c = action.calls[i]
        const block = {
          type: 'tool-call',
          id: c.callId ?? `call-${callIndex}-${i}`,
          name: c.toolName,
          arguments: JSON.stringify(c.args ?? {}),
        }
        yield { type: 'block-start', index: i, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: i, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index: i, block }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    if (action.kind === 'tool-call') {
      const block = {
        type: 'tool-call',
        id: action.callId ?? `call-${callIndex}`,
        name: action.toolName,
        arguments: JSON.stringify(action.args ?? {}),
      }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const text = action.text ?? 'ok'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function createSubagentHarness(t, {
  settings = { enabled: true, allowedModels: [] },
  routerConfig = {},
  adapters = [],
  includeRetry = true,
  extraTools = [],
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lean-subagent-router-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('workingDirectory', {
    ensure: async () => dir,
    set: async () => {},
  })
  await ctx.plugin(persistenceMod.default ?? persistenceMod, { root: dir })
  await ctx.plugin(SubagentRuntime, { maxDepth: 2, maxActiveSubagents: 8 })
  await ctx.plugin(spawnProviderMod, { providerName: 'spawn' })
  await ctx.plugin(forkProviderMod, { providerName: 'fork' })

  // Mount SubagentModelSelectionConfig; strip defaultModel on alpha.1 if unsupported.
  const ModelSelectionPlugin = modelSelectionMod.default ?? modelSelectionMod.SubagentModelSelectionConfig
  const supportsDefaultModel = typeof ModelSelectionPlugin.prototype?.defaultRoute === 'function'
  const effectiveSettings = supportsDefaultModel
    ? settings
    : { enabled: settings.enabled ?? false, allowedModels: settings.allowedModels ?? [] }
  await ctx.plugin(ModelSelectionPlugin, effectiveSettings)

  if (includeRetry) {
    await ctx.plugin(llmRetryMod, {})
  }

  for (const tool of extraTools) {
    ctx.tools.register(tool)
  }

  // Mount normalizer + router BEFORE delegation tools (matching lean.patch.yml order).
  await ctx.plugin({ name: normalizerPlugin.name, inject: normalizerPlugin.inject, apply: normalizerPlugin.apply }, {})
  await ctx.plugin({ name: routerPlugin.name, inject: routerPlugin.inject, apply: routerPlugin.apply }, routerConfig)

  await ctx.plugin(toolSubagentMod, {
    provider: 'spawn',
    toolName: 'subagent',
    modelSelection: true,
    modelDiscovery: true,
    maxDepth: 2,
  })
  await ctx.plugin(toolSubagentMod, {
    provider: 'fork',
    toolName: 'subagent_fork',
    modelSelection: true,
    modelDiscovery: false,
    maxDepth: 2,
  })

  for (const adapter of adapters) {
    ctx.llm.registerAdapter([adapter.providerId], adapter)
  }

  const loop = await mountAgentLoopTestHarness(ctx)
  return { ctx, loop, dir, supportsDefaultModel }
}

const userPrompt = (id, text) => ({
  id,
  role: 'user',
  source: { kind: 'user' },
  content: [{ type: 'text', text }],
})

async function waitForSubagentsAndParent(ctx, parent) {
  await parent.whenIdle()
  while (await ctx.subagents.waitForTreeWork(parent)) {
    await parent.whenIdle()
  }
  await parent.whenIdle()
}

function parentSettlementTexts(parent) {
  return parent.session
    .snapshotEvents()
    .filter(e => e.type === 'user/message' && e.data?.source?.kind === 'subagent-settled')
    .map(e => e.data.content.filter(b => b.type === 'text').map(b => b.text).join('\n'))
}

test('real SDK: omitted subagent call adopts checked allowedModels, skips stale index-0 model, and avoids concurrency-limited parent', async t => {
  const parentAdapter = new ScriptedAdapter('parent-limited', ['gpt-6.1-sol'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'inspect repo', prompt: 'Inspect and summarize.' },
      }
    }
    return { kind: 'text', text: 'parent integrated child result' }
  })
  // cliproxyapi ONLY registers gemini-4-hydrogen-xhigh (cline-pass/deepseek-v4.1-flash-1017 is stale/unavailable!)
  const cliproxyAdapter = new ScriptedAdapter('cliproxyapi', ['gemini-4-hydrogen-xhigh'], () => ({
    kind: 'text',
    text: 'child done on gemini-4-hydrogen-xhigh',
  }))
  const relayAdapter = new ScriptedAdapter('workbuddy-relay', ['cn:deepseek-v4.1-flash'], () => ({
    kind: 'text',
    text: 'child done on workbuddy-relay',
  }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'cliproxyapi', model: 'cline-pass/deepseek-v4.1-flash-1017' },
        { provider: 'cliproxyapi', model: 'gemini-4-hydrogen-xhigh' },
        { provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash' },
      ],
    },
    adapters: [parentAdapter, cliproxyAdapter, relayAdapter],
  })

  const parent = await loop.create('parent-adopt', { provider: 'parent-limited', model: 'gpt-6.1-sol' })
  parent.followup(userPrompt('u1', 'delegate a task'))
  await waitForSubagentsAndParent(ctx, parent)

  // Parent ran Turn 1 (calling subagent) and Turn 2 (receiving settlement), NEVER called by child.
  assert.equal(parentAdapter.calls.every(c => c.sessionId === parent.id), true)
  assert.equal(cliproxyAdapter.calls.length, 1)
  assert.equal(cliproxyAdapter.calls[0].model, 'gemini-4-hydrogen-xhigh')
  assert.equal(relayAdapter.calls.length, 0)

  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 1)
  assert.match(settlements[0], /child done on gemini-4-hydrogen-xhigh/)
})

test('real SDK: in-flight failover on gateway_concurrency_limit switches to Priority #2 transparently and bypasses retry backoff', async t => {
  const parentAdapter = new ScriptedAdapter('parent-limited', ['gpt-6.1-sol'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'first child', prompt: 'Compute answer 1.' },
      }
    }
    if (n === 2) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'second child', prompt: 'Compute answer 2.' },
      }
    }
    return { kind: 'text', text: 'all done' }
  })

  // prio1 has a slow retryPolicy, yet fails with gateway_concurrency_limit.
  // Router must fail over immediately (1 call only) and cool prio1 so child #2 goes straight to prio2.
  const prio1Adapter = new ScriptedAdapter(
    'prio1',
    ['m1'],
    () => ({
      kind: 'error',
      failure: {
        code: 'PI_AI_ERROR',
        message: 'gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later',
      },
    }),
    { mode: 'normal', maxRetries: 4, retryableCodes: ['RATE_LIMIT', 'PI_AI_ERROR'], backoff: { initialDelayMs: 5000, maxDelayMs: 10000, jitterRatio: 0 } },
  )
  const prio2Adapter = new ScriptedAdapter('prio2', ['m2'], (_opts, n) => ({
    kind: 'text',
    text: `prio2 completed call #${n}`,
  }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'prio1', model: 'm1' },
        { provider: 'prio2', model: 'm2' },
      ],
    },
    routerConfig: { rateLimitCooldownMs: 60_000 },
    adapters: [parentAdapter, prio1Adapter, prio2Adapter],
  })

  const startedAt = Date.now()
  const parent = await loop.create('parent-failover', { provider: 'parent-limited', model: 'gpt-6.1-sol' })
  parent.followup(userPrompt('u1', 'run two delegations'))
  await waitForSubagentsAndParent(ctx, parent)
  const elapsedMs = Date.now() - startedAt

  // Did NOT sit through prio1's 5s+ retry backoff.
  assert.ok(elapsedMs < 4000, `expected fast failover without retry backoff, took ${elapsedMs}ms`)
  // Child 1 tried prio1 once -> failed over to prio2; Child 2 skipped cooling prio1 and went directly to prio2!
  assert.equal(prio1Adapter.calls.length, 1)
  assert.equal(prio2Adapter.calls.length, 2)

  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 2)
  const joined = settlements.join('\n')
  assert.match(joined, /prio2 completed call #1/)
  assert.match(joined, /prio2 completed call #2/)
  assert.doesNotMatch(joined, /failed before it finished/i)
})

test('real SDK: 3-model cascading failover (prio1 concurrency -> prio2 429 -> prio3 success)', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'cascade task', prompt: 'Do cascade work.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })
  const prio1 = new ScriptedAdapter('p1', ['m1'], () => ({
    kind: 'error',
    failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: Concurrency limit exceeded' },
  }))
  const prio2 = new ScriptedAdapter('p2', ['m2'], () => ({
    kind: 'error',
    failure: { code: 'RATE_LIMIT', message: '429 Too Many Requests' },
  }))
  const prio3 = new ScriptedAdapter('p3', ['m3'], () => ({
    kind: 'text',
    text: 'rescued by prio3',
  }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
      ],
    },
    adapters: [parentAdapter, prio1, prio2, prio3],
  })

  const parent = await loop.create('parent-cascade', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'cascade'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(prio1.calls.length, 1)
  assert.equal(prio2.calls.length, 1)
  assert.equal(prio3.calls.length, 1)
  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 1)
  assert.match(settlements[0], /rescued by prio3/)
})

test('real SDK: mid-task failover preserves prior tool call results without re-running completed tool', async t => {
  let echoRuns = 0
  const echoTool = {
    name: 'echo_once',
    description: 'echo once',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { echoed: { type: 'string' } }, additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.echoed }],
    },
    execute: async args => {
      echoRuns += 1
      return { echoed: `echo:${args.value}` }
    },
  }

  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'mid-task test', prompt: 'Call echo_once then report.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })
  // prio1 succeeds on Step 1 (tool call), then fails on Step 2 with RATE_LIMIT.
  const prio1 = new ScriptedAdapter('p1', ['m1'], (_opts, n) => {
    if (n === 1) return { kind: 'tool-call', toolName: 'echo_once', args: { value: 'hello' } }
    return { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 mid-task' } }
  })
  const prio2 = new ScriptedAdapter('p2', ['m2'], options => {
    const hasToolResult = options.messages.some(m => m.role === 'tool')
    return { kind: 'text', text: hasToolResult ? 'continued from tool result' : 'lost tool result' }
  })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    extraTools: [echoTool],
    adapters: [parentAdapter, prio1, prio2],
  })

  const parent = await loop.create('parent-midtask', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'run midtask'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(echoRuns, 1)
  assert.equal(prio1.calls.length, 2)
  assert.equal(prio2.calls.length, 1)
  assert.match(parentSettlementTexts(parent)[0], /continued from tool result/)
})

test('real SDK: final fallback route delegates to dsh-llm-retry and stops cleanly without infinite loop', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'exhausted test', prompt: 'Try all routes.' },
      }
    }
    return { kind: 'text', text: 'handled error' }
  })
  const prio1 = new ScriptedAdapter('p1', ['m1'], () => ({
    kind: 'error',
    failure: { code: 'RATE_LIMIT', message: '429 on p1' },
  }))
  const prio2 = new ScriptedAdapter(
    'p2',
    ['m2'],
    () => ({ kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 on p2' } }),
    { mode: 'normal', maxRetries: 1, retryableCodes: ['RATE_LIMIT'], backoff: { initialDelayMs: 5, maxDelayMs: 10, jitterRatio: 0 } },
  )

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    adapters: [parentAdapter, prio1, prio2],
  })

  const parent = await loop.create('parent-exhausted', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'exhaust all'))
  await waitForSubagentsAndParent(ctx, parent)

  // prio1 failed fast (1 call); prio2 (last route) ran 1 initial + 1 dsh-llm-retry = 2 calls, then settled as error.
  assert.equal(prio1.calls.length, 1)
  assert.equal(prio2.calls.length, 2)
  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 1)
  assert.match(settlements[0], /failed before it finished/i)
})

test('real SDK: subagent_fork adopts priority route and explicit provider/model override is preserved', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent_fork',
        args: { description: 'fork child', prompt: 'Continue in fork.' },
      }
    }
    if (n === 2) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'explicit child', prompt: 'Use p2 explicitly.', provider: 'p2', model: 'm2' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })
  const prio1 = new ScriptedAdapter('p1', ['m1'], () => ({ kind: 'text', text: 'fork ran on p1' }))
  const prio2 = new ScriptedAdapter('p2', ['m2'], () => ({ kind: 'text', text: 'explicit ran on p2' }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    adapters: [parentAdapter, prio1, prio2],
  })

  const parent = await loop.create('parent-fork-explicit', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'fork and explicit'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(prio1.calls.length, 1)
  assert.equal(prio2.calls.length, 1)
  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 2)
  const joined = settlements.join('\n')
  assert.match(joined, /fork ran on p1/)
  assert.match(joined, /explicit ran on p2/)
})

test('real SDK: root agent errors are never hijacked and all-unavailable preflight returns clean tool error', async t => {
  const rootFailsAdapter = new ScriptedAdapter('parent-p', ['pm'], () => ({
    kind: 'error',
    failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: root hit concurrency' },
  }))
  const subAdapter = new ScriptedAdapter('p1', ['m1'], () => ({ kind: 'text', text: 'should not run for root' }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [{ provider: 'p1', model: 'm1' }],
    },
    includeRetry: false,
    adapters: [rootFailsAdapter, subAdapter],
  })

  const root = await loop.create('root-isolated', { provider: 'parent-p', model: 'pm' })
  root.followup(userPrompt('u1', 'hello root'))
  await root.whenIdle()

  assert.equal(rootFailsAdapter.calls.length, 1)
  assert.equal(subAdapter.calls.length, 0)
  assert.deepEqual(root.model.current(), { provider: 'parent-p', model: 'pm' })

  // Also test all-unavailable preflight returns clean tool error without silently using parent model.
  const toolResult = await ctx.tools.execute({
    calls: [{ id: 'c1', name: 'subagent', arguments: JSON.stringify({ description: 'x', prompt: 'y' }) }],
    agent: root,
    signal: new AbortController().signal,
  })
  // Here p1/m1 IS registered so it would succeed; test against a harness with ONLY missing models below.
  assert.equal(toolResult.results[0].result.isError, false)
  await waitForSubagentsAndParent(ctx, root)
})

test('real SDK: all configured subagent models unavailable fails cleanly without falling back to parent model', async t => {
  const parentAdapter = new ScriptedAdapter('parent-limited', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'broken routes', prompt: 'Try spawning.' },
      }
    }
    return { kind: 'text', text: 'saw error cleanly' }
  })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [{ provider: 'ghost-provider', model: 'ghost-model' }],
    },
    adapters: [parentAdapter],
  })

  const parent = await loop.create('parent-unavail', { provider: 'parent-limited', model: 'pm' })
  parent.followup(userPrompt('u1', 'spawn broken'))
  await waitForSubagentsAndParent(ctx, parent)

  // Only parent turns ran; no child was created on parent-limited!
  assert.equal(parentAdapter.calls.every(c => c.sessionId === parent.id), true)
  const toolResultEvent = parent.session.snapshotEvents().find(e => e.type === 'tool/result')
  assert.ok(toolResultEvent)
  assert.equal(toolResultEvent.data.message.isError, true)
  assert.match(toolResultEvent.data.message.content[0].text, /All configured subagent models failed preflight/)
  assert.match(toolResultEvent.data.message.content[0].text, /ghost-provider\/ghost-model/)
})

test('real SDK: disabled subagent model selection (no defaultModel) is a complete no-op and inherits parent', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (opts, n) => {
    if (opts.sessionId === 'parent-noop' && n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'inherit', prompt: 'Inherit parent.' },
      }
    }
    if (opts.sessionId !== 'parent-noop') {
      return { kind: 'text', text: 'child inherited parent-p/pm' }
    }
    return { kind: 'text', text: 'parent done' }
  })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: { enabled: false, allowedModels: [] },
    adapters: [parentAdapter],
  })

  const parent = await loop.create('parent-noop', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'inherit test'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(parentAdapter.calls.some(c => c.sessionId !== 'parent-noop'), true)
  assert.match(parentSettlementTexts(parent)[0], /child inherited parent-p\/pm/)
})

test('real SDK: defaultModel outside allowedModels works cleanly without MODEL_ROUTE_NOT_ALLOWED (alpha.3)', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'default only', prompt: 'Run on defaultModel.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })
  const defaultAdapter = new ScriptedAdapter('def-p', ['def-m'], () => ({
    kind: 'text',
    text: 'ran on def-p/def-m',
  }))
  const fallbackAdapter = new ScriptedAdapter('fb-p', ['fb-m'], () => ({
    kind: 'text',
    text: 'ran on fb-p/fb-m',
  }))

  const { ctx, loop, supportsDefaultModel } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      defaultModel: { provider: 'def-p', model: 'def-m' },
      allowedModels: [{ provider: 'fb-p', model: 'fb-m' }],
    },
    adapters: [parentAdapter, defaultAdapter, fallbackAdapter],
  })

  const parent = await loop.create('parent-def-only', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'default test'))
  await waitForSubagentsAndParent(ctx, parent)

  if (supportsDefaultModel) {
    assert.equal(defaultAdapter.calls.length, 1)
    assert.equal(fallbackAdapter.calls.length, 0)
    assert.match(parentSettlementTexts(parent)[0], /ran on def-p\/def-m/)
  } else {
    // On alpha.1 (no defaultModel setting), falls back cleanly to allowedModels[0].
    assert.equal(fallbackAdapter.calls.length, 1)
    assert.match(parentSettlementTexts(parent)[0], /ran on fb-p\/fb-m/)
  }
})

test('real SDK: parallel burst of 3 subagents spills over from concurrency-capped prio1 to prio2 with 0 failures', async t => {
  const parentAdapter = new ScriptedAdapter('parent-limited', ['gpt-6.1-sol'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-calls',
        calls: [
          { toolName: 'subagent', args: { description: 'worker 1', name: 'w1', prompt: 'Task 1' } },
          { toolName: 'subagent', args: { description: 'worker 2', name: 'w2', prompt: 'Task 2' } },
          { toolName: 'subagent', args: { description: 'worker 3', name: 'w3', prompt: 'Task 3' } },
        ],
      }
    }
    return { kind: 'text', text: 'all 3 workers collected' }
  })

  // prio1 admits only 1 concurrent request; siblings 2 and 3 hit gateway_concurrency_limit.
  let inFlightPrio1 = 0
  const prio1 = new ScriptedAdapter('prio1', ['m1'], async () => {
    if (inFlightPrio1 >= 1) {
      return {
        kind: 'error',
        failure: {
          code: 'PI_AI_ERROR',
          message: 'gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later',
        },
      }
    }
    inFlightPrio1 += 1
    await new Promise(resolve => setTimeout(resolve, 60))
    inFlightPrio1 -= 1
    return { kind: 'text', text: 'completed on prio1' }
  })
  const prio2 = new ScriptedAdapter('prio2', ['m2'], (_opts, n) => ({
    kind: 'text',
    text: `completed on prio2 #${n}`,
  }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'prio1', model: 'm1' },
        { provider: 'prio2', model: 'm2' },
      ],
    },
    adapters: [parentAdapter, prio1, prio2],
  })

  const parent = await loop.create('parent-burst', { provider: 'parent-limited', model: 'gpt-6.1-sol' })
  parent.followup(userPrompt('u1', 'launch 3 parallel workers'))
  await waitForSubagentsAndParent(ctx, parent)

  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 3)
  assert.doesNotMatch(settlements.join('\n'), /failed before it finished/i)
  assert.equal(parentAdapter.calls.every(c => c.sessionId === parent.id), true)
  assert.ok(prio2.calls.length >= 2, `expected overflow workers on prio2, got ${prio2.calls.length}`)
})

test('real SDK (scoped preset generation): failover works when router runs inside a real dsh-scope preset mount', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-subagent-scoped-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('workingDirectory', { ensure: async () => dir, set: async () => {} })
  await ctx.plugin(persistenceMod.default ?? persistenceMod, { root: dir })
  await ctx.plugin(SubagentRuntime, { maxDepth: 2, maxActiveSubagents: 8 })
  await ctx.plugin(spawnProviderMod, { providerName: 'spawn' })
  const ModelSelectionPlugin = modelSelectionMod.default ?? modelSelectionMod.SubagentModelSelectionConfig
  await ctx.plugin(ModelSelectionPlugin, {
    enabled: true,
    allowedModels: [
      { provider: 'prio1', model: 'm1' },
      { provider: 'prio2', model: 'm2' },
    ],
  })
  await ctx.plugin(llmRetryMod, {})

  // Mount router + tool-subagent inside a real scoped preset generation (exact mirror of agentPresets.mount('lean')).
  const presetKey = Symbol('preset-lean-test')
  const presetScope = createScope(ctx, presetKey)
  await presetScope.ctx.plugin({ name: normalizerPlugin.name, inject: normalizerPlugin.inject, apply: normalizerPlugin.apply }, {})
  await presetScope.ctx.plugin({ name: routerPlugin.name, inject: routerPlugin.inject, apply: routerPlugin.apply }, {})
  await presetScope.ctx.plugin(toolSubagentMod, {
    provider: 'spawn',
    toolName: 'subagent',
    modelSelection: true,
    modelDiscovery: true,
    maxDepth: 2,
  })
  // Mirror agentPresets.composeFrom(childCtx, parent.ctx) so children join the same preset scope.
  ctx.provide('agentPresets', {
    composedPreset: c => (scopeOf(c) ? 'lean' : undefined),
    composeFrom: (childCtx) => {
      const childKey = scopeOf(childCtx)
      if (childKey !== undefined) bindScopeParent(childKey, presetKey)
      return 'lean'
    },
  })

  const parentAdapter = new ScriptedAdapter('parent-limited', ['gpt-6.1-sol'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'scoped failover', prompt: 'Run under scoped preset.' },
      }
    }
    return { kind: 'text', text: 'scoped parent done' }
  })
  const prio1 = new ScriptedAdapter('prio1', ['m1'], () => ({
    kind: 'error',
    failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: Concurrency limit exceeded' },
  }))
  const prio2 = new ScriptedAdapter('prio2', ['m2'], () => ({
    kind: 'text',
    text: 'scoped failover succeeded on prio2',
  }))
  for (const a of [parentAdapter, prio1, prio2]) ctx.llm.registerAdapter([a.providerId], a)

  const { default: AgentLoop } = await runtime('@deepseek-ai/dsh-agent-loop')
  await ctx.plugin(AgentLoop, {})
  const handle = await ctx.agents.create({
    sessionId: 'scoped-parent',
    agentOptions: { provider: 'parent-limited', model: 'gpt-6.1-sol' },
    setup: (agentCtx) => {
      bindScopeParent(scopeOf(agentCtx), presetKey)
    },
  })
  const parent = handle.agent
  parent.followup(userPrompt('u1', 'run scoped failover'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(prio1.calls.length, 1)
  assert.equal(prio2.calls.length, 1)
  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 1)
  assert.match(settlements[0], /scoped failover succeeded on prio2/)
})

test('real SDK: mixed parallel batch keeps explicit child pinned while auto-routed sibling still fails over', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-calls',
        calls: [
          { toolName: 'subagent', args: { description: 'explicit p2', name: 'exp', prompt: 'Stay on p2', provider: 'p2', model: 'm2' } },
          { toolName: 'subagent', args: { description: 'auto routed', name: 'auto', prompt: 'Auto fail over' } },
        ],
      }
    }
    return { kind: 'text', text: 'parent done' }
  })
  // p1 fails -> auto-routed child should fail over to p3; p2 fails -> explicit child must NOT silently switch!
  const prio1 = new ScriptedAdapter('p1', ['m1'], () => ({
    kind: 'error',
    failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: p1 busy' },
  }))
  const prio2 = new ScriptedAdapter('p2', ['m2'], () => ({
    kind: 'error',
    failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: p2 busy' },
  }))
  const prio3 = new ScriptedAdapter('p3', ['m3'], () => ({
    kind: 'text',
    text: 'auto child rescued on p3',
  }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
      ],
    },
    includeRetry: false,
    adapters: [parentAdapter, prio1, prio2, prio3],
  })

  const parent = await loop.create('parent-mixed-batch', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'run mixed batch'))
  await waitForSubagentsAndParent(ctx, parent)

  // Only the auto-routed child failed over onto p3; explicit child stayed pinned on p2 and failed visibly.
  assert.equal(prio3.calls.length, 1)
  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 2)
  const joined = settlements.join('\n')
  assert.match(joined, /auto child rescued on p3/)
  assert.match(joined, /exp.*failed before it finished/i)
})

test('parsePriorityEntry parses @effort suffix and object reasoningEffort without mangling dated model ids', () => {
  assert.deepEqual(
    parsePriorityEntry('cliproxyapi/gemini-4-hydrogen-xhigh@xhigh'),
    { provider: 'cliproxyapi', model: 'gemini-4-hydrogen-xhigh', reasoningEffort: 'xhigh' },
  )
  assert.deepEqual(
    parsePriorityEntry('vertex/claude-3-5-sonnet@20241022'),
    { provider: 'vertex', model: 'claude-3-5-sonnet@20241022' },
  )
  assert.deepEqual(
    parsePriorityEntry({ provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash', reasoningEffort: 'max' }),
    { provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash', reasoningEffort: 'max' },
  )
})

test('resolveConfiguredEffort follows priorityOrder > exact map > provider wildcard > default/inherit', () => {
  const r1 = { provider: 'cliproxyapi', model: 'gemini-4-hydrogen-xhigh' }
  const r2 = { provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash' }
  const r3 = { provider: 'workbuddy-relay', model: 'other-model' }
  const r4 = { provider: 'other', model: 'm' }

  const cfg = {
    priorityOrder: [{ provider: 'cliproxyapi', model: 'gemini-4-hydrogen-xhigh', reasoningEffort: 'xhigh' }],
    modelReasoningEfforts: {
      'cliproxyapi/gemini-4-hydrogen-xhigh': 'low',
      'workbuddy-relay/cn:deepseek-v4.1-flash': 'max',
      'workbuddy-relay/*': 'high',
    },
    defaultReasoningEffort: 'inherit',
    parentReasoningEffort: 'medium',
  }

  assert.equal(resolveConfiguredEffort(r1, cfg), 'xhigh')
  assert.equal(resolveConfiguredEffort(r2, cfg), 'max')
  assert.equal(resolveConfiguredEffort(r3, cfg), 'high')
  assert.equal(resolveConfiguredEffort(r4, cfg), 'medium')
})

test('resolveSupportedEffort clamps safely to nearest supported level and omits on non-reasoning models', () => {
  const flash = { efforts: [{ id: 'off' }, { id: 'high' }, { id: 'max' }] }
  const gemini = { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }] }

  assert.equal(resolveSupportedEffort('xhigh', gemini), 'xhigh')
  assert.equal(resolveSupportedEffort('max', gemini), 'xhigh')
  assert.equal(resolveSupportedEffort('xhigh', flash), 'high')
  assert.equal(resolveSupportedEffort('off', gemini), 'low')
  assert.equal(resolveSupportedEffort('high', undefined), undefined)
  assert.equal(resolveSupportedEffort('high', { efforts: [] }), undefined)
})

test('real SDK: preset per-model reasoningEffort applies on initial dispatch and updates accurately on failover', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'effort failover', prompt: 'Solve carefully.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  }, undefined, { pm: ['low', 'medium', 'high', 'xhigh'] })

  const prio1 = new ScriptedAdapter('cliproxyapi', ['gemini-4-hydrogen-xhigh'], () => ({
    kind: 'error',
    failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: busy' },
  }), undefined, { 'gemini-4-hydrogen-xhigh': ['low', 'medium', 'high', 'xhigh'] })

  const prio2 = new ScriptedAdapter('workbuddy-relay', ['cn:deepseek-v4.1-flash'], () => ({
    kind: 'text',
    text: 'solved at max effort',
  }), undefined, { 'cn:deepseek-v4.1-flash': ['off', 'high', 'max'] })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'cliproxyapi', model: 'gemini-4-hydrogen-xhigh' },
        { provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash' },
      ],
    },
    routerConfig: {
      modelReasoningEfforts: {
        'cliproxyapi/gemini-4-hydrogen-xhigh': 'xhigh',
        'workbuddy-relay/cn:deepseek-v4.1-flash': 'max',
      },
    },
    adapters: [parentAdapter, prio1, prio2],
  })

  const parent = await loop.create('parent-effort-failover', { provider: 'parent-p', model: 'pm', reasoningEffort: 'low' })
  parent.followup(userPrompt('u1', 'test per-model effort'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(prio1.calls.length, 1)
  assert.equal(prio1.calls[0].reasoningEffort, 'xhigh')
  assert.equal(prio2.calls.length, 1)
  assert.equal(prio2.calls[0].reasoningEffort, 'max')
  assert.match(parentSettlementTexts(parent)[0], /solved at max effort/)
})

test('real SDK: defaultReasoningEffort="inherit" clamps across heterogeneous models and omits on non-reasoning fallback', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'inherit clamp', prompt: 'Inherit effort safely.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  }, undefined, { pm: ['low', 'medium', 'high', 'xhigh'] })

  // prio1 supports [off, high, max] (no xhigh!) -> must clamp parent xhigh -> high!
  const prio1 = new ScriptedAdapter('p1', ['m1'], () => ({
    kind: 'error',
    failure: { code: 'RATE_LIMIT', message: '429' },
  }), undefined, { m1: ['off', 'high', 'max'] })

  // prio2 has NO reasoning capability -> must omit reasoningEffort instead of throwing UNSUPPORTED_REASONING_EFFORT!
  const prio2 = new ScriptedAdapter('p2', ['m2'], () => ({
    kind: 'text',
    text: 'non-reasoning fallback ok',
  }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    routerConfig: {
      defaultReasoningEffort: 'inherit',
    },
    adapters: [parentAdapter, prio1, prio2],
  })

  const parent = await loop.create('parent-inherit-effort', { provider: 'parent-p', model: 'pm', reasoningEffort: 'xhigh' })
  parent.followup(userPrompt('u1', 'inherit effort'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(prio1.calls.length, 1)
  assert.equal(prio1.calls[0].reasoningEffort, 'high')
  assert.equal(prio2.calls.length, 1)
  assert.equal(prio2.calls[0].reasoningEffort, undefined)
  assert.match(parentSettlementTexts(parent)[0], /non-reasoning fallback ok/)
})

test('real SDK: explicit provider/model gets preset effort when omitted, while explicit reasoning_effort always wins', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-calls',
        calls: [
          { toolName: 'subagent', args: { description: 'explicit no effort', name: 'e1', prompt: 'Task 1', provider: 'p1', model: 'm1' } },
          { toolName: 'subagent', args: { description: 'explicit with effort', name: 'e2', prompt: 'Task 2', provider: 'p1', model: 'm1', reasoning_effort: 'off' } },
        ],
      }
    }
    return { kind: 'text', text: 'parent done' }
  })

  const p1 = new ScriptedAdapter('p1', ['m1'], opts => ({
    kind: 'text',
    text: `effort=${opts.reasoningEffort ?? 'default'}`,
  }), undefined, { m1: ['off', 'high', 'max'] })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [{ provider: 'p1', model: 'm1' }],
    },
    routerConfig: {
      modelReasoningEfforts: { 'p1/m1': 'max' },
    },
    adapters: [parentAdapter, p1],
  })

  const parent = await loop.create('parent-explicit-effort', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'explicit effort precedence'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(p1.calls.length, 2)
  assert.deepEqual(p1.calls.map(c => c.reasoningEffort).sort(), ['max', 'off'])
})

test('real SDK: unlisted native defaultModel applies preset reasoningEffort before Turn 1 (alpha.3)', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'default effort', prompt: 'Use defaultModel with preset effort.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })

  const defAdapter = new ScriptedAdapter('def-p', ['def-m'], opts => ({
    kind: 'text',
    text: `def effort=${opts.reasoningEffort ?? 'none'}`,
  }), undefined, { 'def-m': ['off', 'high', 'max'] })

  const fbAdapter = new ScriptedAdapter('fb-p', ['fb-m'], opts => ({
    kind: 'text',
    text: `fb effort=${opts.reasoningEffort ?? 'none'}`,
  }), undefined, { 'fb-m': ['off', 'high', 'max'] })

  const { ctx, loop, supportsDefaultModel } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      defaultModel: { provider: 'def-p', model: 'def-m' },
      allowedModels: [{ provider: 'fb-p', model: 'fb-m' }],
    },
    routerConfig: {
      modelReasoningEfforts: {
        'def-p/def-m': 'max',
        'fb-p/fb-m': 'high',
      },
    },
    adapters: [parentAdapter, defAdapter, fbAdapter],
  })

  const parent = await loop.create('parent-def-effort', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'default effort test'))
  await waitForSubagentsAndParent(ctx, parent)

  if (supportsDefaultModel) {
    assert.equal(defAdapter.calls.length, 1)
    assert.equal(defAdapter.calls[0].reasoningEffort, 'max')
    assert.match(parentSettlementTexts(parent)[0], /def effort=max/)
  } else {
    assert.equal(fbAdapter.calls.length, 1)
    assert.equal(fbAdapter.calls[0].reasoningEffort, 'high')
    assert.match(parentSettlementTexts(parent)[0], /fb effort=high/)
  }
})

// ── Adversarial Regression Suite (opt5: P0-1..P3-4) ──────────────────────────

test('adversarial P0-1: real Cordis waterfall tools/execute route error never calls next() twice and cools route', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  const routes = [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }]
  ctx.provide('subagentModelSelection', {
    allowedRoutes: () => routes,
  })
  ctx.provide('llm', {
    resolveCallConfig: async ({ provider, model }) => ({ provider, model }),
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
  })

  await ctx.plugin({ name: routerPlugin.name, inject: routerPlugin.inject, apply: routerPlugin.apply }, {})

  const seenArgs = []
  ctx.on('tools/execute', async (exec) => {
    seenArgs.push({ provider: exec.arguments.provider, model: exec.arguments.model })
    if (exec.arguments.provider === 'p1') {
      return {
        isError: true,
        content: [{ type: 'text', text: 'Error: unknown model p1/m1' }],
        error: { message: 'unknown model p1/m1', info: { code: 'UNKNOWN_MODEL' } },
      }
    }
    return { isError: false, content: [{ type: 'text', text: 'ok on p2' }] }
  })

  const fakeAgent = { id: 'parent-p0-1', model: { current: () => ({ provider: 'root', model: 'rm' }) } }
  const first = await ctx.waterfall('tools/execute', {
    name: 'subagent',
    arguments: { description: 'first', prompt: 'run 1' },
    agent: fakeAgent,
    signal: new AbortController().signal,
  }, async () => ({ isError: false, content: [] }))
  // Must NOT throw "next() called multiple times" — returns clean error and cools p1.
  assert.equal(first.isError, true)
  assert.equal(seenArgs.length, 1)
  assert.deepEqual(seenArgs[0], { provider: 'p1', model: 'm1' })

  // Next call skips cooled p1 and lands directly on p2!
  const second = await ctx.waterfall('tools/execute', {
    name: 'subagent',
    arguments: { description: 'second', prompt: 'run 2' },
    agent: fakeAgent,
    signal: new AbortController().signal,
  }, async () => ({ isError: false, content: [] }))
  assert.equal(second.isError, false)
  assert.equal(seenArgs.length, 2)
  assert.deepEqual(seenArgs[1], { provider: 'p2', model: 'm2' })
})

test('adversarial P0-2: Caller 1 aborting shared preflightInFlight does NOT poison Caller 2; sole-waiter abort cancels cleanly', async () => {
  const tracker = new RouteHealthTracker()
  const r1 = { provider: 'p1', model: 'm1' }
  const r2 = { provider: 'p2', model: 'm2' }

  let resolveProbe1
  let probe2Signal
  const fakeLlm = {
    resolveCallConfig: ({ model }, signal) => new Promise((resolve, reject) => {
      if (model === 'm1') {
        resolveProbe1 = () => resolve({ provider: 'p1', model: 'm1' })
      } else {
        probe2Signal = signal
        signal?.addEventListener('abort', () => reject(Object.assign(new Error('probe2 aborted'), { name: 'AbortError', code: 'ABORTED' })), { once: true })
      }
    }),
    resolveModelInfo: async (provider, model) => ({ provider, id: model, name: model }),
  }

  const c1 = new AbortController()
  const c2 = new AbortController()
  const p1 = tracker.checkPreflight(fakeLlm, r1, c1.signal)
  const p2 = tracker.checkPreflight(fakeLlm, r1, c2.signal)

  // Caller 1 aborts while Caller 2 is still awaiting the same shared probe.
  c1.abort(new Error('caller 1 cancelled'))
  await assert.rejects(p1, /caller 1 cancelled/)
  resolveProbe1()
  const res2 = await p2
  assert.equal(res2.ok, true)

  // Sole waiter aborting cancels underlying probe without caching a failure.
  const cSole = new AbortController()
  const pSole = tracker.checkPreflight(fakeLlm, r2, cSole.signal)
  cSole.abort(new Error('sole cancelled'))
  await assert.rejects(pSole, /sole cancelled/)
  assert.equal(probe2Signal.aborted, true)
  assert.equal(tracker.peekPreflightFailure(r2), undefined)
})

test('adversarial P1-5 & P1-6: lazy preflight skips lower-priority adapters, caches effort validation, blocks unauthorized preflight & disabled no-op', async t => {
  let slowCalls = 0
  let resolveConfigCalls = 0
  const slowAdapter = new ScriptedAdapter('slow-p', ['slow-m'], () => ({ kind: 'text', text: 'slow' }))
  const origResolve = slowAdapter.resolveModel.bind(slowAdapter)
  slowAdapter.resolveModel = async (...a) => {
    slowCalls += 1
    return origResolve(...a)
  }

  const fastAdapter = new ScriptedAdapter('fast-p', ['fast-m'], opts => ({
    kind: 'text',
    text: `fast effort=${opts.reasoningEffort ?? 'none'}`,
  }), undefined, { 'fast-m': ['off', 'high', 'max'] })

  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-calls',
        calls: [
          { toolName: 'subagent', args: { description: 'first lazy', name: 'l1', prompt: 'Task 1' } },
          { toolName: 'subagent', args: { description: 'second lazy', name: 'l2', prompt: 'Task 2' } },
        ],
      }
    }
    return { kind: 'text', text: 'done' }
  })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'fast-p', model: 'fast-m' },
        { provider: 'slow-p', model: 'slow-m' },
      ],
    },
    routerConfig: {
      modelReasoningEfforts: { 'fast-p/fast-m': 'max' },
    },
    adapters: [parentAdapter, fastAdapter, slowAdapter],
  })

  const origResolveCallConfig = ctx.llm.resolveCallConfig.bind(ctx.llm)
  ctx.llm.resolveCallConfig = async (sel, sig) => {
    resolveConfigCalls += 1
    return origResolveCallConfig(sel, sig)
  }

  const parent = await loop.create('parent-lazy', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'test lazy preflight'))
  await waitForSubagentsAndParent(ctx, parent)

  // Candidate #2 (`slow-p/slow-m`) was NEVER touched because candidate #1 passed!
  assert.equal(slowCalls, 0)
  assert.equal(fastAdapter.calls.length, 2)
  assert.equal(fastAdapter.calls[0].reasoningEffort, 'max')
  assert.equal(fastAdapter.calls[1].reasoningEffort, 'max')

  // Unauthorized explicit route must NOT trigger preflight (`resolveCallConfig` count stays unchanged).
  const beforeUnauthorized = resolveConfigCalls
  const badRes = await ctx.tools.execute({
    calls: [{
      id: 'bad-explicit',
      name: 'subagent',
      arguments: JSON.stringify({ description: 'unauth', prompt: 'no', provider: 'unauth-p', model: 'unauth-m' }),
    }],
    agent: parent,
    signal: new AbortController().signal,
  })
  assert.equal(badRes.results[0].result.isError, true)
  assert.equal(resolveConfigCalls, beforeUnauthorized)

  // Bounded cache check in RouteHealthTracker.
  const bounded = new RouteHealthTracker({ maxCacheEntries: 16 })
  for (let i = 0; i < 40; i++) {
    bounded.recordFailure({ provider: 'p', model: `m${i}` }, { eligible: true, category: 'rate-limit' })
  }
  assert.equal(bounded.entries.size, 16)
})

test('adversarial P1-6: disabled subagentModelSelection with explicit parent route is a true no-op (no effort injection)', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (opts, n) => {
    if (opts.sessionId === 'parent-disabled-exp' && n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'explicit parent route', prompt: 'Run on parent.', provider: 'parent-p', model: 'pm' },
      }
    }
    if (opts.sessionId !== 'parent-disabled-exp') {
      return { kind: 'text', text: `child effort=${opts.reasoningEffort ?? 'none'}` }
    }
    return { kind: 'text', text: 'done' }
  }, undefined, { pm: ['low', 'high', 'max'] })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: { enabled: false, allowedModels: [] },
    routerConfig: { defaultReasoningEffort: 'max' },
    adapters: [parentAdapter],
  })

  const parent = await loop.create('parent-disabled-exp', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'explicit parent route while disabled'))
  await waitForSubagentsAndParent(ctx, parent)

  const childCall = parentAdapter.calls.find(c => c.sessionId !== 'parent-disabled-exp')
  assert.ok(childCall)
  assert.equal(childCall.reasoningEffort, undefined)
})

test('adversarial P1-1: same-route parallel explicit + auto + invalid partial explicit args never swap/steal tickets', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-calls',
        calls: [
          // Invalid partial explicit call (missing model) — must NOT push wildcard ticket!
          { toolName: 'subagent', args: { description: 'bad partial', prompt: 'broken', provider: 'p1' } },
          // Explicit call targeting p1/m1 (SAME route as auto!) — MUST stay pinned and fail visibly.
          { toolName: 'subagent', args: { description: 'explicit same route', name: 'exp-same', prompt: 'Pinned to p1.', provider: 'p1', model: 'm1' } },
          // Auto call also picking p1/m1 first — MUST fail over to p2/m2!
          { toolName: 'subagent', args: { description: 'auto same route', name: 'auto-same', prompt: 'Auto failover from p1.' } },
        ],
      }
    }
    return { kind: 'text', text: 'parent collected all' }
  })

  const p1 = new ScriptedAdapter('p1', ['m1'], () => ({
    kind: 'error',
    failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: p1 saturated' },
  }))
  const p2 = new ScriptedAdapter('p2', ['m2'], opts => {
    const promptText = opts.messages.flatMap(m => m.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
    return { kind: 'text', text: `p2 ran: ${promptText.includes('Auto failover from p1.') ? 'auto-prompt-ok' : 'wrong-prompt'}` }
  })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    includeRetry: false,
    adapters: [parentAdapter, p1, p2],
  })

  const parent = await loop.create('parent-same-route', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'launch mixed same-route batch'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(p2.calls.length, 1)
  const settlements = parentSettlementTexts(parent)
  assert.equal(settlements.length, 2)
  const joined = settlements.join('\n')
  assert.match(joined, /p2 ran: auto-prompt-ok/)
  assert.match(joined, /exp-same.*failed before it finished/i)
})

test('adversarial P1-2 & P3-2: Turn-2 prepareRequest failure preserves multimodal follow-up prompt without nesting banners; preStep throw does not duplicate', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'turn2 worker', name: 'w-t2', prompt: 'Turn 1 initial work.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })

  const p1 = new ScriptedAdapter('p1', ['m1'], () => ({ kind: 'text', text: 'turn 1 ok on p1' }))
  let p2SeenMessages
  const p2 = new ScriptedAdapter('p2', ['m2'], opts => {
    p2SeenMessages = opts.messages
    return { kind: 'text', text: 'turn 2 rescued on p2' }
  })
  const p3 = new ScriptedAdapter('p3', ['m3'], opts => {
    p2SeenMessages = opts.messages
    return { kind: 'text', text: 'turn 2 rescued on p3' }
  })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
        { provider: 'p3', model: 'm3' },
      ],
    },
    includeRetry: false,
    adapters: [parentAdapter, p1, p2, p3],
  })

  let childId
  ctx.on('agent/created', ({ agent }) => {
    if (agent?.session?.header?.origin === 'subagent') childId = agent.id
  })

  const parent = await loop.create('parent-t2-loss', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'spawn worker'))
  await waitForSubagentsAndParent(ctx, parent)
  assert.equal(p1.calls.length, 1)
  assert.ok(childId)

  // Resume the persisted continuable child if it was unloaded after Turn 1, or reuse if resident.
  let child = ctx.agents.get(childId)
  if (!child) {
    const resumed = await ctx.agents.resume({ resumeSessionId: childId })
    child = resumed.agent
    t.after(() => resumed.dispose())
  }

  // Fail prepareCall on BOTH p1 and p2 during Turn 2 (after step/start, before user/message commit)
  // to test BOTH Turn-2 multimodal recovery AND non-nesting of failover banners across 2 hops!
  const origPrepare = ctx.llm.prepareCall.bind(ctx.llm)
  ctx.llm.prepareCall = async (req, sig) => {
    if (req.provider === 'p1' || req.provider === 'p2') {
      throw new LlmError(`prepare failed on ${req.provider}`, 'TIMEOUT')
    }
    return origPrepare(req, sig)
  }

  // Send a Turn-2 multimodal message (text + image block) directly to the child.
  child.followup({
    id: 'turn2-multimodal',
    role: 'user',
    source: { kind: 'user' },
    content: [
      { type: 'text', text: 'Fix bug B from this screenshot.' },
      { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
    ],
  })
  await child.whenIdle()

  assert.equal(p3.calls.length, 1)
  assert.ok(Array.isArray(p2SeenMessages))
  const allBlocks = p2SeenMessages.flatMap(m => m.role === 'user' ? (m.content ?? []) : [])
  const textCombined = allBlocks.filter(b => b.type === 'text').map(b => b.text).join('\n')
  assert.match(textCombined, /Fix bug B from this screenshot\./)
  assert.equal(allBlocks.some(b => b.type === 'image' && b.data === 'iVBORw0KGgo='), true, 'image block must be preserved')
  // Banner must appear at most once in the recovered message (no nested `[subagent model failover:...]` chains).
  const recoveredMsg = p2SeenMessages.find(m =>
    m.role === 'user' && (m.content ?? []).some(b => b.type === 'text' && b.text.includes('Fix bug B from this screenshot.')),
  )
  assert.ok(recoveredMsg, 'expected recovered multimodal user message')
  const recoveredText = recoveredMsg.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
  const bannerMatches = recoveredText.match(/\[subagent model failover:/g) ?? []
  assert.equal(bannerMatches.length, 1, `expected single failover banner, got: ${recoveredText}`)
})

test('adversarial P1-2: preStep throw (inbox.returnClaims active) does not duplicate prompt on failover', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'prestep worker', prompt: 'Unique prestep task.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })
  const p1 = new ScriptedAdapter('p1', ['m1'], () => ({ kind: 'text', text: 'never reached' }))
  let p2UserTexts = []
  const p2 = new ScriptedAdapter('p2', ['m2'], opts => {
    p2UserTexts = opts.messages
      .filter(m => m.role === 'user')
      .flatMap(m => m.content ?? [])
      .filter(b => b.type === 'text')
      .map(b => b.text)
    return { kind: 'text', text: 'prestep recovered cleanly' }
  })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    includeRetry: false,
    adapters: [parentAdapter, p1, p2],
  })

  // Simulate a `preStep` error (e.g. MODEL_SWITCH_COMPACTION_FAILED wrapping a 429) on p1 BEFORE step/start.
  ctx.on('agent/pre-step', async (payload, next) => {
    if (payload.agent?.session?.header?.origin === 'subagent' && payload.modelSelection?.provider === 'p1') {
      throw new LlmError(
        'Cannot switch to p1/m1: context compaction failed: 429 Too Many Requests',
        'MODEL_SWITCH_COMPACTION_FAILED',
      )
    }
    return next()
  })

  const parent = await loop.create('parent-prestep', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'trigger prestep failover'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(p1.calls.length, 0)
  assert.equal(p2.calls.length, 1)
  // Original prompt MUST appear exactly ONCE (not duplicated alongside returned claim!).
  const occurrences = p2UserTexts.join('\n').match(/Unique prestep task\./g) ?? []
  assert.equal(occurrences.length, 1, `expected prompt exactly once, saw: ${JSON.stringify(p2UserTexts)}`)
  assert.match(parentSettlementTexts(parent)[0], /prestep recovered cleanly/)
})

test('adversarial P1-3: cancel() during turn/end prevents failover from resurrecting a cancelled child', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'cancel race', prompt: 'Work to cancel.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })
  const p1 = new ScriptedAdapter('p1', ['m1'], () => ({
    kind: 'error',
    failure: { code: 'RATE_LIMIT', message: '429 on p1' },
  }))
  const p2 = new ScriptedAdapter('p2', ['m2'], () => ({
    kind: 'text',
    text: 'SHOULD NOT RESURRECT',
  }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    includeRetry: false,
    adapters: [parentAdapter, p1, p2],
  })

  // Cancel the child right inside turn/end (exact finishDisposal race window!).
  ctx.on('session/event', (session, event) => {
    if (session?.header?.origin === 'subagent' && event.type === 'turn/end' && event.data?.reason?.kind === 'error') {
      const child = ctx.agents.get(session.id)
      child?.cancel({ kind: 'parent' })
    }
  }, { global: true })

  const parent = await loop.create('parent-cancel-race', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'trigger cancel race'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(p1.calls.length, 1)
  assert.equal(p2.calls.length, 0, 'cancelled child must NOT resurrect onto p2')
})

test('adversarial P1-4 & P2-2: mid-task failover prefers >=contextWindow route, skips quota-auth cooling, and avoids ping-pong', async () => {
  let clock = 1_000_000
  const tracker = new RouteHealthTracker({ now: () => clock, rateLimitCooldownMs: 45_000, quotaCooldownMs: 300_000 })
  const r1 = { provider: 'p1', model: 'm1' }
  const r2Small = { provider: 'p2', model: 'm2-small' }
  const r3Big = { provider: 'p3', model: 'm3-big' }

  const fakeLlm = {
    resolveCallConfig: async ({ provider, model }) => ({ provider, model }),
    resolveModelInfo: async (provider, model) => ({
      provider,
      id: model,
      name: model,
      context: { contextWindow: model === 'm2-small' ? 128_000 : 1_000_000 },
    }),
  }
  await tracker.checkPreflight(fakeLlm, r1)
  await tracker.checkPreflight(fakeLlm, r2Small)
  await tracker.checkPreflight(fakeLlm, r3Big)

  // Mid-task from 1M r1: r3Big (1M) MUST precede r2Small (128k)!
  const midTaskOrder = tracker.orderRuntimeFailoverCandidates(
    [r1, r2Small, r3Big],
    clock,
    new Set([routeKey(r1)]),
    r1,
    1_000_000,
  )
  assert.deepEqual(midTaskOrder, [r3Big, r2Small])

  // Ping-pong protection: r1 cooled (rate-limit), r2 succeeds then hits 429 while r1 still cooling -> returns [] (delegate to dsh-llm-retry).
  tracker.recordFailure(r1, { eligible: true, category: 'rate-limit' }, clock)
  tracker.recordFailure(r3Big, { eligible: true, category: 'quota-auth' }, clock)
  clock += 5_000
  tracker.recordFailure(r2Small, { eligible: true, category: 'rate-limit' }, clock)
  const noPingPong = tracker.orderRuntimeFailoverCandidates(
    [r1, r2Small, r3Big],
    clock,
    new Set([routeKey(r2Small)]),
    r2Small,
  )
  assert.deepEqual(noPingPong, [])

  // Hard quota-auth failure on r3Big CAN escape to soft-cooling r1, but NEVER into another quota-auth route.
  const escapeQuota = tracker.orderRuntimeFailoverCandidates(
    [r1, r2Small, r3Big],
    clock,
    new Set([routeKey(r3Big)]),
    r3Big,
  )
  assert.deepEqual(escapeQuota, [r1, r2Small])
})

test('adversarial P1-8: hardened classifyFailoverError prevents 400 false positives and catches network/overflow variants', () => {
  // False-positive traps on HTTP 400 / INVALID_REQUEST:
  for (const failure of [
    { code: 'INVALID_REQUEST', status: 400, message: 'tool_call_id 401 is invalid for upstream message' },
    { code: 'INVALID_REQUEST', status: 400, message: 'field 429 forbidden by schema' },
    { code: 'PI_AI_ERROR', status: 400, message: 'bad parameter: overloaded option' },
    { code: 'PI_AI_ERROR', message: 'prompt is too long for this model' },
    { code: 'PI_AI_ERROR', message: 'input messages exceed the model context window' },
    { code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Cannot switch: summary is not smaller than shadowed content' },
  ]) {
    assert.equal(classifyFailoverError(failure).eligible, false, `must NOT failover on ${JSON.stringify(failure)}`)
  }

  // Must catch genuine route/network/proxy failures:
  assert.deepEqual(classifyFailoverError({ code: 'INVALID_REQUEST', status: 400, message: 'model does not exist: foo' }), { eligible: true, category: 'quota-auth' })
  assert.deepEqual(classifyFailoverError({ code: 'PI_AI_ERROR', message: 'Connection error.' }), { eligible: true, category: 'transient' })
  assert.deepEqual(classifyFailoverError({ code: 'PI_AI_ERROR', message: 'Request timed out' }), { eligible: true, category: 'transient' })
  assert.deepEqual(classifyFailoverError({ code: 'PI_AI_ERROR', message: 'other side closed' }), { eligible: true, category: 'transient' })
  assert.deepEqual(classifyFailoverError({ code: 'PI_AI_ERROR', message: 'premature close' }), { eligible: true, category: 'transient' })
  assert.deepEqual(classifyFailoverError({ code: 'PI_AI_ERROR', message: 'getaddrinfo ENOTFOUND api.example.com' }), { eligible: true, category: 'transient' })
  assert.deepEqual(classifyFailoverError({ code: 'PI_AI_ERROR', message: 'HTTP 404 Not Found' }), { eligible: true, category: 'quota-auth' })
  assert.deepEqual(
    classifyFailoverError({ code: 'MODEL_SWITCH_COMPACTION_FAILED', message: 'Cannot switch to p2/m2: context compaction failed: 429 Too Many Requests' }),
    { eligible: true, category: 'rate-limit' },
  )
})

test('adversarial P1-9: programmatically spawned child pinned to explicit non-parent route is not hijacked', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], () => ({ kind: 'text', text: 'parent ok' }))
  const pinnedAdapter = new ScriptedAdapter('pinned-p', ['pinned-m'], () => ({
    kind: 'error',
    failure: { code: 'RATE_LIMIT', message: '429 on pinned workflow child' },
  }))
  const fallbackAdapter = new ScriptedAdapter('fb-p', ['fb-m'], () => ({
    kind: 'text',
    text: 'SHOULD NOT HIJACK',
  }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'fb-p', model: 'fb-m' },
        { provider: 'pinned-p', model: 'pinned-m' },
      ],
    },
    includeRetry: false,
    adapters: [parentAdapter, pinnedAdapter, fallbackAdapter],
  })

  const parent = await loop.create('parent-wf', { provider: 'parent-p', model: 'pm' })
  let spawnedChildId
  ctx.on('agent/created', ({ agent }) => {
    if (agent?.session?.header?.origin === 'subagent') spawnedChildId = agent.id
  })
  // Spawn via subagents.startActivation directly (bypassing tools/execute, like dsh-workflow-ptc).
  await ctx.subagents.startActivation({
    parent,
    provider: 'spawn',
    mode: 'continuable',
    label: 'workflow pinned child',
    prompt: 'Run pinned task.',
    agentOptions: { provider: 'pinned-p', model: 'pinned-m' },
    signal: new AbortController().signal,
  })
  await waitForSubagentsAndParent(ctx, parent)

  assert.ok(spawnedChildId)
  assert.equal(pinnedAdapter.calls.length, 1)
  assert.equal(fallbackAdapter.calls.length, 0, 'explicitly pinned workflow child must not be hijacked')
})

test('adversarial P2-3: defaultReasoningEffort="inherit" inherits parent adapter defaultEffort from requestHeader', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'inherit adapter default', prompt: 'Inherit parent defaultEffort.' },
      }
    }
    return { kind: 'text', text: 'done' }
  }, undefined, { pm: ['low', 'medium', 'high'] }, { pm: { defaultEffort: 'high' } })

  const childAdapter = new ScriptedAdapter('p1', ['m1'], opts => ({
    kind: 'text',
    text: `child effort=${opts.reasoningEffort ?? 'none'}`,
  }), undefined, { m1: ['low', 'medium', 'high'] })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [{ provider: 'p1', model: 'm1' }],
    },
    routerConfig: {
      defaultReasoningEffort: 'inherit',
    },
    adapters: [parentAdapter, childAdapter],
  })

  // Parent omits reasoningEffort so adapter defaultEffort ('high') populates requestHeader().config.reasoningEffort!
  const parent = await loop.create('parent-adapter-default', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'spawn child inheriting adapter default'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(childAdapter.calls.length, 1)
  // On SDKs that populate requestHeader.config.reasoningEffort from adapter defaultEffort, child MUST inherit 'high'.
  const parentHeaderEffort = parent.session.requestHeader?.()?.config?.reasoningEffort
  if (parentHeaderEffort === 'high') {
    assert.equal(childAdapter.calls[0].reasoningEffort, 'high')
  }
})

test('adversarial P3-3 & P3-4: normalizeConfig uses null-prototype map and warns on unrecognized effort typo', () => {
  const warnings = []
  const cfg = normalizeConfig({
    defaultReasoningEffort: 'ultra',
    modelReasoningEfforts: { 'p1/m1': 'hihg' },
  }, { warn: msg => warnings.push(msg) })
  assert.equal(Object.getPrototypeOf(cfg.modelReasoningEfforts), null)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /ultra/)
  assert.match(warnings[0], /hihg/)
})

test('adversarial P1-1 (cold resume): source="resume" never steals an in-flight explicit/auto ticket and still fails over cleanly', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) {
      return {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'child one', name: 'c1', prompt: 'Initial run.' },
      }
    }
    return { kind: 'text', text: 'parent done' }
  })
  let p1Fail = false
  const p1 = new ScriptedAdapter('p1', ['m1'], () => {
    if (p1Fail) return { kind: 'error', failure: { code: 'RATE_LIMIT', message: '429 after cold resume' } }
    return { kind: 'text', text: 'c1 turn 1 ok' }
  })
  const p2 = new ScriptedAdapter('p2', ['m2'], () => ({ kind: 'text', text: 'c1 rescued on p2 after cold resume' }))

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    includeRetry: false,
    adapters: [parentAdapter, p1, p2],
  })

  let childId
  ctx.on('agent/created', ({ agent, source }) => {
    if (agent?.session?.header?.origin === 'subagent' && source === 'startup') childId = agent.id
  })

  const parent = await loop.create('parent-cold-resume', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'create child one'))
  await waitForSubagentsAndParent(ctx, parent)
  assert.ok(childId)
  assert.equal(ctx.agents.get(childId), undefined, 'continuable child should be unloaded after settlement')

  // Now simulate an in-flight explicit spawn on p1/m1 WHILE cold-resuming c1 (`source === "resume"`):
  // c1 MUST NOT steal the explicit ticket (so c1 stays auto-failoverable, and the explicit child stays pinned!).
  p1Fail = true
  let releaseExplicitNext
  const explicitStarted = new Promise(resolve => {
    ctx.on('tools/execute', async (exec, next) => {
      if (exec.name === 'subagent' && exec.arguments?.description === 'pinned sibling') {
        resolve()
        await new Promise(r => { releaseExplicitNext = r })
      }
      return next()
    })
  })

  const explicitExecPromise = ctx.tools.execute({
    calls: [{
      id: 'exp-call',
      name: 'subagent',
      arguments: JSON.stringify({
        description: 'pinned sibling',
        name: 'pinned',
        prompt: 'Stay pinned on p1.',
        provider: 'p1',
        model: 'm1',
      }),
    }],
    agent: parent,
    signal: new AbortController().signal,
  })
  await explicitStarted

  // Cold-resume childId while `pinned sibling`'s explicit ticket is in flight!
  const resumed = await ctx.agents.resume({ resumeSessionId: childId })
  t.after(() => resumed.dispose())
  releaseExplicitNext()
  await explicitExecPromise

  // Send Turn 2 to cold-resumed child -> p1 returns 429 -> MUST fail over to p2 (proving it didn't steal explicit ticket!).
  resumed.agent.followup(userPrompt('u2', 'Turn 2 after cold resume'))
  await resumed.agent.whenIdle()
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(p2.calls.length, 1, 'only cold-resumed child should fail over to p2; pinned sibling must stay pinned on p1')
})

test('adversarial E2E: tool_gateway -> subagent_fork under dsh-scope with host 4s retry backoff swaps xhigh -> max fast', async t => {
  const gatewayMod = await import('../tool-gateway.mjs')
  const { markGatewayEligible } = await import('../gateway-policy.mjs?release=20261106-fixes')
  const { toolRegistryView } = await import('../tool-registry-compat.mjs')
  const dir = await mkdtemp(join(tmpdir(), 'lean-subagent-gw-fork-'))
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('workingDirectory', { ensure: async () => dir, set: async () => {} })
  await ctx.plugin(persistenceMod.default ?? persistenceMod, { root: dir })
  await ctx.plugin(SubagentRuntime, { maxDepth: 2, maxActiveSubagents: 8 })
  await ctx.plugin(forkProviderMod, { providerName: 'fork' })
  const ModelSelectionPlugin = modelSelectionMod.default ?? modelSelectionMod.SubagentModelSelectionConfig
  await ctx.plugin(ModelSelectionPlugin, {
    enabled: true,
    allowedModels: [
      { provider: 'p1', model: 'm1' },
      { provider: 'p2', model: 'm2' },
    ],
  })
  await ctx.plugin(llmRetryMod, {})

  const presetKey = Symbol('preset-lean-gw-fork')
  const presetScope = createScope(ctx, presetKey)
  await presetScope.ctx.plugin({ name: normalizerPlugin.name, inject: normalizerPlugin.inject, apply: normalizerPlugin.apply }, {})
  await presetScope.ctx.plugin({ name: routerPlugin.name, inject: routerPlugin.inject, apply: routerPlugin.apply }, {
    modelReasoningEfforts: { 'p1/m1': 'xhigh', 'p2/m2': 'max' },
  })
  await presetScope.ctx.plugin({ name: gatewayMod.name, inject: gatewayMod.inject, apply: gatewayMod.apply }, {})
  await presetScope.ctx.plugin(toolSubagentMod, {
    provider: 'fork',
    toolName: 'subagent_fork',
    modelSelection: true,
    modelDiscovery: false,
    maxDepth: 2,
  })
  ctx.provide('agentPresets', {
    composedPreset: c => (scopeOf(c) ? 'lean' : undefined),
    composeFrom: (childCtx) => {
      const childKey = scopeOf(childCtx)
      if (childKey !== undefined) bindScopeParent(childKey, presetKey)
      return 'lean'
    },
  })

  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => {
    if (n === 1) return { kind: 'text', text: 'SEED_FACT_42' }
    if (n === 2) {
      return {
        kind: 'tool-call',
        toolName: 'tool_gateway',
        args: {
          action: 'call',
          name: 'subagent_fork',
          input: { description: 'gw fork', prompt: 'Echo seed fact.' },
        },
      }
    }
    return { kind: 'text', text: 'parent integrated fork' }
  })
  const p1 = new ScriptedAdapter(
    'p1',
    ['m1'],
    () => ({ kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: p1 busy' } }),
    { mode: 'normal', maxRetries: 3, retryableCodes: ['RATE_LIMIT', 'PI_AI_ERROR'], backoff: { initialDelayMs: 4000, maxDelayMs: 8000, jitterRatio: 0 } },
    { m1: ['low', 'medium', 'high', 'xhigh'] },
  )
  const p2 = new ScriptedAdapter('p2', ['m2'], opts => {
    const sawSeed = JSON.stringify(opts.messages).includes('SEED_FACT_42')
    return { kind: 'text', text: sawSeed ? 'fork_saw_seed_on_p2' : 'missing_seed' }
  }, undefined, { m2: ['off', 'high', 'max'] })

  for (const a of [parentAdapter, p1, p2]) ctx.llm.registerAdapter([a.providerId], a)

  const { default: AgentLoop } = await runtime('@deepseek-ai/dsh-agent-loop')
  await ctx.plugin(AgentLoop, {})
  const handle = await ctx.agents.create({
    sessionId: 'scoped-gw-fork-parent',
    agentOptions: { provider: 'parent-p', model: 'pm' },
    setup: (agentCtx) => { bindScopeParent(scopeOf(agentCtx), presetKey) },
  })
  const parent = handle.agent
  // Mirror tool-bootstrap marking hidden `subagent_fork` eligible for tool_gateway dispatch.
  const forkReg = toolRegistryView(ctx.tools, parent).registrations.get('subagent_fork')
  markGatewayEligible(forkReg?.definition)
  parent.followup(userPrompt('u0', 'remember seed'))
  await parent.whenIdle()

  const startedAt = Date.now()
  parent.followup(userPrompt('u1', 'fork via tool_gateway'))
  await waitForSubagentsAndParent(ctx, parent)
  const elapsedMs = Date.now() - startedAt

  assert.ok(elapsedMs < 3000, `expected fast failover bypassing 4s backoff, took ${elapsedMs}ms`)
  assert.equal(p1.calls.length, 1)
  assert.equal(p1.calls[0].reasoningEffort, 'xhigh')
  assert.equal(p2.calls.length, 1)
  assert.equal(p2.calls[0].reasoningEffort, 'max')
  assert.match(parentSettlementTexts(parent)[0], /fork_saw_seed_on_p2/)
})

test('opt7: buildPriorityChain overrideDefaultPriority honors priorityOrder above UI defaultModel when authorized', () => {
  const r1 = { provider: 'mistral-vibe', model: 'deepseek-v4.1-flash' }
  const r2 = { provider: 'workbuddy-relay', model: 'cn:deepseek-v4.1-flash' }

  const priorityOrder = ['workbuddy-relay/cn:deepseek-v4.1-flash@high', 'mistral-vibe/deepseek-v4.1-flash@medium']
  const keepDefault = buildPriorityChain({
    defaultRoute: r1,
    allowedRoutes: [r1, r2],
    priorityOrder,
    overrideDefaultPriority: false,
  })
  assert.deepEqual(keepDefault.routes, [r1, r2])

  const overrideDefault = buildPriorityChain({
    defaultRoute: r1,
    allowedRoutes: [r1, r2],
    priorityOrder,
    overrideDefaultPriority: true,
  })
  assert.deepEqual(overrideDefault.routes, [r2, r1])
  assert.equal(resolveConfiguredEffort(r2, { priorityOrder }), 'high')
  assert.equal(resolveConfiguredEffort(r1, { priorityOrder }), 'medium')
})

test('opt7: live subagentRoutingPolicy service immediately reorders #1/#2 and per-model effort without restart', async t => {
  const { writeFileSync } = await import('node:fs')
  const dir = await mkdtemp(join(tmpdir(), 'lean-subagent-live-policy-'))
  const policyFile = join(dir, 'subagent-routing.json')
  t.after(() => rm(dir, { recursive: true, force: true }))

  let livePolicy = {
    version: 1,
    defaultReasoningEffort: 'high',
    overrideDefaultPriority: true,
    priorityOrder: [
      { provider: 'p1', model: 'm1', reasoningEffort: 'high' },
      { provider: 'p2', model: 'm2', reasoningEffort: 'medium' },
    ],
    modelReasoningEfforts: {},
  }
  writeFileSync(policyFile, JSON.stringify(livePolicy, null, 2))

  const dispatched = new Set()
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (opts, n) => {
    const lastText = opts.messages.at(-1)?.content?.map(b => b.text || '').join('') ?? ''
    if (lastText.includes('SPAWN_1') && !dispatched.has('SPAWN_1')) {
      dispatched.add('SPAWN_1')
      return { kind: 'tool-call', toolName: 'subagent', args: { description: 'first call', prompt: 'Task 1' } }
    }
    if (lastText.includes('SPAWN_2') && !dispatched.has('SPAWN_2')) {
      dispatched.add('SPAWN_2')
      return { kind: 'tool-call', toolName: 'subagent', args: { description: 'second call', prompt: 'Task 2' } }
    }
    return { kind: 'text', text: `parent done #${n}` }
  })
  const p1 = new ScriptedAdapter('p1', ['m1'], opts => ({ kind: 'text', text: `p1:${opts.reasoningEffort}` }), undefined, { m1: ['low', 'medium', 'high'] })
  const p2 = new ScriptedAdapter('p2', ['m2'], opts => ({ kind: 'text', text: `p2:${opts.reasoningEffort}` }), undefined, { m2: ['low', 'medium', 'high', 'max'] })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      defaultModel: { provider: 'p1', model: 'm1' },
      allowedModels: [
        { provider: 'p1', model: 'm1' },
        { provider: 'p2', model: 'm2' },
      ],
    },
    routerConfig: {
      policyFile,
      overrideDefaultPriority: true,
      defaultReasoningEffort: 'low',
    },
    adapters: [parentAdapter, p1, p2],
  })
  ctx.provide('subagentRoutingPolicy', {
    policyPath: policyFile,
    get: () => structuredClone(livePolicy),
  })

  const parent = await loop.create('parent-live-policy', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('u1', 'SPAWN_1'))
  await waitForSubagentsAndParent(ctx, parent)
  assert.equal(p1.calls.length, 1)
  assert.equal(p1.calls[0].reasoningEffort, 'high')
  assert.equal(p2.calls.length, 0)

  // Live UI update: swap p2 -> #1 with effort 'max', p1 -> #2 with effort 'low' (zero restart!).
  livePolicy = {
    version: 1,
    defaultReasoningEffort: 'high',
    overrideDefaultPriority: true,
    priorityOrder: [
      { provider: 'p2', model: 'm2', reasoningEffort: 'max' },
      { provider: 'p1', model: 'm1', reasoningEffort: 'low' },
    ],
    modelReasoningEfforts: {},
  }
  parent.followup(userPrompt('u2', 'SPAWN_2'))
  await waitForSubagentsAndParent(ctx, parent)
  assert.equal(p1.calls.length, 1)
  assert.equal(p2.calls.length, 1)
  assert.equal(p2.calls[0].reasoningEffort, 'max')
})

test('readonly reasoning cap survives runtime failover', async t => {
  const parentAdapter = new ScriptedAdapter('parent-p', ['pm'], (_opts, n) => n === 1
    ? {
        kind: 'tool-call',
        toolName: 'subagent',
        args: { description: 'read-only inventory', prompt: 'Read-only inventory of the fixture.' },
      }
    : { kind: 'text', text: 'parent done' })
  const first = new ScriptedAdapter('p1', ['m1'], () => ({
    kind: 'error',
    failure: { code: 'PI_AI_ERROR', message: 'gateway_concurrency_limit: busy' },
  }), undefined, { m1: ['low', 'medium', 'high'] })
  const second = new ScriptedAdapter('p2', ['m2'], () => ({
    kind: 'text',
    text: 'fallback done',
  }), undefined, { m2: ['low', 'medium', 'high'] })

  const { ctx, loop } = await createSubagentHarness(t, {
    settings: {
      enabled: true,
      allowedModels: [{ provider: 'p1', model: 'm1' }, { provider: 'p2', model: 'm2' }],
    },
    includeRetry: false,
    routerConfig: {
      priorityOrder: ['p1/m1@high', 'p2/m2@high'],
      overrideDefaultPriority: true,
      defaultReasoningEffort: 'high',
      readonlyReasoningEffort: 'medium',
    },
    adapters: [parentAdapter, first, second],
  })

  const parent = await loop.create('parent-readonly-cap', { provider: 'parent-p', model: 'pm' })
  parent.followup(userPrompt('readonly-cap', 'Run the read-only inventory.'))
  await waitForSubagentsAndParent(ctx, parent)

  assert.equal(first.calls.length, 1)
  assert.equal(second.calls.length, 1)
  assert.equal(first.calls[0].reasoningEffort, 'medium')
  assert.equal(second.calls[0].reasoningEffort, 'medium')
})

test('20261203-stream-failover: classifies PI_AI_ERROR stream interruption and provider finish_reason error as transient failover without misclassifying content_filter', () => {
  for (const message of [
    'The model stream was interrupted before it completed.',
    '模型流在未完成前被中断。',
    'Provider finish_reason: error',
    'Provider finish_reason: network_error',
  ]) {
    const res = classifyFailoverError({ code: 'PI_AI_ERROR', message })
    assert.equal(res.eligible, true, `expected eligible failover for: ${message}`)
    assert.equal(res.category, 'transient', `expected transient category for: ${message}`)
  }

  // Content refusal/filter must remain non-failoverable.
  const refusal = classifyFailoverError({ code: 'PI_AI_ERROR', message: 'Provider finish_reason: content_filter' })
  assert.equal(refusal.eligible, false)
})
