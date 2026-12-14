import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply as applyMultiEdit } from '../multi-edit.mjs'
import { apply as applyGateway } from '../tool-gateway.mjs'
import { apply as applySsh } from '../ssh-remote.mjs'
import { apply as applySkills } from '../skill-search.mjs'
import { apply as applyRules } from '../rules-hybrid.mjs'
import { apply as applyNormalizer } from '../tool-call-normalizer.mjs'
import { markLeanProgramEntry, isLeanProgramEntry } from '../tool-registry-compat.mjs'

test('20261213 redteam: all custom LEAN tools declare valid 0.3.0-alpha.1 host contracts (no obsolete environment field)', async () => {
  const registered = new Map()
  const fakeCtx = {
    tools: { register: def => { registered.set(def.name, def); return () => {} } },
    on: () => () => {},
    get: () => undefined,
  }
  await applyMultiEdit(fakeCtx, {})
  applyGateway(fakeCtx)
  applySsh(fakeCtx, {})
  applySkills(fakeCtx, { injectCapabilityManifest: false, restoreSlashGesture: false, skillIntentNudge: false })
  applyRules(fakeCtx, {})

  const multiEdit = registered.get('multi_edit')
  assert.equal(multiEdit.host, 'bound', 'multi_edit must declare host:"bound" for 0.3.0-alpha.1')
  assert.equal('environment' in multiEdit, false, 'obsolete environment property must be removed')

  for (const name of ['tool_gateway', 'ssh', 'skill_search', 'skill_load', 'rule_search', 'rule_load']) {
    const def = registered.get(name)
    assert.ok(def, `${name} must register`)
    assert.equal(def.host, 'independent', `${name} must declare host:"independent" to avoid HostUnsupportedError on remote execHost`)
  }
})

test('20261213 redteam: leanProgramEntries identity stays shared across ?release= module reload instances', async () => {
  const other = await import(`../tool-registry-compat.mjs?release=20261213-cross-instance-check`)
  const def = Object.freeze({ name: 'run_code', host: 'bound' })
  markLeanProgramEntry(def)
  assert.equal(isLeanProgramEntry(def), true)
  assert.equal(other.isLeanProgramEntry(def), true, 'Symbol.for WeakSet must survive ESM query-string splits')
})

test('20261213 redteam: guideNativeBashInspection normalizes omitted host as bound and nested run_code calls skip disk spill', async t => {
  const hooks = new Map()
  const fakeCtx = {
    on: (ev, fn) => hooks.set(ev, fn),
    get: () => undefined,
  }
  applyNormalizer(fakeCtx, {
    guideNativeBashInspection: true,
    maxBashInlineBytes: 1024,
    maxWebFetchInlineBytes: 1024,
    dedupeRecentReads: false,
  })

  const session = { header: { agentPreset: 'lean', cwd: tmpdir() }, ownEvents: () => [] }
  const agent = { session }

  // 1) bash omits host (undefined -> 'bound') while read declares host:'bound': redirect MUST still match
  const preExec = hooks.get('tools/pre-execute')
  const decision = await preExec.call(
    {},
    {
      name: 'bash',
      callId: 'c-1',
      rootCallId: 'c-1',
      arguments: { command: 'cat /tmp/demo.ts' },
      definition: { name: 'bash' }, // host omitted!
      toolStep: { declarations: [{ name: 'bash' }, { name: 'read', host: 'bound' }] },
      agent,
    },
    async () => ({ kind: 'allow' }),
  )
  assert.equal(decision.kind, 'deny', 'omitted host on bash must normalize to bound and match read(host:"bound")')
  assert.match(decision.reason, /read\({"file_path":"\/tmp\/demo\.ts"}\)/)

  // 2) Nested bash inside run_code (exec.parent !== undefined) truncates inline content WITHOUT writing orphan spill files
  const postExec = hooks.get('tools/post-execute')
  const big = 'Z'.repeat(4000)
  const nestedRes = await postExec.call(
    {},
    {
      name: 'bash',
      callId: 'sub-1',
      rootCallId: 'root-1',
      parent: { token: Symbol('ptc-run') },
      arguments: { command: 'echo big' },
      agent,
    },
    { isError: false, value: { kind: 'foreground', exitCode: 0 }, content: [{ type: 'text', text: big }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: big }] }),
  )
  assert.match(nestedRes.content[0].text, /\[lean output truncated:/)
  assert.doesNotMatch(nestedRes.content[0].text, /full output saved to/, 'nested run_code sub-call must not write orphan spill file')
  assert.doesNotMatch(nestedRes.content[0].text, /dsh-bash-out-.*\.log/, 'nested run_code sub-call must not reference a spill file')
})

test('20261213 redteam: multi_edit maps remote sandboxPolicy via remoteSandboxPolicy and skips local expandHome', async () => {
  const { remoteSandboxPolicy } = await import('./runtime-helper.mjs').then(m => m.runtime('@deepseek-ai/dsh-sandbox'))
  let registered
  const captured = []
  const remoteFs = {
    async resolve(path, options) { captured.push(['resolve', path, options.cwd]); return { path: `${options.cwd ?? '/srv/default'}/${path}` } },
    async readText(target) { return 'alpha\nbeta\n' },
    async writeText(target, content, _intent, _signal, policy) { captured.push(['write', target.path, policy]); return {} },
  }
  const hosts = {
    handle: id => `handle:${id}`,
    async capabilities(handle) { return { cwd: '/srv/from-caps' } },
  }
  const loader = {
    async import(id) {
      if (id === '@deepseek-ai/dsh-fs-exec-host') return { ExecHostFiles: class { files() { return remoteFs } } }
      if (id === '@deepseek-ai/dsh-sandbox') return { remoteSandboxPolicy }
      return undefined
    },
  }
  let currentPolicy = { mode: 'workspace-write', workspaceRoot: '/Users/local-mac/project' }
  const ctx = {
    tools: { register(def) { registered = def } },
    get(service) {
      if (service === 'fs') return {}
      if (service === 'execHosts') return hosts
      if (service === 'loader') return loader
      if (service === 'sandboxPolicy') return { resolve: () => currentPolicy }
      return undefined
    },
  }
  await applyMultiEdit(ctx)

  // 1) Explicit host.cwd: workspaceRoot remapped to host.cwd, and `~/` is NOT expanded with local homedir
  await registered.execute(
    { file_path: '~/app/demo.ts', edits: [{ old_string: 'alpha', new_string: 'ALPHA' }] },
    { host: { id: 'linux-box', cwd: '/srv/work' }, agent: { ctx: { get: ctx.get }, session: { header: {} } }, signal: new AbortController().signal },
  )
  assert.deepEqual(captured[0], ['resolve', '~/app/demo.ts', '/srv/work'])
  assert.deepEqual(captured[1], ['write', '/srv/work/~/app/demo.ts', { mode: 'workspace-write', workspaceRoot: '/srv/work' }])

  // 2) Omitted host.cwd: workspaceRoot falls back to execHosts.capabilities(handle).cwd
  captured.length = 0
  await registered.execute(
    { file_path: 'demo.ts', edits: [{ old_string: 'alpha', new_string: 'ALPHA' }] },
    { host: { id: 'linux-box' }, agent: { ctx: { get: ctx.get }, session: { header: {} } }, signal: new AbortController().signal },
  )
  assert.deepEqual(captured[1], ['write', '/srv/default/demo.ts', { mode: 'workspace-write', workspaceRoot: '/srv/from-caps' }])

  // 3) danger-full-access with omitted host.cwd maps to undefined (matching official remoteSandboxPolicy)
  captured.length = 0
  currentPolicy = { mode: 'danger-full-access', workspaceRoot: '/Users/local-mac/project' }
  await registered.execute(
    { file_path: 'demo.ts', edits: [{ old_string: 'alpha', new_string: 'ALPHA' }] },
    { host: { id: 'linux-box' }, agent: { ctx: { get: ctx.get }, session: { header: {} } }, signal: new AbortController().signal },
  )
  assert.deepEqual(captured[1], ['write', '/srv/default/demo.ts', undefined])
})

test('20261213 redteam: normalizer preserves ~/ on remote exec.host and isolates dedupeRecentReads by host', async () => {
  const hooks = new Map()
  const fakeCtx = {
    on: (ev, fn) => hooks.set(ev, fn),
    get: () => undefined,
  }
  applyNormalizer(fakeCtx, { dedupeRecentReads: true, dedupeReadMinBytes: 1024, dedupeReadWindow: 8 })

  const preExec = hooks.get('tools/pre-execute')
  const postExec = hooks.get('tools/post-execute')
  const session = { header: { agentPreset: 'lean', cwd: '/local/work' }, ownEvents: () => [] }
  const agent = { session }

  // 1) Remote exec.host must NOT expand `~/` using local os.homedir()
  const remoteReadExec = { name: 'read', arguments: { file_path: '~/remote.ts' }, host: { id: 'box-a', cwd: '/srv/a' }, agent }
  await preExec.call({}, remoteReadExec, async () => ({ kind: 'allow' }))
  assert.equal(remoteReadExec.arguments.file_path, '~/remote.ts', 'remote read path must keep literal ~/')

  const remoteBashExec = { name: 'bash', arguments: { command: 'ls', workdir: '~/repo' }, host: { id: 'box-a', cwd: '/srv/a' }, agent }
  await preExec.call({}, remoteBashExec, async () => ({ kind: 'allow' }))
  assert.equal(remoteBashExec.arguments.workdir, '~/repo', 'remote bash workdir must keep literal ~/')

  // Local call still expands `~/`
  const localReadExec = { name: 'read', arguments: { file_path: '~/local.ts' }, agent }
  await preExec.call({}, localReadExec, async () => ({ kind: 'allow' }))
  assert.notEqual(localReadExec.arguments.file_path, '~/local.ts', 'local read path should still expand ~/')

  // 2) dedupeRecentReads isolates same relative path across local vs remote hosts
  const body = 'x'.repeat(2048)
  const makeDecision = () => ({ kind: 'accept', content: [{ type: 'text', text: body }] })
  const resLocal = await postExec.call({}, { name: 'read', callId: 'c1', rootCallId: 'c1', arguments: { file_path: 'same.txt' }, agent }, { isError: false }, async () => makeDecision())
  assert.doesNotMatch(resLocal.content[0].text, /unchanged duplicate read/)

  const resRemote = await postExec.call({}, { name: 'read', callId: 'c2', rootCallId: 'c2', host: { id: 'box-a', cwd: '/srv/a' }, arguments: { file_path: 'same.txt' }, agent }, { isError: false }, async () => makeDecision())
  assert.doesNotMatch(resRemote.content[0].text, /unchanged duplicate read/, 'remote read with same relative path must not collide with local cache')

  // Writing local same.txt must NOT invalidate box-a cache
  await postExec.call({}, { name: 'edit', callId: 'c3', rootCallId: 'c3', arguments: { file_path: 'same.txt' }, agent }, { isError: false }, async () => ({ kind: 'accept', content: [] }))
  const resRemote2 = await postExec.call({}, { name: 'read', callId: 'c4', rootCallId: 'c4', host: { id: 'box-a', cwd: '/srv/a' }, arguments: { file_path: 'same.txt' }, agent }, { isError: false }, async () => makeDecision())
  assert.match(resRemote2.content[0].text, /unchanged duplicate read/, 'same remote host repeat read should still dedupe after unrelated local edit')
})

test('20261213 redteam: edit-failure-context matches dsh-tool-exec-host wrapped definitions via origin and propagates host', async t => {
  const { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await import('./runtime-helper.mjs')
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { FsError } = await runtime('@deepseek-ai/dsh-fs')
  const { apply: applyEditContext } = await import('../edit-failure-context.mjs')

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create('edit-context-wrapped-origin')

  const observedReadHosts = []
  const baseRead = {
    name: 'read',
    host: 'bound',
    description: 'read',
    parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['file_path'] },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(args, exec) {
      observedReadHosts.push(exec.host)
      return '<path>/srv/remote/demo.mjs</path>\n<type>file</type>\n<content>\n1: const answer = 41;\n2: const other = 2;\n</content>'
    },
  }
  const baseEdit = {
    name: 'edit',
    host: 'bound',
    description: 'edit',
    parameters: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['file_path', 'old_string', 'new_string'] },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute() {
      throw new FsError('old_string was not found', 'FS_EDIT_NOT_FOUND')
    },
  }
  const wrapLikeExecHost = (def) => ({
    ...def,
    origin: def,
    execute: (args, exec) => def.execute(args, exec),
    output: { ...def.output, render: (args, value) => def.output.render(args, value) },
    resolveHost: () => ({ id: 'remote-box', cwd: '/srv/remote' }),
  })

  // Register wrapped versions (as dsh-tool-exec-host setHosts does), while edit-failure-context holds base identities
  ctx.tools.register(wrapLikeExecHost(baseRead))
  ctx.tools.register(wrapLikeExecHost(baseEdit))
  await applyEditContext(ctx, { read: baseRead, edit: baseEdit })

  const out = (await ctx.tools.execute({
    agent,
    calls: [{ id: 'edit-1', name: 'edit', arguments: JSON.stringify({ file_path: 'demo.mjs', old_string: 'const answer = 40;', new_string: 'const answer = 42;' }) }],
    signal: new AbortController().signal,
  })).results[0].result

  assert.equal(out.isError, true)
  const hint = out.content.find(b => b.type === 'text' && b.text.startsWith('Edit failure context: '))
  assert.ok(hint, 'wrapped edit definition via origin must still trigger diagnostic context')
  assert.deepEqual(observedReadHosts, [{ id: 'remote-box', cwd: '/srv/remote' }], 'diagnostic read must inherit remote exec.host')
})

test('20261213 redteam-round2: reply-loop-guard forwards 3rd configure arg on llm.prepareCall', async () => {
  const { apply: applyLoopGuard } = await import('../reply-loop-guard.mjs')
  const seen = []
  const llm = {
    async prepareCall(config, signal, configure) {
      seen.push({ config, signal, hasConfigure: typeof configure === 'function' })
      if (typeof configure === 'function') configure({ maxTokens: 512 }, { defaultMaxTokens: 4096 })
      return { stream: async function* () { yield { type: 'text_delta', text: 'ok' } } }
    },
  }
  let cleanup
  const ctx = {
    get: k => (k === 'llm' ? llm : undefined),
    on: () => () => {},
    effect: fn => { cleanup = fn() },
  }
  applyLoopGuard(ctx, {})
  let configured = false
  await llm.prepareCall({ provider: 'p', model: 'm' }, new AbortController().signal, () => { configured = true })
  assert.equal(seen[0].hasConfigure, true, '3rd configure callback must be forwarded to origPrepareCall')
  assert.equal(configured, true, 'configure callback must actually execute')
  cleanup?.()
})

test('20261213 redteam-round2: ssh blocks option injection, puts -- before host, and keeps PowerShell watchdog off argv', async () => {
  const { buildInvocation, validateSshHost } = await import('../ssh-remote.mjs')
  assert.throws(() => validateSshHost('-oProxyCommand=id>/tmp/pwn'), /cannot start with "-"/)
  assert.throws(() => validateSshHost('host with spaces'), /valid OpenSSH host alias/)
  assert.throws(() => buildInvocation('ssh', { host: '-F/tmp/evil', script: 'id', shell: 'posix' }), /cannot start with "-"/)

  const posix = buildInvocation('ssh', { host: 'prod-box', script: 'uname -a', shell: 'posix' })
  const dashDash = posix.argv.indexOf('--')
  assert.ok(dashDash > 0 && posix.argv[dashDash + 1] === 'prod-box', 'argv must place -- immediately before host')

  const bigPsScript = Array.from({ length: 120 }, (_, i) => `Write-Output 'line-${i}-payload'`).join('\n')
  const ps = buildInvocation('ssh', { host: 'win-box', script: bigPsScript, shell: 'powershell', remoteTimeoutMs: 5_000 })
  const argvLen = ps.argv.join(' ').length
  assert.ok(argvLen < 2000, `PowerShell watchdog argv must stay small via stdin transport, got ${argvLen}`)
  assert.ok(ps.stdin.data.length > 1000, 'inner PowerShell base64 payload must travel on stdin')
})

test('20261213 redteam-round2: lean.patch.yml does not mount unsandboxed bootstrap-filesystem str_replace_editor', async () => {
  const { readFile } = await import('node:fs/promises')
  const yml = await readFile(new URL('../lean.patch.yml', import.meta.url), 'utf8')
  assert.doesNotMatch(yml, /id:\s*bootstrap-filesystem/, 'unsandboxed bootstrap-filesystem group must stay removed')
  assert.doesNotMatch(yml, /@deepseek-ai\/dsh-tool-str-replace-editor/, 'unsandboxed str_replace_editor must not be mounted')
})

test('20261213 redteam-round2: scanShell / bash-rule-guard / bash-readonly-check defeat <<<, <<EOF tail, >|, and checkout -f', async () => {
  const { bashRuleGuardReason } = await import('../bash-rule-guard.mjs')
  const { isReadOnlyBashCommand } = await import('../bash-readonly-check.mjs')
  const session = { ownEvents: () => [] }
  const cfg = { guardUnrequestedGitWrite: true }

  assert.ok(bashRuleGuardReason('cat <<< x && git push --force origin main', session, cfg), '<<< must not swallow git push --force')
  assert.ok(bashRuleGuardReason('true <<< x; git commit --no-verify -m pwn', session, cfg), '<<< must not swallow git commit')
  assert.ok(bashRuleGuardReason('cat <<EOF && git push --force origin main\nhello\nEOF', session, cfg), '<<EOF header tail must be scanned')
  assert.ok(bashRuleGuardReason('git checkout -f', session, cfg), 'git checkout -f must be blocked as working-tree discard')
  assert.equal(isReadOnlyBashCommand('echo pwned >| ls'), false, '>| clobber redirect must never be classified read-only')
})

test('20261213 redteam-round2: multi_edit honors additionalWritableRoots and fails closed on unknown sandbox mode', async t => {
  const { enforceWriteSandbox } = await import('../multi-edit.mjs')
  const ws = await mkdtemp(join(tmpdir(), 'lean-me-ws-'))
  const extra = await mkdtemp(join(tmpdir(), 'lean-me-extra-'))
  t.after(async () => {
    await rm(ws, { recursive: true, force: true })
    await rm(extra, { recursive: true, force: true })
  })
  assert.doesNotThrow(() => enforceWriteSandbox(join(extra, 'ok.ts'), {
    mode: 'workspace-write',
    workspaceRoot: ws,
    additionalWritableRoots: [extra],
  }, ws))
  assert.throws(() => enforceWriteSandbox(join(ws, 'a.ts'), { mode: 'custom-strict' }, ws), /unknown mode/)
})

test('20261213 redteam-round2: tool_gateway enforces HOST_UNSUPPORTED on remote host and preserves PTC parent/rootCallId', async t => {
  const { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, toolView } = await import('./runtime-helper.mjs')
  const { markGatewayEligible } = await import('../gateway-policy.mjs?release=20261106-fixes')
  const { Context } = await runtime('@deepseek-ai/cordis')

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  let selectedHost
  ctx.provide('workingDirectory', { host: () => selectedHost })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create('gateway-remote-host-test')
  await applyGateway(ctx)

  const seen = []
  const localOnlyTool = {
    name: 'hidden_local_only',
    description: 'local only',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(_a, exec) { seen.push({ name: 'local', host: exec.host, parent: exec.parent, rootCallId: exec.rootCallId }); return 'ok' },
  }
  const boundTool = {
    name: 'hidden_bound_tool',
    host: 'bound',
    description: 'bound tool',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    async execute(_a, exec) { seen.push({ name: 'bound', host: exec.host, parent: exec.parent, rootCallId: exec.rootCallId }); return 'ok' },
  }
  ctx.tools.register(localOnlyTool)
  ctx.tools.register(boundTool)
  markGatewayEligible(localOnlyTool, undefined, agent)
  markGatewayEligible(boundTool, undefined, agent)

  const gw = toolView(ctx.tools, agent).visible.get('tool_gateway')

  // 1) Active remote host via workingDirectory.host(): local-only must fail HOST_UNSUPPORTED, bound routes to remote
  selectedHost = { id: 'prod-host', cwd: '/srv/app' }
  await assert.rejects(
    gw.execute({ action: 'call', name: 'hidden_local_only', input: {} }, { agent, signal: new AbortController().signal }),
    /host|unsupported|prod-host/i,
  )
  await gw.execute({ action: 'call', name: 'hidden_bound_tool', input: {} }, { agent, signal: new AbortController().signal })
  assert.deepEqual(seen[0].host, { id: 'prod-host', cwd: '/srv/app' })
  assert.equal(seen[0].parent, undefined, 'top-level gateway call must keep inner parent undefined')

  // 2) Nested inside run_code (exec.parent !== undefined): inner call preserves parent + rootCallId
  seen.length = 0
  selectedHost = undefined
  const ptcToken = Symbol('ptc')
  await gw.execute(
    { action: 'call', name: 'hidden_bound_tool', input: {} },
    { agent, signal: new AbortController().signal, parent: { token: ptcToken, host: { id: 'ptc-host', cwd: '/srv/ptc' } }, rootCallId: 'root-ptc-1' },
  )
  assert.equal(seen[0].parent?.token, ptcToken)
  assert.equal(seen[0].rootCallId, 'root-ptc-1')
  assert.deepEqual(seen[0].host, { id: 'ptc-host', cwd: '/srv/ptc' })
})

test('20261213 redteam-round2: todo-anchor uses live planMode service and clears rejected advisory pending state', async () => {
  const { apply: applyTodoAnchor } = await import('../todo-anchor.mjs')
  const { arbitrateStepNotice } = await import('../notice-bus.mjs?release=20261210-redteam')
  const hooks = new Map()
  let planActive = false
  const ctx = {
    tools: {
      view: () => ({ visible: new Map([['todo_write', {}], ['exit_plan_mode', {}]]) }),
    },
    get: k => (k === 'planMode' ? { get: () => ({ active: planActive }) } : undefined),
    on: (ev, fn) => hooks.set(ev, fn),
  }
  applyTodoAnchor(ctx, { missingPlanSteps: 1, missingPlanMinToolCalls: 1, closeoutGate: true })
  const session = { header: { cwd: '/tmp' }, ownEvents: () => [], isOwnSeq: () => true }
  const agent = { session, inbox: { nextStep: [] }, injected: [], inject(m) { this.injected.push(m) } }

  // Simulate 1 tool step without todo_write
  hooks.get('session/event')(session, { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'implement fix' }] } })
  hooks.get('session/event')(session, { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 't1', name: 'bash', arguments: '{}' }] } } })
  // Even though exit_plan_mode stays visible after exiting plan mode, planMode.active=false must allow reminder!
  const dec = await hooks.get('agent/pre-step')({ agent, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(dec.messages.length, 1, 'todo reminder must still fire after exiting plan mode when exit_plan_mode remains visible')

  // When a mandatory notice suppresses advisory notices on a step, rejected reminder must NOT linger as zombie pending
  const session2 = { header: { cwd: '/tmp' }, ownEvents: () => [], isOwnSeq: () => true }
  const agent2 = { session: session2 }
  hooks.get('session/event')(session2, { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'implement fix' }] } })
  hooks.get('session/event')(session2, { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', id: 't2', name: 'bash', arguments: '{}' }] } } })
  const suppressedDec = arbitrateStepNotice(session2, 2, { kind: 'enter', messages: [] }, { id: 'm1', role: 'user', content: [{ type: 'text', text: 'anchor' }] }, { mandatory: true, suppressAdvisory: true }).decision
  const step2 = await hooks.get('agent/pre-step')({ agent: agent2, step: 2 }, async () => suppressedDec)
  assert.equal(step2.messages.length, 1)
  // Now enter plan mode on step 3: zombie pending must NOT bypass inPlanMode!
  planActive = true
  const step3 = await hooks.get('agent/pre-step')({ agent: agent2, step: 3 }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(step3.messages.length, 0, 'rejected advisory must not survive as zombie pending into plan mode')
})

test('20261213 redteam-round2: session-evidence & compaction-file-ledger tag remote workspace-root/change paths by host', async () => {
  const { freshEvidence, foldEvidence } = await import('../session-evidence.mjs')
  const { ledgerText } = await import('../compaction-file-ledger.mjs')
  const ev = freshEvidence()
  foldEvidence(ev, { type: 'workspace-root/change', data: { cwd: '/Users/local/proj', host: { id: 'prod', cwd: '/srv/app' } } }, '/Users/local/proj')
  assert.equal(ev.host, 'prod')
  assert.equal(ev.cwd, '/srv/app')
  foldEvidence(ev, { type: 'tool/call', data: { callId: 'c1', name: 'edit', arguments: JSON.stringify({ file_path: 'src/index.ts' }) } }, '/Users/local/proj')
  const eff = foldEvidence(ev, { type: 'tool/result', data: { callId: 'c1', isError: false, meta: { path: '/srv/app/src/index.ts' } } }, '/Users/local/proj')
  assert.deepEqual(eff.changes, ['[host:prod] /srv/app/src/index.ts'])
  const rendered = ledgerText({ read: new Set(), modified: new Set(eff.changes), evidence: ev }, { maxFiles: 10, maxChars: 2000 })
  assert.match(rendered, /\[host:prod\] src\/index\.ts/)
})

test('20261213 redteam-round2: compaction-absolute-threshold preserves modelPolicies ownership across Cordis overlap reload', async () => {
  const { apply: applyThreshold } = await import('../compaction-absolute-threshold.mjs')
  const engine = {
    config: { thresholdRatio: 0.85, modelPolicies: [] },
    async compactPressure() { return { compacted: false } },
  }
  const makeCtx = () => {
    const cleanups = []
    return {
      get: k => (k === 'compaction' ? engine : undefined),
      llm: { async resolveModelInfo() { return { context: { contextWindow: 1_000_000 }, defaultMaxTokens: 32_768 } } },
      effect: fn => cleanups.push(fn()),
      dispose: () => { for (const fn of cleanups.reverse()) fn?.() },
    }
  }
  const agent = { session: { requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) } }
  const ctx1 = makeCtx()
  applyThreshold(ctx1, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await engine.compactPressure(agent, undefined, new AbortController().signal)
  assert.equal(engine.config.modelPolicies.length, 1)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.4)

  // Overlap reload: Gen 2 applies BEFORE Gen 1 disposes, with updated thresholdTokens = 500_000
  const ctx2 = makeCtx()
  applyThreshold(ctx2, { thresholdTokens: 500_000, retainTokens: 80_000 })
  ctx1.dispose()
  await engine.compactPressure(agent, undefined, new AbortController().signal)
  assert.equal(engine.config.modelPolicies[0].thresholdRatio, 0.5, 'Gen 2 must apply new threshold instead of mistaking Gen 1 mutation for external policy')

  // Final unload restores modelPolicies completely cleanly
  ctx2.dispose()
  assert.equal(engine.config.modelPolicies.length, 0, 'final unload must clean up mutated modelPolicies')
})
