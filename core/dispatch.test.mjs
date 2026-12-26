import { awakeTimeout } from './awake.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { Turns } from './turns.mjs'
import { openHost } from './host.mts'
import { Dispatch } from './dispatch.mjs'
import { decide } from './permissions.mjs'
import { question } from './questions.mjs'
import { LONGEST, ROUNDS, Team } from './team.mjs'

async function until(check) {
  // Keep the assertion on the resulting state, but do not turn scheduler
  // latency during a whole-suite run into a timing failure.
  for (let i=0;i<600;i++) {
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
      const input = JSON.parse(text.split('\n').at(-1).replace(/^(?:用户正文|User content) /,''))
      return new Promise(resolve => calls.push({ binding, cb, input, attempt, text,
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
    firstLookLog:()=>{
      const db=new DatabaseSync(join(root,'core.sqlite'),{readOnly:true})
      try {
        return db.prepare("SELECT * FROM receipts WHERE kind LIKE 'first-look.%' ORDER BY seq")
          .all().map(r=>({...r,detail:JSON.parse(r.detail)}))
      } finally { db.close() }
    },
    snapshot:async()=> (await req('/lobby/snapshot')).messages,
    restart:async()=>{await host.close(); await start()} }
}

test('one mention, coalescing, delayed summary and simultaneous mentions are per recipient',async t=>{
  // The wait people get, so that two messages in a row count as such on a busy computer too.
  const f = await fixture(t,[],undefined,undefined,undefined,{quiet:2000,limit:3000})
  assert.equal((await f.view()).members.length,2)
  const first = await f.send('长'.repeat(120)+'末尾',['a'],'one')
  assert.equal(first.message.status,'posted')
  assert.deepEqual(first.message.deliveries.map(d=>d.mode),['full','summary'])
  const sent=Date.now()
  await f.send('第二条',['a'])
  const gap=Date.now()-sent
  await until(()=>f.calls.length===1)
  const a = f.calls[0]
  assert.equal(a.input.messages.length,2,'the second message took '+gap+' ms')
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
  // The wait people get, so that two messages in a row are one batch on a busy computer too.
  const f = await fixture(t,['r1','r2','r3'].map(client_request_id=>({space_id:'lobby',kind:'request',client_request_id})),
    undefined,undefined,undefined,{quiet:2000,limit:3000})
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
  await sleep(2100)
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

  // Asked on purpose a second time, the answer comes back again; the thanks for it still go no further.
  await f.send('来回两轮',['a'])
  await until(()=>f.calls.length===6)
  f.calls[5].finish('第一轮',['b'])
  await until(()=>f.calls.length===7)
  f.calls[6].finish('@a 第一轮答完')
  await until(()=>f.calls.length===8)
  f.calls[7].finish('第二轮',['b'])
  await until(()=>f.calls.length===9)
  f.calls[8].finish('@a 第二轮答完')
  await until(()=>f.calls.length===10)
  assert.equal(f.calls[9].binding.member_id,'a')
  f.calls[9].finish('@b 都收到了')
  await until(async()=> (await f.snapshot()).length===13)
  await sleep(130)
  assert.equal(f.calls.length,10)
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

test('restart folds queued explicit instructions into one continuation and drains the queue',async t=>{
  const f = await fixture(t)
  await f.send('正在忙',['a'])
  await until(()=>f.calls.length===1)
  await f.send('稍后处理',['a'],'queued')
  assert.ok((await f.send('稍后处理',['a'],'queued')).deduplicated)
  await f.restart()
  await until(()=>f.calls.length===2)
  assert.deepEqual(f.calls[1].input.messages.map(m=>m.text),['正在忙','稍后处理'])
  assert.equal(f.calls[1].input.resume.automatic,false)
  assert.equal(f.calls[1].input.resume.previous_attempt,f.calls[0].attempt)
  f.calls[1].finish()
  await until(async()=> (await f.view()).members[0].state==='ready')
  await f.restart()
  await sleep(120)
  assert.equal(f.calls.length,2)
})

test('private space requires separate binding and changed policy blocks old queued material',async t=>{
  // The restart has to come before the last message is handed out, also on a busy machine.
  const f = await fixture(t,[],undefined,undefined,undefined,{quiet:1000,limit:2000})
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
test('what piled up while a member was busy is one turn, not one turn each',async t=>{
  const f = await fixture(t)
  await f.send('正在处理',['a'])
  await until(()=>f.calls.length===1)
  for (const text of ['第一条','第二条','不用做第一条了']) {
    await f.send(text,['a'])
    await sleep(250) // each is past its own wait, so each has a batch of its own
  }
  f.calls[0].finish('做好了')
  await until(()=>f.calls.length===2)
  assert.deepEqual(f.calls[1].input.messages.filter(m=>m.wake).map(m=>m.text),['第一条','第二条','不用做第一条了'])
  f.calls[1].finish('都看到了')
  await until(async()=> (await f.snapshot()).filter(m=>m.author_id==='a').length===2)
  await sleep(300)
  assert.equal(f.calls.length,2)
  const sent=(await f.snapshot()).filter(m=>m.author_id!=='a')
  assert.deepEqual(sent.map(m=>m.deliveries.find(d=>d.member_id==='a').state),['replied','replied','replied','replied'])
})

test('a check, a first look and a second call of Pivoom’s each keep a turn of their own',()=>{
  const db={prepare:()=>({get:id=>id==='hub'?{}:undefined})}
  const row=(batch,author_id='user',due_ms=0)=>({batch,author_id,due_ms,wake:'mention'})
  const rows=[row('1'),row('2','hub'),row('review-3','hub'),row('look-4'),row('5','hub'),row('6'),row('7','user',Date.now()+60000),{batch:null,author_id:'user'}]
  const taken=(from)=>[...Dispatch.prototype.together.call({db},rows.slice(from),rows[from])]
  assert.deepEqual(taken(0),['1','2','6'])
  assert.deepEqual(taken(1),['2','6'])
  assert.deepEqual(taken(2),['review-3'])
  assert.deepEqual(taken(3),['look-4'])
  assert.deepEqual(taken(4),['5','6'])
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
  assert.equal(f.calls[2].input.messages.at(-1).mode,'full','an answer to its own words comes whole, pictures too')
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
    // The two follow-ups are separate HTTP writes. Keep the batching window
    // well above one request's scheduling latency so both must share a batch;
    // the longer pause below still lets any wrongly targeted bystander fire.
    const timing={quiet:1000,limit:2000}
    const f = await fixture(t,[],ids,undefined,undefined,timing)
    const { message } = await f.send('第一句',['a'])
    await until(()=>f.calls.length===1)
    const extra = await f.send('还有一句')
    const quoted = await f.req('/lobby/messages',{client_request_id:'quoted',body:'补充',reply_to_message_id:message.message_id})
    for(const m of [extra.message,quoted.message]) {
      assert.deepEqual(m.deliveries.filter(d=>d.wake).map(d=>[d.member_id,d.wake]),[['a','conversation']])
    }
    await sleep(timing.quiet+150)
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
  // The clock has to jump before the message goes out, on a busy computer too.
  const f=await fixture(t,[],['a','b'],b=>b,undefined,{quiet:1500,limit:1500})
  const real=Date.now, at=[], push=f.calls.push
  f.calls.push=function(...call) { at.push(real()); return push.apply(this,call) }
  await f.send('before suspension',['a','b'])
  t.mock.method(Date,'now',()=>real()+60000)
  await until(()=>f.calls.length===2)
  assert.ok(at[1]-at[0]>=300,'one after the other, '+(at[1]-at[0])+' ms apart')
  f.calls.forEach(c=>c.finish())
})

test('withdraw wins before claim, including summary and replay after restart',async t=>{
  // The withdrawal has to arrive before the message goes out, on a busy computer too.
  const f=await fixture(t,[],['a','b'],b=>b,undefined,{quiet:1500,limit:1500})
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
test('the board shows what one member is asked to do, taken on or not, for as long as it is at it',async t=>{
  const f=await fixture(t,[],['a','b'])
  const board=()=>f.req('/../workbench')
  const {message}=await f.send('换个头像\n要蓝色的',['a'])
  await until(()=>f.calls.length===1)
  const [turn]=(await board()).running
  assert.deepEqual([turn.member_id,turn.space_id,turn.message_id],['a','lobby',message.message_id])
  assert.match(turn.title,/^换个头像/)
  f.calls[0].finish('',[],{kind:'claim',work:{message_id:message.message_id,title:'换头像'}})
  await until(()=>f.calls.length===2)
  const taken=await board()
  assert.deepEqual([taken.running.length,taken.works[0].title,taken.works[0].state],[0,'换头像','active'],'once taken on it is there as work, not twice')
  await f.send('几点了',['b'])
  await until(()=>f.calls.length===3)
  assert.deepEqual((await board()).running.map(r=>r.member_id),['b'])
  f.calls[2].finish('六点')
  await until(async()=> (await board()).running.length===0)
})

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
  // The second one is told who has it and goes on in the same turn, once; claiming again ends it.
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].binding.member_id,'b')
  assert.equal(f.calls[3].attempt,b.attempt)
  assert.equal(f.calls[3].input.claim_not_taken[0].owner_id,'a')
  f.calls[3].finish('',[],request)
  await until(async()=> (await f.view()).attempts.some(r=>r.reason==='claim_declined'))
  const claim=f.calls[2].input.claimed
  assert.equal(claim.owner_id,'a')
  assert.equal((await works(f)).length,1)
  assert.equal((await f.snapshot()).length,1)
  const work={work_id:claim.work_id}
  f.calls[2].finish('请接手',[],{work:{...work,action:'transfer',to:'b'}})
  await until(()=>f.calls.length===5)
  assert.equal(f.calls[4].binding.member_id,'b')
  assert.equal(f.calls[4].input.work[0].offered_to,'b')
  assert.equal((await works(f))[0].owner_id,'a')
  f.calls[4].finish('我接',[],{work:{...work,action:'accept'}})
  await until(async()=> (await works(f))[0]?.generation===2)
  await f.send('结果呢',['b'])
  await until(()=>f.calls.length===6)
  f.calls[5].finish('交付结果',['a','c'],{work:{...work,action:'done',items:[{id:1,mark:'do',evidence:'合同原件第1页'}]}})
  await until(()=>f.calls.length===8)
  const review={...work,action:'verify',reviews:[{id:1,status:'checked',checks:'金额和日期',evidence:'两份原件',findings:'日期一致，金额相同'}]}
  f.calls.slice(6).find(c=>c.binding.member_id==='a').finish('我参加过',[],{work:review})
  await until(async()=> (await f.snapshot()).some(m=>m.body==='我参加过'))
  assert.equal((await works(f))[0].state,'done')
  f.calls.slice(6).find(c=>c.binding.member_id==='c').finish('已对照',[],{work:review})
  await until(async()=> (await works(f))[0].state==='verified')
  await f.restart()
  const [done]=await works(f)
  assert.equal(done.review.reviewer,'c')
  assert.equal(done.owner_id,'b')
  const wb=(await f.req('/../workbench')).works[0]
  assert.equal(wb.origin.message_id,message.message_id)
  assert.equal(wb.verification.by_member_id,'c')
  assert.equal(wb.state,'verified')
  assert.equal(f.calls.length,8)
})

test('claims: a part passed on by a member needs no claim; one who claims it anyway still does it in the same turn',async t=>{
  const f=await fixture(t)
  const {message}=await f.send('做一份双语说明',['a'])
  await until(()=>f.calls.length===1)
  f.calls[0].finish('',[],{kind:'claim',work:{message_id:message.message_id,title:'双语说明'}})
  await until(()=>f.calls.length===2)
  f.calls[1].finish('请译成英文',['b'],{work:{work_id:f.calls[1].input.claimed.work_id,action:'progress',progress:'中文写好了'}})
  await until(()=>f.calls.length===3)
  const asked=f.calls[2]
  assert.equal(asked.binding.member_id,'b')
  asked.finish('',[],{kind:'claim',work:{title:'英文部分'}})
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].attempt,asked.attempt)
  assert.equal(f.calls[3].input.claim_not_taken[0].title,'双语说明')
  f.calls[3].finish('译好了',[],{work:{work_id:asked.input.work[0].work_id,action:'help'}})
  await until(async()=> (await f.snapshot()).some(m=>m.body==='译好了'))
  assert.ok(!(await f.view()).attempts.some(r=>r.reason==='claim_declined'))
  const [work]=await works(f)
  assert.equal(work.owner_id,'a')
  assert.ok(work.participants.includes('b'),'and counts as having helped')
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
  // Stored as a code for the user's screen; the member reads it in words.
  assert.equal(f.calls[2].input.messages.at(-1).text,'这件事还无人认领，你能接吗？')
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
  assert.equal(f.calls[1].input.messages.at(-1).text,'请更新进度，说明是否需要帮助。')
  f.calls[1].finish('准备好了',['b'],{work:{work_id,action:'done',items:[{id:1,mark:'do',evidence:'附件第1页'}]}})
  await until(()=>f.calls.length===3)
  f.calls[2].finish('没问题',[],{work:{work_id,action:'verify',reviews:[{id:1,status:'checked',checks:'OK',evidence:'OK',findings:'没问题'}]}})
  await until(()=>f.calls.length===4)
  assert.equal((await works(f))[0].state,'done')
  assert.equal(f.calls[3].binding.member_id,'b')
  assert.equal(f.calls[3].input.work[0].checking.round,1)
  f.calls[3].finish('逐条核对完成',[],{work:{work_id,action:'verify',reviews:[{id:1,status:'checked',checks:'逐行比对附件',evidence:'附件第1页',findings:'内容和原件一致'}]}})
  await until(async()=> (await works(f))[0].state==='verified')
  at+=610000
  await sleep(110)
  assert.equal(f.calls.length,4)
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
  // As the notice says: the user says something, and they go on with one another.
  await f.send('接着做',['a'])
  await until(()=>f.calls.length===2*ROUNDS+1)
  f.calls.at(-1).finish('好',['b'],{work:{work_id:id,action:'help',to:'b'}})
  await until(()=>f.calls.length===2*ROUNDS+2)
  assert.equal(f.calls.at(-1).binding.member_id,'b')
})

test('claims: a long matter that moves on is not cut off, and still ends somewhere',async t=>{
  const f=await fixture(t,[],['a','b'],b=>b,undefined,{quiet:5,limit:10})
  await f.send('一章一章写',['a'])
  let id
  const stopped=async()=>(await f.req('/../attention')).items.some(i=>i.reason==='teamwork_limit')
  for (let n=0;;n++) {
    await until(async()=>f.calls.length>n || await stopped())
    if (f.calls.length===n) break
    assert.ok(n<=2*LONGEST,'no end')
    const c=f.calls[n],actor=c.binding.member_id
    if (n) id=c.input.work[0].work_id
    c.finish('第'+n+'句',[actor==='a'?'b':'a'],{work:actor==='a'?{work_id:id,action:'progress',title:'写书',progress:'写到第'+n+'章'}:{work_id:id,action:'help',to:'a'}})
  }
  assert.ok(f.calls.length>4*ROUNDS,'went on past the short limit: '+f.calls.length)
})

test('first look: log first publication once across duplicate submission, a second answer and restart',async t=>{
  const f=await fixture(t)
  const {message}=await f.send('原题不入日志',[],'once')
  await f.send('原题不入日志',[],'once')
  await until(()=>f.calls.length===1)
  f.calls[0].finish('首答不入日志')
  await until(()=>f.calls.length===2)
  f.calls[1].finish('补充不入日志')
  await until(async()=> (await f.snapshot()).length===3)
  await f.restart()
  const rows=f.firstLookLog()
  assert.deepEqual(rows.map(r=>r.kind),['first-look.selected','first-look.first-reply','first-look.released'])
  assert.ok(rows.every(r=>r.space_id==='lobby' && r.subject_id===message.message_id && r.detail.leader==='a'))
  assert.equal(rows[1].detail.reply_message_id,(await f.snapshot())[1].message_id)
  assert.equal(rows[2].detail.released,1)
  assert.equal(rows[2].detail.outcome,'replied')
  assert.doesNotMatch(JSON.stringify(rows),/不入日志/)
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
  assert.deepEqual(f.firstLookLog().map(r=>r.kind),['first-look.selected','first-look.released'])
})

test('first look: timeout, only same-root replies cause one prepublication review, silence is final',async t=>{
  const f=await fixture(t,[],['a','b','c'],undefined,undefined,{quiet:10,firstLookMs:180})
  const {message}=await f.send('比较宽度')
  // On a busy machine the deadline can pass before the first look is seen here.
  await until(()=>f.calls.length>=1)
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
  const rows=f.firstLookLog()
  assert.deepEqual(rows.map(r=>r.kind),['first-look.selected','first-look.timeout','first-look.released','first-look.first-reply'])
  assert.equal(rows[1].detail.deadline_ms,rows[0].detail.deadline_ms)
  assert.equal(rows[2].detail.released,2)
  assert.equal(rows[3].detail.member_id,b.binding.member_id)
  assert.equal(rows[3].detail.attempt_id,b.attempt)
  assert.doesNotMatch(JSON.stringify(rows),/比较宽度|尺寸|原稿/)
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
  // The one who was stopped is called again right after, so both calls can arrive between two looks.
  const {member_id}=f.calls[3].binding
  await until(()=>f.calls.length===6)
  const [other,again]=[f.calls.slice(4).find(c=>c.binding.member_id!==member_id),f.calls.slice(4).find(c=>c.binding.member_id===member_id)]
  assert.equal(other.input.first_look.role,'follow')
  for (const c of [other,again]) assert.equal(c.input.messages.find(m=>m.wake).text,'重启前的问题')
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

test('launch: versioned requirements survive a user edit, partial delivery, issue return and independent verification',async t=>{
  const f=await fixture(t,[],['a','b'])
  await f.send('first\n\nsecond',['a'])
  await until(()=>f.calls.length===1)
  f.calls[0].finish('',[],{kind:'claim',work:{extra:['third']}})
  await until(()=>f.calls.length===2)
  const read=async()=> (await works(f))[0]
  const {work_id,generation,checklist}=await read()
  assert.deepEqual(checklist.items.map(i=>i.source),['original','original','owner'])
  const add={type:'work.control',action:'add_item',text:'fourth',space_id:'lobby',work_id,generation}
  await f.command(add)
  await assert.rejects(f.command(add),/work_conflict/)
  const done=items=>({work:{work_id,action:'done',items}})
  f.calls[1].finish('stale',[],done([{id:1,mark:'na'}]))
  await until(async()=> (await f.snapshot()).some(m=>m.body==='stale'))
  assert.equal((await read()).checklist.items[0].mark,null)
  const ask=async()=>{
    const index=f.calls.length
    await f.send('report '+index,['a'])
    await until(()=>f.calls.length>index)
    return f.calls[index]
  }
  const a=await ask()
  a.finish('missing',[],done([{id:1,mark:'do',evidence:'first.txt'},{id:2,mark:'do'},{id:3,mark:'na'}]))
  await until(async()=> (await read()).state==='partial')
  const partial=(await f.req('/../workbench')).works[0]
  assert.equal(partial.state,'partial')
  assert.deepEqual(partial.delivery.missing,[{id:2,reason:'evidence_required'},{id:4,reason:'unmarked'}])
  for(const mark of ['na','skip']){
    const call=await ask()
    const count=f.calls.length
    call.finish('invalid '+mark,[],done([{id:4,mark}]))
    // Told once, in the same turn, which line is wrong. Wrong again, the words go out and nothing is recorded.
    await until(()=>f.calls.length>count)
    assert.deepEqual(f.calls[count].input.faults.map(x=>x.id),[4])
    f.calls[count].finish('invalid '+mark,[],done([{id:4,mark}]))
    await until(async()=> (await f.snapshot()).some(m=>m.body==='invalid '+mark))
    assert.equal((await read()).checklist.items[3].mark,null)
  }
  const complete=await ask()
  complete.finish('submitted',['b'],done([{id:2,mark:'do',evidence:'report v1'},{id:4,mark:'skip',reason:'requires access'}]))
  await until(()=>f.calls.at(-1).binding.member_id==='b')
  assert.equal((await read()).delivery.skipped,1)
  const review=(id,status)=>({id,status,checks:'compare line '+id,evidence:'output '+id,findings:'observed line '+id})
  const verify=reviews=>({work:{work_id,action:'verify',reviews}})
  f.calls.at(-1).finish('change line two',[],verify([review(1,'checked'),review(2,'issue')]))
  await until(()=>f.calls.at(-1).binding.member_id==='a')
  const returned=await read()
  assert.equal(returned.state,'working')
  assert.equal(returned.checklist.items[0].review.status,'checked')
  f.calls.at(-1).finish('corrected',['b'],done([{id:2,mark:'do',evidence:'report v2'}]))
  await until(()=>f.calls.at(-1).binding.member_id==='b')
  f.calls.at(-1).finish('check later',[],verify([review(2,'checked'),review(3,'checked'),review(4,'unable')]))
  await until(async()=> (await read()).checklist.items[3].review?.status==='unable')
  assert.equal((await read()).state,'done')
  await f.send('finish review',['b'])
  await until(()=>f.calls.at(-1).input.messages.at(-1).text==='finish review')
  f.calls.at(-1).finish('checked all',[],verify([review(4,'checked')]))
  await until(async()=> (await read()).state==='verified')
  await f.restart()
  assert.equal((await read()).checklist.items[3].reason,'requires access')
  assert.ok((await read()).costs.every(c=>c.status==='unknown'&&c.tokens===null))
})

test('language: live switch localizes system reminders by receipt and leaves identical user text alone',async t=>{
  let at=Date.now()
  const f=await fixture(t,[],['a','b'],undefined,undefined,{workInterval:40,workClock:()=>at})
  await f.send('Prepare report',['a'])
  await until(()=>f.calls.length===1)
  assert.match(f.calls[0].text,/^枢间正式答复协议/)
  f.calls[0].finish('Started',[],{work:{action:'progress',title:'Report'}})
  await until(async()=> (await works(f)).length===1)
  await f.command({type:'language.set',language:'en'})
  at+=610000
  await until(()=>f.calls.length===2)
  const reminder=f.calls[1]
  assert.match(reminder.text,/^Pivoom reply protocol/)
  assert.equal(reminder.input.messages.at(-1).author,'Pivoom')
  assert.equal(reminder.input.messages.at(-1).text,'Please report progress and say whether you need help.')
  assert.equal((await f.snapshot()).at(-1).body,'work.update')
  reminder.finish('Checking')
  await until(async()=> (await f.snapshot()).at(-1).body==='Checking')
  await f.send('work.update',['a'])
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].input.messages.at(-1).text,'work.update')
  f.calls[2].finish('Noted')
})

test('language: a second look uses the current instructions and keeps the draft verbatim',async t=>{
  const f=await fixture(t,[],['a','b'],undefined,undefined,{quiet:10,firstLookMs:160})
  await f.send('Review')
  await until(()=>f.calls.length===2)
  f.calls[1].finish('One finding')
  await until(async()=> (await f.snapshot()).length===2)
  await f.command({type:'language.set',language:'en'})
  f.calls[0].finish('原稿')
  await until(()=>f.calls.length===3)
  const check=f.calls[2]
  assert.doesNotMatch(check.text.split('\n').slice(0,-1).join('\n'),/\p{Script=Han}/u)
  assert.equal(check.input.review.draft,'原稿')
  check.finish('原稿')
  await until(async()=> (await f.snapshot()).length===3)
})

test('claims: four members discuss one delivery and a non-producing member can still check it',async t=>{
  const f=await fixture(t,[],['a','b','c','d'],undefined,undefined,{quiet:30,limit:80,workInterval:50})
  await f.send('准备一份说明',['a'])
  await until(()=>f.calls.length===1)
  f.calls[0].finish('大家说说想法',['b','c','d'],{work:{title:'说明草稿',action:'progress',progress:'讨论中'}})
  await until(()=>f.calls.length===4)
  for(const c of f.calls.slice(1))c.finish('建议短一些 '+c.binding.member_id)
  await until(async()=> (await f.snapshot()).filter(m=>m.body.startsWith('建议短一些')).length===3)
  const [item]=await works(f)
  assert.deepEqual(item.participants,['a'])
  await f.send('交说明草稿',['a'])
  await until(()=>f.calls.length===5)
  f.calls[4].finish('已写完',[],{work:{work_id:item.work_id,action:'done',items:[{id:1,mark:'do',evidence:'说明正文第一段'}]}})
  await until(()=>f.calls.length===6)
  const check=f.calls[5]
  assert.ok(['b','c','d'].includes(check.binding.member_id))
  assert.equal(check.input.work[0].checking.member_id,check.binding.member_id)
  check.finish('核对结束',[],{work:{work_id:item.work_id,action:'verify',reviews:[{id:1,status:'checked',checks:'对照要求',evidence:'说明第一段',findings:'已包含约定步骤'}]}})
  await until(async()=> (await works(f))[0].state==='verified')
})

test('an authorization that runs out just as a message goes out stops only that member',async t=>{
  const claim=Turns.prototype.claim
  t.after(()=>{Turns.prototype.claim=claim})
  let late=false
  Turns.prototype.claim=function(...args) {
    // The last look said ready; by the time the message is taken the time is up.
    if (this.binding.member_id==='a') { late=true; while(Date.now()<=Date.parse(this.binding.expires_at)); }
    return claim.apply(this,args)
  }
  const f=await fixture(t,[],['a','b'],b=>b.member_id==='a'?{...b,expires_at:new Date(Date.now()+6000).toISOString()}:b)
  await f.send('一起看',['a','b'])
  await until(()=>f.calls.some(call=>call.binding.member_id==='b'))
  assert.equal(late,true)
  f.calls.find(call=>call.binding.member_id==='b').finish('看过了')
  await until(async()=> (await f.snapshot()).some(m=>m.body==='看过了'))
  assert.ok(!f.calls.some(call=>call.binding.member_id==='a'))
  assert.equal((await f.view()).members.find(m=>m.member_id==='a').reason,'expired')
})
