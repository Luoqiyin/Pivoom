import assert from 'node:assert/strict'
import test from 'node:test'
import type { CallInput } from '../../../shared/index.mts'
import { PRESET_GROUPS, PRESETS, hueOf, lettersOf, resolvePreset } from './looks.ts'

test('every picture that comes with the app is a plain svg, offered in one group', () => {
  const offered = PRESET_GROUPS.flatMap(([, ids]) => ids)
  assert.deepEqual(offered.toSorted(), Object.keys(PRESETS).toSorted())
  assert.equal(offered.length, 30)
  assert.equal(PRESET_GROUPS.find(([name]) => name === '拟人形象'), undefined, 'third-party personas stay outside the open-source repo')
  for (const [id, preset] of Object.entries(PRESETS)) {
    assert.match(id, /^[a-z0-9][a-z0-9-]{0,39}$/)
    assert.match(preset.svg, /^<svg viewBox="0 0 32 32" xmlns="http:\/\/www\.w3\.org\/2000\/svg">.*<\/svg>$/s)
    assert.doesNotMatch(preset.svg, /<script|href|\son[a-z]+=|url\(|<style|<image|<text|<foreignObject/i, id)
  }
  assert.equal(resolvePreset('missing-pack-id'), undefined)
})

test('a one-colour picture takes the hue the user picked, or its own; the others have none to change', () => {
  assert.equal(hueOf({ kind: 'preset', id: 'agent-claude' }), PRESETS['agent-claude']!.hue)
  assert.equal(hueOf({ kind: 'preset', id: 'agent-claude', hue: 290 }), 290)
  assert.equal(hueOf({ kind: 'preset', id: 'owl', hue: 290 }), undefined)
  assert.equal(hueOf({ kind: 'text', text: '喵', hue: 35 }), 35)
  assert.equal(hueOf(null), undefined)
  assert.equal(lettersOf({ kind: 'text', text: '👩‍💻🐱', hue: 1 }, 'x'), '👩‍💻🐱')
})

test('the settings call takes every shape of picture, and null for the default', () => {
  const patch: CallInput<'updateSettings'> = { looks: { members: {
    a: { kind: 'text', text: '喵', hue: 35 }, b: { kind: 'image', src: 'data:image/webp;base64,AA==' },
    c: { kind: 'preset', id: 'agent-claude', hue: 160 }, d: null,
  } } }
  assert.equal(Object.keys(patch.looks?.members ?? {}).length, 4)
})
