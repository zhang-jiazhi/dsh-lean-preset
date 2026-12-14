const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
/** 只投影账本需要的原生凭据：不复制 stdout、文件正文、diff 内容或任意 provider metadata。 */
export function receiptMeta(name, result) {
    const meta = record(result.meta), value = record(result.value);
    if (name === 'bash') {
        const b = record(meta?.leanBash) ?? value;
        if (b?.kind === 'foreground')
            return { leanBash: { kind: b.kind, timedOut: b.timedOut === true, exitCode: Number.isSafeInteger(b.exitCode) ? b.exitCode : null } };
        if (b?.kind === 'background' || b?.kind === 'promoted')
            return { leanBash: { kind: b.kind } };
    }
    if (name === 'apply_patch') {
        const patch = record(meta?.leanPatch), paths = new Set();
        const add = (p) => { if (typeof p === 'string' && p.length > 0)
            paths.add(p); };
        if (Array.isArray(patch?.paths))
            patch.paths.forEach(add);
        else if (value?.phase === 'commit' && Array.isArray(value.operations)) {
            for (const op of value.operations)
                if ((op?.status === 'completed' || op?.status === 'failed') && Array.isArray(op.changes)) {
                    for (const change of op.changes)
                        if (change && !(typeof change.before === 'string' && change.before === change.after))
                            add(change.path);
                }
        }
        else if (meta?.stopped !== false && Array.isArray(meta?.diffs)) {
            for (const h of meta.diffs)
                add(h?.path);
        }
        else
            return typeof meta?.stopped === 'boolean' ? { stopped: meta.stopped } : undefined;
        return { leanPatch: { paths: [...paths] }, ...(typeof meta?.stopped === 'boolean' ? { stopped: meta.stopped } : {}) };
    }
    if (['read', 'read_image', 'write', 'edit', 'multi_edit'].includes(name)) {
        const path = meta?.path ?? value?.path;
        const unchanged = meta?.changed === false || ((name === 'edit' || meta?.operation === 'update') && Array.isArray(meta?.diffs) && meta.diffs.length === 0);
        return typeof path === 'string' || unchanged ? { ...(typeof path === 'string' ? { path } : {}), ...(unchanged ? { changed: false } : {}) } : undefined;
    }
}
const MAX_BYTES = 8 * 1024 * 1024, MAX_EXTRA_PAGES = 168;
export class IncompleteReadError extends Error {
    partial;
    toolName = 'read';
    constructor(message, partial) {
        super(message);
        this.partial = partial;
    }
}
/** 只用于无 offset/limit 的整读。普通错误抛出并附已验证的连续前缀；预算截断显式返回下一行。 */
export async function wholeRead(first, fetchPage, signal) {
    const source = record(first), total = source?.totalLines;
    const lines = [];
    let offset = 1, bytes = 0, extra = 0, page = source;
    const partial = (stopReason) => ({ ...(typeof source?.path === 'string' ? { path: source.path } : {}), offset: 1,
        ...(typeof total === 'number' && Number.isSafeInteger(total) && total >= 0 ? { totalLines: total } : {}),
        lines, complete: false, truncated: true, stopReason, nextOffset: stopReason === 'source_changed' ? 1 : offset });
    const fail = (reason, detail) => {
        throw new IncompleteReadError(`read incomplete at line ${offset} (${reason}): ${detail}`, partial(reason));
    };
    if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0)
        return fail('invalid_page', 'missing or invalid totalLines');
    for (;;) {
        if (signal.aborted)
            return fail('aborted', 'read cancelled');
        if (!page || !Array.isArray(page.lines))
            return fail('invalid_page', 'missing lines');
        if (page.totalLines !== total || page.path !== source?.path || page.version !== source?.version)
            return fail('source_changed', 'source changed; restart from line 1');
        if (page.offset !== undefined && page.offset !== offset)
            return fail('invalid_page', 'unexpected page offset');
        if (!page.lines.length && offset <= total)
            return fail('no_progress', 'empty page before end of file');
        for (const line of page.lines) {
            if (line?.number !== offset || typeof line.text !== 'string' || offset > total)
                return fail('invalid_page', 'invalid or non-contiguous line');
            const size = Buffer.byteLength(line.text, 'utf8') + 1;
            if (bytes + size > MAX_BYTES)
                return partial('byte_limit');
            lines.push({ number: offset, text: line.text });
            bytes += size;
            offset++;
        }
        if (signal.aborted)
            return fail('aborted', 'read cancelled');
        if (offset > total)
            return extra === 0 ? first : { ...source, lines };
        if (bytes >= MAX_BYTES)
            return partial('byte_limit');
        if (extra >= MAX_EXTRA_PAGES)
            return partial('page_limit');
        extra++;
        try {
            page = record(await fetchPage(offset));
        }
        catch (error) {
            return fail(signal.aborted ? 'aborted' : 'page_error', error instanceof Error ? error.message : String(error));
        }
    }
}
