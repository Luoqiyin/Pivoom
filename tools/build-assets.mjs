// Generates desktop runtime icon/avatar modules and platform SVG copies FROM the platform-neutral
// source of truth under design/:
//   - design/icons/ui/{manifest.json,*.svg}        -> web/src/desktop/icons.ts
//   - design/avatars/{manifest.json,art/*.svg}     -> web/src/desktop/looks-art.ts
//   - design/avatars/{manifest.json,agents/*.svg}  -> web/src/desktop/looks-agents.ts
//   - design/icons/brand/*.svg                     -> desktop/assets/icons/*.svg + web/assets/app-icon.svg
//
// Run with --check to verify every generated file is in sync with design/ (CRLF-safe).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const check = process.argv.includes('--check')
const norm = (s) => s.replace(/\r\n/g, '\n')
const drift = []

function syncGenerated(relPath, content) {
  const full = path.join(root, relPath)
  const expected = norm(content)
  if (check) {
    const cur = fs.existsSync(full) ? norm(fs.readFileSync(full, 'utf8')) : null
    if (cur !== expected) drift.push(relPath)
    return
  }
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, expected, 'utf8')
}

function checkNoOrphanSvgs(relDir, listedFiles) {
  const dir = path.join(root, relDir)
  if (!fs.existsSync(dir)) return
  for (const file of fs.readdirSync(dir)) {
    if (file.endsWith('.svg') && !listedFiles.has(file)) {
      drift.push(`${relDir}/${file} (unlisted in manifest.json)`)
    }
  }
}

function escapeSingleQuoted(str) {
  return str.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

// ---- 1. UI Icons: design/icons/ui/*.svg -> web/src/desktop/icons.ts ----
const uiManifest = JSON.parse(fs.readFileSync(path.join(root, 'design', 'icons', 'ui', 'manifest.json'), 'utf8'))
const uiListed = new Set()
const shapeLines = []
for (const entry of uiManifest.icons) {
  uiListed.add(entry.file)
  const svgRaw = norm(fs.readFileSync(path.join(root, 'design', 'icons', 'ui', entry.file), 'utf8')).trim()
  const innerMatch = svgRaw.match(/^<svg\b[^>]*viewBox="0 0 16 16"[^>]*>([\s\S]*?)<\/svg>$/)
  if (!innerMatch) throw new Error(`Invalid 16x16 UI icon SVG: design/icons/ui/${entry.file}`)
  const inner = innerMatch[1].replace(/\s*\n\s*/g, '').trim()
  shapeLines.push(`  ${entry.name}: '${escapeSingleQuoted(inner)}',`)
}
checkNoOrphanSvgs('design/icons/ui', uiListed)

const iconsTs = [
  '// AUTO-GENERATED from design/icons/ui/*.svg and design/icons/ui/manifest.json by tools/build-assets.mjs.',
  '// Do not edit by hand; update the raw SVGs under design/icons/ui/ and run `node tools/build-assets.mjs`.',
  '// The desktop\'s own icons, drawn for Pivoom: a 16-unit grid, 1.5 lines with round ends, one style throughout.',
  '// A button that shows only an icon always says in words what it does, on hover and to a screen reader.',
  "import { el, type Props } from './dom.ts'",
  '',
  'const SHAPES = {',
  ...shapeLines,
  '} as const',
  '',
  'export type IconName = keyof typeof SHAPES',
  '',
  'export function icon(name: IconName, size = 16): SVGSVGElement {',
  "  const box = document.createElement('template')",
  '  box.innerHTML = `<svg viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${SHAPES[name]}</svg>`',
  '  return box.content.firstChild as SVGSVGElement',
  '}',
  '',
  '/** A button that shows only an icon; label is what the hover and a screen reader say. */',
  "export const iconButton = (name: IconName, label: string, onclick: ((event: MouseEvent) => void) | null | undefined, className = 'desk-icon', props: Props = {}) =>",
  "  el('button', { type: 'button', className, onclick, title: label, 'aria-label': label, data: { key: label }, ...props }, icon(name))",
  '',
  '/** Gives a button in the page\'s markup its icon, keeping its words for hover and screen readers. */',
  "export function setIcon(node: HTMLElement, name: IconName, label = node.textContent?.trim() || '') {",
  '  node.title = label',
  "  node.setAttribute('aria-label', label)",
  '  node.replaceChildren(icon(name))',
  '}',
  '',
  '/** What waits for the person: the tray fills with up to three papers; the exact count is in the badge beside it. */',
  "export const inboxIconName = (count: number): IconName => count <= 0 ? 'inbox0' : count === 1 ? 'inbox1' : count === 2 ? 'inbox2' : 'inbox3'",
  '',
  'export const ICON_NAMES = Object.keys(SHAPES) as IconName[]',
  '',
].join('\n')
syncGenerated('web/src/desktop/icons.ts', iconsTs)

// ---- 2. Avatars: design/avatars/{art,personas,agents}/*.svg -> web/src/desktop/looks-*.ts ----
const avatarManifest = JSON.parse(fs.readFileSync(path.join(root, 'design', 'avatars', 'manifest.json'), 'utf8'))
const GROUP_CONFIG = {
  art: {
    out: 'web/src/desktop/looks-art.ts',
    exportName: 'ART',
    typeDecl: 'Record<string, { label: string; svg: string }>',
    hasHue: false,
    header: [
      '// AUTO-GENERATED from design/avatars/art/*.svg and design/avatars/manifest.json by tools/build-assets.mjs.',
      '// Do not edit by hand; update the raw SVGs under design/avatars/art/ and run `node tools/build-assets.mjs`.',
      '// Pictures that come with the app (12-18): small companions and things from a study, drawn for Pivoom on a 32 grid,',
      '// each a whole svg with its own ground. Only plain shapes: no scripts, outside links, fonts or filters.',
    ],
  },
  agents: {
    out: 'web/src/desktop/looks-agents.ts',
    exportName: 'AGENTS',
    typeDecl: 'Record<string, { label: string; svg: string; hue: number }>',
    hasHue: true,
    header: [
      '// AUTO-GENERATED from design/avatars/agents/*.svg and design/avatars/manifest.json by tools/build-assets.mjs.',
      '// Do not edit by hand; update the raw SVGs under design/avatars/agents/ and run `node tools/build-assets.mjs`.',
      '// Marks of the agents and models a member may be, for the user to pick as its picture (12-18). One colour each',
      '// (currentColor) on a clear ground, so the picture takes the ground and ink of the hue the user picks, like the letters do.',
      '// hue: the one shown until the user picks another.',
      '//',
      '// The marks belong to their owners; they are here only so a user can tell members apart, and say nothing about who',
      '// made Pivoom or who stands behind it. Drawn from @lobehub/icons-static-svg, set on a 32 grid with room around them:',
      '//',
      '// MIT License',
      '//',
      '// Copyright (c) 2023 LobeHub',
      '//',
      '// Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated',
      '// documentation files (the "Software"), to deal in the Software without restriction, including without limitation the',
      '// rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit',
      '// persons to whom the Software is furnished to do so, subject to the following conditions:',
      '//',
      '// The above copyright notice and this permission notice shall be included in all copies or substantial portions of the',
      '// Software.',
      '//',
      '// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE',
      '// WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR',
      '// COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR',
      '// OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.',
    ],
  },
}

let totalAvatars = 0
for (const group of avatarManifest.groups) {
  const cfg = GROUP_CONFIG[group.id]
  if (!cfg) throw new Error(`Unknown avatar group in manifest: ${group.id}`)
  const listed = new Set()
  const entryLines = []
  for (const item of group.items) {
    listed.add(path.basename(item.file))
    const svg = norm(fs.readFileSync(path.join(root, 'design', 'avatars', item.file), 'utf8')).replace(/\s*\n\s*/g, '').trim()
    if (!/^<svg viewBox="0 0 32 32" xmlns="http:\/\/www\.w3\.org\/2000\/svg">.*<\/svg>$/.test(svg)) {
      throw new Error(`Invalid 32x32 avatar SVG: design/avatars/${item.file}`)
    }
    const keyExpr = /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(item.id) ? item.id : `'${item.id}'`
    const huePart = cfg.hasHue ? ` hue: ${Number(item.defaultHue ?? 210)},` : ''
    const labelKey = `looks.${group.id === 'agents' ? 'agent' : 'art'}.${group.id === 'agents' ? item.id.replace(/^agent-/, '') : item.id}`
    entryLines.push(`  ${keyExpr}: { label: t('${labelKey}'),${huePart} svg: '${escapeSingleQuoted(svg)}' },`)
    totalAvatars += 1
  }
  checkNoOrphanSvgs(`design/avatars/${group.id}`, listed)
  const tsContent = [
    ...cfg.header,
    "import { t } from '../i18n/index.ts'",
    `export const ${cfg.exportName}: ${cfg.typeDecl} = {`,
    ...entryLines,
    '}',
    '',
  ].join('\n')
  syncGenerated(cfg.out, tsContent)
}

// ---- 3. Brand & Tray SVGs: design/icons/brand/*.svg -> desktop/assets/icons/*.svg + web/assets/app-icon.svg ----
const brandDir = path.join(root, 'design', 'icons', 'brand')
const brandFiles = fs.readdirSync(brandDir).filter((f) => f.endsWith('.svg')).sort()
for (const file of brandFiles) {
  const raw = fs.readFileSync(path.join(brandDir, file), 'utf8')
  syncGenerated(`desktop/assets/icons/${file}`, raw)
  if (file === 'app-icon.svg') {
    syncGenerated('web/assets/app-icon.svg', raw)
  }
}

if (check) {
  if (drift.length) {
    console.error(`Generated asset files are out of sync with design/ (${drift.length} items):`, drift.slice(0, 10))
    console.error('Run: node tools/build-assets.mjs')
    process.exit(1)
  }
  console.log(`Design assets sync check passed (${uiManifest.icons.length} UI icons, ${brandFiles.length} brand SVGs, ${totalAvatars} avatars generated from design/).`)
} else {
  console.log(`Generated desktop assets from design/: ${uiManifest.icons.length} UI icons, ${brandFiles.length} brand SVGs, ${totalAvatars} avatars.`)
}
