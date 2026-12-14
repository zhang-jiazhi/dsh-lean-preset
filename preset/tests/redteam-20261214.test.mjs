import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply as applyLedger, ledgerText } from '../compaction-file-ledger.mjs'
import { apply as applyThreshold } from '../compaction-absolute-threshold.mjs'
import { isFailedCompaction } from '../compaction-epoch.mjs'
import { apply as applyRefillGuard } from '../compaction-refill-guard.mjs'
import { commandStatus, withBashOutcome } from '../bash-command-outcome.mjs'
import { createProgramBashFeedback } from '../program-bash-feedback.mjs'
import { apply as applyNormalizer } from '../tool-call-normalizer.mjs'
import { compactBrowserSnapshotText } from '../browser-compact.mjs'
import { findClosestSnippet } from '../edit-recovery.mjs'
import { apply as applyMultiEdit } from '../multi-edit.mjs'
import { apply as applyGateway } from '../tool-gateway.mjs'
import { apply as applyRules } from '../rules-hybrid.mjs'
import { apply as applyTodoAnchor } from '../todo-anchor.mjs'
import { apply as applySettlement } from '../subagent-settlement-guard.mjs'
import { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, toolView } from './runtime-helper.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'

const ORIGINAL = Symbol.for('cordis.original')

test('20261214 compaction-audit P1 & P2: ledgerText clips diff-cwd bash without ReferenceError, preserves latest user constraint under tight budget, and refreshes modified LRU on re-read', () => {
  // 1) Module-level clipLine works when recentCommands has cwd !== ledger.evidence.cwd
  const ledger = {
    evidence: { cwd: '/workspace/main', host: null, revision: 2 },
    userRequirements: [
      'Original: 改代码',
      `Follow-up: 停止修改代码，只做只读审查并输出报告；${'补充约束内容'.repeat(30)}`,
    ],
    read: new Set(['/workspace/main/a.ts']),
    modified: new Set(['/workspace/main/b.ts']),
    openTodos: ['[>] 完成审核'],
    recentCommands: [
      { cmd: 'npm test', status: 'ok', cwd: '/workspace/other/' + 'sub/'.repeat(50), host: null, check: true, revision: 1 },
    ],
  }
  const rendered = ledgerText(ledger, { maxFiles: 40, maxChars: 2400 })
  assert.match(rendered, /\[cwd:\/workspace\/other\//, 'different-cwd command must render without ReferenceError')
  assert.match(rendered, /\(predates later file edits\)/)
  assert.match(rendered, /b\.ts/)

  // 2) Tight budget (600 chars): latest Follow-up must be clipped & kept, never dropped while leaving negated Original alone
  const tight = ledgerText(ledger, { maxFiles: 10, maxChars: 600 })
  assert.match(tight, /Follow-up: 停止修改代码/, 'latest user constraint must survive under tight 600-char budget')

  // 3) Re-reading an already-modified file refreshes its recency in ledger.modified
  const engine = {
    async summarize() { return { summary: [{ type: 'text', text: 'summary' }] } },
    config: {},
  }
  const hooks2 = new Map()
  applyLedger({
    on: (ev, fn) => hooks2.set(ev, fn),
    get: k => (k === 'compaction' ? engine : undefined),
    effect: fn => fn(),
  }, { maxFiles: 3, maxChars: 2400 })
  const s2 = { id: 's-lru-2', header: { cwd: '/ws' }, ownEvents: () => [] }
  const onEv2 = hooks2.get('session/event')
  for (const [id, file] of [['e1', '/ws/first.ts'], ['e2', '/ws/second.ts'], ['e3', '/ws/third.ts'], ['e4', '/ws/fourth.ts']]) {
    onEv2(s2, { type: 'tool/call', data: { callId: id, name: 'edit', arguments: JSON.stringify({ file_path: file }) } })
    onEv2(s2, { type: 'tool/result', data: { callId: id, isError: false, meta: { path: file } } })
  }
  onEv2(s2, { type: 'tool/call', data: { callId: 'r1', name: 'read', arguments: JSON.stringify({ file_path: '/ws/first.ts' }) } })
  onEv2(s2, { type: 'tool/result', data: { callId: 'r1', isError: false, meta: { path: '/ws/first.ts' } } })
  onEv2(s2, { type: 'tool/call', data: { callId: 'e5', name: 'edit', arguments: JSON.stringify({ file_path: '/ws/fifth.ts' }) } })
  onEv2(s2, { type: 'tool/result', data: { callId: 'e5', isError: false, meta: { path: '/ws/fifth.ts' } } })
  const bigMsg = { role: 'user', content: [{ type: 'text', text: 'x'.repeat(20_000) }] }
  return engine.summarize({ messages: [bigMsg] }, { session: s2 }, new AbortController().signal).then(res => {
    const capturedLedger = res.summary.map(b => b.text).join('\n')
    assert.match(capturedLedger, /first\.ts/, 're-read modified file must survive maxFiles=3 eviction')
  })
})

test('20261214 compaction-audit P2: absolute-threshold preserves external edit across retake + undo, epoch handles error:null, refill-guard blocks same-operation retries', async () => {
  // 1) External threshold edit (0.9 -> 0.4 -> external 0.6 -> retake 0.4 -> undo => 0.6)
  const engine = {
    config: { thresholdRatio: 0.85, modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.9 }] },
    async compactPressure() { return { compacted: false } },
  }
  const cleanups = []
  const ctx = {
    get: k => (k === 'compaction' ? engine : undefined),
    llm: { async resolveModelInfo() { return { context: { contextWindow: 1_000_000 }, defaultMaxTokens: 32_768 } } },
    effect: fn => cleanups.push(fn()),
  }
  const agent = { session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } }
  applyThreshold(ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await engine.compactPressure(agent, undefined, new AbortController().signal)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.4)

  // External caller raises thresholdRatio to 0.6
  engine.config = { ...engine.config, modelPolicies: [{ provider: 'p', model: 'm', thresholdRatio: 0.6 }] }
  // Next pressure check retakes 0.4, refreshing original snapshot to 0.6
  await engine.compactPressure(agent, undefined, new AbortController().signal)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.4)

  // Disposal / undo must restore external 0.6, NOT stale 0.9
  for (const fn of cleanups.reverse()) fn?.()
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.6, 'undo must restore external edit 0.6 instead of stale 0.9')

  // 2) compaction-epoch error: null is NOT failed
  assert.equal(isFailedCompaction({ type: 'compaction/end', data: { error: null } }), false)
  assert.equal(isFailedCompaction({ type: 'compaction/end', data: { error: { message: 'boom' } } }), true)

  // 3) compaction-refill-guard blocks 4th retry inside the SAME withOperation span
  let regionCalls = 0
  const refillEngine = {
    async compactPressure(ag, _h, sig) {
      for (let i = 0; i < 4; i++) {
        try {
          await refillEngine.compactRegion(0, 5, ag, sig)
        } catch (err) {
          if (err?.code === 'LEAN_COMPACTION_NO_PROGRESS') throw err
        }
      }
    },
    async compactIfNeeded() {},
    async compactRegion() {
      regionCalls += 1
      throw new Error('Compaction summary is not smaller than the shadowed content')
    },
    async compactNow() { return null },
  }
  applyRefillGuard({
    get: k => (k === 'compaction' ? refillEngine : undefined),
    on: () => () => {},
    effect: fn => fn(),
  })
  const ag2 = { session: { isOwnSeq: () => true } }
  await assert.rejects(
    refillEngine.compactPressure(ag2, undefined, new AbortController().signal),
    err => err?.code === 'LEAN_COMPACTION_NO_PROGRESS',
  )
  assert.equal(regionCalls, 3, '4th retry inside same operation must be blocked before calling underlying compactRegion')
})

test('20261214 tool-result-audit P0/P1: tool_gateway preserves meta.gatewayCalls on partial-commit abort and preserves single-call error.info + gatewayCalls', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { HarnessError } = await runtime('@deepseek-ai/dsh-llm')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create('gw-receipt-audit')
  await applyGateway(ctx)

  const ac = new AbortController()
  let aRan = 0
  const toolA = {
    name: 'gw_a_commits',
    description: 'commits side effect',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute() { aRan += 1; return 'committed' },
  }
  const toolB = {
    name: 'gw_b_aborts',
    description: 'aborts mid-flight',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute() { ac.abort(new Error('user cancel')); throw new Error('aborted') },
  }
  const toolErr = {
    name: 'gw_job_missing',
    description: 'throws structured HarnessError',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute() { throw new HarnessError('job missing', 'JOB_NOT_FOUND') },
  }
  for (const def of [toolA, toolB, toolErr]) {
    ctx.tools.register(def)
    markGatewayEligible(def, undefined, agent)
  }

  // 1) Partial-commit batch aborted on item 2: host overwrites with ABORTED, meta.gatewayCalls MUST survive
  const batchOut = (await ctx.tools.execute({
    agent,
    calls: [{ id: 'b1', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', calls: [{ name: 'gw_a_commits', input: {} }, { name: 'gw_b_aborts', input: {} }] }) }],
    signal: ac.signal,
  })).results[0].result
  assert.equal(aRan, 1)
  assert.equal(batchOut.isError, true)
  assert.ok(Array.isArray(batchOut.meta?.gatewayCalls), 'meta.gatewayCalls must survive partial-commit abort')
  assert.equal(batchOut.meta.gatewayCalls[0].status, 'ok')
  assert.equal(batchOut.meta.gatewayCalls[1].status, 'error')

  // 2) Single-call structured HarnessError preserves error.info.code AND meta.gatewayCalls
  const singleOut = (await ctx.tools.execute({
    agent,
    calls: [{ id: 's1', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'gw_job_missing', input: {} }) }],
    signal: new AbortController().signal,
  })).results[0].result
  assert.equal(singleOut.isError, true)
  assert.equal(singleOut.error?.info?.code, 'JOB_NOT_FOUND', 'single-call failure must preserve error.info.code')
  assert.equal(singleOut.meta?.gatewayCalls?.[0]?.name, 'gw_job_missing')
})

test('20261214 tool-result-audit P1/P2: signal/stopped bash outcomes, normalizer describe/full_output/bash hints, browser-compact safety, and edit-recovery single-line cap', async () => {
  // 1) bash-command-outcome & program-bash-feedback handle signal & stopped
  const outMeta = withBashOutcome({ render: () => [] })
  const sigMeta = outMeta.presentationMeta({}, { kind: 'foreground', exitCode: null, signal: 'SIGKILL', timedOut: false, aborted: false })
  assert.equal(commandStatus(false, sigMeta.leanBash), 'signal SIGKILL')
  const stopMeta = outMeta.presentationMeta({}, { kind: 'foreground', exitCode: 0, signal: null, timedOut: false, aborted: false, stopped: 'killed by user' })
  assert.equal(commandStatus(false, stopMeta.leanBash), 'stopped')

  const pbf = createProgramBashFeedback()
  const tok = Symbol('ptc')
  pbf.start(tok)
  pbf.observe(tok, { kind: 'foreground', exitCode: null, signal: 'SIGKILL', timedOut: false, aborted: false })
  pbf.observe(tok, { kind: 'foreground', exitCode: 0, signal: null, timedOut: false, aborted: false, stopped: 'killed by user' })
  const fin = pbf.finish({ token: tok, arguments: { code: '' } }, { kind: 'accept' }, [])
  const finText = fin.content.map(b => b.text).join('\n')
  assert.match(finText, /#1 signal SIGKILL/)
  assert.match(finText, /#2 stopped/)

  // 2) normalizer does NOT chop tool_gateway describe or full_output:true, and adds hints for isError:false bash timeout/TTY
  const hooks = new Map()
  applyNormalizer({ on: (ev, fn) => hooks.set(ev, fn), get: () => undefined }, { maxBashInlineBytes: 16384, maxMcpInlineBytes: 1024, dedupeRecentReads: false })
  const post = hooks.get('tools/post-execute')
  const bigJson = JSON.stringify({ tools: Array.from({ length: 20 }, (_, i) => ({ name: `t_${i}`, desc: 'a'.repeat(120) })) })
  const descRes = await post.call({}, { name: 'tool_gateway', arguments: { action: 'describe', names: ['t_0'] } }, { isError: false }, async () => ({ kind: 'accept', content: [{ type: 'text', text: bigJson }] }))
  assert.doesNotThrow(() => JSON.parse(descRes.content[0].text), 'tool_gateway describe JSON must not be truncated')

  const reaFull = await post.call({}, { name: 'tool_gateway', arguments: { action: 'call', name: 'mcp__rea__binary_session', full_output: true } }, { isError: false }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'R'.repeat(3000) }] }))
  assert.equal(reaFull.content[0].text.length, 3000, 'full_output:true must bypass normalizer cap')

  const bashTimeout = await post.call({}, { name: 'bash', arguments: { command: 'sleep 99' } }, { isError: false, value: { kind: 'foreground', exitCode: null, timedOut: true } }, async () => ({ kind: 'accept', content: [{ type: 'text', text: '[timed out after 30000ms]' }] }))
  assert.match(bashTimeout.content.map(b => b.text).join('\n'), /run_in_background: true/)

  const bashTty = await post.call({}, { name: 'bash', arguments: { command: 'sudo ls' } }, { isError: false, value: { kind: 'foreground', exitCode: 1, timedOut: false } }, async () => ({ kind: 'accept', content: [{ type: 'text', text: 'stdin is not a tty\n[exit code: 1]' }] }))
  assert.match(bashTty.content.map(b => b.text).join('\n'), /interactive TTY\/stdin/)

  // 3) browser-compact skips truncated text and protects quoted [ref=...] inside accessible names
  const truncatedSnap = '```yaml\n- link "Home" [ref=e1]:\n... [lean output truncated: 20000B > 16384B] ...\n  - /url: /secret\n' + '  - generic\n'.repeat(200) + '```'
  assert.equal(compactBrowserSnapshotText(truncatedSnap, 100).compacted, false, 'already-truncated snapshot must not be re-compacted')
  const quotedRefSnap = '```yaml\n- button "Copy [ref=x] [cursor=pointer]" [ref=e12] [cursor=pointer]\n' + '  - generic\n'.repeat(120) + '```'
  const compacted = compactBrowserSnapshotText(quotedRefSnap, 100)
  assert.equal(compacted.compacted, true)
  assert.match(compacted.text, /"Copy \[ref=x\] \[cursor=pointer\]"/, 'literal [ref=...] [cursor=pointer] inside quoted name must remain untouched')

  // 4) edit-recovery caps 100KB single-line minified file under maxChars
  const minified = `const targetAlpha=1;${'x'.repeat(100_000)}`
  const snippet = findClosestSnippet(minified, 'const targetAlpha=1;\nconst typo=2;')
  assert.ok(snippet && snippet.length <= 1200, `snippet must stay bounded <= 1200 chars, got ${snippet?.length}`)

  // 5) multi_edit exposes presentationMeta.path
  let meDef
  await applyMultiEdit({ tools: { register: d => { meDef = d } }, get: () => undefined })
  assert.deepEqual(meDef.output.presentationMeta({}, { text: 'ok', path: '/Users/alice/a.js' }), { path: '/Users/alice/a.js' })
})

test('20261214 rules-hybrid & holistic audit: Service proxy cache hits, ancestor EACCES preserves cwd/AGENTS.md, host switch retires inlined rules, todo-anchor reads isolated planMode, settlement-guard isolates hosts', async t => {
  // 1) rules-hybrid: Cordis Service proxy unwrapping + ancestor EACCES resilience + host-switch same-path retirement
  const dir = await mkdtemp(join(tmpdir(), 'lean-rules-20261214-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const globalFile = join(dir, 'global-AGENTS.md')
  await writeFile(globalFile, '# Global\n\n## 0. 核心\n\n- core rule\n')

  let resolveCount = 0
  let activeHost = undefined
  let localCwd = '/home/alice/project'
  const localFsReal = {
    async resolve(p) { resolveCount += 1; return { path: p, targetKey: p } },
    async stat(target) {
      if (target.path === '/home/.git') {
        const err = new Error('permission denied')
        err.code = 'EACCES'
        throw err
      }
      if (target.path === '/home/alice/project') return { type: 'directory', version: 'v-dir-1', size: 0 }
      if (target.path === '/home/alice/project/AGENTS.md') return { type: 'file', version: 'v-f1', size: 30 }
      return undefined
    },
    async readBytes(target) {
      if (target.path === '/home/alice/project/AGENTS.md') return Buffer.from('# Local Rule\nDo local stuff\n')
      throw new Error('missing')
    },
  }
  const remoteFsReal = {
    async resolve(p) { return { path: p, targetKey: `remote\0${p}` } },
    async stat(target) {
      if (target.path === '/home/alice/project/.git') return { type: 'directory', version: 'v-git', size: 0 }
      if (target.path === '/home/alice/project') return { type: 'directory', version: 'v-rdir', size: 0 }
      if (target.path === '/home/alice/project/AGENTS.md') return { type: 'file', version: 'v-rf1', size: 20_000 }
      return undefined
    },
    async readBytes() { return Buffer.from('R'.repeat(20_000)) },
  }
  const execHostsReal = { handle: id => `h:${id}` }
  let execHostCtors = 0
  const loaderReal = {
    async import(id) {
      if (id === '@deepseek-ai/dsh-fs-exec-host') {
        return { ExecHostFiles: class { constructor() { execHostCtors += 1 } files() { return remoteFsReal } } }
      }
      return undefined
    },
  }
  // Wrap in fresh Proxies every ctx.get() call, mirroring Cordis Service getTraceable()
  const wrapProxy = target => new Proxy(target, {
    get(obj, prop, rec) {
      if (prop === ORIGINAL) return obj
      return Reflect.get(obj, prop, rec)
    },
  })

  const hooks = new Map()
  const ctx = {
    tools: { register: () => () => {} },
    on: (ev, fn) => hooks.set(ev, fn),
    get(service) {
      if (service === 'fs') return wrapProxy(localFsReal)
      if (service === 'execHosts') return wrapProxy(execHostsReal)
      if (service === 'loader') return wrapProxy(loaderReal)
      if (service === 'workingDirectory') return { get: () => localCwd, host: () => activeHost }
      return undefined
    },
    logger: { warn() {} },
  }
  applyRules(ctx, { rulesFile: globalFile, mode: 'full', inlineProjectRulesMaxBytes: 4096 })
  const session = { header: { cwd: localCwd }, ownEvents: () => [] }
  const preStep = hooks.get('agent/pre-step')

  // Step 1: ancestor `/home/.git` throws EACCES, but `/home/alice/project/AGENTS.md` MUST still be discovered & inlined!
  const d1 = await preStep({ agent: { session }, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }))
  const d1Text = d1.messages.map(m => m.content?.[0]?.text ?? '').join('\n')
  assert.match(d1Text, /Do local stuff/, 'readable cwd/AGENTS.md must survive ancestor EACCES')
  for (const m of d1.messages.slice(1)) hooks.get('session/event')(session, { type: 'user/message', data: m })

  // Step 2 & 3 on remote host with same path where file is oversized (ref):
  // - Must retire local inlined rules for `/home/alice/project/AGENTS.md`
  // - Must reuse ExecHostFiles adapter across fresh execHosts Proxies (execHostCtors === 1)
  activeHost = { id: 'ssh-1', cwd: '/home/alice/project' }
  const d2 = await preStep({ agent: { session }, step: 2, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  const d2Text = d2.messages.map(m => m.content?.[0]?.text ?? '').join('\n')
  assert.match(d2Text, /项目规则 \/home\/alice\/project\/AGENTS\.md 已移除或不在当前作用域/, 'host switch to ref-only same path must retire prior host inlined rules')
  for (const m of d2.messages) hooks.get('session/event')(session, { type: 'user/message', data: m })

  await preStep({ agent: { session }, step: 3, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(execHostCtors, 1, 'ExecHostFiles must be cached across fresh Cordis execHosts Service proxies')

  // 2) todo-anchor resolves isolated planMode via agentPresets.serviceFor AND via durable plan/mode events, and ignores rejected steps
  const todoHooks = new Map()
  let isolatedPlanActive = false
  applyTodoAnchor({
    tools: { view: () => ({ visible: new Map([['todo_write', {}], ['exit_plan_mode', {}]]) }) },
    get: k => (k === 'agentPresets' ? { serviceFor: (_ag, svc) => (svc === 'planMode' ? { get: () => ({ active: isolatedPlanActive }) } : undefined) } : undefined),
    on: (ev, fn) => todoHooks.set(ev, fn),
  }, { missingPlanSteps: 1, missingPlanMinToolCalls: 1 })
  const ts = { header: { cwd: '/tmp' }, ownEvents: () => [], isOwnSeq: () => true }
  const ta = { session: ts }
  todoHooks.get('session/event')(ts, { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'do work' }] } })
  todoHooks.get('session/event')(ts, { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{}' }] } } })
  // Rejected step must NOT queue zombie pending
  const rej = await todoHooks.get('agent/pre-step')({ agent: ta, step: 2 }, async () => ({ kind: 'reject' }))
  assert.equal(rej.kind, 'reject')
  // Now turn plan mode ON via isolated service -> must NOT fire stale zombie pending
  isolatedPlanActive = true
  const inPlan = await todoHooks.get('agent/pre-step')({ agent: ta, step: 3 }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(inPlan.messages.length, 0, 'rejected step must not leave zombie pending firing inside plan mode')
  // Exit plan mode -> even with exit_plan_mode visible, reminder fires via agentPresets.serviceFor('planMode')
  isolatedPlanActive = false
  const postPlan = await todoHooks.get('agent/pre-step')({ agent: ta, step: 4 }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(postPlan.messages.length, 1, 'post-plan implementation must detect planMode.active=false across isolate boundary')

  // 3) subagent-settlement-guard isolates deliverable consumption by host.id
  const setHooks = new Map()
  applySettlement({ on: (ev, fn) => setHooks.set(ev, fn), get: () => undefined })
  const ss = { header: { cwd: '/workspace/app' }, ownEvents: () => [], isOwnSeq: () => true }
  const sa = { session: ss, inbox: { nextStep: [] }, injected: [], inject(m) { this.injected.push(m) } }
  const sEv = setHooks.get('session/event')
  sEv(ss, { seq: 1, type: 'workspace-root/change', data: { cwd: '/workspace/app', host: { id: 'ssh-1', cwd: '/workspace/app' } } })
  sEv(ss, { seq: 2, type: 'subagent/catalog', data: { childId: 'child-1', name: 'worker', label: 'audit' } })
  sEv(ss, { seq: 3, type: 'user/message', data: { source: { kind: 'subagent-settled', senderSessionId: 'child-1', stopReason: 'completed' }, content: [{ type: 'text', text: 'Wrote report.md' }] } })
  // Switch back to local `/workspace/app` and read local `report.md` -> must NOT consume remote deliverable!
  sEv(ss, { seq: 4, type: 'workspace-root/change', data: { cwd: '/workspace/app' } })
  sEv(ss, { seq: 5, type: 'tool/call', data: { callId: 'r-local', name: 'read', arguments: JSON.stringify({ file_path: 'report.md' }) } })
  sEv(ss, { seq: 6, type: 'tool/result', data: { callId: 'r-local', isError: false } })
  await setHooks.get('agent/turn-stopping')({ agent: sa, turn: 1, signal: new AbortController().signal })
  assert.equal(sa.injected.length, 1, 'reading local report.md must not mark remote ssh-1 deliverable as consumed')
})
