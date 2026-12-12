// Messages the user has sent but the core has not confirmed. Kept on this computer in order; each keeps its own
// request id, so trying again can never post it twice. Only plain messages go here, never stop or permission requests.
const KEY = 'pivoom_desktop_outbox_v1'

export class Outbox {
  #storage
  #busy = false

  constructor(storage) {
    this.#storage = storage
    try { this.items = JSON.parse(storage.getItem(KEY)) } catch { /* unreadable: start empty */ }
    if (!Array.isArray(this.items)) this.items = []
    // Attachments are never stored in localStorage; keep the text and tell the user to re-add them after a restart.
    let changed = false
    for (const item of this.items) {
      if ((item.has_attachments || item.attachment_ids?.length) && !item.error) {
        item.error = 'attachments_lost'
        delete item.attachment_ids
        changed = true
      }
    }
    if (changed) this.#save()
  }

  #save() {
    try {
      const safe = this.items.map(({ attachments: _a, attachment_bytes: _b, ...rest }) => rest)
      this.#storage.setItem(KEY, JSON.stringify(safe))
    } catch { /* still held in memory */ }
  }

  add(item) {
    const has_attachments = Boolean(item.attachment_ids?.length || item.has_attachments)
    this.items.push({ ...item, ...(has_attachments ? { has_attachments: true } : {}), error: null })
    this.#save()
  }
  remove(id) { this.items = this.items.filter((item) => item.client_request_id !== id); this.#save() }

  // Sends in order and stops at the first unclear result (returns false). post(item) resolves like a core call.
  async flush(post, unsure) {
    if (this.#busy) return
    this.#busy = true
    try {
      let item
      while ((item = this.items.find((entry) => !entry.error))) {
        const { error: _error, attachments: _att, has_attachments: _has, ...message } = item
        const result = await post(message)
        if (result.ok) this.remove(item.client_request_id)
        else if (unsure(result.error)) return false
        else { item.error = result.error; this.#save() }
      }
      return true
    } finally { this.#busy = false }
  }
}
