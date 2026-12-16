import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply as wrapShell } from '../shell-space-normalizer-020.mjs'
import { apply as normalize } from '../tool-call-normalizer-entry-20261216-opt13.mjs'
import { composableTools, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, runtime } from './runtime-helper.mjs'

const toolCall = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const textBlock = text => ({ type: 'text', text })
const quoteShell = text => `'${text.replaceAll("'", "'\\''")}'`

async function fixture(t, { foregroundWaitMs, jobsConfig = {}, inspectConfig = {} } = {}) {
  const { Context } = await runtime('@deepseek-ai/cordis')
  const { LlmAdapter } = await runtime('@deepseek-ai/dsh-llm')
  const { defineTool } = await runtime('@deepseek-ai/dsh-tools')
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  if (!composableTools(ctx.tools)) return t.skip('需要 alpha.3 作业转后台及回注契约')
  const mount = async (name, config = {}) => {
    const plugin = await runtime(`@deepseek-ai/${name}`)
    await ctx.plugin(plugin.default ?? plugin, config)
  }
  const cwd = await mkdtemp(join(tmpdir(), 'lean-overlap-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  await mount('dsh-subprocess-local')
  await mount('dsh-bash-local', { cwd, timeoutMs: 1_500 })
  await mount('dsh-shell-env')
  ctx.provide('workingDirectory', { ensure: async () => cwd })
  await mount('dsh-jobs-local', jobsConfig)
  await mount('dsh-tool-jobs', { completionDelivery: 'wakeup', inlineOutputBytes: 16_384 })
  const scoped = ctx.isolate('shell')
  scoped.provide('leanShellParent', { shell: ctx.shell })
  await scoped.plugin({ name: 'overlap-test-shell', apply: wrapShell }, { foregroundWaitMs })
  await scoped.plugin(await runtime('@deepseek-ai/dsh-tool-bash'), {})
  normalize(ctx, inspectConfig)

  const loop = await mountAgentLoopTestHarness(ctx)
  const create = async plan => {
    let requests = 0
    let agent
    class Adapter extends LlmAdapter {
      async *stream(options) {
        const block = plan(++requests, agent, options.messages)
        yield { type: 'block-start', index: 0, blockType: block.type }
        if (block.type === 'tool-call') {
          yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
        } else {
          yield { type: 'text-delta', index: 0, text: block.text }
        }
        yield { type: 'block-end', index: 0, block }
        yield { type: 'finish', reason: { kind: block.type === 'tool-call' ? 'tool-calls' : 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['async-fixture'], new Adapter())
    agent = await loop.create('async-fixture', { provider: 'async-fixture', model: 'fixture' }, { cwd, agentPreset: 'lean' })
    return agent
  }
  return { ctx, create, cwd, defineTool }
}

const start = agent => agent.followup({
  id: 'async-fixture-start', role: 'user', source: { kind: 'plugin', plugin: 'async-fixture' },
  content: [textBlock('Start the command, advance independent work, and integrate the result.')],
})
const notices = agent => agent.session.ownEvents()
  .filter(event => event.type === 'user/message' && event.data.source?.kind === 'tool-jobs')
  .map(event => event.data.content.map(block => block.text).join('\n'))

test('同一 AgentLoop 文件查看分流省去一次重试，读取仍经原生权限管线', async t => {
  const counts = []
  for (const route of [false, true]) {
    const { ctx, create, cwd } = await fixture(t, { inspectConfig: { guideNativeBashInspection: true, enforceNativeInspection: true, routeNativeReads: route } })
    const local = await runtime('@deepseek-ai/dsh-fs-local')
    await ctx.plugin(local.default ?? local, { cwd })
    await ctx.plugin(await import('../tool-fs-context.mjs'), { readImage: false, applyPatch: false })
    await writeFile(join(cwd, 'sample.md'), 'one\ntwo\nthree\n')
    let requests = 0, calls = 0
    ctx.tools.guard(e => { if (e.name === 'read') calls++ })
    const agent = await create((request, subject, messages) => {
      requests = request
      if (request === 1) return toolCall('slice', 'bash', { command: "sed -n '2,2p' sample.md", description: 'View fixture range' })
      const last = messages.findLast(m => m.role === 'tool')
      if (request === 2 && last?.isError) return toolCall('manual', 'read', { file_path: 'sample.md', offset: 2, limit: 1 })
      return textBlock('done')
    })
    start(agent)
    await agent.whenIdle()
    const results = agent.session.ownEvents().filter(e => e.type === 'tool/result')
    const out = results.at(-1)?.data.message.content.map(b => b.text).join(' ') ?? ''
    assert.match(out, /two/, out)
    assert.doesNotMatch(out, /three/)
    assert.equal(calls, 1)
    counts.push(requests)
    if (route) {
      assert.equal(results.length, 1)
      assert.match(out, /LEAN native read/)
      const { ToolStep } = await runtime('@deepseek-ai/dsh-tools/pipeline')
      const runBatch = commands => ctx.tools.execute({
        agent, toolStep: ToolStep.capture(ctx.tools, agent), signal: new AbortController().signal,
        calls: commands.map((command, i) => toolCall('inspect-' + i, 'bash', { command, description: 'View fixture lines' })),
      })
      const batch = await runBatch([
        `cd '${cwd}' && head -n 1 sample.md`,
        `cd '${cwd}' && sed -n '2,2p' sample.md`,
        `cd '${cwd}' && nl -ba sample.md | sed -n '3,3p'`,
        `cd '${cwd}' && cat missing.md`,
        `cd '${cwd}/missing' && cat '${cwd}/sample.md'`,
      ])
      for (const [index, line] of ['one', 'two', 'three'].entries()) {
        const result = batch.results[index].result
        assert.equal(result.isError, false, result.error?.message)
        assert.match(result.value.stdout.text, /^\[LEAN native read\]/)
        assert.ok(result.value.stdout.text.includes(`${index + 1}: ${line}`))
      }
      assert.equal(batch.results[3].result.isError, true)
      assert.match(batch.results[3].result.error.message, /missing\.md/)
      assert.equal(batch.results[4].result.error?.info?.code, 'LEAN_NATIVE_INSPECTION')
      assert.equal(calls, 5)
      ctx.tools.guard(e => e.name === 'read' ? 'native read refused' : undefined)
      const denied = await runBatch(['cat sample.md'])
      assert.equal(denied.results[0].result.isError, true)
      assert.match(denied.results[0].result.error.message, /native read refused/)
    }
  }
  assert.deepEqual(counts, [3, 2])
})

for (const runInBackground of [true, false]) test(
  `${runInBackground ? '显式后台' : '前台自动转后台'}后同一 Agent 先执行独立步骤，再收到忙时作业回注`,
  { timeout: 8_000 }, async t => {
  const f = await fixture(t, runInBackground ? {} : { foregroundWaitMs: 200 })
  if (!f) return
  const { ctx, create, cwd, defineTool } = f
  const marker = join(cwd, 'independent-work')
  const command = `while [ ! -f ${quoteShell(marker)} ]; do /bin/sleep 0.03; done; printf 'async-result'`
  let overlap = false
  let resumed = false
  let requests = 0
  let jobId
  ctx.tools.register(defineTool({
    name: 'independent_work', description: 'Run an independent local fixture step.', parameters: {},
    output: { schema: { type: 'string' }, render: (_args, result) => [textBlock(result)] },
    async execute(_args, exec) {
      const running = ctx.jobs.list(exec.agent.id).find(job => job.kind === 'bash' && job.status === 'running')
      assert.ok(running, '独立步骤应当在 Bash 完成之前启动')
      jobId = running.id
      overlap = true
      // 标记独立步骤已运行，并等到真实作业回调触发以固定 busy 分支。
      const settled = new Promise(resolve => {
        const dispose = ctx.jobs.events.subscribe({ owner: exec.agent.id }, event => {
          if (event.type === 'settled' && event.job.id === jobId) {
            dispose()
            resolve()
          }
        })
      })
      await writeFile(marker, '')
      await settled
      return 'independent-result'
    },
  }))
  const agent = await create((request, subject, messages) => {
    requests = request
    if (request === 1) return toolCall('slow-bash', 'bash', { command, description: 'Run slow local fixture', run_in_background: runInBackground })
    if (request === 2) {
      const receipt = messages.findLast(message => message.role === 'tool' && message.toolCallId === 'slow-bash')
      assert.match(receipt?.content?.at(-1)?.text ?? '', /Check your current todos before pausing/)
      return toolCall('independent', 'independent_work', {})
    }
    const received = notices(subject)
    resumed = received.length === 1 && received[0].includes(jobId) && received[0].includes('async-result')
      && messages.some(message => message.role === 'user' && message.content?.some(block => block.type === 'text' && block.text.includes(received[0])))
    return textBlock('Integrated the command result and independent work.')
  })
  start(agent)
  await agent.whenIdle()
  assert.equal(overlap, true)
  assert.equal(resumed, true)
  assert.equal(requests, 3, '提示搭载启动回执，不产生额外模型请求')
  assert.equal(agent.session.ownEvents().filter(event => event.type === 'turn/start').length, 1)
  const receipt = runInBackground ? 'started background job' : 'moved to background job'
  assert.ok(agent.session.ownEvents().some(event => event.type === 'tool/result' && JSON.stringify(event.data).includes(receipt)))
})

test('显式后台失败会在 Agent 空闲后唤醒，并送回退出码', { timeout: 8_000 }, async t => {
  const f = await fixture(t, { foregroundWaitMs: 150 })
  if (!f) return
  const marker = join(f.cwd, 'continue-after-idle')
  const command = `while [ ! -f ${quoteShell(marker)} ]; do /bin/sleep 0.03; done; printf 'failure-marker'; exit 7`
  let done
  const wake = new Promise(resolve => { done = resolve })
  let requests = 0
  const agent = await f.create((request, subject) => {
    requests = request
    if (request === 1) return toolCall('failed-bash', 'bash', { command, description: 'Run failing fixture', run_in_background: true })
    if (request === 2) return textBlock('Waiting for the background job.')
    done(notices(subject))
    return textBlock('The original command failed.')
  })
  start(agent)
  await agent.whenIdle()
  assert.equal(notices(agent).length, 0)
  assert.equal(requests, 2, '没有独立工作时，不追加提醒来阻止停轮')
  await writeFile(marker, '')
  const received = await wake
  await agent.whenIdle()
  assert.equal(received.length, 1)
  assert.match(received[0], /failure-marker/)
  assert.match(received[0], /exit(?: code:?|ed with code) 7/i)
  assert.equal(agent.session.ownEvents().filter(event => event.type === 'turn/start').length, 2)
})

test('作业队列已满时，原生 Bash 前台回退保留执行器时限', { timeout: 8_000 }, async t => {
  const f = await fixture(t, { foregroundWaitMs: 50, jobsConfig: { maxConcurrentJobsPerOwner: 1 } })
  if (!f) return
  const { ctx } = f
  const agent = await f.create(() => textBlock('done'))
  const bash = async (id, args) => {
    const batch = await ctx.tools.execute({
      calls: [{ id, name: 'bash', arguments: JSON.stringify({ description: 'Local timeout fixture', ...args }) }],
      agent, signal: new AbortController().signal,
    })
    return batch.results[0].result
  }
  const busy = await bash('occupy-slot', { command: '/bin/sleep 2', run_in_background: true })
  assert.equal(busy.value.kind, 'background')
  const fallback = await bash('foreground-fallback', { command: '/bin/sleep 0.15; printf fallback-ok' })
  assert.equal(fallback.isError, false)
  assert.equal(fallback.value.kind, 'foreground')
  assert.equal(fallback.value.timedOut, false)
  assert.match(fallback.content[0].text, /fallback-ok/)
})
