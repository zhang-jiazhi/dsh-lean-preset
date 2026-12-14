import assert from 'node:assert/strict'
import { test } from 'node:test'

import { apply, buildInvocation, cleanClixml, middleTruncate, name, watchdogSeconds, REMOTE_TIMEOUT_EXIT_CODE } from '../ssh-remote.mjs?release=20261207-ssh-watchdog'

const POSIX_SCRIPT = [
  'set -euo pipefail',
  'tar -czf /tmp/patch.tgz src include',
  'scp -q /tmp/patch.tgz ssh-work-windows:"C:/Users/z/AppData/Local/Temp/patch.tgz"',
  'ssh ssh-work-windows \'cmd /c "cd /d %TEMP% && cmake --build build"\'',
  'tail -c 4000 /tmp/build.log',
].join('\n')

test('ssh-remote: posix invocation keeps the whole script off argv', () => {
  const inv = buildInvocation('/usr/bin/ssh', {
    host: 'ssh-work-windows',
    script: POSIX_SCRIPT,
    shell: 'posix',
  })
  assert.equal(inv.argv[0], '/usr/bin/ssh')
  assert.deepEqual(inv.argv.slice(1, 3), ['-o', 'BatchMode=yes'])
  assert.equal(inv.argv.at(-2), 'bash')
  assert.equal(inv.argv.at(-1), '-s')
  // The 5KB-style pipeline must never appear in argv: quoting is the bug we avoid.
  assert.ok(!inv.argv.some(arg => arg.includes('tar -czf')), 'script must not travel in argv')
  assert.equal(inv.stdin.data, POSIX_SCRIPT)
  assert.ok(inv.argv.every(arg => /^[\x20-\x7e]*$/.test(arg)), 'argv must stay ASCII-only')
})

test('ssh-remote: non-ASCII script content and CRLF survive stdin byte-for-byte', () => {
  const script = 'echo "中文路径 (1)"\r\nprintf "%s" "$(date)"\r\n'
  const inv = buildInvocation('ssh', { host: 'h', script, shell: 'posix' })
  assert.equal(inv.stdin.data, script)
  assert.ok(!inv.argv.some(arg => arg.includes('中文')), 'non-ASCII never enters argv')
})

test('ssh-remote: posix workdir is quoted and cannot break out of the cd', () => {
  const inv = buildInvocation('ssh', {
    host: 'h',
    script: 'make',
    shell: 'posix',
    workdir: "/tmp/it's here",
  })
  assert.equal(inv.stdin.data, "cd -- '/tmp/it'\\''s here' || exit 1\nmake")
})

test('ssh-remote: powershell uses a UTF-16LE base64 -EncodedCommand', () => {
  const script = "Write-Output '中文'\nGet-ChildItem | Select-Object -First 3"
  const inv = buildInvocation('ssh', {
    host: 'win',
    script,
    shell: 'powershell',
    workdir: 'C:\\Users\\z',
  })
  assert.ok(inv.argv.includes('-EncodedCommand'))
  assert.ok(inv.argv.includes('-NoProfile'))
  assert.ok(inv.argv.includes('-NonInteractive'))
  const encoded = inv.argv.at(-1)
  assert.match(encoded, /^[A-Za-z0-9+/]+=*$/, 'payload must be pure base64')
  assert.equal(inv.stdin.data, '', 'the encoded form carries no stdin payload')
  const decoded = Buffer.from(encoded, 'base64').toString('utf16le')
  assert.ok(decoded.includes("Set-Location -LiteralPath 'C:\\Users\\z' -ErrorAction Stop"))
  assert.ok(decoded.includes('中文'), 'non-ASCII survives the encoding round trip')
})

test('ssh-remote: middleTruncate keeps head and tail and names the full-output file', () => {
  const text = `${'HEAD-'.repeat(400)}${'x'.repeat(3_000)}${'-TAIL'.repeat(200)}`
  const cut = middleTruncate(text, 600, '/tmp/dsh-ssh-abc/output.txt')
  assert.ok(cut.length < text.length)
  assert.ok(cut.startsWith('HEAD-'), 'head survives')
  assert.ok(cut.endsWith('-TAIL'), 'tail survives')
  assert.match(cut, /full output: \/tmp\/dsh-ssh-abc\/output\.txt/)
  // Under the limit nothing is dropped and no marker appears.
  assert.equal(middleTruncate('short', 600, 'x'), 'short')
})

function fakeCtx({ stdout = '', stderr = '', exitCode = 0, captured = [] } = {}) {
  const registered = []
  const ctx = {
    tools: { register: tool => registered.push(tool) },
    subprocess: {
      async resolveExecutable(binary) { return `/resolved/${binary}` },
      spawn(spec) {
        captured.push(spec)
        return {
          collected: {
            stdout: { readFrom: () => ({ text: stdout }) },
            stderr: { readFrom: () => ({ text: stderr }) },
          },
          done: Promise.resolve({ status: 'completed', exitCode }),
        }
      },
    },
  }
  return { ctx, registered, captured }
}

test('ssh-remote: registers an `ssh` tool whose execute reports exit code without throwing', async () => {
  const { ctx, registered, captured } = fakeCtx({ stdout: 'ok\n', exitCode: 3 })
  apply(ctx, {})
  assert.equal(registered.length, 1)
  const tool = registered[0]
  assert.equal(tool.name, 'ssh')
  assert.equal(name, 'lean-ssh-remote')
  assert.deepEqual(tool.parameters.required, ['host', 'script'])
  assert.match(tool.description, /stdin/)

  const result = await tool.execute(
    { host: 'ssh-work-windows', script: 'exit 3', shell: 'posix' },
    { agent: { session: { header: { cwd: '/tmp' } } } },
  )
  assert.match(result.text, /ok/)
  assert.match(result.text, /\[exit code: 3;/)
  assert.equal(captured[0].argv[0], '/resolved/ssh')
  assert.equal(captured[0].cwd, '/tmp')
  assert.equal(captured[0].stdio.stdin.data, 'exit 3')
  // 4 MiB cap on collection so one runaway build cannot blow the turn up.
  assert.equal(captured[0].stdio.stdout.maxBytes, 4 * 1024 * 1024)
})

test('ssh-remote: preserves a signal exit and does not turn it into exit code 0', async () => {
  const captured = []
  const { ctx, registered } = fakeCtx({ captured })
  ctx.subprocess.spawn = spec => {
    captured.push(spec)
    return {
      collected: {
        stdout: { readFrom: () => ({ text: '' }) },
        stderr: { readFrom: () => ({ text: '' }) },
      },
      done: Promise.resolve({ exitCode: null, signal: 'SIGTERM' }),
    }
  }
  apply(ctx, {})
  const result = await registered[0].execute({ host: 'h', script: 'exit 0' }, {})
  assert.match(result.text, /\[exit: signal SIGTERM;/)
  assert.match(result.text, /\[signal: SIGTERM\]/)
  assert.doesNotMatch(result.text, /exit code: 0/)
})

test('ssh-remote: middleTruncate enforces a UTF-8 byte budget', () => {
  const cut = middleTruncate('文'.repeat(5_900), 6_000, '/tmp/out')
  assert.ok(Buffer.byteLength(cut, 'utf8') <= 6_000)
  assert.match(cut, /bytes omitted/)
  assert.doesNotMatch(cut, /\uFFFD/)
})

test('ssh-remote: rejects an empty host or script before spawning', async () => {
  const { ctx, registered, captured } = fakeCtx()
  apply(ctx, {})
  const tool = registered[0]
  await assert.rejects(() => tool.execute({ host: '   ', script: 'ls' }, {}), /host/)
  await assert.rejects(() => tool.execute({ host: 'h', script: '   ' }, {}), /script/)
  assert.equal(captured.length, 0, 'invalid input must not spawn anything')
})

test('ssh-remote: a missing ssh binary fails with a named error instead of hanging', async () => {
  const { ctx, registered } = fakeCtx()
  ctx.subprocess.resolveExecutable = async () => { throw new Error('ENOENT') }
  apply(ctx, {})
  await assert.rejects(
    () => registered[0].execute({ host: 'h', script: 'ls' }, {}),
    /cannot resolve the "ssh" executable/,
  )
})

test('ssh-remote: CLIXML progress noise becomes empty and error records become text', () => {
  const progress = '#< CLIXML\n<Objs Version="1.1.0.1"><Obj S="progress"><MS><AV>正在准备首次使用模块。</AV></MS></Obj></Objs>'
  assert.equal(cleanClixml(progress), '', 'progress-only envelope must vanish')

  const failure = [
    '#< CLIXML',
    '$ProgressPreference=\'SilentlyContinue\' : <S S="Error">$ProgressPreference=\'SilentlyContinue\'_x000D__x000A_</S>',
    '<S S="Error">Write-Error "boom" : boom_x000D__x000A_</S>',
    '<S S="Error">    + CategoryInfo  : NotSpecified: (:) [Write-Error]_x000D__x000A_</S>',
  ].join('')
  const cleaned = cleanClixml(failure)
  assert.ok(cleaned.includes('boom'), 'the real message survives')
  assert.ok(cleaned.includes('CategoryInfo'), 'diagnostic context survives')
  assert.ok(!cleaned.includes('CLIXML'), 'envelope is gone')
  assert.ok(!cleaned.includes('_x000D_'), 'escape codes are decoded')
  assert.ok(!cleaned.includes("$ProgressPreference"), 'our own prologue echo is dropped')

  // Non-CLIXML stderr must pass through untouched.
  assert.equal(cleanClixml('plain error\n'), 'plain error\n')
})

test('ssh-remote: literal CLIXML markers and errors outside progress envelopes survive', async () => {
  const xml = '#< CLIXML\r\n<Objs><Obj S="progress"><MS /></Obj></Objs>'
  for (const shell of ['posix', 'powershell']) {
    const stderr = `log: #< CLIXML\n${xml}\r\nparse error near line 12\n`
    const { ctx, registered } = fakeCtx({ stderr, exitCode: 1 })
    apply(ctx)
    const { text } = await registered[0].execute({ host: 'h', script: 'build', shell }, {})
    assert.match(text, /log: #< CLIXML/)
    assert.match(text, /parse error near line 12/)
    assert.equal(text.includes(xml), shell === 'posix')
  }
  assert.equal(cleanClixml('#< CLIXML\nfatal: incomplete log'), '#< CLIXML\nfatal: incomplete log')
  assert.equal(cleanClixml('#< CLIXML\n<Objs><S S="Warning">slow</S></Objs>\nactual error').includes('slow'), true)
})

test('ssh-remote: log excerpts do not create watchdog outcomes', async () => {
  const marker = '[remote watchdog: killed the process tree after 8000 ms]'
  for (const [shell, exitCode, timeoutMs, stdout, confirmed] of [
    ['posix', 0, 10000, `doc: ${marker}`, false], ['posix', 137, 10000, marker, false],
    ['powershell', 137, 2000, marker, false], ['powershell', 0, 10000, marker, false],
    ['powershell', 137, 10000, `doc: ${marker}`, false], ['powershell', 137, 10000, `${marker}\r\n`, true],
  ]) {
    const { ctx, registered } = fakeCtx({ stdout, exitCode })
    apply(ctx)
    const { text } = await registered[0].execute({ host: 'h', script: 'build', shell, timeoutMs }, {})
    assert.equal(text.includes('the remote program was killed'), confirmed, text)
  }
})

test('ssh-remote: posix watchdog runs the script under timeout(1) and keeps it off argv', () => {
  const inv = buildInvocation('ssh', { host: 'h', script: 'sleep 999\necho done', shell: 'posix', remoteTimeoutMs: 3_500 })
  assert.equal(inv.argv.at(-2), '-c', 'watchdog is a bash -c program')
  const program = inv.argv.at(-1)
  assert.ok(!program.includes('\n'), 'the watchdog stays one line: Windows OpenSSH mangles newlines in -c')
  assert.match(program, /timeout --signal=KILL 4 bash -s/, 'ceil(3500/1000) = 4 whole seconds')
  assert.ok(!program.includes('exec '), 'no exec: it swallowed the exit status on both transports')
  assert.match(program, /command -v timeout/, 'hosts without timeout(1) are detected')
  assert.match(program, /else echo '\[remote watchdog unavailable/, 'and still get to run the script')
  assert.equal(inv.stdin.data, 'sleep 999\necho done', 'the script still travels on stdin')
  assert.ok(!inv.argv.some(arg => arg.includes('sleep 999')), 'the script never enters argv')
})

test('ssh-remote: powershell watchdog re-launches the payload and kills the tree', () => {
  const inv = buildInvocation('ssh', { host: 'w', script: "Write-Output 'hi'", shell: 'powershell', remoteTimeoutMs: 5_000 })
  const outer = Buffer.from(inv.argv.at(-1), 'base64').toString('utf16le')
  assert.match(outer, /Start-Process/)
  assert.match(outer, /WaitForExit\(5000\)/, 'deadline in milliseconds')
  assert.match(outer, /taskkill\.exe \/PID \$dshChild\.Id \/T \/F/, 'kills the whole tree, not just the child')
  assert.match(outer, new RegExp(`exit ${String(REMOTE_TIMEOUT_EXIT_CODE)}`), 'a remote kill is distinguishable from a script failure')
  // The inner payload is base64, so the script text never appears verbatim.
  assert.ok(!outer.includes("Write-Output 'hi'"), 'the script is nested as base64, not inlined')
})

test('ssh-remote: watchdogSeconds rounds up and never returns 0', () => {
  assert.equal(watchdogSeconds(1), 1)
  assert.equal(watchdogSeconds(999), 1)
  assert.equal(watchdogSeconds(1_000), 1)
  assert.equal(watchdogSeconds(1_001), 2)
  assert.equal(watchdogSeconds(298_000), 298)
})

test('ssh-remote: without a remote deadline the invocation stays minimal', () => {
  const posix = buildInvocation('ssh', { host: 'h', script: 'ls', shell: 'posix' })
  assert.equal(posix.argv.at(-1), '-s', 'no watchdog means plain bash -s')
  const ps = buildInvocation('ssh', { host: 'w', script: 'ls', shell: 'powershell' })
  const program = Buffer.from(ps.argv.at(-1), 'base64').toString('utf16le')
  assert.ok(!program.includes('Start-Process'), 'no watchdog wrapper when no deadline is given')
})

test('ssh-remote: separates caller abort from timeout, avoids POSIX 137 false positive, and uses live workingDirectory', async () => {
  const { ctx, registered, captured } = fakeCtx({ exitCode: 137, stdout: 'child died\n' })
  ctx.get = key => key === 'workingDirectory' ? { get: () => '/live/workdir' } : undefined
  apply(ctx, { timeoutMs: 10_000 })
  const tool = registered[0]

  // 1) POSIX exit 137 without explicit [remote watchdog: marker must NOT claim watchdog kill; uses live cwd
  const r137 = await tool.execute(
    { host: 'h', script: 'kill -9 $$', shell: 'posix' },
    { agent: { session: { header: { cwd: '/stale/workdir' } } } },
  )
  assert.equal(captured[0].cwd, '/live/workdir')
  assert.match(r137.text, /\[exit code: 137;/)
  assert.doesNotMatch(r137.text, /\[remote watchdog:/)

  // 2) Caller abort reports [aborted: caller signal], NOT [timeout: ...]
  const abortCtrl = new AbortController()
  abortCtrl.abort(new Error('user cancelled'))
  const rAbort = await tool.execute({ host: 'h', script: 'sleep 10' }, { signal: abortCtrl.signal })
  assert.match(rAbort.text, /\[aborted: caller signal\]/)
  assert.doesNotMatch(rAbort.text, /\[timeout:/)
})
