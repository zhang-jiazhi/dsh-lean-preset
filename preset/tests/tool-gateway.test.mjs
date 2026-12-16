import assert from 'node:assert/strict'
import { test } from 'node:test'
import { apply as gateway } from '../tool-gateway.mjs'
import { markGatewayEligible } from '../gateway-policy.mjs?release=20261106-fixes'

const registryView = (definitions, conditions = new Map()) => {
  let registrations = new Map()
  return () => {
    registrations = new Map([...definitions].map(([name, definition]) => {
      const previous = registrations.get(name)
      const when = conditions.get(name)
      const registration = previous?.definition === definition && previous.when === when
        ? previous
        : { definition, when }
      return [name, registration]
    }))
    return { visible: definitions, registrations }
  }
}

const fixture = () => {
  let tool
  const executed = []
  const definitions = new Map([
    ['hidden_read', {
      name: 'hidden_read',
      description: 'Read a hidden resource.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({ ok: true }),
    }],
    ['hidden_image', {
      name: 'hidden_image',
      description: 'Return a hidden image.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({ ok: true }),
    }],
    ['hidden_context', {
      name: 'hidden_context',
      description: 'Return injected context and conclude the turn.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({ ok: true }),
    }],
    ['skill_search', {
      name: 'skill_search',
      description: 'Search lean skills on demand.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({ ok: true }),
    }],
    ['skill_load', {
      name: 'skill_load',
      description: 'Load a lean skill on demand.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({ ok: true }),
    }],
  ])
  for (const definition of definitions.values()) markGatewayEligible(definition)
  const tools = {
    register(value) { tool = value },
    view: registryView(definitions),
    async execute(input) {
      executed.push(input)
      const name = input.calls[0]?.name
      return {
        results: input.calls.map(call => ({
          callId: call.id,
          result: {
            isError: false,
            content: call.name === 'hidden_image'
              ? [{ type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', width: 1, height: 1 } }]
              : [{ type: 'text', text: 'hidden result' }],
            value: { ok: true },
          },
        })),
        ...(name === 'hidden_context'
          ? { additionalContexts: [{ role: 'user', content: [{ type: 'text', text: 'injected' }] }], concluded: true }
          : {}),
      }
    },
  }
  gateway({ tools })
  return { tool, tools, definitions, executed }
}

test('gateway exposes a fixed schema and lists hidden tools', async () => {
  const f = fixture()
  assert.equal(f.tool.name, 'tool_gateway')
  assert.deepEqual(f.tool.parameters.properties.action.enum, ['search', 'describe', 'call', 'list'])
  // Discovery is for unfamiliar capabilities, not a permission gate for names
  // and input shapes already confirmed in this session. Match semantics, not copy.
  const discovery = f.tool.description.split('\n').find(line => /unfamiliar/i.test(line))
  assert.ok(discovery, 'unfamiliar tools must have search-first guidance')
  assert.match(discovery, /(?:discover|search)[^.]*first/i)
  assert.match(discovery, /action="search"/)
  assert.match(f.tool.description, /exact names[^.\n]*input shapes/i)
  assert.match(f.tool.description, /confirmed in this session[^.\n]*call(?:ed)? directly/i)
  assert.doesNotMatch(f.tool.description, /ALWAYS SEARCH FIRST|before doing anything else/i)
  assert.match(f.tool.description, /arguments[^.\n]*unknown[^.\n]*action="describe"/i)
  assert.match(f.tool.description, /call[^.\n]*approval[^.\n]*policy/i)
  // The negative list must run ahead of the family index, or the model keeps
  // searching families the gateway can never serve.
  assert.match(f.tool.description, /NOT gateway tools/)
  assert.match(f.tool.description, /list_agents\/send_message\/interrupt_agent/)
  // Routing matches the live catalog: workflow/goal/job families live behind
  // the gateway; subagent is resident at top level and gateway-reachable in a
  // child. The old text claimed the opposite and sent the model to a dead end.
  assert.doesNotMatch(f.tool.description, /subagent\/workflow; goal\/job/)
  assert.match(f.tool.description, /live capability manifest for tool families/)
  assert.match(f.tool.description, /bash\/read\/write\/edit\/apply_patch\/read_image/)
  assert.match(f.tool.description, /`subagent` is resident at top level, `subagent_fork` is gateway-only there, and both are gateway-reachable from a delegation child/)
  assert.ok(f.tool.description.indexOf('NOT gateway tools') < f.tool.description.indexOf('live capability manifest for tool families'))
  assert.doesNotMatch(f.tool.description, /Example families/)
  assert.doesNotMatch(f.tool.description, /session_send_message|propose_action|choro_\*/)
  assert.match((await f.tool.execute({ action: 'list' }, { agent: {} })).text, /hidden_read/)
  assert.match((await f.tool.execute({ action: 'search', query: 'hidden' }, { agent: {} })).text, /hidden_read/)
  assert.match((await f.tool.execute({ action: 'search', query: 'hidden read' }, { agent: {} })).text, /hidden_read/)
})

test('a search for directly visible tools names them instead of dead-ending', async () => {
  const f = fixture()
  const resident = name => ({
    name,
    description: `Resident ${name}.`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({}),
  })
  const definitions = new Map([...f.definitions,
    ['bash', resident('bash')],
    ['list_agents', resident('list_agents')],
    ['team_task_list', resident('team_task_list')],
  ])
  f.tools.view = registryView(definitions)
  const agent = { session: { requestHeader: () => ({ tools: ['bash', 'list_agents', 'team_task_list'].map(name => ({ name })) }) } }
  const hit = await f.tool.execute({ action: 'search', query: 'list_agents team members' }, { agent })
  assert.match(hit.text, /No gateway-eligible tools match/)
  assert.match(hit.text, /list_agents/)
  assert.match(hit.text, /team_task_list/)
  assert.match(hit.text, /list_agents.*already visible in your tool list/)
  assert.match(hit.text, /team_task_list.*already visible in your tool list/)
  assert.doesNotMatch(hit.text, /Team tools are listed only when|unavailable/)
  assert.doesNotMatch(hit.text, /Try list/)
  assert.doesNotMatch(hit.text, /hidden_read/)
  for (const action of ['describe', 'call']) {
    await assert.rejects(
      f.tool.execute({ action, name: 'list_agents', input: {} }, { agent }),
      /list_agents.*not gateway-eligible and is already visible in your tool list/,
    )
  }
  await assert.rejects(
    f.tool.execute({ action: 'call', calls: [{ name: 'list_agents' }] }, { agent }),
    /list_agents.*not gateway-eligible and is already visible in your tool list/,
  )

  const miss = await f.tool.execute({ action: 'search', query: 'quux_zzz' }, { agent: {} })
  assert.equal(miss.text, 'No gateway-eligible tools match "quux_zzz". Try list.')
})

test('gateway search expands concatenated Chinese capability aliases', async () => {
  const f = fixture()
  const browserScreenshot = {
    name: 'mcp__playwright-persist__browser_screenshot',
    description: 'Capture a screenshot of a web page in a browser.',
    parameters: { type: 'object', properties: {} },
  }
  markGatewayEligible(browserScreenshot)
  f.definitions.set(browserScreenshot.name, browserScreenshot)

  const browser = await f.tool.execute({ action: 'search', query: '浏览器截图' }, { agent: {} })
  assert.match(browser.text, /mcp__playwright-persist__browser_screenshot/)
  const image = await f.tool.execute({ action: 'search', query: '图片' }, { agent: {} })
  assert.match(image.text, /hidden_image/)
})

test('task-tool discovery respects the current request scope', async () => {
  const f = fixture()
  const absent = { session: { requestHeader: () => ({ tools: [] }) } }
  for (const query of ['todo_write', 'timeline_tasks', 'timeline tasks']) {
    const result = await f.tool.execute({ action: 'search', query }, { agent: absent })
    assert.match(result.text, /No task-tracking tool is exposed in this session\/scope/)
    assert.match(result.text, /Do not retry the gateway/)
    assert.match(result.text, /state progress in your reply or record it in a project file/)
    assert.doesNotMatch(result.text, /Try list|todo_write if visible/)
  }
  await assert.rejects(
    f.tool.execute({ action: 'call', name: 'todo_write', input: {} }, { agent: absent }),
    /No task-tracking tool is exposed in this session\/scope.*Do not retry the gateway/,
  )

  const visibleTodo = { session: { requestHeader: () => ({ tools: [{ name: 'todo_write' }] }) } }
  const result = await f.tool.execute({ action: 'search', query: 'timeline_tasks' }, { agent: visibleTodo })
  assert.match(result.text, /todo_write.*already visible in your tool list/)
  assert.doesNotMatch(result.text, /Do not retry the gateway/)
  await assert.rejects(
    f.tool.execute({ action: 'call', name: 'todo_write', input: {} }, { agent: visibleTodo }),
    /todo_write.*already visible in your tool list/,
  )
})

test('exact searches for resident tools take precedence over unrelated description matches', async () => {
  const f = fixture()
  const incidental = { name: 'hidden_notes', description: 'Summarize output from bash and todo_write.' }
  markGatewayEligible(incidental)
  f.definitions.set(incidental.name, incidental)
  const caller = (...names) => ({ session: { requestHeader: () => ({ tools: names.map(name => ({ name })) }) } })
  for (const name of ['bash', 'todo_write']) {
    const result = await f.tool.execute({ action: 'search', query: name }, { agent: caller(name) })
    assert.match(result.text, /already visible.*call it directly/)
    assert.doesNotMatch(result.text, /hidden_notes/)
  }
  const absent = await f.tool.execute({ action: 'search', query: 'todo_write' }, { agent: caller() })
  assert.match(absent.text, /No task-tracking tool is exposed/)
  assert.doesNotMatch(absent.text, /hidden_notes/)
  for (const args of [
    { action: 'describe', name: 'bash' },
    { action: 'call', name: 'bash' },
    { action: 'call', calls: [{ name: 'bash' }] },
  ]) {
    await assert.rejects(f.tool.execute(args, { agent: caller('bash') }), /already visible.*call it directly/)
  }
  const available = await f.tool.execute({ action: 'search', query: incidental.name }, { agent: caller() })
  assert.match(available.text, /^- hidden_notes:/)
})

test('searching absent Team wait tools explains ordinary result delivery without inventing visibility', async () => {
  const f = fixture()
  const delegate = { name: 'hidden_delegate', description: 'Child reports results with send_message.' }
  f.definitions.set(delegate.name, delegate)
  markGatewayEligible(delegate)
  for (const name of ['wait_agent', 'send_message']) {
    const hit = await f.tool.execute({ action: 'search', query: name }, { agent: {} })
    assert.match(hit.text, /Team-only tool/)
    assert.match(hit.text, /end your turn/)
    assert.match(hit.text, /subagent id as a job id/)
    assert.doesNotMatch(hit.text, /already visible|Try list/)
    assert.doesNotMatch(hit.text, /hidden_delegate/)
  }
})

test('observed ordinary waiting phrases recover without recommending polling tools', async () => {
  const f = fixture()
  for (const query of ['wait agent', 'wait_agent send_message', 'subagent wait result status']) {
    const hit = await f.tool.execute({ action: 'search', query }, { agent: {} })
    assert.match(hit.text, /end your turn/)
    assert.match(hit.text, /subagent id as a job id/)
    assert.doesNotMatch(hit.text, /Try list/)
  }
})

test('a real named wait capability is not hidden by ordinary waiting recovery', async () => {
  const f = fixture()
  const definition = { name: 'subagent_wait_result_status', description: 'An optional explicit status capability.' }
  f.definitions.set(definition.name, definition)
  markGatewayEligible(definition)
  const hit = await f.tool.execute({ action: 'search', query: 'subagent wait result status' }, { agent: {} })
  assert.match(hit.text, /subagent_wait_result_status/)
  assert.doesNotMatch(hit.text, /end your turn/)
})

test('mixed resident and gated Team searches keep the two routing claims separate', async () => {
  const f = fixture()
  f.definitions.set('bash', { name: 'bash', description: 'Run commands.' })
  const hit = await f.tool.execute({ action: 'search', query: 'bash, wait_agent' }, { agent: {} })
  assert.match(hit.text, /bash is already visible/)
  assert.match(hit.text, /"wait_agent" is a Team-only tool/)
  assert.doesNotMatch(hit.text, /wait_agent (?:is|are) already visible/)
})

test('Chinese argument keys get a corrective hint instead of "Unknown action"', async () => {
  const f = fixture()
  const error = await f.tool.execute(
    { 操作: '调用', 名称: 'job_output', 输入: { job_id: 'bash-1' } },
    { agent: {}, signal: new AbortController().signal },
  ).then(() => null, (raised) => raised)
  assert.ok(error, 'malformed keys must be rejected')
  assert.match(error.message, /操作 → action/)
  assert.match(error.message, /名称 → name/)
  assert.match(error.message, /输入 → input/)
  assert.match(error.message, /straight double quotes/)
  assert.match(error.message, /"action":"call"/)
  assert.equal(f.executed.length, 0, 'nothing may run for a malformed call')
})

test('unknown non-Chinese keys are named too, and valid keys stay untouched', async () => {
  const f = fixture()
  const raised = await f.tool.execute({ action: 'list', nope: 1 }, { agent: {} }).then(() => null, e => e)
  assert.ok(raised)
  assert.match(raised.message, /nope/)
  const ok = await f.tool.execute({ action: 'list', offset: 0 }, { agent: {} })
  assert.match(ok.text, /gateway tools/)
})

test('missing canonical results are protocol errors, never successful empty output', async () => {
  const f = fixture()
  for (const envelope of [undefined, {}, { results: [] }, { results: [{}] },
    { results: { 0: { result: { content: [] } } } }, { results: [{ result: null }] }, { results: [{ result: [] }] },
    { results: [{ content: [{ type: 'text', text: 'not canonical' }] }] },
    { results: [{ isError: true, error: { message: 'boom' } }] }]) {
    f.tools.execute = async () => envelope
    await assert.rejects(
      f.tool.execute({ action: 'call', name: 'hidden_read', input: {} }, { agent: {} }),
      /tool result protocol error.*outcome unknown/,
    )
  }
  f.tools.execute = async () => ({ results: [{ result: { isError: false, content: [] } }] })
  assert.match((await f.tool.execute({ action: 'call', name: 'hidden_read', input: {} }, { agent: {} })).text, /completed with no output/)
})

test('single gateway calls reject mismatched, duplicate, empty and contradictory receipts', async () => {
  const f = fixture(), args = { action: 'call', name: 'hidden_read', input: {} }
  const ok = callId => ({ callId, result: { isError: false, value: 'verified' } })
  for (const make of [() => [ok('wrong')], id => [ok(id), ok(id)], () => [ok(), ok()], () => [{ result: {} }],
    () => [{ result: { isError: false, value: true, error: { message: 'denied' } } }]]) {
    f.tools.execute = async ({ calls }) => ({ results: make(calls[0].id) })
    await assert.rejects(f.tool.execute(args, { agent: {} }), /outcome unknown/)
  }
  f.tools.execute = async ({ calls }) => { throw Object.assign(new Error('interrupted'), { partial: { results: [ok(calls[0].id)] } }) }
  assert.match((await f.tool.execute(args, { agent: {} })).text, /verified/)
})

test('interrupted batch rejects duplicate IDs and never guesses positional success', async () => {
  const f = fixture()
  f.tools.execute = async ({ calls }) => {
    const result = (callId, value) => ({ callId, result: { isError: false, value } })
    const results = [result(calls[1].id, 'kept'), result(calls[0].id, 'first'), result(calls[0].id, 'second'), result(undefined, 'unmatched')]
    throw Object.assign(new Error('interrupted'), { partial: { results } })
  }
  const out = await f.tool.execute({ action: 'call', parallel: true, calls: Array.from({ length: 3 }, () => ({ name: 'hidden_read' })) }, { agent: {} })
  assert.deepEqual(out.statuses.map(s => s.outcome ?? s.status), ['unknown', 'ok', 'unknown'])
  assert.match(out.text, /kept/)
  assert.doesNotMatch(out.text, /"(?:first|second|unmatched)"/)
})

test('partial batches keep successful content without recommending blind retries of unknown outcomes', async () => {
  const f = fixture()
  const image = { type: 'image', attachment: { attachmentId: 'kept-image', mediaType: 'image/png', width: 1, height: 1 } }
  const kept = { type: 'text', text: 'successful content survives' }
  const args = { action: 'call', calls: [{ name: 'hidden_image' }, { name: 'hidden_read' }] }
  for (const missing of [undefined, {}, { result: null }, { result: [] },
    { content: [{ type: 'text', text: 'not canonical' }] }, { isError: true, error: { message: 'not canonical' } }]) {
    f.tools.execute = async () => ({ results: [{ result: { isError: false, content: [kept, image] } }, missing] })
    const result = await f.tool.execute(args, { agent: {} })
    assert.match(result.text, /BATCH PARTIAL FAILURE/)
    assert.match(result.text, /successful content survives/)
    assert.deepEqual(result.content.filter(block => block.type === 'image'), [image])
    assert.ok(result.content.some(block => block.type === 'text' && block.text === kept.text))
    assert.deepEqual(f.tool.output.render(args, result), result.content)
    assert.match(result.text, /outcome unknown/i)
    assert.match(result.text, /inspect[^.\n]*before[^.\n]*retry/i)
    assert.doesNotMatch(result.text, /retry (?:only (?:those|the (?:failed|error) items)|all (?:failed|error))/i)
  }
})

test('batch metadata distinguishes unknown protocol outcomes from known native failures without changing error counts', async () => {
  const f = fixture()
  f.tools.execute = async () => ({ results: [
    { result: { isError: false, content: [{ type: 'text', text: 'kept success' }] } },
    { result: { isError: true, error: { message: 'native denied' }, content: [{ type: 'text', text: 'native failure' }] } },
    {},
  ] })
  const args = { action: 'call', calls: [{ name: 'hidden_read' }, { name: 'hidden_image' }, { name: 'hidden_context' }] }
  const result = await f.tool.execute(args, { agent: {} })
  assert.match(result.text, /kept success/)
  assert.match(result.text, /native denied/)
  assert.match(result.text, /outcome unknown/i)
  assert.deepEqual(result.statuses.map(({ index, name, status }) => ({ index, name, status })), [
    { index: 0, name: 'hidden_read', status: 'ok' },
    { index: 1, name: 'hidden_image', status: 'error' },
    { index: 2, name: 'hidden_context', status: 'error' },
  ])
  assert.equal(result.statuses.filter(item => item.status === 'ok').length, 1)
  assert.equal(result.statuses.filter(item => item.status === 'error').length, 2)
  assert.notEqual(result.statuses[0].outcome, 'unknown')
  assert.notEqual(result.statuses[1].outcome, 'unknown')
  assert.equal(result.statuses[2].outcome, 'unknown')
  const meta = f.tool.output.presentationMeta(args, result)
  assert.deepEqual(meta.gatewayCalls, result.statuses)
  assert.equal(meta.gatewayCalls[2].status, 'error')
  assert.equal(meta.gatewayCalls[2].outcome, 'unknown')
  assert.notEqual(meta.gatewayCalls[1].outcome, 'unknown')
})

test('batch status schema keeps legacy statuses while admitting the unknown outcome discriminator', () => {
  const statusSchema = fixture().tool.output.schema.properties.statuses.items
  assert.deepEqual(statusSchema.properties.status.enum, ['ok', 'error'])
  assert.equal(statusSchema.properties.outcome?.type, 'string')
  assert.ok(statusSchema.properties.outcome.enum.includes('unknown'))
  assert.deepEqual(statusSchema.required, ['index', 'name', 'status'])
})

test('gateway forwards one host batch; the legacy stateful case is conservative and keeps ordered receipts', async () => {
  const f=fixture(), browser={...f.definitions.get('hidden_read'),name:'browser_fixture'};f.definitions.set(browser.name,browser);markGatewayEligible(browser)
  let conclusions=0;const batches=[], contexts=[]
  f.tools.execute=async ({calls,maxParallelToolCalls})=>{const values=calls.map(c=>JSON.parse(c.arguments).i);batches.push({values,maxParallelToolCalls});return {results:calls.map((c,i)=>({callId:c.id,result:{isError:false,value:values[i]}})),additionalContexts:values,concluded:true}}
  const out=await f.tool.execute({action:'call',parallel:true,calls:Array.from({length:8},(_,i)=>({name:i<4?browser.name:'hidden_read',input:{i}}))},{agent:{},deferContext:x=>contexts.push(x),concludeTurn:()=>conclusions++})
  assert.deepEqual(batches,[{values:[0,1,2,3,4,5,6,7],maxParallelToolCalls:1}]);assert.deepEqual(contexts,batches[0].values);assert.equal(conclusions,1);assert.deepEqual(out.statuses.map(s=>s.index),contexts)
})

test('serial and parallel batches return the same machine-readable unknown and not-started outcomes',async()=>{
  for(const parallel of [false,true]){
    const f=fixture();f.tools.execute=async({calls})=>({results:calls.map(c=>({callId:c.id,...(c.name==='hidden_read'?{result:{isError:false,value:'kept'}}:c.name==='hidden_context'?{result:{isError:true,error:{message:'aborted',info:{code:'ABORTED_BEFORE_DISPATCH'}}}}:{})}))})
    const out=await f.tool.execute({action:'call',parallel,calls:[{name:'hidden_read'},{name:'hidden_image'},{name:'hidden_context'}]},{agent:{}})
    assert.deepEqual(out.statuses.map(x=>x.outcome??x.status),['ok','unknown','not_started']);assert.match(out.text,/inspect their effects/)
  }
})

test('single gateway failures preserve the hidden error code and outcome details', async () => {
  const f = fixture()
  f.tools.execute = async ({ calls }) => ({
    results: [{
      callId: calls[0].id,
      result: {
        isError: true,
        error: { message: 'aborted before dispatch', info: { code: 'ABORTED_BEFORE_DISPATCH' } },
        content: [{ type: 'text', text: 'Error: aborted before dispatch' }],
      },
    }],
  })
  await assert.rejects(
    f.tool.execute({ action: 'call', name: 'hidden_read', input: {} }, { agent: {} }),
    error => {
      assert.equal(error.code, 'ABORTED_BEFORE_DISPATCH')
      assert.equal(error.details.gatewayCalls[0].outcome, 'not_started')
      return true
    },
  )
})

test('an interrupted executor preserves canonical committed IDs and leaves missing IDs unknown', async () => {
  for (const parallel of [false,true]) {
    const f=fixture();f.tools.execute=async ({calls})=>{throw Object.assign(new Error('executor interrupted'),{partial:{results:calls.filter(c=>c.name==='hidden_image').map(c=>({callId:c.id,result:{isError:false,value:'kept'}}))}})}
    const result=await f.tool.execute({action:'call',parallel,calls:[{name:'hidden_read'},{name:'hidden_image'}]},{agent:{}})
    assert.deepEqual(result.statuses.map(s=>s.outcome??s.status),['unknown','ok']);assert.match(result.text,/executor interrupted/);assert.match(result.text,/kept/)
  }
})

test('forwards abort and the safe-target cap; native skipped receipts stay not_started', async () => {
  const f=fixture(), c=new AbortController()
  f.tools.execute=async({calls,maxParallelToolCalls,signal})=>{assert.equal(maxParallelToolCalls,4);assert.equal(signal,c.signal);c.abort();return {results:calls.map((call,i)=>({callId:call.id,result:i<4?{isError:false,value:true}:{isError:true,error:{message:'aborted',info:{code:'ABORTED_BEFORE_DISPATCH'}}}}))}}
  const out=await f.tool.execute({action:'call',parallel:true,calls:Array.from({length:7},(_,i)=>({name:'hidden_read',input:{i}}))},{agent:{},signal:c.signal})
  assert.deepEqual(out.statuses.map(s=>s.outcome??s.status),['ok','ok','ok','ok','not_started','not_started','not_started'])
})

test('batches with all unknown results still throw outcome-unknown errors', async () => {
  const f = fixture()
  for (const envelope of [undefined, {}, { results: [] }, { results: [{}, {}] },
    { results: [{ result: null }, { result: [] }] }]) {
    f.tools.execute = async () => envelope
    await assert.rejects(
      f.tool.execute({ action: 'call', calls: [{ name: 'hidden_read' }, { name: 'hidden_image' }] }, { agent: {} }),
      error => {
        assert.match(error.message, /all 2 call\(s\) failed/i)
        assert.match(error.message, /hidden_read:.*outcome unknown/i)
        assert.match(error.message, /hidden_image:.*outcome unknown/i)
        return true
      },
    )
  }
})

test('a batch with only native failures and unknown results is not reported as success', async () => {
  const f = fixture()
  f.tools.execute = async () => ({ results: [
    { result: { isError: true, error: { message: 'native denied' } } },
    {},
  ] })
  await assert.rejects(
    f.tool.execute({ action: 'call', calls: [{ name: 'hidden_read' }, { name: 'hidden_image' }] }, { agent: {} }),
    error => {
      assert.match(error.message, /all 2 call\(s\) failed/i)
      assert.match(error.message, /hidden_read: native denied/)
      assert.match(error.message, /hidden_image:.*outcome unknown/i)
      return true
    },
  )
})

test('registry fixtures keep registration identity until a definition is replaced', () => {
  const f = fixture()
  const agent = { id: 'a' }
  const first = f.tools.view(agent).registrations.get('hidden_read')
  assert.equal(f.tools.view(agent).registrations.get('hidden_read'), first)
  const replacement = { ...first.definition }
  f.definitions.set('hidden_read', replacement)
  const next = f.tools.view(agent).registrations.get('hidden_read')
  assert.notEqual(next, first)
  assert.equal(next.definition, replacement)
  assert.equal(f.tools.view(agent).registrations.get('hidden_read'), next)
})

test('call delegates through tools.execute with a private tool set', async () => {
  const f = fixture()
  const agent = { id: 'a' }
  const result = await f.tool.execute({ action: 'call', name: 'hidden_read', input: { path: 'x' } }, { agent, signal: new AbortController().signal })
  assert.equal(result.text, 'hidden result')
  assert.equal(f.executed.length, 1)
  assert.equal(f.executed[0].calls[0].name, 'hidden_read')
  assert.deepEqual(f.executed[0].calls[0].arguments, '{"path":"x"}')
  assert.equal(f.executed[0].agent, agent)
  assert.deepEqual([...f.executed[0].toolSet.view(agent).keys()], ['hidden_read'])
  assert.equal(f.executed[0].toolSet.view({ id: agent.id }).size, 0)
  assert.equal(f.executed[0].toolSet.view({ id: 'other' }).size, 0)
  assert.equal(f.executed[0].toolSet.view(undefined).size, 0)
})

test('one incidental phrase match does not hide real name matches', async () => {
  const f = fixture()
  const add = (name, description) => {
    const definition = {
      name,
      description,
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    }
    f.definitions.set(name, definition)
    markGatewayEligible(definition)
  }
  add('deepseek_fetch', 'Fetch one page as markdown; 与搜索类分工：先用 tavily_search / exa_search 找到 URL。web search helper.')
  add('tavily_search', 'Search the web through Tavily.')
  const result = await f.tool.execute({ action: 'search', query: 'web search' }, { agent: {} })
  // The description-only match stays, and the name matches are not dropped.
  assert.match(result.text, /deepseek_fetch/)
  assert.match(result.text, /tavily_search/)
})

test('unknown names and self-calls fail without executing', async () => {
  const f = fixture()
  await assert.rejects(f.tool.execute({ action: 'call', name: 'missing' }, { agent: {} }), /Unknown tool/)
  await assert.rejects(f.tool.execute({ action: 'call', name: 'tool_gateway' }, { agent: {} }), /cannot call itself/)
  assert.equal(f.executed.length, 0)
})


test('describe returns the hidden tool parameter schema on demand', async () => {
  const f = fixture()
  const result = await f.tool.execute({ action: 'describe', name: 'hidden_read' }, { agent: {} })
  assert.match(result.text, /"name": "hidden_read"/)
  assert.match(result.text, /"parameters"/)
  // A session-confirmed name and schema are callable without an intervening search.
  const called = await f.tool.execute({ action: 'call', name: 'hidden_read', input: {} }, { agent: {}, signal: new AbortController().signal })
  assert.equal(called.text, 'hidden result')
  assert.equal(f.executed.length, 1)
})

test('additional contexts and concluded are forwarded to the outer tool execution', async () => {
  const f = fixture()
  const contexts = []
  let concluded = false
  const result = await f.tool.execute(
    { action: 'call', name: 'hidden_context', input: {} },
    { agent: {}, signal: new AbortController().signal, deferContext: context => contexts.push(context), concludeTurn: () => { concluded = true } },
  )
  assert.equal(result.text, 'hidden result')
  assert.equal(contexts.length, 1)
  assert.equal(concluded, true)
})

test('gateway errors preserve the inner failure message', async () => {
  const f = fixture()
  const original = f.tools.execute
  f.tools.execute = async () => ({ results: [{ result: { isError: true, error: { message: 'denied' }, content: [{ type: 'text', text: 'raw' }] } }] })
  try {
    await assert.rejects(
      f.tool.execute({ action: 'call', name: 'hidden_read', input: {} }, { agent: {}, signal: new AbortController().signal }),
      /denied/,
    )
  } finally {
    f.tools.execute = original
  }
})



test('unmarked and conditional tools are not exposed or callable', async () => {
  const f = fixture()
  const unmarked = { name: 'unmarked', description: 'not marked', parameters: { type: 'object', properties: {} }, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) }
  const conditional = { name: 'conditional', description: 'has when', parameters: { type: 'object', properties: {} }, output: { schema: { type: 'object' }, render: () => [] }, execute: async () => ({}) }
  const when = () => true
  markGatewayEligible(conditional, when)
  const definitions = new Map([...f.definitions, ['unmarked', unmarked], ['conditional', conditional]])
  f.tools.view = registryView(definitions, new Map([['conditional', when]]))
  assert.doesNotMatch((await f.tool.execute({ action: 'list' }, { agent: {} })).text, /unmarked|conditional/)
  await assert.rejects(f.tool.execute({ action: 'call', name: 'unmarked' }, { agent: {} }), /not gateway-eligible/)
  // A conditional tool is not merely unknown: say why the gateway cannot serve it.
  await assert.rejects(f.tool.execute({ action: 'call', name: 'conditional' }, { agent: {} }), /conditionally registered/)
  await assert.rejects(f.tool.execute({ action: 'describe', name: 'conditional' }, { agent: {} }), /conditionally registered/)
  const search = await f.tool.execute({ action: 'search', query: 'conditional' }, { agent: {} })
  assert.match(search.text, /conditionally registered and cannot be called through the gateway/)
  // Discovery never grants admission to a denied registration.
  await assert.rejects(f.tool.execute({ action: 'call', name: 'conditional' }, { agent: {} }), /conditionally registered/)
  await f.tool.execute({ action: 'search', query: 'unmarked' }, { agent: {} })
  await assert.rejects(f.tool.execute({ action: 'call', name: 'unmarked' }, { agent: {} }), /not gateway-eligible/)
  assert.equal(f.executed.length, 0)
})

test('lean skill tools are gateway-reachable and known loads need no preceding search', async () => {
  const f = fixture()
  const result = await f.tool.execute({ action: 'call', name: 'skill_load', input: { name: 'x' } }, { agent: {}, signal: new AbortController().signal })
  assert.equal(result.text, 'hidden result')
  assert.deepEqual(result.data, { ok: true })
  assert.equal(f.executed.length, 1)
  assert.equal(f.executed[0].calls[0].name, 'skill_load')
  const list = await f.tool.execute({ action: 'list' }, { agent: {} })
  assert.match(list.text, /skill_search/)
  assert.match(list.text, /skill_load/)
  const search = await f.tool.execute({ action: 'search', query: 'skill' }, { agent: {} })
  assert.match(search.text, /skill_search|skill_load/)
})

test('image content is passed through instead of flattened to text', async () => {
  const f = fixture()
  const image = { type: 'image', attachment: { attachmentId: 'img-1', mediaType: 'image/png', width: 1, height: 1 } }
  const result = await f.tool.execute({ action: 'call', name: 'hidden_image', input: {} }, { agent: {}, signal: new AbortController().signal })
  assert.deepEqual(result.content, [image])
  assert.deepEqual(f.tool.output.render({ action: 'call' }, result), [image])
})

test('search prefers phrase precision and comma-separated alternatives', async () => {
  const definitions = new Map()
  for (const [name, description] of [
    ['terminal_list', 'List persistent terminal sessions.'],
    ['memory_list', 'List memory entries.'],
    ['memory_get', 'Fetch an entry. Use memory_list before reading by ID.'],
    ['list_mcp_resources', 'List resources from an MCP server.'],
  ]) {
    const definition = {
      name,
      description,
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    }
    markGatewayEligible(definition)
    definitions.set(name, definition)
  }
  let tool
  gateway({ tools: { register(value) { tool = value }, view: registryView(definitions) } })

  const phrase = await tool.execute({ action: 'search', query: 'terminal list' }, { agent: {} })
  assert.match(phrase.text, /terminal_list/)
  assert.doesNotMatch(phrase.text, /memory_list|list_mcp_resources/)

  const alternatives = await tool.execute({ action: 'search', query: 'terminal_list, memory_list' }, { agent: {} })
  assert.match(alternatives.text, /terminal_list/)
  assert.match(alternatives.text, /memory_list/)
  assert.doesNotMatch(alternatives.text, /memory_get|list_mcp_resources/)
})
test('multi-name queries fall back to OR matching', async () => {
  const f = fixture()
  const bySpace = await f.tool.execute({ action: 'search', query: 'hidden_read hidden_image' }, { agent: {} })
  assert.doesNotMatch(bySpace.text, /No gateway-eligible tools match/)
  assert.match(bySpace.text, /^- hidden_read: /m)
  assert.match(bySpace.text, /^- hidden_image: /m)
  const byComma = await f.tool.execute({ action: 'search', query: 'hidden_read,hidden_image' }, { agent: {} })
  assert.doesNotMatch(byComma.text, /No gateway-eligible tools match/)
  assert.match(byComma.text, /^- hidden_read: /m)
  assert.match(byComma.text, /^- hidden_image: /m)
})

test('unknown names suggest the closest registered tools', async () => {
  const f = fixture()
  await assert.rejects(f.tool.execute({ action: 'call', name: 'hidden_reads' }, { agent: {} }), /Closest names: hidden_read/)
})

test('a double-encoded JSON string input is parsed instead of wasting a round', async () => {
  const f = fixture()
  await f.tool.execute({ action: 'call', name: 'hidden_read', input: '{"path":"x"}' }, { agent: {} })
  assert.deepEqual(JSON.parse(f.executed[0].calls[0].arguments), { path: 'x' })
  await f.tool.execute({ action: 'call', calls: [{ name: 'hidden_read', input: '{"path":"y"}' }] }, { agent: {} })
  assert.deepEqual(JSON.parse(f.executed.at(-1).calls[0].arguments), { path: 'y' })
  await assert.rejects(
    f.tool.execute({ action: 'call', name: 'hidden_read', input: 'not json' }, { agent: {} }),
    /input must be a JSON object/,
  )
})

test('list pages through the whole catalog instead of hiding the tail', async () => {
  const definitions = new Map()
  for (let index = 0; index < 120; index += 1) {
    const name = `bulk_tool_${String(index).padStart(3, '0')}`
    const definition = {
      name,
      description: `Bulk tool ${index} for paging coverage.`,
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'object' }, render: () => [] },
      execute: async () => ({}),
    }
    markGatewayEligible(definition)
    definitions.set(name, definition)
  }
  let tool
  gateway({ tools: { register(value) { tool = value }, view: registryView(definitions), async execute() { return { results: [] } } } })
  const seen = new Set()
  let offset = 0
  for (let page = 0; page < 10; page += 1) {
    const text = (await tool.execute({ action: 'list', offset }, { agent: {} })).text
    assert.match(text, /^gateway tools \d+-\d+ of 120/)
    for (const line of text.split('\n')) {
      const match = line.match(/^- (bulk_tool_\d{3}):/)
      if (match) seen.add(match[1])
    }
    const next = text.match(/call list with offset=(\d+)/)
    if (!next) break
    offset = Number(next[1])
  }
  assert.equal(seen.size, 120)
  // An offset past the end says so instead of printing "121-120 of 120".
  const past = (await tool.execute({ action: 'list', offset: 120 }, { agent: {} })).text
  assert.match(past, /End of list: 120 gateway tools/)
})

test('a Team tool that is not in this turn catalog is named as team-gated, not merely unknown', async () => {
  const f = fixture()
  f.definitions.set('list_agents', { name: 'list_agents', description: 'List Team members.' })
  const hidden = { session: { requestHeader: () => ({ tools: [] }) } }
  await assert.rejects(
    () => f.tool.execute({ action: 'call', name: 'list_agents', input: {} }, { agent: hidden }),
    /"list_agents" is a Team-only tool and is not exposed in this session\/scope/,
  )
  await assert.rejects(
    () => f.tool.execute({ action: 'call', name: 'team_task_create', input: {} }, { agent: hidden }),
    /is a Team-only tool and is not exposed in this session\/scope/,
  )
})

test('passing an action as name gets a corrective hint instead of "unknown tool"', async () => {
  const f = fixture()
  await assert.rejects(
    () => f.tool.execute({ action: 'call', name: 'search', input: { query: 'x' } }, { agent: {} }),
    /"search" is a gateway action, not a tool name\. Use action="search" with a query/,
  )
  await assert.rejects(
    () => f.tool.execute({ action: 'describe', name: 'list' }, { agent: {} }),
    /"list" is a gateway action, not a tool name\. Use action="list"/,
  )
})

test('a call missing required schema properties names all of them at once', async () => {
  const goal = {
    name: 'update_goal',
    description: 'Update the current goal.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { goal_id: { type: 'string' }, action: { type: 'string' }, revision: { type: 'integer' } },
      required: ['goal_id', 'action', 'revision'],
    },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ ok: true }),
  }
  const union = {
    name: 'union_tool',
    description: 'A tool whose required set is conditional.',
    parameters: { type: 'object', oneOf: [{ required: ['a'] }, { required: ['b'] }] },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ ok: true }),
  }
  const definitions = new Map([['update_goal', goal], ['union_tool', union]])
  for (const definition of [goal, union]) markGatewayEligible(definition)
  let registered
  const executed = []
  gateway({
    tools: {
      register(value) { registered = value },
      view: registryView(definitions),
      async execute(input) { executed.push(input); return { results: [{ result: { content: [{ type: 'text', text: 'ok' }] } }] } },
    },
  })

  // Exactly the session-f3e29bde shape: `id`/`phase` instead of goal_id/action/revision.
  await assert.rejects(
    () => registered.execute({ action: 'call', name: 'update_goal', input: { id: 'goal-1', revision: 1, phase: 'complete' } }, { agent: {} }),
    /invalid arguments for "update_goal": missing required "goal_id", "action"\. Required: goal_id, action, revision\. Call action="describe" with name="update_goal"/,
  )
  assert.equal(executed.length, 0)
  // Union schemas are left to the executor instead of being rejected here.
  await registered.execute({ action: 'call', name: 'union_tool', input: { a: 1 } }, { agent: {} })
  assert.equal(executed.length, 1)
  // Complete input passes the pre-check.
  await registered.execute({ action: 'call', name: 'update_goal', input: { goal_id: 'g', action: 'complete', revision: 1 } }, { agent: {} })
  assert.equal(executed.length, 2)
})

test('the gateway keeps serving nested calls (batch programs no longer pass parent)', async () => {
  const f = fixture()
  const list = await f.tool.execute({ action: 'list' }, { agent: {}, parent: {} })
  assert.match(list.text, /gateway tools/)
})

test('action="call" with calls[] runs a validated batch in one step', async () => {
  const f = fixture()
  const agent = { id: 'batch' }
  const batched = await f.tool.execute({
    action: 'call',
    calls: [{ name: 'hidden_read', input: {} }, { name: 'hidden_image', input: {} }],
  }, { agent })
  assert.equal(f.executed.length, 1)
  assert.equal(f.executed[0].maxParallelToolCalls, 1, 'a batch must run one after another, as the schema says')
  assert.deepEqual(f.executed[0].calls.map(call => call.name), ['hidden_read', 'hidden_image'])
  assert.deepEqual([...f.executed[0].toolSet.view(agent).keys()], ['hidden_read', 'hidden_image'])
  assert.equal(f.executed[0].toolSet.view({ id: agent.id }).size, 0)
  assert.equal(f.executed[0].toolSet.view({ id: 'other' }).size, 0)
  assert.equal(f.executed[0].toolSet.view(undefined).size, 0)
  assert.match(batched.text, /## hidden_read/)
  assert.match(batched.text, /## hidden_image/)
  assert.deepEqual(batched.statuses.map(item => item.status), ['ok', 'ok'])
  assert.equal(batched.content.some(block => block.type === 'image'), true)

  // A bad item fails the whole batch before anything executes.
  f.executed.length = 0
  await assert.rejects(
    () => f.tool.execute({ action: 'call', calls: [{ name: 'hidden_read' }, { name: 'nope_zzz' }] }, { agent: {} }),
    /Unknown tool "nope_zzz"/,
  )
  assert.equal(f.executed.length, 0)

  await assert.rejects(
    () => f.tool.execute({ action: 'call', name: 'hidden_read', calls: [{ name: 'hidden_read' }] }, { agent: {} }),
    /Use either name\+input or calls, not both/,
  )
  await assert.rejects(
    () => f.tool.execute({ action: 'call', calls: [] }, { agent: {} }),
    /calls must contain 1–8 items/,
  )
  await assert.rejects(
    () => f.tool.execute({ action: 'search', query: 'read', calls: [{ name: 'hidden_read' }] }, { agent: {} }),
    /calls only applies to action="call"/,
  )
  // `calls` without an action is the batch form, not a search.
  f.executed.length = 0
  const implicit = await f.tool.execute({ calls: [{ name: 'hidden_read', input: {} }] }, { agent: {} })
  assert.match(implicit.text, /## hidden_read/)
  assert.equal(f.executed.length, 1)
})

test('the input schema shows a generic gateway envelope without promising an unavailable tool', () => {
  const { action, input } = fixture().tool.parameters.properties
  const example = input.description.match(/\{.*\}/)?.[0]
  assert.ok(example, 'input guidance must include a copyable JSON example')
  const value = JSON.parse(example)
  assert.deepEqual(Object.keys(value).sort(), ['action', 'input', 'name'])
  assert.equal(value.action, 'call')
  assert.equal(value.name, '<exact gateway tool>')
  assert.deepEqual(value.input, {})
  assert.doesNotMatch(action.description ?? '', /Unfamiliar tools: search/)
})

test('a batch rejects even empty top-level name or input instead of dropping it', async () => {
  const f = fixture()
  const calls = [{ name: 'hidden_read' }]
  for (const outer of [{ input: {} }, { name: '' }]) {
    await assert.rejects(f.tool.execute({ action: 'call', calls, ...outer }, { agent: {} }), /Use either name\+input or calls, not both/)
    assert.equal(f.executed.length, 0)
  }
})

test('a later batch item with a misplaced argument prevents all dispatch', async () => {
  const f = fixture()
  await assert.rejects(f.tool.execute({ action: 'call', calls: [
    { name: 'hidden_read', input: {} },
    { name: 'hidden_image', tree: 'misplaced' },
  ] }, { agent: {} }), /calls\[1\].*tree.*inside.*input/i)
  assert.equal(f.executed.length, 0)
  assert.equal(f.tool.parameters.properties.calls.items.additionalProperties, false)
})

test('index-style trailing star matches a literal tool-name prefix, including comma alternatives', async () => {
  const f = fixture()
  const add = (name, description = 'Another tool', eligible = true) => {
    const value = { name, description, parameters: { type: 'object', properties: {} } }
    if (eligible) markGatewayEligible(value)
    f.definitions.set(name, value)
  }
  add('fixture_hidden_lookalike')
  add('describes_hidden', 'Search for hidden_* or hidden_ if appropriate.')
  add('hidden_not_eligible', 'Direct tool', false)
  const search = async query => (await f.tool.execute({ action: 'search', query }, { agent: {} })).text
  assert.deepEqual((await search('HIDDEN_*')).split('\n').map(line => line.match(/^- ([^:]+):/)?.[1]), ['hidden_context', 'hidden_image', 'hidden_read'])
  const mixed = await search('hidden_*, skill_load')
  assert.match(mixed, /^- skill_load:/)
  assert.match(mixed, /^- hidden_read:/m)
  assert.match(await search('hidd*n_*'), /^No gateway-eligible tools match/)
  assert.equal(f.executed.length, 0)
})

test('a prefix may explain direct or conditional tools but never lists them as gateway matches', async () => {
  const f = fixture()
  const gated = { name: 'gated_mode' }
  markGatewayEligible(gated)
  f.definitions.set(gated.name, gated)
  f.definitions.set('direct_action', { name: 'direct_action' })
  f.definitions.set('unrelated_direct_action', { name: 'unrelated_direct_action' })
  f.tools.view = registryView(f.definitions, new Map([[gated.name, () => false]]))
  const search = async query => (await f.tool.execute({ action: 'search', query }, { agent: {} })).text
  const direct = await search('direct_*')
  assert.match(direct, /^No gateway-eligible tools match/)
  assert.match(direct, /direct_action is already visible/)
  assert.doesNotMatch(direct, /unrelated_direct_action/)
  const conditional = await search('gated_*')
  assert.match(conditional, /^No gateway-eligible tools match/)
  assert.match(conditional, /"gated_mode" is conditionally registered and cannot be called through the gateway/)
  assert.equal(f.executed.length, 0)
})

test('describe errors identify top-level name without moving nested input fields', async () => {
  const f = fixture()
  await assert.rejects(
    f.tool.execute({ action: 'describe', input: { name: 'hidden_read' } }, { agent: {} }),
    error => {
      assert.match(error.message, /top-level.*name/i)
      assert.match(error.message, /\{"action":"describe","name":"<exact-tool-name>"\}/)
      assert.match(error.message, /input.*only.*call/i)
      return true
    },
  )
  assert.equal(f.executed.length, 0)
})

test('call errors identify top-level name and never execute', async () => {
  const f = fixture()
  await assert.rejects(
    f.tool.execute({ action: 'call', input: { name: 'hidden_read' } }, { agent: {} }),
    error => {
      assert.match(error.message, /top-level.*name/i)
      assert.match(error.message, /\{"action":"call","name":"<exact-tool-name>"/)
      assert.match(error.message, /input.*arguments only/i)
      return true
    },
  )
  assert.equal(f.executed.length, 0)
})

test('unknown top-level keys are explained as tool arguments that belong in input', async () => {
  const f = fixture()
  await assert.rejects(
    f.tool.execute({ action: 'call', name: 'hidden_read', tree: 'tree-1', input: {} }, { agent: {} }),
    error => {
      assert.match(error.message, /unrecognized argument key\(s\): tree/)
      assert.match(error.message, /inside `input`/)
      assert.match(error.message, /\{"action":"call","name":"<tool>","input":\{"tree":/)
      return true
    },
  )
  assert.equal(f.executed.length, 0)
})

test('discovery does not promise task tools that may be absent from this scope', () => {
  const text = fixture().tool.description
  assert.doesNotMatch(text, /timeline_\*/)
  assert.doesNotMatch(text, /resident tools[^\n]*todo_write/)
  assert.doesNotMatch(text, /todo_write/)
})

test('absent timeline_* tools get a scope-aware hint for exact names and multi-word queries without hiding real tools', async () => {
  const f = fixture()
  const rea = { name: 'mcp__rea__check_build_task', description: 'Build task check.' }
  const ralph = { name: 'ralph', description: 'Run iterative fresh-agent loops for multi-step tasks.' }
  const worktree = { name: 'enter_worktree', description: 'Create and enter an isolated git worktree.' }
  for (const t of [rea, ralph, worktree]) { f.definitions.set(t.name, t); markGatewayEligible(t) }
  for (const action of ['describe', 'call']) {
    const err = await f.tool.execute({ action, name: 'timeline_tasks', ...(action === 'call' ? { input: {} } : {}) }, { agent: {} }).then(() => null, e => e)
    assert.ok(err)
    assert.match(err.message, /No task-tracking tool is exposed in this session\/scope/)
    assert.doesNotMatch(err.message, /mcp__rea__check_build_task/)
  }
  for (const query of ['timeline_tasks', 'timeline tasks', 'timeline tree', 'timeline read', 'timeline_*']) {
    const search = await f.tool.execute({ action: 'search', query }, { agent: {} })
    assert.match(search.text, /No task-tracking tool is exposed in this session\/scope/, `query "${query}" should return task scope hint`)
    assert.doesNotMatch(search.text, /ralph|enter_worktree|Try list/)
  }
  // Non-timeline queries still find real tools
  assert.match((await f.tool.execute({ action: 'search', query: 'tasks' }, { agent: {} })).text, /ralph/)
  assert.match((await f.tool.execute({ action: 'search', query: 'worktree' }, { agent: {} })).text, /enter_worktree/)
})

test('passing a raw string input returns single/batch-accurate wrapping or JSON syntax hints', async () => {
  const f = fixture()
  const patchTool = {
    name: 'apply_patch',
    description: 'Patch files.',
    parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({}),
  }
  f.definitions.set(patchTool.name, patchTool)
  markGatewayEligible(patchTool)
  const singleErr = await f.tool.execute(
    { action: 'call', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
    { agent: {}, signal: new AbortController().signal },
  ).then(() => null, e => e)
  assert.ok(singleErr)
  assert.match(singleErr.message, /Wrap the string under "input"/)
  assert.match(singleErr.message, /"action":"call","name":"apply_patch"/)
  const batchErr = await f.tool.execute(
    { action: 'call', calls: [{ name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' }] },
    { agent: {}, signal: new AbortController().signal },
  ).then(() => null, e => e)
  assert.ok(batchErr)
  assert.match(batchErr.message, /calls\[0\]: input must be a JSON object, not a string\. Wrap the string under "input"/)
  assert.doesNotMatch(batchErr.message, /"action":"call"/, 'batch item sample must not include action')
  assert.match(batchErr.message, /\{"name":"apply_patch","input":\{"input":"<string>"\}\}/)
  // Malformed JSON object string gets a JSON syntax hint instead of wrapping under a string key
  const badJsonErr = await f.tool.execute(
    { action: 'call', name: 'apply_patch', input: '{"input":"x",}' },
    { agent: {}, signal: new AbortController().signal },
  ).then(() => null, e => e)
  assert.ok(badJsonErr)
  assert.match(badJsonErr.message, /valid JSON object/)
  assert.doesNotMatch(badJsonErr.message, /Wrap the string/)
  assert.equal(f.executed.length, 0)
})

test('20261215-opt2: tool_gateway admits send_message for parent sessions that spawned a subagent without mutating top-level tools', async () => {
  const f = fixture()
  const sendMsg = {
    name: 'send_message',
    description: 'Send a follow-up message to a subagent.',
    parameters: { type: 'object', properties: { agent: { type: 'string' }, message: { type: 'string' } }, required: ['agent', 'message'] },
    output: { schema: { type: 'object' }, render: () => [] },
    execute: async () => ({ delivered: true }),
  }
  // Intentionally NOT marked gateway-eligible (matches tool-bootstrap leaving TEAM_TOOL_NAMES unmarked).
  f.definitions.set('send_message', sendMsg)

  // 1) Clean root parent with NO spawned subagent: send_message stays Team-only rejected.
  const noChildAgent = {
    session: {
      ownEvents: () => [{ type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hi' }] } }],
      requestHeader: () => ({ tools: [{ name: 'bash' }, { name: 'subagent' }, { name: 'tool_gateway' }] }),
    },
  }
  await assert.rejects(
    () => f.tool.execute({ action: 'call', name: 'send_message', input: { agent: 'redteam-audit', message: 're-check' } }, { agent: noChildAgent, signal: new AbortController().signal }),
    /Team-only tool/,
  )

  // 2) Parent session that HAS spawned a subagent (and send_message is hidden from direct tools): gateway allows describe & call!
  const withChildAgent = {
    session: {
      ownEvents: () => [{ type: 'tool/call', data: { name: 'subagent', callId: 'c1', arguments: '{}' } }],
      requestHeader: () => ({ tools: [{ name: 'bash' }, { name: 'subagent' }, { name: 'tool_gateway' }] }),
    },
  }
  const desc = await f.tool.execute({ action: 'describe', name: 'send_message' }, { agent: withChildAgent })
  assert.match(desc.text, /"name": "send_message"/)
  const sent = await f.tool.execute(
    { action: 'call', name: 'send_message', input: { agent: 'redteam-audit', message: 're-check' } },
    { agent: withChildAgent, signal: new AbortController().signal },
  )
  assert.equal(f.executed.length, 1)
  assert.equal(f.executed[0].calls[0].name, 'send_message')
  assert.equal(sent.text, 'hidden result')

  // 3) When send_message IS already directly visible (e.g. Team mode / child), gateway tells caller to call it directly.
  const directVisibleAgent = {
    session: {
      ownEvents: () => [{ type: 'tool/call', data: { name: 'subagent', callId: 'c1', arguments: '{}' } }],
      requestHeader: () => ({ tools: [{ name: 'bash' }, { name: 'send_message' }, { name: 'tool_gateway' }] }),
    },
  }
  await assert.rejects(
    () => f.tool.execute({ action: 'call', name: 'send_message', input: { agent: 'redteam-audit', message: 're-check' } }, { agent: directVisibleAgent, signal: new AbortController().signal }),
    /already visible in your tool list/,
  )
})
