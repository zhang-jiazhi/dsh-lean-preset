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
 *  - Declares `environment: 'bound'` so bound execution worlds are respected.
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
import { findClosestSnippet } from './edit-recovery.mjs?release=20261208-ergo'

export const name = 'lean-multi-edit'
export const inject = ['tools', 'fs']

const MAX_EDITS_PER_CALL = 50
export const MAX_FILE_BYTES = 5 * 1024 * 1024

const expandHome = (value) => {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

const lineCount = (text) => (text.length === 0 ? 0 : text.split('\n').length)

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
    for (const candidate of [policy.workspaceRoot, policy.root, policy.cwd, cwd]) {
      if (typeof candidate === 'string' && candidate.length > 0) roots.push(candidate)
    }
    if (Array.isArray(policy.writableRoots)) {
      for (const r of policy.writableRoots) {
        if (typeof r === 'string' && r.length > 0) roots.push(r)
      }
    }
    if (roots.length === 0) {
      throw new Error(`multi_edit denied by sandbox (mode=workspace-write): no workspace root resolved for ${targetPath}`)
    }
    const targetReal = canonicalRealPath(targetPath)
    if (!roots.some(root => isWithinRoot(targetReal, root))) {
      throw new Error(`multi_edit denied by sandbox (mode=workspace-write): ${targetPath} is outside allowed workspace root(s)`)
    }
  }
}

/**
 * Locate and validate every edit against the original file text, then build
 * the updated content in one pass. Pure function exported for unit tests.
 */
export function applyAtomicEdits(source, edits) {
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

  for (let i = 0; i < edits.length; i += 1) {
    const item = edits[i]
    if (item === null || typeof item !== 'object') {
      errors.push(`edits[${i}]: must be an object`)
      continue
    }
    const { old_string: oldStr, new_string: newStr, replace_all: replaceAll = false } = item
    if (typeof oldStr !== 'string' || oldStr.length === 0) {
      errors.push(`edits[${i}]: old_string must be a non-empty string`)
      continue
    }
    if (typeof newStr !== 'string') {
      errors.push(`edits[${i}]: new_string must be a string`)
      continue
    }
    if (oldStr === newStr) {
      errors.push(`edits[${i}]: old_string and new_string must differ`)
      continue
    }

    const matches = []
    let from = 0
    while (from <= source.length) {
      const idx = source.indexOf(oldStr, from)
      if (idx < 0) break
      matches.push(idx)
      from = idx + oldStr.length
      if (!replaceAll && matches.length > 1) break
    }

    if (matches.length === 0) {
      const preview = oldStr.slice(0, 60).replace(/\n/g, '\\n')
      let msg = `edits[${i}]: old_string not found ("${preview}")`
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
      const preview = oldStr.slice(0, 60).replace(/\n/g, '\\n')
      errors.push(`edits[${i}]: old_string matched multiple times (set replace_all: true or add surrounding context: "${preview}")`)
      continue
    }

    for (const start of matches) {
      spans.push({ index: i, start, end: start + oldStr.length, oldStr, newStr })
    }
  }

  if (spans.length > 1) {
    spans.sort((a, b) => a.start - b.start || a.index - b.index)
    for (let k = 1; k < spans.length; k += 1) {
      const prev = spans[k - 1]
      const cur = spans[k]
      if (prev.end > cur.start) {
        errors.push(`edits[${prev.index}] and edits[${cur.index}] overlap in the original file; combine neighbouring changes into one edit`)
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`multi_edit rejected (no changes written):\n- ${errors.join('\n- ')}`)
  }

  let cursor = 0
  const chunks = []
  let addedLines = 0
  let removedLines = 0
  for (const span of spans) {
    chunks.push(source.slice(cursor, span.start), span.newStr)
    cursor = span.end
    const beforeLines = lineCount(span.oldStr)
    const afterLines = lineCount(span.newStr)
    if (afterLines >= beforeLines) addedLines += afterLines - beforeLines
    else removedLines += beforeLines - afterLines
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
      description: 'Ordered list of independent literal replacements evaluated against the file before this call. If any edit fails or overlaps, nothing is written.',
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

export function apply(ctx, config = {}) {
  const maxFileBytes = Number.isSafeInteger(config?.maxFileBytes) && config.maxFileBytes > 0
    ? config.maxFileBytes
    : MAX_FILE_BYTES

  ctx.tools.register({
    name: 'multi_edit',
    description: 'Apply multiple independent literal replacements to one UTF-8 file atomically in a single call. Prefer this over separate `edit` calls or `apply_patch` when changing several separated places in the same file.',
    parameters,
    environment: 'bound',
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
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
      const filePath = typeof args?.file_path === 'string' ? expandHome(args.file_path.trim()) : ''
      if (!filePath) throw new Error('multi_edit: `file_path` must be a non-empty path')
      const fsService = exec?.agent?.ctx?.get?.('fs') ?? ctx.get?.('fs')
      if (!fsService || typeof fsService.resolve !== 'function' || typeof fsService.readText !== 'function' || typeof fsService.writeText !== 'function') {
        throw new Error('multi_edit: host filesystem service (`ctx.fs`) is unavailable')
      }
      const cwd = exec?.agent?.session?.header?.cwd ?? ctx.get?.('workingDirectory')?.current?.()
      const resolveOptions = typeof cwd === 'string' && cwd.length > 0 ? { cwd } : {}
      const sandboxPolicy = exec?.agent?.ctx?.get?.('sandboxPolicy') ?? ctx.get?.('sandboxPolicy')
      const policy = sandboxPolicy?.resolve?.({ session: exec?.agent?.session })
      const target = await fsService.resolve(filePath, resolveOptions)
      const resolvedPath = target?.path ?? target?.displayPath ?? filePath
      enforceWriteSandbox(resolvedPath, policy, cwd)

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

      const result = applyAtomicEdits(original, args.edits)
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
      }
    },
  })
}
