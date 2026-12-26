import test from 'node:test'
import assert from 'node:assert/strict'
import { hubSessionTitle } from './session-title.mts'

// The title goes into the platform's own list of conversations, where a code would mean nothing.
test('purposes the core writes as codes are named in words', () => {
  assert.equal(hubSessionTitle('大厅', 'session.new_desktop'), '枢间 · 大厅／新开桌面对话')
  assert.equal(hubSessionTitle('写周报', 'session.continue_work'), '枢间 · 写周报／继续当前工作')
  assert.equal(hubSessionTitle('写周报', '整理数据'), '枢间 · 写周报／整理数据')
  assert.equal(hubSessionTitle('', ''), '枢间 · 大厅／专属会话')
})
