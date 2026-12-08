// The ledger budget is only safe if its local pricing matches the meter the
// engine actually compares against. This test prices the same messages with
// both implementations and asserts they agree token for token — the red-team
// review found that any systematic gap either starves the ledger or lets it
// overflow the checkpoint.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { estimateBlockTokens, estimateMessageTokens } from '../compaction-file-ledger.mjs'
import { runtime } from './runtime-helper.mjs'

const cases = [
  { role: 'user', content: [{ type: 'text', text: 'hello world' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'a'.repeat(1001) }] },
  { role: 'user', content: [{ type: 'text', text: '中文内容需要按字节估算吗' }] },
  { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking '.repeat(50) }] },
  {
    role: 'assistant',
    content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'ls -la' }) }],
  },
  { role: 'user', content: [{ type: 'reasoning', text: 'r' }, { type: 'text', text: 't' }] },
  { role: 'system', content: [{ type: 'text', text: 'You are a helpful assistant.' }] },
  {
    role: 'system',
    content: [{ type: 'text', text: 'section one' }, { type: 'text', text: 'section two' }],
  },
  { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'reasoning', text: 'b' }, { type: 'tool-call', id: 'x', name: 'read', arguments: '{"file_path":"/a"}' }] },
  { role: 'user', content: [] },
  { role: 'system', content: [{ type: 'text', text: '   ' }] },
]

test('local message pricing matches dsh-token-meter token for token', async t => {
  const { default: TokenMeter } = await runtime('@deepseek-ai/dsh-token-meter')
  const { Context } = await runtime('@deepseek-ai/cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const meter = new TokenMeter(ctx)
  for (const message of cases) {
    assert.equal(
      estimateMessageTokens(message),
      meter.estimateMessage(message),
      `pricing mismatch for ${JSON.stringify(message).slice(0, 90)}`,
    )
  }
})

test('local block pricing matches the meter for the arms it reproduces', async t => {
  // `estimateContent` is not exported, so price through a one-block message.
  const { default: TokenMeter } = await runtime('@deepseek-ai/dsh-token-meter')
  const { Context } = await runtime('@deepseek-ai/cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const meter = new TokenMeter(ctx)
  const blocks = [
    { type: 'text', text: 'plain text block' },
    { type: 'reasoning', text: 'reasoning block '.repeat(20) },
    { type: 'tool-call', id: 'c', name: 'bash', arguments: '{"command":"ls"}' },
  ]
  for (const block of blocks) {
    const message = { role: 'assistant', content: [block] }
    // assistant price = 4 role tokens + block price
    assert.equal(estimateBlockTokens(block), meter.estimateMessage(message) - 4, JSON.stringify(block))
  }
})
