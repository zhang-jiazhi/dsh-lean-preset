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
import { isReadOnlyBashCommand } from './bash-readonly-check.mjs?release=20261208-parallel'
import { arbitrateStepNotice, clearStepNoticeSession } from './notice-bus.mjs?release=20261208-final'

export const name = 'lean-focus-drift-guard'
export const inject = []

const NOTICE_SOURCE = `plugin:${name}`
const READONLY_SINGLE_TOOLS = new Set(['read', 'grep', 'glob', 'read_image'])
const WRITE_TOOLS = new Set(['write', 'edit', 'multi_edit', 'apply_patch'])
const MAX_NOTICE_CHARS = 750
const MAX_GOAL_CHARS = 280
const MAX_FOLLOWUP_CHARS = 120
const MAX_FOLLOWUPS = 3
const MAX_TRACKED_FILES = 6

const DEFAULT_CONFIG = Object.freeze({
  overthinkChars: 3000,
  overthinkStreak: 2,
  serialMicroSteps: 4,
  goalAnchorInterval: 20,
  cooldownSteps: 6,
  maxPerTurn: 3,
  subagentMultiplier: 1.5,
})

const KIND_CAPS_PER_TURN = Object.freeze({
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

const extractUserText = (data) => {
  const blocks = data?.content ?? data?.message?.content
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(b => b?.type === 'text' && typeof b.text === 'string')
    .map(b => b.text)
    .join('\n')
    .trim()
}

const isHumanPromptEvent = (data) => {
  const src = data?.source?.kind
  if (typeof src === 'string' && src !== 'user') return false
  const text = extractUserText(data)
  if (text.length === 0) return false
  if (text.startsWith('<system-reminder>')) return false
  return true
}

const parseArgs = (raw) => {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const isSingleReadOnlyProbe = (tcalls) => {
  if (tcalls.length !== 1) return false
  const tc = tcalls[0]
  if (READONLY_SINGLE_TOOLS.has(tc?.name)) return true
  if (tc?.name === 'bash') {
    const args = parseArgs(tc.arguments)
    return typeof args?.command === 'string' && isReadOnlyBashCommand(args.command)
  }
  return false
}

const receiptKind = (data) => {
  if (data?.source?.kind !== NOTICE_SOURCE || data.source.form !== 'notice' || typeof data.id !== 'string') return undefined
  return /^lean-focus-(overthink|serial-micro|goal-anchor)-\d+-\d+$/.exec(data.id)?.[1]
}

function freshState() {
  return {
    originalGoal: '',
    followUps: [],
    modifiedFiles: [],
    stepsTotal: 0,
    stepsSinceAnchor: 0,
    stepsSinceNotice: 999,
    overthinkStreak: 0,
    serialMicroStreak: 0,
    standaloneTodoCount: 0,
    warningsThisTurn: 0,
    warningsByKind: { overthink: 0, 'serial-micro': 0, 'goal-anchor': 0 },
    pending: null,
    injected: false,
  }
}

function recordModifiedFile(state, rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) return
  const short = rawPath.trim().split('/').slice(-2).join('/')
  const idx = state.modifiedFiles.indexOf(short)
  if (idx >= 0) state.modifiedFiles.splice(idx, 1)
  state.modifiedFiles.push(short)
  if (state.modifiedFiles.length > MAX_TRACKED_FILES) state.modifiedFiles.shift()
}

function formatGoalSummary(state) {
  const lines = []
  if (state.originalGoal) lines.push(`Goal: ${state.originalGoal}`)
  if (state.followUps.length > 0) {
    lines.push(`Later user constraints: ${state.followUps.map((f, i) => `(${i + 1}) ${f}`).join(' | ')}`)
  }
  if (state.modifiedFiles.length > 0) {
    lines.push(`Modified so far: ${state.modifiedFiles.join(', ')}`)
  }
  return lines.join('\n')
}

export function buildFocusNotice(kind, state, config) {
  const todoNote = state.standaloneTodoCount >= 2
    ? ' Also: batch `todo_write` alongside a real tool call instead of spending a standalone turn on it.'
    : ''
  const summary = formatGoalSummary(state)
  let body
  if (kind === 'overthink') {
    body = [
      `<focus-anchor trigger="overthink-breaker">`,
      `You spent ${state.overthinkStreak} consecutive steps with >${config.overthinkChars}-char reasoning and <=1 action. Stop speculative backtracking: pick the cheapest decisive read-only check (batched in parallel) or apply the concrete edit now.${todoNote}`,
      summary,
      'Note: if a newer user message supersedes the goal above, follow the latest user instruction.',
      '</focus-anchor>',
    ].filter(Boolean).join('\n')
  } else if (kind === 'serial-micro') {
    body = [
      `<focus-anchor trigger="parallel-batching">`,
      `You ran ${state.serialMicroStreak} consecutive single-call read-only steps. Combine independent \`read\`/\`grep\`/\`glob\`/read-only \`bash\` checks into one parallel turn, or move straight to editing/verification once evidence is sufficient.${todoNote}`,
      summary,
      '</focus-anchor>',
    ].filter(Boolean).join('\n')
  } else {
    body = [
      `<focus-anchor trigger="periodic-goal-anchor" step="${state.stepsTotal}">`,
      'Checkpoint to prevent long-run drift (if a newer user message supersedes this, follow the latest user instruction):',
      summary,
      `Stay focused on the concrete completion criteria; batch independent checks in parallel and stop once verified.${todoNote}`,
      '</focus-anchor>',
    ].filter(Boolean).join('\n')
  }
  return body.slice(0, MAX_NOTICE_CHARS)
}

export function apply(ctx, rawConfig = {}) {
  const config = {
    overthinkChars: boundInt(rawConfig.overthinkChars, 500, 30_000, DEFAULT_CONFIG.overthinkChars),
    overthinkStreak: boundInt(rawConfig.overthinkStreak, 1, 10, DEFAULT_CONFIG.overthinkStreak),
    serialMicroSteps: boundInt(rawConfig.serialMicroSteps, 2, 20, DEFAULT_CONFIG.serialMicroSteps),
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

  const observe = (session, event, replay = false) => {
    const state = stateFor(session)
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      state.warningsThisTurn = 0
      state.warningsByKind = { overthink: 0, 'serial-micro': 0, 'goal-anchor': 0 }
      state.pending = null
      state.injected = false
      return
    }
    if (event.type === 'compaction/end') {
      if (event.data?.error !== undefined) return
      // Compaction carries its own deterministic state ledger; reset drift counters cleanly.
      state.stepsSinceAnchor = 0
      state.overthinkStreak = 0
      state.serialMicroStreak = 0
      state.stepsSinceNotice = 0
      state.pending = null
      state.injected = false
      return
    }
    if (event.type === 'user/message') {
      const kind = receiptKind(event.data)
      if (kind !== undefined) {
        if (!replay && state.pending?.id !== event.data.id) return
        state.warningsThisTurn += 1
        state.warningsByKind[kind] = (state.warningsByKind[kind] ?? 0) + 1
        state.stepsSinceNotice = 0
        if (kind === 'overthink') state.overthinkStreak = 0
        else if (kind === 'serial-micro') state.serialMicroStreak = 0
        else if (kind === 'goal-anchor') state.stepsSinceAnchor = 0
        if (state.standaloneTodoCount >= 2) state.standaloneTodoCount = 0
        state.pending = null
        state.injected = false
        return
      }
      if (isHumanPromptEvent(event.data)) {
        const text = extractUserText(event.data)
        if (!state.originalGoal) {
          state.originalGoal = clip(text, MAX_GOAL_CHARS)
        } else {
          state.followUps.push(clip(text, MAX_FOLLOWUP_CHARS))
          if (state.followUps.length > MAX_FOLLOWUPS) state.followUps.shift()
        }
        // Fresh user steering resets streak counters.
        state.overthinkStreak = 0
        state.serialMicroStreak = 0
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
      // Pure final-answer step (0 tool calls) resets execution streaks.
      if (tcalls.length === 0) {
        state.overthinkStreak = 0
        state.serialMicroStreak = 0
        return
      }
      state.stepsTotal += 1
      state.stepsSinceAnchor += 1
      state.stepsSinceNotice += 1

      if (rChars >= config.overthinkChars && tcalls.length <= 1) state.overthinkStreak += 1
      else state.overthinkStreak = 0

      if (isSingleReadOnlyProbe(tcalls)) state.serialMicroStreak += 1
      else state.serialMicroStreak = 0

      if (tcalls.length === 1 && tcalls[0].name === 'todo_write') state.standaloneTodoCount += 1

      for (const tc of tcalls) {
        if (WRITE_TOOLS.has(tc.name)) {
          const args = parseArgs(tc.arguments)
          if (typeof args?.file_path === 'string') recordModifiedFile(state, args.file_path)
        }
      }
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

  const canFireKind = (state, kind) => (state.warningsByKind[kind] ?? 0) < (KIND_CAPS_PER_TURN[kind] ?? 1)

  const pickTrigger = (state, isSubagent) => {
    if (state.warningsThisTurn >= config.maxPerTurn) return undefined
    if (state.stepsSinceNotice < config.cooldownSteps) return undefined
    const mult = isSubagent ? config.subagentMultiplier : 1
    if (canFireKind(state, 'overthink') && state.overthinkStreak >= Math.ceil(config.overthinkStreak * mult)) return 'overthink'
    if (canFireKind(state, 'serial-micro') && state.serialMicroStreak >= Math.ceil(config.serialMicroSteps * mult)) return 'serial-micro'
    if (canFireKind(state, 'goal-anchor') && state.originalGoal && state.stepsSinceAnchor >= Math.ceil(config.goalAnchorInterval * mult)) return 'goal-anchor'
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

  ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    const decision = await next()
    try {
      if (decision?.kind !== 'enter') return decision
      const incoming = Array.isArray(decision.messages) ? decision.messages : []
      if (step === 1 && incoming.length === 0) return decision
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
            text: buildFocusNotice(kind, state, config),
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
      if (!accepted) return decision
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
