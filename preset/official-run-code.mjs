import { markLeanProgramEntry, prepareToolRegistry, registryState } from './tool-registry-compat.mjs'
import { renderLeanProgramSdk } from './official-run-code-sdk.mjs?release=20261216-routing'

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
  // 解开 Cordis 的调用方视图，从宿主配置目录加载与工具注册表同一套 SDK。
  const original = Symbol.for('cordis.original')
  let loader = ctx.loader
  const seen = new Set()
  while (loader?.[original] !== undefined) {
    if (seen.has(loader)) throw new Error('LEAN run_code detected a circular loader chain')
    seen.add(loader)
    loader = loader[original]
  }
  if (typeof loader?.import !== 'function') throw new Error('LEAN run_code requires the host loader.import API')
  const [{ PtcToolRegistry, renderToolsSdk }, { projectToolSchema }] = await Promise.all([
    loader.import('@deepseek-ai/dsh-tool-registry-ptc'), loader.import('@deepseek-ai/dsh-tools'),
  ])
  const registry = new PtcToolRegistry(ctx, { name: 'run_code', host: 'bound' })
  const belongsToPreset = agent => agent?.session !== undefined && scopes.scopeChainOf(agent).includes(preset)

  // 绑定当前 Agent 的 LEAN 投影，不读取未过滤的全局注册表。
  // 官方 ToolStep 固定这些声明，实际调度仍用官方管线和本作用域的守卫。
  // 解包 dsh-tool-exec-host ParameterStyle 的外层 host 包装：PTC 内部子调用始终继承
  // `exec.parent.host`（resolveCallHost 忽略 resolveHost），不能在 SDK 里暴露无效的 host 参数。
  // LEAN 描述投影和执行位置包装可能叠加。只沿同名、仍在解析 host 的包装向下取，
  // 并在去掉 resolveHost / host 参数后保留外层 LEAN 挂接的并发安全判定、退出元信息与描述提示。
  const unwrappedCache = new WeakMap()
  const unwrapExecHostParam = tool => {
    if (typeof tool?.resolveHost !== 'function') return tool
    if (unwrappedCache.has(tool)) return unwrappedCache.get(tool)
    const visited = new Set()
    const chain = []
    let cur = tool
    while (typeof cur.resolveHost === 'function' && cur.origin && cur.origin.name === cur.name) {
      if (visited.has(cur)) throw new Error('LEAN run_code detected a circular tool origin')
      visited.add(cur)
      chain.push(cur)
      cur = cur.origin
    }
    const execHostLayer = chain.at(-1)
    const outer = chain[0]
    if (!outer || outer === execHostLayer) {
      unwrappedCache.set(tool, cur)
      return cur
    }
    const preserved = {}
    if (outer.isConcurrencySafe !== undefined && outer.isConcurrencySafe !== execHostLayer.isConcurrencySafe) {
      preserved.isConcurrencySafe = outer.isConcurrencySafe
    }
    if (outer.output !== undefined && outer.output !== execHostLayer.output) {
      preserved.output = outer.output
    }
    if (typeof outer.description === 'string' && outer.description !== execHostLayer.description && !outer.description.startsWith('Runs on host ')) {
      preserved.description = outer.description
    }
    // 必须按输入 tool 引用缓存返回对象：宿主 capturedDefinition 用引用恒等校验 prepare 与 dispatch 时的定义。
    const result = Object.keys(preserved).length > 0 ? { ...cur, ...preserved, origin: cur } : cur
    unwrappedCache.set(tool, result)
    return result
  }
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
        // 按名字而非对象身份比对：LEAN 投影/解包会克隆定义，旧对象身份永远不命中。
        const nativeNames = new Set(toolStep.declarations.flatMap(definition => [definition?.name, definition?.origin?.name]).filter(name => typeof name === 'string'))
        // 与官方执行共用按步固定的绑定；仅在同一声明已在顶层可见时去重。
        const declarations = registry.bindings(toolStep.agent, toolStep).map(definition => ({
          ...projectToolSchema(definition, false), output: definition.output.schema, hasNativeSchema: nativeNames.has(definition.name),
        }))
        return renderLeanProgramSdk(renderToolsSdk, declarations, ctx.ptcRuntime.programFormat)
      },
    })
  }, name)
}
