import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detect, partsText, t, tr } from './index.ts'

test('the system language picks the pack; anything not offered is English', () => {
  assert.equal(detect('zh-CN'), 'zh')
  assert.equal(detect('zh-Hant-TW'), 'zh')
  assert.equal(detect('en-GB'), 'en')
  assert.equal(detect('fr-FR'), 'en')
})

test('codes become words in either language, with their values filled in', () => {
  assert.equal(t('work.update', undefined, 'zh'), '请更新进度，说明是否需要帮助。')
  assert.match(t('work.update', undefined, 'en'), /update the progress/)
  assert.equal(t('cost.reported', { platform: 'Codex', tokens: '1,200' }, 'zh'), 'Codex 用了 1,200 token')
})

test('plain text passes through; only dotted codes are looked up', () => {
  assert.equal(tr('整理读书笔记', undefined, 'zh'), '整理读书笔记')
  assert.equal(tr('read', undefined, 'zh'), 'read')
  assert.equal(tr('work.untitled', undefined, 'en'), 'To-do')
  assert.equal(tr(null), '')
})

test('a Codex title keeps every argument whole, in order', () => {
  const parts = [{ code: 'execute', arg: '"rm -rf build"' }, { code: 'cwd', arg: '"D:\\\\work"' }, { code: 'grant_turn', arg: null }]
  assert.equal(partsText(parts, 'zh'), '执行 "rm -rf build" · 工作目录 "D:\\\\work" · 本轮授权')
  assert.equal(partsText(parts, 'en'), 'Run "rm -rf build" · Working folder "D:\\\\work" · Grant for this turn')
  assert.equal(partsText([{ code: 'something_new', arg: '"x"' }], 'zh'), 'something_new "x"')
  assert.equal(partsText(undefined), '')
})
