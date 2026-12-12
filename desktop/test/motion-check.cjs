// Plays every motion of the page in a real Electron window, with the invented data of desktop-demo.html, while the
// regions are being rebuilt as they are in use. Clicks come from this script, not from a person.
// Usage: electron desktop/test/motion-check.cjs [--calm]   (--calm: the system asks for reduced motion)
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')

const calm = process.argv.includes('--calm')
const WEB = path.join(__dirname, '..', '..', 'web')
const OUT = path.join(__dirname, '..', 'out')
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' }
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion') // the window sits off screen
if (calm) app.commandLine.appendSwitch('force-prefers-reduced-motion')
app.setPath('userData', fs.mkdtempSync(path.join(app.getPath('temp'), 'pivoom-motion-')))

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const PAGE = `
const $ = (id) => document.getElementById(id)
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const demo = window.desktop.demo
// One reading per frame while work runs and for ms after it.
async function record(read, ms, work) {
  const seen = []
  let on = true
  const frame = () => { seen.push([performance.now(), read()]); if (on) requestAnimationFrame(frame) }
  requestAnimationFrame(frame)
  await wait(50)
  await work()
  await wait(ms)
  on = false
  const steps = seen.slice(1).map(([, value], i) => value - seen[i][1])
  const gaps = seen.slice(1).map(([at], i) => at - seen[i][0]).sort((a, b) => a - b)
  return { frames: gaps.length, gapMedian: +gaps[gaps.length >> 1].toFixed(1), gap95: +gaps[Math.floor(gaps.length * 0.95)].toFixed(1), biggestStep: +Math.max(...steps.map(Math.abs)).toFixed(1), up: steps.filter((step) => step > 0.5).length, down: steps.filter((step) => step < -0.5).length, first: +seen[0][1].toFixed(1), last: +seen.at(-1)[1].toFixed(1) }
}
const noise = (fn) => async () => { const timer = setInterval(() => demo.redraw(), 80); try { await fn() } finally { setTimeout(() => clearInterval(timer), 500) } }
// Follows everything with words in it through one change: how far anything jumps between two frames, and whether
// anything is wrapped anew, which shows as another width or height.
async function watch(scope, work) {
  const parts = [...document.querySelectorAll(scope)].flatMap((root) => [...root.querySelectorAll('*')]).filter((node) => [...node.childNodes].some((child) => child.nodeType === 3 && child.data.trim()) && node.getBoundingClientRect().width)
  const words = parts.map((node) => { const range = document.createRange(); range.selectNodeContents(node); return range })
  const read = () => words.map((range) => { const box = range.getBoundingClientRect(); return [box.left, box.top, box.width, box.height] })
  const frames = [read()]
  let on = true
  const frame = () => { frames.push(read()); if (on) requestAnimationFrame(frame) }
  requestAnimationFrame(frame)
  await work()
  await wait(700)
  on = false
  const worst = { step: 0, sunk: 0, resized: 0, moved: 0 }
  frames.slice(1).forEach((now, i) => now.forEach((box, k) => {
    if (!parts[k].isConnected) return
    const was = frames[i][k]
    const note = (name, value) => { if (value > worst[name]) { worst[name] = +value.toFixed(1); if (value > 1) worst[name + 'Of'] = parts[k].textContent.slice(0, 12) } }
    note('step', Math.abs(box[0] - was[0]))
    note('sunk', Math.abs(box[1] - was[1]))
    note('resized', Math.abs(box[2] - was[2]) + Math.abs(box[3] - was[3]))
    note('moved', Math.abs(box[0] - frames[0][k][0]))
  }))
  return { parts: parts.length, ...worst }
}
const idle = () => document.getAnimations().length
const send = (text) => { $('input').value = text; $('input').dispatchEvent(new Event('input')); $('btn-send').click() }
const key = (name) => [...document.querySelectorAll('[data-key]')].find((node) => node.dataset.key === name)
const button = (label) => [...document.querySelectorAll('button')].find((node) => node.textContent === label && !node.closest('[inert]'))
const rowAt = (text) => [...document.querySelectorAll('.msg-row')].find((node) => node.textContent.includes(text))
const topOf = (text) => rowAt(text).getBoundingClientRect().top
const pickOff = () => { const now = document.querySelector('.desk-item--main[aria-current]'); return Math.abs($('pick').getBoundingClientRect().top - now.getBoundingClientRect().top) }
`

app.whenReady().then(async () => {
  const server = http.createServer((req, res) => {
    const file = path.join(WEB, decodeURIComponent(new URL(req.url, 'http://x').pathname))
    if (!file.startsWith(WEB) || !fs.existsSync(file)) { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }).end(fs.readFileSync(file))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const url = `http://127.0.0.1:${server.address().port}/desktop-demo.html`
  const win = new BrowserWindow({ width: 1280, height: 820, useContentSize: true, x: -4000, y: 0, show: false, webPreferences: { backgroundThrottling: false, sandbox: true } })
  win.showInactive()
  const report = { calm, electron: process.versions.electron, errors: [], steps: {} }
  win.webContents.on('console-message', (details) => { if (['error', 'warning'].includes(details.level) && !/Electron Security Warning|favicon/.test(details.message)) report.errors.push(details.message) })
  const run = (code) => win.webContents.executeJavaScript(`(async () => { ${PAGE}\n${code} })()`, true)
  const step = async (name, code) => { try { report.steps[name] = await run(code) } catch (error) { report.errors.push(`${name}: ${error.message}`) } }
  const shot = async (name) => { const image = await win.webContents.capturePage(); fs.writeFileSync(path.join(OUT, `motion-${calm ? 'calm-' : ''}${name}.png`), image.toPNG()) }
  fs.mkdirSync(OUT, { recursive: true })

  await win.loadURL(url)
  await wait(300)
  await step('start', `const early = document.querySelector('.space-mark').className; await wait(900); return { early, later: document.querySelector('.space-mark').className, idle: idle(), visible: document.visibilityState }`)
  await step('many at once', `demo.arrive('lobby', 14); await wait(40); const rows = idle(); await wait(700); return { movingRightAfter: rows, idle: idle(), atBottom: $('rows').offsetHeight - $('stream').clientHeight - $('stream').scrollTop }`)
  await step('six sent fast', `return { ...(await record(() => topOf('第 14 条'), 1200, noise(async () => { for (let i = 0; i < 6; i += 1) { send('连发 ' + i); await wait(90) } }))), idle: idle(), atBottom: $('rows').offsetHeight - $('stream').clientHeight - $('stream').scrollTop }`)
  await wait(6500)
  await step('one sent', `return record(() => topOf('连发 5'), 500, noise(async () => send('就一条')))`)
  await wait(6500)
  await step('reading older messages', `$('stream').scrollTop = 200; await wait(80); const seen = await record(() => topOf('第 3 条'), 500, noise(async () => { demo.arrive('lobby', 2); await wait(120); demo.arrive('lobby', 1) })); return { ...seen, jump: $('jump').textContent, shown: !$('jump').classList.contains('hidden') }`)
  await step('to the newest', `$('jump').click(); await wait(300); return { atBottom: $('rows').offsetHeight - $('stream').clientHeight - $('stream').scrollTop, hidden: $('jump').classList.contains('hidden'), idle: idle() }`)
  await shot('lobby')
  await step('selection', `const order = ['s:room_trip', 's:room_notes', 'inbox', 's:lobby', 's:direct_claude', 's:room_trip', 'inbox', 's:room_notes']; const seen = await record(() => $('pick').getBoundingClientRect().top, 600, noise(async () => { for (const each of order) { key(each).click(); await wait(110) } })); return { ...seen, off: pickOff(), idle: idle() }`)
  await step('new room and back', `document.querySelector('[aria-label="新建房间"]').click(); await wait(60); const there = { hidden: $('pick').classList.contains('hidden'), moving: idle() }; key('s:lobby').click(); await wait(30); const back = { offAtOnce: pickOff(), moving: idle() }; await wait(500); return { there, back }`)
  await step('panel opens', `key('m:mem_claude').focus(); const seen = await record(() => document.querySelector('.msg-row').getBoundingClientRect().left, 700, noise(async () => key('m:mem_claude').click())); return { ...seen, panelLeft: $('panel').getBoundingClientRect().left, focus: document.activeElement.id, idle: idle(), gaps: $('rows').offsetHeight - $('stream').clientHeight - $('stream').scrollTop }`)
  await shot('panel')
  await step('another member', `key('m:mem_gpt').click(); await wait(20); const left = $('panel').getBoundingClientRect().left; await wait(400); return { left, title: $('panel-title').textContent, idle: idle() }`)
  await step('panel closes', `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(20); const inert = $('panel').inert; await wait(700); return { inert, hidden: $('panel').classList.contains('hidden'), focus: document.activeElement.dataset.key, style: $('panel').getAttribute('style'), idle: idle() }`)
  await step('panel turned back eight times', `return { ...(await record(() => ($('panel').classList.contains('hidden') ? innerWidth : $('panel').getBoundingClientRect().left), 800, noise(async () => { for (let i = 0; i < 8; i += 1) { key('m:mem_claude').click(); await wait(110) } }))), hidden: $('panel').classList.contains('hidden'), idle: idle() }`)
  for (const [name, code] of [['open', `key('m:mem_claude').click()`], ['close', `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`]]) {
    await step('words while the panel should ' + name, `return watch('#stage', async () => ${code})`)
  }
  for (const name of ['fold', 'unfold']) {
    await step('words while the directory should ' + name, `const icons = [...document.querySelectorAll('#nav-column .desk-avatar, #nav-column .desk-mark, .space-mark')].map((node) => node.getBoundingClientRect()).flatMap((box) => [box.left, box.top]); const seen = await watch('#stage', async () => key('rail').click()); const after = [...document.querySelectorAll('#nav-column .desk-avatar, #nav-column .desk-mark, .space-mark')].map((node) => node.getBoundingClientRect()).flatMap((box) => [box.left, box.top]); return { ...seen, icons: Math.max(...icons.map((at, i) => Math.abs(at - after[i]))), edge: $('nav-column').getBoundingClientRect().right, idle: idle() }`)
    if (name === 'fold') await step('titles beside the icons', `return [...document.querySelectorAll('.desk-nav__title, .desk-fold')].map((node) => { const range = document.createRange(); range.selectNodeContents(node.firstChild); const box = range.getBoundingClientRect(); return { text: node.firstChild.textContent, right: box.right, height: box.height, seen: getComputedStyle(node).visibility === 'visible' && getComputedStyle(node).opacity === '1' } })`)
    await shot(name)
  }
  // A real pointer from here on, so capture, hit testing and the click after a drag are the browser's own.
  const mouse = (type, x, y, held = true) => win.webContents.sendInputEvent({ type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: type === 'mouseMove' ? 0 : 1, modifiers: type === 'mouseMove' && held ? ['leftButtonDown'] : [] })
  const middle = (code) => run(`const box = (${code}).getBoundingClientRect(); return { x: box.left + Math.min(box.width / 2, 60), y: box.top + box.height / 2, left: box.left, top: box.top, height: box.height }`)
  const ids = (list) => run(`return [...document.querySelectorAll('[data-sort="${list}"]')].map((node) => node.dataset.id)`)
  const drag = async (from, y, each) => {
    mouse('mouseMove', from.x, from.y, false)
    mouse('mouseDown', from.x, from.y)
    for (let i = 1; i <= 12; i += 1) { mouse('mouseMove', from.x, from.y + ((y - from.y) * i) / 12); await wait(16); if (i === 6) await each?.() }
    await wait(300)
  }
  const play = async (name, work) => { try { report.steps[name] = await work() } catch (error) { report.errors.push(`${name}: ${error.message}`) } }
  await play('one button for the details', async () => {
    const at = await middle(`$('panel-toggle')`)
    mouse('mouseMove', at.x, at.y, false)
    const states = []
    let off = 0
    for (let i = 0; i < 6; i += 1) {
      mouse('mouseDown', at.x, at.y)
      mouse('mouseUp', at.x, at.y)
      await wait(i < 4 ? 90 : 700)
      const now = await run(`const box = $('panel-toggle').getBoundingClientRect(); return { left: box.left, top: box.top, open: Boolean($('desk').classList.contains('with-panel')), hit: Boolean(document.elementFromPoint(${at.x}, ${at.y})?.closest('#panel-toggle')) }`)
      off = Math.max(off, Math.abs(now.left - at.left), Math.abs(now.top - at.top), now.hit ? 0 : 99)
      states.push(now.open)
    }
    return { off, states }
  })
  await play('an entry dragged down', async () => {
    const before = await ids('members')
    const from = await middle(`document.querySelector('li[data-id="${before[0]}"]')`)
    const to = await middle(`document.querySelector('li[data-id="${before[2]}"]')`)
    let mid = null
    await drag(from, to.y + 4, async () => { await run('demo.redraw()') })
    mid = await run(`return [...document.querySelectorAll('li[data-sort="members"]')].map((node) => Math.round(new DOMMatrix(getComputedStyle(node).transform).f))`)
    await shot('drag-entry')
    const seen = run(`return watch('#nav', async () => {})`)
    mouse('mouseUp', from.x, to.y + 4)
    await seen
    await wait(300)
    return { before, mid, after: await ids('members'), opened: await run(`return !$('panel').classList.contains('hidden')`), lifted: await run(`return document.querySelectorAll('.is-lifted, .is-sorting, .is-dragging').length`), idle: await run('return idle()') }
  })
  await play('a group dragged up', async () => {
    const before = await ids('groups')
    const from = await middle(`document.querySelector('[data-sort="groups"][data-id="members"] .desk-nav__title')`)
    const to = await middle(`document.querySelector('[data-sort="groups"][data-id="${before[0]}"]')`)
    await drag(from, to.top + 6)
    await shot('drag-group')
    mouse('mouseUp', from.x, to.top + 6)
    await wait(700)
    return { before, after: await ids('groups'), lifted: await run(`return document.querySelectorAll('.is-lifted, .is-sorting, .is-dragging').length`), off: await run('return pickOff()'), idle: await run('return idle()') }
  })
  await play('a drag given up', async () => {
    const before = await ids('members')
    const from = await middle(`document.querySelector('li[data-id="${before[0]}"]')`)
    await drag(from, from.y + 80)
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    await wait(50)
    mouse('mouseUp', from.x, from.y + 80)
    await wait(700)
    return { before, after: await ids('members'), lifted: await run(`return document.querySelectorAll('.is-lifted, .is-sorting, .is-dragging').length`), idle: await run('return idle()') }
  })
  await step('moved by keys', `const list = () => [...document.querySelectorAll('li[data-sort="members"]')].map((node) => node.dataset.id); const before = list(); key('m:' + before[0]).focus(); document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true })); await wait(700); return { before, after: list(), focus: document.activeElement.dataset.key, idle: idle() }`)
  await play('the order after a restart', async () => {
    const was = [await ids('groups'), await ids('members')]
    await win.loadURL(url)
    await wait(1200)
    return { was, now: [await ids('groups'), await ids('members')] }
  })
  await step('directory turned back five times', `const seen = await record(() => $('nav-column').getBoundingClientRect().right, 800, noise(async () => { for (let i = 0; i < 5; i += 1) { key('rail').click(); await wait(110) } })); return { ...seen, rail: $('nav-column').classList.contains('is-rail'), idle: idle() }`)
  await step('panel beside the folded directory', `key('m:mem_gpt').click(); await wait(700); return 'open'`)
  await shot('fold-panel')
  await step('both back', `key('m:mem_gpt').click(); key('rail').click(); await wait(800); return { edge: $('nav-column').getBoundingClientRect().right, sliding: $('desk').classList.contains('is-sliding'), idle: idle() }`)
  await step('something to answer', `for (let i = 0; i < 3; i += 1) { send('连发 ' + i); await wait(90) } await wait(6500); return { idle: idle() }`)
  await step('flash', `const quote = [...document.querySelectorAll('.msg-quote')][0]; if (!quote) return 'no quote'; quote.click(); await wait(600); demo.redraw(); await wait(60); const lit = document.querySelectorAll('.desk-flash').length; const at = document.getAnimations()[0]?.currentTime; await wait(1100); return { lit, at: Math.round(at), idle: idle() }`)
  await step('dropout of 200 ms', `demo.link('connecting'); const words = $('core-status').textContent; const names = new Set(); for (let i = 0; i < 5; i += 1) { names.add(document.querySelector('.space-mark').className); await wait(40) } demo.link('ready'); for (let i = 0; i < 12; i += 1) { names.add(document.querySelector('.space-mark').className); await wait(40) } return { words, after: $('core-status').textContent, door: [...names], banners: document.querySelectorAll('#notices .notice-card').length }`)
  await step('sent while away', `$('stream').scrollTop = 1e6; await wait(50); demo.link('connecting'); send('断线时说的'); await wait(1200); return { door: document.querySelector('.space-mark').className, banner: $('notices').textContent, last: document.querySelector('.msg-row:last-child').textContent, replying: document.querySelector('#rows').textContent.includes('正在'), moving: idle() }`)
  await shot('away')
  await step('long outage', `await wait(6200); return { door: document.querySelector('.space-mark').className, moving: idle() }`)
  await step('back', `demo.link('ready'); await wait(100); const door = document.querySelector('.space-mark').className; await wait(900); return { door, later: document.querySelector('.space-mark').className, banners: document.querySelectorAll('.notice-card').length, waiting: document.querySelectorAll('.desk-pending').length }`)
  await step('core stopped', `demo.link('stopped'); await wait(700); const out = { door: document.querySelector('.space-mark').className, moving: idle(), banner: $('notices').textContent }; demo.link('ready'); await wait(900); return out`)
  await step('inbox', `key('inbox').click(); await wait(200); demo.ask('新来的一项'); await wait(30); const entering = idle(); await wait(500); const order = [...document.querySelectorAll('#view .desk-card h3')].map((node) => node.textContent); demo.done('i1'); await wait(60); const mid = { ghosts: document.querySelectorAll('[inert][aria-hidden]').length, guarded: $('view').style.pointerEvents }; await wait(600); return { entering, order, mid, after: { cards: document.querySelectorAll('#view .desk-card').length, ghosts: document.querySelectorAll('[inert][aria-hidden]').length, guarded: $('view').style.pointerEvents, idle: idle() } }`)
  await step('news on another page', `demo.arrive('direct_claude', 1); key('s:lobby').click(); await wait(300); key('inbox').click(); await wait(400); demo.arrive('lobby', 1); await wait(60); const first = idle(); demo.arrive('lobby', 1); await wait(700); const then = idle(); return { first, then }`)
  const dialogStep = (open) => `const mark = key('settings').querySelector('.desk-mark').getBoundingClientRect(); const from = { x: mark.left + mark.width / 2, y: mark.top + mark.height / 2 }; const frames = []; let on = true; const frame = () => { const box = $('dialog').getBoundingClientRect(); if (box.width) frames.push([box.width, Math.hypot(box.left + box.width / 2 - from.x, box.top + box.height / 2 - from.y)]); if (on) requestAnimationFrame(frame) }; ${open ? "key('settings').click()" : "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))"}; frame(); await wait(800); on = false; const end = ${open ? 'frames[0]' : 'frames.at(-1)'}; return { width: Math.round(end[0]), away: Math.round(end[1]), widest: Math.round(Math.max(...frames.map(([width]) => width))), hidden: $('dialog').classList.contains('hidden'), focus: document.activeElement.id || document.activeElement.dataset.key, behind: $('desk').inert, idle: idle() }`
  await step('settings come out', dialogStep(true))
  await step('settings go back', dialogStep(false))
  await step('settings half way', `key('settings').click(); await wait(90); return true`)
  await shot('settings-opening')
  await step('switch', `await wait(400); const box = () => key('desktop'); const left = () => box().nextElementSibling.getBoundingClientRect().left - box().getBoundingClientRect().left; const on = left(); const seen = await record(left, 500, async () => box().click()); demo.failNext(); box().click(); await wait(500); return { on, seen, after: left(), checked: box().checked, words: document.querySelector('.desk-problem')?.textContent, idle: idle() }`)
  await shot('settings')
  await step('settings while away', `demo.link('connecting'); await wait(600); const closed = key('desktop').disabled; demo.link('ready'); await wait(900); const open = !key('desktop').disabled; $('dialog-close').click(); await wait(600); return { closed, open, gone: $('dialog').classList.contains('hidden'), idle: idle() }`)
  win.setContentSize(900, 760)
  await wait(400)
  await step('narrow panel', `key('s:lobby').click(); await wait(300); const column = $('rows').getBoundingClientRect().left; key('m:mem_claude').click(); await wait(60); const moved = $('rows').getBoundingClientRect().left - column; await wait(600); const open = { shade: getComputedStyle($('shade')).display, opacity: getComputedStyle($('shade')).opacity, left: $('panel').getBoundingClientRect().left }; $('shade').click(); await wait(700); return { moved, open, shade: getComputedStyle($('shade')).display, panel: $('panel').classList.contains('hidden') }`)
  await step('narrow panel picture', `key('m:mem_claude').click(); await wait(700); return 'open'`)
  await shot('narrow')
  win.setContentSize(600, 760)
  await wait(400)
  await step('drawer', `$('menu').click(); await wait(20); const start = $('nav-column').getBoundingClientRect().left; await wait(700); const open = { left: $('nav-column').getBoundingClientRect().left, panelGone: $('panel').classList.contains('hidden'), focus: document.activeElement.dataset.key, off: pickOff(), shade: getComputedStyle($('shade')).opacity }; return { start, open }`)
  await shot('drawer')
  await step('drawer closes', `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(700); return { gone: getComputedStyle($('nav-column')).display, focus: document.activeElement.id, shade: getComputedStyle($('shade')).display, idle: idle() }`)
  win.setContentSize(1280, 820)
  await wait(400)
  await step('wide again', `return { nav: getComputedStyle($('nav-column')).display, left: $('nav-column').getBoundingClientRect().left, inert: $('nav-column').inert, off: pickOff() }`)
  // What has to hold whatever the numbers are.
  const seen = report.steps
  const must = (name, holds) => { if (!holds) report.errors.push('failed: ' + name) }
  const look = (value, at = '') => { for (const [key, entry] of Object.entries(value || {})) if (key === 'idle') must(`${at} nothing left running`, entry === 0); else if (entry && typeof entry === 'object') look(entry, `${at} ${key}`) }
  look(seen)
  for (const name of ['many at once', 'six sent fast', 'to the newest']) must(name + ' at the bottom', Math.abs(seen[name]?.atBottom) < 2)
  must('older messages stay put', seen['reading older messages']?.biggestStep === 0 && seen['reading older messages'].shown)
  must('old messages only rise', seen['six sent fast']?.up === 0 && seen['one sent']?.up === 0)
  if (!calm) for (const name of ['six sent fast', 'one sent', 'selection', 'panel opens', 'panel turned back eight times']) must(name + ' without a jump', seen[name]?.biggestStep < 40)
  for (const [name, value] of Object.entries(seen)) if (name.startsWith('words while')) must(name + ': nothing jumps or is wrapped anew', value.resized < 1 && value.sunk < 1 && value.moved > 50 && (calm || value.step < 40))
  must('icons stay where they are', seen['words while the directory should fold']?.icons < 1)
  must('the titles stay beside the icons', seen['titles beside the icons']?.length >= 3 && seen['titles beside the icons'].every((title) => title.seen && title.right < 54 && title.height < 24))
  const toggled = seen['one button for the details']
  must('the details button stays under the pointer', toggled?.off < 0.5 && toggled.states.join() === 'true,false,true,false,true,false')
  const entry = seen['an entry dragged down']
  must('an entry moves and the others make way', entry && entry.after.join() === [entry.before[1], entry.before[2], entry.before[0], ...entry.before.slice(3)].join() && entry.mid[1] < -20 && entry.mid[2] < -20 && !entry.mid[3])
  must('a drag opens nothing and leaves nothing behind', entry?.opened === false && [entry, seen['a group dragged up'], seen['a drag given up']].every((each) => each?.lifted === 0))
  must('a group moves as one', seen['a group dragged up']?.after[0] === 'members' && seen['a group dragged up'].off < 1)
  must('a drag given up changes nothing', seen['a drag given up']?.after.join() === seen['a drag given up']?.before.join())
  must('keys move an entry', seen['moved by keys']?.after[1] === seen['moved by keys']?.before[0] && seen['moved by keys'].focus === 'm:' + seen['moved by keys'].before[0])
  must('the order survives a restart', JSON.stringify(seen['the order after a restart']?.was) === JSON.stringify(seen['the order after a restart']?.now))
  for (const name of ['settings come out', 'settings go back']) must(name + ' at their entry', seen[name] && (calm || (seen[name].width < 260 && seen[name].away < 160)) && seen[name].widest < 760)
  must('settings keep the focus', seen['settings come out']?.focus === 'dialog-close' && seen['settings come out'].behind && seen['settings go back']?.focus === 'settings' && seen['settings go back'].hidden && !seen['settings go back'].behind)
  must('a short dropout shows nothing', seen['dropout of 200 ms']?.door.length === 1)
  must('the door stops breathing', seen['long outage']?.door.includes('is-ajar') && seen['long outage'].moving === 0)
  must('a failed switch goes back and says so', seen.switch?.checked === false && seen.switch.after === 2 && Boolean(seen.switch.words))
  fs.writeFileSync(path.join(OUT, `motion${calm ? '-calm' : ''}.json`), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 1))
  server.close()
  app.exit(report.errors.length ? 1 : 0)
})
