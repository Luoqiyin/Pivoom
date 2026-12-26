import { existsSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { atomic, digest, now, record } from './storage.mts'
import { instructions } from './member-instructions.mts'
import { safeMemory } from './memory.mjs'

interface Place { space_id: string; member_id: string; platform: string }
/** What a member writes before it leaves a session with something unfinished in hand. */
export interface Handover { settled: string[]; done: string; next: string; waiting: string; files: string[] }

const IN_HAND = ['working', 'waiting', 'partial']
const line = (value: unknown, max: number) => typeof value === 'string' && value.trim() && safeMemory(value, max) ? value.trim() : null

/** The four things, or the names of those that are missing or cannot be used. */
export function readHandover(value: any): { ok: Handover } | { missing: string[] } {
  const missing: string[] = []
  const settled = Array.isArray(value?.settled) && value.settled.length > 0 && value.settled.length <= 12
    ? value.settled.map((x: unknown) => line(x, 400)) : [null]
  if (settled.includes(null)) missing.push('settled')
  const done = line(value?.done, 1200), next = line(value?.next, 800), waiting = line(value?.waiting, 500)
  if (!done) missing.push('done')
  if (!next) missing.push('next')
  if (!waiting) missing.push('waiting')
  const files: unknown[] | null = Array.isArray(value?.files) && value.files.length <= 20 ? value.files : null
  // A path that leads nowhere sends the next session looking for something that was never there.
  if (!files) missing.push('files')
  else for (const file of files) if (!line(file, 500) || !isAbsolute(file as string) || !existsSync(file as string)) missing.push('files: ' + (line(file, 500) ?? '?'))
  return missing.length ? { missing } : { ok: { settled: settled as string[], done: done!, next: next!, waiting: waiting!, files: files as string[] } }
}

export class Handovers {
  readonly l: any
  readonly db: DatabaseSync
  constructor(ledger: any) {
    this.l = ledger
    this.db = ledger.db
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_handovers(
      space_id TEXT NOT NULL, member_id TEXT NOT NULL, session_key TEXT NOT NULL, attempt_id TEXT NOT NULL,
      doc TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(space_id,member_id)) STRICT;`)
  }
  /** What this member has here and has not finished: its own, and what it was called to check. What was set aside does
   *  not hold anybody, nor does what this very answer hands in or gives its word on. */
  inHand(b: Place, answer?: any): any[] {
    const claims = this.l.claims
    if (!claims) return []
    const said = [answer?.work ?? []].flat()
    const over = (w: any) => said.some((a: any) => a?.work_id === w.work_id && a.action === (w.owner_id === b.member_id ? 'done' : 'verify'))
    return claims.rows(b.space_id).filter((w: any) => (w.owner_id === b.member_id ? IN_HAND.includes(w.state) : this.checks(w, b.member_id)) &&
      !over(w) && !claims.held(w) && claims.visible(w, b.member_id))
  }
  /** Whether this member is the one called to check it and has not said a word on it yet. */
  checks(w: any, member: string): boolean {
    if (w.state !== 'done') return false
    return w.step ? w.step.tried?.result === w.result_message_id && w.step.tried.who.at(-1) === member : w.checking?.member_id === member
  }
  brief(w: any, member?: string) {
    const folder = this.l.archive?.pathFor(w.todo_id ?? w.work_id ?? w.step?.project_id)
    const title = w.title === 'work.untitled' ? String(this.l.claims.ensureList(w).items[0]?.text ?? '').slice(0, 100) || null : w.title
    return { work_id: w.work_id, title, state: w.state, ...(member && this.checks(w, member) ? { you_check_it: true } : {}), ...(folder ? { folder } : {}) }
  }
  save(b: Place, session: string, attempt: string, doc: Handover) {
    this.db.prepare('INSERT OR REPLACE INTO session_handovers VALUES(?,?,?,?,?,?)').run(b.space_id, b.member_id, session, attempt, JSON.stringify(doc), now())
  }
  /** What the member wrote when it left that very session. */
  written(b: Place, session: string): { doc: Handover; attempt: string; at: string } | null {
    const row = this.db.prepare('SELECT * FROM session_handovers WHERE space_id=? AND member_id=? AND session_key=?').get(b.space_id, b.member_id, session) as any
    return row ? { doc: JSON.parse(row.doc), attempt: row.attempt_id, at: row.created_at } : null
  }
  asked(attempt: string) { return !!this.db.prepare("SELECT 1 FROM receipts WHERE subject_id=? AND kind='session.handover'").get(attempt) }
}

/** An answer that leaves for another session with work in hand and no word on it is asked for once more, in the session
 *  that still knows. The user need not do anything, and nothing of the answer is lost: the member sends it again whole.
 *  If that never comes (the quota is spent, the connection drops), the answer counts as it was. */
export function handing(turns: any, turn: any, answer: any): { prompt: string; wire: string; hash: string } | undefined {
  const l = turns.ledger, b = turns.binding, id = turn.attempt_id, book = l.book
  if (!book?.handovers || !answer || !['reply', 'silence', 'select'].includes(answer.kind) || !book.leaves(b, turn, answer) ||
      turn.control || turn.mixed || turn.amendment_state || turns.check().paused_by || l.space(b.space_id).state !== 'active' ||
      l.preferences?.guard(b.platform)?.stopped || (b.user_session && book.current(b)?.access !== 'granted') || book.handovers.asked(id)) return
  const read = readHandover(answer.handover)
  const works = 'ok' in read ? [] : book.handovers.inHand(b, answer)
  if ('ok' in read || !works.length) return
  const p = instructions(l.language), wire = randomUUID()
  const data = { missing: read.missing, in_hand: works.slice(0, 8).map((w: any) => book.handovers.brief(w, b.member_id)) }
  const prompt = [p.handing, p.replyLanguage, JSON.stringify({ attempt: id, kind: answer.kind, reply: '' }), p.body + JSON.stringify(data)].join('\n')
  const hash = digest(prompt)
  return atomic(l.db, () => {
    l.db.prepare('UPDATE native_turns SET prompt_hash=? WHERE attempt_id=?').run(hash, id)
    if (answer.kind !== 'select') turns.keep(id, answer, turn.amendments)
    record(l.db, b.space_id, 'session.handover', id, { wire, projection_hash: hash, missing: read.missing.map(m => m.split(':')[0]) })
    return { prompt, wire, hash }
  })
}
