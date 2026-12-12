import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { MOTION } from './motion-tokens.js'
import { Run, left } from './spring.js'

const { spring } = MOTION

test('only the door rebounds', () => {
  for (const [name, value] of Object.entries(spring)) {
    const past = Math.min(...Array.from({ length: 200 }, (_, i) => left(value, 100, 0, i / 100)))
    if (name === 'door') assert.ok(past < -3)
    else assert.ok(past > -0.5, `${name} overshoots by ${past}`)
  }
})

test('a run that is taken over keeps its place and speed', () => {
  const { place, speed } = new Run(spring.settle, { y: 80 }, {}, {}).at(0.08)
  const second = new Run(spring.settle, { ...place, y: place.y + 60 }, speed, {}).at(0)
  assert.ok(speed.y < -100)
  assert.ok(Math.abs(second.place.y - place.y - 60) < 1e-9)
  assert.ok(Math.abs(second.speed.y - speed.y) < 5)
})

test('runs end at their target and soon', () => {
  for (const value of Object.values(spring)) {
    const run = new Run(value, { x: 320, o: 0 }, {}, {})
    assert.ok(run.end < 0.75, String(run.end))
    assert.ok(Math.abs(run.at(run.end).place.x) < 0.3)
  }
})

test('tokens.css repeats the same numbers', () => {
  const css = readFileSync(new URL('../../styles/tokens.css', import.meta.url), 'utf8')
  for (const name of ['instant', 'micro', 'brand', 'highlight']) assert.ok(css.includes(`--motion-${name}: ${MOTION.duration[name]}ms;`), name)
  assert.ok(css.includes(`--ease-enter: cubic-bezier(${MOTION.easing.enter.join(', ')});`))
})
