import { randomUUID } from 'node:crypto'
import { NativeSession } from './native.mjs'
import { atomic, CoreError, record } from './storage.mjs'

const key = (space, member) => JSON.stringify([space, member])

// Routing and the message append are one transaction. Only the timer below
// crosses the platform boundary, after a second transaction reserves the batch.
export class Dispatch {
  sessions = new Map()
  constructor(ledger, changed, notify, factory, { quiet = 2000, limit = 8000 } = {}) {
    this.ledger = ledger
    this.db = ledger.db
    this.changed = changed
    this.notify = notify
    this.factory = factory
    this.quiet = quiet
    this.limit = limit
    ledger.dispatch = this
  }

  add(config) {
    const id = key(config.space_id, config.member_id)
    if (this.sessions.has(id)) return
    const session = new NativeSession(this.ledger, config, (space, reason) => {
      this.changed(space, reason)
      this.schedule()
    }, this.notify, this.factory)
    this.sessions.set(id, session)
  }

  start() {
    for (const session of this.sessions.values()) void session.start()
    this.schedule()
  }

  async close() {
    this.closed = true
    clearTimeout(this.timer)
    await Promise.all([...this.sessions.values()].map(s => s.close()))
  }

  get count() {
    return [...this.sessions.values()].filter(s => ['ready','busy'].includes(s.status)).length
  }

  members(space) {
    return [...this.sessions.values()].map(s => s.member(space)).filter(Boolean)
  }

  roster(space) {
    return this.members(space).filter(m => m.tier).map(({ member_id, display_name }) => ({ member_id, display_name }))
  }

  view(space) {
    const members = this.members(space)
    const attempts = this.sessions.values().next().value?.turns.view(space) ?? []
    return { members, attempts, binding: members.length === 1 ? members[0] : null }
  }

  command(msg) {
    let space = msg.space_id
    let member = msg.member_id
    if (msg.type !== 'permission.mode') {
      const row = this.db.prepare('SELECT space_id,member_id FROM native_turns WHERE attempt_id=?')
        .get(typeof msg.attempt_id === 'string' ? msg.attempt_id : '')
      if (!row || (space && space !== row.space_id) || (member && member !== row.member_id)) throw new CoreError('forbidden',403)
      space = row.space_id
      member = row.member_id
    }
    const matches = [...this.sessions.values()].filter(s => s.binding.member_id === member &&
      (space === undefined || space === s.binding.space_id))
    if (matches.length !== 1) throw new CoreError('forbidden',403)
    return matches[0].command(msg)
  }

  deliveries(space, id) {
    return this.db.prepare("SELECT d.member_id,d.mode,d.attempt_id,CASE WHEN d.mode='summary' AND t.attempt_id IS NOT NULL " +
      "THEN 'included' ELSE coalesce(t.state,d.state) END state FROM deliveries d LEFT JOIN native_turns t USING(attempt_id) " +
      "WHERE d.space_id=? AND d.message_id=? ORDER BY d.rowid").all(space, id)
  }

  reply(space, id, author, answer, inputs, attempt) {
    const audience = this.roster(space).filter(m => m.member_id !== author && inputs.every(source =>
      this.db.prepare('SELECT 1 FROM readers WHERE space_id=? AND message_id=? AND member_id=?')
        .get(space,source,m.member_id)))
    const tokens = [...answer.reply.matchAll(/(?:^|\s)@([^\s,，。！？:：]+)/gu)].map(m => m[1])
    const mentions = audience.filter(m => Array.isArray(answer.mentions) ? answer.mentions.includes(m.member_id)
      : tokens.includes(m.member_id) || (tokens.includes(m.display_name) &&
        audience.filter(a => a.display_name === m.display_name).length === 1)).map(m => m.member_id)
    this.db.prepare('UPDATE messages SET mentions=? WHERE space_id=? AND message_id=?')
      .run(JSON.stringify(mentions), space, id)
    // Follow the causal chain of wakeups, excluding passive summaries. A member
    // already addressed on that chain cannot be woken by another member again.
    const ancestors = this.db.prepare("WITH RECURSIVE chain(id) AS (SELECT message_id FROM deliveries " +
      "WHERE attempt_id=? AND mode<>'summary' UNION " +
      "SELECT s.source_id FROM sources s JOIN chain c ON s.message_id=c.id JOIN native_turns t " +
      "ON t.reply_message_id=s.message_id JOIN deliveries d ON d.attempt_id=t.attempt_id " +
      "AND d.message_id=s.source_id WHERE s.space_id=? AND d.mode<>'summary') " +
      "SELECT DISTINCT member_id FROM deliveries JOIN chain ON id=message_id WHERE space_id=? AND mode<>'summary'")
      .all(attempt,space,space).map(r => r.member_id)
    this.route(space,id,mentions.filter(m => !ancestors.includes(m)),audience.map(m => m.member_id))
  }

  route(space, id, mentions, replyAudience = null) {
    const db = this.db
    const at = Date.now()
    const direct = this.ledger.space(space).kind === 'direct'
    const members = this.members(space).filter(m => m.tier && (!replyAudience || replyAudience.includes(m.member_id)))
    if (members.every(m => m.state === 'unavailable')) return
    let duty
    if (!direct && !replyAudience && !mentions.length) {
      const last = db.prepare("SELECT * FROM deliveries WHERE space_id=? AND mode='duty' ORDER BY rowid DESC LIMIT 1")
        .get(space)
      const index = members.findIndex(m => m.member_id === last?.member_id)
      const rotated = [...members.slice(index + 1), ...members.slice(0, index + 1)]
      const available = rotated.find(m => m.state === 'ready') ?? rotated.find(m => m.state === 'busy') ?? rotated[0]
      duty = index >= 0 && last.state === 'queued' && last.due_ms > at ? members[index] : available
    }
    for (const m of members) {
      const mode = direct || mentions.includes(m.member_id) ? 'full' : m === duty ? 'duty' : 'summary'
      const args = [space,m.member_id,m.binding_rev,m.policy_rev]
      let batch = null
      let due = null
      if (mode !== 'summary') {
        const tail = db.prepare("SELECT batch,due_ms FROM deliveries WHERE space_id=? AND member_id=? " +
          "AND binding_rev=? AND policy_rev=? AND state='queued' AND due_ms>? ORDER BY rowid DESC LIMIT 1")
          .get(...args,at)
        batch = tail?.batch ?? randomUUID()
        const first = db.prepare('SELECT min(created_ms) at FROM deliveries WHERE batch=?').get(batch).at ?? at
        due = Math.min(first + this.limit, at + this.quiet)
        db.prepare('UPDATE deliveries SET due_ms=? WHERE batch=?').run(due,batch)
      }
      db.prepare('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space,id,m.member_id)
      db.prepare('INSERT INTO deliveries(space_id,member_id,binding_rev,policy_rev,message_id,mode,created_ms,due_ms,batch) ' +
        'VALUES(?,?,?,?,?,?,?,?,?)').run(...args,id,mode,at,due,batch)
    }
  }

  schedule() {
    clearTimeout(this.timer)
    if (this.closed) return
    let next = Infinity
    for (const s of this.sessions.values()) {
      if (s.status !== 'ready') continue
      const b = s.binding
      const row = this.db.prepare("SELECT min(due_ms) due FROM deliveries WHERE space_id=? AND member_id=? AND state='queued'")
        .get(b.space_id,b.member_id)
      if (row.due != null) next = Math.min(next,row.due)
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.flush(), Math.max(0,next - Date.now()))
  }

  flush() {
    if (this.closed) return
    for (const s of this.sessions.values()) {
      if (s.status !== 'ready') continue
      const b = s.binding
      const rows = this.db.prepare("SELECT d.rowid AS pos,d.*,m.author_name,m.body,m.client_request_id FROM deliveries d " +
        "JOIN messages m USING(space_id,message_id) WHERE d.space_id=? AND d.member_id=? AND d.state='queued' " +
        "ORDER BY d.rowid").all(b.space_id,b.member_id)
      const first = rows.find(r => r.batch)
      if (!first || first.due_ms > Date.now()) continue
      const job = atomic(this.db, () => {
        const last = rows.find(r => r.batch && r.batch !== first.batch)?.pos ?? Infinity
        const selected = rows.filter(r => r.batch === first.batch || (!r.batch && r.pos < last))
        const visible = new Set(this.ledger.snapshot(b.space_id).messages.map(m => m.message_id))
        const valid = selected.filter(r => {
          if (r.binding_rev === b.binding_rev && r.policy_rev === b.policy_rev && visible.has(r.message_id) &&
              this.db.prepare("SELECT 1 FROM readers WHERE space_id=? AND message_id=? AND member_id=?")
                .get(b.space_id,r.message_id,b.member_id)) return true
          this.db.prepare("UPDATE deliveries SET state='blocked' WHERE rowid=?").run(r.pos)
          record(this.db,b.space_id,'dispatch.blocked',r.message_id,{ member_id:b.member_id })
          s.turns.bump()
          return false
        })
        if (valid.some(r => r.batch)) return s.turns.claim(valid)
      })
      if (job) s.dispatch(job)
      else this.changed(this.ledger.space(b.space_id),'native')
    }
    this.schedule()
  }
}
