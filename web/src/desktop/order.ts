// The order someone gave the directory by dragging: one list of ids for the groups, one for the entries of each group.
// Kept on this computer. What was never moved keeps its usual place behind what was.
const KEY = 'pivoom_desktop_order_v1'

export class Order {
  #storage: Storage
  #lists: Record<string, string[]> = {}

  constructor(storage: Storage) {
    this.#storage = storage
    try {
      const kept: unknown = JSON.parse(storage.getItem(KEY) ?? 'null')
      for (const [name, ids] of Object.entries(kept || {})) if (Array.isArray(ids)) this.#lists[name] = ids.filter((id): id is string => typeof id === 'string')
    } catch { /* unreadable: the usual order */ }
  }

  sort<T>(name: string, list: T[], idOf: (entry: T) => string): T[] {
    const places = new Map((this.#lists[name] || []).map((id, i) => [id, i]))
    const place = (entry: T) => places.get(idOf(entry)) ?? Infinity
    return list.map((entry, i) => [entry, i] as const).sort(([a, i], [b, j]) => (place(a) === place(b) ? i - j : place(a) - place(b))).map(([entry]) => entry)
  }

  // shown: everything on screen in this list. moved: the part that was rearranged, in its new order; it takes the
  // places this part had. Ids that are not on screen right now keep their order behind the rest.
  set(name: string, shown: string[], moved: string[]) {
    const part = new Set(moved)
    const next = [...moved]
    const ids = shown.map((id) => (part.has(id) ? next.shift() ?? id : id))
    this.#lists[name] = [...ids, ...(this.#lists[name] || []).filter((id) => !ids.includes(id))]
    try { this.#storage.setItem(KEY, JSON.stringify(this.#lists)) } catch { /* still held in memory */ }
  }
}

// Keeps pinned rooms strictly above unpinned rooms while preserving saved relative order within each band.
export function splitPinned<T>(order: Order, name: string, list: T[], idOf: (entry: T) => string, isPinned: (entry: T) => boolean) {
  const pinned = order.sort(name, list.filter(isPinned), idOf)
  const rest = order.sort(name, list.filter((entry) => !isPinned(entry)), idOf)
  return { pinned, rest, all: [...pinned, ...rest] }
}

// Moves a newly pinned room to the front of the pinned band without scrambling existing saved order.
export function pinFirst(order: Order, name: string, shown: string[], id: string) {
  const without = shown.filter((each) => each !== id)
  order.set(name, [id, ...without], [id, ...without])
}
