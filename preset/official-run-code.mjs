import { markLeanProgramEntry, prepareToolRegistry, registryState } from './tool-registry-compat.mjs'
import { renderLeanProgramSdk } from './official-run-code-sdk.mjs'

export const name = 'lean-official-run-code'
export const inject = ['loader', 'tools', 'ptcRuntime', 'systemPrompt']

const PROGRAM_ENTRIES = new Set(['run_code', 'batch', 'cua_run_code'])

export async function apply(ctx, config) {
  const names = config?.bindingTools
  if (!Array.isArray(names) || names.length === 0 || names.some(n => typeof n !== 'string' || !n.trim() || PROGRAM_ENTRIES.has(n))) {
    throw new Error('LEAN run_code requires bindingTools with non-program tool names')
  }
  const allowed = new Set(names)
  const tools = ctx.tools
  await prepareToolRegistry(ctx, tools)
  const scopes = registryState(tools)
  const preset = scopes.scopeOf(ctx)
  if (preset === undefined) throw new Error('LEAN run_code must be included in a preset scope')
  const [{ PtcToolRegistry, renderToolsSdk }, { projectToolSchema }] = await Promise.all([
    ctx.loader.import('@deepseek-ai/dsh-tool-registry-ptc'), ctx.loader.import('@deepseek-ai/dsh-tools'),
  ])
  const registry = new PtcToolRegistry(ctx, { name: 'run_code', host: 'bound' })
  const belongsToPreset = agent => agent?.session !== undefined && scopes.scopeChainOf(agent).includes(preset)

  // 绑定当前 Agent 的 LEAN 投影，不读取未过滤的全局注册表。
  // 官方 ToolStep 固定这些声明，实际调度仍用官方管线和本作用域的守卫。
  // 解包 dsh-tool-exec-host ParameterStyle 的外层 host 包装：PTC 内部子调用始终继承
  // `exec.parent.host`（resolveCallHost 忽略 resolveHost），不能在 SDK 里暴露无效的 host 参数。
  const unwrapExecHostParam = tool => (tool && typeof tool.resolveHost === 'function' && tool.origin && tool.origin.name === tool.name ? tool.origin : tool)
  const bindings = {
    get(name, agent) { return allowed.has(name) && belongsToPreset(agent) ? unwrapExecHostParam(tools.get(name, agent)) : undefined },
    getAll(agent) { return belongsToPreset(agent) ? tools.getAll(agent).filter(tool => allowed.has(tool.name)).map(unwrapExecHostParam) : [] },
  }
  for (const entry of registry.getAll()) markLeanProgramEntry(entry)
  ctx.effect(function* () {
    yield registry.include(bindings)
    yield tools.include(registry)
    yield ctx.systemPrompt.section({
      name: 'tools:lean-sdk',
      order: ctx.systemPrompt.getSectionOrder('TOOLS_SDK'),
      interpolate: false,
      text: ({ toolStep }) => {
        if (toolStep === undefined || !registry.declaredBy(toolStep)) return ''
        const native = new Set(toolStep.declarations)
        // 与官方执行共用按步固定的绑定；仅在同一声明已在顶层可见时去重。
        const declarations = registry.bindings(toolStep.agent, toolStep).map(definition => ({
          ...projectToolSchema(definition, false), output: definition.output.schema, hasNativeSchema: native.has(definition),
        }))
        return renderLeanProgramSdk(renderToolsSdk, declarations, ctx.ptcRuntime.programFormat)
      },
    })
  }, name)
}
