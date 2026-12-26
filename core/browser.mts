// The members' way to Pivoom's own browser. The browser itself lives in the shell; from here goes only who asks, which
// the core knows from the turn it holds, and what is asked. A member never says who it is.
import { randomUUID } from 'node:crypto'
import { atomic, CoreError, record, validId } from './storage.mts'
import { operator } from '../group/state.mjs'
import { words } from './language.mts'

type Row = Record<string, any>
type Waiting = { settle: (result: Row) => void; timer: NodeJS.Timeout }

const COMMANDS = 10
/** So many times in one turn. A page with a dozen parts to read still fits. */
export const ASKS = 30
const PATIENCE = 130_000

export class SharedBrowser {
  #waiting = new Map<string, Waiting>()
  l: any
  tell: (message: Row) => void
  patience: number
  constructor(ledger: any, tell: (message: Row) => void, patience = PATIENCE) {
    this.l = ledger
    this.tell = tell
    this.patience = patience
    ledger.browser = this
  }

  /** What a member asked to do there, in the turn it is at. Always comes back with something it can go on from. */
  async ask(binding: Row, asked: unknown): Promise<Row> {
    const commands = typeof asked === 'string' ? [asked] : asked
    if (!Array.isArray(commands) || !commands.length || commands.length > COMMANDS || !commands.every((one) => typeof one === 'string' && one.trim() && one.length <= 3000)) {
      return { ok: false, reason: 'between_1_and_10_commands' }
    }
    const id = randomUUID()
    return await new Promise<Row>((settle) => {
      const timer = setTimeout(() => { this.#waiting.delete(id); settle({ ok: false, reason: 'no_answer_from_the_browser' }) }, this.patience)
      this.#waiting.set(id, { settle, timer })
      this.tell({ type: 'browser.ask', id, commands, by: { member_id: binding.member_id, name: binding.display_name, space_id: binding.space_id } })
    })
  }

  /** From the shell: what came of it. */
  answered(id: unknown, result: unknown) {
    const waiting = typeof id === 'string' ? this.#waiting.get(id) : undefined
    if (!waiting) return
    this.#waiting.delete(id as string)
    clearTimeout(waiting.timer)
    waiting.settle(result && typeof result === 'object' ? result as Row : { ok: false, reason: 'no_answer_from_the_browser' })
  }

  /**
   * New messages on a page a member watches. Pivoom says so in the room the member asked from, which wakes it. What
   * strangers wrote stands there marked as theirs. False when the member cannot be reached there now.
   */
  news(space: unknown, member: unknown, items: unknown): boolean {
    const { l } = this
    if (!validId(space) || !validId(member) || !Array.isArray(items) || !items.length) return false
    if (!l.db.prepare('SELECT 1 FROM spaces WHERE space_id=?').get(space) || l.space(space).state !== 'active' || !l.dispatch.get(space, member) || !(space === 'lobby' || l.allowed(space, member))) return false
    const w = words(l.language).browser
    const plain = (text: unknown, max: number) => String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
    const lines = items.slice(0, 10).map(({ name, text }: Row) => name ? w.from(plain(name, 60), plain(text, 300)) : (w.trouble as Record<string, string>)[text] ?? w.trouble.page_did_not_answer)
    const people = items.some((one: Row) => one.name)
    const body = [(people ? w.news : w.watch)(plain(items[0].site, 80)), ...lines, ...(people ? [w.material] : [])].join('\n')
    const id = randomUUID()
    try { atomic(l.db, () => {
      l.dispatch.say(space, id, body, member)
      const readers = l.db.prepare('SELECT member_id FROM grants WHERE space_id=? AND can_read=1').all(space).map((row: Row) => row.member_id)
      for (const reader of new Set([operator, member, ...readers])) l.db.prepare('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space, id, reader)
      l.dispatch.route(space, id, [member], [member])
      // Nobody to take it now: leave no message behind, and be told again later.
      if (!l.db.prepare('SELECT 1 FROM deliveries WHERE space_id=? AND message_id=? AND member_id=? AND wake IS NOT NULL').get(space, id, member)) throw new CoreError('member_away', 409)
      record(l.db, space, 'browser.news', id, { member_id: member, count: items.length })
    }) } catch (error) { if (error instanceof CoreError) return false; throw error }
    l.dispatch.schedule()
    return true
  }

  close() {
    for (const { settle, timer } of this.#waiting.values()) { clearTimeout(timer); settle({ ok: false, reason: 'closing' }) }
    this.#waiting.clear()
  }
}
