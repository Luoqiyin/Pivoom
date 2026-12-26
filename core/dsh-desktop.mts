import { connect, type Socket } from 'node:net'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { shownWork } from './process-feed.mts'
import { registerDesktop } from './platform-registry.mts'
import { CoreError } from './storage.mts'
import type { DesktopResult, DesktopRow, DesktopTransport } from './platform-registry.mts'
import { oneAtATime, type PluginOutcome } from './desktop-plugins.mts'
import { bundledDshHostVersion, dshHostInstalled, dshHostInstalledVersion, installDshHost, uninstallDshHost } from './dsh-host-install.mts'
import type { DshHostOptions } from './dsh-host-install.mts'

const PROTOCOL = 'pivoom-dsh-host'
const VERSION = 1
// Plugins a running DSH may still have in memory that do all this app needs, only less. The newer one is put in place
// quietly and is there at DSH's next start.
const STILL_GOOD = new Set(['0.2.3','0.2.4'])
type Wait = {turnRef:string|null,nativeId:string,clientRequestId:string,resolve:(result:DesktopResult)=>void}
type NativeWait = {turnRef:string,nativeId:string,clientRequestId:string,kind:string,hint:string}
export type DshNativeApproval = {nativeId:string,clientRequestId:string,itemId:string,tool:string,kind:string,title:string,locations?:{path:string}[],cwd?:string}

/** Non-secret coordination files. No token or key is ever written here. */
export function dshDesktopPaths(home=process.env.DSH_HOME||join(homedir(),'.dsh')){
  const dir=join(home,'pivoom','dsh-host')
  return {dir,enabled:join(dir,'enabled.json'),discovery:join(dir,'discovery.json')}
}

/**
 * Client for our in-process DSH plugin. The plugin opens its current-user IPC
 * channel only while the non-secret enabled marker exists and closes existing
 * connections when it disappears. This transport never answers platform
 * approvals, never retries a send after an unknown outcome, and keeps no
 * native session identifier outside core memory/its returned rows.
 */
export class DshDesktopTransport implements DesktopTransport {
  // Shared only after the official host confirms it can withdraw the native
  // prompt too; older hosts stay on the read-only policy.
  #images=false
  #shared=false
  get nativeApprovalPolicy(){return (this.#shared?'shared':'notify_only') as unknown as DesktopTransport['nativeApprovalPolicy']}
  #paths:ReturnType<typeof dshDesktopPaths>
  #enabled=false
  #connected=false
  #socket:Socket|null=null
  #buffer=''
  #next=0
  #pending=new Map<number,{resolve:(value:any)=>void,reject:(error:any)=>void,timer:ReturnType<typeof setTimeout>}>()
  #watchers=new Set<(connected:boolean)=>void>()
  #nativeWaiters=new Set<(wait:NativeWait)=>void>()
  #notices=new Map<string,NativeWait>()
  #approvals=new Map<string,DshNativeApproval>()
  #handledApprovals=new Set<string>()
  nativeApprovals(clientRequestId:string):DshNativeApproval[]{
    return [...this.#approvals.values()].filter(item=>item.clientRequestId===clientRequestId).map(item=>({...item,...(item.locations?{locations:item.locations.map(x=>({...x}))}:{})}))
  }
  async answerNative(clientRequestId:string,itemId:string,allow:boolean):Promise<'answered'|'stale'|'unknown'>{
    if(!this.availability()) return 'unknown'
    const item=this.#approvals.get(itemId)
    if(!item||item.clientRequestId!==clientRequestId||this.#handledApprovals.has(itemId)) return 'stale'
    let response:any
    try{response=await this.#rpc('answerNativeApproval',{clientRequestId,itemId,allow})}
    catch{return 'unknown'}
    if(response?.result==='answered'||response?.result==='stale'){
      this.#approvals.delete(itemId);this.#handledApprovals.add(itemId)
      return response.result
    }
    return 'unknown'
  }
  #clearApprovals(clientRequestId?:string){
    for(const [id,item] of [...this.#approvals])if(clientRequestId===undefined||item.clientRequestId===clientRequestId){
      this.#approvals.delete(id);this.#handledApprovals.add(id)
    }
  }
  nativeWait(clientRequestId:string) {
    const ref=this.#turnRefs.get(clientRequestId)
    const wait=ref && this.#waiting.has(ref) && this.#notices.get(ref)
    if(!wait || wait.clientRequestId!==clientRequestId || (wait.kind!=='approval' && wait.kind!=='question')) return null
    return {nativeId:wait.nativeId,clientRequestId,kind:wait.kind as 'approval'|'question'}
  }
  #waiting=new Map<string,Wait>()
  #work=new Map<string,ReturnType<typeof shownWork>>()
  #terminal=new Map<string,DesktopResult>()
  #turnRefs=new Map<string,string>()
  #loop:ReturnType<typeof setTimeout>|null=null
  #closed:AbortController|null=null
  #reported=false
  #ensurePlugin:(()=>Promise<boolean>)|null
  readonly installPlugin?:()=>Promise<PluginOutcome>
  #connectGraceMs:number
  #installTimer:ReturnType<typeof setTimeout>|null=null
  #ensureStarted=false
  #open:(channel:string)=>Socket
  #refused=false
  #steers=false
  #steersImages=false
  #expectedVersion:string|null

  constructor(_options:{dataDir:string,dshHome?:string,ensurePlugin?:()=>Promise<boolean>,connectGraceMs?:number,launcher?:string,expectedPluginVersion?:string|null,run?:DshHostOptions['run'],connect?:(channel:string)=>Socket}){
    this.#open=_options.connect??connect
    this.#paths=dshDesktopPaths(_options.dshHome)
    this.#connectGraceMs=_options.connectGraceMs??1000
    this.#expectedVersion=_options.expectedPluginVersion===undefined?bundledDshHostVersion():_options.expectedPluginVersion
    // Only the real host home installs into the person's DSH. Explicit test
    // homes never touch the host; tests may inject ensurePlugin themselves.
    const place=oneAtATime(async()=>{
      const home=process.env.DSH_HOME??join(homedir(),'.dsh')
      const want=this.#expectedVersion
      if(!want)return 'failed'
      if(dshHostInstalled(home)&&dshHostInstalledVersion(home)===want)return 'ready'
      const launcher=_options.launcher??findDshLauncher()
      if(!launcher)return 'absent'
      // An installed copy of another version is removed through DSH's own
      // plugin command first. A running DSH keeps its old code in memory; it
      // is never restarted or signalled here.
      if(dshHostInstalled(home)&&!(await uninstallDshHost({home,launcher,run:_options.run})).ok)return 'failed'
      const placed=await installDshHost({home,launcher,run:_options.run})
      // Without a desktop profile only DSH's command line is in use here.
      return placed.ok?'installed':placed.reason==='profile_missing'?'absent':'failed'
    })
    if(!_options.dshHome&&!_options.ensurePlugin)this.installPlugin=place
    this.#ensurePlugin=_options.ensurePlugin??(_options.dshHome?null:async()=>['ready','installed'].includes(await place()))
  }

  availability(){ return this.#enabled&&this.#connected }
  watch(listener:(connected:boolean)=>void){ this.#watchers.add(listener); return ()=>{this.#watchers.delete(listener)} }
  /** Optional read-only notifications for the public shell; there is no answer method. */
  onNativeWait(listener:(wait:NativeWait)=>void){ this.#nativeWaiters.add(listener); return ()=>{this.#nativeWaiters.delete(listener)} }
  #notify(connected:boolean){
    if(this.#connected===connected&&!connected) return
    this.#connected=connected
    for(const listener of [...this.#watchers]) { try{listener(connected)}catch{} }
  }

  service:DesktopTransport['service']=(scope)=>{
    this.#shutdown()
    const active=new AbortController()
    this.#closed=active; this.#refused=false
    scope.signal.addEventListener('abort',()=>this.#shutdown(),{once:true})
    try{
      mkdirSync(this.#paths.dir,{recursive:true})
      writeFileSync(this.#paths.enabled,JSON.stringify({protocol:PROTOCOL,version:VERSION,enabled:true,startedAt:new Date().toISOString()}))
      this.#enabled=true
      const tick=()=>{
        if(active.signal.aborted||!this.#enabled) return
        if(!this.#socket) void this.#tryConnect(active.signal,scope)
        this.#loop=setTimeout(tick,60); this.#loop.unref?.()
      }
      tick()
      if(this.#ensurePlugin){
        this.#installTimer=setTimeout(()=>this.#startEnsure(scope),this.#connectGraceMs)
        this.#installTimer.unref?.()
      }
    }catch{ try{scope.report('unreachable')}catch{}; this.#shutdown() }
  }

  #startEnsure(scope:Parameters<DesktopTransport['service']>[0]){
    if(this.#ensureStarted||!this.#ensurePlugin||this.#refused)return
    this.#ensureStarted=true
    if(this.#installTimer){clearTimeout(this.#installTimer);this.#installTimer=null}
    const ensure=this.#ensurePlugin
    void(async()=>{
      const ok=await ensure().catch(()=>false)
      if(this.#closed?.signal.aborted||!this.#enabled||this.#socket||this.#refused)return
      scope.report(ok?'needs_restart':'plugin_missing')
    })()
  }

  #tryConnect(signal:AbortSignal,scope:Parameters<DesktopTransport['service']>[0]){
    let info:any
    try{ info=JSON.parse(readFileSync(this.#paths.discovery,'utf8')) }catch{ return }
    if(!info||info.protocol!==PROTOCOL||info.version!==VERSION||typeof info.channel!=='string'||!info.channel) return
    const socket=this.#open(info.channel); this.#socket=socket; this.#buffer=''
    const failed=()=>{
      if(this.#socket===socket){ this.#socket=null; this.#notify(false); this.#lostWaiters() }
    }
    socket.once('error',(error:NodeJS.ErrnoException)=>{
      // The plugin is there and listening, and Windows says no: that program runs with rights this one does not have.
      if((error?.code==='EPERM'||error?.code==='EACCES')&&this.#socket===socket&&!this.#refused){ this.#refused=true; scope.report('runs_as_admin') }
      failed()
    }); socket.once('close',failed)
    socket.on('connect',()=>{
      if(signal.aborted||this.#socket!==socket){socket.destroy();return}
      void this.#rpcRaw('hello',{protocol:VERSION,clientVersion:'0.1'}).then((hello:any)=>{
        if(this.#socket!==socket) return
        if(!hello||hello.protocol!==VERSION||!['shared','notify_only'].includes(hello.nativeApprovalPolicy)){socket.destroy();return}
        const older=this.#expectedVersion!==null&&hello.pluginVersion!==this.#expectedVersion
        if(older&&!STILL_GOOD.has(hello.pluginVersion)){
          // The live process is an older/newer plugin than this app ships.
          // Withdraw its socket, upgrade the files through the installer and
          // require a restart. Never pretend this old in-memory copy is ready.
          this.#socket=null;this.#shared=false;socket.removeAllListeners();socket.destroy()
          this.#startEnsure(scope)
          return
        }
        this.#images=Array.isArray(hello.capabilities)&&hello.capabilities.includes('session_images')
        this.#steers=Array.isArray(hello.capabilities)&&hello.capabilities.includes('steer')
        this.#steersImages=this.#steers&&hello.capabilities.includes('steer_images')
        this.#shared=hello.nativeApprovalPolicy==='shared'
        this.#notify(true)
        if(!this.#reported){this.#reported=true;scope.report('connected')}
        if(older)this.#startEnsure(scope)
      }).catch(()=>socket.destroy())
    })
    socket.setEncoding('utf8')
    socket.on('data',(chunk:string)=>this.#receive(socket,chunk))
  }

  #receive(socket:Socket,chunk:string){
    if(this.#socket!==socket) return
    this.#buffer+=chunk; const lines=this.#buffer.split('\n'); this.#buffer=lines.pop()??''
    for(const line of lines){
      if(!line) continue
      let frame:any; try{frame=JSON.parse(line)}catch{continue}
      if(typeof frame.id==='number'&&this.#pending.has(frame.id)){
        const p=this.#pending.get(frame.id)!; this.#pending.delete(frame.id); clearTimeout(p.timer)
        if(frame.ok===true) p.resolve(frame.result)
        else p.reject(Object.assign(new Error(typeof frame.error?.code==='string'?frame.error.code:'control_failed'),{code:frame.error?.code}))
      } else if(typeof frame.event==='string') this.#event(frame)
    }
  }

  #event(frame:any){
    if(frame.event==='native.approval.updated'){
      const a=frame.approval
      if(!a||typeof a.itemId!=='string'||typeof a.clientRequestId!=='string'||typeof a.nativeId!=='string'||typeof a.tool!=='string'||typeof a.kind!=='string'||typeof a.title!=='string')return
      if(this.#handledApprovals.has(a.itemId))return
      this.#approvals.set(a.itemId,{nativeId:a.nativeId,clientRequestId:a.clientRequestId,itemId:a.itemId,tool:a.tool,kind:a.kind,title:a.title,
        ...(typeof a.cwd==='string'?{cwd:a.cwd}:{}),
        ...(Array.isArray(a.locations)&&a.locations.every((x:unknown)=>x&&typeof x==='object'&&'path' in x&&typeof x.path==='string')
          ?{locations:a.locations.map((x:{path:string})=>({path:x.path}))}:{})})
      return
    }
    if(frame.event==='native.approval.removed'){
      if(typeof frame.itemId==='string'){this.#approvals.delete(frame.itemId);this.#handledApprovals.add(frame.itemId)}
      return
    }
    if(frame.event==='turn.step'){
      const work=typeof frame.clientRequestId==='string'&&this.#work.get(frame.clientRequestId)
      if(work&&frame.update&&typeof frame.update==='object')work.feed.update(frame.update)
      return
    }
    if(frame.event==='turn.waiting_native'){
      if(typeof frame.turnRef!=='string'||typeof frame.nativeId!=='string'||typeof frame.kind!=='string') return
      const wait:NativeWait={turnRef:frame.turnRef,nativeId:frame.nativeId,clientRequestId:String(frame.clientRequestId??''),kind:frame.kind,hint:'approval.wait_dsh'}
      this.#notices.set(wait.turnRef,wait)
      for(const listener of [...this.#nativeWaiters]){try{listener(wait)}catch{}}
      return
    }
    if(frame.event!=='turn.updated'||typeof frame.turnRef!=='string') return
    const state=frame.state
    if(!['accepted','running','replied','failed','withheld','unknown'].includes(state)) return
    this.#notices.delete(frame.turnRef)
    if(typeof frame.clientRequestId==='string')this.#clearApprovals(frame.clientRequestId)
    const result:DesktopResult=state==='replied'?{state:'replied',replyText:typeof frame.replyText==='string'?frame.replyText:''}:
      state==='failed'?{state:'failed'}:state==='withheld'?{state:'withheld'}:state==='unknown'?{state:'unknown'}:null as never
    const waiting=this.#waiting.get(frame.turnRef)
    if(result){
      this.#terminal.set(frame.turnRef,result)
      if(waiting){this.#waiting.delete(frame.turnRef);waiting.resolve(result)}
    } else if(waiting&&!waiting.turnRef) waiting.turnRef=frame.turnRef
  }

  #rpcRaw(method:string,params:Record<string,unknown>,timeoutMs=10000):Promise<any>{
    const socket=this.#socket
    if(!socket||socket.destroyed||!socket.writable) return Promise.reject(Object.assign(new Error('unavailable'),{code:'unavailable'}))
    const id=++this.#next
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{this.#pending.delete(id);reject(Object.assign(new Error('timeout'),{code:'timeout'}))},timeoutMs); timer.unref?.()
      this.#pending.set(id,{resolve,reject,timer})
      socket.write(JSON.stringify({id,method,params})+'\n')
    })
  }

  async #rpc(method:string,params:Record<string,unknown>){ return this.#rpcRaw(method,params) }
  #lostWaiters(){
    this.#notices.clear()
    this.#clearApprovals()
    for(const [id,p] of this.#pending){ this.#pending.delete(id); clearTimeout(p.timer); p.reject(Object.assign(new Error('transport_lost'),{code:'transport_lost'})) }
    for(const [turnRef,w] of [...this.#waiting]){
      if(!w.turnRef) continue
      this.#waiting.delete(turnRef)
      void this.#recover(w,turnRef)
    }
  }
  async #recover(wait:Wait,turnRef:string){
    const until=Date.now()+5000
    while(Date.now()<until&&this.#enabled){
      if(this.#terminal.has(turnRef)){wait.resolve(this.#terminal.get(turnRef)!);return}
      if(this.availability()){
        try{
          const state:any=await this.#rpc('getTurn',{turnRef})
          if(['replied','failed','withheld','unknown'].includes(state?.state)){
            const result:DesktopResult=state.state==='replied'?{state:'replied',replyText:typeof state.replyText==='string'?state.replyText:''}:{state:state.state}
            this.#terminal.set(turnRef,result); wait.resolve(result); return
          }
        }catch{}
      }
      await new Promise(r=>setTimeout(r,40))
    }
    wait.resolve({state:'unknown'})
  }

  async inventory():Promise<DesktopRow[]>{
    if(!this.availability()) return []
    try{
      const value:any=await this.#rpc('listSessions',{})
      if(!Array.isArray(value?.sessions)) return []
      return value.sessions.filter((r:any)=>r&&typeof r.nativeId==='string'&&typeof r.title!=='undefined'&&['idle','busy','waiting','unavailable','unknown'].includes(r.state)).map((r:any)=>({
        nativeId:r.nativeId,title:typeof r.title==='string'?r.title:null,state:r.state,
        ...(typeof r.workspace==='string'||r.workspace===null?{workspace:r.workspace}:{}),
        ...(typeof r.createdAt==='string'||r.createdAt===null?{createdAt:r.createdAt}:{}),
        ...(typeof r.lastUsedAt==='string'||r.lastUsedAt===null?{lastUsedAt:r.lastUsedAt}:{}),
      }))
    }catch{return []}
  }
  async create(title:string):Promise<DesktopRow>{
    const value:any=await this.#rpc('createSession',{title})
    if(!value||typeof value.nativeId!=='string') throw Object.assign(new Error('create_failed'),{code:'create_failed'})
    return {nativeId:value.nativeId,title:typeof value.title==='string'?value.title:title,state:value.state??'idle',
      ...(typeof value.workspace==='string'||value.workspace===null?{workspace:value.workspace}:{}),
      ...(typeof value.createdAt==='string'||value.createdAt===null?{createdAt:value.createdAt}:{}),
      ...(typeof value.lastUsedAt==='string'||value.lastUsedAt===null?{lastUsedAt:value.lastUsedAt}:{})}
  }
  steers(_nativeId?:string,pictures=false){ return (pictures?this.#steersImages:this.#steers)?true as const:'restart' as const }
  /** DSH takes the words into the running turn at its next step. The plugin says no when that turn is already over. */
  async steer({nativeId,clientRequestId,noteId,text,images}:Parameters<NonNullable<DesktopTransport['steer']>>[0]){
    if(!this.availability())return 'returned' as const
    try{
      const {result}=await this.#rpc('steerTurn',{nativeId,clientRequestId,noteId,text,...(images?.length?{images:images.map(({mimeType,data})=>({mimeType,data}))}:{})})??{}
      return result==='in'||result==='returned'?result as 'in'|'returned':'unsure' as const
    }catch(error){ return (error as {code?:string})?.code==='unavailable'?'returned' as const:'unsure' as const }
  }
  async rename(nativeId:string,title:string){
    await this.#rpc('renameSession',{nativeId,title})
  }
  /** Official agent.model.select exposed by our DSH host plugin; no default model write. */
  async desktopModels(nativeId:string){
    if(!this.availability()) throw new CoreError('not_connected',409)
    const found=await this.#rpc('modelCatalog',{})
    const current=await this.#rpc('getModel',{nativeId})
    return {groups:Array.isArray(found?.groups)?found.groups:[],selection:current?.selection??null}
  }
  readonly takesModel='session' as const
  /** Puts the member's choice on this conversation, only where it differs from what it already has. */
  async applyModel(nativeId:string,choice:import('./platform-registry.mts').TurnChoice){
    const now=(await this.#rpc('getModel',{nativeId}))?.selection
    const model=choice.model??now?.model, provider=choice.model?choice.provider??now?.provider:now?.provider
    if(typeof model!=='string'||typeof provider!=='string') throw new CoreError('model_unavailable',409)
    const same=model===now?.model&&provider===now?.provider
    const reasoningEffort=choice.effort??(same?now?.reasoningEffort:undefined)
    if(same&&reasoningEffort===now?.reasoningEffort) return now
    return (await this.setDesktopModel(nativeId,{provider,model,...(reasoningEffort?{reasoningEffort}:{})})).selection
  }
  async setDesktopModel(nativeId:string,selection:{provider:string,model:string,reasoningEffort?:string}){
    if(!this.availability()) throw new CoreError('not_connected',409)
    const result=await this.#rpc('selectModel',{nativeId,...selection})
    if(!result?.selection) throw new CoreError('model_readback_failed',409)
    return {selection:result.selection}
  }
  async imageInput(nativeId:string):Promise<import('./platform-registry.mts').ImageInput>{
    if(!this.availability())return 'image_unknown'
    if(!this.#images)return 'image_transport_unsupported'
    try{
      const {supported}=await this.#rpc('imageInput',{nativeId})
      return supported===true?'supported':supported===false?'image_model_unsupported':'image_unknown'
    }catch{return 'image_unknown'}
  }
  /** What a turn said and did so far. A plugin from before this was told says nothing. */
  process(_nativeId:string,clientRequestId:string,last=false){
    const work=this.#work.get(clientRequestId)
    if(!work) return null
    if(last){work.feed.close();this.#work.delete(clientRequestId)}
    return work.items()
  }
  async send(input:Parameters<DesktopTransport['send']>[0]):Promise<DesktopResult>{
    this.#work.set(input.clientRequestId,shownWork())
    if(this.#work.size>100)this.#work.delete(this.#work.keys().next().value!)
    if(!this.availability()) return {state:'unknown'}
    const images=input.images?.map(({mimeType,data})=>({mimeType,data}))
    if(images?.length&&!this.#images)return {state:'failed'}
    // A choice the conversation cannot take never costs the message: it goes on with what it has.
    if(input.choice) try{ await this.applyModel(input.nativeId,input.choice) }catch{}
    let accepted:any
    try{ accepted=await this.#rpc('send',{nativeId:input.nativeId,clientRequestId:input.clientRequestId,text:input.text,...(images?.length?{images}:{})}) }
    catch{ return {state:'unknown'} }
    if(!accepted?.accepted||typeof accepted.turnRef!=='string') return {state:'unknown'}
    const turnRef=accepted.turnRef; this.#turnRefs.set(input.clientRequestId,turnRef)
    if(this.#terminal.has(turnRef)) return this.#terminal.get(turnRef)!
    // An accepted id may already have reached a terminal state before this
    // observer connected (or before a retry). Query the receipt first; never
    // submit the prompt again.
    try{
      const prior:any=await this.#rpc('getTurn',{turnRef})
      if(['replied','failed','withheld','unknown'].includes(prior?.state)){
        const result:DesktopResult=prior.state==='replied'?{state:'replied',replyText:typeof prior.replyText==='string'?prior.replyText:''}:{state:prior.state}
        this.#terminal.set(turnRef,result); return result
      }
    }catch{return {state:'unknown'}}
    return new Promise(resolve=>{
      // The event can arrive before or after the accepted reply.
      if(this.#terminal.has(turnRef)){resolve(this.#terminal.get(turnRef)!);return}
      this.#waiting.set(turnRef,{turnRef,nativeId:input.nativeId,clientRequestId:input.clientRequestId,resolve})
    })
  }
  async cancel(clientRequestId:string){
    // Release only our observation. Never interrupt the DSH task or another client's turn.
    const turnRef=this.#turnRefs.get(clientRequestId); if(!turnRef) return
    this.#notices.delete(turnRef)
    const waiting=this.#waiting.get(turnRef); if(waiting){this.#waiting.delete(turnRef);waiting.resolve({state:'unknown'})}
    if(this.availability()) try{await this.#rpc('release',{turnRef})}catch{}
  }
  #shutdown(){
    if(this.#loop){clearTimeout(this.#loop);this.#loop=null}
    if(this.#installTimer){clearTimeout(this.#installTimer);this.#installTimer=null}
    this.#ensureStarted=false
    const wasEnabled=this.#enabled; this.#enabled=false
    const socket=this.#socket; this.#socket=null
    if(socket){socket.removeAllListeners();socket.destroy()}
    this.#notify(false); this.#lostWaiters()
    if(wasEnabled) try{unlinkSync(this.#paths.enabled)}catch{}
    this.#closed?.abort()
  }
}

export function createDshDesktopTransport(options:{dataDir:string,dshHome?:string}):DshDesktopTransport{
  return new DshDesktopTransport(options)
}

/** Official packaged desktop's bundled command runtime. Never scans or kills processes. */
export function findDshLauncher(env:NodeJS.ProcessEnv=process.env,executable:string=process.execPath){
  const candidates:string[]=[]
  if(env.PIVOOM_DSH_LAUNCHER)candidates.push(env.PIVOOM_DSH_LAUNCHER)
  if(env.DSH_INSTALL_DIR)candidates.push(join(env.DSH_INSTALL_DIR,'..','runtime','cli','bin','dsh.cmd'))
  candidates.push(join(dirname(executable),'resources','runtime','cli','bin','dsh.cmd'))
  candidates.push(join(dirname(executable),'..','runtime','cli','bin','dsh.cmd'))
  return candidates.find(path=>{try{return existsSync(path)}catch{return false}})??null
}
registerDesktop('dsh',createDshDesktopTransport)
