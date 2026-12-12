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
