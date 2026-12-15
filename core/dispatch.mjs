import { FirstLook } from './first-look.mjs'
import { limits } from './attachments.mjs'
import { Turns } from './turns.mjs'
import { operator } from '../group/state.mjs'
import { randomUUID } from 'node:crypto'
import { NativeSession } from './native.mjs'
import { atomic, CoreError, record } from './storage.mjs'

const key = (space, member) => JSON.stringify([space, member])

// Resolve names against the roster before filtering recipients. A longer,
// ineligible name must never accidentally activate a shorter one.
function textMentions(text, roster) {
  const names = new Map()
  for (const {member_id,display_name} of roster) {
    for (const name of [display_name,member_id]) {
      if (!name) continue
      if (!names.has(name)) names.set(name,member_id)
      else if (names.get(name) !== member_id) names.set(name,null)
    }
  }
  const longest = [...names.keys()].sort((a,b)=>b.length-a.length)
  const matched = new Set()
  for (let at=text.indexOf('@'); at!==-1; at=text.indexOf('@',at+1)) {
    const name = longest.find(n=>text.startsWith(n,at+1))
    if (!name) continue
    if (/[a-z0-9_]$/i.test(name) && /[a-z0-9_]/i.test(text.charAt(at+1+name.length))) continue
    if (names.get(name)) matched.add(names.get(name))
  }
  return [...matched]
}

// Routing and the message append are one transaction. Only the timer below
// crosses the platform boundary, after a second transaction reserves the batch.
export class Dispatch {
  sessions = new Map()
  #resumeAt=0
  constructor(ledger, changed, notify, factory, { quiet = 2000, limit = 8000, firstLookMs=30000, workInterval=15000, workClock=Date.now } = {}, routing = []) {
    this.routing = Array.isArray(routing) ? routing : []
    this.ledger = ledger
    this.db = ledger.db
    this.changed = changed
    this.notify = notify
    this.factory = factory
    this.quiet = quiet
    this.limit = limit
    this.look=new FirstLook(ledger,firstLookMs)
    this.workClock=workClock
    this.workInterval=workInterval
    ledger.dispatch = this
  }

  add(config,lifecycle={}) {
    const id = key(config.space_id, config.member_id)
    if (this.sessions.has(id) && !lifecycle.replace) return
    const session = new NativeSession(this.ledger, config, (space, reason) => {
      this.changed(space, reason)
      this.schedule()
    }, this.notify, this.factory,lifecycle)
    if (lifecycle.save && session.status==='unavailable') throw new CoreError('binding_conflict',409)
    this.sessions.set(id, session)
    return session
  }

  root(member) { return this.sessions.get(key('lobby',member)) }
  get(space,member) { return this.sessions.get(key(space,member)) }

  async remove(s) {
    this.sessions.delete(key(s.binding.space_id,s.binding.member_id))
    await s.close()
  }

  start() {
    for (const session of this.sessions.values()) void session.start()
    this.schedule()
    this.workTimer=setInterval(()=>{
      if (this.closed) return
      try { this.ledger.claims.tick(this.workClock()); this.workError=null }
      catch (error) { this.workError=error.name }
    },this.workInterval)
    this.workTimer.unref()
  }

  async close() {
    this.closed = true
    clearInterval(this.workTimer)
    clearTimeout(this.timer)
    await Promise.all([...this.sessions.values()].map(s => s.close()))
  }

  get count() {
    return new Set([...this.sessions.values()].filter(s=>['ready','busy'].includes(s.status)).map(s=>s.binding.member_id)).size
  }

  members(space) {
    return [...this.sessions.values()].filter(s=>s.binding.space_id===space &&
      (space==='lobby'||this.ledger.allowed(space,s.binding.member_id))).map(s=>s.member(space))
  }

  roster(space) {
    return this.members(space).filter(m => m.tier).map(({ member_id, display_name }) => ({ member_id, display_name }))
  }

  attention() {
    const items=[]
    for (const s of this.sessions.values()) {
      const {space_id,member_id}=s.binding
      if (!this.ledger.allowed(space_id,operator)) continue
      const m=s.member(space_id)
      const quota=this.ledger.preferences?.quotas.get(m.platform)
      if (space_id==='lobby' && quota?.unavailable) items.push({item_id:'quota-'+member_id,kind:'problem',
        reason:'quota_unavailable',space_id,member_id,attempt_id:null,message_id:null,created_at:quota.since})
      if (m.state==='unavailable') items.push({item_id:JSON.stringify(['problem',space_id,member_id,m.reason]),
        kind:'problem',reason:m.reason,space_id,member_id,attempt_id:null,message_id:null,created_at:s.problemSince()})
      items.push(...s.approvals())
    }
    for (const row of this.db.prepare(`SELECT t.space_id,t.member_id,t.attempt_id,t.message_id,t.created_at,t.reason
      FROM native_turns t WHERE t.state='unknown_outcome'`).iterate()) {
      if (this.ledger.canRead(row.space_id,operator,row.message_id)) {
        items.push({...row,item_id:'decision-'+row.attempt_id,kind:'decision'})
      }
    }
    items.push(...this.ledger.claims.attention(this.workClock()))
    if (this.workError) items.push({item_id:'work-timer',kind:'problem',space_id:'lobby',reason:'work_check_failed',created_at:new Date().toISOString()})
    items.push(...this.ledger.questions.attention(),...this.ledger.team.attention(),...this.ledger.book.attention())
    return {items:items.sort((a,b)=>b.created_at.localeCompare(a.created_at))}
  }

  view(space) {
    const members = this.members(space)
    // Show the whole roster before a conversation exists. Virtual rows are
    // read-only projections, never a route or proof of native permissions.
    const roster=this.ledger.describe(this.ledger.space(space)).member_ids
    for (const member_id of roster) {
      const existing=members.find(m=>m.member_id===member_id)
      if (existing && !this.get(space,member_id)?.deferred) continue
      const root=this.root(member_id)?.member('lobby')
      const ready=root?.tier && root.state!=='unavailable'
      const row=this.ledger.preferences.decorate({member_id,space_id:space,platform:root?.platform??null,
        state:ready?'ready':'unavailable',reason:ready?null:root?.reason??'not_connected',tier:root?.tier??null,
        permission_scope:'platform_requests_only',tier_pending:false,native_permissions:null,
        binding:null,binding_rev:root?.binding_rev??null,policy_rev:root?.policy_rev??null,
        deferred:!!ready,steer:'UNKNOWN',cancel:'UNKNOWN',tools:null})
      if (existing) Object.assign(existing,row)
      else members.push(row)
    }
    const attempts = Turns.view(this.ledger,space)
    // Waiting is a live signal. A restart or disconnect must not replay it.
    for (const attempt of attempts) {
      const session = this.sessions.get(key(space,attempt.member_id))
      if (session?.waitingAttempt === attempt.attempt_id) {
        attempt.reason = attempt.approval_reason = 'permission_hook_waiting'
      }
    }
    for (const m of members) m.image_input=this.get(space,m.member_id)?.imageSupport??null
    return { members, attempts, attachment_limits:limits, binding: members.length === 1 ? members[0] : null }
  }

  command(msg) {
    let space = msg.space_id
    let member = msg.member_id
    if (msg.type==='permission.mode' && this.root(member) &&
        (space===undefined || (this.ledger.joined(space,member)||this.db.prepare('SELECT 1 FROM spaces WHERE space_id=? AND peer_id=?').get(space,member)) &&
          (!this.get(space,member)||this.get(space,member).deferred))) space='lobby'
    if (msg.type==='member.reconnect' || (msg.type==='control' && msg.action==='reconnect')) {
      space ??= 'lobby'
    } else if (msg.type !== 'permission.mode') {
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
    return this.ledger.query("SELECT d.member_id,d.mode,d.wake,d.attempt_id,CASE WHEN d.wake IS NULL AND t.attempt_id IS NOT NULL " +
      "THEN 'included' ELSE coalesce(t.state,d.state) END state FROM deliveries d LEFT JOIN native_turns t USING(attempt_id) " +
      "WHERE d.space_id=? AND d.message_id=? ORDER BY d.rowid").all(space, id).map(d=>{
        const row=this.ledger.query('SELECT report FROM attachment_inputs WHERE space_id=? AND message_id=? AND member_id=?')
          .get(space,id,d.member_id)
        return row ? {...d,attachment_inputs:JSON.parse(row.report)} : d
      })
  }

  reply(space, id, author, answer, inputs, attempt) {
    const audience = this.roster(space).filter(m => m.member_id !== author && inputs.every(source =>
      this.ledger.canRead(space,m.member_id,source) && this.db.prepare('SELECT 1 FROM readers WHERE space_id=? AND message_id=? AND member_id=?')
        .get(space,source,m.member_id)))
    const named = Array.isArray(answer.mentions) && answer.mentions.length>0
    const requested = named ? answer.mentions : textMentions(answer.reply,this.members(space))
    const mentions = [...new Set(requested)].filter(id=>audience.some(m=>m.member_id===id))
    this.db.prepare('UPDATE messages SET mentions=? WHERE space_id=? AND message_id=?')
      .run(JSON.stringify(mentions), space, id)
    const targets = this.ledger.team.targets(space,author,attempt,id,answer.reply,mentions,named)
    this.route(space,id,this.ledger.claims.targets(space,id,author,targets),audience.map(m => m.member_id))
  }

  route(space, id, mentions, replyAudience = null) {
    const db = this.db
    const at = Date.now()
    const current=this.ledger.space(space)
    if (current.state!=='active' && replyAudience) return
    const direct = current.kind === 'direct'
    const members = this.members(space).filter(m => m.tier && (!replyAudience || replyAudience.includes(m.member_id)))
    const online = members.filter(m => ['ready','loading','busy','paused'].includes(m.state))
    if (!online.length) return
    const post = db.prepare('SELECT * FROM messages WHERE space_id=? AND message_id=?').get(space,id)
    const quote = post.reply_to_message_id
    // Trusted work/thread facts are tied to a specific object. Free-form chat
    // never assigns an owner or claims work just because it has no mentions.
    const fact = !replyAudience && this.routing.find(r => r?.space_id === space &&
      ((r.client_request_id && r.client_request_id === post.client_request_id) ||
       (quote && r.message_id === quote)))
    const owner = fact?.owner_id
    const openWork = fact?.kind === 'request' && !owner
    const wake = new Map()
    for (const m of members) {
      if (direct) wake.set(m.member_id,'direct')
      else if (mentions.includes(m.member_id)) wake.set(m.member_id,'mention')
      else if (owner === m.member_id) wake.set(m.member_id,'owner')
    }
    const undirected = !direct && !replyAudience && !mentions.length && !owner && fact?.kind !== 'broadcast'
    // All-busy fallback reserves one future look. It neither claims work
    // nor changes the rules for a conversation with available participants.
    const waiting = online.every(m => ['busy','paused'].includes(m.state))
    const allBusy = waiting && online.some(m=>m.state==='busy')
    let dutyId
    let leader
    if (undirected && !openWork) {
      const active = db.prepare(`SELECT d.member_id,d.binding_rev,d.policy_rev,d.wake FROM deliveries d
        LEFT JOIN native_turns t USING(attempt_id)
        WHERE d.space_id=? AND d.wake IS NOT NULL AND
          (d.state='queued' OR t.state IN ('submitted','running','replied'))
        AND d.message_id=coalesce(?,(SELECT message_id FROM messages WHERE space_id=? AND posted=1
          AND message_id<>? ORDER BY rowid DESC LIMIT 1))`).all(space,quote,space,id)
      const quoted = quote && db.prepare('SELECT author_id FROM messages WHERE space_id=? AND message_id=?').get(space,quote)
      for (const m of online) {
        const member = m.member_id
        if (quoted?.author_id === member) wake.set(member,'quoted')
        else if (fact?.participants?.includes(member)) wake.set(member,'participant')
        else if (active.some(r => r.member_id === member && r.binding_rev === m.binding_rev &&
          r.policy_rev === m.policy_rev)) wake.set(member,'conversation')
        else if (this.sessions.get(key(space,member)).binding.follow === true) wake.set(member,'subscription')
      }
      // A follow-up to a single outstanding direct question stays with its recipient.
      const continuation=active.length===1 && online.some(m=>m.member_id===active[0].member_id &&
        m.state==='busy' && active[0].wake==='mention')
      if (!quote && !waiting && !continuation && !fact?.participants?.length) {
        leader=this.look.plan(space,id,online,at)
        if (leader) {
          wake.clear()
          wake.set(leader,'conversation')
        }
      }
      if (!wake.size && !waiting) {
        // A new conversation with no focus has no task duty. Offer the
        // coalesced summary to available participants, with no duty to reply.
        const candidates = members.filter(m => ['ready','loading'].includes(m.state) &&
          this.sessions.get(key(space,m.member_id)).binding.follow !== false)
        const prior = db.prepare(`SELECT d.member_id,d.state,d.due_ms FROM deliveries d
          JOIN messages m USING(space_id,message_id) WHERE d.space_id=? AND m.posted=1
          AND d.wake='conversation' ORDER BY d.rowid DESC LIMIT 1`).get(space)
        if (!prior || prior.due_ms > at) {
          for (const m of candidates) wake.set(m.member_id,'conversation')
        } else {
          const i = candidates.findIndex(m => m.member_id === prior.member_id)
          const next = candidates[(i+1) % candidates.length]
          if (next) wake.set(next.member_id,'conversation')
        }
      }
    }
    if (undirected && (openWork || waiting)) {
      const last = db.prepare("SELECT * FROM deliveries WHERE space_id=? AND mode='duty' AND state<>'withdrawn' ORDER BY rowid DESC LIMIT 1")
        .get(space)
      const ongoing = online.filter(m => wake.has(m.member_id))
      const pool = ongoing.length ? ongoing : online
      const index = pool.findIndex(m => m.member_id === last?.member_id)
      const rotated = [...pool.slice(index + 1), ...pool.slice(0, index + 1)]
      const available = rotated.find(m=>m.state==='ready') ?? rotated.find(m=>m.state==='busy') ?? rotated[0]
      const selected = index >= 0 && last.state === 'queued' && last.due_ms > at ? pool[index] : available
      wake.clear()
      wake.set(selected.member_id,openWork ? 'duty' : 'conversation')
      if (openWork || allBusy) dutyId = selected.member_id
    }
    for (const m of members) {
      const reason = wake.get(m.member_id) ?? null
      const mode = (leader===m.member_id || ['direct','mention','owner'].includes(reason)) ? 'full' : m.member_id === dutyId ? 'duty' : 'summary'
      const args = [space,m.member_id,m.binding_rev,m.policy_rev]
      let batch = null
      let due = null
      if (reason) {
        const tail = leader ? undefined : db.prepare("SELECT batch,due_ms FROM deliveries WHERE space_id=? AND member_id=? " +
          "AND binding_rev=? AND policy_rev=? AND state='queued' AND batch NOT LIKE 'look-%' AND due_ms>? ORDER BY rowid DESC LIMIT 1")
          .get(...args,at)
        batch = tail?.batch ?? ((leader?'look-':'')+randomUUID())
        const first = db.prepare('SELECT min(created_ms) at FROM deliveries WHERE batch=?').get(batch).at ?? at
        due = Math.min(first + this.limit, at + this.quiet)
        db.prepare('UPDATE deliveries SET due_ms=? WHERE batch=?').run(due,batch)
      }
      db.prepare('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space,id,m.member_id)
      db.prepare('INSERT INTO deliveries(space_id,member_id,binding_rev,policy_rev,message_id,mode,created_ms,due_ms,batch,wake) ' +
        'VALUES(?,?,?,?,?,?,?,?,?,?)').run(...args,id,mode,at,due,batch,reason)
    }
    if (openWork && undirected) {
      const w=this.ledger.claims.open(space,id)
      if (w) {
        w.nudged=true // already sent to duty; never ask a second time
        this.ledger.claims.save(w,'duty',null)
      }
    }
  }

  schedule() {
    clearTimeout(this.timer)
    if (this.closed) return
    let next = this.look.next()
    for (const s of this.sessions.values()) {
      if (s.deferred && !s.held && this.ledger.space(s.binding.space_id).state!=='archived' &&
          this.db.prepare("SELECT 1 FROM deliveries WHERE space_id=? AND member_id=? AND state='queued' AND batch IS NOT NULL")
            .get(s.binding.space_id,s.binding.member_id)) {
        if (s.retryAt>Date.now()) next=Math.min(next,s.retryAt)
        else s.activate()
      }
      if (s.status !== 'ready' || this.ledger.space(s.binding.space_id).state==='archived') continue
      const b = s.binding
      const row = this.ledger.query(`SELECT min(due_ms) due FROM deliveries WHERE space_id=? AND member_id=?
        AND state='queued' AND message_id NOT IN (SELECT value FROM json_each(?))`)
        .get(b.space_id,b.member_id,JSON.stringify(this.ledger.book.waiting(b)))
      if (row.due != null && !s.preparing) next = Math.min(next,Math.max(row.due,s.retryAt??0))
    }
    if (Number.isFinite(next)) this.timer = setTimeout(() => this.flush(), Math.max(0,Math.max(this.#resumeAt,next) - Date.now()))
  }

  flush() {
    if (this.closed) return
    if (Date.now()<this.#resumeAt) return this.schedule()
    this.look.release()
    for (const s of this.sessions.values()) {
      if (s.status !== 'ready' || this.ledger.space(s.binding.space_id).state==='archived') continue
      const b = s.binding
      const waiting=new Set(this.ledger.book.waiting(b))
      const queued = this.db.prepare("SELECT d.rowid AS pos,d.*,m.author_name,m.author_id,m.reply_to_message_id,m.body,m.client_request_id FROM deliveries d " +
        "JOIN messages m USING(space_id,message_id) WHERE d.space_id=? AND d.member_id=? AND d.state='queued' " +
        "ORDER BY d.rowid").all(b.space_id,b.member_id)
      const rows=this.look.queue(b,queued,waiting)
      const first = rows.find(r => r.batch)
      if (!first || first.due_ms > Date.now() || s.retryAt>Date.now() || !this.ledger.book.gate(s,first.batch)) continue
      this.ledger.memory?.mount(b.member_id)
      const job = atomic(this.db, () => {
        const last = rows.find(r => r.batch && r.batch !== first.batch)?.pos ?? Infinity
        const selected = rows.filter(r => r.batch === first.batch || (!r.batch && r.pos < last))
        const valid = selected.filter(r => {
          if (r.binding_rev === b.binding_rev && r.policy_rev === b.policy_rev && this.ledger.canRead(b.space_id,operator,r.message_id) &&
              this.ledger.canRead(b.space_id,b.member_id,r.message_id) &&
              this.ledger.query('SELECT 1 FROM readers WHERE space_id=? AND message_id=? AND member_id=?')
                .get(b.space_id,r.message_id,b.member_id)) return true
          this.db.prepare("UPDATE deliveries SET state='blocked' WHERE rowid=?").run(r.pos)
          record(this.db,b.space_id,'dispatch.blocked',r.message_id,{ member_id:b.member_id })
          s.turns.bump()
          return false
        })
        if (valid.some(r => r.batch && r.wake)) return s.turns.claim(valid,s.imageSupport)
      })
      if (job) {
        // Stagger overdue batches after suspension or a blocked event loop.
        // Set the gate before dispatch, which may itself reschedule a flush.
        const overdue=Date.now()-first.due_ms>=3000
        if (overdue) this.#resumeAt=Date.now()+350
        s.dispatch(job)
        if (overdue) break
      } else this.changed(this.ledger.space(b.space_id),'native')
    }
    this.schedule()
  }
}
