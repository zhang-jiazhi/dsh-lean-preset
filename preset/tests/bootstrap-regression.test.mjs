import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply as bootstrap } from '../tool-bootstrap.mjs'

import { loadEntryYaml } from './entry-schema.mjs'
import { runtime } from './runtime-helper.mjs'
const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')
const resident = ['bash', 'read', 'write', 'edit', 'glob', 'grep', 'todo_write', 'ask_user_question', 'exit_plan_mode']
const catalog = [...resident, 'str_replace_editor', 'memory_search', 'mcp__github__get_issue', 'mcp__github__list_issues', 'unrelated_tool'].map(name => ({ name, description: name }))
let nextId = 0
const fresh = () => Session.create(`lean-regression-${++nextId}`)
const fork = parent => {
  const id = `lean-regression-${++nextId}`
  const seed = parent.snapshotEvents()
  return Session.create(id, seed, {
    version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: true,
    origin: 'subagent', parentSession: parent.id, delegationDepth: (parent.header.delegationDepth ?? 0) + 1, agentPreset: 'lean',
  }, seed.length)
}
const restore = s => Session.fromRestore(s.id, structuredClone(s.snapshotEvents()), structuredClone(s.header), s.inheritedEventCount, 'detached')
const toolCall = s => s.append('tool/call', {
  turn: 1, step: 1, callId: `call-${s.seq}`, name: 'bash',
  arguments: JSON.stringify({ command: 'true' }),
})
const fixture = (overrides = {}) => {
  const hooks = new Map()
  const warnings = []
  bootstrap({ on: (name, fn) => hooks.set(name, fn), logger: { warn: text => warnings.push(text) } }, {
    bootstrapTools: ['bash', 'str_replace_editor'], residentTools: resident,
    compactionTools: resident, includeSubagents: true, promoteOn: 'either',
    ...overrides,
  })
  const assembly = (session, tools = catalog) => hooks.get('system-prompt/assemble')(null, { agent: { session } }, async () => ({
    tools, sections: [{ name: 'plan:policy', text: 'active plan' }],
    contexts: [{ name: 'sandbox:policy', text: 'sandbox' }, { name: 'memory:snapshot', text: 'drop' }],
  }))
  return {
    assembly, warnings, hooks,
    names: async (session, tools) => (await assembly(session, tools)).tools.map(tool => tool.name).sort(),
    observe: (session, event) => hooks.get('session/event')(session, event),
    dispose: session => hooks.get('session/disposed')(session),
  }
}
const TEAM_EXPECTED = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'wait_agent', 'send_message', 'list_agents', 'interrupt_agent']
const sorted = names => [...names].sort()
const promotedParent = () => { const s = fresh(); toolCall(s); return s }

test('catalog refresh warnings report the error even after a different warning and coalesce repeats', async () => {
  const hooks = new Map(), warnings = [], agent = { session: fresh() }
  let failed = false
  const agents = { list: () => [agent], get() { if (failed) throw new Error('roster unavailable'); return agent } }
  bootstrap({ on: (name, fn) => hooks.set(name, fn), get: k => k === 'agents' ? agents : undefined, logger: { warn: text => warnings.push(text) } })
  hooks.get('agent/created')({ agent })
  failed = true
  for (let i = 0; i < 2; i++) {
    hooks.get('tools/change')()
    await Promise.resolve()
  }
  assert.equal(warnings.filter(w => /tools\/change sync failed: .*roster unavailable/.test(w)).length, 1)
})

// Use the actual durable fork/restore boundary rather than firstLiveSeq.
test('fork starts with two tools despite parent promotion', async () => {
  const child = fork(promotedParent())
  assert.deepEqual(await fixture().names(child), ['bash', 'str_replace_editor'])
  assert.deepEqual(child.ownEvents().map(e => e.type), ['session/end-seed'])
})
test('parent compaction does not become child compaction', async () => {
  const parent = promotedParent()
  parent.append('compaction/end', {})
  assert.deepEqual(await fixture().names(fork(parent)), ['bash', 'str_replace_editor'])
})
test('fork promotes using its own call without inheriting parent state', async () => {
  const child = fork(promotedParent()), f = fixture()
  await f.names(child)
  f.observe(child, toolCall(child))
  assert.deepEqual(await f.names(child), sorted(resident))
})
test('subagentResidentTools narrows the promoted child catalog', async () => {
  const hooks = new Map()
  bootstrap({ on: (name, fn) => hooks.set(name, fn), logger: { warn() {} } }, {
    bootstrapTools: ['bash', 'str_replace_editor'],
    residentTools: resident,
    subagentResidentTools: resident.filter(name => name !== 'exit_plan_mode'),
    compactionTools: resident,
    subagentCompactionTools: resident.filter(name => name !== 'exit_plan_mode'),
    includeSubagents: true,
    promoteOn: 'either',
  })
  const child = fork(promotedParent())
  const assemble = async session => (await hooks.get('system-prompt/assemble')(
    null,
    { agent: { session } },
    async () => ({ tools: catalog, sections: [], contexts: [] }),
  )).tools.map(tool => tool.name).sort()
  // Bootstrap first, then promote on the child's own call.
  assert.deepEqual(await assemble(child), ['bash', 'str_replace_editor'])
  hooks.get('session/event')(child, toolCall(child))
  assert.deepEqual(await assemble(child), sorted(resident.filter(name => name !== 'exit_plan_mode')))
})
test('the plan:policy section does not change the promoted tool catalog', async () => {
  const f = fixture(), session = fresh()
  // Promote on the session's own durable call.
  f.observe(session, toolCall(session))
  const assemble = sections => f.hooks.get('system-prompt/assemble')(
    null,
    { agent: { session } },
    async () => ({ tools: catalog, sections, contexts: [] }),
  )
  const plain = await assemble([])
  const plan = await assemble([{ name: 'plan:policy', text: 'active plan' }])
  assert.deepEqual(plan.tools, plain.tools)
})

test('an empty plan:policy is forwarded so alpha.1 retracts the plan instructions', async () => {
  const f = fixture(), session = fresh()
  f.observe(session, toolCall(session))
  const assemble = async sections => (await f.hooks.get('system-prompt/assemble')(
    null,
    { agent: { session } },
    async () => ({ tools: catalog, sections, contexts: [] }),
  )).sections
  assert.ok((await assemble([{ name: 'plan:policy', text: 'active plan' }]))
    .some(section => section.name === 'plan:policy' && section.text === 'active plan'))
  // Leaving plan mode renders the section with empty text; dropping it here
  // would make an incremental host keep the earlier instructions forever.
  assert.ok((await assemble([{ name: 'plan:policy', text: '' }]))
    .some(section => section.name === 'plan:policy' && section.text === ''))
})

test('alpha.3 forwards plan status through enter, exit and withdrawal in both phases', async () => {
  const f = fixture({ keptSections: ['plan:status'] }), session = fresh()
  const assemble = sections => f.hooks.get('system-prompt/assemble')(
    null, { agent: { session } }, async () => ({ tools: catalog, sections, contexts: [] }),
  )
  const policy = { name: 'plan:policy', order: 410, text: 'instructions apply while active' }
  const status = { name: 'plan:status', order: 411, text: 'Plan mode is active.' }
  const inactive = { ...status, text: 'Plan mode is inactive.' }
  const nonPlan = { name: 'unrelated:status', order: 412, text: 'must not leak' }
  for (const promoted of [false, true]) {
    if (promoted) f.observe(session, toolCall(session))
    const active = await assemble([policy, status, nonPlan])
    assert.deepEqual(active.sections.filter(s => s.name.startsWith('plan:')), [policy, status])
    assert.ok(!active.sections.some(s => s.name === nonPlan.name))
    const exited = await assemble([policy, inactive])
    assert.deepEqual(exited.sections.filter(s => s.name.startsWith('plan:')), [policy, inactive])
    assert.deepEqual(exited.tools, active.tools)
    const withdrawn = await assemble([policy])
    assert.deepEqual(withdrawn.sections.filter(s => s.name === status.name).map(s => s.text), [''])
  }
})

test('keptSections restores plugin guidance only after promotion', async () => {
  const f = fixture({ keptSections: ['tool:read'] })
  const session = fresh()
  const guidance = [{ name: 'tool:read', text: 'Use the read tool — not shell commands like cat — to inspect text files.' }]
  const assemble = async sections => (await f.hooks.get('system-prompt/assemble')(
    null,
    { agent: { session } },
    async () => ({ tools: catalog, sections, contexts: [] }),
  )).sections
  // Bootstrap request stays byte-identical to the Minimal anchor.
  assert.deepEqual((await assemble([...guidance, { name: 'tool:bash', text: 'shell guidance' }])).map(s => s.name), ['deployment:persona-prefix'])
  f.observe(session, toolCall(session))
  // Promoted requests carry the allowlisted section and nothing else.
  const promoted = await assemble([...guidance, { name: 'tool:bash', text: 'shell guidance' }])
  assert.deepEqual(promoted.map(s => s.name), ['deployment:persona-prefix', 'tool:read'])
  assert.match(promoted[1].text, /Use the read tool/)
  // An empty allowlist (the default) keeps the pre-existing Minimal prompt.
  const gated = fixture()
  const plain = await gated.hooks.get('system-prompt/assemble')(null, { agent: { session } }, async () => ({ tools: catalog, sections: guidance, contexts: [] }))
  assert.deepEqual(plain.sections.map(s => s.name), ['deployment:persona-prefix'])
})

test('promotion survives restore and cache disposal', async () => {
  const child = fork(promotedParent()), f = fixture()
  toolCall(child)
  await f.names(child)
  f.observe(child, toolCall(child))
  assert.deepEqual(await f.names(child), sorted(resident))
  const resumed = restore(child)
  assert.ok(resumed.firstLiveSeq > resumed.inheritedEventCount)
  assert.deepEqual(await fixture().names(resumed), sorted(resident))
  f.dispose(child)
  assert.deepEqual(await f.names(resumed), sorted(resident))
})
test('nested fork resets parent and grandparent state', async () => {
  const child = fork(promotedParent())
  toolCall(child)
  assert.deepEqual(await fixture().names(fork(child)), ['bash', 'str_replace_editor'])
})
test('unseeded sessions retain independent promotion', async () => {
  const s = fresh(), f = fixture()
  assert.deepEqual(await f.names(s), ['bash', 'str_replace_editor'])
  f.observe(s, toolCall(s))
  assert.deepEqual(await f.names(s), sorted(resident))
})
test('own compaction resets phase without changing the resident catalog', async () => {
  const child = fork(promotedParent()), f = fixture()
  toolCall(child)
  await f.names(child)
  f.observe(child, child.append('compaction/end', {}))
  assert.deepEqual(await f.names(child), sorted(resident))
  f.observe(child, toolCall(child))
  assert.deepEqual(await f.names(child), sorted(resident))
})
test('missing bootstrap member warns and keeps the narrowed catalog', async () => {
  const f = fixture()
  assert.deepEqual(await f.names(fresh(), catalog.filter(t => t.name !== 'str_replace_editor')), ['bash'])
  assert.ok(f.warnings.some(message => /required phase tools missing/.test(message)))
})
test('missing optional compaction tool keeps restricted catalog', async () => {
  const s = fresh(), f = fixture()
  s.append('compaction/end', {})
  assert.deepEqual(await f.names(s, catalog.filter(t => t.name !== 'read')), sorted(resident.filter(n => n !== 'read')))
})
test('unexpected filter error propagates instead of returning catalog', async () => {
  await assert.rejects(fixture().names({ get id() { throw new Error('broken session') } }), /filter|broken session/)
})
test('downstream assembly failure propagates unchanged', async () => {
  const error = new Error('downstream failure')
  await assert.rejects(fixture().hooks.get('system-prompt/assemble')(null, { agent: { session: fresh() } }, async () => { throw error }), e => e === error)
})
test('plan and policy contexts survive restricted assembly', async () => {
  const a = await fixture().assembly(fresh())
  assert.deepEqual(a.sections.map(i => i.name), ['deployment:persona-prefix', 'plan:policy'])
  assert.deepEqual(a.contexts.map(i => i.name), ['sandbox:policy'])
})
test('LEAN 0.3.0 preset retains runtime directory, host and policy contexts', async () => {
  const patch = await loadEntryYaml()
  const preset = patch.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-lean')
  const { keptContextSources } = preset.config.plugins.find(entry => entry.id === 'tool-bootstrap').config
  const names = ['working-directory:current', 'tool-exec-host:current', 'subagent:delegation', 'approval:policy', 'sandbox:policy']
  const f = fixture({ keptContextSources })
  const assembly = await f.hooks.get('system-prompt/assemble')(null, { agent: { session: fresh() } }, async () => ({
    tools: catalog,
    sections: [],
    contexts: [...names, 'memory:snapshot'].map(name => ({ name, text: `fixture: ${name}` })),
  }))
  assert.deepEqual(assembly.contexts.map(context => context.name), names)
})
// --- Agent Team explicit-request routing (2026-09-13) -------------------------
// Regression: a prompt that explicitly names the Agent Team subagent must expose
// the team tools on the turn's FIRST request.
const teamCatalog = [...catalog, ...TEAM_EXPECTED.map(name => ({ name, description: name }))]
const userPrompt = (s, text) => s.append('user/message', {
  content: [{ type: 'text', text }], source: { kind: 'user' }, role: 'user', id: `msg-${s.seq}`,
}, { surfaceOp: 'append' })
const pluginReminder = (s, text) => s.append('user/message', {
  content: [{ type: 'text', text }], source: { kind: 'plugin', plugin: 'instruction-hint' }, role: 'user', id: `plugin-${s.seq}`,
}, { surfaceOp: 'append' })

test('explicit Agent Team prompt exposes team tools on the first request', async () => {
  const s = fresh()
  userPrompt(s, '\u7528 AGENT TEAM \u5b50\u4ee3\u7406\u5b8c\u6210\u8fd9\u4e2a\u4efb\u52a1')
  const names = await fixture().names(s, teamCatalog)
  assert.ok(names.includes('team_task_create'), 'team_task_create must be in the first request catalog')
  assert.ok(names.includes('wait_agent'))
  assert.ok(names.includes('send_message'))
  // The route note is a user-request fact, not a claim about THIS turn: the
  // arming is sticky, so "本轮" would be false on every later turn.
  const sections = (await fixture().assembly(s, teamCatalog)).sections
  const note = sections.find(section => section.name === 'lean:team-route')
  assert.ok(note, 'a user Team request must carry the route note')
  assert.match(note.text, /本会话已启用/)
  assert.doesNotMatch(note.text, /本轮用户显式/)
})

test('Team guidance names only the controls in a partial native tool step', async () => {
  const s = fresh()
  userPrompt(s, 'use the Agent Team')
  const { assembly, hooks } = fixture()
  const available = ['send_message', 'wait_agent'].map(name => ({ name }))
  const legacy = await assembly(s, [...catalog, ...available])
  const native = await hooks.get('system-prompt/assemble')(null, {
    agent: { session: s }, toolStep: { declarations: available },
  }, async () => ({ sections: [], contexts: [] }))
  for (const response of [legacy, native]) {
    const note = response.sections.find(section => section.name === 'lean:team-route')
    assert.match(note.text, /wait_agent.*send_message/)
    assert.doesNotMatch(note.text, /team_task_|list_agents|interrupt_agent/)
  }
})

test('an ordinary prompt keeps the lean bootstrap catalog', async () => {
  const s = fresh()
  userPrompt(s, '\u628a README \u91cd\u5199\u4e00\u4e0b')
  assert.deepEqual(await fixture().names(s, teamCatalog), ['bash', 'str_replace_editor'])
})

test('a plugin-injected reminder never arms Team routing', async () => {
  const s = fresh()
  userPrompt(s, '\u628a README \u91cd\u5199\u4e00\u4e0b')
  pluginReminder(s, 'Agent Team tools exist; use them when asked')
  assert.deepEqual(await fixture().names(s, teamCatalog), ['bash', 'str_replace_editor'])
})

test('an explicit prohibition never arms Team routing', async () => {
  const s = fresh()
  userPrompt(s, '不要使用 Agent Team，不要开子代理，只做审查。')
  const f = fixture()
  assert.deepEqual(await f.names(s, teamCatalog), ['bash', 'str_replace_editor'])
  const sections = (await f.assembly(s, teamCatalog)).sections
  assert.deepEqual(sections.map(section => section.name), ['deployment:persona-prefix', 'plan:policy'])
})

test('a prohibition aimed at the ordinary subagent does not negate a later Team request', async () => {
  const s = fresh()
  userPrompt(s, '不要用普通 subagent，改用 Agent Team')
  assert.ok((await fixture().names(s, teamCatalog)).includes('team_task_create'))
})

test('common prohibition expressions close an already-armed Team session', async () => {
  const expressions = [
    '不要使用 Agent Team，不要开子代理，只做审查。',
    '不用 Agent Team，也不用 teammate。',
    '不要开子代理，只做审查。',
    'Agent Team 不要使用，只做审查。',
    'Agent Team，不要使用，只做审查。',
  ]
  for (const text of expressions) {
    const s = fresh()
    userPrompt(s, '用 Agent Team 做这件事')
    const f = fixture()
    assert.ok((await f.names(s, teamCatalog)).includes('team_task_create'), `armed before: ${text}`)
    userPrompt(s, text)
    f.observe(s, s.ownEvents().at(-1))
    const names = await f.names(s, teamCatalog)
    assert.ok(!names.includes('team_task_create'), `closed by: ${text}`)
    const sections = (await f.assembly(s, teamCatalog)).sections
    // alpha.1 retracts the note with an empty section of the same name.
    assert.ok(!sections.some(section => section.name === 'lean:team-route' && section.text.trim().length > 0), `no route note: ${text}`)
  }
})

test('a Team request followed by an ordinary-subagent prohibition stays armed', async () => {
  const s = fresh()
  userPrompt(s, '用 Agent Team，不要用普通 subagent')
  assert.ok((await fixture().names(s, teamCatalog)).includes('team_task_create'))
})

test('a later explicit request re-arms Team after a prohibition', async () => {
  const s = fresh()
  userPrompt(s, '不要使用 Agent Team')
  const f = fixture()
  assert.ok(!(await f.names(s, teamCatalog)).includes('team_task_create'))
  userPrompt(s, '现在用 Agent Team 做这件事')
  f.observe(s, s.ownEvents().at(-1))
  assert.ok((await f.names(s, teamCatalog)).includes('team_task_create'))
})

test('runtime Team-Lead identity arms the tools without the user-request note', async () => {
  const s = fresh()
  s.append('user/message', {
    role: 'user',
    source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: 'You are the Team Lead named lead. Use list_agents.' }],
    id: `runtime-${s.seq}`,
  }, { surfaceOp: 'append' })
  const f = fixture()
  assert.ok((await f.names(s, teamCatalog)).includes('team_task_create'))
  const sections = (await f.assembly(s, teamCatalog)).sections
  assert.deepEqual(sections.map(section => section.name), ['deployment:persona-prefix', 'plan:policy'])
})

test('a user prohibition overrides the runtime Team-Lead identity', async () => {
  const s = fresh()
  s.append('user/message', {
    role: 'user',
    source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: 'You are the Team Lead named lead.' }],
    id: `runtime-${s.seq}`,
  }, { surfaceOp: 'append' })
  userPrompt(s, '不要使用 Agent Team，只做审查')
  assert.deepEqual(await fixture().names(s, teamCatalog), ['bash', 'str_replace_editor'])
})

test('Team routing survives promotion and is incremental', async () => {
  const s = fresh()
  userPrompt(s, 'use the agent team')
  const f = fixture()
  await f.names(s, teamCatalog)
  f.observe(s, toolCall(s))
  const names = await f.names(s, teamCatalog)
  assert.ok(names.includes('team_task_create'), 'team tools must survive promotion')
  assert.deepEqual(names, sorted([...resident, ...TEAM_EXPECTED]))
})

test('a catalog without the Agent Team plugin stays silent', async () => {
  const s = fresh()
  userPrompt(s, 'use the AGENT TEAM subagent')
  const f = fixture()
  assert.deepEqual(await f.names(s, catalog), ['bash', 'str_replace_editor'])
  assert.deepEqual(f.warnings, [], 'absent team tools must not warn')
})

test('Team mode stays armed across follow-up turns that never repeat the phrase', async () => {
  const s = fresh()
  userPrompt(s, '\u7528 AGENT TEAM \u5b50\u4ee3\u7406\u505a\u8fd9\u4ef6\u4e8b')
  const f = fixture()
  assert.ok((await f.names(s, teamCatalog)).includes('team_task_create'))
  // A team task is multi-turn: the next instruction is typically just "继续".
  userPrompt(s, '\u7ee7\u7eed')
  assert.ok((await f.names(s, teamCatalog)).includes('team_task_create'),
    'a follow-up turn must not drop the team tools')
  assert.ok((await f.names(s, teamCatalog)).includes('wait_agent'))
})

test('Team mode survives restore from the durable log', async () => {
  const s = fresh()
  userPrompt(s, 'use the agent team')
  const restored = restore(s)
  assert.ok((await fixture().names(restored, teamCatalog)).includes('team_task_create'),
    'a cold re-scan must re-derive Team mode from the durable user message')
})

test('a forked child does not inherit the parent Team arming', async () => {
  const parent = fresh()
  userPrompt(parent, 'use the agent team')
  assert.deepEqual(await fixture().names(fork(parent), teamCatalog), ['bash', 'str_replace_editor'])
})

// The REAL first-turn ordering (measured on a live session): dsh-agent-loop runs
// inbox.claim() -> systemPrompt.assemble() -> session.append('user/message'). So
// at assembly time the instruction is in NEITHER the inbox NOR the log; only the
// earlier `agent/inbox/spliced` event carries it. A fixture that appends
// user/message first cannot catch an assembly-time regression.
const inboxSplice = (s, text) => s.append('agent/inbox/spliced', {
  target: 'next-turn', start: 0,
  inserted: [{ role: 'user', id: `m-${s.seq}`, source: { kind: 'user' }, content: [{ type: 'text', text }] }],
})
const pluginSplice = (s, text) => s.append('agent/inbox/spliced', {
  target: 'next-turn', start: 0,
  inserted: [{ role: 'user', id: `p-${s.seq}`, source: { kind: 'plugin', plugin: 'instruction-hint' }, content: [{ type: 'text', text }] }],
})

test('Team tools appear on the FIRST request with the real claim-before-log ordering', async () => {
  const s = fresh()
  // No user/message exists yet — exactly the state the assembly hook runs in.
  inboxSplice(s, '\u7528 AGENT TEAM \u5b50\u4ee3\u7406\u5e76\u884c\u5ba1\u67e5')
  assert.deepEqual(s.ownEvents().map(e => e.type), ['agent/inbox/spliced'])
  const names = await fixture().names(s, teamCatalog)
  assert.ok(names.includes('team_task_create'),
    'the first request must already expose team_task_create (assembly runs before user/message is logged)')
  assert.equal(names.filter(n => TEAM_EXPECTED.includes(n)).length, TEAM_EXPECTED.length)
})

test('an ordinary first-turn instruction keeps the bootstrap pair', async () => {
  const s = fresh()
  inboxSplice(s, '\u628a README \u91cd\u5199\u4e00\u4e0b')
  assert.deepEqual(await fixture().names(s, teamCatalog), ['bash', 'str_replace_editor'])
})

test('a plugin-injected splice never arms Team routing', async () => {
  const s = fresh()
  pluginSplice(s, 'Agent Team tools exist; use them when asked')
  assert.deepEqual(await fixture().names(s, teamCatalog), ['bash', 'str_replace_editor'])
})

test('Team arming from a splice survives restore', async () => {
  const s = fresh()
  inboxSplice(s, 'use the agent team')
  assert.deepEqual(s.ownEvents().map(e => e.type), ['agent/inbox/spliced'])
  const restored = restore(s)
  assert.ok((await fixture().names(restored, teamCatalog)).includes('team_task_create'))
})

test('a fork must not inherit Team arming from a parent splice', async () => {
  const parent = fresh()
  inboxSplice(parent, 'use the agent team')
  assert.deepEqual(await fixture().names(fork(parent), teamCatalog), ['bash', 'str_replace_editor'])
})

// `bootstrapTools` used to be the only list key with no fallback: omitting it
// threw and the whole row failed to mount, while DEFAULT_BOOTSTRAP_TOOLS sat
// unused right above it. The fallback now matches every sibling key.
test('omitting bootstrapTools falls back to the Minimal pair', async () => {
  const hooks = new Map()
  bootstrap({ on: (name, fn) => hooks.set(name, fn), logger: { warn() {} } }, { residentTools: resident })
  const session = fresh()
  const assembled = await hooks.get('system-prompt/assemble')(null, { agent: { session } }, async () => ({
    tools: catalog, sections: [], contexts: [],
  }))
  assert.deepEqual(assembled.tools.map(tool => tool.name).sort(), ['bash', 'str_replace_editor'])
})

test('an empty config mounts on the default bootstrap pair', async () => {
  const hooks = new Map()
  bootstrap({ on: (name, fn) => hooks.set(name, fn), logger: { warn() {} } }, {})
  const session = fresh()
  const assembled = await hooks.get('system-prompt/assemble')(null, { agent: { session } }, async () => ({
    tools: catalog, sections: [], contexts: [],
  }))
  assert.deepEqual(assembled.tools.map(tool => tool.name).sort(), ['bash', 'str_replace_editor'])
})

// The fallback must not swallow a present-but-invalid value: an explicitly
// empty or malformed list is a config error, not a request for the default.
test('a present-but-invalid bootstrapTools still rejects the mount', () => {
  const ctx = () => ({ on() {}, logger: { warn() {} } })
  for (const value of [[], 'bash', ['bash', ''], [''], [1]]) {
    assert.throws(() => bootstrap(ctx(), { bootstrapTools: value }),
      /bootstrapTools must be a non-empty array of non-empty strings/,
      `expected ${JSON.stringify(value)} to be rejected`)
  }
})

test('explicit /boost arms full Agent Team tools, host team/mode, team:policy and teammate board access', async () => {
  const hooks = new Map()
  const enabledCalls = []
  let teamEnabled = false
  const agentsMap = new Map()
  const ctx = {
    on: (name, fn) => hooks.set(name, fn),
    logger: { warn() {} },
    get: (service) => {
      if (service === 'agentTeams') {
        return {
          isEnabled: () => teamEnabled,
          setEnabled: async (agent, val) => {
            teamEnabled = val
            enabledCalls.push({ id: agent.session.id, val })
            agent.session.append('team/mode', { enabled: val })
          },
        }
      }
      if (service === 'agents') return agentsMap
      return undefined
    },
  }
  bootstrap(ctx, { residentTools: resident })

  const parent = fresh()
  const parentAgent = { session: parent }
  agentsMap.set(parent.id, parentAgent)
  const boostMsg = { role: 'user', id: 'm-boost', source: { kind: 'user' }, content: [{ type: 'text', text: '/boost 分析这160个api还有哪些参数不对' }] }
  parent.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [boostMsg] })

  // pre-step auto-enables host Agent Teams (`team/mode { enabled: true }`) before tools.resolve
  await hooks.get('agent/pre-step')({ agent: parentAgent, messages: [boostMsg], step: 1 }, async () => ({ kind: 'enter', messages: [boostMsg] }))
  assert.deepEqual(enabledCalls, [{ id: parent.id, val: true }])

  // assembly exposes all 8 Team tools + team:policy + lean:team-route on request #1
  const assembled = await hooks.get('system-prompt/assemble')(null, { agent: parentAgent }, async () => ({
    tools: teamCatalog,
    sections: [{ name: 'team:policy', order: 600, text: 'Agent Teams is available in this session.' }],
    contexts: [],
  }))
  const names = assembled.tools.map(t => t.name)
  for (const teamTool of TEAM_EXPECTED) assert.ok(names.includes(teamTool), `missing ${teamTool}`)
  assert.ok(assembled.sections.some(s => s.name === 'team:policy' && s.text.includes('Agent Teams')))
  assert.ok(assembled.sections.some(s => s.name === 'lean:team-route'))

  // Spawned teammate child under Team parent gets shared task board + send_message + list_agents + team:policy
  const child = Session.create(`child-team-${parent.id}`, undefined, {
    version: SESSION_FORMAT_VERSION, id: `child-team-${parent.id}`, createdAt: Date.now(), isSeeded: false,
    origin: 'subagent', parentSession: parent.id, delegationDepth: 1, agentPreset: 'lean',
  })
  child.append('subagent/descriptor', { provider: 'spawn', mode: 'continuable' })
  const childAssembled = await hooks.get('system-prompt/assemble')(null, { agent: { session: child } }, async () => ({
    tools: teamCatalog,
    sections: [{ name: 'team:policy', order: 600, text: 'Agent Teams is available in this session.' }],
    contexts: [],
  }))
  const childNames = childAssembled.tools.map(t => t.name)
  for (const needed of ['send_message', 'team_task_list', 'team_task_get', 'team_task_update', 'list_agents']) {
    assert.ok(childNames.includes(needed), `teammate missing ${needed}`)
  }
  assert.ok(!childNames.includes('team_task_create'), 'Lead owns task creation; teammate must not receive team_task_create')
  assert.ok(!childNames.includes('interrupt_agent'), 'teammate must not receive interrupt_agent')
  const policy = childAssembled.sections.find(s => s.name === 'team:policy')?.text ?? ''
  assert.match(policy, /只领一项进行中的共享任务.*todo_write/)
  assert.match(policy, /只有阶段成果可供他人开工、出现阻塞或需要拍板时.*send_message/)
  assert.match(policy, /不发心跳/)

  // Negated /boost or explicit prohibition does NOT arm Team
  for (const negatedText of ['不要用 /boost', '/boost 但不要使用团队']) {
    const s = fresh()
    userPrompt(s, negatedText)
    assert.deepEqual(await fixture().names(s, teamCatalog), ['bash', 'str_replace_editor'], negatedText)
  }

  // UI manual team/mode toggle also arms Team tools
  const uiSession = fresh()
  uiSession.append('team/mode', { enabled: true })
  const uiNames = await fixture().names(uiSession, teamCatalog)
  assert.ok(uiNames.includes('team_task_create'), 'manual UI team/mode toggle must arm Team tools')
})
