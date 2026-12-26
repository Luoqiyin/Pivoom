// Messages the user has sent but the core has not confirmed. Kept on this computer in order; each keeps its own
// request id, so trying again can never post it twice. Only plain messages go here, never stop or permission requests.
import type { AttachmentId, CallResult, ErrorCode, MemberId, MessageId, SpaceId } from '../../../shared/index.mts'

const KEY = 'pivoom_desktop_outbox_v1'

/** A message as it is sent: what postMessage takes. */
export interface OutgoingMessage {
  space_id: SpaceId
  client_request_id: string
  body: string
  mentioned_member_ids?: MemberId[]
  reply_to_message_id?: MessageId | null
  attachment_ids?: AttachmentId[]
  private_memory?: boolean
  pick?: number
}

export interface OutboxItem extends OutgoingMessage {
  /** What the files are called, for showing them. */
  attachments?: { attachment_id: AttachmentId; name: string }[]
  error: ErrorCode | null
}

export class Outbox {
  #storage: Storage
  #busy = false
  items: OutboxItem[] = []

  constructor(storage: Storage) {
    this.#storage = storage
    try { this.items = JSON.parse(storage.getItem(KEY) ?? 'null') } catch { /* unreadable: start empty */ }
    if (!Array.isArray(this.items)) this.items = []
  }

  #save() {
    try { this.#storage.setItem(KEY, JSON.stringify(this.items)) } catch { /* still held in memory */ }
  }

  // attachments is what the files are called, for showing them; the files themselves are with the core already.
  add(item: Omit<OutboxItem, 'error'>) { this.items.push({ ...item, error: null }); this.#save() }
  remove(id: string) { this.items = this.items.filter((item) => item.client_request_id !== id); this.#save() }

  // Sends in order and stops at the first unclear result (returns false). post(item) resolves like a core call.
  async flush(post: (message: OutgoingMessage) => Promise<CallResult<unknown>>, unsure: (error: ErrorCode) => boolean) {
    if (this.#busy) return
    this.#busy = true
    try {
      let item: OutboxItem | undefined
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
