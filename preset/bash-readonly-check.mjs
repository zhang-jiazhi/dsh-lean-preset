/**
 * 20261208-parallel — Conservative fail-closed lexical check deciding whether
 * a `bash` tool call is strictly read-only and therefore safe for DSH's
 * parallel tool-call pool (`isConcurrencySafe`).
 *
 * Security invariant (fail-closed):
 *  - Any unknown command, file redirection (except `/dev/null` and fd dup `2>&1`/`1>&2`),
 *    command or process substitution, heredoc, background `&`, unsafe env prefix
 *    (`LD_PRELOAD`, `GIT_EXTERNAL_DIFF`, `PATH`, ...), script interpreter eval,
 *    test/build runner, or mutating flag returns `false` (exclusive barrier).
 *  - Only provably read-only inspection commands return `true`.
 */
import { scanShell } from './write-guard.mjs?release=20261215-redteam4'

const MAX_COMMAND_CHARS = 4096

/** Commands whose flags/positional arguments cannot mutate files or exec child commands. */
const PURE_READONLY_COMMANDS = new Set([
  'ls', 'pwd', 'cat', 'head', 'tail', 'wc', 'stat', 'file',
  'grep', 'egrep', 'fgrep',
  'cut', 'tr', 'diff', 'cmp', 'comm',
  'readlink', 'realpath', 'dirname', 'basename', 'which', 'type',
  'uname', 'whoami', 'id', 'printenv', 'echo', 'printf',
  'true', 'false', 'test', '[',
  'du', 'df', 'ps', 'lsof', 'jq',
  'shasum', 'sha256sum', 'md5', 'md5sum',
  'nl', 'od', 'hexdump', 'strings', 'nm', 'otool',
  'sw_vers', 'uptime', 'arch', 'nproc', 'host',
  'cd',
])

const SAFE_ENV_PREFIX_VARS = new Set([
  'LC_ALL', 'LC_CTYPE', 'LANG', 'TZ', 'NO_COLOR', 'FORCE_COLOR', 'TERM', 'COLUMNS', 'LINES',
])

const GIT_READONLY_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree',
  'blame', 'describe', 'shortlog', 'cat-file', 'merge-base', 'name-rev',
  'rev-list', 'check-ignore', 'for-each-ref',
])

const VERSION_ONLY_COMMANDS = new Set([
  'node', 'python', 'python3', 'npm', 'pnpm', 'yarn', 'bun', 'git', 'go', 'rustc', 'cargo', 'java', 'javac',
])

const ASSIGNMENT_RE = /^([A-Za-z_][A-Za-z0-9_]*)=/
const executable = (word) => (typeof word === 'string' ? word.split('/').at(-1) : '')

/**
 * Strip unquoted benign fd-duplication tokens (`2>&1`, `1>&2`, `>&1`, `>&2`)
 * and `/dev/null` sink redirects (`2>/dev/null`, `>/dev/null`, `&>/dev/null`)
 * before calling `scanShell`, preventing fd numbers (`2`) from leaking as fake
 * positional args into strict command validators. Never strips inside quotes,
 * never strips when preceded by `>`/`<`, and never touches real file redirects.
 */
function stripBenignFdDup(script) {
  let out = ''
  let quote = null
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      out += ch
      continue
    }
    if (ch === '\\') {
      out += ch + (script[i + 1] ?? '')
      i += 1
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = quote === ch ? null : (quote ?? ch)
      out += ch
      continue
    }
    if (quote === null) {
      const prev = i === 0 ? ' ' : script[i - 1]
      const atBoundary = /\s|[;|&]/.test(prev)
      if (atBoundary) {
        const rest = script.slice(i)
        const m = rest.match(/^(?:[012]?>&[12]|(?:[012]|&)?>>?[ \t]*\/dev\/null)(?=$|\s|[;|&])/)
        if (m) {
          out += ' '
          i += m[0].length - 1
          continue
        }
      }
    }
    out += ch
  }
  return out
}

/** Reject unquoted/double-quoted command substitutions, process substitutions, subshells, or background `&`. */
function hasUnsafeShellSyntax(script) {
  let quote = null
  for (let i = 0; i < script.length; i += 1) {
    const ch = script[i]
    if (quote === "'") {
      if (ch === "'") quote = null
      continue
    }
    if (ch === '\\') { i += 1; continue }
    if (ch === '"' || ch === "'") {
      quote = quote === ch ? null : (quote ?? ch)
      continue
    }
    if (ch === '`') return true
    if (ch === '$' && script[i + 1] === '(') return true
    if (quote === null) {
      if ((ch === '<' || ch === '>') && script[i + 1] === '(') return true
      // Single `&` not part of `&&` (benign `2>&1`/`1>&2` already stripped before scan).
      if (ch === '&') {
        const next = script[i + 1]
        if (next === '&') { i += 1; continue }
        return true
      }
      // Subshell parentheses `( ... )` — fail closed
      if (ch === '(' || ch === ')') return true
    }
  }
  return quote !== null
}

function isReadOnlyFind(args) {
  for (const arg of args) {
    if (/^-(?:delete|exec|execdir|ok|okdir|fls|fprint|fprint0|fprintf)(?:=|$)/.test(arg)) return false
  }
  return true
}

function isSafeSedSubstitution(expr) {
  // Match `[address]s<delim>...<delim>...<delim>[flags]` where flags only allow g/i/I/p/digits.
  const m = expr.match(/^(?:\d+(?:,\d+)?|\$|\/[^/\n]*\/)?\s*s(.)/)
  if (!m) return false
  const delim = m[1]
  if (delim === '\\' || delim === '\n') return false
  let parts = 0
  let i = m[0].length
  let flags = ''
  for (; i < expr.length; i += 1) {
    const ch = expr[i]
    if (ch === '\\') { i += 1; continue }
    if (ch === delim) {
      parts += 1
      if (parts === 2) {
        flags = expr.slice(i + 1).trim()
        break
      }
    }
  }
  if (parts !== 2) return false
  return /^[giIp0-9]*$/.test(flags)
}

function isSafeSedExpression(rawExpr) {
  if (typeof rawExpr !== 'string' || rawExpr.length === 0) return false
  // Split multi-command expressions conservatively on `;` or `\n` (fail closed if any clause isn't whitelisted).
  const clauses = rawExpr.split(/[;\n]/).map(s => s.trim()).filter(Boolean)
  if (clauses.length === 0) return false
  for (const clause of clauses) {
    // Pure line-range print / delete / quit / line-number: e.g. `10,40p`, `1,20!d`, `$p`, `5q`, `=`
    if (/^(?:\d+(?:,(?:\d+|\$|\+\d+))?|\$)?\s*!?\s*[pdqn=]$/.test(clause)) continue
    // Regex-addressed print / delete / quit without write/exec commands: e.g. `/foo/p`, `/a/,/b/p`
    if (/^\/[^/\n]*\/(?:,\/[^/\n]*\/)?\s*!?\s*[pdq]$/.test(clause)) continue
    // Safe substitution with strict flag whitelist (blocks `s|a|b|w file`, `s/a/b/e`, etc.)
    if (isSafeSedSubstitution(clause)) continue
    return false
  }
  return true
}

function isReadOnlySed(args) {
  let sawExpressionFlag = false
  let checkedPositionalExpr = false
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--in-place' || arg.startsWith('--in-place=') || arg === '--follow-symlinks') return false
    if (arg === '-i' || /^-[a-zA-Z]*i/.test(arg)) return false
    if (arg === '-f' || arg === '--file' || arg.startsWith('--file=')) return false
    if (arg === '-e' || arg === '--expression') {
      sawExpressionFlag = true
      if (!isSafeSedExpression(args[i + 1])) return false
      i += 1
      continue
    }
    if (arg.startsWith('--expression=')) {
      sawExpressionFlag = true
      if (!isSafeSedExpression(arg.slice('--expression='.length))) return false
      continue
    }
    if (arg.startsWith('-')) {
      // Allow only common read-only short/long flags (-n, -E, -r, -u, --quiet, --silent, --regexp-extended)
      if (!/^(?:-[nEru]+|--quiet|--silent|--regexp-extended)$/.test(arg)) return false
      continue
    }
    if (!sawExpressionFlag && !checkedPositionalExpr) {
      checkedPositionalExpr = true
      if (!isSafeSedExpression(arg)) return false
    }
  }
  return sawExpressionFlag || checkedPositionalExpr
}

function isReadOnlySort(args) {
  for (const arg of args) {
    if (arg === '-o' || arg === '--output' || arg.startsWith('--output=') || /^-[a-zA-Z]*o/.test(arg)) return false
  }
  return true
}

function isReadOnlyRg(args) {
  for (const arg of args) {
    if (arg === '--pre' || arg.startsWith('--pre=') || arg === '--pre-glob' || arg.startsWith('--pre-glob=')) return false
  }
  return true
}

function isReadOnlyUniq(args) {
  let positionals = 0
  let afterDoubleDash = false
  for (const arg of args) {
    if (!afterDoubleDash && arg === '--') { afterDoubleDash = true; continue }
    if (!afterDoubleDash && arg.startsWith('-')) continue
    positionals += 1
    // Second positional argument to `uniq` is an output file path；glob 展开也可能产生写入参数。
    if (positionals > 1 || /[*?[\]{}]/.test(arg)) return false
  }
  return true
}

function isReadOnlyTree(args) {
  for (const arg of args) {
    if (arg === '-o' || arg === '--output' || arg.startsWith('--output=') || /^-[a-zA-Z]*o/.test(arg)) return false
  }
  return true
}

function isReadOnlyEnv(args) {
  // `env` with any positional command executes that command; allow only bare `env` / `env -0`.
  return args.every(a => a === '-0' || a === '--null')
}

function isReadOnlyDate(args) {
  for (const arg of args) {
    if (arg === '-s' || arg === '--set' || arg.startsWith('--set=')) return false
    if (!arg.startsWith('-') && !arg.startsWith('+')) return false
  }
  return true
}

function isReadOnlyLipo(args) {
  return args.some(a => a === '-info' || a === '-archs' || a === '-detailed_info')
    && !args.some(a => /^-(?:create|thin|extract|remove|replace|output)$/.test(a))
}

function isReadOnlyGit(args) {
  let i = 0
  while (i < args.length && args[i].startsWith('-')) {
    const arg = args[i]
    if (arg === '-C' || arg === '--git-dir' || arg === '--work-tree') { i += 2; continue }
    if (arg === '--no-pager' || arg === '-P' || arg === '--version' || arg === '-v') { i += 1; continue }
    // Any other global flag (e.g. `-c`, `--exec-path`) fails closed.
    return false
  }
  const sub = args[i]
  if (!sub) return args.includes('--version') || args.includes('-v')
  const rest = args.slice(i + 1)
  if (GIT_READONLY_SUBCOMMANDS.has(sub)) {
    return !rest.some(a => a === '--output' || a.startsWith('--output=') || a === '--ext-diff')
  }
  if (sub === 'branch') {
    const forbidden = new Set(['-d', '-D', '-m', '-M', '-c', '-C', '--delete', '--move', '--copy', '--edit-description', '--unset-upstream'])
    for (const a of rest) {
      if (forbidden.has(a) || a.startsWith('--set-upstream') || !a.startsWith('-')) return false
    }
    return true
  }
  if (sub === 'remote') {
    return rest.length === 0 || (rest.length === 1 && (rest[0] === '-v' || rest[0] === '--verbose')) || rest[0] === 'show' || rest[0] === 'get-url'
  }
  if (sub === 'tag') {
    return rest.length === 0 || rest.every(a => a === '-l' || a === '--list' || a === '-n' || a.startsWith('--sort='))
  }
  if (sub === 'config') {
    return rest.some(a => a === '--get' || a === '--get-all' || a === '--list' || a === '-l')
      && !rest.some(a => a === '--unset' || a === '--unset-all' || a === '--add' || a === '--replace-all' || a === '--edit' || a === '-e')
  }
  return false
}

function isReadOnlyHostname(args) {
  return args.length === 0 || (args.length === 1 && /^-[fsiId]$/.test(args[0]))
}

function isReadOnlyCommandBuiltin(args) {
  return args.length >= 2 && (args[0] === '-v' || args[0] === '-V') && args.slice(1).every(a => !a.startsWith('-'))
}

function isReadOnlyPing(args) {
  let hasBoundedCount = false
  let targets = 0
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-c') {
      const n = Number(args[i + 1])
      if (!Number.isSafeInteger(n) || n < 1 || n > 20) return false
      hasBoundedCount = true
      i += 1
      continue
    }
    if (/^-c\d+$/.test(arg)) {
      const n = Number(arg.slice(2))
      if (!Number.isSafeInteger(n) || n < 1 || n > 20) return false
      hasBoundedCount = true
      continue
    }
    if (arg === '-W' || arg === '-t' || arg === '-m') {
      if (!/^\d+(?:\.\d+)?$/.test(args[i + 1] ?? '')) return false
      i += 1
      continue
    }
    if (arg === '-i') {
      const v = Number(args[i + 1])
      if (!Number.isFinite(v) || v < 0.1 || v > 10) return false
      i += 1
      continue
    }
    if (arg === '-s') {
      const v = Number(args[i + 1])
      if (!Number.isSafeInteger(v) || v < 0 || v > 1500) return false
      i += 1
      continue
    }
    if (arg === '-I' || arg === '-S') {
      if (!args[i + 1] || args[i + 1].startsWith('-')) return false
      i += 1
      continue
    }
    if (/^-[nqv46oDO]+$/.test(arg)) continue
    if (arg.startsWith('-')) return false
    targets += 1
    if (targets > 1) return false
  }
  return hasBoundedCount && targets === 1
}

function isReadOnlyArp(args) {
  let positionals = 0
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-i') {
      if (!args[i + 1] || args[i + 1].startsWith('-')) return false
      i += 1
      continue
    }
    if (/^-[anl]+$/.test(arg)) continue
    if (arg.startsWith('-')) return false
    positionals += 1
    if (positionals > 1) return false
  }
  return true
}

function isReadOnlyRoute(args) {
  let i = 0
  while (i < args.length && /^-[nvq46]+$/.test(args[i])) i += 1
  if (i === args.length) return true
  const sub = args[i]
  const rest = args.slice(i + 1)
  if (sub === 'get') {
    let j = 0
    if (rest[j] === '-inet' || rest[j] === '-inet6') j += 1
    const target = rest.slice(j)
    return target.length === 1 && !target[0].startsWith('-')
  }
  if (sub === 'show') {
    return rest.length === 0 || (rest.length === 1 && !rest[0].startsWith('-'))
  }
  return false
}

function isReadOnlyIfconfig(args) {
  if (args.length === 0) return true
  let ifaceCount = 0
  for (const arg of args) {
    if (/^-[aludLvms]+$/.test(arg)) continue
    if (arg.startsWith('-')) return false
    // 超过 1 个位置参数即可修改网卡配置（如 `ifconfig en0 down` / `ifconfig en0 inet ...`）。
    ifaceCount += 1
    if (ifaceCount > 1 || !/^[A-Za-z][A-Za-z0-9_.:-]*$/.test(arg)) return false
  }
  return true
}

function isReadOnlyDig(args) {
  const valueFlags = new Set(['-p', '-t', '-c', '-b', '-q', '-x'])
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg.startsWith('+')) continue
    if (arg.startsWith('@')) continue
    if (valueFlags.has(arg)) {
      if (!args[i + 1] || args[i + 1].startsWith('-')) return false
      i += 1
      continue
    }
    if (/^-[46]+$/.test(arg)) continue
    if (arg.startsWith('-')) return false
  }
  return true
}

function isReadOnlyNc(args) {
  let zeroIo = false
  let hasTimeout = false
  let positionals = 0
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-w' || arg === '-G') {
      const v = Number(args[i + 1])
      if (!Number.isFinite(v) || v <= 0 || v > 30) return false
      hasTimeout = true
      i += 1
      continue
    }
    if (/^-[zvn46u]+$/.test(arg)) {
      if (arg.includes('z')) zeroIo = true
      continue
    }
    if (arg.startsWith('-')) return false
    positionals += 1
    if (positionals > 2) return false
  }
  return zeroIo && hasTimeout && positionals === 2
}

function isReadOnlyNetstat(args) {
  const valueFlags = new Set(['-f', '-p', '-I'])
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (valueFlags.has(arg)) {
      if (!args[i + 1] || args[i + 1].startsWith('-')) return false
      i += 1
      continue
    }
    // 严格拒绝 `-z`（清零计数）与 `-w`/`-c`（持续流式阻塞）。
    if (/^-[anriIpsfgtulvWmbL]+$/.test(arg)) continue
    return false
  }
  return true
}

function isReadOnlyScutil(args) {
  if (args.length === 1) return args[0] === '--dns' || args[0] === '--nwi' || args[0] === '--proxy'
  if (args.length === 2) return (args[0] === '--get' || args[0] === '-r' || args[0] === '--reachability') && !args[1].startsWith('-')
  return false
}

function isReadOnlyNetworksetup(args) {
  if (args.length === 1) return args[0] === '-listallhardwareports' || args[0] === '-listallnetworkservices'
  if (args.length === 2) {
    return /^-(?:getinfo|getdnsservers|getwebproxy|getsecurewebproxy|getsocksfirewallproxy|getairportnetwork)$/.test(args[0])
      && !args[1].startsWith('-')
  }
  return false
}

function isReadOnlySmbutil(args) {
  if (args.length === 0) return false
  const sub = args[0]
  if (sub === 'statshares') {
    return args.slice(1).every((a, idx, arr) => a === '-a' || a === '-f' || (idx > 0 && arr[idx - 1] === '-f' && a === 'json'))
  }
  if (sub === 'lookup' || sub === 'status') {
    return args.length === 2 && !args[1].startsWith('-')
  }
  if (sub === 'view') {
    return args.length === 3 && args[1] === '-N' && /^\/\/[A-Za-z0-9._:-]+$/.test(args[2])
  }
  return false
}

function isReadOnlyNmap(args) {
  let targets = 0
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '-p') {
      if (!/^[0-9,-]+$/.test(args[i + 1] ?? '')) return false
      i += 1
      continue
    }
    if (arg === '--top-ports') {
      const n = Number(args[i + 1])
      if (!Number.isSafeInteger(n) || n < 1 || n > 1000) return false
      i += 1
      continue
    }
    if (arg === '--version-intensity') {
      const n = Number(args[i + 1])
      if (!Number.isSafeInteger(n) || n < 0 || n > 2) return false
      i += 1
      continue
    }
    if (arg === '--host-timeout') {
      if (!/^\d+(?:ms|[sm])?$/.test(args[i + 1] ?? '')) return false
      i += 1
      continue
    }
    if (arg === '--max-retries') {
      const n = Number(args[i + 1])
      if (!Number.isSafeInteger(n) || n < 0 || n > 5) return false
      i += 1
      continue
    }
    // 严格拒绝输出文件 (-o*)、任意脚本执行 (--script/-sC/-A) 与文件列表 (-iL)。
    if (
      arg === '-Pn' || arg === '-n' || arg === '-v' || arg === '-sT' || arg === '-F'
      || arg === '-4' || arg === '-6' || arg === '--open' || arg === '--version-light' || arg === '--reason'
      || /^-T[0-5]$/.test(arg)
    ) continue
    if (arg.startsWith('-')) return false
    targets += 1
    if (targets > 4 || !/^[A-Za-z0-9._:/-]+$/.test(arg)) return false
  }
  return targets >= 1
}

function unwrapTimeoutArgs(args) {
  let i = 0
  while (i < args.length) {
    const arg = args[i]
    if (arg === '--') { i += 1; break }
    if (arg === '--foreground' || arg === '--preserve-status' || arg === '-v' || arg === '--verbose') { i += 1; continue }
    if (arg === '-k' || arg === '-s') {
      if (!args[i + 1]) return undefined
      i += 2
      continue
    }
    if (arg.startsWith('--kill-after=') || arg.startsWith('--signal=')) { i += 1; continue }
    if (arg.startsWith('-')) return undefined
    break
  }
  const duration = args[i]
  if (!duration || !/^\d+(?:\.\d+)?[sm]?$/.test(duration)) return undefined
  const inner = args.slice(i + 1)
  return inner.length > 0 ? inner : undefined
}

function isReadOnlySegment(words, depth = 0) {
  let idx = 0
  while (idx < words.length) {
    const m = ASSIGNMENT_RE.exec(words[idx])
    if (!m) break
    // Reject dangerous env overrides like LD_PRELOAD / DYLD_INSERT_LIBRARIES / GIT_EXTERNAL_DIFF / PATH.
    if (!SAFE_ENV_PREFIX_VARS.has(m[1])) return false
    idx += 1
  }
  if (idx >= words.length) return false
  const cmd = executable(words[idx])
  const args = words.slice(idx + 1)
  if ((cmd === 'timeout' || cmd === 'gtimeout') && depth < 2) {
    const inner = unwrapTimeoutArgs(args)
    return inner !== undefined && isReadOnlySegment(inner, depth + 1)
  }
  if (PURE_READONLY_COMMANDS.has(cmd)) return true
  if (cmd === 'hostname') return isReadOnlyHostname(args)
  if (cmd === 'command') return isReadOnlyCommandBuiltin(args)
  if (cmd === 'ping' || cmd === 'ping6') return isReadOnlyPing(args)
  if (cmd === 'arp') return isReadOnlyArp(args)
  if (cmd === 'route') return isReadOnlyRoute(args)
  if (cmd === 'ifconfig') return isReadOnlyIfconfig(args)
  if (cmd === 'dig') return isReadOnlyDig(args)
  if (cmd === 'nc' || cmd === 'ncat') return isReadOnlyNc(args)
  if (cmd === 'netstat') return isReadOnlyNetstat(args)
  if (cmd === 'scutil') return isReadOnlyScutil(args)
  if (cmd === 'networksetup') return isReadOnlyNetworksetup(args)
  if (cmd === 'smbutil') return isReadOnlySmbutil(args)
  if (cmd === 'nmap') return isReadOnlyNmap(args)
  if (cmd === 'rg') return isReadOnlyRg(args)
  if (cmd === 'uniq') return isReadOnlyUniq(args)
  if (cmd === 'tree') return isReadOnlyTree(args)
  if (cmd === 'env') return isReadOnlyEnv(args)
  if (cmd === 'date') return isReadOnlyDate(args)
  if (cmd === 'lipo') return isReadOnlyLipo(args)
  if (cmd === 'find') return isReadOnlyFind(args)
  if (cmd === 'sed') return isReadOnlySed(args)
  if (cmd === 'sort') return isReadOnlySort(args)
  if (cmd === 'git') return isReadOnlyGit(args)
  if (VERSION_ONLY_COMMANDS.has(cmd)) {
    return args.length === 1 && (args[0] === '--version' || args[0] === '-v' || args[0] === '-V')
  }
  return false
}

/**
 * Pure lexical check: returns `true` ONLY when every segment of `command` is
 * provably read-only with no file redirects, substitutions, unsafe env prefixes, or heredocs.
 */
export function isReadOnlyBashCommand(command) {
  if (typeof command !== 'string') return false
  const trimmed = command.trim()
  if (trimmed.length === 0 || trimmed.length > MAX_COMMAND_CHARS) return false
  const normalized = stripBenignFdDup(trimmed)
  if (hasUnsafeShellSyntax(normalized)) return false
  let parsed
  try {
    parsed = scanShell(normalized)
  } catch {
    return false
  }
  if (!parsed || !Array.isArray(parsed.segments) || parsed.segments.length === 0) return false
  // Allow only `/dev/null`; any real file target fails closed.
  for (const redir of parsed.redirects ?? []) {
    if (redir?.target !== '/dev/null') return false
  }
  for (const seg of parsed.segments) {
    if (Array.isArray(seg.heredocs) && seg.heredocs.length > 0) return false
    if (!Array.isArray(seg.words) || seg.words.length === 0) return false
    if (!isReadOnlySegment(seg.words)) return false
  }
  return true
}

/** Stable function reference for `tool-bootstrap`'s `describeWithHint` (preserves `Object.is` identity). */
export function isReadOnlyBashArgs(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return false
  if (args.run_in_background === true) return false
  if (args.sandbox_permissions !== undefined) return false
  return isReadOnlyBashCommand(args.command)
}
