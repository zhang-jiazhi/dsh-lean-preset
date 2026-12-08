import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { runtime, runtimeRoot, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, captureTools } from './runtime-helper.mjs'
import { loadEntryYaml } from './entry-schema.mjs'

const { ToolsService } = await runtime('@deepseek-ai/dsh-tools')
test('real Loader mounts alpha.3-compatible LEAN entries from the selected runtime tree', async t => {
    const { Context } = await runtime('@deepseek-ai/cordis')
    const { default: Loader } = await runtime('@deepseek-ai/cordis-plugin-loader')
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await ctx.plugin(Loader, { baseUrl: pathToFileURL(resolve(runtimeRoot, 'cordis.yml')).href })
    const traced = ctx.get('loader')
    const loader = traced[Symbol.for('cordis.original')] ?? traced
    assert.ok(loader.internal, 'this check requires the read-only internal loader path')
    assert.equal((await loader.import('@deepseek-ai/dsh-tools')).ToolsService, ToolsService)
    if (typeof ToolsService.prototype.setRoot === 'function') {
      const expected = await runtime('@deepseek-ai/dsh-tools/pipeline')
      assert.equal((await loader.import('@deepseek-ai/dsh-tools/pipeline')).ToolExecutionPipeline, expected.ToolExecutionPipeline)
    }
    await mountAgentLoopTestDependencies(ctx)
    const patch = await loadEntryYaml()
    const preset = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-lean')
    const prefix = '@local/dsh-agent-preset-lean/'
    const loadConfigured = id => {
      const name = preset.config.plugins.find(row => row.id === id)?.name
      assert.ok(name?.startsWith(prefix), `missing local entry for ${id}`)
      return loader.import(fileURLToPath(new URL(`../${name.slice(prefix.length)}`, import.meta.url)))
    }
    const bootstrap = await loadConfigured('tool-bootstrap')
    const gateway = await loadConfigured('tool-gateway')
    const pluginCtx = ctx.extend({ baseUrl: new URL('../lean.patch.yml', import.meta.url).href })
    await pluginCtx.plugin(bootstrap, { bootstrapTools: ['tool_gateway'], residentTools: ['tool_gateway'] })
    await pluginCtx.plugin(gateway)
    ctx.tools.register({
      name: 'loader_hidden', description: 'real loader probe', parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => 'real loader result',
    })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create('real-alpha3-loader')
    assert.deepEqual([...(await captureTools(ctx.tools, agent)).view(agent).keys()], ['tool_gateway'])
    const call = () => ctx.tools.execute({
      calls: [{ id: 'loader-probe', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'loader_hidden', input: {} }) }],
      agent, signal: new AbortController().signal,
    })
    const first = await call()
    assert.equal(first.results[0].result.isError, false)
    assert.equal(first.results[0].result.content[0].text, 'real loader result')
    agent.ctx.tools.guard(exec => exec.name === 'loader_hidden' ? 'loader guard probe' : undefined)
    const second = await call()
    assert.equal(second.results[0].result.isError, true)
    assert.match(second.results[0].result.content[0].text, /loader guard probe/)
})
