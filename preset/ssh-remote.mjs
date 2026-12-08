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

/** Cordis plugin name used by loader diagnostics. */
export const name = 'lean-ssh-remote'

/** The subprocess and tools services must exist before this tool can register. */
export const inject = ['subprocess', 'tools']

const DEFAULT_TIMEOUT_MS = 300_000
const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_INLINE_BYTES = 6_000
const DEFAULT_GRACE_MS = 3_000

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
  if (records.length === 0) {
    // No error records: the envelope only carried progress noise.
    return ''
  }
  return records.join('\n')
}

/**
 * Middle-truncate one text so both the beginning (command context, first
 * errors) and the end (final error, test summary) survive.
 *
 * @param {string} text - collected output.
 * @param {number} limit - maximum characters to keep.
 * @param {string} sink - path of the full-output file, for the marker.
 * @returns {string} the possibly truncated text.
 */
export function middleTruncate(text, limit, sink) {
  if (limit <= 0 || text.length <= limit) return text
  const head = Math.floor(limit * 0.35)
  const tail = limit - head
  const dropped = text.length - head - tail
  return [
    text.slice(0, head),
    '',
    `… [${String(dropped)} chars omitted from the middle; full output: ${sink}] …`,
    '',
    text.slice(text.length - tail),
  ].join('\n')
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
 * PowerShell watchdog: spawn the real payload as a child, wait with a deadline,
 * and kill its process tree when the deadline passes.
 *
 * @param {string} encoded - the already base64 UTF-16LE payload.
 * @param {number} seconds - whole seconds to wait.
 * @returns {string} the wrapper program.
 */
function powershellWatchdog(encoded, seconds) {
  return [
    POWERSHELL_PROLOGUE,
    `$dshInner = '${encoded}'`,
    "$dshChild = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-OutputFormat','Text','-ExecutionPolicy','Bypass','-EncodedCommand',$dshInner) -NoNewWindow -PassThru",
    `if ($dshChild.WaitForExit(${String(seconds)}000)) { exit $dshChild.ExitCode }`,
    '& taskkill.exe /PID $dshChild.Id /T /F 2>&1 | Out-Null',
    `Write-Output '[remote watchdog: killed the process tree after ${String(seconds)}000 ms]'`,
    `exit ${String(REMOTE_TIMEOUT_EXIT_CODE)}`,
  ].filter(part => part.length > 0).join('\n')
}

/** Build the remote argv + stdin payload for one shell flavour. */
export function buildInvocation(sshPath, { host, script, shell, workdir, extraArgs = [], remoteTimeoutMs }) {
  const base = [sshPath, '-o', 'BatchMode=yes']
  if (shell === 'powershell') {
    // -EncodedCommand sidesteps cmd.exe's quote rules AND PowerShell's
    // argument parsing; the payload is pure base64.
    const body = [
      POWERSHELL_PROLOGUE,
      workdir === undefined ? '' : `Set-Location -LiteralPath '${workdir.replaceAll("'", "''")}'`,
      script,
    ].filter(part => part.length > 0).join('\n')
    // Nest the payload once more so the watchdog can re-launch it verbatim.
    const program = remoteTimeoutMs === undefined
      ? body
      : powershellWatchdog(encodePowerShell(body), watchdogSeconds(remoteTimeoutMs))
    return {
      argv: [...base, ...extraArgs, host, 'powershell', '-NoProfile', '-NonInteractive', '-OutputFormat', 'Text', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encodePowerShell(program)],
      stdin: { data: '' },
    }
  }
  const body = workdir === undefined
    ? script
    : `cd -- ${posixQuote(workdir)} || exit 1\n${script}`
  if (remoteTimeoutMs === undefined) {
    // `bash -s` reads the program from stdin: argv stays ASCII-only.
    return { argv: [...base, ...extraArgs, host, 'bash', '-s'], stdin: { data: body } }
  }
  // The watchdog reads the program from stdin and feeds it to the inner
  // `bash -s`, so the caller's script still never touches argv.
  const watchdog = posixWatchdog(watchdogSeconds(remoteTimeoutMs))
  return {
    argv: [...base, ...extraArgs, host, 'bash', '-c', watchdog],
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
      description: 'Wall-clock limit for the whole remote call. Default 300000 ms. The remote side gets a watchdog 2 s earlier and kills its own process tree, so a timeout does not leave the remote program running.',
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

  ctx.tools.register({
    name: 'ssh',
    description: [
      'Run a complete script on a remote host over OpenSSH (host alias from ~/.ssh/config).',
      '* Send the WHOLE pipeline in one `script`: package → copy → build → test → `tail -c 4000` the log. One call, one exit code, one summary — do not chain several ssh calls for one build.',
      '* The script travels on stdin (`bash -s`, or `-EncodedCommand` for Windows), so quotes, CRLF and non-ASCII paths are safe; no local escaping needed.',
      '* Runs with BatchMode=yes: a missing key fails immediately instead of hanging. It cannot answer a password prompt.',
      '* Non-zero exit is reported as output plus `[exit code: N]`, not thrown.',
      '* Long output is middle-truncated; the full text is saved to a temp file whose path is printed in the result.',
      '* A remote watchdog enforces `timeoutMs` on the remote side too: POSIX runs the program under `timeout --signal=KILL`, PowerShell under `Start-Process` + `taskkill /T /F`. A remote kill reports exit code 124 and `[remote watchdog: …]`, so a timed-out build does not keep running.',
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
    },
    async execute(args, exec) {
      const host = typeof args.host === 'string' ? args.host.trim() : ''
      if (host.length === 0) throw new Error('ssh: `host` must be a non-empty OpenSSH host alias')
      const script = typeof args.script === 'string' ? args.script : ''
      if (script.trim().length === 0) throw new Error('ssh: `script` must contain the remote program to run')
      const shell = args.shell === 'powershell' ? 'powershell' : 'posix'
      const workdir = typeof args.workdir === 'string' && args.workdir.length > 0 ? args.workdir : undefined
      const limitMs = Number.isSafeInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : timeoutMs
      // Arm the remote watchdog slightly earlier than the local abort so the
      // remote can report a timeout instead of being abandoned mid-write.
      const remoteLimitMs = limitMs > REMOTE_TIMEOUT_GRACE_MS + REMOTE_TIMEOUT_MIN_MS
        ? limitMs - REMOTE_TIMEOUT_GRACE_MS
        : undefined

      let sshBinary
      try {
        sshBinary = await ctx.subprocess.resolveExecutable(sshPath, undefined, exec?.signal)
      } catch (error) {
        throw new Error(`ssh: cannot resolve the "${sshPath}" executable: ${String(error)}`)
      }

      const invocation = buildInvocation(sshBinary, { host, script, shell, workdir, extraArgs, remoteTimeoutMs: remoteLimitMs })
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(new Error(`timed out after ${String(limitMs)} ms`)), limitMs)
      if (exec?.signal !== undefined) {
        if (exec.signal.aborted) controller.abort(exec.signal.reason)
        else exec.signal.addEventListener('abort', () => controller.abort(exec.signal.reason), { once: true })
      }

      const started = Date.now()
      let handle
      try {
        handle = ctx.subprocess.spawn({
          argv: invocation.argv,
          cwd: exec?.agent?.session?.header?.cwd ?? process.cwd(),
          stdio: {
            stdin: invocation.stdin,
            stdout: { maxBytes: maxOutputBytes },
            stderr: { maxBytes: maxOutputBytes },
          },
          signal: controller.signal,
          graceMs: DEFAULT_GRACE_MS,
        })
      } catch (error) {
        clearTimeout(timer)
        throw new Error(`ssh: spawn failed: ${String(error)}`)
      }

      let outcome
      try {
        outcome = await handle.done
      } finally {
        clearTimeout(timer)
      }
      const elapsed = Math.max(0, Date.now() - started)

      let stdout = ''
      let stderr = ''
      try {
        stdout = handle.collected.stdout.readFrom(0).text
        stderr = handle.collected.stderr.readFrom(0).text
      } catch {
        // Collected readers may be unavailable on some backends; tolerate and
        // report the exit status alone.
      }

      const cleanedStderr = cleanClixml(stderr)
      const combined = [stdout, cleanedStderr].filter(part => part.length > 0).join('\n')
      const exitCode = outcome?.exitCode ?? (outcome?.status === 'killed' ? null : 0)
      const timedOut = controller.signal.aborted

      // Keep a full copy whenever the inline view would lose anything.
      let sink
      if (combined.length > maxInlineBytes) {
        const { writeFile, mkdtemp } = await import('node:fs/promises')
        const { tmpdir } = await import('node:os')
        const { join } = await import('node:path')
        try {
          const dir = await mkdtemp(join(tmpdir(), 'dsh-ssh-'))
          sink = join(dir, 'output.txt')
          await writeFile(sink, combined, 'utf8')
        } catch {
          sink = undefined
        }
      }

      const body = middleTruncate(combined, maxInlineBytes, sink ?? '(not saved)')
      const notes = [`[exit code: ${exitCode === null ? 'killed' : String(exitCode)}; ${(elapsed / 1000).toFixed(1)}s]`]
      if (timedOut) notes.push(`[timeout: aborted after ${String(limitMs)} ms]`)
      if (exitCode === REMOTE_TIMEOUT_EXIT_CODE) {
        notes.push(`[remote watchdog: the remote program was killed after its ${String(watchdogSeconds(remoteLimitMs ?? 0))}s deadline]`)
      }
      if (body.length === 0) notes.push('(no output)')
      return { text: [body, ...notes].filter(part => part.length > 0).join('\n') }
    },
  })
}
