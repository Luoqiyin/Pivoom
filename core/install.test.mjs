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
    list:async()=>({installed:f.installed,sessions:f.catalog??[{session_ref:'private-id',cwd:dir,title:f.title??'private-command'}]}),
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
      else this.nativePermissions={status:'reported',asks:'always'}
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

test('connection is private, single-use, verified, fenced on failure, replaceable and restartable',async t=>{
  const f=await fixture(t)
  f.installed=false
  await assert.rejects(f.connect(),/platform_unavailable/)
  await assert.rejects(f.connect({platform:'dsh'}),/unsupported_platform/)
  f.installed=true
  const discovery=await f.req('/platforms')
  assert.ok(!JSON.stringify(discovery).includes('private-'))
  assert.equal(discovery.platforms[0].can_chat,false)
  await f.req('/member.connect',{},404)
  const {ref}=discovery.platforms[0].sessions[0]
  f.lost=true
  await assert.rejects(f.connect(),/connection_lost/)
  await assert.rejects(f.connect({ref,exclusive:true}),/invalid_ref/)
  assert.equal((await f.native()).members.length,0)
  f.lost=false
  f.gate=Promise.withResolvers()
  const pending=f.connect()
  await until(()=>f.probes.length===2)
  await assert.rejects(f.connect(),/member_busy/)
  assert.equal((await f.native()).members.length,0)
  f.gate.resolve()
  const connected=await pending
  assert.equal(connected.state,'ready')
  const {member_id,binding_rev}=connected
  assert.equal((await f.req('/platforms')).platforms[0].can_chat,true)
  assert.ok(!JSON.stringify(await f.native()).includes('private-'))
  f.fail=true
  await assert.rejects(f.connect({member_id,binding_rev}),/roundtrip_failed/)
  assert.equal((await f.native()).binding.binding_rev,1)
  f.fail=false
  await f.send('lobby','first',member_id)
  await until(()=>f.calls.length===1)
  await assert.rejects(f.connect({member_id,binding_rev}),/member_busy/)
  f.calls[0].finish('done')
  await until(async()=> (await f.native()).binding.state==='ready')
  const chosen=(await f.req('/platforms')).platforms[0].sessions[0].ref
  await assert.rejects(f.connect({member_id,binding_rev,ref:chosen,exclusive:true}),/invalid_ref/)
  assert.equal((await f.connect({member_id,binding_rev})).binding_rev,2)
  await f.host.close()
  await f.start()
  assert.equal((await f.native()).binding.binding_rev,2)
  assert.equal((await f.native()).attempts[0].binding_rev,1)
  assert.deepEqual((await f.req('/platforms')).platforms[0].former_member_ids,[])
  await f.cmd({type:'member.disconnect',member_id,binding_rev:2})
  assert.equal((await f.native()).binding.reason,'not_connected')
  assert.equal((await f.snapshot('lobby')).length,2)
  await f.host.close()
  await f.start()
  assert.equal((await f.native()).binding.reason,'not_connected')
  assert.equal((await f.native()).attempts.length,1)
  // Asked back as the same member, not as another one of the same name.
  assert.deepEqual((await f.req('/platforms')).platforms.map(p=>p.former_member_ids),[[member_id],[],[],[]])
  assert.equal((await f.connect({member_id})).member_id,member_id)
  assert.deepEqual((await f.req('/platforms')).platforms[0].former_member_ids,[])
  assert.equal((await f.native()).members.length,1)
})

test('first room reuses lobby, concurrent work avoids its busy session and direct stays separate',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const create=async title=>(await f.req('/rooms',{title,member_ids:[m],client_request_id:randomUUID(),visibility:'members'})).space.space_id
  const a=await create('A'),b=await create('B')
  const direct=(await f.req('/spaces',{peer_id:m})).space.space_id
  assert.equal(f.created.length,1)
  await f.cmd({type:'permission.mode',member_id:m,space_id:'lobby',binding_rev:1,policy_rev:1,tier:'observe'})
  await f.send(a,'red-only',m)
  await until(()=>f.calls.length===1)
  await f.send(b,'blue-only',m)
  await f.send(direct,'direct-only')
  await until(()=>f.calls.length===3)
  assert.equal(new Set(f.calls.map(c=>c.b.session_ref)).size,3)
  for (const c of f.calls) {
    const expected=c.b.space_id===a?'red-only':c.b.space_id===b?'blue-only':'direct-only'
    assert.deepEqual(c.text.match(/(?:red|blue|direct)-only/g),[expected])
    const view=await f.native(c.b.space_id)
    assert.equal(view.binding.native_permissions.applied_tier,'observe')
    assert.equal(view.attempts[0].state,'submitted')
    c.finish('answer '+expected)
  }
  await until(async()=> (await f.snapshot(b)).length===2)
  assert.equal((await f.snapshot(b))[1].body,'answer blue-only')
  assert.equal((await f.snapshot(a))[1].body,'answer red-only')
  const rooms=(await f.req('/spaces')).spaces
  assert.ok(rooms.find(s=>s.space_id===a).activity)
  assert.equal(rooms.find(s=>s.space_id===direct).unread,1)
  await f.cmd({type:'permission.mode',member_id:m,space_id:'lobby',binding_rev:1,policy_rev:1,tier:'trusted'})
  await until(async()=> (await f.native(a)).binding.native_permissions?.applied_tier==='trusted')
  await f.host.close()
  await f.start()
  await f.send(a,'again',m)
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].b.session_ref,f.calls[0].b.session_ref)
  assert.equal(f.calls[0].b.session_ref,f.probes[0].session_ref)
  assert.equal(f.created.length,3)
  f.calls[3].finish('ok')
})

test('scoped room actions never approve privileges, with search, names and quota respecting boundaries',async t=>{
  const f=await fixture(t)
  const a=(await f.connect()).member_id
  const b=(await f.connect({platform:'agy'})).member_id
  const settings=await f.req('/settings')
  assert.equal(settings.settings.names.human,'我')
  assert.equal((await f.req('/settings',{names:{members:{[a]:'antigravity'}}},400)).error,'duplicate_name')
  await f.req('/settings',{names:{members:{[a]:'Ada'}},revision:settings.revision})
  await f.req('/settings',{revision:settings.revision,notify:{desktop:false}},409)
  assert.equal((await f.req('/settings',{notify:{rooms:'bad'}},400)).field,'notify.rooms')
  assert.ok((await f.req('/storage')).bytes>0)
  await f.req('/quota')
  const native=await f.native()
  assert.equal(native.members.find(m=>m.member_id===a).quota[0].used_percent,33)
  assert.ok(!JSON.stringify(native).includes('private-id'))
  assert.ok((await f.req('/attention')).items.some(i=>i.reason==='quota_unavailable'))
  async function act(member,action) {
    const i=f.calls.length
    await f.send('lobby','action',member)
    await until(()=>f.calls.length>i)
    f.calls[i].finish('done',action)
    await until(async()=> (await f.native()).members.every(m=>m.state==='ready'))
  }
  await act(a,{action:'create',title:'hidden',visibility:'members'})
  const room=(await f.req('/spaces')).spaces.find(s=>s.kind==='room').space_id
  await f.send(room,'purple text',a)
  await until(()=>f.calls.length===2)
  f.calls[1].finish('answer')
  await until(async()=> (await f.snapshot(room)).length===2)
  assert.equal((await f.req('/search?q=PURPLE')).messages.length,1)
  await act(a,{action:'permission.mode',tier:'full'})
  assert.equal((await f.native()).members.find(m=>m.member_id===a).tier,'limited')
  await act(a,{action:'invite',space_id:room,member_id:b})
  await act(b,{action:'join',space_id:room})
  assert.ok((await f.req('/spaces')).spaces.find(s=>s.space_id===room).member_ids.includes(b))
  await act(b,{action:'leave',space_id:room})
  await f.req('/settings',{names:{members:{[a]:null}}})
  assert.equal((await f.snapshot(room))[1].author_name,'Ada')
  await f.host.close()
  const store=openStorage(f.dir)
  try {
    const ledger=new Ledger(store.db)
    assert.equal(ledger.search({q:'purple'},b).messages.length,0)
    assert.equal(ledger.search({q:'purple'},a).messages.length,1)
    assert.throws(()=>ledger.search({space_id:room,q:'purple'},b),/not_found/)
    assert.equal(ledger.optionsFor(b).some(o=>o.space_id===room),false)
  } finally {store.close()}
})

test('two members in one private room, pause allows operator messages but suppresses member actions and quiet still shows approvals',async t=>{
  const f=await fixture(t)
  const a=(await f.connect()).member_id
  const b=(await f.connect()).member_id
  const members=(await f.native()).members
  assert.deepEqual(members.map(m=>m.default_name),['Codex','Codex·2'])
  const rename=await f.req('/settings',{names:{members:{[a]:'A'}}})
  assert.equal(rename.settings.names.members[a],'A')
  assert.equal((await f.req('/settings',{names:{members:{[a]:'Codex·2'}}},400)).error,'duplicate_name')
  const {space}=await f.req('/rooms',{client_request_id:'new',title:'test',visibility:'members',member_ids:[a]})
  const path='/spaces/'+space.space_id
  await f.req(path+'/invite',{member_id:b})
  const roster=(await f.native(space.space_id)).members
  assert.equal(roster.length,2)
  assert.ok(roster.every(m=>m.state==='ready'&&m.tier==='limited'&&m.binding===null))
  assert.equal(f.created.length,2)
  await f.req(path+'/pause',{})
  await f.send(space.space_id,'hello',a,b)
  await until(()=>f.calls.length===2)
  const [one,two]=f.calls
  assert.notEqual(one.b.session_ref,two.b.session_ref)
  assert.equal(one.input.messages[0].mode,'full')
  const question=one.cb.permission({toolCall:{toolCallId:'private',kind:'execute',title:'private-command'},
    options:[{kind:'allow_once',optionId:'yes'}]})
  const pending=(await f.req('/attention')).items.find(i=>i.kind==='approval')
  assert.equal(pending.space_id,space.space_id)
  await f.req(path+'/pause',{})
  one.finish('red',{action:'leave',space_id:space.space_id})
  two.finish('blue')
  assert.equal(await question,null)
  await until(async()=> (await f.snapshot(space.space_id)).length===3)
  const messages=await f.snapshot(space.space_id)
  assert.equal((await f.req(path+'/snapshot')).space.member_ids.length,2)
  await f.req(path+'/messages',{client_request_id:'quote',body:'quoted',reply_to_message_id:messages[1].message_id})
  await until(()=>f.calls.length>2)
  for (const call of f.calls.slice(2)) call.finish('ok')
  await until(async()=> (await f.native(space.space_id)).members.every(m=>m.state==='ready'))
  const before=f.calls.length
  await f.send(space.space_id,'ordinary')
  await until(()=>f.calls.length>before)
  for (const call of f.calls.slice(before)) call.finish('ok')
  await until(async()=> (await f.native(space.space_id)).members.every(m=>m.state==='ready'))
  const count=(await f.snapshot(space.space_id)).length
  await f.req(path+'/archive',{})
  await f.host.close()
  await f.start()
  assert.equal((await f.req(path+'/snapshot')).space.state,'archived')
  assert.equal((await f.req(path+'/reopen',{})).space.state,'paused')
  await f.req(path+'/resume',{})
  assert.equal((await f.snapshot(space.space_id)).length,count)
  assert.equal((await f.native()).members.find(m=>m.member_id===a).display_name,'A')
})

test('shutting down during the first probe cannot leave a partial registration',async t=>{
  const f=await fixture(t)
  f.gate=Promise.withResolvers()
  const probe=assert.rejects(f.connect(),/draining/)
  await until(()=>f.probes.length===1)
  await f.host.close()
  await probe
  f.gate.resolve()
  await f.start()
  assert.equal((await f.native()).members.length,0)
  assert.equal((await f.req('/spaces')).members.length,1)
})

test('platform discovery and new sessions use isolated protocol calls and return no native identifiers to HTTP',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'pivoom-protocol-'))
  const frames=[]
  const launch=(_,args,config)=>{
    assert.ok(config.windowsHide && !config.shell)
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
    child.stdin.on('finish',()=>{ child.stdout.end(); child.emit('close',0) })
    child.stdin.on('data',chunk=>{
      const {method,id,params}=JSON.parse(chunk)
      frames.push({method,params})
      if (id==null) return
      const item={id:'private-id',sessionId:'private-id',cwd:dir,title:'private-command',name:'private-command'}
      const last={...item,id:'private-id-2',sessionId:'private-id-2'}
      const result={
        initialize:{protocolVersion:1,agentCapabilities:{loadSession:true}},
        'session/list':params?.cursor?{sessions:[last]}:{sessions:[item],nextCursor:'next'},
        'thread/list':params?.cursor?{data:[last]}:{data:[{...item,status:{type:'active'}},item],nextCursor:'next'},
        'session/new':{sessionId:'new-agy'},'thread/start':{thread:{id:'new-codex'}},'thread/name/set':{},
      }[method]
      child.stdout.write(JSON.stringify({id,result})+'\n')
    })
    return child
  }
  const platforms=new Platforms(dir,{codex:process.execPath,agy:process.execPath},launch)
  const host=await openHost({data_dir:dir},{platforms,factory:()=>assert.fail('unexpected model')})
  t.after(async()=>{await host.close();rmSync(dir,{recursive:true,force:true,maxRetries:3})})
  const k=host.keys
  const res=await fetch('http://127.0.0.1:'+k.port+'/api/v2/platforms',{headers:{
    authorization:'Bearer '+k.read_token,'x-pivoom-instance':k.instance_id}})
  const list=await res.json()
  assert.deepEqual(list.platforms.slice(0,2).map(p=>p.sessions.length),[2,2])
  assert.doesNotMatch(JSON.stringify(list),/private-id|private-command|pivoom-protocol|node\.exe/)
  for (const platform of ['codex','agy']) {
    const privateList=await host.command({type:'platform.sessions',instance_id:k.instance_id,command_id:randomUUID(),platform})
    assert.equal(privateList.sessions[0].title,'private-command')
  }
  const a=await platforms.create('codex',process.execPath)
  const b=await platforms.create('agy',process.execPath)
  assert.notEqual(a.cwd,b.cwd)
  assert.ok(asksFirst(b.cwd),'Antigravity must ask before it changes files in its own folder')
  assert.ok(!asksFirst(a.cwd))
  const gate=JSON.parse(readFileSync(join(b.cwd,'.agents','hooks.json'),'utf8'))['pivoom-ask-first'].PreToolUse[0]
  const said=execSync(gate.hooks[0].command,{cwd:join(b.cwd,'.agents'),input:'{}',encoding:'utf8'})
  assert.equal(JSON.parse(said).decision,'force_ask')
  for (const tool of ['write_file','edit_file','run_command','mcp_x_y']) assert.match(tool,new RegExp('^(?:'+gate.matcher+')$'))
  writeFileSync(join(b.cwd,'.agents','hooks.json'),'{}')
  assert.ok(!asksFirst(b.cwd))
  platforms.guard({platform:'agy',cwd:b.cwd})
  assert.ok(asksFirst(b.cwd),'a removed guard comes back on the next start')
  platforms.guard({platform:'agy',cwd:dir})
  assert.ok(!existsSync(join(dir,'.agents')),'a folder of the user is never written to')
  assert.equal(a.session_ref,'new-codex')
  assert.equal(b.session_ref,'new-agy')
  const start=frames.find(m=>m.method==='thread/start')
  assert.equal(start.params.sandbox,'read-only')
  assert.equal(start.params.approvalPolicy,'on-request')
  const named=frames.find(m=>m.method==='thread/name/set')
  assert.equal(named?.params.threadId,'new-codex','an unnamed new thread is never saved and cannot be resumed')
  assert.ok(frames.every(m=>!m.method.includes('prompt')&&!m.method.includes('queue')))
})

test('a recovered member gets a fresh problem timestamp on a second outage',async t=>{
  const f=await fixture(t)
  const {member_id}=await f.connect()
  const problem=async()=> (await f.req('/attention')).items.find(i=>i.member_id===member_id&&i.kind==='problem')
  f.latest.lost()
  const first=await problem()
  assert.equal(first.reason,'connection_lost')
  await f.connect({member_id,binding_rev:1})
  assert.equal(await problem(),undefined)
  await sleep(20)
  const before=Date.now()
  f.latest.lost()
  const after=Date.now()
  await sleep(25)
  const second=await problem()
  const occurred=Date.parse(second.created_at)
  assert.ok(occurred>=before && occurred<=after && occurred>Date.parse(first.created_at))
})

test('paused room does not relay a member mention, including after resuming',async t=>{
  const f=await fixture(t)
  const a=(await f.connect()).member_id
  const b=(await f.connect({platform:'agy'})).member_id
  const {space}=await f.req('/rooms',{client_request_id:'quiet',title:'quiet',member_ids:[a,b]})
  const path='/spaces/'+space.space_id
  await f.req(path+'/pause',{})
  await f.send(space.space_id,'question',a)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('@Antigravity请看')
  await until(async()=> (await f.snapshot(space.space_id)).length===2)
  assert.equal((await f.snapshot(space.space_id))[1].deliveries.length,0)
  await f.req(path+'/resume',{})
  await sleep(35)
  assert.equal(f.calls.length,1)
  assert.equal(f.calls[0].b.session_ref,f.probes[0].session_ref)
  assert.equal(f.created.length,2)
})

test('default names survive renames, later registrations, restore and restart',async t=>{
  const f=await fixture(t)
  const register=async()=> (await f.connect()).member_id
  const rename=(id,name)=>f.req('/settings',{names:{members:{[id]:name}}})
  const names=async()=> (await f.native()).members.map(m=>[m.default_name,m.display_name])
  const a=await register()
  await rename(a,'Codex·2')
  const b=await register()
  assert.deepEqual(await names(),[['Codex','Codex·2'],['Codex·3','Codex·3']])
  await f.host.close()
  await f.start()
  await rename(a,null)
  await rename(b,'B')
  await register()
  assert.deepEqual(await names(),[['Codex','Codex'],['Codex·3','B'],['Codex·2','Codex·2']])
  await rename(b,null)
  assert.equal((await names())[1][1],'Codex·3')
})

test('quota uses bound executables and preserves the null-window reading in all operator projections',async t=>{
  const f=await fixture(t)
  await f.connect()
  const agy=(await f.connect({platform:'agy'})).member_id
  const results=await Promise.all([f.req('/quota'),f.req('/quota'),f.req('/quota')])
  const bin=join(f.dir,'private-binary')
  assert.deepEqual(f.reads,[{platform:'codex',options:{codexBin:bin}},{platform:'agy',options:{agyBin:bin}}])
  for (const result of [...results,await f.native(),await f.req('/spaces')]) {
    const q=result.members.find(m=>m.member_id===agy).quota
    assert.deepEqual(q,[{platform:'antigravity',window:null,used_percent:null,observed_at:null,resets_at:null,reason:'no_reading'}])
    assert.doesNotMatch(JSON.stringify(result),/private-id|private-binary/)
  }
  assert.equal((await f.req('/attention')).items.filter(i=>i.reason==='quota_unavailable').length,1)
})

test('managed routes and quota readers follow a moved executable without changing the thread or tier',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.cmd({type:'permission.mode',member_id:m,space_id:'lobby',binding_rev:1,policy_rev:1,tier:'observe'})
  const {space}=await f.req('/rooms',{title:'moving',member_ids:[m],client_request_id:'moving'})
  await f.send(space.space_id,'first',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('answer')
  await until(async()=> (await f.snapshot(space.space_id)).length===2)
  const original=f.probes[0].session_ref
  assert.equal(f.calls[0].b.session_ref,original)
  await f.host.close()
  const store=openStorage(f.dir)
  try {
    for(const {config} of store.db.prepare('SELECT config FROM connections').all()) {
      assert.equal('executable' in JSON.parse(config),false)
    }
  } finally {store.close()}
  f.loads.length=0
  f.bin=join(f.dir,'new-version','codex-executable')
  await f.start()
  assert.deepEqual(f.loads.map(c=>c.space_id).sort(),['lobby',space.space_id].sort())
  assert.ok(f.loads.every(c=>c.session_ref===original))
  assert.ok(f.loads.every(c=>c.executable===f.bin && c.tier==='observe' && c.binding_rev===1))
  await f.req('/quota')
  assert.deepEqual(f.reads.at(-1).options,{codexBin:f.bin})
  assert.equal(f.probes.length,1)
})

test('trusted renewal extends expired lobby and room grants together even after restart',async t=>{
  const f=await fixture(t)
  const {member_id}=await f.connect({expires_at:new Date(Date.now()+1300).toISOString()})
  const {space}=await f.req('/rooms',{title:'renew',member_ids:[member_id],client_request_id:'renew'})
  await f.send(space.space_id,'one',member_id)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('reply')
  await until(async()=> (await f.snapshot(space.space_id)).length===2)
  await f.cmd({type:'permission.mode',member_id,space_id:'lobby',binding_rev:1,policy_rev:1,tier:'observe'})
  await until(async()=> (await f.native()).binding.state==='ready')
  const renew={type:'member.renew',member_id,binding_rev:1,expires_at:new Date(Date.now()+60000).toISOString()}
  await f.req('/member.renew',renew,404)
  await until(async()=> (await f.native()).binding.reason==='expired')
  await f.host.close()
  await f.start()
  assert.equal((await f.native(space.space_id)).binding.reason,'expired')
  await assert.rejects(f.cmd({...renew,binding_rev:2}),/binding_conflict/)
  await assert.rejects(f.cmd({...renew,expires_at:'invalid'}),/invalid_binding/)
  assert.equal((await f.cmd(renew)).state,'ready')
  await assert.rejects(f.cmd({...renew,expires_at:new Date(Date.now()+5000).toISOString()}),/invalid_binding/)
  for (let i=0;i<2;i++) {
    for(const id of ['lobby',space.space_id]) {
      const {binding}=await f.native(id)
      assert.equal(binding.state,'ready')
      assert.equal(binding.binding.expires_at,renew.expires_at)
      assert.equal(binding.tier,'observe')
      assert.equal(binding.binding_rev,1)
    }
    if (!i) {await f.host.close();await f.start()}
  }
  assert.equal(f.probes.length,1)
  assert.equal(f.created.length,1)
  assert.deepEqual(new Set(f.loads.map(b=>b.session_ref)),new Set([f.probes[0].session_ref]))
})

test('legacy discovery and member connections do not reveal user titles or accept direct refs',async t=>{
  const f=await fixture(t)
  f.title='  读书\n笔记\u202e\u200b'+ '甲'.repeat(100)
  const {sessions}=await f.cmd({type:'platform.sessions',platform:'codex'})
  assert.equal(sessions[0].title.length,80)
  assert.match(sessions[0].title,/^读书 笔记/)
  assert.doesNotMatch(sessions[0].title,/[\p{Cc}\p{Cf}]/u)
  assert.deepEqual(Object.keys(sessions[0]).sort(),['last_used','ref','title'])
  await f.req('/platform.sessions',{platform:'codex'},404)
  const chosen=await f.connect()
  for(const out of [chosen,await f.req('/platforms'),await f.native()]) assert.doesNotMatch(JSON.stringify(out),/读书|private-id/)
  await assert.rejects(f.connect({ref:sessions[0].ref,exclusive:true}),/invalid_ref/)
})

test('legacy executable fingerprint migrates once, missing platform never falls back to the old location',async t=>{
  const f=await fixture(t)
  const {member_id}=await f.connect()
  await f.host.close()
  const store=openStorage(f.dir)
  try {
    const b=JSON.parse(store.db.prepare('SELECT config FROM connections').get().config)
    b.executable=f.bin
    store.db.prepare('UPDATE connections SET config=?').run(JSON.stringify(b))
    store.db.prepare('UPDATE native_bindings SET runtime_hash=?').run(digest(JSON.stringify([b.executable,b.cwd])))
  } finally {store.close()}
  f.installed=false
  await f.start()
  assert.equal((await f.native()).binding.reason,'platform_unavailable')
  assert.equal(f.loads.length,1)
  assert.equal((await f.req('/quota')).members[0].quota[0].reason,'not_installed')
  assert.equal(f.reads.length,0)
  await f.host.close()
  f.installed=true
  f.bin=join(f.dir,'replacement')
  await f.start()
  const m=(await f.native()).binding
  assert.equal(m.member_id,member_id)
  assert.equal(m.binding_rev,1)
  assert.equal(m.state,'ready')
  assert.equal(f.loads.at(-1).executable,f.bin)
  assert.equal(f.loads.at(-1).session_ref,f.loads[0].session_ref)
  assert.equal(f.probes.length,1)
})

test('manual binding and its quota keep the explicitly supplied executable',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'manual-binding-'))
  const executable=join(dir,'fixed')
  const calls=[]
  const host=await openHost({data_dir:dir,bindings:[{platform:'agy',domain:'cli',cwd:dir,executable,
    space_id:'lobby',member_id:'fixed',display_name:'fixed',binding_rev:1,policy_rev:1,exclusive:true,
    purpose:'chat',session_ref:'session',expires_at:new Date(Date.now()+60000).toISOString()}]},{
      factory:b=>({async load(){calls.push(b.executable)},async close(){}}),
      platforms:{executable:()=>join(dir,'other')},
      quota:async(_,options)=>{calls.push(options.agyBin);return []},
    })
  t.after(async()=>{await host.close();rmSync(dir,{recursive:true,force:true,maxRetries:3})})
  const {keys:k}=host
  const res=await fetch('http://127.0.0.1:'+k.port+'/api/v2/quota',{headers:{
    authorization:'Bearer '+k.read_token,'x-pivoom-instance':k.instance_id}})
  assert.equal(res.status,200)
  assert.deepEqual(calls,[executable,executable])
})

test('a live renewal updates the expiry timer without opening a replacement session',async t=>{
  const f=await fixture(t)
  const {member_id,binding_rev}=await f.connect({expires_at:new Date(Date.now()+400).toISOString()})
  await until(async()=> (await f.native()).binding.reason==='expired')
  const expires_at=new Date(Date.now()+60000).toISOString()
  const renewed=await f.cmd({type:'member.renew',member_id,binding_rev,expires_at})
  assert.equal(renewed.state,'ready')
  assert.equal(renewed.binding.expires_at,expires_at)
  assert.equal(f.loads.length,1)
  assert.equal(f.probes.length,1)
  assert.equal((await f.req('/attention')).items.some(i=>i.reason==='expired'),false)
})

test('reconnect is private, exclusive and retains the original session, tier and revision',async t=>{
  const f=await fixture(t)
  const {member_id,binding_rev}=await f.connect()
  await f.cmd({type:'permission.mode',member_id,binding_rev,policy_rev:1,space_id:'lobby',tier:'observe'})
  await until(async()=> (await f.native()).binding.state==='ready')
  const input={type:'member.reconnect',member_id,binding_rev,space_id:'lobby'}
  await f.req('/member.reconnect',input,404)
  await assert.rejects(f.cmd(input),/not_reconnectable/)
  const old=f.latest
  old.lost()
  await assert.rejects(f.cmd({...input,binding_rev:2}),/forbidden/)
  const n=f.loads.length
  const results=await Promise.allSettled([f.cmd(input),f.cmd(input)])
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1)
  assert.equal(f.loads.length,n+1)
  assert.equal(f.loads.at(-1).tier,'observe')
  assert.equal(f.loads.at(-1).session_ref,f.loads[0].session_ref)
  old.lost()
  assert.equal((await f.native()).binding.state,'ready')
  f.latest.lost()
  f.loadFailed=true
  assert.equal((await f.cmd(input)).reason,'load_failed')
  f.loadFailed=false
  const ready=await f.cmd({...input,type:'control',action:'reconnect'})
  assert.equal(ready.state,'ready')
  assert.equal(ready.binding_rev,binding_rev)
  assert.equal(f.created.length,1)
  assert.equal(f.probes.length,1)
  await f.send('lobby','in flight',member_id)
  await until(()=>f.calls.length===1)
  f.latest.lost()
  await assert.rejects(f.cmd(input),/not_reconnectable/)
  assert.equal((await f.native()).attempts[0].state,'unknown_outcome')
  assert.equal(f.calls.length,1)
})

test('member chooses a new session then returns, keeps tier and queued message, no repeated execution',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const path='/members/'+m+'/sessions'
  const first=(await f.req(path)).current
  await f.cmd({type:'permission.mode',member_id:m,space_id:'lobby',binding_rev:1,policy_rev:1,tier:'trusted'})
  await until(async()=> (await f.native()).binding.state==='ready')
  await f.send('lobby','choose',m)
  await until(()=>f.calls.length===1)
  assert.equal(f.calls[0].input.session.current,first)
  assert.equal(f.calls[0].input.session.sessions.length,2)
  await f.send('lobby','waiting',m)
  f.calls[0].finish('',null,{kind:'select',session_action:{action:'new',purpose:'testing',reason:'new topic'}},true)
  await until(()=>f.calls.length===2)
  assert.notEqual(f.calls[1].b.session_ref,f.calls[0].b.session_ref)
  assert.equal(f.loads.at(-1).tier,'trusted')
  assert.deepEqual(f.calls[1].input.messages.map(m=>m.text),['choose'])
  f.calls[1].finish('one',null,{session_purpose:'testing',progress:'done',next:'check'})
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].input.messages[0].text,'waiting')
  const second=(await f.req(path)).current
  assert.equal((await f.req(path)).sessions.find(s=>s.key===second).next,'check')
  f.calls[2].finish('two',null,{session_action:{action:'use',key:first,reason:'old topic'}})
  await until(async()=> (await f.snapshot('lobby')).length===4)
  await f.host.close()
  await f.start()
  await f.send('lobby','return',m)
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].b.session_ref,f.calls[0].b.session_ref)
  assert.equal(f.loads.at(-1).tier,'trusted')
  assert.equal((await f.req(path)).current,first)
  assert.equal((await f.native()).attempts.filter(t=>t.state==='selected').length,1)
  f.calls[3].finish('three')
})

test('user session requires private allow, checks busy every time and respects revocation',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const path='/members/'+m+'/sessions'
  const user=(await f.req(path)).sessions.find(s=>s.origin==='user')
  const pick={action:'use',key:user.key,reason:'old topic'}
  await f.send('lobby','one',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('a',null,{session_action:pick})
  const card=async()=> (await f.req('/attention')).items.find(i=>i.kind==='session_access')
  await until(card)
  const denied=await card()
  await f.req('/session-access/'+denied.request_id+'/allow',{},404)
  await f.req('/session-access/'+denied.request_id+'/deny',{})
  assert.equal(await card(),undefined)
  await f.send('lobby','two',m)
  await until(()=>f.calls.length===2)
  f.calls[1].finish('b',null,{session_action:pick})
  await until(card)
  const c=await card()
  assert.equal(f.calls.length,2)
  assert.ok(!f.loads.some(r=>r.session_ref==='private-id'))
  f.external='busy'
  await f.cmd({type:'session.allow',request_id:c.request_id,member_id:m,revision:c.revision})
  await f.send('lobby','three',m)
  await sleep(80)
  assert.equal(f.calls.length,2)
  f.external='idle'
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].b.session_ref,'private-id')
  f.calls[2].finish('c')
  await until(async()=> (await f.native()).binding.state==='ready')
  await f.send('lobby','four',m)
  await until(()=>f.calls.length===4)
  assert.equal(await card(),undefined)
  f.calls[3].finish('d')
  await f.cmd({type:'session.revoke',key:user.key,member_id:m,revision:2})
  await f.send('lobby','blocked',m)
  await until(()=>f.calls.length===5)
  assert.notEqual(f.calls[4].b.session_ref,'private-id')
  f.calls[4].finish('done')
})

test('creating session follows the member by default, but another human requires checked sources',async t=>{
  for (const policy of [undefined,{otherHumans:true}]) {
    const f=await fixture(t,policy)
    const {member_id:m}=await f.connect()
    await f.send('lobby','make room',m)
    await until(()=>f.calls.length===1)
    f.calls[0].finish('ok',{action:'create',title:'quiet',visibility:'members'})
    const room=async()=> (await f.req('/spaces')).spaces.find(s=>s.kind==='room')
    await until(room)
    await f.send((await room()).space_id,'hello',m)
    await until(()=>f.calls.length===2)
    assert.equal(f.calls[0].b.session_ref===f.calls[1].b.session_ref,!policy?.otherHumans)
    const lobby=await f.req('/members/'+m+'/sessions?space_id=lobby')
    const here=await f.req('/members/'+m+'/sessions?space_id='+(await room()).space_id)
    assert.equal(lobby.current===here.current,!policy?.otherHumans)
    if (policy?.otherHumans) {
      assert.equal(lobby.sessions.find(r=>r.key===here.current).reason,'scope')
      assert.equal(here.sessions.find(r=>r.key===lobby.current).reason,'scope')
    }
    f.calls[1].finish('done')
  }
})

test('ordinary turns omit the unchanged catalog; an unproven selection does not run twice',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.send('lobby','first',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('ok')
  await until(async()=> (await f.snapshot('lobby')).length===2)
  await f.send('lobby','second',m)
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.session.sessions,undefined)
  f.calls[1].finish('',null,{kind:'select',session_action:{action:'new',reason:'different',purpose:'second'}})
  await until(async()=> (await f.native()).attempts[0].reason==='selection_deferred')
  await f.send('lobby','third',m)
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].input.messages[0].text,'third')
  assert.notEqual(f.calls[2].b.session_ref,f.calls[1].b.session_ref)
  f.calls[2].finish('done')
})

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

test('one message can be read by itself, says when it stays with the member, and is gone once withdrawn',async t=>{
  const {f,a,direct,post}=await recallFixture(t)
  await (await post(direct,a,'生日那天想安静过',true)).finish()
  await (await post(direct,a,'周五交稿')).finish()
  const own=(await f.snapshot(direct)).filter(m=>m.body!=='ack')
  assert.deepEqual(own.map(m=>!!m.private_memory),[true,false])
  const path='/spaces/'+direct+'/messages/'+own[0].message_id
  assert.equal((await f.req(path)).message.body,'生日那天想安静过')
  await f.req('/spaces/lobby/messages/'+own[0].message_id,undefined,404)
  const busy=await post('lobby',a,'慢慢看')
  const {message}=await f.req('/spaces/lobby/messages',{body:'说错了',client_request_id:randomUUID(),mentioned_member_ids:[a]})
  await f.req('/spaces/lobby/messages/'+message.message_id+'/withdraw',{})
  await f.req('/spaces/lobby/messages/'+message.message_id,undefined,404)
  await busy.finish()
})

test('memory: same identity across a new thread, member-only work without private source, social isolation and restart',async t=>{
  const {f,a,b,direct,post,find}=await recallFixture(t)
  const room=(await f.req('/rooms',{title:'hidden-lake',visibility:'members',member_ids:[a],client_request_id:'quiet-room'})).space.space_id
  const start=await post(room,a,'源消息只给这个房间。安排北楼周五复查。')
  await start.finish([{text:'北楼周五复查'},{scope:'social',text:'只属于自己的印象'}])
  assert.equal((await find('周五')).length,1)
  assert.equal((await find('北楼周')).length,1)
  assert.equal((await find('自己的',a)).length,1)
  assert.equal((await find('自己的',b)).length,0)
  const other=await post('lobby',b,'北楼')
  const work=other.call.input.memory.cards.find(r=>r.text==='北楼周五复查')
  assert.equal(work.member_id,a)
  assert.equal(work.knowledge,'heard')
  assert.doesNotMatch(other.call.text,/hidden-lake|源消息只给|自己的印象/)
  assert.ok(!other.call.text.includes(room))
  await other.finish()
  const dm=await post(direct,a,'上次怎么安排的')
  assert.match(dm.call.text,/自己的印象/)
  await dm.finish([],{session_action:{action:'new',reason:'test',purpose:'check'}})
  await f.host.close()
  await f.start()
  const next=await post(direct,a,'北楼')
  assert.notEqual(next.call.b.session_ref,dm.call.b.session_ref)
  assert.match(next.call.text,/北楼周五复查/)
  assert.match(next.call.text,/自己的印象/)
  await next.finish()
})

test('memory: correction, versions, replay, source withdrawal, stale descendants and private locks',async t=>{
  const {f,a,b,direct,post,find}=await recallFixture(t)
  await (await post(direct,a,'工作安排改成周一开会，另有无关闲聊。')).finish([{text:'周一开会'}])
  const [one]=await find('周一开会')
  assert.equal(one.from_direct,true)
  const change='/memories/'+one.id+'/change'
  const edit={action:'correct',client_request_id:'correct',revision:1,text:'周二开会'}
  assert.equal((await f.req(change,edit)).revision,2)
  assert.ok((await f.req(change,edit)).deduplicated)
  await f.req(change,{...edit,text:'abc'},409)
  await f.req(change,{...edit,client_request_id:'stale'},409)
  assert.equal((await f.req('/memories/'+one.id)).versions.length,2)
  assert.equal((await find('周一')).length,0)
  const later=await post('lobby',b,'开会要求')
  assert.match(later.call.text,/周二开会/)
  assert.doesNotMatch(later.call.text,/无关闲聊/)
  await later.finish([{text:'准备会议材料',based_on:[one.id]}])
  assert.equal((await find('会议材料')).length,1)
  const pending=await post('lobby',b,'补充')
  await f.req(change,{action:'withdraw',client_request_id:'withdraw',revision:2})
  await pending.finish([{text:'不应再写回',based_on:[one.id]}])
  for(const q of ['周二','会议材料','不应再写回']) assert.equal((await find(q)).length,0)
  await f.req('/memories/'+one.id,undefined,404)
  const next=await post('lobby',b,'再看看')
  assert.doesNotMatch(next.call.text,/周二开会|准备会议材料/)
  await next.finish()
})

test('memory: explicit privacy, retroactive withdrawal, sharing switch, credential exclusion and trusted forget',async t=>{
  const {f,a,direct,post,find}=await recallFixture(t)
  await (await post(direct,a,'私下说，原计划照办')).finish([{text:'原计划'}])
  await (await post(direct,a,'用户勾选了锁',true)).finish([{text:'锁住'}])
  await (await post(direct,a,'家庭项目要按时交，不用分类为社交')).finish([{text:'家庭项目按时交'}])
  assert.equal((await find('家庭项目')).length,1)
  await (await post(direct,a,'刚才那段别告诉别人')).finish()
  assert.equal((await find('家庭项目')).length,0)
  const settings=await f.req('/memory-settings')
  await f.cmd({type:'memory.settings',revision:settings.revision,share_direct:false})
  await (await post(direct,a,'关闭私聊共享测试')).finish([{text:'只作备忘'}])
  const marker='test'+'-secret-do-not-store'
  await (await post(direct,a,'密码是 '+marker)).finish([{text:'associated note'}])
  await (await post(direct,a,'记录一个条目')).finish([{text:'令牌：'+marker}])
  assert.equal((await find('')).length,0)
  for (const q of ['原计划','锁住','只作备忘']) assert.equal((await find(q,a)).length,1)
  assert.equal((await find('associated',a)).length,0)
  const [card]=await find('只作备忘',a)
  const drop={member_id:a,action:'forget',revision:1,client_request_id:'forget'}
  await f.req('/memories/'+card.id+'/change',drop,403)
  await f.cmd({...drop,type:'memory.change',id:card.id})
  assert.equal((await find('只作备忘',a)).length,0)
  await f.host.close()
  for (const file of ['work','social-'+digest(a)]) {
    assert.equal(readFileSync(join(f.dir,'memory',file+'.sqlite')).includes(marker),false)
  }
})

test('memory: private expansion needs trusted review, correction wins over an unlabelled late writeback',async t=>{
  const {f,a,b,direct,post,find}=await recallFixture(t)
  await (await post(direct,a,'这里是我还没拿准的事')).finish([{scope:'unknown',text:'内部修订计划'}])
  const [note]=await find('内部修订',a)
  assert.equal(note.scope,'social')
  assert.equal((await find('内部修订',b)).length,0)
  const share={action:'share',member_id:a,revision:1,client_request_id:'ok',text:'公开修订要点'}
  await f.req('/memories/'+note.id+'/change',share,403)
  const result=await f.cmd({...share,type:'memory.change',id:note.id})
  assert.equal((await find('公开修订',b))[0].id,result.id)
  const pending=await post('lobby',b,'公开修订')
  assert.match(pending.call.text,/公开修订要点/)
  await f.req('/memories/'+result.id+'/change',{action:'correct',revision:1,client_request_id:'fix',text:'最终版'})
  await pending.finish([{text:'迟到内容'}])
  assert.equal((await find('迟到内容')).length,0)
  const details=await f.req('/memories/'+result.id)
  assert.equal(details.memory.authority,'user')
  assert.deepEqual(details.versions.map(v=>v.revision),[2,1])
  await f.req('/memories/'+result.id+'/change',{action:'outdated',revision:2,client_request_id:'old'})
  assert.equal((await find('最终版')).length,0)
  assert.equal((await f.req('/memories?state=outdated')).items.length,1)
})

test('memory: other humans get no private recall or automatic writeback',async t=>{
  const f=await fixture(t,{otherHumans:true})
  const m=(await f.connect()).member_id
  await f.send('lobby','first',m)
  await until(()=>f.calls.length===1)
  assert.equal(f.calls[0].input.memory,undefined)
  f.calls[0].finish('ok',null,{memories:[{message_id:f.calls[0].input.messages[0].message_id,scope:'work',text:'do not record'}]})
  await until(async()=> (await f.snapshot('lobby')).length===2)
  assert.deepEqual((await f.req('/memories')).items,[])
})

test('memory: per-member files exclude secrets and query boundaries stay distinct',async t=>{
  const {f,a,b,direct,post,find}=await recallFixture(t)
  await (await post(direct,a,'请留意新的工作安排')).finish([{text:'独立测试',scope:'social'}])
  const [row]=await find('独立测试',a)
  await f.req('/memories/'+row.id+'?member_id='+b,undefined,404)
  await f.req('/memories/'+row.id,undefined,404)
  assert.equal((await f.req('/memories?q='+encodeURIComponent('" OR *'))).items.length,0)
  await f.host.close()
  assert.equal(readFileSync(join(f.dir,'memory','work.sqlite')).includes('独立测试'),false)
  assert.equal(readFileSync(join(f.dir,'memory','social-'+digest(b)+'.sqlite')).includes('独立测试'),false)
})

test('memory: unauthorized origin disables original lookup, preserves only the shared point for peers',async t=>{
  const {f,a,b,direct,post,find}=await recallFixture(t)
  await (await post(direct,a,'在私聊里确定下次检查要安排在星期六')).finish([{text:'星期六检查'}])
  const [card]=await find('星期六')
  await f.host.close()
  const store=openStorage(f.dir)
  try {
    store.db.prepare('DELETE FROM readers WHERE space_id=? AND message_id=?').run(direct,card.source.message_id)
  } finally {store.close()}
  await f.start()
  await f.req('/memories/'+card.id,undefined,404)
  const next=await post('lobby',b,'星期六')
  assert.match(next.call.text,/星期六检查/)
  assert.doesNotMatch(next.call.text,/在私聊里确定/)
  await next.finish()
})

test('default reuse spans rooms but a direct remains separate in both directions',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const direct=(await f.req('/spaces',{peer_id:m})).space.space_id
  const post=async space=>{
    const n=f.calls.length
    await f.send(space,'sample '+n,m)
    await until(()=>f.calls.length===n+1)
    const call=f.calls[n]
    call.finish('done')
    await until(async()=> (await f.native(space)).binding.state==='ready')
    return call.b.session_ref
  }
  const lobby=await post('lobby')
  const dm=await post(direct)
  assert.notEqual(dm,lobby)
  for (const title of ['A','B']) {
    const {space}=await f.req('/rooms',{client_request_id:title,title,visibility:'members',member_ids:[m]})
    assert.equal(await post(space.space_id),lobby)
  }
  assert.equal(await post('lobby'),lobby)
  assert.equal(f.created.length,2)
  const views=await Promise.all(['lobby',direct].map(id=>f.req('/members/'+m+'/sessions?space_id='+id)))
  for (const [i,v] of views.entries()) assert.equal(v.sessions.find(s=>s.key===views[1-i].current).reason,'scope')
})

const roomOf=async f=>(await f.req('/spaces')).spaces.find(s=>s.kind==='room')
test('stale: lobby reloads after the room used the same session',async t=>{
  const f=await fixture(t); const {member_id:m}=await f.connect()
  await f.send('lobby','make',m); await until(()=>f.calls.length===1)
  f.calls[0].finish('ok',{action:'create',title:'q',visibility:'members'}); await until(()=>roomOf(f))
  const r=(await roomOf(f)).space_id
  await f.send(r,'hi',m); await until(()=>f.calls.length===2); f.calls[1].finish('room'); await sleep(60)
  const before=f.loads.length
  await f.send('lobby','again',m); await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].b.session_ref,f.calls[1].b.session_ref)
  assert.ok(f.loads.length>before,'no reload: the client in the lobby never saw the room turn')
  f.calls[2].finish('done')
  await until(async()=> (await f.native()).binding.state==='ready')
  const after=f.loads.length
  await f.send(r,'back again',m)
  await until(()=>f.calls.length===4)
  assert.ok(f.loads.length>after)
  f.calls[3].finish('done')
})
test('busy: room message waits while the lobby still uses the session',async t=>{
  const f=await fixture(t); const {member_id:m}=await f.connect()
  await f.send('lobby','make',m); await until(()=>f.calls.length===1)
  f.calls[0].finish('ok',{action:'create',title:'q',visibility:'members'}); await until(()=>roomOf(f))
  const r=(await roomOf(f)).space_id
  await f.send('lobby','long',m); await until(()=>f.calls.length===2)
  await f.send(r,'hi',m); await sleep(150)
  const st=(await f.native(r)).members[0]
  f.calls[1].finish('done')
  assert.notEqual(st.state,'unavailable')
  assert.equal(f.calls.length,2)
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].b.session_ref,f.calls[1].b.session_ref)
  f.calls[2].finish('room answer')
})
test('user session in the lobby creates a room',async t=>{
  const f=await fixture(t); const {member_id:m}=await f.connect()
  const user=(await f.req('/members/'+m+'/sessions')).sessions.find(s=>s.origin==='user')
  await f.send('lobby','one',m); await until(()=>f.calls.length===1)
  f.calls[0].finish('a',null,{session_action:{action:'use',key:user.key,reason:'x'}})
  const card=async()=>(await f.req('/attention')).items.find(i=>i.kind==='session_access')
  await until(card); const c=await card()
  await f.cmd({type:'session.allow',request_id:c.request_id,member_id:m,revision:c.revision})
  await f.send('lobby','two',m); await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].b.session_ref,'private-id')
  f.calls[1].finish('ok',{action:'create',title:'q',visibility:'members'}); await until(()=>roomOf(f))
  const r=(await roomOf(f)).space_id
  f.external='busy'
  await f.send(r,'hi',m)
  await sleep(80)
  assert.equal(f.calls.length,2)
  assert.notEqual((await f.native(r)).members[0].state,'unavailable')
  f.external='idle'
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].b.session_ref,'private-id')
  assert.equal(f.calls[2].b.user_session,true)
  assert.equal(await card(),undefined)
  f.calls[2].finish('ok')
})
test('user session reloads each time, the user may have talked there',async t=>{
  const f=await fixture(t); const {member_id:m}=await f.connect()
  const user=(await f.req('/members/'+m+'/sessions')).sessions.find(s=>s.origin==='user')
  await f.send('lobby','one',m); await until(()=>f.calls.length===1)
  f.calls[0].finish('a',null,{session_action:{action:'use',key:user.key,reason:'x'}})
  const card=async()=>(await f.req('/attention')).items.find(i=>i.kind==='session_access')
  await until(card); const c=await card()
  await f.cmd({type:'session.allow',request_id:c.request_id,member_id:m,revision:c.revision})
  await f.send('lobby','two',m); await until(()=>f.calls.length===2); f.calls[1].finish('b'); await sleep(60)
  const n=f.loads.length
  await f.send('lobby','three',m); await until(()=>f.calls.length===3)
  assert.ok(f.loads.length>n,'no reload')
})

test('Antigravity offers next-turn choices only, rejects an unverifiable session without a dead card',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect({platform:'agy'})
  await f.send('lobby','one',m)
  await until(()=>f.calls.length===1)
  const call=f.calls[0]
  assert.doesNotMatch(call.text,/kind=select/)
  const user=call.input.session.sessions.find(r=>r.origin==='user')
  assert.equal(user.state,'unavailable')
  assert.equal(user.reason,'busy_check_unavailable')
  call.finish('answer',null,{session_action:{action:'use',key:user.key,reason:'pick'}})
  await until(async()=> (await f.snapshot('lobby')).length===2)
  assert.ok(!(await f.req('/attention')).items.some(r=>r.kind==='session_access'))
  await f.send('lobby','two',m)
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.session.choice_error,'busy_check_unavailable')
  assert.equal(f.calls[1].b.session_ref,call.b.session_ref)
  f.calls[1].finish('ok',null,{session_action:{action:'new',purpose:'work',reason:'next'}})
  await until(async()=> (await f.native()).binding.state==='ready')
  await f.send('lobby','three',m)
  await until(()=>f.calls.length===3)
  assert.notEqual(f.calls[2].b.session_ref,call.b.session_ref)
  assert.doesNotMatch(f.calls[2].text,/kind=select/)
  f.calls[2].finish('done')
})

test('pending suggestion does not block, and pure selection waits for only its own inputs',async t=>{
  for (const pure of [true,false]) {
    const f=await fixture(t)
    const {member_id:m}=await f.connect()
    const user=(await f.req('/members/'+m+'/sessions')).sessions.find(r=>r.origin==='user')
    await f.send('lobby','original',m)
    await until(()=>f.calls.length===1)
    const old=f.calls[0]
    old.finish(pure?'':'answer',null,{kind:pure?'select':'reply',session_action:{action:'use',key:user.key,reason:'try'}},pure)
    const card=async()=> (await f.req('/attention')).items.find(i=>i.kind==='session_access')
    await until(card)
    const c=await card()
    await f.send('lobby','new message',m)
    await until(()=>f.calls.length===2)
    assert.equal(f.calls[1].b.session_ref,old.b.session_ref)
    assert.deepEqual(f.calls[1].input.messages.map(i=>i.text),['new message'])
    assert.equal(f.calls[1].input.session.execute_only,pure)
    assert.ok(!f.loads.some(r=>r.session_ref==='private-id'))
    f.calls[1].finish('new answer')
    await until(async()=> (await f.native()).binding.state==='ready')
    await f.cmd({type:'session.allow',request_id:c.request_id,member_id:m,revision:c.revision})
    if (!pure) await f.send('lobby','later',m)
    await until(()=>f.calls.length===3)
    assert.equal(f.calls[2].b.session_ref,'private-id')
    assert.deepEqual(f.calls[2].input.messages.map(i=>i.text),[pure?'original':'later'])
    assert.equal(f.calls[2].input.session.execute_only,pure)
    f.calls[2].finish('done')
  }
})

test('catalog caps member prompts at 12 with pinned current, counts, keyword and page requests',async t=>{
  const f=await fixture(t)
  f.catalog=Array.from({length:125},(_,i)=>({session_ref:'test-'+i,cwd:f.dir,title:'topic-'+i,last_used:100000+i}))
  const {member_id:m}=await f.connect()
  const path='/members/'+m+'/sessions'
  const view=await f.req(path+'?limit=25&page=2')
  assert.equal(view.total,126)
  assert.equal(view.sessions.length,25)
  assert.equal(view.next_page,3)
  await f.req(path+'?limit=0',null,400)
  const search=await f.req(path+'?q=topic-124')
  assert.deepEqual(search.sessions.map(s=>s.title),['topic-124'])
  const ask=async(i)=>{
    await f.send('lobby','turn '+i,m)
    await until(()=>f.calls.length===i+1)
    return f.calls[i].input.session
  }
  const first=await ask(0)
  assert.equal(first.total,126)
  assert.equal(first.sessions.length,12)
  assert.equal(first.sessions[0].key,first.current)
  assert.equal(first.sessions[1].title,'topic-124')
  f.calls[0].finish('a',null,{session_action:{action:'list',page:2}})
  const second=await ask(1)
  assert.equal(second.page,2)
  assert.equal(second.sessions.length,12)
  assert.ok(!second.sessions.some(r=>first.sessions.find(v=>v.key===r.key)))
  f.calls[1].finish('b',null,{session_action:{action:'list',q:'topic-124'}})
  const hit=await ask(2)
  assert.equal(hit.total,1)
  assert.equal(hit.sessions[0].key,search.sessions[0].key)
  f.calls[2].finish('done')
})

test('recall: one bounded lookup, one public answer, one attempt, space filter before limit',async t=>{
  const {f,a,b,direct,post}=await recallFixture(t)
  await (await post(direct,a,'甲组安排轮班')).finish([{text:'银杉周三',scope:'social'}])
  await (await post('lobby',a,'公开讨论')).finish([{text:'银杉周一'}])
  const own=await f.req('/memories?member_id='+a+'&space_id='+direct+'&limit=1')
  assert.deepEqual(own.items.map(i=>i.text),['银杉周三'])
  const row=own.items[0]
  await f.req('/memories/'+row.id+'/change',{revision:row.revision,client_request_id:'x',member_id:a,
    action:'share',override:true,text:'分享'},403)
  const {call}=await post('lobby',b,'请查记录')
  const n=f.calls.length
  call.finish('',null,{kind:'recall',lookup:{q:'银杉'},memories:[{text:'discard'}]})
  await until(()=>f.calls.length>n)
  const follow=f.calls[n]
  assert.equal(follow.attempt,call.attempt)
  assert.deepEqual(follow.input.lookup.cards.map(i=>i.text),['银杉周一'])
  assert.match(follow.input.lookup.cards[0].id,/^m\d+$/)
  assert.ok(!follow.text.includes('银杉周三'))
  follow.finish('final')
  await until(async()=> (await f.snapshot('lobby')).some(r=>r.body==='final'))
  assert.equal((await f.snapshot('lobby')).length,4)
})

test('recall: only a current short id may expand, no second continuation or automatic replay',async t=>{
  const {f,a,post}=await recallFixture(t)
  await (await post('lobby',a,'原本周二见面')).finish([{text:'周二碰面'}])
  const {call}=await post('lobby',a,'看原话')
  const n=f.calls.length
  call.finish('',null,{kind:'recall',lookup:{id:call.input.memory.cards[0].id}})
  await until(()=>f.calls.length>n)
  assert.equal(f.calls[n].input.lookup.original.text,'原本周二见面')
  f.calls[n].finish('',null,{kind:'recall',lookup:{q:'周二'}})
  await until(async()=> (await f.native()).attempts[0]?.reason==='lookup_unavailable')
  await f.host.close()
  await f.start()
  assert.equal(f.calls.length,n+1)
  assert.equal((await f.snapshot('lobby')).length,3)
})

test('recall: access to a shared point gives no access to a private original',async t=>{
  const {f,a,b,direct,post}=await recallFixture(t)
  await (await post(direct,a,'资料甲私聊原文')).finish([{text:'项目公开要点'}])
  const {call}=await post('lobby',b,'查项目')
  const n=f.calls.length
  const card=call.input.memory.cards.find(c=>c.text==='项目公开要点')
  assert.ok(card)
  call.finish('',null,{kind:'recall',lookup:{id:card.id}})
  await until(()=>f.calls.length>n)
  assert.deepEqual(f.calls[n].input.lookup,{cards:[]})
  f.calls[n].finish('done')
})

test('recall: truncated duty message requires a witnessed read before it can be remembered',async t=>{
  const f=await fixture(t)
  const a=(await f.connect()).member_id
  for (const read of [false,true]) {
    const n=f.calls.length
    const body='讨论'.repeat(55)+'资料尾部'
    const {message}=await f.req('/spaces/lobby/messages',{body,client_request_id:randomUUID()})
    await until(()=>f.calls.length>n)
    assert.ok(f.calls[n].input.messages[0].truncated)
    if (read) {
      f.calls[n].finish('',null,{kind:'recall',lookup:{message_id:message.message_id}})
      await until(()=>f.calls.length>n+1)
      assert.equal(f.calls[n+1].input.lookup.message.text,body)
    }
    f.calls.at(-1).finish('ok',null,{memories:[{message_id:message.message_id,scope:'work',text:'记录尾部'}]})
    await until(async()=> (await f.native()).members.find(r=>r.member_id===a)?.state==='ready')
    assert.equal((await f.req('/memories')).items.length,Number(read))
  }
})

test('work in a direct chat never enters the lobby projection or its work list',async t=>{
  const {f,a,b,direct,post}=await recallFixture(t)
  const p=await post(direct,a,'分开处理')
  await p.finish([],{work:{action:'progress',title:'私聊事项',progress:'私聊进度'}})
  const items=(await f.req('/spaces/'+direct+'/work')).items
  assert.equal(items.length,1)
  assert.equal(items[0].owner_id,a)
  assert.deepEqual((await f.req('/spaces/lobby/work')).items,[])
  const next=await post('lobby',b,'看一下进度')
  assert.doesNotMatch(next.call.text,/私聊事项|私聊进度/)
  await next.finish([],{work:{work_id:items[0].work_id,action:'done'}})
  assert.equal((await f.req('/spaces/'+direct+'/work')).items[0].state,'working')
})

test('recall: losing the continuation never repeats the lookup or original request on restart',async t=>{
  const {f,a,post}=await recallFixture(t)
  const {call}=await post('lobby',a,'找一下记录')
  const n=f.calls.length
  call.finish('',null,{kind:'recall',lookup:{q:'原记录'}})
  await until(()=>f.calls.length>n)
  f.calls[n].cb.lost()
  await f.host.close()
  await f.start()
  const attempts=(await f.native()).attempts.filter(r=>r.attempt_id===call.attempt)
  assert.equal(attempts.length,1)
  assert.equal(attempts[0].state,'unknown_outcome')
  assert.equal((await f.snapshot('lobby')).length,1)
  assert.equal(f.calls.length,n+1)
})

test('first look: selecting a session releases the next participant without waiting for access',async t=>{
  const f=await fixture(t)
  const {member_id:a}=await f.connect()
  const {member_id:b}=await f.connect()
  const user=(await f.req('/members/'+a+'/sessions')).sessions.find(r=>r.origin==='user')
  await f.send('lobby','哪天交稿')
  await until(()=>f.calls.length===1)
  assert.equal(f.calls[0].b.member_id,a)
  f.calls[0].finish('',null,{kind:'select',session_action:{action:'use',key:user.key,reason:'查原件'}},true)
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].b.member_id,b)
  assert.equal(f.calls[1].input.first_look.outcome,'selected')
  assert.ok(!f.loads.some(r=>r.session_ref==='private-id'))
})

test('first look: a room wakes its own members in order, without leaking a lobby reply',async t=>{
  const f=await fixture(t)
  const a=(await f.connect()).member_id
  const b=(await f.connect({platform:'agy'})).member_id
  const {space}=await f.req('/rooms',{client_request_id:'room',title:'room',member_ids:[a,b]})
  await f.send('lobby','separate',a)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('only in lobby')
  await until(async()=> (await f.snapshot('lobby')).length===2)
  await f.send(space.space_id,'room question')
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.first_look.role,'first')
  const answer='房间里的答复'.repeat(30)
  f.calls[1].finish(answer)
  await until(()=>f.calls.length===3)
  assert.notEqual(f.calls[1].b.member_id,f.calls[2].b.member_id)
  assert.deepEqual(f.calls[2].input.messages.map(m=>m.text),['room question',answer])
})
