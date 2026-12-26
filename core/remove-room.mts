import type { DatabaseSync } from 'node:sqlite'
import { operator } from '../group/state.mjs'
import { atomic, CoreError, record, validId } from './storage.mts'
import { cliProvider } from './platform-registry.mts'
import type { RoomRemoval, SpaceHead } from '../shared/core.mts'

// What stays of a deleted room: its row, without a name, and the receipts that name it. Receipts are append-only and
// hold no words of the talk. With nobody granted and no room_info, no reader finds the row again.
const KEPT = new Set(['spaces', 'receipts'])
const missing = () => new CoreError('not_found', 404)

interface Session { binding: { space_id: string; platform: string }; running?: unknown; preparing?: unknown; held?: boolean }
interface Parts {
  ledger: any
  dispatch: { sessions: Map<string, Session>; remove(session: Session): Promise<void> }
}

const quoted = (name: string) => '"' + name.replaceAll('"', '""') + '"'

/** The tables that hold something of a space, a turn or a piece of work, found by their columns, so that a table added later is emptied too. */
function holders(db: DatabaseSync) {
  const names = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((row) => String(row.name))
  const having = (column: string) => names.filter((name) => !KEPT.has(name) && db.prepare('PRAGMA main.table_info(' + quoted(name) + ')').all().some((c) => c.name === column))
  return { bySpace: having('space_id'), byAttempt: having('attempt_id'), byWork: having('work_id') }
}

export class RoomRemover {
  #parts: Parts
  constructor(parts: Parts) { this.#parts = parts }

  #room(id: unknown) {
    const { ledger } = this.#parts
    if (!validId(id)) throw missing()
    const space = ledger.space(id)
    if (space.kind !== 'room') throw missing()
    return space
  }

  #sessions(id: string) { return [...this.#parts.dispatch.sessions.values()].filter((s) => s.binding.space_id === id) }

  #busy(id: string): boolean {
    return this.#sessions(id).some((s) => s.running || s.preparing) ||
      !!this.#parts.ledger.db.prepare("SELECT 1 FROM native_turns WHERE space_id=? AND state IN ('submitted','running') LIMIT 1").get(id)
  }

  /** What deleting the room takes away, for the question put to the user. */
  look(id: unknown): RoomRemoval {
    const { ledger } = this.#parts, space = this.#room(id), key = space.space_id
    const count = (sql: string) => Number(ledger.db.prepare('SELECT count(*) AS n FROM ' + sql).get(key).n)
    return {
      space_id: key, title: space.title, revision: space.stream_revision, busy: this.#busy(key),
      messages: count(`messages m WHERE space_id=? AND NOT EXISTS (SELECT 1 FROM receipts r
        WHERE r.space_id=m.space_id AND r.subject_id=m.message_id AND r.kind='message.withdrawn')`),
      files: count('attachments WHERE space_id=? AND message_id IS NOT NULL'),
      works: count("work_items WHERE space_id=? AND json_extract(doc,'$.state')<>'closed'"),
      memories: ledger.memory?.countOf(key) ?? 0,
      board: count('board_items WHERE space_id=?'),
    }
  }

  async remove(id: unknown, revision: unknown): Promise<{ space_id: string; source: SpaceHead | null; head: SpaceHead }> {
    const { ledger, dispatch } = this.#parts, db: DatabaseSync = ledger.db
    const space = this.#room(id), key: string = space.space_id
    if (revision !== space.stream_revision) throw new CoreError('revision_conflict', 409)
    if (this.#busy(key)) throw new CoreError('room_busy', 409)
    const from = db.prepare('SELECT source_space FROM room_info WHERE space_id=?').get(key)?.source_space
    const folder: string | null = ledger.book?.folders.of(key) ?? null
    const here = this.#sessions(key)
    const { bySpace, byAttempt, byWork } = holders(db)
    // Private cards lie in one file per member, which cannot be mounted within a transaction. They go first: should this
    // stop halfway the room is still there and can be deleted again.
    ledger.memory?.forgetSpace(key)
    atomic(db, () => {
      db.exec('PRAGMA defer_foreign_keys=ON')
      const attempts = 'IN (SELECT attempt_id FROM native_turns WHERE space_id=?)'
      db.prepare(`DELETE FROM turn_resumptions WHERE previous ${attempts} OR successor ${attempts}`).run(key, key)
      ledger.memory?.forgetAttempts(key)
      // A session that also served elsewhere stays, without the lines on what it did here.
      if (ledger.book) db.prepare(`UPDATE session_pool SET purpose=NULL,progress=NULL,next=NULL WHERE session_key IN (SELECT session_key FROM session_runs WHERE attempt_id ${attempts})`).run(key)
      for (const table of byWork) if (table !== 'work_items') db.prepare(`DELETE FROM ${quoted(table)} WHERE work_id IN (SELECT work_id FROM work_items WHERE space_id=?)`).run(key)
      for (const table of byAttempt) if (table !== 'native_turns') db.prepare(`DELETE FROM ${quoted(table)} WHERE attempt_id ${attempts}`).run(key)
      db.prepare("DELETE FROM customization_settings WHERE scope_kind='room' AND scope_space=?").run(key)
      // A room opened from words said here goes on without a way back to them.
      db.prepare('UPDATE room_info SET source_space=NULL,source_message=NULL WHERE source_space=?').run(key)
      for (const table of bySpace) db.prepare(`DELETE FROM ${quoted(table)} WHERE space_id=?`).run(key)
      db.prepare("UPDATE spaces SET title='',revision=revision+1 WHERE space_id=?").run(key)
      if (from) db.prepare('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(from)
      record(db, key, 'room.deleted', operator)
    })
    for (const session of here) session.held = true
    await Promise.all(here.map((session) => dispatch.remove(session)))
    if (folder && !ledger.book.folders.used(folder)) {
      for (const platform of new Set([...dispatch.sessions.values()].map((s) => s.binding.platform))) cliProvider(platform)?.project?.release(folder)
    }
    return { space_id: key, source: from ? ledger.space(from) : null, head: { ...space, stream_revision: space.stream_revision + 1 } }
  }
}
