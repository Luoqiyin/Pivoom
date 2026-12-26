// Tries Pivoom's own browser in a real window against made-up pages on this computer.
// Usage: electron desktop/test/browser-check.cts   Ends with ALL CHECKS PASSED or the first thing that was not so.
// It starts itself three times with the same data: everything, then what is left after a normal end, and after a kill.
const { app, BrowserWindow } = require('electron') as typeof import('electron')
const assert: typeof import('node:assert/strict') = require('node:assert/strict')
const fs = require('node:fs') as typeof import('node:fs')
const http = require('node:http') as typeof import('node:http')
const path = require('node:path') as typeof import('node:path')
const { spawnSync } = require('node:child_process') as typeof import('node:child_process')
const { Browser, allowed, addressOf } = require('../browser.cts') as import('../browser.cts').BrowserModule
import type { AddressInfo, Socket } from 'node:net'
import type { WebContentsView } from 'electron'

type Result = Record<string, any>
const [part, data, given] = (process.argv.find((arg) => arg.startsWith('--part='))?.slice(7) ?? '|' + fs.mkdtempSync(path.join(app.getPath('temp'), 'pivoom-browser-'))).split('|') as [string, string, string?]
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
app.setPath('userData', part ? data : path.join(app.getPath('temp'), 'pivoom-browser-check'))
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const until = async (what: string, right: () => boolean | Promise<boolean>, ms = 8000) => { for (const end = Date.now() + ms; !await right(); await wait(60)) assert.ok(Date.now() < end, 'not in time: ' + what) }

// ---- made-up pages ----
let rows: [name: string, text: string, time: string, badge: number][] = [['Old Friend', 'private words', '10-16', 0], ['Seller A', 'half an hour', '35分钟前', 0], ['Notices', 'coins', '11-24', 30]]
let mode: 'fine' | 'check' | 'nothing' = 'fine'
let opened = 0
const got: string[] = [], lines = new Set<Socket>()
const list = () => mode === 'check' ? '<p>请拖动下方滑块完成验证</p>' : mode === 'nothing' ? '' : rows.map(([name, text, time, badge]) =>
  `<div style="height:50px" onclick="show('${name}')">${badge ? `<i>${badge}</i>` : ''}<div>${name}</div><div>${text}</div><div>${time}</div></div>`).join('')
const mailbox = (who = '') => `<div style="display:flex;height:95vh"><aside id="list" style="width:200px">${list()}</aside><main style="flex:1;display:flex;flex-direction:column">
  <header id="who">${who}</header><section id="said" style="flex:1">hello</section><textarea id="box" style="width:90%"></textarea><button onclick="said.innerText+='\\n'+box.value;fetch('/sent',{method:'POST',body:box.value});box.value=''">发 送</button></main></div>
  <script>const show=(name)=>{who.textContent=name};setInterval(async()=>{list.innerHTML=await(await fetch('/rows')).text()},200);new WebSocket('ws://'+location.host+'/line')</script>`
const server = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://x'), cookie = req.headers.cookie ?? ''
  got.push(req.method + ' ' + url.pathname)
  const html = (body: string, headers: Record<string, string | string[]> = {}) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...headers }); res.end('<!doctype html><title>made up</title><body>' + body) }
  if (url.pathname === '/signed-in') return html('welcome', { 'set-cookie': ['long=yes; Max-Age=864000; Path=/', 'short=yes; Path=/; HttpOnly'] })
  if (url.pathname === '/home') return html(`<p>long:${cookie.includes('long=yes')} short:${cookie.includes('short=yes')}</p><a href="/list">the list</a> <a href="https://elsewhere.example/">away</a> <a id="pop" href="/list" target="_blank">popup</a><button onclick="fetch('/buy')">buy</button><div style="height:3000px"></div>`)
  if (url.pathname === '/list') return html('<p>second page</p>' + 'x'.repeat(7000))
  if (url.pathname === '/away') { res.writeHead(302, { location: 'http://localhost:' + (server.address() as AddressInfo).port + '/home' }); return res.end() }
  if (url.pathname === '/login') return html('<input type="password">')
  if (url.pathname === '/check') return html('<p>Verify you are human</p>')
  if (url.pathname === '/messages') { opened += 1; return html(mailbox()) }
  if (url.pathname === '/chat') return html(mailbox(url.searchParams.get('who') ?? ''))
  if (url.pathname === '/rows') return res.end(list())
  if (url.pathname === '/sent') { let body = ''; req.on('data', (part) => { body += part }); req.on('end', () => { got.push('said ' + body); res.end('ok') }); return }
  html('other')
})
server.on('upgrade', (req, socket) => {
  const accept = (require('node:crypto') as typeof import('node:crypto')).createHash('sha1').update(req.headers['sec-websocket-key'] + ['258EAFA5', 'E914', '47DA', '95CA', 'C5AB0DC85B11'].join('-') /* fixed by RFC 6455 */).digest('base64')
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n')
  lines.add(socket as Socket)
  const beat = setInterval(() => socket.write(Buffer.from([0x81, 1, 46])), 300)
  socket.on('close', () => { clearInterval(beat); lines.delete(socket as Socket) })
  socket.on('error', () => {})
})

const A = { member_id: 'a', name: 'Member A', space_id: 'room' }, B = { member_id: 'b', name: 'Member B', space_id: 'room' }
const timing = { hold: 1200, user: 900, tick: 150, quiet: 1500, again: 60_000, retell: 1200, settle: 250, chat: 500, gap: 0, run: 20_000 }

async function main() {
  await app.whenReady()
  if (!part) {
    // Cookies belong to an address and its port does not matter, but the page left open does: one port for all three.
    const free = await new Promise<number>((done) => { const probe = http.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => done(port)) }) })
    for (const [name, right] of [['all', 'EVERYTHING FINE'], ['ended', 'STILL SIGNED IN'], ['killed', 'STILL SIGNED IN']] as const) {
      const run = spawnSync(process.execPath, [__filename, `--part=${name}|${data}|${free}`], { encoding: 'utf8', timeout: 120_000 })
      if (!run.stdout.includes(right)) throw new Error(`${name}: ${run.stdout}${run.stderr}`)
    }
    fs.rmSync(data, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    console.log('ALL CHECKS PASSED')
    return app.exit(0)
  }
  await new Promise<void>((done) => server.listen(Number(given), '127.0.0.1', done))
  const port = (server.address() as AddressInfo).port, origin = 'http://127.0.0.1:' + port
  const win = new BrowserWindow({ width: 1000, height: 700, x: -3000, y: 100, show: false })
  win.showInactive()
  const told: { to: object; items: { name: string | null; text: string }[] }[] = []
  let reachable = true
  const wanted: string[] = []
  const make = () => new Browser({ want: (what) => wanted.push(what), window: () => win, dir: path.join(data, 'browser'), changed() {}, timing, wake: async (to, items) => { if (reachable) told.push({ to, items }); return reachable } })
  let one = make()
  const pages = () => win.contentView.children.filter((child): child is WebContentsView => 'webContents' in child && (child as WebContentsView).webContents !== win.webContents)
  // The page that shows, and the tab of a member, which nobody sees here.
  const main_ = () => pages().find((view) => view.getVisible())!.webContents
  const tabOf = (kind: string, owner?: string) => one.state().tabs.find((tab) => tab.kind === kind && (!owner || tab.member?.member_id === owner))
  const contentsOf = (kind: string, owner?: string) => { const tab = tabOf(kind, owner)!; return pages().find((view) => view.webContents.getURL() === tab.url && view.getVisible() === (tab.id === one.state().shown))!.webContents }
  const press = (contents: Electron.WebContents) => { contents.sendInputEvent({ type: 'mouseDown', x: 5, y: 5, button: 'left', clickCount: 1 }); contents.sendInputEvent({ type: 'mouseUp', x: 5, y: 5, button: 'left', clickCount: 1 }) }
  const show = () => one.place({ x: 0, y: 50, width: 900, height: 600 })
  const run = async (by: typeof A, ...commands: string[]): Promise<Result> => await one.run(by, commands)
  const last = (result: Result): Result => (result.results as Result[]).at(-1)!
  const goUser = async (to: string) => { one.go(origin + to); await until('user page ' + to, () => main_()?.getURL() === origin + to && !main_().isLoading()); await wait(120) }

  const note = async () => { await wait(500); fs.writeFileSync(path.join(data, 'tabs.json'), JSON.stringify(one.state().tabs.map((tab) => [tab.kind, new URL(tab.url).pathname]))) }

  if (part !== 'all') {
    // A new start: signed in as before, with both kinds of sign-in, and where it was left.
    show()
    await until('the page from before', () => pages().some((view) => view.getVisible() && view.webContents.getURL() === origin + '/home' && !view.webContents.isLoading()))
    assert.deepEqual(one.state().tabs.map((tab) => [tab.kind, new URL(tab.url).pathname]), JSON.parse(fs.readFileSync(path.join(data, 'tabs.json'), 'utf8')), 'the tabs from before, in their order')
    const home = await run(A, 'open ' + origin + '/home', 'read')
    assert.match(last(home).text, /long:true short:true/, 'both sign-ins outlive a restart')
    assert.equal((await run(A, 'say again')).results[0].error, 'open_a_chat_first')
    assert.match(last(await run(A, `chat Seller A`, 'say How much is it?')).error, /already_said_today/, 'what was said is remembered too')
    if (part === 'ended') {
      await one.clear()
      await wait(1000)
      assert.match(last(await run(A, 'open ' + origin + '/home', 'read')).text, /long:false short:false/, 'signed out everywhere')
      assert.equal(one.state().tabs.filter((tab) => tab.kind !== 'member').length, 0, 'and nothing of the user is open')
      await goUser('/signed-in')
      await goUser('/home')
      await wait(700)
      await note()
      await new Promise<void>((done) => process.stdout.write('STILL SIGNED IN\n', () => done()))
      process.kill(process.pid, 'SIGKILL')
    }
    console.log('STILL SIGNED IN')
    await one.close()
    return app.quit()
  }

  // Addresses.
  const sites = [{ origin: 'https://a.com', paths: ['/', '/item'] }]
  for (const good of ['https://a.com/', 'https://a.com/item?id=1', 'https://a.com/item/2']) assert.equal(allowed(good, sites), true, good)
  for (const bad of ['https://a.com/items', 'http://a.com/', 'https://a.com.evil.com/', 'https://u:p' + '@a.com/', 'javascript:alert(1)', 'file:///C:/', 'https://a.com/item/../publish', '']) assert.equal(allowed(bad, sites), false, bad)
  assert.equal(addressOf('example.com/a'), 'https://example.com/a')
  assert.equal(addressOf('localhost' + ':80/x'), 'http://localhost/x')
  assert.match(addressOf('two words')!, /search\?q=two%20words$/)
  assert.equal(addressOf('javascript:alert(1)'), null)
  assert.equal(addressOf('file:///C:/x'), null)

  // Nothing is open to members until the user says so.
  show()
  await goUser('/signed-in')
  assert.equal((await run(A, 'open ' + origin + '/home')).results[0].error, 'site_not_allowed')
  assert.equal(one.act('members_on'), true)
  assert.equal(one.state().open_to_members, true)
  const read = await run(A, 'open ' + origin + '/home', 'read', 'links', 'go 1', 'read', 'read 6000', 'back', 'scroll down')
  assert.equal(read.ok, true, JSON.stringify(read))
  assert.match(read.results[1].text, /long:true short:true/)
  assert.equal(read.results[2].links.length, 1, 'only links that may be followed, each once')
  assert.match(read.results[4].more, /read 6000/)
  assert.equal(read.results[6].opened, origin + '/home')
  assert.ok(read.results[7].at > 100)
  for (const no of ['open https://example.org/', 'open file:///C:/', 'click buy', 'type x', 'press Enter']) assert.ok(last(await run(A, no)).error, no)
  assert.ok(!got.includes('GET /buy'))
  // All that happened in a tab of the member's own: the user's page did not move, and moving it does not stop the member.
  assert.equal(main_().getURL(), origin + '/signed-in')
  assert.deepEqual(one.state().tabs.map((tab) => [tab.kind, tab.member?.name, tab.busy]), [['page', undefined, false], ['member', 'Member A', true]])
  press(main_())
  assert.equal((await run(A, 'read')).ok, true)
  assert.deepEqual(last(await run(A, 'tabs')).tabs.map((tab: Result) => [tab.url, tab.of, tab.shown]), [[origin + '/signed-in', 'user', true]])
  // One at a time, and the next one sees the same page.
  assert.equal((await run(B, 'read')).by, 'Member A')
  await run(A, 'release')
  const both = await Promise.all([run(A, 'read'), run(B, 'read')])
  assert.equal(both.filter((each) => each.ok).length, 1)
  await wait(1300)
  assert.match((await run(B, 'open ' + origin + '/home', 'read', 'release')).results[1].text, /long:true/)
  assert.ok(tabOf('member', 'b'))
  // A picture of the page.
  const shot = last(await run(A, 'shot'))
  assert.ok(shot.picture && fs.statSync(shot.picture).size > 500, JSON.stringify(shot))
  // Sent on to another site, it is not read.
  assert.equal(last(await run(A, 'open ' + origin + '/away')).stop, 'site_not_allowed')
  await run(A, 'open ' + origin + '/home')
  // The user takes over in the middle of a member's work.
  const long = run(A, 'scroll down', 'scroll up', 'scroll down', 'scroll up', 'scroll down', 'scroll up')
  await wait(400)
  press(contentsOf('member', 'a'))
  const cut = await long
  assert.equal(last(cut).stop, 'user_took_over')
  assert.ok(cut.not_run.length > 0)
  assert.equal((await run(A, 'read')).reason, 'user_is_using_it')
  await wait(1000)
  // Signing in and proving to be human are the user's. Another page is no way round.
  for (const [to, kind] of [['/login', 'login'], ['/check', 'human_check']] as const) {
    assert.equal(last(await run(A, 'open ' + origin + to)).stop, kind)
    assert.equal(last(await run(A, 'open ' + origin + '/home')).stop, kind)
    assert.equal(tabOf('member', 'a')!.stop, kind)
    // A sign-in done in any tab counts for all; a check has to be passed where it stands.
    await goUser('/signed-in')
    press(main_())
    await wait(100)
    const again = last(await run(A, 'open ' + origin + '/home'))
    assert.equal(kind === 'login' ? again.opened : again.stop, kind === 'login' ? origin + '/home' : kind)
    if (kind === 'login') continue
    one.act('tab_show', tabOf('member', 'a')!.id)
    press(main_())
    await main_().loadURL(origin + '/home')
    await wait(1000)
    assert.equal(last(await run(A, 'read')).title, 'made up')
    one.act('tab_show', tabOf('page')!.id)
  }
  // Tabs. A page's own new window is one beside it, tied to the page that opened it, and only the user can cause one.
  const mine = () => one.state().tabs.filter((tab) => tab.kind === 'page')
  await goUser('/home')
  await wait(1000)
  await main_().executeJavaScript("window.open('/list');0")
  await wait(300)
  assert.equal(mine().length, 1, 'nothing opens by itself')
  press(main_())
  await wait(80)
  await main_().executeJavaScript("addEventListener('message',(e)=>{document.title='told '+e.data});document.getElementById('pop').click();window.open('/signed-in','in');0", true)
  await until('two more tabs', () => mine().length === 3 && mine().some((tab) => tab.url.endsWith('/list')) && mine().some((tab) => tab.url.endsWith('/signed-in')))
  assert.equal(BrowserWindow.getAllWindows().length, 1)
  const signing = () => pages().find((view) => view.webContents.getURL().endsWith('/signed-in'))!.webContents
  await until('it is there', () => pages().some((view) => view.webContents.getURL().endsWith('/signed-in')) && !signing().isLoading())
  assert.equal(await signing().executeJavaScript("opener.postMessage('yes','*');document.cookie.includes('long')"), true, 'the same sign-ins')
  await until('it reached the page that opened it', () => mine().some((tab) => tab.title === 'told yes'))
  await signing().executeJavaScript('setTimeout(()=>window.close(),50);0')
  await until('closed by itself', () => mine().length === 2)
  one.act('tab_show', mine().find((tab) => tab.url.endsWith('/list'))!.id)
  assert.ok(main_().getURL().endsWith('/list'))
  one.act('tab_close')
  await wait(80)
  assert.ok(mine().length === 1 && one.state().can_reopen)
  one.act('tab_again')
  await until('open again', () => main_()?.getURL().endsWith('/list'))
  one.act('tab_new')
  assert.equal(one.state().url, '')
  assert.equal(pages().filter((view) => view.getVisible()).length, 0, 'an empty tab shows no page')
  await goUser('/list')
  assert.equal(mine().length, 3)
  // From the chat a link gets a tab of its own; what a member is at is not led away by an address typed over it.
  one.go(origin + '/list?chat', true)
  assert.equal(mine().length, 4)
  one.act('tab_show', tabOf('member', 'a')!.id)
  const left = tabOf('member', 'a')!.url
  one.go(origin + '/list?typed')
  assert.equal(mine().length, 5)
  assert.equal(tabOf('member', 'a')!.url, left)
  // Keys in the web page, looking for a word, size.
  await until('typed page there', () => main_()?.getURL().endsWith('typed') && !main_().isLoading())
  const key = async (keyCode: string, ...modifiers: 'control'[]) => { main_().focus(); main_().sendInputEvent({ type: 'keyDown', keyCode, modifiers }); main_()?.sendInputEvent({ type: 'keyUp', keyCode, modifiers }); await wait(120) }
  one.find('page')
  await until('found', () => one.state().found?.of === 1)
  one.find('no such word')
  await until('not found', () => one.state().found?.of === 0)
  one.find('')
  assert.equal(one.state().found, null)
  one.act('zoom_in')
  assert.equal(one.state().zoom, 110)
  one.act('zoom_none')
  await key('f', 'control')
  await key('w', 'control')
  assert.deepEqual([wanted, mine().length], [['find'], 4])
  for (const tab of mine().slice(1)) one.act('tab_close', tab.id)
  one.act('tab_show', mine()[0]!.id)

  // A page that does not open says so, and the next one takes that away again.
  one.go('http://127.0.0.1' + ':9/')
  await until('told that it failed', () => Boolean(one.state().failed))
  await goUser('/home')
  assert.equal(one.state().failed, null)
  assert.equal(last(await run(A, 'open ' + origin + '/messages', 'read')).error, 'use_chat_for_messages', 'not all the conversations at once')

  // Messages: only to someone on the list, once, and only ordinary words.
  assert.equal(last(await run(A, 'chat Seller A')).error, 'not_on_the_list')
  assert.match(last(await run(A, 'chat Seller A ' + origin + '/chat?who=Seller%20A')).text, /hello/)
  assert.deepEqual(last(await run(A, 'say How much is it?')), { sent: true, to: 'Seller A', text: 'How much is it?' })
  await until('it arrived', () => got.includes('said How much is it?'))
  assert.equal(last(await run(A, 'say How much is it?')).error, 'already_said_today')
  for (const no of ['say 加我微信 abc', 'say call 13800000000', 'say my password is x']) assert.equal(last(await run(A, no)).error, 'ask_the_user_first')
  assert.equal(last(await run(A, 'scroll down')).error, 'only_read_and_say_in_a_chat')
  await contentsOf('member', 'a').executeJavaScript("who.textContent='Old Friend'")
  assert.equal(last(await run(A, 'say hello there')).error, 'another_chat_is_open')
  await contentsOf('member', 'a').executeJavaScript("who.textContent='Seller A';box.value='half a sentence'")
  assert.equal(last(await run(A, 'say hello there')).error, 'unsent_words_in_the_box')
  assert.equal(got.filter((each) => each.startsWith('said')).length, 1)

  // Watching: what was there before stays the user's; words of someone known, and of someone new, are told once.
  assert.equal(last(await run(A, 'watch ' + origin + '/messages')).watching, 'starting')
  await until('it looked', () => opened === 2 && Boolean(JSON.parse(fs.readFileSync(path.join(data, 'browser', 'browser.json'), 'utf8')).mails[0]?.base))
  await wait(700)
  assert.equal(told.length, 0, 'nothing new, nobody called')
  assert.equal(last(await run(A, 'open ' + origin + '/messages')).error, 'site_not_allowed', 'the list of all conversations is not for reading')
  assert.equal(last(await run(A, 'chat Old Friend ' + origin + '/chat?who=Old%20Friend')).error, 'the_users_own_chat')
  one.place(null)
  win.hide()
  rows[1] = ['Seller A', 'It is 50', '刚刚', 1]
  await until('words of someone known', () => told.length === 1)
  assert.deepEqual(told[0], { to: { member_id: 'a', space_id: 'room' }, items: [{ name: 'Seller A', text: 'It is 50', site: '127.0.0.1:' + port }] }, 'also while the window is hidden')
  rows[0] = ['Old Friend', 'new private words', '刚刚', 1]
  rows = [['New Person', 'Can you do this?', '1分钟前', 1], ...rows]
  await until('someone new', () => told.some((each) => each.items.some((item) => item.name === 'New Person')))
  assert.ok(!JSON.stringify(told).includes('private'), 'the user\'s own conversations are never told')
  await until('told once more', () => told.filter((each) => each.items.some((item) => item.name === 'Seller A')).length === 2)
  await wait(2800)
  assert.equal(told.filter((each) => each.items.some((item) => item.name === 'Seller A')).length, 2, 'and then no more')
  assert.equal(last(await run(A, 'news')).news.length, 2)
  // Opened from the list by its name, since a new person has no address of its own.
  await run(A, 'chat New Person')
  assert.equal(last(await run(A, 'news')).news.length, 1)
  assert.equal(last(await run(A, 'say Yes, tell me more')).sent, true)
  win.showInactive()
  show()

  // The connection breaks without a word: the page is opened anew, and what came meanwhile is found.
  const before = opened
  for (const line of lines) line.destroy()
  await until('opened anew', () => opened > before, 45_000)
  await wait(500)
  told.length = 0
  rows[0] = ['New Person', 'Please hurry', '刚刚', 2]
  await until('found after a break', () => told.some((each) => each.items[0]!.text === 'Please hurry'))
  // Nobody there to take it: told as soon as somebody is.
  reachable = false
  told.length = 0
  rows[0] = ['New Person', 'Still there?', '刚刚', 3]
  await wait(900)
  reachable = true
  await until('told later', () => told.some((each) => each.items.some((item) => item.text === 'Still there?')))
  // What cannot be watched is said, and members stay away from a check there as well.
  told.length = 0
  mode = 'check'
  await until('a check', () => told.some((each) => each.items[0]!.name === null && each.items[0]!.text === 'human_check'))
  assert.equal(last(await run(A, 'read')).stop, 'human_check')
  mode = 'fine'
  await until('fine again', () => tabOf('messages')?.trouble === null)
  told.length = 0
  mode = 'nothing'
  await until('no list', () => told.some((each) => each.items[0]!.text === 'list_not_found'), 15_000)
  mode = 'fine'
  await until('found again', () => tabOf('messages')?.trouble === null)
  // A second site at the same time, each with its own list, and the same name on both.
  const second = 'http://localhost' + ':' + port
  await goUser('/home')
  one.go(second + '/home')
  await until('the other site', () => main_().getURL().startsWith(second) && !main_().isLoading())
  one.act('members_on')
  assert.equal(last(await run(B, 'watch ' + second + '/messages')).error ?? last(await run(B, 'watch ' + second + '/messages')).reason ?? 'started', 'started')
  await until('both looked at', () => JSON.parse(fs.readFileSync(path.join(data, 'browser', 'browser.json'), 'utf8')).mails.filter((mail: Result) => mail.base).length === 2)
  await run(B, 'release')
  told.length = 0
  rows = [['Buyer Two', 'Hello there', '刚刚', 1], ...rows]
  await until('told for both', () => ['a', 'b'].every((who) => told.some((each) => (each.to as Result).member_id === who && each.items[0]!.name === 'Buyer Two')))
  assert.equal(last(await run(A, 'chat Buyer Two')).error, 'that_name_on_several_sites')
  assert.equal(last(await run(A, 'chat Buyer Two ' + second)).site, 'localhost:' + port)
  assert.deepEqual(last(await run(A, 'news')).watching.map((each: Result) => each.wakes).sort(), ['Member A', 'Member B'])
  assert.equal(last(await run(A, 'watch off')).still_watching.length, 1)
  one.act('tab_close', tabOf('messages')!.id)
  assert.equal(tabOf('messages'), undefined)

  one.go(origin + '/list?kept', true)
  one.act('tab_show', tabOf('page')!.id)
  await goUser('/home')
  await note()
  await one.close()
  console.log('EVERYTHING FINE')
  app.quit()
}
main().catch((error) => { console.log('FAILED', error); app.exit(1) })
