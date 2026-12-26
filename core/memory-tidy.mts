import type { DatabaseSync } from 'node:sqlite'
import { operator } from '../group/state.mjs'
import { digest, now, record } from './storage.mts'

/** What a member is handed besides its own turn: something the user said earlier that nobody has gone through yet. */
export interface TidyItem { id: string; said: string; said_at: string; cut?: true; again?: true }
interface Row { space_id: string; message_id: string; job_key: string; state: string; reason: string | null; offered: number; attempt_id: string | null; short: string | null }
interface Said { rowid: number; body: string; created_at: string }

/** So much at a time, on top of what the turn is about. The rest waits for the next one. */
const ITEMS = 6, CHARS = 1500, LONGEST = 900
/** Offered this often to somebody who answered and left it out, it is put aside with the reason. */
const OFFERS = 3
const UNDER_WAY = "('submitted','running','unknown_outcome')"
const flat = (value: string) => value.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()

/**
 * The other half of the organizer. It opens the windows the organizer queued, keeps only what the user said in them, and
 * hands that along with the answer a member owes anyway. No turn is started for it. A member writes the point down with
 * the words that prove it, or says there is nothing to keep; anything left out is offered again.
 */
export class MemoryTidy {
  readonly memory: any
  readonly db: DatabaseSync
  constructor(memory: any) {
    this.memory = memory
    this.db = memory.db
    this.db.exec(`CREATE TABLE IF NOT EXISTS memory_org_items(
      space_id TEXT NOT NULL, message_id TEXT NOT NULL, job_key TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('queued','kept','skipped','held')), reason TEXT,
      offered INTEGER NOT NULL DEFAULT 0, attempt_id TEXT, short TEXT, updated_at TEXT NOT NULL,
      PRIMARY KEY(space_id,message_id)) STRICT;
      CREATE INDEX IF NOT EXISTS memory_org_items_state ON memory_org_items(space_id,state);`)
  }

  #set(space: string, message: string, state: string, reason: string | null) {
    this.db.prepare('UPDATE memory_org_items SET state=?,reason=?,attempt_id=NULL,short=NULL,updated_at=? WHERE space_id=? AND message_id=?')
      .run(state, reason, now(), space, message)
  }
  #said(space: string, message: string) {
    return this.db.prepare(`SELECT rowid,body,created_at FROM messages m WHERE space_id=? AND message_id=? AND posted=1
      AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.space_id=m.space_id AND r.kind='message.withdrawn' AND r.subject_id=m.message_id)`)
      .get(space, message) as Said | undefined
  }
  /** Why nobody is asked about these words, or nothing. */
  #barred(space: string, message: string, body: string): string | null {
    const lock = this.memory.lockOf(space, message)
    if (lock) return lock === 'private' ? 'said_private' : 'taken_back'
    return this.memory.safe(body, 4000) ? null : 'looks_like_a_secret_or_too_long'
  }

  /** Every window waiting in this space, taken apart into the user's own messages. */
  #open(space: string) {
    const jobs = this.db.prepare(`SELECT rowid,* FROM memory_org_jobs j WHERE space_id=? AND state='queued' AND due_at<=?
      AND NOT EXISTS (SELECT 1 FROM memory_org_items i WHERE i.job_key=j.job_key) ORDER BY rowid`).all(space, now()) as any[]
    for (const job of jobs) {
      if (job.trigger !== 'quiet') {
        // What was delivered stands in the record of the work, with its evidence and its folder. A copy would only grow old.
        const known = this.db.prepare('SELECT 1 FROM work_items WHERE work_id=?').get(job.subject_id)
        this.#close(job.job_key, known ? 'settled' : 'held', known ? 'kept_in_work_doc' : 'work_is_gone')
        continue
      }
      const at = (id: string | null) => id === null ? undefined
        : (this.db.prepare('SELECT rowid FROM messages WHERE space_id=? AND message_id=?').get(space, id) as { rowid: number } | undefined)?.rowid
      const last = at(job.source_message_id)
      if (last === undefined) { this.#close(job.job_key, 'held', 'messages_are_gone'); continue }
      // Older windows do not say where they begin: right after the one before.
      const first = at(job.subject_id) ?? ((this.db.prepare(`SELECT max(m.rowid) AS n FROM memory_org_jobs j JOIN messages m
        ON m.space_id=j.space_id AND m.message_id=j.source_message_id WHERE j.space_id=? AND j.trigger='quiet' AND m.rowid<?`)
        .get(space, last) as { n: number | null }).n ?? 0) + 1
      const said = this.db.prepare(`SELECT message_id,body FROM messages WHERE space_id=? AND author_id=? AND posted=1
        AND rowid BETWEEN ? AND ? ORDER BY rowid`).all(space, operator, first, last) as { message_id: string; body: string }[]
      for (const { message_id: id, body } of said) {
        if (this.memory.l.schedules && !this.memory.l.schedules.userWrote(id)) continue
        if (!this.#said(space, id) || flat(body.replace(/@\S+/gu, '')).length < 6) continue
        const barred = this.#barred(space, id, body)
        const picked = this.db.prepare("SELECT 1 FROM work.cards WHERE space=? AND message=? AND attempt LIKE 'chosen:%'").get(space, id)
        this.db.prepare('INSERT OR IGNORE INTO memory_org_items(space_id,message_id,job_key,state,reason,updated_at) VALUES(?,?,?,?,?,?)')
          .run(space, id, job.job_key, barred ? 'held' : picked ? 'kept' : 'queued', barred ?? (picked ? 'picked_by_the_user' : null), now())
      }
      this.#settle(job.job_key)
    }
  }
  #close(job: string, state: string, reason: string | null) {
    this.db.prepare('UPDATE memory_org_jobs SET state=?,reason=? WHERE job_key=?').run(state, reason, job)
  }
  /** A window is done once nothing in it waits any more. */
  #settle(job: string) {
    const n = Object.fromEntries((this.db.prepare('SELECT state,count(*) AS n FROM memory_org_items WHERE job_key=? GROUP BY state').all(job) as
      { state: string; n: number }[]).map(row => [row.state, row.n]))
    if (n.queued) return
    this.#close(job, n.held ? 'held' : 'settled', n.held ? 'see_items' : Object.keys(n).length ? null : 'nothing_from_the_user')
  }

  /** Within the claiming transaction. `here` are the messages of the turn itself. */
  project(b: { space_id: string; member_id: string }, attempt: string, here: string[]): TidyItem[] {
    const space = b.space_id
    this.#open(space)
    const rows = this.db.prepare(`SELECT i.* FROM memory_org_items i JOIN messages m USING(space_id,message_id)
      WHERE i.space_id=? AND i.state='queued' AND (i.attempt_id IS NULL OR NOT EXISTS
        (SELECT 1 FROM native_turns t WHERE t.attempt_id=i.attempt_id AND t.state IN ${UNDER_WAY}))
      ORDER BY m.rowid`).all(space) as unknown as Row[]
    const out: TidyItem[] = []
    let left = CHARS
    for (const row of rows) {
      if (out.length >= ITEMS || left <= 0) break
      if (here.includes(row.message_id)) continue
      if (!this.memory.l.canRead(space, b.member_id, row.message_id)) {
        // Said before anybody who is here now had joined: it would wait for ever.
        const present = this.memory.l.dispatch?.members(space) as { member_id: string }[] | undefined
        if (present?.length && !present.some(m => this.memory.l.canRead(space, m.member_id, row.message_id))) {
          this.#set(space, row.message_id, 'held', 'nobody_here_can_read'); this.#settle(row.job_key)
        }
        continue
      }
      const said = this.#said(space, row.message_id)
      const barred = said ? this.#barred(space, row.message_id, said.body) : 'taken_back'
      if (!said || barred) { this.#set(space, row.message_id, 'held', barred); this.#settle(row.job_key); continue }
      const text = said.body.slice(0, LONGEST)
      if (out.length && text.length > left) break
      left -= text.length
      const id = 't' + (out.length + 1)
      this.db.prepare('UPDATE memory_org_items SET attempt_id=?,short=? WHERE space_id=? AND message_id=?').run(attempt, id, space, row.message_id)
      out.push({ id, said: text, said_at: said.created_at, ...(text.length < said.body.length ? { cut: true as const } : {}), ...(row.offered ? { again: true as const } : {}) })
    }
    return out
  }

  /** With the answer: what the member made of each. Nothing it says counts without words the user really used. */
  take(b: { space_id: string; member_id: string }, turn: { attempt_id: string }, given: unknown) {
    const rows = this.db.prepare("SELECT * FROM memory_org_items WHERE attempt_id=? AND state='queued' ORDER BY rowid").all(turn.attempt_id) as unknown as Row[]
    if (!rows.length) return
    const list = (Array.isArray(given) ? given : []).filter(x => x && typeof x === 'object').slice(0, 24) as any[]
    const count = { offered: rows.length, kept: 0, skipped: 0, again: 0, held: 0 }
    for (const row of rows) {
      const said = this.#said(row.space_id, row.message_id)
      const barred = said ? this.#barred(row.space_id, row.message_id, said.body) : 'taken_back'
      const mine = list.filter(x => x.id === row.short)
      if (!said || barred) { this.#set(row.space_id, row.message_id, 'held', barred); count.held += 1; this.#settle(row.job_key); continue }
      let wrote: string | null = null, wrong: string | null = null
      for (const note of mine.filter(x => x.text !== undefined).slice(0, 4)) {
        const outcome = this.memory.noteFrom(b, turn, { ...row, rowid: said.rowid, body: said.body, at: said.created_at }, note)
        if (outcome.ok) { wrote ??= outcome.reason; count.kept += 1 } else wrong ??= outcome.reason
      }
      if (wrote) this.#set(row.space_id, row.message_id, 'kept', wrote)
      else if (!wrong && mine.some(x => x.skip === true)) { this.#set(row.space_id, row.message_id, 'skipped', 'nothing_to_keep'); count.skipped += 1 }
      else {
        const offered = row.offered + 1, over = offered >= OFFERS
        this.db.prepare('UPDATE memory_org_items SET offered=?,state=?,reason=?,attempt_id=NULL,short=NULL,updated_at=? WHERE space_id=? AND message_id=?')
          .run(offered, over ? 'held' : 'queued', wrong ?? 'not_answered', now(), row.space_id, row.message_id)
        count[over ? 'held' : 'again'] += 1
      }
      this.#settle(row.job_key)
    }
    record(this.db, b.space_id, 'memory.tidied', turn.attempt_id, count)
  }
}

/** The words the member copied really are in the message; what stands between them does not matter. */
export function quoted(body: string, piece: unknown): boolean {
  if (typeof piece !== 'string') return false
  const all = flat(body), part = flat(piece)
  return part.length >= Math.min(3, all.length) && all.includes(part)
}
export const tidyKey = (space: string, message: string, text: string) => digest(JSON.stringify(['tidy', space, message, flat(text)]))
