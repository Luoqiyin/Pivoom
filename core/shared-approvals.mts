import { randomUUID } from 'node:crypto'
import { isAbsolute, relative } from 'node:path'
import type { DesktopTransport, NativeApproval, NativeAnswer } from './platform-registry.mts'
import { type Allowed, type Grant, checkScope, classify, scopeFields } from './allowed.mts'
import { decide } from './permissions.mjs'
import { approvalLabel } from './projection.mjs'
import { CoreError } from './storage.mts'

type Approver=Pick<DesktopTransport,'nativeApprovals'|'answerNative'>
type Scope={
  requestId:string; nativeId:string; platform:string; cwd?:string
  attemptId:string; messageId:string; spaceId:string; memberId:string
  bindingRev:number; policyRev:number
  current:()=>string|null
  changed:()=>void
  notify:(message:Record<string,unknown>)=>void
  allowed?:Allowed
  accepted:(automatic:boolean,tier:string,allow:boolean,itemId:string,allowed_id?:string)=>void
}
type Pending={challenge:string; itemId:string; created_at:string; tier:string; signature:string}
const stale=()=>new CoreError('not_active',409)

// A single send owns these handles. Only the private shell receives a challenge.
// The platform arbitrates with its own dialog. Retire a handle before any await.
export class SharedApprovals {
  #scope:Scope
  #transport:Approver
  #pending=new Map<string,Pending>()
  #spent=new Set<string>()
  #closed=false
  constructor(transport:Approver,scope:Scope){this.#transport=transport;this.#scope=scope}

  #live(){
    const live=new Map<string,NativeApproval>()
    const {requestId,nativeId}=this.#scope
    if(this.#closed || !this.#transport.answerNative) return live
    try{
      for(const item of this.#transport.nativeApprovals?.(requestId)??[]){
        if(item?.clientRequestId!==requestId || item.nativeId!==nativeId ||
           typeof item.itemId!=='string'||!item.itemId||this.#spent.has(item.itemId)) continue
        if(live.has(item.itemId)){ live.delete(item.itemId);this.#spent.add(item.itemId);continue }
        live.set(item.itemId,item)
      }
    }catch{ live.clear() }
    return live
  }

  #describe(item:NativeApproval,tier:string){
    const tool=approvalLabel(item.tool),title=approvalLabel(item.title)
    const paths=item.locations??[]
    if(!tool||!title||!Array.isArray(paths)||!paths.every(p=>approvalLabel(p?.path)))return null
    const impact=approvalLabel(paths.length?paths.map(p=>p.path).join(', '):'approval.no_paths')
    if(!impact)return null
    // Trusted edits require the actual desktop workspace, never a CLI binding
    // directory or an arbitrary folder supplied by the requesting tool.
    const cwd=this.#scope.cwd
    const known=!!cwd && isAbsolute(cwd) && (!item.cwd || (isAbsolute(item.cwd)&&relative(cwd,item.cwd)===''))
    const decision=decide(tier,cwd,{kind:item.kind,locations:known?paths:[]})
    const s=this.#scope
    const grant=known&&s.allowed&&decision==='ask'
      ?classify({member_id:s.memberId,space_id:s.spaceId,platform:s.platform,cwd},item):null
    const signature=JSON.stringify([tool,title,impact,item.kind,item.cwd,item.policyOnly,paths.map(p=>p.path),grant])
    return {tool,title,impact,decision,signature,grant}
  }

  // elsewhere: the platform stopped asking while Pivoom had not answered, most likely answered in the platform's own dialog.
  #remove(id:string,elsewhere=false){
    const p=this.#pending.get(id)
    if(!p)return
    this.#pending.delete(id)
    this.#scope.notify({type:'permission.closed',challenge:p.challenge,...(elsewhere?{elsewhere:true}:{})})
    this.#scope.changed()
  }

  clear(){for(const id of this.#pending.keys())this.#remove(id)}
  close(){this.#closed=true;this.clear()}
  cards(){
    const s=this.#scope
    return [...this.#pending.values()].map(p=>({
      item_id:p.itemId,kind:'approval',reason:'permission_requested',platform:s.platform,
      attempt_id:s.attemptId,message_id:s.messageId,space_id:s.spaceId,member_id:s.memberId,created_at:p.created_at,
    }))
  }

  sync(){
    const s=this.#scope,tier=s.current()
    if(this.#closed||!tier){this.clear();return}
    const live=this.#live()
    for(const [id,p] of this.#pending){
      const item=live.get(id)
      if(!item)this.#remove(id,true)
      else if(p.tier!==tier||this.#describe(item,tier)?.signature!==p.signature)this.#remove(id)
    }
    for(const [id,item] of live){
      if(this.#pending.has(id))continue
      const view=this.#describe(item,tier)
      if(!view)continue
      if(view.decision!=='ask'){
        void this.#submit(id,tier,view.decision==='allow',true)
        continue
      }
      const allowed_id=s.allowed?.match(view.grant)
      if(allowed_id){
        void this.#submit(id,tier,true,true,undefined,allowed_id)
        continue
      }
      if(item.policyOnly)continue
      const challenge=randomUUID()
      this.#pending.set(id,{challenge,itemId:randomUUID(),tier,created_at:new Date().toISOString(),signature:view.signature})
      s.notify({type:'permission.request',challenge,platform:s.platform,attempt_id:s.attemptId,member_id:s.memberId,
        space_id:s.spaceId,binding_rev:s.bindingRev,policy_rev:s.policyRev,
        tool:view.tool,title:view.title,impact:view.impact,...scopeFields(view.grant)})
      s.changed()
    }
  }

  async #submit(id:string,tier:string,allow:boolean,automatic:boolean,grant?:Grant,allowed_id?:string):Promise<NativeAnswer>{
    this.#spent.add(id)
    this.#remove(id)
    try{
      const outcome=await this.#transport.answerNative!(this.#scope.requestId,id,allow)
      if(outcome==='answered'&&!this.#closed){
        // A stale dialog or a stricter tier cannot establish a new grant.
        const s=this.#scope
        if(grant && s.current()===tier)allowed_id=s.allowed?.save(grant)
        s.accepted(automatic,tier,allow,id,allowed_id)
      }
      return outcome
    }catch{return 'unknown'}
  }

  async answer(challenge:string,allow:boolean,scope?:unknown){
    const entry=[...this.#pending].find(([,p])=>p.challenge===challenge)
    if(!entry||typeof allow!=='boolean')throw stale()
    const [id,p]=entry
    const tier=this.#scope.current(),item=this.#live().get(id)
    const view=tier&&item?this.#describe(item,tier):null
    if(tier!==p.tier||view?.signature!==p.signature||view.decision!=='ask'){
      this.#remove(id)
      throw stale()
    }
    const here=checkScope(scope,allow,!!view.grant)
    const result=await this.#submit(id,tier,allow,false,here?view.grant!:undefined)
    if(result==='unknown')throw new CoreError('outcome_unconfirmed',409)
    if(result!=='answered')throw stale()
    return {allow}
  }
}
