import assert from 'node:assert/strict'
import test from 'node:test'
import { NAV, PANEL, STRIP, clampWidth, draggedWidth, steppedWidth, storedWidth } from './sides.ts'

test('a dragged side stays within its limits, so the middle is never squeezed away', () => {
  assert.equal(draggedWidth(NAV, 232, 40), 272)
  assert.equal(draggedWidth(NAV, 232, 500), NAV.max)
  assert.equal(draggedWidth(NAV, 232, -500), NAV.min)
  // The panel sits on the right: dragging its edge left widens it.
  assert.equal(draggedWidth(PANEL, 320, -60), 380)
  assert.equal(draggedWidth(PANEL, 320, 60), 280)
  assert.equal(draggedWidth(PANEL, 320, -900), PANEL.max)
  assert.equal(clampWidth(NAV, 250.6), 251)
})

test('a kept width is read back, and anything else means the usual one', () => {
  assert.equal(storedWidth(NAV, '300'), 300)
  assert.equal(storedWidth(NAV, '9999'), NAV.max)
  for (const saved of [null, '', 'wide', 'NaN']) assert.equal(storedWidth(NAV, saved), NAV.base)
  assert.equal(storedWidth(PANEL, null), 320)
  // The folded directory keeps its icon strip whatever width it has open.
  assert.ok(NAV.min > STRIP)
})

test('arrow keys move the edge 16px towards where they point', () => {
  assert.equal(steppedWidth(NAV, 232, 'ArrowRight'), 248)
  assert.equal(steppedWidth(NAV, 232, 'ArrowLeft'), 216)
  assert.equal(steppedWidth(PANEL, 320, 'ArrowLeft'), 336)
  assert.equal(steppedWidth(PANEL, 320, 'ArrowRight'), 304)
  assert.equal(steppedWidth(NAV, NAV.max, 'ArrowRight'), NAV.max)
  assert.equal(steppedWidth(NAV, 232, 'Enter'), 232)
})
