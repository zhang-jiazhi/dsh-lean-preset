import { isAbsolute, join } from 'node:path'
import { isReadOnlyBashArgs } from './bash-readonly-check.mjs?release=20261213-redteam2'
import { scanShell } from './write-guard.mjs?release=20261213-redteam2'

const WORD = /'[^'\r\n]*'|"[^"\x60$\\\r\n]*"|&&|[^\s'"\x60$\\~*?{}\[\]#!<>&();|]+/y
const TEXT = /(?:^|\/)(?:README|AGENTS|Makefile|Dockerfile)$|\.(?:md|txt|log|js|mjs|cjs|jsx|ts|tsx|json|yaml|yml|toml|ini|go|rs|py|sh|c|cpp|h|hpp|java|kt|lua|rb|xml|csv|css|html|sql)$/i
const safePath = path => typeof path === 'string' && path.length > 0 && !/^[-~]/.test(path)
  && !/[\x00-\x1f]/.test(path) && !path.split('/').includes('..')

// 只识别单命令或字面量绝对路径 cd && 单命令；不解释展开、管道、重定向或转义。
function literalWords(command) {
  if (/[\r\n\x00]/.test(command)) return undefined
  const text = command.trim(), words = []
  let pos = 0
  while (pos < text.length) {
    WORD.lastIndex = pos
    const match = WORD.exec(text)
    if (!match) return undefined
    const raw = match[0]
    words.push({ raw, value: /^['"]/.test(raw) ? raw.slice(1, -1) : raw })
    pos = WORD.lastIndex
    if (pos < text.length && !/[ \t]/.test(text[pos])) return undefined
    while (pos < text.length && /[ \t]/.test(text[pos])) pos++
  }
  return words
}

function literalRoute({ command, workdir }) {
  const words = literalWords(command)
  if (!words?.length) return undefined
  if (workdir !== undefined && workdir !== '.' && (!safePath(workdir) || !isAbsolute(workdir))) return undefined
  let base = workdir
  if (words[0].raw === 'cd' && words[2]?.raw === '&&') {
    base = words[1].value
    if (!safePath(base) || !isAbsolute(base)) return undefined
    words.splice(0, 3)
  }
  if (words.some(word => word.raw === '&&')) return undefined
  const [cmd, ...args] = words.map(word => word.value)
  const file = args.at(-1)
  if (!safePath(file) || !TEXT.test(file)) return undefined
  const path = isAbsolute(file) || base === undefined || base === '.' ? file : join(base, file)
  if (cmd === 'cat' && args.length === 1) return { tool: 'read', input: { file_path: path } }
  if (cmd === 'head') {
    const number = args.length === 3 && args[0] === '-n' ? args[1]
      : args.length === 2 ? /^-(?:n)?(\d+)$/.exec(args[0])?.[1] : args.length === 1 ? '10' : undefined
    if (/^\d+$/.test(number) && +number >= 1 && +number <= 2000) {
      return { tool: 'read', input: { file_path: path, offset: 1, limit: +number } }
    }
  }
  if (cmd === 'sed' && args.length === 3 && args[0] === '-n') {
    const m = /^([1-9]\d{0,7})(?:,([1-9]\d{0,7}))?p$/.exec(args[1])
    if (m) {
      const offset = +m[1], limit = +(m[2] ?? m[1]) - offset + 1
      if (limit >= 1 && limit <= 2000) return { tool: 'read', input: { file_path: path, offset, limit } }
    }
  }
  if (cmd === 'rg') {
    if (args[0] === '-n') args.shift()
    if (args[0] === '--') args.shift()
    if (args.length === 2 && args[0] && !args[0].startsWith('-')) return { tool: 'grep', input: { pattern: args[0], path } }
  }
  return undefined
}

const INSPECTION = /^(?:cd|cat|head|tail|sed|nl|rg|grep|egrep|fgrep|ls|find|tree|sort|uniq|wc|cut|echo|printf)$/

export function planNativeBashInspection(args) {
  if (!isReadOnlyBashArgs(args)) return undefined
  const direct = literalRoute(args)
  if (direct !== undefined) return direct
  // 复杂纯读只给下一次建议，不改写本次 Shell 的匹配、排序或截断语义。
  const names = scanShell(args.command).segments.map(({ words }) => words[0]?.split('/').at(-1))
  if (!names.length || !names.every(name => INSPECTION.test(name))) return undefined
  if (names.some(name => /^(?:rg|grep|egrep|fgrep)$/.test(name))) return { tool: 'grep' }
  if (names.some(name => /^(?:ls|find|tree)$/.test(name))) return { tool: 'glob' }
  if (names.some(name => /^(?:cat|head|tail|sed|nl)$/.test(name))) return { tool: 'read' }
  return undefined
}
