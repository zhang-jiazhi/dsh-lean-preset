import assert from 'node:assert/strict'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { runtime, mountToolsTestDependencies, toolView } from './runtime-helper.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { apply as normalize } from '../tool-call-normalizer.mjs'

const { Context } = await runtime('@deepseek-ai/cordis')

test('gateway calls a hidden tool through the real native executor and policy pipeline', async () => {
  const ctx = new Context()
  await mountToolsTestDependencies(ctx)
  const tools = ctx.get('tools')
  tools.register({
    name: 'hidden_read',
    description: 'Read a hidden resource.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute: async () => ({ text: 'hidden result' }),
  })
  tools.register({
    name: 'hidden_image',
    description: 'Return a hidden image.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: () => [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', width: 1, height: 1 } }],
    },
    execute: async () => ({ text: 'image' }),
  })
  markGatewayEligible(toolView(tools).visible.get('hidden_read'))
  markGatewayEligible(toolView(tools).visible.get('hidden_image'))
  const { apply } = await import(pathToFileURL(new URL('../tool-gateway.mjs', import.meta.url).pathname).href)
  await apply({ tools })
  const gateway = toolView(tools).visible.get('tool_gateway')
  assert.ok(gateway)
  const result = await gateway.execute(
    { action: 'call', name: 'hidden_read', input: {} },
    { agent: undefined, signal: new AbortController().signal },
  )
  assert.equal(result.text, 'hidden result')
})


test('gateway reports hidden failures as tool errors through the native executor', async () => {
  const ctx = new Context()
  await mountToolsTestDependencies(ctx)
  const tools = ctx.get('tools')
  tools.register({
    name: 'hidden_failure',
    description: 'Fail with a useful error.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: {}, additionalProperties: false },
      render: () => [{ type: 'text', text: 'unreachable' }],
    },
    execute: async () => { throw new Error('required parameter missing') },
  })
  markGatewayEligible(toolView(tools).visible.get('hidden_failure'))
  const { apply } = await import(pathToFileURL(new URL('../tool-gateway.mjs', import.meta.url).pathname).href)
  await apply({ tools })
  const settled = await tools.execute({
    calls: [{ id: 'gateway-failure', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'hidden_failure', input: {} }) }],
    signal: new AbortController().signal,
  })
  const result = settled.results[0].result
  assert.equal(result.isError, true)
  assert.match(result.content[0].text, /required parameter missing/)
})

test('native gateway error paths preserve recovery hints without replaying a tool', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolsTestDependencies(ctx)
  const tools = ctx.get('tools')
  const { HarnessError } = await runtime('@deepseek-ai/dsh-llm')
  const { apply } = await import('../tool-gateway.mjs')
  normalize(ctx)
  await apply({ tools })
  let reads = 0
  for (const [name, execute] of [
    ['read', async () => { reads++; throw new HarnessError('cannot read "fixture": not found', 'FS_NOT_FOUND') }],
    ['probe_ok', async () => 'kept'],
  ]) {
    tools.register({
      name, description: 'fixture', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute,
    })
    markGatewayEligible(toolView(tools).visible.get(name))
  }
  const run = async (name, args) => (await tools.execute({
    calls: [{ id: 'hint-test', name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  })).results[0].result
  const hint = /Hint: use `glob` to locate the file before reading again/
  const direct = await run('read', {})
  assert.equal(direct.error?.info?.code, 'FS_NOT_FOUND')
  assert.match(direct.content.at(-1).text, hint)

  const single = await run('tool_gateway', { action: 'call', name: 'read' })
  assert.equal(single.isError, true)
  assert.match(single.content[0].text, /cannot read "fixture": not found/)
  assert.equal(single.content[0].text.match(/cannot read "fixture": not found/g)?.length, 1)
  assert.match(single.content[0].text, hint)

  const partial = await run('tool_gateway', { action: 'call', calls: [{ name: 'read' }, { name: 'probe_ok' }] })
  assert.equal(partial.isError, false)
  assert.match(partial.content.find(block => block.text?.startsWith('## read')).text, hint)
  assert.deepEqual(partial.meta.gatewayCalls.map(item => item.status), ['error', 'ok'])
  assert.ok(partial.content.some(block => block.text === 'kept'))

  const allFailed = await run('tool_gateway', { action: 'call', calls: [{ name: 'read' }] })
  assert.equal(allFailed.isError, true)
  assert.match(allFailed.content[0].text, hint)
  assert.equal(reads, 4, 'every failed tool body ran once; the gateway did not replay it')
})

test('gateway preserves image content through the real executor', async () => {
  const ctx = new Context()
  await mountToolsTestDependencies(ctx)
  const tools = ctx.get('tools')
  tools.register({
    name: 'hidden_image',
    description: 'Return a hidden image.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: () => [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', width: 1, height: 1 } }],
    },
    execute: async () => ({ text: 'image' }),
  })
  markGatewayEligible(toolView(tools).visible.get('hidden_image'))
  const { apply } = await import(pathToFileURL(new URL('../tool-gateway.mjs', import.meta.url).pathname).href)
  await apply({ tools })
  const gateway = toolView(tools).visible.get('tool_gateway')
  const result = await gateway.execute({ action: 'call', name: 'hidden_image', input: {} }, { agent: undefined, signal: new AbortController().signal })
  assert.deepEqual(result.content, [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', width: 1, height: 1 } }])
})

test('gateway compacts each browser snapshot without changing sibling text or image content', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolsTestDependencies(ctx)
  normalize(ctx, { compactBrowserSnapshots: true })
  const name = 'mcp__playwright-persist__browser_snapshot'
  const rows = Array.from({ length: 45 }, (_, i) => `  - generic [ref=e${i}a]:\n    - link "Link ${i}" [ref=e${i}l] [cursor=pointer]:\n      - /url: /users/${i}`)
  const raw = ['### Page state', '```yaml', '- document [ref=e0]:', ...rows, '```'].join('\n')
  const image = { type: 'image', attachment: { attachmentId: 'img-snapshot', mediaType: 'image/png', width: 1, height: 1 } }
  for (const tool of [name, 'hidden_plain']) {
    ctx.tools.register({
      name: tool, description: 'Snapshot probe', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }, image] },
      execute: async () => raw,
    })
    markGatewayEligible(toolView(ctx.tools).visible.get(tool))
  }
  const { apply } = await import('../tool-gateway.mjs')
  await apply({ tools: ctx.tools })
  for (const parallel of [false, true]) {
    const args = { action: 'call', parallel, calls: [{ name }, { name: 'hidden_plain' }] }
    const logged = await ctx.tools.execute({ calls: [{ id: 'snapshot-' + parallel, name: 'tool_gateway', arguments: JSON.stringify(args) }], signal: new AbortController().signal })
    const result = logged.results[0].result
    assert.equal(result.isError, false, result.error?.message)
    const blocks = result.content.filter(b => b.type === 'text' && b.text.includes('### Page state'))
    assert.equal(blocks.length, 2)
    assert.match(blocks[0].text, /href=\/users\/44/)
    assert.doesNotMatch(blocks[0].text, /cursor=pointer/)
    assert.equal(blocks[1].text, raw)
    assert.deepEqual(result.content.filter(b => b.type === 'image'), [image, image])
  }
})

test('a batch keeps image content and reports partial failure', async () => {
  const ctx = new Context()
  await mountToolsTestDependencies(ctx)
  const tools = ctx.get('tools')
  tools.register({
    name: 'hidden_image',
    description: 'Return an image.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      render: () => [{ type: 'image', attachment: { attachmentId: 'img-batch', mediaType: 'image/png', width: 1, height: 1 } }],
    },
    execute: async () => ({ text: 'image' }),
  })
  tools.register({
    name: 'hidden_failure',
    description: 'Fail.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: { schema: { type: 'object', properties: {}, additionalProperties: false }, render: () => [] },
    execute: async () => { throw new Error('required parameter missing') },
  })
  markGatewayEligible(toolView(tools).visible.get('hidden_image'))
  markGatewayEligible(toolView(tools).visible.get('hidden_failure'))
  const { apply } = await import(pathToFileURL(new URL('../tool-gateway.mjs', import.meta.url).pathname).href)
  await apply({ tools })
  const gateway = toolView(tools).visible.get('tool_gateway')
  const result = await gateway.execute({
    action: 'call',
    calls: [{ name: 'hidden_image', input: {} }, { name: 'hidden_failure', input: {} }],
  }, { agent: undefined, signal: new AbortController().signal })
  assert.equal(result.content.some(block => block.type === 'image'), true, 'the image block survives the batch')
  assert.match(result.content[0].text, /BATCH PARTIAL FAILURE: 1\/2 calls failed/)
  const failure = result.content.find(block => block.type === 'text' && block.text.startsWith('## hidden_failure'))
  assert.match(failure.text, /ERROR: required parameter missing/)
  assert.match(result.text, /## hidden_image/)
  assert.deepEqual(result.statuses.map(item => item.status), ['ok', 'error'])
  const logged = await tools.execute({
    calls: [{ id: 'partial-batch', name: 'tool_gateway', arguments: JSON.stringify({
      action: 'call', calls: [{ name: 'hidden_image' }, { name: 'hidden_failure' }],
    }) }],
    signal: new AbortController().signal,
  })
  assert.deepEqual(logged.results[0].result.meta.gatewayCalls.map(item => item.status), ['ok', 'error'])

  await assert.rejects(
    gateway.execute({
      action: 'call',
      calls: [{ name: 'hidden_failure', input: {} }, { name: 'hidden_failure', input: {} }],
    }, { agent: undefined, signal: new AbortController().signal }),
    /batch failed: all 2 call\(s\) failed/,
  )
})
