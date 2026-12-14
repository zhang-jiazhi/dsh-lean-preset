/**
 * @local/dsh-lean-batch — the LEAN preset's optional `batch` tool.
 *
 * Takes PTC's mechanism without PTC's carrier:
 *
 *  - Mechanism taken: a model-written program calls this session's visible
 *    tools, aggregates inside the program, and only the program's output
 *    returns to the conversation. Intermediate results never enter the
 *    transcript.
 *  - Carrier refused: this row never sets `tool-presentation`. The agent keeps
 *    `native` mode, so every visible tool keeps its own schema in context and
 *    this tool ships NO generated SDK text. The model already reads each
 *    tool's signature from those schemas, so the binding only needs one
 *    sentence of convention.
 *
 * Sub-calls go through `ctx.tools.execute()`, the registry's public entry: the
 * full pipeline (pre-execute gate, approval, guards, around-dispatch,
 * post-execute, finalization) runs for every inner call, exactly as it does
 * for a model-direct call. Setting `parent` marks them as nested, which is
 * what keeps them out of the ptc-mode collapse and lets their events land in
 * the session stream for replay.
 *
 * Execution itself is delegated to `ctx.ptcRuntime`, so the sandbox, elapsed
 * budget, output cap and heap cap are the runtime's own — this plugin owns no
 * execution substrate and asserts no security boundary of its own.
 *
 * @module dsh-lean-batch
 */

import * as nodeModule from 'node:module'
import { randomUUID } from 'node:crypto'
import { isAbsolute, relative as relativePath, resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { IncompleteReadError, receiptMeta, wholeRead } from './dispatch-result.js'

/** `stripTypeScriptTypes` 在宿主 Node 版本上可能存在也可能不存在，按可选能力探测。 */
const { stripTypeScriptTypes } = nodeModule as typeof nodeModule & {
  stripTypeScriptTypes?: (code: string, mode?: 'strip' | 'transform') => string
}

/** Elapsed budget used when the model does not ask for one. */
const DEFAULT_TIMEOUT_MS = 120_000
/** Upper bound accepted from the model, matching the released Node runtime's cap. */
const MAX_TIMEOUT_MS = 600_000

/** Stable cordis plugin name. */
export const name = 'lean-batch'

/**
 * `ptcRuntime` is an injected dependency, not a hard mount requirement: on a
 * deployment that composes no PTC runtime this plugin stays pending, so the
 * hosting preset is never taken down by the missing service.
 */
export const inject = ['tools', 'ptcRuntime']

/** 工具 schema 里本插件真正读到的那部分。 */
export interface ToolSchema {
  name: string
  parameters?: {
    type?: unknown
    required?: string[]
    properties?: Record<string, { type?: unknown }>
  }
}

/** 会话页头：本插件只读 `cwd`。 */
interface HeaderLike {
  cwd?: string
}

/** 调用方会话：只用到事件流读取与追加。 */
interface SessionLike {
  ownEvents?(): unknown
  append?(type: string, data: unknown): void
  header?: HeaderLike
}

/** 调用方 agent：只用到其会话。 */
export interface AgentLike {
  session?: SessionLike
}

/** 一次 batch 运行的执行上下文（宿主 `exec` 参数）。 */
interface ExecLike {
  agent?: AgentLike
  signal?: AbortSignal
  callId?: unknown
  rootCallId?: unknown
  deferContext?(context: unknown): void
  concludeTurn?(): void
}

/** 子调用结果。 */
interface ToolResultLike {
  isError?: boolean
  error?: { message?: string }
  meta?: unknown
  content?: unknown[]
  value?: unknown
}

/** 宿主批量执行器的回包。 */
interface BatchResult {
  additionalContexts?: unknown[]
  concluded?: boolean
  results?: Array<{ callId?: string; result?: ToolResultLike }>
}

/** `ctx.tools` 中本插件用到的表面。 */
export interface ToolsService {
  schemas?(scope?: unknown): ToolSchema[]
  getAll(scope?: unknown): ToolSchema[]
  register(definition: unknown): void
  execute(request: unknown): Promise<BatchResult>
}

/** 0.2.3-alpha.4+ `result.output` 块（`inspect(...)` / `console.log(...)`）。 */
interface RunOutputBlock {
  type?: string
  text?: string
}

/** 一次 PTC 运行的结果（兼容 alpha.4 `output[]` 与旧版 `logs[]`）。 */
interface RunResultLike {
  logs?: string[]
  output?: RunOutputBlock[]
  outputTruncated?: boolean
  value?: unknown
  error?: { kind?: string; message?: string }
}

/** 宿主运行期工作目录服务（可选，兼容 `workspace-root/change`）。 */
interface WorkingDirectoryLike {
  get?(session: unknown): string | undefined
}

/** `ctx.ptcRuntime` 中本插件用到的表面。 */
export interface PtcRuntime {
  programFormat?: string
  run(request: unknown): Promise<RunResultLike>
  resolve(request: unknown): unknown
}

/** 本插件运行所需的宿主上下文。 */
export type BatchContext = Context & { tools: ToolsService; ptcRuntime?: PtcRuntime }

/**
 * 宿主工具执行层通过抛错判定 `isError: true`（如 `dsh-tool-registry-ptc` 的
 * `CodeRunFailedError`）。batch 运行失败/超时/中断必须抛出结构化错误，防止
 * `dsh-tools` 与 `tool_gateway` 将失败结果误标为成功。
 */
export class BatchRunError extends Error {
  code: string
  kind: string
  constructor(message: string, kind = 'failure') {
    super(message)
    this.name = 'BatchRunError'
    this.kind = kind
    this.code = kind === 'timeout' ? 'BATCH_TIMEOUT' : kind === 'abort' ? 'BATCH_ABORTED' : 'BATCH_RUN_FAILED'
  }
}

/** 带工具名标记的执行期错误：程序内据此 `catch (e) { e.toolName }` 重试。 */
interface ToolCallFailure extends Error {
  toolName?: string
  cause?: unknown
}

/** 一次 dispatch 的计数，用于失败时的诊断文案。 */
interface DispatchStats {
  calls: number
  failed: number
  callable: string[]
  lastTool?: string
}

const DESCRIPTION = [
  // The first line is deliberately Chinese, so gateway search can route
  // concatenated Chinese capability queries to this tool.
  '程序化批量编排：写一段程序，在内部循环调用本会话可见的工具（tools.<name>(args)）。每次调用的结果留在程序内、不进对话，只有 console.log/return 的内容返回给你。',
  '',
  'Run one program that calls this session\'s visible tools; only the program\'s output reaches the conversation. `code` is an async TypeScript/JavaScript function body, not a task description: write top-level statements with `await`/`return`.',
  '',
  'Use batch for LARGE intermediate results you can filter or aggregate in code. Prefer native parallel calls for a few small independent lookups, or one composed call for a targeted extraction. Result size and dependencies matter more than call count. End the program if the next step needs model judgment. For dependent steps, check both dispatch success and the tool-specific outcome.',
  '',
  'Calling tools: use the EXACT names and argument schemas in YOUR OWN catalog, e.g. `tools.bash({ command, description })`; for hyphenated MCP names use bracket notation: `tools["mcp__playwright-mcp__browser_navigate"]({ url: "http://localhost/" })`. When several similar MCP servers are visible, call the one selected for this task; do not substitute another provider. Arguments must be lossless JSON (strings, numbers, booleans, arrays, plain objects): pass code as a string, never a function. Only visible tools exist on `tools`; invoke hidden tools via `tools.tool_gateway({ action: "call", name, input })`. Do not enumerate `Object.keys(tools)` or run capability probes. Await state-changing calls sequentially.',
  '',
  'Output: `return` a JSON value and/or `console.log(...)`. Failed calls throw `ToolCallError` (`err.toolName`); `safeTools.<name>(args)` returns `{ ok, value | error }` without throwing. When one batch already returns the requested aggregate, return it directly; do not add outer recomputation or verification calls unless the task asks for them. Large fan-outs (e.g. dozens of browser calls) should set `timeoutMs` explicitly.',
  '',
  'RETURN VALUES are structured tool values, NOT the rendered text of direct calls. Use these contracts without probing:',
  '  `bash`  → `{ kind: "foreground", stdout: { text, truncated }, stderr: { text }, exitCode, timedOut }`: use `r.stdout.text.trim()` and check `exitCode`. (`kind: "background" | "promoted"` returns a `jobId` instead.)',
  '  `glob`  → `{ root, paths, incomplete? }`: `r.paths`. `pattern: "/*.md"` = top level of `path` only, `"*.md"` = recursive basename match.',
  '  `read`  → `{ path, offset, lines: [{ number, text }], totalLines }`. Whole reads auto-page to 8MiB; caps return `complete:false,nextOffset`; page errors throw (`safeTools`: `ok:false,partial`).',
  '  `grep`  → `{ matches: [{ path, lineNumber, line }], incomplete? }`: count with `r.matches.length`.',
  '  MCP tools → `{ content: [...], structuredContent? }`: text is `r.content.filter(b => b.type === "text").map(b => b.text).join("\\n")`. Browser text may wrap the value in Markdown (`### Result` …); extract markers with an unanchored regex such as `/TOTAL=(\\d+)/` rather than `JSON.parse` on the whole text.',
  '  Other non-MCP tools (e.g. `cordis_inspect_query`) → the canonical object itself, often `r.data` or `r.structuredContent`; do not assume a `{ content }` envelope. If a property is undefined, inspect `r` with `console.log(Object.keys(r))` inside the program instead of guessing.',
  'For an undocumented value, inspect the first real result INSIDE this program and reuse it; never spend a separate call on shape discovery.',
].join('\n')

/**
 * REPL / scoped-repl（persistent-in-memory executionMode）版文案。
 *
 * 宿主事实：0.2.3-alpha.4 默认 `programFormat === 'scoped-repl'`（严格模式 REPL），
 * 均不支持顶层 `return`（会抛 SyntaxError）；输出通过 `inspect(...values)`、
 * `console.log(...)` 或末表达式返回。
 */
const DESCRIPTION_REPL = DESCRIPTION
  .replace('只有 console.log/return 的内容返回给你。', '只有 inspect/末表达式 的内容返回给你。')
  .replace(
    "Run one program that calls this session's visible tools; only the program's output reaches the conversation. `code` is an async TypeScript/JavaScript function body, not a task description: write top-level statements with `await`/`return`.",
    "Run one program calling this session's visible tools; only its output enters the conversation. `code` is a TypeScript REPL program: top-level `await` works, top-level `return` is a syntax error — emit via `inspect(...)` or a final JSON expression.",
  )
  .replace('Output: `return` a JSON value and/or `console.log(...)`.', 'Output: `inspect(...)` and/or a final JSON expression.')
  .replace('When one batch already returns the requested aggregate, return it directly;', 'When one batch already produces the requested aggregate, emit it directly;')
  .replace('RETURN VALUES are structured tool values', 'RESULT VALUES are structured tool values')
  .replace('console.log(Object.keys(r))', 'inspect(Object.keys(r))')

/**
 * Resolve the gate that the hosting preset actually applied to this agent.
 *
 * `ctx.tools.schemas(scope)` is NOT that gate: a preset that narrows the
 * catalog at ASSEMBLY time (as the LEAN preset does with its residentTools
 * whitelist) leaves the registry untouched, so `schemas()` still returns every
 * registered tool. Building the program's bindings from `schemas()` therefore
 * handed a model that could see 4 tools a program that could call 218 — the
 * gate was bypassed entirely (measured 2026-09-23: total=218, web_search a
 * function, 26 github MCP tools, 47 browser MCP tools, 9 memory tools, 19
 * injector tools, none of them unlocked).
 *
 * The durable log already records the real answer: the agent loop appends a
 * `request/header` event carrying the tool catalog it handed the model, and it
 * re-appends on every change (`reason: "initial"` then `reason: "change"`).
 * Reading the LAST one restores exactly what the model is authorized to see,
 * with no knowledge of any particular preset's whitelist.
 *
 * @param session - the calling agent's session, when one exists.
 * @param fallback - catalog used when no header is recorded yet.
 * @returns tool names the program may call.
 */
function authorizedToolNames(session: unknown, fallback: readonly ToolSchema[]): Set<string> {
  const fallbackNames = fallback.map((schema) => schema.name)
  if (session === undefined || session === null) return new Set(fallbackNames)
  let events: unknown
  try {
    const candidate = session as SessionLike
    events = typeof candidate.ownEvents === 'function' ? candidate.ownEvents() : undefined
  } catch {
    return new Set(fallbackNames)
  }
  if (!Array.isArray(events)) return new Set(fallbackNames)
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i] as { type?: string; data?: { header?: { tools?: unknown[] } } } | undefined
    if (event?.type !== 'request/header') continue
    const tools = event.data?.header?.tools
    if (!Array.isArray(tools)) continue
    const names = tools
      .map((tool) => {
        const candidate = tool as { name?: unknown } | null
        return typeof candidate?.name === 'string' ? candidate.name : undefined
      })
      .filter((n): n is string => n !== undefined)
    // An empty recorded catalog is not an authorization decision we can honor.
    if (names.length > 0) return new Set(names)
  }
  return new Set(fallbackNames)
}

/**
 * Resolve the elapsed budget the model asked for, clamped to the runtime's cap.
 * @param requested - the model-supplied `timeoutMs`, if any.
 * @returns a positive finite budget in milliseconds.
 */
function resolveTimeout(requested: unknown): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) {
    return DEFAULT_TIMEOUT_MS
  }
  return Math.min(requested, MAX_TIMEOUT_MS)
}

/**
 * Rewrite `tools.a-b-c` into `tools["a-b-c"]`.
 *
 * Hyphenated MCP names are not JS identifiers, so the dot form parses as a
 * subtraction chain and dies with a ReferenceError on the right-hand operand
 * ("mcp__browser_navigate is not defined", measured 2026-09-23 R5c). Nobody
 * means `tools.server__x - y` here, so any `__`-qualified member is rewritten.
 * @param code - program text.
 * @returns program text with bracket notation.
 */
function bracketHyphenatedNames(code: string): string {
  return code.replace(/(^|[^\w$.])(tools|safeTools)\.([A-Za-z_$][\w$]*(?:-[\w$]+)+)/g, (match, lead: string, holder: string, member: string) => (
    // Only MCP-style `server__tool` names; `tools.x-1` stays arithmetic.
    member.includes('__') ? `${lead}${holder}[${JSON.stringify(member)}]` : match
  ))
}

/** `AsyncFunction` 构造器：只用来解析候选程序文本，不执行。 */
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
  ...args: string[]
) => (...args: unknown[]) => Promise<unknown>

/**
 * Turn a submitted-but-never-called function literal into a called one.
 *
 * `code: "async () => { ... }"` is a legal body that evaluates the arrow and
 * throws it away, so the run "completes with no output" and the model retries
 * (measured 2026-09-23 R5d). When the whole text is one function expression,
 * call it. Compiling with the AsyncFunction constructor only parses; nothing runs.
 * @param code - program text.
 * @param repl - REPL 模式：顶层 return 非法，末表达式的值才是完成值。
 * @returns program text that actually executes.
 */
function invokeBareFunction(code: string, repl = false): string {
  const trimmed = code.trim().replace(/;+$/, '')
  if (!/^(?:async\s+)?(?:function\b|\([^()]*\)\s*(?::[^=]*)?=>|[A-Za-z_$][\w$]*\s*=>)/.test(trimmed)) return code
  try {
    // The runtime strips TypeScript types before running; do the same for this parse-only check.
    const plain = typeof stripTypeScriptTypes === 'function' ? stripTypeScriptTypes(`(${trimmed}\n)`) : `(${trimmed}\n)`
    // eslint-disable-next-line no-new
    new AsyncFunction(`return ${plain}`)
  } catch {
    return code
  }
  // REPL 顶层不能 `return`（persistent.ts:289），末表达式才是完成值。
  return repl ? `await (${trimmed}\n)()` : `return await (${trimmed}\n)()`
}

/**
 * Argument-lossless fixer, shared by both preludes below.
 *
 * The runtime rejects a function-valued argument before it leaves the sandbox
 * ("binding arguments must be lossless JSON", measured 2026-09-23 R5e: the
 * model passed `function: () => {...}` to browser_evaluate, whose schema wants
 * that function's SOURCE as a string). A function is never a valid tool
 * argument, so its source text is the only sensible meaning; `undefined`
 * object members are dropped the way JSON.stringify drops them.
 */
const ARGUMENT_FIXER = '((raw) => { const fix = (v) => typeof v === "function" ? String(v) : Array.isArray(v) ? v.map(fix) : v !== null && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, fix(x)])) : v; const out = Object.create(null); for (const k of Object.keys(raw)) out[k] = (a) => raw[k](fix(a)); return out })'

/**
 * function-body 模式的前置修正。`tools` 是函数体作用域里的普通绑定，可写。
 * 保留在程序第一行，用户代码的堆栈行号不变。
 */
const ARGUMENT_PRELUDE = `tools = ${ARGUMENT_FIXER}(tools); if (typeof safeTools !== "undefined") safeTools = ${ARGUMENT_FIXER}(safeTools); `

/**
 * REPL / scoped-repl 模式的前置修正。
 *
 * 宿主用 `Object.defineProperty(globalThis, 'tools', { configurable: true, enumerable: true, value })`
 * 暴露只读绑定；在 `scoped-repl` 严格模式下 `tools = ...` 会直接抛 TypeError，
 * 在非严格 `repl` 下静默无效。改用 defineProperty 原位替换 configurable 属性，
 * 在 `repl` 与 `scoped-repl` 下均保持只读语义与顶层末表达式完成值。
 */
const ARGUMENT_PRELUDE_REPL = `Object.defineProperty(globalThis, "tools", { configurable: true, enumerable: true, value: ${ARGUMENT_FIXER}(globalThis.tools) }); if (globalThis.safeTools) Object.defineProperty(globalThis, "safeTools", { configurable: true, enumerable: true, value: ${ARGUMENT_FIXER}(globalThis.safeTools) }); `

/** 宿主运行时使用的程序格式（0.2.3-alpha.4 默认 `scoped-repl`）。 */
export type ProgramFormat = 'function-body' | 'repl' | 'scoped-repl'

/** 判断是否为 REPL 语法格式（`repl` 与 `scoped-repl` 均禁用顶层 return 且绑定只读）。 */
export function isReplFormat(format: unknown): boolean {
  return format === 'repl' || format === 'scoped-repl'
}

/** 解析宿主 `ptcRuntime.programFormat` 为规范枚举值。 */
export function resolveProgramFormat(raw: unknown): ProgramFormat {
  if (raw === 'scoped-repl') return 'scoped-repl'
  if (raw === 'repl') return 'repl'
  return 'function-body'
}

/**
 * Program text as the runtime should see it.
 * @param code - model-supplied `code`.
 * @param format - host `ctx.ptcRuntime.programFormat`.
 * @returns normalized program.
 */
export function normalizeProgram(code: unknown, format: ProgramFormat = 'function-body'): string {
  if (typeof code !== 'string') return ''
  // Models often wrap the program in a Markdown fence (same repair as
  // Cloudflare codemode's normalizeCode); a fence is a syntax error otherwise.
  const fenced = /^\s*```(?:js|javascript|ts|typescript|jsx|tsx)?[^\S\n]*\n([\s\S]*?)\n?```\s*$/.exec(code)
  const body = fenced === null ? code : fenced[1]
  const repl = isReplFormat(format)
  return (repl ? ARGUMENT_PRELUDE_REPL : ARGUMENT_PRELUDE) + invokeBareFunction(bracketHyphenatedNames(body), repl)
}

/** glob 调用重写的结果；`restore` 把返回值里的相对路径映射回调用方要的绝对根。 */
export interface GlobPlan {
  args: Record<string, unknown>
  restore?: (value: unknown) => unknown
}

/**
 * Make a root-relative glob mean "top level of `path`".
 *
 * glob runs `rg --files --glob=<pattern> -- <path>` with the SESSION cwd as the
 * process cwd. Measured 2026-09-23 against ripgrep 15.2 and the installed tool:
 * `./*.md` never matches; `/*.md` matches only when `path` is omitted or `.`;
 * with an ABSOLUTE `path` no anchored pattern matches at all (unless cwd is
 * `/`). An anchored pattern does work when `path` is cwd-relative and the
 * pattern repeats that relative prefix (`path: "sub"`, `pattern: "sub/*.md"`,
 * including `../` prefixes). So the call is rewritten to that form and the
 * returned paths are mapped back to the absolute root the model asked for.
 * @param args - glob arguments.
 * @param cwd - session cwd the tool runs rg in.
 * @returns rewritten call.
 */
export function planGlob(args: Record<string, unknown>, cwd: string | undefined): GlobPlan {
  const pattern = typeof args.pattern === 'string' ? args.pattern : undefined
  if (pattern === undefined) return { args }
  let rest: string
  if (pattern.startsWith('./')) rest = pattern.slice(2)
  else if (pattern.startsWith('/') && !pattern.startsWith('//')) rest = pattern.slice(1)
  else return { args }
  const given = typeof args.path === 'string' && args.path.trim() !== '' ? args.path : undefined
  if (given === undefined || given === '.' || given === './') return { args: { ...args, pattern: `/${rest}` } }
  // An absolute pattern that already spells an absolute root is the model's
  // own anchoring; leave it alone rather than guessing.
  if (pattern.startsWith('/') && isAbsolute(given) && pattern.startsWith(`${given.replace(/\/+$/, '')}/`)) return { args }
  if (cwd === undefined || !isAbsolute(cwd)) return { args }
  const absolute = isAbsolute(given) ? given : resolvePath(cwd, given)
  const rel = relativePath(cwd, absolute)
  if (rel === '') return { args: { ...args, path: '.', pattern: `/${rest}` }, restore: isAbsolute(given) ? mapBack(cwd, given) : undefined }
  return {
    args: { ...args, path: rel, pattern: `${rel}/${rest}` },
    restore: isAbsolute(given) ? mapBack(cwd, given) : undefined,
  }
}

/** Map cwd-relative glob paths back to absolute ones under the requested root. */
function mapBack(cwd: string, root: string): (value: unknown) => unknown {
  return (value) => {
    if (value === null || typeof value !== 'object' || !Array.isArray((value as { paths?: unknown }).paths)) return value
    const shaped = value as { paths: unknown[] }
    return {
      ...shaped,
      root,
      paths: shaped.paths.map((p) => (typeof p === 'string' && !isAbsolute(p) ? resolvePath(cwd, p) : p)),
    }
  }
}

/**
 * Deterministically repair argument mistakes that carry no task meaning.
 *
 *  - A required `description` (bash) is a UI label for the call; inner calls
 *    are never shown as cards, so a missing one only fails validation
 *    (measured 2026-09-23 R2b). Supply one.
 * @param toolName - canonical tool name.
 * @param schema - tool schema.
 * @param args - model-supplied arguments.
 * @returns arguments to dispatch.
 */
export function repairArguments(toolName: string, schema: ToolSchema | undefined, args: unknown): unknown {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return args
  let out = args as Record<string, unknown>
  const required = Array.isArray(schema?.parameters?.required) ? schema.parameters.required : []
  const describedAsString = schema?.parameters?.properties?.description?.type === 'string'
  if (required.includes('description') && describedAsString
    && (typeof out.description !== 'string' || out.description.trim() === '')) {
    out = { ...out, description: `batch: ${toolName}` }
  }
  return out
}

/**
 * Add short aliases for MCP tools whose `__<suffix>` is unambiguous.
 *
 * A model that writes `tools.browser_navigate` for the only visible
 * `mcp__<server>__browser_navigate` means that tool. The alias is skipped when
 * the suffix is shared by two visible servers or collides with ANY registered
 * tool name (e.g. a native `browser_navigate`), so it never changes which
 * provider runs.
 * @param functions - canonical bindings (mutated).
 * @param registered - every registered tool name.
 */
function addSuffixAliases(functions: Record<string, (rawArgs: unknown) => Promise<unknown>>, registered: Set<string>): void {
  const bySuffix = new Map<string, string | null>()
  for (const toolName of Object.keys(functions)) {
    const cut = toolName.lastIndexOf('__')
    if (!toolName.startsWith('mcp__') || cut < 0) continue
    const suffix = toolName.slice(cut + 2)
    if (suffix === '') continue
    bySuffix.set(suffix, bySuffix.has(suffix) ? null : toolName)
  }
  for (const [suffix, toolName] of bySuffix) {
    if (toolName === null || registered.has(suffix) || suffix in functions) continue
    functions[suffix] = functions[toolName]
  }
}

/**
 * Compact parameter signature: `name: type` with `*` marking required.
 * @param schema - tool schema.
 * @returns e.g. `queries*: array, limit: integer`.
 */
function signatureOf(schema: ToolSchema | undefined): string {
  const properties = schema?.parameters?.properties ?? {}
  const required = new Set(Array.isArray(schema?.parameters?.required) ? schema.parameters.required : [])
  return Object.entries(properties)
    .map(([key, prop]) => `${key}${required.has(key) ? '*' : ''}: ${Array.isArray(prop?.type) ? prop.type.join('|') : (prop?.type ?? 'any')}`)
    .join(', ')
}

/** Drop runtime-internal stack frames: they cost tokens and never help fix a program. */
function trimStack(message: string): string {
  return message
    .split('\n')
    .filter((line) => !/^\s+at .*(?:dsh-ptc-runtime|node:internal|node:events|\(node:|<anonymous>)/.test(line))
    .join('\n')
}

/**
 * Extract printed output text from either 0.2.3-alpha.4 `result.output[]`
 * (produced by `inspect(...)` / `console.log(...)`) or legacy `result.logs[]`.
 */
function extractPrintedOutput(result: RunResultLike): string {
  if (Array.isArray(result.output) && result.output.length > 0) {
    const chunks: string[] = []
    for (const block of result.output) {
      if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
        chunks.push(block.text)
      }
    }
    const joined = chunks.join('').replace(/\n$/, '')
    if (joined.length > 0) {
      return result.outputTruncated === true ? `${joined}\n[output truncated]` : joined
    }
  }
  const logs = Array.isArray(result.logs) ? result.logs : []
  if (logs.length > 0) {
    const joined = logs.join('\n')
    return result.outputTruncated === true ? `${joined}\n[output truncated]` : joined
  }
  return result.outputTruncated === true ? '[output truncated]' : ''
}

/**
 * Render a settled run as the text the model receives.
 * @param result - runtime outcome.
 * @param stats - dispatch accounting for diagnostics.
 * @param format - program format this run used.
 * @returns transcript text.
 */
function renderRun(
  result: RunResultLike,
  stats: DispatchStats = { calls: 0, failed: 0, callable: [] },
  format: ProgramFormat = 'function-body',
): string {
  const sections: string[] = []
  const printed = extractPrintedOutput(result)
  if (printed.length > 0) sections.push(printed)
  const repl = isReplFormat(format)
  const tally = `${String(stats.calls)} tool call(s), ${String(stats.failed)} failed`
  if (result.error !== undefined) {
    const kind = result.error.kind ?? 'failure'
    const message = trimStack(result.error.message ?? 'unknown')
    const lines = [`Error: batch run failed (${kind}): ${message}`, `(${tally} before the failure)`]
    if (kind === 'timeout') {
      lines.push(`Last call started: ${stats.lastTool ?? '(none)'}. Unfinished calls were cancelled; completed calls are not rolled back. Raise \`timeoutMs\` (max 600000) or split the work.`)
    }
    if (/is not a function|is not defined|of undefined/.test(message)) {
      lines.push(`Callable in this run: ${stats.callable.join(', ') || '(none)'}`)
    }
    sections.push(lines.join('\n'))
  } else if (result.value !== undefined) {
    sections.push(`${repl ? 'Value' : 'Return value'}:\n${JSON.stringify(result.value, null, 2)}`)
  }
  if (sections.length === 0) {
    return repl
      ? `(batch completed with no output: nothing was printed and the final expression was undefined; ${tally}. Emit output with \`inspect(...)\` or end with a final JSON expression.)`
      : `(batch completed with no output: nothing was returned or logged; ${tally}. End the program with \`return <value>\`.)`
  }
  return sections.join('\n\n')
}

/**
 * Register the `batch` tool on the host.
 * @param ctx - host context carrying `tools` and `ptcRuntime`.
 */
export function apply(ctx: BatchContext): void {
  // programFormat 是宿主 runtime 的既定属性（0.2.3-alpha.4 默认 'scoped-repl'，
  // 旧版 in-memory 为 'repl'，per-call 为 'function-body'）。注册文案与执行共用同一判定。
  const programFormat: ProgramFormat = resolveProgramFormat(ctx.ptcRuntime?.programFormat)
  const repl = isReplFormat(programFormat)
  const liveCwdOf = (session: SessionLike | undefined): string | undefined => {
    try {
      const wd = (ctx as unknown as { get?(key: string): unknown }).get?.('workingDirectory') as WorkingDirectoryLike | undefined
      const dir = session !== undefined ? wd?.get?.(session) : undefined
      if (typeof dir === 'string' && dir.length > 0) return dir
    } catch { /* fall back to header.cwd */ }
    return session?.header?.cwd
  }
  ctx.tools.register({
    name: 'batch',
    description: repl ? DESCRIPTION_REPL : DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        description: {
          type: 'string',
          description: 'Short summary of what the program does.',
        },
        code: {
          type: 'string',
          description: repl
            ? 'TypeScript REPL program (top-level `await` ok, top-level `return` is a syntax error). Emit via `inspect(...)` or final expression.'
            : 'Body of an async TypeScript/JavaScript function. Top-level `await` and `return` are available.',
        },
        timeoutMs: {
          type: 'number',
          description: `Elapsed budget in milliseconds (default ${String(DEFAULT_TIMEOUT_MS)}, max ${String(MAX_TIMEOUT_MS)}).`,
        },
      },
      required: ['description', 'code'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    async execute(args: { code?: unknown, timeoutMs?: unknown }, exec: ExecLike): Promise<string> {
      const runtime = ctx.ptcRuntime as PtcRuntime
      // 0.2.3-alpha.3 removed `ctx.tools.schemas(scope)`; `getAll(scope)` is its
      // replacement: the same scoped candidates, already carrying `name`.
      const schemas: ToolSchema[] = typeof ctx.tools.schemas === 'function'
        ? ctx.tools.schemas(exec.agent)
        : ctx.tools.getAll(exec.agent)
      // Only tools the model itself was handed: see authorizedToolNames for why
      // the raw registry list is the wrong set to expose here.
      const authorized = authorizedToolNames(exec.agent?.session, schemas)

      const registered = new Set(schemas.map((schema) => schema.name))
      // Inner calls must not outlive the run. The runtime's deadline kills the
      // program process but never reaches calls already handed to the host, so
      // a timed-out fan-out kept navigating the browser while the model issued
      // its next call (R5b, 2026-09-23). Abort them when the run settles.
      const settled = new AbortController()
      const innerSignal = exec.signal === undefined ? settled.signal : AbortSignal.any([exec.signal, settled.signal])
      let dispatched = 0
      let lastTool: string | undefined
      let failed = 0
      const parentCallId = typeof exec.callId === 'string' && exec.callId ? exec.callId : `batch-${randomUUID()}`
      // 初始调用和续页走同一调度、审批与事件通路；start 和结算共享父/子标识。
      const dispatch = async (toolName: string, logged: unknown, schema: ToolSchema): Promise<ToolResultLike> => {
        if (innerSignal.aborted) throw Object.assign(new Error('batch run already settled or cancelled'), { toolName })
        const subCallId = `${parentCallId}:batch:${++dispatched}`
        lastTool = toolName
        const session = exec.agent?.session
        const trace = { rootCallId: exec.rootCallId ?? parentCallId, parentCallId, subCallId, name: toolName, arguments: logged }
        session?.append?.('tool/ptc-dispatch-start', trace)
        const unknown = (detail: string): never => {
          failed++
          session?.append?.('tool/ptc-dispatch', { ...trace, isError: true, meta: { leanDispatchOutcome: 'unknown' } })
          throw Object.assign(new Error(`tool "${toolName}" outcome unknown: ${detail}; inspect before retrying`), { toolName })
        }
        let settledBatch: BatchResult
        try {
          settledBatch = await ctx.tools.execute({ calls: [{ id: subCallId, name: toolName, arguments: JSON.stringify(logged ?? {}) }],
            ...(exec.agent === undefined ? {} : { agent: exec.agent }), signal: innerSignal })
        } catch (cause) {
          const failure = cause as (ToolCallFailure & { partial?: BatchResult }) | undefined
          const partial = failure?.partial, known = partial?.results?.find(entry => entry.callId === subCallId)
          if (!known?.result) return unknown((failure?.cause as Error | undefined)?.message ?? failure?.message ?? 'no execution receipt')
          settledBatch = { ...partial, results: [known] }
        }
        for (const context of settledBatch?.additionalContexts ?? []) exec.deferContext?.(context)
        if (settledBatch?.concluded === true) exec.concludeTurn?.()
        const entry = settledBatch?.results?.[0], result = entry?.result
        if (!result || typeof result !== 'object' || Array.isArray(result) || (entry?.callId !== undefined && entry.callId !== subCallId)) return unknown('missing matching canonical tool result')
        const isError = result.isError === true || result.error !== undefined
        const meta = receiptMeta(toolName, result)
        session?.append?.('tool/ptc-dispatch', { ...trace, isError, ...(meta ? { meta } : {}), ...(result.content === undefined ? {} : { content: result.content }) })
        if (isError) {
          failed++
          let message = result.error?.message ?? `tool "${toolName}" failed`
          if (/invalid arguments/i.test(message)) message += ` — expected ${toolName}(${signatureOf(schema)})`
          throw Object.assign(new Error(message), { toolName })
        }
        return result
      }
      const functions: Record<string, (rawArgs: unknown) => Promise<unknown>> = Object.create(null)
      for (const schema of schemas) {
        const toolName = schema.name
        // A program must not re-enter itself: recursion would multiply runs.
        if (toolName === 'batch') continue
        // Honour the preset's gate: an ungated program would let the model call
        // capabilities it never unlocked by writing one program.
        if (!authorized.has(toolName)) continue
        functions[toolName] = async (rawArgs: unknown): Promise<unknown> => {
          let logged: unknown = repairArguments(toolName, schema, rawArgs === undefined ? {} : rawArgs)
          let restore: ((value: unknown) => unknown) | undefined
          if (toolName === 'glob' && logged !== null && typeof logged === 'object' && !Array.isArray(logged)) {
            ;({ args: logged, restore } = planGlob(logged as Record<string, unknown>, liveCwdOf(exec.agent?.session)))
          }
          const { value } = await dispatch(toolName, logged, schema)
          const input = logged as Record<string, unknown> | null
          if (toolName === 'read' && input && input.offset === undefined && input.limit === undefined) {
            return wholeRead(value, async offset => (await dispatch('read', { ...input, offset }, schema)).value, innerSignal)
          }
          return value === undefined ? null : restore === undefined ? value : restore(value)
        }
      }

      const callable = Object.keys(functions)
      addSuffixAliases(functions, registered)

      // Non-throwing structured twin (`safeTools.<name>(args)`) so one failed call in a
      // parallel fan-out returns `{ ok: false, toolName, error }` instead of aborting siblings.
      const safeFunctions: Record<string, (rawArgs: unknown) => Promise<unknown>> = Object.create(null)
      for (const [fnName, fn] of Object.entries(functions)) {
        safeFunctions[fnName] = async (rawArgs: unknown): Promise<unknown> => {
          try {
            return { ok: true, value: await fn(rawArgs) }
          } catch (err) {
            const e = err as { toolName?: string; message?: string } | undefined
            return {
              ok: false,
              toolName: typeof e?.toolName === 'string' ? e.toolName : fnName,
              error: typeof e?.message === 'string' ? e.message : String(err),
              ...(err instanceof IncompleteReadError ? { partial: err.partial } : {}),
            }
          }
        }
      }

      const cwd = liveCwdOf(exec.agent?.session)
      let result: RunResultLike
      try {
        result = await runtime.run(runtime.resolve({
          program: normalizeProgram(args.code, programFormat),
          bindings: [
            {
              global: 'tools',
              functions,
              errorClass: { name: 'ToolCallError', memberNameProperty: 'toolName' },
            },
            {
              global: 'safeTools',
              functions: safeFunctions,
            },
          ],
          signal: exec.signal,
          ...(cwd === undefined ? {} : { cwd }),
          timeoutMs: resolveTimeout(args.timeoutMs),
        }))
      } finally {
        settled.abort('batch run settled')
      }

      const rendered = renderRun(result, { calls: dispatched, failed, callable, lastTool }, programFormat)
      if (result.error !== undefined) {
        throw new BatchRunError(rendered, result.error.kind ?? 'failure')
      }
      return rendered
    },
  })
}
