import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openHost } from './host.mjs'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
import assert from 'node:assert/strict'
import { CodexClient } from './codex.mjs'
import { decide } from './permissions.mjs'

function fixture(t, occupied = false, callbacks) {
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
    const thread = {id:threadId,status:{type:'idle'},cwd:process.cwd(),turns:[]}
    const result = ({
      'initialize':{},'thread/read':{thread},'thread/resume':{thread},'thread/queue/list':{data:occupied ? [{id:'other'}] : []},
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
  for (const text of ['联网','读取','写入','in','out','other']) assert.ok(mixed.title.includes(text))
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
  assert.ok(tools.at(-1).title.includes('写入 "config"'))
  const read={network:{enabled:false},fileSystem:{read:['docs'],write:null}}
  assert.deepEqual((await ask('permissions',{permissions:read})).permissions,{fileSystem:{read:['docs']}})
  assert.equal(tools.at(-1).kind,'read')
  const result=await ask('commandExecution',{command:'example',networkApprovalContext:{host:'test.invalid',protocol:'https'},
    additionalPermissions:write})
  assert.equal(result.decision,'accept')
  for (const text of ['执行','example','https://test.invalid','写入','output']) assert.ok(tools.at(-1).title.includes(text))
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
  assert.equal(tools.at(-1).title,'执行 '+JSON.stringify(multiline)+' · 平台说明 "说明\\n继续"')
  const exact='a'.repeat(4000-'执行 ""'.length)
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
  const ask=async(id,command)=>{
    rpc.send({method:'item/commandExecution/requestApproval',id,
      params:{threadId:'selected',turnId:'one',itemId:id,command}})
    await tick()
  }
  const text='第一行\n\t第二行 '+ 'x'.repeat(700)
  await ask('visible',text)
  assert.equal(notices[0].title,'执行 '+JSON.stringify(text))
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
  rpc.notify('turn/completed',{turn:{id:'one',status:'interrupted'}})
  await tick()
})
