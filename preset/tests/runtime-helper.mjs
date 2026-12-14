import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { composableTools, prepareToolRegistry, toolRegistryView, toolRegistrySchemas, registryState } from '../tool-registry-compat.mjs'

// Resolve everything from the active Session tree. A separately installed
// testkit can import another Cordis/Symbol instance even at the same version.
// Desktop resolves from app.asar/dsh under Electron-as-Node; plain Node cannot
// traverse ASAR. The web profile tree was retired on 2026-10-24 (version trees
// purged, profile symlinks dangling) — the desktop asar is the only runtime and
// therefore the default; DSH_TEST_RUNTIME_ROOT still overrides for staged trees.
// Fail visibly for an invalid root: never fall back across trees.
const DESKTOP_RUNTIME_ROOT = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh'
export const runtimeRoot = process.env.DSH_TEST_RUNTIME_ROOT
  ?? process.env.DSH_PROFILE_DIR
  ?? DESKTOP_RUNTIME_ROOT
const profileResolve = createRequire(join(runtimeRoot, 'package.json')).resolve
export const runtimeRequire = createRequire(profileResolve('@deepseek-ai/dsh-session'))
let lastMountedSessionData
let fallbackSessionDataPromise
let cachedSessionCompat

export const runtime = async name => {
  const mod = await import(pathToFileURL(runtimeRequire.resolve(name)).href)
  // 0.2.3-alpha.4 split Session/SessionStore out of @deepseek-ai/dsh-session into
  // @deepseek-ai/dsh-session-store and @deepseek-ai/dsh-session-data. Merge and
  // provide Session.create / Session.fromRestore shims so tests stay compatible across alpha.1..alpha.4.
  if (name === '@deepseek-ai/dsh-session' && mod.Session === undefined && mod.default === undefined) {
    if (cachedSessionCompat) return cachedSessionCompat
    try {
      const store = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-session-store')).href)
      const dataMod = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/dsh-session-data')).href)
      const cordisMod = await import(pathToFileURL(runtimeRequire.resolve('@deepseek-ai/cordis')).href)
      if (!fallbackSessionDataPromise) {
        fallbackSessionDataPromise = (async () => {
          const fallbackCtx = new cordisMod.Context()
          const svc = new dataMod.SessionDataService(fallbackCtx)
          if (typeof store.default === 'function' || (store.default && typeof store.default === 'object')) {
            await fallbackCtx.plugin(store.default, {})
          }
          await new Promise(resolve => setImmediate(resolve))
          return svc
        })()
      }
      const fallbackSessionData = await fallbackSessionDataPromise
      const resolveSessionData = (explicit) => {
        if (explicit && typeof explicit.getState === 'function') return explicit
        if (lastMountedSessionData && !lastMountedSessionData.expired) return lastMountedSessionData
        return fallbackSessionData
      }
      const BaseSession = store.Session
      const Session = typeof BaseSession?.create === 'function'
        ? BaseSession
        : new Proxy(BaseSession, {
          get(target, prop, receiver) {
            if (prop === 'create') {
              return (id, seedEvents, headerArg, inheritedEventCount, sessionDataOverride) => {
                const isLegacyMeta = !Array.isArray(seedEvents) && seedEvents !== undefined && headerArg === undefined && typeof seedEvents === 'object'
                const events = Array.isArray(seedEvents) ? [...seedEvents] : []
                const header = headerArg !== undefined
                  ? headerArg
                  : { id, version: mod.SESSION_FORMAT_VERSION, createdAt: Date.now(), ...(isLegacyMeta ? seedEvents : {}) }
                const log = { header, inheritedEventCount: inheritedEventCount ?? 0, events }
                if (header?.isSeeded === true && typeof dataMod.appendInheritedSeedMarker === 'function') {
                  dataMod.appendInheritedSeedMarker(log)
                }
                const data = new dataMod.ArraySessionData(log, resolveSessionData(sessionDataOverride))
                return target.fromData(data, { mode: 'live' })
              }
            }
            if (prop === 'fromRestore') {
              return (id, events, header, inheritedEventCount = 0, mode = 'live', sessionDataOverride) => {
                const resolvedHeader = header ?? { id, version: mod.SESSION_FORMAT_VERSION, createdAt: Date.now() }
                const data = new dataMod.ArraySessionData(
                  { header: resolvedHeader, inheritedEventCount, events: [...events] },
                  resolveSessionData(sessionDataOverride),
                )
                return target.fromData(data, { mode: mode === 'detached' ? 'live' : (mode ?? 'live') })
              }
            }
            return Reflect.get(target, prop, receiver)
          },
        })
      cachedSessionCompat = { ...mod, ...store, Session }
      return cachedSessionCompat
    } catch { /* older runtime without dsh-session-store */ }
  }
  return mod
}

export async function mountToolsTestDependencies(ctx, beforePrepare) {
  const { ToolsService } = await runtime('@deepseek-ai/dsh-tools')
  const native = typeof ToolsService.prototype.setRoot === 'function' ? 'dsh-tool-registry-native' : 'dsh-tool-executor-native'
  // The production adapter imports SDK exports through loader.import. This
  // in-memory loader resolves from the SAME Session tree as every real service.
  if (ctx.get('loader') === undefined) ctx.provide('loader', { import: runtime })
  // 0.2.3-alpha.4 requires `sessionData` before `dsh-session-projection` / `agentLoop` activates.
  try {
    const persisted = await runtime('@deepseek-ai/dsh-session-data-persisted')
    if (typeof persisted.default === 'function' && ctx.get('sessionData') === undefined) {
      await ctx.plugin(persisted.default, {})
      const svc = ctx.get('sessionData')
      if (svc) {
        lastMountedSessionData = svc
        ctx.effect(() => () => {
          if (lastMountedSessionData === svc) lastMountedSessionData = undefined
        })
      }
    }
  } catch { /* older runtime without dsh-session-data-persisted */ }
  for (const name of ['dsh-llm', 'dsh-session', 'dsh-session-projection', 'dsh-system-prompt', 'dsh-tools', native]) {
    const module = await runtime(`@deepseek-ai/${name}`)
    const plugin = module.default ?? (typeof module.apply === 'function'
      ? { name: module.name, inject: module.inject, apply: module.apply }
      : undefined)
    if (typeof plugin !== 'function' && (plugin === null || typeof plugin !== 'object')) {
      throw new TypeError(`test runtime plugin @deepseek-ai/${name} has no default/apply export`)
    }
    await ctx.plugin(plugin, {})
  }
  beforePrepare?.(ctx.tools)
  await prepareToolRegistry(ctx)
}

export async function mountAgentLoopTestDependencies(ctx, beforePrepare) {
  await mountToolsTestDependencies(ctx, beforePrepare)
  const module = await runtime('@deepseek-ai/dsh-agent')
  await ctx.plugin(module.default ?? { name: module.name, inject: module.inject, apply: module.apply }, {})
}

export { composableTools, toolRegistryView as toolView, toolRegistrySchemas as toolSchemas, registryState }

export async function captureTools(tools, agent) {
  if (!composableTools(tools)) return tools.resolve({ agent, signal: new AbortController().signal })
  const { ToolStep } = await runtime('@deepseek-ai/dsh-tools/pipeline')
  const toolStep = ToolStep.capture(tools, agent)
  return {
    toolStep, dispose() {},
    view(scope) { return new Map(toolStep.declarations.filter(definition => scope === agent && tools.get(definition.name, agent) === definition).map(definition => [definition.name, definition])) },
  }
}

export function executeTools(tools, input) {
  if (!composableTools(tools) || input.toolSet === undefined) return tools.execute(input)
  const { toolSet, ...rest } = input
  return tools.execute({ ...rest, toolStep: toolSet.toolStep })
}

export function executableTool(tools, name, agent) {
  return composableTools(tools) ? tools.get(name, agent) : tools.executable(name, agent)
}

export async function registerConditional(tools, definition, when, agent) {
  if (!composableTools(tools)) return tools.register(definition, { when })
  const { AgentToolRegistry } = await runtime('@deepseek-ai/dsh-tools/pipeline')
  const registry = new AgentToolRegistry()
  registry.register(definition)
  registry.set(agent, when() ? [definition.name] : [])
  return tools.include(registry)
}

export async function mountAgentLoopTestHarness(ctx) {
  const { default: AgentLoop } = await runtime('@deepseek-ai/dsh-agent-loop')
  await ctx.plugin(AgentLoop, {})
  return {
    create: async (id, options = {}, meta = {}) => (
      await ctx.agents.create({ sessionId: id, agentOptions: options, meta })
    ).agent,
    claim: (agent, target, turn) => agent.inbox.claim(target, turn),
  }
}

// Queue-only unit fixture. Integration tests above use the production Inbox,
// event commit path and AgentLoop; this stub is never used to mount that loop.
export function createInboxStub() {
  const queues = { 'next-step': [], 'next-turn': [] }
  const mutate = (id, ...replacement) => {
    for (const queue of Object.values(queues)) {
      const index = queue.findIndex(message => message.id === id)
      if (index >= 0) { queue.splice(index, 1, ...replacement); return true }
    }
    return false
  }
  return {
    get nextStep() { return queues['next-step'] },
    get nextTurn() { return queues['next-turn'] },
    clear() { for (const queue of Object.values(queues)) queue.splice(0) },
    append(target, message) { queues[target].push(message) },
    prepend(target, message) { queues[target].unshift(message) },
    replace(id, message) { return mutate(id, message) },
    remove(id) { return mutate(id) },
    splice(target, start, count, inserted) { return queues[target].splice(start, count, ...inserted) },
  }
}
