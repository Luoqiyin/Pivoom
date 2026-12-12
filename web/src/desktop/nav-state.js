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
