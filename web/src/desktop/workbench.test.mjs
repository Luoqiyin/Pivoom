import assert from 'node:assert/strict'
import test from 'node:test'
import { filterDigest, filterWorks, inboxSummary, quotaLevel, summarizeMemberActivity, verificationText, workCounts } from './workbench-model.js'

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
