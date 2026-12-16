const EXACT_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const ORIGINAL = Symbol.for('cordis.original')
const MAX_SHADOWED = 12

const modelVisible = candidate => candidate?.invocation?.modelInvocable === true
const incomplete = () => ({ status: 'incomplete', message: '本次技能目录未完整确认，不能判断是否安装或在本会话可用。' })
const notVisible = () => ({ status: 'not_visible', message: '当前会话找不到可由模型调用的同名技能；这不等同于未安装。' })
const bounded = (text, max) => typeof text === 'string' && text.length > 0
  ? text.length > max ? `${text.slice(0, max - 1)}…` : text
  : undefined

const origin = skill => ({
  source: bounded(skill.source, 80), provider: bounded(skill.provider, 100), path: bounded(skill.path, 512),
})

function nativeView(skills, lookup) {
  let registry = skills
  const seen = new Set()
  while (registry?.[ORIGINAL]) {
    if (seen.has(registry)) return undefined
    seen.add(registry)
    registry = registry[ORIGINAL]
  }
  if (!registry || typeof registry !== 'object') return undefined
  const { layers, collectFresh, listLayerCandidates, revision } = registry
  // alpha.1 / alpha.3 适配边界。未知宿主退回公开目录，不猜路径和优先级。
  if (typeof collectFresh !== 'function' || typeof listLayerCandidates !== 'function'
    || !layers?.global || typeof layers.chainLayers !== 'function' || !Number.isSafeInteger(revision)) return undefined
  const chain = () => [layers.global, ...layers.chainLayers(lookup.scope)]
  const before = chain()
  const stable = () => {
    const after = chain()
    return registry.revision === revision && before.length === after.length && before.every((layer, i) => layer === after[i])
  }
  return { registry, collectFresh, listLayerCandidates, layers: before, stable }
}

/** 仅对诊断观察宿主合并，不替换服务方法、不调用正文加载，也不覆写目录缓存。 */
async function observeCandidates(view, name, lookup) {
  const { registry, collectFresh, listLayerCandidates, layers } = view
  const observed = new Map()
  const receiver = Object.create(registry, {
    listLayerCandidates: { value: async (layer, options) => {
      const result = await Reflect.apply(listLayerCandidates, registry, [layer, options])
      observed.set(layer, result.entries.filter(entry => entry.candidate.name === name))
      return result
    } },
  })
  const result = await Reflect.apply(collectFresh, receiver, [lookup])
  lookup.signal?.throwIfAborted()
  if (!(result?.entries instanceof Map) || typeof result.cacheable !== 'boolean'
    || observed.size !== layers.length || layers.some(layer => !observed.has(layer))) return undefined
  const winner = result.entries.get(name)
  if (winner && !observed.get(winner.layer)?.includes(winner)) return undefined
  return { winner, observed, layers, complete: result.cacheable }
}

function reasonOf(winner, row, layers) {
  if (layers.indexOf(winner.layer) > layers.indexOf(row.layer)) return ['nearer_scope', '同名候选来自更远的作用域层；更近的层先胜出。']
  if (winner.layer === row.layer) {
    if (winner.candidate.rank < row.candidate.rank) return ['rank', '同一作用域层内，rank 较小的候选优先。']
    if (winner.candidate.rank === row.candidate.rank) {
      if (winner.providerOrder < row.providerOrder) return ['provider_order', '同层且 rank 相同，按宿主提供者优先顺序决定。']
      if (winner.providerOrder === row.providerOrder && winner.localOrder < row.localOrder) {
        return ['candidate_order', '同一提供者返回的同层同 rank 候选，顺序靠前的优先。']
      }
    }
  }
  return ['native_selection', '宿主未选中该候选；此版本未能确认具体排序依据。']
}

const candidateOrigin = (row, layers) => ({
  ...origin(row.candidate),
  scope: row.layer === layers[0] ? 'global' : 'scoped',
  layer: layers.indexOf(row.layer),
  rank: row.candidate.rank,
})

/** 按 skill_search 的模型可调用边界报告来源；用户专用项与缺失项保持不可区分。 */
export async function explainSkill(skills, name, lookup, readCatalog, allowsModel) {
  if (name.length > 160 || !EXACT_NAME.test(name)) {
    return { status: 'invalid_name', message: '请提供一个准确的技能名（例如 decompile-reversing），不要传关键词。' }
  }
  let view, catalog
  try { view = nativeView(skills, lookup) } catch { lookup.signal?.throwIfAborted() }
  try { catalog = await readCatalog() } catch {
    lookup.signal?.throwIfAborted()
    return incomplete()
  }
  if (view && !view.stable()) return incomplete()
  const selected = catalog.skills.find(skill => skill.name === name)
  if (!selected || !allowsModel(selected, true)) return catalog.complete ? notVisible() : incomplete()

  // 用公开目录确认真实选中项（含缓存），避免把新观测冒充宿主当前选择。
  let trace
  if (view) {
    try { trace = await observeCandidates(view, name, lookup) } catch { lookup.signal?.throwIfAborted() }
    if (!view.stable()) return incomplete()
  }
  if (!trace) {
    return { status: 'visible', name, complete: catalog.complete, winner: origin(selected),
      message: '当前宿主只提供选中项；无法确认同名候选和覆盖原因。未加载技能正文。' }
  }
  const { winner, observed, layers } = trace
  if (!modelVisible(winner?.candidate)) return incomplete()
  if (['path', 'source', 'provider'].some(field => winner.candidate[field] !== selected[field])) {
    return { status: 'visible', name, complete: false, winner: origin(selected),
      message: '公开目录的选择与本次候选观测不一致；仅报告当前可见来源，不推断覆盖原因。' }
  }
  const complete = catalog.complete && trace.complete
  const shadows = [...layers].reverse().flatMap(layer => observed.get(layer))
    .filter(row => row !== winner && modelVisible(row.candidate))
  return {
    status: 'visible', name, complete, winner: candidateOrigin(winner, layers),
    shadowed: shadows.slice(0, MAX_SHADOWED).map(row => {
      const [reason, detail] = reasonOf(winner, row, layers)
      return { ...candidateOrigin(row, layers), reason, detail }
    }),
    ...(shadows.length > MAX_SHADOWED ? { omitted: shadows.length - MAX_SHADOWED } : {}),
    message: `${complete ? '当前会话选中该来源。' : '目录不完整，选中来源为本次可观察的暂定结果。'}layer 数字由全局（0）到离当前会话更近的层。未加载技能正文。`,
  }
}
