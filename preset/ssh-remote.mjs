/**
 * ssh-remote — one model-facing `ssh` tool for "run this whole script on that host".
 *
 * WHY (borrowed from Antigravity's run_command pattern):
 *   In a 137-hour Antigravity session (`d4fc4dd9`) only 1,448 `run_command`
 *   calls carried 189 remote builds — because one call shipped the entire
 *   tar/scp/vcvars/cmake/ctest pipeline as a single script (median command
 *   length 4.6 KB). The same work in DSH cost 3,316 `bash` calls, most of them
 *   one-line probes whose only job was rebuilding argv for the next hop.
 *
 *   The mechanism that makes a 5 KB script safe is **stdin**, not quoting:
 *   the script never passes through a shell on the local side, and never
 *   through argv on the remote side. So we always send the body as stdin
 *   (`bash -s` for POSIX, `-EncodedCommand` for PowerShell) and keep argv
 *   limited to ASCII tokens. No `'...'` escaping, no CRLF mangling, no
 *   `(1)`-in-path breakage.
 *
 * Contract for the model:
 *   - `host` is an existing OpenSSH host alias from `~/.ssh/config`.
 *   - `script` is the whole remote program (multi-line is the point).
 *   - exit code is reported, not thrown (same convention as `bash`).
 *   - long output is middle-truncated in the result and the full text is
 *     written to a temp file, whose path is returned.
 *
 * Deliberately NOT implemented: interactive authentication (BatchMode is on,
 * so a missing key fails fast instead of hanging a turn), stdin streaming,
 * and remote port forwarding. Interactive work belongs to the terminal tool.
 */

import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'lean-ssh-remote'

/** The subprocess and tools services must exist before this tool can register. */
export const inject = ['subprocess', 'tools']

const DEFAULT_TIMEOUT_MS = 300_000
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_INLINE_BYTES = 6_000
const DEFAULT_GRACE_MS = 3_000
const DEFAULT_SPILL_DIR = join(homedir(), '.dsh', 'tmp', 'tool-outputs')
const SPILL_MAX_AGE_MS = 24 * 60 * 60 * 1000
const SPILL_MAX_FILES = 200
const SPILL_PRUNE_INTERVAL_MS = 5 * 60 * 1000
let lastSpillPruneAt = 0
const SENSITIVE_OUTPUT_PATTERN = /(?:Authorization\s*:\s*Bearer\s+[A-Za-z0-9._~+/=-]{12,}|\bAKIA[0-9A-Z]{16}\b|\bgh[pousr]_[A-Za-z0-9]{20,}\b|\bsk-[A-Za-z0-9_-]{20,}\b|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/
/** Strict OpenSSH host alias / user@host[:port] token: never starts with `-`, no whitespace or control chars. */
const SAFE_SSH_HOST_RE = /^[A-Za-z0-9._:@][A-Za-z0-9._:@-]*$/

function pruneSshSpills(dir) {
  const now = Date.now()
  if (now - lastSpillPruneAt < SPILL_PRUNE_INTERVAL_MS) return
  lastSpillPruneAt = now
  try {
    const entries = readdirSync(dir)
      .filter(f => f.startsWith('dsh-ssh-out-') && f.endsWith('.log'))
      .map(f => {
        const full = join(dir, f)
        try { return { full, mtimeMs: statSync(full).mtimeMs } } catch { return null }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (let i = 0; i < entries.length; i += 1) {
      if (i >= SPILL_MAX_FILES || now - entries[i].mtimeMs > SPILL_MAX_AGE_MS) {
        try { unlinkSync(entries[i].full) } catch { /* best-effort */ }
      }
    }
  } catch { /* best-effort */ }
}

export function validateSshHost(raw) {
  const host = typeof raw === 'string' ? raw.trim() : ''
  if (host.length === 0) throw new Error('ssh: `host` must be a non-empty OpenSSH host alias')
  if (host.startsWith('-') || !SAFE_SSH_HOST_RE.test(host)) {
    throw new Error('ssh: `host` must be a valid OpenSSH host alias (cannot start with "-" or contain whitespace/control characters)')
  }
  return host
}

/**
 * Remote-side watchdog. The local abort only ends the SSH client; a script the
 * remote shell already started keeps running (measured on ssh-work-windows: a
 * 3 s timeout still wrote its marker 8 s later). Every call therefore installs
 * a deadline on the *remote* side too, a little earlier than the local one, so
 * the remote reports its own timeout instead of being abandoned.
 */
export const REMOTE_TIMEOUT_GRACE_MS = 2_000
const REMOTE_TIMEOUT_MIN_MS = 1_000
/** Exit status the remote watchdog reports: 128 + SIGKILL(9), the same on both transports. */
export const REMOTE_TIMEOUT_EXIT_CODE = 137

/** Whole seconds for `timeout(1)`; never below 1. */
export function watchdogSeconds(remoteTimeoutMs) {
  return Math.max(1, Math.ceil(remoteTimeoutMs / 1000))
}

/** Escape one POSIX shell word with single quotes. */
function posixQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/** Base64 of UTF-16LE, the encoding `powershell -EncodedCommand` expects. */
function encodePowerShell(source) {
  return Buffer.from(source, 'utf16le').toString('base64')
}

/**
 * PowerShell prologue: silence the module-initialisation progress records that
 * otherwise arrive as a 500-byte CLIXML envelope on every call, and pin the
 * console to UTF-8 so non-ASCII output is not mojibake.
 */
const POWERSHELL_PROLOGUE = [
  "$ProgressPreference='SilentlyContinue'",
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8',
  '',
].join('\n')

/**
 * Turn PowerShell's CLIXML error envelope back into readable text.
 *
 * With `-OutputFormat Text` normal output is plain text, but a *failing*
 * pipeline still serialises stderr as CLIXML (`<S S="Error">…`). Leaving it
 * raw costs ~200 tokens of XML per failure and buries the real message, so we
 * extract the error records and restore the `_x000D_`/`_x000A_` escapes.
 *
 * @param {string} text - raw stderr.
 * @returns {string} plain text when the input was CLIXML, otherwise unchanged.
 */
export function cleanClixml(text) {
  if (!text.includes('#< CLIXML')) return text
  // 只解码完整信封，保留 SSH 客户端及原生程序在信封外写出的诊断。
  const envelope = /^#< CLIXML[ \t]*(?:\r?\n)?<Objs\b[^>]*>[\s\S]*?<\/Objs>/gm
  if (text.includes('<Objs')) return text.replace(envelope, decodeClixml)
  // 兼容旧版直接在标记后拼接 Error 记录的格式。
  return text.startsWith('#< CLIXML') && text.includes('<S S="Error">') ? decodeClixml(text) : text
}

function decodeClixml(text) {
  // PowerShell echoes the offending source line before the message; the line
  // itself is redundant once the script is visible in the tool call, so drop
  // any record that is exactly one of our own prologue lines.
  const prologueLines = new Set(POWERSHELL_PROLOGUE.split('\n').filter(line => line.length > 0))
  const records = [...text.matchAll(/<S S="Error">([\s\S]*?)<\/S>/g)].map(match => match[1]
    .replaceAll('_x000D_', '\r')
    .replaceAll('_x000A_', '\n')
    .replaceAll('_x0009_', '\t')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .trim())
    .filter(line => line.length > 0 && !prologueLines.has(line))
  if (records.length) return records.join('\n')
  return /<Obj S="progress"/.test(text) && !/<S S="(?!progress")/.test(text) ? '' : text
}

/**
 * Middle-truncate one text so both the beginning (command context, first
 * errors) and the end (final error, test summary) survive.
 *
 * @param {string} text - collected output.
 * @param {number} limit - maximum UTF-8 bytes to keep.
 * @param {string} sink - path of the full-output file, for the marker.
 * @returns {string} the possibly truncated text.
 */
export function middleTruncate(text, limit, sink) {
  const source = Buffer.from(text, 'utf8')
  if (limit <= 0 || source.length <= limit) return text
  let headBytes = Math.floor(limit * 0.35)
  let tailBytes = limit - headBytes
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const head = source.subarray(0, headBytes).toString('utf8').replace(/\uFFFD$/u, '')
    const tailStart = Math.max(0, source.length - tailBytes)
    let safeTailStart = tailStart
    while (safeTailStart < source.length && (source[safeTailStart] & 0xc0) === 0x80) safeTailStart += 1
    const tail = source.subarray(safeTailStart).toString('utf8')
    const dropped = source.length - Buffer.byteLength(head, 'utf8') - Buffer.byteLength(tail, 'utf8')
    const marker = `… [${String(dropped)} bytes omitted from the middle; full output: ${sink}] …`
    const markerBytes = Buffer.byteLength(marker, 'utf8')
    const available = limit - markerBytes - 4
    if (available <= 0) return Buffer.from(marker).subarray(0, limit).toString('utf8')
    if (Buffer.byteLength(head, 'utf8') + Buffer.byteLength(tail, 'utf8') <= available) {
      return [head, '', marker, '', tail].join('\n')
    }
    headBytes = Math.floor(available * 0.35)
    tailBytes = available - headBytes
  }
  return source.subarray(0, limit).toString('utf8').replace(/\uFFFD$/u, '')
}

/**
 * Wrap the caller's script in a remote-side watchdog.
 *
 * POSIX: the program still arrives on stdin; the watchdog only decides *how*
 * it is executed — `timeout --signal=KILL <secs> bash -s`, which kills the
 * process group `timeout` starts, so children (`sleep`, compilers) die with it.
 * Hosts without `timeout(1)` run unwatched and say so on stderr.
 *
 * PowerShell: the program is already base64 (`-EncodedCommand`), so the outer
 * command can hand that same payload to `Start-Process -PassThru`, wait with a
 * deadline, and `taskkill /T /F` the whole tree. Nested base64 means no second
 * round of quote escaping.
 *
 * @param {number} seconds - whole seconds the remote program may run.
 * @returns {string} one double-quoted shell *word* (quotes included) to pass after `bash -c`.
 */
function posixWatchdog(seconds) {
  // Two constraints meet here, both measured on ssh-work-windows:
  //   1. OpenSSH joins argv with spaces and no quoting, then hands the result
  //      to the remote login shell — cmd.exe there. An unquoted program loses
  //      its `>` / `2>&1` / `;` to cmd and arrives truncated ("此时不应有 -v").
  //   2. Multi-line programs are mangled outright (`syntax error: unexpected
  //      end of file from 'if'`), so everything stays on one line.
  // The program therefore travels as ONE double-quoted word, with single
  // quotes inside. Both cmd.exe and a POSIX login shell strip that outer pair
  // and pass the program through verbatim.
  // No `exec` and no `$`: `exec timeout …` swallowed the exit status on both
  // transports (Windows returned 0, Linux 255), and any `$` inside the word is
  // expanded by the remote cmd.exe / login shell before bash ever sees it.
  // Plain `timeout … bash -s` propagates 0, the script's own code, and 137 on
  // a kill — measured identical on Windows Git Bash and Linux.
  const program = [
    'if command -v timeout >/dev/null 2>&1; then',
    `timeout --signal=KILL ${String(seconds)} bash -s;`,
    'else',
    "echo '[remote watchdog unavailable: no timeout(1) on this host; the script runs unwatched]' >&2;",
    'bash -s;',
    'fi',
  ].join(' ').replace(/\s+/g, ' ').trim()
  return `"${program}"`
}

/**
 * PowerShell watchdog: read the base64 UTF-16LE inner payload from stdin (so large
 * scripts never double-expand argv past Windows cmd.exe's 8,191-char limit), spawn
 * the child with `-EncodedCommand`, wait with a deadline, and kill its process tree.
 *
 * @param {number} seconds - whole seconds to wait.
 * @returns {string} the wrapper program.
 */
const watchdogMarker = seconds => `[remote watchdog: killed the process tree after ${seconds}000 ms]`

function powershellWatchdog(seconds) {
  return [
    POWERSHELL_PROLOGUE,
    '$dshInner = [Console]::In.ReadToEnd().Trim()',
    "$dshChild = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-OutputFormat','Text','-ExecutionPolicy','Bypass','-EncodedCommand',$dshInner) -NoNewWindow -PassThru",
    `if ($dshChild.WaitForExit(${String(seconds)}000)) { exit $dshChild.ExitCode }`,
    '& taskkill.exe /PID $dshChild.Id /T /F 2>&1 | Out-Null',
    `Write-Output '${watchdogMarker(seconds)}'`,
    `exit ${String(REMOTE_TIMEOUT_EXIT_CODE)}`,
  ].filter(part => part.length > 0).join('\n')
}

/** Build the remote argv + stdin payload for one shell flavour. */
export function buildInvocation(sshPath, { host, script, shell, workdir, extraArgs = [], remoteTimeoutMs }) {
  const safeHost = validateSshHost(host)
  const base = [sshPath, '-o', 'BatchMode=yes']
  if (shell === 'powershell') {
    // -EncodedCommand sidesteps cmd.exe's quote rules AND PowerShell's
    // argument parsing; the payload is pure base64.
    const body = [
      POWERSHELL_PROLOGUE,
      workdir === undefined ? '' : `Set-Location -LiteralPath '${workdir.replaceAll("'", "''")}' -ErrorAction Stop`,
      script,
    ].filter(part => part.length > 0).join('\n')
    const encodedBody = encodePowerShell(body)
    if (remoteTimeoutMs === undefined) {
      return {
        argv: [...base, ...extraArgs, '--', safeHost, 'powershell', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodedBody],
        stdin: { data: '' },
      }
    }
    // Pass the inner payload via stdin so the outer -EncodedCommand stays tiny (~600 chars).
    const program = powershellWatchdog(watchdogSeconds(remoteTimeoutMs))
    return {
      argv: [...base, ...extraArgs, '--', safeHost, 'powershell', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(program)],
      stdin: { data: encodedBody },
    }
  }
  const body = workdir === undefined
    ? script
    : `cd -- ${posixQuote(workdir)} || exit 1\n${script}`
  if (remoteTimeoutMs === undefined) {
    // `bash -s` reads the program from stdin: argv stays ASCII-only.
    return { argv: [...base, ...extraArgs, '--', safeHost, 'bash', '-s'], stdin: { data: body } }
  }
  // The watchdog reads the program from stdin and feeds it to the inner
  // `bash -s`, so the caller's script still never touches argv.
  const watchdog = posixWatchdog(watchdogSeconds(remoteTimeoutMs))
  return {
    argv: [...base, ...extraArgs, '--', safeHost, 'bash', '-c', watchdog],
    stdin: { data: body },
  }
}

const parameters = {
  type: 'object',
  properties: {
    host: {
      type: 'string',
      description: 'OpenSSH host alias from ~/.ssh/config (e.g. "ssh-work-windows"). The alias owns hostname, port, user and key.',
    },
    script: {
      type: 'string',
      description: 'The complete remote program. Multi-line is expected: package, copy, build, test and tail the log in this ONE script instead of one call per step. Runs via `bash -s` (POSIX) or PowerShell stdin (shell="powershell").',
    },
    shell: {
      type: 'string',
      enum: ['posix', 'powershell'],
      description: 'Remote shell flavour. "posix" (default) sends the script to `bash -s`; "powershell" sends it as a base64 -EncodedCommand. Choose "powershell" for Windows OpenSSH targets.',
    },
    workdir: {
      type: 'string',
      description: 'Optional remote working directory; the tool emits the correct cd/Set-Location before the script.',
    },
    timeoutMs: {
      type: 'number',
      description: 'Wall-clock limit for the whole remote call. Default 300000 ms. The remote side always gets a watchdog 2 s earlier and kills its own process tree; values ≤ 3 s are extended to the minimum watchdog window so the remote process is still cleaned up.',
    },
  },
  required: ['host', 'script'],
  additionalProperties: false,
}

export function apply(ctx, config = {}) {
  const sshPath = typeof config.sshPath === 'string' && config.sshPath.length > 0 ? config.sshPath : 'ssh'
  const timeoutMs = Number.isSafeInteger(config.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS
  const maxOutputBytes = Number.isSafeInteger(config.maxOutputBytes) && config.maxOutputBytes > 0
    ? config.maxOutputBytes
    : DEFAULT_MAX_OUTPUT_BYTES
  const maxInlineBytes = Number.isSafeInteger(config.maxInlineBytes) && config.maxInlineBytes > 0
    ? config.maxInlineBytes
    : DEFAULT_MAX_INLINE_BYTES
  const extraArgs = Array.isArray(config.extraArgs) ? config.extraArgs.filter(a => typeof a === 'string') : []

  const sshOutcomeMeta = new WeakMap()

  ctx.tools.register({
    name: 'ssh',
    host: 'independent',
    description: [
      'Run a complete script on a remote host over OpenSSH (host alias from ~/.ssh/config).',
      '* Send the WHOLE pipeline in one `script`: package → copy → build → test → `tail -c 4000` the log. One call, one exit code, one summary — do not chain several ssh calls for one build.',
      '* The script travels on stdin (POSIX reads it from fd 3 with /dev/null command stdin; Windows uses `-EncodedCommand`), so quotes, CRLF and non-ASCII paths are safe; no local escaping needed.',
      '* Runs with BatchMode=yes: a missing key fails immediately instead of hanging. It cannot answer a password prompt.',
      '* Non-zero exit is reported as output plus `[exit code: N]`, not thrown.',
      '* Long output is middle-truncated; captured output is saved to a temp file when over the inline limit. Each stream is capped at maxOutputBytes, so when the cap is reached the spill contains only the captured prefix and a notice is added.',
      '* A remote watchdog enforces `timeoutMs` on the remote side too: POSIX runs the program under `timeout --signal=KILL`, PowerShell under `Start-Process` + `taskkill /T /F`. PowerShell watchdog kills include `[remote watchdog: …]`; POSIX watchdogs report their exit status without guessing when a script independently returned the same code.',
    ].join('\n'),
    parameters,
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string' },
        },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
      presentationMeta: (args, value) => {
        const recorded = value && typeof value === 'object' ? sshOutcomeMeta.get(value) : undefined
        if (recorded) return { leanSsh: recorded }
        const text = typeof value?.text === 'string' ? value.text : ''
        const exitMatch = /\n?\[exit code: (-?\d+); [0-9.]+s\](?:\n\[[^\]]+\])*(?:\n\(no output\))?$/.exec(text)
        const sigMatch = /\n\[signal: ([^\]]+)\](?:\n\[[^\]]+\])*(?:\n\(no output\))?$/.exec(text)
        const timedOut = /\n\[(?:timeout: aborted after |remote watchdog: )[^\]]+\](?:\n\[[^\]]+\])*(?:\n\(no output\))?$/.test(text)
        const aborted = /\n\[aborted: caller signal\](?:\n\[[^\]]+\])*(?:\n\(no output\))?$/.test(text)
        if (exitMatch || sigMatch || timedOut || aborted) {
          return {
            leanSsh: {
              host: typeof args?.host === 'string' ? args.host.trim() : '',
              shell: args?.shell === 'powershell' ? 'powershell' : 'posix',
              exitCode: exitMatch ? Number(exitMatch[1]) : null,
              signal: sigMatch ? sigMatch[1] : null,
              timedOut,
              aborted,
            },
          }
        }
        return {}
      },
    },
    async execute(args, exec) {
      const host = validateSshHost(args.host)
      const script = typeof args.script === 'string' ? args.script : ''
      if (script.trim().length === 0) throw new Error('ssh: `script` must contain the remote program to run')
      const shell = args.shell === 'powershell' ? 'powershell' : 'posix'
      const workdir = typeof args.workdir === 'string' && args.workdir.length > 0 ? args.workdir : undefined
      const limitMs = Number.isSafeInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : timeoutMs
      // Always arm the remote watchdog (at least 1 s) slightly before the local abort;
      // tiny caller timeouts extend the local deadline to the watchdog window + grace
      // so the remote process is cleaned up and its timeout can be reported.
      const remoteLimitMs = Math.max(REMOTE_TIMEOUT_MIN_MS, limitMs - REMOTE_TIMEOUT_GRACE_MS)
      const localLimitMs = Math.max(limitMs, remoteLimitMs + REMOTE_TIMEOUT_GRACE_MS)

      let sshBinary
      try {
        sshBinary = await ctx.subprocess.resolveExecutable(sshPath, undefined, exec?.signal)
      } catch (error) {
        throw new Error(`ssh: cannot resolve the "${sshPath}" executable: ${String(error)}`)
      }

      const invocation = buildInvocation(sshBinary, { host, script, shell, workdir, extraArgs, remoteTimeoutMs: remoteLimitMs })
      const controller = new AbortController()
      let deadlineExpired = false
      let callerAborted = false
      const timer = setTimeout(() => {
        deadlineExpired = true
        controller.abort(new Error(`timed out after ${String(localLimitMs)} ms`))
      }, localLimitMs)
      let onCallerAbort
      if (exec?.signal !== undefined) {
        if (exec.signal.aborted) {
          callerAborted = true
          controller.abort(exec.signal.reason)
        } else {
          onCallerAbort = () => {
            callerAborted = true
            controller.abort(exec.signal.reason)
          }
          exec.signal.addEventListener('abort', onCallerAbort, { once: true })
        }
      }
      const cleanupSignals = () => {
        clearTimeout(timer)
        if (onCallerAbort !== undefined) exec?.signal?.removeEventListener('abort', onCallerAbort)
      }

      const wd = exec?.agent?.ctx?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory')
      let spawnCwd
      try {
        const live = exec?.agent?.session && typeof wd?.get === 'function' ? wd.get(exec.agent.session) : undefined
        if (typeof live === 'string' && live.length > 0) spawnCwd = live
      } catch { /* fall back to session.header.cwd */ }
      spawnCwd ??= exec?.agent?.session?.header?.cwd ?? process.cwd()

      const started = Date.now()
      let handle
      try {
        handle = ctx.subprocess.spawn({
          argv: invocation.argv,
          cwd: spawnCwd,
          stdio: {
            stdin: invocation.stdin,
            stdout: { maxBytes: maxOutputBytes },
            stderr: { maxBytes: maxOutputBytes },
          },
          signal: controller.signal,
          graceMs: DEFAULT_GRACE_MS,
        })
      } catch (error) {
        cleanupSignals()
        throw new Error(`ssh: spawn failed: ${String(error)}`)
      }

      let outcome
      try {
        outcome = await handle.done
      } finally {
        cleanupSignals()
      }
      const elapsed = Math.max(0, Date.now() - started)

      let stdout = ''
      let stderr = ''
      let captureCapped = false
      try {
        stdout = handle.collected.stdout.readFrom(0).text
        stderr = handle.collected.stderr.readFrom(0).text
        const nearCap = bytes => bytes >= maxOutputBytes - 8
        captureCapped = nearCap(Buffer.byteLength(stdout, 'utf8')) || nearCap(Buffer.byteLength(stderr, 'utf8'))
      } catch {
        // Collected readers may be unavailable on some backends; tolerate and
        // report the exit status alone.
      }

      const cleanedStderr = shell === 'powershell' ? cleanClixml(stderr) : stderr
      const combined = [stdout, cleanedStderr].filter(part => part.length > 0).join('\n')
      const exitCode = Number.isSafeInteger(outcome?.exitCode) ? outcome.exitCode : null
      const signal = typeof outcome?.signal === 'string' && outcome.signal.length > 0 ? outcome.signal : null
      const remoteWatchdog = shell === 'powershell' && remoteLimitMs !== undefined && exitCode === REMOTE_TIMEOUT_EXIT_CODE
        && `\n${stdout.trimEnd()}`.endsWith(`\n${watchdogMarker(watchdogSeconds(remoteLimitMs))}`)

      // Keep a full copy in a private, pruned directory unless sensitive tokens are present.
      let sink
      let sensitiveSkipped = false
      if (Buffer.byteLength(combined, 'utf8') > maxInlineBytes) {
        if (SENSITIVE_OUTPUT_PATTERN.test(combined)) {
          sensitiveSkipped = true
        } else {
          try {
            mkdirSync(DEFAULT_SPILL_DIR, { recursive: true, mode: 0o700 })
            pruneSshSpills(DEFAULT_SPILL_DIR)
            sink = join(DEFAULT_SPILL_DIR, `dsh-ssh-out-${randomUUID()}.log`)
            writeFileSync(sink, combined, { encoding: 'utf8', mode: 0o600 })
          } catch {
            sink = undefined
          }
        }
      }

      const body = middleTruncate(combined, maxInlineBytes, sink ?? (sensitiveSkipped ? '(spill skipped: sensitive token pattern)' : '(not saved)'))
      const resultStatus = exitCode !== null
        ? String(exitCode)
        : signal !== null
          ? `signal ${signal}`
          : outcome?.status === 'killed' ? 'killed' : 'unknown'
      const statusText = exitCode !== null ? `exit code: ${exitCode}` : `exit: ${resultStatus}`
      const notes = [`[${statusText}; ${(elapsed / 1000).toFixed(1)}s]`]
      if (deadlineExpired) notes.push(`[timeout: aborted after ${String(localLimitMs)} ms]`)
      else if (callerAborted) notes.push('[aborted: caller signal]')
      if (signal !== null) notes.push(`[signal: ${signal}]`)
      if (captureCapped) notes.push(`[output cap: per-stream capture reached ${String(maxOutputBytes)} bytes; spill (if any) contains only the captured prefix, not a guaranteed full log]`)
      if (remoteWatchdog) {
        notes.push(`[remote watchdog: the remote program was killed after its ${watchdogSeconds(remoteLimitMs)}s deadline]`)
      }
      if (body.length === 0) notes.push('(no output)')
      const result = { text: [body, ...notes].filter(part => part.length > 0).join('\n') }
      sshOutcomeMeta.set(result, {
        host,
        shell,
        exitCode,
        signal,
        timedOut: deadlineExpired || remoteWatchdog,
        aborted: callerAborted,
      })
      return result
    },
  })
}
