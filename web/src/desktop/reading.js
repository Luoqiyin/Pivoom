// Which messages are on the page and how far they have been read. Pure functions, no DOM.

// The newest page from the core, behind the older ones already fetched. Without a message in common there is a gap
// between the two, so the older ones go.
export function merge(held, page) {
  const at = page.length ? held.findIndex((message) => message.message_id === page[0].message_id) : -1
  return { messages: at > 0 ? [...held.slice(0, at), ...page] : page, kept: at > 0 }
}

const indexOf = (messages, id) => (id ? messages.findLastIndex((message) => message.message_id === id) : -1)

// Index of the last message that has been read: where the core has it, or further down where the reader has got to
// since. -1: nothing on the page has been read.
export function readAt(messages, space, reached) {
  const first = space?.first_unread_message_id
  return Math.max(first ? Math.max(-1, indexOf(messages, first) - 1) : messages.length - 1, indexOf(messages, reached))
}
