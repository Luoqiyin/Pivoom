import { randomUUID } from 'node:crypto'
import { atomic, digest, record } from './storage.mts'
import { instructions } from './member-instructions.mts'
import { itemFaults, type ItemFault } from './checklist.mts'

/** The faults in words the member can act on. */
export const explained = (faults: ItemFault[], language: string) =>
  faults.map(({ id, problem }) => ({ ...(id == null ? {} : { id }), problem: instructions(language).itemFaults[problem] }))

/** A delivery whose items cannot be recorded goes back once in the same turn, with the item and what is wrong with it. Without
 *  that the member believes it has handed in and nobody hears otherwise. If no better one comes, the answer counts as it was. */
export function marking(turns: any, turn: any, answer: any): { prompt: string; wire: string; hash: string } | undefined {
  const l = turns.ledger, b = turns.binding, id = turn.attempt_id, a = answer?.work
  if (!l.claims || !a || typeof a !== 'object' || Array.isArray(a) || !a.work_id || a.items == null || ['help', 'verify'].includes(a.action) ||
      !['reply', 'silence'].includes(answer.kind) || turn.control || turn.mixed || turn.amendment_state || turns.check().paused_by ||
      l.space(b.space_id).state !== 'active' || l.preferences?.guard(b.platform)?.stopped ||
      (b.user_session && l.book?.current(b)?.access !== 'granted') ||
      l.db.prepare("SELECT 1 FROM receipts WHERE subject_id=? AND kind='work.items_asked'").get(id)) return
  const work = l.claims.observed(turn, a.work_id)
  if (!work || work.owner_id !== b.member_id || (work.state === 'done' && work.delivery)) return
  const list = l.claims.ensureList(work), faults = itemFaults(list, a.items)
  if (!faults.length) return
  const p = instructions(l.language), wire = randomUUID()
  const data = { work_id: work.work_id, faults: explained(faults.slice(0, 8), l.language), requirements: list.items.map((item: any) => ({ id: item.id, text: item.text.slice(0, 80) })) }
  const prompt = [p.marking, p.replyLanguage, JSON.stringify({ attempt: id, kind: answer.kind, reply: '' }), p.body + JSON.stringify(data)].join('\n')
  const hash = digest(prompt)
  return atomic(l.db, () => {
    l.db.prepare('UPDATE native_turns SET prompt_hash=? WHERE attempt_id=?').run(hash, id)
    turns.keep(id, answer, turn.amendments)
    record(l.db, b.space_id, 'work.items_asked', id, { wire, projection_hash: hash, work_id: work.work_id, problems: faults.map(x => x.problem) })
    return { prompt, wire, hash }
  })
}
