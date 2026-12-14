import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, writeFile, readFile, mkdir, rm, realpath } from 'node:fs/promises'
import { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from './runtime-helper.mjs'
import * as multi from '../multi-edit-entry-20261214-redteam3.mjs'
import * as fsTools from '../tool-fs-context-entry-20261213-redteam2.mjs'
import { apply as rules } from '../rules-hybrid-entry-20261214-redteam3.mjs'
import { apply as ledger } from '../compaction-file-ledger-entry-20261214-redteam3.mjs'

test('multi_edit follows the same live working directory as native read', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lean-live-edit-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dirs = ['a', 'b'].map(dir => join(root, dir))
  const file = dir => join(dir, 'same.txt')
  for (const [i, dir] of dirs.entries()) {
    await mkdir(dir)
    await writeFile(file(dir), `owner=${i}\nmode=old\n`)
  }
  const { Context } = await runtime('@deepseek-ai/cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin((await runtime('@deepseek-ai/dsh-fs-local')).default, { cwd: root })
  await ctx.plugin((await runtime('@deepseek-ai/dsh-working-directory')).default, { defaultDirectory: root })
  await ctx.plugin(fsTools, { readImage: false, applyPatch: false })
  await ctx.plugin(multi, {})
  const agent = await (await mountAgentLoopTestHarness(ctx)).create('cwd-switch-editor', {}, { cwd: dirs[0] })
  const signal = new AbortController().signal
  await ctx.workingDirectory.set(agent, dirs[1], signal)
  const call = async (name, args) => (await ctx.tools.execute({ agent, signal, calls: [{ id: name, name, arguments: JSON.stringify(args) }] })).results[0].result
  assert.ok((await call('read', { file_path: 'same.txt' })).value.lines.some(l => l.text === 'owner=1'))
  const out = await call('multi_edit', { file_path: 'same.txt', edits: [{ old_string: 'mode=old', new_string: 'mode=new' }] })
  assert.equal(out.isError, false)
  assert.equal(await readFile(file(dirs[0]), 'utf8'), 'owner=0\nmode=old\n')
  assert.equal(await readFile(file(dirs[1]), 'utf8'), 'owner=1\nmode=new\n')
})

test('command ledger uses durable process outcomes, never stdout or dispatch success', async t => {
  const hooks = new Map(), events = []
  const engine = { async summarize() { return { summary: [{ type: 'text', text: 'base' }] } } }
  ledger({ on: (k, f) => hooks.set(k, f), get: k => k === 'compaction' ? engine : undefined, effect: fn => t.after(fn()) })
  const session = { ownEvents: () => events, isOwnSeq: () => true }
  const emit = (type, data) => { const event = { type, data, seq: events.length + 1 }; events.push(event); hooks.get('session/event')(session, event) }
  for (const [id, outcome] of Object.entries({ pass: { kind: 'foreground', exitCode: 0 }, fail: { kind: 'foreground', exitCode: 7 }, slow: { kind: 'foreground', timedOut: true }, bg: { kind: 'background' }, legacy: undefined })) {
    emit('tool/call', { name: 'bash', callId: id, arguments: JSON.stringify({ command: `npm run ${id}` }) })
    emit('tool/result', { message: { toolCallId: id, isError: false, content: [{ type: 'text', text: '[exit code: 17]' }] }, meta: { leanBash: outcome } })
  }
  const res = await engine.summarize({ messages: [{ role: 'user', content: [{ type: 'text', text: 'history '.repeat(1000) }] }] }, { session }, new AbortController().signal)
  const text = res.summary.map(b => b.text).join('\n')
  for (const line of ['[ok] npm run pass', '[exit 7] npm run fail', '[timeout] npm run slow', '[started] npm run bg', '[unknown] npm run legacy']) assert.ok(text.includes(line), line)
})

async function projectFixture(t, versioned = true) {
  const globalDir = await mkdtemp(join(tmpdir(), 'lean-rule-versions-'))
  t.after(() => rm(globalDir, { recursive: true, force: true }))
  const globalFile = join(globalDir, 'global.md')
  await writeFile(globalFile, '## 0. 核心\n- GLOBAL\n')
  const root = '/fixture', cwd = root + '/a/b/c/d/e', project = root + '/AGENTS.md'
  const dirs = new Map([root, ...['/a', '/a/b', '/a/b/c', '/a/b/c/d', '/a/b/c/d/e'].map(s => root + s)].map(d => [d, 'dir-v1']))
  const files = new Map([[project, 'RULE_ONE']]), denied = new Set(), hooks = new Map()
  const counts = { resolve: 0, stat: 0, read: 0 }
  const fs = {
    async resolve(p) { counts.resolve++; return resolve(p) },
    async stat(p) {
      counts.stat++
      if (p === root + '/.git' || dirs.has(p)) return { type: 'directory', version: dirs.get(p) ?? 'git' }
      if (files.has(p)) return { type: 'file', version: versioned ? files.get(p) : undefined, size: Buffer.byteLength(files.get(p)) }
      return undefined
    },
    async readBytes(p) { counts.read++; if (denied.has(p)) throw Object.assign(new Error('temporary failure'), { code: 'EIO' }); return Buffer.from(files.get(p)) },
  }
  rules({ on: (k, f) => hooks.set(k, f), get: k => k === 'fs' ? fs : undefined, tools: { register() {} } }, { mode: 'full', rulesFile: globalFile })
  const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')
  const id = 'project-version-test'; const session = Session.create(id, [], { id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), isSeeded: false, cwd })
  const step = async () => {
    const d = await hooks.get('agent/pre-step')({ agent: { session }, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
    for (const m of d.messages) hooks.get('session/event')(session, session.append('user/message', m, { surfaceOp: 'append' }))
    return d.messages.flatMap(m => m.content.map(b => b.text)).join('\n')
  }
  return { step, files, denied, dirs, counts, project, cwd }
}

test('project rules detect in-place changes and late files without a full candidate walk per step', async t => {
  const f = await projectFixture(t)
  assert.match(await f.step(), /RULE_ONE/)
  const before = { ...f.counts }
  for (let i = 0; i < 20; i++) assert.equal(await f.step(), '')
  const probes = f.counts.stat - before.stat
  t.diagnostic(`20 warm steps: resolve=${f.counts.resolve - before.resolve}, stat=${probes}, read=${f.counts.read - before.read}`)
  assert.ok(probes < 400, `20 warm steps had ${probes} stats`)
  assert.equal(f.counts.read - before.read, 0)
  f.files.set(f.project, 'RULE_TWO')
  assert.match(await f.step(), /RULE_TWO/)
  assert.equal(await f.step(), '')
  f.files.set(f.cwd + '/AGENTS.md', 'NEW_LOCAL_RULE'); f.dirs.set(f.cwd, 'dir-v2')
  assert.match(await f.step(), /NEW_LOCAL_RULE/)
  f.files.delete(f.project); f.dirs.set('/fixture', 'dir-v3')
  assert.match(await f.step(), /AGENTS\.md 已移除/)
  assert.equal(await f.step(), '')
})

test('project rule read failure is notified once, retried and cleared on recovery', async t => {
  const f = await projectFixture(t)
  f.denied.add(f.project)
  assert.ok((await f.step()).includes(f.project))
  for (let i = 0; i < 6; i++) assert.equal(await f.step(), '')
  f.denied.clear()
  assert.match(await f.step(), /RULE_ONE/)
  assert.equal(await f.step(), '')
})

test('unversioned rule bodies refresh on same-size edits without duplicating unchanged text', async t => {
  const f = await projectFixture(t, false)
  assert.match(await f.step(), /RULE_ONE/)
  assert.equal(await f.step(), '')
  f.files.set(f.project, 'RULE_TWO')
  assert.match(await f.step(), /RULE_TWO/)
  assert.equal(await f.step(), '')
})
