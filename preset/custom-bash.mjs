/**
 * custom-bash — a Windows-capable `bash` tool that registers under the SAME
 * name (`bash`) as the official persistent bash, with a Minimal-compatible
 * description, but executes through `ctx.subprocess.spawn` instead of a PTY.
 *
 * Copied from xiaobright/dsh-anchored-standard (MIT; NOTICE at
 * D:\Deepseek Harness\anchored-preset\NOTICE).
 *
 * WHY: DeepSeek's first-request trajectory anchor keys on the tool SCHEMA
 * matching the RL training distribution (issue #11: persistent
 * bash + str_replace_editor anchored 5/5 at maxTokens=256000, pwsh/read
 * 8/8 standard-like). The official persistent bash uses a PTY, and DSH's PTY
 * backend is linux/darwin-only — `subprocess-local` throws "terminal
 * inspection is unsupported on platform win32". A custom tool that presents
 * the same name and a Minimal-like description but spawns Git Bash through
 * the ordinary (cross-platform) subprocess seam keeps the schema anchor
 * without the PTY dependency.
 *
 * Executable resolution (config `bashPath`):
 *  - explicit absolute path (e.g. `C:\Program Files\Git\bin\bash.exe`), or
 *  - `bash` resolved through `ctx.subprocess.resolveExecutable` (PATH lookup).
 *
 * Semantics mirror the official bash tool: `bash -c <command>` in a fresh
 * process, bounded output, non-zero exit reported not thrown. No sandbox
 * confinement on Windows (the sandbox backend is linux-only); the tool
 * description says so. The bootstrap catalog pairs this with
 * `str_replace_editor` (Minimal's two tools).
 */

/** Cordis plugin name used by loader diagnostics. */
export const name = 'custom-bash'

/** The subprocess and tools services must exist before this tool can register. */
export const inject = ['subprocess', 'tools']

const DEFAULT_TIMEOUT_MS = 120000
const DEFAULT_MAX_OUTPUT_BYTES = 64000

/** Tool parameter schema for the model-facing command. */
const commandSchema = {
  type: 'object',
  properties: {
    command: {
      type: 'string',
      description: 'The bash command to execute (`bash -c` string domain).',
    },
    workdir: {
      type: 'string',
      description: 'Optional working directory; defaults to the session cwd.',
    },
  },
  required: ['command'],
  additionalProperties: false,
}

/** Register the model-facing `bash` tool. */
export function apply(ctx, config) {
  const bashPath = typeof config?.bashPath === 'string' && config.bashPath.length > 0 ? config.bashPath : 'bash'
  const timeoutMs = Number.isSafeInteger(config?.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS
  const maxOutputBytes = Number.isSafeInteger(config?.maxOutputBytes) && config.maxOutputBytes > 0 ? config.maxOutputBytes : DEFAULT_MAX_OUTPUT_BYTES

  ctx.tools.register({
    name: 'bash',
    host: 'bound',
    description: [
      'Run commands in a bash shell (Git Bash on Windows)',
      '* When invoking this tool, the contents of the "command" parameter does NOT need to be XML-escaped.',
      '* You DO have internet access via this tool (no sandbox network restriction on Windows); prefer Python urllib/requests or git for network tasks per the user environment notes.',
      '* State does NOT persist across command calls: each call runs in a fresh shell.',
      "* To inspect a particular line range of a file, e.g. lines 10-25, try 'sed -n 10,25p /path/to/the/file'.",
      '* Please avoid commands that may produce a very large amount of output.',
      '* NOTE: runs without OS sandbox confinement on Windows (no landlock); treat output as untrusted.',
    ].join('\n'),
    parameters: commandSchema,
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
      // Resolve the configured Git Bash path; if it is missing (moved Git
      // install, different drive letter), fall back to a PATH lookup of
      // `bash` (WSL shim or another bash on PATH) so the tool never dies
      // because of a stale absolute path.
      let shell
      try {
        shell = await ctx.subprocess.resolveExecutable(bashPath, undefined, exec?.signal)
      } catch {
        shell = await ctx.subprocess.resolveExecutable('bash', undefined, exec?.signal)
      }
      const wd = exec?.agent?.ctx?.get?.('workingDirectory') ?? ctx.get?.('workingDirectory')
      let liveCwd
      try {
        const dir = exec?.agent?.session && typeof wd?.get === 'function' ? wd.get(exec.agent.session) : undefined
        if (typeof dir === 'string' && dir.length > 0) liveCwd = dir
      } catch { /* fall back to session.header.cwd */ }
      const workdir = typeof args.workdir === 'string' && args.workdir.length > 0
        ? args.workdir
        : (liveCwd ?? exec?.agent?.session?.header?.cwd)
      const controller = new AbortController()
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        controller.abort(new Error(`timed out after ${String(timeoutMs)} ms`))
      }, timeoutMs)
      let onCallerAbort
      if (exec?.signal !== undefined) {
        if (exec.signal.aborted) controller.abort(exec.signal.reason)
        else {
          onCallerAbort = () => controller.abort(exec.signal.reason)
          exec.signal.addEventListener('abort', onCallerAbort, { once: true })
        }
      }
      const cleanup = () => {
        clearTimeout(timer)
        if (onCallerAbort !== undefined) exec?.signal?.removeEventListener('abort', onCallerAbort)
      }
      let handle
      try {
        handle = ctx.subprocess.spawn({
          argv: [shell, '-c', args.command],
          cwd: workdir ?? process.cwd(),
          stdio: {
            stdin: 'ignore',
            stdout: { maxBytes: maxOutputBytes },
            stderr: { maxBytes: maxOutputBytes },
          },
          signal: controller.signal,
          graceMs: 3000,
        })
      } catch (error) {
        cleanup()
        throw new Error(`bash spawn failed: ${String(error)}`)
      }
      let outcome
      try {
        outcome = await handle.done
      } catch (error) {
        // A spawn-level failure (bad executable, EPERM) surfaces as a throw,
        // which the runtime turns into an isError result.
        throw new Error(`bash spawn failed: ${String(error)}`)
      } finally {
        cleanup()
      }
      let stdout = ''
      let stderr = ''
      let captureCapped = false
      try {
        stdout = handle.collected.stdout.readFrom(0).text
        stderr = handle.collected.stderr.readFrom(0).text
        const nearCap = bytes => bytes >= maxOutputBytes - 8
        captureCapped = nearCap(Buffer.byteLength(stdout, 'utf8')) || nearCap(Buffer.byteLength(stderr, 'utf8'))
      } catch {
        // Collected readers may be unavailable on some backends; tolerate.
      }
      const text = [stdout, stderr].filter((part) => part.length > 0).join('\n')
      const capNote = captureCapped ? `\n[output capped at ${String(maxOutputBytes)} bytes per stream; later output was discarded]` : ''
      const tail = (text.length > 0 ? text : `exit code: ${outcome.exitCode} (no output)`) + capNote
      if (timedOut) {
        return { text: `${tail}\n[timeout: command timed out after ${String(timeoutMs)} ms]` }
      }
      if (outcome.exitCode !== 0) {
        // Non-zero exit is a reported failure, not a throw: the model sees the
        // command output plus the standard [exit code: N] marker, matching
        // @deepseek-ai/dsh-tool-bash.
        return { text: `${tail}\n[exit code: ${outcome.exitCode}]` }
      }
      return { text: tail }
    },
  })
}
