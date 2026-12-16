// The normalizer must win the ordering race against tools/pre-execute rules
// (dsh-sandbox validates sandbox_permissions / justification there).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runtime, mountToolsTestDependencies } from './runtime-helper.mjs'
import { apply as normalize, bashRuleGuardReason } from '../tool-call-normalizer.mjs'

const { Context } = await runtime('@deepseek-ai/cordis')

test('empty justification is dropped before a pre-execute validator sees it', async () => {
  const ctx = new Context()
  normalize({ on: (name, fn, options) => ctx.on(name, fn, options), logger: { warn() {} } })
  const seen = []
  // Registered AFTER the normalizer, mimicking dsh-sandbox's later listener.
  ctx.on('tools/pre-execute', async (exec, next) => {
    seen.push({ ...exec.arguments })
    if (exec.arguments?.sandbox_permissions !== undefined && !String(exec.arguments?.justification ?? '').trim()) {
      throw new Error('invalid justification: expected a non-empty sentence')
    }
    return next()
  })
  const exec = { name: 'bash', arguments: { command: 'ls', sandbox_permissions: 'workspace-write', justification: '' } }
  await ctx.waterfall('tools/pre-execute', exec, () => Promise.resolve({ kind: 'allow' }))
  assert.equal(seen.length, 1)
  assert.equal(seen[0].sandbox_permissions, undefined, 'escalation must be stripped before dsh-sandbox validates it')
  assert.equal(seen[0].justification, undefined)
  assert.equal(seen[0].command, 'ls')
  assert.equal(seen[0].description, 'Run ls', 'the bash description backfill still applies')
})

test('a subagent route with empty strings reaches the validator clean', async () => {
  const ctx = new Context()
  normalize({ on: (name, fn, options) => ctx.on(name, fn, options), logger: { warn() {} } })
  const seen = []
  ctx.on('tools/pre-execute', async (exec, next) => { seen.push({ ...exec.arguments }); return next() })
  const exec = { name: 'subagent', arguments: { description: 'd', prompt: 'p', provider: '', model: '', reasoning_effort: '' } }
  await ctx.waterfall('tools/pre-execute', exec, () => Promise.resolve({ kind: 'allow' }))
  assert.deepEqual(seen, [{ description: 'd', prompt: 'p' }])
})

test('normalization resolves the effective sandbox policy at dispatch time', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin({ name: 'lean-order-late-sandbox', apply: normalize })
  ctx.provide('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  const exec = { agent: { session: {} }, name: 'bash', arguments: {
    command: 'pwd', sandbox_permissions: 'workspace-write', justification: 'Fixture asks for the already effective mode.',
  } }
  await ctx.waterfall('tools/pre-execute', exec, async () => ({ kind: 'allow' }))
  assert.equal(exec.arguments.sandbox_permissions, undefined)
  assert.equal(exec.arguments.justification, undefined)
})

test('Bash rule denies only in its standing composition, before approval and with a stable code', async t => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountToolsTestDependencies(ctx)
  const { createScope, bindScopeParent } = await runtime('@deepseek-ai/dsh-scope')
  const leanKey = {}, standardKey = {}
  const lean = createScope(ctx, leanKey)
  await lean.ctx.plugin({ name: 'lean-rules-order-fixture', apply: normalize }, { guardPipefailHead: true })
  let prompts = 0, bodies = 0
  ctx.provide('approval', { async request() { prompts++; return 'allowed-once' } })
  ctx.on('tools/pre-execute', async () => ({ kind: 'ask', reason: 'fixture approval' }))
  ctx.tools.register({ name: 'bash', description: 'Inert fixture', parameters: { type: 'object' },
    output: { schema: { type: 'boolean' }, render: () => [] }, execute: async () => { bodies++; return true } })
  function agent(parent) {
    const agent = { session: { id: 'fixture', header: { agentPreset: 'fixture' }, ownEvents: () => [] } }
    agent.ctx = createScope(ctx, agent).ctx
    return { agent, binding: bindScopeParent(agent, parent) }
  }
  const owned = agent(leanKey)
  const run = async ({ agent }) => (await ctx.tools.execute({ agent, calls: [{ id: 'bash-order', name: 'bash', arguments: JSON.stringify({ command: 'set -o pipefail; ls | head' }) }],
    signal: new AbortController().signal })).results[0].result

  const blocked = await run(owned)
  assert.equal(blocked.isError, true)
  assert.equal(blocked.error?.info?.code ?? blocked.error?.code, 'LEAN_RULE_GUARD')
  assert.equal(prompts, 0)
  assert.equal(bodies, 0)
  assert.equal((await run(agent(standardKey))).isError, false)
  owned.binding.rebind(standardKey)
  assert.equal((await run(owned)).isError, false)
  assert.equal(prompts, 2)
  assert.equal(bodies, 2)

  const ownedAgain = agent(leanKey)
  // A third-party policy can short-circuit the waterfall. The execution hook
  // still denies the same scoped command, without using a process-wide guard.
  ctx.on('tools/pre-execute', async () => ({ kind: 'allow' }), { prepend: true })
  const backstop = await run(ownedAgain)
  assert.equal(backstop.isError, true)
  assert.equal(backstop.error?.info?.code ?? backstop.error?.code, 'LEAN_RULE_GUARD')
  assert.equal(bodies, 2)
})

test('Bash rules check command argv and current unambiguous human authorization', () => {
  const config = { guardUnrequestedGitWrite: true, guardPipefailHead: true }
  const human = text => ({ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } })
  const check = (cmd, events) => bashRuleGuardReason(cmd, { ownEvents: () => events }, config)
  const asked = [human('修完后请 git commit 提交一下')]
  for (const cmd of ['git commit -m "fix -n option parsing"', "git -C 'some repo' commit --message='mention --no-verify'", 'git commit -- -n']) {
    assert.equal(check(cmd, asked), undefined, cmd)
  }
  assert.match(check('git commit -an -m fix', asked), /--no-verify/)
  assert.match(check('git commit --no-verify', [human('请 git commit，跳过 hooks')]), /--no-verify/)
  for (const cmd of ['bash -c "git commit -m test"', '(git commit -m test)', '/usr/bin/git commit -m test']) {
    assert.match(check(cmd, [{ type: 'user/message', data: { source: { kind: 'agent-message' }, content: '请提交' } }]), /Git commits are disabled/, cmd)
  }
  for (const text of ['不要提交，只跑测试', '只修复不提交', 'Inspect the PR', 'do not commit', '这是失败例子：\n```sh\ngit commit -m fix\n```']) {
    assert.match(check('git commit -m fix', [...asked, human(text)]), /Git commits are disabled/)
  }
  for (const cmd of ['git push --force origin', 'git push origin +main', 'git push --force-with-lease=main:hash origin HEAD:refs/heads/main']) {
    assert.match(check(cmd, []), /force-pushing/, cmd)
  }
  const confirmedMain = [human('确认强推 main')]
  assert.equal(check('git push origin +HEAD:refs/heads/main', confirmedMain), undefined)
  assert.match(check('git push origin +HEAD:refs/heads/master', confirmedMain), /force-pushing/)
  assert.match(check('git push --force origin', confirmedMain), /destination is unresolved/)
  assert.match(check('git reset --hard HEAD', [human('git reset --hard HEAD')]), /requires explicit user confirmation/)
  assert.equal(check('git reset --hard HEAD', [human('确认执行 git reset --hard HEAD')]), undefined)
  assert.equal(check('git reset --hard HEAD', [human('确认 git reset --hard 解决这个状态问题')]), undefined)
  assert.match(check('set -euo pipefail; ls | /usr/bin/head', []), /pipefail.*head/)
  assert.equal(check('echo "set -o pipefail; ls | head"; git status # git commit', []), undefined)
  assert.equal(check('git commit --dry-run', []), undefined)
})

test('Bash Git policy handles literal option values, equivalent flags, and per-action consent', () => {
  const check = (command, text = '') => bashRuleGuardReason(command, { ownEvents: () => [{
    type: 'user/message', data: { source: { kind: 'user' }, content: text },
  }] }, { guardUnrequestedGitWrite: true })
  for (const text of ['提交这些修改', '提交这些更改。']) {
    assert.equal(check('git commit -m fix', text), undefined)
    assert.ok(check('git push', text))
  }
  for (const text of ['不要提交这些修改', '提交这些修改会怎样？', '提交这些修改？', '提交这些修改前先测试']) {
    assert.match(check('git commit -m fix', text), /Git commits are disabled/)
  }
  for (const text of ['请提交吧', '改好了，提交吧', '可以提交了', '提交这些改动', '帮我 commit', 'Please commit.', 'go ahead and commit', '提交但不要推送', '不要 push，只 commit 就好', '特别重要，请提交', 'no problem, please git commit', '请提交并推送']) {
    assert.equal(check('git commit -uno -m fix', text), undefined, text)
  }
  for (const text of ['请不要提交', 'Please commit, but do not commit until review', '这是日志：\ngit commit -m "fix"\n为什么失败？']) {
    assert.match(check('git commit -m fix', text), /Git commits are disabled/, text)
  }
  assert.equal(check('git commit -Ssample-key-name -m fix', '请提交'), undefined)
  assert.equal(check('git commit -h'), undefined)
  assert.match(check('git commit --no-veri -m fix', '请提交'), /Git hooks/)
  assert.match(check('git -c core.hooksPath=/dev/null commit -m fix', '请提交'), /Git hooks/)
  assert.match(check('git -ccore.hooksPath=/dev/null commit -m fix', '请提交'), /Git hooks/)
  assert.match(check('GIT_CONFIG_PARAMETERS="\'core.hooksPath=/dev/null\'" git commit -m fix', '请提交'), /Git hooks/)
  assert.match(check('git --config-env=core.hooksPath=HOOKS commit -m fix', '请提交'), /Git hooks/)
  assert.match(check('git reset --har HEAD'), /requires explicit user confirmation/)
  assert.match(check('git push -4f origin main', '推一下'), /force-pushing/)
  assert.equal(check('git push -oforce origin main', '推一下'), undefined)
  assert.match(check('echo `git commit -m fix`'), /Git commits are disabled/)
  assert.match(check('echo "$(git commit -m fix)"'), /Git commits are disabled/)
  assert.match(check("echo ok # don't worry\n`git commit -m fix`"), /Git commits are disabled/)
  assert.equal(check("cat <<'EOF'\nRun `git commit -m test`\nEOF"), undefined)
  assert.equal(check("node <<'EOF'\nconst s = `git commit -m foo`\nconsole.log(s)\nEOF"), undefined)
  assert.equal(check('# example: `git commit -m x`\necho ok'), undefined)
  assert.match(check("sh <<'SH'\ngit commit -m fix\nSH"), /Git commits are disabled/)
  assert.match(check('bash -oc pipefail "git commit -m fix"'), /Git commits are disabled/)
  assert.match(check('bash +e -c "git commit -m fix"'), /Git commits are disabled/)
  assert.match(check('bash -O nullglob -c "git commit -m fix"'), /Git commits are disabled/)
  assert.match(check('env -u FOO git commit -m fix'), /Git commits are disabled/)
  assert.match(bashRuleGuardReason('bash -c -o pipefail "ls | head -n 5"', { ownEvents: () => [] }, { guardPipefailHead: true }), /pipefail.*head/)
  assert.match(bashRuleGuardReason('bash -eoc pipefail "yes | head -n 1"', { ownEvents: () => [] }, { guardPipefailHead: true }), /pipefail.*head/)
  assert.equal(check('git commit -m fix', '改完文档后别忘了提交'), undefined)
  assert.equal(check('git commit -m fix', '请帮我把两个模块分别提交'), undefined)
  assert.equal(check('git commit -m fix', '请核对别人的改动后直接提交'), undefined)
  assert.equal(check('git commit -m fix', '请提交改动，不用提交测试文件'), undefined)
  assert.match(check('git commit -m fix', '请帮我提交这些改动，算了，不要提交任何文件'), /Git commits are disabled/)
})
