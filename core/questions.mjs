import { cleanText } from './projection.mjs'
import { operator } from '../group/state.mjs'
import { now, record } from './storage.mjs'

const KINDS = ['choice','question','review']
const LIMIT = 5

// What the user picks is sent as the user's own words. So what is shown must be all there is: nothing invisible.
export const line = (text,max) => {
  if (typeof text !== 'string') return null
  const shown = text.replace(/\s+/gu,' ').replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu,'').trim()
  return shown && shown.length <= max && cleanText(shown) ? shown : null
}

export function question(value) {
  if (!value || typeof value !== 'object' || !KINDS.includes(value.kind)) return null
  const asked = { kind:value.kind, question:line(value.question,300), options:[], recommended:null }
  if (!asked.question) return null
  if (value.kind !== 'choice') return asked
  if (!Array.isArray(value.options) || value.options.length < 2 || value.options.length > 6) return null
  for (const raw of value.options) {
    const option = typeof raw === 'string' ? { label:raw } : raw
    const label = line(option?.label,80)
    if (!label || asked.options.some(o => o.label === label)) return null
    asked.options.push({ label, note:line(option.note,200) ?? '' })
  }
  if (Number.isInteger(value.recommended) && asked.options[value.recommended]) asked.recommended = value.recommended
  return asked
}

// A matter a member leaves to the user, tied to the message that raised it. It asks for words and nothing else:
// an answer is an ordinary message and never a permission. Silence leaves it open.
export class Questions {
  constructor(ledger) { this.ledger=ledger; this.db=ledger.db }

  open(space,member) {
    return this.db.prepare("SELECT message_id,asked FROM questions WHERE space_id=? AND member_id=? AND state='open' ORDER BY rowid")
      .all(space,member).map(r => ({ message_id:r.message_id, ...JSON.parse(r.asked) }))
  }

  // Inside the transaction that stores the reply.
  take(space,member,message,{ ask, ask_done }) {
    if (ask_done === true) for (const q of this.open(space,member)) this.#close(space,q.message_id,'settled')
    if (ask == null) return
    const asked = question(ask)
    const open = this.open(space,member)
    if (!asked || open.length >= LIMIT || open.some(q => q.question === asked.question)) {
      record(this.db,space,'question.ignored',message,{ reason:asked ? 'already_open' : 'invalid' })
      return
    }
    this.db.prepare("INSERT INTO questions VALUES(?,?,?,?,'open',NULL,?,NULL)").run(space,message,member,JSON.stringify(asked),now())
    record(this.db,space,'question.opened',message,{ member_id:member, kind:asked.kind })
  }

  #close(space,message,state,answer=null) {
    const done = this.db.prepare("UPDATE questions SET state=?,answer_message_id=?,closed_at=? WHERE space_id=? AND message_id=? AND state='open'")
      .run(state,answer,now(),space,message).changes
    if (done) record(this.db,space,'question.'+state,message,{ answer })
    return !!done
  }

  // The user answered by quoting the message, from the card or in plain words.
  answer(space,message,answer) { return this.#close(space,message,'answered',answer) }
  dismiss(space,message) { return this.#close(space,message,'dismissed') }

  of(space,message) {
    const row = this.ledger.query('SELECT asked,state,answer_message_id FROM questions WHERE space_id=? AND message_id=?').get(space,message)
    return row && { ...JSON.parse(row.asked), state:row.state, answer_message_id:row.answer_message_id }
  }

  attention() {
    return this.db.prepare(`SELECT q.* FROM questions q LEFT JOIN room_info r USING(space_id)
      WHERE q.state='open' AND coalesce(r.state,'active')<>'archived'`).all()
      .filter(r => this.ledger.canRead(r.space_id,operator,r.message_id))
      .map(r => {
        const { kind, question } = JSON.parse(r.asked)
        return { item_id:'question-'+r.message_id, kind:'question', reason:kind, question, space_id:r.space_id,
          member_id:r.member_id, attempt_id:null, message_id:r.message_id, created_at:r.created_at }
      })
  }
}
