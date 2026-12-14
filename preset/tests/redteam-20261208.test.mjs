import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply as applyLedger, MODIFIED_OPEN, pathsOfCall, READ_OPEN } from '../compaction-file-ledger-entry-20261214-redteam3.mjs'
import { apply as applyMultiEdit, enforceWriteSandbox } from '../multi-edit-entry-20261214-redteam3.mjs'
import { apply as applyBootstrap } from '../tool-bootstrap-entry-20261214-redteam3.mjs'
import { apply as applyNormalizer, bashRuleGuardReason, truncateToolOutput } from '../tool-call-normalizer-entry-20261214-redteam3.mjs'
import { runtime } from './runtime-helper.mjs'

test('redteam P0-1: multi_edit enforces bound env, read-only & workspace-write (incl. symlink escape), size cap, intent & observed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-rt-me-'))
  const outside = await mkdtemp(join(tmpdir(), 'lean-rt-out-'))
  t.after(() => Promise.all([rm(dir, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]))
  const insideFile = join(dir, 'ok.txt')
  const outsideFile = join(outside, 'secret.txt')
  const escapeLink = join(dir, 'escape.txt')
  await writeFile(insideFile, 'hello world\n')
  await writeFile(outsideFile, 'secret\n')
  await symlink(outsideFile, escapeLink)

  assert.throws(() => enforceWriteSandbox(insideFile, { mode: 'read-only' }, dir), /mode=read-only/)
  assert.throws(() => enforceWriteSandbox(outsideFile, { mode: 'workspace-write', workspaceRoot: dir }, dir), /outside allowed workspace/)
  assert.throws(() => enforceWriteSandbox(escapeLink, { mode: 'workspace-write', workspaceRoot: dir }, dir), /outside allowed workspace/)
  assert.doesNotThrow(() => enforceWriteSandbox(insideFile, { mode: 'workspace-write', workspaceRoot: dir }, dir))

  let registered
  let intentCalled = false
  const emitted = []
  let mode = 'read-only'
  let fileSize = 12
  const fakeFs = {
    async resolve(p) { return { path: p, displayPath: p } },
    async stat() { return { size: fileSize } },
    async readText() { return 'alpha\nbeta\n' },
    async writeText() { return { version: 'v2' } },
  }
  const ctx = {
    tools: { register(def) { registered = def } },
    get(svc) {
      if (svc === 'fs') return fakeFs
      if (svc === 'sandboxPolicy') return { resolve: () => ({ mode, workspaceRoot: dir }) }
      return undefined
    },
    async waterfall(name, _t, _e, fallback) {
      if (name === 'fs/write-intent') { intentCalled = true; return { tag: 'intent-1' } }
      return fallback()
    },
    emit(event, _target, payload) { emitted.push({ event, payload }) },
  }
  await applyMultiEdit(ctx, { maxFileBytes: 100 })
  assert.equal(registered.host, 'bound')

  // read-only denied
  await assert.rejects(
    () => registered.execute({ file_path: insideFile, edits: [{ old_string: 'alpha', new_string: 'A' }] }, { agent: { session: { header: { cwd: dir } } } }),
    /mode=read-only/,
  )

  // size cap refused before reading
  mode = 'workspace-write'
  fileSize = 500
  await assert.rejects(
    () => registered.execute({ file_path: insideFile, edits: [{ old_string: 'alpha', new_string: 'A' }] }, { agent: { session: { header: { cwd: dir } } } }),
    /exceeds 100 byte safety cap/,
  )

  // valid write runs write-intent and emits fs/observed
  fileSize = 12
  const res = await registered.execute({ file_path: insideFile, edits: [{ old_string: 'alpha', new_string: 'A' }] }, { agent: { session: { header: { cwd: dir } } } })
  assert.match(res.text, /Applied 1 edit/)
  assert.equal(intentCalled, true)
  assert.deepEqual(emitted, [{ event: 'fs/observed', payload: { kind: 'present', version: 'v2' } }])
})

test('redteam P0-2: compaction-file-ledger survives real Cordis overlap reload (new apply -> old dispose) and restores cleanly when all dispose', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const baseSummarize = async () => ({ summary: [{ type: 'text', text: 'model' }] })
  const engine = { summarize: baseSummarize }
  ctx.provide('compaction')
  ctx.compaction = engine
  const region = { messages: [{ role: 'user', content: [{ type: 'text', text: 'region '.repeat(400) }] }] }
  const session = {
    header: { cwd: process.cwd() },
    own: [{ type: 'tool/call', seq: 1, data: { callId: 'c1', name: 'multi_edit', arguments: JSON.stringify({ file_path: `${process.cwd()}/m.ts`, edits: [] }) } },
      { type: 'tool/result', seq: 2, data: { callId: 'c1', isError: false } }],
    ownEvents() { return this.own },
    isOwnSeq: () => true,
  }
  const run = async () => (await engine.summarize(region, { session }, new AbortController().signal)).summary

  const gen1 = ctx.plugin({ name: 'ledger-gen1', inject: ['compaction'], apply: applyLedger }, {})
  await gen1
  assert.equal((await run()).length, 2)

  // Mount gen2 BEFORE disposing gen1 (exact Cordis reload sequence)
  const gen2 = ctx.plugin({ name: 'ledger-gen2', inject: ['compaction'], apply: applyLedger }, {})
  await gen2
  assert.equal((await run()).length, 2, 'overlap must not double-append')

  // Dispose gen1 — gen2 MUST stay active!
  await gen1.dispose()
  const afterOldDispose = await run()
  assert.equal(afterOldDispose.length, 2, 'gen2 must remain active after gen1 disposes')
  assert.match(afterOldDispose[1].text, /m\.ts/, 'multi_edit file must be tracked in ledger')

  // Dispose gen2 — original method restored cleanly
  await gen2.dispose()
  assert.equal(engine.summarize, baseSummarize)
  assert.equal((await run()).length, 1)
})

test('redteam P1-4: compaction-file-ledger tracks multi_edit and rolls back failed tool/calls while keeping prior successful reads', async () => {
  assert.deepEqual(pathsOfCall('multi_edit', JSON.stringify({ file_path: 'src/a.ts', edits: [] })), { read: [], modified: ['src/a.ts'] })

  const hooks = new Map()
  const engine = { async summarize() { return { summary: [{ type: 'text', text: 'model' }] } } }
  const ctx = {
    get: name => (name === 'compaction' ? engine : undefined),
    effect: fn => fn(),
    on: (ev, fn) => hooks.set(ev, fn),
  }
  applyLedger(ctx, {})
  const onEvent = hooks.get('session/event')
  const cwd = process.cwd()
  const session = { header: { cwd }, isOwnSeq: () => true, ownEvents: () => [] }
  // 1) Failed read (ENOENT) -> rolled back
  onEvent(session, { seq: 1, type: 'tool/call', data: { callId: 'r-fail', name: 'read', arguments: JSON.stringify({ file_path: `${cwd}/missing.ts` }) } })
  onEvent(session, { seq: 2, type: 'tool/result', data: { message: { toolCallId: 'r-fail', isError: true } } })
  // 2) Failed multi_edit -> rolled back
  onEvent(session, { seq: 3, type: 'tool/call', data: { callId: 'm-fail', name: 'multi_edit', arguments: JSON.stringify({ file_path: `${cwd}/untouched.ts` }) } })
  onEvent(session, { seq: 4, type: 'tool/result', data: { callId: 'm-fail', isError: true } })
  // 3) Succeeded read followed by a later failed read -> kept
  onEvent(session, { seq: 5, type: 'tool/call', data: { callId: 'r-ok', name: 'read', arguments: JSON.stringify({ file_path: `${cwd}/kept.ts` }) } })
  onEvent(session, { seq: 6, type: 'tool/result', data: { callId: 'r-ok', isError: false } })
  onEvent(session, { seq: 7, type: 'tool/call', data: { callId: 'r-ok-2', name: 'read', arguments: JSON.stringify({ file_path: `${cwd}/kept.ts` }) } })
  onEvent(session, { seq: 8, type: 'tool/result', data: { callId: 'r-ok-2', isError: true } })
  // 4) Succeeded multi_edit -> kept
  onEvent(session, { seq: 9, type: 'tool/call', data: { callId: 'm-ok', name: 'multi_edit', arguments: JSON.stringify({ file_path: `${cwd}/changed.ts` }) } })
  onEvent(session, { seq: 10, type: 'tool/result', data: { callId: 'm-ok', isError: false } })

  const region = { messages: [{ role: 'user', content: [{ type: 'text', text: 'word '.repeat(500) }] }] }
  const out = await engine.summarize(region, { session }, new AbortController().signal)
  const text = out.summary.map(b => b.text).join('\n')
  assert.ok(text.includes(READ_OPEN) && text.includes('kept.ts'))
  assert.ok(!text.includes('missing.ts'), 'failed read must be rolled back')
  assert.ok(text.includes(MODIFIED_OPEN) && text.includes('changed.ts'))
  assert.ok(!text.includes('untouched.ts'), 'failed multi_edit must be rolled back')
})

test('redteam P0-3 & P2-7: alwaysSuppressContextSources blocks baseline agent-instructions but preserves nested subdir AGENTS.md; tool:apply_patch disambiguates multi_edit', async () => {
  const hooks = new Map()
  const ctx = { on: (ev, fn) => hooks.set(ev, fn), logger: { info() {}, warn() {} } }
  applyBootstrap(ctx, {
    bootstrapTools: ['bash', 'edit', 'multi_edit', 'apply_patch', 'tool_gateway'],
    residentTools: ['bash', 'edit', 'multi_edit', 'apply_patch', 'tool_gateway'],
    keptSections: ['tool:apply_patch'],
    startPromoted: true,
    alwaysSuppressContextSources: true,
    suppressedContextSources: ['agent-instructions', 'skill-catalog'],
  })
  const session = { id: 'subdir-rules', header: { agentPreset: 'lean', delegationDepth: 0 }, ownEvents: () => [], snapshotEvents: () => [] }
  const preStep = hooks.get('agent/pre-step')
  const incoming = [
    { role: 'user', content: [{ type: 'text', text: 'dup root baseline' }], source: { kind: 'agent-instructions', form: 'instructions', baseline: true } },
    { role: 'user', content: [{ type: 'text', text: 'packages/sub/AGENTS.md' }], source: { kind: 'agent-instructions', form: 'instructions', changes: [{ path: 'packages/sub/AGENTS.md' }] } },
    { role: 'user', content: [{ type: 'text', text: 'dup skill catalog' }], source: { kind: 'skill-catalog', form: 'catalog' } },
  ]
  const res = await preStep({ agent: { session }, messages: [], step: 2 }, async () => ({ kind: 'continue', messages: incoming }))
  assert.equal(res.messages.length, 1)
  assert.equal(res.messages[0].content[0].text, 'packages/sub/AGENTS.md')

  // Verify tool:apply_patch section disambiguates multi_edit
  const assemble = hooks.get('system-prompt/assemble')
  const assembled = {
    tools: [{ name: 'bash' }, { name: 'edit' }, { name: 'multi_edit' }, { name: 'apply_patch' }, { name: 'tool_gateway' }],
    sections: [{ name: 'tool:apply_patch', order: 1350, text: 'Prefer apply_patch over separate edit calls for changes across files or separated regions.' }],
    contexts: [],
  }
  const s = await assemble(assembled, { agent: { session } }, async () => assembled)
  const patchSec = s.sections.find(x => x.name === 'tool:apply_patch')
  assert.match(patchSec.text, /across multiple files.*multi_edit/)
})

test('redteam P1-5: truncateToolOutput skips spilling secrets, respects small maxBytes strictly, and never chops tool_gateway batch calls[]', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-rt-trunc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Secret output must NOT be written to disk
  const secretText = `Header\nAuthorization: Bearer super_secret_token_value_123456\n${'X'.repeat(3000)}`
  const secOut = truncateToolOutput(secretText, 1024, { tempDir: dir })
  assert.equal(secOut.truncated, true)
  assert.equal(secOut.savedPath, null)
  assert.equal(secOut.sensitive, true)
  assert.match(secOut.text, /spill skipped/)

  // Small maxBytes (512) strictly bounded
  const tight = truncateToolOutput('Z'.repeat(3000), 512, { tempDir: dir })
  assert.equal(tight.truncated, true)
  assert.ok(Buffer.byteLength(tight.text, 'utf8') <= 512, `got ${Buffer.byteLength(tight.text, 'utf8')} bytes`)

  // tool_gateway batch calls[] is NOT mid-truncated, single call IS truncated
  const hooks = new Map()
  applyNormalizer({ on: (ev, fn) => hooks.set(ev, fn) }, { maxMcpInlineBytes: 1024 })
  const post = hooks.get('tools/post-execute')
  const huge = 'B'.repeat(3000)
  const batchRes = await post(
    { name: 'tool_gateway', arguments: { action: 'call', calls: [{ name: 'a', input: {} }, { name: 'b', input: {} }] } },
    { isError: false, content: [{ type: 'text', text: huge }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: huge }] }),
  )
  assert.equal(batchRes.content[0].text, huge, 'batch calls[] must not be truncated mid-response')

  const singleRes = await post(
    { name: 'tool_gateway', arguments: { action: 'call', name: 'mcp__rea__decompile', input: {} } },
    { isError: false, content: [{ type: 'text', text: huge }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: huge }] }),
  )
  assert.match(singleRes.content[0].text, /\[lean output truncated:/)
})

test('redteam P1-6: bash-rule-guard blocks unconfirmed push, branch -D, clean -f, checkout -- / restore worktree and rejects non-git submit phrases', () => {
  const mkSession = (text) => ({
    ownEvents: () => [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } }],
  })
  const cfg = { guardUnrequestedGitWrite: true, guardPipefailHead: true }

  // Non-git "提交表单" must NOT authorize git commit
  assert.match(bashRuleGuardReason('git commit -m "sneak"', mkSession('请提交这个表单和工单'), cfg), /Git commits are disabled/)
  assert.match(bashRuleGuardReason('git commit -m "sneak"', mkSession('帮我提交一个 issue'), cfg), /Git commits are disabled/)
  // Explicit git commit still works
  assert.equal(bashRuleGuardReason('git commit -m "ok"', mkSession('请提交这些代码修改'), cfg), undefined)

  // Ordinary git push blocked unless confirmed; dry-run allowed; explicit push allowed
  assert.match(bashRuleGuardReason('git push origin feature-x', mkSession('修好 bug 并提交代码'), cfg), /git push.*requires explicit user confirmation/)
  assert.equal(bashRuleGuardReason('git push --dry-run origin feature-x', mkSession('修好 bug'), cfg), undefined)
  assert.equal(bashRuleGuardReason('git push origin feature-x', mkSession('请提交并推送到远端'), cfg), undefined)

  // git branch -D blocked unless confirmed
  assert.match(bashRuleGuardReason('git branch -D old-feat', mkSession('修好 bug'), cfg), /branch -D/)
  assert.equal(bashRuleGuardReason('git branch -D old-feat', mkSession('确认强制删除分支 old-feat'), cfg), undefined)

  // git clean -fd blocked unless confirmed; -n dry-run allowed
  assert.match(bashRuleGuardReason('git clean -fd', mkSession('修好 bug'), cfg), /git clean -f/)
  assert.equal(bashRuleGuardReason('git clean -nd', mkSession('修好 bug'), cfg), undefined)

  // git checkout -- / git restore worktree blocked; git restore --staged allowed
  assert.match(bashRuleGuardReason('git checkout -- src/a.js', mkSession('修好 bug'), cfg), /discards uncommitted/)
  assert.match(bashRuleGuardReason('git restore src/a.js', mkSession('修好 bug'), cfg), /discards uncommitted/)
  assert.equal(bashRuleGuardReason('git restore --staged src/a.js', mkSession('修好 bug'), cfg), undefined)
})
