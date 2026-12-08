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
import type { Context } from '@deepseek-ai/cordis';
/** Stable cordis plugin name. */
export declare const name = "lean-batch";
/**
 * `ptcRuntime` is an injected dependency, not a hard mount requirement: on a
 * deployment that composes no PTC runtime this plugin stays pending, so the
 * hosting preset is never taken down by the missing service.
 */
export declare const inject: string[];
/** 工具 schema 里本插件真正读到的那部分。 */
export interface ToolSchema {
    name: string;
    parameters?: {
        type?: unknown;
        required?: string[];
        properties?: Record<string, {
            type?: unknown;
        }>;
    };
}
/** 会话页头：本插件只读 `cwd`。 */
interface HeaderLike {
    cwd?: string;
}
/** 调用方会话：只用到事件流读取与追加。 */
interface SessionLike {
    ownEvents?(): unknown;
    append?(type: string, data: unknown): void;
    header?: HeaderLike;
}
/** 调用方 agent：只用到其会话。 */
export interface AgentLike {
    session?: SessionLike;
}
/** 子调用结果。 */
interface ToolResultLike {
    isError?: boolean;
    error?: {
        message?: string;
    };
    content?: unknown[];
    value?: unknown;
}
/** 宿主批量执行器的回包。 */
interface BatchResult {
    additionalContexts?: unknown[];
    concluded?: boolean;
    results?: Array<{
        result?: ToolResultLike;
    }>;
}
/** `ctx.tools` 中本插件用到的表面。 */
export interface ToolsService {
    schemas?(scope?: unknown): ToolSchema[];
    getAll(scope?: unknown): ToolSchema[];
    register(definition: unknown): void;
    execute(request: unknown): Promise<BatchResult>;
}
/** 一次 PTC 运行的结果。 */
interface RunResultLike {
    logs?: string[];
    value?: unknown;
    error?: {
        kind?: string;
        message?: string;
    };
}
/** `ctx.ptcRuntime` 中本插件用到的表面。 */
export interface PtcRuntime {
    programFormat?: string;
    run(request: unknown): Promise<RunResultLike>;
    resolve(request: unknown): unknown;
}
/** 本插件运行所需的宿主上下文。 */
export type BatchContext = Context & {
    tools: ToolsService;
    ptcRuntime?: PtcRuntime;
};
/** 宿主运行时使用的程序格式。 */
export type ProgramFormat = 'function-body' | 'repl';
/**
 * Program text as the runtime should see it.
 * @param code - model-supplied `code`.
 * @param format - host `ctx.ptcRuntime.programFormat`.
 * @returns normalized program.
 */
export declare function normalizeProgram(code: unknown, format?: ProgramFormat): string;
/** glob 调用重写的结果；`restore` 把返回值里的相对路径映射回调用方要的绝对根。 */
export interface GlobPlan {
    args: Record<string, unknown>;
    restore?: (value: unknown) => unknown;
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
export declare function planGlob(args: Record<string, unknown>, cwd: string | undefined): GlobPlan;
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
export declare function repairArguments(toolName: string, schema: ToolSchema | undefined, args: unknown): unknown;
/**
 * Register the `batch` tool on the host.
 * @param ctx - host context carrying `tools` and `ptcRuntime`.
 */
export declare function apply(ctx: BatchContext): void;
export {};
