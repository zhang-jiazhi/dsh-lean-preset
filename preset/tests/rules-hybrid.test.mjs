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
const remoteFixture = async (t, services, initialCwd = '/remote/project') => {
  const base = await fullFixture(t, numberedSample, services)
  return { ...base, createAgent: base.agent, agent: base.agent(sessionAt(initialCwd)) }
}
const sessionAt = cwd => {
  const id = `hybrid-cwd-${++nextSession}`
  return Session.create(id, [], { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: false, cwd })
}
const versionedRemoteFs = (rules, counters = {}, fail = () => false, versioned = true) => {
  const directories = new Set(['/workspace/repo', '/workspace/repo/.git', '/workspace/repo/a', '/workspace/repo/b'])
  const bump = key => { counters[key] = (counters[key] ?? 0) + 1 }
  return {
    resolve: async target => { bump('resolve'); return target },
    stat: async target => {
      bump('stat')
      if (fail(target)) throw Object.assign(new Error(`remote FS denied ${target}`), { code: 'FS_SANDBOX_DENIED' })
      if (directories.has(target)) return { type: 'directory', ...(versioned ? { version: `dir:${target}` } : {}) }
      if (Object.hasOwn(rules, target)) {
        const content = rules[target]
        return { type: 'file', size: Buffer.byteLength(content), ...(versioned ? { version: `rule:${content}` } : {}) }
      }
      return undefined
    },
    readBytes: async target => { bump('readBytes'); return Buffer.from(rules[target] ?? '') },
  }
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
    // 0.3.0-alpha.1 reserves `run_code` exclusively for PtcToolRegistry.
    available.delete('run_code')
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
    // 非 Team 会话下 send_message 仍受 team gate 过滤；0.3.0-alpha.1 保留名 run_code 仅由 PtcToolRegistry 注册。
    const expectedFirstTools = names.filter(name => name !== 'send_message' && name !== 'run_code').sort()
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

test('project receipts are isolated across execution hosts sharing a path and version', async t => {
  let host = 'left'
  const services = {
    workingDirectory: { host: () => ({ id: host, cwd: '/project' }) },
    execHosts: { handle: id => id },
    loader: { import: async () => ({ ExecHostFiles: class {
      files(id) {
        return {
          resolve: async file => file,
          stat: async file => file === '/project/AGENTS.md' ? { type: 'file', size: 16, version: '1' } : undefined,
          readBytes: async () => Buffer.from(`HOST_RULE_${id}`),
        }
      }
    } }) },
  }
  const f = await fullFixture(t, sample, services)
  const agent = f.agent()
  for (host of ['left', 'right', 'left']) {
    const { messages } = await f.pre(agent)
    assert.ok(textOf(messages).includes(`HOST_RULE_${host}`), host)
    f.commit(agent, messages)
    assert.deepEqual((await f.pre(agent)).messages, [])
  }
})

test('remote project filesystem failures do not block global rule delivery', async t => {
  const services = {
    workingDirectory: {
      get: () => '/remote/project',
      host: () => ({ id: 'unavailable-remote', cwd: '/remote/project' }),
    },
    execHosts: { handle() { throw new Error('remote host unavailable') } },
    loader: { import: async () => ({ ExecHostFiles: class { files() { return {} } } }) },
  }
  const f = await remoteFixture(t, services)
  const a = f.agent
  const result = await f.pre(a)
  assert.match(textOf(result.messages), /CORE_V1/)
  assert.doesNotMatch(textOf(result.messages), /全局规则读取异常/)
  assert.doesNotMatch(textOf(result.messages), /项目级规则文件/)
  assert.equal(f.warnings.filter(warning => /project instruction discovery/.test(warning)).length, 1)
  f.commit(a, result.messages)
  assert.deepEqual((await f.pre(a, [])).messages, [])
  assert.equal(f.warnings.filter(warning => /project instruction discovery/.test(warning)).length, 1)
})

test('an unreadable execution-host projection never falls through to local project files', async t => {
  let localLookups = 0
  const services = {
    workingDirectory: {
      get: () => '/remote/project',
      host() { throw new Error('host projection unavailable') },
    },
    fs: {
      resolve: async target => { localLookups += 1; return target },
      stat: async target => {
        if (target === '/remote/project' || target === '/remote/project/.git') return { type: 'directory' }
        if (target === '/remote/project/AGENTS.md') return { type: 'file', size: 23 }
        return undefined
      },
      readBytes: async () => Buffer.from('LOCAL_RULE_MUST_NOT_LEAK'),
    },
  }
  const f = await remoteFixture(t, services)
  const result = await f.pre(f.agent)
  assert.match(textOf(result.messages), /CORE_V1/)
  assert.doesNotMatch(textOf(result.messages), /LOCAL_RULE_MUST_NOT_LEAK/)
  assert.equal(localLookups, 0)
  assert.equal(f.warnings.length, 1)
})

test('a remote filesystem loader without ExecHostFiles retries and recovers', async t => {
  let imports = 0
  const remoteFs = {
    resolve: async target => target,
    stat: async target => {
      if (target === '/remote/project' || target === '/remote/project/.git') return { type: 'directory', version: 'dir-v1' }
      if (target === '/remote/project/AGENTS.md') return { type: 'file', size: 18, version: 'rule-v1' }
      return undefined
    },
    readBytes: async () => Buffer.from('REMOTE_RULE_RECOVERED'),
  }
  const services = {
    workingDirectory: {
      get: () => '/remote/project',
      host: () => ({ id: 'recovering-remote', cwd: '/remote/project' }),
    },
    execHosts: { handle: id => id },
    loader: {
      import: async () => {
        imports += 1
        return imports === 1 ? {} : { ExecHostFiles: class { files() { return remoteFs } } }
      },
    },
  }
  const f = await remoteFixture(t, services)
  const first = await f.pre(f.agent)
  assert.match(textOf(first.messages), /CORE_V1/)
  assert.doesNotMatch(textOf(first.messages), /REMOTE_RULE_RECOVERED/)
  f.commit(f.agent, first.messages)
  assert.equal(f.warnings.length, 1)

  const recovered = await f.pre(f.agent)
  assert.match(textOf(recovered.messages), /REMOTE_RULE_RECOVERED/)
  assert.equal(imports, 2, 'missing constructor export must not stay cached')
  f.commit(f.agent, recovered.messages)
  assert.deepEqual((await f.pre(f.agent, [])).messages, [])
})

test('remote project lookup cancellation still aborts the pre-step', async t => {
  const controller = new AbortController()
  const services = {
    workingDirectory: {
      get: () => '/remote/project',
      host: () => ({ id: 'cancelled-remote', cwd: '/remote/project' }),
    },
    execHosts: {
      handle() {
        controller.abort()
        throw new Error('remote lookup cancelled')
      },
    },
    loader: { import: async () => ({ ExecHostFiles: class { files() { return {} } } }) },
  }
  const f = await remoteFixture(t, services)
  const a = f.agent
  await assert.rejects(f.pre(a, [], { signal: controller.signal }), /remote lookup cancelled/)
  assert.deepEqual(f.warnings, [])
})

test('cancelling a pending remote filesystem import stops the pre-step', async t => {
  const controller = new AbortController()
  let markImportStarted
  let resolveImport
  const importStarted = new Promise(resolve => { markImportStarted = resolve })
  const services = {
    workingDirectory: { get: () => '/workspace/repo/a', host: () => ({ id: 'cancel-import', cwd: '/workspace/repo/a' }) },
    execHosts: { handle: id => id },
    loader: {
      import: () => new Promise(resolve => {
        resolveImport = resolve
        markImportStarted()
      }),
    },
  }
  const f = await remoteFixture(t, services, '/workspace/repo/a')
  const promise = f.pre(f.agent, undefined, { signal: controller.signal })
  await importStarted
  controller.abort(new Error('remote import aborted'))
  await assert.rejects(promise, /remote import aborted/)
  assert.deepEqual(f.warnings, [])
  resolveImport({ ExecHostFiles: class { files() { throw new Error('must not run after cancellation') } } })
})

test('an unreadable local-or-remote host projection retires prior local rules', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-host-projection-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, '.git'))
  await writeFile(join(dir, 'AGENTS.md'), 'LOCAL_RULE_BEFORE_HOST_FAILURE')
  let hostReadable = true
  const services = {
    workingDirectory: {
      get: () => dir,
      host() {
        if (!hostReadable) throw new Error('host projection unavailable')
        return undefined
      },
    },
    fs: fakeFs(),
  }
  const f = await remoteFixture(t, services, dir)
  const first = await f.pre(f.agent)
  assert.match(textOf(first.messages), /LOCAL_RULE_BEFORE_HOST_FAILURE/)
  f.commit(f.agent, first.messages)

  hostReadable = false
  const uncertain = await f.pre(f.agent)
  assert.doesNotMatch(textOf(uncertain.messages), /LOCAL_RULE_BEFORE_HOST_FAILURE/)
  assert.match(textOf(uncertain.messages), /已移除或不在当前作用域，先前约束不再适用/)
  assert.equal(f.warnings.length, 1)
})

test('a remote host without cwd never probes the local filesystem', async t => {
  let localLookups = 0
  const services = {
    workingDirectory: { get: () => '/workspace/repo/a', host: () => ({ id: 'missing-cwd' }) },
    fs: {
      resolve: async target => { localLookups += 1; return target },
      stat: async () => undefined,
      readBytes: async () => Buffer.from('LOCAL_FILE_SYSTEM_MUST_NOT_BE_USED'),
    },
    execHosts: { handle: id => id },
    loader: { import: async () => ({ ExecHostFiles: class { files() { throw new Error('remote fs must not be constructed') } } }) },
  }
  const f = await remoteFixture(t, services, '/workspace/repo/a')
  const result = await f.pre(f.agent)
  assert.match(textOf(result.messages), /CORE_V1/)
  assert.doesNotMatch(textOf(result.messages), /LOCAL_FILE_SYSTEM_MUST_NOT_BE_USED/)
  assert.equal(localLookups, 0)
  assert.equal(f.warnings.length, 1)
})

test('cwd changes and global rule edits deliver both project and global updates', async t => {
  let cwd = '/workspace/repo/a'
  const counters = {}
  const remoteFs = versionedRemoteFs({
    '/workspace/repo/a/AGENTS.md': 'PROJECT_RULE_A',
    '/workspace/repo/b/AGENTS.md': 'PROJECT_RULE_B',
  }, counters)
  const services = {
    workingDirectory: { get: () => cwd, host: () => ({ id: 'same-remote', cwd }) },
    execHosts: { handle: id => id },
    loader: { import: async () => ({ ExecHostFiles: class { files() { return remoteFs } } }) },
  }
  const f = await remoteFixture(t, services, cwd)
  const first = await f.pre(f.agent)
  assert.match(textOf(first.messages), /PROJECT_RULE_A/)
  f.commit(f.agent, first.messages)

  cwd = '/workspace/repo/b'
  await f.set(numberedSample.replace('CORE_V1', 'CORE_V2'))
  const changed = await f.pre(f.agent)
  const text = textOf(changed.messages)
  assert.match(text, /CORE_V2/)
  assert.match(text, /PROJECT_RULE_B/)
  assert.match(text, /\/workspace\/repo\/a\/AGENTS\.md 已移除或不在当前作用域，先前约束不再适用/)
  f.commit(f.agent, changed.messages)
  assert.deepEqual((await f.pre(f.agent, [])).messages, [])
})

test('a failed scan after cwd switch retires old rules and retries the new cwd', async t => {
  let cwd = '/workspace/repo/a'
  let denyB = false
  const remoteFs = versionedRemoteFs({
    '/workspace/repo/a/AGENTS.md': 'PROJECT_RULE_A',
    '/workspace/repo/b/AGENTS.md': 'PROJECT_RULE_B',
  }, {}, target => denyB && target === '/workspace/repo/b/AGENTS.md')
  const services = {
    workingDirectory: { get: () => cwd, host: () => ({ id: 'same-remote', cwd }) },
    execHosts: { handle: id => id },
    loader: { import: async () => ({ ExecHostFiles: class { files() { return remoteFs } } }) },
  }
  const f = await remoteFixture(t, services, cwd)
  const first = await f.pre(f.agent)
  assert.match(textOf(first.messages), /PROJECT_RULE_A/)
  f.commit(f.agent, first.messages)

  cwd = '/workspace/repo/b'
  denyB = true
  const failed = await f.pre(f.agent)
  assert.match(textOf(failed.messages), /\/workspace\/repo\/a\/AGENTS\.md 已移除或不在当前作用域，先前约束不再适用/)
  assert.doesNotMatch(textOf(failed.messages), /PROJECT_RULE_B/)
  f.commit(f.agent, failed.messages)

  denyB = false
  const recovered = await f.pre(f.agent)
  assert.match(textOf(recovered.messages), /PROJECT_RULE_B/)
  assert.doesNotMatch(textOf(recovered.messages), /PROJECT_RULE_A/)
})

test('restored and forked sessions refresh project rules against their live cwd', async t => {
  let cwd = '/workspace/repo/a'
  const remoteFs = versionedRemoteFs({
    '/workspace/repo/a/AGENTS.md': 'PROJECT_RULE_A',
    '/workspace/repo/b/AGENTS.md': 'PROJECT_RULE_B',
  })
  const services = {
    workingDirectory: { get: () => cwd, host: () => ({ id: 'same-remote', cwd }) },
    execHosts: { handle: id => id },
    loader: { import: async () => ({ ExecHostFiles: class { files() { return remoteFs } } }) },
  }
  const f = await remoteFixture(t, services, cwd)
  const first = await f.pre(f.agent)
  assert.match(textOf(first.messages), /PROJECT_RULE_A/)
  f.commit(f.agent, first.messages)
  const events = structuredClone(f.agent.session.snapshotEvents())
  const header = structuredClone(f.agent.session.header)
  cwd = '/workspace/repo/b'

  const restored = Session.fromRestore('remote-restored', events, { ...header, id: 'remote-restored' }, 0, 'live')
  const forked = Session.create('remote-forked', events, {
    ...header, id: 'remote-forked', isSeeded: true, origin: 'subagent', parentSession: f.agent.session.id,
    delegationDepth: 1,
  }, events.length)
  for (const session of [restored, forked]) {
    const agent = f.createAgent(session)
    const refreshed = await f.pre(agent)
    const text = textOf(refreshed.messages)
    assert.match(text, /PROJECT_RULE_B/)
    assert.match(text, /\/workspace\/repo\/a\/AGENTS\.md 已移除或不在当前作用域，先前约束不再适用/)
    f.commit(agent, refreshed.messages)
  }
})

test('local hybrid recovery resends the core even with a committed project receipt', async t => {
  const cwd = '/workspace/repo/a'
  const fs = versionedRemoteFs({ [`${cwd}/AGENTS.md`]: 'LOCAL_PROJECT' })
  const f = await fixture(t, sample, { fs }, { inlineProjectRulesMaxBytes: 8192 })
  const a = f.agent(sessionAt(cwd))
  const first = await f.pre(a)
  assert.match(textOf(first.messages), /LOCAL_PROJECT/)
  f.commit(a, first.messages)
  await f.load(a, ['5'])
  f.commit(a, a.inbox.nextStep.splice(0))
  await f.set('## 1. Missing core\n\n- invalid')
  const failed = await f.pre(a)
  assert.equal(meta(failed.messages[0]).kind, 'error')
  f.commit(a, failed.messages)
  await f.set(sample.replace('CORE_V1', 'CORE_V2'))
  const recovered = await f.pre(a)
  assert.match(textOf(recovered.messages), /CORE_V2/)
  assert.doesNotMatch(textOf(recovered.messages), /LOCAL_PROJECT/)
  f.commit(a, recovered.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
})

test('local cwd change takes effect within two messages even during a large global update', async t => {
  let cwd = '/workspace/repo/a'
  const fs = versionedRemoteFs({
    '/workspace/repo/a/AGENTS.md': 'LOCAL_A',
    '/workspace/repo/b/AGENTS.md': 'LOCAL_B',
  })
  const f = await fullFixture(t, numberedSample, { fs, workingDirectory: { get: () => cwd } })
  const a = f.agent(sessionAt(cwd))
  f.commit(a, (await f.pre(a)).messages)
  cwd = '/workspace/repo/b'
  f.hooks.get('session/event')(a.session, a.session.append('workspace-root/change', { cwd }))
  await f.set(numberedSample.replace('CORE_V1', 'X'.repeat(60000)).replace('GIT_BODY_V1', 'Y'.repeat(65400)))
  const changed = await f.pre(a)
  assert.ok(changed.messages.length <= 2)
  for (const m of changed.messages) assert.ok(Buffer.byteLength(textOf([m])) <= 65536)
  assert.ok(textOf(changed.messages).includes('LOCAL_B'))
  assert.ok(textOf(changed.messages).includes('/a/AGENTS.md 已移除'))
  f.commit(a, changed.messages)
  const rest = await f.pre(a)
  assert.deepEqual([...changed.messages, ...rest.messages].flatMap(m => meta(m).entries.map(e => e.number)), [0, 1])
  assert.doesNotMatch(textOf(rest.messages), /LOCAL_B/)
  f.commit(a, rest.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
})

test('local to remote and back keeps matching versions separate across compaction and restore', async t => {
  const cwd = '/workspace/repo/a'
  let host
  const rules = { [`${cwd}/AGENTS.md`]: 'same-version' }
  const local = versionedRemoteFs(rules), remote = versionedRemoteFs(rules)
  local.readBytes = async () => Buffer.from('LOCAL_ONLY')
  remote.readBytes = async () => Buffer.from('REMOTE_ONLY')
  const f = await fullFixture(t, sample, {
    fs: local, workingDirectory: { get: () => cwd, host: () => host },
    execHosts: { handle: id => id },
    loader: { import: async () => ({ ExecHostFiles: class { files() { return remote } } }) },
  })
  const a = f.agent(sessionAt(cwd))
  const fire = (type, data) => f.hooks.get('session/event')(a.session, a.session.append(type, data))
  const deliver = async (marker, core) => {
    const { messages } = await f.pre(a)
    const text = textOf(messages)
    assert.equal(text.split(marker).length, 2)
    assert.equal(text.includes('CORE_V1'), core)
    assert.ok(!text.includes(marker === 'LOCAL_ONLY' ? 'REMOTE_ONLY' : 'LOCAL_ONLY'))
    f.commit(a, messages)
    for (const session of [a.session, restore(a.session), fork(a.session)]) {
      assert.deepEqual((await f.pre(f.agent(session))).messages, [])
    }
  }
  await deliver('LOCAL_ONLY', true)
  host = { id: 'test-host', cwd }
  fire('workspace-root/change', { cwd, host })
  await deliver('REMOTE_ONLY', false)
  fire('compaction/end', { error: 'aborted' })
  assert.deepEqual((await f.pre(a)).messages, [])
  fire('compaction/end', {})
  await deliver('REMOTE_ONLY', true)
  host = undefined
  fire('workspace-root/change', { cwd })
  await deliver('LOCAL_ONLY', false)
})

for (const stage of ['import', 'constructor', 'files', 'resolve', 'stat', 'readBytes']) {
  test(`remote ${stage} failure warns once, retries and delivers without local fallback`, async t => {
    const cwd = '/workspace/repo/a'
    let offline = true, localProbes = 0
    const fail = point => { if (offline && stage === point) throw new Error(`unavailable ${point}`) }
    const fs = versionedRemoteFs({ [`${cwd}/AGENTS.md`]: 'RECOVERED_BODY' })
    for (const op of ['resolve', 'stat', 'readBytes']) {
      const original = fs[op]
      fs[op] = async (path, ...args) => {
        if (path.endsWith('.md')) fail(op)
        return original(path, ...args)
      }
    }
    class ExecHostFiles {
      constructor() { fail('constructor') }
      files() { fail('files'); return fs }
    }
    const f = await remoteFixture(t, {
      fs: { resolve: async path => { localProbes++; return path }, stat: async () => undefined },
      workingDirectory: { host: () => ({ id: 'host', cwd }) },
      execHosts: { handle: id => id },
      loader: { import: async () => { fail('import'); return { ExecHostFiles } } },
    }, cwd)
    const first = await f.pre(f.agent)
    assert.match(textOf(first.messages), /CORE_V1/)
    assert.doesNotMatch(textOf(first.messages), /RECOVERED_BODY|全局规则读取异常/)
    f.commit(f.agent, first.messages)
    assert.deepEqual((await f.pre(f.agent)).messages, [])
    assert.equal(f.warnings.length, 1)
    offline = false
    const recovered = await f.pre(f.agent)
    assert.match(textOf(recovered.messages), /RECOVERED_BODY/)
    assert.doesNotMatch(textOf(recovered.messages), /CORE_V1/)
    f.commit(f.agent, recovered.messages)
    assert.deepEqual((await f.pre(f.agent)).messages, [])
    assert.equal(localProbes, 0)
  })
}

test('remote filesystem cache bounds stable versioned metadata work', async t => {
  const steps = 12
  const versionedCounts = {}
  const versionedFs = versionedRemoteFs({ '/workspace/repo/a/AGENTS.md': 'PROJECT_RULE_A' }, versionedCounts)
  const createServices = remoteFs => ({
    workingDirectory: { get: () => '/workspace/repo/a', host: () => ({ id: 'same-remote', cwd: '/workspace/repo/a' }) },
    execHosts: { handle: id => id },
    // 宿主每次调用 files(handle) 都创建新的操作对象。
    loader: { import: async () => ({ ExecHostFiles: class { files() { return { ...remoteFs } } } }) },
  })
  const versioned = await remoteFixture(t, createServices(versionedFs), '/workspace/repo/a')
  const versionedInitial = await versioned.pre(versioned.agent)
  versioned.commit(versioned.agent, versionedInitial.messages)
  for (const key of Object.keys(versionedCounts)) delete versionedCounts[key]
  for (let step = 0; step < steps; step += 1) assert.deepEqual((await versioned.pre(versioned.agent, [])).messages, [])
  const versionedWork = { ...versionedCounts }

  const unversionedCounts = {}
  const unversionedFs = versionedRemoteFs({ '/workspace/repo/a/AGENTS.md': 'PROJECT_RULE_A' }, unversionedCounts, () => false, false)
  const unversioned = await remoteFixture(t, createServices(unversionedFs), '/workspace/repo/a')
  const unversionedInitial = await unversioned.pre(unversioned.agent)
  unversioned.commit(unversioned.agent, unversionedInitial.messages)
  for (const key of Object.keys(unversionedCounts)) delete unversionedCounts[key]
  for (let step = 0; step < steps; step += 1) assert.deepEqual((await unversioned.pre(unversioned.agent, [])).messages, [])
  t.diagnostic(JSON.stringify({ steps, versionedWork, unversionedWork: unversionedCounts }))
  assert.equal(versionedWork.resolve, steps * 3)
  assert.equal(versionedWork.stat, steps * 3)
  assert.equal(versionedWork.readBytes ?? 0, 0)
  assert.ok(unversionedCounts.stat > versionedWork.stat * 3)
  assert.equal(unversionedCounts.readBytes, steps)
})

for (const versioned of [true, false]) {
  test(`fresh filesystem views detect same-size edits, additions and removals (versioned=${versioned})`, async t => {
    const cwd = '/workspace/repo/a'
    const file = `${cwd}/AGENTS.md`, extra = `${cwd}/CLAUDE.local.md`
    const rules = { [file]: 'BODY_1' }
    let directoryVersion = 1
    class ExecHostFiles {
      files() {
        const fs = versionedRemoteFs({ ...rules }, {}, undefined, versioned)
        const stat = fs.stat
        fs.stat = async path => {
          const info = await stat(path)
          if (versioned && path === cwd) info.version = String(directoryVersion)
          return info
        }
        return fs
      }
    }
    const f = await remoteFixture(t, {
      workingDirectory: { host: () => ({ id: 'mutable', cwd }) },
      execHosts: { handle: id => id }, loader: { import: async () => ({ ExecHostFiles }) },
    }, cwd)
    const check = async (expected, absent) => {
      const { messages } = await f.pre(f.agent)
      assert.match(textOf(messages), expected)
      assert.doesNotMatch(textOf(messages), absent)
      f.commit(f.agent, messages)
      assert.deepEqual((await f.pre(f.agent)).messages, [])
    }
    await check(/BODY_1/, /BODY_2/)
    rules[file] = 'BODY_2'
    await check(/BODY_2/, /BODY_1|CORE_V1/)
    rules[extra] = 'EXTRA_RULE'
    directoryVersion++
    await check(/EXTRA_RULE/, /BODY_2|CORE_V1/)
    delete rules[extra]
    directoryVersion++
    await check(/CLAUDE\.local\.md 已移除/, /EXTRA_RULE|BODY_2|CORE_V1/)
  })
}

test('cancelling an in-flight remote project read aborts without a receipt', async t => {
  const controller = new AbortController()
  let readStarted
  const started = new Promise(resolve => { readStarted = resolve })
  const remoteFs = {
    resolve: async target => target,
    stat: async target => {
      if (['/workspace/repo', '/workspace/repo/.git', '/workspace/repo/a'].includes(target)) return { type: 'directory', version: `dir:${target}` }
      if (target === '/workspace/repo/a/AGENTS.md') return { type: 'file', size: 20, version: 'rule:a' }
      return undefined
    },
    readBytes: (target, signal) => new Promise((resolve, reject) => {
      readStarted()
      signal.addEventListener('abort', () => reject(signal.reason ?? new Error('cancelled')), { once: true })
    }),
  }
  const services = {
    workingDirectory: { get: () => '/workspace/repo/a', host: () => ({ id: 'cancel-read', cwd: '/workspace/repo/a' }) },
    execHosts: { handle: id => id },
    loader: { import: async () => ({ ExecHostFiles: class { files() { return remoteFs } } }) },
  }
  const f = await remoteFixture(t, services, '/workspace/repo/a')
  const promise = f.pre(f.agent, undefined, { signal: controller.signal })
  await started
  controller.abort(new Error('remote read aborted'))
  await assert.rejects(promise, /remote read aborted/)
  assert.deepEqual(f.warnings, [])
  assert.equal(f.agent.session.snapshotEvents().filter(event => event.type === 'user/message').length, 0)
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
  assert.match(textOf((await f.pre(a)).messages), /超过单条消息上限/, 'uncommitted notices can be retried')
  f.commit(a, first.messages)
  assert.deepEqual((await f.pre(a)).messages, [])
  f.hooks.get('session/event')(a.session, a.session.append('compaction/end', { error: 'failed' }))
  assert.deepEqual((await f.pre(a)).messages, [])
  f.hooks.get('session/event')(a.session, a.session.append('compaction/end', {}))
  const refreshed = await f.pre(a)
  assert.match(textOf(refreshed.messages), /超过单条消息上限/)
  f.commit(a, refreshed.messages)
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
