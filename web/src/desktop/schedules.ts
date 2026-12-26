// Scheduled tasks: at a set time Pivoom posts words in a room and calls the members chosen.
// The user makes, changes and stops them here. Members make them in their answers, and those say so.
// What a member may do is not widened by either.
import type { DesktopBridge, ScheduledTask } from '../../../shared/index.mts'
import { generateClientRequestId } from '../draft-store.js'
import { act, exitTransientView, has, nameOf, openMessage, openView, render, say, spaceOf, titleOf, ui } from './app.ts'
import { avatar, button, el } from './dom.ts'
import { icon, iconButton } from './icons.ts'
import { WEEK, byText, dayName, daysText, draftOf, freshDraft, lastView, lastWhy, nextText, scheduleFields, undecided, whenText, zoneChoices, zoneName, type ScheduleDraft } from './schedule-model.ts'
import { errorText } from './view.js'
import { list, t } from '../i18n/index.ts'

const core = (window as unknown as { desktop: DesktopBridge }).desktop.core
let items: ScheduledTask[] | null = null
let error = ''
let dropping = ''
let busy = ''
let draft: ScheduleDraft = freshDraft()
let once = false
// A private chat is no place to choose, but a task that is already in one stays there.
let kept = ''
let sent = { text: '', id: '' }

/** How many ran into something only the user can settle, or did not go out. */
export const schedulesAsking = () => (items ?? []).filter((item) => undecided(item) || item.enabled && ['failed', 'missed'].includes(item.last?.state ?? '')).length

export async function readSchedules() {
  if (!has('listSchedules')) return
  const result = await core.listSchedules()
  if (result.ok) { items = result.data.items; error = '' } else error = errorText(result.error)
  if (ui.view === 'workbench') render()
}

async function change(item: ScheduledTask, action: 'pause' | 'resume' | 'remove' | 'run_now' | 'retry' | 'settle') {
  if (busy) return
  busy = item.schedule_id
  render()
  const result = await act('controlSchedule', { action, schedule_id: item.schedule_id, generation: item.generation, ...(action === 'retry' || action === 'settle' ? { scheduled_for: Date.parse(item.last!.due_at) } : {}) })
  busy = ''
  dropping = ''
  if (result.ok && action === 'run_now') say(t('timer.ran', { title: item.title }))
  if (result.ok && action === 'remove') say(t('timer.removed', { title: item.title }))
  await readSchedules()
}

function edit(item: ScheduledTask | null) {
  const lobby = ui.spaces.find((space) => space.kind === 'lobby')?.space_id ?? ''
  draft = item ? draftOf(item) : freshDraft(lobby)
  once = item?.mode === 'once'
  kept = item?.space_id ?? ''
  sent = { text: '', id: '' }
  openView('schedule')
}

function row(item: ScheduledTask) {
  const id = item.schedule_id
  const last = lastView(item)
  const why = lastWhy(item)
  const space = spaceOf(item.space_id)
  const who = list(item.member_ids.map(nameOf))
  const flip = el('span', { className: 'desk-switch' },
    el('input', { type: 'checkbox', role: 'switch', checked: item.enabled, disabled: item.completed || busy === id, 'aria-label': t(item.enabled ? 'timer.turn_off' : 'timer.turn_on', { title: item.title }),
      data: { key: 'timer-on:' + id }, onchange: () => change(item, item.enabled ? 'pause' : 'resume') }), el('span', { 'aria-hidden': 'true' }))
  return el('li', { className: 'desk-timer' + (item.enabled ? '' : ' is-off'), data: { scheduleId: id } },
    flip,
    el('div', { className: 'desk-timer__main' },
      el('strong', { title: item.body }, item.title),
      el('span', { className: 'desk-timer__when' }, [whenText(item), space ? titleOf(space) : t('timer.no_room'), who, byText(item, nameOf)].filter(Boolean).join(' · ')),
      why ? el('span', { className: 'desk-timer__why' }, why) : null),
    el('div', { className: 'desk-timer__state' },
      el('span', {}, nextText(item)),
      last ? el('span', { className: 'desk-mem-tag desk-mem-tag--' + last.kind }, last.text) : null),
    dropping === id
      ? el('span', { className: 'desk-timer__acts' },
        iconButton('trash', t('timer.remove_yes', { title: item.title }), () => change(item, 'remove'), 'desk-icon desk-timer__drop', { disabled: busy === id, data: { key: 'timer-drop:' + id } }),
        iconButton('undo', t('timer.remove_no'), () => { dropping = ''; render() }, 'desk-icon', { data: { key: 'timer-keep:' + id } }))
      : el('span', { className: 'desk-timer__acts' },
        undecided(item)
          ? [button(t('timer.retry_short'), () => change(item, item.last!.state === 'unheard' ? 'run_now' : 'retry'), 'btn-secondary', { title: t(item.last!.state === 'unheard' ? 'timer.run_now' : 'timer.retry'), disabled: busy === id, data: { key: 'timer-retry:' + id } }), button(t('timer.settle_short'), () => change(item, 'settle'), 'btn-secondary', { title: t('timer.settle'), disabled: busy === id, data: { key: 'timer-settle:' + id } })]
          : space?.state === 'active' && item.last_result !== 'delivering' ? iconButton('play', t('timer.run_now'), () => change(item, 'run_now'), 'desk-icon', { disabled: busy === id, data: { key: 'timer-run:' + id } }) : null,
        item.last_message_id && space ? iconButton('enter', t('timer.see_last'), () => openMessage(item.space_id, item.last_message_id!, { fromWorkbench: true }), 'desk-icon', { data: { key: 'timer-see:' + id } }) : null,
        !item.completed ? iconButton('pencil', t('timer.edit'), () => edit(item), 'desk-icon', { data: { key: 'timer-edit:' + id } }) : null,
        iconButton('trash', t('timer.remove'), () => { dropping = id; render() }, 'desk-icon', { data: { key: 'timer-drop:' + id } })))
}

export function schedulesSection() {
  if (!has('listSchedules') || (!items && !error)) return null
  return el('section', { className: 'desk-wb-sec', data: { group: 'timers' } },
    el('div', { className: 'desk-row desk-wb-sec__head' },
      el('h3', {}, t('timer.title'), items?.length ? el('span', { className: 'desk-wb-count' }, String(items.length)) : null),
      ui.roster.length ? iconButton('plus', t('timer.new'), () => edit(null), 'desk-icon', { data: { key: 'timer-new' } }) : null),
    error ? el('p', { className: 'desk-problem', role: 'alert' }, error) : null,
    items?.length ? el('ul', { className: 'desk-list desk-timers' }, items.map(row)) : error ? null : el('p', { className: 'desk-note desk-wb-empty' }, t('timer.empty')))
}

const valueOf = (event: Event) => (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value
const places = () => ui.spaces.filter((space) => (space.kind !== 'direct' || space.space_id === kept) && space.state === 'active')
const peopleOf = (id: string) => {
  const place = places().find((space) => space.space_id === id)
  return ui.roster.filter((member) => place?.kind === 'lobby' || place?.member_ids?.includes(member.member_id))
}
const toggled = <T>(list: T[], one: T) => (list.includes(one) ? list.filter((entry) => entry !== one) : [...list, one])

const MISSING = { title: t('timer.need.title'), body: t('timer.need.body'), space: t('timer.need.space'), members: t('timer.need.members'), time: t('timer.need.time'), days: t('timer.need.days'), later: t('timer.need.later') }

async function submit(event: SubmitEvent) {
  event.preventDefault()
  if (busy) return
  const wanted = scheduleFields(draft, once)
  if ('missing' in wanted) return say(MISSING[wanted.missing])
  ;(document.activeElement as HTMLElement | null)?.blur()
  // The same form sent twice must not make two tasks.
  if (sent.text !== JSON.stringify(wanted.fields)) sent = { text: JSON.stringify(wanted.fields), id: generateClientRequestId() }
  const editing = draft.schedule_id
  busy = 'form'
  render()
  const result = await act('controlSchedule', editing
    ? { action: 'update', schedule_id: editing, generation: draft.generation, ...wanted.fields }
    : { action: 'create', client_request_id: sent.id, ...wanted.fields })
  busy = ''
  if (!result.ok) return render()
  openView('workbench', { fromHistory: true })
  say(t(editing ? 'timer.changed' : 'timer.made', { title: wanted.fields.title }))
}

export const scheduleView = {
  title: t('timer.form_title'),
  subtitle: t('timer.form_note'),
  draw: () => {
    const open = places()
    if (!open.some((space) => space.space_id === draft.space)) draft.space = open[0]?.space_id ?? ''
    const people = peopleOf(draft.space)
    draft.members = draft.members.filter((id) => people.some((member) => member.member_id === id))
    const pick = (on: boolean, key: string, change: () => void, label: string | null, ...inside: (Node | string)[]) =>
      el('button', { type: 'button', className: 'desk-timer-pick' + (on ? ' is-on' : ''), 'aria-pressed': String(on), 'aria-label': label, data: { key }, onclick: () => { change(); render() } }, ...inside)
    return [el('form', { className: 'desk-form desk-newp', onsubmit: submit },
      el('label', {}, t('timer.name'), el('input', { className: 'desk-field', value: draft.title, maxLength: 120, required: true, placeholder: t('timer.name_hint'), data: { key: 'timer-title' }, oninput: (event: Event) => { draft.title = valueOf(event) } })),
      el('label', {}, t('timer.words'), el('textarea', { className: 'desk-field', rows: 6, maxLength: 3800, required: true, value: draft.body, placeholder: t('timer.words_hint'), data: { key: 'timer-body' }, oninput: (event: Event) => { draft.body = valueOf(event) } })),
      el('div', { className: 'desk-newp__pair' },
        once ? el('label', {}, t('timer.at'), el('input', { type: 'datetime-local', className: 'desk-field', value: draft.at, required: true, data: { key: 'timer-at' }, onchange: (event: Event) => { draft.at = valueOf(event).slice(0, 16) } })) : el('label', {}, t('timer.time'), el('input', { type: 'time', className: 'desk-field', value: draft.time, required: true, data: { key: 'timer-time' }, onchange: (event: Event) => { draft.time = valueOf(event).slice(0, 5) } })),
        once ? null : el('label', {}, t('timer.zone'), el('select', { className: 'desk-field', data: { key: 'timer-zone' }, onchange: (event: Event) => { draft.zone = valueOf(event) } },
          zoneChoices(draft.zone).map((zone) => el('option', { value: zone, selected: zone === draft.zone }, zoneName(zone))))),
        el('label', {}, t('timer.place'), el('select', { className: 'desk-field', data: { key: 'timer-place' }, onchange: (event: Event) => { draft.space = valueOf(event) as typeof draft.space; render() } },
          open.map((space) => el('option', { value: space.space_id, selected: space.space_id === draft.space }, titleOf(space)))))),
      once ? null : el('fieldset', {}, el('legend', {}, t('timer.days', { days: draft.days.length ? daysText(draft.days) : t('timer.no_day') })),
        el('div', { className: 'desk-timer-picks' }, WEEK.map((day) => pick(draft.days.includes(day), 'timer-day:' + day, () => { draft.days = toggled(draft.days, day) }, dayName(day, 'long'), dayName(day))))),
      el('fieldset', {}, el('legend', {}, t('timer.who')),
        people.length
          ? el('div', { className: 'desk-timer-picks' }, people.map((member) => pick(draft.members.includes(member.member_id), 'timer-who:' + member.member_id, () => { draft.members = toggled(draft.members, member.member_id) }, null, avatar(member), member.display_name)))
          : el('p', { className: 'desk-note' }, t('timer.nobody'))),
      el('p', { className: 'desk-note' }, t('timer.note')),
      el('div', { className: 'desk-row' },
        button(t(busy === 'form' ? 'timer.saving' : draft.schedule_id ? 'timer.save' : 'timer.create'), null, 'btn-primary', { type: 'submit', lead: icon('check', 14), disabled: Boolean(busy) || !people.length }),
        button(t('panels.cancel'), () => exitTransientView(), 'btn-secondary')))]
  },
}
