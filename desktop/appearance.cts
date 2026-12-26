// The look the page asks the shell's own windows to match. A theme can come from anywhere, and these windows say what
// the user is about to agree to: colours are taken only as plain opaque values, and only while the words stay readable.
'use strict'

export interface Look { scheme: 'light' | 'dark' | 'system'; colors: Record<string, string> | null }

const NAMES = ['surface', 'ink', 'soft', 'line', 'strong', 'on_strong', 'warn', 'focus'] as const
// What is written on what, and how much contrast it needs at least (WCAG AA for text).
const READ: [string, string, number][] = [['ink', 'surface', 4.5], ['soft', 'surface', 4.5], ['warn', 'surface', 4.5], ['on_strong', 'strong', 4.5], ['strong', 'surface', 3]]

function rgb(value: unknown): [number, number, number] | null {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : ''
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(text)?.[1]
  if (hex) {
    const full = hex.length === 3 ? [...hex].map((digit) => digit + digit).join('') : hex
    return [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16)) as [number, number, number]
  }
  const list = /^rgb\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})\s*\)$/.exec(text)?.slice(1).map(Number)
  return list && list.every((part) => part <= 255) ? list as [number, number, number] : null
}
const light = (color: [number, number, number]) => {
  const [r, g, b] = color.map((part) => { const c = part / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4 }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: [number, number, number], b: [number, number, number]) => { const [low, high] = [light(a), light(b)].sort((x, y) => x - y) as [number, number]; return (high + 0.05) / (low + 0.05) }

function readLook(input: unknown): Look {
  const { scheme, colors } = Object(input) as { scheme?: unknown; colors?: unknown }
  const look: Look = { scheme: scheme === 'light' || scheme === 'dark' ? scheme : 'system', colors: null }
  const read = Object.fromEntries(NAMES.map((name) => [name, rgb((Object(colors) as Record<string, unknown>)[name])]))
  if (NAMES.some((name) => !read[name]) || READ.some(([a, b, least]) => contrast(read[a]!, read[b]!) < least)) return look
  look.colors = Object.fromEntries(NAMES.map((name) => [name, `rgb(${read[name]!.join(' ')})`]))
  return look
}

const lookCss = (look: Look) => (look.colors ? `:root:root { ${Object.entries(look.colors).map(([name, value]) => `--${name.replace('_', '-')}: ${value};`).join(' ')} }` : '')

const exported = { readLook, lookCss }
export type AppearanceModule = typeof exported
module.exports = exported
