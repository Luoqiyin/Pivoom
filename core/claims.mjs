import {randomUUID} from 'node:crypto'
import {operator} from '../group/state.mjs'
import {atomic,CoreError,now,record,validId} from './storage.mjs'
import {line} from './questions.mjs'
import {pickHelper,reviewReceipt} from './work-policy.mjs'
import {ROUNDS} from './team.mjs'

const closed=w=>['verified','closed'].includes(w.state)
const minutes=10*60_000
const decode=row=>row && JSON.parse(row.doc)
const conflict=()=>new CoreError('work_conflict',409)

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
  view(w) {
    const {sources,nudged,...item}=w
    return item
  }
  save(w,action,actor,attempt) {
    w.updated_at=now()
    this.db.prepare(`INSERT INTO work_items VALUES(?,?,?,?,?)
      ON CONFLICT(work_id) DO UPDATE SET doc=excluded.doc`).run(w.space_id,w.message_id,w.part,w.work_id,JSON.stringify(w))
    record(this.db,w.space_id,'work.'+action,w.work_id,{actor,attempt,generation:w.generation})
  }
  link(w,message) {
    this.db.prepare('INSERT OR IGNORE INTO work_links VALUES(?,?,?)').run(w.space_id,message,w.work_id)
  }
  open(space,message,part=1,title) {
    if (!Number.isSafeInteger(part)||part<1||part>32||!validId(message)) return
    const root=this.db.prepare('SELECT * FROM messages WHERE space_id=? AND message_id=? AND author_id=? AND posted=1')
      .get(space,message,operator)
    if (!root) return
    const text=root.body.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)[part-1]
    if (!text && (part>1 || root.body.trim())) return
    const existing=decode(this.db.prepare('SELECT doc FROM work_items WHERE space_id=? AND message_id=? AND part=?').get(space,message,part))
    if (existing) return existing
    const w={space_id:space,message_id:message,part,work_id:randomUUID(),title:line(title,100)??'待办事项',
      owner_id:null,generation:0,state:'open',participants:[],sources:[message],created_at:now()}
    this.save(w,'opened',null)
    this.link(w,message)
    this.db.prepare(`INSERT INTO work_counts SELECT space_id,?,member_id,1 FROM deliveries
      WHERE space_id=? AND message_id=? AND wake IS NOT NULL`).run(w.work_id,space,message)
    return w
  }
  list(space) {
    this.l.space(space)
    return {items:this.rows(space).filter(w=>this.visible(w,operator)).map(w=>this.view(w))}
  }
  workbench() {
    const works=[]
    for (const {space_id} of this.db.prepare('SELECT DISTINCT space_id FROM work_items').all()) {
      if (!this.l.allowed(space_id,operator)) continue
      for (const w of this.list(space_id).items) {
        if (w.state==='closed') continue
        const state=w.state==='verified'?'verified':w.state==='done'?'claimed':
          w.state==='waiting'||w.takeover?'blocked':'active'
        const origin={space_id,message_id:w.message_id}
        const participants=w.participants.filter(id=>id!==w.owner_id).map(member_id=>({member_id,role:'assist'}))
        if (w.review) participants.push({member_id:w.review.reviewer,role:'reviewer',note:w.review.findings})
        works.push({...w,origin,source:{space_id,message_id:w.result_message_id??w.message_id},
          state,participants,version:'v'+w.generation,next_step:w.next??null,
          blocker:state==='blocked'?{reason:w.takeover?'负责人暂不可用':w.next}:null,
          verification:{state:w.review?'verified':w.state==='done'?'claimed':'pending',
            by_member_id:w.review?.reviewer??null,summary:w.review?.findings??null}})
      }
    }
    return {works:works.sort((a,b)=>b.updated_at.localeCompare(a.updated_at))}
  }
  remember(w,attempt) {
    this.db.prepare('INSERT OR REPLACE INTO work_seen VALUES(?,?,?,?,?,?)').run(w.space_id,attempt,w.work_id,w.generation,w.result_message_id??null,w.offered_to??null)
  }
  project(b,attempt,rows) {
    const active=new Set(rows.filter(r=>r.wake).map(r=>r.message_id))
    const relevant=w=>w.sources.some(id=>active.has(id))
    const work=this.rows(b.space_id).filter(w=>!closed(w) && this.visible(w,b.member_id))
      .sort((a,b)=>Number(relevant(b))-Number(relevant(a))||b.updated_at.localeCompare(a.updated_at)).slice(0,6)
    for (const w of work) this.remember(w,attempt)
    return work.length?{work:work.map(w=>this.view(w))}:{}
  }
  // Use the version actually projected to this attempt. An agent cannot
  // acquire a newer lease by echoing a newer number in its final message.
  observed(turn,id) {
    const w=this.get(turn.space_id,id)
    const seen=w && this.db.prepare('SELECT generation FROM work_seen WHERE attempt_id=? AND work_id=?').get(turn.attempt_id,id)
    return seen?.generation===w?.generation && this.visible(w,turn.member_id) && !closed(w) ? w : null
  }
  take(turn,a,solo=false) {
    if (!a || typeof a!=='object') return
    const {space_id:space,member_id:actor,attempt_id:id}=turn
    let w
    if (a.work_id) w=this.observed(turn,a.work_id)
    else {
      const message=a.message_id??turn.message_id
      if (!validId(message)) return
      const root=this.db.prepare(`SELECT m.mentions FROM deliveries d JOIN messages m USING(space_id,message_id)
        WHERE d.space_id=? AND d.message_id=? AND d.attempt_id=? AND d.member_id=? AND d.wake IS NOT NULL
          AND m.posted=1 AND m.author_id=?`).get(space,message,id,actor,operator)
      if (!root || (solo && JSON.stringify([actor])!==root.mentions && this.l.space(space).kind!=='direct')) return
      w=this.open(space,message,a.part,a.title)
    }
    if (!w || (w.owner_id && !w.takeover) || closed(w) || !this.visible(w,actor)) return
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
  finish(turn,answer,reply) {
    const a=answer.work
    const related=this.db.prepare(`SELECT DISTINCT l.work_id FROM deliveries d JOIN work_links l USING(space_id,message_id)
      WHERE d.attempt_id=? AND d.wake IS NOT NULL`).all(turn.attempt_id)
    for (const {work_id} of related) {
      const item=this.observed(turn,work_id)
      if (item && (!a?.work_id || a.work_id===work_id)) this.link(item,reply)
    }
    const {space_id:space,member_id:actor,attempt_id:id}=turn
    if (this.l.space(space).state!=='active') return
    // A reply to a request for help before delivery is participation even
    // if the helper omitted the optional work field.
    if (!a || typeof a!=='object') {
      for (const {work_id} of related) {
        const w=this.observed(turn,work_id)
        if (!w || w.state==='done' || w.participants.includes(actor)) continue
        w.participants.push(actor)
        w.sources.push(reply)
        this.save(w,'help',actor,id)
      }
      return
    }
    let w=a.work_id?this.observed(turn,a.work_id):null
    if (!w && !a.work_id && ['progress','done','transfer','wait'].includes(a.action)) w=this.take(turn,a,true)
    if (!w) {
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
      w.owner_id=actor
      w.generation++
      w.offered_to=null
      w.takeover=false
      w.state='working'
      w.nudged=false
    } else if (name==='verify') {
      if (!w.result_message_id || this.db.prepare('SELECT result_id FROM work_seen WHERE attempt_id=? AND work_id=?')
        .get(id,w.work_id)?.result_id!==w.result_message_id) return
      if (w.state!=='done') return
      const review=reviewReceipt({reviewer:actor,owner:w.owner_id,participants:w.participants,
        checks:line(a.checks,240),evidence:line(a.evidence,240),findings:line(a.findings,240)})
      if (!review) return
      w.review={...review,reviewer:actor}
      w.state='verified'
    } else if (name==='help' && w.state!=='done') {
      w.participants=[...new Set([...w.participants,actor])]
    } else if (w.owner_id===actor && w.state!=='done') {
      if (name==='transfer') {
        if (!validId(a.to)||a.to===actor||!this.visible(w,a.to)||!this.l.dispatch.get(space,a.to)||
          !JSON.parse(turn.inputs).every(input=>this.l.canRead(space,a.to,input))) return
        w.offered_to=a.to
        answer.mentions=[a.to]
      } else if (name==='wait' && line(a.next,240)) w.state='waiting'
      else if (name==='done') {
        w.state='done'
        w.result_message_id=reply
        w.offered_to=null
      } else if (name==='progress') w.state='working'
      else return
    } else return
    if (w.owner_id===actor) {
      w.participants=[...new Set([...w.participants,actor])]
      w.progress=line(a.progress??answer.checkpoint?.progress,240)??w.progress
      w.next=line(a.next??answer.checkpoint?.next,240)
    }
    w.sources=[...new Set([...w.sources,reply])]
    this.link(w,reply)
    this.save(w,name,actor,id)
  }
  // Count reservations before dispatch so a fork cannot spend the same last wake twice.
  targets(space,id,author,targets,notice=id) {
    const links=this.db.prepare('SELECT work_id FROM work_links WHERE space_id=? AND message_id=?').all(space,id)
    if (!links.length) return targets
    return targets.filter(member=>{
      for (const {work_id} of links) {
        const w=this.get(space,work_id)
        if (!w.sources.every(source=>source===id || this.l.canRead(space,member,source))) return false
        if (this.db.prepare('SELECT n FROM work_counts WHERE space_id=? AND work_id=? AND member=?')
          .get(space,work_id,member)?.n>=ROUNDS) {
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
  candidates(w) {
    return this.l.dispatch.members(w.space_id).filter(m=>m.tier && this.visible(w,m.member_id))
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
        if (!this.visible(w,operator) || closed(w) || w.state==='done') continue
        const reason=w.takeover?'work_stalled':!w.owner_id && at-Date.parse(w.created_at)>=minutes?'work_unclaimed':null
        if (reason) items.push({item_id:w.work_id,kind:'problem',space_id:space,member_id:w.owner_id,
          reason,message_id:w.message_id,created_at:w.created_at})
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
        AND m.posted=1 AND m.mentions='[]' AND m.author_id=?`).get(space,id,operator)
      if (row.n>1 && row.silent===row.n &&
          !this.db.prepare('SELECT 1 FROM work_items WHERE space_id=? AND message_id=?').get(space,id)) {
        this.open(space,id,1,'待确认是否需要办理')
      }
    }
  }
  // A nudge is a new, attributed system message, never a replay of the user's request.
  tick(at=Date.now()) {
    const changed=new Set()
    for (const row of this.db.prepare(`SELECT doc FROM work_items WHERE json_extract(doc,'$.state') IN ('working','open')
      AND coalesce(json_extract(doc,'$.nudged'),0)=0`).all()) {
      const w=decode(row),space=w.space_id
      if (!this.visible(w,operator) || this.l.space(space).state!=='active' || this.busy(w)) continue
      const members=this.candidates(w)
      const owner=members.find(m=>m.member_id===w.owner_id)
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
        const bot=this.db.prepare("SELECT subject_id FROM receipts WHERE kind='work.system' LIMIT 1").get()?.subject_id??randomUUID()
        if (!this.db.prepare('SELECT 1 FROM members WHERE member_id=?').get(bot)) {
          this.db.prepare('INSERT INTO members VALUES(?,?)').run(bot,'枢间')
          record(this.db,space,'work.system',bot)
        }
        const body=takeover?'负责人暂不可用，可确认后接手。':w.owner_id?'请更新进度，说明是否需要帮助。':'这件事还无人认领，你能接吗？'
        this.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,
          reply_to_message_id,mentions,status) VALUES(?,?,?,'枢间',?,?,?,?, 'local_only')`)
          .run(space,id,bot,body,now(),w.message_id,JSON.stringify([who]))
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
      if (!this.visible(w,operator)||w.generation!==msg.generation || closed(w)) throw conflict()
      const owner=msg.owner_id
      if (msg.action==='assign' && validId(owner) && this.l.dispatch.get(w.space_id,owner) && this.visible(w,owner)) {
        w.owner_id=owner
        w.result_message_id=null
        w.participants=[...new Set([...w.participants,owner])]
        w.state='working'
      } else if (msg.action==='close') w.state='closed'
      else throw conflict()
      w.generation++
      w.takeover=false
      w.offered_to=null
      w.nudged=false
      this.save(w,msg.action,operator)
      this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(w.space_id)
      return this.view(w)
    })
  }
}
