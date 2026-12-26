import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { InboxItem, SessionList, PlatformEntry, NativeView } from '../shared/index.mts'
import { registerCli, registerDesktop, type DesktopRow, type DesktopResult, type NativeWait } from './platform-registry.mts'
import { openHost } from './host.mts'

async function until(check:()=>Promise<boolean>|boolean) {
  const deadline=Date.now()+5000
  while (!await check()) {
    assert.ok(Date.now()<deadline,'timed out waiting for state change')
    await delay(10)
  }
}

test('notify-only desktop waits are scoped, counted and withdrawn without shell approval',async t=>{
  const root=mkdtempSync(join(tmpdir(),'native-wait-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const platform='test-notice',member_id=randomUUID(),nativeId=randomUUID()
  const rows:DesktopRow[]=[],notifications:unknown[]=[]
  let wait:NativeWait|null=null, request='',queries=0,creates=0,renames=0
  let finish=Promise.withResolvers<DesktopResult>()
  const factory=()=>({load:async()=>{},close:async()=>{},prompt:async()=>assert.fail('unexpected CLI prompt')})
  registerCli(platform,{adapter:factory,list:async()=>[],create:async()=>assert.fail('unexpected CLI create')})
  registerDesktop(platform,()=>({
    nativeApprovalPolicy:'notify_only',service:({report})=>report('connected'),
    availability:()=>true,watch:()=>()=>{},inventory:async()=>rows,
    async create(title){ creates++;const row:DesktopRow={nativeId,title,state:'idle'};rows.push(row);return row },
    async rename(){renames++},
    async send(input){request=input.clientRequestId;return finish.promise},
    nativeWait(){queries++;return wait},
    cancel(){finish.resolve({state:'unknown'})},
  }))
  const unsupported='test-existing'
  registerCli(unsupported,{adapter:factory,list:async()=>[],create:async()=>assert.fail('unexpected CLI create')})
  registerDesktop(unsupported,()=>({
    nativeApprovalPolicy:'notify_only',service:({report})=>report('connected'),canCreate:false,canRename:false,
    availability:()=>true,watch:()=>()=>{},inventory:async()=>[],
    async create(){creates++;throw Error('unexpected create')}, async rename(){renames++},
    async send(){throw Error('unexpected send')},cancel(){},
  }))
  const other=randomUUID()
  const bindings=[platform,unsupported].map((id,i)=>({platform:id,member_id:i?other:member_id,
    display_name:id,space_id:'lobby',domain:'cli',purpose:'chat',exclusive:true,binding_rev:1,policy_rev:1,
    session_ref:randomUUID(),cwd:root,executable:process.execPath,verified:true,expires_at:new Date(Date.now()+600000).toISOString()}))
  const host=await openHost({data_dir:root,bindings},{factory,waitDesktopLink:true,notify:data=>notifications.push(data),
    timing:{quiet:10,limit:500,firstLookMs:50},surfaceTiming:{pollMs:5}})
  const {keys}=host
  const fetchCore=(path:string,body?:unknown)=>fetch('http://127.0.0.1:'+keys.port+'/api/v2'+path,{
    method:body?'POST':'GET',headers:{authorization:'Bearer '+(body?keys.write_token:keys.read_token),
    'X-Pivoom-Instance':keys.instance_id,'content-type':'application/json'},body:JSON.stringify(body)})
  const call=async <T,>(path:string,body?:unknown,status=200)=>{
    const response=await fetchCore(path,body)
    const result=await response.json()
    assert.equal(response.status,status,JSON.stringify(result))
    return result as T
  }
  const inbox=async()=> (await call<{items:InboxItem[]}>('/attention')).items
  const notices=async()=> (await inbox()).filter(item=>item.kind==='native_wait')
  const pin=(id:string,status=200)=>call<{error?:string}>('/spaces/lobby/members/'+id+'/session-pin-new',{surface:'desktop',lock:true},status)
  const sessions=()=>call<SessionList>('/members/'+other+'/sessions?space_id=lobby')
  const send=()=>call<{message:{message_id:string}}>('/spaces/lobby/messages',
    {client_request_id:randomUUID(),body:'ping',mentioned_member_ids:[member_id]},201)
  const link=(id:string,enabled=true)=>host.command({type:'desktop.link',platform:id,instance_id:keys.instance_id,enabled,revision:enabled?0:1})
  try {
    await link(platform);await link(unsupported)
    const {platforms}=await call<{platforms:PlatformEntry[]}>('/platforms')
    const caps=(id:string)=>platforms.find(p=>p.platform===id)?.surfaces?.desktop
    const no={canCreate:false,canRename:false,canAdopt:false}
    assert.deepEqual(caps(unsupported),{...no,available:true,supported:true})
    assert.deepEqual(caps(platform),{canCreate:true,canRename:true,canAdopt:false,available:true,supported:true})
    const before=await sessions()
    assert.deepEqual(before.desktopCapabilities,no)
    assert.deepEqual((await call<NativeView>('/spaces/lobby/native')).members.find(m=>m.member_id===other)?.desktopCapabilities,no)
    assert.equal((await pin(other,409)).error,'desktop_create_unsupported')
    const path='/surfaces/'+unsupported+'/desktop/conversations'
    assert.deepEqual(await call(path,{},409),{error:'desktop_create_unsupported'})
    assert.deepEqual(await call(path+'/opaque/rename',{title:'test'},409),{error:'desktop_rename_unsupported'})
    assert.equal(creates+renames,0)
    assert.deepEqual((await sessions()).sessions,before.sessions)
    await pin(member_id)
    const {message}=await send()
    await until(()=>!!request)
    const count=(await inbox()).length
    const valid:NativeWait={clientRequestId:request,nativeId,kind:'approval'}
    for(const wrong of [{...valid,nativeId:randomUUID()},{...valid,clientRequestId:randomUUID()}]){
      wait=wrong
      const start=queries
      await until(()=>queries>start)
      assert.equal((await notices()).length,0)
    }
    const stream=(await fetchCore('/events')).body!.getReader()
    try {
      await stream.read()
      const changed=async()=>{
        let data=''
        await until(async()=>{
          const chunk=await Promise.race([stream.read(),delay(3000,null,{ref:false})])
          assert.ok(chunk?.value)
          data+=new TextDecoder().decode(chunk.value)
          return data.includes('"type":"space.changed"')&&data.includes('"reason":"native"')
        })
      }
      wait=valid
      await changed()
      const [card]=await notices()
      assert.ok(card)
      assert.equal((await inbox()).length,count+1)
      assert.ok(Number.isFinite(Date.parse(card.created_at)))
      assert.deepEqual(card,{kind:'native_wait',platform,reason:'approval',member_id,space_id:'lobby',
        attempt_id:card.attempt_id,item_id:card.item_id,message_id:message.message_id,created_at:card.created_at})
      assert.ok(!JSON.stringify(card).includes(nativeId)&&!JSON.stringify(card).includes(request))
      for(const allow of [true,false]){
        await assert.rejects(host.command({type:'permission.decide',command_id:randomUUID(),instance_id:keys.instance_id,
          attempt_id:card.attempt_id,challenge:card.item_id,allow}),/forbidden/)
      }
      assert.deepEqual(await notices(),[card])
      assert.deepEqual(notifications,[])
      wait=null
      await changed()
      assert.equal((await inbox()).length,count)
      wait={...valid,kind:'question'}
      await until(async()=> (await notices())[0]?.reason==='question')
      assert.notEqual((await notices())[0]?.item_id,card.item_id)
      finish.resolve({state:'replied',replyText:'ok'})
      await until(async()=>!(await notices()).length)
      finish=Promise.withResolvers<DesktopResult>()
      await send()
      await until(()=>request!==valid.clientRequestId)
      wait={...valid,clientRequestId:request}
      await until(async()=> (await notices()).length===1)
      // Release the observation without returning a reply.
      finish.resolve({state:'unknown'})
      await until(async()=>!(await notices()).length)
      await link(platform,false)
      assert.deepEqual(await notices(),[])
    } finally { await stream.cancel() }
  } finally { finish.resolve({state:'unknown'});await host.close() }
})
