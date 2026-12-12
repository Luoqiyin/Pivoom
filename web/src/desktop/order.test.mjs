import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Order } from './order.js'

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
