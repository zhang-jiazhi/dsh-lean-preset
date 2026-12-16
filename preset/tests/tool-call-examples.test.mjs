import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describeToolExamples } from '../tool-call-examples.mjs?release=20261203-examples'
import { runtime, runtimeRoot, mountAgentLoopTestDependencies, toolView } from './runtime-helper.mjs'

const sdk = await runtime('@deepseek-ai/dsh-tools')
const { validateJsonSchemaValue, parameterSchemaSpecToJsonSchema } = sdk
assert.equal(typeof validateJsonSchemaValue, 'function', 'tests require the selected host SDK validator')

// Handwritten minimal contracts for mutation tests; real registration coverage
// lives in the integration tests below. Examples are never executed.
const specs = {
  job_output: {
    job_id: { type: 'string', required: true },
    wait: { type: 'boolean' },
    timeout_ms: { type: 'number' },
  },
  timeline_tree: {
    action: { type: 'string', required: true, enum: ['start', 'select'] },
    id: { type: 'string' },
    title: { type: 'string' },
    description: { type: 'string' },
  },
  timeline_tasks: {
    tree: { type: 'string' },
    tasks: {
      type: 'array', required: true,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string' },
          parent: { oneOf: [{ type: 'string' }, { type: 'null' }] },
          status: { type: 'string', enum: ['pending', 'active', 'done', 'paused', 'blocked', 'retired'] },
          note: { type: 'string' },
        },
      },
    },
  },
  apply_patch: {
    input: { type: 'string', required: true },
    sandbox_permissions: { type: 'string', enum: ['workspace-write', 'danger-full-access'] },
    justification: { type: 'string' },
  },
  batch: {
    description: { type: 'string', required: true },
    code: { type: 'string', required: true },
    timeoutMs: { type: 'number' },
  },
  history_context: {
    sessionId: { type: 'string', required: true },
    seq: { type: 'number', required: true },
    before: { type: 'number' },
    after: { type: 'number' },
  },
  cordis_inspect: {
    query: {
      type: 'object', additionalProperties: false,
      properties: {
        platform: { type: 'string', required: true, enum: ['host', 'client'] },
        provider: { type: 'string', required: true },
        method: { type: 'string', required: true },
      },
    },
  },
  mcp__rea__analyze_function: {
    procedure: { type: 'string', required: true },
    detail: { type: 'string', enum: ['complete', 'summary'] },
  },
  mcp__rea__procedure_callers: {
    procedure: { type: 'string', required: true },
  },
  mcp__rea__batch_decompile: {
    addresses: { type: 'array', required: true, items: { type: 'string' } },
  },
  mcp__rea__search_strings: {
    pattern: { type: 'string', required: true },
    mode: { type: 'string', enum: ['literal', 'regex'] },
  },
}

const definition = name => ({
  name, description: 'Original description',
  parameters: parameterSchemaSpecToJsonSchema(specs[name]),
  execute() { assert.fail('examples must never execute tools') },
})
const context = (module = sdk) => ({
  get(name) {
    assert.equal(name, 'loader')
    return { async import(name) { assert.equal(name, '@deepseek-ai/dsh-tools'); return module } }
  },
})

for (const name of Object.keys(specs)) {
  test(`${name}: returns one or two short inputs accepted by the real SDK`, async () => {
    const tool = definition(name)
    const before = JSON.stringify(tool)
    const result = await describeToolExamples(context(), tool)
    assert.deepEqual(Object.keys(result).sort(), ['examples_note', 'input_examples'])
    assert.ok(result.input_examples.length >= 1 && result.input_examples.length <= 2)
    for (const input of result.input_examples) {
      assert.deepEqual(validateJsonSchemaValue(tool.parameters, input, 'example'), [])
    }
    assert.match(result.examples_note, /(?:replace|替换)/i)
    assert.match(result.examples_note, /(?:ID|路径|path)/i)
    assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 2048)
    assert.equal(JSON.stringify(tool), before)
  })
}

test('imports through the original loader and retains its method receiver', async () => {
  const calls = []
  const original = {
    async import(name) { assert.equal(this, original); calls.push(name); return sdk },
  }
  const ctx = { get: () => ({
    [Symbol.for('cordis.original')]: original,
    import() { assert.fail('the traced loader must not import') },
  }) }
  assert.ok((await describeToolExamples(ctx, definition('job_output'))).input_examples)
  assert.deepEqual(calls, ['@deepseek-ai/dsh-tools'])
})

test('real host Loader imports the same SDK instance and returns validated examples', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { default: Loader } = await runtime('@deepseek-ai/cordis-plugin-loader')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Loader, { baseUrl: pathToFileURL(resolve(runtimeRoot, 'cordis.yml')).href })
  const traced = ctx.get('loader')
  const original = traced[Symbol.for('cordis.original')] ?? traced
  assert.equal((await original.import('@deepseek-ai/dsh-tools')).validateJsonSchemaValue, validateJsonSchemaValue)
  const tool = definition('job_output')
  const result = await describeToolExamples(ctx, tool)
  assert.ok(result.input_examples.length)
  for (const input of result.input_examples) assert.deepEqual(validateJsonSchemaValue(tool.parameters, input, 'example'), [])
})

test('each returned input passes the current schema and an explicit path to the SDK', async () => {
  const tool = definition('job_output')
  const seen = []
  const ctx = context({ ...sdk, validateJsonSchemaValue(schema, input, path) {
    assert.equal(schema, tool.parameters)
    assert.equal(typeof path, 'string')
    assert.ok(path.length > 0)
    seen.push(structuredClone(input))
    return validateJsonSchemaValue(schema, input, path)
  } })
  const result = await describeToolExamples(ctx, tool)
  assert.deepEqual(seen, result.input_examples)
})

test('job wait options stay together and use a positive short timeout', async () => {
  const { input_examples } = await describeToolExamples(context(), definition('job_output'))
  assert.ok(input_examples.some(input => input.wait === true))
  for (const input of input_examples) {
    assert.deepEqual(Object.keys(input).sort(), input.wait === true ? ['job_id', 'timeout_ms', 'wait'] : ['job_id'])
    if (input.wait === true) assert.ok(input.timeout_ms > 0 && input.timeout_ms <= 1000)
  }
})

test('timeline start/select examples preserve the host argument combinations', async () => {
  const { input_examples } = await describeToolExamples(context(), definition('timeline_tree'))
  assert.deepEqual(new Set(input_examples.map(input => input.action)), new Set(['start', 'select']))
  for (const input of input_examples) {
    if (input.action === 'start') {
      assert.ok(input.title.trim())
      assert.equal(Object.hasOwn(input, 'id'), false)
    } else {
      assert.match(input.id, /^tree-/)
      assert.equal(Object.hasOwn(input, 'title'), false)
      assert.equal(Object.hasOwn(input, 'description'), false)
    }
  }
})

test('task examples specify a tree and create a nonempty batch with stable id and title', async () => {
  const { input_examples } = await describeToolExamples(context(), definition('timeline_tasks'))
  for (const input of input_examples) {
    assert.match(input.tree, /^tree-/)
    assert.ok(input.tasks.length > 0)
    for (const task of input.tasks) assert.ok(task.id && task.title)
  }
})

test('patch examples contain a complete add-file patch with a replaceable path', async () => {
  const { input_examples } = await describeToolExamples(context(), definition('apply_patch'))
  for (const input of input_examples) {
    assert.deepEqual(Object.keys(input), ['input'])
    assert.match(input.input, /^\*\*\* Begin Patch\n\*\*\* Add File: [^\n]+\n\+[^\n]*\n\*\*\* End Patch\n?$/)
  }
})

test('unknown and prototype names have no inferred examples', async () => {
  for (const name of ['unknown', 'toString', '__proto__', 'constructor', 'JOB_OUTPUT', 'job_output_other']) {
    assert.deepEqual(await describeToolExamples({ get() { assert.fail('unknown tools need no loader') } }, { name, parameters: {} }), {})
  }
})

test('does not collect examples or defaults from tool descriptions or schemas', async () => {
  const tool = definition('job_output')
  tool.description = 'User secret: PRIVATE_DATA'
  tool.parameters.examples = [{ job_id: 'PRIVATE_DATA' }]
  tool.parameters.properties.job_id.default = 'PRIVATE_DATA'
  const result = await describeToolExamples(context(), tool)
  assert.ok(result.input_examples.length)
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_DATA/)
})

test('required field rename is not guessed even when undeclared fields are allowed', async () => {
  const tool = definition('job_output')
  tool.parameters.additionalProperties = true
  tool.parameters.properties.id = tool.parameters.properties.job_id
  delete tool.parameters.properties.job_id
  tool.parameters.required = ['id']
  assert.deepEqual(await describeToolExamples(context(), tool), {})
})

test('optional field removal omits examples using the old field despite permissive extras', async () => {
  const tool = definition('job_output')
  tool.parameters.additionalProperties = true
  delete tool.parameters.properties.wait
  const result = await describeToolExamples(context(), tool)
  assert.ok(result.input_examples.length)
  for (const input of result.input_examples) assert.equal(Object.hasOwn(input, 'wait'), false)
})

test('nested field removal is not accepted through additionalProperties', async () => {
  const tool = definition('timeline_tasks')
  const item = tool.parameters.properties.tasks.items
  item.additionalProperties = true
  delete item.properties.title
  assert.deepEqual(await describeToolExamples(context(), tool), {})
})

test('new required root and nested fields fail closed', async () => {
  for (const name of ['job_output', 'timeline_tasks']) {
    const tool = definition(name)
    const schema = name === 'job_output' ? tool.parameters : tool.parameters.properties.tasks.items
    schema.properties.token = { type: 'string' }
    schema.required = [...schema.required, 'token']
    assert.deepEqual(await describeToolExamples(context(), tool), {})
  }
})

test('schema changes are revalidated without caching by tool name or object identity', async () => {
  const tool = definition('job_output')
  assert.ok((await describeToolExamples(context(), tool)).input_examples)
  tool.parameters.properties.job_id.type = 'number'
  assert.deepEqual(await describeToolExamples(context(), tool), {})
  tool.parameters.properties.job_id.type = 'string'
  assert.ok((await describeToolExamples(context(), tool)).input_examples)
})

test('oneOf argument combinations use the real SDK and omit nonmatching examples', async () => {
  const tool = definition('timeline_tree')
  const common = tool.parameters.properties
  tool.parameters = { oneOf: [{
    type: 'object', additionalProperties: false,
    properties: { action: { type: 'string', const: 'select' }, id: common.id },
    required: ['action', 'id'],
  }, {
    type: 'object', additionalProperties: false,
    properties: { action: { type: 'string', const: 'archive' }, id: common.id },
    required: ['action', 'id'],
  }] }
  const result = await describeToolExamples(context(), tool)
  assert.equal(result.input_examples.length, 1)
  assert.equal(result.input_examples[0].action, 'select')
})

test('unsupported schema keywords are omitted even if value validation alone ignores them', async () => {
  const tool = definition('job_output')
  tool.parameters.properties.job_id.minLength = 999
  assert.deepEqual(validateJsonSchemaValue(tool.parameters, { job_id: 'x' }, 'example'), [])
  assert.deepEqual(await describeToolExamples(context(), tool), {})
})

test('the SDK rejects inherited schema properties before examples are considered', async () => {
  const tool = definition('job_output')
  tool.parameters.properties = Object.create(tool.parameters.properties)
  assert.deepEqual(await describeToolExamples(context(), tool), {})
})

test('missing loader, validator, schema assertion or failed import preserves optional behavior', async () => {
  const cases = [
    {}, { get: () => undefined }, { get: () => ({}) },
    { get() { throw new Error('no context') } },
    { get: () => ({ import() { throw new Error('missing package') } }) },
    context({}), context({ ...sdk, validateJsonSchemaValue: undefined }),
    context({ ...sdk, assertSupportedJsonSchema: undefined }),
  ]
  for (const ctx of cases) assert.deepEqual(await describeToolExamples(ctx, definition('job_output')), {})
})

test('validation exceptions and invalid validator return shapes fail closed', async () => {
  for (const validate of [() => { throw new Error('bad schema') }, () => undefined, () => true, () => ({ length: 0 }), () => ['violation']]) {
    assert.deepEqual(await describeToolExamples(context({ ...sdk, validateJsonSchemaValue: validate }), definition('job_output')), {})
  }
})

test('oversized inputs from a validator cannot exceed the fixed UTF-8 output budget', async () => {
  const ctx = context({ ...sdk, validateJsonSchemaValue(schema, input, path) {
    const result = validateJsonSchemaValue(schema, input, path)
    input.job_id = '界'.repeat(1024)
    return result
  } })
  assert.deepEqual(await describeToolExamples(ctx, definition('job_output')), {})
})

test('large source schema annotations do not enter the output budget', async () => {
  const tool = definition('apply_patch')
  tool.parameters.description = '界'.repeat(4096)
  tool.parameters.examples = [{ input: 'PRIVATE'.repeat(4096) }]
  const result = await describeToolExamples(context(), tool)
  assert.ok(result.input_examples.length)
  assert.ok(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 2048)
})

test('callers cannot mutate subsequent controlled examples', async () => {
  const first = await describeToolExamples(context(), definition('timeline_tasks'))
  first.input_examples[0].tasks[0].title = 'PRIVATE_DATA'
  const second = await describeToolExamples(context(), definition('timeline_tasks'))
  assert.doesNotMatch(JSON.stringify(second), /PRIVATE_DATA/)
})

test('invalid definition shapes and throwing accessors return no extra fields', async () => {
  for (const tool of [undefined, null, {}, { name: 'job_output' }, { name: 'job_output', parameters: true }, {
    get name() { throw new Error('getter') },
  }]) assert.deepEqual(await describeToolExamples(context(), tool), {})
})

test('nested traced loaders resolve to the host once and cycles fail closed', async () => {
  const original = { import: async () => sdk }
  const symbol = Symbol.for('cordis.original')
  const traced = { [symbol]: { [symbol]: original } }
  assert.ok((await describeToolExamples({ get: () => traced }, definition('job_output'))).input_examples.length)
  traced[symbol][symbol] = traced
  assert.deepEqual(await describeToolExamples({ get: () => traced }, definition('job_output')), {})
})

test('real host jobs and Timeline registrations keep their describe examples usable without executing them', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { default: Loader } = await runtime('@deepseek-ai/cordis-plugin-loader')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Loader, { baseUrl: pathToFileURL(resolve(runtimeRoot, 'cordis.yml')).href })
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('jobs', {
    attachController() {}, events: { subscribe() { return () => {} } },
    list() { assert.fail('describe must not run jobs') },
    read() { assert.fail('describe must not run jobs') },
  })
  await ctx.plugin(await runtime('@deepseek-ai/dsh-tool-jobs'), {})
  await ctx.plugin(await runtime('@deepseek-ai/dsh-timeline'), {})
  const { apply: gateway } = await import('../tool-gateway-entry-20261215-redteam4.mjs')
  const { markGatewayEligible } = await import('../gateway-policy.mjs?release=20261106-fixes')
  await gateway(ctx)
  for (const name of ['job_output', 'timeline_tree', 'timeline_tasks']) {
    const target = toolView(ctx.tools).visible.get(name)
    assert.ok(target, `the real host must register ${name}`)
    markGatewayEligible(target)
    const batch = await ctx.tools.execute({ calls: [{ id: `describe-real-${name}`, name: 'tool_gateway', arguments: JSON.stringify({ action: 'describe', name }) }], signal: new AbortController().signal })
    const result = batch.results[0].result
    assert.equal(result.isError, false)
    const payload = JSON.parse(result.content[0].text)
    assert.ok(payload.input_examples?.length > 0, `host schema drift disabled ${name} examples`)
    for (const input of payload.input_examples) assert.deepEqual(validateJsonSchemaValue(target.parameters, input, 'input_example'), [])
  }
})

test('real dsh-lean-batch registration produces a validated, REPL-safe describe example', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { default: Loader } = await runtime('@deepseek-ai/cordis-plugin-loader')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(Loader, { baseUrl: pathToFileURL(resolve(runtimeRoot, 'cordis.yml')).href })
  await mountAgentLoopTestDependencies(ctx)
  ctx.provide('ptcRuntime', { programFormat: 'repl', run() { assert.fail('describe must not run batch') } })
  // Two layouts: the live install keeps local plugins under ~/.dsh/local-plugins,
  // the published mirror vendors them under plugins/. Resolve whichever exists.
  const leanBatchUrl = ['../../../local-plugins/dsh-lean-batch/lib/index.js', '../../plugins/dsh-lean-batch/lib/index.js']
    .map(relative => new URL(relative, import.meta.url))
    .find(url => existsSync(fileURLToPath(url)))
  assert.ok(leanBatchUrl, 'dsh-lean-batch must be reachable from either layout')
  const leanBatch = await import(leanBatchUrl.href)
  await ctx.plugin(leanBatch, {})
  const { apply: gateway } = await import('../tool-gateway-entry-20261215-redteam4.mjs')
  const { markGatewayEligible } = await import('../gateway-policy.mjs?release=20261106-fixes')
  await gateway(ctx)
  const target = toolView(ctx.tools).visible.get('batch')
  assert.ok(target, 'dsh-lean-batch must register batch')
  markGatewayEligible(target)
  const settled = await ctx.tools.execute({
    calls: [{ id: 'describe-real-batch', name: 'tool_gateway', arguments: JSON.stringify({ action: 'describe', name: 'batch' }) }],
    signal: new AbortController().signal,
  })
  const result = settled.results[0].result
  assert.equal(result.isError, false)
  const payload = JSON.parse(result.content[0].text)
  assert.equal(payload.input_examples?.length, 1)
  assert.doesNotMatch(payload.input_examples[0].code, /\breturn\b/, 'example must stay valid in REPL mode')
  assert.deepEqual(validateJsonSchemaValue(target.parameters, payload.input_examples[0], 'input_example'), [])
})
