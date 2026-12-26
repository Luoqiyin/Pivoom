// Folds and unfolds the directory while the page is busy, and looks at the frames the window really showed. Positions
// asked of the page cannot tell: a moved layer and the layout following it agree there, and still part on the screen.
// Usage: electron desktop/test/fold-check.cts [theme ...]   (default: liquid-glass paper-ink)
const { app, BrowserWindow, nativeImage } = require('electron') as typeof import('electron')
const fs = require('node:fs') as typeof import('node:fs')
const http = require('node:http') as typeof import('node:http')
const path = require('node:path') as typeof import('node:path')

const WEB = path.join(__dirname, '..', '..', 'web')
const named = process.argv.slice(process.argv.findIndex((arg) => arg.endsWith('fold-check.cts')) + 1).filter((arg) => /^[a-z-]+$/.test(arg) && !arg.startsWith('-'))
const themes = named.length ? named : ['liquid-glass', 'paper-ink']
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion') // the window sits off screen
app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'pivoom-fold-')))
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const FOLD = `(async () => {
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const entry = () => document.querySelector('#nav-foot [data-key="rail"]')
  const nav = document.getElementById('nav-column')
  const seen = { frames: 0, out: 0 }
  let on = true
  const frame = () => {
    const edge = nav.getBoundingClientRect()
    for (const node of [entry(), document.getElementById('pick')]) {
      const box = node.getBoundingClientRect()
      if (box.width) seen.out = Math.max(seen.out, box.right - edge.right, edge.left - box.left)
    }
    seen.frames += 1
    if (on) requestAnimationFrame(frame)
  }
  frame()
  const busy = setInterval(() => { const from = performance.now(); while (performance.now() - from < 30); }, 55)
  for (const ms of [600, 600, 180, 180, 180, 180, 700]) { entry().click(); await wait(ms) }
  clearInterval(busy)
  on = false
  return seen
})()`

app.whenReady().then(async () => {
  const server = http.createServer((req, res) => {
    const file = path.join(WEB, decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname))
    if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end(); return }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' })
    fs.createReadStream(file).pipe(res)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/desktop-demo.html`
  const win = new BrowserWindow({ width: 1280, height: 820, useContentSize: true, x: -4000, y: 0, show: false, webPreferences: { backgroundThrottling: false, sandbox: true } })
  win.showInactive()
  const tools = win.webContents.debugger
  tools.attach('1.3')
  let shots: string[] = []
  tools.on('message', (_event, method, params) => {
    if (method !== 'Page.screencastFrame') return
    shots.push(params.data)
    tools.sendCommand('Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {})
  })
  let failed = false
  await win.loadURL(url)
  for (const theme of themes) {
    await win.webContents.executeJavaScript(`localStorage.clear(); localStorage.setItem('pivoom.theme.v1', JSON.stringify({ themeId: '${theme}' }))`)
    await win.loadURL(url)
    await wait(1200)
    shots = []
    await tools.sendCommand('Page.startScreencast', { format: 'png', everyNthFrame: 1 })
    const page = await win.webContents.executeJavaScript(FOLD, true) as { frames: number; out: number }
    await tools.sendCommand('Page.stopScreencast')
    // The logo stands still from the first frame to the last.
    let first: Buffer | undefined
    const moved = shots.filter((data) => {
      const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'))
      const scale = image.getSize().height / 820
      const logo = image.crop({ x: Math.round(8 * scale), y: Math.round(18 * scale), width: Math.round(44 * scale), height: Math.round(38 * scale) }).toBitmap()
      first ??= logo
      let other = 0
      for (let i = 1; i < logo.length; i += 4) if (Math.abs((logo[i] ?? 0) - (first[i] ?? 0)) > 40) other += 1
      return other > logo.length / 4 * 0.02
    }).length
    const ok = shots.length > 40 && moved === 0 && page.out < 1
    failed ||= !ok
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${theme}: ${shots.length} frames shown, the logo off its place in ${moved}; an entry past the edge by ${page.out.toFixed(1)}px`)
  }
  server.close()
  app.exit(failed ? 1 : 0)
}).catch((error) => { console.error(error); app.exit(1) })
