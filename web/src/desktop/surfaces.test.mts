import assert from 'node:assert/strict'
import test from 'node:test'
import { canUse, conversationView, presetText, surfaceOf, surfaceText, switchText } from './view.js'

const yes = { state: 'supported', reason: null }
const row = (availability: unknown, listLoaded: unknown = yes) => ({ availability, capabilities: { listLoaded } })

test('a session is in the desktop group only when the core says so; anything else is the command line', () => {
  assert.equal(surfaceOf({ surface: 'desktop' }), 'desktop')
  assert.equal(surfaceOf({ surface: 'cli' }), 'cli')
  assert.equal(surfaceOf({}), 'cli')
  assert.equal(surfaceOf(undefined), 'cli')
})

test('the desktop surface says why it cannot be used, and nothing when it can', () => {
  assert.equal(surfaceText(undefined), null)
  assert.equal(surfaceText(row({ state: 'available', reason: null })), null)
  assert.equal(surfaceText(row({ state: 'connecting', reason: null })), '正在连接…')
  assert.equal(surfaceText(row({ state: 'unavailable', reason: { code: 'switch_off', detail: null } })), '不可用 · 桌面联动关着')
  assert.equal(surfaceText(row({ state: 'unavailable', reason: { code: 'version_unsupported', detail: null } })), '不可用 · 桌面程序的版本枢间还不认识，等枢间适配')
  assert.equal(surfaceText(row({ state: 'unavailable', reason: { code: 'something_new', detail: null } })), '不可用 · 原因没读到')
})

test('only a supported capability on a surface that is up can be used', () => {
  const pick = (c: { listLoaded?: unknown }) => c.listLoaded
  assert.equal(canUse(row({ state: 'available', reason: null }), pick), true)
  assert.equal(canUse(row({ state: 'connecting', reason: null }), pick), false)
  assert.equal(canUse(row({ state: 'unavailable', reason: { code: 'switch_off', detail: null } }), pick), false)
  assert.equal(canUse(row({ state: 'available', reason: null }, { state: 'unverified', reason: { code: 'not_verified', detail: null } }), pick), false)
  assert.equal(canUse(undefined, pick), false)
})

test('a conversation\'s platform permission is shown as read, with the name a person knows', () => {
  assert.equal(presetText(undefined), null)
  assert.equal(presetText({ state: 'unavailable', expected: null, actual: null, platformLooser: null, warning: null }), null)
  assert.equal(presetText({ state: 'managed', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: 'AGENT_PERMISSION_PRESET_DEFAULT', platformLooser: false, warning: null, actualLabel: 'Request Review' }), '平台权限：Request Review（按成员的档位设好了）')
  assert.equal(presetText({ state: 'changed_by_user', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: 'AGENT_PERMISSION_PRESET_TURBO', platformLooser: true, warning: null, expectedLabel: 'Request Review', actualLabel: 'Turbo' }), '这个对话的平台权限被改过：现在是「Turbo」，枢间设的是「Request Review」。枢间不会自己改回去。')
  // No label: the raw value, never a guess.
  assert.equal(presetText({ state: 'changed_by_user', expected: 'X', actual: 'Y', platformLooser: null, warning: null }), '这个对话的平台权限被改过：现在是「Y」，枢间设的是「X」。枢间不会自己改回去。')
  // Loosened in the platform, the field is dropped: say it cannot be read, not an empty name.
  assert.equal(presetText({ state: 'changed_by_user', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: null, platformLooser: null, warning: null, expectedLabel: 'Request Review', actualLabel: null }), '这个对话的平台权限被改过：现在是哪一档读不到，枢间设的是「Request Review」。枢间不会自己改回去。')
  assert.equal(presetText({ state: 'unknown', expected: null, actual: null, platformLooser: null, warning: null }), '平台权限：没读到，可能跟着平台的全局设置')
})

test('a desktop conversation says whose it is, and only a free one can be handed over', () => {
  const nameOf = (id: string) => ({ m1: 'Gemini', m2: 'Claude' } as Record<string, string>)[id] ?? id
  const base = { conversationRef: 'r1', title: '  界面讨论 ', state: 'idle', lastUsedAt: null }
  assert.deepEqual([conversationView({ ...base, memberId: null }, 'm1', nameOf).tag, conversationView({ ...base, memberId: null }, 'm1', nameOf).free], ['空闲', true])
  assert.equal(conversationView({ ...base, memberId: null }, 'm1', nameOf).title, '界面讨论')
  assert.deepEqual([conversationView({ ...base, memberId: 'm1' }, 'm1', nameOf).tag, conversationView({ ...base, memberId: 'm1' }, 'm1', nameOf).mine], ['正在用', true])
  assert.deepEqual([conversationView({ ...base, memberId: 'm2' }, 'm1', nameOf).tag, conversationView({ ...base, memberId: 'm2' }, 'm1', nameOf).free], ['Claude 在用', false])
  assert.equal(conversationView({ ...base, title: null, state: 'waiting' }, 'm1', nameOf).title, '没有标题的对话')
  assert.equal(conversationView({ ...base, title: null, state: 'waiting' }, 'm1', nameOf).tag, '在等批准')
  assert.equal(conversationView({ ...base, state: 'something' }, 'm1', nameOf).tag, '状态没读到')
})

test('moving back to the command line says whether the old session came back', () => {
  assert.equal(switchText('Gemini', { from: 'desktop', to: 'cli', mode: 'resumed', platform: 'agy' }), 'Gemini 回到了原来那个命令行会话。')
  assert.equal(switchText('Gemini', { from: 'desktop', to: 'cli', mode: 'new', platform: 'agy' }), 'Gemini 原来的命令行会话接不上了，新开了一个。')
  assert.equal(switchText('Gemini', undefined), '')
})

test('a pool entry says its surface by domain, and the user\'s choice for a member reads as one line', async () => {
  const { assignmentText, surfaceOf } = await import('./view.js')
  assert.equal(surfaceOf({ domain: 'desktop' }), 'desktop')
  assert.equal(surfaceOf({ domain: 'cli' }), 'cli')
  assert.equal(assignmentText({ assignment: null }).set, false)
  const base = { session_key: 's1', title: '资料整理', domain: 'cli', assignment_rev: 1, set_by: 'user', created_at: '', updated_at: '' }
  assert.match(assignmentText({ assignment: { ...base, locked: true, overridden: false } }).line, /已锁定/)
  assert.match(assignmentText({ assignment: { ...base, locked: false, overridden: false } }).line, /没锁/)
  const moved = assignmentText({ assignment: { ...base, locked: false, overridden: true }, effectiveSelection: { key: 's2', source: 'self_override', reason: '这条装满了' } })
  assert.match(moved.line, /改用了别的/)
  assert.equal(moved.why, '它的理由：这条装满了')
})
