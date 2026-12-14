import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply as bootstrap } from '../tool-bootstrap.mjs'
import { catalogFor } from '../catalog-cache.mjs?release=20261028-022-exposure'
import { isGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { runtime, mountAgentLoopTestDependencies, captureTools, executableTool } from './runtime-helper.mjs'

// All production primitives resolve through the active Session module tree.
// No profile/plugin registration or model provider is involved.
const { Context } = await runtime('@deepseek-ai/cordis')
const { createScope, scopeTarget, bindScopeParent } = await runtime('@deepseek-ai/dsh-scope')
const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')
const definition = name => ({
  name, description: name, parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}),
})
const settle = () => new Promise(resolve => setImmediate(resolve))
let sequence = 0

async function fixture(t, bashDefinition) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  for (const name of ['bash', 'tool_gateway', 'read', 'edit', 'hidden']) ctx.tools.register(name === 'bash' && bashDefinition ? bashDefinition : definition(name))
  t.after(() => ctx.fiber.dispose())
  let agentOwner
  await ctx.plugin({
    name: `scope-agent-owner-${++sequence}`, inject: ['agents', 'tools'],
    apply(owner) { agentOwner = owner },
  })
  const composition = async (resident = ['bash', 'tool_gateway'], implementation = bootstrap) => {
    const key = {}
    const scope = createScope(ctx, key)
    await scope.ctx.plugin({ name: `scope-bootstrap-${++sequence}`, apply: implementation }, {
      bootstrapTools: ['bash', 'tool_gateway'], residentTools: resident,
      compactionTools: resident, subagentResidentTools: ['bash', 'tool_gateway'],
      subagentCompactionTools: ['bash', 'tool_gateway'],
    })
    return { key, scope }
  }
  const create = async (composition, preset = 'lean', { promoted = false, source = 'startup', parent } = {}) => {
    const id = `bootstrap-scope-${++sequence}`
    let session = Session.create(id, [], {
      version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: false,
      agentPreset: preset, ...(parent ? { parentSession: parent.id, delegationDepth: 1 } : {}),
    })
    if (promoted) session.append('assistant/message', {
      turn: 1, step: 1, stream: [],
      message: {
        id: `${id}-ready`, role: 'assistant', source: { kind: 'model', provider: 'fixture', model: 'fixture' },
        content: [{ type: 'text', text: 'ready' }],
      },
    }, { surfaceOp: 'append' })
    if (source === 'resume') session = Session.fromRestore(id, structuredClone(session.snapshotEvents()), structuredClone(session.header), session.inheritedEventCount, 'detached')
    const agent = { id, session }
    const scope = createScope(agentOwner, agent)
    agent.ctx = scope.ctx
    const binding = composition ? bindScopeParent(agent, parent ?? composition.key) : undefined
    if (source === 'startup') await agent.ctx.agents.register(agent)
    else {
      const detach = ctx.agents.enter(agent)
      agent.ctx.effect(() => detach)
      await ctx.agents.announce(agent, source)
    }
    return { agent, binding }
  }
  const sync = agent => {
    const event = agent.session.append('step/end', { turn: 1, step: 1 })
    ctx.emit(scopeTarget(agent.session, agent), 'session/event', agent.session, event)
  }
  const visible = async agent => {
    const resolved = await captureTools(ctx.tools, agent)
    try { return [...resolved.view(agent).keys()].sort() } finally { resolved.dispose() }
  }
  return { ctx, composition, create, sync, visible }
}

test('native scoped bash preserves existing metadata and exposes process exit to the ledger', async t => {
  const bash = definition('bash')
  bash.output.presentationMeta = () => ({ cwd: '/test' })
  bash.execute = async () => ({ kind: 'foreground', exitCode: 7, timedOut: false })
  const f = await fixture(t, bash)
  const { agent } = await f.create(await f.composition())
  const batch = await agent.ctx.tools.execute({ agent, signal: new AbortController().signal, calls: [{ id: 'native-exit', name: 'bash', arguments: '{}' }] })
  const result = batch.results[0].result
  assert.equal(result.isError, false)
  assert.equal(result.meta.cwd, '/test')
  assert.deepEqual(result.meta.leanBash, { kind: 'foreground', exitCode: 7, timedOut: false })
})

test('scoped patch metadata includes only committed effects, even for a stopped move', async t => {
  const f = await fixture(t), patch = definition('apply_patch')
  patch.output.presentationMeta = () => ({ stopped: true, diffs: [] })
  patch.execute = async () => ({ phase: 'commit', operations: [
    { kind: 'add', status: 'completed', changes: [{ path: 'new.ts', after: 'private text' }] },
    { kind: 'move', status: 'failed', path: 'old.ts', destination: 'dest.ts', changes: [{ path: 'dest.ts' }] },
    { kind: 'update', status: 'skipped', path: 'later.ts' },
  ] })
  f.ctx.tools.register(patch)
  const { agent } = await f.create(await f.composition(['bash','tool_gateway','apply_patch']), 'lean', { promoted: true })
  f.sync(agent)
  const batch = await agent.ctx.tools.execute({ agent, signal: new AbortController().signal, calls: [{ id: 'patch', name: 'apply_patch', arguments: '{}' }] })
  assert.deepEqual(batch.results[0].result.meta, { stopped: true, diffs: [], leanPatch: { paths: ['new.ts','dest.ts'] } })
})

test('global tools/change leaves standard Agents outside the standing composition untouched', async t => {
  const f = await fixture(t)
  const lean = await f.composition()
  const { agent } = await f.create(lean)
  const { agent: standard } = await f.create(undefined, 'standard')
  f.sync(agent)
  assert.deepEqual(await f.visible(standard), ['bash', 'edit', 'hidden', 'read', 'tool_gateway'])
  const late = definition('late_global')
  f.ctx.tools.register(late)
  await settle()
  assert.deepEqual(await f.visible(agent), ['bash', 'tool_gateway'])
  assert.deepEqual(await f.visible(standard), ['bash', 'edit', 'hidden', 'late_global', 'read', 'tool_gateway'])
  assert.equal(isGatewayEligible(late, agent), true)
  assert.equal(isGatewayEligible(late, standard), false)
  assert.equal(catalogFor(standard.id), undefined)
  assert.equal(executableTool(standard.ctx.tools, 'hidden', standard)?.name, 'hidden')
})

test('different standing compositions retain their own config on global and scoped changes', async t => {
  const f = await fixture(t)
  const left = await f.composition(['bash', 'tool_gateway', 'read'])
  const right = await f.composition(['bash', 'tool_gateway', 'edit'])
  const { agent: a } = await f.create(left, 'lean-custom', { promoted: true })
  const { agent: b } = await f.create(right, 'lean-custom', { promoted: true })
  f.sync(a)
  f.sync(b)
  f.ctx.tools.register(definition('change_global'))
  const late = definition('change_scoped')
  a.ctx.tools.register(late)
  await settle()
  assert.deepEqual(await f.visible(a), ['bash', 'read', 'tool_gateway'])
  assert.deepEqual(await f.visible(b), ['bash', 'edit', 'tool_gateway'])
  assert.equal(isGatewayEligible(late, a), true)
  assert.equal(catalogFor(a.id).some(tool => tool.name === late.name), true)
  assert.equal(catalogFor(b.id).some(tool => tool.name === late.name), false)
})

test('new, resumed and inherited child Agents are narrowed before their first session event', async t => {
  const f = await fixture(t)
  const lean = await f.composition(['bash', 'tool_gateway', 'read'])
  const { agent: parent } = await f.create(lean, 'lean-custom')
  assert.deepEqual(await f.visible(parent), ['bash', 'tool_gateway'])
  const { agent: resumed } = await f.create(lean, 'lean-custom', { promoted: true, source: 'resume' })
  assert.deepEqual(await f.visible(resumed), ['bash', 'read', 'tool_gateway'])
  const { agent: child } = await f.create(lean, 'lean-custom', { promoted: true, parent })
  assert.deepEqual(await f.visible(child), ['bash', 'tool_gateway'])
  const late = definition('child_late')
  child.ctx.tools.register(late)
  await settle()
  assert.equal(isGatewayEligible(late, child), true)
  assert.equal(catalogFor(parent.id).some(tool => tool.name === late.name), false)
})

test('a hot generation keeps old scopes isolated and a rebind retires old admission', async t => {
  const f = await fixture(t)
  const old = await f.composition(['bash', 'tool_gateway', 'read'])
  const { agent: retained } = await f.create(old, 'lean-custom', { promoted: true })
  const { agent: moved, binding } = await f.create(old, 'lean-custom', { promoted: true })
  f.sync(retained)
  f.sync(moved)
  const nextModule = await import('../tool-bootstrap.mjs?release=scope-real-next')
  const next = await f.composition(['bash', 'tool_gateway', 'edit'], nextModule.apply)
  binding.rebind(next.key)
  f.sync(moved)
  const { agent: fresh } = await f.create(next, 'lean-custom', { promoted: true })
  f.sync(fresh)
  f.ctx.tools.register(definition('after_hot_change'))
  await settle()
  assert.deepEqual(await f.visible(retained), ['bash', 'read', 'tool_gateway'])
  assert.deepEqual(await f.visible(moved), ['bash', 'edit', 'tool_gateway'])
  assert.deepEqual(await f.visible(fresh), ['bash', 'edit', 'tool_gateway'])
  binding.rebind({})
  // The header still says lean-custom, but actual composition admission ended.
  assert.deepEqual(await f.visible(moved), ['after_hot_change', 'bash', 'edit', 'hidden', 'read', 'tool_gateway'])
  assert.equal(executableTool(moved.ctx.tools, 'hidden', moved)?.name, 'hidden')
})

test('blank desktop preset switches select the new root before the first ToolStep', async t => {
  const f = await fixture(t)
  const lean = await f.composition()
  const ptc = { key: {} }
  // Only capture declarations; never launch a worker or call a model.
  f.ctx.provide('ptcRuntime', {})
  const ptcScope = createScope(f.ctx, ptc.key)
  const ptcRegistry = await runtime('@deepseek-ai/dsh-tool-registry-ptc')
  await ptcScope.ctx.plugin(ptcRegistry, ptcRegistry.Config({}))
  const switchPreset = ({ agent, binding }, target, id) => {
    // Host recompose first publishes tools/change, then the durable selection.
    binding.rebind(target.key)
    f.ctx.emit('tools/change')
    agent.session.append('agent-preset/selected', { agentPreset: id })
    f.ctx.emit('agent-preset/selected', agent.id, id)
  }

  const reused = await f.create(lean, 'lean')
  const freshPtc = await f.create(ptc, 'ptc')
  assert.deepEqual(await f.visible(reused.agent), ['bash', 'tool_gateway'])
  assert.deepEqual(await f.visible(freshPtc.agent), ['run_code'])
  switchPreset(reused, ptc, 'ptc')
  assert.deepEqual(await f.visible(reused.agent), ['run_code'])
  assert.equal(executableTool(reused.agent.ctx.tools, 'bash', reused.agent), undefined)

  switchPreset(freshPtc, lean, 'lean')
  assert.equal(freshPtc.agent.session.header.agentPreset, 'ptc', 'creation-time header is not the active scope')
  assert.deepEqual(await f.visible(freshPtc.agent), ['bash', 'tool_gateway'])
  switchPreset(reused, lean, 'lean')
  assert.deepEqual(await f.visible(reused.agent), ['bash', 'tool_gateway'])
  switchPreset(reused, ptc, 'ptc')
  assert.deepEqual(await f.visible(reused.agent), ['run_code'])
})
