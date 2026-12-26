import assert from 'node:assert/strict'
import test from 'node:test'
import { deliveryCreditLine, filterDigest, benchGroups, placeWorks, reviewActions, reviewChoices, reviewStopped, itemsSettled, quotaLevel, memberActivities, standing, verificationText, workProgressLine } from './workbench-model.js'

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

test('benchGroups puts every matter in exactly one place', () => {
  const works = [
    { work_id: 'w1', state: 'active', owner_id: 'a' },
    { work_id: 'w2', state: 'blocked', owner_id: 'a', takeover: true },
    { work_id: 'w3', state: 'claimed' },
    { work_id: 'w4', state: 'verified', updated_at: '2026-01-01' },
    { work_id: 'w5', state: 'active' }, // members may still be about to take it on
    { work_id: 'w6', state: 'active' },
    { work_id: 'w7', state: 'partial', owner_id: 'a' },
    { work_id: 'w9', state: 'blocked', owner_id: 'a', takeover: true, held: true },
  ]
  const groups = benchGroups(works, [{ work_id: 'w8', state: 'closed', updated_at: '2026-01-02' }], new Set(['w6']))
  const ids = Object.fromEntries(Object.entries(groups).map(([key, items]) => [key, items.map((item) => item.work_id)]))
  assert.deepEqual(ids, { yours: ['w2', 'w6'], doing: ['w1', 'w5', 'w7'], check: ['w3'], shelved: ['w9'], over: ['w8', 'w4'] })
})

test('standing tells taken on from being worked on, and says whose turn it is', () => {
  const at = (fields) => standing({ owner_id: 'a', state: 'active', live: [], ...fields }, nameOf)
  assert.match(at({}).text, /Claude 接了这件事，现在没有在做/)
  assert.equal(at({ live: [{ attempt_id: 'x', member_id: 'a' }] }), null, 'its live line says it better')
  assert.match(at({ offered_to: 'b' }).text, /等 Gemini 接手/)
  assert.equal(at({ owner_id: null }).kind, 'warn')
  assert.match(at({ state: 'blocked', blocker: { reason: '缺一份表' } }).text, /Claude 卡住了：缺一份表/)
  assert.match(at({ state: 'blocked', takeover: true }).text, /换个人接/)
  assert.match(at({ state: 'claimed' }).text, /等待独立核对/)
  assert.deepEqual(itemsSettled({ checklist: { items: [{ mark: 'do' }, { mark: 'skip' }, { mark: 'do', review: { status: 'issue' } }, { mark: null }] } }), { total: 4, settled: 2 })
})

test('verificationText strictly distinguishes claimed completion from verified completion', () => {
  const claimed = verificationText({ state: 'claimed', summary: '已附路线表' }, nameOf)
  assert.equal(claimed.kind, 'claimed')
  assert.match(claimed.text, /尚未由他人核验/)
  const verified = verificationText({ state: 'verified', by_member_id: 'b', summary: '核对预算与闭馆日' }, nameOf)
  assert.equal(verified.kind, 'verified')
  assert.match(verified.text, /已由 Gemini 核验/)
})

test('quotaLevel and memberActivities report honest states', () => {
  assert.equal(quotaLevel(null), 'unknown')
  assert.equal(quotaLevel(40), 'normal')
  assert.equal(quotaLevel(82), 'high')
  assert.equal(quotaLevel(96), 'critical')
  const works = [
    { owner_id: 'a', state: 'active', title: '路线整理' }, { owner_id: 'b', state: 'active', title: '订票', participants: [{ member_id: 'a', role: 'assist' }] },
    { owner_id: 'a', state: 'blocked', title: '签证' }, { owner_id: 'a', state: 'claimed', title: '早就交了' },
  ]
  const running = [{ member_id: 'a', title: '查一下天气' }, { member_id: 'b', title: '改头像' }]
  assert.deepEqual(memberActivities({ member_id: 'a', state: 'busy' }, works, running), ['主责：路线整理', '主责（卡住）：签证', '正在做：查一下天气', '参与：订票'])
  assert.deepEqual(memberActivities({ member_id: 'b', state: 'unavailable' }, []), ['当前连不上'])
})

test('workProgressLine and deliveryCreditLine keep solo, claimed, and verified distinct', () => {
  const line = workProgressLine({ owner_id: 'a', state: 'active', participants: [{ member_id: 'b', role: 'assist' }] }, nameOf)
  assert.equal(line.warn, false)
  assert.equal(line.text, 'Claude 主责 · Gemini 协助中')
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
    { kind: 'claimed', text: 'Claude 起草 · Gemini 协助 · 待核对' },
  )
})

test('steps of a plan say what they wait for, and a stopped one is the user\'s to act on', () => {
  const plan = { work_id: 'p', state: 'active', owner_id: 'a', live: [], updated_at: '2026-01-02', plan: { state: 'paused' } }
  const queued = { work_id: 's2', state: 'planned', owner_id: 'b', live: [], updated_at: '2026-01-02', step: { project_id: 'p', n: 2, after: [1] } }
  const stopped = { ...queued, work_id: 's1', state: 'blocked', stuck: 'no_progress', step: { project_id: 'p', n: 1, after: [] } }
  assert.deepEqual([plan, queued, stopped].map((item) => standing(item, (id) => id.toUpperCase()).text), ['已暂停，不再叫下一位', '等第 1 步通过，就叫 B 开始', 'B 连着几轮没有进展，先停下了'])
  const groups = benchGroups([plan, queued, stopped])
  assert.deepEqual([groups.yours, groups.doing].map((list) => list.map((item) => item.work_id)), [['p'], []])
})

test('review picker only offers eligible members for a specific unassigned delivery', () => {
  const item = { state: 'claimed', owner_id: 'a', participants: [{ member_id: 'c', role: 'assist' }], check_candidates: ['a', 'b', 'c'], result: { message_id: 'm' } }
  const roster = ['a', 'b', 'c', 'd'].map(member_id => ({ member_id }))
  assert.deepEqual(reviewChoices(item, roster), [roster[1], roster[2]], 'the core says who may; never its owner')
  for (const change of [{ checking: { member_id: 'b' } }, { result: null }, { check_candidates: [] }, { state: 'verified' }, { step: {} }]) {
    assert.deepEqual(reviewChoices({ ...item, ...change }, roster), [])
  }
})

test('live review shows reviewer and round, only stalled reviews need a decision', () => {
  const active = { state: 'claimed', checking: { member_id: 'b', round: 2 } }
  const none = { state: 'claimed', check_stuck: 'no_checker' }
  const rounds = { state: 'active', check_stuck: 'rounds' }
  const groups = benchGroups([active, none, rounds])
  assert.deepEqual(groups.yours, [none, rounds])
  assert.deepEqual(groups.check, [active])
  assert.match(standing(active, nameOf).text, /Gemini.*2/)
  assert.match(standing(none, nameOf).text, /独立核对人/)
  const passed = (took_part) => standing({ state: 'verified', verification: { state: 'verified', by_member_id: 'b', summary: '都对', took_part } }, nameOf).text
  assert.match(passed(true), /参与名单/)
  assert.doesNotMatch(passed(false), /参与名单/)
  assert.match(standing(rounds, nameOf).text, /两轮/)
  assert.deepEqual([active, none, rounds].map(reviewActions), [['see', 'accept'], ['see', 'check', 'accept'], ['see', 'go_on', 'hand_over', 'end']])
  const back = { ...rounds, live: [{ attempt_id: 'x', member_id: 'a' }] }
  assert.deepEqual([reviewStopped(back), benchGroups([back]).doing.length], [false, 1], 'someone is at it again: nothing for the user to decide')
})

test('beside a room only what is not over stands, what needs the user first', () => {
  const one = (work_id, state, extra = {}) => ({ work_id, state, room_id: 'r', updated_at: work_id, ...extra })
  const works = [one('1', 'verified'), one('2', 'planned'), one('3', 'active'), one('4', 'claimed'), one('5', 'active', { stuck: 'x' }), one('6', 'active', { held: true }), one('7', 'active', { room_id: 'other' }), one('8', 'closed'), one('9', 'active')]
  assert.deepEqual(placeWorks(works, 'r').map((item) => item.work_id), ['5', '9', '3', '4', '2', '6'])
})
