import { Allowed } from './allowed.mts'
import { cliProvider } from './platform-registry.mts'
import { words } from './language.mts'
import { FirstLook } from './first-look.mjs'
import { Talk } from './talk.mts'
import { Interject } from './interject.mts'
import { limits } from './attachments.mjs'
import { Turns } from './turns.mjs'
import { operator } from '../group/state.mjs'
import { randomUUID } from 'node:crypto'
import { NativeSession } from './native.mjs'
import { DesktopSession, desktopCapabilities } from './desktop-members.mts'
import { atomic, CoreError, record } from './storage.mts'
import { balanceStopReached } from './model-runtime.mts'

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
  desktops=new Map()
  constructor(ledger, changed, notify, factory, { quiet = 2000, limit = 8000, firstLookMs=30000, resumeDelay=1200, workInterval=15000, workClock=Date.now } = {}, routing = []) {
    this.routing = Array.isArray(routing) ? routing : []
    this.ledger = ledger
    this.db = ledger.db
    this.allowed = new Allowed(this.db)
    this.changed = changed
    this.notify = notify
    this.factory = factory
    this.quiet = quiet
    this.limit = limit
    this.resumeDelay=resumeDelay
    this.look=new FirstLook(ledger,firstLookMs)
    this.talk=new Talk(ledger)
    this.interject=new Interject(this)
    this.workClock=workClock
    this.workInterval=workInterval
    ledger.dispatch = this
  }

  add(config,lifecycle={}) {
    const id = key(config.space_id, config.member_id)
    if (this.sessions.has(id) && !lifecycle.replace) return
    const changed = (space, reason) => {
      this.changed(space, reason)
      // Something said along the way gives nobody else work.
      if (reason!=='process') this.schedule()
    }
    let session
    if (config.surface === 'desktop') {
      const desktop=this.desktops.get(config.platform)
      if (!desktop?.surface) throw new CoreError('not_ready',409)
      session = new DesktopSession(this.ledger, config, changed, this.notify, desktop, lifecycle)
    } else session = new NativeSession(this.ledger, config, changed, this.notify, this.factory,lifecycle)
    if (lifecycle.save && session.status==='unavailable') throw new CoreError('binding_conflict',409)
    this.sessions.set(id, session)
    return session
  }

  root(member) { return this.sessions.get(key('lobby',member)) }
  get(space,member) { return this.sessions.get(key(space,member)) }

  /** The session a place was refused is open at another place of ours, not in some other program. */
  sharesWriter(s) {
    const {platform,session_ref}=s.binding
    return [...this.sessions.values()].some(o=>o!==s && o.holdsWriter && o.binding.platform===platform && o.binding.session_ref===session_ref)
  }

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

  /** Whoever takes part here. `all` adds those the user has not let in, for the user's own view alone. */
  members(space,all=false) {
    return [...this.sessions.values()].filter(s=>s.binding.space_id===space && (all||this.ledger.places?.open(space,s.binding.member_id)!==false) &&
      (space==='lobby'||all&&this.ledger.places?.limited(s.binding.member_id)||this.ledger.allowed(space,s.binding.member_id))).map(s=>s.member(space))
  }

  roster(space) {
    return this.members(space).filter(m => m.tier).map(({ member_id, display_name }) => ({ member_id, display_name }))
  }

  /** Pivoom's own words in a space. The body is a key that each reader gets in its language. */
  say(space,id,body,who,about=null) {
    const app=words(this.ledger.language).app
    const bot=this.db.prepare("SELECT subject_id FROM receipts WHERE kind='work.system' LIMIT 1").get()?.subject_id??randomUUID()
    if (!this.db.prepare('SELECT 1 FROM members WHERE member_id=?').get(bot)) {
      this.db.prepare('INSERT INTO members VALUES(?,?)').run(bot,app)
      record(this.db,space,'work.system',bot)
    }
    this.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,
      reply_to_message_id,mentions,status) VALUES(?,?,?,?,?,?,?,?, 'local_only')`)
      .run(space,id,bot,app,body,new Date().toISOString(),about,JSON.stringify([who]))
  }

  attention() {
    const items=[],seen=new Set()
    for (const s of this.sessions.values()) {
      const {space_id,member_id}=s.binding
      if (!this.ledger.allowed(space_id,operator)) continue
      const m=s.member(space_id)
      const platform=this.targetPlatform(s)
      const guard=this.ledger.preferences.guard(platform)
      if(guard && !seen.has(platform) && (guard.stopped ||
          (guard.unknown && (this.ledger.preferences.quotas.has(platform)||['dsh','claude'].includes(platform))))){
        seen.add(platform)
        const queued=[...this.sessions.values()].filter(x=>this.targetPlatform(x)===platform &&
          this.ledger.allowed(x.binding.space_id,operator)).reduce((n,x)=>n+this.db.prepare(
          "SELECT count(DISTINCT batch) n FROM deliveries WHERE space_id=? AND member_id=? AND state='queued'"
        ).get(x.binding.space_id,x.binding.member_id).n,0)
        items.push({item_id:'quota-'+platform,kind:'problem',platform,quota_guard:guard,queued_batches:queued,
          reason:guard.stopped?'quota_limit':'quota_unavailable',space_id,member_id,attempt_id:null,message_id:null,created_at:guard.since})
      }
      // The person closed that program or its conversation, which is theirs to do. It matters once something waits for it.
      const matters=!s.away||this.db.prepare("SELECT 1 FROM deliveries WHERE space_id=? AND member_id=? AND state='queued' AND batch IS NOT NULL").get(space_id,member_id)
      if (m.state==='unavailable'&&matters) items.push({item_id:JSON.stringify(['problem',space_id,member_id,m.reason]),
        kind:'problem',reason:m.reason,space_id,member_id,attempt_id:null,message_id:null,created_at:s.problemSince()})
      items.push(...s.approvals())
    }
    for (const row of this.db.prepare(`SELECT t.space_id,t.member_id,t.attempt_id,t.message_id,t.created_at,
      CASE WHEN r.auto_count>=2 THEN 'resume_limit' ELSE t.reason END reason
      FROM native_turns t LEFT JOIN turn_resumptions r ON r.successor=t.attempt_id WHERE t.state='unknown_outcome'
      AND NOT (t.reason='usage_limit' AND coalesce(r.auto_count,0)<2)`).iterate()) {
      if (this.ledger.canRead(row.space_id,operator,row.message_id)) {
        items.push({...row,item_id:'decision-'+row.attempt_id,kind:'decision'})
      }
    }
    items.push(...this.ledger.claims.attention(this.workClock()))
    items.push(...this.ledger.arranger?.attention()??[])
    if (this.workError) items.push({item_id:'work-timer',kind:'problem',space_id:'lobby',reason:'work_check_failed',created_at:new Date().toISOString()})
    items.push(...this.ledger.questions.attention(),...this.ledger.team.attention(),...this.ledger.book.attention(),...(this.ledger.schedules?.attention?.()??[]))
    return {items:items.sort((a,b)=>b.created_at.localeCompare(a.created_at))}
  }

  view(space) {
    const members = this.members(space,true)
    // Show the whole roster before a conversation exists. Virtual rows are
    // read-only projections, never a route or proof of native permissions.
    const roster=this.ledger.describe(this.ledger.space(space)).member_ids
    for (const member_id of roster) {
      const existing=members.find(m=>m.member_id===member_id)
      if (existing && (!this.get(space,member_id)?.deferred || ['busy','open_elsewhere'].includes(existing.session_wait))) continue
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
    for (const m of members) {
      const session=this.get(space,m.member_id)
      m.image_input=session?.imageSupport??null
      if(m.image_input!==true)m.image_input_reason=session?.imageInput??'image_unknown'
      const other=[...this.sessions.values()].find(s=>s.running && s.binding.member_id===m.member_id && s.binding.space_id!==space &&
        this.ledger.allowed(s.binding.space_id,operator) && this.ledger.book.holdsUp(s,(session??this.root(m.member_id)??s).binding))
      if(other)m.working_in=other.binding.space_id
      if(this.ledger.places?.limited(m.member_id)){
        m.limited=true
        if(!this.ledger.places.open(space,m.member_id))m.closed_here=true
      }
      m.desktopCapabilities=desktopCapabilities(this.desktops.get(m.platform)?.transport)
    }
    return { members, attempts, attachment_limits:limits, binding: members.length === 1 ? members[0] : null }
  }

  command(msg) {
    if(msg.type==='listAllowed')return this.allowed.listAllowed(msg)
    if(msg.type==='revokeAllowed')return this.allowed.revokeAllowed(msg)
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
        const put=d.wake && this.interject.view(space,id,d.member_id,d.attempt_id)
        if(put)d.interject=put
        return row ? {...d,attachment_inputs:JSON.parse(row.report)} : d
      })
  }

  reply(space, id, author, answer, inputs, attempt) {
    const audience = this.roster(space).filter(m => m.member_id !== author && inputs.every(source =>
      this.ledger.canRead(space,m.member_id,source) && this.db.prepare('SELECT 1 FROM readers WHERE space_id=? AND message_id=? AND member_id=?')
        .get(space,source,m.member_id)))
    const named = Array.isArray(answer.mentions) && answer.mentions.length>0
    const requested = named ? answer.mentions : answer.quiet ? [] : textMentions(answer.reply,this.members(space))
    const mentions = [...new Set(requested)].filter(id=>audience.some(m=>m.member_id===id))
    this.db.prepare('UPDATE messages SET mentions=? WHERE space_id=? AND message_id=?')
      .run(JSON.stringify(mentions), space, id)
    const targets = this.ledger.team.targets(space,author,attempt,id,answer.reply,this.talk.targets(space,author,mentions,named),named)
    const called = this.ledger.claims.targets(space,id,author,targets)
    this.route(space,id,called,audience.map(m => m.member_id))
    if (answer.interject) this.pressing = { space, id, called, asked:answer.interject }
  }

  route(space, id, mentions, replyAudience = null, separate = false) {
    const db = this.db
    const at = Date.now()
    const current=this.ledger.space(space)
    if (current.state!=='active' && replyAudience) return
    const direct = current.kind === 'direct'
    const members = this.members(space).filter(m => m.tier && (!replyAudience || replyAudience.includes(m.member_id)))
    const connected = members.filter(m => ['ready','loading','busy','paused'].includes(m.state))
    const available = connected.filter(m=>!m.quota_guard?.stopped)
    const online = available.length?available:connected
    // One whose conversation the person closed takes it once that is open again.
    const later=s=>s?.away||s?.turns.pending()
    if (!online.length && !members.some(m=>(direct||mentions.includes(m.member_id)) && later(this.get(space,m.member_id)))) return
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
    const heard = undirected && !openWork && this.talk.hears(space)
    if (undirected && !openWork && !heard) {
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
        const candidates = online.filter(m => ['ready','loading'].includes(m.state) &&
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
    if (undirected && !heard && (openWork || waiting)) {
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
      // An answer to the member's own words is meant for them: whole, with its pictures.
      const mode = (leader===m.member_id || ['direct','mention','owner','quoted'].includes(reason)) ? 'full' : m.member_id === dutyId ? 'duty' : 'summary'
      const args = [space,m.member_id,m.binding_rev,m.policy_rev]
      let batch = null
      let due = null
      if (reason) {
        const tail = leader || separate ? undefined : db.prepare("SELECT batch,due_ms FROM deliveries WHERE space_id=? AND member_id=? " +
          "AND binding_rev=? AND policy_rev=? AND state='queued' AND batch NOT LIKE 'look-%' AND batch NOT LIKE 'review-%' AND due_ms>? ORDER BY rowid DESC LIMIT 1")
          .get(...args,at)
        batch = tail?.batch ?? ((separate?'review-':leader?'look-':'')+randomUUID())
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

  // A pending attempt owns its original route. Do not consult the next
  // session suggestion, allocate a new conversation or replay a tool call.
  interruptedSession(turn) {
    const run=this.db.prepare('SELECT session_key FROM session_runs WHERE attempt_id=?').get(turn.attempt_id)
    if(!run)return null // direct native requests and legacy bindings
    const row=this.ledger.book.get(run.session_key)
    if(!row || row.member_id!==turn.member_id)throw new CoreError('session_unavailable',409)
    return row
  }

  /** What piled up while the member was busy goes out as one turn: every turn reads the whole context again.
   *  A first look and a check keep a turn of their own, and one turn answers at most one call of Pivoom's,
   *  because an answer reports on one matter. The next call then gets the next turn. */
  together(rows,first) {
    const alone=batch=>/^(?:look|review)-/.test(batch)
    const taken=new Set([first.batch])
    if(alone(first.batch)) return taken
    const call=this.db.prepare("SELECT 1 FROM receipts WHERE kind='work.system' AND subject_id=?")
    const calls=batch=>rows.some(r=>r.batch===batch && r.wake && call.get(r.author_id))
    let called=calls(first.batch)
    for(const row of rows) {
      if(!row.batch || taken.has(row.batch) || alone(row.batch) || row.due_ms>Date.now()) continue
      if(calls(row.batch)) {
        if(called) continue
        called=true
      }
      taken.add(row.batch)
    }
    return taken
  }

  resumePlan(s,turn) {
    const b=s.binding
    if(this.closed || s.held || s.running || turn.control || turn.mixed || b.binding_rev!==turn.binding_rev ||
       this.ledger.space(b.space_id).state!=='active' || !this.ledger.allowed(b.space_id,b.member_id))return
    try { if(s.turns.check().paused_by)return } catch { return }
    if(s.status==='loading'&&!s.deferred)return
    const request=turn.inputs!=='[]' && this.db.prepare(`SELECT d.message_id,d.batch,d.due_ms FROM deliveries d
      JOIN messages m USING(space_id,message_id)
      WHERE d.space_id=? AND d.member_id=? AND d.state='queued' AND d.wake IN ('direct','mention')
      AND d.binding_rev=? AND d.policy_rev=? AND m.author_id=? AND m.posted=1
      AND NOT EXISTS (SELECT 1 FROM scheduled_message_sources s WHERE s.message_id=m.message_id AND s.written_by IS NOT NULL)
      ORDER BY d.rowid LIMIT 1`)
      .get(b.space_id,b.member_id,b.binding_rev,b.policy_rev,operator)
    // Where the outcome cannot be looked up, only the user can tell whether it should be asked for again.
    if(!request && (turn.auto_resume_count>=2 || cliProvider(b.platform)?.live || this.ledger.claims?.projects.unsure(turn.attempt_id) || this.ledger.claims?.resting(turn.attempt_id)))return
    if(s.recovery?.id!==turn.attempt_id) s.recovery={id:turn.attempt_id,at:Date.now()+this.resumeDelay,retry:0}
    // Let pending messages coalesce and the platform finish its history replay.
    const due=request?Math.min(s.recovery.at,request.due_ms):s.recovery.at
    return {request,due:Math.max(due,s.recovery.retry)}
  }

  async resume(s,turn) {
    const b=s.binding, id=turn.attempt_id
    const target=this.interruptedSession(turn)
    const book=this.ledger.book
    let imageInput
    if(target){
      if(!book.kindsAllowed(b,target.domain) || (target.domain==='cli'&&book.current(b)?.session_key!==target.session_key))
        throw new CoreError('session_unavailable',409)
      imageInput=await book.checkTarget(target,b)
    }
    if(this.closed || s.turns.pending()?.attempt_id!==id || !this.resumePlan(s,turn))return
    if(s.restorePending)await s.restorePending(turn,target,imageInput)
    if(this.closed || s.turns.pending()?.attempt_id!==id || this.quotaBlocked(s))return
    if(this.get(b.space_id,b.member_id)!==s || s.binding!==b && s.binding.session_ref!==b.session_ref)return
    if(target && (book.reason(book.get(target.session_key),b) ||
        (target.domain==='desktop' && s.carrierSessionKey!==target.session_key)))throw new CoreError('busy',409)
    if(!['ready','unknown'].includes(s.status)) throw new CoreError('not_ready',409)
    this.ledger.memory?.mount(b.member_id)
    const job=atomic(this.db,()=>{
      const plan=this.resumePlan(s,turn)
      if(!plan || plan.due>Date.now())return
      const rows=this.db.prepare(`SELECT d.*,m.author_name,m.author_id,m.body,m.client_request_id,m.reply_to_message_id
        FROM deliveries d JOIN messages m USING(space_id,message_id)
        WHERE d.attempt_id=? AND d.state='claimed' ORDER BY d.rowid`).all(id)
      const inputs=JSON.parse(turn.inputs)
      if(!inputs.length){
        // The private /turn API has no deliveries. Preserve its restricted audience.
        const message=this.db.prepare('SELECT * FROM messages WHERE space_id=? AND message_id=?').get(b.space_id,turn.message_id)
        rows.push({...message,member_id:b.member_id,mode:'full',wake:'direct',privateTurn:true})
      } else if(!rows.some(r=>r.wake && r.message_id===turn.message_id))throw new CoreError('missing_source',409)
      const wakes=rows.filter(r=>r.wake).length
      const extra=plan.request ? this.db.prepare(`SELECT d.*,m.author_name,m.author_id,m.body,m.client_request_id,m.reply_to_message_id
        FROM deliveries d JOIN messages m USING(space_id,message_id)
        WHERE d.space_id=? AND d.member_id=? AND d.batch=? AND d.state='queued'
        AND d.wake IN ('direct','mention') AND m.author_id=? AND m.posted=1 ORDER BY d.rowid`)
        .all(b.space_id,b.member_id,plan.request.batch,operator):[]
      rows.push(...extra)
      const readable=key=>[operator,b.member_id].every(a=>this.ledger.canRead(b.space_id,a,key) &&
        this.db.prepare('SELECT 1 FROM readers WHERE space_id=? AND message_id=? AND member_id=?').get(b.space_id,key,a))
      if(!inputs.every(readable) || !rows.every(r=>readable(r.message_id) && (r.privateTurn ||
        (r.binding_rev===b.binding_rev && r.policy_rev===b.policy_rev))))throw new CoreError('missing_source',409)
      return s.turns.claim(rows,s.deliveryImageInput??s.imageInput,{previous:id,wakes,automatic:!plan.request,
        count:turn.auto_resume_count+Number(!plan.request),newMessages:extra.map(r=>r.message_id)},s.deliveryImageLimits)
    })
    if(job)s.dispatch(job)
  }

  recover(s,turn) {
    s.preparing=true
    const task=this.resume(s,turn).catch(error=>{
      if(this.closed || s.turns.pending()?.attempt_id!==turn.attempt_id)return
      s.recovery.retry=Date.now()+(error.message==='busy'?1500:10000)
      s.waitReason=error.message==='busy'?'busy':'session_unavailable'
    }).finally(()=>{
      s.preparing=false
      this.ledger.connections.inFlight.delete(task)
      if(!this.closed)s.changed()
    })
    this.ledger.connections.inFlight.add(task)
  }

  targetPlatform(s,pending=s.turns.pending()) {
    if(pending)return this.db.prepare('SELECT platform FROM session_runs WHERE attempt_id=?').get(pending.attempt_id)?.platform??s.binding.platform
    return this.ledger.book?.desktopIntent(s.binding)?.platform??s.binding.platform
  }

  quotaBlocked(s,pending=s.turns.pending()??null) {
    // A balance-backed third-party account is member/provider-specific; it is
    // kept apart from the platform-wide percentage guard below.
    if (balanceStopReached(s.binding)) return true
    const p=this.ledger.preferences,b=s.binding
    if(!p)return false
    const platform=this.targetPlatform(s,pending)
    if(p.quota && !p.quotas.has(platform) && ['codex','agy','claude','dsh'].includes(platform) &&
        (pending || this.db.prepare("SELECT 1 FROM deliveries WHERE space_id=? AND member_id=? AND state='queued' AND batch IS NOT NULL")
          .get(b.space_id,b.member_id))){
      const root=this.root(b.member_id)??s
      const bin=platform===root.binding.platform?(root.lifecycle.resolve?root.lifecycle.resolve(root.binding):root.binding.executable):undefined
      void p.refresh(platform,bin)
      return true
    }
    return p.guard(platform).stopped
  }

  /** The platform refused for want of quota. Everyone on it waits, and the request goes on by itself later. */
  quotaSpent(s) {
    const platform=s.carrier?.platform??s.binding.platform,root=this.root(s.binding.member_id)??s
    const bin=platform===root.binding.platform?(root.lifecycle.resolve?root.lifecycle.resolve(root.binding):root.binding.executable):undefined
    this.ledger.preferences?.spent(platform,bin)
  }

  schedule() {
    clearTimeout(this.timer)
    if (this.closed) return
    // Called in the middle of a change: the talk is looked at right after it.
    const later=this.db.isTransaction
    if (!later) {
      this.talk.advance()
      try { this.ledger.arranger?.advance(); this.ledger.claims?.projects.advance(this.workClock()) } catch (error) { this.workError=error.name }
      // Readable copies are made after the change is committed. A failed disk leaves the flag set for a later try.
      try { this.ledger.archive?.advance(this.ledger.language) } catch (error) { if(this.ledger.archive)this.ledger.archive.stirred=true }
    }
    let next = later ? 0 : Math.min(this.look.next(),this.talk.next())
    for (const s of this.sessions.values()) {
      const pending=s.turns.pending()??null
      if(this.quotaBlocked(s,pending)){
        next=Math.min(next,this.ledger.preferences?.refusedUntil(this.targetPlatform(s,pending))??Infinity)
        continue
      }
      if(pending){
        const plan=!s.preparing && this.resumePlan(s,pending)
        if(plan)next=Math.min(next,plan.due)
        continue
      }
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
      let pending=s.turns.pending()??null
      // Broken off while only its handover was still asked for: what it had answered needs no second go.
      if(pending && s.turns.settleWithSpare(pending.attempt_id,pending.state)){
        this.changed(this.ledger.space(s.binding.space_id),'native')
        pending=null
      }
      if(this.quotaBlocked(s,pending))continue
      if(pending){
        const plan=!s.preparing && this.resumePlan(s,pending)
        if(plan && plan.due<=Date.now())this.recover(s,pending)
        continue
      }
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
      let job
      try { job = atomic(this.db, () => {
        const taken = this.together(rows,first)
        const last = rows.find(r => r.batch && !taken.has(r.batch))?.pos ?? Infinity
        const selected = this.talk.rows(b.space_id,b.member_id,rows.filter(r => r.batch ? taken.has(r.batch) : r.pos < last))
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
        if (valid.some(r => r.batch && r.wake)) return s.turns.claim(valid,s.deliveryImageInput??s.imageInput,null,s.deliveryImageLimits)
      }) } catch (err) {
        // Its authorization ran out between the look above and here. The message waits for the renewal.
        if (!(err instanceof CoreError) || Date.parse(b.expires_at)>Date.now()) throw err
        continue
      }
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
