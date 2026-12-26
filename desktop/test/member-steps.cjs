// Drives the real window and the shell's question windows against two members played by test/fake-acp.cjs. Only used by the
// shell self-test when bindings are given; proves the wiring, not any platform.
'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

module.exports = async function memberSteps({ win, connecting, dialog, outDir }) {
  // A window may close by itself on the very click that was asked of it; what comes next shows whether it took effect.
  const run = (target, code) => target.webContents.executeJavaScript(code).catch((error) => { if (!/disposed|destroyed/.test(String(error)) || target === win) throw error })
  const until = async (target, code, what) => {
    for (let i = 0; i < 100; i += 1) {
      const window = target()
      if (window && !window.webContents.isLoading()) { const value = await run(window, code); if (value) return value }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error('step timed out: ' + what)
  }
  const page = () => win
  // Give the compositor a moment: a hidden or just-changed window captures an older frame.
  const shot = async (window, name) => { await new Promise((resolve) => setTimeout(resolve, 400)); fs.writeFileSync(path.join(outDir, name), (await window.webContents.capturePage()).toPNG()) }
  const type = (text) => run(win, `(() => { const i = document.getElementById('input'); i.value = ${JSON.stringify(text)}; i.dispatchEvent(new Event('input')); document.getElementById('btn-send').click() })()`)
  const click = (label) => until(page, `(() => { const b = [...document.querySelectorAll('button')].find((n) => (n.textContent === ${JSON.stringify(label)} || n.getAttribute('aria-label') === ${JSON.stringify(label)}) && !n.disabled && !n.closest('[inert]')); b && b.click(); return Boolean(b) })()`, label)
  const last = (text) => until(page, `[...document.querySelectorAll('.msg-row:not(.desk-live)')].at(-1)?.textContent.includes(${JSON.stringify(text)})`, text)
  const stateOf = (name, state) => until(page, `[...document.querySelectorAll('#nav .desk-item')].some((n) => n.textContent.includes(${JSON.stringify(name)}) && n.textContent.includes(${JSON.stringify(state)}))`, name + ' ' + state)
  const free = () => stateOf('青竹', '可以聊')
  const seen = (text) => until(page, `document.getElementById('stream').textContent.includes(${JSON.stringify(text)})`, text)
  const report = {}

  // The self-test has already posted one line without a mention: let both members finish with it first.
  await until(page, `[...document.querySelectorAll('.msg-row--agent')].filter((n) => n.textContent.includes('收到：selftest')).length === 2`, 'first open message answered')
  await free()
  await stateOf('白芷', '可以聊')
  await type('@青竹 你好 <b>青竹</b>')
  await last('收到：@青竹 你好 <b>青竹</b>')
  report.reply = 'shown as plain text'
  report.atBottom = await run(win, `(() => { const s = document.getElementById('stream'); return document.getElementById('rows').offsetHeight - s.scrollTop - s.clientHeight < 2 })()`)

  await free()
  await type('@青竹 @白芷 一起看看')
  await until(page, `[...document.querySelectorAll('.msg-row--agent')].filter((n) => n.textContent.includes('一起看看')).length === 2`, 'both mentioned members answered')
  report.two = 'two mentions, two answers'
  await free()
  await stateOf('白芷', '可以聊')
  await type('谁想接都行')
  await seen('收到：谁想接都行')
  report.open = 'no mention still gets picked up'

  await free()
  await stateOf('白芷', '可以聊')
  await type('@青竹 做完找人核')
  await last('改好了，两个人都看过')
  report.together = await run(win, `[...document.querySelectorAll('.msg-row--agent')].slice(-3).map((n) => n.textContent.includes('请你核对') ? 'asked' : n.textContent.includes('第七条要改') ? 'handed back' : n.textContent.includes('两个人都看过') ? 'summed up' : '?').join(', ')`)
  await shot(win, 'member-together.png')
  // The workbench reads what the core keeps; nothing is claimed yet, so it lists no matter and the shell asks nothing.
  report.workbench = await run(win, `(async () => { const r = await window.desktop.core.getWorkbench(); const w = await window.desktop.core.listWork({ space_id: 'lobby' }); return [r.ok && Array.isArray(r.data.works), w.ok && Array.isArray(w.data.items), typeof window.desktop.core.controlWork] })()`)
  await until(page, "(() => { const b = document.querySelector('#nav [data-key=\"workbench\"]'); b && b.click(); return Boolean(b) })()", 'workbench entry')
  await until(page, "Boolean(document.querySelector('.desk-wb-sec[data-group=\"yours\"]') && document.querySelector('.desk-wb-sec[data-group=\"doing\"]'))", 'workbench open')
  // Its pages, on the real core: an idea is kept, a goal takes a to-do, set aside it holds it, and it goes on again.
  const press = (key, what) => until(page, `(() => { const b = [...document.querySelectorAll('[data-key]')].find((n) => n.dataset.key.startsWith(${JSON.stringify(key)}) && !n.disabled); if (!b) return false; b.focus(); b.click(); return true })()`, what)
  const fill = (key, text) => run(win, `(() => { const f = document.querySelector('[data-key="${key}"]'); f.value = ${JSON.stringify(text)}; f.dispatchEvent(new Event('input')); f.form.requestSubmit() })()`)
  await press('wb-page:ideas', 'ideas page')
  await until(page, `Boolean(document.querySelector('[data-key="b-idea"]'))`, 'idea field')
  await fill('b-idea', '门口放一把伞')
  await until(page, `document.querySelector('.desk-board-words')?.textContent === '门口放一把伞'`, 'idea kept')
  await press('wb-page:goals', 'goals page')
  await press('b-new-goal', 'new goal')
  await fill('bf-text', '收拾好门口')
  await until(page, `!document.querySelector('.desk-board-form') && Boolean(document.querySelector('.desk-board-goal'))`, 'goal made')
  await press('wb-page:ideas', 'ideas page again')
  await press('b-take:', 'take it up')
  await run(win, `(() => { const s = document.querySelector('[data-key="bf-goal"]'); s.value = s.options[1].value; s.dispatchEvent(new Event('change')) })()`)
  await run(win, `document.querySelector('.desk-board-form').requestSubmit()`)
  await until(page, `!document.querySelector('.desk-board-form')`, 'to-do made')
  await press('wb-page:goals', 'goals page again')
  await press('b-more:', 'more about the goal')
  await until(page, `(() => { const one = [...document.querySelectorAll('.desk-popmenu__item')].find((item) => item.textContent.includes('暂时搁置')); one?.click(); return Boolean(one) })()`, 'set the goal aside')
  await press('wb-page:tasks', 'tasks page')
  report.aside = await until(page, `document.querySelector('[data-group="shelved"]') ? !document.querySelector('[data-group="waiting"]').textContent.includes('门口放一把伞') : null`, 'to-do held')
  await press('wb-page:goals', 'goals page once more')
  await press('b-fold:shelved', 'what is set aside')
  await press('b-hold:', 'go on')
  await press('wb-page:tasks', 'tasks page again')
  await until(page, `document.querySelector('[data-group="waiting"]').textContent.includes('门口放一把伞') && !document.querySelector('[data-group="shelved"]')`, 'to-do goes on')
  report.board = await run(win, `(async () => { const { data } = await window.desktop.core.getBoard(); return [data.goals.length, data.todos[0].goal_id === data.goals[0].item_id, data.ideas[0].state] })()`)
  // The goal is switched on: what costs something asks first and calls nobody. Switched off again, it only stands there.
  await run(win, `(async () => { const c = window.desktop.core; const { data } = await c.getBoard(); const t = data.todos[0]; await c.controlBoard({ action: 'edit', item_id: t.item_id, generation: t.generation, external: true }) })()`)
  await press('wb-page:goals', 'goals page to switch on')
  await press('b-auto:', 'the switch')
  await press('wb-page:tasks', 'tasks page to be asked')
  const asks = await until(page, `document.querySelector('[data-key^="in-allow:"]') && document.querySelector('[data-key^="b-allow:"]') ? document.querySelectorAll('[data-key^="in-allow:"]').length : null`, 'asked first')
  const matters = await run(win, `(async () => (await window.desktop.core.getWorkbench()).data.works.length)()`)
  await press('wb-page:goals', 'goals page to switch off')
  await press('b-auto:', 'the switch again')
  await press('wb-page:tasks', 'tasks page after')
  report.arranged = [asks, matters, await until(page, `!document.querySelector('[data-key^="in-allow:"]')`, 'no longer asked')]
  await until(page, "(() => { const b = document.querySelector('#nav [data-key=\"s:lobby\"]'); b && b.click(); return Boolean(b) && Boolean(document.getElementById('input')) })()", 'back to the lobby')
  report.saved = await run(win, `(async () => { const c = window.desktop.core; const m = (await c.snapshot({ space_id: 'lobby' })).data.messages.at(-1); const one = await c.readMessage({ space_id: 'lobby', message_id: m.message_id }); return one.ok && one.data.message.body === m.body })()`)

  await free()
  await type('@青竹 慢慢做这件事')
  await click('改要求')
  await run(win, `(() => { const f = document.querySelector('.desk-amend input'); f.value = '换个做法'; f.dispatchEvent(new Event('input')); f.form.requestSubmit() })()`)
  await last('按新要求改好了')
  report.amend = 'one changed reply'

  await free()
  await type('@青竹 再慢慢做一件')
  await until(page, `[...document.querySelectorAll('button')].some((n) => n.getAttribute('aria-label') === '立刻停')`, 'stop offered')
  await type('@青竹 插一句')
  await last('这条排着')
  await new Promise((resolve) => setTimeout(resolve, 300))
  report.staysAtNewest = await run(win, `(() => { const s = document.getElementById('stream'); return document.getElementById('rows').offsetHeight - s.scrollTop - s.clientHeight < 2 })()`)
  await shot(win, 'member-busy.png')
  await click('立刻停')
  await seen('已停下')
  await last('恢复后会看到这条')
  await click('恢复')
  await last('收到：@青竹 插一句')
  report.stop = 'stopped; the queued message waited and was answered after the user resumed'

  await free()
  await type('@青竹 超长的事')
  await last('长度上限')
  await free()
  await type('@青竹 中途断掉')
  // The core goes on by itself twice before it asks.
  await last('自动接了两次也没成')
  await shot(win, 'member-unknown.png')
  await click('看过了，不等了')
  await last('你确认过不等了')
  await free()
  report.settle = 'cut off, resumed twice by itself, then settled by the user, member usable again'

  for (const [allow, expected] of [[false, '没有执行'], [true, '已经执行']]) {
    await type('@青竹 需要批准的事')
    await until(page, `(() => { const card = document.querySelector('#rows .desk-ask'); return card && card.textContent.includes('青竹') && card.textContent.includes('等你批准') && card.textContent.includes('<b>') && !card.querySelector('b') && [...card.querySelectorAll('button')].map((b) => b.textContent).join() === '不允许,允许这一次' })()`, 'card in the conversation, as plain text')
    if (allow) await shot(win, 'member-asks.png')
    report.pageCanDecide = await run(win, `typeof window.approval !== 'undefined' || Object.keys(window.desktop.core).some((k) => /decide/i.test(k))`)
    // The button stays off for a moment, so a click meant for something else cannot allow anything.
    if (allow) await click('允许这一次')
    else await click('不允许')
    await last(expected)
    await until(page, `!document.querySelector('.desk-ask')`, 'card gone once decided')
    await free()
  }
  report.approval = 'deny and allow both reached the agent'

  // Turned down in the conversation, then in the inbox, each with a word on what to do instead.
  await type('@青竹 需要批准的第三件')
  await until(page, `(() => { const f = document.querySelector('#rows .desk-ask textarea'); if (!f) return false; f.value = '先备份'; f.dispatchEvent(new Event('input')); return true })()`, 'words in the card')
  await shot(win, 'member-asks-words.png')
  await click('不允许，让 青竹 改')
  await last('收到：@青竹 刚才那个操作我没同意。先备份')
  await free()
  await type('@青竹 需要批准的第四件')
  await until(page, `Boolean(document.querySelector('#rows .desk-ask'))`, 'fourth request')
  await run(win, `document.querySelector('#nav [data-key="inbox"]').click()`)
  await until(page, `(() => { const f = document.querySelector('#view .desk-ask textarea'); if (!f) return false; f.value = '换个文件'; f.dispatchEvent(new Event('input')); return [...document.querySelectorAll('#view .desk-ask button')].some((b) => b.textContent === '不允许，让 青竹 改') })()`, 'words in the inbox')
  await shot(win, 'inbox-words.png')
  await click('不允许，让 青竹 改')
  await run(win, `document.querySelector('#nav [data-key="s:lobby"]').click()`)
  await last('收到：@青竹 刚才那个操作我没同意。换个文件')
  await free()
  report.turnedDown = 'twice with words; nothing was executed: ' + await run(win, `[...document.querySelectorAll('.msg-row--agent')].filter((n) => n.textContent.includes('已经执行')).length === 1`)

  // Left to the user: picked with a word added, then answered in the user's own words.
  await type('@青竹 有件事拿不准')
  await until(page, `(() => { const box = document.querySelector('.desk-ask__box'); return box && box.textContent.includes('走<b>哪条</b>路？') && !box.querySelector('b') })()`, 'question as plain text')
  await free()
  report.askedInInbox = await run(win, `window.desktop.core.listInbox().then((r) => r.data.items.map((item) => item.kind + ' ' + item.reason))`)
  await run(win, `(() => { document.querySelectorAll('.desk-ask__box input')[1].click(); const f = document.querySelector('.desk-ask__box textarea'); f.value = '迟点走也行'; f.dispatchEvent(new Event('input')) })()`)
  await shot(win, 'member-question.png')
  await click('就这么定')
  await last('收到：@青竹 就按「小路」来。迟点走也行')
  await until(page, `document.querySelector('.desk-ask__done')?.textContent.includes('你已经答复')`, 'question closed')
  // What was picked is kept for everyone without any member noting it down.
  report.chosen = await run(win, `window.desktop.core.listMemories({ scope: 'work' }).then((r) => r.data.items.filter((item) => item.chosen).map((item) => item.text))`)
  if (report.chosen.length !== 1 || !report.chosen[0].endsWith('用户选定：就按「小路」来。迟点走也行 (小路: 快)')) throw new Error('the pick was not kept: ' + JSON.stringify(report.chosen))
  await free()
  await type('@青竹 看看成果')
  await click('可以，就这样')
  await last('收到：@青竹 可以，就这样。')
  await free()
  report.questions = 'picked with a word added; a result accepted; both closed'

  // A long command: every line of it stands above the button.
  await type('@青竹 需要批准的长命令')
  await until(page, `document.querySelector('#rows .desk-ask')?.textContent.includes('rm -rf demo')`, 'long request')
  report.longWhole = await run(win, `(() => { const n = document.querySelector('#rows .desk-ask__title--whole'); return n.scrollHeight <= n.clientHeight + 1 && n.innerText.split('\\n').length > 40 })()`)
  report.longSeen = await run(win, `(() => { const s = document.getElementById('stream'); return document.getElementById('rows').offsetHeight - s.scrollTop - s.clientHeight < 3 })()`)
  await new Promise((resolve) => setTimeout(resolve, 600)) // the card fades in
  await shot(win, 'member-long.png')
  await click('允许这一次')
  await until(page, `[...document.querySelectorAll('.msg-row--agent')].filter((n) => n.textContent.includes('已经执行')).length === 2`, 'long command allowed')
  await free()
  await type('@青竹 需要批准的藏字命令')
  await seen('已经自动拒绝')
  await free()
  report.hidden = 'a request that cannot be shown in full is refused and reported'
  await shot(win, 'member-refused.png')

  // Tightening needs no dialog; loosening opens a native one and is left to a person.
  await run(win, `[...document.querySelectorAll('#nav .desk-item')].find((n) => n.textContent.includes('青竹') && n.dataset.key.startsWith('m:')).click()`)
  await until(page, `Boolean(document.querySelector('[data-key="tier:observe"]'))`, 'tier picker')
  await run(win, `document.querySelector('[data-key="tier:observe"]').click()`)
  await until(page, `document.querySelector('.desk-tier--on')?.textContent.startsWith('观察')`, 'observe in force')
  await type('@青竹 还是需要批准的事')
  await until(page, `[...document.querySelectorAll('.msg-row--agent')].filter((n) => n.textContent.includes('没有执行')).length === 5`, 'refused without asking')
  report.observe = 'refused without asking the user'
  // Reading older messages: new ones are counted and never move the page.
  await free()
  await run(win, `document.getElementById('stream').scrollTop = 0`)
  await new Promise((resolve) => setTimeout(resolve, 300))
  await run(win, `window.desktop.core.postMessage({ space_id: 'lobby', client_request_id: 'steps-late', body: '@青竹 晚到的话', mentioned_member_ids: ['mem_qz'] })`)
  await seen('收到：@青竹 晚到的话')
  report.reading = await run(win, `({ top: document.getElementById('stream').scrollTop, jump: document.getElementById('jump').textContent })`)
  await shot(win, 'member-done.png')

  // Rooms, against the real core: opened from a message, kept apart from the lobby, paused, closed, opened again.
  const key = (name) => `[...document.querySelectorAll('[data-key]')].find((n) => n.dataset.key === ${JSON.stringify(name)})`
  await run(win, `document.getElementById('stream').scrollTop = 1e6`)
  await run(win, `[...document.querySelectorAll('.msg-row')].find((n) => n.textContent.includes('谁想接都行')).querySelector('[data-key^="n:"]').click()`)
  await until(page, `Boolean(document.querySelector('#view .desk-form .desk-excerpt, #panel .desk-form .desk-excerpt'))`, 'room form with its source')
  await run(win, `(() => { const form = document.querySelector('#view form'); form.querySelector('input').value = '试一间'; form.requestSubmit() })()`)
  await until(page, `document.getElementById('space-title').textContent === '试一间'`, 'room opened')
  report.roomMembers = await run(win, `document.getElementById('space-subtitle').textContent`)
  await type('房间里的第一句')
  await seen('房间里的第一句')
  await until(page, `[...document.querySelectorAll('.msg-row--agent')].filter((n) => n.textContent.includes('收到：房间里的第一句')).length === 2`, 'both answered from sessions of their own for this room')
  if (!await run(win, `document.getElementById('panel').textContent.includes('来历')`)) await run(win, `document.getElementById('panel-toggle').click()`)
  await until(page, `document.getElementById('panel').textContent.includes('来历')`, 'room panel')
  // The summary goes through shell and core; what the core cannot do yet is not on the page at all.
  await run(win, `(() => { const n = document.querySelector('input[aria-label="房间简介"]'); n.value = '试试简介'; n.form.requestSubmit() })()`)
  await until(page, `document.getElementById('space-subtitle').textContent.includes('试试简介')`, 'summary changed')
  await until(page, `document.getElementById('btn-voice').classList.contains('hidden')`, 'no voice button without voice')
  await run(win, `document.getElementById('btn-plus').click()`)
  await until(page, `document.querySelector('.desk-popmenu')?.textContent === '图片或文件@ 成员'`, 'the plus menu offers only what works')
  await run(win, `document.querySelector('.desk-popmenu').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`)
  await click('置顶')
  await click('取消置顶')
  await click('请出去')
  await click('请进来')
  await click('暂停')
  await until(page, `document.getElementById('notices').textContent.includes('房间已暂停')`, 'paused')
  await shot(win, 'member-room.png')
  await click('恢复房间')
  await click('归档')
  await until(page, `document.getElementById('input').disabled`, 'closed')
  await click('重新打开')
  await until(page, `!document.getElementById('input').disabled`, 'open again')
  // Topbar icon-only source button: shows source + excerpt on hover, jumps to lobby with a return button back to the room.
  await until(page, `(() => { const b = document.getElementById('space-origin'); return b && !b.classList.contains('hidden') && b.textContent === '' && Boolean(b.querySelector('svg')) && b.title.includes('大厅') && b.title.includes('谁想接都行') })()`, 'topbar icon-only origin button with excerpt')
  await run(win, `document.getElementById('space-origin').click()`)
  await until(page, `document.getElementById('space-title').textContent === '大厅' && !document.getElementById('back-inbox').classList.contains('hidden') && document.getElementById('back-inbox').textContent.includes('回到「试一间」')`, 'jumped to lobby with return button')
  await shot(win, 'member-room-return.png')
  await run(win, `document.getElementById('back-inbox').click()`)
  await until(page, `document.getElementById('space-title').textContent === '试一间' && document.getElementById('back-inbox').classList.contains('hidden')`, 'returned to room from lobby')
  // Change room visibility: tightening takes effect immediately; opening asks in the shell dialog (cancel keeps it members-only, confirm opens it).
  if (!await run(win, `Boolean(document.querySelector('.desk.with-panel'))`)) await run(win, `document.getElementById('panel-toggle').click()`)
  await until(page, `Boolean(document.querySelector('.desk.with-panel')) && !document.getElementById('panel').inert && Boolean(document.querySelector('#panel [data-key="vis:members"]'))`, 'visibility controls')
  await run(win, `document.querySelector('#panel [data-key="vis:members"]').click()`)
  await until(page, `document.querySelector('#panel [data-key="vis:members"]')?.getAttribute('aria-pressed') === 'true'`, 'tightened to members only')
  const roomDialogs = []
  const origBox = dialog.showMessageBox
  try {
    let answer = 0
    dialog.showMessageBox = async (_window, options) => { roomDialogs.push({ message: options.message, detail: options.detail, response: answer }); return { response: answer } }
    const toastBefore = await run(win, `document.getElementById('toast').classList.contains('hidden') ? '' : document.getElementById('toast').textContent`)
    await run(win, `document.querySelector('#panel [data-key="vis:all"]').click()`)
    await new Promise((resolve) => setTimeout(resolve, 350))
    const stayedMembers = await run(win, `document.querySelector('#panel [data-key="vis:members"]')?.getAttribute('aria-pressed') === 'true' && (document.getElementById('toast').classList.contains('hidden') || document.getElementById('toast').textContent === ${JSON.stringify(toastBefore)})`)
    if (!stayedMembers) throw new Error('cancelling visibility open changed state or showed error')
    answer = 1
    await run(win, `document.querySelector('#panel [data-key="vis:all"]').click()`)
    await until(page, `document.querySelector('#panel [data-key="vis:all"]')?.getAttribute('aria-pressed') === 'true'`, 'opened to all members')
  } finally {
    dialog.showMessageBox = origBox
  }
  await click('看原话')
  await until(page, `document.getElementById('space-title').textContent === '大厅' && [...document.querySelectorAll('.msg-row')].some((n) => n.textContent.includes('谁想接都行') && n.textContent.includes('从这里开了房间'))`, 'back at the words it came from')
  // Rename room from elsewhere (while staying in Lobby): inline input in left sidebar, no stage switch, no mismatched right panel.
  await run(win, `(() => { const b = [...document.querySelectorAll('#nav .desk-item')].find((n) => n.textContent.includes('试一间')); const r = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 10 })) })()`)
  await until(page, `Boolean(document.querySelector('.desk-popmenu'))`, 'room context menu')
  await run(win, `[...document.querySelectorAll('.desk-popmenu button')].find((n) => n.textContent === '改名').click()`)
  await until(page, `Boolean(document.querySelector('#nav [data-rename-input]')) && document.getElementById('space-title').textContent === '大厅' && !document.querySelector('.desk.with-panel')`, 'inline rename in sidebar without leaving lobby')
  await shot(win, 'member-room-rename.png')
  // Clicking away saves as well, and the caret stays where the user went. A window without the system's focus sends no blur by itself.
  await run(win, `(() => { const f = document.querySelector('#nav [data-rename-input]'); f.value = '试一间·二'; f.dispatchEvent(new Event('input')); document.getElementById('input').focus(); f.dispatchEvent(new FocusEvent('blur')) })()`)
  await until(page, `!document.querySelector('#nav [data-rename-input]') && [...document.querySelectorAll('#nav .desk-item')].some((n) => n.textContent.includes('试一间·二'))`, 'renamed by clicking away')
  await new Promise((resolve) => setTimeout(resolve, 300))
  if (!await run(win, `document.activeElement === document.getElementById('input')`)) throw new Error('renaming took the caret back')
  await run(win, `(() => { const b = [...document.querySelectorAll('#nav .desk-item')].find((n) => n.textContent.includes('试一间·二')); const r = b.getBoundingClientRect(); b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 20, clientY: r.top + 10 })) })()`)
  await until(page, `Boolean(document.querySelector('.desk-popmenu'))`, 'room context menu again')
  await run(win, `[...document.querySelectorAll('.desk-popmenu button')].find((n) => n.textContent === '改名').click()`)
  await until(page, `Boolean(document.querySelector('#nav [data-rename-input]'))`, 'inline rename again')
  await run(win, `(() => { const f = document.querySelector('#nav [data-rename-input]'); f.value = '试一间·改'; f.dispatchEvent(new Event('input')); f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })) })()`)
  await until(page, `!document.querySelector('#nav [data-rename-input]') && [...document.querySelectorAll('#nav .desk-item')].some((n) => n.textContent.includes('试一间·改')) && document.getElementById('space-title').textContent === '大厅'`, 'renamed inline from lobby')
  report.room = 'made from a message, changed, visibility toggled, renamed inline from lobby, paused, closed, opened again; both places lead to each other'

  // Files, against the real core: taken in, given to the member who was asked, kept for showing; one taken away again.
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const drop = (files) => run(win, `(() => { const d = new DataTransfer(); for (const [name, type, text] of ${JSON.stringify(files)}) d.items.add(new File([type === 'image/png' ? Uint8Array.from(atob(text), (c) => c.charCodeAt(0)) : text], name, { type })); document.getElementById('stage').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: d })) })()`)
  const chips = (count) => until(page, `document.querySelectorAll('.desk-att-chip:not(.is-uploading)').length === ${count}`, count + ' files above the input')
  const staged = () => run(win, `window.desktop.core.stagedAttachments({ space_id: 'lobby' }).then((r) => r.data.attachments.length)`)
  await free()
  await drop([['说明.txt', 'text/plain', '验收码 42'], ['图.png', 'image/png', PNG], ['多余.md', 'text/markdown', '不要了']])
  await chips(3)
  await run(win, `document.querySelector('[aria-label="去掉 多余.md"]').click()`)
  await chips(2)
  report.files = { staged: await staged(), hint: await run(win, `document.getElementById('hint').textContent`) }
  await type('@青竹 看附件')
  await seen('读到了验收码 42')
  await seen('附件没有全部传给 青竹：没法确认能不能收图片')
  report.files.after = await staged()
  report.files.readBack = await run(win, `window.desktop.core.snapshot({ space_id: 'lobby' }).then(async (r) => Promise.all(r.data.messages.findLast((m) => m.attachments?.length).attachments.map(async (a) => { const f = await window.desktop.core.readAttachment({ space_id: 'lobby', attachment_id: a.attachment_id }); return [a.name, f.data.media_type, f.data.bytes.length] })))`)
  report.files.refused = await run(win, `window.desktop.core.addAttachment({ space_id: 'lobby', name: '假.png', media_type: 'image/png', bytes: new Uint8Array([1, 2, 3]) }).then((r) => r.error)`)
  await shot(win, 'member-files.png')

  // Taken back before anyone began: words and file stand at the input again, and go out as a new message.
  await free()
  await type('@青竹 慢慢做第三件')
  await stateOf('青竹', '正在忙')
  await drop([['再看.txt', 'text/plain', '验收码 43']])
  await chips(1)
  await type('@青竹 看附件，第二份')
  await click('撤回')
  await until(page, `document.getElementById('input').value === '@青竹 看附件，第二份' && document.querySelectorAll('.desk-att-chip').length === 1`, 'words and file are back')
  await until(page, `![...document.querySelectorAll('.msg-row')].some((n) => n.textContent.includes('第二份'))`, 'gone from the conversation')
  await shot(win, 'member-withdrawn.png')
  await run(win, `document.getElementById('btn-send').click()`)
  await seen('第二份')
  await click('立刻停')
  await click('恢复')
  await seen('读到了验收码 43')
  report.withdrawn = 'taken back with its file, sent again, answered'

  // The program behind a member ends: said so, and one button brings the same session back.
  await free()
  await type('@青竹 说完就下线')
  await stateOf('青竹', '连不上')
  if (!await run(win, `Boolean(document.querySelector('#panel [data-key="again:mem_qz"]'))`)) await run(win, `[...document.querySelectorAll('#nav .desk-item')].find((n) => n.textContent.includes('青竹') && n.dataset.key.startsWith('m:')).click()`)
  await until(page, `Boolean(document.querySelector('#panel [data-key="again:mem_qz"]'))`, 'offered to connect again')
  await shot(win, 'member-lost.png')
  await run(win, `document.querySelector('#panel [data-key="again:mem_qz"]').click()`)
  await free()
  await type('@青竹 接回来了吗')
  await seen('收到：@青竹 接回来了吗')
  report.reconnected = 'same member answers again'

  // Said while the user is elsewhere: counted by the core, gone once read.
  await run(win, key('inbox') + '.click()')
  await run(win, `window.desktop.core.postMessage({ space_id: 'lobby', client_request_id: 'steps-away', body: '@青竹 我先走开', mentioned_member_ids: ['mem_qz'] })`)
  await until(page, `Boolean(${key('s:lobby')}.querySelector('.desk-badge'))`, 'counted while away')
  report.unread = await run(win, `window.desktop.core.health().then((r) => r.data.unread_count)`)
  await run(win, key('s:lobby') + '.click()')
  await until(page, `!${key('s:lobby')}.querySelector('.desk-badge')`, 'read')
  await new Promise((resolve) => setTimeout(resolve, 900))
  report.unreadAfter = await run(win, `window.desktop.core.health().then((r) => r.data.unread_count)`)

  // Found by its words in quick jump, and shown where it was said.
  await run(win, key('quickjump') + '.click()')
  await until(page, `Boolean(document.querySelector('.desk-qj__input'))`, 'quick jump open')
  await run(win, `(() => { const f = document.querySelector('.desk-qj__input'); f.value = '房间里的第一句'; f.dispatchEvent(new Event('input')) })()`)
  await until(page, `Boolean(document.querySelector('.desk-qj__item--msg'))`, 'found')
  await run(win, `document.querySelector('.desk-qj__item--msg').click()`)
  await until(page, `document.getElementById('space-title').textContent === '试一间·改' && Boolean(document.querySelector('.desk-flash'))`, 'shown where it was said')
  report.search = 'found and opened in its room'

  // Delete the room: cancel keeps it open with no error; confirm deletes it and moves cleanly back to Lobby without 404 error.
  if (!await run(win, `Boolean(document.querySelector('.desk.with-panel'))`)) await run(win, `document.getElementById('panel-toggle').click()`)
  await until(page, `Boolean(document.querySelector('.desk.with-panel')) && !document.getElementById('panel').inert && Boolean(document.querySelector('#panel [data-key="delete-room"]'))`, 'delete room button')
  const origDeleteBox = dialog.showMessageBox
  try {
    let answer = 0
    dialog.showMessageBox = async (_window, options) => { roomDialogs.push({ message: options.message, detail: options.detail, response: answer }); return { response: answer } }
    const toastBefore = await run(win, `document.getElementById('toast').classList.contains('hidden') ? '' : document.getElementById('toast').textContent`)
    await run(win, `document.querySelector('#panel [data-key="delete-room"]').click()`)
    await new Promise((resolve) => setTimeout(resolve, 350))
    const stayedOpen = await run(win, `document.getElementById('space-title').textContent === '试一间·改' && (document.getElementById('toast').classList.contains('hidden') || document.getElementById('toast').textContent === ${JSON.stringify(toastBefore)})`)
    if (!stayedOpen) throw new Error('cancelling delete closed room or showed error')
    answer = 1
    await run(win, `document.querySelector('#panel [data-key="delete-room"]').click()`)
    await until(page, `document.getElementById('space-title').textContent === '大厅' && ![...document.querySelectorAll('#nav .desk-item')].some((n) => n.textContent.includes('试一间·改')) && document.getElementById('toast').textContent.includes('已删除')`, 'deleted room and returned to lobby cleanly')
  } finally {
    dialog.showMessageBox = origDeleteBox
  }
  report.roomDialogs = roomDialogs.map((d) => ({ message: d.message, response: d.response }))

  // Settings really kept by the core.
  await run(win, `window.desktop.core.updateSettings({ names: { human: '小主', members: { mem_qz: '阿青' } } })`)
  await stateOf('阿青', '可以聊')
  report.names = await run(win, `window.desktop.core.updateSettings({ names: { human: '阿青' } }).then((r) => r.error)`)
  await run(win, `window.desktop.core.updateSettings({ names: { members: { mem_qz: null } } })`)
  await stateOf('青竹', '可以聊')
  await run(win, key('settings') + '.click()')
  await until(page, `document.querySelectorAll('#dialog-body .set-row').length > 2`, 'settings')
  await new Promise((resolve) => setTimeout(resolve, 500))
  report.settings = await run(win, `[...document.querySelectorAll('#dialog-body .set-row__title strong')].map((n) => n.textContent)`)
  await shot(win, 'member-settings.png')

  // Where the data is kept: the shell picks the folder and asks; a move waits for the next start and can be taken back.
  const pickBefore = dialog.showOpenDialog, askBefore = dialog.showMessageBox, home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pivoom-place-'))
  const placed = [], at = () => run(win, 'window.desktop.dataPlace.state()'), move = () => run(win, 'window.desktop.dataPlace.move()')
  try {
    fs.writeFileSync(path.join(home, 'mine.txt'), 'x')
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [home] })
    for (const response of [0, 1]) {
      dialog.showMessageBox = async (_window, options) => { placed.push(options.detail.includes(home)); return { response } }
      const result = await move(), state = await at()
      placed.push(result.ok, result.error ?? null, state.pending === path.join(home, 'Pivoom-Data'), fs.readdirSync(home).length)
    }
    placed.push((await run(win, 'window.desktop.dataPlace.drop()')).ok, (await at()).pending, fs.readdirSync(home).join())
    // The readable folders: only what is in them opens, only what is over may go, and a move takes effect at once.
    const kept = () => run(win, 'window.desktop.archive.state()'), first = await kept(), made = fs.readdirSync(first.dir)
    const inside = path.join(first.dir, made[0]), call = (name, ...args) => run(win, `window.desktop.archive.${name}(${args.map((one) => JSON.stringify(one)).join()})`)
    const said = [first.usual, made.length > 0, (await call('open', inside)).ok, (await call('open', home)).error, (await call('open', path.join(first.dir, '..'))).error, (await call('trash', inside)).error, (await call('trash', first.dir)).error]
    fs.writeFileSync(path.join(inside, 'mine.md'), 'mine')
    const target = path.join(home, path.basename(first.dir)), moved = await call('move'), now = await kept()
    said.push(moved.ok ? moved.left ?? 'moved' : moved.error, now.dir === target, now.usual, fs.existsSync(first.dir), fs.readFileSync(path.join(target, made[0], 'mine.md'), 'utf8'))
    const works = await run(win, `(async () => { const { data } = await window.desktop.core.getBoard(); return [...data.goals, ...data.todos].map((item) => item.folder ?? '') })()`)
    said.push(works.some(Boolean) && works.filter(Boolean).every((one) => one.startsWith(target)))
    said.push((await call('move', true)).ok, (await kept()).usual, fs.existsSync(target), fs.existsSync(path.join(first.dir, made[0], 'mine.md')))
    report.archive = said
  } finally { dialog.showOpenDialog = pickBefore; dialog.showMessageBox = askBefore; fs.rmSync(home, { recursive: true, force: true }) }
  report.place = placed
  await run(win, `document.getElementById('dialog-close').click()`)
  if (!process.env.PIVOOM_PLATFORMS) return report

  // A new member, from the page's button to its first answer. The program behind it is synthetic.
  await click('接入成员')
  await until(page, `Boolean(${key('new:agy')}) || document.getElementById('view').textContent.includes('已接入')`, 'platforms listed')
  await shot(win, 'member-platforms.png')
  const join = () => run(win, `void (window.joined = window.desktop.core.connectMember({ platform: 'agy' }))`)
  const result = () => run(win, 'window.joined')
  await join()
  await until(connecting, `document.getElementById('title').textContent.includes('接入')`, 'asked about the platform')
  report.sessionsAsked = await run(connecting(), `document.querySelectorAll('input').length`)
  await shot(connecting(), 'connect.png')
  await run(connecting(), `document.getElementById('no').click()`)
  report.refused = (await result()).error
  await join()
  await until(connecting, `document.getElementById('title').textContent.includes('接入')`, 'window again')
  await run(win, `void (window.joinedNow = [], window.desktop.core.onJoined((one) => window.joinedNow.push(one)))`)
  await run(connecting(), `document.getElementById('yes').click()`)
  const made = await result()
  if (!made.ok) throw new Error('not connected: ' + made.error)
  report.joined = JSON.stringify(await run(win, 'window.joinedNow'))
  if (!/^\[\{"platform":"\w+","ok":true\}\]$/.test(report.joined)) throw new Error('not told who joined: ' + report.joined)
  const name = made.data.display_name
  await stateOf(name, '可以聊')
  report.connected = name
  await run(win, key('s:lobby') + '.click()')
  await type(`@${name} 新来的你好，记下用途`)
  await until(page, `[...document.querySelectorAll('.msg-row--agent')].some((n) => n.querySelector('.author-name').textContent === ${JSON.stringify(name)} && n.textContent.includes('新来的你好'))`, 'answered by the new member')
  // Renewed and disconnected: the native question is answered here in place of a person.
  const ask = dialog.showMessageBox
  const asked = []
  dialog.showMessageBox = async (_window, options) => { asked.push(options.message); return { response: 1 } }
  const id = JSON.stringify(made.data.member_id)
  report.renewed = (await run(win, `window.desktop.core.renewMember({ member_id: ${id} })`)).ok
  await run(win, `document.querySelector('[data-key="m:' + ${id} + '"]').click()`)
  // The session in use is one row; opening it shows them all.
  await until(page, `Boolean(document.querySelector('#panel [data-key="session-summary"]'))`, 'the session in use in one row')
  await run(win, `document.querySelector('#panel [data-key="session-summary"]').click()`)
  await until(page, `document.querySelector('#panel .desk-session--on')?.textContent.includes('记事')`, 'what its session is for, in its own words')
  report.changeSession = await run(win, `document.getElementById('panel').textContent.includes('换个会话')`)
  const folds = `document.querySelector('#panel [data-key="more:own"], #panel [data-key="more:closed"]')`
  await until(page, `Boolean(${folds})`, 'sessions of the user wait apart')
  await run(win, folds + '.click()')
  // Giving it one is a button on the session itself, and the same button takes it back.
  const pin = `document.querySelector('#panel .desk-session--on [data-key^="pin:"]')`
  await run(win, pin + '.click()')
  await until(page, pin + `?.getAttribute('aria-pressed') === 'true'`, 'assigned from the list')
  await shot(win, 'member-pinned.png')
  await run(win, pin + '.click()')
  report.pin = await until(page, pin + `?.getAttribute('aria-pressed') !== 'true'`, 'and taken back')
  report.ownSession = await until(page, `[...document.querySelectorAll('#panel .desk-session strong')].map((n) => n.textContent).find((text) => text.includes('读书'))`, 'and can be looked at')
  await shot(win, 'member-connected.png')

  // A folder of the user's for the lobby: picked in the system's dialog, asked once, and worked in from the next turn on.
  const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'pivoom-project-')))
  const pick = dialog.showOpenDialog
  try {
    let picked = []
    dialog.showOpenDialog = async () => ({ canceled: !picked.length, filePaths: picked })
    const choose = (clear) => run(win, `window.desktop.core.setProjectFolder({ space_id: 'lobby', clear: ${clear} })`)
    const cancelled = (await choose(false)).error
    picked = [project]
    // The session given back a moment ago may still be loading; that passes by itself.
    let set = await choose(false)
    report.folderWaits = 0
    while (set.error === 'member_busy' && report.folderWaits < 20) {
      report.folderWaits++
      await new Promise((done) => setTimeout(done, 250))
      set = await choose(false)
    }
    if (!set.ok) throw new Error('folder not set: ' + set.error)
    await run(win, key('s:lobby') + '.click()')
    await type(`@${name} 在项目里回一句`)
    await until(page, `[...document.querySelectorAll('.msg-row--agent')].some((n) => n.textContent.includes('在项目里回一句'))`, 'answered from the project folder')
    await stateOf(name, '可以聊')
    // The member's own panel may still be open; its button closes it first.
    const toggle = `document.getElementById('panel-toggle')`
    if (await run(win, `Boolean(document.querySelector('.desk.with-panel'))`)) await run(win, toggle + '.click()')
    await until(page, toggle + `.title === '详情'`, 'the panel is shut')
    await run(win, toggle + '.click()')
    await until(page, `document.querySelector('#panel .desk-path')?.textContent === ${JSON.stringify(project)}`, 'the folder is shown in the details')
    await shot(win, 'member-folder.png')
    const cwd = await run(win, `window.desktop.core.memberSessions({ member_id: ${id}, space_id: 'lobby' }).then((r) => r.data.sessions.find((s) => s.key === r.data.current)?.cwd)`)
    const asks = fs.existsSync(path.join(project, '.agents', 'hooks.json'))
    await run(win, `document.querySelector('[data-key="folder-clear"]').click()`)
    await until(page, `document.getElementById('panel').textContent.includes('还没选')`, 'and is given up again')
    report.folder = { cancelled, cwd: cwd === project, asks, left: fs.readdirSync(project).length }
    if (!report.folder.cwd || !asks || report.folder.left) throw new Error('project folder: ' + JSON.stringify(report.folder))
  } finally {
    dialog.showOpenDialog = pick
    // The member's program still stands in it until its next turn, or until everything ends.
    process.once('exit', () => { try { fs.rmSync(project, { recursive: true, force: true, maxRetries: 5 }) } catch { /* left to the system */ } })
  }

  // What it kept is on the page of memories: put right there, shown in its earlier wording, forgotten after a question.
  await run(win, key('s:lobby') + '.click()')
  await type(`@${name} 记住，交稿定在周五`)
  await stateOf(name, '可以聊')
  await run(win, key('memory') + '.click()')
  await until(page, `document.querySelector('#view .desk-memory')?.textContent.includes('交稿定在周五')`, 'kept')
  report.memory = { from: await run(win, `document.querySelector('#view .desk-memory__from').textContent`) }
  await click('改正 / 标过时')
  await run(win, `(() => { const f = document.querySelector('[data-key="mem-text"]'); f.value = '交稿定在周六'; f.dispatchEvent(new Event('input')) })()`)
  await click('保存修改')
  await until(page, `document.querySelector('#view .desk-memory__text')?.textContent === '交稿定在周六'`, 'put right')
  await click('改过 1 次')
  await until(page, `document.querySelector('.desk-memory__past')?.textContent.includes('交稿定在周五')`, 'its earlier wording')
  await shot(win, 'member-memory.png')
  await click('忘掉')
  await until(page, `(() => { const left = [...document.querySelectorAll('#view .desk-memory')]; return left.length === 1 && left[0].textContent.includes('你选的') })()`, 'forgotten, and only the pick is left')
  report.memory.sharing = [await run(win, `window.desktop.core.setMemorySharing(false).then((r) => r.ok)`), await run(win, `window.desktop.core.setMemorySharing(true).then((r) => r.ok)`), await run(win, `window.desktop.core.memorySettings().then((r) => r.data.share_direct)`)]
  await run(win, `document.querySelector('[data-key="m:' + ${id} + '"]').click()`)
  await click('断开')
  await stateOf(name, '没有接入')
  dialog.showMessageBox = ask
  report.asked = asked
  await click('接入成员')
  await until(page, `document.getElementById('view').textContent.includes('接回 ' + ${JSON.stringify(name)})`, 'the former member is offered first')
  await shot(win, 'member-back.png')
  await click('接回 ' + name)
  await until(connecting, `document.getElementById('title').textContent.includes('接上')`, 'the same member again')
  await run(connecting(), `document.getElementById('yes').click()`)
  await stateOf(name, '可以聊')
  report.rejoined = (await run(win, `window.desktop.core.listSpaces().then((r) => r.data.members.filter((m) => m.display_name.startsWith(${JSON.stringify(name)})).length)`)) === 1
  return report
}
