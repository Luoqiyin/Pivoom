import test from 'node:test'
import assert from 'node:assert/strict'
import { SavedStore } from './saved-store.js'

function memStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  }
}

test('SavedStore toggles, deduplicates, persists across reloads, and filters', () => {
  const storage = memStorage()
  const store = new SavedStore(storage)
  assert.equal(store.count(), 0)

  assert.equal(store.toggle({ message_id: 'm1', space_id: 'lobby', space_title: '大厅', author_name: 'Claude', body: '周末路线与花费' }), true)
  assert.equal(store.toggle({ message_id: 'm2', space_id: 'room_notes', space_title: '读书笔记整理', author_name: 'GPT', body: '四组分类定稿' }), true)
  assert.equal(store.count(), 2)
  assert.equal(store.has('m1'), true)
  assert.equal(store.list()[0].message_id, 'm2')

  const reloaded = new SavedStore(storage)
  assert.equal(reloaded.count(), 2)
  assert.equal(reloaded.filter({ query: '路线' }, (item) => ({ m1: '周末路线与花费' })[item.message_id]).length, 1)
  assert.ok(!storage.getItem('pivoom_desktop_saved_v1').includes('路线'), 'the words are not kept')
  assert.equal(reloaded.filter({ spaceId: 'room_notes' }).length, 1)

  assert.equal(reloaded.toggle({ message_id: 'm1', space_id: 'lobby' }), false)
  assert.equal(reloaded.has('m1'), false)
  assert.equal(reloaded.count(), 1)
})

test('SavedStore handles corrupt storage gracefully', () => {
  const storage = memStorage({ pivoom_desktop_saved_v1: '{broken json' })
  const store = new SavedStore(storage)
  assert.equal(store.count(), 0)
  assert.equal(store.add({ message_id: 'm9', space_id: 'lobby', body: 'ok' }), true)
  assert.equal(store.count(), 1)
})
