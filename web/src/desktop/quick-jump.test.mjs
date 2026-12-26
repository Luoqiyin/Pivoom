import test from 'node:test'
import assert from 'node:assert/strict'
import { filterMessages, matchesTimeWindow, parseSearchQuery, rankJumpTargets } from './quick-jump-model.js'

const people = [
  { member_id: 'mem_human', display_name: '我' },
  { member_id: 'mem_claude', display_name: 'Claude', platform: 'Claude 桌面版' },
  { member_id: 'mem_gemini', display_name: 'Gemini', platform: 'Antigravity' },
]

test('parseSearchQuery extracts @member and from:member prefixes without losing keywords', () => {
  assert.deepEqual(parseSearchQuery('@Claude 周末行程', people), { text: '周末行程', authorId: 'mem_claude' })
  assert.deepEqual(parseSearchQuery('预算 from:gem', people), { text: '预算', authorId: 'mem_gemini' })
  assert.deepEqual(parseSearchQuery('作者：我 清单', people), { text: '清单', authorId: 'mem_human' })
  assert.deepEqual(parseSearchQuery('@不存在 关键词', people), { text: '@不存在 关键词', authorId: '' })
  assert.deepEqual(parseSearchQuery('普通关键词', people), { text: '普通关键词', authorId: '' })
})

test('matchesTimeWindow and filterMessages filter by author and relative time window', () => {
  const now = new Date('2026-12-14T15:00:00').getTime()
  const msgs = [
    { message_id: 'm1', author_id: 'mem_claude', created_at: new Date('2026-12-14T10:30:00').toISOString() },
    { message_id: 'm2', author_id: 'mem_gemini', created_at: new Date('2026-12-11T12:00:00').toISOString() },
    { message_id: 'm3', author_id: 'mem_claude', created_at: new Date('2026-11-28T09:00:00').toISOString() },
    { message_id: 'm4', author_id: 'mem_claude', created_at: new Date('2026-10-01T09:00:00').toISOString() },
  ]
  assert.equal(matchesTimeWindow(msgs[0].created_at, 'today', now), true)
  assert.equal(matchesTimeWindow(msgs[1].created_at, 'today', now), false)
  assert.equal(matchesTimeWindow(msgs[1].created_at, '7d', now), true)
  assert.equal(matchesTimeWindow(msgs[2].created_at, '7d', now), false)
  assert.equal(matchesTimeWindow(msgs[2].created_at, '30d', now), true)
  assert.equal(matchesTimeWindow(msgs[3].created_at, '30d', now), false)

  assert.deepEqual(
    filterMessages(msgs, { authorId: 'mem_claude', timeWindow: '30d', now }).map((m) => m.message_id),
    ['m1', 'm3'],
  )
  assert.deepEqual(
    filterMessages(msgs, { authorId: 'mem_claude', timeWindow: 'today', now }).map((m) => m.message_id),
    ['m1'],
  )
})

test('rankJumpTargets prioritizes unread, drafts, and recent spaces when query is empty', () => {
  const spaces = [
    { space_id: 'lobby', kind: 'lobby', title: '大厅', unread: 0 },
    { space_id: 'room_trip', kind: 'room', title: '周末去哪玩', pinned: true, unread: 0, summary: '路线与花费' },
    { space_id: 'room_notes', kind: 'room', title: '读书笔记整理', unread: 2 },
    { space_id: 'room_old', kind: 'room', title: '上个月的清单', state: 'archived', unread: 0 },
  ]
  const results = rankJumpTargets({
    query: '',
    spaces,
    roster: people.slice(1),
    views: [{ id: 'inbox', title: '待我处理', badge: 2 }],
    actions: [{ id: 'newRoom', title: '新建房间' }],
    recentIds: ['room_trip'],
    draftIds: new Set(['lobby']),
    currentSpace: 'lobby',
  })
  assert.equal(results[0].spaceId, 'room_notes')
  assert.equal(results.at(-1).spaceId, 'room_old')
})

test('rankJumpTargets matches space summaries, archived rooms, member platforms, and actions', () => {
  const spaces = [
    { space_id: 'room_trip', kind: 'room', title: '周末去哪玩', summary: '路线与花费' },
    { space_id: 'room_old', kind: 'room', title: '上个月的清单', state: 'archived' },
  ]
  const bySummary = rankJumpTargets({ query: '花费', spaces })
  assert.equal(bySummary[0].spaceId, 'room_trip')

  const byArchived = rankJumpTargets({ query: '上个月', spaces })
  assert.equal(byArchived[0].spaceId, 'room_old')
  assert.match(byArchived[0].meta, /已归档/)

  const byPlatform = rankJumpTargets({ query: 'antigravity', roster: people.slice(1) })
  assert.equal(byPlatform[0].memberId, 'mem_gemini')
})
