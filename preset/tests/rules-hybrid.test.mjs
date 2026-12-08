import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { test } from 'node:test'
import fsPromises from 'node:fs/promises'
import { mkdtemp, writeFile, readFile, rm, mkdir, stat } from 'node:fs/promises'
import { createRequire, syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { pathToFileURL } from 'node:url'
import { apply, parseRules } from '../rules-hybrid.mjs'
import { apply as bootstrap } from '../tool-bootstrap.mjs'
import { runtime, runtimeRequire } from './runtime-helper.mjs'
import { loadEntryYaml } from './entry-schema.mjs'

const resolve = runtimeRequire.resolve
const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')
let nextId = 0
const fresh = () => Session.create(`hybrid-test-${++nextId}`)
const restore = s => Session.fromRestore(s.id, structuredClone(s.snapshotEvents()), structuredClone(s.header), s.inheritedEventCount, 'detached')
const fork = parent => {
  const seed = parent.snapshotEvents()
  const id = `hybrid-fork-${++nextId}`
  return Session.create(id, seed, { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: true, origin: 'subagent', parentSession: parent.id, agentPreset: 'lean', delegationDepth: 1 }, seed.length)
}
const sample = `# Rules\n\n## 0. 核心\n\n- CORE_V1: preserve scope.\n\n## 1. 红线\n\n> 适用：Git 写操作\n\n- GIT_BODY_V1: preserve hooks.\n\n## 2. 证据优先级\n\n> 适用：核对证据\n\n- EVIDENCE_BODY_V1: inspect inputs.\n\n## 4. 会话记录\n\n> 适用：交接与恢复\n\n- RECORD_BODY_V1: keep useful outcomes.\n\n## 5. 编码\n\n> 适用：代码修改\n\n- CODING_BODY_V1: use focused tests.\n\n## 6. 排障\n\n> 适用：故障定位\n\n- DEBUG_BODY_V1: compare hypotheses.\n`

async function fixture(t, content = sample, services = {}, config = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'lean-hybrid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'AGENTS.md')
  await writeFile(file, content)
  const hooks = new Map()
  const tools = new Map()
  const warnings = []
  const ctx = { on: (name, fn) => hooks.set(name, fn), tools: { register: tool => tools.set(tool.name, tool) }, get: name => services[name], logger: { warn: text => warnings.push(text) } }
  apply(ctx, { rulesFile: file, ...config })
  const agent = (session = fresh(), pending = []) => ({ session, inbox: { nextStep: pending, append(target, value) { assert.equal(target, 'next-step'); pending.push(value) }, clear() { pending.length = 0 } } })
  const pre = (a, incoming = [], options = {}) => hooks.get('agent/pre-step')({ agent: a, ...options }, async () => ({ kind: 'enter', messages: incoming }))
  const commit = (a, messages) => {
    for (const message of messages) {
      const event = a.session.append('user/message', message, { surfaceOp: 'append' })
      hooks.get('session/event')(a.session, event)
    }
  }
  const load = (a, sections) => tools.get('rule_load').execute({ sections }, { agent: a })
  return { file, dir, hooks, tools, warnings, agent, pre, commit, load, set: text => writeFile(file, text) }
}
const textOf = messages => messages.flatMap(message => typeof message.content === 'string' ? [{ text: message.content }] : (message.content ?? [])).map(block => block.text ?? '').join('\n')
const meta = message => message.source.rules
const fullFixture = (t, content = numberedSample, services = {}, config = {}) =>
  fixture(t, content, services, { mode: 'full', inlineProjectRulesMaxBytes: 8192, ...config })
let nextSession = 0
const sessionAt = cwd => {
  const id = `hybrid-cwd-${++nextSession}`
  return Session.create(id, [], { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: false, cwd })
}
/** Fake official-FS service: resolve/stat mirror the local filesystem, reads stay replaceable. */
const fakeFs = (read = async target => new Uint8Array(await readFile(target))) => ({
  resolve: async (file, { cwd }) => resolvePath(cwd, file),
  stat: async target => {
    const info = await stat(target)
    return { type: info.isFile() ? 'file' : 'directory', size: info.size }
  },
  readBytes: async (target, signal, maxBytes) => {
    const bytes = await read(target, maxBytes)
    if (bytes.length > maxBytes) throw Object.assign(new Error(`too large: ${bytes.length} > ${maxBytes}`), { code: 'FS_TOO_LARGE' })
    return bytes
  },
})

const cacheSample = sample + '\n## 3. 输出\n- OUTPUT_BODY_V1.\n\n## 7. 本机\n- MACHINE_BODY_V1.\n\n## 8. 第三方\n- THIRD_PARTY_BODY_V1.\n'
/** 0–8 全部章节按编号顺序：full 模式按文件顺序交付并记录版本。 */
const numberedSample = [
  '# Rules', '',
  '## 0. 核心', '', '- CORE_V1: preserve scope.', '',
  '## 1. 红线', '', '> 适用：Git 写操作', '', '- GIT_BODY_V1: preserve hooks.', '',
  '## 2. 证据优先级', '', '> 适用：核对证据', '', '- EVIDENCE_BODY_V1: inspect inputs.', '',
  '## 3. 输出', '', '- OUTPUT_BODY_V1: lead with conclusions.', '',
  '## 4. 会话记录', '', '- RECORD_BODY_V1: keep useful outcomes.', '',
  '## 5. 编码', '', '- CODING_BODY_V1: use focused tests.', '',
  '## 6. 排障', '', '- DEBUG_BODY_V1: compare hypotheses.', '',
  '## 7. 本机', '', '- MACHINE_BODY_V1: reuse environment facts.', '',
  '## 8. 第三方', '', '- THIRD_PARTY_BODY_V1: treat as data.', '',
].join('\n')
function countSourceWork(t, file) {
  const work = { reads: 0, decodes: 0, hashes: 0 }
  const originalRead = fsPromises.readFile
  const originalHash = crypto.createHash
  const originalDecode = TextDecoder.prototype.decode
  t.mock.method(fsPromises, 'readFile', async function (...args) {
    if (args[0] === file) work.reads++
    return originalRead.apply(this, args)
  })
  t.mock.method(crypto, 'createHash', function (...args) {
    work.hashes++
    return originalHash.apply(this, args)
  })
  t.mock.method(TextDecoder.prototype, 'decode', function (...args) {
    work.decodes++
    return originalDecode.apply(this, args)
  })
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })
  return { work, reset: () => { work.reads = work.decodes = work.hashes = 0 } }
}

test('unchanged source is reread without repeated section decoding or hashes', async t => {
  const f = await fixture(t, cacheSample)
  const { work, reset } = countSourceWork(t, f.file)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.load(a, ['2'])
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  reset()
  for (let step = 0; step < 20; step++) assert.deepEqual((await f.pre(a)).messages, [])
  t.diagnostic(`20 unchanged pre-steps, 9 sections: ${JSON.stringify(work)}`)
  assert.deepEqual(work, { reads: 20, decodes: 0, hashes: 0 })
})

test('changed source is reparsed once and tools reuse it without changing pending message ids', async t => {
  const f = await fixture(t, cacheSample)
  const { work, reset } = countSourceWork(t, f.file)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.load(a, ['5'])
  const oldDigest = meta(a.inbox.nextStep[0]).entries[0].digest
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  // Same-length edit must be detected, regardless of timestamp or file size.
  await f.set(cacheSample.replace('CODING_BODY_V1', 'CODING_BODY_V2'))
  reset()
  const updated = await f.pre(a)
  assert.equal(updated.messages.length, 1)
  assert.equal(meta(updated.messages[0]).kind, 'topics')
  assert.notEqual(meta(updated.messages[0]).entries[0].digest, oldDigest)
  assert.match(textOf(updated.messages), /CODING_BODY_V2/)
  assert.deepEqual(work, { reads: 1, decodes: 1, hashes: 10 })
  await f.tools.get('rule_search').execute({ query: 'coding' })
  await f.load(a, ['5'])
  const pending = a.inbox.nextStep.splice(0)
  const claimed = await f.pre(a, pending)
  assert.equal(claimed.messages.length, 1)
  assert.equal(claimed.messages[0].id, pending[0].id)
  assert.deepEqual(work, { reads: 4, decodes: 1, hashes: 11 })
  f.commit(a, claimed.messages)
  // Reverting to a previously seen source is still a change, not a stale hit.
  await f.set(cacheSample)
  reset()
  const reverted = await f.pre(a)
  assert.equal(meta(reverted.messages[0]).entries[0].digest, oldDigest)
  assert.match(textOf(reverted.messages), /CODING_BODY_V1/)
  assert.deepEqual(work, { reads: 1, decodes: 1, hashes: 10 })
})

test('source failures invalidate cached sections and identical recovery is revalidated', async t => {
  const f = await fixture(t, cacheSample)
  const { work, reset } = countSourceWork(t, f.file)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.load(a, ['2'])
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  const failures = [
    { label: 'read failure', breakSource: () => rm(f.file), decodes: 0, pattern: /ENOENT/ },
    { label: 'invalid UTF-8', breakSource: () => f.set(Buffer.from([0xff])), decodes: 1, pattern: /encoded data/ },
    { label: 'oversize source', breakSource: () => f.set('x'.repeat(1024 * 1024 + 1)), decodes: 0, pattern: /exceeds 1 MiB/ },
    { label: 'invalid sections', breakSource: () => f.set('## 0. A\n- A\n## 0. B\n- B\n'), decodes: 1, pattern: /duplicate/ },
  ]
  for (const failure of failures) {
    await failure.breakSource()
    reset()
    const failed = await f.pre(a)
    assert.equal(meta(failed.messages[0]).kind, 'error', failure.label)
    assert.match(textOf(failed.messages), failure.pattern)
    assert.deepEqual(work, { reads: 1, decodes: failure.decodes, hashes: 2 }, failure.label)
    f.commit(a, failed.messages)
    assert.deepEqual((await f.pre(a)).messages, [], failure.label)
    await f.set(cacheSample)
    reset()
    const recovered = await f.pre(a)
    assert.equal(recovered.messages.length, 1, failure.label)
    assert.equal(meta(recovered.messages[0]).kind, 'core', failure.label)
    assert.match(textOf(recovered.messages), /CORE_V1/)
    assert.deepEqual(work, { reads: 1, decodes: 1, hashes: 10 }, failure.label)
    f.commit(a, recovered.messages)
    reset()
    assert.deepEqual((await f.pre(a)).messages, [])
    assert.deepEqual(work, { reads: 1, decodes: 0, hashes: 0 }, failure.label)
  }
})

test('version data never rides the bounded notice summary', async t => {
  const f = await fixture(t)
  const messages = (await f.pre(f.agent())).messages
  const source = messages[0].source
  assert.equal(source.form, 'notice')
  assert.ok(source.summary.length > 0 && source.summary.length <= 120)
  assert.doesNotMatch(source.summary, /[{}]|revision/)
  assert.equal(source.rules.version, 1)
  assert.match(source.rules.revision, /^[a-f0-9]{64}$/)
  const loaded = await f.load(f.agent(), ['5'])
  assert.match(loaded.text, /^Loaded/)
})

test('rule_load refreshCore re-injects the updated core once', async t => {
  const f = await fixture(t)
  const a = f.agent()
  const first = await f.pre(a)
  f.commit(a, first.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
  await f.set(sample.replace('CORE_V1', 'CORE_V2'))
  const loaded = await f.tools.get('rule_load').execute({ sections: ['0'], refreshCore: true }, { agent: a })
  assert.match(loaded.text, /re-injected/)
  assert.equal(a.inbox.nextStep.length, 1)
  assert.match(textOf(a.inbox.nextStep), /CORE_V2/)
  assert.equal(meta(a.inbox.nextStep[0]).kind, 'core')
  // The explicit refresh is one-shot: an ordinary rule_load still does not
  // resend the core block, so the per-step cost is unchanged.
  const second = await f.tools.get('rule_load').execute({ sections: ['0'] }, { agent: a })
  assert.match(second.text, /pass refreshCore:true/)
  assert.equal(a.inbox.nextStep.length, 1)
})

test('parser separates applicability metadata and ignores headings inside fences', () => {
  const parsed = parseRules(sample + '\n```md\n## 99. Example\n```\n')
  assert.equal(parsed.length, 6)
  assert.equal(parsed[1].trigger, 'Git 写操作')
  assert.doesNotMatch(parsed[1].body, /适用/)
  assert.match(parsed.at(-1).body, /## 99\. Example/)
  assert.throws(() => parseRules('## 0. A\ntext\n## 0. B\ntext'), /duplicate/)
  assert.throws(() => parseRules('## 0. Empty\n'), /Empty/)
})

test('first unpromoted request has core and a short catalog, never topic bodies', async t => {
  const f = await fixture(t)
  const a = f.agent()
  const result = await f.pre(a)
  assert.equal(result.messages.length, 1)
  assert.match(textOf(result.messages), /CORE_V1/)
  assert.match(textOf(result.messages), /5\. 编码：代码修改/)
  assert.match(textOf(result.messages), /rule_load/)
  assert.doesNotMatch(textOf(result.messages), /(?:GIT|CODING|DEBUG)_BODY_V1/)
  assert.equal(meta(result.messages[0]).kind, 'core')
  assert.equal(meta(result.messages[0]).entries[0].number, 0)
  f.commit(a, result.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
})

test('a prepared but uncommitted core is offered again after cancellation', async t => {
  const f = await fixture(t)
  const a = f.agent()
  assert.equal((await f.pre(a)).messages.length, 1)
  assert.equal((await f.pre(a)).messages.length, 1)
})

test('a FAILED compaction never re-injects core or drops loaded topics', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  const loaded = await f.load(a, ['5'])
  assert.match(loaded.text, /^Loaded/)
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  // A retry with no checkpoint leaves the transcript in place, so nothing about
  // the rule state may change. `compaction/end` fires with an `error` and no
  // `compaction/summary` on this path.
  const failed = a.session.append('compaction/end', { error: 'isContextWindowExceededError is not defined' })
  f.hooks.get('session/event')(a.session, failed)
  for (let step = 0; step < 3; step += 1) assert.deepEqual((await f.pre(a)).messages, [])
  // The topic version survived too: re-loading the same body is a no-op rather
  // than a second delivery of the identical chapter.
  assert.match((await f.load(a, ['5'])).text, /Already loaded unchanged/)
  // A real checkpoint still re-arms both, in the same session.
  f.hooks.get('session/event')(a.session, a.session.append('compaction/end', {}))
  const after = await f.pre(a)
  assert.equal(after.messages.length, 1)
  assert.match(textOf(after.messages), /CORE_V1/)
})

test('repeated requests and turns never re-inject core; only compaction does', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  // Many later steps of the same session: core stays put and the file is never
  // re-sent, which is the whole point of once-per-session injection.
  for (let step = 0; step < 5; step += 1) assert.deepEqual((await f.pre(a)).messages, [])
  const first = a.session.append('compaction/end', {})
  f.hooks.get('session/event')(a.session, first)
  const afterCompaction = await f.pre(a)
  assert.equal(afterCompaction.messages.length, 1)
  assert.match(textOf(afterCompaction.messages), /CORE_V1/)
  f.commit(a, afterCompaction.messages)
  for (let step = 0; step < 3; step += 1) assert.deepEqual((await f.pre(a)).messages, [])
  const coreCount = () => a.session.ownEvents().filter(event =>
    event.type === 'user/message' && event.data.source?.kind === 'plugin:lean-rules' && event.data.source.rules?.kind === 'core').length
  assert.equal(coreCount(), 2)
})

test('claimed core messages count as visible without a duplicate injection', async t => {
  const f = await fixture(t)
  const a = f.agent()
  const initial = await f.pre(a)
  const result = await f.pre(a, initial.messages)
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].id, initial.messages[0].id)
})

test('unchanged core survives real Session restore and fork-inherited surface', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  assert.equal((await f.pre(f.agent(restore(a.session)))).messages.length, 0)
  // fork 继承了父会话的 surface，规则对模型已经可见：不再重复注入整块。
  assert.equal((await f.pre(f.agent(fork(a.session)))).messages.length, 0)
})

test('a mid-session core edit never re-injects the block, and unused topics stay unloaded', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.set(sample.replace('CODING_BODY_V1', 'CODING_BODY_V2'))
  assert.equal((await f.pre(a)).messages.length, 0)
  // Both edits land in one write: the core change must not re-inject the block,
  // while the coding topic still loads on demand when it is asked for.
  await f.set(sample.replace('CODING_BODY_V1', 'CODING_BODY_V2').replace('CORE_V1', 'CORE_V2'))
  assert.equal((await f.pre(a)).messages.length, 0)
  assert.match((await f.load(a, ['5'])).text, /^Loaded/)
  assert.match(textOf(a.inbox.nextStep), /CODING_BODY_V2/)
})

test('an untouched catalog is not refreshed after the session injection', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.set(sample.replace('适用：代码修改', '适用：代码与接口修改'))
  assert.equal((await f.pre(a)).messages.length, 0)
})

test('topics load by title or number, and pending versions deduplicate concurrently', async t => {
  const f = await fixture(t)
  const a = f.agent()
  await Promise.all([f.load(a, ['5', '编码']), f.load(a, ['编码'])])
  assert.equal(a.inbox.nextStep.length, 1)
  assert.deepEqual(meta(a.inbox.nextStep[0]).entries.map(entry => entry.number), [5])
  assert.match(textOf(a.inbox.nextStep), /CODING_BODY_V1/)
  assert.doesNotMatch(textOf(a.inbox.nextStep), /CORE_V1|DEBUG_BODY_V1/)
  assert.match((await f.load(a, ['5'])).text, /Already loaded unchanged/)
  a.inbox.clear()
  assert.match((await f.load(a, ['5'])).text, /^Loaded/)
})

test('durable topic receipts survive restore; legacy receipts do not hide new versions', async t => {
  const f = await fixture(t)
  const a = f.agent()
  await f.load(a, ['5'])
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  assert.match((await f.load(f.agent(restore(a.session)), ['5'])).text, /Already loaded unchanged/)
  assert.match((await f.load(f.agent(fork(a.session)), ['5'])).text, /Already loaded unchanged/)
  const legacy = f.agent()
  legacy.session.append('user/message', { id: 'legacy', role: 'user', content: [{ type: 'text', text: 'legacy' }], source: { kind: 'plugin', plugin: 'rule-search', form: 'notice', summary: JSON.stringify({ sections: [5] }) } }, { surfaceOp: 'append' })
  assert.match((await f.load(legacy, ['5'])).text, /^Loaded/)
})

test('a pending receipt from another rule path does not suppress loading', async t => {
  const f = await fixture(t)
  const a = f.agent()
  await f.load(a, ['5'])
  const wrongPath = structuredClone(a.inbox.nextStep[0])
  const data = meta(wrongPath)
  data.path += '.other'
  wrongPath.source.rules = { ...wrongPath.source.rules, path: data.path }
  const other = f.agent(fresh(), [wrongPath])
  assert.match((await f.load(other, ['5'])).text, /^Loaded/)
  assert.equal(other.inbox.nextStep.length, 2)
})

test('loaded topics update automatically, but untouched topics remain absent', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.load(a, ['5'])
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  await f.set(sample.replace('CODING_BODY_V1', 'CODING_BODY_V2').replace('DEBUG_BODY_V1', 'DEBUG_BODY_V2'))
  const updated = await f.pre(a)
  assert.equal(updated.messages.length, 1)
  assert.equal(meta(updated.messages[0]).kind, 'topics')
  assert.match(textOf(updated.messages), /CODING_BODY_V2/)
  assert.doesNotMatch(textOf(updated.messages), /DEBUG_BODY_V2|CORE_V1/)
  f.commit(a, updated.messages)
  assert.match((await f.load(a, ['5'])).text, /Already loaded unchanged/)
  assert.equal((await f.pre(a)).messages.length, 0)
})

test('updated claimed topic content is not appended twice', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.load(a, ['5'])
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  await f.set(sample.replace('CODING_BODY_V1', 'CODING_BODY_V2'))
  await f.load(a, ['5'])
  const claimed = a.inbox.nextStep.splice(0)
  const result = await f.pre(a, claimed)
  assert.equal(result.messages.length, 1)
  assert.equal(result.messages[0].id, claimed[0].id)
})

test('removed loaded topics produce a removal receipt, not stale success', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.load(a, ['5'])
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  await f.set(sample.replace(/## 5\. 编码[\s\S]*?(?=## 6\.)/, ''))
  const result = await f.pre(a)
  assert.match(textOf(result.messages), /第 5 章已从该规则文件移除/)
  f.commit(a, result.messages)
  assert.match((await f.load(a, ['5'])).text, /No rule section matches/)
  assert.equal((await f.pre(a)).messages.length, 0)
})

test('compaction restores core and lets needed topics be loaded again', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.load(a, ['5'])
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  const event = a.session.append('compaction/end', {})
  f.hooks.get('session/event')(a.session, event)
  const result = await f.pre(a)
  assert.match(textOf(result.messages), /CORE_V1/)
  assert.doesNotMatch(textOf(result.messages), /CODING_BODY/)
  f.commit(a, result.messages)
  assert.match((await f.load(a, ['5'])).text, /^Loaded/)
  const restored = f.agent(restore(a.session))
  assert.equal((await f.pre(restored)).messages.length, 0)
  assert.match((await f.load(restored, ['5'])).text, /^Loaded/)
})

test('an unused session needs no read; a post-compaction failure is reported once and recovery re-injects core', async t => {
  const f = await fixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await rm(f.file)
  // Core is already injected and no topic is tracked, so nothing re-reads the
  // file and no failure is reported for a session that does not need it.
  assert.equal((await f.pre(a)).messages.length, 0)
  f.hooks.get('session/event')(a.session, a.session.append('compaction/end', {}))
  const result = await f.pre(a)
  assert.equal(meta(result.messages[0]).kind, 'error')
  f.commit(a, result.messages)
  assert.equal((await f.pre(a)).messages.length, 0)
  await f.set(sample)
  const recovered = await f.pre(a)
  assert.match(textOf(recovered.messages), /CORE_V1/)
  f.commit(a, recovered.messages)
  assert.equal((await f.pre(a)).messages.length, 0)
})

test('malformed source never claims successful core injection', async t => {
  const f = await fixture(t, '## 1. Topic\n- no core\n')
  const a = f.agent()
  assert.equal(meta((await f.pre(a)).messages[0]).kind, 'error')
  await f.set('## 0. Core\n- A\n## 0. Duplicate\n- B\n')
  assert.match((await f.tools.get('rule_search').execute({})).text, /unavailable.*duplicate/)
  await f.set(Buffer.from([0xff]))
  assert.match((await f.load(a, ['1'])).text, /failed/)
  await f.set('x'.repeat(1024 * 1024 + 1))
  assert.match((await f.tools.get('rule_search').execute({})).text, /exceeds 1 MiB/)
})

test('rejected, failed or aborted pre-steps do not append rules', async t => {
  const f = await fixture(t)
  const a = f.agent()
  const reject = { kind: 'reject', reason: 'fixture' }
  assert.equal(await f.hooks.get('agent/pre-step')({ agent: a }, async () => reject), reject)
  const failure = new Error('upstream')
  await assert.rejects(f.hooks.get('agent/pre-step')({ agent: a }, async () => { throw failure }), error => error === failure)
  assert.equal((await f.pre(a, [], { signal: AbortSignal.abort() })).messages.length, 0)
})

test('cap, unknown selectors and automatic core remain explicit', async t => {
  const f = await fixture(t)
  const a = f.agent()
  const result = await f.load(a, ['0', '1', '2', '4', '5', 'missing'])
  assert.match(result.text, /Core section 0 is loaded automatically/)
  assert.match(result.text, /Exceeds the 3-section limit, not loaded: 编码/)
  assert.match(result.text, /No rule section matches: missing/)
  assert.deepEqual(meta(a.inbox.nextStep[0]).entries.map(entry => entry.number), [1, 2, 4])
  const b = f.agent()
  await f.load(b, ['0'])
  assert.equal(b.inbox.nextStep.length, 0)
  assert.match((await f.load(b, [])).text, /requires sections/)
  assert.deepEqual(f.tools.get('rule_load').parameters.properties.sections.items, { type: 'string' })
})

test('search uses Chinese, aliases and applicability without returning topic bodies', async t => {
  const f = await fixture(t)
  for (const [query, title] of [['coding', '5 编码'], ['排障', '6 排障'], ['record', '4 会话记录'], ['Git', '1 红线']]) {
    const { text } = await f.tools.get('rule_search').execute({ query })
    assert.match(text, /^Matching rule sections/)
    assert.ok(text.includes(title))
    assert.doesNotMatch(text, /_BODY_V1/)
  }
  assert.match((await f.tools.get('rule_search').execute({ query: 'no-such-topic' })).text, /No rule sections match/)
})

test('project hints cover root through cwd and retain their task-instruction meaning', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-project-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const cwd = join(dir, 'src')
  await mkdir(join(dir, '.git'))
  await mkdir(cwd)
  await writeFile(join(dir, 'AGENTS.md'), 'root')
  await writeFile(join(cwd, 'CLAUDE.local.md'), 'local')
  const fs = { resolve: async (file, { cwd }) => resolvePath(cwd, file), stat: async file => ({ type: (await stat(file)).isFile() ? 'file' : 'directory' }) }
  const f = await fixture(t, sample, { fs })
  const s = Session.create('project-rules', [], { version: SESSION_FORMAT_VERSION, id: 'project-rules', createdAt: Date.now(), isSeeded: false, cwd })
  const result = await f.pre(f.agent(s))
  assert.match(textOf(result.messages), /项目规则文件/)
  assert.ok(textOf(result.messages).includes(join(dir, 'AGENTS.md')))
  assert.ok(textOf(result.messages).includes(join(cwd, 'CLAUDE.local.md')))
  assert.doesNotMatch(textOf(result.messages), /not task instructions|task itself never depends/)
})

test('bootstrap filtering preserves the first-request core plugin message', async t => {
  const f = await fixture(t)
  const a = f.agent()
  const hooks = new Map()
  bootstrap({ on: (name, fn) => hooks.set(name, fn), logger: { warn() {} } }, { bootstrapTools: ['bash', 'str_replace_editor', 'rule_load', 'tool_gateway'], suppressedContextSources: ['agent-instructions', 'skill-catalog'] })
  const coreFirst = await hooks.get('agent/pre-step')({ agent: a }, () => f.pre(a))
  assert.match(textOf(coreFirst.messages), /CORE_V1/)
  const filterFirst = await f.hooks.get('agent/pre-step')({ agent: a }, () => hooks.get('agent/pre-step')({ agent: a }, async () => ({ kind: 'enter', messages: [] })))
  assert.match(textOf(filterFirst.messages), /CORE_V1/)
})

test('the global rule file is not advertised again as a project file', async t => {
  const fs = { resolve: async (file, { cwd }) => resolvePath(cwd, file), stat: async file => ({ type: (await stat(file)).isFile() ? 'file' : 'directory' }) }
  const f = await fixture(t, sample, { fs })
  const id = 'global-is-project'
  const session = Session.create(id, [], { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: false, cwd: f.dir })
  const result = await f.pre(f.agent(session))
  assert.match(textOf(result.messages), /CORE_V1/)
  assert.doesNotMatch(textOf(result.messages), /项目规则文件/)
})

test('production AgentLoop sends core on request one and only the selected topic on request two', { timeout: 10000 }, async t => {
  const f = await fixture(t)
  const runtimeRequire = createRequire(resolve('@deepseek-ai/dsh-session'))
  const runtimeResolve = runtimeRequire.resolve
  const runtime = specifier => import(pathToFileURL(runtimeResolve(specifier)).href)
  // 同上：读生效配置 lean.patch.yml（cordis patch 形态），不再读已停用的
  // agent.cordis.yml。
  const rows = await loadEntryYaml()
  const plugins = rows.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-lean').config.plugins
  const bootstrapConfig = plugins.find(row => row.id === 'tool-bootstrap').config
  const ruleRow = plugins.find(row => row.id === 'rule-search')
  const entry = ruleRow.name
  // The assertion that matters is that the mountable entry named by the LIVE
  // config imports and behaves; the exact filename changes whenever the ESM
  // cache has to be bypassed, so derive it from the config instead of pinning it.
  assert.match(entry, /^@local\/dsh-agent-preset-lean\/rules-hybrid-entry.*\.mjs$/)
  const configured = await import(new URL(`../${entry.replace('@local/dsh-agent-preset-lean/', '')}`, import.meta.url).href)
  assert.equal(plugins.find(row => row.id === 'instruction-hint').disabled, true)
  assert.equal(plugins.find(row => row.id === 'agent-instructions').disabled, true)
  // opt11: full-rules mode puts skill_load in resident/bootstrap and keeps rule_load reachable via gateway;
  // hybrid mode still works identically when rule_load is in bootstrapTools.
  const liveFullMode = ruleRow.config?.mode === 'full'
  const expectedRuleOrSkill = liveFullMode ? 'skill_load' : 'rule_load'
  for (const field of ['bootstrapTools', 'residentTools', 'compactionTools']) assert(bootstrapConfig[field].includes(expectedRuleOrSkill))
  assert(bootstrapConfig.bootstrapTools.includes('tool_gateway'))
  const testBootstrapConfig = liveFullMode
    ? { ...bootstrapConfig, bootstrapTools: [...bootstrapConfig.bootstrapTools, 'rule_load'], residentTools: [...bootstrapConfig.residentTools, 'rule_load'], compactionTools: [...bootstrapConfig.compactionTools, 'rule_load'] }
    : bootstrapConfig
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')
  const { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } = await import('./runtime-helper.mjs')
  const ctx = new Context()
  const requests = []
  class CaptureAdapter extends LlmAdapter {
    async *stream(options) {
      requests.push({ messages: structuredClone(options.messages), tools: structuredClone(options.tools) })
      if (requests.length === 1) {
        const block = { type: 'tool-call', id: 'load-coding', name: 'rule_load', arguments: JSON.stringify({ sections: ['5'] }) }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } else {
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: 'done' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
  }
  try {
    await mountAgentLoopTestDependencies(ctx)
    ctx.llm.registerAdapter(['hybrid-test'], new CaptureAdapter())
    const names = [...testBootstrapConfig.bootstrapTools]
    const available = new Set([...names, ...testBootstrapConfig.residentTools, ...testBootstrapConfig.compactionTools, 'unrelated_tool'])
    available.delete('rule_load')
    for (const name of available) ctx.tools.register({
      name, description: name,
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_args, value) => [{ type: 'text', text: value.text }] },
      execute: async () => ({ text: 'unused' }),
    })
    await ctx.plugin({ name: 'test-bootstrap', apply: bootstrap }, testBootstrapConfig)
    await ctx.plugin({ name: 'test-hybrid-rules', inject: configured.inject, apply: configured.apply }, { rulesFile: f.file })
    const harness = await mountAgentLoopTestHarness(ctx)
    const agent = await harness.create('hybrid-production', { provider: 'hybrid-test', model: 'fixture' })
    const prompt = id => ({ id, role: 'user', content: [{ type: 'text', text: 'Work on this coding task.' }], source: { kind: 'plugin', plugin: 'hybrid-test', form: 'notice', summary: 'test input' } })
    agent.followup(prompt('first-input'))
    await agent.whenIdle()
    assert.equal(requests.length, 2)
    const first = textOf(requests[0].messages)
    const second = textOf(requests[1].messages)
    assert.match(first, /CORE_V1/)
    assert.doesNotMatch(first, /CODING_BODY_V1|DEBUG_BODY_V1/)
    // 非 Team 会话下 send_message 仍受 team gate 过滤，即使它在 residentTools 名单内。
    const expectedFirstTools = names.filter(name => name !== 'send_message').sort()
    assert.deepEqual(requests[0].tools.map(tool => tool.name).sort(), expectedFirstTools)
    assert.match(second, /CODING_BODY_V1/)
    assert.doesNotMatch(second, /DEBUG_BODY_V1/)
    assert.equal(second.split('CORE_V1').length - 1, 1)
    assert.equal(second.split('CODING_BODY_V1').length - 1, 1)
    const expectedPersona = typeof bootstrapConfig.bootstrapPersona === 'string'
      ? bootstrapConfig.bootstrapPersona
      : 'You are a helpful software engineer assistant.'
    assert.ok(requests[0].messages.some(message => message.role === 'system' && textOf([message]).includes(expectedPersona)))
    agent.followup(prompt('second-input'))
    await agent.whenIdle()
    assert.equal(requests.length, 3)
    assert.equal(textOf(requests[2].messages).split('CORE_V1').length - 1, 1)
    assert.equal(textOf(requests[2].messages).split('CODING_BODY_V1').length - 1, 1)
    const coreEvents = agent.session.ownEvents().filter(event => event.type === 'user/message' && event.data.source?.kind === 'plugin:lean-rules' && meta(event.data).kind === 'core')
    assert.equal(coreEvents.length, 1)
  } finally { await ctx.fiber.dispose() }
})

test('full mode upgrades a legacy core-only receipt with every missing chapter exactly once', async t => {
  const f = await fullFixture(t)
  const a = f.agent()
  const legacy = {
    id: 'legacy-core',
    role: 'user',
    content: [{ type: 'text', text: '旧版核心规则' }],
    source: {
      kind: 'plugin:lean-rules',
      form: 'notice',
      summary: '已注入全局工作规则',
      rules: { version: 1, path: f.file, kind: 'core', revision: 'a'.repeat(64), entries: [{ number: 0, digest: parseRules(numberedSample)[0].digest }] },
    },
  }
  f.commit(a, [legacy])
  const first = await f.pre(a)
  assert.equal(first.messages.length, 1)
  assert.deepEqual(meta(first.messages[0]).entries.map(entry => entry.number), [1, 2, 3, 4, 5, 6, 7, 8])
  assert.doesNotMatch(textOf(first.messages), /CORE_V1/)
  assert.match(textOf(first.messages), /GIT_BODY_V1/)
  assert.match(textOf(first.messages), /THIRD_PARTY_BODY_V1/)
  // 已被认领的补章回执不重复补发。
  const claimed = await f.pre(a, first.messages)
  assert.equal(claimed.messages.length, 1)
  assert.equal(claimed.messages[0].id, first.messages[0].id)
  f.commit(a, first.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
  assert.deepEqual((await f.pre(f.agent(restore(a.session)))).messages, [])
})

test('full mode delivers every chapter once, then only changed or new chapters in one message', async t => {
  const f = await fullFixture(t)
  const a = f.agent()
  const first = await f.pre(a)
  assert.equal(first.messages.length, 1)
  assert.deepEqual(meta(first.messages[0]).entries.map(entry => entry.number), [0, 1, 2, 3, 4, 5, 6, 7, 8])
  assert.match(textOf(first.messages), /CORE_V1/)
  assert.match(textOf(first.messages), /THIRD_PARTY_BODY_V1/)
  f.commit(a, first.messages)
  for (let step = 0; step < 3; step += 1) assert.deepEqual((await f.pre(a)).messages, [])
  // 第 0 章修改 + 新增第 9 章：同一步只发一条消息，未变化章节不重发。
  const base = `${numberedSample.replace('CORE_V1', 'CORE_V2')}\n## 9. 新增\n\n- NEW_BODY_V1.\n`
  await f.set(base)
  const changed = await f.pre(a)
  assert.equal(changed.messages.length, 1)
  assert.equal(meta(changed.messages[0]).kind, 'core')
  assert.deepEqual(meta(changed.messages[0]).entries.map(entry => entry.number), [0, 9])
  assert.match(textOf(changed.messages), /CORE_V2/)
  assert.match(textOf(changed.messages), /NEW_BODY_V1/)
  assert.doesNotMatch(textOf(changed.messages), /GIT_BODY_V1|THIRD_PARTY_BODY_V1/)
  f.commit(a, changed.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
  // 只改专项章节时仍是单个 topics 增量。
  await f.set(base.replace('CODING_BODY_V1', 'CODING_BODY_V2'))
  const topic = await f.pre(a)
  assert.equal(topic.messages.length, 1)
  assert.equal(meta(topic.messages[0]).kind, 'topics')
  assert.deepEqual(meta(topic.messages[0]).entries.map(entry => entry.number), [5])
  assert.match(textOf(topic.messages), /CODING_BODY_V2/)
  assert.doesNotMatch(textOf(topic.messages), /CORE_V2/)
  f.commit(a, topic.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
})

test('a transient source failure is reported once and never duplicates the same step', async t => {
  const f = await fullFixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  const { work, reset } = countSourceWork(t, f.file)
  await rm(f.file)
  reset()
  const failed = await f.pre(a)
  assert.equal(failed.messages.length, 1)
  assert.equal(meta(failed.messages[0]).kind, 'error')
  assert.match(textOf(failed.messages), /ENOENT/)
  assert.deepEqual(work, { reads: 1, decodes: 0, hashes: 2 })
  f.commit(a, failed.messages)
  reset()
  assert.deepEqual((await f.pre(a)).messages, [])
  assert.deepEqual(work, { reads: 1, decodes: 0, hashes: 1 })
  // 恢复且内容未变：已送达的章节不重复注入；后续真实变化仍然送达。
  await f.set(numberedSample)
  reset()
  assert.deepEqual((await f.pre(a)).messages, [])
  assert.deepEqual(work, { reads: 1, decodes: 1, hashes: 9 })
  await f.set(numberedSample.replace('DEBUG_BODY_V1', 'DEBUG_BODY_V2'))
  const changed = await f.pre(a)
  assert.equal(changed.messages.length, 1)
  assert.equal(meta(changed.messages[0]).kind, 'topics')
  assert.match(textOf(changed.messages), /DEBUG_BODY_V2/)
  assert.doesNotMatch(textOf(changed.messages), /CORE_V1/)
})

test('an empty first step injects nothing and spends no source read', async t => {
  const f = await fixture(t)
  const a = f.agent()
  const { work, reset } = countSourceWork(t, f.file)
  assert.deepEqual(await f.pre(a, [], { step: 1 }), { kind: 'enter', messages: [] })
  assert.deepEqual(work, { reads: 0, decodes: 0, hashes: 0 })
  // 真实的首次唤醒（有被认领的消息）仍然注入。
  const wake = [{ id: 'wake', role: 'user', content: [{ type: 'text', text: '开始' }], source: { kind: 'user' } }]
  const real = await f.pre(a, wake, { step: 1 })
  assert.equal(real.messages.length, 2)
  assert.match(textOf(real.messages), /CORE_V1/)
  f.commit(a, real.messages)
  reset()
  // 后续步（step > 1）即使没有新消息，已加载章节的变化仍然送达。
  await f.load(a, ['5'])
  f.commit(a, a.inbox.nextStep)
  a.inbox.clear()
  await f.set(sample.replace('CODING_BODY_V1', 'CODING_BODY_V2'))
  const continuation = await f.pre(a, [], { step: 2 })
  assert.equal(continuation.messages.length, 1)
  assert.equal(meta(continuation.messages[0]).kind, 'topics')
  assert.match(textOf(continuation.messages), /CODING_BODY_V2/)
})

test('project rules read through the official fs instead of a bare file read', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-project-fs-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, '.git'))
  const projectFile = join(dir, 'AGENTS.md')
  await writeFile(projectFile, 'DISK_CONTENT')
  const reads = []
  const fs = fakeFs(async target => {
    reads.push(target)
    return new TextEncoder().encode('VIRTUAL_PROJECT_RULE')
  })
  const f = await fullFixture(t, sample, { fs })
  const text = textOf((await f.pre(f.agent(sessionAt(dir)))).messages)
  assert.match(text, /VIRTUAL_PROJECT_RULE/)
  assert.doesNotMatch(text, /DISK_CONTENT/)
  assert.deepEqual(reads, [projectFile])
})

test('a metadata-only fs can advertise project files but cannot inline their disk contents', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-project-metadata-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, '.git'))
  const projectFile = join(dir, 'AGENTS.md')
  await writeFile(projectFile, 'PROJECT_BODY_NOT_AUTHORIZED_BY_FS')
  const fs = fakeFs()
  delete fs.readBytes
  const f = await fullFixture(t, sample, { fs })
  const text = textOf((await f.pre(f.agent(sessionAt(dir)))).messages)
  assert.match(text, /CORE_V1/)
  assert.ok(text.includes(projectFile))
  assert.doesNotMatch(text, /PROJECT_BODY_NOT_AUTHORIZED_BY_FS/)
})

test('a denied project lookup keeps the global block and is retried after recovery', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-project-deny-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, '.git'))
  await writeFile(join(dir, 'AGENTS.md'), 'RECOVERED_PROJECT_RULE')
  const fs = fakeFs()
  const resolve = fs.resolve
  let denied = true
  fs.resolve = async (file, options) => {
    if (denied && file.endsWith('AGENTS.md')) throw Object.assign(new Error('sandbox denied'), { code: 'FS_SANDBOX_DENIED' })
    return resolve(file, options)
  }
  const f = await fullFixture(t, sample, { fs })
  const a = f.agent(sessionAt(dir))
  const first = await f.pre(a)
  assert.match(textOf(first.messages), /CORE_V1/)
  assert.doesNotMatch(textOf(first.messages), /RECOVERED_PROJECT_RULE/)
  assert.ok(f.warnings.some(warning => /project instruction discovery/.test(warning)))
  f.commit(a, first.messages)
  // 失败结果不被缓存：压缩后的重新注入会重新探测并内联项目规则。
  denied = false
  f.hooks.get('session/event')(a.session, a.session.append('compaction/end', {}))
  const recovered = await f.pre(a)
  assert.match(textOf(recovered.messages), /CORE_V1/)
  assert.match(textOf(recovered.messages), /RECOVERED_PROJECT_RULE/)
})

test('oversized or unreadable project files degrade to references without dropping the global block', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-project-size-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, '.git'))
  const big = join(dir, 'AGENTS.md')
  await writeFile(big, 'A'.repeat(400))
  await writeFile(join(dir, 'CLAUDE.md'), 'CLAUDE_RULE')
  const f = await fullFixture(t, sample, { fs: fakeFs() }, { inlineProjectRulesMaxBytes: 200 })
  const text = textOf((await f.pre(f.agent(sessionAt(dir)))).messages)
  assert.match(text, /CORE_V1/)
  assert.match(text, /CLAUDE_RULE/)
  assert.doesNotMatch(text, /A{400}/)
  assert.match(text, /其余项目规则文件/)
  assert.ok(text.includes(big))
})

test('oversize global rules are split into bounded messages without truncation', async t => {
  const chapter = (number, title, marker) => `## ${number}. ${title}\n\n- ${marker.repeat(40000)}\n`
  const content = chapter(0, '核心', 'A') + chapter(1, '红线', 'B') + chapter(2, '证据', 'C')
  const f = await fullFixture(t, content)
  const a = f.agent()
  const first = await f.pre(a)
  assert.equal(first.messages.length, 2)
  for (const message of first.messages) assert.ok(Buffer.byteLength(textOf([message])) <= 65536)
  assert.deepEqual(meta(first.messages[0]).entries.map(entry => entry.number), [0])
  assert.deepEqual(meta(first.messages[1]).entries.map(entry => entry.number), [1])
  assert.match(textOf(first.messages), /A{1000}/)
  assert.match(textOf(first.messages), /B{1000}/)
  f.commit(a, first.messages)
  const rest = await f.pre(a)
  assert.equal(rest.messages.length, 1)
  assert.deepEqual(meta(rest.messages[0]).entries.map(entry => entry.number), [2])
  assert.match(textOf(rest.messages), /C{1000}/)
  f.commit(a, rest.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
})

test('a single chapter beyond the message limit is reported once, never truncated', async t => {
  const f = await fullFixture(t, `## 0. 核心\n\n- CORE_V1\n\n## 1. 红线\n\n- ${'B'.repeat(70000)}\n`)
  const a = f.agent()
  const first = await f.pre(a)
  assert.equal(first.messages.length, 1)
  const text = textOf(first.messages)
  assert.match(text, /CORE_V1/)
  assert.match(text, /第 1 章正文 700\d+ 字节，超过单条消息上限/)
  assert.doesNotMatch(text, /B{1000}/)
  f.commit(a, first.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
  await f.set('## 0. 核心\n\n- CORE_V1\n\n## 1. 红线\n\n- RED_BODY_V1\n')
  const fixed = await f.pre(a)
  assert.equal(fixed.messages.length, 1)
  assert.match(textOf(fixed.messages), /RED_BODY_V1/)
  f.commit(a, fixed.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
})

test('rule_load refreshCore in full mode re-injects the whole file without selecting chapter 0', async t => {
  const f = await fullFixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  const result = await f.tools.get('rule_load').execute({ sections: ['5'], refreshCore: true }, { agent: a })
  assert.match(result.text, /re-injected/)
  assert.equal(a.inbox.nextStep.length, 1)
  const receipt = meta(a.inbox.nextStep[0])
  assert.equal(receipt.kind, 'core')
  assert.deepEqual(receipt.entries.map(entry => entry.number), [0, 1, 2, 3, 4, 5, 6, 7, 8])
  const text = textOf(a.inbox.nextStep)
  assert.match(text, /CORE_V1/)
  assert.match(text, /CODING_BODY_V1/)
  assert.match(text, /THIRD_PARTY_BODY_V1/)
  a.inbox.clear()
  // sections 为空也可刷新：full 模式的语义是整个文件。
  const empty = await f.tools.get('rule_load').execute({ sections: [], refreshCore: true }, { agent: a })
  assert.match(empty.text, /re-injected/)
  assert.equal(a.inbox.nextStep.length, 1)
})

test('full mode reports a removed chapter with a null receipt and loads it again when restored', async t => {
  const f = await fullFixture(t)
  const a = f.agent()
  f.commit(a, (await f.pre(a)).messages)
  await f.set(numberedSample.replace(/## 8\. 第三方[\s\S]*$/, ''))
  const removed = await f.pre(a)
  assert.equal(removed.messages.length, 1)
  assert.equal(meta(removed.messages[0]).kind, 'topics')
  assert.deepEqual(meta(removed.messages[0]).entries, [{ number: 8, digest: null }])
  assert.match(textOf(removed.messages), /第 8 章已从该规则文件移除/)
  f.commit(a, removed.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
  // 重新加回同编号章节算新内容，不是静默恢复旧版本。
  await f.set(numberedSample)
  const again = await f.pre(a)
  assert.deepEqual(meta(again.messages[0]).entries.map(entry => entry.number), [8])
  assert.match(textOf(again.messages), /THIRD_PARTY_BODY_V1/)
  f.commit(a, again.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
})
