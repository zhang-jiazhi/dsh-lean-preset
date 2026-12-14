import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply } from '../skill-search.mjs'
import { runtime, runtimeRequire } from './runtime-helper.mjs'

const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')
const { createInboxStub } = await import('./runtime-helper.mjs')
let nextId = 0
const fresh = () => Session.create(`skill-demand-${++nextId}`)
const restored = s => Session.fromRestore(s.id, structuredClone(s.snapshotEvents()), structuredClone(s.header), s.inheritedEventCount, 'detached')
const fork = parent => {
  const seed = parent.snapshotEvents()
  const id = `skill-fork-${++nextId}`
  return Session.create(id, seed, { version: SESSION_FORMAT_VERSION, id, createdAt: Date.now(), isSeeded: true, origin: 'subagent', parentSession: parent.id }, seed.length)
}

function fixture(skills) {
  const definitions = new Map([
    ['brainstorming', { name: 'brainstorming', description: '澄清影响交付的关键未知', content: '# Clarify\nCORE_SKILL_V1' }],
    ['browser-shot', { name: 'browser-shot', description: '浏览器截图', content: 'BROWSER_BODY' }],
    ['browser-nav', { name: 'browser-nav', description: '浏览器导航', content: 'NAV_BODY' }],
  ])
  const tools = new Map()
  const hooks = new Map()
  const calls = []
  const ctx = {
    on: (name, hook) => hooks.set(name, hook),
    tools: { register: tool => tools.set(tool.name, tool) },
    skills: skills ?? {
      list: async options => { calls.push(['list', options]); return [...definitions.values()] },
      get: async (name, options) => { calls.push(['get', options]); return definitions.get(name) },
    },
  }
  apply(ctx)
  const agent = (session = fresh()) => {
    const inbox = createInboxStub()
    return { session, inbox, inject: message => inbox.append('next-step', message) }
  }
  const load = (a, name = 'brainstorming') => tools.get('skill_load').execute({ name }, { agent: a })
  const commit = a => {
    for (const message of [...a.inbox.nextStep]) {
      const event = a.session.append('user/message', message, { surfaceOp: 'append' })
      hooks.get('session/event')(a.session, event)
    }
    a.inbox.clear()
  }
  return { definitions, tools, hooks, calls, ctx, agent, load, commit }
}

test('skill discovery preserves AND matching and Chinese/English aliases without loading bodies', async () => {
  const f = fixture()
  const a = f.agent()
  for (const query of ['澄清', 'clarify', 'clarification', 'brainstorming']) {
    const result = await f.tools.get('skill_search').execute({ query }, { agent: a })
    assert.match(result.text, /- brainstorming:/)
    assert.doesNotMatch(result.text, /CORE_SKILL_V1/)
  }
  const result = await f.tools.get('skill_search').execute({ query: '浏览器截图' }, { agent: a })
  assert.match(result.text, /browser-shot/)
  assert.doesNotMatch(result.text, /browser-nav/)
  assert.equal(f.calls.filter(([method]) => method === 'get').length, 0)
  assert.equal(a.inbox.nextStep.length, 0)
  assert(f.calls.every(([, options]) => options.scope === a))
})

async function nativeInvocationFixture(t, summaryPolicy, bodyPolicy = () => summaryPolicy) {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { default: SkillRegistry } = await runtime('@deepseek-ai/dsh-skill')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SkillRegistry)
  const skill = { name: 'probe-restricted', description: 'invocation probe', provider: 'policy-probe', source: 'custom' }
  const reads = []
  ctx.skills.registerProvider(() => ({
    name: skill.provider,
    list: async () => [{ ...skill, rank: 1, invocation: summaryPolicy }],
    get: async candidate => {
      reads.push(candidate.name)
      const invocation = bodyPolicy()
      return { ...skill, ...(invocation === undefined ? {} : { invocation }), content: 'RESTRICTED_BODY' }
    },
  }))
  // Use the real registry without exposing a loader or audit helper to LEAN.
  const f = fixture(ctx.skills)
  return { ...f, reads, registry: ctx.skills }
}

const MODEL_ONLY = { modelInvocable: true, userInvocable: false }
const USER_ONLY = { modelInvocable: false, userInvocable: true }

test('native skill catalog discovery hides user-only entries without reading them', async t => {
  const f = await nativeInvocationFixture(t, USER_ONLY)
  f.registry.register({ name: 'probe-model', description: 'invocation probe', content: 'MODEL_BODY', source: 'runtime', invocation: MODEL_ONLY })
  const a = f.agent()
  const search = query => f.tools.get('skill_search').execute({ query }, { agent: a })
  const result = await search('invocation probe')
  assert.match(result.text, /Matching skills \(1\):\n- probe-model:/)
  assert.doesNotMatch(result.text, /probe-restricted|RESTRICTED_BODY/)
  assert.doesNotMatch((await search('probe-restricted')).text, /probe-restricted/)
  assert.deepEqual(f.reads, [])
  assert.equal((await f.registry.list()).find(skill => skill.name === 'probe-restricted').invocation.userInvocable, true)
  assert.match((await f.load(a, 'probe-model')).text, /loaded; use/)
  assert.match(a.inbox.nextStep[0].content[0].text, /MODEL_BODY/)
})

test('native user-only skills are denied before the body read, without confirming their names', async t => {
  const f = await nativeInvocationFixture(t, USER_ONLY)
  const a = f.agent()
  const denied = await f.load(a, 'probe-restricted')
  assert.deepEqual(f.reads, [])
  assert.deepEqual(denied, await f.load(a, 'not-installed'))
  assert.doesNotMatch(denied.text, /probe-restricted|RESTRICTED_BODY/)
  assert.equal(a.inbox.nextStep.length, 0)
})

test('native skill loading checks the returned policy again after an allowed summary', async t => {
  let bodyPolicy = USER_ONLY
  const f = await nativeInvocationFixture(t, MODEL_ONLY, () => bodyPolicy)
  const a = f.agent()
  const missing = await f.load(a, 'not-installed')
  for (const policy of [USER_ONLY, undefined]) {
    bodyPolicy = policy
    assert.deepEqual(await f.load(a, 'probe-restricted'), missing)
    assert.equal(a.inbox.nextStep.length, 0)
  }
  assert.deepEqual(f.reads, ['probe-restricted', 'probe-restricted'])
})

test('missing policy from a native provider is not treated as a trusted legacy skill', async t => {
  const f = await nativeInvocationFixture(t, undefined)
  const a = f.agent()
  const result = await f.tools.get('skill_search').execute({ query: 'invocation probe' }, { agent: a })
  assert.doesNotMatch(result.text, /probe-restricted|RESTRICTED_BODY/)
  assert.deepEqual(await f.load(a, 'probe-restricted'), await f.load(a, 'not-installed'))
  assert.deepEqual(f.reads, [])
  assert.equal(a.inbox.nextStep.length, 0)
})

test('skill_load turns a known SkillError code into actionable text', async () => {
  const f = fixture()
  f.ctx.skills.get = async () => {
    const error = new Error('skill body unreadable')
    error.code = 'SKILL_READ_FAILED'
    throw error
  }
  const result = await f.load(f.agent())
  assert.match(result.text, /could not be read/)
  assert.match(result.text, /skill_search/)
})

test('tool descriptions do not require discovery or loading for every ordinary task', () => {
  const f = fixture()
  assert.doesNotMatch(f.tools.get('skill_search').description, /FIRST|if a task looks like it matches/)
  assert.match(f.tools.get('skill_search').description, /Ordinary work with sufficient context needs no skill lookup/)
  assert.match(f.tools.get('skill_load').description, /not an approval or task-completion checkpoint/)
  assert.deepEqual(f.tools.get('skill_load').parameters.required, ['name'])
})

test('first load keeps the audited skill source and repeated pending text is reused', async () => {
  const f = fixture()
  const a = f.agent()
  assert.match((await f.load(a)).text, /loaded; use the applicable workflow/)
  assert.equal(a.inbox.nextStep.length, 1)
  assert.deepEqual(a.inbox.nextStep[0].source, { kind: 'skill-invocation', name: 'brainstorming', form: 'instructions' })
  assert.match(a.inbox.nextStep[0].content[0].text, /CORE_SKILL_V1/)
  assert.match((await f.load(a)).text, /already loaded unchanged/)
  assert.equal(a.inbox.nextStep.length, 1)
})

test('concurrent same-skill loads create only one pending instruction', async () => {
  const f = fixture()
  const a = f.agent()
  await Promise.all([f.load(a), f.load(a), f.load(a)])
  assert.equal(a.inbox.nextStep.length, 1)
})

test('cancellation releases a pending version and reload uses a distinct message id', async () => {
  const f = fixture()
  const a = f.agent()
  await f.load(a)
  const firstId = a.inbox.nextStep[0].id
  a.inbox.clear()
  assert.match((await f.load(a)).text, /loaded; use/)
  assert.notEqual(a.inbox.nextStep[0].id, firstId)
})

test('changed pending content replaces the stale item rather than queuing both versions', async () => {
  const f = fixture()
  const a = f.agent()
  await f.load(a)
  f.definitions.get('brainstorming').content = 'CORE_SKILL_V2'
  await f.load(a)
  assert.equal(a.inbox.nextStep.length, 1)
  assert.match(a.inbox.nextStep[0].content[0].text, /CORE_SKILL_V2/)
  assert.doesNotMatch(a.inbox.nextStep[0].content[0].text, /CORE_SKILL_V1/)
})

test('delivered text is reused; changed content is loaded as the new version', async () => {
  const f = fixture()
  const a = f.agent()
  await f.load(a)
  f.commit(a)
  assert.match((await f.load(a)).text, /already loaded unchanged/)
  assert.equal(a.inbox.nextStep.length, 0)
  f.definitions.get('brainstorming').content = 'CORE_SKILL_V2'
  assert.match((await f.load(a)).text, /loaded; use/)
  assert.match(a.inbox.nextStep[0].content[0].text, /CORE_SKILL_V2/)
})

test('changed resource origin reloads even when the instruction body is identical', async () => {
  const f = fixture()
  const a = f.agent()
  const definition = f.definitions.get('brainstorming')
  definition.path = '/fixture/one/SKILL.md'
  definition.resourceBase = { kind: 'directory', path: '/fixture/one' }
  await f.load(a)
  f.commit(a)
  definition.path = '/fixture/two/SKILL.md'
  definition.resourceBase = { kind: 'directory', path: '/fixture/two' }
  assert.match((await f.load(a)).text, /loaded; use/)
  assert.match(a.inbox.nextStep[0].content[0].text, /fixture\/two/)
  assert.doesNotMatch(a.inbox.nextStep[0].content[0].text, /fixture\/one/)
})

test('restored sessions resume capability deltas from the last committed catalog, including prior deltas', async () => {
  let names = ['first-skill']
  const hooks = new Map()
  apply({
    on: (name, fn) => hooks.set(name, fn), tools: { register() {} },
    skills: { list: async () => names.map(name => ({ name, description: 'fixture' })) },
  }, { injectCapabilityManifest: true, restoreSlashGesture: false, skillIntentNudge: false })
  const notices = async session => {
    const messages = [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'start' }] }]
    const decision = await hooks.get('agent/pre-step')({ agent: { session }, step: 1, messages }, async () => ({ kind: 'enter', messages }))
    return decision.messages.slice(1)
  }
  const commit = (session, msg) => hooks.get('session/event')(session, session.append('user/message', msg, { surfaceOp: 'append' }))
  const initial = fresh()
  commit(initial, (await notices(initial))[0])
  const recovered = restored(initial)
  assert.deepEqual(await notices(recovered), [])
  names = ['second-skill']
  const [delta] = await notices(recovered)
  assert.equal(delta?.source.kind, 'plugin:lean-capability-delta')
  assert.match(delta.content[0].text, /新增：`second-skill`；移除：`first-skill`/)
  commit(recovered, delta)
  const resumed = restored(recovered)
  assert.deepEqual(await notices(resumed), [])
  names = ['third-skill']
  assert.match((await notices(resumed))[0].content[0].text, /新增：`third-skill`；移除：`second-skill`/)
})

test('a restored session and a fork both reuse a version their surface already carries', async () => {
  const f = fixture()
  const a = f.agent()
  await f.load(a)
  f.commit(a)
  assert.match((await f.load(f.agent(restored(a.session)))).text, /already loaded unchanged/)
  // A fork copies the parent's surface, so the body is already in the child's
  // context: `ownEvents()` misses it, but the derived message list does not.
  const child = f.agent(fork(a.session))
  assert.match((await f.load(child)).text, /already loaded unchanged/)
  assert.equal(child.inbox.nextStep.length, 0)
})

test('pending instructions remain deduplicated after Session restore', async () => {
  const f = fixture()
  const a = f.agent()
  await f.load(a)
  const b = f.agent(restored(a.session))
  b.inbox.append('next-step', structuredClone(a.inbox.nextStep[0]))
  assert.match((await f.load(b)).text, /already loaded unchanged/)
  assert.equal(b.inbox.nextStep.length, 1)
})

test('a FAILED compaction keeps a loaded skill; a real one allows a reload', async () => {
  const f = fixture()
  const a = f.agent()
  await f.load(a)
  f.commit(a)
  // No checkpoint was written, so the body is still in the transcript and a
  // second identical delivery would only burn context.
  f.hooks.get('session/event')(a.session, a.session.append('compaction/end', { error: 'isContextWindowExceededError is not defined' }))
  assert.match((await f.load(a)).text, /already loaded unchanged/)
  // A real checkpoint does drop the body, so reloading stays correct there.
  f.hooks.get('session/event')(a.session, a.session.append('compaction/end', {}))
  assert.match((await f.load(a)).text, /loaded; use/)
})

test('compaction allows needed skill instructions to be loaded again', async () => {
  const f = fixture()
  const a = f.agent()
  await f.load(a)
  f.commit(a)
  f.hooks.get('session/event')(a.session, a.session.append('compaction/end', {}))
  assert.match((await f.load(a)).text, /loaded; use/)
  assert.match((await f.load(f.agent(restored(a.session)))).text, /loaded; use/)
})

test('missing or empty skills and provider failures never claim a successful load', async () => {
  const f = fixture()
  const a = f.agent()
  assert.match((await f.load(a, 'not-installed')).text, /No skill named/)
  f.definitions.get('brainstorming').content = ''
  assert.match((await f.load(a)).text, /no loadable body/)
  f.ctx.skills.get = async () => { throw new Error('provider unavailable') }
  await assert.rejects(f.load(a), /provider unavailable/)
  assert.equal(a.inbox.nextStep.length, 0)
})

test('legacy unwrapped receipts refresh once and do not suppress updated instructions', async () => {
  const f = fixture()
  const a = f.agent()
  a.session.append('user/message', { id: 'legacy-skill', role: 'user', content: [{ type: 'text', text: '# Clarify\nCORE_SKILL_V1' }], source: { kind: 'skill-invocation', name: 'brainstorming', form: 'instructions' } }, { surfaceOp: 'append' })
  assert.match((await f.load(a)).text, /loaded; use/)
  f.commit(a)
  assert.match((await f.load(a)).text, /already loaded unchanged/)
})
