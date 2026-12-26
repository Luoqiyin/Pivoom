// Runtime theme engine: applies one of the 10 built-in themes (or custom themes in Phase 4),
// follows system light/dark preference when requested, respects prefers-reduced-transparency
// and prefers-reduced-motion, and exposes motion scaling for motion.ts.
import { BUILTIN_THEMES, DEFAULT_DARK_THEME, DEFAULT_LIGHT_THEME, THEME_BY_ID, type BuiltinTheme, type ThemeMotion } from './themes-data.ts'
import { buildCustomThemeCss, getCustomTheme, listCustomThemes, type CustomTheme } from './custom-themes.ts'
import { t } from '../i18n/index.ts'
import { syncLiquidGlass } from './liquid-glass.ts'

export type FollowMode = 'manual' | 'system'
export type ThemePreference = {
  follow: FollowMode
  themeId: string
  lightThemeId: string
  darkThemeId: string
  reducedTransparency: boolean
  allowThemeScripts: boolean
}

const STORAGE_KEY = 'pivoom.theme.v1'
const CUSTOM_STYLE_ID = 'pivoom-custom-theme-css'
const DEFAULT_PREF: ThemePreference = {
  follow: 'manual',
  themeId: DEFAULT_LIGHT_THEME,
  lightThemeId: DEFAULT_LIGHT_THEME,
  darkThemeId: DEFAULT_DARK_THEME,
  reducedTransparency: false,
  allowThemeScripts: false,
}

type Listener = () => void
type ScriptErrorListener = (message: string) => void
let listeners: Set<Listener> | null = null
let scriptErrorListeners: Set<ScriptErrorListener> | null = null
let currentPref: ThemePreference | null = null
let activeThemeId: string = DEFAULT_LIGHT_THEME
let undoStack: string[] = []
let systemDarkQuery: MediaQueryList | null = null
let systemReducedTransQuery: MediaQueryList | null = null
let mounted = false
let activeScriptCleanup: (() => void) | null = null
let activeScriptKey = ''

function prefNow(): ThemePreference {
  if (!currentPref) currentPref = readStoredPreference()
  return currentPref
}

function listenerSet(): Set<Listener> {
  if (!listeners) listeners = new Set()
  return listeners
}

export function isBuiltinTheme(id: string): boolean {
  return Object.prototype.hasOwnProperty.call(THEME_BY_ID, id)
}

function customIdSet(): Set<string> {
  return new Set(listCustomThemes().map((item) => item.id))
}

export function sanitizePreference(raw: unknown, extraValidIds?: Set<string>): ThemePreference {
  const extra = extraValidIds ?? customIdSet()
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const valid = (id: unknown, fallback: string) =>
    typeof id === 'string' && (isBuiltinTheme(id) || extra.has(id)) ? id : fallback
  return {
    follow: obj.follow === 'system' ? 'system' : 'manual',
    themeId: valid(obj.themeId, DEFAULT_LIGHT_THEME),
    lightThemeId: valid(obj.lightThemeId, DEFAULT_LIGHT_THEME),
    darkThemeId: valid(obj.darkThemeId, DEFAULT_DARK_THEME),
    reducedTransparency: Boolean(obj.reducedTransparency),
    allowThemeScripts: Boolean(obj.allowThemeScripts),
  }
}

export function resolveThemeId(pref: ThemePreference, systemIsDark: boolean): string {
  if (pref.follow === 'system') return systemIsDark ? pref.darkThemeId : pref.lightThemeId
  return pref.themeId
}

export function effectiveReducedTransparency(pref: ThemePreference, systemReduced: boolean): boolean {
  return Boolean(pref.reducedTransparency || systemReduced)
}

function readStoredPreference(): ThemePreference {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (!raw) return { ...DEFAULT_PREF }
    return sanitizePreference(JSON.parse(raw))
  } catch {
    return { ...DEFAULT_PREF }
  }
}

function writeStoredPreference(pref: ThemePreference): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(pref))
  } catch {
    // Storage unavailable (e.g. private/test environment)
  }
}

function notify(): void {
  for (const fn of listenerSet()) fn()
}

function emitScriptError(message: string): void {
  if (!scriptErrorListeners) return
  for (const fn of scriptErrorListeners) fn(message)
}

export function onThemeScriptError(listener: ScriptErrorListener): () => void {
  if (!scriptErrorListeners) scriptErrorListeners = new Set()
  scriptErrorListeners.add(listener)
  return () => { scriptErrorListeners?.delete(listener) }
}

function clearCustomRuntime(): void {
  if (activeScriptCleanup) {
    try { activeScriptCleanup() } catch {}
    activeScriptCleanup = null
  }
  activeScriptKey = ''
  const styleEl = globalThis.document?.getElementById(CUSTOM_STYLE_ID)
  if (styleEl) styleEl.remove()
  const root = globalThis.document?.documentElement
  if (root) delete root.dataset.customTheme
}

function applyCustomThemeRuntime(custom: CustomTheme, allowScripts: boolean): void {
  const doc = globalThis.document
  if (!doc?.documentElement) return
  doc.documentElement.dataset.theme = custom.baseThemeId
  doc.documentElement.dataset.customTheme = custom.id
  let styleEl = doc.getElementById(CUSTOM_STYLE_ID) as HTMLStyleElement | null
  if (!styleEl) {
    styleEl = doc.createElement('style')
    styleEl.id = CUSTOM_STYLE_ID
    doc.head?.appendChild(styleEl)
  }
  styleEl.textContent = buildCustomThemeCss(custom)

  const wantScriptKey = allowScripts && custom.script.trim() ? `${custom.id}:${custom.updatedAt}:${custom.script.length}` : ''
  if (wantScriptKey === activeScriptKey) return
  if (activeScriptCleanup) {
    try { activeScriptCleanup() } catch {}
    activeScriptCleanup = null
  }
  activeScriptKey = wantScriptKey
  if (wantScriptKey) {
    try {
      // Opt-in only: theme script receives a small API and may return a cleanup function.
      const runner = new Function('root', 'theme', custom.script) as (root: HTMLElement, theme: CustomTheme) => unknown
      const ret = runner(doc.documentElement, custom)
      if (typeof ret === 'function') activeScriptCleanup = ret as () => void
    } catch (err) {
      // Never swallow CSP or runtime failures silently: report clearly to the UI so the user knows why it did not run.
      const detail = err instanceof Error ? err.message : String(err)
      const isCsp = (typeof EvalError !== 'undefined' && err instanceof EvalError) || /Content Security Policy|unsafe-eval/i.test(detail)
      emitScriptError(
        isCsp
          ? t('looks.theme.script_blocked')
          : t('looks.theme.script_error', { detail }),
      )
    }
  }
}

// The shell's own windows and dialogs match the theme. Following the system stays the system's business: forcing a
// scheme then would also change what this page is told about it.
function tellShell(pref: ThemePreference): void {
  const { desktop } = globalThis as unknown as { desktop?: { setAppearance?(look: { scheme: string; colors: Record<string, string> }): Promise<unknown> } }
  if (!desktop?.setAppearance || typeof globalThis.getComputedStyle !== 'function') return
  const style = getComputedStyle(globalThis.document.documentElement)
  const value = (name: string) => style.getPropertyValue(name).trim()
  const solid = (name: string) => /^#([0-9a-f]{3}|[0-9a-f]{6})$|^rgb\(/i.test(value(name))
  void desktop.setAppearance({
    scheme: pref.follow === 'system' ? 'system' : getActiveTheme().mode,
    colors: {
      surface: value(solid('--bg-surface') ? '--bg-surface' : '--bg-canvas'), ink: value('--ink-primary'), soft: value('--ink-secondary'), line: value(solid('--border-strong') ? '--border-strong' : '--ink-muted'),
      strong: value('--ink-primary'), on_strong: value('--ink-on-strong'), warn: value('--status-warn'), focus: value(solid('--accent-human-ink') ? '--accent-human-ink' : '--ink-primary'),
    },
  })
}

function applyToDom(): void {
  const isDark = Boolean(systemDarkQuery?.matches)
  const sysReducedTrans = Boolean(systemReducedTransQuery?.matches)
  const pref = prefNow()
  activeThemeId = resolveThemeId(pref, isDark)
  const root = globalThis.document?.documentElement
  if (!root) return
  const custom = !isBuiltinTheme(activeThemeId) ? getCustomTheme(activeThemeId) : null
  if (custom) {
    applyCustomThemeRuntime(custom, pref.allowThemeScripts)
  } else {
    clearCustomRuntime()
    if (!isBuiltinTheme(activeThemeId)) activeThemeId = DEFAULT_LIGHT_THEME
    root.dataset.theme = activeThemeId
  }
  if (effectiveReducedTransparency(pref, sysReducedTrans)) {
    root.dataset.reducedTransparency = 'true'
  } else {
    delete root.dataset.reducedTransparency
  }
  tellShell(pref)
  syncLiquidGlass()
}

export function isSafeThemeRequested(): boolean {
  try {
    const search = globalThis.location?.search || ''
    return new URLSearchParams(search).get('safe-theme') === '1'
  } catch {
    return false
  }
}

export function initTheme(): ThemePreference {
  if (!mounted) {
    mounted = true
    if (isSafeThemeRequested()) {
      currentPref = { ...DEFAULT_PREF }
      writeStoredPreference(currentPref)
    } else {
      currentPref = readStoredPreference()
    }
    if (typeof globalThis.matchMedia === 'function') {
      systemDarkQuery = globalThis.matchMedia('(prefers-color-scheme: dark)')
      systemReducedTransQuery = globalThis.matchMedia('(prefers-reduced-transparency: reduce)')
      const onMedia = () => { applyToDom(); notify() }
      systemDarkQuery.addEventListener?.('change', onMedia)
      systemReducedTransQuery.addEventListener?.('change', onMedia)
    }
  }
  applyToDom()
  return { ...prefNow() }
}

export function getThemePreference(): ThemePreference {
  return { ...prefNow() }
}

export function getActiveThemeId(): string {
  return activeThemeId
}

export function getActiveTheme(): BuiltinTheme {
  if (THEME_BY_ID[activeThemeId]) return THEME_BY_ID[activeThemeId]!
  const custom = getCustomTheme(activeThemeId)
  if (custom) {
    const base = THEME_BY_ID[custom.baseThemeId] || THEME_BY_ID[DEFAULT_LIGHT_THEME]!
    return {
      ...base,
      id: custom.id,
      name: custom.name,
      tag: t(custom.author === 'agent' ? 'looks.theme.tag_ai' : 'looks.theme.tag_custom'),
      mode: custom.mode,
      tagline: custom.tagline || base.tagline,
      motion: custom.motion || base.motion,
      tokens: { ...base.tokens, ...custom.tokens },
    }
  }
  return THEME_BY_ID[DEFAULT_LIGHT_THEME]!
}

export function getActiveMotionScale(): ThemeMotion {
  return getActiveTheme().motion
}

export function canRevertTheme(): boolean {
  return undoStack.length > 0
}

export function getPreviousThemeId(): string | null {
  return undoStack.at(-1) || null
}

export function updateThemePreference(patch: Partial<ThemePreference>): ThemePreference {
  const prev = prefNow()
  const prevId = activeThemeId
  currentPref = sanitizePreference({ ...prev, ...patch })
  if (patch.themeId && patch.themeId !== prevId && prevId) {
    undoStack.push(prevId)
    if (undoStack.length > 12) undoStack.shift()
  }
  writeStoredPreference(currentPref)
  applyToDom()
  notify()
  return { ...currentPref }
}

/** One-click undo back to the previously applied theme. */
export function revertPreviousTheme(): ThemePreference | null {
  const target = undoStack.pop()
  if (!target) return null
  currentPref = sanitizePreference({ ...prefNow(), follow: 'manual', themeId: target })
  writeStoredPreference(currentPref)
  applyToDom()
  notify()
  return { ...currentPref }
}

/** Safe-mode recovery: clears all custom CSS/scripts and resets back to default 「日间纸墨」. */
export function enterSafeThemeMode(): ThemePreference {
  undoStack = []
  clearCustomRuntime()
  currentPref = { ...DEFAULT_PREF }
  writeStoredPreference(currentPref)
  try {
    ;(globalThis as unknown as { desktop?: { themeScripts?: { set(on: boolean): Promise<unknown> } } }).desktop?.themeScripts?.set(false)
  } catch {}
  applyToDom()
  notify()
  return { ...currentPref }
}

/** Re-applies active custom theme after its tokens/CSS/script were edited in place. */
export function refreshActiveTheme(): void {
  currentPref = sanitizePreference(prefNow())
  writeStoredPreference(currentPref)
  applyToDom()
  notify()
}

export function resetThemePreference(): ThemePreference {
  return enterSafeThemeMode()
}

export function onThemeChange(listener: Listener): () => void {
  const set = listenerSet()
  set.add(listener)
  return () => set.delete(listener)
}

export function listBuiltinThemes(): BuiltinTheme[] {
  return BUILTIN_THEMES
}
