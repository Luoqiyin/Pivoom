// Desktop UI over window.desktop.core. All text reaches the page through textContent.
import { LocalDraftStore, generateClientRequestId } from '../draft-store.js'
import { attemptView, coreText, errorText, memberState, pausedAttempt, sendOptions, timeText } from './view.js'

const core = window.desktop.core
const $ = (id) => document.getElementById(id)
const HUMAN = 'mem_jia'

const ui = { core: { status: 'connecting' }, spaces: [], members: [], space: 'lobby', messages: [], binding: null, attempts: [], bindings: new Map(), waiting: 0, target: 'member', sending: false, hint: '', amend: null, follow: true }
let requestId = null
let generation = 0

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
    else if (key in node && key !== 'role') node[key] = value
    else node.setAttribute(key, value)
  }
  node.append(...children.filter((child) => child != null))
  return node
}
const button = (label, onclick, className = 'btn-secondary') => el('button', { type: 'button', className, onclick }, label)
const drafts = () => new LocalDraftStore('v2:' + ui.space)

async function load() {
  const mine = ++generation
  const space = ui.space
  const [list, snapshot, native, waiting] = await Promise.all([core.listSpaces(), core.snapshot({ space_id: space }), core.native({ space_id: space }), core.getWaiting()])
  // A newer load or a switch of space has already taken over.
  if (mine !== generation) return
  if (list.ok) Object.assign(ui, { spaces: list.data.spaces, members: list.data.members })
  if (snapshot.ok) ui.messages = snapshot.data.messages
  if (native.ok) {
    Object.assign(ui, { binding: native.data.binding, attempts: native.data.attempts })
    if (ui.binding) ui.bindings.set(ui.binding.member_id, ui.binding)
  }
  ui.waiting = waiting
  render()
}

function openSpace(id) {
  saveDraft()
  Object.assign(ui, { follow: true, space: id, messages: [], binding: null, attempts: [], hint: '', amend: null, target: 'member' })
  readDraft()
  render()
  load()
}

async function openDirect(memberId) {
  const result = await core.openDirect({ peer_id: memberId })
  if (result.ok) openSpace(result.data.space.space_id)
  else { ui.hint = '私聊没有打开，请稍后再试。'; renderComposer() }
}

function readDraft() {
  const draft = drafts().load()
  $('input').value = draft?.text || ''
  requestId = draft?.pendingClientRequestId || null
}
function saveDraft() {
  drafts().save({ text: $('input').value, pendingClientRequestId: requestId })
}

const activeTarget = () => (sendOptions(ui.binding).member && ui.target === 'member' ? 'member' : 'local')
// The user chose the member, but it cannot take a message: hold the text instead of saving it locally.
const blocked = () => Boolean(ui.binding) && ui.target === 'member' && !sendOptions(ui.binding).member

async function send() {
  const body = $('input').value
  if (!body.trim() || ui.sending || blocked()) return
  const space = ui.space
  requestId ||= generateClientRequestId()
  saveDraft()
  Object.assign(ui, { sending: true, hint: '' })
  renderComposer()
  const input = { space_id: space, client_request_id: requestId, body }
  const result = activeTarget() === 'member'
    ? await core.sendTurn({ ...input, member_id: ui.binding.member_id, binding_rev: ui.binding.binding_rev })
    : await core.saveLocalMessage(input)
  ui.sending = false
  if (result.ok) {
    new LocalDraftStore('v2:' + space).clear()
    if (ui.space === space) { $('input').value = ''; requestId = null; ui.follow = true }
  } else if (ui.space === space) ui.hint = errorText(result.error)
  await load()
  if (ui.space === space) $('input').focus()
}

async function control(attemptId, action, text) {
  const result = await core.control({ attempt_id: attemptId, action, ...(text ? { text } : {}) })
  if (!result.ok) ui.hint = errorText(result.error)
  else if (result.data.state === 'not_delivered') ui.hint = '现在插不进去。可以先立刻停，再带着新要求重新发。'
  else ui.hint = ''
  if (action === 'amend' && result.ok) ui.amend = null
  await load()
}

function item(label, state, current, onclick) {
  const node = el('button', { type: 'button', className: 'desk-item', onclick }, el('span', { className: 'desk-item__name' }, label), state ? el('span', { className: 'desk-item__state' }, state) : null)
  if (current) node.setAttribute('aria-current', 'true')
  return el('li', {}, node)
}

function renderNav() {
  $('nav-spaces').replaceChildren(...ui.spaces.map((space) => item(space.kind === 'lobby' ? '大厅' : space.title, space.kind === 'direct' ? '私聊' : '', space.space_id === ui.space, () => openSpace(space.space_id))))
  const others = ui.members.filter((member) => member.member_id !== HUMAN)
  $('nav-members').replaceChildren(...(others.length
    ? others.map((member) => item(member.display_name, memberState(ui.bindings.get(member.member_id)), false, () => openDirect(member.member_id)))
    : [el('li', { className: 'desk-item__state', style: 'padding: 4px 8px' }, '还没有成员')]))
  $('core-status').textContent = coreText(ui.core)
  document.querySelector('.space-mark').classList.toggle('is-connecting', ui.core.status === 'connecting')
}

function notice(text, ...actions) {
  return el('div', { className: 'notice-card notice-card--warn' }, el('span', {}, text), el('div', { className: 'notice-card__actions' }, ...actions))
}

function renderTop() {
  const space = ui.spaces.find((entry) => entry.space_id === ui.space)
  $('space-title').textContent = !space || space.kind === 'lobby' ? '大厅' : `和 ${space.title} 私聊`
  const b = ui.binding
  $('space-subtitle').textContent = b ? `${b.display_name} · ${memberState(b)}` : '这里还没接入成员'
  const highest = $('btn-highest')
  highest.classList.toggle('hidden', !b)
  if (b) {
    highest.textContent = b.highest ? '最高权限：已开，点这里关掉' : '最高权限：关'
    highest.title = b.highest ? `${b.display_name} 的操作现在不会逐次问你` : '有风险的操作会逐次问你'
  }
  const notices = []
  if (ui.core.status === 'stopped') notices.push(notice(coreText(ui.core)))
  if (b?.state === 'unavailable') notices.push(notice(sendOptions(b).reason))
  if (ui.waiting) notices.push(notice(`有 ${ui.waiting} 个操作等你批准。你不回应，它就不会执行。`, button('去处理', () => core.reviewPermissions())))
  const paused = b?.state === 'paused' && pausedAttempt(ui.attempts)
  if (paused) notices.push(notice(`你叫停了 ${b.display_name}。恢复后才接新消息，停下的那件事不会自动重做。`, button('恢复', () => control(paused.attempt_id, 'resume'))))
  $('notices').replaceChildren(...notices)
}

const ACTION = { stop_now: '立刻停', stop_checkpoint: '做到检查点再停', amend: '改要求', settle: '看过了，不等了' }

function attemptNode(attempt) {
  const name = ui.members.find((member) => member.member_id === attempt.member_id)?.display_name || '成员'
  const view = attemptView(attempt, name)
  if (!view) return null
  const actions = view.actions.map((action) => button(ACTION[action], () => {
    if (action !== 'amend') return control(attempt.attempt_id, action)
    ui.amend = ui.amend?.id === attempt.attempt_id ? null : { id: attempt.attempt_id, text: '' }
    renderStream()
    document.querySelector('.desk-amend input')?.focus()
  }))
  let form = null
  if (ui.amend?.id === attempt.attempt_id && view.actions.includes('amend')) {
    const field = el('input', { value: ui.amend.text, maxLength: 4000, 'aria-label': '新要求', placeholder: '现在改成…', oninput: (event) => { ui.amend.text = event.target.value } })
    form = el('form', { className: 'desk-amend', onsubmit: (event) => { event.preventDefault(); if (field.value.trim()) control(attempt.attempt_id, 'amend', field.value) } }, field, el('button', { type: 'submit', className: 'btn-primary' }, '马上告诉它'))
  }
  return el('div', { className: 'desk-attempt' + (view.warn ? ' desk-attempt--warn' : '') }, el('p', {}, view.text), actions.length ? el('div', { className: 'desk-attempt__actions' }, ...actions) : null, form)
}

function renderStream() {
  const stream = $('stream')
  const atBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 48
  // Redrawing must not steal the cursor from the "change request" field.
  const amending = document.activeElement?.closest?.('.desk-amend') && document.activeElement
  const selection = amending && [amending.selectionStart, amending.selectionEnd]
  const attempts = new Map(ui.attempts.map((attempt) => [attempt.message_id, attempt]))
  const rows = ui.messages.map((message) => {
    const mine = message.author_id === HUMAN
    const quoted = message.reply_to_message_id && ui.messages.find((entry) => entry.message_id === message.reply_to_message_id)
    return el('article', { className: 'msg-row ' + (mine ? 'msg-row--human' : 'msg-row--agent') },
      el('div', { className: 'msg-card ' + (mine ? 'msg-card--human' : 'msg-card--agent') },
        el('div', { className: 'msg-header' }, el('span', { className: 'author-name' }, mine ? '我' : message.author_name), el('span', { className: 'msg-meta-right' }, timeText(message.created_at))),
        quoted ? el('p', { className: 'msg-footer', style: 'margin: 0 0 6px; padding: 0; border: 0' }, '回复：' + quoted.body.slice(0, 60)) : null,
        el('p', { className: 'msg-body' }, message.body),
        message.status === 'local_only' ? el('div', { className: 'msg-footer' }, '只存在本机，没有发给成员') : null),
      attempts.has(message.message_id) ? attemptNode(attempts.get(message.message_id)) : null)
  })
  if (!rows.length) rows.push(el('p', { className: 'desk-empty' }, ui.core.status !== 'ready' ? coreText(ui.core) : ui.binding ? `和 ${ui.binding.display_name} 打个招呼吧。` : '这里还没有消息。接入成员之前，你写的内容只存在这台电脑。'))
  stream.replaceChildren(...rows)
  if (atBottom || ui.follow) stream.scrollTop = stream.scrollHeight
  ui.follow = false
  if (selection) {
    const field = document.querySelector('.desk-amend input')
    field?.focus()
    field?.setSelectionRange(...selection)
  }
}

function renderComposer() {
  const options = sendOptions(ui.binding)
  const choice = (value, label) => el('label', {}, el('input', { type: 'radio', name: 'target', checked: ui.target === value, onchange: () => { ui.target = value; ui.hint = ''; requestId = null; renderComposer() } }), label)
  $('target').replaceChildren(...(ui.binding ? [choice('member', `发给 ${ui.binding.display_name}`), choice('local', '只存在本机')] : [el('span', {}, options.reason)]))
  const ready = ui.core.status === 'ready'
  const hold = blocked()
  $('hint').textContent = ui.hint || (ui.binding && hold ? options.reason : '草稿会自动留在这台电脑')
  const local = activeTarget() === 'local' && !hold
  $('btn-send').textContent = ui.sending ? '正在送出…' : local ? '存到本机' : '发送'
  $('btn-send').disabled = !ready || ui.sending || hold || !$('input').value.trim()
  $('input').placeholder = local ? '写点什么，先存在这台电脑（Enter 保存，Shift+Enter 换行）' : `想和 ${ui.binding?.display_name || '成员'} 说什么？（Enter 发送，Shift+Enter 换行）`
}

function render() {
  renderNav()
  renderTop()
  renderStream()
  renderComposer()
}

$('btn-send').addEventListener('click', send)
$('btn-highest').addEventListener('click', async () => {
  const b = ui.binding
  const result = b && await core.askHighest({ space_id: ui.space, member_id: b.member_id, highest: !b.highest })
  if (result && !result.ok && result.error !== 'cancelled') ui.hint = '最高权限没有改成，请看最新状态。'
  load()
})
$('input').addEventListener('input', () => {
  // Changed text is a new request; the old id must keep meaning the old text.
  requestId = null
  ui.hint = ''
  saveDraft()
  renderComposer()
})
$('input').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  event.preventDefault()
  send()
})

core.onState((state) => { ui.core = state; state.status === 'ready' ? load() : render() })
core.onEvent((event) => { if (event.type !== 'draining') load() })
core.onWaiting((count) => { ui.waiting = count; renderTop() })
readDraft()
ui.core = await core.getState() || ui.core
render()
if (ui.core.status === 'ready') load()
