// Every setting the person can change, written once. The settings page, the side panels that change the same thing in
// place and the search all read their titles, words and defaults from here, so no two places can say it differently.
// Which ones show is still up to the core: a setting it does not keep is left out wherever it would appear.
import type { IconName } from './icons.ts'
import { BUILTIN_THEMES } from './themes-data.ts'
import { list, t } from '../i18n/index.ts'

export type CategoryId = 'general' | 'notify' | 'platforms' | 'members' | 'safety'
export type Category = { id: CategoryId; title: string; icon: IconName; group?: string }
export type Kind = 'toggle' | 'choice' | 'number' | 'text' | 'quiet' | 'template'
export type Setting = {
  id: string; at: [string, string]; category: CategoryId; section: string; title: string; about: string; kind: Kind
  options?: Record<string, string>; min?: number; max?: number; unit?: string; folded?: boolean; keywords: string[]
  /** Values that carry a risk: the page cannot set them, the shell asks first in its own window. */
  risky?: string[]
  /** Lower levels that can set it for themselves, overriding the value here. */
  layers?: Layer[]
}
export type Layer = 'room' | 'member'
export type Shortcut = { id: string; keys: string[]; also?: string; title: string; about: string; keywords: string[] }
/** Anything the search looks through. */
export type Findable = { title: string; about?: string; keywords?: string[]; section?: string; category?: string }
export type Store = Record<string, Record<string, unknown> | undefined> | null | undefined

/** What people may type to find a setting, kept as one text per setting: each language has its own words. */
export const words = (text: string) => text.split('|')
// The two names a session title template may use, as the user writes them.
export const ROOM = t('settings.token.room')
export const PURPOSE = t('settings.token.purpose')

/** The page's 5 sections, in the order the directory lists them. group heads the run of sections that follow it. */
export const CATEGORIES: Category[] = [
  { id: 'general', title: t('settings.page.general'), icon: 'person', group: t('settings.group.yours') },
  { id: 'notify', title: t('settings.page.notify'), icon: 'bell' },
  { id: 'platforms', title: t('settings.page.platforms'), icon: 'plug', group: t('settings.group.together') },
  { id: 'members', title: t('settings.page.members'), icon: 'people' },
  { id: 'safety', title: t('settings.page.safety'), icon: 'shield', group: t('settings.group.safety') },
]

export const CATEGORY_ABOUT: Record<CategoryId, string> = {
  general: t('settings.about.general'),
  notify: t('settings.about.notify'),
  platforms: t('settings.about.platforms'),
  members: t('settings.about.members'),
  safety: t('settings.about.safety'),
}

export type LegacyTarget = { page: CategoryId; focus?: string }
const LEGACY_PAGES: Record<string, LegacyTarget> = {
  general: { page: 'general' },
  notify: { page: 'notify' },
  platforms: { page: 'platforms' },
  members: { page: 'members' },
  safety: { page: 'safety' },
  overview: { page: 'general' },
  voice: { page: 'general' },
  keys: { page: 'notify', focus: 'section:keys' },
  rooms: { page: 'members', focus: 'section:sessions' },
  risk: { page: 'safety', focus: 'section:risk' },
  memory: { page: 'safety', focus: 'memory.share_direct' },
  data: { page: 'safety', focus: 'section:data' },
}

/** Maps both current 5-category IDs and older 10-category page IDs to the right page and section focus. */
export function resolveLegacyPage(page: string | undefined): LegacyTarget | null {
  if (!page) return null
  return LEGACY_PAGES[page] || null
}

/** Which badge a setting row shows. Toggles with a risky "on" state say "off by default", never "one option is risky". */
export type RiskBadgeKind = 'on_risk' | 'changed' | 'risk_off' | 'risk_option' | null
export function riskBadgeKind(entry: { kind?: Kind; risk?: boolean; risky?: string[] }, modified: boolean, danger: boolean): RiskBadgeKind {
  if (modified) return danger ? 'on_risk' : 'changed'
  if (entry.risk || (entry.kind === 'toggle' && entry.risky?.length)) return 'risk_off'
  if (entry.risky?.length) return 'risk_option'
  return null
}

// kind says how a setting is changed: toggle, choice (options), number (min, max, unit), text, quiet (a time span).
// at is where the core keeps it. folded ones sit under 「更多自定义」 until opened, searched for or changed.
const THEME_OPTIONS = Object.fromEntries(BUILTIN_THEMES.map((item) => [item.id, t('settings.theme_option', { name: item.name, tag: item.tag })]))
const LIGHT_THEME_OPTIONS = Object.fromEntries(BUILTIN_THEMES.filter((item) => item.mode === 'light').map((item) => [item.id, item.name]))
const DARK_THEME_OPTIONS = Object.fromEntries(BUILTIN_THEMES.filter((item) => item.mode === 'dark').map((item) => [item.id, item.name]))

export const SETTINGS: Setting[] = [
  { id: 'appearance.theme', at: ['appearance', 'theme'], category: 'general', section: t('settings.looks'), title: t('settings.theme'), about: t('settings.theme_about'), kind: 'choice', options: THEME_OPTIONS, keywords: words(t('settings.theme_words')) },
  { id: 'appearance.follow', at: ['appearance', 'follow'], category: 'general', section: t('settings.looks'), title: t('settings.follow'), about: t('settings.follow_about'), kind: 'choice', options: { manual: t('settings.follow_manual'), system: t('settings.follow_system') }, keywords: words(t('settings.follow_words')) },
  { id: 'appearance.light_theme', at: ['appearance', 'light_theme'], category: 'general', section: t('settings.looks'), title: t('settings.light_theme'), about: t('settings.light_theme_about'), kind: 'choice', options: LIGHT_THEME_OPTIONS, folded: true, keywords: words(t('settings.light_theme_words')) },
  { id: 'appearance.dark_theme', at: ['appearance', 'dark_theme'], category: 'general', section: t('settings.looks'), title: t('settings.dark_theme'), about: t('settings.dark_theme_about'), kind: 'choice', options: DARK_THEME_OPTIONS, folded: true, keywords: words(t('settings.dark_theme_words')) },
  { id: 'appearance.reduced_transparency', at: ['appearance', 'reduced_transparency'], category: 'general', section: t('settings.looks'), title: t('settings.solid_glass'), about: t('settings.solid_glass_about'), kind: 'toggle', folded: true, keywords: words(t('settings.solid_glass_words')) },
  { id: 'appearance.allow_theme_scripts', at: ['appearance', 'allow_theme_scripts'], category: 'general', section: t('settings.looks'), title: t('settings.scripts'), about: t('settings.scripts_about'), kind: 'toggle', folded: true, risky: ['true'], keywords: words(t('settings.scripts_words')) },
  // i18n-ok: a language is named in itself
  { id: 'appearance.language', at: ['appearance', 'language'], category: 'general', section: t('settings.lang_and_you'), title: t('settings.language'), about: t('settings.language_about'), kind: 'choice', options: { system: t('settings.language_system'), zh: '中文', en: 'English' }, keywords: words(t('settings.language_words')) },
  { id: 'names.human', at: ['names', 'human'], category: 'general', section: t('settings.lang_and_you'), title: t('settings.your_name'), about: t('settings.your_name_about'), kind: 'text', keywords: words(t('settings.your_name_words')) },
  { id: 'app.open_at_login', at: ['app', 'open_at_login'], category: 'general', section: t('settings.app'), title: t('settings.at_login'), about: '', kind: 'toggle', folded: true, keywords: words(t('settings.at_login_words')) },
  { id: 'app.close_to_tray', at: ['app', 'close_to_tray'], category: 'general', section: t('settings.app'), title: t('settings.tray'), about: t('settings.tray_about'), kind: 'toggle', folded: true, keywords: words(t('settings.tray_words')) },

  { id: 'notify.desktop', at: ['notify', 'desktop'], category: 'notify', section: t('settings.alerts'), title: t('settings.desktop_notice'), about: t('settings.desktop_notice_about'), kind: 'toggle', keywords: words(t('settings.desktop_notice_words')) },
  { id: 'notify.rooms', at: ['notify', 'rooms'], category: 'notify', section: t('settings.alerts'), title: t('settings.room_notice'), about: t('settings.room_notice_about'), kind: 'choice', options: { dot: t('settings.room_notice_dot'), none: t('settings.room_notice_none') }, layers: ['room'], keywords: words(t('settings.room_notice_words')) },
  { id: 'notify.member_rooms', at: ['notify', 'member_rooms'], category: 'notify', section: t('settings.alerts'), title: t('settings.member_rooms'), about: t('settings.member_rooms_about'), kind: 'toggle', keywords: words(t('settings.member_rooms_words')) },

  { id: 'autonomy.unattended_proactive_enabled', at: ['autonomy', 'unattended_proactive_enabled'], category: 'members', section: t('settings.own_talk'), title: t('settings.own_topics'), about: t('settings.own_topics_about'), kind: 'toggle', keywords: words(t('settings.own_topics_words')) },
  { id: 'autonomy.quiet_hours', at: ['autonomy', 'quiet_hours'], category: 'members', section: t('settings.own_talk'), title: t('settings.rest'), about: t('settings.rest_about'), kind: 'quiet', keywords: words(t('settings.rest_words')) },
  { id: 'autonomy.hard_cap_percent', at: ['autonomy', 'hard_cap_percent'], category: 'members', section: t('settings.own_talk'), title: t('settings.cap'), about: t('settings.cap_about'), kind: 'number', min: 50, max: 95, unit: '%', keywords: words(t('settings.cap_words')) },
  { id: 'autonomy.idle_first_minutes', at: ['autonomy', 'idle_first_minutes'], category: 'members', section: t('settings.own_talk'), title: t('settings.idle'), about: '', kind: 'number', min: 2, max: 120, unit: t('settings.minutes'), folded: true, keywords: words(t('settings.idle_words')) },
  { id: 'autonomy.idle_max_minutes', at: ['autonomy', 'idle_max_minutes'], category: 'members', section: t('settings.own_talk'), title: t('settings.idle_max'), about: t('settings.idle_max_about'), kind: 'number', min: 10, max: 1440, unit: t('settings.minutes'), folded: true, keywords: words(t('settings.idle_max_words')) },
  { id: 'autonomy.budget_mode', at: ['autonomy', 'budget_mode'], category: 'members', section: t('settings.own_talk'), title: t('settings.pace'), about: '', kind: 'choice', options: { pace: t('settings.pace_slow'), cap_only: t('settings.pace_cap') }, folded: true, keywords: words(t('settings.pace_words')) },
  { id: 'autonomy.budget_floor_percent', at: ['autonomy', 'budget_floor_percent'], category: 'members', section: t('settings.own_talk'), title: t('settings.floor'), about: '', kind: 'number', min: 0, max: 20, unit: '%', folded: true, keywords: words(t('settings.floor_words')) },
  { id: 'autonomy.stale_minutes', at: ['autonomy', 'stale_minutes'], category: 'members', section: t('settings.own_talk'), title: t('settings.stale'), about: t('settings.stale_about'), kind: 'number', min: 5, max: 60, unit: t('settings.minutes'), folded: true, keywords: words(t('settings.stale_words')) },

  { id: 'memory.share_direct', at: ['memory', 'share_direct'], category: 'safety', section: t('settings.memory_sync_section'), title: t('settings.memory_share_direct'), about: t('settings.memory_share_direct_about'), kind: 'toggle', keywords: words(t('settings.memory_share_direct_words')) },
]

// How members use sessions, as the core keeps them in layers; a member's own choice is set in its panel.
const SESSION_SETTINGS: Setting[] = [
  { id: 'session.userSessionAsk', at: ['session', 'userSessionAsk'], category: 'members', section: t('settings.own_sessions'), title: t('settings.own_sessions_ask'), about: t('settings.own_sessions_about'), kind: 'choice', options: { first: t('settings.own_sessions_first'), always: t('settings.own_sessions_always'), never: t('settings.own_sessions_never') }, risky: ['never'], layers: ['member'], keywords: words(t('settings.own_sessions_words')) },
  { id: 'session.newDesktopPermission', at: ['session', 'newDesktopPermission'], category: 'members', section: t('settings.new_sessions'), title: t('settings.desktop_permission'), about: t('settings.desktop_permission_about'), kind: 'choice', options: { set: t('settings.desktop_permission_set'), leave: t('settings.desktop_permission_leave') }, layers: ['member'], keywords: words(t('settings.desktop_permission_words')) },
  { id: 'session.permissionDrift', at: ['session', 'permissionDrift'], category: 'members', section: t('settings.new_sessions'), title: t('settings.drift_title'), about: t('settings.drift_about'), kind: 'choice', options: { notify: t('settings.drift_notify'), silent: t('settings.drift_silent'), restore: t('settings.drift_restore') }, risky: ['restore'], keywords: words(t('settings.drift_words')) },
  { id: 'session.newSessionTitleTemplate', at: ['session', 'newSessionTitleTemplate'], category: 'members', section: t('settings.new_sessions'), title: t('settings.session_name'), about: t('settings.session_name_about', { room: ROOM, purpose: PURPOSE }), kind: 'template', folded: true, keywords: words(t('settings.session_name_words')) },
]
SETTINGS.push(...SESSION_SETTINGS)

export const SHORTCUTS: Shortcut[] = [
  { id: 'key.jump', keys: ['Ctrl', 'K'], also: 'Ctrl + F', title: t('settings.key_jump'), about: t('settings.key_jump_about'), keywords: words(t('settings.key_jump_words')) },
  { id: 'key.settings', keys: ['Ctrl', ','], title: t('settings.key_settings'), about: '', keywords: words(t('settings.key_settings_words')) },
  { id: 'key.rail', keys: ['Ctrl', 'B'], title: t('settings.key_rail'), about: '', keywords: words(t('settings.key_rail_words')) },
  { id: 'key.back', keys: ['Alt', '←'], title: t('settings.key_back'), about: '', keywords: words(t('settings.key_back_words')) },
  { id: 'key.step', keys: ['Alt', '↑ / ↓'], title: t('settings.key_step'), about: '', keywords: words(t('settings.key_step_words')) },
  { id: 'key.send', keys: ['Enter'], also: t('settings.key_newline'), title: t('settings.key_send'), about: '', keywords: words(t('settings.key_send_words')) },
  { id: 'key.close', keys: ['Esc'], title: t('settings.key_close'), about: t('settings.key_close_about'), keywords: words(t('settings.key_close_words')) },
]

/** Where the core keeps it, read from a settings snapshot; undefined when the core does not keep it. */
export const valueAt = (store: Store, at: readonly [string, string]): unknown => store?.[at[0]]?.[at[1]]

export const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** A setting's value in words, for 「默认：…」 and for the search. */
export function valueText(entry: Setting, value: unknown): string {
  if (value === undefined) return ''
  if (entry.kind === 'toggle') return value ? t('settings.on') : t('settings.off')
  if (entry.kind === 'choice') return entry.options?.[String(value)] || String(value)
  if (entry.kind === 'number') return `${value} ${entry.unit}`
  if (entry.kind === 'quiet') { const span = value as { from?: string; to?: string } | null; return span?.from && span?.to ? t('settings.from_to', { from: span.from, to: span.to }) : t('settings.not_set') }
  return String(value)
}

const norm = (text: unknown) => String(text || '').toLowerCase().replace(/\s+/g, '')

/**
 * Entries that match every word of the query, best first: the title, then the words around it.
 * hit is the word that matched when the title itself did not, to say why it was found.
 */
export function searchSettings<T extends Findable>(query: string, entries: T[]): { entry: T; hit: string }[] {
  const words = String(query || '').trim().split(/\s+/).map(norm).filter(Boolean)
  if (!words.length) return []
  const titleOf = (id: string | undefined) => CATEGORIES.find((entry) => entry.id === id)?.title || ''
  const found: { entry: T; hit: string; score: number }[] = []
  for (const entry of entries) {
    const title = norm(entry.title)
    const rest = [entry.about, entry.section, titleOf(entry.category), ...(entry.keywords || [])].map(norm)
    if (!words.every((word) => title.includes(word) || rest.some((part) => part.includes(word)))) continue
    const inTitle = words.every((word) => title.includes(word))
    const hit = inTitle ? '' : (entry.keywords || []).find((keyword) => words.some((word) => norm(keyword).includes(word) || word.includes(norm(keyword)))) || ''
    found.push({ entry, hit, score: inTitle ? 0 : hit ? 1 : 2 })
  }
  return found.sort((a, b) => a.score - b.score).map(({ entry, hit }) => ({ entry, hit }))
}

const LAYER_WORDS: Record<Layer, string> = { room: t('settings.token.room'), member: t('settings.layer_member') }
/** Where a setting applies, said on its row: everywhere, and which lower levels can set it for themselves. */
export function scopeText(layers: Layer[] | undefined) {
  return layers?.length ? t('settings.scope_layers', { layers: list(layers.map((layer) => LAYER_WORDS[layer])) }) : t('settings.scope_all')
}

/** What 「更多自定义」 says when closed: how many it holds and how many of those were changed. */
export function foldText(count: number, changed: number) {
  return t('settings.more', { count, changed: changed ? t('settings.more_changed', { changed }) : '' })
}
