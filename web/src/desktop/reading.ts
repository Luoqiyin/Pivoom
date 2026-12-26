// Which messages are on the page and how far they have been read. Pure functions, no DOM.
import type { MessageId, Space } from '../../../shared/index.mts'

type Held = { message_id: MessageId }

// The newest page from the core, behind the older ones already fetched. Without a message in common there is a gap
// between the two, so the older ones go.
export function merge<M extends Held>(held: M[], page: M[]) {
  const first = page[0]
  const at = first ? held.findIndex((message) => message.message_id === first.message_id) : -1
  return { messages: at > 0 ? [...held.slice(0, at), ...page] : page, kept: at > 0 }
}

const indexOf = (messages: Held[], id: MessageId | null | undefined) => (id ? messages.findLastIndex((message) => message.message_id === id) : -1)

// Index of the last message that has been read: where the core has it, or further down where the reader has got to
// since. -1: nothing on the page has been read.
export function readAt(messages: Held[], space: Pick<Space, 'first_unread_message_id'> | null | undefined, reached: MessageId | null | undefined) {
  const first = space?.first_unread_message_id
  return Math.max(first ? Math.max(-1, indexOf(messages, first) - 1) : messages.length - 1, indexOf(messages, reached))
}
