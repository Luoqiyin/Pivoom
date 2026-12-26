// Run: node --test web/src/desktop/reading.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { merge, readAt } from './reading.ts'

const list = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => ({ message_id: 'm' + (from + i) }))

test('older pages stay in front of the newest one, unless something is missing between them', () => {
  const joined = merge(list(1, 400), list(205, 404))
  assert.deepEqual([joined.messages.length, joined.kept, new Set(joined.messages.map((message) => message.message_id)).size], [404, true, 404])
  assert.deepEqual(merge(list(1, 200), list(1, 200)), { messages: list(1, 200), kept: false })
  assert.deepEqual(merge(list(1, 200), list(300, 499)), { messages: list(300, 499), kept: false })
  assert.deepEqual(merge([], []), { messages: [], kept: false })
})

test('the place read to comes from the core and only moves on', () => {
  const messages = list(1, 5)
  const space = (first) => ({ first_unread_message_id: first })
  assert.equal(readAt(messages, space('m3')), 1)
  assert.equal(readAt(messages, space('m3'), 'm4'), 3, 'read further since')
  assert.equal(readAt(messages, space('m3'), 'm1'), 1, 'never back')
  assert.equal(readAt(messages, space(null)), 4, 'nothing unread')
  assert.equal(readAt(messages, space('m0')), -1, 'the first unread message is further up than this page')
  assert.equal(readAt([], space(null)), -1)
})
