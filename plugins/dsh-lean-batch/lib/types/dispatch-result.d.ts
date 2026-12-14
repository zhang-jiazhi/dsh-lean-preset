/** 只投影账本需要的原生凭据：不复制 stdout、文件正文、diff 内容或任意 provider metadata。 */
export declare function receiptMeta(name: string, result: {
    meta?: unknown;
    value?: unknown;
}): Record<string, unknown> | undefined;
export declare class IncompleteReadError extends Error {
    readonly partial: Record<string, unknown>;
    readonly toolName = "read";
    constructor(message: string, partial: Record<string, unknown>);
}
/** 只用于无 offset/limit 的整读。普通错误抛出并附已验证的连续前缀；预算截断显式返回下一行。 */
export declare function wholeRead(first: unknown, fetchPage: (offset: number) => Promise<unknown>, signal: AbortSignal): Promise<unknown>;
