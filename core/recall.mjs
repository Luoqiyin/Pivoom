import { instructions } from './member-instructions.mts'
import {randomUUID} from 'node:crypto'
import {operator} from '../group/state.mjs'
import {atomic,digest,record,validId} from './storage.mts'
import {safeMemory} from './memory.mjs'
import {memberSchedule} from './member-schedules.mts'
import {ASKS} from './browser.mts'

const summary=body=>body.replace(/\s+/gu,' ')
export const truncated=r=>r.mode!=='full' && summary(r.body).length>100
export const visible=r=>r.mode==='full'?r.body:summary(r.body).slice(0,100)

// Never turn the hidden tail of an inbox summary into a remembered fact.
/**
 * Filter candidate notes before storage and count only why each candidate was
 * dropped. The counters carry no candidate text and are later combined with
 * Memory.finish's storage outcomes into one numeric receipt.
 */
export function seenNotesAudit(db,turn,notes) {
  const offered=Array.isArray(notes)?notes.length:0
  const rules={}
  const reject=code=>{rules[code]=(rules[code]??0)+1}
  if (!Array.isArray(notes)) return {notes:[],offered:0,rules}
  if (notes.length>4) rules.limit=notes.length-4
  const accepted=[]
  const refs=JSON.parse(db.prepare('SELECT refs FROM work.projections WHERE attempt=?').get(turn.attempt_id)?.refs??'{}')
  for(const note of notes.slice(0,4)){
    if(!note || typeof note!=='object' || Array.isArray(note)){reject('invalid_note');continue}
    if (note.replaces!==undefined && (!validId(note.replaces) ||
        !Object.hasOwn(refs.__ref??{},note.replaces))) {reject('invalid_replaces');continue}
    if (!validId(note.message_id)){reject('invalid_message_id');continue}
    const row=db.prepare(`SELECT d.mode,m.body FROM messages m JOIN deliveries d USING(space_id,message_id)
      WHERE d.space_id=? AND d.member_id=? AND d.attempt_id=? AND d.message_id=?`)
      .get(turn.space_id,turn.member_id,turn.attempt_id,note.message_id)
    if(!row){reject('message_not_received');continue}
    if(truncated(row) && !db.prepare(`SELECT 1 FROM receipts WHERE space_id=? AND kind='inbox.read'
      AND subject_id=? AND json_extract(detail,'$.message_id')=?`).get(turn.space_id,turn.attempt_id,note.message_id)){
      reject('hidden_summary');continue
    }
    accepted.push(note)
  }
  return {notes:accepted,offered,rules}
}

export function seenNotes(db,turn,notes) {
  return seenNotesAudit(db,turn,notes).notes
}

function read(l,b,turn,refs,action) {
  const {space_id:space,member_id:actor}=b
  const memory=l.memory
  const result={cards:[]}
  if (!action || typeof action!=='object' || Object.keys(action).filter(k=>k!=='page').length!==1) return result
  if (validId(action.message_id) && JSON.parse(turn.inputs).includes(action.message_id)) {
    const message=l.message(space,action.message_id,actor)
    if (message && safeMemory(message.body,4000)) {
      result.message={message_id:action.message_id,text:message.body}
      record(l.db,space,'inbox.read',turn.attempt_id,{message_id:action.message_id})
    }
  } else if (validId(action.work_id)) {
    const work=l.claims?.look(b,action.work_id)
    if (work) result.work=work
  } else if (typeof action.sessions==='string') {
    if (!l.book) return result
    // The same words again would bring the same list.
    const page=Number.isSafeInteger(action.page)&&action.page>0?action.page:1,same=JSON.stringify([action.sessions.trim().toLowerCase(),page])
    const before=l.db.prepare("SELECT json_extract(detail,'$.asked') asked FROM receipts WHERE subject_id=? AND kind='session.lookup'").get(turn.attempt_id)?.asked
    return {sessions:before===same?{repeated:true}:l.book.lookup(b,action.sessions,page)}
  } else if (safeMemory(action.q,120)) {
    for (const item of memory.search({q:action.q.trim(),limit:5},actor).items) {
      if (Object.hasOwn(refs,item.id) && refs[item.id]!==item.revision) continue
      const map=refs.__ref
      const key=Object.keys(map).find(k=>map[k]===item.id)??'m'+(Object.keys(map).length+1)
      map[key]=item.id
      refs[item.id]=item.revision
      result.cards.push({id:key,scope:item.scope,authority:item.authority,text:item.text,
        knowledge:item.member_id===actor?item.knowledge:'heard',noted_at:item.created_at.slice(0,10)})
    }
  } else if (typeof action.id==='string' && /^m[1-9]\d*$/.test(action.id)) {
    const id=refs.__ref[action.id]
    if (!id || !Object.hasOwn(refs,id)) return result
    const row=l.db.prepare("SELECT * FROM work.cards WHERE id=? UNION ALL SELECT * FROM social.cards WHERE id=?").get(id,id)
    // A shared point does not grant access to its original conversation.
    if (!row || row.state!=='active' || row.revision!==refs[id] || memory.locked(['invalid',id]) ||
        row.space!==space || memory.locked(['source',space,row.message]) || !memory.source(row,actor)) return result
    const original=l.message(space,row.message,actor)?.body
    if (safeMemory(original,4000)) result.original={id:action.id,text:original}
  }
  return result
}

const browsing=answer=>answer?.kind==='recall'&&answer.lookup?.browser!==undefined

/** Pages are read before the turn goes on, which takes a while; everything else is at hand. Nothing when it may not. */
export async function browsed(turns,turn,answer) {
  const l=turns.ledger,b=turns.binding
  // The user is signed in to all kinds of sites there; one let in room by room has no business in it.
  if (!browsing(answer) || !l.browser || l.places?.limited(b.member_id) || turn.control || turn.mixed || l.book?.policy?.otherHumans || turns.check().paused_by ||
      l.space(b.space_id).state!=='active' || l.preferences?.guard(b.platform)?.stopped) return
  const n=l.db.prepare("SELECT count(*) n FROM receipts WHERE subject_id=? AND kind='browser.asked'").get(turn.attempt_id).n
  if (n<=ASKS) return n===ASKS?{ok:false,reason:'enough_for_this_turn'}:await l.browser.ask(b,answer.lookup.browser)
}

export function continuation(turns,turn,answer,untouched=false,pages=undefined) {
  if (browsing(answer) && !pages) return
  const l=turns.ledger,b=turns.binding,id=turn.attempt_id
  if (!l.memory || l.book?.policy?.otherHumans || turn.control || turn.mixed || turn.amendment_state ||
      turns.check().paused_by || l.space(b.space_id).state==='archived' ||
      (b.user_session && l.book.current(b)?.access!=='granted')) return
  const inputs=JSON.parse(turn.inputs)
  if (!inputs.length || inputs.some(m=>![operator,b.member_id].every(a=>l.canRead(b.space_id,a,m)))) return
  const row=l.db.prepare('SELECT refs FROM work.projections WHERE attempt=?').get(id)
  const claiming=answer.kind==='claim'
  // Sessions are looked through twice and memory once, so one never costs the member the other.
  const staying=answer.kind==='select'
  const lookup=staying?'session.stay':pages?'browser.asked':answer.lookup?.schedule!==undefined&&!claiming?'schedule.asked':answer.lookup?.board!==undefined&&!claiming?'board.asked':typeof answer.lookup?.sessions==='string'?'session.lookup':'memory.lookup'
  const asked=kind=>l.db.prepare('SELECT 1 FROM receipts WHERE subject_id=? AND kind=?').get(id,kind)
  const looks=lookup==='session.lookup'?l.db.prepare("SELECT count(*) n FROM receipts WHERE subject_id=? AND kind='session.lookup'").get(id).n:0
  // A few in a row, so that one refused can be put right and two tasks asked for can both be made.
  const timed=lookup==='schedule.asked'?l.db.prepare("SELECT count(*) n FROM receipts WHERE subject_id=? AND kind='schedule.asked'").get(id).n:0
  const planned=lookup==='board.asked'?l.db.prepare("SELECT count(*) n FROM receipts WHERE subject_id=? AND kind='board.asked'").get(id).n:0
  if (!row || (claiming?asked('work.start')||asked('work.lost'):lookup==='session.lookup'?looks>1:lookup==='schedule.asked'?timed>5:lookup==='board.asked'?planned>3:lookup!=='browser.asked'&&asked(lookup))) return
  if (claiming && l.space(b.space_id).state!=='active') return
  if (['schedule.asked','board.asked'].includes(lookup) && (l.space(b.space_id).state!=='active' || l.preferences?.guard(b.platform)?.stopped)) return
  l.memory.mount(b.member_id)
  // It commits by itself. Cut off right after it, the same request again finds the task already there.
  const schedule=lookup==='schedule.asked'?memberSchedule(l,b,turn,answer.lookup.schedule):null
  const board=lookup==='board.asked'?l.board.ask(b,turn,answer.lookup.board):null
  return atomic(l.db,()=>{
    const refs=JSON.parse(row.refs)
    refs.__ref??={}
    const claimed=claiming && l.claims.take(turn,answer.work)
    // A claim that is not taken ends nothing: someone else holds the whole, or a member passed on a part, which needs
    // no claim. The member is told so, once, and does its own part in the same turn.
    const lost=claiming && !claimed
    if (lost && l.claims.stopped(b.space_id,b.member_id)) return
    const data=lost?{claim_not_taken:l.claims.project(b,id,inputs.map(message_id=>({message_id,wake:true}))).work??[]}
      :claiming?{claimed:l.claims.view(claimed)}:staying?{}:pages?{browser:pages}:schedule?{schedule}:board?{board}:{lookup:read(l,b,turn,refs,answer.lookup)}
    const wire=randomUUID()
    const p=instructions(l.language)
    const found=lookup==='session.lookup'&&!claiming
    const prompt=[lost?p.lost:claiming?p.claimed:found?p.found:staying?p.stay:pages?p.browsed:schedule?p.scheduled:board?p.planned:p.result,
      ...(found?[looks?p.lookedTwice:p.lookAgain,untouched&&l.book?.handsOver(b,turn.message_id)?p.select:p.nextMessage]:[]),
      p.replyLanguage, JSON.stringify({attempt:id,kind:'reply',reply:''}),p.body+JSON.stringify(data)].join('\n')
    const hash=digest(prompt)
    l.db.prepare('UPDATE work.projections SET refs=? WHERE attempt=?').run(JSON.stringify(refs),id)
    // Recovery only accepts the continuation. Never replay a lookup on restart.
    l.db.prepare('UPDATE native_turns SET prompt_hash=? WHERE attempt_id=?').run(hash,id)
    record(l.db,b.space_id,lost?'work.lost':claiming?'work.start':lookup,id,{wire,projection_hash:hash,
      ...(found?{asked:JSON.stringify([answer.lookup.sessions.trim().toLowerCase(),answer.lookup.page>0?answer.lookup.page:1])}:{})})
    return {prompt,wire,hash}
  })
}

// An answer that cannot be read is asked for once more rather than thrown away. The work itself is not done again.
export function again(turns,turn) {
  const l=turns.ledger,b=turns.binding,id=turn.attempt_id
  if (turn.control || turn.mixed || turn.amendment_state || turns.check().paused_by ||
      l.space(b.space_id).state==='archived' || l.preferences?.guard(b.platform)?.stopped ||
      (b.user_session && l.book.current(b)?.access!=='granted') ||
      l.db.prepare("SELECT 1 FROM receipts WHERE subject_id=? AND kind='answer.again'").get(id)) return
  const wire=randomUUID()
  const prompt=[instructions(l.language).again,JSON.stringify({attempt:id,kind:'reply',reply:''})].join('\n')
  const hash=digest(prompt)
  return atomic(l.db,()=>{
    l.db.prepare('UPDATE native_turns SET prompt_hash=? WHERE attempt_id=?').run(hash,id)
    record(l.db,b.space_id,'answer.again',id,{wire,projection_hash:hash})
    return {prompt,wire,hash}
  })
}

export function recallId(db,id) {
  return db.prepare("SELECT json_extract(detail,'$.wire') wire FROM receipts WHERE subject_id=? AND kind IN ('memory.lookup','schedule.asked','board.asked','browser.asked','session.lookup','session.stay','work.start','work.lost','conversation.review','answer.again','session.handover','work.items_asked') ORDER BY rowid DESC LIMIT 1").get(id)?.wire
}
