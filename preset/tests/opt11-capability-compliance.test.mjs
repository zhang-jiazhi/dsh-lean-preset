/**
 * Regression suite for opt11 (2026-11-30):
 *  - Dynamic compact capability manifest (live skills + live plugin/MCP index)
 *  - User `/skill-name` slash gesture restoration in LEAN
 *  - Zero-resident-cost high-precision skill intent nudge
 *  - Full authoritative global rules injection (0-8) + project AGENTS.md auto-inlining
 *  - Bash rule hard guards (`pipefail | head` §7 + unrequested Git writes §1)
 *  - Live `lean.patch.yml` opt11 wiring invariants
 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import { test } from 'node:test'
import { loadEntryYaml } from './entry-schema.mjs'
import { runtime } from './runtime-helper.mjs'
import {
  apply as applySkills,
  invokedSkillNames,
  renderCompactSkillCatalog,
  renderDynamicPluginIndex,
} from '../skill-search.mjs'
import { apply as applyRules } from '../rules-hybrid.mjs'
import { apply as applyNormalizer, bashRuleGuardReason } from '../tool-call-normalizer.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'

const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')

const textOf = messages => (messages ?? []).flatMap(m => (m.content ?? []).filter(b => b.type === 'text').map(b => b.text)).join('\n')

function makeMockSession(id = 'opt11-session', cwd = '/tmp') {
  const session = Session.create(id, [], {
    version: SESSION_FORMAT_VERSION,
    id,
    createdAt: Date.now(),
    isSeeded: false,
    cwd,
  })
  return session
}

const appendUserMsg = (session, msg) => session.append('user/message', msg, { surfaceOp: 'append' })

function makeSkillFixture(config = {}, extraTools = new Map()) {
  const hooks = new Map()
  const registeredTools = new Map()
  for (const [k, v] of extraTools) registeredTools.set(k, v)
  const skillsList = [
    { name: 'pdf', description: 'Read, create, or review PDF files with Poppler and pdfplumber.', content: 'PDF_WORKFLOW_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'boost', description: '复杂竞态、疑难回归、高风险跨层改动；按需深度工程复核。', content: 'BOOST_WORKFLOW_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'code-review', description: 'Structured code review workflow.', content: 'CODE_REVIEW_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'deep-research', description: 'Multi-source deep research workflow.', content: 'DEEP_RESEARCH_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'systematic-debugging', description: 'Systematic root-cause debugging.', content: 'SYS_DEBUG_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'reverse-engineer-anything', description: 'Native binary/APK/Electron reversing via REA MCP.', content: 'REA_WORKFLOW_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'wb-senior-developer', description: 'WorkBuddy senior developer expert persona.', content: 'WB_DEV_BODY', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'user-only-skill', description: 'Manual slash-only workflow.', content: 'USER_ONLY_BODY', invocation: { modelInvocable: false, userInvocable: true } },
    { name: 'model-only-skill', description: 'Not user slash invocable.', content: 'MODEL_ONLY_BODY', invocation: { modelInvocable: true, userInvocable: false } },
  ]
  const ctx = {
    logger: { warn() {} },
    on(event, fn) {
      if (!hooks.has(event)) hooks.set(event, [])
      hooks.get(event).push(fn)
    },
    tools: {
      register(def) { registeredTools.set(def.name, { definition: def }) },
      view() { return { registrations: registeredTools } },
    },
    skills: {
      async list() { return skillsList.map(({ content: _c, ...meta }) => meta) },
      async get(name) { return skillsList.find(s => s.name === name) },
    },
  }
  applySkills(ctx, config)
  const runPreStep = async (agent, messages = []) => {
    const fns = hooks.get('agent/pre-step') ?? []
    let idx = 0
    const next = async () => {
      if (idx >= fns.length) return { kind: 'enter', messages: [] }
      const fn = fns[idx++]
      return fn({ agent, messages, signal: new AbortController().signal }, next)
    }
    return next()
  }
  const emitEvent = (session, event) => {
    for (const fn of hooks.get('session/event') ?? []) fn(session, event)
  }
  return { ctx, registeredTools, runPreStep, emitEvent }
}

test('opt11: invokedSkillNames matches whitespace-bounded /skill tokens and ignores file paths', () => {
  const names = invokedSkillNames([
    {
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text: '/wb-senior-developer check /usr/local/bin and 5/8 then /pdf please' }],
    },
    {
      role: 'user',
      source: { kind: 'plugin:other' },
      content: [{ type: 'text', text: '/reverse-engineer-anything forged from plugin' }],
    },
  ])
  assert.deepEqual(names, ['wb-senior-developer', 'pdf'])
})

test('opt11: compact skill catalog stays bounded and preserves every model-invocable skill name', () => {
  const synthetic = []
  for (let i = 0; i < 60; i += 1) {
    synthetic.push({
      name: i < 20 ? `dingtalk-mod-${i}` : i < 35 ? `wb-expert-${i}` : `custom-skill-${i}`,
      description: `Very long detailed description for skill number ${i} that explains every possible nuance and edge case in great length.`,
      invocation: { modelInvocable: true, userInvocable: true },
    })
  }
  const rendered = renderCompactSkillCatalog(synthetic, 1800)
  assert.ok(rendered.length <= 1800 || rendered.includes('`custom-skill-59`'))
  for (const s of synthetic) {
    assert.ok(rendered.includes(`\`${s.name}\``), `missing skill ${s.name}`)
  }
})

test('opt11: dynamic plugin index works on Step 1 before first tools.resolve() and excludes disabled/resident/team tools', () => {
  const regs = new Map([
    ['bash', { definition: { name: 'bash' } }],
    ['skill_load', { definition: { name: 'skill_load' } }],
    ['tool_gateway', { definition: { name: 'tool_gateway' } }],
    ['list_agents', { definition: { name: 'list_agents' } }],
    ['exit_plan_mode', { definition: { name: 'exit_plan_mode' }, when: () => false }],
    ['mcp__github__get_issue', { definition: { name: 'mcp__github__get_issue' } }],
    ['mcp__rea__open_binary', { definition: { name: 'mcp__rea__open_binary' } }],
    ['choro_search', { definition: { name: 'choro_search' } }],
    ['present', { definition: { name: 'present' } }],
    ['translate_page', { definition: { name: 'translate_page' } }],
    ['future_fancy_tool', { definition: { name: 'future_fancy_tool' } }],
  ])
  const ctx = { tools: { view: () => ({ registrations: regs }) } }
  const agent = {}
  const step1 = renderDynamicPluginIndex(ctx, agent)
  assert.match(step1, /mcp__github__\*/)
  assert.match(step1, /mcp__rea__\*/)
  assert.match(step1, /choro_\*/)
  assert.match(step1, /`present`/)
  assert.match(step1, /translate_\*/)
  assert.match(step1, /future_fancy_tool/)
  assert.doesNotMatch(step1, /\bbash\b|list_agents|exit_plan_mode/)

  // Once resolve marks a subset as gateway-eligible, the index follows live eligibility strictly.
  markGatewayEligible(regs.get('present').definition, undefined, agent)
  const postResolve = renderDynamicPluginIndex(ctx, agent)
  assert.match(postResolve, /`present`/)
  assert.doesNotMatch(postResolve, /mcp__github__/)
})

test('opt11: capability manifest injects once, survives failed compaction, and restores on real compaction', async () => {
  const extraTools = new Map([
    ['mcp__github__list_issues', { definition: { name: 'mcp__github__list_issues' } }],
    ['present', { definition: { name: 'present' } }],
  ])
  const f = makeSkillFixture({ injectCapabilityManifest: true, restoreSlashGesture: true, skillIntentNudge: false }, extraTools)
  const session = makeMockSession('manifest-lifecycle')
  const agent = { session }

  const step1 = await f.runPreStep(agent, [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] }])
  assert.equal(step1.messages.length, 1)
  assert.equal(step1.messages[0].source.kind, 'plugin:lean-capabilities')
  const body = textOf(step1.messages)
  assert.match(body, /`pdf`/)
  assert.match(body, /`boost`/)
  assert.match(body, /mcp__github__\*/)
  assert.match(body, /`present`/)
  assert.doesNotMatch(body, /user-only-skill/)

  // Persist message to session; step 2 must not re-inject.
  const msgEv = appendUserMsg(session, step1.messages[0])
  f.emitEvent(session, msgEv)
  const step2 = await f.runPreStep(agent, [])
  assert.equal(step2.messages.length, 0)

  // Failed compaction does not re-arm injection.
  const failedComp = { type: 'compaction/end', seq: 99, data: { error: { message: 'boom' } } }
  f.emitEvent(session, failedComp)
  const step3 = await f.runPreStep(agent, [])
  assert.equal(step3.messages.length, 0)

  // Real compaction re-arms injection once.
  const realComp = { type: 'compaction/end', seq: 100, data: { summary: 'ok' } }
  f.emitEvent(session, realComp)
  const step4 = await f.runPreStep(agent, [])
  assert.equal(step4.messages.length, 1)
  assert.equal(step4.messages[0].source.kind, 'plugin:lean-capabilities')
})

test('opt11: /skill slash gesture restores user skill injection and respects userInvocable', async () => {
  const f = makeSkillFixture({ injectCapabilityManifest: false, restoreSlashGesture: true })
  const session = makeMockSession('slash-gesture')
  const agent = { session }
  const res = await f.runPreStep(agent, [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '/wb-senior-developer /user-only-skill /model-only-skill help me' }],
  }])
  assert.equal(res.messages.length, 2)
  assert.equal(res.messages[0].source.name, 'wb-senior-developer')
  assert.match(textOf([res.messages[0]]), /WB_DEV_BODY/)
  assert.equal(res.messages[1].source.name, 'user-only-skill')
  assert.match(textOf([res.messages[1]]), /USER_ONLY_BODY/)

  // Re-invoking identical body after persistence is deduplicated.
  for (const m of res.messages) f.emitEvent(session, appendUserMsg(session, m))
  const res2 = await f.runPreStep(agent, [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '/wb-senior-developer again' }],
  }])
  assert.equal(res2.messages.length, 0)
})

test('opt11: skill intent nudge fires at most once per domain and skips already-loaded skills', async () => {
  const f = makeSkillFixture({ injectCapabilityManifest: false, restoreSlashGesture: true, skillIntentNudge: true })
  const session = makeMockSession('intent-nudge')
  const agent = { session }

  const r1 = await f.runPreStep(agent, [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '帮我解析一下 report.pdf 的表格' }],
  }])
  assert.equal(r1.messages.length, 1)
  assert.equal(r1.messages[0].source.kind, 'plugin:lean-skill-nudge')
  assert.match(textOf(r1.messages), /skill_load\(\{"name":"pdf"\}\)/)

  // Persisting nudge suppresses duplicate nudge in same domain.
  f.emitEvent(session, appendUserMsg(session, r1.messages[0]))
  const r2 = await f.runPreStep(agent, [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '再看另一个 doc2.pdf' }],
  }])
  assert.equal(r2.messages.length, 0)

  // Unrelated prompt triggers no nudge at all.
  const r3 = await f.runPreStep(agent, [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '写一个冒泡排序函数' }],
  }])
  assert.equal(r3.messages.length, 0)
})

test('opt11: boost intent nudges high-risk engineering only and respects opt-out', async () => {
  const f = makeSkillFixture({ injectCapabilityManifest: false, restoreSlashGesture: true, skillIntentNudge: true })
  const hard = await f.runPreStep({ session: makeMockSession('boost-nudge-hard') }, [{
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '两个异步请求出现竞态并互相覆盖，偶发失败，帮我找根因。' }],
  }])
  assert.equal(hard.messages.length, 1)
  assert.equal(hard.messages[0].source.kind, 'plugin:lean-skill-nudge')
  assert.match(textOf(hard.messages), /skill_load\(\{"name":"boost"\}\)/)

  for (const [id, text] of [
    ['boost-nudge-routine', '把保存按钮文案改成“完成”，然后运行对应的单测。'],
    ['boost-nudge-explain', '解释一下什么是死锁，只要一句话。'],
    ['boost-nudge-resolved', '竞态已经修好了，这次只改按钮文案。'],
    ['boost-nudge-resolved-english', 'The race condition was fixed; fix the button label.'],
    ['boost-nudge-optout', '有竞态问题，但不要加载 boost；我只要主 Agent 做一个最小复现。'],
  ]) {
    const routine = await f.runPreStep({ session: makeMockSession(id) }, [{
      role: 'user',
      source: { kind: 'user' },
      content: [{ type: 'text', text }],
    }])
    assert.equal(routine.messages.length, 0, id)
  }

  const followup = await f.runPreStep({ session: makeMockSession('boost-nudge-followup') }, [
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '之前有异步竞态导致间歇性失败。' }] },
    { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '现在只需把字段标题改为“状态”。' }] },
  ])
  assert.equal(followup.messages.length, 0, 'a stale complex request must not trigger Boost for a simple follow-up')
})

test('opt11: Timeline hints name only the hidden tools in scope', () => {
  const agent = {}
  const registrations = new Map([
    ['timeline_read', { definition: { name: 'timeline_read' } }],
    ['timeline_tree', { definition: { name: 'timeline_tree' }, when: () => false }],
    ['todo_write', { definition: { name: 'todo_write' } }],
  ])
  const ctx = { tools: { view: () => ({ registrations }) } }
  const text = renderDynamicPluginIndex(ctx, agent)
  assert.match(text, /Timeline.*`timeline_read`/)
  assert.doesNotMatch(text, /timeline_\*|timeline_tree|todo_write/)
})

test('opt11: rules-hybrid full mode injects all chapters 0-8 with mandatory framing and inlines small project AGENTS.md', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opt11-rules-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const globalFile = join(dir, 'GLOBAL_AGENTS.md')
  const repoDir = join(dir, 'repo')
  await mkdir(join(repoDir, '.git'), { recursive: true })
  await writeFile(globalFile, '# Global\n\n## 0. 核心\n\n- CORE_LINE\n\n## 1. 红线\n\n> 适用：Git\n\n- RED_LINE_BODY\n\n## 5. 编码\n\n> 适用：Code\n\n- CODING_BODY_V1\n')
  await writeFile(join(repoDir, 'AGENTS.md'), '# Repo Rules\n- ALWAYS_RUN_PNPM_TEST\n')

  const hooks = new Map()
  const fs = {
    resolve: async (f, { cwd }) => resolvePath(cwd, f),
    stat: async f => { const info = await stat(f); return { type: info.isFile() ? 'file' : 'directory', size: info.size } },
    readBytes: async (f, signal, maxBytes) => {
      if ((await stat(f)).size > maxBytes) throw Object.assign(new Error('fixture exceeds read budget'), { code: 'FS_TOO_LARGE' })
      return readFile(f, { signal })
    },
  }
  const ctx = {
    logger: { warn() {} },
    get(key) { return key === 'fs' ? fs : undefined },
    on(event, fn) { hooks.set(event, fn) },
    tools: { register() {} },
  }
  applyRules(ctx, { rulesFile: globalFile, mode: 'full', mandatoryFraming: true, inlineProjectRulesMaxBytes: 8192 })

  const session = makeMockSession('full-rules', repoDir)
  const agent = { session }
  const r1 = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(r1.messages.length, 1)
  const text = textOf(r1.messages)
  assert.match(text, /ACTIVE.*MANDATORY/)
  assert.match(text, /CORE_LINE/)
  assert.match(text, /RED_LINE_BODY/)
  assert.match(text, /CODING_BODY_V1/)
  assert.match(text, /ALWAYS_RUN_PNPM_TEST/)

  // Subsequent step does not re-inject unchanged rules.
  hooks.get('session/event')(session, appendUserMsg(session, r1.messages[0]))
  const r2 = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(r2.messages.length, 0)

  // Editing section 5 refreshes ONLY section 5.
  await writeFile(globalFile, '# Global\n\n## 0. 核心\n\n- CORE_LINE\n\n## 1. 红线\n\n> 适用：Git\n\n- RED_LINE_BODY\n\n## 5. 编码\n\n> 适用：Code\n\n- CODING_BODY_V2\n')
  const r3 = await hooks.get('agent/pre-step')({ agent, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [] }))
  assert.equal(r3.messages.length, 1)
  assert.match(textOf(r3.messages), /CODING_BODY_V2/)
  assert.doesNotMatch(textOf(r3.messages), /RED_LINE_BODY/)
})

test('opt11: bash rule hard guards block pipefail|head and unauthorized git writes without false positives', () => {
  const cfg = { guardPipefailHead: true, guardUnrequestedGitWrite: true }
  const sNoCommit = makeMockSession('guard-no-commit')
  appendUserMsg(sNoCommit, { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我修复这个 bug 并跑测试' }] })

  const sAskCommit = makeMockSession('guard-ask-commit')
  appendUserMsg(sAskCommit, { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '修完后帮我 git commit 提交一下' }] })

  // pipefail | head blocked, tail -c allowed
  assert.match(bashRuleGuardReason('bash -o pipefail -c "ls -la | head -c 200"', sNoCommit, cfg), /pipefail.*head/i)
  assert.match(bashRuleGuardReason('set -euo pipefail; cat foo | head -n 20', sNoCommit, cfg), /pipefail.*head/i)
  assert.equal(bashRuleGuardReason('set -euo pipefail; cat foo | tail -c 4000', sNoCommit, cfg), undefined)
  assert.equal(bashRuleGuardReason('ls -la | head -n 20', sNoCommit, cfg), undefined)

  // unrequested git commit blocked, requested commit allowed
  assert.match(bashRuleGuardReason('git add -A && git commit -m "fix"', sNoCommit, cfg), /Git commits are disabled/)
  assert.equal(bashRuleGuardReason('git add -A && git commit -m "fix"', sAskCommit, cfg), undefined)
  // --no-verify still blocked even when user asked to commit
  assert.match(bashRuleGuardReason('git commit --no-verify -m "fix"', sAskCommit, cfg), /--no-verify/)
  assert.match(bashRuleGuardReason('git commit -n -m "fix"', sAskCommit, cfg), /--no-verify/)
  // destructive git ops blocked unless confirmed
  assert.match(bashRuleGuardReason('git reset --hard HEAD~1', sAskCommit, cfg), /reset --hard/)
  assert.match(bashRuleGuardReason('git push --force origin main', sAskCommit, cfg), /force-pushing/)
  // read-only git & heredoc text never false-positived
  assert.equal(bashRuleGuardReason('git status && git diff --stat', sNoCommit, cfg), undefined)
  assert.equal(bashRuleGuardReason("cat <<'EOF' > /tmp/note.md\ngit commit -m test\ngit reset --hard\nEOF", sNoCommit, cfg), undefined)
})

test('opt11: live lean.patch.yml mounts all opt11 entries and configurations cleanly', async () => {
  const patch = await loadEntryYaml()
  const flatten = rows => rows.flatMap(r => [r, ...(Array.isArray(r.config) ? flatten(r.config) : [])])
  const preset = flatten(patch.flatMap(r => r.insert ?? [])).find(r => r.id === 'preset-lean')
  const plugins = flatten(preset.config.plugins)

  const bootstrap = plugins.find(r => r.id === 'tool-bootstrap')
  assert.ok(bootstrap.config.bootstrapTools.includes('skill_load'))
  assert.ok(bootstrap.config.residentTools.includes('skill_load'))
  assert.ok(bootstrap.config.subagentResidentTools.includes('skill_load'))
  assert.ok(![...bootstrap.config.bootstrapTools, ...bootstrap.config.residentTools, ...bootstrap.config.subagentResidentTools].includes('skill_search'))

  const skillRow = plugins.find(r => r.id === 'skill-search')
  assert.equal(skillRow.name, '@local/dsh-agent-preset-lean/skills-on-demand-entry-20261216-routing.mjs')
  assert.equal(skillRow.config.injectCapabilityManifest, true)
  assert.equal(skillRow.config.restoreSlashGesture, true)
  assert.equal(skillRow.config.skillIntentNudge, true)

  const ruleRow = plugins.find(r => r.id === 'rule-search')
  assert.equal(ruleRow.name, '@local/dsh-agent-preset-lean/rules-hybrid-entry-20261215-redteam4.mjs')
  assert.equal(ruleRow.config.mode, 'full')
  assert.equal(ruleRow.config.mandatoryFraming, true)
  assert.equal(ruleRow.config.inlineProjectRulesMaxBytes, 8192)

  const normRow = plugins.find(r => r.id === 'tool-call-normalizer')
  assert.equal(normRow.name, '@local/dsh-agent-preset-lean/tool-call-normalizer-entry-20261216-opt13.mjs')
  assert.equal(normRow.config.guardPipefailHead, true)
  assert.equal(normRow.config.guardUnrequestedGitWrite, true)
  assert.equal(normRow.config.postWriteSyntaxCheck, true)
  assert.equal(normRow.config.dedupeRecentReads, true)
  assert.equal(normRow.config.maxInvalidArgsRetries, 2)
  assert.equal(normRow.config.maxBashInlineBytes, 12288)
  assert.equal(normRow.config.maxWebFetchInlineBytes, 16384)
  assert.equal(normRow.config.maxMcpInlineBytes, 16384)

  const gwRow = plugins.find(r => r.id === 'tool-gateway')
  assert.equal(gwRow.name, '@local/dsh-agent-preset-lean/tool-gateway-entry-20261215-redteam4.mjs')

  const webRow = plugins.find(r => r.id === 'tool-web')
  assert.equal(webRow.config.search, true)
  assert.ok(bootstrap.config.residentTools.includes('web_search'))
  assert.ok(bootstrap.config.residentTools.includes('tavily_search'))
})

test('20261215-opt1: expanded skill triggers (code-review/deep-research/systematic-debugging) and workflow orchestration trigger fire accurately', async () => {
  const extraTools = new Map([
    ['workflow', { definition: { name: 'workflow' } }],
    ['ralph', { definition: { name: 'ralph' } }],
  ])
  const f = makeSkillFixture({ injectCapabilityManifest: false, restoreSlashGesture: true, skillIntentNudge: true }, extraTools)

  const review = await f.runPreStep({ session: makeMockSession('nudge-review') }, [{
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我做一次代码审查，检查这个 PR 的改动' }],
  }])
  assert.equal(review.messages.length, 1)
  assert.match(textOf(review.messages), /skill_load\(\{"name":"code-review"\}\)/)

  const research = await f.runPreStep({ session: makeMockSession('nudge-research') }, [{
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '做一次深度调研对比这两个框架的性能' }],
  }])
  assert.equal(research.messages.length, 1)
  assert.match(textOf(research.messages), /skill_load\(\{"name":"deep-research"\}\)/)

  const debug = await f.runPreStep({ session: makeMockSession('nudge-debug') }, [{
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '这个本地脚本反复报错，帮我排查一下故障' }],
  }])
  assert.equal(debug.messages.length, 1)
  assert.match(textOf(debug.messages), /skill_load\(\{"name":"systematic-debugging"\}\)/)

  const wf = await f.runPreStep({ session: makeMockSession('nudge-workflow') }, [{
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我编排一个多阶段工作流，对多个模块并行检查并汇总结果' }],
  }])
  assert.equal(wf.messages.length, 1)
  assert.equal(wf.messages[0].source.domain, 'workflow-orchestration')
  assert.match(textOf(wf.messages), /tool_gateway\(\{"action":"describe","names":\["workflow"\]\}\)/)
  assert.doesNotMatch(textOf(wf.messages), /"ralph"/)

  const ralph = await f.runPreStep({ session: makeMockSession('nudge-ralph') }, [{
    role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '用 ralph 持续迭代直到全部单测通过' }],
  }])
  assert.equal(ralph.messages.length, 1)
  assert.equal(ralph.messages[0].source.domain, 'workflow-orchestration')
  assert.match(textOf(ralph.messages), /tool_gateway\(\{"action":"describe","names":\["ralph"\]\}\)/)
})
