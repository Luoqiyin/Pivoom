#!/usr/bin/env node
// Opt-in live smoke checks. Never part of the default test suite.
// Prints counts/states only: no reply text, conversation title, account, token,
// native session id, or filesystem home. Use a disposable/test conversation.
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'

const args=process.argv.slice(2),kind=args.shift()
const opt=(name,fallback)=>{const i=args.indexOf('--'+name);return i<0?fallback:args[i+1]}
const flag=name=>args.includes('--'+name)
if(!['claude','dsh'].includes(kind)||flag('help')){
  console.log('usage: node tools/e2e/desktop-transports.mjs <claude|dsh> --root|--home DIR [--text TEXT --request-id ID] [--create TITLE] [--retry-same] [--allow] [--wait-ms N]')
  process.exit(kind==='--help'||flag('help')||!kind?0:2)
}
const data=mkdtempSync(join(tmpdir(),'pivoom-e2e-data-')),waitMs=Number(opt('wait-ms','90000'))
const sleep=ms=>new Promise(r=>setTimeout(r,ms))
let transport,stop=new AbortController(),lastNotice='',lastApproval=''
try{
  if(kind==='claude'){
    const root=opt('root');if(!root)throw Error('missing_root')
    const {ClaudeDesktopTransport}=await import('../../core/claude-desktop.mts')
    transport=new ClaudeDesktopTransport({dataDir:data,root})
  }else{
    const home=opt('home');if(!home)throw Error('missing_home')
    const {DshDesktopTransport}=await import('../../core/dsh-desktop.mts')
    transport=new DshDesktopTransport({dataDir:data,dshHome:home})
  }
  const outcomes=[];transport.service({signal:stop.signal,retain(){},report:o=>outcomes.push(o)})
  for(let i=0;i<200&&!transport.availability();i++)await sleep(100)
  console.log('connected',transport.availability(),'reported',outcomes[0]??'none','policy',transport.nativeApprovalPolicy)
  if(!transport.availability())throw Error('not_connected')
  let rows=await transport.inventory();console.log('listed_count',rows.length)
  let target=rows.find(row=>row.state==='idle')
  if(opt('create')){const made=await transport.create(opt('create'));target=made;console.log('created',Boolean(made.nativeId),made.state)}
  const text=opt('text'),requestId=opt('request-id')
  if(text&&requestId){
    if(!target)throw Error('no_test_session')
    const send=()=>transport.send({nativeId:target.nativeId,text,clientRequestId:requestId,memberOrigin:{attemptId:'e2e',messageId:'e2e',spaceId:'e2e',memberId:'e2e',bindingRev:1,policyRev:1}})
    const pending=send();let done=false
    pending.then(()=>{done=true},()=>{done=true})
    const deadline=Date.now()+waitMs
    while(!done&&Date.now()<deadline){
      const wait=transport.nativeWait?.(requestId),waitKind=wait?.kind??'none'
      if(waitKind!==lastNotice){console.log('readonly_wait',waitKind);lastNotice=waitKind}
      const approvals=transport.nativeApprovals?.(requestId)??[]
      const approvalKind=approvals.map(x=>x.kind+':'+x.tool).join(',')||'none'
      if(approvalKind!==lastApproval){console.log('actionable_approvals',approvals.length,approvalKind);lastApproval=approvalKind}
      if(flag('allow')&&approvals.length){console.log('answer_native',await transport.answerNative(requestId,approvals[0].itemId,true))}
      await sleep(150)
    }
    const result=done?await pending:{state:'client_timeout'}
    console.log('send_result',result.state,'reply_chars',typeof result.replyText==='string'?result.replyText.length:0)
    if(flag('retry-same')){
      const again=await Promise.race([send(),sleep(15000).then(()=>({state:'client_timeout'}))])
      console.log('retry_same_request',again.state,'reply_chars',typeof again.replyText==='string'?again.replyText.length:0)
    }
  }
  if(flag('allow')){
    stop.abort();await sleep(300)
    console.log('switch_off',!transport.availability())
  }
  stop.abort();await sleep(150)
  console.log('final_available',transport.availability())
}catch(error){console.log('e2e_failed',String(error?.code??error?.message??error).slice(0,80));process.exitCode=1}
finally{stop.abort();await sleep(100);try{rmSync(data,{recursive:true,force:true,maxRetries:2})}catch{}}
