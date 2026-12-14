/** alpha.1 resolved sets and alpha.3 composable registries, without cross-tree imports. */
import { isDeepStrictEqual } from 'node:util'

const STATE = Symbol.for('@local/dsh-agent-preset-lean/composable-tools')
const registryStates = new WeakMap()
const ORIGINAL = Symbol.for('cordis.original')

export function composableTools(tools) {
  if (typeof tools?.setRoot === 'function' && typeof tools?.get === 'function' && typeof tools?.getAll === 'function') return true
  if (typeof tools?.view === 'function' || typeof tools?.schemas === 'function') return false
  throw new Error('LEAN: unsupported tools API (expected alpha.1 view/resolve or alpha.3 composable registries)')
}

const ownerOf = tools => {
  let owner = tools
  while (owner !== null && !Object.hasOwn(owner, 'getAll')) owner = Object.getPrototypeOf(owner)
  return owner ?? tools
}

export const registryState = tools => ownerOf(tools)[STATE]

/** Import through the host loader, so pipeline and dsh-scope use the service's module tree. */
export function prepareToolRegistry(ctx, tools = ctx.tools) {
  if (!composableTools(tools)) return undefined
  const owner = ownerOf(tools)
  const existing = owner[STATE]
  if (existing?.ready !== undefined) return existing.ready
  const state = existing ?? {
    get: owner.get, getAll: owner.getAll, layers: new WeakMap(), contexts: new WeakMap(),
    includes: new WeakMap(), roots: new WeakMap(),
  }
  if (existing === undefined) Object.defineProperty(owner, STATE, { value: state })
  state.ready = (async () => {
    let loader = ctx.get?.('loader')
    // A traced loader uses the caller's baseUrl (the local preset directory).
    // Its original instance resolves SDK exports from the host's config tree.
    while (loader?.[ORIGINAL] !== undefined) loader = loader[ORIGINAL]
    if (typeof loader?.import !== 'function') throw new Error('LEAN alpha.3 registry requires the host loader.import API')
    const [pipeline, scope, schema, cordis] = await Promise.all([
      loader.import('@deepseek-ai/dsh-tools/pipeline'),
      loader.import('@deepseek-ai/dsh-scope'),
      loader.import('@deepseek-ai/dsh-tools'),
      loader.import('@deepseek-ai/cordis'),
    ])
    if (typeof pipeline.ToolExecutionPipeline !== 'function' || typeof pipeline.executeToolBatch !== 'function'
      || typeof scope.scopeOf !== 'function' || typeof scope.scopeChainOf !== 'function'
      || typeof schema.projectToolSchema !== 'function') throw new Error('LEAN alpha.3 registry exports are incomplete')
    if (!schema.ToolsService.prototype.isPrototypeOf(tools)) throw new Error('LEAN alpha.3 loader resolved a different ToolsService module tree')
    Object.assign(state, { pipeline, ...scope, rootKey: cordis.Context.root })
    state.schemas = definitions => definitions.map(definition => structuredClone(schema.projectToolSchema(definition, false)))
    const layerOf = (key, tools) => {
      if (key === undefined) return contextOf(state, tools).global
      let layer = state.layers.get(key)
      if (layer === undefined) state.layers.set(key, layer = new Map())
      return layer
    }
    const includeSetOf = (key, tools) => {
      if (key === undefined) return contextOf(state, tools).includes
      let sources = state.includes.get(key)
      if (sources === undefined) state.includes.set(key, sources = new Set())
      return sources
    }
    const register = owner.register
    owner.register = function (definition, options) {
      if (options !== undefined) throw new Error('LEAN alpha.3: tools.register options were removed; use AgentToolRegistry for conditional tools')
      const dispose = register.call(this, definition)
      const key = state.scopeOf(this.ctx)
      const record = { definition, active: true }
      const layer = layerOf(key, this)
      layer.set(definition.name, record)
      // The host also unregisters on fiber disposal, without calling our returned disposer.
      const release = this.ctx.effect(() => () => {
        record.active = false
        if (layer.get(definition.name) === record) layer.delete(definition.name)
      })
      return () => { release(); return dispose() }
    }
    const include = owner.include
    owner.include = function (registry) {
      const dispose = include.call(this, registry)
      const record = { registry, active: true }
      const sources = includeSetOf(state.scopeOf(this.ctx), this)
      sources.add(record)
      const release = this.ctx.effect(() => () => { record.active = false; sources.delete(record) })
      return () => { release(); return dispose() }
    }
    // AgentToolRegistry inherits these methods. Identity changes inside an included
    // registry must invalidate admissions even when it reuses the same definition.
    const native = pipeline.NativeToolRegistry.prototype
    const nativeRegister = native.register
    const nativeInclude = native.include
    native.register = function (definition) {
      const dispose = nativeRegister.call(this, definition)
      const records = registryStates.get(this) ?? { tools: new Map(), includes: new Set() }
      registryStates.set(this, records)
      const record = { definition, active: true }
      records.tools.set(definition.name, record)
      return () => {
        record.active = false
        if (records.tools.get(definition.name) === record) records.tools.delete(definition.name)
        return dispose()
      }
    }
    native.include = function (registry) {
      const dispose = nativeInclude.call(this, registry)
      const records = registryStates.get(this) ?? { tools: new Map(), includes: new Set() }
      registryStates.set(this, records)
      const record = { registry, active: true }
      records.includes.add(record)
      return () => { record.active = false; records.includes.delete(record); return dispose() }
    }
    state.initialized = true
  })().catch(error => {
    // A transient loader failure must not poison this ToolsService for the
    // lifetime of the host. Keep the state object, but allow a later caller to
    // start one shared retry after all current waiters observe the failure.
    if (owner[STATE] === state) {
      state.ready = undefined
      state.initialized = false
    }
    throw error
  })
  return state.ready
}

function contextOf(state, tools) {
  const root = tools.ctx[state.rootKey]
  let context = state.contexts.get(root)
  if (context === undefined) {
    context = { global: new Map(), includes: new Set(), early: new Map(), fallback: new WeakMap(), epoch: 0 }
    state.contexts.set(root, context)
    root.on('tools/change', () => {
      context.epoch += 1
      // The original disposer of a pre-existing entry isn't wrapped. Observe
      // removal synchronously so even a same-object re-add cannot revive it.
      for (const [table, entries] of context.early) {
        for (const [name, record] of entries) {
          if (table.get(name) !== record.definition) entries.delete(name)
        }
        if (entries.size === 0) context.early.delete(table)
      }
    })
  }
  return context
}

/** Recover identities for direct alpha.3 host registrations that predate LEAN. */
function earlyRecord(context, table, definition) {
  let entries = context.early.get(table)
  if (entries === undefined) context.early.set(table, entries = new Map())
  let record = entries.get(definition.name)
  if (record?.definition !== definition) entries.set(definition.name, record = { definition })
  return record
}

function fallbackRecord(context, definition) {
  let record = context.fallback.get(definition)
  if (record?.epoch !== context.epoch) {
    record = { definition, epoch: context.epoch }
    context.fallback.set(definition, record)
  }
  return record
}

function throughInclusion(source, registration) {
  source.admissions ??= new WeakMap()
  let admitted = source.admissions.get(registration)
  if (admitted === undefined) {
    admitted = { definition: registration.definition }
    source.admissions.set(registration, admitted)
  }
  return admitted
}

function includedRecord(context, registry, name, agent, seen = new Set()) {
  if (seen.has(registry)) throw new Error('LEAN: tool registry inclusion cycle')
  seen.add(registry)
  try {
    const definition = registry.get(name, agent)
    if (definition === undefined) return undefined
    const records = registryStates.get(registry)
    const own = records?.tools.get(name)
    if (own?.active && own.definition === definition) return own
    for (const source of records?.includes ?? []) {
      if (!source.active) continue
      const record = includedRecord(context, source.registry, name, agent, seen)
      if (record?.definition === definition) return throughInclusion(source, record)
    }
    return fallbackRecord(context, definition)
  } finally { seen.delete(registry) }
}

function effectiveRecord(state, context, tools, name, agent, definition) {
  // The public SDK exposes only the resolved definition, not its registration
  // identity. Read the matching alpha.3 host's native tables for ownership only;
  // root.get/getAll still decide visibility and no table is mutated here.
  const layers = tools.layers
  const nativeLayers = typeof state.ScopedLayers === 'function' && layers instanceof state.ScopedLayers
  for (const key of [...state.scopeChainOf(agent), undefined]) {
    const own = (key === undefined ? context.global : state.layers.get(key))?.get(name)
    if (own?.active && own.definition === definition) return own
    const layer = nativeLayers ? (key === undefined ? layers.global : layers.peek(key)) : undefined
    const table = layer?.tools
    if (typeof state.NamedEntries === 'function' && table instanceof state.NamedEntries && table.get(name) === definition) {
      return earlyRecord(context, table, definition)
    }
    const sources = key === undefined ? context.includes : state.includes.get(key)
    for (const source of sources ?? []) {
      if (!source.active) continue
      const record = includedRecord(context, source.registry, name, agent)
      if (record?.definition === definition) return throughInclusion(source, record)
      // An unavailable nearer provider must not make a global definition callable.
      if (record === undefined && source.registry.getAll().some(tool => tool.name === name)) {
        return { definition, when: () => false }
      }
    }
    // A pre-existing inclusion may offer the same object as a farther direct
    // entry. Don't borrow that farther entry's stable identity in this case.
    for (const registry of layer?.includes.values() ?? []) {
      if (registry.get(name, agent) === definition) return fallbackRecord(context, definition)
    }
  }
  return fallbackRecord(context, definition)
}

/** The same unfiltered scope source for catalog snapshots and point lookups. */
function scopedToolSource(tools, agent) {
  const state = registryState(tools)
  if (state?.initialized !== true) throw new Error('LEAN alpha.3 registry adapter is not initialized')
  const context = contextOf(state, tools)
  // 曝光初始化读本作用域根的原始候选，不从模型已裁剪的目录反推。
  let root
  for (const scope of state.scopeChainOf(agent)) {
    root = state.roots.get(scope)
    if (root !== undefined) break
  }
  return {
    get: root === undefined ? name => state.get.call(tools, name, agent) : name => root.get(name, agent),
    getAll: root === undefined ? () => state.getAll.call(tools, agent) : () => root.getAll(agent),
    record: definition => effectiveRecord(state, context, tools, definition.name, agent, definition),
  }
}

/** Unfiltered effective entries; never merge a global view over Agent restrictions. */
export function toolRegistryView(tools, agent) {
  if (!composableTools(tools)) return tools.view(agent)
  const { get, getAll, record } = scopedToolSource(tools, agent)
  const registrations = new Map()
  const visible = new Map()
  for (const definition of getAll()) {
    if (get(definition.name) !== definition) throw new Error(`LEAN: ambiguous tool ${definition.name}`)
    const entry = record(definition)
    registrations.set(definition.name, entry)
    if (entry.when === undefined) visible.set(definition.name, entry.definition)
  }
  return { registrations, visible }
}

export function toolRegistrySchemas(tools, agent, view) {
  if (!composableTools(tools)) return tools.schemas(agent)
  const state = registryState(tools)
  return state.schemas([...(view ?? toolRegistryView(tools, agent)).visible.values()])
}

const sameDeclaration = (entry, current) => {
  const keys = Reflect.ownKeys(current)
  return keys.length === Reflect.ownKeys(entry).length && keys.every(key => Object.hasOwn(entry, key)
    && (key === 'parameters' ? isDeepStrictEqual(entry.parameters, current.parameters, { skipPrototype: true })
      : Object.is(entry[key], current[key])))
}

const PROGRAM_ENTRIES_KEY = Symbol.for('@local/dsh-agent-preset-lean/program-entries')
const leanProgramEntries = globalThis[PROGRAM_ENTRIES_KEY] ?? (globalThis[PROGRAM_ENTRIES_KEY] = new WeakSet())
export const markLeanProgramEntry = definition => { leanProgramEntries.add(definition) }
export const isLeanProgramEntry = definition => leanProgramEntries.has(definition)

/** 工具根由调用它的作用域持有；同一预设根按各 Agent 自己的状态投影。 */
export function installLeanToolRoot(tools, stateFor, hint) {
  const state = registryState(tools)
  if (state?.initialized !== true) throw new Error('LEAN alpha.3 registry adapter is not initialized')
  const key = state.scopeOf(tools.ctx)
  if (key === undefined) throw new Error('LEAN tool root requires a scope')
  state.rootMeta ??= new WeakMap()
  const existingMeta = state.rootMeta.get(key)
  if (existingMeta?.ownerCtx === tools.ctx) return
  const context = contextOf(state, tools)
  // Reuse the scope's existing NativeToolRegistry on Cordis overlap reload
  // (`new apply -> old dispose`) so already-registered tools are preserved while
  // transferring `tools.setRoot` ownership to the new fiber.
  const native = existingMeta?.native ?? new state.pipeline.NativeToolRegistry('LEAN scoped tools')
  if (typeof existingMeta?.disposeRoot === 'function') {
    try { existingMeta.disposeRoot() } catch { /* best-effort */ }
  }
  const clones = new WeakMap()
  const project = (definition, scope) => {
    // 宿主安装校验查询的是预设键，不是 Agent。切换通知到达前不可直出整个目录。
    if (scope?.session === undefined) return definition
    const exposure = stateFor(scope)
    if (exposure === undefined || exposure.admitted?.() === false) return undefined
    const toolName = definition.name
    const allowed = exposure.teamNames.includes(toolName)
      ? exposure.teamAllowed.has(toolName) : exposure.keep.has(toolName)
    if (!allowed) return undefined
    const registration = effectiveRecord(state, context, tools, toolName, scope, definition)
    if (registration.when !== undefined) return undefined
    // 官方 SDK 和程序生命周期都依赖原始工具定义的身份。
    if (isLeanProgramEntry(definition)) return definition
    const cached = clones.get(registration)
    if (cached?.epoch === context.epoch) return cached.entry
    const current = { ...hint(definition) }
    if (cached !== undefined && sameDeclaration(cached.entry, current)) {
      // An unrelated change must not invalidate the ToolStep already in flight.
      cached.epoch = context.epoch
      return cached.entry
    }
    // A changed declaration or a new registration gets a new identity. Keep
    // parameter snapshots independent so an older ToolStep never sees a new schema.
    if (Object.hasOwn(current, 'parameters')) current.parameters = structuredClone(current.parameters)
    clones.set(registration, { epoch: context.epoch, entry: current })
    return current
  }
  state.roots.set(key, native)
  try {
    const disposeRoot = tools.setRoot({
      register: definition => native.register(definition),
      include: source => native.include(source),
      get(name, scope) {
        const definition = native.get(name, scope)
        return definition === undefined ? undefined : project(definition, scope)
      },
      getAll(scope) { return native.getAll(scope).map(definition => project(definition, scope)).filter(Boolean) },
    })
    const meta = { ownerCtx: tools.ctx, native, disposeRoot }
    state.rootMeta.set(key, meta)
    tools.ctx.effect(() => () => {
      if (state.rootMeta.get(key) === meta) {
        state.rootMeta.delete(key)
        if (state.roots.get(key) === native) state.roots.delete(key)
      }
    })
  } catch (error) {
    if (state.roots.get(key) === native && !existingMeta) state.roots.delete(key)
    throw error
  }
}

/** The official scheduler/policy pipeline with a call-private source. */
export async function executeGatewayTools(ctx, input, admissions, eligible, requiresExclusive) {
  if (!composableTools(ctx.tools)) {
    // 旧宿主没有单项调度覆盖点；包含有状态目标的批次保守串行。
    const serial = requiresExclusive !== undefined && input.calls.some(call => requiresExclusive(call.name))
    return ctx.tools.execute({ ...input, ...(serial ? { maxParallelToolCalls: 1 } : {}),
      toolSet: { dispose() {}, view(scope) { return admitted(scope) } },
    })
  }
  await prepareToolRegistry(ctx)
  const { ToolExecutionPipeline, executeToolBatch } = registryState(ctx.tools).pipeline
  const inheritParent = input.parent
  const inheritRootCallId = input.rootCallId
  const activeHost = inheritParent === undefined ? input.host : undefined
  const needsCustomPipeline = requiresExclusive !== undefined || inheritParent !== undefined || inheritRootCallId !== undefined
  const GatewayPipeline = !needsCustomPipeline ? ToolExecutionPipeline : class extends ToolExecutionPipeline {
    createExecution(exec) {
      if (inheritParent === undefined && inheritRootCallId === undefined) return super.createExecution(exec)
      return super.createExecution({
        ...exec,
        ...(inheritParent !== undefined && exec.parent === undefined ? { parent: inheritParent } : {}),
        ...(inheritRootCallId !== undefined && exec.rootCallId === undefined ? { rootCallId: inheritRootCallId } : {}),
      })
    }
    executionMode(exec) {
      // 网关只能收紧该批次的调度，不提升目标的并发权限，也不替换工具定义。
      return requiresExclusive !== undefined && requiresExclusive(exec.name) ? { kind: 'exclusive' } : super.executionMode(exec)
    }
  }
  const hostWrapped = activeHost !== undefined ? new WeakMap() : undefined
  const bindHost = definition => {
    if (activeHost === undefined || definition.host === 'independent' || definition.host === 'explicit') return definition
    let wrapped = hostWrapped.get(definition)
    if (wrapped === undefined) {
      wrapped = { ...definition, origin: definition, resolveHost: () => activeHost }
      hostWrapped.set(definition, wrapped)
    }
    return wrapped
  }
  return executeToolBatch(input, new GatewayPipeline(ctx.tools.ctx, {
    get(name, scope) {
      if (scope !== input.agent) return undefined
      const captured = admissions.get(name)
      if (captured === undefined) return undefined
      // Re-resolve only the selected name every time the official pipeline
      // asks; before-dispatch mutations must invalidate the old admission.
      const { get, record } = scopedToolSource(ctx.tools, scope)
      const definition = get(name)
      if (definition === undefined || definition !== captured.definition) return undefined
      const live = record(definition)
      if (live === captured.registration && live.definition === definition && eligible(name, live, scope)) return bindHost(definition)
      return undefined
    },
  }))

  function admitted(scope) {
    const selected = new Map()
    if (scope !== input.agent) return selected
    const current = toolRegistryView(ctx.tools, input.agent).registrations
    for (const [name, { registration, definition }] of admissions) {
      const live = current.get(name)
      if (live === registration && live.definition === definition && eligible(name, live, input.agent)) selected.set(name, definition)
    }
    return selected
  }
}
