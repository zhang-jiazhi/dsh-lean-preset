import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runtime, mountToolsTestDependencies } from './runtime-helper.mjs'
// Two layouts: the live install keeps local plugins under ~/.dsh/local-plugins,
// the published mirror vendors them under plugins/. Resolve whichever exists.
const resolvePluginUrl = (...segments) => ['../../../local-plugins/', '../../plugins/']
  .map(prefix => new URL(prefix + segments.join('/'), import.meta.url))
  .find(url => existsSync(fileURLToPath(url)))
const batchUrl = resolvePluginUrl('dsh-lean-batch', 'lib/index.js')
assert.ok(batchUrl, 'dsh-lean-batch must be reachable from either layout')
const { apply: applyBatch } = await import(batchUrl.href)
import { apply as applyGateway } from '../tool-gateway-entry-20261214-redteam3.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { apply as applyNormalizer } from '../tool-call-normalizer-entry-20261214-redteam3.mjs'
import { apply as applyLedger, OPEN_TODOS_OPEN } from '../compaction-file-ledger-entry-20261214-redteam3.mjs'
import { apply as applyRules } from '../rules-hybrid-entry-20261214-redteam3.mjs'
import { apply as applyCompactionThreshold } from '../compaction-absolute-threshold-entry-20261214-redteam3.mjs'
import { arbitrateStepNotice } from '../notice-bus.mjs'

const { Context, Service } = await runtime('@deepseek-ai/cordis')
const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')

const makeSession = (id, cwd = tmpdir()) => Session.create(id, [], {
  version: SESSION_FORMAT_VERSION,
  id,
  createdAt: Date.now(),
  isSeeded: false,
  agentPreset: 'lean',
  cwd,
})

test('20261210 E2E batch scoped-repl: real NodePtcRuntime handles print-only, print+value, hyphenated safeTools, and structured failure/timeout via dsh-tools & tool_gateway', async t => {
  const workdir = await mkdtemp(join(tmpdir(), 'lean-batch-scoped-repl-'))
  t.after(() => rm(workdir, { recursive: true, force: true }))

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolsTestDependencies(ctx)

  for (const pkg of ['@deepseek-ai/dsh-fs-local', '@deepseek-ai/dsh-subprocess-local', '@deepseek-ai/dsh-sandbox-local']) {
    const mod = await runtime(pkg)
    await ctx.plugin(mod.default ?? mod, {})
  }
  ctx.provide('sandboxPolicy', {
    get: () => ({ mode: 'unrestricted' }),
    resolve: () => ({ mode: 'unrestricted' }),
  })
  const ptcMod = await runtime('@deepseek-ai/dsh-ptc-runtime-node')
  await ctx.plugin(ptcMod.default, {
    replScoped: true,
    nodePath: '/Users/USER/.dsh/bin/node-current/node',
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ctx.get('ptcRuntime').programFormat, 'scoped-repl')

  let echoCalls = 0
  ctx.tools.register({
    name: 'mcp__demo-srv__echo',
    description: 'Echo payload for scoped-repl E2E.',
    parameters: { type: 'object', properties: { msg: { type: 'string' }, fn: { type: 'string' } }, required: [] },
    output: { schema: { type: 'object' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    async execute(args) {
      echoCalls += 1
      return { echoed: args.msg ?? 'none', fn: args.fn ?? null }
    },
  })
  await ctx.plugin({ name: 'lean-batch-e2e', inject: ['tools', 'ptcRuntime'], apply: applyBatch })
  await ctx.plugin({ name: 'lean-gateway-e2e', inject: ['tools'], apply: applyGateway })

  const session = makeSession('batch-scoped-repl-e2e', workdir)
  session.append('request/header', {
    header: {
      config: { provider: 'fixture', model: 'fixture' },
      tools: [{ name: 'batch' }, { name: 'mcp__demo-srv__echo' }, { name: 'tool_gateway' }],
    },
    reason: 'initial',
  })
  const agent = { session }

  const execTool = async (name, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ id: `call-${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) }],
      agent,
      signal: new AbortController().signal,
    })
    return batch.results[0].result
  }

  // 1) Print-only via inspect(...) + hyphenated safeTools + function argument stringification
  const rPrintOnly = await execTool('batch', {
    description: 'print only test',
    code: 'const s = await safeTools.mcp__demo-srv__echo({ msg: "alpha", fn: () => 42 }); inspect("PRINTED:", s.value.echoed, s.value.fn);',
  })
  assert.equal(rPrintOnly.isError, false, `print-only failed: ${JSON.stringify(rPrintOnly)}`)
  assert.equal(echoCalls, 1)
  assert.match(String(rPrintOnly.value), /PRINTED: alpha \(\) => 42/)
  assert.doesNotMatch(String(rPrintOnly.value), /no output/)

  // 2) Print + final expression value
  const rPrintAndVal = await execTool('batch', {
    description: 'print plus value test',
    code: 'const r = await tools.mcp__demo-srv__echo({ msg: "beta" }); inspect("LOG_LINE"); ({ got: r.echoed, ok: true })',
  })
  assert.equal(rPrintAndVal.isError, false)
  assert.equal(echoCalls, 2)
  assert.match(String(rPrintAndVal.value), /LOG_LINE/)
  assert.match(String(rPrintAndVal.value), /Value:\n\{\s*"got": "beta",\s*"ok": true\s*\}/)

  // 3) Failure (runtime exception) MUST produce isError: true in native dsh-tools
  const rFail = await execTool('batch', {
    description: 'runtime failure test',
    code: 'inspect("BEFORE_THROW"); throw new Error("boom_scoped_repl")',
  })
  assert.equal(rFail.isError, true, 'native dsh-tools must mark failed batch as isError: true')
  assert.match(String(rFail.error?.message ?? rFail.content?.[0]?.text ?? ''), /BEFORE_THROW/)
  assert.match(String(rFail.error?.message ?? rFail.content?.[0]?.text ?? ''), /boom_scoped_repl/)

  // 4) Timeout through tool_gateway batch calls[] (when batch is hidden behind gateway, as in LEAN) MUST NOT be marked ok
  const batchDef = ctx.tools.getAll(agent).find(t => t.name === 'batch')
  assert.ok(batchDef, 'batch tool must be registered')
  markGatewayEligible(batchDef)
  session.append('request/header', {
    header: {
      config: { provider: 'fixture', model: 'fixture' },
      tools: [{ name: 'mcp__demo-srv__echo' }, { name: 'tool_gateway' }],
    },
    reason: 'change',
  })
  const rGwTimeout = await execTool('tool_gateway', {
    action: 'call',
    calls: [{
      name: 'batch',
      input: {
        description: 'timeout test',
        code: 'await new Promise(r => setTimeout(r, 5000))',
        timeoutMs: 120,
      },
    }],
  })
  const gwText = rGwTimeout.content?.map(b => b.text).join('\n') ?? String(rGwTimeout.value?.text ?? '')
  assert.equal(rGwTimeout.isError, true, `gateway must report isError: true for timed-out batch: ${gwText}`)
  assert.doesNotMatch(gwText, /\[1\] batch: ok\b/, `gateway must NOT mark timed-out batch as ok: ${gwText}`)
  assert.match(gwText, /batch failed:.*all 1 call\(s\) failed|\[1\] batch: error/i)
  assert.match(gwText, /timed? ?out|deadline/i)
})

test('20261210 redteam read dedupe: never hides same-size/same-mtime content edits or post-cwd-switch same-name reads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lean-read-dedupe-redteam-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dirA = join(root, 'dirA')
  const dirB = join(root, 'dirB')
  await mkdir(dirA)
  await mkdir(dirB)

  const line = (tag, i) => `row-${String(i).padStart(3, '0')}: ${tag} ${'x'.repeat(30)}`
  const bodyA1 = Array.from({ length: 160 }, (_, i) => line('AAAA', i)).join('\n')
  const bodyA2 = Array.from({ length: 160 }, (_, i) => line('BBBB', i)).join('\n')
  const bodyB = Array.from({ length: 180 }, (_, i) => line('DIRB', i)).join('\n')
  assert.equal(Buffer.byteLength(bodyA1), Buffer.byteLength(bodyA2))

  const fileA = join(dirA, 'shared.txt')
  const fileB = join(dirB, 'shared.txt')
  await writeFile(fileA, bodyA1)
  await writeFile(fileB, bodyB)
  const st1 = await stat(fileA)

  let activeCwd = dirA
  const hooks = new Map()
  const fakeCtx = {
    on: (ev, fn) => hooks.set(ev, fn),
    get: key => (key === 'workingDirectory' ? { get: () => activeCwd } : undefined),
  }
  applyNormalizer(fakeCtx, { dedupeRecentReads: true, dedupeReadWindow: 8, dedupeReadMinBytes: 4096 })

  const onPost = hooks.get('tools/post-execute')
  const session = { header: { cwd: dirA } }
  const agent = { session }

  const doRead = (filePath, text, valuePath) => onPost(
    { name: 'read', arguments: { file_path: filePath }, agent },
    { isError: false, content: [{ type: 'text', text }], ...(valuePath ? { value: { path: valuePath } } : {}) },
    async () => ({ kind: 'accept', content: [{ type: 'text', text }] }),
  )

  // First read of dirA/shared.txt
  const r1 = await doRead('shared.txt', bodyA1, fileA)
  assert.equal(r1.content[0].text, bodyA1)

  // Exact unchanged re-read folds cleanly
  const r1Dup = await doRead('shared.txt', bodyA1, fileA)
  assert.match(r1Dup.content[0].text, /\[lean: unchanged duplicate read/)

  // Overwrite fileA with SAME size AND restored IDENTICAL mtime -> MUST return full new content!
  await writeFile(fileA, bodyA2)
  await utimes(fileA, st1.atime, st1.mtime)
  const r2Changed = await doRead('shared.txt', bodyA2, fileA)
  assert.equal(r2Changed.content[0].text, bodyA2, 'same-size/same-mtime edit must NOT be folded as duplicate')

  // Switch live workingDirectory to dirB (session.header.cwd stays dirA!) and read relative 'shared.txt'
  activeCwd = dirB
  const rDirB = await doRead('shared.txt', bodyB)
  assert.equal(rDirB.content[0].text, bodyB, 'relative read after cwd switch must NOT be folded against dirA cache')
})

test('20261210 redteam compaction-file-ledger: rejected/failed todo_write never overwrites committed todos', async () => {
  const listeners = new Map()
  const engine = {
    summarize: async () => ({ summary: [{ type: 'text', text: '<summary>Base</summary>' }] }),
  }
  const ctx = {
    on: (ev, fn) => listeners.set(ev, fn),
    get: key => (key === 'compaction' ? engine : undefined),
    effect: fn => fn(),
  }
  applyLedger(ctx, { maxFiles: 20, maxChars: 4000 })

  const session = makeSession('ledger-failed-todo')
  const emit = (type, data) => {
    const ev = type === 'tool/result'
      ? session.append(type, data, { surfaceOp: 'append' })
      : session.append(type, data)
    listeners.get('session/event')?.(session, ev)
  }

  // Commit real open todos
  emit('todo/write', {
    todos: [
      { id: '1', content: 'REAL_COMMITTED_TODO', status: 'in_progress' },
    ],
  })
  // Now model attempts a bad todo_write that gets rejected
  emit('tool/call', {
    callId: 'bad-todo-1',
    name: 'todo_write',
    arguments: JSON.stringify({
      todos: [{ id: '99', content: 'REJECTED_BOGUS_TODO', status: 'pending' }],
    }),
  })
  emit('tool/result', {
    callId: 'bad-todo-1',
    message: {
      id: 'res-bad-1',
      role: 'toolResult',
      source: { callId: 'bad-todo-1', toolName: 'todo_write' },
      isError: true,
      content: [{ type: 'text', text: 'policy denied' }],
    },
    error: { message: 'policy denied' },
  })

  const input = { messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(20_000) }] }] }
  const res = await engine.summarize(input, { session }, new AbortController().signal)
  const text1 = res.summary.map(b => b.text).join('\n')
  assert.ok(text1.includes(OPEN_TODOS_OPEN))
  assert.match(text1, /REAL_COMMITTED_TODO/)
  assert.doesNotMatch(text1, /REJECTED_BOGUS_TODO/)

  // A subsequent SUCCEEDED tool/call + tool/result (without separate todo/write) updates todos cleanly
  emit('tool/call', {
    callId: 'good-todo-2',
    name: 'todo_write',
    arguments: JSON.stringify({
      todos: [{ id: '2', content: 'NEXT_COMMITTED_TODO', status: 'pending' }],
    }),
  })
  emit('tool/result', {
    callId: 'good-todo-2',
    message: {
      id: 'res-good-2',
      role: 'toolResult',
      source: { callId: 'good-todo-2', toolName: 'todo_write' },
      isError: false,
      content: [{ type: 'text', text: 'ok' }],
    },
  })

  const res2 = await engine.summarize(input, { session }, new AbortController().signal)
  const text2 = res2.summary.map(b => b.text).join('\n')
  assert.match(text2, /NEXT_COMMITTED_TODO/)
  assert.doesNotMatch(text2, /REJECTED_BOGUS_TODO/)
})

test('20261210 redteam rules-hybrid: discovers late-added AGENTS.md, retries failed reads on next step, follows live workingDirectory, and prioritizes deepest subdir in 8KiB budget', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lean-rules-redteam-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const globalFile = join(root, 'GLOBAL_AGENTS.md')
  await writeFile(globalFile, '## 0. 核心\n\n- GLOBAL_CORE_RULE\n\n## 1. 红线\n\n- RED_LINE\n')

  const repoA = join(root, 'repoA')
  const subA = join(repoA, 'packages', 'sub')
  const repoB = join(root, 'repoB')
  await mkdir(join(repoA, '.git'), { recursive: true })
  await mkdir(subA, { recursive: true })
  await mkdir(join(repoB, '.git'), { recursive: true })
  await writeFile(join(repoB, 'AGENTS.md'), 'REPO_B_SPECIFIC_RULE')

  const fakeFs = (overrideRead) => ({
    resolve: async (file, { cwd }) => resolvePath(cwd, file),
    stat: async target => {
      const info = await stat(target)
      return { type: info.isFile() ? 'file' : 'directory', size: info.size }
    },
    readBytes: async (target, _signal, maxBytes) => {
      if (overrideRead) return overrideRead(target, maxBytes)
      const bytes = await readFile(target)
      if (bytes.length > maxBytes) throw Object.assign(new Error('too large'), { code: 'FS_TOO_LARGE' })
      return bytes
    },
  })

  // Case 1 & 2 & 3: late-added AGENTS.md + transient read retry + live workingDirectory switch
  let activeCwd = repoA
  let failReadOnce = true
  const hooks = new Map()
  const ctx = {
    on: (ev, fn) => hooks.set(ev, fn),
    get: key => {
      if (key === 'fs') return fakeFs(async (target, maxBytes) => {
        if (failReadOnce && target === join(repoA, 'AGENTS.md')) {
          failReadOnce = false
          throw Object.assign(new Error('transient io error'), { code: 'EIO' })
        }
        const bytes = await readFile(target)
        if (bytes.length > maxBytes) throw Object.assign(new Error('too large'), { code: 'FS_TOO_LARGE' })
        return bytes
      })
      if (key === 'workingDirectory') return { get: () => activeCwd }
      return undefined
    },
    tools: { register: () => () => {} },
    logger: { warn: () => {} },
  }
  applyRules(ctx, { rulesFile: globalFile, mode: 'full', mandatoryFraming: true, inlineProjectRulesMaxBytes: 8192 })

  const session = makeSession('rules-late-and-cwd', repoA)
  const agent = { session }
  const preStep = async (step) => {
    const decision = await hooks.get('agent/pre-step')(
      { agent, step, signal: new AbortController().signal },
      async () => ({ kind: 'continue', messages: [{ id: `u-${step}`, role: 'user', content: [{ type: 'text', text: 'go' }] }] }),
    )
    const injected = decision.messages.slice(1)
    for (const msg of injected) {
      const ev = session.append('user/message', msg, { surfaceOp: 'append' })
      hooks.get('session/event')?.(session, ev)
    }
    return injected.map(m => m.content.map(b => b.text).join('\n')).join('\n')
  }

  // Step 1: repoA has NO AGENTS.md yet -> delivers global rules only
  const s1 = await preStep(1)
  assert.match(s1, /GLOBAL_CORE_RULE/)
  assert.doesNotMatch(s1, /LATE_ADDED_REPO_A_RULE/)

  // User creates repoA/AGENTS.md mid-session; first read fails transiently (EIO)
  await writeFile(join(repoA, 'AGENTS.md'), 'LATE_ADDED_REPO_A_RULE')
  const s2 = await preStep(2)
  assert.match(s2, /AGENTS\.md/, 'transient read failure degrades to reference on step 2')
  assert.doesNotMatch(s2, /LATE_ADDED_REPO_A_RULE/)

  // Step 3 (normal step, NO compaction!): transient failure retried -> inlines LATE_ADDED_REPO_A_RULE!
  const s3 = await preStep(3)
  assert.match(s3, /LATE_ADDED_REPO_A_RULE/, 'next normal step must retry transient read failure and inline body')

  // Step 4: already delivered -> quiet
  const s4 = await preStep(4)
  assert.equal(s4, '', 'already delivered project rules must not repeat')

  // After compaction: re-probes cleanly and re-delivers LATE_ADDED_REPO_A_RULE
  const cmpEv = session.append('compaction/end', {})
  hooks.get('session/event')?.(session, cmpEv)
  const s5 = await preStep(5)
  assert.match(s5, /GLOBAL_CORE_RULE/)
  assert.match(s5, /LATE_ADDED_REPO_A_RULE/, 'compaction must re-probe and include late-added AGENTS.md')

  // Switch live workingDirectory to repoB (session.header.cwd stays repoA) -> next step picks up repoB/AGENTS.md!
  activeCwd = repoB
  const s6 = await preStep(6)
  assert.match(s6, /REPO_B_SPECIFIC_RULE/, 'workingDirectory switch must discover new project rules')

  // Case 4: 8 KiB budget prioritizes deeper subA/AGENTS.md (4 KiB) over root repoA/AGENTS.md (6 KiB)
  await writeFile(join(repoA, 'AGENTS.md'), `ROOT_BIG_RULE ${'R'.repeat(6000)}`)
  await writeFile(join(subA, 'AGENTS.md'), `SUB_SPECIFIC_RULE ${'S'.repeat(3800)}`)
  activeCwd = subA
  const sessionBudget = makeSession('rules-budget-order', subA)
  const budgetDecision = await hooks.get('agent/pre-step')(
    { agent: { session: sessionBudget }, step: 1, signal: new AbortController().signal },
    async () => ({ kind: 'continue', messages: [{ id: 'ub-1', role: 'user', content: [{ type: 'text', text: 'go' }] }] }),
  )
  const budgetText = budgetDecision.messages.slice(1).map(m => m.content.map(b => b.text).join('\n')).join('\n')
  assert.match(budgetText, /SUB_SPECIFIC_RULE/, 'deepest subdirectory rule (~4KiB) must win the 8KiB inline budget')
  assert.doesNotMatch(budgetText, /ROOT_BIG_RULE/, '6KiB root rule exceeds remaining budget and degrades to reference')
  assert.ok(budgetText.includes(join(repoA, 'AGENTS.md')), 'degraded root rule path must still be listed')
})

test('20261210 redteam compaction-absolute-threshold: accounts for adapter defaultMaxTokens when request maxTokens is omitted, preventing MODEL_SWITCH_COMPACTION_FAILED', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  class Llm extends Service {
    constructor(context) { super(context, 'llm') }
    async resolveModelInfo() {
      // 262144 window - 162144 defaultMaxTokens - 65536 headroom = 34464 effective trigger (< 80000 retainTokens!)
      return { context: { contextWindow: 262_144 }, defaultMaxTokens: 162_144 }
    }
  }
  const engine = {
    config: { thresholdRatio: 0.6, headroomTokens: 65_536, retainRatio: 0.16, modelPolicies: [] },
    async compactPressure() { return null },
    async compactIfNeeded() { return null },
  }
  class Compaction extends Service {
    constructor(context) {
      super(context, 'compaction')
      this.config = engine.config
    }
    compactPressure(...args) { return engine.compactPressure(...args) }
    compactIfNeeded(...args) { return engine.compactIfNeeded(...args) }
  }
  await ctx.plugin({ name: 'deps-default-max', apply(c) { new Llm(c); new Compaction(c) } })
  await ctx.plugin(
    { name: 'threshold-default-max', inject: ['compaction', 'llm'], apply: applyCompactionThreshold },
    { thresholdTokens: 400_000, retainTokens: 80_000, minWindowTokens: 250_000 },
  )

  const agent = {
    session: {
      requestHeader: () => ({ config: { provider: 'relay', model: 'tight-default-max' } }), // maxTokens omitted!
    },
  }
  await ctx.get('compaction').compactPressure(agent, new AbortController().signal, {
    config: { provider: 'relay', model: 'tight-default-max' },
  })
  assert.deepEqual(
    engine.config.modelPolicies,
    [],
    'must NOT write retainTokens: 80000 when defaultMaxTokens leaves only 34464 pressure budget',
  )
})

test('20261210 redteam notice-bus: arbitration frame survives { ...decision } spread in sibling hooks while staying hidden from Object.keys & JSON.stringify', () => {
  const session = { id: 'bus-spread-test' }
  const baseDecision = { kind: 'continue', messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }] }] }

  const r1 = arbitrateStepNotice(session, 1, baseDecision, { id: 'mandatory-anchor', role: 'user', content: [{ type: 'text', text: 'anchor' }] }, {
    mandatory: true,
    suppressAdvisory: true,
  })
  assert.equal(r1.accepted, true)

  // Simulate skill-search.mjs:989 doing `{ ...decision, messages: [...] }`
  const spreadDecision = {
    ...r1.decision,
    messages: [...r1.decision.messages, { id: 'skill-manifest', role: 'user', content: [{ type: 'text', text: '<available-capabilities>' }] }],
  }

  // Must remain invisible to Object.keys() and JSON.stringify()
  assert.deepEqual(Object.keys(spreadDecision).sort(), ['kind', 'messages'])
  assert.equal(JSON.parse(JSON.stringify(spreadDecision)).kind, 'continue')

  // Advisory notice after spread MUST still be suppressed!
  const r2 = arbitrateStepNotice(session, 1, spreadDecision, { id: 'advisory-nudge', role: 'user', content: [{ type: 'text', text: 'nudge' }] }, {
    mandatory: false,
    priority: 50,
  })
  assert.equal(r2.accepted, false, 'advisory notice must remain suppressed after { ...decision } spread')
  assert.equal(r2.decision.messages.some(m => m.id === 'advisory-nudge'), false)
})
