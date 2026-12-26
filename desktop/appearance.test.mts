import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import test from 'node:test'

const { readLook, lookCss } = createRequire(import.meta.url)('./appearance.cts') as import('./appearance.cts').AppearanceModule
const paper = { surface: '#ffffff', ink: '#1d2024', soft: '#535962', line: '#d5d0c4', strong: '#1d2024', on_strong: '#fff', warn: '#9b5c10', focus: '#1f4d3f' }

test('a readable theme is followed', () => {
  const look = readLook({ scheme: 'light', colors: paper })
  assert.equal(look.scheme, 'light')
  assert.match(lookCss(look), /--on-strong: rgb\(255 255 255\);/)
})
test('colours that would hide the words are left out, the scheme still counts', () => {
  for (const bad of [{ ink: '#fefefe' }, { warn: '#ffffff' }, { on_strong: '#1d2024' }, { strong: '#fafafa', on_strong: '#000' }]) {
    const look = readLook({ scheme: 'dark', colors: { ...paper, ...bad } })
    assert.deepEqual(look, { scheme: 'dark', colors: null })
    assert.equal(lookCss(look), '')
  }
})
test('only plain opaque colours pass, so nothing else reaches the style sheet', () => {
  for (const surface of ['rgba(255,255,255,.5)', '#ffffff80', 'red; } body { display: none', 'url(x)', 'rgb(300,1,1)', undefined, 7]) assert.equal(readLook({ scheme: 'light', colors: { ...paper, surface } }).colors, null)
  assert.deepEqual(readLook(null), { scheme: 'system', colors: null })
})
