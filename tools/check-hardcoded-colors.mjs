#!/usr/bin/env node
// Guard against hardcoded colors in hand-written stylesheets (web/styles/*.css, excluding generated tokens.css).
// Parametric member hues (hsl(var(--hue...))) and miniature theme preview swatches (.theme-thumb__*) are exempt.
// Exit 0 when clean; exit 1 with file:line diagnostics when hardcoded colors are found.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const stylesDir = path.join(root, 'web', 'styles')
const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\(/g

function isExemptLine(line) {
  if (/^\s*\/\*/.test(line)) return true
  if (line.includes('color-ok')) return true
  if (line.includes('.theme-thumb__')) return true
  // Parametric HSL using CSS variable hue/saturation/lightness tokens
  const stripped = line.replace(/hsla?\(\s*var\(--[^)]+\)[^)]*\)/g, '')
  return !COLOR_RE.test(stripped)
}

let violations = []
for (const name of fs.readdirSync(stylesDir)) {
  if (!name.endsWith('.css') || name === 'tokens.css') continue
  const full = path.join(stylesDir, name)
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    COLOR_RE.lastIndex = 0
    if (!COLOR_RE.test(line)) continue
    COLOR_RE.lastIndex = 0
    if (!isExemptLine(line)) {
      violations.push(`web/styles/${name}:${i + 1}: ${line.trim()}`)
    }
  }
}

if (violations.length) {
  console.error(`Found ${violations.length} hardcoded color(s) outside tokens.css:`)
  for (const v of violations) console.error('  ' + v)
  process.exit(1)
}
console.log('Hardcoded color check passed (web/styles/, excluding tokens.css & theme preview thumbnails).')
