import assert from 'node:assert/strict'
import test from 'node:test'
import { NavStack, ScrollMemory, hasDraft } from './nav-state.js'

test('hasDraft detects text, quote, or pending attachments, and ignores whitespace-only text', () => {
  assert.equal(hasDraft(null, 0), false)
  assert.equal(hasDraft({ text: '   \n\t ' }, 0), false)
  assert.equal(hasDraft({ text: '半句话' }, 0), true)
  assert.equal(hasDraft({ text: '', replyTo: { message_id: 'm1' } }, 0), true)
  assert.equal(hasDraft({ text: '' }, 1), true)
})

test('ScrollMemory stores, updates, and clears per-space scroll anchors', () => {
  const mem = new ScrollMemory()
  assert.equal(mem.get('lobby'), null)
  mem.save('lobby', { id: 'm12', offset: -24 })
  assert.deepEqual(mem.get('lobby'), { id: 'm12', offset: -24 })
  mem.save('lobby', null)
  assert.equal(mem.get('lobby'), null)
})

test('NavStack deduplicates consecutive entries, caps length, and skips invalid spaces on pop', () => {
  const stack = new NavStack(3)
  stack.push({ kind: 'inbox' })
  stack.push({ kind: 'inbox' })
  assert.equal(stack.length, 1)
  stack.push({ kind: 'space', spaceId: 's1' })
  stack.push({ kind: 'space', spaceId: 's2' })
  stack.push({ kind: 'space', spaceId: 's3' })
  assert.equal(stack.length, 3)
  // s3 invalid -> skips straight to s2
  assert.deepEqual(stack.pop((e) => e.spaceId !== 's3'), { kind: 'space', spaceId: 's2' })
  assert.deepEqual(stack.pop(), { kind: 'space', spaceId: 's1' })
  assert.equal(stack.pop(), null)
})
