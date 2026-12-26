import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { ClaudeDesktopTransport } from './claude-desktop.mts'
import { DshDesktopTransport } from './dsh-desktop.mts'
import { apply } from '../dsh-plugins/pivoom-dsh-host/index.js'

async function until(check:()=>boolean) {
  const deadline=Date.now()+5000
  while(!check()){
    assert.ok(Date.now()<deadline,'fake desktop did not reach expected state')
    await delay(10)
  }
}
const input=()=>({nativeId:randomUUID(),clientRequestId:randomUUID(),text:'ping',
  memberOrigin:{attemptId:randomUUID(),memberId:randomUUID(),messageId:randomUUID(),spaceId:'lobby',bindingRev:1,policyRev:1}})

test('Claude notice follows the active request only and vanishes on cancel',async t=>{
  const root=mkdtempSync(join(tmpdir(),'fake-wait-'))
  const transport=new ClaudeDesktopTransport({dataDir:root,root,pollMs:10})
  const control=new AbortController()
  t.after(()=>{control.abort();rmSync(root,{recursive:true,force:true})})
  assert.equal(transport.canCreate,true)
  assert.equal(transport.canRename,false)
  transport.service({signal:control.signal,retain(){},report(){}})
  const data=input(),{clientRequestId,nativeId}=data
  const beat=(status:string)=>writeFileSync(join(root,'sessions',nativeId+'.json'),JSON.stringify({
    protocol:1,sessionId:nativeId,status,waitingFor:'permission prompt',busyWith:clientRequestId,updatedAt:new Date().toISOString()}))
  beat('idle')
  await until(()=>transport.availability())
  const result=transport.send(data)
  beat('waiting')
  assert.deepEqual(transport.nativeWait(clientRequestId),{clientRequestId,nativeId,kind:'approval'})
  beat('busy')
  assert.equal(transport.nativeWait(clientRequestId),null)
  beat('waiting')
  transport.cancel(clientRequestId)
  await result
  assert.equal(transport.nativeWait(clientRequestId),null)
})

test('DSH reports a resolved wait while the fake controller still has a running turn',async t=>{
  const root=mkdtempSync(join(tmpdir(),'fake-controller-'))
  const previous=process.env.DSH_HOME
  process.env.DSH_HOME=root
  const transport=new DshDesktopTransport({dataDir:root,dshHome:root})
  const control=new AbortController()
  const done=Promise.withResolvers<{reason:string}>()
  let dispose=()=>{},pending=true,prompts=0,continued=false,looks=0
  t.after(()=>{
    done.resolve({reason:'idle'});control.abort();dispose()
    if(previous===undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME=previous
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  apply({on(){},effect(setup:()=>()=>void){dispose=setup()},sessionController:{
    create(){assert.fail()},prompt(){prompts++},
    state:async()=>({cursor:0,pendingInput:pending?['question']:[]}),
    async wait(){
      if(pending)return {reason:'input-required',state:{pendingInput:['question']}}
      // A bounded wait that runs out while the work goes on is no end of the turn.
      if(looks++<2)return {reason:'timeout',state:{pendingInput:[]}}
      continued=true
      return done.promise
    },
  }})
  transport.service({signal:control.signal,retain(){},report(){}})
  await until(()=>transport.availability())
  const data=input(),{nativeId,clientRequestId}=data
  const sending=transport.send(data)
  await until(()=>!!transport.nativeWait(clientRequestId))
  assert.deepEqual(transport.nativeWait(clientRequestId),{nativeId,clientRequestId,kind:'question'})
  assert.equal(transport.nativeWait(randomUUID()),null)
  pending=false
  await until(()=>continued && !transport.nativeWait(clientRequestId))
  done.resolve({reason:'idle'})
  assert.equal((await sending).state,'replied')
  assert.equal(prompts,1)
})
