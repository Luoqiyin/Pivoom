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
  }

  #save() {
    try { this.#storage.setItem(KEY, JSON.stringify(this.items)) } catch { /* still held in memory */ }
  }

  // attachments is what the files are called, for showing them; the files themselves are with the core already.
  add(item) { this.items.push({ ...item, error: null }); this.#save() }
  remove(id) { this.items = this.items.filter((item) => item.client_request_id !== id); this.#save() }

  // Sends in order and stops at the first unclear result (returns false). post(item) resolves like a core call.
  async flush(post, unsure) {
    if (this.#busy) return
    this.#busy = true
    try {
      let item
      while ((item = this.items.find((entry) => !entry.error))) {
        const { error: _error, attachments: _attachments, ...message } = item
        const result = await post(message)
        if (result.ok) this.remove(item.client_request_id)
        else if (unsure(result.error)) return false
        else { item.error = result.error; this.#save() }
      }
      return true
    } finally { this.#busy = false }
  }
}
