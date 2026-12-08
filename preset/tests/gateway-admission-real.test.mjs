import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply as gateway } from '../tool-gateway.mjs'
import { apply as skills } from '../skill-search.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { apply as bootstrap } from '../tool-bootstrap.mjs'
import { runtime, mountAgentLoopTestDependencies, mountAgentLoopTestHarness, toolView, captureTools, executeTools, registerConditional, composableTools } from './runtime-helper.mjs'

const { Context } = await runtime('@deepseek-ai/cordis')

async function fixture() {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const harness = await mountAgentLoopTestHarness(ctx)
  const agent = await harness.create('gateway-admission-agent')
  await gateway({ tools: ctx.tools })
  const tool = toolView(ctx.tools, agent).visible.get('tool_gateway')
  const call = (name, scope = agent) => tool.execute(
    { action: 'call', name, input: {} },
    { agent: scope, signal: new AbortController().signal },
  )
  return { ctx, harness, agent, tool, call }
}

function definition(execute = async () => ({ text: 'executed' })) {
  return {
    name: 'hidden_probe', description: 'admission probe',
    parameters: { type: 'object', properties: {} },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    execute,
  }
}

async function registrationRaceFixture() {
  const f = await fixture()
  let executed = 0
  let replaced = false
  const target = definition(async () => { executed += 1; return { text: 'executed' } })
  const unregister = f.agent.ctx.tools.register(target)
  markGatewayEligible(target, undefined, f.agent)
  const registration = toolView(f.ctx.tools, f.agent).registrations.get(target.name)
  f.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === target.name && !replaced) {
      replaced = true
      unregister()
      f.agent.ctx.tools.register(target)
    }
    return next()
  })
  return { ...f, target, registration, executed: () => executed }
}

test('an old eligibility mark cannot bypass an Agent restriction', async () => {
  const f = await fixture()
  let executed = 0
  const tool = definition(async () => { executed += 1; return { text: 'executed' } })
  f.ctx.tools.register(tool)
  markGatewayEligible(tool, undefined, f.agent)
  f.agent.ctx.tools.restrict({ deny: [tool.name] })
  assert.equal(toolView(f.ctx.tools, f.agent).registrations.has(tool.name), false)
  await assert.rejects(f.call(tool.name), /Unknown tool/)
  assert.equal(executed, 0)
})

test('a conditional scoped shadow never falls back to the global definition', async () => {
  const f = await fixture()
  let executed = 0
  const global = definition(async () => { executed += 1; return { text: 'global fallback' } })
  const scoped = definition()
  f.ctx.tools.register(global)
  await registerConditional(f.agent.ctx.tools, scoped, () => false, f.agent)
  markGatewayEligible(global, undefined, f.agent)
  markGatewayEligible(scoped, () => false, f.agent)
  await assert.rejects(f.call(global.name), /conditional|when/)
  assert.equal(executed, 0)
})

test('shared definition conditions stay isolated regardless of marking order', async () => {
  for (const reverse of [false, true]) {
    const f = await fixture()
    const other = await f.harness.create('gateway-admission-other')
    const tool = definition()
    f.ctx.tools.register(tool)
    const when = () => false
    await registerConditional(f.agent.ctx.tools, tool, when, f.agent)
    const marks = [[f.agent, when], [other, undefined]]
    if (reverse) marks.reverse()
    for (const [agent, condition] of marks) markGatewayEligible(tool, condition, agent)
    await assert.rejects(f.call(tool.name), /conditional|when/)
    assert.equal((await f.call(tool.name, other)).text, 'executed')
  }
})

test('admission is rechecked if pre-execute revokes the selected definition', async () => {
  const f = await fixture()
  let executed = 0
  const tool = definition(async () => { executed += 1; return { text: 'executed' } })
  f.ctx.tools.register(tool)
  markGatewayEligible(tool, undefined, f.agent)
  f.ctx.on('tools/pre-execute', async (exec, next) => {
    if (exec.name === tool.name) f.agent.ctx.tools.restrict({ deny: [tool.name] })
    return next()
  })
  await assert.rejects(f.call(tool.name), /unknown tool|Unknown tool/)
  assert.equal(executed, 0)
})

for (const [mode, count] of [['single', 1], ['batch', 2]]) {
  test(`same-definition re-registration invalidates old ${mode} admissions`, async (t) => {
    const native = await registrationRaceFixture()
    const hidden = await registrationRaceFixture()
    const callGateway = () => mode === 'single'
      ? hidden.call(hidden.target.name)
      : hidden.tool.execute(
        { action: 'call', calls: Array.from({ length: count }, () => ({ name: hidden.target.name, input: {} })) },
        { agent: hidden.agent, signal: new AbortController().signal },
      )
    const assertReplacement = (f) => {
      const current = toolView(f.ctx.tools, f.agent).registrations.get(f.target.name)
      assert.notEqual(current, f.registration, 'pre-execute must replace the registration identity')
      assert.equal(current.definition, f.target, 're-registration must reuse the exact same definition')
    }

    await t.test('native old admission rejects without executing the body', async (nativeTest) => {
      // The LEAN native root pins registration identity in alpha.3; the SDK's
      // unmodified ToolStep pins only definition identity.
      if (composableTools(native.ctx.tools)) {
        await native.ctx.plugin({ name: 'admission-bootstrap', apply: bootstrap }, {
          bootstrapTools: [native.target.name, 'tool_gateway'], residentTools: [native.target.name, 'tool_gateway'],
        })
        const event = native.agent.session.append('turn/end', { turn: 0, aborted: false })
        native.ctx.emit('session/event', native.agent.session, event)
      }
      const signal = new AbortController().signal
      const toolSet = await captureTools(native.ctx.tools, native.agent)
      nativeTest.after(() => toolSet.dispose())
      assert.equal(toolSet.view(native.agent).get(native.target.name).execute, native.target.execute)
      const out = await executeTools(native.ctx.tools, {
        calls: Array.from({ length: count }, (_, index) => ({
          id: `registration-race-${index}`, name: native.target.name, arguments: '{}',
        })),
        agent: native.agent, signal, toolSet, maxParallelToolCalls: 1,
      })
      assertReplacement(native)
      assert.equal(toolSet.view(native.agent).has(native.target.name), false)
      assert.equal(native.executed(), 0, `native old ${mode} admission must execute the body 0 times`)
      assert.equal(out.results.length, count)
      for (const { result } of out.results) {
        assert.equal(result.isError, true)
        assert.match(result.content[0].text, /unknown tool/i)
      }
    })

    await t.test('gateway old admission rejects without executing the body', async () => {
      const outcome = await Promise.allSettled([callGateway()])
      assertReplacement(hidden)
      assert.equal(hidden.executed(), 0, `gateway old ${mode} admission must execute the body 0 times`)
      assert.equal(outcome[0].status, 'rejected')
      assert.match(outcome[0].reason.message, /unknown tool/i)
    })

    await t.test('fresh gateway admission executes the replacement', async () => {
      assertReplacement(hidden)
      const before = hidden.executed()
      const out = await callGateway()
      assert.equal(hidden.executed() - before, count)
      if (mode === 'single') {
        assert.equal(out.text, 'executed')
      } else {
        assert.equal(out.statuses.length, count)
        assert.ok(out.statuses.every(({ name, status }) => name === hidden.target.name && status === 'ok'))
      }
    })
  })
}

test('undefined tool output remains a canonical native error', async () => {
  const f = await fixture()
  const tool = definition(async () => undefined)
  f.ctx.tools.register(tool)
  markGatewayEligible(tool, undefined, f.agent)
  await assert.rejects(f.call(tool.name), /invalid output/)
})

test('skill provider exceptions are native tool errors, not successful text', async () => {
  const f = await fixture()
  let listFails = true
  skills({
    on() {}, tools: f.ctx.tools,
    skills: {
      list: async () => {
        if (listFails) throw new Error('controlled list failure')
        return [{ name: 'allowed-probe', invocation: { modelInvocable: true } }]
      },
      get: async () => { throw new Error('controlled read failure') },
    },
  })
  for (const [name, input, failList, error] of [
    ['skill_search', { query: 'pdf' }, true, 'controlled list failure'],
    ['skill_load', { name: 'allowed-probe' }, true, 'controlled list failure'],
    ['skill_load', { name: 'allowed-probe' }, false, 'controlled read failure'],
  ]) {
    listFails = failList
    const out = await f.ctx.tools.execute({
      calls: [{ id: `${name}-${String(failList)}`, name, arguments: JSON.stringify(input) }],
      agent: f.agent, signal: new AbortController().signal,
    })
    assert.equal(out.results[0].result.isError, true)
    assert.match(out.results[0].result.content[0].text, new RegExp(error))
  }
})

test('技能诊断经既有网关携带会话作用域，不读取正文', async t => {
  const f = await fixture()
  t.after(() => f.ctx.fiber.dispose())
  let observed
  skills({ on() {}, tools: f.ctx.tools, skills: {
    list: async options => {
      observed = options.scope
      return [{ name: 'origin-probe', invocation: { modelInvocable: true }, path: '/fixture/origin/SKILL.md', source: 'project-dsh' }]
    },
    get: async () => { throw new Error('not a body lookup') },
  } })
  const result = await f.tool.execute({ action: 'call', name: 'skill_search', input: { query: 'origin-probe', explain: true } },
    { agent: f.agent, signal: new AbortController().signal })
  const report = JSON.parse(result.text)
  assert.equal(observed, f.agent)
  assert.equal(report.winner.path, '/fixture/origin/SKILL.md')
  assert.equal(report.shadowed, undefined, '没有候选接口时只说明选中项')
  assert.match(report.message, /无法确认同名候选/)
})
