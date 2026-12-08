import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import * as zlib from 'node:zlib'
import { aggregateSessions, buildSessionMetrics, compactEvent, parseSessionLog } from '../tools/lean-session-metrics.mjs'

// Invented data only: no user logs, tool execution, or external requests.
const NOW = Date.now()
const session = (id, origin = 'user', createdAt = NOW) => ({ type: 'session', id, origin, agentPreset: 'lean', createdAt })
const call = (id, seq, time = NOW, name = 'tool_gateway') => ({
  type: 'tool/call', seq, time, data: { callId: id, name, arguments: JSON.stringify({ calls: [{ name: 'ok' }, { name: 'bad' }] }) },
})
const result = (id, seq, data = {}, time = NOW) => ({
  type: 'tool/result', seq, time, data: { message: { toolCallId: id, isError: false, content: [{ type: 'text', text: 'rendered success' }] }, ...data },
})
const message = (id, text, isError = false) => ({ toolCallId: id, isError, content: [{ type: 'text', text }] })
const statuses = [
  { index: 0, name: 'ok', status: 'ok' },
  { index: 1, name: 'bad', status: 'error', outcome: 'unknown', message: 'missing canonical result; outcome unknown — inspect before retrying' },
]
const metricsOf = events => buildSessionMetrics({ id: 'stats-fixture', file: 'synthetic', events })
const fullAndCompact = events => [metricsOf(events), metricsOf(parseSessionLog(events.map(e => JSON.stringify(e)).join('\n')).events)]

test('durable metadata-only batch survives full and compact metrics with child identities', () => {
  const event = result('metadata', 3, { meta: { gatewayCalls: statuses } })
  const events = [session('stats-fixture'), call('metadata', 2), event]
  const [full, compact] = fullAndCompact(events)
  for (const m of [full, compact]) {
    assert.equal(m.toolErrors, 0)
    assert.equal(m.gateway.batchPartialFailures, 1)
    assert.equal(m.gateway.batchFailedItems, 1)
    assert.equal(m.gateway.batchUnknownItems, 1)
    assert.equal(m.gateway.batchResults, 1)
    assert.equal(m.gateway.batchResultItems, 2)
    assert.equal(m.unionFailures, 1)
    assert.equal(m.failureRate, 1)
    assert.deepEqual(m.gateway.batchItemStatuses, { ok: 1, error: 1 })
    assert.equal(m.gateway.batchChildTools.bad.errors, 1)
    assert.equal(m.gateway.batchChildTools.bad.unknown, 1)
  }
  assert.deepEqual(compact, full)
  assert.deepEqual(compactEvent(event).data.meta.gatewayCalls.map(({ name, status, outcome }) => ({ name, status, outcome })),
    statuses.map(({ name, status, outcome }) => ({ name, status, outcome })))
})

test('all-ok metadata overrides business markers and legacy result metadata is supported', () => {
  const events = [session('stats-fixture'), call('ok', 2), result('ok', 3, {
    message: message('ok', 'BATCH PARTIAL FAILURE: 2/2 calls failed'),
    meta: { gatewayCalls: statuses.map(item => ({ ...item, status: 'ok', outcome: undefined })) },
  }), call('split', 4), result('split', 5, { result: { meta: { gatewayCalls: statuses } } })]
  for (const m of fullAndCompact(events)) {
    assert.equal(m.gateway.batchResults, 2)
    assert.equal(m.gateway.batchPartialFailures, 1)
    assert.equal(m.gateway.batchFailedItems, 1)
    assert.equal(m.unionFailures, 1)
    assert.equal(m.failureRate, 0.5)
  }
})

test('canonical outer flags and explicit wrappers never recurse into business errors', () => {
  const rows = [
    result('null', 3, { message: { toolCallId: 'null', content: [], error: null } }),
    result('business', 5, { message: { toolCallId: 'business', content: [{ type: 'object', value: { error: 'not a harness error', isError: true } }] } }),
    result('success', 7, { message: { toolCallId: 'success', isError: false, error: { code: 'BUSINESS' } } }),
    result('flag', 9, { result: { isError: true, content: [] } }),
    result('wrapper', 11, { message: undefined, toolCallId: 'wrapper', error: { message: 'not found', info: { code: 'FS_NOT_FOUND' } } }),
  ]
  const events = [session('stats-fixture'), ...rows.flatMap((row, i) => [call(['null', 'business', 'success', 'flag', 'wrapper'][i], i * 2 + 2, NOW, 'read'), row])]
  for (const m of fullAndCompact(events)) {
    assert.equal(m.toolErrors, 2)
    assert.equal(m.errorRate, 2 / 5)
    assert.deepEqual(m.errorCodes, { '(no-code)': 1, FS_NOT_FOUND: 1 })
  }
})

test('outer-plus-batch failure is a union and includes returned orphan results', () => {
  const events = [session('stats-fixture'), call('both', 2), result('both', 3, {
    message: message('both', 'BATCH PARTIAL FAILURE: 1/2 calls failed', true),
  }), call('pending', 4), result('orphan', 5, { message: message('orphan', 'Error: invalid arguments', true) })]
  for (const m of fullAndCompact(events)) {
    assert.equal(m.resolvedResults, 2)
    assert.equal(m.pendingCalls, 1)
    assert.equal(m.toolErrors, 2)
    assert.equal(m.unionFailures, 2)
    assert.equal(m.failureRate, 1)
    assert.equal(aggregateSessions([m]).unionFailures, 2)
  }
})

function reportFor(sessionEvents) {
  const root = mkdtempSync(join(tmpdir(), 'lean-result-stats-'))
  try {
    for (const [index, events] of sessionEvents.entries()) {
      const dir = join(root, `session-${index}`)
      mkdirSync(dir)
      writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(events.map(e => JSON.stringify(e)).join('\n'))))
    }
    return JSON.parse(execFileSync(process.execPath, [join(homedir(), '.dsh/bin/lean-usage-report.mjs'), '--days', '7', '--json', '--sessions-root', root], {
      encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, maxBuffer: 1024 * 1024,
    }))
  } finally {
    // The only deletion target is the exact fresh mkdtemp directory above.
    assert.ok(root.startsWith(join(tmpdir(), 'lean-result-stats-')))
    rmSync(root, { recursive: true, force: true })
  }
}

test('exploratory report separates skill sources and excludes old or failed rule receipts', () => {
  const old = NOW - 8 * 86400000
  const notice = (id, kind, time = NOW, rules) => ({ type: 'user/message', time, data: { id, source: { kind, rules } } })
  const ruleNotice = (kind, time) => notice('rule', 'plugin:lean-rules', time, { kind, entries: [{ digest: 'a'.repeat(64) }] })
  const { compliance } = reportFor([
    [session('report-excluded'), ruleNotice('core', old), ruleNotice('error'), notice('skill-gesture-old', 'skill-invocation', old)],
    [session('report-active'), ruleNotice('core'), notice('skill-load-direct', 'skill-invocation'),
      notice('skill-gesture-explicit', 'skill-invocation'), notice('legacy-skill', 'skill-invocation')],
  ])
  assert.equal(compliance.validForAcceptance, false)
  assert.equal(compliance.rulesInjectedSessions, 1)
  assert.equal(compliance.skillToolInjections, 1)
  assert.equal(compliance.slashSkillInjections, 1)
  assert.equal(compliance.unknownSkillInjections, 1)
})

test('usage report fixes five-case audit, preserves keys and dedup-before-window', () => {
  const old = NOW - 8 * 86400000
  const events = [session('audit'),
    call('null', 2, NOW, 'read'), result('null', 3, { message: { toolCallId: 'null', error: null, content: [] } }),
    call('business', 4, NOW, 'read'), result('business', 5, { message: { toolCallId: 'business', content: [{ type: 'object', value: { error: 'business' } }] } }),
    call('split', 6), result('split', 7, { result: { meta: { gatewayCalls: statuses.map(x => ({ ...x, outcome: undefined })) } } }),
    call('both', 8), result('both', 9, { message: message('both', 'BATCH PARTIAL FAILURE: 1/2 calls failed', true) }),
    call('unknown', 10), result('unknown', 11, { meta: { gatewayCalls: statuses } }),
    call('old', 12, old), result('old', 13, {}, old), result('old', 14, { message: message('old', 'Error: replay', true) }),
  ]
  const report = reportFor([events])
  assert.equal(report.totals.results, 5)
  assert.equal(report.totals.errors, 1)
  assert.equal(report.totals.errorRate, 20)
  assert.equal(report.totals.partialBatches, 2)
  assert.equal(report.totals.batchFailedResults, 3)
  assert.equal(report.totals.batchFailedItems, 3)
  assert.equal(report.totals.batchUnknownItems, 1)
  assert.equal(report.totals.unionFailures, 3)
  assert.equal(report.totals.failureRate, 60)
  assert.equal(report.window.duplicateResults, 1)
  assert.equal(report.window.excludedResults, 1)
  for (const key of ['window', 'totals', 'byPhase', 'calls', 'errors', 'errorKeys', 'resident']) assert.ok(key in report)
})

test('usage report distinguishes scanned/result sessions, layers, codes and guard categories', () => {
  const texts = [
    ['sleep', 'sleep/polling is blocked; use job_output', null, 'workflow-sleep-poll-guard'],
    ['team', 'Team tool is unavailable in this ordinary session', null, 'team-session-routing'],
    ['cancel', 'User cancelled confirmation', 'USER_CANCEL', 'confirmation-cancelled'],
    ['permission', 'Permission denied under sandbox', 'EACCES', 'permission-policy-denied'],
    ['args', 'Provide the exact tool name for action="describe"', null, 'arguments-validation'],
    ['fs', 'cannot read path: not found', 'FS_NOT_FOUND', 'fs-path-missing'],
  ]
  const main = [session('main'), ...texts.flatMap(([id, text, code], i) => [call(id, 2 + i * 2, NOW, 'read'), result(id, 3 + i * 2, {
    message: message(id, text, true), ...(code ? { error: { code: 'LOW_PRIORITY', info: { code } } } : {}),
  })])]
  const delegated = [session('sub', 'subagent', NOW + 1), call('meta', 2), result('meta', 3, { meta: { gatewayCalls: statuses } })]
  const inactive = [session('inactive'), call('old', 2, NOW - 8 * 86400000), result('old', 3, {}, NOW - 8 * 86400000)]
  const report = reportFor([main, delegated, inactive])
  assert.equal(report.window.sessions, 3)
  assert.equal(report.window.matchedSessions, 3)
  assert.equal(report.window.resultSessions, 2)
  assert.equal(report.byOrigin.main.matchedSessions, 2)
  assert.equal(report.byOrigin.main.resultSessions, 1)
  assert.equal(report.byOrigin.subagent.results, 1)
  assert.equal(report.byOrigin.subagent.batchUnknownItems, 1)
  assert.deepEqual(report.errorCodes, { '(no-code)': 3, EACCES: 1, FS_NOT_FOUND: 1, USER_CANCEL: 1 })
  for (const [, , , category] of texts) assert.equal(report.errorCategories[category], 1)
  assert.equal(report.batch.childTools.bad.unknown, 1)
  const fallback = reportFor([[session('fallback'), call('f', 2, NOW, 'read'), result('f', 3, { message: message('f', 'not found', true), error: { code: 'FS_NOT_FOUND' } })]])
  assert.equal(fallback.errorCodes.FS_NOT_FOUND, 1, 'durable data.error.code fallback')
})

test('usage report metadata success ignores marker and resident cost stays latest-main', () => {
  const header = (tools, time) => ({ type: 'request/header', seq: 1, time, data: { reason: 'initial', header: { tools: tools.map(name => ({ name, parameters: {} })) } } })
  const report = reportFor([
    [session('main-cost'), header(['bash', 'read'], NOW)],
    [session('sub-cost', 'subagent', NOW + 1), header(['read'], NOW + 1), call('all-ok', 2), result('all-ok', 3, {
      message: message('all-ok', 'BATCH PARTIAL FAILURE: 1/1 calls failed'), meta: { gatewayCalls: [{ name: 'read', status: 'ok' }] },
    })],
  ])
  assert.equal(report.totals.partialBatches, 0)
  assert.equal(report.totals.failureRate, 0)
  assert.equal(report.totals.batchResults, 1)
  assert.equal(report.resident.sessionId, 'main-cost')
  assert.equal(report.resident.sessionScope, 'latest-main-session')
  assert.equal(report.resident.tools, 2)
  assert.equal(report.resident.latestSession.sessionId, 'sub-cost')
})
