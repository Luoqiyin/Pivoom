import { ANTIGRAVITY_DESKTOP_LIMITS } from './session-contracts.mts'
import { choiceFor, observedBy } from './model-runtime.mts'
import { words } from './language.mts'
import { supported } from './platforms.mjs'
// Desktop conversations as ordinary Dispatch members. A bound native conversation
// receives the same projected room prompts and is adjudicated by the member's one
// stored four-tier permission, without a second permission store.
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { operator } from '../group/state.mjs'
import { decide, tiers } from './permissions.mjs'
import { outward } from './projection.mjs'
import { browsed, again, continuation } from './recall.mjs'
import { handing } from './handover.mts'
import { marking } from './marking.mts'
import { Turns, managed } from './turns.mjs'
import { atomic, CoreError, digest, now, record, validId } from './storage.mts'
import { hubSessionTitle } from './session-title.mts'
import type { DesktopTransport } from './platform-registry.mts'

export function desktopCapabilities(transport?:DesktopTransport) {
  return {canCreate:!!transport && transport.canCreate!==false,canRename:!!transport && transport.canRename!==false,canAdopt:!!transport?.adopt && transport.canAdopt===true}
}

export function requireDesktopCapability(transport:DesktopTransport,action:'create'|'rename') {
  if(action==='create' && transport.canCreate===false) throw new CoreError('desktop_create_unsupported',409)
  if(action==='rename' && transport.canRename===false) throw new CoreError('desktop_rename_unsupported',409)
}

const ADDRESS = { platform: 'agy', surface: 'desktop' }
const sleep = (ms:number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function trace(event:Record<string,unknown>):void {
  const path=process.env.PIVOOM_ANTIGRAVITY_SEND_TRACE?.trim()
  if(!path) return
  try{ appendFileSync(path,JSON.stringify({ at:new Date().toISOString(), ...event })+'\n','utf8') }catch{ /* diagnostics never affect dispatch */ }
}

function activeCardTool(card:any) {
  // Only operations we can classify without inventing locations are eligible for
  // automatic allow. Everything else stays 'ask' (or observe rejects it).
  if (card.tool === 'run_command') return { kind: 'execute', title: card.title, rawInput: {} }
  return { kind: 'other', title: card.title, rawInput: {} }
}

export class DesktopSession {
  binding:any
  turns:any
  ledger:any
  lifecycle:any
  changed:any
  notify:any
  deps:any
  deferred=false
  held=false
  retryAt=0
  waitReason:string|null=null
  #active:any=null
  #closed=false
  #problemAt:number|null=null
  #failure:string|null=null
  #unlisten:()=>void
  #unlistenConnect:()=>void

  constructor(ledger:any, config:any, changed:any, notify:any, deps:any, lifecycle:any={}) {
    this.ledger=ledger
    this.deps=deps
    this.binding=Object.freeze({ ...config, platform:'agy', domain:'desktop', surface:'desktop', [managed]:true })
    this.turns=new Turns(ledger,this.binding)
    this.turns.recoverInterrupted()
    this.turns.install(lifecycle.save, !!lifecycle.switching)
    this.changed=()=>{ try { changed(ledger.space(this.binding.space_id),'native') } catch(error:any) { if(error?.status!==404) throw error } }
    this.notify=notify
    this.lifecycle=lifecycle
    this.#unlisten=deps.runtime.onDisconnect(()=>this.#lost())
    this.#unlistenConnect=deps.runtime.onConnect(()=>{
      if(this.#closed) return
      this.#failure=null; this.#problemAt=null; this.changed()
    })
    if (!deps.runtime.connected) this.#problemAt=Date.now()
  }

  get running() { return !!this.#active }
  get waitingAttempt() {
    if (!this.#active || !this.deps.runtime.connected) return null
    try { return this.approvals().length ? this.#active.attemptId : null } catch { return null }
  }
  get deliveryImageLimits() { return ANTIGRAVITY_DESKTOP_LIMITS }
  get imageSupport() { return this.deps.runtime.connected ? true : null }
  get imageInput() { return this.deps.runtime.connected ? 'supported' : 'image_unknown' }

  async start() {
    if (this.#closed) return
    if (this.deps.runtime.connected) { this.#failure=null; this.#problemAt=null }
    this.changed()
  }

  activate() { /* bindings are live immediately; no process allocation to wake */ }

  problemSince() { return new Date(this.#problemAt ??= Date.now()).toISOString() }

  #state() {
    let current:any=null
    try { current=this.turns.check() } catch { return { state:'unavailable', reason:'invalid_binding', tier:null } }
    if (this.#closed) return { state:'unavailable', reason:'closed', tier:current.tier }
    if (!this.deps.runtime.connected) return { state:'unavailable', reason:this.#failure ?? 'desktop_off', tier:current.tier }
    if (this.#active) return { state:'busy', reason:null, tier:current.tier }
    return { state:'ready', reason:null, tier:current.tier }
  }
  get status() { return this.#state().state }

  member(space:string) {
    const b=this.binding
    if (space!==b.space_id) return null
    const s=this.#state()
    let conversationRef:string|null=null
    try{ conversationRef=this.deps.surface.conversationRefForNative(b.desktopNativeId) }catch{ /* unavailable generation: omit the opaque ref */ }
    const result:any={
      binding:{ title:b.title ?? b.display_name, purpose:b.purpose, exclusive:true, domain:'desktop',
        ...(conversationRef?{ conversationRef }:{}), expires_at:b.expires_at, binding_rev:b.binding_rev, verified:true },
      platform:'agy', domain:'desktop', permission_scope:'platform_requests_only', native_permissions:null,
      tier_pending:false, member_id:b.member_id, display_name:b.display_name, space_id:b.space_id,
      purpose:b.purpose, binding_rev:b.binding_rev, policy_rev:b.policy_rev, ...s,
      steer:'UNKNOWN', cancel:'UNKNOWN', tools:null,
    }
    if(this.ledger.preferences?.guard(b.platform)?.stopped && !this.#active)result.session_wait='quota_limit'
    return this.ledger.preferences?.decorate(result) ?? result
  }

  #requestId() { return this.#active?.requestId }
  approvals():any[] {
    if (!this.#active || !this.deps.runtime.connected) return []
    const req=this.#requestId()
    let cards:any[]=[]
    try { cards=this.deps.surface.listApprovals(ADDRESS).approvals } catch { return [] }
    const turn=this.turns.get(this.#active.attemptId)
    return cards.filter(card=>card.clientRequestId===req).map(card=>({
      ...card, space_id:this.binding.space_id, member_id:this.binding.member_id,
      attempt_id:this.#active.attemptId, message_id:turn?.message_id ?? null,
    }))
  }

  submit(space:string,input:any) {
    const { prompt, ...response }=this.turns.register(space,input,this.status)
    if (prompt) this.dispatch({ attempt:this.turns.get(response.attempt.attempt_id), prompt })
    return response
  }

  dispatch({ attempt, prompt, images=[] }:any) {
    if (this.#closed || this.#active) throw new CoreError('member_busy',409)
    this.#active={ attemptId:attempt.attempt_id, requestId:randomUUID(), done:false, processed:new Set<string>() }
    trace({ event:'member_dispatch', memberId:this.binding.member_id, attemptId:attempt.attempt_id, requestId:this.#active.requestId,
      promptLength:typeof prompt==='string'?prompt.length:null, tier:this.#safeTier() })
    this.changed()
    void this.#run(this.#active,attempt.attempt_id,prompt,images)
  }

  #safeTier(): string|null {
    try{ return this.turns.check().tier }catch{ return null }
  }

  async #run(active:any,id:string,prompt:string,images:import('./local-rpc.mts').Image[]=[]):Promise<void> {
    const db=this.turns.db
    const b=this.binding
    try {
      this.turns.check()
      this.turns.state(id,'running')
      const ref=this.deps.surface.conversationRefForNative(b.desktopNativeId)
      const memberTurn=this.turns.get(id)
      trace({ event:'member_surface_call', memberId:b.member_id, attemptId:id, requestId:active.requestId, tier:this.#safeTier() })
      let settled=false
      let result:any=null
      let failure:any=null
      const owner={platform:'agy',member_id:b.member_id,space_id:b.space_id}, choice=choiceFor(owner)
      const sending=this.deps.surface.sendText(ADDRESS,{
        ...(choice?.model||choice?.effort?{choice:{model:choice.model,effort:choice.effort,provider:choice.provider}}:{}),
        conversationRef:ref, clientRequestId:active.requestId, text:prompt, ...(images.length?{images}:{}),
        memberOrigin:{ attemptId:id, messageId:memberTurn.message_id, spaceId:b.space_id, memberId:b.member_id,
          bindingRev:b.binding_rev, policyRev:b.policy_rev },
      })
        .then((value:any)=>{ result=value },(error:any)=>{ failure=error })
        .finally(()=>{ settled=true })
      // Full may automatically allow only the operations classified above. Observe
      // rejects them. Limited/trusted default to ask; an existing approval card stays
      // in the one surface approval list for the operator to answer explicitly.
      while (!settled && !this.#closed && this.#active===active) {
        if (this.deps.runtime.connected) {
          let current:any=null
          try { current=this.turns.check() } catch { current=null }
          if (current) for (const card of this.approvals()) {
            if (active.processed.has(card.item_id)) continue
            const decision=decide(current.tier,b.cwd,activeCardTool(card))
            if(!active.seenCards) active.seenCards=new Set<string>()
            if(!active.seenCards.has(card.item_id)){
              active.seenCards.add(card.item_id)
              trace({ event:'member_card_seen', memberId:b.member_id, attemptId:id, requestId:active.requestId,
                itemId:card.item_id, tier:current.tier, tool:card.tool, decision })
            }
            if (decision==='ask') {
              if (this.deps.surface.publishApprovalForShell(card.item_id)) {
                if (!active.publishedCards) active.publishedCards=new Set<string>()
                if (!active.publishedCards.has(card.item_id)) {
                  active.publishedCards.add(card.item_id)
                  trace({ event:'member_shell_permission', memberId:b.member_id, attemptId:id, requestId:active.requestId,
                    itemId:card.item_id, tier:current.tier, tool:card.tool })
                }
              }
              continue
            }
            active.processed.add(card.item_id)
            try {
              const answered=await this.deps.surface.answerApproval(ADDRESS,{ itemId:card.item_id, answer:decision==='allow'?'allow':'deny' })
              if (answered.approval.state==='answered') {
                trace({ event:'member_auto_answered', memberId:b.member_id, attemptId:id, requestId:active.requestId,
                  itemId:card.item_id, tier:current.tier, decision, state:answered.approval.state })
                atomic(db,()=>{
                  record(db,b.space_id,'permission.automatic',id,{ tier:current.tier, decision, member_id:b.member_id, binding_rev:b.binding_rev, item_id:card.item_id })
                  this.turns.bump()
                })
                this.changed()
              }
            } catch { /* window may have cleared; the send loop reports the outcome */ }
          }
        }
        await sleep(this.deps.pollMs ?? 20)
      }
      await sending
      if (this.#closed || this.#active!==active) return
      if (failure) throw failure
      if (result?.used) observedBy(owner,result.used,'desktop')
      trace({ event:'member_surface_result', memberId:b.member_id, attemptId:id, requestId:active.requestId,
        state:result?.state??null, reason:result?.reason??null, replyLength:typeof result?.replyText==='string'?result.replyText.length:null })
      const turn=this.turns.get(id)
      if (!turn || turn.reply_message_id) return
      if (result?.state==='replied' && typeof result.replyText==='string') {
        const answer=outward(result.replyText,id,true,this.ledger.language)
        const pages=await browsed(this.turns,turn,answer)
        if (this.#closed || this.#active!==active) return
        const next=answer?['claim','recall','select'].includes(answer.kind)&&continuation(this.turns,this.turns.get(id),answer,false,pages)
          ||marking(this.turns,this.turns.get(id),answer)||handing(this.turns,this.turns.get(id),answer)
          :result.replyText.trim()?again(this.turns,turn):undefined
        if (next) {
          const follow=this.#active={ attemptId:id, requestId:randomUUID(), done:false, processed:new Set<string>() }
          this.changed()
          return await this.#run(follow,id,next.prompt)
        }
        if (answer) { this.turns.finish(id,answer,'session.prompt'); this.changed(); return }
        if (result.replyText.trim()) this.turns.state(id,'withheld',{ reason:'invalid_answer' })
        else this.turns.state(id,'ended_without_reply',{ reason:'no_outward_answer' })
        return
      }
      if (result?.state==='failed') this.turns.state(id,'ended_without_reply',{ reason:'platform_error' })
      else if (result?.state==='withheld') this.turns.state(id,'withheld',{ reason:'mixed' })
      else this.turns.state(id,'unknown_outcome',{ reason:'outcome_unconfirmed' })
      this.changed()
    } catch (error:any) {
      trace({ event:'member_dispatch_error', memberId:b.member_id, attemptId:id, requestId:active.requestId,
        error:typeof error?.message==='string'?error.message.slice(0,100):'unknown', status:typeof error?.status==='number'?error.status:null })
      if (this.#active===active && !this.#closed) {
        try { this.turns.state(id,'unknown_outcome',{ reason:'outcome_unconfirmed' }) } catch {}
        this.#failure='connection_lost'
        this.#problemAt=Date.now()
        this.changed()
      }
    } finally {
      if (this.#active===active) { this.#active=null; this.changed() }
    }
  }

  #lost() {
    trace({ event:'member_transport_lost', memberId:this.binding.member_id, active:!!this.#active })
    this.#failure='connection_lost'
    this.#problemAt=Date.now()
    const active=this.#active
    this.#active=null // fence replies from the disconnected generation
    if (active && !active.done) {
      try {
        const t=this.turns.get(active.attemptId)
        if (t && !t.reply_message_id && ['submitted','running'].includes(t.state))
          this.turns.state(active.attemptId,'unknown_outcome',{ reason:'connection_lost' })
      } catch {}
    }
    this.changed()
  }

  tierChanged() { this.changed() }

  async command(msg:any) {
    if (!validId(msg.command_id) || this.#closed) throw new CoreError('forbidden',403)
    const b=this.binding
    if (msg.type==='member.reconnect' || (msg.type==='control' && msg.action==='reconnect')) {
      if (msg.member_id!==b.member_id || msg.binding_rev!==b.binding_rev) throw new CoreError('forbidden',403)
      if (this.#active) throw new CoreError('not_reconnectable',409)
      this.#failure=null; this.#problemAt=null
      return this.member(b.space_id)
    }
    if (msg.type==='control' && msg.action==='settle') {
      if (!validId(msg.attempt_id) || this.#active) throw new CoreError('not_active',409)
      this.turns.settle(msg.attempt_id)
      return { state:'settled' }
    }
    if (msg.type==='permission.mode') {
      if (this.held || !tiers.includes(msg.tier) || msg.member_id!==b.member_id || msg.binding_rev!==b.binding_rev || msg.policy_rev!==b.policy_rev)
        throw new CoreError('forbidden',403)
      atomic(this.turns.db,()=>{
        this.turns.db.prepare(`UPDATE native_bindings SET tier=? WHERE member_id=? AND platform=? AND binding_rev=?
          AND space_id=(SELECT space_id FROM native_bindings WHERE member_id=? AND binding_rev=? AND space_id='lobby')`)
          .run(msg.tier,b.member_id,b.platform,b.binding_rev,b.member_id,b.binding_rev)
        if(tiers.indexOf(msg.tier)<tiers.indexOf(b.tier))this.ledger.dispatch.allowed.forget(b.member_id)
        record(this.turns.db,b.space_id,'permission.mode',b.member_id,{ tier:msg.tier,binding_rev:b.binding_rev,policy_rev:b.policy_rev })
        this.turns.bump()
      })
      this.tierChanged()
      trace({ event:'member_tier_changed', memberId:b.member_id, requested:typeof msg.tier==='string'?msg.tier:null, actual:this.#safeTier() })
      return { tier:msg.tier }
    }
    if (msg.type==='permission.decide') {
      if(msg.scope!==undefined&&msg.scope!=='once')throw new CoreError('invalid_input',400)
      const card=this.approvals().find((c:any)=>c.item_id===msg.challenge && c.attempt_id===msg.attempt_id)
      if (!card || typeof msg.allow!=='boolean') throw new CoreError('forbidden',403)
      const result=await this.deps.surface.answerApproval(ADDRESS,{ itemId:card.item_id, answer:msg.allow?'allow':'deny' })
      if (result.approval.state!=='answered') throw new CoreError('not_active',409)
      return { allow:msg.allow }
    }
    if (msg.type==='control') {
      if (this.#active?.attemptId!==msg.attempt_id) throw new CoreError('not_active',409)
      return { state:'not_delivered', earliest:'next_turn' }
    }
    throw new CoreError('forbidden',403)
  }

  async renew(expires_at:string) {
    this.binding=this.turns.binding=Object.freeze({ ...this.binding, expires_at })
    this.changed()
  }
  async reload() { if (this.#active) throw new CoreError('not_active',409); this.changed() }
  async retarget() { throw new CoreError('not_active',409) }
  async close() {
    this.#closed=true
    this.#unlisten?.()
    this.#unlistenConnect?.()
    if (this.#active) this.#lost()
    this.changed()
  }
}

/**
 * 6A: desktop carrier adapter for SessionBook (syncPool/createFor/inspectTarget).
 * The older connect/switchToCli/disconnect registry below is kept only for legacy in-process
 * fixtures; the host neither exposes nor restores it. Product members are never rebound by it.
 */
export class DesktopMembers {
  dispatch:any
  deps:any
  db:any
  constructor(dispatch:any,deps:any) {
    this.dispatch=dispatch; this.deps=deps; this.db=dispatch.db
    deps.members=this
    this.db.exec(`CREATE TABLE IF NOT EXISTS desktop_member_bindings (
      member_id TEXT PRIMARY KEY, config TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL)`)
  }
  #save(b:any) {
    const { ...plain }=b
    this.db.prepare('INSERT OR REPLACE INTO desktop_member_bindings(member_id,config,enabled,updated_at) VALUES(?,?,1,?)')
      .run(plain.member_id,JSON.stringify(plain),new Date().toISOString())
  }
  #lifecycle(config:any) { return { resolve:()=>true, save:(_db:any,b?:any)=>{ this.#save(b??config) } } }
  restore() {
    for(const row of this.db.prepare('SELECT config FROM desktop_member_bindings WHERE enabled=1 ORDER BY member_id').all()){
      let config:any
      try{ config=JSON.parse(row.config) }catch{ continue }
      if(this.dispatch.get(config.space_id,config.member_id)) continue
      let session:any
      const lifecycle=this.#lifecycle(config)
      try{
        session=this.dispatch.add(config,lifecycle)
      }catch{ continue }
    }
  }
  #requestedName(input:any): string|null {
    if(input?.display_name===undefined) return null
    if(typeof input.display_name!=='string'||!input.display_name.trim()) throw new CoreError('invalid_input',400)
    return input.display_name.trim().slice(0,40)
  }
  #saveExplicitName(member_id:string,name:string|null):void {
    if(name===null) return
    if(!this.db.prepare('SELECT 1 FROM member_names WHERE member_id=?').get(member_id)) return
    const preferences=this.dispatch.ledger.preferences
    if(preferences?.save) preferences.save({ names:{ members:{ [member_id]:name } } })
  }
  async connect(input:any) {
    if(input?.platform!=='agy'||input?.surface!=='desktop') throw new CoreError('invalid_input',400)
    if(!validId(input.member_id)||input.member_id===operator) throw new CoreError('invalid_input',400)
    if(typeof input.conversationRef!=='string'||!validId(input.conversationRef)) throw new CoreError('invalid_input',400)
    if(!this.deps.runtime.connected) throw new CoreError('not_connected',409)
    const existing=this.dispatch.root(input.member_id)
    if(existing instanceof DesktopSession) throw new CoreError('member_busy',409)
    // Switching from the command-line surface is allowed only while that member is
    // idle; uncertain/pending work keeps its gate. The desktop row continues the same
    // member's binding revision, policy, tier, display name, history and memories.
    if(existing&&(existing.running||existing.turns.pending()||existing.status!=='ready')) throw new CoreError('member_busy',409)
    const requested=this.#requestedName(input)
    const oldDisplay=existing?.member('lobby')?.display_name??existing?.binding.display_name
      ??this.db.prepare('SELECT display_name FROM members WHERE member_id=?').get(input.member_id)?.display_name
      ??words(this.dispatch.ledger.language).desktopMember
    const nativeId=this.deps.surface.nativeIdForConversation(input.conversationRef)
    if(!existing&&this.db.prepare('SELECT 1 FROM desktop_member_bindings WHERE member_id=? AND enabled=1').get(input.member_id)) throw new CoreError('binding_conflict',409)
    const display=requested??oldDisplay
    const priorNative=this.db.prepare("SELECT * FROM native_bindings WHERE space_id='lobby' AND member_id=? ORDER BY binding_rev DESC LIMIT 1").get(input.member_id)
    const previousCli=existing?{
      platform:existing.binding.platform,executable:existing.binding.executable,cwd:existing.binding.cwd,
      session_ref:existing.binding.session_ref,title:existing.binding.title??oldDisplay,purpose:existing.binding.purpose,
    }:null
    const cwd=join(this.deps.dataDir,'desktop','agy')
    if(!isAbsolute(cwd)) throw new CoreError('invalid_input',400)
    const config={
      surface:'desktop',desktopNativeId:nativeId,platform:'agy',domain:'desktop',space_id:'lobby',
      member_id:input.member_id,display_name:display,purpose:existing?.binding.purpose??'chat',
      binding_rev:(priorNative?.binding_rev??0)+1,policy_rev:priorNative?.policy_rev??1,
      session_ref:nativeId,cwd,exclusive:true,
      expires_at:existing?.binding.expires_at??new Date(Date.now()+30*86400000).toISOString(),
      title:display,verified:true,...(previousCli?{previousCli}:{}),
    }
    let session:any
    session=this.dispatch.add(config,{...this.#lifecycle(config),switching:true,replace:!!existing})
    if(!session) throw new CoreError('binding_conflict',409)
    this.#saveExplicitName(input.member_id,requested)
    this.db.prepare('UPDATE connections SET enabled=0 WHERE space_id=? AND member_id=?').run('lobby',input.member_id)
    if(existing) await existing.close()
    this.#save(session.binding)
    void session.start()
    this.dispatch.schedule()
    return { member:session.member('lobby'), ...(existing?{switch:{from:existing.binding.domain??'cli',to:'desktop' as const,mode:'rebound' as const,platform:existing.binding.platform}}:{}) }
  }

  async switchToCli(input:any): Promise<{member:Record<string,unknown>;switch:{from:'desktop';to:'cli';mode:'resumed'|'new';platform:string}}> {
    if(!validId(input?.member_id)) throw new CoreError('invalid_input',400)
    const member=input.member_id
    const existing=this.dispatch.root(member)
    if(!(existing instanceof DesktopSession)) throw new CoreError('not_found',404)
    if(existing.running||existing.turns.pending()||existing.status!=='ready') throw new CoreError('member_busy',409)
    const prior=existing.binding.previousCli??null
    const platform=input.platform??prior?.platform??'agy'
    if(!supported(platform)) throw new CoreError('invalid_input',400)
    const requested=this.#requestedName(input)
    const display=requested??existing.member('lobby')?.display_name??existing.binding.display_name
    this.#saveExplicitName(member,requested)
    const connections=this.dispatch.ledger.connections
    if(!connections?.switchFromDesktop) throw new CoreError('not_ready',409)
    const result=await connections.switchFromDesktop(member,existing,prior,platform,display)
    this.db.prepare('UPDATE desktop_member_bindings SET enabled=0,updated_at=? WHERE member_id=?').run(new Date().toISOString(),member)
    return {
      member:result.session.member('lobby'),
      switch:{from:'desktop',to:'cli',mode:result.mode,platform:result.platform},
    }
  }
  async disconnect(member_id:any): Promise<{member_id:string;state:'disconnected'}> {
    trace({ event:'member_unbind', memberId:typeof member_id==='string'?member_id.slice(0,100):null, type:typeof member_id, valid:!!validId(member_id) })
    if(!validId(member_id)) throw new CoreError('invalid_input',400)
    const session=this.dispatch.root(member_id)
    trace({ event:'member_unbind_state', memberId:member_id, found:!!session, desktop:session instanceof DesktopSession,
      running:!!session?.running, pending:!!session?.turns?.pending(), state:session?.status??null })
    if(!session||!(session instanceof DesktopSession)) throw new CoreError('not_found',404)
    if(session.running||session.turns.pending()) throw new CoreError('member_busy',409)
    this.dispatch.allowed.forget(member_id)
    await this.dispatch.remove(session)
    this.db.prepare('UPDATE desktop_member_bindings SET enabled=0,updated_at=? WHERE member_id=?').run(new Date().toISOString(),member_id)
    this.dispatch.schedule()
    return { member_id, state:'disconnected' as const }
  }

  // ---- 6A: desktop conversations as pool sessions used by the ordinary member route ----
  #poolHash(nativeId:string) { return digest(JSON.stringify(['desktop',nativeId])) }
  #stateOf(value:unknown): 'idle'|'busy'|'unavailable' {
    return value==='idle'?'idle':['busy','waiting'].includes(String(value))?'busy':'unavailable'
  }
  async syncPool(memberId:string):Promise<void> {
    if(!this.deps.runtime.connected) return
    const list=await this.deps.transport.inventory()
    const cwd=this.deps.dataDir
    for(const item of list){
      if(!validId(item.nativeId)) continue
      const hash=this.#poolHash(item.nativeId)
      const existing=this.db.prepare("SELECT * FROM session_pool WHERE platform=? AND session_hash=? AND domain='desktop'").get(this.deps.platform,hash)
      if(existing){
        if(existing.member_id!==memberId) continue
        this.db.prepare(`UPDATE session_pool SET title=coalesce(?,title),created_at=coalesce(?,created_at),last_used=coalesce(?,last_used),
          cwd=CASE WHEN cwd IS NULL OR cwd='' THEN ? ELSE cwd END,external_state=? WHERE session_key=?`).run(
            item.title,item.createdAt??null,item.lastUsedAt??null,cwd,this.#stateOf(item.state),existing.session_key)
        continue
      }
      this.db.prepare(`INSERT OR IGNORE INTO session_pool
        (session_key,member_id,platform,session_hash,session_ref,cwd,origin,title,created_at,last_used,external_state,access,revision,domain)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,'desktop')`).run(
          randomUUID(),memberId,this.deps.platform,hash,item.nativeId,item.workspace??join(this.deps.dataDir,'desktop',this.deps.platform),'user',item.title,
          item.createdAt??null,item.lastUsedAt??null,this.#stateOf(item.state),'ask')
    }
  }
  async createFor(memberId:string,purpose:string,spaceId='lobby'):Promise<any> {
    requireDesktopCapability(this.deps.transport,'create')
    if(!this.deps.runtime.connected) throw new CoreError('not_connected',409)
    const language=this.dispatch.ledger.language
    const labels=words(language)
    const job=Array.from(String(purpose??'').replace(/[\p{Cc}\p{Cf}]/gu,' ').trim()).slice(0,80).join('')||labels.dedicated
    let room=labels.lobby
    try { room=this.dispatch.ledger.space(spaceId).title??room } catch {}
    const custom=this.dispatch.ledger.customization
    const title=hubSessionTitle(room,job,custom?.value('newSessionTitleTemplate'),language)
    const made=await this.deps.transport.create(title,language)
    if(!validId(made.nativeId)) throw new CoreError('invalid_input',400)
    let permissionSet=false
    if(this.deps.transport.setPermission && (custom?.value('newDesktopPermission',{platform:this.deps.platform,member_id:memberId,space_id:spaceId})??'set')==='set'){
      try {
        await this.deps.transport.setPermission(made.nativeId)
        permissionSet=true
      } catch(error:any) {
        try { record(this.db,spaceId,'desktop.permission_setup_failed',memberId,{reason:typeof error?.message==='string'?error.message.slice(0,80):'control_failed'}) } catch {}
      }
    }
    const nativeId=made.nativeId
    const hash=this.#poolHash(nativeId), stamp=now()
    const key=randomUUID()
    this.db.prepare(`INSERT OR IGNORE INTO session_pool
      (session_key,member_id,platform,session_hash,session_ref,cwd,origin,title,created_at,last_used,external_state,access,revision,domain,purpose)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,'desktop',?)`).run(
        key,memberId,this.deps.platform,hash,nativeId,made.workspace??join(this.deps.dataDir,'desktop',this.deps.platform),'hub',
        title,made.createdAt??stamp,stamp,'idle','granted',job)
    if(permissionSet) try { record(this.db,spaceId,'desktop.new_session_permission',memberId,{set:'request_review'}) } catch {}
    return this.db.prepare("SELECT * FROM session_pool WHERE platform=? AND session_hash=? AND domain='desktop'").get(this.deps.platform,hash)
  }
  async inspectTarget(row:any):Promise<string|null> {
    if(row.platform!==this.deps.platform||!this.deps.runtime.connected) return 'unavailable'
    const list=await this.deps.transport.inventory()
    const found=list.find((item:any)=>item.nativeId===row.session_ref)
    if(!found) return 'unavailable'
    const state=this.#stateOf(found.state)
    this.db.prepare('UPDATE session_pool SET external_state=? WHERE session_key=?').run(state,row.session_key)
    return state==='idle'?null:state
  }
  memberIdForNative(nativeId:string):string|null {
    return this.db.prepare("SELECT member_id FROM session_pool WHERE platform=? AND session_ref=? AND domain='desktop'").get(this.deps.platform,nativeId)?.member_id??null
  }
}
