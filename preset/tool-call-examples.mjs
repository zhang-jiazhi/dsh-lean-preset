/** Optional describe-only examples. This module never registers or executes tools. */
const MAX_OUTPUT_BYTES = 2048
const EXAMPLES_NOTE = '仅为参数示例，未执行。ID、标题和文件路径均为占位；按实际任务替换，勿原样提交写入或新建操作。'

// Exact names only; fresh literals prevent callers from changing later examples.
// Keep host-specific combinations explicit rather than inferring from a schema.
const EXAMPLES = new Map([
  ['job_output', () => [
    { job_id: 'job-example' },
    { job_id: 'job-example', wait: true, timeout_ms: 1000 },
  ]],
  ['timeline_tree', () => [
    { action: 'start', title: 'Example goal' },
    { action: 'select', id: 'tree-example' },
  ]],
  ['timeline_tasks', () => [
    { tree: 'tree-example', tasks: [{ id: 'check', title: 'Check result' }] },
  ]],
  ['apply_patch', () => [
    { input: '*** Begin Patch\n*** Add File: example.txt\n+Example\n*** End Patch\n' },
  ]],
  ['batch', () => [
    {
      description: 'Example: inspect a file and log a compact summary',
      code: 'const r = await tools.read({ file_path: "example.txt", limit: 20 });\nconsole.log(JSON.stringify({ lines: r.lines.length, total: r.totalLines }));',
    },
  ]],
  ['history_context', () => [
    { sessionId: 'session-example', seq: 42, before: 4, after: 4 },
  ]],
  ['cordis_inspect', () => [
    {},
    { query: { platform: 'host', provider: 'Config', method: 'list' } },
  ]],
  ['mcp__rea__analyze_function', () => [
    { procedure: '0x401000', detail: 'summary' },
  ]],
  ['mcp__rea__procedure_callers', () => [
    { procedure: '0x401000' },
  ]],
  ['mcp__rea__batch_decompile', () => [
    { addresses: ['0x401000', '0x401100'] },
  ]],
  ['mcp__rea__search_strings', () => [
    { pattern: 'example', mode: 'literal' },
  ]],
])

/** Do not let permissive additionalProperties authorize old/renamed fields. */
function declaresInput(schema, input, validate) {
  if (Object.hasOwn(schema, 'oneOf')) {
    return schema.oneOf.some(branch => {
      const errors = validate(branch, input, 'input_example')
      return Array.isArray(errors) && errors.length === 0 && declaresInput(branch, input, validate)
    })
  }
  if (Array.isArray(input)) {
    return schema.type === 'array' && Object.hasOwn(schema, 'items')
      && input.every(value => declaresInput(schema.items, value, validate))
  }
  if (input !== null && typeof input === 'object') {
    if (schema.type !== 'object' || !Object.hasOwn(schema, 'properties')) return false
    return Object.keys(input).every(key => Object.hasOwn(schema.properties, key)
      && declaresInput(schema.properties[key], input[key], validate))
  }
  return true
}

/**
 * Return additive fields for describe JSON, or {} when no example is supported.
 * The caller retains the original description and schema. SDK imports go only
 * through this context's original loader, never a separately resolved package.
 */
export async function describeToolExamples(ctx, definition) {
  try {
    const createExamples = EXAMPLES.get(definition?.name)
    if (createExamples === undefined) return {}
    let loader = ctx?.get?.('loader')
    const seen = new Set()
    while (loader?.[Symbol.for('cordis.original')] !== undefined) {
      if (seen.has(loader)) return {}
      seen.add(loader)
      loader = loader[Symbol.for('cordis.original')]
    }
    if (typeof loader?.import !== 'function') return {}
    const sdk = await loader.import('@deepseek-ai/dsh-tools')
    const { assertSupportedJsonSchema, validateJsonSchemaValue } = sdk
    if (typeof assertSupportedJsonSchema !== 'function' || typeof validateJsonSchemaValue !== 'function') return {}

    const schema = definition.parameters
    // Value validation trusts schemas and can ignore unsupported keywords.
    // Recheck both schema support and each value on every describe, without cache.
    assertSupportedJsonSchema(schema)
    const input_examples = []
    for (const example of createExamples()) {
      if (!declaresInput(schema, example, validateJsonSchemaValue)) continue
      const errors = validateJsonSchemaValue(schema, example, 'input_example')
      if (!Array.isArray(errors) || errors.length !== 0) continue
      const result = { input_examples: [...input_examples, example], examples_note: EXAMPLES_NOTE }
      if (new TextEncoder().encode(JSON.stringify(result)).byteLength <= MAX_OUTPUT_BYTES) input_examples.push(example)
    }
    return input_examples.length > 0 ? { input_examples, examples_note: EXAMPLES_NOTE } : {}
  } catch {
    // Optional guidance must never prevent the original describe from working.
    return {}
  }
}
