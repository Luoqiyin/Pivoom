import { instructions } from './member-instructions.mts'

// What a member is told about the sessions it may use: a few in full, the rest by name, and those the message at hand
// seems to be about. Which one to use stays the member's call; this only sees to it that the right one is in sight.

export type Named = { session_key: string; session_ref: string; title: string | null; purpose: string | null; progress: string | null; next: string | null; cwd: string }

/** Latin words and numbers whole, Chinese in pairs, since it is written without spaces. */
export function terms(text: string | null | undefined): Set<string> {
  const found = new Set<string>()
  for (const [run] of (text ?? '').toLowerCase().matchAll(/[a-z0-9]{2,}|\p{Script=Han}+/gu)) {
    if (/^[a-z0-9]/.test(run)) { if (!/^\d+$/.test(run)) found.add(run); continue }
    for (let i = 0; i < run.length - 1; i++) found.add(run.slice(i, i + 2))
  }
  return found
}

const folder = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? ''
/** One nobody named: without a purpose too, nothing tells it from the next one. The start of our own prompt is no name. */
export const nameless = (row: Pick<Named, 'title' | 'purpose'>) => !row.purpose &&
  (!row.title || (['zh', 'en'] as const).some(language => { const p = instructions(language); return [p.identity, p.resume].some(text => text.startsWith(row.title!)) }))

const flat = (text: string) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
const idPart = /[0-9a-f]{8}(?:-[0-9a-f]{4}){0,3}(?:-[0-9a-f]{12})?/gi

/** Sessions the text names or seems to be about, the likeliest first. */
export function related<T extends Named>(rows: T[], text: string): T[] {
  const said = text.slice(0, 4000), asked = terms(said), plain = flat(said)
  const ids = (said.match(idPart) ?? []).map(id => id.toLowerCase())
  const parts = rows.map(row => ({ row, name: terms([row.title, row.purpose].filter(Boolean).join(' ')), more: terms([row.progress, row.next, folder(row.cwd)].filter(Boolean).join(' ')) }))
  const seen = new Map<string, number>()
  for (const { name, more } of parts) for (const term of new Set([...name, ...more])) seen.set(term, (seen.get(term) ?? 0) + 1)
  // A word many sessions share says little about any one of them.
  const weight = (term: string) => Math.log(1 + rows.length / (seen.get(term) ?? rows.length))
  const scored = parts.map(({ row, name, more }) => {
    if (ids.some(id => row.session_ref.toLowerCase().includes(id))) return { row, score: 2000 }
    if (nameless(row)) return { row, score: 0 }
    const names = [row.title, row.purpose].filter((n): n is string => !!n).map(flat).filter(n => n.length >= 3 && plain.includes(n))
    if (names.length) return { row, score: 1000 + Math.max(...names.map(n => n.length)) }
    const inName = [...name].filter(term => asked.has(term)), inMore = [...more].filter(term => asked.has(term) && !name.has(term))
    const whole = [...name].reduce((sum, term) => sum + weight(term), 0) || 1
    const got = inName.reduce((sum, term) => sum + weight(term), 0)
    const score = got + 3 * got / whole + inMore.reduce((sum, term) => sum + weight(term) / 3, 0)
    // One pair of characters in common is chance more often than not.
    return { row, score: inName.length + inMore.length < 2 && !inName.some(term => /^[a-z]/.test(term)) ? 0 : score }
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score)
  const best = scored[0]?.score ?? 0
  return scored.filter(item => item.score >= Math.min(best, 1000) / 2).map(item => item.row)
}

const refusing = /(?<![分区特类个级])别|不要|不用|不准|不许|勿|\b(?:don['’]?t|do not|not|never|avoid)\b/i
const switching = /会话|对话|换到|换去|切到|切换|换回|回到|\b(?:session|conversation|chat|switch|resume)\b/i
/** Whether these words themselves call for this very session, by its id or its full name. In doubt, no: then the user is asked. */
export function calls(text: string, row: Named, others: Named[], people: string[] = []): boolean {
  const clauses = text.slice(0, 4000).split(/[，,。；;！!？?\n]/)
  const open = clauses.filter(clause => !refusing.test(clause))
  const ids = open.flatMap(clause => clause.match(idPart) ?? []).map(id => id.toLowerCase())
  const hit = (id: string, one: Named) => one.session_ref.toLowerCase().includes(id)
  if (ids.some(id => hit(id, row) && !others.some(other => hit(id, other)))) return true
  const title = row.title?.trim(), name = flat(title ?? '')
  if (!title || nameless(row)) return false
  // Another of the same name, or a longer one said that merely contains this name.
  if (others.some(other => { const its = flat(other.title ?? ''); return its === name || its.length > name.length && its.includes(name) && flat(text).includes(its) })) return false
  const quoted = ['「」', '『』', '“”', '""', "''", '《》', '【】', '‘’'].map(pair => pair[0] + title + pair[1])
  return open.some(clause => quoted.some(mark => clause.includes(mark))) && switching.test(text)
    // Calling a member is not calling for a session that happens to bear its name.
    || name.length >= 4 && !people.some(who => flat(who) === name) && open.some(clause => flat(clause).includes(name) && switching.test(clause))
}

/** One session as a member reads it. What is empty or follows from the rest is left out: it is read on many turns. */
export function card(entry: Record<string, any>, id: string) {
  const { revision, usage, usage_at, created_at, last_used, writer_state, occupied, assigned, access, context, ...rest } = entry
  const kept = Object.entries({ ...rest, id, created_at: created_at?.slice(0, 10), last_used: last_used?.slice(0, 16), context: context?.status === 'reported' ? context : null, ...(assigned ? { assigned } : {}), ...(entry.origin === 'user' ? { access } : {}) })
    .filter(([, value]) => value !== null && value !== undefined && !(Array.isArray(value) && !value.length))
  return Object.fromEntries(kept) as { key: string; id: string } & Record<string, any>
}
export const brief = (row: Named & { domain?: string; last_used: string | null }) =>
  ({ id: row.session_ref, name: (row.purpose || row.title || '').slice(0, 60), domain: row.domain ?? 'cli', folder: folder(row.cwd), last_used: row.last_used?.slice(0, 10) })
