/**
 * Independent regressions for the opt11 adversarial audit (P1-1, P1-2, P1-3,
 * P1-6, P2-2, P2-3, P2-4) that live outside the shared compliance file.
 *
 * Every case here failed against the pre-fix sources:
 * - P1-1 the step-1 manifest advertised bootstrap-phase tools (`write`/`edit`/
 *   `subagent`/…) as gateway plugins, so the model burned a step on a
 *   `tool_gateway` call that could never succeed once they were resident.
 * - P1-2 `skill_load` was resident yet permanently catalogued by the gateway,
 *   contradicting its own description.
 * - P1-3 `rule_load` was still treated as resident, so the unmarked step-1
 *   fallback omitted a tool that IS gateway-only.
 * - P1-6 an empty step-1 decision still got a full manifest injected.
 * - P2-2 a forked session re-injected the parent's manifest (~15KB duplicate).
 * - P2-3 alpha.3 read the registry before `prepareToolRegistry` resolved, so the
 *   plugin index rendered empty for the whole session.
 * - P2-4 the bare-name catalog pass had no byte bound and every subagent was
 *   forced to take the manifest.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { apply, renderCompactSkillCatalog, renderDynamicPluginIndex } from '../skill-search.mjs'
// Same module instance the preset uses: the release query is part of the ESM
// cache key, so importing without it would mark a second, unrelated WeakSet and
// the "already marked" branch would never be exercised.
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, runtime, runtimeRequire, toolView } from './runtime-helper.mjs'
import { loadEntryYaml } from './entry-schema.mjs'

const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')

let nextId = 0
const fresh = (header = {}) => Session.create(`opt11-hardening-${++nextId}`, undefined, {
  version: SESSION_FORMAT_VERSION, id: `opt11-hardening-${nextId}`, createdAt: Date.now(), isSeeded: false, ...header,
})
const fork = parent => {
  const seed = parent.snapshotEvents()
  const id = `opt11-hardening-${++nextId}`
  return Session.create(id, seed, {
    version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: true,
    origin: 'subagent', parentSession: parent.id, delegationDepth: 1,
  }, seed.length)
}

/** The 8 tools that become resident after bootstrap promotion (synced with lean.patch.yml). */
const PROMOTED_AFTER_BOOTSTRAP = [
  'write', 'edit', 'apply_patch', 'run_code', 'todo_write', 'subagent', 'ask_user_question', 'web_fetch',
]

function hookFixture(config = {}, skillOverrides = {}) {
  const hooks = new Map()
  const registered = new Map()
  const calls = []
  const skills = new Map([
    ['pdf', { name: 'pdf', description: 'PDF 处理', content: 'PDF_BODY' }],
    ['brainstorming', { name: 'brainstorming', description: '澄清未知', content: 'CLARIFY_BODY' }],
  ])
  const ctx = {
    on: (event, hook) => hooks.set(event, hook),
    logger: { warn() {} },
    tools: { register: def => registered.set(def.name, def) },
    skills: {
      list: async options => { calls.push(['list', options]); return [...skills.values()] },
      get: async name => { calls.push(['get', name]); return skills.get(name) },
      ...skillOverrides,
    },
  }
  apply(ctx, { injectCapabilityManifest: true, restoreSlashGesture: false, skillIntentNudge: false, ...config })
  const agent = (session, extra = {}) => ({ session, inbox: { nextStep: [] }, inject() {}, ...extra })
  const runPreStep = (target, messages, step = 1, decisionMessages = messages) =>
    hooks.get('agent/pre-step')({ agent: target, messages, step, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: decisionMessages }))
  return { hooks, calls, runPreStep, agent, registered }
}

const injected = decision => (decision?.messages ?? []).filter(message => message?.source?.kind === 'plugin:lean-capabilities')
const textOf = messages => (messages ?? []).map(message => message.content?.[0]?.text ?? '').join('\n')

test('opt11 P1-1: a bootstrap-phase mark never advertises tools that become resident', () => {
  const agent = {}
  const regs = new Map()
  for (const name of [...PROMOTED_AFTER_BOOTSTRAP, 'read', 'bash', 'tool_gateway', 'skill_load']) {
    const definition = { name }
    regs.set(name, { definition })
    markGatewayEligible(definition, undefined, agent)
  }
  for (const name of ['mcp__github__get_issue', 'mcp__github__list_issues']) {
    const definition = { name }
    regs.set(name, { definition })
    markGatewayEligible(definition, undefined, agent)
  }
  const rendered = renderDynamicPluginIndex({ tools: { view: () => ({ registrations: regs }) } }, agent)
  assert.match(rendered, /mcp__github__\*/, 'a genuinely hidden MCP family must stay catalogued')
  for (const name of PROMOTED_AFTER_BOOTSTRAP) {
    assert.doesNotMatch(rendered, new RegExp(`\\b${name}\\b`), `${name} becomes resident after promotion and must not be a plugin family`)
  }
  assert.doesNotMatch(rendered, /\bwrite\b|\bedit\b|\bapply_patch\b/)
})

test('opt11 P1-3: the unmarked fallback still advertises the on-demand rule_load', () => {
  const regs = new Map(['bash', 'read', 'skill_load', 'rule_load', 'rule_search', 'skill_search', 'write']
    .map(name => [name, { definition: { name } }]))
  const rendered = renderDynamicPluginIndex({ tools: { view: () => ({ registrations: regs }) } }, {})
  assert.match(rendered, /`rule_load`/, 'rule_load is on-demand in opt11 and must be discoverable')
  assert.match(rendered, /`skill_search`/)
  assert.doesNotMatch(rendered, /`skill_load`|`bash`|`read`|`write`/)
})

test('boost-opt P2-1/P2-2: subagent_fork stays catalogued and oversized catalogs refill the tail bucket', () => {
  const regs = new Map(['bash', 'read', 'subagent', 'subagent_fork', 'rule_load', 'skill_search']
    .map(name => [name, { definition: { name } }]))
  const pluginRendered = renderDynamicPluginIndex({ tools: { view: () => ({ registrations: regs }) } }, {})
  assert.match(pluginRendered, /`subagent_fork`/, 'subagent_fork is not resident in lean.patch.yml and must remain visible in the manifest')
  assert.doesNotMatch(pluginRendered, /`subagent`(?![_])/, 'resident subagent must not be listed as a gateway tool')

  const skills = [
    { name: 'boost', description: '深度工程工作流' },
    { name: 'code-review', description: '代码审查' },
    { name: 'deep-research', description: '多角度研究' },
    { name: 'release-note', description: '发布说明' },
    ...Array.from({ length: 80 }, (_, index) => ({
      name: `custom-tail-skill-${String(index).padStart(3, '0')}`,
      description: 'tail skill',
    })),
  ]
  const catalog = renderCompactSkillCatalog(skills, 1200)
  assert.ok(catalog.length <= 1200, `rendered catalog must stay <= 1200 chars, got ${catalog.length}`)
  assert.ok(catalog.length >= 900, `refill should use remaining budget instead of dropping a whole tail bucket (got ${catalog.length})`)
  for (const core of ['boost', 'code-review', 'deep-research', 'release-note']) {
    assert.match(catalog, new RegExp(`\`${core}\``), `${core} must stay classified into a high-priority bucket`)
  }
  assert.match(catalog, /custom-tail-skill-000/, 'leading entries from the overflowing tail bucket should still be packed')
  assert.match(catalog, /超出本清单字符上限/)
})

test('boost-opt red-team P1-5: boost intent matches concurrency audit/architecture changes and respects curly opt-out & explanations', async () => {
  const { runPreStep, agent } = hookFixture(
    { injectCapabilityManifest: false, skillIntentNudge: true },
    {
      list: async () => [{ name: 'boost', description: 'boost', invocation: { modelInvocable: true, userInvocable: true } }],
      snapshot: async () => ({ skills: [{ name: 'boost', description: 'boost', invocation: { modelInvocable: true, userInvocable: true } }], complete: true }),
    },
  )
  const runText = async text => {
    const msg = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    const dec = await runPreStep(agent(fresh()), [msg], 1, [msg])
    return dec.messages.some(m => m?.source?.kind === 'plugin:lean-skill-nudge' && m?.source?.domain === 'boost-engineering')
  }
  assert.equal(await runText('帮我做一次并发审计'), true)
  assert.equal(await runText('Run a concurrency audit on the job queue'), true)
  assert.equal(await runText('帮我做一次高风险跨层改动'), true)
  assert.equal(await runText('做一个跨模块架构改造'), true)
  assert.equal(await runText('请帮我解释一下什么是竞态以及怎么修复'), false)
  assert.equal(await runText('don’t use boost，帮我排查这个竞态问题'), false)
})

test('boost-persist: mid-turn compaction automatically re-injects active /boost skill without cross-turn leak', async () => {
  const { hooks, runPreStep, agent } = hookFixture(
    { injectCapabilityManifest: false, restoreSlashGesture: true, skillIntentNudge: false },
    {
      list: async () => [{ name: 'boost', description: 'boost', invocation: { modelInvocable: true, userInvocable: true } }],
      snapshot: async () => ({ skills: [{ name: 'boost', description: 'boost', invocation: { modelInvocable: true, userInvocable: true } }], complete: true }),
      get: async n => n === 'boost' ? { name: 'boost', content: '# Boost Protocol Body', invocation: { modelInvocable: true, userInvocable: true } } : undefined,
    },
  )
  const session = fresh()
  const target = agent(session)
  const emit = (type, data, extra) => {
    const ev = extra ? session.append(type, data, extra) : session.append(type, data)
    hooks.get('session/event')(session, ev)
    return ev
  }

  emit('turn/start', { turn: 1 })
  const u1 = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/boost 分析这160个api还有哪些参数不对' }] }
  const d1 = await runPreStep(target, [u1], 1, [u1])
  assert.ok(d1.messages.some(m => m?.source?.kind === 'skill-invocation' && m?.source?.name === 'boost'))
  for (const m of d1.messages) emit('user/message', m, { surfaceOp: 'append' })

  // Mid-turn compaction (exact failure mode from session-c2898187 seq 25169-25172)
  emit('compaction/end', {})
  const d2 = await runPreStep(target, [], 5, [])
  const restored = d2.messages.find(m => m?.source?.kind === 'skill-invocation' && m?.source?.name === 'boost')
  assert.ok(restored, 'active in-turn /boost skill must be re-injected immediately after mid-turn compaction')
  assert.match(restored.content[0].text, /上下文刚刚压缩.*Boost Protocol Body/s)
  emit('user/message', restored, { surfaceOp: 'append' })

  // Next step without compaction does not re-inject again
  const d3 = await runPreStep(target, [], 6, [])
  assert.equal(d3.messages.length, 0)

  // After turn/end + another compaction, previous turn's /boost must NOT leak into new turn
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  emit('turn/start', { turn: 2 })
  emit('compaction/end', {})
  const u2 = { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '普通问答' }] }
  const d4 = await runPreStep(target, [u2], 1, [u2])
  assert.equal(d4.messages.some(m => m?.source?.kind === 'skill-invocation' && m?.source?.name === 'boost'), false)
})

test('boost-persist: explicit /boost turn-stopping gate nudges once when multi-step work skipped delegation/red-team', async () => {
  const { hooks } = hookFixture({ injectCapabilityManifest: false, restoreSlashGesture: true, skillIntentNudge: false })
  const makeRun = async ({ userText, toolCalls, delegationDepth = 0 }) => {
    const session = fresh({ delegationDepth })
    const injected = []
    const target = { session, inject: msg => injected.push(msg) }
    const emit = (type, data, extra) => {
      const ev = extra ? session.append(type, data, extra) : session.append(type, data)
      hooks.get('session/event')(session, ev)
      return ev
    }
    emit('turn/start', { turn: 1 })
    emit('user/message', { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: userText }] }, { surfaceOp: 'append' })
    for (const [idx, call] of toolCalls.entries()) {
      emit('tool/call', { callId: `c${idx}`, name: call.name, arguments: JSON.stringify(call.args ?? {}) })
      if (call.childId) emit('subagent/catalog', { childId: call.childId, mode: 'continuable', name: 'worker' })
      emit('tool/result', {
        message: { role: 'tool', toolCallId: `c${idx}`, isError: call.failed === true, content: [] },
        ...(call.statuses ? { meta: { gatewayCalls: call.statuses } } : {}),
      }, { surfaceOp: 'append' })
    }
    await hooks.get('agent/turn-stopping')({ agent: target, turn: 1, signal: new AbortController().signal })
    // Second stop-check in the same turn must NEVER fire again (anti-loop).
    await hooks.get('agent/turn-stopping')({ agent: target, turn: 1, signal: new AbortController().signal })
    return injected
  }

  // Positive: explicit /boost + 4 bash calls + 0 delegation => exactly 1 red-team gate nudge
  const fired = await makeRun({
    userText: '/boost 分析这160个api还有哪些参数不对',
    toolCalls: [{ name: 'bash' }, { name: 'bash' }, { name: 'bash' }, { name: 'bash' }],
  })
  assert.equal(fired.length, 1)
  assert.equal(fired[0].source?.kind, 'plugin:lean-boost-gate')
  assert.match(fired[0].content[0].text, /阶段 D.*红队/)

  // Negative 1: already delegated via subagent => 0 nudges
  assert.equal((await makeRun({
    userText: '/boost 分析160个api',
    toolCalls: [{ name: 'bash' }, { name: 'bash' }, { name: 'bash' }, { name: 'subagent' }],
  })).length, 0)

  // Negative 2: delegated via tool_gateway -> workflow => 0 nudges
  assert.equal((await makeRun({
    userText: '/boost 分析160个api',
    toolCalls: [
      { name: 'bash' }, { name: 'bash' }, { name: 'bash' },
      { name: 'tool_gateway', args: { action: 'call', name: 'workflow', input: {} } },
    ],
  })).length, 0)

  const review = call => makeRun({ userText: '/boost 检查工具选择', toolCalls: [
    { name: 'read' }, { name: 'grep' }, { name: 'glob' }, call,
  ] })
  assert.equal((await review({ name: 'subagent', failed: true })).length, 1, '委派失败时仍需复核')
  assert.equal((await review({ name: 'run_code', childId: 'nested-worker' })).length, 0, '程序内已成功创建子代理')
  const calls = [{ name: 'workflow' }, { name: 'memory_search' }]
  for (const status of ['ok', 'error']) {
    const statuses = [{ name: 'workflow', index: 0, status }, { name: 'memory_search', index: 1, status: 'ok' }]
    const result = await review({ name: 'tool_gateway', args: { action: 'call', calls }, statuses })
    assert.equal(result.length, status === 'ok' ? 0 : 1, '网关委派按分项回执判断')
  }

  // Negative 3: user explicitly forbade delegation => 0 nudges
  assert.equal((await makeRun({
    userText: '/boost 单代理分析这160个api，不要委派子代理',
    toolCalls: [{ name: 'bash' }, { name: 'bash' }, { name: 'bash' }, { name: 'bash' }],
  })).length, 0)

  // Negative 4: non-/boost normal turn or < 4 tool calls or inside subagent => 0 nudges
  assert.equal((await makeRun({
    userText: '分析这160个api',
    toolCalls: [{ name: 'bash' }, { name: 'bash' }, { name: 'bash' }, { name: 'bash' }],
  })).length, 0)
  assert.equal((await makeRun({
    userText: '/boost 简单查一下版本号',
    toolCalls: [{ name: 'bash' }, { name: 'read' }],
  })).length, 0)
  assert.equal((await makeRun({
    userText: '/boost 子代理不触发',
    toolCalls: [{ name: 'bash' }, { name: 'bash' }, { name: 'bash' }, { name: 'bash' }],
    delegationDepth: 1,
  })).length, 0)
})

test('the MCP resource helpers form one discovery group without claiming absent tools', () => {
  const names = ['read_mcp_resource', 'list_mcp_resources']
  const regs = new Map(names.map(name => [name, { definition: { name } }]))
  const rendered = renderDynamicPluginIndex({ tools: { view: () => ({ registrations: regs }) } }, {})
  assert.match(rendered, /MCP 资源[^\n]*`list_mcp_resources`[^\n]*`read_mcp_resource`/)
  assert.doesNotMatch(rendered, /list_mcp_resource_templates|扩展插件/)
})

test('opt11 P2-4: an oversized bare-name catalog still respects the character bound', () => {
  const many = Array.from({ length: 400 }, (_, index) => ({
    name: `custom-plugin-skill-with-a-long-name-${String(index).padStart(3, '0')}`,
    description: 'long description that the bare fallback drops entirely',
    invocation: { modelInvocable: true, userInvocable: true },
  }))
  const rendered = renderCompactSkillCatalog(many, 1200)
  assert.ok(rendered.length <= 1200, `manifest must stay bounded, got ${rendered.length}`)
  assert.match(rendered, /另有 \d+ 项技能超出本清单字符上限/, 'dropped skills must point at skill_search')
})

test('opt11 P1-6: an empty step-1 decision is left untouched', async () => {
  const f = hookFixture()
  const session = fresh()
  const decision = await f.runPreStep(f.agent(session), [], 1, [])
  assert.equal(injected(decision).length, 0)
  assert.equal(decision.kind, 'continue')
  assert.deepEqual(f.calls, [], 'an empty turn must not even read the skill catalog')

  // Step 2 keeps its injection: only the empty step-1 wind-down is skipped.
  const step2 = await f.runPreStep(f.agent(fresh()), [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }], 2)
  assert.equal(injected(step2).length, 1)
})

test('a partial provider snapshot is not committed as the permanent LEAN catalog', async () => {
  const pdf = { name: 'pdf', description: 'PDF processing' }
  const office = { name: 'office', description: 'Office files' }
  let attempts = 0
  const f = hookFixture({}, {
    list: async () => [pdf], // old clients only see the incomplete winner list
    snapshot: async () => ++attempts === 1 ? { skills: [pdf], complete: false } : { skills: [pdf, office], complete: true },
  })
  const target = f.agent(fresh())
  const input = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'inspect this catalog' }] }]
  assert.deepEqual(injected(await f.runPreStep(target, input)), [])
  const completed = injected(await f.runPreStep(target, input))
  assert.equal(completed.length, 1)
  assert.match(textOf(completed), /`pdf`/)
  assert.match(textOf(completed), /`office`/)
  assert.equal(attempts, 2)
})

test('skill search preserves exact winners and distinguishes partial misses from no match', async () => {
  const valid = Array.from({ length: 12 }, (_, n) => ({ name: `a-pdf-${n}`, description: 'pdf helper' }))
  let complete = true
  const catalog = [...valid, { name: 'pdf', description: 123 }]
  const f = hookFixture({}, {
    list: async () => catalog,
    snapshot: async () => ({ skills: catalog, complete }),
  })
  const search = f.registered.get('skill_search')
  const exact = (await search.execute({ query: 'pdf' })).text
  assert.match(exact, /\n- pdf(?::|\n)/)
  assert.ok(exact.indexOf('\n- pdf') < exact.indexOf('\n- a-pdf'))
  complete = false
  assert.match((await search.execute({ query: 'missing' })).text, /incomplete.*retry/i)
  assert.match((await search.execute({ query: 'a-pdf' })).text, /incomplete/i)
})

test('opt11 P2-2: a fork inherits the manifest instead of injecting a second copy', async () => {
  const f = hookFixture()
  const parent = fresh()
  const first = await f.runPreStep(f.agent(parent), [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }])
  const [manifest] = injected(first)
  assert.ok(manifest !== undefined, 'the parent must get the manifest once')
  parent.append('user/message', { ...manifest, id: 'inherited-manifest' }, { surfaceOp: 'append' })

  const child = fork(parent)
  assert.deepEqual(child.ownEvents().map(event => event.type), ['session/end-seed'],
    'a fork owns no events but inherits the parent surface')
  const childDecision = await f.runPreStep(f.agent(child), [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }])
  assert.equal(injected(childDecision).length, 0, 'the inherited manifest is already in the child context')
})

test('opt11 P2-4: capabilityManifestForSubagents:false suppresses only the child manifest', async () => {
  const f = hookFixture({ capabilityManifestForSubagents: false })
  const child = fresh({ delegationDepth: 1 })
  const childDecision = await f.runPreStep(f.agent(child), [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }])
  assert.equal(injected(childDecision).length, 0)
  const topDecision = await f.runPreStep(f.agent(fresh()), [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] }])
  assert.equal(injected(topDecision).length, 1)
})

test('opt11 P2-3/P1-1/P1-2: the live alpha.3 registry renders the plugin index and never double-routes skill_load', { timeout: 20000 }, async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')
  const { default: SkillRegistry } = await runtime('@deepseek-ai/dsh-skill')
  const { apply: bootstrap } = await import('../tool-bootstrap.mjs')
  const rows = await loadEntryYaml()
  const plugins = rows.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-lean').config.plugins
  const bootstrapConfig = plugins.find(row => row.id === 'tool-bootstrap').config
  const gatewayEntry = plugins.find(row => row.id === 'tool-gateway').name
  assert.match(gatewayEntry, /^@local\/dsh-agent-preset-lean\/tool-gateway-entry.*\.mjs$/)
  const gatewayPlugin = await import(new URL(`../${gatewayEntry.replace('@local/dsh-agent-preset-lean/', '')}`, import.meta.url).href)

  const ctx = new Context()
  const requests = []
  class Adapter extends LlmAdapter {
    async *stream(options) {
      requests.push({ messages: structuredClone(options.messages) })
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'done' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  const textOfRequest = request => (request.messages ?? [])
    .flatMap(message => (message.content ?? []).map(block => block.text ?? '')).join('\n')
  try {
    await mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(SkillRegistry)
    ctx.llm.registerAdapter(['opt11-hardening'], new Adapter())
    ctx.skills.register({ name: 'pdf', description: 'PDF 处理', content: 'PDF_BODY', source: 'runtime' })
    const managed = new Set([
      ...bootstrapConfig.bootstrapTools, ...bootstrapConfig.residentTools, ...bootstrapConfig.compactionTools,
      ...(bootstrapConfig.subagentBootstrapTools ?? []), ...(bootstrapConfig.subagentResidentTools ?? []),
      ...(bootstrapConfig.subagentCompactionTools ?? []),
    ])
    for (const name of managed) {
      // 0.3.0-alpha.1 reserves `run_code` exclusively for PtcToolRegistry.
      if (['skill_load', 'skill_search', 'tool_gateway', 'run_code'].includes(name)) continue
      ctx.tools.register({
        name, description: name, parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_args, value) => [{ type: 'text', text: value.text }] },
        execute: async () => ({ text: 'unused' }),
      })
    }
    for (const name of ['mcp__github__get_issue', 'mcp__github__list_issues']) {
      ctx.tools.register({
        name, description: 'GitHub issue', parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_args, value) => [{ type: 'text', text: value.text }] },
        execute: async () => ({ text: 'hidden github' }),
      })
    }
    await ctx.plugin({ name: 'test-bootstrap', apply: bootstrap }, bootstrapConfig)
    await ctx.plugin({ name: 'test-gateway', inject: gatewayPlugin.inject, apply: gatewayPlugin.apply }, {})
    await ctx.plugin({ name: 'test-skills', inject: apply.inject ?? ['agents', 'tools', 'skills'], apply }, { injectCapabilityManifest: true, restoreSlashGesture: false, skillIntentNudge: false })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create('opt11-hardening-live', { provider: 'opt11-hardening', model: 'fixture' })
    agent.followup({ id: 'p1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'plugin', plugin: 'opt11-hardening' } })
    await agent.whenIdle()

    // P2-3: alpha.3 needs prepareToolRegistry resolved before toolRegistryView
    // works; without it this whole section is absent from the first request.
    const first = requests[0]
    const manifestText = (first.messages ?? [])
      .filter(message => message.role !== 'system')
      .flatMap(message => (message.content ?? []).map(block => block.text ?? ''))
      .join('\n')
    assert.match(manifestText, /【LEAN 动态能力清单】/, 'the manifest is injected into the first request')
    assert.match(manifestText, /mcp__github__\*/, 'the live plugin index must render, not fall back to empty')
    // P1-1: the promoted resident tools must not appear as plugin families in the capability manifest.
    for (const name of ['write', 'edit', 'apply_patch', 'job_output', 'todo_write', 'subagent', 'ask_user_question', 'web_fetch']) {
      assert.doesNotMatch(manifestText, new RegExp(`\\b${name}\\b`), `${name} is resident after promotion`)
    }

    // P1-2: skill_load is resident, so it is not a gateway tool; skill_search is.
    const gateway = toolView(ctx.tools, agent).visible.get('tool_gateway')
    assert.ok(gateway !== undefined, 'tool_gateway stays resident')
    const call = input => gateway.execute(input, { agent, signal: new AbortController().signal })
    const list = await call({ action: 'list' })
    assert.doesNotMatch(list.text, /- skill_load:/, 'a resident skill_load must not be catalogued')
    assert.match(list.text, /- skill_search:/, 'the on-demand skill_search stays gateway-reachable')
    // A resident tool routed through the gateway is a refused call (native
    // error), not a silently wasted round: the message names the fix.
    await assert.rejects(call({ action: 'call', name: 'skill_load', input: { name: 'pdf' } }),
      /not gateway-eligible[\s\S]*call it directly/)
  } finally { await ctx.fiber.dispose() }
})
