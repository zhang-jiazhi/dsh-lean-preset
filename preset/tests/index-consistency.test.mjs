// Gateway family↔composition consistency guard (2026-09-22).
// 常驻说明负责路由，当前注册表生成家族清单；两者都不能误报不可用的工具。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { access } from 'node:fs/promises'
import { loadEntryYaml } from './entry-schema.mjs'
import { apply as gateway } from '../tool-gateway.mjs'
import { renderDynamicPluginIndex } from '../skill-search.mjs'

const allRows = (rows) => rows.flatMap(row => (row.config && Array.isArray(row.config) ? allRows(row.config) : [row]))
let gatewayTool
gateway({ tools: { register: value => { gatewayTool = value } } })

// MCP servers lean.patch.yml can expose, with their ENABLED state as mounted.
const patch = await loadEntryYaml()
const presetRows = allRows(patch.flatMap(row => row.insert ?? []).find(row => row.id === 'preset-lean').config.plugins)
const mcpServers = new Map()
for (const row of presetRows) {
  if (row.name !== '@deepseek-ai/dsh-mcp-client') continue
  mcpServers.set(row.config.serverName, row.disabled !== true)
}
const disabledInProfile = new Set(await profileDisabledServers())
const activeToolNames = ['cordis_inspect', ...[...mcpServers].filter(([s, enabled]) => enabled && !disabledInProfile.has(s)).map(([s]) => `mcp__${s}__sample`)]
const indexFor = names => renderDynamicPluginIndex({ tools: { view: () => ({ registrations: new Map(names.map(name => [name, { definition: { name } }])) }) } }, {})
const indexText = `${gatewayTool.description}\n${indexFor(activeToolNames)}`

// Never-registered / renamed names. Their presence in the index is the bug.
// 20261017-audit-p0: terminal_open/send/read/signal/close/list are real in
// 0.2.1 and are now indexed; only the names that still do not exist stay here.
const DEAD_NAMES = [
  'sidebar_open', 'terminal_create', 'terminal_resize', 'terminal_wait_for',
  'dev_config_effective', 'cordis_define', 'cordis_run', 'cordis_stop',
]

test('every promised mcp server is exposed by an enabled row', () => {
  const promised = new Set([...indexText.matchAll(/mcp__([A-Za-z0-9_-]+)__\*/g)].map(m => m[1]))
  for (const server of promised) {
    assert.equal(mcpServers.get(server), true, `index promises mcp__${server}__* but its lean.patch.yml row is disabled or absent`)
  }
})

test('no dead or renamed name survives in the index', () => {
  for (const name of DEAD_NAMES) {
    assert.ok(!indexText.includes(name), `stale index entry still promises "${name}"`)
  }
})

test('cordis entry names match the alpha.1 registration', () => {
  assert.match(indexText, /cordis_inspect\b/)
  assert.ok(!/cordis_inspect_\*/.test(indexText), 'wildcard hides the real names; name them explicitly')
})

test('tool_gateway names itself and the resident/subagent sets stay aligned', async () => {
  const { apply } = await import('../tool-gateway.mjs')
  let tool
  apply({ tools: { register: value => { tool = value } } })
  assert.equal(tool.name, 'tool_gateway')
  assert.match(tool.description, /tool_gateway/)
  const bootstrap = presetRows.find(row => row.id === 'tool-bootstrap')
  assert.ok(bootstrap.config.bootstrapTools.includes('tool_gateway'))
  // First-request read keeps file inspection off the bash/str_replace_editor path.
  assert.ok(bootstrap.config.bootstrapTools.includes('read'))
  assert.ok(bootstrap.config.residentTools.includes('tool_gateway'))
  assert.ok(bootstrap.config.compactionTools.includes('tool_gateway'))
  const child = bootstrap.config.subagentResidentTools
  assert.deepEqual(
    [...child].sort(),
    bootstrap.config.residentTools.filter(name => name !== 'subagent' && name !== 'exit_plan_mode' && name !== 'ask_user_question').sort(),
    'subagentResidentTools must be residentTools minus subagent/exit_plan_mode/ask_user_question',
  )
  assert.deepEqual([...bootstrap.config.subagentCompactionTools].sort(), [...child].sort())
})

test('every local preset entry referenced by lean.patch.yml exists', async () => {
  for (const row of presetRows) {
    if (typeof row.name !== 'string') continue
    const local = /^@local\/dsh-agent-preset-lean\/(.+\.mjs)$/.exec(row.name)
    if (!local) continue
    await assert.doesNotReject(
      access(new URL(`../${local[1]}`, import.meta.url)),
      `entry ${row.name} is referenced but missing on disk`,
    )
  }
})

// A server can be disabled at the preset layer OR at the profile layer; rc.2
// disabled the browser-use provider in the profile, so a preset-only scan would
// miss the very case this guard exists for. The profile file is optional: the
// check still runs on machines that only carry the preset.
async function profileDisabledServers() {
  const { readFile } = await import('node:fs/promises')
  const { existsSync } = await import('node:fs')
  const { homedir } = await import('node:os')
  const { join } = await import('node:path')
  const dir = process.env.DSH_PROFILE_DIR ?? join(homedir(), '.dsh', 'profiles', 'desktop')
  const file = join(dir, 'cordis.patch.yml')
  if (!existsSync(file)) return []
  const rows = await loadEntryYaml(file)
  const flatten = entries => entries.flatMap(entry => [
    entry,
    ...flatten(Array.isArray(entry?.config) ? entry.config : []),
    ...flatten(Array.isArray(entry?.config?.plugins) ? entry.config.plugins : []),
  ])
  return flatten(rows.flatMap(row => row.insert ?? []))
    .filter(row => row.name === '@deepseek-ai/dsh-mcp-client' && row.disabled === true)
    .map(row => row.config?.serverName)
    .filter(server => typeof server === 'string')
}

test('the gateway family index targets the enabled Playwright MCP server', async () => {
  const row = presetRows.find(entry => entry.id === 'mcp-playwright')
  assert.ok(row, 'the mcp-playwright row must exist')
  assert.notEqual(row.disabled, true, 'the browser capability must stay enabled')
  const server = row.config.serverName
  assert.match(indexText, new RegExp(`mcp__${server}__\\*`))
})

test('the gateway family index never advertises a disabled MCP server', async () => {
  const disabledServers = [
    ...presetRows.filter(entry => entry.name === '@deepseek-ai/dsh-mcp-client' && entry.disabled === true)
      .map(entry => entry.config.serverName),
    ...(await profileDisabledServers()),
  ]
  for (const server of disabledServers) {
    assert.ok(!indexText.includes(`mcp__${server}__`), `gateway index still promises disabled server ${server}`)
  }
  assert.ok(indexText.includes('mcp__playwright-persist__'), 'live index must name the mounted Playwright family')
  const withoutBrowser = indexFor(activeToolNames.filter(n => !n.startsWith('mcp__playwright-persist__')))
  assert.ok(!`${gatewayTool.description}\n${withoutBrowser}`.includes('mcp__playwright-persist__'))
})
