import { awakeTimeout } from './awake.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { openHost } from './host.mjs'
import { decide } from './permissions.mjs'
import { question } from './questions.mjs'
import { ROUNDS, Team } from './team.mjs'

async function until(check) {
  for (let i=0;i<150;i++) {
    if (await check()) return
    await sleep(15)
  }
  assert.fail('dispatch did not converge')
}

async function fixture(t, routing = [], ids = ['a','b'], tweak = b => b, load, timing={}) {
  const root = mkdtempSync(join(tmpdir(),'pivoom-dispatch-'))
  const bindings = ids.map(member_id => tweak({
    platform:member_id==='a'?'agy':'codex',member_id, space_id:'lobby', display_name:member_id, domain:'cli', purpose:'chat', exclusive:true,
    binding_rev:1, policy_rev:1, session_ref:'fake-'+member_id, cwd:root, executable:join(root,'not-used'),
    expires_at:new Date(Date.now()+600000).toISOString(),
  }))
  const calls = []
  const notices = []
  const factory = (binding, cb) => ({
    async load(tier) {
      if (binding.platform==='codex') this.nativePermissions = load ? await load(tier)
        : {status:'verified',applied_tier:tier}
    },
    prompt(text) {
      const attempt = JSON.parse(text.split('\n').find(x=>x.startsWith('{"attempt"'))).attempt
      const input = JSON.parse(text.split('\n').at(-1).slice('用户正文 '.length))
      return new Promise(resolve => calls.push({ binding, cb, input, attempt,
        finish(reply='',mentions=[],extra={}) {
          cb.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({
            attempt, kind:reply?'reply':'silence', reply, mentioned_member_ids:mentions, ...extra,
          })}})
          resolve({stopReason:'end_turn'})
        },
      }))
    },
    cancel() {}, async close() {},
  })
  let host
  const start = async () => {
    host = await openHost({data_dir:root,bindings,routing},{factory,timing:{quiet:80,limit:200,...timing},notify:n=>notices.push(n)})
  }
  await start()
  t.after(async()=>{ await host.close(); rmSync(root,{recursive:true,force:true,maxRetries:3}) })
  const req = async (path,body,error) => {
    const k = host.keys
    const response = await fetch('http://127.0.0.1:'+k.port+'/api/v2/spaces'+path,{
      method:body?'POST':'GET', body:body && JSON.stringify(body),headers:{
        authorization:'Bearer '+(body?k.write_token:k.read_token),'x-pivoom-instance':k.instance_id,
        'content-type':'application/json',
      },
    })
    const result = await response.json()
    if (error) assert.equal(result.error,error)
    else assert.ok(response.ok,JSON.stringify(result))
    return result
  }
  const send = (body, mentioned_member_ids=[], client_request_id=randomUUID(), space='lobby') =>
    req('/'+space+'/messages',{body,mentioned_member_ids,client_request_id})
  const command = msg => host.command({instance_id:host.keys.instance_id,command_id:randomUUID(),...msg})
  return { calls,req,send,bindings,notices,command,view:()=>req('/lobby/native'),
    snapshot:async()=> (await req('/lobby/snapshot')).messages,
    restart:async()=>{await host.close(); await start()} }
}

test('one mention, coalescing, delayed summary and simultaneous mentions are per recipient',async t=>{
  const f = await fixture(t)
  assert.equal((await f.view()).members.length,2)
  const first = await f.send('长'.repeat(120)+'末尾',['a'],'one')
  assert.equal(first.message.status,'posted')
  assert.deepEqual(first.message.deliveries.map(d=>d.mode),['full','summary'])
  await f.send('第二条',['a'])
  await until(()=>f.calls.length===1)
  const a = f.calls[0]
  assert.equal(a.input.messages.length,2)
  assert.equal(a.input.first_look,undefined)
  assert.equal(a.input.messages[0].text.length,122)
  const msgs = await f.snapshot()
  assert.equal(msgs[0].deliveries[0].attempt_id,a.attempt)
  assert.equal(msgs[1].deliveries[0].attempt_id,a.attempt)
  assert.equal(msgs[0].deliveries[1].attempt_id,null)
  a.finish('初步答复')
  await until(async()=> (await f.snapshot()).length===3)
  await f.send('共同输入',['a','b'])
  await until(()=>f.calls.length===3)
  const b = f.calls.find(c=>c.binding.member_id==='b')
  assert.deepEqual(b.input.messages.map(m=>m.mode),['summary','summary','summary','full'])
  assert.ok(!b.input.messages[0].text.includes('末尾'))
  assert.equal(b.cb.readMessage(b.attempt,first.message.message_id).body,first.message.body)
  assert.throws(()=>b.cb.readMessage(a.attempt,first.message.message_id),/forbidden/)
  f.calls[1].finish('大家好')
  f.calls[2].finish('你好')
  await until(async()=> (await f.snapshot()).length===6)
  const after = await f.snapshot()
  assert.equal(after[3].deliveries.filter(d=>d.state==='replied').length,2)
  assert.deepEqual(after.slice(4).map(m=>m.reply_to_message_id),[after[3].message_id,after[3].message_id])
  await f.restart()
  assert.deepEqual((await f.snapshot()).slice(4).map(m=>m.reply_to_message_id),[after[3].message_id,after[3].message_id])
})

test('duty rotates after a batch, and what a peer was asked for comes back once, never as an echo',async t=>{
  const f = await fixture(t,['r1','r2','r3'].map(client_request_id=>({space_id:'lobby',kind:'request',client_request_id})))
  await f.send('请看',[],'r1')
  await f.send('补充',[],'r2')
  await until(()=>f.calls.length===1)
  assert.deepEqual(f.calls[0].input.messages.map(m=>m.mode),['duty','duty'])
  f.calls[0].finish()
  await until(async()=> (await f.view()).members.every(m=>m.state==='ready'))
  await f.send('下一组',[],'r3')
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].binding.member_id,'b')
  f.calls[1].finish('请 a 处理',['a'])
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].binding.member_id,'a')
  f.calls[2].finish('请 b 看',['b'])
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].binding.member_id,'b')
  f.calls[3].finish('请 a 处理',['a'])
  await until(async()=> (await f.snapshot()).length===6)
  await sleep(130)
  assert.equal(f.calls.length,4)
  assert.equal((await f.snapshot()).at(-1).deliveries[0].mode,'summary')
})

test('an exchange between members stops at the limit, tells the user, and goes on when the user speaks',async t=>{
  const f = await fixture(t)
  const stopped = async()=> (await f.req('/../attention')).items.filter(i=>i.reason==='teamwork_limit')
  await f.send('一起做',['a'])
  for (let n=0;;n++) {
    await until(async()=>f.calls.length>n || (await stopped()).length)
    if (f.calls.length===n) break
    assert.ok(n<2*ROUNDS,'no end')
    f.calls[n].finish('第 '+n+' 步',[f.calls[n].binding.member_id==='a'?'b':'a'])
  }
  assert.equal(f.calls.filter(c=>c.binding.member_id==='a').length,ROUNDS)
  const [item] = await stopped()
  assert.equal(item.message_id,(await f.snapshot()).at(-1).message_id)
  const n = f.calls.length
  await f.send('接着做',['a'])
  await until(()=>f.calls.length===n+1)
  assert.equal((await stopped()).length,0)
  f.calls[n].finish('b 再看一眼',['b'])
  await until(()=>f.calls.length===n+2)
})

test('a name in the prose hands a first answer back but never keeps members talking',async t=>{
  const f = await fixture(t)
  await f.send('都看看',['a','b'])
  await until(()=>f.calls.length===2)
  f.calls[0].finish('@'+(f.calls[0].binding.member_id==='a'?'b':'a')+' 说得对')
  f.calls[1].finish('@'+(f.calls[1].binding.member_id==='a'?'b':'a')+' 也说得对')
  await until(async()=> (await f.snapshot()).length===3)
  await sleep(130)
  assert.equal(f.calls.length,2)
  await f.send('换一件事',['a'])
  await until(()=>f.calls.length===3)
  f.calls[2].finish('请核对',['b'])
  await until(()=>f.calls.length===4)
  f.calls[3].finish('@a 核完了')
  await until(()=>f.calls.length===5)
  assert.equal(f.calls[4].binding.member_id,'a')
  f.calls[4].finish('@b 谢谢')
  await until(async()=> (await f.snapshot()).length===7)
  await sleep(130)
  assert.equal(f.calls.length,5)
})

test('members know each other: platform, state and their own words, kept over a restart',async t=>{
  const f = await fixture(t)
  await f.send('你好',['a'])
  await until(()=>f.calls.length===1)
  const first = f.calls[0].input
  assert.equal(first.introduce,true)
  assert.deepEqual(first.members[0],{member_id:'a',display_name:first.members[0].display_name})
  assert.equal(first.members[1].platform,'Codex')
  assert.equal(first.members[1].state,'free')
  assert.ok(!('quota_left_percent' in first.members[1]))
  assert.equal(first.members[1].may,'改文件和联网要先问用户')
  await f.send('你也来',['b'])
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.members[0].state,'busy')
  f.calls[0].finish('你好',[],{about_me:'  擅长查资料\n和看图 '})
  f.calls[1].finish('好',[],{about_me:'长'.repeat(81)})
  await until(async()=> (await f.view()).members.every(m=>m.state==='ready'))
  await f.restart()
  await f.send('再来',['a','b'])
  await until(()=>f.calls.length===4)
  const b = f.calls.slice(2).find(c=>c.binding.member_id==='b').input
  const a = f.calls.slice(2).find(c=>c.binding.member_id==='a').input
  assert.equal(b.members[0].says_of_itself,'擅长查资料 和看图')
  assert.equal(b.introduce,true)
  assert.equal('introduce' in a,false)
  assert.equal((await f.view()).members.find(m=>m.member_id==='a').about,'擅长查资料 和看图')
})

test('being busy in a private chat is not shown to other members',()=>{
  const who=(member_id,space_id,status)=>({status,binding:{member_id,space_id}})
  const sessions=new Map([[1,who('b','lobby','ready')],[2,who('b','direct-b','busy')]])
  const dispatch={sessions,get:()=>null,members:()=>[{member_id:'b',display_name:'b',tier:'limited',state:'ready',platform:'codex'}]}
  const seen=allowed=>Team.prototype.roster.call({ledger:{dispatch,allowed},left:()=>null,about:()=>null},'lobby','a')[0].state
  assert.equal(seen(space=>space==='lobby'),'free')
  assert.equal(seen(()=>true),'busy')
})

test('quota left follows the tightest window and stays out when unknown or past its reset',()=>{
  const left = rows => Team.prototype.left.call({ledger:{preferences:{quotas:new Map([['codex',{rows}]])}}},'codex')
  const soon = new Date(Date.now()+60000).toISOString(), past = new Date(Date.now()-60000).toISOString()
  assert.equal(left([{used_percent:97.6,resets_at:soon},{used_percent:40,resets_at:soon}]),2)
  assert.equal(left([{used_percent:100,resets_at:past},{used_percent:40,resets_at:soon}]),60)
  assert.equal(left([{used_percent:null,resets_at:null}]),null)
  assert.equal(left(undefined),null)
})

test('busy delivery persists across restart, unknown is never retried, settlement drains the queue',async t=>{
  const f = await fixture(t)
  await f.send('正在忙',['a'])
  await until(()=>f.calls.length===1)
  await f.send('稍后处理',['a'],'queued')
  assert.ok((await f.send('稍后处理',['a'],'queued')).deduplicated)
  await f.restart()
  await sleep(130)
  assert.equal(f.calls.length,1)
  assert.equal((await f.snapshot())[1].deliveries[0].state,'queued')
  await f.command({type:'control',action:'settle',attempt_id:f.calls[0].attempt})
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.messages[0].text,'稍后处理')
  f.calls[1].finish()
  await until(async()=> (await f.view()).members[0].state==='ready')
  await f.restart()
  await sleep(120)
  assert.equal(f.calls.length,2)
})

test('private space requires separate binding and changed policy blocks old queued material',async t=>{
  const f = await fixture(t)
  const {space} = await f.req('',{peer_id:'a'})
  f.bindings.push({...f.bindings[0],space_id:space.space_id,session_ref:'separate'})
  await f.restart()
  await f.send('私人消息',[],randomUUID(),space.space_id)
  await until(()=>f.calls.length===1)
  assert.equal(f.calls[0].binding.session_ref,'separate')
  assert.equal(f.calls[0].input.first_look,undefined)
  assert.equal(f.calls[0].input.messages[0].mode,'full')
  f.calls[0].finish('私人答复')
  await until(async()=> (await f.req('/'+space.space_id+'/snapshot')).messages.length===2)
  assert.equal((await f.snapshot()).length,0)
  await f.send('旧授权',['a'])
  f.bindings[0].policy_rev++
  await f.restart()
  await until(async()=> (await f.snapshot())[0].deliveries[0].state==='blocked')
  assert.equal(f.calls.length,1)
})

test('tier changes are member scoped, observe refuses, limited asks and full logs auto approval',async t=>{
  const f = await fixture(t)
  const mode = tier=>f.command({type:'permission.mode',space_id:'lobby',member_id:'a',binding_rev:1,policy_rev:1,tier})
  await mode('observe')
  assert.deepEqual((await f.view()).members.map(m=>m.tier),['observe','limited'])
  await f.send('请检查',['a'])
  await until(()=>f.calls.length===1)
  const ask = kind => f.calls[0].cb.permission({toolCall:{toolCallId:'test',kind,title:'合成操作'},
    options:[{kind:'allow_once',optionId:'y'},{kind:'reject_once',optionId:'n'}]})
  assert.equal(await ask('read'),'y')
  assert.equal(await ask('execute'),'n')
  assert.equal(f.notices.length,0)
  await mode('limited')
  const pending = ask('execute')
  assert.equal(f.notices.at(-1).type,'permission.request')
  await mode('full')
  assert.equal(await pending,null)
  assert.equal(await ask('execute'),'y')
})

test('trusted edits require all paths to resolve within the working folder',t=>{
  const root = mkdtempSync(join(tmpdir(),'pivoom-trust-'))
  t.after(()=>rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const cwd = join(root,'work')
  mkdirSync(cwd)
  symlinkSync(root,join(cwd,'link'),'junction')
  const inspect = (kind,...paths)=>decide('trusted',cwd,{kind,locations:paths.map(path=>({path}))})
  assert.equal(inspect('edit','new.txt'),'allow')
  assert.equal(inspect('create',join(cwd,'new.txt')),'allow')
  for(const kind of ['move','delete','execute','fetch','unknown']) assert.equal(inspect(kind,'new.txt'),'ask')
  for(const path of ['../outside','link/outside',join(root,'outside'),'missing/file']) {
    assert.equal(inspect('edit','ok',path),'ask')
  }
  assert.equal(inspect('edit'),'ask')
})
test('busy member drains queued work automatically and a free peer takes duty',async t=>{
  const f = await fixture(t,[{space_id:'lobby',client_request_id:'work',kind:'request'}])
  await f.send('正在处理',['a'])
  await until(()=>f.calls.length===1)
  await f.send('排队',['a'])
  await f.send('谁来看看',[],'work')
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].binding.member_id,'b')
  assert.equal(f.calls[1].input.messages.at(-1).mode,'duty')
  f.calls[0].finish()
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].binding.member_id,'a')
  assert.equal(f.calls[2].input.messages[0].text,'排队')
})
test('unmentioned conversation permits multiple participants, silence and quoted continuation without duty',async t=>{
  const f = await fixture(t)
  const {message} = await f.send('大家今天怎么样')
  assert.deepEqual(message.deliveries.map(d=>d.mode),['full','summary'])
  await until(()=>f.calls.length===1)
  f.calls[0].finish('我想接着聊')
  await until(()=>f.calls.length===2)
  f.calls[1].finish()
  await until(async()=> (await f.view()).members.every(m=>m.state==='ready'))
  const reply = (await f.snapshot()).at(-1)
  const next = await f.req('/lobby/messages',{client_request_id:'continue',body:'后来呢',reply_to_message_id:reply.message_id})
  assert.deepEqual(next.message.deliveries.map(d=>d.wake),['quoted',null])
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].binding.member_id,'a')
  assert.equal(f.calls[2].input.messages.at(-1).mode,'summary')
  assert.equal(f.calls[2].input.first_look,undefined)
})

test('owner and mention each get full text once, participants only see a summary',async t=>{
  const f = await fixture(t,['solo','both','repeat'].map(client_request_id=>({
    space_id:'lobby',client_request_id,kind:'request',owner_id:'a',
  })))
  const first = await f.send('项目进展',[],'solo')
  assert.deepEqual(first.message.deliveries.map(d=>d.wake),['owner',null])
  const both = await f.send('请补充',['b'],'both')
  assert.deepEqual(both.message.deliveries.map(d=>d.mode),['full','full'])
  const repeat = await f.send('请核对',['a'],'repeat')
  assert.deepEqual(repeat.message.deliveries.map(d=>d.wake),['mention',null])
})
test('all online members busy: queue one duty batch, keep others passive and quote the source on reply',async t=>{
  const f = await fixture(t)
  await f.send('先各自处理',['a','b'])
  await until(()=>f.calls.length===2)
  const {message} = await f.send('聊聊近况',[],'busy-chat')
  const duty = message.deliveries.filter(d=>d.mode==='duty')
  assert.equal(duty.length,1)
  assert.equal(duty[0].state,'queued')
  assert.equal(duty[0].wake,'conversation')
  assert.equal(duty[0].attempt_id,null)
  const other = message.deliveries.find(d=>d.mode==='summary')
  assert.equal(other.wake,null)
  assert.equal((await f.send('聊聊近况',[],'busy-chat')).deduplicated,true)
  f.calls.find(c=>c.binding.member_id===other.member_id).finish()
  await sleep(140)
  assert.equal(f.calls.length,2)
  f.calls.find(c=>c.binding.member_id===duty[0].member_id).finish()
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].binding.member_id,duty[0].member_id)
  f.calls[2].finish('近况很好')
  await until(async()=> (await f.snapshot()).length===3)
  assert.equal((await f.snapshot()).at(-1).reply_to_message_id,message.message_id)
})

test('exclude unavailable members from busy duty and leave deliveries empty when nobody is usable',async t=>{
  const f = await fixture(t)
  await f.send('各自处理',['a','b'])
  await until(()=>f.calls.length===2)
  f.calls[0].cb.lost()
  const pending = await f.send('都在忙吗')
  assert.deepEqual(pending.message.deliveries.filter(d=>d.mode==='duty').map(d=>d.member_id),['b'])
  f.calls[1].cb.lost()
  const offline = await f.send('先留一条')
  assert.deepEqual(offline.message.deliveries,[])
  assert.ok((await f.req('/../attention')).items.some(i=>i.reason==='no_live_member'&&i.message_id===offline.message.message_id))
  assert.equal((await f.snapshot()).at(-1).body,'先留一条')
})
test('conversation follows a single busy recipient and the active source before an idle bystander',async t=>{
  for (const ids of [['a'],['a','b']]) {
    const f = await fixture(t,[],ids)
    const { message } = await f.send('第一句',['a'])
    await until(()=>f.calls.length===1)
    const extra = await f.send('还有一句')
    const quoted = await f.req('/lobby/messages',{client_request_id:'quoted',body:'补充',reply_to_message_id:message.message_id})
    for(const m of [extra.message,quoted.message]) {
      assert.deepEqual(m.deliveries.filter(d=>d.wake).map(d=>[d.member_id,d.wake]),[['a','conversation']])
    }
    await sleep(120)
    assert.equal(f.calls.length,1)
    f.calls[0].finish('收到')
    await until(()=>f.calls.length===2)
    assert.equal(f.calls[1].binding.member_id,'a')
    assert.deepEqual(f.calls[1].input.messages.map(m=>m.text),['还有一句','补充'])
  }
})

test('paused member receives only new queued messages after restart and explicit resume',async t=>{
  const f = await fixture(t,[],['a'])
  await f.send('停下这一件')
  await until(()=>f.calls.length===1)
  const attempt_id = f.calls[0].attempt
  await f.command({type:'control',action:'stop_now',attempt_id})
  f.calls[0].finish()
  await until(async()=> (await f.view()).members[0].state==='paused')
  const queued = await f.send('恢复后看这个')
  assert.equal(queued.message.deliveries[0].wake,'conversation')
  assert.equal(queued.message.deliveries[0].state,'queued')
  await f.restart()
  await sleep(120)
  assert.equal(f.calls.length,1)
  await f.command({type:'control',action:'resume',attempt_id})
  await until(()=>f.calls.length===2)
  assert.deepEqual(f.calls[1].input.messages.map(m=>m.text),['恢复后看这个'])
  assert.notEqual(f.calls[1].attempt,attempt_id)
})

test('reply mentions match the longest roster name before Chinese prose, even with empty structured mentions',async t=>{
  const names = {a:'甲',b:'乙',c:'乙方',d:'Bob',e:'Bob2'}
  const f = await fixture(t,[],Object.keys(names), b=>({...b,display_name:names[b.member_id]}))
  await f.send('开始',['a'])
  await until(()=>f.calls.length===1)
  f.calls[0].finish('请@乙方确认，@Bob2你看，@Bob_1 @Bob3 @BobX @b_extra')
  await until(()=>f.calls.length===3)
  assert.deepEqual(f.calls.slice(1).map(c=>c.binding.member_id),['c','e'])
  assert.deepEqual((await f.snapshot()).at(-1).mentioned_member_ids,['c','e'])
})

test('an expired configured mention persists with no grant, no delivery and no fallback invitation',async t=>{
  const f = await fixture(t,[],['a','b'],b=>b.member_id==='b'?{...b,expires_at:new Date(0).toISOString()}:b)
  const {message} = await f.send('这条保留',['b'],'expired')
  assert.equal(message.status,'posted')
  assert.deepEqual(message.mentioned_member_ids,['b'])
  assert.ok(!message.deliveries.some(d=>d.member_id==='b'||d.wake))
  assert.ok((await f.send('这条保留',['b'],'expired')).deduplicated)
  await assert.rejects(f.send('未知成员',['unknown']),/not_found/)
  assert.equal((await f.snapshot()).length,1)
  assert.equal((await f.view()).members.find(m=>m.member_id==='b').reason,'expired')
  await sleep(130)
  assert.equal(f.calls.length,0)
})

const setTier = (f,tier) => f.command({type:'permission.mode',space_id:'lobby',member_id:'b',
  binding_rev:1,policy_rev:1,tier})

test('Codex waits for idle and fresh verification on tier change, including a change during reload',async t=>{
  const loads=[]
  const gate=Promise.withResolvers()
  const f=await fixture(t,[],['b'],undefined,tier=>{
    const result={status:'verified',applied_tier:tier}
    loads.push(tier)
    return tier==='full' ? gate.promise.then(()=>result) : result
  })
  await f.send('first',['b'])
  await until(()=>f.calls.length===1)
  await setTier(f,'full')
  const busy=(await f.view()).binding
  assert.equal(busy.tier_pending,true)
  assert.equal(busy.native_permissions.applied_tier,'limited')
  assert.deepEqual(loads,['limited'])
  assert.equal(await f.calls[0].cb.permission({toolCall:{toolCallId:'1',kind:'execute',title:'test'},
    options:[{kind:'allow_once',optionId:'yes'}]}),null)
  await f.send('second',['b'])
  f.calls[0].finish()
  await until(()=>loads.length===2)
  assert.equal((await f.view()).binding.state,'loading')
  await setTier(f,'observe')
  await sleep(120)
  assert.equal(f.calls.length,1)
  gate.resolve()
  await until(()=>f.calls.length===2)
  assert.deepEqual(loads,['limited','full','observe'])
  const active=(await f.view()).binding
  assert.equal(active.native_permissions.applied_tier,'observe')
  assert.equal(active.tier_pending,false)
  f.calls[1].finish()
  await until(async()=> (await f.view()).binding.state==='ready')
  await setTier(f,'trusted')
  await until(async()=> (await f.view()).binding.native_permissions?.applied_tier==='trusted')
  await f.restart()
  assert.equal((await f.view()).binding.native_permissions.applied_tier,'trusted')
})

test('a wrong Codex permission readback prevents dispatch and keeps actual values visible',async t=>{
  const f=await fixture(t,[],['b'],undefined,tier=>tier==='limited'
    ? {status:'mismatch',sandbox:'danger-full-access',applied_tier:null}
    : {status:'verified',applied_tier:tier})
  const m=(await f.view()).binding
  assert.equal(m.state,'unavailable')
  assert.equal(m.reason,'native_permission_mismatch')
  assert.equal(m.native_permissions.sandbox,'danger-full-access')
  await f.send('blocked',['b'])
  await sleep(120)
  assert.equal(f.calls.length,0)
  await setTier(f,'observe')
  await until(async()=> (await f.view()).binding.state==='ready')
})

test('Codex permission selection comes from the trusted command and expires on a policy revision',async t=>{
  const f=await fixture(t,[],['b'],b=>({...b,tier:'full'}))
  assert.equal((await f.view()).binding.native_permissions.applied_tier,'limited')
  await setTier(f,'full')
  await until(async()=> (await f.view()).binding.native_permissions?.applied_tier==='full')
  await f.restart()
  assert.equal((await f.view()).binding.native_permissions.applied_tier,'full')
  f.bindings[0].policy_rev++
  await f.restart()
  assert.equal((await f.view()).binding.native_permissions.applied_tier,'limited')
  await f.send('test',['b'])
  await until(()=>f.calls.length===1)
  const {cb,attempt}=f.calls[0]
  cb.permissionHook(attempt,true)
  assert.equal((await f.view()).attempts[0].reason,'permission_hook_waiting')
  cb.lost()
  cb.permissionHook(attempt,true)
  assert.equal((await f.view()).attempts[0].approval_reason,null)
  await f.restart()
  assert.equal((await f.view()).attempts[0].reason,'outcome_unconfirmed')
})

const trip = { kind:'choice', question:'周六  去哪\u200b？', options:[{label:'海边',note:'远一点'},'爬山'], recommended:0 }

test('a question stays with the user until answered by a quoted message, dismissed or settled by the member',async t=>{
  const f = await fixture(t,[],['a'])
  const matters = async()=> (await f.req('/../attention')).items.filter(i=>i.kind==='question')
  const turn = async(body,extra,quote) => {
    const n = f.calls.length
    const sent = (await f.req('/lobby/messages',{body,mentioned_member_ids:['a'],client_request_id:randomUUID(),...(quote?{reply_to_message_id:quote}:{})})).message
    await until(()=>f.calls.length===n+1)
    const call = f.calls[n]
    call.finish('答 '+body,[],extra)
    await until(async()=> (await f.snapshot()).some(m=>m.body==='答 '+body))
    return { sent, call, reply:(await f.snapshot()).find(m=>m.body==='答 '+body) }
  }
  const { reply } = await turn('一',{ask:trip})
  assert.deepEqual(reply.ask,{kind:'choice',question:'周六 去哪？',options:[{label:'海边',note:'远一点'},{label:'爬山',note:''}],
    recommended:0,state:'open',answer_message_id:null})
  const [item] = await matters()
  assert.deepEqual([item.reason,item.question,item.message_id,item.member_id],['choice','周六 去哪？',reply.message_id,'a'])
  await f.restart()
  assert.equal((await matters()).length,1)

  // Words without a quote leave it open, and the member is reminded. The same question is not opened twice.
  const again = await turn('二',{ask:trip})
  assert.deepEqual(again.call.input.waiting_for_user,['周六 去哪？'])
  assert.equal(again.reply.ask,undefined)
  assert.equal((await matters()).length,1)
  const answered = await turn('就按「海边」来',{ask:{kind:'review',question:'路线行吗'}},reply.message_id)
  assert.equal(answered.call.input.waiting_for_user,undefined)
  const old = (await f.snapshot()).find(m=>m.message_id===reply.message_id)
  assert.deepEqual([old.ask.state,old.ask.answer_message_id],['answered',answered.sent.message_id])
  assert.deepEqual((await matters()).map(i=>i.reason),['review'])
  await turn('三',{ask_done:true})
  assert.equal((await matters()).length,0)

  const last = await turn('四',{ask:{kind:'question',question:'几个人'}})
  const calls = f.calls.length
  const path = '/lobby/messages/'+last.reply.message_id+'/dismiss'
  assert.equal((await f.req(path,{})).message.ask.state,'dismissed')
  assert.equal((await f.req(path,{})).message.ask.state,'dismissed')
  await assert.rejects(f.req('/lobby/messages/'+last.sent.message_id+'/dismiss',{}),/not_found/)
  await sleep(150)
  assert.equal(f.calls.length,calls)
  assert.equal((await matters()).length,0)
})

test('what cannot be shown as it is never becomes a question',()=>{
  assert.equal(question({...trip,options:['一']}),null)
  assert.equal(question({...trip,options:['同','同']}),null)
  assert.equal(question({...trip,options:['a','b','c','d','e','f','g']}),null)
  assert.equal(question({...trip,options:['a','password: x']}),null)
  assert.equal(question({...trip,question:' '}),null)
  assert.equal(question({...trip,kind:'approve'}),null)
  assert.equal(question({...trip,recommended:5}).recommended,null)
  assert.deepEqual(question({kind:'review',question:'看看',options:['a']}).options,[])
  for (const value of [null,[],'x',1]) assert.equal(question(value),null)
})

test('a sleep gap does not consume a platform timeout and overdue batches restart gradually',async t=>{
  let now=0,timedOut=false
  const cancel=awakeTimeout(()=>{timedOut=true},25,()=>now)
  now=10000
  await sleep(45)
  assert.equal(timedOut,false)
  now+=30
  await until(()=>timedOut)
  cancel()
  const f=await fixture(t)
  const real=Date.now
  await f.send('before suspension',['a','b'])
  t.mock.method(Date,'now',()=>real()+60000)
  await until(()=>f.calls.length>0)
  assert.equal(f.calls.length,1)
  await until(()=>f.calls.length===2)
  f.calls.forEach(c=>c.finish())
})

test('withdraw wins before claim, including summary and replay after restart',async t=>{
  const f=await fixture(t)
  const data={body:'never send',mentioned_member_ids:['a'],client_request_id:'withdraw-one'}
  const {message}=await f.req('/lobby/messages',data)
  assert.deepEqual(message.deliveries.map(d=>d.mode),['full','summary'])
  const path='/lobby/messages/'+message.message_id+'/withdraw'
  assert.equal((await f.req(path,{})).withdrawn,true)
  await f.restart()
  assert.equal((await f.req(path,{})).deduplicated,true)
  await f.req('/lobby/messages',data,'message_withdrawn')
  await f.req('/lobby/messages',{...data,body:'other'},'request_conflict')
  assert.deepEqual(await f.snapshot(),[])
  await f.send('next',['a','b'])
  await until(()=>f.calls.length===2)
  for (const call of f.calls) {
    assert.deepEqual(call.input.messages.map(m=>m.text),['next'])
    call.finish()
  }
})

test('withdraw loses once even one recipient claims, including after completion',async t=>{
  const f=await fixture(t)
  const {message}=await f.send('keep',['a'])
  const path='/lobby/messages/'+message.message_id+'/withdraw'
  await until(()=>f.calls.length===1)
  await f.req(path,{},'already_started')
  f.calls[0].finish('reply')
  await until(async()=> (await f.snapshot()).length===2)
  await f.req(path,{},'already_started')
  await f.req('/lobby/messages/'+(await f.snapshot())[1].message_id+'/withdraw',{},'not_found')
})

const works=async f=>(await f.req('/lobby/work')).items
test('claims: only the first contender continues, handoff needs acceptance, former owner cannot verify',async t=>{
  const f=await fixture(t,[],['a','b','c'])
  const {message}=await f.send('一起核对合同',['a','b'])
  await until(()=>f.calls.length===2)
  const a=f.calls.find(c=>c.binding.member_id==='a')
  const b=f.calls.find(c=>c.binding.member_id==='b')
  const request={kind:'claim',work:{message_id:message.message_id,title:'核对合同',progress:'核对原件'}}
  a.finish('',[],request)
  await until(()=>f.calls.length===3)
  b.finish('',[],request)
  await until(async()=> (await f.view()).attempts.some(r=>r.reason==='claim_declined'))
  const claim=f.calls[2].input.claimed
  assert.equal(claim.owner_id,'a')
  assert.equal((await works(f)).length,1)
  assert.equal((await f.snapshot()).length,1)
  const work={work_id:claim.work_id}
  f.calls[2].finish('请接手',[],{work:{...work,action:'transfer',to:'b'}})
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].binding.member_id,'b')
  assert.equal(f.calls[3].input.work[0].offered_to,'b')
  assert.equal((await works(f))[0].owner_id,'a')
  f.calls[3].finish('我接',[],{work:{...work,action:'accept'}})
  await until(async()=> (await works(f))[0]?.generation===2)
  await f.send('结果呢',['b'])
  await until(()=>f.calls.length===5)
  f.calls[4].finish('交付结果',['a','c'],{work:{...work,action:'done'}})
  await until(()=>f.calls.length===7)
  const review={...work,action:'verify',checks:'金额和日期',evidence:'两份原件',findings:'日期一致，金额相同'}
  f.calls.slice(5).find(c=>c.binding.member_id==='a').finish('我参加过',[],{work:review})
  await until(async()=> (await f.snapshot()).some(m=>m.body==='我参加过'))
  assert.equal((await works(f))[0].state,'done')
  f.calls.slice(5).find(c=>c.binding.member_id==='c').finish('已对照',[],{work:review})
  await until(async()=> (await works(f))[0].state==='verified')
  await f.restart()
  const [done]=await works(f)
  assert.equal(done.review.reviewer,'c')
  assert.equal(done.owner_id,'b')
  const wb=(await f.req('/../workbench')).works[0]
  assert.equal(wb.origin.message_id,message.message_id)
  assert.equal(wb.verification.by_member_id,'c')
  assert.equal(wb.state,'verified')
  assert.equal(f.calls.length,7)
})

test('claims: distinct lines, operator takeover fences late completion and scope survives restart',async t=>{
  const f=await fixture(t)
  const {message}=await f.send('甲项目\n乙项目',['a','b'])
  await until(()=>f.calls.length===2)
  for (const [i,c] of f.calls.slice().entries()) c.finish('',[],{kind:'claim',work:{message_id:message.message_id,part:i+1}})
  await until(()=>f.calls.length===4)
  assert.equal((await works(f)).length,2)
  const a=f.calls.slice(2).find(c=>c.binding.member_id==='a')
  const {work_id,generation}=a.input.claimed
  const cmd={type:'work.control',space_id:'lobby',work_id,generation,action:'assign',owner_id:'b'}
  await f.command(cmd)
  await assert.rejects(f.command(cmd),/work_conflict/)
  a.finish('迟到结果',[],{work:{work_id,action:'done'}})
  await until(async()=> (await f.snapshot()).some(m=>m.body==='迟到结果'))
  const target=(await works(f)).find(w=>w.work_id===work_id)
  assert.equal(target.state,'working')
  assert.equal(target.owner_id,'b')
  assert.equal(target.generation,2)
})

test('claims: ask one idle member once, remind after ten minutes, never redeliver after restart',async t=>{
  let at=Date.now()
  const f=await fixture(t,[],['a','b'],undefined,undefined,{workInterval:35,workClock:()=>at})
  const {message}=await f.send('需要人帮忙')
  await until(()=>f.calls.length===1)
  f.calls[0].finish()
  await until(()=>f.calls.length===2)
  f.calls[1].finish()
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].input.messages.at(-1).author,'枢间')
  f.calls[2].finish()
  await until(async()=> (await f.view()).members.every(m=>m.state==='ready'))
  const attention=async()=> (await f.req('/../attention')).items.filter(i=>i.reason==='work_unclaimed')
  assert.equal((await attention()).length,0)
  at+=610000
  assert.equal((await attention()).length,1)
  await f.restart()
  await sleep(170)
  assert.equal(f.calls.length,3)
  assert.equal((await attention()).length,1)
})

test('claims: one nudge for a stalled owner, no bare approval and no access across spaces',async t=>{
  let at=Date.now()
  const f=await fixture(t,[],['a','b'],undefined,undefined,{workInterval:40,workClock:()=>at})
  await f.send('先准备一下',['a'])
  await until(()=>f.calls.length===1)
  f.calls[0].finish('在做',[],{work:{action:'progress',title:'整理',progress:'检查中'}})
  await until(async()=> (await works(f)).length===1)
  at+=610000
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].binding.member_id,'a')
  const {work_id}=f.calls[1].input.work[0]
  f.calls[1].finish('准备好了',['b'],{work:{work_id,action:'done'}})
  await until(()=>f.calls.length===3)
  f.calls[2].finish('没问题',[],{work:{work_id,action:'verify',checks:'OK',evidence:'OK',findings:'没问题'}})
  await until(async()=> (await f.view()).members.every(m=>m.state==='ready'))
  at+=610000
  await sleep(110)
  assert.equal(f.calls.length,3)
  assert.equal((await works(f))[0].state,'done')
  await f.req('/not-here/work',null,'not_found')
})

test('claims: an owned matter stops after six wakes per member even across handoffs',async t=>{
  const f=await fixture(t)
  await f.send('逐个核对',['a'])
  let id
  for (let n=0;n<2*ROUNDS;n++) {
    await until(()=>f.calls.length===n+1)
    const c=f.calls[n],actor=c.binding.member_id
    const other=actor==='a'?'b':'a'
    if (n) id=c.input.work[0].work_id
    const work={work_id:id,action:['transfer','accept','help'][n%3],to:other}
    c.finish('步骤'+n,[other],{work})
  }
  await until(async()=> (await f.req('/../attention')).items.some(i=>i.reason==='teamwork_limit'))
  assert.equal(f.calls.length,2*ROUNDS)
  assert.equal((await works(f))[0].generation,5)
})

test('first look: one reader, then the whole question and answer, with no assignment or double wake',async t=>{
  const f=await fixture(t)
  const question='要求'.repeat(80)+'题尾', answer='核对'.repeat(80)+'答尾'
  const {message}=await f.send(question)
  assert.deepEqual(message.deliveries.map(d=>d.wake),['conversation',null])
  await until(()=>f.calls.length===1)
  const a=f.calls[0]
  assert.equal(a.input.first_look.role,'first')
  assert.equal(a.input.messages[0].text,question)
  assert.equal((await works(f)).length,0)
  await f.send('插入点名',['b'])
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.first_look,undefined)
  assert.deepEqual(f.calls[1].input.messages.map(m=>m.text),['插入点名'])
  f.calls[1].finish()
  a.finish(answer,['b'])
  await until(()=>f.calls.length===3)
  const b=f.calls[2]
  assert.equal(b.input.first_look.role,'follow')
  assert.equal(b.input.first_look.outcome,'replied')
  assert.deepEqual(b.input.messages.map(m=>m.text),[question,answer])
  b.finish('补充核验')
  await until(async()=> (await f.snapshot()).length===4)
  await sleep(120)
  assert.equal(f.calls.length,3)
  assert.equal((await f.snapshot()).at(-1).reply_to_message_id,message.message_id)
  assert.equal((await works(f)).length,0)
})

test('first look: silence releases peers, leadership rotates, failure does not strand a question',async t=>{
  const f=await fixture(t)
  await f.send('晚上好')
  await until(()=>f.calls.length===1)
  f.calls[0].finish()
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.first_look.outcome,'legitimate_silence')
  f.calls[1].finish('晚上好呀')
  await until(async()=> (await f.view()).members.every(m=>m.state==='ready'))
  await f.send('一起看看')
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].binding.member_id,'b')
  assert.equal(f.calls[2].input.first_look.role,'first')
  f.calls[2].cb.lost()
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].binding.member_id,'a')
  assert.notEqual(f.calls[3].input.first_look.outcome,'timeout')
})

test('first look: a claim releases the full plan before the owner finishes',async t=>{
  const f=await fixture(t)
  const {message}=await f.send('需要核对的原件'.repeat(20))
  await until(()=>f.calls.length===1)
  const progress='比较'.repeat(80)+'末尾也要看到'
  f.calls[0].finish('',[],{kind:'claim',work:{message_id:message.message_id,title:'核对并交清单',progress}})
  await until(()=>f.calls.length===3)
  const peer=f.calls.find(c=>c.binding.member_id==='b')
  assert.equal(peer.input.first_look.outcome,'claimed')
  assert.equal(peer.input.messages[0].text,message.body)
  assert.equal(peer.input.work[0].owner_id,'a')
  assert.equal(peer.input.work[0].progress,progress)
  assert.equal((await f.snapshot()).length,1)
})

test('first look: timeout, only same-root replies cause one prepublication review, silence is final',async t=>{
  const f=await fixture(t,[],['a','b','c'],undefined,undefined,{quiet:10,firstLookMs:180})
  const {message}=await f.send('比较宽度')
  await until(()=>f.calls.length===1)
  await until(()=>f.calls.length===3)
  const [a,b,c]=f.calls
  assert.equal(b.input.first_look.outcome,'timeout')
  const full='尺寸'.repeat(100)+'多一厘米'
  b.finish(full)
  await until(async()=> (await f.snapshot()).length===2)
  a.finish('我的原稿')
  await until(()=>f.calls.length===4)
  const review=f.calls[3]
  assert.equal(review.attempt,a.attempt)
  assert.deepEqual(review.input.review,{message_id:message.message_id,draft:'我的原稿'})
  assert.equal(review.input.messages[0].text,full)
  assert.equal((await f.snapshot()).length,2)
  c.finish('另一个草稿')
  await until(()=>f.calls.length===5)
  f.calls[4].finish('只补测量方法')
  await until(async()=> (await f.snapshot()).length===3)
  review.finish()
  await until(async()=> (await f.view()).members.every(m=>m.state==='ready'))
  assert.equal(f.calls.length,5)
  assert.deepEqual((await f.snapshot()).map(m=>m.body),[message.body,full,'只补测量方法'])
  assert.equal((await f.view()).attempts.find(t=>t.attempt_id===a.attempt).state,'legitimate_silence')
})

test('first look: a separate reply does not trigger review and a held delivery survives restart',async t=>{
  const f=await fixture(t)
  await f.send('第一条')
  await until(()=>f.calls.length===1)
  await f.send('另一件事',['b'])
  await until(()=>f.calls.length===2)
  f.calls[1].finish('只答另一件事')
  await until(async()=> (await f.snapshot()).length===3)
  f.calls[0].finish('只答第一条')
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].input.first_look.role,'follow')
  assert.equal((await f.snapshot()).at(-1).body,'只答第一条')
  f.calls[2].finish()
  await until(async()=> (await f.view()).members.every(m=>m.state==='ready'))
  await f.send('重启前的问题')
  await until(()=>f.calls.length===4)
  await f.restart()
  await until(()=>f.calls.length===5)
  assert.equal(f.calls[4].input.first_look.role,'follow')
  assert.equal(f.calls[4].input.messages.find(m=>m.wake).text,'重启前的问题')
  assert.notEqual(f.calls[3].binding.member_id,f.calls[4].binding.member_id)
})


test('first look: the reviewed draft may stand even when another reply arrived during review',async t=>{
  const f=await fixture(t,[],['a','b','c'],undefined,undefined,{quiet:10,firstLookMs:160})
  await f.send('核对')
  await until(()=>f.calls.length===3)
  const [a,b,c]=f.calls
  b.finish('第一份结果')
  await until(async()=> (await f.snapshot()).length===2)
  a.finish('保留原稿')
  await until(()=>f.calls.length===4)
  c.finish('另一份')
  await until(()=>f.calls.length===5)
  f.calls[4].finish('核对过了')
  await until(async()=> (await f.snapshot()).length===3)
  f.calls[3].finish('保留原稿')
  await until(async()=> (await f.snapshot()).length===4)
  assert.equal(f.calls.length,5)
  assert.equal((await f.snapshot()).at(-1).body,'保留原稿')
})

test('first look: choose by usable balance, leave broadcasts and named parallel replies alone',async t=>{
  t.mock.method(Team.prototype,'left',p=>p==='agy'?10:90)
  const f=await fixture(t,[{space_id:'lobby',client_request_id:'news',kind:'broadcast'}])
  const {message}=await f.send('公告',[],'news')
  assert.ok(message.deliveries.every(d=>d.wake===null))
  await f.send('两人各自回答',['a','b'])
  await until(()=>f.calls.length===2)
  assert.ok(f.calls.every(c=>!c.input.first_look))
  f.calls[0].finish('一')
  await until(async()=> (await f.snapshot()).length===3)
  f.calls[1].finish('二')
  await until(async()=> (await f.snapshot()).length===4)
  assert.equal(f.calls.length,2)
  await f.send('没人点名')
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].binding.member_id,'b')
  assert.equal(f.calls[2].input.first_look.role,'first')
})

test('first look: losing the review never publishes or repeats the draft on restart',async t=>{
  const f=await fixture(t,[],['a','b'],undefined,undefined,{quiet:10,firstLookMs:160})
  await f.send('核对时间')
  await until(()=>f.calls.length===2)
  f.calls[1].finish('周一')
  await until(async()=> (await f.snapshot()).length===2)
  f.calls[0].finish('周二')
  await until(()=>f.calls.length===3)
  const review=f.calls[2]
  assert.equal(review.input.review.draft,'周二')
  review.cb.lost()
  await f.restart()
  await sleep(180)
  assert.equal(f.calls.length,3)
  assert.equal((await f.view()).attempts.find(r=>r.attempt_id===review.attempt).state,'unknown_outcome')
  assert.deepEqual((await f.snapshot()).map(m=>m.body),['核对时间','周一'])
})
