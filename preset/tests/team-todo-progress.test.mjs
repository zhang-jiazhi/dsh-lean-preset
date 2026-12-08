import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { test } from 'node:test'
import { apply, inject } from '../team-todo-progress.mjs'
import { composableTools, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, runtime, runtimeRoot } from './runtime-helper.mjs'

const RECORD = 'plugin:lean/team-todo-progress'
const todo = (content, status = 'in_progress') => ({ content, status })
const text = result => JSON.parse(result.content[0].text)

test('原生 Team 看板以任务隔离 Todo 进度，保留版本与完成快照，不向队友发通知', { timeout: 8_000 }, async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { default: Loader } = await runtime('@deepseek-ai/cordis-plugin-loader')
  const ctx = new Context()
  let dir
  t.after(async () => {
    await ctx.fiber.dispose()
    if (dir) await rm(dir, { recursive: true, force: true })
  })
  await ctx.plugin(Loader, { baseUrl: pathToFileURL(join(runtimeRoot, 'cordis.yml')).href })
  await mountAgentLoopTestDependencies(ctx)
  if (!composableTools(ctx.tools)) return t.skip('需要桌面版的原生 Team 看板')

  const roots = new Map()
  ctx.provide('subagents', {
    rootOf: agent => roots.get(agent) ?? agent,
    namesOf: agent => ({ self: agent.id }),
    resolveName: async (_agent, name) => name,
    listDescendants: async rootId => [...roots].flatMap(([agent, root]) => root.id === rootId
      ? [{ id: agent.id, kind: 'local', mode: 'continuable', path: agent.id }] : []),
  })
  dir = await mkdtemp(join(tmpdir(), 'lean-team-todo-'))
  ctx.provide('workingDirectory', { ensure: async () => dir, set: async () => {} })
  const persistence = await runtime('@deepseek-ai/dsh-session-persistence-jsonl')
  await ctx.plugin(persistence.default ?? persistence, { root: dir, compression: 'none' })
  const { default: Team } = await runtime('@deepseek-ai/dsh-agent-team')
  await ctx.plugin(Team, {})
  await ctx.plugin(await runtime('@deepseek-ai/dsh-tool-agent-team'), {})
  await ctx.plugin(await runtime('@deepseek-ai/dsh-tool-todo'), { allowParallelInProgress: true })
  const { createScope, bindScopeParent, scopeOf } = await runtime('@deepseek-ai/dsh-scope')
  const presetKey = {}
  const lean = createScope(ctx, presetKey).ctx.extend({ baseUrl: new URL('../lean.patch.yml', import.meta.url).href })
  await lean.plugin({ name: 'test-team-todo-progress', inject, apply }, {})
  const loop = await mountAgentLoopTestHarness(ctx)
  const inLean = async sessionId => (await ctx.agents.create({ sessionId,
    setup: fresh => { bindScopeParent(scopeOf(fresh), presetKey) },
  })).agent
  const lead = await inLean('lead-progress')
  const worker = await inLean('worker-progress')
  const peer = await inLean('peer-progress')
  const otherLead = await inLean('other-lead')
  const offPreset = await loop.create('not-lean')
  roots.set(worker, lead)
  roots.set(peer, lead)
  roots.set(offPreset, lead)
  await ctx.agentTeams.setEnabled(lead, true)
  await ctx.agentTeams.setEnabled(otherLead, true)

  let callId = 0
  const run = async (agent, name, args) => {
    const out = (await ctx.tools.execute({ agent, calls: [{ id: `progress-${++callId}`, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal })).results[0].result
    assert.equal(out.isError, false, JSON.stringify(out.content))
    return out
  }
  const createTask = (agent, subject) => run(agent, 'team_task_create', { subject, description: `Work on ${subject}` }).then(text)
  const getTask = (id, agent = lead) => run(agent, 'team_task_get', { task_id: id }).then(text)
  const changeTask = (agent, task, action, args = {}) => run(agent, 'team_task_update', {
    task_id: task.id, expected_revision: task.revision, action, ...args,
  }).then(text)
  const save = (agent, todos) => run(agent, 'todo_write', { todos })
  const records = () => lead.session.ownEvents().filter(event => event.type === RECORD)

  const a = await createTask(lead, 'worker task')
  const b = await createTask(lead, 'peer task')
  const isolated = await createTask(otherLead, 'separate Team')
  assert.equal(isolated.id, a.id, '不同看板会重复使用相同 task id')

  await save(worker, [todo('before claim')])
  const firstClaim = await changeTask(worker, a, 'claim')
  const secondClaim = await changeTask(peer, b, 'claim')
  assert.equal((await getTask(a.id)).todoProgress, undefined, '认领前的待办不应继承')
  await Promise.all([
    save(worker, [todo('inspect change', 'completed'), todo('write regression')]),
    save(peer, [todo('check provenance')]),
  ])
  const board = await run(lead, 'team_task_list', { limit: 1 })
  assert.equal(text(board).nextCursor, 1)
  assert.deepEqual(text(board).tasks[0].todoProgress.counts, { pending: 0, in_progress: 1, completed: 1 })
  assert.equal(text(board).tasks[0].todoProgress.current, 'write regression')
  assert.equal(text(board).tasks[0].revision, firstClaim.revision)
  assert.equal(board.value.tasks[0].todoProgress, undefined, '不修改原生业务值')
  assert.deepEqual((await getTask(a.id, peer)).todoProgress.items, [todo('inspect change', 'completed'), todo('write regression')])
  assert.deepEqual((await getTask(b.id)).todoProgress.items, [todo('check provenance')])
  assert.equal((await getTask(isolated.id, otherLead)).todoProgress, undefined)
  assert.equal(records().length, 2)
  assert.equal(lead.inbox.nextStep.length + lead.inbox.nextTurn.length, 0, 'Todo 镜像不触发主代理的新轮次')
  assert.equal((await getTask(a.id, offPreset)).todoProgress, undefined, '非 LEAN 调用仍返回原生结果')
  const offPresetTask = await createTask(lead, 'non-LEAN worker task')
  await changeTask(offPreset, offPresetTask, 'claim')
  await save(offPreset, [todo('outside LEAN')])
  assert.equal((await getTask(offPresetTask.id)).todoProgress, undefined)

  await ctx.agentTeams.setEnabled(lead, false)
  await save(peer, [todo('Team disabled')])
  await ctx.agentTeams.setEnabled(lead, true)
  assert.equal(records().length, 2)
  assert.equal((await getTask(b.id)).todoProgress.items[0].content, 'check provenance')

  await save(worker, [todo('inspect change', 'completed'), todo('write regression')])
  assert.equal(records().length, 2, '相同进度不追加重复记录')
  const another = await createTask(lead, 'worker second task')
  const anotherClaim = await changeTask(worker, another, 'claim')
  await save(worker, [todo('ambiguous')])
  assert.equal(records().length, 2, '多任务期间不猜测归属')
  assert.equal((await getTask(another.id)).todoProgress, undefined)
  await changeTask(worker, anotherClaim, 'release')

  const edited = await changeTask(lead, firstClaim, 'edit', { description: 'Updated scope notes' })
  assert.equal((await getTask(a.id)).todoProgress.current, undefined, '详情返回条目而非摘要字段')
  assert.equal((await getTask(a.id)).todoProgress.items[1].content, 'write regression')
  const completeList = [todo('inspect change', 'completed'), todo('write regression', 'completed')]
  await save(worker, completeList)
  const completed = await changeTask(worker, edited, 'complete')
  await save(worker, [todo('unrelated followup')])
  assert.deepEqual((await getTask(a.id)).todoProgress.items, completeList)
  const freshLogs = (await readdir(dir, { recursive: true })).filter(file => file.endsWith('.jsonl') && file.split('/').includes(lead.id))
  assert.ok(freshLogs.length, '应存在该 Team Lead 的原生 JSONL')
  const persisted = (await Promise.all(freshLogs.map(file => readFile(join(dir, file), 'utf8')))).join('\n')
  assert.match(persisted, /plugin:lean\/team-todo-progress/, '原生任务完成时已刷盘进度记录')
  await changeTask(lead, completed, 'reopen')
  assert.equal((await getTask(a.id)).todoProgress, undefined)
  const claimedAgain = await getTask(a.id)
  await changeTask(worker, claimedAgain, 'claim')
  assert.equal((await getTask(a.id)).todoProgress, undefined)

  await changeTask(lead, secondClaim, 'reassign', { owner: worker.id })
  assert.equal((await getTask(b.id)).todoProgress, undefined, '换人不继承原队友进度')
  await save(peer, [todo('former owner')])
  assert.equal((await getTask(b.id)).todoProgress, undefined)
})
