/**
 * Stable single-entry capability gateway for the LEAN preset (2026-10-29).
 *
 * The model sees one `tool_gateway` schema plus the fixed resident core. Every
 * on-demand tool (MCP/browser/skill/memory/subagent/…) is hidden from
 * `request.tools`, so discovering or calling a capability never changes the request
 * prefix. The gateway resolves a private catalog and delegates through the
 * public `ctx.tools.execute()` pipeline, preserving pre-execute policy,
 * approval, guards and post-execute handling.
 *
 * Deliberately dependency-free: preset-local modules can only resolve relative
 * files, so the definition is hand-built instead of importing `defineTool`.
 */

export const name = 'tool-gateway'

/** The tool registry must exist before this tool can register. */
export const inject = ['tools']

import { isGatewayEligible } from './gateway-policy.mjs?release=20261106-fixes'
import { projectReaStatus } from './rea-status-output.mjs?release=20261110-scoped2'
import { prepareToolRegistry, toolRegistryView, executeGatewayTools } from './tool-registry-compat.mjs'
import { describeToolExamples } from './tool-call-examples.mjs?release=20261214-fix4'

const GATEWAY_NAME = 'tool_gateway'
const MAX_LIST = 80
const MAX_SEARCH = 25
const MAX_LIST_CHARS = 5000
const MAX_SEARCH_CHARS = 3000
const MAX_DESCRIPTION = 180
/**
 * Names that stay gateway-reachable even when nothing marked them hidden.
 *
 * `skill_search` is the lean-local on-demand discovery tool: it is neither
 * resident nor part of another plugin's hidden catalog, so without this entry it
 * would fall into `direct` and be unreachable.
 *
 * `skill_load` is deliberately NOT here. The preset makes it resident
 * (`bootstrapTools`/`residentTools`/`subagentResidentTools`), so a permanent
 * entry advertised a tool the model could already call and contradicted the
 * gateway's own "resident tools are not gateway tools" rule. Admission for
 * hidden agents is unchanged: when an agent really lacks it, tool-bootstrap
 * marks it hidden and it is catalogued like any other marked tool.
 */
const GATEWAY_ALWAYS = new Set(['skill_search'])

const textOf = (value) => (typeof value === 'string' ? value : '')

const clip = (value, limit = MAX_DESCRIPTION) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length <= limit ? text : `${text.slice(0, limit - 3)}...`
}

/** Eligibility describes LEAN hiding, not admission by the current Agent scope. */
/** 主会话已派生过子代理时，允许经网关调用 send_message 给运行中/已结算子代理续聊，同时不改顶层工具列表以保住 KV 缓存。 */
const hasSessionSubagent = (agent) => {
  const session = agent?.session
  if (!session || typeof session.ownEvents !== 'function') return false
  for (const event of session.ownEvents()) {
    const type = event?.type
    const data = event?.data
    // 0.3.0-rc.2 父会话派生子代理写入 `subagent/catalog`（不写 `subagent/descriptor`，后者仅在子会话出现）。
    if (type === 'subagent/catalog') return true
    if (type === 'tool/call' && (data?.name === 'subagent' || data?.name === 'subagent_fork')) return true
    if (type === 'user/message' && data?.source?.kind === 'subagent-settled') return true
  }
  return false
}

const isDirectVisible = (ctx, name, agent, view) => {
  const requestTools = agent?.session?.requestHeader?.()?.tools
  if (Array.isArray(requestTools)) return requestTools.some(tool => tool?.name === name)
  if (typeof ctx?.tools?.get === 'function') {
    try { return ctx.tools.get(name, agent) !== undefined } catch { /* fall back */ }
  }
  return view?.visible instanceof Map && view.visible.has(name)
}

const allowSubagentSendMessage = (ctx, name, agent, view) => name === 'send_message'
  && hasSessionSubagent(agent)
  && !isDirectVisible(ctx, name, agent, view)

const makeEligibleRegistration = (ctx, view) => (name, registration, agent) => registration !== undefined
  && registration.when === undefined
  && (isGatewayEligible(registration.definition, agent) || GATEWAY_ALWAYS.has(name) || allowSubagentSendMessage(ctx, name, agent, view))

/** Never merge a global fallback over restrictions or a conditional scoped shadow. */
const catalogFor = (ctx, agent) => {
  const definitions = new Map()
  const admissions = new Map()
  const direct = new Set()
  const conditional = new Set()
  const view = toolRegistryView(ctx.tools, agent)
  const registrations = view.registrations
  if (!(registrations instanceof Map)) throw new Error('tool registry does not expose effective registrations')
  const requestTools = agent?.session?.requestHeader?.()?.tools
  for (const [name, registration] of registrations) {
    if (name === GATEWAY_NAME) continue
    // Conditions belong to this registration, not a shared definition object.
    // 先于 direct 分类：条件不成立的今天不可用，不代表永久不可用（可能下轮就恢复）。
    if (registration.when !== undefined) {
      conditional.add(name)
      continue
    }
    if (!isGatewayEligible(registration.definition, agent) && !GATEWAY_ALWAYS.has(name) && !allowSubagentSendMessage(ctx, name, agent, view)) {
      direct.add(name)
      continue
    }
    definitions.set(name, registration.definition)
    admissions.set(name, { registration, definition: registration.definition })
  }
  const visible = Array.isArray(requestTools)
    ? new Set(requestTools.map(tool => tool?.name).filter(name => typeof name === 'string'))
    : new Set(view.visible instanceof Map ? [...view.visible.keys()].filter(name => direct.has(name)) : [])
  return { definitions, admissions, direct, conditional, visible, view }
}

// 兼容只返回 content/value 的旧执行器，但不能把空对象或矛盾的错误标记当成功。
const canonical = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && (value.isError === true || (
    (value.isError === false || value.isError === undefined) && value.error === undefined
    && (Array.isArray(value.content) || value.value !== undefined)
  ))

// 单项、批量、部分提交共用一套对账。打断后不能按位置推断，重复 ID 没有唯一结论。
function orderedReceipts(calls, entries, interruption) {
  const rows = Array.isArray(entries) ? entries : []
  if (interruption === undefined && rows.length === calls.length && rows.every(row => row?.callId === undefined)) return rows
  const keyed = new Map()
  for (const row of rows) {
    if (typeof row?.callId !== 'string') continue
    keyed.set(row.callId, keyed.has(row.callId) ? undefined : row)
  }
  return calls.map(({ id }) => keyed.get(id) ?? { unknownReason: keyed.has(id) ? 'duplicate call ID' : interruption })
}

const canonicalResultAt = (settled, index) => {
  const entry = Array.isArray(settled?.results) ? settled.results[index] : undefined
  const result = entry?.result
  if (!canonical(result)) {
    throw new Error(`tool result protocol error: missing canonical results[${index}].result; outcome unknown — inspect before retrying${entry?.unknownReason ? ` (${entry.unknownReason})` : ''}`)
  }
  return result
}

/** Keep recovery guidance appended by the inner pipeline, not just its error summary. */
const innerFailureText = (result) => {
  const message = textOf(result.error?.message)
  const details = (Array.isArray(result.content) ? result.content : [])
    .filter(block => block?.type === 'text')
    .map(block => textOf(block.text))
    .filter(text => text.length > 0 && text !== message && text !== `Error: ${message}`)
  return [message, ...details].filter(Boolean).join('\n') || 'tool failed'
}

/** Preserve the hidden tool's canonical content, including image/file blocks. */
const gatewayOutcomes = new WeakMap()
const resultValue = (settled, toolName = 'single', exec = undefined) => {
  let result
  try {
    result = canonicalResultAt(settled, 0)
  } catch (error) {
    const statuses = [{ index: 0, name: toolName, status: 'error', outcome: 'unknown', message: error.message }]
    if (exec && gatewayOutcomes.has(exec)) {
      gatewayOutcomes.set(exec, { statuses, errorInfo: { name: 'GatewayProtocolError', code: 'LEAN_GATEWAY_UNKNOWN_OUTCOME' } })
    }
    throw error
  }
  if (result.isError === true) {
    const error = new Error(innerFailureText(result))
    const code = result.error?.info?.code ?? result.error?.code
    if (code !== undefined) error.code = code
    if (result.error?.info !== undefined) error.info = result.error.info
    const statuses = [{
      index: 0,
      name: toolName,
      status: 'error',
      message: error.message,
      ...(code === 'ABORTED_BEFORE_DISPATCH' ? { outcome: 'not_started' } : code === 'ABORTED' ? { outcome: 'unknown' } : {}),
    }]
    error.details = { gatewayCalls: statuses }
    if (exec && gatewayOutcomes.has(exec)) {
      const errorInfo = result.error?.info ?? (code !== undefined
        ? { name: code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH' ? 'AbortError' : 'Error', code }
        : undefined)
      gatewayOutcomes.set(exec, { statuses, errorInfo })
    }
    throw error
  }
  if (exec && gatewayOutcomes.has(exec)) {
    gatewayOutcomes.set(exec, { statuses: [{ index: 0, name: toolName, status: 'ok' }] })
  }
  const content = Array.isArray(result.content) ? result.content : undefined
  const text = (content ?? [])
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
  if (content !== undefined && content.length > 0) return {
    content,
    ...(text.length > 0 ? { text } : {}),
    ...(result.value !== undefined ? { data: result.value } : {}),
  }
  if (result.value !== undefined) return { text: JSON.stringify(result.value, null, 2), data: result.value }
  return { text: '(tool completed with no output)' }
}

/**
 * Batch form of `action="call"` (2026-11-01, from dsh-superagent's
 * `orchestrator_route`, which takes 1–20 decisions in one call): one gateway
 * call delegates several hidden tools to the host batch executor and labels each result.
 *
 * Preflight covers the mistakes that would otherwise strand a half-run batch:
 * every name must resolve, every input must be an object, and every required
 * property must be present — a typo in the second item never leaves the first
 * executed. Full JSON-Schema validation (types/ranges) still happens inside
 * each tool, so a type error in a later item is reported as a partial failure,
 * not as an untouched batch; the call is not atomic.
 *
 * Execution defaults to serial. Explicit parallel batches let the host overlap
 * only concurrency-safe targets while keeping exclusive calls in order.
 *
 * The old version concatenated text only, so an image result (screenshot,
 * read_image) disappeared and a mixed batch reported uniform success. Each item
 * now keeps its ORIGINAL content blocks; a failure is labeled in place, and a
 * partly failed batch leads with an explicit "BATCH PARTIAL FAILURE" line. When
 * every item failed there is no content worth keeping, so the call throws and
 * error statistics see a real failure instead of a success text.
 */
const batchResult = (settled, names, exec) => {
  const content = []
  const sections = []
  const data = []
  const failed = []
  const statuses = []
  for (let index = 0; index < names.length; index += 1) {
    const name = names[index]
    const label = `## ${name}`
    let result
    try {
      result = canonicalResultAt(settled, index)
    } catch (error) {
      const message = error.message
      const body = `ERROR: ${message}`
      failed.push({ name, message, outcome: 'unknown' })
      statuses.push({ index, name, status: 'error', outcome: 'unknown', message })
      content.push({ type: 'text', text: `${label}\n${body}` })
      sections.push(`${label}\n${body}`)
      continue
    }
    if (result.isError === true) {
      const message = innerFailureText(result)
      const code = result.error?.info?.code ?? result.error?.code
      const extra = code === 'ABORTED_BEFORE_DISPATCH' ? { outcome: 'not_started' } : code === 'ABORTED' ? { outcome: 'unknown' } : {}
      failed.push({ name, message, ...extra })
      statuses.push({ index, name, status: 'error', message, ...extra })
      content.push({ type: 'text', text: `${label}\nERROR: ${message}` })
      sections.push(`${label}\nERROR: ${message}`)
      continue
    }
    statuses.push({ index, name, status: 'ok' })
    if (result.value !== undefined) data.push({ index, name, value: result.value })
    const blocks = Array.isArray(result.content) ? result.content : []
    const text = blocks
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
    content.push({ type: 'text', text: label })
    if (blocks.length > 0) content.push(...blocks)
    const body = text
      || (result.value !== undefined
        ? JSON.stringify(result.value)
        : blocks.some((block) => block?.type !== 'text') ? '(non-text result)' : '(no output)')
    if (blocks.length === 0) content.push({ type: 'text', text: body })
    sections.push(`${label}\n${body}`)
  }
  if (exec && gatewayOutcomes.has(exec)) {
    gatewayOutcomes.set(exec, {
      statuses,
      errorInfo: failed.length === names.length ? { name: 'GatewayBatchError', code: 'LEAN_GATEWAY_BATCH_FAILED' } : undefined,
    })
  }
  if (failed.length === names.length) {
    throw Object.assign(new Error(`batch failed: all ${names.length} call(s) failed — ${failed.map(item => `${item.name}: ${item.message}${item.outcome ? ` [${item.outcome}]` : ''}`).join('; ')}`), {
      code: 'LEAN_GATEWAY_BATCH_FAILED', details: { gatewayCalls: statuses },
    })
  }
  if (failed.length === 0) return {
    text: sections.join('\n\n'),
    content,
    statuses,
    ...(data.length > 0 ? { data } : {}),
  }
  const retryHint = failed.some(item => item.outcome === 'unknown')
    ? 'Some items have outcome unknown — inspect their effects before retrying. Retry only failures verified safe to repeat.'
    : 'Failed items are labeled ERROR above; retry only failures verified safe to repeat.'
  const summary = `BATCH PARTIAL FAILURE: ${failed.length}/${names.length} calls failed (${failed.map((item) => item.name).join(', ')}). ${retryHint}`
  return {
    content: [{ type: 'text', text: summary }, ...content],
    text: `${summary}\n\n${sections.join('\n\n')}`,
    statuses,
    ...(data.length > 0 ? { data } : {}),
  }
}

/** Build a compact inline parameter hint like `[args: query*, limit?]` after `: ` so tool names stay clean. */
const compactSignature = (definition) => {
  const schema = definition?.parameters
  const props = schema && typeof schema === 'object' && schema.properties && typeof schema.properties === 'object'
    ? schema.properties
    : null
  if (!props) return ''
  const keys = Object.keys(props)
  if (keys.length === 0) return ''
  const required = new Set(Array.isArray(schema.required) ? schema.required : [])
  const ordered = [
    ...keys.filter(k => required.has(k)),
    ...keys.filter(k => !required.has(k)),
  ]
  const parts = []
  let chars = 0
  for (const key of ordered) {
    if (parts.length >= 6) break
    const token = required.has(key) ? `${key}*` : `${key}?`
    if (parts.length > 0 && chars + token.length + 2 > 72) break
    parts.push(token)
    chars += token.length + 2
  }
  const rest = ordered.length - parts.length
  if (rest > 0) parts.push(`+${rest}`)
  return `[args: ${parts.join(', ')}] `
}

const collectLines = (entries, limit, budget, { includeSignature = false } = {}) => {
  const lines = []
  let chars = 0
  for (const [toolName, definition] of entries) {
    if (lines.length >= limit) break
    const sig = includeSignature ? compactSignature(definition) : ''
    const line = `- ${toolName}: ${sig}${clip(definition?.description)}`
    if (lines.length > 0 && chars + line.length > budget) break
    lines.push(line)
    chars += line.length + 1
  }
  return { lines, shown: lines.length, omitted: Math.max(0, entries.length - lines.length) }
}

/** Paged listing: the char budget alone must never make the catalog unreachable. */
const listText = (definitions, offset = 0) => {
  const entries = [...definitions.entries()].sort(([a], [b]) => a.localeCompare(b))
  const total = entries.length
  if (total === 0) return 'No gateway-eligible tools registered.'
  const start = Math.min(Math.max(0, Math.trunc(offset) || 0), total)
  // An offset past the end must not print "278-277 of 277".
  if (start === total && total > 0) return `End of list: ${total} gateway tools. Call list without offset to start over.`
  const { lines, shown } = collectLines(entries.slice(start), MAX_LIST, MAX_LIST_CHARS)
  const end = start + shown
  const out = [`gateway tools ${start + 1}-${end} of ${total}`]
  out.push(...lines)
  if (end < total) out.push(`... (${total - end} more; call list with offset=${end})`)
  return out.join('\n')
}

/** Score one tool for a set of terms. Any term may match; name hits weigh most. */
const scoreTool = (toolName, definition, terms) => {
  const name = toolName.toLowerCase()
  const description = String(definition?.description ?? '').toLowerCase()
  let score = 0
  for (const term of terms) {
    const inName = name.includes(term)
    if (inName) {
      score += 3
      if (name === term) score += 6
      continue
    }
    if (description.includes(term)) score += 1
  }
  return score
}

// 常见中文能力词映射到工具名与描述使用的英文词；不猜测含义模糊的词。
const SEARCH_CJK_ALIASES = [
  ['浏览器', 'browser'], ['网页', 'web'], ['联网', 'web'], ['搜索', 'search'],
  ['桌面', 'desktop'], ['截图', 'screenshot'], ['屏幕', 'screen'], ['点击', 'click'],
  ['子代理', 'subagent'], ['委派', 'subagent'], ['后台', 'background'],
  ['记忆', 'memory'], ['技能', 'skill'], ['终端', 'terminal'], ['鼠标', 'mouse'],
  ['键盘', 'keyboard'], ['剪贴板', 'clipboard'], ['窗口', 'window'],
  ['待办', 'todo'], ['看图', 'image'], ['图片', 'image'], ['表格', 'spreadsheet'],
  ['仓库', 'github'], ['提交', 'commit'], ['议题', 'issue'], ['审查', 'review'],
  ['工作流', 'workflow'], ['目标', 'goal'], ['插件', 'plugin'], ['注入', 'inject'], ['配置', 'config'],
  ['批量', 'batch'], ['抓取', 'fetch'], ['读取', 'read'], ['检索', 'search'], ['新闻', 'news'],
  ['翻译', 'translate'], ['历史', 'history'], ['会话', 'session'], ['文档', 'document'],
  ['漏洞', 'cve'], ['行情', 'quote'], ['依赖', 'depend'], ['协议', 'protocol'],
].sort((a, b) => b[0].length - a[0].length)

const expandSearchTerm = (token) => {
  let rest = token
  const terms = []
  while (rest.length > 0) {
    let best = null
    for (const [alias, replacement] of SEARCH_CJK_ALIASES) {
      const index = rest.indexOf(alias)
      if (index < 0) continue
      if (best === null || index < best.index || (index === best.index && alias.length > best.alias.length)) {
        best = { alias, replacement, index }
      }
    }
    if (best === null) {
      terms.push(rest)
      break
    }
    if (best.index > 0) terms.push(rest.slice(0, best.index))
    terms.push(best.replacement)
    rest = rest.slice(best.index + best.alias.length)
  }
  return terms
}

/** 逗号分隔候选组、空格保留概念；连续中文别名先展开成英文搜索词。 */
const queryGroups = (query) => query.toLowerCase().split(',')
  .map(group => group.split(/\s+/).flatMap(expandSearchTerm).filter(Boolean))
  .filter(group => group.length > 0)

/** A standalone index-style family (`timeline_*`) is a literal name prefix, not a glob. */
const namePrefixFor = terms => terms.length === 1 && /^[a-z0-9_.-]+\*$/.test(terms[0]) ? terms[0].slice(0, -1) : null

/**
 * Directly visible tools a zero-result query was reaching for. Observed real
 * sessions searched for resident/Team tools (`list_agents`, `send_message`,
 * `team agents`) that the gateway can never serve, then abandoned the gateway
 * entirely; naming them turns that dead end into one direct call.
 */
const directHitsFor = (direct, groups) => {
  const hits = new Set()
  for (const terms of groups) {
    const prefix = namePrefixFor(terms)
    if (prefix !== null) {
      for (const name of direct) if (name.toLowerCase().startsWith(prefix)) hits.add(name)
      continue
    }
    for (const term of terms) {
      if (direct.has(term)) {
        hits.add(term)
        continue
      }
      for (const name of direct) {
        if (name.startsWith(`${term}_`) || (term.length >= 4 && name.includes(term))) hits.add(name)
      }
    }
  }
  return [...hits].sort()
}

/** Conditional names that the query was reaching for (`web_search`, …). */
const conditionalHitsFor = (conditional, groups) => {
  return [...conditional].filter(name => {
    const lower = name.toLowerCase()
    return groups.some(terms => {
      const prefix = namePrefixFor(terms)
      return prefix === null ? terms.some(term => lower.includes(term)) : lower.startsWith(prefix)
    })
  }).sort().slice(0, 3)
}

const isTodoSearchQuery = groups => groups.length > 0 && groups.every(terms =>
  terms.length > 0 && terms.every(term => term === 'todo' || term === 'todo_write'))

const taskTrackingHint = (query, visible, available) => {
  const taskTools = [...TIMELINE_TOOLS, 'todo_write']
  const direct = taskTools.filter(name => visible.has(name))
  if (direct.length > 0) {
    return `No gateway-eligible timeline tools match "${query}". ${direct.join(', ')} ${direct.length === 1 ? 'is' : 'are'} already visible in your tool list — call ${direct.length === 1 ? 'it' : 'them'} directly.`
  }
  const gateway = taskTools.filter(name => available.has(name))
  if (gateway.length > 0) {
    return `No timeline-specific tool matches "${query}". Task-tracking tool(s) ${gateway.join(', ')} are available through the gateway; search for the exact name.`
  }
  return `No task-tracking tool is exposed in this session/scope for "${query}". Do not retry the gateway; state progress in your reply or record it in a project file.`
}

/** A failed search still has to end in a usable next step. */
const noMatchText = (direct, query, groups, conditional = new Set(), visible = new Set(), available = new Set()) => {
  const gated = conditionalHitsFor(conditional, groups)
  if (gated.length > 0) {
    const names = gated.map(name => `"${name}"`).join(', ')
    const verb = gated.length === 1 ? 'is' : 'are'
    return `No gateway-eligible tools match "${query}". ${names} ${verb} conditionally registered and cannot be called through the gateway — ${gated.length === 1 ? 'it appears' : 'they appear'} in your tool list only when ${gated.length === 1 ? 'its' : 'their'} condition holds.`
  }
  const hits = [...new Set([...directHitsFor(direct, groups), ...directHitsFor(visible, groups)])]
  // Registrations are not the resolved turn catalog. In particular a Team
  // registration remains known after an explicit "no Team" instruction.
  const team = new Set(hits.filter(name => TEAM_TOOLS.has(name)))
  for (const term of groups.flat()) if (TEAM_TOOLS.has(term)) team.add(term)
  const resident = hits.filter(name => !TEAM_TOOLS.has(name))
  if (resident.length === 0 && team.size === 0) {
    if (isTimelineSearchQuery(groups) || isTodoSearchQuery(groups)) {
      return taskTrackingHint(query, visible, available)
    }
    return `No gateway-eligible tools match "${query}". Try list.`
  }
  const out = [`No gateway-eligible tools match "${query}".`]
  const visibleResident = resident.filter(name => visible.has(name))
  const unexposedResident = resident.filter(name => !visible.has(name))
  if (visibleResident.length > 0) {
    const shown = visibleResident.slice(0, 6).join(', ')
    const rest = visibleResident.length > 6 ? ` (+${visibleResident.length - 6} more)` : ''
    const verb = visibleResident.length === 1 ? 'is' : 'are'
    out.push(`${shown}${rest} ${verb} already visible in your tool list — call ${visibleResident.length === 1 ? 'it' : 'them'} directly instead of using the gateway.`)
  }
  for (const toolName of [...unexposedResident, ...team].slice(0, 3)) out.push(directToolText(toolName, visible))
  return out.join(' ')
}

/** Prefer all-term matches for phrases, while keeping OR fallback for name lists. */
const TIMELINE_QUERY_MODIFIERS = /^(?:task|tasks|tree|trees|pull|read|reply|plan|goal|goals)$/
const isTimelineSearchQuery = (groups) => groups.length > 0 && groups.every(terms =>
  terms.some(term => TIMELINE_TOOLS.has(term) || term === 'timeline' || term === 'timeline_*' || term.startsWith('timeline_'))
  && terms.every(term => TIMELINE_TOOLS.has(term) || term === 'timeline' || term === 'timeline_*' || term.startsWith('timeline_') || TIMELINE_QUERY_MODIFIERS.test(term)))

const searchText = (definitions, query, direct, conditional = new Set(), visible = new Set()) => {
  const groups = queryGroups(query)
  const available = new Set(definitions.keys())
  // Exact Team names are routing intent, not descriptive search terms. Native
  // subagent descriptions mention send_message; returning that delegate for a
  // send_message query would send an ordinary child back into a waiting loop.
  if (groups.length === 1) {
    const terms = groups[0]
    if (terms.length === 1 && visible.has(terms[0])) return directToolText(terms[0], visible)
    if (terms.length === 1 && terms[0] === 'todo_write' && !available.has('todo_write')) {
      return noMatchText(direct, query, groups, conditional, visible, available)
    }
    if (terms.join(' ') === 'wait agent') return noMatchText(direct, query, [['wait_agent']], conditional, visible, available)
    if (terms.every(term => TEAM_TOOLS.has(term) && !available.has(term))) return noMatchText(direct, query, groups, conditional, visible, available)
    const ordinaryWait = terms.includes('subagent') && terms.includes('wait') && (terms.includes('result') || terms.includes('status'))
    const namedCapability = [...definitions.keys()].some(name => terms.every(term => name.toLowerCase().includes(term)))
    if (ordinaryWait && !namedCapability) return ORDINARY_WAIT_HINT
  }
  const hasTimeline = [...definitions.keys()].some(name => TIMELINE_TOOLS.has(name) || name.startsWith('timeline_'))
  if (!hasTimeline && isTimelineSearchQuery(groups)) {
    return taskTrackingHint(query, visible, available)
  }
  const selected = new Map()
  for (const terms of groups) {
    const prefix = namePrefixFor(terms)
    const matches = []
    const strict = []
    const nameMatches = []
    for (const [toolName, definition] of definitions.entries()) {
      const name = toolName.toLowerCase()
      if (prefix !== null) {
        if (name.startsWith(prefix) && (selected.get(toolName)?.score ?? 0) < 3) {
          selected.set(toolName, { toolName, definition, score: 3 })
        }
        continue
      }
      const score = scoreTool(toolName, definition, terms)
      if (score === 0) continue
      const description = String(definition?.description ?? '').toLowerCase()
      const allNameTermsMatch = terms.every(term => name.includes(term))
      const allTermsMatch = allNameTermsMatch || terms.every(term => description.includes(term) || name.includes(term))
      const item = { toolName, definition, score }
      matches.push(item)
      if (allTermsMatch) strict.push(item)
      if (allNameTermsMatch) nameMatches.push(item)
    }
    // If the query names tools directly, do not include other tools whose
    // descriptions merely mention those names (for example memory_get mentions
    // memory_list in its own usage guidance).
    const preferred = nameMatches.length > 0 ? nameMatches : strict.length > 0 ? strict : matches
    for (const item of preferred) {
      const previous = selected.get(item.toolName)
      if (previous === undefined || item.score > previous.score) selected.set(item.toolName, item)
    }
    // One incidental all-term description match must not hide real name matches:
    // "web search" listed only deepseek_fetch (description mentions both words)
    // while tavily_search / anysearch_search fell out (observed 2026-11-01).
    if (nameMatches.length === 0 && strict.length > 0 && strict.length < 3) {
      for (const item of matches) {
        if (item.score < 3) continue
        const previous = selected.get(item.toolName)
        if (previous === undefined || item.score > previous.score) selected.set(item.toolName, item)
      }
    }
  }
  if (selected.size === 0) return noMatchText(direct, query, groups, conditional, visible, available)
  const scored = [...selected.values()]
  scored.sort((a, b) => b.score - a.score || a.toolName.localeCompare(b.toolName))
  const entries = scored.map(item => [item.toolName, item.definition])
  const { lines, omitted } = collectLines(entries, MAX_SEARCH, MAX_SEARCH_CHARS, { includeSignature: true })
  if (omitted > 0) lines.push(`... (+${omitted} more; narrow the query)`)
  return lines.join('\n')
}

/** Nearest registered names for a mistyped/absent one, so recovery is one call. */
const suggestionsFor = (definitions, toolName) => {
  const terms = String(toolName).toLowerCase().split(/[^a-z0-9]+/).filter(term => term.length > 1)
  if (terms.length === 0) return ''
  const scored = []
  for (const [name, definition] of definitions.entries()) {
    const tokens = name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)
    const lower = name.toLowerCase()
    let score = 0
    for (const term of terms) {
      if (tokens.includes(term)) score += 4
      else if (tokens.some(token => token.length >= 3 && term.startsWith(token))) score += 2
      else if (lower.includes(term)) score += 1
    }
    if (score === 0) score = scoreTool(name, definition, terms)
    if (score > 0) scored.push([name, score])
  }
  scored.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  return scored.slice(0, 3).map(([name]) => name).join(', ')
}

/** Actions themselves, so `name:"search"` gets a corrective hint instead of "unknown tool". */
const GATEWAY_ACTIONS = new Set(['search', 'describe', 'call', 'list'])

/**
 * Team tools are gated by session arming, not by the gateway catalog. Naming
 * them as "not gateway tools" without that condition sent a real Team Lead
 * session (2026-10-31, session-f3e29bde) into a dead end: the tools were absent
 * from its catalog, the model tried `tool_gateway call list_agents`, and the
 * generic message told it "if it is visible, call it directly".
 */
const TEAM_TOOLS = new Set([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
  'wait_agent',
  'send_message',
  'list_agents',
  'interrupt_agent',
])

/** Timeline tools are mounted only when the host enables dsh-timeline in this scope. */
const TIMELINE_TOOLS = new Set([
  'timeline_tree',
  'timeline_tasks',
  'timeline_pull',
  'timeline_read',
  'timeline_reply',
])

// The current request header determines direct visibility when available; a
// registered direct tool may still be absent from this turn's caller catalog.
const ORDINARY_WAIT_HINT = 'For ordinary subagent results, continue useful work or end your turn; the runtime delivers the result in a new turn. Do not sleep, poll, or treat a subagent id as a job id.'
const directToolText = (toolName, visible = new Set()) => visible.has(toolName)
  ? `"${toolName}" is not gateway-eligible and is already visible in your tool list — call it directly instead of using the gateway.`
  : TEAM_TOOLS.has(toolName)
    ? `"${toolName}" is a Team-only tool and is not exposed in this session/scope. Team tools require the appropriate Team session; do not retry it through the gateway.${toolName === 'wait_agent' || toolName === 'send_message' ? ' ' + ORDINARY_WAIT_HINT : ''}`
    : `"${toolName}" is not gateway-eligible and is not exposed in this session/scope; do not retry it through the gateway.`

/** Argument keys the gateway accepts; anything else is a malformed call. */
const GATEWAY_ARG_KEYS = new Set(['action', 'name', 'names', 'input', 'calls', 'parallel', 'query', 'offset', 'full_output'])
const MAX_BATCH_PARALLEL = 4

/** 共享页面、终端与工作区状态：这些目标在网关批次中始终独占。 */
const requiresExclusiveTarget = name => typeof name === 'string' && (
  name.startsWith('mcp__playwright') || name.startsWith('browser_')
  || name.startsWith('terminal_') || name.startsWith('user_terminal_')
  || name === 'cua' || name.startsWith('cua_') || name === 'enter_worktree' || name === 'exit_worktree'
)

/** Common keys the model emits when it translates this schema into Chinese. */
const ARG_ALIASES = new Map([
  ['操作', 'action'], ['动作', 'action'], ['行为', 'action'],
  ['名称', 'name'], ['工具', 'name'], ['工具名', 'name'], ['工具名称', 'name'],
  ['输入', 'input'], ['参数', 'input'], ['入参', 'input'],
  ['调用', 'calls'], ['查询', 'query'], ['偏移', 'offset'],
])

/**
 * Explain a malformed argument object instead of failing on its first key.
 * Full-width quotes (`“操作”`) never reach here — the host rejects the JSON
 * before any tool runs — so this only covers the parseable variant.
 */
const malformedArgumentsText = (args, unknown) => {
  const mapped = unknown.map(key => (ARG_ALIASES.has(key) ? `${key} → ${ARG_ALIASES.get(key)}` : key))
  const sample = JSON.stringify({ action: 'call', name: '<tool>', input: {} })
  // A hidden tool's own arguments (e.g. `tree` for timeline_tasks) look like
  // gateway keys to the model. Name that mistake: measured 3 times in six
  // minutes on 2026-11-26, each costing a full round.
  const nested = unknown.length === 1 ? unknown[0] : '<argument>'
  const nestedSample = JSON.stringify({ action: 'call', name: '<tool>', input: { [nested]: '<value>' } })
  return `unrecognized argument key(s): ${mapped.join(', ')}. `
    + `tool_gateway accepts only action / name / names / input / calls / parallel / query / offset / full_output, spelled in ASCII `
    + `(JSON strings use straight double quotes, not “ ”). A hidden tool's own arguments belong inside \`input\`, `
    + `not at the top level. Retry with e.g. ${sample}, or ${nestedSample} for those keys.`
}

const actionNameText = (toolName) => `"${toolName}" is a gateway action, not a tool name. Use action="${toolName}"${toolName === 'search' ? ' with a query' : toolName === 'call' ? ' with name and input' : ''} instead of passing it as name.`

/**
 * Top-level `required` properties the given input does not carry.
 * Union schemas (`oneOf`/`anyOf`/`allOf`) are skipped: their required sets are
 * conditional, and a false rejection would be worse than the generic error.
 */
const missingRequiredProperties = (schema, input) => {
  if (schema === null || typeof schema !== 'object') return []
  if (schema.oneOf !== undefined || schema.anyOf !== undefined || schema.allOf !== undefined) return []
  if (!Array.isArray(schema.required) || schema.required.length === 0) return []
  const given = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  return schema.required.filter(key => given[key] === undefined)
}

/**
 * Parse JSON while preserving integer literals outside JS safe-integer range as
 * their exact source digits (MiniMax 2026-10-26 fix: prevents silent IEEE-754
 * rounding of 18-digit / snowflake IDs when emitted unquoted).
 */
const UNSAFE_INT_RE = /^-?\d+$/
export const parseJsonPreservingUnsafeIntegers = (raw) => JSON.parse(raw, (_key, value, context) => {
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    const src = context?.source
    if (typeof src === 'string' && UNSAFE_INT_RE.test(src)) return src
  }
  return value
})

/**
 * A model sometimes serializes `input` twice and hands over a JSON string.
 * Parsing it is lossless and turns a wasted round into a working call; a
 * string that is not a JSON object still fails the normal validation.
 */
const normalizeInput = (input) => {
  if (typeof input !== 'string') return input
  try {
    const parsed = parseJsonPreservingUnsafeIntegers(input)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : input
  } catch {
    return input
  }
}

const nonObjectInputText = (toolName, schema, rawInput, { prefix = '', inBatch = false } = {}) => {
  if (typeof rawInput === 'string') {
    if (rawInput.trimStart().startsWith('{')) {
      return `${prefix}input must be a valid JSON object (fix the JSON syntax instead of passing a string).`
    }
    const hasUnion = schema !== null && typeof schema === 'object'
      && (schema.oneOf !== undefined || schema.anyOf !== undefined || schema.allOf !== undefined)
    const required = !hasUnion && Array.isArray(schema?.required) ? schema.required : []
    if (required.length === 1 && schema?.properties?.[required[0]]?.type === 'string') {
      const key = required[0]
      const sample = inBatch
        ? JSON.stringify({ name: toolName, input: { [key]: '<string>' } })
        : JSON.stringify({ action: 'call', name: toolName, input: { [key]: '<string>' } })
      return `${prefix}input must be a JSON object, not a string. Wrap the string under "${key}", e.g. ${sample}.`
    }
  }
  return `${prefix}input must be a JSON object.`
}

const unknownToolText = (definitions, toolName, hint, conditional = new Set(), visible = new Set()) => {
  if (conditional.has(toolName)) {
    return `"${toolName}" is conditionally registered and cannot be called through the gateway — it appears in your tool list only when its condition holds. ${hint}`
  }
  if (isTodoSearchQuery(queryGroups(toolName))) {
    return taskTrackingHint(toolName, visible, new Set(definitions.keys()))
  }
  if (TIMELINE_TOOLS.has(toolName)) {
    return taskTrackingHint(toolName, visible, new Set(definitions.keys()))
  }
  const near = suggestionsFor(definitions, toolName)
  return `Unknown tool "${toolName}".${near ? ` Closest names: ${near}.` : ''} ${hint}`
}

const definition = (ctx) => ({
  name: GATEWAY_NAME,
  host: 'independent',
  description: [
    'Use tool_gateway for hidden tools. NOT gateway tools: resident tools (bash/read/write/edit/apply_patch/read_image/grep/glob/run_code etc.) and Team tools (list_agents/send_message/interrupt_agent/wait_agent/team_task_*), except `send_message` is gateway-callable by a parent that has spawned a subagent to continue it. Call direct tools directly when listed.',
    '`subagent` is resident at top level, `subagent_fork` is gateway-only there, and both are gateway-reachable from a delegation child. Default to configured routing. Check `list_subagent_models` before overrides.',
    'Discover unfamiliar tools first via the live capability manifest for tool families or action="search". Spaces join terms, commas separate alternatives. Follow paging offsets. Use list only if search misses.',
    'Exact names and input shapes confirmed in this session may be called directly. Search shows [args: ...] (* required, ? optional). If arguments are unknown, use action="describe" with name or names[] (≤8). Calls keep normal approval and policy. Only dispatch is exclusive in the caller.',
    'Optional REA (v7, enabled on demand via `rea-mcp on` — check <available-capabilities> first): start from open_binary on a local path, then inspect_* / list_* on that target. Engine names (ida_*/idb_*/ghidra_*) are no longer top-level tools; do not guess them. Large status results are summarized with a complete result reference; full_output=true bypasses that summary.',
  ].join('\n'),
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      action: {
        type: 'string',
        enum: ['search', 'describe', 'call', 'list'],
      },
      query: { type: 'string', description: 'Search keywords or a literal tool-name prefix ending in *.' },
      offset: { type: 'integer', minimum: 0, description: 'Paging offset for list (default 0); the footer prints the next offset.' },
      name: { type: 'string', description: 'Exact gateway-eligible tool name for describe/call.' },
      names: {
        type: 'array',
        maxItems: 8,
        items: { type: 'string' },
        description: 'Batch describe only: 1–8 exact gateway tool names to inspect schemas in a single call (do not combine with name).',
      },
      input: { type: 'object', additionalProperties: true, description: 'Target fields go inside input: {"action":"call","name":"<exact gateway tool>","input":{}}.' },
      full_output: { type: 'boolean', description: 'Bypass the LEAN REA status summary; Host spill limits still apply.' },
      calls: {
        type: 'array',
        maxItems: 8,
        description: 'Batch of 1–8 targets. Omit top-level name/input. Check each status. Inspect unknown outcomes before retrying.',
        items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string' }, input: { type: 'object' } }, required: ['name'] },
      },
      parallel: {
        type: 'boolean',
        description: 'For calls[] only, defaults to false. Use true for independent work; only host-classified safe targets may overlap (up to 4). Stateful and unclassified targets are ordered barriers.',
      },
    },
    required: ['action'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        text: { type: 'string' },
        content: { type: 'array', items: { type: 'object', additionalProperties: true } },
        // Single calls expose the typed value; batches expose an indexed array.
        data: {},
        statuses: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false,
            properties: {
              index: { type: 'integer' }, name: { type: 'string' },
              status: { type: 'string', enum: ['ok', 'error'] }, message: { type: 'string' },
              outcome: { type: 'string', enum: ['unknown', 'not_started'] },
            },
            required: ['index', 'name', 'status'],
          },
        },
      },
    },
    // Partial batches retain success content; expose per-call outcomes in durable meta.
    presentationMeta: (_args, value) => value.statuses === undefined ? {} : { gatewayCalls: value.statuses },
    render: (_args, value) => (
      Array.isArray(value.content) && value.content.length > 0
        ? value.content
        : [{ type: 'text', text: value.text ?? '(tool completed with no output)' }]
    ),
  },
  isConcurrencySafe(args) {
    if (args === null || typeof args !== 'object' || Array.isArray(args)) return false
    // 外层分类只拿到参数，不知道实际 Agent 的私有目标；不预判其并发性。
    return args.action === 'search' || args.action === 'list' || args.action === 'describe'
  },
  async execute(args, exec) {
    // A long Chinese session can make the model translate the schema itself:
    // keys arrive as 操作/名称/输入 (and, before parsing, full-width quotes).
    // The bare "Unknown action" it used to get was unactionable; name the
    // contract instead so one retry fixes it.
    if (args !== null && typeof args === 'object' && !Array.isArray(args)) {
      const unknown = Object.keys(args).filter(key => !GATEWAY_ARG_KEYS.has(key))
      if (unknown.length > 0) throw new Error(`${malformedArgumentsText(args, unknown)} 目标工具的参数（包括 justification / sandbox_permissions 等审批字段）应放在 "input" 内，不能放在网关顶层。`)
    }
    let action = args?.action
    if (action === undefined) {
      if (Array.isArray(args?.calls) || (typeof args?.name === 'string' && args.name.trim().length > 0)) action = 'call'
      else if (Array.isArray(args?.names) && args.names.length > 0) action = 'describe'
    }
    if (args?.full_output !== undefined && typeof args.full_output !== 'boolean') throw new Error('full_output must be a boolean.')
    if (args?.parallel !== undefined && typeof args.parallel !== 'boolean') throw new Error('parallel must be a boolean.')
    if (Array.isArray(args?.calls) && action !== 'call') {
      throw new Error('calls only applies to action="call".')
    }
    if (args?.names !== undefined && !Array.isArray(args.names)) {
      throw new Error('names must be an array of 1–8 exact tool names.')
    }
    if (Array.isArray(args?.names) && action !== 'describe') {
      throw new Error('names only applies to action="describe".')
    }
    if (args?.parallel === true && !Array.isArray(args?.calls)) {
      throw new Error('parallel only applies to calls[] batches.')
    }
    const { definitions, admissions, direct, conditional, visible, view } = catalogFor(ctx, exec?.agent)
    if (action === 'list') return { text: listText(definitions, args?.offset) }
    if (action === 'search') {
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query.length === 0) throw new Error('Provide a non-empty query for search, or use action="list".')
      return { text: searchText(definitions, query, direct, conditional, visible) }
    }
    if (action === 'describe') {
      if (Array.isArray(args.names)) {
        if (Object.hasOwn(args, 'name') && args.name !== undefined) {
          throw new Error('Use either name or names for action="describe", not both.')
        }
        if (args.names.length === 0 || args.names.length > 8) {
          throw new Error('names must contain 1–8 exact tool names.')
        }
        const tools = []
        const errors = []
        const deduped = [...new Set(args.names.map(item => (typeof item === 'string' ? item.trim() : '')))]
        await Promise.all(deduped.map(async (toolName, idx) => {
          if (toolName.length === 0) {
            errors.push({ name: toolName, error: `names[${idx}]: provide a non-empty tool name.` })
            return
          }
          if (GATEWAY_ACTIONS.has(toolName)) {
            errors.push({ name: toolName, error: actionNameText(toolName) })
            return
          }
          const target = definitions.get(toolName)
          if (target === undefined) {
            const msg = (visible.has(toolName) || direct.has(toolName) || TEAM_TOOLS.has(toolName))
              ? directToolText(toolName, visible)
              : unknownToolText(definitions, toolName, 'Use action="search" or action="list" first.', conditional, visible)
            errors.push({ name: toolName, error: msg })
            return
          }
          const examples = await describeToolExamples(ctx, target)
          tools[idx] = {
            name: toolName,
            description: target.description,
            parameters: target.parameters,
            ...examples,
          }
        }))
        const resolved = tools.filter(Boolean)
        if (resolved.length === 0) {
          throw new Error(`describe failed: ${errors.map(e => `${e.name || '(empty)'}: ${e.error}`).join('; ')}`)
        }
        return {
          text: JSON.stringify(errors.length > 0 ? { tools: resolved, errors } : { tools: resolved }, null, 2),
        }
      }
      const toolName = typeof args.name === 'string' ? args.name.trim() : ''
      if (toolName.length === 0) throw new Error('Provide top-level "name" (or "names": [...]) for action="describe", e.g. {"action":"describe","name":"<exact-tool-name>"}. "input" is used only with action="call", not for selecting the tool name.')
      if (GATEWAY_ACTIONS.has(toolName)) throw new Error(actionNameText(toolName))
      const target = definitions.get(toolName)
      if (target === undefined) {
        if (visible.has(toolName) || direct.has(toolName) || TEAM_TOOLS.has(toolName)) throw new Error(directToolText(toolName, visible))
        throw new Error(unknownToolText(definitions, toolName, 'Use action="search" or action="list" first.', conditional, visible))
      }
      return {
        text: JSON.stringify({
          name: toolName,
          description: target.description,
          parameters: target.parameters,
          ...await describeToolExamples(ctx, target),
        }, null, 2),
      }
    }
    if (action !== 'call') throw new Error(`Unknown action: ${String(action)}`)

    if (Array.isArray(args.calls)) return callBatch(args.calls)

    const toolName = typeof args.name === 'string' ? args.name.trim() : ''
    if (toolName.length === 0) throw new Error('Provide top-level "name" for action="call", e.g. {"action":"call","name":"<exact-tool-name>","input":{}}. "input" carries that tool\'s own arguments only, not the tool name.')
    if (toolName === GATEWAY_NAME) throw new Error('tool_gateway cannot call itself.')
    if (GATEWAY_ACTIONS.has(toolName)) throw new Error(actionNameText(toolName))
    if (!definitions.has(toolName)) {
      if (visible.has(toolName) || direct.has(toolName) || TEAM_TOOLS.has(toolName)) throw new Error(directToolText(toolName, visible))
      throw new Error(unknownToolText(definitions, toolName, 'Use action="search" or action="list" to find the exact name.', conditional, visible))
    }
    const schema = definitions.get(toolName)?.parameters
    const input = normalizeInput(args.input)
    if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
      throw new Error(nonObjectInputText(toolName, schema, input))
    }
    // A hidden tool's schema is invisible until `describe`, so a wrong field
    // name only surfaces as the executor's generic rejection. Naming every
    // missing property in one message turns the guess-and-retry loop into one
    // round: measured in session-f3e29bde, where `update_goal` cost two failed
    // calls (`id`/`phase`, then `expected_revision`) before the third succeeded.
    const missing = missingRequiredProperties(schema, input)
    if (missing.length > 0) {
      throw new Error(`invalid arguments for "${toolName}": missing required ${missing.map(key => `"${key}"`).join(', ')}. Required: ${schema.required.join(', ')}. Call action="describe" with name="${toolName}" for the exact schema.`)
    }
    return resultValue(await dispatchItems([{ name: toolName, input }], 1), toolName, exec)

    /** Validate every item first, then run them as one executor batch. */
    async function callBatch(items) {
      if (Object.hasOwn(args, 'name') || Object.hasOwn(args, 'input')) {
        throw new Error('Use either name+input or calls, not both.')
      }
      if (items.length === 0 || items.length > 8) throw new Error('calls must contain 1–8 items.')
      const prepared = items.map((item, index) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) throw new Error(`calls[${index}]: expected an object with name and optional input.`)
        const unknown = Object.keys(item).filter(key => key !== 'name' && key !== 'input')
        if (unknown.length > 0) {
          throw new Error(`calls[${index}]: unexpected key(s) ${unknown.map(key => JSON.stringify(key)).join(', ')}. Only name and input are allowed here; target arguments belong inside input.`)
        }
        const name = typeof item.name === 'string' ? item.name.trim() : ''
        if (name.length === 0) throw new Error(`calls[${index}]: provide the exact tool name.`)
        if (name === GATEWAY_NAME) throw new Error('tool_gateway cannot call itself.')
        if (GATEWAY_ACTIONS.has(name)) throw new Error(actionNameText(name))
        if (!definitions.has(name)) {
          if (visible.has(name) || direct.has(name) || TEAM_TOOLS.has(name)) throw new Error(directToolText(name, visible))
          throw new Error(unknownToolText(definitions, name, 'Use action="search" or action="list" to find the exact name.', conditional, visible))
        }
        const schema = definitions.get(name)?.parameters
        const input = normalizeInput(item.input)
        if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
          throw new Error(nonObjectInputText(name, schema, input, { prefix: `calls[${index}]: `, inBatch: true }))
        }
        const missing = missingRequiredProperties(schema, input)
        if (missing.length > 0) {
          throw new Error(`calls[${index}] "${name}": missing required ${missing.map(key => `"${key}"`).join(', ')}. Required: ${schema.required.join(', ')}. Call action="describe" with name="${name}" for the exact schema.`)
        }
        return { name, input }
      })
      const settled = await dispatchItems(prepared, args.parallel === true ? MAX_BATCH_PARALLEL : 1)
      return batchResult(settled, prepared.map(item => item.name), exec)
    }

    // 一次提交给宿主，按实际作用域分类、排队、取消；只采信匹配调用 ID 的回执。
    async function dispatchItems(items, maxParallelToolCalls) {
      const calls = items.map(({ name, input }, i) => ({ id: `gateway-${Date.now()}-${i}-${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(input ?? {}) }))
      // Preserve parent/rootCallId when called from inside run_code (PTC), and honor active
      // remote exec.host selection (change_host) on top-level gateway calls so local-only tools
      // still hit HOST_UNSUPPORTED and bound tools route to the selected remote host.
      const selectedHost = exec?.parent === undefined
        ? (exec?.agent?.ctx?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory'))?.host?.(exec?.agent?.session)
        : undefined
      let settled, interruption
      try {
        settled = await executeGatewayTools(ctx, {
          calls,
          agent: exec.agent,
          signal: exec.signal ?? new AbortController().signal,
          maxParallelToolCalls,
          ...(exec?.parent !== undefined ? { parent: exec.parent } : {}),
          ...(exec?.rootCallId !== undefined ? { rootCallId: exec.rootCallId } : {}),
          ...(selectedHost !== undefined ? { host: selectedHost } : {}),
        },
          new Map(items.map(({ name }) => [name, admissions.get(name)])), makeEligibleRegistration(ctx, view),
          maxParallelToolCalls > 1 ? requiresExclusiveTarget : undefined)
      } catch (error) {
        settled = error?.partial
        interruption = String(error?.cause?.message ?? error?.message ?? error)
      }
      const entries = orderedReceipts(calls, settled?.results, interruption)
      const results = []
      for (const [i,item] of items.entries()) {
        const entry = entries[i]
        results.push(canonical(entry?.result) ? { result: await projectReaStatus(ctx, exec, item.name, entry.result, args.full_output) } : entry)
      }
      if (Array.isArray(settled?.additionalContexts)) for (const context of settled.additionalContexts) exec.deferContext(context)
      if (settled?.concluded === true) exec.concludeTurn()
      return { results }
    }

  },
})

/** Register one fixed-schema gateway; the private catalog is resolved per call. */
export function apply(ctx) {
  // 原生工具抛错或被 signal 取消覆写为 ABORTED 时不调用 presentationMeta，且会丢弃非 HarnessError 的 info/details；
  // 统一给同次网关单调用与 calls[] 批次补回逐项收据与结构化 error.info。
  ctx.on?.('tools/execute', async (exec, next) => {
    const isCall = exec.name === GATEWAY_NAME
      && (Array.isArray(exec.arguments?.calls) || exec.arguments?.action === 'call')
    if (!isCall) return next()
    gatewayOutcomes.set(exec, null)
    try {
      const result = await next()
      const outcome = gatewayOutcomes.get(exec)
      if (!result?.isError || !outcome) return result
      let patched = result
      if (outcome.statuses && patched.meta?.gatewayCalls === undefined) {
        patched = { ...patched, meta: { ...patched.meta, gatewayCalls: outcome.statuses } }
      }
      if (outcome.errorInfo && patched.error && patched.error.info === undefined) {
        patched = { ...patched, error: { ...patched.error, info: outcome.errorInfo } }
      }
      return patched
    } finally { gatewayOutcomes.delete(exec) }
  })
  if (typeof ctx.tools.setRoot === 'function') {
    return prepareToolRegistry(ctx).then(() => { ctx.tools.register(definition(ctx)) })
  }
  ctx.tools.register(definition(ctx))
}
