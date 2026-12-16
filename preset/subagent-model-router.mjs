/**
 * 20261129-opt5 — Subagent model selection adoption, multi-model priority failover,
 * preset-level reasoningEffort selection, and adversarial hardening for LEAN.
 *
 * Why this exists:
 *  1. Host `dsh-tool-subagent` separates `defaultModel` ("子智能体默认模型") from
 *     `allowedModels` ("Agent 可选择的模型"). When the user enables model selection
 *     and checks models in `allowedModels` without setting `defaultModel`, every
 *     omitted `subagent(...)` call silently inherits the parent agent's model (which
 *     may have strict concurrency limits like `gateway_concurrency_limit`).
 *  2. Host `defaultModel` only accepts a single route and has no priority fallback or
 *     automatic failover when a route is unavailable, rate-limited, or concurrency-capped.
 *  3. `dsh-llm-pi-ai` classifies `gateway_concurrency_limit` as non-retryable
 *     `PI_AI_ERROR`, so parallel subagents fail immediately instead of failing over.
 *  4. Host `subagent-model-selection-settings` has no `reasoningEffort` field, so every
 *     selected subagent model falls back to adapter default unless explicitly set.
 *
 * opt5 adversarial hardening (pure preset-layer, zero host ASAR patching, alpha.1 + alpha.3 safe):
 *  - Single-shot `next()` inside `tools/execute` waterfall (never triggers Cordis
 *    `next() called multiple times` on pre-creation route errors).
 *  - Detached refcounted shared preflight probes (Caller 1 abort never poisons Caller 2;
 *    sole-waiter abort cancels probe cleanly without unhandled rejections).
 *  - Lazy preflight (stops at first healthy candidate) + cached validated efforts + persistent
 *    model capabilities (`reasoning`, `contextWindow`) invalidated only on `llm/adapters-updated`.
 *  - Authorization-first explicit handling (true no-op when disabled; never preflights
 *    unauthorized explicit routes; bounded LRU caches).
 *  - Label- and source-aware ticket correlation (`subagent/descriptor` label matching,
 *    `source === 'startup'` guard against cold-resume ticket theft, no wildcard tickets on
 *    invalid partial args, workflow/programmatic pinned route preservation).
 *  - Turn-agnostic uncommitted message recovery preserving multimodal content blocks,
 *    avoiding duplication after `preStep` `returnClaims()`, and preventing nested failover banners.
 *  - Strict teardown/cancel guard (`lifetimeSignal`, `lastTurnSignal`, `subagent/end`, fiber state)
 *    preventing child resurrection during `finishDisposal`.
 *  - Context-window-aware mid-task failover + transient `MODEL_SWITCH_COMPACTION_FAILED` recovery,
 *    hardened error classification (synced overflow patterns, HTTP-400 false-positive protection,
 *    expanded transport/DNS/proxy coverage), no runtime ping-pong into cooling/quota-auth routes,
 *    and adapter-default parent `reasoningEffort` inheritance via `requestHeader`.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'lean-subagent-model-router'
export const inject = []

export const EFFORT_LADDER = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const KNOWN_EFFORT_SUFFIXES = new Set([...EFFORT_LADDER, 'inherit'])

const DEFAULT_CONFIG = Object.freeze({
  routeFork: true,
  policyFile: undefined,
  overrideDefaultPriority: false,
  priorityOrder: [],
  modelReasoningEfforts: Object.freeze(Object.create(null)),
  defaultReasoningEffort: undefined,
  readonlyReasoningEffort: undefined,
  applyReasoningEffortToExplicit: true,
  failoverExplicitRoute: false,
  fallbackToParentOnPreflightExhausted: false,
  maxFailoversPerChild: 6,
  rateLimitCooldownMs: 45_000,
  quotaCooldownMs: 300_000,
  transientCooldownMs: 30_000,
  maxCooldownMs: 300_000,
  minRetryAfterMs: 10_000,
  maxRetryAfterMs: 180_000,
  preflightOkTtlMs: 30_000,
  preflightErrorTtlMs: 60_000,
  preflightTimeoutMs: 15_000,
  maxCacheEntries: 256,
})

const NON_FAILOVER_CODES = new Set([
  'ABORTED',
  'CONTEXT_WINDOW_EXCEEDED',
  'IMAGE_OFFLOAD_REQUIRED',
  'CONTENT_REFUSED',
  'INVALID_TOOL_ARGUMENTS',
  'UNSUPPORTED_CONTENT',
  'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT',
])

const QUOTA_AUTH_UNAVAILABLE_CODES = new Set([
  'QUOTA',
  'ACCOUNT_QUOTA',
  'ACCOUNT_SIGN_IN_REQUIRED',
  'ACCOUNT_TOKEN_INVALID',
  'AUTH',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
  'MODEL_UNSUPPORTED',
  'INVALID_CONFIG',
  'DISCOVERY_FAILED',
  'CLIENT_UPGRADE_REQUIRED',
  'MODEL_UNAVAILABLE',
])

const TRANSIENT_CODES = new Set([
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'STREAM_CLOSED',
  'EMPTY_RESPONSE',
  'MALFORMED_RESPONSE',
  'INVALID_RESPONSE',
])

const PRE_CREATE_ROUTE_ERROR_CODES = new Set([
  'NO_ADAPTER',
  'UNKNOWN_MODEL',
  'MODEL_UNAVAILABLE',
  'MODEL_UNSUPPORTED',
  'INVALID_CONFIG',
  'MISSING_CREDENTIAL',
  'INVALID_CREDENTIAL',
  'DISCOVERY_FAILED',
])

// Synced with @deepseek-ai/dsh-llm `isContextWindowExceededError`.
const STRUCTURED_CONTEXT_OVERFLOW_RE = /(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit(?:[\s_-]exceeded)?)(?:$|[^a-z0-9])/i
const MAX_CONTEXT_OVERFLOW_RE = /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i
const TOO_LARGE_FOR_CONTEXT_RE = /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/i
const TOO_LARGE_FOR_MODEL_RE = /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i
const EXCEEDS_MODEL_CONTEXT_RE = /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i

const MODEL_UNAVAILABLE_ON_400_RE = /(?:\bmodel[\s_-]+(?:not[\s_-]+found|does\s+not\s+exist|is\s+not\s+supported|unsupported)\b|\bno\s+adapter\s+registered\b)/i

const CONCURRENCY_OR_RATE_LIMIT_RE = /(?:gateway_concurrency_limit|concurrency[\s_-]+limit|too\s+many\s+concurrent|concurrent\s+requests?|rate[\s_-]?limit|too\s+many\s+requests|(?:^|(?:http|status|code|error)[\s:/=]+)429\b|\b429\s+too\s+many\b|overloaded|capacity[\s_-]*(?:exceeded|limit|exhausted)|server[\s_-]+busy|try\s+again\s+later)/i

const QUOTA_OR_AUTH_OR_MODEL_RE = /(?:\binsufficient[\s_-]+(?:quota|balance|credits?)\b|\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b|\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b|\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b|\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b|\bmodel[\s_-]+(?:not[\s_-]+found|does\s+not\s+exist)\b|\bno\s+adapter\s+registered\b|\binvalid[\s_-]+api[\s_-]+key\b|\bauthentication[\s_-]+(?:failed|error)\b|\bapi[\s_-]+key[\s_-]+(?:invalid|expired|missing|revoked)\b|\baccess[\s_-]+denied\b|\bunauthorized\b|\bforbidden\b|(?:^|(?:http|status|code|error)[\s:/=]+)40[123]\b|\b401\s+unauthorized\b|\b402\s+payment\b|\b403\s+forbidden\b|(?:(?:http|status|code)[\s:/=]+404\b|\b404\s+(?:not\s+found|page\s+not\s+found)\b))/i

const TRANSIENT_UPSTREAM_RE = /(?:\bbad\s+gateway\b|\bservice\s+unavailable\b|\bgateway\s+timeout\b|\binternal\s+server\s+error\b|(?:^|(?:http|status|code|error)[\s:/=]+)50[0234]\b|\b50[0234]\s+(?:internal|bad|service|gateway)\b|\beconnreset\b|\beconnrefused\b|\betimedout\b|\benotfound\b|\beai_again\b|\bepipe\b|\beconnaborted\b|\behostunreach\b|\benetunreach\b|socket\s+hang\s+up|fetch\s+failed|connection\s+error|other\s+side\s+closed|premature\s+close|\btimed\s+out\b|upstream[\s_-]+(?:error|timeout|timed\s+out|unavailable|failed|failure|closed|reset|disconnect(?:ed)?|5\d\d)|stream\s+(?:ended|closed)\s+(?:before|unexpectedly)|stream\s+(?:was\s+)?interrupted(?:\s+before\s+it\s+completed)?|模型流在未完成前被中断|provider\s+finish_reason\s*:\s*(?:error|network_error)|\bempty\s+response\b)/i

const FAILOVER_BANNER_PREFIX_RE = /^\[subagent model failover:[^\]]*\]\s*/

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

const READONLY_TASK_HINT_RE = /(?:\b(?:read[- ]?only|research|explore|inventory|survey|locate|find files)\b|只读|仅读|不修改|不要修改|不要改|探索|调研|盘点|搜集|梳理)/i
const NEGATED_WRITE_RE = /(?:\b(?:do not|don't|never|without|no)\s+(?:edit|write|modify|fix|change|create|delete|patch)\w*\b|(?:不要|禁止|切勿|勿|不可|不得|无需|不)(?:修改|改写|改动|编辑|写入|新建|删除|改))/gi
const MUTATING_OR_DEEP_TASK_RE = /(?:\b(?:edit|write|modify|fix|implement|refactor|patch|create|delete|red[- ]?team|security audit|deep audit)\b|修改|修复|实现|重构|编写|写入|新建|删除|红队|深度审查|漏洞审计)/i

/** Conservative classifier: true only for explicitly read-only exploration subagents. */
export function isReadOnlySubagentTask(args) {
  if (!args || typeof args !== 'object') return false
  const sandboxReadOnly = args.sandbox === 'read-only' || args.mode === 'read-only'
  const text = [args.description, args.prompt].filter(v => typeof v === 'string' && v.length > 0).join('\n')
  // 深度审查/审计即使跑在只读沙箱里也需要完整推理，不能当成简单探索任务。
  if (text) {
    const stripped = text.replace(NEGATED_WRITE_RE, ' ')
    if (MUTATING_OR_DEEP_TASK_RE.test(stripped)) return false
  }
  if (sandboxReadOnly) return true
  if (!text) return false
  return READONLY_TASK_HINT_RE.test(text)
}

/** Cap a requested reasoning effort downward along EFFORT_LADDER (never raises). */
export function capEffortLevel(requested, cap) {
  if (!nonEmpty(requested) || !nonEmpty(cap)) return requested
  const reqIdx = EFFORT_LADDER.indexOf(requested)
  const capIdx = EFFORT_LADDER.indexOf(cap)
  if (reqIdx < 0 || capIdx < 0) return requested
  return reqIdx > capIdx ? cap : requested
}

const normalizeEffortValue = value => {
  if (!nonEmpty(value)) return undefined
  const trimmed = value.trim()
  const lower = trimmed.toLowerCase()
  return KNOWN_EFFORT_SUFFIXES.has(lower) ? lower : trimmed
}

function isContextOverflowMessage(message) {
  if (!nonEmpty(message)) return false
  return STRUCTURED_CONTEXT_OVERFLOW_RE.test(message)
    || MAX_CONTEXT_OVERFLOW_RE.test(message)
    || TOO_LARGE_FOR_CONTEXT_RE.test(message)
    || TOO_LARGE_FOR_MODEL_RE.test(message)
    || EXCEEDS_MODEL_CONTEXT_RE.test(message)
}

function isAbortLike(error, signal) {
  return Boolean(signal?.aborted || error?.code === 'ABORTED' || error?.name === 'AbortError')
}

function abortErrorOf(signal) {
  if (signal?.reason !== undefined) return signal.reason
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  error.code = 'ABORTED'
  return error
}

function raceWithAbort(promise, signal, onAbortCallback) {
  if (!signal) return promise
  if (signal.aborted) {
    onAbortCallback?.()
    return Promise.reject(abortErrorOf(signal))
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      onAbortCallback?.()
      reject(abortErrorOf(signal))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function boundedSet(map, key, value, maxSize) {
  const limit = Math.max(16, maxSize)
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

export function routeKey(route) {
  return `${route.provider}\0${route.model}`
}

export function routeLabel(route) {
  return `${route.provider}/${route.model}`
}

/**
 * Parse a priority entry (`"provider/model"`, `"provider/model@effort"`, or
 * `{ provider, model, reasoningEffort? }`).
 * Splits on the FIRST `/` so model ids containing `/` stay intact, and only
 * strips a trailing `@<effort>` when `<effort>` is a known thinking-level token
 * (so dated ids like `model@20241022` are never altered).
 */
export function parsePriorityEntry(entry) {
  if (typeof entry === 'string') {
    const trimmed = entry.trim()
    const slash = trimmed.indexOf('/')
    if (slash <= 0 || slash === trimmed.length - 1) return undefined
    const provider = trimmed.slice(0, slash).trim()
    let model = trimmed.slice(slash + 1).trim()
    let reasoningEffort
    const at = model.lastIndexOf('@')
    if (at > 0 && at < model.length - 1) {
      const candidate = model.slice(at + 1).trim().toLowerCase()
      if (KNOWN_EFFORT_SUFFIXES.has(candidate)) {
        reasoningEffort = candidate
        model = model.slice(0, at).trim()
      }
    }
    if (provider.length === 0 || model.length === 0) return undefined
    return {
      provider,
      model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
  }
  if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
    if (nonEmpty(entry.provider) && nonEmpty(entry.model)) {
      const effort = normalizeEffortValue(entry.reasoningEffort ?? entry.reasoning_effort)
      return {
        provider: entry.provider.trim(),
        model: entry.model.trim(),
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      }
    }
  }
  return undefined
}

const normalizeRoute = route => {
  if (route === null || route === undefined || typeof route !== 'object' || Array.isArray(route)) return undefined
  if (!nonEmpty(route.provider) || !nonEmpty(route.model)) return undefined
  return { provider: route.provider.trim(), model: route.model.trim() }
}

/**
 * Build the deduplicated priority candidate chain from live Settings + optional priorityOrder.
 * When `overrideDefaultPriority` is true and `defaultRoute` is itself authorized in `allowedRoutes`
 * and explicitly positioned in `priorityOrder`, the full authorized set follows `priorityOrder`
 * (allowing the Subagent UI to reorder #1/#2/#3 freely without fighting host `defaultModel`).
 */
export function buildPriorityChain({ defaultRoute, allowedRoutes, priorityOrder = [], overrideDefaultPriority = false } = {}) {
  const normalizedDefault = normalizeRoute(defaultRoute)
  const defaultKey = normalizedDefault ? routeKey(normalizedDefault) : undefined

  const allowedList = []
  const allowedKeys = new Set()
  const allowedByKey = new Map()
  if (Array.isArray(allowedRoutes)) {
    for (const raw of allowedRoutes) {
      const route = normalizeRoute(raw)
      if (!route) continue
      const key = routeKey(route)
      if (allowedKeys.has(key)) continue
      allowedKeys.add(key)
      allowedList.push(route)
      allowedByKey.set(key, route)
    }
  }

  if (
    overrideDefaultPriority === true
    && Array.isArray(priorityOrder)
    && priorityOrder.length > 0
    && allowedList.length > 1
    && (defaultKey === undefined || allowedKeys.has(defaultKey))
  ) {
    const parsedKeys = priorityOrder.map(parsePriorityEntry).filter(Boolean).map(routeKey)
    if (defaultKey === undefined || parsedKeys.includes(defaultKey)) {
      const prioritized = []
      const used = new Set()
      for (const key of parsedKeys) {
        const match = allowedByKey.get(key)
        if (match && !used.has(key)) {
          used.add(key)
          prioritized.push(match)
        }
      }
      for (const route of allowedList) {
        const key = routeKey(route)
        if (!used.has(key)) prioritized.push(route)
      }
      return { routes: prioritized, defaultKey, allowedKeys }
    }
  }

  const remaining = []
  const remainingByKey = new Map()
  for (const route of allowedList) {
    const key = routeKey(route)
    if (key === defaultKey) continue
    remaining.push(route)
    remainingByKey.set(key, route)
  }

  let orderedRemaining = remaining
  if (Array.isArray(priorityOrder) && priorityOrder.length > 0 && remaining.length > 1) {
    const prioritized = []
    const used = new Set()
    for (const entry of priorityOrder) {
      const parsed = parsePriorityEntry(entry)
      if (!parsed) continue
      const key = routeKey(parsed)
      const match = remainingByKey.get(key)
      if (match && !used.has(key)) {
        used.add(key)
        prioritized.push(match)
      }
    }
    for (const route of remaining) {
      const key = routeKey(route)
      if (!used.has(key)) prioritized.push(route)
    }
    orderedRemaining = prioritized
  }

  const routes = normalizedDefault ? [normalizedDefault, ...orderedRemaining] : orderedRemaining
  return { routes, defaultKey, allowedKeys }
}

/**
 * Resolve the preset-configured reasoningEffort for one route.
 * Precedence:
 *  1. Inline `reasoningEffort` on matching `priorityOrder` entry
 *  2. Exact `"provider/model"` in `modelReasoningEfforts`
 *  3. Wildcard `"provider/*"` in `modelReasoningEfforts`
 *  4. `defaultReasoningEffort`
 * Special value `"inherit"` resolves to `parentReasoningEffort` (or undefined).
 */
export function resolveConfiguredEffort(route, {
  priorityOrder = [],
  modelReasoningEfforts = {},
  defaultReasoningEffort = undefined,
  parentReasoningEffort = undefined,
} = {}) {
  const normalized = normalizeRoute(route)
  if (!normalized) return undefined
  const targetKey = routeKey(normalized)
  let raw

  if (Array.isArray(priorityOrder)) {
    for (const entry of priorityOrder) {
      const parsed = parsePriorityEntry(entry)
      if (parsed && routeKey(parsed) === targetKey && parsed.reasoningEffort !== undefined) {
        raw = parsed.reasoningEffort
        break
      }
    }
  }

  if (raw === undefined && modelReasoningEfforts && typeof modelReasoningEfforts === 'object') {
    const exactLabel = routeLabel(normalized)
    const wildcardLabel = `${normalized.provider}/*`
    if (Object.hasOwn(modelReasoningEfforts, exactLabel)) {
      raw = normalizeEffortValue(modelReasoningEfforts[exactLabel])
    } else if (Object.hasOwn(modelReasoningEfforts, wildcardLabel)) {
      raw = normalizeEffortValue(modelReasoningEfforts[wildcardLabel])
    }
  }

  if (raw === undefined) {
    raw = normalizeEffortValue(defaultReasoningEffort)
  }

  if (raw === undefined) return undefined
  if (raw === 'inherit') return normalizeEffortValue(parentReasoningEffort)
  return raw
}

/**
 * Map a requested reasoning effort to a level supported by the target model's
 * advertised `reasoning.efforts`, preventing `UNSUPPORTED_REASONING_EFFORT`.
 */
export function resolveSupportedEffort(requestedEffort, reasoningMeta) {
  const requested = normalizeEffortValue(requestedEffort)
  if (requested === undefined || requested === 'inherit') return undefined
  if (!reasoningMeta || !Array.isArray(reasoningMeta.efforts) || reasoningMeta.efforts.length === 0) {
    return undefined
  }
  const supported = []
  for (const item of reasoningMeta.efforts) {
    const id = typeof item === 'string' ? item : item?.id
    if (nonEmpty(id)) supported.push(id.trim())
  }
  if (supported.length === 0) return undefined
  if (supported.includes(requested)) return requested

  const reqRank = EFFORT_LADDER.indexOf(requested)
  if (reqRank < 0) return undefined

  const ranked = supported
    .map(id => ({ id, rank: EFFORT_LADDER.indexOf(id) }))
    .filter(entry => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank)
  if (ranked.length === 0) return undefined

  let lowerOrEqual
  for (const entry of ranked) {
    if (entry.rank <= reqRank) lowerOrEqual = entry.id
  }
  if (lowerOrEqual !== undefined) return lowerOrEqual
  return ranked[0].id
}

function classifyMessageOnly(message, retryAfterMs) {
  if (isContextOverflowMessage(message)) return { eligible: false, category: 'none' }
  if (CONCURRENCY_OR_RATE_LIMIT_RE.test(message)) {
    return { eligible: true, category: 'rate-limit', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
  }
  if (QUOTA_OR_AUTH_OR_MODEL_RE.test(message)) {
    return { eligible: true, category: 'quota-auth' }
  }
  if (TRANSIENT_UPSTREAM_RE.test(message)) {
    return { eligible: true, category: 'transient' }
  }
  return { eligible: false, category: 'none' }
}

/**
 * Classify an LLM failure to decide whether subagent failover + cooldown should trigger.
 */
export function classifyFailoverError(failure) {
  if (failure === undefined || failure === null) return { eligible: false, category: 'none' }
  const code = typeof failure === 'object' ? (failure.code ?? failure.info?.code) : undefined
  const status = typeof failure === 'object' && Number.isInteger(failure.status) ? failure.status : undefined
  const retryAfterMs = typeof failure === 'object' && Number.isFinite(failure.providerRetryAfterMs) && failure.providerRetryAfterMs > 0
    ? failure.providerRetryAfterMs
    : undefined
  const message = typeof failure === 'string'
    ? failure
    : typeof failure === 'object' && typeof failure.message === 'string'
      ? failure.message
      : ''

  if (typeof code === 'string' && NON_FAILOVER_CODES.has(code)) {
    return { eligible: false, category: 'none' }
  }
  if (isContextOverflowMessage(message)) {
    return { eligible: false, category: 'none' }
  }

  // Compaction during model switch runs against the previously active (failing) route:
  // allow failover only when its underlying failure was rate-limit, quota/auth, or transient.
  if (code === 'MODEL_SWITCH_COMPACTION_FAILED') {
    const cause = typeof failure === 'object' ? failure.cause : undefined
    if (cause !== undefined && cause !== null && cause !== failure) {
      const fromCause = classifyFailoverError(cause)
      if (fromCause.eligible) return fromCause
    }
    return classifyMessageOnly(message, retryAfterMs)
  }

  // HTTP 400 / INVALID_REQUEST is a request-shape defect (not a route failure) unless
  // the upstream explicitly reports that the model id itself is missing or unsupported.
  if (code === 'INVALID_REQUEST' || status === 400) {
    if (MODEL_UNAVAILABLE_ON_400_RE.test(message)) {
      return { eligible: true, category: 'quota-auth' }
    }
    return { eligible: false, category: 'none' }
  }

  if (code === 'RATE_LIMIT' || status === 429 || CONCURRENCY_OR_RATE_LIMIT_RE.test(message)) {
    return { eligible: true, category: 'rate-limit', ...(retryAfterMs === undefined ? {} : { retryAfterMs }) }
  }

  if (
    (typeof code === 'string' && QUOTA_AUTH_UNAVAILABLE_CODES.has(code))
    || status === 401 || status === 402 || status === 403 || status === 404
    || QUOTA_OR_AUTH_OR_MODEL_RE.test(message)
  ) {
    return { eligible: true, category: 'quota-auth' }
  }

  if (
    (typeof code === 'string' && TRANSIENT_CODES.has(code))
    || (status !== undefined && status >= 500 && status <= 599)
    || ((code === 'PI_AI_ERROR' || code === 'UNKNOWN' || code === undefined) && TRANSIENT_UPSTREAM_RE.test(message))
  ) {
    return { eligible: true, category: 'transient' }
  }

  return { eligible: false, category: 'none' }
}

export function normalizeConfig(raw = {}, logger = undefined) {
  const cfg = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const posInt = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback
  const posNum = (value, fallback) => Number.isFinite(value) && value > 0 ? value : fallback
  const modelReasoningEfforts = Object.create(null)
  const unknownEfforts = []
  if (cfg.modelReasoningEfforts && typeof cfg.modelReasoningEfforts === 'object' && !Array.isArray(cfg.modelReasoningEfforts)) {
    for (const [key, value] of Object.entries(cfg.modelReasoningEfforts)) {
      const k = typeof key === 'string' ? key.trim() : ''
      const v = normalizeEffortValue(value)
      if (k.length > 0 && v !== undefined) {
        modelReasoningEfforts[k] = v
        if (!KNOWN_EFFORT_SUFFIXES.has(v)) unknownEfforts.push(`modelReasoningEfforts["${k}"]="${v}"`)
      }
    }
  }
  const defaultReasoningEffort = normalizeEffortValue(cfg.defaultReasoningEffort)
  if (defaultReasoningEffort !== undefined && !KNOWN_EFFORT_SUFFIXES.has(defaultReasoningEffort)) {
    unknownEfforts.push(`defaultReasoningEffort="${defaultReasoningEffort}"`)
  }
  const readonlyReasoningEffort = normalizeEffortValue(cfg.readonlyReasoningEffort)
  if (readonlyReasoningEffort !== undefined && !KNOWN_EFFORT_SUFFIXES.has(readonlyReasoningEffort)) {
    unknownEfforts.push(`readonlyReasoningEffort="${readonlyReasoningEffort}"`)
  }
  if (Array.isArray(cfg.priorityOrder)) {
    for (const entry of cfg.priorityOrder) {
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const eff = normalizeEffortValue(entry.reasoningEffort ?? entry.reasoning_effort)
        if (eff !== undefined && !KNOWN_EFFORT_SUFFIXES.has(eff)) {
          unknownEfforts.push(`priorityOrder[${entry.provider}/${entry.model}]="${eff}"`)
        }
      }
    }
  }
  if (unknownEfforts.length > 0) {
    logger?.warn?.(`${name}: unrecognized reasoningEffort token(s): ${unknownEfforts.join(', ')} (known: ${[...KNOWN_EFFORT_SUFFIXES].join(', ')})`)
  }
  const expandPolicyPath = value => {
    if (!nonEmpty(value)) return undefined
    const trimmed = value.trim()
    if (trimmed === '~') return homedir()
    if (trimmed.startsWith('~/')) return join(homedir(), trimmed.slice(2))
    return trimmed
  }
  return {
    routeFork: typeof cfg.routeFork === 'boolean' ? cfg.routeFork : DEFAULT_CONFIG.routeFork,
    policyFile: expandPolicyPath(cfg.policyFile),
    overrideDefaultPriority: typeof cfg.overrideDefaultPriority === 'boolean'
      ? cfg.overrideDefaultPriority
      : DEFAULT_CONFIG.overrideDefaultPriority,
    priorityOrder: Array.isArray(cfg.priorityOrder) ? cfg.priorityOrder : DEFAULT_CONFIG.priorityOrder,
    modelReasoningEfforts,
    defaultReasoningEffort,
    readonlyReasoningEffort,
    applyReasoningEffortToExplicit: typeof cfg.applyReasoningEffortToExplicit === 'boolean'
      ? cfg.applyReasoningEffortToExplicit
      : DEFAULT_CONFIG.applyReasoningEffortToExplicit,
    failoverExplicitRoute: typeof cfg.failoverExplicitRoute === 'boolean' ? cfg.failoverExplicitRoute : DEFAULT_CONFIG.failoverExplicitRoute,
    fallbackToParentOnPreflightExhausted: typeof cfg.fallbackToParentOnPreflightExhausted === 'boolean'
      ? cfg.fallbackToParentOnPreflightExhausted
      : DEFAULT_CONFIG.fallbackToParentOnPreflightExhausted,
    maxFailoversPerChild: posInt(cfg.maxFailoversPerChild, DEFAULT_CONFIG.maxFailoversPerChild),
    rateLimitCooldownMs: posNum(cfg.rateLimitCooldownMs, DEFAULT_CONFIG.rateLimitCooldownMs),
    quotaCooldownMs: posNum(cfg.quotaCooldownMs, DEFAULT_CONFIG.quotaCooldownMs),
    transientCooldownMs: posNum(cfg.transientCooldownMs, DEFAULT_CONFIG.transientCooldownMs),
    maxCooldownMs: posNum(cfg.maxCooldownMs, DEFAULT_CONFIG.maxCooldownMs),
    minRetryAfterMs: posNum(cfg.minRetryAfterMs, DEFAULT_CONFIG.minRetryAfterMs),
    maxRetryAfterMs: posNum(cfg.maxRetryAfterMs, DEFAULT_CONFIG.maxRetryAfterMs),
    preflightOkTtlMs: posNum(cfg.preflightOkTtlMs, DEFAULT_CONFIG.preflightOkTtlMs),
    preflightErrorTtlMs: posNum(cfg.preflightErrorTtlMs, DEFAULT_CONFIG.preflightErrorTtlMs),
    preflightTimeoutMs: posNum(cfg.preflightTimeoutMs, DEFAULT_CONFIG.preflightTimeoutMs),
    maxCacheEntries: Math.max(16, posInt(cfg.maxCacheEntries, DEFAULT_CONFIG.maxCacheEntries)),
    now: typeof cfg.now === 'function' ? cfg.now : () => Date.now(),
  }
}

export class RouteHealthTracker {
  constructor(config = {}) {
    this.config = normalizeConfig(config)
    this.entries = new Map()
    this.preflight = new Map()
    this.capabilities = new Map()
    this.preflightInFlight = new Map()
  }

  now() {
    return this.config.now()
  }

  recordFailure(route, classification, timestamp = this.now()) {
    if (!route?.provider || !route?.model || !classification?.eligible) return
    const key = routeKey(route)
    const prev = this.entries.get(key)
    const stillDegraded = prev !== undefined && (prev.cooldownUntil > timestamp || (timestamp - prev.lastFailureAt) <= this.config.maxCooldownMs)
    const consecutiveFailures = stillDegraded ? prev.consecutiveFailures + 1 : 1

    let baseMs
    if (classification.category === 'rate-limit') {
      baseMs = classification.retryAfterMs !== undefined
        ? Math.min(this.config.maxRetryAfterMs, Math.max(this.config.minRetryAfterMs, classification.retryAfterMs))
        : this.config.rateLimitCooldownMs
    } else if (classification.category === 'quota-auth') {
      baseMs = this.config.quotaCooldownMs
    } else {
      baseMs = this.config.transientCooldownMs
    }

    const multiplier = classification.category === 'quota-auth'
      ? 1
      : Math.min(4, 2 ** Math.min(consecutiveFailures - 1, 2))
    const cooldownMs = Math.min(this.config.maxCooldownMs, baseMs * multiplier)

    boundedSet(this.entries, key, {
      cooldownUntil: timestamp + cooldownMs,
      lastFailureAt: timestamp,
      consecutiveFailures,
      lastCategory: classification.category,
    }, this.config.maxCacheEntries)
  }

  recordSuccess(route, attemptStartedAt = this.now(), timestamp = this.now()) {
    if (!route?.provider || !route?.model) return
    const key = routeKey(route)
    const entry = this.entries.get(key)
    if (!entry) return
    if (attemptStartedAt >= entry.lastFailureAt || timestamp >= entry.cooldownUntil) {
      this.entries.delete(key)
    }
  }

  cooldownRemainingMs(route, timestamp = this.now()) {
    const entry = this.entries.get(routeKey(route))
    if (!entry) return 0
    return Math.max(0, entry.cooldownUntil - timestamp)
  }

  isCooling(route, timestamp = this.now()) {
    return this.cooldownRemainingMs(route, timestamp) > 0
  }

  entryFor(route, timestamp = this.now()) {
    if (!route?.provider || !route?.model) return undefined
    const entry = this.entries.get(routeKey(route))
    if (!entry || entry.cooldownUntil <= timestamp) return undefined
    return entry
  }

  orderCandidates(routes, timestamp = this.now(), excludeKeys = undefined) {
    const healthy = []
    const coolingSoft = []
    const coolingHard = []
    for (let index = 0; index < routes.length; index++) {
      const route = routes[index]
      const key = routeKey(route)
      if (excludeKeys?.has(key)) continue
      const entry = this.entries.get(key)
      if (entry && entry.cooldownUntil > timestamp) {
        const item = { route, cooldownUntil: entry.cooldownUntil, category: entry.lastCategory, index }
        if (entry.lastCategory === 'quota-auth') coolingHard.push(item)
        else coolingSoft.push(item)
      } else {
        healthy.push(route)
      }
    }
    const byExpiry = (a, b) => (a.cooldownUntil - b.cooldownUntil) || (a.index - b.index)
    coolingSoft.sort(byExpiry)
    coolingHard.sort(byExpiry)
    const coolingRoutes = [...coolingSoft, ...coolingHard].map(item => item.route)
    return {
      healthy,
      cooling: coolingRoutes,
      ordered: [...healthy, ...coolingRoutes],
    }
  }

  /**
   * Select candidates for in-flight runtime failover:
   *  - Prefer healthy routes.
   *  - Never fail over into a `quota-auth` cooling route.
   *  - Avoid ping-ponging into an actively cooling route unless the current route
   *    itself failed with `quota-auth` (hard failure escaping to a soft-cooling route).
   *  - When `minContextWindow` is provided (mid-task failover), stably prefer routes
   *    whose known context window is >= `minContextWindow` (or unknown) before smaller-window routes.
   */
  orderRuntimeFailoverCandidates(routes, timestamp = this.now(), excludeKeys = undefined, currentRoute = undefined, minContextWindow = undefined) {
    const { healthy } = this.orderCandidates(routes, timestamp, excludeKeys)
    let candidates = healthy
    if (candidates.length === 0) {
      const currentEntry = this.entryFor(currentRoute, timestamp)
      if (currentEntry?.lastCategory === 'quota-auth') {
        const softCooling = []
        for (let index = 0; index < routes.length; index++) {
          const route = routes[index]
          const key = routeKey(route)
          if (excludeKeys?.has(key)) continue
          const entry = this.entries.get(key)
          if (entry && entry.cooldownUntil > timestamp && entry.lastCategory !== 'quota-auth') {
            softCooling.push({ route, cooldownUntil: entry.cooldownUntil, index })
          }
        }
        softCooling.sort((a, b) => (a.cooldownUntil - b.cooldownUntil) || (a.index - b.index))
        candidates = softCooling.map(item => item.route)
      }
    }
    if (minContextWindow !== undefined && candidates.length > 1) {
      const compatible = []
      const smaller = []
      for (const route of candidates) {
        const win = this.peekCapability(route)?.contextWindow
        if (win === undefined || win >= minContextWindow) compatible.push(route)
        else smaller.push(route)
      }
      return [...compatible, ...smaller]
    }
    return candidates
  }

  peekPreflightFailure(route, timestamp = this.now()) {
    const cached = this.preflight.get(routeKey(route))
    if (!cached || cached.ok) return undefined
    if (timestamp - cached.checkedAt >= this.config.preflightErrorTtlMs) {
      this.preflight.delete(routeKey(route))
      return undefined
    }
    return cached.error
  }

  peekCapability(route) {
    if (!route?.provider || !route?.model) return undefined
    return this.capabilities.get(routeKey(route))
  }

  peekPreflightReasoning(route, timestamp = this.now()) {
    const cap = this.peekCapability(route)
    if (cap !== undefined) return cap.reasoning
    const cached = this.preflight.get(routeKey(route))
    if (!cached || !cached.ok) return undefined
    if (timestamp - cached.checkedAt >= this.config.preflightOkTtlMs) return undefined
    return cached.reasoning
  }

  invalidatePreflight(route, { includeCapabilities = false } = {}) {
    if (route === undefined) {
      this.preflight.clear()
      if (includeCapabilities) this.capabilities.clear()
      return
    }
    const key = routeKey(route)
    this.preflight.delete(key)
    if (includeCapabilities) this.capabilities.delete(key)
  }

  async checkPreflight(llm, route, signal) {
    if (signal?.aborted) throw abortErrorOf(signal)
    if (!llm || typeof llm.resolveCallConfig !== 'function') {
      return { ok: true, reasoning: undefined, contextWindow: undefined, validatedEfforts: new Map() }
    }
    const key = routeKey(route)
    const ts = this.now()
    const cached = this.preflight.get(key)
    if (cached) {
      const ttl = cached.ok ? this.config.preflightOkTtlMs : this.config.preflightErrorTtlMs
      if (ts - cached.checkedAt < ttl) return cached
    }

    let flight = this.preflightInFlight.get(key)
    if (!flight) {
      const probeController = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        const err = new Error(`preflight timed out after ${this.config.preflightTimeoutMs}ms`)
        err.code = 'TIMEOUT'
        probeController.abort(err)
      }, this.config.preflightTimeoutMs)
      timer.unref?.()

      flight = {
        controller: probeController,
        waiters: 0,
        promise: null,
      }
      // 必须在启动探测前登记：同步抛错时 finally 会立即执行，事后登记会留下永久失败记录。
      this.preflightInFlight.set(key, flight)

      flight.promise = (async () => {
        try {
          await llm.resolveCallConfig({ provider: route.provider, model: route.model }, probeController.signal)
          let reasoning
          let contextWindow
          let hasModelInfo = false
          if (typeof llm.resolveModelInfo === 'function') {
            hasModelInfo = true
            try {
              const info = await llm.resolveModelInfo(route.provider, route.model, probeController.signal)
              reasoning = info?.reasoning
              const cw = info?.context?.contextWindow
              if (Number.isSafeInteger(cw) && cw > 0) contextWindow = cw
            } catch (infoError) {
              if (probeController.signal.aborted && !timedOut) throw infoError
              reasoning = undefined
            }
          }
          boundedSet(this.capabilities, key, { reasoning, contextWindow, hasModelInfo }, this.config.maxCacheEntries)
          const ok = {
            ok: true,
            checkedAt: this.now(),
            reasoning,
            contextWindow,
            validatedEfforts: new Map(),
          }
          boundedSet(this.preflight, key, ok, this.config.maxCacheEntries)
          return ok
        } catch (error) {
          if (probeController.signal.aborted && !timedOut) throw error
          const code = timedOut ? 'TIMEOUT' : error?.code
          const message = timedOut
            ? `preflight timed out after ${this.config.preflightTimeoutMs}ms`
            : (typeof error?.message === 'string' && error.message.length > 0 ? error.message : String(error))
          const fail = {
            ok: false,
            checkedAt: this.now(),
            code,
            error: message,
          }
          boundedSet(this.preflight, key, fail, this.config.maxCacheEntries)
          return fail
        } finally {
          clearTimeout(timer)
          if (this.preflightInFlight.get(key) === flight) this.preflightInFlight.delete(key)
        }
      })()

      // Prevent unhandled rejection if every caller aborts before settlement.
      flight.promise.catch(() => {})
    }

    flight.waiters += 1
    let released = false
    const release = (abortIfEmpty) => {
      if (released) return
      released = true
      flight.waiters = Math.max(0, flight.waiters - 1)
      if (abortIfEmpty && flight.waiters === 0) {
        flight.controller.abort(abortErrorOf(signal))
      }
    }

    try {
      const result = await raceWithAbort(flight.promise, signal, () => release(true))
      release(false)
      return result
    } catch (error) {
      release(isAbortLike(error, signal))
      throw error
    }
  }

  /**
   * Resolve and validate a requested reasoningEffort against the target model's
   * live capabilities. Caches the validated result on the preflight entry so repeated
   * spawns avoid extra `resolveCallConfig` round-trips, and degrades safely to a
   * supported level or `undefined` rather than throwing `UNSUPPORTED_REASONING_EFFORT`.
   */
  async resolveEffectiveEffort(llm, route, requestedEffort, signal) {
    const requested = normalizeEffortValue(requestedEffort)
    if (requested === undefined || requested === 'inherit') return undefined
    if (!llm) return requested

    const check = await this.checkPreflight(llm, route, signal)
    if (!check.ok) return undefined

    if (check.validatedEfforts instanceof Map && check.validatedEfforts.has(requested)) {
      return check.validatedEfforts.get(requested)
    }

    let effort
    if (check.reasoning !== undefined) {
      effort = resolveSupportedEffort(requested, check.reasoning)
    } else if (typeof llm.resolveModelInfo === 'function') {
      effort = undefined
    } else {
      effort = requested
    }

    if (effort !== undefined && typeof llm.resolveCallConfig === 'function') {
      try {
        await raceWithAbort(
          llm.resolveCallConfig({ provider: route.provider, model: route.model, reasoningEffort: effort }, signal),
          signal,
        )
      } catch (error) {
        if (isAbortLike(error, signal)) throw error
        if (error?.code === 'UNSUPPORTED_REASONING_EFFORT') effort = undefined
      }
    }

    if (check.validatedEfforts instanceof Map) {
      check.validatedEfforts.set(requested, effort)
    }
    return effort
  }

  clear() {
    this.entries.clear()
    this.preflight.clear()
    this.capabilities.clear()
    for (const flight of this.preflightInFlight.values()) {
      flight.controller.abort()
    }
    this.preflightInFlight.clear()
  }
}

function shortFailureReason(failure) {
  if (!failure) return 'model error'
  const code = typeof failure === 'object' ? (failure.code ?? failure.info?.code) : undefined
  const message = typeof failure === 'string'
    ? failure
    : typeof failure === 'object' && typeof failure.message === 'string'
      ? failure.message
      : ''
  const compact = message.replace(/\s+/g, ' ').trim()
  const base = code && compact && !compact.toLowerCase().includes(code.toLowerCase())
    ? `${code}: ${compact}`
    : compact || code || 'model error'
  return base.length <= 120 ? base : `${base.slice(0, 119)}…`
}

function boundSummary(text) {
  return text.length <= 120 ? text : `${text.slice(0, 119)}…`
}

function stripFailoverBanner(text) {
  let out = typeof text === 'string' ? text : ''
  while (FAILOVER_BANNER_PREFIX_RE.test(out)) {
    out = out.replace(FAILOVER_BANNER_PREFIX_RE, '')
  }
  return out.trim()
}

function cloneContentBlocksWithoutBanner(messages) {
  const blocks = []
  for (const message of messages) {
    if (!message || !Array.isArray(message.content)) continue
    let strippedFirstText = false
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') {
        const text = !strippedFirstText ? stripFailoverBanner(block.text) : block.text
        strippedFirstText = true
        if (text.length > 0) blocks.push(Object.freeze({ ...block, text }))
      } else {
        blocks.push(Object.freeze({ ...block }))
      }
    }
  }
  return blocks
}

function committedUserMessageIds(session) {
  const ids = new Set()
  if (!session || typeof session.snapshotEvents !== 'function') return ids
  const isOwn = typeof session.isOwnSeq === 'function' ? seq => session.isOwnSeq(seq) : () => true
  for (const event of session.snapshotEvents()) {
    if (event.type !== 'user/message' || !isOwn(event.seq)) continue
    const id = event.data?.id ?? event.data?.message?.id
    if (nonEmpty(id)) ids.add(id)
  }
  return ids
}

function sessionHasCommittedTask(session) {
  if (!session || typeof session.snapshotEvents !== 'function') return false
  const isOwn = typeof session.isOwnSeq === 'function' ? seq => session.isOwnSeq(seq) : () => true
  return session.snapshotEvents().some(event =>
    event.type === 'user/message'
    && isOwn(event.seq)
    && (event.data?.source?.kind ?? event.data?.message?.source?.kind) !== 'runtime-context',
  )
}

function sessionHasCommittedAssistant(session) {
  if (!session || typeof session.snapshotEvents !== 'function') return false
  const isOwn = typeof session.isOwnSeq === 'function' ? seq => session.isOwnSeq(seq) : () => true
  return session.snapshotEvents().some(event => event.type === 'assistant/message' && isOwn(event.seq))
}

function childDescriptorLabel(session) {
  if (!session || typeof session.snapshotEvents !== 'function') return undefined
  const isOwn = typeof session.isOwnSeq === 'function' ? seq => session.isOwnSeq(seq) : () => true
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event.type === 'subagent/descriptor' && isOwn(event.seq) && nonEmpty(event.data?.label)) {
      return event.data.label.trim()
    }
  }
  return undefined
}

function currentSelectionOf(agent, fallbackProvider) {
  const current = agent?.model?.current?.()
  const headerConfig = agent?.session?.requestHeader?.()?.config
  if (current?.provider && current?.model) {
    let reasoningEffort = current.reasoningEffort
    if (
      reasoningEffort === undefined
      && headerConfig?.provider === current.provider
      && headerConfig?.model === current.model
      && headerConfig?.reasoningEffort !== undefined
    ) {
      reasoningEffort = headerConfig.reasoningEffort
    }
    return {
      provider: current.provider,
      model: current.model,
      ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
    }
  }
  if (headerConfig?.provider && headerConfig?.model) {
    return {
      provider: headerConfig.provider,
      model: headerConfig.model,
      ...(headerConfig.reasoningEffort === undefined ? {} : { reasoningEffort: headerConfig.reasoningEffort }),
    }
  }
  const provider = fallbackProvider ?? agent?.options?.provider
  const model = agent?.options?.model
  const reasoningEffort = agent?.options?.reasoningEffort
  return provider && model
    ? { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
    : undefined
}

function currentRouteOf(agent, fallbackProvider) {
  const selection = currentSelectionOf(agent, fallbackProvider)
  return selection ? { provider: selection.provider, model: selection.model } : undefined
}

function readLiveChain(subagentModelSelection, priorityOrder, overrideDefaultPriority = false) {
  if (!subagentModelSelection) return { routes: [], defaultKey: undefined, allowedKeys: new Set() }
  let defaultRoute
  if (typeof subagentModelSelection.defaultRoute === 'function') {
    try { defaultRoute = subagentModelSelection.defaultRoute() } catch { defaultRoute = undefined }
  }
  let allowedRoutes
  let settingsError
  if (typeof subagentModelSelection.allowedRoutes === 'function') {
    try { allowedRoutes = subagentModelSelection.allowedRoutes() } catch (error) { settingsError = error }
  }
  const chain = buildPriorityChain({ defaultRoute, allowedRoutes, priorityOrder, overrideDefaultPriority })
  return { ...chain, settingsError }
}

function registeredProvidersOf(llm) {
  if (!llm || typeof llm.listProviders !== 'function') return undefined
  try {
    const list = llm.listProviders()
    if (!Array.isArray(list)) return undefined
    const set = new Set()
    for (const item of list) {
      const id = typeof item === 'string' ? item : item?.id
      if (nonEmpty(id)) set.add(id.trim())
    }
    return set
  } catch {
    return undefined
  }
}

function preCreateRouteError(result, thrown) {
  const code = thrown?.code ?? thrown?.info?.code ?? result?.error?.info?.code ?? result?.error?.code
  if (typeof code === 'string' && PRE_CREATE_ROUTE_ERROR_CODES.has(code)) return code
  return undefined
}

function makeToolErrorResult(message, code) {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
    error: {
      message,
      info: { name: 'SubagentModelRouterError', code },
    },
  }
}

function isAgentAbortedOrClosing(agent, state, agents) {
  if (!agent) return true
  if (state?.closed) return true
  if (agent.lifetimeSignal?.aborted) return true
  if (state?.lastTurnSignal?.aborted) return true
  if (agents !== undefined && agents.get(agent.id) !== agent) return true
  if (agent.ctx?.fiber?.state !== undefined && agent.ctx.fiber.state !== 2) return true
  return false
}

export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig, ctx.logger)
  const health = new RouteHealthTracker(config)

  // Pending delegations in flight inside `tools/execute`, matched to `agent/created` by (parentId, chosenKey, label).
  const pendingExplicit = []
  const pendingAuto = []

  // Per-child runtime failover state, keyed by child agent/session id.
  const childStates = new Map()

  const getOrCreateChildState = (agentId) => {
    let state = childStates.get(agentId)
    if (!state) {
      state = {
        explicit: false,
        closed: false,
        initialPrompt: undefined,
        parentReasoningEffort: undefined,
        reasoningEffortCap: undefined,
        uncommittedClaimed: [],
        lastTurnSignal: undefined,
        triedKeys: new Set(),
        failovers: 0,
        stepStartedAt: undefined,
        armedFailover: undefined,
        readyFailover: undefined,
        recordedFailure: false,
      }
      childStates.set(agentId, state)
    }
    return state
  }

  /**
   * Match an in-flight ticket across both explicit and auto queues using specificity:
   *  1. Exact `(parentId, chosenKey, label)` match (eliminates explicit↔auto & auto↔auto swaps on the same route)
   *  2. Exact `(parentId, chosenKey)` match when label is absent or unmatched
   */
  const consumeMatchingTicket = (parentId, selectedKey, childLabel) => {
    if (!parentId || !selectedKey) return undefined
    const tryFind = (queue, kind, predicate) => {
      const idx = queue.findIndex(predicate)
      if (idx < 0) return undefined
      return { kind, ticket: queue.splice(idx, 1)[0] }
    }
    if (childLabel !== undefined) {
      const exactExplicit = tryFind(pendingExplicit, 'explicit', t => t.parentId === parentId && t.chosenKey === selectedKey && t.label === childLabel)
      if (exactExplicit) return exactExplicit
      const exactAuto = tryFind(pendingAuto, 'auto', t => t.parentId === parentId && t.chosenKey === selectedKey && t.label === childLabel)
      if (exactAuto) return exactAuto
    }
    const unlabeledExplicit = tryFind(pendingExplicit, 'explicit', t => t.parentId === parentId && t.chosenKey === selectedKey && t.label === undefined)
    if (unlabeledExplicit) return unlabeledExplicit
    const unlabeledAuto = tryFind(pendingAuto, 'auto', t => t.parentId === parentId && t.chosenKey === selectedKey && t.label === undefined)
    if (unlabeledAuto) return unlabeledAuto
    const fallbackExplicit = tryFind(pendingExplicit, 'explicit', t => t.parentId === parentId && t.chosenKey === selectedKey)
    if (fallbackExplicit) return fallbackExplicit
    return tryFind(pendingAuto, 'auto', t => t.parentId === parentId && t.chosenKey === selectedKey)
  }

  const isRoutedTool = toolName => toolName === 'subagent' || (config.routeFork && toolName === 'subagent_fork')

  // Live UI policy (`subagentRoutingPolicy` service or mtime-cached JSON `policyFile`)
  // overrides static preset config immediately without requiring a host restart.
  let diskPolicyCache = { mtimeMs: -1, value: undefined }
  const readDiskPolicy = () => {
    if (!config.policyFile) return undefined
    try {
      const st = statSync(config.policyFile)
      if (st.mtimeMs === diskPolicyCache.mtimeMs) return diskPolicyCache.value
      const parsed = JSON.parse(readFileSync(config.policyFile, 'utf8'))
      const value = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
      diskPolicyCache = { mtimeMs: st.mtimeMs, value }
      return value
    } catch {
      diskPolicyCache = { mtimeMs: -1, value: undefined }
      return undefined
    }
  }

  const effectivePolicy = () => {
    let live
    try {
      const svc = typeof ctx.get === 'function' ? ctx.get('subagentRoutingPolicy') : undefined
      if (svc && typeof svc.get === 'function') live = svc.get()
    } catch {
      live = undefined
    }
    if (!live || typeof live !== 'object') live = readDiskPolicy()
    if (!live || typeof live !== 'object') {
      return {
        priorityOrder: config.priorityOrder,
        modelReasoningEfforts: config.modelReasoningEfforts,
        defaultReasoningEffort: config.defaultReasoningEffort,
        overrideDefaultPriority: config.overrideDefaultPriority,
      }
    }
    const mergedEfforts = Object.assign(Object.create(null), config.modelReasoningEfforts)
    if (live.modelReasoningEfforts && typeof live.modelReasoningEfforts === 'object' && !Array.isArray(live.modelReasoningEfforts)) {
      for (const [k, v] of Object.entries(live.modelReasoningEfforts)) {
        const key = typeof k === 'string' ? k.trim() : ''
        const val = normalizeEffortValue(v)
        if (key.length > 0) {
          if (val !== undefined) mergedEfforts[key] = val
          else delete mergedEfforts[key]
        }
      }
    }
    const hasLiveDefault = Object.hasOwn(live, 'defaultReasoningEffort')
    const hasLivePriority = Object.hasOwn(live, 'priorityOrder') && Array.isArray(live.priorityOrder)
    // 实时策略显式给出空数组时表示清空优先级，不能退回静态列表并盖掉实时 modelReasoningEfforts。
    const livePriority = hasLivePriority ? live.priorityOrder : config.priorityOrder
    return {
      priorityOrder: livePriority,
      modelReasoningEfforts: mergedEfforts,
      defaultReasoningEffort: hasLiveDefault
        ? normalizeEffortValue(live.defaultReasoningEffort)
        : config.defaultReasoningEffort,
      overrideDefaultPriority: typeof live.overrideDefaultPriority === 'boolean'
        ? live.overrideDefaultPriority
        : (hasLivePriority ? live.priorityOrder.length > 0 : config.overrideDefaultPriority),
    }
  }

  const resolveEffortForRoute = async (llm, route, parentReasoningEffort, signal, effortCap = undefined) => {
    const policy = effectivePolicy()
    const rawRequested = resolveConfiguredEffort(route, {
      priorityOrder: policy.priorityOrder,
      modelReasoningEfforts: policy.modelReasoningEfforts,
      defaultReasoningEffort: policy.defaultReasoningEffort,
      parentReasoningEffort,
    })
    const requested = capEffortLevel(rawRequested, effortCap)
    if (requested === undefined) return undefined
    return health.resolveEffectiveEffort(llm, route, requested, signal)
  }

  const resolveEffortSyncForRoute = (route, parentReasoningEffort, effortCap = undefined) => {
    const policy = effectivePolicy()
    const requested = capEffortLevel(resolveConfiguredEffort(route, {
      priorityOrder: policy.priorityOrder,
      modelReasoningEfforts: policy.modelReasoningEfforts,
      defaultReasoningEffort: policy.defaultReasoningEffort,
      parentReasoningEffort,
    }), effortCap)
    if (requested === undefined) return undefined
    const cap = health.peekCapability(route)
    if (cap !== undefined) {
      return cap.reasoning !== undefined ? resolveSupportedEffort(requested, cap.reasoning) : undefined
    }
    const cachedReasoning = health.peekPreflightReasoning(route, config.now())
    return resolveSupportedEffort(requested, cachedReasoning)
  }

  // ── 1. Pre-dispatch priority & reasoningEffort selection (`tools/execute`) ───
  ctx.on('tools/execute', async (exec, next) => {
    if (!exec || !isRoutedTool(exec.name)) return next()
    const args = exec.arguments
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return next()
    const parent = exec.agent
    if (!parent) return next()

    const sms = typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined
    const policy = effectivePolicy()
    const chain = readLiveChain(sms, policy.priorityOrder, policy.overrideDefaultPriority)
    const parentReasoningEffort = currentSelectionOf(parent)?.reasoningEffort
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    const label = nonEmpty(args.description) ? args.description.trim() : undefined

    const hasExplicitRoute = nonEmpty(args.provider) || nonEmpty(args.model) || nonEmpty(args.reasoning_effort)
    if (hasExplicitRoute) {
      const explicitPair = nonEmpty(args.provider) && nonEmpty(args.model)
      if (!explicitPair) {
        // Invalid partial explicit args: let host `dsh-tool-subagent` reject without pushing a wildcard ticket.
        return next()
      }
      const explicitRoute = { provider: args.provider.trim(), model: args.model.trim() }
      const explicitKey = routeKey(explicitRoute)

      // Check authorization BEFORE preflight/effort injection: disabled settings stay a true no-op,
      // and unauthorized routes never touch preflight or pollute caches.
      if (
        !nonEmpty(args.reasoning_effort)
        && config.applyReasoningEffortToExplicit
        && chain.allowedKeys.has(explicitKey)
      ) {
        const effortCap = isReadOnlySubagentTask(args) ? config.readonlyReasoningEffort : undefined
        const effort = await resolveEffortForRoute(llm, explicitRoute, parentReasoningEffort, exec.signal, effortCap)
        if (effort !== undefined) {
          exec.arguments = { ...args, reasoning_effort: effort }
        }
      }

      const ticket = {
        parentId: parent.id,
        chosenKey: explicitKey,
        label,
        parentReasoningEffort,
        effortCap: isReadOnlySubagentTask(args) ? config.readonlyReasoningEffort : undefined,
      }
      pendingExplicit.push(ticket)
      try {
        return await next()
      } finally {
        const idx = pendingExplicit.indexOf(ticket)
        if (idx >= 0) pendingExplicit.splice(idx, 1)
      }
    }

    if (!sms || chain.routes.length === 0) return next()

    // Lazy preflight: stop at the FIRST dispatchable, healthy candidate so slow lower-priority
    // providers never stall spawning when Priority #1 is healthy.
    const ordered = health.orderCandidates(chain.routes, config.now()).ordered
    const preflightErrors = []
    let chosen
    let chosenKey
    let canInject = false
    let isNativeDefaultOnly = false

    for (const candidate of ordered) {
      const key = routeKey(candidate)
      const injectable = chain.allowedKeys.has(key)
      const nativeDefault = !injectable && key === chain.defaultKey
      if (!injectable && !nativeDefault) continue

      const check = await health.checkPreflight(llm, candidate, exec.signal)
      if (check.ok) {
        chosen = candidate
        chosenKey = key
        canInject = injectable
        isNativeDefaultOnly = nativeDefault
        break
      }
      preflightErrors.push(`${routeLabel(candidate)} (${check.code ?? 'unavailable'}: ${check.error})`)
    }

    if (!chosen) {
      const summary = `All configured subagent models failed preflight and are unavailable: ${preflightErrors.join('; ')}. Update Settings → Subagent model selection or fix the provider configuration.`
      ctx.logger?.warn?.(`${name}: ${summary}`)
      if (config.fallbackToParentOnPreflightExhausted) return next()
      return makeToolErrorResult(summary, 'SUBAGENT_NO_AVAILABLE_MODEL')
    }

    const effortCap = isReadOnlySubagentTask(args) ? config.readonlyReasoningEffort : undefined
    const desiredEffort = await resolveEffortForRoute(llm, chosen, parentReasoningEffort, exec.signal, effortCap)

    const baseArgs = { ...args }
    delete baseArgs.provider
    delete baseArgs.model
    delete baseArgs.reasoning_effort

    exec.arguments = canInject
      ? {
          ...baseArgs,
          provider: chosen.provider,
          model: chosen.model,
          ...(desiredEffort === undefined ? {} : { reasoning_effort: desiredEffort }),
        }
      : { ...baseArgs }

    const ticket = {
      parentId: parent.id,
      chosenKey,
      label,
      initialPrompt: typeof baseArgs.prompt === 'string' ? baseArgs.prompt : undefined,
      parentReasoningEffort,
      desiredReasoningEffort: isNativeDefaultOnly ? desiredEffort : undefined,
      effortCap,
    }
    pendingAuto.push(ticket)

    // Cordis waterfall permits invoking `next()` AT MOST ONCE. If creation fails with a
    // route availability error, invalidate preflight and record cooldown so the next call skips it.
    try {
      const result = await next()
      const routeErrCode = result?.isError === true ? preCreateRouteError(result, undefined) : undefined
      if (routeErrCode !== undefined) {
        health.invalidatePreflight(chosen)
        health.recordFailure(chosen, { eligible: true, category: 'quota-auth' }, config.now())
        ctx.logger?.info?.(`${name}: pre-creation route ${routeLabel(chosen)} failed (${routeErrCode}); cooled route for subsequent calls`)
      }
      return result
    } catch (error) {
      const routeErrCode = preCreateRouteError(undefined, error)
      if (routeErrCode !== undefined) {
        health.invalidatePreflight(chosen)
        health.recordFailure(chosen, { eligible: true, category: 'quota-auth' }, config.now())
        ctx.logger?.info?.(`${name}: pre-creation route ${routeLabel(chosen)} threw (${routeErrCode}); cooled route for subsequent calls`)
      }
      throw error
    } finally {
      const idx = pendingAuto.indexOf(ticket)
      if (idx >= 0) pendingAuto.splice(idx, 1)
    }
  })

  // ── 2. Child creation, pre-step signal, & claimed-prompt tracking ────────────
  ctx.on('agent/created', ({ agent, source }) => {
    if (!agent || agent.session?.header?.origin !== 'subagent') return
    const parentId = agent.session.header.parentSession
    const current = currentSelectionOf(agent)
    const optionRoute = normalizeRoute(agent.options)
    const optionKey = optionRoute ? routeKey(optionRoute) : undefined
    const currentKey = current ? routeKey(current) : undefined
    const selectedKey = currentKey ?? optionKey
    const state = getOrCreateChildState(agent.id)
    state.closed = false

    const parentAgent = parentId ? ctx.get?.('agents')?.get?.(parentId) : undefined
    const parentSelection = parentAgent ? currentSelectionOf(parentAgent) : undefined
    const fallbackParentEffort = parentSelection?.reasoningEffort
    const parentKey = parentSelection ? routeKey(parentSelection) : undefined

    // Only consume in-flight spawn/fork tickets for newly created children (`startup`),
    // never on cold resume (`resume` / maintenance) which would steal concurrent spawn tickets.
    if (source === undefined || source === 'startup') {
      const childLabel = childDescriptorLabel(agent.session)
      // On 0.2.3-alpha.1, seeded `subagent_fork` children inherit the parent's `lastUsed`
      // route until `model/selection` is appended, so `agent.options` holds the intended route.
      const matched = consumeMatchingTicket(parentId, optionKey ?? currentKey, childLabel)
        ?? (currentKey !== undefined && currentKey !== optionKey ? consumeMatchingTicket(parentId, currentKey, childLabel) : undefined)
      if (matched?.kind === 'explicit') {
        state.explicit = !config.failoverExplicitRoute
        state.parentReasoningEffort = matched.ticket.parentReasoningEffort ?? fallbackParentEffort
        state.reasoningEffortCap = matched.ticket.effortCap
        const targetRoute = optionRoute ?? (current ? { provider: current.provider, model: current.model } : undefined)
        const targetEffort = agent.options?.reasoningEffort ?? current?.reasoningEffort
        if (
          targetRoute !== undefined
          && (currentKey !== routeKey(targetRoute) || (targetEffort !== undefined && current?.reasoningEffort !== targetEffort))
        ) {
          try {
            agent.model.select({
              provider: targetRoute.provider,
              model: targetRoute.model,
              ...(targetEffort === undefined ? {} : { reasoningEffort: targetEffort }),
            })
          } catch (error) {
            ctx.logger?.warn?.(`${name}: could not apply explicit route "${routeLabel(targetRoute)}" on "${agent.id}": ${String(error)}`)
          }
        }
        const effectiveKey = targetRoute ? routeKey(targetRoute) : selectedKey
        if (effectiveKey) state.triedKeys.add(effectiveKey)
        return
      }
      if (matched?.kind === 'auto') {
        state.explicit = false
        state.initialPrompt = matched.ticket.initialPrompt
        state.parentReasoningEffort = matched.ticket.parentReasoningEffort ?? fallbackParentEffort
        state.reasoningEffortCap = matched.ticket.effortCap
        const targetRoute = optionRoute ?? (current ? { provider: current.provider, model: current.model } : undefined)
        const targetEffort = agent.options?.reasoningEffort ?? matched.ticket.desiredReasoningEffort
        if (
          targetRoute !== undefined
          && (currentKey !== routeKey(targetRoute) || (targetEffort !== undefined && current?.reasoningEffort !== targetEffort))
        ) {
          try {
            agent.model.select({
              provider: targetRoute.provider,
              model: targetRoute.model,
              ...(targetEffort === undefined ? {} : { reasoningEffort: targetEffort }),
            })
          } catch (error) {
            ctx.logger?.warn?.(`${name}: could not apply preset route/effort on "${agent.id}": ${String(error)}`)
          }
        }
        const effectiveKey = targetRoute ? routeKey(targetRoute) : selectedKey
        if (effectiveKey) state.triedKeys.add(effectiveKey)
        return
      }
    }

    // No matching tool ticket: either programmatic child (e.g. workflow-ptc) or cold resume.
    const sms = typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined
    const policy = effectivePolicy()
    const chain = readLiveChain(sms, policy.priorityOrder, policy.overrideDefaultPriority)
    // Cold resume without a spawn ticket still allows failover when the restored route
    // belongs to the router's managed chain; externally pinned routes outside allowedKeys stay pinned.
    const isExternallyPinned = selectedKey !== undefined && (
      source === 'resume'
        ? (selectedKey !== parentKey && selectedKey !== chain.defaultKey && !chain.allowedKeys.has(selectedKey))
        : (selectedKey !== parentKey && selectedKey !== chain.defaultKey)
    )
    state.explicit = isExternallyPinned ? !config.failoverExplicitRoute : false
    state.parentReasoningEffort = fallbackParentEffort
    if (selectedKey) state.triedKeys.add(selectedKey)
  })

  ctx.on('agent/pre-step', (payload, next) => {
    const agent = payload?.agent
    if (agent && agent.session?.header?.origin === 'subagent') {
      const state = getOrCreateChildState(agent.id)
      state.lastTurnSignal = payload.signal
    }
    return next()
  })

  ctx.on('agent/inbox/claimed', ({ agent, message }) => {
    if (!agent || agent.session?.header?.origin !== 'subagent') return
    if (!message || message.source?.kind === 'runtime-context') return
    const state = getOrCreateChildState(agent.id)
    if (nonEmpty(message.id) && state.uncommittedClaimed.some(m => m.id === message.id)) return
    state.uncommittedClaimed.push(message)
  })

  ctx.on('agent/inbox/discarded', ({ agent, message }) => {
    if (!agent || agent.session?.header?.origin !== 'subagent') return
    const state = childStates.get(agent.id)
    if (!state) return
    if (nonEmpty(message?.id)) {
      state.uncommittedClaimed = state.uncommittedClaimed.filter(m => m.id !== message.id)
    } else {
      state.uncommittedClaimed.length = 0
    }
  })

  // ── 3. In-flight error observation & fast failover arming (`agent/request-error`) ──
  ctx.on('agent/request-error', async (payload, next) => {
    const { agent, turn, step, provider, failure, signal } = payload ?? {}
    if (!agent || agent.session?.header?.origin !== 'subagent') return next()

    const state = getOrCreateChildState(agent.id)
    if (signal) state.lastTurnSignal = signal

    const classification = classifyFailoverError(failure)
    const currentRoute = currentRouteOf(agent, provider)
    const ts = config.now()

    if (classification.eligible && currentRoute && state.recordedFailure !== true) {
      health.recordFailure(currentRoute, classification, ts)
      state.recordedFailure = true
    }

    if (
      !classification.eligible
      || state.explicit
      || state.closed
      || state.failovers >= config.maxFailoversPerChild
      || signal?.aborted
      || agent.lifetimeSignal?.aborted
    ) {
      state.armedFailover = undefined
      return next()
    }

    if (currentRoute) state.triedKeys.add(routeKey(currentRoute))

    const sms = typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined
    const policy = effectivePolicy()
    const chain = readLiveChain(sms, policy.priorityOrder, policy.overrideDefaultPriority)
    if (chain.routes.length === 0) {
      state.armedFailover = undefined
      return next()
    }

    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    const isMidTask = sessionHasCommittedAssistant(agent.session) || sessionHasCommittedTask(agent.session)
    const minContextWindow = isMidTask && currentRoute
      ? health.peekCapability(currentRoute)?.contextWindow
      : undefined
    const candidates = health.orderRuntimeFailoverCandidates(chain.routes, ts, state.triedKeys, currentRoute, minContextWindow)

    let nextRoute
    for (const candidate of candidates) {
      const check = await health.checkPreflight(llm, candidate, signal)
      if (check.ok) {
        nextRoute = candidate
        break
      }
    }

    if (!nextRoute) {
      state.armedFailover = undefined
      return next()
    }

    const nextEffort = await resolveEffortForRoute(
      llm, nextRoute, state.parentReasoningEffort, signal, state.reasoningEffortCap,
    )
    const reason = shortFailureReason(failure)
    state.armedFailover = {
      turn,
      step,
      fromRoute: currentRoute,
      nextRoute,
      nextEffort,
      reason,
    }
    ctx.logger?.info?.(
      `${name}: subagent "${agent.id}" arming failover ${currentRoute ? routeLabel(currentRoute) : provider} → ${routeLabel(nextRoute)}${nextEffort ? `@${nextEffort}` : ''} (${reason})`,
    )
    return undefined
  }, { prepend: true })

  // ── 4. Session event observation (commit tracking, recovery, turn/end promotion) ──
  ctx.on('session/event', (session, event) => {
    if (!session || session.header?.origin !== 'subagent') return
    const state = childStates.get(session.id)
    if (!state) return
    if (typeof session.isOwnSeq === 'function' && !session.isOwnSeq(event.seq)) return

    if (event.type === 'user/message') {
      const id = event.data?.id ?? event.data?.message?.id
      if (nonEmpty(id) && state.uncommittedClaimed.length > 0) {
        state.uncommittedClaimed = state.uncommittedClaimed.filter(m => m.id !== id)
      }
      return
    }

    if (event.type === 'step/start') {
      state.stepStartedAt = config.now()
      return
    }

    if (event.type === 'assistant/message') {
      const source = event.data?.message?.source
      if (source?.provider && source?.model) {
        health.recordSuccess(
          { provider: source.provider, model: source.model },
          state.stepStartedAt ?? config.now(),
          config.now(),
        )
      }
      state.triedKeys.clear()
      if (source?.provider && source?.model) state.triedKeys.add(routeKey(source))
      state.armedFailover = undefined
      state.readyFailover = undefined
      state.recordedFailure = false
      return
    }

    if (event.type !== 'turn/end') return
    if (event.data?.reason?.kind !== 'error') {
      state.armedFailover = undefined
      state.readyFailover = undefined
      state.recordedFailure = false
      state.uncommittedClaimed.length = 0
      return
    }

    if (state.armedFailover !== undefined) {
      state.readyFailover = state.armedFailover
      state.armedFailover = undefined
      state.recordedFailure = false
      return
    }

    // request-error 已记过同一次失败时只推进 failover，不重复累计冷却。
    const alreadyRecordedFailure = state.recordedFailure === true
    state.recordedFailure = false

    // Fallback path for errors thrown before `agent/request-error` (e.g. prepareRequest / preStep failure).
    if (state.explicit || state.closed || state.failovers >= config.maxFailoversPerChild) return
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    const agent = agents?.get?.(session.id)
    if (!agent || isAgentAbortedOrClosing(agent, state, agents)) return

    const error = event.data.reason.error
    const classification = classifyFailoverError(error)
    if (!classification.eligible) return

    const currentRoute = currentRouteOf(agent)
    const ts = config.now()
    if (currentRoute) {
      if (!alreadyRecordedFailure) health.recordFailure(currentRoute, classification, ts)
      state.triedKeys.add(routeKey(currentRoute))
    }

    const sms = typeof ctx.get === 'function' ? ctx.get('subagentModelSelection') : undefined
    const policy = effectivePolicy()
    const chain = readLiveChain(sms, policy.priorityOrder, policy.overrideDefaultPriority)
    const llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    const registeredProviders = registeredProvidersOf(llm)
    const isMidTask = sessionHasCommittedAssistant(agent.session) || sessionHasCommittedTask(agent.session)
    const minContextWindow = isMidTask && currentRoute
      ? health.peekCapability(currentRoute)?.contextWindow
      : undefined
    const candidates = health.orderRuntimeFailoverCandidates(chain.routes, ts, state.triedKeys, currentRoute, minContextWindow)
    const nextRoute = candidates.find(candidate =>
      health.peekPreflightFailure(candidate, ts) === undefined
      && (registeredProviders === undefined || registeredProviders.has(candidate.provider)),
    )
    if (!nextRoute) return

    state.readyFailover = {
      fromRoute: currentRoute,
      nextRoute,
      nextEffort: resolveEffortSyncForRoute(nextRoute, state.parentReasoningEffort, state.reasoningEffortCap),
      reason: shortFailureReason(error),
    }
  }, { global: true })

  // ── 5. Synchronous failover execution on `agent/status(idle)` before `whenIdle()` resolves ──
  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'idle' || !agent) return
    const state = childStates.get(agent.id)
    if (!state) return
    if (!state.readyFailover) {
      // 本轮未触发 failover 就已结算回 idle，立即清理未提交认领记录，防止僵尸消息在下一轮 failover 时复活。
      state.uncommittedClaimed.length = 0
      return
    }

    const plan = state.readyFailover
    state.readyFailover = undefined

    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (isAgentAbortedOrClosing(agent, state, agents)) {
      state.uncommittedClaimed.length = 0
      return
    }

    const committedIds = committedUserMessageIds(agent.session)
    const queuedMessages = [
      ...(Array.isArray(agent.inbox?.nextStep) ? agent.inbox.nextStep : []),
      ...(Array.isArray(agent.inbox?.nextTurn) ? agent.inbox.nextTurn : []),
    ]
    const alreadyQueuedIds = new Set(queuedMessages.map(m => m?.id).filter(nonEmpty))

    const lostMessages = state.uncommittedClaimed.filter(m =>
      (!nonEmpty(m?.id) || (!committedIds.has(m.id) && !alreadyQueuedIds.has(m.id))),
    )

    const hasReturnedQueuedTask = queuedMessages.some(m => m?.source?.kind !== 'runtime-context')
    const hasTask = sessionHasCommittedTask(agent.session)
    const hasAssistant = sessionHasCommittedAssistant(agent.session)

    const fromLabel = plan.fromRoute ? routeLabel(plan.fromRoute) : 'previous route'
    const toLabel = `${routeLabel(plan.nextRoute)}${plan.nextEffort ? ` (reasoning: ${plan.nextEffort})` : ''}`

    let contentBlocks
    if (lostMessages.length > 0) {
      // Turn 1 or Turn >= 2 pre-commit loss (e.g. prepareRequest threw after step/start cleared claim.pending):
      // preserve all original blocks (including image/file) and prepend one non-nested failover banner.
      const preserved = cloneContentBlocksWithoutBanner(lostMessages)
      const header = `[subagent model failover: switched from ${fromLabel} to ${toLabel} after ${plan.reason}]`
      if (preserved.length === 0) {
        if (!hasTask && !nonEmpty(state.initialPrompt)) return
        const fallback = !hasTask ? stripFailoverBanner(state.initialPrompt) : ''
        const text = fallback.length > 0
          ? `${header}\n\n${fallback}`
          : `[subagent model failover: switched from ${fromLabel} to ${toLabel} after ${plan.reason}. Complete the task above.]`
        contentBlocks = [Object.freeze({ type: 'text', text })]
      } else if (preserved[0].type === 'text') {
        contentBlocks = [
          Object.freeze({ ...preserved[0], text: `${header}\n\n${preserved[0].text}` }),
          ...preserved.slice(1),
        ]
      } else {
        contentBlocks = [Object.freeze({ type: 'text', text: header }), ...preserved]
      }
    } else if (hasReturnedQueuedTask) {
      // `preStep` threw before `step/start`: `inbox.returnClaims()` already restored the original message
      // to `inbox.nextTurn`; steer ONLY a concise notice so the task is not duplicated.
      const text = `[subagent model failover: switched from ${fromLabel} to ${toLabel} after ${plan.reason}. Complete the task below.]`
      contentBlocks = [Object.freeze({ type: 'text', text })]
    } else if (!hasTask) {
      const recoveredPrompt = stripFailoverBanner(state.initialPrompt ?? '')
      if (recoveredPrompt.length === 0) return
      const text = `[subagent model failover: switched from ${fromLabel} to ${toLabel} after ${plan.reason}]\n\n${recoveredPrompt}`
      contentBlocks = [Object.freeze({ type: 'text', text })]
    } else if (hasAssistant) {
      const text = `[subagent model failover: switched from ${fromLabel} to ${toLabel} after ${plan.reason}. Continue from the latest results above without repeating completed work.]`
      contentBlocks = [Object.freeze({ type: 'text', text })]
    } else {
      const text = `[subagent model failover: switched from ${fromLabel} to ${toLabel} after ${plan.reason}. Complete the task above.]`
      contentBlocks = [Object.freeze({ type: 'text', text })]
    }

    const message = Object.freeze({
      id: randomUUID(),
      role: 'user',
      content: Object.freeze(contentBlocks),
      source: Object.freeze({
        kind: `plugin:${name}`,
        form: 'notice',
        summary: boundSummary(`failover ${fromLabel} → ${toLabel}`),
      }),
    })

    const nextKey = routeKey(plan.nextRoute)
    const hadNextKey = state.triedKeys.has(nextKey)
    const savedUncommitted = state.uncommittedClaimed.splice(0)
    state.failovers += 1
    state.triedKeys.add(nextKey)
    let modelSwitched = false
    try {
      agent.model.select({
        provider: plan.nextRoute.provider,
        model: plan.nextRoute.model,
        ...(plan.nextEffort === undefined ? {} : { reasoningEffort: plan.nextEffort }),
      })
      modelSwitched = true
      agent.steer(message)
      ctx.logger?.info?.(`${name}: subagent "${agent.id}" switched ${fromLabel} → ${toLabel} (failover #${state.failovers})`)
    } catch (error) {
      state.failovers -= 1
      let rolledBackModel = false
      if (modelSwitched && plan.fromRoute) {
        try {
          agent.model.select({
            provider: plan.fromRoute.provider,
            model: plan.fromRoute.model,
          })
          rolledBackModel = true
        } catch { /* 无法回退已持久化模型切换时保留 nextKey 于 triedKeys */ }
      }
      if ((!modelSwitched || rolledBackModel) && !hadNextKey) state.triedKeys.delete(nextKey)
      // 切换或投递同步失败时恢复原消息，以便后续 failover 重新投递；不误清 steer 内新认领的消息。
      if (savedUncommitted.length > 0) state.uncommittedClaimed.unshift(...savedUncommitted)
      ctx.logger?.warn?.(`${name}: subagent "${agent.id}" failover switch to ${toLabel} failed: ${String(error)}`)
    }
  })

  // ── 6. Lifecycle & cache hygiene ─────────────────────────────────────────────
  ctx.on('subagent/end', (payload) => {
    const id = payload?.id ?? payload?.childId ?? payload?.sessionId
    if (!id) return
    const state = childStates.get(id)
    if (!state) return
    state.closed = true
    state.armedFailover = undefined
    state.readyFailover = undefined
    state.uncommittedClaimed.length = 0
  }, { global: true })

  ctx.on('llm/adapters-updated', () => {
    health.invalidatePreflight(undefined, { includeCapabilities: true })
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent?.id) childStates.delete(agent.id)
  })
  ctx.on('session/disposed', (session) => {
    if (session?.id) childStates.delete(session.id)
  }, { global: true })

  ctx.effect(() => () => {
    pendingExplicit.length = 0
    pendingAuto.length = 0
    childStates.clear()
    health.clear()
  })
}
