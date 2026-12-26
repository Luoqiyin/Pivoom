import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { words, type Language } from './language.mts'
import { publicReply } from './projection.mjs'
import { countLines, lineDiff } from './line-diff.mts'
import { keepPictures } from './process-store.mts'
import { actLines, type RawAct } from './screen-acts.mts'
import type { ProcessActivity, StepDetail, StepPicture } from '../shared/process.mts'

/** One thing a platform reports of a turn at work, in the platform's own order. Saying the same id again updates it. */
export type ProcessItem =
  | { id: string; type: 'speech'; text: string; phase?: 'streaming' | 'complete'; thought?: boolean }
  | { id: string; type: 'step'; verb: Verb; target?: string | null; status: ProcessActivity['status']; startedAt?: string; endedAt?: string | null; detail?: StepDetail; acts?: RawAct[]; pictures?: StepPicture[] }
export type Verb = 'read' | 'write' | 'create' | 'search' | 'run' | 'open' | 'web' | 'ask' | 'other'

const KIND: Record<Verb, ProcessActivity['kind']> = { read: 'read', write: 'write', create: 'write', search: 'search', run: 'run', open: 'read', web: 'search', ask: 'other', other: 'other' }
export const verbs = new Set(Object.keys(KIND))
const OPEN = new Set(['running', 'waiting'])
const QUIET_MS = 400
const LIMIT = 2000 // one turn never keeps more than this many entries

// The answer handed to Pivoom is not something said along the way.
const ENVELOPE = /(?:^|\n)[^\S\n]*(?:```(?:json)?[^\S\n]*\n[^\S\n]*)?\{(?=[^\n]*"(?:attempt|kind|reply)"\s*:)[\s\S]*$/

export function spoken(text: string, language: Language): string | null {
  const said = text.replace(ENVELOPE, '').trim()
  if (!said) return null
  return publicReply(Array.from(said).slice(0, 16000).join(''), language)?.reply ?? null
}

const FIELD = 6000, OUTPUT = 8000, CHANGES = 20
/** The beginning and, longer, the end: that is where a run says how it went. */
function clip(text: string, most: number) {
  if (text.length <= most) return text
  const signs = Array.from(text.length > most * 40 ? text.slice(0, most) + text.slice(-most) : text)
  const head = Math.floor(most / 3)
  return signs.length <= most ? text : signs.slice(0, head).join('') + '\n…\n' + signs.slice(head - most).join('')
}
export function cleanDetail(detail: StepDetail | undefined, language: Language, fresh = false, acts: string[] = []): StepDetail | null {
  if (!detail && acts.length < 2) return null
  detail ??= {}
  const clean = (value: unknown, most = FIELD) => typeof value === 'string' && value.trim() ? publicReply(clip(value.replace(/\u001b\[[\d;]*[A-Za-z]/g, ''), most), language)?.reply : undefined
  const result: StepDetail = {}
  for (const key of ['command', 'path', 'query', 'text'] as const) { const value = clean(detail[key], key === 'text' ? 16000 : FIELD); if (value) result[key] = value }
  const output = clean(detail.output, OUTPUT)
  if (output) result.output = output
  let added = 0, removed = 0
  const changes = (detail.changes ?? []).slice(0, CHANGES).flatMap((change) => {
    const whole = change.diff ?? (change.old || change.new ? lineDiff(change.old ?? '', change.new ?? '') : ''), count = countLines(whole)
    added += count.added; removed += count.removed
    const path = clean(change.path), kept = clean(whole)
    // The first line's own indent, which cleaning takes for empty space.
    const diff = kept && /^[ \t]*/.exec(whole)![0] + kept.trimStart()
    return path || diff ? [{ ...(path ? { path } : {}), ...(diff ? { diff } : {}) }] : []
  })
  if (changes.length) result.changes = changes
  // A file written whole over another one: how much of it is new nobody said.
  const told = Number.isSafeInteger(detail.added) && Number.isSafeInteger(detail.removed)
  if (told) ({ added, removed } = detail as { added: number; removed: number })
  if ((added || removed) && (told || fresh || (detail.changes ?? []).every((one) => one.diff || one.old))) Object.assign(result, { added, removed })
  if (acts.length > 1) result.acts = acts.flatMap((line) => clean(line, 200) ?? [])
  return Object.keys(result).length ? result : null
}

export function stepSummary(verb: Verb, target: string | null | undefined, language: Language) {
  const what = typeof target === 'string' ? publicReply(target.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').slice(0, 400), language)?.reply : null
  const line = words(language).steps[verb] + (what ? ' ' + what : '')
  return line.length <= 240 ? line : Array.from(line.slice(0, 238)).slice(0, -1).join('') + '…'
}

/**
 * Keeps what one turn says and does while it works, for the user's eyes only. Rows are refused once the message was
 * withdrawn or the turn was mixed with something else; then the writer goes quiet and the turn itself is untouched.
 */
export class ProcessWriter {
  #db: DatabaseSync
  #attempt: string
  #language: Language
  #changed: () => void
  #scope = randomUUID()
  #rows = new Map<string, { seq: number; print: string; startedAt: string; event: string; pictured?: boolean }>()
  #next: number
  #closed = false
  #timer: ReturnType<typeof setTimeout> | null = null
  #toldAt = -QUIET_MS

  constructor(db: DatabaseSync, attempt: string, language: Language, changed: () => void) {
    this.#db = db
    this.#attempt = attempt
    this.#language = language
    this.#changed = changed
    // A turn that goes on after a lookup writes under what it already said.
    this.#next = Number((db.prepare('SELECT coalesce(max(seq),0) last FROM process_entries WHERE attempt_id=?').get(attempt) as { last: number }).last) + 1
  }

  write(items: ProcessItem[]) {
    if (this.#closed) return
    let news = false
    try {
      for (const item of items) news = this.#one(item) || news
    } catch { this.#closed = true }
    if (news) this.#tell()
  }

  #one(item: ProcessItem) {
    const now = new Date().toISOString()
    const known = this.#rows.get(item.id)
    if (!known && this.#next > LIMIT) return false
    let row: [text: string, status: string, kind: string | null, started: string | null, ended: string | null]
    let detail: StepDetail | null = null
    if (item.type === 'speech') {
      const text = spoken(item.text, this.#language)
      if (!text) return false
      // Of a thought only the beginning is on the line; the rest is there once it is opened.
      const line = item.thought ? Array.from(text.replace(/\s+/g, ' ')).slice(0, 160).join('') : text
      if (item.thought) detail = { text }
      row = [line, item.phase ?? 'complete', null, null, null]
    } else {
      const acts = actLines(item.acts ?? [], this.#language)
      detail = cleanDetail(item.detail, this.#language, item.verb === 'create', acts)
      const started = known?.startedAt ?? time(item.startedAt) ?? now
      const line = acts.length ? publicReply(acts.length > 1 ? words(this.#language).acts.more(acts.slice(0, 2).join(' · '), acts.length) : acts[0]!, this.#language)?.reply : null
      row = [line || stepSummary(item.verb, item.target, this.#language), item.status, KIND[item.verb], started,
        OPEN.has(item.status) ? null : later(started, time(item.endedAt) ?? now)]
    }
    // The end of a step is stamped once: the same news twice is no news.
    const more = detail && JSON.stringify(detail)
    const print = [...row.slice(0, 3), more].join('\u0000')
    const pictures = item.type === 'step' && !known?.pictured ? item.pictures ?? [] : []
    if (known?.print === print && !pictures.length) return false
    if (known) {
      this.#db.prepare('UPDATE process_entries SET text=?,status=?,kind=?,started_at=?,ended_at=?,detail=coalesce(?,detail) WHERE attempt_id=? AND seq=?').run(...row, more, this.#attempt, known.seq)
      known.print = print
      if (pictures.length) known.pictured = keepPictures(this.#db, known.event, pictures) > 0
    } else {
      const seq = this.#next, event = randomUUID()
      this.#db.prepare('INSERT INTO process_entries(attempt_id,seq,event_id,type,item_id,created_at,text,status,kind,started_at,ended_at,detail,thought) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(this.#attempt, seq, event, item.type === 'speech' ? 'speech' : 'activity', this.#scope + ':' + item.id, now, ...row, more, item.type === 'speech' && item.thought ? 1 : 0)
      this.#next++
      this.#rows.set(item.id, { seq, print, event, startedAt: row[3] ?? now, pictured: pictures.length > 0 && keepPictures(this.#db, event, pictures) > 0 })
    }
    return true
  }

  // At most one word every so often, and never silence about the last thing.
  #tell() {
    if (this.#timer) return
    const wait = this.#toldAt + QUIET_MS - performance.now()
    if (wait <= 0) return this.#say()
    this.#timer = setTimeout(() => { this.#timer = null; this.#say() }, wait)
    this.#timer.unref?.()
  }

  #say() {
    this.#toldAt = performance.now()
    try { this.#changed() } catch { /* the room may be gone */ }
  }

  close() {
    this.#closed = true
    if (this.#timer) { clearTimeout(this.#timer); this.#timer = null; this.#say() }
  }
}

function time(value: unknown) {
  const at = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(at) ? new Date(at).toISOString() : null
}
const later = (a: string, b: string) => a > b ? a : b
