import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply as focus } from '../focus-drift-guard-entry-20261214-redteam3.mjs'
import { apply as ledger } from '../compaction-file-ledger-entry-20261214-redteam3.mjs'
import { truncateBashOutput } from '../tool-call-normalizer.mjs'
import { withBashOutcome } from '../bash-command-outcome.mjs'

const say = text => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const tc = (id, name, args) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const tm = (id, text, failed = false) => ({ role: 'tool', toolCallId: id, isError: failed, content: [{ type: 'text', text }] })
const readText = (path, text) => `<path>${path}</path>\n<type>file</type>\n<content>\n21: ${text}\n22:   return value\n23: }\n\n(End of file - total 23 lines)\n</content>`
const prefix = () => [say('earlier context '.repeat(1450))]

test('pending user steering takes precedence over a due anchor and restarts its interval on commit', async () => {
  const hooks = new Map(), session = { header: {}, ownEvents: () => [] }
  focus({ on: (key, fn) => hooks.set(key, fn) }, { goalAnchorInterval: 5 })
  const emit = (type, data) => hooks.get('session/event')(session, { type, data })
  const work = () => emit('assistant/message', { content: [tc('a', 'read', {}), tc('b', 'grep', {})] })
  const pre = (messages, admitted = messages) => hooks.get('agent/pre-step')(
    { agent: { session }, step: 6, messages }, async () => ({ kind: 'enter', messages: admitted }),
  )
  emit('user/message', say('Implement the feature'))
  for (let i = 0; i < 5; i++) work()
  const steering = say('Stop edits, review only')
  assert.deepEqual((await pre([steering])).messages, [steering])
  assert.deepEqual((await pre([steering], [])).messages, [])
  assert.match((await pre([])).messages[0].content[0].text, /Implement the feature/)
  emit('user/message', steering)
  for (let i = 0; i < 4; i++) work()
  assert.deepEqual((await pre([])).messages, [])
  work()
  assert.match((await pre([])).messages[0].content[0].text, /Latest user direction: Stop edits, review only/)
})

function fixture(cold = false, config = {}) {
  const events = [], fl = new Map(), ll = new Map(), raw = [{ type: 'text', text: 'summary' }]
  const session = { id: 'evidence-fixture', header: { cwd: '/repo' }, isOwnSeq: () => true, ownEvents: () => events }
  const engine = { summarize: async () => ({ summary: raw, rawOutput: 'original' }) }
  focus({ on: (e, h) => fl.set(e, h) }, { goalAnchorInterval: 5, cooldownSteps: 1 })
  ledger({ on: (e, h) => ll.set(e, h), get: k => k === 'compaction' ? engine : undefined, effect: f => f() }, config)
  const emit = (type, data) => { const e = { seq: events.length + 1, type, data }; events.push(e); if (!cold) for (const h of [fl, ll]) h.get('session/event')(session, e) }
  const call = (id, name, args) => emit('tool/call', { callId: id, name, arguments: JSON.stringify(args) })
  const result = (id, meta = {}, fail = false, text = 'result') => emit('tool/result', { message: tm(id, text, fail), meta })
  const steps = () => { for (let i = 0; i < 5; i++) emit('assistant/message', { message: { content: [tc('r'+i,'read',{}),tc('g'+i,'grep',{})] } }) }
  const notice = async () => (await fl.get('agent/pre-step')({ agent: { session }, step: 8 }, async () => ({ kind: 'enter', messages: [] }))).messages.map(m => m.content[0].text).join('\n')
  const compact = async (messages = prefix()) => { const snapshot = structuredClone(messages); const r = await engine.summarize({ messages }, { session }, new AbortController().signal); assert.deepEqual(messages, snapshot); assert.equal(r.rawOutput, 'original'); return r.summary.slice(1).map(b=>b.text).join('\n') }
  return { emit, call, result, steps, notice, compact }
}
for (const cold of [false, true]) test(`real task and confirmed file effects survive ${cold ? 'cold' : 'live'} replay`, async () => {
  const f = fixture(cold)
  for (const s of ['你好','修复导入测试的回归','继续','先分析原因','继续']) f.emit('user/message', say(s))
  f.emit('user/message', { message: { ...say('FAKE TASK'), source: { kind: 'plugin:fixture' } } })
  for (const [id, path, fail] of [['ok','src/a.ts',false],['bad','src/b.ts',true]]) {
    f.emit('assistant/message', { message: { content: [tc(id,'edit',{file_path:path})] } }); f.call(id,'edit',{file_path:path}); f.result(id,{path},fail)
  }
  f.call('pending','edit',{file_path:'src/pending.ts'})
  f.call('patch','apply_patch',{input:'*** Begin Patch\n*** Add File: src/made.ts\n+x\n*** Update File: src/skipped.ts\n@@\n-a\n+b\n*** End Patch'})
  f.result('patch',{ stopped:true, leanPatch:{ paths:['src/made.ts'] }, diffs:[] })
  f.steps(); for (const text of [await f.notice(), await f.compact()]) {
    assert.match(text,/修复导入测试的回归/);assert.match(text,/src\/a\.ts/);assert.match(text,/src\/made\.ts/)
    assert.doesNotMatch(text,/你好|FAKE TASK|src\/(?:b|skipped|pending)\.ts/)
  }
})
test('active host goal, not an old greeting, and later human limits remain visible', async () => {
  const f=fixture(); f.emit('user/message',say('你好'));f.emit('goal/change',{kind:'goal/change',version:1,operation:'create',goal:{id:'g',revision:1,phase:'active',objective:'Fix parser regression'}})
  f.emit('user/message',say('只审查，不要写文件'));f.steps();for(const s of [await f.notice(),await f.compact()]){assert.match(s,/Fix parser regression/);assert.match(s,/只审查，不要写文件/)}
  f.emit('goal/change',{kind:'goal/change',version:1,operation:'clear',cleared:{id:'g',revision:2}});assert.doesNotMatch(await f.compact(),/Fix parser regression/)
})
test('compaction restores bounded evidence from only the selected region, never retained, stale or external text', async t => {
  const f=fixture(); const ms=prefix(); const add=(id,p,line)=>{ const args={file_path:p,offset:21,limit:3}, text=readText(p,line); f.call(id,'read',args); f.result(id,{path:p},false,text);ms.push({role:'assistant',content:[tc(id,'read',args)]},tm(id,text)) }
  add('r','/repo/src/load.ts','function RESTORE_THIS(value) {'); add('s','/repo/src/changed.ts','function OBSOLETE() {'); add('x','/else/private.ts','function OUTSIDE() {')
  f.call('w','edit',{file_path:'/repo/src/changed.ts'});f.result('w',{path:'/repo/src/changed.ts'});f.emit('user/message',say('修复 load.ts'))
  const out=await f.compact(ms); assert.match(out,/RESTORE_THIS/);assert.doesNotMatch(out,/OBSOLETE|OUTSIDE/);assert.ok(out.length<=4800)
  assert.doesNotMatch(await f.compact(prefix()),/RESTORE_THIS/);assert.doesNotMatch(await f.compact([say('tiny')]),/RESTORE_THIS/)
  f.call('tail','read',{file_path:'/repo/src/load.ts'});f.result('tail',{path:'/repo/src/load.ts'},false,readText('/repo/src/load.ts','function newerTailCopy() {'))
  assert.doesNotMatch(await f.compact(ms),/RESTORE_THIS|newerTailCopy/)
  t.diagnostic(`checkpoint=${out.length} chars; surviving source fragment=1; no extra FS or model call`)
})
test('a passed check predating another confirmed edit is not reported as current', async () => {
  const f=fixture();f.emit('user/message',say('修复并验证'));f.call('c','bash',{command:'npm test'});f.result('c',{leanBash:{kind:'foreground',exitCode:0}})
  f.call('w','edit',{file_path:'src/check.ts'});f.result('w',{path:'src/check.ts'});assert.match(await f.compact(),/predates|before later edits/i); assert.match(await f.notice(),/predates|before later edits/i)
  f.call('c2','bash',{command:'npm test'});f.result('c2',{leanBash:{kind:'foreground',exitCode:0}});assert.doesNotMatch(await f.notice(),/predates|before later edits/i)
})

test('checkpoints identify earlier workspaces and distinguish caller cancellation from success', async () => {
  const f = fixture()
  const change = id => f.emit('workspace-root/change', { host: { id, cwd: '/srv/app' } })
  const resultMeta = withBashOutcome({ render() {} }).presentationMeta
  change('host-a')
  f.call('a', 'bash', { command: 'npm test' })
  change('host-b')
  f.result('a', resultMeta({}, { kind: 'foreground', exitCode: 0 }))
  f.call('b', 'bash', { command: 'npm run lint' })
  f.result('b', resultMeta({}, { kind: 'foreground', exitCode: 0, aborted: true }))
  const text = await f.compact()
  assert.match(text, /\[host:host-a\].*\[ok\] npm test/)
  assert.match(text, /\[aborted\] npm run lint/)
  assert.doesNotMatch(text, /\[ok\] npm run lint/)
})

test('only successful checks fold pass rows; warnings, skipped tests and the captured log remain available', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'lean-pass-rows-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const lines = Array.from({length:800}, (_,i) => `✔ parser module ${i} handles its input (1.2ms)`)
  lines.splice(410,0,'warning: deprecated input','ok 801 - skipped feature # SKIP'); lines.push('ℹ tests 801','ℹ pass 800','ℹ skipped 1')
  const log = lines.join('\n'), cmd = 'node --test', ok = { kind:'foreground', exitCode:0, timedOut:false }
  const run = (command, outcome, options={}) => truncateBashOutput(log,12288,{tempDir:dir,command,outcome,...options})
  const normal = run(cmd,undefined), compact = run(cmd,ok)
  assert.match(compact.text,/800 passing test rows folded/);assert.match(compact.text,/warning: deprecated input/);assert.match(compact.text,/# SKIP/)
  assert.equal(await readFile(compact.savedPath,'utf8'),log);assert.ok(Buffer.byteLength(compact.text)<Buffer.byteLength(normal.text)/2)
  for(const other of [run(cmd,{...ok,exitCode:7}),run(cmd,{...ok,timedOut:true}),run(cmd,{...ok,aborted:true}),run(cmd,{kind:'background'}),run('npm test || true',ok),run(cmd,ok,{saveToFile:false})]) assert.doesNotMatch(other.text,/passing test rows folded/)
  t.diagnostic(`same successful log: raw=${Buffer.byteLength(log)}B, regular cap=${Buffer.byteLength(normal.text)}B, folded=${Buffer.byteLength(compact.text)}B`)
})

test('no room means no cold history scan; unsuccessful, sensitive and overlapping reads never supply code', async () => {
  const engine={summarize:async()=>({summary:[{type:'text',text:'summary'}]})};let scans=0
  ledger({on(){},get:k=>k==='compaction'?engine:undefined,effect:fn=>fn()})
  await engine.summarize({messages:[say('tiny')]},{session:{ownEvents(){scans++;return []}}});assert.equal(scans,0)
  const f=fixture(), ms=prefix(), args={file_path:'/repo/src/x.ts'}
  f.call('r','read',args);f.call('w','write',args);f.result('w',{path:args.file_path})
  const src=readText(args.file_path,'function concurrentOld() {');f.result('r',{path:args.file_path},false,src);ms.push(tm('r',src))
  for(const [id,body,fail] of [['s',`const password = 'DO_NOT_RESTORE'`,false],['f','function FAILED_READ() {',true]]) {
    const p=`/repo/src/${id}.ts`, text=readText(p,body);f.call(id,'read',{file_path:p});f.result(id,{path:p},fail,text);ms.push(tm(id,text,fail))
  }
  assert.doesNotMatch(await f.compact(ms),/concurrentOld|DO_NOT_RESTORE|FAILED_READ|<working-set>/)
})
