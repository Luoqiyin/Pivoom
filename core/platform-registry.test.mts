import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { registerCli, registerDesktop, type CliProvider, type DesktopRow } from './platform-registry.mts'
import { Platforms } from './platforms.mjs'
import { createAdapter } from './adapters.mjs'
import { openHost } from './host.mts'

test('an adapter hears callbacks its caller sets after making it',()=>{
  let inside:any
  registerCli('test-late',{executable:()=>process.execPath,list:async()=>[],guard:()=>undefined,create:async({cwd}:{cwd:string})=>({cwd,session_ref:randomUUID()}),
    inspect:async()=>'idle',adapter:(_binding:unknown,callbacks:any)=>{inside=callbacks;return {load:async()=>{},prompt:async()=>({}),steer:async()=>{},cancel:async()=>{},close:async()=>{}}}} as unknown as CliProvider)
  const callbacks:any={update:()=>'early',lost:()=>'early'}
  createAdapter({platform:'test-late'},callbacks)
  callbacks.update=()=>'late'
  callbacks.lost=()=>'late'
  assert.deepEqual([inside.update(),inside.lost()],['late','late'])
  assert.equal(typeof inside.modelChoice,'function')
})

test('registered providers isolate CLI discovery, desktop links and identical native IDs',async t=>{
  const root=mkdtempSync(join(tmpdir(),'registry-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const sent:string[][]=[],guarded:string[]=[],stopped:string[]=[],platforms=['test-cli-a','test-cli-b'] as const
  const nativeId=randomUUID()
  const bindings=platforms.map((platform,index)=>{
    const provider:CliProvider={
      executable:()=>process.execPath,
      list:async()=>{ if(index===0) throw Error('offline'); return [] },
      guard:(_root,cwd)=>guarded.push(cwd),
      create:async({cwd})=>({cwd,session_ref:randomUUID()}),
      inspect:async()=> 'idle',
      adapter:()=>({load:async()=>{},close:async()=>{},prompt:async()=>assert.fail('unexpected CLI prompt')}),
    }
    registerCli(platform,provider)
    assert.throws(()=>registerCli(platform,provider))
    registerDesktop(platform,()=>{
      const rows:DesktopRow[]=[]
      return {
        nativeApprovalPolicy:'notify_only',
        service({signal,report}) {
          signal.addEventListener('abort',()=>stopped.push(platform))
          report('connected')
        },
        availability:()=>true,
        inventory:async()=>rows,
        async create(title){
          const row:DesktopRow={nativeId,title,state:'idle'}
          rows.push(row)
          return row
        },
        async rename(){},cancel(){},watch:()=>()=>{},
        async send(input){
          sent.push([platform,input.nativeId,input.memberOrigin.memberId])
          return {state:'replied',replyText:'ok'}
        },
      }
    })
    return {platform,member_id:randomUUID(),space_id:'lobby',display_name:platform,domain:'cli',
      purpose:'chat',exclusive:true,binding_rev:1,policy_rev:1,session_ref:randomUUID(),cwd:root,
      executable:process.execPath,expires_at:new Date(Date.now()+600000).toISOString(),verified:true}
  })
  const provider=new Platforms(root,{agy:root,codex:root})
  const row=await provider.create(platforms[0],provider.executable(platforms[0]))
  assert.deepEqual(guarded,[row.cwd])
  assert.equal(await provider.inspect({...row,platform:platforms[0]}),'idle')
  assert.equal(typeof createAdapter(bindings[0]!,{}).load,'function')
  const host=await openHost({data_dir:root,bindings},{platforms:provider,waitDesktopLink:true,
    timing:{quiet:10,limit:500,firstLookMs:50},quota:async()=>[]})
  try {
    const call=async(path:string,body?:unknown)=>{
      const keys=host.keys
      const response=await fetch('http://127.0.0.1:'+keys.port+'/api/v2'+path,{
        method:body?'POST':'GET',headers:{authorization:'Bearer '+(body?keys.write_token:keys.read_token),
        'X-Pivoom-Instance':keys.instance_id,'content-type':'application/json'},body:JSON.stringify(body)})
      const result=await response.json() as {platforms:{platform:string,surfaces:Record<"cli"|"desktop",{available:boolean}>}[],sessions:{domain:string}[]}
      assert.ok(response.ok,JSON.stringify(result))
      return result
    }
    const link=(platform:string,enabled:boolean,revision:number)=>host.command({type:'desktop.link',instance_id:host.keys.instance_id,platform,enabled,revision})
    const status=async()=> (await call('/platforms')).platforms.filter(p=>platforms.some(id=>id===p.platform))
      .map(p=>[p.surfaces.cli.available,p.surfaces.desktop.available])
    assert.deepEqual(await status(),[[false,false],[true,false]])
    await link(platforms[0],true,0)
    assert.deepEqual(await status(),[[false,true],[true,false]])
    await link(platforms[1],true,0)
    for(const {member_id,platform} of bindings){
      await call('/spaces/lobby/members/'+member_id+'/session-pin-new',{surface:'desktop',lock:true})
      const view=await call('/members/'+member_id+'/sessions?space_id=lobby&refresh=1')
      assert.equal(view.sessions.filter(s=>s.domain==='desktop').length,1)
      assert.ok(!JSON.stringify(view).includes(nativeId))
      await call('/spaces/lobby/messages',{client_request_id:randomUUID(),body:'ping',mentioned_member_ids:[member_id]})
      for(let i=0;i<200&&!sent.some(x=>x[0]===platform);i++) await delay(20)
      assert.deepEqual(sent.at(-1),[platform,nativeId,member_id])
    }
    assert.equal(sent.length,2)
    await link(platforms[0],false,1)
    assert.deepEqual(stopped,[platforms[0]])
    assert.deepEqual(await status(),[[false,false],[true,true]])
  } finally { await host.close() }
  assert.deepEqual(stopped,platforms)
})
