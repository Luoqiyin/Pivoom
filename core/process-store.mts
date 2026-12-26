import type { DatabaseSync } from 'node:sqlite'
import type { StepPicture } from '../shared/process.mts'

// Additive, like turn_resumptions. Scope and authorship come from native_turns.
// Rows contain only display snapshots, shortened and with secrets masked. They stay on this computer, for the user alone.
export function installProcessStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS process_entries (
      attempt_id TEXT NOT NULL,
      seq INTEGER NOT NULL CHECK(seq>0),
      event_id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK(type IN ('speech','activity')),
      item_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 65536),
      status TEXT NOT NULL,
      kind TEXT, started_at TEXT, ended_at TEXT,
      PRIMARY KEY(attempt_id,seq),
      CHECK((type='speech' AND status IN ('streaming','complete')
             AND kind IS NULL AND started_at IS NULL AND ended_at IS NULL)
         OR (type='activity' AND status IN ('running','waiting','completed','failed','cancelled')
             AND kind IS NOT NULL AND kind IN ('read','write','search','run','other')
             AND started_at IS NOT NULL AND length(text)<=240
             AND (ended_at IS NULL)=(status IN ('running','waiting'))))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS process_age ON process_entries(created_at);
    CREATE TRIGGER IF NOT EXISTS process_deleted AFTER DELETE ON native_turns BEGIN
      DELETE FROM process_entries WHERE attempt_id=OLD.attempt_id;
    END;
    CREATE TRIGGER IF NOT EXISTS process_mixed AFTER UPDATE OF mixed ON native_turns
      WHEN NEW.mixed<>0 BEGIN
        DELETE FROM process_entries WHERE attempt_id=NEW.attempt_id;
      END;
    -- Turns members did in their own window, without a message from here. Their entries go when they go.
    CREATE TABLE IF NOT EXISTS own_turns (
      turn_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('running','completed','failed','cancelled','unknown')),
      started_at TEXT NOT NULL,
      ended_at TEXT CHECK((ended_at IS NULL)=(state='running'))
    ) STRICT;
    CREATE INDEX IF NOT EXISTS own_turns_here ON own_turns(space_id,started_at);
    CREATE TRIGGER IF NOT EXISTS own_deleted AFTER DELETE ON own_turns BEGIN
      DELETE FROM process_entries WHERE attempt_id=OLD.turn_id;
    END;
    DROP TRIGGER IF EXISTS process_guard;
    CREATE TRIGGER process_guard BEFORE INSERT ON process_entries
      WHEN NOT EXISTS (SELECT 1 FROM own_turns WHERE turn_id=NEW.attempt_id) AND NOT EXISTS (SELECT 1 FROM native_turns t WHERE t.attempt_id=NEW.attempt_id
        AND t.mixed=0 AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.space_id=t.space_id
          AND r.kind='message.withdrawn' AND r.subject_id=t.message_id))
      BEGIN SELECT RAISE(ABORT,'invalid_process_origin'); END;
    CREATE TRIGGER IF NOT EXISTS process_withdrawn AFTER INSERT ON receipts
      WHEN NEW.kind='message.withdrawn' BEGIN
        DELETE FROM process_entries WHERE attempt_id IN
          (SELECT attempt_id FROM native_turns WHERE space_id=NEW.space_id AND message_id=NEW.subject_id);
      END;
  `)
  // What a step was given and brought back, and whether words were only thought. Added later; older rows have neither.
  const has = new Set((db.prepare('PRAGMA table_info(process_entries)').all() as { name: string }[]).map((column) => column.name))
  if (!has.has('detail')) db.exec('ALTER TABLE process_entries ADD COLUMN detail TEXT')
  if (!has.has('thought')) db.exec('ALTER TABLE process_entries ADD COLUMN thought INTEGER NOT NULL DEFAULT 0')
  // Pictures a step brought back, by themselves so that looking at the steps stays light. They go when their step goes.
  db.exec(`
    CREATE TABLE IF NOT EXISTS process_pictures (
      event_id TEXT NOT NULL, place INTEGER NOT NULL, media TEXT NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY(event_id,place)
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS process_picture_gone AFTER DELETE ON process_entries BEGIN
      DELETE FROM process_pictures WHERE event_id=OLD.event_id;
    END;
  `)
  expireProcess(db)
}
const MEDIA = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const EACH = 4 * 1024 * 1024, PER_STEP = 12, ALL = 100 * 1024 * 1024
/** Keeps the pictures of one step; the oldest of all make room once there are too many. */
export function keepPictures(db: DatabaseSync, event: string, pictures: readonly StepPicture[], all = ALL) {
  const add = db.prepare('INSERT OR IGNORE INTO process_pictures(event_id,place,media,data) VALUES(?,?,?,?)')
  let place = 0
  for (const { media, data } of pictures.slice(0, PER_STEP)) {
    if (!MEDIA.has(media) || typeof data !== 'string' || data.length > EACH * 1.4) continue
    const bytes = Buffer.from(data, 'base64')
    if (bytes.length) add.run(event, place++, media, bytes)
  }
  if (!place) return 0
  let size = Number((db.prepare('SELECT coalesce(sum(length(data)),0) size FROM process_pictures').get() as { size: number }).size)
  if (size > all) for (const { rowid, bytes } of db.prepare('SELECT rowid,length(data) bytes FROM process_pictures ORDER BY rowid').all() as { rowid: number; bytes: number }[]) {
    if (size <= all) break
    db.prepare('DELETE FROM process_pictures WHERE rowid=?').run(rowid); size -= bytes
  }
  return place
}
const emptied = (db: DatabaseSync) => db.exec("DELETE FROM own_turns WHERE state<>'running' AND NOT EXISTS(SELECT 1 FROM process_entries WHERE attempt_id=turn_id)")
export function expireProcess(db: DatabaseSync, now = Date.now()) {
  const { changes } = db.prepare('DELETE FROM process_entries WHERE created_at < ?').run(new Date(now - 30 * 86400000).toISOString())
  emptied(db)
  return changes
}
export function clearProcess(db: DatabaseSync, spaceId?: string) {
  if (spaceId === undefined) {
    const { changes } = db.prepare('DELETE FROM process_entries').run()
    emptied(db)
    return changes
  }
  db.prepare('DELETE FROM own_turns WHERE space_id=?').run(spaceId)
  return db.prepare('DELETE FROM process_entries WHERE attempt_id IN (SELECT attempt_id FROM native_turns WHERE space_id=?)')
    .run(spaceId).changes
}
