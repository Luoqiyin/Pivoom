// The order someone gave the directory by dragging: one list of ids for the groups, one for the entries of each group.
// Kept on this computer. What was never moved keeps its usual place behind what was.
const KEY = 'pivoom_desktop_order_v1'

export class Order {
  #storage
  #lists = {}

  constructor(storage) {
    this.#storage = storage
    try {
      const kept = JSON.parse(storage.getItem(KEY))
      for (const [name, ids] of Object.entries(kept || {})) if (Array.isArray(ids)) this.#lists[name] = ids.filter((id) => typeof id === 'string')
    } catch { /* unreadable: the usual order */ }
  }

  sort(name, list, idOf) {
    const places = new Map((this.#lists[name] || []).map((id, i) => [id, i]))
    const place = (entry) => places.get(idOf(entry)) ?? Infinity
    return list.map((entry, i) => [entry, i]).sort(([a, i], [b, j]) => (place(a) === place(b) ? i - j : place(a) - place(b))).map(([entry]) => entry)
  }

  // shown: everything on screen in this list. moved: the part that was rearranged, in its new order; it takes the
  // places this part had. Ids that are not on screen right now keep their order behind the rest.
  set(name, shown, moved) {
    const part = new Set(moved)
    const next = [...moved]
    const ids = shown.map((id) => (part.has(id) ? next.shift() : id))
    this.#lists[name] = [...ids, ...(this.#lists[name] || []).filter((id) => !ids.includes(id))]
    try { this.#storage.setItem(KEY, JSON.stringify(this.#lists)) } catch { /* still held in memory */ }
  }
}

// Keeps pinned rooms strictly above unpinned rooms while preserving saved relative order within each band.
export function splitPinned(order, name, list, idOf, isPinned) {
  const pinned = order.sort(name, list.filter(isPinned), idOf)
  const rest = order.sort(name, list.filter((entry) => !isPinned(entry)), idOf)
  return { pinned, rest, all: [...pinned, ...rest] }
}

// Moves a newly pinned room to the front of the pinned band without scrambling existing saved order.
export function pinFirst(order, name, shown, id) {
  const without = shown.filter((each) => each !== id)
  order.set(name, [id, ...without], [id, ...without])
}
