import { words } from './language.mts'
import { randomUUID } from 'node:crypto'
import { operator } from '../group/state.mjs'
import { atomic, CoreError, createSpace, digest, now, record, validId } from './storage.mts'
import { History, invalid, missing } from './history.mjs'

const conflict=()=>new CoreError('revision_conflict',409)
function check(data,keys) {
  if (!data || typeof data!=='object' || Array.isArray(data) || Object.keys(data).some(k=>!keys.includes(k))) throw invalid()
}
const clean=(s,n,empty=false)=>{
  if (typeof s!=='string' || s.length>n || (!empty&&!s.trim())) throw invalid()
  return s.trim()
}
export class Rooms extends History {
  joined(id,actor) {
    return !!this.query("SELECT 1 FROM room_people WHERE space_id=? AND member_id=? AND role='joined'").get(id,actor)
  }

  allowed(id,actor) {
    return this.places?.open(id,actor)!==false && !!this.query(`SELECT 1 FROM spaces s LEFT JOIN room_info r USING(space_id)
      WHERE s.space_id=? AND (EXISTS(SELECT 1 FROM grants g WHERE g.space_id=s.space_id AND member_id=? AND can_read=1)
        OR (r.visibility='all' AND EXISTS(SELECT 1 FROM grants WHERE space_id='lobby' AND member_id=? AND can_read=1)))`)
      .get(id,actor,actor)
  }

  space(id, write=false, actor=operator) {
    if (!validId(id) || !this.allowed(id,actor)) throw missing()
    const row=this.query(`SELECT space_id,kind,title,coalesce(version,revision) AS revision,revision AS stream_revision,
      coalesce(state,'active') AS state,paused_by
      FROM spaces LEFT JOIN room_info USING(space_id) LEFT JOIN room_revisions USING(space_id) WHERE space_id=?`).get(id)
    if (write && !this.query('SELECT 1 FROM grants WHERE space_id=? AND member_id=? AND can_write=1')
      .get(id,actor)) throw missing()
    if (row.kind==='lobby') row.title=words(this.language).lobby
    return row
  }

  describe(space,actor=operator) {
    const id=space.space_id
    const r=this.query('SELECT * FROM room_info WHERE space_id=?').get(id)
    const people=this.query(r?'SELECT member_id,role FROM room_people WHERE space_id=? ORDER BY rowid':
      "SELECT member_id,'joined' AS role FROM grants WHERE space_id=? AND can_read=1 ORDER BY rowid").all(id)
    const source=r?.source_space && this.canRead(r.source_space,actor,r.source_message)
      ? {space_id:r.source_space,message_id:r.source_message}:null
    return {...space,summary:r?.summary??'',visibility:r?.visibility??(id==='lobby'?'all':'members'),
      pinned:!!r?.pinned,quiet:!!r?.quiet,created_by:r?.created_by??operator,source,
      member_ids:people.filter(p=>p.member_id!==operator&&p.role==='joined').map(p=>p.member_id),
      joined:people.some(p=>p.member_id===actor&&p.role==='joined'),
      ...(this.places?.money(id)?{for_money:true}:{}),
      ...(actor===operator?{folder:this.book?.folders.of(id)??null,invited_member_ids:people.filter(p=>p.role==='invited').map(p=>p.member_id)}:{}),
      ...this.marks(space,actor)}
  }

  list(actor=operator) {
    const spaces=this.query('SELECT space_id FROM spaces ORDER BY rowid').all()
      .filter(r=>this.allowed(r.space_id,actor)).map(r=>this.describe(this.space(r.space_id,false,actor),actor))
    const members=this.query(`SELECT DISTINCT m.* FROM members m JOIN grants g USING(member_id)
      JOIN grants own USING(space_id) WHERE own.member_id=? AND own.can_read=1 AND g.can_read=1
      ORDER BY m.rowid`).all(actor)
    if (!this.preferences || actor!==operator) return {spaces,members}
    const looks=this.preferences.looks()
    return {spaces,members:members.map(m=>({...this.preferences.decorate(m),look:looks[m.member_id]??null}))}
  }

  ensureMember(actor,id) {
    if (!validId(id) || !this.query(`SELECT 1 FROM grants a JOIN grants b USING(space_id)
      WHERE a.space_id='lobby' AND a.member_id=? AND b.member_id=? AND a.can_read=1 AND b.can_read=1`)
      .get(actor,id)) throw missing()
  }

  /** What a room is about, as a member in it may know: its name, what it is for and the words it was opened from.
   *  The words come along only for someone who can read them where they were said. */
  about(id,actor) {
    const r=this.query('SELECT title,summary,source_space,source_message FROM spaces JOIN room_info USING(space_id) WHERE space_id=?').get(id)
    if (!r) return null
    const {title,summary,source_space:at,source_message:key}=r
    const said=at && this.canRead(at,actor,key)?this.query('SELECT author_name,body FROM messages WHERE space_id=? AND message_id=?').get(at,key):null
    // Once they have answered here their session knows the words, so a line is enough to go by.
    const size=this.query("SELECT 1 FROM native_turns WHERE space_id=? AND member_id=? AND state='replied'").get(id,actor)?240:4000
    return {title,...(summary?{summary}:{}),...(said?{opened_from:{author:said.author_name,text:said.body.slice(0,size),...(said.body.length>size?{truncated:true}:{})}}:{})}
  }

  invite(id,member,actor,join=false) {
    this.ensureMember(actor,member)
    if (this.joined(id,member)) return
    this.query(`INSERT OR REPLACE INTO room_people VALUES(?,?,?)`).run(id,member,join?'joined':'invited')
    if (!join) return
    this.query(`INSERT INTO grants(space_id,member_id,can_read,can_write) VALUES(?,?,1,?)
      ON CONFLICT(space_id,member_id) DO UPDATE SET can_read=1,revision=revision+1`).run(id,member,+(member===operator))
    this.query(`INSERT OR IGNORE INTO readers SELECT space_id,message_id,? FROM room_posts WHERE space_id=?`)
      .run(member,id)
    this.catchUp()
  }

  /** Pivoom's own lines in a room are no posts, so whoever came in later lacked them, and with them every answer that goes
   *  back to one: such an answer never reached it, not even when it was called by name. What was told to one member alone stays so. */
  catchUp() {
    this.query(`INSERT OR IGNORE INTO readers SELECT m.space_id,m.message_id,p.member_id
      FROM room_people p JOIN messages m USING(space_id)
      WHERE p.role='joined' AND m.author_id=(SELECT subject_id FROM receipts WHERE kind='work.system' LIMIT 1)
      AND EXISTS(SELECT 1 FROM readers r WHERE r.space_id=m.space_id AND r.message_id=m.message_id AND r.member_id<>?
        AND NOT EXISTS(SELECT 1 FROM json_each(m.mentions) j WHERE j.value=r.member_id))`).run(operator)
  }

  share(id,key) {
    if (!this.query('SELECT 1 FROM room_info WHERE space_id=?').get(id)) return
    this.query('INSERT INTO room_posts VALUES(?,?)').run(id,key)
    this.query(`INSERT OR IGNORE INTO readers SELECT space_id,?,member_id FROM grants
      WHERE space_id=? AND can_read=1`).run(key,id)
  }

  createRoom(data,actor=operator) {
    check(data,['client_request_id','title','summary','visibility','member_ids','source'])
    const {client_request_id:req,visibility='all',member_ids:ids=[],source}=data
    if (!validId(req)||!['all','members'].includes(visibility)||!Array.isArray(ids)||!ids.every(validId)) throw invalid()
    const title=clean(data.title,100), summary=clean(data.summary??'',1000,true)
    if (source!=null) check(source,['space_id','message_id'])
    const members=[...new Set(ids)].sort()
    return atomic(this.db,()=>{
      this.space('lobby',false,actor)
      if (source!=null && (!this.canRead(source.space_id,actor,source.message_id)||
          (actor!==operator && source.space_id!=='lobby'))) throw missing()
      const hash=digest(JSON.stringify([title,summary,visibility,members,source?.space_id,source?.message_id]))
      const prior=this.query('SELECT * FROM requests WHERE principal=? AND client_request_id=?').get(actor,req)
      if (prior) {
        const space=this.space(prior.space_id,false,actor)
        if (prior.kind!=='room'||prior.digest!==hash) throw new CoreError('request_conflict',409)
        return {space:this.describe(space,actor),deduplicated:true}
      }
      const id=randomUUID()
      createSpace(this.db,id,'room',title,[operator])
      this.query(`INSERT INTO room_info(space_id,summary,visibility,created_by,quiet,source_space,source_message)
        VALUES(?,?,?,?,?,?,?)`).run(id,summary,visibility,actor,+(visibility==='members' && !this.preferences?.get().settings.notify.member_rooms),source?.space_id??null,source?.message_id??null)
      this.query('INSERT INTO room_revisions VALUES(?,1)').run(id)
      // Members who open a room go on with the same project. Everyone in it already works in the lobby's folder.
      if (actor!==operator) this.book?.folders.set(id,this.book.folders.of('lobby'))
      this.invite(id,actor,actor,true)
      for (const m of members) this.invite(id,m,actor,actor===operator)
      this.query('INSERT INTO requests VALUES(?,?,?,?,?,?,?)').run(id,actor,req,'room',hash,id,now())
      if (source) this.query('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(source.space_id)
      return {space:this.describe(this.space(id,false,actor),actor),deduplicated:false}
    })
  }

  changeRoom(id,action,data,actor=operator) {
    return atomic(this.db,()=>{
      const db=this.db
      const invited=action==='join' && validId(id) && db.prepare("SELECT 1 FROM room_people WHERE space_id=? AND member_id=? AND role='invited'").get(id,actor)
      const space=this.space(id,false,invited?operator:actor)
      if (space.kind!=='room') throw missing()
      const r=db.prepare('SELECT * FROM room_info WHERE space_id=?').get(id)
      const owner=actor===operator
      const joined=this.joined(id,actor)
      if (!owner && (action!=='join'&&!joined || !['invite','join','leave','pause','resume'].includes(action))) throw missing()
      check(data,action==='edit'?['revision','title','summary','pinned','quiet']:['revision',...(['invite','join','leave'].includes(action)?['member_id']:[])])
      if (action==='edit' && data.revision===undefined) throw invalid()
      if (data.revision!==undefined && data.revision!==space.revision) throw conflict()
      if (r.state==='archived' && action!=='reopen') throw new CoreError('space_archived',409)
      const member=data.member_id??actor
      if (!owner && member!==actor && action!=='invite') throw missing()
      if (action==='edit') {
        for (const k of ['pinned','quiet']) if (data[k]!==undefined && typeof data[k]!=='boolean') throw invalid()
        if (data.title!==undefined) db.prepare('UPDATE spaces SET title=? WHERE space_id=?').run(clean(data.title,100),id)
        db.prepare('UPDATE room_info SET summary=?,pinned=?,quiet=? WHERE space_id=?')
          .run(data.summary===undefined?r.summary:clean(data.summary,1000,true),+(data.pinned??r.pinned),+(data.quiet??r.quiet),id)
      } else if (action==='invite') {
        if (!data.member_id) throw invalid()
        this.invite(id,member,actor,owner)
      } else if (action==='join') {
        if (r.visibility==='members' && member!==operator && !db.prepare('SELECT 1 FROM room_people WHERE space_id=? AND member_id=?').get(id,member)) throw missing()
        this.invite(id,member,actor,true)
      } else if (action==='leave') {
        if (!db.prepare('DELETE FROM room_people WHERE space_id=? AND member_id=?').run(id,member).changes) throw missing()
        if (member!==operator) {
          // Asked back by another member, it still waits for the user to let it in.
          this.places?.closed(id,member)
          db.prepare('UPDATE grants SET can_read=0,revision=revision+1 WHERE space_id=? AND member_id=?').run(id,member)
          db.prepare("UPDATE deliveries SET state='blocked' WHERE space_id=? AND member_id=? AND state='queued'").run(id,member)
        }
      } else if (['pause','resume','archive','reopen'].includes(action)) {
        if (!owner && r.paused_by===operator) throw new CoreError('forbidden',403)
        if (action==='reopen' && r.state!=='archived') throw conflict()
        const paused=action==='pause'?actor:action==='resume'?null:r.paused_by
        const state=action==='archive'?'archived':paused?'paused':'active'
        db.prepare('UPDATE room_info SET state=?,paused_by=? WHERE space_id=?').run(state,paused,id)
        if (state!=='active') {
          // A pause blocks pending continuations, never the operator's own words.
          db.prepare(`UPDATE deliveries SET state='blocked' WHERE space_id=? AND state='queued'
            AND message_id IN (SELECT message_id FROM messages WHERE space_id=? AND author_id<>?)`).run(id,id,operator)
        }
      } else throw invalid()
      db.prepare('UPDATE room_revisions SET version=version+1 WHERE space_id=?').run(id)
      db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(id)
      record(db,id,'room.'+action,actor,{member_id:member})
      return {space:this.allowed(id,actor)?this.describe(this.space(id,false,actor),actor):null}
    })
  }

  /** Who may see the room. For the user alone, through the shell: opening it lets every member read what was said. */
  setVisibility(id,visibility,revision) {
    return atomic(this.db,()=>{
      const space=this.space(id)
      if (space.kind!=='room') throw missing()
      if (!['all','members'].includes(visibility)||!Number.isSafeInteger(revision)) throw invalid()
      if (revision!==space.revision) throw conflict()
      if (space.state==='archived') throw new CoreError('space_archived',409)
      if (this.query('UPDATE room_info SET visibility=? WHERE space_id=? AND visibility<>?').run(visibility,id,visibility).changes) {
        this.query('UPDATE room_revisions SET version=version+1 WHERE space_id=?').run(id)
        this.query('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(id)
        record(this.db,id,'room.visibility',operator,{visibility})
      }
      return {space:this.describe(this.space(id))}
    })
  }

  optionsFor(actor) {
    return this.query(`SELECT r.space_id,r.visibility,p.role FROM room_info r
      LEFT JOIN room_people p ON p.space_id=r.space_id AND p.member_id=?
      WHERE (r.visibility='all' OR p.role IS NOT NULL) AND r.state='active'`).all(actor)
      .filter(r=>r.role==='invited'||this.allowed(r.space_id,actor))
  }

  // A final answer can request one bounded room operation, never a generic command.
  act(binding,attempt,data) {
    const {member_id:actor,space_id:origin}=binding
    const {action,space_id:id,...body}=data
    const room=this.space(origin,false,actor)
    if (room.state!=='active'||room.kind==='direct') throw missing()
    if (action==='create' && origin==='lobby' && id===undefined) {
      check(body,['title','summary','visibility','member_ids'])
      return this.createRoom({...body,client_request_id:attempt},actor).space.space_id
    }
    if (!['join','leave','invite'].includes(action)||!validId(id)||(origin!=='lobby'&&origin!==id)) throw missing()
    check(body,action==='invite'?['member_id']:[])
    this.changeRoom(id,action,body,actor)
    return id
  }

  read(id,data,actor=operator) {
    const space=this.space(id,false,actor)
    check(data,['message_id'])
    const pos=this.locate(space,actor,data.message_id)
    const prior=this.query(`SELECT m.rowid AS pos FROM read_marks JOIN messages m USING(space_id,message_id)
      WHERE space_id=? AND member_id=?`).get(id,actor)
    if (!prior || pos>prior.pos) {
      this.query('INSERT OR REPLACE INTO read_marks VALUES(?,?,?)').run(id,actor,data.message_id)
    }
    return {space:this.describe(space,actor)}
  }
}
