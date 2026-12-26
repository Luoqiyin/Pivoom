// The settings page: every setting in one place, found by section or by searching for it in plain words.
// It covers the whole window. The head (back, search, 「只看改过的」) is in the page's markup and stays put; the body is
// drawn here. Settings shown are the ones the core keeps; the core is asked again each time the page opens.
import { act, askMemberToStyleTheme, has, load, openSpace, openView, render, say, setDialog, titleOf, ui } from './app.ts'
import { createAvatarPackFileInput } from './avatar-pack-ui.ts'
import { deleteAvatarPack, listAvatarPacks } from './avatar-packs.ts'
import { buildAgentThemePrompt, deleteCustomTheme, duplicateAsCustomTheme, exportThemePackage, getCustomTheme, importThemePackage, listCustomThemes, renameCustomTheme, saveCustomTheme, type CustomTheme } from './custom-themes.ts'
import { avatar, button, el, type Child } from './dom.ts'
import { icon, iconButton } from './icons.ts'
import { infoTip } from './tips.ts'
import * as motion from './motion.ts'
import { CATEGORIES, CATEGORY_ABOUT, PURPOSE, ROOM, SETTINGS, SHORTCUTS, foldText, resolveLegacyPage, riskBadgeKind, same, scopeText, searchSettings, valueAt, valueText, words, type CategoryId, type Kind, type Layer, type Setting, type Store } from './settings-catalog.ts'
import { canRevertTheme, enterSafeThemeMode, getActiveTheme, getActiveThemeId, getThemePreference, listBuiltinThemes, refreshActiveTheme, revertPreviousTheme, updateThemePreference } from './theme.ts'
import { DEFAULT_DARK_THEME, DEFAULT_LIGHT_THEME } from './themes-data.ts'
import { TIERS, desktopLinkText, errorText, platformName, pluginText } from './view.js'
import { chosenLocale, setLocale, t, tag } from '../i18n/index.ts'
import { gigabytes, share, translatorIs } from './translate.ts'
import type { TranslatorState } from '../../../shared/process.mts'
import type { ArchiveState, CoreEvent, DataPlace, DesktopBridge } from '../../../shared/index.mts'

type Result<T> = { ok: true; data: T } | { ok: false; error: string }
type DesktopLink = { enabled: boolean; revision: number }
type Platform = { platform: string; name: string; desktop_link?: DesktopLink; plugin?: string; opt_in?: true; installed?: boolean }
type Linked = Platform & { desktop_link: DesktopLink }
type Snapshot = { settings: Store; defaults: Store }
type DataInfo = { location: string; bytes: number; process?: { turns: number; bytes: number } }
type Override = { key: string; layer: string; member_id: string | null; platform: string | null; value: string; revision: number }
type CustomView = { effective: Record<string, string>; overrides: Override[]; definitions: { key: string; defaultValue: string }[] }
/** How members use sessions, read in layers: everyone, each platform, each member. */
type Custom = { global: CustomView; platforms: Record<string, CustomView>; members: Record<string, CustomView> }
type Loaded = Snapshot & { data: DataInfo | null; translator: TranslatorState | null; links: Linked[]; linksLoading?: boolean; custom: Custom | null; memorySharing: boolean | null }
type Scope = { platform?: string; member_id?: string }
type SettingsCore = {
  onEvent(listener: (event: CoreEvent) => void): unknown
  getSettings(): Promise<Result<Snapshot>>
  updateSettings(change: object): Promise<Result<Snapshot>>
  dataInfo(): Promise<Result<DataInfo>>
  clearProcess(input: {}): Promise<Result<{ cleared: number }>>
  translator(input: {}): Promise<Result<{ translator: TranslatorState | null }>>
  removeTranslator(input: {}): Promise<Result<{ translator: TranslatorState | null }>>
  memorySettings(): Promise<Result<{ share_direct: boolean; revision: number }>>
  setMemorySharing(on: boolean): Promise<Result<unknown>>
  listPlatforms(input?: { look?: boolean }): Promise<Result<{ platforms: Platform[] }>>
  setDesktopLink(input: { platform: string; on: boolean; revision: number }): Promise<Result<DesktopLink | undefined>>
  readSessionCustomization(input: Scope): Promise<Result<CustomView>>
  writeSessionCustomization(input: Scope & { key: string; value: string; layer: string; expected_revision?: number }): Promise<Result<unknown>>
  clearSessionCustomization(input: Scope & { key: string; layer: string; expected_revision?: number }): Promise<Result<unknown>>
  setRiskySessionCustom(input: { key: string; value: string; layer: 'global' | 'member'; member_id?: string }): Promise<Result<unknown>>
}
type DesktopHost = {
  shell?: string
  appVersion?: string
  openDataFolder?(): Promise<{ ok: true } | { ok: false; error: string }>
  dataPlace?: DesktopBridge['dataPlace']
  archive?: DesktopBridge['archive']
  core: SettingsCore
}
/** One line on the page: a setting, a desktop link, a key, or a place to go. */
type Row = {
  id: string; category: CategoryId; section: string; title: string; about: string; keywords: string[]
  folded?: boolean; risk?: boolean; layers?: Layer[]; risky?: string[]; options?: Record<string, string>
  at?: [string, string]; kind?: Kind
  link?: Linked
  keys?: string[]; also?: string
  label?: string; run?: () => void; on?: boolean
}
export type Where = { page?: string; focus?: string }

const desktopHost = (window as unknown as { desktop: DesktopHost }).desktop
const core = desktopHost.core
const note = (text: string) => el('p', { className: 'desk-note' }, text)
let settings: Loaded | { error: string } | null = null
let lastSettings: Loaded | null = null // Stale-while-revalidate warm cache so reopening Settings never flashes 「正在读取…」
let unsaved: { id: string; text: string } | null = null // the setting whose last change did not go through
const state = { page: 'general' as CategoryId, step: 'list', query: '', changedOnly: false, open: new Set<string>(), flash: '' }
let pending: Where | null = null
let afterLinks: string | null = null // a desktop-link row asked for before the platforms were found
const loaded = () => settings as Loaded
let dataPlace: DataPlace | null = null
let archiveAt: ArchiveState | null = null, archiveBusy = false
const readPlace = async () => { [dataPlace, archiveAt] = await Promise.all([desktopHost.dataPlace?.state() ?? null, desktopHost.archive?.state() ?? null]) }

const linkedOnly = (platforms: Platform[]) => platforms.filter((entry): entry is Linked => Boolean(entry.desktop_link && (!entry.opt_in || entry.installed || entry.desktop_link.enabled)))
const loadSettings = async () => {
  // Listing platforms looks for each one on this computer and can take seconds; the rest is ready long before, so the
  // page opens at once and the desktop-link rows join when they come.
  const list = has('setDesktopLink') ? core.listPlatforms() : null
  const [result, data, custom, mem, , words] = await Promise.all([
    core.getSettings(),
    has('dataInfo') ? core.dataInfo() : null,
    readCustom(),
    has('memorySettings') && has('setMemorySharing') ? core.memorySettings() : null,
    readPlace(),
    has('translator') ? core.translator({}) : null,
  ])
  if (result.ok) {
    const fresh = withCustom({
      ...result.data,
      data: data?.ok ? data.data : null,
      translator: words?.ok ? words.data.translator : null,
      links: lastSettings?.links || [],
      linksLoading: Boolean(list) && !lastSettings?.links?.length,
      custom,
      memorySharing: mem?.ok ? Boolean(mem.data.share_direct) : (lastSettings?.memorySharing ?? null),
    })
    settings = fresh
    lastSettings = fresh
  } else {
    settings = { error: errorText(result.error) }
  }
  render()
  if (!list || !result.ok) return
  const found = await list
  if (settings && !('error' in settings)) {
    settings = { ...settings, links: found.ok ? linkedOnly(found.data.platforms) : [], linksLoading: false }
    lastSettings = settings
  }
  render()
  if (afterLinks) { const focus = afterLinks; afterLinks = null; goTo({ focus }) }
}
/** Read ahead once the core is there, so quick jump knows from the first letter which settings this core keeps. */
export async function warmSettings() {
  if (lastSettings || !has('getSettings')) return
  const [result, custom, mem] = await Promise.all([
    core.getSettings(),
    readCustom(),
    has('memorySettings') && has('setMemorySharing') ? core.memorySettings() : null,
  ])
  if (result.ok && !lastSettings) {
    lastSettings = withCustom({
      ...result.data,
      data: null,
      translator: null,
      links: [],
      linksLoading: has('setDesktopLink'),
      custom,
      memorySharing: mem?.ok ? Boolean(mem.data.share_direct) : null,
    })
  }
}
// Read for everyone, for each platform in use and for each member, so a row can say who set it for themselves.
async function readCustom(): Promise<Custom | null> {
  if (!has('readSessionCustomization')) return null
  const roster = ui.roster as unknown as Member[]
  const platforms = [...new Set(roster.map((who) => who.platform).filter((name): name is string => Boolean(name)))]
  const [global, ...rest] = await Promise.all([core.readSessionCustomization({}), ...platforms.map((platform) => core.readSessionCustomization({ platform })), ...roster.map((who) => core.readSessionCustomization({ member_id: who.member_id }))])
  if (!global?.ok) return null
  const pick = (from: number, ids: string[]) => Object.fromEntries(ids.flatMap((id, i) => { const read = rest[from + i]; return read?.ok ? [[id, read.data]] : [] }))
  return { global: global.data, platforms: pick(0, platforms), members: pick(platforms.length, roster.map((who) => who.member_id)) }
}
function appearanceStore() {
  const pref = getThemePreference()
  return {
    settings: {
      theme: pref.themeId,
      language: chosenLocale() ?? 'system',
      follow: pref.follow,
      light_theme: pref.lightThemeId,
      dark_theme: pref.darkThemeId,
      reduced_transparency: pref.reducedTransparency,
      allow_theme_scripts: pref.allowThemeScripts,
    },
    defaults: {
      language: 'system',
      theme: DEFAULT_LIGHT_THEME,
      follow: 'manual',
      light_theme: DEFAULT_LIGHT_THEME,
      dark_theme: DEFAULT_DARK_THEME,
      reduced_transparency: false,
      allow_theme_scripts: false,
    },
  }
}

// The layered values and local appearance choices join the same store as every other setting,
// so rows, search and 「只看改过的」 treat them alike.
function withCustom(base: Loaded): Loaded {
  const app = appearanceStore()
  const mem = base.memorySharing === null ? {} : { memory: { share_direct: base.memorySharing } }
  const memDef = base.memorySharing === null ? {} : { memory: { share_direct: true } }
  const custom = base.custom
  if (!custom) {
    return {
      ...base,
      settings: { ...base.settings, appearance: app.settings, ...mem },
      defaults: { ...base.defaults, appearance: app.defaults, ...memDef },
    }
  }
  const standard = Object.fromEntries(custom.global.definitions.map((entry) => [entry.key, entry.defaultValue]))
  const kinds = Object.fromEntries(Object.entries(custom.platforms).map(([platform, view]) => [platform, view.effective.sessionKinds]))
  return {
    ...base,
    settings: { ...base.settings, appearance: app.settings, ...mem, session: { ...custom.global.effective }, kinds },
    defaults: { ...base.defaults, appearance: app.defaults, ...memDef, session: standard, kinds: Object.fromEntries(Object.keys(kinds).map((platform) => [platform, standard.sessionKinds])) },
  }
}
const KINDS = { both: t('settings.kinds_both'), cli: t('settings.kinds_cli'), desktop: t('settings.kinds_desktop') }
const kindRows = (): Row[] => Object.keys(loaded().custom?.platforms || {}).map((platform) => ({ id: 'kinds:' + platform, at: ['kinds', platform], kind: 'choice', options: KINDS, category: 'members', section: t('settings.kinds'), title: platformName(platform), about: t('settings.kinds_about'), layers: ['member'], keywords: [...words(t('settings.kinds_words')), platformName(platform)] }))

// ---- what there is ----

// Where each platform stops taking new work, and a short way past it. The line is the user's; 100 means use it all.
const quotaRows = (): Row[] => Object.keys((loaded().settings?.quota_limits || {}) as Record<string, number>).flatMap((platform) => {
  const until = String(((loaded().settings?.quota_override || {}) as Record<string, string>)[platform] ?? '')
  const open = Boolean(until) && Date.parse(until) > Date.now()
  return [
    { id: 'quota:' + platform, at: ['quota_limits', platform], kind: 'number', min: 1, max: 100, unit: '%', category: 'platforms', section: t('settings.quota_stop'), title: platformName(platform), about: t('settings.quota_stop_about'), keywords: [...words(t('settings.quota_stop_words')), platformName(platform)] },
    { id: 'quota_override:' + platform, at: ['quota_override', platform], kind: 'toggle', category: 'platforms', section: t('settings.quota_stop'), title: t('settings.quota_open', { name: platformName(platform) }), about: open ? t('settings.quota_open_until', { time: new Date(until).toLocaleTimeString(tag(), { hour: '2-digit', minute: '2-digit' }) }) : t('settings.quota_open_about'), folded: true, keywords: [...words(t('settings.quota_open_words')), platformName(platform)] },
  ] as Row[]
})
const kept = (): Row[] => [...SETTINGS, ...kindRows(), ...quotaRows()].filter((entry) => entry.at![0] === 'quota_override' || valueAt(loaded().settings, entry.at!) !== undefined)
const changed = (entry: Row) => (entry.at ? !same(valueAt(loaded().settings, entry.at), valueAt(loaded().defaults, entry.at)) : linkOn(entry))
// A platform's desktop link is a setting of its own, off unless the person turned it on, and always one with a risk.
const LINK_ABOUT: Record<string, string> = {
  claude: t('settings.link_claude'),
  dsh: t('settings.link_dsh'),
  workbuddy: t('settings.link_workbuddy'),
}
const linkEntry = (link: Linked): Row => ({ id: 'link:' + link.platform, link, category: 'platforms', section: t('settings.links'), title: t('settings.link_title', { name: link.name }), about: LINK_ABOUT[link.platform] || t('settings.link_other'), risk: true, keywords: [...words(t('settings.link_words')), link.name] })
const links = () => (loaded().links || []).map(linkEntry)
const linkOn = (entry: Row) => Boolean(entry.link?.desktop_link.enabled)
// A choice with a risky value is risky only while that value is set.
const riskyOn = (entry: Row) => Boolean(entry.at && entry.risky?.includes(String(valueAt(loaded().settings, entry.at))))
const changedEntries = () => [...kept().filter(changed), ...links().filter(linkOn)]
// A member that set a risky session choice for itself counts too; its row opens that member's panel.
const RISKY_WORDS: Record<string, string> = { userSessionAsk: t('settings.risk_own_session') }
function memberRisks(): Row[] {
  const custom = loaded().custom
  if (!custom) return []
  return (ui.roster as unknown as Member[]).flatMap((who) => (custom.members[who.member_id]?.overrides || [])
    .filter((item) => item.layer === 'member' && SETTINGS.find((entry) => entry.at[0] === 'session' && entry.at[1] === item.key)?.risky?.includes(item.value))
    .map((item) => ({ id: `member-risk:${who.member_id}:${item.key}`, category: 'safety' as CategoryId, section: t('settings.risk_members'), title: t('settings.risk_member', { name: who.display_name, what: RISKY_WORDS[item.key] || item.key }), about: t('settings.risk_member_about'), keywords: [who.display_name, ...words(t('settings.risk_words'))], risk: true, on: true, label: t('settings.go_change'), run: () => openMember(who.member_id) })))
}
const risksOn = () => [...links().filter(linkOn), ...kept().filter(riskyOn), ...memberRisks()]
const shortcuts = (): Row[] => SHORTCUTS.map((entry) => ({ ...entry, category: 'notify', section: t('settings.section_keys'), keywords: [...entry.keywords, ...entry.keys] }))

// Places to go rather than values to set; found by the search like any setting.
const CONNECT: Row = { id: 'go.connect', category: 'platforms', section: t('settings.section_connect'), title: t('settings.connect'), about: t('settings.connect_about'), keywords: words(t('settings.connect_words')), label: t('settings.connect_go'), run: () => { setDialog(false); openView('connect') } }
const MEMORY: Row = { id: 'go.memory', category: 'safety', section: t('settings.memory_sync_section'), title: t('settings.memory'), about: t('settings.memory_about'), keywords: words(t('settings.memory_words')), label: t('settings.memory_go'), run: () => { setDialog(false); openView('memory') } }
const MODELS_GUIDE: Row = { id: 'go.models', category: 'members', section: t('settings.members_card'), title: t('settings.models_guide'), about: t('settings.models_guide_about'), keywords: words(t('settings.models_guide_words')), label: t('settings.models_guide_go'), run: () => goTo({ page: 'members', focus: 'section:members' }) }
const themeWorkshopRow = (): Row => ({ id: 'appearance.custom_themes', category: 'general', section: t('settings.looks'), title: t('settings.theme_workshop_fold', { count: listCustomThemes().length }), about: t('settings.theme_mine_about'), keywords: words(t('settings.theme_workshop_words')), label: t('settings.go_see'), run: () => goTo({ page: 'general', focus: 'appearance.custom_themes' }) })
const avatarPacksRow = (): Row => ({ id: 'appearance.avatar_packs', category: 'general', section: t('settings.looks'), title: t('settings.packs_fold', { count: listAvatarPacks().length }), about: t('settings.packs_about'), keywords: words(t('settings.packs_words')), label: t('settings.go_see'), run: () => goTo({ page: 'general', focus: 'appearance.avatar_packs' }) })
// Words the search finds for the data and about rows too.
const DATA_WORDS: Row = { id: 'data.location', category: 'safety', section: t('settings.data_about_section'), title: t('settings.data_place'), about: t('settings.data_place_about'), keywords: words(t('settings.data_words')) }
const PROCESS_WORDS: Row = { id: 'data.process', category: 'safety', section: t('settings.data_about_section'), title: t('settings.process_kept'), about: t('settings.process_kept_about'), keywords: words(t('settings.process_words')) }
const ARCHIVE_WORDS: Row = { ...DATA_WORDS, id: 'data.archive', title: t('settings.archive'), about: t('settings.archive_about'), keywords: words(t('settings.archive_words')) }
const VERSION_WORDS: Row = { id: 'data.version', category: 'safety', section: t('settings.data_about_section'), title: t('settings.version'), about: '', keywords: words(t('settings.version_words')) }
const everything = (): Row[] => [
  ...kept(),
  ...links(),
  ...shortcuts(),
  themeWorkshopRow(),
  avatarPacksRow(),
  CONNECT,
  ...(ui.roster.length ? [MODELS_GUIDE] : []),
  ...(has('listMemories') ? [MEMORY] : []),
  ...(loaded().data ? [DATA_WORDS, ...(desktopHost?.archive ? [ARCHIVE_WORDS] : []), ...(loaded().data?.process ? [PROCESS_WORDS] : [])] : []),
  ...(desktopHost?.appVersion ? [VERSION_WORDS] : []),
]

// ---- changing ----

async function changeAppearance(entry: Row, key: string, value: unknown) {
  const standard = valueAt(loaded().defaults, entry.at!)
  const wanted = value === null ? standard : value
  if (key === 'language') {
    // Words are read as the page loads, so it loads again; the shell keeps the same choice for its windows and tray.
    const language = wanted === 'zh' || wanted === 'en' ? wanted : null
    await (window as unknown as { desktop?: { setLanguage?(language: string | null): Promise<unknown> } }).desktop?.setLanguage?.(language)
    setLocale(language)
    location.reload()
    return
  }
  if (key === 'theme') updateThemePreference({ themeId: String(wanted), follow: 'manual' })
  else if (key === 'follow') updateThemePreference({ follow: wanted === 'system' ? 'system' : 'manual' })
  else if (key === 'light_theme') updateThemePreference({ lightThemeId: String(wanted) })
  else if (key === 'dark_theme') updateThemePreference({ darkThemeId: String(wanted) })
  else if (key === 'reduced_transparency') updateThemePreference({ reducedTransparency: Boolean(wanted) })
  else if (key === 'allow_theme_scripts') {
    const turnOn = Boolean(wanted)
    // The shell asks in its own window before turning it on; the page only follows its answer.
    const bridge = (window as unknown as { desktop?: { themeScripts?: { set(on: boolean): Promise<{ ok: boolean; needsRestart: boolean }> } } }).desktop?.themeScripts
    if (bridge) {
      const res = await bridge.set(turnOn)
      if (!res?.ok) { render(); return }
      if (res.needsRestart) say(turnOn ? t('settings.scripts_on') : t('settings.scripts_off'), { duration: 5000 })
    } else if (turnOn && !getThemePreference().allowThemeScripts && typeof window.confirm === 'function' && !window.confirm(t('settings.scripts_confirm'))) {
      render(); return
    }
    updateThemePreference({ allowThemeScripts: turnOn })
  }
  settings = withCustom(loaded())
  unsaved = null
  saved()
  render()
}

async function changeMemorySharing(entry: Row, value: unknown) {
  const standard = valueAt(loaded().defaults, entry.at!)
  const wanted = Boolean(value === null ? standard : value)
  const result = await core.setMemorySharing(wanted)
  if (result.ok) {
    const fresh = has('memorySettings') ? await core.memorySettings() : null
    settings = withCustom({ ...loaded(), memorySharing: fresh?.ok ? Boolean(fresh.data.share_direct) : wanted })
    lastSettings = settings
    unsaved = null
    saved()
  } else if (result.error !== 'cancelled') {
    unsaved = { id: entry.id, text: t('settings.unsaved', { why: errorText(result.error) }) }
  }
  render()
}

async function change(entry: Row, value: unknown) {
  if (!entry.at) return
  const [group, key] = entry.at
  if (group === 'appearance') return changeAppearance(entry, key, value)
  if (group === 'memory' && key === 'share_direct') return changeMemorySharing(entry, value)
  if (group === 'session' || group === 'kinds') return changeCustom(entry, value)
  // Lifting the line lasts at most 30 minutes; the core refuses anything longer.
  if (group === 'quota_override') value = value ? new Date(Date.now() + 30 * 60000).toISOString() : null
  const result = await core.updateSettings({ [group]: { [key]: value } })
  if (result.ok) { settings = withCustom({ ...loaded(), ...result.data }); unsaved = null; saved() }
  else unsaved = { id: entry.id, text: t('settings.unsaved', { why: errorText(result.error) }) }
  render()
}
// A layered value: everyone's, or one platform's. Back to the default clears the layer; a risky value goes through the
// shell, which asks in its own window first.
async function changeCustom(entry: Row, value: unknown) {
  const [group, name] = entry.at!
  const custom = loaded().custom!
  const key = group === 'kinds' ? 'sessionKinds' : name
  const scope = group === 'kinds' ? { platform: name } : {}
  const layer = group === 'kinds' ? 'platform' : 'global'
  const view = group === 'kinds' ? custom.platforms[name]! : custom.global
  const held = view.overrides.find((item) => item.key === key && item.layer === layer)
  const standard = valueAt(loaded().defaults, entry.at!)
  const wanted = value === null ? standard : value
  const revision = held ? { expected_revision: held.revision } : {}
  const result = entry.risky?.includes(String(wanted))
    ? await core.setRiskySessionCustom({ key, value: String(wanted), layer: 'global' })
    : same(wanted, standard)
      ? (held ? await core.clearSessionCustomization({ key, layer, ...scope, ...revision }) : { ok: true as const, data: null })
      : await core.writeSessionCustomization({ key, value: String(wanted), layer, ...scope, ...revision })
  if (result.ok) { unsaved = null; saved() }
  else if (result.error !== 'cancelled') unsaved = { id: entry.id, text: t('settings.unsaved', { why: result.error === 'invalid_input' && key === 'newSessionTitleTemplate' ? t('settings.name_tokens', { room: ROOM, purpose: PURPOSE }) : errorText(result.error) }) }
  const fresh = await readCustom()
  settings = withCustom({ ...loaded(), custom: fresh })
  render()
}
let savedTimer: ReturnType<typeof setTimeout> | undefined
function saved() {
  const shown = document.getElementById('dialog-note')
  if (!shown) return
  shown.textContent = t('settings.saved')
  shown.classList.add('set-saved')
  clearTimeout(savedTimer)
  savedTimer = setTimeout(() => { shown.textContent = settingsView.note; shown.classList.remove('set-saved') }, 1200)
}

// The knob slides when the value is not what was last drawn: after a click, or back again when saving failed.
const knobs = new Map<string, boolean>()
function switchFor(id: string, on: boolean, label: string, onchange: (on: boolean) => void) {
  const knob = el('span', { data: { motion: 'switch:' + id } })
  if (knobs.has(id) && knobs.get(id) !== on) motion.to('switch:' + id, knob, {}, { shift: { x: on ? -18 : 18 }, spring: 'snap' })
  knobs.set(id, on)
  const flip = (event: Event) => { const wanted = (event.target as HTMLInputElement).checked; knobs.set(id, wanted); onchange(wanted) }
  return el('span', { className: 'desk-switch' }, el('input', { type: 'checkbox', role: 'switch', checked: on, 'aria-label': label, data: { key: id }, onchange: flip }), knob)
}

const valueOf = (event: Event) => (event.target as HTMLInputElement).value
const CONTROLS: Record<Kind, (entry: Setting, value: unknown) => HTMLElement> = {
  // A lifted quota line is a time; past it, the switch is off again.
  toggle: (entry, value) => switchFor(entry.id, entry.at?.[0] === 'quota_override' ? Date.parse(String(value ?? '')) > Date.now() : Boolean(value), entry.title, (on) => change(entry, on)),
  choice: (entry, value) => el('select', { className: 'desk-field', 'aria-label': entry.title, data: { key: entry.id }, onchange: (event: Event) => change(entry, valueOf(event)) },
    Object.entries(entry.options || {}).map(([id, label]) => el('option', { value: id, selected: id === value }, label))),
  number: (entry, value) => {
    const [min, max] = [entry.min ?? 0, entry.max ?? 0]
    const save = (event: Event) => {
      const wanted = Number(valueOf(event))
      ;(event.target as HTMLInputElement).blur()
      if (Number.isInteger(wanted) && wanted >= min && wanted <= max) change(entry, wanted)
      else { say(t('settings.whole_number', { min, max })); render() }
    }
    return el('span', { className: 'desk-number' }, el('input', { type: 'number', min, max, value: String(value), className: 'desk-field', 'aria-label': entry.title, data: { key: entry.id }, onchange: save }), entry.unit || '')
  },
  text: (entry, value) => el('input', { value: String(value ?? ''), maxLength: 20, className: 'desk-field', 'aria-label': entry.title, data: { key: entry.id }, onchange: (event: Event) => {
    const wanted = valueOf(event).trim()
    ;(event.target as HTMLInputElement).blur()
    if (wanted && !wanted.includes('@')) change(entry, wanted)
    else { say(errorText('invalid_name')); render() }
  } }),
  template: (entry, value) => el('input', { value: String(value ?? ''), maxLength: 120, className: 'desk-field set-template', 'aria-label': entry.title, data: { key: entry.id }, onchange: (event: Event) => {
    const wanted = valueOf(event).trim()
    ;(event.target as HTMLInputElement).blur()
    change(entry, wanted || null)
  } }),
  quiet: (entry, value) => {
    const span = value as { from?: string; to?: string } | null
    const from = el('input', { type: 'time', value: span?.from || '', className: 'desk-field', 'aria-label': t('settings.span_from', { title: entry.title }) })
    const to = el('input', { type: 'time', value: span?.to || '', className: 'desk-field', 'aria-label': t('settings.span_to', { title: entry.title }) })
    const save = () => { if (from.value && to.value) change(entry, { from: from.value, to: to.value }) }
    from.addEventListener('change', save)
    to.addEventListener('change', save)
    return el('span', { className: 'desk-number' }, from, t('settings.span_between'), to)
  },
}

// Revision a platform's switch was being turned on from, while that check runs.
const turningOn = new Map<string, number>()
const reloadLinks = async () => {
  const list = await core.listPlatforms()
  if (settings && !('error' in settings)) settings = { ...settings, links: list.ok ? linkedOnly(list.data.platforms) : settings.links }
  render()
  return settings && !('error' in settings) ? settings.links : []
}
// A desktop program was opened or closed, or a plugin got there: what the open page says about it follows.
let relisting = false
core.onEvent((event) => {
  if (event.type !== 'space.changed' || event.reason !== 'platforms' || relisting || !searchBox() || !settings || 'error' in settings) return
  relisting = true
  reloadLinks().catch(() => {}).finally(() => { relisting = false })
})
// Turning on asks in the shell's own dialog, with the risk; turning off needs nothing.
async function setLink(entry: Linked, wanted: boolean) {
  const { platform, desktop_link: link } = entry
  const shown = document.querySelector(`[data-key="link-state:${platform}"]`)
  if (wanted && shown) shown.textContent = t('settings.connecting')
  // Turning off while that check runs: the core has already moved past the revision this page shows.
  const opening = turningOn.get(platform)
  let result: Result<DesktopLink | undefined>
  if (wanted) {
    turningOn.set(platform, link.revision)
    result = await core.setDesktopLink({ platform, on: true, revision: link.revision }).finally(() => turningOn.delete(platform))
  } else if (opening !== undefined) {
    result = await core.setDesktopLink({ platform, on: false, revision: opening + 1 })
    if (!result.ok && result.error === 'conflict') result = await core.setDesktopLink({ platform, on: false, revision: opening })
  } else result = await core.setDesktopLink({ platform, on: false, revision: link.revision })
  // The core answers with the link as it now stands; only a failure needs the list read again.
  const now = result.ok && typeof result.data?.enabled === 'boolean' ? result.data : null
  if (now) { unsaved = null; settings = { ...loaded(), links: loaded().links.map((item) => (item.platform === platform ? { ...item, desktop_link: now } : item)) }; saved(); render(); return }
  if (result.ok || result.error === 'cancelled') { unsaved = null; await reloadLinks(); return }
  // Say what the switch did, from the core, not what was asked of it.
  const actual = (await reloadLinks()).find((item) => item.platform === platform)?.desktop_link
  const moved = actual && actual.enabled === wanted && actual.enabled !== link.enabled
  unsaved = { id: 'link:' + platform, text: moved ? (wanted ? t('settings.link_on_unchecked', { why: errorText(result.error) }) : t('settings.link_off_unchecked', { why: errorText(result.error) })) : t('settings.link_unchanged', { why: errorText(result.error) }) }
  render()
}

// ---- one row ----

const chip = (text: string, kind = '') => el('span', { className: 'set-chip' + (kind ? ' set-chip--' + kind : '') }, text)
const categoryOf = (id: string) => CATEGORIES.find((entry) => entry.id === id)

function settingRow(entry: Row, { hit = '', where = false, wideTheme = false } = {}) {
  let control: Child = null
  let modified = false
  let foot: Child[] = []
  const badges: Child[] = []
  const isThemeGrid = wideTheme && entry.id === 'appearance.theme'
  if (entry.at && entry.kind) {
    const value = valueAt(loaded().settings, entry.at)
    const standard = valueAt(loaded().defaults, entry.at)
    modified = !same(value, standard)
    control = isThemeGrid ? null : CONTROLS[entry.kind](entry as Setting, value)
    badges.push(chip(entry.at[0] === 'kinds' ? t('settings.scope_platform') : scopeText(entry.layers)))
    if (modified) foot = [el('span', {}, t('settings.default', { value: valueText(entry as Setting, standard) })), button(t('settings.reset'), () => change(entry, null), 'desk-act', { lead: icon('undo', 14), data: { key: 'reset:' + entry.id } })]
  } else if (entry.link) {
    const link = entry.link
    modified = linkOn(entry)
    control = switchFor(entry.id, modified, t('settings.link_label', { name: link.name }), (on) => setLink(link, on))
    foot = [el('span', { data: { key: 'link-state:' + link.platform } }, desktopLinkText(link.desktop_link))]
    // While the link is off this is the only word on it; once on, the link says it itself.
    if (!modified && pluginText(link)) foot.push(el('span', {}, pluginText(link)))
  } else if (entry.keys) {
    control = el('span', { className: 'set-keys' }, entry.keys.map((key) => el('kbd', {}, key)))
    if (entry.also) foot = [el('span', {}, t('settings.key_also', { also: entry.also }))]
  } else if (entry.run) {
    control = button(entry.label || t('settings.go_see'), entry.run, 'btn-secondary', { data: { key: entry.id } })
    modified = Boolean(entry.on)
  } else {
    control = button(t('settings.go_see'), () => goTo({ page: entry.category, focus: entry.id }), 'btn-secondary')
  }
  const danger = entry.risk || riskyOn(entry)
  const riskToggle = entry.kind === 'toggle' && Boolean(entry.risky?.length)
  const badge = riskBadgeKind(entry, modified, danger)
  if (badge === 'on_risk') badges.push(chip(t('settings.badge_on_risk'), 'risk'))
  else if (badge === 'changed') badges.push(chip(t('settings.badge_changed'), 'changed'))
  else if (badge === 'risk_off') badges.push(chip(t('settings.badge_risk_off'), 'risk'))
  else if (badge === 'risk_option') badges.push(chip(t('settings.badge_risk_option'), 'risk'))
  if (hit) badges.push(chip(t('settings.close_to', { hit }), 'hit'))
  if (where) badges.push(chip(categoryOf(entry.category)?.title || ''))
  const showAboutInline = Boolean(entry.about && (danger || riskToggle))
  return el('div', { className: 'set-row' + (isThemeGrid ? ' set-row--theme-grid' : '') + (modified ? ' set-row--changed' : '') + (danger ? ' set-row--risk' : '') + (state.flash === entry.id ? ' desk-flash' : ''), data: { setting: entry.id } },
    el('div', { className: 'set-row__main' },
      el('div', { className: 'set-row__text' }, el('div', { className: 'set-row__title' }, el('strong', {}, entry.title), entry.about && !showAboutInline ? infoTip(entry.about, entry.title) : null, ...badges),
        // What could go wrong is said, not hidden behind a sign.
        showAboutInline ? el('span', { className: 'set-row__about' }, entry.about) : null),
      control ? el('div', { className: 'set-row__control' }, control) : null),
    isThemeGrid ? themePickerGrid() : null,
    foot.length ? el('div', { className: 'set-row__foot' }, ...foot) : null,
    exceptions(entry),
    unsaved?.id === entry.id ? el('p', { className: 'desk-problem', role: 'alert' }, unsaved.text) : null)
}

// Lower levels that set this one for themselves, said under it, with the way to each and back to the value here.
type Room = { space_id: string; kind: string; state?: string; title: string; quiet?: boolean }
function exceptions(entry: Row): Child {
  if (entry.at?.[0] === 'session' || entry.at?.[0] === 'kinds') return memberExceptions(entry)
  if (entry.id !== 'notify.rooms' || valueAt(loaded().settings, entry.at!) !== 'dot') return null
  const rooms = (ui.spaces as unknown as Room[]).filter((space) => space.kind === 'room' && space.state !== 'archived' && space.quiet)
  if (!rooms.length) return null
  const openRoom = (room: Room) => { setDialog(false); openSpace(room.space_id); ui.panel = { kind: 'space', id: room.space_id }; render() }
  const resetAll = async () => { for (const room of rooms) await act('updateSpace', { space_id: room.space_id, quiet: false }); saved(); render() }
  // Each name opens that room's panel, where its own choice is changed.
  const named = rooms.slice(0, 3).map((room) => button(t('settings.room_name', { room: titleOf(room as never) }), () => openRoom(room), 'desk-act', { lead: icon('room', 14), title: t('settings.room_open', { room: titleOf(room as never) }) }))
  return el('div', { className: 'set-except' },
    el('span', {}, t('settings.rooms_quiet', { count: rooms.length }), ...named, rooms.length > 3 ? t('settings.rooms_more', { count: rooms.length }) : ''),
    button(rooms.length === 1 ? t('settings.room_reset') : t('settings.rooms_reset'), resetAll, 'desk-act', { lead: icon('undo', 14), data: { key: 'except-reset:' + entry.id }, title: rooms.length === 1 ? t('settings.room_reset_hint') : t('settings.rooms_reset_hint') }))
}

// Members that set a session choice for themselves: each name opens its panel, where that is changed back.
function memberExceptions(entry: Row): Child {
  const custom = loaded().custom
  if (!custom || !entry.layers?.includes('member')) return null
  const key = entry.at![0] === 'kinds' ? 'sessionKinds' : entry.at![1]
  const roster = ui.roster as unknown as Member[]
  const own = roster.filter((who) => (entry.at![0] !== 'kinds' || who.platform === entry.at![1]) && custom.members[who.member_id]?.overrides.some((item) => item.key === key && item.layer === 'member'))
  if (!own.length) return null
  return el('div', { className: 'set-except' },
    el('span', {}, t('settings.members_changed', { count: own.length }), ...own.map((who) => button(who.display_name, () => openMember(who.member_id), 'desk-act', { lead: icon('person', 14), title: t('settings.member_open', { name: who.display_name }) }))))
}

// A section of a page: the everyday rows, and the rest under 「更多自定义」 until opened.
const foldKeyOf = (entry: Row) => entry.category + ':' + entry.section
function card(title: string, entries: Row[], { aside = '', head = null as Child, extra = [] as Child[], foldKey = '', wideTheme = false, sectionId = '' } = {}) {
  if (!entries.length && !head && !extra.length) return null
  const shown = entries.filter((entry) => !entry.folded)
  const folded = entries.filter((entry) => entry.folded)
  const key = foldKey || (entries[0] ? foldKeyOf(entries[0]) : title)
  const open = state.open.has(key)
  const changedHere = folded.filter(changed).length
  const toggle = () => { if (open) state.open.delete(key); else state.open.add(key); render() }
  const fold: Child[] = folded.length ? [
    el('button', { type: 'button', className: 'set-fold', 'aria-expanded': String(open), data: { key: 'fold:' + key }, onclick: toggle },
      el('span', { className: 'set-fold__mark', 'aria-hidden': 'true' }, icon('chevronRight')), foldText(folded.length, changedHere)),
    open ? folded.map((entry) => settingRow(entry, { wideTheme })) : null,
  ] : []
  return el('section', { className: 'set-card' + (sectionId && state.flash === sectionId ? ' desk-flash' : ''), ...(sectionId ? { data: { setting: sectionId } } : {}) },
    el('header', { className: 'set-card__head' }, el('h3', { className: 'set-card__head-title' }, title, aside ? infoTip(aside, title) : null)),
    head, shown.map((entry) => settingRow(entry, { wideTheme })), ...extra, ...fold)
}

const bySection = (entries: Row[]) => {
  const groups = new Map<string, Row[]>()
  for (const entry of entries) groups.set(entry.section, [...(groups.get(entry.section) || []), entry])
  return [...groups.entries()]
}
const sectionsOf = (category: CategoryId, aside = '') => bySection(kept().filter((entry) => entry.category === category)).map(([title, entries]) => card(title, entries, { aside }))

// ---- pages ----

type Member = { member_id: string; display_name: string; platform?: string; tier?: string }
function rosterStrip() {
  const roster = ui.roster as unknown as Member[]
  if (!roster.length) return null
  return el('div', { className: 'set-roster' }, roster.map((who) => el('button', { type: 'button', className: 'set-roster__one', data: { key: 'member:' + who.member_id }, title: t('settings.member_open_panel', { name: who.display_name }), onclick: () => openMember(who.member_id) },
    avatar(who as never), el('span', {}, who.display_name), el('span', { className: 'set-roster__tier' }, (TIERS as { id: string; name: string }[]).find((tier) => tier.id === who.tier)?.name || ''))))
}
function openMember(member_id: string) {
  setDialog(false)
  ui.panel = { kind: 'member', id: member_id }
  render()
}
const megabytes = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`
function valueRow(id: string, title: string, about: string, value: string) {
  return el('div', { className: 'set-row', data: { setting: id } }, el('div', { className: 'set-row__main' },
    el('div', { className: 'set-row__text' }, el('div', { className: 'set-row__title' }, el('strong', {}, title), about ? infoTip(about, title) : null)),
    el('div', { className: 'set-row__control set-row__value' }, value)))
}

// It cannot be brought back, so the button asks once more in its own place.
let clearing = 0
function processRow(kept: { turns: number; bytes: number }) {
  const sure = performance.now() < clearing
  const clear = async () => {
    if (!sure) { clearing = performance.now() + 4000; render(); return void setTimeout(render, 4050) }
    clearing = 0
    const result = await core.clearProcess({})
    if (!result.ok) return say(errorText(result.error))
    say(t('settings.process_cleared'))
    await loadSettings()
    void load()
  }
  const size = kept.turns ? (kept.bytes < 1e5 ? `${Math.max(1, Math.round(kept.bytes / 1e3))} KB` : megabytes(kept.bytes)) : t('settings.process_none')
  const row = valueRow('data.process', t('settings.process_kept'), t('settings.process_kept_about'), size)
  if (kept.turns && has('clearProcess')) row.querySelector('.set-row__control')?.append(button(sure ? t('settings.process_clear_sure') : t('settings.process_clear'), clear, 'desk-act' + (sure ? ' desk-act--danger' : ''), { lead: icon('trash', 14), data: { key: 'process-clear' } }))
  return row
}

let removing = 0
function translatorRow(now: TranslatorState) {
  const sure = performance.now() < removing
  const remove = async () => {
    if (!sure) { removing = performance.now() + 4000; render(); return void setTimeout(render, 4050) }
    removing = 0
    const result = await core.removeTranslator({})
    if (!result.ok) return say(errorText(result.error))
    translatorIs(result.data.translator)
    say(t('settings.translator_removed'))
    await loadSettings()
  }
  const row = valueRow('data.translator', t('settings.translator'), t('settings.translator_about'), now.ready ? gigabytes(now.bytes) : now.got !== null ? share(now) + '%' : t('settings.translator_none'))
  if (now.ready) row.querySelector('.set-row__control')?.append(button(sure ? t('settings.translator_remove_sure') : t('settings.translator_remove'), remove, 'desk-act' + (sure ? ' desk-act--danger' : ''), { lead: icon('trash', 14), data: { key: 'translator-remove' } }))
  return row
}

function renderThemeThumb(item: ReturnType<typeof listBuiltinThemes>[number]) {
  const p = item.preview
  const id = item.id
  const thumbStyle = `background-color:${p.canvas};background-image:${p.canvasImage};font-family:${p.fontBody};color:${p.ink}`

  if (id === 'liquid-glass') {
    return el('div', { className: 'theme-thumb theme-thumb--glass', style: thumbStyle },
      el('div', { className: 'theme-thumb__orb theme-thumb__orb--a' }),
      el('div', { className: 'theme-thumb__orb theme-thumb__orb--b' }),
      el('div', { className: 'theme-thumb__glass-nav' },
        el('span', { className: 'theme-thumb__pill-dot', style: `background:${p.humanInk}` }),
        el('div', { className: 'theme-thumb__bar', style: `width:78%;background:${p.ink};opacity:0.75` }),
        el('div', { className: 'theme-thumb__bar', style: `width:60%;background:${p.muted};opacity:0.6` })),
      el('div', { className: 'theme-thumb__glass-col' },
        el('div', { className: 'theme-thumb__glass-top' },
          el('span', { style: `font-size:8px;font-weight:700;color:${p.ink}` }, t('settings.thumb_lobby'))),
        el('div', { className: 'theme-thumb__glass-bub' },
          el('div', { className: 'theme-thumb__bar', style: `width:80%;background:${p.ink};opacity:0.75` }),
          el('div', { className: 'theme-thumb__bar', style: `width:52%;background:${p.muted};opacity:0.55` })),
        el('div', { className: 'theme-thumb__glass-bub theme-thumb__glass-bub--me', style: `background:${p.humanBg};border-color:${p.humanBorder}` },
          el('div', { className: 'theme-thumb__bar', style: `width:68%;background:${p.humanInk};opacity:0.88` })),
        el('div', { className: 'theme-thumb__glass-inp' })))
  }

  if (id === 'terminal-phosphor') {
    return el('div', { className: 'theme-thumb theme-thumb--term', style: thumbStyle },
      el('div', { className: 'theme-thumb__term-nav', style: `border-right:1px solid ${p.border};background:${p.subtle}` },
        el('span', { className: 'theme-thumb__term-ok', style: `color:${p.statusOk};border-color:${p.statusOk}` }, 'OK'),
        el('span', { className: 'theme-thumb__term-txt', style: `color:${p.ink}` }, '#hall'),
        el('span', { className: 'theme-thumb__term-txt', style: `color:${p.muted}` }, '#dev')),
      el('div', { className: 'theme-thumb__term-main' },
        el('div', { className: 'theme-thumb__term-log', style: `border-left:2px solid ${p.borderStrong};background:${p.surface}` },
          el('span', { style: `color:${p.muted}` }, '[A] '),
          el('span', { style: `color:${p.ink}` }, 'ready')),
        el('div', { className: 'theme-thumb__term-log', style: `border-left:2px solid ${p.humanInk};background:${p.humanBg}` },
          el('span', { style: `color:${p.humanInk}` }, '[U] '),
          el('span', { style: `color:${p.ink}` }, 'ship')),
        el('div', { className: 'theme-thumb__term-cli', style: `border:1px solid ${p.borderStrong};background:${p.surface}` },
          el('span', { style: `color:${p.humanInk};font-weight:700` }, '> '),
          el('span', { style: `color:${p.muted}` }, 'cmd_'))))
  }

  if (id === 'editorial-print') {
    return el('div', { className: 'theme-thumb theme-thumb--edit', style: thumbStyle },
      el('div', { className: 'theme-thumb__edit-head', style: `border-bottom:2px solid ${p.ink};font-family:${p.fontHeading}` },
        el('span', { style: `color:${p.ink};font-weight:700;font-size:10px` }, t('settings.thumb_brand')),
        el('span', { style: `color:${p.humanInk};font-size:7.5px;font-weight:700;letter-spacing:0.06em` }, 'NO.01')),
      el('div', { className: 'theme-thumb__edit-row', style: `border-bottom:1px solid ${p.border}` },
        el('div', { className: 'theme-thumb__bar', style: `width:86%;background:${p.ink};opacity:0.85` }),
        el('div', { className: 'theme-thumb__bar', style: `width:62%;background:${p.muted};opacity:0.65` })),
      el('div', { className: 'theme-thumb__edit-row theme-thumb__edit-row--me', style: `border-left:3px solid ${p.humanInk};border-bottom:1px solid ${p.border}` },
        el('div', { className: 'theme-thumb__bar', style: `width:74%;background:${p.ink};opacity:0.85` })),
      el('div', { className: 'theme-thumb__edit-inp', style: `border-top:2px solid ${p.ink};background:${p.surface}` }))
  }

  if (id === 'soft-clay') {
    return el('div', { className: 'theme-thumb theme-thumb--clay', style: thumbStyle },
      el('div', { className: 'theme-thumb__clay-nav', style: `background:${p.subtle};border:1px solid ${p.border};border-bottom:3px solid ${p.borderStrong}` },
        el('div', { className: 'theme-thumb__bar', style: `width:76%;background:${p.ink};opacity:0.75` }),
        el('div', { className: 'theme-thumb__bar', style: `width:60%;background:${p.humanInk};opacity:0.9` })),
      el('div', { className: 'theme-thumb__clay-col' },
        el('div', { className: 'theme-thumb__clay-bub', style: `background:${p.surface};border:1px solid ${p.border};border-bottom:3px solid ${p.borderStrong}` },
          el('div', { className: 'theme-thumb__bar', style: `width:78%;background:${p.ink};opacity:0.78` })),
        el('div', { className: 'theme-thumb__clay-bub theme-thumb__clay-bub--me', style: `background:${p.humanBg};border:1px solid ${p.humanBorder};border-bottom:3px solid ${p.humanInk}` },
          el('div', { className: 'theme-thumb__bar', style: `width:68%;background:${p.humanInk};opacity:0.9` })),
        el('div', { className: 'theme-thumb__clay-inp', style: `background:${p.surface};border:1px solid ${p.borderStrong};border-bottom:3px solid ${p.borderStrong}` })))
  }

  if (id === 'high-contrast') {
    return el('div', { className: 'theme-thumb theme-thumb--hc', style: thumbStyle },
      el('div', { className: 'theme-thumb__nav', style: `background:${p.subtle};border:2px solid ${p.borderStrong};border-radius:3px` },
        el('div', { className: 'theme-thumb__bar', style: `width:80%;background:${p.ink}` }),
        el('div', { className: 'theme-thumb__bar', style: `width:70%;background:${p.humanBorder}` })),
      el('div', { className: 'theme-thumb__main' },
        el('div', { className: 'theme-thumb__bub', style: `background:${p.surface};border:2px solid ${p.borderStrong};border-radius:3px;padding:3px 4px` },
          el('div', { className: 'theme-thumb__bar', style: `width:82%;background:${p.ink}` })),
        el('div', { className: 'theme-thumb__bub theme-thumb__bub--me', style: `background:${p.humanBg};border:2px solid ${p.humanBorder};border-radius:3px;padding:3px 4px` },
          el('div', { className: 'theme-thumb__bar', style: `width:72%;background:${p.humanInk}` })),
        el('div', { className: 'theme-thumb__inp', style: `background:${p.surface};border:2px solid ${p.humanBorder};border-radius:3px` })))
  }

  if (id === 'warm-amber' || id === 'sumi-washi') {
    // i18n-ok: marks drawn on the theme thumbnails
    const mark = id === 'warm-amber' ? '书' : '墨'
    return el('div', { className: 'theme-thumb theme-thumb--book', style: thumbStyle },
      el('div', { className: 'theme-thumb__nav', style: `background:${p.subtle};border-right:1px solid ${p.border};border-radius:${p.radiusSm}` },
        el('span', { style: `font-family:${p.fontHeading};font-size:11px;font-weight:700;color:${p.humanInk};line-height:1.1` }, mark),
        el('div', { className: 'theme-thumb__bar', style: `width:80%;background:${p.muted};opacity:0.65` })),
      el('div', { className: 'theme-thumb__main' },
        el('div', { className: 'theme-thumb__bub', style: `background:${p.surface};border:1px solid ${p.border};border-left:3px solid ${p.borderStrong};border-radius:${p.radiusSm};padding:3px 5px` },
          el('div', { className: 'theme-thumb__bar', style: `width:80%;background:${p.ink};opacity:0.8` }),
          el('div', { className: 'theme-thumb__bar', style: `width:56%;background:${p.muted};opacity:0.55;margin-top:3px` })),
        el('div', { className: 'theme-thumb__bub theme-thumb__bub--me', style: `background:${p.humanBg};border:1px solid ${p.humanBorder};border-left:3px solid ${p.humanInk};border-radius:${p.radiusSm};padding:3px 5px` },
          el('div', { className: 'theme-thumb__bar', style: `width:70%;background:${p.humanInk};opacity:0.9` })),
        el('div', { className: 'theme-thumb__inp', style: `background:${p.surface};border:1px solid ${p.borderStrong};border-radius:${p.radiusSm}` })))
  }

  if (id === 'nordic-mist') {
    return el('div', { className: 'theme-thumb theme-thumb--nordic', style: thumbStyle },
      el('div', { className: 'theme-thumb__nav', style: `background:transparent;border:0` },
        el('div', { className: 'theme-thumb__bar', style: `width:78%;background:${p.humanInk}` }),
        el('div', { className: 'theme-thumb__bar', style: `width:62%;background:${p.muted};opacity:0.55` }),
        el('div', { className: 'theme-thumb__bar', style: `width:70%;background:${p.muted};opacity:0.4` })),
      el('div', { className: 'theme-thumb__main' },
        el('div', { className: 'theme-thumb__bub', style: `background:${p.surface};border:0;border-radius:${p.radiusMd};box-shadow:${p.shadow};padding:4px 5px` },
          el('div', { className: 'theme-thumb__bar', style: `width:80%;background:${p.ink};opacity:0.78` })),
        el('div', { className: 'theme-thumb__bub theme-thumb__bub--me', style: `background:${p.humanBg};border:0;border-radius:${p.radiusMd};box-shadow:${p.shadow};padding:4px 5px` },
          el('div', { className: 'theme-thumb__bar', style: `width:68%;background:${p.humanInk};opacity:0.9` })),
        el('div', { className: 'theme-thumb__inp', style: `background:${p.surface};border:0;border-radius:${p.radiusMd};box-shadow:${p.shadow}` })))
  }

  // paper-ink & midnight-slate (crisp baseline light / stepped dark)
  return el('div', { className: 'theme-thumb', style: thumbStyle },
    el('div', { className: 'theme-thumb__nav', style: `background:${p.subtle};border:1px solid ${p.border};border-radius:${p.radiusSm}` },
      el('span', { style: `font-size:8px;font-weight:700;color:${p.ink};line-height:1.1` }, t('settings.thumb_brand')),
      el('div', { className: 'theme-thumb__bar', style: `width:82%;background:${p.muted};opacity:0.55` }),
      el('div', { className: 'theme-thumb__bar', style: `width:64%;background:${p.humanInk};opacity:0.9` })),
    el('div', { className: 'theme-thumb__main' },
      el('div', { className: 'theme-thumb__bub', style: `background:${p.surface};border:1px solid ${p.border};border-top-color:${p.borderStrong};border-radius:${p.radiusMd};box-shadow:${p.shadow};padding:4px 5px` },
        el('div', { className: 'theme-thumb__bar', style: `width:80%;background:${p.ink};opacity:0.8` }),
        el('div', { className: 'theme-thumb__bar', style: `width:50%;background:${p.muted};opacity:0.5;margin-top:3px` })),
      el('div', { className: 'theme-thumb__bub theme-thumb__bub--me', style: `background:${p.humanBg};border:1px solid ${p.humanBorder};border-radius:${p.radiusMd};padding:4px 5px` },
        el('div', { className: 'theme-thumb__bar', style: `width:68%;background:${p.humanInk};opacity:0.9` })),
      el('div', { className: 'theme-thumb__inp', style: `background:${p.elevated};border:1px solid ${p.borderStrong};border-radius:${p.radiusSm}` })))
}

// ---- Custom & AI-authored theme workshop (Phase 4) ----

type EditorDraft = {
  mode: 'form' | 'json'
  id?: string
  name: string
  tagline: string
  baseThemeId: string
  themeMode: 'light' | 'dark'
  tokensText: string
  customCss: string
  script: string
  jsonText: string
  error: string
}
let themeEditor: EditorDraft | null = null

function openThemeEditor(existing?: CustomTheme | null, startMode: 'form' | 'json' = 'form') {
  if (existing) {
    themeEditor = {
      mode: 'form',
      id: existing.id,
      name: existing.name,
      tagline: existing.tagline,
      baseThemeId: existing.baseThemeId,
      themeMode: existing.mode,
      tokensText: Object.keys(existing.tokens).length ? JSON.stringify(existing.tokens, null, 2) : '{}',
      customCss: existing.customCss,
      script: existing.script,
      jsonText: JSON.stringify(exportThemePackage(existing.id), null, 2),
      error: '',
    }
  } else {
    const active = getActiveTheme()
    const baseId = listBuiltinThemes().some((b) => b.id === active.id) ? active.id : DEFAULT_LIGHT_THEME
    themeEditor = {
      mode: startMode,
      name: '',
      tagline: '',
      baseThemeId: baseId,
      themeMode: active.mode,
      tokensText: '{\n  "accent-human-ink": "#0f5132",\n  "radius-md": "14px"\n}',
      customCss: t('settings.css_hint'),
      script: '',
      jsonText: '',
      error: '',
    }
  }
  render()
}

function downloadThemeJson(id: string) {
  const pkg = exportThemePackage(id)
  if (!pkg) return
  const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  const safeName = pkg.name.replace(/[\\/:*?"<>|]/g, '-').trim() || 'theme'
  a.href = url
  a.download = `${safeName}.pivoom-theme.json`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  say(t('settings.theme_exported', { name: pkg.name }))
}

function applyCustomThemeById(id: string, name: string, hasScript = false) {
  updateThemePreference({ themeId: id, follow: 'manual' })
  settings = withCustom(loaded())
  saved()
  render()
  if (hasScript && !getThemePreference().allowThemeScripts) {
    say(t('settings.theme_applied_no_script', { name }), { duration: 5000 })
  } else {
    say(t('settings.theme_applied', { name }))
  }
}

function customThemesPanel(): HTMLElement {
  const customList = listCustomThemes()
  const activeId = getActiveThemeId()
  const canUndo = canRevertTheme()

  const importInput = el('input', {
    type: 'file',
    accept: '.json,.pivoom-theme.json,application/json',
    className: 'hidden',
    onchange: async (event: Event) => {
      const file = (event.target as HTMLInputElement).files?.[0]
      if (!file) return
      const text = await file.text()
      const res = importThemePackage(text, 'imported')
      if (!res.ok) { say(res.error, { duration: 4500 }); return }
      applyCustomThemeById(res.theme.id, res.theme.name, res.hasScript)
    },
  })

  const toolbar = el('div', { className: 'my-themes__bar' },
    button(t('settings.theme_ask'), () => askMemberToStyleTheme(buildAgentThemePrompt(getActiveTheme().name)), 'btn-primary', { data: { key: 'theme:ask-ai' }, title: t('settings.theme_ask_about') }),
    button(t('settings.theme_copy'), () => {
      const res = duplicateAsCustomTheme(activeId)
      if (!res.ok) return say(res.error)
      applyCustomThemeById(res.theme.id, res.theme.name)
      openThemeEditor(res.theme)
    }, 'btn-secondary', { data: { key: 'theme:fork' }, title: t('settings.theme_copy_about') }),
    button(t('settings.theme_new'), () => openThemeEditor(null, 'json'), 'btn-secondary', { data: { key: 'theme:new' }, title: t('settings.theme_new_about') }),
    button(t('settings.theme_import'), () => importInput.click(), 'btn-secondary', { data: { key: 'theme:import' }, title: t('settings.theme_import_about') }),
    button(t('settings.theme_revert'), () => {
      if (!revertPreviousTheme()) return
      settings = withCustom(loaded())
      saved()
      render()
      say(t('settings.theme_reverted', { name: getActiveTheme().name }))
    }, 'btn-secondary', { disabled: !canUndo, data: { key: 'theme:undo' }, title: canUndo ? t('settings.theme_revert_about') : t('settings.theme_revert_none') }),
    button(t('settings.theme_safe'), () => {
      enterSafeThemeMode()
      themeEditor = null
      settings = withCustom(loaded())
      saved()
      render()
      say(t('settings.theme_reset_done'), { duration: 4500 })
    }, 'desk-act', { data: { key: 'theme:safe-reset' }, title: t('settings.theme_safe_about') }),
    importInput)

  const cards = customList.length
    ? el('div', { className: 'my-theme-list' }, customList.map((item) => {
      const on = item.id === activeId
      const base = listBuiltinThemes().find((b) => b.id === item.baseThemeId) || listBuiltinThemes()[1]!
      const bg = item.tokens['bg-canvas'] || base.preview.canvas
      const surf = item.tokens['bg-surface'] || base.preview.surface
      const ink = item.tokens['accent-human-ink'] || base.preview.humanInk
      const tag = item.author === 'agent' ? t('settings.theme_tag_ai') : item.author === 'imported' ? t('settings.theme_tag_import') : t('settings.theme_tag_custom')
      return el('div', { className: 'my-theme-item' + (on ? ' is-on' : ''), data: { key: 'custom-theme:' + item.id } },
        el('button', { type: 'button', className: 'my-theme-item__pick', 'aria-pressed': String(on), onclick: () => applyCustomThemeById(item.id, item.name, Boolean(item.script)) },
          el('span', { className: 'my-theme-swatch', style: `background:${bg};border-color:${ink}` },
            el('span', { className: 'my-theme-swatch__a', style: `background:${surf}` }),
            el('span', { className: 'my-theme-swatch__b', style: `background:${ink}` })),
          el('span', { className: 'my-theme-item__meta' },
            el('strong', {}, item.name),
            el('span', { className: 'theme-card__tag' }, tag),
            item.script ? el('span', { className: 'set-chip set-chip--risk' }, t('settings.theme_has_script')) : null,
            item.tagline ? el('span', { className: 'my-theme-item__desc' }, item.tagline) : null)),
        el('div', { className: 'my-theme-item__acts' },
          button(t('settings.theme_edit'), () => openThemeEditor(item), 'desk-act', { lead: icon('pencil', 14), data: { key: 'edit:' + item.id } }),
          button(t('settings.theme_rename'), () => {
            const next = typeof window.prompt === 'function' ? window.prompt(t('settings.theme_rename_ask'), item.name) : null
            if (!next || next.trim() === item.name) return
            const res = renameCustomTheme(item.id, next)
            if (!res.ok) return say(res.error)
            if (activeId === item.id) refreshActiveTheme()
            render()
          }, 'desk-act', { data: { key: 'rename:' + item.id } }),
          button(t('settings.theme_duplicate'), () => {
            const res = duplicateAsCustomTheme(item.id)
            if (!res.ok) return say(res.error)
            render()
            say(t('settings.theme_duplicated', { name: res.theme.name }))
          }, 'desk-act', { lead: icon('copy', 14), data: { key: 'copy:' + item.id } }),
          button(t('settings.theme_export'), () => downloadThemeJson(item.id), 'desk-act', { data: { key: 'export:' + item.id } }),
          button(t('settings.theme_delete'), () => {
            deleteCustomTheme(item.id)
            if (themeEditor?.id === item.id) themeEditor = null
            if (activeId === item.id) {
              updateThemePreference({ themeId: DEFAULT_LIGHT_THEME, follow: 'manual' })
              settings = withCustom(loaded())
            }
            render()
            say(t('settings.theme_deleted', { name: item.name }))
          }, 'desk-act desk-act--danger', { lead: icon('trash', 14), data: { key: 'delete:' + item.id } })))
    }))
    : el('p', { className: 'my-themes__empty' }, t('settings.theme_empty'))

  let editorNode: Child = null
  if (themeEditor) {
    const ed = themeEditor
    const switchMode = (mode: 'form' | 'json') => { ed.mode = mode; ed.error = ''; render() }
    const submitForm = () => {
      let parsedTokens: Record<string, string> = {}
      const rawTok = ed.tokensText.trim()
      if (rawTok) {
        try {
          parsedTokens = JSON.parse(rawTok)
        } catch {
          ed.error = t('settings.theme_bad_json')
          render()
          return
        }
      }
      const res = saveCustomTheme({
        ...(ed.id ? { id: ed.id } : {}),
        name: ed.name || t('settings.theme_mine_default'),
        tagline: ed.tagline,
        baseThemeId: ed.baseThemeId,
        mode: ed.themeMode,
        author: ed.id ? (getCustomTheme(ed.id)?.author || 'user') : 'user',
        tokens: parsedTokens,
        customCss: ed.customCss,
        script: ed.script,
      })
      if (!res.ok) { ed.error = res.error; render(); return }
      themeEditor = null
      applyCustomThemeById(res.theme.id, res.theme.name, res.hasScript)
      refreshActiveTheme()
    }
    const submitJson = () => {
      const res = importThemePackage(ed.jsonText, 'agent')
      if (!res.ok) { ed.error = res.error; render(); return }
      themeEditor = null
      applyCustomThemeById(res.theme.id, res.theme.name, res.hasScript)
    }

    editorNode = el('div', { className: 'my-theme-editor', data: { key: 'theme-editor' } },
      el('div', { className: 'my-theme-editor__head' },
        el('strong', {}, ed.id ? t('settings.theme_editing', { name: ed.name }) : t('settings.theme_creating')),
        el('div', { className: 'theme-seg' },
          el('button', { type: 'button', 'aria-pressed': String(ed.mode === 'form'), onclick: () => switchMode('form') }, t('settings.theme_tab_visual')),
          el('button', { type: 'button', 'aria-pressed': String(ed.mode === 'json'), onclick: () => switchMode('json') }, t('settings.theme_tab_json'))),
        button(t('settings.theme_close'), () => { themeEditor = null; render() }, 'desk-act')),
      ed.mode === 'json'
        ? el('div', { className: 'my-theme-editor__body' },
          el('p', { className: 'desk-note' }, t('settings.theme_json_about')),
          el('textarea', { className: 'desk-field my-theme-code', rows: 8, placeholder: t('settings.theme_json_sample'), value: ed.jsonText, oninput: (e: Event) => { ed.jsonText = valueOf(e) } }),
          ed.error ? el('p', { className: 'desk-problem', role: 'alert' }, ed.error) : null,
          el('div', { className: 'desk-row' }, button(t('settings.theme_check'), submitJson, 'btn-primary', { data: { key: 'theme:apply-json' } })))
        : el('div', { className: 'my-theme-editor__body' },
          el('div', { className: 'my-theme-editor__grid' },
            el('label', {}, t('settings.theme_name'), el('input', { className: 'desk-field', maxLength: 40, placeholder: t('settings.theme_name_hint'), value: ed.name, oninput: (e: Event) => { ed.name = valueOf(e) } })),
            el('label', {}, t('settings.theme_line'), el('input', { className: 'desk-field', maxLength: 120, placeholder: t('settings.theme_line_hint'), value: ed.tagline, oninput: (e: Event) => { ed.tagline = valueOf(e) } })),
            el('label', {}, t('settings.theme_base'), el('select', { className: 'desk-field', onchange: (e: Event) => { ed.baseThemeId = valueOf(e) } }, listBuiltinThemes().map((b) => el('option', { value: b.id, selected: b.id === ed.baseThemeId }, b.name)))),
            el('label', {}, t('settings.theme_mode'), el('select', { className: 'desk-field', onchange: (e: Event) => { ed.themeMode = valueOf(e) === 'dark' ? 'dark' : 'light' } }, el('option', { value: 'light', selected: ed.themeMode === 'light' }, t('settings.theme_mode_light')), el('option', { value: 'dark', selected: ed.themeMode === 'dark' }, t('settings.theme_mode_dark'))))),
          el('label', { className: 'my-theme-field' }, t('settings.theme_tokens'),
            el('textarea', { className: 'desk-field my-theme-code', rows: 4, value: ed.tokensText, oninput: (e: Event) => { ed.tokensText = valueOf(e) } })),
          el('label', { className: 'my-theme-field' }, t('settings.theme_css'),
            el('textarea', { className: 'desk-field my-theme-code', rows: 5, value: ed.customCss, oninput: (e: Event) => { ed.customCss = valueOf(e) } })),
          el('label', { className: 'my-theme-field' }, t('settings.theme_script'),
            el('textarea', { className: 'desk-field my-theme-code', rows: 3, placeholder: t('settings.theme_script_hint'), value: ed.script, oninput: (e: Event) => { ed.script = valueOf(e) } })),
          ed.error ? el('p', { className: 'desk-problem', role: 'alert' }, ed.error) : null,
          el('div', { className: 'desk-row' },
            button(t('settings.theme_save'), submitForm, 'btn-primary', { data: { key: 'theme:save-form' } }),
            button(t('settings.cancel'), () => { themeEditor = null; render() }, 'btn-secondary'))))
  }

  return el('div', { className: 'my-themes', data: { setting: 'appearance.custom_themes' } },
    el('div', { className: 'my-themes__head' },
      el('div', { className: 'my-themes__head-title' },
        el('strong', {}, t('settings.theme_mine', { count: customList.length })),
        infoTip(t('settings.theme_mine_about'), t('settings.theme_mine', { count: customList.length })))),
    toolbar,
    cards,
    editorNode)
}

function avatarPacksPanel(): HTMLElement {
  const packs = listAvatarPacks()
  const packInput = createAvatarPackFileInput({
    say,
    onImported: () => render(),
  })
  const rows = packs.length
    ? el('div', { className: 'avpack-list' }, packs.map((pack) =>
      el('div', { className: 'avpack-item', data: { key: 'avatar-pack:' + pack.id } },
        el('div', { className: 'avpack-item__thumbs' },
          pack.items.slice(0, 4).map((item) =>
            el('img', { className: 'avpack-item__thumb', src: item.img, alt: '', title: item.label, draggable: false }),
          )),
        el('div', { className: 'avpack-item__meta' },
          el('div', { className: 'avpack-item__title' },
            el('strong', {}, pack.name),
            el('span', { className: 'desk-looks__badge' }, t('settings.theme_tag_import')),
            el('span', { className: 'desk-note' }, t('settings.pack_count', { count: pack.items.length }))),
          el('div', { className: 'avpack-item__sub' },
            [pack.author ? t('settings.pack_author', { author: pack.author }) : '', pack.license ? t('settings.pack_license', { license: pack.license }) : ''].filter(Boolean).join(' · ') || t('settings.pack_local')),
          pack.notice ? el('div', { className: 'avpack-item__notice' }, pack.notice) : null),
        iconButton('trash', t('settings.pack_delete', { name: pack.name }), async () => {
          const res = await deleteAvatarPack(pack.id)
          if (!res.ok) return say(res.error)
          render()
          say(t('settings.pack_deleted', { name: res.removedName }))
        }, 'desk-icon avpack-item__del', { data: { key: 'avatar-pack:delete:' + pack.id } }))))
    : el('p', { className: 'desk-note' }, t('settings.pack_empty'))

  return el('div', { className: 'my-themes avpack-panel', data: { setting: 'appearance.avatar_packs' } },
    el('div', { className: 'my-themes__head avpack-panel__head' },
      el('div', { className: 'my-themes__head-title' },
        el('strong', {}, t('settings.packs', { count: packs.length })),
        infoTip(t('settings.packs_about'), t('settings.packs', { count: packs.length }))),
      iconButton('importPack', t('settings.pack_import'), () => packInput.click(), 'desk-icon avpack-panel__import', { data: { key: 'settings:import-avatar-pack' } }),
      packInput),
    rows)
}

function themePickerGrid() {
  const active = getActiveThemeId()
  return el('div', { className: 'theme-picker-wrap' },
    el('div', { className: 'theme-grid', role: 'group', 'aria-label': t('settings.theme_choose') }, listBuiltinThemes().map((item) => {
      const on = item.id === active
      const pick = () => {
        updateThemePreference({ themeId: item.id, follow: 'manual' })
        settings = withCustom(loaded())
        saved()
        render()
      }
      return el('button', {
        type: 'button',
        className: 'theme-card',
        'aria-pressed': String(on),
        data: { key: 'theme:' + item.id },
        title: t('settings.theme_label', { name: item.name, tagline: item.tagline }),
        onclick: pick,
      },
        renderThemeThumb(item),
        el('div', { className: 'theme-card__info' },
          el('div', { className: 'theme-card__head' }, el('strong', {}, item.name), el('span', { className: 'theme-card__tag' }, item.tag)),
          el('span', { className: 'theme-card__desc' }, item.tagline)))
    })))
}

function foldBlock(key: string, settingId: string, label: string, body: () => Child): Child {
  const open = state.open.has(key)
  const toggle = () => { if (open) state.open.delete(key); else state.open.add(key); render() }
  return el('div', { className: 'set-fold-block' + (state.flash === settingId ? ' desk-flash' : ''), data: { setting: settingId } },
    el('button', { type: 'button', className: 'set-fold', 'aria-expanded': String(open), data: { key }, onclick: toggle },
      el('span', { className: 'set-fold__mark', 'aria-hidden': 'true' }, icon('chevronRight')), label),
    open ? el('div', { className: 'set-fold-block__body' }, body()) : null)
}

async function openDataDir() {
  if (desktopHost?.shell === 'demo') return say(t('settings.open_folder_demo'))
  if (!desktopHost?.openDataFolder) return
  const res = await desktopHost.openDataFolder()
  if (!res?.ok) say(t('settings.open_folder_failed', { why: errorText(res?.error) }))
}

const PLACE_WHY = ['at_work', 'same_location', 'inside_each_other', 'system_directory', 'inside_install', 'network', 'not_empty', 'not_writable', 'not_enough_space', 'unsupported_link', 'move_pending']
const placeWhy = (code: string) => {
  const one = code.startsWith('network') || code === 'drive_type_unknown' ? 'network' : code
  return t('settings.place_why.' + (PLACE_WHY.includes(one) ? one : 'other'))
}
async function movePlace(usual: boolean) {
  const result = await desktopHost.dataPlace!.move(usual)
  if (!result.ok && result.error !== 'cancelled') say(placeWhy(result.error))
  await readPlace(); render()
}
const dropPlace = async () => { await desktopHost.dataPlace!.drop(); await readPlace(); render() }

// The readable folders are kept apart from the records: a move copies them at once, the old one goes to the recycle bin.
async function moveArchive(usual: boolean) {
  archiveBusy = true; render()
  const result = await desktopHost.archive!.move(usual)
  archiveBusy = false
  if (!result.ok) { if (result.error !== 'cancelled') say(placeWhy(result.error)) } else say(t('settings.archive_moved'))
  await readPlace(); render()
}
async function openArchive() {
  const result = await desktopHost.archive!.open()
  if (!result.ok) say(t(result.error === 'not_found' ? 'settings.archive_none' : 'board.folder.why.other'))
}
function archiveRow() {
  const at = archiveAt
  if (!at) return null
  const row = valueRow('data.archive', t('settings.archive'), t('settings.archive_about'), at.dir)
  row.classList.add('set-row--place')
  const set = (key: string, label: string, sign: 'folder' | 'pencil' | 'undo', run: () => unknown) => button(label, () => void run(), 'btn-secondary', { lead: icon(sign, 14), disabled: archiveBusy, data: { key } })
  row.querySelector('.set-row__control')?.append(set('archive-open', t('settings.open_folder'), 'folder', openArchive), set('archive-change', t('settings.place_change'), 'pencil', () => moveArchive(false)),
    ...(at.usual ? [] : [set('archive-usual', t('settings.place_usual'), 'undo', () => moveArchive(true))]))
  row.append(el('div', { className: 'set-row__foot', role: 'status' }, el('span', {}, archiveBusy ? t('settings.archive_moving') : at.left ? t('settings.archive_left', { path: at.left }) : t('settings.archive_seen'))))
  return row
}

function dataLocationRow(location: string) {
  const at = dataPlace
  const row = valueRow('data.location', t('settings.data_place'), t('settings.data_place_about'), at?.root ?? location)
  row.classList.add('set-row--place')
  if (desktopHost?.openDataFolder) {
    row.querySelector('.set-row__control')?.append(button(t('settings.open_folder'), () => void openDataDir(), 'btn-secondary', { lead: icon('folder', 14), data: { key: 'open-data-folder' } }))
  }
  if (!at) return row
  const say1 = (text: string, ...acts: Child[]) => row.append(el('div', { className: 'set-row__foot', role: 'status' }, el('span', {}, text), ...acts))
  if (at.pending) {
    say1(t('settings.place_pending', { path: at.pending }),
      button(t('settings.place_restart'), () => void desktopHost.dataPlace!.restart(), 'btn-secondary', { lead: icon('refresh', 14), data: { key: 'place-restart' } }),
      button(t('settings.place_drop'), () => void dropPlace(), 'btn-secondary', { lead: icon('undo', 14), data: { key: 'place-drop' } }))
    return row
  }
  const acts = row.querySelector('.set-row__control')
  acts?.append(button(t('settings.place_change'), () => void movePlace(false), 'btn-secondary', { lead: icon('pencil', 14), disabled: Boolean(at.left), data: { key: 'place-change' } }))
  if (!at.usual) acts?.append(button(t('settings.place_usual'), () => void movePlace(true), 'btn-secondary', { lead: icon('undo', 14), disabled: Boolean(at.left), data: { key: 'place-usual' } }))
  if (at.failed) say1(t('settings.place_failed', { why: placeWhy(at.failed) }), button(t('settings.place_seen'), () => void dropPlace(), 'btn-secondary', { lead: icon('check', 14), data: { key: 'place-seen' } }))
  if (at.left) say1(t('settings.place_left', { path: at.left }))
  return row
}

function riskOverviewSection(): Child[] {
  const on = risksOn()
  if (!on.length) {
    return [el('div', { className: 'set-banner' + (state.flash === 'section:risk' ? ' desk-flash' : ''), data: { setting: 'section:risk' } }, icon('shield'), t('settings.risk_all_off'))]
  }
  // Read-only summary: each open risky item jumps to its single real switch (or member panel) instead of drawing a duplicate switch.
  const rows: Row[] = on.map((item) => ({
    id: 'risk-jump:' + item.id,
    category: 'safety',
    section: t('settings.risk_summary_title'),
    title: item.title,
    about: item.about,
    keywords: item.keywords,
    risk: true,
    on: true,
    label: t('settings.go_change'),
    run: item.run ? item.run : () => goTo({ focus: item.id }),
  }))
  return [
    el('div', { className: 'set-banner set-banner--warn' + (state.flash === 'section:risk' ? ' desk-flash' : ''), data: { setting: 'section:risk' } }, icon('shield'), t('settings.risks_on', { count: on.length })),
    card(t('settings.risk_summary_title'), rows, { aside: t('settings.risk_summary_about'), foldKey: 'risk' }),
  ]
}

const PAGES: Record<CategoryId, () => Child[]> = {
  general: () => {
    const followOn = valueAt(loaded().settings, ['appearance', 'follow']) === 'system'
    return bySection(kept().filter((entry) => entry.category === 'general')).map(([title, entries]) => {
      if (title !== t('settings.looks')) return card(title, entries)
      // Hide light/dark paired pickers unless 「跟随系统深浅色」 is set to 「跟随系统深浅」; unfold them when active.
      const visible = entries
        .filter((entry) => followOn || (entry.id !== 'appearance.light_theme' && entry.id !== 'appearance.dark_theme'))
        .map((entry) => (followOn && (entry.id === 'appearance.light_theme' || entry.id === 'appearance.dark_theme') ? { ...entry, folded: false } : entry))
      const extras: Child[] = [
        foldBlock('fold:custom-themes', 'appearance.custom_themes', t('settings.theme_workshop_fold', { count: listCustomThemes().length }), customThemesPanel),
        foldBlock('fold:avatar-packs', 'appearance.avatar_packs', t('settings.packs_fold', { count: listAvatarPacks().length }), avatarPacksPanel),
      ]
      return card(title, visible, { aside: t('settings.looks_card_about'), extra: extras, wideTheme: true })
    })
  },
  notify: () => [
    ...sectionsOf('notify'),
    card(t('settings.section_keys'), shortcuts(), { aside: t('settings.keys_fixed'), sectionId: 'section:keys' }),
  ],
  platforms: () => {
    const roster = ui.roster as unknown as Member[]
    const platforms = [...new Set(roster.map((who) => who.platform).filter((name): name is string => Boolean(name)).map(platformName))]
    const summary = note(roster.length ? t('settings.connected_summary', { count: roster.length, platforms: platforms.join(' · ') }) : t('settings.connected_none'))
    return [
      loaded().linksLoading ? el('section', { className: 'set-card' }, note(t('settings.links_looking'))) : links().length ? card(t('settings.links'), links(), { aside: t('settings.links_about') }) : null,
      ...sectionsOf('platforms'),
      card(t('settings.section_connect'), [CONNECT], { head: el('div', { className: 'set-card__note' }, summary) }),
    ]
  },
  members: () => {
    const memberSections = bySection(kept().filter((entry) => entry.category === 'members'))
    const sessionCard = memberSections.map(([title, entries], index) =>
      card(title, entries, { aside: title === t('settings.own_talk') ? t('settings.members_all') : '', sectionId: index === 0 ? 'section:sessions' : '' }),
    )
    return [
      ui.roster.length ? card(t('settings.members_card'), [], { aside: t('settings.members_card_about'), head: rosterStrip(), sectionId: 'section:members' }) : null,
      ...sessionCard,
    ]
  },
  safety: () => {
    const data = loaded().data, translator = loaded().translator
    const version = desktopHost?.appVersion
    const memRows = [
      ...kept().filter((entry) => entry.id === 'memory.share_direct'),
      ...(has('listMemories') ? [MEMORY] : []),
    ]
    const dataCard = data || version
      ? el('section', { className: 'set-card' + (state.flash === 'section:data' ? ' desk-flash' : ''), data: { setting: 'section:data' } },
        el('header', { className: 'set-card__head' }, el('h3', {}, t('settings.data_about_section'))),
        data ? dataLocationRow(data.location) : null,
        archiveRow(),
        data ? valueRow('data.size', t('settings.space_used'), '', megabytes(data.bytes)) : null,
        data?.process ? processRow(data.process) : null,
        translator ? translatorRow(translator) : null,
        version ? valueRow('data.version', t('settings.version'), '', `v${version}`) : null)
      : null
    return [
      ...riskOverviewSection(),
      memRows.length ? card(t('settings.memory_sync_section'), memRows, { sectionId: 'section:memory' }) : null,
      dataCard,
    ]
  },
}
// A page with nothing on it is left out of the directory: nothing to set there yet.
function pageHas(id: CategoryId) {
  if (id === 'general' || id === 'notify' || id === 'platforms' || id === 'safety') return true
  if (id === 'members' && ui.roster.length > 0) return true
  return kept().some((entry) => entry.category === id)
}

// ---- directory, search, 「只看改过的」 ----

function directory() {
  const changes = changedEntries()
  const on = risksOn().length
  const items: Child[] = []
  for (const entry of CATEGORIES.filter((each) => pageHas(each.id))) {
    if (entry.group) items.push(el('li', { className: 'set-nav__group' }, entry.group))
    const dot = entry.id !== 'safety' && changes.some((each) => each.category === entry.id)
    const current = !state.query && !state.changedOnly && state.page === entry.id
    items.push(el('li', {}, el('button', { type: 'button', className: 'set-nav__item', 'aria-current': current ? 'page' : null, data: { key: 'page:' + entry.id }, onclick: () => goTo({ page: entry.id }) },
      el('span', { className: 'set-nav__icon', 'aria-hidden': 'true' }, icon(entry.icon)), el('span', { className: 'set-nav__label' }, entry.title),
      entry.id === 'safety' && on ? el('span', { className: 'set-nav__count', title: t('settings.nav_risks', { count: on }) }, String(on)) : dot ? el('span', { className: 'set-nav__dot', title: t('settings.nav_changed') }) : null,
      el('span', { className: 'set-nav__go', 'aria-hidden': 'true' }, icon('chevronRight')))))
  }
  return el('nav', { className: 'set-nav', 'aria-label': t('settings.nav') }, el('ul', {}, items))
}

const heading = (title: string, about: string) => el('header', { className: 'set-page__head' }, el('h2', {}, title), about ? el('p', {}, about) : null)
const list = (rows: HTMLElement[]) => (rows.length ? el('section', { className: 'set-card' }, rows) : null)

function results(): Child[] {
  if (state.changedOnly && !state.query) {
    const changes = changedEntries()
    return [heading(t('settings.stat_changed'), changes.length ? t('settings.changed_total', { count: changes.length }) : t('settings.changed_none')), list(changes.map((entry) => settingRow({ ...entry, folded: false }, { where: true })))]
  }
  let found = searchSettings(state.query, everything())
  if (state.changedOnly) found = found.filter(({ entry }) => changed(entry))
  const rows = found.map(({ entry, hit }) => settingRow({ ...entry, folded: false }, { hit, where: true }))
  return [heading(t('settings.search_title', { query: state.query }), found.length ? t('settings.search_found', { count: found.length }) : t('settings.search_none')), list(rows)]
}

function setChangedOnly(on: boolean) {
  state.changedOnly = on
  document.getElementById('set-changed')?.setAttribute('aria-pressed', String(on))
  render()
}
const searchBox = () => document.getElementById('set-search') as HTMLInputElement | null

/** Opens a page, and with focus the one setting there: unfolded, brought into view and lit up for a moment. */
export function goTo({ page, focus }: Where = {}) {
  if (!settings || 'error' in settings) { pending = { page, focus }; return }
  if (focus?.startsWith('page:')) { page = focus.slice(5); focus = undefined }
  if (focus?.startsWith('link:') && loaded().linksLoading) { afterLinks = focus; page = 'platforms'; focus = undefined }
  const resolved = resolveLegacyPage(page)
  const entry = focus ? everything().find((each) => each.id === focus) : undefined
  const target = (entry?.category || resolved?.page) as CategoryId | undefined
  if (!focus && resolved?.focus) focus = resolved.focus
  if (target && categoryOf(target)) state.page = target
  state.step = 'page'
  state.query = ''
  const search = searchBox()
  if (search) search.value = ''
  state.changedOnly = false
  document.getElementById('set-changed')?.setAttribute('aria-pressed', 'false')
  if (entry?.folded) state.open.add(foldKeyOf(entry))
  if (focus === 'appearance.custom_themes') state.open.add('fold:custom-themes')
  if (focus === 'appearance.avatar_packs') state.open.add('fold:avatar-packs')
  state.flash = focus || ''
  render()
  document.querySelector('.set-page')?.scrollTo({ top: 0 })
  if (!focus) return
  requestAnimationFrame(() => document.querySelector(`[data-setting="${CSS.escape(focus!)}"]`)?.scrollIntoView({ block: 'center', behavior: motion.reduced() ? 'auto' : 'smooth' }))
  setTimeout(() => { if (state.flash === focus) state.flash = '' }, 1400)
}

// ---- the page ----

export const settingsView = {
  note: t('settings.note'),
  /** Each time the page opens: the core's settings read again, the search emptied, a deep link followed. */
  opened(where?: Where) {
    // Keep warm settings snapshot on Frame 0 while silently refreshing from core to eliminate blank loading flashes.
    settings = lastSettings ? withCustom(lastSettings) : null
    unsaved = null
    state.query = ''
    state.changedOnly = false
    state.flash = ''
    state.step = where?.page || where?.focus ? 'page' : 'list'
    const search = searchBox()
    if (search) search.value = ''
    document.getElementById('set-changed')?.setAttribute('aria-pressed', 'false')
    pending = where || null
    afterLinks = null
    if (settings) loadSettings()
  },
  draw: (): Child[] => {
    if (!settings) { loadSettings(); return [el('div', { className: 'set-page' }, note(t('settings.reading')))] }
    if ('error' in settings) return [el('div', { className: 'set-page' }, note(settings.error), button(t('settings.retry'), () => { settings = null; loadSettings() }))]
    if (pending) { const where = pending; pending = null; queueMicrotask(() => goTo(where)) }
    if (!pageHas(state.page)) state.page = 'general'
    const offline = ui.core.status !== 'ready'
    const changes = changedEntries().length
    document.querySelector('#set-changed .set-pill__count')?.replaceChildren(changes ? String(changes) : '')
    const searching = Boolean(state.query) || state.changedOnly
    const category = categoryOf(state.page) || CATEGORIES[0]
    const content = searching ? results() : [heading(category.title, CATEGORY_ABOUT[category.id]), ...PAGES[category.id]()]
    const page = el('div', { className: 'set-page' },
      el('button', { type: 'button', className: 'set-up desk-act', onclick: () => { state.step = 'list'; render() } }, icon('chevronLeft'), t('settings.title')),
      offline ? note(t('settings.core_down')) : null,
      ...content)
    if (offline) page.querySelectorAll<HTMLInputElement>('input, select, .set-row button').forEach((field) => { field.disabled = true })
    return [el('div', { className: 'set-layout', data: { step: searching ? 'page' : state.step } }, directory(), page)]
  },
  /** Esc first empties the search, then leaves 「只看改过的」; only then does it close the page. */
  onEscape() {
    const search = searchBox()
    if (search?.value) { search.value = ''; state.query = ''; render(); search.focus(); return true }
    if (state.changedOnly) { setChangedOnly(false); return true }
    return false
  },
  /** Wires the head that stays in place: the search and 「只看改过的」. */
  mount() {
    document.getElementById('set-search-icon')?.replaceChildren(icon('search'))
    const search = searchBox()
    search?.addEventListener('input', () => { state.query = search.value.trim(); state.step = 'page'; render() })
    document.getElementById('set-changed')?.addEventListener('click', () => { state.step = 'page'; setChangedOnly(!state.changedOnly) })
  },
  focusSearch() { searchBox()?.focus({ preventScroll: true }) },
  goTo,
}

/** Settings that match, for quick jump (Ctrl+K): the same ones the settings page has, said with the section they are in. */
export function findSettings(query: string) {
  if (!settings || 'error' in settings) settings = lastSettings
  if (!settings) void warmSettings()
  const pool: Row[] = [
    ...(settings ? kept() : []),
    ...shortcuts(),
    themeWorkshopRow(),
    avatarPacksRow(),
    ...(ui.roster.length ? [MODELS_GUIDE] : []),
    { id: 'page:platforms', category: 'platforms', section: t('settings.links'), title: t('settings.links'), about: '', keywords: words(t('settings.link_search_words')) },
    DATA_WORDS,
    ARCHIVE_WORDS,
    PROCESS_WORDS,
    ...(desktopHost?.appVersion ? [VERSION_WORDS] : []),
  ]
  return searchSettings(query, pool).map(({ entry }) => ({ id: entry.id, title: entry.title, meta: t('settings.crumb', { page: entry.section || categoryOf(entry.category)?.title || '' }) }))
}
