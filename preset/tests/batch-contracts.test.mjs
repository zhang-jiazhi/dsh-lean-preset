import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
// Two layouts: the live install keeps local plugins under ~/.dsh/local-plugins,
// the published mirror vendors them under plugins/. Resolve whichever exists.
const resolvePluginUrl = (...segments) => ['../../../local-plugins/', '../../plugins/']
  .map(prefix => new URL(prefix + segments.join('/'), import.meta.url))
  .find(url => existsSync(fileURLToPath(url)))
const batchUrl = resolvePluginUrl('dsh-lean-batch', 'lib/index.js')
assert.ok(batchUrl, 'dsh-lean-batch must be reachable from either layout')
const { apply: batch } = await import(batchUrl.href)
import { apply as ledger } from '../compaction-file-ledger.mjs'
import { foldEvidence, freshEvidence } from '../session-evidence.mjs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountToolsTestDependencies, runtime } from './runtime-helper.mjs'
import { apply as gateway } from '../tool-gateway.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'

const { Session, SESSION_FORMAT_VERSION } = await runtime('@deepseek-ai/dsh-session')
const { Context } = await runtime('@deepseek-ai/cordis')
const names = ['read', 'edit', 'bash', 'apply_patch', 'todo_write']
const page = (offset, numbers, totalLines = 4) => ({ path: '/fixture/src/a.ts', offset, totalLines, lines: numbers.map(number => ({ number, text: `line ${number}` })) })
const result = (value, meta) => ({ results: [{ result: { isError: false, value, meta } }] })
const refusal = () => ({ results: [{ result: { isError: true, error: { message: 'page unavailable' } } }] })

function fixture(execute) {
  const id = 'nested-contract', session = Session.create(id, [], { id, version: SESSION_FORMAT_VERSION, isSeeded: false, createdAt: 1, cwd: '/fixture' })
  const schemas = names.map(name => ({ name })); session.append('request/header', { header: { config: { provider: 'test', model: 'test' }, tools: schemas }, reason: 'initial' })
  const calls = []; let registered, runProgram, seq = 0
  batch({ tools: { schemas: () => schemas, register: t => { registered = t }, execute: async ({ calls: [call], signal }) => {
    const args = JSON.parse(call.arguments); calls.push({ name: call.name, args }); return execute(call.name, args, signal)
  } }, ptcRuntime: { resolve: o => o, run: async o => ({ value: await runProgram(o.bindings[0].functions, o.bindings[1].functions) }) } })
  return { calls, session, async run(fn, signal) { runProgram = fn; const text = await registered.execute({ code: '1' }, { agent: { session }, rootCallId: 'root', callId: `outer-${++seq}`, signal }); return JSON.parse(text.slice('Return value:\n'.length)) } }
}

test('an implicit read cannot succeed after a failed page; partial data is resumable and explicit ranges stay native', async () => {
  let allow = false
  const f = fixture((_n,a) => !a.offset ? result(page(1,[1,2])) : allow ? result(page(3,[3,4])) : refusal())
  const args = { file_path:'src/a.ts' }, r = await f.run((_t,s) => s.read(args))
  assert.equal(r.ok,false); assert.match(r.error,/page unavailable/); assert.equal(r.partial.complete,false)
  assert.equal(r.partial.nextOffset,3); assert.deepEqual(r.partial.lines.map(l=>l.number),[1,2]); assert.equal(r.partial.stopReason,'page_error')
  await assert.rejects(f.run(t=>t.read(args)), /line 3.*page unavailable/)
  allow = true
  assert.deepEqual(await f.run(t=>t.read({...args,offset:r.partial.nextOffset,limit:2})),page(3,[3,4]))
  const before = f.calls.length; assert.deepEqual(await f.run(t=>t.read({...args,limit:2})),page(1,[1,2])); assert.equal(f.calls.length,before+1)
  assert.deepEqual((await f.run(t=>t.read(args))).lines.map(l=>l.number),[1,2,3,4])
})

test('automatic read reports empty, overlapping, changed and capped pages without appending invalid lines', async () => {
  for (const bad of [page(3,[]),page(3,[2,3]),page(3,[4]),page(3,[3,4],5),{...page(3,[3,4]),path:'/other.ts'}]) {
    const f=fixture((_n,a)=>result(a.offset?bad:page(1,[1,2]))); const r=await f.run((_t,s)=>s.read({file_path:'src/a.ts'}))
    assert.equal(r.ok,false);assert.deepEqual(r.partial.lines.map(l=>l.number),[1,2]); assert.equal(f.calls.length,2)
  }
  const f=fixture((_n,a)=>result(page(a.offset??1,[a.offset??1],300)));const capped=await f.run(t=>t.read({file_path:'src/a.ts'}))
  assert.equal(capped.complete,false);assert.equal(capped.truncated,true);assert.equal(capped.stopReason,'page_limit');assert.equal(capped.nextOffset,170);assert.equal(capped.lines.length,169)
  const big=fixture(()=>result({...page(1,[1],2),lines:[{number:1,text:'x'.repeat(8*1024*1024)}]}))
  const bytes=await big.run(t=>t.read({file_path:'src/a.ts'}));assert.equal(bytes.stopReason,'byte_limit');assert.equal(bytes.nextOffset,1);assert.equal(bytes.lines.length,0)
})

test('missing sub-results close the audit pair as unknown; dispatch cancellation stops further pages', async () => {
  const f=fixture(()=>({results:[]}));assert.equal((await f.run((_t,s)=>s.bash({command:'npm test'}))).ok,false)
  assert.equal(f.session.ownEvents().at(-1).type,'tool/ptc-dispatch'); assert.equal(f.session.ownEvents().at(-1).data.meta.leanDispatchOutcome,'unknown')
  const c=new AbortController(), g=fixture(()=>{c.abort();return result(page(1,[1,2]))});const r=await g.run((_t,s)=>s.read({file_path:'src/a.ts'}),c.signal)
  assert.equal(r.ok,false);assert.equal(r.partial.stopReason,'aborted');assert.equal(g.calls.length,1)
})

test('nested receipts replay into the file/command ledger once, with typed outcomes and no extra output copies', async () => {
  const f=fixture((name,a)=>{
    if(name==='read')return result(page(1,[1,2]),{path:'/fixture/src/a.ts',lines:['DO_NOT_COPY']})
    if(name==='bash')return result({kind:'foreground',exitCode:a.command==='npm test'?0:7,timedOut:false,stdout:{text:'DO_NOT_COPY'}})
    if(name==='apply_patch')return result({phase:'commit',operations:[{status:'completed',changes:[{path:'created.ts',after:'DO_NOT_COPY'}]},{status:'skipped',path:'skipped.ts'}]},{stopped:true,diffs:[]})
    return refusal()
  });await f.run(async(t,s)=>{await t.read({file_path:'src/a.ts',limit:2});await t.bash({command:'npm test'});await t.apply_patch({input:'*** Begin Patch\n*** Add File: created.ts\n+x\n*** Add File: skipped.ts\n+x\n*** End Patch'});await s.edit({file_path:'failed.ts'});await t.bash({command:'npm run other'});return 1})
  const evs=f.session.ownEvents().filter(e=>e.type.startsWith('tool/ptc-dispatch'))
  for(const e of evs) assert.doesNotMatch(JSON.stringify(e.data.meta??{}),/DO_NOT_COPY/)
  const s=freshEvidence(), reads=[], changes=[]
  for(const e of [...evs,...evs]) {const v=foldEvidence(s,e,'/fixture');if(v){reads.push(...v.read);changes.push(...v.changes)}}
  assert.deepEqual(reads,['/fixture/src/a.ts']);assert.deepEqual(changes,['/fixture/created.ts']);assert.equal(s.revision,1)
  const engine={summarize:async()=>({summary:[{type:'text',text:'base'}]})};ledger({get:k=>k==='compaction'?engine:undefined,on(){},effect:fn=>fn()})
  const restored=Session.fromRestore(f.session.id,structuredClone(f.session.snapshotEvents()),structuredClone(f.session.header),f.session.inheritedEventCount,'detached')
  const out=await engine.summarize({messages:[{role:'user',content:[{type:'text',text:'history '.repeat(2400)}]}]},{session:restored}); const text=out.summary.map(b=>b.text).join('\n')
  assert.match(text,/src\/a\.ts/);assert.match(text,/created\.ts/);assert.doesNotMatch(text,/failed\.ts|skipped\.ts|DO_NOT_COPY/);assert.match(text,/\[exit 7\] npm run other/);assert.match(text,/\[ok\] npm test \(predates/)
})

test('real scoped REPL returns resumable failure, skips dependent work, and records only its public receipt fields', async t => {
  const ctx = new Context(); t.after(() => ctx.fiber.dispose()); await mountToolsTestDependencies(ctx)
  for (const n of ['dsh-fs-local','dsh-subprocess-local','dsh-sandbox-local']) await ctx.plugin((await runtime(`@deepseek-ai/${n}`)).default, {})
  ctx.provide('sandboxPolicy', { get: () => ({mode:'read-only'}), resolve: () => ({mode:'read-only'}) })
  const installed = join(homedir(),'.dsh','bin','node-current','node')
  await ctx.plugin((await runtime('@deepseek-ai/dsh-ptc-runtime-node')).default, { replScoped:true, nodePath: process.env.DSH_TEST_NODE_PATH ?? (existsSync(installed) ? installed : process.execPath) })
  const offsets = []
  ctx.tools.register({name:'read',description:'mock two-page resource',parameters:{type:'object',properties:{file_path:{type:'string'},offset:{type:'integer'},limit:{type:'integer'}}},output:{schema:{type:'object'},render:()=>[{type:'text',text:'audit data'}],presentationMeta:()=>({path:'/fixture/src/a.ts',lines:['EXTRA_CONTENT']})},execute:async a=>{
    offsets.push(a.offset??1); if(a.offset===3 && a.limit===undefined) throw new Error('page unavailable');return a.offset===3 ? page(3,[3,4]) : page(1,[1,2])
  }})
  await ctx.plugin({name:'contract-batch',inject:['ptcRuntime','tools'],apply:batch})
  const id='repl-partial',session=Session.create(id,[],{id,version:SESSION_FORMAT_VERSION,isSeeded:false,createdAt:1,cwd:tmpdir()})
  session.append('request/header',{header:{config:{provider:'fixture',model:'fixture'},tools:['batch','read'].map(name=>({name}))},reason:'initial'})
  const run=async code=>(await ctx.tools.execute({agent:{session},signal:new AbortController().signal,calls:[{id:`program-${offsets.length}`,name:'batch',arguments:JSON.stringify({description:'read fixture',code})}]})).results[0].result
  const args='{file_path:"src/a.ts"}', safe=await run(`const r=await safeTools.read(${args});const follow=await tools.read({...${args},offset:r.partial.nextOffset,limit:2});inspect(JSON.stringify({ok:r.ok,prefix:r.partial.lines.length,reason:r.partial.stopReason,rest:follow.lines.length}));`)
  assert.equal(safe.isError,false,safe.error?.message);assert.deepEqual(JSON.parse(safe.value),{ok:false,prefix:2,reason:'page_error',rest:2})
  const strict=await run(`await tools.read(${args}); await tools.read({...${args},offset:4,limit:1});`);assert.equal(strict.isError,true);assert.match(strict.error.message,/line 3/);assert.deepEqual(offsets,[1,3,3,1,3])
  const receipts=session.ownEvents().filter(e=>e.type==='tool/ptc-dispatch');assert.equal(receipts.length,5);assert.deepEqual(receipts[0].data.meta,{path:'/fixture/src/a.ts'})
})

test('native all-failed gateway batches are errors and preserve ordered per-item metadata', async t => {
  const ctx=new Context();t.after(()=>ctx.fiber.dispose());await mountToolsTestDependencies(ctx)
  ctx.tools.register({name:'fixture_refused',description:'always fails',parameters:{type:'object',properties:{}},output:{schema:{type:'object'},render:()=>[]},execute:async()=>{throw new Error('fixture refused')}})
  markGatewayEligible(ctx.tools.getAll().find(d=>d.name==='fixture_refused'))
  await ctx.plugin({name:'contract-gateway',inject:['tools'],apply:gateway})
  for(const parallel of [false,true]) {
    const b=await ctx.tools.execute({signal:new AbortController().signal,calls:[{id:`all-${parallel}`,name:'tool_gateway',arguments:JSON.stringify({action:'call',parallel,calls:[{name:'fixture_refused'},{name:'fixture_refused'}]})}]})
    const r=b.results[0].result;assert.equal(r.isError,true);assert.match(r.error.message,/all 2 call\(s\) failed/);assert.deepEqual(r.meta.gatewayCalls.map(s=>[s.index,s.status]),[[0,'error'],[1,'error']])
  }
})
