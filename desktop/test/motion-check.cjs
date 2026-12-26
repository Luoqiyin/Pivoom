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
  return { frames: gaps.length, gapMedian: +gaps[gaps.length >> 1].toFixed(1), gap95: +gaps[Math.floor(gaps.length * 0.95)].toFixed(1), biggestStep: +Math.max(...steps.map(Math.abs)).toFixed(1), upMost: +Math.max(...steps).toFixed(2), up: steps.filter((step) => step > 0.5).length, down: steps.filter((step) => step < -0.5).length, first: +seen[0][1].toFixed(1), last: +seen.at(-1)[1].toFixed(1) }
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
const button = (label) => [...document.querySelectorAll('button')].find((node) => (node.textContent === label || node.getAttribute('aria-label') === label) && !node.closest('[inert]'))
const rowAt = (text) => [...document.querySelectorAll('.msg-row')].find((node) => node.textContent.includes(text))
const topOf = (text) => rowAt(text).getBoundingClientRect().top
const ROOM = () => document.querySelector('.desk-item--main[aria-current]').dataset.key.slice(2)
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
  // Says how far it got, should a step never end.
  const step = async (name, code) => { fs.writeFileSync(path.join(OUT, 'motion-step.txt'), name); try { report.steps[name] = await run(code) } catch (error) { report.errors.push(`${name}: ${error.message}`) } }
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
  await step('reading older messages', `$('stream').scrollTop = 200; await wait(80); const seen = await record(() => topOf('第 3 条'), 500, noise(async () => { demo.arrive('lobby', 2); await wait(120); demo.arrive('lobby', 1) })); return { ...seen, jump: $('jump').textContent, title: $('jump').title, shown: !$('jump').classList.contains('hidden') }`)
  await shot('unread')
  await step('to the first unread', `const inView = () => { const at = document.querySelector('.desk-line').getBoundingClientRect(); const box = $('stream').getBoundingClientRect(); return at.top >= box.top && at.bottom <= box.bottom }; $('jump').click(); await wait(700); return { seen: inView(), hidden: $('jump').classList.contains('hidden'), atBottom: $('rows').offsetHeight - $('stream').clientHeight - $('stream').scrollTop < 48, idle: idle() }`)
  await step('only scrolled up', `$('stream').scrollTop = 200; await wait(400); const out = { jump: !$('jump').classList.contains('hidden'), words: $('jump').textContent }; const way = await record(() => document.querySelector('.msg-row:last-child').getBoundingClientRect().bottom, 600, async () => $('jump').click()); return { ...out, after: !$('jump').classList.contains('hidden'), way, idle: idle() }`)
  await step('back after missing some', `const inView = () => { const at = document.querySelector('.desk-line').getBoundingClientRect(); const box = $('stream').getBoundingClientRect(); return at.top >= box.top && at.bottom <= box.bottom }; key('inbox').click(); await wait(300); demo.arrive('lobby', 14); await wait(300); key('s:lobby').click(); await wait(500); return { there: inView(), words: $('jump').textContent, title: $('jump').title, idle: idle() }`)
  await shot('unread-line')
  await step('and on to the newest', `$('jump').click(); await wait(800); return { atBottom: $('rows').offsetHeight - $('stream').clientHeight - $('stream').scrollTop, hidden: $('jump').classList.contains('hidden'), idle: idle() }`)
  await step('reading again', `$('stream').scrollTop = 200; await wait(700); return { idle: idle() }`)
  await step('to the newest', `$('jump').click(); await wait(700); return { atBottom: $('rows').offsetHeight - $('stream').clientHeight - $('stream').scrollTop, hidden: $('jump').classList.contains('hidden'), idle: idle() }`)
  await shot('lobby')
  await step('selection', `const order = ['s:room_trip', 's:room_notes', 'inbox', 's:lobby', 's:direct_claude', 's:room_trip', 'inbox', 's:room_notes']; const seen = await record(() => $('pick').getBoundingClientRect().top, 600, noise(async () => { for (const each of order) { key(each).click(); await wait(110) } })); return { ...seen, off: pickOff(), idle: idle() }`)
  await step('stopped, resumed, taken up again', `key('s:room_trip').click(); await wait(400); const under = (text) => [...(rowAt(text)?.querySelectorAll('.desk-attempt') || [])].map((node) => node.textContent + [...node.querySelectorAll('button[aria-label]')].map((b) => b.getAttribute('aria-label')).join('')); button('做到检查点再停').click(); await wait(100); for (const text of ['排队一', '排队二']) { send('@Gemini ' + text); await wait(120) } await wait(3700); const paused = under('适合拍照'); const held = under('排队一'); button('恢复').click(); await wait(300); const resumed = under('适合拍照'); button('接着做').click(); await wait(400); const after = under('适合拍照'); await wait(14000); const asked = rowAt('接着做：标第三处')?.textContent || ''; const ends = ['排队一', '排队二'].map(under); key('s:lobby').click(); await wait(400); return { paused, held, resumed, after, asked, ends, idle: idle() }`)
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
    if (name === 'fold') {
      await step('everything in the middle', `return [...document.querySelectorAll('#nav-column .space-mark, #nav-column .desk-fold .desk-mark, #nav-column .desk-light, #nav-column .desk-item')].map((node) => { const box = (node.matches('.desk-item') ? node.querySelector('.desk-tile, .desk-avatar, .desk-mark') : node).getBoundingClientRect(); return { text: node.textContent.trim().slice(0, 8), middle: +(box.left + box.width / 2).toFixed(1), right: box.right } })`)
    }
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
  await play('who is marked after @', async () => {
    const marked = () => run(`return [...$('picker').children].map((node) => node.getAttribute('aria-selected')).indexOf('true')`)
    const press = async (keyCode) => { win.webContents.sendInputEvent({ type: 'keyDown', keyCode }); await wait(60); return marked() }
    mouse('mouseMove', 700, 300, false)
    await run(`$('input').focus(); $('input').value = '@'; $('input').dispatchEvent(new Event('input'))`)
    await wait(60)
    const seen = { count: await run(`return $('picker').children.length`), first: await marked(), under: [] }
    for (const i of [2, 0, 1]) {
      const at = await middle(`$('picker').children[${i}]`)
      mouse('mouseMove', at.x, at.y, false)
      await wait(80)
      seen.under.push(await marked())
    }
    await shot('mention')
    mouse('mouseMove', 700, 300, false)
    await wait(80)
    seen.away = await marked()
    seen.down = await press('Down')
    seen.up = await press('Up')
    // With nobody marked, one Enter takes the first.
    await run(`$('input').value = '@'; $('input').dispatchEvent(new Event('input'))`)
    await press('Enter')
    seen.closed = await run(`return $('picker').classList.contains('hidden')`)
    seen.value = await run(`const value = $('input').value; $('input').value = ''; $('input').dispatchEvent(new Event('input')); return value`)
    return seen
  })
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
  // A pinned room stays on top, whatever is dragged where; pinned ones change places among themselves.
  const choose = (id, words) => run(`key('s:${id}').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 200 })); const entry = [...document.querySelectorAll('.desk-popmenu button')].find((node) => node.textContent === '${words}'); entry.click(); await wait(500); return !document.querySelector('.desk-popmenu')`)
  await play('a pinned room stays on top', async () => {
    const order = () => run(`return [...document.querySelectorAll('.desk-group[data-id="rooms"] li')].map((node) => node.dataset.id)`)
    const before = await order()
    const from = await middle(`document.querySelector('li[data-id="${before[1]}"]')`)
    const to = await middle(`document.querySelector('li[data-id="${before[0]}"]')`)
    await drag(from, to.y - 6)
    mouse('mouseUp', from.x, to.y - 6)
    await wait(700)
    const after = await order()
    const closed = await choose('room_notes', '置顶')
    return { before, after, closed, pinned: await ids('rooms:pinned'), signs: await run(`return document.querySelectorAll('#nav .desk-sign--pin').length`), idle: await run('return idle()') }
  })
  for (const how of ['with words', 'as icons']) await play('rooms change places ' + how, async () => {
    if (how === 'as icons') { await run(`key('rail').click()`); await wait(700) }
    const before = await ids('rooms:pinned')
    const from = await middle(`document.querySelector('li[data-id="${before[1]}"]')`)
    const to = await middle(`document.querySelector('li[data-id="${before[0]}"]')`)
    const x = { ...from, x: 28 }
    await drag(x, to.y - 6)
    await shot(how === 'as icons' ? 'drag-rail' : 'drag-room')
    mouse('mouseUp', x.x, to.y - 6)
    await wait(700)
    return { before, after: await ids('rooms:pinned'), idle: await run('return idle()') }
  })
  await play('a group dragged as icons', async () => {
    const before = await ids('groups')
    const from = await middle(`document.querySelector('[data-id="direct"] .desk-fold__name')`)
    const to = await middle(`document.querySelector('[data-sort="groups"][data-id="rooms"]')`)
    await drag({ ...from, x: 28 }, to.top + 4)
    await shot('drag-rail-group')
    mouse('mouseUp', 28, to.top + 4)
    await wait(700)
    const after = await ids('groups')
    await run(`key('rail').click()`)
    await wait(700)
    return { before, after, lifted: await run(`return document.querySelectorAll('.is-lifted, .is-sorting, .is-dragging').length`), idle: await run('return idle()') }
  })
  await step('groups closed and opened', `const out = []; for (const name of ['rooms', 'inner', 'direct', 'members', 'archived']) { const group = () => document.querySelector('[data-sort="groups"][data-id="' + name + '"]'); const next = () => group().nextElementSibling; const open = () => Boolean(group().querySelector('.desk-list')); const was = open(); const go = () => key('f:' + name).click(); const turn = async () => (next() ? (await record(() => next().getBoundingClientRect().top, 600, noise(async () => go()))).biggestStep : (go(), await wait(700), 0)); const first = await turn(); const then = open(); const second = await turn(); out.push({ name, was, then, back: open(), step: Math.max(first, second) }) } return { groups: out, off: pickOff(), focus: document.activeElement?.dataset.key, sorting: document.querySelectorAll('.is-sorting').length, idle: idle() }`)
  await step('a chosen room moves with its group', `key('s:room_trip').click(); await wait(400); key('f:members').scrollIntoView({ block: 'nearest' }); const seen = []; const place = () => { const item = key('s:room_trip').getBoundingClientRect(); const pick = $('pick').getBoundingClientRect(); seen.push(getComputedStyle($('pick')).visibility === 'hidden' ? 0 : Math.abs(pick.top - item.top)) }; let on = true; const frame = () => { if (!on) return; place(); requestAnimationFrame(frame) }; frame(); key('f:direct').click(); await wait(150); key('f:direct').click(); await wait(600); on = false; key('s:lobby').click(); await wait(400); return { worst: Math.max(...seen), idle: idle() }`)
  await step('something new in a closed group', `key('f:direct').click(); await wait(400); demo.arrive('direct_claude', 1); await wait(200); const said = Boolean(key('f:direct').querySelector('.desk-dot')); return { said, idle: idle() }`)
  await shot('closed-group')
  await step('every dot beside the icons', `key('f:inner').scrollIntoView({ block: 'nearest' }); key('rail').click(); await wait(700); return [...document.querySelectorAll('#nav .desk-alert')].map((node) => { const box = node.getBoundingClientRect(); const x = box.left + box.width / 2; return { of: node.parentElement.textContent.slice(0, 6), left: box.left, right: box.right, edge: $('nav-column').getBoundingClientRect().right, seen: getComputedStyle(node).opacity === '1' } })`)
  await shot('closed-group-rail')
  await play('a heading under the pointer', async () => {
    const colour = () => run(`return getComputedStyle(key('f:members').closest('.desk-nav__head'), '::before').backgroundColor`)
    await run(`key('rail').click()`)
    await wait(700)
    const at = await middle(`key('f:members')`)
    mouse('mouseMove', 700, 300, false)
    await wait(80)
    const before = await colour()
    mouse('mouseMove', at.x, at.y, false)
    await wait(80)
    const under = await colour()
    await shot('heading')
    return { before, under }
  })
  await step('opened again', `key('f:direct').click(); await wait(500); return { idle: idle() }`)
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
    const folds = () => run(`return [...document.querySelectorAll('.desk-fold')].map((node) => node.getAttribute('aria-expanded'))`)
    await run(`key('f:rooms').click(); key('f:archived').click()`)
    await wait(700)
    const was = [await ids('groups'), await ids('members'), await folds()]
    await win.loadURL(url)
    await wait(1200)
    return { was, now: [await ids('groups'), await ids('members'), await folds()] }
  })
  await step('groups as before', `key('f:rooms').click(); key('f:archived').click(); await wait(700); return { idle: idle() }`)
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
  await step('the light', `const lamp = () => getComputedStyle(document.querySelector('.desk-light')).backgroundColor; const seen = {}; for (const state of ['connecting', 'stopped', 'ready']) { demo.link(state); await wait(400); seen[state] = [lamp(), $('core-text').textContent] } await wait(900); return seen`)
  await step('core stopped', `demo.link('stopped'); await wait(700); const out = { door: document.querySelector('.space-mark').className, moving: idle(), banner: $('notices').textContent }; demo.link('ready'); await wait(900); return out`)
  await step('inbox', `key('inbox').click(); await wait(200); demo.ask(); await wait(30); const entering = idle(); await wait(500); const order = [...document.querySelectorAll('#view .desk-card h3')].map((node) => node.textContent); demo.done('i1'); await wait(60); const mid = { ghosts: document.querySelectorAll('[inert][aria-hidden]').length, guarded: $('view').style.pointerEvents }; await wait(600); return { entering, order, mid, after: { cards: document.querySelectorAll('#view .desk-card').length, ghosts: document.querySelectorAll('[inert][aria-hidden]').length, guarded: $('view').style.pointerEvents, idle: idle() } }`)
  await step('news on another page', `demo.arrive('direct_claude', 1); key('s:lobby').click(); await wait(300); key('inbox').click(); await wait(400); demo.arrive('lobby', 1); await wait(60); const first = idle(); demo.arrive('lobby', 1); await wait(700); const then = idle(); return { first, then }`)
  const LINE = `const lineIn = () => { const at = document.querySelector('.desk-line')?.getBoundingClientRect(); const box = $('stream').getBoundingClientRect(); return Boolean(at) && at.top >= box.top && at.bottom <= box.bottom }; const rows = () => $('rows').querySelectorAll('[data-message]').length`
  await step('back after hundreds', `${LINE}; demo.arrive('room_notes', 450); await wait(300); key('s:room_notes').click(); await wait(900); return { first: lineIn(), rows: rows(), words: $('jump').textContent, idle: idle() }`)
  await step('back after more than a click fetches', `${LINE}; key('s:lobby').click(); await wait(300); demo.arrive('room_trip', 1500); await wait(300); const at = performance.now(); key('s:room_trip').click(); while (!rows()) await wait(10); await wait(50); const took = Math.round(performance.now() - at); await wait(700); return { took, line: lineIn(), atBottom: $('rows').offsetHeight - $('stream').clientHeight - $('stream').scrollTop, dot: Boolean(key('s:room_trip').querySelector('.desk-dot')), idle: idle() }`)
  await step('reading further and further up', `${LINE}; const places = []; let worst = 0; for (let i = 0; i < 60 && !document.querySelector('.desk-line'); i += 1) { const stream = $('stream'); stream.scrollTop = 500; const row = [...$('rows').children].find((node) => node.offsetTop + node.offsetHeight > stream.scrollTop); const words = row.textContent; const was = row.getBoundingClientRect().top; await wait(120); const now = [...$('rows').children].find((node) => node.textContent === words).getBoundingClientRect().top; worst = Math.max(worst, Math.abs(now - was)); places.push(rows()) } return { places, worst, found: Boolean(document.querySelector('.desk-line')), idle: idle() }`)
  await step('to the words a room came from', `key('s:room_trip').click(); $('jump').click(); await wait(500); if (!button('看原话')) $('panel-toggle').click(); await wait(400); button('看原话').click(); await wait(700); const row = rowAt('周末想出去走走'); const box = row.getBoundingClientRect(); const view = $('stream').getBoundingClientRect(); return { there: $('space-title').textContent, seen: box.top >= view.top && box.bottom <= view.bottom, lit: Boolean(row.querySelector('.desk-flash')), link: [...row.querySelectorAll('button')].some((node) => node.textContent === '周末去哪玩') }`)
  await shot('opened-from')
  await step('a room from a message', `rowAt('我补一句').querySelector('[data-key^="n:"]').click(); await wait(400); const source = $('view').textContent.includes('我补一句'); $('view').querySelector('input').value = '看天气'; $('view').querySelector('form').requestSubmit(); await wait(700); const title = $('space-title').textContent; $('panel-toggle').click(); await wait(400); const out = { source, title, panel: $('panel').textContent.includes('你开的') }; button('请出去').click(); await wait(300); out.left = Boolean(button('请进来')); demo.arrive(ROOM(), 1); button('置顶').click(); await wait(400); out.pinned = Boolean(button('取消置顶')); button('暂停').click(); await wait(300); out.paused = $('notices').textContent.includes('房间已暂停'); button('归档').click(); await wait(300); out.archived = $('input').disabled; button('重新打开').click(); await wait(300); out.open = !$('input').disabled; return out`)
  await shot('room-panel')
  await step('back in the lobby', `$('panel-toggle').click(); key('s:lobby').click(); await wait(900); $('jump').click(); await wait(600); return { idle: idle() }`)
  await step('a member asks', `demo.askHere('lobby'); await wait(700); const card = document.querySelector('#rows .desk-ask'); const box = card.getBoundingClientRect(); const view = $('stream').getBoundingClientRect(); const out = { seen: box.top >= view.top && box.bottom <= view.bottom, words: card.textContent, idle: idle() }; key('s:room_notes').click(); await wait(700); out.elsewhere = $('notices').textContent; key('s:lobby').click(); await wait(700); return out`)
  await shot('asks')
  await step('answered in place', `const set = (node, value) => { node.value = value; node.dispatchEvent(new Event('input')) }; const card = () => document.querySelector('#rows .desk-ask'); card().querySelector('textarea').focus(); set(card().querySelector('textarea'), '另存一份'); demo.arrive('lobby', 1); await wait(500); const out = { kept: card().querySelector('textarea').value, focus: document.activeElement === card().querySelector('textarea'), label: card().querySelector('[data-key^="no:"]').textContent }; card().querySelector('[data-key^="no:"]').click(); await wait(900); out.said = [...document.querySelectorAll('.msg-row--human')].at(-1).textContent.includes('我没同意。另存一份'); out.gone = !card(); key('s:room_notes').click(); await wait(700); out.review = Boolean(document.querySelector('.desk-ask__box')); key('s:lobby').click(); await wait(700); return { ...out, idle: idle() }`)
  const LOOK = `const look = async (words) => { key('quickjump').click(); await wait(300); const box = document.querySelector('.desk-qj__input'); box.value = words; box.dispatchEvent(new Event('input')); await wait(700) }`
  await step('found by its words', `${LOOK}; await look('看完目录'); const rows = document.querySelectorAll('.desk-qj__item--msg'); const out = { count: rows.length }; rows[0].click(); await wait(700); out.there = $('space-title').textContent; out.lit = Boolean(document.querySelector('.desk-flash')); out.closed = !document.querySelector('.desk-qj__input'); await look('没有人说过这个'); out.none = !document.querySelector('.desk-qj__item--msg'); document.querySelector('.desk-qj__input').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await wait(300); out.gone = !document.querySelector('.desk-qj__input') && !$('filter'); key('s:lobby').click(); await wait(700); return { ...out, idle: idle() }`)
  await shot('search')
  await step('written with signs', `send('# 结论\\n\\n1. 先看\\n   - 路线\\n\\n2. 再定 **预算**\\n\\n\`\`\`js\\n' + Array.from({ length: 24 }, (_, i) => 'line(' + i + ')').join('\\n') + '\\n\`\`\`'); await wait(700); const row = () => [...document.querySelectorAll('.msg-row--human')].at(-1); const out = { numbers: [...row().querySelectorAll('li')].map((node) => [node.value, getComputedStyle(node).listStyleType]), bold: row().querySelector('strong').textContent, folded: row().querySelector('pre').textContent.split('\\n').length }; row().querySelector('.md-fold-btn').click(); await wait(100); const words = row().querySelector('strong').firstChild; getSelection().setBaseAndExtent(words, 0, words, 2); demo.redraw(); await wait(200); out.open = row().querySelector('pre').textContent.split('\\n').length; out.marked = getSelection().toString(); getSelection().removeAllRanges(); await wait(6500); return { ...out, idle: idle() }`)
  await shot('written')
  await step('the place and the draft are kept', `const stream = $('stream'); stream.scrollTop = 60; await wait(200); const was = stream.scrollTop; $('input').value = '写了一半'; $('input').dispatchEvent(new Event('input')); key('s:room_notes').click(); await wait(700); const tag = key('s:lobby').textContent.includes('草稿'); const empty = !$('input').value; key('s:lobby').click(); await wait(700); const out = { was, now: stream.scrollTop, tag, empty, text: $('input').value, still: key('s:lobby').textContent.includes('草稿') }; $('input').value = ''; $('input').dispatchEvent(new Event('input')); $('jump').click(); await wait(900); return { ...out, idle: idle() }`)
  await play('spoken into the input', async () => {
    const press = async (code) => { const at = await middle(code); mouse('mouseMove', at.x, at.y, false); mouse('mouseDown', at.x, at.y); await wait(260); mouse('mouseUp', at.x, at.y); await wait(60) }
    const rows = await run(`return document.querySelectorAll('.msg-row--human').length`)
    await press(`$('btn-voice')`)
    await wait(500)
    const during = await run(`return { words: $('voice-bar').textContent, dot: getComputedStyle(document.querySelector('.desk-voice__dot')).backgroundColor, send: $('btn-send').disabled }`)
    await shot('voice')
    await press(`$('btn-voice')`)
    await wait(600)
    const said = await run(`return $('input').value`)
    await run(`$('btn-voice').click(); await wait(200); key('s:room_notes').click()`)
    await wait(700)
    const left = await run(`return { gone: $('voice-bar').classList.contains('hidden'), text: $('input').value }`)
    await run(`key('s:lobby').click(); await wait(700); $('input').value = ''; $('input').dispatchEvent(new Event('input'))`)
    return { during, said, left, sent: await run(`return document.querySelectorAll('.msg-row--human').length`) - rows, idle: await run('return idle()') }
  })
  await step('files go along', `const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0)); const data = new DataTransfer(); for (const name of ['一.png', '二.png']) data.items.add(new File([png], name, { type: 'image/png' })); data.items.add(new File(['x'], '笔记.txt', { type: 'text/plain' })); $('input').dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true })); await wait(300); const out = { waiting: $('attachments').children.length }; $('attachments').querySelector('button').click(); await wait(50); out.left = [...$('attachments').children].map((node) => node.title); $('btn-send').click(); await wait(700); const row = [...document.querySelectorAll('.msg-row--human')].at(-1); out.sent = [row.querySelectorAll('.desk-msg-img img').length, row.querySelectorAll('.desk-msg-file').length]; out.shown = row.querySelector('img').naturalWidth; out.cleared = $('attachments').classList.contains('hidden'); row.querySelector('.desk-msg-img').click(); await wait(50); out.large = Boolean(document.querySelector('.desk-lightbox')); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); out.small = !document.querySelector('.desk-lightbox'); return { ...out, idle: idle() }`)
  await play('the plus button', async () => {
    const at = await middle(`$('btn-plus')`)
    const seen = []
    for (let i = 0; i < 3; i += 1) { mouse('mouseMove', at.x, at.y, false); mouse('mouseDown', at.x, at.y); mouse('mouseUp', at.x, at.y); await wait(120); seen.push(await run(`return Boolean(document.querySelector('.desk-popmenu'))`)) }
    await shot('plus')
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
    await wait(80)
    return { seen, gone: await run(`return !document.querySelector('.desk-popmenu')`) }
  })
  await step('Esc takes one thing at a time', `const esc = async () => { ($('input')).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await wait(700) }; $('panel-toggle').click(); await wait(400); document.querySelector('[data-key^="r:"]').click(); await wait(300); const look = () => [!$('quote').classList.contains('hidden'), !$('panel').classList.contains('hidden')]; const seen = [look()]; await esc(); seen.push(look()); await esc(); seen.push(look()); button('新建房间').click(); await wait(400); const there = Boolean($('view').querySelector('form')); document.activeElement.blur(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await wait(400); return { seen, there, back: !$('input').closest('.hidden') && $('space-title').textContent === '大厅', idle: idle() }`)
  await step('a member renamed', `key('m:mem_gpt').click(); await wait(500); const field = $('panel').querySelector('input[aria-label="名字"]'); const save = async (name) => { const now = $('panel').querySelector('input[aria-label="名字"]'); now.value = name; now.form.requestSubmit(); await wait(400) }; await save('小吉'); const nav = key('m:mem_gpt').textContent.includes('小吉'); await save('Claude'); const taken = $('toast').textContent; button('用默认名').click(); await wait(400); const back = key('m:mem_gpt').textContent.includes('GPT'); $('panel-toggle').click(); await wait(600); return { nav, taken, back, idle: idle() }`)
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

  // Long messages wrap anew while the sides move. The line being read, or the newest message, has to stay where it is,
  // and come back to exactly there however often a side is opened and closed.
  await win.loadURL(url)
  await wait(900)
  for (const where of ['the newest', 'further up']) {
    await step('sides back and forth, at ' + where, `
      const stream = $('stream'); const rows = $('rows')
      if (!rowAt('折行')) { demo.arrive('lobby', 10, '用来看窗口变窄时每一行怎么重新折行。'.repeat(14)); await wait(1500) }
      stream.scrollTop = ${where === 'the newest' ? '1e6' : 'rows.offsetHeight * 0.6'}; await wait(400)
      const top = stream.getBoundingClientRect().top + (parseFloat(getComputedStyle(stream).scrollPaddingTop) || 0)
      const id = [...rows.children].find((row) => row.getBoundingClientRect().bottom > top + 8).dataset.motion
      const box = () => rows.querySelector('[data-motion="' + CSS.escape(id) + '"]').getBoundingClientRect()
      const part = Math.max(0, top - box().top) / box().height
      const mark = () => (${where === 'the newest'} ? rows.lastElementChild.getBoundingClientRect().bottom : box().top + part * box().height)
      const from = mark(); const width = box().width; let narrow = width
      const follow = async (ms) => { const until = performance.now() + ms; while (performance.now() < until) { await new Promise(requestAnimationFrame); away = Math.max(away, Math.abs(mark() - from)); narrow = Math.min(narrow, box().width) } }
      let away = 0
      for (const [node, times, ms] of [['rail', 2, 700], ['rail', 6, 130], ['panel', 2, 700], ['panel', 6, 130]]) { for (let i = 0; i < times; i += 1) { (node === 'panel' ? $('panel-toggle') : key('rail')).click(); await follow(ms) } await follow(700) }
      return { away, end: Math.abs(mark() - from), wrapped: width - narrow, width: Math.abs(box().width - width), left: rows.querySelectorAll('[style*="translate"]').length }`)
  }
  const seen = report.steps
  const must = (name, holds) => { if (!holds) report.errors.push('failed: ' + name) }
  const look = (value, at = '') => { for (const [key, entry] of Object.entries(value || {})) if (key === 'idle') must(`${at} nothing left running`, entry === 0); else if (entry && typeof entry === 'object') look(entry, `${at} ${key}`) }
  look(seen)
  for (const name of ['many at once', 'six sent fast', 'to the newest']) must(name + ' at the bottom', Math.abs(seen[name]?.atBottom) < 2)
  must('the button counts and leads to the first unread', /^[34]$/.test(seen['reading older messages']?.jump) && seen['reading older messages'].title === '去看第一条未读' && seen['to the first unread']?.seen && seen['to the first unread'].hidden === seen['to the first unread'].atBottom)
  must('scrolling up is enough for the way back', seen['only scrolled up']?.jump && seen['only scrolled up'].words === '↓' && !seen['only scrolled up'].after)
  must('coming back starts at the first unread', seen['back after missing some']?.there && /^\d+$/.test(seen['back after missing some'].words) && seen['back after missing some'].title === '回到最新' && seen['and on to the newest']?.hidden && Math.abs(seen['and on to the newest'].atBottom) < 2)
  must('a long absence still starts at the first unread', seen['back after hundreds']?.first && seen['back after hundreds'].rows > 450 && seen['back after hundreds'].words === '99+')
  must('a very long one opens at the newest', Math.abs(seen['back after more than a click fetches']?.atBottom) < 2 && !seen['back after more than a click fetches'].line && !seen['back after more than a click fetches'].dot)
  must('and the line is found further up, without a jump', seen['reading further and further up']?.found && seen['reading further and further up'].worst < 1)
  must('a room leads back to the words it came from', seen['to the words a room came from']?.there === '大厅' && seen['to the words a room came from'].seen && seen['to the words a room came from'].link)
  must('a room can be made, changed, paused, closed and opened', Object.values(seen['a room from a message'] || { none: false }).every(Boolean))
  const answered = seen['answered in place']
  must('a request can be turned down where it stands, with a word on what to do instead', answered?.kept === '另存一份' && answered.focus && /^不允许，让 \S+ 改$/.test(answered.label) && answered.said && answered.gone && answered.review && answered.idle === 0)
  const asked = seen['a member asks']
  must('a request for permission stands in its conversation, and is pointed at from elsewhere', asked?.seen && /想新建文件，等你批准/.test(asked.words) && /别的地方有 \d+ 个操作等你批准/.test(asked.elsewhere) && asked.idle === 0)
  const hit = seen['found by its words']
  must('what was said can be found and opened', hit?.count === 1 && hit.there.includes('Claude') && hit.lit && hit.closed && hit.none && hit.gone)
  must('a member can be renamed, and a taken name is refused', seen['a member renamed']?.nav && seen['a member renamed'].back && /已经有人用了/.test(seen['a member renamed'].taken))
  must('older messages stay put', seen['reading older messages']?.biggestStep === 0 && seen['reading older messages'].shown)
  must('old messages only rise', seen['six sent fast']?.up === 0 && seen['one sent']?.up === 0)
  if (!calm) for (const name of ['six sent fast', 'one sent', 'selection', 'panel opens', 'panel turned back eight times']) must(name + ' without a jump', seen[name]?.biggestStep < 40)
  // The column in the middle takes what the sides leave, so its lines may wrap anew; nothing may jump.
  for (const [name, value] of Object.entries(seen)) if (name.startsWith('words while')) must(name + ': nothing jumps', calm || value.step < 40)
  must('icons stay where they are', seen['words while the directory should fold']?.icons < 1)
  const at = seen['who is marked after @']
  must('the mark after @ follows the pointer', at && at.first === -1 && at.under.join() === '2,0,1' && at.away === -1)
  must('the mark after @ follows the keys', at && at.down === 0 && at.up === at.count - 1 && /^@\S.* $/.test(at.value) && at.closed)
  must('everything in the folded directory is in the middle', seen['everything in the middle']?.length > 12 && seen['everything in the middle'].every((each) => Math.abs(each.middle - 28) < 0.6 && each.right < 55))
  for (const how of ['with words', 'as icons']) must('rooms change places ' + how, seen['rooms change places ' + how]?.after.join() === seen['rooms change places ' + how]?.before.toReversed().join())
  const top = seen['a pinned room stays on top']
  must('a pinned room stays on top', top && top.after.join() === top.before.join() && top.closed && top.pinned.join() === 'room_notes,room_trip' && top.signs === 2)
  const written = seen['written with signs']
  must('signs become form, and stay as they were left', written?.numbers.join('|') === '1,decimal|0,disc|2,decimal' && written.bold === '预算' && written.folded === 14 && written.open === 24 && written.marked === '预算')
  const kept = seen['the place and the draft are kept']
  must('the place and the draft are kept', kept && Math.abs(kept.was - kept.now) < 2 && kept.tag && kept.empty && kept.text === '写了一半' && !kept.still)
  const spoken = seen['spoken into the input']
  must('what is spoken only goes into the input', spoken?.during.words.includes('正在使用麦克风') && spoken.during.dot !== 'rgba(0, 0, 0, 0)' && spoken.during.send && spoken.said.length > 5 && spoken.left.gone && !spoken.left.text && spoken.sent === 0)
  const files = seen['files go along']
  must('files go along without words', files?.waiting === 3 && files.left.join() === '二.png,笔记.txt' && files.sent.join() === '1,1' && files.shown === 1 && files.cleared && files.large && files.small)
  must('the plus button opens and closes its menu', seen['the plus button']?.seen.join() === 'true,false,true' && seen['the plus button'].gone)
  must('Esc takes one thing at a time', JSON.stringify(seen['Esc takes one thing at a time']?.seen) === '[[true,true],[false,true],[false,false]]' && seen['Esc takes one thing at a time'].there && seen['Esc takes one thing at a time'].back)
  must('a group moves as icons', seen['a group dragged as icons']?.after[0] === 'direct' && seen['a group dragged as icons'].lifted === 0)
  must('every group closes and opens', seen['groups closed and opened']?.groups.length === 5 && seen['groups closed and opened'].groups.every((each) => each.then !== each.was && each.back === each.was && (calm || each.step < 40)) && seen['groups closed and opened'].off < 1 && !seen['groups closed and opened'].sorting)
  must('the chosen room keeps its background', seen['a chosen room moves with its group']?.worst < 1)
  must('no dot is cut off', seen['every dot beside the icons']?.some((dot) => dot.of.startsWith('私聊')) && seen['every dot beside the icons'].every((dot) => dot.seen && dot.left > 8 && dot.right <= dot.edge - 1))
  must('a heading is lit under the pointer', seen['a heading under the pointer'] && seen['a heading under the pointer'].before !== seen['a heading under the pointer'].under)
  const taken = seen['stopped, resumed, taken up again']
  must('what was stopped can be taken up again', taken && /^已停下/.test(taken.paused[0]) && /恢复后会看到/.test(taken.held[0]) && /^上次停在这里.*接着做$/.test(taken.resumed[0]) && /后来接着做了/.test(taken.after[0]) && taken.asked.includes('@Gemini'))
  must('messages read together keep their hint', /看过了/.test(taken?.ends[0][0]))
  must('a closed group says something is new', seen['something new in a closed group']?.said)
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
  for (const where of ['the newest', 'further up']) {
    const now = seen['sides back and forth, at ' + where]
    must('opening and closing the sides keeps the place at ' + where, now && now.away < 2 && now.end < 1.5 && now.wrapped > 100 && now.width < 1 && now.left === 0)
  }
  must('settings keep the focus', seen['settings come out']?.focus === 'dialog-close' && seen['settings come out'].behind && seen['settings go back']?.focus === 'settings' && seen['settings go back'].hidden && !seen['settings go back'].behind)
  must('a short dropout shows nothing', seen['dropout of 200 ms']?.door.length === 1)
  must('the light has a colour and words for each state', seen['the light'] && new Set(Object.values(seen['the light']).map(([colour]) => colour)).size === 3 && new Set(Object.values(seen['the light']).map(([, words]) => words)).size === 3)
  must('the door stops breathing', seen['long outage']?.door.includes('is-ajar') && seen['long outage'].moving === 0)
  must('a failed switch goes back and says so', seen.switch?.checked === false && seen.switch.after === 2 && Boolean(seen.switch.words))
  fs.writeFileSync(path.join(OUT, `motion${calm ? '-calm' : ''}.json`), JSON.stringify(report, null, 2))
  console.log(JSON.stringify(report, null, 1))
  server.close()
  app.exit(report.errors.length ? 1 : 0)
})
