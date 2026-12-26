import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { operator } from '../group/state.mjs'
import { atomic, CoreError, record, validId } from './storage.mts'
import type { InterjectResult, InterjectReason } from '../shared/core.mts'

// A message that waits for a busy member can be put into the turn it is at. The platform takes it in at the next step,
// so nothing under way is broken off. It then belongs to that turn: it is not sent a second time, and if the turn is
// interrupted it goes out again with the rest of that turn's messages. What the user says to nobody in particular goes to
// whoever is at work in that place, also where someone free takes the first look at it.

/** When one member may put its answer into another's running turn: only what would otherwise waste or harm the work. */
export const urgentReasons = ['owner', 'order', 'void', 'stop'] as const
export type Entered = 'in' | 'returned' | 'unsure'

/** The message was for this member; without one of these it was said to the room. */
const addressed = "'mention','owner','direct','quoted','talk'"
const unsure = "UPDATE interjections SET state='unsure' WHERE state='sending'"

interface Session {
  binding: { space_id: string; member_id: string; binding_rev: number; policy_rev: number }
  running: boolean
  status: string
  canNote?(pictures: boolean): boolean | 'restart'
  imageInput: string
  deliveryImageInput?: string
  deliveryImageLimits?: unknown
  runningAttempt: string | null
  /** Someone else, the person included, is writing in the session this member needs. */
  sessionTaken: boolean
  turns: { get(id: string): any; bump(): void }
  note(id: string, message: Record<string, unknown>, settled: (entered: Entered) => void, images: unknown[]): void
}

export class Interject {
  #d: any
  #db: DatabaseSync
  constructor(dispatch: any) {
    this.#d = dispatch
    this.#db = dispatch.db
    this.#db.exec(`CREATE TABLE IF NOT EXISTS interjections(space_id TEXT,message_id TEXT,member_id TEXT,attempt_id TEXT,
      state TEXT,PRIMARY KEY(space_id,message_id,member_id)) STRICT`)
    // Whatever was on its way when Pivoom closed can no longer report back.
    this.#db.exec(unsure)
  }

  /** What became of an interjection, for the line under the message. */
  view(space: string, message: string, member: string, attempt: string | null) {
    const row = this.#db.prepare('SELECT attempt_id,state FROM interjections WHERE space_id=? AND message_id=? AND member_id=?').get(space, message, member)
    return row && row.attempt_id === attempt ? row.state as 'sending' | 'in' | 'unsure' : undefined
  }

  /** Sends a waiting message into the running turn of each member it waits for, or of the one named. One said to nobody
   *  goes to all who are at work here; only where none is, those it waits for say why not. */
  send(space: unknown, message: unknown, member?: unknown, why: string = 'user'): InterjectResult[] {
    if (!validId(space) || !validId(message) || member !== undefined && !validId(member)) throw new CoreError('invalid_input', 400)
    if (this.#d.ledger.space(space).state !== 'active') throw new CoreError('space_archived', 409)
    const rows = this.#db.prepare(`SELECT d.*,m.author_id,m.author_name,m.body,m.reply_to_message_id FROM deliveries d JOIN messages m USING(space_id,message_id)
      WHERE d.space_id=? AND d.message_id=? AND d.state='queued' ORDER BY d.rowid`).all(space, message)
      .filter((row) => member === undefined || row.member_id === member)
    const here = why === 'user' && rows[0]?.author_id === operator && this.#forAll(space, message)
      ? rows.filter((row) => this.#d.get(space, row.member_id)?.runningAttempt) : []
    const to = here.length ? here : rows.filter((row) => row.wake)
    if (!to.length) throw new CoreError('already_started', 409)
    return to.map((row) => {
      const reason = this.#one(row, why)
      return { member_id: String(row.member_id), state: reason ? 'queued' : 'sending', ...(reason ? { reason } : {}) }
    })
  }

  #forAll(space: string, message: string) {
    return this.#db.prepare('SELECT mentions FROM messages WHERE space_id=? AND message_id=?').get(space, message)?.mentions === '[]' &&
      !this.#db.prepare(`SELECT 1 FROM deliveries WHERE space_id=? AND message_id=? AND wake IN (${addressed})`).get(space, message)
  }

  #one(row: any, why: string): InterjectReason | null {
    const { space_id: space, member_id: member, message_id: message } = row
    const session: Session | undefined = this.#d.get(space, member)
    if (!session) return 'away'
    const attempt = session.runningAttempt
    if (!attempt) {
      const elsewhere = [...this.#d.sessions.values()].some((s: Session) => s.binding.member_id === member && s.running)
      return elsewhere ? 'elsewhere' : session.status === 'busy' || session.sessionTaken ? 'session_busy' : 'not_at_work'
    }
    // A check, a talk and Pivoom's own calls each take an answer of their own.
    if (/^review-/.test(row.batch ?? '') || row.wake === 'talk' ||
        this.#db.prepare("SELECT 1 FROM receipts WHERE kind='work.system' AND subject_id=?").get(row.author_id)) return 'own_turn'
    const seen = session.deliveryImageInput ?? session.imageInput
    const pictures = seen === 'supported' && !!this.#db.prepare("SELECT 1 FROM attachments WHERE space_id=? AND message_id=? AND media_type LIKE 'image/%'").get(space, message)
    const can = session.canNote?.(pictures)
    if (can !== true) return can || 'unsupported'
    const b = session.binding, turn = session.turns.get(attempt)
    if (turn.control || turn.mixed || JSON.parse(turn.inputs).length === 0) return 'not_at_work'
    const readable = [operator, member].every((who) => this.#d.ledger.canRead(space, who, message)) &&
      this.#db.prepare('SELECT 1 FROM readers WHERE space_id=? AND message_id=? AND member_id=?').get(space, message, member)
    if (!readable || row.binding_rev !== b.binding_rev || row.policy_rev !== b.policy_rev) return 'not_at_work'
    let work: unknown[] = [], files: { images: unknown[]; project(row: unknown): object }, attached = {}
    atomic(this.#db, () => {
      this.#db.prepare("UPDATE deliveries SET state='claimed',attempt_id=?,mode='full',wake=coalesce(wake,'conversation') WHERE space_id=? AND message_id=? AND member_id=? AND state='queued'").run(attempt, space, message, member)
      this.#db.prepare('UPDATE first_looks SET attempt=? WHERE space_id=? AND message_id=? AND leader=? AND attempt IS NULL').run(attempt, space, message, member)
      // Whoever has it no longer waits for what the first one makes of it.
      this.#db.prepare("UPDATE first_looks SET followers=(SELECT json_group_array(value) FROM json_each(followers) WHERE value<>?) WHERE space_id=? AND message_id=? AND outcome IS NULL").run(member, space, message)
      files = this.#d.ledger.files.batch(attempt, seen, session.deliveryImageLimits)
      attached = files.project({ ...row, mode: 'full' })
      this.#db.prepare('UPDATE native_turns SET inputs=? WHERE attempt_id=?').run(JSON.stringify([...JSON.parse(turn.inputs), message]), attempt)
      this.#db.prepare("INSERT OR REPLACE INTO interjections VALUES(?,?,?,?,'sending')").run(space, message, member, attempt)
      work = this.#d.ledger.claims?.linked(b, attempt, message) ?? []
      record(this.#db, space, 'interject.sent', message, { member_id: member, attempt_id: attempt, why })
      session.turns.bump()
    })
    session.note(attempt, { message_id: message, author: row.author_name, by_user: row.author_id === operator,
      ...(row.reply_to_message_id ? { reply_to: row.reply_to_message_id } : {}), ...(work.length ? { work } : {}), ...attached, text: row.body },
    (entered) => this.#settled(session, space, message, member, attempt, entered, row), files!.images)
    return null
  }

  #settled(session: Session, space: string, message: string, member: string, attempt: string, entered: Entered, row: any) {
    atomic(this.#db, () => {
      const at = this.#db.prepare('SELECT state FROM interjections WHERE space_id=? AND message_id=? AND member_id=? AND attempt_id=?').get(space, message, member, attempt)
      if (!at || at.state === 'in' || at.state === entered) return
      if (entered === 'returned') {
        const turn = session.turns.get(attempt)
        // An answer that counted it has been given: then it is not asked again.
        if (turn.reply_message_id || turn.state === 'resumed') return
        // One that waited for nobody was still meant for this member: it comes next then.
        const back = row.wake ? row : { mode: 'full', wake: 'conversation', batch: randomUUID(), due_ms: Date.now() }
        this.#db.prepare("UPDATE deliveries SET state='queued',attempt_id=NULL,mode=?,wake=?,batch=?,due_ms=? WHERE space_id=? AND message_id=? AND member_id=? AND attempt_id=?")
          .run(back.mode, back.wake, back.batch, back.due_ms, space, message, member, attempt)
        this.#db.prepare('UPDATE first_looks SET attempt=NULL WHERE space_id=? AND message_id=? AND attempt=?').run(space, message, attempt)
        this.#db.prepare('DELETE FROM attachment_inputs WHERE space_id=? AND message_id=? AND member_id=?').run(space, message, member)
        this.#db.prepare('UPDATE native_turns SET inputs=? WHERE attempt_id=?').run(JSON.stringify(JSON.parse(turn.inputs).filter((id: string) => id !== message)), attempt)
        this.#db.prepare('DELETE FROM work_attempts WHERE attempt_id=? AND work_id IN (SELECT work_id FROM work_links WHERE space_id=? AND message_id=?) AND NOT EXISTS(SELECT 1 FROM deliveries d JOIN work_links l USING(space_id,message_id) WHERE d.attempt_id=? AND l.work_id=work_attempts.work_id)').run(attempt, space, message, attempt)
        this.#db.prepare('DELETE FROM interjections WHERE space_id=? AND message_id=? AND member_id=?').run(space, message, member)
      } else this.#db.prepare('UPDATE interjections SET state=? WHERE space_id=? AND message_id=? AND member_id=?').run(entered, space, message, member)
      record(this.#db, space, 'interject.' + entered, message, { member_id: member, attempt_id: attempt })
      session.turns.bump()
    })
    this.#d.changed(this.#d.ledger.space(space), 'native')
    this.#d.schedule()
  }

  /** A member's answer that must not wait: it goes into the running turn of those it calls. One that cannot take it gets it next, as ever. */
  urgent(space: string, message: string, targets: string[], asked: any) {
    if (!asked || typeof asked !== 'object' || !urgentReasons.includes(asked.why)) return
    const wanted = Array.isArray(asked.member_ids) ? targets.filter((id) => asked.member_ids.includes(id)) : targets
    for (const id of wanted) try { this.send(space, message, id, asked.why) } catch {}
  }
}
