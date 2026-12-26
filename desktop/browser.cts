// Pivoom's own browser, with tabs. The user has theirs, every member has one of its own, and each page of messages that is
// watched has one. The user sees them all and can take over any of them; one member works at a time.
// Members read, follow links, scroll, and write plain messages to people on a list. There is no way here to press
// anything else, type anywhere else, upload or run a script, so buying, paying and changing an account are not
// forbidden but absent. Signing in and proving to be human are always the user's.
// What a person signed in to stays in the app's own data and is there again after a restart.
'use strict'

import type { BrowserWindow, Cookie, WebContents, WebContentsView as View } from 'electron'
import type { BrowserState, BrowserTab } from '../shared/index.mts'
import type { Asked, BrowserPageModule, Row } from './browser-page.cts'

const { WebContentsView, session: sessions } = require('electron') as typeof import('electron')
const fs = require('node:fs') as typeof import('node:fs')
const path = require('node:path') as typeof import('node:path')
const { randomUUID } = require('node:crypto') as typeof import('node:crypto')
const { asked } = require('./browser-page.cts') as BrowserPageModule

export interface Site { origin: string; paths: string[] }
/** Somebody members may write to, on the site it was found on. */
export interface Person { site: string; name: string; url?: string }
export interface By { member_id: string; name: string; space_id: string }
interface News { site: string; name: string | null; text: string; at: number; told: number; times: number }
interface Sent { site: string; to: string; by: string; text: string; at: number; state: 'about_to' | 'sent' | 'unsure' }
/** A page of messages watched for a member. base is who was there from the start: the user's own conversations. */
interface Mail { url: string; member_id: string; name: string; space_id: string; base: string[] | null; seen: Record<string, { text: string; badge: number }> }
interface Watching { mail: Mail; beat: number; opened: number; trouble: string | null; missing: number; failing: number }
interface Page {
  id: string
  /** Made when the page is needed: tabs from before a restart stand there without costing anything. */
  view: View | null
  url: string
  title: string
  icon: string | null
  failed: string | null
  /** The user was on it: until then nobody else touches it. */
  until: number
  owner: { member_id: string; name: string } | null
  halted: { kind: Stop; touched: boolean; at: number } | null
  talking: Person | null
  links: string[]
  watching: Watching | null
}
interface Kept { sites: Site[]; people: Person[]; mails: Mail[]; tabs: { url: string; title: string; owner: Page['owner'] }[]; shown: number; news: News[]; sent: Sent[] }
type Result = Record<string, unknown>
type Stop = 'login' | 'human_check'

const TEXT_MAX = 6000
const DAY = 86_400_000
const PARTITION = 'persist:browser'
const PREFERENCES = { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false }
const VERBS = ['open', 'read', 'links', 'go', 'scroll', 'back', 'shot', 'chat', 'say', 'news', 'watch', 'tabs', 'release']
const WATCHES = 6
// Ways to be reached elsewhere, money and passwords are the user's to give.
const NOT_SAID = /微信|威信|\bvx\b|\bQQ\b|加我|银行卡|转账|密码|验证码|\d{11,}|password|bank account|wire transfer/i
const BLANK = 'about:blank'
const originOf = (url: string) => { try { return new URL(url).origin } catch { return '' } }
const hostOf = (url: string) => { try { return new URL(url).host } catch { return '' } }
const isWeb = (url: string) => /^https?:/i.test(url)
const pause = (ms: number) => new Promise<void>((done) => setTimeout(done, ms))
const within = <T,>(work: Promise<T>, ms: number, otherwise: T) => Promise.race([work, pause(ms).then(() => otherwise)])

/** Whether members may open this address. '*' is the whole site, '/' only its first page, anything else a page and those below. */
function allowed(url: string, sites: Site[]): boolean {
  let to: URL
  try { to = new URL(url) } catch { return false }
  if (to.username || to.password) return false
  const site = sites.find((one) => one.origin === to.origin)
  return Boolean(site?.paths.some((one) => one === '*' || to.pathname === one || (one !== '/' && to.pathname.startsWith(one + '/'))))
}

/** What the user typed into the address line: an address, or words to look for. */
function addressOf(typed: string): string | null {
  const text = typed.trim()
  if (!text) return null
  if (/^https?:\/\//i.test(text)) { try { return new URL(text).href } catch { return null } }
  if (/^[a-z][a-z\d+.-]*:(?!\d)/i.test(text)) return null
  if (!/\s/.test(text) && /^(localhost|[^/?#\s]+\.[^/?#\s.]{2,}|\d+(\.\d+){3})(:\d+)?([/?#].*)?$/i.test(text)) {
    try { return new URL((/^(localhost|127\.|192\.168\.|10\.)/.test(text) ? 'http://' : 'https://') + text).href } catch { return null }
  }
  return 'https://www.bing.com/search?q=' + encodeURIComponent(text)
}

export interface Deps {
  window(): BrowserWindow | null
  dir: string
  /** The page's toolbar follows this. */
  changed(state: BrowserState): void
  /** Posts Pivoom's own words to one member; false when the core cannot take them now. */
  wake(to: { member_id: string; space_id: string }, items: { name: string | null; text: string; site: string }[]): Promise<boolean>
  /** A key pressed in a web page asks for something in Pivoom's own window: the address line, or looking for a word. */
  want?(what: 'address' | 'find'): void
  /** The usual cut, copy and paste on a right click. */
  menu?(contents: WebContents, open: (url: string) => void): void
  timing?: Partial<typeof TIMING>
}
const TIMING = { hold: 120_000, user: 120_000, tick: 3_000, quiet: 120_000, again: 600_000, retell: 600_000, settle: 700, chat: 2_500, gap: 5_000, run: 100_000 }

class Browser {
  #deps: Deps
  #time: typeof TIMING
  #kept: Kept
  /** In the order they stand; pages of messages come first. */
  #pages: Page[] = []
  #shown: Page | null = null
  #closedTabs: { url: string; title: string }[] = []
  #rect: { x: number; y: number; width: number; height: number } | null = null
  #holder: { member_id: string; name: string; until: number } | null = null
  #active: { member_id: string; name: string; cut: boolean; page: Page | null } | null = null
  #found: { text: string; at: number; of: number } | null = null
  #lastSent = 0
  #looking = false
  #timer: ReturnType<typeof setInterval>
  #closed = false

  constructor(deps: Deps) {
    this.#deps = deps
    this.#time = { ...TIMING, ...deps.timing }
    fs.mkdirSync(deps.dir, { recursive: true })
    this.#kept = { sites: [], people: [], mails: [], tabs: [], shown: 0, news: [], sent: [], ...this.#read() }
    for (const mail of this.#kept.mails) this.#pages.push(this.#blank({ url: mail.url, owner: { member_id: mail.member_id, name: mail.name }, watching: { mail, beat: 0, opened: 0, trouble: null, missing: 0, failing: 0 } }))
    for (const { url, title, owner } of this.#kept.tabs) this.#pages.push(this.#blank({ url, title, owner: owner ?? null }))
    this.#shown = this.#pages[this.#kept.shown] ?? this.#pages.find((one) => !one.owner) ?? null
    this.#prepare()
    this.#timer = setInterval(() => { void this.#tick() }, this.#time.tick)
  }

  get #file() { return path.join(this.#deps.dir, 'browser.json') }
  #read(): Partial<Kept> { try { return JSON.parse(fs.readFileSync(this.#file, 'utf8')) } catch { return {} } }
  #save() {
    this.#kept.tabs = this.#pages.filter((one) => !one.watching && isWeb(one.url)).map(({ url, title, owner }) => ({ url, title, owner }))
    this.#kept.mails = this.#pages.flatMap((one) => (one.watching ? [one.watching.mail] : []))
    this.#kept.shown = this.#pages.filter((one) => one.watching || isWeb(one.url)).findIndex((one) => one === this.#shown)
    fs.writeFileSync(this.#file + '.tmp', JSON.stringify(this.#kept, null, 1), 'utf8')
    fs.renameSync(this.#file + '.tmp', this.#file)
  }
  #saving: ReturnType<typeof setTimeout> | null = null
  #saveSoon() { this.#saving ??= setTimeout(() => { this.#saving = null; if (!this.#closed) this.#save() }, 400) }

  #prepare() {
    const session = sessions.fromPartition(PARTITION)
    // A page may put what a button copies on the clipboard. Camera, microphone, place, notices and the rest: no.
    session.setPermissionRequestHandler((_contents, permission, answer) => answer(permission === 'clipboard-sanitized-write'))
    session.setPermissionCheckHandler((_contents, permission) => permission === 'clipboard-sanitized-write')
    // Only what the user is just fetching; the system then asks where to put it. Members fetch nothing.
    session.on('will-download', (event, _item, contents) => { const page = this.#of(contents); if (!page || page.until < Date.now()) event.preventDefault() })
    // Some sites sign out a browser that names an unknown app. What it is built on stays named.
    session.setUserAgent(session.getUserAgent().replace(/ pivoom[\w-]*\/\S+/i, ''))
    // A sign-in a site marked "until the browser closes" would be gone after every restart of Pivoom: keep it as well.
    session.cookies.on('changed', (_event, cookie, _cause, removed) => { if (!removed && cookie.session) void this.#keepCookie(cookie) })
  }
  async #keepCookie(cookie: Cookie) {
    const { name, value, domain = '', path: at = '/', secure, httpOnly, sameSite, hostOnly } = cookie
    const session = sessions.fromPartition(PARTITION)
    await session.cookies.set({ url: `http${secure ? 's' : ''}://${domain.replace(/^\./, '')}${at}`, name, value, path: at, sameSite,
      ...(secure ? { secure } : {}), ...(httpOnly ? { httpOnly } : {}), ...(hostOnly ? {} : { domain }), expirationDate: Date.now() / 1000 + 30 * 86_400 }).catch(() => {})
    await session.cookies.flushStore().catch(() => {})
  }

  // ---- tabs ----

  #blank(more: Partial<Page> = {}): Page {
    return { id: randomUUID(), view: null, url: '', title: '', icon: null, failed: null, until: 0, owner: null, halted: null, talking: null, links: [], watching: null, ...more }
  }
  #of(contents: WebContents | null | undefined) { return this.#pages.find((one) => one.view && one.view.webContents === contents) }
  #add(page: Page, { show = true, after = null as Page | null } = {}) {
    if (page.watching) this.#pages.unshift(page)
    else this.#pages.splice(after ? this.#pages.indexOf(after) + 1 : this.#pages.length, 0, page)
    if (show || !this.#shown) this.#shown = page
    this.#place()
    this.#saveSoon()
    this.#tell()
    return page
  }
  #drop(page: Page) {
    const at = this.#pages.indexOf(page)
    if (at < 0) return
    this.#pages.splice(at, 1)
    if (this.#shown === page) { this.#shown = this.#pages[at] ?? this.#pages[at - 1] ?? null; this.#found = null }
    const { view } = page
    page.view = null
    if (view && !view.webContents?.isDestroyed()) { this.#deps.window()?.contentView.removeChildView(view); view.webContents.close() }
    this.#place()
    this.#save()
    this.#tell()
  }
  /** The web contents of a tab, made and opened where the tab was left when it is needed for the first time. */
  #contents(page: Page): WebContents {
    if (!page.view) {
      this.#adopt(page, new WebContentsView({ webPreferences: PREFERENCES }))
      if (isWeb(page.url) && !page.watching) void page.view!.webContents.loadURL(page.url).catch(() => {})
      this.#place()
    }
    return page.view!.webContents
  }
  #adopt(page: Page, view: View) {
    const contents = view.webContents
    page.view = view
    // Out of sight a page keeps a size, so that it is laid out and can be read.
    view.setBounds({ x: 0, y: 0, width: 1100, height: 820 })
    view.setVisible(false)
    this.#deps.window()?.contentView.addChildView(view)
    // A page's new window becomes a tab beside it and stays tied to the page, as signing in through another site needs.
    // Only for the user: nothing a member does or a page does by itself opens one.
    contents.setWindowOpenHandler(({ url, disposition }) => {
      if (page.until < Date.now() || !(isWeb(url) || url === '' || url === BLANK)) return { action: 'deny' }
      return { action: 'allow', overrideBrowserWindowOptions: { webPreferences: PREFERENCES }, createWindow: (options) => {
        const given = (options as { webContents?: WebContents }).webContents
        const next = this.#blank({ url, until: page.until })
        this.#adopt(next, new WebContentsView({ webPreferences: PREFERENCES, ...(given ? { webContents: given } : {}) }))
        this.#add(next, { show: disposition !== 'background-tab', after: page.watching ? null : page })
        if (!given && isWeb(url)) void next.view!.webContents.loadURL(url).catch(() => {})
        return next.view!.webContents
      } }
    })
    const web = (event: { preventDefault(): void }, url: string) => { if (!/^(https?:|about:blank)/i.test(url)) event.preventDefault() }
    contents.on('will-navigate', (event) => web(event, event.url))
    contents.on('will-redirect', (event) => web(event, event.url))
    contents.on('will-prevent-unload', (event) => event.preventDefault())
    // Members never make mouse or keyboard events, so these can only come from the person at the computer.
    contents.on('input-event', (_event, input) => { if (['mouseDown', 'keyDown', 'rawKeyDown', 'mouseWheel', 'touchStart', 'gestureTap'].includes(input.type)) this.#person(page) })
    contents.on('before-input-event', (event, input) => { if (input.type === 'keyDown' && this.#key(input)) event.preventDefault() })
    for (const event of ['did-start-loading', 'did-stop-loading'] as const) contents.on(event as 'did-stop-loading', () => this.#tell())
    contents.on('page-title-updated', (_event, title) => { page.title = title; this.#saveSoon(); this.#tell() })
    contents.on('did-start-navigation', (event) => { if (event.isMainFrame && !event.isSameDocument) { page.failed = null; page.icon = null } })
    // -3: another page was opened before this one was there.
    contents.on('did-fail-load', (_event, code, name, _url, main) => { if (main && code !== -3) { page.failed = name || String(code); this.#tell() } })
    const went = () => { const url = contents.getURL(); if (!page.watching && isWeb(url) && url !== page.url) { page.url = url; this.#saveSoon() } this.#tell() }
    contents.on('did-navigate', went)
    contents.on('did-navigate-in-page', went)
    contents.on('page-favicon-updated', (_event, urls) => { void this.#icon(page, urls[0]) })
    contents.on('found-in-page', (_event, result) => { if (page === this.#shown && this.#found) { Object.assign(this.#found, { at: result.activeMatchOrdinal, of: result.matches }); this.#tell() } })
    // The page closed itself, as a window for signing in does.
    contents.on('close' as 'destroyed', () => { if (!this.#closed) this.#drop(page) })
    // With the window the pages go too: the tab stays, and is opened again when it is needed.
    contents.on('destroyed', () => { if (page.view === view) page.view = null })
    this.#deps.menu?.(contents, (url) => { if (isWeb(url)) this.#openTab(url, { show: false, after: page.watching ? null : page }) })
  }
  /** The site's small picture, brought in by the shell: Pivoom's own page loads nothing from the web. */
  async #icon(page: Page, url?: string) {
    if (!url || !page.view) return
    const at = originOf(page.view.webContents.getURL())
    let data = /^data:image\//.test(url) && url.length < 60_000 ? url : null
    if (isWeb(url)) {
      const answer = await within(sessions.fromPartition(PARTITION).fetch(url).catch(() => null), 8_000, null)
      const type = answer?.headers.get('content-type')?.split(';')[0] ?? ''
      const bytes = answer?.ok && /^image\//.test(type) && Number(answer.headers.get('content-length') ?? 0) < 60_000 ? Buffer.from(await answer.arrayBuffer().catch(() => new ArrayBuffer(0))) : null
      if (bytes?.length && bytes.length < 60_000) data = `data:${type};base64,${bytes.toString('base64')}`
    }
    if (data && page.view && originOf(page.view.webContents.getURL()) === at) { page.icon = data; this.#tell() }
  }
  #openTab(url: string, { show = true, after = null as Page | null } = {}) {
    const page = this.#add(this.#blank({ url, until: Date.now() + this.#time.user }), { show, after })
    this.#contents(page)
    return page
  }
  /** Keys that work while the web page has the keyboard. */
  #key(input: { key: string; control: boolean; meta: boolean; shift: boolean; alt: boolean }): boolean {
    const key = input.key.toLowerCase(), command = process.platform === 'darwin' ? input.meta : input.control
    const want = (what: 'address' | 'find') => { this.#deps.window()?.webContents.focus(); this.#deps.want?.(what); return true }
    if (key === 'f5') return this.act('reload')
    if (input.alt && !command && key === 'arrowleft') return this.act('back')
    if (input.alt && !command && key === 'arrowright') return this.act('forward')
    if (input.control && key === 'tab') return this.act(input.shift ? 'tab_before' : 'tab_after')
    if (!command || input.alt) return false
    if (key === 't') { this.act(input.shift ? 'tab_again' : 'tab_new'); return input.shift || want('address') }
    const names: Record<string, string> = { w: 'tab_close', r: 'reload', '=': 'zoom_in', '+': 'zoom_in', '-': 'zoom_out', '0': 'zoom_none' }
    if (key === 'l') return want('address')
    if (key === 'f') return want('find')
    return names[key] ? this.act(names[key]) : false
  }

  #ask<T>(contents: WebContents, ask: Asked): Promise<T> {
    return within(contents.executeJavaScriptInIsolatedWorld(987, [{ code: asked(ask) }]) as Promise<T | Error>, 10_000, new Error('no_answer') as T | Error)
      .then((value) => { if (value instanceof Error) throw value; return value })
  }

  // ---- what the window asks ----

  /** Where the page shows, in window points; null while it does not. */
  place(rect: { x: number; y: number; width: number; height: number } | null) {
    this.#rect = rect
    this.#place()
  }
  #placing = false
  #place() {
    if (this.#placing) return
    this.#placing = true
    if (this.#rect && this.#shown && !this.#shown.view && isWeb(this.#shown.url)) {
      if (this.#shown.watching) this.#openMail(this.#shown)
      else this.#contents(this.#shown)
    }
    this.#placing = false
    for (const page of this.#pages) {
      if (!page.view) continue
      const shown = Boolean(this.#rect) && page === this.#shown
      if (shown && this.#rect) page.view.setBounds(this.#rect)
      page.view.setVisible(shown)
    }
  }
  state(): BrowserState {
    const shown = this.#shown, contents = shown?.view?.webContents
    const urlOf = (page: Page) => { const now = page.view?.webContents.getURL() ?? ''; return isWeb(now) ? now : page.url }
    const url = shown ? urlOf(shown) : ''
    const using = this.#active ?? (this.#holder && this.#holder.until > Date.now() ? this.#holder : null)
    return {
      tabs: this.#pages.map((page): BrowserTab => ({
        id: page.id, url: urlOf(page), title: page.title, icon: page.icon, loading: page.view?.webContents.isLoading() ?? false, kind: page.watching ? 'messages' : page.owner ? 'member' : 'page',
        member: page.owner, busy: !page.watching && Boolean(using && page.owner?.member_id === using.member_id), stop: page.halted?.kind ?? null, trouble: page.watching?.trouble ?? null,
        news: page.watching ? this.#kept.news.filter((one) => one.name && one.site === originOf(page.watching!.mail.url)).length : 0,
      })),
      shown: shown?.id ?? null, url, failed: shown?.failed ?? null,
      can_back: contents?.navigationHistory.canGoBack() ?? false, can_forward: contents?.navigationHistory.canGoForward() ?? false,
      open_to_members: this.#kept.sites.some((one) => one.origin === originOf(url)), can_reopen: this.#closedTabs.length > 0,
      zoom: contents ? Math.round(contents.getZoomFactor() * 100) : 100, found: this.#found && { at: this.#found.at, of: this.#found.of },
    }
  }
  #telling: ReturnType<typeof setTimeout> | null = null
  #tell() { this.#telling ??= setTimeout(() => { this.#telling = null; if (!this.#closed) this.#deps.changed(this.state()) }, 60) }

  /** The user goes somewhere from the address line, or, in a tab of its own, from a link in the chat. */
  go(typed: string, fresh = false): boolean {
    const url = addressOf(typed)
    if (!url) return false
    const page = this.#shown
    // What belongs to a member, or is watched, is not led away by an address typed over it.
    if (!page || page.owner || page.watching || (fresh && page.url)) { this.#openTab(url, { after: fresh && page && !page.watching ? page : null }); return true }
    page.url = url
    this.#person(page)
    if (page.view) void page.view.webContents.loadURL(url).catch(() => {})
    else this.#contents(page)
    this.#place()
    this.#saveSoon()
    this.#tell()
    return true
  }
  act(name: string, id?: string): boolean {
    const page = id === undefined ? this.#shown : this.#pages.find((one) => one.id === id) ?? null
    if (name === 'tab_new') { this.#add(this.#blank()); return true }
    if (name === 'tab_again') { const last = this.#closedTabs.pop(); if (last) this.#openTab(last.url); return Boolean(last) }
    if (!page) return false
    const step = (by: number) => this.#pages[(this.#pages.indexOf(page) + by + this.#pages.length) % this.#pages.length]!
    const contents = page.view?.webContents, history = contents?.navigationHistory
    if (['tab_show', 'tab_after', 'tab_before'].includes(name)) {
      this.find('')
      this.#shown = name === 'tab_show' ? page : step(name === 'tab_after' ? 1 : -1)
      this.#place()
      this.#saveSoon()
    } else if (name === 'tab_close') {
      this.#person(page)
      if (!page.watching && isWeb(page.url)) this.#closedTabs = [...this.#closedTabs.slice(-19), { url: page.url, title: page.title }]
      if (page.watching) this.#forget(page)
      this.#drop(page)
    } else if (name === 'back') { this.#person(page); history?.goBack() }
    else if (name === 'forward') { this.#person(page); history?.goForward() }
    else if (name === 'reload') { this.#person(page); if (page.failed && isWeb(page.url)) void contents?.loadURL(page.url).catch(() => {}); else contents?.reload() }
    else if (name === 'stop') contents?.stop()
    else if (name === 'zoom_in' || name === 'zoom_out') contents?.setZoomFactor(Math.min(3, Math.max(0.3, Math.round((contents.getZoomFactor() + (name === 'zoom_in' ? 0.1 : -0.1)) * 10) / 10)))
    else if (name === 'zoom_none') contents?.setZoomFactor(1)
    else if (name === 'members_on' || name === 'members_off') {
      const origin = originOf(contents?.getURL() || page.url)
      if (!isWeb(origin)) return false
      const others = this.#kept.sites.filter((one) => one.origin !== origin)
      this.#kept.sites = name === 'members_on' ? [...others, { origin, paths: ['*'] }] : others
      this.#save()
    } else return false
    this.#tell()
    return true
  }
  /** Looks for words in the page that shows; nothing to look for ends it. */
  find(text: string, back = false): void {
    const contents = this.#shown?.view?.webContents
    if (!text || !contents) { if (this.#found) { contents?.stopFindInPage('clearSelection'); this.#found = null; this.#tell() } return }
    const same = this.#found?.text === text
    if (!same) this.#found = { text, at: 0, of: 0 }
    contents.findInPage(text, { forward: !back, findNext: !same })
  }
  /** Signs out everywhere and closes what was open. Whom members may write to and which sites they may read stays. */
  async clear() {
    for (const page of [...this.#pages]) { this.#person(page); if (page.watching) this.#forget(page); this.#drop(page) }
    this.#closedTabs = []
    await sessions.fromPartition(PARTITION).clearStorageData()
    this.#save()
    this.#tell()
  }
  /** The person at the computer uses this page: a member at work on it lets go at once. Other tabs are not touched by it. */
  #person(page: Page) {
    page.until = Date.now() + this.#time.user
    // A sign-in done in any tab counts for all, so whoever waits for one may look again.
    for (const one of this.#pages) if (one.halted && (one === page || one.halted.kind === 'login')) one.halted.touched = true
    if (page.owner && this.#holder?.member_id === page.owner.member_id && !page.watching) this.#holder = null
    if (this.#active?.page === page) this.#active.cut = true
    this.#tell()
  }
  /** What was signed in to is written down before the app goes. */
  async close() {
    this.#save()
    this.#closed = true
    clearInterval(this.#timer)
    if (this.#telling) clearTimeout(this.#telling)
    if (this.#saving) clearTimeout(this.#saving)
    const session = sessions.fromPartition(PARTITION)
    session.flushStorageData()
    await session.cookies.flushStore().catch(() => {})
  }

  // ---- what members ask ----

  /** A few commands of one member in a row, in the member's own tab. Who it is was settled by the core, which holds its turn. */
  async run(by: By, commands: string[]): Promise<Result> {
    let page = this.#pages.find((one) => !one.watching && one.owner?.member_id === by.member_id)
    if (page && page.until > Date.now()) return { ok: false, reason: 'user_is_using_it', again_in_seconds: Math.ceil((page.until - Date.now()) / 1000) }
    const other = this.#active ?? (this.#holder && this.#holder.until > Date.now() && this.#holder.member_id !== by.member_id ? this.#holder : null)
    if (other) return { ok: false, reason: 'in_use', by: other.name }
    const me = this.#active = { member_id: by.member_id, name: by.name, cut: false, page: null as Page | null }
    const results: Result[] = [], until = Date.now() + this.#time.run
    let kept = true
    this.#tell()
    try {
      for (const command of commands) {
        if (command.trim() === 'release') { kept = false; results.push({ released: true }); break }
        if (Date.now() > until) { results.push({ stop: 'took_too_long', not_done: command }); break }
        page ??= this.#add(this.#blank({ owner: { member_id: by.member_id, name: by.name } }), { show: false })
        me.page = page
        let result: Result
        try { result = await this.#act(by, me, page, command) } catch { result = { error: 'page_did_not_answer', command } }
        // Something already said stays told, also when the user took over meanwhile.
        if (me.cut && !result.sent && !result.unsure) result = { stop: 'user_took_over', not_done: command }
        results.push(result)
        if (me.cut || result.stop || result.error || result.unsure) break
      }
    } finally {
      this.#active = null
      this.#holder = kept && !me.cut ? { member_id: by.member_id, name: by.name, until: Date.now() + this.#time.hold } : null
      this.#tell()
    }
    return { ok: !results.some((one) => one.stop || one.error || one.unsure), results, ...(results.length < commands.length ? { not_run: commands.slice(results.length) } : {}) }
  }

  /** A site that asks for a human check on its page of messages is left alone altogether. */
  #checking(url: string) { return this.#pages.some((one) => one.watching?.trouble === 'human_check' && originOf(one.watching.mail.url) === originOf(url)) }
  /** Whether this page may be used now, and why not. */
  async #standing(page: Page): Promise<Result | null> {
    const contents = this.#contents(page), at = contents.getURL()
    if (at === '' || at === BLANK) return null
    if (this.#checking(at)) return { stop: 'human_check', needs: 'user', where: 'messages' }
    const now = await this.#ask<{ url: string; stop: Stop | null }>(contents, { do: 'look' })
    if (now.stop) {
      // The same one still there: whether the user was at it since is kept. A new look at it starts over.
      if (page.halted?.kind !== now.stop) page.halted = { kind: now.stop, touched: false, at: Date.now() }
      this.#tell()
      return { stop: now.stop, needs: 'user' }
    }
    // Once stopped it goes on only after the user was there and what stopped it is gone.
    if (page.halted && !page.halted.touched) return { stop: page.halted.kind, needs: 'user' }
    if (page.halted) { page.halted = null; this.#tell() }
    if (now.url !== page.talking?.url && !this.#may(now.url)) return { stop: 'site_not_allowed', url: now.url.slice(0, 200) }
    if (now.url !== page.talking?.url) page.talking = null
    return null
  }
  // A page with all conversations is never opened as a page: it shows the user's own ones too.
  #may(url: string) {
    for (const { url: mail } of this.#kept.mails) { try { const a = new URL(url), b = new URL(mail); if (a.origin === b.origin && a.pathname === b.pathname) return false } catch { return false } }
    return allowed(url, this.#kept.sites)
  }
  async #open(page: Page, url: string, person: Person | null = null): Promise<Result> {
    if (!person && !this.#may(url)) return { error: 'site_not_allowed', url: url.slice(0, 200), allowed: this.#kept.sites.map((one) => one.paths.includes('*') ? one.origin : one.paths.map((each) => one.origin + each).join(' ')) }
    if (this.#checking(url)) return { stop: 'human_check', needs: 'user', where: 'messages' }
    page.links = []
    page.talking = person
    // Allowed to look again after the user signed in somewhere: this look counts anew.
    if (page.halted) page.halted = null
    page.url = url
    const contents = this.#contents(page)
    const failed = await within(contents.loadURL(url).then(() => null, (error: { code?: string }) => (error.code === 'ERR_ABORTED' ? null : error.code ?? 'failed')), 15_000, null)
    if (failed) return { error: 'page_did_not_open', detail: failed }
    await pause(this.#time.settle)
    return await this.#standing(page) ?? { opened: contents.getURL(), title: contents.getTitle() }
  }
  async #act(by: By, me: { cut: boolean }, page: Page, line: string): Promise<Result> {
    const [, verb = '', rest = ''] = /^\s*(\S+)\s*([\s\S]*?)\s*$/.exec(line) ?? []
    if (!VERBS.includes(verb)) return { error: 'unknown_command', command: verb.slice(0, 40), commands: VERBS }
    if (verb === 'news') {
      return { watching: this.#pages.flatMap((one) => (one.watching ? [{ page: one.watching.mail.url, wakes: one.watching.mail.name, state: one.watching.trouble ?? 'fine' }] : [])),
        news: this.#kept.news.map(({ site, name, text }) => ({ site: hostOf(site), name, text })) }
    }
    // What stands open on sites members may read; a member opens it again in its own tab.
    if (verb === 'tabs') return { tabs: this.#pages.filter((one) => one !== page && !one.watching && this.#may(one.url)).slice(0, 40).map((one) => ({ title: one.title.slice(0, 120), url: one.url, of: one.owner?.name ?? 'user', ...(one === this.#shown ? { shown: true } : {}) })) }
    if (verb === 'watch') return this.#startWatch(by, rest)
    const held = await this.#standing(page)
    // Another page is no way round a sign-in or a check, only away from one that may not be read, or once the user has
    // been signing in since.
    const again = held && ['open', 'chat'].includes(verb) && (held.stop === 'site_not_allowed' || (held.stop === 'login' && page.halted?.touched))
    if (held && !again) return held
    if (verb === 'open') return await this.#open(page, rest)
    if (verb === 'chat') return await this.#chat(page, rest)
    if (verb === 'say') return await this.#say(by, me, page, rest)
    const contents = this.#contents(page)
    if (page.talking) {
      if (verb !== 'read') return { error: 'only_read_and_say_in_a_chat' }
      const now = await this.#talk(page)
      return 'error' in now ? now : { chat: page.talking.name, text: now.text.slice(-TEXT_MAX) }
    }
    if (contents.getURL() === '' || contents.getURL() === BLANK) return { error: 'nothing_open' }
    if (verb === 'go') return page.links[Number(rest) - 1] ? await this.#open(page, page.links[Number(rest) - 1]!) : { error: 'no_such_link' }
    if (verb === 'links') {
      const seen = new Set<string>()
      const all = (await this.#ask<{ text: string; url: string }[]>(contents, { do: 'links' })).filter((one) => this.#may(one.url) && one.text.includes(rest) && !seen.has(one.url) && seen.add(one.url)).slice(0, 60)
      page.links = all.map((one) => one.url)
      return { links: all.map((one, index) => `${index + 1} ${one.text} ${one.url.slice(0, 160)}`) }
    }
    if (verb === 'back') {
      const history = contents.navigationHistory, before = history.getEntryAtIndex(history.getActiveIndex() - 1)
      return before ? await this.#open(page, before.url) : { error: 'nothing_before' }
    }
    if (verb === 'scroll') {
      if (!['down', 'up', 'top', 'bottom'].includes(rest)) return { error: 'scroll_down_up_top_or_bottom' }
      await this.#ask(contents, { do: 'scroll', to: rest })
      await pause(this.#time.settle)
      const stopped = await this.#standing(page)
      if (stopped) return stopped
      const now = await this.#ask<{ at: number; height: number }>(contents, { do: 'read' })
      return { at: now.at, height: now.height }
    }
    if (verb === 'shot') {
      if (await this.#chatPage(page)) return { error: 'use_chat_for_messages' }
      // What is out of sight is not drawn, so one point of it stands in the window's corner for a moment.
      const aside = page !== this.#shown || !this.#rect, [wide = 0, high = 0] = this.#deps.window()?.getContentSize() ?? []
      if (aside) { page.view!.setBounds({ x: wide - 1, y: high - 1, width: 1100, height: 820 }); page.view!.setVisible(true); await pause(250) }
      const image = await within(contents.capturePage(undefined, { stayHidden: true }).catch(() => null), 4_000, null)
      if (aside && page.view) { page.view.setBounds({ x: 0, y: 0, width: 1100, height: 820 }); this.#place() }
      if (!image || image.isEmpty()) return { error: 'no_picture_while_hidden' }
      const dir = path.join(this.#deps.dir, 'shots'), file = path.join(dir, Date.now() + '.png')
      fs.mkdirSync(dir, { recursive: true })
      for (const old of fs.readdirSync(dir).sort().slice(0, -49)) fs.rmSync(path.join(dir, old), { force: true })
      fs.writeFileSync(file, image.toPNG())
      return { picture: file }
    }
    const from = Math.max(0, Number(rest) || 0)
    if (await this.#chatPage(page)) return { error: 'use_chat_for_messages' }
    const now = await this.#ask<{ url: string; title: string; text: string }>(contents, { do: 'read' })
    return { url: now.url, title: now.title, text: now.text.slice(from, from + TEXT_MAX), ...(now.text.length > from + TEXT_MAX ? { more: 'read ' + (from + TEXT_MAX) } : {}) }
  }

  #known(site: string) { return this.#kept.people.filter((one) => one.site === site).map((one) => one.name) }
  /** A page that shows all of the user's conversations beside one of them. */
  async #chatPage(page: Page) {
    const contents = this.#contents(page)
    return await this.#ask(contents, { do: 'talk' }) !== null && await this.#ask(contents, { do: 'rows', known: this.#known(originOf(contents.getURL())) }) !== null
  }

  // ---- messages ----

  /** Read anew each time: the user may just have opened somebody else's conversation without the address changing. */
  async #talk(page: Page): Promise<{ text: string; draft: string; ready: boolean } | { error: string }> {
    const now = await this.#ask<{ text: string; draft: string; ready: boolean } | null>(this.#contents(page), { do: 'talk' })
    if (!now) return { error: 'no_chat_found_here' }
    return now.text.slice(0, 300).includes(page.talking!.name) ? now : { error: 'another_chat_is_open' }
  }
  #mailOf(site: string) { return this.#kept.mails.find((one) => originOf(one.url) === site) }
  async #chat(page: Page, rest: string): Promise<Result> {
    const [, name = '', url = ''] = /^(.*?)(?:\s+(https?:\/\/\S+))?$/.exec(rest) ?? []
    if (!name || name.length > 60) return { error: 'chat_with_whom' }
    const given = url ? originOf(url) : ''
    if (url && !given) return { error: 'bad_address' }
    const same = this.#kept.people.filter((one) => one.name === name && (!given || one.site === given))
    if (same.length > 1) return { error: 'that_name_on_several_sites', sites: same.map((one) => one.site) }
    let person = same[0]
    if (!person) {
      if (this.#kept.mails.some((one) => (!given || originOf(one.url) === given) && one.base?.includes(name))) return { error: 'the_users_own_chat' }
      if (!given) return { error: 'not_on_the_list' }
      if (!this.#kept.sites.some((one) => one.origin === given)) return { error: 'site_not_allowed' }
      person = { site: given, name, url }
    }
    const at = person.url ?? this.#mailOf(person.site)?.url
    if (!at) return { error: 'not_watching' }
    const opened = await this.#open(page, at, { site: person.site, name: person.name, url: at })
    if (!opened.opened) return opened
    await pause(this.#time.chat)
    if (!person.url) {
      const picked = await this.#ask<number | null>(this.#contents(page), { do: 'pick', known: this.#known(person.site), name })
      if (picked !== 1) return { error: picked ? 'two_of_that_name' : 'not_in_the_list_of_chats' }
      await pause(this.#time.chat)
    }
    const now = await this.#talk(page)
    if ('error' in now) return now
    if (!this.#kept.people.includes(person)) this.#kept.people.push(person)
    this.#kept.news = this.#kept.news.filter((one) => !(one.name === name && one.site === person.site))
    this.#save()
    this.#tell()
    return { chat: name, site: hostOf(person.site), text: now.text.slice(-3000) }
  }
  async #say(by: By, me: { cut: boolean }, page: Page, words: string): Promise<Result> {
    const text = words.trim()
    if (!page.talking) return { error: 'open_a_chat_first' }
    if (!text || text.length > 500) return { error: 'between_1_and_500_characters' }
    if (NOT_SAID.test(text)) return { error: 'ask_the_user_first' }
    if (Date.now() - this.#lastSent < this.#time.gap) return { error: 'too_fast' }
    const now = await this.#talk(page)
    if ('error' in now) return now
    if (now.draft) return { error: 'unsent_words_in_the_box' }
    if (!now.ready) return { error: 'no_send_button' }
    const { name: to, site } = page.talking
    if (this.#kept.sent.some((one) => one.site === site && one.to === to && one.text === text && Date.now() - one.at < DAY)) return { error: 'already_said_today' }
    const contents = this.#contents(page)
    await this.#ask(contents, { do: 'write', text })
    await pause(300)
    const wrote = await this.#talk(page)
    if (me.cut) return { stop: 'user_took_over' }
    if ('error' in wrote || wrote.draft !== text) return { error: 'not_written_as_meant' }
    // Kept before it is sent: cut off in between, it is never said a second time.
    const entry: Sent = { site, to, by: by.name, text, at: Date.now(), state: 'about_to' }
    this.#kept.sent = [...this.#kept.sent.slice(-199), entry]
    this.#save()
    this.#lastSent = entry.at
    const pressed = await this.#ask<boolean>(contents, { do: 'press', text }).catch(() => null)
    if (pressed === false) { this.#kept.sent = this.#kept.sent.filter((one) => one !== entry); this.#save(); return { error: 'send_button_did_not_work' } }
    await pause(this.#time.settle * 2)
    const after = await this.#talk(page).catch(() => ({ error: 'no_answer' }))
    const gone = pressed === true && !('error' in after) && !after.draft && after.text.includes(text.slice(0, 40))
    entry.state = gone ? 'sent' : 'unsure'
    this.#save()
    return gone ? { sent: true, to, text } : { unsure: true, to, text }
  }

  // ---- watching for new messages ----

  // A page of messages gets new ones by itself. A script reads its text here, on this computer: no picture of the screen,
  // no AI, and the site is not asked more often. A page can lose its connection without a sign, so it is opened anew when
  // it falls silent and every ten minutes, and whatever cannot be watched is said instead of passed over. One page a site.
  #startWatch(by: By, rest: string): Result {
    const watched = () => this.#pages.filter((one) => one.watching)
    const [, off, which = ''] = /^(off)(?:\s+(\S+))?$/.exec(rest) ?? []
    if (off) {
      const ends = watched().filter(({ watching }) => (which ? originOf(which) === originOf(watching!.mail.url) : watching!.mail.member_id === by.member_id))
      for (const one of ends) { this.#forget(one); this.#drop(one) }
      return { stopped: ends.length, still_watching: watched().map((one) => one.watching!.mail.url) }
    }
    const site = originOf(rest)
    if (!isWeb(site)) return { error: 'bad_address' }
    if (!this.#kept.sites.some((one) => one.origin === site)) return { error: 'site_not_allowed' }
    const url = new URL(rest).href, there = watched().find((one) => originOf(one.watching!.mail.url) === site), owner = { member_id: by.member_id, name: by.name }
    if (there?.watching!.mail.url === url) {
      // The same page for another member: what is known of it stays.
      Object.assign(there.watching!.mail, owner, { space_id: by.space_id })
      there.owner = owner
      this.#save()
      this.#tell()
      return { watching: there.watching!.trouble ?? 'yes', wakes: by.name }
    }
    if (there) { this.#forget(there); this.#drop(there) }
    if (watched().length >= WATCHES) return { error: 'too_many_watched', most: WATCHES }
    this.#add(this.#blank({ url, owner, watching: { mail: { url, ...owner, space_id: by.space_id, base: null, seen: {} }, beat: 0, opened: 0, trouble: null, missing: 0, failing: 0 } }), { show: false })
    this.#save()
    return { watching: 'starting', wakes: by.name }
  }
  #forget(page: Page) {
    const site = originOf(page.watching!.mail.url)
    this.#kept.news = this.#kept.news.filter((one) => one.site !== site)
  }
  #news(site: string, name: string | null, text: string) {
    this.#kept.news = [...this.#kept.news.filter((one) => !(one.site === site && one.name === name)), { site, name, text, at: Date.now(), told: 0, times: 0 }]
    this.#save()
    this.#tell()
  }
  #problem(watching: Watching, kind: string | null) {
    if (watching.trouble === kind) return
    watching.trouble = kind
    const site = originOf(watching.mail.url)
    this.#kept.news = this.#kept.news.filter((one) => one.name || one.site !== site)
    if (kind) this.#news(site, null, kind)
    else { this.#save(); this.#tell() }
  }
  #again(page: Page) {
    Object.assign(page.watching!, { opened: Date.now(), beat: 0 })
    void this.#contents(page).loadURL(page.watching!.mail.url).catch(() => {})
  }
  #soon: ReturnType<typeof setTimeout> | null = null
  #openMail(page: Page) {
    const link = this.#contents(page).debugger, watching = page.watching!
    try {
      link.attach('1.3')
      link.on('message', (_event, method) => {
        // The site just sent something: look now instead of at the next round. What it says is read from the page, not from here.
        if (method === 'Network.webSocketFrameReceived') this.#soon ??= setTimeout(() => { this.#soon = null; void this.#tick() }, 700)
        if (method === 'Network.webSocketCreated' || (method === 'Network.webSocketFrameReceived' && watching.beat)) watching.beat = Date.now()
        if (method === 'Network.webSocketClosed' && watching.beat) watching.beat = 1
      })
      void link.sendCommand('Network.enable').catch(() => {})
    } catch { /* without it the page is still opened anew every ten minutes */ }
    this.#again(page)
  }
  async #look(page: Page) {
    const watching = page.watching!, { mail } = watching, site = originOf(mail.url)
    if (!page.view) return this.#openMail(page)
    const contents = page.view.webContents, now = Date.now(), age = now - watching.opened
    const silent = watching.beat > 0 && now - watching.beat > this.#time.quiet && age > Math.min(this.#time.quiet, 30_000)
    if (page.until < now && !watching.trouble && (age > this.#time.again || silent)) return this.#again(page)
    if (contents.isLoadingMainFrame()) { if (age > 60_000) this.#problem(watching, 'page_did_not_open'); return }
    const seen = await this.#ask<{ stop: Stop | null }>(contents, { do: 'look' })
    if (seen.stop) { watching.missing = 0; return this.#problem(watching, seen.stop) }
    const known = this.#known(site)
    const list = await this.#ask<Row[] | null>(contents, { do: 'rows', known })
    if (!this.#pages.includes(page)) return
    if (!list) {
      // Nothing to read and no way to tell why: try it once more, then say so.
      watching.missing += 1
      if (page.until < now && (watching.missing === 10 || watching.missing % 200 === 0)) this.#again(page)
      if (watching.missing > 20) this.#problem(watching, 'list_not_found')
      return
    }
    watching.missing = 0
    this.#problem(watching, null)
    const first = !mail.base, before = JSON.stringify([mail.base, mail.seen, known])
    const base = mail.base ??= []
    for (const row of list) {
      if (!row.name) continue
      if (!known.includes(row.name)) {
        if (base.includes(row.name)) continue
        // Those there from the start are the user's own. Somebody new and just now is a new person to answer.
        if (first || !row.fresh) base.push(row.name)
        else { this.#kept.people.push({ site, name: row.name }); known.push(row.name); mail.seen[row.name] = { text: '', badge: 0 } }
        continue
      }
      if (row.text === undefined || row.badge === undefined) continue
      const old = mail.seen[row.name]
      mail.seen[row.name] = { text: row.text, badge: row.badge }
      const mine = this.#kept.sent.some((one) => one.site === site && one.to === row.name && row.text!.includes(one.text.slice(0, 12)))
      if (old && !mine && (old.text !== row.text || row.badge > old.badge)) this.#news(site, row.name, row.text)
    }
    if (JSON.stringify([base, mail.seen, known]) !== before) this.#save()
  }
  async #tick() {
    if (this.#looking || this.#closed) return
    this.#looking = true
    try {
      await Promise.all(this.#pages.filter((one) => one.watching).map(async (page) => {
        const watching = page.watching!, site = originOf(watching.mail.url)
        try { await this.#look(page); watching.failing = 0 } catch { if (this.#pages.includes(page) && ++watching.failing > 5) this.#problem(watching, 'page_did_not_answer') }
        // Told once, and once more when nobody opened the conversation. After that it waits in the browser's own list.
        const due = this.#kept.news.filter((one) => one.site === site && one.times < 2 && Date.now() - one.told > this.#time.retell)
        const { member_id, space_id } = watching.mail
        if (due.length && await this.#deps.wake({ member_id, space_id }, due.map(({ name, text }) => ({ name, text, site: hostOf(site) }))).catch(() => false)) {
          for (const one of due) { one.told = Date.now(); one.times += 1 }
          if (this.#pages.includes(page)) this.#save()
        }
      }))
    } finally { this.#looking = false }
  }
}

module.exports = { Browser, allowed, addressOf }
export interface BrowserModule { Browser: typeof Browser; allowed: typeof allowed; addressOf: typeof addressOf }
