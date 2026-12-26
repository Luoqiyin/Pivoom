import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { dshModelsPatch, dshDefaultModel, dshStartPatch, DshAcpClient, dshCliProvider, dshToolCall } from './dsh-cli.mts'
import { openHost } from './host.mts'

type FakeChild=EventEmitter & {stdin:PassThrough,stdout:PassThrough}
type Fixture={seen:{file:string,args:string[],sandbox?:string}[],replies:any[],launch:(file:string,args:string[])=>FakeChild,readonly child:FakeChild}
function fixture(inForce:(asked?:string)=>object|null=asked=>({sandbox:asked,approval:'ask'}),image:boolean|null=false):Fixture{
  const seen:{file:string,args:string[],sandbox?:string}[]=[]; const replies:any[]=[]; let child!:FakeChild
  const launch=(file:string,args:string[],options?:any)=>{
    seen.push({file,args,sandbox:options?.env?.PIVOOM_DSH_SANDBOX})
    child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
    child.stdin.on('finish',()=>{ child.stdout.end(); child.emit('close',0) })
    let tail=''
    child.stdin.on('data',(b:Buffer)=>{
      tail+=b.toString(); const lines=tail.split('\n'); tail=lines.pop()??''
      for(const line of lines) if(line){ const msg=JSON.parse(line); replies.push(msg); queueReply(child,msg) }
    })
    return child
  }
  const queueReply=(c:FakeChild,msg:any)=>{
    const said=msg.method==='initialize'&&inForce(seen.at(-1)!.sandbox)
    if(said) c.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'pivoom/permission',params:said})+'\n')
    if(msg.method==='initialize') c.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}},promptCapabilities:image===null?{}:{image}}}})+'\n')
    if(msg.method==='session/resume') c.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{configOptions:[]}})+'\n')
    if(msg.method==='session/new') c.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{sessionId:'opaque-new',configOptions:[]}})+'\n')
    if(msg.method==='session/list') c.stdout.write(JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{sessions:[{sessionId:'opaque-old',cwd:'C:\\work'}]}})+'\n')
    if(msg.method==='session/prompt') c.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'opaque-session',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'reply'}}}})+'\n'+JSON.stringify({jsonrpc:'2.0',id:msg.id,result:{stopReason:'end_turn'}})+'\n')
  }
  return {seen,replies,launch,get child(){return child}}
}

test('DSH CLI uses shipped ACP profile and resumes without pretending session/load',async()=>{
  const f=fixture(); const updates:any[]=[],asks:any[]=[]
  const rpc=new DshAcpClient({executable:'dsh-test',cwd:'C:\\work',session_ref:'opaque-session'},{update:u=>updates.push(u),permission:r=>{asks.push(r);return 'allow_once'}},f.launch as any)
  await rpc.load()
  assert.equal(f.seen.length,1); assert.deepEqual(f.seen[0]!.args.slice(0,3),['--profile','acp','--patch'])
  assert.match(readFileSync(f.seen[0]!.args[3]!,'utf8'),/name: \.\/pivoom-permission\.js/)
  assert.equal(f.seen[0]!.sandbox,'read-only','whoever says nothing about a tier starts it read-only')
  assert.equal(f.replies[0].method,'initialize')
  assert.deepEqual(f.replies[1],{jsonrpc:'2.0',id:2,method:'session/resume',params:{sessionId:'opaque-session',cwd:'C:\\work',mcpServers:[]}})
  const result=await rpc.prompt('hello')
  assert.equal(result.stopReason,'end_turn'); assert.equal(updates[0]!.sessionUpdate,'agent_message_chunk')
  f.child.stdout.write(JSON.stringify({jsonrpc:'2.0',id:77,method:'session/request_permission',params:{sessionId:'opaque-session',options:[]}})+'\n')
  await new Promise(r=>setTimeout(r,10))
  assert.equal(asks.length,1); assert.deepEqual(f.replies.at(-1),{jsonrpc:'2.0',id:77,result:{outcome:{outcome:'selected',optionId:'allow_once'}}})
  rpc.cancel(); await new Promise(r=>setTimeout(r,10)); assert.deepEqual(f.replies.at(-1),{jsonrpc:'2.0',method:'session/cancel',params:{sessionId:'opaque-session'}})
  assert.throws(()=>rpc.prompt('image',undefined,[{mimeType:'image/png',data:'AA=='}]),/image_unsupported/)
  // Native checks for client.steer to decide whether steering is available.
  // DSH's shipped automation profile does not advertise it, so omit the method.
  assert.equal('steer' in rpc,false)
  await rpc.close()
})

test('DSH CLI only sends image bytes on a positive ACP capability, never infers model support from a missing flag',async()=>{
  for(const image of [null,false,true]){
    const f=fixture(undefined,image)
    const rpc=new DshAcpClient({executable:'dsh-test',cwd:tmpdir(),session_ref:'opaque-session'},{update:()=>{},permission:()=>null},f.launch as any)
    try{
      await rpc.load()
      assert.equal(rpc.imageSupport,image)
      assert.equal(rpc.imageSupportSource,'model')
      const file={mimeType:'image/png',data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwChQBAAFQAJhMzygkAAAAAElFTkSuQmCC'}
      if(image){
        await rpc.prompt('look',undefined,[file])
        assert.deepEqual(f.replies.at(-1).params.prompt,[{type:'text',text:'look'},{type:'image',...file}])
      }else{
        assert.throws(()=>rpc.prompt('look',undefined,[file]))
        assert.ok(!f.replies.some(r=>r.method==='session/prompt'))
      }
    }finally{await rpc.close()}
  }
})

test('DSH CLI: a request says what it would do, taken from the notice before it',async()=>{
  const f=fixture(), asks:any[]=[], cwd=tmpdir()
  const rpc=new DshAcpClient({executable:'dsh-test',cwd,session_ref:'opaque-session'},{update:()=>{},permission:r=>{asks.push(r.toolCall);return null}},f.launch as any)
  await rpc.load()
  const say=(m:any)=>f.child.stdout.write(JSON.stringify({jsonrpc:'2.0',...m})+'\n')
  const ask=async(id:number,title:string|null,rawInput?:unknown)=>{
    if(title) say({method:'session/update',params:{sessionId:'opaque-session',update:{sessionUpdate:'tool_call',toolCallId:'c'+id,title,kind:'other',rawInput}}})
    say({id,method:'session/request_permission',params:{sessionId:'opaque-session',toolCall:{toolCallId:'c'+id},options:[]}})
    await new Promise(r=>setTimeout(r,10)); return asks.at(-1)
  }
  assert.deepEqual(await ask(1,'write',{file_path:'new-here.txt',content:'x',sandbox_permissions:'workspace-write'}),
    {toolCallId:'c1',kind:'create',title:'write',locations:[{path:join(cwd,'new-here.txt')}]})
  assert.equal((await ask(2,'edit',{file_path:join(cwd,'a.txt')})).kind,'edit')
  assert.deepEqual(await ask(3,'pwsh',{command:'git push'}),{toolCallId:'c3',kind:'execute',title:'git push',command:'git push',locations:[]})
  const moved=await ask(4,'apply_patch',{input:'*** Begin Patch\n*** Update File: a.txt\n*** Delete File: ../b.txt\n*** End Patch'})
  assert.equal(moved.kind,'delete'); assert.deepEqual(moved.locations.map((l:any)=>l.path),[join(cwd,'a.txt'),join(cwd,'..','b.txt')])
  assert.deepEqual(await ask(5,null),{toolCallId:'c5'},'one never announced says nothing, and the core refuses it')
  assert.equal(dshToolCall('x',{name:'browser',input:{}},cwd).kind,'other')
  await rpc.close()
})

test('DSH CLI provider lists only ACP-reported fields and creates via session/new',async()=>{
  const f=fixture(); const ctx={root:'C:\\root',executable:'dsh-test',cwd:'C:\\work',signal:new AbortController().signal,launch:f.launch as any}
  assert.deepEqual(await dshCliProvider.list(ctx as any),[{session_ref:'opaque-old',cwd:'C:\\work'}])
  assert.deepEqual(await dshCliProvider.create(ctx as any),{session_ref:'opaque-new',cwd:'C:\\work'})
  assert.ok(f.replies.some((m:any)=>m.method==='session/new'&&m.params.cwd==='C:\\work'))
})

test('DSH CLI: the tier decides what DSH runs with, and no session is opened before DSH confirms it',async t=>{
  const open=(f:Fixture,tier?:any)=>new DshAcpClient({executable:'dsh-test',cwd:'C:\\work',session_ref:'opaque-session'},{update:()=>{},tier},f.launch as any)
  for(const [tier,sandbox] of [['observe','read-only'],['limited','read-only'],['trusted','read-only'],['full','danger-full-access']] as const){
    const f=fixture(),rpc=open(f,tier)
    await rpc.load(tier)
    assert.equal(f.seen[0]!.sandbox,sandbox)
    assert.partialDeepStrictEqual(rpc.nativePermissions,{status:'verified',applied_tier:tier,sandbox})
    await rpc.close()
  }
  const refused=async(f:Fixture,rpc:DshAcpClient,tier:any)=>{
    await assert.rejects(rpc.load(tier),/native_permission_mismatch/)
    assert.ok(!f.replies.some(m=>m.method==='session/resume'))
    await rpc.close()
  }
  const loose=fixture(()=>({sandbox:'danger-full-access',approval:'ask'})); await refused(loose,open(loose,'limited'),'limited')
  const later=fixture(); await refused(later,open(later),'full')
  t.mock.timers.enable({apis:['setTimeout']})
  for(const answer of [null,{sandbox:'read-only',approval:'never'}]){
    const f=fixture(()=>answer),rpc=open(f,'limited'),load=refused(f,rpc,'limited')
    for(let i=0;i<20;i++) await new Promise(r=>setImmediate(r))
    t.mock.timers.tick(10_000)
    await load
  }
})

test('DSH permission plugin: holds a conversation made elsewhere, writes nothing to it, and refuses a DSH it does not know',async t=>{
  const {apply}=await import(new URL('../dsh-plugins/pivoom-permission.js',import.meta.url).href)
  const before=process.env.PIVOOM_DSH_SANDBOX,said:string[]=[]
  t.after(()=>{ if(before===undefined) delete process.env.PIVOOM_DSH_SANDBOX; else process.env.PIVOOM_DSH_SANDBOX=before })
  const dsh=()=>{
    const recorded={sandbox:'danger-full-access',approval:'never'}
    return {recorded,
      sandboxPolicy:{overrideOf:(_:unknown)=>recorded.sandbox,resolve(r:any){ return {mode:r.mode??this.overrideOf(r.session)} }},
      approval:{overrideOf:(_:unknown)=>recorded.approval,effectivePolicy(s:unknown){ return this.overrideOf(s) }}}
  }
  t.mock.method(process.stdout,'write',(text:string)=>{ said.push(text); return true })
  const run=(ctx:unknown,mode?:string)=>{ if(mode) process.env.PIVOOM_DSH_SANDBOX=mode; else delete process.env.PIVOOM_DSH_SANDBOX; apply(ctx) }
  try {
    const own=dsh(); run(own,'read-only')
    assert.equal(own.sandboxPolicy.resolve({session:{}}).mode,'read-only')
    assert.equal(own.sandboxPolicy.resolve({session:{},mode:'workspace-write'}).mode,'workspace-write','what the user allowed once still goes through')
    assert.equal(own.approval.effectivePolicy({}),'ask')
    assert.deepEqual(own.recorded,{sandbox:'danger-full-access',approval:'never'})
    assert.deepEqual(JSON.parse(said.pop()!).params,{sandbox:'read-only',approval:'ask'})
    assert.throws(()=>run(dsh()),/mode_missing/)
    const other=dsh(); assert.throws(()=>run({...other,approval:{}},'read-only'),/unsupported/)
    const deaf={...dsh(),sandboxPolicy:{overrideOf:()=>'x',resolve:()=>({mode:'workspace-write'})}}
    assert.throws(()=>run(deaf,'read-only'),/unsupported/)
    assert.equal(said.length,0)
  } finally { t.mock.restoreAll() }
})

test('DSH CLI gets the model providers added in DSH, and nothing else of that profile',()=>{
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-models-'))
  try {
    assert.equal(dshModelsPatch(home),null)
    const profile=join(home,'profiles','desktop'); mkdirSync(profile,{recursive:true})
    const mine="- id: llm-pi-ai\n  name: '@deepseek-ai/dsh-llm-pi-ai'\n  config:\n    providers:\n      mine:\n        apiKeyEnv: MINE_API_KEY\n        models:\n          - id: one\n"
    writeFileSync(join(profile,'cordis.patch.yml'),("- id: ui-chat\n  name: '@deepseek-ai/dsh-client-ui-chat'\n"+mine+"- insert:\n    - id: other\n      name: other\n").replaceAll('\n','\r\n'))
    assert.equal(readFileSync(dshModelsPatch(home)!,'utf8'),mine)
    writeFileSync(join(profile,'cordis.patch.yml'),"- id: ui-chat\n  name: '@deepseek-ai/dsh-client-ui-chat'\n")
    assert.equal(dshModelsPatch(home),null)
  } finally { rmSync(home,{recursive:true,force:true}) }
})

test('DSH CLI starts on the model the person made the default in DSH, and moves a session nobody gave a model to it',{skip:process.platform!=='win32'},async t=>{
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-default-'))
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  assert.equal(dshDefaultModel(home),null)
  const profile=join(home,'profiles','desktop'); mkdirSync(profile,{recursive:true})
  const say=(config:string)=>writeFileSync(join(profile,'cordis.patch.yml'),("- id: agent-default-model\n  name: '@deepseek-ai/dsh-agent-default-model'\n  config:\n"+config+"- id: other\n  config:\n    provider: wrong\n    model: wrong\n").replaceAll('\n','\r\n'))
  say('    provider: mine\n')
  assert.equal(dshDefaultModel(home),null,'half a choice is none')
  say("    provider: 'mine'\n    model: sees-1.0\n    reasoningEffort: max\n")
  assert.deepEqual(dshDefaultModel(home),{provider:'mine',model:'sees-1.0',effort:'max'})
  const file=dshStartPatch({provider:'mine',model:'sees-1.0',effort:null},home)!
  assert.equal(readFileSync(file,'utf8'),'- id: acp\n  config:\n    provider: "mine"\n    model: "sees-1.0"\n')
  assert.notEqual(dshStartPatch({provider:'mine',model:'other',effort:null},home),file,'members on different models do not share one')

  // The launcher as DSH installs it, so that its folder and settings are read as in earnest.
  const node=join(home,'node.exe'), executable=join(home,'dsh.cmd')
  writeFileSync(node,''); writeFileSync(executable,`@echo off\r\n"${node}" "D:\\x\\bin.js" %*\r\n`)
  const old=process.env.DSH_HOME; process.env.DSH_HOME=home
  t.after(()=>{ if(old===undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME=old })
  const value=(provider:string,model:string)=>JSON.stringify([provider,model])
  const run=async(choice:object|null,model=value('deepseek-official','deepseek-v4-flash'))=>{
    const state={model,effort:'high'}
    const options=()=>[{id:'model',category:'model',type:'select',currentValue:state.model,options:[['deepseek-official','deepseek-v4-flash'],['mine','sees-1.0'],['mine','other']].map(([p,m])=>({value:value(p!,m!),name:m}))},
      {id:'reasoning_effort',category:'thought_level',type:'select',currentValue:state.effort,options:['high','max'].map(value=>({value,name:value}))}]
    const f=fixture(undefined,true)
    let args:string[]=[]
    const launch=(file:string,given:string[],opts:any)=>{ args=given; const child=(f.launch as (file:string,args:string[],options:any)=>FakeChild)(file,given,opts)
      child.stdin.on('data',(b:Buffer)=>{ for(const line of b.toString().split('\n').filter(Boolean)){ const {id,method,params}=JSON.parse(line)
        if(method==='session/set_config_option'){ if(params.configId==='model') state.model=params.value; else state.effort=params.value
          child.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result:{configOptions:options()}})+'\n') } } })
      return child }
    const rpc=new DshAcpClient({executable,cwd:home,session_ref:'opaque-session'} as any,{update:()=>{},permission:()=>null,modelChoice:()=>choice} as any,launch as any)
    try {
      await rpc.load(); rpc.captureOptions(options())
      await rpc.prompt('hello'); await rpc.prompt('again')
      const patches=args.flatMap((arg,i)=>args[i-1]==='--patch'?[readFileSync(arg,'utf8')]:[])
      return {state,start:patches.find(text=>text.startsWith('- id: acp\n')),sets:f.replies.filter(r=>r.method==='session/set_config_option').length}
    } finally { await rpc.close() }
  }
  const followed=await run(null)
  assert.match(followed.start!,/"mine"\n    model: "sees-1.0"/)
  assert.deepEqual([followed.state,followed.sets],[{model:value('mine','sees-1.0'),effort:'max'},2],'set once, not before every message')
  const chosen=await run({provider:'mine',model:'other',effort:null})
  assert.match(chosen.start!,/model: "other"/)
  assert.equal(chosen.state.model,value('mine','other'),'what was chosen here comes first')
  const kept=await run(null,value('mine','other'))
  assert.deepEqual([kept.state.model,kept.sets],[value('mine','other'),0],'a session with a model of its own keeps it')
})

// As DSH does it: whoever opens a session holds it until that process ends, and everyone else is refused.
function sharedDsh(){
  let holder:FakeChild|null=null
  const seen:{refused:number,prompts:string[],readonly held:boolean,gate:Promise<void>|null}={refused:0,prompts:[],gate:null,get held(){return holder!==null}}
  const launch=(place:string)=>(_file:string,_args:string[],options:any)=>{
    const child:FakeChild=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough()})
    const say=(message:object)=>child.stdout.write(JSON.stringify({jsonrpc:'2.0',...message})+'\n')
    child.stdin.on('finish',()=>{ if(holder===child) holder=null; child.stdout.end(); child.emit('close',0) })
    let tail=''
    child.stdin.on('data',async(b:Buffer)=>{
      tail+=b.toString(); const lines=tail.split('\n'); tail=lines.pop()??''
      for(const line of lines) if(line){
        const {id,method,params}=JSON.parse(line)
        if(method==='initialize') {
          say({method:'pivoom/permission',params:{sandbox:options.env.PIVOOM_DSH_SANDBOX,approval:'ask'}})
          say({id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}},promptCapabilities:{image:true}}}})
        } else if(method==='session/resume') {
          if(holder&&holder!==child) { seen.refused++; say({id,error:{code:-32603,message:'Internal error',data:{details:'session "shared" is already owned by an active write handle'}}}) }
          else { holder=child; say({id,result:{configOptions:[]}}) }
        } else if(method==='session/prompt') {
          seen.prompts.push(place)
          await seen.gate
          const text:string=params.prompt[0].text, probe=text.split('\n').at(-1)!.replace(/^(?:用户正文|User content) /,'')
          const attempt=/"attempt":"([^"]+)"/.exec(text)![1], reply=probe.startsWith('"')?JSON.parse(probe).split(' ').at(-1):'ok'
          say({method:'session/update',params:{sessionId:'shared',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({attempt,kind:'reply',reply})}}}})
          say({id,result:{stopReason:'end_turn'}})
        } else if(id!=null) say({id,result:{}})
      }
    })
    return child
  }
  return {seen,launch}
}
const factory=(launch:unknown)=>(b:any,callbacks:any)=>new DshAcpClient(b,callbacks,launch as any)
const timing={quiet:1,limit:1,firstLookMs:10}
const caller=(host:any)=>async(path:string,body?:object)=>{
  const k=host.keys
  const response=await fetch('http://127.0.0.1:'+k.port+'/api/v2'+path,{method:body?'POST':'GET',body:body?JSON.stringify(body):null,headers:{
    authorization:'Bearer '+(body?k.write_token:k.read_token),'x-pivoom-instance':k.instance_id,'content-type':'application/json'}})
  assert.ok(response.ok)
  return response.json() as any
}
const until=async(check:()=>unknown,what:string)=>{ for(let i=0;i<500;i++){ if(await check()) return; await new Promise(r=>setTimeout(r,20)) } assert.fail(what) }

test('DSH CLI: two programs share one session; an idle one lets go, and the other waits instead of failing',async t=>{
  const {seen,launch}=sharedDsh()
  const open=async(place:string)=>{
    const root=mkdtempSync(join(tmpdir(),'dsh-shared-'))
    const host:any=await openHost({data_dir:root,bindings:[{
      platform:'dsh',member_id:'member',display_name:'Fixture',space_id:'lobby',session_ref:'shared',
      executable:process.execPath,cwd:process.cwd(),domain:'cli',purpose:'chat',exclusive:true,
      binding_rev:1,policy_rev:1,expires_at:new Date(Date.now()+600000).toISOString(),
    }]} as any,{factory:factory(launch(place)),timing} as any)
    const call=caller(host)
    t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true,maxRetries:3})})
    return {member:async()=>(await call('/spaces/lobby/native')).binding,
      send:(id:string)=>call('/spaces/lobby/messages',{client_request_id:id,body:'test',mentioned_member_ids:['member']})}
  }
  const lobby=await open('lobby')
  await until(async()=>(await lobby.member()).state==='ready','the first place opens it')
  const room=await open('room')
  await until(()=>seen.refused>0,'the second is refused while the first holds it')
  assert.notEqual((await room.member()).state,'unavailable','held by someone else is a wait, not a failure')
  await room.send('one')
  await until(()=>seen.prompts.includes('room'),'the second gets its turn once the first let go')
  await lobby.send('two')
  await until(()=>seen.prompts.includes('lobby'),'and the first gets it back')
  await until(()=>!seen.held,'nobody keeps it when idle')
  assert.equal((await lobby.member()).image_input,true,'what DSH can take is still known while nobody holds the session')
  assert.deepEqual(seen.prompts,['room','lobby'])
})

test('DSH CLI: a member at work in one place is never shown as shut out of its own session in another',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dsh-own-'))
  const {seen,launch}=sharedDsh()
  const platforms={inspect:async()=>'idle',executable:()=>process.execPath,list:async()=>({installed:true,sessions:[]}),
    create:async()=>({platform:'dsh',cwd:root,session_ref:'shared'})}
  const host:any=await openHost({data_dir:root} as any,{platforms,factory:factory(launch('any')),timing} as any)
  t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true,maxRetries:3})})
  const call=caller(host), command=(fields:object)=>host.command({instance_id:host.keys.instance_id,command_id:randomUUID(),...fields})
  const {member_id}=await command({type:'member.connect',platform:'dsh',expires_at:new Date(Date.now()+600000).toISOString()})
  const room=(await call('/rooms',{title:'Room',member_ids:[member_id],client_request_id:randomUUID(),visibility:'members'})).space.space_id
  const at=async(space:string)=>{const {state,session_wait}=(await call('/spaces/'+space+'/native')).binding;return {state,session_wait}}
  const say=(space:string,mentioned_member_ids:string[])=>call('/spaces/'+space+'/messages',{client_request_id:randomUUID(),body:'test',mentioned_member_ids})
  const rest={state:'ready',session_wait:undefined}
  await until(async()=>(await at('lobby')).state==='ready'&&!seen.held,'opened, and let go of')
  const before=seen.prompts.length
  let go=()=>{}
  seen.gate=new Promise(resolve=>{go=resolve})
  await say(room,[member_id])
  await until(()=>seen.prompts.length===before+1,'at work in the room')
  // The lobby opens its session again by itself, for the new tier, and is refused with nothing waiting there.
  const refused=seen.refused
  const lobby=(await call('/spaces/lobby/native')).binding
  await command({type:'permission.mode',member_id,space_id:'lobby',binding_rev:lobby.binding_rev,policy_rev:lobby.policy_rev,tier:'trusted'})
  await until(()=>seen.refused>refused,'the lobby is refused')
  await until(async()=>(await at('lobby')).state==='ready','and is at rest')
  assert.deepEqual(await at('lobby'),rest)
  // With something waiting there it is the member being busy, which needs nothing from the user.
  await say('lobby',[member_id])
  await until(async()=>(await at('lobby')).session_wait,'the lobby waits')
  assert.equal((await at('lobby')).session_wait,'busy')
  seen.gate=null
  go()
  await until(()=>seen.prompts.length===before+2,'and goes on once the room is done')
  await until(()=>!seen.held,'nobody keeps it')
  assert.deepEqual([await at('lobby'),(await at(room)).session_wait],[rest,undefined])
})

test('DSH CLI: only the refusal of its own session counts as in use',async()=>{
  const rpc:any=new DshAcpClient({executable:'dsh-test',cwd:tmpdir(),session_ref:'mine'} as any,{update:()=>{}} as any,fixture().launch as any)
  const said=(method:string,details:string)=>rpc.rpcError(method,{code:-32603,data:{details}}).message
  assert.equal(said('session/resume','session "mine" is already owned by an active write handle'),'thread_writer_busy')
  assert.equal(said('session/resume','session "other" is already owned by an active write handle'),'rpc_error')
  assert.equal(said('session/resume','private details'),'rpc_error')
  assert.equal(said('session/prompt','session "mine" is already owned by an active write handle'),'rpc_error')
  await rpc.close()
})
