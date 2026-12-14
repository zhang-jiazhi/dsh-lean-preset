import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply as gateway } from '../tool-gateway.mjs'
import { apply as normalize } from '../tool-call-normalizer.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { composableTools, prepareToolRegistry, registryState } from '../tool-registry-compat.mjs'
import { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, toolView } from './runtime-helper.mjs'

test('an incomplete tools API and a missing alpha.3 loader fail explicitly', async () => {
  assert.throws(() => composableTools({ get() {}, getAll() {} }), /unsupported tools API/)
  const tools = { get() {}, getAll() { return [] }, setRoot() {} }
  await assert.rejects(prepareToolRegistry({ tools, get() {} }), /requires the host loader.import API/)
})

const { ToolsService } = await runtime('@deepseek-ai/dsh-tools')
if (typeof ToolsService.prototype.setRoot === 'function') {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { NativeToolRegistry } = await runtime('@deepseek-ai/dsh-tools/pipeline')

  test('alpha.3 preparation retries after a transient loader failure', async () => {
    const owner = Object.create(ToolsService.prototype)
    owner.get = () => undefined
    owner.getAll = () => []
    owner.setRoot = () => {}
    const modules = new Map(await Promise.all(
      ['dsh-tools/pipeline', 'dsh-scope', 'dsh-tools', 'cordis'].map(async name => [
        '@deepseek-ai/' + name, await runtime('@deepseek-ai/' + name),
      ]),
    ))
    let fail = true
    let imports = 0
    const ctx = {
      get(name) {
        return name === 'loader' ? {
          async import(id) {
            imports += 1
            if (fail && id.endsWith('/pipeline')) throw new Error('transient loader failure')
            return modules.get(id)
          },
        } : undefined
      },
    }
    await assert.rejects(prepareToolRegistry(ctx, owner), /transient loader failure/)
    fail = false
    await prepareToolRegistry(ctx, owner)
    assert.equal(registryState(owner).initialized, true)
    assert.ok(imports >= 8, 'retry must re-run all loader imports')
  })

  const definition = execute => ({
    name: 'hidden_probe', description: 'included registration probe',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute,
  })

  async function fixture(t) {
    const ctx = new Context()
    await mountAgentLoopTestDependencies(ctx)
    t.after(() => ctx.fiber.dispose())
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create('composable-registry-agent')
    await gateway(ctx)
    const tool = toolView(ctx.tools, agent).visible.get('tool_gateway')
    const execute = args => tool.execute(args, { agent, signal: new AbortController().signal })
    const call = (name, input = {}) => execute({ action: 'call', name, input })
    return { ctx, agent, call, execute }
  }

  test('alpha.3 batch checks live admissions by name without enumerating per dispatch', async t => {
    const f = await fixture(t)
    const registry = new NativeToolRegistry()
    const getAll = registry.getAll
    let scans = 0
    registry.getAll = function (scope) {
      if (scope === f.agent) scans += 1
      return getAll.call(this, scope)
    }
    let runs = 0
    const tool = definition(async () => `result ${++runs}`)
    registry.register(tool)
    f.agent.ctx.tools.include(registry)
    markGatewayEligible(tool, undefined, f.agent)
    const calls = Array.from({ length: 8 }, () => ({ name: tool.name }))
    const result = await f.execute({ action: 'call', calls })
    assert.equal(runs, calls.length)
    assert.match(result.text, /result 8/)
    assert.equal(scans, 1, 'only admission creation should enumerate the scoped registry')
  })

  for (const replacement of ['entry', 'inclusion']) {
    test(`alpha.3 replacing an included ${replacement} rejects the old gateway admission`, async t => {
      const f = await fixture(t)
      let executed = 0
      const tool = definition(async () => { executed += 1; return 'executed' })
      const registry = new NativeToolRegistry()
      let removeEntry = registry.register(tool)
      let removeInclusion = f.agent.ctx.tools.include(registry)
      markGatewayEligible(tool, undefined, f.agent)
      let replaced = false
      f.ctx.on('tools/pre-execute', async (exec, next) => {
        if (exec.name === tool.name && !replaced) {
          replaced = true
          if (replacement === 'entry') { removeEntry(); removeEntry = registry.register(tool) }
          else { removeInclusion(); removeInclusion = f.agent.ctx.tools.include(registry) }
        }
        return next()
      })
      await assert.rejects(f.call(tool.name), /unknown tool/i)
      assert.equal(executed, 0)
      assert.equal((await f.call(tool.name)).text, 'executed')
      assert.equal(executed, 1)
    })
  }

  test('alpha.3 registration identities stay isolated between Cordis runtimes', async t => {
    const left = await fixture(t)
    const right = await fixture(t)
    const tool = definition(async () => 'executed')
    left.ctx.tools.register(tool)
    const registration = toolView(left.ctx.tools, left.agent).registrations.get(tool.name)
    let remove = right.ctx.tools.register(tool)
    assert.equal(toolView(left.ctx.tools, left.agent).registrations.get(tool.name), registration)
    markGatewayEligible(tool, undefined, left.agent)
    left.ctx.on('tools/pre-execute', async (exec, next) => {
      if (exec.name === tool.name) { remove(); remove = right.ctx.tools.register(tool) }
      return next()
    })
    assert.equal((await left.call(tool.name)).text, 'executed')
  })

  test('alpha.3 gateway normalizes apply_patch escalation before real pre-execute policy', async t => {
    const f = await fixture(t)
    normalize(f.ctx)
    const tool = {
      ...definition(async args => JSON.stringify(args)), name: 'apply_patch',
      parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
    }
    f.ctx.tools.register(tool)
    markGatewayEligible(tool, undefined, f.agent)
    const seen = []
    f.ctx.on('tools/pre-execute', async (exec, next) => { seen.push(exec.arguments); return next() })
    const input = '*** Begin Patch\n*** End Patch'
    const result = await f.call('apply_patch', { input, sandbox_permissions: 'workspace-write', justification: '' })
    assert.deepEqual(JSON.parse(result.text), { input })
    assert.deepEqual(seen, [{ input }])
  })

  test('alpha.3 gateway reaches a PTC entry and its nested calls still run guards', async t => {
    const f = await fixture(t)
    f.ctx.provide('workingDirectory', { async ensure() { return '/virtual' } })
    const { PtcToolRegistry } = await runtime('@deepseek-ai/dsh-tool-registry-ptc')
    let executed = 0
    const seen = []
    const registry = new PtcToolRegistry(f.ctx, {
      name: 'hidden_program',
      runtime: {
        language: 'typescript', programFormat: 'function-body', executionInstructions: '',
        resolve(request) { return { ...request, cwd: '/virtual', timeoutMs: 60_000 } },
        async release() {},
        async run(spec) {
          try {
            const value = await spec.bindings[0].functions.hidden_probe({})
            return { output: [{ type: 'text', text: value }] }
          } catch (error) { return { output: [], error: { kind: 'exception', message: error.message } } }
        },
      },
    })
    registry.register(definition(async () => { executed += 1; return 'nested result' }))
    f.ctx.tools.include(registry)
    markGatewayEligible(registry.get('hidden_program'), undefined, f.agent)
    f.ctx.on('tools/pre-execute', async (exec, next) => { seen.push(exec.name); return next() })
    const args = { code: 'inspect(await tools.hidden_probe({}))', description: 'Exercise an in-memory PTC binding' }
    assert.match((await f.call('hidden_program', args)).text, /nested result/)
    assert.equal(executed, 1)
    assert.deepEqual(seen, ['hidden_program', 'hidden_probe'])
    f.agent.ctx.tools.guard(exec => exec.name === 'hidden_probe' ? 'nested call denied by guard' : undefined)
    await assert.rejects(f.call('hidden_program', args), /nested call denied by guard/)
    assert.equal(executed, 1, 'the guarded nested body must not execute')
  })
}
