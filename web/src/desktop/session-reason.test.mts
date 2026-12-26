import test from 'node:test'
import assert from 'node:assert/strict'
import { agoText, moveText, sessionWhy } from './view.js'
import { chosenBy } from './panel-summary.ts'

test('a change of session is said with its reason; what did not work is told apart', () => {
  const move = { kind: 'switched', title: '核对任务表', domain: 'cli', source: 'self', reason: '要没做过这件事的来看' }
  assert.deepEqual(moveText(move, 'Ada'), { warn: false, text: 'Ada 换到「核对任务表」', why: '要没做过这件事的来看' })
  assert.equal(moveText({ ...move, source: 'assigned' }, 'Ada').why, '你指定的')
  assert.equal(moveText({ ...move, kind: 'opened', title: null, reason: 'session.none' }, 'Ada').why, '没有能接着用的，新开了一条')
  const blocked = moveText({ kind: 'blocked', title: '日常', wanted_title: '旧笔记', domain: 'cli', reason: 'other_folder' }, 'Ada')
  assert.equal(blocked.text, 'Ada 仍在「日常」，没换到「旧笔记」')
  assert.match(blocked.why, /别的项目文件夹/)
})

test('why a session cannot be used is named one by one; one that can says nothing', () => {
  assert.equal(sessionWhy({ reason: 'other_folder' })!.label, '文件夹不同')
  assert.equal(sessionWhy({ reason: null, writer_state: 'occupied' })!.label, '别处在用')
  assert.equal(sessionWhy({ reason: 'unavailable', access: 'revoked' })!.label, '已收回')
  assert.equal(sessionWhy({ reason: null }), null)
  assert.equal(sessionWhy({ reason: 'busy' }), null)
})

test('who settled on a session, and how long ago it was used', () => {
  assert.deepEqual(['assigned_locked', 'assigned', 'self_override', 'self', 'binding', 'none'].map(chosenBy), ['locked', 'recommended', 'changed', 'self', 'self', null])
  const now = new Date('2026-12-24T12:00:00Z')
  assert.deepEqual([30, 150, 7200].map((ago) => agoText(new Date(now.getTime() - ago * 1000).toISOString(), now)), ['刚刚', '2 分钟前', '2 小时前'])
})
