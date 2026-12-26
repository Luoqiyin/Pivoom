import assert from 'node:assert/strict'
import { test } from 'node:test'
import { summarizeMemberSession } from './panel-summary.ts'

const base = {
  connected: true,
  problem: null,
  error: null,
  hasPendingApproval: false,
  hasOccupiedInbox: false,
  currentKey: 's1',
  currentTitle: '工作会话',
  currentSurface: 'desktop' as const,
  currentState: 'ready',
  currentReason: null,
  locked: false,
  assignedTitle: null,
}

test('member current-session summary always surfaces urgent states when drawer is collapsed', () => {
  assert.deepEqual(summarizeMemberSession({ ...base, connected: false }), {
    alert: 'disconnected',
    warn: true,
    surface: 'desktop',
    title: '工作会话',
  })
  assert.deepEqual(summarizeMemberSession({ ...base, problem: '需要重新连接' }), {
    alert: 'disconnected',
    warn: true,
    surface: 'desktop',
    title: '工作会话',
  })
  assert.deepEqual(summarizeMemberSession({ ...base, hasPendingApproval: true }), {
    alert: 'approval',
    warn: true,
    surface: 'desktop',
    title: '工作会话',
  })
  assert.deepEqual(summarizeMemberSession({ ...base, currentState: 'occupied' }), {
    alert: 'occupied',
    warn: true,
    surface: 'desktop',
    title: '工作会话',
  })
  assert.deepEqual(summarizeMemberSession({ ...base, hasOccupiedInbox: true }), {
    alert: 'occupied',
    warn: true,
    surface: 'desktop',
    title: '工作会话',
  })
  assert.deepEqual(summarizeMemberSession({ ...base, error: 'timeout' }), {
    alert: 'error',
    warn: true,
    surface: 'desktop',
    title: '工作会话',
  })
  assert.deepEqual(summarizeMemberSession({ ...base, locked: true }), {
    alert: 'locked',
    warn: false,
    surface: 'desktop',
    title: '工作会话',
  })
  assert.deepEqual(summarizeMemberSession({ ...base, currentSurface: 'cli', currentTitle: '', assignedTitle: '指定会话' }), {
    alert: null,
    warn: false,
    surface: 'cli',
    title: '指定会话',
  })
})
