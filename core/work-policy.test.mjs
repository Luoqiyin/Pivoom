import test from 'node:test'
import assert from 'node:assert/strict'
import { pickHelper, reviewReceipt } from './work-policy.mjs'

const receipt = extra => ({
  reviewer: 'm-jia',
  owner: 'm-yi',
  participants: ['m-yi'],
  checks: '核对了三条：入库、任次、可见范围',
  evidence: '记录 2026-12-15 第 3 条，动作表第 2 行',
  findings: '任次数字对得上；可见范围少写了一个空间',
  ...extra,
})

test('核对回执：合格的回执给三项，首尾空白去掉', () => {
  const result = reviewReceipt(receipt({ checks: '  核对了三条  ' }))
  assert.deepEqual(result, {
    checks: '核对了三条',
    evidence: '记录 2026-12-15 第 3 条，动作表第 2 行',
    findings: '任次数字对得上；可见范围少写了一个空间',
  })
})

test('核对回执：自己不能核自己', () => {
  assert.equal(reviewReceipt(receipt({ reviewer: 'm-yi' })), null)
  assert.equal(reviewReceipt(receipt({ reviewer: ' m-yi ' })), null)
})

test('核对回执：参与过的人不能当核对人', () => {
  assert.equal(reviewReceipt(receipt({ participants: ['m-jia', 'm-yi'] })), null)
  assert.equal(reviewReceipt(receipt({ participants: [' m-jia '] })), null)
})

test('核对回执：三项缺一不可', () => {
  assert.equal(reviewReceipt(receipt({ checks: '' })), null)
  assert.equal(reviewReceipt(receipt({ evidence: '   ' })), null)
  assert.equal(reviewReceipt(receipt({ findings: undefined })), null)
  assert.equal(reviewReceipt(receipt({ checks: 42 })), null)
})

test('核对回执：泛称「没问题」不算核对过', () => {
  for (const generic of ['没问题', '没问题。', 'OK', '正常', '无', '已核对', 'n/a', '好']) {
    assert.equal(reviewReceipt(receipt({ checks: generic })), null, '应拒绝：' + generic)
    assert.equal(reviewReceipt(receipt({ evidence: generic })), null, '应拒绝：' + generic)
    assert.equal(reviewReceipt(receipt({ findings: generic })), null, '应拒绝：' + generic)
  }
})

test('核对回执：太长、带控制字符的短文不算', () => {
  assert.equal(reviewReceipt(receipt({ checks: '核'.repeat(201) })), null)
  assert.equal(reviewReceipt(receipt({ checks: '核对\u0007记录' })), null)
  assert.ok(reviewReceipt(receipt({ checks: '核'.repeat(200) })))
})

test('核对回执：缺字段、非对象一律 null', () => {
  assert.equal(reviewReceipt(null), null)
  assert.equal(reviewReceipt(undefined), null)
  assert.equal(reviewReceipt('x'), null)
  assert.equal(reviewReceipt({}), null)
  assert.equal(reviewReceipt(receipt({ owner: '' })), null)
  assert.equal(reviewReceipt(receipt({ reviewer: '' })), null)
})

test('提醒人选：只挑 ready 且额度非零的，余量高的优先', () => {
  assert.equal(pickHelper([
    { member_id: 'a', state: 'ready', quota_left_percent: 12 },
    { member_id: 'b', state: 'ready', quota_left_percent: 71 },
    { member_id: 'c', state: 'busy', quota_left_percent: 99 },
    { member_id: 'd', state: 'ready', quota_left_percent: 0 },
  ]), 'b')
})

test('提醒人选：额度未知的排在已知的后面', () => {
  assert.equal(pickHelper([
    { member_id: 'unknown', state: 'ready', quota_left_percent: null },
    { member_id: 'low', state: 'ready', quota_left_percent: 3 },
  ]), 'low')
  assert.equal(pickHelper([
    { member_id: 'unknown', state: 'ready', quota_left_percent: null },
    { member_id: 'no-field', state: 'ready' },
  ]), 'unknown', '两个都未知时保持传入顺序')
})

test('提醒人选：同分保持传入顺序，挑不到给 null', () => {
  assert.equal(pickHelper([
    { member_id: 'first', state: 'ready', quota_left_percent: 50 },
    { member_id: 'second', state: 'ready', quota_left_percent: 50 },
  ]), 'first')
  assert.equal(pickHelper([]), null)
  assert.equal(pickHelper(null), null)
  assert.equal(pickHelper([
    { member_id: 'a', state: 'busy', quota_left_percent: 80 },
    { member_id: 'b', state: 'ready', quota_left_percent: -1 },
    { member_id: 'c', state: 'ready', quota_left_percent: 0 },
  ]), null)
})

test('提醒人选：坏数据不炸', () => {
  assert.equal(pickHelper([null, 'x', 42, { state: 'ready' }, { member_id: 'ok', state: 'ready', quota_left_percent: 1 }]), 'ok')
  assert.equal(pickHelper([{ member_id: '  ', state: 'ready', quota_left_percent: 9 }]), null)
  assert.equal(pickHelper([{ member_id: 'a', state: 'ready', quota_left_percent: NaN }]), 'a')
})
