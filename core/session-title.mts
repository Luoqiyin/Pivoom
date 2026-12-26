import { words } from './language.mts'
const clean = (value: unknown, max: number): string => Array.from(String(value ?? '')
  .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
  .replace(/\s+/gu, ' ')
  .trim()).slice(0, max).join('')

export const DEFAULT_SESSION_TITLE_TEMPLATE = words().template

/** Validate a global naming template before substitution. Unknown braces and control characters are refused. */
export function validateTitleTemplate(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const template = value.trim()
  if (!template || template.length > 120 || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(template)) return null
  const leftover = template.replace(/\{(?:room|房间|purpose|用途)\}/gu, '')
  if (/[{}]/u.test(leftover)) return null
  return template
}

/** Hub-created sessions are named for the room and their job, never for a private platform id. */
export function hubSessionTitle(room: unknown, purpose: unknown, template?: unknown, language?: unknown): string {
  const labels=words(language)
  const place = clean(room, 56) || labels.lobby
  const purposes: Record<string,string> = labels.purposes
  const job = clean(typeof purpose==='string' && Object.hasOwn(purposes,purpose) ? purposes[purpose] : purpose, 56) || labels.dedicated
  const safeTemplate = validateTitleTemplate(template) ?? labels.template
  const rendered = safeTemplate
    .replace(/\{(?:room|房间)\}/gu, () => place)
    .replace(/\{(?:purpose|用途)\}/gu, () => job)
  return Array.from(rendered.replace(/[\u0000-\u001f\u007f\u2028\u2029]/gu, ' ')).slice(0, 120).join('')
}
