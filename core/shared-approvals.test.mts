import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { registerCli, registerDesktop, type NativeApproval } from './platform-registry.mts'
import { DatabaseSync } from 'node:sqlite'
import { Allowed } from './allowed.mts'
import { SharedApprovals } from './shared-approvals.mts'
import { ClaudeDesktopTransport } from './claude-desktop.mts'
import { openHost } from './host.mts'
import { register } from '../claude-plugins/pivoom-desktop-bridge/hooks/register.js'

async function until(check:()=>boolean){
  const end=Date.now()+5000
  while(!check()){assert.ok(Date.now()<end,'condition timeout');await delay(15)}
}

test('shared approvals bind a single live request and fence late or uncertain replies',async()=>{
  const requestId=randomUUID(),nativeId=randomUUID(),cwd=tmpdir()
  let tier:string|null='limited'
  const item:NativeApproval={clientRequestId:requestId,nativeId,itemId:randomUUID(),title:'edit',tool:'Edit',kind:'edit',locations:[{path:'example.txt'}],cwd}
  let pending=[item]
  const requests:string[]=[],closed:string[]=[],answers:boolean[]=[]
  const transport={
    nativeApprovals:()=>pending,
    async answerNative(_request:string,_id:string,allow:boolean){answers.push(allow);return 'unknown' as const},
  }
  const approvals=new SharedApprovals(transport,{
    nativeId,requestId,cwd,platform:'test',attemptId:randomUUID(),messageId:randomUUID(),spaceId:'lobby',memberId:randomUUID(),
    bindingRev:1,policyRev:1,current:()=>tier,changed(){},accepted(){assert.fail('unknown is not acceptance')},
    notify:m=>(m.type==='permission.request'?requests:closed).push(String(m.challenge)),
  })
  pending=[{...item,nativeId:randomUUID()},{...item,clientRequestId:randomUUID()}]
  approvals.sync()
  assert.equal(requests.length,0)
  pending=[item];approvals.sync();approvals.sync()
  assert.equal(requests.length,1)
  assert.notEqual(approvals.cards()[0]?.item_id,requests[0])
  pending=[]
  await assert.rejects(approvals.answer(requests[0]!,true),/not_active/)
  assert.deepEqual(closed,requests)
  pending=[{...item,itemId:randomUUID()}];approvals.sync()
  tier='trusted'
  await assert.rejects(approvals.answer(requests[1]!,true),/not_active/)
  assert.equal(answers.length,0)
  approvals.sync();approvals.sync()
  assert.deepEqual(answers,[true])
  pending=[{...item,itemId:randomUUID(),cwd:join(cwd,'another')}]
  approvals.sync()
  assert.equal(approvals.cards().length,1)
  const challenge=requests.at(-1)!
  await Promise.all([assert.rejects(approvals.answer(challenge,false),/outcome_unconfirmed/),
    assert.rejects(approvals.answer(challenge,true),/not_active/)])
  approvals.sync()
  assert.deepEqual(answers,[true,false])
  pending=[{...item,itemId:randomUUID(),kind:'execute'}];approvals.sync()
  tier=null;approvals.sync()
  assert.deepEqual(closed,requests)
  approvals.close()
})

test('isolated bridge and host: policy, dialog race, fallback, scope and revocation',async t=>{
  const home=mkdtempSync(join(tmpdir(),'shared-hook-')),root=join(home,'.pivoom','claude-host')
  const platform='test-bridge',session=randomUUID(),member_id=randomUUID(),turnId=randomUUID()
  const transport=new ClaudeDesktopTransport({root,dataDir:home,pollMs:15})
  const factory=()=>({load:async()=>{},close:async()=>{},prompt:async()=>assert.fail('unexpected CLI send')})
  registerCli(platform,{adapter:factory,list:async()=>[],create:async()=>assert.fail()})
  registerDesktop(platform,()=>transport)
  const mailbox=new Map<string,string>(),sends:string[]=[]
  const host=await openHost({data_dir:home,bindings:[{platform,member_id,
    display_name:platform,space_id:'lobby',domain:'cli',purpose:'chat',exclusive:true,binding_rev:1,policy_rev:1,
    session_ref:randomUUID(),cwd:home,executable:process.execPath,verified:true,expires_at:new Date(Date.now()+600000).toISOString()}]},
    {factory,timing:{quiet:5,limit:500,firstLookMs:30},surfaceTiming:{pollMs:10},notify(m){
      if(m.type==='permission.request')mailbox.set(String(m.challenge),String(m.attempt_id))
      if(m.type==='permission.closed')mailbox.delete(String(m.challenge))
    }})
  t.after(async()=>{await host.close();rmSync(home,{recursive:true,force:true,maxRetries:3})})
  const command=(type:string,data:Record<string,unknown>)=>host.command({type,instance_id:host.keys.instance_id,command_id:randomUUID(),...data})
  const mode=(tier:string)=>command('permission.mode',{member_id,space_id:'lobby',binding_rev:1,policy_rev:1,tier})
  const call=async(path:string,body?:unknown)=>{
    const keys=host.keys
    const res=await fetch('http://127.0.0.1:'+keys.port+'/api/v2'+path,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+(body?keys.write_token:keys.read_token),'X-Pivoom-Instance':keys.instance_id,
        'content-type':'application/json'},body:JSON.stringify(body)})
    assert.ok(res.ok,String(res.status))
    return await res.json() as {sessions:{key:string,domain:string}[],items:{kind:string}[]}
  }
  const hooks=new Map<string,Function>()
  register((event:string,fn:Function)=>hooks.set(event,fn))
  let tick=()=>{},budget=10000
  const read=(path:string)=>readFileSync(path,'utf8')
  const $={
    fs:{write:writeFileSync,read,rename:renameSync,exists:existsSync,remove:rmSync,list:(path:string)=>readdirSync(path).map(name=>({name}))},
    env:{get:(key:string)=>key==='CLAUDE_CODE_ENTRYPOINT'?'claude-desktop':home},
    session:{info:()=>({transcriptPath:join(home,session+'.jsonl')})},
    clock:{every:(_ms:number,fn:()=>void)=>{const before=tick;tick=()=>{before();fn()}},sleep:delay},
    prompt:{submit:async({text}:{text:string})=>{
      // As Claude does it: the sender's own hooks never hear this, the answer says who sent it.
      await invoke('turn.start',{turnId,text:'frame '+text})
      sends.push(text)
      return {text,origin:{kind:'plugin',name:'pivoom-desktop-bridge@pivoom'}}
    }},
  }
  const invoke=(event:string,args:object,next:Function=async()=>({}),signal=new AbortController().signal)=>
    hooks.get(event)!($,args,Object.assign(next,{signal,origin:{plugin:'engine'},budget:{remainingMs:budget}}))
  await invoke('session.start',{cwd:home})
  await command('desktop.link',{platform,enabled:true,revision:0})
  tick()
  await until(()=>transport.availability())
  const view=await call('/members/'+member_id+'/sessions?space_id=lobby')
  await command('session.assign',{space_id:'lobby',member_id,session_key:view.sessions.find(r=>r.domain==='desktop')!.key,locked:true,expected_revision:0})
  await call('/spaces/lobby/messages',{client_request_id:randomUUID(),body:'example',mentioned_member_ids:[member_id]})
  await until(()=>{tick();return sends.length===1})
  const tool='Bash',input={command:'private-command-marker'}
  const runs:string[]=[]
  const attempt=(verdict='ask',race?:AbortController)=>{
    const tool_use_id=randomUUID()
    return invoke('tool.call',{tool,tool_use_id,...input},async()=>{
      const result=await invoke('tool.check',{tool,tool_use_id,input,approver:'host'},async()=>({decision:verdict}))
      let answer=result.decision,reason=result.reason
      if(answer==='ask'){
        const out=await invoke('classic.PermissionRequest',{session_id:session,tool_name:tool,tool_input:input},async()=>({}),race?.signal)
        answer=out.decision?.behavior??'platform'
        reason=out.decision?.message
      }
      if(answer==='allow')await invoke('tool.run',{tool,tool_use_id},async()=>{runs.push(tool_use_id);return {result:{}}})
      return answer==='deny'?(reason?{isError:true,text:reason}:{deny:'blocked'}):{result:answer}
    })
  }
  await mode('full')
  assert.deepEqual(await attempt('deny'),{deny:'blocked'})
  assert.deepEqual(await attempt(),{result:'allow'})
  assert.equal(mailbox.size,0)
  await mode('observe')
  assert.deepEqual(await attempt(),{isError:true,text:'Permission declined in Pivoom.'})
  assert.equal(mailbox.size,0)
  await mode('limited')
  const manual=attempt()
  await until(()=>mailbox.size===1)
  const [challenge,attempt_id]=[...mailbox][0]!
  const attention=await call('/attention')
  assert.equal(attention.items.filter(i=>i.kind==='approval').length,1)
  assert.ok(!JSON.stringify(attention).includes(challenge))
  const dir=join(root,'approvals')
  const contents=readdirSync(dir).map(file=>read(join(dir,file))).join('')
  assert.ok(!contents.includes(input.command)&&!contents.includes(sends[0]!))
  const decide=(allow:boolean)=>command('permission.decide',{challenge,attempt_id,allow})
  const accepted=decide(true)
  await assert.rejects(decide(false),/not_active/)
  assert.deepEqual(await accepted,{allow:true})
  assert.deepEqual(await manual,{result:'allow'})
  assert.equal(mailbox.size,0)
  const denial=attempt()
  await until(()=>mailbox.size===1)
  const [denyChallenge]=mailbox.keys()
  assert.deepEqual(await command('permission.decide',{challenge:denyChallenge,attempt_id,allow:false}),{allow:false})
  assert.deepEqual(await denial,{isError:true,text:'Permission declined in Pivoom.'})
  const race=new AbortController(),nativeFirst=attempt('ask',race)
  await until(()=>mailbox.size===1)
  const [late]=mailbox.keys()
  race.abort()
  assert.deepEqual(await nativeFirst,{result:'platform'})
  await until(()=>mailbox.size===0)
  await assert.rejects(command('permission.decide',{challenge:late,attempt_id,allow:true}),/not_active/)
  budget=1000
  const timeout=attempt()
  await until(()=>mailbox.size===1)
  assert.deepEqual(await timeout,{result:'platform'})
  await until(()=>mailbox.size===0)
  budget=450
  assert.deepEqual(await attempt(),{result:'platform'})
  budget=10000
  const pending=attempt()
  await until(()=>mailbox.size===1)
  await invoke('prompt.submit',{text:sends[0],origin:{kind:'composer'}})
  assert.deepEqual(await pending,{result:'platform'})
  await until(()=>mailbox.size===0)
  await mode('full')
  assert.deepEqual(await attempt(),{result:'platform'})
  assert.equal(runs.length,2)
  assert.equal(mailbox.size,0)
  // What the turn did is there for the user, and stays when the person joined in.
  let shown=''
  for(const end=Date.now()+5000;!shown.includes('"failed"')&&Date.now()<end;await delay(50)){
    tick()
    shown=JSON.stringify(await call('/spaces/lobby/process/'+attempt_id))
  }
  assert.ok(shown.includes('"completed"'))
  await invoke('turn.complete',{turnId,reason:'answer',answer:'ok'})
  await command('desktop.link',{platform,enabled:false,revision:1})
})

test('a request the platform stops asking is closed as answered there; other closings are not',async()=>{
  const requestId=randomUUID(),nativeId=randomUUID(),cwd=tmpdir()
  let tier:string|null='limited'
  const item:NativeApproval={clientRequestId:requestId,nativeId,itemId:randomUUID(),title:'edit',tool:'Edit',kind:'edit',locations:[{path:'example.txt'}],cwd}
  let pending=[item]
  const seen:Record<string,unknown>[]=[]
  const approvals=new SharedApprovals({nativeApprovals:()=>pending,async answerNative(){return 'answered' as const}},{
    nativeId,requestId,cwd,platform:'claude',attemptId:randomUUID(),messageId:randomUUID(),spaceId:'lobby',memberId:randomUUID(),
    bindingRev:1,policyRev:1,current:()=>tier,changed(){},accepted(){},notify:m=>seen.push(m),
  })
  approvals.sync()
  assert.equal(seen[0]?.platform,'claude')
  pending=[];approvals.sync()
  assert.deepEqual(seen[1],{type:'permission.closed',challenge:seen[0]!.challenge,elsewhere:true})
  pending=[{...item,itemId:randomUUID()}];approvals.sync()
  tier='trusted';approvals.sync()
  assert.equal(seen.at(-1)?.type,'permission.closed')
  assert.equal(seen.at(-1)?.elsewhere,undefined)
  approvals.close()
})

test('here: only a winning desktop approval persists, automatic use identifies that rule',async t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const allowed=new Allowed(db),cwd=tmpdir(),requestId=randomUUID(),nativeId=randomUUID()
  let item:NativeApproval={clientRequestId:requestId,nativeId,itemId:randomUUID(),title:'edit',tool:'Edit',kind:'edit',locations:[{path:randomUUID()}],cwd}
  let outcome:'stale'|'unknown'|'answered'='stale',challenge=''
  const receipts:string[]=[]
  const approvals=new SharedApprovals({nativeApprovals:()=>[item],answerNative:async()=>outcome},{
    nativeId,requestId,cwd,allowed,platform:'fake',attemptId:randomUUID(),messageId:randomUUID(),spaceId:'lobby',memberId:randomUUID(),
    bindingRev:1,policyRev:1,current:()=>'limited',changed(){},
    accepted:(_auto,_tier,_allow,_id,rule)=>receipts.push(String(rule)),
    notify:m=>{if(m.type==='permission.request'){assert.ok(m.can_allow_here);challenge=String(m.challenge)}},
  })
  for(const status of ['stale','unknown'] as const){
    outcome=status
    item={...item,itemId:randomUUID()}
    approvals.sync()
    await assert.rejects(approvals.answer(challenge,true,'here'),/not_active|outcome_unconfirmed/)
    assert.deepEqual(allowed.listAllowed().items,[])
  }
  outcome='answered'
  item={...item,itemId:randomUUID()}
  approvals.sync()
  await approvals.answer(challenge,true,'here')
  const id=allowed.listAllowed().items[0]!.allowed_id
  item={...item,itemId:randomUUID(),kind:'create',locations:[{path:randomUUID()}]}
  approvals.sync()
  await until(()=>receipts.length===2)
  assert.deepEqual(receipts,[id,id])
  assert.deepEqual(approvals.cards(),[])
  approvals.close()
})
