import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, name, parseTodos } from '../todo-anchor.mjs'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, runtime } from './runtime-helper.mjs'

const TODOS = [
  { content: 'wire the exporter', status: 'in_progress' },
  { content: 'add regression test', status: 'pending' },
  { content: 'read the spec', status: 'completed' },
]

function fixture(config = {}, tools) {
  const hooks = new Map()
  apply({ on: (event, hook) => hooks.set(event, hook), ...(tools === undefined ? {} : { tools }) }, config)
  let seq = 0
  const sessions = []
  const session = () => {
    const value = { id: `anchor-${sessions.length + 1}`, own: [], ownEvents() { return this.own }, isOwnSeq: () => true }
    sessions.push(value)
    return value
  }
  const emit = (s, type, data) => {
    const event = { type, seq: seq++, data }
    s.own.push(event)
    hooks.get('session/event')(s, event)
    return event
  }
  const write = (s, todos = TODOS) => emit(s, 'todo/write', { todos })
  const step = async (s, stepNumber = 1) => hooks.get('agent/pre-step')(
    { agent: { session: s }, step: stepNumber },
    async () => ({ kind: 'enter', messages: [{ id: 'existing', role: 'user', content: [] }] }),
  )
  const compact = (s, error) => emit(s, 'compaction/end', error === undefined ? {} : { error })
  const commit = (s, reminder) => emit(s, 'user/message', reminder)
  return { hooks, session, emit, write, step, compact, commit }
}

const reminderOf = decision => (decision.messages.length > 1 ? decision.messages.at(-1) : undefined)

test('native pre-step pressure delivers the Todo anchor in the first request after its checkpoint', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')
  const { default: TokenMeter } = await runtime('@deepseek-ai/dsh-token-meter')
  const { default: BasicCompaction } = await runtime('@deepseek-ai/dsh-compaction-basic')
  const todo = await runtime('@deepseek-ai/dsh-tool-todo')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const requests = []
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 4096 } }
    }

    async *stream({ model, messages }) {
      if (model === 'dialogue') requests.push(structuredClone(messages))
      if (model === 'dialogue' && requests.length <= 2) {
        const call = { type: 'tool-call', id: `todo-${requests.length}`, name: 'todo_write', arguments: JSON.stringify({ todos: TODOS }) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index: 0, block: call }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        const text = model === 'summary' ? 'LOCAL_CHECKPOINT' : 'done'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
  }

  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin({ name: todo.name, inject: todo.inject, apply: todo.apply }, { reminder: { enabled: false } })
  await ctx.plugin(TokenMeter, {})
  ctx.llm.registerAdapter(['todo-local'], new Adapter())
  // Mount the anchor outside compaction in the real waterfall, so its next()
  // is what commits the checkpoint. Plugin activation order is not guaranteed.
  await ctx.plugin({ name, inject: ['tools'], apply })
  await ctx.plugin(BasicCompaction, {
    auto: true, thresholdRatio: 0.5, headroomTokens: 0, retainTokens: 0,
    summarizationProvider: 'todo-local', summarizationModel: 'summary', maxTokens: 128, compactionRetries: 0,
  })
  const { create } = await mountAgentLoopTestHarness(ctx)
  const agent = await create('native-todo-anchor', { provider: 'todo-local', model: 'dialogue' })
  agent.followup({
    id: 'todo-input', role: 'user', content: [{ type: 'text', text: 'old history word '.repeat(1500) }],
    source: { kind: 'plugin:todo-test', form: 'notice', summary: 'input' },
  })
  await agent.whenIdle()

  const events = agent.session.ownEvents()
  const compactions = events.filter(event => event.type === 'compaction/end')
  assert.equal(compactions.length, 1)
  assert.equal(compactions[0].data.error, undefined)
  assert.equal(typeof compactions[0].data.turn, 'number')
  assert.equal(requests.length, 3)
  const firstCompacted = requests.findIndex(messages => JSON.stringify(messages).includes('LOCAL_CHECKPOINT'))
  assert.equal(firstCompacted, 1)
  const receiptsPerStep = []
  for (const event of events) {
    if (event.type === 'step/start') receiptsPerStep.push(0)
    if (event.type === 'user/message' && event.data.source?.kind === `plugin:${name}`) {
      receiptsPerStep[receiptsPerStep.length - 1]++
    }
  }
  assert.deepEqual(receiptsPerStep, [0, 1, 0])
  assert.match(JSON.stringify(requests[firstCompacted]), /Context was just compacted.*wire the exporter/)
})

async function replayFixture(id, config) {
  const { Session } = await runtime('@deepseek-ai/dsh-session')
  const f = fixture(config)
  const s = Session.create(id)
  const emit = (session, type, data, intent) => f.hooks.get('session/event')(session, session.append(type, data, intent))
  const restore = () => Session.fromRestore(s.id, structuredClone(s.snapshotEvents()), structuredClone(s.header), s.inheritedEventCount, 'detached')
  return { ...f, s, emit, restore }
}

test('cold Session replay consumes its own durable post-compaction receipt exactly once', async () => {
  const { s, emit, restore, step } = await replayFixture('cold-todo-anchor')
  emit(s, 'todo/write', { todos: TODOS })
  emit(s, 'compaction/end', {})
  const reminder = reminderOf(await step(s, 1))
  // A matching-looking ID from another source is not our receipt.
  const other = { ...reminder, source: { kind: 'plugin:other', form: 'notice' } }
  emit(s, 'user/message', other, { surfaceOp: 'append' })
  assert.match(reminderOf(await step(restore(), 2)).content[0].text, /wire the exporter/)
  emit(s, 'user/message', reminder, { surfaceOp: 'append' })
  const cold = restore()
  emit(cold, 'turn/start', { turn: 1 })
  assert.equal(reminderOf(await step(cold, 2)), undefined)
})

test('cold Session replay restores the staleness clock and the turn budget from a receipt', async () => {
  const { s, emit, restore, step } = await replayFixture('cold-todo-stale', { staleSteps: 1, maxAnchorsPerTurn: 2 })
  const respond = (session, n) => emit(session, 'assistant/message', {
    turn: 1, step: n, stream: [], message: {
      id: `assistant-${n}`, role: 'assistant', content: [], source: { kind: 'model', provider: 'todo-local', model: 'dialogue' },
    },
  }, { surfaceOp: 'append' })
  emit(s, 'todo/write', { todos: TODOS })
  respond(s, 1)
  const first = reminderOf(await step(s, 1))
  emit(s, 'user/message', first, { surfaceOp: 'append' })

  const cold = restore()
  assert.equal(reminderOf(await step(cold, 2)), undefined)
  respond(cold, 2)
  const second = reminderOf(await step(cold, 3))
  assert.match(second.content[0].text, /has not been updated/)
  emit(cold, 'user/message', second, { surfaceOp: 'append' })
  respond(cold, 3)
  assert.equal(reminderOf(await step(cold, 4)), undefined)
})

test('a failed compaction never anchors: only a real checkpoint does', async () => {
  const f = fixture(), s = f.session()
  f.write(s)
  f.emit(s, 'compaction/end', { error: 'isContextWindowExceededError is not defined' })
  assert.equal(reminderOf(await f.step(s)), undefined)
  f.compact(s)
  const reminder = reminderOf(await f.step(s))
  assert.equal(reminder.source.kind, `plugin:${name}`)
  assert.equal(reminder.source.form, 'notice')
  assert.match(reminder.content[0].text, /Context was just compacted/)
  assert.match(reminder.content[0].text, /wire the exporter/)
})

test('the anchor is delivered once and not repeated', async () => {
  const f = fixture(), s = f.session()
  f.write(s)
  f.compact(s)
  const reminder = reminderOf(await f.step(s, 5))
  assert.ok(reminder)
  f.commit(s, reminder)
  assert.equal(reminderOf(await f.step(s, 6)), undefined)
})

test('a stale plan is nudged after the configured run of steps, then the clock restarts', async () => {
  const f = fixture({ staleSteps: 3 }), s = f.session()
  f.write(s)
  for (let n = 0; n < 2; n++) f.emit(s, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(s, 1)), undefined)
  f.emit(s, 'assistant/message', {})
  const reminder = reminderOf(await f.step(s, 2))
  assert.match(reminder.content[0].text, /has not been updated for 3 steps/)
  assert.match(reminder.content[0].text, /Marked in progress: wire the exporter/)
  assert.match(reminder.content[0].text, /2 item\(s\) still open/)
  f.commit(s, reminder)
  // The clock restarted: the very next step must not nudge again.
  assert.equal(reminderOf(await f.step(s, 3)), undefined)
})

test('a fresh todo list resets the run and cancels a queued nudge', async () => {
  const f = fixture({ staleSteps: 2 }), s = f.session()
  f.write(s)
  f.emit(s, 'assistant/message', {})
  f.emit(s, 'assistant/message', {})
  f.write(s, [{ content: 'only task', status: 'in_progress' }])
  assert.equal(reminderOf(await f.step(s, 1)), undefined)
})

test('a completed list is never nudged, and no list at all stays silent', async () => {
  const f = fixture({ staleSteps: 1 })
  const empty = f.session()
  for (let n = 0; n < 5; n++) f.emit(empty, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(empty)), undefined)
  const done = f.session()
  f.write(done, [{ content: 'finished', status: 'completed' }])
  for (let n = 0; n < 5; n++) f.emit(done, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(done)), undefined)
})

test('the per-turn budget is bounded, and a new turn restores it', async () => {
  // Within ONE turn the budget holds.
  const g = fixture({ staleSteps: 1, maxAnchorsPerTurn: 2 }), t = g.session()
  g.write(t)
  let inTurn = 0
  for (let n = 0; n < 5; n++) {
    g.emit(t, 'assistant/message', {})
    const reminder = reminderOf(await g.step(t, n))
    if (reminder !== undefined) {
      inTurn += 1
      g.commit(t, reminder)
    }
  }
  assert.equal(inTurn, 2)
  // The next turn gets its own budget: a new turn must not be silenced by the
  // previous one, or a long session would go un-anchored after two nudges.
  g.emit(t, 'turn/end', {})
  g.emit(t, 'turn/start', {})
  g.emit(t, 'assistant/message', {})
  g.emit(t, 'assistant/message', {})
  const reminder = reminderOf(await g.step(t, 9))
  assert.ok(reminder, 'a new turn must be able to nudge again')
})

test('an aborted step cannot consume the post-compaction anchor', async () => {
  const f = fixture(), s = f.session()
  f.write(s)
  f.compact(s)
  const rejected = await f.hooks.get('agent/pre-step')({ agent: { session: s }, step: 1 }, async () => ({ kind: 'reject', reason: 'x' }))
  assert.equal(rejected.kind, 'reject')
  // The checkpoint is in the conversation either way, so the plan must still
  // come back once a step actually runs.
  const reminder = reminderOf(await f.step(s, 2))
  assert.match(reminder.content[0].text, /Context was just compacted/)
})

test('a rejected step keeps the queued nudge available', async () => {
  const f = fixture({ staleSteps: 1 }), s = f.session()
  f.write(s)
  f.emit(s, 'assistant/message', {})
  const rejected = await f.hooks.get('agent/pre-step')({ agent: { session: s }, step: 1 }, async () => ({ kind: 'reject', reason: 'x' }))
  assert.equal(rejected.kind, 'reject')
  assert.ok(reminderOf(await f.step(s, 2)))
})

test('a live turn/start after restore still anchors the historical plan', async () => {
  const f = fixture(), s = f.session()
  f.write(s)
  f.compact(s)
  // Restore: durable history, no in-memory state. The host commits turn/start
  // BEFORE the first pre-step, which used to create an empty state and skip the
  // historical scan forever.
  const cold = f.session()
  cold.own = s.own
  f.emit(cold, 'turn/start', {})
  const reminder = reminderOf(await f.step(cold, 1))
  assert.ok(reminder, 'a resumed session must still restore its post-compaction anchor')
  assert.match(reminder.content[0].text, /Context was just compacted/)
  assert.match(reminder.content[0].text, /wire the exporter/)
})

test('a fresh todo list replaces a queued but un-injected anchor', async () => {
  const f = fixture(), s = f.session()
  f.write(s)
  f.compact(s)
  // Queue the anchor, then reject the step: it stays pending but was not sent.
  const rejected = await f.hooks.get('agent/pre-step')(
    { agent: { session: s }, step: 1 },
    async () => ({ kind: 'reject', messages: [] }),
  )
  assert.equal(rejected.kind, 'reject')
  f.write(s, [{ content: 'NEW_TASK', status: 'in_progress' }])
  const reminder = reminderOf(await f.step(s, 2))
  assert.match(reminder.content[0].text, /NEW_TASK/)
  assert.doesNotMatch(reminder.content[0].text, /wire the exporter/)
})

test('a cold-resumed session re-derives the plan and its staleness from own events', async () => {
  const f = fixture({ staleSteps: 2 }), s = f.session()
  f.write(s)
  f.emit(s, 'assistant/message', {})
  f.emit(s, 'assistant/message', {})
  // Same session object, empty in-memory state: nothing was memoized for it.
  const cold = f.session()
  cold.own = s.own
  const reminder = reminderOf(await f.step(cold, 1))
  assert.match(reminder.content[0].text, /wire the exporter/)
})

test('todo payloads are narrowed, and malformed ones are ignored', () => {
  assert.deepEqual(parseTodos({ todos: [{ content: 'a', status: 'pending' }] }), [{ content: 'a', status: 'pending' }])
  assert.equal(parseTodos({ todos: 'nope' }), undefined)
  assert.equal(parseTodos(undefined), undefined)
  assert.deepEqual(parseTodos({ todos: [{ content: '', status: 'pending' }, 'junk', { content: 'keep' }] }), [{ content: 'keep', status: 'pending' }])
})

test('another session never inherits this session state', async () => {
  const f = fixture({ staleSteps: 1 }), a = f.session(), b = f.session()
  f.write(a)
  for (let n = 0; n < 4; n++) f.emit(a, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(b)), undefined)
})

test('Timeline-owned agents do not revive historical todos after compaction', async () => {
  const tools = { view: () => ({ visible: new Map([['timeline_tasks', { name: 'timeline_tasks' }]]) }) }
  const f = fixture({ staleSteps: 1 }, tools), old = f.session()
  f.write(old)
  f.compact(old)
  const resumed = f.session()
  resumed.own = old.own.slice()
  f.emit(resumed, 'turn/start', {})
  const nativeState = { id: 'timeline-state', role: 'user', content: [{ type: 'text', text: 'Current Timeline tasks' }] }
  const decision = await f.hooks.get('agent/pre-step')(
    { agent: { session: resumed }, step: 1 },
    async () => ({ kind: 'enter', messages: [nativeState] }),
  )
  assert.deepEqual(decision.messages, [nativeState], 'native task state must stay intact without an old Todo reminder')
})

test('agents without todo_write never receive stale legacy task guidance', async () => {
  const tools = { view: () => ({ visible: new Map() }) }
  const f = fixture({ staleSteps: 1 }, tools), s = f.session()
  f.write(s)
  f.emit(s, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(s)), undefined)
})

test('allowTodo or storage-fallback agents keep the legacy anchor', async () => {
  for (const timelinePresent of [false, true]) {
    const visible = new Map([['todo_write', { name: 'todo_write' }]])
    if (timelinePresent) visible.set('timeline_tasks', { name: 'timeline_tasks' })
    const f = fixture({}, { view: () => ({ visible }) }), s = f.session()
    f.write(s)
    f.compact(s)
    assert.match(reminderOf(await f.step(s)).content[0].text, /wire the exporter/)
  }
})

test('disabling Todo discards queued legacy state instead of resurrecting it later', async () => {
  let available = true
  const tools = { view: () => ({ visible: new Map(available ? [['todo_write', { name: 'todo_write' }]] : []) }) }
  const f = fixture({}, tools), s = f.session()
  f.write(s)
  f.compact(s)
  await f.hooks.get('agent/pre-step')({ agent: { session: s }, step: 1 }, async () => ({ kind: 'reject', messages: [] }))
  available = false
  assert.equal(reminderOf(await f.step(s, 2)), undefined)
  available = true
  assert.equal(reminderOf(await f.step(s, 3)), undefined, 'a capability change must not revive the old queue')
  f.write(s, [{ content: 'new explicitly written task', status: 'in_progress' }])
  f.compact(s)
  assert.match(reminderOf(await f.step(s, 4)).content[0].text, /new explicitly written task/)
})

test('Todo availability is checked per Agent rather than globally', async () => {
  const enabled = new Set()
  const tools = { view: agent => ({ visible: new Map(enabled.has(agent.session) ? [['todo_write', { name: 'todo_write' }]] : []) }) }
  const f = fixture({}, tools), legacy = f.session(), timeline = f.session()
  enabled.add(legacy)
  for (const s of [legacy, timeline]) { f.write(s); f.compact(s) }
  assert.equal(reminderOf(await f.step(timeline)), undefined)
  assert.match(reminderOf(await f.step(legacy)).content[0].text, /wire the exporter/)
})

test('opt6: staleness clock survives turn/start (e.g. subagent settlements) and enforces immediate per-item updates', async () => {
  const f = fixture({ staleSteps: 6 }), s = f.session()
  f.write(s, [{ content: 'step 1', status: 'pending' }, { content: 'step 2', status: 'pending' }])
  // 3 steps in Turn 1, then Turn 2 opens (simulating background subagent settlement) + 3 more steps.
  for (let i = 0; i < 3; i++) f.emit(s, 'assistant/message', {})
  f.emit(s, 'turn/end', {})
  f.emit(s, 'turn/start', {})
  for (let i = 0; i < 3; i++) f.emit(s, 'assistant/message', {})

  const reminder = reminderOf(await f.step(s, 4))
  assert.ok(reminder, 'turn/start must not reset the staleness clock')
  assert.match(reminder.content[0].text, /has not been updated for 6 steps/)
  assert.match(reminder.content[0].text, /No item is currently marked in_progress/)
  assert.match(reminder.content[0].text, /mark each item completed immediately/)
  assert.match(reminder.content[0].text, /do not wait and batch/i)
})

test('opt6: missing-plan nudge fires once for complex multi-step root work, skips Q&A/subagents/plan-mode, and resets on new user prompt', async () => {
  let planMode = false
  const tools = {
    view: () => ({
      visible: new Map([
        ['todo_write', { name: 'todo_write' }],
        ...(planMode ? [['exit_plan_mode', { name: 'exit_plan_mode' }]] : []),
      ]),
    }),
  }
  const f = fixture({ staleSteps: 6, missingPlanSteps: 3, missingPlanMinToolCalls: 3 }, tools)
  const workMsg = (...toolNames) => ({
    message: {
      role: 'assistant',
      content: toolNames.map((n, i) => ({ type: 'tool-call', id: `c-${i}`, name: n, arguments: '{}' })),
    },
  })

  // 1) Pure Q&A / meta calls (0 substantive work tools) stay silent.
  const chat = f.session()
  for (let i = 0; i < 5; i++) f.emit(chat, 'assistant/message', workMsg('rule_load'))
  assert.equal(reminderOf(await f.step(chat, 5)), undefined)

  // 2) Subagent sessions stay silent on missing-plan.
  const child = f.session()
  child.header = { origin: 'subagent' }
  for (let i = 0; i < 4; i++) f.emit(child, 'assistant/message', workMsg('read', 'edit'))
  assert.equal(reminderOf(await f.step(child, 4)), undefined)

  // 3) Plan mode stays silent on missing-plan.
  const root = f.session()
  root.header = { origin: 'root' }
  for (let i = 0; i < 3; i++) f.emit(root, 'assistant/message', workMsg('read', 'bash'))
  planMode = true
  assert.equal(reminderOf(await f.step(root, 3)), undefined)
  planMode = false

  // 4) Normal multi-step root work triggers missing-plan ONCE, even across turn boundaries & cold replay.
  const first = reminderOf(await f.step(root, 4))
  assert.ok(first)
  assert.match(first.id, /^lean-todo-missing-/)
  assert.match(first.content[0].text, /3 steps \(6 tool calls\) with no open todo list/)
  assert.match(first.content[0].text, /call todo_write now/i)
  f.commit(root, first)

  f.emit(root, 'turn/end', {})
  f.emit(root, 'turn/start', {})
  f.emit(root, 'assistant/message', workMsg('edit', 'bash'))
  assert.equal(reminderOf(await f.step(root, 5)), undefined, 'must not repeat missing-plan in same task')

  // Cold replay also respects committed missing-plan receipt.
  const cold = f.session()
  cold.header = { origin: 'root' }
  cold.own = root.own.slice()
  assert.equal(reminderOf(await f.step(cold, 6)), undefined)

  // 5) After a brand-new human prompt, a new complex task gets a fresh one-time check.
  f.emit(root, 'user/message', { id: 'u-next', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'new complex task' }] })
  for (let i = 0; i < 3; i++) f.emit(root, 'assistant/message', workMsg('read', 'apply_patch'))
  const second = reminderOf(await f.step(root, 7))
  assert.ok(second, 'new human task should re-arm one-time missing-plan check')
  assert.match(second.id, /^lean-todo-missing-/)
})

test('opt7: valid todo/write resets warnings budget in long single-turn runs and staleBackoff backs off 2->4->8 and resets', async () => {
  // 1) Even inside ONE turn with maxAnchorsPerTurn: 2, a valid todo/write resets warnings=0.
  const f = fixture({ staleSteps: 2, maxAnchorsPerTurn: 2, staleBackoff: true }), s = f.session()
  f.write(s)

  // First ignored nudge at 2 steps (threshold 2).
  for (let i = 0; i < 2; i++) f.emit(s, 'assistant/message', {})
  const n1 = reminderOf(await f.step(s, 1))
  assert.ok(n1, 'first nudge at 2 steps')
  f.commit(s, n1)

  // Backoff doubles threshold to 4: after 2 steps, still silent; after 4 steps, fires second nudge.
  for (let i = 0; i < 2; i++) f.emit(s, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(s, 2)), undefined, 'backoff threshold should now be 4 steps')
  for (let i = 0; i < 2; i++) f.emit(s, 'assistant/message', {})
  const n2 = reminderOf(await f.step(s, 3))
  assert.ok(n2, 'second nudge after 4 more steps')
  f.commit(s, n2)

  // Budget of 2 is now exhausted in this turn while ignored -> stays silent even after 8 steps.
  for (let i = 0; i < 8; i++) f.emit(s, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(s, 4)), undefined, 'per-turn budget holds while model ignores nudges')

  // Model finally calls todo_write in the SAME turn -> resets warnings=0 and ignoredStale=0 (threshold back to 2)!
  f.write(s, [
    { content: 'next phase', status: 'in_progress' },
    { content: 'verify next phase', status: 'pending' },
  ])
  for (let i = 0; i < 2; i++) f.emit(s, 'assistant/message', {})
  const n3 = reminderOf(await f.step(s, 5))
  assert.ok(n3, 'todo/write must restore turn budget and reset backoff to base staleSteps')
  assert.match(n3.content[0].text, /next phase/)
})

test('opt8: compaction anchor does not consume stale budget, and mid-turn human steering / subagent-settled restore budget', async () => {
  const f = fixture({ staleSteps: 2, maxAnchorsPerTurn: 2, staleBackoff: true }), s = f.session()
  f.write(s)

  // Exhaust maxAnchorsPerTurn=2 with two ignored stale nudges (2 steps, then 4 steps).
  for (let i = 0; i < 2; i++) f.emit(s, 'assistant/message', {})
  const s1 = reminderOf(await f.step(s, 1))
  assert.ok(s1)
  f.commit(s, s1)
  for (let i = 0; i < 4; i++) f.emit(s, 'assistant/message', {})
  const s2 = reminderOf(await f.step(s, 2))
  assert.ok(s2)
  f.commit(s, s2)

  // Budget exhausted -> silent.
  for (let i = 0; i < 8; i++) f.emit(s, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(s, 3)), undefined)

  // 1) Compaction fires anchor AND restores budget without anchor consuming a slot.
  f.compact(s)
  const anc = reminderOf(await f.step(s, 4))
  assert.ok(anc)
  assert.match(anc.id, /^lean-todo-anchor-/)
  f.commit(s, anc)
  // Two stale nudges must still be available right after compaction (2 steps, then 4 steps).
  for (let i = 0; i < 2; i++) f.emit(s, 'assistant/message', {})
  const postComp1 = reminderOf(await f.step(s, 5))
  assert.ok(postComp1 && postComp1.id.startsWith('lean-todo-stale-'))
  f.commit(s, postComp1)
  for (let i = 0; i < 4; i++) f.emit(s, 'assistant/message', {})
  const postComp2 = reminderOf(await f.step(s, 6))
  assert.ok(postComp2 && postComp2.id.startsWith('lean-todo-stale-'))
  f.commit(s, postComp2)

  // Budget exhausted again -> mid-turn human steering restores budget & resets backoff to 2.
  f.emit(s, 'user/message', { id: 'steer-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'also check X' }] })
  for (let i = 0; i < 2; i++) f.emit(s, 'assistant/message', {})
  const afterSteer = reminderOf(await f.step(s, 7))
  assert.ok(afterSteer && afterSteer.id.startsWith('lean-todo-stale-'), 'mid-turn human steering must restore stale supervision')
  f.commit(s, afterSteer)

  // Exhaust second slot -> subagent-settled restores warnings (backoff capped at 2x = 4 steps).
  for (let i = 0; i < 4; i++) f.emit(s, 'assistant/message', {})
  const afterSteer2 = reminderOf(await f.step(s, 8))
  assert.ok(afterSteer2)
  f.commit(s, afterSteer2)
  f.emit(s, 'user/message', { id: 'sub-done', role: 'user', source: { kind: 'subagent-settled' }, content: [{ type: 'text', text: 'subagent done' }] })
  for (let i = 0; i < 4; i++) f.emit(s, 'assistant/message', {})
  const afterSub = reminderOf(await f.step(s, 9))
  assert.ok(afterSub && afterSub.id.startsWith('lean-todo-stale-'), 'subagent-settled must restore stale supervision')
})

test('20261206-subagent-stale: ghost compaction fixed, subagent uses looser threshold with backoff (0 disables), single-active silent, cross-turn backoff & wait filtering', async () => {
  const f = fixture({ staleSteps: 2, subagentStaleSteps: 4, maxAnchorsPerTurn: 2, staleBackoff: true })

  // 1) Ghost compaction anchor: compacting with 0 open todos must NOT fire a bogus anchor when todos are created later.
  const ghost = f.session()
  f.compact(ghost)
  f.write(ghost, TODOS)
  assert.equal(reminderOf(await f.step(ghost, 1)), undefined, 'compaction before todo_write must not emit a ghost anchor')

  // 2) Subagent stays silent below subagentStaleSteps (4), nudges at 4, backs off to 8, and keeps post-compaction anchor.
  const sub = f.session()
  sub.header = { origin: 'subagent' }
  f.write(sub, TODOS)
  for (let i = 0; i < 3; i++) f.emit(sub, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(sub, 2)), undefined, 'short subagent run stays silent below subagentStaleSteps')
  f.emit(sub, 'assistant/message', {})
  const subStale1 = reminderOf(await f.step(sub, 3))
  assert.ok(subStale1 && subStale1.id.startsWith('lean-todo-stale-'), 'long subagent run gets stale nudge at subagentStaleSteps')
  f.commit(sub, subStale1)
  for (let i = 0; i < 4; i++) f.emit(sub, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(sub, 4)), undefined, 'subagent stale backoff doubles threshold from 4 to 8')
  f.compact(sub)
  const subAnchor = reminderOf(await f.step(sub, 5))
  assert.ok(subAnchor && subAnchor.id.startsWith('lean-todo-anchor-'), 'subagent still keeps post-compaction anchor')

  // Explicit subagentStaleSteps: 0 disables subagent stale nudges completely.
  const quietSubFixture = fixture({ staleSteps: 2, subagentStaleSteps: 0 })
  const quietSub = quietSubFixture.session()
  quietSub.header = { origin: 'subagent' }
  quietSubFixture.write(quietSub, TODOS)
  for (let i = 0; i < 10; i++) quietSubFixture.emit(quietSub, 'assistant/message', {})
  assert.equal(reminderOf(await quietSubFixture.step(quietSub, 1)), undefined, 'subagentStaleSteps=0 disables subagent stale nudges')

  // 3) Single open item already marked in_progress stays silent on stale nudges.
  const single = f.session()
  f.write(single, [
    { content: 'done step', status: 'completed' },
    { content: 'final step', status: 'in_progress' },
  ])
  for (let i = 0; i < 6; i++) f.emit(single, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(single, 1)), undefined, 'single active open item needs no stale nudge')

  // 4) Cross-turn ignoredStale backoff persists across turn/end + turn/start (2 -> 4).
  const cross = f.session()
  f.write(cross, TODOS)
  for (let i = 0; i < 2; i++) f.emit(cross, 'assistant/message', {})
  const first = reminderOf(await f.step(cross, 1))
  assert.ok(first && first.id.startsWith('lean-todo-stale-'))
  f.commit(cross, first)
  f.emit(cross, 'turn/end', {})
  f.emit(cross, 'turn/start', {})
  for (let i = 0; i < 2; i++) f.emit(cross, 'assistant/message', {})
  assert.equal(reminderOf(await f.step(cross, 2)), undefined, 'ignoredStale backoff must survive turn/end + turn/start')
  for (let i = 0; i < 2; i++) f.emit(cross, 'assistant/message', {})
  const second = reminderOf(await f.step(cross, 3))
  assert.ok(second && second.id.startsWith('lean-todo-stale-'), 'fires after backed-off threshold (4 steps)')

  // 5) Pure wait/meta tool steps (job_output / wait_agent) do not advance stale step counter.
  const waiting = f.session()
  f.write(waiting, TODOS)
  for (let i = 0; i < 4; i++) {
    f.emit(waiting, 'assistant/message', {
      message: { content: [{ type: 'tool-call', name: i % 2 === 0 ? 'job_output' : 'wait_agent', arguments: '{}' }] },
    })
  }
  assert.equal(reminderOf(await f.step(waiting, 1)), undefined, 'pure job_output/wait_agent steps must not trigger stale nudge')

  // 6) Empty step-1 wake does not inject a synthetic message.
  const emptyWake = f.session()
  f.write(emptyWake, TODOS)
  f.compact(emptyWake)
  const emptyDecision = await f.hooks.get('agent/pre-step')(
    { agent: { session: emptyWake }, step: 1 },
    async () => ({ kind: 'enter', messages: [] }),
  )
  assert.deepEqual(emptyDecision.messages, [], 'empty step-1 wake must stay empty')
})

test('20261207-min-open: staleMinOpenItems gates nearly-finished lists but keeps anchors', async () => {
  const open = (count, inProgress = false) => Array.from({ length: count }, (_, i) => ({
    content: `item ${String(i + 1)}`,
    status: i === 0 && inProgress ? 'in_progress' : 'pending',
  }))

  // Default (1) keeps the historical behaviour: two open items still nudge.
  const legacy = fixture({ staleSteps: 2 }), legacySession = legacy.session()
  legacy.write(legacySession, open(2))
  for (let i = 0; i < 2; i++) legacy.emit(legacySession, 'assistant/message', {})
  assert.ok(reminderOf(await legacy.step(legacySession, 1)), 'staleMinOpenItems defaults to 1 (no behaviour change)')

  // Gate = 3: two open items stay silent, three open items nudge.
  const gated = fixture({ staleSteps: 2, staleMinOpenItems: 3 })
  const small = gated.session()
  gated.write(small, open(2))
  for (let i = 0; i < 8; i++) gated.emit(small, 'assistant/message', {})
  assert.equal(reminderOf(await gated.step(small, 1)), undefined, 'two open items must not trigger a stale nudge')

  const bigger = gated.session()
  gated.write(bigger, open(3))
  for (let i = 0; i < 2; i++) gated.emit(bigger, 'assistant/message', {})
  const nudged = reminderOf(await gated.step(bigger, 2))
  assert.ok(nudged && nudged.id.startsWith('lean-todo-stale-'), 'three open items still nudge')

  // The post-compaction anchor is mandatory state restoration: it must bypass the gate.
  const compacted = gated.session()
  gated.write(compacted, open(2))
  gated.compact(compacted)
  const anchor = reminderOf(await gated.step(compacted, 3))
  assert.ok(anchor && anchor.id.startsWith('lean-todo-anchor-'), 'compaction anchor must not be gated by staleMinOpenItems')

  // Out-of-range values fall back to the default instead of disabling the gate silently.
  const invalid = fixture({ staleSteps: 2, staleMinOpenItems: 0 })
  const invalidSession = invalid.session()
  invalid.write(invalidSession, open(2))
  for (let i = 0; i < 2; i++) invalid.emit(invalidSession, 'assistant/message', {})
  assert.ok(reminderOf(await invalid.step(invalidSession, 4)), 'staleMinOpenItems=0 falls back to 1')
})

test('20261208-closeout: turn-stopping gate nudges once on open todos after real work and respects pauses/jobs/subagents', async () => {
  const f = fixture({ staleSteps: 18, staleMinOpenItems: 2, closeoutGate: true })
  const stopHook = f.hooks.get('agent/turn-stopping')
  assert.equal(typeof stopHook, 'function')

  const runStop = async (s, overrides = {}) => {
    const injected = []
    const agent = {
      session: s,
      inbox: { nextStep: [] },
      inject: (msg) => injected.push(msg),
      ...overrides,
    }
    await stopHook({ agent, turn: 1, signal: new AbortController().signal })
    return injected
  }

  // 1) Side Q&A turn (0 work calls after todo/write) -> silent
  const qa = f.session()
  f.write(qa, TODOS)
  f.emit(qa, 'assistant/message', { content: [{ type: 'text', text: 'quick answer' }] })
  assert.equal((await runStop(qa)).length, 0, 'no work after todo/write must stay silent')

  // 2) Substantive work followed by stop with open todos -> nudges ONCE, never loops
  const work = f.session()
  f.write(work, TODOS)
  f.emit(work, 'assistant/message', { content: [{ type: 'tool-call', name: 'edit', arguments: '{}' }] })
  f.emit(work, 'assistant/message', { content: [{ type: 'text', text: 'All done!' }] })
  const first = await runStop(work)
  assert.equal(first.length, 1, 'must inject one closeout check before stopping with open todos')
  assert.match(first[0].id, /^lean-todo-closeout-/)
  assert.match(first[0].content[0].text, /wire the exporter/)
  assert.match(first[0].content[0].text, /add regression test/)
  // Even if model keeps a blocked todo open and stops again in same turn -> never loops
  f.emit(work, 'user/message', first[0])
  f.emit(work, 'assistant/message', { content: [{ type: 'text', text: 'Waiting on user confirmation.' }] })
  assert.equal((await runStop(work)).length, 0, 'closeout gate must fire at most once per turn')
  // New turn resets gate
  f.emit(work, 'turn/end', { turn: 1 })
  f.emit(work, 'turn/start', { turn: 2 })
  f.emit(work, 'assistant/message', { content: [{ type: 'tool-call', name: 'bash', arguments: '{}' }] })
  assert.equal((await runStop(work)).length, 1, 'new turn re-arms closeout gate')

  // 3) Paused for ask_user_question -> silent
  const ask = f.session()
  f.write(ask, TODOS)
  f.emit(ask, 'assistant/message', { content: [{ type: 'tool-call', name: 'edit', arguments: '{}' }] })
  f.emit(ask, 'assistant/message', { content: [{ type: 'tool-call', name: 'ask_user_question', arguments: '{}' }] })
  f.emit(ask, 'assistant/message', { content: [{ type: 'text', text: 'Please choose an option.' }] })
  assert.equal((await runStop(ask)).length, 0, 'ask_user_question handoff must not trigger closeout gate')

  // 4) Running background job -> silent until job settles
  const bg = f.session()
  f.write(bg, TODOS)
  f.emit(bg, 'assistant/message', { content: [{ type: 'tool-call', name: 'bash', arguments: '{}' }] })
  f.emit(bg, 'job/registered', { jobId: 'bash-bg-1' })
  assert.equal((await runStop(bg)).length, 0, 'active background job must suppress closeout gate')
  f.emit(bg, 'job/settled', { jobId: 'bash-bg-1' })
  assert.equal((await runStop(bg)).length, 1, 'once job settles, closeout gate fires normally')

  const orphan = f.session()
  f.write(orphan, TODOS)
  f.emit(orphan, 'job/registered', { jobId: 'old-job' })
  f.emit(orphan, 'turn/start', { turn: 2 })
  f.emit(orphan, 'assistant/message', { content: [{ type: 'tool-call', name: 'edit' }] })
  const jobs = [{ id: 'old-job', status: 'stopping' }]
  const live = { id: orphan.id, ctx: { get: key => key === 'jobs' ? { list(id) { assert.equal(id, orphan.id); return jobs } } : undefined } }
  assert.equal((await runStop(orphan, live)).length, 0)
  jobs.pop()
  assert.equal((await runStop(orphan, live)).length, 1, 'a lost settlement cannot permanently suppress closeout')

  // 5) Subagent or already-queued nextStep -> silent
  const sub = f.session()
  sub.header = { origin: 'subagent', delegationDepth: 1 }
  f.write(sub, TODOS)
  f.emit(sub, 'assistant/message', { content: [{ type: 'tool-call', name: 'edit', arguments: '{}' }] })
  assert.equal((await runStop(sub)).length, 0, 'subagents stay silent')

  const stacked = f.session()
  f.write(stacked, TODOS)
  f.emit(stacked, 'assistant/message', { content: [{ type: 'tool-call', name: 'edit', arguments: '{}' }] })
  assert.equal((await runStop(stacked, { inbox: { nextStep: [{ id: 'other-gate' }] } })).length, 0, 'do not stack with another turn-stopping notice')
})

test('20261208-closeout E2E: real dsh-agent-loop catches dangling open todos and closes cleanly', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')
  const todo = await runtime('@deepseek-ai/dsh-tool-todo')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())

  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin({ name: todo.name, inject: todo.inject, apply: todo.apply }, { reminder: { enabled: false } })
  ctx.tools.register({
    name: 'mock_edit',
    description: 'Mock substantive edit tool',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' } }, additionalProperties: false },
      render: () => [{ type: 'text', text: 'edited ok' }],
    },
    execute: async () => ({ ok: true }),
  })
  await ctx.plugin({ name, inject: ['tools'], apply }, { staleSteps: 18, staleMinOpenItems: 2, closeoutGate: true })

  let stepNum = 0
  const seenMessages = []
  class CloseoutAdapter extends LlmAdapter {
    async listModels() {
      return [{ id: 'mock-model', context: { contextWindow: 128000, maxOutputTokens: 4096 } }]
    }
    async *stream(request) {
      stepNum += 1
      seenMessages.push(request.messages)
      if (stepNum === 1) {
        const call = { type: 'tool-call', id: 'c1', name: 'todo_write', arguments: JSON.stringify({ todos: TODOS }) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index: 0, block: call }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else if (stepNum === 2) {
        const call = { type: 'tool-call', id: 'c2', name: 'mock_edit', arguments: '{}' }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index: 0, block: call }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else if (stepNum === 3) {
        // Model forgets to close open todos and tries to stop!
        const text = 'Finished editing everything.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } else if (stepNum === 4) {
        // Closeout gate woke step 4 -> model closes all todos!
        const doneTodos = TODOS.map(item => ({ ...item, status: 'completed' }))
        const call = { type: 'tool-call', id: 'c4', name: 'todo_write', arguments: JSON.stringify({ todos: doneTodos }) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index: 0, block: call }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        const text = 'Todos updated and closed.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
  }
  ctx.llm.registerAdapter(['closeout-mock'], new CloseoutAdapter())
  const { create } = await mountAgentLoopTestHarness(ctx)
  const agent = await create('todo-closeout-e2e', { provider: 'closeout-mock', model: 'mock-model' })
  agent.followup({
    id: 'closeout-start',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'Complete the tasks and finish.' }],
  })
  await agent.whenIdle()

  assert.equal(stepNum, 5, 'turn-stopping gate must wake step 4 to close todos, then finish on step 5')
  assert.match(JSON.stringify(seenMessages[3]), /Todo closeout check/)
  const lastTodoWrite = [...agent.session.ownEvents()].reverse().find(e => e.type === 'todo/write')
  assert.ok(lastTodoWrite.data.todos.every(item => item.status === 'completed'), 'all todos must end completed')
})
