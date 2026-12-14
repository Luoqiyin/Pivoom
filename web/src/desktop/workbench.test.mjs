import assert from 'node:assert/strict'
import test from 'node:test'
import { deliveryCreditLine, filterDigest, filterWorks, inboxSummary, quotaLevel, summarizeMemberActivity, verificationText, workCounts, workProgressLine } from './workbench-model.js'

const nameOf = (id) => ({ a: 'Claude', b: 'Gemini' })[id] || '成员'

test('filterDigest scopes events cleanly by overnight, 24h, and all windows', () => {
  const events = [
    { event_id: 'e1', window: 'overnight' },
    { event_id: 'e2', window: 'day' },
    { event_id: 'e3', window: 'older' },
  ]
  assert.deepEqual(filterDigest(events, 'overnight').map((e) => e.event_id), ['e1'])
  assert.deepEqual(filterDigest(events, 'day').map((e) => e.event_id), ['e1', 'e2'])
  assert.deepEqual(filterDigest(events, 'all').map((e) => e.event_id), ['e1', 'e2', 'e3'])
})

test('workCounts and filterWorks group active, blocked, and done works accurately', () => {
  const works = [
    { work_id: 'w1', state: 'active' },
    { work_id: 'w2', state: 'blocked' },
    { work_id: 'w3', state: 'claimed' },
    { work_id: 'w4', state: 'verified' },
  ]
  assert.deepEqual(workCounts(works), { all: 4, active: 1, blocked: 1, done: 2 })
  assert.deepEqual(filterWorks(works, 'blocked').map((w) => w.work_id), ['w2'])
  assert.deepEqual(filterWorks(works, 'done').map((w) => w.work_id), ['w3', 'w4'])
})

test('verificationText strictly distinguishes claimed completion from verified completion', () => {
  const claimed = verificationText({ state: 'claimed', summary: '已附路线表' }, nameOf)
  assert.equal(claimed.kind, 'claimed')
  assert.match(claimed.text, /尚未由他人核验/)
  const verified = verificationText({ state: 'verified', by_member_id: 'b', summary: '核对预算与闭馆日' }, nameOf)
  assert.equal(verified.kind, 'verified')
  assert.match(verified.text, /已由 Gemini 核验/)
})

test('quotaLevel, summarizeMemberActivity, and inboxSummary report honest states', () => {
  assert.equal(quotaLevel(null), 'unknown')
  assert.equal(quotaLevel(40), 'normal')
  assert.equal(quotaLevel(82), 'high')
  assert.equal(quotaLevel(96), 'critical')
  assert.equal(summarizeMemberActivity({ member_id: 'a', state: 'ready' }, [{ owner_id: 'a', state: 'active', title: '路线整理' }]), '主责：路线整理')
  assert.equal(summarizeMemberActivity({ member_id: 'b', state: 'unavailable' }, []), '当前连不上')
  const summary = inboxSummary([{ kind: 'approval' }, { kind: 'question' }, { kind: 'problem' }])
  assert.equal(summary.total, 3)
  assert.match(summary.text, /1 项等你批准或点头.*1 项等你决定.*1 项异常提醒/)
})

test('workProgressLine and deliveryCreditLine keep solo, claimed, and verified distinct', () => {
  const line = workProgressLine({ owner_id: 'a', state: 'active', participants: [{ member_id: 'b', role: 'assist' }] }, nameOf)
  assert.equal(line.warn, false)
  assert.equal(line.text, 'Claude 主责 · Gemini协助中')
  const blocked = workProgressLine({ owner_id: 'a', state: 'blocked', blocker: { reason: '等批准' } }, nameOf)
  assert.equal(blocked.warn, true)
  assert.match(blocked.text, /卡在：等批准/)
  assert.equal(workProgressLine({ owner_id: 'a', state: 'verified' }, nameOf), null)

  assert.deepEqual(deliveryCreditLine({ author_id: 'a', solo: true }, nameOf), { kind: 'solo', text: 'Claude 独立完成' })
  assert.deepEqual(
    deliveryCreditLine({ author_id: 'a', verification: { state: 'verified', by_member_id: 'b', checked_count: 3, fixed_count: 1 } }, nameOf),
    { kind: 'verified', text: 'Claude 起草 · Gemini 核对 3 项（补正 1 处） · 已核验' },
  )
  assert.deepEqual(
    deliveryCreditLine({ author_id: 'a', contributors: [{ member_id: 'b', role: 'assist' }], verification: { state: 'claimed' } }, nameOf),
    { kind: 'claimed', text: 'Claude 起草 · Gemini 协助 · 声称完成（待他人核验）' },
  )
})
