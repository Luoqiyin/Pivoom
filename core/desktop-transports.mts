import type { AntigravityDesktopRuntime } from './desktop-antigravity.mts'
import type { SurfaceSessions } from './surface-sessions.mts'
import { DesktopLinks, type DesktopService } from './desktop-link.mts'
import { desktopFactories, type DesktopTransport } from './platform-registry.mts'
import { DesktopMembers, requireDesktopCapability } from './desktop-members.mts'

const address={platform:'agy',surface:'desktop'} as const

function antigravity(surface:SurfaceSessions,runtime:AntigravityDesktopRuntime|undefined,service:DesktopService|undefined):DesktopTransport {
  const ref=(id:string)=>surface.conversationRefForNative(id)
  return {
    service:service??(({report})=>report('unreachable')),
    nativeApprovalPolicy:'managed',
    availability:()=>!!runtime?.connected,
    async imageInput(){ return runtime?.connected?'supported':'image_unknown' },
    inventory:()=>surface.inventory(address),
    // A model asked for once stays with that conversation. No other conversation and no default follows it.
    takesModel:'session',
    async desktopModels(){ return {selection:null,groups:[{id:'antigravity',name:'Antigravity',models:(runtime?.models??[]).map(m=>({id:m.id,name:m.name,isDefault:m.isDefault}))}]} },
    async create(title){
      requireDesktopCapability(this,'rename')
      const {conversation}=await surface.createConversation(address)
      const nativeId=surface.nativeIdForConversation(conversation.conversationRef)
      await this.rename(nativeId,title)
      return {...conversation,nativeId,title}
    },
    async rename(id,title){ await surface.renameConversation(address,{conversationRef:ref(id),title}) },
    async setPermission(id){ await surface.writePermission(address,{conversationRef:ref(id),preset:'request_review'}) },
    async send({nativeId,...input}){
      const result=await surface.sendText(address,{...input,conversationRef:ref(nativeId)})
      return {...result,state:result.state==='unknown_outcome'?'unknown':result.state,replyText:result.replyText??undefined}
    },
    process:(_id,clientRequestId,last)=>surface.workOf(clientRequestId,last),
    steer:({clientRequestId,text,images})=>surface.noteText(clientRequestId,text,images),
    watch(listener){
      const off=runtime?.onDisconnect(()=>listener(false)),on=runtime?.onConnect(()=>listener(true))
      return ()=>{off?.();on?.()}
    },
    // SurfaceSessions already abandons observations on runtime disconnect.
    cancel(){},
  }
}

export function openDesktops(dispatch:any,dataDir:string,pollMs:number,surface:SurfaceSessions,
  runtime?:AntigravityDesktopRuntime,service?:DesktopService,changed:()=>void=()=>{}) {
  const moved=()=>{ dispatch.schedule(); changed() }
  function attach(platform:string,transport:DesktopTransport,link:DesktopLinks,managed?:SurfaceSessions){
    const available=()=>{
      try { return link.view().status==='connected' && transport.availability() }
      catch { return false }
    }
    const deps={platform,transport,link,dataDir,pollMs,surface:managed,runtime:{get connected(){return available()}}}
    const members=new DesktopMembers(dispatch,deps)
    const unwatch=transport.watch(moved)
    // A plugin link stays open while its program is closed, so the program's own state is what counts there.
    const view=()=>{
      const state=link.view()
      return !managed&&state.status==='connected'&&!available()?{...state,status:'unavailable' as const,reason:transport.awayReason??'app_not_running' as const}:state
    }
    return Object.assign(deps,{members,available,view,close(){link.close();unwatch()}})
  }
  const entries=new Map<string,ReturnType<typeof attach>>()
  const factories=desktopFactories(address.platform,()=>antigravity(surface,runtime,service))
  for(const [platform,factory] of factories){
    const transport=factory({dataDir})
    const managed=platform===address.platform
    // Preserve the handshake-only mode when no runtime service was supplied.
    const start=managed?service:(scope:Parameters<DesktopService>[0])=>transport.service(scope)
    entries.set(platform,attach(platform,transport,new DesktopLinks(start,platform,{changed:moved}),managed?surface:undefined))
  }
  dispatch.desktops=entries
  return {entries,agy:entries.get(address.platform)!}
}
