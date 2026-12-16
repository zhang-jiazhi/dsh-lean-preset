import assert from 'node:assert/strict'
import { test } from 'node:test'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { apply, normalizeToolArguments } from '../tool-call-normalizer.mjs'
import { composableTools, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, mountToolsTestDependencies, runtime } from './runtime-helper.mjs'

test('subagent empty route fields mean "inherit", not a validation error', () => {
  assert.deepEqual(
    normalizeToolArguments('subagent', { prompt: 'x', provider: '', model: '', reasoning_effort: '  ' }),
    { prompt: 'x' },
  )
  assert.deepEqual(
    normalizeToolArguments('subagent_fork', { prompt: 'x', provider: 'agentrouter', model: 'gpt-6', reasoning_effort: 'high' }),
    { prompt: 'x', provider: 'agentrouter', model: 'gpt-6', reasoning_effort: 'high' },
  )
  assert.deepEqual(normalizeToolArguments('list_subagent_models', { provider: '', model: '' }), {})
  for (const name of ['subagent', 'subagent_fork']) {
    const explicit = { prompt: 'fixture', provider: 'chosen', model: 'explicit', reasoning_effort: 'medium' }
    assert.deepEqual(normalizeToolArguments(name, Object.freeze({ ...explicit })), explicit)
    const partial = { prompt: 'fixture', provider: 'chosen' }
    assert.deepEqual(normalizeToolArguments(name, { ...partial, model: '', reasoning_effort: '' }), partial)
  }
})

test('bash gets a description and never escalates without a justification', () => {
  assert.deepEqual(normalizeToolArguments('bash', { command: 'ls -la' }), {
    command: 'ls -la',
    description: 'Run ls -la',
  })
  // Valid escalation with an explicit reason is preserved.
  assert.deepEqual(normalizeToolArguments('bash', {
    command: 'mkdir x', description: 'Create directory', sandbox_permissions: 'workspace-write', justification: 'The task needs a workspace write.',
  }), {
    command: 'mkdir x', description: 'Create directory', sandbox_permissions: 'workspace-write', justification: 'The task needs a workspace write.',
  })
  // No justification: drop the optional escalation, run under the current sandbox.
  assert.deepEqual(normalizeToolArguments('bash', {
    command: 'mkdir x', description: 'Create directory', sandbox_permissions: 'workspace-write',
  }), {
    command: 'mkdir x', description: 'Create directory',
  })
  // Invalid enum and orphan justification are removed.
  assert.deepEqual(normalizeToolArguments('bash', {
    command: 'ls', justification: 'orphan', sandbox_permissions: 'root',
  }), {
    command: 'ls', description: 'Run ls',
  })
})

test('escalation is kept only when strictly wider than the standing mode', () => {
  const args = { command: 'ls', description: 'List files', sandbox_permissions: 'workspace-write', justification: 'Needs a workspace write.' }
  assert.equal(normalizeToolArguments('bash', args, 'read-only').sandbox_permissions, 'workspace-write')
  assert.equal(normalizeToolArguments('bash', args, 'workspace-write').sandbox_permissions, undefined)
  assert.equal(normalizeToolArguments('bash', args, 'danger-full-access').sandbox_permissions, undefined)
  assert.equal(normalizeToolArguments('bash', { ...args, sandbox_permissions: 'danger-full-access' }, 'workspace-write').sandbox_permissions, 'danger-full-access')
})

test('run_code removes redundant blank approval fields only under a known sufficient policy', () => {
  const base = { code: 'inspect(42)', description: 'Check the fixture value', timeoutMs: 120000 }
  const args = Object.freeze({ ...base, sandbox_permissions: 'workspace-write', justification: '' })
  assert.deepEqual(normalizeToolArguments('run_code', args, 'danger-full-access'), base)
  assert.deepEqual(normalizeToolArguments('run_code', { ...args, justification: '  ' }, 'workspace-write'), base)
  assert.equal(normalizeToolArguments('run_code', base, 'workspace-write'), base)
  for (const mode of ['read-only', 'unknown', undefined]) {
    assert.deepEqual(normalizeToolArguments('run_code', args, mode), args)
  }
  const wider = { ...args, sandbox_permissions: 'danger-full-access', justification: 'The program needs a wider mode.' }
  assert.deepEqual(normalizeToolArguments('run_code', wider, 'workspace-write'), wider)
  assert.deepEqual(normalizeToolArguments('run_code', { ...wider, justification: '' }, 'workspace-write'), { ...wider, justification: '' })
})

test('mutating file tools also never escalate without a justification', () => {
  assert.deepEqual(normalizeToolArguments('write', {
    file_path: '/tmp/a', content: 'x', sandbox_permissions: 'workspace-write',
  }), {
    file_path: '/tmp/a', content: 'x',
  })
  assert.deepEqual(normalizeToolArguments('edit', {
    file_path: '/tmp/a', old_string: 'a', new_string: 'b', justification: 'orphan',
  }), {
    file_path: '/tmp/a', old_string: 'a', new_string: 'b',
  })
  assert.deepEqual(normalizeToolArguments('apply_patch', {
    input: '*** Begin Patch\n*** End Patch', sandbox_permissions: 'workspace-write',
  }), { input: '*** Begin Patch\n*** End Patch' })
  const patch = { input: '*** Begin Patch\n*** End Patch', sandbox_permissions: 'danger-full-access', justification: 'The approved operation needs wider access.' }
  assert.deepEqual(normalizeToolArguments('apply_patch', patch, 'workspace-write'), patch)
})

test('leading ~ is expanded only when it is the whole path or first segment', () => {
  assert.equal(normalizeToolArguments('read', { file_path: '~/notes/a.md' }).file_path, join(homedir(), 'notes/a.md'))
  assert.equal(normalizeToolArguments('edit', { file_path: '~' }).file_path, homedir())
  assert.equal(normalizeToolArguments('bash', { command: 'pwd', workdir: '~/repo' }).workdir, join(homedir(), 'repo'))
  assert.equal(normalizeToolArguments('read', { file_path: 'project/~/a.md' }).file_path, 'project/~/a.md')
})

test('edit failures carry a read-before-edit recovery hint', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const run = (name, text, isError = true) => hooks.get('tools/execute')(
    { name, arguments: {} },
    async () => ({ isError, content: [{ type: 'text', text }] }),
  )
  const notRead = await run('edit', 'Error: cannot modify "a.ts": file has not been read — read the file, then retry')
  assert.match(notRead.content.at(-1).text, /`read` tool/)
  const changed = await run('edit', 'Error: cannot edit "a.ts": file changed since it was read — re-read the file, then retry')
  assert.match(changed.content.at(-1).text, /call `read` again/)
  const oldString = await run('write', 'Error: old_string was not found in "a.ts"')
  assert.match(oldString.content.at(-1).text, /literal text/)
  const success = await run('edit', 'Edited a.ts', false)
  assert.equal(success.content.length, 1)
  const bash = await run('bash', 'Error: file has not been read')
  assert.equal(bash.content.length, 1)
  // alpha.1 ToolFailure carries info.code; the hint must route by code even
  // when the legacy message text is absent or localized.
  const byCode = await hooks.get('tools/execute')(
    { name: 'edit', arguments: {} },
    async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Error: cannot modify "a.ts"' }],
      error: { message: 'cannot modify "a.ts"', info: { name: 'FsError', code: 'FS_NOT_OBSERVED' } },
    }),
  )
  assert.match(byCode.content.at(-1).text, /`read` tool/)
})

test('bash TTY/timeout failures point at terminal/background alternatives', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const run = text => hooks.get('tools/execute')(
    { name: 'bash', arguments: { command: 'python' } },
    async () => ({ isError: true, content: [{ type: 'text', text }] }),
  )
  const tty = await run('Error: stdin is not a tty')
  assert.match(tty.content.at(-1).text, /terminal_\*/)
  // lean has no dev_tool_search; naming it sends the model to an unmounted tool.
  assert.match(tty.content.at(-1).text, /tool_gateway action="search"/)
  assert.doesNotMatch(tty.content.at(-1).text, /dev_tool_search/)
  const timeout = await run('Error: command timed out')
  assert.match(timeout.content.at(-1).text, /run_in_background/)
  assert.match(timeout.content.at(-1).text, /collect with job_output/)
  assert.match(timeout.content.at(-1).text, /wait: true/)
  const invalid = await run('Error: invalid timeoutMs: expected a positive number')
  assert.equal(invalid.content.length, 1)
  const success = await hooks.get('tools/execute')(
    { name: 'bash', arguments: { command: 'true' } },
    async () => ({ isError: false, content: [{ type: 'text', text: 'timeout is a word in output' }] }),
  )
  assert.equal(success.content.length, 1)
})

test('hints fall back to error.message when content is empty', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const out = await hooks.get('tools/execute')(
    { name: 'edit', arguments: {} },
    async () => ({ isError: true, content: [], error: { message: 'file has not been read' } }),
  )
  assert.match(out.content.at(-1).text, /`read` tool/)
})

test('a missing read path points at locating it instead of guessing again', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const run = (name, text, code) => hooks.get('tools/execute')(
    { name, arguments: {} },
    async () => ({ isError: true, content: [{ type: 'text', text }], ...(code === undefined ? {} : { error: { info: { code } } }) }),
  )
  const missing = await run('read', 'Error: cannot read "/repo/src/gone.cpp": not found', 'FS_NOT_FOUND')
  assert.match(missing.content.at(-1).text, /`glob`/)
  assert.doesNotMatch(missing.content.at(-1).text, /tool_gateway/)
  assert.match(missing.content.at(-1).text, /do not guess|instead of guessing/i)
  // Only a missing path gets this hint; other read failures keep their text.
  const other = await run('read', 'Error: permission denied')
  assert.equal(other.content.length, 1)
  const success = await run('read', 'file body mentions not found in prose')
  assert.equal(success.content.length, 1)
})

test('tools/execute hook replaces arguments before the tool body validates them', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const exec = { name: 'subagent', arguments: { prompt: 'x', provider: '', model: '' } }
  let calls = 0
  const result = await hooks.get('tools/execute')(exec, async () => { calls += 1; return 'ok' })
  assert.equal(result, 'ok')
  assert.equal(calls, 1)
  assert.deepEqual(exec.arguments, { prompt: 'x' })
})

test('web_fetch timeout and cross-origin redirect failures get targeted recovery hints without false positives', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const run = (text, code, isError = true) => hooks.get('tools/execute')(
    { name: 'web_fetch', arguments: { url: 'https://example.com' } },
    async () => ({ isError, content: [{ type: 'text', text }], ...(code ? { error: { info: { code } } } : {}) }),
  )
  const timeoutByCode = await run('Error: fetch failed', 'WEB_FETCH_CONNECTION_TIMEOUT')
  assert.match(timeoutByCode.content.at(-1).text, /deepseek_fetch/)
  const webTimeoutCode = await run('Error: request aborted', 'WEB_FETCH_TIMEOUT')
  assert.match(webTimeoutCode.content.at(-1).text, /deepseek_fetch/)
  const timeoutByText = await run('Error: tool call timed out after 30000ms')
  assert.match(timeoutByText.content.at(-1).text, /deepseek_fetch/)
  const redirect = await run('Error: cross-origin redirect to https://www.anthropic.com is not followed automatically', 'WEB_REDIRECT_BLOCKED')
  assert.match(redirect.content.at(-1).text, /cross-origin redirects/)
  // P2-5: same-origin redirect loop and coded non-timeout errors must NOT false-positive
  const redirectLoop = await run('Error: exceeded the maximum of 5 redirects', 'WEB_REDIRECT_BLOCKED')
  assert.equal(redirectLoop.content.length, 1)
  const invalidUrl = await run('Error: invalid URL: http://[::1]:bad/timed out', 'WEB_INVALID_URL')
  assert.equal(invalidUrl.content.length, 1)
  const other = await run('Error: HTTP 404 Not Found')
  assert.equal(other.content.length, 1)
  const ok = await run('timed out mentioned in page body', undefined, false)
  assert.equal(ok.content.length, 1)
})

test('subagent route failures distinguish subagent_fork disabled selection, disallowed route, and pair coupling', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const run = (name, text, code, isError = true) => hooks.get('tools/execute')(
    { name, arguments: { prompt: 'x', reasoning_effort: 'high' } },
    async () => ({ isError, content: [{ type: 'text', text }], ...(code ? { error: { info: { code } } } : {}) }),
  )
  // Real dsh-tool-subagent appends ROUTE_DISCOVERY_HINT (`Call \`list_subagent_models\`...`) to pair-coupling errors too!
  const effort = await run('subagent', 'Error: child LLM `reasoning_effort` requires both `provider` and `model`; supply both or omit all three fields. Call `list_subagent_models`, if available, to see the routes you may select.')
  assert.match(effort.content.at(-1).text, /omit provider, model, and reasoning_effort together/)
  assert.doesNotMatch(effort.content.at(-1).text, /in LEAN, `list_subagent_models` is behind/)
  const pairOnly = await run('subagent', 'Error: child LLM `provider` and `model` must be supplied together. Call `list_subagent_models`, if available, to see the routes you may select.')
  assert.match(pairOnly.content.at(-1).text, /omit provider, model, and reasoning_effort together/)
  const disallowed = await run('subagent', 'Error: child LLM route "foo/bar" is not allowed by the current subagent model selection. Call `list_subagent_models`, if available, to see the routes you may select.', 'MODEL_ROUTE_NOT_ALLOWED')
  assert.match(disallowed.content.at(-1).text, /in LEAN, `list_subagent_models` is behind tool_gateway/)
  const forkDisabled = await run('subagent_fork', 'Error: child model selection is disabled for this tool instance', 'MODEL_SELECTION_DISABLED')
  assert.match(forkDisabled.content.at(-1).text, /child model selection is disabled/)
  assert.doesNotMatch(forkDisabled.content.at(-1).text, /list_subagent_models/)
  const forkPair = await run('subagent_fork', 'Error: child LLM `reasoning_effort` requires both `provider` and `model`; supply both or omit all three fields. Call `list_subagent_models`, if available, to see the routes you may select.')
  assert.match(forkPair.content.at(-1).text, /omit provider, model, and reasoning_effort together/)
  const other = await run('subagent', 'Error: depth limit reached')
  assert.equal(other.content.length, 1)
})

test('mixed-refusal apply_patch failure text still gets read-before-edit hint when code is FS_NOT_FOUND', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const out = await hooks.get('tools/execute')(
    { name: 'apply_patch', arguments: {} },
    async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Patch rejected before any change (2 problems):\n- operation 1 (update missing.js, patch line 2): not found\n- operation 2 (update real.js, patch line 6): cannot patch "real.js": hunk at patch line 7 (oldLines) does not match — foo' }],
      error: { info: { code: 'FS_NOT_FOUND' } },
    }),
  )
  assert.match(out.content.at(-1).text, /re-read the exact region/)
})

test('opt7: apply_patch PatchParseError gets a patch syntax recovery hint', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const out = await hooks.get('tools/execute')(
    { name: 'apply_patch', arguments: {} },
    async () => ({
      isError: true,
      content: [{ type: 'text', text: "Error: Invalid patch at line 9: Expected a context (' '), added ('+'), removed ('-') line, or '@@'" }],
    }),
  )
  assert.match(out.content.at(-1).text, /\*\*\* Begin Patch/)
  assert.match(out.content.at(-1).text, /\*\*\* Update File/)
  assert.match(out.content.at(-1).text, /prefix every hunk line/)
})

test('残缺的 apply_patch 参数送回恢复提示，同一轮可提交完整补丁', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')
  const { defineTool } = await runtime('@deepseek-ai/dsh-tools')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  apply(ctx)

  const malformed = '{"input":"*** 开始打补丁","justification":"private-fragment'
  const valid = '*** Begin Patch\n*** Add File: fixture.txt\n+fixture\n*** End Patch'
  const inputs = []
  ctx.tools.register(defineTool({
    name: 'apply_patch', description: 'test patch', parameters: { input: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) {
      inputs.push(args.input)
      return 'patch body ran'
    },
  }))

  let requests = 0
  let errorSeen
  class Adapter extends LlmAdapter {
    async *stream(options) {
      requests += 1
      if (requests <= 2) {
        if (requests === 2) errorSeen = JSON.stringify(options.messages.filter(message => message.role === 'tool'))
        const block = {
          type: 'tool-call', id: `patch-call-${requests}`, name: 'apply_patch',
          arguments: requests === 1 ? malformed : JSON.stringify({ input: valid }),
        }
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'done' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['patch-args-fixture'], new Adapter())
  const loop = await mountAgentLoopTestHarness(ctx)
  const agent = await loop.create('patch-args-fixture', { provider: 'patch-args-fixture', model: 'fixture' })
  agent.followup({ id: 'patch-fixture-start', role: 'user', source: { kind: 'plugin', plugin: 'fixture' }, content: [{ type: 'text', text: 'Run the patch fixture.' }] })
  await agent.whenIdle()

  assert.equal(requests, 3)
  assert.deepEqual(inputs, [valid])
  assert.match(errorSeen, /complete JSON object/)
  assert.match(errorSeen, /smaller patch/)
  assert.match(errorSeen, /\*\*\* Begin Patch/)
  assert.doesNotMatch(errorSeen, /private-fragment/)
  assert.equal(agent.session.ownEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind, 'completed')
})

test('20261203-async-jobs-v2: job_output caps wait timeout_ms, hints JOB_NOT_FOUND, and FS_PATCH_MISMATCH recommends edit', async () => {
  const hooks = new Map()
  apply({ on: (name, fn) => hooks.set(name, fn) })
  const execHook = hooks.get('tools/execute')

  // 1) wait: true with huge timeout_ms gets capped to 15000ms.
  const execLarge = { name: 'job_output', arguments: { job_id: 'job-1', wait: true, timeout_ms: 900_000 } }
  await execHook(execLarge, async () => ({
    isError: false,
    content: [{ type: 'text', text: '[status: running]\nstill building...' }],
  }))
  assert.equal(execLarge.arguments.timeout_ms, 15_000)

  // 2) Short wait timeout_ms <= 15000 is preserved, and wait: false leaves timeout_ms untouched.
  const execShort = { name: 'job_output', arguments: { job_id: 'job-2', wait: true, timeout_ms: 5000 } }
  await execHook(execShort, async () => ({ isError: false, content: [{ type: 'text', text: '[status: completed]' }] }))
  assert.equal(execShort.arguments.timeout_ms, 5000)

  const execNoWait = { name: 'job_output', arguments: { job_id: 'job-3', wait: false, timeout_ms: 60_000 } }
  await execHook(execNoWait, async () => ({ isError: false, content: [{ type: 'text', text: 'ok' }] }))
  assert.equal(execNoWait.arguments.timeout_ms, 60_000)

  // 3) JOB_NOT_FOUND explains in-memory host job store reset on restart.
  const missingJob = await execHook(
    { name: 'job_output', arguments: { job_id: 'bash-old' } },
    async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Error: unknown job bash-old' }],
      error: { info: { name: 'JobError', code: 'JOB_NOT_FOUND' } },
    }),
  )
  assert.match(missingJob.content.at(-1).text, /host memory only/i)
  assert.match(missingJob.content.at(-1).text, /job_list/)

  // 4) FS_PATCH_MISMATCH recommends falling back to edit on repeated single-file failures.
  const mismatch = await execHook(
    { name: 'apply_patch', arguments: {} },
    async () => ({
      isError: true,
      content: [{ type: 'text', text: 'Error: hunk does not match' }],
      error: { info: { code: 'FS_PATCH_MISMATCH' } },
    }),
  )
  assert.match(mismatch.content.at(-1).text, /switch to `edit`/)
  assert.match(mismatch.content.at(-1).text, /do not resend the same patch/i)
  assert.match(mismatch.content.at(-1).text, /single update with one hunk/)
})

test('Team 列表修正冗余 false，保留明确的无负责人过滤并拒绝矛盾条件', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { defineTool } = await runtime('@deepseek-ai/dsh-tools')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolsTestDependencies(ctx)
  apply(ctx)
  const seen = []
  ctx.tools.register(defineTool({
    name: 'team_task_list', description: 'Test Team board filters',
    parameters: { owner: { type: 'string' }, unowned: { type: 'boolean' }, status: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    async execute(args) {
      if (args.owner !== undefined && args.unowned !== undefined) throw new Error('owner and unowned filters cannot be combined')
      seen.push(args)
      return 'ok'
    },
  }))
  const run = async (id, args) => (await ctx.tools.execute({
    calls: [{ id, name: 'team_task_list', arguments: JSON.stringify(args) }], signal: new AbortController().signal,
  })).results[0].result

  assert.equal((await run('owner', { owner: 'worker', unowned: false, status: 'pending' })).isError, false)
  assert.equal((await run('owned', { unowned: false })).isError, false)
  assert.equal((await run('unowned', { unowned: true })).isError, false)
  const contradiction = await run('contradiction', { owner: 'worker', unowned: true })
  assert.equal(contradiction.isError, true)
  assert.match(contradiction.content[0].text, /omit \"unowned\" when filtering by \"owner\"/)
  const emptyOwner = await run('empty-owner', { owner: '', unowned: false })
  assert.equal(emptyOwner.isError, true)
  assert.deepEqual(seen, [{ owner: 'worker', status: 'pending' }, { unowned: false }, { unowned: true }])
})

test('Team 同步等待的超时回执提示转为事件等待，正常收信和等待参数保持不变', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { defineTool } = await runtime('@deepseek-ai/dsh-tools')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolsTestDependencies(ctx)
  apply(ctx)
  let timedOut = true
  const argsSeen = []
  ctx.tools.register(defineTool({
    name: 'wait_agent', description: 'Test wait result delivery', parameters: { timeout_ms: { type: 'integer' } },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { timedOut: { type: 'boolean', required: true } } },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) { argsSeen.push(args); return { timedOut } },
  }))
  const run = async id => (await ctx.tools.execute({
    calls: [{ id, name: 'wait_agent', arguments: '{"timeout_ms":120000}' }], signal: new AbortController().signal,
  })).results[0].result
  const empty = await run('empty')
  assert.equal(empty.isError, false)
  assert.equal(empty.value.timedOut, true)
  assert.equal(empty.content[0].text, '{"timedOut":true}')
  assert.match(empty.content[1].text, /do not repeat wait_agent/i)
  assert.match(empty.content[1].text, /shared task board/)
  assert.match(empty.content[1].text, /end this turn/)
  timedOut = false
  const message = await run('message')
  assert.deepEqual(message.content, [{ type: 'text', text: '{"timedOut":false}' }])
  assert.deepEqual(argsSeen, [{ timeout_ms: 120000 }, { timeout_ms: 120000 }])
})

test('20261203-async-jobs-v2: real host pipeline preserves post-execute bg-start & running hints and blocks repeated empty job_output polls', async (t) => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { defineTool } = await runtime('@deepseek-ai/dsh-tools')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolsTestDependencies(ctx)
  apply(ctx, {})

  let jobState = { status: 'running', text: '' }
  ctx.tools.register(defineTool({
    name: 'bash',
    description: 'test bash',
    parameters: {
      command: { type: 'string', required: true },
      description: { type: 'string', required: true },
      run_in_background: { type: 'boolean' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          kind: { type: 'string', required: true },
          jobId: { type: 'string' },
        },
      },
      render: (args, value) => [{
        type: 'text',
        text: value.kind === 'background' ? `started background job ${value.jobId}` : args.command,
      }],
    },
    async execute(args) {
      return args.run_in_background ? { kind: 'background', jobId: 'bash-e2e-1' } : { kind: 'foreground' }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'job_output',
    description: 'test job_output',
    parameters: {
      job_id: { type: 'string', required: true },
      wait: { type: 'boolean' },
      timeout_ms: { type: 'number' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          text: { type: 'string', required: true },
          job: {
            type: 'object',
            additionalProperties: false,
            properties: { status: { type: 'string', required: true } },
            required: true,
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `${value.text || '(no new output)'}\n[status: ${value.job.status}]`,
      }],
    },
    async execute() {
      return { text: jobState.text, job: { status: jobState.status } }
    },
  }))

  const runCall = async (id, name, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ id, name, arguments: JSON.stringify(args) }],
      signal: new AbortController().signal,
    })
    return batch.results[0].result
  }

  // 1) bash(run_in_background: true) survives normalizeDispatchResult with BASH_BG_STARTED_HINT.
  const started = await runCall('c1', 'bash', { command: 'long-cmd', description: 'run', run_in_background: true })
  assert.equal(started.isError, false)
  const startedText = started.content.map(b => b.text).join('\n')
  assert.match(startedText, /started background job bash-e2e-1/)
  assert.match(startedText, /do NOT poll job_output/i)
  assert.match(startedText, /Check your current todos before pausing/)
  assert.match(startedText, /does not need this job's output or artifacts/)
  assert.match(startedText, /do it now/)
  assert.match(startedText, /If none, report the job id and end this turn/)
  assert.match(startedText, /verify the result before marking the job complete/)

  const foreground = await runCall('fg', 'bash', { command: 'started background job fake', description: 'run' })
  assert.deepEqual(foreground.content.map(b => b.text), ['started background job fake'])

  // 首次没有增量时保留原生结果。
  const poll1 = await runCall('c2', 'job_output', { job_id: 'bash-e2e-1', wait: false })
  assert.equal(poll1.isError, false)
  assert.deepEqual(poll1.content.map(b => b.text), ['(no new output)\n[status: running]'])

  // 3) Second consecutive empty running poll is hard-blocked by tools/post-execute.
  const poll2 = await runCall('c3', 'job_output', { job_id: 'bash-e2e-1', wait: false })
  assert.equal(poll2.isError, true)
  const poll2Text = poll2.content.map(b => b.text).join('\n')
  assert.match(poll2Text, /repeated empty job_output polling blocked/)

  // 空白增量也属于已消费的输出，且会重置空轮询计数。
  jobState = { status: 'running', text: '\n  ' }
  const poll3 = await runCall('c4', 'job_output', { job_id: 'bash-e2e-1', wait: false })
  assert.equal(poll3.isError, false)
  assert.deepEqual(poll3.content.map(b => b.text), ['\n  \n[status: running]'])
  jobState = { status: 'running', text: '' }
  const afterProgress = await runCall('after-progress', 'job_output', { job_id: 'bash-e2e-1', wait: false })
  assert.equal(afterProgress.isError, false)

  // 5) Once completed, job_output returns cleanly with no running hint and no block.
  jobState = { status: 'completed', text: 'all done' }
  const done = await runCall('c5', 'job_output', { job_id: 'bash-e2e-1', wait: false })
  assert.equal(done.isError, false)
  assert.equal(done.content.length, 1)
  assert.match(done.content[0].text, /all done/)
  assert.match(done.content[0].text, /\[status: completed\]/)
})

test('alpha.3 原生 job_output 保留作业输出字节上限和运行状态', async t => {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolsTestDependencies(ctx)
  if (!composableTools(ctx.tools)) return t.skip('需要 alpha.3 原生输出 finalizer')

  const job = { id: 'bounded-job', label: '本地夹具', kind: 'bash', startedAt: 1, status: 'running', output: {}, outputLimitBytes: 96 }
  ctx.provide('jobs', {
    attachController() {},
    events: { subscribe() { return () => {} } },
    list: () => [job],
    read: () => ({ job, chunks: [{ channel: 'stdout', text: '界'.repeat(1024) }], lossy: false }),
  })
  await ctx.plugin(await runtime('@deepseek-ai/dsh-tool-jobs'), {})
  apply(ctx, {})
  const batch = await ctx.tools.execute({
    calls: [{ id: 'bounded-read', name: 'job_output', arguments: JSON.stringify({ job_id: job.id }) }],
    signal: new AbortController().signal,
  })
  const result = batch.results[0].result
  assert.equal(result.isError, false)
  const text = result.content.map(block => block.text).join('\n')
  assert.match(text, /界+\n\[output truncated\]\n\[status: running\]$/)
  assert.ok(Buffer.byteLength(text, 'utf8') <= job.outputLimitBytes)
})

test('20261206-alpha4-opt: job_output coerces numeric string timeout_ms and caps wait waits to 15000ms', () => {
  assert.deepEqual(
    normalizeToolArguments('job_output', { job_id: 'j1', wait: true, timeout_ms: '30000' }),
    { job_id: 'j1', wait: true, timeout_ms: 15_000 },
  )
  assert.deepEqual(
    normalizeToolArguments('job_output', { job_id: 'j2', wait: false, timeout_ms: ' 5000 ' }),
    { job_id: 'j2', wait: false, timeout_ms: 5000 },
  )
  // Non-numeric strings are left untouched so schema validation reports them cleanly.
  assert.deepEqual(
    normalizeToolArguments('job_output', { job_id: 'j3', wait: true, timeout_ms: 'abc' }),
    { job_id: 'j3', wait: true, timeout_ms: 'abc' },
  )
})

test('20261215-opt1: read normalizes start_line/end_line (and camelCase) into offset/limit while leaving invalid ranges untouched', () => {
  assert.deepEqual(
    normalizeToolArguments('read', { file_path: 'a.mjs', start_line: 150, end_line: 205 }),
    { file_path: 'a.mjs', offset: 150, limit: 56 },
  )
  assert.deepEqual(
    normalizeToolArguments('read', { file_path: 'a.mjs', offset: 10, end_line: 29 }),
    { file_path: 'a.mjs', offset: 10, limit: 20 },
  )
  assert.deepEqual(
    normalizeToolArguments('read', { file_path: 'a.mjs', startLine: 5, endLine: 14 }),
    { file_path: 'a.mjs', offset: 5, limit: 10 },
  )
  assert.deepEqual(
    normalizeToolArguments('read', { file_path: 'a.mjs', end_line: 40 }),
    { file_path: 'a.mjs', offset: 1, limit: 40 },
  )
  assert.deepEqual(
    normalizeToolArguments('read', { file_path: 'a.mjs', start_line: 50 }),
    { file_path: 'a.mjs', offset: 50 },
  )
  // Reversed or invalid ranges are left untouched for explicit host validation.
  assert.deepEqual(
    normalizeToolArguments('read', { file_path: 'a.mjs', start_line: 200, end_line: 100 }),
    { file_path: 'a.mjs', start_line: 200, end_line: 100 },
  )
})
