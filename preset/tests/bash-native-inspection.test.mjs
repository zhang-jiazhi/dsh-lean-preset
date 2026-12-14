import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planNativeBashInspection } from '../bash-native-inspection.mjs'
import { apply as normalize } from '../tool-call-normalizer.mjs'
import { mountToolsTestDependencies, runtime } from './runtime-helper.mjs'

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
