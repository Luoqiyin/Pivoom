import { installProcessStore } from './process-store.mts'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { words, type Language } from './language.mts'
import { nameOf, operator } from '../group/state.mjs'

export type Storage = {
  db: DatabaseSync
  close: () => void
}

export const digest = (value: string | NodeJS.ArrayBufferView): string => createHash('sha256').update(value).digest('hex')
export const validId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id)
export const now = (): string => new Date().toISOString()

export class CoreError extends Error {
  status: number
  constructor(code: string, status = 500) {
    super(code)
    this.status = status
  }
}

export function atomic<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

export function record(db: DatabaseSync, space: string, kind: string, subject: string, detail: unknown = {}): void {
  db.prepare('INSERT INTO receipts(space_id,kind,subject_id,created_at,detail) VALUES (?,?,?,?,?)')
    .run(space, kind, subject, now(), jsonText(detail))
}

export function createSpace(db: DatabaseSync, id: string, kind: string, title: string, members: readonly string[], peer: string | null = null): void {
  db.prepare('INSERT INTO spaces(space_id,kind,title,peer_id) VALUES(?,?,?,?)').run(id, kind, title, peer)
  for (const member of members) {
    db.prepare('INSERT INTO grants(space_id,member_id,can_read,can_write) VALUES(?,?,1,?)')
      .run(id, member, Number(member === operator))
  }
  record(db, id, 'space.created', id)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** JSON.stringify 对正常数据总返回字符串；类型上它可能返回 undefined，这里在同一个地方收窄。 */
function jsonText(value: unknown): string {
  const text = JSON.stringify(value)
  if (text === undefined) throw new TypeError('value is not JSON serializable')
  return text
}

function readLegacy(path: string): unknown {
  if (!isAbsolute(path) || !statSync(path).isFile()) throw Error('invalid_source')
  // Accept a checkpointed offline copy only. Never apply pending WAL frames to another file.
  for (const suffix of ['-wal', '-journal']) {
    if (statSync(path + suffix, { throwIfNoEntry: false })?.size) throw Error('source_busy')
  }
  const source = new DatabaseSync(path, { readOnly: true })
  try {
    source.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    if (source.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('damaged')
    const rows = source.prepare('SELECT id, document FROM public_group LIMIT 2').all()
    if (rows.length !== 1 || rows[0].id !== 1) throw Error('invalid_group')
    return rows[0].document
  } finally {
    source.close()
  }
}

type LegacyAuthor = {
  member_id: string
  display_name: string
  kind: 'native_agent' | 'human'
  native_origin?: unknown
}

type LegacyMessage = {
  id: string
  body: string
  readers: string[]
  mentions: string[]
  time: string
  author: LegacyAuthor
  sources: string[]
  quote: string | null | undefined
  request: unknown
  semantics: unknown
  followed?: unknown
  deliveries?: unknown
  opening?: unknown
}

/**
 * One read of an old group document's message: check the same fields as before and hand back a narrowed shape.
 * A bad record still throws the same error code (invalid_message); seed() never works on half-checked rows.
 */
function legacyMessageOf(raw: unknown, ids: readonly string[], seen: ReadonlySet<string>): LegacyMessage {
  if (!isRecord(raw)) throw Error('invalid_message')
  const authorRaw = raw.author
  if (!isRecord(authorRaw)) throw Error('invalid_message')
  const id = raw.id
  const body = raw.body
  const readersRaw = raw.readers
  const author = authorRaw.member_id
  const displayName = authorRaw.display_name
  const kind = authorRaw.kind
  const time = raw.time
  const mentionsRaw = raw.mentions
  if (!validId(id) || typeof body !== 'string' || !Array.isArray(readersRaw) ||
      typeof author !== 'string' || typeof displayName !== 'string' || typeof time !== 'string' ||
      (kind !== 'native_agent' && kind !== 'human') || (author === operator) !== (kind === 'human') ||
      !Array.isArray(mentionsRaw)) {
    throw Error('invalid_message')
  }
  const readers: string[] = []
  for (const value of readersRaw) {
    if (typeof value !== 'string') throw Error('invalid_message')
    readers.push(value)
  }
  const mentions: string[] = []
  for (const value of mentionsRaw) {
    if (typeof value !== 'string' || !ids.includes(value)) throw Error('invalid_message')
    mentions.push(value)
  }
  const quoteRaw: unknown = raw.quote
  if (quoteRaw !== undefined && quoteRaw !== null && typeof quoteRaw !== 'string') throw Error('invalid_message')
  const quote: string | null | undefined = quoteRaw
  const inputSources: unknown = raw.input_sources
  const sourcesRaw: unknown = inputSources ?? (kind === 'native_agent' && quote ? [quote] : [])
  if (!Array.isArray(sourcesRaw)) throw Error('invalid_message')
  const sources: string[] = []
  for (const value of sourcesRaw) {
    if (typeof value !== 'string' || !seen.has(value)) throw Error('invalid_message')
    sources.push(value)
  }
  if (quote != null && !seen.has(quote)) throw Error('invalid_message')
  return {
    id,
    body,
    readers,
    mentions,
    time,
    author: { member_id: author, display_name: displayName, kind, native_origin: authorRaw.native_origin },
    sources,
    quote,
    request: raw.request,
    semantics: raw.semantics,
    followed: raw.followed,
    deliveries: raw.deliveries,
    opening: raw.opening,
  }
}

function seed(db: DatabaseSync, document: string | undefined, language: Language): void {
  const parsed: unknown = document ? JSON.parse(document) : { members: [], messages: [] }
  if (!isRecord(parsed) || !Array.isArray(parsed.members) || !Array.isArray(parsed.messages)) throw Error('invalid_group')
  const revision = parsed.revision
  if (document && (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1)) throw Error('invalid_group')
  const members: unknown[] = parsed.members
  const messages: unknown[] = parsed.messages
  const rawIds: unknown[] = [operator]
  for (const member of members) rawIds.push(isRecord(member) ? member.member_id : undefined)
  const ids: string[] = []
  for (const id of rawIds) {
    if (!validId(id)) throw Error('invalid_member')
    ids.push(id)
  }
  for (const id of ids) {
    const name = document ? nameOf(parsed, id) : words(language).localUser
    db.prepare('INSERT INTO members VALUES(?,?)').run(id, name)
  }
  createSpace(db, 'lobby', 'lobby', words(language).lobby, ids)
  if (!document) return
  db.prepare('INSERT INTO imports VALUES(?,?,?)').run('lobby', digest(document), document)
  const seen = new Set<string>()
  for (const raw of messages) {
    const m = legacyMessageOf(raw, ids, seen)
    const author = m.author.member_id
    const request = m.request
    if (request != null) {
      const semantics = digest(jsonText({ id: request, body: m.body, mentions: m.mentions, quote: m.quote }))
      if (author !== operator || !validId(request) || semantics !== m.semantics) throw Error('invalid_request')
      db.prepare('INSERT INTO requests VALUES(?,?,?,?,?,?,?)')
        .run('lobby', author, request, 'legacy', semantics, m.id, m.time)
    }
    db.prepare(`INSERT INTO messages(space_id,message_id,client_request_id,author_id,author_name,
      body,created_at,reply_to_message_id,mentions,status) VALUES(?,?,?,?,?,?,?,?,?,'imported')`)
      .run('lobby', m.id, request ?? null, author, m.author.display_name, m.body, m.time,
        m.quote ?? null, jsonText(m.mentions))
    for (const id of m.readers) db.prepare('INSERT INTO readers VALUES(?,?,?)').run('lobby', m.id, id)
    for (const id of new Set(m.sources)) db.prepare('INSERT INTO sources VALUES(?,?,?)').run('lobby', m.id, id)
    // Old evidence stays historical. A pending legacy delivery is never a new dispatch.
    record(db, 'lobby', 'message.imported', m.id, {
      origin: m.author.native_origin, followed: m.followed, deliveries: m.deliveries, opening: m.opening,
    })
    seen.add(m.id)
  }
  record(db, 'lobby', 'migration.complete', digest(document), { messages: seen.size })
}

function initialize(db: DatabaseSync, legacyPath: string | undefined, language: Language): void {
  // Overwritten, not only unlinked: what the user deletes is gone from the file as well.
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON')
  db.exec("CREATE VIRTUAL TABLE temp.search_check USING fts5(body,tokenize='trigram'); DROP TABLE temp.search_check")
  try {
    const rawVersion = db.prepare('PRAGMA user_version').get()?.user_version
    const version: number = typeof rawVersion === 'number' ? rawVersion : -1
    const document = legacyPath === undefined ? undefined : readLegacy(legacyPath)
    if (document !== undefined && (typeof document !== 'string' || !document)) throw Error('empty')
    if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      atomic(db, () => {
        db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
        seed(db, document, language)
      })
    } else {
      if (![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].includes(version) || db.prepare('PRAGMA application_id').get()?.application_id !== 1347833165) {
        throw Error('unsupported_schema')
      }
      if (document !== undefined && db.prepare('SELECT source_hash FROM imports').get()?.source_hash !== digest(document)) {
        throw Error('target_not_empty')
      }
    }
    // A downgraded store may already contain the additive process view.
    // Older migrations replace native_turns. Rebind its triggers after migration.
    if (version < 12) db.exec(`
      DROP TRIGGER IF EXISTS process_guard;
      DROP TRIGGER IF EXISTS process_mixed;
      DROP TRIGGER IF EXISTS process_withdrawn;
    `)
    if (version < 2) atomic(db, () => db.exec(readFileSync(new URL('./native.sql', import.meta.url), 'utf8')))
    if (version < 3) atomic(db, () => db.exec(`
      ALTER TABLE native_bindings ADD COLUMN highest INTEGER NOT NULL DEFAULT 0 CHECK(highest IN (0,1));
      ALTER TABLE native_bindings ADD COLUMN runtime_hash TEXT;
      PRAGMA user_version=3;
    `))
    if (version < 4) atomic(db, () => db.exec(`
      ALTER TABLE native_turns ADD COLUMN reason TEXT;
      UPDATE native_turns SET reason=CASE state
        WHEN 'unknown_outcome' THEN 'outcome_unconfirmed'
        WHEN 'withheld' THEN coalesce((
          SELECT json_extract(r.detail,'$.reason') FROM receipts r
          WHERE r.space_id=native_turns.space_id AND r.subject_id=native_turns.attempt_id
            AND r.kind='turn.withheld' AND json_extract(r.detail,'$.reason')
              IN ('mixed','completed_before_cancel','no_outward_answer')
          ORDER BY r.seq DESC LIMIT 1), 'no_outward_answer') END
        WHERE state IN ('unknown_outcome','withheld');
      PRAGMA user_version=4;
    `))
    if (version < 5) atomic(db, () => db.exec(readFileSync(new URL('./dispatch.sql', import.meta.url), 'utf8')))
    if (version < 6) atomic(db, () => db.exec(`
      ALTER TABLE deliveries ADD COLUMN wake TEXT;
      UPDATE deliveries SET wake=mode WHERE batch IS NOT NULL;
      PRAGMA user_version=6;
    `))
    if (version < 7) atomic(db, () => {
      db.exec(readFileSync(new URL('./spaces.sql', import.meta.url), 'utf8'))
      // Pre-v7 stores and v1 imports had no unread concept. Start at the
      // latest readable old row, once, without advancing later read marks.
      db.prepare(`INSERT OR IGNORE INTO read_marks
        SELECT m.space_id,?,m.message_id FROM messages m
        WHERE m.rowid IN (SELECT max(old.rowid) FROM messages old
          JOIN readers r USING(space_id,message_id)
          JOIN grants g USING(space_id,member_id)
          WHERE r.member_id=? AND g.can_read=1 GROUP BY old.space_id)`).run(operator,operator)
    })
    if (version < 8) atomic(db, () => db.exec(readFileSync(new URL('./install.sql', import.meta.url), 'utf8')))
    if (version < 9) atomic(db, () => db.exec(`
      CREATE TABLE IF NOT EXISTS room_revisions (
        space_id TEXT PRIMARY KEY REFERENCES spaces, version INTEGER NOT NULL
      ) STRICT;
      INSERT OR IGNORE INTO room_revisions SELECT space_id,revision FROM spaces WHERE kind='room';
      PRAGMA user_version=9;
    `))
    if (version < 10) atomic(db, () => db.exec(`
      CREATE TABLE IF NOT EXISTS questions (
        space_id TEXT NOT NULL, message_id TEXT NOT NULL, member_id TEXT NOT NULL REFERENCES members,
        asked TEXT NOT NULL CHECK(json_valid(asked)),
        state TEXT NOT NULL CHECK(state IN ('open','answered','dismissed','settled')),
        answer_message_id TEXT, created_at TEXT NOT NULL, closed_at TEXT,
        PRIMARY KEY(space_id,message_id), FOREIGN KEY(space_id,message_id) REFERENCES messages
      ) STRICT;
      PRAGMA user_version=10;
    `))
    if (version < 11) atomic(db, () => db.exec(`
      CREATE TABLE IF NOT EXISTS attachments (
        space_id TEXT NOT NULL REFERENCES spaces ON DELETE CASCADE, attachment_id TEXT NOT NULL,
        owner TEXT NOT NULL REFERENCES members, name TEXT NOT NULL, media_type TEXT NOT NULL,
        size INTEGER NOT NULL CHECK(size=length(bytes)), bytes BLOB NOT NULL, sha256 TEXT NOT NULL,
        message_id TEXT, position INTEGER, created_at TEXT NOT NULL,
        PRIMARY KEY(space_id,attachment_id), UNIQUE(space_id,message_id,position),
        FOREIGN KEY(space_id,message_id) REFERENCES messages ON DELETE CASCADE
      ) STRICT;
      CREATE TABLE IF NOT EXISTS attachment_inputs (
        space_id TEXT NOT NULL, message_id TEXT NOT NULL, member_id TEXT NOT NULL,
        attempt_id TEXT NOT NULL, report TEXT NOT NULL CHECK(json_valid(report)),
        PRIMARY KEY(space_id,message_id,member_id),
        FOREIGN KEY(space_id,message_id,member_id) REFERENCES deliveries ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX IF NOT EXISTS attachment_attempt ON attachment_inputs(attempt_id);
      PRAGMA user_version=11;
    `))
    if (version < 12) {
      db.exec('PRAGMA foreign_keys=OFF')
      try {
        atomic(db,()=>{
          db.exec(readFileSync(new URL('./sessions.sql',import.meta.url),'utf8'))
          if (db.prepare('PRAGMA foreign_key_check').get()) throw Error('damaged')
        })
      } finally { db.exec('PRAGMA foreign_keys=ON') }
    }
    if (version < 13) atomic(db, () => {
      const pool=db.prepare('PRAGMA table_info(session_pool)').all().map((c:any)=>c.name)
      const choices=db.prepare('PRAGMA table_info(session_choices)').all().map((c:any)=>c.name)
      if(!pool.includes('domain')) db.exec("ALTER TABLE session_pool ADD COLUMN domain TEXT NOT NULL DEFAULT 'cli'")
      if(!choices.includes('domain')) db.exec("ALTER TABLE session_choices ADD COLUMN domain TEXT NOT NULL DEFAULT 'cli'")
      if(!choices.includes('overrode_assignment_rev')) db.exec('ALTER TABLE session_choices ADD COLUMN overrode_assignment_rev INTEGER')
      db.exec(readFileSync(new URL('./sessions-v13.sql', import.meta.url), 'utf8'))
    })
    if (version < 14) atomic(db, () => db.exec(readFileSync(new URL('./customization-v14.sql', import.meta.url), 'utf8')))
    // A replacement and its predecessor must commit together. Retain a
    // unique live execution per member/message, including across restarts.
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='turn_resumptions'").get()) {
      atomic(db,()=>db.exec(`
        CREATE TABLE turn_resumptions(
          previous TEXT PRIMARY KEY REFERENCES native_turns(attempt_id),
          successor TEXT UNIQUE NOT NULL REFERENCES native_turns(attempt_id),
          automatic INTEGER NOT NULL, auto_count INTEGER NOT NULL CHECK(auto_count BETWEEN 0 AND 2),
          wake_count INTEGER NOT NULL
        ) STRICT;
        DROP INDEX IF EXISTS single_execution;
        CREATE UNIQUE INDEX single_execution ON native_turns(space_id,message_id,member_id)
          WHERE state NOT IN ('selected','resumed');
      `))
    }
    // A good answer that only went back for something to add. It outlives a restart, and goes once the turn is over.
    db.exec(`CREATE TABLE IF NOT EXISTS turn_spares(
      attempt_id TEXT PRIMARY KEY REFERENCES native_turns(attempt_id), answer TEXT NOT NULL, amendments TEXT NOT NULL) STRICT`)
    atomic(db, () => installProcessStore(db))
    // Keep the original default independently of the current (possibly renamed) user.
    // Before language selection all existing installations used the Chinese default.
    db.prepare('INSERT OR IGNORE INTO member_names VALUES(?,?)')
      .run(operator, words(version===0 && !document ? language : 'zh').human)
    if (db.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) throw Error('damaged')
  } catch (err) {
    // Someone else is at the file for longer than was waited: nothing is wrong with it, and a new start may do.
    throw new CoreError(busy(err) ? 'startup_failed' : 'migration_failed')
  }
}

// A backup, a scanner or a copy may read the file for a moment. A write waits that long instead of ending the core.
const WAIT = 4000
const busy = (err: unknown) => typeof err === 'object' && err !== null && 'errcode' in err && (Number(err.errcode) & 255) === 5

// A dedicated SQLite lock file keeps the OS lock across ledger commits.
// The kernel releases it on process death. Never delete a stale PID file or steal a lease.
export function openStorage(directory: string, legacyPath?: string, language: Language = 'zh'): Storage {
  if (!isAbsolute(directory)) throw new CoreError('startup_failed')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const root = realpathSync(directory)
  const lock = new DatabaseSync(join(root, 'owner.sqlite'))
  let db: DatabaseSync | undefined
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    const opened = new DatabaseSync(join(root, 'core.sqlite'), { timeout: WAIT })
    db = opened
    initialize(opened, legacyPath, language)
    return { db: opened, close() { try { opened.close() } finally { lock.close() } } }
  } catch (err) {
    db?.close()
    lock.close()
    if (busy(err)) throw new CoreError('already_running')
    throw err
  }
}
