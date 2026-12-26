// The words for what a member does while at work: no page needed, so they can be checked by themselves.
import type { ProcessActivity, ProcessEntry, ProcessSpeech, ProcessSummary, ProcessThought } from '../../../shared/process.mts'
import { locale, t } from '../i18n/index.ts'
import { stripMarkdown } from './markdown.js'

const QUIET = 120_000 // a member that shows its steps and says nothing for this long is worth a word

export const at = (time: string | null | undefined) => (time ? Date.parse(time) : NaN)

/** Time spent, never finer than it is worth: seconds only within the first hour. */
export function spent(ms: number) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return t('chat.process.seconds', { s: seconds })
  if (seconds < 3600) return t('chat.process.minutes', { m: Math.floor(seconds / 60), s: seconds % 60 })
  return t('chat.process.hours', { h: Math.floor(seconds / 3600), m: Math.floor(seconds % 3600 / 60) })
}

export type Doing = ProcessActivity | ProcessThought
/** Words stand by themselves; what is done between them, thinking included, belongs together. */
export function gather(entries: readonly ProcessEntry[]): (ProcessSpeech | Doing[])[] {
  const groups: (ProcessSpeech | Doing[])[] = []
  for (const entry of entries) {
    const last = groups.at(-1)
    if (entry.type === 'speech') groups.push(entry)
    else if (Array.isArray(last)) last.push(entry)
    else groups.push([entry])
  }
  return groups
}
/** Lines put in and taken out over all of them. */
export function gatheredLines(group: readonly Doing[]) {
  let added = 0, removed = 0
  for (const one of group) if (one.type === 'activity') { added += one.added ?? 0; removed += one.removed ?? 0 }
  return { added, removed }
}
const ORDER = ['run', 'write', 'read', 'search', 'other', 'thought'] as const
/** Many steps on one line: what was done, how often, how long it took and what did not work. */
export function gatheredText(group: readonly Doing[]) {
  const count = new Map<string, number>()
  const files = new Set<string>()
  let took = 0, failed = 0
  for (const one of group) {
    const kind = one.type === 'thought' ? 'thought' : one.kind
    if (one.type === 'activity' && kind === 'write') files.add(one.path?.replace(/\\/g, '/').toLowerCase() ?? one.event_id)
    count.set(kind, (count.get(kind) ?? 0) + 1)
    if (one.type === 'thought') continue
    took += Math.max(0, at(one.ended_at) - at(one.started_at) || 0)
    if (one.status === 'failed') failed += 1
  }
  return [...ORDER.flatMap((kind) => (count.has(kind) ? [t('chat.process.did.' + kind, { count: kind === 'write' ? files.size : count.get(kind)! })] : [])),
    took >= 1000 ? spent(took) : '', failed ? t('chat.process.failed', { count: failed }) : ''].filter(Boolean).join(' · ')
}

/** Not in the language the page speaks, as far as its letters tell. Code and names of files do not count. */
export function foreign(text: string, mine = locale()) {
  const plain = text.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`|https?:\/\/\S+/g, ' ')
  const han = plain.match(/\p{Script=Han}/gu)?.length ?? 0, kana = plain.match(/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0
  const latin = plain.match(/[A-Za-zÀ-ɏЀ-ӿ]{2,}/g)?.length ?? 0
  if (mine === 'zh') return kana > 3 || latin >= 2 && han < latin
  return han + kana > 3 && han + kana > latin
}

/** The newest thing a working member said or did, on one line. */
export function liveText(item: Pick<ProcessSummary, 'state' | 'now'> | undefined, asking = false) {
  if (asking) return t('chat.process.waiting_you')
  const now = item?.now
  if (now?.type === 'activity') return now.status === 'waiting' ? t('chat.process.waiting', { what: now.summary }) : now.summary
  if (now?.type === 'thought') return t('chat.process.thinking', { what: stripMarkdown(now.text).replace(/\s+/g, ' ').trim() })
  return now?.type === 'speech' && stripMarkdown(now.text).replace(/\s+/g, ' ').trim() || t('chat.process.working')
}

/** How long it has been going on, and a word when nothing new came for a while. */
export function sinceText(started: string, last: string | null | undefined, now: number) {
  const gone = now - at(started)
  if (!(gone >= 3000)) return ''
  const still = now - at(last)
  return spent(gone) + (still >= QUIET ? ' · ' + t('chat.process.quiet', { time: spent(still) }) : '')
}

/** What is left of it once the member is done. */
export function doneText(item: ProcessSummary) {
  const took = at(item.ended_at) - at(item.started_at)
  return [
    item.steps ? t('chat.process.steps', { count: item.steps }) : t('chat.process.words', { count: item.speeches }),
    !item.resumed && took >= 1000 ? t('chat.process.took', { time: spent(took) }) : '',
    item.failed ? t('chat.process.failed', { count: item.failed }) : '',
  ].filter(Boolean).join(' · ')
}
