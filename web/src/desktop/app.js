// Desktop UI over window.desktop.core, built from the approved interface plan.
// Parts the running core does not offer (has() is false) are left out entirely, never shown greyed out.
import { LocalDraftStore, generateClientRequestId } from '../draft-store.js'
import { extractMentionedIds } from '../mentions.js'
import { $, avatar, button, el, keepMarked, swap } from './dom.js'
import * as motion from './motion.js'
import { MOTION } from './motion-tokens.js'
import { Outbox } from './outbox.js'
import { Order, pinFirst, splitPinned } from './order.js'
import { merge, readAt } from './reading.js'
import { panels, settingsView, views } from './panels.js'
import { sortable, topIn } from './sorter.js'
import { approvalCard, questionCard, sessionCard } from './cards.js'
import { copyText, renderMarkdown, restoreMarkdownScroll, stripMarkdown } from './markdown.js'
import { closeLightbox, createAttachments } from './attach.js'
import { closeMenu, openMenu, shouldSkipContextMenu } from './menu.js'
import { buildSnippet, hasDraft, NavStack, ScrollMemory } from './nav-state.js'
import { createQuickJump } from './quick-jump.js'
import { SavedStore } from './saved-store.js'
import { createSavedView } from './saved-view.js'
import { createVoice } from './voice.js'
import { UNSURE, besideText, canReconnect, canWithdrawMessage, coreText, deliveryRows, directMemoryQuery, directMemorySyncText, errorText, inboxItems, indexDirectSharedMemories, memberProblem, memberState, pausedAttempt, routeText, starterPrompts, timeText, turnedTo } from './view.js'
import { focusMemory } from './memory.js'
import { deliveryCreditLine, workProgressLine } from './workbench-model.js'
import { foldLabel, foldReviews } from './fold.js'

const core = window.desktop.core
const ALL = { member_id: '*', display_name: '所有人' }

// Which groups of the directory someone has opened or closed; the rest are as they usually are.
const FOLDS = 'pivoom_desktop_folds_v1'
function unfolded() { try { return { ...JSON.parse(localStorage.getItem(FOLDS)) } } catch { return {} } }
export const ui = {
  // core: what the shell says right now. link: the same, but a short dropout never reaches it (door, banner).
  core: { status: 'connecting' }, link: 'ready',
  human: { member_id: 'mem_jia', display_name: '我' },
  // older: where the next page further up starts; null when the first message is here.
  spaces: [], roster: [], members: [], messages: [], older: null, attempts: [], inbox: [],
  space: 'lobby', view: 'space', panel: null, loaded: false,
  waiting: [], hint: '', replyTo: null, amends: {}, answers: {}, follow: true, filter: '', open: unfolded(), source: null, rejoin: null, returnTo: null, directShared: new Map(), privateNext: {}, works: [],
}
const outbox = new Outbox(window.localStorage)
const order = new Order(window.localStorage)
const saved = new SavedStore(window.localStorage)
const scrollMemory = new ScrollMemory()
const navStack = new NavStack(20)
let restoreSpot = null
let transientBack = null
let popupCloser = null
export function registerPopupCloser(fn) { popupCloser = fn }
let requestId = null
let generation = 0
let picker = null
let quiet = false // the next drawing catches up after a dropout and does not move
const justSent = new Set()
const overlay = matchMedia('(max-width: 1179px)')
const phone = matchMedia('(max-width: 720px)')

export const has = (name) => typeof core[name] === 'function'
const canPrivateMemory = () => Boolean(window.desktop?.privateMemory)
export const spaceOf = (id = ui.space) => ui.spaces.find((entry) => entry.space_id === id)
// As the member is here; someone who is not here, as in the lobby.
export const memberOf = (id) => ui.members.find((entry) => entry.member_id === id) || ui.roster.find((entry) => entry.member_id === id)
export const nameOf = (id) => (id === ui.human.member_id ? ui.human.display_name : memberOf(id)?.display_name || '成员')
export const titleOf = (space) => (!space || space.kind === 'lobby' ? '大厅' : space.title)
const sourceCache = new Map()
const sourceFetching = new Set()
export function rememberSource(message) {
  if (!message?.space_id || !message?.message_id) return
  sourceCache.set(`${message.space_id}:${message.message_id}`, {
    space_id: message.space_id,
    message_id: message.message_id,
    author_id: message.author_id,
    author_name: message.author_name,
    body: message.body,
  })
}
function ensureSource(source) {
  if (!source?.space_id || !source?.message_id) return null
  const key = `${source.space_id}:${source.message_id}`
  if (source.body) {
    const entry = { ...source }
    sourceCache.set(key, entry)
    return entry
  }
  const cached = sourceCache.get(key)
  if (cached) return cached
  if (sourceFetching.has(key)) return null
  sourceFetching.add(key)
  core.snapshot({ space_id: source.space_id }).then((snap) => {
    const foundMsg = snap?.ok ? snap.data.messages.find((m) => m.message_id === source.message_id) : null
    sourceCache.set(key, foundMsg ? { space_id: source.space_id, message_id: source.message_id, author_id: foundMsg.author_id, author_name: foundMsg.author_name, body: foundMsg.body } : { missing: true })
    if (ui.view === 'space' && spaceOf()?.source?.message_id === source.message_id) renderStream()
  }).finally(() => sourceFetching.delete(key))
  return null
}
function sourceBanner(space) {
  if (!ui.loaded || ui.older || !space?.source) return null
  const { source } = space
  const cached = ensureSource(source)
  const originSpace = spaceOf(source.space_id)
  const label = `从「${originSpace ? titleOf(originSpace) : '原对话'}」的这句话开的房间`
  const authorLabel = cached && !cached.missing ? (cached.author_id ? nameOf(cached.author_id) : (cached.author_name || '')) : ''
  const excerpt = cached && !cached.missing ? stripMarkdown(cached.body) : ''
  return el('div', { className: 'desk-source-card', data: { motion: 'source:' + space.space_id } },
    el('div', { className: 'desk-source-card__head' },
      el('span', {}, label),
      button('看原话', () => openMessage(source.space_id, source.message_id), 'desk-link')),
    excerpt ? el('p', { className: 'desk-source-card__body' }, authorLabel ? el('span', { className: 'desk-source-card__author' }, authorLabel) : null, excerpt) : null)
}
const draftsOf = (id = ui.space) => new LocalDraftStore('v2:' + id)
const drafts = () => draftsOf(ui.space)
let dragHint = ''
let attachments = null
let voice = null
let quickJump = null
const spaceHasDraft = (id) => !(ui.view === 'space' && id === ui.space) && hasDraft(draftsOf(id).load(), attachments?.count(id) || 0)

function captureScroll() {
  if (ui.view !== 'space' || !ui.loaded) return
  if (ui.follow || atBottom()) { scrollMemory.clear(ui.space); return }
  const top = $('stream').scrollTop
  const row = [...$('rows').children].find((node) => node.dataset.message && node.offsetTop + node.offsetHeight > top)
  if (row) scrollMemory.save(ui.space, { id: row.dataset.message, offset: top - row.offsetTop })
}

export async function load() {
  const mine = ++generation
  const space = ui.space
  const [list, snapshot, native, lobby, waiting, inbox, workMemories, wb] = await Promise.all([
    core.listSpaces(), core.snapshot({ space_id: space }), core.native({ space_id: space }), space === 'lobby' ? null : core.native({ space_id: 'lobby' }), core.getWaiting(), core.listInbox(),
    has('listMemories') && spaceOf(space)?.kind === 'direct' ? core.listMemories(directMemoryQuery(space)) : null,
    has('getWorkbench') ? core.getWorkbench() : null,
  ])
  // A newer load or a switch of space has already taken over.
  if (mine !== generation) return
  if (list.ok) {
    ui.spaces = list.data.spaces
    ui.human = list.data.human || list.data.members.find((member) => member.member_id === ui.human.member_id) || ui.human
    // The list carries the names; how everyone is doing comes from the lobby, where all of them are.
    const there = (lobby || native).ok ? (lobby || native).data.members : ui.roster
    ui.roster = list.data.members.filter((member) => member.member_id !== ui.human.member_id)
      .map((member) => ({ ...member, ...there.find((entry) => entry.member_id === member.member_id), at: 'lobby' }))
  }
  if (snapshot.ok) {
    const { space: here, messages, next_before: before } = snapshot.data
    const known = new Set(ui.messages.map((message) => message.message_id))
    if (ui.view !== 'space' && ui.loaded && messages.some((message) => !known.has(message.message_id) && message.author_id !== ui.human.member_id)) knock()
    // Back at the newest message, a long past need not be carried along.
    const joined = merge(ui.follow && !away && ui.messages.length > LONG ? [] : ui.messages, messages)
    if (!joined.kept) ui.older = before
    Object.assign(ui, { messages: joined.messages, loaded: true })
    // Of one piece with these messages, unlike the list.
    ui.spaces = ui.spaces.map((entry) => (entry.space_id === here.space_id ? here : entry))
    if (away && ui.view === 'space' && here.first_unread_message_id && !await reach(here.first_unread_message_id, false) && ui.space === space) Object.assign(ui, { messages, older: before })
    const saved = away && ui.view === 'space' && !target && !here.first_unread_message_id ? scrollMemory.get(space) : null
    if (saved && !loaded(saved.id)) await reach(saved.id, false, PAGES * 2)
    if (target) await reach(target, false, PAGES * 2)
    if (mine !== generation) return
    tally()
  }
  if (native.ok) {
    ui.attempts = native.data.attempts
    ui.limits = native.data.attachment_limits || null
    ui.members = native.data.members.map((member) => {
      const known = ui.roster.find((entry) => entry.member_id === member.member_id)
      // A session of its own for this space starts with the first message; until then only the one in the lobby exists.
      const borrowed = member.deferred && known ? { binding: known.binding, native_permissions: known.native_permissions } : {}
      return { ...known, ...member, ...borrowed, at: space }
    })
  }
  attachments.recall(space, () => new Set(outbox.items.flatMap((item) => item.attachment_ids || [])))
  ui.waiting = waiting
  if (inbox.ok) ui.inbox = inboxItems(inbox.data.items, nameOf, ui.waiting)
  let shared = new Map()
  if (workMemories?.ok) {
    shared = indexDirectSharedMemories(workMemories.data.items, space)
  } else if (has('listMemories') && spaceOf(space)?.kind === 'direct') {
    // Space metadata may just have arrived on first load; refresh direct-chat memory hints right after.
    core.listMemories(directMemoryQuery(space)).then((res) => {
      if (!res?.ok || ui.space !== space || ui.view !== 'space') return
      ui.directShared = indexDirectSharedMemories(res.data.items, space)
      renderStream()
    })
  }
  ui.directShared = shared
  if (wb?.ok) ui.works = wb.data.works || []
  render()
  views[ui.view]?.refresh?.()
  quiet = false
  if (target) { const id = target; target = null; jump(id) }
  tell()
}

// ---- older messages ----

const LONG = 600
const PAGES = 5 // how far back one click goes by itself: a thousand messages. Twice that for one message asked for
const loaded = (id) => ui.messages.some((message) => message.message_id === id)
let target = null // the message to show once its space has been loaded

let fetching = null
const earlier = (draw = true) => (fetching ??= fetchEarlier(draw).finally(() => { fetching = null }))
async function fetchEarlier(draw) {
  const { space, older } = ui
  if (!older) return false
  const page = await core.snapshot({ space_id: space, before: older })
  if (!page.ok || ui.space !== space || ui.older !== older) return false
  ui.messages = [...page.data.messages, ...ui.messages]
  ui.older = page.data.next_before
  if (draw && ui.view === 'space') renderStream()
  return true
}
async function reach(id, draw, pages = PAGES) {
  for (let i = 0; i < pages && id && !loaded(id); i += 1) if (!await earlier(draw)) break
  return loaded(id)
}

export function openMessage(spaceId, id, options = {}) {
  if (ui.space === spaceId && ui.view === 'space') {
    if (cameFrom(options)) { ui.returnTo = cameFrom(options); renderTop() }
    return jump(id)
  }
  target = id
  openSpace(spaceId, options)
}

// ---- read and unread ----

// The core keeps the place. What is read here is told to it a moment later, so scrolling makes no storm of calls.
const reached = {} // the newest message of each space that has been on screen
const untold = new Map()
let telling = null
let away = true // another space, another page or a hidden window since the messages were last looked at
let landing = null // the first message that came in meanwhile: coming back starts there
let line = null // the message that "以下是未读" stands above
let caughtUp = true // nothing was left unread since the line was drawn; until then it stays where it is

const seenAt = () => readAt(ui.messages, spaceOf(), reached[ui.space])
function read(index) {
  const id = ui.messages[index]?.message_id
  if (!id || index <= seenAt()) return
  reached[ui.space] = id
  if (!unread().length) caughtUp = true
  untold.set(ui.space, id)
  tell()
}
function tell() {
  if (!untold.size || telling) return
  telling = setTimeout(async () => {
    for (const [space_id, message_id] of [...untold]) {
      const result = await core.markRead({ space_id, message_id })
      // Not delivered: kept for the next load. Refused: repeating it would not help.
      if ((result.ok || result.status) && untold.get(space_id) === message_id) untold.delete(space_id)
    }
    telling = null
  }, MOTION.delay.slowVisible)
}
const unread = () => ui.messages.slice(seenAt() + 1).filter((message) => message.author_id !== ui.human.member_id)
// The directory does not count what has just been read.
function settleCount() {
  const here = spaceOf()
  if (here && ui.messages.length && !unread().length) Object.assign(here, { unread: 0, activity: false })
}

// After the messages were loaded: what is new to the reader?
function tally() {
  if (ui.view !== 'space' || document.hidden) { away = true; return settleCount() }
  const fresh = unread()
  const first = spaceOf()?.first_unread_message_id
  // Further up than one click goes: the line waits there, and the newest messages are shown.
  const far = seenAt() < 0 && Boolean(ui.older && first) && !loaded(first)
  if (!fresh.length) caughtUp = true
  else if (away || (!ui.follow && caughtUp)) { line = far ? first : fresh[0].message_id; caughtUp = false }
  if (fresh.length && away && ui.follow && !far && !target) landing = fresh[0].message_id
  if (landing) { scrollMemory.clear(ui.space); restoreSpot = null }
  else if (away && !target) {
    const saved = scrollMemory.get(ui.space)
    if (saved && loaded(saved.id)) { restoreSpot = saved; ui.follow = false }
  }
  away = false
  if (ui.follow && !landing && !target) read(ui.messages.length - 1)
  settleCount()
}

// Pages one comes back to after following something on them.
const PAGES_BACK = new Set(['inbox', 'memory', 'workbench', 'saved'])
function currentLocation() {
  if (PAGES_BACK.has(ui.view)) return { kind: ui.view }
  if (ui.view === 'space') return { kind: 'space', spaceId: ui.space }
  return null
}

const cameFrom = ({ fromInbox, fromMemory, fromWorkbench, fromSaved }) => (fromSaved ? 'saved' : fromMemory ? 'memory' : fromWorkbench ? 'workbench' : fromInbox ? 'inbox' : null)
export function openSpace(id, { fromHistory = false, fromInbox = false, fromMemory = false, fromWorkbench = false, fromSaved = false } = {}) {
  if (voice?.active()) voice.cancel()
  captureScroll()
  saveDraft()
  if (!fromHistory) {
    const prev = currentLocation()
    if (prev && !(prev.kind === 'space' && prev.spaceId === id)) navStack.push(prev)
  }
  if (motion.offset('stream').y) motion.to('stream', $('rows'), {}, { shift: { y: -motion.offset('stream').y } })
  const switching = ui.space !== id
  if (switching) {
    // Who is there is known already, so a name typed at once still reaches its owner.
    const ids = spaceOf(id)?.member_ids || []
    Object.assign(ui, { messages: [], older: null, members: ui.roster.filter((member) => ids.includes(member.member_id)), attempts: [], loaded: false, panel: null, directShared: new Map() })
    restoreSpot = null
  }
  if (switching || ui.view !== 'space') { away = true; landing = line = null }
  const sameSaved = !switching && ui.view !== 'space' && ui.loaded && !spaceOf(id)?.unread && !unread().length ? scrollMemory.get(id) : null
  if (sameSaved && loaded(sameSaved.id)) restoreSpot = sameSaved
  const returnTo = cameFrom({ fromInbox, fromMemory, fromWorkbench, fromSaved })
  Object.assign(ui, { view: 'space', space: id, follow: !sameSaved, hint: '', returnTo })
  quickJump?.recordVisit(id)
  closeNav()
  readDraft()
  render()
  load()
  $('input').focus()
}

export function openView(view, { fromHistory = false } = {}) {
  if (voice?.active()) voice.cancel()
  captureScroll()
  saveDraft()
  const prev = currentLocation()
  if (view === 'newRoom' || view === 'connect') {
    if (prev) transientBack = prev
  } else if (PAGES_BACK.has(view)) {
    if (!fromHistory && prev && prev.kind !== view) navStack.push(prev)
    ui.returnTo = null
  }
  away = true
  Object.assign(ui, { view, panel: null })
  views[view]?.opened?.()
  closeNav()
  render()
  load()
}

export function exitTransientView() {
  const dest = transientBack
  transientBack = null
  if (PAGES_BACK.has(dest?.kind)) return openView(dest.kind, { fromHistory: true })
  const id = dest?.spaceId && spaceOf(dest.spaceId) ? dest.spaceId : 'lobby'
  openSpace(id, { fromHistory: true })
}

export function goBack() {
  if (ui.view === 'newRoom' || ui.view === 'connect') { exitTransientView(); return true }
  const prev = navStack.pop((entry) => PAGES_BACK.has(entry.kind) || Boolean(spaceOf(entry.spaceId)))
  if (!prev) return false
  if (PAGES_BACK.has(prev.kind)) openView(prev.kind, { fromHistory: true })
  else openSpace(prev.spaceId, { fromHistory: true })
  return true
}

function clearFilter() {
  clearTimeout(asking)
  ui.filter = ''
  $('filter').value = ''
  found = { text: '', messages: [] }
  renderNav()
}

let opener = null
export function openPanel(kind, id) {
  if (!$('panel').contains(document.activeElement)) opener = document.activeElement?.dataset.key
  ui.panel = ui.panel?.kind === kind && ui.panel.id === id ? null : { kind, id }
  closeNav()
  render()
  if (ui.panel) $('panel-toggle').focus({ preventScroll: true })
}

export async function openDirect(memberId) {
  const result = await core.openDirect({ peer_id: memberId })
  if (result.ok) openSpace(result.data.space.space_id)
  else say('私聊没有打开，请稍后再试。')
}

export function say(text, { action = null, duration = 6000 } = {}) {
  const toast = $('toast')
  toast.replaceChildren(...[
    el('span', { className: 'desk-toast__text' }, text),
    action ? el('button', { type: 'button', className: 'desk-toast__act', onclick: () => { dismissToast(); action.run() } }, action.label) : null,
  ].filter(Boolean))
  // Above the input, however tall it is now; on a full page, near the bottom edge.
  const input = document.querySelector('.composer-box').getBoundingClientRect()
  toast.style.bottom = `${input.height ? Math.round(innerHeight - input.top + 10) : 24}px`
  if (toast.classList.contains('hidden')) motion.reveal('toast', toast, true, { y: MOTION.distance.nudge, fade: true, spring: 'settle' })
  hideToast(duration)
}
let toastTimer = null
function dismissToast() {
  clearTimeout(toastTimer)
  const toast = $('toast')
  if (!toast.classList.contains('hidden')) {
    motion.ghost(toast, toast.getBoundingClientRect(), document.body)
    toast.classList.add('hidden')
  }
}
function hideToast(after) {
  clearTimeout(toastTimer)
  toastTimer = setTimeout(dismissToast, after)
}

// Runs one core call, reports a refusal in words, and reloads.
export async function act(name, input) {
  const roomTitle = name === 'updateSpace' ? titleOf(spaceOf(input.space_id)) : ''
  const targetName = name === 'updateSpace' && input.member_id ? nameOf(input.member_id) : ''
  const edit = name === 'updateSpace' && !input.action
  const call = (revision) => core[name](edit ? { ...input, revision } : input)
  let result = await call(spaceOf(input.space_id)?.revision)
  // Anything said in a room changes its revision as well: read it again and ask once more.
  if (edit && result.error === 'revision_conflict') {
    const list = await core.listSpaces()
    if (list.ok) result = await call(list.data.spaces.find((space) => space.space_id === input.space_id)?.revision)
  }
  // Newly pinned room moves to the first slot of the pinned band.
  const list = name === 'updateSpace' && input.pinned && result?.ok !== false && ['rooms', 'inner'].find((each) => shown[each]?.includes(input.space_id))
  if (list) pinFirst(order, list, shown[list], input.space_id)
  if (result?.ok === false && result.error !== 'cancelled') say(errorText(result.error))
  else if (name === 'updateSpace' && input.action === 'archive' && result?.ok !== false) {
    say(`已归档「${roomTitle}」，记录不会删`, { duration: 5000, action: { label: '撤销', run: () => act('updateSpace', { space_id: input.space_id, action: 'reopen' }) } })
  } else if (name === 'updateSpace' && input.action === 'leave' && input.member_id && result?.ok !== false) {
    say(`已将 ${targetName} 请出「${roomTitle}」`, { duration: 5000, action: { label: '撤销', run: () => act('updateSpace', { space_id: input.space_id, action: 'invite', member_id: input.member_id }) } })
  }
  await load()
  return result
}

const navOpen = () => phone.matches && !$('nav-column').classList.contains('is-away') && !$('nav-column').inert
function setNav(open) {
  if (!phone.matches || open === navOpen()) return
  if (open && ui.panel) closePanel()
  motion.reveal('nav', $('nav-column'), open, { x: () => -$('nav-column').offsetWidth, away: 'is-away' })
  placePick()
  renderShade()
}
const closeNav = () => setNav(false)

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

// In a room, someone who is not in it can be named too: the core asks them in and shows them nothing until they join.
const outsiders = () => (spaceOf()?.kind === 'room' && spaceOf().state !== 'archived' ? ui.roster.filter((member) => !ui.members.some((entry) => entry.member_id === member.member_id)) : [])
function mentioned() {
  const outside = outsiders()
  const ids = extractMentionedIds($('input').value, [...ui.members, ...outside, ...(ui.members.length > 1 ? [ALL] : [])])
  return [...(ids.includes(ALL.member_id) ? ui.members : ui.members.filter((member) => ids.includes(member.member_id))), ...outside.filter((member) => ids.includes(member.member_id)).map((member) => ({ ...member, outside: true }))]
}

function send() {
  const body = $('input').value
  const hasAtts = Boolean(attachments?.hasReady(ui.space))
  if ((!body.trim() && !hasAtts) || attachments?.uploading(ui.space) || voice?.active() || spaceOf()?.state === 'archived') return
  const id = requestId || generateClientRequestId()
  justSent.add(id)
  setTimeout(() => {
    justSent.delete(id)
    if (ui.view === 'space' && outbox.items.some((entry) => entry.client_request_id === id)) renderStream()
  }, MOTION.delay.slowVisible)
  const staged = hasAtts ? attachments.consume(ui.space) : { attachment_ids: [], attachments: [] }
  const privateOnly = spaceOf()?.kind === 'direct' && canPrivateMemory() && Boolean(ui.privateNext[ui.space])
  outbox.add({
    space_id: ui.space,
    client_request_id: id,
    body,
    mentioned_member_ids: mentioned().map((member) => member.member_id),
    reply_to_message_id: ui.replyTo,
    ...(privateOnly ? { private_memory: true } : {}),
    ...(staged.attachment_ids.length ? { attachment_ids: staged.attachment_ids, attachments: staged.attachments } : {}),
  })
  if (privateOnly) delete ui.privateNext[ui.space]
  $('input').value = ''
  requestId = null
  Object.assign(ui, { replyTo: null, follow: true })
  landing = line = restoreSpot = null
  scrollMemory.clear(ui.space)
  drafts().clear()
  render()
  flush()
}

function insertIntoInput(text) {
  const input = $('input')
  const start = input.selectionStart ?? input.value.length
  const end = input.selectionEnd ?? input.value.length
  const before = input.value.slice(0, start)
  const sep = before && !/\s$/.test(before) ? ' ' : ''
  input.setRangeText(sep + text, start, end, 'end')
  edited()
  input.focus()
}

function insertAtMention() {
  const input = $('input')
  const start = input.selectionStart ?? input.value.length
  const end = input.selectionEnd ?? input.value.length
  const before = input.value.slice(0, start)
  const prefix = before && !/\s$/.test(before) ? ' @' : '@'
  input.setRangeText(prefix, start, end, 'end')
  edited()
  input.focus()
  updatePicker()
}

function openPlusMenu() {
  const closed = spaceOf()?.state === 'archived'
  if (closed || voice?.active()) return
  const trigger = $('btn-plus')
  openMenu({
    anchor: trigger,
    opener: trigger,
    label: '更多输入',
    items: [
      has('addAttachment') ? { label: '图片或文件', action: () => attachments.pickFiles() } : null,
      { label: '@ 成员', action: () => insertAtMention() },
      { label: '从这里开房间', action: () => { ui.source = null; openView('newRoom') } },
    ],
  })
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
  else if (action === 'amend' && ui.amends[ui.space]?.id === attemptId) delete ui.amends[ui.space]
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
  const pool = [...ui.members, ...(ui.members.length > 1 && spaceOf()?.kind !== 'direct' ? [ALL] : []), ...outsiders().map((member) => ({ ...member, outside: true }))]
  const options = typed === undefined ? [] : pool.filter((member) => member.display_name.toLowerCase().startsWith(typed.toLowerCase()))
  // A finished name needs no list any more.
  const done = options.length === 1 && options[0].display_name === typed
  picker = options.length && !done ? { start: before.length - typed.length, options, at: options.indexOf(picker?.options[picker.at]) } : null
  renderPicker()
}

function renderPicker() {
  $('picker').classList.toggle('hidden', !picker)
  $('input').setAttribute('aria-expanded', String(Boolean(picker)))
  if (!picker) return $('input').removeAttribute('aria-activedescendant')
  $('picker').replaceChildren(...picker.options.map((member, index) => el('li', {
    id: 'pick-' + index, role: 'option', className: 'desk-picker__item',
    onmousemove: () => markPick(index),
    onmousedown: (event) => { event.preventDefault(); pick(index) },
  }, avatar(member), el('span', { className: 'desk-item__name' }, member.display_name), member === ALL ? null : el('span', { className: 'desk-item__state' }, member.outside ? '不在这里，会请对方进来' : memberState(member)))))
  markPick(picker.at)
}

// Nobody is marked (-1) until the pointer or an arrow key gets there.
function markPick(index) {
  if (!picker) return
  picker.at = index
  ;[...$('picker').children].forEach((node, i) => node.setAttribute('aria-selected', String(i === index)))
  if (index < 0) return $('input').removeAttribute('aria-activedescendant')
  $('input').setAttribute('aria-activedescendant', 'pick-' + index)
}

function pick(index) {
  const input = $('input')
  input.setRangeText(picker.options[index].display_name + ' ', picker.start, input.selectionStart, 'end')
  picker = null
  renderPicker()
  edited()
}

// ---- drawing ----

// Measured on the content's own height: a running motion stretches scrollHeight.
const newest = () => Math.max(0, $('rows').offsetHeight - $('stream').clientHeight)
const atBottom = () => newest() - $('stream').scrollTop < 48
const pin = () => { $('stream').scrollTop = newest() }
const mark = (text) => el('span', { className: 'desk-mark', 'aria-hidden': 'true' }, text)
function pinSvg() {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 16 16')
  svg.setAttribute('width', '13')
  svg.setAttribute('height', '13')
  svg.setAttribute('aria-hidden', 'true')
  svg.classList.add('desk-pin-svg')
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  p.setAttribute('d', 'M9.8 2.2 13.8 6.2 12.6 7.4 11.4 6.8 8.9 9.3 9.5 11.1 8.4 12.2 6.1 9.9 3 13 2.3 12.3 5.4 9.2 3.1 6.9 4.2 5.8 6 6.4 8.5 3.9 7.9 2.7 Z')
  p.setAttribute('fill', 'currentColor')
  svg.append(p)
  return svg
}
// A room's sign (pushpin when pinned, # otherwise), and the first character tile for icon-only rail mode.
function roomMark(space) {
  const tile = avatar({ member_id: space.space_id, display_name: titleOf(space) })
  tile.classList.add('desk-tile')
  if (space.pinned) {
    tile.classList.add('desk-tile--pinned')
    tile.append(el('span', { className: 'desk-tile__pin', 'aria-hidden': 'true' }, pinSvg()))
  }
  const sign = el('span', { className: 'desk-mark desk-sign' + (space.pinned ? ' desk-sign--pin' : ''), 'aria-hidden': 'true' }, space.pinned ? pinSvg() : '#')
  return [sign, tile]
}

function item({ label, lead, draft, state, badge, dot, current, onclick, ondblclick, oncontextmenu, key, main }) {
  return el('li', {}, el('button', { type: 'button', className: 'desk-item' + (badge ? ' desk-item--strong' : '') + (main ? ' desk-item--main' : ''), onclick, ondblclick, oncontextmenu, data: { key }, title: rail ? [label, draft ? '草稿' : '', state].filter(Boolean).join(' · ') : '', 'aria-current': current ? 'true' : null },
    lead,
    el('span', { className: 'desk-item__name' }, label),
    draft ? el('span', { className: 'desk-draft-tag' }, '草稿') : null,
    state ? el('span', { className: 'desk-item__state' }, state) : null,
    dot ? el('span', { className: 'desk-dot', role: 'img', 'aria-label': '有新动静' }) : null,
    badge || dot ? el('span', { className: 'desk-alert' + (badge ? '' : ' desk-alert--quiet'), 'aria-hidden': 'true' }) : null,
    badge ? el('span', { className: 'desk-badge', data: { motion: 'badge:' + key }, 'aria-label': `${badge} 条` }, String(badge)) : null))
}

const spaceItem = (space, lead) => item({ main: true, label: titleOf(space), lead, draft: spaceHasDraft(space.space_id), state: space.state === 'paused' ? '已暂停' : '', badge: space.unread, dot: !space.quiet && space.activity, current: ui.view === 'space' && space.space_id === ui.space, key: 's:' + space.space_id, onclick: () => openSpace(space.space_id), oncontextmenu: (event) => openSpaceMenu(space, event) })

let memberClickTimer = null
function onMemberClick(memberId, event) {
  if (event.detail > 1) { clearTimeout(memberClickTimer); memberClickTimer = null; return }
  if (event.detail === 0) return openPanel('member', memberId)
  clearTimeout(memberClickTimer)
  memberClickTimer = setTimeout(() => { memberClickTimer = null; openPanel('member', memberId) }, 210)
}
function onMemberDblClick(memberId) {
  clearTimeout(memberClickTimer)
  memberClickTimer = null
  openDirect(memberId)
}

async function markSpaceRead(space) {
  let lastId = space.space_id === ui.space && ui.messages.length ? ui.messages.at(-1).message_id : null
  if (!lastId) {
    const snap = await core.snapshot({ space_id: space.space_id })
    if (snap.ok && snap.data.messages.length) lastId = snap.data.messages.at(-1).message_id
  }
  if (!lastId) return
  await core.markRead({ space_id: space.space_id, message_id: lastId })
  await load()
}

function openSpaceRename(spaceId) {
  ui.panel = { kind: 'space', id: spaceId }
  closeNav()
  render()
  const field = $('panel-body').querySelector('input[aria-label="房间名称"]')
  if (field) { field.focus(); field.select() }
}

function openSpaceMenu(space, event) {
  if (shouldSkipContextMenu(event)) return
  event.preventDefault()
  const opener = event.currentTarget
  if (space.kind === 'lobby') {
    return openMenu({ x: event.clientX, y: event.clientY, opener, label: '大厅操作', items: [
      { label: '大厅详情与成员', action: () => openPanel('space', space.space_id) },
    ] })
  }
  if (space.kind === 'direct') {
    const peerId = space.member_ids?.[0]
    return openMenu({ x: event.clientX, y: event.clientY, opener, label: '私聊操作', items: [
      peerId ? { label: '查看对方资料', action: () => openPanel('member', peerId) } : null,
      space.unread > 0 ? '---' : null,
      space.unread > 0 ? { label: '标记为已读', action: () => markSpaceRead(space) } : null,
    ] })
  }
  if (space.state === 'archived') {
    return openMenu({ x: event.clientX, y: event.clientY, opener, label: '已归档房间操作', items: [
      { label: '重新打开', action: () => act('updateSpace', { space_id: space.space_id, action: 'reopen' }) },
      { label: '房间详情', action: () => openPanel('space', space.space_id) },
    ] })
  }
  openMenu({ x: event.clientX, y: event.clientY, opener, label: '房间操作', items: [
    { label: space.pinned ? '取消置顶' : '置顶', action: () => act('updateSpace', { space_id: space.space_id, pinned: !space.pinned }) },
    { label: '改名', action: () => openSpaceRename(space.space_id) },
    { label: space.quiet ? '恢复目录提示' : '静音（目录里不提示）', action: () => act('updateSpace', { space_id: space.space_id, quiet: !space.quiet }) },
    '---',
    { label: space.state === 'paused' ? '恢复房间' : '暂停房间', action: () => act('updateSpace', { space_id: space.space_id, action: space.state === 'paused' ? 'resume' : 'pause' }) },
    { label: '房间详情与成员', action: () => openPanel('space', space.space_id) },
    '---',
    { label: '归档', danger: true, action: () => act('updateSpace', { space_id: space.space_id, action: 'archive' }) },
  ] })
}

function openMemberMenu(member, event) {
  if (shouldSkipContextMenu(event)) return
  event.preventDefault()
  const canPause = has('updateMember') && ['ready', 'busy', 'paused'].includes(member.state)
  openMenu({ x: event.clientX, y: event.clientY, opener: event.currentTarget, label: '成员操作', items: [
    { label: '开始私聊', action: () => openDirect(member.member_id) },
    { label: '查看成员详情', action: () => openPanel('member', member.member_id) },
    has('reconnectMember') && canReconnect(member) ? { label: '再连一次', action: () => reconnect(member) } : null,
    canPause ? '---' : null,
    canPause ? { label: member.state === 'paused' ? '恢复参与' : '先别参与', action: () => act('updateMember', { member_id: member.member_id, paused: member.state !== 'paused' }) } : null,
    has('disconnectMember') && member.binding ? '---' : null,
    has('disconnectMember') && member.binding ? { label: '断开连接', danger: true, action: () => act('disconnectMember', { member_id: member.member_id }) } : null,
  ] })
}

function toggleSaved(message) {
  const space = spaceOf(message.space_id || ui.space)
  const added = saved.toggle({
    message_id: message.message_id,
    space_id: message.space_id || ui.space,
    space_title: space ? titleOf(space) : '',
    author_id: message.author_id,
    author_name: nameOf(message.author_id),
    created_at: message.created_at,
  })
  render()
  say(added ? '已加入收藏' : '已取消收藏', {
    action: added
      ? { label: '去收藏看', run: () => openView('saved') }
      : { label: '撤销', run: () => { saved.add({ message_id: message.message_id, space_id: message.space_id || ui.space, space_title: space ? titleOf(space) : '', author_id: message.author_id, author_name: nameOf(message.author_id), created_at: message.created_at }); render() } },
  })
}

function openMessageMenu(message, event) {
  if (shouldSkipContextMenu(event)) return
  event.preventDefault()
  const mine = message.author_id === ui.human.member_id
  const closed = spaceOf()?.state === 'archived'
  const peer = !mine && memberOf(message.author_id)
  const withdrawable = !closed && has('withdrawMessage') && canWithdrawMessage(message, ui.human.member_id)
  const isSaved = saved.has(message.message_id)
  openMenu({ x: event.clientX, y: event.clientY, opener: event.currentTarget, label: '消息操作', items: [
    String(message.body || '').trim() ? { label: '复制全文', action: () => copyMessage(message.body) } : null,
    { label: isSaved ? '取消收藏' : '收藏这条', action: () => toggleSaved(message) },
    closed ? null : { label: '引用', action: () => { ui.replyTo = message.message_id; saveDraft(); renderComposer(); $('input').focus() } },
    { label: '从这条开房间', action: () => { ui.source = message; openView('newRoom') } },
    '---',
    { label: '查看依据', action: () => openPanel('message', message.message_id) },
    peer ? { label: `和 ${peer.display_name} 私聊`, action: () => openDirect(peer.member_id) } : null,
    withdrawable ? '---' : null,
    withdrawable ? { label: '撤回并放回输入框', action: () => withdraw(message) } : null,
  ] })
}

async function withdraw(message) {
  if (!has('withdrawMessage')) return
  const space_id = ui.space
  const result = await core.withdrawMessage({ space_id, message_id: message.message_id })
  if (result?.ok) {
    giveBack({ ...message, space_id })
    say('已撤回，放回输入框了', { duration: 4000 })
  } else say(errorText(result?.error))
  await load()
}

// Words, quote and files of a message that did not go out, or was taken back, return to the input of their space.
function giveBack({ space_id, body, attachments: files, reply_to_message_id: reply, error }) {
  if (error !== 'attachment_missing') attachments.restore(space_id, files)
  if (space_id !== ui.space) {
    const draft = draftsOf(space_id).load()
    draftsOf(space_id).save({ text: [body, draft?.text].filter(Boolean).join('\n'), replyTo: draft?.replyTo || reply })
    return renderNav()
  }
  $('input').value = [body, $('input').value].filter(Boolean).join('\n')
  ui.replyTo ||= reply || null
  edited()
  $('input').focus()
}

// The heading of a group opens and closes it. Closed, it says when something new is inside.
function section(key, title, rows, { action, closed = false, empty } = {}) {
  if (!rows.length && !action) return []
  const open = (ui.open[key] ?? !closed) || Boolean(ui.filter)
  const news = !open && rows.some((row) => row.querySelector('.desk-alert'))
  return [
    el('div', { className: 'desk-nav__head' },
      el('h2', { className: 'desk-nav__title' }, el('button', { type: 'button', className: 'desk-fold', 'aria-expanded': String(open), data: { key: 'f:' + key }, onclick: () => setFold(key, !open) },
        el('span', { className: 'desk-fold__name' }, title, news ? el('span', { className: 'desk-alert', 'aria-hidden': 'true' }) : null),
        el('span', { className: 'desk-fold__more' }, String(rows.length), el('span', { className: 'desk-fold__arrow', 'aria-hidden': 'true' }, '▾')),
        news ? el('span', { className: 'desk-dot', role: 'img', 'aria-label': '有新动静' }) : null)),
      action),
    open ? el('ul', { className: 'desk-list', data: { motion: 'fold:' + key } }, rows) : null,
    open && !rows.length ? empty : null,
  ]
}
function setFold(key, open) {
  if (ui.filter) return
  const list = () => $('nav').querySelector(`[data-motion="fold:${key}"]`)
  const old = list()
  const box = old?.getBoundingClientRect()
  sorter.glide(() => {
    ui.open[key] = open
    localStorage.setItem(FOLDS, JSON.stringify(ui.open))
    renderNav()
  })
  if (open && list()) motion.to('fold:' + key, list(), {}, { from: { y: -MOTION.distance.nudge, o: 0 } })
  else if (old) motion.ghost(old, box, $('nav'), -MOTION.distance.nudge)
}

// The block under the chosen entry. It slides only when someone chose another one; when the list itself changes it
// is simply there.
let picked = null
function renderPick() {
  const node = $('nav').querySelector('.desk-item--main[aria-current="true"]')
  const now = node && { key: node.dataset.key, top: topIn($('nav'), node) }
  $('pick').classList.toggle('hidden', !node)
  if (now) Object.assign($('pick').style, { top: now.top + 'px', height: node.offsetHeight + 'px' })
  if (now && picked && now.key !== picked.key) motion.to('pick', $('pick'), {}, { shift: { y: picked.top - now.top }, spring: 'snap' })
  else if (now?.top !== picked?.top) motion.stop('pick')
  picked = now
}
function placePick() { picked = null; motion.stop('pick'); renderPick() }

// A group of the directory that can be dragged as a whole, and whose entries can be dragged within it.
// Each entry may specify its own sort band (e.g. rooms:pinned vs rooms) so pinned rooms only swap with pinned rooms.
const shown = {}
function group(name, nodes, entries) {
  shown[name] = entries.map(([id]) => id)
  for (const [id, node, band] of entries) {
    const sortKey = band || name
    Object.assign(node.dataset, { sort: sortKey, id, motion: `order:${name}:${id}` })
  }
  return el('div', { className: 'desk-group', data: { sort: 'groups', id: name, motion: 'order:groups:' + name } }, nodes)
}
const sorter = sortable($('nav'), {
  enabled: () => !ui.filter,
  commit: (sortKey, ids) => {
    const base = sortKey.replace(/:pinned$/, '')
    order.set(base, shown[base], ids)
    renderNav()
  },
})

// What was said, next to the names that match: asked a moment after the last key.
let found = { text: '', messages: [] }
let asking = null
function lookFor() {
  clearTimeout(asking)
  const text = ui.filter
  if (!has('search') || text.length < 1) {
    if (found.text) { found = { text: '', messages: [] }; renderNav() }
    return
  }
  asking = setTimeout(async () => {
    const result = await core.search({ q: text })
    if (!result.ok || text !== ui.filter) return
    found = { text, messages: result.data.messages }
    renderNav()
  }, MOTION.delay.slowVisible)
}

function searchHit(message, query) {
  const space = spaceOf(message.space_id)
  const direct = space?.kind === 'direct'
  const where = direct
    ? (message.author_id === ui.human.member_id ? `${ui.human.display_name} · 和 ${space.title} 私聊` : `和 ${space.title} 私聊`)
    : `${nameOf(message.author_id)} · ${titleOf(space)}`
  const { before, match, after } = buildSnippet(stripMarkdown(message.body), query)
  return el('li', {}, el('button', {
    type: 'button',
    className: 'desk-item desk-hit',
    data: { key: 'h:' + message.message_id },
    onclick: () => openMessage(message.space_id, message.message_id),
  },
    el('span', { className: 'desk-hit__meta' },
      el('span', { className: 'desk-hit__where' }, where),
      el('span', { className: 'desk-hit__time' }, timeText(message.created_at))),
    el('span', { className: 'desk-hit__snippet' },
      before,
      match ? el('mark', { className: 'desk-hit__mark' }, match) : null,
      after)))
}

let badges = null
function renderNav() {
  // What happens meanwhile is drawn when the dragged entry has been let go.
  if (sorter.busy()) return
  const match = (space) => !ui.filter || titleOf(space).toLowerCase().includes(ui.filter.toLowerCase())
  const rooms = ui.spaces.filter((space) => space.kind === 'room' && match(space))
  const open = rooms.filter((space) => space.state !== 'archived')
  const people = order.sort('members', ui.roster, (member) => member.member_id)
  // Pinned rooms always stay above unpinned ones, and each band drags only within itself.
  const arrangedRooms = (name, spaces) => {
    const { pinned, rest } = splitPinned(order, name, spaces, (space) => space.space_id, (space) => Boolean(space.pinned))
    return [
      ...pinned.map((space) => [space.space_id, spaceItem(space, roomMark(space)), `${name}:pinned`]),
      ...rest.map((space) => [space.space_id, spaceItem(space, roomMark(space)), name]),
    ]
  }
  const arranged = (name, spaces, lead) => order.sort(name, spaces, (space) => space.space_id)
    .map((space) => [space.space_id, spaceItem(space, lead(space))])
  const rows = (entries) => entries.map(([, node]) => node)
  const shared = arrangedRooms('rooms', open.filter((space) => space.visibility !== 'members'))
  const inner = arrangedRooms('inner', open.filter((space) => space.visibility === 'members'))
  const closed = arranged('archived', rooms.filter((space) => space.state === 'archived'), roomMark)
  const direct = arranged('direct', ui.spaces.filter((space) => space.kind === 'direct' && match(space)), (space) => avatar({ member_id: space.member_ids?.[0] || space.space_id, display_name: space.title }))
  const crew = people.map((member) => [member.member_id, item({ label: member.display_name, lead: avatar(member), state: member.state ? memberState(member) : '', current: ui.panel?.kind === 'member' && ui.panel.id === member.member_id, key: 'm:' + member.member_id, onclick: (event) => onMemberClick(member.member_id, event), ondblclick: () => onMemberDblClick(member.member_id), oncontextmenu: (event) => openMemberMenu(member, event) })])
  const groups = [
    ['rooms', section('rooms', '房间', rows(shared), { action: button('新建', () => { ui.source = null; openView('newRoom') }, 'desk-link', { 'aria-label': '新建房间' }) }), shared],
    ['inner', section('inner', '仅成员', rows(inner), { closed: true }), inner],
    ['direct', section('direct', '私聊', rows(direct)), direct],
    ['members', section('members', '成员', rows(crew), { action: has('connectMember') && button('接入', () => { ui.rejoin = null; openView('connect') }, 'desk-link', { 'aria-label': '接入成员' }), empty: el('p', { className: 'desk-note' }, '还没有成员') }), crew],
    ['archived', section('archived', '已归档', rows(closed), { closed: true }), closed],
  ].filter(([, nodes]) => nodes.length)
  // Before the first look nothing is known, which is not the same as having nothing. The lobby is always there after it.
  const known = ui.spaces.length > 0
  const placed = known ? order.sort('groups', groups, ([name]) => name) : []
  shown.groups = placed.map(([name]) => name)
  $('filter').classList.toggle('hidden', !has('search') && !ui.spaces.some((space) => space.kind === 'room'))
  const said = found.text && found.text === ui.filter ? found.messages.map((message) => searchHit(message, found.text)) : null
  swap($('nav'), [
    el('ul', { className: 'desk-list' },
      item({ main: true, label: '待我处理', lead: mark('!'), badge: ui.inbox.length, current: ui.view === 'inbox', key: 'inbox', onclick: () => openView('inbox') }),
      ui.spaces.filter((space) => space.kind === 'lobby').map((space) => spaceItem(space, mark('#'))),
      has('getWorkbench') ? item({ main: true, label: '工作台', lead: mark('⊞'), current: ui.view === 'workbench', key: 'workbench', onclick: () => openView('workbench') }) : null,
      has('listMemories') ? item({ main: true, label: '记忆', lead: mark('※'), current: ui.view === 'memory', key: 'memory', onclick: () => openView('memory') }) : null,
      saved.count() > 0 || ui.view === 'saved' ? item({ main: true, label: '收藏', lead: mark('★'), badge: saved.count(), current: ui.view === 'saved', key: 'saved', onclick: () => openView('saved') }) : null),
    ...placed.map(([name, nodes, entries]) => group(name, nodes, entries)),
    !known && ui.link !== 'ready' ? el('p', { className: 'desk-note' }, '连上后会列出房间和成员。') : null,
    said && el('div', { className: 'desk-group' }, section('found', '说过的话', said, { action: button('退出搜索', clearFilter, 'desk-link'), empty: el('p', { className: 'desk-note' }, '没有找到') })),
  ])
  renderPick()
  const marked = new Map([...$('nav').querySelectorAll('.desk-badge')].map((node) => [node.dataset.motion, node]))
  if (badges) for (const [key, node] of marked) if (!badges.has(key)) motion.to(key, node, {}, { from: { o: 0 }, spring: 'snap' })
  badges = new Set(marked.keys())
  const strip = item({ label: rail ? '展开目录' : '收起目录', lead: mark(el('span', { className: 'desk-side' })), key: 'rail', onclick: () => setRail(!rail) })
  strip.classList.add('desk-fold-nav')
  const qjBtn = item({ label: '快跳', state: 'Ctrl+K', lead: mark('⌕'), key: 'quickjump', onclick: () => quickJump?.open(document.activeElement) })
  swap($('nav-foot'), [el('ul', { className: 'desk-list' }, qjBtn, has('getSettings') ? item({ label: '设置', lead: mark('⚙'), key: 'settings', onclick: () => setDialog(true) }) : null, strip)])
  const words = ui.loaded && ui.core.status === 'connecting' ? '正在重新连上本机核心…' : coreText(ui.core)
  if ($('core-text').textContent !== words) $('core-text').textContent = words
  $('core-status').dataset.state = ui.core.status
  $('core-status').title = rail ? words : ''
  $('menu').textContent = ui.inbox.length ? `目录 · ${ui.inbox.length}` : '目录'
}

// ---- connection ----

const door = document.querySelector('.space-mark')
const pose = (name) => { for (const each of ['is-opening', 'is-connecting', 'is-ajar', 'is-shut']) door.classList.toggle(each, each === name) }
const settleDoor = () => { if (door.matches('.is-connecting')) pose('is-ajar'); else if (door.matches('.is-opening')) pose('') }
if (motion.reduced()) settleDoor()
door.addEventListener('animationend', settleDoor)
document.addEventListener('visibilitychange', () => { if (document.hidden) settleDoor() })

// Someone spoke while another page is open.
let knocked = -Infinity
function knock() {
  if (ui.link !== 'ready' || performance.now() - knocked < MOTION.delay.swingEvery) return
  knocked = performance.now()
  motion.swing(door.querySelector('.door-leaf'))
}

// Words change at once; the door and the banner wait, so a short dropout shows nothing.
let linkTimer = null
function setCore(state, first = false) {
  if (state.status !== 'ready' && voice?.active()) voice.cancel('连接断开，已停止录音')
  if (ui.core.status !== 'ready' && state.status === 'ready') quiet = true
  ui.core = state
  clearTimeout(linkTimer)
  if (state.status === ui.link) return
  const show = () => {
    ui.link = state.status
    pose(ui.link === 'ready' ? (motion.reduced() ? '' : 'is-opening') : ui.link === 'stopped' ? 'is-shut' : motion.reduced() || document.hidden ? 'is-ajar' : 'is-connecting')
  }
  if (state.status === 'ready') show()
  else linkTimer = setTimeout(() => { show(); render() }, MOTION.delay.slowVisible + (first ? MOTION.duration.brand : 0))
}

const notice = (key, text, action) => el('div', { className: 'notice-card notice-card--warn', data: { motion: 'notice:' + key } }, el('span', {}, text), el('div', { className: 'notice-card__actions' }, action ? [action] : []))

// The connection is the same wherever it shows; the core wants to know which of the member's sessions is meant.
let reconnecting = new Set()
async function reconnect(member) {
  const key = member.member_id
  if (reconnecting.has(key)) return
  reconnecting.add(key)
  render()
  const broken = canReconnect(ui.members.find((entry) => entry.member_id === key))
  const result = await core.reconnectMember({ space_id: broken ? ui.space : 'lobby', member_id: key })
  reconnecting.delete(key)
  if (!result.ok) say(errorText(result.error))
  else if (result.data.state === 'unavailable') say(`还是没连上 ${member.display_name}。先确认平台自己能用，再试一次。`, { duration: 5000 })
  else say(`已经接回 ${member.display_name}，还是原来的会话`)
  await load()
}
export const reconnectButton = (member) => (has('reconnectMember') && canReconnect(member) ? button(reconnecting.has(member.member_id) ? '正在连…' : '再连一次', () => reconnect(member), 'btn-secondary', { disabled: reconnecting.has(member.member_id), data: { key: 'again:' + member.member_id } }) : null)

function spaceNotices(space) {
  const change = (label, action) => button(label, () => act('updateSpace', { space_id: space.space_id, action }))
  // Those asked for right here stand in the conversation itself.
  const elsewhere = ui.waiting.filter((ask) => ask.space_id !== ui.space).length
  const notices = elsewhere ? [notice('approval', `别的地方有 ${elsewhere} 个操作等你批准。你不回应就不会执行。`, button('去处理', () => core.reviewPermissions()))] : []
  if (ui.loaded && space?.kind === 'lobby' && !ui.roster.length && ui.messages.length > 0 && has('connectMember')) {
    notices.push(notice('no_members', '还没有接入成员，上面的消息暂时没有人能看到。', button('去接入成员', () => { ui.rejoin = null; openView('connect') }, 'btn-primary')))
  }
  for (const member of ui.members) {
    if (member.state === 'paused') {
      const paused = pausedAttempt(ui.attempts.filter((entry) => entry.member_id === member.member_id))
      const resume = paused ? () => control(paused.attempt_id, 'resume') : has('updateMember') && (() => act('updateMember', { member_id: member.member_id, paused: false }))
      notices.push(notice(member.member_id, `你叫停了 ${member.display_name}。恢复后才接新消息。停下的那件事不会自动重做，恢复后可以点它下面的「接着做」。`, resume && button('恢复', resume)))
    } else if (memberProblem(member) && space?.kind === 'direct') notices.push(notice(member.member_id, memberProblem(member), reconnectButton(member)))
  }
  if (space?.state === 'paused') notices.push(notice('space', `${space.paused_by && space.paused_by !== ui.human.member_id ? `${nameOf(space.paused_by)} 暂停了这个房间` : '房间已暂停'}：你说的话照常送出，成员之间不再自动接着聊。`, change('恢复房间', 'resume')))
  if (space?.state === 'archived') notices.push(notice('space', '房间已归档，内容都还在，只能看。', change('重新打开', 'reopen')))
  return notices
}

let noticesFor = null
function renderTop() {
  const space = spaceOf()
  const view = views[ui.view]
  const direct = space?.kind === 'direct'
  const only = direct && ui.members[0]
  $('space-title').textContent = view ? view.title : direct ? `和 ${space.title} 私聊` : titleOf(space)
  $('space-subtitle').textContent = view ? view.subtitle : direct ? (only ? memberState(only) : '') : [space?.summary, ui.members.length ? `${ui.members.length} 位成员` : ui.loaded ? '还没有成员' : ''].filter(Boolean).join(' · ')
  const back = $('back-inbox')
  const showBack = !view && Boolean(ui.returnTo)
  back.classList.toggle('hidden', !showBack)
  if (showBack) {
    back.textContent = ui.returnTo === 'memory'
      ? '← 返回记忆'
      : ui.returnTo === 'workbench' ? '← 返回工作台'
      : ui.returnTo === 'saved' ? '← 返回收藏'
      : ui.inbox.length ? `← 待我处理 · 剩 ${ui.inbox.length} 项` : '← 待我处理（已清完）'
    back.setAttribute('aria-label', back.textContent)
  }
  const toggle = $('panel-toggle')
  const detail = !view && space && (direct ? only && ['member', only.member_id] : ['space', space.space_id])
  toggle.classList.toggle('hidden', !ui.panel && !detail)
  toggle.title = ui.panel ? '关闭详情' : direct ? '成员详情' : '详情'
  toggle.setAttribute('aria-label', toggle.title)
  toggle.setAttribute('aria-expanded', String(Boolean(ui.panel)))
  toggle.onclick = () => (ui.panel ? closePanel() : openPanel(...detail))
  const down = ui.link === 'stopped' ? [notice('core', coreText(ui.core))] : ui.link === 'connecting' && ui.loaded ? [notice('core', '本机核心正在重新连上。现在说的话会先排着，连上后自动送出。')] : []
  const where = `${ui.view} ${ui.space} ${ui.loaded}`
  motion.list($('notices'), $('stage'), () => swap($('notices'), [...down, ...(view ? [] : spaceNotices(space))]), { y: -MOTION.distance.nudge, quiet: where !== noticesFor })
  noticesFor = where
}

const ACTION = { stop_now: '立刻停', stop_checkpoint: '做到检查点再停', amend: '改要求', settle: '看过了，不等了', go_on: '接着做' }

// Going on with something stopped is a new message that quotes it, sent by the user like any other.
// Words that could not be sent go back where the user can see them.
export function keep(space_id, words) {
  if (!words.trim()) return
  if (space_id !== ui.space) return say(`没有送出：${words}`)
  $('input').value = [$('input').value, words].filter(Boolean).join('\n')
  edited()
}

// Says something to one member, as the user.
export function post({ space_id = ui.space, member_id, body, reply_to_message_id = null }) {
  const direct = spaceOf(space_id)?.kind === 'direct'
  outbox.add({ space_id, client_request_id: generateClientRequestId(), body: `${direct ? '' : `@${nameOf(member_id)} `}${body}`, mentioned_member_ids: direct ? [] : [member_id], reply_to_message_id })
  if (space_id === ui.space) ui.follow = true
  render()
  flush()
}
const goOn = ({ member_id, message_id, next }) => post({ member_id, body: `接着做${next ? '：' + next : '上面这件'}`, reply_to_message_id: message_id })

function progress(row) {
  const sent = outbox.items.some((entry) => entry.reply_to_message_id === row.message_id)
  const amend = ui.amends[ui.space]
  const actions = row.actions.filter((action) => action !== 'go_on' || (!sent && spaceOf()?.state !== 'archived')).map((action) => button(ACTION[action], () => {
    if (action === 'go_on') return goOn(row)
    if (action !== 'amend') return control(row.attempt_id, action)
    if (ui.amends[ui.space]?.id === row.attempt_id) delete ui.amends[ui.space]
    else ui.amends[ui.space] = { id: row.attempt_id, text: '' }
    renderStream()
    document.querySelector('.desk-amend input')?.focus()
  }, 'desk-link', action === 'amend' ? { data: { amend: row.attempt_id } } : undefined))
  let form = null
  if (amend?.id === row.attempt_id && row.actions.includes('amend')) {
    const field = el('input', { value: amend.text, maxLength: 4000, 'aria-label': '新要求', placeholder: '现在改成…', data: { key: 'amend' }, oninput: (event) => { if (ui.amends[ui.space]) ui.amends[ui.space].text = event.target.value } })
    form = el('form', { className: 'desk-amend', onsubmit: (event) => { event.preventDefault(); if (field.value.trim()) control(row.attempt_id, 'amend', field.value) } }, field, el('button', { type: 'submit', className: 'btn-primary' }, '马上告诉对方'))
  }
  return el('div', { className: 'desk-attempt' + (row.warn ? ' desk-attempt--warn' : '') }, el('span', {}, row.text), actions, form)
}

// Names after @ stand out outside code blocks and inline code.
function mentionNames(message) {
  if (!message.mentioned_member_ids?.length) return []
  return ['所有人', ...message.mentioned_member_ids.map(nameOf)].sort((a, b) => b.length - a.length)
}

export async function copyMessage(text) {
  const ok = await copyText(text)
  say(ok ? '已复制' : '没复制上，请选中文字后再复制')
}

let flash = null
// Members' checking steps folded under an answer; an answer listed here shows them.
let folds = { hidden: new Map(), hosts: new Map() }
const shownSteps = new Set()
async function jump(messageId) {
  if (!await reach(messageId, false, PAGES * 2)) return say('那条消息太早了，没有直接找到。往上翻可以看到。')
  if (folds.hidden.has(messageId)) shownSteps.add(folds.hidden.get(messageId))
  flash = { id: messageId, at: performance.now() }
  renderStream()
  $('stream').querySelector(`[data-message="${CSS.escape(messageId)}"]`)?.scrollIntoView({ block: 'center' })
  ui.follow = atBottom()
}

// The same id before and after the core has confirmed the message, so nothing enters twice.
const rowKey = (message) => (message.author_id === ui.human.member_id && message.client_request_id) || message.message_id

async function withdrawDirectShared(items) {
  if (!has('changeMemory') || !items?.length) return
  for (const item of items) {
    const result = await core.changeMemory({ id: item.id, revision: item.revision, client_request_id: generateClientRequestId(), action: 'withdraw' })
    if (!result?.ok) {
      if (result?.error !== 'cancelled') say(errorText(result?.error))
      await load()
      return
    }
  }
  const peer = titleOf(spaceOf())
  say(`已撤回共享，仅留在 ${peer} 的个人记忆里`)
  await load()
}

function messageRow(message, fold = null) {
  const mine = message.author_id === ui.human.member_id
  const at = ui.messages.indexOf(message)
  // An answer right under its question needs no quote.
  const quoted = fold ? fold.quote : message.reply_to_message_id && ui.messages.slice(0, mine ? at : at - 1).find((entry) => entry.message_id === message.reply_to_message_id)
  const further = message.reply_to_message_id && ui.older && !loaded(message.reply_to_message_id)
  const opened = (message.room_ids || []).map((id) => spaceOf(id)).filter(Boolean)
  const synced = spaceOf()?.kind === 'direct' ? (ui.directShared.get(message.message_id) || []) : []
  const linkedWork = ui.works.find((work) => work.origin?.space_id === ui.space && work.origin?.message_id === message.message_id)
  const progressStrip = linkedWork ? workProgressLine(linkedWork, nameOf) : null
  const credit = message.collaboration ? deliveryCreditLine(message.collaboration, nameOf) : null
  const author = memberOf(message.author_id) || { member_id: message.author_id, display_name: message.author_name || '成员' }
  const since = flash?.id === message.message_id ? performance.now() - flash.at : Infinity
  const lit = since < MOTION.duration.highlight
  const to = turnedTo(message, ui.human.member_id, nameOf)
  const rows = deliveryRows(message, { ...ui, nameOf, human: ui.human.member_id, outside: outsiders().map((member) => member.member_id), offline: ui.link !== 'ready' })
  const withdrawable = spaceOf()?.state !== 'archived' && has('withdrawMessage') && canWithdrawMessage(message, ui.human.member_id)
  const statusNodes = rows.map(progress)
  if (withdrawable) {
    const withdrawBtn = button('撤回', () => withdraw(message), 'desk-link', { data: { key: 'w:' + message.message_id } })
    if (statusNodes.length) statusNodes[statusNodes.length - 1].append(withdrawBtn)
    else statusNodes.push(el('div', { className: 'desk-attempt' }, el('span', {}, '正在排队，还没开始处理'), withdrawBtn))
  }
  const isSaved = saved.has(message.message_id)
  return el('article', { className: 'msg-row ' + (mine ? 'msg-row--human' : 'msg-row--agent'), data: { message: message.message_id, motion: rowKey(message) } },
    el('div', { className: 'msg-card ' + (mine ? 'msg-card--human' : 'msg-card--agent') + (lit ? ' desk-flash' : ''), style: lit ? `--since: ${-Math.round(since)}ms` : null, oncontextmenu: (event) => openMessageMenu(message, event) },
      el('div', { className: 'msg-header' },
        el('span', { className: 'msg-author' }, mine ? null : avatar(author), el('span', { className: 'author-name' }, mine ? ui.human.display_name : author.display_name), to ? el('span', { className: 'desk-to' }, to) : null),
        el('span', { className: 'msg-meta-right' }, isSaved ? el('span', { className: 'desk-saved-tag' }, '★ 已收藏') : null, message.private_memory ? el('span', { className: 'desk-msg-private' }, '只告诉对方') : null, timeText(message.created_at))),
      quoted ? el('button', { type: 'button', className: 'msg-quote', data: { key: 'q:' + message.message_id }, onclick: () => jump(quoted.message_id) }, el('span', { className: 'msg-quote__author' }, nameOf(quoted.author_id)), el('span', { className: 'msg-quote__text' }, stripMarkdown(quoted.body))) : null,
      further ? el('button', { type: 'button', className: 'msg-quote', data: { key: 'q:' + message.message_id }, onclick: () => jump(message.reply_to_message_id) }, el('span', { className: 'msg-quote__text' }, '引用了更早的一条，点这里去看')) : null,
      String(message.body || '').trim() ? renderMarkdown(message.body, { id: message.message_id, mentions: mentionNames(message), el, onCopy: (ok) => say(ok ? '已复制' : '没复制上，请选中文字后再复制'), onRedraw: renderStream }) : null,
      attachments?.renderMessageAttachments(ui.space, message.attachments),
      message.ask ? questionCard(message, { jump, sending: outbox.items.some((entry) => !entry.error && entry.reply_to_message_id === message.message_id) }) : null),
    statusNodes,
    synced.length ? el('div', { className: 'desk-attempt desk-mem-sync' },
      el('span', {}, directMemorySyncText(synced)),
      button('查看', () => focusMemory(synced[0]), 'desk-link', { data: { key: 'ms:' + message.message_id } }),
      has('changeMemory') ? button('撤回共享', () => withdrawDirectShared(synced), 'desk-link', { data: { key: 'mw:' + message.message_id } }) : null) : null,
    progressStrip ? el('div', { className: 'desk-attempt desk-coop-line' + (progressStrip.warn ? ' desk-attempt--warn' : '') },
      el('span', {}, progressStrip.text),
      progressStrip.roomId && progressStrip.roomId !== ui.space ? button('进房间看过程', () => openSpace(progressStrip.roomId), 'desk-link', { data: { key: 'cr:' + message.message_id } }) : null,
      has('getWorkbench') ? button('看工作台', () => openView('workbench'), 'desk-link', { data: { key: 'cw:' + message.message_id } }) : null) : null,
    credit ? el('div', { className: 'desk-attempt desk-credit desk-credit--' + credit.kind }, el('span', {}, credit.text)) : null,
    opened.length ? el('div', { className: 'desk-attempt' }, el('span', {}, '从这里开了房间'), opened.map((room) => button(titleOf(room), () => openSpace(room.space_id), 'desk-link', { data: { key: `o:${message.message_id}:${room.space_id}` } }))) : null,
    el('div', { className: 'desk-tools' },
      String(message.body || '').trim() ? button('复制', () => copyMessage(message.body), 'desk-link', { data: { key: 'c:' + message.message_id } }) : null,
      button(isSaved ? '已收藏' : '收藏', () => toggleSaved(message), 'desk-link', { data: { key: 'bm:' + message.message_id } }),
      spaceOf()?.state === 'archived' ? null : button('引用', () => { ui.replyTo = message.message_id; saveDraft(); renderComposer(); $('input').focus() }, 'desk-link', { data: { key: 'r:' + message.message_id } }),
      button('开房间', () => { ui.source = message; openView('newRoom') }, 'desk-link', { data: { key: 'n:' + message.message_id } }),
      button('依据', () => openPanel('message', message.message_id), 'desk-link', { data: { key: 'e:' + message.message_id } })))
}

function pendingRow(entry) {
  const ready = ui.core.status === 'ready'
  const back = () => {
    outbox.remove(entry.client_request_id)
    giveBack(entry)
    render()
  }
  const text = entry.error ? `没有送出。${errorText(entry.error)}` : ready ? '正在送出…' : '还没送出，核心恢复后自动送'
  // Most messages arrive at once; a line that comes and goes would only flicker.
  const soon = ready && !entry.error && justSent.has(entry.client_request_id)
  return el('article', { className: 'msg-row msg-row--human', data: { motion: entry.client_request_id } },
    el('div', { className: 'msg-card msg-card--human desk-pending' },
      entry.body ? renderMarkdown(entry.body, { id: entry.client_request_id, el, onRedraw: renderStream }) : null,
      attachments.renderMessageAttachments(entry.space_id, entry.attachments)),
    soon ? null : el('div', { className: 'desk-attempt' + (entry.error ? ' desk-attempt--warn' : '') }, el('span', {}, text), entry.error || !ready ? button('放回输入框', back, 'desk-link') : null))
}

function emptyRow() {
  if (!ui.loaded) return el('div', { className: 'desk-empty' }, ui.core.status === 'ready' ? '正在打开…' : coreText(ui.core))
  if (ui.roster.length) {
    if (spaceOf()?.kind === 'direct') return el('div', { className: 'desk-empty' }, `和 ${titleOf(spaceOf())} 打个招呼吧。`)
    if (spaceOf()?.kind === 'lobby') {
      const names = ui.roster.map((m) => m.display_name).join('、')
      return el('div', { className: 'desk-empty desk-empty--ready' },
        el('p', { className: 'desk-empty__title' }, `${names} 已经在大厅里了`),
        el('p', { className: 'desk-empty__sub' }, '直接发一句试试看，不用特别格式；想单找某一位，打 @ 选名字就行。'),
        el('div', { className: 'desk-starters', role: 'group', 'aria-label': '试试这样开头' },
          starterPrompts().map((text) => el('button', {
            type: 'button',
            className: 'desk-starter',
            onclick: () => {
              $('input').value = text
              edited()
              $('input').focus()
            },
          }, text))))
    }
    return el('div', { className: 'desk-empty' }, '这里还没有人说话。')
  }
  return el('div', { className: 'desk-empty desk-empty--welcome' },
    el('p', { className: 'desk-empty__title' }, '欢迎来到枢间'),
    el('p', { className: 'desk-empty__sub' }, '这里是大厅，你和电脑上已装的 AI 成员都在这里聊。', el('br'), '默认先问过你再动手，记录只留在本机。'),
    has('connectMember') ? button('接入第一位成员', () => { ui.rejoin = null; openView('connect') }, 'btn-primary') : null)
}

let composing = false
let late = false
$('rows').addEventListener('compositionstart', () => { composing = true })
$('rows').addEventListener('compositionend', () => { composing = false; if (late) { late = false; setTimeout(renderStream) } })

let drawn = null // the space on screen; its first drawing never moves
const met = new Set()

// At the newest message the column rises to make room; while reading further up nothing on screen moves.
function renderStream() {
  // Drawing anew would break off a word still being composed.
  if (composing) { late = true; return }
  const stream = $('stream')
  const top = stream.scrollTop
  const still = quiet || !ui.loaded || drawn !== ui.space
  drawn = ui.loaded ? ui.space : null
  const waiting = outbox.items.filter((entry) => entry.space_id === ui.space && !ui.messages.some((message) => message.client_request_id === entry.client_request_id))
  const origin = sourceBanner(spaceOf())
  folds = foldReviews(ui.messages, ui.works, { human: ui.human.member_id, space: ui.space })
  const lineAt = folds.hidden.get(line) || line
  const shown = ui.messages.filter((message) => !folds.hidden.has(message.message_id))
  const rowsOf = (message) => {
    const host = folds.hosts.get(message.message_id)
    if (!host) return [messageRow(message)]
    const open = shownSteps.has(message.message_id)
    // With the steps folded, the answer stands under its question; quote that question only when something else is between them.
    const before = shown[shown.indexOf(message) - 1]
    const quote = before?.message_id === host.origin ? null : ui.messages.find((entry) => entry.message_id === host.origin) || null
    const steps = open ? host.steps.map((step) => { const row = messageRow(step); row.classList.add('msg-row--step'); return row }) : []
    // The line sits above the answer, where the steps happened; long answers would hide it at their foot.
    const toggle = () => { if (open) shownSteps.delete(message.message_id); else shownSteps.add(message.message_id); renderStream() }
    const bar = el('div', { className: 'msg-row desk-fold', data: { motion: 'fold:' + message.message_id } },
      button(foldLabel(host, nameOf, open), toggle, 'desk-link', { data: { key: 'f:' + message.message_id }, 'aria-expanded': String(open) }))
    return [bar, ...steps, messageRow(message, { quote })]
  }
  const items = [...shown.flatMap((message) => (message.message_id === lineAt ? [el('div', { className: 'desk-line', role: 'separator', data: { motion: 'line' } }, '以下是未读'), ...rowsOf(message)] : rowsOf(message))), ...waiting.map(pendingRow), ...(ui.loaded ? ui.waiting.filter((ask) => ask.space_id === ui.space) : []).map(approvalCard), ...(ui.loaded ? ui.inbox.filter((item) => item.kind === 'session_access' && item.space_id === ui.space) : []).map((item) => sessionCard(item.ask))]
  const rows = [...(origin ? [origin] : []), ...(items.length ? items : [emptyRow()])]
  const places = new Map(rows.filter((row) => row.dataset?.motion).map((row) => [row.dataset.motion, row]))
  const kept = [...$('rows').children].filter((row) => row.dataset.motion && row.dataset.motion !== 'line' && places.has(row.dataset.motion))
  const anchor = ui.follow ? kept.at(-1) : kept.find((row) => row.offsetTop + row.offsetHeight > top)
  const before = anchor && anchor.offsetTop - top
  const now = anchor && places.get(anchor.dataset.motion)
  keepMarked($('rows'), () => swap($('rows'), rows, { keepText: true }))
  restoreMarkdownScroll($('rows'))
  const start = landing && rowOf(landing) ? rowOf(landing).offsetTop - ABOVE : Infinity
  landing = null
  const spot = restoreSpot && rowOf(restoreSpot.id) ? restoreSpot : null
  restoreSpot = null
  if (start < newest()) { stream.scrollTop = start; ui.follow = atBottom(); scrollMemory.clear(ui.space) }
  else if (spot) { stream.scrollTop = Math.max(0, rowOf(spot.id).offsetTop + spot.offset); ui.follow = atBottom() }
  else if (ui.follow) pin()
  else stream.scrollTop = now ? now.offsetTop - before : top
  const added = rows.filter((row) => !met.has(row.dataset.motion))
  added.forEach((row) => met.add(row.dataset.motion))
  if (ui.follow && !still) {
    const shift = now ? before - (now.offsetTop - stream.scrollTop) : 0
    const moves = Math.abs(shift) > 1.5
    const risen = motion.offset('stream').y
    if (moves) motion.to('stream', $('rows'), {}, { shift: { y: Math.min(MOTION.distance.maxShift, risen + shift) - risen } })
    // Many at once only rise together.
    if (added.length < 4) for (const row of added) motion.to(row.dataset.motion, row, {}, { from: { y: moves ? 0 : MOTION.distance.nudge, o: 0 } })
  }
  renderJump()
}

// A line that stays in the page: appears with a fade, goes at once.
function toggleLine(id, open, options) {
  const node = $(id)
  if (!open) { motion.stop(id); node.classList.add('hidden') } else if (node.classList.contains('hidden')) motion.reveal(id, node, true, { fade: true, ...options })
}

const ABOVE = 56 // px left over the first unread message, for the line that says so
const EDGE = 600 // px from the top where the next older page is fetched
const rowOf = (id) => $('rows').querySelector(`[data-message="${CSS.escape(id)}"]`)
// The first unread message, while it is still further down than what is on screen.
function ahead() {
  const row = line && unread().length ? rowOf(line) : null
  return row && row.offsetTop > $('stream').scrollTop + $('stream').clientHeight - ABOVE ? row : null
}

// One button over the input, only while the newest message is out of sight. It leads there; with unread messages it
// counts them, and leads to the first of them as long as that one is still further down.
function renderJump() {
  const { scrollTop: top, clientHeight: height } = $('stream')
  if (ui.loaded && !away && !document.hidden) {
    const rows = [...$('rows').children].filter((row) => row.dataset.message)
    read(ui.follow ? ui.messages.length - 1 : rows.findLastIndex((row) => row.offsetTop + Math.min(row.offsetHeight, height) <= top + height + 8))
  }
  const shown = ui.loaded && !ui.follow && !atBottom()
  if (shown) {
    const count = unread().length
    const words = count ? (count > 99 ? '99+' : String(count)) : '↓'
    const title = ahead() ? '去看第一条未读' : '回到最新'
    if ($('jump').textContent !== words) $('jump').textContent = words
    $('jump').title = title
    $('jump').setAttribute('aria-label', count ? `${count} 条未读，${title}` : title)
    $('jump').classList.toggle('desk-jump--count', count > 0)
  }
  toggleLine('jump', shown, { y: MOTION.distance.nudge, spring: 'settle' })
}

// Goes there at once and shows the last stretch of the way.
function leap() {
  const stream = $('stream')
  const row = ahead()
  const was = stream.scrollTop
  stream.scrollTop = row ? row.offsetTop - ABOVE : newest()
  ui.follow = atBottom()
  if (ui.follow) scrollMemory.clear(ui.space)
  const far = MOTION.distance.maxShift
  motion.to('stream', $('rows'), {}, { shift: { y: Math.max(-far, Math.min(far, stream.scrollTop - was)) }, spring: 'space' })
  renderJump()
  if (ui.follow) load()
}

function renderComposer() {
  const space = spaceOf()
  const quoted = ui.replyTo && ui.messages.find((message) => message.message_id === ui.replyTo)
  toggleLine('quote', Boolean(quoted), { spring: 'snap' })
  swap($('quote'), quoted ? [el('span', { className: 'desk-quote__text' }, `回复 ${nameOf(quoted.author_id)}：${stripMarkdown(quoted.body)}`), button('不引用了', () => { ui.replyTo = null; saveDraft(); renderComposer() }, 'desk-link')] : [])
  attachments?.renderBar($('attachments'), ui.space)
  voice?.renderBar($('voice-bar'))
  const closed = space?.state === 'archived'
  const recording = Boolean(voice?.active())
  const called = mentioned()
  const here = called.filter((member) => !member.outside)
  const away = here.filter((member) => member.state === 'unavailable')
  const showPrivate = space?.kind === 'direct' && has('listMemories') && canPrivateMemory()
  const privateOnly = showPrivate && Boolean(ui.privateNext[ui.space])
  const privBtn = $('btn-private')
  privBtn.classList.toggle('hidden', !showPrivate)
  privBtn.classList.toggle('is-on', privateOnly)
  privBtn.setAttribute('aria-pressed', String(privateOnly))
  privBtn.disabled = closed || recording
  $('hint').textContent = dragHint || routeText(space, ui.members.filter((member) => member.state !== 'unavailable'), here.filter((member) => member.state !== 'unavailable'), { away, outside: called.filter((member) => member.outside), quoted: quoted && memberOf(quoted.author_id), files: attachments?.count(ui.space) ? { images: attachments.images(ui.space) } : null, privateOnly })
  $('input').disabled = closed
  $('input').placeholder = closed ? '' : space?.kind === 'direct' ? `和 ${space.title} 说…` : ui.loaded && !ui.roster.length ? '接入成员以后，就能在这里聊' : ui.loaded && ui.roster.length === 1 && !ui.messages.length && space?.kind === 'lobby' ? `和 ${ui.roster[0].display_name} 说第一句话…` : '说点什么。想找谁，就 @ 谁'
  $('btn-plus').disabled = closed || recording
  const canVoice = Boolean(voice?.supported())
  $('btn-voice').classList.toggle('hidden', !canVoice)
  $('btn-voice').disabled = closed || recording
  const canSend = Boolean($('input').value.trim()) || Boolean(attachments?.hasReady(ui.space))
  $('btn-send').disabled = closed || recording || Boolean(attachments?.uploading(ui.space)) || !canSend
}

// change gives or takes room at the sides. Everything keeps its size and slides to its new place on one spring.
function slideStage(change) {
  const sides = () => ['--left', '--right'].map((name) => parseFloat(getComputedStyle($('desk')).getPropertyValue(name)))
  const [left, right] = sides()
  change()
  const now = sides()
  const [l, r] = [left - now[0], now[1] - right]
  if (!l && !r) return
  $('desk').classList.add('is-sliding')
  const slide = (id, x, key = id, done) => x && motion.to(key, $(id), {}, { shift: { x }, spring: 'space', done })
  slide('heading', l)
  if (!$('back-inbox').classList.contains('hidden')) slide('back-inbox', l)
  for (const [id, key] of views[ui.view] ? [['view']] : [['rows', 'stream'], ['composer']]) slide(id, (l + r) / 2, key)
  slide('notices', (l + r) / 2, 'notices', () => $('desk').classList.remove('is-sliding'))
}

// The directory as a strip of icons. The nav moves left and its contents just as far right: the icons stay where they
// are and the edge passes over the words.
const RAIL = 'pivoom_desktop_rail_v1'
const RAIL_SHIFT = 176
let rail = localStorage.getItem(RAIL) === '1'
function placeRail() {
  const on = rail && !phone.matches
  $('desk').classList.toggle('with-rail', rail)
  $('nav-column').classList.toggle('is-rail', on)
  motion.put('nav', $('nav-column'), { x: on ? -RAIL_SHIFT : 0 })
  motion.put('nav-inner', $('nav-inner'), { x: on ? RAIL_SHIFT : 0 })
}
function setRail(on) {
  if (phone.matches || on === rail) return
  rail = on
  localStorage.setItem(RAIL, on ? '1' : '0')
  if (on && ui.filter) { ui.filter = ''; $('filter').value = '' }
  const nav = $('nav-column')
  nav.classList.remove('is-rail')
  slideStage(() => $('desk').classList.toggle('with-rail', on))
  const [from, to] = on ? [0, RAIL_SHIFT] : [RAIL_SHIFT, 0]
  motion.to('nav-inner', $('nav-inner'), { x: to }, { from: { x: from }, spring: 'space' })
  motion.to('nav', nav, { x: -to }, { from: { x: -from }, spring: 'space', done: () => nav.classList.toggle('is-rail', rail) })
  renderNav()
}

let panelShown = null

function renderPanel() {
  const panel = ui.panel && panels[ui.panel.kind](ui.panel.id)
  const was = panelShown
  panelShown = panel ? `${ui.panel.kind}:${ui.panel.id}` : null
  if (panel) {
    $('panel-title').textContent = panel.title
    swap($('panel-body'), panel.nodes)
    if (was && was !== panelShown) { $('panel-body').scrollTop = 0; motion.to('panel-body', $('panel-body'), {}, { from: { o: 0.2 }, spring: 'snap' }) }
  }
  if (Boolean(was) === Boolean(panel)) return
  slideStage(() => $('desk').classList.toggle('with-panel', Boolean(panel)))
  motion.reveal('panel', $('panel'), Boolean(panel), { x: () => $('panel').offsetWidth })
  renderShade()
}

let shaded = false
function renderShade() {
  const wanted = navOpen() || (overlay.matches && Boolean(panelShown))
  if (wanted !== shaded) motion.reveal('shade', $('shade'), wanted, { fade: true })
  shaded = wanted
  $('panel-toggle').classList.toggle('is-under', navOpen())
}

// Settings come out of the entry that opens them and go back into it.
let dialog = false
let source = { x: 0, y: 0 }
function setDialog(open) {
  if (open === dialog) return
  dialog = open
  const box = $('dialog')
  const entry = [...$('nav-foot').querySelectorAll('[data-key="settings"] .desk-mark')].map((node) => node.getBoundingClientRect())[0]
  if (entry?.width && (open || !phone.matches)) source = { x: entry.left + entry.width / 2, y: entry.top + entry.height / 2 }
  closeNav()
  const aim = () => { box.style.transformOrigin = `${source.x - box.offsetLeft}px ${source.y - box.offsetTop}px`; return 0.03 }
  if (open) renderDialog()
  motion.reveal('veil', $('veil'), open, { fade: true })
  motion.reveal('dialog', box, open, { s: aim, fade: motion.reduced() })
  $('desk').inert = open
  if (open) $('dialog-close').focus({ preventScroll: true })
  else (phone.matches ? $('menu') : $('nav-foot').querySelector('[data-key="settings"]')).focus({ preventScroll: true })
}
function renderDialog() {
  $('dialog-note').textContent = settingsView.note
  swap($('dialog-body'), settingsView.draw())
}

let viewShown = null
export function render() {
  const view = views[ui.view]
  $('view').classList.toggle('hidden', !view)
  $('talk').classList.toggle('hidden', Boolean(view))
  renderNav()
  renderTop()
  renderPanel()
  if (view) { drawn = null; motion.list($('view'), $('stage'), () => swap($('view'), view.draw(), { keepText: view.keepText }), { quiet: viewShown !== ui.view, guard: true }) }
  else { renderStream(); renderComposer() }
  viewShown = ui.view
  if (dialog) renderDialog()
}

// ---- wiring ----

function closePanel() {
  ui.panel = null
  render()
  const back = [...document.querySelectorAll('[data-key]')].find((node) => node.dataset.key === opener && !node.closest('[inert]'))
  ;(back || (views[ui.view] ? $('nav').querySelector('[aria-current]') : $('input')))?.focus({ preventScroll: true })
}

$('btn-send').addEventListener('click', send)
$('jump').addEventListener('click', leap)
$('back-inbox').addEventListener('click', () => openView(ui.returnTo || 'inbox'))
$('btn-private').addEventListener('click', () => {
  if (spaceOf()?.kind !== 'direct' || !canPrivateMemory()) return
  ui.privateNext[ui.space] = !ui.privateNext[ui.space]
  renderComposer()
  $('input').focus()
})
document.addEventListener('visibilitychange', () => { if (document.hidden) away = true; else load() })
// follow stays true while the reader is at the newest message; notices and the input growing must not break it.
$('stream').addEventListener('scroll', () => {
  const before = ui.follow
  ui.follow = atBottom()
  if (ui.follow) scrollMemory.clear(ui.space)
  renderJump()
  if (ui.follow && !before) load()
  if (!ui.follow && $('stream').scrollTop < EDGE) earlier()
})
new ResizeObserver(() => { if (ui.follow) pin() }).observe($('stream'))
$('filter').addEventListener('input', (event) => { ui.filter = event.target.value.trim(); renderNav(); lookFor() })
$('dialog-close').addEventListener('click', () => setDialog(false))
$('veil').addEventListener('click', () => setDialog(false))
$('menu').addEventListener('click', () => { setNav(true); $('nav').querySelector('[aria-current]')?.focus({ preventScroll: true }) })
$('shade').addEventListener('click', () => (navOpen() ? closeNav() : closePanel()))
$('toast').addEventListener('mouseenter', () => clearTimeout(toastTimer))
$('toast').addEventListener('mouseleave', () => hideToast(2000))
// A new window width changes the layout, not a choice: the drawer is put away and nothing slides.
phone.addEventListener('change', () => { placeRail(); $('nav-column').classList.add('is-away'); $('nav-column').inert = false; placePick(); renderShade() })
overlay.addEventListener('change', renderShade)
$('input').addEventListener('input', () => { edited(); updatePicker() })
$('input').addEventListener('click', updatePicker)
$('input').addEventListener('blur', () => { picker = null; renderPicker() })
$('picker').addEventListener('mouseleave', () => markPick(-1))
$('input').addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return
  if (picker && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) {
    event.preventDefault()
    event.stopPropagation()
    const count = picker.options.length
    if (event.key === 'Escape') { picker = null; return renderPicker() }
    // With nobody marked, Enter or Tab inserts the first candidate right away.
    if (event.key === 'Enter' || event.key === 'Tab') return pick(Math.max(picker.at, 0))
    markPick(event.key === 'ArrowDown' ? (picker.at + 1) % count : (picker.at < 1 ? count : picker.at) - 1)
    $('picker').children[picker.at].scrollIntoView({ block: 'nearest' })
    return
  }
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send() }
})
window.addEventListener('mouseup', (event) => {
  if (event.button === 3 && !dialog) { event.preventDefault(); goBack() }
})
attachments = createAttachments({
  core,
  has,
  say,
  onChange: () => { renderComposer(); renderNav() },
  onStreamRedraw: () => { if (ui.view === 'space') renderStream() },
  getSpace: () => ui.space,
  isClosed: () => ui.view !== 'space' || spaceOf()?.state === 'archived',
  insertText: insertIntoInput,
  setDragHint: (text) => { dragHint = text; renderComposer() },
  getLimits: () => ui.limits,
})
voice = createVoice({
  say,
  onText: (text) => insertIntoInput(text),
  onChange: () => renderComposer(),
  getVoice: () => window.desktop?.voice,
})
views.saved = createSavedView({
  store: saved,
  read: (input) => core.readMessage(input),
  spaceOf,
  titleOf,
  openMessage,
  copyMessage,
  onRemove: (item) => {
    saved.remove(item.message_id)
    render()
    say('已取消收藏', { action: { label: '撤销', run: () => { saved.add(item); render() } } })
  },
  onChange: () => render(),
})
quickJump = createQuickJump({
  core,
  has,
  getUi: () => ui,
  nameOf,
  spaceOf,
  titleOf,
  getDraftIds: () => new Set(ui.spaces.filter((s) => spaceHasDraft(s.space_id)).map((s) => s.space_id)),
  getSavedCount: () => saved.count(),
  onOpenSpace: (id) => openSpace(id),
  onOpenView: (view) => {
    if (view === 'newRoom') ui.source = null
    if (view === 'connect') ui.rejoin = null
    openView(view)
  },
  onOpenMessage: (spaceId, messageId) => openMessage(spaceId, messageId),
  onOpenDirect: (memberId) => openDirect(memberId),
  onOpenSettings: () => setDialog(true),
  onToggleRail: () => setRail(!rail),
  isRail: () => rail,
})
quickJump.recordVisit(ui.space)
$('btn-plus').addEventListener('click', openPlusMenu)
$('btn-voice').addEventListener('click', () => voice.start())
$('input').addEventListener('paste', (event) => attachments.handlePaste(event))
attachments.bindDrop($('stage'), document.querySelector('.composer-box'))
registerPopupCloser(() => quickJump.close(true) || closeLightbox() || closeMenu(true) || voice.cancel())
function focusSearch() {
  if (dialog || $('filter').classList.contains('hidden')) return
  if (rail && !phone.matches) setRail(false)
  if (phone.matches && !navOpen()) setNav(true)
  const filter = $('filter')
  filter.focus()
  filter.select()
}
function stepSpace(delta) {
  const buttons = [...$('nav').querySelectorAll('button.desk-item--main[data-key^="s:"]')]
  if (buttons.length < 2) return
  const index = ui.view === 'space' ? buttons.findIndex((node) => node.dataset.key === 's:' + ui.space) : -1
  const next = index < 0 ? (delta > 0 ? 0 : buttons.length - 1) : (index + delta + buttons.length) % buttons.length
  openSpace(buttons[next].dataset.key.slice(2))
}
document.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return
  const ctrl = event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey
  const key = event.key.toLowerCase()
  if (ctrl && key === 'b') { event.preventDefault(); return dialog ? undefined : setRail(!rail) }
  if (ctrl && key === 'k') {
    event.preventDefault()
    if (dialog) return
    if (quickJump.isOpen()) quickJump.close(true)
    else quickJump.open(document.activeElement)
    return
  }
  if (ctrl && key === 'f') { event.preventDefault(); return focusSearch() }
  if (ctrl && event.key === ',') { if (has('getSettings')) { event.preventDefault(); setDialog(!dialog) } return }
  if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey && event.key === 'ArrowLeft') {
    if (dialog) return
    event.preventDefault()
    goBack()
    return
  }
  if (event.altKey && !event.ctrlKey && !event.shiftKey && !event.metaKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
    if (dialog || event.defaultPrevented || event.composedPath().includes($('nav'))) return
    event.preventDefault()
    stepSpace(event.key === 'ArrowDown' ? 1 : -1)
    return
  }
  if (event.key !== 'Escape') return
  if (popupCloser?.()) { event.preventDefault(); return }
  if (picker) { event.preventDefault(); picker = null; renderPicker(); $('input').focus(); return }
  if (dialog) { event.preventDefault(); setDialog(false); return }
  if (navOpen()) { event.preventDefault(); closeNav(); $('menu').focus(); return }
  const filter = $('filter')
  if (document.activeElement === filter || ui.filter || filter.value) {
    event.preventDefault()
    if (ui.filter || filter.value) {
      clearFilter()
      if (document.activeElement === filter) filter.focus()
    } else {
      filter.blur()
      ;(views[ui.view] ? $('nav').querySelector('[aria-current]') : $('input'))?.focus({ preventScroll: true })
    }
    return
  }
  // One whose work has ended meanwhile has no form any more.
  if (ui.view === 'space' && ui.amends[ui.space] && $('rows').querySelector('.desk-amend')) {
    event.preventDefault()
    const attemptId = ui.amends[ui.space].id
    delete ui.amends[ui.space]
    renderStream()
    $('stream').querySelector(`[data-amend="${CSS.escape(attemptId)}"]`)?.focus({ preventScroll: true })
    return
  }
  if (ui.view === 'space' && ui.replyTo && document.activeElement === $('input')) {
    event.preventDefault()
    ui.replyTo = null
    saveDraft()
    renderComposer()
    return
  }
  if (views[ui.view]?.onEscape?.()) { event.preventDefault(); return }
  if (ui.panel) { event.preventDefault(); closePanel(); return }
  if (ui.view === 'newRoom' || ui.view === 'connect') { event.preventDefault(); exitTransientView() }
})

core.onState((state) => { setCore(state); render(); if (state.status === 'ready') { load(); flush() } })
core.onEvent((event) => { if (event.type !== 'draining') load() })
core.onWaiting(() => load())
core.onWords?.((said) => {
  if (said.delivered) return post({ space_id: said.space_id, member_id: said.member_id, body: besideText(said) })
  // Nothing is known to have been decided, so nothing is said either.
  keep(said.space_id, said.words)
})
readDraft()
placeRail()
setCore(await core.getState() || ui.core, true)
render()
if (ui.core.status === 'ready') { load(); flush() }
