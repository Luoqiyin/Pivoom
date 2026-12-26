#!/usr/bin/env node
// Opt-in live CLI checks. Not part of the default suite. Never prints reply
// text, prompt text, credentials, session ids or filesystem paths. Uses a new
// disposable working directory; --allow is required to approve isolated test
// permission requests, otherwise they are refused.
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args=process.argv.slice(2),kind=args.shift()
const opt=(name,fallback)=>{const i=args.indexOf('--'+name);return i<0?fallback:args[i+1]}
const flag=name=>args.includes('--'+name)
if(!['claude','dsh'].includes(kind)||flag('help')){
  console.log('usage: node tools/e2e/cli-flows.mjs <claude|dsh> --executable FILE [--cwd DIR] [--allow] [--timeout-ms N] [--dsh-home ISOLATED_HOME]')
  process.exit(kind==='--help'||flag('help')||!kind?0:2)
}
const allow=flag('allow'),timeoutMs=Number(opt('timeout-ms','180000')),cwd=opt('cwd')
const temporary=!cwd,work=cwd??mkdtempSync(join(tmpdir(),'pivoom-e2e-cli-'))
if(kind==='dsh'&&opt('dsh-home'))process.env.DSH_HOME=opt('dsh-home')
if(!Number.isFinite(timeoutMs)||timeoutMs<1000)throw Error('invalid_timeout')
const timer=promise=>new Promise((resolve,reject)=>{
  const t=setTimeout(()=>reject(Object.assign(Error('client_timeout'),{code:'client_timeout'})),timeoutMs)
  Promise.resolve(promise).then(value=>{clearTimeout(t);resolve(value)},error=>{clearTimeout(t);reject(error)})
})
const safeError=error=>String(error?.code??error?.errno??(/^[a-z][a-z0-9_]{1,40}$/i.test(String(error?.message??''))?error.message:error?.name??'error')).slice(0,50)
const flux=()=>({messageChars:0,toolUpdates:0,permissionAsks:0})
function launchFor(file){
  if(process.platform!=='win32'||!/\.(cmd|bat)$/i.test(file))return undefined
  // DSH's shipped launcher names its bundled node.exe and CLI entry directly.
  // Spawn those without a shell when possible: no cmd quoting or warnings.
  try{
    const text=readFileSync(file,'utf8')
    const match=text.match(/"([^"\r\n]*node(?:\.exe)?)"\s+"([^"\r\n]*bin\.js)"/i)
    if(match&&existsSync(match[1])&&existsSync(match[2]))return (_exe,params,options)=>spawn(match[1], [match[2],...params],options)
  }catch{}
  // Fallback for a different .cmd layout: fixed/operator-supplied arguments,
  // never conversation content.
  return (exe,params,options)=>spawn(exe,params,{...options,shell:true})
}
function permissionChoice(request){
  const rows=Array.isArray(request?.options)?request.options:[]
  const row=rows.find(x=>/allow|approve/i.test(String(x?.kind??'')))
    ??rows.find(x=>/allow|approve/i.test(String(x?.optionId??'')))
  return row?.optionId??(rows.length?null:'allow_once')
}
async function claude(exe){
  const {ClaudeClient,claudeQuota,findClaude}=await import('../../core/claude-cli.mts')
  const executable=exe??findClaude()
  if(!executable||!existsSync(executable))throw Object.assign(Error('executable_missing'),{code:'executable_missing'})
  const id=randomUUID(),metrics=[]
  async function client(resume){
    const state=flux()
    const rpc=new ClaudeClient({executable,cwd:work,domain:'cli',session_ref:id},{
      update:u=>{
        if(u?.sessionUpdate==='agent_message_chunk'&&typeof u.content?.text==='string')state.messageChars+=u.content.text.length
        if(u?.sessionUpdate==='tool_call')state.toolUpdates++
      },
      permission:request=>{
        state.permissionAsks++
        const choice=allow?permissionChoice(request):null
        console.log('permission_request',state.permissionAsks,'tool_kind',String(request?.toolCall?.kind??'other'),'answer',choice?'allow':'refuse')
        return choice
      },
    })
    await timer(rpc.load())
    const phases=[]
    for(const [phase,text] of resume
      ? [['resume','请只回复“CLI_RESUME_OK”，不要调用任何工具。']]
      : [['new',`请实际调用 Write 文件写入工具，在 ${join(work,'claude-cli-e2e.txt')} 创建文件，内容只写 CLI_E2E_OK，然后只回复“已写”。不要调用其他工具。`]]){
      const before={...state}
      const result=await timer(rpc.prompt(text))
      phases.push({phase,stopReason:String(result?.stopReason??'unknown'),messageChars:state.messageChars-before.messageChars,
        toolUpdates:state.toolUpdates-before.toolUpdates,permissionAsks:state.permissionAsks-before.permissionAsks})
    }
    await rpc.close();metrics.push(...phases)
  }
  try{
    await client(false)
    await client(true)
    console.log('claude_session_phases',JSON.stringify(metrics))
    console.log('claude_quota_reported',claudeQuota.at>0?claudeQuota.windows.length:0,
      JSON.stringify(claudeQuota.at>0?claudeQuota.windows.map(w=>({key:w.key,used_percent:w.used_percent,reset_reported:Boolean(w.resets_at)})):[]))
  }finally{if(temporary)rmSync(work,{recursive:true,force:true})}
}
async function dsh(exe){
  const {DshAcpClient}=await import('../../core/dsh-cli.mts')
  const {findDshLauncher}=await import('../../core/dsh-desktop.mts')
  const executable=exe??findDshLauncher()
  if(!executable||!existsSync(executable))throw Object.assign(Error('executable_missing'),{code:'executable_missing'})
  const launch=launchFor(executable),metrics=[]
  function make(ref){
    const state=flux()
    const callbacks={
      update:u=>{
        if(u?.sessionUpdate==='agent_message_chunk'&&typeof u.content?.text==='string')state.messageChars+=u.content.text.length
        if(u?.sessionUpdate==='tool_call'||u?.sessionUpdate==='tool_call_update')state.toolUpdates++
      },
      permission:request=>{
        state.permissionAsks++
        const choice=allow?permissionChoice(request):null
        console.log('permission_request',state.permissionAsks,'answer',choice?'allow':'refuse')
        return choice
      },
    }
    const config={executable,cwd:work,domain:'cli',session_ref:ref}
    return {rpc:new DshAcpClient(config,callbacks,launch),state}
  }
  try{
    const created=make('creating');let id
    try{
      await timer(created.rpc.initialize())
      console.log('dsh_acp_initialized',true)
      const result=await timer(created.rpc.request('session/new',{cwd:work,mcpServers:[]}))
      if(!result||typeof result.sessionId!=='string'||!result.sessionId)throw Object.assign(Error('create_failed'),{code:'create_failed'})
      id=result.sessionId;created.rpc.config.session_ref=id;console.log('dsh_session_created',true)
      const before={...created.state}
      const first=await timer(created.rpc.prompt(`请实际使用文件写入工具，在 ${join(work,'dsh-cli-e2e.txt')} 创建文件，内容只写 DSH_E2E_OK，然后只回复“已写”。不要调用其他工具。`))
      metrics.push({phase:'new',stopReason:String(first?.stopReason??'unknown'),messageChars:created.state.messageChars-before.messageChars,
        toolUpdates:created.state.toolUpdates-before.toolUpdates,permissionAsks:created.state.permissionAsks-before.permissionAsks})
    }finally{await created.rpc.close()}
    const resumed=make(id)
    try{
      await timer(resumed.rpc.load())
      const before={...resumed.state}
      const second=await timer(resumed.rpc.prompt('请只回复“DSH_RESUME_OK”，不要调用任何工具。'))
      metrics.push({phase:'resume',stopReason:String(second?.stopReason??'unknown'),messageChars:resumed.state.messageChars-before.messageChars,
        toolUpdates:resumed.state.toolUpdates-before.toolUpdates,permissionAsks:resumed.state.permissionAsks-before.permissionAsks})
    }finally{await resumed.rpc.close()}
    console.log('dsh_cli_session_phases',JSON.stringify(metrics))
  }finally{if(temporary)rmSync(work,{recursive:true,force:true})}
}
try{
  if(kind==='claude')await claude(opt('executable'))
  else await dsh(opt('executable'))
}catch(error){console.log('e2e_failed',safeError(error));process.exitCode=1}
