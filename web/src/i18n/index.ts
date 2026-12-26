// The page's words. Texts live in design/i18n/<locale>/<area>.json (platform-neutral) and are generated into messages.ts.
// The core hands out codes, never sentences for the user; the page turns them into words here.
import { LOCALES, MESSAGES, type Locale } from './messages.ts'

export { LOCALES, type Locale }

const STORE = 'pivoom.locale'
type Params = Record<string, string | number | null | undefined>

/** The user's language from a tag such as zh-CN or en-US; anything not offered falls back to English. */
export function detect(tag: string | undefined = globalThis.navigator?.language): Locale {
  const lang = String(tag ?? '').toLowerCase()
  if (lang.startsWith('zh')) return 'zh'
  return (LOCALES as readonly string[]).includes(lang.slice(0, 2)) ? (lang.slice(0, 2) as Locale) : 'en'
}

const offered = (value: unknown): value is Locale => (LOCALES as readonly unknown[]).includes(value)

/** The user's own choice, or null while the page follows the system. */
export function chosenLocale(): Locale | null {
  try {
    const value = globalThis.localStorage?.getItem(STORE)
    return offered(value) ? value : null
  } catch { return null }
}

// The shell opens its two small windows with the language in their address: they keep no storage of their own.
function given(): Locale | null {
  const value = new URLSearchParams(globalThis.location?.search ?? '').get('lang')
  return offered(value) ? value : null
}

// Without a page (tests) it is the base language, whatever the machine speaks.
let current: Locale = given() ?? chosenLocale() ?? (globalThis.document ? detect() : 'zh')
if (globalThis.document?.documentElement) document.documentElement.lang = current === 'zh' ? 'zh-CN' : current

export const locale = (): Locale => current

/** Choose a language, or null to follow the system again. Labels are read once as the page loads, so load it again after. */
export function setLocale(next: Locale | null): void {
  try {
    if (next) globalThis.localStorage?.setItem(STORE, next)
    else globalThis.localStorage?.removeItem(STORE)
  } catch { /* storage may be off: the choice still holds until the page reloads */ }
  current = next ?? detect()
}

/** The tag Intl takes, for dates, times and numbers in the page's language. */
export const tag = (): string => (current === 'zh' ? 'zh-CN' : current)

/** Names or items said one after another. */
export const list = (items: readonly string[]): string => items.join(current === 'zh' ? '、' : ', ')

export const has = (key: unknown): boolean => typeof key === 'string' && key in MESSAGES.zh

const fill = (text: string, params?: Params) => params
  ? text.replace(/\{(\w+)\}/g, (whole, name: string) => (params[name] === undefined || params[name] === null ? whole : String(params[name])))
  : text

/** The words for a key, in the current language; the key itself if none has it. */
export function t(key: string, params?: Params, lang: Locale = current): string {
  return fill(MESSAGES[lang]?.[key] ?? MESSAGES.zh[key] ?? key, params)
}

// Bare words such as "read" or "update" are codes only inside an approval title; a member could write them as a title.
const isCode = (value: unknown): value is string => has(value) && ((value as string).includes('.') || value === 'no_reading')

/** Words for something that may be a code or already plain text (older records, platform text): codes are translated, text passes. */
export function tr(value: unknown, params?: Params, lang: Locale = current): string {
  if (value === null || value === undefined) return ''
  return isCode(value) ? t(value, params, lang) : String(value)
}

/** Fills the fixed words of a page written in HTML: data-t for the text, data-t-title / data-t-label / data-t-hint for its attributes. */
export function fillPage(root: ParentNode = document): void {
  const put = (name: string, use: (node: HTMLElement, text: string) => void) => {
    for (const node of root.querySelectorAll<HTMLElement>(`[${name}]`)) use(node, t(node.getAttribute(name)!))
  }
  put('data-t', (node, text) => { node.textContent = text })
  put('data-t-title', (node, text) => { node.title = text })
  put('data-t-label', (node, text) => { node.setAttribute('aria-label', text) })
  put('data-t-hint', (node, text) => { node.setAttribute('placeholder', text) })
}

/** A Codex approval title from its {code, arg} parts. The argument is the platform's own text, kept whole and never looked up. */
export function partsText(parts: readonly { code: string; arg: string | null }[] | undefined, lang: Locale = current): string {
  if (!Array.isArray(parts) || !parts.length) return ''
  return parts.map((part) => [has(part.code) ? t(part.code, undefined, lang) : part.code, part.arg ?? ''].filter(Boolean).join(' ')).join(' · ')
}
