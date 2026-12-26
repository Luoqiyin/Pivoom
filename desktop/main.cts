// Desktop shell prototype (P0).
// Loads the existing web/ UI over a private app:// scheme, keeps running in the tray when the
// window is closed, owns the local core process and proxies a fixed set of calls to it.
// PIVOOM_BINDINGS (unpackaged runs only) is a JSON file listing the test sessions to bind.
// PIVOOM_PLATFORMS (unpackaged runs only) is JSON naming the programs to use in place of the real platforms.
// PIVOOM_CORE_ENTRY (unpackaged runs only) points at another core entry, e.g. test/fake-core.mjs.
// The SHELL_ switches work in unpackaged runs only, like the ones above.
// SHELL_SELFTEST=1 loads the UI, captures a screenshot, runs the core check, writes a report and quits.
// SHELL_SELFTEST_STEPS names other steps to take in between, SHELL_SELFTEST_DATA another place for the data.
'use strict'

import type { BrowserWindow as Window, IpcMainInvokeEvent, MenuItemConstructorOptions, Notification as Notice, Tray as TrayIcon } from 'electron'
import type { CommandResult, ConnectSeveralResult, DataPlace, DecisionWords, NativeMember, PermissionRequest, SheetAbout, ShellState, WaitingRequest } from '../shared/index.mts'
import type { CoreChild, CoreHostModule, HeldRequest } from './core-host.cts'
import type { BindingModule } from './binding.cts'
import type { PlatformPathsModule } from './platform-paths.cts'
import type { UsageKeysModule } from './usage-keys.cts'
import type { I18nModule } from './i18n.cts'
import type { AppearanceModule, Look } from './appearance.cts'
import type { BrowserModule, By } from './browser.cts'
import type { DataLocationModule } from './data-location.cts'
import type { ArchivePlace, ArchivePlaceModule } from './archive-place.cts'

type Host = InstanceType<CoreHostModule['CoreHost']>
/** What a page sends is not known until it has been checked: any field may be missing or of another kind. */
type From<T> = { [K in keyof T]?: unknown } | null | undefined

const { clipboard, app, BrowserWindow, dialog, ipcMain, Tray, Menu, Notification, nativeImage, nativeTheme, powerMonitor, protocol, net, safeStorage, shell, utilityProcess } = require('electron') as typeof import('electron')
const path = require('node:path') as typeof import('node:path')
const fs = require('node:fs') as typeof import('node:fs')
const { pathToFileURL } = require('node:url') as typeof import('node:url')
const { randomUUID } = require('node:crypto') as typeof import('node:crypto')
const { CoreHost, TIERS } = require('./core-host.cts') as CoreHostModule
const { readBindings } = require('./binding.cts') as BindingModule
const { platformPaths, lookAround, lookUntilFound } = require('./platform-paths.cts') as PlatformPathsModule
const { UsageKeys, isKey, isProvider, shownName } = require('./usage-keys.cts') as UsageKeysModule
const i18n = require('./i18n.cts') as I18nModule
const { readLook, lookCss } = require('./appearance.cts') as AppearanceModule
const { Browser } = require('./browser.cts') as BrowserModule
const { resolveDataLocation, confirmDataLocationOpened, stageMove, dropMove, locationStatus, targetProblem } = require('./data-location.cts') as DataLocationModule
const { readPlace, keepPlace, within, copyArchive, catchUp } = require('./archive-place.cts') as ArchivePlaceModule

const UI_ROOT = path.resolve(__dirname, '..', 'web')
const APPROVAL_ROOT = path.join(__dirname, 'approval')
const CONNECT_ROOT = path.join(__dirname, 'connect')
const SELFTEST = !app.isPackaged && process.env.SHELL_SELFTEST === '1'
// Developer mode shows the UI's engineering switches (mock / lab modes). Off in normal use.
const DEV_MODE = !app.isPackaged && process.env.SHELL_DEV === '1'
const ICON_DIR = path.join(__dirname, 'assets', 'png')
const OUT_DIR = path.join(__dirname, 'out')
// An unpackaged shell bundles the pages' scripts before anything else, so it never shows an old bundle. The packaged app
// carries them built (pack.mjs). The path is put together, not written out, so the build script stays out of the app.
if (!app.isPackaged) {
  try { require(path.join(__dirname, 'tools', 'build-ui.cts')).buildSync() } catch (error) { console.error(String((error as Error | null)?.message || error)); app.exit(1) }
}
// A profile of its own, which also means a lock of its own: checks run beside the app the user has open.
let dataLocation: ReturnType<typeof resolveDataLocation> | null = null
if (SELFTEST) app.setPath('userData', path.join(OUT_DIR, 'selftest-profile'))
const themeScriptsFile = () => path.join(app.getPath('userData'), 'theme-scripts.json')
function readThemeScriptsFlag(): boolean {
  try {
    const raw = fs.readFileSync(themeScriptsFile(), 'utf8')
    return Boolean(JSON.parse(raw)?.enabled)
  } catch {
    return false
  }
}
function writeThemeScriptsFlag(enabled: boolean): void {
  const file = themeScriptsFile()
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ enabled: Boolean(enabled) }, null, 2), 'utf8')
}
// Read once at startup: only when the user explicitly opted in does the main UI host allow 'unsafe-eval' for custom theme scripts.
const ALLOW_THEME_SCRIPTS = readThemeScriptsFlag()

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

// The same id the installer gives the shortcut: Windows shows notices under its name and icon.
app.setAppUserModelId('com.pivoom.desktop')

let win: Window | null = null
let tray: TrayIcon | null = null
// Set once at start, before any window can ask for anything.
let core: Host
let approvalWin: Window | null = null
let connectWin: Window | null = null
let drained = false
let quitting = false
const report: { consoleErrors: string[]; loadFailures: string[]; overlayByState?: Record<string, string | null>; [key: string]: unknown } = { consoleErrors: [], loadFailures: [] }

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json; charset=utf-8',
}

// Content Security Policy for the UI: local resources only. The page never talks to the core itself.
const buildCsp = (allowThemeEval: boolean) => [
  "default-src 'self'",
  allowThemeEval ? "script-src 'self' 'unsafe-eval'" : "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')
const CSP = buildCsp(false)
const CSP_THEME_SCRIPTS = buildCsp(true)

const SAFE_PACK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const WEBP_DATA_URI = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/
const AVATAR_PACK_MAX_ITEMS = 100
const AVATAR_PACK_MAX_ITEM_BYTES = 256 * 1024
const avatarPacksDir = () => path.join(app.getPath('userData'), 'avatar-packs')
const avatarPacksMetaFile = () => path.join(avatarPacksDir(), 'packs.json')

interface DiskAvatarPackItem {
  presetId: string
  id: string
  label: string
  source: string
  license: string
  file: string
}
interface DiskAvatarPack {
  id: string
  name: string
  version: string
  author: string
  license: string
  notice: string
  importedAt: string
  items: DiskAvatarPackItem[]
}

function readAvatarPacks(): Array<Omit<DiskAvatarPack, 'items'> & { items: Array<Omit<DiskAvatarPackItem, 'file'> & { img: string }> }> {
  try {
    const raw = fs.readFileSync(avatarPacksMetaFile(), 'utf8')
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const root = avatarPacksDir()
    const out: Array<Omit<DiskAvatarPack, 'items'> & { items: Array<Omit<DiskAvatarPackItem, 'file'> & { img: string }> }> = []
    for (const p of parsed as DiskAvatarPack[]) {
      if (!p || !SAFE_PACK_ID.test(String(p.id || '')) || typeof p.name !== 'string' || !Array.isArray(p.items)) continue
      const items = []
      for (const it of p.items) {
        if (!it || !SAFE_PACK_ID.test(String(it.presetId || ''))) continue
        const file = path.join(root, p.id, `${it.presetId}.webp`)
        if (!fs.existsSync(file)) continue
        items.push({
          presetId: it.presetId,
          id: String(it.id || it.presetId),
          label: String(it.label || it.id || it.presetId),
          source: String(it.source || ''),
          license: String(it.license || ''),
          img: `./user-avatars/${p.id}/${it.presetId}.webp`,
        })
      }
      if (items.length) {
        out.push({
          id: p.id,
          name: p.name,
          version: String(p.version || ''),
          author: String(p.author || ''),
          license: String(p.license || ''),
          notice: String(p.notice || ''),
          importedAt: String(p.importedAt || ''),
          items,
        })
      }
    }
    return out
  } catch {
    return []
  }
}

function writeAvatarPacksMeta(packs: DiskAvatarPack[]): void {
  const dir = avatarPacksDir()
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(avatarPacksMetaFile(), JSON.stringify(packs, null, 2), 'utf8')
}

function saveAvatarPackToDisk(raw: unknown): { ok: true; packs: ReturnType<typeof readAvatarPacks> } | { ok: false; error: string } {
  const p = raw as Record<string, unknown> | null
  if (!p || typeof p !== 'object') return { ok: false, error: i18n.t('shell.avatar.invalid') }
  const id = String(p.id || '')
  const name = String(p.name || '').trim()
  if (!SAFE_PACK_ID.test(id) || !name || name.length > 40) return { ok: false, error: i18n.t('shell.avatar.bad_name') }
  const rawItems = Array.isArray(p.items) ? p.items : []
  if (!rawItems.length || rawItems.length > AVATAR_PACK_MAX_ITEMS) return { ok: false, error: i18n.t('shell.avatar.count') }

  const decoded: Array<{ meta: DiskAvatarPackItem; buf: Buffer }> = []
  const seen = new Set<string>()
  for (const item of rawItems as Array<Record<string, unknown>>) {
    const presetId = String(item?.presetId || '')
    const dataUrl = String(item?.dataUrl || '')
    if (!SAFE_PACK_ID.test(presetId) || seen.has(presetId)) return { ok: false, error: i18n.t('shell.avatar.bad_item') }
    const match = WEBP_DATA_URI.exec(dataUrl)
    if (!match) return { ok: false, error: i18n.t('shell.avatar.webp_only') }
    const buf = Buffer.from(match[1]!, 'base64')
    if (buf.length < 16 || buf.length > AVATAR_PACK_MAX_ITEM_BYTES) return { ok: false, error: i18n.t('shell.avatar.item_size') }
    // Verify RIFF....WEBP header bytes
    if (buf.subarray(0, 4).toString('ascii') !== 'RIFF' || buf.subarray(8, 12).toString('ascii') !== 'WEBP') {
      return { ok: false, error: i18n.t('shell.avatar.bad_webp') }
    }
    seen.add(presetId)
    decoded.push({
      meta: {
        presetId,
        id: String(item.id || presetId).slice(0, 80),
        label: String(item.label || presetId).slice(0, 60),
        source: String(item.source || '').slice(0, 300),
        license: String(item.license || '').slice(0, 120),
        file: `${presetId}.webp`,
      },
      buf,
    })
  }

  const root = avatarPacksDir()
  const packDir = path.join(root, id)
  const tmpDir = path.join(root, `${id}.tmp-${Date.now()}`)
  try {
    fs.mkdirSync(tmpDir, { recursive: true })
    for (const d of decoded) fs.writeFileSync(path.join(tmpDir, d.meta.file), d.buf)
    if (fs.existsSync(packDir)) fs.rmSync(packDir, { recursive: true, force: true })
    fs.renameSync(tmpDir, packDir)
    const existing: DiskAvatarPack[] = (() => {
      try {
        const parsed = JSON.parse(fs.readFileSync(avatarPacksMetaFile(), 'utf8'))
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    })()
    // A pack re-imported under the same name but a new id replaces the old one: drop its folder too.
    for (const old of existing) {
      if (old && old.id !== id && old.name === name && SAFE_PACK_ID.test(String(old.id || ''))) fs.rmSync(path.join(root, old.id), { recursive: true, force: true })
    }
    const kept = existing.filter((entry: DiskAvatarPack) => entry && entry.id !== id && entry.name !== name)
    kept.push({
      id,
      name,
      version: String(p.version || '').slice(0, 32),
      author: String(p.author || '').slice(0, 80),
      license: String(p.license || '').slice(0, 120),
      notice: String(p.notice || '').slice(0, 600),
      importedAt: String(p.importedAt || new Date().toISOString()),
      items: decoded.map((d) => d.meta),
    })
    writeAvatarPacksMeta(kept)
    return { ok: true, packs: readAvatarPacks() }
  } catch (err) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* ignore */ }
    return { ok: false, error: i18n.t('shell.avatar.save_failed', { error:err instanceof Error ? err.message : String(err) }) }
  }
}

function removeAvatarPackFromDisk(packId: string): { ok: true; packs: ReturnType<typeof readAvatarPacks> } | { ok: false; error: string } {
  if (!SAFE_PACK_ID.test(packId)) return { ok: false, error: i18n.t('shell.avatar.bad_id') }
  try {
    const packDir = path.join(avatarPacksDir(), packId)
    if (fs.existsSync(packDir)) fs.rmSync(packDir, { recursive: true, force: true })
    const existing: DiskAvatarPack[] = (() => {
      try {
        const parsed = JSON.parse(fs.readFileSync(avatarPacksMetaFile(), 'utf8'))
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    })().filter((entry: DiskAvatarPack) => entry && entry.id !== packId)
    writeAvatarPacksMeta(existing)
    return { ok: true, packs: readAvatarPacks() }
  } catch (err) {
    return { ok: false, error: i18n.t('shell.avatar.delete_failed', { error:err instanceof Error ? err.message : String(err) }) }
  }
}

function serveUi(request: Request) {
  const url = new URL(request.url)
  const root = ({ ui: UI_ROOT, approval: APPROVAL_ROOT, connect: CONNECT_ROOT } as Record<string, string>)[url.host]
  if (!root) return new Response('not found', { status: 404 })
  const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
  // User-imported community avatar packs live in userData/avatar-packs/<packId>/<presetId>.webp.
  if (url.host === 'ui' && rel.startsWith('/user-avatars/')) {
    const m = /^\/user-avatars\/([a-z0-9][a-z0-9-]{0,39})\/([a-z0-9][a-z0-9-]{0,39})\.webp$/.exec(rel)
    if (!m) return new Response('not found', { status: 404 })
    const base = avatarPacksDir()
    const file = path.resolve(base, m[1]!, `${m[2]!}.webp`)
    if (!file.startsWith(base + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
      return new Response('not found', { status: 404 })
    }
    const csp = ALLOW_THEME_SCRIPTS ? CSP_THEME_SCRIPTS : CSP
    return net.fetch(pathToFileURL(file).toString()).then(async (res) => new Response(await res.arrayBuffer(), {
      status: 200,
      headers: { 'Content-Type': 'image/webp', 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' },
    }))
  }
  const file = path.resolve(root, '.' + rel)
  // Refuse anything outside the served folder.
  if (file !== root && !file.startsWith(root + path.sep)) return new Response('not found', { status: 404 })
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    report.loadFailures.push(rel)
    return new Response('not found', { status: 404 })
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
  // Approval and connect windows ALWAYS keep strict script-src 'self', even when user enabled UI theme scripts.
  const csp = ALLOW_THEME_SCRIPTS && url.host === 'ui' ? CSP_THEME_SCRIPTS : CSP
  return net.fetch(pathToFileURL(file).toString()).then(async (res) => new Response(await res.arrayBuffer(), {
    status: 200,
    headers: { 'Content-Type': type, 'Content-Security-Policy': csp, 'X-Content-Type-Options': 'nosniff' },
  }))
}

// Tray states: normal / unread / attention (needs the user) / connecting (core starting or
// reconnecting) / stopped (core not running). Tray and taskbar only switch static images;
// animation lives in the UI (see web/styles.css, .space-mark).
const TRAY_STATES = ['normal', 'unread', 'attention', 'connecting', 'stopped'] as const
type TrayState = typeof TRAY_STATES[number]
const TRAY_TIPS: Record<TrayState, string> = { normal:'shell.tray.normal', unread:'shell.tray.unread', attention:'shell.tray.attention', connecting:'shell.tray.connecting', stopped:'shell.tray.stopped' }
// Taskbar button overlay: unread gets a quiet dot, attention a red badge; the rest none.
const OVERLAY: Partial<Record<TrayState, [string, string]>> = { unread: ['overlay-unread', 'shell.overlay.unread'], attention: ['overlay-attention', 'shell.overlay.attention'] }
let trayState: TrayState = 'connecting'

function loadIcon(name: string) {
  const image = nativeImage.createEmpty()
  for (const [size, scaleFactor] of [[16, 1], [32, 2]]) {
    image.addRepresentation({ scaleFactor, buffer: fs.readFileSync(path.join(ICON_DIR, `${name}-${size}.png`)) })
  }
  return image
}

function trayIcon(state: TrayState) {
  // The taskbar follows the system's own setting, whatever theme the app is in.
  const theme = nativeTheme.shouldUseDarkColorsForSystemIntegratedUI ? 'dark' : 'light'
  return loadIcon(`tray-${theme}-${state}`)
}

// detail: optional live text for the tooltip (member counts come from the core later).
function setTrayState(state: TrayState, detail?: string) {
  if (!TRAY_STATES.includes(state)) throw new Error('unknown tray state: ' + state)
  const previous = trayState
  trayState = state
  const overlay = OVERLAY[state]
  if (tray) {
    tray.setImage(trayIcon(state))
    tray.setToolTip(detail ? i18n.t('shell.tray.detail', { detail }) : i18n.t(TRAY_TIPS[state]))
  }
  if (win && process.platform === 'win32') {
    win.setOverlayIcon(overlay ? loadIcon(overlay[0]) : null, overlay ? i18n.t(overlay[1]) : '')
    // Flash once per new attention, and only when the user is elsewhere; Windows flashes a few
    // times then stays highlighted until the window is focused. Never loop it.
    if (state === 'attention' && previous !== 'attention' && !win.isFocused()) win.flashFrame(true)
    if (state !== 'attention') win.flashFrame(false)
  }
  report.overlayByState = { ...(report.overlayByState || {}), [state]: overlay ? overlay[0] : null }
}

function showWindow() {
  if (!win) return createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// Electron has no context menu of its own: give editable fields and selected text the usual edit actions.
function editMenu(window: Window, contents: Electron.WebContents, openLink?: (url: string) => void) {
  contents.on('context-menu', (_event, params) => {
    const template: MenuItemConstructorOptions[] = []
    if (openLink && /^https?:/i.test(params.linkURL)) {
      template.push(
        { label: i18n.t('shell.menu.open_in_tab'), click: () => openLink(params.linkURL) },
        { label: i18n.t('shell.menu.copy_link'), click: () => clipboard.writeText(params.linkURL) },
        { type: 'separator' },
      )
    }
    if (params.isEditable) {
      template.push(
        { label: i18n.t('shell.menu.undo'), role: 'undo', enabled: params.editFlags.canUndo },
        { label: i18n.t('shell.menu.redo'), role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { label: i18n.t('shell.menu.cut'), role: 'cut', enabled: params.editFlags.canCut },
        { label: i18n.t('shell.menu.copy'), role: 'copy', enabled: params.editFlags.canCopy },
        { label: i18n.t('shell.menu.paste'), role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: i18n.t('shell.menu.select_all'), role: 'selectAll' },
      )
    } else if (params.selectionText) {
      template.push({ label: i18n.t('shell.menu.copy'), role: 'copy' })
    }
    if (DEV_MODE) template.push({ type: 'separator' }, { label: i18n.t('shell.menu.inspect'), click: () => contents.inspectElement(params.x, params.y) })
    if (template.length) Menu.buildFromTemplate(template).popup({ window })
  })
}

function createWindow() {
  const next = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    show: !SELFTEST || process.env.SHELL_SELFTEST_SHOW === '1',
    title: i18n.t('shell.tray.normal'),
    icon: path.join(ICON_DIR, 'app-icon-256.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: [
        ...(DEV_MODE ? ['--desktop-dev-mode'] : []),
        ...(ALLOW_THEME_SCRIPTS ? ['--desktop-theme-scripts'] : []),
        `--desktop-app-version=${app.getVersion()}`,
      ],
    },
  })
  win = next
  next.removeMenu()

  // External links open in the system browser; the app never navigates away from app://ui.
  next.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:\/\/|mailto:)/.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  next.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://ui/')) event.preventDefault()
  })
  editMenu(next, next.webContents)
  next.webContents.on('console-message', (details) => {
    if (details.level === 'error') report.consoleErrors.push(details.message)
  })

  // Closing the window hides it to the tray; only the tray menu quits.
  next.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    next.hide()
  })
  next.on('focus', () => next.flashFrame(false))
  next.on('closed', () => { win = null })

  next.loadURL('app://ui/desktop.html')
  return next
}

function createTray() {
  const icon = tray = new Tray(trayIcon(trayState))
  nativeTheme.on('updated', () => icon.setImage(trayIcon(trayState)))
  icon.setToolTip(i18n.t(TRAY_TIPS[trayState]))
  icon.on('click', () => (core && core.requests.length ? showRequest() : showWindow()))
  buildTrayMenu()
}

function buildTrayMenu() {
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: i18n.t('shell.menu.open'), click: showWindow },
    // Only useful once automatic restarts have given up.
    ...(core && core.state.status === 'stopped' ? [{ label: i18n.t('shell.menu.restart_core'), click: () => core.retry() }] : []),
    ...(core && core.permissions.length ? [{ label: i18n.t('shell.menu.approvals', { count:core.permissions.length }), click: () => showRequest() }] : []),
    { type: 'separator' },
    { label: i18n.t('shell.menu.quit'), click: () => { quitting = true; app.quit() } },
  ]))
}

// Requests are answered on their card, in the room they came from or in the inbox. Scripts of a theme run in that same
// page and could press the button there, so while the user lets them, a yes is only taken in the window below.
const IN_PAGE = !ALLOW_THEME_SCRIPTS

// Brings the user to a request: the oldest one unless a notice named another.
function showRequest(request = core.requests[0]) {
  showWindow()
  if (!request) return
  if (IN_PAGE) toPage('core:show-request', { ref: refOf(request), space_id: request.space_id })
  else showApproval()
}

// The main UI can only ask for this window; it has its own preload, and only it can answer.
function showApproval() {
  if (!core.permissions.length) return
  if (approvalWin) {
    if (approvalWin.isMinimized()) approvalWin.restore()
    approvalWin.show()
    approvalWin.focus()
    return
  }
  const next = approvalWin = new BrowserWindow({
    width: 560,
    height: 560,
    minWidth: 400,
    minHeight: 480,
    show: !SELFTEST,
    maximizable: false,
    fullscreenable: false,
    title: i18n.t('shell.approval_title'),
    icon: path.join(ICON_DIR, 'app-icon-256.png'),
    webPreferences: { preload: path.join(__dirname, 'permission-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  next.removeMenu()
  next.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  next.webContents.on('will-navigate', (event) => event.preventDefault())
  // Closing without answering leaves the request waiting: nothing runs, and the tray still lists it.
  next.on('closed', () => { approvalWin = null })
  dress(next)
  next.loadURL('app://approval/index.html?lang=' + i18n.language())
}

function permissionList(): PermissionRequest[] {
  return core.permissions.map((request) => ({ ...request, member_name: memberNames.get(request.member_id) }))
}

// What the page shows about them, whole, since the user answers beside it. The core's challenge never leaves this process.
const refs = new WeakMap<HeldRequest, string>()
const refOf = (request: HeldRequest) => { let ref = refs.get(request); if (!ref) refs.set(request, ref = randomUUID()); return ref }
const told = new WeakSet<HeldRequest>()
const clip = (text: unknown) => Array.from(String(text)).slice(0, 300).join('')
const parts = (list: { code: string; arg: string | null }[] | undefined) => list?.map((part) => ({ code: String(part.code), arg: part.arg === null || part.arg === undefined ? null : String(part.arg) }))
const waitingList = (): WaitingRequest[] => core.requests.map((request) => {
  const { attempt_id, member_id, space_id, tool, title, command, impact, platform } = request
  // Codex adds its own reason at the end, quoted. It says in words what the command before it does.
  const quoted = request.title_parts?.find(part=>part.code==='platform_reason')?.arg
  let note = ''
  try { note = quoted ? clip(JSON.parse(quoted)) : '' } catch { /* the title still holds it */ }
  const title_parts = parts(request.title_parts), here_parts = parts(request.here_parts)
  return {
    ref: refOf(request), attempt_id, member_id, space_id, tool: String(tool ?? ''), note, title: String(title ?? ''), in_page: IN_PAGE,
    ...(title_parts?.length ? { title_parts } : {}),
    ...(typeof command === 'string' && command ? { command } : {}),
    ...(typeof impact === 'string' && impact ? { impact } : {}),
    ...(platform ? { platform } : {}),
    ...(request.can_allow_here === true ? { can_allow_here: true, ...(here_parts?.length ? { here_parts } : {}) } : {}),
  }
})

// The answer comes first. Only once it has been delivered do the user's words follow, as a message in the same space.
async function answer(request: HeldRequest | undefined, allow: unknown, words: unknown, keep = false, here = false): Promise<CommandResult> {
  if (!request) return { ok: false, error: 'request_closed' }
  const said = typeof words === 'string' ? words.trim().slice(0, 2000) : ''
  const result = await core.decide(request.challenge, allow, here)
  // From the approval window, which is about to close, even undelivered words go to the page, to be kept there.
  if (said && (result.ok || keep)) toPage('core:words', { space_id: request.space_id, member_id: request.member_id, refused: !allow, delivered: result.ok, words: said } satisfies DecisionWords)
  return result
}

const memberNames = new Map<string, string>()

// Allowed on the card.
async function allowHere(ref: unknown, input: unknown): Promise<CommandResult> {
  const request = core.requests.find((entry) => refOf(entry) === ref)
  if (!IN_PAGE) return { ok: false, error: 'forbidden' }
  const { words, here } = Object(input) as { words?: unknown; here?: unknown }
  return answer(request, true, words, false, here === true)
}

// Says who asks and for what kind of thing; what exactly stays off the screen of a computer left alone.
const ACTS = new Set(['read', 'search', 'create', 'edit', 'delete', 'move', 'file_change', 'write', 'permissions', 'execute', 'network', 'fetch'])
function noticeRequests() {
  const fresh = core.requests.filter((request) => !told.has(request))
  for (const request of fresh) told.add(request)
  const last = fresh.at(-1)
  if (!last) return
  const name = memberNames.get(last.member_id) || PLATFORM_NAMES[last.platform ?? ''] || i18n.t('shell.notice.member')
  const act = i18n.t('shell.act.' + (ACTS.has(last.tool ?? '') ? last.tool : 'other'))
  void notifyUser(fresh.length > 1 ? i18n.t('shell.notice.approvals', { count:fresh.length }) : i18n.t('shell.notice.approval', { name, act }), () => showRequest(core.requests.includes(last) ? last : undefined))
}

function onPermissions(list: HeldRequest[]) {
  refreshTray()
  noticeRequests()
  toPage('core:waiting', waitingList())
  if (approvalWin && !approvalWin.webContents.isDestroyed()) approvalWin.webContents.send('permission:list', permissionList())
  if (!list.length && approvalWin) approvalWin.close()
}

function fromApproval(event: IpcMainInvokeEvent) {
  const frame = event.senderFrame
  return Boolean(approvalWin && frame && event.sender === approvalWin.webContents && frame === approvalWin.webContents.mainFrame && frame.url.startsWith('app://approval/'))
}

// Loosening a member's permissions needs a native confirmation; tightening takes effect directly.
const LOOSER: Record<string, string> = { limited:'shell.tier.limited', trusted:'shell.tier.trusted', full:'shell.tier.full' }

async function askTier(input: From<{ space_id: string; member_id: string; tier: string }>): Promise<CommandResult> {
  const result = await core.call('native', { space_id: input && input.space_id })
  const member = result.ok && result.data.members.find((entry) => entry.member_id === input?.member_id)
  if (!member || !member.tier) return { ok: false, error: 'no_live_member' }
  const tier = input?.tier
  if (typeof tier !== 'string' || !TIERS.includes(tier)) return { ok: false, error: 'invalid_input' }
  if (TIERS.indexOf(tier) <= TIERS.indexOf(member.tier)) return core.setTier(member, tier)
  const name = i18n.t(LOOSER[tier] + '.name'), detail = i18n.t(LOOSER[tier] + '.detail')
  const yes = await confirm(i18n.t('shell.tier.message', { name:member.display_name, tier:name }), detail + '\n\n' + i18n.t('shell.tier.permanent'), i18n.t('shell.tier.change', { tier:name }), i18n.t('shell.cancel'), tier === 'full')
  return yes ? core.setTier(member, tier) : { ok: false, error: 'cancelled' }
}

// ---- connecting a member ----

const YEAR = 365 * 24 * 3600 * 1000
const until = () => new Date(Date.now() + YEAR).toISOString()
const PLATFORM_NAMES: Record<string, string> = { codex: 'Codex', agy: 'Antigravity', claude: 'Claude', dsh: 'DeepSeek Harness', workbuddy: 'WorkBuddy' }
// Their desktop apps are reached through a plugin of Pivoom's own, which connecting puts in place.
const WITH_PLUGIN = new Set(['claude', 'dsh'])
interface Joining { platforms: string[]; member: NativeMember | null; done: boolean; chosen?: boolean; go?: () => Promise<void> }
let joining: Joining | null = null

// A member's one registration lives in the lobby, whatever space the page shows.
async function registered(member_id: unknown): Promise<NativeMember | null> {
  const result = await core.call('native', { space_id: 'lobby' })
  return (result.ok && result.data.members.find((entry) => entry.member_id === member_id)) || null
}

// The page can only ask. That anything is started at all is decided in this window. Only a platform is connected:
// which session the member works in is its own choice.
async function askConnect(input: From<{ platform: string; member_id: string }>): Promise<CommandResult> {
  const platform = input && input.platform
  if (typeof platform !== 'string') return { ok: false, error: 'unsupported_platform' }
  if (platform === 'workbuddy') {
    const ready = await openWorkBuddy()
    if (ready !== true) return ready
  }
  const result = await askToJoin([platform], input?.member_id)
  return result.ok ? result.data.results[0]!.result : result
}

// Its members work in a conversation of the desktop program, so that has to be linked first: one question for both.
async function openWorkBuddy(): Promise<true | Extract<CommandResult, { ok: false }>> {
  const read = async () => { const found = await core.call('listPlatforms'); return found.ok ? found.data.platforms.find((entry) => entry.platform === 'workbuddy')?.desktop_link : undefined }
  let link = await read()
  if (link && !link.enabled) {
    const turned = await desktopLink({ platform: 'workbuddy', on: true, revision: link.revision })
    if (!turned.ok) return turned
    link = await read()
  }
  // Nobody to talk to yet: the page says how to open a conversation, and no trial is begun for nothing.
  if (link?.status === 'unavailable') return { ok: false, error: link.reason === 'no_conversation' ? 'conversation_needed' : 'desktop_unavailable' }
  return true
}

// The first time, everyone found on this computer at once: one window names them all, and one yes covers those named.
async function askConnectSeveral(input: From<{ platforms: unknown[] }>): Promise<ConnectSeveralResult> {
  const platforms = Array.isArray(input?.platforms) ? [...new Set(input.platforms)] : []
  if (!platforms.length || !platforms.every((platform): platform is string => typeof platform === 'string')) return { ok: false, error: 'invalid_input' }
  const result = await askToJoin(platforms)
  return result.ok ? { ok: true, data: { results: result.data.results.map(({ platform, result: one }) => (one.ok ? { platform, ok: true } : { platform, ok: false, error: one.error })) } } : result
}

type Joined = { ok: true; data: { results: { platform: string; result: CommandResult }[] } } | { ok: false; error: Extract<CommandResult, { ok: false }>['error'] }
async function askToJoin(platforms: string[], member_id?: unknown): Promise<Joined> {
  if (!platforms.every((platform) => Object.hasOwn(PLATFORM_NAMES, platform))) return { ok: false, error: 'unsupported_platform' }
  if (connectWin) { connectWin.show(); connectWin.focus(); return { ok: false, error: 'cancelled' } }
  const member = member_id ? await registered(member_id) : null
  if (member_id && !member) return { ok: false, error: 'not_found' }
  return new Promise((resolve) => {
    const mine: Joining = { platforms, member, done: false }
    const finish = (result: Joined) => { if (!mine.done) { mine.done = true; resolve(result) } }
    joining = mine
    const next = connectWin = openSheet(i18n.t('shell.connect_window'), {
      names: platforms.map((platform) => PLATFORM_NAMES[platform]!), plugins: platforms.filter((platform) => WITH_PLUGIN.has(platform)).map((platform) => PLATFORM_NAMES[platform]!), member: member ? String(member.display_name) : null, until: until(),
    }, (yes) => { if (yes) void mine.go?.(); else connectWin?.close() })
    next.on('closed', () => {
      connectWin = null
      if (joining === mine) joining = null
      if (!mine.chosen) finish({ ok: false, error: 'cancelled' })
    })
    mine.go = async () => {
      if (mine.chosen) return
      mine.chosen = true
      if (connectWin) connectWin.close()
      // Different platforms do not wait for one another; each has its own trial and its own outcome.
      const results = await Promise.all(platforms.map(async (platform) => {
        const result = await core.connect({ platform, expires_at: until(), ...(member ? { member_id: member.member_id, binding_rev: member.binding_rev } : {}) })
        // Whoever is through is in the lobby already: the page need not wait for the slowest to say so.
        if (!member) toPage('core:joined', result.ok ? { platform, ok: true } : { platform, ok: false, error: result.error })
        return { platform, result }
      }))
      finish({ ok: true, data: { results } })
    }
  })
}

// ---- the shell's own questions ----

// A small window over the main one, in the look of the theme. The page can ask for a question to be put; its words and
// its answer stay out of the page's reach.
interface Sheet { win: Window; about: SheetAbout; answer: (yes: boolean, text?: unknown) => void }
const sheets = new Map<number, Sheet>()
let look: Look = { scheme: 'system', colors: null }
function dress(next: Window) {
  const css = lookCss(look)
  if (css) next.webContents.on('dom-ready', () => { void next.webContents.insertCSS(css) })
}

function openSheet(title: string, about: SheetAbout, answer: (yes: boolean, text?: unknown) => void): Window {
  const next = new BrowserWindow({
    width: 460,
    height: 260,
    parent: win || undefined,
    // Over a window that is hidden in the tray it stands on its own.
    modal: Boolean(win?.isVisible()),
    show: false,
    frame: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    ...(look.colors ? { backgroundColor: '#' + look.colors.surface!.match(/\d+/g)!.map((part) => Number(part).toString(16).padStart(2, '0')).join('') } : {}),
    title,
    icon: path.join(ICON_DIR, 'app-icon-256.png'),
    webPreferences: { preload: path.join(__dirname, 'connect-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  const id = next.webContents.id
  sheets.set(id, { win: next, about, answer })
  next.removeMenu()
  next.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  next.webContents.on('will-navigate', (event) => event.preventDefault())
  next.on('closed', () => sheets.delete(id))
  dress(next)
  void next.loadURL('app://connect/index.html?lang=' + i18n.language())
  return next
}

function sheetOf(event: IpcMainInvokeEvent) {
  const sheet = sheets.get(event.sender.id), frame = event.senderFrame
  return sheet && frame && frame === sheet.win.webContents.mainFrame && frame.url.startsWith('app://connect/') ? sheet : null
}

// As tall as what it says, up to where it scrolls; shown only once that is known.
function sizeSheet(sheet: Sheet, height: unknown) {
  if (typeof height !== 'number' || !Number.isFinite(height)) return
  sheet.win.setContentSize(460, Math.round(Math.min(620, Math.max(140, height))))
  if (win?.isVisible()) {
    const over = win.getBounds(), own = sheet.win.getBounds()
    sheet.win.setPosition(Math.round(over.x + (over.width - own.width) / 2), Math.round(over.y + (over.height - own.height) / 2))
  } else sheet.win.center()
  if (!SELFTEST) sheet.win.show()
}

let asking: Promise<unknown> = Promise.resolve()
// One question at a time; the next waits until this one is answered.
function confirm(message: string, detail: string, yes: string, no = i18n.t('shell.cancel'), grave = false): Promise<boolean> {
  // The member check answers in place of a person, through the native dialog it can replace.
  if (SELFTEST) return dialog.showMessageBox(win!, { message, detail, buttons: [no, yes] }).then(({ response }) => response === 1)
  const turn = asking.then(() => new Promise<boolean>((resolve) => {
    let said = false
    const next = openSheet(message, { message, detail, yes, no, grave }, (answer) => { said = answer; next.close() })
    next.on('closed', () => resolve(said))
  }))
  asking = turn
  return turn
}
// One secret line, typed into the shell's own window: themes and their scripts run in the page and could read it there.
function askSecret(message: string, detail: string, field: string, yes: string): Promise<string | null> {
  if (SELFTEST) return Promise.resolve(null)
  const turn = asking.then(() => new Promise<string | null>((resolve) => {
    let said: string | null = null
    const next = openSheet(message, { message, detail, yes, no: i18n.t('shell.cancel'), grave: false, field }, (answer, text) => { said = answer && typeof text === 'string' ? text.trim() : null; next.close() })
    next.on('closed', () => resolve(said))
  }))
  // Only the order matters to the next window: what was typed here is not kept until then.
  asking = turn.then(() => undefined)
  return turn
}

// What the page names is looked up again here; the dialog says it in the core's own words.
async function askWork(input: From<{ work_id: string; space_id: string; generation: number; action: string; owner_id: string }>): Promise<CommandResult> {
  const bench = await core.call('getWorkbench')
  if (!bench.ok) return bench
  const work = bench.data.works.find((entry) => entry.work_id === (input && input.work_id) && entry.origin.space_id === input?.space_id)
  if (!input || !work || work.generation !== input.generation) return { ok: false, error: 'work_conflict' }
  // Holding the steps, going on with them and adding to a list need no second question.
  if (['add_item', 'pause', 'resume', 'check'].includes(String(input.action))) return core.controlWork({ ...input, space_id: work.origin.space_id })
  if (input.action === 'assign') {
    const member = await registered(input.owner_id)
    if (!member) return { ok: false, error: 'not_connected' }
    if (!await confirm(i18n.t('shell.work.assign_title', { work:work.title, name:member.display_name }), i18n.t('shell.work.assign_detail'), i18n.t('shell.work.assign_yes'))) return { ok: false, error: 'cancelled' }
  } else if (!await confirm(i18n.t('shell.work.end_title', { work:work.title }), i18n.t('shell.work.end_detail'), i18n.t('shell.work.end_yes'))) return { ok: false, error: 'cancelled' }
  return core.controlWork({ ...input, space_id: work.origin.space_id })
}

async function askRenew(input: From<{ member_id: string }>): Promise<CommandResult> {
  const member = await registered(input && input.member_id)
  if (!member || !member.binding) return { ok: false, error: 'not_connected' }
  if (!await confirm(i18n.t('shell.renew.title', { name:member.display_name }), i18n.t('shell.renew.detail'), i18n.t('shell.renew.yes'))) return { ok: false, error: 'cancelled' }
  return core.renew({ member_id: member.member_id, binding_rev: member.binding_rev, expires_at: until() })
}

async function askDisconnect(input: From<{ member_id: string }>): Promise<CommandResult> {
  const member = await registered(input && input.member_id)
  if (!member || !member.binding) return { ok: false, error: 'not_connected' }
  if (!await confirm(i18n.t('shell.disconnect.title', { name:member.display_name }), i18n.t('shell.disconnect.detail'), i18n.t('shell.disconnect.yes'))) return { ok: false, error: 'cancelled' }
  return core.disconnect({ member_id: member.member_id, binding_rev: member.binding_rev })
}

// A session the user opened in the platform holds what the user said there. A member uses it only after this one yes.
// What is shown comes from the core, read again here; the page only points at the request.
const LIMITS: Record<string, string> = { busy_check_unavailable:'shell.limit.busy', folder_writes_may_bypass_approval:'shell.limit.folder' }
async function askSession(input: From<{ request_id: string }>): Promise<CommandResult> {
  const inbox = await core.call('listInbox')
  if (!inbox.ok) return inbox
  const wanted = inbox.data.items.find((item) => item.kind === 'session_access' && item.request_id === (input && input.request_id))
  if (wanted?.kind !== 'session_access') return { ok: false, error: 'request_closed' }
  if (!wanted.can_allow) return { ok: false, error: 'busy_check_unavailable' }
  const member = await registered(wanted.member_id)
  if (!member) return { ok: false, error: 'not_connected' }
  const platform = PLATFORM_NAMES[wanted.platform] || wanted.platform
  const detail = [
    i18n.t('shell.session.title', { value:clip(wanted.title || i18n.t('shell.session.unnamed')) }), i18n.t('shell.session.folder', { value:clip(wanted.cwd || i18n.t('shell.session.unreadable')) }), i18n.t('shell.session.reason', { value:clip(wanted.reason || i18n.t('shell.session.no_reason')) }), '',
    i18n.t('shell.session.allow_detail'),
    ...(wanted.limits || []).map((key: string) => Object.hasOwn(LIMITS, key) ? i18n.t(LIMITS[key], { platform }) : '').filter(Boolean),
  ].join('\n')
  if (!await confirm(i18n.t('shell.session.allow_title', { name:member.display_name, platform }), detail, i18n.t('shell.session.allow_yes'))) return { ok: false, error: 'cancelled' }
  return core.allowSession({ request_id: wanted.request_id, member_id: wanted.member_id, revision: wanted.revision })
}

// Giving a member one of the user's own sessions for a room also lets it in, so it takes the same one yes. What is
// shown and the revision come from the core, read again here; the page only says which member, room and session.
async function askAssign(input: From<{ space_id: string; member_id: string; session_key: string; locked: boolean }>): Promise<CommandResult> {
  if (!input || typeof input.locked !== 'boolean') return { ok: false, error: 'invalid_input' }
  const list = await core.call('memberSessions', { member_id: input.member_id, space_id: input.space_id, key: input.session_key })
  if (!list.ok) return list
  const wanted = list.data.sessions.find((entry) => entry.key === input.session_key)
  if (!wanted || wanted.origin !== 'user') return { ok: false, error: 'not_found' }
  const member = await registered(input.member_id)
  if (!member) return { ok: false, error: 'not_connected' }
  const rooms = await core.call('listSpaces')
  const room = rooms.ok ? rooms.data.spaces.find((space) => space.space_id === input.space_id) : undefined
  const where = !room || room.kind === 'lobby' ? i18n.t('shell.lobby') : room.title
  const detail = [
    i18n.t('shell.session.title', { value:clip(wanted.title || wanted.purpose || i18n.t('shell.session.unnamed')) }), i18n.t('shell.session.folder', { value:clip(wanted.cwd || i18n.t('shell.session.unreadable')) }), i18n.t('shell.session.used_in', { value:clip(where) }), '',
    i18n.t(input.locked ? 'shell.session.locked' : 'shell.session.unlocked'),
    wanted.access === 'granted' ? '' : i18n.t('shell.session.assign_detail'),
  ].filter(Boolean).join('\n')
  if (!await confirm(i18n.t('shell.session.assign_title', { name:member.display_name, room:where }), detail, i18n.t('shell.session.assign_yes'))) return { ok: false, error: 'cancelled' }
  return core.assignSession({ space_id: input.space_id, member_id: input.member_id, session_key: input.session_key, locked: input.locked, expected_revision: list.data.assignment?.assignment_rev ?? 0 })
}

// Where members work at one place. The page only names the place: the folder comes from the system's own dialog, and
// what members may do in there is said before it counts. Taking it back asks nothing.
async function askFolder(input: From<{ space_id: string; clear: boolean }>): Promise<CommandResult> {
  const rooms = await core.call('listSpaces')
  if (!rooms.ok) return rooms
  const space = rooms.data.spaces.find((entry) => entry.space_id === (input && input.space_id))
  if (!input || !space || typeof input.clear !== 'boolean') return { ok: false, error: 'not_found' }
  const before = space.folder ?? null
  if (input.clear) return core.setFolder({ space_id: space.space_id, folder: null, expected: before })
  const where = space.kind === 'lobby' ? i18n.t('shell.lobby') : space.title
  const picked = await dialog.showOpenDialog(win!, { title: i18n.t('shell.folder.pick', { place: where }), buttonLabel: i18n.t('shell.folder.pick_yes'), properties: ['openDirectory', 'createDirectory'], ...(before ? { defaultPath: before } : {}) })
  const folder = picked.canceled ? null : picked.filePaths[0]
  if (!folder) return { ok: false, error: 'cancelled' }
  const native = await core.call('native', { space_id: space.space_id })
  if (!native.ok) return native
  const free = native.data.members.filter((member) => member.tier && ['trusted', 'full'].includes(member.tier))
  const detail = [
    i18n.t('shell.session.folder', { value: folder }),
    i18n.t(space.kind === 'direct' ? 'shell.folder.detail_direct' : 'shell.folder.detail'),
    free.length ? i18n.t('shell.folder.free', { names: free.map((member) => member.display_name).join(i18n.t('shell.folder.comma')) }) : i18n.t('shell.folder.asks'),
    i18n.t('shell.folder.outside'),
    i18n.t('shell.folder.trust'),
    ...(native.data.members.some((member) => member.platform === 'agy') ? [i18n.t('shell.folder.hook', { platform: PLATFORM_NAMES.agy })] : []),
  ].join('\n')
  if (!await confirm(i18n.t('shell.folder.title', { place: where }), detail, i18n.t('shell.folder.yes'))) return { ok: false, error: 'cancelled' }
  return core.setFolder({ space_id: space.space_id, folder, expected: before })
}

// Where the data is kept. The page only asks: the folder comes from the system's own dialog, the move itself happens at
// the next start, before anything is open.
const placeOptions = () => ({ defaultRoot: dataLocation!.defaultRoot, appDirs: [path.dirname(app.getPath('exe')), app.getAppPath()] })
function placeState(): DataPlace | null {
  if (!dataLocation) return null
  const { root, defaultRoot, pending, result, cleanup } = locationStatus(placeOptions())
  return { root, usual: root === defaultRoot, pending: pending?.to ?? null, failed: !pending && result && !result.ok ? result.code ?? 'copy_failed' : null, left: cleanup?.lastError ? cleanup.from : null }
}
async function movePlace(usual: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!dataLocation) return { ok: false, error: 'not_found' }
  const from = locationStatus(placeOptions()).root
  let to = dataLocation.defaultRoot, made = false
  if (!usual) {
    const picked = await dialog.showOpenDialog(win!, { title: i18n.t('shell.place.pick'), buttonLabel: i18n.t('shell.place.pick_yes'), properties: ['openDirectory', 'createDirectory'] })
    if (picked.canceled || !picked.filePaths[0]) return { ok: false, error: 'cancelled' }
    to = path.resolve(picked.filePaths[0])
    // A disk or a folder with other things in it: the data gets a folder of its own there.
    if (to === path.parse(to).root || targetProblem(to, from, placeOptions())?.code === 'not_empty') {
      to = path.join(to, 'Pivoom-Data')
      try { if (!fs.existsSync(to)) { fs.mkdirSync(to); made = true } } catch { return { ok: false, error: 'not_writable' } }
    }
  }
  const undo = (error: string) => { if (made) { try { fs.rmdirSync(to) } catch {} } return { ok: false as const, error } }
  if (within(archivePlace().dir, to)) return undo('inside_each_other')
  const problem = targetProblem(to, from, placeOptions())
  if (problem) return undo(problem.code)
  if (!await confirm(i18n.t('shell.place.title'), i18n.t('shell.place.detail', { from, to }), i18n.t('shell.place.yes'))) return undo('cancelled')
  const staged = stageMove(to, placeOptions(), made)
  return staged.ok ? { ok: true } : undo(staged.code)
}
// The readable folders. Members work in them, so a move waits until nobody is at work; the old folder goes to the recycle bin.
let archive: ArchivePlace | null = null
let archiveLeft: string | null = null
const archiveFile = () => path.join(app.getPath('userData'), 'archive-place.json')
function archivePlace(): ArchivePlace {
  if (archive) return archive
  let documents = app.getPath('home')
  if (SELFTEST) documents = activeDataDir + '-archive'
  else try { documents = app.getPath('documents') } catch {}
  return archive = readPlace(archiveFile(), documents, i18n.t('shell.archive.name'))
}
const thrown = (folder: string) => (SELFTEST ? fs.promises.rm(folder, { recursive: true }) : shell.trashItem(folder))
type Done = { ok: true; left?: string } | { ok: false; error: string }
async function openArchive(folder: unknown): Promise<Done> {
  const { dir } = archivePlace(), one = folder === undefined ? dir : String(folder)
  if (!within(dir, one)) return { ok: false, error: 'forbidden' }
  if (!fs.statSync(one, { throwIfNoEntry: false })?.isDirectory()) return { ok: false, error: 'not_found' }
  const failed = SELFTEST ? '' : await shell.openPath(one)
  return failed ? { ok: false, error: failed } : { ok: true }
}
/** Asked of the core again here: only what is over may go, never a folder the page made up. */
async function trashArchive(folder: unknown): Promise<Done> {
  const [works, board] = await Promise.all([core.call('getWorkbench'), core.call('getBoard')])
  if (!works.ok || !board.ok) return { ok: false, error: 'control_failed' }
  const found = [...works.data.works, ...works.data.ended, ...board.data.goals, ...board.data.todos].find((item) => item.folder === folder && item.folder_spare)
  if (!found?.folder || !within(archivePlace().dir, found.folder) || within(found.folder, archivePlace().dir)) return { ok: false, error: 'forbidden' }
  if (!await confirm(i18n.t('shell.archive.trash_title', { name: path.basename(found.folder) }), i18n.t('shell.archive.trash_detail', { path: found.folder }), i18n.t('shell.archive.trash_yes'))) return { ok: false, error: 'cancelled' }
  try { await thrown(found.folder); return { ok: true } } catch { return { ok: false, error: 'in_use' } }
}
let archiveMoving = false
async function moveArchive(usual: boolean): Promise<Done> {
  if (archiveMoving) return { ok: false, error: 'move_pending' }
  archiveMoving = true
  try {
    const idle = async () => { const now = await core.call('getWorkbench'); return now.ok && !now.data.running.length && now.data.works.every((item) => !item.live.length) }
    if (!await idle()) return { ok: false, error: 'at_work' }
    const place = archivePlace(), from = place.dir
    let to = place.usual
    if (!usual) {
      const picked = await dialog.showOpenDialog(win!, { title: i18n.t('shell.archive.pick'), buttonLabel: i18n.t('shell.place.pick_yes'), properties: ['openDirectory', 'createDirectory'] })
      if (picked.canceled || !picked.filePaths[0]) return { ok: false, error: 'cancelled' }
      to = path.resolve(picked.filePaths[0])
      // The folder keeps its name, so it is known again among other things there.
      if (path.basename(to) !== path.basename(place.usual)) to = path.join(to, path.basename(place.usual))
    }
    const data = app.getPath('userData')
    if (within(data, to) || within(to, data)) return { ok: false, error: 'inside_each_other' }
    const made = !fs.existsSync(to)
    try { fs.mkdirSync(to, { recursive: true }) } catch { return { ok: false, error: 'not_writable' } }
    const undo = (error: string) => { if (made) { try { fs.rmdirSync(to) } catch {} } return { ok: false as const, error } }
    const problem = targetProblem(to, from, placeOptions())
    if (problem) return undo(problem.code)
    if (!await confirm(i18n.t('shell.archive.move_title'), i18n.t('shell.archive.move_detail', { from, to }), i18n.t('shell.archive.move_yes'))) return undo('cancelled')
    if (!await idle()) return undo('at_work')
    const copied = await copyArchive(from, to)
    if (!copied.ok) return undo(copied.code)
    // Noted first: a core that starts again in between already writes to the new place.
    const next = { dir: to, usual: place.usual }
    keepPlace(archiveFile(), next); archive = next
    const told = await core.moveArchive(to)
    if (!told.ok) { keepPlace(archiveFile(), place); archive = place; return undo('other') }
    archiveLeft = null
    if (fs.existsSync(from)) {
      try { if (!await catchUp(from, to)) throw new Error('left'); await thrown(from) } catch { archiveLeft = from }
    }
    return archiveLeft ? { ok: true, left: archiveLeft } : { ok: true }
  } finally { archiveMoving = false }
}
async function restartApp(): Promise<{ ok: boolean }> {
  if (!await confirm(i18n.t('shell.restart.title'), i18n.t('shell.restart.detail'), i18n.t('shell.restart.yes'))) return { ok: false }
  if (!SELFTEST) { quitting = true; app.relaunch(); app.quit() }
  return { ok: true }
}

// Which room, how it stands and what is in it are read here again, so the question says what will really happen.
async function roomVisibility(input: From<{ space_id: string; visibility: string }>): Promise<CommandResult> {
  const rooms = await core.call('listSpaces')
  if (!rooms.ok) return rooms
  const room = rooms.data.spaces.find((entry) => entry.space_id === input?.space_id && entry.kind === 'room')
  if (!room) return { ok: false, error: 'not_found' }
  if (input?.visibility !== 'all' && input?.visibility !== 'members') return { ok: false, error: 'invalid_input' }
  if (input.visibility === 'all' && room.visibility !== 'all' && !await confirm(i18n.t('shell.room.open_title', { room: room.title }), i18n.t('shell.room.open_detail'), i18n.t('shell.room.open_yes'))) return { ok: false, error: 'cancelled' }
  return core.setRoomVisibility({ space_id: room.space_id, visibility: input.visibility, revision: room.revision })
}
// Asked each time: a room is let in on its own, and what may be done there is said before.
async function memberPlace(input: From<{ space_id: string; member_id: string; on: boolean }>): Promise<CommandResult> {
  const on = input?.on === true
  if (on) {
    const rooms = await core.call('listSpaces')
    const room = rooms.ok ? rooms.data.spaces.find((entry) => entry.space_id === input?.space_id) : null
    const member = await registered(input?.member_id)
    if (!room || !member) return { ok: false, error: 'not_found' }
    const said = { room: room.kind === 'lobby' ? i18n.t('shell.let_in.lobby') : room.title, member: String(member.display_name) }
    if (!room.for_money && !await confirm(i18n.t('shell.let_in.title', said), i18n.t('shell.let_in.detail', said), i18n.t('shell.let_in.yes'))) return { ok: false, error: 'cancelled' }
  }
  return core.setMemberPlace({ space_id: input?.space_id, member_id: input?.member_id, on })
}
async function deleteRoom(input: From<{ space_id: string }>): Promise<CommandResult> {
  if (typeof input?.space_id !== 'string') return { ok: false, error: 'invalid_input' }
  const looked = await core.call('roomRemoval', { space_id: input.space_id })
  if (!looked.ok) return looked
  const { removal } = looked.data
  if (removal.busy) return { ok: false, error: 'room_busy' }
  const lines = [
    i18n.t('shell.room.delete_talk', { count: removal.messages }),
    removal.files ? i18n.t('shell.room.delete_files', { count: removal.files }) : '',
    removal.works ? i18n.t('shell.room.delete_works', { count: removal.works }) : '',
    removal.memories ? i18n.t('shell.room.delete_memories', { count: removal.memories }) : '',
  ].filter(Boolean)
  const detail = [i18n.t('shell.room.delete_gone'), ...lines, '', i18n.t('shell.room.delete_stays'), '', i18n.t('shell.room.delete_or_archive')].join('\n')
  if (!await confirm(i18n.t('shell.room.delete_title', { room: removal.title }), detail, i18n.t('shell.room.delete_yes'), i18n.t('shell.cancel'), true)) return { ok: false, error: 'cancelled' }
  return core.deleteRoom({ space_id: removal.space_id, revision: removal.revision })
}

// The two session choices that carry a risk are written only after the shell asks, in its own window. Who they apply to
// is read again here; the revision comes from the core, not the page.
const RISKY_CUSTOM: Record<string, { value: string; title: string; detail: string; yes: string }> = {
  userSessionAsk: { value:'never', title:'shell.risky.user.title', detail:'shell.risky.user.detail', yes:'shell.risky.user.yes' },
  permissionDrift: { value:'restore', title:'shell.risky.drift.title', detail:'shell.risky.drift.detail', yes:'shell.risky.drift.yes' },
}
async function askRiskyCustom(input: From<{ key: string; value: string; layer: 'global' | 'member'; member_id?: string }>): Promise<CommandResult> {
  const key = typeof input?.key === 'string' ? input.key : ''
  const risky = Object.hasOwn(RISKY_CUSTOM, key) ? RISKY_CUSTOM[key] : undefined
  if (!input || !risky || input.value !== risky.value || (input.layer !== 'global' && input.layer !== 'member')) return { ok: false, error: 'invalid_input' }
  const member = input.layer === 'member' ? await registered(input.member_id) : undefined
  if (input.layer === 'member' && !member) return { ok: false, error: 'not_connected' }
  const scope = member ? { member_id: member.member_id } : {}
  const now = await core.call('readSessionCustomization', scope)
  if (!now.ok) return now
  const held = now.data.overrides.find((entry) => entry.key === key && entry.layer === input.layer)
  if (!await confirm(i18n.t(risky.title, { who:member ? member.display_name + ' ' : i18n.t('shell.risky.all_members') }), i18n.t(risky.detail), i18n.t(risky.yes))) return { ok: false, error: 'cancelled' }
  return core.writeSessionCustomizationTrusted({ key, value: risky.value, layer: input.layer, ...scope, ...(held ? { expected_revision: held.revision } : {}) })
}

// Taking it back is the stricter way, so it takes effect at once.
async function revokeSession(input: From<{ member_id: string; key: string }>): Promise<CommandResult> {
  const result = await core.call('memberSessions', { member_id: input && input.member_id, space_id: 'lobby' })
  if (!result.ok) return result
  const found = result.data.sessions.find((entry) => entry.key === input?.key)
  return found ? core.revokeSession({ key: found.key, member_id: input?.member_id, revision: found.revision }) : { ok: false, error: 'not_found' }
}

// What is shared or forgotten is read here again, so the question says what will really happen.
const SECRET: Record<string, string> = { said_private:'shell.secret.said_private', withdrawn:'shell.secret.withdrawn' }
type MemoryInput = From<{ id: string; member_id: string; revision: number; client_request_id: string; text: string }>
async function remembered(input: MemoryInput) {
  const result = await core.call('readMemory', { id: input && input.id, member_id: input && input.member_id })
  return result.ok && result.data.memory.revision === input?.revision ? result.data.memory : null
}
async function shareMemory(input: MemoryInput): Promise<CommandResult> {
  const memory = await remembered(input)
  if (!memory) return { ok: false, error: 'revision_conflict' }
  const words = String((input && input.text) || '').trim().slice(0, 500)
  if (!words) return { ok: false, error: 'invalid_input' }
  const before = memory.private_reason && Object.hasOwn(SECRET, memory.private_reason) ? i18n.t(SECRET[memory.private_reason]) : ''
  if (!await confirm(i18n.t('shell.memory.share_title'), before ? i18n.t('shell.memory.share_known', { words, before }) : i18n.t('shell.memory.share_new', { words }), i18n.t('shell.memory.share_yes'))) return { ok: false, error: 'cancelled' }
  return core.changeMemory({ ...input, text: words }, 'share')
}
async function forgetMemory(input: MemoryInput): Promise<CommandResult> {
  const memory = await remembered(input)
  if (!memory) return { ok: false, error: 'revision_conflict' }
  if (!await confirm(i18n.t('shell.memory.forget_title'), i18n.t('shell.memory.forget_detail', { text:memory.text }), i18n.t('shell.memory.forget_yes'))) return { ok: false, error: 'cancelled' }
  return core.changeMemory(input ?? {}, 'forget')
}
async function memorySharing(on: unknown): Promise<CommandResult> {
  const now = await core.call('memorySettings')
  if (!now.ok) return now
  if (on === true && !await confirm(i18n.t('shell.memory.sharing_title'), i18n.t('shell.memory.sharing_detail'), i18n.t('shell.memory.sharing_yes'))) return { ok: false, error: 'cancelled' }
  return core.setMemorySharing(on === true, now.data.revision)
}

// What the user is told before letting 枢间 into a platform's desktop program. Only platforms with words here can be turned on:
// the risk is said in full, never guessed.
const DESKTOP_RISKS: Record<string, string> = { claude:'shell.risk.claude', dsh:'shell.risk.dsh', agy:'shell.risk.agy', workbuddy:'shell.risk.workbuddy' }
// The revision is the one the page last saw; the core turns down a stale one. Finding the platforms again takes long, and
// turning off must not wait for it.
async function desktopLink(input: From<{ platform: string; on: boolean; revision: number }>): Promise<CommandResult> {
  const platform = input?.platform
  if (typeof platform !== 'string') return { ok: false, error: 'invalid_input' }
  const on = input?.on === true
  if (on && !(Object.hasOwn(DESKTOP_RISKS, platform) && Object.hasOwn(PLATFORM_NAMES, platform))) return { ok: false, error: 'unsupported_platform' }
  const plugin = WITH_PLUGIN.has(platform)
  if (on && !await confirm(i18n.t('shell.desktop.open_title', { platform:PLATFORM_NAMES[platform] }), i18n.t(DESKTOP_RISKS[platform]) + '\n\n' + i18n.t('shell.desktop.stays'), i18n.t(plugin ? 'shell.desktop.open_ack' : 'shell.desktop.open_risk'), i18n.t(plugin ? 'shell.desktop.not_now' : 'shell.cancel'))) return { ok: false, error: 'cancelled' }
  return core.setDesktopLink({ platform, enabled: on, revision: input?.revision })
}

// Off until the user puts a key in, and off again when they take it back. It is kept encrypted by the system on this
// computer; the core has it in memory only and sends it to that provider alone. Members never get it.
const usageKeys = new UsageKeys(() => path.join(app.getPath('userData'), 'usage-keys.json'), safeStorage)
async function usageKey(input: From<{ provider: string; on: boolean; name?: string }>): Promise<CommandResult> {
  const provider = input?.provider
  if (!isProvider(provider)) return { ok: false, error: 'invalid_input' }
  if (input?.on !== true) {
    try { usageKeys.remove(provider) } catch { return { ok: false, error: 'not_saved' } }
    return core.setUsageKey(provider, null)
  }
  if (!usageKeys.available) return { ok: false, error: 'key_not_protected' }
  const name = shownName(provider, input.name)
  const key = await askSecret(i18n.t('shell.usage_key.title', { provider: name }), i18n.t('shell.usage_key.detail', { provider: name }), i18n.t('shell.usage_key.field', { provider: name }), i18n.t('shell.usage_key.yes'))
  if (key === null) return { ok: false, error: 'cancelled' }
  if (!isKey(key)) return { ok: false, error: 'not_a_key' }
  try { usageKeys.set(provider, key) } catch { return { ok: false, error: 'not_saved' } }
  return core.setUsageKey(provider, key)
}

// Needs no question: it brings back what the user had connected, as it was.
async function reconnect(input: From<{ space_id: string; member_id: string }>): Promise<CommandResult> {
  const result = await core.call('native', { space_id: input && input.space_id })
  const member = result.ok && result.data.members.find((entry) => entry.member_id === input?.member_id)
  return member ? core.reconnect({ space_id: input?.space_id, member_id: member.member_id, binding_rev: member.binding_rev }) : { ok: false, error: 'not_connected' }
}

// Runs the core-side check in Electron's own Node (utilityProcess).
function runCoreCheck() {
  return new Promise<unknown>((resolve) => {
    const child = utilityProcess.fork(path.join(__dirname, 'core-check.mjs'), [], { serviceName: 'core-check' })
    const timer = setTimeout(() => { child.kill(); resolve({ ok: false, error: 'timeout' }) }, 15000)
    child.on('message', (msg) => { clearTimeout(timer); resolve(msg) })
    child.on('exit', (code) => { clearTimeout(timer); resolve({ ok: false, error: 'exit ' + code }) })
  })
}

const CORE_ENTRY = (!app.isPackaged && process.env.PIVOOM_CORE_ENTRY) || path.resolve(__dirname, '..', 'core', 'entry.mts')
const CORE_TRAY: Record<ShellState['status'], TrayState> = { connecting: 'connecting', ready: 'normal', stopped: 'stopped' }

// A waiting approval outranks the core's own state, because only the user can move it on.
function refreshTray() {
  setTrayState(core.permissions.length ? 'attention' : unread && core.state.status === 'ready' ? 'unread' : CORE_TRAY[core.state.status])
  buildTrayMenu()
}

// Lobby and direct messages not read yet. Asked for a moment after something changed: what arrives on an open page is
// read at once and needs no mark.
let unread = 0
let decisions = new Set<string>()
let shownNote: Notice | null = null
async function notifyUser(body: string, open: () => void = showWindow) {
  if (SELFTEST || !win || win.isFocused() || !Notification.isSupported()) return
  const result = await core.call('getSettings')
  if (!result.ok || result.data.settings.notify.desktop === false) return
  if (shownNote) shownNote.close()
  shownNote = new Notification({ title: i18n.t('shell.tray.normal'), body, icon: path.join(ICON_DIR, 'app-icon-256.png') })
  shownNote.on('click', open)
  shownNote.show()
}
let counting: ReturnType<typeof setTimeout> | null = null
function countUnread() {
  counting ??= setTimeout(async () => {
    counting = null
    const health = await core.call('health')
    if (!health.ok) return
    const more = health.data.unread_count > unread
    const changed = health.data.unread_count !== unread
    unread = health.data.unread_count
    if (changed) refreshTray()
    const inbox = await core.call('listInbox')
    const waits = inbox.ok ? inbox.data.items.filter((item) => item.kind === 'native_wait' && item.reason === 'open_elsewhere').map((item) => item.item_id) : []
    const open = inbox.ok ? [...waits, ...inbox.data.items.filter((item) => ['decision', 'question', 'session_access'].includes(item.kind)).map((item) => item.item_id)] : [...decisions]
    const fresh = open.filter((id) => !decisions.has(id))
    decisions = new Set(open)
    // Approvals have a notice of their own. Nothing that was said is put on the screen of a computer left alone.
    if (fresh.some((id) => !waits.includes(id))) notifyUser(i18n.t('shell.notice.decision'))
    else if (fresh.length) notifyUser(i18n.t('shell.notice.occupied'))
    else if (more) notifyUser(i18n.t('shell.notice.unread', { count:unread }))
  }, 1500)
}

function spawnCore(): CoreChild {
  if (!fs.existsSync(CORE_ENTRY)) throw Object.assign(new Error('core entry missing'), { code: 'entry_missing' })
  const child = utilityProcess.fork(CORE_ENTRY, [], { serviceName: 'Pivoom Core' })
  return {
    send: (message) => child.postMessage(message),
    onMessage: (fn) => child.on('message', fn),
    onExit: (fn) => child.on('exit', fn),
    kill: () => child.kill(),
  }
}

function toPage(channel: string, payload: unknown) {
  if (win && !win.webContents.isDestroyed()) win.webContents.send(channel, payload)
}

// Only the main frame of our own window, showing our own UI, may reach the core.
function fromOurPage(event: IpcMainInvokeEvent) {
  const frame = event.senderFrame
  return Boolean(win && frame && event.sender === win.webContents && frame === win.webContents.mainFrame && frame.url.startsWith('app://ui/'))
}

// Where the platforms were last found, so the next start knows before it has looked again. Only paths that still exist.
const pathsFile = () => path.join(app.getPath('userData'), 'platform-paths.json')
const pathsFixed = (): Record<string, string> | null => (!app.isPackaged && process.env.PIVOOM_PLATFORMS ? JSON.parse(process.env.PIVOOM_PLATFORMS) : null)
function rememberedPaths(): Record<string, string> {
  try {
    const read = Object.entries(JSON.parse(fs.readFileSync(pathsFile(), 'utf8')) as Record<string, unknown>)
    return Object.fromEntries(read.filter((entry): entry is [string, string] => Object.hasOwn(PLATFORM_NAMES, entry[0]) && typeof entry[1] === 'string' && fs.existsSync(entry[1])))
  } catch { return {} }
}
// Looks at the machine again and tells the core. One look at a time; a failed one changes nothing.
let looking: Promise<void> | null = null
function findPlatforms(): Promise<void> {
  if (pathsFixed()) return Promise.resolve()
  return looking ??= (async () => {
    const around = await lookAround()
    if (!around) return
    const paths = { ...rememberedPaths(), ...platformPaths(process.env, around) }
    const result = await core.setPlatformPaths(paths)
    if (result.ok) fs.writeFileSync(pathsFile(), JSON.stringify(paths), 'utf8')
  })().catch(() => {}).finally(() => { looking = null })
}
// A member's program is gone from where it was, most often because the platform updated itself.
const missing = new Set<string>()
let searching: Promise<void> | null = null
function findMissing(platform: string) {
  missing.add(platform)
  searching ??= lookUntilFound(missing, async () => { await findPlatforms(); return rememberedPaths() }).finally(() => { searching = null })
}

// Pivoom's own browser. The page says where it goes in the window and what the user pressed; members come through the core.
let browser: InstanceType<BrowserModule['Browser']> | null = null
function startBrowser() {
  const own = browser = new Browser({
    window: () => win,
    dir: path.join(app.getPath('userData'), 'browser'),
    changed: (state) => toPage('browser:state', state),
    wake: async (to, items) => (await core.browserNews(to.space_id, to.member_id, items)).ok,
    want: (what) => toPage('browser:want', what),
    menu: (contents, open) => { if (win) editMenu(win, contents, open) },
  })
  core.on('browser', async (ask: { id: string; commands: string[]; by: By }) => {
    void core.browserResult(ask.id, await own.run(ask.by, ask.commands).catch(() => ({ ok: false, reason: 'no_answer_from_the_browser' })))
  })
  ipcMain.handle('browser:state', (event) => (fromOurPage(event) ? own.state() : null))
  ipcMain.on('browser:place', (event, rect: From<Record<'x' | 'y' | 'width' | 'height', number>>) => {
    if (!fromOurPage(event) || !win) return
    const zoom = win.webContents.getZoomFactor()
    const at = [rect?.x, rect?.y, rect?.width, rect?.height].map((value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * zoom) : -1)) as [number, number, number, number]
    own.place(at[2] > 40 && at[3] > 40 ? { x: at[0], y: at[1], width: at[2], height: at[3] } : null)
  })
  ipcMain.handle('browser:go', (event, typed: unknown, fresh: unknown) => fromOurPage(event) && own.go(String(typed).slice(0, 4000), fresh === true))
  ipcMain.on('browser:find', (event, text: unknown, back: unknown) => { if (fromOurPage(event)) own.find(String(text).slice(0, 200), back === true) })
  ipcMain.handle('browser:act', async (event, name: unknown, tab: unknown) => {
    if (!fromOurPage(event)) return false
    const { url } = own.state()
    if (name === 'open_outside') { if (/^https?:/.test(url)) void shell.openExternal(url); return true }
    // What members get to see, and signing out everywhere, is asked in a window the page can neither draw nor answer.
    if (name === 'members_on' && (!/^https?:/.test(url) || !await confirm(i18n.t('shell.browser.members_title', { site: new URL(url).host }), i18n.t('shell.browser.members_detail'), i18n.t('shell.browser.members_yes')))) return false
    // Another page may have opened while the question stood there.
    if (name === 'members_on' && own.state().url !== url && new URL(own.state().url || 'about:blank').origin !== new URL(url).origin) return false
    if (name === 'clear') {
      if (!await confirm(i18n.t('shell.browser.clear_title'), i18n.t('shell.browser.clear_detail'), i18n.t('shell.browser.clear_yes'), i18n.t('shell.cancel'), true)) return false
      await own.clear()
      return true
    }
    return own.act(String(name), typeof tab === 'string' ? tab : undefined)
  })
}

let activeDataDir = ''
let dataLocationOpened = false
function startCore() {
  const dataDir = SELFTEST ? process.env.SHELL_SELFTEST_DATA || path.join(app.getPath('temp'), 'pivoom-selftest-core') : path.join(app.getPath('userData'), 'core-v2')
  activeDataDir = dataDir
  const bindingFile = app.isPackaged ? null : process.env.PIVOOM_BINDINGS
  core = new CoreHost({ spawn: spawnCore, dataDir, bindings: () => readBindings(bindingFile), platformPaths: () => pathsFixed() ?? { ...rememberedPaths(), ...platformPaths() }, language: () => i18n.language(), pageScripts: ALLOW_THEME_SCRIPTS, installPlugins: !SELFTEST, browser: true, archiveDir: () => archivePlace().dir })
  core.on('permissions', onPermissions)
  core.on('elsewhere', (held: HeldRequest) => {
    toPage('core:elsewhere', { space_id: held.space_id, member_id: held.member_id, platform: held.platform })
    if (approvalWin && !approvalWin.webContents.isDestroyed()) approvalWin.webContents.send('permission:elsewhere', { platform: held.platform })
  })
  core.on('missing', findMissing)
  startBrowser()
  let looked = false
  core.on('state', (state) => {
    // A copied location counts as opened only once its core is ready with the databases loaded.
    if (state.status === 'ready' && !SELFTEST && dataLocation && !dataLocation.stop && !dataLocationOpened) {
      dataLocationOpened = true
      const cleaned = confirmDataLocationOpened(placeOptions(), app.getPath('userData'))
      if (!cleaned.ok) console.error('old data is not cleared yet: ' + String(cleaned.message ?? ''))
    }
    // It keeps none itself, so every start hands them over again.
    if (state.status === 'ready' && !SELFTEST) for (const [provider, key] of usageKeys.all()) void core.setUsageKey(provider, key)
    if (state.status === 'ready' && !looked) { looked = true; void findPlatforms() }
    refreshTray()
    toPage('core:state', state)
  })
  core.on('event', (event) => { toPage('core:event', event); if (event.type !== 'draining') countUnread() })
  ipcMain.handle('core:call', async (event, name, input) => {
    if (!fromOurPage(event)) return { ok: false, status: 0, error: 'forbidden' }
    if (name === 'listPlatforms' && (input as { look?: unknown } | undefined)?.look === true) await findPlatforms()
    const result = await core.call(name, input)
    if (name === 'native' && result.ok) for (const member of result.data.members || []) memberNames.set(member.member_id, String(member.display_name))
    return result
  })
  ipcMain.handle('core:control', (event, input) => (fromOurPage(event) ? core.control(input) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('core:waiting', (event) => (fromOurPage(event) ? waitingList() : []))
  ipcMain.handle('core:review-permissions', (event) => { if (fromOurPage(event) && !IN_PAGE) showApproval() })
  ipcMain.handle('core:ask-tier', (event, input) => (fromOurPage(event) ? askTier(input) : { ok: false, error: 'forbidden' }))
  const asks: [string, (input: never) => Promise<CommandResult>][] = [['core:connect', askConnect], ['core:connect-several', askConnectSeveral as never], ['core:renew', askRenew], ['core:disconnect', askDisconnect], ['core:work-control', askWork], ['core:reconnect', reconnect], ['core:allow-session', askSession], ['core:assign-session', askAssign], ['core:risky-custom', askRiskyCustom], ['core:project-folder', askFolder], ['core:room-visibility', roomVisibility], ['core:delete-room', deleteRoom], ['core:member-place', memberPlace], ['core:room-money', async (input: From<{ space_id: string; on: boolean }>) => core.setRoomMoney({ space_id: input?.space_id, on: input?.on === true })], ['core:release', async (input: From<{ space_id: string; member_id: string }>) => core.releaseConversation({ space_id: input?.space_id, member_id: input?.member_id })], ['core:revoke-session', revokeSession], ['core:list-allowed', (input: From<{ member_id: string }>) => core.listAllowed(input?.member_id)], ['core:revoke-allowed', (input: From<{ allowed_id: string }>) => core.revokeAllowed(input?.allowed_id)], ['core:share-memory', shareMemory], ['core:forget-memory', forgetMemory], ['core:memory-sharing', memorySharing], ['core:usage-key', usageKey], ['core:desktop-link', desktopLink]]
  for (const [channel, ask] of asks) {
    ipcMain.handle(channel, (event, input) => (fromOurPage(event) ? ask(input as never) : { ok: false, error: 'forbidden' }))
  }
  ipcMain.handle('connect:about', (event) => sheetOf(event)?.about ?? null)
  ipcMain.handle('connect:size', (event, height) => { const sheet = sheetOf(event); if (sheet) sizeSheet(sheet, height) })
  ipcMain.handle('connect:answer', (event, yes, text: unknown) => sheetOf(event)?.answer(yes === true, text))
  ipcMain.handle('appearance:set', (event, input: unknown) => {
    if (!fromOurPage(event)) return { ok: false }
    look = readLook(input)
    // Title bars and menus follow this too. Under 'system' the page still sees what the system says.
    if (nativeTheme.themeSource !== look.scheme) nativeTheme.themeSource = look.scheme
    return { ok: true }
  })
  ipcMain.handle('permission:list', (event) => (fromApproval(event) ? permissionList() : []))
  ipcMain.handle('permission:decide', (event, challenge: unknown, allow: unknown, words: unknown) => (fromApproval(event) ? answer(core.requests.find((request) => request.challenge === challenge), allow, words, true) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('core:allow', (event, ref: unknown, input: unknown) => (fromOurPage(event) ? allowHere(ref, input) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('core:refuse', (event, ref: unknown, words: unknown) => (fromOurPage(event) ? answer(core.requests.find((request) => refOf(request) === ref), false, words) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('core:state', (event) => (fromOurPage(event) ? core.state : null))
  // The page chose a language in settings; the shell keeps it for its own dialogs and windows.
  ipcMain.handle('language:set', (event, language: unknown) => {
    if (!fromOurPage(event) || !i18n.choose(language ?? null)) return { ok: false }
    // The choice is kept either way: a core that is not running reads it at its next start.
    void core.setLanguage(i18n.language()).catch(() => {})
    return { ok: true }
  })
  ipcMain.handle('theme:set-scripts', async (event, on: unknown) => {
    if (!fromOurPage(event)) return { ok: false, active: ALLOW_THEME_SCRIPTS, desired: readThemeScriptsFlag(), needsRestart: false }
    const desired = Boolean(on)
    // Turning it on is asked here, in a window the page cannot draw or answer; turning it off needs no question.
    if (desired && !readThemeScriptsFlag() && !(await confirm(i18n.t('shell.theme.title'), i18n.t('shell.theme.detail'), i18n.t('shell.theme.allow')))) {
      return { ok: false, active: ALLOW_THEME_SCRIPTS, desired: false, needsRestart: false }
    }
    writeThemeScriptsFlag(desired)
    return { ok: true, active: ALLOW_THEME_SCRIPTS, desired, needsRestart: desired !== ALLOW_THEME_SCRIPTS }
  })
  ipcMain.handle('avatars:list', (event) => (fromOurPage(event) ? { ok: true, packs: readAvatarPacks() } : { ok: false, error: 'forbidden' }))
  ipcMain.handle('avatars:save', (event, pack: unknown) => (fromOurPage(event) ? saveAvatarPackToDisk(pack) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('avatars:remove', (event, packId: unknown) => (fromOurPage(event) ? removeAvatarPackFromDisk(String(packId || '')) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('place:state', (event) => (fromOurPage(event) ? placeState() : null))
  ipcMain.handle('place:move', (event, usual: unknown) => (fromOurPage(event) ? movePlace(usual === true) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('place:drop', (event) => ({ ok: fromOurPage(event) && dataLocation !== null && dropMove(placeOptions()) }))
  ipcMain.handle('file:show', async (event, ask: unknown) => {
    if (!fromOurPage(event)) return { ok: false, error: 'forbidden' }
    const found = await core.call('readNamedFile', ask as never)
    if (!found.ok) return { ok: false, error: found.error }
    if (!SELFTEST) shell.showItemInFolder(found.data.file.path)
    return { ok: true }
  })
  ipcMain.handle('archive:state', (event) => { if (!fromOurPage(event)) return null; const { dir, usual } = archivePlace(); return { dir, usual: dir === usual, there: fs.existsSync(dir), left: archiveLeft } })
  ipcMain.handle('archive:open', (event, folder: unknown) => (fromOurPage(event) ? openArchive(folder) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('archive:trash', (event, folder: unknown) => (fromOurPage(event) ? trashArchive(folder) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('archive:move', (event, usual: unknown) => (fromOurPage(event) ? moveArchive(usual === true) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('app:restart', (event) => (fromOurPage(event) ? restartApp() : { ok: false }))
  // Opens only the fixed local core data folder; ignores any caller input and never opens a window in selftest mode.
  ipcMain.handle('app:open-data-folder', async (event) => {
    if (!fromOurPage(event)) return { ok: false, error: 'forbidden' }
    if (SELFTEST) return { ok: true }
    if (!activeDataDir || !fs.existsSync(activeDataDir)) return { ok: false, error: 'not_found' }
    const err = await shell.openPath(activeDataDir)
    return err ? { ok: false, error: err } : { ok: true }
  })
  powerMonitor.on('resume', () => core.wake())
  core.start()
}

async function selftest() {
  const page = win
  if (!page) throw new Error('no window')
  fs.mkdirSync(OUT_DIR, { recursive: true })
  await new Promise<void>((resolve) => page.webContents.once('did-finish-load', () => resolve()))
  await new Promise((resolve) => setTimeout(resolve, 1500))
  report.electron = process.versions.electron
  report.chrome = process.versions.chrome
  report.mainNode = process.versions.node
  report.title = await page.webContents.executeJavaScript('document.title')
  report.messageCount = await page.webContents.executeJavaScript("document.querySelectorAll('.msg-row').length")
  report.preload = await page.webContents.executeJavaScript('typeof window.desktop === "object" ? window.desktop.shell : null')
  report.nodeInRenderer = await page.webContents.executeJavaScript('typeof require')
  report.trayCreated = Boolean(tray)
  report.trayStates = TRAY_STATES.map((state) => { setTrayState(state); return state })
  report.tooltipNormal = (setTrayState('normal'), i18n.t(TRAY_TIPS.normal))
  // Topbar icon motion: the door leaf opens on load and breathes while reconnecting.
  report.doorLeaf = await page.webContents.executeJavaScript("(() => { const m = document.querySelector('.space-mark'); const e = m && m.querySelector('.door-leaf'); if (!e) return null; const cs = getComputedStyle(e); const leafW = Math.round(e.getBoundingClientRect().width * 10) / 10; const frameW = Math.round(m.querySelector('path').getBoundingClientRect().width * 10) / 10; const out = { load: cs.animationName, transformAfterLoad: cs.transform, leafW, frameW }; m.classList.add('is-connecting'); out.connecting = getComputedStyle(e).animationName; m.classList.remove('is-connecting'); return out })()")
  // Leaving the connecting state replays the door opening; let it finish before the screenshot.
  await new Promise((resolve) => setTimeout(resolve, 900))
  report.devMode = await page.webContents.executeJavaScript('window.desktop.devMode')
  // P5: is localStorage under app://ui kept between launches?
  report.storagePreviousRun = await page.webContents.executeJavaScript("localStorage.getItem('shell-probe')")
  await page.webContents.executeJavaScript("localStorage.setItem('shell-probe', String(Date.now()))")
  report.storage = await runCoreCheck()
  for (let i = 0; i < 100 && core.state.status === 'connecting'; i += 1) await new Promise((resolve) => setTimeout(resolve, 100))
  report.core = core.state
  // Goes through the real preload and IPC; with test/fake-core.mjs the core behind it is synthetic.
  report.coreBridge = await page.webContents.executeJavaScript("(async () => { const c = window.desktop.core; const spaces = await c.listSpaces(); const bad = await c.snapshot({ space_id: '../health' }); const saved = await c.postMessage({ space_id: 'lobby', client_request_id: 'selftest-1', body: 'selftest' }); const snap = await c.snapshot({ space_id: 'lobby' }); let direct = 'reached'; try { await fetch('http://127.0.0.1:9/') } catch { direct = 'blocked' } return { state: await c.getState(), spaces: spaces.ok ? spaces.data.spaces.length : spaces.error, badInput: bad.error, saved: saved.ok ? (saved.data.deduplicated ? 'deduplicated' : 'created') : saved.error, savedCount: snap.ok ? snap.data.messages.filter((m) => m.client_request_id === 'selftest-1').length : snap.error, api: Object.keys(c), directFetch: direct } })()")
  // A question of the shell in the look of the page's theme, and once more in a dark one.
  for (const [name, dark] of [['question', false], ['question-dark', true]] as const) {
    if (dark) { look = readLook({ scheme: 'dark' }); nativeTheme.themeSource = 'dark' }
    const sheet = openSheet(name, { message: i18n.t('shell.theme.title'), detail: i18n.t('shell.theme.detail'), yes: i18n.t('shell.theme.allow'), no: i18n.t('shell.cancel'), grave: dark }, () => {})
    await new Promise((resolve) => setTimeout(resolve, 900))
    fs.writeFileSync(path.join(OUT_DIR, name + '.png'), (await sheet.webContents.capturePage()).toPNG())
    report[name] = { height: sheet.getContentSize()[1], ...await sheet.webContents.executeJavaScript("({ surface: getComputedStyle(document.body).backgroundColor, whole: document.getElementById('form').scrollHeight <= innerHeight })") }
    sheet.destroy()
  }
  await page.webContents.executeJavaScript('location.reload()')
  await new Promise((resolve) => setTimeout(resolve, 1500))
  const steps = process.env.SHELL_SELFTEST_STEPS || (process.env.PIVOOM_BINDINGS && './test/member-steps.cjs')
  if (steps) report.member = await require(steps)({ win: page, connecting: () => connectWin, dialog, outDir: OUT_DIR })
  // Working set of all app processes (KB), as reported by Electron.
  const metrics = app.getAppMetrics()
  report.memory = {
    totalMB: Math.round(metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0) / 1024),
    byType: metrics.map((m) => ({ type: m.type, mb: Math.round(m.memory.workingSetSize / 1024) })),
  }
  const image = await page.webContents.capturePage()
  fs.writeFileSync(path.join(OUT_DIR, 'selftest.png'), image.toPNG())
  fs.writeFileSync(path.join(OUT_DIR, 'selftest.json'), JSON.stringify(report, null, 2))
  quitting = true
  app.quit()
}

// The installer starts the program with --quit to let a running one finish properly; it never opens anything itself.
const QUIT = '--quit'
if (!app.requestSingleInstanceLock() || process.argv.includes(QUIT)) {
  app.quit()
} else {
  // Only the one running copy may settle a pending move. A second launch, and the installer's --quit, must leave it alone.
  const usual = app.getPath('userData')
  dataLocation = resolveDataLocation({ defaultRoot: usual, appDirs: [path.dirname(app.getPath('exe')), app.getAppPath()] })
  if (dataLocation.root !== usual && !dataLocation.stop) app.setPath('userData', dataLocation.root)
  app.on('second-instance', (_event, argv) => (argv.includes(QUIT) ? app.quit() : showWindow()))
  app.whenReady().then(() => {
    i18n.start(path.join(app.getPath('userData'), 'language.json'), app.getLocale())
    if (dataLocation?.stop) {
      const missing = dataLocation.stop.code === 'target_missing'
      dialog.showErrorBox(i18n.t('shell.location.stopped'), i18n.t(missing ? 'shell.location.missing' : 'shell.location.damaged', { path: missing ? dataLocation.root : dataLocation.pointerFile }))
      app.quit(); return
    }
    protocol.handle('app', serveUi)
    createWindow()
    createTray()
    // Tray starts as connecting; the core's state decides what follows.
    startCore()
    if (SELFTEST) selftest().catch((error) => {
      fs.mkdirSync(OUT_DIR, { recursive: true })
      fs.writeFileSync(path.join(OUT_DIR, 'selftest.json'), JSON.stringify({ ...report, fatal: String(error) }, null, 2))
      quitting = true
      app.quit()
    })
  })
  // Let the core finish and release its data before the app goes away.
  app.on('before-quit', (event) => {
    quitting = true
    if (!core || drained) return
    event.preventDefault()
    void browser?.close()
    core.drain().then((result) => {
      drained = true
      if (SELFTEST) fs.writeFileSync(path.join(OUT_DIR, 'selftest-exit.json'), JSON.stringify(result))
      app.quit()
    })
  })
  // Keep running in the tray when all windows are closed.
  app.on('window-all-closed', () => {})
}
