import assert from 'node:assert/strict'
import test from 'node:test'
import { NavStack, ScrollMemory, buildSnippet, formatDuration, formatFileSize, fileRoute, hasDraft, normalizeMenuItems, quoteFilePath, suggestRoomTitle } from './nav-state.ts'

test('a file is sent, redrawn first, or only named, by the limits of the core', () => {
  const limits = { types: { png: 'image/png', jpg: 'image/jpeg', txt: 'text/plain', pdf: 'application/pdf' }, image_bytes: 100, file_bytes: 50 }
  const route = (name, size, type) => fileRoute({ name, size, type }, limits)
  assert.equal(route('a.PNG', 100, 'image/png'), 'send')
  assert.equal(route('a.png', 101, 'image/png'), 'redraw')
  assert.equal(route('a.gif', 10, 'image/gif'), 'redraw')
  assert.equal(route('a.svg', 10, 'image/svg+xml'), 'path')
  assert.equal(route('a.txt', 50, 'text/plain'), 'send')
  assert.equal(route('a.txt', 51, 'text/plain'), 'path')
  assert.equal(route('a.pdf', 10, 'application/pdf'), 'send')
  assert.equal(route('a.txt', 0, 'text/plain'), 'path')
  assert.equal(route('a.docx', 10, ''), 'path')
  assert.equal(fileRoute({ name: 'a.docx', size: 10, type: '' }, null), 'send')
})

test('hasDraft detects text, quote, or pending attachments, and ignores whitespace-only text', () => {
  assert.equal(hasDraft(null, 0), false)
  assert.equal(hasDraft({ text: '   \n\t ' }, 0), false)
  assert.equal(hasDraft({ text: '半句话' }, 0), true)
  assert.equal(hasDraft({ text: '', replyTo: { message_id: 'm1' } }, 0), true)
  assert.equal(hasDraft({ text: '' }, 1), true)
})

test('ScrollMemory stores, updates, and clears per-space scroll anchors', () => {
  const mem = new ScrollMemory()
  assert.equal(mem.get('lobby'), null)
  mem.save('lobby', { id: 'm12', offset: -24 })
  assert.deepEqual(mem.get('lobby'), { id: 'm12', offset: -24 })
  mem.save('lobby', null)
  assert.equal(mem.get('lobby'), null)
})

test('NavStack deduplicates consecutive entries, caps length, and skips invalid spaces on pop', () => {
  const stack = new NavStack(3)
  stack.push({ kind: 'inbox' })
  stack.push({ kind: 'inbox' })
  assert.equal(stack.length, 1)
  stack.push({ kind: 'space', spaceId: 's1' })
  stack.push({ kind: 'space', spaceId: 's2' })
  stack.push({ kind: 'space', spaceId: 's3' })
  assert.equal(stack.length, 3)
  // s3 invalid -> skips straight to s2
  assert.deepEqual(stack.pop((e) => e.spaceId !== 's3'), { kind: 'space', spaceId: 's2' })
  assert.deepEqual(stack.pop(), { kind: 'space', spaceId: 's1' })
  assert.equal(stack.pop(), null)
})

test('buildSnippet centers context around the matched query', () => {
  const hit = buildSnippet('这是一段比较长的消息内容，里面提到了周日下午有雨这件事需要提前安排', '有雨', 6)
  assert.equal(hit.match, '有雨')
  assert.ok(hit.before.startsWith('…'))
  assert.ok(hit.before.endsWith('到了周日下午'))
  assert.ok(hit.after.startsWith('这件事'))
})

test('normalizeMenuItems strips falsy entries and duplicate or edge separators', () => {
  const out = normalizeMenuItems(['---', null, { label: 'A' }, '---', '---', false, { label: 'B' }, '---'])
  assert.deepEqual(out, [{ label: 'A' }, '---', { label: 'B' }])
})

test('suggestRoomTitle extracts a concise room title from a source message', () => {
  assert.equal(suggestRoomTitle('@Gemini 周末想出去走走，别太远。两天来回'), '周末想出去走走，别太远')
  assert.equal(suggestRoomTitle('把散在各处的读书笔记整理成一份清晰目录和索引，周末前发出来'), '把散在各处的读书笔记整理成一')
  assert.equal(suggestRoomTitle('   '), '')
})

test('formatFileSize, formatDuration, and quoteFilePath format display helpers cleanly', () => {
  assert.equal(formatFileSize(512), '512 B')
  assert.equal(formatFileSize(2560), '2.5 KB')
  assert.equal(formatFileSize(1536000), '1.5 MB')
  assert.equal(formatDuration(0), '00:00')
  assert.equal(formatDuration(65000), '01:05')
  assert.equal(quoteFilePath('D:/docs/a.png'), 'D:/docs/a.png')
  assert.equal(quoteFilePath('D:/my docs/a.png'), '"D:/my docs/a.png"')
})
