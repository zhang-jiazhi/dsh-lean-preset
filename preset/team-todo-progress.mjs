export const name = 'lean-team-todo-progress'
export const inject = ['loader', 'sessionData']

const RECORD = 'plugin:lean/team-todo-progress'
const TASK_ID = /^task-\d+$/
const MAX_ITEMS = 30
const MAX_TEXT = 240
const STATUSES = ['pending', 'in_progress', 'completed']

function snapshotOf(todos) {
  if (!Array.isArray(todos)) return undefined
  const counts = { pending: 0, in_progress: 0, completed: 0 }
  const items = []
  for (const item of todos) {
    if (!STATUSES.includes(item?.status) || typeof item?.content !== 'string') return undefined
    counts[item.status]++
    if (items.length < MAX_ITEMS) {
      const text = item.content.trim()
      items.push({ content: text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT - 1).toWellFormed()}…`, status: item.status })
    }
  }
  return { counts, items, omitted: todos.length - items.length }
}

function stateDefinition(z) {
  const counter = z.number().int().nonnegative()
  const snapshot = z.object({
    counts: z.object({ pending: counter, in_progress: counter, completed: counter }),
    items: z.array(z.object({ content: z.string().max(MAX_TEXT), status: z.enum(STATUSES) })).max(MAX_ITEMS),
    omitted: counter,
  })
  const update = z.object({ taskId: z.string().regex(TASK_ID), owner: z.string(), epoch: counter, sourceSeq: counter, snapshot })
  const progress = update.extend({ updatedAt: counter })
  const taskSchema = z.object({ owner: z.string(), revision: counter, epoch: counter,
    status: z.enum(['in_progress', 'completed']), progress: progress.optional() })
  return {
    key: 'leanTeamTodoProgress', stateVersion: 1,
    stateSchema: z.object({ root: z.string(), from: counter, tasks: z.record(z.string().regex(TASK_ID), taskSchema) }),
    init: (header, from) => ({ root: header.id, from, tasks: {} }),
    apply(state, event) {
      if (event.seq < state.from) return state
      if (event.type === 'team/task' && event.data?.teamId === state.root && event.data.version === 2) {
        const task = event.data.task
        if (typeof task?.id !== 'string' || !TASK_ID.test(task.id) || !Number.isSafeInteger(task.revision)) return state
        const prior = state.tasks[task.id]
        if (!['in_progress', 'completed'].includes(task.status) || typeof task.ownerId !== 'string') {
          if (!prior) return state
          const tasks = { ...state.tasks }
          delete tasks[task.id]
          return { ...state, tasks }
        }
        // 同一任期的描述/CAS 修改与完成不丢进度；释放、重领或换人开启新任期。
        const same = prior?.owner === task.ownerId && !(prior.status === 'completed' && task.status === 'in_progress')
        const binding = { owner: task.ownerId, revision: task.revision, status: task.status, epoch: same ? prior.epoch : event.seq }
        if (same && prior.progress) binding.progress = prior.progress
        return { ...state, tasks: { ...state.tasks, [task.id]: binding } }
      }
      if (event.type !== RECORD || event.ignorable !== true) return state
      const parsed = update.safeParse(event.data)
      if (!parsed.success) return state
      const value = parsed.data
      const task = state.tasks[value.taskId]
      if (task?.status !== 'in_progress' || task.owner !== value.owner || task.epoch !== value.epoch
        || (task.progress?.sourceSeq ?? -1) >= value.sourceSeq) return state
      return { ...state, tasks: { ...state.tasks, [value.taskId]: { ...task, progress: { ...value, updatedAt: event.time } } } }
    },
  }
}

function activeTask(state, owner) {
  let active
  for (const [id, task] of Object.entries(state.tasks)) {
    if (task.owner !== owner || task.status !== 'in_progress') continue
    if (active) return undefined
    active = { id, ...task }
  }
  return active
}

export async function apply(ctx) {
  let loader = ctx.get('loader')
  while (loader?.[Symbol.for('cordis.original')]) loader = loader[Symbol.for('cordis.original')]
  let appendPluginRecord, z
  try {
    // 20261205-a4：0.2.3-alpha.4 把会话实现从 dsh-session 拆到 dsh-session-store
    // （dsh-session 退化为纯类型/校验包，appendPluginRecord 已不在其中）。两个包名都试，
    // 先 store（alpha.4+）后 session（alpha.3 及更早），按能力探测而不是版本号。
    for (const pkg of ['@deepseek-ai/dsh-session-store', '@deepseek-ai/dsh-session']) {
      try {
        const mod = await loader.import(pkg)
        if (typeof mod?.appendPluginRecord === 'function') {
          appendPluginRecord = mod.appendPluginRecord
          break
        }
      } catch {
        // 该版本没有这个包，继续试下一个候选。
      }
    }
    if (typeof appendPluginRecord !== 'function') return
    z = (await loader.import('zod')).z
  } catch {
    ctx.logger?.warn?.(`${name}: host SDK unavailable; native Team board is unchanged`)
    return
  }
  if (!z) return
  // 仅宿主读取，无客户端 wire 视图；由 SessionData 管理状态及持久缓存。
  const stateHandle = await ctx.sessionData.register(stateDefinition(z))
  let live = true
  let warned = false
  ctx.effect(() => () => { live = false })
  const teamOf = agent => {
    if (!agent) return undefined
    const get = key => agent.ctx?.get?.(key) ?? ctx.get(key)
    const board = get('agentTeams')
    const subagents = get('subagents')
    try {
      if (!board?.isEnabled?.(agent)) return undefined
      const root = subagents?.rootOf?.(agent)
      if (root?.session) return { board, root }
    } catch {
      // 分离恢复的子代理不一定仍拥有可写看板。
    }
  }

  ctx.on('session/event', (session, event) => {
    if (event.type !== 'todo/write' || !session.isOwnSeq(event.seq)) return
    const agents = ctx.get('agents')
    const agent = agents?.get?.(session.id)
    if (agent?.session !== session) return
    const team = teamOf(agent)
    if (!team || team.root === agent) return
    const { board, root } = team
    try {
      const current = activeTask(stateHandle.stateOf(root.session), agent.id)
      if (!current) return
      const snapshot = snapshotOf(event.data?.todos)
      if (!snapshot) return
      queueMicrotask(() => {
        if (!live || agents.get(session.id) !== agent || teamOf(agent)?.root !== root) return
        try {
          // 脱离源事件的发布栈；若期间改派、释放或增加了另一个任务，则不写。
          const latest = activeTask(stateHandle.stateOf(root.session), agent.id)
          if (latest?.id !== current.id || latest.epoch !== current.epoch) return
          if ((latest.progress?.sourceSeq ?? -1) >= event.seq) return
          if (JSON.stringify(latest.progress?.snapshot) === JSON.stringify(snapshot)) return
          const native = board.getTask(agent, latest.id)
          if (native.ownerId !== agent.id || native.revision !== latest.revision || native.status !== 'in_progress') return
          appendPluginRecord(root.session, RECORD, { taskId: current.id, owner: agent.id, epoch: latest.epoch, sourceSeq: event.seq, snapshot })
        } catch { warn() }
      })
    } catch { warn() }
  })

  function warn() {
    if (warned) return
    warned = true
    ctx.logger?.warn?.(`${name}: could not project Team todo progress; native task state is unchanged`)
  }

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    const detail = exec.name === 'team_task_get'
    if ((!detail && exec.name !== 'team_task_list') || decision?.kind !== 'accept' || result.isError
      || Object.hasOwn(decision, 'value')) return decision
    const team = teamOf(exec.agent)
    if (!team) return decision
    const value = result.value
    const content = decision.content ?? result.content
    // 只装饰宿主原生 JSON 文本，不改严格 schema 下的 value，也不覆盖下游改写。
    if (!value || content?.length !== 1 || content[0].type !== 'text' || content[0].text !== JSON.stringify(value)) return decision
    const rows = detail ? [value] : value.tasks
    if (!Array.isArray(rows)) return decision
    try {
      const state = stateHandle.stateOf(team.root.session)
      const decorated = rows.map(row => {
        const task = state.tasks[row.id]
        const p = task?.progress
        if (!p || task.revision !== row.revision || task.status !== row.status) return row
        const { counts, items, omitted } = p.snapshot
        const current = items.find(item => item.status === 'in_progress')?.content
        return { ...row, todoProgress: { counts, updatedAt: p.updatedAt,
          ...(detail ? { items, omitted } : current ? { current } : {}) } }
      })
      if (decorated.every((row, i) => row === rows[i])) return decision
      return { ...decision, content: [{ type: 'text', text: JSON.stringify(detail ? decorated[0] : { ...value, tasks: decorated }) }] }
    } catch {
      warn()
      return decision
    }
  })
}
