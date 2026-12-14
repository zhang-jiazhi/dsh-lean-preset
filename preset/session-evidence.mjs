import path from 'node:path'
import { commandStatus } from './bash-command-outcome.mjs?release=20261214-redteam3'

const reads = new Set(['read', 'read_image'])
const writes = new Set(['edit', 'multi_edit', 'write'])
const smallTalk = /^(?:你好呀?|您好|嗨|继续吧?|好的?|收到|谢谢|hi|hello|hey|ok(?:ay)?|thanks|continue|go ahead)[\s.!。！]*$/iu

export function humanDirection(data) {
  const m = data?.message ?? data
  if ([data?.source?.kind, m?.source?.kind].some(k => k !== undefined && k !== 'user') || (m?.role && m.role !== 'user')) return ''
  if (!Array.isArray(m?.content)) return ''
  const text = m.content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n').trim()
  return text.startsWith('<system-reminder>') || smallTalk.test(text) ? '' : text
}

export function parseArguments(raw) {
  let value = raw
  if (typeof raw === 'string') { try { value = JSON.parse(raw) } catch { return undefined } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

export function pathsOfCall(name, raw) {
  const args = parseArguments(raw)
  const file = typeof args?.file_path === 'string' && args.file_path ? [args.file_path] : []
  if (name === 'apply_patch' && typeof args?.input === 'string') {
    const modified = []
    for (const pattern of [/^\*\*\* (?:Update|Add|Delete) File: (.+?)\s*$/gm, /^\*\*\* Move to: (.+?)\s*$/gm]) {
      for (const match of args.input.matchAll(pattern)) modified.push(match[1])
    }
    return { read: [], modified }
  }
  return { read: reads.has(name) ? file : [], modified: writes.has(name) ? file : [] }
}

export const failedResult = d => d?.isError === true || d?.error !== undefined || d?.message?.isError === true || d?.meta?.isError === true
export const callIdOf = d => d?.message?.toolCallId ?? d?.message?.source?.callId ?? d?.toolCallId ?? d?.callId
const flavour = (p, cwd) => /^[A-Za-z]:[\\/]|^\\\\/.test(cwd || p) ? path.win32 : path.posix
export function evidencePath(p, cwd) {
  if (typeof p !== 'string' || !p.trim() || /[\u0000-\u001f]/.test(p)) return ''
  const fs = flavour(p, cwd)
  return cwd && !p.startsWith('~') ? fs.resolve(cwd, p) : fs.normalize(p)
}
export function inWorkspace(p, cwd) {
  if (!p || !cwd || p.startsWith('~')) return ''
  const fs = flavour(p, cwd)
  if (!fs.isAbsolute(p) || !fs.isAbsolute(cwd)) return ''
  const rel = fs.relative(cwd, p)
  return !rel || rel === '..' || rel.startsWith(`..${fs.sep}`) || fs.isAbsolute(rel) ? '' : rel.split(fs.sep).join('/')
}

// 只把简单、可辨认的验证命令用于时效提醒，不把任意脚本或组合命令猜成测试。
export const isCheck = cmd => typeof cmd === 'string' && !/[\n\r;&|<>`$()]/.test(cmd) && /^(?:npm (?:run )?(?:test|build|lint|typecheck)|(?:pnpm|yarn|bun) (?:run )?(?:test|build|lint|typecheck)|(?:node --test|pytest|python3? -m pytest|cargo (?:test|check)|go test))(?=\s|$)/u.test(cmd.trim())
export const freshEvidence = () => ({ cwd: undefined, host: null, goal: '', pending: new Map(), nested: new Map(), revision: 0, check: null })
export function tagHostPath(canonical, host) {
  if (!canonical) return ''
  return host ? `[host:${host}] ${canonical}` : canonical
}
export function splitHostPath(value) {
  if (typeof value !== 'string') return { host: null, path: '' }
  const m = /^\[host:([^\]]+)\] ([\s\S]+)$/.exec(value)
  return m ? { host: m[1], path: m[2] } : { host: null, path: value }
}
export const staleCheck = s => s.check?.status === 'ok' && s.check.revision < s.revision

export const receiptCommandStatus = d => d?.meta?.leanDispatchOutcome === 'unknown' ? 'unknown' : commandStatus(failedResult(d), d?.meta?.leanBash)

// PTC 轨迹不进模型消息。先校验父/子 ID 和工具名，再映射到同一套结算逻辑；只保留本轮的去重键。
export function evidenceEvent(s, event) {
  const start = event?.type === 'tool/ptc-dispatch-start'
  if (!start && event?.type !== 'tool/ptc-dispatch') return event
  const d = event.data ?? {}, { name, parentCallId, subCallId } = d
  if (!(reads.has(name) || writes.has(name) || ['apply_patch','bash','todo_write'].includes(name))) return
  if (typeof parentCallId !== 'string' || !parentCallId || typeof subCallId !== 'string' || !subCallId) return
  const callId = `ptc:${JSON.stringify([parentCallId,subCallId])}`
  if (start) {
    if (s.nested.has(callId)) return
    s.nested.set(callId, name)
    return { type: 'tool/call', nested: true, data: { callId, name, arguments: d.arguments } }
  }
  if (s.nested.get(callId) !== name || typeof d.isError !== 'boolean') return
  s.nested.set(callId, null)
  return { type: 'tool/result', nested: true, data: { callId, isError: d.isError, error: d.error, meta: d.meta } }
}

// 只折叠宿主的持久事件；assistant/message 中展示的工具参数是意图，不是执行收据。
export function foldEvidence(s, event, initialCwd) {
  event = evidenceEvent(s, event)
  if (!event) return
  s.cwd ??= initialCwd
  const d = event?.data ?? {}, type = event?.type
  if (type === 'workspace-root/change') {
    const nextHost = typeof d.host?.id === 'string' && d.host.id.length > 0 ? d.host.id : null
    const nextCwd = (nextHost !== null && typeof d.host?.cwd === 'string' && d.host.cwd.length > 0 ? d.host.cwd : d.cwd) ?? initialCwd
    s.host = nextHost
    s.cwd = nextCwd
    s.check = null
    return
  }
  if (type === 'goal/change' && d.kind === type && d.version === 1) {
    s.goal = d.operation !== 'clear' && d.goal?.phase === 'active' && typeof d.goal.objective === 'string' ? d.goal.objective.slice(0, 480) : ''
    return
  }
  if (type === 'turn/end') { s.pending.clear(); s.nested.clear(); return }
  if (type === 'tool/call') {
    const { name, callId } = d
    if (typeof callId !== 'string' || !callId || !(reads.has(name) || writes.has(name) || name === 'apply_patch' || name === 'bash')) return
    const args = parseArguments(d.arguments)
    if (name === 'bash' && !isCheck(args?.command)) return
    const { read, modified } = pathsOfCall(name, args)
    const request = { name, cwd: s.cwd, host: s.host ?? null, read, modified, revision: s.revision }
    if (name === 'bash') s.check = { id: callId, cmd: args.command.trim().slice(0, 100), revision: s.revision, status: 'pending' }
    s.pending.set(callId, request)
    return
  }
  if (type !== 'tool/result') return
  const id = callIdOf(d), request = s.pending.get(id)
  if (!request) return
  s.pending.delete(id)
  const failed = failedResult(d), meta = d.meta ?? {}, { name, cwd, host = null } = request
  const success = !failed && (d.isError === false || d.message?.isError === false || d.message?.role === 'tool')
  if (name === 'bash') {
    if (s.check?.id === id) s.check.status = receiptCommandStatus(d)
    return
  }
  let modified = []
  if (name === 'apply_patch') {
    // 老回执缺少新建文件的 diff；仅在宿主明确报告全部提交时才使用请求路径。
    if (Array.isArray(meta.leanPatch?.paths)) modified = meta.leanPatch.paths
    else if (success && meta.stopped === false) modified = request.modified
    else if (Array.isArray(meta.diffs)) modified = meta.diffs.map(h => h?.path)
  } else if (writes.has(name) && success && meta.changed !== false && !((name === 'edit' || meta.operation === 'update') && Array.isArray(meta.diffs) && !meta.diffs.length)) {
    modified = typeof meta.path === 'string' ? [meta.path] : request.modified
  }
  const canonical = paths => [...new Set(paths.map(p => tagHostPath(evidencePath(p, cwd), host)).filter(Boolean))]
  const changes = canonical(modified)
  if (changes.length) s.revision++
  const read = reads.has(name) && success ? canonical(typeof meta.path === 'string' ? [meta.path] : request.read) : []
  return { id, name, cwd, host, read, changes, attempted: canonical(request.modified), revision: request.revision, nested: event.nested === true }
}

// 仅保存真正已知落盘的路径，不保存文件正文。stopped 的补丁也可能已有部分效果。
const patchOutputs = new WeakMap()
export function withPatchEffects(output) {
  if (!output || typeof output.render !== 'function') return output
  if (!patchOutputs.has(output)) patchOutputs.set(output, { ...output, presentationMeta(args, value) {
    const original = output.presentationMeta?.(args, value) ?? {}
    if (value?.phase !== 'commit' || !Array.isArray(value.operations)) return original
    const paths = new Set()
    for (const op of value.operations) if (op.status === 'completed' || op.status === 'failed') {
      for (const change of op.changes ?? []) if (typeof change.path === 'string' && !(typeof change.before === 'string' && change.before === change.after)) paths.add(change.path)
    }
    return { ...original, leanPatch: { paths: [...paths] } }
  } })
  return patchOutputs.get(output)
}
