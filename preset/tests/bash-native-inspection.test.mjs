import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { planNativeBashInspection } from '../bash-native-inspection.mjs'
import { apply as normalize } from '../tool-call-normalizer.mjs'
import { mountToolsTestDependencies, runtime } from './runtime-helper.mjs'

test('自动显示只适用于无歧义的本地文本查看', () => {
  const route = (command, extra) => planNativeBashInspection({ command, ...extra }, { routeNativeReads: true })?.nativeView
  assert.equal(route("cd ~/docs && nl -ba foo.md | sed -n '1,7p'"), true)
  for (const cmd of ['cd /a && cat /b.md', 'cd /a && cat ~/b.md', 'nl -bt foo.md | sed -n 1,2p', 'cd /a && cat ../b.md', 'cat a.md | wc -l', 'cat foo.md > out.txt', 'rg bar foo.md']) {
    assert.ok(!route(cmd), cmd)
  }
  assert.ok(!route('cat a.md', { timeoutMs: 10 }))
  assert.ok(!route('cat a.md', { run_in_background: true }))
  assert.ok(!route('cat a.md', { sandbox_permissions: 'workspace-write' }))
})

test('literal single-file inspections get exact native arguments; ambiguous shell forms never do', () => {
  const cases = [
    [{ command: 'cat README.md' }, ['read', { file_path: 'README.md' }]],
    [{ command: 'cd "/fixture/中文 文件" && head -120 src/map.go' }, ['read', { file_path: '/fixture/中文 文件/src/map.go', offset: 1, limit: 120 }]],
    [{ command: "sed -n '23,44p' test.ts", workdir: '/fixture/subdir' }, ['read', { file_path: '/fixture/subdir/test.ts', offset: 23, limit: 22 }]],
    [{ command: "rg -n 'alpha|beta' ./ops.py" }, ['grep', { pattern: 'alpha|beta', path: './ops.py' }]],
  ]
  for (const [args, [tool, input]] of cases) assert.deepEqual(planNativeBashInspection(args), { tool, input })
  const pipeline = "cd /fixture && grep -n 'build\\|test' src/map.go | head -20"
  assert.deepEqual(planNativeBashInspection({ command: pipeline }), { tool: 'grep' })
  assert.deepEqual(planNativeBashInspection({ command: 'ls fixtures | head -20' }), { tool: 'glob' })
  for (const command of ['npm test', 'ssh host cat README.md', 'python3 script.py', 'sed -i s/a/b/ notes.md', 'cat README.md > copy.md',
    'cat "$PATH"', 'cat *.md', 'cat a.md b.md', 'cat ../file.md', 'cd other && cat README.md',
    'rg -n term src/ | head -20', 'head -120 archive.bin', 'git status && cat README.md', 'cat README.md | wc -l']) {
    assert.equal(planNativeBashInspection({ command })?.input, undefined, command)
  }
  assert.equal(planNativeBashInspection({ command: 'cat README.md', run_in_background: true }), undefined)
  assert.equal(planNativeBashInspection({ command: 'cat README.md', sandbox_permissions: 'workspace-write' }), undefined)
  assert.equal(planNativeBashInspection({ command: 'cd /fixture && cat notes.md', workdir: 'relative' })?.input, undefined)
})

const [{ Context }, { createScope, bindScopeParent, scopeTarget }, { ToolStep }, { Session, SESSION_FORMAT_VERSION }] = await Promise.all(
  ['cordis', 'dsh-scope', 'dsh-tools/pipeline', 'dsh-session'].map(name => runtime('@deepseek-ai/' + name)),
)

test('real dispatch guides only exposed native tools and preserves original pipeline results', async t => {
  const ctx = new Context(); t.after(() => ctx.fiber.dispose()); await mountToolsTestDependencies(ctx)
  const leanKey = {}, standardKey = {}, bodies = []
  await createScope(ctx, leanKey).ctx.plugin({ name: 'native-inspection-fixture', apply: normalize }, { guideNativeBashInspection: true })
  for (const name of ['bash', 'read', 'grep', 'glob']) ctx.tools.register({
    name, description: 'Inert native routing fixture', parameters: { type: 'object', additionalProperties: true },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async args => { bodies.push({ name, args }); return name + ' retained' },
  })
  const create = (scope = leanKey) => {
    const id = `test-route-${++sequence}`
    const agent = { id, session: Session.create(id, [], {
      id, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false, agentPreset: 'fixture', cwd: '/fixture',
    }) }
    agent.ctx = createScope(ctx, agent).ctx
    return { agent, binding: bindScopeParent(agent, scope) }
  }
  let sequence = 0
  const call = async (agent, name, args, withStep = true) => {
    const input = { agent, signal: new AbortController().signal, calls: [{ id: `native-route-${++sequence}`, name, arguments: JSON.stringify(args) }] }
    if (withStep) input.toolStep = ToolStep.capture(ctx.tools, agent)
    return (await ctx.tools.execute(input)).results[0].result
  }
  const { agent, binding } = create()
  const denied = await call(agent, 'bash', { command: 'head -40 notes.md' })
  assert.equal(denied.error?.info?.code, 'LEAN_NATIVE_INSPECTION')
  assert.match(denied.error.message, /read\(\{"file_path":"notes.md","offset":1,"limit":40\}\)/)
  assert.deepEqual(bodies, [])
  assert.equal((await call(agent, 'read', { file_path: 'notes.md', offset: 1, limit: 40 })).value, 'read retained')
  assert.equal((await call(agent, 'bash', { command: 'head -40 notes.md' })).value, 'bash retained')
  const start = agent.session.append('turn/start', { turn: 2 })
  ctx.emit(scopeTarget(agent.session, agent), 'session/event', agent.session, start)
  assert.equal((await call(agent, 'bash', { command: 'head -40 notes.md' })).error?.info?.code, 'LEAN_NATIVE_INSPECTION')
  const script = 'cd /fixture && grep -n item src/notes.md | head -20'
  const first = await call(agent, 'bash', { command: script }), second = await call(agent, 'bash', { command: script })
  assert.equal(first.value, 'bash retained')
  assert.match(first.content.at(-1).text, /call `grep` directly/)
  assert.equal(second.content.length, 1)
  assert.equal(bodies.at(-1).args.command, script)
  const mixed = await ctx.tools.execute({ agent, signal: new AbortController().signal, toolStep: ToolStep.capture(ctx.tools, agent),
    calls: ['ls -l src', 'cat notes.md | wc -l'].map((command, i) => ({ id: `h-${i}`, name: 'bash', arguments: JSON.stringify({ command }) })),
  })
  assert.equal(mixed.results.flatMap(x => x.result.content).filter(b => b.text?.startsWith('LEAN tool choice:')).length, 1)
  assert.equal((await call(agent, 'bash', { command: 'npm test' })).value, 'bash retained')
  assert.equal((await call(agent, 'bash', { command: 'cat notes.md' }, false)).value, 'bash retained')
  const explicit = create().agent
  const ask = (session, kind) => session.append('user/message', {
    id: `ask-${kind}`, role: 'user', source: { kind }, content: [{ type: 'text', text: '请用 Bash 原样执行 `cat notes.md`，保留原始输出' }],
  }, { surfaceOp: 'append' })
  ask(explicit.session, 'user')
  assert.equal((await call(explicit, 'bash', { command: 'cat notes.md' })).value, 'bash retained')
  const synthetic = create().agent
  ask(synthetic.session, 'agent-message')
  assert.equal((await call(synthetic, 'bash', { command: 'cat notes.md' })).error?.info?.code, 'LEAN_NATIVE_INSPECTION')
  const nested = { name: 'bash', callId: 'subcall', rootCallId: 'program', agent, toolStep: ToolStep.capture(ctx.tools, agent),
    definition: ctx.tools.get('bash', agent), arguments: { command: 'cat notes.md' } }
  assert.deepEqual(await ctx.waterfall(scopeTarget(ctx.tools, agent), 'tools/pre-execute', nested, async () => ({ kind: 'allow' })), { kind: 'allow' })
  const restricted = create().agent
  await restricted.ctx.plugin({ name: 'native-inspection-restricted', inject: ['tools'], apply(c) { c.tools.restrict({ deny: ['read'] }) } })
  assert.equal((await call(restricted, 'bash', { command: 'cat notes.md' })).value, 'bash retained')
  binding.rebind(standardKey)
  assert.equal((await call(agent, 'bash', { command: 'cat notes.md' })).value, 'bash retained')
})

test('strict LEAN routing corrects each independent inspection before dispatch, without swallowing real CLI work', async t => {
  const ctx = new Context(); t.after(() => ctx.fiber.dispose()); await mountToolsTestDependencies(ctx)
  const key = {}, bodies = []
  await createScope(ctx, key).ctx.plugin({ name: 'inspection-policy', apply: normalize }, { guideNativeBashInspection: true, enforceNativeInspection: true })
  for (const name of ['bash', 'read', 'grep', 'glob']) ctx.tools.register({
    name, description: 'fixture', parameters: { type: 'object', additionalProperties: true },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async args => { bodies.push(args.command); return 'ok' },
  })
  const id = 'strict-routing'
  const agent = { id, session: Session.create(id, [], { id, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false, agentPreset: 'fixture', cwd: '/fixture' }) }
  agent.ctx = createScope(ctx, agent).ctx
  bindScopeParent(agent, key)
  let seq = 0
  const dispatch = async commands => (await ctx.tools.execute({
    agent, signal: new AbortController().signal, toolStep: ToolStep.capture(ctx.tools, agent),
    calls: commands.map(command => ({ id: `route-${++seq}`, name: 'bash', arguments: JSON.stringify({ command }) })),
  })).results.map(item => item.result)
  const avoid = [
    'cat a.md', 'cat b.md', 'cat a.md', 'grep -n abc src/a.ts | head -20',
    'cd /fixture && rg -n term src/ | head -20', 'ls src/', 'find src -name "*.ts"',
    'cd /fixture && nl -ba file.ts | sed -n 1,5p; echo ===; grep -n term src/file.ts',
  ]
  const rejected = await dispatch(avoid)
  assert.deepEqual(bodies, [])
  assert.ok(rejected.every(r => r.error?.info?.code === 'LEAN_NATIVE_INSPECTION'))
  assert.match(rejected[3].error.message, /grep/)
  assert.match(rejected[5].error.message, /glob/)
  assert.equal((await dispatch(['cat c.md']))[0].error?.info?.code, 'LEAN_NATIVE_INSPECTION')
  const real = [
    'npm test | tail -20', 'git log | grep fix', 'node --test foo.test.js', 'python3 check.py',
    'rg --version', 'echo hello | grep hello', 'ls -l /dev/null', 'cat foo.txt | wc -l',
    'node -p process.version', `python3 -c "import sys;print(sys.version)"`,
    `node -e "require('fs').writeFileSync('x', 'y')"`, 'tail -c 400 test.log',
  ]
  await dispatch(real)
  assert.deepEqual(bodies, real)
  agent.session.append('user/message', { id: 'ask', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '请用 Bash 原样执行 `cat a.md`' }] }, { surfaceOp: 'append' })
  assert.equal((await dispatch(['cat a.md']))[0].value, 'ok')
  await agent.ctx.plugin({ name: 'no-native', inject: ['tools'], apply(c) { c.tools.restrict({ deny: ['grep'] }) } })
  assert.ok((await dispatch([avoid[3], `python3 -c "print(open('file.ts').read())"`])).every(r => r.value === 'ok'))
})

test('read deduplication anchors only to a complete top-level result, including long UTF-8 lines', async () => {
  const listeners = {}
  normalize({ on(name, fn) { listeners[name] = fn } }, { dedupeRecentReads: true, dedupeReadWindow: 2 })
  const session = { header: { cwd: '/fixture' } }
  const exec = { name: 'read', arguments: { file_path: 'data.json' }, agent: { session }, rootCallId: 'root', callId: 'root' }
  const full = '字🙂'.repeat(3000)
  const deliver = (changes = {}, text = full) => listeners['tools/post-execute']({ ...exec, ...changes },
    { content: [{ type: 'text', text }] }, async () => ({ kind: 'accept' }))
  assert.equal((await deliver({ callId: 'child', parent: {} })).content, undefined)
  assert.equal((await deliver()).content, undefined)
  for (const n of [1, 2]) {
    const folded = (await deliver()).content[0].text
    assert.match(folded, new RegExp(`returned ${n} tool call`))
    assert(!folded.includes('\uFFFD') && Buffer.byteLength(folded) < 1024)
  }
  assert.equal((await deliver()).content, undefined)
  assert.equal((await deliver({ callId: 'child', parent: {} })).content, undefined)
  listeners['session/event'](session, { type: 'compaction/end', data: {} })
  assert.equal((await deliver()).content, undefined)
  await deliver({ name: 'edit', parent: {}, callId: 'write' })
  assert.equal((await deliver()).content, undefined)
})

test('tilde cd + nl|sed-n and compound pure file-viewing bash are redirected; hint re-arms after repeated read-only bash', async t => {
  const home = homedir()
  // 1) ~/ cd + nl -ba | sed -n directly rewrites to native read({file_path, offset, limit})
  assert.deepEqual(
    planNativeBashInspection({ command: "cd ~/.dsh/.agent-presets/lean && nl -ba foo.mjs | sed -n '10,59p'" }),
    { tool: 'read', input: { file_path: join(home, '.dsh/.agent-presets/lean', 'foo.mjs'), offset: 10, limit: 50 } },
  )
  // 2) Compound multi-slice pure viewing triggers compoundRead, while tail / sed substitution / binary / wc -l do not
  assert.deepEqual(
    planNativeBashInspection({ command: "cd ~/.dsh/.agent-presets/lean && nl -ba a.mjs | sed -n '1,50p'; echo '==='; nl -ba b.mjs | sed -n '20,60p'" }),
    { tool: 'read', compoundRead: true },
  )
  for (const allowed of [
    'cat README.md | wc -l',
    'cd /tmp && tail -n 50 app.log',
    'cd /tmp && tail -c 4000 app.log',
    "cd /tmp && sed 's/foo/bar/g' a.txt",
    "cat a.txt | sed 's/foo/bar/g'",
    'cd /tmp && cat archive.bin',
  ]) {
    assert.equal(planNativeBashInspection({ command: allowed })?.compoundRead, undefined, allowed)
  }

  // 3) Runtime dispatch hard-redirects compound pure-read bash once and re-arms soft hint on 7th complex read-only bash
  const ctx = new Context(); t.after(() => ctx.fiber.dispose()); await mountToolsTestDependencies(ctx)
  const leanKey = {}
  await createScope(ctx, leanKey).ctx.plugin({ name: 'native-inspection-compound', apply: normalize }, { guideNativeBashInspection: true })
  for (const name of ['bash', 'read', 'grep', 'glob']) ctx.tools.register({
    name, description: 'fixture', parameters: { type: 'object', additionalProperties: true },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => `${name} ok`,
  })
  const agent = {
    id: 'compound-test',
    session: Session.create('compound-test', [], { id: 'compound-test', version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false, agentPreset: 'fixture', cwd: '/fixture' }),
  }
  agent.ctx = createScope(ctx, agent).ctx
  bindScopeParent(agent, leanKey)
  let seq = 0
  const runBash = async (command) => (await ctx.tools.execute({
    agent, signal: new AbortController().signal, toolStep: ToolStep.capture(ctx.tools, agent),
    calls: [{ id: `c-${++seq}`, name: 'bash', arguments: JSON.stringify({ command }) }],
  })).results[0].result

  const deniedCompound = await runBash("cd ~/.dsh/.agent-presets/lean && nl -ba a.mjs | sed -n '1,50p'; echo '==='; nl -ba b.mjs | sed -n '20,60p'")
  assert.equal(deniedCompound.error?.info?.code, 'LEAN_NATIVE_INSPECTION')
  assert.match(deniedCompound.error.message, /ONE parallel batch/)

  const pipeCmd = 'cd /fixture && grep -n item src/notes.md | head -20'
  const hints = []
  for (let i = 1; i <= 7; i += 1) {
    const r = await runBash(pipeCmd)
    hints.push(r.content.length > 1)
  }
  assert.deepEqual(hints, [true, false, false, false, false, false, true], 'soft hint must fire on 1st call and re-arm on 7th')
})
