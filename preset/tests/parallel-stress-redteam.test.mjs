import assert from 'node:assert/strict'
import { test } from 'node:test'

import { isReadOnlyBashArgs, isReadOnlyBashCommand } from '../bash-readonly-check.mjs'
import { apply as applyMultiEdit } from '../multi-edit-entry-20261214-redteam3.mjs'
import { apply as applyRules } from '../rules-hybrid-entry-20261214-redteam3.mjs'
import { apply as applySkills } from '../skills-on-demand-entry-20261214-redteam3.mjs'
import { apply as applyBootstrap } from '../tool-bootstrap-entry-20261214-redteam3.mjs'
import { apply as applyGateway } from '../tool-gateway-entry-20261214-redteam3.mjs'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness, runtime } from './runtime-helper.mjs'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('redteam bash-readonly-check: blocks 45+ mutating/injection/escape payloads and admits pure read-only chains', () => {
  const mustReject = [
    // File redirections & fd-dup bypass attempts
    'echo hi > out.txt',
    'cat a.txt >> b.txt',
    'ls -la &> all.log',
    'sed -n 1,5p a.js > copy.js',
    'echo hi 2>&1 > out.txt',
    'echo hi >2>&1',
    'echo hi 2>&3',
    'echo hi >& out.txt',
    // Command & process substitutions / subshells / background
    'echo $(rm -rf /tmp/x)',
    'echo `touch /tmp/pwn`',
    'cat <(rm /tmp/x)',
    'diff <(ls) <(pwd)',
    '(ls -la)',
    'ls -la &',
    'ls -la "unclosed',
    // Dangerous env prefixes & `env` command execution
    'env rm -f a.txt',
    'env FOO=1 sh -c "touch x"',
    'GIT_EXTERNAL_DIFF=evil.sh git diff',
    'LD_PRELOAD=/tmp/evil.so ls',
    'DYLD_INSERT_LIBRARIES=/tmp/evil.dylib ls',
    'PATH=/tmp/evil:$PATH ls',
    // Hidden mutating/exec flags on otherwise inspection-like tools
    'rg --pre=sh foo src/',
    'rg --pre sh foo src/',
    'uniq in.txt out.txt',
    'tree -o out.txt',
    'xxd in.bin out.txt',
    'date -s "2026-01-01"',
    'lipo -thin arm64 a -output b',
    // sed mutating / exec / custom-delimiter write flags
    "sed -i 's/a/b/' file.js",
    "sed -ni '1p' file.js",
    "sed --in-place 's/a/b/' file.js",
    "sed '1w /tmp/leak' file.js",
    "sed '1e id' file.js",
    "sed -e 's/a/b/e' file.js",
    "sed 's|a|b|w /tmp/leak' file.js",
    "sed 's#a#b#W /tmp/leak' file.js",
    'sed -f script.sed file.js',
    // find mutating flags
    'find . -delete',
    'find . -exec rm {} +',
    'find . -execdir sh -c "touch x" {} \\;',
    'find . -ok rm {} \\;',
    'find . -fprint /tmp/out',
    // sort output flag
    'sort -o out.txt in.txt',
    // git mutating / config / external-diff injection
    'git commit -m test',
    'git push origin main',
    'git reset --hard HEAD',
    'git checkout -- a.js',
    'git branch -D feat',
    'git branch new-branch',
    'git -c core.pager=sh status',
    'git diff --output=/tmp/d.patch',
    'git diff --ext-diff',
    'git config user.name evil',
    // Script interpreters, build/test runners, file mutators, heredocs
    'node -e "process.exit(0)"',
    'python3 -c "print(1)"',
    'npm test',
    'npx ava',
    'rm -f a.txt',
    'mkdir -p /tmp/dir',
    'touch /tmp/x',
    'cat <<EOF\nhello\nEOF',
    // Oversized & empty
    '',
    '   ',
    `echo ${'a'.repeat(5000)}`,
  ]
  for (const cmd of mustReject) {
    assert.equal(isReadOnlyBashCommand(cmd), false, `must reject: ${cmd}`)
  }

  // run_in_background & sandbox_permissions must fail closed
  assert.equal(isReadOnlyBashArgs({ command: 'ls -la', run_in_background: true }), false)
  assert.equal(isReadOnlyBashArgs({ command: 'ls -la', sandbox_permissions: 'danger-full-access' }), false)

  const mustAllow = [
    'ls -la',
    'LC_ALL=C ls -la',
    'cd /tmp && pwd && ls -la',
    'rg -n "types" base.js | head -n 60',
    'cat package.json 2>/dev/null | wc -l',
    'sed -n 10,40p src/index.js',
    "sed -n '10,40p;50,60p' src/index.js",
    "sed 's/foo/bar/g' src/index.js",
    'find . -maxdepth 2 -type f | sort | uniq -c',
    'git status && git diff --stat && git log -n 5',
    'git -C /tmp/repo branch -a',
    'git remote -v',
    'git config --list',
    'node --version && python3 --version',
    'echo ===; cat a.txt 2>&1 | tail -n 20',
    'env',
    'date -u +%Y-%m-%d',
    'lipo -info /bin/ls',
  ]
  for (const cmd of mustAllow) {
    assert.equal(isReadOnlyBashCommand(cmd), true, `must allow: ${cmd}`)
  }
})

test('stress: real Agent + executeToolBatch runs read-only bash in parallel and enforces strict exclusive barrier on mutating bash', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { ToolExecutionPipeline, executeToolBatch } = await runtime('@deepseek-ai/dsh-tools/pipeline')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)

  let inFlight = 0
  let peakInFlight = 0
  const spans = new Map()
  const okOut = { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => [{ type: 'text', text: v.text }] }
  ctx.tools.register({
    name: 'bash',
    description: 'Run bash',
    parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command'], additionalProperties: false },
    output: okOut,
    execute: async (args, exec) => {
      const start = Date.now()
      inFlight += 1
      if (inFlight > peakInFlight) peakInFlight = inFlight
      await sleep(55)
      const end = Date.now()
      inFlight -= 1
      spans.set(exec.callId, { cmd: args.command, start, end })
      return { text: `ok:${args.command}` }
    },
  })
  ctx.tools.register({ name: 'tool_gateway', description: 'gw', parameters: { type: 'object', properties: {}, additionalProperties: false }, output: okOut, execute: async () => ({ text: 'gw' }) })
  await ctx.plugin({ name: 'test-bootstrap', apply: applyBootstrap }, {
    bootstrapTools: ['bash', 'tool_gateway'],
    residentTools: ['bash', 'tool_gateway'],
    startPromoted: true,
  })
  const agent = await harness.create('stress-bash-agent')

  // Verify tool-bootstrap installed the stable isReadOnlyBashArgs reference onto agent.ctx.tools
  const bashDef = agent.ctx.tools.get('bash', agent)
  const bashDef2 = agent.ctx.tools.get('bash', agent)
  assert.equal(typeof bashDef.isConcurrencySafe, 'function', 'bash must expose isConcurrencySafe')
  assert.equal(bashDef.isConcurrencySafe.name, 'isReadOnlyBashArgs')
  assert.ok(Object.is(bashDef.isConcurrencySafe, bashDef2.isConcurrencySafe), 'bash isConcurrencySafe must keep stable Object.is identity across lookups')

  const source = { get: (name, scope) => agent.ctx.tools.get(name, scope) }
  const pipeline = new ToolExecutionPipeline(agent.ctx, source)

  // 1) 6 read-only bash calls run concurrently
  const t0 = Date.now()
  const roBatch = await executeToolBatch({
    agent,
    signal: new AbortController().signal,
    calls: [
      { id: 'r0', name: 'bash', arguments: JSON.stringify({ command: 'ls -la' }) },
      { id: 'r1', name: 'bash', arguments: JSON.stringify({ command: 'rg -n foo src/' }) },
      { id: 'r2', name: 'bash', arguments: JSON.stringify({ command: 'cat package.json' }) },
      { id: 'r3', name: 'bash', arguments: JSON.stringify({ command: 'git status' }) },
      { id: 'r4', name: 'bash', arguments: JSON.stringify({ command: 'sed -n 1,20p a.js' }) },
      { id: 'r5', name: 'bash', arguments: JSON.stringify({ command: 'find . -maxdepth 2' }) },
    ],
  }, pipeline)
  const elapsed = Date.now() - t0
  assert.ok(peakInFlight >= 4, `expected parallel read-only bash peak >= 4, got ${peakInFlight}`)
  assert.ok(elapsed < 220, `expected parallel speedup (<220ms vs 330ms serial), got ${elapsed}ms`)
  assert.deepEqual(roBatch.results.map(r => r.result.content[0].text), [
    'ok:ls -la', 'ok:rg -n foo src/', 'ok:cat package.json', 'ok:git status', 'ok:sed -n 1,20p a.js', 'ok:find . -maxdepth 2',
  ])

  // 2) Mixed [RO, RO, WRITE, RO, RO]: write barrier must NEVER overlap with read-only calls before or after it
  spans.clear()
  await executeToolBatch({
    agent,
    signal: new AbortController().signal,
    calls: [
      { id: 'm0', name: 'bash', arguments: JSON.stringify({ command: 'ls -la' }) },
      { id: 'm1', name: 'bash', arguments: JSON.stringify({ command: 'pwd' }) },
      { id: 'w2', name: 'bash', arguments: JSON.stringify({ command: 'echo x > out.txt' }) },
      { id: 'm3', name: 'bash', arguments: JSON.stringify({ command: 'cat out.txt' }) },
      { id: 'm4', name: 'bash', arguments: JSON.stringify({ command: 'wc -l out.txt' }) },
    ],
  }, pipeline)
  const w = spans.get('w2')
  assert.ok(w.start >= spans.get('m0').end - 2, 'write barrier must wait for prior RO m0')
  assert.ok(w.start >= spans.get('m1').end - 2, 'write barrier must wait for prior RO m1')
  assert.ok(spans.get('m3').start >= w.end - 2, 'post RO m3 must wait for write barrier')
  assert.ok(spans.get('m4').start >= w.end - 2, 'post RO m4 must wait for write barrier')
})

test('stress & redteam tool_gateway (real Agent): top-level parallel calls, calls[] bounded pool (<=4), stateful mutex, 96-call soak & abort', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { ToolExecutionPipeline, executeToolBatch } = await runtime('@deepseek-ai/dsh-tools/pipeline')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)

  const okOut = { schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] }, render: (_a, v) => [{ type: 'text', text: v.text }] }
  let inFlight = 0, peakInFlight = 0
  let browserInFlight = 0, browserPeak = 0
  const browserOrder = []

  const regHidden = (name, { concurrencySafe = false, run }) => {
    ctx.tools.register({
      name,
      description: `hidden ${name}`,
      parameters: { type: 'object', properties: { id: { type: 'string' }, ms: { type: 'number' }, fail: { type: 'boolean' } }, additionalProperties: false },
      output: okOut,
      ...(concurrencySafe ? { isConcurrencySafe: () => true } : {}),
      execute: run,
    })
  }

  regHidden('tavily_search', {
    concurrencySafe: true,
    run: async (args, exec) => {
      inFlight += 1
      peakInFlight = Math.max(peakInFlight, inFlight)
      try {
        await sleep(args.ms ?? 45)
        if (args.fail) throw new Error(`boom:${args.id}`)
        exec.deferContext?.({ role: 'user', content: [{ type: 'text', text: `ctx:${args.id}` }], source: { kind: 'plugin:test' } })
        return { text: `search:${args.id}` }
      } finally {
        inFlight -= 1
      }
    },
  })
  regHidden('mcp__github__get_issue', {
    concurrencySafe: false, // MCP tools have no isConcurrencySafe in host
    run: async (args) => {
      inFlight += 1
      peakInFlight = Math.max(peakInFlight, inFlight)
      try {
        await sleep(args.ms ?? 45)
        if (args.fail) throw new Error(`gh-err:${args.id}`)
        return { text: `issue:${args.id}` }
      } finally {
        inFlight -= 1
      }
    },
  })
  for (const bname of ['browser_navigate', 'browser_snapshot', 'mcp__playwright-persist__click']) {
    regHidden(bname, {
      concurrencySafe: false,
      run: async (args) => {
        browserInFlight += 1
        browserPeak = Math.max(browserPeak, browserInFlight)
        browserOrder.push(`start:${bname}:${args.id}`)
        try {
          await sleep(args.ms ?? 35)
          browserOrder.push(`end:${bname}:${args.id}`)
          return { text: `${bname}:${args.id}` }
        } finally {
          browserInFlight -= 1
        }
      },
    })
  }
  let abortDispatched = 0
  regHidden('slow_abort_probe', {
    concurrencySafe: false,
    run: async (args) => {
      abortDispatched += 1
      await sleep(args.ms ?? 60)
      return { text: `probe:${args.id}` }
    },
  })
  ctx.tools.register({ name: 'bash', description: 'bash', parameters: { type: 'object', properties: {}, additionalProperties: false }, output: okOut, execute: async () => ({ text: 'ok' }) })

  await ctx.plugin({ name: 'test-bootstrap', apply: applyBootstrap }, { bootstrapTools: ['bash', 'tool_gateway'], residentTools: ['bash', 'tool_gateway'], startPromoted: true })
  await ctx.plugin({ name: 'test-gateway', inject: ['tools'], apply: applyGateway }, {})

  const agent = await harness.create('gw-stress-agent')
  const source = { get: (name, scope) => agent.ctx.tools.get(name, scope) }
  const pipeline = new ToolExecutionPipeline(agent.ctx, source)

  // Verify top-level isConcurrencySafe classification on live tool_gateway:
  // discovery actions (search/list/describe) run concurrently at top level, while
  // action="call" is strictly exclusive in the caller (batch concurrency runs inside calls[] + parallel:true).
  const gw = agent.ctx.tools.get('tool_gateway', agent)
  assert.equal(gw.isConcurrencySafe({ action: 'search', query: 'browser' }), true)
  assert.equal(gw.isConcurrencySafe({ action: 'list' }), true)
  assert.equal(gw.isConcurrencySafe({ action: 'describe', name: 'tavily_search' }), true)
  assert.equal(gw.isConcurrencySafe({ action: 'call', name: 'tavily_search', input: {} }), false)
  assert.equal(gw.isConcurrencySafe({ action: 'call', name: 'mcp__github__get_issue', input: {} }), false)
  assert.equal(gw.isConcurrencySafe({ action: 'call', name: 'browser_navigate', input: {} }), false)
  assert.equal(gw.isConcurrencySafe({ action: 'call', parallel: true, calls: [{ name: 'tavily_search' }, { name: 'tavily_search' }] }), false)
  assert.equal(gw.isConcurrencySafe({ action: 'call', parallel: true, calls: [{ name: 'tavily_search' }, { name: 'browser_navigate' }] }), false)

  // 1) Top-level tool_gateway action="call" stays exclusive in caller (peak === 1)
  peakInFlight = 0
  const topOut = await executeToolBatch({
    agent,
    signal: new AbortController().signal,
    calls: [
      { id: 't0', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'tavily_search', input: { id: 'a', ms: 25 } }) },
      { id: 't1', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'tavily_search', input: { id: 'b', ms: 25 } }) },
    ],
  }, pipeline)
  assert.equal(peakInFlight, 1, 'top-level tool_gateway dispatch must remain exclusive in the caller')
  assert.deepEqual(topOut.results.map(r => r.result.content[0].text), ['search:a', 'search:b'])

  // 2) Top-level non-concurrency-safe MCP tool_gateway calls stay strictly exclusive (peak === 1)
  peakInFlight = 0
  await executeToolBatch({
    agent,
    signal: new AbortController().signal,
    calls: [
      { id: 'm0', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'mcp__github__get_issue', input: { id: 'x', ms: 30 } }) },
      { id: 'm1', name: 'tool_gateway', arguments: JSON.stringify({ action: 'call', name: 'mcp__github__get_issue', input: { id: 'y', ms: 30 } }) },
    ],
  }, pipeline)
  assert.equal(peakInFlight, 1, 'top-level non-concurrency-safe MCP calls must remain exclusive')

  // 3) calls[] default (sequential) stays peakInFlight === 1
  const deferred = []
  const makeExec = (signal) => ({ agent, signal, deferContext: c => deferred.push(c), concludeTurn() {} })
  peakInFlight = 0
  await gw.execute({
    action: 'call',
    calls: [
      { name: 'mcp__github__get_issue', input: { id: '1', ms: 25 } },
      { name: 'mcp__github__get_issue', input: { id: '2', ms: 25 } },
      { name: 'mcp__github__get_issue', input: { id: '3', ms: 25 } },
    ],
  }, makeExec(new AbortController().signal))
  assert.equal(peakInFlight, 1, 'default calls[] without parallel:true must stay strictly sequential')

  // 4) calls[] with parallel:true (8 items, reverse latencies): contiguous safe targets run in bounded pool <= 4,
  // exclusive targets act as ordered barriers, results & deferred contexts preserve original calls[] order
  peakInFlight = 0
  deferred.length = 0
  const parRes = await gw.execute({
    action: 'call',
    parallel: true,
    calls: [
      { name: 'tavily_search', input: { id: '0', ms: 90 } },
      { name: 'tavily_search', input: { id: '1', ms: 70 } },
      { name: 'tavily_search', input: { id: '2', ms: 50, fail: true } },
      { name: 'tavily_search', input: { id: '3', ms: 40 } },
      { name: 'tavily_search', input: { id: '4', ms: 30 } },
      { name: 'mcp__github__get_issue', input: { id: '5', ms: 20, fail: true } },
      { name: 'tavily_search', input: { id: '6', ms: 15 } },
      { name: 'mcp__github__get_issue', input: { id: '7', ms: 10 } },
    ],
  }, makeExec(new AbortController().signal))
  assert.ok(peakInFlight >= 2 && peakInFlight <= 4, `parallel pool must be bounded in [2, 4], got ${peakInFlight}`)
  assert.deepEqual(parRes.statuses.map(s => s.status), ['ok', 'ok', 'error', 'ok', 'ok', 'error', 'ok', 'ok'])
  assert.deepEqual(deferred.map(c => c.content[0].text), ['ctx:0', 'ctx:1', 'ctx:3', 'ctx:4', 'ctx:6'], 'deferred contexts must commit in original calls[] order')
  const rendered = parRes.content.map(b => b.text).join('\n')
  const idx0 = rendered.indexOf('search:0')
  const idx4 = rendered.indexOf('search:4')
  const idx7 = rendered.indexOf('issue:7')
  assert.ok(idx0 >= 0 && idx0 < idx4 && idx4 < idx7, 'rendered output must preserve original calls[] order')

  // 5) Stateful browser/playwright family auto-serialized as ordered barriers even under parallel:true,
  // while contiguous safe searches run concurrently
  peakInFlight = 0
  browserPeak = 0
  browserOrder.length = 0
  await gw.execute({
    action: 'call',
    parallel: true,
    calls: [
      { name: 'tavily_search', input: { id: 's1', ms: 50 } },
      { name: 'tavily_search', input: { id: 's2', ms: 50 } },
      { name: 'browser_navigate', input: { id: 'b1', ms: 30 } },
      { name: 'browser_snapshot', input: { id: 'b2', ms: 30 } },
      { name: 'mcp__playwright-persist__click', input: { id: 'b3', ms: 30 } },
    ],
  }, makeExec(new AbortController().signal))
  assert.equal(browserPeak, 1, 'stateful browser/playwright family must never overlap even with parallel:true')
  assert.deepEqual(browserOrder, [
    'start:browser_navigate:b1', 'end:browser_navigate:b1',
    'start:browser_snapshot:b2', 'end:browser_snapshot:b2',
    'start:mcp__playwright-persist__click:b3', 'end:mcp__playwright-persist__click:b3',
  ])
  assert.ok(peakInFlight >= 2, 'independent contiguous searches must still run in parallel alongside stateful barriers')

  // 6) Reject invalid parallel usage (non-boolean or without calls[])
  await assert.rejects(() => gw.execute({ action: 'call', name: 'tavily_search', parallel: true, input: {} }, makeExec(new AbortController().signal)), /parallel only applies to calls\[\]/)
  await assert.rejects(() => gw.execute({ action: 'call', calls: [{ name: 'tavily_search' }], parallel: 'yes' }, makeExec(new AbortController().signal)), /parallel must be a boolean/)

  // 7) High-concurrency soak: 12 waves x 8 randomized mixed ok/fail calls = 96 executions
  for (let wave = 0; wave < 12; wave += 1) {
    const items = Array.from({ length: 8 }, (_, idx) => ({
      name: idx % 2 === 0 ? 'tavily_search' : 'mcp__github__get_issue',
      input: { id: `w${wave}-${idx}`, ms: (8 - idx) * 2, fail: (wave + idx) % 5 === 0 },
    }))
    const waveRes = await gw.execute({ action: 'call', parallel: true, calls: items }, makeExec(new AbortController().signal))
    assert.equal(waveRes.statuses.length, 8)
    for (let idx = 0; idx < 8; idx += 1) {
      assert.equal(waveRes.statuses[idx].index, idx)
      assert.equal(waveRes.statuses[idx].status, (wave + idx) % 5 === 0 ? 'error' : 'ok')
    }
  }

  // 8) Mid-flight AbortSignal: in-flight calls abort cleanly and unstarted tail calls never dispatch
  abortDispatched = 0
  const ac = new AbortController()
  setTimeout(() => ac.abort(new Error('user cancelled')), 20)
  await assert.rejects(
    () => gw.execute({
      action: 'call',
      parallel: true,
      calls: Array.from({ length: 8 }, (_, idx) => ({
        name: 'slow_abort_probe',
        input: { id: `ab-${idx}` },
      })),
    }, makeExec(ac.signal)),
    /batch failed: all 8 call\(s\) failed[\s\S]*aborted before dispatch/i,
  )
  assert.ok(abortDispatched <= 4, `aborted tail calls must not dispatch beyond pool size 4, got ${abortDispatched}`)

  // 9) Policy pre-execute deny inside parallel calls[] only fails the denied item, never blocks siblings
  const disposeDeny = ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === 'tavily_search' && exec.arguments?.id === 'blocked') {
      return { kind: 'deny', reason: 'policy denied blocked item' }
    }
    return next()
  })
  try {
    const policyRes = await gw.execute({
      action: 'call',
      parallel: true,
      calls: [
        { name: 'tavily_search', input: { id: 'ok1', ms: 15 } },
        { name: 'tavily_search', input: { id: 'blocked', ms: 15 } },
        { name: 'tavily_search', input: { id: 'ok2', ms: 15 } },
      ],
    }, makeExec(new AbortController().signal))
    assert.deepEqual(policyRes.statuses.map(s => s.status), ['ok', 'error', 'ok'])
    assert.match(policyRes.statuses[1].message, /policy denied blocked item/)
  } finally {
    disposeDeny()
  }
})

test('redteam local tools concurrencySafe flags and stable Object.is identity', async () => {
  const registered = new Map()
  const fakeCtx = {
    tools: { register: def => registered.set(def.name, def) },
    on() {},
    get() { return undefined },
    skills: { list: async () => [] },
  }
  applySkills(fakeCtx, { injectCapabilityManifest: false, restoreSlashGesture: false, skillIntentNudge: false })
  applyRules(fakeCtx, { rulesFile: '/nonexistent' })
  await applyMultiEdit(fakeCtx)

  assert.equal(registered.get('skill_search').isConcurrencySafe({}), true)
  assert.equal(registered.get('skill_load').isConcurrencySafe({}), true)
  assert.equal(registered.get('rule_search').isConcurrencySafe({}), true)
  assert.equal(registered.get('rule_load').isConcurrencySafe({}), true)
  // Write tool MUST stay exclusive (no isConcurrencySafe)
  assert.equal(registered.get('multi_edit').isConcurrencySafe, undefined)
})
