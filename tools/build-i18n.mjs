// Generates the language packs of each program from the platform-neutral source:
//   design/i18n/<locale>/<area>.json -> web/src/i18n/messages.ts (every area, for the page and the two small windows)
//                                    -> desktop/messages.cts (the shell area, for the main process)
// An area is a file of its own so that people can work on different ones at the same time. Every locale must have the
// same areas and keys as the base locale (zh), and the same {placeholders} in each text. Outside core, a key starts
// with the name of its area. Run with --check to verify the generated files are in sync with the source.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const sourceDir = path.join(root, 'design', 'i18n')
const BASE = 'zh'
const SHELL = 'shell'

const placeholders = (text) => [...new Set([...String(text).matchAll(/\{(\w+)\}/g)].map((m) => m[1]))].sort().join(',')

/** { locale: { area: { key: text } } } */
export function load(dir = sourceDir) {
  const locales = {}
  for (const locale of fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
    locales[locale] = {}
    for (const file of fs.readdirSync(path.join(dir, locale)).filter((name) => name.endsWith('.json')).sort()) {
      locales[locale][file.slice(0, -5)] = JSON.parse(fs.readFileSync(path.join(dir, locale, file), 'utf8'))
    }
  }
  return locales
}

export const flat = (areas) => Object.assign({}, ...Object.values(areas))

export function problems(locales) {
  const out = []
  if (!locales[BASE]) return [`missing base locale ${BASE}`]
  const base = flat(locales[BASE])
  for (const [locale, areas] of Object.entries(locales)) {
    const home = {}
    for (const [area, pack] of Object.entries(areas)) {
      for (const [key, text] of Object.entries(pack)) {
        if (typeof text !== 'string' || !text.trim()) out.push(`${locale}: ${key} is empty`)
        if (area !== 'core' && !key.startsWith(area + '.')) out.push(`${locale}: ${key} should start with ${area}.`)
        if (key in home) out.push(`${locale}: ${key} is in both ${home[key]} and ${area}`)
        home[key] = area
      }
    }
    if (locale === BASE) continue
    const pack = flat(areas)
    for (const key of Object.keys(base)) {
      if (!(key in pack)) out.push(`${locale}: missing ${key}`)
      else if (placeholders(pack[key]) !== placeholders(base[key])) out.push(`${locale}: ${key} has placeholders {${placeholders(pack[key])}}, ${BASE} has {${placeholders(base[key])}}`)
    }
    for (const key of Object.keys(pack)) if (!(key in base)) out.push(`${locale}: extra ${key}`)
  }
  return out
}

const HEAD = [
  '// AUTO-GENERATED from design/i18n by tools/build-i18n.mjs.',
  '// Do not edit by hand; update the neutral language packs and run `node tools/build-i18n.mjs`.',
  '',
]
const order = (locales) => Object.keys(locales).sort((a, b) => (a === BASE ? -1 : b === BASE ? 1 : a.localeCompare(b)))
const table = (names, pick) => JSON.stringify(Object.fromEntries(names.map((name) => [name, pick(name)])), null, 2)

/** Each generated file with its text. */
export function render(locales) {
  const names = order(locales)
  return {
    'web/src/i18n/messages.ts': [...HEAD,
      `export const LOCALES = ${JSON.stringify(names)} as const`,
      'export type Locale = typeof LOCALES[number]',
      `export const MESSAGES: Record<Locale, Record<string, string>> = ${table(names, (name) => flat(locales[name]))}`,
      ''].join('\n'),
    'desktop/messages.cts': [...HEAD,
      `const MESSAGES: Record<string, Record<string, string>> = ${table(names, (name) => locales[name][SHELL] ?? {})}`,
      '',
      'module.exports = { MESSAGES }',
      ''].join('\n'),
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const locales = load()
  const found = problems(locales)
  if (found.length) {
    console.error('Language packs do not match:\n' + found.map((p) => '  ' + p).join('\n'))
    process.exit(1)
  }
  const size = `${Object.keys(locales).length} locales, ${Object.keys(flat(locales[BASE])).length} keys`
  for (const [file, text] of Object.entries(render(locales))) {
    const out = path.join(root, file)
    if (!process.argv.includes('--check')) { fs.writeFileSync(out, text); continue }
    const current = fs.existsSync(out) ? fs.readFileSync(out, 'utf8').replace(/\r\n/g, '\n') : ''
    if (current !== text) {
      console.error(`${file} is out of date; run \`node tools/build-i18n.mjs\`.`)
      process.exit(1)
    }
  }
  console.log(process.argv.includes('--check') ? `Language packs sync check passed (${size}).` : `Wrote the language packs (${size}).`)
}
