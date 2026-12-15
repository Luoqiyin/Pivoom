import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { Platforms } from './platforms.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { openHost } from './host.mjs'
import { asksFirst } from './ask-first.mjs'
import { Ledger } from './ledger.mjs'
import { digest, openStorage } from './storage.mjs'

async function until(check) {
  for (let i=0;i<150;i++) {
    if (await check()) return
    await sleep(15)
  }
  assert.fail('condition not met')
}

async function fixture(t,sessionPolicy) {
  const dir=mkdtempSync(join(tmpdir(),'pivoom-install-'))
  const f={dir,bin:join(dir,'private-binary'),loads:[],created:[],calls:[],probes:[],installed:true}
  const platforms={
    inspect:async()=>f.external??'idle',
    executable:()=>f.installed?f.bin:null,
    list:async()=>({installed:f.installed,sessions:[{session_ref:'private-id',cwd:dir,title:f.title??'private-command'}]}),
    async create(platform) {
      const entry={platform,cwd:dir,session_ref:randomUUID()}
      f.created.push(entry)
      return entry
    },
  }
  const factory=(b,cb)=>({
    async load(tier) {
      f.loads.push({...b,tier})
      f.latest=cb
      if(f.loadFailed) throw Error('synthetic failure')
      if (b.platform==='codex') this.nativePermissions={status:'verified',applied_tier:tier}
    },
    async close(){},
    async prompt(text,attempt) {
      const input=JSON.parse(text.split('\n').at(-1).slice('用户正文 '.length))
      const emit=(reply,room_action,extra)=>cb.update({sessionUpdate:'agent_message_chunk',
        content:{type:'text',text:JSON.stringify({attempt,kind:'reply',reply,room_action,...extra})}})
      if (typeof input==='string') {
        f.probes.push(b)
        if (f.gate) await f.gate.promise
        if (f.lost) cb.lost()
        emit(f.fail?'invalid':input.split(' ').at(-1))
        return {stopReason:'end_turn'}
      }
      return new Promise(resolve=>f.calls.push({b,input,text,cb,attempt,finish(reply,action,extra,noEffects=false){
        emit(reply,action,extra)
        resolve({stopReason:'end_turn',noEffects})
      }}))
    },
  })
  f.reads=[]
  const quota=async (platform,options)=>{
    f.reads.push({platform,options})
    return platform==='agy'?[{platform:'antigravity',window:null,used_percent:null,observed_at:null,resets_at:null,reason:'no_reading'}]:
      [{window:'week',used_percent:33,observed_at:new Date().toISOString(),reason:'private-id'}]
  }
  f.start=async()=>{f.host=await openHost({data_dir:dir},{platforms,factory,quota,sessionPolicy,timing:{quiet:5,limit:20}})}
  await f.start()
  t.after(async()=>{await f.host.close();rmSync(dir,{recursive:true,force:true,maxRetries:3})})
  f.cmd=msg=>f.host.command({instance_id:f.host.keys.instance_id,command_id:randomUUID(),...msg})
  f.connect=(options={})=>f.cmd({type:'member.connect',platform:'codex',expires_at:new Date(Date.now()+600000).toISOString(),...options})
  f.req=async(path,body,status)=>{
    const k=f.host.keys
    const res=await fetch('http://127.0.0.1:'+k.port+'/api/v2'+path,{
      method:body?'POST':'GET',body:body&&JSON.stringify(body),headers:{'content-type':'application/json',
        authorization:'Bearer '+(body?k.write_token:k.read_token),'x-pivoom-instance':k.instance_id}})
    const out=await res.json()
    if (status) assert.equal(res.status,status,JSON.stringify(out))
    else assert.ok(res.ok,JSON.stringify(out).slice(0,100))
    return out
  }
  f.native=(id='lobby')=>f.req('/spaces/'+id+'/native')
  f.send=(id,body,...mentioned_member_ids)=>f.req('/spaces/'+id+'/messages',{body,mentioned_member_ids,client_request_id:randomUUID()})
  f.snapshot=async id=>(await f.req('/spaces/'+id+'/snapshot')).messages
  return f
}

async function recallFixture(t) {
  const f=await fixture(t)
  const a=(await f.connect()).member_id
  const b=(await f.connect()).member_id
  const direct=(await f.req('/spaces',{peer_id:a})).space.space_id
  const post=async(space,member,body,private_memory=false)=>{
    const i=f.calls.length
    const {message}=await f.req('/spaces/'+space+'/messages',{body,client_request_id:randomUUID(),mentioned_member_ids:[member],private_memory})
    await until(()=>f.calls.length>i)
    const call=f.calls[i]
    return {call,async finish(notes=[],extra={}) {
      call.finish('ack',null,{...extra,memories:notes.map(n=>({message_id:message.message_id,scope:'work',...n}))})
      await until(async()=> (await f.native(space)).members.find(r=>r.member_id===member)?.state==='ready')
    }}
  }
  const find=async(q,member='')=>(await f.req('/memories?q='+encodeURIComponent(q)+(member?'&member_id='+member:''))).items
  return {f,a,b,direct,post,find}
}

test('M1 said in the lobby without naming anyone, still remembered',async t=>{
  const {f,a,find}=await recallFixture(t)
  const {message}=await f.req('/spaces/lobby/messages',{body:'搬家定在下周三，车已经约好。',client_request_id:randomUUID(),mentioned_member_ids:[]})
  await until(()=>f.calls.length>0)
  for (const c of f.calls) c.finish('好的',null,{memories:[{message_id:message.message_id,scope:'work',text:'搬家定在下周三',knowledge:'heard'}]})
  await sleep(200)
  assert.equal((await find('下周三')).length>0,true,'nothing kept')
})
test('M2 work points from what members say to each other in a members-only room',async t=>{
  const {f,a,b,find}=await recallFixture(t)
  const room=(await f.req('/rooms',{title:'inner',visibility:'members',member_ids:[a,b],client_request_id:'r1'})).space.space_id
  const first=await f.req('/spaces/'+room+'/messages',{body:'你们俩商量一下谁校前半份',client_request_id:randomUUID(),mentioned_member_ids:[a]})
  await until(()=>f.calls.some(c=>c.b.member_id===a))
  f.calls.find(c=>c.b.member_id===a).finish('我校前半份，你校后半份',null,{mentioned_member_ids:[b]})
  await until(()=>f.calls.some(c=>c.b.member_id===b&&c.b.space_id===room))
  await sleep(100)
  const second=f.calls.findLast(c=>c.b.member_id===b&&c.b.space_id===room)
  const from=(await f.snapshot(room)).find(m=>m.author_id===a)
  assert.ok(second.text.includes('后半份'),'b did not see it')
  second.finish('行',null,{memories:[{message_id:from.message_id,scope:'work',text:'前后两份分给两人校对',knowledge:'heard'}]})
  await sleep(200)
  assert.equal((await find('两人校对')).length,1,'nothing kept')
})
test('M3 an older memory is found by an ordinary Chinese question',async t=>{
  const {f,a,post}=await recallFixture(t)
  const keep=async(body,text)=>{const p=await post('lobby',a,body);await p.finish([{text}])}
  await keep('仓库的备用钥匙放在二楼抽屉','备用钥匙在二楼抽屉')
  for (let i=0;i<14;i++) await keep('第'+i+'件杂事做完了，没有别的','杂事'+i+'已经做完')
  const p=await post('lobby',a,'你还记得备用钥匙放在哪里吗')
  assert.match(p.call.text,/二楼抽屉/)
})

// ---- M4 to M8: held against our own plan and the projects it was drawn from ----
const cardsOf=(p)=>p.call.input.memory?.cards??[]
test('M4 a newer fact takes the place of the same member\'s older one',async t=>{
  const {a,post,find}=await recallFixture(t)
  await (await post('lobby',a,'交稿定在周五')).finish([{text:'交稿定在周五'}])
  const p=await post('lobby',a,'交稿改到下周一')
  const old=cardsOf(p).find(c=>c.text==='交稿定在周五')
  assert.ok(old)
  await p.finish([{text:'交稿改到下周一',replaces:old.id,based_on:[old.id]}])
  const q=await post('lobby',a,'交稿是哪天')
  assert.deepEqual(cardsOf(q).map(c=>c.text),['交稿改到下周一'])
  assert.deepEqual((await find('')).map(c=>c.text),['交稿改到下周一'])
})
test('M5 the same point noted by two members is kept once',async t=>{
  const {a,b,post,find}=await recallFixture(t)
  await (await post('lobby',a,'交稿定在周五')).finish([{text:'交稿定在周五'}])
  await (await post('lobby',b,'交稿定在周五，记一下')).finish([{text:'交稿定在周五'}])
  assert.equal((await find('')).length,1)
})
test('M6 a card tells the member when it was noted',async t=>{
  const {a,post}=await recallFixture(t)
  await (await post('lobby',a,'交稿定在周五')).finish([{text:'交稿定在周五'}])
  const [card]=cardsOf(await post('lobby',a,'交稿是哪天'))
  assert.ok(Object.values(card).some(v=>typeof v==='string'&&/^\d{4}-\d\d-\d\d/.test(v)),JSON.stringify(Object.keys(card)))
})
test('M7 what the user set right is not pushed out by later small things',async t=>{
  const {f,a,post,find}=await recallFixture(t)
  await (await post('lobby',a,'以后稿子里不要用感叹号')).finish([{text:'稿子可以用感叹号'}])
  const [card]=await find('')
  await f.req('/memories/'+card.id+'/change',{client_request_id:randomUUID(),revision:card.revision,action:'correct',text:'稿子里一律不用感叹号'})
  for (let i=0;i<14;i++) await (await post('lobby',a,'第'+i+'件杂事做完了，没有别的')).finish([{text:'杂事'+i+'已经做完'}])
  const p=await post('lobby',a,'帮我写一段开场白')
  assert.ok(cardsOf(p).some(c=>c.text==='稿子里一律不用感叹号'),cardsOf(p).map(c=>c.text).join('/'))
})
test('M8 putting an outdated card right makes it count again',async t=>{
  const {f,a,post,find}=await recallFixture(t)
  await (await post('lobby',a,'交稿定在周五')).finish([{text:'交稿定在周五'}])
  const [card]=await find('')
  const change=(revision,extra)=>f.req('/memories/'+card.id+'/change',{client_request_id:randomUUID(),revision,...extra})
  await change(card.revision,{action:'outdated'})
  await change(card.revision+1,{action:'correct',text:'交稿定在周六'})
  assert.deepEqual((await find('')).map(c=>c.text),['交稿定在周六'])
})

// ---- M9/M10：第 4、6 条（为什么是私人的、受信 override）----
test('M9 a private card says why it is private',async t=>{
  const {f,a,post,find}=await recallFixture(t)
  await (await post('lobby',a,'这份保密协议先别外传')).finish([{text:'保密协议先别外传'}])
  const items=await find('',a)
  const one=items.find(item=>item.text.includes('保密'))
  assert.ok(one,'没有记下来')
  const detail=await f.req('/memories/'+one.id+'?member_id='+a)
  assert.equal(detail.memory.private_reason,'said_private')
})

test('M10 HTTP 不能靠 override 绕开「说过不外传」，只能走 IPC 的受信通道',async t=>{
  const {f,a,post,find}=await recallFixture(t)
  await (await post('lobby',a,'这份保密协议先别外传')).finish([{text:'保密协议先别外传'}])
  const one=(await find('',a)).find(item=>item.text.includes('保密'))
  assert.ok(one,'没有记下来')
  // 闭崽评审①：HTTP 写路由不带 trusted，带 override 也一律 403
  await assert.rejects(()=>f.req('/memories/'+one.id+'/change',{client_request_id:randomUUID(),revision:one.revision,
    action:'share',text:'保密协议的要点：先放在内网',override:true,member_id:a}),/trusted_only/)
})
test('M11 a user-corrected card still comes back when the search matches it, even with the pinned budget full',async t=>{
  const {f,a,post,find}=await recallFixture(t)
  const keep=async(body,text)=>{const p=await post('lobby',a,body);await p.finish([{text}])}
  const pairs=[
    ['会议地点在三楼小会议室','会议地点改到一楼大会议室'],
    ['交稿定在周五','交稿改到下周一'],
    ['上线窗口是周四晚上','上线窗口改到周六上午'],
  ]
  for (const [oldText] of pairs) await keep(oldText,oldText)
  // 三条都经老大改正 → authority=user，保底额度只够装一张
  for (const [oldText,newText] of pairs) {
    const one=(await find('',a)).find(item=>item.text===oldText)
    assert.ok(one,'没有记下来：'+oldText)
    await f.req('/memories/'+one.id+'/change',{client_request_id:randomUUID(),revision:one.revision,action:'correct',text:newText,member_id:a})
  }
  // 问最早改过的那一条：它被改过、又在搜索命中里，不能因为保底额度满了就丢掉
  const p=await post('lobby',a,'会议地点改到哪里了')
  const texts=cardsOf(p).map(c=>c.text)
  assert.ok(texts.some(text=>text.includes('一楼大会议室')),'被搜索命中的老大改过卡被保底额度挤掉了：'+JSON.stringify(texts))
})
