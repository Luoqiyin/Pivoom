import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { MOTION, THEME_MOTION_PROFILES, resolveDuration, resolveSpring } from './motion-tokens.ts'
import { Run, left } from './spring.ts'
import { BUILTIN_THEMES } from './themes-data.ts'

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

test('every theme motion profile maps cleanly onto MOTION tokens within safe bounds', () => {
  for (const theme of BUILTIN_THEMES) {
    const profile = THEME_MOTION_PROFILES[theme.id]
    assert.ok(profile, `missing motion profile in motion-tokens.ts for ${theme.id}`)
    assert.deepEqual(profile, theme.motion, `motion profile mismatch for ${theme.id}`)
    for (const name of ['snap', 'settle', 'space']) {
      const sp = resolveSpring(name, profile)
      assert.ok(sp.response >= 0.12 && sp.response <= 0.45, `${theme.id}.${name} response out of bounds`)
      assert.ok(sp.dampingRatio >= 0.78 && sp.dampingRatio <= 1.15, `${theme.id}.${name} damping out of bounds`)
      const run = new Run(sp, { y: 120, o: 0 }, {}, {})
      assert.ok(run.end < 0.85, `${theme.id}.${name} settles too slowly: ${run.end}`)
    }
    assert.equal(resolveDuration('highlight', profile), MOTION.duration.highlight)
    assert.ok(resolveDuration('micro', profile) >= 45)
  }
})
