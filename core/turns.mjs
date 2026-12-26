import { words } from './language.mts'
import { supported } from './platforms.mjs'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { operator } from '../group/state.mjs'
import { atomic, CoreError, digest, now, record, validId } from './storage.mts'
import {seenNotesAudit,truncated,visible} from './recall.mjs'
import { lastChange, project } from './projection.mjs'

const deny = () => new CoreError('not_found', 404)
const positive = n => Number.isSafeInteger(n) && n > 0
const sameSession = b => digest(JSON.stringify([b.domain, b.session_ref]))
// Only the trusted connection registry sets this symbol. File bindings still
// pin their exact executable and working directory.
export const managed = Symbol('platform-managed')
export const runtimeHash = b => digest(JSON.stringify(b[managed] ? ['platform',b.platform,b.cwd] : [b.executable,b.cwd]))

export function validateBinding(b) {
  if (!b || !(b.domain==='cli'?supported(b.platform):b.platform==='agy') || !validId(b.member_id) || b.member_id === operator || !validId(b.space_id) ||
      typeof b.display_name !== 'string' || !b.display_name.trim() || b.display_name.length > 40 ||
      !['chat','work','existing'].includes(b.purpose) || !['cli','desktop'].includes(b.domain) ||
      !positive(b.binding_rev) || !positive(b.policy_rev) || !validId(b.session_ref) ||
      !(b[managed]?[b.cwd]:[b.executable,b.cwd]).every(s => typeof s === 'string' && isAbsolute(s)) ||
      b.exclusive !== true || typeof b.expires_at !== 'string' || !Number.isFinite(Date.parse(b.expires_at))) {
    throw new CoreError('invalid_binding', 400)
  }
  if (Date.parse(b.expires_at) <= Date.now()) throw new CoreError('expired', 400)
}

export class Turns {
  constructor(ledger, binding) {
    this.db = ledger.db
    this.ledger = ledger
    this.binding = binding
  }

  // Only this route is opening. Other rooms may still be running.
  recoverInterrupted() {
    this.db.prepare(`UPDATE native_turns SET state='unknown_outcome',reason='interrupted'
      WHERE state IN ('submitted','running') AND space_id=? AND member_id=?`).run(this.binding.space_id,this.binding.member_id)
  }

  install(save, switching=false) {
    const b = this.binding
    validateBinding(b)
    const db = this.db
    atomic(db, () => {
      const space = this.ledger.space(b.space_id, true)
      const prior = db.prepare(`SELECT * FROM native_bindings WHERE space_id=? AND member_id=?
        ORDER BY binding_rev DESC LIMIT 1`).get(b.space_id, b.member_id)
      if (db.prepare(`SELECT 1 FROM native_bindings WHERE session_hash=? AND platform=?
        AND (space_id<>? OR member_id<>?)`).get(sameSession(b), b.platform, b.space_id, b.member_id) &&
          (!b[managed] || !this.ledger.book?.current(b) || !this.ledger.book.allowed(this.ledger.book.current(b),b.space_id))) {
        throw new CoreError('binding_conflict')
      }
      const replacing = prior && b.binding_rev > prior.binding_rev
      if (prior) {
        const policyChanged = b.policy_rev > prior.policy_rev
        const different = prior.platform !== b.platform || prior.session_hash !== sameSession(b) ||
          (prior.runtime_hash && prior.runtime_hash !== runtimeHash(b)) ||
          prior.purpose !== b.purpose || prior.display_name !== b.display_name
        if (prior.space_id !== b.space_id || prior.member_id !== b.member_id ||
            b.binding_rev < prior.binding_rev || b.policy_rev < prior.policy_rev ||
            (!replacing && different) ||
            (!replacing && !policyChanged && prior.expires_at !== b.expires_at)) {
          throw new CoreError('binding_conflict')
        }
        if (replacing || policyChanged) {
          // A new grant cannot authorize recovery of an action from a different context.
          if (this.pending()) {
            throw new CoreError('binding_conflict')
          }
          if (switching && !policyChanged) this.ledger.dispatch?.allowed.enter(b)
          if (!switching || policyChanged) {
            this.ledger.dispatch?.allowed.forget(b.member_id)
            db.prepare("UPDATE native_bindings SET tier='limited' WHERE space_id=? AND member_id=? AND binding_rev=?")
              .run(b.space_id, b.member_id, prior.binding_rev)
            record(db, b.space_id, 'permission.invalidated', b.member_id, {
              binding_rev: prior.binding_rev, policy_rev: prior.policy_rev, previous_tier: prior.tier,
            })
          }
        }
        if (!replacing) db.prepare(`UPDATE native_bindings SET policy_rev=?,expires_at=?,runtime_hash=?
          WHERE space_id=? AND member_id=? AND binding_rev=?`).run(b.policy_rev, b.expires_at,
          runtimeHash(b), b.space_id, b.member_id, b.binding_rev)
      }
      if (!prior || replacing) {
        if (space.kind === 'room' && !this.ledger.joined(b.space_id,b.member_id)) throw deny()
        if (space.kind === 'direct' && !db.prepare('SELECT 1 FROM spaces WHERE space_id=? AND peer_id=?')
          .get(b.space_id, b.member_id)) throw deny()
        db.prepare('INSERT OR IGNORE INTO members VALUES(?,?)').run(b.member_id, b.display_name)
        db.prepare('INSERT OR IGNORE INTO grants(space_id,member_id,can_read,can_write) VALUES(?,?,1,0)')
          .run(b.space_id, b.member_id)
        db.prepare(`INSERT INTO native_bindings(space_id,member_id,binding_rev,policy_rev,session_hash,
          purpose,display_name,expires_at,paused_by,runtime_hash,platform) VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(b.space_id,
          b.member_id, b.binding_rev, b.policy_rev, sameSession(b), b.purpose, b.display_name, b.expires_at,
          prior?.paused_by ?? null, runtimeHash(b), b.platform)
        record(db, b.space_id, 'binding.selected', b.member_id,
          { binding_rev: b.binding_rev, policy_rev: b.policy_rev, purpose: b.purpose })
      }
      if (switching && prior && prior.policy_rev===b.policy_rev) {
        db.prepare('UPDATE native_bindings SET tier=? WHERE space_id=? AND member_id=? AND binding_rev=?')
          .run(prior.tier,b.space_id,b.member_id,b.binding_rev)
        db.prepare("UPDATE deliveries SET binding_rev=? WHERE space_id=? AND member_id=? AND binding_rev=? AND policy_rev=? AND state='queued'")
          .run(b.binding_rev,b.space_id,b.member_id,prior.binding_rev,b.policy_rev)
      }
      if (!prior && b.space_id!=='lobby') {
        const parent=db.prepare("SELECT tier FROM native_bindings WHERE space_id='lobby' AND member_id=? AND platform=? ORDER BY binding_rev DESC LIMIT 1")
          .get(b.member_id,b.platform)
        if (parent) db.prepare('UPDATE native_bindings SET tier=? WHERE space_id=? AND member_id=? AND binding_rev=?')
          .run(parent.tier,b.space_id,b.member_id,b.binding_rev)
      }
      this.check()
      save?.(db)
    })
  }

  extend(expires_at) {
    const b=this.binding
    validateBinding({...b,expires_at})
    if (Date.parse(expires_at)<=Date.parse(b.expires_at)) throw new CoreError('invalid_binding',400)
    const changed=this.db.prepare(`UPDATE native_bindings SET expires_at=? WHERE space_id=? AND member_id=?
      AND binding_rev=? AND expires_at=? AND policy_rev=? AND platform=? AND session_hash=? AND runtime_hash=?`)
      .run(expires_at,b.space_id,b.member_id,b.binding_rev,b.expires_at,b.policy_rev,b.platform,sameSession(b),runtimeHash(b))
    if (!changed.changes) throw new CoreError('binding_conflict',409)
    this.check()
    record(this.db,b.space_id,'binding.renewed',b.member_id,{binding_rev:b.binding_rev,expires_at})
    this.bump()
  }

  materialize(binding,save) {
    validateBinding(binding)
    atomic(this.db,()=>{
      this.check()
      const hash=sameSession(binding)
      if (this.db.prepare('SELECT 1 FROM native_bindings WHERE session_hash=? AND platform=?').get(hash,binding.platform) &&
          (!this.ledger.book.current(binding)||!this.ledger.book.allowed(this.ledger.book.current(binding),binding.space_id))) {
        throw new CoreError('binding_conflict',409)
      }
      this.db.prepare('UPDATE native_bindings SET session_hash=?,runtime_hash=? WHERE space_id=? AND member_id=? AND binding_rev=?')
        .run(hash,runtimeHash(binding),binding.space_id,binding.member_id,binding.binding_rev)
      save(this.db)
    })
    this.binding=binding
  }

  check() {
    const b = this.binding
    this.ledger.space(b.space_id, true)
    const row = this.db.prepare(`SELECT b.* FROM native_bindings b JOIN grants g USING(space_id,member_id)
      WHERE space_id=? AND member_id=? AND binding_rev=? AND policy_rev=? AND can_read=1`)
      .get(b.space_id, b.member_id, b.binding_rev, b.policy_rev)
    if (!row || row.session_hash !== sameSession(b) || row.runtime_hash !== runtimeHash(b) ||
        !(Date.parse(row.expires_at) > Date.now())) throw deny()
    return row
  }

  get(attempt) {
    return this.db.prepare('SELECT * FROM native_turns WHERE attempt_id=?').get(attempt)
  }

  pending() {
    return this.ledger.query(`SELECT *,coalesce((SELECT auto_count FROM turn_resumptions WHERE successor=attempt_id),0) auto_resume_count
      FROM native_turns WHERE state='unknown_outcome' AND space_id=? AND member_id=?
      ORDER BY rowid DESC LIMIT 1`).get(this.binding.space_id, this.binding.member_id)
  }

  view(space) { return Turns.view(this.ledger,space) }

  static view(ledger,space) {
    ledger.space(space)
    return ledger.db.prepare(`SELECT attempt_id,message_id,member_id,space_id,state,reason,control,reply_message_id,
      checkpoint,binding_rev,created_at,amendment_state,usage,
      (SELECT previous FROM turn_resumptions WHERE successor=t.attempt_id) resumed_from,
      (SELECT successor FROM turn_resumptions WHERE previous=t.attempt_id) resumed_by,
      coalesce((SELECT auto_count FROM turn_resumptions WHERE successor=t.attempt_id),0) auto_resume_count,
      CASE WHEN attempt_id IN (SELECT subject_id FROM receipts WHERE space_id=? AND kind='permission.incomplete')
        THEN 'approval_incomplete' END AS approval_reason
      FROM native_turns t WHERE space_id=? AND
      EXISTS(SELECT 1 FROM readers r WHERE r.space_id=t.space_id AND r.message_id=t.message_id AND r.member_id=?)
      ORDER BY rowid DESC`).all(space, space, operator).map(item => ({
        ...item, reason: item.reason ?? item.approval_reason, checkpoint: JSON.parse(item.checkpoint), usage: JSON.parse(item.usage),
      }))
  }

  bump() {
    this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(this.binding.space_id)
  }

  writeMessage(key, request, author, name, body, quote) {
    const space = this.binding.space_id
    this.db.prepare(`INSERT INTO messages(space_id,message_id,client_request_id,author_id,author_name,body,
      created_at,reply_to_message_id,mentions,status) VALUES(?,?,?,?,?,?,?,?,'[]','local_only')`)
      .run(space, key, request, author, name, body, now(), quote)
    for (const id of [operator, this.binding.member_id]) {
      this.db.prepare('INSERT INTO readers VALUES(?,?,?)').run(space, key, id)
    }
    if (quote) this.db.prepare('INSERT INTO sources VALUES(?,?,?)').run(space, key, quote)
  }

  claim(rows,imageInput,resume=null,imageLimits) {
    const b = this.check()
    const pending=this.pending()
    if (b.paused_by || pending?.attempt_id!==resume?.previous) return
    const key = randomUUID()
    if (resume) {
      const taken=this.db.prepare("UPDATE native_turns SET state='resumed',reason='resumed' WHERE attempt_id=? AND state='unknown_outcome' AND reply_message_id IS NULL")
        .run(resume.previous)
      if(!taken.changes)throw new CoreError('claim_conflict')
      // Its messages go out again as input of the new attempt, files included.
      this.db.prepare('DELETE FROM attachment_inputs WHERE attempt_id=?').run(resume.previous)
    }
    const focus = rows.find(r => r.wake)
    const files=this.ledger.files.batch(key,imageInput,imageLimits)
    const inputs = rows.filter(r=>!r.privateTurn).map(r => r.message_id)
    const asked = this.ledger.questions.open(b.space_id,b.member_id).map(q => q.question)
    const {reminders}=words(this.ledger.language)
    const plain=rows.map(r=>({...r,body:visible(r)}))
    const work=focus.privateTurn?{}:this.ledger.claims?.project(b,key,rows)??{}
    // Not with a first look or a check, which are to look at nothing else.
    const older=focus.privateTurn||resume||!focus.wake||/^(?:look|review)-/.test(focus.batch??'')||work.work?.[0]?.checking?.member_id===b.member_id||
      !this.ledger.memory||this.ledger.memory.member!==b.member_id||this.ledger.book?.policy?.otherHumans?[]:this.ledger.memory.tidy.project(b,key,rows.map(r=>r.message_id))
    const room=focus.privateTurn?null:this.ledger.about(b.space_id,b.member_id)
    const prompt = project(this.ledger.preferences?.decorate(this.binding)??this.binding, key, {
      ...(resume?{resume:{previous_attempt:resume.previous,automatic:resume.automatic,new_messages:resume.newMessages}}:
        this.ledger.dispatch.look.project(b,key,focus)),
      ...(focus.privateTurn ? {} : {
        ...this.ledger.book?.project(this.binding,focus.message_id,key,rows.map(visible).join('\n')),
        ...this.ledger.memory?.project(this.binding,key,plain,older.map(item=>item.said)),
        ...(older.length?{tidy:older}:{}),
        ...work,
        ...(resume?{}:this.ledger.board?.project(b,plain)),
        ...(room?{room}:{}),
        ...(resume?{}:this.ledger.talk.project(b.space_id,b.member_id,rows)),
        members: this.ledger.team.roster(b.space_id,b.member_id),
        ...(this.ledger.team.about(b.member_id)?{}:{introduce:true}),
        ...(b.space_id==='lobby'?{room_options:this.ledger.optionsFor(b.member_id)}:{}),
        ...(asked.length?{waiting_for_user:asked}:{}),
        ...(this.ledger.browser&&!this.ledger.places?.limited(b.member_id)?{browser:true}:{}),
      }),
      messages: rows.map(r => ({
        message_id: r.message_id, author: this.ledger.schedules?.writer(r.message_id)?this.ledger.schedules.author(r.message_id):r.author_name, mode: r.mode, wake: r.wake,
        ...(this.ledger.schedules?.source(r.message_id)?{scheduled:this.ledger.schedules.source(r.message_id)}:{}),
        ...files.project(r),
        text:Object.hasOwn(reminders,r.body) && this.db.prepare("SELECT 1 FROM receipts WHERE kind='work.system' AND subject_id=?").get(r.author_id) ? reminders[r.body] : visible(r),...(truncated(r)?{truncated:true}:{}),
      })),
    },this.ledger.language)
    this.db.prepare(`INSERT INTO native_turns(attempt_id,action_id,client_request_id,space_id,member_id,
      binding_rev,message_id,created_at,state,prompt_hash,inputs) VALUES(?,?,?,?,?,?,?,?,'submitted',?,?)`)
      .run(key, randomUUID(), focus.client_request_id ?? focus.message_id, b.space_id, b.member_id,
        b.binding_rev, focus.message_id, now(), digest(prompt), JSON.stringify(inputs))
    if(resume) {
      this.db.prepare('INSERT INTO turn_resumptions VALUES(?,?,?,?,?)')
        .run(resume.previous,key,+resume.automatic,resume.count,resume.wakes)
      this.db.prepare('INSERT OR IGNORE INTO work_attempts SELECT work_id,? FROM work_attempts WHERE attempt_id=?').run(key,resume.previous)
      record(this.db,b.space_id,'turn.resumed',resume.previous,{successor:key,automatic:resume.automatic,count:resume.count})
    }
    for (const row of rows) {
      if(row.privateTurn)continue
      const result = this.db.prepare(`UPDATE deliveries SET state='claimed',attempt_id=?,mode=?
        WHERE space_id=? AND message_id=? AND member_id=? AND (state='queued' OR (state='claimed' AND attempt_id=?))`)
        .run(key,row.mode,b.space_id,row.message_id,b.member_id,resume?.previous??null)
      if (result.changes !== 1) throw new CoreError('claim_conflict')
    }
    // Projecting unrelated work for context never charges it.
    this.db.prepare(`INSERT OR IGNORE INTO work_attempts SELECT l.work_id,? FROM deliveries d
      JOIN work_links l USING(space_id,message_id) WHERE d.attempt_id=? AND d.wake IS NOT NULL`).run(key,key)
    record(this.db,b.space_id,'turn.submitted',key,{ inputs, member_id:b.member_id, projection_hash:digest(prompt) })
    this.bump()
    return { prompt, attempt: this.get(key), images:files.images }
  }

  register(space, data, status) {
    const b = this.binding
    if (space !== b.space_id || data?.member_id !== b.member_id || data.binding_rev !== b.binding_rev) throw deny()
    const { client_request_id: req, body } = data
    if (!validId(req) || typeof body !== 'string' || !body.trim() || body.length > 4000 ||
        Object.keys(data).length !== 4) throw new CoreError('invalid_input', 400)
    return atomic(this.db, () => {
      const binding = this.check()
      const hash = digest(JSON.stringify([space,b.member_id,b.binding_rev,body]))
      const old = this.db.prepare('SELECT * FROM requests WHERE principal=? AND client_request_id=?').get(operator, req)
      if (old) {
        this.ledger.space(old.space_id)
        if (!this.ledger.canRead(old.space_id,operator,old.result_id) &&
            old.kind !== 'task') throw deny()
        if (old.kind !== 'turn' || old.digest !== hash) throw new CoreError('request_conflict', 409)
        return { attempt: this.view(space).find(t => t.message_id === old.result_id && !t.resumed_from), deduplicated: true }
      }
      if(this.ledger.preferences?.guard(b.platform)?.stopped)throw new CoreError('quota_limit',409)
      if (status === 'busy') throw new CoreError('member_busy', 409)
      if (status !== 'ready' || binding.paused_by || this.pending()) throw new CoreError('not_ready', 409)
      const key = randomUUID()
      const attempt = randomUUID()
      const prompt = project(this.ledger.preferences?.decorate(b)??b, attempt, body, this.ledger.language)
      const at = now()
      this.db.prepare('INSERT INTO requests VALUES(?,?,?,?,?,?,?)').run(space, operator, req, 'turn', hash, key, at)
      const name = this.db.prepare('SELECT display_name FROM members WHERE member_id=?').get(operator).display_name
      this.writeMessage(key, req, operator, name, body, null)
      this.db.prepare(`INSERT INTO native_turns(attempt_id,action_id,client_request_id,space_id,member_id,
        binding_rev,message_id,created_at,state,prompt_hash) VALUES(?,?,?,?,?,?,?,?,'submitted',?)`)
        .run(attempt, randomUUID(), req, space, b.member_id, b.binding_rev, key, at, digest(prompt))
      record(this.db, space, 'turn.submitted', attempt, { request: req, projection_hash: digest(prompt) })
      this.bump()
      return { attempt: this.view(space)[0], deduplicated: false, prompt }
    })
  }

  /** An answer that was good and only went back for something to add: it stands as it was when the rest never comes. */
  keep(id, answer, amendments) {
    this.db.prepare('INSERT OR REPLACE INTO turn_spares VALUES(?,?,?)').run(id,JSON.stringify(answer),amendments)
  }
  settleWithSpare(id, state) {
    if (!['ended_without_reply','withheld','unknown_outcome'].includes(state) || this.db.isTransaction) return false
    const spare=this.db.prepare('SELECT * FROM turn_spares WHERE attempt_id=?').get(id)
    if (!spare) return false
    const turn=this.get(id)
    const drop=() => this.db.prepare('DELETE FROM turn_spares WHERE attempt_id=?').run(id)
    // Told to stop, or given something new in between, the member no longer stands by what it said before.
    if (turn.control || turn.mixed || turn.amendments!==spare.amendments) { drop(); return false }
    try { this.finish(id,JSON.parse(spare.answer),'session.prompt') } catch { return false } finally { drop() }
    return ['replied','legitimate_silence'].includes(this.get(id).state)
  }
  state(id, state, detail = {}) {
    if (this.settleWithSpare(id,state)) return
    atomic(this.db, () => {
      const turn = this.get(id)
      if(turn.state==='resumed')return
      if(state!=='running')this.db.prepare('DELETE FROM turn_spares WHERE attempt_id=?').run(id)
      this.db.prepare('UPDATE native_turns SET state=?,reason=? WHERE attempt_id=?').run(state, detail.reason ?? null, id)
      record(this.db, turn.space_id, 'turn.' + state, id, detail)
      this.bump()
    })
  }

  /** What was surely never handed over waits again. Not without end: a platform that keeps failing to take it is said to fail. */
  putBack(id) {
    const { ledger, db } = this, turn = this.get(id)
    if (!ledger.book || db.prepare("SELECT count(*) n FROM native_turns WHERE member_id=? AND space_id=? AND message_id=? AND reason='not_sent'")
      .get(turn.member_id, turn.space_id, turn.message_id).n >= 5) return false
    atomic(db, () => {
      record(db, turn.space_id, 'turn.not_sent', id, { batch: ledger.book.giveBack(id, 'not_sent') })
      this.bump()
    })
    return true
  }

  // Local acknowledgement only. It does not need a live platform grant and
  // cannot enable a replacement binding, clear a pause or publish anything.
  settle(id) {
    atomic(this.db, () => {
      const turn = this.pending()
      const b = this.binding
      if (!turn || turn.attempt_id !== id || turn.member_id !== b.member_id || turn.space_id !== b.space_id ||
          turn.reply_message_id || !this.view(b.space_id).some(item => item.attempt_id === id)) {
        throw new CoreError('not_active', 409)
      }
      this.ledger.space(b.space_id, true)
      this.db.prepare("UPDATE native_turns SET state='settled',reason='operator_settled' WHERE attempt_id=?").run(id)
      record(this.db, b.space_id, 'turn.settled', id, {
        actor: operator, binding_rev: turn.binding_rev, reason: 'operator_settled', previous_reason: turn.reason,
      })
      this.bump()
    })
  }

  pause(id, control) {
    atomic(this.db, () => {
      const b = control === 'stop_now' ? this.binding : this.check()
      this.db.prepare('UPDATE native_bindings SET paused_by=? WHERE space_id=? AND member_id=? AND binding_rev=?')
        .run(control ? operator : null, b.space_id, b.member_id, b.binding_rev)
      this.db.prepare('UPDATE native_turns SET control=? WHERE attempt_id=?').run(control, id)
      record(this.db, b.space_id, control ?? 'resumed', id)
      this.bump()
    })
  }

  finish(id, result, source, pure=false) {
    const b = this.binding
    let mayAct=false
    if (this.ledger.memory && (result.memories||result.tidied)) this.ledger.memory.mount(b.member_id)
    const {dispatch}=this.ledger
    if (dispatch) dispatch.pressing=null
    atomic(this.db, () => {
      const turn = this.get(id)
      if (turn.reply_message_id || !['submitted','running','unknown_outcome','withheld'].includes(turn.state)) return
      this.check()
      if (this.ledger.space(b.space_id).state==='archived') {
        this.db.prepare("UPDATE native_turns SET state='withheld',reason='space_archived' WHERE attempt_id=?").run(id)
        record(this.db,b.space_id,'turn.withheld',id,{reason:'space_archived'})
        this.bump()
        return
      }
      const inputs = JSON.parse(turn.inputs)
      for (const input of inputs.length ? inputs : [turn.message_id]) {
        for (const reader of [operator, b.member_id]) {
          if (!this.db.prepare('SELECT 1 FROM readers WHERE space_id=? AND message_id=? AND member_id=?')
            .get(b.space_id, input, reader)) throw deny()
        }
      }
      this.ledger.team.note(b.member_id,result.about)
      if (result.kind==='claim') {
        this.db.prepare("UPDATE native_turns SET state='ended_without_reply',reason='claim_declined' WHERE attempt_id=?").run(id)
        record(this.db,b.space_id,'work.declined',id)
        this.bump()
        return
      }
      if (result.kind==='recall') {
        this.db.prepare("UPDATE native_turns SET state='ended_without_reply',reason='lookup_unavailable' WHERE attempt_id=?").run(id)
        record(this.db,b.space_id,'turn.ended_without_reply',id,{reason:'lookup_unavailable'})
        this.bump()
        return
      }
      const stop = turn.control === 'stop_checkpoint'
      if (turn.control === 'stop_now' || (turn.mixed && source !== 'group_tool')) throw deny()
      const last = lastChange(turn)
      if (last && result.change === last.tag) {
        this.db.prepare("UPDATE native_turns SET amendment_state='acknowledged' WHERE attempt_id=?").run(id)
      }
      if (!stop && !turn.control && !turn.mixed && !result.redacted && source==='session.prompt' &&
          this.ledger.book?.finish(b,turn,result,pure && !this.db.prepare('SELECT 1 FROM turn_resumptions WHERE successor=?').get(id))) { this.bump();return }
      if (result.kind==='select') {
        this.db.prepare("UPDATE native_turns SET state='ended_without_reply',reason='selection_deferred' WHERE attempt_id=?").run(id)
        this.bump()
        return
      }
      if (result.kind==='silence' && result.work?.action==='open' && !turn.control && !turn.mixed &&
          !b.paused_by && source==='session.prompt' && inputs.length && this.ledger.space(b.space_id).state==='active') {
        this.ledger.claims.request(turn,result.work)
      }
      let reply = null
      if (result.kind === 'reply') {
        reply = randomUUID()
        this.writeMessage(reply, null, b.member_id, this.ledger.preferences?.decorate(b).display_name??b.display_name, result.reply, turn.message_id)
        if (!stop) this.ledger.questions.take(b.space_id,b.member_id,reply,result)
        if (inputs.length) {
          for (const input of inputs) this.db.prepare('INSERT OR IGNORE INTO sources VALUES(?,?,?)')
            .run(b.space_id, reply, input)
          this.ledger.share(b.space_id,reply)
          this.ledger.dispatch.look.answered(turn,reply)
          if (!stop && !turn.mixed && !turn.control && source==='session.prompt') this.ledger.talk.take(turn,result)
          if (!turn.mixed&&!turn.control&&!result.redacted&&!b.paused_by&&source==='session.prompt') {
            this.ledger.claims?.finish(turn,result,reply)
          }
          this.ledger.dispatch.reply(b.space_id, reply, b.member_id, result, inputs, id)
        }
      }
      if (source==='session.prompt' && !turn.mixed && !turn.control && !result.redacted) {
        const audit=seenNotesAudit(this.db,turn,result.memories)
        this.ledger.memory?.finish(b,turn,{...result,memories:audit.notes,memory_audit:audit})
        this.ledger.memory?.tidy.take(b,turn,result.tidied)
      }
      if (source==='session.prompt' && !stop && !turn.mixed && !turn.control && !result.redacted) this.ledger.board?.take(turn,result,reply)
      const checkpoint = result.checkpoint
      if (checkpoint) this.db.prepare('INSERT INTO candidates VALUES(?,?,?,?,?)')
        .run(id, b.space_id, b.member_id, JSON.stringify(checkpoint), now())
      const state = stop ? (checkpoint ? 'stopped' : 'withheld') : reply ? 'replied' : 'legitimate_silence'
      const reason = state === 'withheld' ? 'checkpoint_missing' : result.redacted ? 'redacted' : null
      this.db.prepare('UPDATE native_turns SET state=?,reason=?,reply_message_id=?,checkpoint=? WHERE attempt_id=?')
        .run(state, reason, reply, checkpoint && JSON.stringify(checkpoint), id)
      this.db.prepare('DELETE FROM turn_spares WHERE attempt_id=?').run(id)
      if (state==='legitimate_silence' && !turn.control && !turn.mixed && source==='session.prompt') this.ledger.claims.silent(turn)
      if (!stop && !turn.control && source==='session.prompt') this.ledger.book?.called(b,turn)
      record(this.db, b.space_id, 'turn.' + state, id, { source, reply, kind: result.kind, reason })
      mayAct=!!result.room_action && !this.ledger.preferences?.guard(this.ledger.dispatch.get(b.space_id,b.member_id)?.carrier?.platform??b.platform)?.stopped && source==='session.prompt' && !turn.mixed && !turn.control &&
        !b.paused_by && !result.redacted && this.ledger.space(b.space_id).state==='active'
      this.bump()
    })
    const pressing=dispatch?.pressing
    if (pressing) {
      dispatch.pressing=null
      dispatch.interject.urgent(pressing.space,pressing.id,pressing.called,pressing.asked)
    }
    if (mayAct) {
      try {
        const {session_action,...action}=result.room_action
        const room=this.ledger.act(b,id,action)
        if (['create','join'].includes(action.action)) this.ledger.book?.room(b,room,session_action)
        record(this.db,b.space_id,'room.action_applied',id)
        this.ledger.dispatch.changed(this.ledger.space(room),'membership')
      } catch {
        record(this.db,b.space_id,'room.action_denied',id)
      }
    }
  }
}
