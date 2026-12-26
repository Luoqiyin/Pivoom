import { Attachments, limits } from './attachments.mjs'
import { randomUUID } from 'node:crypto'
import { operator } from '../group/state.mjs'
import { atomic, CoreError, createSpace, digest, now, record, validId } from './storage.mts'

import { Rooms } from './rooms.mjs'
import { Questions } from './questions.mjs'
import { Customization } from './customization.mts'

const missing = () => new CoreError('not_found', 404)
const invalid = () => new CoreError('invalid_input', 400)
const fields = (obj, allowed) => {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj) ||
      Object.keys(obj).some(key => !allowed.includes(key))) throw invalid()
}
function trimmed(value, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw invalid()
  return value.trim()
}

function normalize(kind, data) {
  const id = data?.client_request_id
  if (!validId(id)) throw invalid()
  if (kind === 'task') {
    fields(data, ['client_request_id', 'title'])
    return { id, title: trimmed(data.title, 200) }
  }
  if (kind !== 'message') throw invalid()
  fields(data, ['client_request_id', 'body', 'reply_to_message_id', 'mentioned_member_ids', 'local_only', 'attachment_ids','private_memory','pick','plan'])
  const { mentioned_member_ids: mentions = [], reply_to_message_id: quote = null, local_only: local = false } = data
  if (typeof local !== 'boolean' || !Array.isArray(mentions) || mentions.length > 100 || !mentions.every(validId) ||
      (quote !== null && !validId(quote))) throw invalid()
  if (data.private_memory!==undefined && typeof data.private_memory!=='boolean') throw invalid()
  if (data.pick!==undefined && !(Number.isInteger(data.pick) && data.pick>=0 && data.pick<6 && quote!==null)) throw invalid()
  const {attachment_ids:ids=[]}=data
  if (!Array.isArray(ids) || ids.length>limits.max_files || !ids.every(validId) || new Set(ids).size!==ids.length) throw invalid()
  const body=ids.length && (data.body===undefined || data.body==='') ? '' : trimmed(data.body,4000)
  const {plan}=data
  // The user starts something that takes several steps: one member leads it, and the steps may come along already.
  if (plan!==undefined) {
    fields(plan,['steps'])
    if (local || !body || new Set(mentions).size!==1 || plan.steps!==undefined && !(Array.isArray(plan.steps) && plan.steps.length)) throw invalid()
  }
  return { id, body, mentions: [...new Set(mentions)].sort(), quote, local, ...(ids.length?{ids}:{}), ...(data.private_memory?{private_memory:true}:{}), ...(data.pick!==undefined?{pick:data.pick}:{}), ...(plan?{plan}:{}) }
}

// The only HTTP principal in P0 is the local operator. No caller-provided identity.
export class Ledger extends Rooms {
  files = new Attachments(this)
  questions = new Questions(this)
  customization = new Customization(this)

  direct(data) {
    fields(data, ['peer_id'])
    if (!validId(data.peer_id)) throw invalid()
    return atomic(this.db, () => {
      const peer = this.list().members.find(m => m.member_id === data.peer_id && m.member_id !== operator)
      if (!peer) throw missing()
      const existing = this.db.prepare('SELECT space_id FROM spaces WHERE peer_id=?').get(data.peer_id)
      if (existing) return { space: this.space(existing.space_id, true), created: false }
      const id = randomUUID()
      createSpace(this.db, id, 'direct', peer.display_name, [operator, data.peer_id], data.peer_id)
      return { space: this.space(id), created: true }
    })
  }

  // The user needs no longer to be asked. Nobody is told and nothing runs.
  dismiss(id, key) {
    return atomic(this.db, () => {
      const before = this.message(id,key)
      if (!before.ask) throw missing()
      if (this.questions.dismiss(id,key)) this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(id)
      return { message:this.message(id,key), space:this.space(id) }
    })
  }

  withdrawn(id,key) {
    return this.query("SELECT 1 FROM receipts WHERE space_id=? AND subject_id=? AND kind='message.withdrawn'").get(id,key)
  }

  withdraw(id,key) {
    return atomic(this.db,()=>{
      const space=this.space(id,true)
      if (this.withdrawn(id,key)) return {withdrawn:true,deduplicated:true}
      if (space.state==='archived') throw new CoreError('space_archived',409)
      const message=this.message(id,key)
      if (message.author_id!==operator || message.status!=='posted') throw missing()
      // Claim reserves every input, even a summary folded into another turn.
      if (message.deliveries.some(d=>d.attempt_id) ||
          this.query("SELECT 1 FROM native_turns t,json_each(t.inputs) i WHERE t.space_id=? AND t.state='selected' AND t.reason IS NOT 'not_sent' AND i.value=?").get(id,key) ||
          this.query("SELECT 1 FROM native_turns WHERE space_id=? AND message_id=? AND reason IS NOT 'not_sent'").get(id,key)) {
        throw new CoreError('already_started',409)
      }
      this.query("UPDATE deliveries SET state='withdrawn',due_ms=NULL,batch=NULL WHERE space_id=? AND message_id=?").run(id,key)
      this.query('UPDATE attachments SET message_id=NULL,position=NULL WHERE space_id=? AND message_id=?').run(id,key)
      this.query('DELETE FROM room_posts WHERE space_id=? AND message_id=?').run(id,key)
      this.query('DELETE FROM readers WHERE space_id=? AND message_id=?').run(id,key)
      // Preserve foreign keys, read pointers and the original request reservation.
      this.query("UPDATE messages SET body='',mentions='[]',reply_to_message_id=NULL,posted=0 WHERE space_id=? AND message_id=?").run(id,key)
      const ask=this.query("UPDATE questions SET state='open',answer_message_id=NULL,closed_at=NULL WHERE space_id=? AND answer_message_id=? AND state='answered' RETURNING message_id").get(id,key)
      if (ask) {
        record(this.db,id,'question.reopened',ask.message_id,{withdrawn:key})
        this.memory?.unchosen(id,ask.message_id)
      }
      const {revision}=this.query('UPDATE spaces SET revision=revision+1 WHERE space_id=? RETURNING revision').get(id)
      record(this.db,id,'message.withdrawn',key,{revision,actor:operator})
      return {withdrawn:true,deduplicated:false}
    })
  }

  /** also: what else belongs to the same change as the message, done once it is there. */
  submit(id, kind, data, also) {
    return atomic(this.db, () => {
      const space=this.space(id,true)
      if (space.state==='archived') throw new CoreError('space_archived',409)
      const input = normalize(kind, data)
      const hash = digest(JSON.stringify(input))
      const prev = this.db.prepare('SELECT * FROM requests WHERE principal=? AND client_request_id=?')
        .get(operator, input.id)
      if (prev) {
        this.space(prev.space_id)
        if (prev.kind==='room') throw new CoreError('request_conflict',409)
        if (prev.kind==='message' && this.withdrawn(prev.space_id,prev.result_id)) {
          throw new CoreError(prev.space_id===id && prev.digest===hash?'message_withdrawn':'request_conflict',409)
        }
        const original = prev.kind === 'task'
          ? this.db.prepare(`SELECT space_id,task_id,client_request_id,title,status,created_at
              FROM tasks WHERE space_id=? AND task_id=?`).get(prev.space_id, prev.result_id)
          : this.message(prev.space_id,prev.result_id)
        if (!original) throw missing()
        const legacy = prev.kind === 'legacy' && kind === 'message' && !input.local
        const { local, ...oldShape } = input
        if (prev.space_id !== id || (!legacy && prev.kind !== kind) ||
            prev.digest !== (legacy ? digest(JSON.stringify(oldShape)) : hash)) {
          throw new CoreError('request_conflict', 409)
        }
        return { [kind]: original, deduplicated: true }
      }

      const key = randomUUID()
      const time = now()
      const db = this.db
      const request = { space_id: id, client_request_id: input.id, created_at: time }
      db.prepare('INSERT INTO requests VALUES(?,?,?,?,?,?,?)').run(id, operator, input.id, kind, hash, key, time)
      let result
      if (kind === 'task') {
        result = { ...request, task_id: key, title: input.title, status: 'registered' }
        db.prepare(`INSERT INTO tasks(space_id,task_id,client_request_id,author_id,title,created_at,status)
          VALUES(?,?,?,?,?,?,?)`).run(id, key, input.id, operator, input.title, time, result.status)
      } else {
        if (input.quote && !this.canRead(id,operator,input.quote)) throw missing()
        const audience = db.prepare('SELECT member_id FROM grants WHERE space_id=? AND can_read=1')
          .all(id).map(g => g.member_id)
        // An expired binding visible in this lobby can be named even before
        // its first successful install. Keep the reference, never add a grant.
        const expired = id === 'lobby' && input.mentions.length
          ? this.dispatch.members(id).filter(m=>m.reason==='expired').map(m=>m.member_id) : []
        if (space.kind==='room') {
          for (const m of input.mentions) if (!audience.includes(m)) {
            this.invite(id,m,operator)
            audience.push(m)
          }
        }
        if (input.mentions.some(m => m === operator || (!audience.includes(m) && !expired.includes(m)))) throw missing()
        const name = db.prepare('SELECT display_name FROM members WHERE member_id=?').get(operator).display_name
        result = { ...request, message_id: key, body: input.body, author_id: operator, author_name: name,
          mentioned_member_ids: input.mentions, reply_to_message_id: input.quote, status: 'local_only' }
        db.prepare(`INSERT INTO messages(space_id,message_id,client_request_id,author_id,author_name,
          body,created_at,reply_to_message_id,mentions,status) VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(id, key, input.id, operator, name, input.body, time, input.quote, JSON.stringify(input.mentions), result.status)
        // Known from the first moment, before anything below takes the words for the user's.
        const lent=this.schedules?.mark(key,input.id)
        db.prepare('INSERT INTO readers VALUES(?,?,?)').run(id, key, operator)
        if (input.ids) result.attachments=this.files.link(id,key,input.ids)
        if (!input.local) {
          db.prepare('UPDATE messages SET posted=1 WHERE space_id=? AND message_id=?').run(id,key)
          result.status = 'posted'
          this.memory?.observe(id,key,input.body,input.private_memory)
          this.share(id,key)
          if (input.quote && this.questions.answer(id,input.quote,key)) this.memory?.chosen(id,input.quote,key,input.pick)
          if (!lent) this.claims?.heard(id)
          this.dispatch.route(id,key,input.mentions)
          if (input.plan) this.claims.launch(id,key,input.mentions[0],input.plan.steps)
          also?.(result)
        }
        result.deliveries = this.dispatch?.deliveries(id,key) ?? []
      }
      const { revision } = db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=? RETURNING revision').get(id)
      record(db, id, kind + '.' + result.status, key, { client_request_id: input.id, revision })
      return { [kind]: result, deduplicated: false }
    })
  }
}
