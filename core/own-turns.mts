import type { DatabaseSync } from 'node:sqlite'
import type { Language } from './language.mts'
import type { OwnWork } from './platform-registry.mts'
import { ProcessWriter } from './process-writer.mts'

type Going = { space: string; member: string; writer: ProcessWriter }
const time = (value: string | null) => { const at = Date.parse(value ?? ''); return Number.isFinite(at) ? new Date(at).toISOString() : null }

/**
 * What a member does in its own window without a message from Pivoom: the user typed there, or something it had waited for
 * was done. It is shown to the user alone, in the room that conversation works for; one that works for none stays out.
 */
export class OwnTurns {
  #db: DatabaseSync
  #language: () => Language
  #changed: (space: string, reason: 'process' | 'own_turn') => void
  #going = new Map<string, Going | null>()

  constructor(db: DatabaseSync, language: () => Language, changed: (space: string, reason: 'process' | 'own_turn') => void) {
    this.#db = db
    this.#language = language
    this.#changed = changed
    // Pivoom was closed meanwhile, and nobody said how these ended.
    db.prepare("UPDATE own_turns SET state='unknown',ended_at=coalesce((SELECT max(coalesce(ended_at,created_at)) FROM process_entries WHERE attempt_id=turn_id),started_at) WHERE state='running'").run()
  }

  take(platform: string, works: OwnWork[]) {
    for (const work of works) try { this.#one(platform, work) } catch { /* what is shown of the work has no bearing on anything else */ }
  }

  #one(platform: string, work: OwnWork) {
    let going = this.#going.get(work.id)
    if (going === undefined) {
      const home = this.#home(platform, work.nativeId)
      if (home) {
        this.#db.prepare("INSERT INTO own_turns(turn_id,space_id,member_id,state,started_at) VALUES(?,?,?,'running',?)").run(work.id, home.space, home.member, time(work.startedAt) ?? new Date().toISOString())
        going = { ...home, writer: new ProcessWriter(this.#db, work.id, this.#language(), () => this.#changed(home.space, 'process')) }
      } else going = null
      this.#going.set(work.id, going)
    }
    going?.writer.write(work.items)
    if (work.state === 'running') return
    this.#going.delete(work.id)
    if (!going) return
    going.writer.close()
    this.#db.prepare("UPDATE own_turns SET state=?,ended_at=? WHERE turn_id=? AND state='running'").run(work.state, time(work.endedAt) ?? new Date().toISOString(), work.id)
    this.#changed(going.space, 'own_turn')
  }

  /** The room it was given to, else the one it last worked for. */
  #home(platform: string, nativeId: string) {
    return this.#db.prepare(`SELECT t.space_id space,t.member_id member FROM session_pool p JOIN session_runs r USING(session_key) JOIN native_turns t USING(attempt_id)
      LEFT JOIN session_assignments a ON a.session_key=p.session_key AND a.space_id=t.space_id AND a.member_id=t.member_id
      WHERE p.platform=? AND p.session_ref=? ORDER BY a.session_key IS NULL,t.rowid DESC LIMIT 1`).get(platform, nativeId) as { space: string; member: string } | undefined
  }
}
