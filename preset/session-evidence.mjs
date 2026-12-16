import path from 'node:path'
import { commandStatus } from './bash-command-outcome.mjs?release=20261216-redteam5'
import { isReadOnlyBashCommand } from './bash-readonly-check.mjs?release=20261216-netpar'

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

// 单独核验每个简单命令。无法确认的脚本只产生可能写入的证据。
const simpleCheck = cmd => typeof cmd === 'string' && !/[\n\r;&|<>`$()]/.test(cmd) && /^(?:npm (?:run )?(?:test|build|lint|typecheck)|(?:pnpm|yarn|bun) (?:run )?(?:test|build|lint|typecheck)|(?:node --test|pytest|python3? -m pytest|cargo (?:test|check)|go test))(?=\s|$)/u.test(cmd.trim())
export const isCheck = cmd => typeof cmd === 'string' && cmd.split('&&').every(simpleCheck)
export const freshEvidence = () => ({
  cwd: undefined, host: null, goal: '', pending: new Map(), nested: new Map(),
  revision: 0, check: null, checks: new Map(),
})

function startCheck(s, id, args) {
  const cwd = evidencePath(args.workdir || '.', s.cwd)
  const check = { id, cwd, cmd: args.command.trim().slice(0, 100), revision: s.revision, status: 'pending' }
  s.checks.delete(cwd)
  s.checks.set(cwd, check)
  if (s.checks.size > 16) s.checks.delete(s.checks.keys().next().value)
  s.check = check
  return check
}

// revision 继续使可能失效的工作集保守过期。只有路径匹配的写入回执才能断言检查后文件有改动。
function changed(s, cwd, paths) {
  s.revision++
  for (const check of s.checks.values()) {
    const scope = check.cwd
    if (paths?.length) {
      if (!scope || scope === '.' || paths.some(p => inWorkspace(splitHostPath(p).path, scope))) check.change = 'confirmed'
    } else if (!scope || !cwd || scope === cwd || inWorkspace(cwd, scope) || inWorkspace(scope, cwd)) {
      check.change ??= 'possible'
    }
  }
}

const confirmed = check => check.status === 'ok' && check.change === 'confirmed'
function selectCheck(s) {
  const checks = [...s.checks.values()]
  s.check = checks.findLast(confirmed) ?? checks.at(-1) ?? null
}
export function tagHostPath(canonical, host) {
  if (!canonical) return ''
  return host ? `[host:${host}] ${canonical}` : canonical
}
export function splitHostPath(value) {
  if (typeof value !== 'string') return { host: null, path: '' }
  const m = /^\[host:([^\]]+)\] ([\s\S]+)$/.exec(value)
  return m ? { host: m[1], path: m[2] } : { host: null, path: value }
}
export const staleCheck = s => s.check?.status === 'ok' && s.check.change !== undefined
export const confirmedStale = s => !!s.check && confirmed(s.check)

export const receiptCommandStatus = d => d?.meta?.leanDispatchOutcome === 'unknown' ? 'unknown' : commandStatus(failedResult(d), d?.meta?.leanBash)

// PTC 轨迹不进模型消息。先校验父/子 ID 和工具名，再映射到同一套结算逻辑；只保留本轮的去重键。
export function evidenceEvent(s, event) {
  const start = event?.type === 'tool/ptc-dispatch-start'
  if (!start && event?.type !== 'tool/ptc-dispatch') return event
  const d = event.data ?? {}, { name, parentCallId, subCallId } = d
  if (!(reads.has(name) || writes.has(name) || ['apply_patch','bash','todo_write','ssh'].includes(name))) return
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
    s.checks.clear()
    return
  }
  if (type === 'goal/change' && d.kind === type && d.version === 1) {
    s.goal = d.operation !== 'clear' && d.goal?.phase === 'active' && typeof d.goal.objective === 'string' ? d.goal.objective.slice(0, 480) : ''
    return
  }
  if (type === 'turn/end') { s.pending.clear(); s.nested.clear(); return }
  if (type === 'tool/call') {
    const { name, callId } = d
    if (typeof callId !== 'string' || !callId || !(reads.has(name) || writes.has(name) || name === 'apply_patch' || name === 'bash' || name === 'ssh')) return
    const args = parseArguments(d.arguments)
    const checkCommand = name === 'bash' && isCheck(args?.command)
    // 检查与查询不直接推进修改计数。
    if (name === 'bash') {
      if (!checkCommand && isReadOnlyBashCommand(args?.command)) return
    } else if (name === 'ssh' && args?.shell !== 'powershell' && isReadOnlyBashCommand(args?.script)) return
    const { read, modified } = pathsOfCall(name, args)
    const request = {
      name, cwd: s.cwd, host: s.host ?? null, read, modified, revision: s.revision,
      mutates: name === 'bash' ? !checkCommand : name === 'ssh',
      targetHost: name === 'ssh' && typeof args?.host === 'string' ? args.host.trim() : undefined,
    }
    if (checkCommand) request.check = startCheck(s, callId, args)
    if (name === 'bash') request.workdir = evidencePath(args?.workdir || '.', s.cwd)
    s.pending.set(callId, request)
    return
  }
  if (type !== 'tool/result') return
  const id = callIdOf(d), request = s.pending.get(id)
  if (!request) {
    // 透明分流到原生 read 的只读 Bash 不进 s.pending，但通过结构化 leanNativeRead 元信息回填读证据与压缩工作集。
    const routedPath = d.meta?.leanNativeRead?.path
    const failed = failedResult(d)
    const ok = !failed && (d.isError === false || d.message?.isError === false || d.message?.role === 'tool')
    if (typeof routedPath === 'string' && routedPath && ok) {
      const host = s.host ?? null
      const canonical = [tagHostPath(evidencePath(routedPath, s.cwd), host)].filter(Boolean)
      if (canonical.length) {
        return { id, name: 'read', cwd: s.cwd, host, read: canonical, changes: [], attempted: [], revision: s.revision, nested: event.nested === true }
      }
    }
    return
  }
  s.pending.delete(id)
  const failed = failedResult(d), meta = d.meta ?? {}, { name, cwd, host = null } = request
  const success = !failed && (d.isError === false || d.message?.isError === false || d.message?.role === 'tool')
  if (name === 'bash') {
    const status = receiptCommandStatus(d)
    if (request.check) request.check.status = status
    if (status === 'ok' && request.mutates && !meta.leanNativeRead) changed(s, request.workdir)
    selectCheck(s)
    return
  }
  if (name === 'ssh') {
    const sshMeta = meta.leanSsh
    const sshOk = success && sshMeta && sshMeta.exitCode === 0 && !sshMeta.timedOut && !sshMeta.aborted && !sshMeta.signal
    const targetHost = (typeof sshMeta?.host === 'string' && sshMeta.host) || request.targetHost
    if (sshOk && request.mutates && host !== null && targetHost === host) changed(s, cwd)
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
  if (changes.length) {
    changed(s, cwd, changes)
    selectCheck(s)
  }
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
