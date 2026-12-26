import { words } from './language.mts'
import {randomUUID} from 'node:crypto'
import {operator} from '../group/state.mjs'
import {atomic,CoreError,now,record,validId} from './storage.mts'
import {line} from './questions.mjs'
import {checklist,append,supplement,itemFaults,markItems,deliver,verify} from './checklist.mts'
import {explained} from './marking.mts'
import {WorkCosts} from './work-costs.mts'
import {pickHelper} from './work-policy.mjs'
import {LONGEST,ROUNDS} from './team.mjs'
import {WorkDocs} from './work-docs.mts'
import {Projects,passed} from './projects.mts'

const closed=w=>['verified','closed'].includes(w.state)
const byUser=(l,row)=>row.author_id===operator && (!l.schedules || l.schedules.userWrote(row.message_id))
const minutes=10*60_000
const pairs=text=>{
  const flat=String(text).toLowerCase().replace(/[\s\p{P}]/gu,'')
  return new Set(Array.from({length:Math.max(0,flat.length-1)},(_,i)=>flat.slice(i,i+2)))
}
// More than half of its title is in what was said.
const called=(title,said)=>{
  const own=[...pairs(title)]
  return own.length>2&&own.filter(p=>said.has(p)).length*2>own.length
}
const decode=row=>row && JSON.parse(row.doc)
const conflict=()=>new CoreError('work_conflict',409)
// The events worth telling the user about after an absence, and what each is called there.
const happened={'work.claimed':'started','work.started':'started','work.done':'claimed','work.partial':'partial','work.wait':'blocked','work.verify':'verified',
  'space.created':'room_opened','turn.ended_without_reply':'no_reply'}
const failed=new Set(['platform_failed','platform_error','max_tokens','max_turn_requests','refusal'])

export class Claims {
  constructor(l) {
    this.l=l
    this.db=l.db
    this.db.exec(`CREATE TABLE IF NOT EXISTS work_items(
      space_id TEXT, message_id TEXT, part INTEGER, work_id TEXT UNIQUE, doc TEXT NOT NULL,
      PRIMARY KEY(space_id,message_id,part), FOREIGN KEY(space_id,message_id) REFERENCES messages) STRICT;
      CREATE TABLE IF NOT EXISTS work_seen(space_id TEXT,attempt_id TEXT,work_id TEXT,generation INTEGER,result_id TEXT,offered_to TEXT,
        PRIMARY KEY(attempt_id,work_id)) STRICT;
      CREATE TABLE IF NOT EXISTS work_links(space_id TEXT,message_id TEXT,work_id TEXT,
        PRIMARY KEY(space_id,message_id,work_id)) STRICT;
      CREATE TABLE IF NOT EXISTS work_counts(space_id TEXT,work_id TEXT,member TEXT,n INTEGER,
        PRIMARY KEY(space_id,work_id,member)) STRICT;`)
    if(!this.db.prepare('PRAGMA table_info(work_seen)').all().some(c=>c.name==='list_version')){
      this.db.exec('ALTER TABLE work_seen ADD COLUMN list_version INTEGER')
    }
    this.costs=new WorkCosts(this.db)
    this.docs=new WorkDocs(this.db)
    this.projects=new Projects(this)
    // Existing work predates automatic documents. Project it once; afterwards
    // every mutation goes through save(), which keeps the two in lockstep.
    for(const row of this.db.prepare('SELECT doc FROM work_items ORDER BY rowid').all()){
      const w=decode(row)
      this.docs.sync(w,'snapshot',null,w.updated_at??w.created_at)
    }
    l.claims=this
  }
  get(space,key) {
    return validId(space) && validId(key) && decode(this.l.query('SELECT doc FROM work_items WHERE space_id=? AND work_id=?').get(space,key))
  }
  rows(space) {
    return this.l.query('SELECT doc FROM work_items WHERE space_id=? ORDER BY rowid DESC').all(space).map(decode)
  }
  visible(w,actor) {
    return w && this.l.allowed(w.space_id,actor) && w.sources.every(id=>this.l.canRead(w.space_id,actor,id))
  }
  ensureList(w) {
    if(!w.checklist){
      const root=this.db.prepare('SELECT body FROM messages WHERE space_id=? AND message_id=?').get(w.space_id,w.message_id)
      w.checklist=checklist(root?.body??'')
    }
    return w.checklist
  }
  view(w,operatorView=false) {
    const {sources,nudged,refused,items_error,autoReview,reviewTrack,quieted,...item}=w
    if(this.held(w))item.held=true
    // Whom it called and how often is its own bookkeeping.
    if(w.step){const {project_id,n,after,check,checker,files,unchecked,external}=w.step;item.step={project_id,n,after,check,checker,files,...(unchecked?{unchecked}:{}),...(external?{external}:{})}}
    if(w.plan)item.plan={state:w.plan.state}
    if(operatorView){
      if(!closed(w))item.checklist=this.ensureList(w)
      item.costs=this.costs.forWork(w)
    }
    return item
  }
  save(w,action,actor,attempt) {
    w.updated_at=now()
    this.db.prepare(`INSERT INTO work_items VALUES(?,?,?,?,?)
      ON CONFLICT(work_id) DO UPDATE SET doc=excluded.doc`).run(w.space_id,w.message_id,w.part,w.work_id,JSON.stringify(w))
    this.docs.sync(w,action,actor??null,w.updated_at)
    if(w.step||w.plan||w.autoReview)this.projects.stirred=true
    if(this.l.arranger)this.l.arranger.stirred=true
    if(attempt)this.costs.link(w,attempt)
    if(attempt&&actor===w.owner_id&&w.title!=='work.untitled')this.l.book?.worked(attempt,w.title,w.progress,w.next)
    record(this.db,w.space_id,'work.'+action,w.work_id,{actor,attempt,generation:w.generation})
    // Files are only readable copies: a bad disk or a half-written document never affects the work record or delivery.
    if(this.l.archive)this.l.archive.stirred=true
    // Only a count for now: a fault in it must never cost anyone a delivery.
    if(['done','partial'].includes(action))try{this.l.memory?.organizer?.delivery(w,action,w.updated_at)}catch{}
  }
  link(w,message) {
    this.db.prepare('INSERT OR IGNORE INTO work_links VALUES(?,?,?)').run(w.space_id,message,w.work_id)
  }
  open(space,message,part=1,title) {
    if (!Number.isSafeInteger(part)||part<1||part>32||!validId(message)) return
    const root=this.db.prepare('SELECT * FROM messages WHERE space_id=? AND message_id=? AND author_id=? AND posted=1')
      .get(space,message,operator)
    if (!root || !byUser(this.l,root)) return
    const text=root.body.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)[part-1]
    if (!text && (part>1 || root.body.trim())) return
    const existing=decode(this.db.prepare('SELECT doc FROM work_items WHERE space_id=? AND message_id=? AND part=?').get(space,message,part))
    if (existing) return existing
    const w={space_id:space,message_id:message,part,work_id:randomUUID(),title:line(title,100)??'work.untitled',checklist:checklist(root.body),
      owner_id:null,generation:0,state:'open',participants:[],sources:[message],created_at:now()}
    this.save(w,'opened',null)
    this.link(w,message)
    this.db.prepare(`INSERT INTO work_counts SELECT space_id,?,member_id,1 FROM deliveries
      WHERE space_id=? AND message_id=? AND wake IS NOT NULL`).run(w.work_id,space,message)
    return w
  }
  /** Set aside, by itself or with the goal it hangs on: nobody is called for it and nobody is reminded. */
  held(w) {
    if(w.step){const plan=this.get(w.space_id,w.step.project_id);return !!plan&&this.held(plan)}
    if(w.shelved)return true
    return !w.released&&!!w.goal_id&&!!this.l.board?.holds(w.goal_id)
  }
  /** Calls nobody has taken up yet are withdrawn. Whoever is at it ends the turn, and what comes of it counts. */
  quiet(w) {
    if(w.quieted)return
    const all=[w,...(w.plan?this.projects.steps(w):[])].filter(one=>!closed(one))
    for(const one of all){
      this.projects.drop(one)
      // A check that was asked for and not begun is asked for again later, of the same member if need be.
      const call=one.checking&&one.reviewTrack?.call
      if(call&&!this.db.prepare("SELECT 1 FROM deliveries WHERE space_id=? AND message_id=? AND state<>'withdrawn'").get(one.space_id,call)){
        one.reviewTrack.tried=one.reviewTrack.tried.filter(id=>id!==one.checking.member_id)
        delete one.reviewTrack.call
        delete one.checking
      }
      if(one===w)one.quieted=true
      this.save(one,'quiet',null)
    }
  }
  /** On from where it stood: whoever has it is called again, with nothing counted against anybody. */
  wake(w) {
    if(!w.quieted)return
    delete w.quieted
    for(const one of [w,...(w.plan?this.projects.steps(w):[])]){
      if(closed(one)&&one!==w)continue
      const track=one.step??one.plan,busy=this.busy(one)
      if(track){
        Object.assign(track,{asked:null,quiet:0,turns:0})
        if(!busy){
          if(one.step)delete track.tried
          if(one.step&&['working','partial'].includes(one.state))track.call??='project.resumed'
        }
      }else{
        one.nudged=false
        if(!busy&&['working','partial'].includes(one.state)&&this.candidates(one).some(m=>m.member_id===one.owner_id))
          this.notify(one,'work.resumed',one.owner_id,this.l.dispatch.members(one.space_id).filter(m=>m.tier&&this.visible(one,m.member_id)).map(m=>m.member_id))
      }
      this.save(one,'wake',null)
    }
    this.l.dispatch.schedule()
  }
  /** A turn that broke off, called for nothing but what has been set aside since. */
  resting(attempt) {
    const calls=this.db.prepare(`SELECT m.author_id,m.message_id,k.work_id,d.space_id FROM deliveries d JOIN messages m USING(space_id,message_id)
      LEFT JOIN work_links k USING(space_id,message_id) WHERE d.attempt_id=? AND d.wake IS NOT NULL`).all(attempt)
    return calls.length>0&&calls.every(c=>{
      const w=c.author_id!==operator&&c.work_id&&this.get(c.space_id,c.work_id)
      return w&&this.held(w)
    })
  }
  /** One more point the user wants true at the end. */
  ask(w,text) { append(this.ensureList(w),text,'user') }
  /** The user started this as a plan: it has its lead from the first moment, who lays out the steps unless they are here already. */
  launch(space,message,lead,steps) {
    const w=this.open(space,message)
    Object.assign(w,{title:line(w.checklist.items[0].text,100)??w.title,owner_id:lead,generation:1,state:'working',participants:[lead],plan:{state:'active'}})
    if (!this.visible(w,lead)) throw new CoreError('not_connected',409)
    if (steps && !this.projects.plan(w,steps,operator)) throw new CoreError('invalid_input',400)
    this.save(w,'launched',operator)
  }
  list(space) {
    this.l.space(space)
    return {items:this.rows(space).filter(w=>this.visible(w,operator)).map(w=>this.view(w,true))}
  }
  /**
   * Read the current task document within the same visibility boundary as
   * the work item. Its full revision history is available separately.
   */
  document(space,workId,actor=operator) {
    const w=this.get(space,workId)
    if(!this.visible(w,actor)) return null
    return this.docs.sync(w,'refresh',null,w.updated_at)
  }
  documentRevisions(space,workId,actor=operator) {
    const w=this.get(space,workId)
    if(!this.visible(w,actor)) return []
    this.docs.sync(w,'refresh',null,w.updated_at)
    return this.docs.revisions(workId)
  }
  /** The matters the user can see, by where they stand. What was handed in comes from the work document, never from a member's word.
   *  @returns {{works:import('../shared/core.mts').WorkbenchEntry[],ended:import('../shared/core.mts').WorkbenchEntry[],running:import('../shared/core.mts').RunningTurn[],digest:import('../shared/core.mts').DigestEntry[]}} */
  workbench() {
    const works=[],ended=[]
    for (const {space_id} of this.db.prepare('SELECT DISTINCT space_id FROM work_items').all()) {
      if (!this.l.allowed(space_id,operator)) continue
      for (const raw of this.rows(space_id)) {
        if (!this.visible(raw,operator)) continue
        const handed=(closed(raw)?this.docs.latest(raw.work_id):this.docs.sync(raw,'refresh',null,raw.updated_at))?.deliverables
        const w=this.view(raw,true)
        if(!raw.step&&raw.state==='done'&&!raw.checking){
          // Also project eligibility for old cards, without scheduling old work.
          w.check_candidates=this.reviewers(raw).map(m=>m.member_id)
          if(!w.check_candidates.length)w.check_stuck='no_checker'
        }
        // One the user ended is still something that was done; one nobody ever took on is not.
        if (w.state==='closed'&&!w.result_message_id) continue
        const state=w.state==='closed'?'closed':w.state==='verified'?'verified':w.state==='done'&&!w.stuck?'claimed':
          w.stuck||w.state==='waiting'||w.takeover?'blocked':w.state==='partial'?'partial':w.state==='planned'?'planned':'active'
        const origin={space_id,message_id:w.message_id}
        const participants=w.participants.filter(id=>id!==w.owner_id).map(member_id=>({member_id,role:'assist'}))
        const reviewers=new Map()
        for(const item of w.checklist?.items??[])if(item.review)reviewers.set(item.review.reviewer,item.review.findings)
        if(w.review)reviewers.set(w.review.reviewer,w.review.findings)
        for(const [member_id,note] of reviewers)participants.push({member_id,role:'reviewer',note})
        ;(w.state==='closed'?ended:works).push({...w,...this.l.archive?.shown(raw.todo_id??raw.work_id),title:this.called(raw),origin,source:{space_id,message_id:w.result_message_id??w.message_id},
          state,participants,version:'v'+w.generation,next_step:w.next??null,
          blocker:state==='blocked'?{reason:w.stuck?'work.stuck.'+w.stuck:w.takeover?'work.owner_unavailable':w.next}:null,
          live:closed(raw)?[]:this.live(w),
          result:handed?.result_message_id?{message_id:handed.result_message_id,summary:handed.summary,artifacts:handed.artifacts}:null,
          verification:{state:w.review?'verified':w.state==='done'?'claimed':'pending',
            by_member_id:w.review?.reviewer??null,took_part:this.producers(raw).has(w.review?.reviewer),summary:w.review?.findings??null}})
      }
    }
    const newest=(a,b)=>b.updated_at.localeCompare(a.updated_at)
    return {works:works.sort(newest),ended:ended.sort(newest).slice(0,20),running:this.running(),digest:this.digest()}
  }
  /** A matter nobody named goes by the words that opened it. */
  called(w) {
    return w.title==='work.untitled'?line(this.db.prepare('SELECT body FROM messages WHERE space_id=? AND message_id=?').get(w.space_id,w.message_id)?.body,80)??w.title:w.title
  }
  /** Who is at it this very moment. Having taken it on is not the same. */
  live(w) {
    return this.db.prepare(`SELECT t.attempt_id,t.member_id FROM work_attempts a JOIN native_turns t USING(attempt_id)
      WHERE a.work_id=? AND t.space_id=? AND t.state IN ('submitted','running') ORDER BY t.rowid`).all(w.work_id,w.space_id)
  }
  /** What happened lately, from recorded events alone: newest first, each matter once per kind of event.
   *  @returns {import('../shared/core.mts').DigestEntry[]} */
  digest(at=new Date()) {
    const evening=new Date(at.getFullYear(),at.getMonth(),at.getDate()-1,18).toISOString()
    const day=new Date(at.getTime()-86400000).toISOString()
    const seen=new Set(),items=[]
    const rows=this.db.prepare(`SELECT seq,space_id,kind,subject_id,created_at,detail FROM receipts
      WHERE kind IN (${Object.keys(happened).map(()=>'?').join(',')}) ORDER BY seq DESC LIMIT 400`).all(...Object.keys(happened))
    for (const r of rows) {
      const {kind,created_at,space_id}=r,detail=JSON.parse(r.detail)
      let entry
      if (kind==='space.created') {
        const room=this.db.prepare("SELECT title FROM spaces WHERE space_id=? AND kind='room'").get(space_id)
        if (room && this.l.allowed(space_id,operator)) entry={key:space_id,title:room.title,detail:null,member_id:null,message_id:null}
      } else if (kind==='turn.ended_without_reply') {
        if (!failed.has(detail.reason)) continue
        const turn=this.db.prepare(`SELECT t.member_id,t.message_id,m.body FROM native_turns t JOIN messages m USING(space_id,message_id)
          WHERE t.attempt_id=? AND NOT EXISTS(SELECT 1 FROM receipts s WHERE s.kind='work.system' AND s.subject_id=m.author_id)`).get(r.subject_id)
        if (turn && this.l.allowed(space_id,operator) && this.l.canRead(space_id,operator,turn.message_id))
          entry={key:turn.message_id+turn.member_id,title:line(turn.body,80),detail:null,member_id:turn.member_id,message_id:turn.message_id}
      } else {
        const w=this.get(space_id,r.subject_id)
        if (!this.visible(w,operator) || (kind==='work.verify' && !w.review)) continue
        // Only the newest event still matches what the matter says about itself now.
        const latest=!seen.has(w.work_id)
        // Its start is no news once something came of it.
        if (kind==='work.claimed' && !latest) continue
        seen.add(w.work_id)
        entry={key:w.work_id,title:this.called(w),detail:latest?(kind==='work.wait'?w.next:w.progress)??null:null,
          member_id:detail.actor===operator?null:detail.actor??null,message_id:latest&&w.result_message_id||w.message_id}
      }
      if (!entry || seen.has(kind+entry.key)) continue
      const {key,...rest}=entry
      seen.add(kind+key)
      items.push({event_id:String(r.seq),kind:happened[kind],...rest,space_id,created_at,
        window:created_at>=evening?'overnight':created_at>=day?'day':'older'})
      if (items.length===60) break
    }
    return items
  }
  /** What members are at right now that nobody has taken on as work. It is on the board all the same, and gone once answered. */
  running() {
    return this.db.prepare(`SELECT t.attempt_id,t.space_id,t.member_id,t.message_id,t.created_at,m.body FROM native_turns t
      JOIN messages m USING(space_id,message_id) WHERE t.state IN ('submitted','running')
      AND NOT EXISTS(SELECT 1 FROM work_attempts a WHERE a.attempt_id=t.attempt_id)
      AND NOT EXISTS(SELECT 1 FROM receipts r WHERE r.kind='work.system' AND r.subject_id=m.author_id)
      AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.attempt_id=t.attempt_id AND d.message_id=t.message_id AND d.mode='duty')
      ORDER BY t.created_at DESC`).all()
      .filter(t=>this.l.allowed(t.space_id,operator) && this.l.canRead(t.space_id,operator,t.message_id))
      .map(({body,...t})=>({...t,title:line(body,80)}))
  }
  remember(w,attempt) {
    this.db.prepare('INSERT OR REPLACE INTO work_seen VALUES(?,?,?,?,?,?,?)').run(w.space_id,attempt,w.work_id,w.generation,w.result_message_id??null,w.offered_to??null,this.ensureList(w).version)
  }
  project(b,attempt,rows) {
    const woke=rows.filter(r=>r.wake), active=new Set(woke.map(r=>r.message_id))
    const all=this.rows(b.space_id).filter(w=>w.state!=='closed'&&this.visible(w,b.member_id))
      .sort((a,b)=>b.updated_at.localeCompare(a.updated_at))
    const said=pairs(woke.map(r=>r.body??'').join(' '))
    // What the message belongs to, what was handed to this member, what it calls by name, and what this member has in hand.
    const going=all.filter(w=>!this.held(w))
    const full=new Set(all.filter(w=>w.sources.some(id=>active.has(id))||w.offered_to===b.member_id||called(w.title,said)))
    for (const w of going.filter(w=>w.owner_id===b.member_id&&['working','waiting','partial'].includes(w.state)).slice(0,2)) full.add(w)
    const open=going.filter(w=>!closed(w))
    // 「Go on」 or 「check it」 names nothing: the matter touched last is the likeliest one.
    if (!full.size&&open.length&&woke.some(r=>byUser(this.l,r))) full.add(open[0])
    const assigned=[...full].find(w=>w.checking?.member_id===b.member_id&&active.has(w.reviewTrack?.call))
    if(assigned){
      this.remember(assigned,attempt)
      return {work:[this.shown(assigned,true)]}
    }
    const work=[...full,...open.filter(w=>!full.has(w))].slice(0,Math.max(6,full.size))
    for (const w of work) this.remember(w,attempt)
    return work.length?{work:work.map(w=>this.shown(w,full.has(w)))}:{}
  }
  /** The matters a message belongs to, for the turn it was put into: as they stand now, so that turn can still report on them. */
  linked(b,attempt,message) {
    const work=this.rows(b.space_id).filter(w=>w.state!=='closed'&&w.sources.includes(message)&&this.visible(w,b.member_id))
    for (const w of work) {
      this.remember(w,attempt)
      this.db.prepare('INSERT OR IGNORE INTO work_attempts VALUES(?,?)').run(w.work_id,attempt)
    }
    return work.map(w=>this.shown(w,true))
  }
  shown(w,full) {
    const view=this.docs.memberView(this.docs.sync(w,'refresh',null,w.updated_at),full)
    if(full&&w.checking) Object.assign(view,{checking:w.checking,check_error:w.check_error})
    if(full&&w.items_error)view.items_error=explained(w.items_error,this.l.language)
    if(full&&(w.plan||w.step))Object.assign(view,this.projects.shown(w,id=>this.docs.latest(id)))
    if(this.held(w))view.shelved=true
    if(full&&(w.arranged||w.step&&this.get(w.space_id,w.step.project_id)?.arranged))view.arranged=true
    if(this.l.archive){const folder=this.l.archive.pathFor(w.todo_id??w.work_id??w.step?.project_id);if(folder)view.folder=folder}
    return w.takeover?{...view,takeover:true}:view
  }
  // One matter in full, for a member that saw only its title.
  look(b,id) {
    const w=this.rows(b.space_id).find(w=>w.work_id===id)
    return w&&this.visible(w,b.member_id)?this.shown(w,true):null
  }
  // Use the version actually projected to this attempt. An agent cannot
  // acquire a newer lease by echoing a newer number in its final message.
  observed(turn,id) {
    const w=this.get(turn.space_id,id)
    const seen=w && this.db.prepare('SELECT generation,list_version FROM work_seen WHERE attempt_id=? AND work_id=?').get(turn.attempt_id,id)
    // A step whose turn has not come is nobody's to report on yet.
    return seen && seen.generation===w?.generation && this.visible(w,turn.member_id) && !closed(w) && w.state!=='planned' &&
      seen.list_version===this.ensureList(w).version ? w : null
  }
  take(turn,a,solo=false) {
    if (!a || typeof a!=='object') return
    const {space_id:space,member_id:actor,attempt_id:id}=turn
    if(this.stopped(space,actor))return
    let w
    if (a.work_id) w=this.observed(turn,a.work_id)
    else {
      const message=a.message_id??turn.message_id
      if (!validId(message)) return
      const root=this.db.prepare(`SELECT m.mentions FROM deliveries d JOIN messages m USING(space_id,message_id)
        WHERE d.space_id=? AND d.message_id=? AND d.attempt_id=? AND d.member_id=? AND d.wake IS NOT NULL
          AND m.posted=1 AND m.author_id=?`).get(space,message,id,actor,operator)
      if (!root || !byUser(this.l,{author_id:operator,message_id:message}) || (solo && JSON.stringify([actor])!==root.mentions && this.l.space(space).kind!=='direct')) return
      w=this.open(space,message,a.part,a.title)
    }
    // What the user gave this member to lead is its own already; saying so again changes nothing.
    if (w?.plan && w.owner_id===actor) return this.observed(turn,w.work_id)
    if (!w || (w.owner_id && !w.takeover) || closed(w) || !this.visible(w,actor)) return
    if(!supplement(this.ensureList(w),a.extra))return
    w.takeover=false
    w.nudged=false
    w.offered_to=null
    w.owner_id=actor
    w.generation++
    w.state='working'
    w.progress=line(a.progress,240)
    w.title=line(a.title,100)??w.title
    w.participants=[...new Set([...w.participants,actor])]
    w.sources=[...new Set([...w.sources,...JSON.parse(turn.inputs)])]
    this.remember(w,id)
    this.save(w,'claimed',actor,id)
    return w
  }
  stopped(space,actor) {
    const route=this.l.dispatch.get(space,actor)
    const platform=route?.carrier?.platform??route?.binding.platform
    return this.l.preferences?.guard(platform)?.stopped
  }
  finish(turn,answer,reply) {
    if(this.l.space(turn.space_id).state!=='active')return
    const a=answer.work
    const related=this.db.prepare(`SELECT DISTINCT l.work_id FROM deliveries d JOIN work_links l USING(space_id,message_id)
      WHERE d.attempt_id=? AND d.wake IS NOT NULL`).all(turn.attempt_id)
    for(const {work_id} of related){
      const target=this.get(turn.space_id,work_id)
      if(target?.checking?.member_id!==turn.member_id||!target.reviewTrack?.call)continue
      if(!this.db.prepare('SELECT 1 FROM deliveries WHERE attempt_id=? AND message_id=? AND wake IS NOT NULL')
        .get(turn.attempt_id,target.reviewTrack.call))continue
      if(a?.action!=='verify'||a.work_id!==work_id)
        return this.declineReview(turn,target,Array.isArray(a)?'multiple':'missing')
    }
    for (const {work_id} of related) {
      const item=this.observed(turn,work_id)
      if (item && (!a?.work_id || a.work_id===work_id)) this.link(item,reply)
    }
    const {space_id:space,member_id:actor,attempt_id:id}=turn
    if(Array.isArray(a))return this.declineReview(turn,null,'multiple')
    // A discussion, an answer or a review is not evidence of production.
    // Contributors report help against the exact item, or own a project step.
    if (!a || typeof a!=='object') {
      // The user answered and the member went on without a word about the matter: it no longer waits for the user.
      if (!answer.ask && this.db.prepare(`SELECT m.message_id,m.author_id FROM deliveries d JOIN messages m USING(space_id,message_id)
          WHERE d.attempt_id=? AND d.wake IS NOT NULL AND m.author_id=?`).all(id,operator).some(m=>byUser(this.l,m))) {
        for (const w of this.rows(space)) {
          if (!w.step&&!w.plan || w.state!=='waiting' || w.owner_id!==actor || w.updated_at>=turn.created_at) continue
          w.state='working'
          this.save(w,'answered',actor,id)
        }
      }
      return
    }
    let w=a.work_id?this.observed(turn,a.work_id):null
    if (!w && !a.work_id && ['progress','done','transfer','wait'].includes(a.action)) w=this.take(turn,a,!a.steps)
    if (!w) {
      if(a.action==='verify')this.declineReview(turn,null,'expired')
      record(this.db,space,'work.update_declined',id,{actor})
      return
    }
    const name=a.action
    if (name==='dismiss' && !w.owner_id && w.nudged &&
        this.db.prepare("SELECT 1 FROM deliveries WHERE attempt_id=? AND message_id=? AND wake IS NOT NULL")
          .get(id,w.sources.at(-1))) {
      w.state='closed'
    } else if (name==='accept' && w.offered_to===actor && w.state!=='done') {
      if (this.db.prepare('SELECT offered_to FROM work_seen WHERE attempt_id=? AND work_id=?')
        .get(id,w.work_id)?.offered_to!==actor) return
      if(this.stopped(space,actor))return
      w.owner_id=actor
      w.generation++
      w.offered_to=null
      w.takeover=false
      w.state='working'
      w.nudged=false
      delete w.items_error
    } else if (name==='verify') {
      if (!w.result_message_id || this.db.prepare('SELECT result_id FROM work_seen WHERE attempt_id=? AND work_id=?')
        .get(id,w.work_id)?.result_id!==w.result_message_id||w.state!=='done')
        return this.declineReview(turn,null,'expired')
      // One that was asked may answer, even if somebody without a part in it is there by now.
      const asked=w.checking?.member_id===actor||w.step?.tried?.who.includes(actor)
      if(actor===w.owner_id||this.producers(w).has(actor)&&!asked&&!this.reviewers(w).some(m=>m.member_id===actor))
        return this.declineReview(turn,w,'participant')
      if(w.checking&&(w.checking.member_id!==actor||!this.db.prepare(
        'SELECT 1 FROM deliveries WHERE attempt_id=? AND message_id=? AND wake IS NOT NULL'
      ).get(id,w.reviewTrack.call)))return this.declineReview(turn,null,'expired')
      if(w.checking&&(!Array.isArray(a.reviews)||a.reviews.length!==w.checklist.items.length))
        return this.declineReview(turn,w,'incomplete')
      if(!verify(w,a,actor))return this.declineReview(turn,w,'invalid')
      delete w.check_error
      if(w.step){
        if(w.state==='working'&&!this.projects.returned(w))answer.mentions=[w.owner_id]
        else answer.quiet=true
      }else{
        const returns=w.reviewTrack?.returns??0
        delete w.checking
        if(w.reviewTrack)delete w.reviewTrack.call
        if(w.state==='working'){
          this.clearReview(w)
          w.reviewTrack={returns:returns+1}
          if(returns>=1){
            w.check_stuck='rounds'
            w.nudged=true
            answer.mentions=[]
            answer.quiet=true
          }
          else answer.mentions=[w.owner_id]
        }else if(w.state==='verified')this.clearReview(w)
        else if(w.autoReview&&!w.reviewTrack.tried.includes(actor))w.reviewTrack.tried.push(actor)
      }
    } else if (name==='help' && w.state!=='done') {
      w.participants=[...new Set([...w.participants,actor])]
    } else if (w.owner_id===actor && (w.state!=='done'||!w.delivery)) {
      if(!markItems(w,a)) {
        // Kept with the matter, so whoever sent it sees the next time what was wrong with it.
        w.items_error=itemFaults(w.checklist,a.items).slice(0,8)
        this.db.prepare('UPDATE work_items SET doc=? WHERE work_id=?').run(JSON.stringify(w),w.work_id)
        record(this.db,space,'work.items_declined',id,{actor})
        return
      }
      delete w.items_error
      if (a.steps && name==='progress') {
        if (this.projects.plan(w,a.steps,actor,id)) answer.quiet=true
        else this.projects.declined(w,id,actor)
      }
      if (a.redo && name==='progress') {
        if (this.projects.redo(w,a.redo,actor,id)) answer.quiet=true
        else this.projects.declined(w,id,actor)
      }
      if (name==='transfer') {
        if (!validId(a.to)||a.to===actor||!this.visible(w,a.to)||!this.l.dispatch.get(space,a.to)||
          !JSON.parse(turn.inputs).every(input=>this.l.canRead(space,a.to,input))) return
        w.offered_to=a.to
        answer.mentions=[a.to]
      } else if (name==='wait' && line(a.next,240)) w.state='waiting'
      // The whole is not done while a step of it is not.
      else if (name==='done' && w.plan && !this.projects.steps(w).every(passed)) w.state='working'
      else if (name==='done') {
        deliver(w,reply)
        if(!w.step&&w.state==='done'){
          const returns=w.reviewTrack?.returns??0
          this.clearReview(w)
          w.autoReview=true
          w.reviewTrack={result:reply,returns,tried:[]}
        }
        // Whoever comes next is called by the order of the steps, not by a name in the text.
        if (w.step && w.state==='done') answer.quiet=true
      }
      else if (name==='progress') w.state='working'
      else return
    } else return
    const before=w.progress
    if (w.owner_id===actor) {
      w.participants=[...new Set([...w.participants,actor])]
      w.progress=line(a.progress??answer.checkpoint?.progress,240)??w.progress
      w.next=line(a.next??answer.checkpoint?.next,240)
    }
    w.sources=[...new Set([...w.sources,reply])]
    this.link(w,reply)
    if (w.owner_id===actor && w.stuck) delete w.stuck
    this.save(w,name==='done'&&w.state==='partial'?'partial':name,actor,id)
    // It moves on: something was handed in, looked over, or got further than before.
    if (name==='done' || name==='verify' || name==='progress' && w.progress!==before)
      this.db.prepare('DELETE FROM work_counts WHERE space_id=? AND work_id=?').run(space,w.work_id)
  }
  // The user said something there: whoever had been called often enough may be called again.
  heard(space) { this.db.prepare('DELETE FROM work_counts WHERE space_id=?').run(space) }
  // Count reservations before dispatch so a fork cannot spend the same last wake twice.
  targets(space,id,author,targets,notice=id) {
    const links=this.db.prepare('SELECT work_id FROM work_links WHERE space_id=? AND message_id=?').all(space,id)
    if (!links.length) return targets
    return targets.filter(member=>{
      for (const {work_id} of links) {
        const w=this.get(space,work_id)
        if (!w.sources.every(source=>source===id || this.l.canRead(space,member,source))) return false
        // Members going on among themselves about what was set aside. What the user says there still reaches whoever it names.
        if (author && this.held(w) && !this.db.prepare(`SELECT m.message_id,m.author_id FROM sources s JOIN messages m ON m.space_id=s.space_id AND m.message_id=s.source_id
            WHERE s.space_id=? AND s.message_id=?`).all(space,id).some(m=>byUser(this.l,m))) return false
        if (this.db.prepare('SELECT n FROM work_counts WHERE space_id=? AND work_id=? AND member=?')
          .get(space,work_id,member)?.n>=ROUNDS || this.db.prepare(`SELECT count(DISTINCT d.message_id) n FROM deliveries d
            JOIN messages m USING(space_id,message_id) JOIN work_links l USING(space_id,message_id)
            WHERE d.space_id=? AND l.work_id=? AND d.member_id=? AND d.wake IS NOT NULL AND m.rowid>(SELECT coalesce(max(rowid),0)
            FROM messages WHERE space_id=? AND author_id=? AND posted=1
              AND NOT EXISTS (SELECT 1 FROM scheduled_message_sources s WHERE s.message_id=messages.message_id AND s.written_by IS NOT NULL))`).get(space,work_id,member,space,operator).n>=LONGEST) {
          record(this.db,space,'teamwork.stopped',notice,{member_id:author,to:member})
          return false
        }
      }
      for (const {work_id} of links) this.db.prepare(`INSERT INTO work_counts VALUES(?,?,?,1)
        ON CONFLICT(space_id,work_id,member) DO UPDATE SET n=n+1`).run(space,work_id,member)
      return true
    })
  }
  // An ordinary conversation is never classified by keyword. A trusted request
  // or a member's explicit request for help can create an unowned item.
  request(turn,action) {
    if(this.stopped(turn.space_id,turn.member_id))return
    const id=action?.message_id??turn.message_id
    if (!validId(id) || !this.db.prepare(`SELECT 1 FROM deliveries WHERE space_id=? AND message_id=?
      AND attempt_id=? AND wake IS NOT NULL`).get(turn.space_id,id,turn.attempt_id)) return
    this.open(turn.space_id,id,action.part,action.title)
  }
  busy(w) {
    return this.db.prepare(`SELECT 1 FROM deliveries d LEFT JOIN native_turns t USING(attempt_id)
      WHERE d.space_id=? AND d.message_id IN (SELECT value FROM json_each(?)) AND d.wake IS NOT NULL
        AND (d.state='queued' OR t.state IN ('running','submitted','unknown_outcome'))`)
      .get(w.space_id,JSON.stringify(w.sources))
  }
  // Final delivery review is opt-in at delivery time. Opening an old database
  // must not wake members for every historical submission.
  producers(w) {
    const made=new Set([w.owner_id,...w.participants])
    if(w.plan) for(const step of this.projects.steps(w))
      for(const id of [step.owner_id,...step.participants]) made.add(id)
    return made
  }
  // Whoever had no part in it comes first. When everyone had one, such as a
  // plan with a step for each member, anyone but its owner, and the record says so.
  reviewers(w,tried=[]) {
    const made=this.producers(w)
    const able=this.candidates(w).filter(m=>m.member_id!==w.owner_id&&!tried.includes(m.member_id)&&
      m.quota_left_percent!==0&&['ready','loading','busy'].includes(m.state))
    const apart=able.filter(m=>!made.has(m.member_id))
    return apart.length?apart:able
  }
  clearReview(w) {
    const call=w.reviewTrack?.call
    if(call) this.db.prepare("UPDATE deliveries SET state='withdrawn',due_ms=NULL,batch=NULL WHERE space_id=? AND message_id=? AND state='queued'")
      .run(w.space_id,call)
    delete w.checking
    delete w.check_stuck
    delete w.check_error
    delete w.autoReview
    delete w.reviewTrack
  }
  askReview(w,who) {
    const track=w.reviewTrack
    track.tried.push(who)
    delete w.check_stuck
    w.checking={member_id:who,round:1+track.returns}
    track.call=this.notify(w,'project.check',who,this.l.dispatch.members(w.space_id).filter(m=>m.tier&&this.visible(w,m.member_id)).map(m=>m.member_id))
    this.save(w,'called',null)
  }
  advanceReview(w,held) {
    if(!w.autoReview||w.step||w.state!=='done'||!w.result_message_id||held==='busy'||held==='interrupted')return
    const track=w.reviewTrack
    if(!track||track.result!==w.result_message_id)return
    if(w.checking){
      if(held){
        // Withdraw only this queued check. An interrupted turn is handled by
        // the existing recovery path, never by replaying its delivery.
        this.db.prepare("UPDATE deliveries SET state='withdrawn',due_ms=NULL,batch=NULL WHERE space_id=? AND message_id=? AND state='queued'")
          .run(w.space_id,track.call)
      }
      // A turn ended silently or was withdrawn. Never accept that as a check.
      w.check_error??='missing'
      delete w.checking
      delete track.call
      this.save(w,'check_failed',null)
    }
    const free=this.reviewers(w,track.tried)
    const who=pickHelper(free)
    if(who)return this.askReview(w,who)
    if(free.length&&w.check_stuck){delete w.check_stuck;this.save(w,'again',null)}
    if(!free.length&&w.check_stuck!=='no_checker'){
      w.check_stuck='no_checker'
      this.save(w,'no_checker',null)
    }
  }
  declineReview(turn,w,reason) {
    const {space_id:space,attempt_id:id,member_id:actor}=turn
    record(this.db,space,'work.review_declined',id,{actor,reason,work_id:w?.work_id})
    // A local explanation is visible to the operator and reviewer. It does
    // not itself wake anyone, and cannot turn a rejection into a chat loop.
    const message=randomUUID()
    const reasons=this.l.language==='en'
      ? {multiple:'Send one work object per delivery.',expired:'The assignment or delivery has changed.',participant:'Only an independent reviewer can check this.',missing:'The assigned verification was missing.',incomplete:'Include every requirement.',invalid:'Give a valid status, specific checks, evidence and findings for each item.'}
      : {multiple:'每次只交一件，用单个 work 对象。',expired:'交付或核对安排已变。',participant:'须由未参与制作的人核对。',missing:'未收到指定事项的 verify 回执。',incomplete:'请逐条核对全部要求。',invalid:'逐项填写有效状态、具体检查、依据和发现。'}
    this.l.dispatch.say(space,message,(this.l.language==='en'?'Review not recorded. ':'核对未记上。')+reasons[reason],actor,turn.message_id)
    for(const who of [operator,actor])this.db.prepare('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space,message,who)
    if(!w||w.state!=='done'||!this.visible(w,actor))return
    w.check_error=reason
    if(w.checking?.member_id===actor&&w.reviewTrack){
      const track=w.reviewTrack
      delete w.checking
      delete track.call
      // One correction per checker, then ask another without spending a rework round.
      if(track.tried.filter(m=>m===actor).length===1&&this.reviewers(w).some(m=>m.member_id===actor))
        return this.askReview(w,actor)
    }
    this.save(w,'check_failed',actor,id)
  }
  candidates(w) {
    // One the user lets in room by room is spoken to by name, never picked.
    return this.l.dispatch.members(w.space_id).filter(m=>m.tier && !this.l.places?.limited(m.member_id) && !m.quota_guard?.stopped && this.visible(w,m.member_id))
      .map(m=>({...m,quota_left_percent:this.l.team.left(m.platform)}))
  }
  attention(at=Date.now()) {
    const items=[]
    for (const {space_id:space} of this.db.prepare("SELECT space_id FROM spaces").all()) {
      if (!this.l.allowed(space,operator) || this.l.space(space).state==='archived') continue
      const last=this.db.prepare('SELECT message_id,created_at FROM messages WHERE space_id=? AND posted=1 ORDER BY rowid DESC LIMIT 1').get(space)
      const all=this.l.dispatch.members(space)
      if (last && all.length && this.l.canRead(space,operator,last.message_id) &&
        !all.some(m=>['ready','busy','loading','paused'].includes(m.state)&&this.l.team.left(m.platform)!==0) &&
        !this.db.prepare('SELECT 1 FROM deliveries WHERE space_id=? AND message_id=? AND attempt_id IS NOT NULL').get(space,last.message_id)) {
        items.push({...last,item_id:'offline-'+last.message_id,kind:'problem',space_id:space,
          reason:all.some(m=>this.l.team.left(m.platform)===0)?'quota_exhausted':'no_live_member'})
      }
      for (const w of this.rows(space)) {
        if (!this.visible(w,operator) || closed(w) || w.state==='done'&&!w.stuck&&!w.check_stuck || this.held(w)) continue
        // A question asked along with it is already there and can be answered there.
        const asks=(w.step||w.plan)&&w.state==='waiting'&&!this.live(w).length&&!w.sources.some(id=>this.l.questions.of(space,id)?.state==='open')
        const reason=w.takeover?'work_stalled':w.check_stuck?this.live(w).length?null:'check_stuck':w.stuck?['interrupted','unsure'].includes(w.stuck)&&this.projects.broken(w)?null:'project_stuck':asks?'project_waiting':w.state==='planned'?null:!w.owner_id && at-Date.parse(w.created_at)>=minutes?'work_unclaimed':null
        if (reason) items.push({item_id:w.work_id,kind:'problem',space_id:space,member_id:w.owner_id,
          reason,message_id:w.message_id,created_at:w.created_at,...(reason==='project_waiting'?{title:this.called(w),next:w.next??null,generation:w.generation,message_id:w.sources.at(-1)??w.message_id,created_at:w.updated_at}:{}),...(reason==='project_stuck'?{title:this.called(w),stuck:w.stuck}:{}),...(reason==='check_stuck'?{title:this.called(w),stuck:w.check_stuck,message_id:w.result_message_id??w.message_id,created_at:w.updated_at}:{})})
      }
    }
    return items
  }
  // A silent group may have missed a request. Ask exactly one person
  // whether action is needed. Do not assume that silence accepts a task.
  silent(turn) {
    const space=turn.space_id
    if (this.l.space(space).state!=='active') return
    for (const id of JSON.parse(turn.inputs)) {
      const row=this.db.prepare(`SELECT count(*) n,sum(t.state='legitimate_silence') silent
        FROM deliveries d JOIN messages m USING(space_id,message_id)
        LEFT JOIN native_turns t ON d.attempt_id=t.attempt_id
        WHERE d.space_id=? AND d.message_id=? AND d.wake IS NOT NULL
        AND m.posted=1 AND m.mentions='[]' AND m.author_id=?
        AND NOT EXISTS (SELECT 1 FROM scheduled_message_sources s WHERE s.message_id=m.message_id AND s.written_by IS NOT NULL)`).get(space,id,operator)
      if (row.n>1 && row.silent===row.n &&
          !this.db.prepare('SELECT 1 FROM work_items WHERE space_id=? AND message_id=?').get(space,id)) {
        this.open(space,id,1,'work.confirm_needed')
      }
    }
  }
  /** Pivoom's own words to one member about a matter, inside the caller's change. */
  notify(w,body,who,readers) {
    const space=w.space_id,id=randomUUID()
    this.link(w,id)
    this.l.dispatch.say(space,id,body,who,w.message_id)
    for (const source of w.sources) this.db.prepare('INSERT INTO sources VALUES(?,?,?)').run(space,id,source)
    for (const actor of [operator,...readers]) this.db.prepare('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space,id,actor)
    w.sources.push(id)
    this.l.dispatch.route(space,id,[who],[who],body==='project.check'||body==='project.go_on')
    return id
  }
  // A nudge is a new, attributed system message, never a replay of the user's request.
  tick(at=Date.now()) {
    const changed=new Set()
    const arranged=this.l.arranger?.advance(true)
    if (this.projects.advance(at,true)||arranged) this.l.dispatch.schedule()
    for (const row of this.db.prepare(`SELECT doc FROM work_items WHERE json_extract(doc,'$.state') IN ('working','open')
      AND coalesce(json_extract(doc,'$.nudged'),0)=0 AND json_extract(doc,'$.step') IS NULL AND json_extract(doc,'$.plan') IS NULL`).all()) {
      const w=decode(row),space=w.space_id
      if (!this.visible(w,operator) || this.l.space(space).state!=='active' || this.busy(w) || this.held(w)) continue
      const members=this.candidates(w)
      const owner=members.find(m=>m.member_id===w.owner_id)
      if(w.owner_id && this.l.dispatch.get(space,w.owner_id)?.running)continue
      if (w.owner_id && owner && (owner.state==='busy'||owner.state==='paused'||owner.state==='loading')) continue
      const takeover=w.owner_id && (!owner||owner.state==='unavailable'||owner.quota_left_percent===0)
      if (w.owner_id && !takeover && at-Date.parse(w.updated_at)<minutes) continue
      const pick=pickHelper(w.owner_id && !takeover?[owner]:members)
      const target=members.find(m=>m.member_id===pick)
      if (!target) continue
      atomic(this.db,()=>{
        const id=randomUUID(),who=target.member_id
        w.nudged=true
        w.takeover=!!takeover
        this.link(w,id)
        const [allowed]=this.targets(space,id,null,[who],w.message_id)
        if (!allowed) {
          this.db.prepare('DELETE FROM work_links WHERE space_id=? AND message_id=?').run(space,id)
          this.save(w,'limited',null)
          return
        }
        this.l.dispatch.say(space,id,takeover?'work.takeover':w.owner_id?'work.update':'work.unclaimed',who,w.message_id)
        for (const source of w.sources) this.db.prepare('INSERT INTO sources VALUES(?,?,?)').run(space,id,source)
        for (const actor of [operator,...members.map(m=>m.member_id)]) {
          this.db.prepare('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space,id,actor)
        }
        w.sources.push(id)
        this.save(w,'nudged',null)
        this.l.dispatch.route(space,id,[who],[who])
        this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(space)
        changed.add(space)
      })
    }
    for (const space of changed) this.l.dispatch.changed(this.l.space(space),'native')
    if (changed.size) this.l.dispatch.schedule()
  }
  control(msg) {
    return atomic(this.db,()=>{
      const w=this.get(msg.space_id,msg.work_id)
      // A step that passed can still be asked for more while the whole is under way.
      const under=w?.step&&w.state==='verified'&&msg.action==='add_item'&&this.get(w.space_id,w.step.project_id)
      if (!this.visible(w,operator)||w.generation!==msg.generation || closed(w)&&(!under||closed(under))) throw conflict()
      if(msg.action==='check'){
        if(w.step||w.state!=='done'||w.checking||w.plan?.state==='paused'||this.l.space(w.space_id).state!=='active'||
           !w.result_message_id||msg.result_message_id!==w.result_message_id||w.delivery?.message_id!==w.result_message_id||
           w.delivery.missing.length||!this.reviewers(w).some(m=>m.member_id===msg.member_id))throw conflict()
        w.autoReview=true
        w.reviewTrack={result:w.result_message_id,returns:w.reviewTrack?.returns??0,tried:[]}
        this.askReview(w,msg.member_id)
        this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(w.space_id)
        this.l.dispatch.schedule()
        return this.view(w,true)
      }
      const owner=msg.owner_id
      // Holding a plan changes nothing about who is at what: what is under way ends its turn.
      if(['pause','resume'].includes(msg.action)){
        // One step alone: what may have gone out already is let go on only here, where the user has looked at that step.
        if(w.step && msg.action==='resume' && (w.stuck||w.state==='waiting')){
          this.projects.again(this.get(w.space_id,w.step.project_id),false,w)
          this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(w.space_id)
          return this.view(this.get(w.space_id,w.work_id),true)
        }
        if(!w.plan) throw conflict()
        const paused=w.plan.state==='paused'
        w.plan.state=msg.action==='pause'?'paused':'active'
        if(msg.action==='resume')this.projects.again(w,paused)
        this.save(w,msg.action,operator)
        this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(w.space_id)
        return this.view(w,true)
      }
      this.clearReview(w)
      if(msg.action==='add_item'){
        if(!append(this.ensureList(w),msg.text,'user')) throw new CoreError('invalid_input',400)
        if(w.step)this.projects.changed(w)
        else {
          if(w.state==='done'||w.state==='partial'||w.plan&&w.state==='waiting')w.state='working'
          w.result_message_id=null
          delete w.delivery
          if(w.plan)this.projects.replan(w)
        }
      } else if (msg.action==='assign' && validId(owner) && !this.stopped(w.space_id,owner) && this.l.dispatch.get(w.space_id,owner) && this.visible(w,owner)) {
        w.owner_id=owner
        w.result_message_id=null
        w.participants=[...new Set([...w.participants,owner])]
        if(w.state!=='planned')w.state='working'
        this.projects.handOver(w)
      } else if (msg.action==='close') {
        w.state='closed'
        if(w.step||w.plan)this.projects.drop(w)
        if(w.plan)for(const step of this.projects.steps(w))if(!closed(step)){this.projects.drop(step);step.state='closed';step.generation++;this.save(step,'close',operator)}
      }
      else throw conflict()
      w.generation++
      w.takeover=false
      delete w.stuck
      w.offered_to=null
      w.nudged=false
      this.save(w,msg.action,operator)
      this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(w.space_id)
      return this.view(w,true)
    })
  }
}
