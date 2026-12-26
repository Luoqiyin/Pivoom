'use strict'

// The shell's own words: dialogs, tray and notices. Texts live in design/i18n/<locale>/shell.json.
// The language is the one the user chose in settings, or the system's; the page keeps its own copy of the choice.
const fs = require('node:fs') as typeof import('node:fs')
const { MESSAGES } = require('./messages.cts') as { MESSAGES: Record<string, Record<string, string>> }

type Params = Record<string, string | number | null | undefined>

let file = ''
let system = 'en'
let chosen: string | null = null

const offered = (value: unknown): value is string => typeof value === 'string' && Object.hasOwn(MESSAGES, value)
const nearest = (tag: string) => { const lang = String(tag || '').toLowerCase().split('-')[0]!; return offered(lang) ? lang : 'en' }

/** Read the saved choice once, before the first window or dialog. */
function start(savedIn: string, systemTag: string): void {
  file = savedIn
  system = nearest(systemTag)
  try { const read = JSON.parse(fs.readFileSync(file, 'utf8')); chosen = offered(read?.language) ? read.language : null } catch { chosen = null }
}

const language = (): string => chosen ?? system

/** Keep a choice, or null to follow the system. Anything not offered is refused. */
function choose(next: unknown): boolean {
  if (next !== null && !offered(next)) return false
  chosen = next as string | null
  if (file) fs.writeFileSync(file, JSON.stringify({ language: chosen }), 'utf8')
  return true
}

/** The words for a key in the user's language; the key itself if none has it. Values are put in as they are. */
function t(key: string, params?: Params): string {
  const text = MESSAGES[language()]?.[key] ?? MESSAGES.zh?.[key] ?? key
  return params ? text.replace(/\{(\w+)\}/g, (whole, name: string) => (params[name] === undefined || params[name] === null ? whole : String(params[name]))) : text
}

const api = { start, language, choose, t }
/** What require('./i18n.cts') gives. */
export type I18nModule = typeof api
module.exports = api
