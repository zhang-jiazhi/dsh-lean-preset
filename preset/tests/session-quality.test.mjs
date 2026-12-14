import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyAtomicEdits, apply as register } from '../multi-edit.mjs'
import { apply as normalize } from '../tool-call-normalizer.mjs'

const edit = (old_string, new_string) => ({ old_string, new_string })

test('uniform CRLF accepts read lines joined with LF and preserves untouched bytes and argument objects', () => {
  const first = Object.freeze(edit('alpha\nbeta\n', 'A\nB\nC\n'))
  const source = '前缀\r\nalpha\r\nbeta\r\nuntouched\r\nlast'
  const result = applyAtomicEdits(source, [first, edit('last', 'tail')])
  assert.equal(result.content, '前缀\r\nA\r\nB\r\nC\r\nuntouched\r\ntail')
  assert.equal(result.addedLines, 1)
  assert.equal(result.replacements, 2)
  const expanded = applyAtomicEdits('X\r\nY\r\n', [edit('X', 'A\nB')])
  assert.equal(applyAtomicEdits(expanded.content, [edit('A\nB\nY', 'OK')]).content, 'OK\r\n')
  assert.equal(applyAtomicEdits('a\nb\n', [edit('a\nb', 'x\ny')]).content, 'x\ny\n')
  assert.equal(applyAtomicEdits('a\r\nb', [edit('a\r\nb', 'a\nb')]).content, 'a\nb')
  for (const mixed of ['a\r\nb\nx', 'a\r\nb\rx']) {
    assert.throws(() => applyAtomicEdits(mixed, [edit('a\nb', 'x\ny')]), /no changes written/)
  }
})

test('multi_edit preserves significant path whitespace and checks final UTF-8 size before writing', async () => {
  const writes = []
  const disk = { resolve: async path => ({ path }), readText: async () => 'xxabcd', writeText: async ({ path }, text) => writes.push([path, text]) }
  let def
  await register({ tools: { register: v => { def = v } }, get: k => k === 'fs' ? disk : undefined }, { maxFileBytes: 6 })
  const run = edits => def.execute({ file_path: ' report.txt ', edits }, {})
  const expand = { ...edit('x', '字'), replace_all: true }
  await assert.rejects(run([expand]), /exceeds 6 byte/)
  assert.deepEqual(writes, [])
  await run([expand, edit('abcd', '')])
  assert.deepEqual(writes, [[' report.txt ', '字字']])
  assert.equal(applyAtomicEdits('xxx', [{ ...edit('x', '$&'), replace_all: true }]).content, '$&$&$&')
})

test('ambiguous and overlapping original spans identify positions and never widen the replacement', async () => {
  const source = 'alpha\r\n  end\r\nbeta\r\n  end\r\n'
  const disk = { resolve: async path => ({ path }), readText: async () => source, writeText: async () => assert.fail('unexpected write') }
  let def
  await register({ tools: { register: v => { def = v } }, get: k => k === 'fs' ? disk : undefined })
  assert.equal(def.parameters.properties.edits.maxItems, 50)
  const run = edits => def.execute({ file_path: 'in-memory.lua', edits }, { agent: { session: { header: {} } } })
  await assert.rejects(run([edit('alpha', 'a'), edit('end\n', 'finish\n')]), /edits\[1\].*2:3, 4:3.*unique/)
  await assert.rejects(run([edit('alpha\n  end', 'x'), edit('  end\nbeta', 'y')]), /overlap.*2:1/)
  await assert.rejects(run([edit('alph', 'a'), edit('lph', 'b'), edit('bet', 'c'), edit('eta', 'd')]),
    /no changes written[\s\S]*edits\[0\] and edits\[1\].*1:2[\s\S]*edits\[2\] and edits\[3\].*3:2/)
  await assert.rejects(run([edit('alpha', 'a'), edit('lp', 'b'), edit('ha', 'c')]),
    /edits\[0\] and edits\[1\].*1:2[\s\S]*edits\[0\] and edits\[2\].*1:4/)
  await assert.rejects(run(['end', 'nd'].map(s => ({ ...edit(s, 'x'), replace_all: true }))), error => {
    assert.equal(error.message.match(/overlap in the original file/g)?.length, 1)
    return true
  })
  await assert.rejects(run([{ ...edit('end', 'y'), replace_all: 'false' }]), /must be a boolean/)
  await assert.rejects(run('[{"old_string":"end","new_string":"yes"}]'), /non-empty array/)
  assert.equal(applyAtomicEdits(source, [{ ...edit('end\n', 'finish\n'), replace_all: true }]).replacements, 2)
})

test('only recognized errors get hints; input, metadata and unrelated failures remain intact', async () => {
  const listeners = new Map()
  normalize({ on: (name, fn) => listeners.set(name, fn) })
  const execute = listeners.get('tools/execute')
  const run = async (name, args, message, parent) => {
    const error = { message, info: { code: 'TEST' } }
    const original = { isError: true, error, content: [{ type: 'text', text: message }] }
    const exec = { name, arguments: args, parent }
    const result = await execute(exec, async () => original)
    assert.deepEqual(exec.arguments, args)
    assert.equal(result.isError, true)
    assert.equal(result.error.info, error.info)
    assert.equal(original.error.message, message)
    return result
  }
  const outer = await run('read', { limit: -45 }, 'invalid arguments: limit must be a positive integer')
  assert.equal(outer.content.length, 2)
  assert.doesNotMatch(outer.error.message, /Hint:/)
  const wrongType = await run('multi_edit', { edits: '[bad]' }, 'multi_edit: `edits` must be a non-empty array of objects')
  assert.match(wrongType.content.at(-1).text, /Do not stringify/)
  const parse = await run('run_code', { code: 'const x = [1,2;' }, "code run failed (exception): Expected ',', got ';'")
  assert.match(parse.content.at(-1).text, /parse error near line 1/)
  for (const [name, args, message] of [
    ['run_code', { code: 'return helper()' }, 'code run failed (exception): ReferenceError: helper is not defined'],
    ['run_code', { code: 'const x = ;' }, 'code run failed (exception): ToolCallError: blocked'],
    ['run_code', { code: 'inspect(1)' }, 'code run failed (exception): file missing'],
    ['read', { limit: -45 }, 'stat aborted'], ['grep', { pattern: '\b' }, 'permission denied'],
  ]) assert.equal((await run(name, args, message, {})).content.length, 1)
})
