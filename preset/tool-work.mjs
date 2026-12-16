import { isReadOnlyBashCommand } from './bash-readonly-check.mjs?release=20261216-netpar'
import { parseArguments } from './session-evidence.mjs?release=20261216-opt13'

const reads = new Set(['read', 'grep', 'glob', 'read_image'])
const exempt = new Set(['run_code', 'subagent', 'subagent_fork', 'ask_user_question', 'exit_plan_mode', 'send_message', 'apply_patch'])

// 原生和程序内共用分类。只认已知的批量形态，保留简单的单工具提醒。
export function singleWork(call) {
  const name = call?.name
  if (!name || exempt.has(name)) return
  if (reads.has(name)) return 'read'
  const args = parseArguments(call.arguments)
  if (name === 'bash' && isReadOnlyBashCommand(args?.command)) return 'read'
  const batch = name === 'tool_gateway' ? [args?.calls, args?.names]
    : name === 'multi_edit' ? [args?.edits] : name === 'web_search' ? [args?.queries] : []
  if (!batch.some(rows => Array.isArray(rows) && rows.length > 1)) return 'single'
}

// 只把无加工的直接转发列为候选。未知程序、循环、结果筛选和聚合均不推测为低效。
export function directWrapper(code, child) {
  if (!child || child.name === 'todo_write' || typeof code !== 'string' || code.length > 8192) return false
  const source = code.trim().replace(/;$/, '').trim()
  const call = source.startsWith('inspect(') && source.endsWith(')') ? source.slice(8, -1).trim() : source
  const prefix = `await tools.${child.name}(`
  if (!call.startsWith(prefix) || !call.endsWith(')')) return false
  const input = call.slice(prefix.length, -1)
  return !/[();`]/.test(input)
}

