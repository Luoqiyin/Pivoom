import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { operator } from '../group/state.mjs'
import { atomic, record } from './storage.mts'

// How members talk something over. Everyone asked answers first, by itself. If one of them says the question is one to
// talk over, they then get to read each other in full and answer those they differ with; whoever was named answers
// again. When nobody has anything new, one of them writes the one conclusion. What is said, to whom and whether to say
// anything stays theirs: this only decides when they are woken, so that they do not all talk at once or without end.

/** The most rounds before it is wrapped up as it stands, differences included. A guess; real talks have to set it. */
export const TALK_ROUNDS = 4
/** How long a round waits for someone who has not even started. */
const WAIT_START = 10 * 60_000
const CLOSERS = 2

type Phase = 'talking' | 'closing' | 'closed' | 'stopped'
type Row = { space_id: string; message_id: string; members: string; round: number; since: number; phase: Phase; due: number; closer: string | null; closing_message: string | null; tried: string; conclusion: string | null }
type Rows = { rowid: number; message_id: string; author_id: string; mentions: string }
type Delivery = { message_id: string; author_id: string; author_name?: string; wake: string | null; mode: string; batch: string | null }
interface Session { status: string; binding: { platform: string } }
interface Ledger {
  db: DatabaseSync
  schedules?: { writer(message: string): string | null }
  space(id: string): { state: string; kind?: string }
  preferences?: { guard(platform: string): { stopped: boolean } | undefined }
  team: { left(platform: string): number | null }
  dispatch: {
    get(space: string, member: string): Session | undefined
    changed(space: unknown, reason: string): void
    say(space: string, id: string, body: string, who: string, about: string | null): void
    route(space: string, id: string, mentions: string[], audience: string[]): void
  }
  talk?: Talk
}

/** What the user is shown while members talk something over. */
export interface TalkView { message_id: string; phase: 'talking' | 'closing'; round: number; members: string[]; waiting: string[]; closer: string | null }

const list = (json: string) => JSON.parse(json) as string[]

export class Talk {
  readonly l: Ledger
  readonly db: DatabaseSync
  constructor(ledger: Ledger) {
    this.l = ledger
    this.db = ledger.db
    this.db.exec(`CREATE TABLE IF NOT EXISTS talks(
      space_id TEXT NOT NULL, message_id TEXT NOT NULL, members TEXT NOT NULL, round INTEGER NOT NULL, since INTEGER NOT NULL,
      phase TEXT NOT NULL CHECK(phase IN ('talking','closing','closed','stopped')), due INTEGER NOT NULL,
      closer TEXT, closing_message TEXT, tried TEXT NOT NULL DEFAULT '[]', conclusion TEXT,
      PRIMARY KEY(space_id,message_id), FOREIGN KEY(space_id,message_id) REFERENCES messages
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_talk ON talks(space_id) WHERE phase IN ('talking','closing');
    CREATE INDEX IF NOT EXISTS talk_conclusion ON talks(space_id,conclusion) WHERE conclusion IS NOT NULL;`)
    ledger.talk = this
  }

  open(space: string) { return this.db.prepare("SELECT * FROM talks WHERE space_id=? AND phase IN ('talking','closing')").get(space) as Row | undefined }
  concluded(space: string, message: string) { return Boolean(this.db.prepare('SELECT 1 FROM talks WHERE space_id=? AND conclusion=?').get(space, message)) }

  /** Everyone woken by this message, those still waiting for the first look included. */
  #asked(space: string, message: string) {
    const look = this.db.prepare('SELECT leader,followers FROM first_looks WHERE space_id=? AND message_id=?').get(space, message) as { leader: string; followers: string } | undefined
    const woken = this.db.prepare('SELECT member_id FROM deliveries WHERE space_id=? AND message_id=? AND wake IS NOT NULL').all(space, message) as { member_id: string }[]
    return [...new Set([...woken.map((one) => one.member_id), ...(look ? [look.leader, ...list(look.followers)] : [])])]
  }
  #mayStart(space: string, message: string) {
    if (this.l.space(space).kind === 'direct' || this.open(space)) return null
    // A member's scheduled task may ask several to talk as well: talking decides nothing in the user's name.
    const asked = this.db.prepare('SELECT 1 FROM messages WHERE space_id=? AND message_id=? AND author_id=? AND posted=1').get(space, message, operator)
    if (!asked || this.db.prepare('SELECT 1 FROM talks WHERE space_id=? AND message_id=?').get(space, message)) return null
    const members = this.#asked(space, message)
    return members.length > 1 ? members : null
  }

  /** One of those asked holds that this is to be talked over. Called while its answer is being written down. */
  take(turn: { space_id: string; message_id: string; member_id: string }, answer: { discuss?: unknown }) {
    if (answer.discuss !== true) return
    const { space_id: space, message_id: message } = turn
    const members = this.#mayStart(space, message)
    if (!members?.includes(turn.member_id)) return
    const { since } = this.db.prepare('SELECT rowid since FROM messages WHERE space_id=? AND message_id=?').get(space, message) as { since: number }
    this.db.prepare("INSERT INTO talks(space_id,message_id,members,round,since,phase,due) VALUES(?,?,?,1,?,'talking',?)").run(space, message, JSON.stringify(members), since, Date.now() + WAIT_START)
    record(this.db, space, 'talk.started', message, { member_id: turn.member_id, members })
  }

  /** Those taking part are not woken by name one by one: each round goes out once everyone has spoken. Once it is being
   *  wrapped up there is no next round, so whoever is asked by id to do something is called at once. */
  targets(space: string, author: string, mentions: string[], byId = false) {
    const talk = this.open(space)
    if (byId && talk?.phase === 'closing') return mentions
    const members = talk ? list(talk.members) : []
    return members.includes(author) ? mentions.filter((id) => !members.includes(id)) : mentions
  }

  /** What the user says meanwhile, to nobody in particular, is for the talk: everyone hears it in the next round. */
  hears(space: string) { return this.open(space)?.phase === 'talking' }

  #able(space: string, member: string) {
    const session = this.l.dispatch.get(space, member)
    return Boolean(session && ['ready', 'busy', 'loading'].includes(session.status) && !this.l.preferences?.guard(session.binding.platform)?.stopped)
  }
  /** Members who still have something of this talk to answer. */
  #waiting(talk: Row) {
    const looking = this.db.prepare('SELECT 1 FROM first_looks WHERE space_id=? AND message_id=? AND outcome IS NULL').get(talk.space_id, talk.message_id)
    if (looking && talk.round === 1) return list(talk.members)
    const rows = this.db.prepare(`SELECT d.member_id,t.state FROM deliveries d JOIN messages m USING(space_id,message_id) LEFT JOIN native_turns t ON t.attempt_id=d.attempt_id
      WHERE d.space_id=? AND d.wake IS NOT NULL AND m.rowid>=(SELECT rowid FROM messages WHERE space_id=? AND message_id=?)
      AND (d.state='queued' OR t.state IN ('submitted','running'))`).all(talk.space_id, talk.space_id, talk.message_id) as { member_id: string; state: string | null }[]
    // By then others may already be at what they were asked to do next.
    const who = talk.phase === 'closing' ? [talk.closer!] : list(talk.members)
    return who.filter((member) => rows.some((row) => row.member_id === member &&
      (row.state === 'submitted' || row.state === 'running' || Date.now() < talk.due && this.#able(talk.space_id, member))))
  }

  /** When to look again although nothing happened. */
  next() {
    const rows = this.db.prepare("SELECT due FROM talks WHERE phase IN ('talking','closing') AND due>?").all(Date.now()) as { due: number }[]
    return Math.min(Infinity, ...rows.map((row) => row.due))
  }

  advance() {
    const talks = this.db.prepare("SELECT * FROM talks WHERE phase IN ('talking','closing')").all() as Row[]
    for (const talk of talks) {
      const space = this.l.space(talk.space_id)
      if (space.state === 'archived') { this.stop(talk.space_id); continue }
      if (space.state !== 'active' || this.#waiting(talk).length) continue
      atomic(this.db, () => {
        if (talk.phase === 'talking') this.#round(talk)
        else this.#closed(talk)
        this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(talk.space_id)
      })
      this.l.dispatch.changed(this.l.space(talk.space_id), 'native')
    }
  }

  #round(talk: Row) {
    const { space_id: space, message_id: message } = talk
    const members = list(talk.members)
    const said = (this.db.prepare('SELECT rowid,message_id,author_id,mentions FROM messages WHERE space_id=? AND rowid>? ORDER BY rowid').all(space, talk.since) as Rows[])
      // What a scheduled task posts meanwhile in a member's words is neither the user speaking nor an answer of that member.
      .filter((row) => row.author_id === operator ? !this.l.schedules?.writer(row.message_id) : members.includes(row.author_id))
    const spoke = new Set(said.map((row) => row.author_id))
    const heard = spoke.delete(operator)
    // One answer and nobody else with a word to add: it was no talk after all, and the answer stands by itself.
    if (talk.round === 1 && spoke.size < 2 && !heard) return this.#end(talk, 'closed')
    const named = new Set(said.flatMap((row) => list(row.mentions).filter((id) => id !== row.author_id)))
    const at = said.at(-1)?.rowid ?? talk.since
    const now = Date.now()
    const news = this.db.prepare(`UPDATE deliveries SET wake='talk',mode='full',batch=?,due_ms=? WHERE space_id=? AND member_id=? AND state='queued' AND wake IS NULL
      AND message_id IN (SELECT m.message_id FROM messages m WHERE m.space_id=? AND m.rowid>? AND m.author_id IN (SELECT value FROM json_each(?))
        AND NOT EXISTS (SELECT 1 FROM scheduled_message_sources s WHERE s.message_id=m.message_id AND s.written_by IS NOT NULL))`)
    let woken = 0
    if (talk.round < TALK_ROUNDS) for (const member of members) {
      if (!(heard || talk.round === 1 || named.has(member)) || !this.#able(space, member)) continue
      if (news.run('talk-' + randomUUID(), now, space, member, space, talk.since, JSON.stringify([operator, ...members])).changes) woken += 1
    }
    if (!woken) return this.#close(talk)
    this.db.prepare('UPDATE talks SET round=round+1,since=?,due=? WHERE space_id=? AND message_id=?').run(at, now + WAIT_START, space, message)
    record(this.db, space, 'talk.round', message, { round: talk.round + 1, woken })
  }

  /** The one with the most quota left writes the conclusion, and only one who spoke. */
  #close(talk: Row) {
    const { space_id: space, message_id: message } = talk
    const tried = list(talk.tried)
    const spoke = this.db.prepare('SELECT 1 FROM messages WHERE space_id=? AND author_id=? AND rowid>(SELECT rowid FROM messages WHERE space_id=? AND message_id=?)')
    const left = (member: string) => this.l.team.left(this.l.dispatch.get(space, member)?.binding.platform ?? '') ?? 0
    const closer = tried.length < CLOSERS ? list(talk.members).filter((id) => !tried.includes(id) && this.#able(space, id) && spoke.get(space, id, space, message)).sort((a, b) => left(b) - left(a))[0] : undefined
    if (!closer) return this.#end(talk, 'closed')
    const id = randomUUID()
    this.l.dispatch.say(space, id, 'talk.close', closer, message)
    for (const reader of [operator, ...this.#readers(space, message)]) this.db.prepare('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space, id, reader)
    this.db.prepare("UPDATE talks SET phase='closing',closer=?,closing_message=?,tried=?,due=? WHERE space_id=? AND message_id=?")
      .run(closer, id, JSON.stringify([...tried, closer]), Date.now() + WAIT_START, space, message)
    this.l.dispatch.route(space, id, [closer], [closer])
    record(this.db, space, 'talk.closing', message, { member_id: closer })
  }
  #readers(space: string, message: string) { return (this.db.prepare('SELECT member_id FROM readers WHERE space_id=? AND message_id=?').all(space, message) as { member_id: string }[]).map((row) => row.member_id) }

  #closed(talk: Row) {
    const turn = this.db.prepare(`SELECT t.reply_message_id id FROM deliveries d JOIN native_turns t ON t.attempt_id=d.attempt_id
      WHERE d.space_id=? AND d.message_id=? AND d.member_id=?`).get(talk.space_id, talk.closing_message, talk.closer) as { id: string | null } | undefined
    if (!turn?.id) {
      // It never began, or ended without a word. What it was asked is taken back before another is asked.
      this.db.prepare("UPDATE deliveries SET wake=NULL,batch=NULL,due_ms=NULL WHERE space_id=? AND message_id=? AND state='queued'").run(talk.space_id, talk.closing_message)
      return this.#close(talk)
    }
    this.db.prepare('UPDATE talks SET conclusion=? WHERE space_id=? AND message_id=?').run(turn.id, talk.space_id, talk.message_id)
    this.#end(talk, 'closed')
  }
  #end(talk: Row, phase: 'closed' | 'stopped') {
    this.db.prepare('UPDATE talks SET phase=? WHERE space_id=? AND message_id=?').run(phase, talk.space_id, talk.message_id)
    record(this.db, talk.space_id, 'talk.' + phase, talk.message_id, { round: talk.round })
  }

  /** The user has heard enough. Whoever is speaking finishes; nobody else is woken. */
  stop(space: string) {
    const talk = this.open(space)
    if (!talk) return false
    atomic(this.db, () => {
      this.db.prepare("UPDATE deliveries SET wake=NULL,batch=NULL,due_ms=NULL,mode='summary' WHERE space_id=? AND state='queued' AND (wake='talk' OR message_id=?)").run(space, talk.closing_message ?? '')
      this.#end(talk, 'stopped')
      this.db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(space)
    })
    return true
  }

  view(space: string): TalkView | null {
    const talk = this.open(space)
    return talk ? { message_id: talk.message_id, phase: talk.phase as 'talking', round: talk.round, members: list(talk.members), waiting: this.#waiting(talk), closer: talk.closer } : null
  }

  /** A member that starts late still answers for itself first: what the others said waits for the next round. From then
   * on it reads them in full, not one line of each. */
  rows(space: string, member: string, rows: Delivery[]) {
    const talk = this.open(space)
    if (!talk || !list(talk.members).includes(member)) return rows
    const peers = list(talk.members)
    if (talk.round === 1 && rows.some((row) => row.message_id === talk.message_id)) return rows.filter((row) => row.wake || !peers.includes(row.author_id))
    for (const row of rows) if (peers.includes(row.author_id)) row.mode = 'full'
    return rows
  }

  /** What a member is told about the talk it is woken for. */
  project(space: string, member: string, rows: Delivery[]) {
    const focus = rows.find((row) => row.wake)
    if (!focus) return {}
    const talk = this.open(space)
    if (!talk) return this.#mayStart(space, focus.message_id) ? { discussion: { phase: 'ask' } } : {}
    if (!list(talk.members).includes(member)) return {}
    const phase = rows.some((row) => row.message_id === talk.closing_message) ? 'close' : rows.some((row) => row.wake === 'talk') ? 'respond' : null
    if (!phase) return {}
    const { body } = this.db.prepare('SELECT body FROM messages WHERE space_id=? AND message_id=?').get(space, talk.message_id) as { body: string }
    return { discussion: { phase, question: body.slice(0, 2000), members: list(talk.members) } }
  }
}
