import { createHash, randomUUID } from 'node:crypto'
import { operator } from '../group/state.mjs'
import { atomic, CoreError, validId } from './storage.mts'

// Scheduled work is stored in the same database as the messages it creates.
// A run owns a stable client_request_id, so replay after a crash is deduplicated
// by Ledger.submit rather than merely hidden in this process's memory.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS scheduled_tasks (
  schedule_id TEXT PRIMARY KEY,
  client_request_id TEXT NOT NULL UNIQUE,
  fingerprint TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  space_id TEXT NOT NULL,
  member_ids TEXT NOT NULL CHECK(json_valid(member_ids)),
  timezone TEXT NOT NULL,
  local_time TEXT,
  mode TEXT NOT NULL CHECK(mode IN ('daily','once')),
  at_ms INTEGER,
  generation INTEGER NOT NULL DEFAULT 1 CHECK(generation >= 1),
  days TEXT CHECK(days IS NULL OR json_valid(days)),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  next_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_result TEXT,
  last_error TEXT,
  last_at INTEGER,
  last_message_id TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS scheduled_runs (
  schedule_id TEXT NOT NULL,
  scheduled_for INTEGER NOT NULL,
  request_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK(state IN ('claimed','delivered','missed','failed','unsure')),
  skipped INTEGER NOT NULL DEFAULT 0 CHECK(skipped >= 0),
  late INTEGER NOT NULL DEFAULT 0 CHECK(late IN (0,1)),
  attempts INTEGER NOT NULL DEFAULT 1 CHECK(attempts >= 1),
  settled INTEGER NOT NULL DEFAULT 0 CHECK(settled IN (0,1)),
  attempted_at INTEGER NOT NULL,
  delivered_at INTEGER,
  message_id TEXT,
  error TEXT,
  PRIMARY KEY(schedule_id, scheduled_for)
) STRICT;
CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(enabled,next_at);
-- Provenance deliberately outlives deletion of the task and its runs.
CREATE TABLE IF NOT EXISTS scheduled_message_sources (
  message_id TEXT PRIMARY KEY,
  schedule_id TEXT NOT NULL,
  title TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  sent_at INTEGER NOT NULL,
  late INTEGER NOT NULL CHECK(late IN (0,1)),
  skipped INTEGER NOT NULL DEFAULT 0
) STRICT;
`

const MAX_LATE = 12 * 60 * 60 * 1000

const invalid = (field: any) => {
  const error = new CoreError('invalid_input', 400)
  ;(error as any).field = field
  return error
}
const iso = (ms: any): string | null => ms === null || ms === undefined ? null : new Date(ms).toISOString()
const isPlain = (value: unknown): value is Record<string, any> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

function zoneParts(ms: number, timezone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(ms))
  const value = Object.fromEntries(parts.map((part) => [part.type, part.value]))
  return { year: Number(value.year), month: Number(value.month), day: Number(value.day),
    hour: Number(value.hour), minute: Number(value.minute), second: Number(value.second) }
}

// Convert a wall-clock time in an IANA zone to UTC. The iteration accounts for
// the zone's offset at the target; a nonexistent spring-forward time is rejected.
function wallToUtc(year: number, month: number, day: number, hour: number, minute: number, timezone: string): number | null {
  const target = Date.UTC(year, month - 1, day, hour, minute)
  let guess = target
  for (let i = 0; i < 4; i += 1) {
    const p = zoneParts(guess, timezone)
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
    const delta = target - (shown - ((guess % 1000) + 1000) % 1000)
    if (delta === 0) return guess
    guess += delta
  }
  const check = zoneParts(guess, timezone)
  return check.year === year && check.month === month && check.day === day &&
    check.hour === hour && check.minute === minute ? guess : null
}

function allowedDays(row: any): number[] | null {
  if (!row.days) return null
  return Array.isArray(row.days) ? row.days : JSON.parse(row.days)
}

function dailyAfter(row: any, after: number): number {
  const [hour, minute] = row.local_time.split(':').map(Number)
  const today = zoneParts(after, row.timezone)
  const days = allowedDays(row)
  for (let offset = 0; offset <= 8; offset += 1) {
    const day = new Date(Date.UTC(today.year, today.month - 1, today.day + offset))
    const weekday = day.getUTCDay() === 0 ? 7 : day.getUTCDay()
    if (days && !days.includes(weekday)) continue
    const at = wallToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hour, minute, row.timezone)
    if (at !== null && at > after) return at
  }
  // A normal daily wall time always exists within eight civil days. Reaching
  // here means the stored zone/rules cannot be interpreted safely.
  throw new CoreError('schedule_time_unrepresentable', 422)
}

function nextAfter(row: any, after: number): number | null {
  if (row.mode === 'once') return null
  return dailyAfter(row, after)
}

function validatedTimezone(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 80) throw invalid('timezone')
  try { new Intl.DateTimeFormat('en-US', { timeZone: value }) } catch { throw invalid('timezone') }
  return value
}

// The words are in the room, but not one of the people it named was called.
const UNHEARD = 'unheard'

export class ScheduledTasks {
  ledger: any
  db: any
  clock: () => number
  leaseMs: number
  /** Brings a room's people in before a task speaks there, and tells whether anyone was called. The host sets it. */
  reach: { connect(space: string): void; heard(messageId: string): boolean } | null = null

  constructor(ledger: any, { clock = Date.now, leaseMs = 30_000 }: { clock?: () => number; leaseMs?: number } = {}) {
    if (!ledger?.db) throw new TypeError('ledger.db is required')
    if (typeof clock !== 'function' || !Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError('invalid scheduler clock/lease')
    this.ledger = ledger
    this.db = ledger.db
    this.clock = clock
    this.leaseMs = leaseMs
    this.db.exec(SCHEMA)
    // Who made it and who last wrote its words. Empty means the user, as in every task from before members could.
    for (const [table, columns] of [['scheduled_tasks', ['made_by', 'written_by', 'stopped_by']], ['scheduled_message_sources', ['made_by', 'written_by']]]) {
      const has = this.db.prepare(`PRAGMA table_info(${table})`).all().map((column: any) => column.name)
      for (const name of columns) if (!has.includes(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} TEXT`)
    }
    this.ledger.schedules = this
  }

  now() { return this.clock() }

  #row(id: any): any { return this.db.prepare('SELECT * FROM scheduled_tasks WHERE schedule_id=?').get(id) }
  #cast(row: any): any {
    if (!row) return null
    return { ...row, member_ids: Array.isArray(row.member_ids) ? row.member_ids : JSON.parse(row.member_ids),
      days: row.days ? Array.isArray(row.days) ? row.days : JSON.parse(row.days) : null }
  }

  view(raw: any): any {
    const row = this.#cast(raw)
    if (!row) return null
    const completed = row.mode === 'once' && row.last_result === 'delivered'
    const run = this.db.prepare("SELECT * FROM scheduled_runs WHERE schedule_id=? AND state<>'claimed' ORDER BY scheduled_for DESC LIMIT 1").get(row.schedule_id)
    const states = { delivered: 'sent', missed: 'missed', failed: 'failed', unsure: 'unsure' }
    return {
      schedule_id: row.schedule_id, title: row.title, body: row.body, space_id: row.space_id,
      member_ids: row.member_ids, timezone: row.timezone, local_time: row.local_time, mode: row.mode, days: row.days, generation: row.generation,
      at: iso(row.at_ms), enabled: Boolean(row.enabled), completed,
      next_run_at: iso(row.next_at), last_run_at: iso(row.last_at), last_result: row.last_result,
      last_error: row.last_error, last_message_id: row.last_message_id,
      last: run ? { due_at: iso(run.scheduled_for), sent_at: iso(run.delivered_at), late: Boolean(run.late),
        state: run.state === 'delivered' && run.error === UNHEARD ? UNHEARD : (states as any)[run.state] ?? run.state, message_id: run.message_id ?? null, reason: run.error ?? null, skipped: run.skipped, settled: Boolean(run.settled) } : null,
      made_by: row.made_by ?? null, written_by: row.written_by ?? null, stopped_by_user: !row.enabled && row.stopped_by === operator,
      created_at: iso(row.created_at), updated_at: iso(row.updated_at),
    }
  }

  /** Provenance for any message produced by a schedule, including after its task was deleted. */
  source(messageId: any): any {
    const row = this.db.prepare('SELECT * FROM scheduled_message_sources WHERE message_id=?').get(messageId)
    return row ? { kind: 'scheduled', schedule_id: row.schedule_id, title: row.title, due_at: iso(row.due_at),
      sent_at: iso(row.sent_at), late: Boolean(row.late), catch_up: row.skipped > 0, skipped: row.skipped,
      made_by: row.made_by ?? null, written_by: row.written_by ?? null } : null
  }

  /** The member whose words a message carries although it went out in the user's name. Null for the user's own. */
  writer(messageId: any): string | null {
    return this.db.prepare('SELECT written_by FROM scheduled_message_sources WHERE message_id=?').get(messageId)?.written_by ?? null
  }

  /** Notes whose words a message carries, in the transaction that writes it. Says whether they are a member's. */
  mark(messageId: any, requestId: any): boolean {
    const run = this.db.prepare('SELECT r.*,t.title,t.made_by,t.written_by FROM scheduled_runs r JOIN scheduled_tasks t USING(schedule_id) WHERE r.request_id=?').get(requestId)
    if (!run) return false
    this.#note(messageId, run, this.now())
    return run.written_by !== null
  }

  #note(messageId: any, run: any, now: any): void {
    this.db.prepare(`INSERT OR REPLACE INTO scheduled_message_sources
      (message_id,schedule_id,title,due_at,sent_at,late,skipped,made_by,written_by) VALUES (?,?,?,?,?,?,?,?,?)`).run(messageId, run.schedule_id, run.title,
      run.scheduled_for, now, run.late ? 1 : 0, run.skipped, run.made_by ?? null, run.written_by ?? null)
  }

  /** Whether this message is really the user's own words, not a member's words sent under the user's name by a task. */
  userWrote(messageId: any): boolean {
    const row = this.db.prepare('SELECT author_id FROM messages WHERE message_id=?').get(messageId)
    return row?.author_id === operator && !this.writer(messageId)
  }

  /** How that message is signed for members: by the one who wrote it, never by the user. */
  author(messageId: any): string | null {
    const id = this.writer(messageId)
    return id && (this.db.prepare('SELECT display_name FROM members WHERE member_id=?').get(id)?.display_name ?? id)
  }

  /** Unsure sends are operator decisions, never automatic retries. So is the last one that nobody got. */
  attention() {
    return this.db.prepare(`SELECT r.*,t.title,t.space_id FROM scheduled_runs r JOIN scheduled_tasks t USING(schedule_id)
      WHERE r.settled=0 AND (r.state='unsure' OR r.state='delivered' AND r.error='${UNHEARD}'
        AND NOT EXISTS(SELECT 1 FROM scheduled_runs l WHERE l.schedule_id=r.schedule_id AND l.scheduled_for>r.scheduled_for)) ORDER BY r.scheduled_for DESC`).all().map((run: any) => ({ item_id: run.schedule_id, kind: 'problem',
      reason: run.state === 'unsure' ? 'schedule_unsure' : 'schedule_unheard', space_id: run.space_id, title: run.title, message_id: null, created_at: iso(run.sent_at ?? run.attempted_at),
      scheduled_for: iso(run.scheduled_for), detail: run.error }))
  }

  list() {
    return this.db.prepare('SELECT * FROM scheduled_tasks ORDER BY created_at,schedule_id').all().map((row: any) => this.view(row))
  }

  get(id: any): any {
    if (!validId(id)) throw invalid('schedule_id')
    const view = this.view(this.#row(id))
    if (!view) throw new CoreError('not_found', 404)
    return view
  }

  create(input: any, by: any = operator): any {
    if (!isPlain(input)) throw invalid('schedule')
    const allowed = ['client_request_id', 'title', 'body', 'space_id', 'member_ids', 'timezone', 'local_time', 'mode', 'at', 'days']
    if (Object.keys(input).some((key) => !allowed.includes(key))) throw invalid('schedule')
    if (!validId(input.client_request_id)) throw invalid('client_request_id')
    if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 120) throw invalid('title')
    if (typeof input.body !== 'string' || !input.body.trim() || input.body.length > 3800) throw invalid('body')
    if (!validId(input.space_id)) throw invalid('space_id')
    const members = input.member_ids ?? []
    if (!Array.isArray(members) || members.length > 100 || !members.every(validId) || new Set(members).size !== members.length) throw invalid('member_ids')
    if (members.includes('operator')) throw invalid('member_ids')
    const timezone = validatedTimezone(input.timezone ?? 'Asia/Shanghai')
    const mode = input.mode ?? 'daily'
    if (!['daily', 'once'].includes(mode)) throw invalid('mode')
    let at = null, local = null, days = null
    if (mode === 'daily') {
      if (typeof input.local_time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.local_time)) throw invalid('local_time')
      if (input.at !== undefined) throw invalid('at')
      local = input.local_time
      if (input.days !== undefined) {
        if (!Array.isArray(input.days) || input.days.length < 1 || input.days.length > 7 ||
            !input.days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7) || new Set(input.days).size !== input.days.length) throw invalid('days')
        days = [...input.days].sort((a, b) => a - b)
      }
    } else {
      if (input.local_time !== undefined) throw invalid('local_time')
      if (input.days !== undefined) throw invalid('days')
      at = typeof input.at === 'number' ? input.at : typeof input.at === 'string' ? Date.parse(input.at) : NaN
      if (!Number.isSafeInteger(at)) throw invalid('at')
    }
    const now = this.now()
    if (mode === 'once' && at! <= now) throw invalid('at')
    const normalized = { title: input.title.trim(), body: input.body, space_id: input.space_id, member_ids: members,
      timezone, local_time: local, mode, at, days }
    const fingerprint = createHash('sha256').update(JSON.stringify(normalized)).digest('hex')
    return atomic(this.db, () => {
      const prior = this.db.prepare('SELECT * FROM scheduled_tasks WHERE client_request_id=?').get(input.client_request_id)
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new CoreError('request_conflict', 409)
        return { schedule: this.view(prior), deduplicated: true }
      }
      // This is the same access check the normal user message endpoint uses:
      // an archived or unknown place fails now, not silently on the first tick.
      this.ledger.space(input.space_id, true)
      for (const member of members) {
        const known = this.db.prepare('SELECT 1 FROM members WHERE member_id=?').get(member)
        const allowed = this.ledger.places?.open(input.space_id, member) !== false && !!(input.space_id === 'lobby' || this.db.prepare('SELECT 1 FROM grants WHERE space_id=? AND member_id=? AND can_read=1').get(input.space_id, member))
        if (!known || !allowed) throw invalid('member_ids')
      }
      const row = { schedule_id: randomUUID(), client_request_id: input.client_request_id, fingerprint, ...normalized,
        generation: 1,
        at_ms: at, enabled: 1, next_at: mode === 'once' ? at : dailyAfter(normalized, now),
        created_at: now, updated_at: now, last_result: null, last_error: null, last_at: null, last_message_id: null }
      const author = by === operator ? null : by
      this.db.prepare(`INSERT INTO scheduled_tasks
        (schedule_id,client_request_id,fingerprint,title,body,space_id,member_ids,timezone,local_time,mode,at_ms,days,generation,enabled,next_at,created_at,updated_at,last_result,last_error,last_at,last_message_id,made_by,written_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(row.schedule_id, row.client_request_id, row.fingerprint,
        row.title, row.body, row.space_id, JSON.stringify(row.member_ids), row.timezone, row.local_time, row.mode,
        row.at_ms, row.days ? JSON.stringify(row.days) : null, row.generation, row.enabled, row.next_at, row.created_at, row.updated_at, null, null, null, null, author, author)
      return { schedule: this.get(row.schedule_id), deduplicated: false }
    })
  }

  control(action: any, input: any, by: any = operator): any {
    if (!isPlain(input) || !validId(input.schedule_id)) throw invalid('schedule_id')
    if (!['pause', 'resume', 'remove', 'retry', 'settle', 'update', 'run_now'].includes(action)) throw invalid('action')
    const now = this.now()
    return atomic(this.db, () => {
      const row = this.#cast(this.#row(input.schedule_id))
      if (!row) throw new CoreError('not_found', 404)
      if (!Number.isSafeInteger(input.generation) || input.generation !== row.generation) throw new CoreError('stale_generation', 409)
      if (action === 'remove') {
        this.db.prepare('DELETE FROM scheduled_tasks WHERE schedule_id=?').run(row.schedule_id)
        return { removed: true, schedule_id: row.schedule_id }
      }
      if (action === 'pause') {
        if (row.enabled) this.db.prepare("UPDATE scheduled_tasks SET enabled=0,next_at=NULL,stopped_by=?,generation=generation+1,updated_at=? WHERE schedule_id=?").run(by, now, row.schedule_id)
      } else if (action === 'resume') {
        if (row.mode === 'once' && row.last_result === 'delivered') throw new CoreError('schedule_completed', 409)
        if (!row.enabled) {
          const next = row.mode === 'once' ? row.at_ms : dailyAfter(row, now)
          if (next <= now) throw invalid('at')
          this.db.prepare('UPDATE scheduled_tasks SET enabled=1,next_at=?,stopped_by=NULL,generation=generation+1,updated_at=? WHERE schedule_id=?').run(next, now, row.schedule_id)
        }
      } else if (action === 'retry') {
        if (!Number.isSafeInteger(input.scheduled_for)) throw invalid('scheduled_for')
        const done = this.db.prepare("UPDATE scheduled_runs SET state='claimed',attempted_at=0,settled=0,error=NULL WHERE schedule_id=? AND scheduled_for=? AND state='unsure'").run(row.schedule_id, input.scheduled_for)
        if (!done.changes) throw new CoreError('schedule_run_not_retryable', 409)
        this.db.prepare("UPDATE scheduled_tasks SET last_result='delivering',last_error=NULL,updated_at=? WHERE schedule_id=?").run(now, row.schedule_id)
      } else if (action === 'settle') {
        // The operator has seen it and wants nothing sent. The result stays unsure: nobody learned more about it.
        if (!Number.isSafeInteger(input.scheduled_for)) throw invalid('scheduled_for')
        const done = this.db.prepare("UPDATE scheduled_runs SET settled=1 WHERE schedule_id=? AND scheduled_for=? AND (state='unsure' OR state='delivered' AND error=?)").run(row.schedule_id, input.scheduled_for, UNHEARD)
        if (!done.changes) throw new CoreError('schedule_run_not_retryable', 409)
      } else if (action === 'run_now') {
        if (this.db.prepare('SELECT 1 FROM scheduled_runs WHERE schedule_id=? AND scheduled_for=?').get(row.schedule_id, now)) throw new CoreError('schedule_run_exists', 409)
        this.db.prepare(`INSERT INTO scheduled_runs
          (schedule_id,scheduled_for,request_id,state,skipped,late,attempts,attempted_at,delivered_at,message_id,error)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(row.schedule_id, now, randomUUID(), 'claimed', 0, 0, 1, 0, null, null, null)
        this.db.prepare("UPDATE scheduled_tasks SET last_result='delivering',last_error=NULL,last_at=?,updated_at=? WHERE schedule_id=?").run(now, now, row.schedule_id)
      } else if (action === 'update') {
        const editable = ['title', 'body', 'space_id', 'member_ids', 'timezone', 'local_time', 'days', 'at']
        if (!Object.keys(input).some((key) => editable.includes(key)) || Object.keys(input).some((key) => !['schedule_id', 'generation', ...editable].includes(key))) throw invalid('update')
        const next = { ...row }
        if ('title' in input) {
          if (typeof input.title !== 'string' || !input.title.trim() || input.title.trim().length > 120) throw invalid('title')
          next.title = input.title.trim()
        }
        if ('body' in input) {
          if (typeof input.body !== 'string' || !input.body.trim() || input.body.length > 3800) throw invalid('body')
          next.body = input.body
        }
        if ('space_id' in input) {
          if (!validId(input.space_id)) throw invalid('space_id')
          next.space_id = input.space_id
        }
        if ('member_ids' in input) {
          if (!Array.isArray(input.member_ids) || input.member_ids.length > 100 || !input.member_ids.every(validId) || new Set(input.member_ids).size !== input.member_ids.length || input.member_ids.includes('operator')) throw invalid('member_ids')
          next.member_ids = input.member_ids
        }
        if ('timezone' in input) next.timezone = validatedTimezone(input.timezone)
        if (row.mode === 'once') {
          if (['local_time', 'days'].some((key) => key in input)) throw invalid(row.mode === 'once' ? 'at' : 'local_time')
          if ('at' in input) {
            const at = typeof input.at === 'number' ? input.at : typeof input.at === 'string' ? Date.parse(input.at) : NaN
            if (!Number.isSafeInteger(at) || at <= now) throw invalid('at')
            next.at = at
            next.at_ms = at
          }
        } else {
          if ('at' in input) throw invalid('at')
          if ('local_time' in input) {
            if (typeof input.local_time !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.local_time)) throw invalid('local_time')
            next.local_time = input.local_time
          }
          if ('days' in input) {
            if (input.days === null) next.days = null
            else {
              if (!Array.isArray(input.days) || input.days.length < 1 || input.days.length > 7 || !input.days.every((day) => Number.isInteger(day) && day >= 1 && day <= 7) || new Set(input.days).size !== input.days.length) throw invalid('days')
              next.days = [...input.days].sort((a, b) => a - b)
            }
          }
        }
        this.ledger.space(next.space_id, true)
        for (const member of next.member_ids) {
          const known = this.db.prepare('SELECT 1 FROM members WHERE member_id=?').get(member)
          const allowed = this.ledger.places?.open(next.space_id, member) !== false && !!(next.space_id === 'lobby' || this.db.prepare('SELECT 1 FROM grants WHERE space_id=? AND member_id=? AND can_read=1').get(next.space_id, member))
          if (!known || !allowed) throw invalid('member_ids')
        }
        // One that is off stays off, and shows no time it will not keep.
        const due = !row.enabled ? null : next.mode === 'once' ? next.at_ms : dailyAfter(next, now)
        const wrote = next.title === row.title && next.body.trim() === row.body.trim() ? row.written_by ?? null : by === operator ? null : by
        this.db.prepare(`UPDATE scheduled_tasks SET title=?,body=?,space_id=?,member_ids=?,timezone=?,local_time=?,days=?,at_ms=?,next_at=?,written_by=?,generation=generation+1,updated_at=? WHERE schedule_id=?`)
          .run(next.title, next.body, next.space_id, JSON.stringify(next.member_ids), next.timezone, next.local_time,
            next.days ? JSON.stringify(next.days) : null, next.at_ms, due, wrote, now, row.schedule_id)
      }
      return { schedule: this.get(row.schedule_id) }
    })
  }

  // Persist the right to deliver before doing it. The same scheduled instant
  // can never have two run rows. An expired claim is retried with its original
  // request_id, which the ledger deduplicates if the earlier attempt committed.
  claimDue(now = this.now()) {
    if (!Number.isFinite(now)) throw new TypeError('now must be epoch milliseconds')
    return atomic(this.db, () => {
      const claims = []
      const due = this.db.prepare('SELECT * FROM scheduled_tasks WHERE enabled=1 AND next_at IS NOT NULL AND next_at<=? ORDER BY next_at,schedule_id').all(now)
      for (const row of due) {
        let scheduledFor = row.next_at, next = nextAfter(row, scheduledFor), skipped = 0
        while (next !== null && next <= now && skipped < 100_000) {
          scheduledFor = next
          next = nextAfter(row, next)
          skipped += 1
        }
        const lateness = now - scheduledFor
        if (lateness > MAX_LATE) {
          this.db.prepare(`INSERT INTO scheduled_runs
            (schedule_id,scheduled_for,request_id,state,skipped,late,attempts,attempted_at,delivered_at,message_id,error)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(row.schedule_id, scheduledFor, randomUUID(), 'missed', skipped, 0, 1, now, null, null, 'expired_over_12h')
          this.db.prepare(`UPDATE scheduled_tasks SET next_at=?,enabled=CASE WHEN ? IS NULL THEN 0 ELSE enabled END,
            last_at=?,last_result='missed',last_error='expired_over_12h',last_message_id=NULL,updated_at=? WHERE schedule_id=?`).run(next, next, now, now, row.schedule_id)
          continue
        }
        const requestId = randomUUID()
        const late = lateness > 60_000 ? 1 : 0
        this.db.prepare(`INSERT INTO scheduled_runs
          (schedule_id,scheduled_for,request_id,state,skipped,late,attempts,attempted_at,delivered_at,message_id,error)
          VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(row.schedule_id, scheduledFor, requestId, 'claimed', skipped, late, 1, now, null, null, null)
        this.db.prepare(`UPDATE scheduled_tasks SET next_at=?,enabled=CASE WHEN ? IS NULL THEN 0 ELSE enabled END,
          last_at=?,last_result='delivering',last_error=NULL,updated_at=? WHERE schedule_id=?`).run(next, next, now, now, row.schedule_id)
        claims.push({ schedule_id: row.schedule_id, scheduled_for: scheduledFor, request_id: requestId, skipped, attempts: 1, late: Boolean(late),
          title: row.title, body: row.body, space_id: row.space_id, member_ids: JSON.parse(row.member_ids), made_by: row.made_by, written_by: row.written_by })
      }
      const expired = this.db.prepare(`SELECT r.*,t.title,t.body,t.space_id,t.member_ids,t.made_by,t.written_by FROM scheduled_runs r
        JOIN scheduled_tasks t USING(schedule_id) WHERE r.state='claimed' AND r.attempted_at<=? ORDER BY r.scheduled_for`).all(now - this.leaseMs)
      for (const run of expired) {
        const lateness = now - run.scheduled_for
        // Cut off after the claim and only found again much later: the twelve hours count here as well. It may have
        // gone out before the cut, so it is unsure, not missed. attempted_at 0 is the operator's own request.
        if (run.attempted_at > 0 && lateness > MAX_LATE) {
          this.db.prepare("UPDATE scheduled_runs SET state='unsure',error='expired_over_12h' WHERE schedule_id=? AND scheduled_for=?").run(run.schedule_id, run.scheduled_for)
          this.db.prepare("UPDATE scheduled_tasks SET last_result='unsure',last_error='expired_over_12h',updated_at=? WHERE schedule_id=?").run(now, run.schedule_id)
          continue
        }
        run.late = run.late || lateness > 60_000 ? 1 : 0
        const attempts = run.attempts + 1
        this.db.prepare('UPDATE scheduled_runs SET attempts=?,attempted_at=?,late=? WHERE schedule_id=? AND scheduled_for=?').run(attempts, now, run.late, run.schedule_id, run.scheduled_for)
        this.db.prepare("UPDATE scheduled_tasks SET last_result='delivering',last_error=NULL,updated_at=? WHERE schedule_id=?").run(now, run.schedule_id)
        claims.push({ schedule_id: run.schedule_id, scheduled_for: run.scheduled_for, request_id: run.request_id, skipped: run.skipped, late: Boolean(run.late),
          attempts, title: run.title, body: run.body, space_id: run.space_id, member_ids: JSON.parse(run.member_ids), made_by: run.made_by, written_by: run.written_by })
      }
      return claims
    })
  }

  delivered(claim: any, messageId: any, now: any = this.now(), heard = true): void {
    const error = heard ? null : UNHEARD
    atomic(this.db, () => {
      const result = this.db.prepare("UPDATE scheduled_runs SET state='delivered',delivered_at=?,message_id=?,error=? WHERE schedule_id=? AND scheduled_for=? AND state='claimed'").run(now, messageId, error, claim.schedule_id, claim.scheduled_for)
      if (!result.changes) return
      this.#note(messageId, claim, now)
      this.db.prepare("UPDATE scheduled_tasks SET last_result='delivered',last_error=?,last_message_id=?,last_at=?,updated_at=? WHERE schedule_id=?").run(error, messageId, now, now, claim.schedule_id)
    })
  }

  // 4xx validation/availability errors are definite rejections from the
  // ordinary message path. Anything else may have happened around commit.
  failedOrUnsure(claim: any, error: any, now: any = this.now()): string {
    const text = String(error?.code ?? error?.message ?? error ?? 'unknown').slice(0, 180)
    const definiteCodes = new Set(['space_archived', 'not_found', 'invalid_input', 'not_connected', 'message_withdrawn', 'request_conflict'])
    const definite = definiteCodes.has(error?.message) || definiteCodes.has(error?.code) ||
      error instanceof CoreError && error.status >= 400 && error.status < 500
    const state = definite ? 'failed' : 'unsure'
    atomic(this.db, () => {
      const result = this.db.prepare("UPDATE scheduled_runs SET state=?,error=? WHERE schedule_id=? AND scheduled_for=? AND state='claimed'").run(state, text, claim.schedule_id, claim.scheduled_for)
      if (!result.changes) return
      this.db.prepare("UPDATE scheduled_tasks SET last_result=?,last_error=?,last_at=?,updated_at=? WHERE schedule_id=?").run(state, text, now, now, claim.schedule_id)
    })
    return state
  }

  // Deliver through the ordinary message path. It writes the message and its
  // deliveries before returning; a throw is shown as failed or unsure, never resent on
  // the next timer tick unless the operator explicitly asks to retry it.
  tick(now = this.now()) {
    const results = []
    for (const claim of this.claimDue(now)) {
      try {
        // A room nobody has spoken in yet has no one connected.
        this.reach?.connect(claim.space_id)
        const submitted = this.ledger.submit(claim.space_id, 'message', {
          client_request_id: claim.request_id, body: claim.body,
          mentioned_member_ids: claim.member_ids,
        })
        const messageId = submitted?.message?.message_id
        if (!validId(messageId)) throw new Error('message_id_missing')
        const heard = !claim.member_ids.length || (this.reach?.heard(messageId) ?? true)
        this.delivered(claim, messageId, this.now(), heard)
        results.push({ schedule_id: claim.schedule_id, space_id: claim.space_id, scheduled_for: claim.scheduled_for, result: heard ? 'delivered' : UNHEARD, message_id: messageId,
          deduplicated: Boolean(submitted.deduplicated), skipped: claim.skipped, late: claim.late })
      } catch (error: any) {
        const state = this.failedOrUnsure(claim, error, this.now())
        results.push({ schedule_id: claim.schedule_id, space_id: claim.space_id, scheduled_for: claim.scheduled_for, result: state, error: String(error?.message ?? error?.code ?? error).slice(0, 180), skipped: claim.skipped, late: claim.late })
      }
    }
    return results
  }
}
