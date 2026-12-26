// Which messages the user put aside: places only, zero DOM. The words stay with the core, so a message that is
// withdrawn is gone here too.

/** One message put aside: where it is and who said it, never its words. */
export interface SavedItem {
  message_id: string
  space_id: string
  space_title: string
  author_id: string
  author_name: string
  created_at: string
  saved_at: string
}

const DEFAULT_KEY = 'pivoom_desktop_saved_v1'
const MAX_ITEMS = 200

function safeRead(storage: Storage | null, key: string): SavedItem[] {
  try {
    const raw = storage?.getItem?.(key)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item) => item && typeof item.message_id === 'string' && typeof item.space_id === 'string').map(({ body: _body, ...item }) => item)
  } catch {
    return []
  }
}

export class SavedStore {
  storage: Storage | null
  key: string
  items: SavedItem[]

  constructor(storage: Storage | null = null, key = DEFAULT_KEY) {
    this.storage = storage
    this.key = key
    this.items = safeRead(storage, key)
  }

  _persist() {
    try {
      this.storage?.setItem?.(this.key, JSON.stringify(this.items))
    } catch {
      // Ignore storage quota or private-mode failures.
    }
  }

  list() {
    return this.items.map((item) => ({ ...item }))
  }

  count() {
    return this.items.length
  }

  has(messageId: string) {
    return this.items.some((item) => item.message_id === messageId)
  }

  add(entry: Partial<SavedItem> | null | undefined) {
    if (!entry?.message_id || !entry?.space_id) return false
    const clean: SavedItem = {
      message_id: String(entry.message_id),
      space_id: String(entry.space_id),
      space_title: String(entry.space_title || ''),
      author_id: String(entry.author_id || ''),
      author_name: String(entry.author_name || ''),
      created_at: entry.created_at || new Date().toISOString(),
      saved_at: entry.saved_at || new Date().toISOString(),
    }
    this.items = [clean, ...this.items.filter((item) => item.message_id !== clean.message_id)].slice(0, MAX_ITEMS)
    this._persist()
    return true
  }

  remove(messageId: string) {
    const before = this.items.length
    this.items = this.items.filter((item) => item.message_id !== messageId)
    if (this.items.length === before) return false
    this._persist()
    return true
  }

  toggle(entry: Partial<SavedItem> | null | undefined) {
    if (!entry?.message_id) return false
    if (this.has(entry.message_id)) {
      this.remove(entry.message_id)
      return false
    }
    this.add(entry)
    return true
  }

  filter({ query = '', spaceId = '' }: { query?: string; spaceId?: string } = {}, wordsOf: (item: SavedItem) => string = () => '') {
    const needle = String(query || '').trim().toLowerCase()
    return this.items.filter((item) => {
      if (spaceId && item.space_id !== spaceId) return false
      if (!needle) return true
      const hay = `${wordsOf(item)} ${item.author_name} ${item.space_title}`.toLowerCase()
      return hay.includes(needle)
    })
  }
}
