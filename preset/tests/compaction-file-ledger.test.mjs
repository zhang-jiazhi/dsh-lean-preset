import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  apply,
  displayPath,
  ledgerText,
  MODIFIED_CLOSE,
  MODIFIED_OPEN,
  parseArguments,
  pathsOfCall,
  READ_CLOSE,
  READ_OPEN,
  renderBlock,
} from '../compaction-file-ledger.mjs'

const CWD = '/Users/dev/project'

function ledger(read = [], modified = []) {
  return { read: new Set(read), modified: new Set(modified) }
}

/** Mount against a fake engine, mirroring the host's `ctx.get` + `ctx.effect`. */
function fixture(config = {}, { summarize } = {}) {
  const hooks = new Map()
  const disposers = []
  const calls = []
  const engine = {
    async summarize(input, agent, signal) {
      calls.push({ input, agent, signal })
      if (summarize !== undefined) return summarize(input, agent, signal)
      return { summary: [{ type: 'text', text: 'model summary' }], rawOutput: [{ type: 'text', text: 'model summary' }], llmStreamCall: true }
    },
  }
  const ctx = {
    get: service => (service === 'compaction' ? engine : undefined),
    effect: fn => disposers.push(fn()),
    on: (event, hook) => hooks.set(event, hook),
  }
  apply(ctx, config)
  const session = (cwd = CWD) => ({
    header: { cwd },
    own: [],
    ownEvents() { return this.own },
    isOwnSeq: () => true,
  })
  const emit = (target, type, data, seq = target.own.length) => {
    const event = { type, data, seq }
    target.own.push(event)
    hooks.get('session/event')?.(target, event)
    return event
  }
  const call = (target, name, args) => {
    const callId = `receipt-${target.own.length}`
    emit(target, 'tool/call', { callId, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) })
    emit(target, 'tool/result', { callId, isError: false, meta: name === 'apply_patch' ? { stopped: false } : {} })
  }
  // A region large enough to leave real headroom over the tiny model summary:
  // the plugin spends only what is left, so an empty region would attach
  // nothing by design.
  const region = { messages: [{ role: 'user', content: [{ type: 'text', text: 'older history '.repeat(400) }] }] }
  const compact = target => engine.summarize(region, { session: target }, new AbortController().signal)
  return { engine, hooks, disposers, calls, session, emit, call, compact }
}

test('appends a ledger naming the files read and modified during the session', async () => {
  const f = fixture()
  const s = f.session()
  f.call(s, 'read', { file_path: `${CWD}/src/config.ts` })
  f.call(s, 'edit', { file_path: `${CWD}/src/router.ts`, old_string: 'a', new_string: 'b' })
  const result = await f.compact(s)
  const text = result.summary.map(block => block.text).join('\n')
  assert.ok(text.startsWith('model summary'), 'model output stays first')
  assert.ok(text.includes(READ_OPEN) && text.includes('src/config.ts'), 'read file is listed relative to cwd')
  assert.ok(text.includes(MODIFIED_OPEN) && text.includes('src/router.ts'), 'modified file is listed')
})

test('keeps the model rawOutput untouched so the recorded call stays faithful', async () => {
  const f = fixture()
  const s = f.session()
  f.call(s, 'read', { file_path: `${CWD}/a.ts` })
  const result = await f.compact(s)
  assert.deepEqual(result.rawOutput, [{ type: 'text', text: 'model summary' }])
  assert.equal(result.summary.length, 2)
  assert.equal(result.llmStreamCall, true)
})

test('appends nothing when the session touched no files', async () => {
  const f = fixture()
  const s = f.session()
  f.call(s, 'bash', { command: 'ls' })
  const result = await f.compact(s)
  assert.deepEqual(result.summary, [{ type: 'text', text: 'model summary' }])
})

test('accumulates across compactions without re-reading an earlier checkpoint', async () => {
  const f = fixture()
  const s = f.session()
  f.call(s, 'read', { file_path: `${CWD}/first.ts` })
  const one = await f.compact(s)
  assert.ok(one.summary.at(-1).text.includes('first.ts'))
  f.call(s, 'read', { file_path: `${CWD}/second.ts` })
  const two = await f.compact(s)
  const text = two.summary.at(-1).text
  assert.ok(text.includes('first.ts'), 'earlier file survives the second compaction')
  assert.ok(text.includes('second.ts'), 'new file is added')
})

test('excludes files already listed as modified from the read block', async () => {
  const text = ledgerText(ledger(['a.ts', 'b.ts'], ['b.ts']), { maxFiles: 40, maxChars: 2400 })
  const readPart = text.slice(text.indexOf(READ_OPEN), text.indexOf(READ_CLOSE))
  assert.ok(readPart.includes('a.ts'))
  assert.ok(!readPart.includes('b.ts'), 'modified file is not repeated in the read block')
  const modifiedPart = text.slice(text.indexOf(MODIFIED_OPEN), text.indexOf(MODIFIED_CLOSE))
  assert.ok(modifiedPart.includes('b.ts'))
})

test('rebuilds the ledger from ownEvents when the session is restored cold', async () => {
  const f = fixture()
  const s = f.session()
  // History committed before this plugin mounted: no session/event is emitted.
  s.own.push(
    { type: 'tool/call', seq: 0, data: { callId: 'r', name: 'read', arguments: JSON.stringify({ file_path: `${CWD}/restored.ts` }) } },
    { type: 'tool/result', seq: 1, data: { callId: 'r', isError: false } },
    { type: 'tool/call', seq: 2, data: { callId: 'w', name: 'write', arguments: JSON.stringify({ file_path: `${CWD}/written.ts`, content: 'x' }) } },
    { type: 'tool/result', seq: 3, data: { callId: 'w', isError: false } },
  )
  const result = await f.compact(s)
  const text = result.summary.at(-1).text
  assert.ok(text.includes('restored.ts'), 'read from durable history')
  assert.ok(text.includes('written.ts'), 'write from durable history')
})

test('extracts every target of a multi-file apply_patch', async () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/one.ts',
    '@@',
    '-a',
    '+b',
    '*** Add File: src/two.ts',
    '+new',
    '*** Delete File: src/three.ts',
    '*** Move to: src/four.ts',
    '*** End Patch',
  ].join('\n')
  const paths = pathsOfCall('apply_patch', { input: patch })
  assert.deepEqual(paths.read, [])
  assert.deepEqual(paths.modified, ['src/one.ts', 'src/two.ts', 'src/three.ts', 'src/four.ts'])
})

test('ignores malformed arguments instead of throwing', () => {
  assert.deepEqual(pathsOfCall('read', '{not json'), { read: [], modified: [] })
  assert.deepEqual(pathsOfCall('read', undefined), { read: [], modified: [] })
  assert.deepEqual(pathsOfCall('read', JSON.stringify({ file_path: 42 })), { read: [], modified: [] })
  assert.equal(parseArguments('[1,2]'), undefined)
  assert.deepEqual(parseArguments('{"file_path":"a"}'), { file_path: 'a' })
})

test('ignores tools that do not name files', () => {
  for (const toolName of ['bash', 'todo_write', 'subagent', 'tool_gateway', 'web_fetch']) {
    assert.deepEqual(pathsOfCall(toolName, { file_path: '/x' }), { read: [], modified: [] }, toolName)
  }
})

test('relativises only paths under the session cwd', () => {
  assert.equal(displayPath(`${CWD}/src/a.ts`, CWD), 'src/a.ts')
  assert.equal(displayPath(`${CWD}/src/a.ts`, `${CWD}/`), 'src/a.ts')
  assert.equal(displayPath('/elsewhere/b.ts', CWD), '/elsewhere/b.ts')
  assert.equal(displayPath('/elsewhere/b.ts', undefined), '/elsewhere/b.ts')
  assert.equal(displayPath('', CWD), '')
  assert.equal(displayPath(undefined, CWD), '')
  // A sibling directory sharing the prefix must not be relativised.
  assert.equal(displayPath(`${CWD}-other/c.ts`, CWD), `${CWD}-other/c.ts`)
})

test('handles Windows paths and non-ASCII paths', () => {
  assert.equal(displayPath('C:\\work\\proj\\a.ts', 'C:\\work\\proj'), 'a.ts')
  assert.ok(ledgerText(ledger(['项目/精灵/src/主机.cpp']), { maxFiles: 40, maxChars: 2400 }).includes('项目/精灵/src/主机.cpp'))
})

test('caps the number of listed files, keeping the most recent', () => {
  const read = Array.from({ length: 60 }, (_, index) => `file-${String(index)}.ts`)
  const text = ledgerText(ledger(read), { maxFiles: 5, maxChars: 100_000 })
  const listed = text
    .slice(text.indexOf(READ_OPEN) + READ_OPEN.length, text.indexOf(READ_CLOSE))
    .split('\n')
    .filter(line => line.length > 0)
  assert.equal(listed.length, 5)
  assert.deepEqual(listed, ['file-55.ts', 'file-56.ts', 'file-57.ts', 'file-58.ts', 'file-59.ts'])
})

test('caps the rendered block by characters', () => {
  const read = Array.from({ length: 40 }, (_, index) => `deeply/nested/directory/structure/file-${String(index)}.ts`)
  const block = renderBlock(READ_OPEN, READ_CLOSE, read, 40, 200)
  assert.ok(block.length <= 200, `block length ${String(block.length)} fits the cap`)
  assert.ok(block.startsWith(READ_OPEN) && block.endsWith(READ_CLOSE))
})

test('renders nothing for an empty path list', () => {
  assert.equal(renderBlock(READ_OPEN, READ_CLOSE, [], 40, 2400), '')
  assert.equal(ledgerText(ledger(), { maxFiles: 40, maxChars: 2400 }), '')
})

test('leaves the original result untouched when the summarizer fails', async () => {
  const failure = new Error('summary failed')
  const f = fixture({}, { summarize: async () => { throw failure } })
  const s = f.session()
  f.call(s, 'read', { file_path: `${CWD}/a.ts` })
  await assert.rejects(f.compact(s), failure)
})

test('leaves the original result untouched when it has no summary array', async () => {
  const f = fixture({}, { summarize: async () => ({ llmStreamCall: false }) })
  const s = f.session()
  f.call(s, 'read', { file_path: `${CWD}/a.ts` })
  const result = await f.compact(s)
  assert.deepEqual(result, { llmStreamCall: false })
})

test('restores the original summarize on dispose', async () => {
  const f = fixture()
  const original = f.calls.length === 0 ? f.engine.summarize : undefined
  assert.equal(typeof original, 'function')
  assert.equal(f.disposers.length, 1)
  const s = f.session()
  f.call(s, 'read', { file_path: `${CWD}/a.ts` })
  const result = await f.compact(s)
  assert.equal(result.summary.length, 2)
  f.disposers[0]()
  const after = await f.compact(s)
  assert.deepEqual(after.summary, [{ type: 'text', text: 'model summary' }], 'ledger is gone after dispose')
})

test('falls back to the default caps for invalid config values', async () => {
  for (const config of [{ maxFiles: 0 }, { maxFiles: -1 }, { maxFiles: 1.5 }, { maxFiles: 'many' }, { maxChars: Number.NaN }]) {
    const f = fixture(config)
    const s = f.session()
    f.call(s, 'read', { file_path: `${CWD}/a.ts` })
    const result = await f.compact(s)
    assert.ok(result.summary.at(-1).text.includes('a.ts'), JSON.stringify(config))
  }
})

test('throws at mount when the compaction service is missing', () => {
  assert.throws(
    () => apply({ get: () => undefined, effect: () => {}, on: () => {} }),
    /compaction service is not available/,
  )
})

test('a reloaded generation does not append the ledger twice', async () => {
  // Real Cordis reload creates a new generation on the SAME engine instance
  // before disposing the old one. A naive `engine.summarize = replacement`
  // chains the two and the ledger lands twice (verified on real Cordis).
  const hooks = []
  const disposers = []
  const engine = {
    async summarize() {
      return { summary: [{ type: 'text', text: 'model summary' }], llmStreamCall: true }
    },
  }
  const ctx = {
    get: service => (service === 'compaction' ? engine : undefined),
    effect: fn => disposers.push(fn()),
    on: (event, hook) => hooks.push([event, hook]),
  }
  apply(ctx, {})
  apply(ctx, {})
  const session = { header: { cwd: CWD }, own: [], ownEvents() { return this.own }, isOwnSeq: () => true }
  session.own.push({ type: 'tool/call', seq: 0, data: { callId: 'r', name: 'read', arguments: JSON.stringify({ file_path: `${CWD}/a.ts` }) } },
    { type: 'tool/result', seq: 1, data: { callId: 'r', isError: false } })
  const result = await engine.summarize(
    { messages: [{ role: 'user', content: [{ type: 'text', text: 'region '.repeat(400) }] }] },
    { session },
    new AbortController().signal,
  )
  assert.equal(result.summary.length, 2, 'exactly model + one ledger block')
})

test('dispose restores the original property descriptor, not a captured function', () => {
  let original
  const engine = {
    summarize() { return { summary: [] } },
  }
  original = engine.summarize
  const disposers = []
  const ctx = {
    get: service => (service === 'compaction' ? engine : undefined),
    effect: fn => disposers.push(fn()),
    on: () => {},
  }
  apply(ctx, {})
  assert.notEqual(engine.summarize, original, 'wrapped while mounted')
  for (const dispose of disposers) dispose()
  assert.equal(engine.summarize, original, 'restored to the exact original function')
  assert.equal(Object.hasOwn(engine, 'summarize'), true, 'the own property still exists')
})

test('a sibling wrapper installed after this plugin survives its disposal', () => {
  const engine = {
    async summarize() {
      return { summary: [{ type: 'text', text: 'model summary' }], llmStreamCall: true }
    },
  }
  const disposers = []
  const ctx = {
    get: service => (service === 'compaction' ? engine : undefined),
    effect: fn => disposers.push(fn()),
    on: () => {},
  }
  apply(ctx, {})
  // Someone else wraps on top of us; disposing us must not delete their wrapper.
  const base = engine.summarize
  let siblingCalls = 0
  engine.summarize = async function sibling(...args) {
    siblingCalls += 1
    return base.apply(this, args)
  }
  for (const dispose of disposers) dispose()
  assert.equal(typeof engine.summarize, 'function', 'the sibling wrapper is still installed')
  assert.notEqual(engine.summarize, base, 'the sibling wrapper was not replaced by the old base')
})
