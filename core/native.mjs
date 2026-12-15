import {continuation,recallId} from './recall.mjs'
import { awakeTimeout } from './awake.mjs'
import { randomUUID } from 'node:crypto'
import { createAdapter } from './adapters.mjs'
import { tiers, decide } from './permissions.mjs'
import { Turns, managed } from './turns.mjs'
import { approvalLabel, cleanText, publicReply, Replay, TurnStream } from './projection.mjs'
import { atomic, CoreError, digest, record, validId } from './storage.mjs'

const forbidden = () => new CoreError('forbidden', 403)
const conflict = () => new CoreError('not_active', 409)
const cancelled = 'cancelled'

export class NativeSession {
  #client
  #active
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
  #reloadPending = false
  #retried = false
  // A platform that hangs while it opens a session must not look busy forever.
  static loadLimit = 60000

  constructor(ledger, config, changed, notify, factory = createAdapter, lifecycle = {}) {
    this.binding = Object.freeze({ platform: 'agy', ...config, [managed]:!!lifecycle.resolve })
    this.turns = new Turns(ledger, this.binding)
    this.turns.recoverInterrupted()
    this.lifecycle=lifecycle
    this.deferred=!!lifecycle.allocate
    try { this.turns.install(lifecycle.save) }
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
      pending.wire=recallId(this.turns.db,pending.attempt_id)
      pending.images=pending.wire?[]:this.turns.ledger.files.imageHashes(pending.attempt_id)
    }
    this.#replay = new Replay(pending)
    try {
      if (this.lifecycle.resolve && !this.lifecycle.staged) {
        const executable=this.lifecycle.resolve(this.binding)
        if (!executable) throw Error('platform_unavailable')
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
      if (this.binding.user_session && this.turns.ledger.book.current(this.binding)?.access!=='granted') throw Error('access_revoked')
      const callbacks = {
        canLoad: () => current() && !this.#reloadPending && this.turns.check().tier === tier,
        modeChanged: () => { if (current() && !this.#replay) this.changed() },
        permissionHook: (id,waiting,end) => { if (current()) this.#hook(id,waiting,end) },
        update: update => { if (current()) this.#update(update) },
        recovered: (id,text,status) => {
          if (!current() || this.#phase !== 'loading' || !pending || id !== (pending.wire??pending.attempt_id) ||
              digest(text) !== pending.prompt_hash || this.turns.pending()?.attempt_id !== pending.attempt_id) return
          id=pending.attempt_id
          this.turns.check()
          if (status === 'interrupted') this.turns.state(id,'stopped',{ reason:'cancelled' })
          if (status === 'failed') this.turns.state(id,'ended_without_reply',{ reason:'platform_failed' })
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
        this.#client = this.factory(this.binding,callbacks)
        let timer
        const limit = new Promise((_,reject)=>{
          timer=awakeTimeout(()=>reject(Error('load_timeout')),NativeSession.loadLimit)
        })
        try { await Promise.race([this.#client.load(tier),limit]) } finally { timer() }
      }
      if (!current() || this.#phase !== 'loading') return
      const actual = this.#client.nativePermissions
      if (this.binding.platform === 'codex' && (actual?.status !== 'verified' || actual.applied_tier !== tier)) {
        throw Error('native_permission_mismatch')
      }
      if (this.binding.choice_reason && this.binding.platform==='agy' &&
          (actual?.status!=='reported' || actual.asks!=='always')) throw Error('native_permission_mismatch')
      const recovered = this.#replay.final()
      if (pending && recovered && pending.control !== 'stop_now') {
        this.turns.finish(pending.attempt_id, recovered, 'session.load')
      }
      this.#phase = this.turns.pending() ? 'unknown' : 'ready'
      this.#retried = false
    } catch (err) {
      if (current() && ((this.lifecycle.allocate && err.message==='busy') ||
          (this.binding.user_session && ['thread_not_exclusive','occupied_queue'].includes(err.message)))) {
        // No prompt has been sent. Keep the delivery durable and retry only the load.
        this.retryAt=Date.now()+500
        this.waitReason='busy'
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
        }
        this.#phase = 'unavailable'
        this.problemSince()
        this.#failure = ['native_permission_mismatch','platform_unavailable'].includes(err?.message) ? err.message : 'load_failed'
        if (hung) this.changed()
      }
    } finally {
      if (current()) {
        this.#replay = null
        this.#applyWhenIdle()
        this.changed()
      }
    }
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

  async retarget(target) {
    if (this.#closed || this.running || this.status!=='ready' || this.turns.pending()) throw conflict()
    const binding=Object.freeze({...this.binding,...target,binding_rev:this.binding.binding_rev+1})
    const turns=new Turns(this.turns.ledger,binding)
    turns.install(db=>this.lifecycle.persist(db,binding),true)
    this.turns=turns
    this.binding=binding
    this.catalogHash=null
    this.#watchExpiry()
    await this.#reopen(true)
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
    if (this.#client) void this.#reopen()
    else void this.start()
  }

  #status() {
    const unavailable = reason => ({ state: 'unavailable', reason, tier: null })
    if (this.#installError) return unavailable(this.#installError)
    if (Date.parse(this.binding.expires_at) <= Date.now()) return unavailable('expired')
    let current
    try { current = this.turns.check() } catch { return unavailable('invalid_binding') }
    if (this.#phase === 'unavailable') return { ...unavailable(this.#failure ?? 'connection_lost'), tier: current.tier }
    const state = this.held ? 'loading' : this.#active ? 'busy' : this.#phase === 'ready' && current.paused_by ? 'paused' : this.#phase
    return { state, reason: null, tier: current.tier }
  }

  get running() { return !!this.#active }
  get status() { return this.#status().state }

  problemSince() {
    return this.#problemAt ??= new Date().toISOString()
  }

  approvals() {
    const {space_id,member_id}=this.binding
    return [...this.#permissions.values()].map(p=>({item_id:p.item_id,kind:'approval',
      reason:'permission_requested',space_id,member_id,attempt_id:p.id,
      message_id:this.turns.get(p.id).message_id,created_at:p.created_at}))
  }

  member(space) {
    const { member_id, display_name, space_id, purpose, binding_rev, policy_rev } = this.binding
    if (space_id!==space) return null
    const result = {
      binding:{title:this.binding.verified?this.binding.title:display_name,purpose,exclusive:this.binding.exclusive,
        expires_at:this.binding.expires_at,binding_rev,verified:!!this.binding.verified},
      ...(this.waitReason?{session_wait:this.waitReason}:{}),
      platform: this.binding.platform, permission_scope: 'platform_requests_only',
      native_permissions: this.#connection ? this.#client?.nativePermissions ?? null : null,
      tier_pending: this.binding.platform === 'codex' && (this.#reloadPending || this.#phase === 'loading'),
      member_id, display_name, space_id, purpose, binding_rev, policy_rev, ...this.#status(),
      steer: this.#client?.steer ? 'DOCUMENTED' : 'UNKNOWN',
      cancel: this.#cancel, tools: null,
    }
    return this.turns.ledger.preferences?.decorate(result)??result
  }

  get imageSupport() {
    return this.#connection && ['ready','busy','paused'].includes(this.status) ? this.#client?.imageSupport??null : null
  }

  dispatch({ attempt, prompt, images=[] }) {
    attempt.images=images.map(i=>i.sha256)
    this.#active = new TurnStream(attempt)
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
    if (update.sessionUpdate === 'usage_update') {
      const usage = {}
      // A usage_update is a current context gauge, not cumulative billed tokens.
      for (const key of ['used', 'size']) if (Number.isSafeInteger(update[key])) usage[key] = update[key]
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

  #groupReply(id, text) {
    const turn = this.turns.get(id)
    const answer = publicReply(text)
    if (!turn || !answer || this.#closed || turn.binding_rev !== this.binding.binding_rev ||
        (this.#active?.turn.attempt_id !== id && turn.state !== 'withheld')) throw forbidden()
    this.turns.finish(id, answer, 'group_tool')
    this.changed()
  }

  async #run(stream, prompt, images, wire, draft) {
    const id = stream.turn.attempt_id
    try {
      this.turns.check()
      if (this.binding.user_session && this.turns.ledger.book.current(this.binding)?.access!=='granted') throw Error('access_revoked')
      this.checkedBatch=null
      this.turns.ledger.book?.writing(this)
      let result = await this.#client.prompt(prompt,id,images,wire)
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
      } else if (['max_tokens','max_turn_requests','refusal','platform_failed'].includes(result?.stopReason)) {
        this.turns.state(id, 'ended_without_reply', { reason: result.stopReason })
      } else if (result?.stopReason !== 'end_turn') {
        this.#uncertain(id)
      } else if (turn.control === 'stop_now') {
        this.turns.state(id, 'withheld', { reason: 'completed_before_cancel' })
      } else {
        let answer = stream.final(!this.binding.user_session)
        if (draft && answer?.kind==='reply' && answer.reply===draft.reply) answer=draft
        if (answer && !draft && !this.#reloadPending) {
          const next=['claim','recall'].includes(answer.kind)
            ? continuation(this.turns,turn,answer)
            : this.turns.ledger.dispatch?.look.review(this.turns,turn,answer)
          if (next) {
            this.#clearPermissions()
            const follow=this.#active=new TurnStream({...turn,prompt_hash:next.hash,images:[]})
            if (answer.kind==='claim') this.changed()
            return this.#run(follow,next.prompt,[],next.wire,answer.kind==='reply'?answer:undefined)
          }
        }
        if (answer) this.turns.finish(id, answer, 'session.prompt',!wire&&result.noEffects===true&&!stream.usedTool)
        // Some platforms end the turn at a refusal, without another word.
        else if (stream.refused && stream.reason === 'no_outward_answer') {
          this.turns.state(id, 'ended_without_reply', { reason:'approval_declined' })
        }
        else this.turns.state(id, 'withheld', { reason: stream.reason })
      }
    } catch {
      if (this.#active === stream) this.#uncertain(id)
    } finally {
      if (this.#active === stream) {
        this.#hook(id,false,'cleared')
        this.#active = null
        this.#clearPermissions()
        this.#applyWhenIdle()
        this.changed()
      }
    }
  }

  #uncertain(id) {
    if (!this.turns.get(id).reply_message_id) {
      this.turns.state(id, 'unknown_outcome', { reason: 'outcome_unconfirmed' })
      this.#phase = 'unknown'
    }
  }

  #lost() {
    if (this.#closed) return
    this.#connection = null
    this.#replay = null
    this.#phase = 'unavailable'
    this.problemSince()
    this.#failure = 'connection_lost'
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
    const request = ['仅修改正在执行的原回合 ' + id + '。若已结束则不另办。',
      '保持原回合 JSON 协议，终答增加字段 "change":"' + tag + '" 证明在该轮收到。',
      '即时要求 ' + JSON.stringify(text)].join('\n')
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
    const failed = () => {
      if (this.#closed || this.#active !== stream || JSON.parse(stream.turn.amendments).at(-1).tag !== tag) return
      db.prepare("UPDATE native_turns SET amendment_state='unconfirmed' WHERE attempt_id=?").run(id)
      this.changed()
    }
    try {
      stream.steering.push(Promise.resolve(this.#client.steer(id, request)).then(result => {
        if (result === false) failed()
        return result
      }, failed))
    } catch { failed() }
    return { state: 'steer_requested', earliest: 'current_turn' }
  }

  get waitingAttempt() {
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
      ? approvalLabel(locations.length ? locations.map(l=>l.path).join(', ') : '未另列文件路径')
      : null
    if (!toolCall?.toolCallId || !tool || !title || !impact) {
      this.#approvalBlocked(id)
      return reject ?? null
    }
    const decision = decide(b.tier, this.binding.cwd, toolCall)
    if (decision !== 'ask') {
      record(this.turns.db, b.space_id, 'permission.automatic', id, {
        tier: b.tier, decision,
        member_id: b.member_id, binding_rev: b.binding_rev, policy_rev: b.policy_rev,
        tool: toolCall.kind ?? 'unknown', call_hash: digest(String(toolCall.toolCallId)),
      })
      if (decision !== 'allow') stream.refused = true
      return decision === 'allow' ? allow ?? null : reject ?? null
    }
    if (!allow) return reject ?? null
    const challenge = randomUUID()
    return new Promise(resolve => {
      this.#permissions.set(challenge, { item_id:randomUUID(), created_at:new Date().toISOString(), tier:b.tier, id, allow, reject, resolve: value => {
        this.#permissions.delete(challenge)
        this.changed()
        resolve(value)
        this.notify({ type: 'permission.closed', challenge })
      } })
      this.changed()
      this.notify({ type: 'permission.request', challenge, attempt_id: id, member_id: b.member_id,
        space_id: b.space_id, binding_rev: b.binding_rev, policy_rev: b.policy_rev,
        tool, title, impact })
    })
  }

  tierChanged() {
    this.#clearPermissions()
    if (this.binding.platform==='codex' && !this.deferred) {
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
      record(this.turns.db, b.space_id, 'permission.decided', id, { allow: msg.allow })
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
    if (this.#client.steer) this.#steer(id, '保存进度和下一步，在最近的安全检查点停下。')
    return { state: 'finishing', earliest: this.#client.steer ? 'current_turn' : 'turn_end' }
  }

  async close() {
    clearTimeout(this.#expiry)
    this.#lost()
    this.#closed = true
    await this.#client?.close()
  }
}
