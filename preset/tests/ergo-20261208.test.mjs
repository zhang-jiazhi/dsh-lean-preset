import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  apply as applyLedger,
  MODIFIED_OPEN,
  OPEN_TODOS_OPEN,
  READ_OPEN,
  RECENT_COMMANDS_OPEN,
} from '../compaction-file-ledger-entry-20261214-redteam3.mjs'
import { findClosestSnippet, quickSyntaxCheck } from '../edit-recovery.mjs'
import { applyAtomicEdits } from '../multi-edit-entry-20261214-redteam3.mjs'
import { apply as applyBootstrap } from '../tool-bootstrap-entry-20261214-redteam3.mjs'
import { apply as applyNormalizer } from '../tool-call-normalizer-entry-20261214-redteam3.mjs'
import { apply as applyGateway } from '../tool-gateway-entry-20261214-redteam3.mjs'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, runtime } from './runtime-helper.mjs'

test('ergo-1: tool_gateway search embeds compact signatures and describe supports batch names[]', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)

  const okOut = { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => [{ type: 'text', text: v.text }] }
  ctx.tools.register({
    name: 'tavily_search',
    description: 'Search the web',
    parameters: {
      type: 'object',
      properties: {
        max_results: { type: 'integer' },
        query: { type: 'string' },
        topic: { type: 'string' },
      },
      required: ['query'],
    },
    output: okOut,
    execute: async () => ({ text: 'ok' }),
  })
  ctx.tools.register({
    name: 'tavily_extract',
    description: 'Extract URLs',
    parameters: {
      type: 'object',
      properties: { urls: { type: 'array' }, depth: { type: 'string' } },
      required: ['urls'],
    },
    output: okOut,
    execute: async () => ({ text: 'ok' }),
  })
  ctx.tools.register({
    name: 'zero_arg_probe',
    description: 'Zero argument status probe',
    parameters: { type: 'object', properties: {} },
    output: okOut,
    execute: async () => ({ text: 'ok' }),
  })
  ctx.tools.register({ name: 'bash', description: 'bash', parameters: { type: 'object', properties: {} }, output: okOut, execute: async () => ({ text: 'ok' }) })

  await ctx.plugin({ name: 'boot', apply: applyBootstrap }, { bootstrapTools: ['bash', 'tool_gateway'], residentTools: ['bash', 'tool_gateway'], startPromoted: true })
  await ctx.plugin({ name: 'gw', inject: ['tools'], apply: applyGateway }, {})
  const agent = await harness.create('ergo-gw')
  const gw = agent.ctx.tools.get('tool_gateway', agent)
  const exec = { agent, signal: new AbortController().signal, deferContext() {}, concludeTurn() {} }

  // 1) search includes compact inline [args: ...] after `: ` (keeping tool names clean)
  const searchRes = await gw.execute({ action: 'search', query: 'tavily' }, exec)
  assert.match(searchRes.text, /- tavily_search: \[args: query\*, max_results\?, topic\?\] Search the web/)
  assert.match(searchRes.text, /- tavily_extract: \[args: urls\*, depth\?\] Extract URLs/)

  const zeroRes = await gw.execute({ action: 'search', query: 'zero_arg_probe' }, exec)
  assert.match(zeroRes.text, /- zero_arg_probe: Zero argument status probe/)

  // 2) list stays compact without inline signatures
  const listRes = await gw.execute({ action: 'list' }, exec)
  assert.match(listRes.text, /- tavily_search: Search the web/)

  // 3) batch describe via names[] returns both schemas in one call, plus errors for missing names
  assert.equal(gw.isConcurrencySafe({ action: 'describe', names: ['tavily_search', 'tavily_extract'] }), true)
  const batchDesc = await gw.execute({ action: 'describe', names: ['tavily_search', 'tavily_extract', 'nonexistent_tool'] }, exec)
  const parsed = JSON.parse(batchDesc.text)
  assert.deepEqual(parsed.tools.map(x => x.name), ['tavily_search', 'tavily_extract'])
  assert.equal(parsed.errors.length, 1)
  assert.equal(parsed.errors[0].name, 'nonexistent_tool')

  // 4) validation errors for invalid names usage
  await assert.rejects(() => gw.execute({ action: 'describe', name: 'tavily_search', names: ['tavily_extract'] }, exec), /either name or names/)
  await assert.rejects(() => gw.execute({ action: 'describe', names: [] }, exec), /1–8/)
  await assert.rejects(() => gw.execute({ action: 'search', query: 'tavily', names: ['tavily_search'] }, exec), /only applies to action="describe"/)
})

test('ergo-2: edit-recovery closest snippet & zero-exec post-write syntax check', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-ergo-'))
  t.after(() => rm(dir, { recursive: true, force: true }))

  // 1) findClosestSnippet locates mismatched lines with 1-based line numbers
  const sample = [
    'import fs from "node:fs"',
    '',
    'export function computeScore(items, weight = 2) {',
    '  let total = 0',
    '  for (const item of items) {',
    '    total += item.value * weight',
    '  }',
    '  return total',
    '}',
  ].join('\n')
  const snippet = findClosestSnippet(sample, 'export function computeScore(items, weight = 1) {\n  let total = 0')
  assert.ok(snippet !== null)
  assert.match(snippet, /3 \| export function computeScore\(items, weight = 2\) \{/)
  assert.equal(findClosestSnippet(sample, 'completely unrelated zzz_xyz_999'), null)

  // 2) multi_edit embeds closest lines right inside its mismatch error
  assert.throws(
    () => applyAtomicEdits(sample, [{ old_string: '  for (const item of itemList) {', new_string: '  for (const item of items) {' }]),
    /Closest lines in file:[\s\S]*5 \|   for \(const item of items\) \{/,
  )

  // 3) quickSyntaxCheck: valid/invalid JSON, valid/invalid ESM, zero-execution safety, non-target extension silent
  const validJson = join(dir, 'ok.json')
  const badJson = join(dir, 'bad.json')
  const validEsm = join(dir, 'ok.mjs')
  const badEsm = join(dir, 'bad.mjs')
  const sideEffectJs = join(dir, 'no-exec.mjs')
  const markerFile = join(dir, 'should-not-exist.txt')
  const mdFile = join(dir, 'notes.md')

  await writeFile(validJson, '{"a": 1}\n')
  await writeFile(badJson, '{"a": 1, }\n')
  await writeFile(validEsm, 'export const add = (a, b) => a + b\n')
  await writeFile(badEsm, 'export const broken = (\n')
  // Redteam: syntax check MUST NEVER execute user code!
  await writeFile(sideEffectJs, `import { writeFileSync } from 'node:fs'\nwriteFileSync(${JSON.stringify(markerFile)}, 'pwned')\nprocess.exit(99)\n`)
  await writeFile(mdFile, 'not { valid } json or js\n')

  assert.equal(quickSyntaxCheck(validJson).ok, true)
  assert.equal(quickSyntaxCheck(validJson, '\uFEFF{"key": 1}').ok, true)
  for (const path of ['tsconfig.json', 'tsconfig.build.json', '/repo/.vscode/settings.json', 'C:\\repo\\.vscode\\launch.json', 'jsconfig.json', '.eslintrc.json']) {
    assert.ok(quickSyntaxCheck(path, '{ // ok\n "key": true, }').ok, path)
  }
  assert.equal(quickSyntaxCheck('package.json', '{ // invalid\n "key": true }').ok, false)
  const badJsonRes = quickSyntaxCheck(badJson)
  assert.equal(badJsonRes.ok, false)
  assert.equal(badJsonRes.language, 'json')

  assert.equal(quickSyntaxCheck(validEsm).ok, true)
  const badEsmRes = quickSyntaxCheck(badEsm)
  assert.equal(badEsmRes.ok, false)
  assert.match(badEsmRes.message, /SyntaxError/)

  assert.equal(quickSyntaxCheck(sideEffectJs).ok, true)
  await assert.rejects(() => import('node:fs/promises').then(m => m.stat(markerFile)), /ENOENT/)
  assert.equal(quickSyntaxCheck(mdFile).ok, true)
})

test('ergo-3: tool-call-normalizer attaches edit closest snippet on failure and post-write syntax check on success', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-ergo-norm-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const targetJs = join(dir, 'app.mjs')
  await writeFile(targetJs, 'const alpha = 1\nconst beta = 2\nconst gamma = 3\n')

  const hooks = new Map()
  const fakeCtx = {
    on: (event, fn) => hooks.set(event, fn),
    get: () => undefined,
  }
  applyNormalizer(fakeCtx, { postWriteSyntaxCheck: true })

  // 1) Native `edit` not-found failure gets the base hint without bypassing read policy via raw fs.readFileSync
  const onExecute = hooks.get('tools/execute')
  const editExec = {
    name: 'edit',
    arguments: { file_path: targetJs, old_string: 'const beta = 999', new_string: 'const beta = 4' },
    agent: { session: { header: { cwd: dir } } },
  }
  const failOut = await onExecute(editExec, async () => ({
    isError: true,
    error: { message: 'old_string was not found', info: { code: 'FS_EDIT_NOT_FOUND' } },
    content: [{ type: 'text', text: 'old_string was not found' }],
  }))
  const failText = failOut.content.map(b => b.text).join('\n')
  assert.match(failText, /re-read the exact region/)
  assert.doesNotMatch(failText, /Closest lines in file:/, 'normalizer must not bypass read policy with direct readFileSync')

  // 2) Valid post-write emits ZERO extra content blocks
  const onPost = hooks.get('tools/post-execute')
  const jsonReceipt = await onPost(
    { name: 'edit', arguments: { file_path: 'config.json' }, agent: { session: { header: { cwd: dir } } } },
    { isError: false, value: { path: join(dir, 'current/config.json'), after: '{' } },
    async () => ({ kind: 'accept', content: [] }),
  )
  assert.match(jsonReceipt.content[0].text, /syntax check FAILED \(json\)/)
  const okDecision = await onPost(
    { name: 'write', arguments: { file_path: targetJs }, agent: { session: { header: { cwd: dir } } } },
    { isError: false, content: [{ type: 'text', text: 'Wrote app.mjs' }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: 'Wrote app.mjs' }] }),
  )
  assert.equal(okDecision.content.length, 1)

  // 3) Invalid post-write immediately appends syntax diagnostic
  await writeFile(targetJs, 'export function bad( {\n')
  const badDecision = await onPost(
    { name: 'multi_edit', arguments: { file_path: targetJs }, agent: { session: { header: { cwd: dir } } } },
    { isError: false, content: [{ type: 'text', text: 'Applied 1 edit' }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: 'Applied 1 edit' }] }),
  )
  const badText = badDecision.content.map(b => b.text).join('\n')
  assert.match(badText, /\[post-write syntax check FAILED \(mjs\)\]/)
  assert.match(badText, /SyntaxError/)
})

test('ergo-4: compaction-state-ledger preserves files + open todos + non-readonly recent commands under headroom cap', async () => {
  const listeners = new Map()
  const engine = {
    summarize: async () => ({ summary: [{ type: 'text', text: 'Short summary.' }], rawOutput: 'Short summary.' }),
  }
  const ctx = {
    get: name => (name === 'compaction' ? engine : undefined),
    on: (event, fn) => listeners.set(event, fn),
    effect: fn => fn(),
  }
  applyLedger(ctx, { maxFiles: 20, maxChars: 2400 })

  const events = [
    { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'read', arguments: JSON.stringify({ file_path: '/repo/src/a.js' }) } },
    { seq: 2, type: 'tool/call', data: { callId: 'c2', name: 'multi_edit', arguments: JSON.stringify({ file_path: '/repo/src/b.js', edits: [] }) } },
    // Pure read-only bash should be ignored from recent-commands
    { seq: 3, type: 'tool/call', data: { callId: 'c3', name: 'bash', arguments: JSON.stringify({ command: 'ls -la && rg foo src/' }) } },
    { seq: 4, type: 'tool/result', data: { callId: 'c3', isError: false } },
    // Non-readonly commands (ok & error) MUST be recorded with status
    { seq: 5, type: 'tool/call', data: { callId: 'c4', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } },
    { seq: 6, type: 'tool/result', data: { callId: 'c4', isError: true } },
    { seq: 7, type: 'tool/call', data: { callId: 'c5', name: 'bash', arguments: JSON.stringify({ command: 'npm run build' }) } },
    { seq: 8, type: 'tool/result', data: { callId: 'c5', isError: false, meta: { leanBash: { kind: 'foreground', exitCode: 0 } } } },
    // Todo state (completed items excluded, open items kept)
    {
      seq: 9,
      type: 'todo/write',
      data: {
        todos: [
          { content: 'Investigate bug', status: 'completed' },
          { content: 'Fix parser edge case', status: 'in_progress' },
          { content: 'Run full regression suite', status: 'pending' },
        ],
      },
    },
  ]
  events.splice(2, 0, ...['c1','c2'].map(callId => ({ type: 'tool/result', data: { callId, isError: false } })))
  events.forEach((event, index) => { event.seq = index + 1 })
  const session = {
    header: { cwd: '/repo' },
    ownEvents: () => events,
    isOwnSeq: () => true,
  }
  const bigRegion = { messages: [{ role: 'user', content: [{ type: 'text', text: 'x'.repeat(20000) }] }] }
  const out = await engine.summarize(bigRegion, { session }, new AbortController().signal)
  assert.equal(out.summary.length, 2)
  const ledger = out.summary[1].text
  assert.ok(ledger.includes(READ_OPEN) && ledger.includes('src/a.js'))
  assert.ok(ledger.includes(MODIFIED_OPEN) && ledger.includes('src/b.js'))
  assert.ok(ledger.includes(OPEN_TODOS_OPEN))
  assert.ok(ledger.includes('[>] Fix parser edge case'))
  assert.ok(ledger.includes('[ ] Run full regression suite'))
  assert.ok(!ledger.includes('Investigate bug'), 'completed todos must be excluded')
  assert.ok(ledger.includes(RECENT_COMMANDS_OPEN))
  assert.ok(ledger.includes('[error] npm test'))
  assert.ok(ledger.includes('[ok] npm run build'))
  assert.ok(!ledger.includes('ls -la'), 'read-only bash commands must not clutter recent-commands')
})
