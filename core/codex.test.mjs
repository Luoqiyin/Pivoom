import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { setImmediate as tick } from 'node:timers/promises'
import test from 'node:test'
import assert from 'node:assert/strict'
import { CodexClient } from './codex.mjs'
import { decide } from './permissions.mjs'

function fixture(t, occupied = false) {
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
  const c = new CodexClient({cwd:process.cwd(),session_ref:threadId},{
    update:u=>updates.push(u),evidence:(_id,event)=>log.push(event),
    permission:req=>{tools.push(req.toolCall);return 'accept'},
  },()=>child)
  t.after(()=>c.close())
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
    {fileSystem:{read:['safe'],write:['x'.repeat(301)]}},
    {network:{enabled:true},fileSystem:{write:['one\ntwo']}},
    {fileSystem:{read:['safe'],futureGrant:true}},
    {fileSystem:{read:['safe']},devices:{all:true}},
    {fileSystem:{entries:[{access:'write',path:{type:'special',value:{kind:'unknown'}}}]}},
    {network:{enabled:true,host:'test.invalid'}},
  ]
  const cases=invalid.map(permissions=>['permissions',{permissions}])
  cases.push(['commandExecution',{command:'tool',networkApprovalContext:{protocol:'https'}}],
    ['commandExecution',{command:'tool',additionalPermissions:invalid[0]}],
    ['commandExecution',{command:'tool',availableDecisions:['acceptForSession']}],
    ['commandExecution',{command:'tool',reason:'private\ninvisible'}],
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
