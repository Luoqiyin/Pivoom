import { operator } from '../group/state.mjs'
import { CoreError, validId } from './storage.mts'
import { words } from './language.mts'

export const missing = () => new CoreError('not_found',404)
export const invalid = () => new CoreError('invalid_input',400)

// Authorize a space first. Exclude all descendants of an unreadable input,
// including dependencies outside this page. Row positions never leave SQLite.
export class History {
  /** @type {import('./language.mts').Language} */
  language='zh'
  constructor(db) { this.db=db }
  #queries=new Map()
  // Only static SQL shapes are cached. Bind all cursors, values and actors.
  query(sql) {
    if (!this.#queries.has(sql)) this.#queries.set(sql,this.db.prepare(sql))
    return this.#queries.get(sql)
  }

  visible(space, actor) {
    const {space_id:id, kind}=space
    const browse = kind==='room' && actor!==operator && !this.joined(id,actor)
    const allowed = key=>browse
      ? `EXISTS(SELECT 1 FROM room_posts p WHERE p.space_id=$space AND p.message_id=${key})`
      : `EXISTS(SELECT 1 FROM readers r WHERE r.space_id=$space AND r.message_id=${key} AND r.member_id=$actor)`
    const params=browse ? {$space:id} : {$space:id,$actor:actor}
    const blocked=`WITH RECURSIVE hidden(id) AS (
      SELECT message_id FROM sources WHERE space_id=$space AND NOT ${allowed('source_id')}
      UNION SELECT s.message_id FROM sources s JOIN hidden h ON s.source_id=h.id WHERE s.space_id=$space
    )`
    return (select,where='',args={})=>this.query(`${blocked} SELECT ${select}
      FROM messages m WHERE m.space_id=$space AND ${allowed('m.message_id')}
      AND m.message_id NOT IN (SELECT id FROM hidden) ${where}`).all({...params,...args})
  }

  locate(space,actor,id) {
    if (!validId(id)) throw missing()
    const [row]=this.visible(space,actor)('m.rowid AS pos','AND m.message_id=$id',{$id:id})
    if (!row) throw missing()
    return row.pos
  }

  #seen=new Map()
  #seenAt=-1
  /** Every message this reader may see here, kept until anything at all is written; null where it cannot be kept.
   *  Working it out goes over the whole space, and one page asks about hundreds of messages. */
  #readable(id,actor) {
    // Counts every row this connection ever wrote, rolled back or not. Nobody else writes to this database.
    const at=this.query('SELECT total_changes() AS n').get().n
    if (at!==this.#seenAt) { this.#seen.clear(); this.#seenAt=at }
    const key=id+' '+actor
    if (!this.#seen.has(key)) {
      // What a change under way shows may still be taken back.
      if (this.db.isTransaction) return null
      this.#seen.set(key,new Set(this.visible(this.space(id,false,actor),actor)('m.message_id AS id').map(row=>row.id)))
    }
    return this.#seen.get(key)
  }

  canRead(id,actor,key) {
    try {
      const kept=this.#readable(id,actor)
      if (kept) return kept.has(key)
      this.locate(this.space(id,false,actor),actor,key)
      return true
    } catch (err) { if (err.status===404) return false; throw err }
  }

  marks(space,actor) {
    const mark=this.query(`SELECT m.rowid AS pos,m.message_id FROM read_marks r
      JOIN messages m USING(space_id,message_id) WHERE r.space_id=? AND r.member_id=?`).get(space.space_id,actor)
    const read=this.visible(space,actor)
    const [stats]=read('count(*) AS count,min(m.rowid) AS first',
      'AND m.rowid>$at AND m.author_id<>$me',{$at:mark?.pos??0,$me:actor})
    const first=stats.first && this.query('SELECT message_id FROM messages WHERE rowid=?').get(stats.first)
    return {read_message_id:mark && this.canRead(space.space_id,actor,mark.message_id)?mark.message_id:null,
      first_unread_message_id:first?.message_id??null, unread:space.kind==='room'?0:stats.count,
      // Someone who wants nothing shown for talk in rooms gets no dot anywhere.
      activity:space.kind==='room' && stats.count>0 && !(actor===operator && this.preferences?.get().settings.notify.rooms==='none')}
  }

  message(id,key,actor=operator) {
    const space=this.space(id,false,actor)
    const [row]=this.visible(space,actor)('m.*','AND m.message_id=$id',{$id:key})
    if (!row) throw missing()
    return this.projectMessage(row,actor)
  }

  projectMessage(row,actor) {
    const {space_id:id,message_id:key,body,created_at,author_id,author_name,mentions}=row
    const reply=row.reply_to_message_id
    const status=row.posted?'posted':this.query(`SELECT 1 FROM native_turns
      WHERE space_id=? AND message_id=? AND inputs='[]'`).get(id,key)?'submitted':
      this.query('SELECT 1 FROM native_turns WHERE space_id=? AND reply_message_id=?').get(id,key)?'native_reply':row.status
    const ask=actor===operator&&this.questions.of(id,key)
    const rooms=this.query('SELECT space_id FROM room_info WHERE source_space=? AND source_message=?').all(id,key)
      .filter(r=>this.allowed(r.space_id,actor)).map(r=>r.space_id)
    const attachments=this.files?.metadata(id,key,actor)
    const moved=actor===operator&&status==='native_reply'&&this.book?.moved(id,key)
    const system_event=status==='local_only' && Object.hasOwn(words('zh').reminders,body) &&
      this.query("SELECT 1 FROM receipts WHERE kind='work.system' AND subject_id=?").get(author_id)
    return {space_id:id,message_id:key,body,created_at,author_id,author_name,status,
      ...(system_event?{system_event:body}:{}),
      ...(attachments?.length?{attachments}:{}),
      client_request_id:actor===operator?row.client_request_id:null,mentioned_member_ids:JSON.parse(mentions),
      reply_to_message_id:reply && this.canRead(id,actor,reply)?reply:null,
      ...(actor===operator&&author_id===operator&&this.memory?.locked(['source',id,key],'private')?{private_memory:true}:{}),
      ...(actor===operator&&this.talk?.concluded(id,key)?{conclusion:true}:{}),
      ...(moved?{session_move:moved}:{}),
      ...(rooms.length?{room_ids:rooms}:{}),...(ask?{ask}:{}),
      ...(this.schedules?.source?.(key)?{scheduled:this.schedules.source(key)}:{}),
      deliveries:actor===operator?this.dispatch?.deliveries(id,key)??[]:[]}
  }

  search({q,space_id,limit=50},actor=operator) {
    const size=Number(limit)
    if (typeof q!=='string'||!q.trim()||q.length>200||!Number.isInteger(size)||size<1||size>200) throw invalid()
    const spaces=space_id===undefined?this.list(actor).spaces:[this.space(space_id,false,actor)]
    const hits=[]
    for (const space of spaces) {
      // Materialize the authorized rows before applying the text predicate.
      const rows=this.visible(space,actor)('m.rowid AS pos,m.message_id,m.body','ORDER BY m.rowid DESC')
      const needle=q.trim().toLowerCase()
      let count=0
      for (const m of rows) if (m.body.toLowerCase().includes(needle)) {
        hits.push({id:space.space_id,key:m.message_id,pos:m.pos})
        if (++count>=size) break
      }
    }
    return {messages:hits.sort((a,b)=>b.pos-a.pos).slice(0,size).map(m=>this.message(m.id,m.key,actor))}
  }

  snapshot(id, options={}, actor=operator) {
    // Keep the page, grants, read pointer and delivery states at one revision.
    const outer=this.db.isTransaction
    if (!outer) { this.canRead(id,actor,null); this.db.exec('BEGIN') }
    try { return this.#page(id,options,actor) }
    finally { if (!outer) this.db.exec('ROLLBACK') }
  }

  #page(id,options,actor) {
    const space=this.describe(this.space(id,false,actor),actor)
    const {before,from,after,limit=200}=options
    const size=Number(limit)
    const keys=Object.keys(options)
    if (keys.some(k=>!['before','after','from','limit'].includes(k)) ||
        keys.filter(k=>k!=='limit').length>1 || !Number.isInteger(size) || size<1 || size>200) throw invalid()
    const anchor=before??after??from
    const ascending=from!==undefined || after!==undefined
    const args={$limit:size+1}
    if (anchor!==undefined) args.$pos=this.locate(space,actor,anchor)
    const clause=anchor===undefined?'':`AND m.rowid ${before!==undefined?'<':from!==undefined?'>=':'>'} $pos`
    const rows=this.visible(space,actor)('m.*',`${clause} ORDER BY m.rowid ${ascending?'ASC':'DESC'} LIMIT $limit`,args)
    const more=rows.length>size
    if (more) rows.pop()
    if (!ascending) rows.reverse()
    const messages=rows.map(row=>this.projectMessage(row,actor))
    const tasks=actor!==operator?[]:this.query(`SELECT space_id,task_id,client_request_id,title,status,created_at
      FROM tasks WHERE space_id=? ORDER BY rowid`).all(id)
    return {space,messages,tasks,...(actor===operator&&this.talk?{discussion:this.talk.view(id)}:{}),next_before:!ascending&&more?messages[0].message_id:null,
      next_after:ascending&&more?messages.at(-1).message_id:null}
  }
}
