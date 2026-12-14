/**
 * lean-compaction-absolute-threshold — make the compaction trigger an absolute
 * token budget instead of a fraction of whatever window the route happens to
 * have.
 *
 * WHY THIS IS A PLUGIN AND NOT `modelPolicies`:
 *
 * `compaction-basic` resolves its threshold as
 * `min(contextWindow * thresholdRatio, contextWindow - reserved - headroom)`,
 * and an exact `modelPolicies` entry is the only other knob. An exact-match
 * table cannot be kept correct here: providers are registered at RUNTIME by
 * plugins (this install's `workbuddy-cn` route exists only because
 * `llm-workbuddy` registers it, `cliproxyapi` likewise), so a table written
 * from `cordis.patch.yml` silently misses them. A missed route does not fail
 * loudly — it falls back to `thresholdRatio`, which is exactly the ratio
 * behavior this change exists to remove (on a 1M window, 0.6 means compaction
 * only fires at 600k tokens). Measured 2026-09-24: the static table written
 * from the patch file named `alibaba/deepseek-v4.1-flash`, while the route the
 * session actually used was `workbuddy-cn/deepseek-v4.1-flash`.
 *
 * Instead, this plugin reads the LIVE context window per request through the
 * `llm` service and rewrites the policy that `compaction-basic` will resolve
 * for that exact route. Routes whose window is too small for an absolute
 * budget (the ratio must still leave a usable range, and the retained tail must
 * fit under the threshold) are left entirely alone, so their measured behavior
 * is unchanged.
 *
 * EVIDENCE FOR THE NUMBERS (15 lean sessions, 3375 requests, 45 compactions,
 * 2026-09-24):
 *   - average context per request 236k tokens; 77% of all input tokens were
 *     spent on requests above 200k, and 38% above 400k;
 *   - the pruner only runs when compaction is triggered, so at a 600k trigger
 *     large tool results were never pruned during normal work;
 *   - simulated net input (prices: cacheRead 0.1, input 1.0, output 3.0),
 *     INCLUDING every compaction's own recovery cost (summary call, one
 *     unavoidable prefix rewrite, and the measured re-unlock / re-read /
 *     catalog-change overhead):
 *       400k trigger -> 74% of today's cost,  300k -> 62%,  250k -> 55%,
 *       200k -> 50%,  150k -> 41%,  120k -> 38%,  100k -> 36%
 *     Marginal saving per extra compaction: 2.1M tokens-equivalent going
 *     400k->300k, 0.66M at 250k->200k, 0.19M at 150k->120k, and only 0.10M
 *     (≈ the compaction's own overhead) at 120k->100k. The knee is at ~150-200k.
 *   - this preset now takes 400k: the 150-200k knee minimises token cost, but
 *     every extra summary also costs a prefix rewrite and risks dropping detail,
 *     so 400k keeps 74% of the old 600k cost while halving the disruption. The
 *     fallback below matches what lean.patch.yml mounts.
 */

import { installCompactionHook } from './compaction-hook-slot.mjs?release=20261208-final'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'lean-compaction-absolute-threshold'

/** `compaction` is the service whose resolved policy is rewritten; `llm` names the live window. */
export const inject = ['compaction', 'llm']

/** Absolute trigger: compaction fires once the conversation exceeds this. */
const DEFAULT_THRESHOLD_TOKENS = 400_000

/** Verbatim tail kept after a compaction. */
const DEFAULT_RETAIN_TOKENS = 80_000

/**
 * Windows at or below this keep whatever the deployment configured.
 *
 * The engine derives the threshold from the window with the reserved completion
 * tokens already subtracted, so an absolute budget only makes sense while
 * `window - reserved` leaves room for both the budget and the tail. A 262k
 * window with a 128k request reservation (agentrouter-responses/gpt-6-astra,
 * measured) already resolves to ~69k under the 0.6 default, and forcing 200k
 * there would be ABOVE the window's own budget: the policy would either be
 * rejected or never fire.
 */
const DEFAULT_MIN_WINDOW_TOKENS = 250_000

/** Hard bounds, so a bad config cannot disable or misfire compaction. */
const MAX_THRESHOLD = 600_000

/** Engine defaults, used only when the live config does not state them. */
const DEFAULT_BASE_RATIO = 0.6
const DEFAULT_BASE_HEADROOM = 65_536

/** Matches @deepseek-ai/dsh-token-meter/src/estimate.ts density constants. */
const CHARS_PER_TOKEN = 4
const BLOCK_OVERHEAD = 4

const positiveInt = (value, fallback) => (Number.isSafeInteger(value) && value > 0 ? value : fallback)
const nonNegFinite = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined)

function estimateReasoningTokens(message) {
  if (!Array.isArray(message?.content)) return 0
  let tokens = 0
  for (const block of message.content) {
    if (block?.type === 'reasoning' && typeof block.text === 'string') {
      tokens += Math.ceil(block.text.length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
    }
  }
  return tokens
}

function usageOfEvent(event) {
  const direct = event?.data?.usage
  if (direct !== undefined && direct !== null && typeof direct === 'object') return direct
  const stream = event?.data?.stream
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const record = stream[i]
    const chunk = record?.type === 'chunk' ? record.chunk : record
    if (chunk?.type === 'usage' && chunk.usage !== undefined && chunk.usage !== null) return chunk.usage
  }
  return undefined
}

/**
 * Recompute real next-request prompt pressure when `tokenMeter.measure()` fell
 * back to its inflated heuristic solely because historical `reasoning` blocks
 * are counted at `chars / 4` even on routes that do not replay prior CoT.
 *
 * Returns `undefined` (fail-closed -> delegate to native compaction) whenever:
 *   - `measurement.baseline.kind !== 'estimated'` (provider usage was already used)
 *   - route changed since the latest surface `assistant/message`
 *   - provider usage is absent or non-positive
 *   - a surface rewrite or header change occurred after that anchor
 *   - the surface contains no historical `reasoning` blocks
 *
 * Uses `max(providerProjected, nonReasoningFloor)` so:
 *   - routes that DO replay reasoning still trigger on time via `providerProjected`
 *   - broken relays reporting tiny fake usage still trigger via `nonReasoningFloor`
 *   - large new tool results after the anchor are counted via `postAnchorSurfaceTokens`
 */
export function effectivePressureFor(session, header, measurement) {
  if (measurement?.baseline?.kind !== 'estimated') return undefined
  const target = header?.config
  if (typeof target?.provider !== 'string' || target.provider.length === 0) return undefined
  if (typeof target?.model !== 'string' || target.model.length === 0) return undefined
  const surfaceNodes = session?.surface?.nodes
  const pricedNodes = measurement?.nodes
  if (!Array.isArray(surfaceNodes) || !Array.isArray(pricedNodes) || surfaceNodes.length === 0) return undefined
  if (surfaceNodes.length !== pricedNodes.length || typeof session.eventAt !== 'function') return undefined

  let anchorIdx = -1
  let anchorSeq = -1
  let providerUsageTotal = 0
  for (let i = surfaceNodes.length - 1; i >= 0; i -= 1) {
    const seq = surfaceNodes[i]
    if (pricedNodes[i]?.seq !== seq) return undefined
    const event = session.eventAt(seq)
    if (event?.type !== 'assistant/message') continue
    const source = event.data?.message?.source
    if (source?.provider !== target.provider || source?.model !== target.model) return undefined
    const usage = usageOfEvent(event)
    const inputTokens = nonNegFinite(usage?.inputTokens)
    const outputTokens = nonNegFinite(usage?.outputTokens)
    if (inputTokens === undefined || outputTokens === undefined) return undefined
    const cacheReadTokens = nonNegFinite(usage?.cacheReadTokens) ?? 0
    const cacheWriteTokens = nonNegFinite(usage?.cacheWriteTokens) ?? 0
    const providerPrompt = inputTokens + cacheReadTokens + cacheWriteTokens
    if (providerPrompt <= 0) return undefined
    anchorIdx = i
    anchorSeq = seq
    providerUsageTotal = providerPrompt + outputTokens
    break
  }
  if (anchorIdx < 0) return undefined

  if (Number.isSafeInteger(session.seq) && session.seq > anchorSeq + 1) {
    for (let seq = anchorSeq + 1; seq < session.seq; seq += 1) {
      const event = session.eventAt(seq)
      if (event?.type === 'compaction/summary' || event?.type === 'compaction/prune') return undefined
      if (event?.type === 'request/header' && event.data?.reason === 'change') return undefined
      if (event?.type === 'assistant/message') return undefined
    }
  }

  let postAnchorSurfaceTokens = 0
  for (let i = anchorIdx + 1; i < pricedNodes.length; i += 1) {
    const nodeTokens = nonNegFinite(pricedNodes[i]?.tokens)
    if (nodeTokens === undefined) return undefined
    postAnchorSurfaceTokens += nodeTokens
  }

  let historicalReasoningTokens = 0
  for (let i = 0; i <= anchorIdx; i += 1) {
    const event = session.eventAt(surfaceNodes[i])
    if (event?.type !== 'assistant/message') continue
    const message = typeof session.deriveEventMessage === 'function'
      ? session.deriveEventMessage(event)
      : event.data?.message
    historicalReasoningTokens += estimateReasoningTokens(message)
  }
  if (historicalReasoningTokens <= 0) return undefined

  const rawTotalTokens = nonNegFinite(measurement.totalTokens)
  if (rawTotalTokens === undefined) return undefined
  const providerProjected = providerUsageTotal + postAnchorSurfaceTokens
  const nonReasoningFloor = Math.max(0, rawTotalTokens - historicalReasoningTokens)
  return {
    effectiveTokens: Math.max(providerProjected, nonReasoningFloor),
    providerProjected,
    nonReasoningFloor,
    historicalReasoningTokens,
    rawTotalTokens,
  }
}

function resolvedThresholdTokens(engineConfig, target, routeInfo) {
  if (!routeInfo || !Number.isSafeInteger(routeInfo.contextWindow) || routeInfo.contextWindow <= 0) return undefined
  const override = Array.isArray(engineConfig?.modelPolicies)
    ? engineConfig.modelPolicies.find((entry) => entry?.provider === target.provider && entry?.model === target.model)
    : undefined
  const ratio = Number.isFinite(override?.thresholdRatio) && override.thresholdRatio > 0
    ? override.thresholdRatio
    : Number.isFinite(engineConfig?.thresholdRatio) && engineConfig.thresholdRatio > 0
      ? engineConfig.thresholdRatio
      : DEFAULT_BASE_RATIO
  const headroom = Number.isSafeInteger(override?.headroomTokens) && override.headroomTokens >= 0
    ? override.headroomTokens
    : Number.isSafeInteger(engineConfig?.headroomTokens) && engineConfig.headroomTokens >= 0
      ? engineConfig.headroomTokens
      : DEFAULT_BASE_HEADROOM
  const reserved = Number.isSafeInteger(target.maxTokens) && target.maxTokens >= 0
    ? target.maxTokens
    : Number.isSafeInteger(routeInfo.defaultMaxTokens) && routeInfo.defaultMaxTokens >= 0
      ? routeInfo.defaultMaxTokens
      : 0
  const messageBudget = routeInfo.contextWindow - reserved
  const pressureBudget = messageBudget - headroom
  if (messageBudget <= 0 || pressureBudget <= 0) return undefined
  return Math.floor(Math.min(routeInfo.contextWindow * ratio, pressureBudget))
}

/**
 * One route's desired policy, or undefined when the absolute budget does not
 * apply.
 *
 * SEMANTIC: this plugin only ever LOWERS the trigger, never raises it.
 *
 * The engine's own threshold for a route is
 * `min(window * thresholdRatio, window - reserved - headroom)`. Raising a
 * threshold above that would delay compaction past what the deployment tuned,
 * and on a small window it can push the trigger above the space the window has
 * at all. Comparing against the live value instead makes the rule
 * self-limiting: a 262k window already resolves to ~157k (or ~69k with a 128k
 * completion reservation), well under the 200k budget, so it is left exactly as
 * it was measured.
 *
 * `base` must be the route's EFFECTIVE policy (its own exact entry merged over
 * the global config). Passing the global ratio would ignore a route that already
 * ticks lower than the budget and raise it to the plugin's ratio.
 *
 * @param {{ thresholdTokens: number, retainTokens: number, minWindowTokens: number }} options - resolved config.
 * @param {number} contextWindow - the route's live context window.
 * @param {number} reservedTokens - completion tokens this route's request reserves.
 * @param {{ thresholdRatio?: number, headroomTokens?: number }} base - effective route policy.
 * @returns {{ thresholdRatio: number, retainTokens: number } | undefined} policy override.
 */
export function policyFor(options, contextWindow, reservedTokens, base = {}) {
  if (!Number.isSafeInteger(contextWindow) || contextWindow < options.minWindowTokens) return undefined
  const reserved = Number.isSafeInteger(reservedTokens) && reservedTokens > 0 ? reservedTokens : 0
  const headroom = Number.isSafeInteger(base.headroomTokens) && base.headroomTokens >= 0 ? base.headroomTokens : DEFAULT_BASE_HEADROOM
  const ratio = Number.isFinite(base.thresholdRatio) && base.thresholdRatio > 0 ? base.thresholdRatio : DEFAULT_BASE_RATIO
  const windowRatioThreshold = Math.floor(contextWindow * ratio)
  const windowBudgetThreshold = contextWindow - reserved - headroom
  const currentThreshold = Math.min(windowRatioThreshold, windowBudgetThreshold)
  // Nothing to lower: the deployment's own trigger is already at or below the
  // absolute budget (or the window cannot hold that budget at all).
  if (!Number.isFinite(currentThreshold) || currentThreshold <= options.thresholdTokens) return undefined
  // The retained tail and the budget must both fit under the window's budget,
  // or the engine would reject the policy it is handed.
  if (windowBudgetThreshold - options.retainTokens < options.thresholdTokens) return undefined
  return { thresholdRatio: options.thresholdTokens / contextWindow, retainTokens: options.retainTokens }
}

export function apply(ctx, config = {}) {
  const thresholdTokens = Math.min(positiveInt(config.thresholdTokens, DEFAULT_THRESHOLD_TOKENS), MAX_THRESHOLD)
  const retainTokens = positiveInt(config.retainTokens, DEFAULT_RETAIN_TOKENS)
  const minWindowTokens = positiveInt(config.minWindowTokens, DEFAULT_MIN_WINDOW_TOKENS)
  if (retainTokens >= thresholdTokens) {
    throw new Error(`${name}: retainTokens (${String(retainTokens)}) must be below thresholdTokens (${String(thresholdTokens)})`)
  }
  const engine = ctx.get('compaction')
  if (engine === undefined) throw new Error(`${name}: compaction service is not available`)
  const options = { thresholdTokens, retainTokens, minWindowTokens }
  /** Resolved window + defaultMaxTokens per `${provider}/${model}`, looked up once per route. */
  const routeInfos = new Map()
  // Share `applied` and `originals` on the compaction engine across Cordis overlap
  // reloads (`new apply -> old dispose`) so Gen 2 inherits Gen 1's ownership and
  // pre-mutation snapshot instead of leaking mutated `modelPolicies` entries.
  const STATE_SYMBOL = Symbol.for('@local/dsh-agent-preset-lean/compaction-absolute-threshold.state')
  let sharedState = engine[STATE_SYMBOL]
  if (!sharedState) {
    sharedState = { applied: new Map(), originals: new Map() }
    Object.defineProperty(engine, STATE_SYMBOL, { value: sharedState, configurable: true, writable: true, enumerable: false })
  }
  /** Last fields written per route, so an unchanged decision does not churn the config array. */
  const applied = sharedState.applied
  // 调度槽只能替换后续入口。在途查询返回时仍需要核对当前策略的所有者。
  const owner = Symbol(name)
  sharedState.owner = owner
  /**
   * Per-route snapshot of the fields this plugin may write, taken BEFORE the
   * first rewrite. `existed` is false when the route had no exact policy.
   *
   * Reverting is FIELD-LEVEL, not a whole-entry restore: an external change to
   * the summarization route (or any other field we do not own) made while the
   * plugin is active must survive both the "no longer needs tuning" revert and
   * plugin disposal. A field is restored only while its current value still
   * equals the value this plugin wrote.
   */
  const originals = sharedState.originals

  /**
   * The routed provider/model this compression is priced for. `compactPressure`
   * receives the header it is about to price, which is the PROPOSED route during
   * a model switch; falling back to the durable request header keeps the
   * ordinary pre-step path unchanged.
   */
  const targetOf = (agent, header) => {
    const config = header?.config ?? agent?.session?.requestHeader?.()?.config
    if (config === undefined || typeof config.provider !== 'string' || typeof config.model !== 'string') return undefined
    if (config.provider.length === 0 || config.model.length === 0) return undefined
    return { provider: config.provider, model: config.model, maxTokens: config.maxTokens }
  }

  const routeInfoFor = async (target, signal) => {
    const key = `${target.provider}\u0000${target.model}`
    let routeInfo = routeInfos.get(key)
    if (routeInfo === undefined) {
      const info = await ctx.llm.resolveModelInfo(target.provider, target.model, signal)
      const contextWindow = info?.context?.contextWindow
      if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) return undefined
      const defaultMaxTokens = Number.isSafeInteger(info?.defaultMaxTokens) && info.defaultMaxTokens >= 0
        ? info.defaultMaxTokens
        : undefined
      routeInfo = { contextWindow, defaultMaxTokens }
      routeInfos.set(key, routeInfo)
    }
    return routeInfo
  }

  /**
   * Own-property override on the REAL instance: `ctx.compaction` is a read
   * proxy. The engine dispatches `compactPressure` dynamically (both the
   * pre-step path and the model-switch check call it on the instance), so a
   * single wrapper sees every automatic pressure check. The effect owns both
   * the install and the restore, and restores the exact previous descriptor,
   * so a sibling wrapper (compaction-refill-guard) is put back unchanged.
   */
  const replace = (method, wrap) => {
    installCompactionHook(ctx, engine, method, {
      ownerKey: name,
      priority: 50,
      wrap,
      onDispose: restorePolicies,
    })
  }

  /**
   * Rewrite the resolved policy for the CURRENT route before the engine prices
   * the request. `modelPolicies` is read through `resolveTargetPolicy` on every
   * call, so swapping the array is enough — no engine internals are patched.
   *
   * Recomputed every step (the window lookup is cached per route, the arithmetic
   * is free) because a route's reserved completion tokens can change between
   * requests: a request that reserves more leaves less room for the budget.
   *
   * The entry this plugin writes is a MERGE over the route's original exact
   * policy: only `thresholdRatio` and `retainTokens` are ours, and `retainRatio`
   * is dropped because the engine rejects an entry carrying both retention
   * forms. Everything else (summarizationProvider/Model, headroomTokens,
   * maxTokens, retries) is preserved. The "only lower" comparison uses the
   * route's EFFECTIVE ratio, not the global one: a route already ticking at
   * 0.2 must not be raised to the plugin's ratio just because the global
   * default is higher.
   */
  const retune = async (agent, signal, header) => {
    if (!Array.isArray(engine.config.modelPolicies)) return undefined
    const target = targetOf(agent, header)
    if (target === undefined) return undefined
    const routeInfo = await routeInfoFor(target, signal)
    if (routeInfo === undefined || signal?.aborted || sharedState.owner !== owner) return undefined
    const meta = { target, routeInfo }
    const window = routeInfo.contextWindow
    // Another pressure check or an external edit can replace the array during
    // lookup. Read the live array and merge into it without another await.
    const existing = engine.config.modelPolicies
    if (!Array.isArray(existing)) return meta
    const key = `${target.provider}\u0000${target.model}`
    const sameRoute = (entry) => entry?.provider === target.provider && entry?.model === target.model
    const current = existing.find(sameRoute)
    if (!originals.has(key)) {
      originals.set(key, {
        existed: current !== undefined,
        thresholdRatio: current?.thresholdRatio,
        retainTokens: current?.retainTokens,
        retainRatio: current?.retainRatio,
        headroomTokens: current?.headroomTokens,
      })
    }
    const original = originals.get(key)
    const last = applied.get(key)
    // If the route's threshold no longer equals what this plugin wrote, an
    // external change owns it now: use the live value as the "only lower" base.
    const liveRatio = Number.isFinite(current?.thresholdRatio) && current.thresholdRatio > 0
      && (last === undefined || current.thresholdRatio !== last.thresholdRatio)
      ? current.thresholdRatio
      : undefined
    const originalRatio = Number.isFinite(original.thresholdRatio) && original.thresholdRatio > 0
      ? original.thresholdRatio
      : undefined
    const base = {
      thresholdRatio: liveRatio ?? originalRatio ?? engine.config.thresholdRatio,
      headroomTokens: Number.isSafeInteger(current?.headroomTokens) && current.headroomTokens >= 0
        ? current.headroomTokens
        : Number.isSafeInteger(original.headroomTokens) && original.headroomTokens >= 0
          ? original.headroomTokens
          : engine.config.headroomTokens,
    }
    const reservedMaxTokens = Number.isSafeInteger(target.maxTokens) && target.maxTokens >= 0
      ? target.maxTokens
      : routeInfo.defaultMaxTokens
    const policy = policyFor(options, window, reservedMaxTokens, base)
    if (policy === undefined) {
      // The route's own effective trigger is already at or below the budget.
      // Nothing was written → leave it alone; otherwise undo only our fields.
      if (!applied.has(key)) {
        originals.delete(key)
        return meta
      }
      undoRoute(key)
      return meta
    }
    // A cached decision is only valid while the live entry still carries the
    // exact values this plugin wrote. An external edit to either field means
    // the next pressure check must retake the route, not trust `applied`.
    const stillOurs = last !== undefined
      && current !== undefined
      && current.thresholdRatio === last.thresholdRatio
      && current.retainTokens === last.retainTokens
    if (stillOurs && last.thresholdRatio === policy.thresholdRatio && last.retainTokens === policy.retainTokens) return meta
    // If an external caller edited a field since our last write, refresh that
    // field's pre-mutation snapshot before retaking ownership so a later undo
    // restores the external edit instead of clobbering it with an older snapshot.
    if (last !== undefined && current !== undefined) {
      if (current.thresholdRatio !== last.thresholdRatio) {
        original.thresholdRatio = current.thresholdRatio
        original.existed = true
      }
      if (current.retainTokens !== last.retainTokens) {
        original.retainTokens = current.retainTokens
        original.retainRatio = current.retainRatio
        original.existed = true
      }
    }
    // Merge over the CURRENT entry, not the stale snapshot: external edits to
    // summarization/retries made since the plugin wrote are preserved.
    const next = {
      ...(current ?? {}),
      provider: target.provider,
      model: target.model,
      thresholdRatio: policy.thresholdRatio,
      retainTokens: policy.retainTokens,
    }
    delete next.retainRatio
    applied.set(key, { thresholdRatio: next.thresholdRatio, retainTokens: next.retainTokens })
    const modelPolicies = []
    let placed = false
    for (const entry of existing) {
      if (!placed && sameRoute(entry)) {
        modelPolicies.push(next)
        placed = true
      } else {
        modelPolicies.push(entry)
      }
    }
    if (!placed) modelPolicies.unshift(next)
    engine.config = { ...engine.config, modelPolicies }
    return meta
  }

  /**
   * Undo the fields this plugin still owns for one route. A field changed by a
   * later external edit is left alone; other external fields are always kept.
   */
  const undoRoute = (key) => {
    const last = applied.get(key)
    if (last === undefined) return
    const existing = engine.config.modelPolicies
    if (!Array.isArray(existing)) {
      applied.delete(key)
      originals.delete(key)
      return
    }
    const separator = key.indexOf('\u0000')
    const provider = key.slice(0, separator)
    const model = key.slice(separator + 1)
    const index = existing.findIndex((entry) => entry?.provider === provider && entry?.model === model)
    const original = originals.get(key) ?? {}
    applied.delete(key)
    originals.delete(key)
    // The route entry was removed externally; our fields went with it.
    if (index < 0) return
    const current = existing[index]
    const next = { ...current }
    let owned = false
    if (current.thresholdRatio === last.thresholdRatio) {
      if (original.thresholdRatio === undefined) delete next.thresholdRatio
      else next.thresholdRatio = original.thresholdRatio
      owned = true
    }
    if (current.retainTokens === last.retainTokens) {
      delete next.retainTokens
      if (original.retainTokens !== undefined) next.retainTokens = original.retainTokens
      else if (original.retainRatio !== undefined) next.retainRatio = original.retainRatio
      owned = true
    }
    // Every field we wrote was replaced externally: keep the external entry.
    if (!owned) return
    const copy = existing.slice()
    const remaining = Object.keys(next).filter((field) => field !== 'provider' && field !== 'model')
    if (!original.existed && remaining.length === 0) copy.splice(index, 1)
    else copy[index] = next
    engine.config = { ...engine.config, modelPolicies: copy }
  }

  /** Undo every field this plugin still owns (used on disposal). */
  const restorePolicies = () => {
    if (sharedState.owner !== owner) return
    sharedState.owner = null
    for (const key of [...applied.keys()]) undoRoute(key)
    applied.clear()
    originals.clear()
  }

  const shouldSkipPhantomPressure = (agent, header, signal, meta) => {
    if (!meta || signal?.aborted) return false
    const effectiveThreshold = resolvedThresholdTokens(engine.config, meta.target, meta.routeInfo)
    if (effectiveThreshold === undefined || effectiveThreshold <= 0) return false
    const meter = ctx.get?.('tokenMeter')
    const session = agent?.session
    if (typeof meter?.measure !== 'function' || session === undefined) return false
    const effectiveHeader = header ?? session.requestHeader?.()
    if (effectiveHeader === undefined) return false
    const measurement = meter.measure(session, effectiveHeader)
    if (!Number.isFinite(measurement?.totalTokens) || measurement.totalTokens < effectiveThreshold) return false
    const pressure = effectivePressureFor(session, effectiveHeader, measurement)
    if (pressure === undefined) return false
    return pressure.effectiveTokens < effectiveThreshold
  }

  // Wrap the method that actually prices a request, not only the pre-step
  // entry point: the host's model-switch check calls `compactPressure` with
  // the PROPOSED header directly (`dsh-compaction-basic`: agent/request →
  // this.compactPressure(agent, header, signal, true)). Wrapping
  // `compactIfNeeded` alone left model switches on the route's original ratio.
  // Overflow recovery never reaches this method, so it keeps its own policy.
  replace('compactPressure', original => async (agent, header, signal, requireBelowThreshold) => {
    let meta
    try {
      meta = await retune(agent, signal, header)
    } catch (error) {
      // A tuning failure must never stop compaction from running: the engine's
      // own threshold is still in force, so fall through to the original.
      ctx.logger?.warn?.(`${name}: could not resolve the routed context window: ${String(error?.message ?? error)}`)
    }
    if (!requireBelowThreshold && meta !== undefined && sharedState.owner === owner) {
      try {
        if (shouldSkipPhantomPressure(agent, header, signal, meta)) return null
      } catch (error) {
        ctx.logger?.warn?.(`${name}: real-pressure gate check failed, falling back to native compaction: ${String(error?.message ?? error)}`)
      }
    }
    return original(agent, header, signal, requireBelowThreshold)
  })
}
