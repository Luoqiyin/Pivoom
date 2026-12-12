import { randomUUID } from 'node:crypto'
import { operator } from '../group/state.mjs'
import { atomic, CoreError, createSpace, digest, now, record, validId } from './storage.mjs'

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
  fields(data, ['client_request_id', 'body', 'reply_to_message_id', 'mentioned_member_ids', 'local_only'])
  const { mentioned_member_ids: mentions = [], reply_to_message_id: quote = null, local_only: local = false } = data
  if (typeof local !== 'boolean' || !Array.isArray(mentions) || mentions.length > 100 || !mentions.every(validId) ||
      (quote !== null && !validId(quote))) throw invalid()
  return { id, body: trimmed(data.body, 4000), mentions: [...new Set(mentions)].sort(), quote, local }
}

// The only HTTP principal in P0 is the local operator. No caller-provided identity.
export class Ledger {
  constructor(db) { this.db = db }

  space(id, write = false) {
    const result = this.db.prepare(`SELECT s.space_id,kind,title,s.revision,g.can_write
      FROM spaces s JOIN grants g USING(space_id)
      WHERE s.space_id=? AND g.member_id=? AND g.can_read=1 AND kind IN ('lobby','direct')`).get(id, operator)
    if (!result || (write && !result.can_write)) throw missing()
    const { can_write, ...space } = result
    return space
  }

  list() {
    const spaces = this.db.prepare(`SELECT s.space_id,kind,title,s.revision FROM spaces s
      JOIN grants g USING(space_id) WHERE member_id=? AND can_read=1
      AND kind IN ('lobby','direct') ORDER BY s.rowid`).all(operator)
    const members = this.db.prepare(`SELECT DISTINCT m.* FROM members m
      JOIN grants g USING(member_id) JOIN grants own USING(space_id)
      JOIN spaces s USING(space_id) WHERE own.member_id=? AND own.can_read=1 AND g.can_read=1
      AND s.kind IN ('lobby','direct') ORDER BY m.rowid`).all(operator)
    return { spaces, members }
  }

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

  // Dependencies point backwards. One ordered pass also suppresses indirect replies to revoked input.
  #messages(id) {
    const sources = new Map()
    for (const row of this.db.prepare('SELECT * FROM sources WHERE space_id=?').iterate(id)) {
      if (!sources.has(row.message_id)) sources.set(row.message_id, [])
      sources.get(row.message_id).push(row.source_id)
    }
    const visible = new Map()
    const rows = this.db.prepare(`SELECT m.space_id,m.message_id,m.client_request_id,author_id,author_name,
      body,m.created_at,reply_to_message_id,mentions,
      CASE WHEN m.posted=1 THEN 'posted' WHEN EXISTS(SELECT 1 FROM native_turns t
        WHERE t.message_id=m.message_id AND t.space_id=m.space_id AND t.inputs='[]') THEN 'submitted'
           WHEN reply.attempt_id IS NOT NULL THEN 'native_reply' ELSE m.status END AS status
      FROM messages m JOIN readers r USING(space_id,message_id)
      LEFT JOIN native_turns reply ON reply.space_id=m.space_id AND reply.reply_message_id=m.message_id
      WHERE m.space_id=? AND r.member_id=? ORDER BY m.rowid`).iterate(id, operator)
    for (const { mentions, ...message } of rows) {
      if (sources.get(message.message_id)?.some(source => !visible.has(source))) continue
      if (!visible.has(message.reply_to_message_id)) message.reply_to_message_id = null
      visible.set(message.message_id, { ...message, mentioned_member_ids: JSON.parse(mentions),
        deliveries: this.dispatch?.deliveries(id,message.message_id) ?? [] })
    }
    return visible
  }

  snapshot(id) {
    const space = this.space(id)
    const messages = [...this.#messages(id).values()]
    const tasks = this.db.prepare(`SELECT space_id,task_id,client_request_id,title,status,created_at
      FROM tasks WHERE space_id=? ORDER BY rowid`).all(id)
    return { space, messages, tasks }
  }

  submit(id, kind, data) {
    return atomic(this.db, () => {
      this.space(id, true)
      const input = normalize(kind, data)
      const hash = digest(JSON.stringify(input))
      const prev = this.db.prepare('SELECT * FROM requests WHERE principal=? AND client_request_id=?')
        .get(operator, input.id)
      if (prev) {
        this.space(prev.space_id)
        const original = prev.kind === 'task'
          ? this.db.prepare(`SELECT space_id,task_id,client_request_id,title,status,created_at
              FROM tasks WHERE space_id=? AND task_id=?`).get(prev.space_id, prev.result_id)
          : this.#messages(prev.space_id).get(prev.result_id)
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
        if (input.quote && !this.#messages(id).has(input.quote)) throw missing()
        const audience = db.prepare('SELECT member_id FROM grants WHERE space_id=? AND can_read=1')
          .all(id).map(g => g.member_id)
        // An expired binding visible in this lobby can be named even before
        // its first successful install. Keep the reference, never add a grant.
        const expired = id === 'lobby' && input.mentions.length
          ? this.dispatch.members(id).filter(m=>m.reason==='expired').map(m=>m.member_id) : []
        if (input.mentions.some(m => m === operator || (!audience.includes(m) && !expired.includes(m)))) throw missing()
        const name = db.prepare('SELECT display_name FROM members WHERE member_id=?').get(operator).display_name
        result = { ...request, message_id: key, body: input.body, author_id: operator, author_name: name,
          mentioned_member_ids: input.mentions, reply_to_message_id: input.quote, status: 'local_only' }
        db.prepare(`INSERT INTO messages(space_id,message_id,client_request_id,author_id,author_name,
          body,created_at,reply_to_message_id,mentions,status) VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(id, key, input.id, operator, name, input.body, time, input.quote, JSON.stringify(input.mentions), result.status)
        db.prepare('INSERT INTO readers VALUES(?,?,?)').run(id, key, operator)
        if (!input.local) {
          db.prepare('UPDATE messages SET posted=1 WHERE space_id=? AND message_id=?').run(id,key)
          result.status = 'posted'
          this.dispatch.route(id,key,input.mentions)
        }
        result.deliveries = this.dispatch?.deliveries(id,key) ?? []
      }
      const { revision } = db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=? RETURNING revision').get(id)
      record(db, id, kind + '.' + result.status, key, { client_request_id: input.id, revision })
      return { [kind]: result, deduplicated: false }
    })
  }
}
