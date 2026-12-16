import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile, readFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { test } from 'node:test'

import { bashRuleGuardReason } from '../bash-rule-guard.mjs?release=20261215-redteam4'
import { planNativeBashInspection } from '../bash-native-inspection.mjs?release=20261216-redteam5'
import { isReadOnlyBashArgs, isReadOnlyBashCommand } from '../bash-readonly-check.mjs?release=20261216-netpar'
import { apply as applyFocusGuard } from '../focus-drift-guard-entry-20261216-opt13.mjs'
import { apply as applyRules } from '../rules-hybrid-entry-20261215-redteam4.mjs'
import { freshEvidence, foldEvidence, staleCheck } from '../session-evidence.mjs?release=20261216-opt13'
import { apply as applySkills, renderDynamicPluginIndex } from '../skills-on-demand-entry-20261216-routing.mjs'
import { apply as applySsh } from '../ssh-remote-entry-20261215-redteam4.mjs'
import { apply as applyRouter } from '../subagent-model-router-entry-20261215-redteam4.mjs'
import { apply as applySettlementGuard } from '../subagent-settlement-guard-entry-20261216-redteam5.mjs'
import { apply as applyBootstrap } from '../tool-bootstrap-entry-20261216-opt13.mjs'
import * as officialRunCode from '../official-run-code-entry-20261216-redteam5.mjs'
import { apply as applyNormalizer, normalizeToolArguments, readLineAliasError } from '../tool-call-normalizer-entry-20261216-opt13.mjs'
import { apply as applyGateway } from '../tool-gateway-entry-20261215-redteam4.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { aggregateSessions, buildSessionMetrics, compactEvent, renderText } from '../tools/lean-session-metrics.mjs'
import { composableTools, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, runtime, toolView } from './runtime-helper.mjs'

const makeUserEvent = (text, seq = 1) => ({
  type: 'user/message',
  seq,
  data: { id: `u-${seq}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
})

const makeSessionWithText = (...texts) => {
  const events = texts.map((t, i) => makeUserEvent(t, i + 1))
  return {
    id: 'rt-session',
    header: { cwd: '/tmp/ws', delegationDepth: 0 },
    ownEvents: () => events,
    snapshotEvents: () => events,
  }
}

test('redteam-20261215 P0: bash-rule-guard blocks flag-negation, push -o/--dry-run, <<<, env -S, checkout/switch/reset--ha bypasses', () => {
  const noConsent = makeSessionWithText('帮我修复这个 bug 并跑测试')
  const cfg = { guardUnrequestedGitWrite: true, guardPipefailHead: true }

  const mustBlock = [
    'git commit --dry-run --no-dry-run -m "bypass"',
    'git push --dry-run --no-dry-run --force origin main',
    'git push -o --dry-run --force origin main',
    'git push --push-option=--dry-run origin main',
    'git push origin -- --dry-run',
    'git restore --staged --no-staged a.txt',
    'git checkout .',
    'git checkout HEAD a.txt',
    'git checkout -- a.txt',
    'git switch -f main',
    'git switch --discard-changes main',
    'git reset --ha HEAD~1',
    'git clean -n -d --no-dry-run -f',
    "bash <<< 'git commit -m bypass'",
    "bash >/dev/null <<< 'git push --force origin main'",
    "<<< 'git commit -m bypass' bash -e",
    'env -S "git commit -m bypass"',
    'env --split-string="git push --force origin main"',
  ]
  for (const cmd of mustBlock) {
    assert.ok(bashRuleGuardReason(cmd, noConsent, cfg), `expected BLOCK for: ${cmd}`)
  }

  // Legitimate safe commands stay allowed
  for (const cmd of [
    'git checkout main',
    'git checkout -b feat-123 base',
    'git switch feat-123',
    'git commit --dry-run -m "preview"',
    'git push --dry-run origin feat',
    'git restore --staged a.txt',
    'git clean -n -d',
  ]) {
    assert.equal(bashRuleGuardReason(cmd, noConsent, cfg), undefined, `expected ALLOW for: ${cmd}`)
  }
})

test('redteam-20261215 P1: bash-rule-guard fixes consent false-allow (deferred/hypothetical/complaint/PR) and false-block (报错/同意/commit and push/强推)', () => {
  const cfg = { guardUnrequestedGitWrite: true }

  for (const prompt of [
    '等我确认后再提交代码',
    '如果我们直接提交代码，会不会出问题？',
    '你刚才直接提交代码了，先别动',
    '请帮我提交 PR',
    '先别提交代码，我再看看',
  ]) {
    const s = makeSessionWithText(prompt)
    assert.ok(bashRuleGuardReason('git commit -m "fix"', s, cfg), `must BLOCK commit for prompt: ${prompt}`)
  }

  for (const prompt of [
    '修复这个报错并提交代码',
    '同意提交本次修改',
    'Please commit and push these changes',
    'stage and commit the patch',
    'commit these changes now',
  ]) {
    const s = makeSessionWithText(prompt)
    assert.equal(bashRuleGuardReason('git commit -m "fix"', s, cfg), undefined, `must ALLOW commit for prompt: ${prompt}`)
  }

  assert.equal(
    bashRuleGuardReason('git push origin feat', makeSessionWithText('Please commit and push these changes'), cfg),
    undefined,
    'commit and push must allow push',
  )
  assert.equal(
    bashRuleGuardReason('git push --force origin main', makeSessionWithText('确认把改好的代码强推到 main'), cfg),
    undefined,
    'explicit force-push confirmation must not require a second push keyword',
  )
})

test('redteam-20261215 P0/P1: tool-gateway admits send_message for parent via subagent/catalog, blocks one-shot child leak, and stays consistent without requestHeader.tools', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)

  let sentTo
  ctx.tools.register({
    name: 'send_message',
    description: 'Send a message to a running subagent',
    parameters: {
      type: 'object',
      properties: { agent: { type: 'string' }, message: { type: 'string' } },
      required: ['agent', 'message'],
      additionalProperties: false,
    },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: v.text }] },
    async execute(args) {
      sentTo = args
      return { text: `delivered to ${args.agent}` }
    },
  })
  await applyGateway(ctx)

  // Parent session with real DSH 0.3.0-rc.2 `subagent/catalog` event (no `tool/call` needed, e.g. run_code / fork)
  const parent = await harness.create('gw-parent-catalog')
  parent.session.append('subagent/catalog', { agents: [{ id: 'child-1', label: 'worker-a' }] })
  // Hide send_message from parent's direct requestHeader tools (simulating tool-bootstrap)
  parent.session.requestHeader = () => ({ tools: [{ name: 'tool_gateway' }, { name: 'read' }] })

  const searchRes = await ctx.tools.execute({
    agent: parent,
    calls: [{ id: 'c1', name: 'tool_gateway', arguments: JSON.stringify({ action: 'search', query: 'send_message' }) }],
    signal: new AbortController().signal,
  })
  assert.equal(searchRes.results[0].result.isError, false)
  assert.match(searchRes.results[0].result.content[0].text, /^- send_message:/m)

  const callRes = await ctx.tools.execute({
    agent: parent,
    calls: [{ id: 'c2', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'send_message', input: { agent: 'worker-a', message: 'check edge case' } }) }],
    signal: new AbortController().signal,
  })
  assert.equal(callRes.results[0].result.isError, false)
  assert.deepEqual(sentTo, { agent: 'worker-a', message: 'check edge case' })

  // One-shot child with ONLY `subagent/descriptor` (no children of its own) must NOT get send_message via gateway
  const child = await harness.create('gw-oneshot-child')
  child.session.append('subagent/descriptor', { id: 'gw-oneshot-child', label: 'child-1' })
  child.session.requestHeader = () => ({ tools: [{ name: 'tool_gateway' }, { name: 'read' }] })

  const childCall = await ctx.tools.execute({
    agent: child,
    calls: [{ id: 'c3', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'send_message', input: { agent: 'parent', message: 'escape' } }) }],
    signal: new AbortController().signal,
  })
  assert.equal(childCall.results[0].result.isError, true)
  assert.match(childCall.results[0].result.content[0].text, /not available|not allowed|team/i)

  // Composable registry without requestHeader.tools: direct visible tool must NOT be called through gateway,
  // while a gateway-eligible tool IS admitted cleanly
  const ctx2 = new Context()
  t.after(() => ctx2.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx2)
  let hiddenCalled = false
  ctx2.tools.register({
    name: 'direct_tool',
    description: 'directly visible tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'direct' }] },
    async execute() { return { text: 'direct' } },
  })
  ctx2.tools.register({
    name: 'hidden_tool',
    description: 'gateway only tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object' }, render: () => [{ type: 'text', text: 'hidden' }] },
    async execute() { hiddenCalled = true; return { text: 'hidden' } },
  })
  const hiddenDef = toolView(ctx2.tools).visible.get('hidden_tool')
  markGatewayEligible(hiddenDef)
  await applyGateway(ctx2)

  const bareAgent = { id: 'bare', session: { ownEvents: () => [] } }
  const directViaGw = await ctx2.tools.execute({
    agent: bareAgent,
    calls: [{ id: 'c4', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'direct_tool', input: {} }) }],
    signal: new AbortController().signal,
  })
  assert.equal(directViaGw.results[0].result.isError, true)
  assert.match(directViaGw.results[0].result.content[0].text, /already visible|call it directly/i)

  const hiddenViaGw = await ctx2.tools.execute({
    agent: bareAgent,
    calls: [{ id: 'c5', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'hidden_tool', input: {} }) }],
    signal: new AbortController().signal,
  })
  assert.equal(hiddenViaGw.results[0].result.isError, false)
  assert.equal(hiddenCalled, true)
})

test('redteam-20261215 P0/P1: tool-call-normalizer denies invalid read line aliases and preserves remote ~/, while bash-native-inspection avoids pipe/flag/quote false positives', async () => {
  // Invalid/reversed/conflicting read line aliases produce explicit errors
  assert.match(readLineAliasError({ file_path: 'a.txt', start_line: 20, end_line: 10 }), /end_line.*>=.*start/i)
  assert.match(readLineAliasError({ file_path: 'a.txt', start_line: 0, end_line: 5 }), /positive integer/i)
  assert.match(readLineAliasError({ file_path: 'a.txt', start_line: 1, offset: 5 }), /do not pass both/i)
  assert.equal(readLineAliasError({ file_path: 'a.txt', start_line: 10, end_line: 20 }), undefined)

  // Verify pre-execute actually denies reversed start_line/end_line instead of letting host default to lines 1..2000
  const hooks = new Map()
  const fakeCtx = { on: (ev, fn) => hooks.set(ev, fn) }
  applyNormalizer(fakeCtx, { guideNativeBashInspection: true })
  const preExec = hooks.get('tools/pre-execute')

  let calledRead = false
  const denied = await preExec(
    { name: 'read', arguments: { file_path: 'a.txt', start_line: 30, end_line: 10 }, agent: { session: makeSessionWithText('read') } },
    async () => { calledRead = true; return { kind: 'allow' } },
  )
  assert.equal(calledRead, false)
  assert.equal(denied.kind, 'deny')
  assert.equal(denied.info.code, 'INVALID_ARGS')

  // Remote host must NOT expand local Mac homedir or hard-redirect ~/ paths to local-expanded read
  const remotePlan = planNativeBashInspection({ command: 'cat ~/remote.txt' }, { expandHomePaths: false })
  assert.equal(remotePlan?.input, undefined)
  assert.equal(remotePlan?.compoundRead, undefined)
  const localTildePlan = planNativeBashInspection({ command: 'cat ~/local.txt' }, { expandHomePaths: true })
  assert.equal(localTildePlan?.input?.file_path, join(homedir(), 'local.txt'))

  const remoteRes = await preExec(
    { name: 'bash', arguments: { command: 'cat ~/remote.txt' }, host: { id: 'prod-box' }, agent: { session: makeSessionWithText('check') } },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(remoteRes.kind, 'allow', 'remote ~/ bash must pass through instead of expanding local Mac homedir')

  // False-positive bash-native-inspection checks: none of these may produce a hard redirect (input or compoundRead)
  for (const cmd of [
    'echo "a\\nb" | head -n 1',
    "printf 'a\\nb\\n' | sed -n '2p'",
    'cat -A foo.txt',
    'cat -',
    'head -n 0 foo.txt',
    'cat "~/literal.txt"',
  ]) {
    const plan = planNativeBashInspection({ command: cmd })
    assert.equal(plan?.input, undefined, `must not hard-route input for: ${cmd}`)
    assert.equal(plan?.compoundRead, undefined, `must not hard-route compoundRead for: ${cmd}`)
  }
  assert.equal(planNativeBashInspection({ command: 'cat foo.txt | head -n 20' })?.compoundRead, true)
})

test('redteam-20261215 P1: subagent-model-router clears stale uncommittedClaimed on non-failover idle and rolls back model.select when steer throws', async () => {
  const listeners = new Map()
  const addListener = (ev, fn) => {
    if (!listeners.has(ev)) listeners.set(ev, [])
    listeners.get(ev).push(fn)
  }
  const emit = (ev, payload) => {
    for (const fn of listeners.get(ev) ?? []) fn(payload)
  }
  const routeA = { provider: 'p1', model: 'm-a' }
  const routeB = { provider: 'p2', model: 'm-b' }
  const agentMap = new Map()
  const fakeCtx = {
    on: (ev, fn) => addListener(ev, fn),
    effect: () => {},
    logger: { info() {}, warn() {}, debug() {} },
    get(service) {
      if (service === 'agents') return { get: id => agentMap.get(id) }
      if (service === 'llm') return { resolve: () => ({ id: 'm', contextWindow: 200000 }), listProviders: () => ['p1', 'p2'] }
      if (service === 'subagentModelSelection') return { defaultRoute: () => routeA, allowedRoutes: () => [routeA, routeB] }
      return undefined
    },
  }
  applyRouter(fakeCtx, { maxFailoversPerChild: 4 })

  // Register a routed child via agent/created
  const selectedRoutes = []
  let activeRoute = routeA
  const steered = []
  let throwOnSteer = false
  const sessionEvents = []
  const child = {
    id: 'child-rt-1',
    session: {
      id: 'child-rt-1',
      header: { origin: 'subagent', delegationDepth: 1 },
      ownEvents: () => sessionEvents,
      snapshotEvents: () => sessionEvents,
    },
    inbox: { nextStep: [], nextTurn: [] },
    model: {
      current: () => activeRoute,
      select: (r) => {
        selectedRoutes.push(r)
        activeRoute = { provider: r.provider, model: r.model }
      },
    },
    steer: (msg) => {
      if (throwOnSteer) throw new Error('steer failed')
      steered.push(msg)
    },
  }
  agentMap.set(child.id, child)
  emit('agent/created', { agent: child, source: 'subagent' })

  const emitSessionEvent = (session, event) => {
    for (const fn of listeners.get('session/event') ?? []) fn(session, event)
  }

  // Turn 1: inbox claims message T1, then turn ends with non-failover error (ABORTED), settles to idle
  const turn1Msg = { id: 'turn1-msg', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN_ONE_ZOMBIE' }] }
  emit('agent/inbox/claimed', { agent: child, message: turn1Msg })
  emitSessionEvent(child.session, { type: 'turn/end', seq: 1, data: { reason: { kind: 'error', error: { code: 'ABORTED', message: 'user cancelled' } } } })
  emit('agent/status', { agent: child, status: 'idle' })

  // Turn 2: inbox claims message T2, then hits rate-limit failover -> idle
  const turn2Msg = { id: 'turn2-msg', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'TURN_TWO_REAL' }] }
  emit('agent/inbox/claimed', { agent: child, message: turn2Msg })
  emitSessionEvent(child.session, { type: 'turn/end', seq: 2, data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429 too many requests' } } } })
  emit('agent/status', { agent: child, status: 'idle' })

  assert.equal(steered.length, 1)
  const steeredText = steered[0].content.map(b => b.text).join('\n')
  assert.match(steeredText, /TURN_TWO_REAL/)
  assert.doesNotMatch(steeredText, /TURN_ONE_ZOMBIE/, 'Turn 1 zombie prompt must NOT resurrect on Turn 2 failover')

  // Rollback test: if steer throws after model.select, model.select must roll back to fromRoute
  const child2 = {
    ...child,
    id: 'child-rt-2',
    session: { id: 'child-rt-2', header: { origin: 'subagent', delegationDepth: 1 }, ownEvents: () => [], snapshotEvents: () => [] },
    model: {
      current: () => activeRoute,
      select: (r) => {
        selectedRoutes.push(r)
        activeRoute = { provider: r.provider, model: r.model }
      },
    },
  }
  agentMap.set(child2.id, child2)
  activeRoute = routeA
  selectedRoutes.length = 0
  throwOnSteer = true
  emit('agent/created', { agent: child2, source: 'subagent' })
  emit('agent/inbox/claimed', { agent: child2, message: { id: 't-rb', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ROLLBACK_TASK' }] } })
  emitSessionEvent(child2.session, { type: 'turn/end', seq: 1, data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', message: '429' } } } })
  emit('agent/status', { agent: child2, status: 'idle' })

  assert.equal(selectedRoutes.length, 2, 'must call select(next) then rollback select(from)')
  assert.equal(selectedRoutes[0].model, 'm-b')
  assert.equal(selectedRoutes[1].model, 'm-a')
  assert.deepEqual(activeRoute, routeA)
})

test('redteam-20261215 P1/P2: skill-search fixes /boost preemption, opt-outs, tightened regexes, subagent skip, workflow/ralph split, and dynamic search-agg label', async () => {
  const skills = [
    { name: 'boost', description: 'deep eng', content: 'BOOST_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'code-review', description: 'review', content: 'REVIEW_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'deep-research', description: 'research', content: 'RESEARCH_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'systematic-debugging', description: 'debug', content: 'DEBUG_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'ssh-server-setup', description: 'ssh', content: 'SSH_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'frontend-design', description: 'ui', content: 'UI_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'context7-mcp', description: 'docs', content: 'DOCS_BODY', invocation: { modelInvocable: true, userInvocable: true } },
  ]
  const hooks = new Map()
  const regs = new Map([
    ['workflow', { definition: { name: 'workflow' } }],
    ['ralph', { definition: { name: 'ralph' } }],
    ['deepseek_search', { definition: { name: 'deepseek_search' } }],
  ])
  const ctx = {
    logger: { warn() {} },
    on: (ev, fn) => hooks.set(ev, fn),
    tools: { register() {}, view: () => ({ registrations: regs }) },
    skills: {
      list: async () => skills,
      get: async name => skills.find(s => s.name === name),
    },
  }
  applySkills(ctx, { injectCapabilityManifest: false, restoreSlashGesture: true, skillIntentNudge: true })
  const preStep = hooks.get('agent/pre-step')
  const run = async (text, opts = {}) => {
    const session = {
      id: opts.id ?? 's',
      header: { cwd: '/tmp', ...(opts.subagent ? { origin: 'subagent', delegationDepth: 1 } : {}) },
      ownEvents: () => opts.events ?? [],
      snapshotEvents: () => opts.events ?? [],
    }
    const userMsg = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    const res = await preStep(
      { agent: { session }, step: 1, messages: [userMsg] },
      async () => ({ kind: 'enter', messages: [userMsg] }),
    )
    return (res.messages ?? []).slice(1)
  }

  // 1) Explicit /boost must not also emit code-review or systematic-debugging nudge
  const slashBoost = await run('/boost 帮我红队审查这个并发竞态 bug，根因未明')
  assert.equal(slashBoost.length, 1)
  assert.equal(slashBoost[0].source.kind, 'skill-invocation')
  assert.equal(slashBoost[0].source.name, 'boost')

  // 2) Unslashed high-risk concurrency red-team request must nudge boost, NOT code-review
  const boostFirst = await run('红队审查并定位这个并发竞态 bug 的根因')
  assert.equal(boostFirst.length, 1)
  assert.match(boostFirst[0].content[0].text, /skill_load\(\{"name":"boost"\}\)/)

  // 3) Already-loaded boost must suppress lower-priority systematic-debugging fallthrough
  const boostLoadedEvents = [{
    type: 'user/message', seq: 1,
    data: { id: 'b1', role: 'user', source: { kind: 'skill-invocation', name: 'boost', form: 'instructions' }, content: [{ type: 'text', text: 'BOOST_BODY' }] },
  }]
  const noFallthrough = await run('继续排查这个并发竞态故障，还是反复报错', { events: boostLoadedEvents })
  assert.equal(noFallthrough.length, 0)

  // 4) Opt-outs, resolved, explanation-only, and tightened regex false positives emit 0 nudges
  for (const prompt of [
    '不要做代码审查，直接改这行',
    '不用深度调研，简单答一下',
    '已经排查完故障了，帮我写总结',
    '不要跑工作流，我自己来',
    '解释一下什么是代码审查',
    '修复 ssh-remote.mjs 的 timeout bug',
    '在 ssh 上配置 nginx 反向代理',
    '重构 dashboard 后端接口和 SQL 查询',
    '看看咱们项目里的 API 文档',
    '运行 CI 流水线',
    '执行 GitHub Actions workflow',
  ]) {
    const msgs = await run(prompt)
    assert.equal(msgs.length, 0, `expected 0 nudges for: ${prompt}`)
  }

  // 5) Positive hits still fire accurately
  assert.match((await run('帮我配置 ssh 免密登录'))[0].content[0].text, /ssh-server-setup/)
  assert.match((await run('查一下 React 19 官方文档'))[0].content[0].text, /context7-mcp/)
  assert.match((await run('搭建一个新的 dashboard 页面'))[0].content[0].text, /frontend-design/)

  // 6) Subagent never receives skill/workflow nudges
  assert.equal((await run('帮我做一次代码审查并编排工作流', { subagent: true })).length, 0)

  // 7) Dynamic search-agg label only names actually mounted hidden tools
  const pluginIndex = renderDynamicPluginIndex(ctx, { session: { header: {} } })
  assert.match(pluginIndex, /`deepseek_search`/)
  assert.doesNotMatch(pluginIndex, /anysearch_search|exa_search|tavily_search/)
})

test('redteam-20261215 P2: focus-drift-guard exempts single-call batch tools, accurately describes mixed overthink streaks, and applies subagent multiplier to isMixedDrip', async () => {
  const hooks = new Map()
  applyFocusGuard({ on: (ev, fn) => hooks.set(ev, fn) }, {
    overthinkChars: 3000,
    overthinkStreak: 2,
    serialMicroSteps: 4,
    serialSingleCallSteps: 5,
    subagentMultiplier: 1.5,
    cooldownSteps: 1,
    goalAnchorInterval: 50,
  })
  const onEvent = hooks.get('session/event')
  const preStep = hooks.get('agent/pre-step')

  const assistantStep = (seq, rChars, calls) => ({
    type: 'assistant/message',
    seq,
    data: {
      message: {
        role: 'assistant',
        content: [
          ...(rChars > 0 ? [{ type: 'reasoning', text: 'x'.repeat(rChars) }] : []),
          ...calls.map((c, idx) => ({ type: 'tool-call', id: `tc-${seq}-${idx}`, name: c.name, arguments: JSON.stringify(c.args ?? {}) })),
        ],
      },
    },
  })

  // 1) 6 consecutive batched single calls (apply_patch, multi_edit>1, tool_gateway calls>1, web_search queries>1) -> 0 serial-micro notices
  const sBatch = { id: 'f-batch', header: {}, ownEvents: () => [] }
  const batched = [
    { name: 'apply_patch', args: { input: '*** Begin Patch\n*** End Patch' } },
    { name: 'multi_edit', args: { file_path: 'a.js', edits: [{ old: 'a', new: 'b' }, { old: 'c', new: 'd' }] } },
    { name: 'tool_gateway', args: { action: 'call', calls: [{ name: 't1', input: {} }, { name: 't2', input: {} }] } },
    { name: 'tool_gateway', args: { action: 'describe', names: ['t1', 't2'] } },
    { name: 'web_search', args: { queries: ['q1', 'q2'] } },
    { name: 'apply_patch', args: { input: '*** Begin Patch\n*** End Patch' } },
  ]
  batched.forEach((call, i) => onEvent(sBatch, assistantStep(i + 1, 100, [call])))
  const rBatch = await preStep({ agent: { session: sBatch }, step: 7, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(rBatch.messages.length, 0)

  // 2) Mixed overthink streak (3500+1 call, then 10000+2 calls) does NOT falsely claim >9000 on both steps, and resets cleanly
  const sOver = { id: 'f-over', header: {}, ownEvents: () => [] }
  onEvent(sOver, assistantStep(1, 3500, [{ name: 'read', args: { file_path: 'a.js' } }]))
  onEvent(sOver, assistantStep(2, 10000, [{ name: 'read', args: { file_path: 'b.js' } }, { name: 'read', args: { file_path: 'c.js' } }]))
  const rOver = await preStep({ agent: { session: sOver }, step: 3, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(rOver.messages.length, 1)
  const overText = rOver.messages[0].content[0].text
  assert.match(overText, /heavy reasoning \(>3000 chars, including >9000-char bursts\)/)
  assert.doesNotMatch(overText, /2 consecutive steps with >9000-char reasoning/)
  // Commit receipt & do a 0-tool-call step, then 2x 3500 single-call steps -> must report <=1 action, no stale extreme/multiCall flag
  onEvent(sOver, { type: 'user/message', seq: 3, data: rOver.messages[0] })
  onEvent(sOver, assistantStep(4, 100, []))
  onEvent(sOver, assistantStep(5, 3500, [{ name: 'read', args: { file_path: 'd.js' } }]))
  onEvent(sOver, assistantStep(6, 3500, [{ name: 'read', args: { file_path: 'e.js' } }]))
  const rOver2 = await preStep({ agent: { session: sOver }, step: 7, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(rOver2.messages.length, 1)
  assert.match(rOver2.messages[0].content[0].text, />3000-char reasoning and <=1 action/)

  // 3) Subagent mixed drip (4 edits + 4 reads => serialSingleStreak=8 >= ceil(5*1.5)=8, serialMicroStreak=4 < ceil(4*1.5)=6)
  const sSub = { id: 'f-sub', header: { origin: 'subagent', delegationDepth: 1 }, ownEvents: () => [] }
  for (let i = 1; i <= 4; i++) onEvent(sSub, assistantStep(i, 100, [{ name: 'edit', args: { file_path: `f${i}.js` } }]))
  for (let i = 5; i <= 8; i++) onEvent(sSub, assistantStep(i, 100, [{ name: 'read', args: { file_path: `r${i}.js` } }]))
  const rSub = await preStep({ agent: { session: sSub }, step: 9, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(rSub.messages.length, 1)
  assert.match(rSub.messages[0].content[0].text, /8 consecutive single-tool steps/)
})

test('redteam-20261215 P2: ssh-remote emits structured presentationMeta without violating strict { text } schema, and session-evidence isolates cross-host/failed ssh', async () => {
  let registered
  const ctx = {
    subprocess: {
      resolveExecutable: async () => '/usr/bin/ssh',
      spawn: () => ({
        collected: { stdout: { readFrom: () => ({ text: 'ok' }) }, stderr: { readFrom: () => ({ text: '' }) } },
        done: Promise.resolve({ exitCode: 1, signal: null, status: 'exited' }),
      }),
    },
    tools: { register: (def) => { registered = def } },
  }
  applySsh(ctx, {})
  const val = await registered.execute({ host: 'prod-box', script: 'false', shell: 'posix' }, { signal: new AbortController().signal })
  assert.deepEqual(Object.keys(val), ['text'], 'output value must stay strictly { text } for schema compliance')
  const meta = registered.output.presentationMeta({ host: 'prod-box', script: 'false', shell: 'posix' }, val)
  assert.equal(meta.leanSsh.host, 'prod-box')
  assert.equal(meta.leanSsh.exitCode, 1)
  assert.equal(meta.leanSsh.timedOut, false)

  // Local workspace check must NOT go stale due to remote ssh call
  const localEv = freshEvidence()
  foldEvidence(localEv, { type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } }, '/tmp/local')
  foldEvidence(localEv, { type: 'tool/result', data: { callId: 'b1', isError: false, meta: { leanBash: { kind: 'foreground', exitCode: 0 } } } }, '/tmp/local')
  assert.equal(staleCheck(localEv), false)
  foldEvidence(localEv, { type: 'tool/call', data: { callId: 's1', name: 'ssh', arguments: JSON.stringify({ host: 'prod-box', script: 'systemctl restart app' }) } }, '/tmp/local')
  foldEvidence(localEv, { type: 'tool/result', data: { callId: 's1', isError: false, meta: { leanSsh: { host: 'prod-box', shell: 'posix', exitCode: 0, signal: null, timedOut: false, aborted: false } } } }, '/tmp/local')
  assert.equal(staleCheck(localEv), false, 'remote ssh must not stale local workspace check')

  // Remote workspace check: failed/timedOut/other-host ssh must NOT stale; same-host exitCode=0 (incl. PTC) MUST stale
  const remEv = freshEvidence()
  foldEvidence(remEv, { type: 'workspace-root/change', data: { host: { id: 'prod-box', cwd: '/srv/app' } } }, '/tmp/local')
  foldEvidence(remEv, { type: 'tool/call', data: { callId: 'rb1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } })
  foldEvidence(remEv, { type: 'tool/result', data: { callId: 'rb1', isError: false, meta: { leanBash: { kind: 'foreground', exitCode: 0 } } } })
  // Failed ssh (exit 1)
  foldEvidence(remEv, { type: 'tool/call', data: { callId: 'rs1', name: 'ssh', arguments: JSON.stringify({ host: 'prod-box', script: 'touch x' }) } })
  foldEvidence(remEv, { type: 'tool/result', data: { callId: 'rs1', isError: false, meta: { leanSsh: { host: 'prod-box', shell: 'posix', exitCode: 1, signal: null, timedOut: false, aborted: false } } } })
  assert.equal(staleCheck(remEv), false)
  // Timed-out ssh
  foldEvidence(remEv, { type: 'tool/call', data: { callId: 'rs2', name: 'ssh', arguments: JSON.stringify({ host: 'prod-box', script: 'sleep 99' }) } })
  foldEvidence(remEv, { type: 'tool/result', data: { callId: 'rs2', isError: false, meta: { leanSsh: { host: 'prod-box', shell: 'posix', exitCode: 0, signal: null, timedOut: true, aborted: false } } } })
  assert.equal(staleCheck(remEv), false)
  // Different host ssh
  foldEvidence(remEv, { type: 'tool/call', data: { callId: 'rs3', name: 'ssh', arguments: JSON.stringify({ host: 'other-box', script: 'touch x' }) } })
  foldEvidence(remEv, { type: 'tool/result', data: { callId: 'rs3', isError: false, meta: { leanSsh: { host: 'other-box', shell: 'posix', exitCode: 0, signal: null, timedOut: false, aborted: false } } } })
  assert.equal(staleCheck(remEv), false)
  // Same-host PTC ssh with exitCode=0 DOES invalidate check
  foldEvidence(remEv, { type: 'tool/ptc-dispatch-start', data: { parentCallId: 'p1', subCallId: 'sub1', name: 'ssh', arguments: JSON.stringify({ host: 'prod-box', script: 'touch x' }) } })
  foldEvidence(remEv, { type: 'tool/ptc-dispatch', data: { parentCallId: 'p1', subCallId: 'sub1', name: 'ssh', isError: false, meta: { leanSsh: { host: 'prod-box', shell: 'posix', exitCode: 0, signal: null, timedOut: false, aborted: false } } } })
  assert.equal(staleCheck(remEv), true)
})

test('redteam-20261215 P2: rules-hybrid fullRefresh retires deleted chapters, records oversize receipts, and handles near-limit section 0 safely', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-rt-rules-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const rulesFile = join(dir, 'AGENTS.md')
  const repoDir = join(dir, 'repo')
  await mkdir(join(repoDir, '.git'), { recursive: true })
  await writeFile(rulesFile, '# Rules\n\n## 0. 核心\n\n- CORE_V1\n\n## 9. 临时章\n\n- TEMP_V1\n')

  const hooks = new Map()
  const registeredTools = new Map()
  const fs = {
    resolve: async (f, { cwd }) => resolvePath(cwd, f),
    stat: async f => { const info = await stat(f); return { type: info.isFile() ? 'file' : 'directory', size: info.size } },
    readBytes: async (f, signal) => readFile(f, { signal }),
  }
  const ctx = {
    logger: { warn() {} },
    get: key => key === 'fs' ? fs : undefined,
    on: (ev, fn) => hooks.set(ev, fn),
    tools: { register: def => registeredTools.set(def.name, def) },
  }
  applyRules(ctx, { rulesFile, mode: 'full', mandatoryFraming: true, inlineProjectRulesMaxBytes: 0 })

  const events = []
  const session = {
    id: 'rules-rt',
    header: { cwd: repoDir },
    ownEvents: () => events,
    snapshotEvents: () => events,
  }
  const commit = (msg) => {
    const ev = { type: 'user/message', seq: events.length + 1, data: msg }
    events.push(ev)
    hooks.get('session/event')(session, ev)
  }

  // Initial load injects chapters 0 and 9
  const step1 = await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  for (const m of step1.messages) commit(m)

  // Delete chapter 9, add oversize chapter 5 (>65536B), and make chapter 0 near-limit (65450B)
  const nearLimitCore = 'a'.repeat(65450)
  const oversizeCh5 = 'b'.repeat(66000)
  await writeFile(rulesFile, `# Rules\n\n## 0. 核心\n\n${nearLimitCore}\n\n## 5. 超大章\n\n${oversizeCh5}\n`)

  const inbox = {
    nextStep: [],
    append(_lane, msg) { this.nextStep.push(msg) },
  }
  const ruleLoad = registeredTools.get('rule_load')
  const res = await ruleLoad.execute({ refreshCore: true }, { agent: { session, inbox } })
  assert.doesNotMatch(res.text, /rule_load failed/i)
  assert.ok(inbox.nextStep.length >= 1)
  // Every emitted notice must fit <= 65536 bytes and carry non-empty entries or oversize receipts (no header-only empty core)
  for (const msg of inbox.nextStep) {
    assert.ok(Buffer.byteLength(msg.content[0].text) <= 65536)
    const rulesMeta = msg.source.rules
    assert.ok(rulesMeta.entries.length > 0 || (Array.isArray(rulesMeta.oversize) && rulesMeta.oversize.length > 0), 'must not emit empty header-only batch')
  }
  const allEntries = inbox.nextStep.flatMap(m => m.source.rules.entries)
  const allOversize = inbox.nextStep.flatMap(m => m.source.rules.oversize ?? [])
  assert.ok(allEntries.some(e => e.number === 9 && e.digest === null), 'deleted chapter 9 must be retired with digest:null')
  assert.ok(allOversize.some(e => e.number === 5), 'oversize chapter 5 must carry oversize receipt')

  // Commit refresh notices and verify next pre-step does NOT re-emit duplicate removal or oversize warnings
  for (const m of inbox.nextStep) commit(m)
  const step2 = await hooks.get('agent/pre-step')({ agent: { session }, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(step2.messages.length, 0, 'after committed fullRefresh, next pre-step must be clean with zero duplicate notices')
})

test('20261216-netpar: bash-readonly-check admits bounded read-only network/system diagnostics for parallel execution and fails closed on every mutating/unbounded/exec variant', () => {
  const mustAllow = [
    'ping -c 3 -W 1500 172.19.81.141 2>&1 | tail -n 8; echo "--- exit: $? ---"',
    'echo "== 本机路由/接口 =="; route -n get 172.19.81.141 2>&1 | head -n 12; echo; echo "== ARP =="; arp -n 172.19.81.141 2>&1',
    'echo "== 本机信息 =="; sw_vers 2>/dev/null | head -n 3; ifconfig en1 2>/dev/null | grep -E "inet |status"; host 172.19.81.141 2>&1 | head -n 5',
    'dig +short @8.8.8.8 -x 172.19.81.141',
    'nc -z -G 1 -w 1 172.19.81.141 445 2>/dev/null',
    'ping -c 3 172.19.81.141 2>/dev/null',
    'date +%s 2>/dev/null',
    'nc -zv -w 2 172.19.81.141 22',
    'command -v nmap dig',
    'netstat -rn | head -n 20',
    'scutil --dns | head -n 20',
    'networksetup -listallhardwareports',
    'hostname -s',
    'uptime && arch && nproc',
    'timeout 8 smbutil view -N //172.19.81.141 2>&1 | head -n 20',
    'timeout 70 nmap -Pn -n -T4 -p 135,139,445,3389,5985,5986,22,80,443 --version-light 172.19.81.141 2>&1 | tail -n 30',
  ]
  for (const cmd of mustAllow) {
    assert.equal(isReadOnlyBashCommand(cmd), true, `expected read-only concurrency ALLOW for: ${cmd}`)
    assert.equal(isReadOnlyBashArgs({ command: cmd }), true)
    assert.equal(planNativeBashInspection({ command: cmd }), undefined, `network diagnostic must not be redirected to native file read/grep/glob: ${cmd}`)
  }

  const mustReject = [
    'ping 172.19.81.141', // unbounded
    'ping -f -c 3 172.19.81.141', // flood
    'ping -c 999 172.19.81.141', // excessive count
    'arp -d 172.19.81.141', // delete entry
    'arp -ad', // combined delete flag
    'arp -s 172.19.81.141 aa:bb:cc:dd:ee:ff', // set entry
    'arp -f /tmp/hosts', // batch file
    'route delete default',
    'route -n add 10.0.0.0/8 172.19.81.1',
    'route flush',
    'route monitor',
    'ifconfig en1 down',
    'ifconfig en1 inet 10.0.0.5 netmask 255.255.255.0',
    'dig -f /etc/passwd',
    'nc -e /bin/sh 172.19.81.141 4444',
    'nc -l 8080',
    'nc -z 172.19.81.141 445', // missing timeout
    'command rm -rf /tmp/x',
    'command -p sh',
    'netstat -z', // zeroes interface counters
    'netstat -w 1', // continuous stream
    'scutil --set HostName pwned',
    'scutil', // interactive
    'networksetup -setdnsservers Wi-Fi 1.1.1.1',
    'smbutil view //user:pass@172.19.81.141',
    'nmap --script smb-os-discovery 172.19.81.141',
    'nmap -sC 172.19.81.141',
    'nmap -A 172.19.81.141',
    'nmap -oN /tmp/scan.txt 172.19.81.141',
    'timeout 5 rm -rf /tmp/x',
    'timeout 5 bash -c "echo hi"',
    'timeout 1h ping -c 1 172.19.81.141',
    'timeout 1 timeout 1 timeout 1 echo hi',
    'hostname pwned',
    'dns-sd -G v4 172.19.81.141 2>/dev/null & sleep 2; kill %1',
    'ping -c 3 172.19.81.141 2>/dev/null > /tmp/out.txt',
    'ping -c 3 172.19.81.141 2>/dev/null.txt',
  ]
  for (const cmd of mustReject) {
    assert.equal(isReadOnlyBashCommand(cmd), false, `expected fail-closed REJECT for: ${cmd}`)
  }

  // Read-only network probes must also NOT stale local workspace test checks in session-evidence
  const ev = freshEvidence()
  foldEvidence(ev, { type: 'tool/call', data: { callId: 'b1', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } }, '/tmp/ws')
  foldEvidence(ev, { type: 'tool/result', data: { callId: 'b1', isError: false, meta: { leanBash: { kind: 'foreground', exitCode: 0 } } } }, '/tmp/ws')
  foldEvidence(ev, { type: 'tool/call', data: { callId: 'n1', name: 'bash', arguments: JSON.stringify({ command: 'ping -c 3 172.19.81.141 && arp -n 172.19.81.141' }) } }, '/tmp/ws')
  foldEvidence(ev, { type: 'tool/result', data: { callId: 'n1', isError: false, meta: { leanBash: { kind: 'foreground', exitCode: 0 } } } }, '/tmp/ws')
  assert.equal(staleCheck(ev), false)
})

test('20261216-redteam5 P1-1 & P2-1: transparently routed bash native reads bypass 12KB bash truncation, cross-dedupe with read, feed session-evidence and satisfy subagent-settlement-guard', async t => {
  const ws = await realpath(await mkdtemp(join(tmpdir(), 'lean-rt5-natread-')))
  t.after(() => rm(ws, { recursive: true, force: true }))
  const bigPath = join(ws, 'big.ts')
  const lines = Array.from({ length: 450 }, (_, i) => `export const line_${String(i + 1).padStart(3, '0')} = "${'x'.repeat(72)}";`)
  await writeFile(bigPath, lines.join('\n') + '\n', 'utf8')

  const [{ Context }, { createScope, bindScopeParent }, { ToolStep }, { Session, SESSION_FORMAT_VERSION }] = await Promise.all(
    ['cordis', 'dsh-scope', 'dsh-tools/pipeline', 'dsh-session'].map(n => runtime('@deepseek-ai/' + n)),
  )
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('workingDirectory', {
    get: () => ws,
    ensure: () => ws,
  })
  const policy = { mode: 'read-only', workspaceRoot: ws }
  ctx.provide('sandboxPolicy', { defaultMode: 'read-only', get: () => policy, resolve: () => policy })
  for (const [pkg, cfg] of [
    ['dsh-fs-local', {}],
    ['dsh-subprocess-local', {}],
    ['dsh-sandbox-local', {}],
    ['dsh-bash-local', { cwd: ws, timeoutMs: 5000 }],
    ['dsh-shell-env', {}],
    ['dsh-tool-fs', {}],
    ['dsh-tool-bash', {}],
  ]) {
    const mod = await runtime('@deepseek-ai/' + pkg)
    await ctx.plugin(mod.default ?? mod, cfg)
  }
  let owner
  await ctx.plugin({ name: 'rt5-agents', inject: ['agents', 'tools'], apply(c) { owner = c } })

  const leanKey = {}
  const lean = createScope(ctx, leanKey).ctx
  const resident = ['read', 'bash', 'grep', 'glob']
  await lean.plugin({ name: 'rt5-bootstrap', apply: applyBootstrap }, {
    bootstrapTools: resident,
    residentTools: resident,
    compactionTools: resident,
    startPromoted: true,
    includeSubagents: false,
  })
  await lean.plugin({ name: 'rt5-normalizer', apply: applyNormalizer }, {
    guideNativeBashInspection: true,
    enforceNativeInspection: true,
    routeNativeReads: true,
    dedupeRecentReads: true,
    maxBashInlineBytes: 12288,
  })

  const session = Session.create('rt5-natread', [], {
    version: SESSION_FORMAT_VERSION,
    id: 'rt5-natread',
    createdAt: Date.now(),
    isSeeded: false,
    agentPreset: 'lean',
    cwd: ws,
  })
  const agent = { id: 'rt5-natread', session }
  bindScopeParent(agent, leanKey)
  agent.ctx = createScope(owner, agent).ctx
  await agent.ctx.agents.register(agent)

  const step = ToolStep.capture(ctx.tools, agent)
  const run = async (id, name, args) => (await ctx.tools.execute({
    agent,
    toolStep: step,
    signal: new AbortController().signal,
    calls: [{ id, name, arguments: JSON.stringify(args) }],
  })).results[0].result

  // 1) Routed bash cat on ~42KB 450-line file must NOT be truncated at 12288B
  const r1 = await run('call-cat-1', 'bash', { command: 'cat big.ts', description: 'read big.ts' })
  assert.equal(r1.isError, false, r1.error?.message)
  const text1 = r1.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
  assert.ok(text1.startsWith('[LEAN native read]\n'), 'expected [LEAN native read] prefix')
  assert.ok(text1.includes('line_001') && text1.includes('line_450'), 'must retain all 450 lines without 12KB bash truncation')
  assert.ok(!text1.includes('[lean output truncated'), 'routed native read must not be truncated by maxBashInlineBytes')
  assert.ok(Buffer.byteLength(text1, 'utf8') > 35000, `expected >35KB intact native read output, got ${Buffer.byteLength(text1, 'utf8')}`)
  assert.equal(resolvePath(r1.meta?.leanNativeRead?.path ?? ''), resolvePath(bigPath), 'presentationMeta must expose leanNativeRead.path')

  // 2) Cross-dedupe: native read of the exact same file immediately after routed bash cat must fold as unchanged duplicate
  const r2 = await run('call-read-2', 'read', { file_path: 'big.ts' })
  assert.equal(r2.isError, false, r2.error?.message)
  const text2 = r2.content.filter(c => c.type === 'text').map(c => c.text).join('\n')
  assert.match(text2, /\[lean: unchanged duplicate read/, 'native read immediately after routed bash cat must cross-dedupe')

  // 3) session-evidence records routed bash read in read[] via meta.leanNativeRead
  const ev = freshEvidence()
  const callEv = { type: 'tool/call', data: { callId: 'call-cat-1', name: 'bash', arguments: JSON.stringify({ command: 'cat big.ts', description: 'read big.ts' }) } }
  const resEv = { type: 'tool/result', data: { callId: 'call-cat-1', isError: false, meta: r1.meta } }
  foldEvidence(ev, callEv, ws)
  const folded = foldEvidence(ev, resEv, ws)
  assert.equal(folded?.name, 'read')
  assert.deepEqual(folded?.read, [resolvePath(bigPath)], 'session-evidence must record routed bash read in read[]')

  // 4) subagent-settlement-guard recognizes meta.leanNativeRead as inspecting a delivered file
  const listeners = new Map()
  const injected = []
  const guardCtx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    get() { return undefined },
    logger: { warn() {} },
  }
  applySettlementGuard(guardCtx, { requireActionOnStop: true, coldReconcile: false })
  let seq = 0
  const events = []
  const guardSession = {
    id: 'rt5-guard',
    header: { cwd: ws },
    get seq() { return events.length },
    isOwnSeq: () => true,
    ownEvents: () => [...events],
    push(type, data) {
      const e = { seq: seq++, type, data, time: Date.now() }
      events.push(e)
      for (const fn of (listeners.get('session/event') ?? [])) fn(guardSession, e)
    },
  }
  guardSession.push('turn/start', { turn: 1 })
  guardSession.push('subagent/catalog', { childId: 'child-1', name: 'worker-a', mode: 'continuable' })
  guardSession.push('user/message', { source: { kind: 'subagent-settled', senderSessionId: 'child-1', stopReason: 'completed' }, content: [{ type: 'text', text: 'Saved `big.ts`.' }] })
  guardSession.push('tool/call', callEv.data)
  guardSession.push('tool/result', resEv.data)
  guardSession.push('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Checked big.ts.' }] } })
  for (const fn of (listeners.get('agent/turn-stopping') ?? [])) {
    await fn({ agent: { id: 'rt5-guard', session: guardSession, inject: m => injected.push(m) }, turn: 1, signal: new AbortController().signal })
  }
  assert.equal(injected.length, 0, 'routed bash read with meta.leanNativeRead must satisfy subagent deliverable inspection')
})

test('20261216-redteam5 P1-2: specialized binary/structured Python/Node probes are exempt, and generic scripted probes allow retry after 1 warning', async () => {
  const exemptProbes = [
    `python3 -c "import pdfplumber; print(pdfplumber.open('doc.pdf').pages[0].extract_text())"`,
    `python3 -c "import zipfile; z = zipfile.ZipFile('pkg.zip'); print(z.namelist())"`,
    `python3 -c "import json; d = json.load(open('data.json')); print(len(d))"`,
    `python3 -c "from PIL import Image; print(Image.open('shot.png').size)"`,
    `python3 -c "from pathlib import Path; print(Path('app.asar').read_bytes()[:16])"`,
    `python3 -c "with open('blob.bin', 'rb') as f: print(f.read(32))"`,
    `node -e "const fs = require('fs'); console.log(fs.readFileSync('app.asar').readUInt32LE(0))"`,
    `node -e "const fs = require('fs'); const z = require('zlib'); console.log(z.gunzipSync(fs.readFileSync('a.gz')).length)"`,
  ]
  for (const command of exemptProbes) {
    assert.equal(
      planNativeBashInspection({ command }, { enforceNativeInspection: true }),
      undefined,
      `specialized binary/format probe must not be blocked: ${command}`,
    )
  }

  // Generic scripted text probe: flagged once with scripted=true, then allowed on retry in the same turn
  const plainScript = `python3 -c "print(open('src/app.ts').read()[:200])"`
  const plan = planNativeBashInspection({ command: plainScript }, { enforceNativeInspection: true })
  assert.equal(plan?.tool, 'run_code')
  assert.equal(plan?.scripted, true)

  const hooks = new Map()
  applyNormalizer({
    on(event, fn) { hooks.set(event, fn) },
    get() { return undefined },
    logger: { warn() {} },
  }, { guideNativeBashInspection: true, enforceNativeInspection: true, routeNativeReads: true })

  const session = { id: 'rt5-script-retry', header: { cwd: '/tmp/ws', agentPreset: 'lean' }, ownEvents: () => [] }
  const declarations = [{ name: 'run_code', host: 'bound' }, { name: 'read', host: 'bound' }, { name: 'bash', host: 'bound' }]
  const toolStep = { declarations, declares: def => declarations.some(d => d.name === def?.name) }
  const agent = {
    id: 'rt5-script-retry',
    session,
    ctx: { tools: { get: name => ({ name, host: 'bound' }) } },
  }
  const makeExec = callId => ({
    name: 'bash',
    callId,
    rootCallId: callId,
    definition: { name: 'bash', host: 'bound' },
    arguments: { command: plainScript, description: 'probe' },
    agent,
    toolStep,
    signal: new AbortController().signal,
  })
  const first = await hooks.get('tools/pre-execute').call({}, makeExec('s1'), async () => ({ kind: 'allow' }))
  assert.equal(first.kind, 'deny', '1st generic scripted text probe should warn/deny once')
  const second = await hooks.get('tools/pre-execute').call({}, makeExec('s2'), async () => ({ kind: 'allow' }))
  assert.equal(second.kind, 'allow', '2nd retry of same scripted probe in same turn must be allowed (no infinite deadlock)')
})

test('20261216-redteam5 P1-3: rg/grep/find/ls with flags unsupported by native grep/glob are not blocked while plain lookups stay intercepted', () => {
  const mustBypass = [
    'rg --no-ignore foo src/',
    'rg --no-ignore-vcs foo src/',
    'rg --hidden foo src/',
    'rg -P "(?<=foo)bar" src/',
    'rg -U "foo\\nbar" src/',
    'rg -c TODO src/',
    'rg -v comment config.ini',
    'rg -L copyright src/',
    'rg -o "[0-9]+" src/',
    'rg --files -g "*.ts"',
    'rg -uu pattern .',
    'grep -v "^#" config.ini | head -n 20',
    'grep -c ERROR app.log',
    'grep -oE "[a-f0-9]{8}" ids.txt',
    'find . -maxdepth 2 -type d',
    'find . -type l',
    'find src -mindepth 2 -name "*.ts"',
    'ls -a src/',
    'ls -A src/',
  ]
  for (const command of mustBypass) {
    assert.equal(
      planNativeBashInspection({ command }, { enforceNativeInspection: true }),
      undefined,
      `unsupported flag/mode must NOT be blocked by enforceNativeInspection: ${command}`,
    )
  }

  const mustIntercept = [
    ['rg -n term src/ | head -20', 'grep'],
    ['grep -rn TODO src/', 'grep'],
    ['find src -type f -name "*.ts"', 'glob'],
    ['find src -name "*.mjs"', 'glob'],
    ['ls src/', 'glob'],
    ['ls -1 src/', 'glob'],
  ]
  for (const [command, expectedTool] of mustIntercept) {
    const plan = planNativeBashInspection({ command }, { enforceNativeInspection: true })
    assert.equal(plan?.tool, expectedTool, `plain lookup should still intercept to ${expectedTool}: ${command}`)
    assert.equal(plan?.lookup, true)
  }
})

test('20261216-redteam5 P1-4: official-run-code unwraps stacked execHost without losing tool-bootstrap isConcurrencySafe or withBashOutcome', async t => {
  const [{ Context }, { createScope, bindScopeParent }, { ToolStep }, { Session, SESSION_FORMAT_VERSION }] = await Promise.all(
    ['cordis', 'dsh-scope', 'dsh-tools/pipeline', 'dsh-session'].map(n => runtime('@deepseek-ai/' + n)),
  )
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  for (const pkg of ['dsh-fs-local', 'dsh-subprocess-local', 'dsh-sandbox-local']) {
    const mod = await runtime('@deepseek-ai/' + pkg)
    await ctx.plugin(mod.default ?? mod, {})
  }
  const policy = { mode: 'read-only' }
  ctx.provide('sandboxPolicy', { defaultMode: 'read-only', get: () => policy, resolve: () => policy })
  ctx.provide('workingDirectory', { ensure: agent => agent.session.header.cwd })
  const node = join(homedir(), '.dsh', 'bin', 'node-current', 'node')
  await ctx.plugin((await runtime('@deepseek-ai/dsh-ptc-runtime-node')).default, {
    replScoped: true,
    nodePath: process.env.DSH_TEST_NODE_PATH ?? node,
  })
  const baseBash = {
    name: 'bash',
    description: 'Run shell command',
    host: 'bound',
    parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: v.stdout.text }] },
    execute: async () => ({ kind: 'foreground', exitCode: 0, timedOut: false, aborted: false, stdout: { text: 'ok' }, stderr: { text: '' } }),
  }
  const execHostBash = {
    ...baseBash,
    origin: baseBash,
    description: 'Runs on host (default: local).',
    parameters: { ...baseBash.parameters, properties: { ...baseBash.parameters.properties, host: { type: 'string' } } },
    resolveHost: () => ({ id: 'local' }),
  }
  ctx.tools.register(execHostBash)

  let owner
  await ctx.plugin({ name: 'rt5-p14-agents', inject: ['agents', 'tools'], apply(c) { owner = c } })
  const leanKey = {}
  const lean = createScope(ctx, leanKey).ctx
  await lean.plugin({ name: 'rt5-p14-bootstrap', apply: applyBootstrap }, {
    bootstrapTools: ['bash', 'run_code'],
    residentTools: ['bash', 'run_code'],
    compactionTools: ['bash', 'run_code'],
    startPromoted: true,
    includeSubagents: false,
    keptSections: ['tools:lean-sdk'],
  })
  await lean.plugin(officialRunCode, { bindingTools: ['bash'] })

  const agent = {
    id: 'rt5-p14-agent',
    session: Session.create('rt5-p14-agent', [], {
      version: SESSION_FORMAT_VERSION,
      id: 'rt5-p14-agent',
      createdAt: Date.now(),
      isSeeded: false,
      agentPreset: 'lean',
      cwd: tmpdir(),
    }),
  }
  bindScopeParent(agent, leanKey)
  agent.ctx = createScope(owner, agent).ctx
  await agent.ctx.agents.register(agent)

  // Outer native bash still has host parameter AND bootstrap concurrency/outcome wrappers
  const nativeBash = ctx.tools.get('bash', agent)
  assert.equal(nativeBash.parameters.properties.host?.type, 'string')
  assert.equal(nativeBash.isConcurrencySafe, isReadOnlyBashArgs)
  assert.equal(typeof nativeBash.output.presentationMeta, 'function')

  // Unwrapped PTC binding strips resolveHost and host parameter while preserving isConcurrencySafe and presentationMeta
  const step = ToolStep.capture(ctx.tools, agent)
  const sdk = (await ctx.systemPrompt.assemble({
    scope: agent,
    agent,
    session: agent.session,
    toolStep: step,
    signal: new AbortController().signal,
  })).sections.find(s => s.name === 'tools:lean-sdk')?.text ?? ''
  assert.match(sdk, /bash: \{/)
  assert.doesNotMatch(sdk, /\bhost\??: string/)

  const ptcReg = ctx.tools.get('run_code', agent)
  assert.ok(ptcReg)
  // Execute two read-only bash calls concurrently inside run_code and inspect the unwrapped binding directly via PtcToolRegistry
  const codeRes = await ctx.tools.execute({
    agent,
    toolStep: step,
    signal: new AbortController().signal,
    calls: [{
      id: 'rt5-p14-rc',
      name: 'run_code',
      arguments: JSON.stringify({
        description: 'check bash binding',
        code: 'inspect(await Promise.all([tools.bash({command:"git status",description:"s1"}), tools.bash({command:"git diff",description:"s2"})]));',
      }),
    }],
  })
  assert.equal(codeRes.results[0].result.isError, false, codeRes.results[0].result.error?.message)
  // Verify directly on the unwrapped binding via ToolStep / PtcToolRegistry internals exposed in tools/execute hook
  const seenBindings = []
  lean.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'bash' && exec.parent) seenBindings.push(exec.definition)
    return next()
  })
  await ctx.tools.execute({
    agent,
    toolStep: step,
    signal: new AbortController().signal,
    calls: [{
      id: 'rt5-p14-rc2',
      name: 'run_code',
      arguments: JSON.stringify({
        description: 'inspect nested bash definition',
        code: 'inspect(await tools.bash({command:"git status",description:"s3"}));',
      }),
    }],
  })
  assert.equal(seenBindings.length, 1)
  assert.equal(seenBindings[0].resolveHost, undefined, 'PTC binding must strip resolveHost')
  assert.equal(seenBindings[0].parameters.properties.host, undefined, 'PTC binding must strip host parameter')
  assert.equal(seenBindings[0].isConcurrencySafe, isReadOnlyBashArgs, 'PTC binding must preserve tool-bootstrap isConcurrencySafe')
  assert.equal(typeof seenBindings[0].output.presentationMeta, 'function', 'PTC binding must preserve withBashOutcome presentationMeta')
  const meta = seenBindings[0].output.presentationMeta(
    { command: 'git status' },
    { kind: 'foreground', exitCode: 0, timedOut: false, aborted: false },
  )
  assert.deepEqual(meta?.leanBash, { kind: 'foreground', exitCode: 0, timedOut: false })
})

test('20261216-redteam5 P2-2 & P2-3: subagent-settlement-guard preserves compaction anchors under requireActionOnStop, skips omittedClosing on stop, reconciles cold settlements, and metrics classifies non-stop guard notices as advisory', async () => {
  const makeGuard = (config = {}, servicesMap = new Map()) => {
    const listeners = new Map()
    const injected = []
    const ctx = {
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
      },
      get(name) { return servicesMap.get(name) },
      logger: { warn() {} },
    }
    applySettlementGuard(ctx, config)
    let seq = 0
    const events = []
    const session = {
      id: 'rt5-p22',
      get seq() { return events.length },
      isOwnSeq: () => true,
      ownEvents: () => [...events],
      push(type, data, time = Date.now()) {
        const e = { seq: seq++, type, data, time }
        events.push(e)
        for (const fn of (listeners.get('session/event') ?? [])) fn(session, e)
        return e
      },
    }
    const agent = { id: 'rt5-p22', session, inject: m => injected.push(m) }
    const fireStop = async turn => {
      for (const fn of (listeners.get('agent/turn-stopping') ?? [])) {
        await fn({ agent, turn, signal: new AbortController().signal })
      }
    }
    const firePreStep = async (step, messages = []) => {
      const fns = listeners.get('agent/pre-step') ?? []
      let idx = 0
      const next = async () => (idx < fns.length ? fns[idx++]({ agent, step }, next) : { kind: 'enter', messages })
      return next()
    }
    return { session, injected, fireStop, firePreStep }
  }

  // Case 1: pure-text completed settlement followed by compaction BEFORE assistant reply must STILL emit compaction anchor
  const g1 = makeGuard({ requireActionOnStop: true, coldReconcile: false })
  g1.session.push('turn/start', { turn: 1 })
  g1.session.push('subagent/catalog', { childId: 'c1', name: 'reviewer', mode: 'continuable' })
  g1.session.push('user/message', {
    source: { kind: 'subagent-settled', senderSessionId: 'c1', stopReason: 'completed' },
    content: [{ type: 'text', text: 'Found race condition in cache invalidation.' }],
  })
  g1.session.push('compaction/end', { summary: 'compacted' })
  const pre1 = await g1.firePreStep(2)
  assert.equal(pre1.messages.length, 1, 'compaction anchor must be emitted for pure-text settlement compacted before reply')
  assert.match(pre1.messages[0].content[0].text, /reviewer \[completed\]/)

  // Verify P2-3: lean-session-metrics classifies compaction anchor as 'advisory' and stop-gate as 'stop'
  assert.equal(compactEvent({ type: 'user/message', data: pre1.messages[0] }).noticeClass, 'advisory')
  assert.equal(compactEvent({
    type: 'user/message',
    data: { id: 'lean-subagent-guard-stop-1-1', source: { kind: 'plugin:lean-subagent-settlement-guard' } },
  }).noticeClass, 'stop')

  // Case 2: omittedClosing settlement with no files emits 0 stop-gate wakeups under requireActionOnStop
  const g2 = makeGuard({ requireActionOnStop: true, coldReconcile: false })
  g2.session.push('turn/start', { turn: 2 })
  g2.session.push('subagent/catalog', { childId: 'c2', name: 'helper', mode: 'continuable' })
  g2.session.push('user/message', {
    source: { kind: 'subagent-settled', senderSessionId: 'c2', stopReason: 'completed' },
    content: [{ type: 'text', text: 'Background subagent helper finished. It sent you a message just before finishing, so its closing message is omitted.' }],
  })
  g2.session.push('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'All set.' }] } })
  await g2.fireStop(2)
  assert.equal(g2.injected.length, 0, 'omittedClosing settlement without files must not trigger stop-gate wakeup')

  // Case 3: coldReconcile recovered settlement (never delivered to context) STILL wakes model on stop even with requireActionOnStop
  const services = new Map([
    ['agents', { get: () => ({ status: 'idle' }) }],
    ['sessionQuery', {
      observeSession: async () => ({
        events: [
          { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Recovered finding: port conflict on 8080.' }] } } },
          { type: 'turn/end', time: Date.now() + 1000, data: { turn: 1, reason: { kind: 'completed' } } },
        ],
        dispose() {},
      }),
    }],
  ])
  const g3 = makeGuard({ requireActionOnStop: true, coldReconcile: true }, services)
  g3.session.push('turn/start', { turn: 3 })
  g3.session.push('subagent/catalog', { childId: 'c3', name: 'missed-worker', mode: 'continuable' })
  g3.session.push('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Wrapping up.' }] } })
  await g3.fireStop(3)
  assert.equal(g3.injected.length, 1, 'coldReconcile recovered settlement must still trigger stop-gate wakeup')
  assert.match(g3.injected[0].content[0].text, /missed-worker/)
})

test('20261216-opt12 P0-1: focus-drift-guard catches consecutive single-subcall run_code drips while exempting 0-subcall REPL calc and >=2-subcall batches', async () => {
  const makeFocus = (cfg = {}) => {
    const hooks = new Map()
    applyFocusGuard({ on: (ev, fn) => hooks.set(ev, fn) }, { serialMicroSteps: 3, serialSingleCallSteps: 4, cooldownSteps: 1, ...cfg })
    const session = { id: `opt12-focus-${Math.random()}`, header: { cwd: '/tmp/ws', delegationDepth: 0 }, ownEvents: () => [] }
    let seq = 0
    const emit = (type, data) => hooks.get('session/event')(session, { seq: ++seq, type, data })
    const preStep = step => hooks.get('agent/pre-step')({ agent: { session }, step, messages: [] }, async () => ({ kind: 'enter', messages: [] }))
    return { session, emit, preStep }
  }

  // Case 1: 3 consecutive 1-subcall read-only run_code calls trigger serial-micro with explicit anti-wrapper guidance
  const f1 = makeFocus()
  f1.emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Audit all modules' }] })
  for (let i = 1; i <= 3; i += 1) {
    const id = `rc-${i}`
    f1.emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'run_code', arguments: '{"code":"inspect(await tools.read({file_path:\\"a.ts\\"}))"}' }] } })
    f1.emit('tool/ptc-dispatch-start', { parentCallId: id, subCallId: `${id}:1`, name: 'read', arguments: '{"file_path":"a.ts"}' })
    f1.emit('tool/result', { callId: id, isError: false, message: { toolCallId: id, content: [{ type: 'text', text: 'ok' }] } })
  }
  const d1 = await f1.preStep(4)
  assert.equal(d1.messages.length, 1, '3 consecutive 1-subcall read-only run_code steps must fire serial-micro')
  assert.match(d1.messages[0].content[0].text, /Do not wrap a single `read`\/`grep`\/`glob`\/`bash` call inside `run_code`/)

  // Case 2: 2-subcall batched run_code breaks the streak and does NOT trigger
  const f2 = makeFocus()
  f2.emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Audit all modules' }] })
  for (let i = 1; i <= 4; i += 1) {
    const id = `rcb-${i}`
    f2.emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'run_code', arguments: '{"code":"await Promise.all(...)"}' }] } })
    f2.emit('tool/ptc-dispatch-start', { parentCallId: id, subCallId: `${id}:1`, name: 'read', arguments: '{"file_path":"a.ts"}' })
    f2.emit('tool/ptc-dispatch-start', { parentCallId: id, subCallId: `${id}:2`, name: 'read', arguments: '{"file_path":"b.ts"}' })
    f2.emit('tool/result', { callId: id, isError: false, message: { toolCallId: id, content: [{ type: 'text', text: 'ok' }] } })
  }
  const d2 = await f2.preStep(5)
  assert.equal(d2.messages.length, 0, 'batched >=2-subcall run_code must stay exempt')

  // Case 3: 0-subcall pure REPL computation stays exempt
  const f3 = makeFocus()
  f3.emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Compute stats' }] })
  for (let i = 1; i <= 4; i += 1) {
    const id = `rc0-${i}`
    f3.emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'run_code', arguments: '{"code":"inspect(1+1)"}' }] } })
    f3.emit('tool/result', { callId: id, isError: false, message: { toolCallId: id, content: [{ type: 'text', text: '2' }] } })
  }
  const d3 = await f3.preStep(5)
  assert.equal(d3.messages.length, 0, '0-subcall pure REPL computation must stay exempt')

  // Case 4: 1-subcall mutating run_code counts toward serialSingleStreak (mixed drip), NOT read-only serialMicroStreak
  const f4 = makeFocus({ serialMicroSteps: 3, serialSingleCallSteps: 4 })
  f4.emit('user/message', { source: { kind: 'user' }, content: [{ type: 'text', text: 'Edit files' }] })
  for (let i = 1; i <= 3; i += 1) {
    const id = `rcw-${i}`
    f4.emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id, name: 'run_code', arguments: '{"code":"await tools.edit(...)"}' }] } })
    f4.emit('tool/ptc-dispatch-start', { parentCallId: id, subCallId: `${id}:1`, name: 'edit', arguments: '{"file_path":"a.ts"}' })
    f4.emit('tool/result', { callId: id, isError: false, message: { toolCallId: id, content: [{ type: 'text', text: 'ok' }] } })
  }
  assert.equal((await f4.preStep(4)).messages.length, 0, '3 mutating 1-subcall run_code steps must not fire read-only threshold (3)')
  const id4 = 'rcw-4'
  f4.emit('assistant/message', { message: { role: 'assistant', content: [{ type: 'tool-call', id: id4, name: 'run_code', arguments: '{"code":"await tools.edit(...)"}' }] } })
  f4.emit('tool/ptc-dispatch-start', { parentCallId: id4, subCallId: `${id4}:1`, name: 'edit', arguments: '{"file_path":"b.ts"}' })
  f4.emit('tool/result', { callId: id4, isError: false, message: { toolCallId: id4, content: [{ type: 'text', text: 'ok' }] } })
  const d4 = await f4.preStep(5)
  assert.equal(d4.messages.length, 1, '4th consecutive 1-subcall mutating run_code must trigger mixed-drip serialSingleCallSteps')
  assert.match(d4.messages[0].content[0].text, /Do not wrap a single/)
})

test('20261216-opt12 P0-2: tool-call-normalizer enforces bounded inline cap on run_code while preserving non-text blocks and bash feedback', async () => {
  const hooks = new Map()
  applyNormalizer({
    on(event, fn) { hooks.set(event, fn) },
    get() { return undefined },
    logger: { warn() {} },
  }, { maxRunCodeInlineBytes: 24576 })

  const post = hooks.get('tools/post-execute')
  const session = { id: 'opt12-rc-cap', header: { cwd: '/tmp/ws' } }
  const exec = {
    name: 'run_code',
    token: Symbol('rc-tok'),
    arguments: { code: 'inspect(huge)' },
    agent: { session },
    toolStep: { declarations: [] },
  }

  // Under-cap output passes through untouched
  const small = { kind: 'accept', content: [{ type: 'text', text: 'a'.repeat(8000) }] }
  const smallOut = await post.call({}, exec, { isError: false, content: small.content }, async () => small)
  assert.equal(smallOut, small)

  // Oversized 42KB output is truncated to <=24576B + cap guidance, keeping image blocks intact
  const hugeText = `HEAD_MARKER_${'x'.repeat(42000)}_TAIL_MARKER`
  const imgBlock = { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }
  const bigOut = await post.call(
    {},
    exec,
    { isError: false, content: [{ type: 'text', text: hugeText }, imgBlock] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: hugeText }, imgBlock] }),
  )
  assert.ok(Array.isArray(bigOut.content))
  const textBlocks = bigOut.content.filter(b => b.type === 'text')
  const imgBlocks = bigOut.content.filter(b => b.type === 'image')
  assert.equal(imgBlocks.length, 1, 'non-text image block must be preserved')
  assert.ok(Buffer.byteLength(textBlocks[0].text, 'utf8') <= 24576, 'primary run_code text block must fit within maxRunCodeInlineBytes')
  assert.match(textBlocks[0].text, /HEAD_MARKER_/)
  assert.match(textBlocks[0].text, /_TAIL_MARKER/)
  assert.match(textBlocks[0].text, /\[lean output truncated/)
  assert.ok(textBlocks.some(b => b.text.includes('[lean run_code cap]')), 'must attach compact summary cap hint')

  // Verify live lean.patch.yml wires maxRunCodeInlineBytes: 24576
  const yml = await readFile(new URL('../lean.patch.yml', import.meta.url), 'utf8')
  assert.match(yml, /maxRunCodeInlineBytes:\s*24576/)
})

test('20261216-opt12 P1-1: normalizeToolArguments strips bare reasoning_effort on subagent/subagent_fork without breaking explicit or partial routes', () => {
  for (const toolName of ['subagent', 'subagent_fork']) {
    assert.deepEqual(
      normalizeToolArguments(toolName, { prompt: 'audit', reasoning_effort: 'medium' }),
      { prompt: 'audit' },
      `${toolName} with bare reasoning_effort must strip it so host does not throw INVALID_ARGS`,
    )
    assert.deepEqual(
      normalizeToolArguments(toolName, { prompt: 'audit', provider: '', model: ' ', reasoning_effort: 'low' }),
      { prompt: 'audit' },
    )
    // Complete explicit route preserves reasoning_effort
    assert.deepEqual(
      normalizeToolArguments(toolName, { prompt: 'audit', provider: 'p1', model: 'm1', reasoning_effort: 'high' }),
      { prompt: 'audit', provider: 'p1', model: 'm1', reasoning_effort: 'high' },
    )
    // Partial explicit route (provider without model) must NOT silently strip provider or reasoning_effort
    assert.deepEqual(
      normalizeToolArguments(toolName, { prompt: 'audit', provider: 'p1', reasoning_effort: 'high' }),
      { prompt: 'audit', provider: 'p1', reasoning_effort: 'high' },
    )
    assert.deepEqual(
      normalizeToolArguments(toolName, { prompt: 'audit', model: 'm1', reasoning_effort: 'high' }),
      { prompt: 'audit', model: 'm1', reasoning_effort: 'high' },
    )
  }
})

test('20261216-opt12 P2-1: lean-session-metrics reports run_code batch efficiency buckets, >16KB outputs, and cache cliff attribution', () => {
  const rawEvents = [
    { type: 'session', seq: 1, id: 'opt12-metrics', createdAt: 1700000000000, agentPreset: 'lean', cwd: '/tmp/ws' },
    { type: 'request/header', seq: 2, data: { reason: 'initial', header: { config: { provider: 'p1', model: 'm1', reasoningEffort: 'high' }, tools: [{ name: 'read' }, { name: 'run_code' }] } } },
    { type: 'step/start', seq: 3 },
    { type: 'assistant/message', seq: 4 },
    // run_code #1: 0 subcalls, small output
    { type: 'tool/call', seq: 5, data: { callId: 'rc0', name: 'run_code', arguments: '{}' } },
    { type: 'tool/result', seq: 6, data: { callId: 'rc0', message: { toolCallId: 'rc0', isError: false, content: [{ type: 'text', text: '42' }] } } },
    // step 2: cache cliff due to unknown (no header/compaction change)
    { type: 'step/start', seq: 7 },
    { type: 'assistant/message', seq: 8 },
    // run_code #2: 1 subcall, >16KB output
    { type: 'tool/call', seq: 9, data: { callId: 'rc1', name: 'run_code', arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', seq: 10, data: { parentCallId: 'rc1', name: 'read' } },
    { type: 'tool/result', seq: 11, data: { callId: 'rc1', message: { toolCallId: 'rc1', isError: false, content: [{ type: 'text', text: 'z'.repeat(20000) }] } } },
    // header config change -> cache cliff due to header-config
    { type: 'request/header', seq: 12, data: { reason: 'change', header: { config: { provider: 'p1', model: 'm1', reasoningEffort: 'medium' }, tools: [{ name: 'read' }, { name: 'run_code' }] } } },
    { type: 'step/start', seq: 13 },
    { type: 'assistant/message', seq: 14 },
    // run_code #3: 3 subcalls (bucket 3+)
    { type: 'tool/call', seq: 15, data: { callId: 'rc3', name: 'run_code', arguments: '{}' } },
    { type: 'tool/ptc-dispatch-start', seq: 16, data: { parentCallId: 'rc3', name: 'read' } },
    { type: 'tool/ptc-dispatch-start', seq: 17, data: { parentCallId: 'rc3', name: 'read' } },
    { type: 'tool/ptc-dispatch-start', seq: 18, data: { parentCallId: 'rc3', name: 'grep' } },
    { type: 'tool/result', seq: 19, data: { callId: 'rc3', message: { toolCallId: 'rc3', isError: false, content: [{ type: 'text', text: 'summary' }] } } },
    // compaction -> cache cliff due to compaction
    { type: 'compaction/end', seq: 20, data: {} },
    { type: 'step/start', seq: 21 },
    { type: 'assistant/message', seq: 22 },
    // header tools change -> cache cliff due to header-tools
    { type: 'request/header', seq: 23, data: { reason: 'change', header: { config: { provider: 'p1', model: 'm1', reasoningEffort: 'medium' }, tools: [{ name: 'read' }, { name: 'run_code' }, { name: 'bash' }] } } },
    { type: 'step/start', seq: 24 },
    { type: 'assistant/message', seq: 25 },
    { type: 'turn/end', seq: 26, data: { reason: { kind: 'completed' } } },
  ]
  const records = [
    // Step 1 cold start (45k input, 0 cache): NOT counted as a cliff
    { seq: 4, inputTokens: 45000, outputTokens: 200, cacheReadTokens: 0, model: 'm1' },
    // Step 2: 60k uncached, 5k cached -> unknown cliff
    { seq: 8, inputTokens: 60000, outputTokens: 200, cacheReadTokens: 5000, model: 'm1' },
    // Step 3: 80k uncached, 0 cached -> header-config cliff
    { seq: 14, inputTokens: 80000, outputTokens: 200, cacheReadTokens: 0, model: 'm1' },
    // Step 4: 50k uncached, 0 cached -> compaction cliff
    { seq: 22, inputTokens: 50000, outputTokens: 200, cacheReadTokens: 0, model: 'm1' },
    // Step 5: 70k uncached, 0 cached -> header-tools cliff
    { seq: 25, inputTokens: 70000, outputTokens: 200, cacheReadTokens: 0, model: 'm1' },
  ]

  // Must match identically on both compacted and raw event streams
  for (const [label, evs] of [['raw', rawEvents], ['compact', rawEvents.map(compactEvent)]]) {
    const m = buildSessionMetrics({ id: 'opt12-metrics', file: 'fixture', events: evs, records })
    assert.equal(m.runCode.calls, 3, label)
    assert.equal(m.runCode.subCalls, 4, label)
    assert.deepEqual(m.runCode.subCallBuckets, { '0': 1, '1': 1, '2': 0, '3+': 1 }, label)
    assert.equal(m.runCode.over16kOutputs, 1, label)
    assert.equal(m.runCode.maxOutputBytes, 20000, label)
    assert.equal(m.cacheCliffs.count, 4, label)
    assert.equal(m.cacheCliffs.uncachedTokens, 260000, label)
    assert.deepEqual(m.cacheCliffs.byCause, { 'unknown': 1, 'header-config': 1, compaction: 1, 'header-tools': 1 }, label)

    const agg = aggregateSessions([m])
    const rendered = renderText({
      version: '1.0.0',
      generatedAt: '2026-12-16T00:00:00.000Z',
      filter: { preset: 'lean', since: null, session: null, limit: null },
      scan: { matched: 1, reported: 1, skipped: {}, unreadable: [] },
      ledger: { readable: true, lines: 5, sessions: 1, malformedLines: 0 },
      aggregate: agg,
      sessions: [m],
    })
    assert.match(rendered, /run_code: calls 3 · subCalls 4 · buckets 0:1 1:1 2:0 3\+:1 \(1-call 33\.3%\) · >16KB 1 \(max 20000B\)/, label)
    assert.match(rendered, /cache cliffs \(≥30k uncached\): 4 · uncached 260000/, label)
  }
})
