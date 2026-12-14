/**
 * 20261208-ergo — Unified low-friction edit recovery & post-write syntax check.
 *
 * 1. `findClosestSnippet(source, oldString)`: when `edit` / `multi_edit` fails
 *    with `old_string not found`, returns the closest matching ±radius lines
 *    with 1-based line numbers so the model can fix the edit immediately
 *    without spending an extra `read` round-trip.
 * 2. `quickSyntaxCheck(filePath)`: best-effort syntax
 *    validation for `.json` (`JSON.parse`) and `.js`/`.mjs`/`.cjs`
 *    (`node --check`, pure V8 parse, never executes user code). Silent (0 bytes)
 *    on valid files; returns a concise diagnostic on syntax errors.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { extname } from 'node:path'

const MAX_INSPECT_BYTES = 512 * 1024
const DEFAULT_RADIUS = 5
const DEFAULT_MAX_LINES = 16
const DEFAULT_MAX_CHARS = 1200
const SYNTAX_CHECK_TIMEOUT_MS = 1000
const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs'])

const normalizeLine = (line) => String(line ?? '').trim().replace(/\s+/g, ' ')

const tokenize = (text) => {
  const matches = normalizeLine(text).toLowerCase().match(/[a-z0-9_$\u4e00-\u9fff]+/g)
  return matches ? new Set(matches) : new Set()
}

const lineSimilarity = (normA, tokensA, normB, tokensB) => {
  if (normA.length === 0 || normB.length === 0) return 0
  if (normA === normB) return 1.0
  const shorter = normA.length <= normB.length ? normA : normB
  const longer = normA.length <= normB.length ? normB : normA
  if (shorter.length >= 8 && longer.includes(shorter)) {
    return 0.8 + 0.15 * (shorter.length / longer.length)
  }
  if (tokensA.size === 0 || tokensB.size === 0) return 0
  let intersection = 0
  for (const tok of tokensA) {
    if (tokensB.has(tok)) intersection += 1
  }
  if (intersection === 0) return 0
  const union = tokensA.size + tokensB.size - intersection
  return intersection / union
}

/**
 * Find the closest matching region in `source` for a missing `oldString`.
 * Returns a formatted numbered snippet string, or `null` when no plausible match exists.
 */
export function findClosestSnippet(source, oldString, options = {}) {
  if (typeof source !== 'string' || typeof oldString !== 'string') return null
  if (source.length === 0 || source.length > MAX_INSPECT_BYTES) return null
  const radius = Number.isSafeInteger(options.radius) && options.radius >= 0 ? options.radius : DEFAULT_RADIUS
  const maxLines = Number.isSafeInteger(options.maxLines) && options.maxLines > 0 ? options.maxLines : DEFAULT_MAX_LINES
  const maxChars = Number.isSafeInteger(options.maxChars) && options.maxChars >= 120 ? options.maxChars : DEFAULT_MAX_CHARS

  const needleLines = oldString.split(/\r?\n/)
  const anchors = needleLines
    .map((raw, offset) => ({ raw, offset, norm: normalizeLine(raw) }))
    .filter(item => item.norm.length >= 4 && !/^[\[\]{}(),;]+$/.test(item.norm))
    .sort((a, b) => b.norm.length - a.norm.length)
    .slice(0, 3)
    .map(item => ({ ...item, tokens: tokenize(item.norm) }))

  if (anchors.length === 0) return null

  const fileLines = source.split(/\r?\n/)
  let bestScore = 0
  let bestAnchor = null
  let bestFileLine = -1

  for (let i = 0; i < fileLines.length; i += 1) {
    const norm = normalizeLine(fileLines[i])
    if (norm.length === 0) continue
    let tokens
    for (const anchor of anchors) {
      if (anchor.norm === norm) {
        bestScore = 1.0
        bestAnchor = anchor
        bestFileLine = i
        break
      }
      tokens ??= tokenize(norm)
      const score = lineSimilarity(anchor.norm, anchor.tokens, norm, tokens)
      if (score > bestScore) {
        bestScore = score
        bestAnchor = anchor
        bestFileLine = i
      }
    }
    if (bestScore >= 1.0) break
  }

  if (bestFileLine < 0 || bestScore < 0.50) return null

  const approxStart = Math.max(0, bestFileLine - bestAnchor.offset)
  const start = Math.max(0, approxStart - radius)
  const desiredEnd = Math.min(fileLines.length - 1, approxStart + Math.max(needleLines.length - 1, 0) + radius)
  const end = Math.min(desiredEnd, start + maxLines - 1)

  const width = String(end + 1).length
  const maxLineChars = Math.max(80, Math.min(240, maxChars - width - 16))
  const rendered = []
  let chars = 0
  for (let idx = start; idx <= end; idx += 1) {
    const raw = fileLines[idx]
    const clipped = raw.length > maxLineChars ? `${raw.slice(0, maxLineChars - 3)}...` : raw
    const line = `${String(idx + 1).padStart(width, ' ')} | ${clipped}`
    if (rendered.length > 0 && chars + line.length + 1 > maxChars) {
      rendered.push('... (truncated)')
      break
    }
    rendered.push(line)
    chars += line.length + 1
  }
  return rendered.join('\n')
}

/** Read a bounded UTF-8 file from disk and return the closest snippet for `oldString`, or `null`. */
export function findClosestSnippetFromFile(filePath, oldString, options = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null
  try {
    const info = statSync(filePath)
    if (!info.isFile() || info.size === 0 || info.size > MAX_INSPECT_BYTES) return null
    const content = readFileSync(filePath, 'utf8')
    return findClosestSnippet(content, oldString, options)
  } catch {
    return null
  }
}

/** Clean noisy Node stack lines from `node --check` stderr, keeping location + syntax error. */
const formatNodeSyntaxError = (stderr) => {
  const lines = String(stderr ?? '').split(/\r?\n/)
  const kept = []
  for (const line of lines) {
    if (/^\s+at\s+/.test(line)) break
    if (line.trim().startsWith('Node.js v')) break
    kept.push(line)
  }
  const text = kept.join('\n').trim() || String(stderr ?? '').trim()
  return text.length > 420 ? `${text.slice(0, 417)}...` : text
}

/**
 * Authoritative, fail-open syntax check for freshly written `.json` and `.js`/`.mjs`/`.cjs` files.
 * Never executes user code (`JSON.parse` / `node --check`). Returns `{ ok: true }` for all other types.
 */
export function quickSyntaxCheck(filePath, content) {
  if (typeof filePath !== 'string' || filePath.length === 0) return { ok: true }
  const ext = extname(filePath).toLowerCase()
  if (ext !== '.json' && !JS_EXTENSIONS.has(ext)) return { ok: true }

  try {
    if (ext === '.json') {
      // 这些配置允许 JSONC。没有对应解析器时跳过，避免提示删除合法注释或尾逗号。
      if (/(?:^|[\\/])(?:(?:ts|js)config(?:\.[^\\/]+)?|\.eslintrc|\.vscode[\\/][^\\/]+)\.json$/i.test(filePath)) return { ok: true }
      let text = typeof content === 'string' ? content : undefined
      if (text === undefined) {
        const info = statSync(filePath)
        if (!info.isFile() || info.size > MAX_INSPECT_BYTES) return { ok: true }
        text = readFileSync(filePath, 'utf8')
      } else if (Buffer.byteLength(text, 'utf8') > MAX_INSPECT_BYTES) {
        return { ok: true }
      }
      try {
        JSON.parse(text.replace(/^\uFEFF/, ''))
        return { ok: true }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        return { ok: false, language: 'json', message: message.slice(0, 420) }
      }
    }

    // JS / MJS / CJS via V8 `--check` (pure parse, never runs code).
    const info = statSync(filePath)
    if (!info.isFile() || info.size > MAX_INSPECT_BYTES) return { ok: true }
    try {
      execFileSync(process.execPath, ['--check', filePath], {
        timeout: SYNTAX_CHECK_TIMEOUT_MS,
        stdio: ['ignore', 'ignore', 'pipe'],
        encoding: 'utf8',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      })
      return { ok: true }
    } catch (err) {
      // Timeout or spawn failure fails open (do not emit false syntax errors).
      if (err?.killed === true || err?.code === 'ETIMEDOUT' || err?.code === 'ENOENT') return { ok: true }
      const stderr = err?.stderr?.toString?.('utf8') ?? ''
      if (!/SyntaxError/.test(stderr)) return { ok: true }
      return { ok: false, language: ext.slice(1), message: formatNodeSyntaxError(stderr) }
    }
  } catch {
    return { ok: true }
  }
}
