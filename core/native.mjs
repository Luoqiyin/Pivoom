import { ANTIGRAVITY_DESKTOP_LIMITS } from './session-contracts.mts'
import { words } from './language.mts'
import { instructions } from './member-instructions.mts'
import { cliProvider } from './platform-registry.mts'
import { ProcessWriter } from './process-writer.mts'
import { ProcessFeed } from './process-feed.mts'
import { SharedApprovals } from './shared-approvals.mts'
import { browsed, again,continuation,recallId } from './recall.mjs'
import { handing } from './handover.mts'
import { marking } from './marking.mts'
import { awakeTimeout } from './awake.mjs'
import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { createAdapter } from './adapters.mjs'
import { choiceFor, observedBy } from './model-runtime.mts'
import { tiers, decide } from './permissions.mjs'
import { Turns, managed } from './turns.mjs'
import { approvalLabel, cleanText, outward, publicReply, Replay, TurnStream } from './projection.mjs'
import { checkScope, classify, scopeFields } from './allowed.mts'
import { atomic, CoreError, digest, record, validId } from './storage.mts'

const forbidden = () => new CoreError('forbidden', 403)
const conflict = () => new CoreError('not_active', 409)
const cancelled = 'cancelled'
const desktopSleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
function desktopCardTool(card) {
  if (card.tool === 'run_command') return { kind:'execute', title:card.title, rawInput:{} }
  return { kind:'other', title:card.title, rawInput:{} }
}
function desktopTrace(event) {
  const path=process.env.PIVOOM_ANTIGRAVITY_SEND_TRACE?.trim()
  if(!path) return
  try { appendFileSync(path,JSON.stringify({at:new Date().toISOString(),...event})+'\n','utf8') } catch {}
}

export class NativeSession {
  #client
  #active
  /** Active pool carrier. CLI uses its own client; desktop delegates one attempt through SurfaceSessions. */
  carrier = null
  #permissions = new Map()
  #seen = new Set()
  #phase = 'loading'
  #replay
  #cancel = 'DOCUMENTED'
  #closed = false
  #installError
  #connection
  #failure
  #problemAt
  #expiry
  #writerTimer
  #restingImages=null
  #writerClosing
  #writerRetry=0
  #writerConflictAt=0
  #occupied=null
  #reloadPending = false
  #retried = false
  // A platform that hangs while it opens a session must not look busy forever.
  static loadLimit = 60000
  // A session held elsewhere for this long is worth telling the user: only closing it there helps.
  static occupiedAfter = 10000

  constructor(ledger, config, changed, notify, factory = createAdapter, lifecycle = {}) {
    this.binding = Object.freeze({ platform: 'agy', ...config, [managed]:!!lifecycle.resolve })
    this.turns = new Turns(ledger, this.binding)
    this.turns.recoverInterrupted()
    this.lifecycle=lifecycle
    this.deferred=!!lifecycle.allocate
    try { this.turns.install(lifecycle.save, !!lifecycle.switching) }
    catch (err) {
      if (!(err instanceof CoreError) ||
          !['expired','invalid_binding','binding_conflict','not_found'].includes(err.message)) throw err
      this.#installError = err.message === 'not_found' ? 'invalid_binding' : err.message
      this.#phase = 'unavailable'
    }
    this.changed = () => {
      if (this.#closed || !validId(this.binding.space_id)) return
      try { changed(ledger.space(this.binding.space_id), 'native') }
      catch (err) { if (!(err instanceof CoreError && err.status === 404)) throw err }
    }
    // Something said or done by a turn at work. Only the page that shows it cares.
    this.stepped = () => { if (!this.#closed) changed(ledger.space(this.binding.space_id), 'process') }
    this.notify = notify
    this.factory = factory
    if (this.#installError) this.problemSince()
    if (!this.#installError) this.#watchExpiry()
  }

  #watchExpiry() {
    clearTimeout(this.#expiry)
    const expiry = () => {
      const remaining = Date.parse(this.binding.expires_at)-Date.now()
      if (remaining>0) this.#expiry=setTimeout(expiry,Math.min(remaining,2147483647)).unref()
      else {
        this.problemSince()
        this.#clearPermissions()
        this.changed()
      }
    }
    expiry()
  }

  async renew(expires_at) {
    this.binding=this.turns.binding=Object.freeze({...this.binding,expires_at})
    this.#problemAt=undefined
    this.#watchExpiry()
    if (this.#installError==='expired') {
      this.#installError=null
      this.#phase='loading'
      await this.start()
    } else if (this.#phase==='unavailable' && !this.#installError && !this.#active) {
      await this.#reopen()
    }
    this.changed()
  }

  async start() {
    if (this.#installError || this.#closed) return
    if (this.deferred) return
    this.#problemAt=undefined
    this.#reloadPending = false
    this.catalogHash=this.checkedBatch=null
    this.stale=false
    this.memoryOpened=false
    const connection = this.#connection = Symbol()
    const current = () => !this.#closed && connection === this.#connection
    const pending = this.turns.pending()
    if (pending) {
      let target
      try { target=this.turns.ledger.dispatch?.interruptedSession(pending) }
      catch {
        this.#phase='unknown'
        this.waitReason='session_unavailable'
        this.changed()
        return
      }
      if(target?.domain==='desktop'){
        this.#phase='unknown'
        this.changed()
        return
      }
      pending.wire=recallId(this.turns.db,pending.attempt_id)
      pending.images=pending.wire?[]:this.turns.ledger.files.imageHashes(pending.attempt_id)
    }
    if (!pending && !this.lifecycle.allocate && this.turns.ledger.book?.leaving?.(this.binding)) {
      // The place no longer works in this session's folder. The next task moves the member first, so nothing is opened.
      this.#phase='ready'
      this.stale=true
      this.changed()
      return
    }
    this.#replay = new Replay(pending,this.turns.ledger.language)
    let desktopOffer=this.lifecycle.allocate?this.turns.ledger.book?.desktopIntent?.(this.binding):null
    if(desktopOffer?.pendingNew){
      try {
        const made=await this.turns.ledger.dispatch?.desktops.get(this.binding.platform)?.members.createFor(this.binding.member_id,desktopOffer.purpose??'session.new_desktop',this.binding.space_id)
        if(!current()) return
        if(!made) throw Error('desktop_off')
        this.turns.db.prepare("UPDATE session_choices SET target=?,domain='desktop' WHERE space_id=? AND member_id=? AND target IS NULL AND domain='desktop' AND state='ready'")
          .run(made.session_key,this.binding.space_id,this.binding.member_id)
        desktopOffer=made
      } catch {
        if(current()){ this.#phase='unavailable'; this.#failure='desktop_off'; this.problemSince(); this.changed() }
        return
      }
    }
    if(desktopOffer){
      if(!current()) return
      this.deferred=false
      this.carrier=Object.freeze({domain:'desktop',platform:desktopOffer.platform,sessionKey:desktopOffer.session_key,nativeId:desktopOffer.session_ref,imageInput:'image_unknown'})
      this.#problemAt=undefined
      this.#phase='ready'
      this.changed()
      return
    }
    try {
      if (this.lifecycle.resolve && !this.lifecycle.staged) {
        const executable=this.lifecycle.resolve(this.binding)
        if (!executable) {
          this.#askWhere()
          throw Error('platform_unavailable')
        }
        this.binding=this.turns.binding=Object.freeze({...this.binding,executable})
      }
      if (this.lifecycle.allocate) {
        const allocated=await this.lifecycle.allocate(this.binding)
        if (!current()) return
        const next=Object.freeze({...allocated,expires_at:this.binding.expires_at})
        this.turns.materialize(next,db=>this.lifecycle.persist(db,next))
        this.binding=next
        this.lifecycle.allocate=null
      }
      const tier = this.turns.check().tier
    if (this.binding.user_session && !this.turns.ledger.book.userSessionAllowed(this.turns.ledger.book.current(this.binding),this.binding)) throw Error('access_revoked')
      const callbacks = {
        tier,
        limitsChanged: () => {
          if(current() && this.binding.platform==='claude')void this.turns.ledger.preferences?.refresh('claude',this.binding.executable,true)
        },
        canLoad: () => current() && !this.#reloadPending && this.turns.check().tier === tier,
        modeChanged: () => { if (current() && !this.#replay) this.changed() },
        permissionHook: (id,waiting,end) => { if (current()) this.#hook(id,waiting,end) },
        update: update => { if (current()) this.#update(update) },
        recovered: (id,text,status) => {
          if (!current() || this.#phase !== 'loading' || !pending || id !== (pending.wire??pending.attempt_id) ||
              digest(text) !== pending.prompt_hash || this.turns.pending()?.attempt_id !== pending.attempt_id) return
          id=pending.attempt_id
          this.turns.check()
          if (status === 'interrupted' && pending.control) this.turns.state(id,'stopped',{ reason:'cancelled' })
          // Out of quota: the request stays, and goes on once the platform takes it again.
          if (status === 'failed' && pending.reason !== 'usage_limit') this.turns.state(id,'ended_without_reply',{ reason:'platform_failed' })
        },
        evidence: (id, event, ref, status) => {
          if (!current() || this.#active?.turn.attempt_id !== id) return
          record(this.turns.db,this.binding.space_id,'native.' + event,id,{
            platform:this.binding.platform, ref_hash:digest(ref), status,
          })
          if (event === 'started' && !this.turns.get(id).reply_message_id) {
            this.#active.turn.state = 'running'
            this.turns.state(id,'running')
          }
          this.changed()
        },
        approvalBlocked: id => { if (current()) this.#approvalBlocked(id) },
        permission: params => current() ? this.#permission(params) : null,
        lost: () => { if (current()) this.#lost() },
        away: on => { if (current()) this.#away(on) },
        readMessage: (attempt, id) => {
          if (!current() || this.#active?.turn.attempt_id !== attempt || this.#active.mixed) throw forbidden()
          const b = this.turns.check()
          if (b.paused_by || !validId(id) || !this.turns.db.prepare(`SELECT 1 FROM deliveries d JOIN readers r
            USING(space_id,message_id,member_id) WHERE d.attempt_id=? AND d.message_id=? AND d.member_id=?
            AND d.space_id=? AND d.binding_rev=? AND d.policy_rev=?`)
            .get(attempt,id,b.member_id,b.space_id,b.binding_rev,b.policy_rev)) throw forbidden()
          const message = this.turns.ledger.message(b.space_id,id,b.member_id)
          if (!message) throw forbidden()
          record(this.turns.db,b.space_id,'inbox.read',attempt,{ message_id:id })
          return { message_id:id, body:message.body }
        },
        // Only a trusted, session-bound tool bridge may report an explicit public answer.
        groupReply: (attempt, text) => {
          if (!current()) throw forbidden()
          this.#groupReply(attempt, text)
        },
      }
      if (this.lifecycle.staged) {
        const {client,hooks}=this.lifecycle.staged
        Object.assign(hooks,callbacks)
        this.#client=client
        this.lifecycle.staged=null
      } else {
        const config=this.binding.platform==='claude' ? {...this.binding,
          initialTitle:this.turns.ledger.book?.current(this.binding)?.title??words(this.turns.ledger.language).app} : this.binding
        this.#client = this.factory(config,callbacks)
        let timer
        const limit = new Promise((_,reject)=>{
          timer=awakeTimeout(()=>reject(Error('load_timeout')),NativeSession.loadLimit)
        })
        try { await Promise.race([this.#client.load(tier),limit]) } finally { timer() }
      }
      if (!current() || this.#phase !== 'loading') return
      const actual = this.#client.nativePermissions
      if (cliProvider(this.binding.platform)?.verifyTier && (actual?.status !== 'verified' || actual.applied_tier !== tier)) {
        throw Error('native_permission_mismatch')
      }
      if (this.binding.choice_reason && cliProvider(this.binding.platform)?.requireAskFirst &&
          (actual?.status!=='reported' || actual.asks!=='always')) throw Error('native_permission_mismatch')
      const recovered = this.#replay.final()
      if (pending && recovered && pending.control !== 'stop_now') {
        this.turns.finish(pending.attempt_id, recovered, 'session.load')
      }
      this.replayed=pending?.attempt_id
      this.#phase = this.turns.pending() ? 'unknown' : 'ready'
      if (pending && this.#phase==='unknown' && cliProvider(this.binding.platform)?.live) this.turns.db.prepare("UPDATE native_turns SET reason='conversation_unclear' WHERE attempt_id=? AND state='unknown_outcome'").run(pending.attempt_id)
      if (this.#client.away) this.#away(true)
      this.#retried = false
      this.#writerConflictAt=this.#writerRetry=0
      this.#occupied=null
      this.#releaseWhenIdle()
    } catch (err) {
      if (current() && this.#client?.releaseWriterWhenIdle && err.message==='thread_writer_busy' && !pending) {
        // No prompt or queue mutation occurred. Keep the local delivery and
        // retry acquisition only when the dispatcher has work for this route.
        this.#writerConflictAt=Date.now()
        this.#writerRetry=Math.min(15000,this.#writerRetry*2||1500)
        this.retryAt=this.#writerConflictAt+this.#writerRetry
        const ref=this.binding.session_ref
        const ours=this.turns.ledger.dispatch?.sharesWriter(this)
        if(ours && !this.#queued()){
          // The same member is at work in it somewhere else and nothing waits here: at rest, like after letting go.
          this.#occupied=null
          this.#writerConflictAt=this.#writerRetry=this.retryAt=0
          this.waitReason=null
          this.#dropWriter()
          this.#phase='ready'
          this.changed()
          return
        }
        this.waitReason=ours?'busy':'open_elsewhere'
        if(ours || !this.#queued())this.#occupied=null
        else if(this.#occupied?.ref!==ref)this.#occupied={ref,since:this.#writerConflictAt}
        this.deferred=true
        this.#dropWriter()
        this.changed()
        return
      }
      if (current() && ((this.lifecycle.allocate && err.message==='busy') ||
          (this.binding.user_session && ['thread_not_exclusive','occupied_queue'].includes(err.message)))) {
        // No prompt has been sent. Keep the delivery durable and retry only the load.
        this.retryAt=Date.now()+500
        this.waitReason='busy'
        this.deferred=true
        return
      }
      if (current() && this.lifecycle.allocate && String(err?.message).startsWith('folder_')) {
        // The project folder chosen here cannot be used. Nothing was opened or sent; it goes on once that changes.
        this.retryAt=Date.now()+15000
        this.waitReason='folder_unavailable'
        this.deferred=true
        return
      }
      if (current() && this.lifecycle.allocate && ['conversation_needed','desktop_off'].includes(err?.message)) {
        // Only the person can open a conversation there. What waits goes out once there is one.
        this.retryAt=Date.now()+5000
        this.waitReason=err.message
        this.deferred=true
        return
      }
      const hung = current() && err?.message === 'load_timeout'
      if (hung && !this.#retried) {
        this.#retried = true
        void this.#reopen()
      } else if (current()) {
        if (hung) {
          this.#retried = false
          this.#connection = this.#replay = null
          void Promise.resolve(this.#client.close()).catch(()=>{})
        } else if(this.#client?.releaseWriterWhenIdle && !this.#client.writerActive) {
          // A resume that failed permission verification may already hold the lock.
          this.#dropWriter()
        }
        this.#phase = 'unavailable'
        this.problemSince()
        this.#failure = ['native_permission_mismatch','platform_unavailable'].includes(err?.message) ? err.message : 'load_failed'
        if (!current()) this.changed()
      }
    } finally {
      if (current()) {
        this.#replay = null
        this.#applyWhenIdle()
        this.changed()
      }
    }
  }

  /** The platform's session is not there to be spoken to, and nobody but the person can bring it back. What waits keeps waiting. */
  #away(on) {
    if (on && this.#phase==='ready' && !this.#active) {
      this.#phase='unavailable'
      this.#failure='conversation_away'
      this.#problemAt=undefined
      this.problemSince()
    } else if (!on && this.#phase==='unavailable' && this.#failure==='conversation_away') {
      this.#phase='ready'
      this.#problemAt=undefined
    } else return
    this.changed()
  }
  get away() { return this.#phase==='unavailable' && this.#failure==='conversation_away' }
  /** Another session of the same platform is there: the next message goes to that one. */
  moveOn() {
    if (this.#closed || !this.away || this.preparing || this.turns.pending() || !this.turns.ledger.book?.startOver(this.binding)) return
    this.#away(false)
  }

  #queued() {
    return this.turns.ledger.db.prepare(`SELECT message_id FROM deliveries WHERE space_id=? AND member_id=? AND state='queued'
      AND wake IS NOT NULL AND batch IS NOT NULL ORDER BY rowid LIMIT 1`).get(this.binding.space_id,this.binding.member_id)?.message_id
  }

  /** What the user is told while another program keeps the session this member needs. It goes once the session opens. */
  #occupiedNotice() {
    const held=this.#occupied
    if(this.#closed || !held || held.ref!==this.binding.session_ref || Date.now()-held.since<NativeSession.occupiedAfter)return []
    const message_id=this.#queued()
    if(!message_id)return []
    const {space_id,member_id,platform}=this.binding
    return [{item_id:JSON.stringify(['occupied',space_id,member_id,held.since]),kind:'native_wait',reason:'open_elsewhere',platform,
      session_title:this.turns.ledger.book?.current(this.binding)?.title??null,
      space_id,member_id,attempt_id:null,message_id,created_at:new Date(held.since).toISOString()}]
  }

  get writerState() {
    if(this.#writerConflictAt && Date.now()-this.#writerConflictAt<15000)return 'occupied'
    return this.#connection && this.#client?.releaseWriterWhenIdle && this.#phase==='ready' ? 'owned' : 'unchecked'
  }

  #dropWriter() {
    clearTimeout(this.#writerTimer)
    const client=this.#client
    // The last word on images is still the best known while nobody holds the session. A delivery asks again first.
    this.#restingImages=client.imageSupport==null?null:client.imageSupport?'supported':client.imageSupportSource==='model'?'image_model_unsupported':'image_transport_unsupported'
    this.#client=this.#connection=this.#replay=null
    this.stale=true
    this.checkedBatch=null
    const closing=this.#writerClosing=Promise.resolve(client.close()).catch(()=>{}).finally(()=>{ if(this.#writerClosing===closing)this.#writerClosing=null })
  }

  /** Whether this place has the platform's session open, or is still letting go of it. */
  get holdsWriter() { return !!(this.#writerClosing || this.#client?.releaseWriterWhenIdle) }

  #releaseWhenIdle() {
    clearTimeout(this.#writerTimer)
    if(!this.#client?.releaseWriterWhenIdle || this.#closed || this.#phase!=='ready')return
    const client=this.#client
    this.#writerTimer=setTimeout(()=>{
      if(this.#closed||this.#client!==client||this.#phase!=='ready'||this.#active||this.turns.pending())return
      // Only pool-backed sessions have a reload gate before the next claim.
      const book=this.turns.ledger.book
      if(!book?.current(this.binding))return
      if(client.writerActive||this.preparing||this.held)return this.#releaseWhenIdle()
      this.#dropWriter()
      this.changed()
    },2000)
    this.#writerTimer.unref()
  }

  #applyWhenIdle() {
    if (this.#reloadPending && !this.#closed && !this.#active && this.#phase !== 'loading' && !this.turns.pending()) {
      void this.#reopen()
    }
  }

  async #reopen(waitForLoad=false) {
    // Fence old callbacks and stop dispatch before the first await. start()
    // reads the latest committed tier, including changes made while closing.
    this.#connection = null
    this.#clearPermissions()
    this.#phase = 'loading'
    this.changed()
    try {
      if(this.#writerClosing)await this.#writerClosing
      await this.#client?.close()
      if (this.#closed) return
      this.#client = null
      this.turns.check()
      if (waitForLoad) await this.start()
      else void this.start()
    } catch {
      this.#phase = 'unavailable'
      this.#failure = 'load_failed'
      this.changed()
    }
  }

  // An update may have moved the program. The shell looks for it a few times and says where it is.
  #askWhere() { this.notify({ type:'platform.missing', platform:this.binding.platform }) }

  /** The programs' places were read again. A member that lacked its program is opened if it is there now; one that is well is left alone. */
  foundAgain() {
    if (this.#closed || this.#phase!=='unavailable' || this.#failure!=='platform_unavailable') return
    let found
    try { found=this.lifecycle.resolve?.(this.binding) } catch { found=null }
    if (found) void this.#reopen()
    else this.#askWhere()
  }

  async retarget(target) {
    if (this.#closed || this.running || this.status!=='ready' || this.turns.pending()) throw conflict()
    this.carrier=null
    const binding=Object.freeze({...this.binding,...target,binding_rev:this.binding.binding_rev+1})
    const turns=new Turns(this.turns.ledger,binding)
    turns.install(db=>this.lifecycle.persist(db,binding),true)
    this.turns=turns
    this.binding=binding
    this.catalogHash=null
    this.#watchExpiry()
    await this.#reopen(true)
  }

  async restorePending(turn,target,imageInput) {
    if(this.#closed || this.running || this.#installError || this.turns.pending()?.attempt_id!==turn.attempt_id)throw conflict()
    this.deferred=false
    if(target?.domain==='desktop'){
      this.carrier=Object.freeze({domain:'desktop',platform:target.platform,sessionKey:target.session_key,nativeId:target.session_ref,imageInput})
      this.#phase='ready'
    } else {
      if(this.lifecycle.allocate || this.carrier)throw conflict()
      // A lost connection may still have a complete answer in its session.
      if(!this.#connection || this.#phase!=='unknown' || this.replayed!==turn.attempt_id || this.#reloadPending)
        await this.#reopen(true)
      if(this.#client?.writerActive)throw Error('busy')
    }
  }

  async reload() {
    if (this.#closed || this.running || this.status!=='ready' || this.turns.pending()) throw conflict()
    await this.#reopen(true)
  }

  activate() {
    if (!this.deferred) return
    this.deferred=false
    this.waitReason=null
    this.retryAt=0
    if(this.#writerConflictAt && this.turns.ledger.book?.current(this.binding) && !this.turns.pending()){
      // Re-evaluate current selection, lock and revocation before retrying.
      // A changed assignment must not wait on the previous thread.
      this.#phase='ready'
      this.stale=true
      this.changed()
    } else if (this.#client) void this.#reopen()
    else void this.start()
  }

  #status() {
    const unavailable = reason => ({ state: 'unavailable', reason, tier: null })
    if (this.#installError) return unavailable(this.#installError)
    if (Date.parse(this.binding.expires_at) <= Date.now()) return unavailable('expired')
    let current
    try { current = this.turns.check() } catch { return unavailable('invalid_binding') }
    if (this.carrier?.domain==='desktop') {
      if (!this.#desktop()?.runtime?.connected) return { ...unavailable('desktop_off'), tier: current.tier }
      return { state:this.held?'loading':this.#active?'busy':'ready', reason:null, tier:current.tier }
    }
    if (current.paused_by && !this.#active && this.turns.pending()) return {state:'paused',reason:null,tier:current.tier}
    if (this.#phase === 'unavailable') return { ...unavailable(this.#failure ?? 'connection_lost'), tier: current.tier }
    const busy=this.#active || (this.#phase==='ready' && this.#client?.writerActive)
    const state = this.held ? 'loading' : busy ? 'busy' : this.#phase === 'ready' && current.paused_by ? 'paused' : this.#phase
    // Only cut short for want of quota: it goes on by itself, there is nothing to look into.
    const pending = state === 'unknown' ? this.turns.pending() : null
    return { state, reason: pending?.reason === 'usage_limit' && pending.auto_resume_count < 2 ? 'usage_limit' : null, tier: current.tier }
  }

  get running() { return !!this.#active }
  get status() { return this.#status().state }
  get carrierSessionKey() { return this.carrier?.domain==='desktop' ? this.carrier.sessionKey : null }

  #desktop() { return this.turns.ledger.dispatch?.desktops.get(this.carrier?.platform) }

  useDesktop(row,imageInput) {
    if (this.#closed || this.#active || this.turns.pending()) throw new CoreError('member_busy',409)
    this.turns.ledger.dispatch.allowed.enter({...this.binding,cwd:row.cwd,platform:row.platform})
    this.carrier = Object.freeze({domain:'desktop',platform:row.platform,sessionKey:row.session_key,nativeId:row.session_ref,imageInput})
    this.changed()
  }

  clearDesktop() {
    if (this.#active) throw new CoreError('member_busy',409)
    if (!this.carrier) return
    this.turns.ledger.dispatch.allowed.enter(this.binding)
    this.carrier = null
    this.changed()
  }

  problemSince() {
    return this.#problemAt ??= new Date().toISOString()
  }

  approvals() {
    const {space_id,member_id}=this.binding
    if (this.carrier?.domain==='desktop') {
      const meta=this.#active?.desktop
      if(meta?.shared && !this.#closed && this.#desktop()?.runtime.connected){
        const cards=meta.shared.cards()
        if(cards.length)return cards
      }
      const notice=meta?.notice
      if (notice && !this.#closed && this.#desktop()?.runtime.connected) return [notice]
      return this.#desktopApprovals()
    }
    return [...this.#occupiedNotice(),...this.#permissions.values().map(p=>({item_id:p.item_id,kind:'approval',
      reason:'permission_requested',space_id,member_id,attempt_id:p.id,
      message_id:this.turns.get(p.id).message_id,created_at:p.created_at}))]
  }

  // Never mix platform-only notices with the cards that can be answered.
  #refreshNativeWait(desktop,meta,turn) {
    let wait
    try {
      if (desktop.runtime.connected && !meta.shared?.cards().length) wait=desktop.transport.nativeWait?.(meta.requestId)
    } catch { /* a failed observation has no bearing on the send */ }
    const valid=wait?.clientRequestId===meta.requestId && wait.nativeId===this.carrier.nativeId &&
      (wait.kind==='approval'||wait.kind==='question'||wait.kind==='first_message')
    const reason=valid?wait.kind:undefined
    if (meta.notice?.reason===reason) return
    meta.notice=valid?{
      item_id:randomUUID(),kind:'native_wait',platform:this.carrier.platform,reason,
      space_id:this.binding.space_id,member_id:this.binding.member_id,
      attempt_id:meta.attemptId,message_id:turn.message_id,created_at:new Date().toISOString(),
    }:null
    this.changed()
  }

  #desktopApprovals() {
    const stream=this.#active, meta=stream?.desktop
    const desktop=this.#desktop()
    if (!meta || !desktop?.runtime?.connected || desktop.transport.nativeApprovalPolicy!=='managed' || !desktop.surface) return []
    let cards=[]
    try { cards=desktop.surface.listApprovals({platform:this.carrier.platform,surface:'desktop'}).approvals } catch { return [] }
    const turn=this.turns.get(stream.turn.attempt_id)
    return cards.filter(card=>card.clientRequestId===meta.requestId).map(card=>({
      ...card,space_id:this.binding.space_id,member_id:this.binding.member_id,
      attempt_id:stream.turn.attempt_id,message_id:turn?.message_id??null,
    }))
  }

  #desktopGrant(itemId) {
    const op=this.#desktop()?.surface?.memberOperation?.(itemId)
    if(!op)return null
    const row=this.turns.ledger.book.get(this.carrier.sessionKey)
    return classify({...this.binding,cwd:row?.cwd,platform:this.carrier.platform},{kind:'execute',...op})
  }

  async #runDesktop(stream,prompt,images=[]) {
    const id=stream.turn.attempt_id
    const desktop=this.#desktop()
    const meta=stream.desktop={ attemptId:id,requestId:randomUUID(),processed:new Set(),seenCards:new Set(),publishedCards:new Set() }
    try {
      this.turns.check()
      if (!desktop?.runtime?.connected) throw Error('desktop_off')
      this.turns.state(id,'running')
      const b=this.turns.check(), turn=this.turns.get(id)
      desktopTrace({event:'member_carrier_desktop',memberId:b.member_id,attemptId:id,requestId:meta.requestId,sessionKey:this.carrier.sessionKey})
      if(desktop.transport.nativeApprovalPolicy==='shared'){
        const row=this.turns.db.prepare("SELECT cwd FROM session_pool WHERE session_key=? AND platform=? AND session_ref=? AND domain='desktop'")
          .get(this.carrier.sessionKey,this.carrier.platform,this.carrier.nativeId)
        meta.shared=new SharedApprovals(desktop.transport,{
          requestId:meta.requestId,nativeId:this.carrier.nativeId,platform:this.carrier.platform,cwd:row?.cwd,
          attemptId:id,messageId:turn.message_id,spaceId:b.space_id,memberId:b.member_id,bindingRev:b.binding_rev,policyRev:b.policy_rev,
          notify:this.notify,changed:this.changed,allowed:this.turns.ledger.dispatch.allowed,
          current:()=>{
            if(this.#closed||this.#active!==stream||!desktop.runtime.connected||stream.mixed)return null
            try{
              const current=this.turns.check()
              if(current.paused_by||this.turns.get(id).control==='stop_now')return null
              return current.tier
            }catch{return null}
          },
          accepted:(automatic,tier,allow,itemId,allowed_id)=>{
            if(this.#closed)return
            record(this.turns.db,b.space_id,automatic?'permission.automatic':'permission.decided',id,{
              tier,decision:allow?'allow':'reject',allow,member_id:b.member_id,binding_rev:b.binding_rev,
              policy_rev:b.policy_rev,call_hash:digest(itemId),...(allowed_id?{allowed_id}:{}),
            })
          },
        })
      }
      let settled=false,result=null,failure=null
      const owner={platform:this.carrier.platform,member_id:b.member_id,space_id:b.space_id}, choice=choiceFor(owner)
      const sending=desktop.transport.send({nativeId:this.carrier.nativeId,clientRequestId:meta.requestId,text:prompt,
        ...(choice?.model||choice?.effort?{choice:{model:choice.model,effort:choice.effort,provider:choice.provider}}:{}),...(images.length?{images}:{}),language:this.turns.ledger.language,
        memberOrigin:{attemptId:id,messageId:turn.message_id,spaceId:b.space_id,memberId:b.member_id,bindingRev:b.binding_rev,policyRev:b.policy_rev},
      }).then(value=>{result=value},error=>{failure=error}).finally(()=>{settled=true})
      if(desktop.transport.process) meta.process=new ProcessWriter(this.turns.db,id,this.turns.ledger.language,this.stepped)
      const look=(last)=>{
        // What is shown of the work has no bearing on the work.
        try { const items=desktop.transport.process(this.carrier.nativeId,meta.requestId,last); if(items) meta.process.write(items) } catch {}
      }
      let nextLook=0
      // A read-only query may scan the platform's live session list.
      let nextWaitCheck=0
      while(!settled&&!this.#closed&&this.#active===stream){
        if(meta.process&&performance.now()>=nextLook){ look(false); nextLook=performance.now()+300 }
        if(meta.shared || desktop.transport.nativeApprovalPolicy==='notify_only'){
          meta.shared?.sync()
          if(!desktop.runtime.connected || performance.now()>=nextWaitCheck){
            this.#refreshNativeWait(desktop,meta,turn)
            nextWaitCheck=performance.now()+250
          }
        } else if(desktop.runtime.connected){
          let current=null
          try { current=this.turns.check() } catch {}
          if(current) for(const card of this.#desktopApprovals()){
            if(meta.processed.has(card.item_id)) continue
            const policy=decide(current.tier,b.cwd,desktopCardTool(card))
            const grant=policy==='ask'?this.#desktopGrant(card.item_id):null
            const allowed_id=this.turns.ledger.dispatch.allowed.match(grant)
            const decision=allowed_id?'allow':policy
            if(!meta.seenCards.has(card.item_id)){
              meta.seenCards.add(card.item_id)
              desktopTrace({event:'member_card_seen',memberId:b.member_id,attemptId:id,itemId:card.item_id,tier:current.tier,tool:card.tool,decision})
            }
            if(decision==='ask'){
              if(!meta.publishedCards.has(card.item_id)&&desktop.surface.publishApprovalForShell(card.item_id,scopeFields(grant))){
                meta.grants??=new Map()
                meta.grants.set(card.item_id,{tier:current.tier,grant})
                meta.publishedCards.add(card.item_id)
                desktopTrace({event:'member_shell_permission',memberId:b.member_id,attemptId:id,itemId:card.item_id,tier:current.tier,tool:card.tool})
              }
              continue
            }
            meta.processed.add(card.item_id)
            try {
              const answered=await desktop.surface.answerApproval({platform:this.carrier.platform,surface:'desktop'},{itemId:card.item_id,answer:decision==='allow'?'allow':'deny'})
              if(answered.approval.state==='answered'){
                atomic(this.turns.db,()=>{
                  record(this.turns.db,b.space_id,'permission.automatic',id,{tier:current.tier,decision,member_id:b.member_id,binding_rev:b.binding_rev,item_id:card.item_id,...(allowed_id?{allowed_id}:{})})
                  this.turns.bump()
                })
                this.changed()
              }
            } catch {}
          }
        }
        await desktopSleep(desktop.members?.pollMs??desktop.pollMs??20)
      }
      await sending
      for(const note of stream.steering) await note
      if(this.#closed||this.#active!==stream) return
      if(meta.process) look(true)
      if(failure) throw failure
      desktopTrace({event:'member_surface_result',memberId:b.member_id,attemptId:id,requestId:meta.requestId,state:result?.state??null,reason:result?.reason??null})
      if(result?.used) observedBy(owner,result.used,'desktop')
      const latest=this.turns.get(id)
      if(!latest||latest.reply_message_id) return
      if(result?.state==='replied'&&typeof result.replyText==='string'){
        const answer=outward(result.replyText,id,true,this.turns.ledger.language)
        // A desktop conversation goes on after a lookup or a claim as a command line one does.
        stream.away=answer?.lookup?.browser!==undefined
        const pages=await browsed(this.turns,latest,answer)
        if(this.#closed||this.#active!==stream) return
        const next=answer?['claim','recall','select'].includes(answer.kind)&&continuation(this.turns,this.turns.get(id),answer,false,pages)
          ||marking(this.turns,this.turns.get(id),answer)||handing(this.turns,this.turns.get(id),answer)
          :result.replyText.trim()?again(this.turns,latest):undefined
        if(next){
          meta.shared?.close()
          const follow=this.#active=new TurnStream({...latest,prompt_hash:next.hash,images:[]},this.turns.ledger.language)
          this.changed()
          return await this.#runDesktop(follow,next.prompt)
        }
        if(answer){ this.turns.finish(id,answer,'session.prompt'); this.changed(); return }
        this.turns.state(id,...(result.replyText.trim()?['withheld',{reason:'invalid_answer'}]:['ended_without_reply',{reason:'no_outward_answer'}])); return
      }
      if(result?.state==='failed'&&result.reason==='usage_limit'&&latest.control!=='stop_now'){
        this.#uncertain(id,'usage_limit')
        this.turns.ledger.dispatch?.quotaSpent(this)
      } else if(result?.state==='failed') this.turns.state(id,'ended_without_reply',{reason:'platform_error'})
      else if(result?.state==='withheld') this.turns.state(id,'withheld',{reason:'mixed'})
      else this.turns.state(id,'unknown_outcome',{reason:'outcome_unconfirmed'})
      this.changed()
    } catch (error) {
      desktopTrace({event:'member_dispatch_error',memberId:this.binding.member_id,attemptId:id,error:typeof error?.message==='string'?error.message.slice(0,100):'unknown'})
      if(this.#active===stream&&!this.#closed) this.#uncertain(id)
    } finally {
      meta.shared?.close()
      meta.process?.close()
      if(this.#active===stream){ this.#active=null; this.changed() }
    }
  }

  member(space) {
    const { member_id, display_name, space_id, purpose, binding_rev, policy_rev } = this.binding
    if (space_id!==space) return null
    if (this.carrier?.domain==='desktop') {
      let conversationRef
      try { conversationRef=this.#desktop()?.surface?.conversationRefForNative(this.carrier.nativeId) } catch {}
      const result = {
        binding:{title:this.binding.verified?this.binding.title:display_name,purpose,exclusive:true,
          ...(conversationRef?{conversationRef}:{}),expires_at:this.binding.expires_at,binding_rev,verified:!!this.binding.verified},
        platform:this.carrier.platform,domain:'desktop',carrier:'desktop',member_id,display_name,space_id,purpose,binding_rev,policy_rev,
        ...(this.turns.ledger.preferences?.guard(this.carrier.platform)?.stopped && !this.#active?{session_wait:'quota_limit'}:{}),
        ...this.#status(),permission_scope:'platform_requests_only',native_permissions:null,tier_pending:false,
        steer:'UNKNOWN',cancel:'UNKNOWN',tools:null,...this.#leftRunning(this.#desktop()?.transport.background?.(this.carrier.nativeId)),
      }
      return this.turns.ledger.preferences?.decorate(result)??result
    }
    const result = {
      binding:{title:this.binding.verified?this.binding.title:display_name,purpose,exclusive:this.binding.exclusive,
        expires_at:this.binding.expires_at,binding_rev,verified:!!this.binding.verified},
      ...(this.turns.ledger.preferences?.guard(this.binding.platform)?.stopped && !this.#active
        ?{session_wait:'quota_limit'}:this.waitReason?{session_wait:this.waitReason}
        :this.#occupied?.ref===this.binding.session_ref?{session_wait:'open_elsewhere'}:{}),
      platform: this.binding.platform, permission_scope: 'platform_requests_only',
      native_permissions: this.#connection ? this.#client?.nativePermissions ?? null : null,
      tier_pending: !!cliProvider(this.binding.platform)?.verifyTier && (this.#reloadPending || this.#phase === 'loading'),
      member_id, display_name, space_id, purpose, binding_rev, policy_rev, ...this.#status(),
      steer: this.#client?.steer ? 'DOCUMENTED' : 'UNKNOWN',
      cancel: this.#cancel, tools: null, ...this.#leftRunning(this.#client?.background),
    }
    return this.turns.ledger.preferences?.decorate(result)??result
  }

  // Shown to the user as busy. The session can still take a turn, so what waits for it is not held back.
  #leftRunning(count) { return count && !this.#active ? {background_work:count} : {} }

  invalidateDesktopImages(platform,nativeId) {
    if(this.carrier?.platform!==platform || this.carrier.nativeId!==nativeId)return
    this.carrier=Object.freeze({...this.carrier,imageInput:'image_unknown'})
    this.changed()
  }

  get imageInput() {
    if (!['ready','busy','paused'].includes(this.status)) return 'image_unknown'
    const book=this.turns.ledger.book
    const choice=book?.choice(this.binding)
    if(choice && ['ready','active'].includes(choice.state)){
      const active=this.carrierSessionKey??book.current(this.binding)?.session_key
      if(!choice.target || choice.target!==active)return 'image_unknown'
    } else if(this.carrierSessionKey && !this.running)return 'image_unknown'
    if(!this.#client && this.stale && this.#restingImages && this.carrier?.domain!=='desktop') return this.#restingImages
    return this.deliveryImageInput
  }

  // Recovery has already checked and restored the original session. The previous outcome can still
  // be unknown and a later choice may point elsewhere. Neither describes this delivery's transport.
  get deliveryImageInput() {
    // The CLI stays alive while a desktop session is selected. Its capabilities do not apply there.
    if (this.carrier?.domain==='desktop') return this.carrier.imageInput??'image_transport_unsupported'
    if (!this.#connection || this.#client?.imageSupport==null) return 'image_unknown'
    if (this.#client.imageSupport===true) return 'supported'
    return this.#client.imageSupportSource==='model'?'image_model_unsupported':'image_transport_unsupported'
  }

  get deliveryImageLimits() {
    return this.carrier?.domain==='desktop' && this.carrier.platform==='agy' ? ANTIGRAVITY_DESKTOP_LIMITS : undefined
  }

  get imageSupport() {
    const input=this.imageInput
    return input==='image_unknown'?null:input==='supported'
  }

  // The turn that broke off was let go by the plan it belonged to: ready again, as when the user lets it go.
  released() {
    if(this.#phase!=='unknown' || this.#active || this.#installError || this.#closed || this.turns.pending())return
    void this.#reopen()
  }

  dispatch({ attempt, prompt, images=[] }) {
    if(this.#phase==='unknown')this.#phase='ready'
    this.waitReason=null
    const target=this.carrier&&this.turns.ledger.book.get(this.carrier.sessionKey)
    this.turns.ledger.dispatch?.allowed.enter(target?{...this.binding,cwd:target.cwd,platform:target.platform}:this.binding)
    attempt.images=images.map(i=>i.sha256)
    this.#active = new TurnStream(attempt,this.turns.ledger.language)
    this.changed()
    void this.#run(this.#active, prompt, images)
  }

  submit(space, input) {
    if (this.#installError) throw new CoreError('not_ready', 409)
    const { prompt, ...response } = this.turns.register(space, input, this.status)
    if (prompt) {
      this.dispatch({ attempt: this.turns.get(response.attempt.attempt_id), prompt })
    }
    return response
  }

  #update(update) {
    if (this.#closed) return
    if (this.#replay) return this.#replay.accept(update)
    const stream = this.#active
    if (!stream) return
    const id = stream.turn.attempt_id
    if (update.sessionUpdate==='tool_call') stream.usedTool=true
    stream.accept(update)
    // What is shown of the work has no bearing on the work.
    if (!stream.mixed) try { this.#follow(stream).update(update) } catch {}
    if (update.sessionUpdate === 'usage_update') {
      const usage = {}
      // A usage_update is a current context gauge, not cumulative billed tokens.
      for (const key of ['used', 'size']) if (Number.isSafeInteger(update[key]) && update[key]>=0) usage[key] = update[key]
      this.turns.db.prepare('UPDATE native_turns SET usage=? WHERE attempt_id=?').run(JSON.stringify(usage), id)
    }
    if (stream.mixed) {
      this.turns.db.prepare('UPDATE native_turns SET mixed=1 WHERE attempt_id=?').run(id)
      this.#clearPermissions()
    }
    if (stream.turn.state === 'submitted' && ['agent_message_chunk','agent_thought_chunk','tool_call']
      .includes(update.sessionUpdate)) {
      stream.turn.state = 'running'
      if (!this.turns.get(id).reply_message_id) this.turns.state(id, 'running')
      this.changed()
    }
  }

  #follow(stream) {
    return stream.feed??=new ProcessFeed(new ProcessWriter(this.turns.db,stream.turn.attempt_id,this.turns.ledger.language,this.stepped))
  }

  #groupReply(id, text) {
    const turn = this.turns.get(id)
    const answer = publicReply(text,this.turns.ledger.language)
    if (!turn || !answer || this.#closed || turn.binding_rev !== this.binding.binding_rev ||
        (this.#active?.turn.attempt_id !== id && turn.state !== 'withheld')) throw forbidden()
    this.turns.finish(id, answer, 'group_tool')
    this.changed()
  }

  async #run(stream, prompt, images, wire, draft) {
    const id = stream.turn.attempt_id
    const costs=this.turns.ledger.claims?.costs
    costs?.begin(id,wire)
    if (this.carrier?.domain==='desktop') { await this.#runDesktop(stream,prompt,images); return }
    try {
      this.turns.check()
      if (this.binding.user_session && !this.turns.ledger.book.userSessionAllowed(this.turns.ledger.book.current(this.binding),this.binding)) throw Error('access_revoked')
      this.checkedBatch=null
      this.turns.ledger.book?.writing(this)
      let result = await this.#client.prompt(prompt,id,images,wire)
      if(this.#closed || this.#active!==stream)return
      costs?.report(id,wire,result?.usage?.totalTokens)
      // agy can end the first RPC as soon as it accepts a second prompt.
      // Keep the original attempt and stream until every in-flight control settles.
      for (const pending of stream.steering) {
        const ack = await pending
        if (ack?.stopReason && result?.stopReason !== cancelled) result = ack
      }
      if (this.#active !== stream) return
      const turn = this.turns.get(id)
      if (turn.reply_message_id) return
      if (result?.stopReason === cancelled) {
        if (turn.control === 'stop_now') this.#cancel = 'DETECTED'
        this.turns.state(id, 'stopped', { reason: cancelled })
      } else if (result?.stopReason === 'not_sent') {
        // It surely never got there, so it waits for the conversation instead of counting as asked.
        if (turn.control === 'stop_now') this.turns.state(id, 'stopped', { reason: cancelled })
        else if (!this.turns.putBack(id)) this.turns.state(id, 'ended_without_reply', { reason: 'conversation_away' })
      } else if (['max_tokens','max_turn_requests','refusal','platform_failed'].includes(result?.stopReason)) {
        this.turns.state(id, 'ended_without_reply', { reason: result.stopReason })
      } else if (result?.stopReason === 'usage_limit' && turn.control !== 'stop_now') {
        // The turn is closed first: once the platform counts as spent, nobody can be sent to another session any more.
        this.#uncertain(id,'usage_limit')
        this.turns.ledger.dispatch?.quotaSpent(this)
      } else if (result?.stopReason !== 'end_turn') {
        this.#uncertain(id,['conversation_closed','conversation_quiet','conversation_unclear'].includes(result?.stopReason)?result.stopReason:undefined)
      } else if (turn.control === 'stop_now') {
        this.turns.state(id, 'withheld', { reason: 'completed_before_cancel' })
      } else {
        let answer = stream.final(!this.binding.user_session)
        if (draft && answer?.kind==='reply' && answer.reply===draft.reply) answer=draft
        if (answer && !draft && !this.#reloadPending) {
          const untouched=!wire&&result.noEffects===true&&!stream.usedTool
          const still=stream.untouched===true&&result.noEffects===true&&!stream.usedTool
          // A message that cannot be handed over is answered here rather than not at all.
          const stays=answer.kind==='select'&&!(result.noEffects===true&&!stream.usedTool&&(!wire||stream.untouched===true)&&this.turns.ledger.book?.handsOver(this.binding,turn.message_id))
          stream.away=answer.lookup?.browser!==undefined
          const pages=await browsed(this.turns,turn,answer)
          if (this.#closed || this.#active!==stream) return
          // Told to stop while a page was being read: the member has nothing running that could be cancelled.
          if (this.turns.get(id).control==='stop_now') return this.turns.state(id,'withheld',{reason:'completed_before_cancel'})
          const more=['claim','recall'].includes(answer.kind)||stays
          const left=more?undefined:marking(this.turns,this.turns.get(id),answer)??handing(this.turns,this.turns.get(id),answer)
          const next=more
            ? continuation(this.turns,this.turns.get(id),answer,untouched||still,pages)
            : left ?? this.turns.ledger.dispatch?.look.review(this.turns,turn,answer)
          if (next) {
            this.#clearPermissions()
            const follow=this.#active=new TurnStream({...turn,prompt_hash:next.hash,images:[]},this.turns.ledger.language)
            // Looking through the sessions touches nothing, so the message may still be handed over after it.
            follow.untouched=(untouched||still)&&(!!left||typeof answer.lookup?.sessions==='string')
            if (answer.kind==='claim') this.changed()
            return this.#run(follow,next.prompt,[],next.wire,answer.kind==='reply'&&!left?answer:undefined)
          }
        }
        const retry=!answer && stream.reason==='invalid_answer' && !this.#reloadPending && again(this.turns,turn)
        if (retry) {
          this.#clearPermissions()
          const follow=this.#active=new TurnStream({...turn,prompt_hash:retry.hash,images:[]},this.turns.ledger.language)
          return this.#run(follow,retry.prompt,[],retry.wire,draft)
        }
        if (answer) this.turns.finish(id, answer, 'session.prompt',(!wire||stream.untouched===true)&&result.noEffects===true&&!stream.usedTool)
        // Some platforms end the turn at a refusal, without another word.
        else if (stream.refused && stream.reason === 'no_outward_answer') {
          this.turns.state(id, 'ended_without_reply', { reason:'approval_declined' })
        }
        else this.turns.state(id, 'withheld', { reason: stream.reason })
      }
    } catch {
      if (this.#active === stream) this.#uncertain(id)
    } finally {
      stream.feed?.close()
      if (this.#active === stream) {
        this.#hook(id,false,'cleared')
        this.#active = null
        this.#clearPermissions()
        if (this.#client?.away) this.#away(true)
        this.#releaseWhenIdle()
        this.#applyWhenIdle()
        this.changed()
      }
    }
  }

  #uncertain(id,reason='outcome_unconfirmed') {
    if (!this.turns.get(id).reply_message_id) {
      this.turns.state(id, 'unknown_outcome', { reason })
      if (this.turns.get(id).state === 'unknown_outcome') this.#phase = 'unknown'
    }
  }

  #lost() {
    if (this.#closed) return
    this.#connection = null
    this.#replay = null
    this.#phase = 'unavailable'
    this.problemSince()
    this.#failure = 'connection_lost'
    if (this.carrier?.domain==='desktop') { this.changed(); return }
    if (this.#active) {
      this.#hook(this.#active.turn.attempt_id,false,'cleared')
      this.#uncertain(this.#active.turn.attempt_id)
    }
    this.#active = null
    this.#clearPermissions()
    this.changed()
  }

  #clearPermissions() {
    for (const pending of this.#permissions.values()) pending.resolve(null)
    this.#permissions.clear()
  }

  #steer(id, text) {
    const stream = this.#active
    const tag = randomUUID()
    const request = words(this.turns.ledger.language).steer(id,tag).join('\n') + JSON.stringify(text)
    const changes = JSON.parse(stream.turn.amendments)
    stream.resetAnswer()
    changes.push({ tag, hash: digest(request) })
    stream.turn.amendments = JSON.stringify(changes)
    const db = this.turns.db
    atomic(db, () => {
      db.prepare("UPDATE native_turns SET amendments=?,amendment_state='requested' WHERE attempt_id=?")
        .run(stream.turn.amendments, id)
      record(db, this.binding.space_id, 'steer.requested', id, { tag, hash: digest(request) })
      this.turns.bump()
    })
    this.changed()
    const failed = (refused) => {
      if (this.#closed || this.#active !== stream || JSON.parse(stream.turn.amendments).filter(a=>a.tag).at(-1)?.tag !== tag) return
      // It surely never got there, so the answer owes it no confirmation.
      if (refused === true) stream.turn.amendments = JSON.stringify(JSON.parse(stream.turn.amendments).filter(a=>a.tag!==tag))
      db.prepare("UPDATE native_turns SET amendments=?,amendment_state='unconfirmed' WHERE attempt_id=?").run(stream.turn.amendments,id)
      this.changed()
    }
    try {
      stream.steering.push(Promise.resolve(this.#client.steer(id, request)).then(result => {
        if (result === false) failed(true)
        return result
      }, () => failed()))
    } catch { failed() }
    return { state: 'steer_requested', earliest: 'current_turn' }
  }

  get runningAttempt() { return this.#active?.turn.attempt_id ?? null }
  get sessionTaken() { return !!this.#occupied || this.waitReason==='busy' }
  canNote(pictures=false) {
    // While Pivoom reads a page for it the member is not listening; what comes in then waits for its next turn.
    if (this.#active?.away) return false
    if (this.carrier?.domain==='desktop') {
      const transport=this.#desktop()?.transport
      return !!transport?.steer && (transport.steers?.(this.carrier.nativeId,pictures)??true)
    }
    return !this.#reloadPending && !!this.#client?.steer
  }

  /** Puts a message into the turn at work. `settled` hears what the platform made of it, at the latest before the turn ends. */
  note(id, message, settled, images=[]) {
    const stream=this.#active, tag=randomUUID()
    const {language}=this.turns.ledger, [head,tail]=words(language).note(id)
    const text=[head,...(message.attachments?[instructions(language).attachments]:[]),tail].join('\n')+JSON.stringify(message)
    const changes=JSON.parse(stream.turn.amendments)
    changes.push({note:tag,hash:digest(text),...(images.length?{images:images.map(i=>i.sha256)}:{})})
    stream.turn.amendments=JSON.stringify(changes)
    this.turns.db.prepare('UPDATE native_turns SET amendments=? WHERE attempt_id=?').run(stream.turn.amendments,id)
    // Seen in the turn's own stream is proof enough, whatever the request itself comes back with.
    let seen=false
    const done=entered=>{ if(!seen&&!this.#closed)settled(entered) }
    stream.entered??=note=>stream.notes.get(note)?.()
    ;(stream.notes??=new Map()).set(tag,()=>{ done('in');seen=true })
    const send=async()=>stream.desktop
      ? this.#desktop().transport.steer({nativeId:this.carrier.nativeId,clientRequestId:stream.desktop.requestId,noteId:tag,text,images,language:this.turns.ledger.language})
      : this.#client.steer(id,text,images)
    stream.steering.push(send().then(result=>{
      done(result===false||result==='returned'?'returned':result==='unsure'?'unsure':'in')
      return result
    },error=>{ done(error?.refused||error?.message==='not_connected'?'returned':'unsure') }))
    this.changed()
  }

  get waitingAttempt() {
    if (this.carrier?.domain==='desktop') {
      try {
        const hasApproval=this.#active?.desktop?.shared?.cards().length || this.#desktopApprovals().length
        return hasApproval ? this.#active.turn.attempt_id : null
      } catch { return null }
    }
    return this.#active?.hookWaiting ? this.#active.turn.attempt_id : null
  }

  #hook(id, waiting, end) {
    if (!id || this.#active?.turn.attempt_id !== id || !!this.#active.hookWaiting === waiting) return
    this.#active.hookWaiting = waiting
    const event = waiting ? 'started' : end === 'cleared' ? 'cleared' : 'completed'
    atomic(this.turns.db, () => {
      record(this.turns.db,this.binding.space_id,'permission.hook_' + event,id,{})
      this.turns.bump()
    })
    this.changed()
  }

  #approvalBlocked(id) {
    if (this.#closed || !id || this.#active?.turn.attempt_id !== id) return
    atomic(this.turns.db, () => {
      record(this.turns.db,this.binding.space_id,'permission.incomplete',id,{
        reason:'approval_incomplete', decision:'reject',
      })
      this.turns.bump()
    })
    this.changed()
  }

  #permission({ toolCall, options }) {
    const stream = this.#active
    if (!stream || stream.mixed || this.#closed || this.#reloadPending || !Array.isArray(options)) return null
    let b
    try { b = this.turns.check() } catch { return null }
    const id = stream.turn.attempt_id
    if (this.turns.get(id).control === 'stop_now') return null
    const allow = options.find(o => o.kind === 'allow_once')?.optionId
    const reject = options.find(o => o.kind === 'reject_once')?.optionId
    const tool = approvalLabel(toolCall?.kind)
    const title = approvalLabel(toolCall?.title)
    const locations = toolCall?.locations ?? []
    const impact = Array.isArray(locations) && locations.every(l=>approvalLabel(l?.path))
      ? approvalLabel(locations.length ? locations.map(l=>l.path).join(', ') : 'approval.no_paths')
      : null
    if (!toolCall?.toolCallId || !tool || !title || !impact) {
      this.#approvalBlocked(id)
      return reject ?? null
    }
    const policy = decide(b.tier, this.binding.cwd, toolCall)
    const grant=allow && policy==='ask'?classify(this.binding,toolCall):null
    const allowed_id=this.turns.ledger.dispatch?.allowed.match(grant)
    const decision=allowed_id?'allow':policy
    if (decision !== 'ask') {
      record(this.turns.db, b.space_id, 'permission.automatic', id, {
        tier: b.tier, decision, ...(allowed_id?{allowed_id}:{}),
        member_id: b.member_id, binding_rev: b.binding_rev, policy_rev: b.policy_rev,
        tool: toolCall.kind ?? 'unknown', call_hash: digest(String(toolCall.toolCallId)),
      })
      if (decision !== 'allow') stream.refused = true
      return decision === 'allow' ? allow ?? null : reject ?? null
    }
    if (!allow) return reject ?? null
    const challenge = randomUUID()
    try { this.#follow(stream).waiting(toolCall.toolCallId,true) } catch {}
    return new Promise(resolve => {
      this.#permissions.set(challenge, { item_id:randomUUID(), created_at:new Date().toISOString(), tier:b.tier, id, allow, reject,
        grant, toolCall, resolve: value => {
        this.#permissions.delete(challenge)
        try { stream.feed?.waiting(toolCall.toolCallId,false) } catch {}
        this.changed()
        resolve(value)
        this.notify({ type: 'permission.closed', challenge })
      } })
      this.changed()
      this.notify({ type: 'permission.request', challenge, attempt_id: id, member_id: b.member_id,
        space_id: b.space_id, binding_rev: b.binding_rev, policy_rev: b.policy_rev,
        tool, title, impact, ...scopeFields(grant),
        ...(grant?.operation.code==='here_command'?{command:toolCall.command??toolCall.rawInput?.command}:{}),
        ...(b.platform==='codex' && Array.isArray(toolCall.title_parts)?{title_parts:toolCall.title_parts}:{}) })
    })
  }

  tierChanged() {
    this.#clearPermissions()
    if (this.carrier?.domain==='desktop') { this.#active?.desktop?.shared?.clear(); this.changed(); return }
    if (cliProvider(this.binding.platform)?.verifyTier && !this.deferred) {
      this.#reloadPending=true
      this.#applyWhenIdle()
    }
    this.changed()
  }

  // Only the private parent process can invoke this. No HTTP/MCP command bridge.
  async command(msg) {
    if (!validId(msg.command_id) || this.#seen.has(msg.command_id) || this.#closed) throw forbidden()
    this.#seen.add(msg.command_id)
    if (msg.type==='member.reconnect' || (msg.type==='control' && msg.action==='reconnect')) {
      const b=this.binding
      if (msg.member_id!==b.member_id || msg.binding_rev!==b.binding_rev) throw forbidden()
      const {reason}=this.#status()
      if (this.held || this.running || this.lifecycle.allocate || this.turns.pending() ||
          !['load_failed','connection_lost'].includes(reason)) throw new CoreError('not_reconnectable',409)
      record(this.turns.db,b.space_id,'binding.reconnect',b.member_id,{binding_rev:b.binding_rev})
      await this.#reopen(true)
      return this.member(b.space_id)
    }
    if (msg.type === 'control' && msg.action === 'settle') {
      if (!validId(msg.attempt_id) || this.#active || this.#phase === 'loading') throw conflict()
      this.turns.settle(msg.attempt_id)
      if (!this.#installError) await this.#reopen()
      return { state: 'settled' }
    }
    if (this.#installError) throw forbidden()
    if (this.carrier?.domain==='desktop') {
      if (msg.type==='permission.decide') {
        if(this.#active?.desktop?.shared){
          if(msg.attempt_id!==this.#active.turn.attempt_id)throw forbidden()
          return this.#active.desktop.shared.answer(msg.challenge,msg.allow,msg.scope)
        }
        if(this.#desktop()?.transport.nativeApprovalPolicy!=='managed') throw forbidden()
        const card=this.#desktopApprovals().find(c=>c.item_id===msg.challenge&&c.attempt_id===msg.attempt_id)
        if(!card||typeof msg.allow!=='boolean') throw forbidden()
        const stream=this.#active,b=this.turns.check()
        const offered=stream.desktop.grants?.get(card.item_id)
        const here=checkScope(msg.scope,msg.allow,!!offered?.grant)
        if(here&&(offered.tier!==b.tier||JSON.stringify(offered.grant)!==JSON.stringify(this.#desktopGrant(card.item_id))))throw forbidden()
        const answer=await this.#desktop().surface.answerApproval({platform:this.carrier.platform,surface:'desktop'},{itemId:card.item_id,answer:msg.allow?'allow':'deny'})
        if(answer.approval.state!=='answered') throw new CoreError('not_active',409)
        if(here && !this.#closed && this.#active===stream && this.turns.check().tier===b.tier){
          atomic(this.turns.db,()=>{
            const allowed_id=this.turns.ledger.dispatch.allowed.save(offered.grant)
            record(this.turns.db,b.space_id,'permission.decided',msg.attempt_id,{allow:true,scope:'here',allowed_id})
          })
        }
        return {allow:msg.allow}
      }
      if (msg.type==='member.reconnect'||(msg.type==='control'&&msg.action==='reconnect')) return this.member(this.binding.space_id)
      if (msg.type==='control'&&msg.action==='settle') {
        if(!validId(msg.attempt_id)||this.#active) throw conflict()
        this.turns.settle(msg.attempt_id); return {state:'settled'}
      }
      if (msg.type==='control') {
        if(this.#active?.turn.attempt_id!==msg.attempt_id) throw conflict()
        return {state:'not_delivered',earliest:'next_turn'}
      }
    }
    // A user can always stop their current turn even if the original grant expired.
    const immediate = msg.type === 'control' && (msg.action ?? 'stop_now') === 'stop_now'
    const b = immediate ? this.binding : this.turns.check()
    if (msg.type === 'permission.mode') {
      if (this.held || !tiers.includes(msg.tier) || msg.member_id !== b.member_id ||
          msg.binding_rev !== b.binding_rev || msg.policy_rev !== b.policy_rev) throw forbidden()
      atomic(this.turns.db, () => {
        this.turns.db.prepare(`UPDATE native_bindings AS n SET tier=? WHERE member_id=? AND platform=?
          AND binding_rev=(SELECT max(binding_rev) FROM native_bindings WHERE member_id=n.member_id AND space_id=n.space_id)`)
          .run(msg.tier,b.member_id,b.platform)
        if(tiers.indexOf(msg.tier)<tiers.indexOf(b.tier))this.turns.ledger.dispatch?.allowed.forget(b.member_id)
        record(this.turns.db, b.space_id, 'permission.mode', b.member_id, {
          tier: msg.tier, binding_rev: b.binding_rev, policy_rev: b.policy_rev,
        })
        this.turns.bump()
      })
      if (msg.tier !== b.tier) {
        for (const s of this.turns.ledger.dispatch.sessions.values()) {
          if (s.binding.member_id===b.member_id && s.binding.platform===b.platform) s.tierChanged()
        }
      } else this.#clearPermissions()
      return { tier: msg.tier }
    }
    const id = msg.attempt_id
    if (!validId(id)) throw forbidden()
    if (msg.type === 'permission.decide') {
      const pending = this.#permissions.get(msg.challenge)
      if (!pending || pending.tier !== b.tier || pending.id !== id || typeof msg.allow !== 'boolean' ||
          this.turns.get(id).control === 'stop_now') throw forbidden()
      const here=checkScope(msg.scope,msg.allow,!!pending.grant)
      if(here && JSON.stringify(classify(this.binding,pending.toolCall))!==JSON.stringify(pending.grant)) throw forbidden()
      atomic(this.turns.db,()=>{
        const allowed_id=here?this.turns.ledger.dispatch.allowed.save(pending.grant):null
        record(this.turns.db, b.space_id, 'permission.decided', id, {allow:msg.allow,...(here?{scope:'here',allowed_id}:{})})
      })
      if (!msg.allow && this.#active?.turn.attempt_id === id) this.#active.refused = true
      pending.resolve(msg.allow ? pending.allow : pending.reject ?? null)
      return { allow: msg.allow }
    }
    if (msg.type !== 'control') throw forbidden()
    const action = msg.action ?? 'stop_now'
    if (action === 'resume') {
      if (this.status !== 'paused' || !this.turns.get(id)?.control) throw conflict()
      this.turns.pause(id, null)
      this.changed()
      return { state: 'resumed' }
    }
    if (this.#active?.turn.attempt_id !== id) throw conflict()
    if (action === 'amend') {
      if (b.paused_by || !cleanText(msg.text) || !msg.text.trim()) throw forbidden()
      if (this.#reloadPending || !this.#client.steer) return { state: 'not_delivered', earliest: 'next_turn' }
      return this.#steer(id, msg.text)
    }
    const current = this.turns.get(id).control
    if (!['stop_now','stop_checkpoint'].includes(action) || current === 'stop_now' || current === action) throw conflict()
    this.turns.pause(id, action)
    this.changed()
    if (action === 'stop_now') {
      this.#clearPermissions()
      const stream = this.#active
      try { await this.#client.cancel() } catch {
        if (this.#active === stream) this.#lost()
        return { state: this.turns.get(id).state }
      }
      return { state: 'stop_requested' }
    }
    if (this.#client.steer) this.#steer(id, words(this.turns.ledger.language).checkpoint)
    return { state: 'finishing', earliest: this.#client.steer ? 'current_turn' : 'turn_end' }
  }

  async close() {
    clearTimeout(this.#expiry)
    clearTimeout(this.#writerTimer)
    this.#lost()
    this.#closed = true
    if(this.#active?.desktop) {
      this.#active.desktop.shared?.close()
      try { await this.#desktop()?.transport.cancel(this.#active.desktop.requestId) } catch {}
    }
    if(this.#writerClosing)await this.#writerClosing
    await this.#client?.close()
  }
}
