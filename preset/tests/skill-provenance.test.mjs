import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../skill-search.mjs'
import { runtime } from './runtime-helper.mjs'

const NAME = 'probe-shared'
const BOTH = { modelInvocable: true, userInvocable: true }
const USER_ONLY = { modelInvocable: false, userInvocable: true }

async function fixture(t, config = {}) {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { default: SkillRegistry } = await runtime('@deepseek-ai/dsh-skill')
  const { createScope, bindScopeParent } = await runtime('@deepseek-ai/dsh-scope')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(SkillRegistry)
  const tools = new Map()
  apply({ skills: ctx.skills, tools: { register: d => tools.set(d.name, d) }, on() {} }, config)
  const agent = (cwd, parent) => {
    const subject = { session: { header: { cwd } }, inbox: { nextStep: [], nextTurn: [] } }
    const scope = createScope(ctx, subject)
    const binding = parent ? bindScopeParent(subject, parent) : undefined
    return { ...scope, subject, binding }
  }
  const search = (subject, query, explain) => tools.get('skill_search').execute({ query, explain }, { agent: subject })
  const why = async (subject, query = NAME) => JSON.parse((await search(subject, query, true)).text)
  return { ctx, agent, search, why }
}

test('真实文件同名覆盖：来源、排位与原生选中一致，普通搜索保持原样', async t => {
  const f = await fixture(t)
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'lean-skill-source-')))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, '.git'))
  const paths = {}
  for (const bucket of ['.dsh', '.agents']) {
    const root = join(dir, bucket, 'skills', NAME)
    await mkdir(root, { recursive: true })
    const path = join(root, 'SKILL.md')
    await writeFile(path, `---\nname: ${NAME}\ndescription: Origin fixture\n---\nBODY-${bucket}\n`)
    paths[bucket] = path
  }
  await f.ctx.plugin(await runtime('@deepseek-ai/dsh-skill-filesystem'), {
    dshHome: join(dir, 'home-dsh'), agentsHome: join(dir, 'home-agents'), watch: false,
    bundledSkillDir: join(dir, 'no-bundled-skills'),
  })
  const { subject } = f.agent(dir)
  const normal = await f.search(subject, NAME)
  const native = (await f.ctx.skills.snapshot({ scope: subject, cwd: dir })).skills.find(s => s.name === NAME)
  const result = await f.why(subject)
  assert.equal(result.status, 'visible')
  assert.equal(result.winner.path, native.path)
  assert.equal(result.winner.path, paths['.dsh'])
  assert.equal(result.winner.source, 'project-dsh')
  assert.deepEqual(result.shadowed.map(row => [row.path, row.source, row.reason]), [[paths['.agents'], 'project-agents', 'rank']])
  assert.doesNotMatch(JSON.stringify(result), /BODY-/)
  assert.equal(subject.inbox.nextStep.length + subject.inbox.nextTurn.length, 0)
  assert.equal(normal.text, `Matching skills (1):\n- ${NAME}: Origin fixture\n\nLoad one with skill_load (exact name).`)
  assert.deepEqual(await f.search(subject, NAME), normal)
})

test('只解释本会话的可调用候选：近层覆盖、同分顺序和模型不可见边界', async t => {
  const { ctx, agent, why } = await fixture(t)
  const { createScope } = await runtime('@deepseek-ai/dsh-scope')
  const localKey = {}
  const local = createScope(ctx, localKey).ctx
  const subject = agent(undefined, localKey).subject
  const other = agent()
  let invoked = 0
  const register = (where, provider, rank, name = NAME, invocation = BOTH) => where.plugin({
    name: provider, inject: ['skills'], apply(scope) {
      scope.skills.registerProvider(() => ({ name: provider,
        list: async () => [{ name, rank, provider, invocation, path: `/fixture/${provider}/SKILL.md`, description: 'fixture', source: 'custom' }],
        get: async () => { invoked++; throw new Error('diagnostics must not load skill bodies') },
      }))
    },
  })
  await register(ctx, 'global-best', 1)
  await register(local, 'local-first', 900)
  await register(local, 'local-next', 900)
  await register(local, 'secret-shadow', 1000, NAME, USER_ONLY)
  await register(other.ctx, 'outside-branch', 0)
  const first = await why(subject)
  assert.equal(first.winner.provider, 'local-first')
  assert.deepEqual(first.shadowed.map(x => [x.provider, x.reason]), [['local-next', 'provider_order'], ['global-best', 'nearer_scope']])
  assert.doesNotMatch(JSON.stringify(first), /secret-shadow|outside-branch/)
  assert.equal((await why(other.subject)).winner.provider, 'outside-branch')

  await register(local, 'visible-fallback', 2, 'blocked-probe')
  await register(local, 'hidden-winner', 1, 'blocked-probe', USER_ONLY)
  const blocked = await why(subject, 'blocked-probe')
  const missing = await why(subject, 'missing-probe')
  assert.equal(blocked.status, 'not_visible')
  assert.deepEqual(blocked, missing)
  assert.deepEqual(await why(subject, 'bad query'), { status: 'invalid_name', message: '请提供一个准确的技能名（例如 decompile-reversing），不要传关键词。' })
  assert.equal(invoked, 0)
})

test('不完整目录不误报未安装，提供者失败不泄露错误细节', async t => {
  const { ctx, agent, why } = await fixture(t)
  ctx.skills.registerProvider(() => ({
    name: 'broken-provider',
    list: async () => { throw new Error('fixture-sensitive-error') },
    get: async () => { throw new Error('not a body lookup') },
  }))
  const result = await why(agent().subject)
  assert.equal(result.status, 'incomplete')
  assert.doesNotMatch(JSON.stringify(result), /fixture-sensitive-error/)
})

test('新观测与宿主缓存不同时，不凭新候选编造覆盖原因', async t => {
  const { ctx, agent, why } = await fixture(t)
  const { subject } = agent()
  let path = '/fixture/current/SKILL.md'
  ctx.skills.registerProvider(() => ({ name: 'cache-probe',
    list: async () => [{ name: NAME, rank: 10, provider: 'cache-probe', path, description: 'cache', source: 'custom', invocation: BOTH }],
    get: async () => { throw new Error('not a body lookup') },
  }))
  await ctx.skills.snapshot({ scope: subject })
  path = '/fixture/uncommitted/SKILL.md'
  const report = await why(subject)
  assert.equal(report.winner.path, '/fixture/current/SKILL.md')
  assert.equal(report.complete, false)
  assert.equal(report.shadowed, undefined)
  assert.doesNotMatch(JSON.stringify(report), /uncommitted/)
})

test('作用域在查询中切换时不返回旧作用域来源', async t => {
  const { ctx, agent, why } = await fixture(t)
  const { createScope, bindScopeParent } = await runtime('@deepseek-ai/dsh-scope')
  const oldKey = {}, newKey = {}
  const old = createScope(ctx, oldKey).ctx
  createScope(ctx, newKey)
  const { subject, binding } = agent(undefined, oldKey)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  await old.plugin({ name: 'private-scope-probe', inject: ['skills'], apply(scoped) {
    scoped.skills.register({ name: NAME, path: '/fixture/old-scope/SKILL.md', description: 'fixture', source: 'runtime', content: 'BODY' })
  } })
  ctx.skills.registerProvider(() => ({ name: 'revision-barrier', list: async () => {
    entered.resolve()
    await resume.promise
    return []
  }, get: async () => undefined }))

  const report = why(subject)
  await entered.promise
  binding.rebind(newKey)
  resume.resolve()
  const first = await report
  assert.notEqual(first.winner?.path, '/fixture/old-scope/SKILL.md', '作用域切换后不得返回旧来源')
  assert.ok(['incomplete', 'not_visible'].includes(first.status), first.status)
  assert.equal((await why(subject)).status, 'not_visible')
})
