import { instructions } from './member-instructions.mts'
import { randomUUID } from 'node:crypto'
import { operator } from '../group/state.mjs'
import { atomic, digest, record } from './storage.mts'

// A look is an ordering constraint, never a work assignment. Keep the
// original delivery and its binding/policy fence even across restarts.
export class FirstLook {
  constructor(ledger, timeout) {
    this.l=ledger
    this.timeout=timeout
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS first_looks(
      space_id TEXT NOT NULL, message_id TEXT NOT NULL, leader TEXT NOT NULL,
      followers TEXT NOT NULL, deadline INTEGER NOT NULL, attempt TEXT, outcome TEXT,
      PRIMARY KEY(space_id,message_id), FOREIGN KEY(space_id,message_id) REFERENCES messages
    ) STRICT;
    CREATE INDEX IF NOT EXISTS receipt_subject_kind ON receipts(subject_id,kind);
    CREATE INDEX IF NOT EXISTS pending_looks ON first_looks(deadline) WHERE outcome IS NULL;`)
  }

  plan(space,id,online,now) {
    const l=this.l
    const pool=online.filter(m=>!m.quota_guard?.stopped && m.state!=='paused' && l.team.left(m.platform)!==0 &&
      l.dispatch.get(space,m.member_id).binding.follow!==false)
    if (pool.length<2) return
    const free=pool.filter(m=>m.state!=='busy')
    if (!free.length) return
    // Prefer the least recently chosen. Break ties by usable quota, then
    // roster order. A lower balance must not starve a third member.
    const last=new Map(l.query(`SELECT leader,max(rowid) previous FROM first_looks
      WHERE space_id=? AND outcome IS NOT 'withdrawn' GROUP BY leader`).all(space).map(r=>[r.leader,r.previous]))
    const leader=free.sort((a,b)=>(last.get(a.member_id)??0)-(last.get(b.member_id)??0) ||
      (l.team.left(b.platform)??0)-(l.team.left(a.platform)??0))[0].member_id
    const followers=pool.map(m=>m.member_id).filter(id=>id!==leader)
    l.query('INSERT INTO first_looks(space_id,message_id,leader,followers,deadline) VALUES(?,?,?,?,?)')
      .run(space,id,leader,JSON.stringify(followers),now+this.timeout)
    record(l.db,space,'first-look.selected',id,{leader,deadline_ms:now+this.timeout})
    return leader
  }

  // Called inside the publication transaction. After timeout the first
  // published answer may come from a follower, even before the leader starts.
  answered(turn,reply) {
    const {space_id:space,message_id:id,member_id:author,attempt_id:attempt}=turn
    const look=this.l.query('SELECT leader FROM first_looks WHERE space_id=? AND message_id=?').get(space,id)
    if (!look || this.l.query(`SELECT 1 FROM receipts WHERE space_id=? AND subject_id=?
      AND kind='first-look.first-reply'`).get(space,id)) return
    record(this.l.db,space,'first-look.first-reply',id,{
      leader:look.leader,member_id:author,attempt_id:attempt,reply_message_id:reply,
    })
  }

  pending() {
    return this.l.query(`SELECT f.*,d.state delivery,t.state,
      EXISTS(SELECT 1 FROM receipts WHERE subject_id=f.attempt AND kind='work.start') claimed
      FROM first_looks f JOIN deliveries d USING(space_id,message_id)
      LEFT JOIN native_turns t ON t.attempt_id=f.attempt
      WHERE f.outcome IS NULL AND d.member_id=f.leader`).all()
  }

  outcome(row) {
    if (row.claimed) return 'claimed'
    if (row.state && !['submitted','running'].includes(row.state)) return row.state
    if (['withdrawn','blocked'].includes(row.delivery)) return row.delivery
    const session=this.l.dispatch.get(row.space_id,row.leader)
    if (!session || ['unavailable','unknown'].includes(session.status)) return 'unavailable'
    if(!row.attempt && this.l.preferences?.guard(session.binding.platform)?.stopped)return 'quota_limit'
    if (Date.now()>=row.deadline) return 'timeout'
  }

  next() {
    let next=Infinity
    for (const row of this.pending()) next=Math.min(next,this.outcome(row)?0:row.deadline)
    return next
  }

  release() {
    const l=this.l
    for (const row of this.pending()) {
      const outcome=this.outcome(row)
      if (!outcome) continue
      const {space_id:space,message_id:id}=row
      atomic(l.db,()=>{
        l.query('UPDATE first_looks SET outcome=? WHERE space_id=? AND message_id=?').run(outcome,space,id)
        if (outcome==='withdrawn') return
        if (outcome==='timeout') record(l.db,space,'first-look.timeout',id,{
          leader:row.leader,deadline_ms:row.deadline,attempt_id:row.attempt,
        })
        let released=0
        for (const member of JSON.parse(row.followers)) {
          released+=l.query(`UPDATE deliveries SET batch=?,due_ms=?,wake='conversation',mode='full'
            WHERE space_id=? AND message_id=? AND member_id=? AND state='queued' AND batch IS NULL`)
            .run('look-'+randomUUID(),Date.now(),space,id,member).changes
        }
        record(l.db,space,'first-look.released',id,{leader:row.leader,attempt_id:row.attempt,outcome,released})
        l.query('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(space)
        record(l.db,space,'conversation.released',id,{outcome})
      })
      l.dispatch.changed(l.space(space),'native')
    }
  }

  // Reserve the first reply for its original question. An intervening @
  // must neither consume the waiting question nor collect its answer early.
  queue(b,rows,waiting) {
    const pending=this.l.query(`SELECT f.message_id,f.leader,f.outcome,d.batch FROM first_looks f
      JOIN deliveries d USING(space_id,message_id) WHERE d.space_id=? AND d.member_id=? AND d.state='queued'
      AND d.member_id IN (SELECT value FROM json_each(f.followers))`).all(b.space_id,b.member_id)
    if (!pending.length) return rows.filter(r=>!waiting.has(r.message_id))
    const roots=new Map(pending.map(r=>[r.message_id,r]))
    for (const r of pending) if (!r.outcome) waiting.add(r.message_id)
    return rows.filter(r=>{
      if (waiting.has(r.message_id)) return false
      const root=roots.get(r.reply_to_message_id)
      if (!root || root.leader!==r.author_id) return true
      if (!root.batch || waiting.has(root.message_id)) return !!r.wake
      r.mode='full'
      r.batch=root.batch
      return true
    })
  }

  project(b,key,focus) {
    if (focus.wake!=='conversation') return
    const l=this.l,space=b.space_id,id=focus.message_id
    const look=l.query('SELECT * FROM first_looks WHERE space_id=? AND message_id=?').get(space,id)
    if (!look) return
    const first=look.leader===b.member_id
    if (first) l.query('UPDATE first_looks SET attempt=? WHERE space_id=? AND message_id=? AND attempt IS NULL')
      .run(key,space,id)
    const {since}=l.query('SELECT coalesce(max(rowid),0) since FROM messages WHERE space_id=?').get(space)
    record(l.db,space,'conversation.started',key,{since})
    return {first_look:{message_id:id,leader:look.leader,role:first?'first':'follow',outcome:look.outcome}}
  }

  review(turns,turn,answer) {
    const l=this.l,b=turns.binding,id=turn.attempt_id,space=b.space_id
    if (answer.kind!=='reply' || turn.control || turn.amendment_state || turn.mixed) return
    const start=l.query(`SELECT json_extract(detail,'$.since') since FROM receipts
      WHERE subject_id=? AND kind='conversation.started'`).get(id)
    if (!start || turns.check().paused_by || l.space(space).state==='archived' ||
        l.preferences?.guard(b.platform)?.stopped || l.team.left(b.platform)===0 || (b.user_session && l.book.current(b)?.access!=='granted') ||
        l.query("SELECT 1 FROM receipts WHERE subject_id=? AND kind='conversation.review'").get(id)) return
    const readable=mid=>[operator,b.member_id].every(a=>l.canRead(space,a,mid))
    const inputs=JSON.parse(turn.inputs)
    if (!inputs.every(readable)) return
    const messages=l.query(`SELECT m.message_id,m.author_name author,m.body text FROM messages m
      JOIN native_turns t ON t.space_id=m.space_id AND t.reply_message_id=m.message_id
      WHERE m.space_id=? AND m.reply_to_message_id=? AND m.author_id<>? AND m.rowid>?
      ORDER BY m.rowid`).all(space,turn.message_id,b.member_id,start.since)
      .filter(m=>readable(m.message_id))
    if (!messages.length) return
    const wire=randomUUID()
    const p=instructions(l.language)
    const prompt=[p.review,
      p.draft,
      p.replyLanguage, JSON.stringify({attempt:id,kind:'reply',reply:''}),
      p.body+JSON.stringify({review:{message_id:turn.message_id,draft:answer.reply},messages})].join('\n')
    const hash=digest(prompt)
    atomic(l.db,()=>{
      const sources=[...inputs,...messages.map(m=>m.message_id)]
      l.query('UPDATE native_turns SET prompt_hash=?,inputs=? WHERE attempt_id=?').run(hash,JSON.stringify(sources),id)
      record(l.db,space,'conversation.review',id,{wire,projection_hash:hash})
    })
    return {prompt,hash,wire}
  }
}
