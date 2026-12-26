// Goals, to-dos and ideas on the workbench. An idea only stands there; a to-do waits for somebody; a goal holds both
// together with the matters under way. Members are called when the user sends an idea to a room, starts a to-do, or has a goal arranged.
import type { BoardChange, BoardGoal, BoardIdea, BoardItem, BoardTodo, BoardView, DesktopBridge, MemberId, SpaceId, WorkbenchEntry } from '../../../shared/index.mts'
import { generateClientRequestId } from '../draft-store.js'
import { has, memberOf, nameOf, openMessage, openSpace, render, say, spaceOf, titleOf, ui } from './app.ts'
import { goalStand, goalTree, heldBy, linesOf, type GoalNode } from './board-model.ts'
import { avatar, button, el, type Child } from './dom.ts'
import { awayButton, folderButton } from './folders.ts'
import { icon, iconButton } from './icons.ts'
import { openMenu } from './menu.js'
import { errorText, timeText } from './view.js'
import { list, t, tr } from '../i18n/index.ts'

const core = (window as unknown as { desktop: DesktopBridge }).desktop.core
const HERE = { fromWorkbench: true }
const NONE: BoardView = { goals: [], todos: [], ideas: [] }
let board = NONE
let error = ''
let busy = false
const opened = new Set<string>()
const folds = { shelved: false, goals: false, ideas: false }
// Set aside or resumed, a goal takes matters along that the rest of the workbench shows.
let moved: () => unknown = () => {}
export const onBoardMoved = (run: () => unknown) => { moved = run }
export const boardNow = () => board

export async function readBoard() {
  if (!has('getBoard')) return
  const result = await core.getBoard()
  if (result.ok) { board = result.data; error = '' } else error = errorText(result.error)
  if (ui.view === 'workbench') render()
}
export const boardProblem = () => (error ? el('p', { className: 'desk-problem', role: 'alert' }, error) : null)

async function change(input: BoardChange) {
  if (busy) return null
  busy = true
  render()
  const result = await core.controlBoard(input)
  busy = false
  if (!result.ok && result.error !== 'cancelled') say(errorText(result.error))
  await readBoard()
  // Refused because it had moved on: what is typed stays, and the next try is on what is there now.
  if (!result.ok && draft?.item) { const now = [...board.goals, ...board.todos, ...board.ideas].find((one) => one.item_id === draft!.item!.item_id); if (now) draft.item = now }
  await moved()
  return result.ok ? result.data : null
}

// ---- one form at a time, open where its button was ----

type Draft = {
  key: string; kind: 'todo' | 'goal' | 'talk' | 'drop'; item: BoardItem | null; text: string; done: string; goal: string; who: string; place: string
  external: boolean; from: BoardIdea | null; members: MemberId[]; id: string; sent: string
}
let draft: Draft | null = null
const places = () => ui.spaces.filter((space) => space.kind !== 'direct' && space.state === 'active')
const lobby = () => ui.spaces.find((space) => space.kind === 'lobby')?.space_id ?? ''
const peopleOf = (id: string) => {
  const place = spaceOf(id as SpaceId)
  return ui.roster.filter((member) => member.state !== 'unavailable' && (place?.kind === 'lobby' || place?.member_ids?.includes(member.member_id)))
}
function open(key: string, kind: Draft['kind'], fields: Partial<Draft> = {}) {
  draft = { key, kind, item: null, text: '', done: '', goal: '', who: '', place: lobby(), external: false, from: null, members: [], id: '', sent: '', ...fields }
  render()
  const field = document.querySelector<HTMLElement>('.desk-board-form textarea, .desk-board-form input, .desk-board-form select')
  field?.focus({ preventScroll: true })
  field?.scrollIntoView({ block: 'nearest' })
}
const close = () => { (document.activeElement as HTMLElement | null)?.blur(); draft = null; render() }
/** The same request sent twice must not make two things. */
function requestOf(fields: object) {
  const sent = JSON.stringify(fields)
  if (draft!.sent !== sent) Object.assign(draft!, { sent, id: generateClientRequestId() })
  return draft!.id
}
const valueOf = (event: Event) => (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value
const labelled = (label: string, field: Child) => el('label', {}, label, field)
const select = (label: string, key: string, value: string, options: [string, string][], pick: (value: string) => void) =>
  labelled(label, el('select', { className: 'desk-field', 'aria-label': label, data: { key }, onchange: (event: Event) => { pick(valueOf(event)); render() } },
    options.map(([id, text]) => el('option', { value: id, selected: id === value }, text))))
const area = (label: string, key: string, name: 'text' | 'done', hint: string, rows: number, required = false) =>
  labelled(label, el('textarea', { className: 'desk-field', rows, maxLength: name === 'done' ? 4000 : draft!.kind === 'goal' ? 240 : 500, required, value: draft![name], placeholder: hint, data: { key }, oninput: (event: Event) => { if (draft) draft[name] = valueOf(event) } }))

async function submit(start = false) {
  const now = draft
  if (!now || busy) return
  ;(document.activeElement as HTMLElement | null)?.blur()
  const { item, text, from } = now
  if (now.kind === 'talk' && item) {
    const fields = { item_id: item.item_id, generation: item.generation, space_id: now.place as SpaceId, body: text.trim(), mentioned_member_ids: now.members }
    const done = await change({ action: 'talk', client_request_id: requestOf(fields), ...fields })
    if (!done) return
    draft = null
    render()
    const { message } = done
    return say(t('board.talk.sent', { place: titleOf(spaceOf(fields.space_id)) }), message ? { action: { label: t('board.talk.see'), run: () => openMessage(fields.space_id, message.message_id, HERE) } } : {})
  }
  if (now.kind === 'drop' && item) {
    const done = await change({ action: 'drop', item_id: item.item_id, generation: item.generation, ...(text.trim() ? { reason: text.trim() } : {}) })
    if (!done) return
    draft = null
    render()
    const gone = done.item
    return say(t('board.dropped', { title: item.text }), gone ? { action: { label: t('board.undo'), run: () => change({ action: 'reopen', item_id: gone.item_id, generation: gone.generation }) } } : {})
  }
  if (!text.trim()) return
  const done = linesOf(now.done)
  if (now.kind === 'goal') {
    const fields = { text: text.trim(), done, lead_id: (now.who || null) as MemberId | null, parent_id: now.goal || null }
    const made = await change(item ? { action: 'edit', item_id: item.item_id, generation: item.generation, ...fields } : { action: 'goal', client_request_id: requestOf(fields), space_id: now.place as SpaceId, ...fields })
    if (made) close()
    return
  }
  if (start && !now.who) return say(t('board.todo.need_who'))
  const fields = { text: text.trim(), done, goal_id: now.goal || null, owner_id: (now.who || null) as MemberId | null, external: now.external }
  const made = await change(item ? { action: 'edit', item_id: item.item_id, generation: item.generation, ...fields }
    : { action: 'todo', client_request_id: requestOf(fields), space_id: now.place as SpaceId, ...(from ? { from: from.item_id } : {}), ...fields })
  if (!made?.item) return
  draft = null
  if (start) return begin(made.item as BoardTodo, now.who as MemberId)
  render()
  if (!item) say(t('board.todo.keep_told'))
}

function form(key: string): HTMLElement | null {
  if (!draft || draft.key !== key) return null
  const { kind, item, place, who } = draft
  const people = peopleOf(place)
  const go = (label: string, props: object = {}, className = 'btn-primary') => button(t(busy ? 'board.saving' : label), null, className, { type: 'submit', disabled: busy, ...props })
  const buttons = (...nodes: Child[]) => el('div', { className: 'desk-row' }, nodes, button(t('panels.cancel'), close, 'btn-secondary'))
  const wrap = (...nodes: Child[]) => el('form', { className: 'desk-card desk-form desk-newp desk-board-form', data: { motion: 'form:' + key }, onsubmit: (event) => { event.preventDefault(); void submit() } }, nodes)
  // A place already chosen elsewhere stays in the list, so the form never moves something by itself.
  const spots = (now: string): [string, string][] => [...(places().some((space) => space.space_id === now) ? [] : [spaceOf(now as SpaceId)].filter((space) => space !== undefined)), ...places()].map((space) => [space!.space_id, titleOf(space)])
  if (kind === 'drop') return wrap(labelled(t('board.drop_why'), el('input', { className: 'desk-field', value: draft.text, maxLength: 240, data: { key: 'bf-why' }, oninput: (event: Event) => { if (draft) draft.text = valueOf(event) } })), buttons(go('board.drop')))
  if (kind === 'talk') {
    const pick = (member: (typeof people)[number]) => {
      const on = draft!.members.includes(member.member_id)
      return el('button', { type: 'button', className: 'desk-timer-pick' + (on ? ' is-on' : ''), 'aria-pressed': String(on), data: { key: 'bf-with:' + member.member_id }, onclick: () => { draft!.members = on ? draft!.members.filter((id) => id !== member.member_id) : [...draft!.members, member.member_id]; render() } }, avatar(member), member.display_name)
    }
    return wrap(select(t('board.talk.place'), 'bf-place', place, spots(place), (value) => { draft!.place = value; draft!.members = draft!.members.filter((id) => peopleOf(value).some((member) => member.member_id === id)) }),
      el('fieldset', {}, el('legend', {}, t('board.talk.who')), el('div', { className: 'desk-timer-picks' }, people.map(pick))),
      area(t('board.talk.words'), 'bf-text', 'text', t('board.talk.words_hint'), 2),
      buttons(go('board.talk.send', { lead: icon('send', 14) })))
  }
  const goals = board.goals.filter((goal) => goal.state === 'active' && goal.item_id !== item?.item_id || goal.item_id === draft!.goal)
  const whoLabel = t(kind === 'goal' ? 'board.goal.lead' : 'board.todo.who')
  const known: [string, string][] = who && !people.some((member) => member.member_id === who) ? [[who, nameOf(who as MemberId)]] : []
  const chooseWho = select(whoLabel, 'bf-who', who, [['', t(kind === 'goal' ? 'board.goal.no_lead' : 'board.todo.anyone')], ...known, ...people.map((member): [string, string] => [member.member_id, member.display_name])], (value) => { draft!.who = value })
  const choosePlace = item ? null : select(t('board.todo.place'), 'bf-place', place, spots(place), (value) => { draft!.place = value; if (!peopleOf(value).some((member) => member.member_id === who)) draft!.who = '' })
  if (kind === 'goal') return wrap(area(t('board.goal.what'), 'bf-text', 'text', t('board.goal.what_hint'), 2, true), area(t('board.goal.done'), 'bf-done', 'done', '', 2),
    el('div', { className: 'desk-newp__pair' }, goals.length ? select(t('board.goal.parent'), 'bf-goal', draft.goal, [['', t('board.goal.no_parent')], ...goals.map((goal): [string, string] => [goal.item_id, goal.text])], (value) => { draft!.goal = value }) : null, chooseWho, choosePlace),
    buttons(go('board.save')))
  return wrap(area(t('board.todo.what'), 'bf-text', 'text', t('board.todo.what_hint'), 2, true), area(t('board.todo.done'), 'bf-done', 'done', '', 2),
    el('div', { className: 'desk-newp__pair' }, chooseWho, goals.length ? select(t('board.todo.goal'), 'bf-goal', draft.goal, [['', t('board.todo.no_goal')], ...goals.map((goal): [string, string] => [goal.item_id, goal.text])], (value) => { draft!.goal = value }) : null, choosePlace),
    el('label', { className: 'desk-check' }, el('input', { type: 'checkbox', checked: draft.external, data: { key: 'bf-out' }, onchange: (event: Event) => { if (draft) draft.external = (event.target as HTMLInputElement).checked } }), t('board.todo.external')),
    buttons(go(item ? 'board.save' : 'board.todo.keep'), item ? null : button(t('board.todo.start'), () => { if (draft?.text.trim()) void submit(true) }, 'btn-secondary', { disabled: busy, data: { key: 'bf-start' } })))
}

// ---- parts ----

const tag = (text: string, kind = 'neutral') => el('span', { className: 'desk-mem-tag desk-mem-tag--' + kind }, text)
const chip = (text: string) => el('span', { className: 'desk-wb-chip' }, text)
const byName = (id: MemberId | null) => (id ? nameOf(id) : t('board.you'))
const meta = (...parts: Child[]) => el('div', { className: 'desk-row desk-board-meta' }, parts)
const person = (id: MemberId) => { const who = memberOf(id); return el('span', { className: 'desk-wb-person' }, who ? avatar(who) : null, el('strong', {}, nameOf(id))) }
const placeLink = (space_id: SpaceId, key: string) => (spaceOf(space_id) ? button(titleOf(spaceOf(space_id)), () => openSpace(space_id, HERE), 'desk-act', { lead: icon(spaceOf(space_id)!.kind === 'direct' ? 'chat' : 'room', 14), data: { key } }) : null)
const words = (item: BoardItem) => (item.message_id ? iconButton('quote', t('board.idea.see_words'), () => openMessage(item.space_id, item.message_id!, HERE), 'desk-icon', { data: { key: 'b-src:' + item.item_id } }) : null)
const dropButton = (item: BoardItem) => iconButton('trash', t('board.drop'), () => open('drop:' + item.item_id, 'drop', { item }), 'desk-icon', { data: { key: 'b-drop:' + item.item_id } })
const plain = (item: BoardItem, action: 'agree' | 'agree_all' | 'allow' | 'reopen' | 'reached' | 'resume' | 'release' | 'shelve') => change({ action, item_id: item.item_id, generation: item.generation } as BoardChange)
const fold = (name: keyof typeof folds, label: string) => el('button', { type: 'button', className: 'desk-act desk-wb-fold', 'aria-expanded': String(folds[name]), data: { key: 'b-fold:' + name }, onclick: () => { folds[name] = !folds[name]; render() } }, icon('chevronRight', 14), label)

async function aside(item: BoardGoal | BoardTodo, on: boolean) {
  const done = await plain(item, on ? 'shelve' : 'resume')
  if (done?.item) say(t(on ? 'board.told.shelved' : 'board.told.resumed', { title: item.text }), on ? { action: { label: t('board.undo'), run: () => aside(done.item as BoardGoal, false) } } : {})
}
/** Set aside itself, it can be resumed; set aside with what is above, it can be let go on alone. */
const asideButton = (item: BoardGoal | BoardTodo) => {
  const key = { data: { key: 'b-hold:' + item.item_id }, disabled: busy }
  if (!item.held) return iconButton('groupArchive', t(item.kind === 'goal' ? 'board.shelve_goal' : 'board.shelve'), () => aside(item, true), 'desk-icon', key)
  const own = heldBy(item, board.goals).own
  return iconButton('play', t(own ? 'board.resume' : 'board.release'), () => (own ? aside(item, false) : plain(item, 'release')), 'desk-icon desk-icon--go', key)
}
function whyHeld(item: Parameters<typeof heldBy>[0]) {
  const { own, reason, goal } = heldBy(item, board.goals)
  return [own || !goal ? '' : t('board.shelved_with', { goal }), reason ? t('board.shelved_why', { reason }) : ''].filter(Boolean).join(' · ')
}

/** From the inbox as well, where only its number and its state are known. */
export const allowTodo = (item_id: string, generation: number) => change({ action: 'allow', item_id, generation })
/** What becomes of a to-do members are put to by themselves. */
const standText = ({ stand }: BoardTodo) => (stand ? t('board.stand.' + stand.why, { name: stand.who ? nameOf(stand.who) : '' }) : '')

// ---- to-dos ----

async function begin(todo: BoardTodo, who: MemberId) {
  const done = await change({ action: 'start', client_request_id: generateClientRequestId(), item_id: todo.item_id, generation: todo.generation, owner_id: who })
  if (done) say(t('board.todo.started', { name: nameOf(who) }))
}
const startTodo = (todo: BoardTodo) => (event: MouseEvent) => {
  const people = peopleOf(todo.space_id)
  if (todo.owner_id && people.some((member) => member.member_id === todo.owner_id)) return void begin(todo, todo.owner_id)
  const anchor = event.currentTarget as Element
  openMenu({ anchor, opener: anchor, label: t('board.todo.start_who'), items: people.map((member) => ({ label: member.display_name, action: () => begin(todo, member.member_id) })) })
}
const goalName = (id: string | null | undefined) => board.goals.find((goal) => goal.item_id === id)?.text ?? ''

/** `first`: the to-do in front, before which this one can be put. */
export function todoCard(todo: BoardTodo, first?: BoardTodo) {
  const asking = todo.state === 'proposed'
  return [el('article', { className: 'desk-card desk-board-item' + (todo.held ? ' is-held' : ''), data: { motion: 'todo:' + todo.item_id } },
    el('div', { className: 'desk-wb-work__head' },
      asking ? tag(t('board.proposed'), 'warn') : todo.held ? tag(t('board.shelved')) : null,
      el('h4', { className: 'desk-wb-work__title' }, todo.text),
      el('div', { className: 'desk-wb-work__tools' },
        todo.stand?.why === 'ask' ? iconButton('check', t('board.allow'), () => plain(todo, 'allow'), 'desk-icon desk-icon--go', { disabled: busy, data: { key: 'b-allow:' + todo.item_id } })
          : asking || todo.held ? null : iconButton('play', t('board.todo.start'), startTodo(todo), 'desk-icon desk-icon--go', { disabled: busy || !peopleOf(todo.space_id).length, data: { key: 'b-go:' + todo.item_id } }),
        first && !asking && !todo.held && first !== todo ? iconButton('pinTop', t('board.todo.first'), () => change({ action: 'edit', item_id: todo.item_id, generation: todo.generation, before: first.item_id }), 'desk-icon', { data: { key: 'b-top:' + todo.item_id } }) : null,
        words(todo),
        folderButton(todo, todo.item_id),
        iconButton('pencil', t('board.edit'), () => open('edit:' + todo.item_id, 'todo', { item: todo, text: todo.text, done: todo.done.join('\n'), goal: todo.goal_id ?? '', who: todo.owner_id ?? '', place: todo.space_id, external: todo.external }), 'desk-icon', { data: { key: 'b-edit:' + todo.item_id } }),
        asking ? null : asideButton(todo),
        asking ? null : dropButton(todo))),
    todo.done.length ? el('p', { className: 'desk-wb-stand' }, t('board.todo.wants', { list: list(todo.done) })) : null,
    todo.held && whyHeld(todo) ? el('p', { className: 'desk-wb-stand' }, whyHeld(todo)) : null,
    todo.stand ? el('p', { className: 'desk-wb-stand' + (todo.stand.why === 'ask' ? ' desk-wb-stand--warn' : '') }, standText(todo)) : null,
    meta(todo.owner_id ? chip(t('board.todo.for', { name: nameOf(todo.owner_id) })) : null, goalName(todo.goal_id) ? chip(goalName(todo.goal_id)) : null, todo.external ? chip(t('board.todo.external')) : null,
      placeLink(todo.space_id, 'b-sp:' + todo.item_id), el('span', { className: 'desk-item__state' }, [asking ? t('board.proposed_by', { name: byName(todo.by) }) : byName(todo.by), timeText(todo.created_at)].join(' · '))),
    asking ? agreeRow(todo) : null),
  form('edit:' + todo.item_id), form('drop:' + todo.item_id)]
}
const agreeRow = (item: BoardGoal | BoardTodo) => el('div', { className: 'desk-row' },
  button(t('board.agree'), () => plain(item, 'agree'), 'btn-primary', { disabled: busy, data: { key: 'b-yes:' + item.item_id } }),
  button(t('board.drop'), () => open('drop:' + item.item_id, 'drop', { item }), 'btn-secondary', { data: { key: 'b-no:' + item.item_id } }))

export const newTodo = (place = '') => open('new-todo', 'todo', { place: place || lobby() })
export const todoForm = () => form('new-todo')

// ---- a matter under way: its goal, and setting it aside ----

export function workTools(item: WorkbenchEntry): Child[] {
  if (!has('controlBoard') || item.step || ['verified', 'closed'].includes(item.state)) return []
  const goals = board.goals.filter((goal) => goal.state === 'active')
  const at = { work_id: item.work_id, space_id: item.space_id, generation: item.generation }
  const now = goalName(item.goal_id)
  const hang = (goal_id: string | null) => change({ action: 'attach', ...at, goal_id })
  return [
    goals.length ? iconButton('target', now ? t('board.goal.attach_now', { goal: now }) : t('board.goal.attach'), (event) => { const anchor = event.currentTarget as Element; openMenu({ anchor, opener: anchor, label: t('board.goal.attach'), items: [...goals.filter((goal) => goal.item_id !== item.goal_id).map((goal) => ({ label: goal.text, action: () => hang(goal.item_id) })), item.goal_id ? '---' : null, item.goal_id ? { label: t('board.goal.detach'), action: () => hang(null) } : null] }) }, 'desk-icon', { data: { key: 'b-goal:' + item.work_id } }) : null,
    item.held ? null : iconButton('groupArchive', t('board.shelve'), async () => { if (await change({ action: 'shelve', ...at })) say(t('board.told.shelved', { title: tr(item.title) })) }, 'desk-icon', { disabled: busy, data: { key: 'b-hold:' + item.work_id } }),
  ]
}
export const goalChip = (item: WorkbenchEntry) => (goalName(item.goal_id) ? chip(goalName(item.goal_id)) : null)

/** What is set aside takes one line each: why, and the button that lets it go on. */
export function shelvedSection(works: WorkbenchEntry[], todos: BoardTodo[]) {
  if (!works.length && !todos.length) return null
  const row = (id: string, title: string, why: string, ...acts: Child[]) => el('li', { className: 'desk-wb-over', data: { workId: id } },
    el('span', { className: 'desk-wb-over__title', title }, title), why ? el('span', { className: 'desk-wb-event__meta desk-board-why', title: why }, why) : null, acts)
  const ofWork = (item: WorkbenchEntry) => {
    const own = heldBy(item, board.goals).own
    return row(item.work_id, tr(item.title), whyHeld(item),
      iconButton('quote', t('bench.ui.view_source'), () => openMessage(item.origin.space_id, item.origin.message_id, HERE), 'desk-icon', { data: { key: 'wb-src:' + item.work_id } }),
      iconButton('play', t(own ? 'board.resume' : 'board.release'), () => change({ action: own ? 'resume' : 'release', work_id: item.work_id, space_id: item.space_id, generation: item.generation }), 'desk-icon desk-icon--go', { disabled: busy, data: { key: 'b-hold:' + item.work_id } }))
  }
  return el('section', { className: 'desk-wb-sec', data: { group: 'shelved' } }, fold('shelved', t('board.shelved_count', { count: works.length + todos.length })),
    folds.shelved ? el('ul', { className: 'desk-list desk-wb-overs' }, works.map(ofWork), todos.map((todo) => row(todo.item_id, todo.text, whyHeld(todo), asideButton(todo)))) : null)
}

// ---- goals ----

const goalForm = (goal: BoardGoal) => open('edit:' + goal.item_id, 'goal', { item: goal, text: goal.text, done: goal.done.join('\n'), goal: goal.parent_id ?? '', who: goal.lead_id ?? '', place: goal.space_id })
async function reach(goal: BoardGoal) {
  const done = await plain(goal, 'reached')
  if (done?.item) say(t('board.goal.reached') + ' · ' + goal.text, { action: { label: t('board.undo'), run: () => plain(done.item!, 'reopen') } })
}
const goalTools = (goal: BoardGoal) => [
  goal.held ? null : iconButton('plus', t('board.goal.new_under') + ' / ' + t('board.todo.new'), (event) => { const anchor = event.currentTarget as Element; openMenu({ anchor, opener: anchor, label: t('board.goal.new_under'), items: [
    { label: t('board.todo.new'), action: () => open('under:' + goal.item_id, 'todo', { goal: goal.item_id, place: goal.space_id }) },
    { label: t('board.goal.new_under'), action: () => open('under:' + goal.item_id, 'goal', { goal: goal.item_id, who: goal.lead_id ?? '', place: goal.space_id }) }] }) }, 'desk-icon', { data: { key: 'b-add:' + goal.item_id } }),
  iconButton('pencil', t('board.edit'), () => goalForm(goal), 'desk-icon', { data: { key: 'b-edit:' + goal.item_id } }),
  folderButton(goal, goal.item_id),
  goal.held ? asideButton(goal) : null,
  // What ends or stops a goal is one step further away than what is used every day.
  iconButton('more', t('board.more'), (event) => { const anchor = event.currentTarget as Element; openMenu({ anchor, opener: anchor, label: t('board.more'), items: [
    goal.message_id ? { label: t('board.idea.see_words'), action: () => openMessage(goal.space_id, goal.message_id!, HERE) } : null,
    goal.held ? null : { label: t('board.goal.reached_mark'), action: () => reach(goal) },
    goal.held ? null : { label: t('board.shelve_short'), action: () => aside(goal, true) },
    '---',
    { label: t('board.drop'), danger: true, action: () => open('drop:' + goal.item_id, 'drop', { item: goal }) },
  ] }) }, 'desk-icon', { disabled: busy, data: { key: 'b-more:' + goal.item_id } }),
]
/** Members are put to what is settled under it. A smaller goal follows the one above. */
async function setAuto(goal: BoardGoal, auto: boolean) {
  const done = await change({ action: 'edit', item_id: goal.item_id, generation: goal.generation, auto })
  if (done) say(auto ? t('board.auto.told_on', { title: goal.text }) : t('board.auto.told_off'))
}
function autoSwitch(goal: BoardGoal, deep: boolean) {
  if (goal.arranged && !goal.auto) return chip(t('board.auto.above'))
  if (deep && !goal.auto) return null
  return el('label', { className: 'desk-board-auto', title: t('board.auto.hint') }, t('board.auto'), el('span', { className: 'desk-switch' },
    el('input', { type: 'checkbox', role: 'switch', checked: goal.auto, disabled: busy, 'aria-label': t('board.auto'), data: { key: 'b-auto:' + goal.item_id }, onchange: (event: Event) => { const on = (event.target as HTMLInputElement).checked; (event.target as HTMLElement).blur(); void setAuto(goal, on) } }), el('span', { 'aria-hidden': 'true' })))
}
/** Why nothing new begins under a goal although it is switched on; the one thing the user can do about comes first. */
function autoStand(goal: BoardGoal, todos: BoardTodo[]) {
  if (!goal.arranged || goal.held) return null
  const found = (['stopped', 'ask', 'nobody', 'busy'] as const).map((why) => todos.find((todo) => todo.stand?.why === why)).find(Boolean)
  if (found) return el('p', { className: 'desk-wb-stand' + (['stopped', 'ask'].includes(found.stand!.why) ? ' desk-wb-stand--warn' : '') }, (found.stand!.why === 'stopped' ? '' : found.text + ' · ') + standText(found))
  return goal.lead_id || goal.progress.total ? null : el('p', { className: 'desk-wb-stand' }, t('board.auto.no_lead'))
}
/** All that was put up under a goal: read here, agreed to with one word. */
function proposedUnder(node: GoalNode) {
  const ids = new Set<string>()
  const walk = ({ goal, under }: GoalNode) => { ids.add(goal.item_id); under.forEach(walk) }
  walk(node)
  const todos = board.todos.filter((todo) => todo.state === 'proposed' && todo.goal_id && ids.has(todo.goal_id))
  const count = todos.length + [...ids].filter((id) => id !== node.goal.item_id && board.goals.some((goal) => goal.item_id === id && goal.state === 'proposed')).length
  if (!count) return null
  return el('div', { className: 'desk-board-notes desk-board-asked' }, el('p', { className: 'desk-wb-stand' }, t('board.agree_all_count', { count })),
    todos.length ? el('ul', { className: 'desk-list desk-wb-overs' }, todos.map((todo) => el('li', { className: 'desk-wb-over' }, tag(t('board.proposed'), 'warn'), el('span', { className: 'desk-wb-over__title', title: todo.text }, todo.text),
      todo.external ? el('span', { className: 'desk-wb-event__meta' }, t('board.todo.external')) : null))) : null,
    el('div', { className: 'desk-row' }, button(t('board.agree_all'), async () => { if (await plain(node.goal, 'agree_all')) say(t('board.auto.told_on', { title: node.goal.text })) }, 'btn-primary', { disabled: busy, data: { key: 'b-all:' + node.goal.item_id } })))
}
const progressText = ({ progress }: BoardGoal) => (progress.total ? t('board.goal.progress', { done: progress.done, total: progress.total }) : t('board.goal.nothing'))

type Shown = { works: WorkbenchEntry[]; stops: (item: WorkbenchEntry) => boolean; stand: (item: WorkbenchEntry) => string; state: (item: WorkbenchEntry) => [string, string]; look: (item: WorkbenchEntry) => void }

function goalCard(node: GoalNode, shown: Shown, deep = 0): Child {
  const { goal, under } = node
  const id = goal.item_id
  const asking = goal.state === 'proposed'
  const stand = goalStand(node, shown.works, board.todos, shown.stops)
  const isOpen = opened.has(id)
  const { total, done } = goal.progress
  const [stuck] = stand.stuck
  const own = { works: stand.works.filter((item) => item.goal_id === id), todos: stand.todos.filter((todo) => todo.goal_id === id) }
  const count = own.works.length + own.todos.length
  return el(deep ? 'div' : 'article', { className: deep ? 'desk-board-sub' : 'desk-card desk-board-goal' + (goal.held ? ' is-held' : ''), data: { motion: 'goal:' + id } },
    el('div', { className: 'desk-wb-work__head' },
      deep ? icon('target', 14) : null,
      asking ? tag(t('board.proposed'), 'warn') : goal.held ? tag(t('board.shelved')) : null,
      el('h4', { className: 'desk-wb-work__title' }, goal.text),
      asking ? null : el('div', { className: 'desk-wb-work__tools' }, goalTools(goal))),
    goal.done.length ? el('p', { className: 'desk-wb-stand' }, t('board.todo.wants', { list: list(goal.done) })) : null,
    asking || deep && !goal.lead_id && !goal.arranged ? null : meta(goal.lead_id ? chip(t('board.goal.lead_is', { name: nameOf(goal.lead_id) })) : null, deep ? null : placeLink(goal.space_id, 'b-sp:' + id), goal.held ? null : autoSwitch(goal, deep > 0)),
    goal.held && !deep && whyHeld(goal) ? el('p', { className: 'desk-wb-stand' }, whyHeld(goal)) : null,
    asking ? null : el('div', { className: 'desk-board-far' },
      total ? el('div', { className: 'desk-bar', 'aria-hidden': 'true' }, el('span', { style: `width: ${Math.round(done / total * 100)}%` })) : null, el('span', { className: 'desk-note' }, progressText(goal))),
    asking || goal.held || deep ? null : el('div', { className: 'desk-board-lines' },
      stand.people.length ? el('div', { className: 'desk-row' }, stand.people.map(person)) : total ? el('p', { className: 'desk-note' }, t('board.goal.idle')) : null,
      stuck ? el('p', { className: 'desk-wb-stand desk-wb-stand--warn' }, tr(stuck.title) + ' · ' + shown.stand(stuck), stand.stuck.length > 1 ? ' · ' + t('board.goal.more_stuck', { count: stand.stuck.length - 1 }) : '') : null,
      stand.next ? el('p', { className: 'desk-wb-next' }, el('strong', {}, t('board.goal.next')), tr(stand.next)) : null),
    asking || deep ? null : autoStand(goal, stand.todos),
    deep || goal.held ? null : proposedUnder(node),
    asking ? [meta(el('span', { className: 'desk-item__state' }, t('board.proposed_by', { name: byName(goal.by) }))), agreeRow(goal)] : null,
    count ? el('button', { type: 'button', className: 'desk-act desk-wb-fold', 'aria-expanded': String(isOpen), data: { key: 'b-open:' + id }, onclick: () => { if (isOpen) opened.delete(id); else opened.add(id); render() } }, icon('chevronRight', 14), t('board.goal.detail', { count })) : null,
    isOpen && count ? el('ul', { className: 'desk-list desk-wb-overs' },
      own.works.map((item) => { const [label, kind] = item.held ? [t('board.shelved'), 'neutral'] : shown.state(item); return el('li', { className: 'desk-wb-over' }, tag(label, kind), el('span', { className: 'desk-wb-over__title', title: tr(item.title) }, tr(item.title)), item.owner_id ? el('span', { className: 'desk-wb-event__meta' }, nameOf(item.owner_id)) : null, iconButton('enter', t('bench.ui.take_a_look'), () => shown.look(item), 'desk-icon', { data: { key: 'b-see:' + item.work_id } })) }),
      own.todos.map((todo) => el('li', { className: 'desk-wb-over' }, tag(t(todo.held ? 'board.shelved' : 'board.todo.title')), el('span', { className: 'desk-wb-over__title', title: todo.text }, todo.text), todo.stand ? el('span', { className: 'desk-wb-event__meta desk-board-why', title: standText(todo) }, standText(todo)) : null, todo.held ? null : iconButton('play', t('board.todo.start'), startTodo(todo), 'desk-icon desk-icon--go', { disabled: busy, data: { key: 'b-go:' + todo.item_id } })))) : null,
    form('under:' + id), form('edit:' + id), form('drop:' + id),
    under.length ? el('div', { className: 'desk-board-subs' }, under.map((one) => goalCard(one, shown, deep + 1))) : null)
}

export function goalsPage(shown: Shown): Child[] {
  const { going, shelved, over } = goalTree(board.goals)
  return [
    el('section', { className: 'desk-wb-sec' },
      el('div', { className: 'desk-row desk-wb-sec__head' }, el('h3', {}, t('board.page.goals'), going.length ? el('span', { className: 'desk-wb-count' }, String(going.length)) : null),
        button(t('board.goal.new'), () => open('new-goal', 'goal'), 'btn-primary', { lead: icon('plus', 14), data: { key: 'b-new-goal' } })),
      form('new-goal'),
      going.length ? el('div', { className: 'desk-wb-works' }, going.map((node) => goalCard(node, shown))) : draft?.key === 'new-goal' || board.goals.length ? null : el('p', { className: 'desk-note desk-wb-empty' }, t('board.goal.empty'))),
    shelved.length ? el('section', { className: 'desk-wb-sec', data: { group: 'shelved' } }, fold('shelved', t('board.shelved_count', { count: shelved.length })), folds.shelved ? el('div', { className: 'desk-wb-works' }, shelved.map((node) => goalCard(node, shown))) : null) : null,
    over.length ? el('section', { className: 'desk-wb-sec' }, fold('goals', t('board.goal.over', { count: over.length })),
      folds.goals ? el('ul', { className: 'desk-list desk-wb-overs' }, over.map((goal) => el('li', { className: 'desk-wb-over' }, tag(t(goal.state === 'reached' ? 'board.goal.reached' : 'board.idea.state.dropped'), goal.state === 'reached' ? 'ok' : 'neutral'),
        el('span', { className: 'desk-wb-over__title', title: goal.text }, goal.text), goal.reason ? el('span', { className: 'desk-wb-event__meta desk-board-why', title: goal.reason }, goal.reason) : null,
        folderButton(goal, goal.item_id), awayButton(goal, goal.item_id, readBoard),
        iconButton('undo', t('board.reopen'), () => plain(goal, 'reopen'), 'desk-icon', { disabled: busy, data: { key: 'b-re:' + goal.item_id } })))) : null) : null,
  ]
}
export const goalCardsAsking = (place = '') => board.goals.filter((goal) => goal.state === 'proposed' && (!place || goal.space_id === place)).map((goal) => goalCard({ goal, under: [] }, { works: [], stops: () => false, stand: () => '', state: () => ['', ''], look: () => {} }))

// ---- ideas ----

let typed = ''
let typedId = { text: '', id: '' }
async function keep(event: Event, place: string) {
  event.preventDefault()
  const text = typed.trim()
  if (!text || busy) return
  // A region somebody types in is not drawn anew, so the field lets go first and takes the keyboard back after.
  ;(document.activeElement as HTMLElement | null)?.blur()
  if (typedId.text !== place + text) typedId = { text: place + text, id: generateClientRequestId() }
  const done = await change({ action: 'idea', client_request_id: typedId.id, text, space_id: (place || lobby()) as SpaceId })
  if (done) typed = ''
  render()
  document.querySelector<HTMLInputElement>('[data-key="b-idea"]')?.focus({ preventScroll: true })
  if (!done) return
  say(t(done.merged ? 'board.idea.merged' : 'board.idea.saved'))
}

const IDEA = { new: 'active', talking: 'ok', taken: 'neutral', dropped: 'neutral' }
function ideaCard(idea: BoardIdea): Child[] {
  const id = idea.item_id
  const talk = idea.talks.at(-1)
  const isOpen = opened.has(id)
  return [el('article', { className: 'desk-card desk-board-item', data: { motion: 'idea:' + id } },
    el('div', { className: 'desk-wb-work__head' },
      idea.state === 'talking' ? tag(t('board.idea.state.talking'), IDEA.talking) : null,
      el('p', { className: 'desk-wb-work__title desk-board-words' }, idea.text),
      el('div', { className: 'desk-wb-work__tools' },
        iconButton('chat', t('board.idea.talk'), () => open('talk:' + id, 'talk', { item: idea, place: spaceOf(idea.space_id)?.kind === 'direct' ? lobby() : idea.space_id }), 'desk-icon', { data: { key: 'b-talk:' + id } }),
        iconButton('tasks', t('board.idea.take'), () => open('take:' + id, 'todo', { from: idea, text: idea.text, place: idea.space_id }), 'desk-icon', { data: { key: 'b-take:' + id } }),
        dropButton(idea))),
    meta(talk ? button(t('board.idea.see_talk'), () => openMessage(talk.space_id, talk.message_id, HERE), 'desk-act', { lead: icon('enter', 14), data: { key: 'b-seetalk:' + id } }) : null,
      idea.message_id ? button(t('board.idea.see_words'), () => openMessage(idea.space_id, idea.message_id!, HERE), 'desk-act', { lead: icon('quote', 14), data: { key: 'b-src:' + id } }) : placeLink(idea.space_id, 'b-sp:' + id),
      idea.notes.length ? el('button', { type: 'button', className: 'desk-act desk-wb-fold', 'aria-expanded': String(isOpen), data: { key: 'b-notes:' + id }, onclick: () => { if (isOpen) opened.delete(id); else opened.add(id); render() } }, icon('chevronRight', 14), t('board.idea.notes', { count: idea.notes.length })) : null,
      el('span', { className: 'desk-item__state' }, [byName(idea.by), timeText(idea.created_at)].join(' · '))),
    isOpen ? el('ul', { className: 'desk-list desk-board-notes' }, idea.notes.map((note) => el('li', {}, note.text, el('span', { className: 'desk-note' }, [byName(note.by), timeText(note.at)].join(' · '))))) : null),
  form('talk:' + id), form('take:' + id), form('drop:' + id)]
}

export function ideasPage(place: string, chooser: Child): Child[] {
  const mine = board.ideas.filter((idea) => !place || idea.space_id === place)
  const open = mine.filter((idea) => idea.state === 'new' || idea.state === 'talking')
  const over = mine.filter((idea) => !open.includes(idea))
  return [
    el('section', { className: 'desk-wb-sec' },
      el('form', { className: 'desk-row desk-board-add', onsubmit: (event) => keep(event, place) },
        el('input', { type: 'text', className: 'desk-field', value: typed, maxLength: 500, placeholder: t('board.idea.hint'), 'aria-label': t('board.idea.hint'), data: { key: 'b-idea' }, oninput: (event: Event) => { typed = valueOf(event) } }),
        iconButton('plus', t('board.idea.add'), null, 'desk-icon', { type: 'submit', disabled: busy, data: { key: 'b-idea-go' } }), chooser),
      open.length ? el('div', { className: 'desk-wb-works' }, open.flatMap(ideaCard)) : mine.length ? null : el('p', { className: 'desk-note desk-wb-empty' }, t('board.idea.empty'))),
    over.length ? el('section', { className: 'desk-wb-sec' }, fold('ideas', t('board.idea.over', { count: over.length })),
      folds.ideas ? el('ul', { className: 'desk-list desk-wb-overs' }, over.map((idea) => el('li', { className: 'desk-wb-over' }, tag(t('board.idea.state.' + idea.state)),
        el('span', { className: 'desk-wb-over__title', title: idea.text }, idea.text), idea.reason ? el('span', { className: 'desk-wb-event__meta desk-board-why', title: idea.reason }, idea.reason) : null,
        idea.state === 'dropped' ? iconButton('undo', t('board.reopen'), () => plain(idea, 'reopen'), 'desk-icon', { disabled: busy, data: { key: 'b-re:' + idea.item_id } }) : words(idea)))) : null) : null,
  ]
}
