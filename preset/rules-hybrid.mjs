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
import { realpathSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { isFailedCompaction, ownSessionEvents } from './compaction-epoch.mjs?release=20261214-redteam3'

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
  project: '已注入项目级规则',
  error: '全局规则读取失败',
  upgrade: '已更新全局规则中发生变化或此前缺失的章节',
  refresh: '已按请求全量刷新全局规则',
}
const digest = text => createHash('sha256').update(text).digest('hex')
const heading = section => `## ${section.number}. ${section.title}\n\n${section.trigger ? `> 适用：${section.trigger}\n\n` : ''}${section.body}`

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
    state.oversize.delete(entry.number)
    if (entry.digest === null) state.versions.delete(entry.number)
    else state.versions.set(entry.number, entry.digest)
  }
  for (const entry of Array.isArray(value.oversize) ? value.oversize : []) {
    if (!Number.isSafeInteger(entry?.number) || entry.number < 0 || !/^[a-f0-9]{64}$/.test(entry.digest)) continue
    state.versions.delete(entry.number)
    state.oversize.set(entry.number, entry.digest)
  }
  const project = message?.source?.project
  if (project && Array.isArray(project.files)) {
    const host = project.host ?? null
    const cwd = typeof project.cwd === 'string' ? project.cwd : null
    if (state.projectHost !== host || state.projectCwd !== cwd) state.deliveredProject.clear()
    state.projectHost = host
    state.projectCwd = cwd
    for (const item of project.files) {
      if (typeof item?.path !== 'string' || !item.path) continue
      if (item.mode === 'removed') state.deliveredProject.delete(item.path)
      else if (['inlined', 'ref', 'unavailable'].includes(item.mode)) {
        state.deliveredProject.set(item.path, { mode: item.mode, revision: item.revision })
      }
    }
  }
}

function observe(state, event, file) {
  if (event.type === 'compaction/end') {
    if (isFailedCompaction(event)) return
    state.core = null
    state.error = null
    state.versions.clear()
    state.oversize.clear()
    state.project = null
    state.projectHost = null
    state.projectCwd = null
    state.deliveredProject.clear()
  } else if (event.type === 'workspace-root/change') {
    state.project = null
  } else if (event.type === 'user/message') accept(state, event.data, file)
}

function message(file, kind, text, entries = [], revision = digest(text), summary = NOTICE_SUMMARY[kind], project = undefined) {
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
      ...(project ? { project } : {}),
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

const ORIGINAL_LOADER = Symbol.for('cordis.original')
const remoteFilesByRegistry = new WeakMap()
const execHostFilesCtorByLoader = new WeakMap()

function awaitWithAbort(value, signal) {
  if (!signal) return Promise.resolve(value)
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    const onAbort = () => {
      cleanup()
      reject(signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(value).then(
      result => { cleanup(); resolve(result) },
      error => { cleanup(); reject(error) },
    )
  })
}

function execHostFilesConstructor(loader) {
  let pending = execHostFilesCtorByLoader.get(loader)
  if (pending) return pending
  pending = Promise.resolve().then(() => loader.import('@deepseek-ai/dsh-fs-exec-host')).then(mod => {
    if (typeof mod?.ExecHostFiles === 'function') return mod.ExecHostFiles
    if (execHostFilesCtorByLoader.get(loader) === pending) execHostFilesCtorByLoader.delete(loader)
    return undefined
  }).catch(error => {
    if (execHostFilesCtorByLoader.get(loader) === pending) execHostFilesCtorByLoader.delete(loader)
    throw error
  })
  execHostFilesCtorByLoader.set(loader, pending)
  return pending
}

function unwrapOriginal(value, label = 'service') {
  let cur = value
  const seen = new Set()
  while (cur?.[ORIGINAL_LOADER] !== undefined) {
    if (seen.has(cur)) throw new TypeError(`Cyclic host ${label} original chain`)
    seen.add(cur)
    cur = cur[ORIGINAL_LOADER]
  }
  return cur
}

async function resolveRemoteProjectFs(ctx, remoteHost, signal) {
  const execHostsProxy = ctx.get?.('execHosts')
  if (!execHostsProxy || typeof execHostsProxy.handle !== 'function') return undefined
  const execHosts = unwrapOriginal(execHostsProxy, 'execHosts')
  const loader = unwrapOriginal(ctx.get?.('loader'), 'loader')
  if (!loader || (typeof loader !== 'object' && typeof loader !== 'function') || typeof loader.import !== 'function') return undefined
  const ExecHostFiles = await awaitWithAbort(execHostFilesConstructor(loader), signal)
  if (!ExecHostFiles) return undefined
  let adapter = remoteFilesByRegistry.get(execHosts)
  if (adapter?.loader !== loader) {
    adapter = { loader, files: new ExecHostFiles(execHosts) }
    remoteFilesByRegistry.set(execHosts, adapter)
  }
  // files(handle) 每次都返回新的操作对象。只用适配器标识缓存来源，读写仍取本轮的对象。
  const fs = await awaitWithAbort(adapter.files.files(execHosts.handle(remoteHost.id)), signal)
  return { fs, adapter }
}

function reportRemoteProjectFailure(ctx, state, error, host = null) {
  const detail = error?.message || 'remote project filesystem unavailable'
  // Strip quoted per-path segments (e.g. `cannot resolve "/srv/app/.git": ...`) so
  // one unreachable remote host does not ping-pong duplicate warnings per probed path.
  const normalized = detail.replace(/"[^"]*"/g, '"<path>"')
  const key = `${host ?? ''}:${error?.code ?? 'remote-fs'}:${normalized}`
  if (state.remoteProjectError !== key) ctx.logger?.warn?.(`${name}: project instruction discovery: ${detail}`)
  state.remoteProjectError = key
}

/** Resolve live working directory from the host WorkingDirectoryService first, falling back to session.header.cwd. */
function liveCwdFor(ctx, session) {
  try {
    const wd = ctx.get?.('workingDirectory')
    if (wd && typeof wd.get === 'function' && session) {
      const dir = wd.get(session)
      if (typeof dir === 'string' && dir.length > 0) return dir
    }
  } catch { /* fall back to session.header.cwd */ }
  return session?.header?.cwd ?? process.cwd()
}

const REMOTE_HOST_FAILURE = Symbol('remote-host-failure')

/** 当前 live 作用域：供探测前后与读取项目文件后核对，变化时丢弃旧 refs/正文。 */
const liveScopeFor = (ctx, session) => {
  const latestRemote = remoteHostFor(ctx, session)
  if (latestRemote?.[REMOTE_HOST_FAILURE]) return { host: undefined, cwd: undefined }
  return {
    host: latestRemote?.id ?? null,
    cwd: latestRemote !== undefined ? latestRemote.cwd : liveCwdFor(ctx, session),
  }
}

function remoteHostFor(ctx, session) {
  try {
    const wd = ctx.get?.('workingDirectory')
    const host = session && typeof wd?.host === 'function' ? wd.host(session) : undefined
    if (host === undefined) return undefined
    if (typeof host?.id === 'string' && host.id.length > 0) return host
    return { [REMOTE_HOST_FAILURE]: new TypeError('working-directory returned an invalid execution host') }
  } catch (error) {
    return { [REMOTE_HOST_FAILURE]: error }
  }
}

/** Preserve project-rule discovery without describing rules as optional environment notes. */
async function projectReferences(ctx, session, state, signal) {
  const remoteHost = remoteHostFor(ctx, session)
  if (remoteHost?.[REMOTE_HOST_FAILURE]) {
    state.project = null
    reportRemoteProjectFailure(ctx, state, remoteHost[REMOTE_HOST_FAILURE])
    return { cwd: liveCwdFor(ctx, session), refs: [], failed: true, fs: undefined, remote: true, host: null, hostUnknown: true }
  }
  const host = remoteHost?.id ?? null
  let fs, cacheSource
  let cwd
  if (remoteHost !== undefined) {
    if (typeof remoteHost.cwd !== 'string' || remoteHost.cwd.length === 0) {
      state.project = null
      reportRemoteProjectFailure(ctx, state, new TypeError('remote execution host has no working directory'), host)
      return { cwd: liveCwdFor(ctx, session), refs: [], failed: true, fs: undefined, remote: true, host }
    }
    cwd = remoteHost.cwd
    try {
      const resolved = await resolveRemoteProjectFs(ctx, remoteHost, signal)
      signal?.throwIfAborted()
      fs = resolved?.fs
      cacheSource = resolved?.adapter
    } catch (error) {
      if (signal?.aborted) throw error
      state.project = null
      reportRemoteProjectFailure(ctx, state, error, host)
      return { cwd, refs: [], failed: true, fs: undefined, remote: true, host }
    }
    if (!fs) {
      // Never serve stale local workspace project rules while a remote exec host is selected.
      state.project = null
      reportRemoteProjectFailure(ctx, state, undefined, host)
      return { cwd, refs: [], failed: true, fs: undefined, remote: true, host }
    }
  } else {
    state.remoteProjectError = null
    fs = ctx.get?.('fs')
    cacheSource = unwrapOriginal(fs, 'fs')
    cwd = liveCwdFor(ctx, session)
  }
  const usable = Boolean(fs && typeof fs.resolve === 'function' && typeof fs.stat === 'function')
  const refs = []
  if (!usable) {
    if (remoteHost !== undefined) {
      state.project = null
      reportRemoteProjectFailure(ctx, state, new TypeError('remote project filesystem lacks resolve/stat support'), host)
    }
    return { cwd, refs, failed: true, fs, remote: remoteHost !== undefined, host }
  }
  const p = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) || cwd.includes('\\') ? path.win32 : path.posix
  const probe = async full => {
    try {
      const target = await fs.resolve(full, { cwd: p.dirname(full), signal })
      const info = await fs.stat(target, signal)
      // 原生 FS 用 undefined 表示缺失，其他后端可能抛 FS_NOT_FOUND。
      if (info) return { path: full, target, size: info.size, type: info.type, version: info.version }
    } catch (error) {
      if (!absent(error)) throw error
    }
  }
  const cached = state.project
  if (cached?.cacheSource === cacheSource && cached.host === host && cached.cwd === cwd && cached.remaining > 0) {
    try {
      // 目录版本覆盖增删/重命名；文件自身的版本单独检查，不能用目录版本代替。并行探测降低每步串行往返。
      const dirRefs = await Promise.all(cached.dirs.map(dir => probe(dir.path)))
      const dirsStable = dirRefs.every((ref, index) => ref?.version === cached.dirs[index].version)
      if (dirsStable) {
        const fresh = await Promise.all(cached.paths.map(name => probe(name)))
        if (fresh.every(ref => ref?.type === 'file')) {
          cached.remaining--
          state.remoteProjectError = null
          return { cwd, refs: fresh, failed: false, fs, remote: remoteHost !== undefined, host }
        }
      }
    } catch (error) { if (signal?.aborted) throw error }
  }
  const dirs = []
  let versioned = true, failed = false, transportFailed = false
  try {
    let root = cwd
    for (let dir = cwd; ; dir = p.dirname(dir)) {
      if (versioned) {
        try {
          const folder = await probe(dir)
          versioned = folder?.type === 'directory' && typeof folder.version === 'string' && folder.version.length > 0
          if (versioned) dirs.push({ path: dir, version: folder.version })
        } catch (error) {
          if (signal?.aborted) throw error
          versioned = false
          if (remoteHost !== undefined) {
            reportRemoteProjectFailure(ctx, state, error, host)
            if (error?.code === 'FS_IO_ERROR') { failed = true; transportFailed = true; break }
          }
        }
      }
      let found = false
      let markerAborted = false
      for (const marker of ['.git', '.hg', '.svn']) {
        try {
          if (await probe(p.join(dir, marker))) { found = true; break }
        } catch (error) {
          if (signal?.aborted) throw error
          // An unreadable ancestor (e.g. EACCES on /home) must not abort scanning readable `cwd/AGENTS.md`.
          failed = true
          if (remoteHost !== undefined) {
            reportRemoteProjectFailure(ctx, state, error, host)
            if (error?.code === 'FS_IO_ERROR') transportFailed = true
          } else {
            ctx.logger?.warn?.(`${name}: project instruction discovery: ${error.message}`)
          }
          markerAborted = true
          break
        }
      }
      if (found) { root = dir; break }
      if (markerAborted) break
      if (p.dirname(dir) === dir) break
    }
    if (!transportFailed) {
      const chain = []
      for (let dir = cwd; ; dir = p.dirname(dir)) {
        chain.unshift(dir)
        if (dir === root || p.dirname(dir) === dir) break
      }
      const seenKeys = new Set()
      for (const dir of chain) {
        if (transportFailed) break
        for (const candidate of ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']) {
          try {
            const info = await probe(p.join(dir, candidate))
            if (info?.type === 'file') {
              // Deduplicate symlinks (e.g. CLAUDE.md -> AGENTS.md) using canonical targetKey when available.
              const dedupeKey = typeof info.target?.targetKey === 'string' && info.target.targetKey.length > 0
                ? info.target.targetKey
                : info.path
              if (!seenKeys.has(dedupeKey)) {
                seenKeys.add(dedupeKey)
                refs.push(info)
              }
            }
          } catch (error) {
            if (signal?.aborted) throw error
            failed = true
            if (remoteHost !== undefined) {
              reportRemoteProjectFailure(ctx, state, error, host)
              if (error?.code === 'FS_IO_ERROR') { transportFailed = true; break }
            } else {
              ctx.logger?.warn?.(`${name}: project instruction discovery: ${error.message}`)
            }
          }
        }
      }
    }
  } catch (error) {
    if (signal?.aborted) throw error
    failed = true
    // 权限或瞬时故障：本次沿用已发现的部分，且不缓存，下一步重新探测。
    if (remoteHost !== undefined) reportRemoteProjectFailure(ctx, state, error, host)
    else ctx.logger?.warn?.(`${name}: project instruction discovery: ${error.message}`)
  }
  // Confirm live host/cwd did not change while async probes were in flight before caching.
  const latestScope = liveScopeFor(ctx, session)
  const scopeUnchanged = latestScope.host === host && latestScope.cwd === cwd
  // 无目录版本或探测失败时走完整发现；即使有版本也定期重检仓库边界。
  state.project = scopeUnchanged && versioned && !failed
    ? { cacheSource, host, cwd, dirs, paths: refs.map(r => r.path), remaining: 32 }
    : null
  if (!failed) state.remoteProjectError = null
  return { cwd, refs, failed, fs, remote: remoteHost !== undefined, host }
}

const projectReferenceLines = refs => refs.length
  ? ['项目规则文件（按适用目录读取，更具体的约定优先）：', ...refs.map(ref => `- ${ref.path}`)]
  : []

/**
 * Inline small project rule files so repo-local rules take effect immediately.
 * Budget is allocated most-specific first (innermost subdirectory and `.local`
 * before parent/root directories) so root docs cannot starve local overrides.
 */
const projectRevision = ref => typeof ref.version === 'string' && ref.version ? `v:${ref.version}` : undefined

async function projectParts(ctx, fs, refs, maxInlineBytes, signal, previous = new Map()) {
  const reference = ref => ({ path: ref.path, mode: 'ref', revision: projectRevision(ref) ?? `size:${ref.size ?? '?'}` })
  const changed = item => {
    const old = previous.get(item.path)
    return old?.mode !== item.mode || old.revision !== item.revision
  }
  const fallbackFiles = refs.map(reference).filter(changed)
  if (!maxInlineBytes || maxInlineBytes <= 0) {
    return { lines: projectReferenceLines(fallbackFiles), files: fallbackFiles, fallbackFiles }
  }
  const inlinedByPath = new Map(), oversized = new Set(), files = []
  const addReference = item => { if (changed(item)) { files.push(item); oversized.add(item.path) } }
  let usedBytes = 0
  for (const ref of [...refs].reverse()) {
    signal?.throwIfAborted()
    try {
      const body = await readProjectText(fs, ref, Math.max(maxInlineBytes - usedBytes, 1), signal)
      if (body === undefined) { addReference(reference(ref)); continue }
      const text = body.trim(), bytes = Buffer.byteLength(text)
      if (usedBytes + bytes > maxInlineBytes) { addReference(reference(ref)); continue }
      usedBytes += bytes
      // 无原生版本的后端，对有界正文取摘要；同大小/同时间戳不是内容相同的证据。
      const item = { path: ref.path, mode: 'inlined', revision: projectRevision(ref) ?? `h:${digest(text)}` }
      if (changed(item)) {
        files.push(item)
        inlinedByPath.set(ref.path, `### 项目级规则（${ref.path}，更具体作用域优先于全局默认）\n\n${text || '（此规则文件现为空。）'}`)
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (absent(error)) continue
      if (error?.code === 'FS_TOO_LARGE') addReference(reference(ref))
      else {
        // 失败通知也是回执，但不是正文交付；下步仍可重试，重复错误不占模型上下文。
        const item = { path: ref.path, mode: 'unavailable', revision: String(error?.code ?? 'read-error') }
        if (changed(item)) ctx.logger?.warn?.(`${name}: project rules ${ref.path}: ${error.message}`)
        addReference(item)
      }
    }
  }
  const blocks = refs.map(ref => inlinedByPath.get(ref.path)).filter(Boolean)
  const orderedOversized = refs.map(ref => ref.path).filter(p => oversized.has(p))
  const out = []
  if (blocks.length) {
    out.push('以下项目级规则已自动内联，在本项目内优先于全局默认规则；同一路径以本次内容为准：', ...blocks)
  }
  if (orderedOversized.length) {
    out.push('其余项目规则文件（超过内联上限或需按需读取，请先 `read` 适用部分）：', ...orderedOversized.map(ref => `- ${ref}`))
  }
  // 降级为路径时，也不能将读取失败或从未交付的项目错误记成成功回执。
  return { lines: out, files, fallbackFiles: files.map(item => item.mode === 'inlined' ? { ...item, mode: 'ref' } : item) }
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
  let canonicalGlobalFile = file
  try { canonicalGlobalFile = realpathSync(file) } catch { /* file may not exist yet */ }
  const isLocalGlobalRulesFile = ref => {
    const resolved = path.resolve(ref.path)
    if (resolved === file || resolved === canonicalGlobalFile) return true
    const key = ref.target?.processPath ?? ref.target?.path
    if (typeof key === 'string' && (key === file || key === canonicalGlobalFile)) return true
    try {
      return realpathSync(resolved) === canonicalGlobalFile
    } catch {
      return false
    }
  }
  const states = new WeakMap()
  const stateFor = session => {
    let state = states.get(session)
    if (!state) {
      state = { core: null, error: null, versions: new Map(), project: null, projectHost: null, projectCwd: null, deliveredProject: new Map(), oversize: new Map(), remoteProjectError: null }
      // fork / restore 的继承前缀也出现在 surface 上：按 surface 恢复已送达状态，
      // 避免新会话重复注入父会话已经可见的规则。
      for (const event of surfaceEvents(session)) observe(state, event, file)
      states.set(session, state)
    }
    return state
  }
  const effective = (session, incoming = []) => {
    const original = stateFor(session)
    const state = {
      ...original,
      versions: new Map(original.versions),
      oversize: new Map(original.oversize),
      deliveredProject: new Map(original.deliveredProject),
    }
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

  /** Probe newly discovered, recovered, or switched-cwd project rules after global rules were already delivered. */
  const projectDeltaMessage = async (session, state, stored, signal) => {
    const { cwd, refs, failed, fs: projectFs, remote, host, hostUnknown = false } = await projectReferences(ctx, session, stored, signal)
    signal?.throwIfAborted()
    const filtered = remote ? refs : refs.filter(ref => !isLocalGlobalRulesFile(ref))
    // 主机和 cwd 均参与回执身份：同一远端主机切仓库也必须撤销旧作用域。
    const hostChanged = hostUnknown || state.projectHost !== host
    const switched = hostChanged || state.projectCwd !== cwd
    const previous = switched ? new Map() : state.deliveredProject
    const present = new Set(filtered.map(ref => ref.path))
    const removed = failed && !switched ? [] : [...state.deliveredProject.keys()].filter(path => !present.has(path)).map(path => ({ path, mode: 'removed' }))
    if (!removed.length && filtered.every(ref => {
      const old = previous.get(ref.path), rev = projectRevision(ref)
      return rev !== undefined && old?.mode !== 'unavailable' && old?.revision === rev
    })) return []
    const built = await projectParts(ctx, projectFs, filtered, inlineProjectRulesMaxBytes, signal, previous)
    signal?.throwIfAborted()
    // 文件读取期间 host/cwd 若已切换，丢弃旧作用域的项目规则，下一步重新探测。
    // hostUnknown 时仍须继续执行下方本地规则作废，避免旧项目规则残留。
    if (!hostUnknown) {
      const latestScope = liveScopeFor(ctx, session)
      if (latestScope.host !== host || latestScope.cwd !== cwd) return []
    }
    // When switching hosts and the destination happens to have the same path as `ref` or `unavailable`,
    // explicitly retire the previous host's inlined rules so the model does not keep enforcing them.
    const newlyInlined = new Set(built.files.filter(f => f.mode === 'inlined').map(f => f.path))
    const retiredPaths = [
      ...removed.map(item => item.path),
      ...(hostChanged
        ? [...state.deliveredProject.entries()]
            .filter(([p, info]) => present.has(p) && info?.mode === 'inlined' && !newlyInlined.has(p))
            .map(([p]) => p)
        : []),
    ]
    const retired = retiredPaths.map(p => `项目规则 ${p} 已移除或不在当前作用域，先前约束不再适用。`)
    if (!built.lines.length && !retired.length) return []
    const text = [...retired, ...built.lines].join('\n\n')
    if (Buffer.byteLength(text) <= MAX_MESSAGE_BYTES) {
      return [message(file, 'topics', text, [], digest(text), NOTICE_SUMMARY.project, { host, cwd, files: [...removed, ...built.files] })]
    }
    const fallbackText = [...retired, ...projectReferenceLines(built.fallbackFiles)].join('\n\n')
    return [message(file, 'topics', fallbackText, [], digest(fallbackText), NOTICE_SUMMARY.project, { host, cwd, files: [...removed, ...built.fallbackFiles] })]
  }

  const withProjectDelta = async (session, state, stored, notices, signal) => {
    const delta = await projectDeltaMessage(session, state, stored, signal)
    if (!delta.length) return notices
    if (notices.length < MAX_STEP_MESSAGES) return [...notices, ...delta.slice(0, MAX_STEP_MESSAGES - notices.length)]
    const last = notices.at(-1)
    const deltaText = delta[0].content?.map(block => block.text ?? '').join('\n\n') ?? ''
    const text = [last.content?.map(block => block.text ?? '').join('\n\n') ?? '', deltaText].filter(Boolean).join('\n\n')
    // 两条全局消息已占满预算时，未交付的章节留待下一步按回执补发。
    if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) return [...notices.slice(0, -1), delta[0]]
    const rules = last.source.rules
    const merged = message(file, rules.kind, text, rules.entries, digest(text), last.source.summary, delta[0].source.project)
    if (Array.isArray(rules.oversize)) merged.source.rules.oversize = rules.oversize
    return [...notices.slice(0, -1), merged]
  }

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
    const pending = sections.filter(section => state.versions.get(section.number) !== section.digest && state.oversize.get(section.number) !== section.digest)
    const removed = [...state.versions.keys(), ...state.oversize.keys()].filter(number => number !== 0 && !numbers.has(number))
    if (!pending.length && !removed.length) {
      // 全局章节未变时，仍检查项目规则（覆盖：首步读取暂失败后恢复、新增 AGENTS.md、切换工作目录）。
      return projectDeltaMessage(session, state, stored, signal)
    }
    const fresh = state.versions.size === 0 && state.oversize.size === 0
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
        // 只有承载提示的批次实际提交后才去重，提示不等于送达正文。
        notes.push({ oversize: { number: section.number, digest: section.digest }, text: `第 ${section.number} 章正文 ${bytes} 字节，超过单条消息上限，未注入；请用 read 读取 ${file} 的第 ${section.number} 章。` })
        continue
      }
      parts.push({ number: section.number, digest: section.digest, text })
    }
    // 没有可交付的正文也没有提示时不发空消息（例如超限提示已经发过）。
    if (!parts.length && !notes.length) return []
    const head = [{ text: frame }, ...notes]
    let project = []
    let fallback = []
    let projectReceipt
    let fallbackReceipt
    if (fresh && corePending) {
      const { cwd, refs, fs: projectFs, remote, host } = await projectReferences(ctx, session, stored, signal)
      signal?.throwIfAborted()
      const filtered = remote ? refs : refs.filter(ref => !isLocalGlobalRulesFile(ref))
      fallback = projectReferenceLines(filtered)
      const built = await projectParts(ctx, projectFs, filtered, inlineProjectRulesMaxBytes, signal)
      signal?.throwIfAborted()
      const latestScope = liveScopeFor(ctx, session)
      if (latestScope.host !== host || latestScope.cwd !== cwd) {
        // 读取期间作用域已变：本次不注入旧项目规则也不写回执，下一步按新 scope 重探。
        fallback = []
      } else {
        project = built.lines
        if (built.files.length) projectReceipt = { host, cwd, files: built.files }
        if (built.fallbackFiles.length) fallbackReceipt = { host, cwd, files: built.fallbackFiles }
      }
    }
    const assemble = (extra, projectFirst = false) => {
      const extraParts = extra.map(text => ({ text, project: true }))
      return pack(projectFirst ? [...head, ...extraParts, ...parts] : [...head, ...parts, ...extraParts])
    }
    const exceedsSingleMessage = group => group.some(batch => Buffer.byteLength(batch.map(part => part.text).join('\n\n')) > MAX_MESSAGE_BYTES)
    let batches = assemble(project)
    let activeProjectLines = project
    let activeProjectReceipt = projectReceipt
    // 项目内联挤占全局章节或单批超限时先降级为引用，仍超限就分步发送，绝不让整块规则失效。
    if ((batches.length > MAX_STEP_MESSAGES || exceedsSingleMessage(batches)) && fallback.length) {
      const degraded = assemble(fallback)
      if (degraded.length < batches.length || (exceedsSingleMessage(batches) && !exceedsSingleMessage(degraded))) {
        batches = degraded
        activeProjectLines = fallback
        activeProjectReceipt = fallbackReceipt
      }
    }
    // 全局章节需要超过 2 批时，把项目规则提前到首批内交付，避免本地约束被推迟到后续请求。
    const projectFirst = batches.length > MAX_STEP_MESSAGES && activeProjectLines.length > 0
    if (projectFirst) {
      const reordered = assemble(activeProjectLines, true)
      if (reordered[0]?.some(part => part.project)) batches = reordered
    }
    const deliveredBatches = batches.slice(0, MAX_STEP_MESSAGES)
    const projectBatchIndex = deliveredBatches.reduce((acc, batch, index) => batch.some(part => part.project) ? index : acc, -1)
    const allProjectDelivered = batches.every((batch, index) => !batch.some(part => part.project) || index < MAX_STEP_MESSAGES)
    const notices = deliveredBatches.map((batch, index) => {
      const text = batch.map(part => part.text).join('\n\n')
      const entries = batch.filter(part => part.number !== undefined).map(part => ({ number: part.number, digest: part.digest }))
      const attachReceipt = projectFirst
        ? (allProjectDelivered && index === projectBatchIndex ? activeProjectReceipt : undefined)
        : (index === batches.length - 1 ? activeProjectReceipt : undefined)
      const notice = message(file, kind, text, entries, digest(text), summary, attachReceipt)
      const oversize = batch.filter(part => part.oversize).map(part => part.oversize)
      if (oversize.length) notice.source.rules.oversize = oversize
      return notice
    })
    return fresh && corePending ? notices : withProjectDelta(session, state, stored, notices, signal)
  }

  /** Hybrid mode: core + catalog once, then updates for the chapters that were explicitly loaded. */
  const hybridUpdates = async (session, state, signal) => {
    const added = []
    const tracked = [...state.versions.keys()].filter(number => number !== 0)
    const needsCore = state.core === null || state.error !== null
    const stored = stateFor(session)
    if (!needsCore && !tracked.length) {
      return projectDeltaMessage(session, state, stored, signal)
    }
    const sections = await load()
    const core = sections.find(section => section.number === 0)
    if (!core) throw new Error('Missing core section: ## 0. 核心')
    signal?.throwIfAborted()
    const includeInitialProject = needsCore && state.deliveredProject.size === 0
    if (needsCore) {
      let projectReceipt
      let fallbackReceipt
      let projectLines = []
      let fallbackLines = []
      if (includeInitialProject) {
        const { cwd, refs, fs: projectFs, remote, host } = await projectReferences(ctx, session, stored, signal)
        signal?.throwIfAborted()
        const filtered = remote ? refs : refs.filter(ref => !isLocalGlobalRulesFile(ref))
        const built = await projectParts(ctx, projectFs, filtered, inlineProjectRulesMaxBytes, signal)
        signal?.throwIfAborted()
        projectLines = built.lines
        fallbackLines = projectReferenceLines(filtered)
        if (built.files.length) projectReceipt = { host, cwd, files: built.files }
        if (built.fallbackFiles.length) fallbackReceipt = { host, cwd, files: built.fallbackFiles }
      }
      const topics = sections.filter(section => section.number !== 0)
      const intro = mandatoryFraming
        ? `以下用户全局核心规则在本次会话中 ACTIVE 且 MANDATORY（必须严格遵守，属于操作配置而非可选建议）。来源：${file}。`
        : `用户全局核心规则，来源：${file}。本消息给出本次会话的核心规则与专项目录。`
      const coreBase = [
        intro,
        heading(core),
        '专项按需目录（仅列适用范围，正文尚未加载）：',
        topics.map(section => `- ${section.number}. ${section.title}${section.trigger ? `：${section.trigger}` : ''}`).join('\n') || '无专项章节。',
        '按任务直接调用 rule_load({"sections":["编号"]})，每次最多三章；无需先搜索或读取全文，未变的已加载章节直接复用。',
      ]
      let text = [...coreBase, ...projectLines].join('\n\n')
      let activeReceipt = projectReceipt
      if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES && fallbackLines.length) {
        text = [...coreBase, ...fallbackLines].join('\n\n')
        activeReceipt = fallbackReceipt
      }
      added.push(message(file, 'core', text, [{ number: 0, digest: core.digest }], digest(text), NOTICE_SUMMARY.core, activeReceipt))
    }
    const updateParts = []
    for (const number of tracked) {
      const section = sections.find(value => value.number === number)
      if (section?.digest === state.versions.get(number)) continue
      const body = section ? heading(section) : `第 ${number} 章已从该规则文件移除，其先前内容不再适用。`
      const bytes = Buffer.byteLength(body)
      if (section && bytes > MAX_MESSAGE_BYTES) {
        updateParts.push({
          number,
          digest: section.digest,
          text: `第 ${number} 章正文 ${bytes} 字节，超过单条消息上限，未注入；请用 read 读取 ${file} 的第 ${number} 章。`,
        })
      } else {
        updateParts.push({ number, digest: section?.digest ?? null, text: body })
      }
    }
    if (updateParts.length) {
      const updateHeader = { text: `已加载的专项规则已更新，以下内容替代同编号的旧版本（${file}）：` }
      const batches = pack([updateHeader, ...updateParts])
      for (const batch of batches.slice(0, Math.max(1, MAX_STEP_MESSAGES - added.length))) {
        const text = batch.map(part => part.text).join('\n\n')
        const entries = batch.filter(part => part.number !== undefined).map(part => ({ number: part.number, digest: part.digest }))
        added.push(message(file, 'topics', text, entries))
      }
    }
    return includeInitialProject ? added : withProjectDelta(session, state, stored, added, signal)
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
    host: 'independent',
    isConcurrencySafe: ALWAYS_CONCURRENCY_SAFE,
    description: 'Hidden gateway tool: call via tool_gateway action="call" name="rule_search" input={"query":"..."}. Search global rules by topic or keyword: 核心/红线/证据/输出/记录/编码/排障/本机/第三方, coding/debug/record. Returns an index, not full bodies. In LEAN full-rules mode all sections arrive automatically; use rule_load only for explicit refresh or hybrid mode.',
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
        return { text: `${result}\nLoad topics via tool_gateway action="call" name="rule_load" input={"sections":["<number or title>"]}; section 0 is automatic.` }
      } catch (error) { return { text: `rule_search unavailable: ${error.message}` } }
    },
  })

  ctx.tools.register({
    name: 'rule_load',
    host: 'independent',
    isConcurrencySafe: ALWAYS_CONCURRENCY_SAFE,
    description: 'Hidden gateway tool: call via tool_gateway action="call" name="rule_load" input={...}. Load up to three task-relevant global rule sections by number or title. Core section 0 is automatic (all sections are automatic in full mode); pass refreshCore:true to re-inject after editing the rules file — full mode packs and re-sends the whole file in batches, hybrid mode re-sends section 0. Unchanged delivered or pending versions are reused; changed content can reload. Rules remain below system, developer, direct user instructions and more-specific project rules.',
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
        const lines = []
        const loading = fullRefresh ? [] : pending.slice(0, MAX_LOAD_SECTIONS)
        const oversized = loading.filter(section => Buffer.byteLength(heading(section)) > MAX_MESSAGE_BYTES)
        const delivered = loading.filter(section => Buffer.byteLength(heading(section)) <= MAX_MESSAGE_BYTES)
        if (delivered.length) {
          const parts = [
            { text: `专项规则，来源：${file}；同编号内容替代先前版本。` },
            ...delivered.map(section => ({ text: heading(section), entry: { number: section.number, digest: section.digest } })),
          ]
          for (const batch of pack(parts)) {
            const text = batch.map(part => part.text).join('\n\n')
            const entries = batch.map(part => part.entry).filter(Boolean)
            agent.inbox.append('next-step', message(file, 'topics', text, entries))
          }
          lines.push(`Loaded for the next request: ${delivered.map(section => section.title).join(', ')}.`)
        }
        for (const section of oversized) lines.push(`Section ${section.number} is ${Buffer.byteLength(heading(section))} bytes and exceeds the single-message limit; read ${file} directly.`)
        if (!fullRefresh && skipped.length) lines.push(`Already loaded unchanged (delivered or pending): ${skipped.map(section => section.title).join(', ')}.`)
        if (fullRefresh) {
          // full 模式下 refreshCore 按描述刷新整个规则文件；复用 pack 分批复用，同时退役已删章节并记录超限回执。
          const headerText = `全局规则已按显式请求全量刷新，来源：${file}；本块替代本会话先前注入的全部全局章节。`
          const presentNumbers = new Set(sections.map(section => section.number))
          const removed = [...new Set([...state.versions.keys(), ...state.oversize.keys()])]
            .filter(number => !presentNumbers.has(number))
            .sort((a, b) => a - b)
          const bodyParts = removed.map(number => ({
            text: `第 ${number} 章已从该规则文件移除，其先前内容不再适用。`,
            entry: { number, digest: null },
          }))
          const skippedOversize = []
          for (const section of sections) {
            const text = heading(section)
            const bytes = Buffer.byteLength(text)
            if (bytes > MAX_MESSAGE_BYTES) {
              skippedOversize.push(section)
              bodyParts.push({
                text: `第 ${section.number} 章正文 ${bytes} 字节，超过单条消息上限，未注入；请用 read 读取 ${file} 的第 ${section.number} 章。`,
                oversize: { number: section.number, digest: section.digest },
              })
            } else {
              bodyParts.push({ text, entry: { number: section.number, digest: section.digest } })
            }
          }
          if (bodyParts.length === 0) {
            lines.push('No rule sections found to re-inject.')
          } else {
            const headerFitsFirst = Buffer.byteLength(headerText) + 2 + Buffer.byteLength(bodyParts[0].text) <= MAX_MESSAGE_BYTES
            const batches = pack(headerFitsFirst ? [{ text: headerText }, ...bodyParts] : bodyParts)
            batches.forEach((batch, index) => {
              const text = batch.map(part => part.text).join('\n\n')
              const entries = batch.map(part => part.entry).filter(Boolean)
              const oversize = batch.map(part => part.oversize).filter(Boolean)
              const notice = message(file, index === 0 ? 'core' : 'topics', text, entries, digest(text), NOTICE_SUMMARY.refresh)
              if (oversize.length) notice.source.rules.oversize = oversize
              agent.inbox.append('next-step', notice)
            })
            const count = sections.length - skippedOversize.length
            lines.push(`All ${count} sections were re-injected across ${batches.length} message(s) for the next request.`)
          }
          for (const section of skippedOversize) lines.push(`Section ${section.number} exceeds the single-message limit and was not re-injected; read ${file} directly.`)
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
