// Desktop shell prototype (P0).
// Loads the existing web/ UI over a private app:// scheme, keeps running in the tray when the
// window is closed, and starts a core-side check in a utilityProcess.
// SHELL_SELFTEST=1 loads the UI, captures a screenshot, runs the core check, writes a report and quits.
'use strict'

const { app, BrowserWindow, Tray, Menu, nativeImage, nativeTheme, protocol, net, shell, utilityProcess } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')

const UI_ROOT = path.resolve(__dirname, '..', 'web')
const SELFTEST = process.env.SHELL_SELFTEST === '1'
// Developer mode shows the UI's engineering switches (mock / lab modes). Off in normal use.
const DEV_MODE = process.env.SHELL_DEV === '1'
const ICON_DIR = path.join(__dirname, 'assets', 'png')
const OUT_DIR = path.join(__dirname, 'out')

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

let win = null
let tray = null
let quitting = false
const report = { consoleErrors: [], loadFailures: [] }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
}

// Content Security Policy for the UI: local resources only; the core is reached on loopback.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

function serveUi(request) {
  const url = new URL(request.url)
  if (url.host !== 'ui') return new Response('not found', { status: 404 })
  const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
  const file = path.resolve(UI_ROOT, '.' + rel)
  // Refuse anything outside the UI folder.
  if (file !== UI_ROOT && !file.startsWith(UI_ROOT + path.sep)) return new Response('not found', { status: 404 })
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    report.loadFailures.push(rel)
    return new Response('not found', { status: 404 })
  }
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream'
  return net.fetch(pathToFileURL(file).toString()).then(async (res) => new Response(await res.arrayBuffer(), {
    status: 200,
    headers: { 'Content-Type': type, 'Content-Security-Policy': CSP, 'X-Content-Type-Options': 'nosniff' },
  }))
}

// Tray states: normal / unread / attention (needs the user) / stopped (core not running).
const TRAY_STATES = ['normal', 'unread', 'attention', 'stopped']
let trayState = 'normal'

function trayIcon(state) {
  // Windows taskbar colour is approximated by the system dark/light setting.
  const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  const image = nativeImage.createEmpty()
  for (const [size, scaleFactor] of [[16, 1], [32, 2]]) {
    const file = path.join(ICON_DIR, `tray-${theme}-${state}-${size}.png`)
    image.addRepresentation({ scaleFactor, buffer: fs.readFileSync(file) })
  }
  return image
}

function setTrayState(state) {
  if (!TRAY_STATES.includes(state)) throw new Error('unknown tray state: ' + state)
  trayState = state
  if (tray) tray.setImage(trayIcon(state))
}

function showWindow() {
  if (!win) return createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    show: !SELFTEST,
    title: 'Agent Hub',
    icon: path.join(ICON_DIR, 'app-icon-256.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      additionalArguments: DEV_MODE ? ['--desktop-dev-mode'] : [],
    },
  })
  win.removeMenu()

  // External links open in the system browser; the app never navigates away from app://ui.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://ui/')) event.preventDefault()
  })
  // Electron has no context menu of its own: give editable fields and selected text the usual edit actions.
  win.webContents.on('context-menu', (_event, params) => {
    const template = []
    if (params.isEditable) {
      template.push(
        { label: '撤销', role: 'undo', enabled: params.editFlags.canUndo },
        { label: '重做', role: 'redo', enabled: params.editFlags.canRedo },
        { type: 'separator' },
        { label: '剪切', role: 'cut', enabled: params.editFlags.canCut },
        { label: '复制', role: 'copy', enabled: params.editFlags.canCopy },
        { label: '粘贴', role: 'paste', enabled: params.editFlags.canPaste },
        { type: 'separator' },
        { label: '全选', role: 'selectAll' },
      )
    } else if (params.selectionText) {
      template.push({ label: '复制', role: 'copy' })
    }
    if (DEV_MODE) template.push({ type: 'separator' }, { label: '检查元素', click: () => win.webContents.inspectElement(params.x, params.y) })
    if (template.length) Menu.buildFromTemplate(template).popup({ window: win })
  })
  win.webContents.on('console-message', (details) => {
    if (details.level === 'error') report.consoleErrors.push(details.message)
  })

  // Closing the window hides it to the tray; only the tray menu quits.
  win.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    win.hide()
  })
  win.on('closed', () => { win = null })

  win.loadURL('app://ui/index.html')
  return win
}

function createTray() {
  tray = new Tray(trayIcon(trayState))
  nativeTheme.on('updated', () => tray.setImage(trayIcon(trayState)))
  tray.setToolTip('Agent Hub')
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开', click: showWindow },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit() } },
  ]))
  tray.on('click', showWindow)
}

// Runs the core-side check in Electron's own Node (utilityProcess).
function runCoreCheck() {
  return new Promise((resolve) => {
    const child = utilityProcess.fork(path.join(__dirname, 'core-check.mjs'), [], { serviceName: 'core-check' })
    const timer = setTimeout(() => { child.kill(); resolve({ ok: false, error: 'timeout' }) }, 15000)
    child.on('message', (msg) => { clearTimeout(timer); resolve(msg) })
    child.on('exit', (code) => { clearTimeout(timer); resolve({ ok: false, error: 'exit ' + code }) })
  })
}

async function selftest() {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  await new Promise((resolve) => setTimeout(resolve, 1500))
  report.electron = process.versions.electron
  report.chrome = process.versions.chrome
  report.mainNode = process.versions.node
  report.title = await win.webContents.executeJavaScript('document.title')
  report.messageCount = await win.webContents.executeJavaScript("document.querySelectorAll('[data-message-id], .message, .msg').length")
  report.preload = await win.webContents.executeJavaScript('typeof window.desktop === "object" ? window.desktop.shell : null')
  report.nodeInRenderer = await win.webContents.executeJavaScript('typeof require')
  report.trayCreated = Boolean(tray)
  report.trayStates = TRAY_STATES.map((state) => { setTrayState(state); return state })
  setTrayState('normal')
  report.devMode = await win.webContents.executeJavaScript('window.desktop.devMode')
  // P5: is localStorage under app://ui kept between launches?
  report.storagePreviousRun = await win.webContents.executeJavaScript("localStorage.getItem('shell-probe')")
  await win.webContents.executeJavaScript("localStorage.setItem('shell-probe', String(Date.now()))")
  report.core = await runCoreCheck()
  // Working set of all app processes (KB), as reported by Electron.
  const metrics = app.getAppMetrics()
  report.memory = {
    totalMB: Math.round(metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0) / 1024),
    byType: metrics.map((m) => ({ type: m.type, mb: Math.round(m.memory.workingSetSize / 1024) })),
  }
  const image = await win.webContents.capturePage()
  fs.writeFileSync(path.join(OUT_DIR, 'selftest.png'), image.toPNG())
  fs.writeFileSync(path.join(OUT_DIR, 'selftest.json'), JSON.stringify(report, null, 2))
  quitting = true
  app.quit()
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', showWindow)
  app.whenReady().then(() => {
    protocol.handle('app', serveUi)
    createWindow()
    createTray()
    if (SELFTEST) selftest().catch((error) => {
      fs.mkdirSync(OUT_DIR, { recursive: true })
      fs.writeFileSync(path.join(OUT_DIR, 'selftest.json'), JSON.stringify({ ...report, fatal: String(error) }, null, 2))
      quitting = true
      app.quit()
    })
  })
  // Keep running in the tray when all windows are closed.
  app.on('window-all-closed', () => {})
}
