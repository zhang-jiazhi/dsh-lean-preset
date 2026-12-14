// End-to-end coverage against the REAL BasicCompactionEngine, not a fake engine:
// the unit tests prove the ledger text is right, this proves the override is
// what the engine's own `this.summarize(...)` call actually resolves to and that
// the ledger reaches the committed checkpoint message.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply, MODIFIED_OPEN, READ_OPEN } from '../compaction-file-ledger.mjs'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, runtime } from './runtime-helper.mjs'

const CWD = process.cwd()

test('the real compaction engine commits a checkpoint carrying the file ledger', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')
  const { default: TokenMeter } = await runtime('@deepseek-ai/dsh-token-meter')
  const { default: BasicCompaction } = await runtime('@deepseek-ai/dsh-compaction-basic')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const requests = []
  let dialogueTurns = 0
  class Adapter extends LlmAdapter {
    async resolveModel(provider, model) {
      return { provider, id: model, name: model, context: { contextWindow: 4096 } }
    }

    async *stream({ model, messages }) {
      requests.push({ model, messages: structuredClone(messages) })
      // Exactly two tool turns, then a plain answer: the loop must terminate on
      // its own or `whenIdle()` never resolves.
      if (model === 'dialogue' && dialogueTurns < 2) {
        dialogueTurns += 1
        // One read + one edit, then a plain answer: that is enough history to
        // exceed a 4096-token window once the filler message lands.
        const call = dialogueTurns === 1
          ? { type: 'tool-call', id: 'r1', name: 'read', arguments: JSON.stringify({ file_path: `${CWD}/src/config.ts` }) }
          : { type: 'tool-call', id: 'e1', name: 'edit', arguments: JSON.stringify({ file_path: `${CWD}/src/router.ts`, old_string: 'a', new_string: 'b' }) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: call.id, name: call.name, argumentsDelta: call.arguments }
        yield { type: 'block-end', index: 0, block: call }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = model === 'summary' ? 'LOCAL_CHECKPOINT' : 'done'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }

  await mountAgentLoopTestDependencies(ctx)
  // Register stub read/edit tools so the real AgentLoop records successful tool/results
  // (failed UNKNOWN_TOOL calls are intentionally rolled back from the file ledger).
  const okOutput = { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => [{ type: 'text', text: v.text }] }
  ctx.tools.register({ name: 'read', description: 'read', parameters: { type: 'object', properties: { file_path: { type: 'string' } }, required: ['file_path'], additionalProperties: false }, output: okOutput, execute: async ({ file_path }) => ({ text: `<path>${file_path}</path>\n<type>file</type>\n<content>\n21: function recoverKnownSnippet(value) { return value }\n\n(End of file)\n</content>` }) })
  ctx.tools.register({ name: 'edit', description: 'edit', parameters: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } }, required: ['file_path', 'old_string', 'new_string'], additionalProperties: false }, output: okOutput, execute: async () => ({ text: 'ok' }) })
  await ctx.plugin(TokenMeter, {})
  ctx.llm.registerAdapter(['ledger-local'], new Adapter())
  // Mount the ledger plugin BEFORE the engine so its `ctx.get('compaction')`
  // resolves the instance the engine will actually be.
  await ctx.plugin(BasicCompaction, {
    // Auto pressure is off: this test drives `compactNow` so both tool turns are
    // guaranteed to be in the ledger before the checkpoint is taken. With auto
    // pressure the checkpoint lands mid-run and only the first turn is recorded,
    // which makes the assertions depend on loop timing rather than on the plugin.
    auto: false,
    thresholdRatio: 0.5,
    headroomTokens: 0,
    retainTokens: 0,
    summarizationProvider: 'ledger-local',
    summarizationModel: 'summary',
    maxTokens: 128,
    compactionRetries: 0,
  })
  await ctx.plugin({ name: 'ledger-under-test', inject: ['compaction'], apply })

  const { create } = await mountAgentLoopTestHarness(ctx)
  const agent = await create('file-ledger', { provider: 'ledger-local', model: 'dialogue' }, { cwd: CWD })
  agent.followup({
    id: 'ledger-input',
    role: 'user',
    content: [{ type: 'text', text: 'old history word '.repeat(1500) }],
    source: { kind: 'plugin:ledger-test', form: 'notice', summary: 'input' },
  })
  await agent.whenIdle()

  const engine = ctx.get('compaction')
  assert.ok(engine !== undefined, 'the compaction service is mounted')
  // `compactNow(agent, signal, sourceCommandId)` — the signal is the second
  // argument and the engine dereferences it without a guard.
  const compacted = await engine.compactNow(agent, new AbortController().signal)
  assert.ok(compacted !== null, 'compactNow produced a checkpoint')

  const events = agent.session.ownEvents()
  const ended = events.filter(event => event.type === 'compaction/end')
  assert.equal(ended.length, 1, 'exactly one compaction ran')
  assert.equal(ended[0].data.error, undefined, 'the compaction succeeded')

  const summary = events.filter(event => event.type === 'compaction/summary').at(-1)
  assert.ok(summary !== undefined, 'a summary was committed')
  const summaryText = summary.data.summary.map(block => block.text).join('\n')
  assert.ok(summaryText.includes('LOCAL_CHECKPOINT'), 'the model summary is preserved')
  assert.ok(summaryText.includes(READ_OPEN), 'the read ledger reached the committed summary')
  assert.ok(summaryText.includes('src/config.ts'), 'the read path is listed relative to cwd')
  assert.ok(summaryText.includes(MODIFIED_OPEN), 'the modified ledger reached the committed summary')
  assert.ok(summaryText.includes('src/router.ts'), 'the modified path is listed')
  assert.match(summaryText, /<working-set>[\s\S]*recoverKnownSnippet/, 'the real checkpoint carries the selected read excerpt')

  // The model's own output must stay recorded verbatim on the raw call record.
  assert.equal(
    summary.data.rawOutput.map(block => block.text).join('\n'),
    'LOCAL_CHECKPOINT',
    'rawOutput still holds only the model output',
  )

  // And the summary request itself must not have gained the ledger: the
  // auxiliary call has to stay a genuine prefix of the last routed request.
  const summaryCalls = requests.filter(request => request.model === 'summary')
  assert.equal(summaryCalls.length, 1)
  assert.ok(
    !JSON.stringify(summaryCalls[0].messages).includes(READ_OPEN),
    'the summarization request is unchanged by the ledger',
  )
})

test('a real Cordis reload appends the ledger exactly once', async t => {
  // Regression for the P0 the red-team review found on real Cordis: a reload
  // mounts a new generation on the SAME engine instance before the old one is
  // disposed. Assigning `engine.summarize = replacement` chained the two
  // generations and the ledger landed twice (verified: 2 blocks -> 3 blocks).
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { apply, name } = await import('../compaction-file-ledger.mjs')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const engine = {
    async summarize() { return { summary: [{ type: 'text', text: 'model' }] } },
  }
  ctx.provide('compaction')
  ctx.compaction = engine
  const region = { messages: [{ role: 'user', content: [{ type: 'text', text: 'region '.repeat(400) }] }] }
  const session = {
    header: { cwd: process.cwd() },
    own: [{ type: 'tool/call', seq: 0, data: { callId: 'r', name: 'read', arguments: JSON.stringify({ file_path: `${process.cwd()}/a.ts` }) } },
      { type: 'tool/result', seq: 1, data: { callId: 'r', isError: false } }],
    ownEvents() { return this.own },
    isOwnSeq: () => true,
  }
  const count = async () => (await engine.summarize(region, { session }, new AbortController().signal)).summary.length

  await ctx.plugin({ name, inject: ['compaction'], apply }, {})
  assert.equal(await count(), 2, 'first generation: model + one ledger block')
  await ctx.plugin({ name, inject: ['compaction'], apply }, {})
  assert.equal(await count(), 2, 'after reload: still exactly one ledger block')
})
