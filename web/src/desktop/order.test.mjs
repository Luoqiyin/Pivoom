import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Order, pinFirst, splitPinned } from './order.ts'

const storage = (text = null) => ({ text, getItem() { return this.text }, setItem(_key, value) { this.text = value } })
const same = (entry) => entry

test('an order survives a restart; newcomers go behind it', () => {
  const kept = storage()
  new Order(kept).set('rooms', ['a', 'b', 'c'], ['c', 'a', 'b'])
  assert.deepEqual(new Order(kept).sort('rooms', ['a', 'b', 'c', 'd'], same), ['c', 'a', 'b', 'd'])
})

test('moving part of a list leaves the rest where it was', () => {
  const order = new Order(storage())
  order.set('rooms', ['pinned', 'a', 'b'], ['b', 'a'])
  assert.deepEqual(order.sort('rooms', ['pinned', 'a', 'b'], same), ['pinned', 'b', 'a'])
})

test('what is not on screen keeps its order', () => {
  const order = new Order(storage())
  order.set('groups', ['rooms', 'direct', 'members'], ['members', 'rooms', 'direct'])
  order.set('groups', ['members', 'rooms'], ['rooms', 'members'])
  assert.deepEqual(order.sort('groups', ['rooms', 'direct', 'members'], same), ['rooms', 'members', 'direct'])
})

test('unreadable storage means the usual order', () => {
  for (const text of ['{', '[]', '{"rooms":3}', 'null']) assert.deepEqual(new Order(storage(text)).sort('rooms', ['a', 'b'], same), ['a', 'b'])
})

test('pinned rooms always stay above unpinned ones, even with old saved order', () => {
  const kept = storage(JSON.stringify({ rooms: ['u1', 'p2', 'u2', 'p1'] }))
  const order = new Order(kept)
  const rooms = [
    { id: 'u1', pinned: false },
    { id: 'p1', pinned: true },
    { id: 'u2', pinned: false },
    { id: 'p2', pinned: true },
  ]
  const { pinned, rest, all } = splitPinned(order, 'rooms', rooms, (r) => r.id, (r) => r.pinned)
  assert.deepEqual(pinned.map((r) => r.id), ['p2', 'p1'])
  assert.deepEqual(rest.map((r) => r.id), ['u1', 'u2'])
  assert.deepEqual(all.map((r) => r.id), ['p2', 'p1', 'u1', 'u2'])
})

test('reordering inside pinned or unpinned band leaves the other band untouched', () => {
  const order = new Order(storage())
  const shown = ['p1', 'p2', 'u1', 'u2']
  order.set('rooms', shown, ['p2', 'p1'])
  order.set('rooms', ['p2', 'p1', 'u1', 'u2'], ['u2', 'u1'])
  const rooms = [
    { id: 'u1', pinned: false },
    { id: 'p1', pinned: true },
    { id: 'u2', pinned: false },
    { id: 'p2', pinned: true },
  ]
  const { all } = splitPinned(order, 'rooms', rooms, (r) => r.id, (r) => r.pinned)
  assert.deepEqual(all.map((r) => r.id), ['p2', 'p1', 'u2', 'u1'])
})

test('pinFirst places a newly pinned room at the start of the pinned group', () => {
  const order = new Order(storage())
  order.set('rooms', ['p1', 'p2', 'u1'], ['p1', 'p2', 'u1'])
  pinFirst(order, 'rooms', ['p1', 'p2', 'u1'], 'u1')
  const rooms = [
    { id: 'p1', pinned: true },
    { id: 'p2', pinned: true },
    { id: 'u1', pinned: true },
  ]
  const { pinned } = splitPinned(order, 'rooms', rooms, (r) => r.id, (r) => r.pinned)
  assert.deepEqual(pinned.map((r) => r.id), ['u1', 'p1', 'p2'])
})
