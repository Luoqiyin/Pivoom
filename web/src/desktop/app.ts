// Desktop UI over window.desktop.core, built from the approved interface plan.
// Parts the running core does not offer (has() is false) are left out entirely, never shown greyed out.
import { byText } from './schedule-model.ts'
import { LocalDraftStore, generateClientRequestId } from '../draft-store.js'
import { extractMentionedIds } from '../mentions.js'
import { $, avatar, button, el, keepMarked, swap, type Child } from './dom.ts'
import * as motion from './motion.ts'
import { MOTION } from './motion-tokens.ts'
import { Outbox } from './outbox.ts'
import { Order, pinFirst, splitPinned } from './order.ts'
import { merge, readAt } from './reading.ts'
import { openSessions, panels as panelTable, views as viewTable } from './panels.js'
import { createBrowserView } from './browser-view.ts'
import { findSettings, settingsView, warmSettings } from './settings-center.ts'
import { sortable, topIn } from './sorter.js'
import { approvalCard, questionCard, sessionCard } from './cards.js'
import { copyText, renderMarkdown, restoreMarkdownScroll, stripMarkdown } from './markdown.js'
import { closeLightbox, createAttachments } from './attach.js'
import { closeMenu, openMenu, shouldSkipContextMenu } from './menu.js'
import { hasDraft, NavStack, ScrollMemory } from './nav-state.ts'
import { createQuickJump } from './quick-jump.js'
import { SavedStore } from './saved-store.ts'
import { createSavedView } from './saved-view.js'
import { createVoice } from './voice.js'
import { icon, iconButton, inboxIconName, setIcon, type IconName } from './icons.ts'
import { fileCode, useFiles } from './files.ts'
import { enterSafeThemeMode, initTheme, isSafeThemeRequested, onThemeChange, onThemeScriptError } from './theme.ts'
import { initAvatarPacks, onAvatarPacksChange } from './avatar-packs.ts'
import { buildRowSignature } from './row-cache.ts'
import { processBody, processWhole } from './process.ts'
import { doneText, liveText, sinceText } from './process-text.ts'
import { BROWSER, NAV, PANEL, readWidth, resizer, setWidth } from './sides.ts'
import { memberHere, ACTIVE, UNSURE, attemptView, besideText, canReconnect, canInterject, canWithdrawMessage, coreText, deliveryRows, directMemoryQuery, directMemorySyncText, directPeerMember, errorText, inboxItems, indexDirectSharedMemories, interjectText, memberProblem, memberState, moveText, pausedAttempt, platformName, routeText, timeText, turnedTo } from './view.js'
import { focusMemory } from './memory.js'
import { deliveryCreditLine, workProgressLine } from './workbench-model.js'
import { oneAtATime } from './reload.ts'
import { foldLabel, foldReviews } from './fold.ts'
import { asIdea, setBenchPage } from './board-model.ts'
import type { ProcessSummary, ProcessView, TranslatorState } from '../../../shared/process.mts'
import type { AttemptId, Attempt, AttachmentLimits, CallResult, ControlInput, DesktopBridge, Discussion, ErrorCode, MemberEntry, MemberId, Message, MessageId, NativeMember, ShellState, Space, SpaceId, WaitingRequest, WorkbenchEntry } from '../../../shared/index.mts'
import type { FoldHost } from './fold.ts'
import type { OutboxItem } from './outbox.ts'
import { fillPage, list as inWords, t } from '../i18n/index.ts'
import { closeDemoPreview, joiningSummary, readyToTalk, welcome } from './first-run.ts'
import { isFreshFirstRun, shouldHideComposer } from './first-run-model.ts'

// Reminders the core posts carry a code; the page says them in the user's language.
const spoken = (list: Message[]): Message[] => list.map((m) => (m.system_event ? { ...m, body: t(m.system_event, { name: nameOf(m.mentioned_member_ids[0]) }) } : m))

type Inbox = ReturnType<typeof inboxItems>[number] & { ask?: any }
/** A page in the main column instead of a conversation. */
export interface DeskView {
  title: string
  subtitle: string
  draw(): Child[]
  opened?(): void
  refresh?(): void
  /** Something new was said or done by a member at work in that space. */
  stepped?(space: SpaceId): void
  onEscape?(): boolean
  keepText?: boolean
}
const views = viewTable as unknown as Record<string, DeskView | undefined>
const panels = panelTable as unknown as Record<string, (id: string) => { title: string; nodes: Child[] } | null>
const textBox = () => $<HTMLTextAreaElement>('input')
const kids = (node: Element) => [...node.children] as HTMLElement[]
type Timer = ReturnType<typeof setTimeout>
// Words are written only when they say something else, so a redraw does not take them down and put them back.
const putText = (node: HTMLElement, text: string) => { if (node.textContent !== text) node.textContent = text }

const desktop = (window as unknown as { desktop: DesktopBridge }).desktop
const core = desktop.core
useFiles({ desktop, say: (text) => say(text), errorText: (error) => errorText(error as string), open: (id) => { if (ui.panel?.kind !== 'file' || ui.panel.id !== id) openPanel('file', id) }, render: () => render() })
/** Someone who can be named after @: a member, everyone (ALL), or someone not in the room yet (outside). */
type Pickable = Partial<DeskMember> & Pick<MemberEntry, 'member_id' | 'display_name'> & { outside?: boolean }
fillPage()
document.title = t('chat.page.title')
const ALL: Pickable = { member_id: '*', display_name: t('chat.app.everyone') }

// Which groups of the directory someone has opened or closed; the rest are as they usually are.
const FOLDS = 'pivoom_desktop_folds_v1'
function unfolded(): Record<string, boolean> { try { return { ...JSON.parse(localStorage.getItem(FOLDS) ?? 'null') } } catch { return {} } }

/** A member as the page knows it: the names from the list, how it is doing from the space it is shown for (at). */
export type DeskMember = MemberEntry & Partial<NativeMember> & { at?: SpaceId }
export type View = 'space' | 'inbox' | 'workbench' | 'saved' | 'memory' | 'search' | 'settings' | 'newRoom' | 'newProject' | 'schedule' | 'connect' | (string & {})
export type Panel = { kind: 'member' | 'space' | 'message' | 'browser' | 'file'; id: string }
/** Where one can come back to. */
type Place = { kind: string; spaceId?: SpaceId }
export type ReturnTarget = 'saved' | 'memory' | 'workbench' | 'inbox' | { kind: 'space'; spaceId: SpaceId }
type OpenOptions = { fromHistory?: boolean; fromInbox?: boolean; fromMemory?: boolean; fromWorkbench?: boolean; fromSaved?: boolean; fromRoom?: SpaceId }
type SourceMessage = Pick<Message, 'space_id' | 'message_id' | 'author_id' | 'author_name' | 'body'>

export interface UiState {
  core: Partial<ShellState> & { status: ShellState['status'] }
  link: ShellState['status']
  human: Pick<MemberEntry, 'member_id' | 'display_name'>
  spaces: Space[]
  roster: DeskMember[]
  members: DeskMember[]
  messages: Message[]
  older: MessageId | null
  attempts: Attempt[]
  inbox: ReturnType<typeof inboxItems>
  space: SpaceId
  view: View
  panel: Panel | null
  loaded: boolean
  waiting: WaitingRequest[]
  hint: string
  replyTo: MessageId | null
  amends: Record<SpaceId, { id: string; text: string }>
  answers: Record<string, { pick: number | null; text: string }>
  follow: boolean
  open: Record<string, boolean>
  source: Message | null
  rejoin: DeskMember | null
  returnTo: ReturnTarget | null
  directShared: ReturnType<typeof indexDirectSharedMemories>
  process: ProcessSummary[]
  discussion: Discussion | null
  privateNext: Record<SpaceId, boolean>
  works: WorkbenchEntry[]
  limits?: AttachmentLimits | null
}

export const ui: UiState = {
  // core: what the shell says right now. link: the same, but a short dropout never reaches it (door, banner).
  core: { status: 'connecting' }, link: 'ready',
  human: { member_id: 'mem_jia', display_name: t('chat.app.me') },
  // older: where the next page further up starts; null when the first message is here.
  spaces: [], roster: [], members: [], messages: [], older: null, attempts: [], inbox: [],
  space: 'lobby', view: 'space', panel: null, loaded: false,
  waiting: [], hint: '', replyTo: null, amends: {}, answers: {}, follow: true, open: unfolded(), source: null, rejoin: null, returnTo: null, directShared: new Map(), process: [], discussion: null, privateNext: {}, works: [],
}
const outbox = new Outbox(window.localStorage)
const order = new Order(window.localStorage)
const saved = new SavedStore(window.localStorage)
const scrollMemory = new ScrollMemory()
const navStack = new NavStack(20)
let restoreSpot: { id: MessageId; offset: number } | null = null
let transientBack: Place | null = null
let popupCloser: (() => unknown) | null = null
export function registerPopupCloser(fn: () => unknown) { popupCloser = fn }
let requestId: string | null = null
let generation = 0
let picker: { start: number; options: Pickable[]; at: number } | null = null
let quiet = false // the next drawing catches up after a dropout and does not move
const justSent = new Set<string>()
const overlay = matchMedia('(max-width: 1179px)')
const phone = matchMedia('(max-width: 720px)')

export const has = (name: string) => typeof (core as unknown as Record<string, unknown>)[name] === 'function'
const canPrivateMemory = () => Boolean(desktop?.privateMemory)
export const spaceOf = (id = ui.space) => ui.spaces.find((entry) => entry.space_id === id)
// As the member is here; someone who is not here, as in the lobby.
export const memberOf = (id: MemberId | null | undefined): DeskMember | undefined => ui.members.find((entry) => entry.member_id === id) || ui.roster.find((entry) => entry.member_id === id)
export const nameOf = (id: MemberId | null | undefined) => (id === ui.human.member_id ? ui.human.display_name : memberOf(id)?.display_name || t('chat.app.member'))
export const titleOf = (space: Pick<Space, 'kind' | 'title'> | null | undefined) => (!space || space.kind === 'lobby' ? t('chat.app.lobby') : space.title)
const sourceCache = new Map<string, SourceMessage | { missing: true }>()
const sourceFetching = new Set<string>()
export function rememberSource(message: SourceMessage | null | undefined) {
  if (!message?.space_id || !message?.message_id) return
  sourceCache.set(`${message.space_id}:${message.message_id}`, {
    space_id: message.space_id,
    message_id: message.message_id,
    author_id: message.author_id,
    author_name: message.author_name,
    body: message.body,
  })
}
function ensureSource(source: { space_id: SpaceId; message_id: MessageId; body?: string } | null | undefined) {
  if (!source?.space_id || !source?.message_id) return null
  const key = `${source.space_id}:${source.message_id}`
  if (source.body) {
    const entry = { ...source } as SourceMessage
    sourceCache.set(key, entry)
    return entry
  }
  const cached = sourceCache.get(key)
  if (cached) return cached
  if (sourceFetching.has(key)) return null
  sourceFetching.add(key)
  const fetchSource = has('readMessage')
    ? core.readMessage({ space_id: source.space_id, message_id: source.message_id }).then((res) => (res?.ok ? spoken([res.data.message])[0] ?? null : null))
    : core.snapshot({ space_id: source.space_id }).then((snap) => (snap?.ok ? spoken(snap.data.messages).find((m) => m.message_id === source.message_id) ?? null : null))
  fetchSource.then((foundMsg) => {
    sourceCache.set(key, foundMsg ? { space_id: source.space_id, message_id: source.message_id, author_id: foundMsg.author_id, author_name: foundMsg.author_name, body: foundMsg.body } : { missing: true })
    if (ui.view === 'space' && spaceOf()?.source?.message_id === source.message_id) {
      renderTop()
      renderStream()
    }
  }).finally(() => sourceFetching.delete(key))
  return null
}
function sourceTipText(source: { space_id: SpaceId; message_id: MessageId }) {
  const cached = ensureSource(source)
  const originSpace = spaceOf(source.space_id)
  const spaceName = originSpace ? titleOf(originSpace) : t('chat.app.original_conversation')
  if (cached && !('missing' in cached)) {
    const clean = stripMarkdown(cached.body).replace(/\s+/g, ' ').trim()
    const excerpt = clean.length > 72 ? clean.slice(0, 72) + '…' : clean
    const author = cached.author_id ? nameOf(cached.author_id) : (cached.author_name || '')
    if (excerpt && author) return t('chat.app.source_tip_quote', { space: spaceName, author, excerpt })
    if (excerpt) return t('chat.app.source_tip_plain', { space: spaceName, excerpt })
  }
  return t('chat.app.source_tip', { space: spaceName })
}
function sourceBanner(space: Space | undefined) {
  if (!ui.loaded || ui.older || !space?.source) return null
  const { source } = space
  const cached = ensureSource(source)
  const originSpace = spaceOf(source.space_id)
  const label = t('chat.app.room_from', { space:originSpace ? titleOf(originSpace) : t('chat.app.original_conversation') })
  const authorLabel = cached && !('missing' in cached) ? (cached.author_id ? nameOf(cached.author_id) : (cached.author_name || '')) : ''
  const excerpt = cached && !('missing' in cached) ? stripMarkdown(cached.body) : ''
  return el('div', { className: 'desk-source-card', data: { motion: 'source:' + space.space_id } },
    el('div', { className: 'desk-source-card__head' },
      el('span', {}, label),
      iconButton('quote', t('chat.app.view_original'), () => openMessage(source.space_id, source.message_id, { fromRoom: space.space_id }))),
    excerpt ? el('p', { className: 'desk-source-card__body' }, authorLabel ? el('span', { className: 'desk-source-card__author' }, authorLabel) : null, excerpt) : null)
}
const draftsOf = (id = ui.space) => new LocalDraftStore('v2:' + id)
const drafts = () => draftsOf(ui.space)
let dragHint = ''
let attachments!: ReturnType<typeof createAttachments>
let voice!: ReturnType<typeof createVoice>
let quickJump!: ReturnType<typeof createQuickJump>
const spaceHasDraft = (id: SpaceId) => !(ui.view === 'space' && id === ui.space) && hasDraft(draftsOf(id).load(), attachments?.count(id) || 0)

function captureScroll() {
  if (ui.view !== 'space' || !ui.loaded) return
  if (ui.follow || atBottom()) { scrollMemory.clear(ui.space); return }
  const top = $('stream').scrollTop
  const row = kids($('rows')).find((node) => node.dataset.message && node.offsetTop + node.offsetHeight > top)
  if (row?.dataset.message) scrollMemory.save(ui.space, { id: row.dataset.message, offset: top - row.offsetTop })
}

// Stale-while-revalidate space snapshot cache (LRU max 16): switching back to a visited room renders on Frame 0
// with zero 「正在打开…」 flash while load() reconciles silently in the background.
type SpaceCacheEntry = {
  messages: Message[]
  older: MessageId | null
  members: DeskMember[]
  attempts: UiState['attempts']
  directShared: UiState['directShared']
  process: UiState['process']
  discussion: UiState['discussion']
}
const SPACE_CACHE_MAX = 16
const spaceCache = new Map<SpaceId, SpaceCacheEntry>()
function saveSpaceCache(id: SpaceId) {
  if (!id || !ui.loaded) return
  spaceCache.delete(id)
  spaceCache.set(id, {
    messages: ui.messages,
    older: ui.older,
    members: ui.members,
    attempts: ui.attempts,
    directShared: ui.directShared,
    process: ui.process,
    discussion: ui.discussion,
  })
  if (spaceCache.size > SPACE_CACHE_MAX) {
    const oldest = spaceCache.keys().next().value
    if (oldest !== undefined) spaceCache.delete(oldest)
  }
}

const scheduleLoad = oneAtATime(() => load())

export async function load() {
  const mine = ++generation
  const space = ui.space
  const [list, snapshot, native, lobby, waiting, inbox, workMemories, wb, process] = await Promise.all([
    core.listSpaces(), core.snapshot({ space_id: space }), core.native({ space_id: space }), space === 'lobby' ? null : core.native({ space_id: 'lobby' }), core.getWaiting(), core.listInbox(),
    has('listMemories') && spaceOf(space)?.kind === 'direct' ? core.listMemories(directMemoryQuery(space)) : null,
    has('getWorkbench') ? core.getWorkbench() : null,
    has('listProcess') ? core.listProcess({ space_id: space }) : null,
  ])
  // A newer load or a switch of space has already taken over.
  if (mine !== generation) return
  if (list.ok) {
    ui.spaces = list.data.spaces
    ui.human = list.data.members.find((member) => member.member_id === ui.human.member_id) || ui.human
    // The list carries the names; how everyone is doing comes from the lobby, where all of them are.
    const from = lobby || native
    const there: DeskMember[] = from.ok ? from.data.members : ui.roster
    ui.roster = list.data.members.filter((member) => member.member_id !== ui.human.member_id)
      .map((member) => ({ ...member, ...there.find((entry) => entry.member_id === member.member_id), at: 'lobby' }))
    void warmSettings()
    // The room we were reading was deleted while away: move back to the lobby before anything renders an error.
    if (space !== 'lobby' && !list.data.spaces.some((entry) => entry.space_id === space)) {
      evictDeletedSpace(space)
      scheduleLoad()
      return
    }
  }
  if (snapshot.ok) {
    const { space: here, next_before: before } = snapshot.data
    const messages = spoken(snapshot.data.messages)
    const known = new Set(ui.messages.map((message) => message.message_id))
    if (ui.view !== 'space' && ui.loaded && messages.some((message) => !known.has(message.message_id) && message.author_id !== ui.human.member_id)) knock()
    // Back at the newest message, a long past need not be carried along.
    const joined = merge(ui.follow && !away && ui.messages.length > LONG ? [] : ui.messages, messages)
    if (!joined.kept) ui.older = before
    Object.assign(ui, { messages: joined.messages, loaded: true, discussion: snapshot.data.discussion ?? null })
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
    if (process?.ok) takeProcess(space, process.data.items)
    ui.limits = native.data.attachment_limits || null
    ui.members = native.data.members.map((member) => {
      return { ...memberHere<DeskMember>(ui.roster.find((entry) => entry.member_id === member.member_id), member as DeskMember), at: space }
    })
  }
  attachments.recall(space, () => new Set(outbox.items.flatMap((item) => item.attachment_ids || [])))
  ui.waiting = waiting
  if (inbox.ok) ui.inbox = inboxItems(inbox.data.items, nameOf, ui.waiting)
  let shared: UiState['directShared'] = new Map()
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
  saveSpaceCache(space)
  render()
  views[ui.view]?.refresh?.()
  quiet = false
  if (target) { const id = target; target = null; jump(id) }
  tell()
}

// ---- older messages ----

const LONG = 600
const PAGES = 5 // how far back one click goes by itself: a thousand messages. Twice that for one message asked for
const loaded = (id: MessageId | null | undefined) => ui.messages.some((message) => message.message_id === id)
let target: MessageId | null = null // the message to show once its space has been loaded

let fetching: Promise<boolean> | null = null
const earlier = (draw = true) => (fetching ??= fetchEarlier(draw).finally(() => { fetching = null }))
async function fetchEarlier(draw: boolean) {
  const { space, older } = ui
  if (!older) return false
  const page = await core.snapshot({ space_id: space, before: older })
  if (!page.ok || ui.space !== space || ui.older !== older) return false
  ui.messages = [...spoken(page.data.messages), ...ui.messages]
  ui.older = page.data.next_before
  if (draw && ui.view === 'space') renderStream()
  return true
}
async function reach(id: MessageId | null | undefined, draw: boolean, pages = PAGES) {
  for (let i = 0; i < pages && id && !loaded(id); i += 1) if (!await earlier(draw)) break
  return loaded(id)
}

export function openMessage(spaceId: SpaceId, id: MessageId, options: OpenOptions = {}) {
  if (ui.space === spaceId && ui.view === 'space') {
    if (cameFrom(options)) { ui.returnTo = cameFrom(options); renderTop() }
    return jump(id)
  }
  target = id
  openSpace(spaceId, options)
}

// ---- read and unread ----

// The core keeps the place. What is read here is told to it a moment later, so scrolling makes no storm of calls.
const reached: Record<SpaceId, MessageId> = {} // the newest message of each space that has been on screen
const untold = new Map<SpaceId, MessageId>()
let telling: Timer | null = null
let away = true // another space, another page or a hidden window since the messages were last looked at
let landing: MessageId | null = null // the first message that came in meanwhile: coming back starts there
let line: MessageId | null = null // the message that "以下是未读" stands above
let caughtUp = true // nothing was left unread since the line was drawn; until then it stays where it is

const seenAt = () => readAt(ui.messages, spaceOf(), reached[ui.space])
function read(index: number) {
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
  else if (away || (!ui.follow && caughtUp)) { line = (far ? first : fresh[0]?.message_id) ?? null; caughtUp = false }
  if (fresh.length && away && ui.follow && !far && !target) landing = fresh[0]?.message_id ?? null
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
// Filled in once and left again: going back leads to where the person was.
const TRANSIENT = new Set<string>(['newRoom', 'newProject', 'schedule', 'connect'])
const PAGES_BACK = new Set<string>(['inbox', 'memory', 'workbench', 'saved', 'browser'])
function currentLocation(): Place | null {
  if (PAGES_BACK.has(ui.view)) return { kind: ui.view }
  if (ui.view === 'space') return { kind: 'space', spaceId: ui.space }
  return null
}

const cameFrom = ({ fromInbox, fromMemory, fromWorkbench, fromSaved, fromRoom }: OpenOptions): ReturnTarget | null => (fromSaved ? 'saved' : fromMemory ? 'memory' : fromWorkbench ? 'workbench' : fromInbox ? 'inbox' : fromRoom ? { kind: 'space', spaceId: fromRoom } : null)
export function openSpace(id: SpaceId, { fromHistory = false, fromInbox = false, fromMemory = false, fromWorkbench = false, fromSaved = false, fromRoom }: OpenOptions = {}) {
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
    unfoldFor(id)
    saveSpaceCache(ui.space)
    const cached = spaceCache.get(id)
    if (cached) {
      // Render cached messages on Frame 0 (zero empty-state flash); load() reconciles silently in background.
      Object.assign(ui, {
        messages: cached.messages,
        older: cached.older,
        members: cached.members,
        attempts: cached.attempts,
        loaded: true,
        panel: besideChat(),
        directShared: cached.directShared,
        process: cached.process,
        discussion: cached.discussion,
      })
    } else {
      // Who is there is known already, so a name typed at once still reaches its owner.
      const ids = spaceOf(id)?.member_ids || []
      Object.assign(ui, { messages: [], older: null, members: ui.roster.filter((member) => ids.includes(member.member_id)), attempts: [], loaded: false, panel: besideChat(), directShared: new Map(), process: [], discussion: null })
    }
    restoreSpot = null
  }
  if (switching || ui.view !== 'space') { away = true; landing = line = null }
  const sameSaved = (switching || ui.view !== 'space') && ui.loaded && !spaceOf(id)?.unread && !unread().length ? scrollMemory.get(id) : null
  if (sameSaved && loaded(sameSaved.id)) restoreSpot = sameSaved
  const returnTo = cameFrom({ fromInbox, fromMemory, fromWorkbench, fromSaved, fromRoom })
  Object.assign(ui, { view: 'space', space: id, follow: !sameSaved, hint: '', returnTo })
  quickJump?.recordVisit(id)
  closeNav()
  readDraft()
  render()
  load()
  if (!shouldHideComposer(firstRunState())) textBox().focus()
}

// The browser stays beside the chat while the user goes from one conversation to another; details of a room do not.
const besideChat = (): Panel | null => (ui.panel?.kind === 'browser' ? ui.panel : null)

// The browser fills the window or stands beside the chat, the way it was last.
const BESIDE = 'pivoom_desktop_browser_beside_v1'
let web: ReturnType<typeof createBrowserView> | null = null
const webOpen = () => ui.view === 'browser' || ui.panel?.kind === 'browser'
function showBrowser(beside: boolean) {
  localStorage.setItem(BESIDE, beside ? '1' : '0')
  if (!beside) return openView('browser')
  if (ui.view === 'browser') goBack()
  if (ui.view !== 'space') openSpace(ui.space)
  if (ui.panel?.kind !== 'browser') openPanel('browser', 'browser')
  web?.draw()
}
function closeBrowser() {
  if (ui.panel?.kind === 'browser') return closePanel()
  if (ui.view === 'browser' && !goBack()) openSpace(ui.space)
}

export function openView(view: View, { fromHistory = false } = {}) {
  if (voice?.active()) voice.cancel()
  captureScroll()
  saveDraft()
  const prev = currentLocation()
  if (TRANSIENT.has(view)) {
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
  if (dest && PAGES_BACK.has(dest.kind)) return openView(dest.kind, { fromHistory: true })
  const id = dest?.spaceId && spaceOf(dest.spaceId) ? dest.spaceId : 'lobby'
  openSpace(id, { fromHistory: true })
}

export function goBack() {
  if (TRANSIENT.has(ui.view)) { exitTransientView(); return true }
  const prev = navStack.pop((entry) => PAGES_BACK.has(entry.kind) || Boolean(entry.spaceId && spaceOf(entry.spaceId)))
  if (!prev) return false
  if (PAGES_BACK.has(prev.kind)) openView(prev.kind, { fromHistory: true })
  else if (prev.spaceId) openSpace(prev.spaceId, { fromHistory: true })
  return true
}

let opener: string | undefined | null = null
export function openPanel(kind: Panel['kind'], id: string) {
  if (!$('panel').contains(document.activeElement)) opener = (document.activeElement as HTMLElement | null)?.dataset.key
  ui.panel = ui.panel?.kind === kind && ui.panel.id === id ? null : { kind, id }
  closeNav()
  render()
  if (ui.panel) $('panel-toggle').focus({ preventScroll: true })
}

export async function openDirect(memberId: MemberId) {
  const result = await core.openDirect({ peer_id: memberId })
  if (result.ok) openSpace(result.data.space.space_id)
  else say(t('chat.app.direct_failed'))
}

export function say(text: string, { action = null, duration = 6000 }: { action?: { label: string; run: () => unknown } | null; duration?: number } = {}) {
  const toast = $('toast')
  toast.replaceChildren(...[
    el('span', { className: 'desk-toast__text' }, text),
    action ? el('button', { type: 'button', className: 'desk-toast__act', onclick: () => { dismissToast(); action.run() } }, action.label) : null,
  ].filter((node): node is HTMLElement => Boolean(node)))
  // Above the input, however tall it is now; on a full page, near the bottom edge.
  const input = (document.querySelector('.composer-box') as HTMLElement).getBoundingClientRect()
  toast.style.bottom = `${input.height ? Math.round(innerHeight - input.top + 10) : 24}px`
  if (toast.classList.contains('hidden')) motion.reveal('toast', toast, true, { y: MOTION.distance.nudge, fade: true, spring: 'settle' })
  hideToast(duration)
}
let toastTimer: Timer | undefined
function dismissToast() {
  clearTimeout(toastTimer)
  const toast = $('toast')
  if (!toast.classList.contains('hidden')) {
    motion.ghost(toast, toast.getBoundingClientRect(), document.body)
    toast.classList.add('hidden')
  }
}
function hideToast(after: number) {
  clearTimeout(toastTimer)
  toastTimer = setTimeout(dismissToast, after)
}

// Removes local traces of a deleted room and steps out of it before the next load asks for it.
function evictDeletedSpace(spaceId: SpaceId) {
  if (!spaceId || spaceId === 'lobby') return
  draftsOf(spaceId).clear()
  spaceCache.delete(spaceId)
  scrollMemory.clear(spaceId)
  untold.delete(spaceId)
  for (const key of [...sourceCache.keys()]) if (key.startsWith(`${spaceId}:`)) sourceCache.delete(key)
  for (const entry of [...outbox.items]) if (entry.space_id === spaceId) outbox.remove(entry.client_request_id)
  if (renaming?.id === spaceId) {
    renaming = null
    const active = document.activeElement as HTMLElement | null
    if (active && $('nav').contains(active)) active.blur()
  }
  if (ui.panel?.kind === 'space' && ui.panel.id === spaceId) ui.panel = null
  if (ui.returnTo && typeof ui.returnTo === 'object' && ui.returnTo.spaceId === spaceId) ui.returnTo = null
  ui.spaces = ui.spaces.filter((entry) => entry.space_id !== spaceId)
  if (ui.space === spaceId) {
    Object.assign(ui, { space: 'lobby', messages: [], older: null, members: ui.roster, attempts: [], loaded: false, directShared: new Map(), process: [], discussion: null, replyTo: null, follow: true, hint: '' })
    landing = line = restoreSpot = null
    away = true
    readDraft()
    render()
  }
}

// Runs one core call, reports a refusal in words, and reloads.
type ActInput = { space_id?: SpaceId; member_id?: MemberId; action?: string; pinned?: boolean; quiet?: boolean; paused?: boolean; visibility?: 'all' | 'members'; [key: string]: unknown }
export async function act(name: string, input: ActInput): Promise<CallResult<unknown> | { ok: false; error: string }> {
  const roomTitle = name === 'updateSpace' || name === 'deleteRoom' ? titleOf(spaceOf(input.space_id)) : ''
  const targetName = name === 'updateSpace' && input.member_id ? nameOf(input.member_id) : ''
  const edit = name === 'updateSpace' && !input.action
  const run = (core as unknown as Record<string, (input: unknown) => Promise<CallResult<unknown> | { ok: false; error: string }>>)[name]!
  const call = (revision: number | undefined) => run(edit ? { ...input, revision } : input)
  let result = await call(spaceOf(input.space_id)?.revision)
  // Anything said in a room changes its revision as well: read it again and ask once more.
  if (edit && !result.ok && result.error === 'revision_conflict') {
    const list = await core.listSpaces()
    if (list.ok) result = await call(list.data.spaces.find((space) => space.space_id === input.space_id)?.revision)
  }
  if (name === 'deleteRoom') {
    if (!result.ok) {
      if (result.error !== 'cancelled') say(errorText(result.error))
      return result
    }
    if (input.space_id) evictDeletedSpace(input.space_id)
    say(t('chat.app.room_deleted', { room: roomTitle }))
    await load()
    return result
  }
  if (name === 'setRoomVisibility') {
    if (!result.ok) {
      if (result.error !== 'cancelled') say(errorText(result.error))
      return result
    }
    await load()
    if (input.space_id) {
      unfoldFor(input.space_id)
      renderNav()
    }
    say(t(input.visibility === 'members' ? 'chat.app.room_visibility_members' : 'chat.app.room_visibility_all'))
    return result
  }
  // Newly pinned room moves to the first slot of the pinned band.
  const pinned = input.space_id
  const list = name === 'updateSpace' && input.pinned && result?.ok !== false && pinned && ['rooms', 'inner'].find((each) => shown[each]?.includes(pinned))
  if (list && pinned) pinFirst(order, list, shown[list] ?? [], pinned)
  if (!result.ok && result.error !== 'cancelled') say(errorText(result.error))
  else if (name === 'updateSpace' && input.action === 'archive' && result?.ok !== false) {
    say(t('chat.app.room_archived', { room:roomTitle }), { duration: 5000, action: { label: t('chat.app.undo'), run: () => act('updateSpace', { space_id: input.space_id, action: 'reopen' }) } })
  } else if (name === 'updateSpace' && input.action === 'leave' && input.member_id && result?.ok !== false) {
    say(t('chat.app.member_removed', { name:targetName, room:roomTitle }), { duration: 5000, action: { label: t('chat.app.undo'), run: () => act('updateSpace', { space_id: input.space_id, action: 'invite', member_id: input.member_id }) } })
  }
  await load()
  return result
}

const navOpen = () => phone.matches && !$('nav-column').classList.contains('is-away') && !$('nav-column').inert
function setNav(open: boolean) {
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
  textBox().value = draft?.text || ''
  requestId = draft?.pendingClientRequestId || null
  ui.replyTo = draft?.replyTo?.message_id || null
}
function saveDraft() {
  drafts().save({ text: textBox().value, pendingClientRequestId: requestId, replyTo: ui.replyTo ? { message_id: ui.replyTo } : null })
}

// Whoever sees what is said here. One the user has not let in yet is listed, and told nothing.
const letIn = () => ui.members.filter((member) => !member.closed_here)
// In a room, someone who is not in it can be named too: the core asks them in and shows them nothing until they join.
const outsiders = () => (spaceOf()?.kind === 'room' && spaceOf()?.state !== 'archived' ? ui.roster.filter((member) => !ui.members.some((entry) => entry.member_id === member.member_id)) : [])
function mentioned(): Pickable[] {
  const outside = outsiders()
  const inside = letIn()
  const ids = extractMentionedIds(textBox().value, [...inside, ...outside, ...(inside.length > 1 ? [ALL] : [])])
  return [...(ids.includes(ALL.member_id) ? inside : inside.filter((member) => ids.includes(member.member_id))), ...outside.filter((member) => ids.includes(member.member_id)).map((member) => ({ ...member, outside: true }))]
}

function send() {
  const body = textBox().value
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
  textBox().value = ''
  requestId = null
  Object.assign(ui, { replyTo: null, follow: true })
  landing = line = restoreSpot = null
  scrollMemory.clear(ui.space)
  drafts().clear()
  render()
  flush()
}

/** Closes Settings and prefills the composer so the user can ask a member to author a custom theme. */
export function askMemberToStyleTheme(promptText: string) {
  setDialog(false)
  if (ui.view !== 'space') openSpace(ui.space || 'lobby')
  const input = textBox()
  input.value = promptText
  edited()
  input.focus()
  const hole = promptText.indexOf('____')
  if (hole >= 0) input.setSelectionRange(hole, hole + 4)
}

function insertIntoInput(text: string) {
  const input = textBox()
  const start = input.selectionStart ?? input.value.length
  const end = input.selectionEnd ?? input.value.length
  const before = input.value.slice(0, start)
  const sep = before && !/\s$/.test(before) ? ' ' : ''
  input.setRangeText(sep + text, start, end, 'end')
  edited()
  input.focus()
}

function insertAtMention() {
  const input = textBox()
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
  const trigger = $<HTMLButtonElement>('btn-plus')
  openMenu({
    anchor: trigger,
    opener: trigger,
    label: t('chat.app.more_input'),
    items: [
      has('addAttachment') ? { label: t('chat.app.image_or_file'), action: () => attachments.pickFiles() } : null,
      { label: t('chat.app.mention'), action: () => insertAtMention() },
    ],
  })
}

let retry: Timer | undefined
async function flush() {
  clearTimeout(retry)
  if (!outbox.items.length || ui.core.status !== 'ready') return
  const clear = await outbox.flush((item) => core.postMessage(item), (code) => UNSURE.has(code) || code === 'core_unavailable')
  if (clear === false) retry = setTimeout(flush, 4000)
  await load()
}

export async function control(attemptId: AttemptId, action: string, text?: string) {
  const result = await core.control({ attempt_id: attemptId, action, ...(text ? { text } : {}) } as ControlInput)
  if (!result.ok) say(errorText(result.error))
  else if (result.data.state === 'not_delivered') say(t('chat.app.not_delivered'))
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
  const input = textBox()
  const before = input.value.slice(0, input.selectionStart)
  const typed = before.match(/@([^@\s]{0,20})$/)?.[1]
  const inside = letIn()
  const pool = [...inside, ...(inside.length > 1 && spaceOf()?.kind !== 'direct' ? [ALL] : []), ...outsiders().map((member) => ({ ...member, outside: true }))]
  const options = typed === undefined ? [] : pool.filter((member) => member.display_name.toLowerCase().startsWith(typed.toLowerCase()))
  // A finished name needs no list any more.
  const done = options.length === 1 && options[0]?.display_name === typed
  const was = picker?.options[picker.at]
  picker = typed !== undefined && options.length && !done ? { start: before.length - typed.length, options, at: was ? options.indexOf(was) : -1 } : null
  renderPicker()
}

function renderPicker() {
  $('picker').classList.toggle('hidden', !picker)
  textBox().setAttribute('aria-expanded', String(Boolean(picker)))
  if (!picker) return textBox().removeAttribute('aria-activedescendant')
  const { options, at } = picker
  $('picker').replaceChildren(...options.map((member, index) => el('li', {
    id: 'pick-' + index, role: 'option', className: 'desk-picker__item',
    onmousemove: () => markPick(index),
    onmousedown: (event) => { event.preventDefault(); pick(index) },
  }, avatar(member), el('span', { className: 'desk-item__name' }, member.display_name), member === ALL ? null : el('span', { className: 'desk-item__state' }, member.outside ? t('chat.app.outside') : stateHere(member)))))
  markPick(at)
}

// Nobody is marked (-1) until the pointer or an arrow key gets there.
function markPick(index: number) {
  if (!picker) return
  picker.at = index
  ;[...$('picker').children].forEach((node, i) => node.setAttribute('aria-selected', String(i === index)))
  if (index < 0) return textBox().removeAttribute('aria-activedescendant')
  textBox().setAttribute('aria-activedescendant', 'pick-' + index)
}

function pick(index: number) {
  const input = textBox()
  const chosen = picker?.options[index]
  if (!picker || !chosen) return
  input.setRangeText(chosen.display_name + ' ', picker.start, input.selectionStart, 'end')
  picker = null
  renderPicker()
  edited()
}

// ---- drawing ----

// Measured on the content's own height: a running motion stretches scrollHeight.
const newest = () => Math.max(0, $('rows').offsetHeight - $('stream').clientHeight)
// What a theme's floating bars cover of the stream, above and below.
const covered = () => {
  const style = getComputedStyle($('stream'))
  return { top: parseFloat(style.scrollPaddingTop) || 0, foot: parseFloat(style.scrollPaddingBottom) || 0 }
}
const atBottom = () => newest() - $('stream').scrollTop < 48
// The browser keeps the scroll on whole device pixels (at 150%, thirds of a pixel). While rows rise, their motion makes
// the page taller, so a scroll rounded up past the real bottom would be pulled down a device pixel when the motion
// ends, and every row would drop. Rounded down, it is still the bottom when the motion is over.
const scrollStream = (y: number) => {
  const stream = $('stream')
  const px = window.devicePixelRatio || 1
  const at = Math.floor(y * px + 0.001) / px
  if (Math.abs(stream.scrollTop - at) > 0.01) stream.scrollTop = at
}
let held = 0 // where the end was when the stream was last seen there
// Before anything was said the page is read from its top, not from its end.
const nothingYet = () => !ui.messages.length && Boolean($('rows').querySelector('.desk-empty'))
const pin = () => { scrollStream(nothingYet() ? 0 : newest()); held = $('stream').scrollTop }

// While the column changes its width every line wraps anew. What the reader is looking at stays where it is: the newest
// message at the end, or else the row at the top of the view, at the same place within it. The mark is kept until the
// reader scrolls, so opening and closing a side many times comes back to exactly the same place.
let place = null as { id: string; line: number; part: number; at: number } | null
let steady = false
function takeMark() {
  const stream = $('stream')
  if (steady || ui.follow || (place && Math.abs(stream.scrollTop - place.at) < 1.5)) return
  const line = stream.getBoundingClientRect().top + covered().top
  const row = kids($('rows')).find((entry) => entry.dataset.motion && entry.getBoundingClientRect().bottom > line + 8)
  const box = row?.getBoundingClientRect()
  place = row && box ? { id: String(row.dataset.motion), line: Math.max(0, box.top - line), part: Math.max(0, line - box.top) / (box.height || 1), at: stream.scrollTop } : null
}
function keepPlace() {
  if (ui.follow) return pin()
  const row = place && $('rows').querySelector<HTMLElement>(`[data-motion="${CSS.escape(place.id)}"]`)
  if (!place || !row) return
  scrollStream(row.offsetTop + place.part * row.offsetHeight - place.line - covered().top)
  place.at = $('stream').scrollTop
}
const mark = (text: Child) => el('span', { className: 'desk-mark', 'aria-hidden': 'true' }, text)
// A room's sign (a door, solid when pinned), and the first character tile for icon-only rail mode.
function roomMark(space: Space) {
  const tile = avatar({ member_id: space.space_id, display_name: titleOf(space) })
  tile.classList.add('desk-tile')
  if (space.pinned) {
    tile.classList.add('desk-tile--pinned')
    tile.append(el('span', { className: 'desk-tile__pin', 'aria-hidden': 'true' }, icon('pinTop', 8)))
  }
  const sign = el('span', { className: 'desk-mark desk-sign' + (space.pinned ? ' desk-sign--pin' : ''), 'aria-hidden': 'true' }, icon(space.pinned ? 'roomPinned' : 'room'))
  return [sign, tile]
}

interface ItemProps {
  label: string; key: string; lead?: Child; draft?: boolean; state?: string; badge?: number; dot?: boolean; current?: boolean; main?: boolean; pinned?: boolean
  onclick?: (event: MouseEvent) => unknown; ondblclick?: (event: MouseEvent) => unknown; oncontextmenu?: (event: MouseEvent) => unknown
}
function item({ label, lead, draft, state, badge, dot, current, onclick, ondblclick, oncontextmenu, key, main, pinned }: ItemProps) {
  return el('li', {}, el('button', { type: 'button', className: 'desk-item' + (badge ? ' desk-item--strong' : '') + (main ? ' desk-item--main' : '') + (pinned ? ' desk-item--pinned' : ''), onclick, ondblclick, oncontextmenu, data: { key }, title: rail ? [label, draft ? t('chat.app.draft') : '', state].filter(Boolean).join(' · ') : '', 'aria-current': current ? 'true' : null },
    lead,
    el('span', { className: 'desk-item__name' }, label),
    draft ? el('span', { className: 'desk-draft-tag' }, t('chat.app.draft')) : null,
    state ? el('span', { className: 'desk-item__state' }, state) : null,
    dot ? el('span', { className: 'desk-dot', role: 'img', 'aria-label': t('chat.app.new_activity') }) : null,
    // One place at the end of the row: news comes first, and the pinned mark only shows when there is none.
    pinned && !badge && !dot ? el('span', { className: 'desk-pin-top', role: 'img', 'aria-label': t('chat.app.pinned'), title: t('chat.app.pinned') }, icon('pinTop', 12)) : null,
    badge || dot ? el('span', { className: 'desk-alert' + (badge ? '' : ' desk-alert--quiet'), 'aria-hidden': 'true' }) : null,
    badge ? el('span', { className: 'desk-badge', data: { motion: 'badge:' + key }, 'aria-label': t('chat.app.unread_count', { count:badge }) }, String(badge)) : null))
}

let renaming: { id: SpaceId; value: string } | null = null

function cancelInlineRename() {
  if (!renaming) return
  const id = renaming.id
  renaming = null
  const active = document.activeElement as HTMLElement | null
  if (active && $('nav').contains(active)) active.blur()
  renderNav()
  $('nav').querySelector<HTMLElement>(`[data-key="s:${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
}

// Leaving the field saves too, and the user is already somewhere else by then: focus stays where they put it.
async function commitInlineRename({ left = false } = {}) {
  if (!renaming) return
  const { id, value } = renaming
  const title = value.trim()
  const prev = spaceOf(id)?.title || ''
  renaming = null
  const active = document.activeElement as HTMLElement | null
  if (active && $('nav').contains(active)) active.blur()
  renderNav()
  if (title && title !== prev) await act('updateSpace', { space_id: id, title })
  if (left || (document.activeElement && document.activeElement !== document.body)) return
  $('nav').querySelector<HTMLElement>(`[data-key="s:${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
}

function renameItem(space: Space, lead: Child) {
  const input = el('input', {
    type: 'text',
    className: 'desk-rename__input',
    value: renaming?.value ?? space.title,
    maxLength: 40,
    'aria-label': t('panels.room_name'),
    data: { renameInput: space.space_id },
    oninput: (event) => { if (renaming && renaming.id === space.space_id) renaming.value = (event.target as HTMLInputElement).value },
    onkeydown: (event) => {
      if (event.isComposing || event.keyCode === 229) return
      if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); void commitInlineRename() }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancelInlineRename() }
    },
    onblur: () => { void commitInlineRename({ left: true }) },
  })
  const keep = (event: MouseEvent) => event.preventDefault()
  return el('li', {}, el('div', { className: 'desk-rename', data: { key: 'rename:' + space.space_id } },
    lead,
    input,
    iconButton('check', t('chat.app.rename.save'), () => { void commitInlineRename() }, 'desk-icon', { onmousedown: keep, data: { key: 'rename-save' } }),
    iconButton('close', t('chat.app.rename.cancel'), () => cancelInlineRename(), 'desk-icon', { onmousedown: keep, data: { key: 'rename-cancel' } })))
}

const spaceItem = (space: Space, lead: Child) => (renaming && renaming.id === space.space_id
  ? renameItem(space, lead)
  : item({ main: true, label: titleOf(space), lead, draft: spaceHasDraft(space.space_id), state: space.state === 'paused' ? t('chat.app.paused') : '', badge: space.unread, dot: !space.quiet && space.activity, current: ui.view === 'space' && space.space_id === ui.space, pinned: space.kind !== 'lobby' && Boolean(space.pinned), key: 's:' + space.space_id, onclick: () => openSpace(space.space_id), oncontextmenu: (event) => openSpaceMenu(space, event) }))

let memberClickTimer: Timer | null = null
function onMemberClick(memberId: MemberId, event: MouseEvent) {
  if (event.detail > 1) { clearTimeout(memberClickTimer ?? undefined); memberClickTimer = null; return }
  if (event.detail === 0) return openPanel('member', memberId)
  clearTimeout(memberClickTimer ?? undefined)
  memberClickTimer = setTimeout(() => { memberClickTimer = null; openPanel('member', memberId) }, 210)
}
function onMemberDblClick(memberId: MemberId) {
  clearTimeout(memberClickTimer ?? undefined)
  memberClickTimer = null
  openDirect(memberId)
}

async function markSpaceRead(space: Space) {
  let lastId = space.space_id === ui.space && ui.messages.length ? ui.messages.at(-1)?.message_id ?? null : null
  if (!lastId) {
    const snap = await core.snapshot({ space_id: space.space_id })
    if (snap.ok && snap.data.messages.length) lastId = snap.data.messages.at(-1)?.message_id ?? null
  }
  if (!lastId) return
  await core.markRead({ space_id: space.space_id, message_id: lastId })
  await load()
}

function openSpaceRename(spaceId: SpaceId) {
  const space = spaceOf(spaceId)
  if (!space || space.kind !== 'room' || space.state === 'archived') return
  // In collapsed icon-only rail mode there is no room for an inline input; open that room's panel instead.
  if (rail && !phone.matches) {
    if (ui.view !== 'space' || ui.space !== spaceId) openSpace(spaceId)
    ui.panel = { kind: 'space', id: spaceId }
    render()
    const field = $('panel-body').querySelector<HTMLInputElement>('input.desk-field[maxlength="40"]')
    if (field) { field.focus(); field.select() }
    return
  }
  unfoldFor(spaceId)
  renaming = { id: spaceId, value: space.title }
  renderNav()
  const field = $('nav').querySelector<HTMLInputElement>('[data-rename-input]')
  if (field) { field.focus(); field.select() }
}

function openSpaceDetails(spaceId: SpaceId) {
  if (ui.view !== 'space' || ui.space !== spaceId) openSpace(spaceId)
  openPanel('space', spaceId)
}

function openSpaceMenu(space: Space, event: MouseEvent) {
  if (shouldSkipContextMenu(event)) return
  event.preventDefault()
  const opener = event.currentTarget
  if (space.kind === 'lobby') {
    return openMenu({ x: event.clientX, y: event.clientY, opener, label: t('chat.app.menu.lobby'), items: [
      { label: t('chat.app.menu.lobby_details'), action: () => openSpaceDetails(space.space_id) },
    ] })
  }
  if (space.kind === 'direct') {
    const peerId = space.member_ids?.[0]
    return openMenu({ x: event.clientX, y: event.clientY, opener, label: t('chat.app.menu.direct'), items: [
      peerId ? { label: t('chat.app.menu.peer'), action: () => openPanel('member', peerId) } : null,
      space.unread > 0 ? '---' : null,
      space.unread > 0 ? { label: t('chat.app.menu.mark_read'), action: () => markSpaceRead(space) } : null,
    ] })
  }
  if (space.state === 'archived') {
    return openMenu({ x: event.clientX, y: event.clientY, opener, label: t('chat.app.menu.archived'), items: [
      { label: t('chat.app.menu.reopen'), action: () => act('updateSpace', { space_id: space.space_id, action: 'reopen' }) },
      { label: t('chat.app.menu.room_details'), action: () => openSpaceDetails(space.space_id) },
      has('deleteRoom') ? '---' : null,
      has('deleteRoom') ? { label: t('chat.app.menu.delete_room'), danger: true, action: () => act('deleteRoom', { space_id: space.space_id }) } : null,
    ] })
  }
  openMenu({ x: event.clientX, y: event.clientY, opener, label: t('chat.app.menu.room'), items: [
    { label: t(space.pinned ? 'chat.app.menu.unpin' : 'chat.app.menu.pin'), action: () => act('updateSpace', { space_id: space.space_id, pinned: !space.pinned }) },
    { label: t('chat.app.menu.rename'), action: () => openSpaceRename(space.space_id) },
    { label: t(space.quiet ? 'chat.app.menu.unmute' : 'chat.app.menu.mute'), action: () => act('updateSpace', { space_id: space.space_id, quiet: !space.quiet }) },
    '---',
    { label: t(space.state === 'paused' ? 'chat.app.menu.resume_room' : 'chat.app.menu.pause_room'), action: () => act('updateSpace', { space_id: space.space_id, action: space.state === 'paused' ? 'resume' : 'pause' }) },
    { label: t('chat.app.menu.room_members'), action: () => openSpaceDetails(space.space_id) },
    '---',
    { label: t('chat.app.menu.archive'), action: () => act('updateSpace', { space_id: space.space_id, action: 'archive' }) },
    has('deleteRoom') ? { label: t('chat.app.menu.delete_room'), danger: true, action: () => act('deleteRoom', { space_id: space.space_id }) } : null,
  ] })
}

function openMemberMenu(member: DeskMember, event: MouseEvent) {
  if (shouldSkipContextMenu(event)) return
  event.preventDefault()
  const canPause = has('updateMember') && ['ready', 'busy', 'paused'].includes(member.state ?? '')
  openMenu({ x: event.clientX, y: event.clientY, opener: event.currentTarget, label: t('chat.app.menu.member'), items: [
    { label: t('chat.app.menu.direct_start'), action: () => openDirect(member.member_id) },
    { label: t('chat.app.menu.member_details'), action: () => openPanel('member', member.member_id) },
    has('reconnectMember') && canReconnect(member) ? { label: t('chat.app.menu.reconnect'), action: () => reconnect(member) } : null,
    canPause ? '---' : null,
    canPause ? { label: t(member.state === 'paused' ? 'chat.app.menu.resume_member' : 'chat.app.menu.pause_member'), action: () => act('updateMember', { member_id: member.member_id, paused: member.state !== 'paused' }) } : null,
    has('disconnectMember') && member.binding ? '---' : null,
    has('disconnectMember') && member.binding ? { label: t('chat.app.menu.disconnect'), danger: true, action: () => act('disconnectMember', { member_id: member.member_id }) } : null,
  ] })
}

function toggleSaved(message: Message) {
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
  say(added ? t('chat.app.saved_added') : t('chat.app.saved_removed'), {
    action: added
      ? { label: t('chat.app.go_saved'), run: () => openView('saved') }
      : { label: t('chat.app.undo'), run: () => { saved.add({ message_id: message.message_id, space_id: message.space_id || ui.space, space_title: space ? titleOf(space) : '', author_id: message.author_id, author_name: nameOf(message.author_id), created_at: message.created_at }); render() } },
  })
}

function openMessageMenu(message: Message, event: MouseEvent) {
  if (shouldSkipContextMenu(event)) return
  event.preventDefault()
  const mine = message.author_id === ui.human.member_id
  const closed = spaceOf()?.state === 'archived'
  const peer = !mine && memberOf(message.author_id)
  const withdrawable = !closed && has('withdrawMessage') && canWithdrawMessage(message, ui.human.member_id)
  const pressable = !closed && has('interjectMessage') && canInterject(message, ui.members, ui.attempts, ui.human.member_id)
  const isSaved = saved.has(message.message_id)
  openMenu({ x: event.clientX, y: event.clientY, opener: event.currentTarget, label: t('chat.app.menu.message'), items: [
    String(message.body || '').trim() ? { label: t('chat.app.copy_all'), action: () => copyMessage(message.body) } : null,
    { label: t(isSaved ? 'chat.app.unstar' : 'chat.app.star'), action: () => toggleSaved(message) },
    closed ? null : { label: t('chat.app.quote'), action: () => { ui.replyTo = message.message_id; saveDraft(); renderComposer(); textBox().focus() } },
    has('controlBoard') && String(message.body || '').trim() ? { label: t('board.idea.from_message'), action: () => keepIdea(message) } : null,
    { label: t('chat.app.room_from_message'), action: () => { ui.source = message; openView('newRoom') } },
    '---',
    { label: t('chat.app.basis'), action: () => openPanel('message', message.message_id) },
    peer ? { label: t('chat.app.direct_with', { name:peer.display_name }), action: () => openDirect(peer.member_id) } : null,
    pressable || withdrawable ? '---' : null,
    pressable ? { label: t('chat.app.interject'), action: () => interject(message) } : null,
    withdrawable ? { label: t('chat.app.withdraw_return'), action: () => withdraw(message) } : null,
  ] })
}

/** Kept with the message it came from. Words marked in it are taken instead of the whole. */
async function keepIdea(message: Message) {
  const marked = String(getSelection() ?? '').trim()
  const text = asIdea(marked && message.body.includes(marked) ? marked : message.body)
  const result = await core.controlBoard({ action: 'idea', client_request_id: generateClientRequestId(), text, space_id: message.space_id || ui.space, message_id: message.message_id })
  if (!result.ok) return say(errorText(result.error))
  say(t(result.data.merged ? 'board.idea.merged' : 'board.idea.saved'), { action: { label: t('board.idea.see'), run: () => { setBenchPage('ideas'); openView('workbench') } } })
}

async function interject(message: Message) {
  if (!has('interjectMessage')) return
  const result = await core.interjectMessage({ space_id: ui.space, message_id: message.message_id })
  say(result.ok ? interjectText(result.data.results, nameOf) : errorText(result.error), { duration: 7000 })
  await load()
}

async function withdraw(message: Message) {
  if (!has('withdrawMessage')) return
  const space_id = ui.space
  const result = await core.withdrawMessage({ space_id, message_id: message.message_id })
  if (result.ok) {
    giveBack({ ...message, space_id })
    say(t('chat.app.withdrawn'), { duration: 4000 })
  } else say(errorText(result.error))
  await load()
}

// Words, quote and files of a message that did not go out, or was taken back, return to the input of their space.
type Returned = { space_id: SpaceId; body: string; attachments?: unknown; reply_to_message_id?: MessageId | null; error?: ErrorCode | null }
function giveBack({ space_id, body, attachments: files, reply_to_message_id: reply, error }: Returned) {
  if (error !== 'attachment_missing') attachments.restore(space_id, files)
  if (space_id !== ui.space) {
    const draft = draftsOf(space_id).load()
    draftsOf(space_id).save({ text: [body, draft?.text].filter(Boolean).join('\n'), replyTo: draft?.replyTo || reply })
    return renderNav()
  }
  textBox().value = [body, textBox().value].filter(Boolean).join('\n')
  ui.replyTo ||= reply || null
  edited()
  textBox().focus()
}

// The heading of a group opens and closes it. Closed, it says when something new is inside.
// Each group leads with its own icon, on the same line as the icons of the entries; folded to a strip, only the icon
// stays, and says on hover what it is.
function section(key: string, title: string, glyph: IconName, rows: HTMLElement[], { action, closed = false, empty }: { action?: Child; closed?: boolean; empty?: Child } = {}): Child[] {
  if (!rows.length && !action) return []
  const open = ui.open[key] ?? !closed
  const news = !open && rows.some((row) => row.querySelector('.desk-alert'))
  return [
    el('div', { className: 'desk-nav__head' },
      el('h2', { className: 'desk-nav__title' }, el('button', { type: 'button', className: 'desk-fold', title: `${title}（${rows.length}）`, 'aria-expanded': String(open), data: { key: 'f:' + key }, onclick: () => setFold(key, !open) },
        mark(icon(glyph, 14)),
        el('span', { className: 'desk-fold__name' }, title),
        news ? el('span', { className: 'desk-alert', 'aria-hidden': 'true' }) : null,
        el('span', { className: 'desk-fold__more' }, String(rows.length), el('span', { className: 'desk-fold__arrow', 'aria-hidden': 'true' }, '▾')),
    news ? el('span', { className: 'desk-dot', role: 'img', 'aria-label': t('chat.app.new_activity') }) : null)),
      action),
    open ? el('ul', { className: 'desk-list', data: { motion: 'fold:' + key } }, rows) : null,
    open && !rows.length ? empty : null,
  ]
}
// A space opened from elsewhere has to be seen in the list, so the group it is in unfolds.
function unfoldFor(id: SpaceId) {
  const space = spaceOf(id)
  const key = !space || space.kind === 'lobby' ? null : space.kind === 'direct' ? 'direct' : space.state === 'archived' ? 'archived' : space.visibility === 'members' ? 'inner' : 'rooms'
  if (!key || (ui.open[key] ?? (key !== 'inner' && key !== 'archived'))) return
  ui.open[key] = true
  localStorage.setItem(FOLDS, JSON.stringify(ui.open))
}
function setFold(key: string, open: boolean) {
  const list = () => $('nav').querySelector<HTMLElement>(`[data-motion="fold:${key}"]`)
  const old = list()
  const box = old?.getBoundingClientRect()
  sorter.glide(() => {
    ui.open[key] = open
    localStorage.setItem(FOLDS, JSON.stringify(ui.open))
    renderNav()
  })
  const opened = list()
  if (open && opened) motion.to('fold:' + key, opened, {}, { from: { y: -MOTION.distance.nudge, o: 0 } })
  else if (old) motion.ghost(old, box, $('nav'), -MOTION.distance.nudge)
}

// The block under the chosen entry. It slides only when someone chose another one; when the list itself changes it
// is simply there.
let picked: { key: string | undefined; top: number } | null = null
function renderPick() {
  const node = $('nav').querySelector<HTMLElement>('.desk-item--main[aria-current="true"]')
  const now = node && { key: node.dataset.key, top: topIn($('nav'), node) }
  $('pick').classList.toggle('hidden', !node)
  if (now && node) Object.assign($('pick').style, { top: now.top + 'px', height: node.offsetHeight + 'px' })
  if (now && picked && now.key !== picked.key) motion.to('pick', $('pick'), {}, { shift: { y: picked.top - now.top }, spring: 'snap' })
  else if (now?.top !== picked?.top) motion.stop('pick')
  picked = now
}
function placePick() { picked = null; motion.stop('pick'); renderPick() }

// A group of the directory that can be dragged as a whole, and whose entries can be dragged within it.
// Each entry may specify its own sort band (e.g. rooms:pinned vs rooms) so pinned rooms only swap with pinned rooms.
type Entry = [id: string, node: HTMLElement, band?: string]
const shown: Record<string, string[]> = {}
function group(name: string, nodes: Child[], entries: Entry[]) {
  shown[name] = entries.map(([id]) => id)
  for (const [id, node, band] of entries) {
    const sortKey = band || name
    Object.assign(node.dataset, { sort: sortKey, id, motion: `order:${name}:${id}` })
  }
  return el('div', { className: 'desk-group', data: { sort: 'groups', id: name, motion: 'order:groups:' + name } }, nodes)
}
const sorter = sortable($('nav'), {
  enabled: () => !renaming,
  commit: (sortKey: string, ids: string[]) => {
    const base = sortKey.replace(/:pinned$/, '')
    order.set(base, shown[base] ?? [], ids)
    renderNav()
  },
})

function firstRunState() {
  return {
    loaded: ui.loaded,
    rosterCount: ui.roster.length,
    spaceCount: ui.spaces.length,
    messageCount: ui.messages.length,
    inboxCount: ui.inbox.length,
    workCount: ui.works.length,
    savedCount: saved.count(),
    view: ui.view,
    spaceId: ui.space,
  }
}

let badges: Set<string | undefined> | null = null
/** How a member is doing in the space on screen. At work in another place it says where, for that is why it does not answer here. */
export function stateHere(member: Partial<DeskMember>) {
  const here: Partial<DeskMember> = ui.members.find((entry) => entry.member_id === member.member_id) || member
  return here.state ? memberState(here, here.working_in ? spaceOf(here.working_in) : null) : ''
}

function renderNav() {
  // What happens meanwhile is drawn when the dragged entry has been let go, or after an inline rename finishes.
  if (sorter.busy()) return
  if (renaming && $('nav').contains(document.activeElement) && (document.activeElement as HTMLElement).hasAttribute('data-rename-input')) return
  const fresh = isFreshFirstRun(firstRunState())
  const rooms = ui.spaces.filter((space) => space.kind === 'room')
  const open = rooms.filter((space) => space.state !== 'archived')
  const people = order.sort('members', ui.roster, (member) => member.member_id)
  // Pinned rooms always stay above unpinned ones, and each band drags only within itself.
  const arrangedRooms = (name: string, spaces: Space[]): Entry[] => {
    const { pinned, rest } = splitPinned(order, name, spaces, (space) => space.space_id, (space) => Boolean(space.pinned))
    return [
      ...pinned.map((space): Entry => [space.space_id, spaceItem(space, roomMark(space)), `${name}:pinned`]),
      ...rest.map((space): Entry => [space.space_id, spaceItem(space, roomMark(space)), name]),
    ]
  }
  const arranged = (name: string, spaces: Space[], lead: (space: Space) => Child) => order.sort(name, spaces, (space) => space.space_id)
    .map((space): Entry => [space.space_id, spaceItem(space, lead(space))])
  const rows = (entries: Entry[]) => entries.map(([, node]) => node)
  const shared = arrangedRooms('rooms', open.filter((space) => space.visibility !== 'members'))
  const inner = arrangedRooms('inner', open.filter((space) => space.visibility === 'members'))
  const closed = arranged('archived', rooms.filter((space) => space.state === 'archived'), roomMark)
  const direct = arranged('direct', ui.spaces.filter((space) => space.kind === 'direct'), (space) => avatar(directPeerMember(space, memberOf)))
  const crew = people.map((member): Entry => [member.member_id, item({ label: member.display_name, lead: avatar(member), state: stateHere(member), current: ui.panel?.kind === 'member' && ui.panel.id === member.member_id, key: 'm:' + member.member_id, onclick: (event) => onMemberClick(member.member_id, event), ondblclick: () => onMemberDblClick(member.member_id), oncontextmenu: (event) => openMemberMenu(member, event) })])
  const groups = ([
    ['rooms', section('rooms', t('chat.app.group.rooms'), 'groupRooms', rows(shared), { action: iconButton('plus', t('chat.app.group.new_room'), () => { ui.source = null; openView('newRoom') }, 'desk-icon desk-nav__act') }), shared],
    ['inner', section('inner', t('chat.app.group.members_only'), 'groupPrivate', rows(inner), { closed: true }), inner],
    ['direct', section('direct', t('chat.app.group.direct'), 'chat', rows(direct)), direct],
    ['members', section('members', t('chat.app.group.members'), 'groupMembers', rows(crew), { action: has('connectMember') && iconButton('plus', t('chat.app.group.connect'), () => { ui.rejoin = null; openView('connect') }, 'desk-icon desk-nav__act'), empty: el('p', { className: 'desk-note' }, t('chat.app.group.no_members')) }), crew],
    ['archived', section('archived', t('chat.app.group.archived'), 'groupArchive', rows(closed), { closed: true }), closed],
  ] as [string, Child[], Entry[]][]).filter(([, nodes]) => nodes.length)
  // Before the first look nothing is known, which is not the same as having nothing. The lobby is always there after it.
  const known = ui.spaces.length > 0
  const placed = known && !fresh ? order.sort('groups', groups, ([name]) => name) : []
  shown.groups = placed.map(([name]) => name)
  swap($('nav'), [
    el('ul', { className: 'desk-list' },
      !fresh ? item({ main: true, label: t('chat.app.nav.inbox'), lead: mark(icon(inboxIconName(ui.inbox.length))), badge: ui.inbox.length, current: ui.view === 'inbox', key: 'inbox', onclick: () => openView('inbox') }) : null,
      ui.spaces.filter((space) => space.kind === 'lobby').map((space) => spaceItem(space, mark(icon('lobby')))),
      !fresh && has('getWorkbench') ? item({ main: true, label: t('chat.app.nav.workbench'), lead: mark(icon('workbench')), current: ui.view === 'workbench', key: 'workbench', onclick: () => openView('workbench') }) : null,
      !fresh && web ? item({ main: true, label: t('chat.app.nav.browser'), lead: mark(icon('globe')), badge: web.news, dot: web.waiting, current: webOpen(), key: 'browser', onclick: () => (webOpen() ? closeBrowser() : showBrowser(localStorage.getItem(BESIDE) === '1')) }) : null,
      !fresh && has('listMemories') ? item({ main: true, label: t('chat.app.nav.memory'), lead: mark(icon('memory')), current: ui.view === 'memory', key: 'memory', onclick: () => openView('memory') }) : null,
      !fresh && (saved.count() > 0 || ui.view === 'saved') ? item({ main: true, label: t('chat.app.nav.saved'), lead: mark(icon('star')), badge: saved.count(), current: ui.view === 'saved', key: 'saved', onclick: () => openView('saved') }) : null),
    ...placed.map(([name, nodes, entries]) => group(name, nodes, entries)),
    !known && ui.link !== 'ready' ? el('p', { className: 'desk-note' }, t('chat.app.nav.connecting_list')) : null,
  ])
  renderPick()
  const marked = new Map([...$('nav').querySelectorAll<HTMLElement>('.desk-badge')].map((node) => [node.dataset.motion, node]))
  if (badges) for (const [key, node] of marked) if (key && !badges.has(key)) motion.to(key, node, {}, { from: { o: 0 }, spring: 'snap' })
  badges = new Set(marked.keys())
  const strip = item({ label: t(rail ? 'chat.app.nav.expand' : 'chat.app.nav.collapse'), lead: mark(el('span', { className: 'desk-side' })), key: 'rail', onclick: () => setRail(!rail) })
  strip.classList.add('desk-fold-nav')
  const qjBtn = !fresh ? item({ label: t('chat.app.nav.jump'), state: 'Ctrl+K', lead: mark(icon('search')), key: 'quickjump', onclick: () => quickJump?.open(document.activeElement) }) : null
  swap($('nav-foot'), [el('ul', { className: 'desk-list' }, qjBtn, has('getSettings') ? item({ label: t('chat.app.nav.settings'), lead: mark(icon('settings')), key: 'settings', onclick: () => setDialog(true) }) : null, strip)])
  const words = ui.loaded && ui.core.status === 'connecting' ? t('chat.app.reconnecting_core') : coreText(ui.core)
  if ($('core-text').textContent !== words) $('core-text').textContent = words
  $('core-status').dataset.state = ui.core.status
  $('core-status').title = rail ? words : ''
  // A narrow window's way to the directory: the same icon as folding it away, with what waits counted beside it.
  const waiting = ui.inbox.length
  const menu = $('menu')
  menu.replaceChildren(icon('sidebar'), waiting ? el('span', { className: 'desk-badge desk-menu__count' }, String(waiting)) : '')
  menu.title = waiting ? t('chat.app.open_menu_waiting', { count:waiting }) : t('chat.app.open_menu')
  menu.setAttribute('aria-label', menu.title)
}

// ---- connection ----

const door = document.querySelector('.space-mark') as HTMLElement
const pose = (name: string) => { for (const each of ['is-opening', 'is-connecting', 'is-ajar', 'is-shut']) door.classList.toggle(each, each === name) }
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
let linkTimer: Timer | undefined
function setCore(state: UiState['core'], first = false) {
  if (state.status !== 'ready' && voice?.active()) voice.cancel(t('chat.app.voice_disconnected'))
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

const notice = (key: string, text: string, action?: Child) => el('div', { className: 'notice-card notice-card--warn', data: { motion: 'notice:' + key } }, el('span', {}, text), el('div', { className: 'notice-card__actions' }, action ? [action] : []))

// The connection is the same wherever it shows; the core wants to know which of the member's sessions is meant.
let reconnecting = new Set<MemberId>()
async function reconnect(member: Pick<DeskMember, 'member_id' | 'display_name'>) {
  const key = member.member_id
  if (reconnecting.has(key)) return
  reconnecting.add(key)
  render()
  const broken = canReconnect(ui.members.find((entry) => entry.member_id === key))
  const result = await core.reconnectMember({ space_id: broken ? ui.space : 'lobby', member_id: key })
  reconnecting.delete(key)
  if (!result.ok) say(errorText(result.error))
  else if (result.data.state === 'unavailable') say(t('chat.app.reconnect_failed', { name:member.display_name }), { duration: 5000 })
  else if (result.data.state === 'loading') say(t('chat.app.reconnect_waits', { name:member.display_name }), { duration: 5000 })
  else say(t('chat.app.reconnected', { name:member.display_name }))
  await load()
}
export const reconnectButton = (member: DeskMember) => (has('reconnectMember') && canReconnect(member) ? button(reconnecting.has(member.member_id) ? t('chat.app.reconnecting') : t('chat.app.menu.reconnect'), () => reconnect(member), 'btn-secondary', { disabled: reconnecting.has(member.member_id), data: { key: 'again:' + member.member_id } }) : null)

function spaceNotices(space: Space | undefined) {
  if (!space) return []
  const change = (label: string, action: string) => button(label, () => act('updateSpace', { space_id: space.space_id, action }))
  // Those asked for right here stand in the conversation itself.
  const elsewhere = ui.waiting.filter((ask) => ask.space_id !== ui.space).length
  const notices: HTMLElement[] = elsewhere ? [notice('approval', t('chat.app.notice.elsewhere', { count:elsewhere }), button(t('chat.app.notice.review'), () => { const away = ui.waiting.filter((ask) => ask.space_id !== ui.space); if (away.length === 1) openSpace(away[0]!.space_id); else openView('inbox') }))] : []
  if (ui.loaded && space?.kind === 'lobby' && !ui.roster.length && ui.messages.length > 0 && has('connectMember')) {
    notices.push(notice('no_members', t('chat.app.notice.no_members'), button(t('chat.app.notice.connect'), () => { ui.rejoin = null; openView('connect') }, 'btn-primary')))
  }
  const stillJoining = ui.roster.length > 0 && space?.kind === 'lobby' ? joiningSummary() : ''
  if (stillJoining) notices.push(notice('joining', stillJoining))
  for (const member of ui.members) {
    if (member.state === 'paused') {
      const paused = pausedAttempt(ui.attempts.filter((entry) => entry.member_id === member.member_id))
      const resume = paused ? () => control(paused.attempt_id, 'resume') : has('updateMember') && (() => act('updateMember', { member_id: member.member_id, paused: false }))
      notices.push(notice(member.member_id, t('chat.app.notice.paused', { name:member.display_name }), resume && button(t('chat.app.notice.resume'), resume)))
    } else if (memberProblem(member) && space?.kind === 'direct') notices.push(notice(member.member_id, memberProblem(member), reconnectButton(member)))
  }
  if (space?.state === 'paused') notices.push(notice('space', t('chat.app.notice.room_paused_text', { who:space.paused_by && space.paused_by !== ui.human.member_id ? t('chat.app.notice.room_paused_by', { name:nameOf(space.paused_by) }) : t('chat.app.notice.room_paused') }), change(t('chat.app.menu.resume_room'), 'resume')))
  if (space?.state === 'archived') notices.push(notice('space', t('chat.app.notice.room_archived'), change(t('chat.app.menu.reopen'), 'reopen')))
  return notices
}

let noticesFor: string | null = null
function renderTop() {
  const space = spaceOf()
  const view = views[ui.view]
  const direct = space?.kind === 'direct'
  const only = direct && ui.members[0]
  putText($('space-title'), view ? view.title : direct ? t('chat.app.title.direct', { name:space.title }) : titleOf(space))
  putText($('space-subtitle'), view ? view.subtitle : direct ? (only ? stateHere(only) : '') : [space?.summary, letIn().length ? t('chat.app.member_count', { count:letIn().length }) : ui.loaded ? t('chat.app.group.no_members') : ''].filter(Boolean).join(' · '))
  const back = $('back-inbox')
  const backSpace = ui.returnTo && typeof ui.returnTo === 'object' && ui.returnTo.kind === 'space' ? spaceOf(ui.returnTo.spaceId) : null
  const showBack = !view && Boolean(typeof ui.returnTo === 'string' ? ui.returnTo : backSpace)
  back.classList.toggle('hidden', !showBack)
  if (showBack) {
    back.textContent = backSpace
      ? t('chat.app.back.room', { room: titleOf(backSpace) })
      : ui.returnTo === 'memory'
        ? t('chat.app.back.memory')
        : ui.returnTo === 'workbench' ? t('chat.app.back.workbench')
        : ui.returnTo === 'saved' ? t('chat.app.back.saved')
        : ui.inbox.length ? t('chat.app.back.inbox_left', { count:ui.inbox.length }) : t('chat.app.back.inbox_done')
    back.setAttribute('aria-label', back.textContent)
  }
  const origin = $('space-origin')
  const showOrigin = !view && space?.kind === 'room' && Boolean(space.source)
  origin.classList.toggle('hidden', !showOrigin)
  if (showOrigin && space?.source) {
    const tip = sourceTipText(space.source)
    if (!origin.firstElementChild) origin.replaceChildren(icon('quote', 15))
    origin.title = tip
    origin.setAttribute('aria-label', tip)
    const targetSource = space.source
    const roomId = space.space_id
    origin.onclick = () => openMessage(targetSource.space_id, targetSource.message_id, { fromRoom: roomId })
  } else {
    origin.onclick = null
  }
  const toggle = $('panel-toggle')
  const fresh = isFreshFirstRun(firstRunState())
  const detail: [Panel['kind'], string] | null = !view && space && !fresh ? (direct ? (only ? ['member', only.member_id] : null) : ['space', space.space_id]) : null
  toggle.classList.toggle('hidden', !ui.panel && !detail)
  toggle.classList.toggle('desk-toggle--away', ui.panel?.kind === 'browser')
  toggle.title = ui.panel ? t('chat.app.panel.close') : direct ? t('chat.app.panel.member') : t('chat.app.panel.details')
  toggle.setAttribute('aria-label', toggle.title)
  toggle.setAttribute('aria-expanded', String(Boolean(ui.panel)))
  toggle.onclick = () => (ui.panel ? closePanel() : detail && openPanel(...detail))
  const down = ui.link === 'stopped' ? [notice('core', coreText(ui.core))] : ui.link === 'connecting' && ui.loaded ? [notice('core', t('chat.app.core_reconnecting'))] : []
  const where = `${ui.view} ${ui.space} ${ui.loaded}`
  motion.list($('notices'), $('stage'), () => swap($('notices'), [...down, ...(view ? [] : spaceNotices(space))]), { y: -MOTION.distance.nudge, quiet: where !== noticesFor })
  noticesFor = where
}

const ACTION: Record<string, string> = { stop_now:t('chat.app.action.stop_now'), stop_checkpoint:t('chat.app.action.stop_checkpoint'), amend:t('chat.app.action.amend'), settle:t('chat.app.action.settle'), go_on:t('chat.app.action.go_on') }
const ACTION_ICON: Record<string, IconName> = { stop_now: 'stop', stop_checkpoint: 'flag', amend: 'pencil', settle: 'check', go_on: 'play' }

// Going on with something stopped is a new message that quotes it, sent by the user like any other.
// Words that could not be sent go back where the user can see them.
export function keep(space_id: SpaceId, words: string) {
  if (!words.trim()) return
  if (space_id !== ui.space) return say(t('chat.app.not_sent', { words }))
  textBox().value = [textBox().value, words].filter(Boolean).join('\n')
  edited()
}

/** The files of a message as they show under it: pictures open large, anything else is saved where the user says. */
export const filesOf = (space: SpaceId, files: unknown) => attachments?.renderMessageAttachments(space, files)

// Says something to one member, as the user.
export function post({ space_id = ui.space, member_id, body, reply_to_message_id = null, pick }: { space_id?: SpaceId; member_id: MemberId; body: string; reply_to_message_id?: MessageId | null; pick?: number }) {
  const direct = spaceOf(space_id)?.kind === 'direct'
  outbox.add({ space_id, client_request_id: generateClientRequestId(), body: `${direct ? '' : `@${nameOf(member_id)} `}${body}`, mentioned_member_ids: direct ? [] : [member_id], reply_to_message_id, ...(pick === undefined ? {} : { pick }) })
  if (space_id === ui.space) ui.follow = true
  render()
  flush()
}
const goOn = ({ member_id, message_id, next }: { member_id: MemberId; message_id: MessageId; next?: string | null }) => post({ member_id, body: next ? t('chat.app.go_on.body', { next }) : t('chat.app.go_on.body_plain'), reply_to_message_id: message_id })

type Progress = ReturnType<typeof deliveryRows>[number]
function progress(row: Progress) {
  const sent = outbox.items.some((entry) => entry.reply_to_message_id === row.message_id)
  const amend = ui.amends[ui.space]
  const actions = row.actions.filter((action) => action !== 'go_on' || (!sent && spaceOf()?.state !== 'archived')).map((action: string) => iconButton(ACTION_ICON[action] ?? 'check', ACTION[action] ?? action, () => {
    if (action === 'go_on') return row.member_id && row.message_id && goOn({ member_id: row.member_id, message_id: row.message_id, next: row.next })
    if (!row.attempt_id) return
    if (action !== 'amend') return control(row.attempt_id, action)
    if (ui.amends[ui.space]?.id === row.attempt_id) delete ui.amends[ui.space]
    else ui.amends[ui.space] = { id: row.attempt_id, text: '' }
    renderStream()
    document.querySelector<HTMLInputElement>('.desk-amend input')?.focus()
  }, 'desk-icon', action === 'amend' ? { data: { key: 'amend', amend: row.attempt_id } } : undefined))
  let form = null
  const attemptId = row.attempt_id
  if (attemptId && amend?.id === attemptId && row.actions.includes('amend')) {
    const field = el('input', { value: amend.text, maxLength: 4000, 'aria-label': t('chat.app.amend_label'), placeholder: t('chat.app.amend_placeholder'), data: { key: 'amend' }, oninput: (event) => { const now = ui.amends[ui.space]; if (now) now.text = (event.target as HTMLInputElement).value } })
    form = el('form', { className: 'desk-amend', onsubmit: (event) => { event.preventDefault(); if (field.value.trim()) control(attemptId, 'amend', field.value) } }, field, el('button', { type: 'submit', className: 'btn-primary' }, t('chat.app.amend_submit')))
  }
  return el('div', { className: 'desk-attempt' + (row.warn ? ' desk-attempt--warn' : '') }, el('span', {}, row.text), actions, form)
}

// Names after @ stand out outside code blocks and inline code.
function mentionNames(message: Message) {
  if (!message.mentioned_member_ids?.length) return []
  return [ALL.display_name, ...message.mentioned_member_ids.map(nameOf)].sort((a, b) => b.length - a.length)
}

export async function copyMessage(text: string) {
  const ok = await copyText(text)
  say(ok ? t('chat.app.copied') : t('chat.app.copy_failed'))
}

let flash: { id: MessageId; at: number } | null = null
// Members' checking steps folded under an answer; an answer listed here shows them.
let folds: { hidden: Map<MessageId, MessageId>; hosts: Map<MessageId, FoldHost<Message>> } = { hidden: new Map(), hosts: new Map() }
const shownSteps = new Set<MessageId>()
async function jump(messageId: MessageId) {
  if (!await reach(messageId, false, PAGES * 2)) return say(t('chat.app.message_too_old'))
  const host = folds.hidden.get(messageId)
  if (host) shownSteps.add(host)
  flash = { id: messageId, at: performance.now() }
  renderStream()
  $('stream').querySelector(`[data-message="${CSS.escape(messageId)}"]`)?.scrollIntoView({ block: 'center' })
  ui.follow = atBottom()
}

// The same id before and after the core has confirmed the message, so nothing enters twice.
const rowKey = (message: Message) => (message.author_id === ui.human.member_id && message.client_request_id) || message.message_id

async function withdrawDirectShared(items: { id: string; revision: number }[]) {
  if (!has('changeMemory') || !items?.length) return
  for (const item of items) {
    const result = await core.changeMemory({ id: item.id, revision: item.revision, client_request_id: generateClientRequestId(), action: 'withdraw' })
    if (!result.ok) {
      if (result.error !== 'cancelled') say(errorText(result.error))
      await load()
      return
    }
  }
  const peer = titleOf(spaceOf())
  say(t('chat.app.share_withdrawn', { peer }))
  await load()
}

// Per-row DOM node cache keyed by space+message so unchanged messages in long rooms skip markdown/DOM teardown.
const ROW_CACHE_MAX = 400
const rowNodeCache = new Map<string, { sig: string; node: HTMLElement }>()

// ---- what members say and do while at work ----

// Opened by the user, by turn. A turn opened while it was going on closes itself once its answer is there.
const openProcess = new Map<AttemptId, { live: boolean; all: boolean; view?: (ProcessView & { translator?: TranslatorState | null }) | null }>()
const LIVE_EVERY = 400

// What a member does in its own window, without a message from here. Only the user sees that.
const ownWork = (item: ProcessSummary) => item.source_message_id === null
const going = (item: ProcessSummary) => item.state === 'running' || item.state === 'waiting'

function takeProcess(space: SpaceId, items: ProcessSummary[]) {
  ui.process = items
  for (const [id, one] of openProcess) {
    const own = items.find((item) => item.attempt_id === id && ownWork(item))
    const attempt = ui.attempts.find((entry) => entry.attempt_id === id)
    if (!attempt && !own) continue
    if (own ? going(own) : ACTIVE.has(attempt!.state)) void readProcess(space, id)
    else if (one.live) openProcess.delete(id)
  }
}
async function readProcess(space: SpaceId, id: AttemptId) {
  const result = await core.readProcess({ space_id: space, attempt_id: id })
  const one = openProcess.get(id)
  if (!one || ui.space !== space) return
  // What was read before stays while the core is briefly away.
  if (result.ok) one.view = { ...result.data.process, translator: result.data.translator }
  else one.view ??= null
  renderStream()
}
let processTimer: ReturnType<typeof setTimeout> | null = null
function scheduleProcess() {
  processTimer ??= setTimeout(async () => {
    processTimer = null
    const space = ui.space
    const result = await core.listProcess({ space_id: space, live: true })
    if (!result.ok || ui.space !== space) return
    const fresh = new Map(result.data.items.map((item) => [item.attempt_id, item]))
    // One that has just ended is brought up to date by the load its answer sets off.
    takeProcess(space, [...result.data.items, ...ui.process.filter((item) => !fresh.has(item.attempt_id))])
    renderStream()
  }, LIVE_EVERY)
}
function toggleProcess(id: AttemptId, live: boolean) {
  if (openProcess.has(id)) openProcess.delete(id)
  else { openProcess.set(id, { live, all: false }); void readProcess(ui.space, id) }
  renderStream()
}
const processSig = (id: AttemptId) => {
  const item = ui.process.find((entry) => entry.attempt_id === id)
  const one = openProcess.get(id)
  return item ? `${id}:${item.state}:${item.steps}:${item.speeches}:${item.failed}:${one ? `${one.all}:${one.view === undefined ? '' : one.view?.entries.length ?? 'x'}` : '-'}` : ''
}
function processToggle(id: AttemptId, label: Child, live: boolean) {
  const open = openProcess.has(id)
  const words = open ? t('chat.process.hide') : t('chat.process.show')
  return el('button', { type: 'button', className: 'desk-process__toggle', 'aria-expanded': String(open), 'aria-label': words, title: words, data: { key: 'p:' + id }, onclick: () => toggleProcess(id, live) }, icon('chevronRight', 14), label)
}
const processTools = { core, say, errorText, onRedraw: () => { rowNodeCache.clear(); renderStream() } }
const processGlobe = (id: AttemptId) => processWhole(openProcess.get(id)?.view, processTools)
function processOpened(id: AttemptId) {
  const one = openProcess.get(id)
  return one ? processBody(one.view, { ...processTools, all: one.all, showAll: () => { one.all = true; renderStream() } }) : null
}

// A member at work stands at the end of the conversation, where its answer will be, with the buttons for stopping it.
function liveRow(row: Progress) {
  const id = row.attempt_id as AttemptId
  const attempt = ui.attempts.find((entry) => entry.attempt_id === id)
  const item = ui.process.find((entry) => entry.attempt_id === id)
  const who = memberOf(row.member_id ?? '') || { member_id: row.member_id ?? '', display_name: t('chat.app.member') }
  const asking = ui.waiting.some((ask) => ask.attempt_id === id)
  const text = el('span', { className: 'desk-live__text' }, liveText(item, asking))
  const started = item?.started_at ?? attempt?.created_at ?? ''
  const since = { started, last: item?.last_activity_at ?? '' }
  const told = Boolean(item && item.steps + item.speeches)
  // Asked to stop, told something new or going on from before: that is said as well.
  const special = Boolean(attempt?.control || attempt?.resumed_from || attempt?.amendment_state === 'requested' || attempt?.amendment_state === 'unconfirmed')
  const line = progress({ ...row, text: special ? row.text : '' })
  line.classList.add('desk-live__line')
  line.prepend(told ? processToggle(id, text, true) : text, el('span', { className: 'desk-live__time', data: { started: since.started, last: since.last } }, sinceText(since.started, since.last, Date.now())), ...[processGlobe(id)].filter((node) => node !== null))
  return el('article', { className: 'msg-row msg-row--agent desk-live' + (asking || item?.state === 'waiting' ? ' desk-live--waiting' : ''), data: { motion: 'live:' + id, live: id } },
    el('div', { className: 'msg-header' }, el('span', { className: 'msg-author' }, avatar(who), el('span', { className: 'author-name' }, who.display_name))),
    line, processOpened(id))
}
function ownLiveRow(item: ProcessSummary) {
  const who = memberOf(item.member_id) || { member_id: item.member_id, display_name: t('chat.app.member') }
  const id = item.attempt_id as AttemptId, since = { started: item.started_at, last: item.last_activity_at ?? '' }
  const line = el('div', { className: 'delivery-progress desk-live__line' },
    processToggle(id, el('span', { className: 'desk-live__text' }, liveText(item, item.state === 'waiting')), true),
    el('span', { className: 'desk-live__time', data: { started: since.started, last: since.last } }, sinceText(since.started, since.last, Date.now())), processGlobe(id))
  return el('article', { className: 'msg-row msg-row--agent desk-live' + (item.state === 'waiting' ? ' desk-live--waiting' : ''), data: { motion: 'live:' + id, live: id } },
    el('div', { className: 'msg-header' }, el('span', { className: 'msg-author' }, avatar(who), el('span', { className: 'author-name' }, who.display_name)), ownTag(item)),
    line, processOpened(id))
}
const ownTag = (item: ProcessSummary) => {
  const platform = platformName(memberOf(item.member_id)?.platform ?? '')
  return el('span', { className: 'desk-own__tag', title: t('chat.process.own_about', { platform }) }, t('chat.process.own', { platform }))
}
const moreOwn = new Set<string>()
/** The ones that ended before this message and after the one before it: a line each, and of many only the newest. */
function ownRows(items: ProcessSummary[], place: string) {
  const open = items.length <= 3 || moreOwn.has(place)
  const show = () => { moreOwn.add(place); renderStream() }
  return [
    ...(open ? [] : [el('div', { className: 'msg-row desk-own', data: { motion: 'own-more:' + place } }, button(t('chat.process.own_more', { count: items.length - 2 }), show, 'desk-act', { data: { key: 'own-more:' + place } }))]),
    ...(open ? items : items.slice(-2)).map((item) => el('div', { className: 'msg-row desk-own', data: { motion: 'own:' + item.attempt_id } },
      el('div', { className: 'desk-own__line' }, processToggle(item.attempt_id as AttemptId, [el('b', {}, nameOf(item.member_id)), ' ', doneText(item)], false), processGlobe(item.attempt_id as AttemptId), ownTag(item)), processOpened(item.attempt_id as AttemptId))),
  ]
}
/** Put between the messages by the time they ended; older than what is loaded, they come once that is. */
function placeOwn(shown: Message[]) {
  const done = ui.process.filter((item) => ownWork(item) && !going(item) && item.steps).sort((a, b) => Date.parse(a.ended_at ?? '') - Date.parse(b.ended_at ?? ''))
  const first = Date.parse(shown[0]?.created_at ?? ''), places = new Map<string, ProcessSummary[]>()
  for (const item of done) {
    const at = Date.parse(item.ended_at ?? '')
    if (at < first && ui.older) continue
    const next = shown.find((message) => Date.parse(message.created_at) > at)?.message_id ?? ''
    places.set(next, [...(places.get(next) ?? []), item])
  }
  return (place: string) => { const items = places.get(place); return items ? ownRows(items, place) : [] }
}
const rowsUnder = (message: Message) => deliveryRows(message, { ...ui, nameOf, human: ui.human.member_id, outside: outsiders().map((member) => member.member_id), offline: ui.link !== 'ready' })
const isLive = (row: Progress) => Boolean(row.attempt_id && ACTIVE.has(ui.attempts.find((entry) => entry.attempt_id === row.attempt_id)?.state ?? ''))
function liveRows() {
  const going = new Set(ui.attempts.filter((entry) => ACTIVE.has(entry.state)).map((entry) => entry.attempt_id))
  if (!going.size) return []
  const rows = ui.messages.filter((message) => message.deliveries?.some((entry) => entry.attempt_id && going.has(entry.attempt_id))).flatMap(rowsUnder).filter(isLive)
  // Work whose message is not among those loaded is still shown.
  const told = new Set(rows.map((row) => row.attempt_id))
  const rest: Progress[] = ui.link !== 'ready' ? [] : ui.attempts.filter((entry) => ACTIVE.has(entry.state) && !told.has(entry.attempt_id))
    .flatMap((entry) => { const view = attemptView(entry, nameOf(entry.member_id)); return view ? [{ ...view, attempt_id: entry.attempt_id, member_id: entry.member_id, message_id: entry.message_id }] : [] })
  return [...rest, ...rows].map(liveRow)
}
// While members talk something over: where it stands, whom it waits for, and a way to call it off.
function talkRow() {
  const talk = ui.discussion
  if (!talk) return []
  const who = (ids: MemberId[]) => inWords(ids.map(nameOf))
  const words = talk.phase === 'closing' && talk.closer ? t('chat.talk.closing', { who: nameOf(talk.closer) })
    : [t('chat.talk.round', { round: talk.round }), talk.waiting.length ? t('chat.talk.waiting', { who: who(talk.waiting) }) : ''].filter(Boolean).join(' · ')
  const stop = async () => {
    const result = await core.stopDiscussion({ space_id: ui.space })
    if (!result.ok) return say(errorText(result.error))
    scheduleLoad()
  }
  return [el('div', { className: 'msg-row desk-discuss', role: 'status', data: { motion: 'talk' } }, icon('people', 14), el('span', {}, words), has('stopDiscussion') ? iconButton('stop', t('chat.talk.stop'), stop, 'desk-icon', { data: { key: 'talk-stop' } }) : null)]
}
// The time goes on by itself, without drawing anything else anew.
setInterval(() => {
  if (document.hidden) return
  for (const node of document.querySelectorAll<HTMLElement>('.desk-live__time')) {
    const words = sinceText(node.dataset.started ?? '', node.dataset.last, Date.now())
    if (node.textContent !== words) node.textContent = words
  }
}, 1000)

// Said only where an answer comes from another session than the member's last one here.
function moveRow(message: Message): HTMLElement[] {
  const move = message.session_move
  if (!move || !memberOf(message.author_id)) return []
  const { text, why, warn } = moveText(move, nameOf(message.author_id))
  return [el('div', { className: 'msg-row desk-move' + (warn ? ' desk-move--warn' : ''), data: { motion: 'move:' + message.message_id } },
    icon(move.domain === 'desktop' ? 'monitor' : 'terminal', 14),
    el('span', { className: 'desk-move__text', title: [text, why].filter(Boolean).join('\n') }, text, why ? el('span', {}, ' · ' + why) : null),
    has('memberSessions') ? iconButton('basis', t('view.move.open'), () => openSessions(message.author_id), 'desk-icon', { data: { key: 'move:' + message.message_id } }) : null)]
}

function messageRow(message: Message, fold: { quote: Message | null } | null = null, isStep = false) {
  const mine = message.author_id === ui.human.member_id
  const at = ui.messages.indexOf(message)
  // An answer right under its question needs no quote.
  const quoted = fold ? fold.quote : message.reply_to_message_id && ui.messages.slice(0, mine ? at : at - 1).find((entry) => entry.message_id === message.reply_to_message_id)
  const replyId = message.reply_to_message_id
  const further = Boolean(replyId && ui.older && !loaded(message.reply_to_message_id))
  const opened = (message.room_ids || []).map((id) => spaceOf(id)).filter((room): room is Space => Boolean(room))
  const synced = spaceOf()?.kind === 'direct' ? (ui.directShared.get(message.message_id) || []) : []
  const linkedWork = ui.works.find((work) => work.origin?.space_id === ui.space && work.origin?.message_id === message.message_id)
  const progressStrip = linkedWork ? workProgressLine(linkedWork, nameOf) : null
  // Only the invented demo data carries collaboration; the core sends none today.
  const { collaboration } = message as Message & { collaboration?: unknown }
  const credit = collaboration ? deliveryCreditLine(collaboration, nameOf) : null
  const author = memberOf(message.author_id) || { member_id: message.author_id, display_name: message.author_name || t('chat.app.member') }
  const since = flash?.id === message.message_id ? performance.now() - flash.at : Infinity
  const lit = since < MOTION.duration.highlight
  const to = turnedTo(message, ui.human.member_id, nameOf)
  const rows = rowsUnder(message).filter((row) => !isLive(row))
  // The turn this answer came from, and the turns that ended here without one.
  const done = mine ? undefined : ui.process.find((item) => item.reply_message_id === message.message_id && !ACTIVE.has(ui.attempts.find((entry) => entry.attempt_id === item.attempt_id)?.state ?? ''))
  const ended = rows.flatMap((row) => (row.attempt_id && ui.process.some((item) => item.attempt_id === row.attempt_id) ? [row.attempt_id as AttemptId] : []))
  const archived = spaceOf()?.state === 'archived'
  const withdrawable = !archived && has('withdrawMessage') && canWithdrawMessage(message, ui.human.member_id)
  const pressable = !archived && has('interjectMessage') && canInterject(message, ui.members, ui.attempts, ui.human.member_id)
  const isSaved = saved.has(message.message_id)
  const amend = ui.amends[ui.space]
  const hasAmendHere = Boolean(amend && rows.some((r) => r.attempt_id && r.attempt_id === amend.id && r.actions.includes('amend')))
  const askSending = Boolean(message.ask && outbox.items.some((entry) => !entry.error && entry.reply_to_message_id === message.message_id))

  // Reuse existing DOM subtree when every rendered input for this row is identical (including live attachment states,
  // formatted timeText across midnight, and resolved @mention display names).
  const cacheKey = `${ui.space}:${message.message_id}`
  const timeLabel = timeText(message.created_at)
  const resolvedMentions = mentionNames(message)
  const sig = !lit && !hasAmendHere ? buildRowSignature({
    authorName: mine ? ui.human.display_name : author.display_name,
    authorLook: mine ? null : ('look' in author ? author.look : null),
    body: message.body,
    timeLabel,
    privateMemory: Boolean(message.private_memory),
    isSaved,
    archived,
    withdrawable,
    pressable,
    isStep,
    to: to || '',
    quotedKey: quoted ? `${quoted.message_id}:${quoted.body?.length || 0}` : '',
    further,
    attachmentStates: attachments?.attachmentStates ? attachments.attachmentStates(message.attachments) : [],
    askState: message.ask ? `${message.ask.state}:${message.ask.answer_message_id || ''}:${askSending}` : '',
    deliveryRows: rows.map((r) => `${r.attempt_id || ''}:${r.text}:${r.warn ? 1 : 0}:${r.actions.join(',')}`),
    conclusion: Boolean(message.conclusion),
    process: [...(done ? [done.attempt_id] : []), ...ended].map(processSig).join('|'),
    synced: synced.map((s: { id: string; revision: number }) => `${s.id}:${s.revision}`),
    progressStrip: progressStrip ? `${progressStrip.text}:${progressStrip.roomId || ''}:${progressStrip.warn ? 1 : 0}` : '',
    credit: credit ? `${credit.kind}:${credit.text}` : '',
    openedRooms: opened.map((r) => `${r.space_id}:${titleOf(r)}`),
    mentionNames: resolvedMentions,
  }) : ''

  if (sig) {
    const hit = rowNodeCache.get(cacheKey)
    if (hit && hit.sig === sig) return hit.node
  }

  const statusNodes: HTMLElement[] = rows.map((row) => {
    const line = progress(row)
    const id = row.attempt_id as AttemptId | undefined
    if (id && ended.includes(id)) line.append(processToggle(id, t(openProcess.has(id) ? 'chat.process.hide' : 'chat.process.show'), false), ...[processGlobe(id), processOpened(id)].filter((node) => node !== null))
    return line
  })
  const queueButtons = [
    pressable ? iconButton('interject', t('chat.app.interject'), () => interject(message), 'desk-icon', { data: { key: 'i:' + message.message_id } }) : null,
    withdrawable ? iconButton('undo', t('chat.app.withdraw'), () => withdraw(message), 'desk-icon', { data: { key: 'w:' + message.message_id } }) : null,
  ].filter((node) => node !== null)
  if (queueButtons.length) {
    if (statusNodes.length) statusNodes.at(-1)?.append(...queueButtons)
    else statusNodes.push(el('div', { className: 'desk-attempt' }, el('span', {}, t('chat.app.queued')), ...queueButtons))
  }
  const node = el('article', { className: 'msg-row ' + (mine ? 'msg-row--human' : 'msg-row--agent') + (isStep ? ' msg-row--step' : ''), data: { message: message.message_id, motion: rowKey(message) } },
    done ? el('div', { className: 'desk-attempt desk-process__done' }, processToggle(done.attempt_id, doneText(done), false), processGlobe(done.attempt_id), processOpened(done.attempt_id)) : null,
    el('div', { className: 'msg-card ' + (mine ? 'msg-card--human' : 'msg-card--agent') + (lit ? ' desk-flash' : ''), style: lit ? `--since: ${-Math.round(since)}ms` : null, oncontextmenu: (event) => openMessageMenu(message, event) },
      el('div', { className: 'msg-header' },
        el('span', { className: 'msg-author' }, mine ? null : avatar(author), el('span', { className: 'author-name' }, mine ? ui.human.display_name : author.display_name), to ? el('span', { className: 'desk-to' }, to) : null),
        el('span', { className: 'msg-meta-right' }, message.conclusion ? el('span', { className: 'desk-conclusion' }, t('chat.talk.conclusion')) : null, message.scheduled ? el('span', { className: 'desk-saved-tag' }, t(message.scheduled.late ? 'timer.tag_late' : 'timer.tag', { title: message.scheduled.title }), ...[byText(message.scheduled, nameOf)].filter(Boolean).map((who) => ' · ' + who)) : null, isSaved ? el('span', { className: 'desk-saved-tag' }, t('chat.app.saved_tag')) : null, message.private_memory ? el('span', { className: 'desk-msg-private' }, t('chat.app.private')) : null, timeText(message.created_at))),
      quoted ? el('button', { type: 'button', className: 'msg-quote', data: { key: 'q:' + message.message_id }, onclick: () => jump(quoted.message_id) }, el('span', { className: 'msg-quote__author' }, nameOf(quoted.author_id)), el('span', { className: 'msg-quote__text' }, stripMarkdown(quoted.body))) : null,
      further ? el('button', { type: 'button', className: 'msg-quote', data: { key: 'q:' + message.message_id }, onclick: () => replyId && jump(replyId) }, el('span', { className: 'msg-quote__text' }, t('chat.app.earlier_quote'))) : null,
      String(message.body || '').trim() ? renderMarkdown(message.body, { id: message.message_id, mentions: resolvedMentions, el, icon, onFile: (name: string) => fileCode(name, { space_id: ui.space, message_id: message.message_id }), onCopy: (ok) => say(ok ? t('chat.app.copied') : t('chat.app.copy_failed')), onRedraw: () => { rowNodeCache.delete(cacheKey); renderStream() } }) : null,
      attachments?.renderMessageAttachments(ui.space, message.attachments),
      message.ask ? questionCard(message, { jump, sending: askSending }) : null),
    statusNodes,
    synced.length ? el('div', { className: 'desk-attempt desk-mem-sync' },
      el('span', {}, directMemorySyncText(synced)),
      button(t('chat.app.view'), () => focusMemory(synced[0]), 'desk-act', { lead: icon('memory', 14), data: { key: 'ms:' + message.message_id } }),
      has('changeMemory') ? button(t('chat.app.withdraw_share'), () => withdrawDirectShared(synced), 'desk-act', { lead: icon('undo', 14), data: { key: 'mw:' + message.message_id } }) : null) : null,
    progressStrip ? el('div', { className: 'desk-attempt desk-coop-line' + (progressStrip.warn ? ' desk-attempt--warn' : '') },
      el('span', {}, progressStrip.text),
      progressStrip.roomId && progressStrip.roomId !== ui.space ? button(t('chat.app.room_progress'), () => openSpace(progressStrip.roomId), 'desk-act', { lead: icon('room', 14), data: { key: 'cr:' + message.message_id } }) : null,
      has('getWorkbench') ? button(t('chat.app.see_workbench'), () => { setBenchPage('tasks'); openView('workbench') }, 'desk-act', { lead: icon('workbench', 14), data: { key: 'cw:' + message.message_id } }) : null) : null,
    credit ? el('div', { className: 'desk-attempt desk-credit desk-credit--' + credit.kind }, el('span', {}, credit.text)) : null,
    opened.length ? el('div', { className: 'desk-attempt' }, el('span', {}, t('chat.app.opened_room')), opened.map((room) => button(titleOf(room), () => openSpace(room.space_id), 'desk-act', { lead: icon('room', 14), data: { key: `o:${message.message_id}:${room.space_id}` } }))) : null,
    el('div', { className: 'desk-tools' },
      String(message.body || '').trim() ? iconButton('copy', t('chat.app.copy'), () => copyMessage(message.body), 'desk-icon', { data: { key: 'c:' + message.message_id } }) : null,
      iconButton(isSaved ? 'star' : 'starOutline', isSaved ? t('chat.app.unstar') : t('chat.app.star_action'), () => toggleSaved(message), 'desk-icon' + (isSaved ? ' is-on' : ''), { data: { key: 'bm:' + message.message_id }, 'aria-pressed': String(isSaved) }),
      archived ? null : iconButton('reply', t('chat.app.quote'), () => { ui.replyTo = message.message_id; saveDraft(); renderComposer(); textBox().focus() }, 'desk-icon', { data: { key: 'r:' + message.message_id } }),
      iconButton('door', t('chat.app.room_from_message'), () => { ui.source = message; openView('newRoom') }, 'desk-icon', { data: { key: 'n:' + message.message_id } }),
      iconButton('basis', t('chat.app.basis_action'), () => openPanel('message', message.message_id), 'desk-icon', { data: { key: 'e:' + message.message_id } })))
  if (sig) {
    rowNodeCache.delete(cacheKey)
    rowNodeCache.set(cacheKey, { sig, node })
    if (rowNodeCache.size > ROW_CACHE_MAX) {
      const oldest = rowNodeCache.keys().next().value
      if (oldest !== undefined) rowNodeCache.delete(oldest)
    }
  }
  return node
}

function pendingRow(entry: OutboxItem) {
  const ready = ui.core.status === 'ready'
  const back = () => {
    outbox.remove(entry.client_request_id)
    giveBack(entry)
    render()
  }
  const text = entry.error ? t('chat.app.send_failed', { error:errorText(entry.error) }) : ready ? t('chat.app.sending') : t('chat.app.waiting_core')
  // Most messages arrive at once; a line that comes and goes would only flicker.
  const soon = ready && !entry.error && justSent.has(entry.client_request_id)
  return el('article', { className: 'msg-row msg-row--human', data: { motion: entry.client_request_id } },
    el('div', { className: 'msg-card msg-card--human desk-pending' },
      entry.body ? renderMarkdown(entry.body, { id: entry.client_request_id, el, onRedraw: renderStream }) : null,
      attachments.renderMessageAttachments(entry.space_id, entry.attachments)),
    soon ? null : el('div', { className: 'desk-attempt' + (entry.error ? ' desk-attempt--warn' : '') }, el('span', {}, text), entry.error || !ready ? button(t('chat.app.put_back'), back, 'desk-act', { lead: icon('undo', 14) }) : null))
}

function emptyRow() {
  if (!ui.loaded) return el('div', { className: 'desk-empty' }, ui.core.status === 'ready' ? t('chat.app.opening') : coreText(ui.core))
  if (ui.roster.length) {
    if (spaceOf()?.kind === 'direct') return el('div', { className: 'desk-empty' }, t('chat.app.greet', { name:titleOf(spaceOf()) }))
    if (spaceOf()?.kind === 'lobby') {
      return readyToTalk(ui.roster.map((m) => m.display_name), (text) => { textBox().value = text; edited(); textBox().focus() })
    }
    return el('div', { className: 'desk-empty' }, t('chat.app.empty_room'))
  }
  return welcome()
}

let composing = false
let late = false
$('rows').addEventListener('compositionstart', () => { composing = true })
$('rows').addEventListener('compositionend', () => { composing = false; if (late) { late = false; setTimeout(renderStream) } })

let drawn: SpaceId | null = null // the space on screen; its first drawing never moves
const met = new Set<string | undefined>()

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
  const lineAt = (line && folds.hidden.get(line)) || line
  const shown = ui.messages.filter((message) => !folds.hidden.has(message.message_id))
  const ownAt = placeOwn(shown)
  const rowsOf = (message: Message): HTMLElement[] => {
    const host = folds.hosts.get(message.message_id)
    const moved = moveRow(message)
    if (!host) return [...moved, messageRow(message)]
    const open = shownSteps.has(message.message_id)
    // With the steps folded, the answer stands under its question; quote that question only when something else is between them.
    const before = shown[shown.indexOf(message) - 1]
    const quote = before?.message_id === host.origin ? null : ui.messages.find((entry) => entry.message_id === host.origin) || null
    const steps = open ? host.steps.flatMap((step) => [...moveRow(step), messageRow(step, null, true)]) : []
    // The line sits above the answer, where the steps happened; long answers would hide it at their foot.
    const toggle = () => { if (open) shownSteps.delete(message.message_id); else shownSteps.add(message.message_id); renderStream() }
    const bar = el('div', { className: 'msg-row desk-fold', data: { motion: 'fold:' + message.message_id } },
      button(foldLabel(host, nameOf, open), toggle, 'desk-act', { lead: icon('chevronRight', 14), data: { key: 'f:' + message.message_id }, 'aria-expanded': String(open) }))
    return [bar, ...steps, ...moved, messageRow(message, { quote })]
  }
  const items = [...shown.flatMap((message) => [...ownAt(message.message_id), ...(message.message_id === lineAt ? [el('div', { className: 'desk-line', role: 'separator', data: { motion: 'line' } }, t('chat.app.unread_below'))] : []), ...rowsOf(message)]), ...ownAt(''), ...waiting.map(pendingRow), ...(ui.loaded ? [...ui.process.filter((item) => ownWork(item) && going(item)).map(ownLiveRow), ...liveRows()] : []), ...(ui.loaded ? talkRow() : []), ...(ui.loaded ? ui.waiting.filter((ask) => ask.space_id === ui.space) : []).map((ask) => approvalCard(ask)), ...(ui.loaded ? ui.inbox.filter((item: Inbox) => item.kind === 'session_access' && item.space_id === ui.space) : []).map((item: Inbox) => sessionCard(item.ask))]
  const rows = [...(origin ? [origin] : []), ...(items.length ? items : [emptyRow()])]
  const places = new Map(rows.filter((row) => row.dataset?.motion).map((row) => [row.dataset.motion, row]))
  const kept = kids($('rows')).filter((row) => row.dataset.motion && row.dataset.motion !== 'line' && places.has(row.dataset.motion))
  const anchor = ui.follow ? kept.at(-1) : kept.find((row) => row.offsetTop + row.offsetHeight > top)
  const before = anchor && anchor.offsetTop - top
  const now = anchor && places.get(anchor.dataset.motion)
  // Fast incremental patch: if the exact DOM children are already in place, skip full teardown; otherwise patch only changed slots.
  const rowsHost = $('rows')
  const cur = kids(rowsHost)
  const sameNodes = cur.length === rows.length && cur.every((node, i) => node === rows[i])
  if (!sameNodes) {
    // A new row off the screen is only guessed at, and would jump once drawn. The last ones are always drawn; an older
    // one that is made anew starts from the height it had.
    const heights = new Map(cur.filter((row) => row.dataset.motion && places.get(row.dataset.motion) !== row).map((row) => [row.dataset.motion, row.offsetHeight]))
    rows.forEach((row, i) => {
      const drawnAlways = i >= rows.length - 8 ? 'visible' : ''
      if (row.style.contentVisibility !== drawnAlways) row.style.contentVisibility = drawnAlways
      const height = heights.get(row.dataset.motion)
      if (height) row.style.setProperty('contain-intrinsic-size', `auto ${height}px`)
    })
    keepMarked(rowsHost, () => {
      // Patch in-place when lengths match and most rows are identical cached DOM nodes (e.g. toggling 1 bookmark in a 200-row room).
      if (cur.length === rows.length && cur.length > 8) {
        let diff = 0
        for (let i = 0; i < rows.length; i += 1) if (cur[i] !== rows[i]) diff += 1
        if (diff > 0 && diff <= 4) {
          for (let i = 0; i < rows.length; i += 1) if (cur[i] !== rows[i]) cur[i].replaceWith(rows[i])
          return
        }
      }
      swap(rowsHost, rows, { keepText: true })
    })
  }
  restoreMarkdownScroll(rowsHost)
  const landed = landing ? rowOf(landing) : null
  const start = landed ? landed.offsetTop - covered().top - ABOVE : Infinity
  landing = null
  const spotRow = restoreSpot ? rowOf(restoreSpot.id) : null
  const spot = spotRow ? restoreSpot : null
  restoreSpot = null
  if (start < newest()) { stream.scrollTop = start; ui.follow = atBottom(); scrollMemory.clear(ui.space) }
  else if (spot && spotRow) { stream.scrollTop = Math.max(0, spotRow.offsetTop + spot.offset); ui.follow = atBottom() }
  else if (ui.follow) pin()
  else scrollStream(now ? now.offsetTop - (before ?? 0) : top)
  const added = rows.filter((row) => !met.has(row.dataset.motion))
  added.forEach((row) => met.add(row.dataset.motion))
  if (ui.follow && !still) {
    const shift = now ? (before ?? 0) - (now.offsetTop - stream.scrollTop) : 0
    const moves = Math.abs(shift) > 1.5
    const risen = motion.offset('stream').y
    if (moves) motion.to('stream', $('rows'), {}, { shift: { y: Math.min(MOTION.distance.maxShift, risen + shift) - risen } })
    // Many at once only rise together.
    if (added.length < 4) for (const row of added) motion.to(String(row.dataset.motion), row, {}, { from: { y: moves ? 0 : MOTION.distance.nudge, o: 0 } })
  }
  renderJump()
}

// A line that stays in the page: appears with a fade, goes at once.
function toggleLine(id: string, open: boolean, options: object) {
  const node = $(id)
  if (!open) { motion.stop(id); node.classList.add('hidden') } else if (node.classList.contains('hidden')) motion.reveal(id, node, true, { fade: true, ...options })
}

const ABOVE = 56 // px left over the first unread message, for the line that says so
const EDGE = 600 // px from the top where the next older page is fetched
const rowOf = (id: MessageId) => $('rows').querySelector<HTMLElement>(`[data-message="${CSS.escape(id)}"]`)
// The first unread message, while it is still further down than what is on screen.
function ahead() {
  const row = line && unread().length ? rowOf(line) : null
  return row && row.offsetTop > $('stream').scrollTop + $('stream').clientHeight - covered().foot - ABOVE ? row : null
}

// One button over the input, only while the newest message is out of sight. It leads there; with unread messages it
// counts them, and leads to the first of them as long as that one is still further down.
function renderJump() {
  const { scrollTop: top, clientHeight: height } = $('stream')
  if (ui.loaded && !away && !document.hidden) {
    const rows = kids($('rows')).filter((row) => row.dataset.message)
    const { top: above, foot } = covered()
    read(ui.follow ? ui.messages.length - 1 : rows.findLastIndex((row) => row.offsetTop + Math.min(row.offsetHeight, height - above - foot) <= top + height - foot + 8))
  }
  const shown = ui.loaded && !ui.follow && !atBottom() && !nothingYet()
  if (shown) {
    const count = unread().length
    const words = count ? (count > 99 ? '99+' : String(count)) : '↓'
    const title = ahead() ? t('chat.app.jump.first_unread') : t('chat.app.jump.latest')
    if ($('jump').textContent !== words) $('jump').textContent = words
    $('jump').title = title
    $('jump').setAttribute('aria-label', count ? t('chat.app.jump.unread', { count, title }) : title)
    $('jump').classList.toggle('desk-jump--count', count > 0)
  }
  toggleLine('jump', shown, { y: MOTION.distance.nudge, spring: 'settle' })
}

// Goes there at once and shows the last stretch of the way.
function leap() {
  const stream = $('stream')
  const row = ahead()
  const was = stream.scrollTop
  stream.scrollTop = row ? row.offsetTop - covered().top - ABOVE : newest()
  ui.follow = atBottom()
  if (ui.follow) scrollMemory.clear(ui.space)
  const far = MOTION.distance.maxShift
  motion.to('stream', $('rows'), {}, { shift: { y: Math.max(-far, Math.min(far, stream.scrollTop - was)) }, spring: 'space' })
  renderJump()
  if (ui.follow) load()
}

function renderComposer() {
  const hideComposer = shouldHideComposer(firstRunState())
  $('composer-wrap').classList.toggle('hidden', hideComposer)
  if (hideComposer) return
  const space = spaceOf()
  const quoted = ui.replyTo && ui.messages.find((message) => message.message_id === ui.replyTo)
  toggleLine('quote', Boolean(quoted), { spring: 'snap' })
  swap($('quote'), quoted ? [el('span', { className: 'desk-quote__text' }, t('chat.app.quote_reply', { name:nameOf(quoted.author_id), text:stripMarkdown(quoted.body) })), iconButton('close', t('chat.app.quote_remove'), () => { ui.replyTo = null; saveDraft(); renderComposer() })] : [])
  attachments?.renderBar($('attachments'), ui.space)
  voice?.renderBar($('voice-bar'))
  const closed = space?.state === 'archived'
  const recording = Boolean(voice?.active())
  const called = mentioned()
  const here = called.filter((member) => !member.outside)
  const away = here.filter((member) => member.state === 'unavailable')
  const showPrivate = space?.kind === 'direct' && has('listMemories') && canPrivateMemory()
  const privateOnly = showPrivate && Boolean(ui.privateNext[ui.space])
  const privBtn = $<HTMLButtonElement>('btn-private')
  privBtn.classList.toggle('hidden', !showPrivate)
  privBtn.classList.toggle('is-on', privateOnly)
  privBtn.setAttribute('aria-pressed', String(privateOnly))
  privBtn.disabled = closed || recording
  const shut = ui.members.filter((member) => member.closed_here)
  const named = shut.length ? extractMentionedIds(textBox().value, shut) : []
  const hint = recording ? '' : dragHint || (named.length ? t('view.route.closed', { who: inWords(named.map(nameOf)) }) : '') || routeText(space, letIn().filter((member) => member.state !== 'unavailable'), here.filter((member) => member.state !== 'unavailable'), { away, outside: called.filter((member) => member.outside), quoted: quoted && memberOf(quoted.author_id), files: attachments?.count(ui.space) ? { images: attachments.images(ui.space) } : null, privateOnly })
  putText($('hint'), hint)
  textBox().disabled = closed
  textBox().placeholder = closed ? '' : space?.kind === 'direct' ? t('chat.app.placeholder.direct', { name:space.title }) : ui.loaded && !ui.roster.length ? t('chat.app.placeholder.connect') : ui.loaded && ui.roster.length === 1 && !ui.messages.length && space?.kind === 'lobby' ? t('chat.app.placeholder.first', { name:ui.roster[0]?.display_name }) : t('chat.app.placeholder.normal')
  $<HTMLButtonElement>('btn-plus').disabled = closed || recording
  const canVoice = Boolean(voice?.supported())
  $<HTMLButtonElement>('btn-voice').classList.toggle('hidden', !canVoice)
  const mic = $<HTMLButtonElement>('btn-voice')
  const listening = voice?.phase() === 'recording'
  mic.disabled = closed || (recording && !listening)
  mic.classList.toggle('is-on', listening)
  mic.setAttribute('aria-pressed', String(listening))
  mic.title = mic.ariaLabel = listening ? t('chat.app.mic_finish') : t('chat.page.voice')
  const canSend = Boolean(textBox().value.trim()) || Boolean(attachments?.hasReady(ui.space))
  $<HTMLButtonElement>('btn-send').disabled = closed || recording || Boolean(attachments?.uploading(ui.space)) || !canSend
}

// When a message takes one line more or less, the ones beside it are a whole line further on in one frame. They glide
// there instead: each is drawn where it was, and what is left of the way runs out. Measured from the side that keeps
// still: the lower edges at the newest message, the upper ones while reading further up.
const GLIDE = 60 // ms until about a third of the way is left
let gliding = new Map<string, { node: HTMLElement; edge: number; off: number }>()
let glideAt = 0
function glide() {
  const time = performance.now()
  const left = Math.exp(-Math.min(50, time - glideAt) / GLIDE)
  glideAt = time
  if (motion.reduced()) return false
  const { scrollTop: top, clientHeight: height } = $('stream')
  const next: typeof gliding = new Map()
  let moving = false
  const seen = kids($('rows')).filter((row) => row.dataset.motion && row.offsetTop < top + height * 1.5 && row.offsetTop + row.offsetHeight > top - height / 2)
  for (const node of seen) {
    const id = String(node.dataset.motion)
    const edge = node.offsetTop - top + (ui.follow ? node.offsetHeight : 0)
    const was = gliding.get(id)
    let off = was && !(place && !ui.follow && place.id === id) ? (was.off + was.edge - edge) * left : 0
    if (Math.abs(off) < 0.3 || Math.abs(off) > 120) off = 0
    if (off) moving = true
    next.set(id, { node, edge, off })
  }
  for (const [id, { node }] of gliding) if (next.get(id)?.node !== node) node.style.translate = ''
  for (const { node, off } of next.values()) node.style.translate = off ? `0 ${off.toFixed(2)}px` : ''
  gliding = next
  return moving
}
function stopGlide() {
  for (const { node } of gliding.values()) node.style.translate = ''
  gliding = new Map()
}

// change gives or takes room at the sides. While the directory and the panel move on their springs, the room they take
// is read from where they are on every frame, so the column in the middle widens or narrows along with them: its lines
// wrap anew as it goes, and nothing jumps.
let following = 0
let followed = { still: 0, late: undefined as Timer | undefined }
// change also starts the run, so that nothing is ever laid out as if the sides had arrived already.
function slideStage(change: () => void) {
  takeMark()
  steady = true
  change()
  const desk = $('desk')
  // A hidden window gets no frames; the sides still end where they were going. Each change gives them the time again,
  // so turning back while they move never cuts a spring short.
  const end = () => {
    cancelAnimationFrame(following)
    clearTimeout(followed.late)
    following = 0
    desk.classList.remove('is-sliding')
    if (steady) keepPlace()
    steady = false
    stopGlide()
    renderJump()
  }
  clearTimeout(followed.late)
  followed.late = setTimeout(end, 1500)
  followed.still = 0
  if (following) return
  desk.classList.add('is-sliding')
  const frame = () => {
    followed.still = motion.running('fold') || motion.running('panel') ? 0 : followed.still + 1
    if (steady) keepPlace()
    else stopGlide()
    const drifting = steady && glide()
    if (followed.still < 3 || drifting) following = requestAnimationFrame(frame)
    else end()
  }
  frame()
}

// The directory as a strip of icons. How far it is folded is one number, --fold: the styles make the directory's width,
// the entries, their words and the column beside it out of it, so they all change in the same frame and nothing slips.
const RAIL = 'pivoom_desktop_rail_v1'
let rail = localStorage.getItem(RAIL) === '1'
function placeRail() {
  const on = rail && !phone.matches
  $('desk').classList.toggle('with-rail', rail)
  $('nav-column').classList.toggle('is-rail', on)
  motion.stop('fold')
  motion.stop('nav')
}
function setRail(on: boolean) {
  if (phone.matches || on === rail) return
  rail = on
  localStorage.setItem(RAIL, on ? '1' : '0')
  const nav = $('nav-column')
  nav.classList.remove('is-rail')
  const [from, to] = on ? [0, motion.WHOLE] : [motion.WHOLE, 0]
  slideStage(() => {
    $('desk').classList.toggle('with-rail', on)
    motion.to('fold', $('desk'), { x: to }, { name: '--fold', from: { x: from }, spring: 'space', done: () => nav.classList.toggle('is-rail', rail) })
  })
  renderNav()
}

let panelShown: string | null = null

function renderPanel() {
  const open = ui.panel
  const panel = open && panels[open.kind]?.(open.id)
  const was = panelShown
  panelShown = open && panel ? `${open.kind}:${open.id}` : null
  if (panel) {
    $('panel-title').textContent = panel.title
    // A search in the panel shows what it finds while the user is still in it, but never in the middle of a word.
    swap($('panel-body'), panel.nodes, { keepText: (document.activeElement as HTMLElement | null)?.dataset.keeps === 'text' })
    $('desk').classList.toggle('with-browser', open.kind === 'browser')
    if (was && was !== panelShown) { $('panel-body').scrollTop = 0; motion.to('panel-body', $('panel-body'), {}, { from: { o: 0.2 }, spring: 'snap' }) }
  }
  if (Boolean(was) === Boolean(panel)) return
  slideStage(() => { $('desk').classList.toggle('with-panel', Boolean(panel)); showPanel(Boolean(panel)) })
  renderShade()
}

// The panel and the column beside it, moved by one number as well: --shown.
function showPanel(open: boolean) {
  const panel = $('panel')
  if (motion.reduced()) return motion.reveal('panel', panel, open)
  panel.inert = !open
  panel.classList.remove('hidden')
  const [from, to] = open ? [0, motion.WHOLE] : [motion.WHOLE, 0]
  motion.to('panel', $('desk'), { x: to }, { name: '--shown', from: { x: from }, spring: 'space', done: () => { panel.classList.toggle('hidden', !panelShown); panel.inert = false } })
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
export function setDialog(open: boolean, where?: { page?: string; focus?: string }) {
  if (open === dialog) return
  dialog = open
  if (open) settingsView.opened(where)
  const box = $('dialog')
  const entry = [...$('nav-foot').querySelectorAll<HTMLElement>('[data-key="settings"] .desk-mark')].map((node) => node.getBoundingClientRect())[0]
  if (entry?.width && (open || !phone.matches)) source = { x: entry.left + entry.width / 2, y: entry.top + entry.height / 2 }
  closeNav()
  const aim = () => { box.style.transformOrigin = `${source.x - box.offsetLeft}px ${source.y - box.offsetTop}px`; return 0.95 }
  if (open) renderDialog()
  motion.reveal('veil', $('veil'), open, { fade: true })
  motion.reveal('dialog', box, open, { y: 12, s: aim, fade: true, spring: 'space' })
  $('desk').inert = open
  if (open) settingsView.focusSearch()
  else (phone.matches ? $('menu') : $('nav-foot').querySelector<HTMLElement>('[data-key="settings"]'))?.focus({ preventScroll: true })
}
/** Opens settings at one page or setting; when they are open already, goes there. */
export function openSettings(where: { page?: string; focus?: string }) {
  if (dialog) settingsView.goTo(where)
  else setDialog(true, where)
}
function renderDialog() {
  // Settings cover the window; the way back names where the person was.
  const place = views[ui.view]?.title || titleOf(spaceOf())
  const back = $('dialog-close')
  back.querySelector('span')!.textContent = place ? t('chat.app.back.named', { place }) : t('chat.app.back.plain')
  back.title = t('chat.app.close_settings')
  if (!$('dialog-note').classList.contains('set-saved')) $('dialog-note').textContent = settingsView.note
  swap($('dialog-body'), settingsView.draw())
}

let viewShown: string | null = null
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
  const back = [...document.querySelectorAll<HTMLElement>('[data-key]')].find((node) => node.dataset.key === opener && !node.closest('[inert]'))
  ;(back || (views[ui.view] ? $('nav').querySelector<HTMLElement>('[aria-current]') : textBox()))?.focus({ preventScroll: true })
}

$<HTMLButtonElement>('btn-send').addEventListener('click', send)
$('jump').addEventListener('click', leap)
$('back-inbox').addEventListener('click', () => {
  const back = ui.returnTo
  if (back && typeof back === 'object' && back.kind === 'space') {
    if (spaceOf(back.spaceId)) openSpace(back.spaceId, { fromHistory: true })
    else { ui.returnTo = null; renderTop() }
    return
  }
  openView(typeof back === 'string' ? back : 'inbox')
})
$<HTMLButtonElement>('btn-private').addEventListener('click', () => {
  if (spaceOf()?.kind !== 'direct' || !canPrivateMemory()) return
  ui.privateNext[ui.space] = !ui.privateNext[ui.space]
  renderComposer()
  textBox().focus()
})
document.addEventListener('visibilitychange', () => { if (document.hidden) away = true; else load() })
// follow stays true while the reader is at the newest message; notices and the input growing must not break it.
for (const kind of ['wheel', 'pointerdown', 'keydown']) $('stream').addEventListener(kind, () => { steady = false }, { passive: true })
$('stream').addEventListener('scroll', () => {
  if (steady) return // the column is changing its width: the page scrolls, not the reader
  const before = ui.follow
  ui.follow = atBottom()
  // Away from the end without having gone up: a row took its real height below. That is not the reader leaving.
  if (before && !ui.follow && $('stream').scrollTop >= held - 1) { ui.follow = true; pin() }
  // Going up slowly keeps the mark where it was, so it adds up to leaving.
  if (ui.follow) { held = Math.max(before ? held : 0, $('stream').scrollTop); scrollMemory.clear(ui.space) }
  renderJump()
  if (ui.follow && !before) load()
  if (!ui.follow && $('stream').scrollTop < EDGE) earlier()
})
// A row off the screen is only guessed at until it is drawn, and then takes its real height: the end moves with it.
const keepEnd = new ResizeObserver(() => { if (steady || ui.follow) keepPlace() })
keepEnd.observe($('stream'))
keepEnd.observe($('rows'))
// Where the input floats over the stream, the last row must still clear it when it grows with a quote or more lines.
new ResizeObserver(() => {
  const height = $('composer').offsetHeight // 0 while another page is open
  if (height) $('talk').style.setProperty('--talk-foot', height + 'px')
}).observe($('composer'))
$('dialog-close').addEventListener('click', () => setDialog(false))
$('veil').addEventListener('click', () => setDialog(false))
$('menu').addEventListener('click', () => { setNav(true); $('nav').querySelector<HTMLElement>('[aria-current]')?.focus({ preventScroll: true }) })
$('shade').addEventListener('click', () => (navOpen() ? closeNav() : closePanel()))
$('toast').addEventListener('mouseenter', () => clearTimeout(toastTimer))
$('toast').addEventListener('mouseleave', () => hideToast(2000))
// A new window width changes the layout, not a choice: the drawer is put away and nothing slides.
phone.addEventListener('change', () => { placeRail(); $('nav-column').classList.add('is-away'); $('nav-column').inert = false; placePick(); renderShade() })
overlay.addEventListener('change', renderShade)
textBox().addEventListener('input', () => { edited(); updatePicker() })
textBox().addEventListener('click', updatePicker)
textBox().addEventListener('blur', () => { picker = null; renderPicker() })
$('picker').addEventListener('mouseleave', () => markPick(-1))
textBox().addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return
  if (picker && ['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(event.key)) {
    event.preventDefault()
    event.stopPropagation()
    const count = picker.options.length
    if (event.key === 'Escape') { picker = null; return renderPicker() }
    // With nobody marked, Enter or Tab inserts the first candidate right away.
    if (event.key === 'Enter' || event.key === 'Tab') return pick(Math.max(picker.at, 0))
    markPick(event.key === 'ArrowDown' ? (picker.at + 1) % count : (picker.at < 1 ? count : picker.at) - 1)
    $('picker').children[picker.at]?.scrollIntoView({ block: 'nearest' })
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
  onStreamRedraw: () => { if (ui.view === 'space') renderStream(); else if (ui.view === 'workbench') render() },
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
  // The shell does not offer voice yet; the demo page does.
  getVoice: () => (desktop as DesktopBridge & { voice?: unknown })?.voice,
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
    say(t('chat.app.saved_removed'), { action: { label: t('chat.app.undo'), run: () => { saved.add(item); render() } } })
  },
  onChange: () => render(),
})
if (desktop.browser) {
  let marks = ''
  const pane = web = createBrowserView({ bridge: desktop.browser, isBeside: () => ui.panel?.kind === 'browser', setBeside: showBrowser, close: closeBrowser })
  // Its page belongs to the shell; what the window shows of it is the same node every time.
  views.browser = { title: pane.title, subtitle: t('web.subtitle'), draw: () => [pane.pane], opened: () => queueMicrotask(pane.draw) }
  panels.browser = () => ({ title: pane.title, nodes: [pane.pane] })
  desktop.browser.onState(() => queueMicrotask(() => {
    const now = `${pane.news} ${pane.waiting}`
    if (now !== marks) { marks = now; renderNav() }
  }))
  // A link someone wrote opens beside the chat it stands in. With Ctrl it goes to the system's own browser.
  document.addEventListener('click', (event) => {
    const link = (event.target as HTMLElement | null)?.closest?.<HTMLAnchorElement>('a.md-link')
    if (!link || event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || !/^https?:/i.test(link.href)) return
    event.preventDefault()
    void pane.go(link.href)
    if (!webOpen()) showBrowser(true)
  })
}
quickJump = createQuickJump({
  core,
  has: (name: string) => (name === 'browser' ? Boolean(web) : has(name as Parameters<typeof has>[0])),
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
  findSettings: (query: string) => (has('getSettings') ? findSettings(query) : []),
  onOpenSetting: (id: string) => openSettings({ focus: id }),
  onToggleRail: () => setRail(!rail),
  isRail: () => rail,
})
quickJump.recordVisit(ui.space)
$<HTMLButtonElement>('btn-plus').addEventListener('click', openPlusMenu)
$<HTMLButtonElement>('btn-voice').addEventListener('click', () => voice.toggle())
  setIcon($('btn-plus'), 'plus', t('chat.app.more_input'))
  setIcon($('btn-send'), 'send', t('chat.page.send'))
$('dialog-close').replaceChildren(icon('chevronLeft'), el('span'))
settingsView.mount()
textBox().addEventListener('paste', (event) => attachments.handlePaste(event))
attachments.bindDrop($('stage'), document.querySelector('.composer-box'))
registerPopupCloser(() => quickJump.close(true) || closeLightbox() || closeMenu(true) || voice.cancel())
function stepSpace(delta: number) {
  const buttons = [...$('nav').querySelectorAll<HTMLElement>('button.desk-item--main[data-key^="s:"]')]
  if (buttons.length < 2) return
  const index = ui.view === 'space' ? buttons.findIndex((node) => node.dataset.key === 's:' + ui.space) : -1
  const next = index < 0 ? (delta > 0 ? 0 : buttons.length - 1) : (index + delta + buttons.length) % buttons.length
  const key = buttons[next]?.dataset.key
  if (key) openSpace(key.slice(2))
}
document.addEventListener('keydown', (event) => {
  if (event.isComposing || event.keyCode === 229) return
  const ctrl = event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey
  const key = event.key.toLowerCase()
  if (ctrl && key === 'b') { event.preventDefault(); return dialog ? undefined : setRail(!rail) }
  if (ctrl && key === 'k') {
    event.preventDefault()
    // In settings it finds settings.
    if (dialog) return settingsView.focusSearch()
    if (quickJump.isOpen()) quickJump.close(true)
    else quickJump.open(document.activeElement)
    return
  }
  // The search box in the directory gave way to quick jump (12-18); Ctrl+F opens it too.
  if (ctrl && key === 'f') { event.preventDefault(); if (dialog) return settingsView.focusSearch(); if (!dialog && !quickJump.isOpen()) quickJump.open(document.activeElement); return }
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
  if (closeDemoPreview()) { event.preventDefault(); return }
  if (renaming) { event.preventDefault(); cancelInlineRename(); return }
  if (popupCloser?.()) { event.preventDefault(); return }
  if (picker) { event.preventDefault(); picker = null; renderPicker(); textBox().focus(); return }
  if (dialog) { event.preventDefault(); if (!settingsView.onEscape()) setDialog(false); return }
  if (navOpen()) { event.preventDefault(); closeNav(); $('menu').focus(); return }
  // One whose work has ended meanwhile has no form any more.
  const amending = ui.amends[ui.space]
  if (ui.view === 'space' && amending && $('rows').querySelector('.desk-amend')) {
    event.preventDefault()
    const attemptId = amending.id
    delete ui.amends[ui.space]
    renderStream()
    $('stream').querySelector<HTMLElement>(`[data-amend="${CSS.escape(attemptId)}"]`)?.focus({ preventScroll: true })
    return
  }
  if (ui.view === 'space' && ui.replyTo && document.activeElement === textBox()) {
    event.preventDefault()
    ui.replyTo = null
    saveDraft()
    renderComposer()
    return
  }
  if (views[ui.view]?.onEscape?.()) { event.preventDefault(); return }
  if (ui.panel) { event.preventDefault(); closePanel(); return }
  if (TRANSIENT.has(ui.view)) { event.preventDefault(); exitTransientView() }
})

core.onState((state) => { setCore(state); render(); if (state.status === 'ready') { load(); flush() } })
core.onEvent((event) => {
  if (event.type === 'draining') return
  if (event.type === 'space.changed' && event.reason === 'deleted') {
    if (event.space_id) evictDeletedSpace(event.space_id)
    scheduleLoad()
    return
  }
  // Every few words of a member at work: only its own line changes, never the whole page.
  if (event.type === 'space.changed' && event.reason === 'process' && has('listProcess')) {
    if (event.space_id === ui.space) scheduleProcess()
    views[ui.view]?.stepped?.(event.space_id)
  } else scheduleLoad()
})
core.onWaiting(() => scheduleLoad())
// Answered in the platform first: the card goes, and a line says where it went.
core.onElsewhere?.((done) => { say(t('chat.app.elsewhere_done', { name:nameOf(done.member_id), platform:platformName(done.platform) })) })
// A notice or the tray was clicked. The card stands at the end of what was said there.
core.onShowRequest?.(({ space_id }) => { if (ui.space !== space_id || ui.view !== 'space') openSpace(space_id); ui.follow = true; renderStream() })
core.onWords?.((said) => {
  if (said.delivered) return post({ space_id: said.space_id, member_id: said.member_id, body: besideText(said) })
  // Nothing is known to have been decided, so nothing is said either.
  keep(said.space_id, said.words)
})
// Emergency safe-mode shortcut (Ctrl+Shift+Alt+R): always bound in capture phase so broken custom CSS can never lock the user out.
window.addEventListener('keydown', (event) => {
  if (event.ctrlKey && event.shiftKey && event.altKey && !event.metaKey && event.key.toLowerCase() === 'r') {
    event.preventDefault()
    event.stopImmediatePropagation()
    enterSafeThemeMode()
    say(t('chat.app.safe_mode_entered'), { duration: 5000 })
    render()
  }
}, true)

onThemeScriptError((msg) => say(msg, { duration: 6000 }))
initTheme()
if (isSafeThemeRequested()) {
  queueMicrotask(() => say(t('chat.app.safe_mode_started'), { duration: 5000 }))
}
onThemeChange(() => { placeRail(); if (ui.space) render() })
onAvatarPacksChange(() => { rowNodeCache.clear(); render() })
void initAvatarPacks()
readDraft()
// The widths the user gave the directory and the side panel, and the edges to drag them by.
// Dragging an edge: the same place is kept as when a side opens or closes.
const resized = () => { takeMark(); steady = true; keepPlace(); requestAnimationFrame(() => { if (!following) steady = false }) }
for (const side of [NAV, PANEL, BROWSER]) setWidth($('desk'), side, readWidth(side), null)
$('nav-column').append(resizer($('desk'), NAV, resized))
$('panel').append(resizer($('desk'), PANEL, resized), resizer($('desk'), BROWSER, resized))
placeRail()
setCore(await core.getState() || ui.core, true)
render()
if (ui.core.status === 'ready') { load(); flush() }
