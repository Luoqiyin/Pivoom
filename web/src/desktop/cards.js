// What a member needs from the user, answered right where it was said. Every card takes the user's own words; what was
// typed stays until it is sent, however often the page is drawn anew.
import { act, keep, memberOf, nameOf, post, render, say, spaceOf, ui } from './app.js'
import { avatar, button, el } from './dom.js'
import { ASK, OWN, answerText, askText, errorText, sessionAskText } from './view.js'

const core = window.desktop.core
const draft = (key) => (ui.answers[key] ??= { pick: null, text: '' })

// Enter sends and Shift+Enter breaks the line, as in the field below. With nothing written Enter decides nothing.
// Labels that depend on the text change without drawing the page again, so typing is never interrupted.
function words(key, hint, changed, submit) {
  const state = draft(key)
  return el('textarea', {
    className: 'desk-field desk-ask__words', rows: 1, maxLength: 2000, value: state.text, placeholder: hint, 'aria-label': hint, data: { key: 'words:' + key },
    oninput: (event) => { state.text = event.target.value; changed() },
    onkeydown: (event) => { if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return; event.preventDefault(); if (state.text.trim()) submit() },
  })
}

function closed(message, jump) {
  const { question, state, answer_message_id: at } = message.ask
  const done = { answered: '你已经答复', dismissed: '你说不用答了', settled: '已经说定了' }[state]
  return el('div', { className: 'desk-ask__done' }, el('span', {}, `${question} · ${done}`), at ? button('看答复', () => jump(at), 'desk-link', { data: { key: 'answer:' + message.message_id } }) : null)
}

export function questionCard(message, { jump, sending }) {
  const { ask } = message
  if (ask.state !== 'open') return closed(message, jump)
  if (sending) return el('div', { className: 'desk-ask__done' }, el('span', {}, `${ask.question} · 正在送出`))
  const key = message.message_id
  const state = draft(key)
  const kind = ASK[ask.kind]
  const space = spaceOf()
  if (space?.state === 'archived') return el('div', { className: 'desk-ask__done' }, el('span', {}, `${ask.question} · 还没答复，房间已归档`))

  const send = el('button', { type: 'button', className: 'btn-primary', data: { key: 'send:' + key } })
  const label = () => {
    const body = answerText(ask, state)
    send.disabled = !body
    send.textContent = ask.kind === 'review' && state.text.trim() ? '按这个改' : kind.send(nameOf(message.author_id))
  }
  const submit = () => {
    const body = answerText(ask, state)
    if (!body) return
    delete ui.answers[key]
    post({ member_id: message.author_id, body, reply_to_message_id: key })
  }
  send.addEventListener('click', submit)
  const field = words(key, kind.hint, () => {
    // Writing without having picked anything means the user's own answer.
    if (ask.kind === 'choice' && state.pick === null && state.text.trim()) { state.pick = OWN; mark() }
    label()
  }, submit)

  const rows = ask.options.map((option, i) => [i, option.label, option.note, i === ask.recommended])
  if (rows.length) rows.push([OWN, '都不合适，我自己说', '', false])
  const radios = rows.map(([i, name, note, best]) => {
    const input = el('input', { type: 'radio', name: 'pick:' + key, checked: state.pick === i, data: { key: `pick:${key}:${i}` }, onchange: () => { state.pick = i; mark(); label(); if (i === OWN) field.focus() } })
    return el('label', { className: 'desk-tier' }, input, el('span', { className: 'desk-tier__text' }, el('strong', {}, name), best ? el('span', { className: 'desk-ask__best' }, '推荐') : null, note ? el('span', { className: 'desk-tier__more' }, note) : null))
  })
  const mark = () => radios.forEach((row, n) => { const on = rows[n][0] === state.pick; row.classList.toggle('desk-tier--on', on); row.firstChild.checked = on })
  mark()
  label()
  return el('section', { className: 'desk-ask__box', 'aria-label': kind.name },
    el('p', { className: 'desk-ask__question' }, el('span', { className: 'desk-kind desk-kind--question' }, kind.name), ask.question),
    radios.length ? el('div', { role: 'radiogroup', 'aria-label': ask.question }, radios) : null,
    field,
    el('div', { className: 'desk-ask__foot' }, button('不用答了', () => act('dismissQuestion', { space_id: ui.space, message_id: key }), 'desk-link', { data: { key: 'drop:' + key } }), send))
}

// A session of the user's own is lent only by the user. No is possible right here, yes in the dialog of the shell.
export function sessionCard(ask) {
  const author = memberOf(ask.member_id) || { member_id: ask.member_id, display_name: nameOf(ask.member_id) }
  const { text, title, reason, why } = sessionAskText(ask, author.display_name)
  const key = ask.request_id
  const state = draft(key)
  const decide = async (name, input) => {
    if (state.sending) return
    state.sending = true
    render()
    const result = await act(name, input)
    state.sending = false
    if (!result.ok) return render()
    const said = state.text.trim()
    delete ui.answers[key]
    if (said) post({ space_id: ask.space_id, member_id: ask.member_id, body: name === 'denySession' ? `那个会话先别用。${said}` : said })
    render()
  }
  const refuse = () => decide('denySession', { request_id: key })
  const no = button('', refuse, '', { disabled: Boolean(state.sending), data: { key: 'no:' + key } })
  const yes = ask.can_allow ? button('看看再定', () => decide('allowSession', { request_id: key }), '', { disabled: Boolean(state.sending), data: { key: 'yes:' + key } }) : null
  const label = () => {
    const said = Boolean(state.text.trim())
    no.textContent = said ? '不用这个，发给对方' : '不用这个'
    no.className = said || !yes ? 'btn-primary' : 'btn-secondary'
    if (yes) yes.className = said ? 'btn-secondary' : 'btn-primary'
  }
  label()
  return el('article', { className: 'msg-row msg-row--agent', data: { motion: 'ask:' + key } },
    el('div', { className: 'msg-card msg-card--agent desk-ask' },
      el('div', { className: 'msg-header' }, el('span', { className: 'msg-author' }, avatar(author), el('span', { className: 'author-name' }, text))),
      el('p', { className: 'desk-ask__title' }, title),
      el('p', { className: 'desk-ask__title desk-ask__title--raw' }, [reason, ask.cwd ? `文件夹：${ask.cwd}` : ''].filter(Boolean).join('\n')),
      words(key, '想说的话（可以不写），比如：新开一个就行', label, refuse),
      el('div', { className: 'desk-ask__foot' }, el('span', {}, why), el('span', { className: 'desk-ask__acts' }, no, yes))))
}

// A request for permission comes like a message from the member. Turning it down is possible right here; allowing it
// is only possible in the window of its own, which shows everything.
export function approvalCard(ask) {
  const { text, note, title, why } = askText(ask, nameOf(ask.member_id))
  const author = memberOf(ask.member_id) || { member_id: ask.member_id, display_name: nameOf(ask.member_id) }
  const state = draft(ask.ref)
  const refuse = async () => {
    if (state.sending) return
    state.sending = true
    render()
    const result = await core.refuse(ask.ref, state.text)
    if (!result.ok) {
      keep(ask.space_id, state.text)
      say(errorText(result.error) + (state.text.trim() && ask.space_id === ui.space ? '你写的话放回了下面的输入框。' : ''))
    }
    delete ui.answers[ask.ref]
    render()
  }
  const no = button('不允许', refuse, '', { disabled: Boolean(state.sending), data: { key: 'no:' + ask.ref } })
  const look = button('去处理', async () => {
    const result = await core.reviewPermissions()
    if (result && !result.ok) say(errorText(result.error))
  }, '', { disabled: Boolean(state.sending), data: { key: 'ask:' + ask.ref } })
  // Once there are words, sending them is what the user is about to do.
  const label = () => {
    const said = Boolean(state.text.trim())
    no.textContent = state.sending ? '正在送出…' : said ? `不允许，让 ${author.display_name} 改` : '不允许'
    no.className = said ? 'btn-primary' : 'btn-secondary'
    look.className = said ? 'btn-secondary' : 'btn-primary'
  }
  label()
  return el('article', { className: 'msg-row msg-row--agent', data: { motion: 'ask:' + ask.ref } },
    el('div', { className: 'msg-card msg-card--agent desk-ask' },
      el('div', { className: 'msg-header' }, el('span', { className: 'msg-author' }, avatar(author), el('span', { className: 'author-name' }, text))),
      note ? el('p', { className: 'desk-ask__title' }, note) : null,
      el('p', { className: 'desk-ask__title' + (note ? ' desk-ask__title--raw' : '') }, title),
      words(ask.ref, `不同意的话，写一句让 ${author.display_name} 改做什么`, label, refuse),
      el('div', { className: 'desk-ask__foot' }, el('span', {}, `${why}点「去处理」会打开独立确认窗看清细节再定。`), el('span', { className: 'desk-ask__acts' }, no, look))))
}
