import assert from 'node:assert/strict'
import { stripTypeScriptTypes } from 'node:module'
import { test } from 'node:test'
import { renderLeanProgramSdk } from '../official-run-code-sdk.mjs'
import { runtime } from './runtime-helper.mjs'

const { renderToolsSdk } = await runtime('@deepseek-ai/dsh-tool-registry-ptc')
const string = { type: 'string' }
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false })
const call = object({ name: string, input: { type: 'object', additionalProperties: true } }, ['name'])
const gateway = {
  name: 'tool_gateway', description: 'Duplicate native instructions', hasNativeSchema: true,
  parameters: object({ action: { type: 'string', enum: ['search', 'describe', 'call', 'list'] }, name: string,
    names: { type: 'array', items: string, maxItems: 8 }, calls: { type: 'array', items: call, maxItems: 8 },
    offset: { type: 'integer', minimum: 0 }, parallel: { type: 'boolean' }, input: call.properties.input,
  }, ['action']),
  output: object({ statuses: { type: 'array', items: object({ status: { type: 'string', enum: ['ok', 'error'] } }, ['status']) } }),
}
const edit = {
  name: 'multi_edit', description: 'Duplicate edit instructions', hasNativeSchema: true,
  parameters: object({ file_path: string, edits: { type: 'array', minItems: 1,
    items: object({ old_string: { ...string, description: 'Duplicated property prose' }, new_string: string }, ['old_string', 'new_string']),
  } }, ['file_path', 'edits']), output: object({ text: string }, ['text']),
}

test('compact SDK preserves immutable input shapes and exact gateway limit hints', () => {
  const original = structuredClone([edit, gateway])
  const sdk = renderLeanProgramSdk(renderToolsSdk, [edit, gateway], 'scoped-repl')
  assert.deepEqual([edit, gateway], original)
  assert.doesNotMatch(sdk, /Duplicate|Duplicated|(?:multi_edit|tool_gateway): unknown/)
  assert.match(sdk, /edits items ≥ 1/)
  assert.match(sdk, /names items ≤ 8/)
  assert.match(sdk, /calls items ≤ 8/)
  assert.match(sdk, /offset ≥ 0/)
  assert.match(sdk, /old_string: string/)
  assert.match(sdk, /action: "search" \| "describe" \| "call" \| "list"/)
  assert.match(sdk, /status: "ok" \| "error"/)
  assert.match(sdk, /ToolCallError/)
  assert.equal(renderLeanProgramSdk(renderToolsSdk, [gateway, edit], 'scoped-repl'), sdk)
  assert.doesNotThrow(() => stripTypeScriptTypes(sdk.split('```ts\n')[1].split('\n```')[0]))
})

test('single-command guidance requires a native Bash declaration in this step', () => {
  const bash = { name: 'bash', description: 'Program binding', parameters: object({ command: string }), output: object({}) }
  const sdk = hasNativeSchema => renderLeanProgramSdk(renderToolsSdk, [{ ...bash, hasNativeSchema }], 'scoped-repl')
  assert.match(sdk(true), /call native bash directly/)
  assert.doesNotMatch(sdk(true), /When no separate `bash`|Show current directory/)
  assert.match(sdk(true), /Nonzero exits resolve normally/)
  assert.doesNotMatch(sdk(false), /native bash/)
  assert.match(sdk(false), /Show current directory/)
  assert.match(sdk(false), /exitCode/)
})

test('SDK retains instructions when no identical native declaration exists', () => {
  const bindings = [
    { name: 'standalone', description: 'Only program has this manual: */ still prose', hasNativeSchema: false,
      parameters: object({ description: { ...string, description: 'Required argument documentation' }, flag: { type: 'boolean' } }, ['description']), output: object({}) },
    { name: 'read_image', parameters: object({ file_path: string }, ['file_path']), output: object({}), hasNativeSchema: true },
  ]
  const sdk = renderLeanProgramSdk(renderToolsSdk, bindings, 'function-body')
  assert.match(sdk, /Only program has this manual/)
  assert.match(sdk, /Required argument documentation/)
  assert.match(sdk, /description: string/)
  assert.match(sdk, /read_image: Image/)
  assert.match(sdk, /erasable syntax/)
  assert.doesNotThrow(() => stripTypeScriptTypes(sdk.split('```ts\n')[1].split('\n```')[0]))
})

test('bounds on alternative argument branches are never presented as universal limits', () => {
  const binding = {
    name: 'alternatives', hasNativeSchema: true,
    parameters: object({ values: { oneOf: [
      { type: 'array', items: string, maxItems: 2 },
      { type: 'array', items: { type: 'integer' }, minItems: 5 },
    ] } }, ['values']), output: object({}),
  }
  const sdk = renderLeanProgramSdk(renderToolsSdk, [binding], 'scoped-repl')
  assert.doesNotMatch(sdk, /values items [≤≥]/)
  assert.match(sdk, /values: string\[\] \| number\[\]/)
  assert.match(sdk, /values\.oneOf\[0\] items ≤ 2/)
  assert.match(sdk, /values\.oneOf\[1\] items ≥ 5/)
  assert.equal(binding.parameters.properties.values.oneOf[0].maxItems, 2)
})
