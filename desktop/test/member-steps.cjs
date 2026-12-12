// Drives the real window and the approval window against test/fake-acp.cjs. Only used by the
// shell self-test when a binding is given; proves the wiring, not any platform.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

module.exports = async function memberSteps({ win, approval, outDir }) {
  const run = (target, code) => target.webContents.executeJavaScript(code)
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
  const click = (label) => until(page, `(() => { const b = [...document.querySelectorAll('button')].find((n) => n.textContent === ${JSON.stringify(label)} && !n.disabled); b && b.click(); return Boolean(b) })()`, label)
  const last = (text) => until(page, `[...document.querySelectorAll('.msg-row')].at(-1)?.textContent.includes(${JSON.stringify(text)})`, text)
  const free = () => until(page, `document.getElementById('space-subtitle').textContent.includes('可以聊')`, 'member ready')
  const report = {}

  await until(page, `/可以聊|授权到期/.test(document.getElementById('space-subtitle').textContent)`, 'binding state')
  // With an expired grant the lobby still works; only sending to the member is held.
  if (await run(win, `document.getElementById('space-subtitle').textContent.includes('授权到期')`)) {
    await run(win, `document.querySelector('#target input:last-of-type[type=radio]') && [...document.querySelectorAll('#target input')].at(-1).click()`)
    await type('授权到期也能存')
    await last('只存在本机')
    await shot(win, 'member-expired.png')
    return { expired: await run(win, `document.getElementById('notices').textContent`) }
  }
  await type('你好 <b>青竹</b>')
  await last('收到：你好 <b>青竹</b>')
  report.reply = 'shown as plain text'
  report.atBottom = await run(win, `(() => { const s = document.getElementById('stream'); return s.scrollHeight - s.scrollTop - s.clientHeight < 2 })()`)

  await free()
  await type('慢慢做这件事')
  await click('改要求')
  await run(win, `(() => { const f = document.querySelector('.desk-amend input'); f.value = '换个做法'; f.dispatchEvent(new Event('input')); f.form.requestSubmit() })()`)
  await last('按新要求改好了')
  report.amend = 'one changed reply'

  await free()
  await type('再慢慢做一件')
  await until(page, `[...document.querySelectorAll('button')].some((n) => n.textContent === '立刻停')`, 'stop offered')
  // While the member is busy the composer must hold the text instead of sending or saving it.
  report.heldWhileBusy = await run(win, `(() => { const i = document.getElementById('input'); i.value = '插一句'; i.dispatchEvent(new Event('input')); const d = document.getElementById('btn-send').disabled; i.value = ''; i.dispatchEvent(new Event('input')); return d })()`)
  await shot(win, 'member-busy.png')
  await click('立刻停')
  await last('已停下')
  await click('恢复')
  await free()
  report.stop = 'stopped, then resumed by the user'

  await type('超长的事')
  await last('长度上限')
  await free()
  await type('中途断掉')
  await last('不确定')
  await shot(win, 'member-unknown.png')
  await click('看过了，不等了')
  await last('你确认过不等了')
  await free()
  report.settle = 'unknown outcome settled by the user, member usable again'

  for (const [allow, expected] of [[false, '没有执行'], [true, '已经执行']]) {
    await type('需要批准的事')
    await until(approval, `document.getElementById('title').textContent.includes('<b>')`, 'approval window')
    report.allowArmedAtOnce = await run(approval(), `!document.getElementById('allow').disabled`)
    if (allow) await until(approval, `!document.getElementById('allow').disabled`, 'allow armed')
    else await shot(approval(), 'approval.png')
    report.pageCanDecide = await run(win, `typeof window.approval !== 'undefined' || Object.keys(window.desktop.core).some((k) => /decide/i.test(k))`)
    await run(approval(), `document.getElementById('${allow ? 'allow' : 'deny'}').click()`)
    await last(expected)
    await free()
  }
  report.approval = 'deny and allow both reached the agent'
  await shot(win, 'member-done.png')
  return report
}
