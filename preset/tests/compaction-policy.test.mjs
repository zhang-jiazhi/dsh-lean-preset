// Absolute compaction threshold: math, wiring, and the reason it is a plugin.
//
// The route catalogue in the profile is NOT authoritative: providers register
// at runtime (this install's `workbuddy-cn` route comes from `llm-workbuddy`,
// `cliproxyapi` from another row), so a `modelPolicies` table written from
// `cordis.patch.yml` misses them and silently keeps the ratio default. The
// first test pins that fact; the rest pin the plugin that replaces the table.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { runtime, runtimeRequire as require } from './runtime-helper.mjs'
import { apply, effectivePressureFor, policyFor } from '../compaction-absolute-threshold.mjs'
import { loadEntryYaml } from './entry-schema.mjs'

const OPTIONS = { thresholdTokens: 200_000, retainTokens: 60_000, minWindowTokens: 250_000 }
/** The engine's own defaults, as the live config states them in lean.patch.yml. */
const BASE = { thresholdRatio: 0.6, headroomTokens: 65_536 }

test('a provider registered only at runtime receives a policy without a profile row', async () => {
  const provider = 'fixture-runtime-only'
  const f = fixture({ provider })
  f.engine.config.modelPolicies = [{ provider: 'fixture-static', model: '*', thresholdRatio: 0.6 }]
  apply(f.ctx, { thresholdTokens: 200_000, retainTokens: 60_000 })
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  const policy = f.engine.config.modelPolicies.find(entry => entry.provider === provider)
  assert.equal(policy.thresholdRatio * 1_000_000, 200_000)
  assert.equal(policy.retainTokens, 60_000)
  assert.ok(f.engine.config.modelPolicies.some(entry => entry.provider === 'fixture-static'))
})

test('policyFor turns the threshold into an absolute budget on a large window', () => {
  assert.deepEqual(policyFor(OPTIONS, 1_000_000, 0, BASE), { thresholdRatio: 0.2, retainTokens: 60_000 })
  // The threshold is absolute, so windows above the budget keep the SAME token
  // threshold rather than a growing one: 1.048576M -> still 200k.
  assert.equal(policyFor(OPTIONS, 1_048_576, 0, BASE).thresholdRatio * 1_048_576, 200_000)
  assert.equal(policyFor(OPTIONS, 1_050_000, 0, BASE).thresholdRatio * 1_050_000, 200_000)
})

test('policyFor respects the reserved completion tokens the engine subtracts', () => {
  // 1M window, 128000 reserved: the budget fits, so it is lowered to 200k.
  assert.equal(policyFor(OPTIONS, 1_000_000, 128_000, BASE).thresholdRatio * 1_000_000, 200_000)
  // 1M window, 393216 reserved (tokenrhythm/deepseek-flash measured): the budget
  // still fits, and stays the absolute 200k rather than shrinking to 0.2*window.
  assert.equal(policyFor(OPTIONS, 1_000_000, 393_216, BASE).thresholdRatio * 1_000_000, 200_000)
  // A window whose reservation plus tail leaves less than the budget is REFUSED
  // rather than lowered: the policy would not fit under the window's own budget.
  assert.equal(policyFor(OPTIONS, 300_000, 100_000, BASE), undefined)
  // Only LOWERS: on a 300k window the engine's own trigger is
  // min(180000, 300000 - 30000 - 65536) = 180000, already below the 200k budget,
  // so this route is left exactly as the deployment tuned it.
  assert.equal(policyFor(OPTIONS, 300_000, 30_000, BASE), undefined)
  // ...but a window whose own trigger is ALREADY under the budget keeps it.
  assert.equal(policyFor({ ...OPTIONS, thresholdTokens: 210_000 }, 300_000, 30_000, BASE), undefined)
})

test('policyFor leaves small or impossible windows alone', () => {
  // 262144 is below minWindowTokens: this route keeps the measured ratio path.
  assert.equal(policyFor(OPTIONS, 262_144, 0, BASE), undefined)
  assert.equal(policyFor(OPTIONS, 249_999, 0, BASE), undefined)
  // Only ever LOWERS: a 262k window with a 128k completion reservation already
  // resolves to ~69k, and 200k would RAISE it past what the window can hold.
  assert.equal(policyFor(OPTIONS, 262_144, 128_000, BASE), undefined)
  // cliproxyapi/grok-4.6 declares maxTokens == contextWindow: compaction can
  // never fire there (the engine throws "leaving no message budget"), which is
  // a routing-config fact this plugin must not paper over with a bogus policy.
  assert.equal(policyFor(OPTIONS, 500_000, 500_000, BASE), undefined)
  assert.equal(policyFor(OPTIONS, 0, 0, BASE), undefined)
  assert.equal(policyFor(OPTIONS, Number.NaN, 0, BASE), undefined)
  // A window whose own trigger is already below the budget is untouched: this is
  // the "never raise" rule that keeps measured small-window behavior intact.
  assert.equal(policyFor(OPTIONS, 400_000, 0, { thresholdRatio: 0.5, headroomTokens: 65_536 }), undefined)
})

function fixture({ contextWindow = 1_000_000, provider = 'workbuddy-cn', model = 'deepseek-v4.1-flash', maxTokens = 393_216, resolveFails = false } = {}) {
  const calls = []
  const effects = []
  const warnings = []
  const engine = {
    config: { thresholdRatio: 0.6, headroomTokens: 65_536, maxTokens: 65_536, retainRatio: 0.16, modelPolicies: [] },
    // Host semantics: the pre-step path delegates pressure to compactPressure,
    // and the model-switch check calls compactPressure directly. The plugin
    // wraps that shared method, so both paths must go through it here.
    async compactIfNeeded(agent, trigger, signal) {
      if (trigger === 'pressure') return this.compactPressure(agent, agent.session.requestHeader(), signal, false)
      calls.push([agent, trigger, signal])
      return null
    },
    async compactPressure(agent, header, signal, requireBelowThreshold) {
      calls.push([agent, header, signal, requireBelowThreshold])
      return null
    },
    compactRegion: async () => ({}),
  }
  const ctx = {
    get: (name) => (name === 'compaction' ? engine : undefined),
    // Mirrors the real host: the effect RUNS immediately and returns the restore.
    effect: (fn) => { const restore = fn(); effects.push(restore); return restore },
    logger: { warn: (message) => warnings.push(message) },
    llm: {
      resolveModelInfo: async (wantProvider, wantModel) => {
        if (resolveFails) throw new Error('unknown provider')
        assert.equal(wantProvider, provider)
        assert.equal(wantModel, model)
        return { provider, id: model, name: model, context: { contextWindow } }
      },
    },
  }
  const agent = { session: { requestHeader: () => ({ config: { provider, model, maxTokens } }) } }
  return { ctx, engine, agent, calls, effects, warnings }
}

test('the pressure path rewrites the routed model policy before the engine prices it', async () => {
  const f = fixture()
  const original = f.engine.compactPressure
  apply(f.ctx, { thresholdTokens: 200_000, retainTokens: 60_000 })
  assert.notEqual(f.engine.compactPressure, original, 'compactPressure must be wrapped')
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.calls.length, 1)
  // The wrapper forwards the original argument list unchanged.
  assert.equal(f.calls[0][0], f.agent)
  assert.equal(f.calls[0][1].config.provider, 'workbuddy-cn')
  assert.equal(f.calls[0][1].config.model, 'deepseek-v4.1-flash')
  assert.equal(f.calls[0][3], false)
  const policy = f.engine.config.modelPolicies.find((entry) => entry.provider === 'workbuddy-cn')
  assert.ok(policy, 'the routed provider must receive a policy even though no profile row declares it')
  assert.equal(policy.model, 'deepseek-v4.1-flash')
  assert.equal(policy.thresholdRatio * 1_000_000, 200_000)
  assert.equal(policy.retainTokens, 60_000)
})

test('a model switch prices the proposed route, not the durable one', async () => {
  const f = fixture()
  f.ctx.llm.resolveModelInfo = async () => ({ context: { contextWindow: 1_000_000 } })
  apply(f.ctx, { thresholdTokens: 200_000, retainTokens: 60_000 })
  const proposed = { config: { provider: 'switch-target', model: 'large-window', maxTokens: 8192 } }
  await f.engine.compactPressure(f.agent, proposed, undefined, true)
  const policy = f.engine.config.modelPolicies.find((entry) => entry.provider === 'switch-target')
  assert.ok(policy, 'the proposed route must be priced before the switch is admitted')
  assert.equal(policy.thresholdRatio * 1_000_000, 200_000)
  assert.equal(policy.retainTokens, 60_000)
  assert.equal(f.calls[0][3], true)
})

test('late pressure lookups cannot reapply disposed or superseded policies', async () => {
  for (const replace of [false, true]) {
    const f = fixture(), delayed = Promise.withResolvers()
    const info = { context: { contextWindow: 1_000_000 } }
    f.ctx.llm.resolveModelInfo = () => delayed.promise
    apply(f.ctx, { thresholdTokens: 200_000 })
    const pending = f.engine.compactIfNeeded(f.agent, 'pressure')
    if (replace) {
      f.ctx.llm.resolveModelInfo = async () => info
      apply(f.ctx, { thresholdTokens: 300_000 })
      await f.engine.compactIfNeeded(f.agent, 'pressure')
    }
    f.effects[0]()
    delayed.resolve(info)
    await pending
    assert.deepEqual(f.engine.config.modelPolicies.map(p => p.thresholdRatio), replace ? [0.3] : [])
    f.effects[1]?.()
    assert.deepEqual(f.engine.config.modelPolicies, [])
  }
})

test('overlapping pressure lookups keep both exact route policies', async () => {
  const f = fixture()
  const delayed = Promise.withResolvers()
  const info = { context: { contextWindow: 1_000_000 } }
  f.ctx.llm.resolveModelInfo = async (provider) => provider === 'switch-target' ? delayed.promise : info
  apply(f.ctx, {})
  const proposed = { config: { provider: 'switch-target', model: 'large-window', maxTokens: 8192 } }
  const first = f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  const second = f.engine.compactPressure(f.agent, proposed, undefined, true)
  await first
  const afterFirst = f.engine.config.modelPolicies
  delayed.resolve(info)
  await second

  const firstPolicy = { provider: 'workbuddy-cn', model: 'deepseek-v4.1-flash', thresholdRatio: 0.4, retainTokens: 80_000 }
  assert.deepEqual(afterFirst, [firstPolicy])
  assert.deepEqual(f.engine.config.modelPolicies, [
    { provider: 'switch-target', model: 'large-window', thresholdRatio: 0.4, retainTokens: 80_000 },
    firstPolicy,
  ])
})

test('a policy inserted during the model lookup is merged and restored on disposal', async () => {
  const f = fixture()
  const delayed = Promise.withResolvers()
  f.ctx.llm.resolveModelInfo = () => delayed.promise
  apply(f.ctx, {})
  const pressure = f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  const external = {
    provider: 'workbuddy-cn', model: 'deepseek-v4.1-flash',
    thresholdRatio: 0.55, retainRatio: 0.17, summarizationProvider: 'summary', summarizationModel: 'summary-v2',
  }
  f.engine.config = { ...f.engine.config, modelPolicies: [external] }
  delayed.resolve({ context: { contextWindow: 1_000_000 } })
  await pressure

  const { retainRatio, ...kept } = external
  assert.deepEqual(f.engine.config.modelPolicies, [{ ...kept, thresholdRatio: 0.4, retainTokens: 80_000 }])
  f.effects[0]()
  assert.deepEqual(f.engine.config.modelPolicies, [external])
})

test('an overlapping lookup of the same route keeps an unchanged policy and the warm cache', async () => {
  const f = fixture()
  const delayed = Promise.withResolvers()
  const info = { context: { contextWindow: 1_000_000 } }
  let lookups = 0
  f.ctx.llm.resolveModelInfo = async () => ++lookups === 1 ? info : delayed.promise
  apply(f.ctx, {})
  const check = () => f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  const first = check()
  const second = check()
  await first
  const applied = f.engine.config.modelPolicies
  delayed.resolve(info)
  await second

  assert.equal(applied.length, 1)
  assert.strictEqual(f.engine.config.modelPolicies, applied, 'identical tuning must not rewrite the live array')
  const coldLookups = lookups
  await check()
  assert.equal(lookups, coldLookups, 'subsequent checks use the cached window')
})

test('an external threshold change is retaken on the next pressure check', async () => {
  const f = fixture()
  apply(f.ctx, { thresholdTokens: 200_000, retainTokens: 60_000 })
  const header = { config: { provider: 'workbuddy-cn', model: 'deepseek-v4.1-flash', maxTokens: 393_216 } }
  const entry = () => f.engine.config.modelPolicies.find((candidate) => candidate.provider === 'workbuddy-cn')
  await f.engine.compactPressure(f.agent, header, undefined, false)
  assert.equal(entry().thresholdRatio, 0.2)
  entry().thresholdRatio = 0.6
  await f.engine.compactPressure(f.agent, header, undefined, false)
  assert.equal(entry().thresholdRatio, 0.2, 'the absolute budget must survive an external raise')
})

test('an overflow recovery is never retuned, and a small window is left alone', async () => {
  const overflow = fixture()
  apply(overflow.ctx, {})
  await overflow.engine.compactIfNeeded(overflow.agent, 'context-overflow', undefined)
  assert.deepEqual(overflow.engine.config.modelPolicies, [])
  assert.equal(overflow.calls.length, 1)

  const small = fixture({ contextWindow: 262_144, provider: 'agentrouter-responses', model: 'gpt-6-astra', maxTokens: 128_000 })
  apply(small.ctx, {})
  await small.engine.compactIfNeeded(small.agent, 'pressure', undefined)
  assert.deepEqual(small.engine.config.modelPolicies, [], 'a 262k route keeps the ratio behavior it was measured under')
  assert.equal(small.warnings.length, 0)
  assert.equal(small.calls.length, 1)
})

test('a failing window lookup never blocks compaction and is reported', async () => {
  const f = fixture({ resolveFails: true })
  apply(f.ctx, {})
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.calls.length, 1, 'the engine must still run')
  assert.deepEqual(f.engine.config.modelPolicies, [])
  assert.match(f.warnings[0], /could not resolve the routed context window/)
})

test('the same route is resolved once, and a new route is retuned', async () => {
  const f = fixture()
  let lookups = 0
  const inner = f.ctx.llm.resolveModelInfo
  f.ctx.llm.resolveModelInfo = async (...args) => { lookups += 1; return inner(...args) }
  apply(f.ctx, {})
  for (let n = 0; n < 4; n++) await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(lookups, 1, 'the window is a property of the route, not of the step')
})

test('an existing route policy keeps its summarization route and its lower trigger', async () => {
  const f = fixture()
  const original = {
    provider: 'workbuddy-cn',
    model: 'deepseek-v4.1-flash',
    thresholdRatio: 0.2,
    summarizationProvider: 'cheap',
    summarizationModel: 'summary',
  }
  f.engine.config.modelPolicies = [original]
  apply(f.ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  // The route already fires at 200k, below the 400k budget: "only lower" means
  // it must stay untouched, summarization route included.
  assert.deepEqual(f.engine.config.modelPolicies, [original])
})

test('lowering an existing route merges the policy instead of replacing it', async () => {
  const f = fixture()
  f.engine.config.modelPolicies = [{
    provider: 'workbuddy-cn',
    model: 'deepseek-v4.1-flash',
    thresholdRatio: 0.9,
    headroomTokens: 10_000,
    retainRatio: 0.16,
    summarizationProvider: 'cheap',
    summarizationModel: 'summary',
  }]
  apply(f.ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  const policy = f.engine.config.modelPolicies[0]
  assert.equal(policy.thresholdRatio, 0.4)
  assert.equal(policy.retainTokens, 80_000)
  assert.equal(policy.retainRatio, undefined, 'the engine rejects both retention forms')
  assert.equal(policy.summarizationProvider, 'cheap')
  assert.equal(policy.summarizationModel, 'summary')
  assert.equal(policy.headroomTokens, 10_000)
})

test('an external summarization change survives the "no longer needs tuning" revert', async () => {
  const f = fixture()
  f.engine.config.modelPolicies = [{
    provider: 'workbuddy-cn',
    model: 'deepseek-v4.1-flash',
    thresholdRatio: 0.9,
    summarizationProvider: 'cheap',
    summarizationModel: 'summary-v1',
  }]
  let reserved = 0
  f.agent.session.requestHeader = () => ({
    config: { provider: 'workbuddy-cn', model: 'deepseek-v4.1-flash', maxTokens: reserved },
  })
  apply(f.ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.engine.config.modelPolicies[0].thresholdRatio, 0.4)

  // An external owner changes the summarization route while the plugin is
  // active. The revert must undo OUR fields only.
  f.engine.config.modelPolicies[0].summarizationModel = 'summary-v2'
  reserved = 600_000
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  const policy = f.engine.config.modelPolicies[0]
  assert.equal(policy.summarizationModel, 'summary-v2')
  assert.equal(policy.thresholdRatio, 0.9)
  assert.equal(policy.retainTokens, undefined)
})

test('disposal does not overwrite an external change to a plugin-owned field', async () => {
  const f = fixture()
  f.engine.config.modelPolicies = [{
    provider: 'workbuddy-cn',
    model: 'deepseek-v4.1-flash',
    thresholdRatio: 0.9,
    summarizationProvider: 'cheap',
    summarizationModel: 'summary-v3',
  }]
  apply(f.ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  f.engine.config.modelPolicies[0].thresholdRatio = 0.5
  f.engine.config.modelPolicies[0].summarizationModel = 'summary-v4'
  f.effects[0]()
  const policy = f.engine.config.modelPolicies[0]
  assert.equal(policy.thresholdRatio, 0.5, 'the external threshold is not overwritten')
  assert.equal(policy.summarizationModel, 'summary-v4')
  assert.equal(policy.retainTokens, undefined, 'the retention field is still owned and is removed')
})

test('disposal keeps an external retention change and restores only the owned threshold', async () => {
  const f = fixture()
  f.engine.config.modelPolicies = [{
    provider: 'workbuddy-cn',
    model: 'deepseek-v4.1-flash',
    thresholdRatio: 0.9,
    retainRatio: 0.16,
  }]
  apply(f.ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  f.engine.config.modelPolicies[0].retainTokens = 100_000
  f.effects[0]()
  const policy = f.engine.config.modelPolicies[0]
  assert.equal(policy.retainTokens, 100_000, 'the external retention is preserved')
  assert.equal(policy.retainRatio, undefined)
  assert.equal(policy.thresholdRatio, 0.9, 'our threshold is restored')
})

test('a route that stops needing tuning gets its original policy back; disposal restores it', async () => {
  const f = fixture()
  const original = {
    provider: 'workbuddy-cn',
    model: 'deepseek-v4.1-flash',
    thresholdRatio: 0.9,
    summarizationProvider: 'cheap',
    summarizationModel: 'summary',
  }
  f.engine.config.modelPolicies = [original]
  let reserved = 0
  f.agent.session.requestHeader = () => ({
    config: { provider: 'workbuddy-cn', model: 'deepseek-v4.1-flash', maxTokens: reserved },
  })
  apply(f.ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.engine.config.modelPolicies[0].thresholdRatio, 0.4)

  // A larger completion reservation leaves too little room for the budget, so
  // the plugin must restore the ORIGINAL entry, not delete the route's policy.
  reserved = 600_000
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.deepEqual(f.engine.config.modelPolicies, [original])

  reserved = 0
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.engine.config.modelPolicies[0].thresholdRatio, 0.4)
  f.effects[0]()
  assert.deepEqual(f.engine.config.modelPolicies, [original])
})

test('disposal removes a route policy that the plugin created', async () => {
  const f = fixture()
  apply(f.ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.engine.config.modelPolicies.length, 1)
  f.effects[0]()
  assert.deepEqual(f.engine.config.modelPolicies, [])
})

test('disposal restores the original method, and a bad config is rejected', async () => {
  const f = fixture()
  const original = f.engine.compactPressure
  apply(f.ctx, {})
  assert.equal(f.effects.length, 1)
  assert.notEqual(f.engine.compactPressure, original, 'the effect owns the install')
  f.effects[0]()
  assert.equal(f.engine.compactPressure, original)
  assert.throws(() => apply(f.ctx, { thresholdTokens: 10_000, retainTokens: 60_000 }), /must be below thresholdTokens/)
})

test('the preset mounts the plugin with the analysed numbers', async () => {
  const patch = await loadEntryYaml()
  const flatten = (rows) => rows.flatMap((row) => (row.config && Array.isArray(row.config) ? [row, ...flatten(row.config)] : [row]))
  const preset = flatten(patch.flatMap((entry) => entry.insert ?? [])).find((row) => row.id === 'preset-lean')
  const all = flatten(preset.config.plugins)
  const row = all.find((candidate) => candidate.id === 'compaction-absolute-threshold')
  assert.ok(row, 'compaction-absolute-threshold row missing from lean.patch.yml')
  assert.equal(row.disabled, undefined)
  assert.equal(row.config.thresholdTokens, 400_000)
  assert.equal(row.config.retainTokens, 80_000)
  assert.equal(row.config.minWindowTokens, 250_000)
  // 20261017-audit-p0: the preset may pin a summarization route (the 2026-10-02
  // gpt-6-astra fix), but it must NOT pin a threshold: those are resolved at
  // runtime from the real window by compaction-absolute-threshold, and a static
  // table silently misses runtime-registered providers.
  const basic = all.find((candidate) => candidate.id === 'compaction-basic')
  // 2026-12-07: the workbuddy-relay 15万 exception was reverted by user request
  // (one uniform 400k gate); this assertion is back to the strict form so any
  // future static threshold pin fails loudly instead of silently shadowing the
  // runtime table resolved from each route's real context window.
  for (const policy of basic.config.modelPolicies ?? []) {
    assert.equal(policy.thresholdRatio, undefined, 'static modelPolicies must not pin a threshold')
    assert.equal(policy.thresholdTokens, undefined, 'static modelPolicies must not pin a threshold')
    assert.ok(policy.summarizationProvider && policy.summarizationModel, 'static modelPolicies may only pin summarization')
  }
  // Compaction still fires well below the 600k ratio trigger, so the guard stays.
  assert.ok(all.some((candidate) => candidate.id === 'compaction-refill-guard'))
  // 20261129-opt9: tool-result-pruner rewrites older tool results in place,
  // breaking KV prefix cache for 103k-153k tokens right before full compaction.
  const pruner = all.find((candidate) => candidate.id === 'tool-result-pruner')
  assert.equal(pruner?.disabled, true, 'tool-result-pruner must stay disabled to preserve prefix KV cache')
})

test('the compaction catalog equals the promoted catalog, so the prefix never changes', async () => {
  const patch = await loadEntryYaml()
  const flatten = (rows) => rows.flatMap((row) => (row.config && Array.isArray(row.config) ? [row, ...flatten(row.config)] : [row]))
  const preset = flatten(patch.flatMap((entry) => entry.insert ?? [])).find((row) => row.id === 'preset-lean')
  const bootstrap = flatten(preset.config.plugins).find((row) => row.id === 'tool-bootstrap')
  const { residentTools, compactionTools, bootstrapTools } = bootstrap.config
  // The post-compaction branch builds `compactionTools ∪ team`; the
  // promoted branch builds `residentTools ∪ team`. The tool list sits
  // at the head of every request, so ANY difference between these sets is a
  // prefix-cache invalidation AND a catalog the model must re-learn. They must
  // therefore be the same set, and no bootstrap-only tool may disappear again
  // at re-promotion.
  assert.deepEqual([...compactionTools].sort(), [...residentTools].sort(), 'compactionTools must equal residentTools')
  // 2026-10-30: str_replace_editor left the bootstrap list (measured zero
  // first-step uses in 185 sessions and unreachable after promotion), so the
  // bootstrap catalog is now a subset of the resident one. Any name that
  // reappears here must be checked against the resident/compaction sets.
  const onlyBootstrap = bootstrapTools.filter((name) => !residentTools.includes(name))
  assert.deepEqual(onlyBootstrap, [], 'expected no bootstrap-only tool')
  for (const name of onlyBootstrap) {
    assert.ok(!compactionTools.includes(name), `${name} must not appear in the compaction catalog`)
  }
})

test('the module defaults match what the preset mounts', async () => {
  // A config-less mount must not fall back to a DIFFERENT documented policy:
  // the defaults and the mounted config have to be the same numbers.
  const source = await readFile(new URL('../compaction-absolute-threshold.mjs', import.meta.url), 'utf8')
  const preset = await loadEntryYaml()
  const flatten = (rows) => rows.flatMap((row) => (row.config && Array.isArray(row.config) ? [row, ...flatten(row.config)] : [row]))
  const root = flatten(preset.flatMap((entry) => entry.insert ?? [])).find((row) => row.id === 'preset-lean')
  const row = flatten(root.config.plugins).find((candidate) => candidate.id === 'compaction-absolute-threshold')
  assert.equal(Number(source.match(/DEFAULT_THRESHOLD_TOKENS = ([\d_]+)/)[1].replaceAll('_', '')), row.config.thresholdTokens)
  assert.equal(Number(source.match(/DEFAULT_RETAIN_TOKENS = ([\d_]+)/)[1].replaceAll('_', '')), row.config.retainTokens)
})

test('400k lowers the 1M trigger to exactly 400k and leaves smaller routes alone', () => {
  const OPTIONS_400K = { thresholdTokens: 400_000, retainTokens: 80_000, minWindowTokens: 250_000 }
  // The live default route (1M window) is rewritten to an exact 400k budget.
  assert.equal(policyFor(OPTIONS_400K, 1_000_000, 0, BASE).thresholdRatio * 1_000_000, 400_000)
  assert.equal(policyFor(OPTIONS_400K, 1_000_000, 393_216, BASE).thresholdRatio * 1_000_000, 400_000)
  assert.equal(policyFor(OPTIONS_400K, 1_048_576, 0, BASE).thresholdRatio * 1_048_576, 400_000)
  assert.equal(policyFor(OPTIONS_400K, 1_000_000, 0, BASE).retainTokens, 80_000)
  // Routes whose own trigger is already below 400k keep the measured ratio path:
  // raising them would delay compaction past what the deployment tuned.
  assert.equal(policyFor(OPTIONS_400K, 262_144, 0, BASE), undefined)
  assert.equal(policyFor(OPTIONS_400K, 262_144, 128_000, BASE), undefined)
  assert.equal(policyFor(OPTIONS_400K, 512_000, 65_536, BASE), undefined)
  // A window that cannot fit the budget plus the tail is refused, not lowered.
  assert.equal(policyFor(OPTIONS_400K, 470_000, 0, BASE), undefined)
})

test('the preset preserves native ordinary delegation waiting guidance and starts promoted to keep prefix cache stable', async () => {
  const patch = await loadEntryYaml()
  const flatten = rows => rows.flatMap(row => [row, ...(Array.isArray(row.config) ? flatten(row.config) : [])])
  const preset = flatten(patch.flatMap(row => row.insert ?? [])).find(row => row.id === 'preset-lean')
  const config = flatten(preset.config.plugins).find(row => row.id === 'tool-bootstrap').config
  assert.ok(config.keptSections.includes('tool:subagent'))
  assert.ok(config.keptSections.includes('tool:subagent_fork'))
  assert.equal(config.startPromoted, true)
  assert.equal(config.alwaysSuppressContextSources, true)
  assert.deepEqual([...config.bootstrapTools].sort(), [...config.residentTools].sort())
})

test('a native automatic pre-step sees the policy written through the real Cordis service proxy', async () => {
  const { Context, Service } = await runtime('@deepseek-ai/cordis')
  const { BasicCompactionEngine } = await runtime('@deepseek-ai/dsh-compaction-basic')
  const ctx = new Context()
  class Llm extends Service {
    constructor(context) { super(context, 'llm') }
    async resolveModelInfo() { return { context: { contextWindow: 1_000_000 } } }
  }
  class Meter extends Service { constructor(context) { super(context, 'tokenMeter') } }
  class Sessions extends Service { constructor(context) { super(context, 'sessions') } }
  try {
    const { SessionDataService } = await runtime('@deepseek-ai/dsh-session-data')
    await ctx.plugin({ name: 'policy-native-session-data', apply(context) { new SessionDataService(context) } })
  } catch { /* older runtime without dsh-session-data */ }
  await ctx.plugin({ name: 'policy-native-dependencies', apply(context) { new Llm(context); new Meter(context); new Sessions(context) } })
  // alpha.1 BasicCompactionEngine also injects sessionProjections and calls register().
  const { default: SessionProjections } = await runtime('@deepseek-ai/dsh-session-projection')
  await ctx.plugin(SessionProjections, {})
  let raw
  const observed = []
  class Engine extends BasicCompactionEngine {
    constructor(context) { super(context, { thresholdRatio: 0.6, retainRatio: 0.16, modelPolicies: [] }); raw = this }
    async compactPressure() { observed.push(this.config.modelPolicies); return null }
  }
  await ctx.plugin({ name: 'policy-native-engine', inject: ['llm', 'tokenMeter', 'sessions', 'sessionProjections'], apply(context) { new Engine(context) } })
  const original = raw.compactPressure
  await ctx.plugin({ name: 'policy-native-absolute', inject: ['compaction', 'llm'], apply }, { thresholdTokens: 400_000, retainTokens: 80_000 })
  assert.notEqual(ctx.get('compaction'), raw, 'the host returns a service proxy')
  assert.notEqual(raw.compactPressure, original, 'the wrapper must reach the raw engine used by native listeners')
  const agent = { session: { requestHeader: () => ({ config: { provider: 'runtime-only', model: 'large', maxTokens: 8192 } }) } }
  await ctx.waterfall('agent/pre-step', {
    agent, signal: new AbortController().signal,
    modelSelection: { provider: 'runtime-only', model: 'large' },
  }, async () => {})
  assert.equal(observed.length, 1)
  assert.equal(observed[0][0].thresholdRatio, 0.4)
  assert.equal(observed[0][0].retainTokens, 80_000)
})

function mockReasoningSession({
  provider = 'mistral-vibe',
  model = 'deepseek-v4.1-flash',
  anchorProvider = provider,
  anchorModel = model,
  reasoningChars = 1_260_000,
  usage = { inputTokens: 1_513, cacheReadTokens: 140_000, outputTokens: 4_000 },
  postAnchorToolTokens = 2_000,
  totalTokens = 412_000,
  baselineKind = 'estimated',
  extraTailEvents = [],
} = {}) {
  const events = [
    { seq: 0, type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: 'start' }] } } },
    {
      seq: 1,
      type: 'assistant/message',
      data: {
        message: {
          role: 'assistant',
          source: { provider: anchorProvider, model: anchorModel },
          content: reasoningChars > 0
            ? [{ type: 'reasoning', text: 'r'.repeat(reasoningChars) }, { type: 'text', text: 'ok' }]
            : [{ type: 'text', text: 'ok' }],
        },
        ...(usage === null ? {} : { usage }),
      },
    },
    { seq: 2, type: 'tool/result', data: { message: { role: 'toolResult', content: [{ type: 'text', text: 'out' }] } } },
    ...extraTailEvents.map((ev, index) => ({ seq: 3 + index, ...ev })),
  ]
  const surfaceSeqs = [0, 1, 2]
  const session = {
    seq: events.length,
    surface: { nodes: surfaceSeqs },
    eventAt: (seq) => events[seq],
    deriveEventMessage: (ev) => ev?.data?.message ?? null,
    requestHeader: () => ({ config: { provider, model, maxTokens: 32_000 } }),
  }
  const header = session.requestHeader()
  const measurement = {
    baseline: { kind: baselineKind, tokens: totalTokens - postAnchorToolTokens },
    totalTokens,
    nodes: [
      { seq: 0, tokens: 1_000 },
      { seq: 1, tokens: totalTokens - 1_000 - postAnchorToolTokens },
      { seq: 2, tokens: postAnchorToolTokens },
    ],
  }
  return { session, header, measurement }
}

test('effectivePressureFor skips phantom historical reasoning inflation while honoring real pressure spikes', async () => {
  // Real subagent 28412c0e pattern: 141.5k real prompt + 4k output + 2k new tool result = 147.5k,
  // while tokenMeter inflates to 412k due to 315k historical reasoning tokens.
  const phantom = mockReasoningSession()
  const result = effectivePressureFor(phantom.session, phantom.header, phantom.measurement)
  assert.ok(result, 'should compute real pressure when reasoning inflated the heuristic')
  assert.equal(result.providerProjected, 147_513)
  assert.ok(result.effectiveTokens < 400_000)

  // Integration through apply(): compactPressure short-circuits to null instead of firing compaction.
  const f = fixture({ contextWindow: 1_048_576, provider: 'mistral-vibe', model: 'deepseek-v4.1-flash', maxTokens: 32_000 })
  const meter = { measure: () => phantom.measurement }
  f.ctx.get = (serviceName) => (serviceName === 'compaction' ? f.engine : serviceName === 'tokenMeter' ? meter : undefined)
  f.agent.session = phantom.session
  apply(f.ctx, { thresholdTokens: 400_000, retainTokens: 80_000 })
  const skipped = await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(skipped, null)
  assert.equal(f.calls.length, 0, 'phantom reasoning pressure must not invoke native compaction')

  // Model switch (requireBelowThreshold=true) is NEVER skipped.
  await f.engine.compactPressure(f.agent, phantom.header, undefined, true)
  assert.equal(f.calls.length, 1, 'model switch checks must always reach native compaction')

  // Massive post-anchor tool output pushes real projected prompt over 400k -> MUST trigger compaction.
  const spike = mockReasoningSession({ postAnchorToolTokens: 260_000, totalTokens: 670_000 })
  meter.measure = () => spike.measurement
  f.agent.session = spike.session
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.calls.length, 2, 'real post-anchor tool spike must trigger native compaction')

  // Route that DOES replay reasoning reports real providerPrompt=398k -> MUST trigger compaction.
  const replayed = mockReasoningSession({
    usage: { inputTokens: 8_000, cacheReadTokens: 390_000, outputTokens: 4_000 },
    totalTokens: 500_000,
  })
  meter.measure = () => replayed.measurement
  f.agent.session = replayed.session
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.calls.length, 3, 'models that replay reasoning still trigger on real provider usage')

  // Buggy relay returning tiny fake usage (1+1) while non-reasoning surface exceeds 400k -> caught by nonReasoningFloor.
  const fakeUsage = mockReasoningSession({
    reasoningChars: 40_000, // 10k reasoning
    usage: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1 },
    totalTokens: 420_000, // 410k non-reasoning floor >= 400k!
  })
  meter.measure = () => fakeUsage.measurement
  f.agent.session = fakeUsage.session
  await f.engine.compactIfNeeded(f.agent, 'pressure', undefined)
  assert.equal(f.calls.length, 4, 'non-reasoning heuristic floor must protect against bogus tiny usage')
})

test('effectivePressureFor fails closed on route mismatch, post-anchor rewrites, zero reasoning, or usage baseline', () => {
  const routeChanged = mockReasoningSession({ anchorProvider: 'other-provider' })
  assert.equal(effectivePressureFor(routeChanged.session, routeChanged.header, routeChanged.measurement), undefined)

  const afterCompaction = mockReasoningSession({ extraTailEvents: [{ type: 'compaction/summary', data: {} }] })
  assert.equal(effectivePressureFor(afterCompaction.session, afterCompaction.header, afterCompaction.measurement), undefined)

  const afterHeaderChange = mockReasoningSession({ extraTailEvents: [{ type: 'request/header', data: { reason: 'change' } }] })
  assert.equal(effectivePressureFor(afterHeaderChange.session, afterHeaderChange.header, afterHeaderChange.measurement), undefined)

  const noReasoning = mockReasoningSession({ reasoningChars: 0 })
  assert.equal(effectivePressureFor(noReasoning.session, noReasoning.header, noReasoning.measurement), undefined)

  const usageBaseline = mockReasoningSession({ baselineKind: 'usage' })
  assert.equal(effectivePressureFor(usageBaseline.session, usageBaseline.header, usageBaseline.measurement), undefined)

  const missingUsage = mockReasoningSession({ usage: null })
  assert.equal(effectivePressureFor(missingUsage.session, missingUsage.header, missingUsage.measurement), undefined)
})

test('real TokenMeter + real Session: reasoning inflation skips premature compaction until real tokens cross 400k', async () => {
  const { Context, Service } = await runtime('@deepseek-ai/cordis')
  const { Session, SESSION_FORMAT_VERSION, default: SessionStorePlugin } = await runtime('@deepseek-ai/dsh-session')
  const { default: SessionProjections } = await runtime('@deepseek-ai/dsh-session-projection')
  const { default: TokenMeter } = await runtime('@deepseek-ai/dsh-token-meter')
  const { BasicCompactionEngine } = await runtime('@deepseek-ai/dsh-compaction-basic')

  const ctx = new Context()
  class Llm extends Service {
    constructor(context) { super(context, 'llm') }
    async resolveModelInfo() { return { context: { contextWindow: 1_048_576 }, defaultMaxTokens: 32_000 } }
    imageRequestPricing() { return undefined }
    fileRequestText() { return undefined }
  }
  let localSessionData
  try {
    const { SessionDataService } = await runtime('@deepseek-ai/dsh-session-data')
    await ctx.plugin({ name: 'real-meter-session-data', apply(context) { localSessionData = new SessionDataService(context) } })
  } catch { /* older runtime without dsh-session-data */ }
  await ctx.plugin({ name: 'real-meter-deps', apply(context) { new Llm(context) } })
  if (SessionStorePlugin) await ctx.plugin(SessionStorePlugin, {})
  else {
    class Sessions extends Service { constructor(context) { super(context, 'sessions') } }
    await ctx.plugin({ name: 'real-meter-sessions-fallback', apply(context) { new Sessions(context) } })
  }
  await ctx.plugin(SessionProjections, {})
  await ctx.plugin(TokenMeter, {})
  await new Promise(resolve => setImmediate(resolve))

  let nativeCalls = 0
  class Engine extends BasicCompactionEngine {
    constructor(context) { super(context, { thresholdRatio: 0.6, headroomTokens: 65_536, retainRatio: 0.16, modelPolicies: [], auto: false }) }
    async compactPressure() { nativeCalls += 1; return null }
  }
  await ctx.plugin({ name: 'real-meter-engine', inject: ['llm', 'tokenMeter', 'sessions', 'sessionProjections'], apply(context) { new Engine(context) } })
  await ctx.plugin({ name: 'real-meter-absolute', inject: ['compaction', 'llm'], apply }, { thresholdTokens: 400_000, retainTokens: 80_000, minWindowTokens: 250_000 })

  const session = Session.create('real-reasoning-pressure-test', [], {
    version: SESSION_FORMAT_VERSION,
    id: 'real-reasoning-pressure-test',
    createdAt: Date.now(),
    isSeeded: false,
    agentPreset: 'lean',
  }, 0, localSessionData)
  const header = { config: { provider: 'mistral-vibe', model: 'deepseek-v4.1-flash', maxTokens: 32_000 } }
  session.append('request/header', { header, reason: 'initial' })
  session.append('turn/start', { turn: 1 })
  session.append('user/message', {
    id: 'u1', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: 'analyze contract' }],
  }, { surfaceOp: 'append' })

  // 4 steps each with 105k heuristic tokens of reasoning (= 420k total heuristic > 400k),
  // while actual upstream prompt reported by provider stays at 140k.
  for (let step = 1; step <= 4; step += 1) {
    session.append('step/start', { turn: 1, step })
    const reasoning = 'x'.repeat(420_000)
    session.append('assistant/message', {
      turn: 1,
      step,
      message: {
        id: `a${step}`,
        role: 'assistant',
        source: { provider: 'mistral-vibe', model: 'deepseek-v4.1-flash' },
        content: [{ type: 'reasoning', text: reasoning }, { type: 'text', text: `step ${step}` }],
      },
      stream: [
        { type: 'chunk', time: 0, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } },
        { type: 'reasoning-chunks', time0: 0, index: 0, dt: [0], texts: [reasoning] },
        { type: 'chunk', time: 0, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: reasoning } } },
        { type: 'chunk', time: 0, chunk: { type: 'block-start', index: 1, blockType: 'text' } },
        { type: 'text-chunks', time0: 0, index: 1, dt: [0], texts: [`step ${step}`] },
        { type: 'chunk', time: 0, chunk: { type: 'block-end', index: 1, block: { type: 'text', text: `step ${step}` } } },
      ],
      usage: { inputTokens: 2_000, cacheReadTokens: 138_000, outputTokens: 3_000 },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step })
  }

  const m1 = ctx.get('tokenMeter').measure(session, header)
  assert.equal(m1.baseline.kind, 'estimated', 'real TokenMeter must fall back to inflated heuristic')
  assert.ok(m1.totalTokens > 400_000, `expected inflated measurement > 400k, got ${m1.totalTokens}`)

  const agent = { session }
  const res1 = await ctx.get('compaction').compactIfNeeded(agent, 'pressure', undefined)
  assert.equal(res1, null)
  assert.equal(nativeCalls, 0, 'real TokenMeter phantom reasoning inflation must NOT fire compaction')

  // Now append a genuinely huge 270k-token tool result (1,080,000 chars) after the 140k anchor -> real > 413k!
  session.append('tool/result', {
    turn: 1,
    step: 4,
    message: {
      id: 't4',
      role: 'toolResult',
      source: { callId: 'c4', toolName: 'bash' },
      content: [{ type: 'text', text: 'y'.repeat(1_080_000) }],
    },
  }, { surfaceOp: 'append' })
  await ctx.get('compaction').compactIfNeeded(agent, 'pressure', undefined)
  assert.equal(nativeCalls, 1, 'real post-anchor context growth over 400k MUST reach native compaction')
})
