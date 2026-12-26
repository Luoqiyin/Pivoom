// Custom & AI-authored theme templates: storage, validation, export/import, and DOM style/script helpers.
// Keeps restrictions minimal: custom themes may override any CSS variable AND provide arbitrary layout/component CSS.
// Optional script execution is strictly opt-in via the default-OFF risky setting (appearance.allow_theme_scripts).
import { BUILTIN_THEMES, DEFAULT_LIGHT_THEME, THEME_BY_ID, type ThemeMode, type ThemeMotion } from './themes-data.ts'
import { t } from '../i18n/index.ts'

export const THEME_PACKAGE_SCHEMA = 'pivoom.theme.v1'
const CUSTOM_STORAGE_KEY = 'pivoom.custom-themes.v1'
const MAX_CSS_BYTES = 128 * 1024
const MAX_SCRIPT_BYTES = 64 * 1024
const MAX_CUSTOM_THEMES = 40

export type CustomThemeAuthor = 'user' | 'agent' | 'imported'

export type CustomTheme = {
  id: string
  name: string
  tagline: string
  baseThemeId: string
  mode: ThemeMode
  author: CustomThemeAuthor
  tokens: Record<string, string>
  customCss: string
  script: string
  motion?: ThemeMotion
  createdAt: string
  updatedAt: string
}

export type ThemePackageV1 = {
  schema: typeof THEME_PACKAGE_SCHEMA
  name: string
  tagline?: string
  baseThemeId?: string
  mode?: ThemeMode
  author?: CustomThemeAuthor
  tokens?: Record<string, string>
  customCss?: string
  script?: string
  motion?: ThemeMotion
}

export type ThemeValidationResult =
  | { ok: true; value: Omit<CustomTheme, 'id' | 'createdAt' | 'updatedAt'>; hasScript: boolean }
  | { ok: false; error: string }

const TOKEN_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/

function slugId(prefix = 'custom'): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `${prefix}-${Date.now().toString(36)}-${rand}`
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length
}

/** Validates an imported or AI-generated theme package using one shared contract. */
export function validateThemePackage(raw: unknown): ThemeValidationResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: t('looks.theme.err_format') }
  }
  const obj = raw as Record<string, unknown>
  if (obj.schema !== undefined && obj.schema !== THEME_PACKAGE_SCHEMA) {
    return { ok: false, error: t('looks.theme.err_version', { schema:String(obj.schema), required:THEME_PACKAGE_SCHEMA }) }
  }
  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (!name) return { ok: false, error: t('looks.theme.err_name_missing') }
  if (name.length > 40) return { ok: false, error: t('looks.theme.err_name_long') }

  const tagline = typeof obj.tagline === 'string' ? obj.tagline.trim().slice(0, 120) : ''
  const rawBase = typeof obj.baseThemeId === 'string' ? obj.baseThemeId.trim() : DEFAULT_LIGHT_THEME
  const baseThemeId = Object.prototype.hasOwnProperty.call(THEME_BY_ID, rawBase) ? rawBase : DEFAULT_LIGHT_THEME
  const baseTheme = THEME_BY_ID[baseThemeId] || THEME_BY_ID[DEFAULT_LIGHT_THEME]!
  const mode: ThemeMode = obj.mode === 'dark' || obj.mode === 'light' ? obj.mode : baseTheme.mode
  const author: CustomThemeAuthor = obj.author === 'agent' || obj.author === 'imported' ? obj.author : 'user'

  const tokens: Record<string, string> = {}
  if (obj.tokens !== undefined) {
    if (!obj.tokens || typeof obj.tokens !== 'object' || Array.isArray(obj.tokens)) {
      return { ok: false, error: t('looks.theme.err_tokens') }
    }
    for (const [rawKey, val] of Object.entries(obj.tokens as Record<string, unknown>)) {
      const key = rawKey.replace(/^--/, '').trim()
      if (!TOKEN_KEY_RE.test(key)) return { ok: false, error: t('looks.theme.err_token_name', { name:rawKey }) }
      if (typeof val !== 'string' || val.length > 512) return { ok: false, error: t('looks.theme.err_token_value', { name:key }) }
      tokens[key] = val.trim()
    }
  }

  const customCss = typeof obj.customCss === 'string' ? obj.customCss : ''
  if (byteLength(customCss) > MAX_CSS_BYTES) {
    return { ok: false, error: t('looks.theme.err_css_size') }
  }

  const script = typeof obj.script === 'string' ? obj.script.trim() : ''
  if (byteLength(script) > MAX_SCRIPT_BYTES) {
    return { ok: false, error: t('looks.theme.err_script_size') }
  }

  let motion: ThemeMotion | undefined
  if (obj.motion && typeof obj.motion === 'object') {
    const m = obj.motion as Record<string, unknown>
    const speedScale = Number(m.speedScale)
    const dampingScale = Number(m.dampingScale)
    if (Number.isFinite(speedScale) && Number.isFinite(dampingScale)) {
      motion = {
        speedScale: Math.min(1.5, Math.max(0.6, speedScale)),
        dampingScale: Math.min(1.3, Math.max(0.8, dampingScale)),
      }
    }
  }

  return {
    ok: true,
    hasScript: Boolean(script),
    value: {
      name,
      tagline,
      baseThemeId,
      mode,
      author,
      tokens,
      customCss,
      script,
      ...(motion ? { motion } : {}),
    },
  }
}

function readAll(): CustomTheme[] {
  try {
    const raw = globalThis.localStorage?.getItem(CUSTOM_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is CustomTheme => Boolean(item && typeof item.id === 'string' && typeof item.name === 'string'))
  } catch {
    return []
  }
}

function writeAll(items: CustomTheme[]): void {
  try {
    globalThis.localStorage?.setItem(CUSTOM_STORAGE_KEY, JSON.stringify(items.slice(0, MAX_CUSTOM_THEMES)))
  } catch {
    // Storage unavailable in non-browser tests
  }
}

export function listCustomThemes(): CustomTheme[] {
  return readAll()
}

export function getCustomTheme(id: string): CustomTheme | null {
  return readAll().find((item) => item.id === id) || null
}

export function saveCustomTheme(
  input: Partial<CustomTheme> & { name: string },
): { ok: true; theme: CustomTheme; hasScript: boolean } | { ok: false; error: string } {
  const checked = validateThemePackage({
    schema: THEME_PACKAGE_SCHEMA,
    name: input.name,
    tagline: input.tagline,
    baseThemeId: input.baseThemeId,
    mode: input.mode,
    author: input.author,
    tokens: input.tokens,
    customCss: input.customCss,
    script: input.script,
    motion: input.motion,
  })
  if (!checked.ok) return checked

  const items = readAll()
  const now = new Date().toISOString()
  const existingIdx = input.id ? items.findIndex((item) => item.id === input.id) : -1
  if (existingIdx >= 0) {
    const updated: CustomTheme = {
      ...items[existingIdx],
      ...checked.value,
      id: items[existingIdx].id,
      updatedAt: now,
    }
    items[existingIdx] = updated
    writeAll(items)
    return { ok: true, theme: updated, hasScript: checked.hasScript }
  }
  if (items.length >= MAX_CUSTOM_THEMES) {
    return { ok: false, error: t('looks.theme.err_max', { count:MAX_CUSTOM_THEMES }) }
  }
  const created: CustomTheme = {
    id: input.id && !Object.prototype.hasOwnProperty.call(THEME_BY_ID, input.id) ? input.id : slugId(),
    ...checked.value,
    createdAt: now,
    updatedAt: now,
  }
  items.unshift(created)
  writeAll(items)
  return { ok: true, theme: created, hasScript: checked.hasScript }
}

export function duplicateAsCustomTheme(sourceId: string, customName?: string): { ok: true; theme: CustomTheme } | { ok: false; error: string } {
  const builtin = THEME_BY_ID[sourceId]
  if (builtin) {
    const res = saveCustomTheme({
      name: (customName || t('looks.theme.copy_name', { name:builtin.name })).slice(0, 40),
      tagline: builtin.tagline,
      baseThemeId: builtin.id,
      mode: builtin.mode,
      author: 'user',
      tokens: {},
      customCss: '',
      script: '',
      motion: builtin.motion,
    })
    return res.ok ? { ok: true, theme: res.theme } : res
  }
  const existing = getCustomTheme(sourceId)
  if (!existing) return { ok: false, error: t('looks.theme.err_copy_missing') }
  const res = saveCustomTheme({
    name: (customName || t('looks.theme.copy_name', { name:existing.name })).slice(0, 40),
    tagline: existing.tagline,
    baseThemeId: existing.baseThemeId,
    mode: existing.mode,
    author: 'user',
    tokens: { ...existing.tokens },
    customCss: existing.customCss,
    script: existing.script,
    motion: existing.motion,
  })
  return res.ok ? { ok: true, theme: res.theme } : res
}

export function renameCustomTheme(id: string, newName: string): { ok: true; theme: CustomTheme } | { ok: false; error: string } {
  const existing = getCustomTheme(id)
  if (!existing) return { ok: false, error: t('looks.theme.err_missing') }
  const trimmed = newName.trim()
  if (!trimmed) return { ok: false, error: t('looks.theme.err_name_empty') }
  if (trimmed.length > 40) return { ok: false, error: t('looks.theme.err_name_long') }
  const res = saveCustomTheme({ ...existing, name: trimmed })
  return res.ok ? { ok: true, theme: res.theme } : res
}

export function deleteCustomTheme(id: string): boolean {
  const items = readAll()
  const next = items.filter((item) => item.id !== id)
  if (next.length === items.length) return false
  writeAll(next)
  return true
}

export function exportThemePackage(id: string): ThemePackageV1 | null {
  const custom = getCustomTheme(id)
  if (custom) {
    return {
      schema: THEME_PACKAGE_SCHEMA,
      name: custom.name,
      tagline: custom.tagline,
      baseThemeId: custom.baseThemeId,
      mode: custom.mode,
      author: custom.author,
      tokens: custom.tokens,
      customCss: custom.customCss,
      ...(custom.script ? { script: custom.script } : {}),
      ...(custom.motion ? { motion: custom.motion } : {}),
    }
  }
  const builtin = BUILTIN_THEMES.find((item) => item.id === id)
  if (!builtin) return null
  return {
    schema: THEME_PACKAGE_SCHEMA,
    name: builtin.name,
    tagline: builtin.tagline,
    baseThemeId: builtin.id,
    mode: builtin.mode,
    author: 'user',
    tokens: builtin.tokens,
    customCss: '',
    motion: builtin.motion,
  }
}

export function importThemePackage(
  rawTextOrObj: string | unknown,
  authorOverride: CustomThemeAuthor = 'imported',
): { ok: true; theme: CustomTheme; hasScript: boolean } | { ok: false; error: string } {
  let parsed: unknown = rawTextOrObj
  if (typeof rawTextOrObj === 'string') {
    try {
      parsed = JSON.parse(rawTextOrObj)
    } catch {
      return { ok: false, error: t('looks.theme.err_json') }
    }
  }
  const checked = validateThemePackage(parsed)
  if (!checked.ok) return checked
  return saveCustomTheme({ ...checked.value, author: checked.value.author === 'agent' ? 'agent' : authorOverride })
}

/** Builds the CSS text injected into <style id="pivoom-custom-theme-css"> for a custom theme. */
export function buildCustomThemeCss(theme: CustomTheme): string {
  const tokenDecls = Object.entries(theme.tokens)
    .map(([key, val]) => `  --${key}: ${val};`)
    .join('\n')
  const parts: string[] = []
  parts.push(`:root[data-custom-theme="${theme.id}"] {\n  color-scheme: ${theme.mode};\n${tokenDecls}\n}`)
  if (theme.customCss.trim()) parts.push(theme.customCss)
  return parts.join('\n\n')
}

/** Starter prompt inserted when the user clicks 「让成员帮我改」 in Settings. */
export function buildAgentThemePrompt(currentThemeName: string): string {
  return t('looks.theme.agent_prompt', { current:currentThemeName })
}
