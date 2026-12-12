// Desktop UI over window.desktop.core, built from the approved interface plan.
// Parts the running core does not offer (has() is false) are left out entirely, never shown greyed out.
import { LocalDraftStore, generateClientRequestId } from '../draft-store.js'
import { extractMentionedIds } from '../mentions.js'
import { $, avatar, button, el, swap } from './dom.js'
import { Outbox } from './outbox.js'
import { panels, views } from './panels.js'
import { UNSURE, attemptView, coreText, deliveryRows, errorText, memberProblem, memberState, pausedAttempt, routeText, timeText } from './view.js'

const core = window.desktop.core
const ALL = { member_id: '*', display_name: '所有人' }

export const ui = {
  core: { status: 'connecting' },
  human: { member_id: 'mem_jia', display_name: '我' },
  spaces: [], roster: [], members: [], messages: [], attempts: [], inbox: [],
  space: 'lobby', view: 'space', panel: null, loaded: false,
  waiting: 0, hint: '', replyTo: null, amend: null, follow: true, fresh: 0, filter: '', open: {},
}
const outbox = new Outbox(window.localStorage)
let requestId = null
let generation = 0
let picker = null

export const has = (name) => typeof core[name] === 'function'
export const spaceOf = (id = ui.space) => ui.spaces.find((entry) => entry.space_id === id)
export const memberOf = (id) => ui.members.find((entry) => entry.member_id === id) || ui.roster.find((entry) => entry.member_id === id)
export const nameOf = (id) => (id === ui.human.member_id ? ui.human.display_name : memberOf(id)?.display_name || '成员')
export const titleOf = (space) => (!space || space.kind === 'lobby' ? '大厅' : space.title)
const drafts = () => new LocalDraftStore('v2:' + ui.space)

export async function load() {
  const mine = ++generation
  const space = ui.space
  const [list, snapshot, native, waiting, inbox] = await Promise.all([
    core.listSpaces(), core.snapshot({ space_id: space }), core.native({ space_id: space }), core.getWaiting(), has('listInbox') ? core.listInbox() : null,
  ])
  // A newer load or a switch of space has already taken over.
  if (mine !== generation) return
  if (list.ok) {
    ui.spaces = list.data.spaces
    ui.human = list.data.human || ui.human
    ui.roster = list.data.members.filter((member) => member.member_id !== ui.human.member_id)
  }
  if (snapshot.ok) {
    const known = new Set(ui.messages.map((message) => message.message_id))
    if (ui.loaded && !atBottom()) ui.fresh += snapshot.data.messages.filter((message) => !known.has(message.message_id)).length
    ui.messages = snapshot.data.messages
    ui.loaded = true
  }
  if (native.ok) {
    ui.attempts = native.data.attempts
    // The roster carries names and places; the live state of the members here comes from this call.
    ui.members = (native.data.members || []).map((member) => ({ ...ui.roster.find((entry) => entry.member_id === member.member_id), ...member }))
  }
  ui.waiting = waiting
  ui.inbox = inbox?.ok ? inbox.data.items : localInbox()
  render()
  const here = spaceOf()
  if (ui.view === 'space' && has('markRead') && (here?.unread || here?.dot) && atBottom()) {
    Object.assign(here, { unread: 0, dot: false })
    renderNav()
    core.markRead({ space_id: space })
  }
}

// Until the core keeps this list itself: the two kinds the shell already knows about.
function localInbox() {
  const items = ui.waiting ? [{ item_id: 'approval', kind: 'approval', title: `有 ${ui.waiting} 个操作等你批准`, why: '你不回应，它就不会执行。', actions: ['review'] }] : []
  return items.concat(ui.members.filter((member) => member.state === 'unavailable').map((member) => ({ item_id: member.member_id, kind: 'problem', member_id: member.member_id, title: `${member.display_name} 现在用不了`, why: memberProblem(member), actions: ['member'] })))
}

export function openSpace(id) {
  saveDraft()
  if (ui.space !== id) Object.assign(ui, { messages: [], members: [], attempts: [], loaded: false, panel: null })
  Object.assign(ui, { view: 'space', space: id, follow: true, fresh: 0, hint: '', amend: null })
  closeNav()
  readDraft()
  render()
  load()
  $('input').focus()
}

export function openView(view) {
  saveDraft()
  Object.assign(ui, { view, panel: null })
  closeNav()
  render()
  load()
}

export function openPanel(kind, id) {
  ui.panel = ui.panel?.kind === kind && ui.panel.id === id ? null : { kind, id }
  closeNav()
  render()
  if (ui.panel) $('panel-close').focus()
}

export async function openDirect(memberId) {
  const result = await core.openDirect({ peer_id: memberId })
  if (result.ok) openSpace(result.data.space.space_id)
  else say('私聊没有打开，请稍后再试。')
}

export function say(text) {
  $('toast').textContent = text
  $('toast').classList.remove('hidden')
  clearTimeout(say.timer)
  say.timer = setTimeout(() => $('toast').classList.add('hidden'), 6000)
}

// Runs one core call, reports a refusal in words, and reloads.
export async function act(name, input) {
  const result = await core[name](input)
  if (result?.ok === false && result.error !== 'cancelled') say(errorText(result.error))
  await load()
  return result
}

const closeNav = () => document.body.classList.remove('nav-open')

// ---- composing ----

function readDraft() {
  const draft = drafts().load()
  $('input').value = draft?.text || ''
  requestId = draft?.pendingClientRequestId || null
  ui.replyTo = draft?.replyTo?.message_id || null
}
function saveDraft() {
  drafts().save({ text: $('input').value, pendingClientRequestId: requestId, replyTo: ui.replyTo ? { message_id: ui.replyTo } : null })
}

function mentioned() {
  const ids = extractMentionedIds($('input').value, [...ui.members, ...(ui.members.length > 1 ? [ALL] : [])])
  return ids.includes(ALL.member_id) ? ui.members : ui.members.filter((member) => ids.includes(member.member_id))
}

function send() {
  const body = $('input').value
  if (!body.trim() || spaceOf()?.state === 'archived') return
  outbox.add({ space_id: ui.space, client_request_id: requestId || generateClientRequestId(), body, mentioned_member_ids: mentioned().map((member) => member.member_id), reply_to_message_id: ui.replyTo })
  $('input').value = ''
  requestId = null
  Object.assign(ui, { replyTo: null, follow: true })
  drafts().clear()
  render()
  flush()
}

let retry = null
async function flush() {
  clearTimeout(retry)
  if (!outbox.items.length || ui.core.status !== 'ready') return
  const clear = await outbox.flush((item) => core.postMessage(item), (code) => UNSURE.has(code) || code === 'core_unavailable')
  if (clear === false) retry = setTimeout(flush, 4000)
  await load()
}

async function control(attemptId, action, text) {
  const result = await core.control({ attempt_id: attemptId, action, ...(text ? { text } : {}) })
  if (!result.ok) say(errorText(result.error))
  else if (result.data.state === 'not_delivered') say('现在插不进去。可以先立刻停，再带着新要求重新发。')
  else if (action === 'amend') ui.amend = null
  await load()
}

function edited() {
  // Changed text is a new request; the old id must keep meaning the old text.
  requestId = null
  saveDraft()
  renderComposer()
}

// ---- @ picker ----

function updatePicker() {
  const input = $('input')
  const before = input.value.slice(0, input.selectionStart)
  const typed = before.match(/@([^@\s]{0,20})$/)?.[1]
  const pool = ui.members.length > 1 && spaceOf()?.kind !== 'direct' ? [...ui.members, ALL] : ui.members
  const options = typed === undefined ? [] : pool.filter((member) => member.display_name.toLowerCase().startsWith(typed.toLowerCase()))
  // A finished name needs no list any more.
  const done = options.length === 1 && options[0].display_name === typed
  picker = options.length && !done ? { start: before.length - typed.length, options, at: Math.min(picker?.at || 0, options.length - 1) } : null
  renderPicker()
}

function renderPicker() {
  $('picker').classList.toggle('hidden', !picker)
  $('input').setAttribute('aria-expanded', String(Boolean(picker)))
  if (!picker) return $('input').removeAttribute('aria-activedescendant')
  $('picker').replaceChildren(...picker.options.map((member, index) => el('li', {
    id: 'pick-' + index, role: 'option', className: 'desk-picker__item', 'aria-selected': String(index === picker.at),
    onmousedown: (event) => { event.preventDefault(); pick(index) },
  }, avatar(member), el('span', { className: 'desk-item__name' }, member.display_name), member === ALL ? null : el('span', { className: 'desk-item__state' }, memberState(member)))))
  $('input').setAttribute('aria-activedescendant', 'pick-' + picker.at)
}

function pick(index) {
  const input = $('input')
  input.setRangeText(picker.options[index].display_name + ' ', picker.start, input.selectionStart, 'end')
  picker = null
  renderPicker()
  edited()
}

// ---- drawing ----

const atBottom = () => { const stream = $('stream'); return stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48 }
const mark = (text) => el('span', { className: 'desk-mark', 'aria-hidden': 'true' }, text)

function item({ label, lead, state, badge, dot, current, onclick, key }) {
  return el('li', {}, el('button', { type: 'button', className: 'desk-item' + (badge ? ' desk-item--strong' : ''), onclick, data: { key }, 'aria-current': current ? 'true' : null },
    lead,
    el('span', { className: 'desk-item__name' }, label),
    state ? el('span', { className: 'desk-item__state' }, state) : null,
    dot ? el('span', { className: 'desk-dot', role: 'img', 'aria-label': '有新动静' }) : null,
    badge ? el('span', { className: 'desk-badge', 'aria-label': `${badge} 条` }, String(badge)) : null))
}

const spaceItem = (space, lead) => item({ label: titleOf(space), lead, state: space.state === 'paused' ? '已暂停' : '', badge: space.unread, dot: !space.quiet && space.dot, current: ui.view === 'space' && space.space_id === ui.space, key: 's:' + space.space_id, onclick: () => openSpace(space.space_id) })

const section = (title, rows, action) => (rows.length || action ? [el('div', { className: 'desk-nav__head' }, el('h2', { className: 'desk-nav__title' }, title), action), el('ul', { className: 'desk-list' }, rows)] : [])

function fold(key, title, rows) {
  if (!rows.length) return []
  const open = ui.open[key] || Boolean(ui.filter)
  return [
    el('button', { type: 'button', className: 'desk-fold', 'aria-expanded': String(open), data: { key: 'f:' + key }, onclick: () => { ui.open[key] = !ui.open[key]; renderNav() } }, `${open ? '▾' : '▸'} ${title} ${rows.length}`),
    open ? el('ul', { className: 'desk-list' }, rows) : null,
  ]
}

function renderNav() {
  const match = (space) => !ui.filter || titleOf(space).toLowerCase().includes(ui.filter.toLowerCase())
  const rooms = ui.spaces.filter((space) => space.kind === 'room' && match(space))
  const open = rooms.filter((space) => space.state !== 'archived')
  const shared = open.filter((space) => space.visibility !== 'members').sort((a, b) => Number(b.pinned) - Number(a.pinned))
  const people = ui.roster.map((entry) => memberOf(entry.member_id))
  $('filter').classList.toggle('hidden', !ui.spaces.some((space) => space.kind === 'room'))
  swap($('nav'), [
    el('ul', { className: 'desk-list' },
      item({ label: '待我处理', lead: mark('!'), badge: ui.inbox.length, current: ui.view === 'inbox', key: 'inbox', onclick: () => openView('inbox') }),
      ui.spaces.filter((space) => space.kind === 'lobby').map((space) => spaceItem(space, mark('#')))),
    ...section('房间', shared.map((space) => spaceItem(space, mark(space.pinned ? '★' : '#'))), has('createRoom') && button('新建', () => openView('newRoom'), 'desk-link', { 'aria-label': '新建房间' })),
    ...fold('inner', '仅成员', open.filter((space) => space.visibility === 'members').map((space) => spaceItem(space, mark('#')))),
    ...section('私聊', ui.spaces.filter((space) => space.kind === 'direct' && match(space)).map((space) => spaceItem(space, avatar({ member_id: space.member_ids?.[0] || space.space_id, display_name: space.title })))),
    ...section('成员', people.map((member) => item({ label: member.display_name, lead: avatar(member), state: member.state ? memberState(member) : '', current: ui.panel?.kind === 'member' && ui.panel.id === member.member_id, key: 'm:' + member.member_id, onclick: () => openPanel('member', member.member_id) })), has('connectMember') && button('接入', () => openView('connect'), 'desk-link', { 'aria-label': '接入成员' })),
    people.length ? null : el('p', { className: 'desk-note' }, '还没有成员'),
    ...fold('archived', '已归档', rooms.filter((space) => space.state === 'archived').map((space) => spaceItem(space, mark('#')))),
  ])
  swap($('nav-foot'), has('getSettings') ? [el('ul', { className: 'desk-list' }, item({ label: '设置', lead: mark('⚙'), current: ui.view === 'settings', key: 'settings', onclick: () => openView('settings') }))] : [])
  $('core-status').textContent = coreText(ui.core)
  $('menu').textContent = ui.inbox.length ? `目录 · ${ui.inbox.length}` : '目录'
  document.querySelector('.space-mark').classList.toggle('is-connecting', ui.core.status === 'connecting')
}

const notice = (text, action) => el('div', { className: 'notice-card notice-card--warn' }, el('span', {}, text), el('div', { className: 'notice-card__actions' }, action ? [action] : []))

function spaceNotices(space) {
  const change = (label, state) => has('updateSpace') && button(label, () => act('updateSpace', { space_id: space.space_id, state }))
  const notices = ui.waiting ? [notice(`有 ${ui.waiting} 个操作等你批准。你不回应，它就不会执行。`, button('去处理', () => core.reviewPermissions()))] : []
  for (const member of ui.members) {
    if (member.state === 'paused') {
      const paused = pausedAttempt(ui.attempts.filter((entry) => entry.member_id === member.member_id))
      const resume = paused ? () => control(paused.attempt_id, 'resume') : has('updateMember') && (() => act('updateMember', { member_id: member.member_id, paused: false }))
      notices.push(notice(`你叫停了 ${member.display_name}。恢复后才接新消息，停下的那件事不会自动重做。`, resume && button('恢复', resume)))
    } else if (memberProblem(member) && space?.kind === 'direct') notices.push(notice(memberProblem(member)))
  }
  if (space?.state === 'paused') notices.push(notice('房间已暂停：成员不会自己在这里继续，你说话照常有人看。', change('恢复房间', 'active')))
  if (space?.state === 'archived') notices.push(notice('房间已归档，内容都还在，只能看。', change('重新打开', 'active')))
  return notices
}

function renderTop() {
  const space = spaceOf()
  const view = views[ui.view]
  const direct = space?.kind === 'direct'
  const only = direct && ui.members[0]
  $('space-title').textContent = view ? view.title : direct ? `和 ${space.title} 私聊` : titleOf(space)
  $('space-subtitle').textContent = view ? view.subtitle : direct ? (only ? memberState(only) : '') : [space?.summary, ui.members.length ? `${ui.members.length} 位成员` : '还没有成员'].filter(Boolean).join(' · ')
  swap($('top-actions'), view || !space ? [] : direct ? [only && button('成员详情', () => openPanel('member', only.member_id))] : [button('详情', () => openPanel('space', space.space_id))])
  const down = ui.core.status === 'stopped' ? [notice(coreText(ui.core))] : ui.core.status === 'connecting' && ui.loaded ? [notice('本机核心正在重新连上。现在说的话会先排着，连上后自动送出。')] : []
  swap($('notices'), [...down, ...(view ? [] : spaceNotices(space))])
}

const ACTION = { stop_now: '立刻停', stop_checkpoint: '做到检查点再停', amend: '改要求', settle: '看过了，不等了' }

function progress(row) {
  const actions = row.actions.map((action) => button(ACTION[action], () => {
    if (action !== 'amend') return control(row.attempt_id, action)
    ui.amend = ui.amend?.id === row.attempt_id ? null : { id: row.attempt_id, text: '' }
    renderStream()
    document.querySelector('.desk-amend input')?.focus()
  }, 'desk-link'))
  let form = null
  if (ui.amend?.id === row.attempt_id && row.actions.includes('amend')) {
    const field = el('input', { value: ui.amend.text, maxLength: 4000, 'aria-label': '新要求', placeholder: '现在改成…', data: { key: 'amend' }, oninput: (event) => { ui.amend.text = event.target.value } })
    form = el('form', { className: 'desk-amend', onsubmit: (event) => { event.preventDefault(); if (field.value.trim()) control(row.attempt_id, 'amend', field.value) } }, field, el('button', { type: 'submit', className: 'btn-primary' }, '马上告诉它'))
  }
  return el('div', { className: 'desk-attempt' + (row.warn ? ' desk-attempt--warn' : '') }, el('span', {}, row.text), actions, form)
}

// Names after @ stand out; everything else stays plain text.
function bodyNodes(message) {
  if (!message.mentioned_member_ids?.length) return [message.body]
  const wanted = ['所有人', ...message.mentioned_member_ids.map(nameOf)].sort((a, b) => b.length - a.length)
  return message.body.split(/(?=@)/).flatMap((part) => {
    const name = part.startsWith('@') && wanted.find((entry) => part.startsWith(entry, 1))
    return name ? [el('span', { className: 'desk-at' }, '@' + name), part.slice(name.length + 1)] : [part]
  })
}

function jump(messageId) {
  const target = $('stream').querySelector(`[data-message="${CSS.escape(messageId)}"]`)
  target?.scrollIntoView({ block: 'center' })
  target?.firstElementChild.classList.add('msg-card--flash')
}

function rowsFor(message) {
  if (message.deliveries) return deliveryRows(message, ui.attempts, nameOf)
  const attempt = ui.attempts.find((entry) => entry.message_id === message.message_id)
  const view = attempt && attemptView(attempt, nameOf(attempt.member_id))
  return view ? [{ ...view, attempt_id: attempt.attempt_id }] : []
}

function messageRow(message) {
  const mine = message.author_id === ui.human.member_id
  const at = ui.messages.indexOf(message)
  // An answer right under its question needs no quote.
  const quoted = message.reply_to_message_id && ui.messages.slice(0, mine ? at : at - 1).find((entry) => entry.message_id === message.reply_to_message_id)
  const author = memberOf(message.author_id) || { member_id: message.author_id, display_name: message.author_name || '成员' }
  return el('article', { className: 'msg-row ' + (mine ? 'msg-row--human' : 'msg-row--agent'), data: { message: message.message_id } },
    el('div', { className: 'msg-card ' + (mine ? 'msg-card--human' : 'msg-card--agent') },
      el('div', { className: 'msg-header' },
        el('span', { className: 'msg-author' }, mine ? null : avatar(author), el('span', { className: 'author-name' }, mine ? ui.human.display_name : author.display_name)),
        el('span', { className: 'msg-meta-right' }, timeText(message.created_at))),
      quoted ? el('button', { type: 'button', className: 'msg-quote', data: { key: 'q:' + message.message_id }, onclick: () => jump(quoted.message_id) }, el('span', { className: 'msg-quote__author' }, nameOf(quoted.author_id)), el('span', { className: 'msg-quote__text' }, quoted.body)) : null,
      el('p', { className: 'msg-body' }, bodyNodes(message))),
    rowsFor(message).map(progress),
    mine && message.deliveries && !message.deliveries.length ? progress({ text: '当时没有能看的成员，这条留在这里', actions: [] }) : null,
    el('div', { className: 'desk-tools' },
      spaceOf()?.state === 'archived' ? null : button('引用', () => { ui.replyTo = message.message_id; saveDraft(); renderComposer(); $('input').focus() }, 'desk-link', { data: { key: 'r:' + message.message_id } }),
      button('依据', () => openPanel('message', message.message_id), 'desk-link', { data: { key: 'e:' + message.message_id } })))
}

function pendingRow(entry) {
  const ready = ui.core.status === 'ready'
  const back = () => {
    outbox.remove(entry.client_request_id)
    $('input').value = [entry.body, $('input').value].filter(Boolean).join('\n')
    edited()
    render()
    $('input').focus()
  }
  const text = entry.error ? `没有送出。${errorText(entry.error)}` : ready ? '正在送出…' : '还没送出，核心恢复后自动送'
  return el('article', { className: 'msg-row msg-row--human' },
    el('div', { className: 'msg-card msg-card--human desk-pending' }, el('p', { className: 'msg-body' }, entry.body)),
    el('div', { className: 'desk-attempt' + (entry.error ? ' desk-attempt--warn' : '') }, el('span', {}, text), entry.error || !ready ? button('放回输入框', back, 'desk-link') : null))
}

function emptyRow() {
  if (!ui.loaded) return el('div', { className: 'desk-empty' }, ui.core.status === 'ready' ? '正在打开…' : coreText(ui.core))
  if (ui.roster.length) return el('div', { className: 'desk-empty' }, spaceOf()?.kind === 'direct' ? `和 ${titleOf(spaceOf())} 打个招呼吧。` : '这里还没有人说话。')
  return el('div', { className: 'desk-empty' }, el('p', {}, '这里是大厅，你和成员都在这里说话。先接入一位成员，就能聊起来。'), has('connectMember') ? button('接入成员', () => openView('connect'), 'btn-primary') : null)
}

function renderStream() {
  const stream = $('stream')
  const stay = atBottom() || ui.follow
  const top = stream.scrollTop
  const waiting = outbox.items.filter((entry) => entry.space_id === ui.space && !ui.messages.some((message) => message.client_request_id === entry.client_request_id))
  const rows = [...ui.messages.map(messageRow), ...waiting.map(pendingRow)]
  swap(stream, rows.length ? rows : [emptyRow()], { keepText: true })
  stream.scrollTop = stay ? stream.scrollHeight : top
  if (ui.loaded) ui.follow = false
  if (stay) ui.fresh = 0
  renderJump()
}

function renderJump() {
  $('jump').classList.toggle('hidden', !ui.fresh)
  $('jump').textContent = `有 ${ui.fresh} 条新消息`
}

function renderComposer() {
  const space = spaceOf()
  const quoted = ui.replyTo && ui.messages.find((message) => message.message_id === ui.replyTo)
  $('quote').classList.toggle('hidden', !quoted)
  swap($('quote'), quoted ? [el('span', { className: 'desk-quote__text' }, `回复 ${nameOf(quoted.author_id)}：${quoted.body}`), button('不引用了', () => { ui.replyTo = null; saveDraft(); renderComposer() }, 'desk-link')] : [])
  const closed = space?.state === 'archived'
  const called = mentioned()
  const away = called.filter((member) => member.state === 'unavailable')
  $('hint').textContent = routeText(space, ui.members.filter((member) => member.state !== 'unavailable'), called.filter((member) => member.state !== 'unavailable'), away)
  $('input').disabled = closed
  $('input').placeholder = closed ? '' : space?.kind === 'direct' ? `和 ${space.title} 说…` : '说点什么。想找谁，就 @ 谁'
  $('btn-send').disabled = closed || !$('input').value.trim()
}

export function render() {
  const view = views[ui.view]
  $('view').classList.toggle('hidden', !view)
  $('talk').classList.toggle('hidden', Boolean(view))
  renderNav()
  renderTop()
  if (view) swap($('view'), view.draw())
  else { renderStream(); renderComposer() }
  const panel = ui.panel && panels[ui.panel.kind](ui.panel.id)
  $('panel').classList.toggle('hidden', !panel)
  if (panel) { $('panel-title').textContent = panel.title; swap($('panel-body'), panel.nodes) }
}

// ---- wiring ----

function closePanel() { ui.panel = null; render() }

$('btn-send').addEventListener('click', send)
$('jump').addEventListener('click', () => { $('stream').scrollTop = $('stream').scrollHeight })
$('stream').addEventListener('scroll', () => { if (ui.fresh && atBottom()) { ui.fresh = 0; renderJump(); load() } })
$('filter').addEventListener('input', (event) => { ui.filter = event.target.value.trim(); renderNav() })
$('panel-close').addEventListener('click', closePanel)
$('menu').addEventListener('click', () => document.body.classList.toggle('nav-open'))
$('input').addEventListener('input', () => { edited(); updatePicker() })
$('input').addEventListener('click', updatePicker)
$('input').addEventListener('blur', () => { picker = null; renderPicker() })
$('input').addEventListener('keydown', (event) => {
  if (event.isComposing) return
  if (picker && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) {
    event.preventDefault()
    event.stopPropagation()
    const count = picker.options.length
    if (event.key === 'Enter' || event.key === 'Tab') return pick(picker.at)
    if (event.key === 'Escape') picker = null
    else picker.at = (picker.at + (event.key === 'ArrowDown' ? 1 : count - 1)) % count
    return renderPicker()
  }
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send() }
})
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || event.isComposing) return
  if (document.body.classList.contains('nav-open')) closeNav()
  else if (ui.panel) closePanel()
})

core.onState((state) => { ui.core = state; render(); if (state.status === 'ready') { load(); flush() } })
core.onEvent((event) => { if (event.type !== 'draining') load() })
core.onWaiting(() => load())
readDraft()
ui.core = await core.getState() || ui.core
render()
if (ui.core.status === 'ready') { load(); flush() }
