// Drives the real window and the approval window against two members played by test/fake-acp.cjs. Only used by the
// shell self-test when bindings are given; proves the wiring, not any platform.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

module.exports = async function memberSteps({ win, approval, connecting, dialog, outDir }) {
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
  const click = (label) => until(page, `(() => { const b = [...document.querySelectorAll('button')].find((n) => n.textContent === ${JSON.stringify(label)} && !n.disabled && !n.closest('[inert]')); b && b.click(); return Boolean(b) })()`, label)
  const last = (text) => until(page, `[...document.querySelectorAll('.msg-row')].at(-1)?.textContent.includes(${JSON.stringify(text)})`, text)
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
  await until(page, "Boolean(document.querySelector('.desk-wb-sec'))", 'workbench open')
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
  await until(page, `[...document.querySelectorAll('button')].some((n) => n.textContent === '立刻停')`, 'stop offered')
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
  await last('不确定')
  await shot(win, 'member-unknown.png')
  await click('看过了，不等了')
  await last('你确认过不等了')
  await free()
  report.settle = 'unknown outcome settled by the user, member usable again'

  for (const [allow, expected] of [[false, '没有执行'], [true, '已经执行']]) {
    await type('@青竹 需要批准的事')
    await until(approval, `document.getElementById('title').textContent.includes('<b>')`, 'approval window')
    await until(page, `(() => { const card = document.querySelector('#rows .desk-ask'); return card && card.textContent.includes('青竹') && card.textContent.includes('等你批准') && card.textContent.includes('<b>') && !card.querySelector('b') && [...card.querySelectorAll('button')].map((b) => b.textContent).join() === '不允许,去处理' })()`, 'card in the conversation, as plain text')
    if (allow) await shot(win, 'member-asks.png')
    report.allowArmedAtOnce = await run(approval(), `!document.getElementById('allow').disabled`)
    if (allow) await until(approval, `!document.getElementById('allow').disabled`, 'allow armed')
    else await shot(approval(), 'approval.png')
    report.pageCanDecide = await run(win, `typeof window.approval !== 'undefined' || Object.keys(window.desktop.core).some((k) => /decide/i.test(k))`)
    await run(approval(), `document.getElementById('${allow ? 'allow' : 'deny'}').click()`)
    await last(expected)
    await until(page, `!document.querySelector('.desk-ask')`, 'card gone once decided')
    await free()
  }
  report.approval = 'deny and allow both reached the agent'

  // Turned down in the conversation, then in the window, each with a word on what to do instead.
  await type('@青竹 需要批准的第三件')
  await until(page, `(() => { const f = document.querySelector('#rows .desk-ask textarea'); if (!f) return false; f.value = '先备份'; f.dispatchEvent(new Event('input')); return true })()`, 'words in the card')
  await shot(win, 'member-asks-words.png')
  await click('不允许，让 青竹 改')
  await last('收到：@青竹 刚才那个操作我没同意。先备份')
  await free()
  await type('@青竹 需要批准的第四件')
  await until(approval, `(() => { const f = document.getElementById('words'); if (!document.getElementById('title').textContent.includes('<b>')) return false; f.value = '换个文件'; f.dispatchEvent(new Event('input')); return document.getElementById('deny').textContent === '不允许，让 青竹 改' })()`, 'words in the window')
  await shot(approval(), 'approval-words.png')
  await run(approval(), `document.getElementById('deny').click()`)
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
  await free()
  await type('@青竹 看看成果')
  await click('可以，就这样')
  await last('收到：@青竹 可以，就这样。')
  await free()
  report.questions = 'picked with a word added; a result accepted; both closed'

  // A long command: "allow" stays off until it has been scrolled to the end, then works.
  await type('@青竹 需要批准的长命令')
  await until(approval, `document.getElementById('title').textContent.includes('rm -rf demo')`, 'long request')
  await new Promise((resolve) => setTimeout(resolve, 1300))
  report.longHeld = await run(approval(), `document.getElementById('allow').disabled && !document.getElementById('more').hidden`)
  await shot(approval(), 'approval-long.png')
  await run(approval(), `(() => { const n = document.getElementById('title'); n.scrollTop = n.scrollHeight })()`)
  await until(approval, `!document.getElementById('allow').disabled && document.getElementById('more').hidden`, 'allow after reading to the end')
  await shot(approval(), 'approval-long-end.png')
  await run(approval(), `document.getElementById('allow').click()`)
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
  await until(page, `document.getElementById('view').textContent.includes('从这句话开房间')`, 'room form with its source')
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
  await until(page, `document.querySelector('.desk-popmenu')?.textContent === '图片或文件@ 成员从这里开房间'`, 'the plus menu offers only what works')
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
  await click('看原话')
  await until(page, `document.getElementById('space-title').textContent === '大厅' && [...document.querySelectorAll('.msg-row')].some((n) => n.textContent.includes('谁想接都行') && n.textContent.includes('从这里开了房间'))`, 'back at the words it came from')
  report.room = 'made from a message, changed, paused, closed, opened again; both places lead to each other'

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
  await seen('附件没有全部传给 青竹：用的模型看不了图片')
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

  // Found by its words, and shown where it was said.
  await run(win, `(() => { const f = document.getElementById('filter'); f.value = '房间里的第一句'; f.dispatchEvent(new Event('input')) })()`)
  await until(page, `Boolean(document.querySelector('[data-key^="h:"]'))`, 'found')
  await run(win, `document.querySelector('[data-key^="h:"]').click()`)
  await until(page, `document.getElementById('space-title').textContent === '试一间' && Boolean(document.querySelector('.desk-flash'))`, 'shown where it was said')
  await run(win, `(() => { const f = document.getElementById('filter'); f.value = ''; f.dispatchEvent(new Event('input')) })()`)
  report.search = 'found and opened in its room'

  // Settings really kept by the core.
  await run(win, `window.desktop.core.updateSettings({ names: { human: '小主', members: { mem_qz: '阿青' } } })`)
  await stateOf('阿青', '可以聊')
  report.names = await run(win, `window.desktop.core.updateSettings({ names: { human: '阿青' } }).then((r) => r.error)`)
  await run(win, `window.desktop.core.updateSettings({ names: { members: { mem_qz: null } } })`)
  await stateOf('青竹', '可以聊')
  await run(win, key('settings') + '.click()')
  await until(page, `document.getElementById('dialog-body').textContent.includes('占用')`, 'settings')
  await new Promise((resolve) => setTimeout(resolve, 500))
  report.settings = await run(win, `[...document.querySelectorAll('#dialog-body strong')].map((n) => n.textContent)`)
  await shot(win, 'member-settings.png')
  await run(win, `document.getElementById('dialog-close').click()`)
  if (!process.env.PIVOOM_PLATFORMS) return report

  // A new member, from the page's button to its first answer. The program behind it is synthetic.
  await click('接入')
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
  await run(connecting(), `document.getElementById('yes').click()`)
  const made = await result()
  if (!made.ok) throw new Error('not connected: ' + made.error)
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
  await until(page, `document.querySelector('#panel .desk-session--on')?.textContent.includes('记事')`, 'what its session is for, in its own words')
  report.changeSession = await run(win, `document.getElementById('panel').textContent.includes('换个会话')`)
  await until(page, `Boolean(document.querySelector('#panel [data-key="more:own"]'))`, 'sessions of the user wait apart')
  await run(win, `document.querySelector('#panel [data-key="more:own"]').click()`)
  report.ownSession = await until(page, `[...document.querySelectorAll('#panel .desk-session strong')].map((n) => n.textContent).find((text) => text.includes('读书'))`, 'and can be looked at')
  await shot(win, 'member-connected.png')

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
  await until(page, `!document.querySelector('#view .desk-memory')`, 'forgotten')
  report.memory.sharing = [await run(win, `window.desktop.core.setMemorySharing(false).then((r) => r.ok)`), await run(win, `window.desktop.core.setMemorySharing(true).then((r) => r.ok)`), await run(win, `window.desktop.core.memorySettings().then((r) => r.data.share_direct)`)]
  await run(win, `document.querySelector('[data-key="m:' + ${id} + '"]').click()`)
  await click('断开')
  await stateOf(name, '没有接入')
  dialog.showMessageBox = ask
  report.asked = asked
  await click('接入')
  await until(page, `document.getElementById('view').textContent.includes('接回 ' + ${JSON.stringify(name)})`, 'the former member is offered first')
  await shot(win, 'member-back.png')
  await click('接回 ' + name)
  await until(connecting, `document.getElementById('title').textContent.includes('接上')`, 'the same member again')
  await run(connecting(), `document.getElementById('yes').click()`)
  await stateOf(name, '可以聊')
  report.rejoined = (await run(win, `window.desktop.core.listSpaces().then((r) => r.data.members.filter((m) => m.display_name.startsWith(${JSON.stringify(name)})).length)`)) === 1
  return report
}
