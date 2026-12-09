/**
 * lean-compaction-file-ledger — append a DETERMINISTIC file ledger to every
 * compaction checkpoint instead of hoping the summarizer remembered.
 *
 * WHY THIS EXISTS:
 *
 * `dsh-compaction-basic` replaces the oldest region with one LLM-written
 * summary. Whether that summary still mentions "I already read config.ts" and
 * "I already edited router.mjs" is pure probability: the instruction
 * (`COMPACTION_INSTRUCTION`, `lib/index.js:274-287`) asks for "current progress
 * and key decisions", and a model under a token cap drops file names first.
 *
 * Measured on this install (14 days, 17 sessions, 79 summaries): **0 of 79
 * summaries contained any deterministic file list**. The same measurement
 * shows 0.44 re-reads per compaction afterwards — each one is a full tool
 * round trip plus a re-sent file body.
 *
 * The fix is not a better prompt (the instruction is a module-level constant
 * with no config key, and rewriting it would still leave the result
 * probabilistic). The fix is to stop asking the model: scan the session's own
 * `tool/call` events, and append the file set this session actually read and
 * modified as machine-readable text.
 *
 * HOW IT HOOKS IN:
 *
 * `summarize()` is the documented sole subclass hook
 * (`lib/index.js:832-860`, "Override this sole hook for a template or remote
 * summarizer"). The engine reaches it through `this.summarize(...)`
 * (`lib/index.js:1072`), so an own-property override on the instance returned
 * by `ctx.get('compaction')` is what those internal calls resolve to. This is
 * the same instance-override technique `compaction-refill-guard.mjs` already
 * uses on `compactPressure` / `compactRegion`, and it needs no import of the
 * `@deepseek-ai/*` package (preset plugin directories cannot resolve those
 * bare specifiers — verified: `ERR_MODULE_NOT_FOUND`).
 *
 * WHY APPEND RATHER THAN REGENERATE:
 *
 * The original `summarize()` already replays the conversation prefix (system
 * prompt, tools, leading messages) so the auxiliary call is a genuine prefix
 * of the last routed request and the provider's warm cache is reused. Replacing
 * it would forfeit that. Appending after it keeps the call byte-identical and
 * only extends the committed checkpoint message.
 *
 * `rawOutput` is deliberately left as the model produced it: it is the
 * recorded raw call output, while `summary` is what actually got committed.
 * The `compaction/summary` event stores both, so the ledger is auditable.
 *
 * SIZE DISCIPLINE:
 *
 * A checkpoint is rejected when the framed summary is not smaller than the
 * region it replaces (`lib/index.js:606-607`), and that check runs AFTER this
 * hook returns, so an oversized ledger would turn a working compaction into a
 * hard failure. Measured on this install's 420 real compactions: the smallest
 * ones leave only 103 estimated tokens of headroom, and a fixed 2400-character
 * ledger would have flipped **39 of 420 (9.3%)**. The budget is therefore
 * derived from the actual headroom — the region's own price minus what the
 * model already wrote — instead of being a constant. An empty ledger appends
 * nothing at all.
 */

import nodePath from 'node:path'
import { homedir } from 'node:os'
import { isReadOnlyBashCommand } from './bash-readonly-check.mjs?release=20261208-parallel'
import { installCompactionHook } from './compaction-hook-slot.mjs?release=20261208-final'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'lean-compaction-file-ledger'

/**
 * `compaction` is the service whose `summarize` hook this replaces. Nothing
 * else is injected: the budget is priced with the same fixed-density formula
 * `dsh-token-meter` uses (`estimateMessage` = per-block price + 4 role tokens),
 * reproduced locally so this plugin adds no activation dependency beyond the
 * one service it must override.
 */
export const inject = ['compaction']

export const DEFAULT_MAX_FILES = 40
export const DEFAULT_MAX_CHARS = 2400

/**
 * Estimated tokens kept free between the ledger and the region size. The
 * engine's comparison is `framedSummaryTokens >= shadowedRouteTokens`; this
 * reserve absorbs the checkpoint framing plus the gap between the heuristic
 * price this plugin can compute and the route price the engine compares.
 */
export const HEADROOM_RESERVE_TOKENS = 256

/**
 * `dsh-token-meter` prices text at a fixed density of 4 characters per token
 * (`lib/types/estimate.js:10`), so characters and tokens convert exactly and
 * the budget can be computed in the same unit the engine compares.
 */
export const CHARS_PER_TOKEN = 4

/** Per-block structural overhead, matching `dsh-token-meter`'s `BLOCK_OVERHEAD`. */
export const BLOCK_OVERHEAD = 4

/** Role-framing overhead, matching `dsh-token-meter`'s `ROLE_OVERHEAD`. */
export const ROLE_OVERHEAD = 4

/** Opening/closing tags, machine-readable so a later turn can grep them. */
export const USER_REQ_OPEN = '<user-requirements>'
export const USER_REQ_CLOSE = '</user-requirements>'
export const READ_OPEN = '<read-files>'
export const READ_CLOSE = '</read-files>'
export const MODIFIED_OPEN = '<modified-files>'
export const MODIFIED_CLOSE = '</modified-files>'
export const OPEN_TODOS_OPEN = '<open-todos>'
export const OPEN_TODOS_CLOSE = '</open-todos>'
export const RECENT_COMMANDS_OPEN = '<recent-commands>'
export const RECENT_COMMANDS_CLOSE = '</recent-commands>'
export const SESSION_RETRIEVAL_OPEN = '<session-retrieval>'
export const SESSION_RETRIEVAL_CLOSE = '</session-retrieval>'

const MAX_USER_FOLLOWUPS = 4
const MAX_ORIGINAL_REQ_CHARS = 480
const MAX_FOLLOWUP_REQ_CHARS = 220
const MAX_TODOS = 12
const MAX_COMMANDS = 6
const MAX_COMMAND_LINE_CHARS = 100
const MAX_TODO_LINE_CHARS = 100

/**
 * Tool names whose `file_path` argument names a file the model read.
 * `read_image` shares the `file_path` shape and accounts for 835 real calls on
 * this install, so omitting it would leave every image the model looked at out
 * of the ledger — exactly the kind of "did I already see this?" question the
 * ledger exists to answer.
 */
const READ_TOOLS = new Set(['read', 'read_image'])

/** Tool names whose `file_path` argument names a file the model changed. */
const WRITE_TOOLS = new Set(['write', 'edit', 'multi_edit'])

/** `apply_patch` carries its targets inside the patch body, not in an argument. */
const PATCH_TOOL = 'apply_patch'

/**
 * Patch header lines that name a target file. `Move to:` is included because a
 * move both creates and removes a path, and either side is worth remembering.
 */
const PATCH_PATH_PATTERN = /^\*\*\* (?:Update|Add|Delete) File: (.+?)\s*$/gm
const PATCH_MOVE_PATTERN = /^\*\*\* Move to: (.+?)\s*$/gm

/**
 * Parse a tool-call `arguments` value, which the session log stores as the raw
 * JSON string the model emitted. Malformed arguments are not this plugin's
 * problem: a call that cannot be parsed simply contributes no path.
 *
 * @param raw - raw `arguments` field from a durable `tool/call` event.
 * @returns the parsed object, or `undefined` when it is not a JSON object.
 */
export function parseArguments(raw) {
  if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

/**
 * Collect the target paths named by one durable `tool/call` event.
 *
 * @param toolName - the called tool's name.
 * @param argumentsValue - raw or parsed `arguments` field.
 * @returns `{ read, modified }` path lists; both empty for unrelated tools.
 */
export function pathsOfCall(toolName, argumentsValue) {
  const parsed = parseArguments(argumentsValue)
  if (parsed === undefined) return { read: [], modified: [] }
  if (READ_TOOLS.has(toolName)) {
    const path = parsed.file_path
    return { read: typeof path === 'string' && path.length > 0 ? [path] : [], modified: [] }
  }
  if (WRITE_TOOLS.has(toolName)) {
    const path = parsed.file_path
    return { read: [], modified: typeof path === 'string' && path.length > 0 ? [path] : [] }
  }
  if (toolName === PATCH_TOOL) {
    const body = parsed.input
    if (typeof body !== 'string') return { read: [], modified: [] }
    const modified = []
    for (const pattern of [PATCH_PATH_PATTERN, PATCH_MOVE_PATTERN]) {
      // `matchAll` needs its own regex state per call; the shared literals are
      // global, so reset `lastIndex` before reuse.
      pattern.lastIndex = 0
      for (const match of body.matchAll(pattern)) {
        if (typeof match[1] === 'string' && match[1].length > 0) modified.push(match[1])
      }
    }
    return { read: [], modified }
  }
  return { read: [], modified: [] }
}

/**
 * Normalise a path for display. Absolute paths under the session cwd become
 * relative because the model already knows the cwd from its environment
 * context, and the shorter form keeps the ledger affordable. Paths outside the
 * cwd keep their absolute form: a truncated prefix would not identify them.
 *
 * Both sides are normalised through the platform `path` module before the
 * comparison. A plain `startsWith(cwd + separator)` was measurably wrong on
 * every real-world variation (verified on this install):
 *
 * | input                  | cwd              | naive result        |
 * |------------------------|------------------|---------------------|
 * | `C:/work/a.ts`         | `C:\work`        | not relativised     |
 * | `C:\work\a.ts`         | `C:/work`        | not relativised     |
 * | `/tmp/x/a.ts`          | `/private/tmp/x` | not relativised     |
 * | `cwd//a.ts`            | `cwd`            | `"/a.ts"` (wrong)   |
 * | `cwd/./a.ts`           | `cwd`            | `"./a.ts"` (wrong)  |
 *
 * 350 real `file_path` values also start with `~`, which `path.resolve` would
 * otherwise turn into a bogus path joined onto the cwd.
 *
 * @param path - path as the model wrote it.
 * @param cwd - session working directory, when known.
 * @returns the display form; empty string for an unusable input.
 */
export function displayPath(path, cwd) {
  if (typeof path !== 'string') return ''
  const trimmed = path.trim()
  if (trimmed.length === 0) return ''
  const style = pathStyle(trimmed.length > 0 ? trimmed : cwd)
  const aliased = expandHome(trimmed)
  if (typeof cwd !== 'string' || cwd.length === 0) return aliased
  const expandedCwd = expandHome(cwd.trim())
  if (expandedCwd.length === 0) return aliased
  // `resolve` collapses `..`, `.` and duplicate separators on both sides, so
  // the prefix comparison below sees canonical strings.
  const absolutePath = style.resolve(aliased)
  const absoluteCwd = style.resolve(expandedCwd)
  const relative = style.relative(absoluteCwd, absolutePath)
  if (relative.length === 0) return basenameOf(style, absolutePath)
  // A path outside the cwd comes back as `../…` or as an absolute path on
  // Windows when the drives differ; neither is clearer than the familiar form.
  if (style.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${style.sep}`)) return trimmed
  return style === win32Style ? relative.replaceAll('\\', '/') : relative
}

/** POSIX `path` helpers. */
const posixStyle = {
  sep: '/',
  resolve: value => nodePath.posix.resolve(value),
  relative: (from, to) => nodePath.posix.relative(from, to),
  isAbsolute: value => nodePath.posix.isAbsolute(value),
}

/** Windows `path` helpers, used whenever the value looks like a Windows path. */
const win32Style = {
  sep: '\\',
  resolve: value => nodePath.win32.resolve(value),
  relative: (from, to) => nodePath.win32.relative(from, to),
  isAbsolute: value => nodePath.win32.isAbsolute(value),
}

/**
 * Pick the path flavour for a value: a drive letter or a backslash means
 * Windows, everything else POSIX. Mixed separators (`C:/work/a.ts`) are common
 * in tool arguments, and `win32` handles both.
 *
 * @param value - path-like string.
 * @returns the helper set to use.
 */
export function pathStyle(value) {
  const text = typeof value === 'string' ? value : ''
  return /^[A-Za-z]:[\\/]/.test(text) || text.includes('\\') ? win32Style : posixStyle
}

/** Expand a leading `~` because tools accept it but `path.resolve` does not. */
function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return nodePath.join(homedir(), value.slice(2))
  return value
}

/** Last segment of an absolute path, used when the path IS the cwd. */
function basenameOf(style, value) {
  const trimmed = value.replace(/[\\/]+$/, '')
  const parts = trimmed.split(style.sep === '\\' ? /[\\/]/ : '/')
  return parts.at(-1) ?? ''
}

/**
 * Order a set of paths so the most recently touched come last, matching the
 * order they were written in. Insertion order of the underlying `Set` already
 * tracks recency because `observe()` re-inserts on every touch.
 *
 * @param set - per-session path set.
 * @returns the paths, oldest first.
 */
export function recentPaths(set) {
  return [...set]
}

/**
 * Render one bounded tag block.
 *
 * @param open - opening tag.
 * @param close - closing tag.
 * @param paths - display paths, oldest first.
 * @param maxFiles - hard cap on listed paths.
 * @param maxChars - hard cap on the rendered block length.
 * @returns the rendered block, or empty string when there is nothing to list.
 */
export function renderBlock(open, close, paths, maxFiles, maxChars) {
  if (paths.length === 0) return ''
  const head = `${open}\n`
  const tail = `\n${close}`
  // Budget for the payload only; the tags are always affordable on their own.
  const budget = Math.max(0, maxChars - head.length - tail.length)
  const kept = []
  let used = 0
  // Newest first, because a cap must drop the least useful entries.
  for (const path of [...paths].reverse()) {
    if (kept.length >= maxFiles) break
    const cost = path.length + 1
    if (used + cost > budget) continue
    kept.push(path)
    used += cost
  }
  if (kept.length === 0) return ''
  return `${head}${kept.reverse().join('\n')}${tail}`
}

/**
 * Build the ledger text for one session's accumulated file sets.
 *
 * Files that were modified are excluded from the read list: "modified" already
 * implies the model knows the file, and repeating it spends checkpoint budget
 * without adding information.
 *
 * @param ledger - `{ read, modified }` sets of display paths.
 * @param options - resolved caps; `maxChars` is the whole allowance for the
 *   rendered blocks, the explanatory line included.
 * @returns the ledger text; empty string when both sets are empty.
 */
export function ledgerText(ledger, options) {
  const maxFiles = options.maxFiles
  const intro = 'Deterministic state ledger for this session (recorded from user prompts and tool calls, not written by the summarizer). Paths are relative to the session cwd when they were under it:'
  const budget = Math.max(0, options.maxChars - intro.length - 2)
  if (budget === 0) return ''
  const userRequirements = Array.isArray(ledger.userRequirements) ? ledger.userRequirements : []
  const modified = recentPaths(ledger.modified ?? [])
  const modifiedOnly = new Set(modified)
  const read = recentPaths(ledger.read ?? []).filter(path => !modifiedOnly.has(path))
  const openTodos = Array.isArray(ledger.openTodos) ? ledger.openTodos : []
  const recentCommands = Array.isArray(ledger.recentCommands) ? ledger.recentCommands : []

  const parts = []
  let used = 0

  // 1) User original goal & follow-up constraints first (capped at 35% of total budget so files always fit).
  if (userRequirements.length > 0 && budget >= 200) {
    const reqBudget = Math.floor(budget * 0.35)
    // Preserve oldest-first order (original request first, then follow-ups) by slicing from head+tail.
    const head = `${USER_REQ_OPEN}\n`
    const tail = `\n${USER_REQ_CLOSE}`
    const payloadBudget = Math.max(0, reqBudget - head.length - tail.length)
    const keptReqs = []
    let reqUsed = 0
    for (const line of userRequirements) {
      const cost = line.length + 1
      if (reqUsed + cost > payloadBudget) continue
      keptReqs.push(line)
      reqUsed += cost
    }
    if (keptReqs.length > 0) {
      const reqBlock = `${head}${keptReqs.join('\n')}${tail}`
      parts.push(reqBlock)
      used += reqBlock.length + 2
    }
  }

  // 2) Core file blocks (<read-files> / <modified-files>).
  const remainingAfterReq = Math.max(0, budget - used)
  const hasTailExtras = openTodos.length > 0 || recentCommands.length > 0
  const fileBudget = hasTailExtras ? Math.floor(remainingAfterReq * 0.65) : remainingAfterReq
  const half = Math.floor(fileBudget / 2)
  const readBlock = renderBlock(READ_OPEN, READ_CLOSE, read, maxFiles, half)
  const modifiedBlock = renderBlock(MODIFIED_OPEN, MODIFIED_CLOSE, modified, maxFiles, fileBudget - readBlock.length)
  for (const blk of [readBlock, modifiedBlock]) {
    if (blk.length > 0) {
      parts.push(blk)
      used += blk.length + 2
    }
  }

  // 3) Open todos.
  if (openTodos.length > 0) {
    const todoBudget = Math.max(0, budget - used)
    const todoBlock = renderBlock(OPEN_TODOS_OPEN, OPEN_TODOS_CLOSE, openTodos, MAX_TODOS, todoBudget)
    if (todoBlock.length > 0) {
      parts.push(todoBlock)
      used += todoBlock.length + 2
    }
  }

  // 4) Recent non-readonly commands with outcome.
  if (recentCommands.length > 0) {
    const cmdBudget = Math.max(0, budget - used)
    const cmdLines = recentCommands.map(entry => `[${entry.status}] ${entry.cmd}`)
    const cmdBlock = renderBlock(RECENT_COMMANDS_OPEN, RECENT_COMMANDS_CLOSE, cmdLines, MAX_COMMANDS, cmdBudget)
    if (cmdBlock.length > 0) {
      parts.push(cmdBlock)
      used += cmdBlock.length + 2
    }
  }

  if (parts.length === 0) return ''

  // 5) On-demand pre-compaction retrieval pointer (MiniMax §3.5: +18pt on long-horizon recall).
  // Only emitted when the ledger already has state and remaining headroom comfortably fits it.
  const rawSessionId = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
  const safeSessionId = rawSessionId.replace(/<\/?[a-z][^>]*>/gi, '').replace(/[\r\n`]/g, '').slice(0, 96)
  if (safeSessionId.length > 0) {
    const hint = `${SESSION_RETRIEVAL_OPEN}\nEarlier user/assistant dialogue in session \`${safeSessionId}\` can be retrieved via \`tool_gateway\`: call \`search_history({"sessionId":"${safeSessionId}","query":"<keywords>"})\` to get \`seq\`, then \`history_context({"sessionId":"${safeSessionId}","seq":<n>})\` (tool outputs are not indexed; inspect code via \`read\`/\`grep\` on the files above).\n${SESSION_RETRIEVAL_CLOSE}`
    if (used + hint.length + 2 <= budget) {
      parts.push(hint)
    }
  }

  return [intro, ...parts].join('\n\n')
}

/**
 * Estimated tokens for one text block as `dsh-token-meter` prices it.
 *
 * @param text - block text.
 * @returns estimated tokens.
 */
export function estimateTextTokens(text) {
  return Math.ceil(String(text ?? '').length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
}

/**
 * Derive the ledger allowance from the headroom this compaction actually has.
 *
 * The engine rejects a checkpoint whose framed summary is not smaller than the
 * region it replaces, so the ledger may only spend what the model summary left
 * over. `shadowedTokens` is the region's own price and `summaryTokens` is the
 * model output, both in `dsh-token-meter` units, which makes the subtraction
 * the same comparison the engine performs a few lines later.
 *
 * @param shadowedTokens - estimated tokens of the region being replaced.
 * @param summaryTokens - estimated tokens the model already produced.
 * @param options - resolved caps; `maxChars` is the hard ceiling.
 * @returns the character allowance for the ledger, possibly zero.
 */
export function ledgerAllowance(shadowedTokens, summaryTokens, options) {
  if (typeof shadowedTokens !== 'number' || typeof summaryTokens !== 'number') return 0
  if (!Number.isFinite(shadowedTokens) || !Number.isFinite(summaryTokens)) return 0
  // The checkpoint gains the preamble and the summary tags on top of the model
  // output; `HEADROOM_RESERVE_TOKENS` covers those plus the gap between the
  // heuristic price and the route price the engine compares against.
  const headroom = shadowedTokens - summaryTokens - HEADROOM_RESERVE_TOKENS
  if (headroom <= 0) return 0
  return Math.min(options.maxChars, headroom * CHARS_PER_TOKEN)
}

/**
 * Estimated tokens of the region the summary replaces.
 *
 * CRITICAL: `buildSummarizationInput` prepends the protected system head to the
 * replayed region (`lib/index.js:701-710`), but `selectCompactableRange` starts
 * the range at `firstIdx = 1` whenever that head exists (`lib/index.js:420`),
 * and `compactRegion` refuses a range that includes it (`lib/index.js:562`).
 * The head is therefore replayed into the auxiliary call but is NOT part of the
 * span whose price the engine compares against — counting it here would inflate
 * the allowance. Measured on this install: the head is 56 estimated tokens at
 * the median but reaches 29,907 in the largest session, which is more than the
 * entire 400k trigger's typical compaction headroom.
 *
 * A message is treated as the head only when it is the first entry and carries
 * `role: "system"`, which is exactly the shape `systemHead` produces.
 *
 * @param input - replayed conversation prefix handed to `summarize`.
 * @returns estimated tokens; 0 when the input cannot be priced.
 */
export function regionTokens(input) {
  const messages = input?.messages
  if (!Array.isArray(messages)) return 0
  const first = messages[0]
  const start = messages.length > 1 && first?.role === 'system' ? 1 : 0
  let total = 0
  for (let index = start; index < messages.length; index++) total += estimateMessageTokens(messages[index])
  return total
}

/**
 * Estimated tokens of the model's own summary blocks.
 *
 * @param blocks - text/reasoning content blocks.
 * @returns estimated tokens.
 */
export function summaryTokens(blocks) {
  if (!Array.isArray(blocks)) return 0
  let total = 0
  for (const block of blocks) total += estimateTextTokens(block?.text ?? '')
  return total
}

/**
 * Estimated tokens of one content block, reproducing `dsh-token-meter`'s
 * `estimateContent` (`lib/types/estimate.js:40-52`) arm for arm so the local
 * price matches the meter's own arithmetic.
 *
 * Only the arms that carry content are reproduced exactly; anything else falls
 * back to the meter's structural rule (`JSON.stringify(block).length / 4` plus
 * the per-block overhead), which is what the meter itself does for `default`.
 *
 * @param block - content block.
 * @returns estimated tokens for this block.
 */
export function estimateBlockTokens(block) {
  switch (block?.type) {
    case 'text':
    case 'reasoning':
      return Math.ceil(String(block.text ?? '').length / CHARS_PER_TOKEN) + BLOCK_OVERHEAD
    case 'tool-call':
      return Math.ceil(String(block.name ?? '').length / CHARS_PER_TOKEN)
        + Math.ceil(String(block.arguments ?? '').length / CHARS_PER_TOKEN)
        + BLOCK_OVERHEAD
    default:
      return BLOCK_OVERHEAD + Math.ceil(JSON.stringify(block ?? null).length / CHARS_PER_TOKEN)
  }
}

/**
 * Estimated tokens for one message, exactly as `dsh-token-meter` prices it.
 *
 * `estimateMessage` has two arms (`lib/types/estimate.js:78-81`): a system-role
 * message prices as the rendered system prompt (text density plus 2 characters
 * of separator per block, then 4 role tokens, and NO per-block overhead), while
 * every other message prices as `estimateContent(content) + 4`.
 *
 * Getting this wrong is not cosmetic: the engine's size check compares against
 * `node.tokens`, so a systematic under- or over-estimate here either starves
 * the ledger or lets it overflow the checkpoint.
 *
 * @param message - message whose content blocks should be priced.
 * @returns estimated tokens.
 */
export function estimateMessageTokens(message) {
  const content = message?.content
  if (message?.role === 'system') {
    if (!Array.isArray(content)) return typeof content === 'string' && content.trim().length > 0
      ? Math.ceil(content.trim().length / CHARS_PER_TOKEN) + ROLE_OVERHEAD
      : 0
    let characters = 0
    for (const block of content) {
      const text = block?.type === 'text' ? String(block.text ?? '').trim() : JSON.stringify(block ?? null)
      if (text.length === 0) continue
      if (characters > 0) characters += 2
      characters += text.length
    }
    return characters === 0 ? 0 : Math.ceil(characters / CHARS_PER_TOKEN) + ROLE_OVERHEAD
  }
  let total = ROLE_OVERHEAD
  if (Array.isArray(content)) {
    for (const block of content) total += estimateBlockTokens(block)
  } else if (typeof content === 'string') {
    total += estimateBlockTokens({ type: 'text', text: content })
  }
  return total
}

/**
 * Clamp a configured positive integer, falling back to the default.
 */
function boundPositive(value, fallback) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value <= 0) return fallback
  return value
}

/**
 * Mount the ledger.
 *
 * Failure policy is fail-open by design: a compaction that loses its ledger is
 * a smaller loss than a compaction that fails outright and blocks the turn, so
 * any internal error falls through to the untouched original result.
 *
 * @param ctx - Cordis context with the `compaction` service mounted.
 * @param config - optional `{ maxFiles, maxChars }` caps.
 */
export function apply(ctx, config = {}) {
  const maxFiles = boundPositive(config.maxFiles, DEFAULT_MAX_FILES)
  const maxChars = boundPositive(config.maxChars, DEFAULT_MAX_CHARS)
  const options = { maxFiles, maxChars }
  const engine = ctx.get('compaction')
  if (engine === undefined) throw new Error(`${name}: compaction service is not available`)
  const ledgerBySession = new WeakMap()

  /** Per-session path sets with reference counts so failed calls can be cleanly rolled back. */
  const ledgerFor = session => {
    let ledger = ledgerBySession.get(session)
    if (ledger === undefined) {
      ledger = {
        read: new Set(),
        modified: new Set(),
        readCount: new Map(),
        modifiedCount: new Map(),
        calls: new Map(),
        userRequirements: [],
        openTodos: [],
        recentCommands: [],
        commandByCallId: new Map(),
      }
      ledgerBySession.set(session, ledger)
    }
    return ledger
  }

  const addPath = (set, counts, path) => {
    const next = (counts.get(path) ?? 0) + 1
    counts.set(path, next)
    set.delete(path)
    set.add(path)
  }

  const removePath = (set, counts, path) => {
    const prev = counts.get(path) ?? 0
    if (prev <= 1) {
      counts.delete(path)
      set.delete(path)
    } else {
      counts.set(path, prev - 1)
    }
  }

  const isFailedResult = (data) => (
    data?.isError === true
    || data?.error !== undefined
    || data?.message?.isError === true
    || data?.meta?.isError === true
  )

  const resultCallId = (data) => (
    data?.callId
    ?? data?.toolCallId
    ?? data?.message?.toolCallId
    ?? data?.message?.source?.callId
  )

  const clipLine = (text, max) => {
    // Strip closing ledger tags to prevent user-pasted logs from breaking XML framing.
    const single = String(text ?? '')
      .replace(/<\/?(?:user-requirements|read-files|modified-files|open-todos|recent-commands)>/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
    return single.length <= max ? single : `${single.slice(0, max - 3)}...`
  }

  const extractHumanPrompt = (data) => {
    const src = data?.source?.kind
    if (typeof src === 'string' && src !== 'user') return ''
    const blocks = data?.content ?? data?.message?.content
    if (!Array.isArray(blocks)) return ''
    const text = blocks
      .filter(b => b?.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
      .trim()
    if (text.length === 0 || text.startsWith('<system-reminder>')) return ''
    return text
  }

  const recordUserRequirement = (ledger, text) => {
    if (ledger.userRequirements.length === 0) {
      const clipped = clipLine(text, MAX_ORIGINAL_REQ_CHARS)
      if (clipped) ledger.userRequirements.push(`Original: ${clipped}`)
      return
    }
    const clipped = clipLine(text, MAX_FOLLOWUP_REQ_CHARS)
    if (!clipped) return
    ledger.userRequirements.push(`Follow-up: ${clipped}`)
    // Always preserve Original at index 0; keep only the newest MAX_USER_FOLLOWUPS follow-ups.
    while (ledger.userRequirements.length > 1 + MAX_USER_FOLLOWUPS) {
      ledger.userRequirements.splice(1, 1)
    }
  }

  const updateTodos = (ledger, todos) => {
    if (!Array.isArray(todos)) return
    const open = []
    for (const item of todos) {
      if (item === null || typeof item !== 'object') continue
      if (typeof item.content !== 'string' || item.content.trim().length === 0) continue
      const status = typeof item.status === 'string' ? item.status : 'pending'
      if (status === 'completed') continue
      const mark = status === 'in_progress' ? '>' : ' '
      open.push(`[${mark}] ${clipLine(item.content, MAX_TODO_LINE_CHARS)}`)
      if (open.length >= MAX_TODOS) break
    }
    ledger.openTodos = open
  }

  /** Fold one durable `user/message`, `tool/call`, `tool/result`, or `todo/write` into the session's state ledger. */
  const observe = (session, event) => {
    if (event?.type === 'user/message') {
      const prompt = extractHumanPrompt(event.data)
      if (prompt.length > 0) recordUserRequirement(ledgerFor(session), prompt)
      return
    }
    if (event?.type === 'todo/write') {
      if (Array.isArray(event.data?.todos)) updateTodos(ledgerFor(session), event.data.todos)
      return
    }
    if (event?.type === 'tool/result') {
      const data = event.data ?? {}
      const callId = resultCallId(data)
      if (typeof callId !== 'string' || callId.length === 0) return
      const ledger = ledgerBySession.get(session)
      if (!ledger) return
      const failed = isFailedResult(data)
      const cmdEntry = ledger.commandByCallId.get(callId)
      if (cmdEntry) {
        cmdEntry.status = failed ? 'error' : 'ok'
      }
      if (!failed) return
      const record = ledger.calls.get(callId)
      if (!record || record.rolledBack) return
      record.rolledBack = true
      for (const path of record.read) removePath(ledger.read, ledger.readCount, path)
      for (const path of record.modified) removePath(ledger.modified, ledger.modifiedCount, path)
      return
    }
    if (event?.type !== 'tool/call') return
    const data = event.data ?? {}
    if (data.name === 'todo_write') {
      const parsed = parseArguments(data.arguments)
      if (Array.isArray(parsed?.todos)) updateTodos(ledgerFor(session), parsed.todos)
      return
    }
    if (data.name === 'bash') {
      const parsed = parseArguments(data.arguments)
      const rawCmd = typeof parsed?.command === 'string' ? parsed.command.trim() : ''
      if (rawCmd.length > 0 && !isReadOnlyBashCommand(rawCmd)) {
        const ledger = ledgerFor(session)
        const firstLine = rawCmd.split(/\r?\n/, 1)[0]
        const entry = { cmd: clipLine(firstLine, MAX_COMMAND_LINE_CHARS), status: 'ran' }
        ledger.recentCommands.push(entry)
        if (ledger.recentCommands.length > MAX_COMMANDS * 2) {
          ledger.recentCommands.splice(0, ledger.recentCommands.length - MAX_COMMANDS * 2)
        }
        const callId = typeof data.callId === 'string' && data.callId.length > 0 ? data.callId : undefined
        if (callId !== undefined) ledger.commandByCallId.set(callId, entry)
      }
      return
    }
    const { read, modified } = pathsOfCall(data.name, data.arguments)
    if (read.length === 0 && modified.length === 0) return
    const cwd = session?.header?.cwd
    const ledger = ledgerFor(session)
    const addedRead = []
    const addedModified = []
    // Delete before add so a re-touch moves the path to the newest position.
    for (const path of read) {
      const display = displayPath(path, cwd)
      if (display.length === 0) continue
      addPath(ledger.read, ledger.readCount, display)
      addedRead.push(display)
    }
    for (const path of modified) {
      const display = displayPath(path, cwd)
      if (display.length === 0) continue
      addPath(ledger.modified, ledger.modifiedCount, display)
      addedModified.push(display)
    }
    const callId = typeof data.callId === 'string' && data.callId.length > 0 ? data.callId : undefined
    if (callId !== undefined && (addedRead.length > 0 || addedModified.length > 0)) {
      ledger.calls.set(callId, { read: addedRead, modified: addedModified, rolledBack: false })
    }
  }

  /**
   * Rebuild a session's ledger from its own durable log. A restored or
   * replayed session emits no `session/event` for history it already has, so
   * without this the first compaction after a restart would carry an empty
   * ledger. `ownEvents()` is the session's own append-only log, which still
   * contains events shadowed by earlier compactions — the ledger therefore
   * accumulates across compactions without reading previous checkpoints.
   */
  const scan = (session, skipSeq) => {
    const ledger = ledgerFor(session)
    if (typeof session?.ownEvents !== 'function') return ledger
    for (const event of session.ownEvents()) {
      if (event?.seq === skipSeq) continue
      observe(session, event)
    }
    return ledger
  }

  installCompactionHook(ctx, engine, 'summarize', {
    ownerKey: name,
    priority: 50,
    wrap: original => async function summarizeWithLedger(input, agent, signal) {
      const result = await original.call(this, input, agent, signal)
      try {
        const session = agent?.session
        if (session === undefined || session === null) return result
        if (!Array.isArray(result?.summary)) return result
        // A restored session may reach its first compaction before this plugin
        // has seen a single `session/event`, so the sets would still be empty.
        // Build them from the durable log on demand rather than trusting that the
        // live listener ran first.
        if (!ledgerBySession.has(session)) scan(session)
        // Spend only what this compaction can afford: the engine rejects a
        // checkpoint that is not smaller than the region it replaces, and 9.3% of
        // the measured compactions leave under 300 tokens of headroom.
        const text = ledgerText(ledgerFor(session), {
          maxFiles,
          maxChars: ledgerAllowance(regionTokens(input), summaryTokens(result.summary), options),
          sessionId: typeof session.id === 'string' ? session.id : session.header?.id,
        })
        if (text.length === 0) return result
        // `summary` is what the checkpoint commits; `rawOutput` stays the model's
        // own output so the recorded call remains faithful.
        return { ...result, summary: [...result.summary, { type: 'text', text }] }
      } catch {
        // Fail open: a lost ledger must never fail a compaction.
        return result
      }
    },
  })

  ctx.on('session/event', (session, event) => {
    if (session === undefined || event === undefined) return
    if (typeof session.isOwnSeq === 'function' && !session.isOwnSeq(event.seq)) return
    if (!ledgerBySession.has(session) && typeof session.ownEvents === 'function') scan(session, event.seq)
    observe(session, event)
  })

  ctx.on('session/disposed', session => {
    if (session !== undefined && session !== null) ledgerBySession.delete(session)
  })
}
