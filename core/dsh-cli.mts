import { LocalRpc, isObject } from './local-rpc.mts'
import type { Callbacks, Fields, Frame, Image, Launch, RpcConfig } from './local-rpc.mts'
import { spawn } from 'node:child_process'
import { dshCommand } from './dsh-launcher.mts'
import { registerCli } from './platform-registry.mts'
import type { CliContext, CliProvider, CliRow } from './platform-registry.mts'
import { acpModelOptions, dshModel } from './model-service.mts'
import { acpTotalTokens } from './acp.mts'
import { unpacked } from './claude-bridge-install.mts'
import { writeKind } from './claude-cli.mts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { NativePermissions, Tier } from '../shared/core.mts'
import { fileURLToPath } from 'node:url'

/**
 * DSH's shipped automation profile (`dsh --profile acp`).
 *
 * Unlike Antigravity's ACP endpoint this profile deliberately has no
 * `session/load` and no title or mode presentation. It resumes persisted,
 * inactive sessions with `session/resume`; `session/prompt` owns the turn and
 * permission requests are ordinary ACP requests back to this client.
 */
// By default DSH writes inside its working folder without asking, and each session keeps the choice it was made with.
// Our plugin, given to this start only, holds every session here to one: read-only and asking, so the request reaches
// the core and the member's tier decides, or for the full tier no sandbox, as with Codex. It says what is in force.
const permission=unpacked(join(dirname(fileURLToPath(import.meta.url)),'..','dsh-plugins','permission.yml'))
// The providers a person adds in DSH's own settings are kept in its desktop profile, which the automation profile never
// reads. Those entries, and only those, are handed to this start as another patch, so both offer the same models. It
// is written next to DSH's own settings: keys stay in DSH's credential store, named there but not contained here.
const entry=/^- id: *['"]?([\w.-]+)/
const dshHome=()=>process.env.DSH_HOME??join(homedir(),'.dsh')
function desktopEntries(home:string):string[] {
  try { return readFileSync(join(home,'profiles','desktop','cordis.patch.yml'),'utf8').replaceAll('\r\n','\n').split(/^(?=- )/m) } catch { return [] }
}
export function dshModelsPatch(home=dshHome()):string|null {
  const own=desktopEntries(home).filter(part=>entry.test(part)&&/^  name: *['"]?@deepseek-ai\/dsh-llm-/m.test(part))
  if(!own.length) return null
  const file=join(home,'pivoom','cli-models.yml')
  try { mkdirSync(dirname(file),{recursive:true}); writeFileSync(file,own.join(''),{mode:0o600}); return file } catch { return null }
}
// The automation profile starts on a model of its own and settles from that one, before any session is opened, whether it
// takes images at all. So it is told the member's model, or the one the person made the default in DSH.
// What the profile starts on when told nothing. A session still on it was never given a model by anyone.
const unasked=JSON.stringify(['deepseek-official','deepseek-v4-flash'])
export type DshModel={provider:string,model:string,effort:string|null}
export function dshDefaultModel(home=dshHome()):DshModel|null {
  const part=desktopEntries(home).find(part=>/^- id: *['"]?agent-default-model['"]? *$/m.test(part))
  const field=(name:string)=>part?.match(new RegExp(`^    ${name}: *(['"]?)([^'"\\n#]+?)\\1 *$`,'m'))?.[2]??null
  const provider=field('provider'), model=field('model')
  return provider&&model?{provider,model,effort:field('reasoningEffort')}:null
}
export function dshStartPatch({provider,model}:DshModel,home=dshHome()):string|null {
  const text=`- id: acp\n  config:\n    provider: ${JSON.stringify(provider)}\n    model: ${JSON.stringify(model)}\n`
  const file=join(home,'pivoom',`cli-start-${createHash('sha256').update(text).digest('hex').slice(0,12)}.yml`)
  try { mkdirSync(dirname(file),{recursive:true}); writeFileSync(file,text,{mode:0o600}); return file } catch { return null }
}
type Sandbox='read-only'|'danger-full-access'
const sandboxOf=(tier?:Tier|null):Sandbox=>tier==='full'?'danger-full-access':'read-only'

type Call={name:string,input:Record<string,unknown>}
const isText=(value:unknown):value is string=>typeof value==='string'&&!!value
/** DSH's request names only the call. What it would do was said in the notice before it; without that it stays unknown. */
export function dshToolCall(toolCallId:unknown,call:Call|undefined,cwd:string){
  if(!call) return {toolCallId}
  const {name,input}=call
  const files=(kind:string,paths:string[])=>({toolCallId,kind,title:name,locations:paths.map(path=>({path:resolve(cwd,path)}))})
  if(name==='write'&&isText(input.file_path)) return files(writeKind(resolve(cwd,input.file_path)),[input.file_path])
  if(name==='edit'&&isText(input.file_path)) return files('edit',[input.file_path])
  if(name==='apply_patch'&&isText(input.input)) {
    const steps=[...input.input.matchAll(/^\*\*\* (Add File|Update File|Delete File|Move to): (.+?)\r?$/gm)]
    const has=(what:string)=>steps.some(step=>step[1]===what)
    if(steps.length) return files(has('Delete File')?'delete':has('Move to')?'move':has('Update File')?'edit':'create',steps.map(step=>step[2]!))
  }
  if((name==='pwsh'||name==='bash')&&isText(input.command)) return {toolCallId,kind:'execute',title:input.command,command:input.command,locations:[]}
  return {toolCallId,kind:'other',title:name,locations:[]}
}
// A launcher that cannot be read is started as it is and fails there, which is reported like any other failed start.
type Own={model:DshModel|null}
const start=(sandbox:Sandbox,launch:Launch=spawn,choice?:Callbacks['modelChoice'],own:Own={model:null}):Launch=>(file,args,options)=>{
  const mode={PIVOOM_DSH_SANDBOX:sandbox}
  const command=dshCommand(file)
  const models=command?dshModelsPatch(command.env.DSH_HOME):null
  own.model=command?dshDefaultModel(command.env.DSH_HOME):null
  const chosen=choice?.()
  const first=chosen?.model?(chosen.provider?{provider:chosen.provider,model:chosen.model,effort:null}:null):own.model
  const begin=command&&first?dshStartPatch(first,command.env.DSH_HOME):null
  const patches=[models,begin].flatMap(file=>file?['--patch',file]:[])
  return command?launch(command.file,[...command.args,...args,...patches],{...options,env:{...process.env,...command.env,...mode}}):launch(file,args,{...options,env:{...process.env,...mode}})
}

export class DshAcpClient extends LocalRpc {
  // DSH answers for the model it was started on.
  readonly imageSupportSource='model'
  imageSupport:boolean|null=null
  configOptions: unknown[] = []
  nativePermissions: NativePermissions | null = null
  #inForce = Promise.withResolvers<void>()
  #appliedChoice = ''
  #own:Own
  #calls = new Map<string,Call>()
  constructor(config:RpcConfig, callbacks:Callbacks, launch?:Launch) {
    const own:Own={model:null}
    super({...config,domain:'cli'},callbacks,['--profile','acp','--patch',permission],start(sandboxOf(callbacks.tier),launch,callbacks.modelChoice,own))
    this.#own=own
    this.#inForce.promise.catch(()=>{})
  }

  // One process may write to a DSH session at a time, and it keeps that right for as long as it runs. A member's session
  // can serve several places, each with a process of its own, so an idle one lets go and the next opens it again.
  readonly releaseWriterWhenIdle = true
  readonly writerActive = false
  protected override rpcError(method:string,error:Fields):Error {
    const details=isObject(error.data)?error.data.details:null
    if(method==='session/resume'&&details===`session "${this.config.session_ref}" is already owned by an active write handle`) return Error('thread_writer_busy')
    return super.rpcError(method,error)
  }

  onLost() { this.#inForce.reject(Error('transport_lost')) }

  receive({id,method,params}:Frame) {
    if(method==='pivoom/permission'){
      const {sandbox,approval}=params
      if(approval!=='ask'||(sandbox!=='read-only'&&sandbox!=='danger-full-access')) return
      this.nativePermissions={status:'mismatch',applied_tier:null,sandbox,network_access:null,approval_policy:'on-request',approvals_reviewer:'user'}
      this.#inForce.resolve()
      return
    }
    if(method==='session/update'&&params.sessionId===this.config.session_ref){
      if(isObject(params.update)) {
        if(params.update.sessionUpdate==='config_option_update') this.captureOptions(params.update.configOptions)
        const u=params.update
        if(u.sessionUpdate==='tool_call'&&isText(u.toolCallId)&&isText(u.title)) this.#calls.set(u.toolCallId,{name:u.title,input:isObject(u.rawInput)?u.rawInput:{}})
        if(u.sessionUpdate==='tool_call_update'&&isText(u.toolCallId)&&u.status!=='in_progress') this.#calls.delete(u.toolCallId)
        this.callbacks.update?.(params.update)
      }
      return
    }
    if(method==='session/request_permission'&&id!=null){
      const task=params.sessionId===this.config.session_ref?this.callbacks.permission?.({...params,toolCall:this.#describe(params.toolCall)}):null
      Promise.resolve(task).catch(()=>null).then(optionId=>{
        if(this.dead) return
        this.send({id,result:optionId?{outcome:{outcome:'selected',optionId}}:{outcome:{outcome:'cancelled'}}})
      })
      return
    }
    if(id!=null) this.send({id,error:{code:-32601,message:'Unsupported method'}})
  }

  #describe(toolCall:unknown) {
    const id=isObject(toolCall)?toolCall.toolCallId:null
    return dshToolCall(id,isText(id)?this.#calls.get(id):undefined,this.config.cwd)
  }

  async initialize() {
    const result=await this.request('initialize',{
      protocolVersion:1,clientCapabilities:{},clientInfo:{name:'Pivoom',version:'1'},
    })
    if(!isObject(result)||result.protocolVersion!==1||!isObject(result.agentCapabilities)) throw Error('unsupported_acp')
    const resume=result.agentCapabilities.sessionCapabilities
    if(!isObject(resume)||!isObject(resume.resume)) throw Error('dsh_resume_unsupported')
    const prompt=result.agentCapabilities.promptCapabilities
    this.imageSupport=isObject(prompt)&&typeof prompt.image==='boolean'?prompt.image:null
    return result
  }

  captureOptions(options:unknown) {
    if(!Array.isArray(options)) return
    this.configOptions=options
    this.callbacks.modelOptions?.(options)
    const parsed=acpModelOptions(options)
    if(parsed.current) this.callbacks.modelObserved?.({...dshModel(parsed.current),effort:parsed.effort})
  }

  async applyChoice() {
    const c=this.callbacks.modelChoice?.()??null
    if(!c?.model&&!c?.effort&&this.#own.model) return this.#applyOwn(this.#own.model)
    const wanted=c?.model||c?.effort?`${c?.provider??''}\0${c?.model??''}\0${c?.effort??''}`:''
    if(wanted===this.#appliedChoice) return
    if(!wanted) throw Error('model_reset_requires_new_session')
    try {
      const own=c?.model?acpModelOptions(this.configOptions).models.map(m=>String(m.value)).find(value=>{ const m=dshModel(value); return m.model===c.model&&(!c.provider||!m.provider||m.provider===c.provider) })??c.model:null
      if(own) { const changed:any = await this.request('session/set_config_option',{sessionId:this.config.session_ref,configId:'model',value:own}); this.captureOptions(changed?.configOptions) }
      if(c?.effort) { const changed:any = await this.request('session/set_config_option',{sessionId:this.config.session_ref,configId:'reasoning_effort',value:c.effort}); this.captureOptions(changed?.configOptions) }
      this.#appliedChoice=wanted
    } catch { this.callbacks.modelRejected?.(); throw Error('model_apply_failed') }
  }

  // With nothing chosen here, a session nobody gave a model follows the person's default in DSH. One with a model of its
  // own keeps it, and so does one whose default cannot be had.
  async #applyOwn({provider,model,effort}:DshModel) {
    const wanted=`${provider}\0${model}\0${effort??''}`
    if(wanted===this.#appliedChoice) return
    const set=async(configId:string,value:string)=>{ const changed:any=await this.request('session/set_config_option',{sessionId:this.config.session_ref,configId,value}); this.captureOptions(changed?.configOptions) }
    try {
      const options=acpModelOptions(this.configOptions)
      const value=options.models.map(m=>String(m.value)).find(value=>{ const m=dshModel(value); return m.model===model&&m.provider===provider })
      if(!value) return
      if(options.current!==value&&options.current!==unasked) { this.#appliedChoice=wanted; return }
      if(options.current!==value) await set('model',value)
      if(effort&&acpModelOptions(this.configOptions).effort!==effort) await set('reasoning_effort',effort)
      this.#appliedChoice=wanted
    } catch {}
  }

  async load(tier:Tier='limited') {
    await this.initialize()
    // Nothing is opened before DSH has said which permission it runs with; without our plugin it never does.
    const late=setTimeout(()=>this.#inForce.reject(Error('native_permission_mismatch')),10_000)
    try { await this.#inForce.promise } finally { clearTimeout(late) }
    const native=this.nativePermissions
    if(!native||!('sandbox' in native)||native.sandbox!==sandboxOf(tier)) throw Error('native_permission_mismatch')
    this.nativePermissions={...native,status:'verified',applied_tier:tier}
    const result=await this.request('session/resume',{
      sessionId:this.config.session_ref,cwd:this.config.cwd,mcpServers:[],
    })
    if(!isObject(result)) throw Error('dsh_resume_failed')
    this.captureOptions(result.configOptions)
    return result
  }

  prompt(text:string,_attempt?:string,images:Image[]=[]) {
    if(images.length&&!this.imageSupport) throw Error('image_unsupported')
    const prompt=[{type:'text',text},...images.map(({mimeType,data})=>({type:'image',mimeType,data}))]
    return this.applyChoice().then(()=>this.request('session/prompt',{sessionId:this.config.session_ref,prompt})).then(result=>{
      if(!isObject(result)||typeof result.stopReason!=='string') return {}
      const total=acpTotalTokens(result.usage)
      const raw:Record<string,unknown>=result
      if(total!==null) return {...raw,usage:{...(isObject(raw.usage)?raw.usage:{}),totalTokens:total}}
      return raw
    })
  }

  cancel() {
    this.send({method:'session/cancel',params:{sessionId:this.config.session_ref}})
  }
}

const noCallbacks:Callbacks={update:()=>{}}
type Context=CliContext & {launch?:Launch}
const config=(ctx:Context):RpcConfig=>({executable:ctx.executable,cwd:ctx.cwd,domain:'cli',session_ref:String((ctx as any).session_ref??'')})
const client=(ctx:Context,callbacks:Callbacks=noCallbacks)=>new DshAcpClient(config(ctx),callbacks,ctx.launch)

async function withClient<T>(ctx:Context,work:(rpc:DshAcpClient)=>Promise<T>):Promise<T>{
  const rpc=client(ctx)
  const close=()=>void rpc.close()
  ctx.signal.addEventListener('abort',close,{once:true})
  try {
    await rpc.initialize()
    return await work(rpc)
  } finally {
    ctx.signal.removeEventListener('abort',close)
    await rpc.close()
  }
}

export const dshCliProvider:CliProvider={
  verifyTier:true,exclusiveWriter:true,
  // The shell says where DSH's own launcher is: it is a script, so looking for a program by name never finds it.
  executable:(_root,configured)=>configured&&dshCommand(configured)?configured:undefined,
  async list(ctx:CliContext):Promise<CliRow[]>{
    return withClient(ctx as Context,async rpc=>{
      const sessions:CliRow[]=[]
      const seen=new Set<string>()
      let cursor:string|undefined
      do {
        const page:any=await rpc.request('session/list',cursor?{cursor}:{})
        if(!isObject(page)||!Array.isArray(page.sessions)) throw Error('dsh_list_failed')
        for(const row of page.sessions){
          // The official automation list intentionally carries no title or
          // activity timestamps. Do not invent them from transcript content.
          if(isObject(row)&&typeof row.sessionId==='string'&&typeof row.cwd==='string')
            sessions.push({session_ref:row.sessionId,cwd:row.cwd})
        }
        cursor=typeof page.nextCursor==='string'&&!seen.has(page.nextCursor)?page.nextCursor:undefined
        if(cursor) seen.add(cursor)
      } while(cursor&&!ctx.signal.aborted)
      return sessions
    })
  },
  async create(ctx:CliContext){
    return withClient(ctx as Context,async rpc=>{
      const result:any=await rpc.request('session/new',{cwd:ctx.cwd,mcpServers:[]})
      if(!isObject(result)||typeof result.sessionId!=='string'||!result.sessionId) throw Error('dsh_create_failed')
      return {session_ref:result.sessionId,cwd:ctx.cwd}
    })
  },
  adapter(binding:any,callbacks:any){ return client(binding as Context,callbacks) },
}

// Importing this provider module is the trusted startup registration step.
registerCli('dsh',dshCliProvider)
