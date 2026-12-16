/**
 * 20261129-opt6 — lean-todo-anchor: keep the model's task list created for
 * multi-step work and updated item-by-item rather than batch-checked at the end.
 *
 * Three non-blocking advisory mechanisms (zero tool catalog churn):
 *
 *  1. POST-COMPACTION RE-ANCHOR: after a real compaction checkpoint, echo the
 *     open todo list once so summarization cannot drop authoritative state.
 *
 *  2. CROSS-TURN STALE-PLAN NUDGE: counts assistant steps since the last
 *     `todo/write` WITHOUT resetting on `turn/start` (background subagent
 *     settlements open new turns and previously reset the clock to 0 on every
 *     callback). Tightened default `staleSteps: 6` with explicit anti-batching
 *     guidance (mark each item `completed` immediately on completion).
 *
 *  3. OPT-IN MISSING-PLAN NUDGE (`missingPlanSteps > 0`): for root sessions
 *     not in plan mode that run multi-step tool work (`missingSteps >=
 *     missingPlanSteps` and `missingToolCalls >= missingPlanMinToolCalls`) with
 *     no open todo list yet, deliver one short advisory reminder per user task.
 */

import { arbitrateStepNotice, clearStepNoticeSession } from './notice-bus.mjs?release=20261210-redteam'
import { callIdOf, failedResult, parseArguments, isCheck, receiptCommandStatus } from './session-evidence.mjs?release=20261216-opt13'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'lean-todo-anchor'
const NOTICE_SOURCE = `plugin:${name}`

/** Durable state, gated by this Agent's current legacy Todo availability. */
export const inject = ['tools']

/** Steps without a todo update before the stale-plan nudge. */
const DEFAULT_STALE_STEPS = 12

/** Subagent stale threshold: looser than root so short subagents stay quiet while long ones stay updated (0 disables). */
const DEFAULT_SUBAGENT_STALE_STEPS = 15

/** Reminders allowed per turn. */
const DEFAULT_MAX_PER_TURN = 2

/**
 * Minimum open items before a stale nudge is worth sending.
 *
 * A list with one or two open items means the model is finishing the last
 * tasks; nudging there produces a full-list rewrite for no supervision gain.
 * Measured on session-f4c55561: 33% of stale nudges fired with <=2 open items,
 * and 50% did across the four sessions recorded after 2026-12-07. Default 1
 * preserves the historical behaviour; lean.patch.yml raises it to 3.
 */
const DEFAULT_STALE_MIN_OPEN_ITEMS = 1

/** Default missing-plan threshold: 0 = opt-in (enabled explicitly in lean.patch.yml). */
const DEFAULT_MISSING_PLAN_STEPS = 0
const DEFAULT_MISSING_PLAN_MIN_TOOL_CALLS = 4

/** Hard cap on step bounds, so a bad config cannot flood or overflow. */
const HARD_STEP_CAP = 200

/** A reminder must never become the payload of a step. */
const MAX_TEXT_CHARS = 1200

/** Cap the list echo: a long list is exactly when a full echo costs most. */
const MAX_TODOS_ECHOED = 12

const STATUS_MARK = { completed: 'x', in_progress: '>', pending: ' ' }

/** Tools that explicitly hand control back to the user or wait on an external party. */
const PAUSE_HANDOFF_TOOLS = new Set([
  'ask_user_question',
  'exit_plan_mode',
])

/** Meta/orientation/wait calls that do not indicate multi-step implementation progress. */
const NON_WORK_TOOLS = new Set([
  'todo_write',
  'rule_load',
  'skill_load',
  'skill_search',
  'ask_user_question',
  'exit_plan_mode',
  'list_agents',
  'wait_agent',
  'job_output',
  'job_list',
])

/** Clamp a configured step count into 1..HARD_STEP_CAP. */
function boundSteps(value) {
  if (!Number.isSafeInteger(value) || value < 1) return DEFAULT_STALE_STEPS
  return Math.min(value, HARD_STEP_CAP)
}

/** Clamp an opt-in step/tool-call threshold into 0..HARD_STEP_CAP. */
function boundOptionalThreshold(value, fallback) {
  if (!Number.isSafeInteger(value) || value < 0) return fallback
  return Math.min(value, HARD_STEP_CAP)
}

/** Clamp a configured reminder budget into 1..5. */
function boundWarnings(value) {
  if (!Number.isSafeInteger(value) || value < 1) return DEFAULT_MAX_PER_TURN
  return Math.min(value, 5)
}

/** Clamp a configured open-item floor into 1..MAX_TODOS_ECHOED (1 = no extra gate). */
function boundMinOpenItems(value) {
  if (!Number.isSafeInteger(value) || value < 1) return DEFAULT_STALE_MIN_OPEN_ITEMS
  return Math.min(value, MAX_TODOS_ECHOED)
}

/**
 * Read one durable `todo/write` payload.
 *
 * The tool replaces the whole list every call, so the LAST write is the
 * current state; entries are narrowed to the wire shape and never trusted.
 * @param {unknown} data - the event's `data`.
 * @returns {Array<{ content: string, status: string }> | undefined} todos when shaped, else undefined.
 */
export function parseTodos(data) {
  const todos = data?.todos
  if (!Array.isArray(todos)) return undefined
  const out = []
  for (const item of todos) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.content !== 'string' || item.content.length === 0) continue
    const status = typeof item.status === 'string' ? item.status : 'pending'
    out.push({ content: item.content, status })
  }
  return out
}

/** Unfinished items only: a completed list needs no anchor. */
const openTodos = (todos) => (todos ?? []).filter((todo) => todo.status !== 'completed')

/** Return the tool-call blocks inside an `assistant/message` event. */
function assistantToolCalls(eventData) {
  const content = eventData?.message?.content ?? eventData?.content
  if (!Array.isArray(content)) return []
  return content.filter((block) => block?.type === 'tool-call' && typeof block.name === 'string')
}

/** 经 tool_gateway 调用的元/等待类工具同样不算实质工作；发现类查询也不算。 */
function isNonWorkToolCall(block) {
  if (typeof block?.name !== 'string') return false
  if (NON_WORK_TOOLS.has(block.name)) return true
  if (block.name !== 'tool_gateway') return false
  let args = block.arguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return false }
  }
  if (!args || typeof args !== 'object') return false
  if (args.action === 'search' || args.action === 'describe' || args.action === 'list') return true
  if (Array.isArray(args.calls)) return args.calls.length > 0 && args.calls.every(item => NON_WORK_TOOLS.has(item?.name))
  return typeof args.name === 'string' && NON_WORK_TOOLS.has(args.name)
}

/** Count substantive tool-call blocks inside an `assistant/message` event. */
function countWorkToolCalls(eventData) {
  let count = 0
  for (const block of assistantToolCalls(eventData)) {
    if (!isNonWorkToolCall(block)) count += 1
  }
  return count
}

/** True when an assistant step only ran wait/meta tools (e.g. job_output/wait_agent) and made no work progress. */
function isPureWaitOrMetaStep(eventData) {
  const content = eventData?.message?.content ?? eventData?.content
  if (!Array.isArray(content)) return false
  let sawTool = false
  for (const block of content) {
    if (block?.type !== 'tool-call' || typeof block.name !== 'string') continue
    sawTool = true
    if (!isNonWorkToolCall(block)) return false
  }
  return sawTool
}

/** One bounded line per item, nothing else. */
function listTodoText(todos) {
  const shown = todos.slice(0, MAX_TODOS_ECHOED)
  const lines = shown.map((todo) => `- [${STATUS_MARK[todo.status] ?? ' '}] ${todo.content}`)
  if (todos.length > shown.length) lines.push(`- … ${String(todos.length - shown.length)} more`)
  return lines.join('\n')
}

/**
 * Stale nudge: concise reminder enforcing immediate per-item updates
 * instead of waiting to batch multiple completions at the end.
 */
function staleText(steps, todos) {
  const active = todos.find((todo) => todo.status === 'in_progress')
  const remaining = openTodos(todos).length
  const status = active !== undefined ? `Marked in progress: ${active.content}` : 'No item is currently marked in_progress.'
  return `Todo list has not been updated for ${String(steps)} steps (${String(remaining)} item(s) still open; ${status}). If any step finished or focus shifted, batch todo_write in the same turn alongside your next real tool call to mark each item completed immediately (do not wait and batch, and do not spend a standalone turn only updating todos).`.slice(0, MAX_TEXT_CHARS)
}

function anchorText(todos) {
  return [
    'Context was just compacted; the checkpoint may have compressed your plan away. Current todo list:',
    listTodoText(todos),
    '',
    'Continue from the in-progress item, and batch todo_write alongside your next tool call immediately as each item finishes (do not batch completions at the end or spend a standalone turn on todos).',
  ].join('\n').slice(0, MAX_TEXT_CHARS)
}

function missingPlanText(steps, toolCalls) {
  return [
    `This task has run for ${String(steps)} steps (${String(toolCalls)} tool calls) with no open todo list yet.`,
    'If this is a multi-step task, call todo_write now (batched in the same turn alongside your next real tool call; do not spend a standalone turn on todos) to split remaining work into concrete items, mark the active step in_progress, and mark each step completed immediately as it finishes (do not batch updates at the end). Skip if you are already ready to deliver the final answer.',
  ].join('\n').slice(0, MAX_TEXT_CHARS)
}

function closeoutText(todos) {
  const open = openTodos(todos)
  const shown = open.slice(0, MAX_TODOS_ECHOED)
  const lines = shown.map((todo) => `- [${STATUS_MARK[todo.status] ?? ' '}] ${todo.content}`)
  if (open.length > shown.length) lines.push(`- … ${String(open.length - shown.length)} more`)
  return [
    `Todo closeout check: this turn is about to finish with ${String(open.length)} open todo item(s) still unclosed:`,
    ...lines,
    'Call `todo_write` now to mark completed items `completed` (and drop/update obsolete ones) before concluding. If any item is genuinely blocked or waiting on user confirmation, keep its honest status and reply briefly without faking completion.',
  ].join('\n').slice(0, MAX_TEXT_CHARS)
}

function receiptKind(message) {
  if (message?.source?.kind !== NOTICE_SOURCE || message.source.form !== 'notice' || typeof message.id !== 'string') return
  return /^lean-todo-(anchor|stale|missing|finish|closeout)-\d+-\d+$/.exec(message.id)?.[1]
}

// 只给明确的最后验证项搭车。收据是送达凭据，不代表 Todo 已完成。
function canFinish(state) {
  const open = openTodos(state.todos)
  return open.length === 1 && open[0].status === 'in_progress'
    && /(?:验证|核验|回归|测试|检查|验收|复验|\b(?:tests?|testing|verify|verification|lint|typecheck|validation)\b)/i.test(open[0].content)
    && state.verified && !state.failed && !state.checks.size && state.workStepsSinceTodo > 0
    && !state.activeJobs.size && !state.lastToolStepPaused
}

function resetFinish(state) {
  state.verified = state.failed = state.finishDelivered = false
  state.checks.clear()
  if (state.pending?.kind === 'finish') state.pending = null
}

function observeCheck(state, event) {
  const d = event.data ?? {}
  if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
    const id = event.type === 'tool/call' ? d.callId : d.subCallId
    if (d.name === 'bash' && id && isCheck(parseArguments(d.arguments)?.command)) state.checks.add(id)
    else if (['edit','write','multi_edit','apply_patch','ssh','bash'].includes(d.name)) {
      state.checks.clear()
      state.verified = false
    }
  } else if (event.type === 'tool/result' || event.type === 'tool/ptc-dispatch') {
    const id = event.type === 'tool/result' ? callIdOf(d) : d.subCallId
    const check = state.checks.delete(id)
    if (failedResult(d) || ((check || d.meta?.leanBash) && receiptCommandStatus(d) !== 'ok')) state.failed = true
    else if (check) state.verified = true
  }
}

function freshState() {
  return {
    todos: undefined,
    steps: 0,
    workStepsSinceTodo: 0,
    lastToolStepPaused: false,
    closeoutNudged: false,
    checks: new Set(), verified: false, failed: false, finishDelivered: false,
    activeJobs: new Set(),
    warnings: 0,
    ignoredStale: 0,
    pending: null,
    anchored: false,
    injected: false,
    missingSteps: 0,
    missingToolCalls: 0,
    missingReminded: false,
  }
}

/** Per-session reminder state, discarded when the session leaves the store. */
function stateFor(states, session) {
  let state = states.get(session)
  if (state === undefined) {
    state = freshState()
    states.set(session, state)
  }
  return state
}

export function apply(ctx, config = {}) {
  const staleSteps = boundSteps(config.staleSteps)
  const subagentStaleSteps = boundOptionalThreshold(config.subagentStaleSteps, DEFAULT_SUBAGENT_STALE_STEPS)
  const staleBackoff = config.staleBackoff === true
  const maxPerTurn = boundWarnings(config.maxAnchorsPerTurn)
  const staleMinOpenItems = boundMinOpenItems(config.staleMinOpenItems)
  const missingPlanSteps = boundOptionalThreshold(config.missingPlanSteps, DEFAULT_MISSING_PLAN_STEPS)
  const missingPlanMinToolCalls = boundOptionalThreshold(config.missingPlanMinToolCalls, DEFAULT_MISSING_PLAN_MIN_TOOL_CALLS)
  const closeoutGate = config.closeoutGate !== false
  const tools = ctx.tools
  const states = new WeakMap()
  let counter = 0

  const currentStaleThreshold = (state, isSubagent = false) => {
    const base = isSubagent ? subagentStaleSteps : staleSteps
    if (!staleBackoff) return base
    const mult = 2 ** Math.min(state.ignoredStale, 2)
    return Math.min(HARD_STEP_CAP, base * mult)
  }

  /** Fold one durable event into the session's state; returns nothing. */
  function observe(session, event, replay = false) {
    const state = stateFor(states, session)
    if (event.type === 'turn/start' || event.type === 'turn/end') {
      // The per-turn budget and any uncommitted reminder belong to the turn
      // that ended. Preserve both `steps` and `ignoredStale` across turns so
      // background callbacks do not defeat exponential backoff or reset the clock.
      state.warnings = 0
      state.workStepsSinceTodo = 0
      state.lastToolStepPaused = false
      state.closeoutNudged = false
      resetFinish(state)
      state.pending = null
      state.injected = false
      return
    }
    if (event.type === 'workspace-root/change') resetFinish(state)
    if (closeoutGate && state.todos && event.type?.startsWith('tool/')) observeCheck(state, event)
    if (event.type === 'plan/mode') {
      if (typeof event.data?.active === 'boolean') state.planModeActive = event.data.active
      return
    }
    if (event.type === 'job/registered') {
      if (typeof event.data?.jobId === 'string' && event.data.jobId.length > 0) {
        state.activeJobs.add(event.data.jobId)
      }
      return
    }
    if (event.type === 'job/settled') {
      if (typeof event.data?.jobId === 'string') state.activeJobs.delete(event.data.jobId)
      return
    }
    if (event.type === 'todo/write') {
      const todos = parseTodos(event.data)
      if (todos === undefined) return
      resetFinish(state)
      state.todos = todos
      state.steps = 0
      state.workStepsSinceTodo = 0
      // Reset per-turn warning budget & backoff whenever the model genuinely
      // updates its todo list so long single-turn runs (100-700 steps) remain
      // supervised instead of going silent after the first few updates.
      state.warnings = 0
      state.ignoredStale = 0
      state.missingSteps = 0
      state.missingToolCalls = 0
      state.missingReminded = false
      if (state.pending?.kind === 'stale' || state.pending?.kind === 'missing') state.pending = null
      else if (state.pending?.kind === 'anchor' && state.injected !== true) state.pending = null
      return
    }
    if (event.type === 'compaction/end') {
      // `compaction/end` also fires for failed compactions; only a real
      // checkpoint with open todos needs re-anchoring — arming `anchored` when
      // no open todos exist leaves a ghost flag that fires right after a future
      // `todo_write` creates a brand-new list.
      if (event.data?.error !== undefined) return
      resetFinish(state)
      if (openTodos(state.todos).length > 0) state.anchored = true
      state.warnings = 0
      state.ignoredStale = 0
      return
    }
    if (event.type === 'assistant/message') {
      const calls = assistantToolCalls(event.data)
      const workCalls = countWorkToolCalls(event.data)
      if (calls.length > 0) {
        state.finishDelivered = false
        state.verified = false
        state.checks.clear()
        state.lastToolStepPaused = calls.some((block) => PAUSE_HANDOFF_TOOLS.has(block.name))
          || calls.every((block) => block.name === 'wait_agent')
      }
      if (openTodos(state.todos).length > 0) {
        if (!isPureWaitOrMetaStep(event.data)) state.steps += 1
        if (workCalls > 0) state.workStepsSinceTodo += 1
      } else {
        state.missingSteps += 1
        state.missingToolCalls += workCalls
      }
      return
    }
    if (event.type === 'user/message') {
      const kind = receiptKind(event.data)
      if (kind !== undefined) {
        if (!replay && state.pending?.id !== event.data.id) return
        // On replay there is no pending queue; the durable receipt is the ack.
        // Post-compaction `anchor` is mandatory state restoration and must not
        // consume the per-turn stale/missing warning budget.
        if (kind === 'anchor') {
          state.anchored = false
          state.steps = Math.max(0, state.steps - staleSteps)
        } else if (kind === 'stale') {
          state.warnings += 1
          const isSubagent = session?.header?.origin === 'subagent'
          const threshold = currentStaleThreshold(state, isSubagent)
          state.steps = Math.max(0, state.steps - threshold)
          state.ignoredStale += 1
        } else if (kind === 'missing') {
          state.warnings += 1
          state.missingReminded = true
        } else if (kind === 'finish') {
          state.warnings++
          state.finishDelivered = true
        } else if (kind === 'closeout') {
          state.closeoutNudged = true
        }
        state.pending = null
        state.injected = false
        return
      }
      const sourceKind = event.data?.source?.kind
      if (sourceKind === 'user' || sourceKind === 'subagent-settled') resetFinish(state)
      if (sourceKind === 'user') {
        if (openTodos(state.todos).length === 0) {
          // A fresh human prompt when no open todos remain starts a new task
          // window for the one-time missing-plan check.
          state.missingSteps = 0
          state.missingToolCalls = 0
          state.missingReminded = false
          if (state.pending?.kind === 'missing' && state.injected !== true) state.pending = null
        } else {
          // Mid-turn human steering on an active todo list restores supervision
          // budget so long single-turn runs do not go blind after steering.
          state.warnings = 0
          state.ignoredStale = 0
        }
      } else if (sourceKind === 'subagent-settled' && openTodos(state.todos).length > 0) {
        // Background subagent settlement is a major milestone boundary; restore
        // warning budget (keep backoff bounded) so completed sub-work gets checked off.
        state.warnings = 0
        state.ignoredStale = Math.min(state.ignoredStale, 1)
      }
    }
  }

  /**
   * Cold scan for a resumed/forked session: own events only, same as the other
   * guards. `skipSeq` excludes one event the caller will fold itself, so a
   * live event that is already durable is never counted twice.
   */
  function scan(session, skipSeq) {
    const state = freshState()
    states.set(session, state)
    for (const event of session.ownEvents()) {
      if (event.seq === skipSeq) continue
      observe(session, event, true)
    }
    return state
  }

  const stateOf = (session) => states.get(session) ?? scan(session)

  /** Queue the one reminder this step should carry, if any. */
  function queue(state, step, { isSubagent = false, inPlanMode = false } = {}) {
    // A checkpoint takes priority over a stale/missing nudge queued for a rejected step.
    if (state.pending !== null && !(state.anchored && state.pending.kind !== 'anchor')) return
    const open = openTodos(state.todos)
    if (open.length > 0) {
      if (state.anchored) {
        // `anchored` is cleared by DELIVERY, not here: an aborted or rejected
        // step must not consume the anchor.
        state.pending = { id: `lean-todo-anchor-${String(step)}-${++counter}`, kind: 'anchor', text: anchorText(state.todos) }
        return
      }
      // Subagents use a dedicated looser threshold (0 disables) so short child runs stay quiet while long runs keep updating todos.
      if (isSubagent && subagentStaleSteps === 0) return
      if (open.length === 1 && open[0].status === 'in_progress') {
        if (closeoutGate && !isSubagent && !inPlanMode && !state.finishDelivered && state.warnings < maxPerTurn && canFinish(state)) {
          state.pending = { kind: 'finish', id: `lean-todo-finish-${step}-${++counter}`,
            text: 'Check passed. Close the last todo with todo_write if all work is complete. Keep blocked work open.' }
        }
        return
      }
      // Remaining work is nearly done: a stale nudge here only buys a full-list
      // rewrite, not supervision. Post-compaction anchors bypass this gate.
      if (open.length < staleMinOpenItems) return
      if (state.warnings >= maxPerTurn) return
      if (state.steps < currentStaleThreshold(state, isSubagent)) return
      state.pending = { id: `lean-todo-stale-${String(step)}-${++counter}`, kind: 'stale', text: staleText(state.steps, state.todos) }
      return
    }

    if (missingPlanSteps === 0 || isSubagent || inPlanMode || state.missingReminded) return
    if (state.warnings >= maxPerTurn) return
    if (state.missingSteps < missingPlanSteps || state.missingToolCalls < missingPlanMinToolCalls) return
    state.pending = {
      id: `lean-todo-missing-${String(step)}-${++counter}`,
      kind: 'missing',
      text: missingPlanText(state.missingSteps, state.missingToolCalls),
    }
  }

  // ONE listener for both jobs: folding durable state, and acknowledging a
  // delivered reminder. Two listeners on the same event would also depend on
  // registration order, which the loader does not guarantee across rows.
  ctx.on('session/event', (session, event) => {
    if (session === undefined || event === undefined) return
    if (typeof session.isOwnSeq !== 'function' || !session.isOwnSeq(event.seq)) return
    const cold = !states.has(session) && typeof session.ownEvents === 'function'
    if (cold) scan(session, event.seq)
    observe(session, event, cold)
  })

  const isInPlanMode = (agent, visible, state) => {
    // 0.3.0-rc.1 `dsh-plan-mode` runs inside `isolate: { planMode: true }` and keeps
    // `exit_plan_mode` visible for the whole session after first entry (for KV-cache
    // stability). Resolve across preset isolation via `agentPresets.serviceFor` first,
    // then direct `ctx.get('planMode')`, then durable `plan/mode` session events.
    const presets = agent?.ctx?.get?.('agentPresets') ?? ctx.get?.('agentPresets')
    const planService = (typeof presets?.serviceFor === 'function' ? presets.serviceFor(agent, 'planMode') : undefined)
      ?? agent?.ctx?.get?.('planMode')
      ?? ctx.get?.('planMode')
    if (planService && typeof planService.get === 'function') {
      const live = planService.get(agent)
      return live !== undefined ? (live.pending ?? live.active) === true : false
    }
    if (typeof state?.planModeActive === 'boolean') return state.planModeActive
    return visible instanceof Map ? visible.has('exit_plan_mode')
      : typeof tools?.get === 'function' ? tools.get('exit_plan_mode', agent) !== undefined : false
  }

  ctx.on('agent/pre-step', async ({ agent, step }, next) => {
    const visible = typeof tools?.view === 'function' ? tools.view(agent).visible : undefined
    const unavailable = visible instanceof Map ? !visible.has('todo_write')
      : typeof tools?.get === 'function' ? tools.get('todo_write', agent) === undefined : false
    if (unavailable) {
      // Timeline normally hides Todo; storage fallback or allowTodo can expose
      // it again. Never resurrect a historical Todo queue while it is disabled.
      const state = states.get(agent.session)
      if (state !== undefined) Object.assign(state, freshState())
      return next()
    }
    const isSubagent = agent?.session?.header?.origin === 'subagent'

    const decision = await next()
    if (decision?.kind !== 'enter') return decision
    // Mirror dsh-agent-instructions: never turn an empty step-1 enter wake into an unprompted LLM request.
    const incoming = Array.isArray(decision?.messages) ? decision.messages : []
    if (step === 1 && incoming.length === 0) return decision
    // A downstream compactor can commit a checkpoint inside this ordinary
    // pre-step. Pick the reminder after that boundary, before the first call.
    const state = stateOf(agent.session)
    const inPlanMode = isInPlanMode(agent, visible, state)
    queue(state, step, { isSubagent, inPlanMode })
    if (state.pending === null) return decision
    const notice = {
      id: state.pending.id,
      role: 'user',
      content: [{ type: 'text', text: state.pending.text }],
      // v4 admits producer-owned kinds only; `plugin:<name>` is this
      // plugin's, and no consumer may mistake it for the user speaking.
      source: { kind: NOTICE_SOURCE, form: 'notice', summary: 'todo anchor' },
    }
    const isAnchor = state.pending.kind === 'anchor'
    const priority = state.pending.kind === 'stale' ? 40 : 35
    const { accepted, decision: nextDecision } = arbitrateStepNotice(agent.session, step, decision, notice, {
      mandatory: isAnchor,
      suppressAdvisory: isAnchor,
      priority,
      onDisplaced: () => {
        state.injected = false
        if (state.pending?.id === notice.id) state.pending = null
      },
    })
    if (!accepted) {
      // Clear rejected advisory pending reminder so it never fires stale on the next step
      // bypassing queue() guards (`inPlanMode`, `staleMinOpenItems`, `maxPerTurn`).
      if (!isAnchor && state.pending?.id === notice.id) {
        state.pending = null
        state.injected = false
      }
      return decision
    }
    // One injection per queued reminder: the committed message acknowledges it,
    // and a rejected or aborted step leaves it queued.
    state.injected = true
    return nextDecision
  })

  // Bounded turn-stopping closeout gate: if a root session performed substantive
  // work after its last todo_write and is about to stop with open todos still
  // dangling (not paused for user input or waiting on active background jobs),
  // nudge once so completed items get closed cleanly in the UI.
  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (!closeoutGate || signal?.aborted || !agent?.session) return
    if (typeof agent.inject !== 'function') return
    if ((agent.inbox?.nextStep?.length ?? 0) > 0) return
    const isSubagent = agent.session.header?.origin === 'subagent' || (agent.session.header?.delegationDepth ?? 0) > 0
    if (isSubagent) return

    const visible = typeof tools?.view === 'function' ? tools.view(agent).visible : undefined
    const unavailable = visible instanceof Map ? !visible.has('todo_write')
      : typeof tools?.get === 'function' ? tools.get('todo_write', agent) === undefined : false
    if (unavailable) return
    const state = stateOf(agent.session)
    const inPlanMode = isInPlanMode(agent, visible, state)
    if (inPlanMode) return
    if (state.closeoutNudged) return
    if (state.lastToolStepPaused) return
    if (state.workStepsSinceTodo < 1) return
    if (state.finishDelivered && canFinish(state)) return
    if (openTodos(state.todos).length === 0) return
    if (state.activeJobs.size > 0) {
      // 宿主重启会丢失内存任务。只在准备提醒时排除已消失的旧登记，查询失败则继续等待。
      try {
        if (!agent.id) return
        const jobs = agent.ctx?.get?.('jobs') ?? ctx.get?.('jobs')
        const list = jobs?.list?.(agent.id)
        if (!Array.isArray(list) || list.some(job => state.activeJobs.has(job.id) && (job.status === 'running' || job.status === 'stopping'))) return
        state.activeJobs.clear()
      } catch { return }
    }

    agent.inject({
      id: `lean-todo-closeout-${String(turn ?? 0)}-${++counter}`,
      role: 'user',
      content: [{ type: 'text', text: closeoutText(state.todos) }],
      source: { kind: NOTICE_SOURCE, form: 'notice', summary: 'todo closeout check' },
    })
    state.closeoutNudged = true
  })

  ctx.on('session/disposed', (session) => {
    if (session !== undefined && session !== null) {
      states.delete(session)
      clearStepNoticeSession(session)
    }
  })
}
