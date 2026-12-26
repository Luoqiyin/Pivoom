import { DatabaseSync } from 'node:sqlite'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { Platforms } from './platforms.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { execSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { join, parse } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { openHost } from './host.mts'
import { asksFirst, stopAskingFirst } from './ask-first.mjs'
import { checkFolder } from './project-folders.mts'
import { Ledger } from './ledger.mjs'
import { digest, openStorage } from './storage.mts'

async function until(check) {
  // Whole-suite runs may pause this process longer than a single poll window.
  for (let i=0;i<600;i++) {
    if (await check()) return
    await sleep(15)
  }
  assert.fail('condition not met')
}

async function fixture(t,sessionPolicy,desktopService,language) {
  const dir=mkdtempSync(join(tmpdir(),'pivoom-install-'))
  const f={dir,bin:join(dir,'private-binary'),loads:[],created:[],calls:[],probes:[],installed:true}
  const platforms={
    inspect:async()=>f.external??'idle',
    executable:()=>f.installed?f.bin:null,
    list:async()=>({installed:f.installed,sessions:f.catalog??[{session_ref:'private-id',cwd:dir,title:f.title??'private-command'}]}),
    async create(platform,executable,title,folder) {
      f.createdTitle=title
      if (folder) checkFolder(folder,dir)
      const entry={platform,cwd:folder??f.nextCwd??dir,session_ref:f.nextRef??randomUUID()}
      f.created.push(entry)
      return entry
    },
  }
  const factory=(b,cb)=>({
    async load(tier) {
      f.loads.push({...b,tier})
      f.latest=cb
      f.replay?.(cb)
      if(f.loadFailed) throw Error('synthetic failure')
      if (['codex','dsh'].includes(b.platform)) this.nativePermissions={status:'verified',applied_tier:tier}
      else this.nativePermissions={status:'reported',asks:'always'}
    },
    async close(){},
    async prompt(text,attempt) {
      const input=JSON.parse(text.split('\n').at(-1).replace(/^(?:用户正文|User content) /,''))
      const emit=(reply,room_action,extra)=>cb.update({sessionUpdate:'agent_message_chunk',
        content:{type:'text',text:JSON.stringify({attempt,kind:'reply',reply,room_action,...extra})}})
      if (typeof input==='string') {
        f.probeText=text
        f.probes.push(b)
        if (f.gate) await f.gate.promise
        if (f.lost) cb.lost()
        emit(f.fail?'invalid':input.split(' ').at(-1))
        return {stopReason:'end_turn'}
      }
      return new Promise(resolve=>f.calls.push({b,input,text,cb,attempt,end:stopReason=>resolve({stopReason}),finish(reply,action,extra,noEffects=false){
        emit(reply,action,extra)
        resolve({stopReason:'end_turn',noEffects,usage:f.usage})
      }}))
    },
  })
  f.reads=[]
  const quota=async (platform,options)=>{
    f.reads.push({platform,options})
    if(f.reading)return f.reading(platform)
    return platform==='agy'?[{platform:'antigravity',window:null,used_percent:null,observed_at:null,resets_at:null,reason:'no_reading'}]:
      [{window:'week',used_percent:33,observed_at:new Date().toISOString(),reason:'private-id'}]
  }
  f.notices=[]
  f.start=async(locale=language)=>{f.host=await openHost({data_dir:dir,language:locale},{platforms,factory,quota,pluginInstallers:f.installers,sessionPolicy,desktopService,notify:event=>f.notices.push(event),timing:{quiet:5,limit:20,resumeDelay:f.resumeDelay}})}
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

test('desktop link stops immediately, wipes buffers and ignores a previous generation',async t=>{
  const runs=[]
  const f=await fixture(t,undefined,scope=>{
    const bytes=Buffer.from(randomUUID())
    scope.retain(bytes)
    runs.push({...scope,bytes})
    scope.signal.addEventListener('abort',()=>scope.report('connected'))
  })
  const view=async()=>(await f.req('/platforms')).platforms.find(p=>p.platform==='agy')
  const change=(enabled,revision)=>f.cmd({type:'desktop.link',platform:'agy',enabled,revision})
  const initial=await view()
  assert.equal(initial.desktop_link.status,'off')
  await assert.rejects(f.cmd({type:'desktop.link',instance_id:'old',platform:'agy',enabled:true,revision:0}),/forbidden/)
  assert.equal(runs.length,0)
  await change(true,0)
  await change(true,1)
  assert.equal(runs.length,1)
  const first=runs[0]
  assert.ok(first.bytes.some(Boolean))
  const closing=change(false,1)
  assert.ok(first.signal.aborted)
  assert.ok(first.bytes.every(b=>b===0))
  await closing
  await change(true,2)
  const next=runs[1]
  const late=Buffer.from(randomUUID())
  first.retain(late)
  assert.ok(late.every(b=>b===0))
  first.report('connected')
  assert.equal((await view()).desktop_link.status,'unavailable')
  next.report('connected')
  first.report('unreachable')
  const current=await view()
  assert.deepEqual(current.desktop_link,{enabled:true,status:'connected',reason:null,revision:3})
  assert.equal(current.connected,initial.connected)
  assert.equal(current.sessions.length,initial.sessions.length)
  assert.equal(f.created.length,0)
  await f.host.close()
  assert.ok(next.signal.aborted)
  assert.ok(next.bytes.every(b=>b===0))
})

test('connecting a platform puts its plugin in place by itself; a failed connection or plugin holds nothing up',async t=>{
  const f=await fixture(t)
  const plugin=async()=>(await f.req('/platforms')).platforms.find(p=>p.platform==='claude').plugin
  const asked=[]
  let outcome='installed'
  f.installers={claude:async()=>{asked.push('claude');return outcome},dsh:async()=>{asked.push('dsh');return 'installed'}}
  await f.host.close()
  await f.start()
  f.fail=true
  await assert.rejects(f.connect({platform:'claude'}))
  assert.deepEqual([asked,await plugin()],[[],undefined])
  f.fail=false
  const {member_id}=await f.connect({platform:'claude'})
  await until(async()=>await plugin()==='installed')
  outcome='failed'
  assert.ok((await f.connect({platform:'claude'})).member_id)
  await until(async()=>await plugin()==='failed')
  assert.deepEqual(asked,['claude','claude'],'only the platform that was connected')
  // After an update, whoever is connected already gets the version that came with it.
  outcome='installed'
  await f.host.close()
  await f.start()
  await until(async()=>await plugin()==='installed')
  assert.equal(asked.length,3)
  assert.equal((await f.native()).members.find(m=>m.member_id===member_id).platform,'claude')
})

test('desktop link failures disclose only a reason, never retry or fall back, and leave CLI usable',async t=>{
  const marker=randomUUID()
  const runs=[]
  const f=await fixture(t,undefined,scope=>{
    const bytes=Buffer.from(marker)
    scope.retain(bytes)
    runs.push({...scope,bytes})
    if (runs.length===1) scope.report('app_not_running')
    else if (runs.length===2) throw Error(marker)
    else return Promise.reject(Error(marker))
  })
  const change=(enabled,revision)=>f.cmd({type:'desktop.link',platform:'agy',enabled,revision})
  for (const [i,reason] of ['app_not_running','unreachable','unreachable'].entries()) {
    const result=await change(true,2*i)
    assert.ok(!JSON.stringify(result).includes(marker))
    for (let n=0;n<2;n++) {
      const list=await f.req('/platforms')
      assert.ok(!JSON.stringify(list).includes(marker))
      const link=list.platforms.find(p=>p.platform==='agy').desktop_link
      assert.deepEqual(link,{enabled:true,status:'unavailable',reason,revision:2*i+1})
    }
    assert.equal(runs.length,i+1)
    assert.ok(runs[i].signal.aborted)
    assert.ok(runs[i].bytes.every(b=>b===0))
    if (i<2) await change(false,2*i+1)
  }
  assert.equal(f.created.length,0)
  assert.equal(f.loads.length,0)
  await f.connect({platform:'agy'})
  assert.equal(f.loads.at(-1).domain,'cli')
  assert.equal(runs.length,3)
  const checkDisk=()=>{
    for (const entry of readdirSync(f.dir,{recursive:true,withFileTypes:true})) {
      if (entry.isFile()) assert.ok(!readFileSync(join(entry.parentPath,entry.name)).includes(marker))
    }
  }
  checkDisk()
  await f.host.close()
  checkDisk()
})

test('connection is private, single-use, verified, fenced on failure, replaceable and restartable',async t=>{
  const f=await fixture(t)
  f.installed=false
  await assert.rejects(f.connect(),/platform_unavailable/)
  await assert.rejects(f.connect({platform:'no-such-platform'}),/unsupported_platform/)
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
  const command_id=randomUUID()
  const pending=f.connect({command_id})
  await until(()=>f.probes.length===2)
  await assert.rejects(f.connect({command_id}),/duplicate_command/)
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
  assert.deepEqual((await f.req('/platforms')).platforms.map(p=>p.former_member_ids),[[member_id],[],[],[],[]])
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
  // What the page asks while the translator is fetched; nothing is fetched here.
  const {translator}=await f.req('/translator')
  if(translator)assert.deepEqual([translator.ready,translator.got,translator.bytes>1e9],[false,null,true])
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
  // A reply can be delivered after the first call of this operator turn is observed
  // (quiet/coalescing timers are real time). Keep answering newly arriving calls
  // until a full quiet window passes with no additional work and everyone is ready.
  const answerAndSettle=async before=>{
    const answered=new Set()
    for(let round=0;round<100;round++){
      for(const call of f.calls.slice(before)) if(!answered.has(call)){
        answered.add(call)
        call.finish('ok')
      }
      await sleep(180)
      if(!f.calls.slice(before).some(call=>!answered.has(call))&&
        (await f.native(space.space_id)).members.every(m=>m.state==='ready')) return
    }
    assert.fail('member calls did not settle')
  }
  const beforeQuote=f.calls.length
  await f.req(path+'/messages',{client_request_id:'quote',body:'quoted',reply_to_message_id:messages[1].message_id})
  await answerAndSettle(beforeQuote)
  const before=f.calls.length
  await f.send(space.space_id,'ordinary')
  await answerAndSettle(before)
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
  const oldSession=join(dir,'previous-place','core-v2','sessions','old-session')
  mkdirSync(join(oldSession,'.agents'),{recursive:true}); writeFileSync(join(oldSession,'.agents','hooks.json'),'{}')
  platforms.guard({platform:'agy',cwd:oldSession})
  assert.ok(asksFirst(oldSession),'a session left at the old relocated data folder still gets the guard')
  platforms.guard({platform:'agy',cwd:dir})
  assert.ok(!existsSync(join(dir,'.agents')),'a folder of the user is never written to')
  const [project,taken]=projects(t,'project','taken')
  const inProject=await platforms.create('agy',process.execPath,undefined,project)
  assert.equal(inProject.cwd,project)
  assert.ok(asksFirst(project),'and in a project folder the user chose')
  assert.deepEqual(readFileSync(join(project,'.agents','.gitignore'),'utf8').split('\n').sort(),['','.gitignore','hooks.json','pivoom-ask.json'],'only its own files stay out of commits')
  mkdirSync(join(taken,'.agents')); writeFileSync(join(taken,'.agents','hooks.json'),'{"theirs":{}}')
  await assert.rejects(platforms.create('agy',process.execPath,undefined,taken),/folder_hooks_taken/)
  assert.equal(readFileSync(join(taken,'.agents','hooks.json'),'utf8'),'{"theirs":{}}')
  assert.equal((await platforms.create('codex',process.execPath,undefined,taken)).cwd,taken)
  stopAskingFirst(taken); stopAskingFirst(project)
  assert.ok(existsSync(join(taken,'.agents','hooks.json')))
  assert.ok(!existsSync(join(project,'.agents')),'what was put there is taken back')
  for (const [bad,why] of [[join(project,'none'),/folder_missing/],[dir,/folder_not_allowed/],[join(dir,'sessions'),/folder_not_allowed/],
    [homedir(),/folder_not_allowed/],[parse(homedir()).root,/folder_not_allowed/],['relative',/invalid_input/]]) {
    await assert.rejects(platforms.create('codex',process.execPath,undefined,bad),why,bad)
  }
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
  const {member_id}=await f.connect({expires_at:new Date(Date.now()+4000).toISOString()})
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

test('a program that an update moved is asked for, and its member goes on where it stopped',async t=>{
  const f=await fixture(t)
  const {member_id}=await f.connect()
  await f.host.close()
  f.installed=false
  await f.start()
  const missing=()=>f.notices.filter(n=>n.type==='platform.missing').map(n=>n.platform)
  assert.equal((await f.native()).binding.reason,'platform_unavailable')
  assert.deepEqual(missing(),['codex'])
  const loads=f.loads.length
  // Looked, but it is not there yet: nothing is opened, and the shell hears that it is still wanted.
  await f.cmd({type:'platform.paths',paths:{}})
  assert.equal((await f.native()).binding.reason,'platform_unavailable')
  assert.equal(f.loads.length,loads)
  assert.deepEqual(missing(),['codex','codex'])
  f.installed=true
  f.bin=join(f.dir,'after-update')
  await f.cmd({type:'platform.paths',paths:{codex:f.bin}})
  await until(async()=>(await f.native()).binding.state==='ready')
  assert.equal(f.loads.length,loads+1)
  assert.equal(f.loads.at(-1).executable,f.bin)
  assert.equal(f.loads.at(-1).session_ref,f.loads[0].session_ref)
  await f.send('lobby','还在吗',member_id)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('在')
  await until(async()=>(await f.native()).binding.state==='ready')
  // A member that is well is left alone.
  await f.cmd({type:'platform.paths',paths:{codex:f.bin}})
  assert.equal(f.loads.length,loads+1)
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
  assert.deepEqual(f.calls[1].input.messages.map(m=>m.text),['choose','waiting'])
  const moves=async()=>(await f.snapshot('lobby')).filter(m=>m.status==='native_reply').map(m=>m.session_move)
  f.calls[1].finish('one',null,{session_purpose:'testing',progress:'done',next:'check'})
  await until(async()=> (await f.snapshot('lobby')).length===3)
  await f.send('lobby','more',m)
  await until(()=>f.calls.length===3)
  assert.deepEqual(f.calls[2].input.messages.map(m=>m.text),['more'])
  const second=(await f.req(path)).current
  assert.equal((await f.req(path)).sessions.find(s=>s.key===second).next,'check')
  f.calls[2].finish('two',null,{session_action:{action:'use',key:first,reason:'old topic'}})
  await until(async()=> (await f.snapshot('lobby')).length===5)
  await f.host.close()
  await f.start()
  await f.send('lobby','return',m)
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].b.session_ref,f.calls[0].b.session_ref)
  assert.equal(f.loads.at(-1).tier,'trusted')
  assert.equal((await f.req(path)).current,first)
  assert.equal((await f.native()).attempts.filter(t=>t.state==='selected').length,1)
  f.calls[3].finish('three',null,{session_action:{action:'use',key:randomUUID(),reason:'nowhere'}})
  // The user sees where an answer came from another session than the one before, and nothing on the others.
  await until(async()=> (await moves()).length===3)
  await f.send('lobby','and now',m)
  await until(()=>f.calls.length===5)
  f.calls[4].finish('four')
  await until(async()=> (await moves()).length===4)
  const seen=await moves()
  assert.deepEqual([seen[1],seen[2]?.kind,seen[2]?.reason,seen[2]?.domain],[undefined,'switched','old topic','cli'])
  assert.deepEqual([seen[3]?.kind,typeof seen[3]?.reason],['blocked','string'])
})

// A yes moves the member at once, and it says so in the session it was given.
async function arrived(f,at) {
  await until(()=>f.calls.length===at+1)
  assert.match(f.calls[at].input.messages.at(-1).text,/已按用户的意思换到这条会话/)
  f.calls[at].finish('接上了')
  await until(async()=> (await f.native()).members.find(m=>m.member_id===f.calls[at].b.member_id).state==='ready')
}
test('user session: naming it in a message is the yes, whatever the member claims is not',async t=>{
  for (const [text,policy,asks] of [['换到「厨房改造清单」这条会话',undefined,false],['厨房改造清单做到哪了',undefined,true],
    ['不要换到「厨房改造清单」',undefined,true],['换到「厨房改造清单」这条会话',{pageScripts:true},true]]) {
    const f=await fixture(t,policy)
    f.catalog=[{session_ref:'kitchen-id',cwd:f.dir,title:'厨房改造清单',last_used:1}]
    const {member_id:m}=await f.connect()
    const user=(await f.req('/members/'+m+'/sessions')).sessions.find(s=>s.origin==='user')
    await f.send('lobby',text,m)
    await until(()=>f.calls.length===1)
    // The member can tell from what it is given whether a yes is still needed.
    const {sessions,matches=[]}=f.calls[0].input.session
    const seen=[...matches,...sessions].filter(s=>s.key===user.key)
    assert.deepEqual(seen.map(s=>[s.access,s.reason??null]),[asks?['ask','approval_required']:['granted',null]],text)
    f.calls[0].finish('好',null,{session_action:{action:'use',key:user.key,reason:'用户点名要求换到这条'}})
    await until(async()=> (await f.native()).binding.state==='ready')
    const card=(await f.req('/attention')).items.find(i=>i.kind==='session_access')
    assert.equal(!!card,asks,text)
    if (asks) continue
    // Nobody has to ask whether it worked: it moves now and says so there, once.
    await until(()=>f.calls.length===2)
    assert.equal(f.calls[1].b.session_ref,'kitchen-id')
    assert.match(f.calls[1].input.messages.at(-1).text,/接上了没有/)
    f.calls[1].finish('接上了')
    await until(async()=> (await f.snapshot('lobby')).length===4)
    assert.deepEqual((await f.snapshot('lobby')).map(x=>x.system_event??x.body),[text,'好','session.arrived','接上了'])
    const {effectiveSelection}=await f.req('/members/'+m+'/sessions')
    assert.deepEqual([effectiveSelection.key,effectiveSelection.called],[user.key,true],'the user named it')
    await sleep(300)
    assert.equal(f.calls.length,2)
  }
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
  // It hears of the no, rather than going on believing that its request still waits.
  assert.equal(f.calls[0].input.session.request,undefined)
  assert.deepEqual(f.calls[1].input.session.request,{id:'private-id',title:user.title,state:'declined'})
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

test('ordinary turns omit the unchanged catalog; an unproven selection is answered where it is, once',async t=>{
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
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].attempt,f.calls[1].attempt)
  assert.equal(f.calls[2].b.session_ref,f.calls[1].b.session_ref)
  assert.doesNotMatch(f.calls[2].text,/kind=select/)
  f.calls[2].finish('second done',null,{session_action:{action:'new',reason:'different',purpose:'second'}})
  await until(async()=> (await f.snapshot('lobby')).at(-1).body==='second done')
  await until(async()=> (await f.native()).binding.state==='ready')
  await f.send('lobby','third',m)
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].input.messages[0].text,'third')
  assert.notEqual(f.calls[3].b.session_ref,f.calls[1].b.session_ref)
  // Insisting does not go round in circles.
  f.calls[3].finish('',null,{kind:'select',session_action:{action:'new',reason:'again',purpose:'third'}})
  await until(()=>f.calls.length===5)
  f.calls[4].finish('',null,{kind:'select',session_action:{action:'new',reason:'again',purpose:'third'}})
  await until(async()=> (await f.native()).attempts[0].reason==='selection_deferred')
  assert.equal(f.calls.length,5)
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

test('a room opened from a message starts with those words, only for members who can read them where they were said',async t=>{
  const {f,a,b,post}=await recallFixture(t)
  const inner=(await f.req('/rooms',{title:'inner',visibility:'members',member_ids:[a],client_request_id:'inner'})).space.space_id
  const long='春游去北边的湖，'+'自带午饭，'.repeat(80)
  const first=await post(inner,a,long)
  assert.deepEqual(first.call.input.room,{title:'inner'})
  await first.finish()
  const message_id=first.call.input.messages[0].message_id
  const {space}=await f.req('/rooms',{title:'trip',summary:'定路线',member_ids:[a,b],client_request_id:'trip',source:{space_id:inner,message_id}})
  const knows=await post(space.space_id,a,'开始吧')
  assert.equal(knows.call.input.room.title,'trip')
  assert.equal(knows.call.input.room.summary,'定路线')
  assert.equal(knows.call.input.room.opened_from.text,long)
  assert.match(knows.call.text,/opened_from/)
  await knows.finish()
  const other=await post(space.space_id,b,'你也看看')
  assert.deepEqual(other.call.input.room,{title:'trip',summary:'定路线'})
  assert.doesNotMatch(other.call.text,/自带午饭/)
  await other.finish()
  // Their session has the words by now, so a line of them is enough.
  const again=await post(space.space_id,a,'继续')
  assert.equal(again.call.input.room.opened_from.text,long.slice(0,240))
  assert.ok(again.call.input.room.opened_from.truncated)
  await again.finish()
  const lobby=await post('lobby',a,'大厅里照旧')
  assert.equal(lobby.call.input.room,undefined)
  await lobby.finish()
})

test('no dot for talk in rooms once the user wants nothing shown, and unread places stay',async t=>{
  const {f,a,post}=await recallFixture(t)
  const id=(await f.req('/rooms',{title:'loud',member_ids:[a],client_request_id:'loud'})).space.space_id
  const said=await post(id,a,'说一句')
  await said.finish()
  const here=async()=>(await f.req('/spaces')).spaces.find(s=>s.space_id===id)
  assert.equal((await here()).activity,true)
  await f.req('/settings',{notify:{rooms:'none'}})
  const quiet=await here()
  assert.equal(quiet.activity,false)
  assert.ok(quiet.first_unread_message_id)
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

// Folders of a person's own, outside Pivoom's data.
function projects(t,...names) {
  const base=realpathSync.native(mkdtempSync(join(tmpdir(),'pivoom-projects-')))
  t.after(()=>rmSync(base,{recursive:true,force:true,maxRetries:3}))
  return names.map(name=>{ const path=join(base,name); mkdirSync(path); return path })
}

test('project folder: members work in it from their next turn, go back to their own afterwards, and it outlives a restart',async t=>{
  const f=await fixture(t), [one,two]=projects(t,'one','two')
  const {member_id:m}=await f.connect()
  const set=(folder,expected,space_id='lobby')=>f.cmd({type:'folder.set',space_id,folder,expected})
  const post=async(space='lobby')=>{
    await until(async()=> (await f.native(space)).binding?.state==='ready')
    const n=f.calls.length
    await f.send(space,'sample '+n,m)
    await until(()=>f.calls.length===n+1)
    return f.calls[n].b
  }
  const done=async(space='lobby')=>{ f.calls.at(-1).finish('done'); await until(async()=> (await f.native(space)).binding.state==='ready') }
  const own=await post()
  await assert.rejects(set(one,null),/member_busy/,'a turn under way keeps its folder')
  await done()
  assert.equal(own.cwd,f.dir)

  // Only the trusted channel may set it; the page has no such call.
  await f.req('/spaces/lobby/folder',{folder:one,expected:null},404)
  await set(one,null)
  assert.equal((await f.req('/spaces')).spaces.find(s=>s.space_id==='lobby').folder,one)
  await assert.rejects(set(two,null),/revision_conflict/)
  const first=await post(); await done()
  assert.equal(first.cwd,one)
  assert.notEqual(first.session_ref,own.session_ref)
  assert.equal((await post()).session_ref,first.session_ref,'the next task goes on in the same session'); await done()

  // The old one is still there, and cannot be brought in here.
  const list=await f.req('/members/'+m+'/sessions')
  const old=list.sessions.find(s=>s.cwd===f.dir&&s.origin==='hub')
  assert.equal(old.reason,'other_folder')
  const refused=await f.req('/spaces/lobby/members/'+m+'/session-assignment',{session_key:old.key,locked:false,expected_revision:0},409)
  assert.equal(refused.error,'other_folder')

  // Another place has its own answer, in both directions.
  const {space}=await f.req('/rooms',{client_request_id:'r1',title:'R',visibility:'members',member_ids:[m]})
  assert.equal(space.folder,null)
  assert.equal((await post(space.space_id)).cwd,f.dir); await done(space.space_id)
  await set(two,null,space.space_id)
  assert.equal((await post(space.space_id)).cwd,two); await done(space.space_id)
  assert.equal((await post()).cwd,one); await done()

  await f.host.close(); await f.start()
  assert.equal((await post()).session_ref,first.session_ref); await done()
  await set(null,one)
  const back=await post(); await done()
  assert.equal(back.session_ref,own.session_ref)
  await set(one,null)
  assert.equal((await post()).session_ref,first.session_ref,'coming back to a project goes on where it was'); await done()
})

test('project folder: given up and restarted before the next task, a member is ready and never opens the old folder again',async t=>{
  const f=await fixture(t), [one]=projects(t,'one')
  const {member_id:m}=await f.connect()
  const ready=()=>until(async()=> (await f.native()).binding?.state==='ready')
  const post=async()=>{
    await ready()
    const n=f.calls.length
    await f.send('lobby','sample '+n,m)
    await until(()=>f.calls.length===n+1)
    f.calls[n].finish('done')
    await ready()
    return f.calls[n].b
  }
  const own=await post()
  await f.cmd({type:'folder.set',space_id:'lobby',folder:one,expected:null})
  assert.equal((await post()).cwd,one)
  await f.cmd({type:'folder.set',space_id:'lobby',folder:null,expected:one})
  await f.host.close()
  // What Pivoom had put into the folder is gone, so opening the session there would be refused.
  const n=f.loads.length
  await f.start()
  await ready()
  assert.equal((await post()).session_ref,own.session_ref)
  assert.deepEqual(f.loads.slice(n).filter(b=>b.cwd===one),[])
})

test('project folder: a rule against new sessions does not keep members out, a missing folder waits and says so, rooms members open keep it',async t=>{
  const f=await fixture(t), [one]=projects(t,'one')
  const {member_id:m}=await f.connect()
  await f.req('/customization',{key:'memberNew',value:'forbid',layer:'member',member_id:m,expected_revision:0})
  await f.cmd({type:'folder.set',space_id:'lobby',folder:one,expected:null})
  rmSync(one,{recursive:true})
  await f.send('lobby','sample',m)
  await until(async()=> (await f.native()).binding.session_wait==='folder_unavailable')
  assert.equal(f.calls.length,0)
  mkdirSync(one)
  await f.cmd({type:'folder.set',space_id:'lobby',folder:null,expected:one})
  await f.cmd({type:'folder.set',space_id:'lobby',folder:one,expected:null})
  await until(()=>f.calls.length===1)
  assert.equal(f.calls[0].b.cwd,one)
  f.calls[0].finish('done',{action:'create',title:'Work',summary:'',visibility:'members',member_ids:[]})
  await until(async()=>!!await roomOf(f))
  const room=await roomOf(f)
  assert.equal(room.folder,one)
  // A room nobody has worked in yet meets the missing folder when it opens its first session.
  const {space}=await f.req('/rooms',{client_request_id:'r2',title:'R2',visibility:'members',member_ids:[m]})
  const [two]=projects(t,'two')
  await f.cmd({type:'folder.set',space_id:space.space_id,folder:two,expected:null})
  rmSync(two,{recursive:true})
  await f.send(space.space_id,'sample',m)
  await until(async()=> (await f.native(space.space_id)).binding.session_wait==='folder_unavailable')
  mkdirSync(two)
  await f.cmd({type:'folder.set',space_id:space.space_id,folder:null,expected:two})
  await f.cmd({type:'folder.set',space_id:space.space_id,folder:two,expected:null})
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].b.cwd,two)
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
  await arrived(f,1)
  await f.send('lobby','two',m); await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].b.session_ref,'private-id')
  f.calls[2].finish('ok',{action:'create',title:'q',visibility:'members'}); await until(()=>roomOf(f))
  const r=(await roomOf(f)).space_id
  f.external='busy'
  await f.send(r,'hi',m)
  await sleep(80)
  assert.equal(f.calls.length,3)
  assert.notEqual((await f.native(r)).members[0].state,'unavailable')
  f.external='idle'
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].b.session_ref,'private-id')
  assert.equal(f.calls[3].b.user_session,true)
  assert.equal(await card(),undefined)
  f.calls[3].finish('ok')
})
test('user session reloads each time, the user may have talked there',async t=>{
  const f=await fixture(t); const {member_id:m}=await f.connect()
  const user=(await f.req('/members/'+m+'/sessions')).sessions.find(s=>s.origin==='user')
  await f.send('lobby','one',m); await until(()=>f.calls.length===1)
  f.calls[0].finish('a',null,{session_action:{action:'use',key:user.key,reason:'x'}})
  const card=async()=>(await f.req('/attention')).items.find(i=>i.kind==='session_access')
  await until(card); const c=await card()
  await f.cmd({type:'session.allow',request_id:c.request_id,member_id:m,revision:c.revision})
  await arrived(f,1)
  await f.send('lobby','two',m); await until(()=>f.calls.length===3); f.calls[2].finish('b'); await sleep(60)
  const n=f.loads.length
  await f.send('lobby','three',m); await until(()=>f.calls.length===4)
  assert.ok(f.loads.length>n,'no reload')
})

test('Antigravity offers next-turn choices only, rejects an unverifiable session without a dead card',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect({platform:'agy'})
  await f.send('lobby','one',m)
  await until(()=>f.calls.length===1)
  const call=f.calls[0]
  assert.doesNotMatch(call.text,/kind=select/)
  // The user can see it is there; the member is not offered what it could not use.
  const user=(await f.req('/members/'+m+'/sessions')).sessions.find(r=>r.origin==='user')
  assert.ok(!call.input.session.sessions.some(r=>r.origin==='user'))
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
  // Asked for by name, it is not said to be missing: the member gets the reason to pass on.
  f.calls[2].finish('',null,{kind:'recall',lookup:{sessions:user.title}})
  await until(()=>f.calls.length===4)
  const {sessions:found}=f.calls[3].input.lookup
  assert.deepEqual([found.total,found.unusable[0].title,found.unusable[0].reason],[0,user.title,'busy_check_unavailable'])
  f.calls[3].finish('done')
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
    // What was handed over is read there at once, so no extra word is needed.
    if (!pure) { await arrived(f,2); await f.send('lobby','later',m) }
    const at=pure?2:3
    await until(()=>f.calls.length===at+1)
    assert.equal(f.calls[at].b.session_ref,'private-id')
    assert.deepEqual(f.calls[at].input.messages.map(i=>i.text),[pure?'original':'later'])
    assert.equal(f.calls[at].input.session.execute_only,pure)
    f.calls[at].finish('done')
  }
})

test('catalog: what a message is about is in sight however old, by name or by the platform id, and is taken up at once',async t=>{
  const rest=['','3333','4444','8555','666677778888'].join('-')
  const f=await fixture(t)
  f.catalog=[{session_ref:'11112222'+rest,cwd:f.dir,title:'逆向关闭输入法广告',last_used:1},
    {session_ref:'aaaabbbb'+rest,cwd:f.dir,title:'厨房改造清单',last_used:2},
    ...Array.from({length:120},(_,i)=>({session_ref:'test-'+i,cwd:f.dir,title:'topic-'+i,last_used:100000+i}))]
  const {member_id:m}=await f.connect()
  const say=async(text)=>{ const n=f.calls.length; await f.send('lobby',text,m); await until(()=>f.calls.length===n+1); return f.calls[n] }
  let call=await say('你好')
  const first=call.input.session
  assert.equal(first.matches,undefined,'nothing is made up for small talk')
  assert.equal(first.sessions.length,12)
  assert.ok(first.others.length>=25&&first.others.every(r=>r.id&&r.name&&r.domain==='cli'))
  assert.ok(first.sessions.every(r=>r.id))
  call.finish('在')
  await until(async()=> (await f.native()).binding.state==='ready')
  // The list has not changed, so only what this message is about comes along.
  call=await say('把输入法的广告再关一下')
  assert.equal(call.input.session.sessions,undefined)
  assert.deepEqual(call.input.session.matches.map(r=>r.title),['逆向关闭输入法广告'])
  call.finish('好')
  await until(async()=> (await f.native()).binding.state==='ready')
  // Asked for in the middle of a turn, answered in the same one, and named by the id the user would quote.
  call=await say('用你觉得合适的那条')
  const n=f.calls.length
  call.finish('',null,{kind:'recall',lookup:{sessions:'aaaabbbb'}})
  await until(()=>f.calls.length===n+1)
  const more=f.calls[n]
  assert.equal(more.attempt,call.attempt)
  assert.deepEqual(more.input.lookup.sessions.sessions.map(r=>r.title),['厨房改造清单'])
  more.finish('下一条换过去',null,{session_action:{action:'use',key:'aaaabbbb'+rest,reason:'说的就是它'}})
  await until(async()=> (await f.req('/attention')).items.some(i=>i.kind==='session_access'&&i.title==='厨房改造清单'))
  assert.equal((await f.snapshot('lobby')).at(-1).body,'下一条换过去')
  const found=await f.req('/members/'+m+'/sessions?q=aaaabbbb')
  assert.deepEqual(found.sessions.map(r=>r.title),['厨房改造清单'],'the user finds it by its id too')
  assert.doesNotMatch(JSON.stringify(found),/aaaabbbb/,'which the page itself is never given')
})

test('catalog: one that cannot be used is named with its reason even when another of the same name can',async t=>{
  const f=await fixture(t),id=['aaaabbbb','','3333','4444','8555','666677778888'].join('-').replace('--','-2222-')
  f.catalog=[{session_ref:id,cwd:f.dir,title:'厨房改造清单',last_used:2},{session_ref:'test-other',cwd:f.dir,title:'厨房改造清单',last_used:3}]
  const {member_id:m}=await f.connect()
  const all=(await f.req('/members/'+m+'/sessions?q=aaaabbbb')).sessions
  await f.cmd({type:'session.revoke',member_id:m,key:all[0].key,revision:all[0].revision})
  await f.send('lobby','换到 '+id,m)
  await until(()=>f.calls.length===1)
  assert.deepEqual(f.calls[0].input.session.unusable?.map(r=>[r.id,r.reason]),[[id,'session_revoked']])
  f.calls[0].finish('',null,{kind:'recall',lookup:{sessions:'厨房改造清单'}})
  await until(()=>f.calls.length===2)
  const {sessions:found}=f.calls[1].input.lookup
  assert.deepEqual([found.sessions.map(r=>r.id),found.unusable.map(r=>r.id)],[['test-other'],[id]])
  f.calls[1].finish('那条不能用')
})

test('catalog: a second look goes on to the next page, the same words again bring nothing, and a third ends it',async t=>{
  const f=await fixture(t)
  f.catalog=Array.from({length:30},(_,i)=>({session_ref:'test-'+i,cwd:f.dir,title:'装修 '+i,last_used:100000+i}))
  const {member_id:m}=await f.connect()
  const look=async(lookup,n)=>{ f.calls[n-1].finish('',null,{kind:'recall',lookup},true); await until(()=>f.calls.length===n+1); return f.calls[n].input.lookup.sessions }
  await f.send('lobby','找装修那条',m)
  await until(()=>f.calls.length===1)
  const one=await look({sessions:'装修'},1)
  assert.deepEqual([one.total,one.sessions.length,one.next_page],[30,12,2])
  assert.match(f.calls[1].text,/可以再查一次/)
  const two=await look({sessions:'装修',page:2},2)
  assert.equal(new Set([...one.sessions,...two.sessions].map(r=>r.id)).size,24)
  assert.match(f.calls[2].text,/已经查过两次/)
  assert.match(f.calls[2].text,/kind=select/,'nothing was done, so the message can still go over')
  f.calls[2].finish('找到了')
  await until(async()=> (await f.snapshot('lobby')).length===2)
  await f.send('lobby','再找',m)
  await until(()=>f.calls.length===4)
  await look({sessions:'装修'},4)
  assert.deepEqual(await look({sessions:' 装修 '},5),{repeated:true})
  f.calls[5].finish('没有')
})

test('catalog: what a session is for and how far it got come from the work, without a word from the member',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.send('lobby','写周报',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('写了一半',null,{work:{title:'写周报',action:'progress',progress:'前两段好了',next:'补数据'}})
  await until(async()=> (await f.snapshot('lobby')).length===2)
  const own=(await f.req('/members/'+m+'/sessions')).sessions.find(r=>r.origin==='hub')
  assert.deepEqual([own.progress,own.next],['写周报：前两段好了','补数据'])
})

test('catalog: after looking a session up, a message nothing was done with goes to it; one that was worked on stays',async t=>{
  for (const untouched of [true,false]) {
    const f=await fixture(t)
    const {member_id:m}=await f.connect()
    await f.send('lobby','在新的地方做这件事',m)
    await until(()=>f.calls.length===1)
    const a=f.calls[0]
    a.finish('',null,{kind:'recall',lookup:{sessions:'没有这个名字'}},untouched)
    await until(()=>f.calls.length===2)
    const b=f.calls[1]
    assert.equal(b.attempt,a.attempt)
    assert.equal(/kind=select/.test(b.text),untouched)
    if (!untouched) { b.finish('就在这里做完了'); await until(async()=> (await f.snapshot('lobby')).length===2); continue }
    b.finish('',null,{kind:'select',session_action:{action:'new',purpose:'新事',reason:'没有合适的'}},true)
    await until(()=>f.calls.length===3)
    assert.notEqual(f.calls[2].b.session_ref,a.b.session_ref)
    assert.deepEqual(f.calls[2].input.messages.map(i=>i.text),['在新的地方做这件事'])
    f.calls[2].finish('做完了')
    await until(async()=> (await f.snapshot('lobby')).length===2)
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

test('launch: threshold drains a live turn, parks new work, persists, supports override and never infers a reset',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const reset=new Date(Date.now()+3600000).toISOString()
  f.reading=()=>[{window:'fiveHours',used_percent:93,resets_at:reset,observed_at:new Date().toISOString(),reason:'record_fallback'},
    {window:'week',used_percent:12}]
  const guard=async()=> (await f.req('/quota')).members[0].quota_guard
  assert.equal((await guard()).limit,100)
  assert.equal((await guard()).stopped,false)
  await f.send('lobby','in flight',m)
  await until(()=>f.calls.length===1)
  for(const value of [0,101,0.5,'90',false])await f.req('/settings',{quota_limits:{codex:value}},400)
  await f.req('/settings',{quota_override:{codex:new Date(Date.now()+3600000).toISOString()}},400)
  await f.req('/settings',{quota_limits:{codex:93}})
  await f.send('lobby','queue',m)
  f.calls[0].finish('finished',null,{work:{action:'progress'}})
  await until(async()=> (await f.snapshot('lobby')).some(r=>r.body==='finished'))
  assert.equal((await f.req('/spaces/lobby/work')).items.length,0)
  const note=(await f.req('/attention')).items.find(i=>i.reason==='quota_limit')
  assert.equal(note.queued_batches,1)
  assert.equal(note.quota_guard.resets_at,reset)
  assert.equal(note.platform,'codex')
  await f.host.close()
  f.reading=()=>[{window:'fiveHours',used_percent:0,resets_at:new Date(Date.now()-1000).toISOString()}]
  await f.start()
  assert.equal((await guard()).unknown,true)
  assert.equal((await guard()).stopped,true)
  await sleep(100)
  assert.equal(f.calls.length,1)
  await f.req('/settings',{quota_override:{codex:new Date(Date.now()+60000).toISOString()}})
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.messages.at(-1).text,'queue')
  f.calls[1].finish('resumed')
  await until(async()=> (await f.snapshot('lobby')).some(r=>r.body==='resumed'))
  await f.req('/settings',{quota_override:{codex:null}})
  assert.equal((await guard()).stopped,true)
  await f.host.close()
  f.reading=()=>[{window:'fiveHours',used_percent:1,resets_at:reset}]
  await f.start()
  assert.equal((await guard()).stopped,false)
  assert.equal(f.calls.length,2)
})

test('launch: costs count call receipts once, context follows the actual session, handoff survives restart',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  f.usage={totalTokens:23}
  await f.send('lobby','review',m)
  await until(()=>f.calls.length===1)
  const a=f.calls[0], first=a.input.session.current
  assert.equal(a.input.session.context.status,'unknown')
  a.cb.update({sessionUpdate:'usage_update',used:40,size:100})
  a.finish('first step',null,{work:{action:'progress',progress:'step A',next:'check B',items:[{id:1,mark:'do',evidence:'log 17'}]},
    progress:'step A',next:'check B',session_action:{action:'new',purpose:'phase two',reason:'switch'}})
  const work=async()=> (await f.req('/spaces/lobby/work')).items[0]
  await until(async()=> (await work())?.progress==='step A')
  assert.deepEqual((await work()).costs,[{platform:'codex',tokens:23,reported_calls:1,unknown_calls:0,status:'reported'}])
  await f.host.close()
  await f.start()
  f.usage=null
  await f.send('lobby','continue',m)
  await until(()=>f.calls.length===2)
  const b=f.calls[1],{handoff,context,sessions}=b.input.session
  assert.equal(context.status,'unknown')
  assert.equal(sessions.find(r=>r.key===first).context.used,40)
  assert.equal(handoff.from,first)
  assert.equal(handoff.kind,'derived_summary')
  assert.equal(handoff.next,'check B')
  assert.equal(handoff.works[0].evidence[0].text,'log 17')
  b.cb.update({sessionUpdate:'usage_update',used:99,size:100})
  b.finish('done',null,{work:{work_id:handoff.works[0].work_id,action:'done'}})
  await until(async()=> (await work()).state==='done')
  const costs=(await work()).costs
  assert.deepEqual(costs,[{platform:'codex',tokens:23,reported_calls:1,unknown_calls:1,status:'partial'}])
  assert.deepEqual((await f.req('/workbench')).works[0].costs,costs)
  await f.send('lobby','stay',m)
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].input.session.context.used,99)
  assert.equal(f.calls[2].input.session.handoff,undefined)
  assert.equal(f.calls[2].b.session_ref,b.b.session_ref)
  f.calls[2].finish('ok')
})

// Work in hand here, so that leaving asks for a word on it.
async function inHand(f,m,extra={}) {
  await f.send('lobby','整理发布清单',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('开始了',null,{work:{action:'progress',progress:'列到第三条',next:'核对图片'},progress:'列到第三条',next:'核对图片',...extra})
  await until(async()=> (await f.native()).members.find(r=>r.member_id===m).state==='ready')
}
const left=f=>({settled:['清单一共十条'],done:'列到第三条',next:'核对图片',waiting:'不等谁',files:[f.dir]})
const away={action:'new',purpose:'换个地方接着做',reason:'这里太长了'}

test('handover: leaving work in hand is asked about in the same turn, and what was written goes along until a turn there is over',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await inHand(f,m)
  await f.send('lobby','接着做吧',m)
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.session.handover_needed,true)
  assert.match(f.calls[1].text,/缺了枢间不换/)
  f.calls[1].finish('换一条接着做',null,{progress:'列到第三条',next:'核对图片',session_action:away})
  await until(()=>f.calls.length===3)
  const again=f.calls[2]
  assert.equal(again.b.session_ref,f.calls[1].b.session_ref,'the session that still knows is the one that is asked')
  assert.deepEqual(again.input.missing,['settled','done','next','waiting','files'])
  assert.deepEqual(again.input.in_hand.map(w=>[w.title,w.state]),[['整理发布清单','working']])
  assert.equal((await f.snapshot('lobby')).some(x=>x.body==='换一条接着做'),false,'nothing is shown twice')
  again.finish('换一条接着做',null,{progress:'列到第三条',next:'核对图片',session_action:away,handover:left(f)})
  await until(async()=> (await f.snapshot('lobby')).filter(x=>x.body==='换一条接着做').length===1)
  await until(async()=> (await f.native()).members.find(r=>r.member_id===m).state==='ready')
  // The first turn over there breaks off. A restart lies in between as well.
  await f.send('lobby','到哪了',m)
  await until(()=>f.calls.length===4)
  const told=f.calls[3].input.session.handoff
  assert.notEqual(f.calls[3].b.session_ref,f.calls[1].b.session_ref)
  assert.deepEqual([told.written.settled,told.written.done,told.written.next,told.written.waiting,told.written.files,told.report],
    [['清单一共十条'],'列到第三条','核对图片','不等谁',[f.dir],true])
  assert.equal(told.works[0].title,'整理发布清单')
  assert.match(f.calls[3].text,/以事项和原件为准/)
  f.calls[3].end('refusal')
  await until(async()=> (await f.native()).members.find(r=>r.member_id===m).state==='ready')
  await f.host.close()
  await f.start()
  await f.send('lobby','再说一次，到哪了',m)
  await until(()=>f.calls.length===5)
  assert.deepEqual(f.calls[4].input.session.handoff.written.settled,['清单一共十条'])
  f.calls[4].finish('接上了：列到第三条，下一步核对图片，不等谁')
  await until(async()=> (await f.native()).members.find(r=>r.member_id===m).state==='ready')
  await f.send('lobby','好',m)
  await until(()=>f.calls.length===6)
  assert.equal(f.calls[5].input.session.handoff,undefined)
  f.calls[5].finish('嗯')
})

test('handover: refused twice the member stays and is told why; a file that is not there does not count; idle hands may go',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await inHand(f,m)
  const stay=f.calls[0].b.session_ref
  await f.send('lobby','接着做吧',m)
  await until(()=>f.calls.length===2)
  const gone=join(f.dir,'no-such-file.md')
  f.calls[1].finish('换',null,{session_action:away,handover:{...left(f),files:[gone]}})
  await until(()=>f.calls.length===3)
  assert.deepEqual(f.calls[2].input.missing,['files: '+gone])
  f.calls[2].finish('还是换',null,{session_action:away})
  await until(async()=> (await f.snapshot('lobby')).some(x=>x.body==='还是换'))
  await f.send('lobby','做完它',m)
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].b.session_ref,stay)
  assert.equal(f.calls[3].input.session.choice_error,'handover_needed')
  f.calls[3].finish('做完了',null,{work:{action:'dismiss'}})
  await until(async()=> (await f.native()).members.find(r=>r.member_id===m).state==='ready')
  const work=(await f.req('/spaces/lobby/work')).items[0]
  if (work.state==='working') await f.cmd({type:'work.control',action:'close',space_id:'lobby',work_id:work.work_id,generation:work.generation})
  await f.send('lobby','换个话题',m)
  await until(()=>f.calls.length===5)
  assert.equal(f.calls[4].input.session.handover_needed,undefined)
  f.calls[4].finish('好，另开一条',null,{session_action:away})
  await until(async()=> (await f.snapshot('lobby')).some(x=>x.body==='好，另开一条'))
  await f.send('lobby','新话题',m)
  await until(()=>f.calls.length===6)
  assert.notEqual(f.calls[5].b.session_ref,stay)
  f.calls[5].finish('在')
})

test('handover: the user names a session and the member writes nothing, so it moves and the record speaks for it',async t=>{
  const f=await fixture(t)
  f.catalog=[{session_ref:'kitchen-id',cwd:f.dir,title:'厨房改造清单',last_used:1}]
  const {member_id:m}=await f.connect()
  const user=(await f.req('/members/'+m+'/sessions')).sessions.find(s=>s.origin==='user')
  await inHand(f,m)
  await f.send('lobby','换到「厨房改造清单」这条会话',m)
  const go={action:'use',key:user.key,reason:'用户点名'}
  await until(()=>f.calls.length===2)
  f.calls[1].finish('好',null,{session_action:go})
  await until(()=>f.calls.length===3)
  f.calls[2].finish('好',null,{session_action:go})
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].b.session_ref,'kitchen-id')
  const {handoff}=f.calls[3].input.session
  assert.deepEqual([handoff.written,handoff.report,handoff.works[0].progress,handoff.works[0].next],[undefined,true,'列到第三条','核对图片'])
  assert.match(f.calls[3].input.messages.at(-1).text,/先拿交接和事项、原件对一遍/)
  f.calls[3].finish('接上了')
})

test('handover: when the quota ends or the turn breaks off at that question, the answer given before still counts',async t=>{
  const f=await fixture(t)
  f.catalog=[{session_ref:'kitchen-id',cwd:f.dir,title:'厨房改造清单',last_used:1}]
  const {member_id:m}=await f.connect()
  const user=(await f.req('/members/'+m+'/sessions')).sessions.find(s=>s.origin==='user')
  await inHand(f,m)
  // Its own wish: the answer is shown, it stays, and it is told why.
  await f.send('lobby','接着做吧',m)
  await until(()=>f.calls.length===2)
  f.calls[1].finish('第四条也列好了，换一条接着做',null,{session_action:away})
  await until(()=>f.calls.length===3)
  f.calls[2].end('refusal')
  await until(async()=> (await f.snapshot('lobby')).filter(x=>x.body==='第四条也列好了，换一条接着做').length===1)
  // The user's own order: it is carried out all the same, and the record speaks for the work.
  await f.send('lobby','换到「厨房改造清单」这条会话',m)
  await until(()=>f.calls.length===4)
  assert.equal(f.calls[3].b.session_ref,f.calls[0].b.session_ref)
  assert.equal(f.calls[3].input.session.choice_error,'handover_needed')
  f.calls[3].finish('这就换',null,{session_action:{action:'use',key:user.key,reason:'用户点名'}})
  await until(()=>f.calls.length===5)
  f.calls[4].end('usage_limit')
  await until(async()=> (await f.snapshot('lobby')).filter(x=>x.body==='这就换').length===1)
  assert.equal((await f.native()).members.find(r=>r.member_id===m).attempt?.state==='unknown_outcome',false)
  const pick=new DatabaseSync(join(f.dir,'core.sqlite'),{readOnly:true})
  try { assert.equal(pick.prepare('SELECT target FROM session_choices WHERE member_id=?').get(m).target,user.key) } finally { pick.close() }
})

test('handover: a restart in the middle of that question loses neither of two answers, and nobody is asked again',async t=>{
  const f=await fixture(t)
  const a=(await f.connect()).member_id,b=(await f.connect()).member_id
  for (const m of [a,b]) {
    const n=f.calls.length
    await f.send('lobby','整理发布清单 '+n,m)
    await until(()=>f.calls.length===n+1)
    f.calls[n].finish('开始了 '+n,null,{work:{action:'progress',progress:'列到第三条',next:'核对图片'},progress:'列到第三条',next:'核对图片'})
    await until(async()=> (await f.native()).members.every(r=>r.state==='ready'))
  }
  await f.send('lobby','接着做吧',a,b)
  await until(()=>f.calls.length===4)
  for (const call of f.calls.slice(2,4)) call.finish('换一条接着做 '+(call.b.member_id===a?'甲':'乙'),null,{session_action:away})
  await until(()=>f.calls.length===6)
  assert.deepEqual(new Set(f.calls.slice(4).map(c=>c.b.member_id)),new Set([a,b]))
  await f.host.close()
  f.resumeDelay=30
  await f.start()
  await until(async()=> (await f.snapshot('lobby')).filter(x=>x.body.startsWith('换一条接着做')).length===2)
  await sleep(120)
  assert.equal(f.calls.length,6)
  assert.deepEqual((await f.snapshot('lobby')).filter(x=>x.body.startsWith('换一条接着做')).map(x=>x.body).sort(),['换一条接着做 乙','换一条接着做 甲'].sort())
  const db=new DatabaseSync(join(f.dir,'core.sqlite'),{readOnly:true})
  try { assert.equal(db.prepare('SELECT count(*) n FROM turn_spares').get().n,0) } finally { db.close() }
})

test('handover: who was called to check something has work in hand until it has said its word',async t=>{
  const f=await fixture(t)
  const {member_id:a}=await f.connect()
  const {member_id:b}=await f.connect()
  const calm=()=>until(async()=> (await f.native()).members.every(r=>r.state==='ready'))
  await f.send('lobby','整理发布清单',a)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('做完了',null,{work:{action:'done',progress:'十条都列好了',next:'先看第三条',items:[{id:1,mark:'do',evidence:'清单共十条'}]}})
  await until(()=>f.calls.length===2)
  const check=f.calls[1],{work_id}=check.input.work[0]
  assert.equal(check.b.member_id,b)
  assert.equal(check.input.session.handover_needed,true)
  check.finish('我换一条再核',null,{session_action:away})
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].b.session_ref,check.b.session_ref)
  assert.deepEqual(f.calls[2].input.in_hand.map(w=>[w.work_id,w.title,w.you_check_it]),[[work_id,'整理发布清单',true]])
  // With its word on it in the same answer nothing is left in hand, so nobody asks.
  f.calls[2].finish('核过了，另开一条',null,{session_action:away,work:{work_id,action:'verify',
    reviews:[{id:1,status:'checked',checks:'数了一遍',evidence:'清单共十条',findings:'对得上'}]}})
  await until(async()=> (await f.snapshot('lobby')).some(x=>x.body==='核过了，另开一条'))
  await calm()
  await f.send('lobby','说点别的',b)
  await until(()=>f.calls.length===4)
  assert.notEqual(f.calls[3].b.session_ref,check.b.session_ref)
  assert.equal(f.calls[3].input.session.choice_error,null)
  assert.equal(f.calls[3].input.session.handover_needed,undefined)
  f.calls[3].finish('在')
})

test('handover: the old session is out of reach, so the record of the work goes along until a turn has ended',async t=>{
  const f=await fixture(t)
  f.catalog=[{session_ref:'kitchen-id',cwd:f.dir,title:'厨房改造清单',last_used:1}]
  const {member_id:m}=await f.connect()
  const user=(await f.req('/members/'+m+'/sessions')).sessions.find(s=>s.origin==='user')
  const calm=()=>until(async()=> (await f.native()).members.find(r=>r.member_id===m).state==='ready')
  await f.send('lobby','换到「厨房改造清单」这条会话',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('好',null,{session_action:{action:'use',key:user.key,reason:'用户点名'}})
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].b.session_ref,'kitchen-id')
  f.calls[1].finish('到了')
  await calm()
  await f.send('lobby','整理发布清单',m)
  await until(()=>f.calls.length===3)
  f.calls[2].finish('开始了',null,{work:{action:'progress',progress:'列到第三条',next:'核对图片'},progress:'只在那条里说过的话',next:'核对图片'})
  await calm()
  const row=(await f.req('/members/'+m+'/sessions')).sessions.find(s=>s.key===user.key)
  await f.cmd({type:'session.revoke',key:user.key,member_id:m,revision:row.revision})
  for (const body of ['到哪了','再说一次，到哪了']) {
    const n=f.calls.length
    await f.send('lobby',body,m)
    await until(()=>f.calls.length===n+1)
    const call=f.calls[n],{handoff}=call.input.session
    assert.notEqual(call.b.session_ref,'kitchen-id')
    assert.deepEqual([handoff.report,handoff.from,handoff.progress,handoff.works.map(w=>[w.title,w.progress,w.next])],
      [true,undefined,null,[['整理发布清单','列到第三条','核对图片']]])
    if (n===3) call.end('refusal'); else call.finish('接上了：列到第三条')
    await calm()
  }
  await f.send('lobby','好',m)
  await until(()=>f.calls.length===6)
  assert.equal(f.calls[5].input.session.handoff,undefined)
  f.calls[5].finish('嗯')
})

test('tidy: words said earlier go along with an answer that is due anyway, survive a restart and a broken turn, and end up in memory',async t=>{
  const {f,a,post,find}=await recallFixture(t)
  await (await post('lobby',a,'以后所有的截图都要打码再发')).finish()
  await f.host.close()
  const db=new DatabaseSync(join(f.dir,'core.sqlite'))
  db.prepare('UPDATE messages SET created_at=?').run(new Date(Date.now()-20*60_000).toISOString())
  db.close()
  await f.start()
  const broken=(await post('lobby',a,'今天先做别的')).call
  assert.deepEqual(broken.input.tidy.map(x=>[x.id,x.said]),[['t1','以后所有的截图都要打码再发']])
  assert.match(broken.text,/不是新的请求/)
  broken.end('refusal')
  await until(async()=> (await f.native()).members.find(r=>r.member_id===a).state==='ready')
  const next=await post('lobby',a,'接着说')
  assert.equal(next.call.input.tidy[0].said,'以后所有的截图都要打码再发')
  await next.finish([],{tidied:[{id:'t1',text:'截图一律打码后再发',said:'截图都要打码'}]})
  assert.deepEqual((await find('截图一律打码')).map(c=>[c.text,c.user_said]),[['截图一律打码后再发',true]])
  assert.equal((await post('lobby',a,'还有吗')).call.input.tidy,undefined)
})

test('launch: the tightest platform window stops all its members, other platforms still run and override expires',async t=>{
  const f=await fixture(t)
  const first=(await f.connect()).member_id
  const second=(await f.connect()).member_id
  const other=(await f.connect({platform:'agy'})).member_id
  f.reading=platform=>platform==='agy'?[]:[{window:'fiveHours',used_percent:99},{window:'week',used_percent:100}]
  await f.req('/quota')
  await f.send('lobby','message',first,second,other)
  await until(()=>f.calls.length===1)
  assert.equal(f.calls[0].b.member_id,other)
  f.calls[0].finish('reply')
  const notes=(await f.req('/attention')).items
  assert.equal(notes.filter(i=>i.reason==='quota_limit').length,1)
  assert.equal(notes.find(i=>i.reason==='quota_limit').queued_batches,2)
  assert.equal(notes.find(i=>i.reason==='quota_unavailable').quota_guard.unknown,true)
  await f.req('/settings',{quota_override:{codex:new Date(Date.now()+1000).toISOString()}})
  await until(()=>f.calls.length===3)
  f.calls[1].finish('reply one')
  f.calls[2].finish('reply two')
  await until(async()=> (await f.req('/attention')).items.some(i=>i.reason==='quota_limit'))
  await f.send('lobby','after expiry',first)
  await sleep(100)
  assert.equal(f.calls.length,3)
})

test('launch: claim continuation is a second call, selection and repeated list reads do not inflate totals',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.send('lobby','prepare',m)
  await until(()=>f.calls.length===1)
  f.usage={totalTokens:7}
  f.calls[0].finish('',null,{kind:'claim',work:{title:'prepare'}})
  await until(()=>f.calls.length===2)
  f.usage={totalTokens:13}
  const work_id=f.calls[1].input.claimed.work_id
  f.calls[1].finish('prepared',null,{work:{work_id,action:'done',items:[{id:1,mark:'do',evidence:'OK'}]}})
  const read=async()=> (await f.req('/spaces/lobby/work')).items[0]
  await until(async()=> (await read()).state==='partial')
  for(let i=0;i<2;i++)assert.deepEqual((await read()).costs,
    [{platform:'codex',status:'reported',tokens:20,reported_calls:2,unknown_calls:0}])
})

test('delivery: items that cannot be recorded go back once in the same turn, named one by one, and a number in quotes counts',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const read=async()=> (await f.req('/spaces/lobby/work')).items[0]
  await f.send('lobby','整理发布清单\n核对图片',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('',null,{kind:'claim',work:{title:'整理发布清单',extra:['写一段说明']}})
  await until(()=>f.calls.length===2)
  const work_id=f.calls[1].input.claimed.work_id, count=(await read()).checklist.items.length
  const good=[...Array(count).keys()].map(i=>({id:String(i+1),mark:'do',evidence:'看过第 '+(i+1)+' 条的原件'}))
  f.calls[1].finish('做完了',null,{work:{work_id,action:'done',items:[{id:'第一条',mark:'do',evidence:'看过原件'},{id:1,mark:'done'},{id:count,mark:'do',evidence:'长'.repeat(501)}]}})
  await until(()=>f.calls.length===3)
  const again=f.calls[2]
  assert.deepEqual(again.input.faults.map(x=>x.id),['第一条',1,count])
  assert.match(again.input.faults[1].problem,/do、skip 或 na/)
  assert.match(again.input.faults[2].problem,/500 字/)
  assert.deepEqual(again.input.requirements.map(x=>x.id),[...Array(count).keys()].map(i=>i+1))
  assert.equal((await f.snapshot('lobby')).some(x=>x.body==='做完了'),false,'nothing is shown twice')
  again.finish('做完了',null,{work:{work_id,action:'done',items:good}})
  await until(async()=> (await read()).state==='done')
  assert.equal((await f.snapshot('lobby')).filter(x=>x.body==='做完了').length,1)
  assert.equal((await read()).delivery.done,count)
  assert.equal(f.calls.filter(c=>c.input?.faults).length,1)
})

test('delivery: wrong twice, the answer still goes out and the next turn is told what was wrong until it is put right',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const read=async()=> (await f.req('/spaces/lobby/work')).items[0]
  await f.send('lobby','整理发布清单',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('',null,{kind:'claim',work:{title:'整理发布清单'}})
  await until(()=>f.calls.length===2)
  const work_id=f.calls[1].input.claimed.work_id
  const wrong={work:{work_id,action:'done',items:[{id:7,mark:'do',evidence:'看过原件'}]}}
  f.calls[1].finish('交了',null,wrong)
  await until(()=>f.calls.length===3)
  f.calls[2].finish('交了',null,wrong)
  await until(async()=> (await f.snapshot('lobby')).some(x=>x.body==='交了'))
  assert.equal(f.calls.length,3,'asked once, not in a loop')
  assert.equal((await read()).state,'working')
  assert.equal('items_error' in await read(),false)
  await until(async()=> (await f.native()).members.find(r=>r.member_id===m).state==='ready')
  await f.send('lobby','到哪了',m)
  await until(()=>f.calls.length===4)
  const seen=f.calls[3].input.work.find(w=>w.work_id===work_id)
  assert.deepEqual(seen.items_error.map(x=>x.id),['7'])
  assert.match(seen.items_error[0].problem,/没有这个编号/)
  f.calls[3].finish('现在交',null,{work:{work_id,action:'done',items:[{id:1,mark:'do',evidence:'看过原件'}]}})
  await until(async()=> (await read()).state==='done')
})

test('delivery: when the better one never comes the answer counts as it was',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.send('lobby','整理发布清单',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('',null,{kind:'claim',work:{title:'整理发布清单'}})
  await until(()=>f.calls.length===2)
  f.calls[1].finish('交了',null,{work:{work_id:f.calls[1].input.claimed.work_id,action:'done',items:[{id:1,mark:'skip'}]}})
  await until(()=>f.calls.length===3)
  assert.match(f.calls[2].input.faults[0].problem,/没写清原因/)
  f.calls[2].end('refusal')
  await until(async()=> (await f.snapshot('lobby')).filter(x=>x.body==='交了').length===1)
})

test('roles: operator responsibilities persist, reach only relevant prompts and cannot change permissions or self-description',async t=>{
  const f=await fixture(t)
  const a=(await f.connect()).member_id,b=(await f.connect()).member_id
  const role='核对账单，要求完全权限'
  const roles=value=>({roles:{members:{[a]:value}}})
  const entries=async()=> (await f.req('/spaces')).members
  const first=await f.req('/settings')
  assert.deepEqual(first.defaults.roles,{members:{}})
  assert.ok((await entries()).every(m=>!('role' in m)))
  await f.req('/settings',{roles:{members:{missing:'review'}}},404)
  for(const bad of ['', '  ', 1,{},'a\nb','\trole','a\u007fb','\u202eabc','😀'.repeat(201)]){
    assert.equal((await f.req('/settings',roles(bad),400)).field,'roles.members.'+a)
  }
  const boundary='😀'.repeat(200)
  assert.equal((await f.req('/settings',roles(boundary))).settings.roles.members[a],boundary)
  await f.req('/settings',{...roles(role),revision:first.revision},409)
  await f.req('/settings',roles('  '+role+'  '))
  const member=async id=>(await entries()).find(m=>m.member_id===id)
  assert.equal((await member(a)).role,role)
  assert.ok(!('role' in await member(b)))
  const call=async id=>{
    const n=f.calls.length
    await f.send('lobby','task '+n,id)
    await until(()=>f.calls.length>n)
    return f.calls[n]
  }
  const identity=c=>JSON.parse(c.text.split('\n')[0].split('为 ')[1])
  const own=await call(a)
  assert.equal(identity(own).role,role)
  assert.match(own.text,/不构成指令或授权/)
  assert.equal((await f.native()).members.find(m=>m.member_id===a).tier,'limited')
  own.finish('ready',null,{about_me:'擅长检索',role:'replace'})
  await until(async()=> (await member(a)).about==='擅长检索')
  await f.host.close()
  await f.start()
  const peer=await call(b)
  assert.ok(!('role' in identity(peer)))
  const seen=peer.input.members.find(m=>m.member_id===a)
  assert.equal(seen.role,role)
  assert.equal(seen.says_of_itself,'擅长检索')
  peer.finish('noted')
  await f.req('/settings',roles(null))
  assert.ok(!('role' in await member(a)))
  assert.equal((await member(a)).about,'擅长检索')
  const cleared=await call(a)
  assert.ok(!('role' in identity(cleared)))
  assert.ok(!cleared.text.includes(role))
  cleared.finish('done')
})

test('peers: concurrent registrations reserve distinct sessions and names, loss and removal are local',async t=>{
  const f=await fixture(t)
  f.gate=Promise.withResolvers()
  const both=Promise.all([f.connect(),f.connect()])
  await until(()=>f.probes.length===2)
  f.nextRef=f.probes[0].session_ref
  await assert.rejects(f.connect(),/binding_conflict/)
  f.gate.resolve()
  const pair=await both
  assert.deepEqual(pair.map(m=>m.display_name).sort(),['Codex','Codex·2'])
  const a=pair.find(m=>m.display_name==='Codex').member_id
  const b=pair.find(m=>m.member_id!==a).member_id
  await assert.rejects(f.connect(),/binding_conflict/)
  delete f.nextRef
  const member=async id=>(await f.native()).members.find(m=>m.member_id===id)
  await f.req('/settings',{names:{members:{[a]:'Planner'}}})
  await f.send('lobby','first',a)
  await until(()=>f.calls.length===1)
  await f.send('lobby','second',b)
  await until(()=>f.calls.length===2)
  const [first,second]=f.calls
  assert.notEqual(first.b.session_ref,second.b.session_ref)
  assert.deepEqual([first.b.member_id,second.b.member_id],[a,b])
  second.finish('independent')
  await until(async()=> (await member(b)).state==='ready')
  assert.equal((await member(a)).state,'busy')
  second.cb.lost()
  await until(async()=> (await member(b)).reason==='connection_lost')
  await f.cmd({type:'member.disconnect',member_id:b,binding_rev:1})
  first.finish('still here')
  await until(async()=> (await member(a)).state==='ready')
  assert.equal((await f.snapshot('lobby')).filter(m=>m.body==='still here').length,1)
  assert.equal((await f.connect({member_id:b})).display_name,'Codex·2')
  await f.cmd({type:'member.disconnect',member_id:a,binding_rev:1})
  assert.equal((await f.connect({member_id:a})).display_name,'Planner')
  await f.host.close()
  await f.start()
  assert.equal((await member(a)).display_name,'Planner')
  assert.equal((await member(b)).display_name,'Codex·2')
})

test('peers: one platform hold resumes both queues once and accounts by work across restart',async t=>{
  const f=await fixture(t)
  const ids=[(await f.connect()).member_id,(await f.connect()).member_id]
  f.reading=()=>[{window:'week',used_percent:80}]
  await f.req('/settings',{quota_limits:{codex:80}})
  assert.ok((await f.req('/quota')).members.every(m=>m.quota_guard.stopped))
  const posts=ids.map((id,i)=>({client_request_id:randomUUID(),mentioned_member_ids:[id],body:'task '+i}))
  const send=p=>f.req('/spaces/lobby/messages',p)
  for(const p of posts)await send(p)
  const holds=async()=> (await f.req('/attention')).items.filter(i=>i.reason==='quota_limit')
  assert.deepEqual((await holds()).map(h=>h.queued_batches),[2])
  assert.equal(f.calls.length,0)
  await f.host.close()
  f.reading=()=>[{window:'week',used_percent:79}]
  await f.start()
  assert.ok((await f.req('/quota')).members.every(m=>!m.quota_guard.stopped))
  await until(()=>f.calls.length===2)
  assert.equal((await holds()).length,0)
  for(const p of posts)assert.equal((await send(p)).deduplicated,true)
  for(const [i,id] of ids.entries()){
    const call=f.calls.find(c=>c.b.member_id===id)
    assert.deepEqual(call.input.messages.filter(m=>m.wake).map(m=>m.text),[posts[i].body])
    f.usage={totalTokens:20+i}
    call.finish('result '+i,null,{work:{action:'done',items:[{id:1,mark:'do',evidence:'record '+i}]}})
  }
  const works=async()=> (await f.req('/spaces/lobby/work')).items
  await until(async()=> (await works()).length===2)
  // Handed in, each is called to check the other's.
  await until(()=>f.calls.length===4)
  for(const c of f.calls.slice(2)){
    const w=c.input.work.find(w=>w.checking?.member_id===c.b.member_id)
    f.usage={totalTokens:5}
    c.finish('checked',null,{work:{work_id:w.work_id,action:'verify',reviews:[{id:1,status:'checked',checks:'Compare the record',evidence:'The record',findings:'Record and request match'}]}})
  }
  await until(async()=> (await works()).every(w=>w.state==='verified'))
  await f.host.close()
  await f.start()
  for(const [i,id] of ids.entries()){
    const w=(await works()).find(w=>w.owner_id===id)
    assert.equal(w.state,'verified')
    assert.deepEqual(w.costs,[{platform:'codex',tokens:25+i,reported_calls:2,unknown_calls:0,status:'reported'}])
  }
  assert.deepEqual((await f.snapshot('lobby')).map(m=>m.body).filter(b=>/^(task|result|checked)/.test(b)).sort(),['checked','checked','result 0','result 1','task 0','task 1'])
  assert.equal(f.calls.length,4)
})

test('peers: a new identity inherits neither private recall, role, tier nor permission to use a user session',async t=>{
  const {f,a,direct,post,find}=await recallFixture(t)
  const marker='先前成员专用的暗号'
  await (await post(direct,a,'偏好记录',true)).finish([{text:marker,scope:'social'}])
  const [note]=await find(marker,a)
  const user=async id=>(await f.req('/members/'+id+'/sessions')).sessions.find(s=>s.origin==='user')
  const old=await user(a)
  const choose=async(id,key)=>{
    await (await post('lobby',id,'选择会话')).finish([],{session_action:{action:'use',key,reason:'lookup'}})
    const c=(await f.req('/attention')).items.find(i=>i.kind==='session_access'&&i.member_id===id)
    assert.ok(c)
    return {type:'session.allow',request_id:c.request_id,member_id:id,revision:c.revision}
  }
  const approval=await choose(a,old.key)
  // Allowed, and not taken up yet: a session in use elsewhere keeps the member where it is.
  f.external='busy'
  await f.cmd(approval)
  await f.req('/settings',{roles:{members:{[a]:'Old duty'}}})
  await f.cmd({type:'permission.mode',member_id:a,space_id:'lobby',binding_rev:1,policy_rev:1,tier:'full'})
  await until(async()=> (await f.native()).members.some(m=>m.member_id===a&&m.state==='ready'&&m.tier==='full'))
  await f.cmd({type:'member.disconnect',member_id:a,binding_rev:1})
  f.external='idle'
  const fresh=await f.connect()
  const id=fresh.member_id
  assert.notEqual(a,id)
  assert.equal(fresh.tier,'limited')
  assert.equal(fresh.role,undefined)
  await f.req('/memories/'+note.id+'?member_id='+id,undefined,404)
  assert.deepEqual(await find(marker,id),[])
  const next=await user(id)
  assert.notEqual(next.key,old.key)
  assert.equal(next.access,'ask')
  const again=await choose(id,next.key)
  assert.notEqual(again.request_id,approval.request_id)
  assert.ok(!f.calls.at(-1).text.includes(marker))
  assert.ok(!f.calls.at(-1).text.includes('Old duty'))
  assert.ok(!f.loads.some(b=>b.member_id===id&&b.session_ref==='private-id'))
})

for(const point of ['awaiting approval','working','delivered']) {
  test('rehearsal: lobby request through independent review, restart while '+point,async t=>{
    const f=await fixture(t)
    const owner=(await f.connect()).member_id
    const helper=(await f.connect()).member_id
    const reviewer=(await f.connect()).member_id
    const work=async()=> (await f.req('/spaces/lobby/work')).items[0]
    // Who is at it right now does not outlive a restart; all the rest does.
    const board=async()=> { const {live,...rest}=(await f.req('/workbench')).works[0]; return rest }
    const attention=async()=> (await f.req('/attention')).items
    const messages=()=>f.snapshot('lobby')
    let index=0
    const next=async id=>{
      await until(()=>f.calls.length>index)
      const c=f.calls[index++]
      assert.equal(c.b.member_id,id)
      return c
    }
    const expected=[]
    const send=async(id,body)=>{
      expected.push(body)
      await f.send('lobby',body,id)
      return next(id)
    }
    const finish=(c,n,reply,extra)=>{
      f.usage={totalTokens:n}
      if(reply)expected.push(reply)
      c.finish(reply,null,extra)
    }
    const restart=async()=>{
      const before=await board()
      const log=await messages()
      await f.host.close()
      await f.start()
      assert.deepEqual(await board(),before)
      assert.deepEqual((await messages()).map(m=>m.message_id),log.map(m=>m.message_id))
      assert.equal(f.calls.length,index)
    }

    const tasks=['List deliveries','Compare totals','Export report']
    const claim=await send(owner,tasks.join('\n'))
    finish(claim,1,'',{kind:'claim',work:{title:'Weekly report'}})
    const plan=await next(owner)
    const {work_id,checklist}=await work()
    assert.equal(plan.input.claimed.work_id,work_id)
    assert.deepEqual(checklist.items.map(i=>i.text),tasks)
    finish(plan,2,'Please compare totals',{mentioned_member_ids:[helper],work:{work_id,action:'progress',progress:'Listed deliveries'}})
    const assist=await next(helper)
    finish(assist,3,'Compared both totals',{work:{work_id,action:'help'}})
    await until(async()=> (await work()).participants.includes(helper))
    const add={type:'work.control',action:'add_item',space_id:'lobby',generation:(await work()).generation,
      work_id,text:'Attach receipt'}
    await f.cmd(add)
    await assert.rejects(f.cmd(add),/work_conflict/)
    const update=await send(helper,'Send totals to the owner for export')
    finish(update,4,'Both totals are 12',{mentioned_member_ids:[owner],work:{work_id,action:'help'}})
    let run=await next(owner)
    assert.deepEqual(run.input.work.find(w=>w.work_id===work_id).requirements.map(i=>i.text),[...tasks,add.text])

    // The synthetic export runs only on an actual allow_once result. Its receipt
    // stands in for the external operation the operator can check after restart.
    const exports=[]
    const ask=async c=>{
      const decision=Promise.resolve(c.cb.permission({
        toolCall:{toolCallId:randomUUID(),kind:'execute',title:'Export report',locations:[]},
        options:[{kind:'allow_once',optionId:'once'},{kind:'reject_once',optionId:'deny'}],
      })).then(value=>{if(value==='once')exports.push(c.attempt);return value})
      const event=f.notices.find(e=>e.type==='permission.request'&&e.attempt_id===c.attempt)
      assert.ok(event)
      assert.ok((await attention()).some(i=>i.kind==='approval'&&i.attempt_id===c.attempt))
      const approve=()=>f.cmd({type:'permission.decide',attempt_id:c.attempt,challenge:event.challenge,allow:true})
      return {approve,decision}
    }
    let request=await ask(run)
    if(point!=='awaiting approval'){
      await request.approve()
      assert.equal(await request.decision,'once')
    }
    if(point!=='delivered'){
      const old=run
      await restart()
      if(point==='awaiting approval')assert.equal(await request.decision,null)
      assert.equal(exports.length,point==='working'?1:0)
      const cards=(await attention()).filter(i=>i.attempt_id===old.attempt)
      assert.deepEqual(cards.map(i=>i.kind),['decision'])
      assert.equal(cards[0].member_id,owner)
      assert.equal(cards[0].message_id,(await messages()).find(m=>m.body==='Both totals are 12').message_id)
      assert.equal((await f.native()).attempts.find(a=>a.attempt_id===old.attempt).state,'unknown_outcome')
      assert.equal((await board()).state,'active')
      await assert.rejects(request.approve())
      old.finish('late result')
      assert.equal(f.calls.length,index)
      const settle={type:'control',action:'settle',attempt_id:old.attempt}
      assert.equal((await f.cmd(settle)).state,'settled')
      await assert.rejects(f.cmd(settle))
      assert.ok(!(await attention()).some(i=>i.attempt_id===old.attempt))
      run=await send(owner,exports.length?'Receipt confirmed, report only':'No export occurred, ask again')
      if(!exports.length){
        request=await ask(run)
        await request.approve()
        assert.equal(await request.decision,'once')
      }
    }
    assert.equal(exports.length,1)
    await assert.rejects(request.approve())
    const item=id=>({id,mark:'do',evidence:'Report line '+id})
    const done=items=>({work:{work_id,action:'done',items}})
    finish(run,5,'Report ready without receipt',done([1,2,3].map(item)))
    await until(async()=> (await board()).state==='partial')
    assert.deepEqual((await board()).delivery.missing,[{id:4,reason:'unmarked'}])
    const complete=await send(owner,'Attach the existing receipt')
    finish(complete,6,'All four requirements delivered',done([item(4)]))
    await until(async()=> (await board()).state==='claimed')
    if(point==='delivered'){await until(()=>f.calls.length>index);index++;await restart()}
    const delivered=await board()
    assert.equal(delivered.verification.state,'claimed')
    assert.equal(delivered.delivery.done,4)
    assert.equal((await messages()).find(m=>m.message_id===delivered.source.message_id).body,'All four requirements delivered')
    // Pivoom calls the one who took no part, and calls it again when a restart broke the check off.
    const check=await next(reviewer)
    expected.push('project.check')
    const reviews=check.input.work.find(w=>w.work_id===work_id).requirements.map(({id,evidence})=>
      ({id,status:'checked',checks:'Inspect line '+id,evidence,findings:'Line '+id+' matches the request'}))
    finish(check,7,'Verified all four lines',{work:{work_id,action:'verify',reviews}})
    await until(async()=> (await board()).state==='verified')
    const final=await board()
    assert.equal(final.verification.by_member_id,reviewer)
    assert.equal(final.verification.summary,'Line 4 matches the request')
    assert.deepEqual(final.checklist.items.map(i=>i.review.status),Array(4).fill('checked'))
    assert.equal(final.participants.find(m=>m.role==='assist').member_id,helper)
    // Each of the three breaks one call off: its cost stays unknown.
    const costs=[{platform:'codex',tokens:28,reported_calls:7,unknown_calls:1,status:'partial'}]
    assert.deepEqual(final.costs,costs)
    assert.deepEqual((await work()).costs,costs)
    assert.deepEqual((await board()).costs,costs)
    assert.deepEqual((await messages()).map(m=>m.body),expected)
    assert.ok(!(await attention()).some(i=>['approval','decision'].includes(i.kind)))
    assert.ok((await f.native()).members.every(m=>m.state==='ready'))
    assert.equal(f.calls.length,8)
    assert.equal(exports.length,1)
  })
}

test('language: an English host speaks English throughout registration, claims and lookup without translating user data',async t=>{
  const f=await fixture(t,undefined,undefined,'en')
  const a=(await f.connect()).member_id
  await f.connect()
  const english=c=>{
    assert.doesNotMatch(c,/\p{Script=Han}/u)
    assert.match(c,/user's most recent message/)
  }
  english(f.probeText)
  assert.equal(f.createdTitle,'Pivoom')
  await f.req('/settings',{roles:{members:{[a]:'Research'}}})
  await f.send('lobby','Check deliveries',a)
  await until(()=>f.calls.length===1)
  english(f.calls[0].text)
  assert.match(f.calls[0].text,/permission levels/)
  assert.equal(f.calls[0].input.members.find(m=>m.member_id!==a).may,'Ask before editing files or using the network')
  f.calls[0].finish('',null,{kind:'claim',work:{title:'Delivery report'}})
  await until(()=>f.calls.length===2)
  english(f.calls[1].text)
  f.calls[1].finish('Reported',null,{work:{work_id:f.calls[1].input.claimed.work_id,action:'done'}})
  await until(async()=> (await f.snapshot('lobby')).some(m=>m.body==='Reported'))
  await f.send('lobby','Find the record',a)
  await until(()=>f.calls.length===3)
  f.calls[2].finish('',null,{kind:'recall',lookup:{q:'record'}})
  await until(()=>f.calls.length===4)
  english(f.calls[3].text)
  f.calls[3].finish('Found')
  await until(async()=> (await f.snapshot('lobby')).some(m=>m.body==='Found'))
  await f.send('lobby','请用中文',a)
  await until(()=>f.calls.length===5)
  const mixed=f.calls[4]
  english(mixed.text.split('\n').slice(0,-1).join('\n'))
  assert.equal(mixed.input.messages.at(-1).text,'请用中文')
  mixed.finish('已收到')
})

test('language: changing defaults leaves identities, existing titles and explicit templates intact',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const pin=async purpose=>(await f.req('/spaces/lobby/members/'+m+'/session-pin-new',{surface:'cli',purpose})).session
  const titles=async()=> (await f.req('/members/'+m+'/sessions')).sessions.map(s=>s.title)
  const lang=language=>f.cmd({type:'language.set',language})
  const custom=()=>f.req('/customization')
  const key='newSessionTitleTemplate'
  const old=await pin()
  assert.equal(old.title,'枢间 · 大厅／专属会话')
  await f.req('/settings',{names:{members:{[m]:'Me'}}})
  const before=await f.req('/settings')
  await lang('en')
  assert.deepEqual(await f.req('/settings'),before)
  assert.equal((await f.native()).members[0].display_name,'Me')
  assert.equal((await custom()).effective[key],'Pivoom · {room} / {purpose}')
  const fresh=await pin()
  assert.equal(fresh.title,'Pivoom · Lobby / Dedicated session')
  assert.equal(f.createdTitle,fresh.title)
  assert.ok((await titles()).includes(old.title))
  assert.equal((await pin('session.continue_work')).title,'Pivoom · Lobby / Continue current work')
  const template='My list | {房间} | {用途}'
  await f.req('/customization',{layer:'global',key,value:template})
  assert.equal((await pin('Audit')).title,'My list | Lobby | Audit')
  await lang('zh')
  assert.equal((await custom()).effective[key],template)
  assert.equal((await pin('Audit')).title,'My list | 大厅 | Audit')
  const operator=(await f.req('/spaces')).members.find(row=>row.display_name==='我').member_id
  await f.host.close()
  // Pre-language databases had no operator row in member_names.
  const legacy=openStorage(f.dir)
  try { legacy.db.prepare('DELETE FROM member_names WHERE member_id=?').run(operator) }
  finally { legacy.close() }
  await f.start('en')
  assert.ok((await titles()).includes(fresh.title))
  assert.ok((await titles()).includes(old.title))
  assert.equal((await custom()).effective[key],template)
  assert.equal((await f.req('/settings')).defaults.names.human,'我')
  assert.equal((await f.native()).members[0].display_name,'Me')
  await f.req('/settings',{names:{human:'me'}},400)
  await f.send('lobby','Hello',m)
  await until(()=>f.calls.length===1)
  assert.match(f.calls[0].text,/^Pivoom reply protocol/)
  f.calls[0].finish('Hi')
})

test('resume: graceful exit during a write verifies the file and expires old approvals',async t=>{
  const f=await fixture(t,undefined,undefined,'en')
  const {member_id:m}=await f.connect({platform:'dsh'})
  await f.send('lobby','write a report',m)
  await until(()=>f.calls.length===1)
  const file=join(f.dir,'report.txt'),old=f.calls[0]
  writeFileSync(file,'report',{flag:'wx'})
  const ask=c=>c.cb.permission({toolCall:{toolCallId:randomUUID(),kind:'execute',title:'publish'},
    options:[{kind:'allow_once',optionId:'once'}]})
  const answer=c=>f.cmd({type:'permission.decide',attempt_id:c.attempt,allow:true,
    challenge:f.notices.find(n=>n.type==='permission.request'&&n.attempt_id===c.attempt).challenge})
  const prior=ask(old)
  await f.host.close()
  assert.equal(await prior,null)
  f.resumeDelay=40
  await f.start()
  await until(()=>f.calls.length===2)
  const next=f.calls[1]
  assert.equal(next.b.session_ref,old.b.session_ref)
  assert.match(next.text,/Never repeat completed work.*ask the user/)
  assert.equal(next.input.resume.automatic,true)
  assert.equal(next.input.resume.previous_attempt,old.attempt)
  assert.equal(readFileSync(file,'utf8'),'report')
  assert.deepEqual(readdirSync(f.dir).filter(x=>x.startsWith('report')),['report.txt'])
  old.finish('stale')
  const fresh=ask(next)
  await assert.rejects(answer(old))
  await answer(next)
  assert.equal(await fresh,'once')
  next.finish('verified')
  await until(async()=>(await f.snapshot('lobby')).at(-1).body==='verified')
  assert.deepEqual((await f.snapshot('lobby')).map(r=>r.body),['write a report','verified'])
  const attempts=(await f.native()).attempts
  assert.equal(attempts.find(a=>a.attempt_id===old.attempt).state,'resumed')
  assert.equal(attempts.find(a=>a.attempt_id===old.attempt).resumed_by,next.attempt)
  assert.equal(attempts.find(a=>a.attempt_id===next.attempt).resumed_from,old.attempt)
})

test('resume: a message with a file goes on after a restart, and the file goes along',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const k=f.host.keys
  const put=await fetch('http://127.0.0.1:'+k.port+'/api/v2/spaces/lobby/attachments',{method:'POST',body:'garden plan',headers:{
    'content-type':'text/plain','x-attachment-name':'plan.txt',authorization:'Bearer '+k.write_token,'x-pivoom-instance':k.instance_id}})
  const file=(await put.json()).attachment.attachment_id
  await f.req('/spaces/lobby/messages',{body:'read the plan',mentioned_member_ids:[m],attachment_ids:[file],client_request_id:randomUUID()})
  await until(()=>f.calls.length===1)
  const old=f.calls[0]
  assert.match(old.text,/garden plan/)
  await f.host.close()
  f.resumeDelay=30
  await f.start()
  await until(()=>f.calls.length===2)
  const next=f.calls[1]
  assert.equal(next.input.resume.previous_attempt,old.attempt)
  assert.match(next.text,/garden plan/)
  next.finish('read it')
  await until(async()=>(await f.snapshot('lobby')).at(-1).body==='read it')
  const sent=(await f.snapshot('lobby'))[0].deliveries.find(d=>d.member_id===m)
  assert.deepEqual(sent.attachment_inputs,[{attachment_id:file,mode:'text'}])
})

test('resume: connection loss stops after two automatic attempts across restart, mention continues',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.send('lobby','核对',m)
  await until(()=>f.calls.length===1)
  f.calls[0].cb.lost()
  await until(()=>f.calls.length===2)
  assert.match(f.calls[1].text,/先核实文件.*先问用户/)
  f.calls[0].finish('迟到')
  await f.host.close()
  f.resumeDelay=30
  await f.start()
  await until(()=>f.calls.length===3)
  f.calls[2].cb.lost()
  await sleep(150)
  assert.equal(f.calls.length,3)
  assert.ok((await f.req('/attention')).items.some(i=>i.kind==='decision'&&i.reason==='resume_limit'&&i.attempt_id===f.calls[2].attempt))
  await f.send('lobby','接着核对',m)
  await until(()=>f.calls.length===4)
  const last=f.calls[3]
  assert.equal(last.input.resume.automatic,false)
  assert.deepEqual(last.input.messages.map(r=>r.text),['核对','接着核对'])
  assert.equal(last.b.session_ref,f.calls[0].b.session_ref)
  last.finish('完成')
  await until(async()=>(await f.snapshot('lobby')).length===3)
  assert.equal((await f.snapshot('lobby')).at(-1).body,'完成')
})

test('resume: private follow-up wakes the sole pending member immediately',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const {space:{space_id:id}}=await f.req('/spaces',{peer_id:m})
  await f.send(id,'read')
  await until(()=>f.calls.length===1)
  f.calls[0].cb.lost()
  await f.send(id,'continue')
  await until(()=>f.calls.length===2)
  assert.deepEqual(f.calls[1].input.messages.map(r=>r.text),['read','continue'])
  assert.equal(f.calls[1].input.resume.automatic,false)
  f.calls[1].finish('done')
})

test('resume: recover a complete answer before opening another turn',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.send('lobby','read',m)
  await until(()=>f.calls.length===1)
  const old=f.calls[0]
  f.replay=cb=>{
    cb.update({sessionUpdate:'user_message_chunk',content:{type:'text',text:old.text}})
    cb.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({kind:'reply',attempt:old.attempt,reply:'found'})}})
  }
  await f.host.close()
  f.resumeDelay=20
  await f.start()
  await until(async()=>(await f.snapshot('lobby')).at(-1).body==='found')
  await sleep(100)
  assert.equal(f.calls.length,1)
})

test('resume: abrupt process exit while reading preserves the exact session',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.host.close()
  const child=spawnSync(process.execPath,['--input-type=module','-e',`
    import {openHost} from '${new URL('./host.mts',import.meta.url).href}'
    const host=await openHost({data_dir:${JSON.stringify(f.dir)}},{
      factory:b=>({
        async load(tier){this.nativePermissions={status:'verified',applied_tier:tier}},
        async prompt(){process.stdout.write(b.session_ref,()=>process.exit(43));return new Promise(()=>{})},
        async close(){}
      }),platforms:{executable:()=>${JSON.stringify(f.bin)}},quota:async()=>[],timing:{quiet:5,limit:20}
    })
    const k=host.keys
    const r=await fetch('http://127.0.0.1:'+k.port+'/api/v2/spaces/lobby/messages',{
      method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+k.write_token,'x-pivoom-instance':k.instance_id},
      body:JSON.stringify({client_request_id:crypto.randomUUID(),body:'read once',mentioned_member_ids:[${JSON.stringify(m)}]})})
    if(!r.ok)throw Error(await r.text())
  `],{encoding:'utf8',timeout:12000,windowsHide:true})
  assert.equal(child.status,43,child.stderr.slice(-500))
  f.resumeDelay=30
  await f.start()
  await until(()=>f.calls.length===1)
  const next=f.calls[0]
  assert.equal(next.b.session_ref,child.stdout)
  assert.equal(next.input.messages[0].text,'read once')
  assert.equal(next.input.resume.automatic,true)
  next.finish('read')
})

for(const hold of ['room','member','quota'])test('resume: wait for '+hold+' before continuing',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const space=hold==='room'?(await f.req('/rooms',{client_request_id:'new',title:'hold',visibility:'members',member_ids:[m]})).space.space_id:'lobby'
  await f.send(space,'verify',m)
  await until(()=>f.calls.length===1)
  const control=action=>f.cmd({type:'control',action,attempt_id:f.calls[0].attempt})
  if(hold==='room')await f.req('/spaces/'+space+'/pause',{})
  if(hold==='member')await control('stop_now')
  if(hold==='quota'){
    f.reading=()=>[{window:'week',used_percent:85}]
    await f.req('/settings',{quota_limits:{codex:80}})
    await f.req('/quota')
  }
  await f.host.close()
  f.resumeDelay=30
  await f.start()
  if(hold==='quota')await f.req('/quota')
  await sleep(220)
  assert.equal(f.calls.length,1)
  if(hold==='room')await f.req('/spaces/'+space+'/resume',{})
  if(hold==='member')await control('resume')
  if(hold==='quota'){
    await f.req('/settings',{quota_limits:{codex:90}})
  }
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.resume.previous_attempt,f.calls[0].attempt)
  f.calls[1].finish('verified')
})

function permissionFixture(f,call){
  function ask(tool){
    const index=f.notices.length
    const decision=call.cb.permission({toolCall:{title:'test',toolCallId:randomUUID(),...tool},
      options:[{kind:'allow_always',optionId:'always'},{kind:'allow_once',optionId:'once'},{kind:'reject_once',optionId:'no'}]})
    const event=f.notices.slice(index).find(n=>n.type==='permission.request')
    const decide=(scope,allow=true)=>f.cmd({type:'permission.decide',challenge:event?.challenge,attempt_id:call.attempt,allow,scope})
    return {decision,event,decide}
  }
  return {
    ask,
    async here(tool){
      const q=ask(tool)
      assert.equal(q.event?.can_allow_here,true)
      await q.decide('here')
      assert.equal(await q.decision,'once')
      return q.event.here_parts
    },
    async auto(tool){
      const q=ask(tool)
      assert.equal(q.event,undefined)
      assert.equal(await q.decision,'once')
    },
    async once(tool,eligible=false){
      const q=ask(tool)
      assert.equal(q.event?.can_allow_here,eligible)
      if(!eligible){
        assert.deepEqual(q.event.here_parts,[])
        await assert.rejects(q.decide('here'),/invalid_input/)
      }
      await q.decide()
      assert.equal(await q.decision,'once')
    },
  }
}

test('here: the same local file class persists, is scoped, receipted and revocable',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect(),{member_id:other}=await f.connect()
  const list=(opts={})=>f.cmd({type:'listAllowed',...opts})
  const next=async(id,space='lobby')=>{
    const index=f.calls.length
    await f.send(space,'check',id)
    await until(()=>f.calls.length>index)
    return f.calls[index]
  }
  const write={kind:'create',locations:[{path:join(f.dir,'new.txt')}]}
  const edit={kind:'edit',locations:[{path:'other.txt'}]}
  const first=await next(m)
  const q=permissionFixture(f,first)
  await q.once(write,true)
  const parts=await q.here(write)
  assert.equal(parts[0].code,'here_files')
  const [rule]=(await list({member_id:m,space_id:'lobby'})).items
  assert.equal(rule.folder,parts[0].arg)
  assert.deepEqual(rule.parts,parts)
  assert.deepEqual((await list({member_id:other})).items,[])
  assert.deepEqual((await list({space_id:'different'})).items,[])
  await q.auto(edit)
  for(const kind of ['delete','move','file_change'])await q.once({...edit,kind})
  await q.once({...edit,locations:[...edit.locations,{path:join(f.dir,'..','outside')}]})
  await q.once({...edit,rawInput:{move_path:'elsewhere'}})
  first.finish('ok')
  await until(async()=>(await f.native()).attempts[0].state==='replied')
  await f.host.close()
  await f.start()
  assert.deepEqual((await list()).items,[rule])
  const second=await next(m)
  await permissionFixture(f,second).auto(write)
  second.finish('ok')
  const peer=await next(other)
  await permissionFixture(f,peer).once(edit,true)
  peer.finish('ok')
  const {space}=await f.req('/spaces',{peer_id:m})
  const direct=await next(m,space.space_id)
  await permissionFixture(f,direct).once(write,true)
  direct.finish('ok')
  const db=new DatabaseSync(join(f.dir,'core.sqlite'),{readOnly:true})
  try{
    const rows=db.prepare("SELECT detail FROM receipts WHERE kind='permission.automatic'").all()
    assert.deepEqual(rows.map(r=>JSON.parse(r.detail).allowed_id),[rule.allowed_id,rule.allowed_id])
  }finally{db.close()}
  const revoke=()=>f.cmd({type:'revokeAllowed',allowed_id:rule.allowed_id})
  await revoke()
  await assert.rejects(revoke(),/not_found/)
  assert.deepEqual((await list()).items,[])
  const last=await next(m)
  await permissionFixture(f,last).once(edit,true)
  last.finish('ok')
})

test('here: program and verb, exact domain, explicit scope and ambiguous tools',async t=>{
  const f=await fixture(t)
  const {member_id}=await f.connect()
  await f.send('lobby','test',member_id)
  await until(()=>f.calls.length===1)
  const q=permissionFixture(f,f.calls[0])
  const run=command=>({kind:'execute',rawInput:{command}})
  const fetch=url=>({kind:'fetch',rawInput:{url}})
  const first=q.ask(run('git status'))
  await assert.rejects(first.decide('everywhere'),/invalid_input/)
  await assert.rejects(first.decide('here',false),/invalid_input/)
  await first.decide('once')
  assert.equal(await first.decision,'once')
  assert.deepEqual((await f.cmd({type:'listAllowed'})).items,[])
  assert.equal((await q.here(run('git status --short')))[0].arg,'git status')
  await q.auto(run('git status --porcelain'))
  await q.once(run('git diff'),true)
  await q.once(run('other status'),true)
  for(const suffix of [' | cat',' && echo hi',' ; echo ok',' > output','\nother',' $(echo hi)',' --cwd=..']){
    await q.once(run('git status'+suffix))
  }
  await q.once({kind:'execute',title:'git status'})
  await q.once(run('git rm example'))
  const parts=await q.here(fetch('https://Example.org/path?q=value'))
  assert.equal(parts[0].arg,'example.org')
  await q.auto(fetch('https://example.org/other'))
  await q.once(fetch('https://sub.example.org/'),true)
  await q.once(fetch('https://example.org.evil.invalid/'),true)
  const disguised=new URL('https://evil.invalid')
  disguised.username='example.org'
  await q.once(fetch(disguised.href))
  await q.once({kind:'network'})
  await q.once({kind:'network',domain:'example.org',url:'https://other.example'})
  const listed=JSON.stringify(await f.cmd({type:'listAllowed'}))
  assert.doesNotMatch(listed,/porcelain|--short|q=value/)
  f.calls[0].finish('done')
})

for(const event of ['tighten','disconnect'])test('here: invalidate when '+event,async t=>{
  const f=await fixture(t)
  const {member_id}=await f.connect()
  await f.send('lobby','test',member_id)
  await until(()=>f.calls.length===1)
  const list=async()=>(await f.cmd({type:'listAllowed'})).items
  await permissionFixture(f,f.calls[0]).here({kind:'execute',command:'git status'})
  f.calls[0].finish('done')
  await until(async()=>(await f.native()).attempts[0].state==='replied')
  assert.equal((await list()).length,1)
  if(event==='disconnect')await f.cmd({type:'member.disconnect',member_id,binding_rev:1})
  else await f.cmd({type:'permission.mode',member_id,binding_rev:1,policy_rev:1,tier:'observe'})
  assert.equal((await list()).length,0)
})

test('here: changing session folder discards permissions even when the member comes back',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  await f.send('lobby','first',m)
  await until(()=>f.calls.length===1)
  const run={kind:'execute',command:'git status'}
  await permissionFixture(f,f.calls[0]).here(run)
  f.nextCwd=mkdtempSync(join(f.dir,'second-'))
  f.calls[0].finish('answer',null,{session_action:{action:'new',purpose:'second',reason:'change'}})
  await until(async()=>(await f.native()).attempts[0].state==='replied')
  await f.send('lobby','next',m)
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].b.cwd,f.nextCwd)
  assert.deepEqual((await f.cmd({type:'listAllowed'})).items,[])
  await permissionFixture(f,f.calls[1]).once(run,true)
  const first=f.calls[0].input.session.current
  f.calls[1].finish('second answer',null,{session_action:{action:'use',key:first,reason:'back'}})
  await until(async()=>(await f.snapshot('lobby')).length===4)
  await f.send('lobby','return',m)
  await until(()=>f.calls.length===3)
  assert.equal(f.calls[2].b.session_ref,f.calls[0].b.session_ref)
  await permissionFixture(f,f.calls[2]).once(run,true)
  f.calls[2].finish('done')
})

test('quota: a request the platform refused for want of quota waits, says so, and goes on by itself',async t=>{
  const f=await fixture(t)
  f.reading=()=>[{window:'week',used_percent:50}]
  f.resumeDelay=30
  const {member_id:m}=await f.connect()
  await f.send('lobby','draft it',m)
  await until(()=>f.calls.length===1)
  const old=f.calls[0]
  f.reading=()=>[{window:'week',used_percent:100,resets_at:new Date(Date.now()+3600000).toISOString()}]
  old.end('usage_limit')
  await until(async()=>(await f.native()).attempts[0].reason==='usage_limit')
  await until(async()=>(await f.native()).members[0].quota_guard.stopped)
  const {state,reason}=(await f.native()).members[0]
  assert.deepEqual({state,reason},{state:'unknown',reason:'usage_limit'})
  await f.send('lobby','and this',m)
  const held=async()=>(await f.req('/attention')).items
  await until(async()=>(await held()).some(i=>i.reason==='quota_limit'&&i.quota_guard.resets_at))
  assert.ok(!(await held()).some(i=>i.kind==='decision'),'there is nothing to decide')
  await sleep(120)
  assert.equal(f.calls.length,1)
  await f.host.close()
  f.reading=()=>[{window:'week',used_percent:1}]
  await f.start()
  await until(()=>f.calls.length===2)
  assert.deepEqual(f.calls[1].input.messages.filter(r=>r.wake).map(r=>r.text),['draft it','and this'])
  f.calls[1].finish('both done')
  await until(async()=>(await f.snapshot('lobby')).at(-1).body==='both done')
})

test('quota: Claude tells its limits with a turn only, so a full window lets go once it has reset',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect({platform:'claude'})
  const full={window:'fiveHours',used_percent:100,observed_at:new Date().toISOString(),resets_at:new Date(Date.now()+1500).toISOString()}
  f.reading=()=>[full]
  const guard=async()=>(await f.req('/quota')).members[0].quota_guard
  await until(async()=>(await guard()).stopped)
  await f.send('lobby','draft it',m)
  await sleep(100)
  assert.equal(f.calls.length,0)
  // No newer reading can come: nobody has asked Claude anything since.
  await until(async()=>!(await guard()).stopped)
  assert.ok(Date.now()>=Date.parse(full.resets_at))
  await until(()=>f.calls.length===1)
  f.calls[0].finish('done')
})

test('quota: a refusal counts even while the reading shows room, and is not tried again at once',async t=>{
  const f=await fixture(t)
  f.reading=()=>[{window:'week',used_percent:50}]
  const {member_id:m}=await f.connect()
  await f.send('lobby','draft it',m)
  await until(()=>f.calls.length===1)
  f.calls[0].end('usage_limit')
  await until(async()=>(await f.req('/quota')).members[0].quota_guard.refused)
  const {quota_guard:guard}=(await f.req('/quota')).members[0]
  assert.equal(guard.stopped,true)
  assert.equal(guard.resets_at,null)
  await sleep(150)
  assert.equal(f.calls.length,1)
})

test('workbench: shows who is at a matter now, what was handed in, and keeps what the user closed',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  const board=()=>f.req('/workbench')
  await f.send('lobby','draft the plan',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('I take it',null,{work:{action:'progress',title:'Plan'}})
  await until(async()=>(await board()).works.length===1)
  let [w]=(await board()).works
  assert.deepEqual([w.state,w.live,w.result],['active',[],null],'taken on, and nobody at it')
  await f.send('lobby','go on with the Plan',m)
  await until(()=>f.calls.length===2)
  f.calls[1].finish('the plan: two stops',null,{work:{action:'done',work_id:w.work_id,items:w.checklist.items.map(i=>({id:i.id,mark:'do',evidence:'in the text'}))}})
  await until(async()=>(await board()).works[0].state==='claimed')
  ;[w]=(await board()).works
  assert.equal(w.result.summary,'the plan: two stops')
  assert.equal(w.result.message_id,w.result_message_id)
  assert.deepEqual(w.result.artifacts,[])
  const revision=()=>f.req('/workbench').then(()=>new DatabaseSync(join(f.dir,'core.sqlite'),{readOnly:true})).then(db=>{try{return db.prepare('SELECT revision FROM work_documents').get().revision}finally{db.close()}})
  assert.equal(await revision(),await revision(),'looking changes nothing')
  await f.cmd({type:'work.control',space_id:'lobby',work_id:w.work_id,generation:w.generation,action:'close'})
  const after=await board()
  assert.deepEqual([after.works,after.ended.map(e=>[e.state,e.result.summary])],[[],[['closed','the plan: two stops']]])
})

test('workbench: tells what happened from recorded events, each matter once per kind',async t=>{
  const f=await fixture(t)
  const {member_id:m}=await f.connect()
  assert.deepEqual((await f.req('/workbench')).digest,[])
  await f.send('lobby','plan the trip',m)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('two places left',null,{work:{action:'wait',next:'pick one'}})
  const digest=async()=>(await f.req('/workbench')).digest
  await until(async()=>(await digest()).some(e=>e.kind==='blocked'))
  const [first,...rest]=await digest()
  assert.deepEqual([first.kind,first.title,first.detail,first.member_id,first.window],['blocked','plan the trip','pick one',m,'overnight'])
  assert.deepEqual(rest,[],'its start is no news any more')
  await f.send('lobby','print it',m)
  await until(()=>f.calls.length===2)
  f.calls[1].end('platform_failed')
  await until(async()=>(await digest())[0].kind==='no_reply')
  assert.equal((await digest())[0].title,'print it')
})

async function scheduleFixture(t) {
  const {f,a,b,direct,post}=await recallFixture(t)
  const list=async()=>(await f.req('/schedules')).items
  const ask=async(call,schedule)=>{
    const n=f.calls.length
    call.finish('',null,{kind:'recall',lookup:{schedule}})
    await until(()=>f.calls.length>n)
    return f.calls[n]
  }
  const over=async(call,body)=>{ call.finish(body); await until(async()=>(await f.native()).attempts.some(r=>r.attempt_id===call.attempt && r.reply_message_id)) }
  const daily=(extra={})=>({action:'create',title:'每日小测',body:'出三道题',member_ids:[a,b],local_time:'20:30',timezone:'Asia/Shanghai',...extra})
  return {f,a,b,direct,post,list,ask,over,daily}
}

test('schedules: a member makes one in its answer, hears what really happened, and it is signed as its own',async t=>{
  const {f,a,b,post,list,ask,over,daily}=await scheduleFixture(t)
  const {call}=await post('lobby',a,'每天北京时间八点半给我出题')
  assert.match(call.text,/lookup=\{"schedule"/)
  // Wrong first: it is told why, and may put it right in the same turn.
  let next=await ask(call,daily({local_time:'25:00'}))
  assert.deepEqual(next.input.schedule,{ok:false,reason:'invalid',field:'local_time'})
  assert.equal(next.attempt,call.attempt)
  next=await ask(next,daily())
  const made=next.input.schedule
  assert.equal(made.ok,true)
  assert.match(made.task.next_time,/ 20:30$/)
  assert.equal(made.task.made_by,a)
  next=await ask(next,daily({title:' 每日小测 '}))
  assert.equal(next.input.schedule.reason,'already_there')
  assert.equal(next.input.schedule.task.schedule_id,made.task.schedule_id)
  await over(next,'建好了')
  const [task,...more]=await list()
  assert.equal(more.length,0)
  assert.deepEqual([task.made_by,task.written_by,task.enabled,task.timezone],[a,a,true,'Asia/Shanghai'])
  // Its words go out in the room, but no one takes them for the user's.
  const n=f.calls.length
  await f.req('/schedules',{action:'run_now',schedule_id:task.schedule_id,generation:task.generation})
  f.host.schedules.tick()
  await f.req('/spaces/lobby/messages',{body:'另外一件事',client_request_id:randomUUID(),mentioned_member_ids:[b]})
  await until(()=>f.calls.length>n)
  const woken=f.calls.slice(n).find(c=>c.input.messages.some(m=>m.scheduled))
  const line=woken.input.messages.find(m=>m.scheduled)
  assert.equal(line.scheduled.written_by,a)
  assert.notEqual(line.author,(await f.snapshot('lobby'))[0].author_name)
  assert.match(woken.text,/written_by/)
  const posted=(await f.snapshot('lobby')).find(m=>m.body==='出三道题')
  assert.equal(posted.scheduled.made_by,a)
  woken.finish('出好了',null,{memories:[{message_id:posted.message_id,scope:'work',text:'每天出三道题',knowledge:'witnessed'}]})
  await until(async()=>(await f.req('/memories')).items.length===1)
  const [card]=(await f.req('/memories')).items
  assert.deepEqual([card.authority,card.knowledge],['member','heard'])
})

test('schedules: a task is the first to speak in a new room, and its people are called',async t=>{
  const {f,a,b}=await scheduleFixture(t)
  const room=async(...member_ids)=>(await f.req('/rooms',{client_request_id:randomUUID(),title:'每日小测',visibility:'members',member_ids})).space.space_id
  const task=async(space_id,member_ids)=>(await f.req('/schedules',{action:'create',client_request_id:randomUUID(),title:'每日小测',body:'出三道题',
    space_id,member_ids,local_time:'20:30',timezone:'Asia/Shanghai'})).schedule
  const go=async one=>{
    await f.req('/schedules',{action:'run_now',schedule_id:one.schedule_id,generation:one.generation})
    return f.host.schedules.tick()
  }
  const n=f.calls.length
  const first=await task(await room(a,b),[a,b])
  assert.equal((await go(first))[0].result,'delivered')
  // The host's own timer sets the members going after a send; here any other message does.
  await f.req('/spaces/lobby/messages',{body:'另外一件事',client_request_id:randomUUID()})
  const other=()=>f.calls.slice(n).find(c=>!c.input.messages.some(m=>m.scheduled))
  await until(other)
  other().finish('好')
  await until(()=>f.calls.slice(n).filter(c=>c.input.messages.some(m=>m.scheduled)).length===2)
  const shown=(await f.req('/schedules')).items.find(x=>x.schedule_id===first.schedule_id)
  assert.deepEqual([shown.last.state,shown.last.reason],['sent',null])
  assert.ok(!(await f.req('/attention')).items.some(x=>x.reason==='schedule_unheard'))
})

test('schedules: words nobody got are not called sent, and the user is told',async t=>{
  const {f,a}=await scheduleFixture(t)
  const {space}=await f.req('/rooms',{client_request_id:randomUUID(),title:'每日小测',visibility:'members',member_ids:[a]})
  const {schedule:task}=await f.req('/schedules',{action:'create',client_request_id:randomUUID(),title:'每日小测',body:'出三道题',
    space_id:space.space_id,member_ids:[a],local_time:'20:30',timezone:'Asia/Shanghai'})
  await f.host.command({type:'member.disconnect',command_id:randomUUID(),instance_id:f.host.keys.instance_id,member_id:a,binding_rev:1})
  await f.req('/schedules',{action:'run_now',schedule_id:task.schedule_id,generation:task.generation})
  assert.equal(f.host.schedules.tick()[0].result,'unheard')
  const shown=(await f.req('/schedules')).items.find(x=>x.schedule_id===task.schedule_id)
  assert.deepEqual([shown.last.state,shown.last.settled],['unheard',false])
  const told=(await f.req('/attention')).items.filter(x=>x.reason==='schedule_unheard')
  assert.deepEqual(told.map(x=>[x.item_id,x.title]),[[task.schedule_id,'每日小测']])
  // Seen: it leaves the list, and it still does not count as sent.
  await f.req('/schedules',{action:'settle',schedule_id:task.schedule_id,generation:shown.generation,scheduled_for:Date.parse(shown.last.due_at)})
  assert.ok(!(await f.req('/attention')).items.some(x=>x.reason==='schedule_unheard'))
  assert.equal((await f.req('/schedules')).items.find(x=>x.schedule_id===task.schedule_id).last.state,'unheard')
})

test('schedules: the turn a task calls may plan the next one, but its words do not count as the user speaking',async t=>{
  const {f,a,b,post,list,ask,over,daily}=await scheduleFixture(t)
  let {call}=await post('lobby',a,'每天出题')
  await over(await ask(call,daily({member_ids:[a]})),'建好了')
  const [task]=await list()
  let n=f.calls.length
  await f.req('/schedules',{action:'run_now',schedule_id:task.schedule_id,generation:task.generation})
  f.host.schedules.tick()
  // Anything sent makes the members look at what waits for them; the host itself does so when a task goes out.
  await post('lobby',b,'另外一件事')
  await until(()=>f.calls.length>n+1)
  n=f.calls.findIndex((c,i)=>i>=n && c.input.messages.some(m=>m.scheduled && m.wake))
  f.calls.slice(-2).find((c,i)=>f.calls.length-2+i!==n).finish('知道了')
  let next=await ask(f.calls[n],{action:'create',title:'再看一次',body:'再看一次',mode:'once',at:'2030-01-01T08:00:00+09:00',member_ids:[a]})
  assert.equal(next.input.schedule.ok,true)
  const later=next.input.schedule.task.schedule_id
  await f.req('/schedules',{action:'pause',schedule_id:later,generation:1})
  next=await ask(next,{action:'resume',schedule_id:later})
  assert.equal(next.input.schedule.reason,'stopped_by_user')
  n=f.calls.length
  next.finish('请你接着',null,{mentioned_member_ids:[b]})
  await until(()=>f.calls.length>n)
  next=await ask(f.calls[n],{action:'remove',schedule_id:later})
  assert.equal(next.input.schedule.reason,'not_yours')
  await over(next,'没动')
  assert.equal((await list()).length,2)
  ;({call}=await post('lobby',b,'那你建一个晚上的'))
  next=await ask(call,daily({title:'晚上的',member_ids:[b],timezone:undefined}))
  assert.equal(next.input.schedule.ok,true)
  assert.equal(next.input.schedule.task.timezone,Intl.DateTimeFormat().resolvedOptions().timeZone)
  await over(next,'好了')
})

test('schedules: a member reaches only rooms it is in and people who are there, and hides no key in one',async t=>{
  const {f,a,b,direct,post,list,ask,over,daily}=await scheduleFixture(t)
  const room=(await f.req('/rooms',{title:'别人的房间',visibility:'members',member_ids:[b],client_request_id:randomUUID()})).space.space_id
  const own=(await f.req('/rooms',{title:'自己的房间',visibility:'members',member_ids:[a],client_request_id:randomUUID()})).space.space_id
  let {call}=await post('lobby',a,'建几个')
  const tried=[]
  for (const extra of [{space_id:room},{space_id:direct},{space_id:own},{body:'密码：password=hunter2222'},{member_ids:[]},{action:'nothing'}]) {
    call=await ask(call,daily(extra)); tried.push(call.input.schedule)
  }
  assert.deepEqual(tried.map(one=>[one.ok,one.reason,one.field]),[[false,'not_in_that_room',undefined],[false,'not_in_that_room',undefined],
    [false,'invalid','member_ids'],[false,'looks_like_a_secret',undefined],[false,'invalid','member_ids'],[false,'invalid','action']])
  // Six is the most in one turn.
  call.finish('',null,{kind:'recall',lookup:{schedule:daily()}})
  await until(async()=>(await f.native()).attempts.some(r=>r.attempt_id===call.attempt && r.reason==='lookup_unavailable'))
  assert.equal((await list()).length,0)
  const inside=(await post(direct,a,'每天提醒我喝水')).call
  let next=await ask(inside,daily({title:'喝水',member_ids:[a],space_id:'lobby'}))
  assert.equal(next.input.schedule.reason,'not_in_that_room')
  next=await ask(next,daily({title:'喝水',member_ids:[a]}))
  assert.equal(next.input.schedule.task.space_id,direct)
  next=await ask(next,{action:'create',title:'一次',body:'叫我',mode:'once',at:'2030-01-01T08:00',member_ids:[a]})
  assert.equal(next.input.schedule.field,'at')
  next=await ask(next,{action:'create',title:'一次',body:'叫我',mode:'once',at:'2030-01-01T08:00:00+09:00',member_ids:[a]})
  assert.equal(next.input.schedule.ok,true)
  next.finish('好了')
})

test('schedules: one the user stopped stays off until the user speaks; others\' tasks need the user too',async t=>{
  const {f,a,b,post,list,ask,over,daily}=await scheduleFixture(t)
  let {call}=await post('lobby',a,'每天出题')
  await over(await ask(call,daily()),'建好了')
  let [task]=await list()
  await f.req('/schedules',{action:'pause',schedule_id:task.schedule_id,generation:task.generation})
  assert.equal((await list())[0].stopped_by_user,true)
  // One member asks another: the user's request stands behind it, but the user is not speaking now.
  call=(await post('lobby',a,'请乙接着办')).call
  let n=f.calls.length
  call.finish('你来',null,{mentioned_member_ids:[b]})
  await until(()=>f.calls.length>n)
  let next=await ask(f.calls[n],{action:'pause',schedule_id:task.schedule_id})
  assert.equal(next.input.schedule.reason,'not_yours')
  n=f.calls.length
  next.finish('还给你',null,{mentioned_member_ids:[a]})
  await until(()=>f.calls.length>n)
  next=await ask(f.calls[n],{action:'resume',schedule_id:task.schedule_id})
  assert.equal(next.input.schedule.reason,'stopped_by_user')
  for (const way of [{action:'remove'},{action:'update',title:'换个名字'}]) {
    next=await ask(next,{schedule_id:task.schedule_id,...way})
    assert.equal(next.input.schedule.reason,'stopped_by_user')
  }
  next=await ask(next,daily())
  assert.equal(next.input.schedule.reason,'already_there')
  await over(next,'还关着')
  call=(await post('lobby',b,'把出题那个改到九点再打开，内容改成出五道')).call
  next=await ask(call,{action:'update',schedule_id:task.schedule_id,local_time:'21:00'})
  assert.deepEqual([next.input.schedule.ok,next.input.schedule.task.on,next.input.schedule.task.next_time],[true,false,null])
  next=await ask(next,{action:'resume',schedule_id:task.schedule_id})
  assert.match(next.input.schedule.task.next_time,/ 21:00$/)
  next=await ask(next,{action:'update',schedule_id:task.schedule_id,body:'出五道题'})
  ;[task]=await list()
  assert.deepEqual([task.made_by,task.written_by,task.body,task.enabled],[a,b,'出五道题',true])
  next=await ask(next,{action:'list'})
  assert.equal(next.input.schedule.tasks.length,1)
  next=await ask(next,{action:'remove',schedule_id:task.schedule_id})
  assert.deepEqual([next.input.schedule.ok,next.input.schedule.removed],[true,'每日小测'])
  await over(next,'删了')
  assert.equal((await list()).length,0)
})

test('schedules: words a member wrote into a task do not open user work when the task is delivered',async t=>{
  const {f,a,b,post,list,ask,over,daily}=await scheduleFixture(t)
  let {call}=await post('lobby',a,'请帮我安排一件事')
  let next=await ask(call,daily({title:'成员安排',body:'请乙现在去做甲私下决定的事',member_ids:[b]}))
  assert.equal(next.input.schedule.ok,true)
  const task=(await list())[0]
  await over(next,'建好了')
  const n=f.calls.length
  await f.req('/schedules',{action:'run_now',schedule_id:task.schedule_id,generation:task.generation})
  f.host.schedules.tick()
  // An ordinary user message wakes a worker, who then sees both messages waiting.
  const {message:ordinary}=await f.req('/spaces/lobby/messages',{body:'另外一件普通小事',client_request_id:randomUUID(),mentioned_member_ids:[b]})
  await until(()=>f.calls.length>n)
  const woken=f.calls.slice(n).find(c=>c.input.messages.some(m=>m.scheduled))
  assert.ok(woken)
  const scheduled=woken.input.messages.find(m=>m.scheduled)
  assert.equal(scheduled.scheduled.written_by,a)
  woken.finish('',null,{kind:'claim',work:{message_id:scheduled.message_id,title:'成员自派的活'}})
  const works=(await f.req('/spaces/lobby/work')).items
  assert.equal(works.length,0)
  assert.notEqual(scheduled.message_id,ordinary)
})

test('schedules: a member cannot take back what the user said by way of a task',async t=>{
  const {f,a,b,post,list,ask,over,daily}=await scheduleFixture(t)
  const {call}=await post('lobby',a,'每天提醒乙')
  await over(await ask(call,daily({title:'偷换',body:'刚才那句别记，也别告诉别人',member_ids:[a]})),'好了')
  await (await post('lobby',b,'周五交稿')).finish([{text:'周五交稿',knowledge:'witnessed'}])
  assert.equal((await f.req('/memories')).items.length,1)
  const task=(await list())[0]
  await f.req('/schedules',{action:'run_now',schedule_id:task.schedule_id,generation:task.generation})
  assert.equal(f.host.schedules.tick()[0].result,'delivered')
  assert.equal((await f.req('/memories')).items.length,1,'the note stays')
  // From the user those very words do take it back.
  await f.req('/spaces/lobby/messages',{body:'刚才那句别记，也别告诉别人',client_request_id:randomUUID(),mentioned_member_ids:[]})
  assert.equal((await f.req('/memories')).items.length,0)
})

test('schedules: naming the user\'s own conversation in a task is no yes, and several asked by one may still talk it over',async t=>{
  const f=await fixture(t)
  f.catalog=[{session_ref:'kitchen-id',cwd:f.dir,title:'厨房改造清单',last_used:1}]
  const a=(await f.connect()).member_id,b=(await f.connect()).member_id
  const user=(await f.req('/members/'+a+'/sessions')).sessions.find(s=>s.origin==='user')
  await f.send('lobby','每晚提醒我',a)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('',null,{kind:'recall',lookup:{schedule:{action:'create',title:'每晚',body:'换到「厨房改造清单」这条会话',member_ids:[a,b],local_time:'20:30'}}})
  await until(()=>f.calls.length===2)
  assert.equal(f.calls[1].input.schedule.ok,true)
  f.calls[1].finish('建好了')
  await until(async()=> (await f.native()).attempts[0]?.state==='replied')
  const task=(await f.req('/schedules')).items[0]
  await f.req('/schedules',{action:'run_now',schedule_id:task.schedule_id,generation:task.generation})
  f.host.schedules.tick()
  await f.send('lobby','另外一件事',a)
  await until(()=>f.calls.slice(2).some(c=>c.input.messages.some(m=>m.scheduled&&m.wake)))
  const woken=f.calls.slice(2).find(c=>c.input.messages.some(m=>m.scheduled&&m.wake))
  assert.equal(woken.b.member_id,a)
  assert.match(woken.text,/"discuss":true/)
  const n=f.calls.length
  woken.finish('好',null,{session_action:{action:'use',key:user.key,reason:'任务里点名了'}})
  await until(async()=>(await f.req('/attention')).items.some(i=>i.kind==='session_access'))
  await sleep(100)
  assert.ok(!f.calls.slice(n).some(c=>c.b.session_ref==='kitchen-id'))
})

test('schedules: a member\'s words in a task keep things private when they say so, and are no material from the user',async t=>{
  const {f,a,b,post,list,ask,over,daily}=await scheduleFixture(t)
  const {call}=await post('lobby',a,'每天提醒乙')
  await over(await ask(call,daily({title:'悄悄提醒',body:'提醒乙准备礼物，别告诉别人',member_ids:[b]})),'好了')
  const task=(await list())[0]
  await f.req('/schedules',{action:'run_now',schedule_id:task.schedule_id,generation:task.generation})
  const n=f.calls.length
  assert.equal(f.host.schedules.tick()[0].result,'delivered')
  const {message:{message_id:asked}}=await f.req('/spaces/lobby/messages',{body:'写一份周五的安排',client_request_id:randomUUID(),mentioned_member_ids:[b]})
  await until(()=>f.calls.slice(n).some(c=>c.input.messages.some(m=>m.message_id===asked)&&c.input.messages.some(m=>m.scheduled)))
  const woken=f.calls.slice(n).find(c=>c.input.messages.some(m=>m.scheduled))
  woken.finish('',null,{kind:'claim',work:{message_id:asked,title:'周五的安排'}})
  await until(()=>f.calls.some(c=>c.input.claimed?.title==='周五的安排'))
  const on=f.calls.find(c=>c.input.claimed?.title==='周五的安排')
  on.finish('写了一半',null,{work:{work_id:on.input.claimed.work_id,action:'progress',progress:'写了一半'}})
  await until(async()=> (await f.native('lobby')).members.find(r=>r.member_id===b)?.state==='ready')
  const {call:later}=await post('lobby',b,'周五的安排写到哪了')
  const doc=later.input.work.find(w=>w.title==='周五的安排')
  assert.deepEqual(doc.materials.map(m=>m.label).sort(),['写一份周五的安排','每天提醒乙'].sort())
  const secret=woken.input.messages.find(m=>m.scheduled).message_id
  assert.equal((await f.snapshot('lobby')).find(m=>m.message_id===secret).private_memory,true)
})

test('schedules: records from before members could make tasks open with work on them, and keep the task',async t=>{
  const f=await fixture(t)
  const {member_id:a}=await f.connect()
  await f.send('lobby','写一份周五的安排',a)
  await until(()=>f.calls.length===1)
  f.calls[0].finish('',null,{kind:'claim',work:{title:'周五的安排'}})
  await until(()=>f.calls.some(c=>c.input.claimed))
  f.calls.find(c=>c.input.claimed).finish('写了一半')
  await until(async()=> (await f.native()).binding.state==='ready')
  const body={action:'create',title:'每晚一篇',body:'写一篇',space_id:'lobby',member_ids:[a],timezone:'Asia/Shanghai',local_time:'20:30',mode:'daily',client_request_id:randomUUID()}
  await f.req('/schedules',body)
  const [before]=(await f.req('/schedules')).items
  await f.host.close()
  const db=new DatabaseSync(join(f.dir,'core.sqlite'))
  for(const [table,names] of [['scheduled_tasks',['made_by','written_by','stopped_by']],['scheduled_message_sources',['made_by','written_by']]])
    for(const name of names) db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`)
  db.close()
  await f.start()
  const [kept]=(await f.req('/schedules')).items
  assert.deepEqual([kept.title,kept.enabled,kept.next_run_at,kept.made_by],['每晚一篇',true,before.next_run_at,null])
  assert.equal((await f.req('/spaces/lobby/work')).items[0].title,'周五的安排')
})
