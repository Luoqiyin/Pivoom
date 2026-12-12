import test from 'node:test'
import assert from 'node:assert/strict'
import { attemptView, coreText, errorText, memberState, pausedAttempt, sendOptions, timeText } from './view.js'

const base = { state: 'running', control: null, amendment_state: null, checkpoint: null }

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
  assert.match(sendOptions({ state: 'unavailable', reason: 'expired', display_name: 'x' }).reason, /到期/)
  assert.match(attemptView({ ...base, amendment_state: 'requested' }, 'x').text, /还没确认收到/)
})

test('a message only goes to a member that is ready', () => {
  assert.equal(sendOptions({ state: 'ready', display_name: 'x' }).member, true)
  assert.match(sendOptions(null).reason, /只存在这台电脑/)
  for (const state of ['loading', 'busy', 'paused', 'unknown', 'unavailable', 'new_state']) {
    assert.equal(sendOptions({ state, display_name: 'x' }).member, false, state)
    assert.equal(typeof memberState({ state }), 'string')
  }
})

test('unsure results are not reported as failures', () => {
  assert.match(errorText('timeout'), /不确定/)
  assert.match(errorText('member_busy'), /还没送出/)
  assert.match(errorText('whatever'), /没有送出/)
  assert.match(coreText({ status: 'stopped', error: 'already_running' }), /另一处/)
  assert.equal(pausedAttempt([{ control: null }, { control: 'stop_now', attempt_id: 'a' }]).attempt_id, 'a')
  assert.equal(timeText('bad'), '')
})
