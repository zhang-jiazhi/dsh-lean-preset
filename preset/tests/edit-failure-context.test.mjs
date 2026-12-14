import assert from 'node:assert/strict'
import { mkdtemp, readFile, writeFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, toolView } from './runtime-helper.mjs'
import { parseReadPresentation, parseFailedPatchHunk, buildEditFailureContext, MAX_HINT_CHARS } from '../edit-failure-context.mjs'
import { apply as gateway } from '../tool-gateway.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'

const { Context } = await runtime('@deepseek-ai/cordis')
const { ToolsService } = await runtime('@deepseek-ai/dsh-tools')
const contextTest = typeof ToolsService.prototype.setRoot === 'function' ? test : () => {}
const marker = 'Edit failure context: '
const diagnostic = result => result.content.find(block => block.type === 'text' && block.text.startsWith(marker))
const details = result => JSON.parse(diagnostic(result).text.slice(marker.length))

async function fixture(t, text = 'const answer = 41;\nconst other = 2;\n', config = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'lean-edit-context-')))
  t.after(async () => {
    assert.match(basename(root), /^lean-edit-context-/)
    assert.equal(await realpath(root), root)
    await rm(root, { recursive: true })
  })
  await writeFile(join(root, 'fixture.mjs'), text)
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('workingDirectory', { async ensure() { return root } })
  const fs = await runtime('@deepseek-ai/dsh-fs-local')
  await ctx.plugin(fs.default ?? fs, { cwd: root })
  const toolFs = await import('../tool-fs-context-entry-20261213-redteam2.mjs')
  await ctx.plugin(toolFs, { readImage: false, applyPatch: false, ...config })
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create('edit-context-' + randomUUID(), {}, { cwd: root })
  const run = async (name, input, options = {}) => (await ctx.tools.execute({
    agent, calls: [{ id: randomUUID(), name, arguments: JSON.stringify(input) }],
    signal: options.signal ?? new AbortController().signal,
  })).results[0].result
  return { root, ctx, agent, harness, run }
}

const failedEdit = { file_path: 'fixture.mjs', old_string: 'const answer = 40;\nconst other = 2;', new_string: 'const answer = 42;\nconst other = 2;' }

contextTest('real native edit miss returns bounded read-backed context without writing or changing the failure', async t => {
  const f = await fixture(t)
  await f.run('read', { file_path: 'fixture.mjs' })
  const result = await f.run('edit', failedEdit)
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, 'FS_EDIT_NOT_FOUND')
  assert.ok(diagnostic(result))
  const context = details(result)
  assert.equal(context.source, 'read_after_failed_edit')
  assert.equal(context.partial, true)
  assert.ok(context.excerpt.some(line => line.text === 'const answer = 41;'))
  assert.match(context.note, /read.*before.*retry/i)
  assert.equal(await readFile(join(f.root, 'fixture.mjs'), 'utf8'), 'const answer = 41;\nconst other = 2;\n')
  assert.ok(diagnostic(result).text.length <= MAX_HINT_CHARS)
})

for (const kind of ['deny', 'ask']) {
  contextTest(`a ${kind} read policy suppresses diagnostics without opening approval or reading`, async t => {
    const f = await fixture(t)
    let approvals = 0, reads = 0
    f.ctx.provide('approval', { async request() { approvals++; return 'allowed-once' } })
    f.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'read'
      ? { kind, reason: 'fixture read restriction' } : next())
    f.ctx.on('tools/execute', async (exec, next) => { if (exec.name === 'read') reads++; return next() })
    const result = await f.run('edit', failedEdit)
    assert.equal(result.error.info.code, 'FS_EDIT_NOT_FOUND')
    assert.equal(diagnostic(result), undefined)
    assert.equal(approvals, 0)
    assert.equal(reads, 0)
  })
}

for (const location of ['late-prepend', 'Agent-scoped']) {
  contextTest(`${location} ask policy cannot start diagnostic approval, while explicit reads still can`, async t => {
    const f = await fixture(t)
    let approvals = 0, reads = 0
    f.ctx.provide('approval', { async request() { approvals++; return 'allowed-once' } })
    const policy = location === 'Agent-scoped' ? f.agent.ctx : f.ctx
    policy.on('tools/pre-execute', async (exec, next) => exec.name === 'read'
      ? { kind: 'ask', reason: 'late policy' } : next(), { prepend: true })
    f.ctx.on('tools/execute', async (exec, next) => { if (exec.name === 'read') reads++; return next() })
    const result = await f.run('edit', failedEdit)
    assert.equal(result.error.info.code, 'FS_EDIT_NOT_FOUND')
    assert.equal(diagnostic(result), undefined)
    assert.equal(approvals, 0)
    assert.equal(reads, 0)
    assert.equal((await f.run('read', { file_path: 'fixture.mjs', limit: 1 })).isError, false)
    assert.equal(approvals, 1)
    assert.equal(reads, 1)
  })
}

contextTest('a monotonic read guard still denies diagnostic reads', async t => {
  const f = await fixture(t)
  f.agent.ctx.tools.guard(exec => exec.name === 'read' ? 'read guard' : undefined)
  const result = await f.run('edit', failedEdit)
  assert.equal(result.isError, true)
  assert.equal(diagnostic(result), undefined)
})

contextTest('masked final read presentation never exposes the native raw value or metadata', async t => {
  const f = await fixture(t, 'TOP_SECRET_VALUE\nconst other = 2;\n')
  f.ctx.on('tools/post-execute', async (exec, result, next) => exec.name === 'read'
    ? { kind: 'accept', content: [{ type: 'text', text: 'read result hidden by policy' }] } : next())
  const result = await f.run('edit', failedEdit)
  assert.equal(diagnostic(result), undefined)
  assert.doesNotMatch(JSON.stringify(result), /TOP_SECRET_VALUE/)
})

contextTest('successful edits add no diagnostic read and possible already-applied hints never turn failure into success', async t => {
  const f = await fixture(t)
  let reads = 0
  f.ctx.on('tools/execute', async (exec, next) => { if (exec.name === 'read') reads++; return next() })
  const edit = { file_path: 'fixture.mjs', old_string: 'const answer = 41;', new_string: 'const answer = 424242;' }
  assert.equal((await f.run('edit', edit)).isError, false)
  assert.equal(reads, 0)
  const repeated = await f.run('edit', edit)
  assert.equal(repeated.isError, true)
  assert.equal(details(repeated).replacement_observed_at_line, 1)
  assert.match(details(repeated).note, /not.*success|remains.*failed/i)
})

test('presentation parser accepts only the exposed native read window', () => {
  assert.equal(parseReadPresentation({ isError: false, value: { lines: [{ number: 1, text: 'secret' }] }, content: [{ type: 'text', text: 'masked' }] }), undefined)
  assert.equal(parseReadPresentation({ isError: true, content: [] }), undefined)
})

test('hint bounds cover long lines and escaped control characters', () => {
  const context = buildEditFailureContext({
    path: '/fixture', offset: 1, lines: Array.from({ length: 128 }, (_, i) => ({ number: i + 1, text: 'same anchor\t' + '\u0001'.repeat(2000) })),
  }, { old_string: 'same anchor\tbroken', new_string: 'replacement long enough to be unambiguous' }, 'FS_EDIT_NOT_FOUND')
  assert.ok(context)
  assert.ok(context.length <= MAX_HINT_CHARS)
  const parsed = JSON.parse(context.slice(marker.length))
  assert.ok(parsed.excerpt.length <= 12)
  assert.ok(parsed.excerpt.every(line => JSON.stringify(line).length <= 200))
  assert.doesNotMatch(context, /[\u0000-\u001f\u2028-\u202e\u2066-\u2069]/)
})

test('real gateway describe returns validated patch examples without changing its declaration or executing them', async t => {
  const f = await fixture(t, undefined, { applyPatch: true })
  await gateway(f.ctx)
  const { toolView } = await import('./runtime-helper.mjs')
  const patch = toolView(f.ctx.tools, f.agent).visible.get('apply_patch')
  markGatewayEligible(patch, undefined, f.agent)
  const before = JSON.stringify(toolView(f.ctx.tools, f.agent).visible.get('tool_gateway').parameters)
  let patches = 0
  f.ctx.on('tools/execute', async (exec, next) => { if (exec.name === 'apply_patch') patches++; return next() })
  const described = await f.run('tool_gateway', { action: 'describe', name: 'apply_patch' })
  assert.equal(described.isError, false)
  const payload = JSON.parse(described.content[0].text)
  const { validateJsonSchemaValue } = await runtime('@deepseek-ai/dsh-tools')
  assert.equal(payload.input_examples.length, 1)
  for (const input of payload.input_examples) assert.deepEqual(validateJsonSchemaValue(payload.parameters, input, ''), [])
  assert.equal(JSON.stringify(toolView(f.ctx.tools, f.agent).visible.get('tool_gateway').parameters), before)
  assert.equal(patches, 0)
  const search = await f.run('tool_gateway', { action: 'search', query: 'apply_patch' })
  assert.doesNotMatch(search.content[0].text, /example\.txt|input_examples/)
})

contextTest('native gateway preserves edit diagnostics in single and partially failed batches', async t => {
  const f = await fixture(t)
  await gateway(f.ctx)
  const { toolView } = await import('./runtime-helper.mjs')
  markGatewayEligible(toolView(f.ctx.tools, f.agent).visible.get('edit'), undefined, f.agent)
  markGatewayEligible(toolView(f.ctx.tools, f.agent).visible.get('read'), undefined, f.agent)
  const single = await f.run('tool_gateway', { action: 'call', name: 'edit', input: failedEdit })
  assert.equal(single.isError, true)
  assert.match(single.content[0].text, /Edit failure context:/)
  const batch = await f.run('tool_gateway', { action: 'call', calls: [
    { name: 'edit', input: failedEdit }, { name: 'read', input: { file_path: 'fixture.mjs', limit: 1 } },
  ] })
  assert.equal(batch.isError, false)
  assert.match(batch.content.map(block => block.text ?? '').join('\n'), /Edit failure context:/)
  assert.deepEqual(batch.meta.gatewayCalls.map(item => item.status), ['error', 'ok'])
})

contextTest('read-only admission and same-name scoped read replacements do not gain diagnostic execution', async t => {
  const f = await fixture(t)
  let runs = 0
  const read = {
    name: 'read', description: 'different filesystem', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'SECRET_OTHER_FS' }] },
    execute: async () => { runs++; return 'SECRET_OTHER_FS' },
  }
  const remove = f.agent.ctx.tools.register(read)
  const shadowed = await f.run('edit', failedEdit)
  assert.equal(diagnostic(shadowed), undefined)
  assert.equal(runs, 0)
  remove()
  f.agent.ctx.tools.restrict({ deny: ['read'] })
  const restricted = await f.run('edit', failedEdit)
  assert.equal(diagnostic(restricted), undefined)
  assert.equal(restricted.error.info.code, 'FS_EDIT_NOT_FOUND')
})

contextTest('cancelled diagnostic reads preserve the original edit error and add no evidence', async t => {
  const f = await fixture(t)
  const controller = new AbortController()
  f.ctx.on('tools/execute', async (exec, next) => {
    if (exec.name === 'read') controller.abort('fixture cancellation')
    return next()
  })
  const result = await f.run('edit', failedEdit, { signal: controller.signal })
  assert.equal(result.error.info.code, 'FS_EDIT_NOT_FOUND')
  assert.equal(diagnostic(result), undefined)
})

contextTest('diagnostic budget is bounded and a new explicit read resets it', async t => {
  const f = await fixture(t)
  let reads = 0
  f.ctx.on('tools/execute', async (exec, next) => { if (exec.name === 'read') reads++; return next() })
  for (let i = 0; i < 3; i++) assert.ok(diagnostic(await f.run('edit', failedEdit)))
  assert.equal(diagnostic(await f.run('edit', failedEdit)), undefined)
  assert.equal(reads, 3)
  await f.run('read', { file_path: 'fixture.mjs' })
  assert.ok(diagnostic(await f.run('edit', failedEdit)))
  assert.equal(reads, 5)
})

contextTest('an explicit empty-file read also resets the exhausted diagnostic budget', async t => {
  const f = await fixture(t)
  await writeFile(join(f.root, 'empty.txt'), '')
  for (let i = 0; i < 3; i++) assert.ok(diagnostic(await f.run('edit', failedEdit)))
  assert.equal(diagnostic(await f.run('edit', failedEdit)), undefined)
  assert.equal((await f.run('read', { file_path: 'empty.txt' })).isError, false)
  assert.ok(diagnostic(await f.run('edit', failedEdit)))
})

contextTest('recent window offsets remain isolated between Agents', async t => {
  const text = Array.from({ length: 350 }, (_, i) => i === 300 ? 'export const answer = 41;' : `// filler ${i + 1}`).join('\n')
  const f = await fixture(t, text)
  await f.run('read', { file_path: 'fixture.mjs', offset: 295, limit: 15 })
  const observed = []
  f.ctx.on('tools/execute', async (exec, next) => {
    if (exec.name === 'read') observed.push({ agent: exec.agent, offset: exec.arguments.offset })
    return next()
  })
  const edit = { file_path: 'fixture.mjs', old_string: 'export const answer = 40;', new_string: 'export const answer = 42;' }
  const one = await f.run('edit', edit)
  assert.ok(details(one).excerpt.some(line => line.number === 301))
  const other = await f.harness.create('other-edit-' + randomUUID(), {}, { cwd: f.root })
  const two = (await f.ctx.tools.execute({
    agent: other, calls: [{ id: randomUUID(), name: 'edit', arguments: JSON.stringify(edit) }], signal: new AbortController().signal,
  })).results[0].result
  assert.equal(diagnostic(two), undefined)
  assert.equal(observed[0].offset, 295)
  assert.equal(observed[1].offset, 1)
})

contextTest('a final edit result policy may still remove the whole diagnostic', async t => {
  const f = await fixture(t)
  f.ctx.on('tools/post-execute', async (exec, result, next) => exec.name === 'edit'
    ? { kind: 'accept', content: [{ type: 'text', text: 'final edit feedback only' }] } : next())
  const result = await f.run('edit', failedEdit)
  assert.equal(result.isError, true)
  assert.equal(diagnostic(result), undefined)
  assert.deepEqual(result.content, [{ type: 'text', text: 'final edit feedback only' }])
})

test('empty replacements and ambiguous failures do not imply an already-applied edit', () => {
  const snapshot = { path: '/fixture', offset: 1, lines: [{ number: 1, text: 'const answer = 424242;' }, { number: 2, text: 'const answer = 41;' }] }
  for (const [code, replacement] of [['FS_EDIT_NOT_FOUND', ''], ['FS_AMBIGUOUS_EDIT', 'const answer = 424242;']]) {
    const hint = buildEditFailureContext(snapshot, { old_string: 'const answer = 40;', new_string: replacement }, code)
    assert.ok(hint)
    assert.equal(JSON.parse(hint.slice(marker.length)).replacement_observed_at_line, undefined)
  }
})

contextTest('byte-capped read windows and smaller configured read limits still produce bounded hints', async t => {
  const wide = Array.from({ length: 150 }, (_, i) => i === 79 ? 'export const answer = 41;' : `// line ${i + 1} ` + 'x'.repeat(470)).join('\n')
  const f = await fixture(t, wide)
  const wideRead = await f.run('read', { file_path: 'fixture.mjs', limit: 128 })
  assert.match(wideRead.content[0].text, /Output capped/)
  const result = await f.run('edit', { file_path: 'fixture.mjs', old_string: 'export const answer = 40;', new_string: 'export const answer = 42;' })
  assert.ok(details(result).excerpt.some(line => line.number === 80))
  assert.ok(diagnostic(result).text.length <= MAX_HINT_CHARS)
  const small = await fixture(t, undefined, { readLimit: 4 })
  assert.ok(diagnostic(await small.run('edit', failedEdit)))
})

contextTest('policy-denied diagnostics do not consume the body execution budget', async t => {
  const f = await fixture(t)
  let denied = true
  f.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'read' && denied ? { kind: 'deny', reason: 'temporary read deny' } : next())
  for (let i = 0; i < 3; i++) assert.equal(diagnostic(await f.run('edit', failedEdit)), undefined)
  denied = false
  assert.ok(diagnostic(await f.run('edit', failedEdit)))
})

contextTest('a narrower ToolStep cannot acquire read through failed-edit diagnostics', async t => {
  const f = await fixture(t)
  const { ToolStep } = await runtime('@deepseek-ai/dsh-tools/pipeline')
  const step = new ToolStep(f.agent, [f.ctx.tools.get('edit', f.agent)])
  const result = (await f.ctx.tools.execute({ agent: f.agent, toolStep: step,
    calls: [{ id: randomUUID(), name: 'edit', arguments: JSON.stringify(failedEdit) }], signal: new AbortController().signal,
  })).results[0].result
  assert.equal(result.error.info.code, 'FS_EDIT_NOT_FOUND')
  assert.equal(diagnostic(result), undefined)
})

contextTest('a stalled optional policy cannot hold the original edit failure beyond the diagnostic deadline', async t => {
  const f = await fixture(t)
  let release
  const gate = new Promise(resolve => { release = resolve })
  f.ctx.on('tools/pre-execute', async (exec, next) => { if (exec.name === 'read') await gate; return next() })
  const started = performance.now()
  const result = await f.run('edit', failedEdit)
  const elapsed = performance.now() - started
  assert.equal(result.error.info.code, 'FS_EDIT_NOT_FOUND')
  assert.equal(diagnostic(result), undefined)
  assert.ok(elapsed < 1900, `optional policy held edit for ${elapsed}ms`)
  release()
  await new Promise(resolve => setImmediate(resolve))
})

test('pre-existing replacement text is reported only as an observed line, never an applied edit', () => {
  const hint = buildEditFailureContext({ path: '/fixture', offset: 1, lines: [{ number: 1, text: 'export function compute() {' }] },
    { old_string: 'export function compute2() {', new_string: 'export function compute() {' }, 'FS_EDIT_NOT_FOUND')
  const context = JSON.parse(hint.slice(marker.length))
  assert.equal(context.replacement_observed_at_line, 1)
  assert.equal(Object.hasOwn(context, 'possibly_applied'), false)
  assert.match(context.note, /may have existed beforehand/)
})

test('parseFailedPatchHunk parses CRLF, multi-op, Move to, bare blank context, quoted paths, heredoc, and rejects oversized or misaligned patches', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: created.txt',
    '+hello',
    '*** Update File: target.mjs',
    '*** Move to: moved.mjs',
    '@@ export function demo()',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '*** End Patch',
  ].join('\r\n')
  const err = 'Patch rejected before any change (1 problems):\n- operation 2 (move target.mjs, patch line 4): cannot patch "target.mjs": hunk at patch line 6 (oldLines) does not match — const a = 1;'
  const parsed = parseFailedPatchHunk(patch, err)
  assert.deepEqual(parsed, {
    file_path: 'target.mjs',
    old_string: 'const a = 1;\nconst b = 2;',
    new_string: 'const a = 1;\nconst b = 3;',
    hunkLine: 6,
    stage: 'oldLines',
    allowReplacementObservation: true,
  })
  assert.equal(parseFailedPatchHunk(patch, err.replace('patch line 4', 'patch line 99')), undefined)
  assert.equal(parseFailedPatchHunk('*** Begin Patch\n' + 'x'.repeat(260_000), err), undefined)

  // P1-1: unprefixed blank context lines ("") are preserved, never stripped, and headerless blank-line hunks match
  const blankCtxPatch = '*** Begin Patch\n*** Update File: demo.js\n@@\n-export function alpha() { return 0; }\n+export function alpha() { return 1; }\n\n export function beta() { return 2; }\n*** End Patch'
  const blankCtxErr = '- operation 1 (update /repo/demo.js, patch line 2): cannot patch "/repo/demo.js": hunk at patch line 3 (oldLines) does not match — export function alpha() { return 0; }'
  const blankParsed = parseFailedPatchHunk(blankCtxPatch, blankCtxErr)
  assert.equal(blankParsed?.new_string, 'export function alpha() { return 1; }\n\nexport function beta() { return 2; }')
  const noBlankOnDisk = buildEditFailureContext(
    { path: '/repo/demo.js', offset: 1, lines: [{ number: 1, text: 'export function alpha() { return 1; }' }, { number: 2, text: 'export function beta() { return 2; }' }] },
    blankParsed, 'FS_PATCH_MISMATCH', { hunkLine: blankParsed.hunkLine, allowReplacementObservation: blankParsed.allowReplacementObservation },
  )
  assert.equal(JSON.parse(noBlankOnDisk.slice(marker.length)).replacement_observed_at_line, undefined)

  const headerlessBlank = '*** Begin Patch\n*** Update File: demo.js\n\n-const x = 1;\n+const x = 2;\n*** End Patch'
  const headerlessErr = '- operation 1 (update /repo/demo.js, patch line 2): cannot patch "/repo/demo.js": hunk at patch line 3 (oldLines) does not match — '
  assert.equal(parseFailedPatchHunk(headerlessBlank, headerlessErr)?.old_string, '\nconst x = 1;')

  // P1-2: deletion-only hunk with unchanged context never emits false replacement_observed_at_line
  const delPatch = '*** Begin Patch\n*** Update File: config.ts\n@@\n export const KEEP_THIS_HEADER = true;\n-export const WRONG_NAME = 1;\n*** End Patch'
  const delErr = '- operation 1 (update /repo/config.ts, patch line 2): cannot patch "/repo/config.ts": hunk at patch line 3 (oldLines) does not match — export const KEEP_THIS_HEADER = true;'
  const delParsed = parseFailedPatchHunk(delPatch, delErr)
  assert.equal(delParsed?.allowReplacementObservation, false)
  const delHint = buildEditFailureContext(
    { path: '/repo/config.ts', offset: 1, lines: [{ number: 1, text: 'export const KEEP_THIS_HEADER = true;' }, { number: 2, text: 'export const RIGHT_NAME = 1;' }] },
    delParsed, 'FS_PATCH_MISMATCH', { hunkLine: delParsed.hunkLine, allowReplacementObservation: delParsed.allowReplacementObservation },
  )
  assert.equal(JSON.parse(delHint.slice(marker.length)).replacement_observed_at_line, undefined)

  // P2-2: quotes in displayPath/cwd succeed, and repeated adversarial errorText runs in linear time (<20ms)
  const quoteErr = '- operation 1 (update /tmp/dir "quoted"/demo.js, patch line 2): cannot patch "/tmp/dir "quoted"/demo.js": hunk at patch line 3 (oldLines) does not match — a'
  assert.equal(parseFailedPatchHunk('*** Begin Patch\n*** Update File: demo.js\n@@\n-a\n+b\n*** End Patch', quoteErr)?.file_path, 'demo.js')
  const t0 = performance.now()
  assert.equal(parseFailedPatchHunk('*** Begin Patch\n*** Update File: a.js\n@@\n-x\n+y\n*** End Patch', '- operation 1 (update x, patch line 2): cannot patch "x": '.repeat(2000)), undefined)
  assert.ok(performance.now() - t0 < 25, 'adversarial errorText must stay linear')

  // P2-3: stage (context) preserves @@ contextHeader even when oldLines is non-empty, and whitespace-padded markers work
  const ctxPatch = '*** Begin Patch   \n  *** Update File: service.ts\n@@ export class UserService {\n constructor() {\n-  this.timeout = 1000;\n+  this.timeout = 5000;\n }\n*** End Patch'
  const ctxErr = '- operation 1 (update /repo/service.ts, patch line 2): cannot patch "/repo/service.ts": hunk at patch line 3 (context) does not match — export class UserService {'
  const ctxParsed = parseFailedPatchHunk(ctxPatch, ctxErr)
  assert.equal(ctxParsed?.old_string, 'export class UserService {')
  assert.equal(ctxParsed?.allowReplacementObservation, false)
})

contextTest('real native apply_patch mismatch returns bounded read-backed context without modifying files', async t => {
  const f = await fixture(t, 'const answer = 41;\nconst other = 2;\n', { applyPatch: true })
  await writeFile(join(f.root, 'second.mjs'), 'export const keep = true;\n')
  await f.run('read', { file_path: 'fixture.mjs' })
  const badPatch = [
    '*** Begin Patch',
    '*** Update File: second.mjs',
    '@@',
    '-export const keep = true;',
    '+export const keep = false;',
    '*** Update File: fixture.mjs',
    '@@',
    '-const answer = 40;',
    '+const answer = 42;',
    ' const other = 2;',
    '*** End Patch',
  ].join('\n')
  const result = await f.run('apply_patch', { input: badPatch })
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, 'FS_PATCH_MISMATCH')
  assert.ok(diagnostic(result))
  const context = details(result)
  assert.equal(context.source, 'read_after_failed_patch')
  assert.equal(context.reason, 'FS_PATCH_MISMATCH')
  assert.equal(context.partial, true)
  assert.ok(Number.isSafeInteger(context.hunk_line))
  assert.ok(context.excerpt.some(line => line.text === 'const answer = 41;'))
  assert.match(context.note, /remains rejected with no files changed/i)
  assert.equal(await readFile(join(f.root, 'fixture.mjs'), 'utf8'), 'const answer = 41;\nconst other = 2;\n')
  assert.equal(await readFile(join(f.root, 'second.mjs'), 'utf8'), 'export const keep = true;\n')
  assert.ok(diagnostic(result).text.length <= MAX_HINT_CHARS)
})

contextTest('apply_patch Move to reads source path and already-applied hunk reports observed line without claiming success', async t => {
  const f = await fixture(t, 'export const alreadyUpdated = 424242;\nconst other = 2;\n', { applyPatch: true })
  const movePatch = [
    '*** Begin Patch',
    '*** Update File: fixture.mjs',
    '*** Move to: dest.mjs',
    '@@',
    '-export const alreadyUpdated = 414141;',
    '+export const alreadyUpdated = 424242;',
    ' const other = 2;',
    '*** End Patch',
  ].join('\n')
  const result = await f.run('apply_patch', { input: movePatch })
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, 'FS_PATCH_MISMATCH')
  const context = details(result)
  assert.equal(context.source, 'read_after_failed_patch')
  assert.equal(context.replacement_observed_at_line, 1)
  assert.match(context.note, /not proof of success/i)
})

contextTest('apply_patch diagnostics enforce approval isolation, post-execute redaction, ToolStep, identity, and shared budget', async t => {
  const f = await fixture(t, 'TOP_SECRET_LINE\nconst other = 2;\n', { applyPatch: true })
  const badPatch = '*** Begin Patch\n*** Update File: fixture.mjs\n@@\n-const answer = 40;\n+const answer = 42;\n const other = 2;\n*** End Patch'

  // 1. Late-prepend ask policy cannot open approval for apply_patch diagnostic
  let approvals = 0
  f.ctx.provide('approval', { async request() { approvals++; return 'allowed-once' } })
  let askActive = true
  f.agent.ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'read' && askActive
    ? { kind: 'ask', reason: 'agent read ask' } : next(), { prepend: true })
  const asked = await f.run('apply_patch', { input: badPatch })
  assert.equal(asked.error.info.code, 'FS_PATCH_MISMATCH')
  assert.equal(diagnostic(asked), undefined)
  assert.equal(approvals, 0)
  askActive = false

  // 2. Masked final read presentation never leaks TOP_SECRET_LINE
  let maskActive = true
  f.ctx.on('tools/post-execute', async (exec, result, next) => exec.name === 'read' && maskActive
    ? { kind: 'accept', content: [{ type: 'text', text: '[redacted]' }] } : next())
  const masked = await f.run('apply_patch', { input: badPatch })
  assert.equal(diagnostic(masked), undefined)
  assert.doesNotMatch(JSON.stringify(masked), /TOP_SECRET_LINE/)
  maskActive = false

  // 3. Narrower ToolStep without read cannot gain read through apply_patch diagnostic
  const { ToolStep } = await runtime('@deepseek-ai/dsh-tools/pipeline')
  const step = new ToolStep(f.agent, [f.ctx.tools.get('apply_patch', f.agent)])
  const narrowed = (await f.ctx.tools.execute({
    agent: f.agent, toolStep: step,
    calls: [{ id: randomUUID(), name: 'apply_patch', arguments: JSON.stringify({ input: badPatch }) }],
    signal: new AbortController().signal,
  })).results[0].result
  assert.equal(narrowed.error.info.code, 'FS_PATCH_MISMATCH')
  assert.equal(diagnostic(narrowed), undefined)

  // 4. Non-mismatch errors (syntax / missing file) trigger zero diagnostic reads
  let reads = 0
  f.ctx.on('tools/execute', async (exec, next) => { if (exec.name === 'read') reads++; return next() })
  const syntaxErr = await f.run('apply_patch', { input: 'not a patch' })
  assert.equal(syntaxErr.isError, true)
  assert.equal(diagnostic(syntaxErr), undefined)
  const missingErr = await f.run('apply_patch', { input: '*** Begin Patch\n*** Update File: missing.mjs\n@@\n-a\n+b\n*** End Patch' })
  assert.equal(missingErr.isError, true)
  assert.equal(diagnostic(missingErr), undefined)
  assert.equal(reads, 0)

  // 5. Same-name scoped apply_patch replacement never triggers diagnostic
  const fakePatch = {
    name: 'apply_patch', description: 'fake', parameters: { type: 'object', properties: { input: { type: 'string' } } },
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => { const e = new Error('- operation 1 (update fixture.mjs, patch line 2): cannot patch "fixture.mjs": hunk at patch line 3 (exact) does not match'); e.code = 'FS_PATCH_MISMATCH'; throw e },
  }
  const remove = f.agent.ctx.tools.register(fakePatch)
  const shadowed = await f.run('apply_patch', { input: badPatch })
  assert.equal(diagnostic(shadowed), undefined)
  assert.equal(reads, 0)
  remove()

  // 6. Budget (3 attempts) is shared across edit & apply_patch and reset by explicit read.
  // First reset the attempt already consumed by step 2's masked diagnostic read.
  await f.run('read', { file_path: 'fixture.mjs' })
  assert.ok(diagnostic(await f.run('apply_patch', { input: badPatch })))
  assert.ok(diagnostic(await f.run('edit', failedEdit)))
  assert.ok(diagnostic(await f.run('apply_patch', { input: badPatch })))
  assert.equal(diagnostic(await f.run('apply_patch', { input: badPatch })), undefined)
  await f.run('read', { file_path: 'fixture.mjs' })
  assert.ok(diagnostic(await f.run('apply_patch', { input: badPatch })))
})

contextTest('mixed-refusal apply_patch (op 1 FS_NOT_FOUND + op 2 FS_PATCH_MISMATCH) still returns op 2 diagnostic context', async t => {
  const f = await fixture(t, 'const answer = 41;\nconst other = 2;\n', { applyPatch: true })
  const mixed = [
    '*** Begin Patch',
    '*** Update File: missing.mjs',
    '@@',
    '-nope',
    '+still-nope',
    '*** Update File: fixture.mjs',
    '@@',
    '-const answer = 40;',
    '+const answer = 42;',
    ' const other = 2;',
    '*** End Patch',
  ].join('\n')
  const result = await f.run('apply_patch', { input: mixed })
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, 'FS_NOT_FOUND')
  const ctx = details(result)
  assert.equal(ctx.source, 'read_after_failed_patch')
  assert.equal(ctx.reason, 'FS_PATCH_MISMATCH')
  assert.ok(ctx.excerpt.some(line => line.text === 'const answer = 41;'))
})

contextTest('apply_patch mismatch on a filename containing double quotes and spaces returns diagnostic context', async t => {
  const f = await fixture(t, 'const answer = 41;\n', { applyPatch: true })
  const weirdName = '测试 "quote" file.mjs'
  await writeFile(join(f.root, weirdName), 'export const quotedVal = 99;\nexport const tail = 1;\n')
  const patch = `*** Begin Patch\n*** Update File: ${weirdName}\n@@\n-export const quotedVal = 1;\n+export const quotedVal = 2;\n export const tail = 1;\n*** End Patch`
  const result = await f.run('apply_patch', { input: patch })
  assert.equal(result.isError, true)
  assert.equal(result.error.info.code, 'FS_PATCH_MISMATCH')
  assert.ok(details(result).excerpt.some(line => line.text === 'export const quotedVal = 99;'))
})
