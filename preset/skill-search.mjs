/**
 * Scoped skill discovery, compact dynamic capability manifest, user /skill
 * gesture restoration, and versioned non-waking instruction loading (opt11).
 *
 * - Always keeps `skill_search` + `skill_load` behavior backward-compatible.
 * - Restores user `/skill-name` slash-gesture injection (`invokedSkillNames`
 *   parity with `@deepseek-ai/dsh-tool-skill` when `tool-skill` is disabled).
 * - When `config.injectCapabilityManifest === true`, injects ONCE per session
 *   (and once after each real compaction) a compact, live-generated capability
 *   manifest listing installed model-invocable skills and mounted gateway
 *   plugin/MCP families — zero stale hardcoded drift and zero per-step churn.
 * - When `config.skillIntentNudge === true`, emits at most one short non-blocking
 *   nudge per high-precision matched domain if no relevant skill is loaded yet.
 */

import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { isFailedCompaction, ownSessionEvents } from './compaction-epoch.mjs?release=20261214-redteam3'
import { isGatewayEligible } from './gateway-policy.mjs?release=20261106-fixes'
import { prepareToolRegistry, toolRegistryView } from './tool-registry-compat.mjs'
import { explainSkill } from './skill-provenance.mjs?release=20261214-fix4'
import { arbitrateStepNotice } from './notice-bus.mjs?release=20261210-redteam'

const contentDigest = text => createHash('sha256').update(text).digest('hex')

// Native isModelInvocable reads this resolved field. The native registry's
// list() always includes the invocation key, even for providers that omit a
// policy. Only an older catalog without that key may use the legacy default;
// never downgrade an admitted modern summary to a policy-less definition.
const allowsModel = (skill, legacy) => skill.invocation?.modelInvocable === true ||
  (legacy && !('invocation' in skill))
const allowsUser = (skill) => skill?.invocation?.userInvocable !== false
const unavailable = () => ({ text: 'No skill named in the request is available. Run skill_search to list available skills.' })

// Same grammar as @deepseek-ai/dsh-tool-skill (whitespace-bounded `/name`).
const SKILL_GESTURE = /(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g

const CAPABILITY_KIND = 'plugin:lean-capabilities'
const CAPABILITY_DELTA_KIND = 'plugin:lean-capability-delta'
const NUDGE_KIND = 'plugin:lean-skill-nudge'
const BOOST_GATE_KIND = 'plugin:lean-boost-gate'
const USAGE_HALF_LIFE_DAYS = 30
const USAGE_MAX_AGE_MS = 180 * 24 * 60 * 60 * 1000
const USAGE_MAX_TIMESTAMPS_PER_SKILL = 32
const MAX_DELTA_NAMES = 8

function expandStorePath(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed === '~') return homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return join(homedir(), trimmed.slice(2))
  return trimmed
}

/** 30-day exponential-decay usage score (MiniMax §3.4). */
export function decayUsageScore(timestamps, nowMs = Date.now(), halfLifeDays = USAGE_HALF_LIFE_DAYS) {
  if (!Array.isArray(timestamps) || timestamps.length === 0) return 0
  const halfLifeMs = Math.max(1, halfLifeDays) * 24 * 60 * 60 * 1000
  let total = 0
  for (const ts of timestamps) {
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue
    const age = Math.max(0, nowMs - ts)
    if (age > USAGE_MAX_AGE_MS) continue
    total += 2 ** (-age / halfLifeMs)
  }
  return total
}

/** Load decayed skill usage scores from disk; fail-open to empty Map. */
export function loadSkillUsageScores(storePath, nowMs = Date.now()) {
  const scores = new Map()
  const resolved = expandStorePath(storePath)
  if (!resolved) return scores
  try {
    const raw = JSON.parse(readFileSync(resolved, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return scores
    for (const [skillName, list] of Object.entries(raw)) {
      const score = decayUsageScore(list, nowMs)
      if (score > 0) scores.set(skillName, score)
    }
  } catch { /* fail open */ }
  return scores
}

/** Atomically record one skill invocation timestamp; fail-open on IO errors. */
export function recordSkillUsage(storePath, skillName, nowMs = Date.now()) {
  const resolved = expandStorePath(storePath)
  if (!resolved || typeof skillName !== 'string' || skillName.length === 0) return
  try {
    let data = {}
    try {
      const parsed = JSON.parse(readFileSync(resolved, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch { /* fresh file */ }
    const cutoff = nowMs - USAGE_MAX_AGE_MS
    const prev = Array.isArray(data[skillName]) ? data[skillName].filter(t => typeof t === 'number' && Number.isFinite(t) && t >= cutoff) : []
    prev.push(nowMs)
    data[skillName] = prev.slice(-USAGE_MAX_TIMESTAMPS_PER_SKILL)
    mkdirSync(dirname(resolved), { recursive: true })
    const tmp = `${resolved}.tmp-${process.pid}-${randomUUID()}`
    writeFileSync(tmp, JSON.stringify(data), 'utf8')
    renameSync(tmp, resolved)
  } catch { /* fail open */ }
}

const usageWriteQueues = new Map()
/** Non-blocking async twin used on the live tool path so skill_load never stalls the event loop. */
export function recordSkillUsageAsync(storePath, skillName, nowMs = Date.now()) {
  const resolved = expandStorePath(storePath)
  if (!resolved || typeof skillName !== 'string' || skillName.length === 0) return Promise.resolve()
  const prev = usageWriteQueues.get(resolved) ?? Promise.resolve()
  const next = prev.then(async () => {
    let data = {}
    try {
      const parsed = JSON.parse(await readFile(resolved, 'utf8'))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) data = parsed
    } catch { /* fresh file */ }
    const cutoff = nowMs - USAGE_MAX_AGE_MS
    const list = Array.isArray(data[skillName]) ? data[skillName].filter(t => typeof t === 'number' && Number.isFinite(t) && t >= cutoff) : []
    list.push(nowMs)
    data[skillName] = list.slice(-USAGE_MAX_TIMESTAMPS_PER_SKILL)
    await mkdir(dirname(resolved), { recursive: true })
    const tmp = `${resolved}.tmp-${process.pid}-${randomUUID()}`
    await writeFile(tmp, JSON.stringify(data), 'utf8')
    await rename(tmp, resolved)
  }).catch(() => { /* fail open */ })
  usageWriteQueues.set(resolved, next)
  return next
}
const DELEGATION_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow', 'spawn_teammate'])
const BOOST_NO_DELEGATE = /(?:不要|不需要|无需|禁止|先别|别用?|勿).{0,10}(?:子代理|委派|团队|多代理|红队|复核)|单\s*(?:agent|代理)|(?:no|without|don['’]t|do not)\s+(?:subagents?|delegat\w*|red[- ]?team)/i
const BOOST_GATE_MIN_TOOL_CALLS = 4
const DEFAULT_MAX_SKILL_MANIFEST_CHARS = 2600
const DEFAULT_MAX_PLUGIN_MANIFEST_CHARS = 1800

// 0.2.3-alpha.1 的 SkillError 带稳定 code；已知 code 转成可行动的文本，
// 其他错误（含取消）继续原样抛出，保留分类。
const SKILL_ERROR_HINTS = new Map([
  ['SKILL_READ_FAILED', name => `Skill "${name}" could not be read; it may have been deleted or made unreadable. Run skill_search to confirm the current catalog.`],
  ['SKILL_INVALID_DEFINITION', name => `Skill "${name}" has an invalid definition and cannot be loaded. Run skill_search to pick a different skill.`],
])

const skillFailureText = (error, name) => {
  const code = typeof error?.code === 'string' ? error.code : undefined
  return code === undefined ? undefined : SKILL_ERROR_HINTS.get(code)?.(name)
}

/** Only delivered instruction bodies or pending inbox items count as loaded. */
function acceptSkill(versions, message) {
  const source = message?.source
  if (source?.kind !== 'skill-invocation' || source.form !== 'instructions' || typeof source.name !== 'string') return
  if (message.content?.length !== 1 || message.content[0]?.type !== 'text' || typeof message.content[0].text !== 'string') return
  versions.set(source.name, contentDigest(message.content[0].text))
}

function observeSkill(versions, event) {
  if (event.type === 'compaction/end') {
    // A failed compaction did not drop the transcript, so the skill bodies are
    // still in place; clearing would make `skill_load` re-deliver them.
    if (isFailedCompaction(event)) return
    versions.clear()
  } else if (event.type === 'user/message') acceptSkill(versions, event.data)
}

function freshManifestState() {
  return {
    manifestDigest: null,
    frozenSkillNames: null,
    frozenGatewayUnits: null,
    pendingSnapshot: null,
    nudgedDomains: new Set(),
    activeTurnSkills: new Set(),
    compactedReinjectSkills: new Set(),
    explicitBoostThisTurn: false,
    turnToolCalls: 0,
    pendingDelegations: new Map(),
    turnDelegated: false,
    boostGateNudged: false,
  }
}

function resetTurnTracking(state) {
  state.activeTurnSkills.clear()
  state.compactedReinjectSkills.clear()
  state.explicitBoostThisTurn = false
  state.turnToolCalls = 0
  state.pendingDelegations.clear()
  state.turnDelegated = false
  state.boostGateNudged = false
}

function delegationKind(name, rawArgs) {
  if (DELEGATION_TOOLS.has(name)) return 'single'
  if (name !== 'tool_gateway') return undefined
  try {
    const parsed = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs
    if (!parsed || (parsed.action !== undefined && parsed.action !== 'call')) return undefined
    if (Array.isArray(parsed.calls)) return parsed.calls.some(item => DELEGATION_TOOLS.has(item?.name)) ? 'batch' : undefined
    if (DELEGATION_TOOLS.has(parsed.name)) return 'single'
  } catch { /* 无效参数不能证明已委派。 */ }
}

// 只在来源元数据中保存可见名称，不把目录或技能正文重复塞入模型消息。
function catalogReceipt(snapshot) {
  // 始终持久化可见名称，供继承/分叉子会话在没有 pendingSnapshot 时恢复冻结集合。
  const catalog = { skills: [...snapshot.skills], gatewayUnits: [...snapshot.gatewayUnits] }
  return { catalog }
}

function acceptManifest(state, message) {
  const source = message?.source
  if (source?.kind === CAPABILITY_KIND && source.form === 'notice' && typeof source.capabilities?.digest === 'string') {
    state.manifestDigest = source.capabilities.digest
  }
  if ((source?.kind === CAPABILITY_KIND || source?.kind === CAPABILITY_DELTA_KIND) && source.form === 'notice' && state.manifestDigest !== null) {
    const pending = state.pendingSnapshot
    const catalog = source.capabilities?.catalog
    if (pending && pending.messageId === message.id) {
      state.frozenSkillNames = pending.skills
      state.frozenGatewayUnits = pending.gatewayUnits
    } else if (catalog && [catalog.skills, catalog.gatewayUnits].every(names => Array.isArray(names) && names.every(n => typeof n === 'string'))) {
      state.frozenSkillNames = new Set(catalog.skills)
      state.frozenGatewayUnits = new Set(catalog.gatewayUnits)
    } else {
      state.frozenSkillNames = null
      state.frozenGatewayUnits = null
    }
    state.pendingSnapshot = null
  }
  if (source?.kind === NUDGE_KIND && typeof source.domain === 'string') {
    state.nudgedDomains.add(source.domain)
  }
  if (source?.kind === BOOST_GATE_KIND) {
    state.boostGateNudged = true
  }
  if (source?.kind === 'skill-invocation' && source.form === 'instructions' && typeof source.name === 'string') {
    state.activeTurnSkills?.add(source.name)
    state.compactedReinjectSkills?.delete(source.name)
  }
  if (source?.kind === 'user' && state.activeTurnSkills instanceof Set) {
    const gestured = invokedSkillNames([message])
    if (gestured.includes('boost')) {
      const text = Array.isArray(message.content)
        ? message.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
        : ''
      if (!BOOST_NO_DELEGATE.test(text)) state.explicitBoostThisTurn = true
    }
  }
}

function observeManifest(state, event) {
  if (event.type === 'turn/start' || event.type === 'turn/end') {
    resetTurnTracking(state)
    return
  }
  if (event.type === 'compaction/end') {
    if (isFailedCompaction(event)) return
    state.manifestDigest = null
    state.frozenSkillNames = null
    state.frozenGatewayUnits = null
    state.pendingSnapshot = null
    state.nudgedDomains.clear()
    // Preserve active in-turn workflow skills (e.g. /boost) across mid-turn compaction.
    for (const skillName of state.activeTurnSkills) state.compactedReinjectSkills.add(skillName)
    return
  }
  if (event.type === 'tool/call') {
    state.turnToolCalls += 1
    const { name, callId, arguments: args } = event.data ?? {}
    if (!state.turnDelegated && typeof callId === 'string') {
      const kind = delegationKind(name, args)
      if (kind) state.pendingDelegations.set(callId, kind)
    }
    return
  }
  // run_code 内创建子代理时，父会话可能只有创建记录，没有顶层 subagent 调用。
  if (event.type === 'subagent/catalog' && typeof event.data?.childId === 'string' && event.data.childId) {
    state.turnDelegated = true
    state.pendingDelegations.clear()
    return
  }
  if (event.type === 'tool/result') {
    const { message, meta } = event.data ?? {}
    const id = message?.toolCallId
    const kind = state.pendingDelegations.get(id)
    if (!kind) return
    state.pendingDelegations.delete(id)
    // 批次整体成功时，实际委派项仍可能报错。
    if (kind === 'batch') {
      if (Array.isArray(meta?.gatewayCalls) && meta.gatewayCalls.some(item => item?.status === 'ok' && DELEGATION_TOOLS.has(item.name))) {
        state.turnDelegated = true
      }
    } else if (message?.isError === false) state.turnDelegated = true
    return
  }
  if (event.type === 'user/message') acceptManifest(state, event.data)
}

/** Extract `/name` gesture tokens from direct human user messages only. */
export function invokedSkillNames(messages) {
  const names = []
  if (!Array.isArray(messages)) return names
  for (const message of messages) {
    if (message?.source?.kind !== 'user') continue
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (block?.type !== 'text' || typeof block.text !== 'string') continue
      for (const match of block.text.matchAll(SKILL_GESTURE)) {
        const skillName = match[2]
        if (skillName !== undefined && !names.includes(skillName)) names.push(skillName)
      }
    }
  }
  return names
}

function shortDesc(raw, maxChars = 26) {
  let text = typeof raw === 'string' ? raw.split('\n', 1)[0].trim() : ''
  text = text
    .replace(/^(?:Use\s+(?:when|for|this\s+skill\s+(?:when|for|to))\s+|用于|当用户说\s*)/i, '')
    .replace(/[。；.;]+$/, '')
    .trim()
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars - 1)}…`
}

async function observeCatalog(skills, lookup) {
  const result = typeof skills.snapshot === 'function'
    ? await skills.snapshot(lookup)
    : { skills: await skills.list(lookup), complete: true }
  lookup.signal?.throwIfAborted()
  return result
}

function classifySkillBucket(skill) {
  const n = String(skill.name ?? '').toLowerCase()
  if (n.startsWith('dingtalk-')) return '钉钉 DWS'
  if (n.startsWith('wb-')) return 'WorkBuddy 专家'
  if (/(reverse|decompile|ctf|security|pentest)/.test(n)) return '逆向与安全'
  if (/(boost|code-review|release-note|debug|verify|verification|git-|worktree|ssh|process-net|macos-app)/.test(n)) return '排障与工程规范'
  if (/(pdf|playwright|screenshot|browser|tabbit|xcrawl|jupyter|web-aesthetics)/.test(n)) return '文档与浏览器'
  if (/(deep-research|archify|brainstorm|context7|search-efficiently|cordis|plugin)/.test(n)) return '架构与检索'
  return '其他技能'
}

const BUCKET_ORDER = ['排障与工程规范', '逆向与安全', '文档与浏览器', '架构与检索', 'WorkBuddy 专家', '钉钉 DWS', '其他技能']

/**
 * Render a compact grouped skill directory bounded by `maxChars`. Every name is
 * kept while any rendering pass fits the budget; only a catalog too large even
 * as bare names loses whole buckets, and the result then says how many were left
 * out so `skill_search` stays the recovery path.
 */
export function renderCompactSkillCatalog(skills, maxChars = DEFAULT_MAX_SKILL_MANIFEST_CHARS, usageScores = undefined) {
  const usable = skills.filter(skill => allowsModel(skill, true))
  if (usable.length === 0) return ''
  const scoreOf = (skillName) => {
    if (!usageScores) return 0
    const raw = usageScores instanceof Map ? usageScores.get(skillName) : usageScores[skillName]
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0
  }
  const hasUsage = usable.some(s => scoreOf(s.name) > 0)
  const groups = new Map()
  for (const skill of usable) {
    const bucket = classifySkillBucket(skill)
    if (!groups.has(bucket)) groups.set(bucket, [])
    groups.get(bucket).push(skill)
  }
  for (const list of groups.values()) {
    list.sort((a, b) => {
      if (hasUsage) {
        const diff = scoreOf(b.name) - scoreOf(a.name)
        if (Math.abs(diff) > 1e-9) return diff
      }
      return a.name.localeCompare(b.name)
    })
  }

  const orderedBuckets = [
    ...BUCKET_ORDER.filter(b => groups.has(b)),
    ...[...groups.keys()].filter(b => !BUCKET_ORDER.includes(b)).sort(),
  ]

  // Try rich mode (name + concise trigger), then usage-prioritized descriptions
  // (keep descriptions for recently-used skills, compact unused skills to bare
  // names), then progressively compact noisy large buckets if still over budget.
  const renderWith = (descLenFor) => {
    const lines = []
    for (const bucket of orderedBuckets) {
      const list = groups.get(bucket)
      const items = list.map(s => {
        const len = descLenFor(bucket, list.length, s)
        if (len <= 0) return `\`${s.name}\``
        const d = shortDesc(s.description, len)
        return d ? `\`${s.name}\`(${d})` : `\`${s.name}\``
      })
      lines.push({ bucket, items })
    }
    return lines
  }
  const lineText = line => line.droppedText ?? `- **${line.bucket}**（${line.items.length}）：${line.items.join('、')}`
  const joinLines = lines => lines.map(lineText).join('\n')

  let lines = renderWith((bucket, count) => (bucket === '钉钉 DWS' && count > 6 ? 12 : bucket === 'WorkBuddy 专家' && count > 6 ? 14 : 24))
  if (hasUsage && joinLines(lines).length > maxChars) {
    lines = renderWith((_bucket, _count, skill) => (scoreOf(skill.name) > 0 ? 22 : 0))
  }
  if (joinLines(lines).length > maxChars) {
    lines = renderWith((bucket) => (bucket === '钉钉 DWS' || bucket === 'WorkBuddy 专家' ? 0 : 16))
  }
  if (joinLines(lines).length > maxChars) {
    lines = renderWith(() => 0)
  }
  // The bare-name pass is a size reduction, not a bound: a catalog of many long
  // names still overflows it, and an unbounded manifest enters the request prefix
  // once per session. Drop whole buckets first (a bucket boundary loses no name
  // mid-group), then trailing names from the last surviving bucket, and never a
  // partial name — a truncated name reads as a skill that does not exist. The
  // count of what is missing points the model at `skill_search`.
  const body = joinLines(lines)
  if (body.length <= maxChars) return body
  const MARKER = dropped => `- ……另有 ${dropped} 项技能超出本清单字符上限，请用 \`skill_search\` 按关键字查找`
  // Reserve room for the marker across any realistic catalog size.
  const reserve = MARKER(9999).length + 1
  let overflow = null
  while (lines.length > 1 && joinLines(lines).length + reserve > maxChars) overflow = lines.pop()
  // Refill the last popped bucket item-by-item before giving up its budget so a
  // single oversized tail bucket does not discard >1KB of unused manifest room.
  if (overflow !== null && overflow.items.length > 0) {
    const partial = { bucket: overflow.bucket, items: [...overflow.items] }
    lines.push(partial)
    while (partial.items.length > 0 && joinLines(lines).length + reserve > maxChars) partial.items.pop()
    if (partial.items.length === 0) lines.pop()
  }
  const last = lines[lines.length - 1]
  if (last !== undefined) {
    while (last.items.length > 0 && joinLines(lines).length + reserve > maxChars) last.items.pop()
  }
  const kept = lines.reduce((total, line) => total + line.items.length, 0)
  const dropped = usable.length - kept
  if (dropped > 0) {
    const marker = MARKER(dropped)
    if (joinLines(lines).length + marker.length + 1 <= maxChars) lines.push({ droppedText: marker })
  }
  // A bucket emptied by the name-level truncation would render as `（0）：`.
  const bounded = joinLines(lines.filter(line => line.droppedText !== undefined || line.items.length > 0))
  return bounded.length <= maxChars ? bounded : `${bounded.slice(0, maxChars - 1)}…`
}

const KNOWN_MCP_HINTS = {
  github: 'GitHub 仓库/代码/Issue/PR 查询与操作',
  'playwright-persist': '保留登录态的浏览器自动化、页面交互与抓包',
  rea: '原生二进制/APK/Electron/.NET/Ghidra/IDA 逆向分析',
  ida: 'Hex-Rays IDA Pro 交互反编译',
  serena: '代码符号级语义检索与重构',
  blender: 'Blender 3D 场景控制',
}

const KNOWN_PLUGIN_FAMILIES = [
  { key: 'browser-side', match: n => n.startsWith('browser_'), label: '`browser_*`（侧栏可见浏览器）', hint: '先 browser_snapshot 取 ref 再 browser_act，与用户共享登录态' },
  { key: 'search-agg', match: n => ['tavily_search', 'anysearch_search', 'exa_search', 'deepseek_search', 'deepseek_fetch', 'search_provider_status'].includes(n), exactNames: true, label: '扩展联网搜索（语义/垂类检索与全文抓取）' },
  { key: 'mneme-mem', match: n => n.startsWith('memory_'), label: '`memory_*`（长期记忆）', hint: '保存/检索跨会话偏好与事实' },
  { key: 'mneme-choro', match: n => n.startsWith('choro_'), label: '`choro_*`（知识图谱页）', hint: '检索模块图谱与结构化知识页' },
  { key: 'search-history', match: n => n === 'search_history' || n === 'history_context', label: '`search_history`/`history_context`', hint: '检索历史 DSH 会话上下文' },
  { key: 'present', match: n => n === 'present', label: '`present`', hint: '结构化表格/图表/卡片呈现' },
  { key: 'cordis', match: n => n.startsWith('cordis_'), exactNames: true, label: 'Cordis 运行时检查', hint: '检查或操作 Cordis 插件组合' },
  { key: 'translate', match: n => n.startsWith('translate_'), label: '`translate_*`（沉浸式翻译）', hint: '文本或网页翻译' },
  { key: 'cua', match: n => n.startsWith('cua') || n.startsWith('computer_'), label: '`cua*`（桌面 GUI 操作）', hint: '操作 macOS 桌面应用界面' },
  { key: 'batch', match: n => n === 'batch', label: '`batch`', hint: '用 JS/TS 脚本单次批量调用多工具并聚合返回' },
  { key: 'timeline', match: n => n.startsWith('timeline_'), label: '树状任务进度（Timeline）', exactNames: true },
  { key: 'goal', match: n => n.endsWith('_goal'), label: '`create_goal`/`get_goal`/`update_goal`', hint: '长时目标状态追踪' },
  { key: 'workflow', match: n => n.startsWith('workflow') || n === 'ralph', label: '`workflow*`/`ralph`', hint: '多步骤工作流与长周期自主迭代' },
  { key: 'worktree', match: n => n === 'enter_worktree' || n === 'exit_worktree', label: '`enter_worktree`/`exit_worktree`', hint: 'Git worktree 隔离分支开发' },
  { key: 'dev', match: n => n.startsWith('dev_'), label: '`dev_*`（插件热开发）', hint: 'DSH 插件脚手架/构建/热注入/自测' },
  { key: 'session', match: n => n.startsWith('session_'), label: '`session_*`', hint: '查询当前或历史会话事件/追踪' },
  { key: 'terminal', match: n => n.startsWith('terminal_') || n.startsWith('user_terminal_'), label: '`terminal_*`/`user_terminal_*`', hint: '需要交互式 TTY/stdin 的终端会话' },
  { key: 'mcp-resources', match: n => ['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'].includes(n), label: 'MCP 资源（按服务、URI 发现和读取）', exactNames: true },
  { key: 'aux', match: n => ['job_output', 'job_list', 'job_kill', 'skill_search', 'rule_load', 'rule_search', 'list_subagent_models', 'subagent_fork', 'str_replace_editor', 'propose_action', 'load_workspace_dependencies'].includes(n), label: '辅助按需工具', hint: '按精确名直调' },
]

/**
 * Tools this preset exposes directly, so the manifest must never advertise them
 * as gateway plugins. The set is applied *before* the eligibility test for two
 * reasons:
 *
 * - `tool-bootstrap` marks every bootstrap-phase hidden tool as gateway-eligible
 *   on `agent/created`/`turn/start`, and that hidden set includes tools that
 *   become resident after promotion (`write`, `edit`, `apply_patch`,
 *   `job_output`, `todo_write`, `subagent`, `ask_user_question`, `web_fetch`).
 *   Eligibility is therefore not the same as "only reachable via the gateway",
 *   so ordering the resident filter after it labels resident tools as plugins
 *   and sends the model into a failed `tool_gateway` call at step 2.
 * - One renderer serves top-level agents and delegation children, whose resident
 *   sets differ. Filtering by the union can only omit a name from the manifest
 *   (recoverable with `tool_gateway` search/list); mislabelling a resident tool
 *   costs a whole failed step.
 *
 * `rule_load` is deliberately absent: opt11 demoted it to on-demand, so it is a
 * genuine gateway tool and must stay listed by the unmarked fallback.
 */
const DEFAULT_RESIDENT_TOOLS = new Set([
  'bash', 'ssh', 'read', 'grep', 'glob', 'write', 'edit', 'multi_edit', 'apply_patch',
  'run_code', 'todo_write', 'read_image', 'subagent', 'ask_user_question',
  'tool_gateway', 'exit_plan_mode', 'skill_load', 'send_message', 'web_search', 'tavily_search', 'web_fetch',
])
const TEAM_TOOLS = new Set([
  'list_agents', 'interrupt_agent', 'wait_agent', 'spawn_teammate',
  'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update',
])

/** Collect currently hidden gateway-eligible tool names (sorted). */
export function collectGatewayToolNames(ctx, agent, residentNames = DEFAULT_RESIDENT_TOOLS) {
  let registrations
  try {
    registrations = toolRegistryView(ctx?.tools, agent)?.registrations
  } catch {
    return []
  }
  if (!(registrations instanceof Map)) return []

  let anyMarked = false
  for (const [, reg] of registrations) {
    if (reg?.when === undefined && isGatewayEligible(reg?.definition, agent)) {
      anyMarked = true
      break
    }
  }
  const residentSet = residentNames instanceof Set ? residentNames : new Set(residentNames ?? DEFAULT_RESIDENT_TOOLS)
  const gatewayTools = []
  for (const [toolName, reg] of registrations) {
    if (toolName === 'tool_gateway' || TEAM_TOOLS.has(toolName)) continue
    if (reg?.when !== undefined) continue
    if (residentSet.has(toolName)) continue
    if (anyMarked && !isGatewayEligible(reg?.definition, agent)) continue
    gatewayTools.push(toolName)
  }
  gatewayTools.sort()
  return gatewayTools
}

/** Collapse MCP server tools to `mcp__<server>*` units while keeping standalone gateway tool names. */
function summarizeGatewayUnits(toolNames) {
  const units = new Set()
  for (const toolName of toolNames) {
    if (toolName.startsWith('mcp__')) {
      const server = toolName.split('__')[1] || 'unknown'
      units.add(`mcp__${server}*`)
    } else {
      units.add(toolName)
    }
  }
  return units
}

/** Build live plugin/MCP family index from currently hidden gateway-eligible tools. */
export function renderDynamicPluginIndex(ctx, agent, maxChars = DEFAULT_MAX_PLUGIN_MANIFEST_CHARS, residentNames = DEFAULT_RESIDENT_TOOLS) {
  const gatewayTools = collectGatewayToolNames(ctx, agent, residentNames)
  if (gatewayTools.length === 0) return ''

  const mcpServers = new Map()
  const knownBuckets = new Map()
  const unknownBuckets = new Map()

  for (const toolName of gatewayTools) {
    if (toolName.startsWith('mcp__')) {
      const server = toolName.split('__')[1] || 'unknown'
      if (!mcpServers.has(server)) mcpServers.set(server, [])
      mcpServers.get(server).push(toolName)
      continue
    }
    const fam = KNOWN_PLUGIN_FAMILIES.find(f => f.match(toolName))
    if (fam) {
      if (!knownBuckets.has(fam.key)) knownBuckets.set(fam.key, { fam, tools: [] })
      knownBuckets.get(fam.key).tools.push(toolName)
      continue
    }
    const prefix = toolName.includes('_') ? `${toolName.split('_')[0]}_*` : toolName
    if (!unknownBuckets.has(prefix)) unknownBuckets.set(prefix, [])
    unknownBuckets.get(prefix).push(toolName)
  }

  const lines = []
  for (const [server, list] of [...mcpServers.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const hint = KNOWN_MCP_HINTS[server] ?? 'MCP 外部服务工具'
    const sample = list.slice(0, 3).map(n => n.replace(`mcp__${server}__`, '')).join('/')
    lines.push(`- \`mcp__${server}__*\`（${list.length} 项，如 ${sample}）：${hint}`)
  }
  for (const fam of KNOWN_PLUGIN_FAMILIES) {
    const entry = knownBuckets.get(fam.key)
    if (!entry) continue
    if (fam.key === 'aux' || fam.exactNames) {
      lines.push(`- **${fam.label}**：${entry.tools.map(n => `\`${n}\``).join('、')}`)
    } else {
      lines.push(`- ${fam.label}（${entry.tools.length}）：${fam.hint}`)
    }
  }
  for (const [prefix, list] of [...unknownBuckets.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sample = list.slice(0, 4).map(n => `\`${n}\``).join('、')
    lines.push(`- **扩展插件 \`${prefix}\`**（${list.length}）：${sample}`)
  }

  // 截断时预留“还有 N 项”提示位，避免插件/MCP 家族被静默隐藏。
  const markerFor = count => `- …另有 ${count} 个插件/MCP 家族未列出，请用 tool_gateway list 查看。`
  let out = ''
  let included = 0
  for (const line of lines) {
    const remaining = lines.length - included - 1
    const reserve = remaining > 0 ? markerFor(remaining).length + 1 : 0
    const next = out.length === 0 ? line : `${out}\n${line}`
    if (next.length + reserve > maxChars) break
    out = next
    included++
  }
  const omitted = lines.length - included
  if (omitted > 0) {
    const marker = markerFor(omitted)
    if (out.length > 0 && out.length + marker.length + 1 <= maxChars) out = `${out}\n${marker}`
    else if (out.length === 0) out = marker.slice(0, maxChars)
  }
  return out
}

const INTENT_RULES = [
  { domain: 'pdf', pattern: /\bpdf\b|\.pdf\b/i, matchSkill: n => n === 'pdf' },
  { domain: 'dingtalk', pattern: /钉钉|dingtalk|\bdws\b|多维表|ai表格/i, matchSkill: n => n.startsWith('dingtalk-') },
  { domain: 'reversing', pattern: /逆向|反编译|脱壳|vmprotect|\bida\b|\bghidra\b|\bfrida\b|(?:解包|提取|反编译|修改).{0,10}\.asar\b|\.asar\b.{0,10}(?:解包|提取|反编译|逆向)|二进制分析|\brea\b/i, matchSkill: n => ['reverse-engineer-anything', 'decompile-reversing', 'reverse-pentest'].includes(n) },
  { domain: 'playwright', pattern: /playwright|无头浏览器|浏览器自动化/i, matchSkill: n => n === 'playwright' },
  { domain: 'screenshot', pattern: /系统截图|桌面截屏|截取屏幕|screenshot/i, matchSkill: n => n === 'screenshot' },
  { domain: 'macos-debug', pattern: /codesign|gatekeeper|keychain|launchd|\.app.{0,6}(?:崩溃|闪退|打不开)/i, matchSkill: n => n === 'macos-app-debug' },
  { domain: 'net-debug', pattern: /抓包|端口冲突|端口被占用|mitmproxy|wireshark|proxy.{0,6}拦截/i, matchSkill: n => n === 'process-net-debug' },
  { domain: 'git-trouble', pattern: /merge conflict|合并冲突|detached head|git.{0,8}恢复|丢失.{0,6}commit|worktree/i, matchSkill: n => n === 'git-troubleshooting' || n === 'using-git-worktrees' },
  { domain: 'deep-research', pattern: /深度调研|deep\s*research|全面调研|技术(?:选型|对比)报告|系统调研/i, optOut: /deep[- ]?research|深度调研|全面调研/i, matchSkill: n => n === 'deep-research' },
  { domain: 'frontend-ui', pattern: /(?:新建|设计|搭建|重做|重构|美化).{0,10}(?:前端页面|网页界面|视觉布局|ui\s*组件|落地页|landing\s*page|(?:仪表盘|dashboard)(?![^\n]{0,12}(?:后端|接口|api\b|sql\b|数据库|查询逻辑|服务)))/i, optOut: /frontend[- ]?design|web[- ]?aesthetics|前端设计/i, matchSkill: n => ['frontend-design', 'web-aesthetics'].includes(n) },
  { domain: 'ssh-setup', pattern: /(?:配置|排查|修复|测试|设置|打通)\s*(?:本机|远程|服务器)?\s*(?<![\w.-])ssh(?![\w.-])\s*(?:访问|连接|登录|免密|密钥|服务|配置|通道|$)|(?<![\w.-])ssh(?![\w.-])\s*(?:连不上|无法连接|免密|密钥|公钥|私钥|登录失败|认证失败|权限拒绝|config\b)|(?<![\w.-])sshd(?![\w.-])/i, optOut: /ssh[- ]?server[- ]?setup/i, matchSkill: n => n === 'ssh-server-setup' },
  { domain: 'library-docs', pattern: /\bcontext7\b|(?:查一下|查询|看看|查阅).{0,16}(?:(?:第三方|外部|官方|最新|库|框架|sdk)\s*(?:文档|api\s*文档|参考)|(?:react|next\.?js|vue|nuxt|svelte|vite|hono|express|prisma|drizzle|tailwind|zod|typescript|node\.?js|python|fastapi|django|rust|tokio|go)\b.{0,12}(?:文档|api|版本差异|迁移|升级))/i, exclude: /(?:咱们|我们|本|当前|这个)项目(?:里|中)?的|本地\s*(?:文档|readme)/i, optOut: /\bcontext7\b/i, matchSkill: n => n === 'context7-mcp' },
  { domain: 'brainstorm-design', pattern: /(?:头脑风暴|brainstorm|先讨论.{0,6}方案|帮我规划.{0,8}(?:架构|设计方案))/i, optOut: /brainstorm|头脑风暴/i, matchSkill: n => n === 'brainstorming' },
  { domain: 'archify', pattern: /archify|架构图谱|代码架构图/i, matchSkill: n => n === 'archify' },
  { domain: 'wb-experts', pattern: /workbuddy.{0,8}专家|专家团|\bwb-[a-z]/i, matchSkill: n => n.startsWith('wb-') },
]
// 低优先级通用工程技能：置于 boost-engineering 之后，避免抢占高风险并发/安全问题的 /boost 提示。
const LATE_INTENT_RULES = [
  { domain: 'code-review', pattern: /代码审查|code\s*review|审查(?:一下)?(?:这个)?\s*(?:pr|diff|代码|提交|改动)|红队(?:审查|审计|复核)/i, optOut: /code[- ]?review|代码审查|红队(?:审查|审计|复核)/i, matchSkill: n => n === 'code-review' },
  { domain: 'systematic-debug', pattern: /(?:根因未明|反复(?:报错|失败)|排查.{0,8}(?:故障|崩溃|异常)|systematic[- ]debug)/i, optOut: /systematic[- ]?debug/i, matchSkill: n => n === 'systematic-debugging' },
]
const CI_PIPELINE_PATTERN = /\b(?:ci\/cd|ci|cd|github(?:\s+actions)?|gitlab|jenkins|circleci|buildkite|argo)\b.{0,16}(?:工作流|workflow|流水线|pipeline)|(?:部署|发布|构建|打包|测试|ci|cd)\s*(?:工作流|workflow|流水线|pipeline)/i
const WORKFLOW_INTENT_PATTERN = /(?:编排|启动|运行|执行).{0,8}(?:多阶段|agent|智能体|任务)?\s*(?:工作流|workflow)|(?:多阶段|跨多模块|批量对多个).{0,12}(?:并行.{0,8}汇总|流水线|工作流)/i
const RALPH_INTENT_PATTERN = /(?<![\w-])\/?ralph(?![\w-])|(?:持续|通宵|自主|独立)\s*(?:循环)?迭代直到.{0,10}(?:通过|完成|收敛)/i
const CLAUSE_NEGATION = /(?:\b(?:do not|don['’]t|without|skip|no need to|avoid)\b|不要|不需要|无需|不用|先别|别再?|勿|禁止|跳过)/i
const GLOBAL_SKILL_OPT_OUT = /(?:\b(?:do not|don['’]t|without|skip)\b|不要|不需要|无需|不用|先别|别|勿|禁止|跳过).{0,16}(?:加载|触发|使用|调用).{0,10}(?:技能|skill)|(?:技能|skill).{0,10}(?:不要|不需要|无需|不用|先别|别|勿|禁止)/i
const INTENT_RESOLVED = /已(?:经)?(?:修复|解决|修好|恢复|排查完|审查完|调研完|处理完|搞定)|修好(?:了)?|已排除|\b(?:already (?:fixed|resolved|reviewed|done)|(?:fixed|resolved) already|was (?:fixed|resolved))\b/i
const EXPLANATION_ONLY = /^(?:请\s*)?(?:帮我\s*)?(?:解释|说明|介绍|什么是|定义|科普|讲讲)|^(?:please\s+)?(?:explain|what (?:is|are)|define)\b/i

function splitIntentClauses(text) {
  return String(text ?? '').split(/[，,。！？；;!?\n]+/).map(c => c.trim()).filter(Boolean)
}

function matchesIntentRule(rule, text, clauses) {
  if (EXPLANATION_ONLY.test(text.trim()) || GLOBAL_SKILL_OPT_OUT.test(text)) return false
  if (clauses.some(c => CLAUSE_NEGATION.test(c) && (rule.pattern.test(c) || (rule.optOut?.test(c) ?? false)))) return false
  const active = clauses.filter(c => !CLAUSE_NEGATION.test(c) && !INTENT_RESOLVED.test(c))
  return active.some(c => rule.pattern.test(c) && !(rule.exclude?.test(c) ?? false))
}

function matchWorkflowTools(text, clauses) {
  if (EXPLANATION_ONLY.test(text.trim())) return []
  const wfOptOut = clauses.some(c => CLAUSE_NEGATION.test(c) && /(?:工作流|workflow|流水线)/i.test(c))
  const ralphOptOut = clauses.some(c => CLAUSE_NEGATION.test(c) && /(?<![\w-])\/?ralph(?![\w-])|迭代循环/i.test(c))
  const active = clauses.filter(c => !CLAUSE_NEGATION.test(c) && !INTENT_RESOLVED.test(c))
  const tools = []
  if (!wfOptOut && active.some(c => WORKFLOW_INTENT_PATTERN.test(c) && !CI_PIPELINE_PATTERN.test(c))) tools.push('workflow')
  if (!ralphOptOut && active.some(c => RALPH_INTENT_PATTERN.test(c))) tools.push('ralph')
  return tools
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'skill-search'

/** The agent, tools, and skills services must exist before these tools can register. */
export const inject = ['agents', 'tools', 'skills']

const MAX_RESULTS = 20

// 即使工作流允许模型自主调用，也尊重用户明确拒绝使用它的请求。
const BOOST_OPT_OUT = /(?:\b(?:do not|don['’]t|without)\b|不要|不需要|无需|先别|别用|勿|禁止).{0,24}(?:\bboost\b|深度工程|多智能体)|(?:\bboost\b|深度工程|多智能体).{0,16}(?:不要|不需要|无需|先别|别用|勿|禁止)/i
const BOOST_RISK = /(?:并发|异步).{0,8}(?:乱序|互相覆盖|审计|冲突|bug|问题)|竞态|死锁|疑难回归|根因未明|跨层(?:故障|改动|重构)|高风险.{0,6}(?:跨层|重构|改动)|架构.{0,6}(?:重构|改造)|跨模块.{0,8}(?:重构|改造|状态问题)|偶发.{0,8}(?:失败|错误|超时|崩溃)|\b(?:race conditions?|deadlocks?|flaky tests?|heisenbugs?|intermittent (?:failures?|bugs?)|cross-layer refactor|concurrency audit)\b/i
const BOOST_ACTION = /定位|找(?:出)?根因|排查|调查|复现|修复|解决|重构|改造|改动|审计|审查|评估|\b(?:diagnose|debug|investigate|reproduce|fix|troubleshoot|refactor|audit|review|redesign|find the root cause)\b/i
const BOOST_RESOLVED = /已(?:经)?(?:修复|解决|修好|恢复)|修好(?:了)?|已排除|\b(?:already (?:fixed|resolved)|(?:fixed|resolved) already|was (?:fixed|resolved))\b/i
const BOOST_EXPLANATION = /^(?:请\s*)?(?:帮我\s*)?(?:解释|说明|介绍|什么是|定义)|^(?:please\s+)?(?:explain|what (?:is|are)|define)\b/i

function matchesBoostRequest(text) {
  if (BOOST_OPT_OUT.test(text) || BOOST_EXPLANATION.test(text.trim())) return false
  const clauses = text.split(/[，,。！？；;!?\n]+/).filter(clause => !BOOST_RESOLVED.test(clause))
  return clauses.some(clause => BOOST_RISK.test(clause)) && clauses.some(clause => BOOST_ACTION.test(clause))
}

/** Minimal JSON schema compiler for tool parameters (zero dependencies). */
function toJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, meta] of Object.entries(spec || {})) {
    const prop = { type: meta.type }
    if (meta.description) prop.description = meta.description
    properties[key] = prop
    if (meta.required) required.push(key)
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

function renderLoadedSkillText(skill, fallbackName) {
  const skillName = skill.name ?? fallbackName
  const base = skill.resourceBase
  const origin = {
    provider: skill.provider ?? null,
    source: skill.source ?? null,
    path: skill.path ?? null,
    resourceKind: base?.kind ?? null,
    resourceLocation: base?.path ?? base?.url ?? base?.description ?? null,
  }
  return {
    skillName,
    text: `技能 ${skillName} 的当前指引（替代此前同名技能版本；仅用于本任务适用部分）：\n来源：${JSON.stringify(origin)}\n\n${extractSkillBody(skill)}`,
  }
}

/** Register the two on-demand skill tools and optional LEAN capability/gesture hooks. */
export function apply(ctx, config = {}) {
  const injectCapabilityManifest = config?.injectCapabilityManifest === true
  const skillIntentNudge = config?.skillIntentNudge === true
  const restoreSlashGesture = config?.restoreSlashGesture !== false
  // Delegation children keep `skill_load` but reset heavy context (opt1). Their
  // manifest is still worth injecting — a child has no other way to learn the
  // catalog — yet it must be switchable for presets that trade it for tokens.
  const capabilityManifestForSubagents = config?.capabilityManifestForSubagents !== false
  const maxSkillManifestChars = Number.isSafeInteger(config?.maxSkillManifestChars) && config.maxSkillManifestChars > 200
    ? config.maxSkillManifestChars
    : DEFAULT_MAX_SKILL_MANIFEST_CHARS
  const maxPluginManifestChars = Number.isSafeInteger(config?.maxPluginManifestChars) && config.maxPluginManifestChars > 200
    ? config.maxPluginManifestChars
    : DEFAULT_MAX_PLUGIN_MANIFEST_CHARS
  const usageStorePath = typeof config?.usageStorePath === 'string' && config.usageStorePath.trim().length > 0
    ? config.usageStorePath.trim()
    : undefined

  const isSubagent = agent => (agent?.session?.header?.delegationDepth ?? 0) > 0

  // alpha.3 resolves tools through a private root installed by
  // `prepareToolRegistry`; `toolRegistryView` reads the registry state that call
  // fills in asynchronously, so reading it before `ready` settles throws and the
  // plugin index would silently render empty for the whole session. Kick the
  // preparation off at apply time and await it before the first read.
  let registryReady = null
  const ensureRegistry = () => {
    if (registryReady !== null) return registryReady
    registryReady = (async () => {
      if (typeof ctx.tools?.setRoot !== 'function') return
      await prepareToolRegistry(ctx)
    })().catch(error => {
      // 失败不缓存：下个请求重试，避免插件索引永久为空并持久化只含技能的残缺清单。
      registryReady = null
      ctx.logger?.warn?.(`${name}: tool registry preparation failed: ${error?.message ?? error}`)
      throw error
    })
    return registryReady
  }

  /**
   * Messages a seeded session inherits from its parent (fork/`subagent_fork`).
   * `ownEvents()` returns only this session's own log entries, so a fork looks
   * empty and the parent's manifest plus loaded skill bodies get re-injected as
   * 15–23KB of duplicate context. `deriveMessages()` is the surface the model
   * actually receives, which is exactly the question being asked ("is this
   * already in context?"), and it stays correct after compaction because
   * compaction rewrites that surface.
   */
  const inheritedMessages = session => {
    const inherited = Number(session?.inheritedEventCount)
    if (!(inherited > 0)) return []
    try {
      const derived = session.deriveMessages?.()
      return Array.isArray(derived) ? derived : []
    } catch {
      return []
    }
  }

  const loaded = new WeakMap()
  const versionsFor = session => {
    let versions = loaded.get(session)
    if (!versions) {
      versions = new Map()
      for (const event of ownSessionEvents(session)) observeSkill(versions, event)
      for (const message of inheritedMessages(session)) acceptSkill(versions, message)
      loaded.set(session, versions)
    }
    return versions
  }

  const manifestStates = new WeakMap()
  const manifestStateFor = session => {
    let state = manifestStates.get(session)
    if (!state) {
      state = freshManifestState()
      for (const event of ownSessionEvents(session)) observeManifest(state, event)
      if (state.manifestDigest === null) {
        const inherited = freshManifestState()
        for (const message of inheritedMessages(session)) acceptManifest(inherited, message)
        state.manifestDigest = inherited.manifestDigest
        state.frozenSkillNames = inherited.frozenSkillNames
        state.frozenGatewayUnits = inherited.frozenGatewayUnits
        for (const domain of inherited.nudgedDomains) state.nudgedDomains.add(domain)
      }
      manifestStates.set(session, state)
    }
    return state
  }

  if (typeof ctx.on === 'function') {
    ctx.on('session/event', (session, event) => {
      const versions = loaded.get(session)
      if (versions) observeSkill(versions, event)
      const mstate = manifestStates.get(session)
      if (mstate) observeManifest(mstate, event)
    })
    ctx.on('session/disposed', session => {
      if (session) {
        loaded.delete(session)
        manifestStates.delete(session)
      }
    })

    const lookupFor = (agent, signal) => {
      const session = agent?.session
      const wd = agent?.ctx?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory')
      let remoteHost
      try {
        remoteHost = session && typeof wd?.host === 'function' ? wd.host(session) : undefined
      } catch { remoteHost = undefined }
      if (remoteHost !== undefined && typeof remoteHost.id === 'string' && remoteHost.id.length > 0) {
        return {
          scope: agent ?? ctx,
          ...(typeof remoteHost.cwd === 'string' && remoteHost.cwd.length > 0 ? { cwd: remoteHost.cwd } : {}),
          host: remoteHost.id,
          signal,
        }
      }
      let liveCwd
      try {
        const dir = session && typeof wd?.get === 'function' ? wd.get(session) : undefined
        if (typeof dir === 'string' && dir.length > 0) liveCwd = dir
      } catch { /* fall back to session.header.cwd */ }
      return {
        scope: agent ?? ctx,
        cwd: liveCwd ?? session?.header?.cwd,
        signal,
      }
    }

    const scopeKeyFor = (agent, signal) => {
      const current = lookupFor(agent, signal)
      return `${current.host ?? ''}\0${current.cwd ?? ''}`
    }

    ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
      const decision = await next()
      if (decision?.kind === 'reject' || !agent?.session || signal?.aborted) return decision
      const session = agent.session
      const lookup = lookupFor(agent, signal)
      const scopeKey = scopeKeyFor(agent, signal)
      const scopeChanged = () => scopeKeyFor(agent, signal) !== scopeKey
      const added = []
      const pendingMessages = Array.isArray(decision.messages) ? decision.messages : []
      // Mirror `dsh-agent-instructions`: an empty step-1 decision is how the host
      // winds down a turn with nothing to send. Injecting here would force a
      // full-context request nobody asked for, so leave that decision untouched.
      if (step === 1 && pendingMessages.length === 0) return decision

      // Snapshot skill versions including pending messages in this step.
      const versions = new Map(versionsFor(session))
      for (const msg of pendingMessages) acceptSkill(versions, msg)

      const mstate = manifestStateFor(session)
      const effManifest = {
        manifestDigest: mstate.manifestDigest,
        nudgedDomains: new Set(mstate.nudgedDomains),
      }
      for (const msg of pendingMessages) acceptManifest(effManifest, msg)

      let catalogRequest
      const getCatalog = () => catalogRequest ??= observeCatalog(ctx.skills, lookup)

      // 1. Dynamic compact capability manifest (once per session + once after real compaction).
      // 旧版回执仅含摘要。首次恢复时核对一次当前清单，内容一致则静默重建基线。
      const restoreLegacy = step === 1 && mstate.manifestDigest !== null && !mstate.frozenSkillNames
      if (injectCapabilityManifest && (effManifest.manifestDigest === null || restoreLegacy)
        && (capabilityManifestForSubagents || !isSubagent(agent))) {
        try {
          await ensureRegistry()
          if (scopeChanged()) return decision
          const catalog = await getCatalog()
          if (scopeChanged()) return decision
          // A timeout/fault in one provider is not evidence that its skills are
          // absent. Retry at the next request boundary instead of persisting a
          // partial, misleading once-per-session manifest.
          const usageScores = usageStorePath ? loadSkillUsageScores(usageStorePath) : undefined
          const skillBlock = catalog.complete ? renderCompactSkillCatalog(catalog.skills, maxSkillManifestChars, usageScores) : ''
          const pluginBlock = catalog.complete ? renderDynamicPluginIndex(ctx, agent, maxPluginManifestChars) : ''
          const sections = []
          if (skillBlock) {
            sections.push([
              '### 本机可用技能（实时目录）',
              '当任务命中下列任一技能场景时，**优先直接调用 `skill_load({"name":"<技能名>"})`** 加载专业工作流（无需先 `skill_search`）；用户显式 `/技能名` 仅对 user-invocable 技能自动注入正文，其余请用 `skill_load` 按名加载。',
              skillBlock,
            ].join('\n'))
          }
          if (pluginBlock) {
            sections.push([
              '### 本机已挂载插件与 MCP 能力（经 `tool_gateway` 调用）',
              '下列工具已注册，但此清单不代表服务连接或账号已就绪。通过 `tool_gateway` 按需 `search`、`describe`、`call`；若未列出，先按关键词查询当前目录。',
              pluginBlock,
            ].join('\n'))
          }
          if (sections.length > 0) {
            const text = `【LEAN 动态能力清单】本会话已激活以下实时技能与插件能力：\n\n${sections.join('\n\n')}`
            const digest = contentDigest(text)
            const messageId = `lean-capabilities-${randomUUID()}`
            const snapshot = {
              messageId,
              skills: new Set(catalog.skills.filter(s => allowsModel(s, true)).map(s => s.name)),
              gatewayUnits: summarizeGatewayUnits(collectGatewayToolNames(ctx, agent)),
            }
            if (restoreLegacy && digest === mstate.manifestDigest) {
              mstate.frozenSkillNames = snapshot.skills
              mstate.frozenGatewayUnits = snapshot.gatewayUnits
            } else {
              mstate.pendingSnapshot = snapshot
              added.push({
                id: messageId,
                role: 'user',
                content: [{ type: 'text', text }],
                source: {
                  kind: CAPABILITY_KIND,
                  form: 'notice',
                  summary: '已注入技能与插件动态能力清单',
                  capabilities: { version: 1, digest, ...catalogReceipt(snapshot) },
                },
              })
              effManifest.manifestDigest = digest
            }
          }
        } catch (error) {
          if (signal?.aborted) throw error
          ctx.logger?.warn?.(`${name}: capability manifest generation failed: ${error?.message ?? error}`)
        }
      } else if (injectCapabilityManifest && step === 1 && effManifest.manifestDigest !== null
        && mstate.frozenSkillNames instanceof Set && !isSubagent(agent)) {
        // 1b. Compaction-window freeze (MiniMax §3.2 / §3.4): never mutate the earlier
        //     manifest prefix when skills or MCP/gateway tools change mid-window;
        //     append a compact trailing delta notice and advance frozen sets ONLY
        //     upon durable `user/message` commit.
        try {
          await ensureRegistry()
          if (scopeChanged()) return decision
          const catalog = await getCatalog()
          if (scopeChanged()) return decision
          if (catalog.complete) {
            const currentSkills = new Set(catalog.skills.filter(s => allowsModel(s, true)).map(s => s.name))
            const currentGatewayUnits = summarizeGatewayUnits(collectGatewayToolNames(ctx, agent))
            const prevGateway = mstate.frozenGatewayUnits instanceof Set ? mstate.frozenGatewayUnits : new Set()
            const addedItems = [
              ...[...currentSkills].filter(n => !mstate.frozenSkillNames.has(n)),
              ...[...currentGatewayUnits].filter(u => !prevGateway.has(u)),
            ].sort()
            const removedItems = [
              ...[...mstate.frozenSkillNames].filter(n => !currentSkills.has(n)),
              ...[...prevGateway].filter(u => !currentGatewayUnits.has(u)),
            ].sort()
            if (addedItems.length > 0 || removedItems.length > 0) {
              const parts = []
              if (addedItems.length > 0) {
                const shown = addedItems.slice(0, MAX_DELTA_NAMES).map(n => `\`${n}\``).join('、')
                parts.push(`新增：${shown}${addedItems.length > MAX_DELTA_NAMES ? ` 等 ${addedItems.length} 项` : ''}`)
              }
              if (removedItems.length > 0) {
                const shown = removedItems.slice(0, MAX_DELTA_NAMES).map(n => `\`${n}\``).join('、')
                parts.push(`移除：${shown}${removedItems.length > MAX_DELTA_NAMES ? ` 等 ${removedItems.length} 项` : ''}`)
              }
              const messageId = `lean-capability-delta-${randomUUID()}`
              mstate.pendingSnapshot = {
                messageId,
                skills: currentSkills,
                gatewayUnits: currentGatewayUnits,
              }
              added.push({
                id: messageId,
                role: 'user',
                content: [{
                  type: 'text',
                  text: `<capability-delta>\n本压缩窗口内能力目录已热更新（前置清单保持冻结以保 KV 缓存）：${parts.join('；')}。新增技能直调 \`skill_load\`，新增工具经 \`tool_gateway\` 调用。\n</capability-delta>`,
                }],
                source: {
                  kind: CAPABILITY_DELTA_KIND,
                  form: 'notice',
                  summary: '窗口内技能与工具热更新尾注',
                  capabilities: { version: 1, ...catalogReceipt(mstate.pendingSnapshot) },
                },
              })
            }
          }
        } catch (error) {
          if (signal?.aborted) throw error
          ctx.logger?.warn?.(`${name}: capability delta check failed: ${error?.message ?? error}`)
        }
      }

      // 2. Restore user `/skill-name` slash gesture injection (parity with dsh-tool-skill).
      let explicitSkillInvoked = false
      if (restoreSlashGesture) {
        const gestured = invokedSkillNames(messages)
        for (const reqName of gestured) {
          try {
            const skill = await ctx.skills.get(reqName, lookup)
            signal?.throwIfAborted()
            if (scopeChanged()) return decision
            if (!skill || !allowsUser(skill)) continue
            if (extractSkillBody(skill).length === 0) continue
            explicitSkillInvoked = true
            const { skillName, text } = renderLoadedSkillText(skill, reqName)
            const digest = contentDigest(text)
            if (versions.get(skillName) === digest) continue
            versions.set(skillName, digest)
            if (usageStorePath) void recordSkillUsageAsync(usageStorePath, skillName)
            added.push({
              id: `skill-gesture-${skillName}-${randomUUID()}`,
              role: 'user',
              content: [{ type: 'text', text }],
              source: { kind: 'skill-invocation', name: skillName, form: 'instructions' },
            })
          } catch (error) {
            if (signal?.aborted) throw error
            ctx.logger?.warn?.(`${name}: slash skill "${reqName}" failed: ${error?.message ?? error}`)
          }
        }
      }

      // 2b. Re-inject active in-turn workflow skills lost to a mid-turn compaction (e.g. /boost).
      if (mstate.compactedReinjectSkills.size > 0) {
        for (const activeName of [...mstate.compactedReinjectSkills]) {
          try {
            const skill = await ctx.skills.get(activeName, lookup)
            signal?.throwIfAborted()
            if (!skill || extractSkillBody(skill).length === 0) {
              mstate.compactedReinjectSkills.delete(activeName)
              continue
            }
            const { skillName, text } = renderLoadedSkillText(skill, activeName)
            const restoredText = `上下文刚刚压缩，已自动恢复本轮激活的工作流技能 ${skillName}（请继续严格遵循其阶段与独立复核要求）：\n\n${text}`
            const digest = contentDigest(restoredText)
            if (versions.get(skillName) === digest) {
              mstate.compactedReinjectSkills.delete(activeName)
              continue
            }
            versions.set(skillName, digest)
            // Keep `activeName` in `compactedReinjectSkills` until durable commit (`acceptManifest`),
            // so a rejected or aborted step does not drop active workflow-skill recovery.
            added.push({
              id: `skill-reanchor-${skillName}-${randomUUID()}`,
              role: 'user',
              content: [{ type: 'text', text: restoredText }],
              source: { kind: 'skill-invocation', name: skillName, form: 'instructions' },
            })
          } catch (error) {
            if (signal?.aborted) throw error
            ctx.logger?.warn?.(`${name}: compacted skill re-inject "${activeName}" failed: ${error?.message ?? error}`)
          }
        }
      }

      // 3. Zero-resident-cost skill intent nudge for high-precision human prompts.
      let pendingNudge
      const hasInjectedSkillThisStep = explicitSkillInvoked || added.some(m => m?.source?.kind === 'skill-invocation')
      if (skillIntentNudge && !isSubagent(agent) && !hasInjectedSkillThisStep && Array.isArray(messages) && messages.length > 0) {
        const userRequests = []
        for (const msg of messages) {
          if (msg?.source?.kind !== 'user' || !Array.isArray(msg.content)) continue
          const text = msg.content.filter(block => block?.type === 'text' && typeof block.text === 'string')
            .map(block => block.text).join('\n')
          if (text.length > 0) userRequests.push(text)
        }
        const latestRequest = userRequests.at(-1) ?? ''
        if (latestRequest.length > 0) {
          try {
            const clauses = splitIntentClauses(latestRequest)
            const matchedRules = INTENT_RULES.filter(r => !effManifest.nudgedDomains.has(r.domain) && matchesIntentRule(r, latestRequest, clauses))
            if (!effManifest.nudgedDomains.has('boost-engineering') && !GLOBAL_SKILL_OPT_OUT.test(latestRequest) && matchesBoostRequest(latestRequest)) {
              matchedRules.push({ domain: 'boost-engineering', subsumesLower: true, matchSkill: n => n === 'boost' })
            }
            for (const r of LATE_INTENT_RULES) {
              if (!effManifest.nudgedDomains.has(r.domain) && matchesIntentRule(r, latestRequest, clauses)) matchedRules.push(r)
            }
            if (matchedRules.length > 0 && !scopeChanged()) {
              const { skills: allSkills, complete } = await getCatalog()
              if (scopeChanged()) return decision
              // 目录不完整时不要基于部分结果宣称已安装技能或诱导加载。
              const usableNames = complete ? allSkills.filter(s => allowsModel(s, true)).map(s => s.name) : []
              for (const rule of matchedRules) {
                const candidates = usableNames.filter(n => rule.matchSkill(n))
                if (candidates.length === 0) continue
                if (candidates.some(n => versions.has(n))) {
                  if (rule.subsumesLower) break
                  continue
                }
                const shown = candidates.slice(0, 3)
                const primary = shown[0]
                pendingNudge = {
                  domain: rule.domain,
                  notice: {
                    id: `lean-skill-nudge-${rule.domain}-${randomUUID()}`,
                    role: 'user',
                    content: [{
                      type: 'text',
                      text: `技能匹配提示：当前请求命中已安装技能 ${shown.map(n => `\`${n}\``).join('、')}；如未明确跳过，请在本步直接调用 skill_load({"name":"${primary}"})（可与只读探测同轮并行）加载专用流程。`,
                    }],
                    source: {
                      kind: NUDGE_KIND,
                      form: 'notice',
                      summary: `技能匹配提示（${rule.domain}）`,
                      domain: rule.domain,
                    },
                  },
                }
                break // At most one nudge per step to keep prompt minimal.
              }
            }
            const wantedWfTools = !pendingNudge && !effManifest.nudgedDomains.has('workflow-orchestration')
              ? matchWorkflowTools(latestRequest, clauses)
              : []
            if (wantedWfTools.length > 0 && !scopeChanged()) {
              await ensureRegistry()
              if (scopeChanged()) return decision
              const gatewaySet = new Set(collectGatewayToolNames(ctx, agent))
              const wfTools = wantedWfTools.filter(t => gatewaySet.has(t))
              if (wfTools.length > 0) {
                pendingNudge = {
                  domain: 'workflow-orchestration',
                  notice: {
                    id: `lean-skill-nudge-workflow-${randomUUID()}`,
                    role: 'user',
                    content: [{
                      type: 'text',
                      text: `工作流能力提示：当前任务适合多阶段编排或自主迭代，已挂载 ${wfTools.map(t => `\`${t}\``).join('、')}；请直接调用 tool_gateway({"action":"describe","names":${JSON.stringify(wfTools)}}) 查看参数并编排执行（机械多文件扇出优先用单次 \`run_code\`）。`,
                    }],
                    source: {
                      kind: NUDGE_KIND,
                      form: 'notice',
                      summary: '工作流能力提示（workflow-orchestration）',
                      domain: 'workflow-orchestration',
                    },
                  },
                }
              }
            }
          } catch (error) {
            if (signal?.aborted) throw error
            ctx.logger?.warn?.(`${name}: skill intent nudge failed: ${error?.message ?? error}`)
          }
        }
      }

      let nextDecision = added.length > 0 ? { ...decision, messages: [...pendingMessages, ...added] } : decision
      if (pendingNudge !== undefined) {
        const { accepted, decision: arbitrated } = arbitrateStepNotice(session, step, nextDecision, pendingNudge.notice, {
          mandatory: false,
          priority: 30,
          onDisplaced: () => { effManifest.nudgedDomains.delete(pendingNudge.domain) },
        })
        if (accepted) {
          effManifest.nudgedDomains.add(pendingNudge.domain)
          nextDecision = arbitrated
        }
      }
      return nextDecision
    })

    // 4. Bounded Phase-D red-team gate for explicit user `/boost` turns that ran
    //    multi-step work without launching any independent subagent or workflow.
    ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
      if (!restoreSlashGesture || signal?.aborted || !agent?.session || isSubagent(agent)) return
      if (typeof agent.inject !== 'function') return
      const state = manifestStateFor(agent.session)
      if (!state.explicitBoostThisTurn || state.turnDelegated || state.boostGateNudged) return
      if (state.turnToolCalls < BOOST_GATE_MIN_TOOL_CALLS) return
      state.boostGateNudged = true
      agent.inject({
        id: `lean-boost-gate-${String(turn ?? '0')}-${randomUUID()}`,
        role: 'user',
        content: [{
          type: 'text',
          text: 'Boost 阶段 D 独立复核闸门：本轮由用户显式 `/boost` 启动且已执行多步分析/改动，但尚未启动任何独立子代理（`subagent` / `subagent_fork` / `workflow`）做并行取证或独立只读红队反证审查。请在收口前至少派发 1 个干净的只读 `subagent` 对当前核心结论或改动做反证红队审查；若确有客观阻塞无法委派，请在最终回复中向用户明确说明未执行独立复核的原因。',
        }],
        source: {
          kind: BOOST_GATE_KIND,
          form: 'notice',
          summary: 'Boost Phase-D independent red-team review gate',
        },
      })
    })
  }

  /** CJK→English aliases: Chinese queries need English keywords to reach
   * English skill names (e.g. 表格 → xlsx). Each alias's words are OR
   * alternatives for one query term; different terms stay AND. */
  const CJK_ALIASES = [
    ['浏览器', 'browser'], ['网页', 'web browser'], ['桌面', 'desktop'], ['屏幕', 'screen'],
    ['表格', 'xlsx spreadsheet excel'], ['文档', 'document docx word'],
    ['转换', 'convert'], ['图片', 'image picture photo'],
    ['游戏', 'game'], ['截图', 'screenshot screen'],
    ['网络', 'web crawl'], ['爬虫', 'crawl crawl4ai'],
    ['逆向', 'reverse decompile'], ['调试', 'debug'], ['终端', 'terminal'],
    ['生成图', 'image generate'], ['幻灯片', 'pptx slides'],
    ['海报', 'poster'], ['验证', 'verify verification'],
    ['澄清', 'clarify clarification ambiguous brainstorming'],
    ['工作树', 'worktree worktrees'], ['搜索', 'search find'],
  ]

  /** Split concatenated known CJK aliases without changing Latin tokenization. */
  const aliasTerms = [...CJK_ALIASES].sort((a, b) => b[0].length - a[0].length).map(([term]) => term)
  const splitAliases = (text) => {
    const raw = (text || '').toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean)
    const result = []
    for (const token of raw) {
      let rest = token
      while (rest.length > 0) {
        const at = aliasTerms
          .map((term) => [term, rest.indexOf(term)])
          .filter(([, index]) => index >= 0)
          .sort((a, b) => a[1] - b[1] || b[0].length - a[0].length)[0]
        if (at === undefined) {
          result.push(rest)
          break
        }
        const [term, index] = at
        if (index > 0) result.push(rest.slice(0, index))
        result.push(term)
        rest = rest.slice(index + term.length)
      }
    }
    return result
  }

  const expandTokenGroups = (raw) => {
    const groups = []
    for (const token of raw) {
      let candidates = null
      for (const [cjk, english] of CJK_ALIASES) {
        if (token === cjk || english.split(' ').includes(token)) {
          candidates = [cjk, ...english.split(' ')]
          break
        }
      }
      groups.push(candidates ?? [token])
    }
    return groups
  }

  const ALWAYS_CONCURRENCY_SAFE = () => true

  ctx.tools.register({
    name: 'skill_search',
    host: 'independent',
    isConcurrencySafe: ALWAYS_CONCURRENCY_SAFE,
    description: 'Discover a specialized workflow when the task needs one and no suitable skill is already known. Returns matching names and applicability, not a checklist to load in full. Ordinary work with sufficient context needs no skill lookup. Use skill_load only for a relevant workflow, and reuse valid instructions already in context.',
    parameters: toJsonSchema({
      query: { type: 'string', required: true, description: 'search keywords (e.g. "pdf", "obsidian", "game review")' },
      explain: { type: 'boolean', description: 'With an exact skill name in query, inspect the selected origin and same-name shadowing in this session. Does not load instructions.' },
    }),
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args, exec) {
      const query = String(args.query ?? '').trim().toLowerCase()
      const agent = exec?.agent
      const session = agent?.session
      const wd = agent?.ctx?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory')
      let remoteHost
      try { remoteHost = session && typeof wd?.host === 'function' ? wd.host(session) : undefined } catch { remoteHost = undefined }
      let liveCwd
      try {
        const dir = session && typeof wd?.get === 'function' ? wd.get(session) : undefined
        if (typeof dir === 'string' && dir.length > 0) liveCwd = dir
      } catch { /* fall back */ }
      const lookup = remoteHost !== undefined && typeof remoteHost.id === 'string' && remoteHost.id.length > 0
        ? { scope: agent ?? ctx, ...(typeof remoteHost.cwd === 'string' && remoteHost.cwd.length > 0 ? { cwd: remoteHost.cwd } : {}), host: remoteHost.id, signal: exec?.signal }
        : { scope: agent ?? ctx, cwd: liveCwd ?? session?.header?.cwd, signal: exec?.signal }
      if (args.explain === true) {
        const report = await explainSkill(ctx.skills, query, lookup, () => observeCatalog(ctx.skills, lookup), allowsModel)
        return { text: JSON.stringify(report, null, 2) }
      }
      const wanted = expandTokenGroups(splitAliases(query))
      const { skills, complete } = await observeCatalog(ctx.skills, lookup)
      const matches = skills.filter((skill) => {
        if (wanted.length === 0 || !allowsModel(skill, true) || typeof skill.name !== 'string') return false
        if (skill.name.toLowerCase() === query) return true
        const haystack = [skill.name, skill.description, skill.whenToUse].filter(value => typeof value === 'string').join(' ').toLowerCase()
        return wanted.every((group) => group.some((candidate) => haystack.includes(candidate)))
      })
      const exact = matches.findIndex(skill => skill.name.toLowerCase() === query)
      if (exact > 0) matches.unshift(...matches.splice(exact, 1))
      const lines = matches.slice(0, MAX_RESULTS).map(skill => {
        const desc = shortDesc(skill.description, 200)
        return desc ? `- ${skill.name}: ${desc}` : `- ${skill.name}`
      })
      const incomplete = 'Skill catalog incomplete; retry skill_search if a needed skill is missing.'
      if (lines.length === 0) return { text: complete ? 'No skills match. Use skill_search with other keywords.' : incomplete }
      const extra = matches.length > MAX_RESULTS ? `\n…(${matches.length - MAX_RESULTS} more)` : ''
      return { text: `Matching skills (${matches.length}):\n${lines.join('\n')}${extra}\n\nLoad one with skill_load (exact name).${complete ? '' : `\n${incomplete}`}` }
    },
  })

  ctx.tools.register({
    name: 'skill_load',
    host: 'independent',
    isConcurrencySafe: ALWAYS_CONCURRENCY_SAFE,
    description: 'Load a specialized skill workflow by exact name (see the session capability manifest or skill_search). Reuses unchanged text already delivered or pending, reloads changed content, and permits reloading after compaction; loading a skill is not an approval or task-completion checkpoint.',
    parameters: toJsonSchema({
      name: { type: 'string', required: true, description: 'exact skill name (kebab-case, from the capability manifest or skill_search)' },
    }),
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_a, v) => [{ type: 'text', text: v.text }],
    },
    async execute(args, exec) {
      try {
        const agent = exec?.agent
        if (!agent?.session) throw new Error('skill_load requires an agent context.')
        const wd = agent.ctx?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory')
        let remoteHost
        try { remoteHost = typeof wd?.host === 'function' ? wd.host(agent.session) : undefined } catch { remoteHost = undefined }
        let liveCwd
        try {
          const dir = typeof wd?.get === 'function' ? wd.get(agent.session) : undefined
          if (typeof dir === 'string' && dir.length > 0) liveCwd = dir
        } catch { /* fall back */ }
        const lookup = remoteHost !== undefined && typeof remoteHost.id === 'string' && remoteHost.id.length > 0
          ? { scope: agent, ...(typeof remoteHost.cwd === 'string' && remoteHost.cwd.length > 0 ? { cwd: remoteHost.cwd } : {}), host: remoteHost.id, signal: exec?.signal }
          : { scope: agent, cwd: liveCwd ?? agent.session.header.cwd, signal: exec?.signal }
        const summary = (await ctx.skills.list(lookup)).find(skill => skill.name === args.name)
        if (!summary || !allowsModel(summary, true)) return unavailable()
        const skill = await ctx.skills.get(args.name, lookup)
        if (!skill || !allowsModel(skill, !('invocation' in summary))) return unavailable()
        const body = extractSkillBody(skill)
        if (body.length === 0) {
          return { text: `Skill "${args.name}" has no loadable body.` }
        }
        const { skillName, text } = renderLoadedSkillText(skill, args.name)
        const versions = new Map(versionsFor(agent.session))
        for (const message of agent.inbox?.nextStep ?? []) acceptSkill(versions, message)
        if (versions.get(skillName) === contentDigest(text)) {
          return { text: `Skill "${skillName}" is already loaded unchanged (delivered or pending); reuse its applicable instructions.` }
        }
        // Queue the skill content as a non-waking next-step context message,
        // exactly like dsh-tool-skill's invocation injection.
        const message = {
          id: `skill-load-${skillName}-${randomUUID()}`,
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: 'skill-invocation', name: skillName, form: 'instructions' },
        }
        const queued = agent.inbox?.nextStep?.findLast(item =>
          item.id?.startsWith('skill-load-') && item.source?.kind === 'skill-invocation' &&
          item.source.form === 'instructions' && item.source.name === skillName)
        const replaced = queued && typeof agent.inbox.replace === 'function' && agent.inbox.replace(queued.id, message)
        if (!replaced) agent.inject(message)
        if (usageStorePath) void recordSkillUsageAsync(usageStorePath, skillName)
        return { text: `Skill "${skillName}" loaded; use the applicable workflow and continue the original task.` }
      } catch (error) {
        const known = skillFailureText(error, args.name)
        if (known !== undefined) return { text: known }
        // Preserve native error/cancellation classification and the original cause.
        throw error
      }
    },
  })
}

/** Extract the model-facing body of a loaded skill definition. */
function extractSkillBody(skill) {
  return typeof skill?.content === 'string' ? skill.content : ''
}
