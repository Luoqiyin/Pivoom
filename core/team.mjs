import { operator } from '../group/state.mjs'
import { line } from './questions.mjs'
import { now, record } from './storage.mjs'

// How often one member is woken again over one matter, counted from the user's message that began it. A guess that
// holds a runaway exchange; to be set by what real members need.
export const ROUNDS = 6
const PLATFORM = { codex:'Codex', agy:'Antigravity' }
const MAY = { observe:'只能读取和搜索', limited:'改文件和联网要先问用户', trusted:'工作文件夹里可以直接改，其余要先问用户', full:'不用先问用户' }

// What members need to know of each other to work together, and how far they may go before the user is told.
// Who does what is theirs to settle: nothing here picks a member or starts work.
export class Team {
  constructor(ledger) {
    this.ledger=ledger
    this.db=ledger.db
    this.db.exec(`CREATE TABLE IF NOT EXISTS team_profiles(
      member_id TEXT PRIMARY KEY REFERENCES members,about TEXT NOT NULL,updated_at TEXT NOT NULL) STRICT`)
    ledger.team=this
  }

  about(member) { return this.db.prepare('SELECT about FROM team_profiles WHERE member_id=?').get(member)?.about ?? null }

  // A member's own words about itself, seen by everyone. Never a permission or a proof of ability.
  note(member,text) {
    const about=line(text,80)
    if (about) this.db.prepare(`INSERT INTO team_profiles VALUES(?,?,?) ON CONFLICT(member_id)
      DO UPDATE SET about=excluded.about,updated_at=excluded.updated_at`).run(member,about,now())
  }

  // The tightest window counts: a week in hand is no use once the five hours are gone. Unknown stays out.
  left(platform) {
    const at=Date.now()
    const used=(this.ledger.preferences?.quotas.get(platform)?.rows??[])
      .filter(r=>Number.isFinite(r.used_percent) && !(r.resets_at && Date.parse(r.resets_at)<=at)).map(r=>r.used_percent)
    return used.length ? Math.max(0,Math.round(100-Math.max(...used))) : null
  }

  roster(space,self) {
    const sessions=[...this.ledger.dispatch.sessions.values()]
    return this.ledger.dispatch.members(space).filter(m=>m.tier).map(m=>{
      const card={member_id:m.member_id,display_name:m.display_name}
      if (m.member_id===self) return card
      // Busy only where the reader may look: being at work in a private chat is not for others to know.
      const own=sessions.filter(s=>s.binding.member_id===m.member_id && this.ledger.allowed(s.binding.space_id,self))
      const sight=this.ledger.dispatch.get(space,m.member_id)?.imageSupport
      const left=this.left(m.platform)
      const about=this.about(m.member_id)
      return {...card,platform:PLATFORM[m.platform]??m.platform,
        state:m.state==='unavailable'?'unavailable':own.some(s=>s.status==='busy')?'busy':m.state==='paused'?'paused':'free',
        may:MAY[m.tier],...(typeof sight==='boolean'?{sees_images:sight}:{}),
        ...(left===null?{}:{quota_left_percent:left}),...(about?{says_of_itself:about}:{})}
    })
  }

  // Which of those named in a member's reply are woken. Someone new always is. Someone already at work on this matter
  // is too, so that what was asked for comes back, but not for the same words again and not without end. A name in the
  // prose (named is false) may be no more than talk about someone: it only carries a first answer to whoever asked.
  targets(space,author,attempt,message,body,mentions,named) {
    const chain=this.db.prepare(`WITH RECURSIVE chain(id) AS (
        SELECT message_id FROM deliveries WHERE attempt_id=? AND wake IS NOT NULL UNION
        SELECT s.source_id FROM sources s JOIN chain c ON s.message_id=c.id
          JOIN native_turns t ON t.reply_message_id=s.message_id
          JOIN deliveries d ON d.attempt_id=t.attempt_id AND d.message_id=s.source_id
          WHERE s.space_id=? AND d.wake IS NOT NULL) SELECT id FROM chain`).all(attempt,space).map(r=>r.id)
    const tracked=this.db.prepare('SELECT 1 FROM work_links WHERE space_id=? AND message_id=?').get(space,message)
    const list=JSON.stringify(chain)
    const turns=new Map(this.db.prepare(`SELECT member_id,count(DISTINCT coalesce(attempt_id,message_id)) n FROM deliveries
      WHERE space_id=? AND wake IS NOT NULL AND message_id IN (SELECT value FROM json_each(?)) GROUP BY member_id`)
      .all(space,list).map(r=>[r.member_id,r.n]))
    const own=this.db.prepare(`SELECT body FROM messages WHERE space_id=? AND author_id=?
      AND message_id IN (SELECT value FROM json_each(?))`).all(space,author,list).map(r=>r.body)
    const asked=new Set(this.db.prepare(`SELECT m.author_id FROM deliveries d JOIN messages m USING(space_id,message_id)
      WHERE d.attempt_id=? AND d.wake='mention'`).all(attempt).map(r=>r.author_id))
    return mentions.filter(member=>{
      const n=turns.get(member)??0
      if (!n) return true
      if (own.includes(body) || !named && (own.length || !asked.has(member))) return false
      if (tracked || n<ROUNDS) return true
      record(this.db,space,'teamwork.stopped',message,{member_id:author,to:member})
      return false
    })
  }

  // Stands until the user says something there again.
  attention() {
    return this.db.prepare(`SELECT r.space_id,r.subject_id message_id,r.detail,r.created_at FROM receipts r
      JOIN messages m ON m.space_id=r.space_id AND m.message_id=r.subject_id
      WHERE r.kind='teamwork.stopped' AND NOT EXISTS(SELECT 1 FROM messages u WHERE u.space_id=r.space_id
        AND u.author_id=? AND u.posted=1 AND u.rowid>m.rowid) GROUP BY r.space_id HAVING max(r.rowid)`).all(operator)
      .filter(r=>this.ledger.canRead(r.space_id,operator,r.message_id))
      .map(({detail,...r})=>({...r,item_id:'team-'+r.message_id,kind:'problem',reason:'teamwork_limit',
        member_id:JSON.parse(detail).member_id,attempt_id:null}))
  }
}
