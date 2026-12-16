/**
 * 20261017-audit-p1 — normalize model-generated tool arguments at the pipeline
 * boundary, before each tool's own JSON-schema validation.
 *
 * `tools/execute` is the documented around-dispatch hook: it runs after
 * `tools/pre-execute` (allow/deny/ask) and before `tool.execute(args)`, where
 * `defineTool` validates required fields. Replacing `exec.arguments` here is
 * therefore the correct place for defaults/cleanup that should be invisible to
 * the tool body and to the model's next retry.
 *
 * What it fixes (October counts from 471 lean sessions):
 *  - bash: 47 `missing required property "description"` calls. `description`
 *    is UI metadata; derive a one-line default from the command.
 *  - bash: 32 `invalid justification` + 16 `not strictly wider` + 6 invalid
 *    `sandbox_permissions`. Escalation is optional: never send it without a
 *    non-empty justification, and drop invalid/orphan permission fields so the
 *    command runs under the current sandbox instead of failing the call.
 *  - subagent: 26 `provider must be non-empty` + 3 `reasoning_effort` empty.
 *    Empty route fields are semantically "omitted" (inherit parent); delete
 *    them before the tool rejects the call.
 *  - read/edit/write/read_image/glob/grep/bash workdir: expand a leading `~`,
 *    which the filesystem tools do not do themselves.
 *
 * It deliberately does NOT rewrite paths that merely contain `~` after a
 * prefix (`project/~/...`): that is a malformed path, not a home reference.
 */
import { createHash, randomUUID } from 'node:crypto'
import { stripTypeScriptTypes } from 'node:module'
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { registryState } from './tool-registry-compat.mjs'
import { isReadOnlyBashCommand } from './bash-readonly-check.mjs?release=20261216-netpar'
import { planNativeBashInspection } from './bash-native-inspection.mjs?release=20261216-redteam5'
import { createProgramBashFeedback } from './program-bash-feedback.mjs?release=20261216-routing'
import { isCheck } from './session-evidence.mjs?release=20261216-opt13'
import { commandStatus, recordNativeReadOutcome } from './bash-command-outcome.mjs?release=20261216-redteam5'
import { bashRuleGuardReason, latestHumanText } from './bash-rule-guard.mjs?release=20261215-redteam4'
import { compactBrowserSnapshotText, isBrowserSnapshotTool } from './browser-compact.mjs?release=20261214-fix4'
import { findClosestSnippetFromFile, quickSyntaxCheck } from './edit-recovery.mjs?release=20261214-redteam3'
export { bashRuleGuardReason, compactBrowserSnapshotText, findClosestSnippetFromFile, quickSyntaxCheck }

export const name = 'lean-tool-call-normalizer'
export const inject = []

const SANDBOX_PERMISSIONS = new Set(['workspace-write', 'danger-full-access'])
const ESCALATION_TOOLS = new Set(['bash', 'write', 'edit', 'multi_edit', 'str_replace_editor', 'apply_patch'])
const SANDBOX_MODE_RANK = { 'read-only': 0, 'workspace-write': 1, 'danger-full-access': 2 }
const PATH_FIELDS = {
  bash: ['workdir'],
  read: ['file_path'],
  write: ['file_path'],
  edit: ['file_path'],
  multi_edit: ['file_path'],
  str_replace_editor: ['path'],
  read_image: ['file_path'],
  glob: ['path'],
  grep: ['path'],
}

const nonEmpty = value => typeof value === 'string' && value.trim().length > 0

const defaultDescription = command => {
  const line = String(command ?? '').trim().split('\n')[0].trim()
  return line === '' ? 'Run a shell command' : `Run ${line.slice(0, 80)}`
}

const expandHome = value => {
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return value
}

const strictlyWider = (requested, effective) => {
  const requestedRank = SANDBOX_MODE_RANK[requested]
  const effectiveRank = SANDBOX_MODE_RANK[effective]
  // Unknown modes are left to the sandbox service; never guess a downgrade.
  return requestedRank === undefined || effectiveRank === undefined || requestedRank > effectiveRank
}

/** 校验 read 行区间别名参数，防止宿主忽略未知键后静默返回 1..2000 行。 */
export function readLineAliasError(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return undefined
  const hasStart = Object.hasOwn(args, 'start_line') || Object.hasOwn(args, 'startLine')
  const hasEnd = Object.hasOwn(args, 'end_line') || Object.hasOwn(args, 'endLine')
  if (!hasStart && !hasEnd) return undefined
  if (Object.hasOwn(args, 'start_line') && Object.hasOwn(args, 'startLine')) {
    return 'read: pass only one of "start_line" or "offset" (positive integer >= 1).'
  }
  if (Object.hasOwn(args, 'end_line') && Object.hasOwn(args, 'endLine')) {
    return 'read: pass only one of "end_line" or "limit" (positive integer >= start).'
  }
  if (hasStart && args.offset !== undefined) {
    return 'read: do not pass both "offset" and "start_line". Use offset + limit (or start_line + end_line).'
  }
  if (hasEnd && args.limit !== undefined) {
    return 'read: do not pass both "limit" and "end_line". Use offset + limit (or start_line + end_line).'
  }
  const rawStart = args.start_line ?? args.startLine
  const rawEnd = args.end_line ?? args.endLine
  const start = args.offset !== undefined ? args.offset : (hasStart ? rawStart : 1)
  if (!Number.isSafeInteger(start) || start < 1) {
    return 'read: start_line/offset must be a positive integer >= 1.'
  }
  if (hasEnd && (!Number.isSafeInteger(rawEnd) || rawEnd < start)) {
    return `read: end_line (${String(rawEnd)}) must be an integer >= start (${String(start)}). Use offset=start, limit=end-start+1.`
  }
  return undefined
}

/** Pure argument normalizer, exported for regression tests. */
export function normalizeToolArguments(name, args, effectiveMode, options = {}) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args
  let next = args
  const mutate = () => {
    if (next === args) next = { ...args }
    return next
  }
  if (name === 'read') {
    // 兼容 start_line/end_line（及驼峰别名）闭区间参数，自动折算为宿主 read 的 offset/limit；冲突或非法区间留给 pre-execute 显式拒绝。
    const hasStart = Object.hasOwn(next, 'start_line') || Object.hasOwn(next, 'startLine')
    const hasEnd = Object.hasOwn(next, 'end_line') || Object.hasOwn(next, 'endLine')
    if ((hasStart || hasEnd) && readLineAliasError(next) === undefined) {
      const rawStart = next.start_line ?? next.startLine
      const rawEnd = next.end_line ?? next.endLine
      const start = next.offset !== undefined ? next.offset : (hasStart ? rawStart : 1)
      const normalized = mutate()
      if (normalized.offset === undefined) normalized.offset = start
      if (hasEnd && normalized.limit === undefined) normalized.limit = rawEnd - start + 1
      delete normalized.start_line
      delete normalized.startLine
      delete normalized.end_line
      delete normalized.endLine
    }
  }
  if (name === 'bash') {
    const normalized = mutate()
    if (!nonEmpty(normalized.description)) normalized.description = defaultDescription(normalized.command)
  }
  // 空理由单独出现时没有提权请求。显式请求仍交由宿主校验，除非当前模式已足够。
  if (name === 'run_code' && typeof args.justification === 'string' && !nonEmpty(args.justification)) {
    if (args.sandbox_permissions === undefined) delete mutate().justification
    else if (SANDBOX_PERMISSIONS.has(args.sandbox_permissions) && Object.hasOwn(SANDBOX_MODE_RANK, effectiveMode)
      && !strictlyWider(args.sandbox_permissions, effectiveMode)) {
      const normalized = mutate()
      delete normalized.sandbox_permissions
      delete normalized.justification
    }
  }
  if (ESCALATION_TOOLS.has(name)) {
    const normalized = mutate()
    if (!SANDBOX_PERMISSIONS.has(normalized.sandbox_permissions) || !nonEmpty(normalized.justification) || (effectiveMode !== undefined && !strictlyWider(normalized.sandbox_permissions, effectiveMode))) {
      // Escalation without a reason must not reach the approval path. Dropping
      // it is safe: the operation runs under the current sandbox and can be
      // retried with an explicit justification if the sandbox actually denies it.
      delete normalized.sandbox_permissions
      delete normalized.justification
    }
  }
  if (name === 'subagent' || name === 'subagent_fork' || name === 'list_subagent_models') {
    for (const field of ['provider', 'model', 'reasoning_effort']) {
      if (typeof next[field] === 'string' && !nonEmpty(next[field])) {
        const normalized = mutate()
        delete normalized[field]
      }
    }
    // 宿主校验要求 reasoning_effort 必须与 provider+model 成对出现；若两者均未指定（模型意图继承父模型/走路由默认），
    // 前置剥离裸 reasoning_effort，交由 subagent-model-router 按默认策略接管，避免整批并发子代理被 INVALID_ARGS 打回。
    if ((name === 'subagent' || name === 'subagent_fork')
      && !nonEmpty(next.provider) && !nonEmpty(next.model) && nonEmpty(next.reasoning_effort)) {
      delete mutate().reasoning_effort
    }
  }
  if (name === 'job_output') {
    if (typeof next.timeout_ms === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(next.timeout_ms)) {
      const parsed = Number(next.timeout_ms.trim())
      if (Number.isFinite(parsed)) {
        const normalized = mutate()
        normalized.timeout_ms = parsed
      }
    }
    if (next.wait === true && typeof next.timeout_ms === 'number' && Number.isFinite(next.timeout_ms) && next.timeout_ms > 15_000) {
      // Cap blocking job_output waits at 15s so the model never stalls the foreground
      // for minutes while DSH's native `tool-jobs` wakeup delivery handles long jobs.
      const normalized = mutate()
      normalized.timeout_ms = 15_000
    }
  }
  // 指定 owner 已经排除无负责人任务；仅去掉语义等价的 false，不改写 true 或无效 owner。
  if (name === 'team_task_list' && nonEmpty(next.owner) && next.unowned === false) {
    delete mutate().unowned
  }
  if (options?.expandHomePaths !== false) {
    for (const field of PATH_FIELDS[name] ?? []) {
      if (typeof next[field] === 'string') {
        const expanded = expandHome(next[field])
        if (expanded !== next[field]) {
          const normalized = mutate()
          normalized[field] = expanded
        }
      }
    }
  }
  return next
}

// 20261103-lean-opt：alpha.3 起 fs-observation-policy 默认 disabled
// （dsh-base/cordis.patch.yml:292-294），lean 也显式 guardWorkspaceWrites:false，
// 因此宿主不再产生前两条错误（历史数据：21 天 lean 会话里 "file has not been
// read" 192 次、"file changed since it was read" 56 次，均为本开关关闭前）。
// 两条映射按设计保留：若之后用 opt-in 行恢复观察策略（A2 的 (b) 方案），
// 它们立即重新生效；删除省不下任何每请求成本（错误提示只在失败时进上下文）。
const PATCH_MISMATCH_HINT = 'Hint: re-read the exact region with `read` and use the current text verbatim. Do not resend the same patch. For a single update with one hunk, switch to `edit` if the old text has a unique match. Otherwise rebuild the failing hunks with unique context; check which operations already applied before retrying a partial patch.'
const FILE_EDIT_HINTS = [
  [/file has not been read/i, 'Hint: call the `read` tool on this file first; output from bash `sed`/`grep`/`cat` does not satisfy the read-before-edit check.'],
  [/file changed since it was read/i, 'Hint: call `read` again before editing; the file changed on disk after your last read.'],
  [/old_string was not found/i, 'Hint: re-read the exact region with `read` and copy the literal text; whitespace and line endings must match.'],
  [/old_string and new_string must differ/i, 'Hint: use a different `new_string`; to delete the matched text, pass an empty string.'],
  [/hunk at patch line \d+ \([^)]+\) does not match/i, PATCH_MISMATCH_HINT],
  [/Invalid patch at line \d+/i, "Hint: check apply_patch format — wrap the whole patch with `*** Begin Patch` and `*** End Patch`, start each file block with `*** Update File: <path>` (or Add/Delete File) and `@@`, and prefix every hunk line with `' '` (context), `'+'` (added), or `'-'` (removed)."],
]

// 0.2.3-alpha.1 的 ToolFailure 带稳定 info.code；优先按码路由，文本正则只作
// 旧宿主/旧错误包装的 fallback（fs-local README 明确要求调用方不要解析文本）。
const FILE_EDIT_CODE_HINTS = new Map([
  ['FS_NOT_OBSERVED', FILE_EDIT_HINTS[0][1]],
  ['FS_STALE_VERSION', FILE_EDIT_HINTS[1][1]],
  ['FS_EDIT_NOT_FOUND', FILE_EDIT_HINTS[2][1]],
  ['FS_PATCH_MISMATCH', PATCH_MISMATCH_HINT],
  ['FS_AMBIGUOUS_EDIT', 'Hint: include unique surrounding lines in both strings. Use replace_all only when every occurrence should change.'],
])

const resultText = (result) => {
  const parts = Array.isArray(result?.content)
    ? result.content.filter(block => block?.type === 'text').map(block => block.text)
    : []
  if (typeof result?.error?.message === 'string') parts.push(result.error.message)
  return parts.join('\n')
}

const editHintFor = (result) => {
  if (result?.isError !== true && result?.error === undefined) return undefined
  const code = result?.error?.info?.code ?? result?.error?.code
  let baseHint
  if (typeof code === 'string') {
    baseHint = FILE_EDIT_CODE_HINTS.get(code)
  }
  const text = resultText(result)
  if (baseHint === undefined) {
    baseHint = FILE_EDIT_HINTS.find(([pattern]) => pattern.test(text))?.[1]
  }
  // Never read disk directly via `node:fs` here: doing so would bypass `read`
  // pre-execute policies, guards, approval, and virtual/remote filesystems.
  // Pipeline-governed post-failure excerpts are supplied by `edit-failure-context.mjs`.
  return baseHint
}

// LEAN has no `dev_tool_search` in its catalog: the only on-demand entry is
// `tool_gateway`. A hint that names an unmounted tool sends the model to a dead
// end, so both alternatives below use the gateway's actual search/call flow.
const BASH_TTY_HINT = 'Hint: this command needs an interactive TTY/stdin. Plain bash cannot answer prompts; use tool_gateway action="search" query="terminal", then action="call" with the terminal_* tool instead of retrying bash.'
const BASH_TIMEOUT_HINT = 'Hint: for long-running work use bash run_in_background: true, then continue independent steps (or if fully blocked, write a brief visible status message telling the user which background job is running and that you will continue automatically on completion, then end the turn with no tool calls — never end with empty text). Only collect with job_output via tool_gateway (avoid long wait: true; cap timeout_ms <= 15000) if a completion notice says output was too large to inline; use tool_gateway for job_list/job_kill or terminal_* if interactive.'
const BASH_BG_STARTED_HINT = 'Hint: Check your current todos before pausing. Is there useful work that does not need this job\'s output or artifacts and does not conflict with its input or output files? If yes, do it now; leave blocked tasks open. If none, report the job id and end this turn. Do not poll job_output. DSH delivers completion; verify the result before marking the job complete.'
const TEAM_WAIT_TIMEOUT_HINT = 'Hint: No new message arrived. Do not repeat wait_agent to poll. Check the shared task board only if it affects your next decision. Advance useful independent work now. If only a pending teammate result can unblock you, send a short status and end this turn so the result can resume the session.'
const JOB_EMPTY_POLL_BLOCK_REASON = 'lean guard: repeated empty job_output polling blocked — this background job is still running with no new output. Stop polling job_output. Continue independent work, or if fully blocked write a brief visible status sentence to the user and end this turn with NO tool calls (NEVER stop with empty text); DSH will automatically push the result and wake you as soon as the job finishes.'
const JOB_NOT_FOUND_HINT = 'Hint: background jobs live in host memory only; this job_id is gone (likely from before a host restart or already cleaned up). Do not retry this id — call tool_gateway action="call" name="job_list" to see live jobs, or re-run the command.'

const contentText = (blocks) => (Array.isArray(blocks)
  ? blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n')
  : '')

const jobErrorHintFor = (result) => {
  if (result?.isError !== true && result?.error === undefined) return undefined
  const code = result?.error?.info?.code ?? result?.error?.code
  const text = resultText(result)
  if (code === 'JOB_NOT_FOUND' || /\bunknown job\b/i.test(text)) return JOB_NOT_FOUND_HINT
  return undefined
}

const bashHintFor = (result) => {
  if (result?.isError !== true && result?.error === undefined) return undefined
  const text = resultText(result)
  if (/not a tty|stdin is not a tty|no tty|requires? (?:an? )?(?:interactive )?tty|interactive terminal/i.test(text)) return BASH_TTY_HINT
  // Do not turn a schema/argument error (`invalid timeoutMs`) into a
  // long-running-work hint. Only match actual execution-timeout markers.
  if (/\btimed out\b|deadline exceeded|timeout exceeded|Command timed out or OOM|PERSISTENT_BASH_TIMEOUT/i.test(text)
    && !/invalid timeoutMs|timeoutMs must|expected a positive number/i.test(text)) return BASH_TIMEOUT_HINT
  return undefined
}

const WEB_FETCH_TIMEOUT_HINT = 'Hint: web_fetch timed out; try tool_gateway action="call" name="deepseek_fetch" (or search via tavily_search / exa_search) instead of repeating the same timed-out URL.'
const WEB_FETCH_REDIRECT_HINT = 'Hint: web_fetch does not auto-follow cross-origin redirects; check the redirect target shown in the error (only the target origin may be shown) and retry web_fetch with the full target URL if known, or use tool_gateway action="call" name="deepseek_fetch".'
const WEB_FETCH_TIMEOUT_CODES = new Set(['WEB_FETCH_TIMEOUT', 'WEB_FETCH_CONNECTION_TIMEOUT', 'TOOL_TIMEOUT'])

const webFetchHintFor = (result) => {
  if (result?.isError !== true && result?.error === undefined) return undefined
  const code = result?.error?.info?.code ?? result?.error?.code
  const text = resultText(result)
  if (code === 'WEB_REDIRECT_BLOCKED') return /cross-origin redirect/i.test(text) ? WEB_FETCH_REDIRECT_HINT : undefined
  if (WEB_FETCH_TIMEOUT_CODES.has(code)) return WEB_FETCH_TIMEOUT_HINT
  if (typeof code === 'string') return undefined
  if (/cross-origin redirect/i.test(text)) return WEB_FETCH_REDIRECT_HINT
  if (/UND_ERR_CONNECT_TIMEOUT|connection timed out|tool call timed out|\btimed out\b/i.test(text)) return WEB_FETCH_TIMEOUT_HINT
  return undefined
}

const SUBAGENT_ROUTE_HINT = 'Hint: omit provider, model, and reasoning_effort together to use the configured subagent model route (or inherit the parent route if none is configured); or call tool_gateway action="call" name="list_subagent_models" first to pick a valid provider + model pair.'
const SUBAGENT_FORK_DISABLED_HINT = 'Hint: child model selection is disabled for this delegation tool; omit provider, model, and reasoning_effort to use the tool default or inherit the parent route (or use subagent for cross-model routing).'
const SUBAGENT_ROUTE_DISALLOWED_HINT = 'Hint: in LEAN, `list_subagent_models` is behind tool_gateway — call tool_gateway action="call" name="list_subagent_models" to see allowed provider/model routes, or omit provider, model, and reasoning_effort to use the configured subagent model route.'

const subagentHintFor = (toolName, result) => {
  if (result?.isError !== true && result?.error === undefined) return undefined
  const code = result?.error?.info?.code ?? result?.error?.code
  const text = resultText(result)
  if (code === 'MODEL_SELECTION_DISABLED' || /child model selection is disabled/i.test(text)) {
    return SUBAGENT_FORK_DISABLED_HINT
  }
  // Check pair-coupling BEFORE route-not-allowed: real `dsh-tool-subagent` appends
  // `Call \`list_subagent_models\`, if available...` to pair-coupling errors too.
  if (/reasoning_effort`?\s+requires both\s+`?provider`?\s+and\s+`?model|provider`?\s+and\s+`?model`?\s+must be supplied together/i.test(text)) {
    return SUBAGENT_ROUTE_HINT
  }
  if (code === 'MODEL_ROUTE_NOT_ALLOWED' || /(?:child LLM|model) route .* is not allowed|not allowed by the current subagent model selection/i.test(text)) {
    return SUBAGENT_ROUTE_DISALLOWED_HINT
  }
  return undefined
}

// Measured over 7 days of lean sessions (2026-11-19..26): `read` was the
// second-largest failure group at 17/84, almost all FS_NOT_FOUND on paths the
// model had guessed. The bare "not found" invites another guess; naming the
// search tools turns it into one locate-then-read step.
const READ_MISSING_HINT = 'Hint: use `glob` to locate the file before reading again instead of guessing another filename.'

const readHintFor = (result) => {
  if (result?.isError !== true && result?.error === undefined) return undefined
  const code = result?.error?.info?.code ?? result?.error?.code
  if (typeof code === 'string' && code !== 'FS_NOT_FOUND') return undefined
  const text = resultText(result)
  if (!/cannot read .*(?:not found|ENOENT)|\bENOENT\b|no such file/i.test(text)) return undefined
  return READ_MISSING_HINT
}

// 只在宿主报告程序异常后解析原始输入。只返回数字位置，不运行代码或复制源码及堆栈。
const programLocation = (code, message) => {
  if (typeof code !== 'string' || code.length > 65536 || !/^code run failed \(exception\): (?:SyntaxError: |Expected |Unexpected |Expression expected|Unterminated |Invalid (?:token|character))/i.test(message)) return undefined
  try {
    stripTypeScriptTypes(code, { mode: 'strip' })
  } catch (error) {
    if (error?.code !== 'ERR_INVALID_TYPESCRIPT_SYNTAX') return undefined
    const line = /^:(\d+)\r?\n/.exec(error.stack)?.[1]
    if (line) return `Hint: TypeScript parse error near line ${line} of this run_code input. Check preceding quotes and delimiters. Send a complete, short program.`
  }
  return undefined
}

const inputHintFor = (exec, result) => {
  if (result?.isError !== true) return undefined
  const message = result.error?.message ?? contentText(result.content).replace(/^Error: /, '')
  if (exec.name === 'run_code') return programLocation(exec.arguments?.code, message)
  if (exec.name === 'read' && /^(?:invalid arguments: )?(?:offset|limit) must be (?:a positive integer|less than or equal to)/.test(message)) {
    const { offset = 1, limit } = exec.arguments ?? {}
    const range = Number.isSafeInteger(offset) && Number.isSafeInteger(limit) ? ` Received offset=${offset}, limit=${limit}.` : ''
    return `Hint:${range} Check all ranges before dispatch. Use integers 1 <= start <= end, offset=start, limit=end-start+1. Split long ranges into pages. Check prior writes before retrying.`
  }
  if (exec.name === 'grep' && /^(?:invalid arguments: )?grep pattern rejected by ripgrep:/.test(message)) {
    const backspace = typeof exec.arguments?.pattern === 'string' && exec.arguments.pattern.includes('\b')
    return `Hint: ${backspace ? 'Pattern contains a backspace (U+0008). ' : ''}Check regex groups and escaping. In run_code use String.raw\`\\bword\\b\` to preserve backslashes.`
  }
  if (exec.name === 'multi_edit' && typeof exec.arguments?.edits === 'string' && /edits.*must be a non-empty array/.test(message)) {
    return 'Hint: pass edits as a JSON array of objects, not a string. Do not stringify the array.'
  }
  return undefined
}

const BASH_TRUNCATED_MARKER = '[lean output truncated:'
const DEFAULT_SPILL_DIR = join(homedir(), '.dsh', 'tmp', 'tool-outputs')
const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000
const SPILL_MAX_FILES = 200
const SPILL_PRUNE_INTERVAL_MS = 5 * 60 * 1000
let lastSpillPruneAt = 0

/** 检测明显的高敏凭据模式，避免超长输出含密钥时明文落盘。 */
const SENSITIVE_OUTPUT_PATTERN = /(?:Authorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]{12,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/

const pruneSpillDir = (dir) => {
  const now = Date.now()
  if (now - lastSpillPruneAt < SPILL_PRUNE_INTERVAL_MS) return
  lastSpillPruneAt = now
  try {
    const entries = readdirSync(dir)
      .filter(f => f.startsWith('dsh-') && f.endsWith('.log'))
      .map(f => {
        const full = join(dir, f)
        try { return { full, mtimeMs: statSync(full).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (let i = 0; i < entries.length; i += 1) {
      if (i >= SPILL_MAX_FILES || now - entries[i].mtimeMs > SPILL_MAX_AGE_MS) {
        try { unlinkSync(entries[i].full) } catch { /* best-effort cleanup */ }
      }
    }
  } catch { /* best-effort cleanup */ }
}

/** 按 UTF-8 安全字节边界截取前缀，避免截断多字节字符。 */
const utf8Prefix = (buf, maxBytes) => {
  if (maxBytes <= 0) return ''
  let end = Math.min(buf.length, maxBytes)
  // 若切点落在多字节字符中间，回退到该字符起始字节之前。
  if (end < buf.length && (buf[end] & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) end -= 1
    if (end > 0) end -= 1
  }
  return buf.subarray(0, end).toString('utf8')
}

/** 按 UTF-8 安全字节边界截取后缀，避免截断多字节字符。 */
const utf8Suffix = (buf, maxBytes) => {
  if (maxBytes <= 0) return ''
  let start = Math.max(0, buf.length - maxBytes)
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1
  return buf.subarray(start).toString('utf8')
}

/**
 * 入口端有界截断超长工具输出（bash / web_fetch / MCP / tool_gateway 单调用）：
 * 保留头 35% + 尾 65%（报错、测试汇总与关键结论多在末尾），非敏完整原文落盘私有目录并自动过期回收，
 * 在进入会话历史前完成裁剪，零 KV 前缀缓存破坏，严格守住 maxBytes 上限。
 */
export function truncateToolOutput(text, maxBytes, options = {}) {
  if (typeof text !== 'string' || !Number.isSafeInteger(maxBytes) || maxBytes < 512) return { text, truncated: false }
  // 旧日志可能自带截断标记。按实际字节数保证幂等，不靠内容猜测。
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return { text, truncated: false }
  const prefix = typeof options.filePrefix === 'string' && /^[a-z0-9_-]+$/i.test(options.filePrefix)
    ? options.filePrefix
    : 'dsh-tool-out'
  const sensitive = options.skipSensitiveCheck !== true && SENSITIVE_OUTPUT_PATTERN.test(text)
  let savedPath = null
  if (options.saveToFile !== false && !sensitive) {
    try {
      const dir = typeof options.tempDir === 'string' && options.tempDir.length > 0 ? options.tempDir : DEFAULT_SPILL_DIR
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      pruneSpillDir(dir)
      const filePath = join(dir, `${prefix}-${randomUUID()}.log`)
      writeFileSync(filePath, buf, { mode: 0o600 })
      savedPath = filePath
    } catch {
      savedPath = null
    }
  }
  let notice = savedPath
    ? `\n... ${BASH_TRUNCATED_MARKER} ${buf.length}B > ${maxBytes}B; full output saved to ${savedPath} — inspect with native grep or read offset] ...\n`
    : sensitive
      ? `\n... ${BASH_TRUNCATED_MARKER} ${buf.length}B > ${maxBytes}B; spill skipped (sensitive token pattern)] ...\n`
      : `\n... ${BASH_TRUNCATED_MARKER} ${buf.length}B > ${maxBytes}B] ...\n`
  if (Buffer.byteLength(notice, 'utf8') > maxBytes - 64) {
    notice = `\n... ${BASH_TRUNCATED_MARKER} ${buf.length}B] ...\n`
  }
  const hint = options.programHint
    ? (savedPath && notice.includes(savedPath) ? '[lean run_code cap] Return a summary. Read saved slices if needed.'
      : '[lean run_code cap] No log available. Inspect a smaller summary.')
    : ''
  const budget = Math.max(0, maxBytes - Buffer.byteLength(notice + hint, 'utf8'))
  const headBytes = Math.floor(budget * 0.35)
  const head = utf8Prefix(buf, headBytes)
  const tail = utf8Suffix(buf, budget - headBytes)
  return { text: head + notice + tail, truncated: true, savedPath, sensitive, originalBytes: buf.length,
    ...(options.programBlocks ? { head, tail, notice, hint } : {}) }
}

export function truncateBashOutput(text, maxBytes, options = {}) {
  const base = truncateToolOutput(text, maxBytes, { filePrefix: 'dsh-bash-out', ...options })
  // 只在原日志已安全落盘时折叠；不新增磁盘保留，不重写已经缓存的会话消息。
  if (!base.savedPath || base.originalBytes > 1024 * 1024 || !isCheck(options.command) || commandStatus(false, options.outcome) !== 'ok') return base
  const kept = []; let omitted = 0
  for (const line of text.split('\n')) {
    if (/^\s*(?:✔ |✓ |ok \d+ - )/u.test(line) && !/\s#\s*(?:skip|todo)\b|\b(?:warn(?:ing)?|error|failed):/iu.test(line)) omitted++
    else kept.push(line)
  }
  if (omitted < 16) return base
  const concise = `${BASH_TRUNCATED_MARKER} ${omitted} passing test rows folded; captured output saved to ${base.savedPath}]\n${kept.join('\n')}`
  return Buffer.byteLength(concise) <= Math.min(3072, maxBytes / 2) ? { ...base, text: concise } : base
}

const truncateContentBlocks = (blocks, maxBytes, filePrefix = 'dsh-tool-out', bash, extraOptions = {}) => {
  if (!Array.isArray(blocks) || !Number.isSafeInteger(maxBytes) || maxBytes < 512) return { blocks, truncated: false }
  const textBlocks = blocks.filter(block => block?.type === 'text' && typeof block.text === 'string')
  if (textBlocks.length === 0) return { blocks, truncated: false }
  const combined = textBlocks.map(block => block.text).join('\n')
  const programBlocks = filePrefix === 'dsh-runcode-out'
  const projected = bash
    ? truncateBashOutput(combined, maxBytes, { ...bash, ...extraOptions })
    : truncateToolOutput(combined, maxBytes, { filePrefix, programBlocks, ...extraOptions })
  const { text, truncated } = projected
  if (!truncated) return { blocks, truncated: false }
  if (programBlocks) {
    // 按原来各文本块在拼接字符串中的区间投影，图片和标题保持原顺序。
    const end = projected.head.length, start = combined.length - projected.tail.length
    let offset = 0, omitted = false
    const out = []
    for (const block of blocks) {
      if (block?.type !== 'text' || typeof block.text !== 'string') { out.push(block); continue }
      const until = offset + block.text.length
      let part = block.text.slice(0, Math.max(0, end - offset))
      if (!omitted && until >= end) { part += projected.notice; omitted = true }
      if (until > start) part += block.text.slice(Math.max(0, start - offset))
      if (part) out.push({ ...block, text: part })
      offset = until + 1
    }
    if (projected.hint) out.push({ type: 'text', text: projected.hint })
    return { blocks: out, truncated: true }
  }
  const nonText = blocks.filter(block => !(block?.type === 'text' && typeof block.text === 'string'))
  return { blocks: [{ type: 'text', text }, ...nonText], truncated: true }
}

const withHint = (result, hint) => {
  if (hint === undefined || result === null || typeof result !== 'object' || resultText(result).includes(hint)) return result
  return { ...result, content: [...(Array.isArray(result.content) ? result.content : []), { type: 'text', text: hint }] }
}

const DEFAULT_MAX_INVALID_ARGS_RETRIES = 2
const MAX_INVALID_ARGS_SUMMARY_CHARS = 240

/**
 * Format a compact, leak-safe recovery notice for `INVALID_TOOL_ARGUMENTS` failures.
 * Strips the raw `Received arguments:` payload so huge or secret-bearing broken JSON
 * is never re-injected into context.
 */
export function formatInvalidToolArgsNotice(failure, attempt, maxAttempts) {
  const rawMsg = typeof failure?.message === 'string' ? failure.message : 'malformed tool-call JSON'
  const firstLine = rawMsg.split(/\r?\n/, 1)[0].trim() || 'malformed tool-call JSON'
  const summary = firstLine.length <= MAX_INVALID_ARGS_SUMMARY_CHARS
    ? firstLine
    : `${firstLine.slice(0, MAX_INVALID_ARGS_SUMMARY_CHARS - 3)}...`
  return [
    `[lean recovery ${attempt}/${maxAttempts}] Your previous tool call was rejected before execution (INVALID_TOOL_ARGUMENTS): ${summary}`,
    'Retry with valid JSON: escape any straight double quotes inside strings (use \\" or Chinese 「」), and split large multi-call batches into smaller calls if needed.',
  ].join('\n')
}

// 顶层纯文本查看复用当步声明。内层 read 的审批、权限、截断和错误都由宿主管线处理。
// 只向调用者提供带来源标记的原生视图，程序内依赖原始 stdout 的调用不进入这里。
async function nativeReadResult(exec, planned) {
  const { input, cwd } = planned
  const tools = exec.agent.ctx.tools
  const { ToolExecutionPipeline } = registryState(tools).pipeline
  const pipeline = new ToolExecutionPipeline(tools.ctx, {
    get(name, agent, step) {
      if (name !== 'read' || agent !== exec.agent || step !== exec.toolStep) return undefined
      const definition = tools.get('read', agent)
      return definition?.host === 'bound' && step.declares(definition) ? definition : undefined
    },
  })
  const prepared = await pipeline.prepare({
    name: 'read', arguments: input, agent: exec.agent, toolStep: exec.toolStep, signal: exec.signal,
    callId: `lean-native-${randomUUID()}`, rootCallId: exec.rootCallId, parent: { token: exec.token, host: exec.host },
  })
  const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
  const result = await pipeline.complete(prepared.exec, outcome)
  if (result.isError) return result
  const reportedPath = typeof result?.value?.path === 'string' && result.value.path.trim().length > 0
    ? result.value.path
    : (typeof result?.meta?.path === 'string' && result.meta.path.trim().length > 0 ? result.meta.path : input.file_path)
  planned.reportedPath = reportedPath
  const text = '[LEAN native read]\n' + contentText(result.content)
  const bashValue = {
    kind: 'foreground', cwd, exitCode: 0, timedOut: false, aborted: false, signal: null, timeoutMs: 0,
    stdout: { text, truncated: false }, stderr: { text: '', truncated: false },
  }
  recordNativeReadOutcome(exec.arguments, { path: reportedPath })
  return {
    isError: false, content: [{ type: 'text', text }],
    value: bashValue,
    ...(result.additionalContexts ? { additionalContexts: result.additionalContexts } : {}),
  }
}

export function apply(ctx, config = {}) {
  const effectiveModeOf = (exec) => {
    if (exec?.agent?.session === undefined) return undefined
    try {
      const policy = exec.agent.ctx?.get?.('sandboxPolicy') ?? ctx.get?.('sandboxPolicy')
      return policy?.resolve({ session: exec.agent.session }).mode
    } catch {
      return undefined
    }
  }
  const normalizeExec = (exec) => {
    if (exec !== null && typeof exec === 'object' && exec.arguments !== null && typeof exec.arguments === 'object') {
      // Never expand `~` with local `os.homedir()` when targeting a remote execution host.
      const normalized = normalizeToolArguments(exec.name, exec.arguments, effectiveModeOf(exec), {
        expandHomePaths: exec.host === undefined,
      })
      if (normalized !== exec.arguments) exec.arguments = normalized
    }
  }
  const guardEnabled = config?.guardPipefailHead === true || config?.guardUnrequestedGitWrite === true
  const postWriteSyntaxCheck = config?.postWriteSyntaxCheck === true
  const dedupeRecentReads = config?.dedupeRecentReads === true
  const maxInvalidArgsRetries = Number.isSafeInteger(config?.maxInvalidArgsRetries) && config.maxInvalidArgsRetries >= 0
    ? Math.min(config.maxInvalidArgsRetries, 4)
    : DEFAULT_MAX_INVALID_ARGS_RETRIES
  const dedupeWindow = Number.isSafeInteger(config?.dedupeReadWindow) && config.dedupeReadWindow >= 2
    ? config.dedupeReadWindow
    : 8
  const dedupeMinBytes = Number.isSafeInteger(config?.dedupeReadMinBytes) && config.dedupeReadMinBytes >= 1024
    ? config.dedupeReadMinBytes
    : 4096
  const WRITE_SYNTAX_TOOLS = new Set(['write', 'edit', 'multi_edit'])
  const WRITE_INVALIDATE_TOOLS = new Set(['write', 'edit', 'multi_edit', 'apply_patch', 'str_replace_editor'])
  const readCaches = new WeakMap()
  const readCacheFor = (session) => {
    if (!session || typeof session !== 'object') return undefined
    let cache = readCaches.get(session)
    if (cache === undefined) {
      cache = { tick: 0, entries: new Map() }
      readCaches.set(session, cache)
    }
    return cache
  }
  const liveCwdFor = (exec) => {
    const session = exec?.agent?.session
    try {
      const wd = ctx.get?.('workingDirectory')
      if (wd && typeof wd.get === 'function' && session) {
        const dir = wd.get(session)
        if (typeof dir === 'string' && dir.length > 0) return dir
      }
    } catch { /* fall back to session.header.cwd */ }
    return session?.header?.cwd
  }
  const hostScopeOf = (exec) => (exec?.host !== undefined ? `host:${String(exec.host.id ?? 'remote')}` : 'local')
  const resolveSessionPath = (exec, rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return ''
    if (exec?.host !== undefined) {
      const remoteCwd = typeof exec.host.cwd === 'string' && exec.host.cwd.length > 0 ? exec.host.cwd : undefined
      if (rawPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\') || rawPath === '~' || rawPath.startsWith('~/')) {
        return rawPath
      }
      return remoteCwd ? `${remoteCwd.replace(/[\\/]+$/, '')}/${rawPath}` : rawPath
    }
    const cwd = liveCwdFor(exec)
    const expanded = expandHome(rawPath)
    return isAbsolute(expanded) ? expanded : (typeof cwd === 'string' && cwd.length > 0 ? resolve(cwd, expanded) : expanded)
  }
  if (dedupeRecentReads) {
    ctx.on('session/event', (session, event) => {
      if (event?.type === 'compaction/end' && event.data?.error === undefined) {
        readCaches.get(session)?.entries.clear()
      }
    })
    ctx.on('session/disposed', (session) => {
      if (session && typeof session === 'object') readCaches.delete(session)
    })
  }
  const positiveCap = (value) => (Number.isSafeInteger(value) && value >= 512 ? value : 0)
  const maxBashInlineBytes = positiveCap(config?.maxBashInlineBytes)
  const maxWebFetchInlineBytes = positiveCap(config?.maxWebFetchInlineBytes)
  const maxMcpInlineBytes = positiveCap(config?.maxMcpInlineBytes)
  const maxRunCodeInlineBytes = positiveCap(config?.maxRunCodeInlineBytes)
  const compactBrowserSnapshots = config?.compactBrowserSnapshots !== false
  const inlineLimitFor = (exec) => {
    const toolName = exec?.name
    if (toolName === 'bash') return { limit: maxBashInlineBytes, prefix: 'dsh-bash-out' }
    if (toolName === 'run_code') return { limit: maxRunCodeInlineBytes, prefix: 'dsh-runcode-out' }
    if (toolName === 'web_fetch') return { limit: maxWebFetchInlineBytes, prefix: 'dsh-webfetch-out' }
    if (typeof toolName === 'string' && toolName.startsWith('mcp__')) {
      // `mcp__rea__binary_session` has dedicated status projection (`projectReaStatus`)
      // and `full_output: true` contract; pre-truncating here causes double-spills and
      // breaks `full_output: true`.
      if (toolName === 'mcp__rea__binary_session') return { limit: 0, prefix: 'dsh-mcp-out' }
      return { limit: maxMcpInlineBytes, prefix: 'dsh-mcp-out' }
    }
    if (toolName === 'tool_gateway') {
      // Only cap single `action="call"` results when `full_output !== true`:
      // never chop structured `describe`/`list`/`search` JSON schemas, `calls[]` batches,
      // or explicit `full_output: true` status responses.
      if (exec?.arguments?.action !== 'call' || Array.isArray(exec?.arguments?.calls) || exec?.arguments?.full_output === true) {
        return { limit: 0, prefix: 'dsh-mcp-out' }
      }
      return { limit: maxMcpInlineBytes, prefix: 'dsh-mcp-out' }
    }
    return { limit: 0, prefix: 'dsh-tool-out' }
  }
  const isProgramDataCall = exec => exec?.parent !== undefined
    && (exec.name === 'tool_gateway' || (typeof exec.name === 'string' && exec.name.startsWith('mcp__')))
  const filterKey = Symbol.for('cordis.filter')
  const ownsBash = (receiver, exec) => {
    if (exec?.name !== 'bash' || !exec.agent) return false
    const filter = receiver?.[filterKey]
    // Cordis' live dispatch carrier follows standing-preset bindings, custom
    // preset names and inherited children. Do not register a global guard.
    return typeof filter === 'function' ? filter.call(receiver, ctx) : exec.agent.session?.header?.agentPreset === 'lean'
  }
  const reasonFor = (receiver, exec) => guardEnabled && ownsBash(receiver, exec)
    ? bashRuleGuardReason(exec.arguments?.command, exec.agent.session, config) : undefined
  const enforceNativeInspection = config?.guideNativeBashInspection === true && config.enforceNativeInspection === true
  const nativeReads = new WeakMap()
  const canRouteRead = (exec, plan) => {
    if (!plan.nativeView || exec.host !== undefined || process.platform === 'win32'
        || exec.definition?.host !== 'bound' || !exec.agent?.ctx?.tools || !exec.toolStep?.declares) return false
    const { workdir } = exec.arguments
    const cwd = liveCwdFor(exec)
    if (!cwd || (workdir !== undefined && workdir !== '.' && workdir !== cwd)) return false
    const tools = exec.agent.ctx.tools
    const read = tools.get('read', exec.agent)
    // 自定义 Bash 或其他输出契约仍返回原有的纠偏提示。
    return read?.host === 'bound' && exec.toolStep.declares(read)
      && read.output?.schema?.properties?.lines?.type === 'array'
      && exec.definition.output?.schema?.oneOf?.some(s => s.properties?.kind?.const === 'foreground')
      && !!registryState(tools)?.pipeline
  }
  const routed = new WeakMap()
  const programBashFeedback = createProgramBashFeedback()
  if (config?.guideNativeBashInspection === true) {
    ctx.on('session/event', (session, event) => {
      if (event?.type === 'turn/start') routed.delete(session)
    })
  }
  const nativePlanFor = (receiver, exec) => {
    if (config?.guideNativeBashInspection !== true || !ownsBash(receiver, exec)
      || !exec.agent.session || typeof exec.callId !== 'string' || exec.rootCallId !== exec.callId || exec.parent !== undefined
      || !Array.isArray(exec.toolStep?.declarations)) return undefined
    const plan = planNativeBashInspection(exec.arguments, {
      enforceNativeInspection, expandHomePaths: exec.host === undefined, routeNativeReads: config.routeNativeReads === true,
    })
    // 只考虑本步已声明的同主机工具，直接读取仍走宿主执行管线。
    const bashHost = exec.definition?.host ?? 'bound'
    if (!plan || !exec.toolStep.declarations.some(d => d.name === plan.tool && (d.host ?? 'bound') === bashHost)) return undefined
    return plan
  }
  // LEAN 严格模式逐次纠偏。其他预设仍按每轮一次，保留旧版回退行为。
  const redirectInspection = (receiver, exec) => {
    const plan = nativePlanFor(receiver, exec)
    if (!plan?.input && !plan?.compoundRead && !plan?.lookup && !plan?.scripted) return undefined
    const session = exec.agent.session
    if (latestHumanText(session).includes(exec.arguments.command.trim())) return undefined
    if (enforceNativeInspection && !plan.scripted) return plan
    const key = plan.scripted ? `run_code:scripted:${createHash('sha256').update(exec.arguments.command.trim()).digest('hex').slice(0, 16)}`
      : plan.compoundRead ? `${plan.tool}:compound` : plan.tool
    let seen = routed.get(session)
    if (seen?.has(key)) return undefined
    if (!seen) routed.set(session, seen = new Set())
    seen.add(key)
    return plan
  }
  const routeInfo = { name: 'LeanNativeInspectionRoute', code: 'LEAN_NATIVE_INSPECTION' }
  const routeReason = plan => {
    if (plan.scripted) return 'Use run_code for scripted file checks. Batch independent tools.read/grep/glob calls with await Promise.all in chunks of 16–32 and inspect summaries. No Bash command ran.'
    if (plan.lookup) return `Use native ${plan.tool} for file lookup. Send independent searches and reads in ONE step (≤8), or use run_code for scripted filtering. No Bash command ran.`
    return plan.compoundRead
      ? 'Do not use Bash (`cat`/`nl`/`sed`/`head`/`tail`) to read or slice files. Call native `read({file_path, offset, limit})` together in ONE parallel batch across all needed files/ranges (or ONE `run_code` call for scripted multi-file inspection). No Bash command ran.'
      : `Native file inspection: call ${plan.tool}(${JSON.stringify(plan.input)}) directly — and batch all independent \`${plan.tool}\` calls together in ONE parallel step instead of serial Bash. No Bash command ran.`
  }
  const guided = new WeakMap()
  const NATIVE_HINT_REARM_EVERY = 6
  const hintedSteps = new WeakSet()
  const nativeHint = (session, tool, step) => {
    if (!session || typeof session !== 'object') return undefined
    if (step && hintedSteps.has(step)) return undefined
    let counts = guided.get(session)
    if (counts === undefined) guided.set(session, counts = new Map())
    const count = (counts.get(tool) ?? 0) + 1
    counts.set(tool, count)
    if (count !== 1 && (count - 1) % NATIVE_HINT_REARM_EVERY !== 0) return undefined
    if (step) hintedSteps.add(step)
    return 'LEAN tool choice: call `' + tool + '` directly for files. Batch independent calls or use run_code for filtering.'
  }
  const guardInfo = { name: 'LeanRuleGuard', code: 'LEAN_RULE_GUARD' }
  const jobPollStates = new WeakMap()
  const fallbackPollState = new Set()
  const emptyPollsFor = (exec) => {
    const key = exec?.agent?.session ?? exec?.agent
    if (key === null || typeof key !== 'object') return fallbackPollState
    let polls = jobPollStates.get(key)
    if (polls === undefined) {
      polls = new Set()
      jobPollStates.set(key, polls)
    }
    return polls
  }
  ctx.on('tools/pre-execute', async function (exec, next) {
    // 宿主会把无法解析的 JSON 作为原始字符串传进来。只返回恢复指引，避免猜补残缺的写入参数。
    if (exec?.name === 'apply_patch' && typeof exec.arguments === 'string') {
      return {
        kind: 'deny',
        reason: 'apply_patch requires a complete JSON object with an "input" string. No patch was applied. Re-read the target and retry with a smaller patch enclosed by the literal markers *** Begin Patch and *** End Patch. Omit optional sandbox fields unless escalation is needed.',
        info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
      }
    }
    if (exec?.name === 'team_task_list' && nonEmpty(exec.arguments?.owner) && exec.arguments.unowned === true) {
      return {
        kind: 'deny',
        reason: 'team_task_list: omit "unowned" when filtering by "owner". To find unassigned tasks, omit "owner" and set "unowned": true.',
        info: { name: 'ToolArgsError', code: 'INVALID_ARGS' },
      }
    }
    if (exec?.name === 'read') {
      const aliasErr = readLineAliasError(exec.arguments)
      if (aliasErr !== undefined) {
        return { kind: 'deny', reason: aliasErr, info: { name: 'ToolArgsError', code: 'INVALID_ARGS' } }
      }
    }
    normalizeExec(exec)
    if (exec?.name === 'bash' && exec.parent) {
      // 程序内不能替换返回值或中断同批其他操作，仅在外层结果里给一次建议。
      const plan = enforceNativeInspection && ownsBash(this, exec)
        ? planNativeBashInspection(exec.arguments, { enforceNativeInspection, expandHomePaths: exec.host === undefined }) : undefined
      programBashFeedback.reserve(exec.parent.token, exec.callId, plan?.tool)
    }
    const reason = reasonFor(this, exec)
    if (reason !== undefined) return { kind: 'deny', reason, info: guardInfo }
    const native = redirectInspection(this, exec)
    if (native) {
      if (!canRouteRead(exec, native)) return { kind: 'deny', reason: routeReason(native), info: routeInfo }
      nativeReads.set(exec, { input: native.input, command: exec.arguments.command, workdir: exec.arguments.workdir, cwd: liveCwdFor(exec) })
    }
    return next()
  }, { prepend: true })
  ctx.on('tools/execute', async function (exec, next) {
    normalizeExec(exec)
    // Final same-scope backstop if a host/external policy short-circuited pre-execute.
    const reason = reasonFor(this, exec)
    if (reason !== undefined) return { isError: true, content: [{ type: 'text', text: reason }], error: { message: reason, info: guardInfo } }
    const planned = nativeReads.get(exec)
    if (planned) {
      if (planned.command !== exec.arguments.command || planned.workdir !== exec.arguments.workdir
          || exec.host !== undefined || planned.cwd !== liveCwdFor(exec)) {
        const message = 'File inspection context changed. Recheck the working directory and call read directly.'
        return { isError: true, error: { message, info: routeInfo }, content: [{ type: 'text', text: message }] }
      }
      return nativeReadResult(exec, planned)
    }
    if (exec?.name === 'run_code' && exec.parent === undefined) programBashFeedback.start(exec.token)
    const result = await next()
    let finalResult = result
    const { limit, prefix } = inlineLimitFor(exec)
    const nestedSpill = exec?.parent !== undefined ? { saveToFile: false } : {}
    if (limit > 0 && !isProgramDataCall(exec)
      && (result?.isError === true || result?.error !== undefined) && Array.isArray(result?.content)) {
      const { blocks, truncated } = truncateContentBlocks(result.content, limit, prefix, undefined, nestedSpill)
      if (truncated) finalResult = { ...result, content: blocks }
    }
    const inputHint = inputHintFor(exec, finalResult)
    if (inputHint) {
      const guided = withHint(finalResult, inputHint)
      // 官方程序绑定只传递 error.message。仅在该通道附加同一条有界提示，保留错误类型及元数据。
      const error = guided.error
      if (exec.parent && typeof error?.message === 'string' && !error.message.includes(inputHint)) {
        return { ...guided, error: { ...error, message: `${error.message}\n${inputHint}` } }
      }
      return guided
    }
    let hint
    if (exec?.name === 'bash') hint = bashHintFor(finalResult)
    else if (exec?.name === 'job_output' || exec?.name === 'job_kill') hint = jobErrorHintFor(finalResult)
    else if (exec?.name === 'read') hint = readHintFor(finalResult)
    else if (exec?.name === 'web_fetch') hint = webFetchHintFor(finalResult)
    else if (exec?.name === 'subagent' || exec?.name === 'subagent_fork') hint = subagentHintFor(exec.name, finalResult)
    else if (['edit', 'multi_edit', 'write', 'str_replace_editor', 'apply_patch'].includes(exec?.name)) {
      hint = editHintFor(finalResult)
    }
    return withHint(finalResult, hint)
  })
  // Success-result content mutations MUST happen in `tools/post-execute`:
  // `normalizeDispatchResult` re-renders any non-canonical success object returned
  // by `tools/execute` from `tool.output.render(args, value)`, discarding extra blocks.
  ctx.on('tools/post-execute', async function (exec, result, next) {
    const decision = await next()
    if (decision?.kind !== 'accept' || result?.isError === true || result?.error !== undefined) return decision
    const baseContent = Array.isArray(decision.content)
      ? decision.content
      : (Array.isArray(result?.content) ? result.content : [])
    const text = contentText(baseContent)

    if (dedupeRecentReads && exec?.agent?.session) {
      const cache = readCacheFor(exec.agent.session)
      if (cache) {
        cache.tick += 1
        const routedRead = exec.name === 'bash' ? nativeReads.get(exec) : undefined
        if (WRITE_INVALIDATE_TOOLS.has(exec.name)) {
          const scope = hostScopeOf(exec)
          const rawPath = exec.arguments?.file_path ?? exec.arguments?.path
          if (typeof rawPath === 'string' && rawPath.trim().length > 0) {
            const abs = resolveSessionPath(exec, rawPath)
            const prefix = `${scope}|${abs}|`
            for (const key of cache.entries.keys()) {
              if (key.startsWith(prefix)) cache.entries.delete(key)
            }
          } else {
            const scopePrefix = `${scope}|`
            for (const key of cache.entries.keys()) {
              if (key.startsWith(scopePrefix)) cache.entries.delete(key)
            }
          }
        } else if (exec.name === 'bash' && !routedRead) {
          const cmd = exec.arguments?.command
          if (typeof cmd !== 'string' || !isReadOnlyBashCommand(cmd)) {
            const scopePrefix = `${hostScopeOf(exec)}|`
            for (const key of cache.entries.keys()) {
              if (key.startsWith(scopePrefix)) cache.entries.delete(key)
            }
          }
        } else if ((exec.name === 'read' || routedRead) && !Object.hasOwn(decision, 'value') && exec.parent === undefined
          && (exec.rootCallId === undefined || exec.rootCallId === exec.callId)) {
          // 程序内部读到的内容可能从未 inspect；不能据此折叠模型首次可见的读取。
          const reportedPath = routedRead
            ? (routedRead.reportedPath || routedRead.input?.file_path)
            : (typeof result?.value?.path === 'string' && result.value.path.trim().length > 0
              ? result.value.path
              : exec.arguments?.file_path)
          const abs = resolveSessionPath(exec, reportedPath)
          if (abs) {
            const readArgs = routedRead ? routedRead.input : exec.arguments
            const offset = readArgs?.offset ?? readArgs?.start_line ?? ''
            const limit = readArgs?.limit ?? readArgs?.end_line ?? ''
            const key = `${hostScopeOf(exec)}|${abs}|${offset}|${limit}`
            const prev = cache.entries.get(key)
            const dedupeText = routedRead && text.startsWith('[LEAN native read]\n') ? text.slice('[LEAN native read]\n'.length) : text
            const bytes = Buffer.byteLength(dedupeText, 'utf8')
            if (bytes < dedupeMinBytes || dedupeText.includes('[lean: unchanged duplicate read')) {
              cache.entries.delete(key)
              return decision
            }
            const contentHash = createHash('sha256').update(dedupeText, 'utf8').digest('hex')
            if (
              prev !== undefined
              && (cache.tick - prev.tick) <= dedupeWindow
              && prev.contentHash === contentHash
              && prev.bytes === bytes
            ) {
              const preview = utf8Prefix(Buffer.from(dedupeText.slice(0, 1024)), 768).split('\n', 15).join('\n')
              const notice = `${routedRead ? '[LEAN native read]\n' : ''}${preview}\n\n... [lean: unchanged duplicate read (${bytes}B, identical content already returned ${cache.tick - prev.tick} tool call(s) ago). Reuse the copy already in context, or pass a different offset/limit to inspect another range.]`
              const nonText = baseContent.filter(b => !(b?.type === 'text' && typeof b.text === 'string'))
              return { ...decision, content: [{ type: 'text', text: notice }, ...nonText] }
            }
            // 只以最后一次完整展示为基准，连续命中不延长折叠窗口。
            cache.entries.delete(key)
            cache.entries.set(key, { tick: cache.tick, contentHash, bytes })
            if (cache.entries.size > 64) cache.entries.delete(cache.entries.keys().next().value)
          }
        }
      }
    }

    if (exec?.name === 'bash') {
      // 透明分流到原生 read 的结果已受原生 read 行数/大小限流，不再按 Bash 12KB 上限截断落盘。
      if (nativeReads.has(exec)) return decision
      if (exec.parent) programBashFeedback.observe(exec.parent.token, Object.hasOwn(decision, 'value') ? decision.value : result?.value, exec.callId)
      const valueKind = result?.value?.kind
      const isBackground = valueKind === undefined
        ? /^started background job\s+\S+$/i.test(text.trim())
        : valueKind === 'background' || valueKind === 'promoted'
      if (Object.hasOwn(decision, 'value')) return decision
      if (isBackground) {
        if (text.includes(BASH_BG_STARTED_HINT)) return decision
        return { ...decision, content: [...baseContent, { type: 'text', text: BASH_BG_STARTED_HINT }] }
      }
      let blocks = baseContent
      if (maxBashInlineBytes > 0) {
        const spillOpt = exec.parent !== undefined ? { saveToFile: false } : {}
        const projected = truncateContentBlocks(baseContent, maxBashInlineBytes, 'dsh-bash-out', { command: exec.arguments?.command, outcome: result?.value }, spillOpt)
        if (projected.truncated) blocks = projected.blocks
      }
      // Real `dsh-tool-bash` reports foreground timeout and interactive TTY failures with
      // `isError: false`, so emit the recovery hints here in `tools/post-execute` as well.
      const fgTimedOut = result?.value?.timedOut === true
      const fgNonZero = Number.isSafeInteger(result?.value?.exitCode) && result.value.exitCode !== 0
      if (fgTimedOut && !text.includes(BASH_TIMEOUT_HINT)) {
        blocks = [...blocks, { type: 'text', text: BASH_TIMEOUT_HINT }]
      } else if (fgNonZero && /not a tty|stdin is not a tty|no tty|requires? (?:an? )?(?:interactive )?tty|interactive terminal/i.test(text) && !text.includes(BASH_TTY_HINT)) {
        blocks = [...blocks, { type: 'text', text: BASH_TTY_HINT }]
      }
      const plan = nativePlanFor(this, exec)
      const hint = plan && !plan.input ? nativeHint(exec.agent.session, plan.tool, exec.toolStep) : undefined
      if (hint !== undefined && !text.includes(hint)) blocks = [...blocks, { type: 'text', text: hint }]
      return blocks === baseContent ? decision : { ...decision, content: blocks }
    }

    if (exec?.name === 'run_code' && exec.parent === undefined && !Object.hasOwn(decision, 'value')) {
      let blocks = baseContent
      let truncated = false
      if (maxRunCodeInlineBytes > 0) {
        const projected = truncateContentBlocks(baseContent, maxRunCodeInlineBytes, 'dsh-runcode-out', undefined, { programHint: true })
        truncated = projected.truncated
        blocks = projected.blocks
      }
      const nextDecision = truncated ? { ...decision, content: blocks } : decision
      return programBashFeedback.finish(exec, nextDecision, blocks)
    }

    let workingContent = baseContent
    let browserCompacted = false
    if (compactBrowserSnapshots && exec?.parent === undefined && !Object.hasOwn(decision, 'value') && isBrowserSnapshotTool(exec?.name, exec?.arguments)) {
      workingContent = baseContent.map(block => {
        if (block?.type === 'text' && typeof block.text === 'string' && !block.text.includes(BASH_TRUNCATED_MARKER)) {
          const res = compactBrowserSnapshotText(block.text)
          if (res.compacted) {
            browserCompacted = true
            return { ...block, text: res.text }
          }
        }
        return block
      })
    }

    const { limit: postLimit, prefix: postPrefix } = inlineLimitFor(exec)
    if (postLimit > 0 && !isProgramDataCall(exec) && !Object.hasOwn(decision, 'value')) {
      const spillOpt = exec?.parent !== undefined ? { saveToFile: false } : {}
      const { blocks, truncated } = truncateContentBlocks(workingContent, postLimit, postPrefix, undefined, spillOpt)
      if (truncated) return { ...decision, content: blocks }
    }
    if (browserCompacted) return { ...decision, content: workingContent }

    if (postWriteSyntaxCheck && WRITE_SYNTAX_TOOLS.has(exec?.name) && !Object.hasOwn(decision, 'value')) {
      const rawPath = result?.value?.path ?? exec?.arguments?.file_path
      if (typeof rawPath === 'string' && rawPath.trim().length > 0 && !text.includes('[post-write syntax check FAILED]')) {
        const absPath = resolveSessionPath(exec, rawPath)
        const check = exec?.host === undefined ? quickSyntaxCheck(absPath, result?.value?.after) : { ok: true }
        if (check.ok === false) {
          const diag = `[post-write syntax check FAILED (${check.language})]: ${check.message}\nFix the syntax error immediately before moving on.`
          return { ...decision, content: [...baseContent, { type: 'text', text: diag }] }
        }
      }
    }

    if (exec?.name === 'wait_agent') {
      if (Object.hasOwn(decision, 'value')) return decision
      const timedOut = result?.value?.timedOut ?? /^\s*\{\s*"timedOut"\s*:\s*true\s*\}\s*$/.test(text)
      if (timedOut !== true || text.includes(TEAM_WAIT_TIMEOUT_HINT)) return decision
      return { ...decision, content: [...baseContent, { type: 'text', text: TEAM_WAIT_TIMEOUT_HINT }] }
    }

    if (exec?.name === 'job_output') {
      const jobId = typeof exec.arguments?.job_id === 'string' ? exec.arguments.job_id : ''
      if (!jobId) return decision
      const status = result?.value?.job?.status
      const isRunning = status === 'running' || status === 'stopping'
        || (status === undefined && /\[status: (?:running|stopping)(?:, [^\n]*)?\]$/i.test(text.trimEnd()))
      const isEmptyOutput = typeof result?.value?.text === 'string'
        ? result.value.text.length === 0
        : /^\(no new output\)\r?\n\[status: /i.test(text)
      const polls = emptyPollsFor(exec)
      // 保留原生输出块，供宿主 finalizer 截断。空白字符也可能是已消费的增量。
      if (!isRunning || !isEmptyOutput) {
        polls.delete(jobId)
        return decision
      }
      if (polls.has(jobId)) {
        return {
          kind: 'block',
          feedback: [{ type: 'text', text: JOB_EMPTY_POLL_BLOCK_REASON }],
          info: guardInfo,
        }
      }
      polls.add(jobId)
    }

    return decision
  })

  if (maxInvalidArgsRetries > 0) {
    const invalidArgsCounts = new WeakMap()
    const countsFor = (session) => {
      let map = invalidArgsCounts.get(session)
      if (map === undefined) {
        map = new Map()
        invalidArgsCounts.set(session, map)
      }
      return map
    }
    ctx.on('session/disposed', (session) => {
      if (session && typeof session === 'object') invalidArgsCounts.delete(session)
    })
    ctx.on('agent/request-error', async (event, next) => {
      const upstream = await next()
      if (upstream?.kind === 'retry') return upstream
      const failure = event?.failure
      const signal = event?.signal
      if (signal?.aborted) return upstream
      if (failure?.code !== 'INVALID_TOOL_ARGUMENTS') return upstream
      const session = event?.agent?.session
      if (!session || typeof session.append !== 'function') return upstream
      const key = `${String(event.turn ?? 0)}:${String(event.step ?? 0)}`
      const counts = countsFor(session)
      const prev = counts.get(key) ?? 0
      if (prev >= maxInvalidArgsRetries) return upstream
      const attempt = prev + 1
      const notice = {
        id: `lean-invalid-args-retry-${String(event.turn ?? 0)}-${String(event.step ?? 0)}-${attempt}-${randomUUID().slice(0, 8)}`,
        role: 'user',
        content: [{ type: 'text', text: formatInvalidToolArgsNotice(failure, attempt, maxInvalidArgsRetries) }],
        source: { kind: `plugin:${name}`, form: 'notice', summary: 'invalid tool-call JSON recovery' },
      }
      try {
        session.append('user/message', notice, { surfaceOp: 'append' })
      } catch {
        // Never retry blindly if the recovery notice could not be persisted.
        return upstream
      }
      counts.set(key, attempt)
      if (counts.size > 32) {
        const oldest = counts.keys().next().value
        if (oldest !== undefined) counts.delete(oldest)
      }
      return { kind: 'retry' }
    })
  }
}
