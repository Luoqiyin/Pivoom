import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { BUILTIN_THEMES, DEFAULT_DARK_THEME, DEFAULT_LIGHT_THEME, THEME_BY_ID } from './themes-data.ts'
import { effectiveReducedTransparency, resolveThemeId, sanitizePreference } from './theme.ts'

function parseColor(str: string): [number, number, number, number] {
  const s = str.trim()
  if (s.startsWith('#')) {
    let hex = s.slice(1)
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('')
    const r = parseInt(hex.slice(0, 2), 16)
    const g = parseInt(hex.slice(2, 4), 16)
    const b = parseInt(hex.slice(4, 6), 16)
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1
    return [r, g, b, a]
  }
  const m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/)
  if (!m) throw new Error(`Unsupported color format: ${str}`)
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])]
}

function composite(fg: [number, number, number, number], bg: [number, number, number, number]): [number, number, number, number] {
  const a = fg[3]
  return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1]
}

function luminance([r, g, b]: [number, number, number, number]): number {
  const f = (c: number) => {
    const n = c / 255
    return n <= 0.03928 ? n / 12.92 : Math.pow((n + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b)
}

function contrast(fgStr: string, bgStr: string, underStr: string): number {
  const under = parseColor(underStr)
  let bg = parseColor(bgStr)
  if (bg[3] < 1) bg = composite(bg, under)
  let fg = parseColor(fgStr)
  if (fg[3] < 1) fg = composite(fg, bg)
  const l1 = luminance(fg)
  const l2 = luminance(bg)
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
}

function colorDistance(aStr: string, bStr: string): number {
  const a = parseColor(aStr)
  const b = parseColor(bStr)
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2])
}

test('ships at least 10 built-in themes with liquid-glass first and paper-ink default', () => {
  assert.ok(BUILTIN_THEMES.length >= 10)
  assert.equal(BUILTIN_THEMES[0]!.id, 'liquid-glass')
  assert.equal(DEFAULT_LIGHT_THEME, 'paper-ink')
  assert.equal(DEFAULT_DARK_THEME, 'midnight-slate')
  assert.ok(THEME_BY_ID['liquid-glass']?.reducedTransparency)
})

test('every theme passes WCAG AA contrast (and AAA for high-contrast) using real luminance math', () => {
  for (const theme of BUILTIN_THEMES) {
    const t = theme.tokens
    const under = t['bg-canvas']!
    const minBody = theme.id === 'high-contrast' ? 7.0 : 4.5
    const pairs: [string, string, string, number][] = [
      ['ink-primary on bg-surface', t['ink-primary']!, t['bg-surface']!, minBody],
      ['ink-primary on bg-canvas', t['ink-primary']!, t['bg-canvas']!, minBody],
      ['ink-primary on bg-subtle', t['ink-primary']!, t['bg-subtle']!, minBody],
      ['ink-secondary on bg-surface', t['ink-secondary']!, t['bg-surface']!, minBody],
      ['ink-muted on bg-surface', t['ink-muted']!, t['bg-surface']!, 4.5],
      ['accent-human-ink on accent-human-bg', t['accent-human-ink']!, t['accent-human-bg']!, minBody],
      ['accent-dsh on bg-surface', t['accent-dsh']!, t['bg-surface']!, minBody],
      ['accent-codex on bg-surface', t['accent-codex']!, t['bg-surface']!, minBody],
      ['status-ok on status-ok-bg', t['status-ok']!, t['status-ok-bg']!, minBody],
      ['status-warn on status-warn-bg', t['status-warn']!, t['status-warn-bg']!, minBody],
      ['status-guard on status-guard-bg', t['status-guard']!, t['status-guard-bg']!, minBody],
    ]
    for (const [label, fg, bg, min] of pairs) {
      const ratio = contrast(fg, bg, under)
      assert.ok(ratio >= min, `${theme.id}: ${label} contrast ${ratio.toFixed(2)} < ${min}`)
    }
    // Member semantic colors remain distinguishable from each other in every theme
    assert.ok(colorDistance(t['accent-human-ink']!, t['accent-codex']!) >= 60, `${theme.id}: human vs codex too close`)
    assert.ok(colorDistance(t['accent-dsh']!, t['accent-codex']!) >= 60, `${theme.id}: dsh vs codex too close`)
  }
})

test('follow-system and reduced-transparency preferences resolve predictably', () => {
  const manual = sanitizePreference({ follow: 'manual', themeId: 'liquid-glass' })
  assert.equal(resolveThemeId(manual, true), 'liquid-glass')
  assert.equal(resolveThemeId(manual, false), 'liquid-glass')

  const sys = sanitizePreference({ follow: 'system', lightThemeId: 'warm-amber', darkThemeId: 'sumi-washi' })
  assert.equal(resolveThemeId(sys, false), 'warm-amber')
  assert.equal(resolveThemeId(sys, true), 'sumi-washi')

  const fallback = sanitizePreference({ follow: 'system', lightThemeId: 'unknown', darkThemeId: 'unknown' })
  assert.equal(resolveThemeId(fallback, false), DEFAULT_LIGHT_THEME)
  assert.equal(resolveThemeId(fallback, true), DEFAULT_DARK_THEME)

  assert.equal(effectiveReducedTransparency(manual, false), false)
  assert.equal(effectiveReducedTransparency(manual, true), true)
  assert.equal(effectiveReducedTransparency({ ...manual, reducedTransparency: true }, false), true)
})

test('tokens.css exposes all 10 theme blocks and reduced-transparency fallback', () => {
  const css = readFileSync(new URL('../../styles/tokens.css', import.meta.url), 'utf8')
  for (const theme of BUILTIN_THEMES) {
    assert.ok(css.includes(`:root[data-theme="${theme.id}"]`), `missing CSS block for ${theme.id}`)
  }
  assert.ok(css.includes('@media (prefers-reduced-transparency: reduce)'))
  assert.ok(css.includes('[data-reduced-transparency="true"]'))
})
