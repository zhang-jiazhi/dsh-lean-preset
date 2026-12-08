import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from './runtime-helper.mjs'
import { toolResultDerived, buildSessionMetrics, parseSessionLog } from '../tools/lean-session-metrics.mjs'

const { Context } = await runtime('@deepseek-ai/cordis')
const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')

class BusinessValueAdapter extends LlmAdapter {
  calls = 0
  async *stream() {
    if (++this.calls === 1) {
      const block = { type: 'tool-call', id: 'business-value-call', name: 'business_value', arguments: '{}' }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

test('native durable business value cannot override canonical success or supply batch metadata', async () => {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  ctx.tools.register({
    name: 'business_value', description: 'Return a successful synthetic business value.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        isError: { type: 'boolean' }, error: { type: 'string' }, meta: { type: 'object', additionalProperties: true },
      } },
      render: () => [{ type: 'text', text: 'Business status, not an executor failure.' }],
    },
    execute: async () => ({ isError: true, error: 'a business field', meta: {
      gatewayCalls: [{ index: 0, name: 'business-only', status: 'error', outcome: 'unknown' }],
    } }),
  })
  ctx.llm.registerAdapter(['native-business-value-test'], new BusinessValueAdapter())
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create('native-business-value-test', { provider: 'native-business-value-test', model: 'fixture' })
  agent.followup({ id: 'business-input', role: 'user', source: { kind: 'plugin', plugin: 'native-business-value-test' }, content: [{ type: 'text', text: 'Run the business probe, then finish.' }] })
  await agent.whenIdle()
  const event = agent.session.ownEvents().find(e => e.type === 'tool/result')
  assert.ok(event, 'the real native executor must persist a result')
  assert.equal(event.data.message.isError, false)
  // The durable event need not retain the raw business value; only the
  // executor's canonical message flag and presentation metadata are authority.
  assert.equal(event.data.meta?.gatewayCalls, undefined, 'business meta is not presentation metadata')
  const derived = toolResultDerived(event.data)
  assert.equal(derived.isError, false)
  assert.equal(derived.batch, null)
})

test('top-level describe guidance keeps full and compact missing-argument classification', () => {
  const time = Date.now()
  const text = 'Provide top-level "name" for action="describe", e.g. {"action":"describe","name":"<exact-tool-name>"}. "input" is used only with action="call".'
  const events = [
    { type: 'session', id: 'name-hint', agentPreset: 'lean', createdAt: time },
    { type: 'tool/call', seq: 1, time, data: { callId: 'name-hint', name: 'tool_gateway', arguments: JSON.stringify({ action: 'describe', input: { name: 'read' } }) } },
    { type: 'tool/result', seq: 2, time, data: { message: { toolCallId: 'name-hint', isError: true, content: [{ type: 'text', text }] } } },
  ]
  for (const input of [events, parseSessionLog(events.map(e => JSON.stringify(e)).join('\n')).events]) {
    const result = buildSessionMetrics({ id: 'name-hint', file: 'synthetic', events: input })
    assert.equal(result.errorCategories['arguments-validation'], 1)
    assert.equal(result.gateway.errorKinds['missing-argument'], 1)
  }
})
