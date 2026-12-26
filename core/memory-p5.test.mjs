import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { Platforms } from './platforms.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { openHost } from './host.mts'
import { asksFirst } from './ask-first.mjs'
import { Ledger } from './ledger.mjs'
import { digest, openStorage } from './storage.mts'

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
      this.call.finish('ack',null,{...extra,memories:notes.map(n=>({message_id:message.message_id,scope:'work',...n}))})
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
  // 评审①：HTTP 写路由不带 trusted，带 override 也一律 403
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
  // 三条都经用户改正 → authority=user，保底额度只够装一张
  for (const [oldText,newText] of pairs) {
    const one=(await find('',a)).find(item=>item.text===oldText)
    assert.ok(one,'没有记下来：'+oldText)
    await f.req('/memories/'+one.id+'/change',{client_request_id:randomUUID(),revision:one.revision,action:'correct',text:newText,member_id:a})
  }
  // 问最早改过的那一条：它被改过、又在搜索命中里，不能因为保底额度满了就丢掉
  const p=await post('lobby',a,'会议地点改到哪里了')
  const texts=cardsOf(p).map(c=>c.text)
  assert.ok(texts.some(text=>text.includes('一楼大会议室')),'被搜索命中的用户改过卡被保底额度挤掉了：'+JSON.stringify(texts))
})
// ---- M19–M22：成员换词查（A，保留并加强）；别称（B）已拆，换成“别称不再存在/旧别名被忽略”的回归 ----
async function lookupVia({f,post},who,q) {
  const {call}=await post('lobby',who,'查一下记录')
  const n=f.calls.length
  call.finish('',null,{kind:'recall',lookup:{q}})
  await until(()=>f.calls.length>n)
  const cards=f.calls[n].input.lookup.cards
  f.calls[n].finish('已查')
  await until(async()=> (await f.native('lobby')).members.find(m=>m.member_id===who)?.state==='ready')
  return cards
}
test('M19 lookup with several words finds a memory when no single word repeats the text',async t=>{
  const ctx=await recallFixture(t)
  const {a,post}=ctx
  await (await post('lobby',a,'仓库的备用钥匙放在二楼抽屉')).finish([{text:'备用钥匙在二楼抽屉'}])
  const cards=await lookupVia(ctx,a,'钥匙 仓库')
  assert.ok(cards.some(card=>card.text.includes('钥匙')),'多词没查回来：'+JSON.stringify(cards))
})
test('M20 lookup splits on commas/顿号, keeps at most five words of 2+ chars, and ranks more word hits before newer cards',async t=>{
  const ctx=await recallFixture(t)
  const {a,post}=ctx
  const keep=async text=>(await post('lobby',a,text)).finish([{text}])
  await keep('仓库备用钥匙放在二楼抽屉')
  await keep('仓库里堆着纸箱')
  await sleep(10)
  await keep('备用雨伞放在门边')
  await keep('独角兽玩偶放在床上')
  // 分隔符：顿号、逗号、空格。第六个词“独角兽”超上限，不该参与匹配。
  const cards=await lookupVia(ctx,a,'仓库、钥匙，备用 抽屉 二楼 独角兽')
  const texts=cards.map(card=>card.text)
  assert.equal(texts[0],'仓库备用钥匙放在二楼抽屉',JSON.stringify(texts))
  assert.ok(texts.includes('备用雨伞放在门边')&&texts.includes('仓库里堆着纸箱'),JSON.stringify(texts))
  assert.ok(texts.indexOf('备用雨伞放在门边')<texts.indexOf('仓库里堆着纸箱'),'同分没有按新旧排：'+JSON.stringify(texts))
  assert.ok(!texts.includes('独角兽玩偶放在床上'),'超过五个词的第六词参与了匹配：'+JSON.stringify(texts))
  // 一个字以下的词不参与；只剩单字时不命中。
  assert.deepEqual(await lookupVia(ctx,a,'的 了'),[])
})
test('M21 aliases are ignored on write and never returned or searchable (2-char, 3+ char or multi-word lookup)',async t=>{
  const ctx=await recallFixture(t)
  const {f,a,post,find}=ctx
  await (await post('lobby',a,'仓库的备用钥匙放在二楼抽屉')).finish([{text:'仓库的备用钥匙放在二楼抽屉',aliases:['门卡','紫藤小院']}])
  const [card]=await find('备用钥匙',a)
  assert.ok(card)
  assert.equal(Object.hasOwn(card,'aliases'),false,JSON.stringify(Object.keys(card)))
  const detail=await f.req('/memories/'+card.id+'?member_id='+a)
  assert.equal(Object.hasOwn(detail.memory,'aliases'),false,JSON.stringify(Object.keys(detail.memory)))
  // 两字 find 走 instr，三字以上 find 走 FTS；多词 lookup 走 search。旧别名三条路都不能命中。
  assert.deepEqual(await find('门卡',a),[])
  assert.deepEqual(await find('紫藤小院',a),[])
  assert.deepEqual(await lookupVia(ctx,a,'门卡'),[])
  assert.deepEqual(await lookupVia(ctx,a,'紫藤小院'),[])
  // 更正时再带 aliases 也不写入、不可查，还不影响按正文更正。
  await f.req('/memories/'+card.id+'/change',{client_request_id:randomUUID(),revision:card.revision,member_id:a,
    action:'correct',text:'仓库的备用钥匙放在一楼抽屉',aliases:['青藤别院']})
  const [fixed]=await find('备用钥匙',a)
  assert.equal(fixed.text,'仓库的备用钥匙放在一楼抽屉')
  assert.equal(Object.hasOwn(fixed,'aliases'),false)
  assert.deepEqual(await find('青藤别院',a),[])
  assert.deepEqual(await lookupVia(ctx,a,'青藤别院'),[])
  // 正文的凭据/私密词保护未拆：仍照旧整条不记。
  await (await post('lobby',a,'门禁卡补办好了')).finish([{text:'密码是123456'}])
  assert.deepEqual(await find('密码',a),[])
})
test('M22 a legacy database with an aliases column opens cleanly: old aliases are ignored, removed from FTS, and the table still takes writes',async t=>{
  const ctx=await recallFixture(t)
  const {f,a,post,find}=ctx
  const original='仓库的备用钥匙放在二楼抽屉'
  await (await post('lobby',a,original)).finish([{text:original}])
  const [old]=await find('备用钥匙',a)
  assert.ok(old)
  await f.host.close()
  // 模拟 4be98aa 留在地上的库：cards 多一个 aliases 列，里面存着别称；words 里也已经把别称的片段灌进去了。
  const raw=new DatabaseSync(join(f.dir,'memory','work.sqlite'))
  try {
    raw.exec("ALTER TABLE cards ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]'")
    const row=raw.prepare('SELECT rowid FROM cards WHERE id=?').get(old.id)
    assert.ok(row)
    raw.prepare('UPDATE cards SET aliases=? WHERE rowid=?').run(JSON.stringify(['门卡','紫藤小院']),row.rowid)
    raw.prepare('UPDATE words SET text=? WHERE rowid=?').run(original+' 门卡 紫藤小院 紫藤小 藤小院',row.rowid)
  } finally { raw.close() }
  await f.start()
  // 打开后旧别称不可查：4 字走 FTS（按正文重建索引）、2 字走 instr、多词走 search。
  assert.deepEqual(await find('紫藤小院',a),[])
  assert.deepEqual(await find('门卡',a),[])
  assert.deepEqual((await lookupVia(ctx,a,'紫藤小院')).map(c=>c.text),[])
  // 正文仍然可查，返回里没有 aliases 字段。
  const [reopened]=await find('备用钥匙',a)
  assert.equal(reopened?.text,original)
  assert.equal(Object.hasOwn(reopened,'aliases'),false)
  // 老表多一列仍能插入新卡、按正文更正（显式 12 列，不写 aliases）。
  const added='新钥匙挂在大厅前台'
  await (await post('lobby',a,added)).finish([{text:added}])
  assert.deepEqual((await find('新钥匙',a)).map(c=>c.text),[added])
  await f.req('/memories/'+reopened.id+'/change',{client_request_id:randomUUID(),revision:reopened.revision,member_id:a,
    action:'correct',text:'备用钥匙改放一楼抽屉'})
  assert.ok((await find('备用钥匙',a)).some(c=>c.text==='备用钥匙改放一楼抽屉'))
  assert.deepEqual(await find('紫藤小院',a),[])
})

const command=async run=>{ try { return {ok:await run()} } catch (error) { return {error:error.message} } }
test('deleting a room takes all of it, memories included, and leaves the rest as it was',async t=>{
  const {f,a,b,post,find}=await recallFixture(t)
  await (await post('lobby',a,'大厅里说的：周五交稿')).finish([{text:'交稿定在周五'}])
  const said=(await f.snapshot('lobby'))[0]
  const room=(await f.req('/rooms',{title:'银杏屋',summary:'荷叶简介',visibility:'members',member_ids:[a,b],client_request_id:randomUUID(),
    source:{space_id:'lobby',message_id:said.message_id}})).space.space_id
  const talk=await post(room,a,'把蓝鲸样张校完')
  assert.equal((await f.req('/spaces/'+room+'/removal')).removal.busy,true)
  const busy=(await f.req('/spaces/'+room+'/removal')).removal
  assert.equal((await command(()=>f.cmd({type:'room.delete',space_id:room,revision:busy.revision}))).error,'room_busy')
  const asked=(await f.snapshot(room))[0].message_id
  const calls=f.calls.length
  talk.call.finish('',null,{kind:'claim',work:{message_id:asked,title:'蓝鲸样张',progress:'开始'}})
  await until(()=>f.calls.length>calls)
  talk.call=f.calls[calls]
  talk.call.finish('ack',null,{memories:[{text:'蓝鲸样张归甲校对'},{text:'他怕蓝鲸图糊',scope:'social'}].map(n=>({message_id:asked,scope:'work',...n}))})
  const k=f.host.keys
  const put=await fetch('http://127.0.0.1:'+k.port+'/api/v2/spaces/'+room+'/attachments',{method:'POST',body:Buffer.from('蓝鲸附件'),
    headers:{authorization:'Bearer '+k.write_token,'x-pivoom-instance':k.instance_id,'x-attachment-name':'a.txt','content-type':'application/octet-stream'}})
  const {attachment}=await put.json()
  await f.req('/spaces/'+room+'/messages',{body:'这是附件',attachment_ids:[attachment.attachment_id],client_request_id:randomUUID(),mentioned_member_ids:[]})
  // Whoever is woken from here on has nothing to say.
  let calm=0
  await until(async()=>{
    for (const call of f.calls.filter(c=>c.b.space_id===room&&!c.over)) { call.over=true; call.finish('',null,{kind:'silence'}) }
    calm=(await f.req('/spaces/'+room+'/removal')).removal.busy?0:calm+1
    return calm>8
  })
  const inside=(await f.snapshot(room))[0]
  // One room opened from words said in the other.
  const next=(await f.req('/rooms',{title:'later',visibility:'members',member_ids:[a],client_request_id:randomUUID(),
    source:{space_id:room,message_id:inside.message_id}})).space.space_id
  const look=(await f.req('/spaces/'+room+'/removal')).removal
  assert.ok(look.works>=1)
  assert.deepEqual({...look,revision:0,works:0},{space_id:room,title:'银杏屋',revision:0,busy:false,messages:3,files:1,works:0,memories:2,board:0})
  assert.equal((await command(()=>f.cmd({type:'room.delete',space_id:room,revision:look.revision-1}))).error,'revision_conflict')
  assert.equal((await command(()=>f.cmd({type:'room.delete',space_id:'lobby',revision:1}))).error,'not_found')
  assert.equal((await command(()=>f.cmd({type:'room.delete',space_id:room,revision:look.revision}))).ok?.space_id,room)

  await f.req('/spaces/'+room+'/snapshot',undefined,404)
  assert.equal((await command(()=>f.cmd({type:'room.delete',space_id:room,revision:look.revision+1}))).error,'not_found')
  const {spaces}=await f.req('/spaces')
  assert.ok(!spaces.some(s=>s.space_id===room))
  assert.equal(spaces.find(s=>s.space_id===next).source,null)
  assert.deepEqual(await find('蓝鲸'),[])
  assert.deepEqual(await find('蓝鲸',a),[])
  assert.equal((await find('周五')).length,1,'the lobby keeps its own')
  assert.equal((await f.snapshot('lobby'))[0].body,said.body)
  // The members go on elsewhere; a deleted room's empty tombstone title must not corrupt session redaction.
  const afterDelete = await post('lobby', a, '接着做')
  afterDelete.call.finish('ack', null, { session_purpose: '记事' })
  await until(async () => (await f.req('/members/' + a + '/sessions?space_id=lobby')).sessions.some((s) => s.purpose === '记事'))

  // It opens again, and none of the words are left in any file.
  await f.host.close()
  for (const file of readdirSync(f.dir,{recursive:true}).filter(name=>name.endsWith('.sqlite'))) {
    const bytes=readFileSync(join(f.dir,file))
    for (const word of ['蓝鲸','银杏屋','荷叶简介']) assert.equal(bytes.includes(Buffer.from(word)),false,word+' is still in '+file)
  }
  await f.start()
  assert.ok(!(await f.req('/spaces')).spaces.some(s=>s.space_id===room))
})

test('a room can be closed to its members and opened to all again, by the shell only',async t=>{
  const {f,a,b,post}=await recallFixture(t)
  const {space}=await f.req('/rooms',{title:'r',visibility:'all',member_ids:[a],client_request_id:randomUUID()})
  await (await post(space.space_id,a,'房间里的一句')).finish()
  const now=async()=>(await f.req('/spaces')).spaces.find(s=>s.space_id===space.space_id)
  const offered=async()=>{
    const p=await post('lobby',b,'看看')
    const seen=p.call.input.room_options.some(o=>o.space_id===space.space_id)
    await p.finish()
    return seen
  }
  assert.equal(await offered(),true)
  await f.req('/spaces/'+space.space_id+'/edit',{revision:(await now()).revision,visibility:'members'},400)
  const before=await now()
  await f.cmd({type:'room.visibility',space_id:space.space_id,visibility:'members',revision:before.revision})
  assert.equal((await now()).visibility,'members')
  assert.equal((await now()).quiet,before.quiet)
  assert.equal(await offered(),false)
  assert.equal((await command(()=>f.cmd({type:'room.visibility',space_id:space.space_id,visibility:'all',revision:before.revision}))).error,'revision_conflict')
  await f.cmd({type:'room.visibility',space_id:space.space_id,visibility:'all',revision:(await now()).revision})
  assert.equal(await offered(),true)
  await f.req('/spaces/'+space.space_id+'/archive',{revision:(await now()).revision})
  assert.equal((await command(async()=>f.cmd({type:'room.visibility',space_id:space.space_id,visibility:'members',revision:(await now()).revision}))).error,'space_archived')
})
