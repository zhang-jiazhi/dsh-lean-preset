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
import { scanShell } from './write-guard.mjs?release=20261130-opt11-fix1'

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
 * before calling `scanShell` (whose lightweight tokenizer splits on `&`).
 * Never strips inside quotes, never strips when preceded by `>`/`<` (e.g. `>2>&1`),
 * and never touches file redirects (e.g. `2>&1 > out.txt` keeps `> out.txt`).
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
        const m = rest.match(/^([012]?>&[12])(?=$|\s|[;|&])/)
        if (m) {
          out += ' '
          i += m[1].length - 1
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
    // Second positional argument to `uniq` is an output file path!
    if (positionals > 1) return false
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

function isReadOnlySegment(words) {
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
  if (PURE_READONLY_COMMANDS.has(cmd)) return true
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
