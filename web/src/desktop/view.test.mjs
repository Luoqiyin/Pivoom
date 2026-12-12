import test from 'node:test'
import assert from 'node:assert/strict'
import { TIERS, attemptView, coreText, deliveryDetail, deliveryRows, errorText, memberProblem, memberState, pausedAttempt, quotaText, routeText, timeText } from './view.js'

const base = { state: 'running', control: null, amendment_state: null, checkpoint: null }
const a = { member_id: 'a', display_name: '深白', state: 'ready' }
const b = { member_id: 'b', display_name: '青竹', state: 'busy' }
const nameOf = (id) => ({ a: '深白', b: '青竹' })[id]

test('a stop request never reads as stopped', () => {
  const asked = attemptView({ ...base, control: 'stop_now' }, '青竹')
  assert.match(asked.text, /等它确认/)
  assert.deepEqual(asked.actions, [])
  assert.deepEqual(attemptView({ ...base, control: 'stop_checkpoint' }, '青竹').actions, ['stop_now'], 'finishing can still be cut short')
  assert.match(attemptView({ ...base, state: 'stopped', checkpoint: { progress: '一半', next: '继续' } }, '青竹').text, /^已停下.*一半.*继续/)
})

test('every outcome without a reply says why, and only the risky ones warn', () => {
  assert.equal(attemptView({ ...base, state: 'replied' }, 'x'), null)
  assert.ok(!attemptView({ ...base, state: 'legitimate_silence' }, 'x').warn)
  for (const state of ['withheld', 'unknown_outcome']) assert.ok(attemptView({ ...base, state }, 'x').warn)
  assert.deepEqual(attemptView({ ...base, state: 'unknown_outcome' }, 'x').actions, ['settle'])
  assert.match(attemptView({ ...base, state: 'withheld', reason: 'answer_too_long' }, 'x').text, /太长/)
  assert.ok(!attemptView({ ...base, state: 'withheld', reason: 'checkpoint_missing', reply_message_id: 'm' }, 'x').warn, 'the reply did arrive')
  assert.match(attemptView({ ...base, state: 'ended_without_reply', reason: 'max_tokens' }, 'x').text, /长度上限/)
  assert.match(attemptView({ ...base, state: 'replied', reason: 'redacted' }, 'x').text, /遮住/)
  assert.match(attemptView({ ...base, amendment_state: 'requested' }, 'x').text, /还没确认收到/)
})

test('the input line explains who reads the message', () => {
  const lobby = { kind: 'lobby', state: 'active' }
  assert.match(routeText(lobby, [a, b], []), /接不接由他决定/)
  assert.match(routeText(lobby, [a, b], [a]), /请 深白 看全文，其他成员只收到一行摘要/)
  assert.equal(routeText(lobby, [a, b], [a, b]), '请 深白、青竹 看全文')
  assert.equal(routeText(lobby, [a], [], [b]), '青竹 现在连不上，看不到这条')
  assert.match(routeText(lobby, [a], [a], [b]), /深白 看全文。青竹 现在连不上/)
  assert.match(routeText(lobby, [], []), /先留在这里/)
  assert.match(routeText({ kind: 'direct' }, [a], []), /只有 深白 能看到/)
  assert.match(routeText({ kind: 'room', state: 'archived' }, [a], []), /只能看/)
})

test('rows under a message show progress once and leave summaries to the detail page', () => {
  const attempts = [{ ...base, attempt_id: 't', message_id: 'm2', member_id: 'a' }]
  const first = { message_id: 'm1', deliveries: [{ member_id: 'a', mode: 'full', state: 'running', attempt_id: 't' }] }
  const last = { message_id: 'm2', deliveries: [{ member_id: 'a', mode: 'full', state: 'running', attempt_id: 't' }, { member_id: 'b', mode: 'summary', state: 'waiting' }] }
  assert.match(deliveryRows(first, attempts, nameOf)[0].text, /和下面那条一起/)
  const rows = deliveryRows(last, attempts, nameOf)
  assert.equal(rows.length, 1)
  assert.ok(rows[0].actions.includes('stop_now'))
  assert.match(deliveryRows({ message_id: 'm3', deliveries: [{ member_id: 'b', mode: 'full', state: 'queued' }] }, [], nameOf)[0].text, /排着/)
  const declined = [{ ...base, state: 'legitimate_silence', attempt_id: 'd', message_id: 'm4' }]
  assert.match(deliveryRows({ message_id: 'm4', deliveries: [{ member_id: 'b', mode: 'duty', attempt_id: 'd' }] }, declined, nameOf)[0].text, /没有接/)
  assert.deepEqual(deliveryRows({ message_id: 'm5' }, [], nameOf), [], 'older cores send no deliveries')
  assert.match(deliveryDetail({ mode: 'summary', state: 'waiting' }).got, /摘要/)
})

test('members, tiers and quota never claim more than was read', () => {
  for (const state of ['loading', 'ready', 'busy', 'paused', 'unknown', 'unavailable', 'new_state']) assert.equal(typeof memberState({ state }), 'string')
  assert.equal(memberProblem(b), '', 'busy members still receive messages')
  assert.match(memberProblem({ state: 'unavailable', reason: 'expired', display_name: 'x' }), /到期/)
  assert.deepEqual(TIERS.map((tier) => tier.id), ['observe', 'limited', 'trusted', 'full'])
  assert.equal(quotaText({ window: 'week', used_percent: null }).value, '没读到')
  assert.equal(quotaText({ window: 'week', used_percent: 41.6 }).value, '已用 42%')
})

test('unsure results are not reported as failures', () => {
  assert.match(errorText('timeout'), /不确定/)
  assert.match(errorText('whatever'), /没有成功/)
  assert.match(coreText({ status: 'stopped', error: 'already_running' }), /另一处/)
  assert.equal(pausedAttempt([{ control: null }, { control: 'stop_now', attempt_id: 'a' }]).attempt_id, 'a')
  assert.equal(timeText('bad'), '')
})
