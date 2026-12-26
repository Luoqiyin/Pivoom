// Keys the user typed in themselves, only so that Pivoom can read what is left of that account.
// Only the encrypted form is ever written; without the system's own encryption nothing is kept at all.
// Never log a key or an error that may carry one. No Electron import, so plain Node can test it.
'use strict'

import type { UsageKeyProvider } from '../shared/index.mts'

const fs = require('node:fs') as typeof import('node:fs')

interface Safe { isEncryptionAvailable(): boolean; encryptString(text: string): Buffer; decryptString(data: Buffer): string }

const NAMES: Record<string, string> = { opencode: 'OpenCode', deepseek: 'DeepSeek', openrouter: 'OpenRouter' }
// What to call the account, or null for one no key is read for. Same rule as keyedAccount in core/usage-service.mts.
const providerName = (id: unknown): string | null => {
  const kind = typeof id === 'string' ? /^(?:custom-)?(opencode|deepseek|openrouter)(?:[-_]?(?:go|zen|official|api))?[-_]?\d{0,3}$/.exec(id)?.[1] : null
  if (!kind || ['opencode-go', 'opencode-zen', 'deepseek-official', 'deepseek-api'].includes(id as string)) return null
  return id === kind ? NAMES[kind] : `${NAMES[kind]} · ${(id as string).replace(/^custom-/, '')}`
}
// The name the user gave the account on its platform, as the page shows it, but only behind the right family's own name.
const shownName = (id: string, given: unknown): string => {
  const own = providerName(id) ?? id
  const family = own.split(' · ')[0]
  return own !== family && typeof given === 'string' && given.startsWith(`${family} · `) && /^[\p{L}\p{N} ._-]{1,32}$/u.test(given.slice(family.length + 3)) ? given : own
}
const isProvider = (value: unknown): value is UsageKeyProvider => providerName(value) !== null
// One line of printable characters, as every one of them issues. Anything else was pasted by mistake.
const isKey = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{8,512}$/.test(value)

class UsageKeys {
  #file: () => string
  #safe: Safe
  constructor(file: () => string, safe: Safe) {
    this.#file = file
    this.#safe = safe
  }
  #read(): Partial<Record<UsageKeyProvider, string>> {
    try {
      const saved: unknown = JSON.parse(fs.readFileSync(this.#file(), 'utf8'))
      return Object.fromEntries(Object.entries((saved as { keys?: object })?.keys ?? {}).filter(([id, data]) => isProvider(id) && typeof data === 'string'))
    } catch { return {} }
  }
  #write(keys: Partial<Record<UsageKeyProvider, string>>) {
    const file = this.#file()
    if (!Object.keys(keys).length) return fs.rmSync(file, { force: true })
    fs.writeFileSync(file + '.tmp', JSON.stringify({ version: 1, keys }), 'utf8')
    fs.renameSync(file + '.tmp', file)
  }
  get available() { return this.#safe.isEncryptionAvailable() }
  set(provider: UsageKeyProvider, key: string) {
    if (!this.available) throw new Error('encryption_unavailable')
    this.#write({ ...this.#read(), [provider]: this.#safe.encryptString(key).toString('base64') })
  }
  remove(provider: UsageKeyProvider) {
    const { [provider]: _, ...rest } = this.#read()
    this.#write(rest)
  }
  /** For the core, each time it starts. One that can no longer be opened, as after a move to another computer, is left out. */
  all(): [UsageKeyProvider, string][] {
    const found: [UsageKeyProvider, string][] = []
    for (const [id, data] of Object.entries(this.#read()) as [UsageKeyProvider, string][]) {
      try { found.push([id, this.#safe.decryptString(Buffer.from(data, 'base64'))]) } catch { /* not readable here */ }
    }
    return found
  }
}

const api = { UsageKeys, isKey, isProvider, providerName, shownName }
/** What require('./usage-keys.cts') gives. */
export type UsageKeysModule = typeof api
module.exports = api
