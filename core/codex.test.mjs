import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openHost } from './host.mts'
import { NativeSession } from './native.mjs'
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
import assert from 'node:assert/strict'
import { CodexClient } from './codex.mts'
import { decide } from './permissions.mjs'
import { approval } from './codex-approval.mts'
import { classify } from './allowed.mts'

import { ProcessFeed } from './process-feed.mts'

test('selected Codex thread tells what it does, with details to open, before the separate final answer',async t=>{
  const {c,notify,updates}=fixture(t)
  await c.load()
  const result=c.prompt('test','a')
  await tick()
  const rows=new Map()
  const feed=new ProcessFeed({write:items=>items.forEach(i=>rows.set(i.id,{...i})),close(){}})
  function item(type,id,fields={},method='completed',extra={}) {
    notify('item/'+method,{item:{id,type,...fields},...extra})
    for(const u of updates.splice(0)) feed.update(u)
  }
  for(const extra of [{threadId:'else'},{turnId:'else'}]) item('commandExecution','x',{},'started',extra)
  item('reasoning','r',{summary:['Look first'],text:'hidden'})
  item('agentMessage','m',{phase:'commentary',text:'Checking'})
  item('agentMessage','m',{phase:'commentary',text:'Checking'})
  assert.deepEqual([...rows.values()].map(i=>i.text),['Look first','Checking'])
  item('commandExecution','c',{command:'npm test'},'started')
  feed.waiting('c',true)
  assert.equal(rows.get('3').status,'waiting')
  item('commandExecution','c',{status:'failed',aggregatedOutput:'1 failed'})
  item('fileChange','f',{status:'completed',changes:[{path:'private/a.js',diff:'+new'}]})
  item('mcpToolCall','t',{status:'declined',arguments:'hidden',result:'hidden'})
  item('webSearch','w',{query:'node 24'})
  item('agentMessage','a',{phase:'final_answer',text:'answer'})
  assert.deepEqual([...rows.values()].slice(2).map(i=>[i.verb,i.status]),[
    ['run','failed'],['write','completed'],['other','cancelled'],['web','completed']])
  assert.equal(rows.get('1').thought,true)
  assert.equal(rows.get('4').target,'a.js')
  assert.deepEqual(rows.get('3').detail,{command:'npm test',output:'1 failed'})
  assert.deepEqual(rows.get('4').detail,{path:'private/a.js',changes:[{path:'private/a.js',diff:'+new'}]})
  assert.equal(rows.get('6').detail.query,'node 24')
  assert.doesNotMatch(JSON.stringify([...rows.values()]),/hidden|answer/)
  notify('turn/completed',{turn:{id:'one',status:'completed'}})
  assert.equal((await result).noEffects,undefined)
  assert.deepEqual(updates.map(u=>u.content.text),['answer'])
})

function fixture(t, occupied = false, callbacks, override = {}, hooks, resumeError) {
  const child = Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
  child.stdin.on('finish',()=>{ child.stdout.end(); child.emit('close',0) })
  const updates = [], log = [], frames = [], tools = []
  const threadId = 'selected'
  const send = frame=>child.stdout.write(JSON.stringify(frame)+'\n')
  const notify = (method,params)=>send({method,params:{threadId,turnId:'one',...params}})
  child.stdin.on('data',buf=>{
    const m = JSON.parse(buf.toString())
    frames.push(m)
    if (m.id == null || !m.method) return
    if (m.method==='hooks/list' && hooks) {
      const off = frames.findLast(f=>f.method==='thread/resume')?.params.config?.hooks.state ?? {}
      send({id:m.id,result:{data:[{cwd:'private-cwd',hooks:hooks.map(h=>({...h,enabled:h.enabled && !off[h.key]}))}]}})
      return
    }
    if (m.method==='thread/resume' && resumeError) {
      send({id:m.id,error:resumeError})
      return
    }
    const thread = {id:threadId,status:{type:m.method==='thread/read'&&resumeError?'notLoaded':'idle'},cwd:process.cwd(),turns:[]}
    const result = ({
      'initialize':{},'thread/read':{thread},'thread/resume':{thread,approvalPolicy:'on-request',approvalsReviewer:'user',
        sandbox:m.params?.sandbox==='danger-full-access'?{type:'dangerFullAccess'}:{type:'readOnly',networkAccess:false},
        ...override},'thread/queue/list':{data:occupied ? [{id:'other'}] : []},
      'model/list':{data:[{id:'vision',inputModalities:['text','image']},{id:'plain',inputModalities:['text']}]},
      'thread/queue/add':{queuedSubmission:{id:'queue',...m.params}},
      'thread/queue/start':{turn:{id:'one'}},'turn/steer':{turnId:'one'},'turn/interrupt':{},
    })[m.method]
    send({id:m.id,result})
    if (m.method==='thread/queue/add') notify('item/started',{item:{
      type:'userMessage',clientId:m.params.clientUserMessageId,content:m.params.input,
    }})
  })
  const c = new CodexClient({cwd:process.cwd(),session_ref:threadId},callbacks ?? {
    update:u=>updates.push(u),evidence:(_id,event)=>log.push(event),
    permissionHook:(id,waiting)=>log.push({id,waiting}),
    approvalBlocked:id=>log.push(['blocked',id]),
    permission:req=>{tools.push(req.toolCall);return 'accept'},
  },()=>child)
  if (!callbacks) t.after(()=>c.close())
  return {c,send,notify,frames,tools,updates,log,threadId}
}

test('Codex queues and starts only its own id, scopes steering and ignores other threads and commentary',async t=>{
  const {c,notify,frames,updates,log} = fixture(t)
  await c.load()
  const turn = c.prompt('hi','attempt')
  await tick()
  assert.equal(frames.at(-1).params.clientUserMessageId,'attempt')
  assert.ok(await c.steer('attempt','change'))
  assert.equal(frames.at(-1).params.expectedTurnId,'one')
  for (const extra of [{threadId:'other'},{turnId:'two'},{}]) {
    notify('item/completed',{...extra,item:{type:'agentMessage',text:'private',phase:'commentary'}})
    if (Object.keys(extra).length) notify('turn/completed',{...extra,turn:{id:'one',status:'completed'}})
  }
  notify('item/completed',{item:{type:'agentMessage',text:'visible',phase:'final_answer'}})
  notify('turn/completed',{turn:{id:'one',status:'completed'}})
  assert.equal((await turn).stopReason,'end_turn')
  assert.deepEqual(updates.map(u=>u.content.text),['visible'])
  assert.deepEqual(log,['queued','started','terminal'])
})

test('Codex maps approval kinds, denies foreign turn, interrupts exact active turn',async t=>{
  const {c,send,notify,tools,frames,threadId} = fixture(t)
  await c.load()
  const turn = c.prompt('hi','attempt')
  await tick()
  notify('item/started',{item:{type:'fileChange',id:'file',changes:[{path:'x',kind:{type:'add'}}]}})
  for (const [id,kind,turnId] of [['file','fileChange','one'],['cmd','commandExecution','one'],
    ['foreign','commandExecution','two'],['read','permissions','one']]) {
    const fields = kind==='permissions' ? {permissions:{fileSystem:{read:['x']}}} :
      kind==='commandExecution' ? {command:'example'} : {}
    send({id,method:'item/'+kind+'/requestApproval',params:{threadId,turnId,itemId:id,...fields}})
    await tick()
    if (kind !== 'permissions') assert.equal(frames.at(-1).result.decision,id==='foreign'?'decline':'accept')
    else assert.equal(frames.at(-1).result.scope,'turn')
  }
  assert.deepEqual(tools.map(tool=>tool.kind),['edit','execute','read'])
  await c.cancel()
  assert.equal(frames.at(-1).params.turnId,'one')
  notify('turn/completed',{turn:{id:'one',status:'interrupted'}})
  assert.equal((await turn).stopReason,'cancelled')
})
test('a session held elsewhere reaches the inbox while work waits, and goes once it opens',async t=>{
  const root=mkdtempSync(join(tmpdir(),'held-')), after=NativeSession.occupiedAfter
  NativeSession.occupiedAfter=1000
  let held=true
  const host=await openHost({data_dir:root,bindings:[{
    platform:'codex',member_id:'member',display_name:'Fixture',space_id:'lobby',session_ref:'selected',
    executable:process.execPath,cwd:process.cwd(),domain:'cli',purpose:'chat',exclusive:true,
    binding_rev:1,policy_rev:1,expires_at:new Date(Date.now()+600000).toISOString(),
  }]},{
    factory:(_,callbacks)=>fixture(t,false,callbacks,{},undefined,held?{code:-32600,message:'thread selected already has an active writer'}:null).c,
    timing:{quiet:1,limit:1,firstLookMs:10},
  })
  t.after(async()=>{NativeSession.occupiedAfter=after;await host.close();rmSync(root,{recursive:true,force:true,maxRetries:3})})
  const call=async(path,body)=>{
    const k=host.keys
    const response=await fetch('http://127.0.0.1:'+k.port+'/api/v2'+path,{method:body?'POST':'GET',body:body&&JSON.stringify(body),headers:{
      authorization:'Bearer '+(body?k.write_token:k.read_token),'x-pivoom-instance':k.instance_id,'content-type':'application/json'}})
    assert.ok(response.ok)
    return response.json()
  }
  const waits=async()=>(await call('/attention')).items.filter(i=>i.kind==='native_wait')
  const member=async()=>(await call('/spaces/lobby/native')).binding
  const until=async check=>{for(let i=0;i<500;i++){if(await check())return;await sleep(20)}assert.fail('timeout')}
  await until(async()=>(await member()).session_wait==='open_elsewhere')
  await sleep(1100)
  assert.deepEqual(await waits(),[],'nothing waits for it yet, so there is nothing to tell')
  const {message}=await call('/spaces/lobby/messages',{client_request_id:'one',body:'test',mentioned_member_ids:['member']})
  await until(async()=>(await waits()).length)
  const [item]=await waits()
  assert.deepEqual([item.reason,item.platform,item.member_id,item.message_id,item.attempt_id],['open_elsewhere','codex','member',message.message_id,null])
  assert.ok(Date.now()-Date.parse(item.created_at)>=1000)
  // One matter keeps one identity over further tries, so that it is told once.
  await sleep(3200)
  assert.deepEqual((await waits()).map(i=>i.item_id),[item.item_id])
  assert.equal((await member()).session_wait,'open_elsewhere')
  held=false
  await until(async()=>!(await waits()).length)
  assert.equal((await member()).session_wait,undefined)
})
test('only the selected thread native writer refusal is retryable; no queue mutation or raw error leaks',async t=>{
  for (const [code,message,expected] of [
    [-32600,'thread selected already has an active writer','thread_writer_busy'],
    [-32600,'thread another already has an active writer','rpc_error'],
    [-32600,'invalid request with private details','rpc_error'],
    [-32603,'thread selected already has an active writer','rpc_error'],
  ]) {
    const {c,frames}=fixture(t,false,undefined,{},undefined,{code,message})
    await assert.rejects(c.load(),e=>e.message===expected)
    assert.equal(frames.filter(f=>f.method==='thread/resume').length,1)
    assert.ok(!frames.some(f=>['thread/queue/add','thread/queue/start','turn/start'].includes(f.method)))
    await assert.rejects(c.prompt('no send'),/native_permission_mismatch/)
  }
})

test('an occupied Codex writer waits locally, reloads before sending once and releases on idle',async t=>{
  const root=mkdtempSync(join(tmpdir(),'writer-'))
  const clients=[]
  const host=await openHost({data_dir:root,bindings:[{
    platform:'codex',member_id:'member',display_name:'Fixture',space_id:'lobby',session_ref:'selected',
    executable:process.execPath,cwd:process.cwd(),domain:'cli',purpose:'chat',exclusive:true,
    binding_rev:1,policy_rev:1,expires_at:new Date(Date.now()+600000).toISOString(),
  }]},{
    factory:(_,callbacks)=>{
      const error=clients.length===0?{code:-32600,message:'thread selected already has an active writer'}:null
      const client=fixture(t,false,callbacks,{},undefined,error)
      clients.push(client)
      return client.c
    },
    timing:{quiet:1,limit:1,firstLookMs:10},
  })
  t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true,maxRetries:3})})
  const request=async(path,body)=>{
    const k=host.keys
    const response=await fetch('http://127.0.0.1:'+k.port+'/api/v2'+path,{
      method:body?'POST':'GET',body:body&&JSON.stringify(body),headers:{
        authorization:'Bearer '+(body?k.write_token:k.read_token),'x-pivoom-instance':k.instance_id,'content-type':'application/json'}})
    assert.ok(response.ok)
    return response.json()
  }
  const until=async check=>{
    for(let i=0;i<400;i++){if(await check())return;await sleep(20)}
    assert.fail('writer handoff timeout')
  }
  const panel=async()=> (await request('/members/member/sessions?space_id=lobby')).sessions[0]
  const view=()=>request('/spaces/lobby/native')
  const send=id=>request('/spaces/lobby/messages',{client_request_id:id,body:'test',mentioned_member_ids:['member']})
  const sent=()=>clients.flatMap(c=>c.frames.filter(f=>f.method==='thread/queue/add'))
  await until(async()=> (await view()).binding?.session_wait==='open_elsewhere')
  assert.equal((await panel()).writer_state,'occupied')
  assert.equal((await panel()).state,'busy')
  await send('first')
  assert.equal(sent().length,0)
  assert.equal((await view()).attempts.length,0)
  await until(()=>sent().length===1)
  assert.equal(clients.length,2)
  assert.equal((await panel()).writer_state,'owned')
  await sleep(2100)
  assert.equal(clients[1].c.dead,false,'never release an in-flight writer')
  const complete=()=>{
    const notify=clients.at(-1).notify
    notify('item/completed',{item:{type:'agentMessage',phase:'final_answer',text:JSON.stringify({
      attempt:sent().at(-1).params.clientUserMessageId,kind:'reply',reply:'ok',mentioned_member_ids:[]})}})
    notify('turn/completed',{turn:{id:'one',status:'completed'}})
  }
  complete()
  clients[1].notify('thread/status/changed',{status:{type:'active',activeFlags:[]}})
  await sleep(2100)
  assert.equal(clients[1].c.dead,false,'another native turn still owns the writer')
  assert.equal((await view()).binding.state,'busy')
  clients[1].notify('thread/status/changed',{status:{type:'idle'}})
  await until(()=>clients[1].c.dead)
  assert.equal((await panel()).writer_state,'unchecked')
  assert.equal(sent().length,1)
  await send('second')
  await until(()=>sent().length===2)
  assert.equal(clients.length,3)
  assert.ok(clients[2].frames.some(f=>f.method==='thread/resume'&&f.params.threadId==='selected'))
  assert.equal((await view()).binding.binding_rev,1)
  complete()
  await until(async()=> (await view()).binding.state==='ready')
})

test('Codex will not resume over a preexisting queue', async t=>{
  const {c,frames} = fixture(t,true)
  await assert.rejects(c.load(),/occupied_queue/)
  assert.ok(!frames.some(f=>f.method==='thread/resume' || f.method==='thread/queue/start'))
})
test('Codex describes mixed permissions, file access, command extras and network destinations before approval',async t=>{
  const {c,send,notify,tools,frames,threadId}=fixture(t)
  await c.load()
  const turn=c.prompt('hi','attempt')
  await tick()
  const ask=async(kind,params)=>{
    const id='approval-'+frames.length
    send({id,method:'item/'+kind+'/requestApproval',params:{threadId,turnId:'one',itemId:id,...params}})
    await tick()
    assert.equal(frames.at(-1).id,id)
    return frames.at(-1).result
  }
  const permissions={network:{enabled:true},fileSystem:{read:['in'],write:['out','other']}}
  assert.deepEqual(await ask('permissions',{permissions,reason:'test'}),{permissions,scope:'turn'})
  const mixed=tools.at(-1)
  for (const text of ['network','read','write','in','out','other']) assert.ok(mixed.title.includes(text))
  assert.equal(decide('observe',process.cwd(),mixed),'reject')
  assert.equal(decide('limited',process.cwd(),mixed),'ask')
  assert.equal(decide('trusted',process.cwd(),mixed),'ask')
  const write={fileSystem:{write:['output']}}
  await ask('permissions',{permissions:write})
  assert.equal(tools.at(-1).kind,'write')
  assert.deepEqual(tools.at(-1).locations,[{path:'output'}])
  const entries=[{path:{type:'path',path:'config'},access:'write'}]
  const combined={fileSystem:{read:['docs'],entries}}
  assert.deepEqual((await ask('permissions',{permissions:combined})).permissions,combined)
  assert.notEqual(tools.at(-1).kind,'read')
  assert.ok(tools.at(-1).title.includes('write "config"'))
  const read={network:{enabled:false},fileSystem:{read:['docs'],write:null}}
  assert.deepEqual((await ask('permissions',{permissions:read})).permissions,{fileSystem:{read:['docs']}})
  assert.equal(tools.at(-1).kind,'read')
  const result=await ask('commandExecution',{command:'example',networkApprovalContext:{host:'test.invalid',protocol:'https'},
    additionalPermissions:write})
  assert.equal(result.decision,'accept')
  for (const text of ['execute','example','https://test.invalid','write','output']) assert.ok(tools.at(-1).title.includes(text))
  notify('turn/completed',{turn:{id:'one',status:'interrupted'}})
  await turn
})

test('Codex denies incomplete or undisplayable approval before even an always-allow callback',async t=>{
  const {c,send,notify,tools,frames,threadId}=fixture(t)
  await c.load()
  const turn=c.prompt('hi','attempt')
  await tick()
  const invalid=[
    {fileSystem:{read:['safe'],write:['x'.repeat(4001)]}},
    {network:{enabled:true},fileSystem:{write:['one\u000btwo']}},
    {fileSystem:{read:['safe'],futureGrant:true}},
    {fileSystem:{read:['safe']},devices:{all:true}},
    {fileSystem:{entries:[{access:'write',path:{type:'special',value:{kind:'unknown'}}}]}},
    {network:{enabled:true,host:'test.invalid'}},
  ]
  const cases=invalid.map(permissions=>['permissions',{permissions}])
  cases.push(['commandExecution',{command:'tool',networkApprovalContext:{protocol:'https'}}],
    ['commandExecution',{command:'tool',additionalPermissions:invalid[0]}],
    ['commandExecution',{command:'tool',availableDecisions:['acceptForSession']}],
    ['commandExecution',{command:'tool',reason:'private\u200binvisible'}],
    ['fileChange',{reason:'no known targets'}])
  for (const [kind,p] of cases) {
    const id='invalid-'+frames.length
    send({id,method:'item/'+kind+'/requestApproval',params:{threadId,turnId:'one',itemId:id,...p}})
    await tick()
    assert.equal(frames.at(-1).id,id)
    assert.deepEqual(frames.at(-1).result,kind==='permissions'?{permissions:{},scope:'turn'}:{decision:'decline'})
  }
  assert.equal(tools.length,0)
  notify('turn/completed',{turn:{id:'one',status:'interrupted'}})
  await turn
})

test('Codex renders multiline commands once, applies the limit to the final title, and reports scoped failures',async t=>{
  const {c,send,notify,tools,frames,threadId,log}=fixture(t)
  await c.load()
  const turn=c.prompt('hi','attempt')
  await tick()
  const ask=async(command,fields={})=>{
    const id='cmd-'+frames.length
    send({id,method:'item/commandExecution/requestApproval',params:{
      threadId,turnId:'one',itemId:id,command,...fields,
    }})
    await tick()
    assert.equal(frames.at(-1).id,id)
    return frames.at(-1).result.decision
  }
  const multiline='第一行\r\n\t第二行\n'+ '字'.repeat(512)
  assert.equal(await ask(multiline,{reason:'说明\n继续'}),'accept')
  assert.equal(tools.at(-1).title,'execute '+JSON.stringify(multiline)+' · platform_reason "说明\\n继续"')
  assert.deepEqual(tools.at(-1).title_parts,[{code:'execute',arg:JSON.stringify(multiline)},{code:'platform_reason',arg:JSON.stringify('说明\n继续')}])
  const exact='a'.repeat(4000-'execute ""'.length)
  assert.equal(await ask(exact),'accept')
  assert.equal(tools.at(-1).title.length,4000)
  assert.equal(await ask(exact+'a'),'decline')
  assert.equal(await ask(exact,{reason:'附加内容'}),'decline')
  assert.equal(await ask(exact.slice(1)+'\t'),'decline')
  const controls=['\0','\x1b','\r','\u007f','\u0085','\u061c','\u200d','\u2028','\u202e','\u2060','\u2067','\ufeff']
  for(const ch of controls) assert.equal(await ask('one'+ch+'two'),'decline')
  assert.equal(await ask(exact+'a',{turnId:'other'}),'decline')
  assert.equal(tools.length,2)
  assert.deepEqual(log.filter(Array.isArray),Array(3+controls.length).fill(['blocked','attempt']))
  notify('turn/completed',{turn:{id:'one',status:'interrupted'}})
  await turn
})

test('app-server approval reaches private IPC in full and a rejected scope reaches only the original native attempt',async t=>{
  const root=mkdtempSync(join(tmpdir(),'pivoom-approval-'))
  let rpc
  const notices=[]
  const host=await openHost({data_dir:root,bindings:[{
    platform:'codex',member_id:'blue',display_name:'蓝桉',space_id:'lobby',session_ref:'selected',
    executable:join(root,'not-used'),cwd:process.cwd(),domain:'cli',purpose:'chat',exclusive:true,
    binding_rev:1,policy_rev:1,expires_at:new Date(Date.now()+600000).toISOString(),
  }]},{
    factory:(_,callbacks)=>{ rpc=fixture(t,false,callbacks); return rpc.c },
    notify:n=>notices.push(n),timing:{quiet:1,limit:1},
  })
  t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true,maxRetries:3})})
  const {keys}=host
  const request=async(path,body)=>{
    const res=await fetch('http://127.0.0.1:'+keys.port+'/api/v2/spaces/lobby/'+path,{
      method:body?'POST':'GET',body:body && JSON.stringify(body),
      headers:{authorization:'Bearer '+(body?keys.write_token:keys.read_token),
        'x-pivoom-instance':keys.instance_id,'content-type':'application/json'},
    })
    assert.ok(res.ok)
    return res.json()
  }
  await request('messages',{client_request_id:'request',body:'测试',mentioned_member_ids:['blue']})
  let attempt
  for(let i=0;i<100;i++){
    attempt=(await request('native')).attempts[0]
    if(attempt?.state==='running') break
  }
  assert.equal(attempt?.state,'running')
  const {binding}=await request('native')
  assert.deepEqual(binding.native_permissions,{status:'verified',applied_tier:'limited',sandbox:'read-only',
    network_access:false,approval_policy:'on-request',approvals_reviewer:'user',asks:null})
  const run={id:'hidden-id',eventName:'permissionRequest',executionMode:'sync',status:'running',sourcePath:'private-hook'}
  rpc.notify('hook/started',{run})
  const waiting=await request('native')
  assert.equal(waiting.attempts[0].approval_reason,'permission_hook_waiting')
  assert.equal(waiting.attempts[0].reason,'permission_hook_waiting')
  assert.ok(!/hidden-id|private-hook/.test(JSON.stringify(waiting)))
  assert.equal(notices.length,0)
  rpc.notify('hook/completed',{run:{...run,status:'completed'}})
  assert.equal((await request('native')).attempts[0].reason,null)
  const ask=async(id,command)=>{
    rpc.send({method:'item/commandExecution/requestApproval',id,
      params:{threadId:'selected',turnId:'one',itemId:id,command}})
    await tick()
  }
  const text='第一行\n\t第二行 '+ 'x'.repeat(700)
  await ask('visible',text)
  assert.equal(notices[0].title,'execute '+JSON.stringify(text))
  await host.command({instance_id:keys.instance_id,command_id:'ok',type:'permission.decide',
    attempt_id:attempt.attempt_id,challenge:notices[0].challenge,allow:true})
  await tick()
  assert.equal(rpc.frames.at(-1).result.decision,'accept')
  await ask('blocked','private-payload'+'x'.repeat(4000))
  assert.equal(rpc.frames.at(-1).result.decision,'decline')
  assert.equal(notices.filter(n=>n.type==='permission.request').length,1)
  const view=await request('native')
  assert.equal(view.attempts[0].approval_reason,'approval_incomplete')
  assert.equal(view.attempts[0].attempt_id,attempt.attempt_id)
  assert.ok(!JSON.stringify(view).includes('private-payload'))
  rpc.notify('hook/started',{run:{...run,id:'another'}})
  rpc.notify('turn/completed',{turn:{id:'one',status:'interrupted'}})
  await tick()
  assert.equal((await request('native')).attempts[0].approval_reason,'approval_incomplete')
})

test('Codex resume explicitly installs the selected sandbox and verifies the complete response',async t=>{
  for (const tier of ['observe','limited','trusted','full']) {
    const {c,frames}=fixture(t)
    await c.load(tier)
    const sandbox=tier==='full'?'danger-full-access':'read-only'
    assert.deepEqual(frames.find(m=>m.method==='thread/resume').params,
      {threadId:'selected',sandbox,approvalPolicy:'on-request',approvalsReviewer:'user'})
    assert.equal(c.nativePermissions.status,'verified')
    assert.equal(c.nativePermissions.sandbox,sandbox)
    assert.equal(c.nativePermissions.applied_tier,tier)
  }
  for(const override of [
    {sandbox:{type:'workspaceWrite'}},{sandbox:{type:'dangerFullAccess'}},
    {sandbox:{type:'readOnly',networkAccess:true}},{sandbox:{type:'readOnly'}},{sandbox:null},
    {approvalPolicy:'never'},{approvalsReviewer:'auto_review'},{approvalsReviewer:null},
  ]){
    const {c,frames}=fixture(t,false,null,override)
    await assert.rejects(c.load('limited'),/native_permission_mismatch/)
    assert.equal(c.nativePermissions.status,'mismatch')
    await assert.rejects(c.prompt('must not send'),/native_permission_mismatch/)
    assert.ok(!frames.some(m=>m.method==='thread/queue/add'))
  }
})

test('only the user\'s own permission hooks are skipped, and only for this thread',async t=>{
  const hook=(key,eventName,rest)=>({key,eventName,enabled:true,isManaged:false,command:'private-hook',...rest})
  const mine=[hook('a','permissionRequest'),hook('b','preToolUse'),hook('c','stop'),hook('d','permissionRequest',{enabled:false})]
  const own=fixture(t,false,null,{},mine)
  await own.c.load()
  assert.deepEqual(own.frames.find(m=>m.method==='thread/resume').params.config,{hooks:{state:{a:{enabled:false}}}})
  assert.equal(own.c.nativePermissions.asks,'always')
  assert.ok(!JSON.stringify(own.c.nativePermissions).includes('private'))
  assert.ok(!own.frames.some(m=>m.method?.startsWith('config/')))
  const managed=fixture(t,false,null,{},[...mine,hook('e','permissionRequest',{isManaged:true})])
  await managed.c.load()
  assert.deepEqual(managed.frames.find(m=>m.method==='thread/resume').params.config,{hooks:{state:{a:{enabled:false}}}})
  assert.equal(managed.c.nativePermissions.asks,'other_tool')
  const none=fixture(t,false,null,{},[])
  await none.c.load()
  assert.ok(!('config' in none.frames.find(m=>m.method==='thread/resume').params))
  assert.equal(none.c.nativePermissions.asks,'always')
})

test('Codex never resumes an obsolete selection and never accepts a silent fallback for full',async t=>{
  const stale=fixture(t,false,{canLoad:()=>false})
  t.after(()=>stale.c.close())
  await assert.rejects(stale.c.load('full'),/stale_binding/)
  assert.ok(!stale.frames.some(m=>m.method==='thread/resume'))
  const fallback=fixture(t,false,null,{sandbox:{type:'readOnly',networkAccess:false}})
  await assert.rejects(fallback.c.load('full'),/native_permission_mismatch/)
  assert.equal(fallback.c.nativePermissions.applied_tier,null)
  assert.equal(fallback.c.nativePermissions.sandbox,'read-only')
})

test('permission hook status is turn scoped, synchronous, counted once and never exposes hook data',async t=>{
  const {c,notify,log}=fixture(t)
  await c.load()
  const turn=c.prompt('hi','attempt')
  await tick()
  const event=(id,end=false,run={},scope={})=>notify(end?'hook/completed':'hook/started',{
    run:{id,eventName:'permissionRequest',executionMode:'sync',status:end?'completed':'running',
      sourcePath:'private-hook',entries:['private-output'],...run},...scope,
  })
  event('unrelated',false,{eventName:'preToolUse'})
  event('async',false,{executionMode:'async'})
  event('other',false,{}, {threadId:'other'})
  event('wrong',false,{}, {turnId:'other'})
  event('unknown',false,{}, {turnId:null})
  event('late',true)
  event('late')
  event('one')
  event('one')
  event('two')
  event('one',true)
  assert.deepEqual(log.filter(x=>x.waiting!==undefined),[{id:'attempt',waiting:true}])
  event('two',true)
  event('two',true)
  assert.deepEqual(log.at(-1),{id:'attempt',waiting:false})
  event('last')
  notify('turn/completed',{turn:{id:'one',status:'interrupted'}})
  await turn
  assert.deepEqual(log.filter(x=>x.waiting!==undefined).map(x=>x.waiting),[true,false,true,false])
})

test('Codex image input follows the resumed model and queue echo',async t=>{
  const file={mimeType:'image/png',data:'YWJj'}
  for (const model of ['plain','unknown','vision']) {
    const {c,notify,frames,updates}=fixture(t,false,undefined,{model})
    await c.load()
    if (model!=='vision') {
      assert.equal(c.imageSupport,model==='plain'?false:null)
      await assert.rejects(c.prompt('test','id',[file]),/image_unsupported/)
      continue
    }
    const turn=c.prompt('test','id',[file])
    await tick()
    const {input}=frames.at(-1).params
    assert.deepEqual(input[1],{type:'image',url:'data:image/png;base64,YWJj'})
    notify('item/completed',{item:{type:'userMessage',clientId:'id',content:input}})
    notify('turn/completed',{turn:{id:'one',status:'completed'}})
    assert.equal((await turn).stopReason,'end_turn')
    assert.deepEqual(updates[1].content,{type:'image',...file})
  }
})

test('Codex: a turn is known to have done nothing from the items it reported, the end being only a summary',async t=>{
  const say={type:'agentMessage',text:'ok',phase:'final_answer'}
  const run=async(items,asked=true)=>{
    const {c,notify}=fixture(t)
    await c.load()
    const turn=c.prompt('hi','attempt')
    await tick()
    if (asked) notify('item/completed',{item:{type:'userMessage',clientId:'attempt',content:[{type:'text',text:'hi'}]}})
    for (const item of [...items,say]) notify('item/completed',{item})
    notify('turn/completed',{turn:{id:'one',status:'completed',itemsView:'summary',items:[say]}})
    return (await turn).noEffects
  }
  assert.equal(await run([{type:'agentMessage',text:'looking',phase:'commentary'}]),true)
  assert.equal(await run([{type:'commandExecution',id:'c'}]),undefined)
  assert.equal(await run([{type:'somethingNew',id:'n'}]),undefined)
  assert.equal(await run([{type:'userMessage',clientId:'other',content:[{type:'text',text:'more'}]}]),undefined)
  assert.equal(await run([],false),undefined,'a turn not seen from its start proves nothing')
})

test('lookup continuation queues its own wire id and keeps controls on the original attempt',async t=>{
  const {c,notify,frames}=fixture(t)
  await c.load()
  const turn=c.prompt('follow','attempt',[],'second')
  await tick()
  assert.equal(frames.at(-1).params.clientUserMessageId,'second')
  assert.ok(await c.steer('attempt','change'))
  notify('turn/completed',{turn:{id:'one',status:'completed'}})
  assert.equal((await turn).stopReason,'end_turn')
})

test('here: Codex broad grants and combined command requests stay single-use',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'pivoom-codex-scope-'))
  t.after(()=>rmSync(cwd,{recursive:true,force:true}))
  const scope=(kind,params,changes)=>{
    const {request}=approval('item/'+kind+'/requestApproval',{itemId:'item',...params},changes)
    assert.ok(request.options.every(o=>['allow_once','reject_once'].includes(o.kind)))
    return classify({cwd,member_id:'m',space_id:'lobby',platform:'codex'},request.toolCall)
  }
  const command=extra=>scope('commandExecution',{command:'git status',...extra})
  assert.equal(command({cwd}).operation.arg,'git status')
  for(const extra of [{kind:'writeStdin'},{cwd:tmpdir()},{environmentId:'other'},
    {networkApprovalContext:{protocol:'https',host:'example.org'}},{additionalPermissions:{network:{enabled:true}}}]){
    assert.equal(command(extra),null)
  }
  assert.equal(scope('permissions',{permissions:{network:{enabled:true}}}),null)
  const change=(kind,params={})=>scope('fileChange',params,[{path:'report.txt',kind}])
  assert.equal(change({type:'add'}).operation.code,'here_files')
  assert.equal(change({type:'delete'}),null)
  assert.equal(change({type:'update',move_path:'moved.txt'}),null)
  assert.equal(change({type:'update'},{grantRoot:cwd}),null)
})

test('Codex says when it is the quota that ran out, and nothing else counts as that',async t=>{
  const {c,notify} = fixture(t)
  await c.load()
  for (const [codexErrorInfo,stopReason] of [['usageLimitExceeded','usage_limit'],['serverOverloaded','platform_failed'],[null,'platform_failed']]) {
    const turn = c.prompt('hi','attempt-'+codexErrorInfo)
    await tick()
    notify('turn/completed',{turn:{id:'one',status:'failed',error:{message:'private',codexErrorInfo}}})
    assert.deepEqual(await turn,{stopReason})
  }
})
