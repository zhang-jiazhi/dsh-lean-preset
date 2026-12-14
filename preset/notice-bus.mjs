/**
 * 20261208-final — Shared per-pre-step notice arbitration bus (R1).
 *
 * Scopes arbitration strictly to ONE `agent/pre-step` `decision` propagation
 * chain via a non-enumerable Symbol frame on `decision` — zero cross-turn
 * `step=1` collisions, zero same-step retry self-locks, zero memory leaks.
 *
 * Contract:
 *  - Mandatory restoration notices (`mandatory: true`, e.g. post-compaction
 *    re-anchors) always pass and, when `suppressAdvisory: true`, displace any
 *    advisory notice queued on the same `decision` chain (invoking `onDisplaced`).
 *  - Advisory notices (`mandatory: false`) compete by `priority` (higher wins):
 *    at most ONE advisory notice enters `decision.messages` per pre-step call.
 *    Displaced notices receive `onDisplaced()` immediately so callers reset
 *    `injected` / `pending` cleanly with zero zombie state.
 */

const FRAME_KEY = Symbol.for('@local/dsh-agent-preset-lean/notice-bus.frame')

const attachFrame = (decision, frame) => {
  // Symbol keys stay invisible to Object.keys() and JSON.stringify(), while
  // enumerable: true ensures `{ ...decision }` / `Object.assign({}, decision)`
  // in sibling `agent/pre-step` hooks preserves the arbitration frame intact.
  Object.defineProperty(decision, FRAME_KEY, {
    value: frame,
    enumerable: true,
    configurable: true,
    writable: true,
  })
  return decision
}

const frameFor = (decision) => {
  const existing = decision?.[FRAME_KEY]
  if (existing && typeof existing === 'object') return existing
  return { suppressed: false, advisory: null }
}

/**
 * Arbitrate appending `noticeMessage` onto `decision.messages` within one `agent/pre-step` chain.
 *
 * @returns {{ accepted: boolean, decision: object }}
 */
export function arbitrateStepNotice(session, step, decision, noticeMessage, options = {}) {
  const incoming = Array.isArray(decision?.messages) ? decision.messages : []
  if (!session || typeof session !== 'object' || !Number.isFinite(step) || !decision || typeof decision !== 'object') {
    return { accepted: true, decision: { ...decision, messages: [...incoming, noticeMessage] } }
  }

  const mandatory = options.mandatory === true
  const suppressAdvisory = options.suppressAdvisory === true
  const priority = typeof options.priority === 'number' && Number.isFinite(options.priority) ? options.priority : 0
  const onDisplaced = typeof options.onDisplaced === 'function' ? options.onDisplaced : undefined
  const frame = frameFor(decision)

  if (mandatory) {
    let filtered = incoming
    if (suppressAdvisory) {
      frame.suppressed = true
      if (frame.advisory !== null) {
        const displaced = frame.advisory
        filtered = incoming.filter(msg => msg?.id !== displaced.id)
        frame.advisory = null
        try { displaced.onDisplaced?.() } catch { /* best-effort */ }
      }
    }
    return { accepted: true, decision: attachFrame({ ...decision, messages: [...filtered, noticeMessage] }, frame) }
  }

  if (frame.suppressed) {
    return { accepted: false, decision }
  }

  if (frame.advisory !== null) {
    if (priority <= frame.advisory.priority) {
      return { accepted: false, decision }
    }
    // Higher-priority advisory displaces the lower-priority uncommitted notice.
    const displaced = frame.advisory
    const filtered = incoming.filter(msg => msg?.id !== displaced.id)
    frame.advisory = { id: noticeMessage.id, priority, onDisplaced }
    try { displaced.onDisplaced?.() } catch { /* best-effort */ }
    return { accepted: true, decision: attachFrame({ ...decision, messages: [...filtered, noticeMessage] }, frame) }
  }

  frame.advisory = { id: noticeMessage.id, priority, onDisplaced }
  return { accepted: true, decision: attachFrame({ ...decision, messages: [...incoming, noticeMessage] }, frame) }
}

/** Retained as a no-op for API compatibility (frames are GC'd with each decision). */
export function clearStepNoticeSession() {}
