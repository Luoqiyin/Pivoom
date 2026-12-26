// What a member needs from the user, answered right where it was said. Every card takes the user's own words; what was
// typed stays until it is sent, however often the page is drawn anew.
import { act, keep, memberOf, nameOf, post, render, say, spaceOf, ui } from './app.ts'
import { avatar, button, el } from './dom.ts'
import { icon } from './icons.ts'
import { ASK, OWN, answerText, askText, errorText, sessionAskText } from './view.js'
import { t } from '../i18n/index.ts'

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
  const done = t(({ answered:'chat.cards.answered', dismissed:'chat.cards.dismissed', settled:'chat.cards.settled' })[state], { question })
  return el('div', { className: 'desk-ask__done' }, el('span', {}, done), at ? button(t('chat.cards.view_answer'), () => jump(at), 'desk-act', { data: { key: 'answer:' + message.message_id } }) : null)
}

export function questionCard(message, { jump, sending }) {
  const { ask } = message
  if (ask.state !== 'open') return closed(message, jump)
  if (sending) return el('div', { className: 'desk-ask__done' }, el('span', {}, t('chat.cards.sending', { question:ask.question })))
  const key = message.message_id
  const state = draft(key)
  const kind = ASK[ask.kind]
  const space = spaceOf()
  if (space?.state === 'archived') return el('div', { className: 'desk-ask__done' }, el('span', {}, t('chat.cards.archived', { question:ask.question })))

  const send = el('button', { type: 'button', className: 'btn-primary', data: { key: 'send:' + key } })
  const label = () => {
    const body = answerText(ask, state)
    send.disabled = !body
    send.textContent = ask.kind === 'review' && state.text.trim() ? t('chat.cards.revise_with_text') : kind.send(nameOf(message.author_id))
  }
  const submit = () => {
    const body = answerText(ask, state)
    if (!body) return
    delete ui.answers[key]
    post({ member_id: message.author_id, body, reply_to_message_id: key, ...(ask.options[state.pick] ? { pick: state.pick } : {}) })
  }
  send.addEventListener('click', submit)
  const field = words(key, kind.hint, () => {
    // Writing without having picked anything means the user's own answer.
    if (ask.kind === 'choice' && state.pick === null && state.text.trim()) { state.pick = OWN; mark() }
    label()
  }, submit)

  const rows = ask.options.map((option, i) => [i, option.label, option.note, i === ask.recommended])
  if (rows.length) rows.push([OWN, t('chat.cards.own_answer'), '', false])
  const radios = rows.map(([i, name, note, best]) => {
    const input = el('input', { type: 'radio', name: 'pick:' + key, checked: state.pick === i, data: { key: `pick:${key}:${i}` }, onchange: () => { state.pick = i; mark(); label(); if (i === OWN) field.focus() } })
    return el('label', { className: 'desk-tier' }, input, el('span', { className: 'desk-tier__text' }, el('strong', {}, name), best ? el('span', { className: 'desk-ask__best' }, t('chat.cards.recommended')) : null, note ? el('span', { className: 'desk-tier__more' }, note) : null))
  })
  const mark = () => radios.forEach((row, n) => { const on = rows[n][0] === state.pick; row.classList.toggle('desk-tier--on', on); row.firstChild.checked = on })
  mark()
  label()
  return el('section', { className: 'desk-ask__box', 'aria-label': kind.name },
    el('p', { className: 'desk-ask__question' }, el('span', { className: 'desk-kind desk-kind--question' }, kind.name), ask.question),
    radios.length ? el('div', { role: 'radiogroup', 'aria-label': ask.question }, radios) : null,
    field,
    el('div', { className: 'desk-ask__foot' }, button(t('chat.cards.dismiss'), () => act('dismissQuestion', { space_id: ui.space, message_id: key }), 'desk-act', { data: { key: 'drop:' + key } }), send))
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
    if (said) post({ space_id: ask.space_id, member_id: ask.member_id, body: name === 'denySession' ? t('chat.cards.session_deny_prefix', { said }) : said })
    render()
  }
  const refuse = () => decide('denySession', { request_id: key })
  const no = button('', refuse, '', { disabled: Boolean(state.sending), data: { key: 'no:' + key } })
  const yes = ask.can_allow ? button(t('chat.cards.review_first'), () => decide('allowSession', { request_id: key }), '', { disabled: Boolean(state.sending), data: { key: 'yes:' + key } }) : null
  const label = () => {
    const said = Boolean(state.text.trim())
    no.textContent = said ? t('chat.cards.dont_use_with_message') : t('chat.cards.dont_use')
    no.className = said || !yes ? 'btn-primary' : 'btn-secondary'
    if (yes) yes.className = said ? 'btn-secondary' : 'btn-primary'
  }
  label()
  return el('article', { className: 'msg-row msg-row--agent', data: { motion: 'ask:' + key } },
    el('div', { className: 'msg-card msg-card--agent desk-ask' },
      el('div', { className: 'msg-header' }, el('span', { className: 'msg-author' }, avatar(author), el('span', { className: 'author-name' }, text))),
      el('p', { className: 'desk-ask__title' }, title),
      el('p', { className: 'desk-ask__title desk-ask__title--raw' }, [reason, ask.cwd ? t('chat.cards.folder', { path:ask.cwd }) : ''].filter(Boolean).join('\n')),
      words(key, t('chat.cards.session_hint'), label, refuse),
      el('div', { className: 'desk-ask__foot' }, el('span', {}, why), el('span', { className: 'desk-ask__acts' }, no, yes))))
}

// Longer than this and the rest is folded; nothing can be allowed until it has been opened.
const LONG = 1200
// A request can appear right under the pointer: a yes only counts once the card has been there for a moment.
const ARM = 700
const since = new Map()

// A request for permission comes like a message from the member and is answered right there, in the room or in the
// inbox. It says everything the platform told, since the answer is given beside it. While themes may run scripts in this
// page the yes moves to a window of the shell.
/** @param {any} ask @param {{place?: Node | null}} [options] */
export function approvalCard(ask, { place = null } = {}) {
  const { text, note, title, where, command, here, why } = askText(ask, nameOf(ask.member_id))
  const author = memberOf(ask.member_id) || { member_id: ask.member_id, display_name: nameOf(ask.member_id) }
  const state = draft(ask.ref)
  if (!since.has(ask.ref)) since.set(ask.ref, Date.now())
  const send = async (call) => {
    if (state.sending) return
    state.sending = true
    render()
    const result = await call()
    if (!result.ok) {
      keep(ask.space_id, state.text)
      const error = errorText(result.error)
      say(state.text.trim() && ask.space_id === ui.space ? t('chat.cards.error_kept', { error }) : error)
    }
    delete ui.answers[ask.ref]
    render()
  }
  const refuse = () => send(() => core.refuse(ask.ref, state.text))
  const allow = (forMore) => send(() => core.allow(ask.ref, { words: state.text, here: forMore }))
  const folded = [title, where, command].join('').length > LONG && !state.whole
  const cut = (words) => (folded && words.length > LONG / 3 ? words.slice(0, LONG / 3) + '…' : words)

  const no = button(t('chat.cards.deny'), refuse, 'btn-secondary', { disabled: Boolean(state.sending), data: { key: 'no:' + ask.ref } })
  const yes = ask.in_page
    ? [ask.can_allow_here ? button(t('chat.cards.allow_here'), () => allow(true), 'btn-secondary', { title: [t('chat.cards.allow_here_about', { name: author.display_name }), here].filter(Boolean).join('\n'), data: { key: 'here:' + ask.ref } }) : null,
      button(t('chat.cards.allow_once'), () => allow(false), 'btn-primary', { title: t('chat.cards.allow_once_about'), data: { key: 'yes:' + ask.ref } })].filter(Boolean)
    : [button(t('chat.cards.review'), () => core.reviewPermissions(), 'btn-primary', { title: t('chat.cards.review_about'), data: { key: 'ask:' + ask.ref } })]
  const early = since.get(ask.ref) + ARM - Date.now()
  const arm = () => yes.forEach((node) => { node.disabled = Boolean(state.sending) || (ask.in_page && (folded || Date.now() < since.get(ask.ref) + ARM)) })
  arm()
  if (early > 0) setTimeout(arm, early + 20)
  // Once there are words, they go with whichever answer is given.
  const label = () => { no.textContent = state.sending ? t('chat.cards.sending_short') : state.text.trim() ? t('chat.cards.deny_revise', { name: author.display_name }) : t('chat.cards.deny') }
  label()
  return el('article', { className: 'msg-row msg-row--agent', data: { motion: 'ask:' + ask.ref, ask: ask.ref } },
    el('div', { className: 'msg-card msg-card--agent desk-ask' },
      el('div', { className: 'msg-header' }, el('span', { className: 'msg-author' }, avatar(author), el('span', { className: 'author-name' }, text)), place),
      note ? el('p', { className: 'desk-ask__title' }, note) : null,
      el('p', { className: 'desk-ask__title desk-ask__title--whole' }, cut(title)),
      where ? el('p', { className: 'desk-ask__where' }, cut(where)) : null,
      command ? el('pre', { className: 'desk-ask__command' }, cut(command)) : null,
      folded ? button(t('chat.cards.show_whole'), () => { state.whole = true; render() }, 'desk-act', { lead: icon('chevronRight', 14), data: { key: 'whole:' + ask.ref } }) : null,
      words(ask.ref, t('chat.cards.approval_hint_words', { name: author.display_name }), label, refuse),
      el('div', { className: 'desk-ask__foot' }, el('span', { className: 'desk-ask__why', title: why, tabIndex: 0, role: 'img', 'aria-label': why }, icon('info', 15)), el('span', { className: 'desk-ask__acts' }, no, yes))))
}
