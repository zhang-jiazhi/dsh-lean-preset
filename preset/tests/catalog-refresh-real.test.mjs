import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply as bootstrap } from '../tool-bootstrap.mjs'
import { catalogFor } from '../catalog-cache.mjs?release=20261028-022-exposure'
import { isGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, toolView, composableTools, registryState, captureTools } from './runtime-helper.mjs'

const { Context } = await runtime('@deepseek-ai/cordis')
const definition = name => ({
  name, description: name, parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}),
})

async function fixture({ early = false } = {}) {
  const ctx = new Context()
  const bash = definition('bash')
  let removeBash
  let registerEarlyBash
  await mountAgentLoopTestDependencies(ctx, tools => {
    if (!early) return
    const register = tools.register.bind(tools)
    registerEarlyBash = () => register(bash)
    removeBash = registerEarlyBash()
  })
  if (!early) removeBash = ctx.tools.register(bash)
  ctx.tools.register(definition('tool_gateway'))
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create('catalog-refresh-agent')
  const hooks = new Map()
  let projections = 0
  const projector = composableTools(ctx.tools) ? registryState(ctx.tools) : ctx.tools
  const schemas = projector.schemas
  projector.schemas = function (...args) { projections += 1; return schemas.apply(this, args) }
  await bootstrap({
    get: ctx.get.bind(ctx), logger: { warn() {} },
    on(name, fn) { hooks.set(name, fn); return ctx.on(name, fn) },
  }, {
    bootstrapTools: ['bash', 'tool_gateway'], residentTools: ['bash', 'tool_gateway'],
    compactionTools: ['bash', 'tool_gateway'],
    subagentResidentTools: ['bash', 'tool_gateway'], subagentCompactionTools: ['bash', 'tool_gateway'],
  })
  const sync = (scope = agent, type = 'step/end') => hooks.get('session/event')(scope.session, { type })
  sync()
  return { ctx, agent, harness, sync, hooks, registerEarlyBash, removeBash, projections: () => projections }
}

test('unchanged step/turn phases reuse the schema snapshot', async () => {
  const f = await fixture()
  const initial = f.projections()
  for (const type of ['step/end', 'turn/start', 'turn/end', 'agent/inbox/spliced', 'compaction/end']) f.sync(f.agent, type)
  assert.equal(f.projections(), initial, 'phase-only synchronization must not deep-copy schemas')
})

test('a late global registration refreshes the catalog before the change microtask', async () => {
  const f = await fixture()
  const late = definition('late_global')
  f.ctx.tools.register(late)
  f.sync()
  assert.equal(catalogFor(f.agent.session.id).some(tool => tool.name === late.name), true)
  assert.equal(isGatewayEligible(late, f.agent), true)
  await new Promise(resolve => setImmediate(resolve))
  const settled = f.projections()
  f.sync()
  assert.equal(f.projections(), settled)
})

test('scoped registrations, replacement and restrictions update only effective catalogs', async () => {
  const f = await fixture()
  const other = await f.harness.create('catalog-refresh-other')
  const global = definition('shadowed')
  f.ctx.tools.register(global)
  const scoped = definition('shadowed')
  f.agent.ctx.tools.register(scoped)
  f.sync()
  f.sync(other)
  assert.equal(isGatewayEligible(scoped, f.agent), true)
  assert.equal(toolView(f.ctx.tools, other).registrations.get(global.name).definition, global)
  const late = definition('late_scoped')
  const remove = f.agent.ctx.tools.register(late)
  f.sync()
  f.sync(other)
  assert.equal(catalogFor(f.agent.session.id).some(tool => tool.name === late.name), true)
  assert.equal(catalogFor(other.session.id).some(tool => tool.name === late.name), false)
  remove()
  const blocked = definition('blocked_global')
  f.ctx.tools.register(blocked)
  f.agent.ctx.tools.restrict({ deny: [blocked.name] })
  f.sync()
  assert.equal(catalogFor(f.agent.session.id).some(tool => tool.name === late.name || tool.name === blocked.name), false)
})

test('a burst of tools/change is coalesced into one projection per Agent', async () => {
  const f = await fixture()
  await new Promise(resolve => setImmediate(resolve))
  const before = f.projections()
  for (let i = 0; i < 16; i += 1) f.ctx.tools.register(definition(`burst_${i}`))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.projections() - before, 1)
  assert.equal(catalogFor(f.agent.session.id).filter(tool => tool.name.startsWith('burst_')).length, 16)
})

test('tools/change reprojects an in-place definition edit with unchanged registrations', async () => {
  const f = await fixture()
  const mutable = definition('mutable_definition')
  f.ctx.tools.register(mutable)
  await new Promise(resolve => setImmediate(resolve))
  const registration = toolView(f.ctx.tools, f.agent).registrations.get(mutable.name)
  const before = f.projections()
  mutable.description = 'edited in place'
  mutable.parameters.properties.added = { type: 'string' }
  f.ctx.emit('tools/change')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(toolView(f.ctx.tools, f.agent).registrations.get(mutable.name), registration)
  assert.equal(f.projections() - before, 1)
  const schema = catalogFor(f.agent.session.id).find(tool => tool.name === mutable.name)
  assert.equal(schema.description, mutable.description)
  assert.deepEqual(schema.parameters.properties.added, { type: 'string' })
})

const { ToolsService } = await runtime('@deepseek-ai/dsh-tools')
if (typeof ToolsService.prototype.setRoot === 'function') {
  test('alpha.3 old steps keep early registrations across unrelated scoped changes, not replacement', async t => {
    const f = await fixture({ early: true })
    t.after(() => f.ctx.fiber.dispose())
    const tools = f.ctx.tools
    const original = (await captureTools(tools, f.agent)).toolStep
    const registration = toolView(tools, f.agent).registrations.get('bash')
    const dispatch = async step => (await tools.execute({
      agent: f.agent, toolStep: step,
      calls: [{ id: 'early-native-registration', name: 'bash', arguments: '{}' }],
      signal: new AbortController().signal,
    })).results[0].result

    const other = await f.harness.create('unrelated-catalog-agent')
    const remove = other.ctx.tools.register(definition('unrelated_scoped_tool'))
    assert.equal((await dispatch(original)).isError, false, 'the originally declared entry is still registered')
    remove()
    assert.equal(toolView(tools, f.agent).registrations.get('bash'), registration)
    assert.equal((await dispatch(original)).isError, false)

    f.removeBash()
    assert.equal((await dispatch(original)).error?.info?.code, 'UNKNOWN_TOOL')
    // Simulate a registrar that retained the original host method before LEAN.
    f.registerEarlyBash()
    assert.equal((await dispatch(original)).error?.info?.code, 'UNKNOWN_TOOL', 'same-object re-registration does not revive old admission')
    assert.equal((await dispatch((await captureTools(tools, f.agent)).toolStep)).isError, false)
  })

  test('alpha.3 updates a changed native declaration without invalidating unrelated registrations', async t => {
    const f = await fixture()
    t.after(() => f.ctx.fiber.dispose())
    const mutable = toolView(f.ctx.tools, f.agent).registrations.get('bash').definition
    // structuredClone turns a JSON record with a null prototype into a plain one.
    mutable.parameters = Object.assign(Object.create(null), mutable.parameters)
    const first = (await captureTools(f.ctx.tools, f.agent)).toolStep
    const entry = step => step.declarations.find(tool => tool.name === 'bash')
    const original = entry(first)
    assert.match(original.description, /job_output/)

    f.ctx.tools.register(definition('unrelated_definition'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(entry((await captureTools(f.ctx.tools, f.agent)).toolStep), original)

    mutable.description = 'updated bash description'
    mutable.parameters.properties.added = { type: 'string' }
    f.ctx.emit('tools/change')
    await new Promise(resolve => setImmediate(resolve))
    const refreshed = (await captureTools(f.ctx.tools, f.agent)).toolStep
    assert.notEqual(entry(refreshed), original)
    assert.match(entry(refreshed).description, /^updated bash description\b.*\n\n.*job_output/)
    assert.deepEqual(entry(refreshed).parameters.properties.added, { type: 'string' })
    assert.equal(original.parameters.properties.added, undefined, 'the earlier step must not see the new schema')

    const dispatch = toolStep => f.ctx.tools.execute({
      agent: f.agent, toolStep,
      calls: [{ id: 'native-schema-refresh', name: 'bash', arguments: '{}' }],
      signal: new AbortController().signal,
    })
    assert.equal((await dispatch(first)).results[0].result.isError, true)
    assert.equal((await dispatch(refreshed)).results[0].result.isError, false)
  })

  test('alpha.3 refreshes the catalog with a single scoped enumeration', async t => {
    const f = await fixture()
    t.after(() => f.ctx.fiber.dispose())
    await new Promise(resolve => setImmediate(resolve))
    const native = registryState(f.ctx.tools).roots.get(f.agent)
    const getAll = native.getAll
    let scans = 0
    native.getAll = function (scope) {
      if (scope === f.agent) scans += 1
      return getAll.call(this, scope)
    }
    const before = f.projections()
    f.ctx.emit('tools/change')
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.projections() - before, 1)
    assert.equal(scans, 1)
  })
}
