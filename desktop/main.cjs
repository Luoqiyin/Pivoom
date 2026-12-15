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

const { app, BrowserWindow, dialog, ipcMain, Tray, Menu, Notification, nativeImage, nativeTheme, powerMonitor, protocol, net, shell, utilityProcess } = require('electron')
const path = require('node:path')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const { randomUUID } = require('node:crypto')
const { CoreHost, TIERS } = require('./core-host.cjs')
const { readBindings } = require('./binding.cjs')
const { platformPaths } = require('./platform-paths.cjs')

const UI_ROOT = path.resolve(__dirname, '..', 'web')
const APPROVAL_ROOT = path.join(__dirname, 'approval')
const CONNECT_ROOT = path.join(__dirname, 'connect')
const SELFTEST = !app.isPackaged && process.env.SHELL_SELFTEST === '1'
// Developer mode shows the UI's engineering switches (mock / lab modes). Off in normal use.
const DEV_MODE = !app.isPackaged && process.env.SHELL_DEV === '1'
const ICON_DIR = path.join(__dirname, 'assets', 'png')
const OUT_DIR = path.join(__dirname, 'out')
// A profile of its own, which also means a lock of its own: checks run beside the app the user has open.
if (SELFTEST) app.setPath('userData', path.join(OUT_DIR, 'selftest-profile'))

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true } },
])

// The same id the installer gives the shortcut: Windows shows notices under its name and icon.
app.setAppUserModelId('com.pivoom.desktop')

let win = null
let tray = null
let core = null
let approvalWin = null
let connectWin = null
let drained = false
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

// Content Security Policy for the UI: local resources only. The page never talks to the core itself.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ')

function serveUi(request) {
  const url = new URL(request.url)
  const root = { ui: UI_ROOT, approval: APPROVAL_ROOT, connect: CONNECT_ROOT }[url.host]
  if (!root) return new Response('not found', { status: 404 })
  const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
  const file = path.resolve(root, '.' + rel)
  // Refuse anything outside the served folder.
  if (file !== root && !file.startsWith(root + path.sep)) return new Response('not found', { status: 404 })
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

// Tray states: normal / unread / attention (needs the user) / connecting (core starting or
// reconnecting) / stopped (core not running). Tray and taskbar only switch static images;
// animation lives in the UI (see web/styles.css, .space-mark).
const TRAY_STATES = ['normal', 'unread', 'attention', 'connecting', 'stopped']
const TRAY_TIPS = {
  normal: '枢间',
  unread: '枢间 · 有未读消息',
  attention: '枢间 · 有事项待你处理（点击查看）',
  connecting: '枢间 · 正在唤醒本地核心…',
  stopped: '枢间 · 核心未运行',
}
// Taskbar button overlay: unread gets a quiet dot, attention a red badge; the rest none.
const OVERLAY = { unread: ['overlay-unread', '有未读消息'], attention: ['overlay-attention', '有事项待你处理'] }
let trayState = 'connecting'

function loadIcon(name) {
  const image = nativeImage.createEmpty()
  for (const [size, scaleFactor] of [[16, 1], [32, 2]]) {
    image.addRepresentation({ scaleFactor, buffer: fs.readFileSync(path.join(ICON_DIR, `${name}-${size}.png`)) })
  }
  return image
}

function trayIcon(state) {
  // Windows taskbar colour is approximated by the system dark/light setting.
  const theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'
  return loadIcon(`tray-${theme}-${state}`)
}

// detail: optional live text for the tooltip (member counts come from the core later).
function setTrayState(state, detail) {
  if (!TRAY_STATES.includes(state)) throw new Error('unknown tray state: ' + state)
  const previous = trayState
  trayState = state
  if (tray) {
    tray.setImage(trayIcon(state))
    tray.setToolTip(detail ? `枢间 · ${detail}` : TRAY_TIPS[state])
  }
  if (win && process.platform === 'win32') {
    const overlay = OVERLAY[state]
    win.setOverlayIcon(overlay ? loadIcon(overlay[0]) : null, overlay ? overlay[1] : '')
    // Flash once per new attention, and only when the user is elsewhere; Windows flashes a few
    // times then stays highlighted until the window is focused. Never loop it.
    if (state === 'attention' && previous !== 'attention' && !win.isFocused()) win.flashFrame(true)
    if (state !== 'attention') win.flashFrame(false)
  }
  report.overlayByState = { ...(report.overlayByState || {}), [state]: OVERLAY[state] ? OVERLAY[state][0] : null }
}

function showWindow() {
  if (!win) return createWindow()
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 360,
    minHeight: 480,
    show: !SELFTEST || process.env.SHELL_SELFTEST_SHOW === '1',
    title: '枢间',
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
    if (/^(https?:\/\/|mailto:)/.test(url)) shell.openExternal(url)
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
  win.on('focus', () => win.flashFrame(false))
  win.on('closed', () => { win = null })

  win.loadURL('app://ui/desktop.html')
  return win
}

function createTray() {
  tray = new Tray(trayIcon(trayState))
  nativeTheme.on('updated', () => tray.setImage(trayIcon(trayState)))
  tray.setToolTip(TRAY_TIPS[trayState])
  tray.on('click', () => (core && core.permissions.length ? showApproval() : showWindow()))
  buildTrayMenu()
}

function buildTrayMenu() {
  if (!tray) return
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '打开', click: showWindow },
    // Only useful once automatic restarts have given up.
    ...(core && core.state.status === 'stopped' ? [{ label: '重新启动核心', click: () => core.retry() }] : []),
    ...(core && core.permissions.length ? [{ label: `处理待批准的操作（${core.permissions.length}）`, click: showApproval }] : []),
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit() } },
  ]))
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
  approvalWin = new BrowserWindow({
    width: 560,
    height: 560,
    minWidth: 400,
    minHeight: 480,
    show: !SELFTEST,
    maximizable: false,
    fullscreenable: false,
    title: '需要你批准 · 枢间',
    icon: path.join(ICON_DIR, 'app-icon-256.png'),
    webPreferences: { preload: path.join(__dirname, 'permission-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  })
  approvalWin.removeMenu()
  approvalWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  approvalWin.webContents.on('will-navigate', (event) => event.preventDefault())
  // Closing without answering leaves the request waiting: nothing runs, and the tray still lists it.
  approvalWin.on('closed', () => { approvalWin = null })
  approvalWin.loadURL('app://approval/index.html')
}

function permissionList() {
  return core.permissions.map((request) => ({ ...request, member_name: memberNames.get(request.member_id) }))
}

// What the page may show about them. It can point at a request and turn it down; what allows one never leaves this process.
const refs = new WeakMap()
const refOf = (request) => { if (!refs.has(request)) refs.set(request, randomUUID()); return refs.get(request) }
const clip = (text) => Array.from(String(text)).slice(0, 300).join('')
const waitingList = () => core.requests.map((request) => {
  const { attempt_id, member_id, space_id, tool, title } = request
  // Codex adds its own reason at the end, quoted. It says in words what the command before it does.
  const [, quoted] = / · 平台说明 ("(?:[^"\\]|\\.)*")$/.exec(String(title)) || []
  let note = ''
  try { note = quoted ? clip(JSON.parse(quoted)) : '' } catch { /* the title still holds it */ }
  return { ref: refOf(request), attempt_id, member_id, space_id, tool, note, title: clip(title) }
})

// The answer comes first. Only once it has been delivered do the user's words follow, as a message in the same space.
async function answer(request, allow, words, keep = false) {
  if (!request) return { ok: false, error: 'request_closed' }
  const said = typeof words === 'string' ? words.trim().slice(0, 2000) : ''
  const result = await core.decide(request.challenge, allow)
  // From the approval window, which is about to close, even undelivered words go to the page, to be kept there.
  if (said && (result.ok || keep)) toPage('core:words', { space_id: request.space_id, member_id: request.member_id, refused: !allow, delivered: result.ok, words: said })
  return result
}

const memberNames = new Map()

function onPermissions(list) {
  refreshTray()
  toPage('core:waiting', waitingList())
  if (approvalWin && !approvalWin.webContents.isDestroyed()) approvalWin.webContents.send('permission:list', permissionList())
  if (!list.length) { if (approvalWin) approvalWin.close() } else if (!approvalWin) showApproval()
}

function fromApproval(event) {
  const frame = event.senderFrame
  return Boolean(approvalWin && frame && event.sender === approvalWin.webContents && frame === approvalWin.webContents.mainFrame && frame.url.startsWith('app://approval/'))
}

// Loosening a member's permissions needs a native confirmation; tightening takes effect directly.
const LOOSER = {
  limited: ['受限', '读取和搜索直接放行，改动、联网，还有来申请的命令，每次问你。'],
  trusted: ['信任', '工作文件夹里的新建和修改也直接放行。删除、移动、联网、文件夹外的操作，还有来申请的命令，仍然每次问你。'],
  full: ['完全', '所有操作都直接执行，不再问你，包括删除文件、运行命令这类有风险的。每次放行都会留记录。'],
}

async function askTier(input) {
  const result = await core.call('native', { space_id: input && input.space_id })
  const member = result.ok && result.data.members.find((entry) => entry.member_id === input.member_id)
  if (!member || !member.tier) return { ok: false, error: 'no_live_member' }
  if (!TIERS.includes(input.tier)) return { ok: false, error: 'invalid_input' }
  if (TIERS.indexOf(input.tier) <= TIERS.indexOf(member.tier)) return core.setTier(member, input.tier)
  const [name, detail] = LOOSER[input.tier]
  const { response } = await dialog.showMessageBox(win, {
    type: input.tier === 'full' ? 'warning' : 'question',
    title: '成员权限',
    message: `把 ${member.display_name} 的权限放宽到「${name}」？`,
    detail: detail + '\n\n一直有效，直到你改回来，对方换到别的会话也不变。只管这一个成员。',
    buttons: ['取消', `改成「${name}」`],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  })
  return response === 1 ? core.setTier(member, input.tier) : { ok: false, error: 'cancelled' }
}

// ---- connecting a member ----

const YEAR = 365 * 24 * 3600 * 1000
const until = () => new Date(Date.now() + YEAR).toISOString()
const PLATFORM_NAMES = { codex: 'Codex', agy: 'Antigravity' }
let joining = null // { platform, member, done }

// A member's one registration lives in the lobby, whatever space the page shows.
async function registered(member_id) {
  const result = await core.call('native', { space_id: 'lobby' })
  return (result.ok && result.data.members.find((entry) => entry.member_id === member_id)) || null
}

// The page can only ask. That anything is started at all is decided in this window. Only a platform is connected:
// which session the member works in is its own choice.
async function askConnect(input) {
  const platform = input && input.platform
  if (!PLATFORM_NAMES[platform]) return { ok: false, error: 'unsupported_platform' }
  if (connectWin) { connectWin.show(); connectWin.focus(); return { ok: false, error: 'cancelled' } }
  const member = input.member_id ? await registered(input.member_id) : null
  if (input.member_id && !member) return { ok: false, error: 'not_found' }
  return new Promise((resolve) => {
    const mine = { platform, member, done: false }
    const finish = (result) => { if (!mine.done) { mine.done = true; resolve(result) } }
    joining = mine
    connectWin = new BrowserWindow({
      width: 520,
      height: 380,
      minWidth: 400,
      minHeight: 340,
      parent: win || undefined,
      show: !SELFTEST,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: '接入成员 · 枢间',
      icon: path.join(ICON_DIR, 'app-icon-256.png'),
      webPreferences: { preload: path.join(__dirname, 'connect-preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false },
    })
    connectWin.removeMenu()
    connectWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
    connectWin.webContents.on('will-navigate', (event) => event.preventDefault())
    connectWin.on('closed', () => {
      connectWin = null
      if (joining === mine) joining = null
      if (!mine.chosen) finish({ ok: false, error: 'cancelled' })
    })
    mine.go = async () => {
      if (mine.chosen) return
      mine.chosen = true
      if (connectWin) connectWin.close()
      finish(await core.connect({ platform, expires_at: until(), ...(member ? { member_id: member.member_id, binding_rev: member.binding_rev } : {}) }))
    }
    connectWin.loadURL('app://connect/index.html')
  })
}

function fromConnect(event) {
  const frame = event.senderFrame
  return Boolean(connectWin && frame && event.sender === connectWin.webContents && frame === connectWin.webContents.mainFrame && frame.url.startsWith('app://connect/'))
}

async function confirm(message, detail, yes) {
  const { response } = await dialog.showMessageBox(win, { type: 'question', title: '枢间', message, detail, buttons: ['取消', yes], defaultId: 0, cancelId: 0, noLink: true })
  return response === 1
}

// What the page names is looked up again here; the dialog says it in the core's own words.
async function askWork(input) {
  const bench = await core.call('getWorkbench')
  if (!bench.ok) return bench
  const work = bench.data.works.find((entry) => entry.work_id === (input && input.work_id) && entry.origin.space_id === input.space_id)
  if (!work || work.generation !== input.generation) return { ok: false, error: 'work_conflict' }
  if (input.action === 'assign') {
    const member = await registered(input.owner_id)
    if (!member) return { ok: false, error: 'not_connected' }
    if (!await confirm(`把「${work.title}」交给 ${member.display_name}？`, '之后由它负责收尾。原来的负责人还能说话，但不能再替它说做完了。已经说过的话都留着。', '交给它')) return { ok: false, error: 'cancelled' }
  } else if (!await confirm(`结束「${work.title}」？`, '不再提醒谁来接，也不再算谁在做。说过的话和做出来的东西都留着。', '结束')) return { ok: false, error: 'cancelled' }
  return core.controlWork({ ...input, space_id: work.origin.space_id })
}

async function askRenew(input) {
  const member = await registered(input && input.member_id)
  if (!member || !member.binding) return { ok: false, error: 'not_connected' }
  if (!await confirm(`让 ${member.display_name} 继续留在枢间？`, '再有效一年。会话、之前聊的和权限都不变。随时可以断开。', '续一年')) return { ok: false, error: 'cancelled' }
  return core.renew({ member_id: member.member_id, binding_rev: member.binding_rev, expires_at: until() })
}

async function askDisconnect(input) {
  const member = await registered(input && input.member_id)
  if (!member || !member.binding) return { ok: false, error: 'not_connected' }
  if (!await confirm(`断开 ${member.display_name}？`, '对方不再收到这里的消息。说过的话都留着，平台里的会话也不动。\n\n以后可以再接回来，用过的会话还会在清单里。', '断开')) return { ok: false, error: 'cancelled' }
  return core.disconnect({ member_id: member.member_id, binding_rev: member.binding_rev })
}

// A session the user opened in the platform holds what the user said there. A member uses it only after this one yes.
// What is shown comes from the core, read again here; the page only points at the request.
const LIMITS = {
  busy_check_unavailable: (name) => `枢间看不到你是不是正在 ${name} 里用它。`,
  folder_writes_may_bypass_approval: (name) => `它那个文件夹里的文件，${name} 会直接改，不来问你。`,
}
async function askSession(input) {
  const inbox = await core.call('listInbox')
  if (!inbox.ok) return inbox
  const wanted = inbox.data.items.find((item) => item.kind === 'session_access' && item.request_id === (input && input.request_id))
  if (!wanted) return { ok: false, error: 'request_closed' }
  if (!wanted.can_allow) return { ok: false, error: 'busy_check_unavailable' }
  const member = await registered(wanted.member_id)
  if (!member) return { ok: false, error: 'not_connected' }
  const platform = PLATFORM_NAMES[wanted.platform] || wanted.platform
  const detail = [
    `会话：${clip(wanted.title || '没有名称')}`, `文件夹：${clip(wanted.cwd || '没读到')}`, `对方的理由：${clip(wanted.reason || '没有写')}`, '',
    '允许以后，里面原来的内容对方都看得到，在枢间说话时也可能用到。这个会话以后不再问，随时可以在成员页收回。你自己照常可以在那边用它，别和对方同时用就行。',
    ...(wanted.limits || []).map((key) => LIMITS[key] && LIMITS[key](platform)).filter(Boolean),
  ].join('\n')
  if (!await confirm(`让 ${member.display_name} 用你在 ${platform} 里的这个会话？`, detail, '允许')) return { ok: false, error: 'cancelled' }
  return core.allowSession({ request_id: wanted.request_id, member_id: wanted.member_id, revision: wanted.revision })
}

// Taking it back is the stricter way, so it takes effect at once.
async function revokeSession(input) {
  const result = await core.call('memberSessions', { member_id: input && input.member_id, space_id: 'lobby' })
  if (!result.ok) return result
  const found = result.data.sessions.find((entry) => entry.key === input.key)
  return found ? core.revokeSession({ key: found.key, member_id: input.member_id, revision: found.revision }) : { ok: false, error: 'not_found' }
}

// What is shared or forgotten is read here again, so the question says what will really happen.
const SECRET = { said_private: '你当时说过这个不外传。', withdrawn: '你收回过这一条。' }
async function remembered(input) {
  const result = await core.call('readMemory', { id: input && input.id, member_id: input && input.member_id })
  return result.ok && result.data.memory.revision === input.revision ? result.data.memory : null
}
async function shareMemory(input) {
  const memory = await remembered(input)
  if (!memory) return { ok: false, error: 'revision_conflict' }
  const words = String((input && input.text) || '').trim().slice(0, 500)
  if (!words) return { ok: false, error: 'invalid_input' }
  const before = SECRET[memory.private_reason]
  if (!await confirm('把这一句告诉所有成员？', `${words}\n\n${before ? before + '现在共享，所有成员都查得到。' : '以后所有成员都查得到，记录者写明是谁。'}随时可以收回。`, '共享')) return { ok: false, error: 'cancelled' }
  return core.changeMemory({ ...input, text: words }, 'share')
}
async function forgetMemory(input) {
  const memory = await remembered(input)
  if (!memory) return { ok: false, error: 'revision_conflict' }
  if (!await confirm('忘掉这一条？', `${memory.text}\n\n会连同以前的版本一起删掉，不能恢复，以后也不再从原话里记回来。聊天记录不动，平台里聊过的会话可能还知道。`, '忘掉')) return { ok: false, error: 'cancelled' }
  return core.changeMemory(input, 'forget')
}
async function memorySharing(on) {
  const now = await core.call('memorySettings')
  if (!now.ok) return now
  if (on === true && !await confirm('以后私聊里说到的工作，也让其他成员查得到？', '只共享工作要点，写明来自和谁的私聊，不给原话。你说了「别告诉别人」的不共享。', '打开')) return { ok: false, error: 'cancelled' }
  return core.setMemorySharing(on === true, now.data.revision)
}

// Needs no question: it brings back what the user had connected, as it was.
async function reconnect(input) {
  const result = await core.call('native', { space_id: input && input.space_id })
  const member = result.ok && result.data.members.find((entry) => entry.member_id === input.member_id)
  return member ? core.reconnect({ space_id: input.space_id, member_id: member.member_id, binding_rev: member.binding_rev }) : { ok: false, error: 'not_connected' }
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

const CORE_ENTRY = (!app.isPackaged && process.env.PIVOOM_CORE_ENTRY) || path.resolve(__dirname, '..', 'core', 'entry.mjs')
const CORE_TRAY = { connecting: 'connecting', ready: 'normal', stopped: 'stopped' }

// A waiting approval outranks the core's own state, because only the user can move it on.
function refreshTray() {
  setTrayState(core.permissions.length ? 'attention' : unread && core.state.status === 'ready' ? 'unread' : CORE_TRAY[core.state.status])
  buildTrayMenu()
}

// Lobby and direct messages not read yet. Asked for a moment after something changed: what arrives on an open page is
// read at once and needs no mark.
let unread = 0
let decisions = new Set()
let shownNote = null
async function notifyUser(body) {
  if (SELFTEST || !win || win.isFocused() || !Notification.isSupported()) return
  const result = await core.call('getSettings')
  if (!result.ok || result.data.settings.notify.desktop === false) return
  if (shownNote) shownNote.close()
  shownNote = new Notification({ title: '枢间', body, icon: path.join(ICON_DIR, 'app-icon-256.png') })
  shownNote.on('click', showWindow)
  shownNote.show()
}
let counting = null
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
    const open = inbox.ok ? inbox.data.items.filter((item) => ['decision', 'question', 'session_access'].includes(item.kind)).map((item) => item.item_id) : [...decisions]
    const asked = open.some((id) => !decisions.has(id))
    decisions = new Set(open)
    // Approvals open their own window. Nothing that was said is put on the screen of a computer left alone.
    if (asked) notifyUser('有一件事要你决定')
    else if (more) notifyUser(`有 ${unread} 条没读的消息`)
  }, 1500)
}

function spawnCore() {
  if (!fs.existsSync(CORE_ENTRY)) throw Object.assign(new Error('core entry missing'), { code: 'entry_missing' })
  const child = utilityProcess.fork(CORE_ENTRY, [], { serviceName: 'Pivoom Core' })
  return {
    send: (message) => child.postMessage(message),
    onMessage: (fn) => child.on('message', fn),
    onExit: (fn) => child.on('exit', fn),
    kill: () => child.kill(),
  }
}

function toPage(channel, payload) {
  if (win && !win.webContents.isDestroyed()) win.webContents.send(channel, payload)
}

// Only the main frame of our own window, showing our own UI, may reach the core.
function fromOurPage(event) {
  const frame = event.senderFrame
  return Boolean(win && frame && event.sender === win.webContents && frame === win.webContents.mainFrame && frame.url.startsWith('app://ui/'))
}

function startCore() {
  const dataDir = SELFTEST ? process.env.SHELL_SELFTEST_DATA || path.join(app.getPath('temp'), 'pivoom-selftest-core') : path.join(app.getPath('userData'), 'core-v2')
  const bindingFile = app.isPackaged ? null : process.env.PIVOOM_BINDINGS
  core = new CoreHost({ spawn: spawnCore, dataDir, bindings: () => readBindings(bindingFile), platformPaths: () => (!app.isPackaged && process.env.PIVOOM_PLATFORMS ? JSON.parse(process.env.PIVOOM_PLATFORMS) : platformPaths()) })
  core.on('permissions', onPermissions)
  core.on('state', (state) => {
    refreshTray()
    toPage('core:state', state)
  })
  core.on('event', (event) => { toPage('core:event', event); if (event.type !== 'draining') countUnread() })
  ipcMain.handle('core:call', async (event, name, input) => {
    if (!fromOurPage(event)) return { ok: false, status: 0, error: 'forbidden' }
    const result = await core.call(name, input)
    if (name === 'native' && result.ok) for (const member of result.data.members || []) memberNames.set(member.member_id, String(member.display_name))
    return result
  })
  ipcMain.handle('core:control', (event, input) => (fromOurPage(event) ? core.control(input) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('core:waiting', (event) => (fromOurPage(event) ? waitingList() : []))
  ipcMain.handle('core:review-permissions', (event) => { if (fromOurPage(event)) showApproval() })
  ipcMain.handle('core:ask-tier', (event, input) => (fromOurPage(event) ? askTier(input) : { ok: false, error: 'forbidden' }))
  for (const [channel, ask] of [['core:connect', askConnect], ['core:renew', askRenew], ['core:disconnect', askDisconnect], ['core:work-control', askWork], ['core:reconnect', reconnect], ['core:allow-session', askSession], ['core:revoke-session', revokeSession], ['core:share-memory', shareMemory], ['core:forget-memory', forgetMemory], ['core:memory-sharing', memorySharing]]) {
    ipcMain.handle(channel, (event, input) => (fromOurPage(event) ? ask(input) : { ok: false, error: 'forbidden' }))
  }
  ipcMain.handle('connect:about', (event) => (fromConnect(event) && joining ? { name: PLATFORM_NAMES[joining.platform], member: joining.member ? String(joining.member.display_name) : null, until: until() } : null))
  ipcMain.handle('connect:answer', (event, yes) => {
    if (!fromConnect(event) || !joining) return
    if (yes) joining.go()
    else connectWin.close()
  })
  ipcMain.handle('permission:list', (event) => (fromApproval(event) ? permissionList() : []))
  ipcMain.handle('permission:decide', (event, challenge, allow, words) => (fromApproval(event) ? answer(core.requests.find((request) => request.challenge === challenge), allow, words, true) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('core:refuse', (event, ref, words) => (fromOurPage(event) ? answer(core.requests.find((request) => refOf(request) === ref), false, words) : { ok: false, error: 'forbidden' }))
  ipcMain.handle('core:state', (event) => (fromOurPage(event) ? core.state : null))
  powerMonitor.on('resume', () => core.wake())
  core.start()
}

async function selftest() {
  fs.mkdirSync(OUT_DIR, { recursive: true })
  await new Promise((resolve) => win.webContents.once('did-finish-load', resolve))
  await new Promise((resolve) => setTimeout(resolve, 1500))
  report.electron = process.versions.electron
  report.chrome = process.versions.chrome
  report.mainNode = process.versions.node
  report.title = await win.webContents.executeJavaScript('document.title')
  report.messageCount = await win.webContents.executeJavaScript("document.querySelectorAll('.msg-row').length")
  report.preload = await win.webContents.executeJavaScript('typeof window.desktop === "object" ? window.desktop.shell : null')
  report.nodeInRenderer = await win.webContents.executeJavaScript('typeof require')
  report.trayCreated = Boolean(tray)
  report.trayStates = TRAY_STATES.map((state) => { setTrayState(state); return state })
  report.tooltipNormal = (setTrayState('normal'), TRAY_TIPS.normal)
  // Topbar icon motion: the door leaf opens on load and breathes while reconnecting.
  report.doorLeaf = await win.webContents.executeJavaScript("(() => { const m = document.querySelector('.space-mark'); const e = m && m.querySelector('.door-leaf'); if (!e) return null; const cs = getComputedStyle(e); const leafW = Math.round(e.getBoundingClientRect().width * 10) / 10; const frameW = Math.round(m.querySelector('path').getBoundingClientRect().width * 10) / 10; const out = { load: cs.animationName, transformAfterLoad: cs.transform, leafW, frameW }; m.classList.add('is-connecting'); out.connecting = getComputedStyle(e).animationName; m.classList.remove('is-connecting'); return out })()")
  // Leaving the connecting state replays the door opening; let it finish before the screenshot.
  await new Promise((resolve) => setTimeout(resolve, 900))
  report.devMode = await win.webContents.executeJavaScript('window.desktop.devMode')
  // P5: is localStorage under app://ui kept between launches?
  report.storagePreviousRun = await win.webContents.executeJavaScript("localStorage.getItem('shell-probe')")
  await win.webContents.executeJavaScript("localStorage.setItem('shell-probe', String(Date.now()))")
  report.storage = await runCoreCheck()
  for (let i = 0; i < 100 && core.state.status === 'connecting'; i += 1) await new Promise((resolve) => setTimeout(resolve, 100))
  report.core = core.state
  // Goes through the real preload and IPC; with test/fake-core.mjs the core behind it is synthetic.
  report.coreBridge = await win.webContents.executeJavaScript("(async () => { const c = window.desktop.core; const spaces = await c.listSpaces(); const bad = await c.snapshot({ space_id: '../health' }); const saved = await c.postMessage({ space_id: 'lobby', client_request_id: 'selftest-1', body: 'selftest' }); const snap = await c.snapshot({ space_id: 'lobby' }); let direct = 'reached'; try { await fetch('http://127.0.0.1:9/') } catch { direct = 'blocked' } return { state: await c.getState(), spaces: spaces.ok ? spaces.data.spaces.length : spaces.error, badInput: bad.error, saved: saved.ok ? (saved.data.deduplicated ? 'deduplicated' : 'created') : saved.error, savedCount: snap.ok ? snap.data.messages.filter((m) => m.client_request_id === 'selftest-1').length : snap.error, api: Object.keys(c), directFetch: direct } })()")
  const steps = process.env.SHELL_SELFTEST_STEPS || (process.env.PIVOOM_BINDINGS && './test/member-steps.cjs')
  if (steps) report.member = await require(steps)({ win, approval: () => approvalWin, connecting: () => connectWin, dialog, outDir: OUT_DIR })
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

// The installer starts the program with --quit to let a running one finish properly; it never opens anything itself.
const QUIT = '--quit'
if (!app.requestSingleInstanceLock() || process.argv.includes(QUIT)) {
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => (argv.includes(QUIT) ? app.quit() : showWindow()))
  app.whenReady().then(() => {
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
    core.drain().then((result) => {
      drained = true
      if (SELFTEST) fs.writeFileSync(path.join(OUT_DIR, 'selftest-exit.json'), JSON.stringify(result))
      app.quit()
    })
  })
  // Keep running in the tray when all windows are closed.
  app.on('window-all-closed', () => {})
}
