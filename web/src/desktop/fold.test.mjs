import test from 'node:test'
import assert from 'node:assert/strict'
import { foldReviews, foldLabel } from './fold.ts'

const HUMAN = 'me'
const msg = (message_id, author_id, reply_to_message_id = null, mentioned_member_ids = []) => ({ message_id, author_id, reply_to_message_id, mentioned_member_ids })
const work = (result_message_id, message_id = 'q', space_id = 'lobby') => ({ result_message_id, origin: { space_id, message_id } })
const opts = { human: HUMAN, space: 'lobby' }

const chain = [
  msg('q', HUMAN),
  msg('ask', 'codex', 'q', ['agy']),
  msg('check', 'agy', 'ask', ['codex']),
  msg('answer', 'codex', 'check'),
]

test('ask and check fold under the answer', () => {
  const { hidden, hosts } = foldReviews(chain, [work('answer')], opts)
  assert.deepEqual([...hidden.keys()], ['ask', 'check'])
  assert.equal(hidden.get('check'), 'answer')
  assert.deepEqual(hosts.get('answer').steps.map((m) => m.message_id), ['ask', 'check'])
  assert.deepEqual(hosts.get('answer').checkers, ['agy'])
})

test('nothing folds before the answer exists or without a finished work item', () => {
  assert.equal(foldReviews(chain.slice(0, 3), [work('answer')], opts).hidden.size, 0)
  assert.equal(foldReviews(chain, [], opts).hidden.size, 0)
  assert.equal(foldReviews(chain, [{ origin: { space_id: 'lobby', message_id: 'q' } }], opts).hidden.size, 0)
})

test('a step that names the user or comes from the user stays in place', () => {
  const toUser = [chain[0], msg('ask', 'codex', 'q', ['agy', HUMAN]), chain[2], chain[3]]
  assert.equal(foldReviews(toUser, [work('answer')], opts).hidden.size, 0)
  const userIn = [chain[0], chain[1], msg('check', HUMAN, 'ask', ['codex']), chain[3]]
  assert.equal(foldReviews(userIn, [work('answer')], opts).hidden.size, 0)
})

test('a chain that does not lead back to the question stays in place', () => {
  const broken = [chain[0], msg('ask', 'codex', 'elsewhere', ['agy']), chain[2], chain[3]]
  assert.equal(foldReviews(broken, [work('answer')], opts).hidden.size, 0)
  assert.equal(foldReviews(chain, [work('answer', 'q', 'room')], opts).hidden.size, 0)
})

test('an answer straight under the question has nothing to fold', () => {
  const plain = [msg('q', HUMAN), msg('answer', 'codex', 'q')]
  assert.equal(foldReviews(plain, [work('answer')], opts).hosts.size, 0)
})

test('label names who checked and how many steps', () => {
  const { hosts } = foldReviews(chain, [work('answer')], opts)
  const names = { agy: 'Antigravity' }
  assert.equal(foldLabel(hosts.get('answer'), (id) => names[id], false), '经 Antigravity 核对 · 看过程（2 条）')
  assert.equal(foldLabel(hosts.get('answer'), (id) => names[id], true), '经 Antigravity 核对 · 收起过程')
})
