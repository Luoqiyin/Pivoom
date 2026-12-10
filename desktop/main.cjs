// Desktop shell prototype (P0).
// Loads the existing web/ UI over a private app:// scheme, keeps running in the tray when the
// window is closed, and starts a core-side check in a utilityProcess.
// SHELL_SELFTEST=1 loads the UI, captures a screenshot, runs the core check, writes a report and quits.
'use strict'

const { app, BrowserWindow, Tray, Menu, nativeImage, protocol, net, shell, utilityProcess } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')

const UI_ROOT = path.resolve(__dirname, '..', 'web')
const SELFTEST = process.env.SHELL_SELFTEST === '1'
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

// 16x16 placeholder tray icon (BGRA), replaced once the real icon is designed.
function trayIcon() {
  const size = 16
  const buf = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = (y * size + x) * 4
      const d = Math.hypot(x - 7.5, y - 7.5)
      const on = d < 7
      buf[i] = on ? 0xd8 : 0
      buf[i + 1] = on ? 0x8a : 0
      buf[i + 2] = on ? 0x3b : 0
      buf[i + 3] = on ? 0xff : 0
    }
  }
  return nativeImage.createFromBitmap(buf, { width: size, height: size })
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
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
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
  tray = new Tray(trayIcon())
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
