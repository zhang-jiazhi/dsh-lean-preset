import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { apply as bootstrap } from '../tool-bootstrap.mjs'
import * as program from '../official-run-code.mjs'
import * as gateway from '../tool-gateway.mjs'
import { apply as normalize } from '../tool-call-normalizer.mjs'
import { isGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'
import { mountAgentLoopTestDependencies, runtime, runtimeRoot } from './runtime-helper.mjs'

const [ { Context }, { createScope, bindScopeParent }, { ToolStep }, { Session, SESSION_FORMAT_VERSION }, ptc ] = await Promise.all(
  ['cordis', 'dsh-scope', 'dsh-tools/pipeline', 'dsh-session', 'dsh-tool-registry-ptc'].map(n => runtime('@deepseek-ai/' + n)),
)

async function fixture(t, onProbeStart, mode = 'read-only', options = {}) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  if (options.loader) {
    const { default: Loader } = await runtime('@deepseek-ai/cordis-plugin-loader')
    await ctx.plugin(Loader, { baseUrl: pathToFileURL(join(runtimeRoot, 'cordis.yml')).href })
  }
  await mountAgentLoopTestDependencies(ctx)
  for (const n of ['dsh-fs-local', 'dsh-subprocess-local', 'dsh-sandbox-local']) {
    await ctx.plugin((await runtime('@deepseek-ai/' + n)).default, {})
  }
  const workspaceRoot = mode === 'workspace-write' ? mkdtempSync(join(tmpdir(), 'lean-repl-check-')) : undefined
  if (workspaceRoot) t.after(() => rmSync(workspaceRoot, { recursive: true, force: true }))
  const policy = workspaceRoot ? { mode, workspaceRoot } : { mode }
  ctx.provide('sandboxPolicy', { defaultMode: mode, get: () => policy, resolve: () => policy })
  ctx.provide('workingDirectory', { ensure: agent => agent.session.header.cwd })
  const node = join(homedir(), '.dsh', 'bin', 'node-current', 'node')
  await ctx.plugin((await runtime('@deepseek-ai/dsh-ptc-runtime-node')).default, {
    replScoped: true, nodePath: process.env.DSH_TEST_NODE_PATH ?? (existsSync(node) ? node : process.execPath),
  })
  const calls = []
  const basic = ['fixture_read', 'fixture_blocked', 'fixture_native_only']
  const resident = [...basic, 'read', 'grep', 'bash', 'fixture_peek', 'fixture_commit', 'tool_gateway', 'run_code']
  ctx.tools.register({
    name: 'bash', description: 'In-memory command outcomes', host: 'bound',
    parameters: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' } }, required: ['command', 'description'] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: value.stdout.text }] },
    execute: async ({ command }) => ({ kind: 'foreground', exitCode: Number(command) || 0, timedOut: false, aborted: false,
      stdout: { text: 'fixture output' }, stderr: { text: 'private fixture' } }),
  })
  const baseRead = {
    name: 'read', description: 'In-memory long document',
    parameters: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['file_path'] },
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: value.body }] },
    execute: async args => {
      if (args.limit < 1) throw new Error('invalid arguments: limit must be a positive integer')
      return { body: 'example row\n'.repeat(500) + 'document-tail' }
    },
  }
  ctx.tools.register(options.host ? {
    ...baseRead, origin: baseRead,
    parameters: { ...baseRead.parameters, properties: { ...baseRead.parameters.properties, host: { type: 'string' } } },
    resolveHost: () => ({ id: 'fixture' }),
  } : baseRead)
  ctx.tools.register({
    name: 'grep', description: 'In-memory pattern fixture',
    parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async ({ pattern }) => {
      if (pattern.includes('\b')) throw new Error('grep pattern rejected by ripgrep: unclosed group')
      return pattern
    },
  })
  for (const name of [...basic, 'fixture_hidden']) {
    ctx.tools.register({
      name, description: 'Isolated memory fixture', parameters: { type: 'object', properties: {} },
      output: {
        schema: { type: 'object', properties: { amount: { type: 'number' } } },
        render: (_args, value) => [{ type: 'text', text: `amount=${value.amount}` }],
      },
      execute: async () => { calls.push(name); return { amount: 17 } },
    })
  }
  const trace = []
  const probes = [
    ['fixture_peek', true], ['fixture_commit', false], ['fixture_gateway_read', true],
    ['fixture_gateway_write', undefined], ['browser_fixture_gateway', true],
  ]
  for (const [name, safe] of probes) {
    ctx.tools.register({
      name, description: 'Isolated scheduling fixture', ...(safe === undefined ? {} : { isConcurrencySafe: () => safe }),
      parameters: { type: 'object', properties: { phase: { type: 'string' }, i: { type: 'integer' } }, required: ['phase', 'i'] },
      output: { schema: { type: 'object', properties: { i: { type: 'integer' } } }, render: () => [] },
      execute: async ({ phase, i }) => {
        trace.push({ at: 'start', phase, i })
        onProbeStart?.(phase, i)
        await wait(12)
        trace.push({ at: 'end', phase, i })
        return { i }
      },
    })
  }
  let owner
  await ctx.plugin({ name: 'program-fixture-agents', inject: ['agents', 'tools'], apply(c) { owner = c } })
  const leanKey = {}, lean = createScope(ctx, leanKey).ctx
  await lean.plugin({ name: 'program-fixture-bootstrap', apply: bootstrap }, {
    bootstrapTools: resident, residentTools: resident, compactionTools: resident,
    startPromoted: true, includeSubagents: false,
    subagentResidentTools: ['fixture_read', 'read', 'grep', 'bash', 'run_code'], subagentCompactionTools: ['fixture_read', 'read', 'grep', 'bash', 'run_code'],
    keptSections: ['tools:lean-sdk'],
  })
  const pluginCtx = options.loader ? lean.extend({ baseUrl: new URL('../lean.patch.yml', import.meta.url).href }) : lean
  await pluginCtx.plugin(program, { bindingTools: ['read', 'grep', 'bash', 'fixture_read', 'fixture_blocked', 'fixture_hidden', 'fixture_peek', 'fixture_commit', 'tool_gateway'] })
  await lean.plugin(gateway, {})
  await lean.plugin({ name: 'program-normalization', apply: normalize }, { guideNativeBashInspection: true, enforceNativeInspection: true, dedupeRecentReads: true, maxMcpInlineBytes: 16384 })
  await lean.plugin({ name: 'program-fixture-guard', inject: ['tools'], apply(c) {
    c.tools.guard(execution => execution.name === 'fixture_blocked' ? 'fixture policy refused the nested call' : undefined)
  } })

  let next = 0
  const create = async ({ preset = 'lean', key = leanKey, parent } = {}) => {
    const id = `official-program-fixture-${++next}`
    const agent = { id, session: Session.create(id, [], {
      id, version: SESSION_FORMAT_VERSION, agentPreset: preset, isSeeded: false, createdAt: 1, cwd: workspaceRoot ?? tmpdir(),
      ...(parent ? { parentSession: parent.id, delegationDepth: 1 } : {}),
    }) }
    const binding = bindScopeParent(agent, parent ?? key)
    agent.ctx = createScope(owner, agent).ctx
    await agent.ctx.agents.register(agent)
    return { agent, binding }
  }
  const step = agent => ToolStep.capture(ctx.tools, agent)
  const sections = async (agent, toolStep = step(agent)) => (await ctx.systemPrompt.assemble({
    scope: agent, agent, session: agent.session, toolStep, signal: new AbortController().signal,
  })).sections
  const runBatch = async (agent, entries, toolStep = step(agent)) => (await ctx.tools.execute({
    agent, toolStep, signal: new AbortController().signal,
    calls: entries.map(([name, input]) => ({ id: `official-program-call-${++next}`, name, arguments: JSON.stringify(input) })),
  })).results.map(entry => entry.result)
  const run = async (agent, name, input, toolStep) => (await runBatch(agent, [[name, input]], toolStep))[0]
  const code = (agent, source, toolStep) => run(agent, 'run_code', { description: 'Execute isolated fixture program', code: source }, toolStep)
  const select = ({ agent, binding }, key, preset) => {
    binding.rebind(key)
    ctx.emit('tools/change')
    agent.session.append('agent-preset/selected', { agentPreset: preset })
    ctx.emit('agent-preset/selected', agent.id, preset)
  }
  return { ctx, calls, trace, resident, leanKey, create, step, sections, run, runBatch, code, select }
}

const text = result => result.content?.filter(c => c.type === 'text').map(c => c.text).join('\n') ?? ''

test('real preset Loader assembles the official program SDK from the host tree', async t => {
  const f = await fixture(t, undefined, 'read-only', { loader: true })
  const { agent } = await f.create()
  assert.ok(f.step(agent).declarations.some(d => d.name === 'run_code'))
  assert.match((await f.sections(agent)).find(s => s.name === 'tools:lean-sdk')?.text ?? '', /file_path: string/)
})

test('program read inherits the parent host even under stacked host and LEAN wrappers', async t => {
  const f = await fixture(t, undefined, 'read-only', { host: true })
  const { agent } = await f.create()
  const read = f.step(agent).declarations.find(d => d.name === 'read')
  assert.equal(read.parameters.properties.host.type, 'string')
  const sdk = (await f.sections(agent)).find(s => s.name === 'tools:lean-sdk')?.text ?? ''
  assert.match(sdk, /file_path: string/)
  assert.doesNotMatch(sdk, /\bhost\??: string/)
  const result = await f.code(agent, `inspect((await tools.read({file_path:'fixture'})).body.length)`)
  assert.equal(result.isError, false, result.error?.message)
})

test('program errors reach the parent and inherited child with usable locations and intact state', async t => {
  const f = await fixture(t), { agent: parent } = await f.create(), { agent: child } = await f.create({ parent })
  for (const agent of [parent, child]) {
    const sdk = (await f.sections(agent)).find(s => s.name === 'tools:lean-sdk')?.text ?? ''
    assert.match(sdk, /limit=end-start\+1/)
    assert.ok(sdk.includes('String.raw`\\bword\\b`'))
    if (agent === child) {
      assert.deepEqual(f.step(child).declarations.map(d => d.name).sort(), ['bash', 'fixture_read', 'grep', 'read', 'run_code'])
      assert.doesNotMatch(sdk, /fixture_commit/)
      const probe = await f.code(child, 'inspect(typeof tools.fixture_commit)')
      assert.equal(probe.isError, false, probe.error?.message)
      assert.match(text(probe), /undefined/)
    }
    const setup = await f.code(agent, 'var retainedValue = 41;')
    assert.equal(setup.isError, false, setup.error?.message)
    const malformed = await f.code(agent, 'const privateSource = 2;\nconst item = ;')
    assert.equal(malformed.isError, true)
    assert.match(text(malformed), /parse error near line 2/)
    assert.doesNotMatch(text(malformed), /privateSource/)
    const caught = await f.code(agent, [
      'try { await tools.read({file_path:"memory",offset:1001,limit:-45}) } catch (e) { inspect(e.message) }',
      'try { await tools.grep({pattern:"\\bword("}) } catch (e) { inspect(e.message) }',
      'inspect(retainedValue + 1)',
    ].join('\n'))
    assert.equal(caught.isError, false, caught.error?.message)
    assert.match(text(caught), /offset=1001, limit=-45/)
    assert.match(text(caught), /U\+0008.*String\.raw/)
    assert.match(text(caught), /42/)
    const corrected = await f.code(agent, 'inspect(await tools.grep({pattern:String.raw`\\bword\\b`}))')
    assert.equal(corrected.isError, false, corrected.error?.message)
    assert.doesNotMatch(text(corrected), /Hint:/)
  }
})

test('LEAN routes inline file probes to the official program on parent and child steps', async t => {
  const f = await fixture(t), { agent: parent } = await f.create(), { agent: child } = await f.create({ parent })
  for (const agent of [parent, child]) {
    const scripts = [
      `node -e "console.log(require('fs').readFileSync('file.ts','utf8').length)"`,
      `python3 - <<'PY'\nprint(open('file.ts').read())\nPY`,
    ]
    for (const command of scripts) {
      const result = await f.run(agent, 'bash', { command, description: 'Inspect a file' })
      assert.equal(result.error?.info?.code, 'LEAN_NATIVE_INSPECTION')
      assert.match(result.error.message, /run_code.*Promise.all/)
    }
    const relay = await f.code(agent, 'const probe = await tools.bash({ description: "Read fixture", command: "cat notes.md" }); inspect(probe.stdout.text)')
    assert.equal(relay.isError, false, relay.error?.message)
    assert.match(text(relay), /fixture output[\s\S]*tools\.read/)
    assert.doesNotMatch(text(relay), /use native bash directly/)
    assert.match(text(await f.code(agent, 'inspect(probe.exitCode)')), /0/)
  }
})

test('official programs surface uninspected Bash exits once per call while preserving values and sessions', async t => {
  const f = await fixture(t), { agent: parent } = await f.create(), { agent: child } = await f.create({ parent })
  for (const agent of [parent, child]) {
    const inspectStdout = 'const r=await tools.bash({description:"In-memory status",command:"101"}); inspect(r.stdout.text);'
    const first = await f.code(agent, inspectStdout)
    assert.equal(first.isError, false, first.error?.message)
    assert.match(text(first), /fixture output[\s\S]*#1 exit 101[\s\S]*use native bash directly/)
    assert.doesNotMatch(text(first), /private fixture/)
    const second = await f.code(agent, inspectStdout.replace('101', '1'))
    assert.equal(second.isError, false, second.error?.message)
    assert.match(text(second), /#1 exit 1\b/)
    assert.doesNotMatch(text(second), /use native bash|exit 101/)
    const state = await f.code(agent, 'inspect(r.exitCode);')
    assert.equal(state.isError, false, state.error?.message)
    assert.match(text(state), /1/)
    assert.doesNotMatch(text(state), /LEAN bash/)
    const hidden = await f.code(agent, 'await tools.bash({description:"Fixture",command:"17"});')
    assert.match(text(hidden), /#1 exit 17/)
    assert.doesNotMatch(text(hidden), /fixture output|private fixture/)
    const direct = await f.run(agent, 'bash', { description: 'Fixture', command: '101' })
    assert.equal(direct.value.exitCode, 101)
    assert.doesNotMatch(text(direct), /LEAN bash/)
  }
})

test('redundant blank workspace fields do not interrupt a retained program', async t => {
  const f = await fixture(t, undefined, 'workspace-write'), { agent } = await f.create()
  const setup = await f.code(agent, 'var fixtureValue = 41;')
  assert.equal(setup.isError, false, setup.error?.message)
  const result = await f.run(agent, 'run_code', {
    description: 'Read the retained fixture value', code: 'inspect(fixtureValue + 1);',
    sandbox_permissions: 'workspace-write', justification: '', timeoutMs: 10000,
  })
  assert.equal(result.isError, false, result.error?.message)
  assert.match(text(result), /42/)
  const orphan = await f.run(agent, 'run_code', {
    description: 'Read the retained fixture value', code: 'inspect(fixtureValue + 1);', justification: '  ',
  })
  assert.equal(orphan.isError, false, orphan.error?.message)
  assert.match(text(orphan), /42/)
})

test('uninspected program reads cannot suppress the next native read or vice versa', async t => {
  const f = await fixture(t), { agent } = await f.create()
  const args = { file_path: 'memory.txt' }
  const raw = `await tools.read(${JSON.stringify(args)})`
  const hidden = await f.code(agent, `inspect((${raw}).body.length);`)
  assert.equal(hidden.isError, false, hidden.error?.message)
  assert.doesNotMatch(text(hidden), /document-tail/)
  assert.match(text(await f.run(agent, 'read', args)), /document-tail/)
  assert.match(text(await f.run(agent, 'read', args)), /unchanged duplicate read/)
  assert.match(text(await f.code(agent, `inspect(${raw});`)), /document-tail/)
})

test('official program and native LEAN tools share a step, SDK, and real guards', async t => {
  const f = await fixture(t), { agent } = await f.create()
  const step = f.step(agent)
  assert.deepEqual(step.declarations.map(d => d.name).sort(), [...f.resident].sort())
  const sdk = (await f.sections(agent, step)).find(s => s.name === 'tools:lean-sdk')
  assert.match(sdk?.text ?? '', /\bfixture_read\b/)
  assert.match(sdk.text, /\bfixture_blocked\b/)
  assert.doesNotMatch(sdk.text, /\b(?:fixture_hidden|fixture_native_only|run_code)\s*\(/)
  assert.equal(isGatewayEligible(f.ctx.tools.get('run_code', agent), agent), false)
  assert.equal((await f.run(agent, 'fixture_native_only', {})).value.amount, 17)

  const first = await f.code(agent, 'var carried = 41; inspect(await tools.fixture_read({}));', step)
  assert.equal(first.isError, false, first.error?.message)
  assert.match(text(first), /17/)
  const second = await f.code(agent, 'inspect("retained=" + carried);')
  assert.equal(second.isError, false, second.error?.message)
  assert.match(text(second), /retained=41/)
  const blocked = await f.code(agent, 'await tools.fixture_blocked({});')
  assert.equal(blocked.isError, true)
  assert.match(blocked.error.message, /fixture policy refused the nested call/)
  for (const name of ['fixture_hidden', 'fixture_native_only', 'run_code']) {
    const unavailable = await f.code(agent, `await tools.${name}({});`)
    assert.equal(unavailable.isError, true, `${name} must not be callable by the program`)
  }
  assert.deepEqual(f.calls, ['fixture_native_only', 'fixture_read'])
})

test('LEAN hybrid entry stays scoped across blank LEAN and PTC switches', async t => {
  const f = await fixture(t), blank = await f.create()
  const leanEntry = f.step(blank.agent).declarations.find(d => d.name === 'run_code')
  assert(leanEntry)
  assert((await f.sections(blank.agent)).some(s => s.name === 'tools:lean-sdk'))
  const { agent: standard } = await f.create({ preset: 'standard', key: {} })
  assert.equal(f.step(standard).declarations.some(d => d.name === 'run_code'), false)
  const ptcKey = {}
  await createScope(f.ctx, ptcKey).ctx.plugin(ptc, ptc.Config({}))
  f.select(blank, ptcKey, 'ptc')
  const switched = f.step(blank.agent)
  assert.deepEqual(switched.declarations.map(d => d.name), ['run_code'])
  assert.notEqual(switched.declarations[0], leanEntry)
  const sections = await f.sections(blank.agent, switched)
  assert.equal(sections.some(s => s.name === 'tools:lean-sdk'), false)
  assert(sections.some(s => s.name === 'tools:sdk'))
  f.select(blank, f.leanKey, 'lean')
  assert.equal(f.step(blank.agent).declarations.find(d => d.name === 'run_code'), leanEntry)
  assert((await f.sections(blank.agent)).some(s => s.name === 'tools:lean-sdk'))
})

test('official run_code uses the real typed gateway without broadening its admission', async t => {
  const f = await fixture(t), { agent } = await f.create()
  const sdk = (await f.sections(agent)).find(s => s.name === 'tools:lean-sdk')?.text ?? ''
  assert.match(sdk, /tool_gateway: \{/)
  assert.match(sdk, /calls items ≤ 8/)
  const found = await f.code(agent, 'inspect(await tools.tool_gateway({action:"call",name:"fixture_hidden",input:{}}));')
  assert.equal(found.isError, false, found.error?.message)
  assert.match(text(found), /amount=17/)
  const rejected = [
    'await tools.tool_gateway({action:"call",name:"run_code",input:{description:"Harmless recursion fixture",code:"inspect(1)"}});',
    'await tools.tool_gateway({action:"call",name:"fixture_native_only",input:{}});',
    'await tools.tool_gateway({action:"call",calls:Array.from({length:9},()=>({name:"fixture_hidden",input:{}}))});',
  ]
  for (const source of rejected) assert.equal((await f.code(agent, source)).isError, true)
  assert.deepEqual(f.calls, ['fixture_hidden'])
})

test('program gateway preserves the complete MCP text for single and batch JSON consumers', async t => {
  const f = await fixture(t)
  const name = 'mcp__fixture__long'
  const value = JSON.stringify({ before: 'x'.repeat(18000), marker: 'MIDPOINT', after: 'y'.repeat(18000) })
  f.ctx.tools.register({
    name, description: 'Long in-memory JSON', host: 'bound', parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: async () => value,
  })
  const { agent } = await f.create()
  const item = { name, input: {} }
  for (const payload of [item, { calls: [item] }]) {
    const args = JSON.stringify({ action: 'call', ...payload })
    const result = await f.code(agent, `{
      const { text } = await tools.tool_gateway(${args})
      const json = text.slice(text.indexOf('{'))
      inspect(JSON.parse(json).marker, json.length)
    }`)
    assert.equal(result.isError, false, result.error?.message)
    assert.match(text(result), /MIDPOINT/)
    assert.match(text(result), new RegExp(String(value.length)))
  }
})

test('official mixed batch stress respects the read cap and write barriers', async t => {
  const f = await fixture(t), rounds = 3, cap = ptc.Config({}).maxParallelSubCalls
  let peak = 0
  for (let round = 0; round < rounds; round++) {
    const { agent } = await f.create()
    const offset = f.trace.length
    const results = await f.runBatch(agent, [
      ['fixture_peek', { phase: 'native-before', i: -2 }], ['fixture_peek', { phase: 'native-before', i: -1 }],
      ['run_code', { description: 'Exercise isolated mixed scheduling', code: `{
        const peek = (start, length, phase) => Array.from({length}, (_, i) => tools.fixture_peek({phase, i:i+start}));
        const waves = async (start, end, phase) => {
          const out = [];
          for(let i=start; i<end; i+=${cap}) out.push(...await Promise.all(peek(i, Math.min(${cap}, end-i), phase)));
          return out;
        };
        const before = await waves(0, 60, "before");
        const crossing = await Promise.all([
          ...peek(60, 4, "before"), tools.fixture_commit({phase:"commit", i:0}),
          tools.fixture_commit({phase:"commit", i:1}), ...peek(64, 4, "after"),
        ]);
        const after = await waves(68, 128, "after");
        const reads = [...before, ...crossing.slice(0, 4), ...crossing.slice(6), ...after];
        inspect("reads=" + reads.length + " sum=" + reads.reduce((sum, r) => sum + r.i, 0));
      }` }],
      ['fixture_peek', { phase: 'native-after', i: -3 }],
    ])
    assert.equal(results.length, 4)
    for (const result of results) assert.equal(result.isError, false, result.error?.message)
    assert.match(text(results[2]), /reads=128 sum=8128/)
    const order = f.trace.slice(offset), active = new Set()
    const rank = new Map(['native-before', 'before', 'commit', 'after', 'native-after'].map((phase, i) => [phase, i]))
    let latest = -1
    let hasWrite = false
    for (const { at, phase, i } of order) {
      const key = `${phase}:${i}`, write = phase === 'commit'
      if (at === 'start') {
        assert(rank.get(phase) >= latest, key)
        if (rank.get(phase) > latest || write) assert.equal(active.size, 0, key)
        latest = rank.get(phase)
        assert.equal(hasWrite, false, key)
        hasWrite = write
        active.add(key)
        assert(active.size <= cap, key)
        peak = Math.max(peak, active.size)
      } else {
        assert(active.delete(key), key)
        if (write) hasWrite = false
      }
    }
    assert.equal(active.size, 0)
    assert.equal(order.length, 2 * (128 + 2 + 3))
    assert.deepEqual(order.filter(row => row.at === 'start' && row.phase === 'commit').map(row => row.i), [0, 1])
    const subevents = agent.session.ownEvents()
    const ids = type => subevents.filter(event => event.type === type).map(event => event.data.subCallId).sort()
    const started = ids('tool/ptc-dispatch-start')
    assert.equal(started.length, 130)
    assert.deepEqual(ids('tool/ptc-dispatch'), started)
  }
  assert(peak > 1)
  t.diagnostic(`pressure: ${rounds * 128} program reads, ${rounds * 2} isolated commits; peak ${peak}/${cap}`)
})

test('the official pending-call limit rejects unbounded read fan-out and resets the worker', async t => {
  const f = await fixture(t), { agent } = await f.create()
  const overload = await f.code(agent, `
    var fanoutMarker = 1;
    await Promise.all(Array.from({length:256}, (_, i) => tools.fixture_peek({phase:"overload", i})));
  `)
  assert.equal(overload.isError, true)
  assert.match(overload.error.message, /pending binding calls exceed configured limits/)
  const recovery = await f.code(agent, 'inspect(typeof fanoutMarker);')
  assert.equal(recovery.isError, false, recovery.error?.message)
  assert.match(text(recovery), /undefined/)
})

const probe = (name, phase, i) => ({ name, input: { phase, i } })
const pack = calls => ({ action: 'call', parallel: true, calls })
const position = (rows, at, phase) => rows.findIndex(row => row.at === at && row.phase === phase)
const prior = (rows, phase, next) => {
  const end = rows.findLastIndex(row => row.at === 'end' && row.phase === phase)
  const start = position(rows, 'start', next)
  assert(end >= 0 && start > end, `expected ${phase} to finish before ${next}: ${JSON.stringify(rows)}`)
}

test('gateway scheduling: unknown and stateful targets are ordered barriers', async t => {
  const f = await fixture(t), { agent } = await f.create()
  const read = 'fixture_gateway_read', write = 'fixture_gateway_write', browser = 'browser_fixture_gateway'
  const result = await f.run(agent, 'tool_gateway', pack([
    probe(read, 'before', 0), probe(read, 'before', 1), probe(write, 'change', 2),
    probe(read, 'middle', 3), probe(browser, 'browser', 4), probe(read, 'after', 5),
  ]))
  assert.equal(result.isError, false, result.error?.message)
  assert.equal(f.trace.filter(row => row.at === 'start').length, 6)
  assert.equal(f.trace.slice(0, 2).every(row => row.at === 'start' && row.phase === 'before'), true)
  prior(f.trace, 'before', 'change')
  prior(f.trace, 'change', 'middle')
  prior(f.trace, 'middle', 'browser')
  prior(f.trace, 'browser', 'after')
})

for (const route of ['native', 'program']) {
  test(`gateway scheduling: ${route} batches share the four-target window without fan-out multiplication`, async t => {
    const f = await fixture(t), { agent } = await f.create()
    const args = ['first', 'second'].map(phase => pack(Array.from({ length: 8 }, (_, i) => probe('fixture_gateway_read', phase, i))))
    if (route === 'native') {
      const results = await f.runBatch(agent, [
        ['fixture_peek', { phase: 'native-before', i: 0 }],
        ...args.map(a => ['tool_gateway', a]),
        ['fixture_peek', { phase: 'native-after', i: 0 }],
      ])
      assert.equal(results.length, 4)
      for (const result of results) assert.equal(result.isError, false, result.error?.message)
    } else {
      const result = await f.code(agent, `{
        const all = await Promise.all([
          tools.fixture_peek({phase:"native-before",i:0}),
          ...${JSON.stringify(args)}.map(a => tools.tool_gateway(a)),
          tools.fixture_peek({phase:"native-after",i:0}),
        ]);
        inspect(all[1].statuses.length + all[2].statuses.length);
      }`)
      assert.equal(result.isError, false, result.error?.message)
      assert.match(text(result), /16/)
    }
    let active = 0, peak = 0
    for (const { at, phase } of f.trace) {
      if (phase !== 'first' && phase !== 'second') continue
      active += at === 'start' ? 1 : -1
      peak = Math.max(peak, active)
    }
    t.diagnostic(`${route}: 16 hidden reads, peak ${peak}`)
    assert.equal(f.trace.length, 2 * (16 + 2))
    assert.equal(active, 0)
    assert(peak > 1 && peak <= 4)
    prior(f.trace, 'native-before', 'first')
    prior(f.trace, 'first', 'second')
    prior(f.trace, 'second', 'native-after')
  })
}

test('gateway scheduling: native cancellation never starts the queued second wave', async t => {
  const controller = new AbortController(), started = []
  const f = await fixture(t, (phase, i) => {
    if (phase === 'cancel') {
      started.push(i)
      if (started.length === 4) controller.abort()
    }
  })
  const { agent } = await f.create()
  const gateway = f.ctx.tools.get('tool_gateway', agent)
  let statuses
  try {
    const value = await gateway.execute(pack(Array.from({ length: 8 }, (_, i) => probe('fixture_gateway_read', 'cancel', i))), {
      agent, signal: controller.signal, deferContext() {}, concludeTurn() {},
    })
    statuses = value.statuses
  } catch (error) {
    statuses = error.details?.gatewayCalls
    if (statuses === undefined) throw error
  }
  assert.deepEqual(started.sort((a, b) => a - b), [0, 1, 2, 3])
  assert.equal(statuses.length, 8)
  assert.deepEqual(statuses.slice(4).map(s => s.outcome), Array(4).fill('not_started'))
})
