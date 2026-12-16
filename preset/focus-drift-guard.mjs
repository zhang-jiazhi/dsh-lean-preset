/**
 * 20261208-focus — lean-focus-drift-guard: runtime anti-drift, overthinking
 * circuit-breaker, serial-micro-probe nudge, and periodic goal re-anchor.
 *
 * Why this exists (measured on 21 days / 365 real LEAN sessions / 60,255 steps):
 *  - Parallel call rate collapses from 60.6% (Step 1–10) to 25.7% (Step 31–60)
 *    and 8.3% (Step 101+); 78.5% of normal steps fire only 1 tool call.
 *  - Average reasoning balloons 6.5x from 820 chars to 5,340 chars by Step 31–60;
 *    92.1% of >3k-char reasoning steps contain self-backtracking/hesitation loops.
 *  - 66.3% of `todo_write` calls waste a standalone round despite static AGENTS.md.
 *
 * Design & KV-cache invariant:
 *  - Appends a single bounded notice (<= 700 chars) to the latest user step ONLY
 *    when a concrete drift trigger fires — NEVER mutates prior history (zero KV
 *    prefix cache invalidation) and strictly bounded by cooldown + per-turn cap.
 *  - Security: goal text is extracted exclusively from human `user/message` events
 *    (never tool outputs), framed as a historical anchor superseded by newer user
 *    instructions, and fail-open on any internal error.
 */
import { singleWork, directWrapper } from './tool-work.mjs?release=20261216-opt13'
import { arbitrateStepNotice, clearStepNoticeSession } from './notice-bus.mjs?release=20261210-redteam'
import { callIdOf, failedResult, parseArguments, receiptCommandStatus, freshEvidence, foldEvidence, humanDirection, inWorkspace, splitHostPath, confirmedStale, tagHostPath } from './session-evidence.mjs?release=20261216-opt13'

export const name = 'lean-focus-drift-guard'
export const inject = []

const NOTICE_SOURCE = `plugin:${name}`
const MAX_NOTICE_CHARS = 750
const MAX_GOAL_CHARS = 280
const MAX_FOLLOWUP_CHARS = 120
const MAX_FOLLOWUPS = 3
const MAX_TRACKED_FILES = 6

const DEFAULT_CONFIG = Object.freeze({
  overthinkChars: 3000,
  overthinkStreak: 2,
  serialMicroSteps: 4,
  serialSingleCallSteps: 5,
  serialMicroCap: 1,
  goalAnchorInterval: 20,
  cooldownSteps: 6,
  maxPerTurn: 3,
  subagentMultiplier: 1.5,
})

const KIND_CAPS_PER_TURN = Object.freeze({
  'stale-check': 1,
  overthink: 2,
  'serial-micro': 1,
  'goal-anchor': 1,
})

const boundInt = (value, min, max, fallback) => {
  if (!Number.isSafeInteger(value) || value < min || value > max) return fallback
  return value
}

const clip = (text, max) => {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  return clean.length <= max ? clean : `${clean.slice(0, max - 3)}...`
}



const receiptKind = (data) => {
  if (data?.source?.kind !== NOTICE_SOURCE || data.source.form !== 'notice' || typeof data.id !== 'string') return undefined
  return /^lean-focus-(overthink|serial-micro|goal-anchor|stale-check)-\d+-\d+$/.exec(data.id)?.[1]
}

function freshState() {
  return {
    evidence: freshEvidence(),
    warnedCheck: null,
    originalGoal: '',
    followUps: [],
    modifiedFiles: [],
    stepsTotal: 0,
    stepsSinceAnchor: 0,
    stepsSinceNotice: 999,
    overthinkStreak: 0,
    overthinkAllExtreme: false,
    overthinkHadMultiCall: false,
    serialMicroStreak: 0,
    serialSingleStreak: 0,
    pendingRunCode: null,
    lastSerialHadRunCodeSingle: false,
    standaloneTodoCount: 0,
    warningsThisTurn: 0,
    warningsByKind: { overthink: 0, 'serial-micro': 0, 'goal-anchor': 0 },
    pending: null,
    injected: false,
  }
}

function recordModifiedFile(state, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return
  const short = rawPath.trim()
  const idx = state.modifiedFiles.indexOf(short)
  if (idx >= 0) state.modifiedFiles.splice(idx, 1)
  state.modifiedFiles.push(short)
  if (state.modifiedFiles.length > MAX_TRACKED_FILES) state.modifiedFiles.shift()
}

function formatGoalSummary(state) {
  const lines = []
  // 最新人工转向排在历史目标之前，避免严格的通知长度上限截掉“只审查”等限制。
  const latest = state.followUps.at(-1)
  if (latest) lines.push(`Latest user direction: ${latest}`)
  const goal = state.evidence?.goal || state.originalGoal
  if (goal) lines.push(`Goal: ${clip(goal, MAX_GOAL_CHARS)}`)
  if (state.evidence?.goal && state.originalGoal && !state.followUps.length) lines.push(`User direction: ${state.originalGoal}`)
  if (state.followUps.length > 1) {
    lines.push(`Earlier user directions: ${state.followUps.slice(0, -1).join(' | ')}`)
  }
  if (state.modifiedFiles.length > 0) {
    const activeHost = state.evidence?.host ?? null
    const fmt = p => {
      const { host, path: raw } = splitHostPath(p)
      if (host !== activeHost) return p
      const rel = inWorkspace(raw, state.evidence?.cwd)
      return rel ? tagHostPath(rel, host) : p
    }
    lines.push(`Modified so far: ${state.modifiedFiles.map(fmt).join(', ')}`)
  }
  return lines.join('\n')
}

export function buildFocusNotice(kind, state, config, isSubagent = false) {
  const todoNote = state.standaloneTodoCount >= 2
    ? ' Also: batch `todo_write` alongside a real tool call instead of spending a standalone turn on it.'
    : ''
  const summary = formatGoalSummary(state)
  let body
  if (kind === 'stale-check') {
    body = `The successful check ${JSON.stringify(state.evidence.check.cmd)} predates a confirmed file edit. Do not report the current revision as verified. If relevant, verify the changed code once or state what remains unverified.`
  } else if (kind === 'overthink') {
    const extremeThreshold = Math.max(config.overthinkChars * 3, 9000)
    const reasonText = state.overthinkAllExtreme
      ? `You spent ${state.overthinkStreak} consecutive steps with >${extremeThreshold}-char reasoning. Keep internal reasoning tight and decisive — stop re-checking settled facts and execute the minimal next batch directly.${todoNote}`
      : state.overthinkHadMultiCall
        ? `You spent ${state.overthinkStreak} consecutive steps with heavy reasoning (>${config.overthinkChars} chars, including >${extremeThreshold}-char bursts). Keep internal reasoning tight and decisive — stop speculative backtracking and execute the minimal next batch directly.${todoNote}`
        : `You spent ${state.overthinkStreak} consecutive steps with >${config.overthinkChars}-char reasoning and <=1 action. Stop speculative backtracking: pick the cheapest decisive read-only check (batched in parallel) or apply the concrete edit now.${todoNote}`
    body = [
      `<focus-anchor trigger="overthink-breaker">`,
      reasonText,
      summary,
      'Note: if a newer user message supersedes the goal above, follow the latest user instruction.',
      '</focus-anchor>',
    ].filter(Boolean).join('\n')
  } else if (kind === 'serial-micro') {
    const mult = isSubagent ? (config.subagentMultiplier ?? 1) : 1
    const microThreshold = Math.ceil(config.serialMicroSteps * mult)
    const singleThreshold = Math.ceil(config.serialSingleCallSteps * mult)
    const isMixedDrip = state.serialMicroStreak < microThreshold && state.serialSingleStreak >= singleThreshold
    const runCodeNote = state.lastSerialHadRunCodeSingle
      ? ' Do not wrap a single `read`/`grep`/`glob`/`bash` call inside `run_code` just to relay the result. Keep filtering and dependent steps in code.'
      : ''
    const lead = isMixedDrip
      ? `You ran ${state.serialSingleStreak} consecutive single-tool steps (re-reading full context cache each step). Batch independent known targets in ONE step (≤8 native \`read\`/\`grep\`/\`glob\` or distinct-file \`edit\`/\`multi_edit\`; >8 mechanical reads or scripted probes via ONE \`run_code\` chunked 16–32).${runCodeNote}${todoNote}`
      : `You ran ${state.serialMicroStreak} consecutive single-call read-only steps (re-reading full context cache each step). Batch known independent \`read\`/\`grep\`/\`glob\` calls together (≤8 native, or ONE \`run_code\` chunked 16–32 for >8 files) instead of serial Bash.${runCodeNote}${todoNote}`
    body = [
      `<focus-anchor trigger="parallel-batching">`,
      lead,
      summary,
      '</focus-anchor>',
    ].filter(Boolean).join('\n')
  } else {
    body = [
      `<focus-anchor trigger="periodic-goal-anchor" step="${state.stepsTotal}">`,
      'Checkpoint to prevent long-run drift (if a newer user message supersedes this, follow the latest user instruction):',
      summary,
      `Stay focused on the concrete completion criteria; batch independent known targets in ONE step (≤8 native; >8 via \`run_code\` chunked 16–32) instead of serial Bash, and stop once verified.${todoNote}`,
      '</focus-anchor>',
    ].filter(Boolean).join('\n')
  }
  const end = '\n</focus-anchor>'
  return body.length > MAX_NOTICE_CHARS && body.endsWith(end) ? `${body.slice(0, MAX_NOTICE_CHARS - end.length - 1)}…${end}` : body.slice(0, MAX_NOTICE_CHARS)
}

export function apply(ctx, rawConfig = {}) {
  const serialMicroSteps = boundInt(rawConfig.serialMicroSteps, 2, 20, DEFAULT_CONFIG.serialMicroSteps)
  const config = {
    overthinkChars: boundInt(rawConfig.overthinkChars, 500, 30_000, DEFAULT_CONFIG.overthinkChars),
    overthinkStreak: boundInt(rawConfig.overthinkStreak, 1, 10, DEFAULT_CONFIG.overthinkStreak),
    serialMicroSteps,
    serialSingleCallSteps: boundInt(rawConfig.serialSingleCallSteps, 3, 20, Math.max(DEFAULT_CONFIG.serialSingleCallSteps, serialMicroSteps + 2)),
    serialMicroCap: boundInt(rawConfig.serialMicroCap, 1, 4, DEFAULT_CONFIG.serialMicroCap),
    goalAnchorInterval: boundInt(rawConfig.goalAnchorInterval, 5, 100, DEFAULT_CONFIG.goalAnchorInterval),
    cooldownSteps: boundInt(rawConfig.cooldownSteps, 1, 50, DEFAULT_CONFIG.cooldownSteps),
    maxPerTurn: boundInt(rawConfig.maxPerTurn, 1, 5, DEFAULT_CONFIG.maxPerTurn),
    subagentMultiplier: typeof rawConfig.subagentMultiplier === 'number' && rawConfig.subagentMultiplier >= 1 && rawConfig.subagentMultiplier <= 4
      ? rawConfig.subagentMultiplier
      : DEFAULT_CONFIG.subagentMultiplier,
  }

  const states = new WeakMap()
  let counter = 0

  const stateFor = (session) => {
    let state = states.get(session)
    if (state === undefined) {
      state = freshState()
      states.set(session, state)
    }
    return state
  }

  const resetOverthink = (state) => {
    state.overthinkStreak = 0
    state.overthinkAllExtreme = false
    state.overthinkHadMultiCall = false
  }

  const observe = (session, event, replay = false) => {
    const state = stateFor(session)
    const effect = foldEvidence(state.evidence, event, session.header?.cwd)
    for (const p of effect?.changes ?? []) recordModifiedFile(state, p)
    if (state.pending?.kind === 'stale-check' && !confirmedStale(state.evidence)) state.pending = null
    if (event.type === 'goal/change') state.pending = null
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      if (event.type === 'turn/end') {
        state.evidence.check = null
        state.evidence.checks.clear()
      }
      state.warningsThisTurn = 0
      state.warningsByKind = { overthink: 0, 'serial-micro': 0, 'goal-anchor': 0 }
      state.singleId = undefined
      state.pendingRunCode = null
      state.lastSerialHadRunCodeSingle = false
      state.pending = null
      state.injected = false
      return
    }
    if (event.type === 'compaction/end') {
      if (event.data?.error !== undefined) return
      // Compaction carries its own deterministic state ledger; reset drift counters cleanly.
      state.stepsSinceAnchor = 0
      resetOverthink(state)
      state.serialMicroStreak = 0
      state.serialSingleStreak = 0
      state.pendingRunCode = null
      state.lastSerialHadRunCodeSingle = false
      state.stepsSinceNotice = 0
      state.pending = null
      state.injected = false
      return
    }
    if (event.type === 'tool/ptc-dispatch-start' || event.type === 'tool/ptc-dispatch') {
      const pending = state.pendingRunCode
      const d = event.data
      if (!pending || d?.parentCallId !== pending.callId) return
      if (event.type === 'tool/ptc-dispatch-start') {
        pending.count++
        pending.child = d
      } else if (failedResult(d) || (d.name === 'bash' && d.meta?.leanBash && receiptCommandStatus(d) !== 'ok')) {
        pending.failed = true
      }
      return
    }
    if (event.type === 'tool/result') {
      const pending = state.pendingRunCode
      const id = callIdOf(event.data)
      if (pending && id === pending.callId) {
        state.pendingRunCode = null
        if (pending.count === 1 && !pending.failed && !failedResult(event.data)
            && directWrapper(pending.code, pending.child)) {
          const kind = singleWork(pending.child)
          if (kind) {
            state.serialSingleStreak = pending.priorSingleStreak + 1
            state.serialMicroStreak = kind === 'read' ? pending.priorMicroStreak + 1 : 0
            state.lastSerialHadRunCodeSingle = true
          }
        }
      } else if (id && id === state.singleId && (failedResult(event.data)
          || (event.data?.meta?.leanBash && receiptCommandStatus(event.data) !== 'ok'))) {
        state.serialSingleStreak = state.serialMicroStreak = 0
        state.lastSerialHadRunCodeSingle = false
      }
      return
    }
    if (event.type === 'user/message') {
      const kind = receiptKind(event.data)
      if (kind !== undefined) {
        if (!replay && state.pending?.id !== event.data.id) return
        state.warningsThisTurn += 1
        state.warningsByKind[kind] = (state.warningsByKind[kind] ?? 0) + 1
        state.stepsSinceNotice = 0
        if (kind === 'overthink') resetOverthink(state)
        else if (kind === 'serial-micro') { state.serialMicroStreak = 0; state.serialSingleStreak = 0; state.lastSerialHadRunCodeSingle = false }
        else if (kind === 'goal-anchor') state.stepsSinceAnchor = 0
        else if (kind === 'stale-check') state.warnedCheck = state.evidence.check?.id
        if (state.standaloneTodoCount >= 2) state.standaloneTodoCount = 0
        state.pending = null
        state.injected = false
        return
      }
      const text = humanDirection(event.data)
      if (text) {
        state.pending = null
        if (!state.originalGoal) {
          state.originalGoal = clip(text, MAX_GOAL_CHARS)
        } else {
          state.followUps.push(clip(text, MAX_FOLLOWUP_CHARS))
          if (state.followUps.length > MAX_FOLLOWUPS) state.followUps.shift()
        }
        // Fresh user steering resets streak counters.
        state.stepsSinceAnchor = 0
        state.overthinkStreak = 0
        state.serialMicroStreak = 0
        state.serialSingleStreak = 0
        state.pendingRunCode = null
        state.lastSerialHadRunCodeSingle = false
      }
      return
    }
    if (event.type === 'assistant/message') {
      const content = event.data?.message?.content ?? event.data?.content
      if (!Array.isArray(content)) return
      let rChars = 0
      const tcalls = []
      for (const block of content) {
        if (block?.type === 'reasoning' && typeof block.text === 'string') rChars += block.text.length
        if (block?.type === 'tool-call') tcalls.push(block)
      }
      state.pendingRunCode = null
      // Pure final-answer step (0 tool calls) resets execution streaks.
      if (tcalls.length === 0) {
        resetOverthink(state)
        state.serialMicroStreak = 0
        state.serialSingleStreak = 0
        state.lastSerialHadRunCodeSingle = false
        return
      }
      state.stepsTotal += 1
      state.stepsSinceAnchor += 1
      state.stepsSinceNotice += 1

      const extremeOverthinkChars = Math.max(config.overthinkChars * 3, 9000)
      const isExtreme = rChars >= extremeOverthinkChars
      if (isExtreme || (rChars >= config.overthinkChars && tcalls.length <= 1)) {
        const starting = state.overthinkStreak === 0
        state.overthinkStreak += 1
        state.overthinkAllExtreme = starting ? isExtreme : (state.overthinkAllExtreme && isExtreme)
        state.overthinkHadMultiCall = starting ? (tcalls.length > 1) : (state.overthinkHadMultiCall || tcalls.length > 1)
      } else {
        resetOverthink(state)
      }

      const single = tcalls.length === 1 ? tcalls[0] : undefined
      state.singleId = single?.id
      if (single?.name === 'run_code' && single.id) {
        state.pendingRunCode = {
          callId: single.id, code: parseArguments(single.arguments)?.code, count: 0,
          priorSingleStreak: state.serialSingleStreak, priorMicroStreak: state.serialMicroStreak,
        }
      }
      const kind = singleWork(single)
      state.serialMicroStreak = kind === 'read' ? state.serialMicroStreak + 1 : 0
      state.serialSingleStreak = kind ? state.serialSingleStreak + 1 : 0
      if (!kind) state.lastSerialHadRunCodeSingle = false

      if (tcalls.length === 1 && tcalls[0].name === 'todo_write') state.standaloneTodoCount += 1

    }
  }

  const scan = (session, skipSeq) => {
    const state = freshState()
    states.set(session, state)
    if (typeof session?.ownEvents !== 'function') return state
    for (const event of session.ownEvents()) {
      if (event?.seq === skipSeq) continue
      observe(session, event, true)
    }
    return state
  }

  const capForKind = (kind) => kind === 'serial-micro' ? config.serialMicroCap : (KIND_CAPS_PER_TURN[kind] ?? 1)
  const canFireKind = (state, kind) => (state.warningsByKind[kind] ?? 0) < capForKind(kind)

  const pickTrigger = (state, isSubagent) => {
    if (state.warningsThisTurn >= config.maxPerTurn) return undefined
    if (state.stepsSinceNotice < config.cooldownSteps) return undefined
    if (canFireKind(state, 'stale-check') && confirmedStale(state.evidence) && state.warnedCheck !== state.evidence.check.id) return 'stale-check'
    const mult = isSubagent ? config.subagentMultiplier : 1
    if (canFireKind(state, 'overthink') && state.overthinkStreak >= Math.ceil(config.overthinkStreak * mult)) return 'overthink'
    if (canFireKind(state, 'serial-micro') && state.serialMicroStreak >= Math.ceil(config.serialMicroSteps * mult)) return 'serial-micro'
    if (canFireKind(state, 'goal-anchor') && (state.evidence.goal || state.originalGoal) && state.stepsSinceAnchor >= Math.ceil(config.goalAnchorInterval * mult)) return 'goal-anchor'
    if (canFireKind(state, 'serial-micro') && state.serialSingleStreak >= Math.ceil(config.serialSingleCallSteps * mult)) return 'serial-micro'
    return undefined
  }

  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event) return
      if (typeof session.isOwnSeq === 'function' && !session.isOwnSeq(event.seq)) return
      const cold = !states.has(session) && typeof session.ownEvents === 'function'
      if (cold) scan(session, event.seq)
      observe(session, event, cold)
    } catch { /* fail open */ }
  })

  ctx.on('agent/pre-step', async ({ agent, step, messages }, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter') return decision
      const incoming = Array.isArray(decision.messages) ? decision.messages : []
      // 新指令此时尚未写入历史。让本步先交付用户消息，过滤掉的输入也不能被提醒重新唤醒。
      if (incoming.length === 0 && (step === 1 || messages?.length > 0)) return decision
      if (incoming.some(m => m?.source?.kind === 'user' && humanDirection(m))) return decision
      const session = agent?.session
      if (!session) return decision
      const state = states.get(session) ?? scan(session)
      if (state.pending === null) {
        const isSubagent = session.header?.origin === 'subagent' || (session.header?.delegationDepth ?? 0) > 0
        const kind = pickTrigger(state, isSubagent)
        if (kind !== undefined) {
          state.pending = {
            id: `lean-focus-${kind}-${String(step)}-${++counter}`,
            kind,
            text: buildFocusNotice(kind, state, config, isSubagent),
          }
        }
      }
      if (state.pending === null) return decision
      const priority = state.pending.kind === 'overthink' ? 80 : state.pending.kind === 'serial-micro' ? 70 : 50
      const notice = {
        id: state.pending.id,
        role: 'user',
        content: [{ type: 'text', text: state.pending.text }],
        source: { kind: NOTICE_SOURCE, form: 'notice', summary: `focus guard (${state.pending.kind})` },
      }
      const { accepted, decision: nextDecision } = arbitrateStepNotice(session, step, decision, notice, {
        mandatory: false,
        priority,
        onDisplaced: () => {
          state.injected = false
          if (state.pending?.id === notice.id) state.pending = null
        },
      })
      if (!accepted) {
        // Clear rejected advisory notice so it cannot linger as a zombie pending
        // entry and fire stale on a later step after streaks reset.
        state.injected = false
        if (state.pending?.id === notice.id) state.pending = null
        return decision
      }
      state.injected = true
      return nextDecision
    } catch {
      return decision
    }
  })

  ctx.on('session/disposed', (session) => {
    if (session !== undefined && session !== null) {
      states.delete(session)
      clearStepNoticeSession(session)
    }
  })
}
