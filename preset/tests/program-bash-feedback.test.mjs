import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createProgramBashFeedback, plainBashRelay } from '../program-bash-feedback.mjs'

const input = 'const r=await tools.bash({description:"Check fixture", command:"echo ok"}); inspect(r.stdout.text);'

test('single Bash relays exclude computed arguments, output processing and compound programs', () => {
  assert.equal(plainBashRelay(input), true)
  assert.equal(plainBashRelay("const a = await tools.bash({command:'echo ok',description:'fixture'}); inspect(a.stdout.text)"), true)
  for (const source of [undefined, input.replace('"echo ok"', 'saved'), input.replace('"echo ok"', '`echo ${saved}`'),
    input.replace('text)', 'text.slice(0, 12))'), input.replace('r.stdout', 'other.stdout'), `var saved=1; ${input}`,
    input + ' inspect(2)', `// ${input}`, input.replace('echo ok', 'a'.repeat(8200))]) {
    assert.equal(plainBashRelay(source), false)
  }
})

test('native Bash guidance is advisory, once per session, only on the same host', () => {
  const { finish: feedback } = createProgramBashFeedback()
  const exec = { arguments: { code: input }, agent: { session: {} }, definition: { host: 'bound' }, toolStep: { declarations: [] } }
  const base = { kind: 'accept' }, content = [{ type: 'text', text: 'ok' }]
  assert.equal(feedback(exec, base, content), base)
  exec.toolStep.declarations.push({ name: 'bash', host: 'local' })
  assert.equal(feedback(exec, base, content), base)
  exec.toolStep.declarations[0].host = 'bound'
  const result = feedback(exec, base, content)
  assert.equal(result.content[0], content[0])
  assert.match(result.content[1].text, /use native bash directly/)
  assert.equal(feedback(exec, base, content), base)
  assert.equal(feedback({ ...exec, agent: { session: {} } }, base, content).content.length, 2)
})

test('Bash results are isolated by execution token and summarize only bounded foreground status', () => {
  const { start, observe, finish } = createProgramBashFeedback()
  const left = Symbol('same'), right = Symbol('same'), base = { kind: 'accept' }
  start(left)
  start(right)
  observe(right, { kind: 'promoted', exitCode: 1 })
  observe(right, { kind: 'background', jobId: 'private' })
  observe(left, { kind: 'foreground', exitCode: 0 })
  observe(left, { kind: 'foreground', exitCode: 101, stderr: { text: 'private' } })
  observe(left, { kind: 'foreground', exitCode: null, timedOut: true })
  observe(left, { kind: 'foreground', exitCode: 0, aborted: true })
  observe(left, { kind: 'foreground', exitCode: null })
  for (let i = 0; i < 50; i++) observe(left, { kind: 'foreground', exitCode: 1 })
  assert.equal(finish({ token: right }, base, []), base)
  const text = finish({ token: left }, base, []).content[0].text
  assert.match(text, /#2 exit 101.*#3 timeout.*#4 aborted.*#5 exit unknown.*\+50 more/)
  assert.doesNotMatch(text, /private|#6/)
  observe(left, { kind: 'foreground', exitCode: 1 })
  assert.equal(finish({ token: left }, base, []), base)
})
