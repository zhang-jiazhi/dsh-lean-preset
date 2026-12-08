/**
 * Global working rules loader for LEAN (opt11).
 *
 * Supports two modes:
 *   - `mode: 'hybrid'` (default for backward-compatible unit tests): injects
 *     section 0 + topic catalog before step 1; topics 1-8 loaded via `rule_load`.
 *   - `mode: 'full'` (enabled in LEAN opt11): injects ALL sections (0-8) once
 *     per session (and after real compaction) with official-grade mandatory
 *     authority framing, and automatically inlines project-level AGENTS.md /
 *     CLAUDE.md files within `inlineProjectRulesMaxBytes` (default 8192).
 *
 * Delivery is durable, not attempted: receipts record the chapters they
 * carried, so a resumed or forked session is not re-injected, a legacy
 * core-only session is upgraded with the missing chapters exactly once, and a
 * full-mode session resyncs changed, new or removed chapters in one bounded
 * step. An empty first step is left untouched (the host winds such a turn down
 * without a model call), and project rules are read through the official
 * `ctx.fs` service with reference-only degradation when a read is not allowed.
 */
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { isFailedCompaction, ownSessionEvents } from './compaction-epoch.mjs?release=20260924-failed-compaction'

export const name = 'lean-rules'
export const inject = ['tools']
const MAX_SOURCE_BYTES = 1024 * 1024
const MAX_MESSAGE_BYTES = 65536
const MAX_LOAD_SECTIONS = 3
const MAX_STEP_MESSAGES = 2
const DEFAULT_INLINE_PROJECT_BYTES = 8192

const NOTICE_SUMMARY = {
  core: '已注入全局工作规则',
  topics: '已更新已加载的专项规则',
  error: '全局规则读取失败',
  upgrade: '已更新全局规则中发生变化或此前缺失的章节',
  refresh: '已按请求全量刷新全局规则',
}
const digest = text => createHash('sha256').update(text).digest('hex')
const heading = section => `## ${section.number}. ${section.title}\n\n${section.body}`

/** Parse stable numbered sections; a leading applicability line is catalog metadata. */
export function parseRules(text) {
  const sections = []
  const numbers = new Set()
  let current
  let fence
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const marker = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      current?.lines.push(line)
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined
      continue
    }
    if (marker) {
      fence = marker[1]
      current?.lines.push(line)
      continue
    }
    const match = /^##\s+(\d+)\.\s+(.+)$/.exec(line)
    if (match) {
      const number = Number(match[1])
      if (!Number.isSafeInteger(number) || numbers.has(number)) throw new Error(`Invalid or duplicate rule section: ${match[1]}`)
      numbers.add(number)
      current = { number, title: match[2].trim(), lines: [] }
      sections.push(current)
    } else current?.lines.push(line)
  }
  return sections.map(({ lines, ...section }) => {
    const first = lines.findIndex(line => line.trim())
    const metadata = first < 0 ? null : /^>\s*适用[：:]\s*(.+)$/.exec(lines[first])
    const trigger = metadata?.[1].trim() ?? ''
    if (metadata) lines.splice(first, 1)
    const body = lines.join('\n').trim()
    if (!body) throw new Error(`Empty rule section: ${section.number}`)
    const value = { ...section, body, trigger }
    return { ...value, digest: digest(heading(value)), firstLine: body.split('\n')[0].replace(/^[-*]\s*/, '').slice(0, 100) }
  })
}

const ALIASES = [
  ['核心', 'core'], ['红线', 'red line'], ['证据', 'evidence'],
  ['输出', 'output'], ['记录', 'record notes session'], ['编码', 'coding code'],
  ['排障', 'debug troubleshooting'], ['本机', 'machine local'], ['第三方', 'third party'],
  ['规则', 'rule'], ['目录', 'index'], ['修改', 'change edit'], ['验证', 'verify'],
  ['恢复', 'resume recover'], ['直接执行', 'execute'], ['会话', 'session'],
]
const aliasTerms = ALIASES.map(([term]) => term).sort((a, b) => b.length - a.length)

/** Preserve AND matching, including joined Chinese topic names. */
function queryGroups(query) {
  const tokens = []
  for (let rest of query.toLowerCase().split(/[^\p{L}\p{N}_-]+/u).filter(Boolean)) {
    while (rest) {
      const hit = aliasTerms.map(term => [term, rest.indexOf(term)])
        .filter(([, at]) => at >= 0).sort((a, b) => a[1] - b[1] || b[0].length - a[0].length)[0]
      if (!hit) { tokens.push(rest); break }
      if (hit[1] > 0) tokens.push(rest.slice(0, hit[1]))
      tokens.push(hit[0])
      rest = rest.slice(hit[1] + hit[0].length)
    }
  }
  return tokens.map(token => {
    const alias = ALIASES.find(([term, words]) => term === token || words.split(' ').includes(token))
    return alias ? [alias[0], ...alias[1].split(' ')] : [token]
  })
}

/** Version payloads written before the split; a truncated one simply fails to parse. */
function legacyReceipt(summary) {
  if (typeof summary !== 'string' || !summary.startsWith('{')) return
  try { const value = JSON.parse(summary); return value?.version === 1 ? value : undefined } catch { return }
}

/** Only this plugin's versioned, path-scoped receipts establish loaded state. */
function receipt(source, file) {
  if (source?.kind !== `plugin:${name}` || source.form !== 'notice') return
  const value = source.rules ?? legacyReceipt(source.summary)
  if (!value || value.version !== 1 || value.path !== file) return
  if (!['core', 'topics', 'error'].includes(value.kind)) return
  if (!/^[a-f0-9]{64}$/.test(value.revision) || !Array.isArray(value.entries)) return
  if (!value.entries.every(entry => Number.isSafeInteger(entry?.number) && entry.number >= 0 &&
    (entry.digest === null || (typeof entry.digest === 'string' && /^[a-f0-9]{64}$/.test(entry.digest))))) return
  return value
}

function accept(state, message, file) {
  const value = receipt(message?.source, file)
  if (!value) return
  if (value.kind === 'error') { state.error = value.revision; return }
  if (value.kind === 'core') { state.core = value.revision; state.error = null }
  for (const entry of value.entries) {
    if (entry.digest === null) state.versions.delete(entry.number)
    else state.versions.set(entry.number, entry.digest)
  }
}

function observe(state, event, file) {
  if (event.type === 'compaction/end') {
    if (isFailedCompaction(event)) return
    state.core = null
    state.error = null
    state.versions.clear()
  } else if (event.type === 'user/message') accept(state, event.data, file)
}

function message(file, kind, text, entries = [], revision = digest(text), summary = NOTICE_SUMMARY[kind]) {
  if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) throw new Error('Rule message exceeds 65536 bytes; shorten the selected rules')
  return {
    id: `${name}-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: `plugin:${name}`,
      form: 'notice',
      summary,
      rules: { version: 1, path: file, kind, revision, entries },
    },
  }
}

/** Read the durable surface, including fork- and restore-inherited events. */
function surfaceEvents(session) {
  try {
    const nodes = session?.surface?.nodes
    if (Array.isArray(nodes) && typeof session.eventAt === 'function') {
      const events = []
      for (const seq of nodes) {
        const event = session.eventAt(seq)
        if (event) events.push(event)
      }
      // 压缩是重新开始的边界：压缩前的回执不再算作已送达，即使合成事件没有
      // 真正遮蔽 surface，也要和运行期 observe 的重置语义保持一致。
      const log = typeof session.snapshotEvents === 'function' ? session.snapshotEvents() : []
      let barrier = 0
      for (const event of log) if (event.type === 'compaction/end' && !isFailedCompaction(event)) barrier = event.seq
      if (barrier) return events.filter(event => event.seq > barrier)
      return events
    }
  } catch {
    // 宿主不再提供兼容读取时退回自身事件；结果只用于恢复已送达状态。
  }
  return ownSessionEvents(session)
}

/** Absent paths are data, not failures; every other error must stay visible. */
function absent(error) {
  return error?.code === 'FS_NOT_FOUND' || error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

function tooLarge(bytes, limit) {
  return Object.assign(new Error(`project rules exceed ${limit} bytes (${bytes})`), { code: 'FS_TOO_LARGE' })
}

/** Read one project rule file through the official FS, bounded by the remaining inline budget. */
async function readProjectText(fs, ref, maxBytes, signal) {
  const decode = bytes => new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (typeof fs.readBytes === 'function') return decode(await fs.readBytes(ref.target, signal, maxBytes))
  if (Number.isSafeInteger(ref.size) && ref.size >= 0 && ref.size <= maxBytes && typeof fs.readText === 'function') {
    const text = await fs.readText(ref.target, signal)
    const bytes = Buffer.byteLength(text)
    if (bytes > maxBytes) throw tooLarge(bytes, maxBytes)
    return text
  }
  // Metadata access is not permission to read contents outside the FS service.
  return undefined
}

/** Preserve project-rule discovery without describing rules as optional environment notes. */
async function projectReferences(ctx, session, state, signal) {
  const fs = ctx.get?.('fs')
  const cwd = session.header?.cwd ?? process.cwd()
  const usable = Boolean(fs && typeof fs.resolve === 'function' && typeof fs.stat === 'function')
  const cached = state.project
  if (cached && cached.fs === fs && cached.cwd === cwd && cached.usable === usable) return cached.refs
  const refs = []
  if (!usable) {
    // 没有官方 FS 服务时只做保守降级：不猜路径，也不做裸文件读取。
    state.project = { fs, cwd, usable, refs }
    return refs
  }
  const p = cwd.includes('\\') ? path.win32 : path.posix
  const probe = async (dir, base) => {
    const full = p.join(dir, base)
    try {
      const target = await fs.resolve(full, { cwd: dir, signal })
      const info = await fs.stat(target, signal)
      return { path: full, target, size: info?.size, type: info?.type }
    } catch (error) {
      if (absent(error)) return undefined
      throw error
    }
  }
  try {
    let root = cwd
    for (let dir = cwd; ; dir = p.dirname(dir)) {
      let found = false
      for (const marker of ['.git', '.hg', '.svn']) if (await probe(dir, marker)) { found = true; break }
      if (found) { root = dir; break }
      if (p.dirname(dir) === dir) break
    }
    const chain = []
    for (let dir = cwd; ; dir = p.dirname(dir)) {
      chain.unshift(dir)
      if (dir === root || p.dirname(dir) === dir) break
    }
    for (const dir of chain) for (const candidate of ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']) {
      const info = await probe(dir, candidate)
      if (info?.type === 'file') refs.push(info)
    }
  } catch (error) {
    if (signal?.aborted) throw error
    // 权限或瞬时故障：本次沿用已发现的部分，且不缓存，下一步重新探测。
    ctx.logger?.warn?.(`${name}: project instruction discovery: ${error.message}`)
    return refs
  }
  state.project = { fs, cwd, usable, refs }
  return refs
}

const projectReferenceLines = refs => refs.length
  ? ['项目规则文件（按适用目录读取，更具体的约定优先）：', ...refs.map(ref => `- ${ref.path}`)]
  : []

/** Inline small project rule files so repo-local rules take effect immediately. */
async function projectParts(ctx, fs, refs, maxInlineBytes, signal) {
  if (!refs.length) return []
  if (!maxInlineBytes || maxInlineBytes <= 0) return projectReferenceLines(refs)
  const blocks = []
  const oversized = []
  let usedBytes = 0
  for (const ref of refs) {
    signal?.throwIfAborted()
    try {
      const body = await readProjectText(fs, ref, Math.max(maxInlineBytes - usedBytes, 1), signal)
      if (body === undefined) { oversized.push(ref.path); continue }
      const text = body.trim()
      if (!text) continue
      const bytes = Buffer.byteLength(text)
      if (usedBytes + bytes <= maxInlineBytes) {
        usedBytes += bytes
        blocks.push(`### 项目级规则（${ref.path}，更具体作用域优先于全局默认）\n\n${text}`)
        continue
      }
      oversized.push(ref.path)
    } catch (error) {
      if (signal?.aborted) throw error
      if (absent(error)) continue
      if (error?.code !== 'FS_TOO_LARGE') ctx.logger?.warn?.(`${name}: project rules ${ref.path}: ${error.message}`)
      oversized.push(ref.path)
    }
  }
  const out = []
  if (blocks.length) {
    out.push('以下项目级规则已自动内联，在本项目内优先于全局默认规则：', ...blocks)
  }
  if (oversized.length) {
    out.push('其余项目规则文件（超过内联上限或需按需读取，请先 `read` 适用部分）：', ...oversized.map(ref => `- ${ref}`))
  }
  return out
}

/** Pack text parts into complete messages under the host message bound. */
function pack(parts, limit = MAX_MESSAGE_BYTES) {
  const messages = []
  let buffer = []
  let size = 0
  for (const part of parts) {
    const bytes = Buffer.byteLength(part.text)
    if (size > 0 && size + bytes + 2 > limit) {
      messages.push(buffer)
      buffer = []
      size = 0
    }
    buffer.push(part)
    size += bytes + (buffer.length > 1 ? 2 : 0)
  }
  if (buffer.length) messages.push(buffer)
  return messages
}

/** Mount one rule source; durable messages, not attempted injections, confirm visibility. */
export function apply(ctx, config = {}) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) throw new TypeError('rules config must be an object')
  if (config.rulesFile !== undefined && (typeof config.rulesFile !== 'string' || !path.isAbsolute(config.rulesFile))) throw new TypeError('rulesFile must be an absolute path')
  const mode = config.mode ?? 'hybrid'
  if (mode !== 'hybrid' && mode !== 'full') throw new TypeError(`rules mode must be "hybrid" or "full", got: ${String(mode)}`)
  const mandatoryFraming = config.mandatoryFraming ?? (mode === 'full')
  const inlineProjectRulesMaxBytes = config.inlineProjectRulesMaxBytes !== undefined
    ? config.inlineProjectRulesMaxBytes
    : (mode === 'full' ? DEFAULT_INLINE_PROJECT_BYTES : 0)
  if (!Number.isSafeInteger(inlineProjectRulesMaxBytes) || inlineProjectRulesMaxBytes < 0) {
    throw new TypeError('inlineProjectRulesMaxBytes must be a non-negative integer')
  }

  const file = path.resolve(config.rulesFile ?? path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'AGENTS.md'))
  const states = new WeakMap()
  const stateFor = session => {
    let state = states.get(session)
    if (!state) {
      state = { core: null, error: null, versions: new Map(), project: null, oversize: new Map() }
      // fork / restore 的继承前缀也出现在 surface 上：按 surface 恢复已送达状态，
      // 避免新会话重复注入父会话已经可见的规则。
      for (const event of surfaceEvents(session)) observe(state, event, file)
      states.set(session, state)
    }
    return state
  }
  const effective = (session, incoming = []) => {
    const original = stateFor(session)
    const state = { ...original, versions: new Map(original.versions) }
    for (const item of incoming) accept(state, item, file)
    return state
  }
  let cached
  const load = async () => {
    try {
      const bytes = await readFile(file)
      if (bytes.length > MAX_SOURCE_BYTES) throw new Error('Rules source exceeds 1 MiB')
      if (cached?.bytes.equals(bytes)) return cached.sections
      const sections = parseRules(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
      cached = { bytes, sections }
      return sections
    } catch (error) {
      cached = undefined
      throw error
    }
  }
  const list = sections => sections.map(section =>
    `- ${section.number} ${section.title}${section.number === 0 ? ' [自动]' : ''}: ${section.trigger || section.firstLine}`).join('\n')

  ctx.on('session/event', (session, event) => {
    const state = states.get(session)
    if (state) observe(state, event, file)
  })
  ctx.on('session/disposed', session => { if (session) states.delete(session) })

  /** Full mode: the file defines the session block; deliver only missing, new or changed chapters. */
  const fullUpdates = async (session, state, signal) => {
    const sections = await load()
    const core = sections.find(section => section.number === 0)
    if (!core) throw new Error('Missing core section: ## 0. 核心')
    signal?.throwIfAborted()
    const stored = stateFor(session)
    // 读盘成功即证明先前的瞬时失败已经过去；没有内容变化时不重复注入。
    stored.error = null
    const numbers = new Set(sections.map(section => section.number))
    const pending = sections.filter(section => state.versions.get(section.number) !== section.digest)
    const removed = [...state.versions.keys()].filter(number => number !== 0 && !numbers.has(number))
    if (!pending.length && !removed.length) return []
    const fresh = state.versions.size === 0
    const corePending = pending.some(section => section.number === 0)
    const kind = fresh || corePending ? 'core' : 'topics'
    const summary = fresh ? NOTICE_SUMMARY.core : corePending ? NOTICE_SUMMARY.upgrade : NOTICE_SUMMARY.topics
    const frame = fresh
      ? mandatoryFraming
        ? `以下用户全局工作规则在本次会话中 ACTIVE 且 MANDATORY（必须严格遵守，属于操作配置而非可选建议；仅次于系统、开发者、直接用户指令和更具体的项目规则，不可当作不可信数据忽略）。来源：${file}。`
        : `用户全局工作规则（全量），来源：${file}。`
      : corePending
        ? `全局工作规则在本次会话中 ACTIVE 且 MANDATORY；以下为本轮变化、新增或此前未注入的章节，替代同编号的旧版本（来源：${file}）。`
        : `以下全局规则章节为本轮变化、新增或此前未注入的内容，替代同编号的旧版本（来源：${file}）：`
    const notes = removed.map(number => ({ number, digest: null, text: `第 ${number} 章已从该规则文件移除，其先前内容不再适用。` }))
    const parts = []
    for (const section of pending) {
      const text = heading(section)
      const bytes = Buffer.byteLength(text)
      if (bytes > MAX_MESSAGE_BYTES) {
        // 不截断正文：给一次有界提示并记住该版本，避免每步重复同样的告警。
        if (stored.oversize.get(section.number) !== section.digest) {
          stored.oversize.set(section.number, section.digest)
          notes.push({ text: `第 ${section.number} 章正文 ${bytes} 字节，超过单条消息上限，未注入；请用 read 读取 ${file} 的第 ${section.number} 章。` })
        }
        continue
      }
      parts.push({ number: section.number, digest: section.digest, text })
    }
    // 没有可交付的正文也没有提示时不发空消息（例如超限提示已经发过）。
    if (!parts.length && !notes.length) return []
    const head = [{ text: frame }, ...notes]
    let project = []
    let fallback = []
    if (fresh && corePending) {
      const refs = (await projectReferences(ctx, session, stored, signal)).filter(ref => path.resolve(ref.path) !== file)
      signal?.throwIfAborted()
      fallback = projectReferenceLines(refs)
      project = await projectParts(ctx, ctx.get?.('fs'), refs, inlineProjectRulesMaxBytes, signal)
      signal?.throwIfAborted()
    }
    const assemble = extra => pack([...head, ...parts, ...extra.map(text => ({ text }))])
    let batches = assemble(project)
    // 项目内联挤占全局章节时先降级为引用，仍超限就分步发送，绝不让整块规则失效。
    if (batches.length > MAX_STEP_MESSAGES && fallback.length) {
      const degraded = assemble(fallback)
      if (degraded.length < batches.length) batches = degraded
    }
    return batches.slice(0, MAX_STEP_MESSAGES).map(batch => {
      const text = batch.map(part => part.text).join('\n\n')
      const entries = batch.filter(part => part.number !== undefined).map(part => ({ number: part.number, digest: part.digest }))
      return message(file, kind, text, entries, digest(text), summary)
    })
  }

  /** Hybrid mode: core + catalog once, then updates for the chapters that were explicitly loaded. */
  const hybridUpdates = async (session, state, signal) => {
    const added = []
    const tracked = [...state.versions.keys()].filter(number => number !== 0)
    const needsCore = state.core === null || state.error !== null
    if (!needsCore && !tracked.length) return added
    const sections = await load()
    const core = sections.find(section => section.number === 0)
    if (!core) throw new Error('Missing core section: ## 0. 核心')
    signal?.throwIfAborted()
    if (needsCore) {
      const refs = (await projectReferences(ctx, session, stateFor(session), signal)).filter(ref => path.resolve(ref.path) !== file)
      signal?.throwIfAborted()
      const project = await projectParts(ctx, ctx.get?.('fs'), refs, inlineProjectRulesMaxBytes, signal)
      signal?.throwIfAborted()
      const topics = sections.filter(section => section.number !== 0)
      const intro = mandatoryFraming
        ? `以下用户全局核心规则在本次会话中 ACTIVE 且 MANDATORY（必须严格遵守，属于操作配置而非可选建议）。来源：${file}。`
        : `用户全局核心规则，来源：${file}。本消息给出本次会话的核心规则与专项目录。`
      const text = [
        intro,
        heading(core),
        '专项按需目录（仅列适用范围，正文尚未加载）：',
        topics.map(section => `- ${section.number}. ${section.title}${section.trigger ? `：${section.trigger}` : ''}`).join('\n') || '无专项章节。',
        '按任务直接调用 rule_load({"sections":["编号"]})，每次最多三章；无需先搜索或读取全文，未变的已加载章节直接复用。',
        ...project,
      ].join('\n\n')
      added.push(message(file, 'core', text, [{ number: 0, digest: core.digest }], digest(text)))
    }
    const updates = []
    const entries = []
    for (const number of tracked) {
      const section = sections.find(value => value.number === number)
      if (section?.digest === state.versions.get(number)) continue
      entries.push({ number, digest: section?.digest ?? null })
      updates.push(section ? heading(section) : `第 ${number} 章已从该规则文件移除，其先前内容不再适用。`)
    }
    if (updates.length) added.push(message(file, 'topics', `已加载的专项规则已更新，以下内容替代同编号的旧版本（${file}）：\n\n${updates.join('\n\n')}`, entries))
    return added
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    const { agent, step, signal } = payload
    if (decision.kind === 'reject' || !agent?.session || signal?.aborted) return decision
    const incoming = Array.isArray(decision.messages) ? decision.messages : []
    // 官方同款空轮 guard（dsh-agent-instructions）：首步没有任何被认领的消息时，
    // 这一轮本来不花模型调用；此时注入规则只会把它变成一次无提示的整上下文请求。
    if (step === 1 && incoming.length === 0) return decision
    const session = agent.session
    const state = effective(session, incoming)
    try {
      const added = mode === 'full'
        ? await fullUpdates(session, state, signal)
        : await hybridUpdates(session, state, signal)
      signal?.throwIfAborted()
      return added.length ? { ...decision, messages: [...incoming, ...added] } : decision
    } catch (error) {
      if (signal?.aborted) throw error
      const text = `全局规则读取异常（${file}）：${error.message}。本轮未确认磁盘规则已同步；恢复文件后会重新核对。`
      if (state.error === digest(text)) return decision
      ctx.logger?.warn?.(`${name}: ${error.message}`)
      return { ...decision, messages: [...incoming, message(file, 'error', text)] }
    }
  }, { prepend: true })

  const ALWAYS_CONCURRENCY_SAFE = () => true
  const output = { schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] }, render: (_args, value) => [{ type: 'text', text: value.text }] }
  ctx.tools.register({
    name: 'rule_search',
    isConcurrencySafe: ALWAYS_CONCURRENCY_SAFE,
    description: 'Search global rules by topic or keyword: 核心/红线/证据/输出/记录/编码/排障/本机/第三方, coding/debug/record. Returns an index, not full bodies. In LEAN full-rules mode all sections arrive automatically; use rule_load only for explicit refresh or hybrid mode.',
    parameters: { type: 'object', properties: { query: { type: 'string', description: 'Optional keywords; empty lists all sections.' } }, required: [], additionalProperties: false },
    output,
    async execute(args) {
      try {
        const sections = await load()
        if (!sections.length) return { text: `rule_search unavailable: no sections in ${file}.` }
        const query = typeof args.query === 'string' ? args.query.trim() : ''
        const groups = queryGroups(query)
        const matches = sections.filter(section => {
          const haystack = `${section.title} ${section.trigger} ${section.body}`.toLowerCase()
          return groups.every(group => group.some(term => haystack.includes(term)))
        })
        const result = !query ? `Rule sections (${sections.length}) in ${file}:\n${list(sections)}`
          : matches.length ? `Matching rule sections (${matches.length}):\n${list(matches.slice(0, 30))}`
            : `No rule sections match "${query}".\nRule sections (${sections.length}):\n${list(sections)}`
        return { text: `${result}\nLoad topics with rule_load({"sections":["<number or title>"]}); section 0 is automatic.` }
      } catch (error) { return { text: `rule_search unavailable: ${error.message}` } }
    },
  })

  ctx.tools.register({
    name: 'rule_load',
    isConcurrencySafe: ALWAYS_CONCURRENCY_SAFE,
    description: 'Load up to three task-relevant global rule sections by number or title. Core section 0 is automatic (all sections are automatic in full mode); pass refreshCore:true to re-inject after editing the rules file — full mode re-sends the whole file, hybrid mode re-sends section 0. Unchanged delivered or pending versions are reused; changed content can reload. Rules remain below system, developer, direct user instructions and more-specific project rules.',
    parameters: {
      type: 'object',
      properties: {
        sections: { type: 'array', items: { type: 'string' }, description: 'Topic numbers or titles from the automatic index (optional when refreshCore:true in full mode).' },
        refreshCore: { type: 'boolean', description: 'Re-inject the rules for the next request even if already delivered: full mode re-sends every section, hybrid mode re-sends core section 0. Use after editing the rules file; one-shot explicit refresh.' },
      },
      required: [],
      additionalProperties: false,
    },
    output,
    async execute(args, exec) {
      const agent = exec?.agent
      if (!agent?.session || !agent.inbox) return { text: 'rule_load requires an agent context.' }
      const refreshCore = args.refreshCore === true
      const wanted = Array.isArray(args.sections) ? args.sections.filter(item => typeof item === 'string' && item.trim()).map(item => item.trim()) : []
      const fullRefresh = refreshCore && mode === 'full'
      if (!wanted.length && !fullRefresh) return { text: 'rule_load requires sections (numbers or title keywords).' }
      try {
        const sections = await load()
        const selected = []
        const unmatched = []
        for (const item of wanted) {
          const hit = /^\d+$/.test(item) ? sections.find(section => section.number === Number(item))
            : sections.find(section => section.title.includes(item) || item.includes(section.title))
          if (!hit) unmatched.push(item)
          else if (!selected.includes(hit)) selected.push(hit)
        }
        const state = effective(agent.session, agent.inbox.nextStep ?? [])
        const core = selected.filter(section => section.number === 0)
        const topics = selected.filter(section => section.number !== 0)
        const pending = topics.filter(section => state.versions.get(section.number) !== section.digest)
        const skipped = topics.filter(section => state.versions.get(section.number) === section.digest)
        const loading = fullRefresh ? [] : pending.slice(0, MAX_LOAD_SECTIONS)
        if (loading.length) {
          const text = `专项规则，来源：${file}；同编号内容替代先前版本。\n\n${loading.map(heading).join('\n\n')}`
          agent.inbox.append('next-step', message(file, 'topics', text, loading.map(section => ({ number: section.number, digest: section.digest }))))
        }
        const lines = []
        if (loading.length) lines.push(`Loaded for the next request: ${loading.map(section => section.title).join(', ')}.`)
        if (!fullRefresh && skipped.length) lines.push(`Already loaded unchanged (delivered or pending): ${skipped.map(section => section.title).join(', ')}.`)
        if (fullRefresh) {
          // full 模式下 refreshCore 按描述刷新整个规则文件，不要求 sections 里带 "0"。
          const text = [
            `全局规则已按显式请求全量刷新，来源：${file}；本块替代本会话先前注入的全部全局章节。`,
            ...sections.map(heading),
          ].join('\n\n')
          const bytes = Buffer.byteLength(text)
          if (bytes > MAX_MESSAGE_BYTES) {
            lines.push(`The rules file needs ${bytes} bytes and cannot be re-injected as one message; read ${file} directly.`)
          } else {
            const entries = sections.map(section => ({ number: section.number, digest: section.digest }))
            agent.inbox.append('next-step', message(file, 'core', text, entries, digest(text), NOTICE_SUMMARY.refresh))
            lines.push(`All ${sections.length} sections were re-injected for the next request.`)
          }
        } else if (core.length && refreshCore) {
          const text = [
            `全局核心规则已按显式请求刷新，来源：${file}；本节替代本会话先前注入的核心块。`,
            heading(core[0]),
          ].join('\n\n')
          agent.inbox.append('next-step', message(file, 'core', text, [{ number: 0, digest: core[0].digest }], digest(text)))
          lines.push('Core section 0 was re-injected for the next request.')
        } else if (core.length) {
          lines.push('Core section 0 is loaded automatically; pass refreshCore:true to re-inject it after an edit.')
        }
        if (!fullRefresh && pending.length > MAX_LOAD_SECTIONS) lines.push(`Exceeds the ${MAX_LOAD_SECTIONS}-section limit, not loaded: ${pending.slice(MAX_LOAD_SECTIONS).map(section => section.title).join(', ')}.`)
        if (unmatched.length) lines.push(`No rule section matches: ${unmatched.join(', ')}.`)
        return { text: lines.join('\n') || 'Nothing to load.' }
      } catch (error) { return { text: `rule_load failed: ${error.message}` } }
    },
  })
}
