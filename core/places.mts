// Where a member may take part when its platform's terms do not allow everything. Such a member starts with no place
// at all: it sees nothing and is given nothing until the user lets it into a room. A room for making money never lets
// it in, whatever was chosen before. A private chat is the user talking to it themselves.
import type { DatabaseSync } from 'node:sqlite'
import { operator } from '../group/state.mjs'
import { cliProvider } from './platform-registry.mts'
import { atomic, CoreError, now, record, validId } from './storage.mts'

interface Ledger {
  db: DatabaseSync
  dispatch?: { root(member: string): { binding: { platform: string } } | undefined }
  space(id: unknown, write?: boolean): { space_id: string; kind: string; state: string }
  changeRoom(id: string, action: string, data: unknown): unknown
  joined(id: string, member: string): boolean
}

export class Places {
  #l: Ledger
  constructor(ledger: Ledger) {
    this.#l = ledger
    ledger.db.exec(`CREATE TABLE IF NOT EXISTS member_places(space_id TEXT NOT NULL,member_id TEXT NOT NULL,set_at TEXT NOT NULL,PRIMARY KEY(space_id,member_id)) STRICT;
      CREATE TABLE IF NOT EXISTS money_rooms(space_id TEXT PRIMARY KEY,set_at TEXT NOT NULL) STRICT`)
  }
  limited(member: string): boolean {
    const platform = this.#l.dispatch?.root(member)?.binding.platform ??
      this.#l.db.prepare("SELECT platform FROM native_bindings WHERE space_id='lobby' AND member_id=? ORDER BY binding_rev DESC LIMIT 1").get(member)?.platform
    return typeof platform === 'string' && cliProvider(platform)?.optIn === true
  }
  money(space: string): boolean { return !!this.#l.db.prepare('SELECT 1 FROM money_rooms WHERE space_id=?').get(space) }
  open(space: string, member: string): boolean {
    if (member === operator || !this.limited(member)) return true
    if (this.#l.db.prepare("SELECT 1 FROM spaces WHERE space_id=? AND kind='direct' AND peer_id=?").get(space, member)) return true
    return !this.money(space) && !!this.#l.db.prepare('SELECT 1 FROM member_places WHERE space_id=? AND member_id=?').get(space, member)
  }
  /** It left the room, or was sent out of it. */
  closed(space: string, member: string) { this.#l.db.prepare('DELETE FROM member_places WHERE space_id=? AND member_id=?').run(space, member) }
  /** Both are the user's to say, through the shell alone. */
  set({ space_id: id, member_id: member, on }: Record<string, unknown>) {
    if (!validId(id) || !validId(member) || typeof on !== 'boolean') throw new CoreError('invalid_input', 400)
    const space = this.#l.space(id, true)
    if (space.kind === 'direct' || !this.limited(member as string)) throw new CoreError('invalid_input', 400)
    if (on && this.money(id as string)) throw new CoreError('money_room', 409)
    // Asking it in is a change of its own, and gives nothing away: it stays outside until the leave below is noted.
    if (on && space.kind === 'room' && !this.#l.joined(id as string, member as string)) this.#l.changeRoom(id as string, 'invite', { member_id: member })
    atomic(this.#l.db, () => {
      if (on) {
        this.#l.db.prepare('INSERT OR IGNORE INTO member_places VALUES(?,?,?)').run(id as string, member as string, now())
      } else {
        this.#l.db.prepare('DELETE FROM member_places WHERE space_id=? AND member_id=?').run(id as string, member as string)
        this.#blocked(id as string, member as string)
      }
      record(this.#l.db, id as string, on ? 'place.opened' : 'place.closed', member as string, {})
    })
    return { space_id: id, member_id: member, on }
  }
  setMoney({ space_id: id, on }: Record<string, unknown>) {
    if (!validId(id) || typeof on !== 'boolean') throw new CoreError('invalid_input', 400)
    if (this.#l.space(id, true).kind === 'direct') throw new CoreError('invalid_input', 400)
    atomic(this.#l.db, () => {
      if (on) {
        this.#l.db.prepare('INSERT OR IGNORE INTO money_rooms VALUES(?,?)').run(id as string, now())
        // Nobody comes back in by itself when the mark is taken off again.
        for (const { member_id } of this.#l.db.prepare('SELECT member_id FROM member_places WHERE space_id=?').all(id as string)) this.#blocked(id as string, String(member_id))
        this.#l.db.prepare('DELETE FROM member_places WHERE space_id=?').run(id as string)
      } else this.#l.db.prepare('DELETE FROM money_rooms WHERE space_id=?').run(id as string)
      record(this.#l.db, id as string, on ? 'room.for_money' : 'room.not_for_money', operator, {})
    })
    return { space_id: id, on }
  }
  /** What was still waiting there is not given later. */
  #blocked(space: string, member: string) {
    this.#l.db.prepare("UPDATE deliveries SET state='blocked' WHERE space_id=? AND member_id=? AND state='queued'").run(space, member)
  }
}
