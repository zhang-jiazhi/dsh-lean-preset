/**
 * 20261208-redteam-fix — lean-multi-edit: single-file multi-hunk atomic editor.
 *
 * Applies multiple independent literal replacements to one UTF-8 file in a
 * single tool call. Every edit is located against the ORIGINAL file text before
 * any mutation happens: if any target is missing, ambiguous, or overlaps
 * another edit, ZERO changes are written and every failing edit is reported
 * together.
 *
 * Security & host integration:
 *  - Declares `host: 'bound'` so bound execution worlds are respected (0.3.0-alpha.1).
 *  - Enforces a 5 MiB file size cap before/after reading to prevent OOM.
 *  - Enforces sandbox mode (`read-only` / `workspace-write`, with symlink-safe
 *    realpath containment) explicitly before writing — never relies solely on
 *    `dsh-fs-local.writeText` which ignores a 5th `policy` argument when no
 *    sandbox wrapper is mounted.
 *  - Runs `fs/write-intent` waterfall and emits `fs/observed` after writes.
 */
import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { findClosestSnippet } from './edit-recovery.mjs?release=20261214-redteam3'

export const name = 'lean-multi-edit'
export const inject = ['tools', 'fs']

const MAX_EDITS_PER_CALL = 50
export const MAX_FILE_BYTES = 5 * 1024 * 1024
const ORIGINAL = Symbol.for('cordis.original')

async function loadExecHostSupport(ctx) {
  let loader = ctx.get?.('loader')
  while (loader?.[ORIGINAL] !== undefined) loader = loader[ORIGINAL]
  if (typeof loader?.import !== 'function') return { ExecHostFiles: undefined, remoteSandboxPolicy: undefined }
  const [execHostMod, sandboxMod] = await Promise.all([
    loader.import('@deepseek-ai/dsh-fs-exec-host').catch(() => undefined),
    loader.import('@deepseek-ai/dsh-sandbox').catch(() => undefined),
  ])
  return {
    ExecHostFiles: typeof execHostMod?.ExecHostFiles === 'function' ? execHostMod.ExecHostFiles : undefined,
    remoteSandboxPolicy: typeof sandboxMod?.remoteSandboxPolicy === 'function' ? sandboxMod.remoteSandboxPolicy : undefined,
  }
}

async function fallbackRemoteSandboxPolicy(policy, directory, defaultDirectory) {
  if (policy === undefined) return undefined
  if (directory !== undefined) return { mode: policy.mode, workspaceRoot: directory }
  if (policy.mode === 'danger-full-access') return undefined
  return { mode: policy.mode, workspaceRoot: await defaultDirectory() }
}

const expandHome = (value) => {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

const lineCount = (text) => (text.length === 0 ? 0 : text.split('\n').length)

// 只在定位失败时计算行号。候选位置来自本次原文，不额外读取磁盘。
const locationAt = (source, index) => {
  let line = 1, start = 0
  for (let pos = source.indexOf('\n'); pos >= 0 && pos < index; pos = source.indexOf('\n', start)) {
    line++
    start = pos + 1
  }
  return `${line}:${index - start + 1}`
}

/** Resolve symlinks along the deepest existing ancestor to defeat symlink escapes. */
const canonicalRealPath = (filePath) => {
  const abs = resolve(filePath)
  try {
    return realpathSync(abs)
  } catch {
    const tail = []
    let cur = abs
    while (true) {
      const parent = dirname(cur)
      if (parent === cur) return abs
      tail.push(cur.slice(parent.length + (parent.endsWith('/') || parent.endsWith('\\') ? 0 : 1)))
      cur = parent
      try {
        return join(realpathSync(cur), ...tail.reverse())
      } catch { /* keep walking up */ }
    }
  }
}

const isWithinRoot = (targetReal, rootPath) => {
  const rootReal = canonicalRealPath(rootPath)
  const rel = relative(rootReal, targetReal)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * Explicit fail-closed sandbox check before writing (exported for red-team tests).
 * Guards against bare `dsh-fs-local` instances that ignore the 5th `policy` param.
 */
export function enforceWriteSandbox(targetPath, policy, cwd) {
  if (!policy || typeof policy !== 'object') return
  const mode = policy.mode
  if (mode === 'danger-full-access') return
  if (mode === 'read-only') {
    throw new Error(`multi_edit denied by sandbox (mode=read-only): cannot modify ${targetPath}`)
  }
  if (mode === 'workspace-write') {
    const roots = []
    for (const candidate of [policy.workspaceRoot, policy.root, policy.cwd]) {
      if (typeof candidate === 'string' && candidate.length > 0) roots.push(candidate)
    }
    for (const list of [policy.additionalWritableRoots, policy.writableRoots]) {
      if (Array.isArray(list)) {
        for (const r of list) {
          if (typeof r === 'string' && r.length > 0) roots.push(r)
        }
      }
    }
    // cwd 仅作旧版宿主的回退，不能扩大宿主明确指定的可写范围。
    if (roots.length === 0 && typeof cwd === 'string' && cwd.length > 0) roots.push(cwd)
    if (roots.length === 0) {
      throw new Error(`multi_edit denied by sandbox (mode=workspace-write): no workspace root resolved for ${targetPath}`)
    }
    const targetReal = canonicalRealPath(targetPath)
    if (!roots.some(root => isWithinRoot(targetReal, root))) {
      throw new Error(`multi_edit denied by sandbox (mode=workspace-write): ${targetPath} is outside allowed workspace root(s)`)
    }
    return
  }
  throw new Error(`multi_edit denied by sandbox (unknown mode=${String(mode)}): cannot modify ${targetPath}`)
}

/**
 * Locate and validate every edit against the original file text, then build
 * the updated content in one pass. Pure function exported for unit tests.
 */
export function applyAtomicEdits(source, edits, maxFileBytes = MAX_FILE_BYTES) {
  if (typeof source !== 'string') throw new TypeError('multi_edit: source must be a string')
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new Error('multi_edit: `edits` must be a non-empty array of { old_string, new_string } objects')
  }
  if (edits.length > MAX_EDITS_PER_CALL) {
    throw new Error(`multi_edit: at most ${MAX_EDITS_PER_CALL} edits per call (got ${edits.length})`)
  }

  const errors = []
  const spans = []
  let snippetsIncluded = 0
  let uniformCRLF
  let outputBytes = Buffer.byteLength(source)
  let addedLines = 0
  let removedLines = 0
  const checkSize = () => {
    if (outputBytes > maxFileBytes) {
      throw new Error(`multi_edit rejected (no changes written): result exceeds ${maxFileBytes} byte safety cap`)
    }
  }

  for (let i = 0; i < edits.length; i += 1) {
    const item = edits[i]
    if (item === null || typeof item !== 'object') {
      errors.push(`edits[${i}]: must be an object`)
      continue
    }
    let { old_string: oldStr, new_string: newStr } = item
    const { replace_all: replaceAll = false } = item
    if (typeof replaceAll !== 'boolean') {
      errors.push(`edits[${i}]: replace_all must be a boolean`)
      continue
    }
    if (typeof oldStr !== 'string' || oldStr.length === 0) {
      errors.push(`edits[${i}]: old_string must be a non-empty string`)
      continue
    }
    if (typeof newStr !== 'string') {
      errors.push(`edits[${i}]: new_string must be a string`)
      continue
    }
    // read 返回的逐行文本用 LF 拼接。纯 CRLF 文件中，单行旧文本配多行新文本也要统一换行；显式 CR 和混合换行仍保留字面语义。
    if ((oldStr.includes('\n') || newStr.includes('\n')) && !oldStr.includes('\r') && !newStr.includes('\r')) {
      uniformCRLF ??= source.includes('\r\n') && !/(?:^|[^\r])\n|\r(?!\n)/.test(source)
      if (uniformCRLF) {
        oldStr = oldStr.replaceAll('\n', '\r\n')
        newStr = newStr.replaceAll('\n', '\r\n')
      }
    }
    if (oldStr === newStr) {
      errors.push(`edits[${i}]: old_string and new_string must differ`)
      continue
    }

    // 单项全量替换无需保存每个命中位置，也不用对相同替换反复统计行数。
    const bulk = replaceAll && edits.length === 1
    const matches = []
    let count = 0
    if (!replaceAll) {
      const first = source.indexOf(oldStr)
      if (first >= 0) {
        count = 1
        matches.push(first)
        // 重叠出现（如 "aaa" 中的 "aa"）同样算多处匹配，不能只改第一处。
        const second = source.indexOf(oldStr, first + 1)
        if (second >= 0) { count = 2; matches.push(second) }
      }
    } else {
      let from = 0
      while (from <= source.length) {
        const idx = source.indexOf(oldStr, from)
        if (idx < 0) break
        count++
        if (!bulk) matches.push(idx)
        from = idx + oldStr.length
      }
    }

    if (count === 0) {
      const preview = JSON.stringify(oldStr.slice(0, 60))
      let msg = `edits[${i}]: old_string not found (${preview}). Rebuild this match from current text including indentation and line endings.`
      if (snippetsIncluded < 3) {
        const snippet = findClosestSnippet(source, oldStr)
        if (snippet !== null) {
          snippetsIncluded += 1
          msg += `\n  Closest lines in file:\n${snippet.split('\n').map(l => `    ${l}`).join('\n')}`
        }
      }
      errors.push(msg)
      continue
    }
    if (!replaceAll && matches.length > 1) {
      const locations = matches.map(index => locationAt(source, index)).join(', ')
      errors.push(`edits[${i}]: old_string matched multiple times (first matches at line:column ${locations}). Include unique surrounding text in both strings. Use replace_all only if every match should change.`)
      continue
    }

    outputBytes += count * (Buffer.byteLength(newStr) - Buffer.byteLength(oldStr))
    const delta = count * (lineCount(newStr) - lineCount(oldStr))
    if (delta >= 0) addedLines += delta
    else removedLines -= delta
    if (bulk) {
      checkSize()
      // 替换串中的 $&、$` 等按字面量写入。
      const content = source.replaceAll(oldStr, newStr.replaceAll('$', '$$$$'))
      return { content, editsApplied: 1, replacements: count, addedLines, removedLines }
    }
    for (const start of matches) {
      spans.push({ index: i, start, end: start + oldStr.length, newStr })
    }
  }

  if (spans.length > 1) {
    spans.sort((a, b) => a.start - b.start || a.index - b.index)
    // 保留覆盖最远的区间，避免被嵌套的短区间遮住后续冲突。同一对批量替换只报一次。
    const reported = new Set()
    let covering = spans[0]
    for (let k = 1; k < spans.length; k += 1) {
      const cur = spans[k]
      if (covering.end > cur.start) {
        const key = Math.min(covering.index, cur.index) * MAX_EDITS_PER_CALL + Math.max(covering.index, cur.index)
        if (!reported.has(key)) {
          reported.add(key)
          errors.push(`edits[${covering.index}] and edits[${cur.index}] overlap in the original file at line:column ${locationAt(source, cur.start)}. Combine neighbouring changes into one edit.`)
        }
      }
      if (cur.end > covering.end) covering = cur
    }
  }

  if (errors.length > 0) {
    throw new Error(`multi_edit rejected (no changes written):\n- ${errors.join('\n- ')}`)
  }

  // 收缩和扩写可以互相抵消，校验完整结果后才分配输出。
  checkSize()
  let cursor = 0
  const chunks = []
  for (const span of spans) {
    chunks.push(source.slice(cursor, span.start), span.newStr)
    cursor = span.end
  }
  chunks.push(source.slice(cursor))

  return {
    content: chunks.join(''),
    editsApplied: edits.length,
    replacements: spans.length,
    addedLines,
    removedLines,
  }
}

const parameters = {
  type: 'object',
  properties: {
    file_path: {
      type: 'string',
      description: 'Path to the UTF-8 text file to edit.',
    },
    edits: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_EDITS_PER_CALL,
      description: 'Pass an array, never a JSON string. Use unique, disjoint spans of the original file. LF-only multiline pairs follow uniform CRLF files. Any mismatch or overlap cancels all edits.',
      items: {
        type: 'object',
        properties: {
          old_string: { type: 'string', description: 'Exact literal text to match in the current file.' },
          new_string: { type: 'string', description: 'Replacement text (empty string deletes the match).' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence of old_string (default false: must match exactly once).' },
        },
        required: ['old_string', 'new_string'],
        additionalProperties: false,
      },
    },
  },
  required: ['file_path', 'edits'],
  additionalProperties: false,
}

export async function apply(ctx, config = {}) {
  const maxFileBytes = Number.isSafeInteger(config?.maxFileBytes) && config.maxFileBytes > 0
    ? config.maxFileBytes
    : MAX_FILE_BYTES
  const { ExecHostFiles, remoteSandboxPolicy } = await loadExecHostSupport(ctx)
  const mapRemotePolicy = remoteSandboxPolicy ?? fallbackRemoteSandboxPolicy
  const remoteFileServices = new WeakMap()

  const selectFiles = async exec => {
    const host = exec?.host
    if (host !== undefined) {
      const execHosts = exec?.agent?.ctx?.get?.('execHosts') ?? ctx.get?.('execHosts')
      if (!ExecHostFiles || !execHosts || typeof execHosts.handle !== 'function') {
        throw new Error(`multi_edit: execution host "${host.id ?? 'unknown'}" has no filesystem service`)
      }
      // Unwrap Cordis traceable Service proxy so WeakMap hits across calls.
      let origExecHosts = execHosts
      const seen = new Set()
      while (origExecHosts?.[ORIGINAL] !== undefined && !seen.has(origExecHosts)) {
        seen.add(origExecHosts)
        origExecHosts = origExecHosts[ORIGINAL]
      }
      let files = remoteFileServices.get(origExecHosts)
      if (files === undefined) {
        files = new ExecHostFiles(origExecHosts)
        remoteFileServices.set(origExecHosts, files)
      }
      const handle = execHosts.handle(host.id)
      const remoteCwd = typeof host.cwd === 'string' && host.cwd.length > 0 ? host.cwd : undefined
      const resolveOptions = {
        ...(remoteCwd !== undefined ? { cwd: remoteCwd } : {}),
        signal: exec?.signal,
      }
      const mapSandboxPolicy = policy => mapRemotePolicy(policy, remoteCwd, async () => {
        const caps = typeof execHosts.capabilities === 'function'
          ? await execHosts.capabilities(handle, { signal: exec?.signal })
          : undefined
        if (typeof caps?.cwd !== 'string' || caps.cwd.length === 0) {
          throw new Error(`multi_edit: execution host "${host.id ?? 'unknown'}" has no working directory for sandbox policy`)
        }
        return caps.cwd
      })
      return { fs: files.files(handle), resolveOptions, cwd: remoteCwd, remote: true, mapSandboxPolicy }
    }

    const agent = exec?.agent
    const fsService = agent?.ctx?.get?.('fs') ?? ctx.get?.('fs')
    const wd = agent?.ctx?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory')
    const cwd = agent && typeof wd?.ensure === 'function' ? await wd.ensure(agent, exec.signal)
      : (agent?.session && wd?.get?.(agent.session)) || agent?.session?.header?.cwd || wd?.current?.()
    return {
      fs: fsService,
      resolveOptions: { ...(typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}), signal: exec?.signal },
      cwd,
      remote: false,
      mapSandboxPolicy: async policy => policy,
    }
  }

  ctx.tools.register({
    name: 'multi_edit',
    description: 'Apply multiple independent literal replacements to one UTF-8 file atomically in a single call. Prefer this over separate `edit` calls or `apply_patch` when changing several separated places in the same file.',
    parameters,
    host: 'bound',
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['text'],
      },
      presentationMeta: (_args, value) => (typeof value?.path === 'string' && value.path.length > 0 ? { path: value.path } : {}),
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    presentCall(args) {
      const edits = Array.isArray(args?.edits) ? args.edits : []
      return {
        card: 'diff',
        title: `Multi-edit ${args?.file_path ?? ''} (${edits.length})`,
        diffs: edits.map(item => ({
          path: args?.file_path ?? '',
          oldText: item?.old_string || null,
          newText: item?.new_string ?? '',
        })),
        locations: args?.file_path ? [{ path: args.file_path }] : [],
      }
    },
    async execute(args, exec) {
      const rawPath = args?.file_path
      if (typeof rawPath !== 'string' || !rawPath.trim()) throw new Error('multi_edit: `file_path` must be a non-empty path')
      const selected = await selectFiles(exec)
      // Never expand `~` with local `os.homedir()` for a remote execution host.
      const filePath = selected.remote ? rawPath : expandHome(rawPath)
      const fsService = selected.fs
      if (!fsService || typeof fsService.resolve !== 'function' || typeof fsService.readText !== 'function' || typeof fsService.writeText !== 'function') {
        throw new Error('multi_edit: host filesystem service (`ctx.fs`) is unavailable')
      }
      const sandboxPolicy = exec?.agent?.ctx?.get?.('sandboxPolicy') ?? ctx.get?.('sandboxPolicy')
      const localPolicy = sandboxPolicy?.resolve?.({ session: exec?.agent?.session })
      const policy = selected.remote ? await selected.mapSandboxPolicy(localPolicy) : localPolicy
      const target = await fsService.resolve(filePath, selected.resolveOptions)
      const resolvedPath = target?.path ?? target?.displayPath ?? filePath
      // Remote hosts enforce the mapped policy in ExecHostFiles. Applying the
      // local realpath check to a remote path would validate the wrong machine.
      if (!selected.remote) enforceWriteSandbox(resolvedPath, policy, selected.cwd)

      if (typeof fsService.stat === 'function') {
        const info = await fsService.stat(target, exec?.signal)
        if (typeof info?.size === 'number' && info.size > maxFileBytes) {
          throw new Error(`multi_edit refused: ${resolvedPath} is ${info.size} bytes (exceeds ${maxFileBytes} byte safety cap)`)
        }
      }

      const original = await fsService.readText(target, exec?.signal)
      const originalBytes = Buffer.byteLength(original, 'utf8')
      if (originalBytes > maxFileBytes) {
        throw new Error(`multi_edit refused: ${resolvedPath} is ${originalBytes} bytes (exceeds ${maxFileBytes} byte safety cap)`)
      }

      const result = applyAtomicEdits(original, args.edits, maxFileBytes)
      const intent = typeof ctx.waterfall === 'function'
        ? await ctx.waterfall('fs/write-intent', target, exec, () => undefined)
        : undefined
      const outcome = await fsService.writeText(target, result.content, intent, exec?.signal, policy)
      if (outcome?.version !== undefined && typeof ctx.emit === 'function') {
        ctx.emit('fs/observed', target, { kind: 'present', version: outcome.version }, exec)
      }
      const displayPath = target?.displayPath ?? target?.path ?? filePath
      return {
        text: `Applied ${result.editsApplied} edit(s) (${result.replacements} replacement(s), +${result.addedLines}/-${result.removedLines} lines) in ${displayPath}.`,
        path: resolvedPath,
      }
    },
  })
}
