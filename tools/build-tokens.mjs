// Generates platform-specific theme artifacts from the platform-neutral W3C Design Tokens source:
//   design/tokens/themes.tokens.json -> web/styles/tokens.css + web/src/desktop/themes-data.ts
// Run with --check to verify generated files are in sync with the source.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourcePath = path.join(root, 'design', 'tokens', 'themes.tokens.json')
const layoutPath = path.join(root, 'design', 'tokens', 'theme-layouts.json')
const cssOutPath = path.join(root, 'web', 'styles', 'tokens.css')
const tsOutPath = path.join(root, 'web', 'src', 'desktop', 'themes-data.ts')

const data = JSON.parse(fs.readFileSync(sourcePath, 'utf8'))
const layouts = JSON.parse(fs.readFileSync(layoutPath, 'utf8'))

function buildCss(doc) {
  const lines = [
    '/* AUTO-GENERATED from design/tokens/themes.tokens.json by tools/build-tokens.mjs. */',
    '/* Do not edit by hand; update the neutral tokens source and run `node tools/build-tokens.mjs`. */',
    '',
  ]
  const baseId = doc.meta.defaultLight
  const baseTheme = doc.themes[baseId]
  lines.push(':root {')
  lines.push(`  color-scheme: ${baseTheme.mode};`)
  for (const [key, entry] of Object.entries(baseTheme.tokens)) {
    lines.push(`  --${key}: ${entry.$value};`)
  }
  lines.push(`  --motion-speed: ${baseTheme.motion.speedScale};`)
  lines.push(`  --motion-damping: ${baseTheme.motion.dampingScale};`)
  lines.push('  /* Motion base values mirror src/desktop/motion-tokens.ts (checked by motion.test.mjs). */')
  for (const [name, entry] of Object.entries(doc.motionBase.duration)) {
    lines.push(`  --motion-${name}: ${entry.$value};`)
  }
  lines.push(`  --ease-enter: ${doc.motionBase.easing.enter.$value};`)
  lines.push('}')
  lines.push('')

  for (const id of doc.meta.order) {
    const theme = doc.themes[id]
    if (!theme) throw new Error(`Missing theme definition: ${id}`)
    lines.push(`:root[data-theme="${id}"] {`)
    lines.push(`  color-scheme: ${theme.mode};`)
    for (const [key, entry] of Object.entries(theme.tokens)) {
      lines.push(`  --${key}: ${entry.$value};`)
    }
    lines.push(`  --motion-speed: ${theme.motion.speedScale};`)
    lines.push(`  --motion-damping: ${theme.motion.dampingScale};`)
    if (theme.material) {
      lines.push(`  /* Material parameters (platform-neutral source: design/tokens/themes.tokens.json) */`)
      lines.push(`  --mat-kind: ${theme.material.kind};`)
      if (theme.material.refraction) {
        lines.push(`  --mat-bezel: ${theme.material.refraction.bezelPx}px;`)
        lines.push(`  --mat-bezel-compact: ${theme.material.refraction.bezelCompactPx}px;`)
        lines.push(`  --mat-displacement: ${theme.material.refraction.displacementScale};`)
        lines.push(`  --mat-chromatic: ${theme.material.refraction.chromaticSpread};`)
      }
      if (theme.material.optics) {
        lines.push(`  --mat-blur: ${theme.material.optics.blurPx}px;`)
        lines.push(`  --mat-blur-compact: ${theme.material.optics.blurCompactPx}px;`)
        lines.push(`  --mat-saturate: ${theme.material.optics.saturate};`)
        lines.push(`  --mat-brightness: ${theme.material.optics.brightness};`)
        lines.push(`  --mat-caustic-shadow: ${theme.material.optics.causticShadow};`)
      }
      if (theme.material.light) {
        lines.push(`  --lg-angle: ${theme.material.light.defaultAngleDeg}deg;`)
        lines.push(`  --mat-rim-width: ${theme.material.light.rimWidthPx}px;`)
        lines.push(`  --mat-specular: ${theme.material.light.specularStrength};`)
      }
      if (theme.material.dynamics) {
        lines.push(`  --mat-press-scale: ${theme.material.dynamics.pressScale};`)
        lines.push(`  --mat-release-curve: ${theme.material.dynamics.releaseCurve};`)
      }
    }
    lines.push('}')
    lines.push('')
    if (theme.darkVariant) {
      lines.push(`:root[data-theme="${id}"][data-glass-tone="dark"] {`)
      lines.push(`  color-scheme: dark;`)
      for (const [key, val] of Object.entries(theme.darkVariant)) {
        lines.push(`  --${key}: ${val};`)
      }
      lines.push('}')
      lines.push('')
    }
    if (theme.reducedTransparency) {
      lines.push(`:root[data-theme="${id}"][data-reduced-transparency="true"] {`)
      for (const [key, val] of Object.entries(theme.reducedTransparency)) {
        lines.push(`  --${key}: ${val};`)
      }
      lines.push('}')
      lines.push(`@media (prefers-reduced-transparency: reduce) {`)
      lines.push(`  :root[data-theme="${id}"] {`)
      for (const [key, val] of Object.entries(theme.reducedTransparency)) {
        lines.push(`    --${key}: ${val};`)
      }
      lines.push('  }')
      lines.push('}')
      lines.push('')
    }
    const layout = layouts.themes?.[id]
    if (layout?.desktopCss?.length) {
      lines.push(`/* Structural layout layer: ${id} */`)
      for (const rule of layout.desktopCss) lines.push(rule)
      lines.push('')
    }
  }
  return lines.join('\n')
}

function buildTs(doc) {
  const presets = doc.meta.order.map((id) => {
    const t = doc.themes[id]
    const v = (k) => t.tokens[k].$value
    return {
      id,
      name: `t:themes.${id}.name`,
      tag: `t:themes.${id}.tag`,
      mode: t.mode,
      tagline: `t:themes.${id}.tagline`,
      motion: t.motion,
      hasTransparency: Boolean(t.reducedTransparency),
      preview: {
        canvas: v('bg-canvas'),
        canvasImage: v('bg-canvas-image'),
        subtle: v('bg-subtle'),
        surface: v('bg-surface'),
        elevated: v('bg-elevated'),
        border: v('border-hairline'),
        borderStrong: v('border-strong'),
        borderWidth: v('border-width'),
        ink: v('ink-primary'),
        muted: v('ink-muted'),
        humanBg: v('accent-human-bg'),
        humanBorder: v('accent-human-border'),
        humanInk: v('accent-human-ink'),
        statusOk: v('status-ok'),
        radiusSm: v('radius-sm'),
        radiusMd: v('radius-md'),
        radiusLg: v('radius-lg'),
        shadow: v('shadow-card'),
        sheen: v('surface-sheen'),
        fontBody: v('font-body'),
        fontHeading: v('font-heading'),
      },
      tokens: Object.fromEntries(Object.entries(t.tokens).map(([k, entry]) => [k, entry.$value])),
      ...(t.material ? { material: t.material } : {}),
      ...(t.darkVariant ? { darkVariant: t.darkVariant } : {}),
      ...(t.reducedTransparency ? { reducedTransparency: t.reducedTransparency } : {}),
    }
  })

  return [
    '// AUTO-GENERATED from design/tokens/themes.tokens.json by tools/build-tokens.mjs.',
    '// Do not edit by hand. A theme is named in design/i18n/<locale>/themes.json.',
    "import { t } from '../i18n/index.ts'",
    '',
    'export type ThemeMode = \'light\' | \'dark\'',
    'export type ThemeMotion = { speedScale: number; dampingScale: number }',
    'export type ThemePreview = {',
    '  canvas: string; canvasImage: string; subtle: string; surface: string; elevated: string',
    '  border: string; borderStrong: string; borderWidth: string; ink: string; muted: string',
    '  humanBg: string; humanBorder: string; humanInk: string; statusOk: string',
    '  radiusSm: string; radiusMd: string; radiusLg: string; shadow: string; sheen: string',
    '  fontBody: string; fontHeading: string',
    '}',
    'export type BuiltinTheme = {',
    '  id: string; name: string; tag: string; mode: ThemeMode; tagline: string',
    '  motion: ThemeMotion; hasTransparency: boolean; preview: ThemePreview',
    '  tokens: Record<string, string>; material?: Record<string, unknown>; darkVariant?: Record<string, string>; reducedTransparency?: Record<string, string>',
    '}',
    '',
    `export const DEFAULT_LIGHT_THEME = ${JSON.stringify(doc.meta.defaultLight)}`,
    `export const DEFAULT_DARK_THEME = ${JSON.stringify(doc.meta.defaultDark)}`,
    '',
    `export const BUILTIN_THEMES: BuiltinTheme[] = ${JSON.stringify(presets, null, 2).replace(/"t:(themes\.[\w.-]+)"/g, "t('$1')")}`,
    '',
    'export const THEME_BY_ID: Record<string, BuiltinTheme> = Object.fromEntries(BUILTIN_THEMES.map((item) => [item.id, item]))',
    '',
  ].join('\n')
}

const css = buildCss(data)
const ts = buildTs(data)

if (process.argv.includes('--check')) {
  const norm = (s) => s.replace(/\r\n/g, '\n')
  const curCss = fs.existsSync(cssOutPath) ? fs.readFileSync(cssOutPath, 'utf8') : ''
  const curTs = fs.existsSync(tsOutPath) ? fs.readFileSync(tsOutPath, 'utf8') : ''
  if (norm(curCss) !== norm(css) || norm(curTs) !== norm(ts)) {
    console.error('Generated theme files are out of sync with design/tokens/themes.tokens.json. Run: node tools/build-tokens.mjs')
    process.exit(1)
  }
  console.log('Design tokens sync check passed (10 themes).')
} else {
  fs.writeFileSync(cssOutPath, css, 'utf8')
  fs.writeFileSync(tsOutPath, ts, 'utf8')
  console.log(`Generated web/styles/tokens.css and web/src/desktop/themes-data.ts (${data.meta.order.length} themes).`)
}
