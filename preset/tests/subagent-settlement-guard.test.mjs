import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from './runtime-helper.mjs'
import {
  apply,
  extractDeliverableFiles,
  toolCallReferencesFile,
  toolCallTargetsChild,
} from '../subagent-settlement-guard.mjs'
import { loadEntryYaml } from './entry-schema.mjs'

function createMockHarness(config = {}) {
  const listeners = new Map()
  const services = new Map()
  const warnings = []
  const ctx = {
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event)
        if (list) listeners.set(event, list.filter(x => x !== fn))
      }
    },
    get(name) { return services.get(name) },
    logger: { warn: (m) => warnings.push(m) },
  }
  apply(ctx, config)

  let seq = 0
  const events = []
  const injected = []
  const session = {
    id: 'parent-session',
    get seq() { return events.length },
    isOwnSeq: () => true,
    ownEvents: () => [...events],
    push(type, data, time = Date.now()) {
      const ev = { seq: seq++, type, data, time }
      events.push(ev)
      for (const fn of (listeners.get('session/event') ?? [])) fn(session, ev)
      return ev
    },
  }
  const agent = {
    id: 'parent-session',
    session,
    inject(msg) { injected.push(msg) },
  }
  const fireTurnStopping = async (turn, signal = new AbortController().signal) => {
    for (const fn of (listeners.get('agent/turn-stopping') ?? [])) {
      await fn({ agent, turn, signal })
    }
  }
  const firePreStep = async (step, messages = []) => {
    const fns = listeners.get('agent/pre-step') ?? []
    let idx = 0
    const next = async () => {
      if (idx < fns.length) return fns[idx++]({ agent, step }, next)
      return { kind: 'enter', messages }
    }
    return next()
  }
  return { ctx, services, session, agent, injected, warnings, fireTurnStopping, firePreStep }
}

test('extractDeliverableFiles extracts real deliverables and ignores binaries, URLs, and negated mentions', () => {
  const dialogMsg = 'Background subagent dialog-a finished. Its closing message: `rea_jxg/rebuild/contracts-dialog.md` 已写好（83 行，未改任何 `.cpp`/`.h`/CMake，样本 `rea_jxg/jdjx_cur.dll`，参考 https://example.com/foo.md）。'
  assert.deepEqual(extractDeliverableFiles(dialogMsg), ['rea_jxg/rebuild/contracts-dialog.md'])

  const skillMsg = '已交付 `rea_jxg/rebuild/skill-aliases.csv` 与 `rea_jxg/rebuild/contracts-skill.md`，未修改 src/record_reader.cpp，v4.1 版本正常。'
  assert.deepEqual(extractDeliverableFiles(skillMsg), ['rea_jxg/rebuild/skill-aliases.csv', 'rea_jxg/rebuild/contracts-skill.md'])

  assert.equal(toolCallReferencesFile('read', '{"path":"rea_jxg/rebuild/contracts-dialog.md"}', 'rea_jxg/rebuild/contracts-dialog.md'), true)
  assert.equal(toolCallReferencesFile('bash', '{"command":"cat contracts-dialog.md"}', 'rea_jxg/rebuild/contracts-dialog.md'), false)
  assert.deepEqual(extractDeliverableFiles('只读审阅。参考 `console.log`、`src/index.ts`。'), [])
  assert.deepEqual(extractDeliverableFiles('已交付 `docs/new report.md`。'), ['docs/new report.md'])
  assert.equal(toolCallReferencesFile('read', '{"file_path":"src/index.ts"}', 'src/index.ts', '/project/b', '/project/a'), false)
  assert.equal(toolCallReferencesFile('todo_write', '{"todos":[{"content":"contracts-dialog.md"}]}', 'rea_jxg/rebuild/contracts-dialog.md'), false)
  assert.equal(toolCallTargetsChild('send_message', '{"agent":"tradebatch-a","message":"继续"}', { name: 'tradebatch-a', childId: 'c1' }), true)
})

test('仅有正常文本回执时不重启模型，未检查的文件和失败仍提醒', async () => {
  for (const [stopReason, text, expected] of [['completed', 'Reviewed code. No edits.', 0], ['completed', 'Saved `src/out.md`.', 1], ['error', 'Incomplete work.', 1]]) {
    const h = createMockHarness({ requireActionOnStop: true })
    h.session.push('turn/start', { turn: 8 })
    h.session.push('subagent/catalog', { childId: 'first-1', name: 'fixture', mode: 'continuable' })
    h.session.push('user/message', { source: { kind: 'subagent-settled', senderSessionId: 'first-1', stopReason }, content: [{ type: 'text', text }] })
    h.session.push('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] } })
    await h.fireTurnStopping(8)
    assert.equal(h.injected.length, expected, text)
  }
})

test('busy-turn skimmed deliverable triggers exactly one stop-gate notice, then releases cleanly', async () => {
  const h = createMockHarness()
  h.session.push('turn/start', { turn: 46 })
  h.session.push('subagent/catalog', { childId: '481591b3', name: 'dialog-a', label: '对话链完整闭合', mode: 'continuable' })
  h.session.push('user/message', {
    source: { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: '481591b3' },
    content: [{ type: 'text', text: 'Background subagent dialog-a finished. Its closing message: `rea_jxg/rebuild/contracts-dialog.md` 已写好。' }],
  })
  // Parent glues on another task without reading contracts-dialog.md
  h.session.push('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '继续生成 GAP_OVERVIEW.md。' }] } })

  // First turn-stopping: MUST inject verification notice
  await h.fireTurnStopping(46)
  assert.equal(h.injected.length, 1)
  assert.match(h.injected[0].content[0].text, /dialog-a/)
  assert.match(h.injected[0].content[0].text, /contracts-dialog\.md/)

  // Even if parent STILL ends turn without reading it, anti-loop prevents a second nudge for the same settlement!
  await h.fireTurnStopping(46)
  assert.equal(h.injected.length, 1, 'same settlement must never trigger a second reminder')
})

test('settlement reminders only acknowledge children actually delivered within the notice budget', async () => {
  const h = createMockHarness()
  h.session.push('turn/start', { turn: 7 })
  const names = Array.from({ length: 10 }, (_, i) => `worker-${i}`)
  for (const name of names) {
    h.session.push('subagent/catalog', { childId: name, name, label: 'fixture' })
    h.session.push('user/message', {
      source: { kind: 'subagent-settled', stopReason: 'max-tokens', senderSessionId: name }, content: [],
    })
  }
  const inject = h.agent.inject
  h.agent.inject = undefined
  await h.fireTurnStopping(7)
  h.agent.inject = inject
  await h.fireTurnStopping(7)
  await h.fireTurnStopping(7)
  const text = h.injected.map(m => m.content[0].text)
  assert.ok(text.every(t => t.length <= 1400))
  for (const name of names) assert.equal(text.filter(t => t.includes(name)).length, 1, name)
})

test('reading delivered file or preceding agent-message relay marks deliverable consumed', async () => {
  const h = createMockHarness()
  h.session.push('turn/start', { turn: 10 })
  h.session.push('subagent/catalog', { childId: 'c-cstring', name: 'cstring-a', label: 'CString 布局', mode: 'continuable' })
  h.session.push('user/message', {
    source: { kind: 'agent-message', form: 'relay', senderSessionId: 'c-cstring' },
    content: [{ type: 'text', text: 'Agent cstring-a sent a message: 完成。只写了 `rea_jxg/rebuild/contracts-cstring.md`。' }],
  })
  h.session.push('user/message', {
    source: { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: 'c-cstring' },
    content: [{ type: 'text', text: 'Background subagent cstring-a finished. It sent you a message just before finishing, so its closing message is omitted.' }],
  })
  // Parent actually opens the delivered file
  h.session.push('tool/call', { name: 'read', callId: 'inspect', arguments: '{"path":"rea_jxg/rebuild/contracts-cstring.md"}' })
  h.session.push('tool/result', { message: { toolCallId: 'inspect', isError: false } })

  await h.fireTurnStopping(10)
  assert.equal(h.injected.length, 0, 'opening the delivered file satisfies the guard')
})

test('only a successful inspection of the exact delivered path counts', async () => {
  for (const [path, failed, pending] of [['other/index.ts', false, 1], ['src/index.ts', true, 1], ['src/index.ts', false, 0]]) {
    const h = createMockHarness()
    h.session.push('turn/start', { turn: 1 })
    h.session.push('user/message', { source: { kind: 'subagent-settled', senderSessionId: 'child', stopReason: 'completed' }, content: [{ type: 'text', text: '已交付 `src/index.ts`。' }] })
    h.session.push('tool/call', { name: 'read', callId: 'inspect', arguments: JSON.stringify({ file_path: path }) })
    h.session.push('tool/result', { message: { toolCallId: 'inspect', isError: failed } })
    await h.fireTurnStopping(1)
    assert.equal(h.injected.length, pending, `${path} failed=${failed}`)
  }
})

test('incomplete max-tokens child ignored mid-turn triggers stop-gate, while explicit ack or send_message clears it', async () => {
  const h = createMockHarness()
  h.session.push('turn/start', { turn: 45 })
  h.session.push('subagent/catalog', { childId: '5fd0e205', name: 'tradebatch-a', label: '交易批次', mode: 'continuable' })
  h.session.push('user/message', {
    source: { kind: 'subagent-settled', form: 'notice', stopReason: 'max-tokens', senderSessionId: '5fd0e205' },
    content: [{ type: 'text', text: 'Background subagent tradebatch-a ran out of room before it finished. It left no closing message.' }],
  })
  // Parent ignores it completely
  h.session.push('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: '继续验证 jx_core 构建。' }] } })

  await h.fireTurnStopping(45)
  assert.equal(h.injected.length, 1)
  assert.match(h.injected[0].content[0].text, /tradebatch-a/)
  assert.match(h.injected[0].content[0].text, /max-tokens/)

  // If parent sends follow-up via send_message, child returns to running and does not re-trigger on next turn
  h.session.push('tool/call', { name: 'send_message', arguments: '{"agent":"tradebatch-a","message":"继续"}' })
  h.session.push('turn/start', { turn: 46 })
  h.session.push('user/message', {
    source: { kind: 'subagent-settled', form: 'notice', stopReason: 'max-tokens', senderSessionId: '5fd0e205' },
    content: [{ type: 'text', text: 'Background subagent tradebatch-a ran out of room before it finished.' }],
  })
  h.session.push('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'tradebatch-a 无交付，我接手处理。' }] } })
  await h.fireTurnStopping(46)
  assert.equal(h.injected.length, 1, 'explicit acknowledgment marks incomplete child handled')
})

test('cold missed-callback reconciliation recovers settled child when parent never received subagent-settled', async () => {
  const h = createMockHarness()
  let disposed = false
  h.services.set('agents', { get: () => undefined }) // child no longer running in memory
  h.services.set('sessionQuery', {
    async observeSession(childId) {
      assert.equal(childId, 'orphan-1')
      return {
        events: [
          { seq: 1, type: 'turn/start', time: 1000, data: { turn: 1 } },
          {
            seq: 2, type: 'assistant/message', time: 2000,
            data: { message: { role: 'assistant', content: [{ type: 'text', text: '已完成 `docs/recovered-report.md` 全部验证。' }] } },
          },
          { seq: 3, type: 'turn/end', time: 2001, data: { turn: 1, reason: { kind: 'completed' } } },
        ],
        [Symbol.dispose]() { disposed = true },
      }
    },
  })

  h.session.push('turn/start', { turn: 1 }, 500)
  h.session.push('subagent/catalog', { childId: 'orphan-1', name: 'worker-orphan', label: '冷恢复测试', mode: 'continuable' }, 900)

  await h.fireTurnStopping(1)
  assert.equal(disposed, true, 'observation must always be disposed')
  assert.equal(h.injected.length, 1)
  assert.match(h.injected[0].content[0].text, /Recovered background subagent completion/)
  assert.match(h.injected[0].content[0].text, /worker-orphan/)
  assert.match(h.injected[0].content[0].text, /docs\/recovered-report\.md/)

  // Next stop check must NOT re-recover the same turn
  await h.fireTurnStopping(1)
  assert.equal(h.injected.length, 1)
})

test('post-compaction re-anchors running and unconsumed subagents once, skipping failed compactions', async () => {
  const h = createMockHarness()
  h.session.push('turn/start', { turn: 5 })
  h.session.push('subagent/catalog', { childId: 'c-run', name: 'still-running', label: '仍在分析', mode: 'continuable' })
  h.session.push('subagent/catalog', { childId: 'c-done', name: 'readbatch-a', label: '只读清单', mode: 'continuable' })
  h.session.push('user/message', {
    source: { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: 'c-done' },
    content: [{ type: 'text', text: '已写好 `rea_jxg/rebuild/contracts-read3.md`。' }],
  })

  // Failed compaction must NOT arm anchor
  h.session.push('compaction/end', { compactionId: 'f1', error: 'summary truncated' })
  const d0 = await h.firePreStep(1)
  assert.equal(d0.messages.length, 0)

  // Real compaction arms anchor
  h.session.push('compaction/end', { compactionId: 'c1' })
  const d1 = await h.firePreStep(2)
  assert.equal(d1.messages.length, 1)
  assert.match(d1.messages[0].content[0].text, /still-running/)
  assert.match(d1.messages[0].content[0].text, /readbatch-a/)
  assert.match(d1.messages[0].content[0].text, /contracts-read3\.md/)

  // Durable receipt clears pending anchor
  h.session.push('user/message', d1.messages[0])
  const d2 = await h.firePreStep(3)
  assert.equal(d2.messages.length, 0)
})

test('preset mounts subagent-settlement-guard in lean.patch.yml', async () => {
  const patch = await loadEntryYaml()
  const flatten = (rows) => rows.flatMap((r) => (Array.isArray(r.config) ? [r, ...flatten(r.config)] : [r]))
  const preset = flatten(patch.flatMap((e) => e.insert ?? [])).find((r) => r.id === 'preset-lean')
  const row = flatten(preset.config.plugins).find((r) => r.id === 'subagent-settlement-guard')
  assert.ok(row, 'subagent-settlement-guard row missing from lean.patch.yml')
  assert.match(row.name, /subagent-settlement-guard-entry-20261216-redteam5\.mjs$/)
  assert.equal(row.disabled, undefined)
  assert.equal(row.config.coldReconcile, true)
  assert.equal(row.config.requireActionOnStop, true)
})

test('receipt projection preserves failures, structured results and results without an artifact', async () => {
  const h = createMockHarness()
  const source = { kind: 'subagent-settled', form: 'notice', stopReason: 'completed', senderSessionId: 'child-dialog' }
  const closing = { type: 'text', text: `Large result ${'🧪 '.repeat(1100)}` }
  const blocks = [{ type: 'text', text: 'Child completed.' }, { type: 'text', text: 'Its closing message:' }]
  const fileClosing = { ...closing, text: `${closing.text}\n\`artifacts/dialog.md\`` }
  const messages = [
    { id: 'text-only', source, content: [...blocks, closing] },
    { id: 'failure', source: { ...source, stopReason: 'max-tokens' }, content: [...blocks, fileClosing] },
    { id: 'structured', source, content: [...blocks, fileClosing, { type: 'text', text: 'Structured result: {"answer":42}' }] },
    { id: 'manual', source: { kind: 'agent-message' }, content: [...blocks, fileClosing] },
    { id: 'short', source, content: [...blocks, { type: 'text', text: '`artifacts/dialog.md`' }] },
  ]
  assert.equal((await h.firePreStep(1, messages)).messages, messages)
})

test('real AgentLoop: compact receipt is durable, inbox keeps full text, and the stop gate checks the delivered file', async () => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')

  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin({ name: 'test-subagent-guard', inject: [], apply }, { maxNudgesPerTurn: 2, coldReconcile: false })

  let stepCalls = 0
  let modelReceipt = ''
  class TwoStepAdapter extends LlmAdapter {
    async *stream(request) {
      stepCalls += 1
      const lastUser = [...request.messages].reverse().find(m => m.role === 'user')
      const lastText = (lastUser?.content ?? []).filter(b => b.type === 'text').map(b => b.text).join('\n')
      if (stepCalls === 1) modelReceipt = lastText
      const reply = stepCalls === 1
        ? 'done with other work'
        : `verified notice: ${lastText.includes('contracts-dialog.md') ? 'OK' : 'MISSING'}`
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  ctx.llm.registerAdapter(['guard-fixture'], new TwoStepAdapter())
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create('real-turn-stopping-guard', { provider: 'guard-fixture', model: 'fixture' })

  // Pre-seed catalog + unconsumed settled subagent inside the turn
  agent.session.append('subagent/catalog', {
    version: 3, childId: 'child-dialog', childCreatedAt: Date.now(), mode: 'continuable', label: '对话链完整闭合', name: 'dialog-a',
  })
  const delivered = 'rea_jxg/rebuild/contracts-dialog.md'
  const closing = `Start ${'🧪 '.repeat(650)}\n已交付 \`${delivered}\`\n${'Tail conclusions. '.repeat(160)}`
  const source = { kind: 'subagent-settled', form: 'notice', summary: 'dialog-a finished', stopReason: 'completed', senderSessionId: 'child-dialog' }
  agent.followup({
    id: 'u-settled-1',
    role: 'user',
    source,
    content: [
      { type: 'text', text: 'Background subagent dialog-a finished.' },
      { type: 'text', text: 'Its closing message:' },
      { type: 'text', text: closing },
    ],
  })
  await agent.whenIdle()

  assert.equal(stepCalls, 2, 'turn-stopping guard must force 1 verification step before turn/end')
  const events = [...agent.session.ownEvents()]
  const raw = events.filter(event => event.type === 'agent/inbox/spliced')
    .flatMap(event => event.data.inserted).find(message => message.id === 'u-settled-1')
  assert.equal(raw.content[2].text, closing)
  const receipt = events.find(event => event.type === 'user/message' && event.data.id === 'u-settled-1').data
  assert.deepEqual(receipt.source, source)
  assert.equal(receipt.content.length, 1)
  assert.ok(receipt.content[0].text.length <= 1600)
  assert.deepEqual(extractDeliverableFiles(receipt.content[0].text), [delivered])
  assert.match(receipt.content[0].text, /Full receipt.*child-dialog/)
  assert.equal(receipt.content[0].text.isWellFormed(), true)
  assert.ok(modelReceipt.includes(receipt.content[0].text))
  assert.ok(!modelReceipt.includes(closing))
  const asstTexts = events
    .filter(e => e.type === 'assistant/message')
    .map(e => (e.data.message.content ?? []).filter(b => b.type === 'text').map(b => b.text).join(''))
  assert.equal(asstTexts.at(-1), 'verified notice: OK')
})

test('boost-opt P2-3: empty step-1 wake after compaction does not inject an anchor message', async () => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const ctx = new Context()
  try {
    await ctx.plugin({ name: 'test-settlement-guard', apply })
    const session = {
      seq: 10,
      ownEvents: () => [
        { seq: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 2, type: 'subagent/catalog', data: { childId: 'c1', name: 'worker-1', label: 'audit' } },
        { seq: 3, type: 'compaction/end', data: { ok: true } },
      ],
    }
    const decision = await ctx.waterfall(
      'agent/pre-step',
      { agent: { session }, step: 1, messages: [] },
      async () => ({ kind: 'enter', messages: [] }),
    )
    assert.deepEqual(decision.messages, [])
  } finally {
    await ctx.fiber.dispose()
  }
})
