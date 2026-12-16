import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply as focus } from '../focus-drift-guard.mjs'
import { apply as normalize } from '../tool-call-normalizer.mjs'
import { apply as todo } from '../todo-anchor.mjs'
import { buildSessionMetrics, compactEvent, aggregateSessions } from '../tools/lean-session-metrics.mjs'

function harness(apply, config = {}) {
  const hooks = new Map(), events = [], injected = []
  const session = { id: 'opt13', header: { cwd: '/repo' }, isOwnSeq: () => true, ownEvents: () => events }
  const agent = { session, inject: m => injected.push(m), inbox: { nextStep: [] } }
  apply({ on: (event, fn) => hooks.set(event, fn), get() {} }, config)
  const send = (type, data) => {
    const e = { type, data, seq: events.length + 1 }
    events.push(e)
    hooks.get('session/event')?.(session, e)
  }
  const pre = async () => (await hooks.get('agent/pre-step')({ agent, step: events.length + 1, messages: [] }, async () => ({ kind: 'enter', messages: [] }))).messages
  const stop = async () => { await hooks.get('agent/turn-stopping')({ agent, turn: 1 }); return injected.length }
  const call = (id, name, args = {}) => {
    const data = { type: 'tool-call', name, id, callId: id, arguments: JSON.stringify(args) }
    send('assistant/message', { message: { role: 'assistant', content: [data] } })
    send('tool/call', data)
  }
  const finish = (id, meta = {}, error = false) => send('tool/result', { message: { role: 'tool', toolCallId: id, isError: error }, meta })
  send('turn/start', { turn: 1 })
  return { hooks, send, call, finish, pre, stop, events, injected }
}

test('opt13: direct wrappers alone merit a serial reminder', async () => {
  const cases = [['tool_gateway', { calls: [{}, {}] }], ['multi_edit', { edits: [{}, {}] }], ['apply_patch', {}], ['todo_write', {}], ['read', {}, 'failure'], ['read', {}, 'filter'], ['read', {}, 'plain']]
  for (const [name, args, kind] of cases) {
    const h = harness(focus, { serialMicroSteps: 3, serialSingleCallSteps: 5 })
    for (let i = 0; i < 5; i++) {
      const id = 'p' + i, error = kind === 'failure'
      const code = kind === 'filter' ? 'const r = await tools.read(params); inspect(r.lines.filter(l => l.number > 5))' : `inspect(await tools.${name}({}))`
      h.call(id, 'run_code', { code })
      const info = { parentCallId: id, subCallId: id + ':0', name, arguments: args }
      h.send('tool/ptc-dispatch-start', info)
      h.send('tool/ptc-dispatch', { ...info, isError: error })
      h.finish(id, {}, error)
    }
    assert.equal((await h.pre()).length, kind === 'plain' ? 1 : 0, `${name}/${kind}`)
  }
})

const ok = { leanBash: { kind: 'foreground', exitCode: 0 } }
test('opt13: auxiliary CLI checks never claim edits, real edits still stale a verified file', async () => {
  const h = harness(focus)
  h.call('c', 'bash', { command: 'npm test', workdir: '/repo/a' })
  h.finish('c', ok)
  h.call('other', 'bash', { command: 'node lean-check.mjs && node lean-config-keys.mjs', workdir: '/repo/bin' })
  h.finish('other', ok)
  assert.equal((await h.pre()).length, 0)
  h.call('u', 'bash', { command: 'node custom.js' })
  h.finish('u', ok)
  assert.doesNotMatch(JSON.stringify(await h.pre()), /confirmed file edit/)
  h.call('f', 'edit', { file_path: '/repo/b/foo.js' })
  h.finish('f', { path: '/repo/b/foo.js' })
  assert.equal((await h.pre()).length, 0)
  h.call('w', 'edit', { file_path: '/repo/a/x.js' })
  h.finish('w', { path: '/repo/a/x.js' })
  assert.match(JSON.stringify(await h.pre()), /confirmed file edit/)
})

test('opt13: final verified todo can piggyback, failed and unfinished work keep the gate', async () => {
  for (const mode of ['ok', 'pending', 'failed', 'laterEdit']) {
    const h = harness(todo, { closeoutGate: true })
    const todos = [{ content: 'test code', status: 'in_progress' }]
    if (mode === 'pending') todos.push({ content: 'ship changes', status: 'pending' })
    h.send('todo/write', { todos })
    h.call('test', 'bash', { command: 'npm test' })
    h.finish('test', mode === 'failed' ? { leanBash: { kind: 'foreground', exitCode: 1 } } : ok)
    if (mode === 'laterEdit') { h.call('e', 'edit', { file_path: 'x.js' }); h.finish('e', { path: 'x.js' }) }
    const messages = await h.pre()
    if (mode === 'ok') {
      assert.match(messages[0]?.id ?? '', /lean-todo-finish/)
      h.send('user/message', messages[0])
    }
    assert.equal(await h.stop(), mode === 'ok' ? 0 : 1, mode)
  }
})

test('opt13: capped programs retain text/image order, with no unavailable log hint', async () => {
  const h = harness(normalize, { maxRunCodeInlineBytes: 1024 })
  const text = text => ({ type: 'text', text })
  const content = [text('Image one'), {type:'image', id:1}, text('-----BEGIN TEST PRIVATE KEY-----' + 'a'.repeat(4000) + 'Image two'), {type:'image', id:2}]
  const res = await h.hooks.get('tools/post-execute')({ name:'run_code', token:Symbol() }, { isError:false, content }, async () => ({ kind:'accept', content }))
  assert.deepEqual(res.content.slice(0,4).map(b => b.type), ['text','image','text','image'])
  const out = res.content.map(b => b.text ?? '').join('')
  assert.match(out, /Image two/)
  assert.doesNotMatch(out, /saved log/)
  assert.ok(Buffer.byteLength(out) <= 1024)
})

test('opt13: system/message, tool schema changes, large cached contexts and dispatch overlap survive compact logs', () => {
  const events = [{type:'session', id:'s', seq:0, createdAt:1, agentPreset:'lean'}]
  const records = []
  const push = (type, data = {}) => events.push({ type, seq: events.length, data })
  function step(inputTokens, cacheReadTokens) {
    push('step/start')
    push('assistant/message')
    records.push({ seq: events.length - 1, inputTokens, cacheReadTokens })
  }
  const header = description => push('request/header', { reason:'change', header:{ tools:[{ name:'read', description }] } })
  header('v1')
  step(89000, 130000)
  push('system/message', { message:{ role:'system', content:[{type:'text',text:'changed instruction'}] } })
  step(30000, 110000)
  header('v2')
  step(40000, 60000)
  step(30001, 0)
  push('tool/call', { callId:'p', name:'run_code', arguments:'{}' })
  const child = (id, done, isError = false) => push(done ? 'tool/ptc-dispatch' : 'tool/ptc-dispatch-start',
    { parentCallId:'p', subCallId:id, name:'read', arguments:{ file_path:id }, isError })
  child('a', false); child('b', false); child('a', true); child('b', true, true)
  push('tool/result', { message:{ toolCallId:'p', isError:false, content:[] } })
  const compact = events.map(compactEvent)
  assert.ok(!JSON.stringify(compact).includes('changed instruction'))
  for (const log of [events, compact]) {
    const m = buildSessionMetrics({ id:'s', events:log, records })
    for (const result of [m, aggregateSessions([m])]) {
      assert.equal(result.cacheCliffs.count, 3)
      assert.equal(result.cacheCliffs.uncachedTokens, 100001)
      assert.deepEqual(result.cacheCliffs.byCause, { 'header-system':1, 'header-tools':1, unknown:1 })
      assert.equal(result.cacheCliffs.readDrops, 3)
      assert.equal(result.runCode.overlappingBatches, 1)
      assert.equal(result.runCode.readBatches, 1)
      assert.equal(result.runCode.failedSubCalls, 1)
      assert.equal(result.runCode.peakInFlight, 2)
    }
  }
})
