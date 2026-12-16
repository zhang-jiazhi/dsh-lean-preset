import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { apply as applyMultiEdit, applyAtomicEdits } from '../multi-edit-entry-20261214-fix4.mjs'
import { apply as applyTodoAnchor } from '../todo-anchor-entry-20261216-opt13.mjs'
import { apply as applyBootstrap } from '../tool-bootstrap-entry-20261216-opt13.mjs'
import { apply as applyNormalizer, truncateBashOutput, truncateToolOutput } from '../tool-call-normalizer-entry-20261216-opt13.mjs'
import { loadEntryYaml } from './entry-schema.mjs'

const makeSession = (id, events = []) => ({
  id,
  header: { agentPreset: 'lean', delegationDepth: 0 },
  ownEvents: () => events,
  snapshotEvents: () => events,
})

test('exec-opt: startPromoted exposes resident catalog, keptSections and executionDiscipline from step 1 with zero S1->S2 drift', async () => {
  const hooks = new Map()
  const ctx = {
    on(event, fn) { hooks.set(event, fn) },
    logger: { info() {}, warn() {} },
  }
  const discipline = 'Execution discipline:\n- Locate before reading.'
  applyBootstrap(ctx, {
    bootstrapTools: ['bash', 'tool_gateway'],
    residentTools: ['bash', 'read', 'edit', 'multi_edit', 'apply_patch', 'tool_gateway'],
    compactionTools: ['bash', 'read', 'edit', 'multi_edit', 'apply_patch', 'tool_gateway'],
    keptSections: ['tool:apply_patch'],
    startPromoted: true,
    alwaysSuppressContextSources: true,
    suppressedContextSources: ['agent-instructions', 'skill-catalog'],
    executionDiscipline: discipline,
  })
  const assemble = hooks.get('system-prompt/assemble')
  const session = makeSession('exec-opt-promoted')
  const agent = { session }
  const assembled = {
    tools: [
      { name: 'bash' }, { name: 'read' }, { name: 'edit' }, { name: 'multi_edit' },
      { name: 'apply_patch' }, { name: 'tool_gateway' }, { name: 'hidden_mcp_tool' },
    ],
    sections: [
      { name: 'tool:apply_patch', order: 1350, text: 'Prefer apply_patch for multi-file edits.' },
      { name: 'other:noise', order: 2000, text: 'drop me' },
    ],
    contexts: [],
  }
  const s1 = await assemble(assembled, { agent }, async () => assembled)
  assert.deepEqual(s1.tools.map(t => t.name), ['bash', 'read', 'edit', 'multi_edit', 'apply_patch', 'tool_gateway'])
  assert.deepEqual(s1.sections.map(s => s.name), ['deployment:persona-prefix', 'lean:execution-discipline', 'tool:apply_patch'])
  assert.equal(s1.sections.find(s => s.name === 'lean:execution-discipline').text, discipline)

  const s2Session = makeSession('exec-opt-promoted', [{ seq: 1, type: 'tool/call' }])
  const s2 = await assemble(assembled, { agent: { session: s2Session } }, async () => assembled)
  assert.deepEqual(s2.tools.map(t => t.name), s1.tools.map(t => t.name))
  assert.deepEqual(s2.sections, s1.sections)
})

test('exec-opt: alwaysSuppressContextSources blocks host agent-instructions and skill-catalog even after promotion', async () => {
  const hooks = new Map()
  const ctx = {
    on(event, fn) { hooks.set(event, fn) },
    logger: { info() {}, warn() {} },
  }
  applyBootstrap(ctx, {
    bootstrapTools: ['bash', 'tool_gateway'],
    residentTools: ['bash', 'tool_gateway'],
    startPromoted: true,
    alwaysSuppressContextSources: true,
    suppressedContextSources: ['agent-instructions', 'skill-catalog'],
  })
  const preStep = hooks.get('agent/pre-step')
  const session = makeSession('exec-opt-suppress', [{ seq: 1, type: 'tool/call' }])
  const incoming = [
    { role: 'user', content: [{ type: 'text', text: 'lean rules' }], source: { kind: 'plugin:lean-rules' } },
    { role: 'user', content: [{ type: 'text', text: 'host dup rules' }], source: { kind: 'agent-instructions', baseline: true } },
    { role: 'user', content: [{ type: 'text', text: 'host dup skills' }], source: { kind: 'skill-catalog' } },
    { role: 'user', content: [{ type: 'text', text: 'explicit /skill' }], source: { kind: 'plugin:lean-skills' } },
  ]
  const res = await preStep({ agent: { session }, messages: [], step: 2 }, async () => ({ kind: 'continue', messages: incoming }))
  assert.deepEqual(res.messages.map(m => m.source.kind), ['plugin:lean-rules', 'plugin:lean-skills'])
})

test('exec-opt: truncateBashOutput keeps valid UTF-8 head+tail, saves full file (0600), and is idempotent', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-trunc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const small = truncateBashOutput('ok\n', 4096, { tempDir: dir })
  assert.equal(small.truncated, false)
  assert.equal(small.text, 'ok\n')

  const headMark = '头部开始-START\n'
  const tailMark = '\n尾部汇总-END: 18 pass 0 fail'
  const body = '中文测试行-0123456789\n'.repeat(600)
  const full = `${headMark}${body}${tailMark}`
  const out = truncateBashOutput(full, 2048, { tempDir: dir })
  assert.equal(out.truncated, true)
  assert.ok(out.savedPath && out.savedPath.startsWith(dir))
  assert.ok(Buffer.byteLength(out.text, 'utf8') <= 2048 + 16)
  assert.ok(out.text.startsWith(headMark))
  assert.ok(out.text.endsWith(tailMark))
  assert.ok(!out.text.includes('\uFFFD'), 'must not split multi-byte UTF-8 characters')
  assert.match(out.text, /\[lean output truncated:/)
  const disk = await readFile(out.savedPath, 'utf8')
  assert.equal(disk, full)
  const st = await stat(out.savedPath)
  assert.equal(st.mode & 0o777, 0o600)
  const again = truncateToolOutput(out.text, 2048, { tempDir: dir })
  assert.equal(again.truncated, false)
  assert.equal(again.text, out.text)
  const log = `${out.text}\n${full}`
  const recapped = truncateToolOutput(log, 2048, { tempDir: dir })
  assert.ok(Buffer.byteLength(recapped.text) <= 2048)
  assert.equal(await readFile(recapped.savedPath, 'utf8'), log)
})

test('exec-opt: normalizer truncates oversized bash, web_fetch, MCP and tool_gateway outputs while preserving images and background notices', async () => {
  const hooks = new Map()
  const ctx = { on(event, fn) { hooks.set(event, fn) } }
  applyNormalizer(ctx, { maxBashInlineBytes: 1024, maxWebFetchInlineBytes: 1024, maxMcpInlineBytes: 1024 })
  const post = hooks.get('tools/post-execute')
  const execHook = hooks.get('tools/execute')
  const huge = `${'A'.repeat(2000)}\nFINAL_MARKER`

  // bash success
  const okRes = await post(
    { name: 'bash', arguments: { command: 'cat big.log' } },
    { isError: false, content: [{ type: 'text', text: huge }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: huge }] }),
  )
  assert.match(okRes.content[0].text, /\[lean output truncated:/)
  assert.ok(okRes.content[0].text.endsWith('FINAL_MARKER'))

  // web_fetch success
  const webRes = await post(
    { name: 'web_fetch', arguments: { url: 'https://example.com' } },
    { isError: false, content: [{ type: 'text', text: huge }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: huge }] }),
  )
  assert.match(webRes.content[0].text, /\[lean output truncated:/)
  assert.ok(webRes.content[0].text.endsWith('FINAL_MARKER'))

  // MCP / tool_gateway with image block preserved
  const imgBlock = { type: 'image', mimeType: 'image/png', data: 'abc' }
  const mcpRes = await post(
    { name: 'mcp__playwright-persist__browser_snapshot', arguments: {} },
    { isError: false, content: [{ type: 'text', text: huge }, imgBlock] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: huge }, imgBlock] }),
  )
  assert.match(mcpRes.content[0].text, /\[lean output truncated:/)
  assert.deepEqual(mcpRes.content[1], imgBlock)

  // Program-owned MCP data must stay complete even when the model-facing
  // inline budget is small.
  const nestedMcp = await post(
    { name: 'mcp__playwright-persist__browser_snapshot', parent: { token: Symbol() }, arguments: {} },
    { isError: false, content: [{ type: 'text', text: huge }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: huge }] }),
  )
  assert.equal(nestedMcp.content[0].text, huge)

  const gwRes = await post(
    { name: 'tool_gateway', arguments: { action: 'call', name: 'mcp__rea__decompile' } },
    { isError: false, content: [{ type: 'text', text: huge }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: huge }] }),
  )
  assert.match(gwRes.content[0].text, /\[lean output truncated:/)

  // background launch notice untouched
  const bgText = 'started background job job-123'
  const bgRes = await post(
    { name: 'bash', arguments: { command: 'npm test', run_in_background: true } },
    { isError: false, value: { kind: 'background' }, content: [{ type: 'text', text: bgText }] },
    async () => ({ kind: 'accept', content: [{ type: 'text', text: bgText }] }),
  )
  assert.equal(bgRes.content[0].text, bgText)
  assert.ok(bgRes.content.some(b => b.text.includes('Do not poll job_output')))

  // error path via tools/execute
  const errRes = await execHook(
    { name: 'bash', arguments: { command: 'npm test' } },
    async () => ({ isError: true, content: [{ type: 'text', text: huge }] }),
  )
  assert.equal(errRes.isError, true)
  assert.match(errRes.content[0].text, /\[lean output truncated:/)
  assert.ok(errRes.content[0].text.endsWith('FINAL_MARKER'))

  const nestedErr = await execHook(
    { name: 'mcp__playwright-persist__browser_snapshot', parent: { token: Symbol() }, arguments: {} },
    async () => ({ isError: true, content: [{ type: 'text', text: huge }] }),
  )
  assert.equal(nestedErr.content[0].text, huge)
})

test('exec-opt2: applyAtomicEdits applies separated edits in one pass and rejects missing/ambiguous/overlapping atomically', () => {
  const src = 'alpha = 1\nbeta = 2\ngamma = 3\nbeta_dup = beta\n'
  const out = applyAtomicEdits(src, [
    { old_string: 'gamma = 3', new_string: 'gamma = 30' },
    { old_string: 'alpha = 1', new_string: 'alpha = 10\nalpha2 = 11' },
  ])
  assert.equal(out.content, 'alpha = 10\nalpha2 = 11\nbeta = 2\ngamma = 30\nbeta_dup = beta\n')
  assert.equal(out.editsApplied, 2)
  assert.equal(out.replacements, 2)
  assert.equal(out.addedLines, 1)

  // replace_all works
  const repAll = applyAtomicEdits('a foo b foo c', [{ old_string: 'foo', new_string: 'bar', replace_all: true }])
  assert.equal(repAll.content, 'a bar b bar c')
  assert.equal(repAll.replacements, 2)

  // Reports ALL failing edits together (missing + ambiguous)
  assert.throws(
    () => applyAtomicEdits('x foo y foo z', [
      { old_string: 'missing', new_string: 'ok' },
      { old_string: 'foo', new_string: 'bar' },
    ]),
    /edits\[0\]: old_string not found[\s\S]*edits\[1\]: old_string matched multiple times/,
  )

  // Rejects overlapping edits against original snapshot
  assert.throws(
    () => applyAtomicEdits('abcdefg', [
      { old_string: 'abcd', new_string: 'XXXX' },
      { old_string: 'cdef', new_string: 'YYYY' },
    ]),
    /overlap in the original file/,
  )

  assert.equal(
    applyAtomicEdits('X\r\nY\r\n', [{ old_string: 'X', new_string: 'A\nB' }]).content,
    'A\r\nB\r\nY\r\n',
  )
})

test('exec-opt2: multi_edit registers cleanly, routes through ctx.fs + sandboxPolicy, and writes atomically', async () => {
  let registered
  let disk = 'line1\nline2\nline3\n'
  let writeCalls = 0
  let capturedPolicy
  const fakeFs = {
    async resolve(p) { return { path: p, displayPath: p } },
    async readText() { return disk },
    async writeText(_target, next, _intent, _signal, policy) {
      writeCalls += 1
      capturedPolicy = policy
      disk = next
    },
  }
  const fakePolicy = { resolve: () => ({ mode: 'workspace-write' }) }
  const ctx = {
    tools: { register(def) { registered = def } },
    get(service) {
      if (service === 'fs') return fakeFs
      if (service === 'sandboxPolicy') return fakePolicy
      return undefined
    },
  }
  await applyMultiEdit(ctx)
  assert.equal(registered.name, 'multi_edit')

  // Failure writes NOTHING
  await assert.rejects(
    () => registered.execute({
      file_path: '/tmp/a.txt',
      edits: [
        { old_string: 'line1', new_string: 'L1' },
        { old_string: 'nope', new_string: 'X' },
      ],
    }, { agent: { session: { header: { cwd: '/tmp' } } } }),
    /no changes written/,
  )
  assert.equal(writeCalls, 0)
  assert.equal(disk, 'line1\nline2\nline3\n')

  // Success writes once with policy
  const res = await registered.execute({
    file_path: '/tmp/a.txt',
    edits: [
      { old_string: 'line3', new_string: 'L3' },
      { old_string: 'line1', new_string: 'L1' },
    ],
  }, { agent: { session: { header: { cwd: '/tmp' } } } })
  assert.equal(writeCalls, 1)
  assert.deepEqual(capturedPolicy, { mode: 'workspace-write' })
  assert.equal(disk, 'L1\nline2\nL3\n')
  assert.match(res.text, /Applied 2 edit\(s\)/)
})

test('exec-opt2: multi_edit follows the bound execution host filesystem', async () => {
  let registered
  const trace = []
  const local = {
    async resolve(path, options) { return { path: `${options.cwd ?? '/local'}/${path}` } },
    async readText(target) { trace.push(['read', 'local', target.path]); return 'before' },
    async writeText(target, text) { trace.push(['write', 'local', target.path, text]); return {} },
  }
  const remote = {
    async resolve(path, options) { return { path: `${options.cwd ?? '/remote'}/${path}` } },
    async readText(target) { trace.push(['read', 'remote', target.path]); return 'before' },
    async writeText(target, text) { trace.push(['write', 'remote', target.path, text]); return {} },
  }
  const hosts = { handle: id => id }
  const loader = {
    async import(id) {
      return id === '@deepseek-ai/dsh-fs-exec-host'
        ? { ExecHostFiles: class { files() { return remote } } }
        : undefined
    },
  }
  const ctx = {
    tools: { register(def) { registered = def } },
    get(service) {
      if (service === 'fs') return local
      if (service === 'execHosts') return hosts
      if (service === 'loader') return loader
      return undefined
    },
  }
  await applyMultiEdit(ctx)
  await registered.execute(
    { file_path: 'same.txt', edits: [{ old_string: 'before', new_string: 'after' }] },
    {
      host: { id: 'remote-fixture', cwd: '/memory/other' },
      agent: { ctx: { get: ctx.get }, session: { header: {} } },
      signal: new AbortController().signal,
    },
  )
  assert.deepEqual(trace, [
    ['read', 'remote', '/memory/other/same.txt'],
    ['write', 'remote', '/memory/other/same.txt', 'after'],
  ])
})

test('exec-opt2: todo-anchor reminders require piggybacking todo_write with real tool calls', async () => {
  const hooks = new Map()
  const ctx = {
    tools: {
      view: () => ({ visible: new Map([['todo_write', {}]]) }),
    },
    on(event, fn) { hooks.set(event, fn) },
  }
  applyTodoAnchor(ctx, { missingPlanSteps: 1, missingPlanMinToolCalls: 1 })
  const onEvent = hooks.get('session/event')
  const preStep = hooks.get('agent/pre-step')
  const session = { ...makeSession('todo-parallel-hint'), isOwnSeq: () => true }
  onEvent(session, { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'do work' }] } })
  onEvent(session, { seq: 2, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call', name: 'bash' }] } } })
  const out = await preStep({ agent: { session }, step: 2 }, async () => ({ kind: 'enter', messages: [] }))
  const reminder = out.messages[0]?.content?.[0]?.text ?? ''
  assert.match(reminder, /batched in the same turn alongside your next real tool call/)
  assert.match(reminder, /do not spend a standalone turn on todos/)
})

test('exec-opt2: live lean.patch.yml wires all exec-opt2 entries and caps cleanly', async () => {
  const patch = await loadEntryYaml()
  const flatten = rows => rows.flatMap(r => [r, ...(Array.isArray(r.config) ? flatten(r.config) : [])])
  const preset = flatten(patch.flatMap(r => r.insert ?? [])).find(r => r.id === 'preset-lean')
  const plugins = flatten(preset.config.plugins)

  const bootstrap = plugins.find(r => r.id === 'tool-bootstrap')
  assert.equal(bootstrap.name, '@local/dsh-agent-preset-lean/tool-bootstrap-entry-20261216-opt13.mjs')
  assert.equal(bootstrap.config.startPromoted, true)
  assert.equal(bootstrap.config.alwaysSuppressContextSources, true)
  assert.ok(bootstrap.config.residentTools.includes('multi_edit'))
  assert.ok(bootstrap.config.bootstrapTools.includes('multi_edit'))
  assert.ok(bootstrap.config.subagentResidentTools.includes('multi_edit'))
  assert.match(bootstrap.config.executionDiscipline, /combine relevant tests and lint/i)
  assert.match(bootstrap.config.executionDiscipline, /use `run_code` for computation/i)
  assert.match(bootstrap.config.executionDiscipline, /Promise\.all/)
  assert.ok(Buffer.byteLength(bootstrap.config.executionDiscipline, 'utf8') <= 1400, 'executionDiscipline must stay compact')

  const multiEdit = plugins.find(r => r.id === 'tool-multi-edit')
  assert.equal(multiEdit.name, '@local/dsh-agent-preset-lean/multi-edit-entry-20261214-fix4.mjs')

  const norm = plugins.find(r => r.id === 'tool-call-normalizer')
  assert.equal(norm.name, '@local/dsh-agent-preset-lean/tool-call-normalizer-entry-20261216-opt13.mjs')
  assert.equal(norm.config.enforceNativeInspection, true)
  assert.equal(norm.config.routeNativeReads, true)
  assert.equal(norm.config.postWriteSyntaxCheck, true)
  assert.equal(norm.config.dedupeRecentReads, true)
  assert.equal(norm.config.maxBashInlineBytes, 12288)
  assert.equal(norm.config.maxWebFetchInlineBytes, 16384)
  assert.equal(norm.config.maxMcpInlineBytes, 16384)

  const todoAnchor = plugins.find(r => r.id === 'todo-anchor')
  assert.equal(todoAnchor.name, '@local/dsh-agent-preset-lean/todo-anchor-entry-20261216-opt13.mjs')
  assert.ok(todoAnchor.config.missingPlanSteps >= 10)
  assert.ok(todoAnchor.config.missingPlanMinToolCalls >= 8)
})
