/**
 * 20261209-minimax — lean-reply-loop-guard: real-time streaming repetition loop
 * circuit-breaker for reasoning and text channels (MIT-ported from
 * MiniMax-AI/minimax-code `llm-reply-loop-guard.ts`).
 *
 * Cuts off runaway reasoning/text loops MID-STREAM (closing the upstream SSE
 * iterator immediately instead of burning up to maxTokens), settles the attempt
 * cleanly as `assistant/attempt` (never polluting `assistant/message` or
 * breaking KV prefix), and performs bounded self-recovery via `agent/request-error`.
 */
import { hash, randomUUID } from 'node:crypto'

export const name = 'lean-reply-loop-guard'
export const inject = ['llm']

export const REPLY_LOOP_ERROR_CODE = 'LEAN_REPLY_LOOP'
const NOTICE_SOURCE = `plugin:${name}`
const SLOT_SYMBOL = Symbol.for('lean.reply-loop-guard.llm-slot')

/** Units of a channel inspected in the sliding window. */
export const LOOP_WINDOW = 256
/** Maximum distinct normalized units allowed in LOOP_WINDOW before tripping. */
export const LOOP_DISTINCT = 16
/** Maximum characters in a single unbroken unit before run-on check fires. */
const UNIT_MOST = 4096
/** 超长行只存摘要，避免同前缀的不同内容被误判为复读。 */
const UNIT_KEPT = 256
/** Consecutive unbroken UNIT_MOST runs over the same few words that trip a run-on loop. */
const RUN_ON_UNITS = 3
/** Maximum distinct words in a run-on loop. */
const RUN_ON_DISTINCT = 8

const LETTER = /\p{L}/u
const DIGIT = /\p{Nd}/u
const WORD_CHAR = /[\p{L}\p{Nd}_]/u
const SPACE = /\s/u
const LETTER_OR_DIGIT = /[\p{L}\p{Nd}]/u
const VISIBLE = /\S/u
const UNIT_TAIL = /[.!?。！？,，;；:：…\s]+$/u
const TOKEN = /[\p{L}\p{Nd}_]+|\p{Extended_Pictographic}/gu
const PICTOGRAPH = /\p{Extended_Pictographic}/u

function hasWord(s) {
  let letters = false
  let digits = false
  for (const c of `${s} `) {
    if (WORD_CHAR.test(c)) {
      letters = letters || LETTER.test(c)
      digits = digits || DIGIT.test(c)
      continue
    }
    if (letters && !digits) return true
    letters = false
    digits = false
  }
  return false
}

function hasWordOrEmoji(s) {
  return hasWord(s) || PICTOGRAPH.test(s)
}

function unitKey(raw) {
  const s = raw.trim().replace(UNIT_TAIL, '')
  if (!hasWordOrEmoji(s)) return undefined
  const lower = s.toLowerCase()
  return lower.length > UNIT_KEPT ? `#${hash('sha256', lower)}` : lower
}

/**
 * Whether an unbroken string `s` is the same few words, emoji, or marks repeated
 * over and over. Real code, JSON, base64, and table rows have many distinct
 * tokens or fail the density check and return undefined.
 */
export function runOnWords(s) {
  const worded = hasWordOrEmoji(s)
  if (!worded && (LETTER_OR_DIGIT.test(s) || !VISIBLE.test(s))) return undefined
  for (let p = 1; p <= 64 && 4 * p <= s.length; p += 1) {
    let i = p
    while (i < s.length && s[i] === s[i - p]) i += 1
    if (i === s.length) return [s.slice(0, Math.min(3 * p, s.length)).trim()]
  }
  if (!worded) return undefined
  const counts = new Map()
  let words = 0
  for (const [word] of s.toLowerCase().matchAll(TOKEN)) {
    words += 1
    counts.set(word, (counts.get(word) ?? 0) + 1)
    if (counts.size > RUN_ON_DISTINCT) return undefined
  }
  if (words * 32 < s.length) return undefined
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([word]) => word)
}

class UnitRun {
  constructor(windowSize = LOOP_WINDOW, distinctCap = LOOP_DISTINCT) {
    this.windowSize = windowSize
    this.distinctCap = distinctCap
    this.cur = ''
    this.stop = false
    this.lettered = false
    this.ring = new Array(windowSize)
    this.n = 0
    this.counts = new Map()
    this.runOn = 0
  }

  add(s) {
    if (typeof s !== 'string' || s.length === 0) return undefined
    for (const c of s) {
      if (c === '\n' || (this.stop && SPACE.test(c))) {
        const trip = this.end()
        if (trip) return trip
        continue
      }
      this.cur += c
      if (c === '.' || c === '!' || c === '?') {
        this.stop = this.lettered
      } else if (c === '。' || c === '！' || c === '？') {
        const trip = this.end()
        if (trip) return trip
        continue
      } else {
        this.stop = false
        this.lettered = this.lettered || LETTER.test(c)
      }
      if (this.cur.length >= UNIT_MOST) {
        const words = runOnWords(this.cur)
        if (words) {
          this.runOn += 1
          if (this.runOn >= RUN_ON_UNITS) {
            return { reasoning: false, units: words, window: this.runOn * UNIT_MOST, runOn: true }
          }
        } else {
          this.runOn = 0
        }
        const trip = this.end()
        if (trip) return trip
      }
    }
    return undefined
  }

  end() {
    const raw = this.cur
    if (raw.length < UNIT_MOST) {
      if (raw.length < UNIT_MOST / 8 || !runOnWords(raw)) this.runOn = 0
    }
    this.cur = ''
    this.stop = false
    this.lettered = false
    const key = unitKey(raw)
    if (key === undefined) return undefined
    const slot = this.n % this.windowSize
    if (this.n >= this.windowSize) {
      const old = this.ring[slot]
      const count = old === undefined ? undefined : this.counts.get(old)
      if (count && old !== undefined) {
        count.n -= 1
        if (count.n === 0) this.counts.delete(old)
      }
    }
    this.ring[slot] = key
    let count = this.counts.get(key)
    if (!count) {
      const trimmed = raw.trim()
      const chars = Array.from(trimmed)
      count = {
        n: 0,
        text: chars.length > 40 ? `${chars.slice(0, 40).join('')}…` : trimmed,
        at: this.n,
      }
      this.counts.set(key, count)
    }
    count.n += 1
    this.n += 1
    if (this.n < this.windowSize || this.counts.size > this.distinctCap) return undefined
    const all = [...this.counts.values()].sort((a, b) => b.n - a.n || a.at - b.at)
    return {
      reasoning: false,
      units: all.map(entry => entry.text),
      window: this.windowSize,
      runOn: false,
    }
  }
}

/** Human- and model-readable compact summary of a tripped loop (never echoes runaway payload). */
export function llmReplyLoopMessage(trip) {
  // 错误会写入历史并作为恢复提示重发，推理通道只给出计数。
  if (trip.reasoning) return trip.runOn
    ? `Reply stopped: model reasoning stuck in a run-on repetition loop over the last ${trip.window} chars.`
    : `Reply stopped: model reasoning stuck in a repetition loop over the last ${trip.window} units among ${trip.units.length} distinct phrases.`
  const quoted = trip.units.slice(0, 6).map(unit => JSON.stringify(unit))
  if (trip.units.length > 6) quoted.push('…')
  return trip.runOn
    ? `Reply stopped: model text stuck in a run-on repetition loop over the last ${trip.window} chars (${quoted.join(' ')}).`
    : `Reply stopped: model text stuck in a repetition loop over the last ${trip.window} units among ${trip.units.length} distinct phrases (${quoted.join(' ')}).`
}

/** Streaming loop detector for one DSH LLM attempt (accepts dsh-llm chunk shapes). */
export class LLMReplyLoopGuard {
  constructor(options = {}) {
    const windowSize = Number.isSafeInteger(options.window) && options.window >= 16 ? options.window : LOOP_WINDOW
    const distinctCap = Number.isSafeInteger(options.distinct) && options.distinct >= 2 ? options.distinct : LOOP_DISTINCT
    this.think = new UnitRun(windowSize, distinctCap)
    this.text = new UnitRun(windowSize, distinctCap)
    this.spoke = false
  }

  feed(chunk) {
    if (!chunk || typeof chunk !== 'object') return undefined
    if (chunk.type === 'reasoning-delta' || chunk.type === 'thinking_delta') {
      const delta = typeof chunk.text === 'string' ? chunk.text : typeof chunk.delta === 'string' ? chunk.delta : ''
      const trip = this.think.add(delta)
      return trip ? { ...trip, reasoning: true } : undefined
    }
    if (chunk.type === 'text-delta' || chunk.type === 'text_delta') {
      const delta = typeof chunk.text === 'string' ? chunk.text : typeof chunk.delta === 'string' ? chunk.delta : ''
      if (delta.trim().length > 0) this.spoke = true
      return this.text.add(delta)
    }
    if (chunk.type === 'tool-call-delta' || chunk.type === 'tool-call' || chunk.type === 'toolcall_start' || chunk.type === 'toolcall_delta') {
      this.spoke = true
    }
    return undefined
  }
}

/** Wrap a DSH LLM async iterable so runaway repetition trips immediately mid-stream. */
export async function* guardLlmStream(source, options = {}) {
  const guard = new LLMReplyLoopGuard(options)
  const iterator = source[Symbol.asyncIterator]()
  let finished = false
  try {
    while (true) {
      const next = await iterator.next()
      if (next.done) {
        finished = true
        return
      }
      const chunk = next.value
      const trip = guard.feed(chunk)
      if (trip !== undefined) {
        finished = true
        try { await iterator.return?.() } catch { /* best-effort stream close */ }
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              code: REPLY_LOOP_ERROR_CODE,
              message: llmReplyLoopMessage(trip),
            },
          },
        }
        return
      }
      yield chunk
    }
  } finally {
    // Ensure upstream stream closes cleanly on consumer break/abort.
    if (!finished) try { await iterator.return?.() } catch { /* ignore */ }
  }
}

export function formatReplyLoopRecoveryNotice(failureMessage, attempt, maxRetries) {
  const safeReason = String(failureMessage ?? 'repetition loop detected').replace(/[\r\n]+/g, ' ').slice(0, 260)
  return `[lean recovery ${String(attempt)}/${String(maxRetries)}] ${safeReason}\nRestart this step cleanly: keep reasoning brief, do NOT repeat phrases, and either issue one decisive concrete tool call or provide a concise final reply.`
}

function boundInt(value, min, max, fallback) {
  if (!Number.isSafeInteger(value) || value < min || value > max) return fallback
  return value
}

export function apply(ctx, rawConfig = {}) {
  const enabled = rawConfig?.enabled !== false
  if (!enabled) return
  const windowSize = boundInt(rawConfig?.window, 32, 1024, LOOP_WINDOW)
  const distinctCap = boundInt(rawConfig?.distinct, 2, 64, LOOP_DISTINCT)
  const maxRetriesPerStep = boundInt(rawConfig?.maxRetriesPerStep, 0, 2, 1)
  const scopeToAgentRequests = rawConfig?.scopeToAgentRequests !== false
  const guardOpts = { window: windowSize, distinct: distinctCap, scopeToAgentRequests }

  // 1) Wrap ctx.llm.prepareCall / ctx.llm.stream once via an overlap-safe slot,
  //    admitting ONLY signals registered by this preset's scoped `agent/request`
  //    hook so non-Lean presets, compaction summarizers, and title generators
  //    sharing global `ctx.llm` are never touched.
  const llm = ctx.get?.('llm') ?? ctx.llm
  let activeSlot = null
  if (llm && typeof llm === 'object') {
    const owner = Symbol('lean-reply-loop-owner')
    let slot = llm[SLOT_SYMBOL]
    if (!slot) {
      const hasOwnPrepareCall = Object.prototype.hasOwnProperty.call(llm, 'prepareCall')
      const hasOwnStream = Object.prototype.hasOwnProperty.call(llm, 'stream')
      const origPrepareCall = typeof llm.prepareCall === 'function' ? llm.prepareCall : null
      const origStream = typeof llm.stream === 'function' ? llm.stream : null
      slot = {
        owner,
        opts: guardOpts,
        admittedSignals: new WeakSet(),
        origPrepareCall,
        origStream,
        hasOwnPrepareCall,
        hasOwnStream,
      }
      Object.defineProperty(llm, SLOT_SYMBOL, { value: slot, configurable: true, writable: true, enumerable: false })
      const isAdmitted = (sig) => slot.opts !== null && (!slot.opts.scopeToAgentRequests || (sig && typeof sig === 'object' && slot.admittedSignals.has(sig)))
      if (origPrepareCall) {
        llm.prepareCall = async function guardedPrepareCall(config, signal, ...rest) {
          const admitted = isAdmitted(signal)
          const prepared = await origPrepareCall.call(this, config, signal, ...rest)
          if (!admitted || !prepared || typeof prepared.stream !== 'function' || slot.opts === null) return prepared
          const rawStream = prepared.stream
          return {
            ...prepared,
            stream(request) {
              const s = rawStream.call(prepared, request)
              return slot.opts ? guardLlmStream(s, slot.opts) : s
            },
          }
        }
      }
      if (origStream) {
        llm.stream = function guardedStream(request) {
          const s = origStream.call(this, request)
          return isAdmitted(request?.signal) ? guardLlmStream(s, slot.opts) : s
        }
      }
    } else {
      slot.owner = owner
      slot.opts = guardOpts
      slot.admittedSignals ??= new WeakSet()
    }
    activeSlot = slot

    const teardown = () => {
      if (llm[SLOT_SYMBOL]?.owner !== owner) return
      if (slot.origPrepareCall) {
        if (slot.hasOwnPrepareCall) llm.prepareCall = slot.origPrepareCall
        else delete llm.prepareCall
      }
      if (slot.origStream) {
        if (slot.hasOwnStream) llm.stream = slot.origStream
        else delete llm.stream
      }
      slot.opts = null
      delete llm[SLOT_SYMBOL]
    }
    if (typeof ctx.effect === 'function') ctx.effect(() => teardown)
  }

  // 2) Bounded self-recovery on LEAN_REPLY_LOOP via agent/request-error.
  const retriesBySession = new WeakMap()
  const retryMapFor = session => {
    let map = retriesBySession.get(session)
    if (!map) {
      map = new Map()
      retriesBySession.set(session, map)
    }
    return map
  }

  if (typeof ctx.on === 'function') {
    if (activeSlot) {
      ctx.on('agent/request', async (input, next) => {
        if (input?.signal && typeof input.signal === 'object') {
          activeSlot.admittedSignals.add(input.signal)
        }
        return next()
      })
    }
    ctx.on('session/event', (session, event) => {
      if (!session || !event) return
      if (event.type === 'turn/start' || event.type === 'turn/end') {
        retriesBySession.delete(session)
      }
    })
    ctx.on('session/disposed', session => {
      if (session) retriesBySession.delete(session)
    })

    if (maxRetriesPerStep > 0) {
      ctx.on('agent/request-error', async (input, next) => {
        if (input?.failure?.code !== REPLY_LOOP_ERROR_CODE) return next()
        if (input?.signal?.aborted) return next()
        const session = input?.agent?.session
        if (!session || typeof session.append !== 'function') return next()
        const key = `${String(input.turn ?? 0)}:${String(input.step ?? 0)}`
        const map = retryMapFor(session)
        const used = map.get(key) ?? 0
        if (used >= maxRetriesPerStep) return next()
        const attempt = used + 1
        map.set(key, attempt)
        try {
          session.append('user/message', {
            id: `lean-reply-loop-recovery-${String(input.turn ?? 0)}-${String(input.step ?? 0)}-${String(attempt)}-${randomUUID()}`,
            role: 'user',
            content: [{
              type: 'text',
              text: formatReplyLoopRecoveryNotice(input.failure.message, attempt, maxRetriesPerStep),
            }],
            source: { kind: NOTICE_SOURCE, form: 'notice', summary: 'reply loop recovery' },
          }, { surfaceOp: 'append' })
        } catch {
          return next()
        }
        return { kind: 'retry' }
      })
    }
  }
}
