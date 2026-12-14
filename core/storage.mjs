import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { nameOf, operator } from '../group/state.mjs'

export const digest = value => createHash('sha256').update(value).digest('hex')
export const validId = id => typeof id === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(id)
export const now = () => new Date().toISOString()

export class CoreError extends Error {
  constructor(code, status = 500) {
    super(code)
    this.status = status
  }
}

export function atomic(db, work) {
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

export function record(db, space, kind, subject, detail = {}) {
  db.prepare('INSERT INTO receipts(space_id,kind,subject_id,created_at,detail) VALUES (?,?,?,?,?)')
    .run(space, kind, subject, now(), JSON.stringify(detail))
}

export function createSpace(db, id, kind, title, members, peer = null) {
  db.prepare('INSERT INTO spaces(space_id,kind,title,peer_id) VALUES(?,?,?,?)').run(id, kind, title, peer)
  for (const member of members) {
    db.prepare('INSERT INTO grants(space_id,member_id,can_read,can_write) VALUES(?,?,1,?)')
      .run(id, member, Number(member === operator))
  }
  record(db, id, 'space.created', id)
}

function readLegacy(path) {
  if (!isAbsolute(path) || !statSync(path).isFile()) throw Error('invalid_source')
  // Accept a checkpointed offline copy only. Never apply pending WAL frames to another file.
  for (const suffix of ['-wal', '-journal']) {
    if (statSync(path + suffix, { throwIfNoEntry: false })?.size) throw Error('source_busy')
  }
  const source = new DatabaseSync(path, { readOnly: true })
  try {
    source.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    if (source.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw Error('damaged')
    const rows = source.prepare('SELECT id, document FROM public_group LIMIT 2').all()
    if (rows.length !== 1 || rows[0].id !== 1) throw Error('invalid_group')
    return rows[0].document
  } finally {
    source.close()
  }
}

function seed(db, document) {
  const state = document ? JSON.parse(document) : { members: [], messages: [] }
  if (!Array.isArray(state.members) || !Array.isArray(state.messages) ||
      (document && (!Number.isSafeInteger(state.revision) || state.revision < 1))) throw Error('invalid_group')
  const ids = [operator, ...state.members.map(m => m.member_id)]
  for (const id of ids) {
    if (!validId(id)) throw Error('invalid_member')
    const name = document ? nameOf(state, id) : '本机用户'
    db.prepare('INSERT INTO members VALUES(?,?)').run(id, name)
  }
  createSpace(db, 'lobby', 'lobby', '大厅', ids)
  if (!document) return
  db.prepare('INSERT INTO imports VALUES(?,?,?)').run('lobby', digest(document), document)
  const seen = new Set()
  for (const m of state.messages) {
    const author = m.author.member_id
    const sources = m.input_sources ?? (m.author.kind === 'native_agent' && m.quote ? [m.quote] : [])
    if (!validId(m.id) || typeof m.body !== 'string' || !Array.isArray(m.readers) ||
        typeof m.author.display_name !== 'string' || typeof m.time !== 'string' ||
        !['native_agent','human'].includes(m.author.kind) || (author === operator) !== (m.author.kind === 'human') ||
        !Array.isArray(m.mentions) || !m.mentions.every(id => ids.includes(id)) ||
        !Array.isArray(sources) || sources.some(id => !seen.has(id)) ||
        (m.quote != null && !seen.has(m.quote))) throw Error('invalid_message')
    if (m.request != null) {
      const semantics = digest(JSON.stringify({ id: m.request, body: m.body, mentions: m.mentions, quote: m.quote }))
      if (author !== operator || !validId(m.request) || semantics !== m.semantics) throw Error('invalid_request')
      db.prepare('INSERT INTO requests VALUES(?,?,?,?,?,?,?)')
        .run('lobby', author, m.request, 'legacy', semantics, m.id, m.time)
    }
    db.prepare(`INSERT INTO messages(space_id,message_id,client_request_id,author_id,author_name,
      body,created_at,reply_to_message_id,mentions,status) VALUES(?,?,?,?,?,?,?,?,?,'imported')`)
      .run('lobby', m.id, m.request ?? null, author, m.author.display_name, m.body, m.time,
        m.quote ?? null, JSON.stringify(m.mentions))
    for (const id of m.readers) db.prepare('INSERT INTO readers VALUES(?,?,?)').run('lobby', m.id, id)
    for (const id of new Set(sources)) db.prepare('INSERT INTO sources VALUES(?,?,?)').run('lobby', m.id, id)
    // Old evidence stays historical. A pending legacy delivery is never a new dispatch.
    record(db, 'lobby', 'message.imported', m.id, {
      origin: m.author.native_origin, followed: m.followed, deliveries: m.deliveries, opening: m.opening,
    })
    seen.add(m.id)
  }
  record(db, 'lobby', 'migration.complete', digest(document), { messages: seen.size })
}

function initialize(db, legacyPath) {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL')
  db.exec("CREATE VIRTUAL TABLE temp.search_check USING fts5(body,tokenize='trigram'); DROP TABLE temp.search_check")
  try {
    const version = db.prepare('PRAGMA user_version').get().user_version
    const document = legacyPath === undefined ? undefined : readLegacy(legacyPath)
    if (document !== undefined && (typeof document !== 'string' || !document)) throw Error('empty')
    if (version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
      atomic(db, () => {
        db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
        seed(db, document)
      })
    } else {
      if (![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12].includes(version) || db.prepare('PRAGMA application_id').get().application_id !== 1347833165) {
        throw Error('unsupported_schema')
      }
      if (document !== undefined && db.prepare('SELECT source_hash FROM imports').get()?.source_hash !== digest(document)) {
        throw Error('target_not_empty')
      }
    }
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
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok' ||
        db.prepare('PRAGMA foreign_key_check').get()) throw Error('damaged')
  } catch {
    throw new CoreError('migration_failed')
  }
}

// A dedicated SQLite lock file keeps the OS lock across ledger commits.
// The kernel releases it on process death. Never delete a stale PID file or steal a lease.
export function openStorage(directory, legacyPath) {
  if (!isAbsolute(directory)) throw new CoreError('startup_failed')
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const root = realpathSync(directory)
  const lock = new DatabaseSync(join(root, 'owner.sqlite'))
  let db
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE')
    db = new DatabaseSync(join(root, 'core.sqlite'))
    initialize(db, legacyPath)
    return { db, close() { try { db.close() } finally { lock.close() } } }
  } catch (err) {
    db?.close()
    lock.close()
    if (err.errcode === 5) throw new CoreError('already_running')
    throw err
  }
}
