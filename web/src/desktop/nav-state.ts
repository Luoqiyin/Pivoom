// Pure helpers for per-space draft detection, scroll-position memory, and navigation back-stack.

import type { AttachmentLimits } from '../../../shared/index.mts'

export function hasDraft(draft: { text?: string | null; replyTo?: { message_id?: string | null } | null } | null | undefined, attachmentCount = 0) {
  if (attachmentCount > 0) return true
  if (!draft) return false
  return Boolean(String(draft.text || '').trim() || draft.replyTo?.message_id)
}

/** Where a space was left: the message at the top, and how far it was scrolled past. */
export type Spot = { id: string; offset: number }

export class ScrollMemory {
  #spots = new Map<string, Spot>()

  save(spaceId: string, spot: { id?: string | null; offset?: number } | null | undefined) {
    if (!spaceId) return
    if (spot && spot.id) this.#spots.set(spaceId, { id: spot.id, offset: Number(spot.offset) || 0 })
    else this.#spots.delete(spaceId)
  }

  get(spaceId: string) {
    return this.#spots.get(spaceId) || null
  }

  clear(spaceId: string) {
    this.#spots.delete(spaceId)
  }
}

export type NavEntry = { kind: string; spaceId: string | null }

export class NavStack {
  #items: NavEntry[] = []
  #limit: number

  constructor(limit = 20) {
    this.#limit = limit
  }

  push(entry: { kind?: string; spaceId?: string | null } | null | undefined) {
    if (!entry || !entry.kind) return
    const spaceId = entry.spaceId || null
    const prev = this.#items[this.#items.length - 1]
    if (prev && prev.kind === entry.kind && prev.spaceId === spaceId) return
    this.#items.push({ kind: entry.kind, spaceId })
    if (this.#items.length > this.#limit) this.#items.shift()
  }

  pop(isValid: (entry: NavEntry) => boolean = () => true): NavEntry | null {
    while (this.#items.length) {
      const next = this.#items.pop()!
      if (isValid(next)) return next
    }
    return null
  }

  peek() {
    return this.#items[this.#items.length - 1] || null
  }

  get length() {
    return this.#items.length
  }
}

export function buildSnippet(text: unknown, query: unknown, contextBefore = 8) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim()
  const q = String(query || '').trim()
  if (!q) return { before: clean, match: '', after: '' }
  const idx = clean.toLowerCase().indexOf(q.toLowerCase())
  if (idx < 0) return { before: clean, match: '', after: '' }
  const start = Math.max(0, idx - contextBefore)
  const prefix = start > 0 ? '…' : ''
  return {
    before: prefix + clean.slice(start, idx),
    match: clean.slice(idx, idx + q.length),
    after: clean.slice(idx + q.length),
  }
}

export function normalizeMenuItems<T>(items: readonly (T | '---' | null | undefined | false)[] | null | undefined) {
  const out: (T | '---')[] = []
  for (const item of items || []) {
    if (!item) continue
    if (item === '---') {
      if (out.length && out[out.length - 1] !== '---') out.push('---')
    } else {
      out.push(item)
    }
  }
  while (out.length && out[out.length - 1] === '---') out.pop()
  return out
}

export function suggestRoomTitle(plainText: unknown, maxChars = 14) {
  let text = String(plainText || '').replace(/\s+/g, ' ').trim()
  text = text.replace(/^(?:@[^\s]+\s+)+/, '').trim()
  if (!text) return ''
  const firstClause = text.split(/[。！？!?；;\n]/)[0]?.trim() || text
  const cut = firstClause.length <= maxChars ? firstClause : firstClause.slice(0, maxChars).trim()
  return cut.replace(/[，,、：:（(\-—\s]+$/, '')
}

export function formatFileSize(bytes: unknown) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

// What to do with a file, by the core's limits: 'send' it, 'redraw' a picture first, or only name its 'path' because
// the core does not take it.
export function fileRoute({ name, size, type }: { name: string; size: number; type: string }, limits: Partial<Pick<AttachmentLimits, 'types' | 'image_bytes' | 'file_bytes'>> | null | undefined) {
  if (!limits?.types) return 'send'
  const kind = limits.types[String(name).split('.').pop()?.toLowerCase() ?? '']
  if (String(kind ?? type).startsWith('image/')) {
    if (type === 'image/svg+xml') return 'path'
    return kind && size <= (limits.image_bytes ?? 0) ? 'send' : 'redraw'
  }
  return kind && size > 0 && size <= (limits.file_bytes ?? Infinity) ? 'send' : 'path'
}

export function formatDuration(ms: unknown) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const m = String(Math.floor(total / 60)).padStart(2, '0')
  const s = String(total % 60).padStart(2, '0')
  return `${m}:${s}`
}

export function quoteFilePath(path: unknown) {
  const text = String(path || '').trim()
  if (!text) return ''
  return /\s/.test(text) ? `"${text}"` : text
}
