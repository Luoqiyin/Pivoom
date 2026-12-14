// Pure helpers for per-space draft detection, scroll-position memory, and navigation back-stack.

export function hasDraft(draft, attachmentCount = 0) {
  if (attachmentCount > 0) return true
  if (!draft) return false
  return Boolean(String(draft.text || '').trim() || draft.replyTo?.message_id)
}

export class ScrollMemory {
  #spots = new Map()

  save(spaceId, spot) {
    if (!spaceId) return
    if (spot && spot.id) this.#spots.set(spaceId, { id: spot.id, offset: Number(spot.offset) || 0 })
    else this.#spots.delete(spaceId)
  }

  get(spaceId) {
    return this.#spots.get(spaceId) || null
  }

  clear(spaceId) {
    this.#spots.delete(spaceId)
  }
}

export class NavStack {
  #items = []
  #limit

  constructor(limit = 20) {
    this.#limit = limit
  }

  push(entry) {
    if (!entry || !entry.kind) return
    const spaceId = entry.spaceId || null
    const prev = this.#items[this.#items.length - 1]
    if (prev && prev.kind === entry.kind && prev.spaceId === spaceId) return
    this.#items.push({ kind: entry.kind, spaceId })
    if (this.#items.length > this.#limit) this.#items.shift()
  }

  pop(isValid = () => true) {
    while (this.#items.length) {
      const next = this.#items.pop()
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

export function buildSnippet(text, query, contextBefore = 8) {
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

export function normalizeMenuItems(items) {
  const out = []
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

export function suggestRoomTitle(plainText, maxChars = 14) {
  let text = String(plainText || '').replace(/\s+/g, ' ').trim()
  text = text.replace(/^(?:@[^\s]+\s+)+/, '').trim()
  if (!text) return ''
  const firstClause = text.split(/[。！？!?；;\n]/)[0].trim() || text
  const cut = firstClause.length <= maxChars ? firstClause : firstClause.slice(0, maxChars).trim()
  return cut.replace(/[，,、：:（(\-—\s]+$/, '')
}

export function formatFileSize(bytes) {
  const n = Number(bytes)
  if (!Number.isFinite(n) || n < 0) return ''
  if (n < 1024) return `${Math.round(n)} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

// What to do with a file, by the core's limits: 'send' it, 'redraw' a picture first, or only name its 'path' because
// members could not be given its contents anyway.
export function fileRoute({ name, size, type }, limits) {
  if (!limits?.types) return 'send'
  const kind = limits.types[String(name).split('.').pop().toLowerCase()]
  if (String(kind ?? type).startsWith('image/')) {
    if (type === 'image/svg+xml') return 'path'
    return kind && size <= limits.image_bytes ? 'send' : 'redraw'
  }
  return kind && size > 0 && size <= limits.turn_text_bytes && !limits.local_only_types?.includes(kind) ? 'send' : 'path'
}

export function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const m = String(Math.floor(total / 60)).padStart(2, '0')
  const s = String(total % 60).padStart(2, '0')
  return `${m}:${s}`
}

export function quoteFilePath(path) {
  const text = String(path || '').trim()
  if (!text) return ''
  return /\s/.test(text) ? `"${text}"` : text
}
