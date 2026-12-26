import test from 'node:test'
import assert from 'node:assert/strict'
import { oneAtATime } from './reload.ts'

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms))

test('changes that never stop do not keep a load from finishing', async () => {
  let generation = 0, shown = 0, running = 0, most = 0
  const ask = oneAtATime(async () => {
    const mine = ++generation
    most = Math.max(most, ++running)
    await wait(20)
    running--
    if (mine === generation) shown++
  })
  const storm = setInterval(ask, 1)
  await wait(300)
  clearInterval(storm)
  assert.ok(shown >= 3, 'shown ' + shown)
  assert.equal(most, 1)
})

test('what changes during a load is loaded once more after it', async () => {
  let value = 0, shown = -1, loads = 0
  const ask = oneAtATime(async () => { loads++; const now = value; await wait(15); shown = now })
  ask()
  await wait(5)
  for (value = 1; value < 6; value++) ask()
  value = 6
  await wait(60)
  assert.equal(shown, 6)
  assert.equal(loads, 2)
})

test('a load that never answers, or fails, does not hold back the next', async () => {
  let loads = 0
  const ask = oneAtATime(() => { loads++; return loads === 1 ? new Promise(() => {}) : loads === 2 ? Promise.reject(Error('gone')) : Promise.resolve() }, 20)
  for (let n = 0; n < 3; n++) { ask(); await wait(40) }
  assert.equal(loads, 3)
})
