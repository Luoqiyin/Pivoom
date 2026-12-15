import {randomUUID} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {operator} from '../group/state.mjs'
import {atomic,CoreError,digest,now,record,validId} from './storage.mjs'
import {publicReply} from './projection.mjs'

const idOf=b=>digest(JSON.stringify([b.domain??'cli',b.session_ref]))
const date=n=>Number.isFinite(new Date(n??NaN).valueOf())?new Date(n).toISOString():null
const safe=(s,n=160)=>typeof s==='string'?publicReply(s.replace(/[\p{Cc}\p{Cf}]/gu,' '))?.reply.slice(0,n)??null:null
const conflict=()=>new CoreError('session_conflict',409)

// N07 2.5 (39): lobby and rooms may share a session. A direct chat
// retains its own boundary. No cross-audience proof exists for other humans.
export function mayCarry({otherHumans=false}={},kinds=[]) {
  return !otherHumans && kinds.every(kind=>kind==='lobby'||kind==='room')
}

export class SessionBook {
  constructor(connections,policy) {
    this.c=connections
    this.d=connections.dispatch
    this.l=this.d.ledger
    this.db=this.l.db
    this.policy=policy
    this.l.book=this
  }
  q(sql) { return this.l.query(sql) }
  get(key) { return this.q('SELECT * FROM session_pool WHERE session_key=?').get(key) }
  current(b) {
    return this.q('SELECT * FROM session_pool WHERE member_id=? AND platform=? AND session_hash=?')
      .get(b.member_id,b.platform,idOf(b))
  }
  choice(b) { return this.q('SELECT * FROM session_choices WHERE space_id=? AND member_id=?').get(b.space_id,b.member_id) }
  remember(b,origin='hub') {
    if (b.lazy || this.current(b)) return
    this.q(`INSERT INTO session_pool(session_key,member_id,platform,session_hash,session_ref,cwd,origin,title,created_at,last_used,access)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),b.member_id,b.platform,idOf(b),b.session_ref,b.cwd,origin,
        safe(b.title),origin==='hub'?now():null,now(),'granted')
  }
  async refresh(b) {
    const source=await this.c.provider.list(b.platform).catch(()=>null)
    if (this.c.closed || !source?.installed || source.problem) return false
    for (const item of source.sessions??[]) {
      if (!validId(item.session_ref)||!isAbsolute(item.cwd??'')) continue
      const hash=idOf(item)
      if (this.q('SELECT 1 FROM native_bindings WHERE platform=? AND session_hash=? AND member_id<>?')
        .get(b.platform,hash,b.member_id)) continue
      const prev=this.current({...b,session_ref:item.session_ref})
      if (prev && prev.cwd!==item.cwd) {
        this.q("UPDATE session_pool SET external_state='changed' WHERE session_key=?").run(prev.session_key)
        continue
      }
      this.q(`INSERT INTO session_pool(session_key,member_id,platform,session_hash,session_ref,cwd,origin,title,created_at,last_used,access,external_state)
        VALUES(?,?,?,?,?,?,'user',?,?,?,'ask',?)
        ON CONFLICT(member_id,platform,session_hash) DO UPDATE SET
        title=coalesce(excluded.title,title),created_at=coalesce(excluded.created_at,created_at),
        last_used=coalesce(excluded.last_used,last_used),external_state=excluded.external_state`)
        .run(randomUUID(),b.member_id,b.platform,hash,item.session_ref,item.cwd,safe(item.title),
          date(item.created_at),date(item.last_used),item.busy?'busy':item.unavailable?'unavailable':'idle')
    }
    return true
  }
  spaces(row) {
    return this.q('SELECT DISTINCT space_id FROM native_bindings WHERE member_id=? AND platform=? AND session_hash=?')
      .all(row.member_id,row.platform,row.session_hash).map(r=>r.space_id)
  }
  allowed(row,space) {
    const used=this.spaces(row)
    if (!used.length || (used.length===1 && used[0]===space)) return true
    const kind=id=>this.q('SELECT kind FROM spaces WHERE space_id=?').get(id)?.kind
    return mayCarry(this.policy,[...used,space].map(kind))
  }
  scope(b) {
    this.l.space(b.space_id,true)
    if (!this.q('SELECT 1 FROM grants WHERE space_id=? AND member_id=? AND can_read=1').get(b.space_id,b.member_id)) throw new CoreError('not_found',404)
  }
  // Only live readers can be stale. Restored routes always load from the platform.
  writing(writer) {
    const b=writer.binding
    for (const s of this.d.sessions.values()) {
      if (s!==writer && s.binding.platform===b.platform && idOf(s.binding)===idOf(b)) {
        s.stale=true
        s.checkedBatch=null
      }
    }
  }
  canInspect(r) {
    return !!r && !!this.c.provider.inspect && (r.platform==='codex'||this.c.provider.canInspectAgy===true)
  }
  occupied(row,b) {
    return [...this.d.sessions.values()].some(s=>s.binding.space_id!==b.space_id &&
      s.binding.platform===row.platform && idOf(s.binding)===row.session_hash &&
      (s.running || s.preparing || (!s.deferred && s.status==='loading') || s.turns.pending()))
  }
  reason(row,b) {
    if (row.member_id!==b.member_id || row.platform!==b.platform || !this.allowed(row,b.space_id)) return 'scope'
    if (this.q('SELECT 1 FROM native_bindings WHERE platform=? AND session_hash=? AND member_id<>?')
      .get(row.platform,row.session_hash,b.member_id)) return 'occupied'
    if (row.origin==='user' && !this.canInspect(row)) return 'busy_check_unavailable'
    if (['changed','unavailable'].includes(row.external_state)) return 'unavailable'
    if (this.occupied(row,b)||row.external_state==='busy') return 'busy'
    if (row.origin==='user' && row.access!=='granted') return 'approval_required'
    return null
  }
  redactRooms(b,text) {
    if (!text) return text
    const rooms=this.q("SELECT title,space_id FROM spaces WHERE kind='room'").all()
    for (const r of rooms) if (!this.l.joined(r.space_id,b.member_id) || !this.l.allowed(r.space_id,b.member_id)) {
      text=text.replaceAll(r.space_id,'…').replaceAll(r.title,'…')
    }
    return text
  }
  list(b,{q='',page=1,limit=12}={}) {
    this.scope(b)
    if (typeof q!=='string' || q.length>120 || !Number.isSafeInteger(+page) || +page<1 ||
        !Number.isSafeInteger(+limit) || +limit<1 || +limit>50) throw new CoreError('invalid_input',400)
    page=+page
    limit=+limit
    const current=this.current(b), choice=this.choice(b)
    const needle=q.trim().toLowerCase()
    const rows=this.q('SELECT * FROM session_pool WHERE member_id=? AND platform=? ORDER BY last_used DESC,session_key')
      .all(b.member_id,b.platform).filter(r=>!needle || [r.title,r.cwd,r.purpose,r.progress,r.next]
        .some(text=>this.redactRooms(b,text)?.toLowerCase().includes(needle)))
    // Pin the current session and interleave recent hub and user sessions.
    // Only materialize usage and source permissions for this page.
    const ordered=[],hub=[],user=[]
    for (const row of rows) {
      if (row.session_key===current?.session_key) ordered.push(row)
      else if (row.origin==='user') user.push(row)
      else hub.push(row)
    }
    for (let i=0;i<Math.max(hub.length,user.length);i++) {
      if (hub[i]) ordered.push(hub[i])
      if (user[i]) ordered.push(user[i])
    }
    const sessions=ordered.slice((page-1)*limit,page*limit).map(r=>{
        const usage=this.q(`SELECT usage,t.created_at FROM native_turns t JOIN native_bindings n USING(space_id,member_id,binding_rev)
          WHERE n.member_id=? AND n.platform=? AND n.session_hash=? AND t.usage IS NOT NULL ORDER BY t.rowid DESC LIMIT 1`)
          .get(b.member_id,b.platform,r.session_hash)
        const spaces=this.spaces(r).filter(id=>this.l.allowed(id,operator)&&this.l.allowed(id,b.member_id) &&
          (this.l.space(id).kind!=='room'||this.l.joined(id,b.member_id))).map(id=>({space_id:id,title:this.l.space(id).title}))
        const reason=this.reason(r,b)
        const live=[...this.d.sessions.values()].find(s=>s.binding.member_id===b.member_id && idOf(s.binding)===r.session_hash)
        const state=['busy_check_unavailable','unavailable'].includes(reason)||live?.status==='unavailable'
          ? 'unavailable' : reason==='busy'||live?.running?'busy':'idle'
        return {key:r.session_key,title:r.title,cwd:r.cwd,origin:r.origin,created_at:r.created_at,last_used:r.last_used,
          purpose:this.redactRooms(b,r.purpose),progress:this.redactRooms(b,r.progress),next:this.redactRooms(b,r.next),usage:usage?JSON.parse(usage.usage):null,usage_at:usage?.created_at??null,
          spaces,state,reason:reason??(state==='idle'?null:state),access:r.access,revision:r.revision}
      })
    return {current:current?.session_key??null,reason:this.redactRooms(b,b.choice_reason)??null,requested:choice?.target??null,
      total:rows.length,page,limit,next_page:page*limit<rows.length?page+1:null,sessions}
  }
  project(b,message) {
    if (!this.current(b)) return {}
    const second=this.q("SELECT 1 FROM native_turns WHERE space_id=? AND member_id=? AND state='selected' AND message_id=?")
      .get(b.space_id,b.member_id,message)
    const route=this.d.get(b.space_id,b.member_id)
    const view=this.list(b,route.listRequest??{})
    const flags={execute_only:!!second || b.platform!=='codex' || this.waiting(b).length>0,choice_error:route.choiceError??null}
    route.choiceError=null
    // Clock and usage updates alone need not resend the catalog.
    const stable=view.sessions.map(({last_used,usage,usage_at,...item})=>item).sort((a,b)=>a.key.localeCompare(b.key))
    const key=digest(JSON.stringify([view.total,stable]))
    if (!route.listRequest && !flags.choice_error && route.catalogHash===key) {
      return {session:{current:view.current,...flags}}
    }
    if (!route.listRequest) route.catalogHash=key
    route.listRequest=null
    return {session:{...view,...flags}}
  }
  attention() {
    const items=[]
    for (const c of this.q("SELECT * FROM session_choices WHERE state='ask'").all()) {
      const r=this.get(c.target)
      if (!r || !this.canInspect(r) || !this.d.root(c.member_id) || !this.l.allowed(c.space_id,operator) ||
          !this.l.allowed(c.space_id,c.member_id) || (c.message_id&&!this.l.canRead(c.space_id,operator,c.message_id))) continue
      items.push({kind:'session_access',item_id:c.request_id,request_id:c.request_id,created_at:c.created_at,
        member_id:c.member_id,space_id:c.space_id,message_id:c.message_id,reason:c.reason,key:r.session_key,
        platform:r.platform,title:r.title,cwd:r.cwd,revision:r.revision,
        limits:r.platform==='agy'?['busy_check_unavailable','folder_writes_may_bypass_approval']:['platform_requests_only'],
        can_allow:true})
    }
    return items
  }
  decide(action,msg) {
    const result=atomic(this.db,()=>{
      const revoke=action==='revoke'
      const card=!revoke && this.attention().find(i=>i.request_id===msg.request_id)
      if (!revoke&&!card) throw conflict()
      const r=this.get(revoke?msg.key:card.key)
      if (!r || r.origin!=='user' || (action!=='deny' && (r.member_id!==msg.member_id||r.revision!==msg.revision))) throw conflict()
      if (action==='allow' && !card.can_allow) throw new CoreError('busy_check_unavailable',409)
      if (action!=='deny') {
        this.q('UPDATE session_pool SET access=?,revision=revision+1 WHERE session_key=?')
          .run(revoke?'revoked':'granted',r.session_key)
      }
      if (action==='allow') this.q("UPDATE session_choices SET state='ready' WHERE target=?").run(r.session_key)
      else if (revoke) this.q('DELETE FROM session_choices WHERE target=?').run(r.session_key)
      else this.q('DELETE FROM session_choices WHERE request_id=?').run(card.request_id)
      record(this.db,card?.space_id??'lobby','session.'+action,r.session_key,{member_id:r.member_id})
      return {member_id:r.member_id,key:r.session_key,action}
    })
    for (const s of this.d.sessions.values()) if (s.binding.member_id===result.member_id) {
      s.retryAt=0
      s.catalogHash=null
      s.changed()
    }
    return result
  }
  choose(b,action,space,message) {
    const target=action?.action==='use' && validId(action.key)?this.get(action.key):null
    const reason=safe(action?.reason),purpose=safe(action?.purpose)
    if (!reason || (!target && !(action?.action==='new' && purpose))) throw conflict()
    const dest={...b,space_id:space}
    this.scope(dest)
    const problem=target&&this.reason(target,dest)
    if (problem && !['busy','approval_required'].includes(problem)) throw new CoreError(problem,409)
    const ask=target?.origin==='user' && target.access!=='granted'
    this.q('INSERT OR REPLACE INTO session_choices VALUES(?,?,?,?,?,?,?,?,?)').run(space,b.member_id,target?.session_key??null,
      purpose,reason,randomUUID(),ask?'ask':'ready',now(),message??null)
    record(this.db,space,'session.requested',b.member_id,{target:target?.session_key,ask})
  }
  room(b,space,action) {
    const source=this.current(b)
    if (!source) return
    if (action?.action==='new') this.choose(b,action,space)
    else if (this.allowed(source,space)) this.choose(b,{action:'use',key:source.session_key,reason:'建房或加入时继续使用'},space)
  }
  finish(b,turn,result,pure) {
    const r=this.current(b)
    if (!r) return false
    const {checkpoint,session_action:a}=result
    this.q(`UPDATE session_pool SET last_used=?,purpose=coalesce(?,purpose),progress=coalesce(?,progress),next=coalesce(?,next)
      WHERE session_key=?`).run(now(),safe(result.session_purpose),checkpoint?.progress??null,checkpoint?.next??null,r.session_key)
    const route=this.d.get(b.space_id,b.member_id)
    if (a?.action==='list') {
      route.listRequest={q:safe(a.q??a.keyword,120)??'',page:Number.isSafeInteger(a.page)&&a.page>0?a.page:1}
    }
    if (result.kind==='select' && b.platform!=='codex') return false
    if (!['use','new'].includes(a?.action)) return false
    const prior=this.q(`SELECT 1 FROM native_turns WHERE member_id=? AND space_id=? AND state='selected' AND message_id=?`)
      .get(b.member_id,b.space_id,turn.message_id)
    if (prior || turn.amendment_state || (a.action==='use' && a.key===r.session_key)) return false
    try {
      if (this.waiting(b).length) throw new CoreError('pending_choice',409)
      this.choose(b,a,b.space_id,turn.message_id)
    } catch (err) {
      route.choiceError=err instanceof CoreError?err.message:'session_conflict'
      record(this.db,b.space_id,'session.selection_denied',turn.attempt_id,{reason:route.choiceError})
    }
    if (!pure || result.kind!=='select' || !JSON.parse(turn.inputs).length) return false
    // Retain the selection attempt intact. Only its exact inputs move to execution.
    this.q("UPDATE native_turns SET state='selected',reason='session_choice' WHERE attempt_id=?").run(turn.attempt_id)
    const batch=randomUUID()
    this.q(`UPDATE deliveries SET state='queued',batch=CASE WHEN wake IS NULL THEN NULL ELSE ? END,
      due_ms=CASE WHEN wake IS NULL THEN NULL ELSE 0 END,attempt_id=NULL WHERE attempt_id=?`).run(batch,turn.attempt_id)
    this.q('DELETE FROM attachment_inputs WHERE attempt_id=?').run(turn.attempt_id)
    record(this.db,b.space_id,'session.selected',turn.attempt_id,{batch})
    return true
  }
  reuse(b) {
    const choice=this.choice(b)
    if (choice) return choice.target && this.get(choice.target)
    return this.q(`SELECT * FROM session_pool WHERE member_id=? AND platform=? AND origin='hub'
      ORDER BY last_used DESC`).all(b.member_id,b.platform).find(r=>!this.reason(r,b))??null
  }
  async allocate(b) {
    const r=this.reuse(b),pick=this.choice(b)
    if (r) {
      await this.checkTarget(r,b)
      return {session_ref:r.session_ref,cwd:r.cwd,user_session:r.origin==='user',choice_reason:pick?.reason??'最近用过的空闲会话'}
    }
    const created=await this.c.provider.create(b.platform,b.executable)
    return {...created,choice_reason:pick?.reason??'没有可用会话'}
  }
  save(b,origin='hub') {
    this.remember(b,origin)
    const choice=this.choice(b)
    if (choice && !b.lazy) {
      if (!choice.target && choice.state==='ready') this.q('UPDATE session_pool SET purpose=? WHERE session_key=?').run(choice.purpose,this.current(b).session_key)
      this.q('DELETE FROM session_choices WHERE space_id=? AND member_id=?').run(b.space_id,b.member_id)
    }
  }
  // An optional suggestion never blocks the queue. A pure choice suspends
  // just its original inputs (including summaries), not later batches.
  waiting(b) {
    const pick=this.choice(b)
    if (pick?.state!=='ask' || !this.canInspect(this.get(pick.target))) return []
    const turn=this.q(`SELECT inputs FROM native_turns WHERE space_id=? AND member_id=? AND message_id=? AND state='selected'`)
      .get(b.space_id,b.member_id,pick.message_id)
    return turn?JSON.parse(turn.inputs):[]
  }
  gate(s,batch) {
    const b=s.binding, row=this.current(b)
    if (!row) return true
    const choice=this.choice(b)
    const pick=choice?.state==='ready'?choice:null
    const exhausted=this.l.preferences?.quotas.get(b.platform)?.rows?.find(r=>r.used_percent>=100 &&
      !r.reason && Date.parse(r.resets_at)>Date.now())
    if (exhausted) {
      s.waitReason='quota_exhausted'
      s.retryAt=Math.min(Date.now()+60000,Date.parse(exhausted.resets_at))
      return false
    }
    if (s.waitReason==='quota_exhausted') s.waitReason=null
    if (s.preparing) return false
    if (!pick && row.access==='revoked') {
      const fallback=this.q(`SELECT * FROM session_pool WHERE platform=? AND member_id=? AND origin='hub' ORDER BY last_used DESC`)
        .all(b.platform,b.member_id).find(r=>!this.reason(r,b))
      const action=fallback?{action:'use',key:fallback.session_key}:{action:'new',purpose:'继续当前工作'}
      this.choose(b,{...action,reason:'用户已收回原会话授权'},b.space_id)
      return false
    }
    if (pick || s.stale || (row.origin==='user' && s.checkedBatch!==batch)) {
      s.preparing=true
      const task=this.prepare(s,pick,row,batch).catch(e=>{
        s.waitReason=e.message==='busy'?'busy':'session_unavailable'
        s.retryAt=Date.now()+(s.waitReason==='busy'?1500:15000)
      }).finally(()=>{
        s.preparing=false
        this.c.inFlight.delete(task)
        if (!this.c.closed) s.changed()
      })
      this.c.inFlight.add(task)
      return false
    }
    s.checkedBatch=null
    if (this.reason(row,b)) { s.retryAt=Date.now()+1000;return false }
    return true
  }
  async checkTarget(target,b) {
    if (target.origin==='user') {
      if (target.access!=='granted' || !this.canInspect(target)) throw conflict()
      const state=await this.c.provider.inspect(target)
      if (state!=='idle') throw Error(state==='busy'?'busy':'unavailable')
      this.q("UPDATE session_pool SET external_state='idle' WHERE session_key=?").run(target.session_key)
    }
    const live=this.get(target.session_key)
    const reason=this.reason(live,b)
    if (reason) throw Error(reason)
  }
  async prepare(s,pick,current,batch) {
    const b=s.binding
    const target=pick?(pick.target?this.get(pick.target):null):current
    if (target) await this.checkTarget(target,b)
    if (this.c.closed || !this.q("SELECT 1 FROM deliveries WHERE space_id=? AND member_id=? AND state='queued' AND batch IS NOT NULL")
      .get(b.space_id,b.member_id)) return
    if (pick) {
      const dest=target??await this.c.provider.create(b.platform,this.c.resolve(b))
      if (this.c.closed || s.binding!==b || this.choice(b)?.request_id!==pick.request_id) throw conflict()
      this.scope(b)
      if (target && this.reason(this.get(target.session_key),b)) throw conflict()
      await s.retarget({session_ref:dest.session_ref,cwd:dest.cwd,choice_reason:pick.reason,user_session:target?.origin==='user'})
    } else await s.reload()
    if (s.deferred) return
    if (s.status==='ready') s.checkedBatch=batch
    s.waitReason=null
    s.retryAt=0
  }
}
