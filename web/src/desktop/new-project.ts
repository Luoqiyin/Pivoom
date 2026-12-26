// The user starts something that takes several steps. What to get done is all that must be said: a member leads it and
// lays out the steps, or the user writes them here. Nothing on this page grants a member anything it may not do already.
import { generateClientRequestId } from '../draft-store.js'
import { act, exitTransientView, memberOf, openView, render, say, titleOf, ui } from './app.ts'
import { setBenchPage } from './board-model.ts'
import { button, el } from './dom.ts'
import { icon, iconButton } from './icons.ts'
import { planSteps, withoutStep, type DraftStep } from './project-model.ts'
import { t } from '../i18n/index.ts'

const blank = (): DraftStep => ({ title: '', owner: '', after: 'before', check: true, external: false })
const fresh = () => ({ goal: '', space: '', lead: '', own: false, steps: [blank(), blank()], id: '', sent: '' })
let draft = fresh()
let sending = false

const places = () => ui.spaces.filter((space) => space.kind !== 'direct' && space.state === 'active')
const peopleOf = (id: string) => {
  const place = places().find((space) => space.space_id === id)
  return ui.roster.filter((member) => member.state !== 'unavailable' && (place?.kind === 'lobby' || place?.member_ids?.includes(member.member_id)))
}
const valueOf = (event: Event) => (event.target as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value
const select = (label: string, key: string, value: string, options: [string, string][], pick: (value: string) => void) =>
  el('select', { className: 'desk-field', 'aria-label': label, data: { key }, onchange: (event: Event) => { pick(valueOf(event)); render() } },
    options.map(([id, text]) => el('option', { value: id, selected: id === value }, text)))

function stepRow(step: DraftStep, at: number, people: ReturnType<typeof peopleOf>, alone: boolean) {
  const n = at + 1
  const before: [string, string][] = at ? [['before', t('bench.new.after_one', { step: at })], ...(at > 1 ? [['all', t('bench.new.after_all')] as [string, string]] : []),
    ...Array.from({ length: at - 1 }, (_, i): [string, string] => [String(i + 1), t('bench.new.after_one', { step: i + 1 })]), ['none', t('bench.new.after_none')]] : [['before', t('bench.new.after_none')]]
  const flip = (name: 'shield' | 'send', on: boolean, label: string, change: () => void) =>
    iconButton(name, label, () => { change(); render() }, 'desk-icon desk-newp__flip' + (on ? ' is-on' : ''), { 'aria-pressed': String(on), data: { key: `np-${name}:${n}` } })
  return el('li', { className: 'desk-newp__step' },
    el('span', { className: 'desk-newp__n' }, String(n)),
    el('input', { className: 'desk-field desk-newp__title', value: step.title, maxLength: 100, placeholder: t('bench.new.step_hint'), 'aria-label': t('bench.new.step_what', { step: n }), data: { key: 'np-title:' + n }, oninput: (event: Event) => { step.title = valueOf(event) } }),
    select(t('bench.new.step_who', { step: n }), 'np-who:' + n, step.owner, [['', t('bench.new.anyone')], ...people.map((member): [string, string] => [member.member_id, member.display_name])], (value) => { step.owner = value as DraftStep['owner'] }),
    select(t('bench.new.step_after', { step: n }), 'np-after:' + n, step.after, before, (value) => { step.after = value }),
    el('span', { className: 'desk-newp__flips' },
      alone ? null : flip('shield', step.check, t(step.check ? 'bench.new.check_on' : 'bench.new.check_off'), () => { step.check = !step.check }),
      flip('send', step.external, t(step.external ? 'bench.new.external_on' : 'bench.new.external_off'), () => { step.external = !step.external }),
      draft.steps.length > 1 ? iconButton('trash', t('bench.new.step_drop', { step: n }), () => { draft.steps = withoutStep(draft.steps, at); render() }, 'desk-icon', { data: { key: 'np-drop:' + n } }) : null))
}

async function submit(event: SubmitEvent) {
  event.preventDefault()
  if (sending) return
  const lead = memberOf(draft.lead)
  const steps = draft.own ? planSteps(draft.steps, peopleOf(draft.space).length < 2) : []
  if (!draft.goal.trim() || !lead) return
  if (draft.own && !steps.length) return say(t('bench.new.no_steps'))
  const wanted = { space_id: draft.space, body: draft.goal.trim(), mentioned_member_ids: [lead.member_id], plan: draft.own ? { steps } : {} }
  // The same request sent twice must not start two projects.
  if (draft.sent !== JSON.stringify(wanted)) Object.assign(draft, { sent: JSON.stringify(wanted), id: generateClientRequestId() })
  ;(document.activeElement as HTMLElement | null)?.blur()
  sending = true
  render()
  const result = await act('postMessage', { client_request_id: draft.id, ...wanted })
  sending = false
  if (!result.ok) return render()
  const own = draft.own
  draft = fresh()
  setBenchPage('tasks')
  openView('workbench', { fromHistory: true })
  say(t(own ? 'bench.new.started' : 'bench.new.started_lead', { name: lead.display_name }))
}

export const newProject = {
  title: t('bench.new.title'),
  subtitle: t('bench.new.subtitle'),
  draw: () => {
    const open = places()
    if (!open.some((space) => space.space_id === draft.space)) draft.space = open.find((space) => space.kind === 'lobby')?.space_id ?? open[0]?.space_id ?? ''
    const people = peopleOf(draft.space)
    // Whoever is free leads, unless the user says otherwise.
    if (!people.some((member) => member.member_id === draft.lead)) draft.lead = (people.find((member) => member.state === 'ready') ?? people[0])?.member_id ?? ''
    for (const step of draft.steps) if (step.owner && !people.some((member) => member.member_id === step.owner)) step.owner = ''
    const alone = people.length < 2
    const way = (own: boolean, label: string) => el('button', { type: 'button', className: 'desk-newp__way' + (draft.own === own ? ' is-on' : ''), 'aria-pressed': String(draft.own === own), data: { key: 'np-way:' + own }, onclick: () => { draft.own = own; render() } }, label)
    return [el('form', { className: 'desk-form desk-newp', onsubmit: submit },
      el('label', {}, t('bench.new.goal'), el('textarea', { className: 'desk-field', rows: 3, maxLength: 4000, required: true, value: draft.goal, placeholder: t('bench.new.goal_hint'), data: { key: 'np-goal' }, oninput: (event: Event) => { draft.goal = valueOf(event) } })),
      el('div', { className: 'desk-newp__pair' },
        el('label', {}, t('bench.new.place'), select(t('bench.new.place'), 'np-place', draft.space, open.map((space) => [space.space_id, titleOf(space)]), (value) => { draft.space = value as typeof draft.space })),
        el('label', {}, t('bench.new.lead'), people.length
          ? select(t('bench.new.lead'), 'np-lead', draft.lead, people.map((member) => [member.member_id, member.state === 'ready' ? t('bench.new.free', { name: member.display_name }) : member.display_name]), (value) => { draft.lead = value })
          : el('p', { className: 'desk-note' }, t('bench.new.nobody')))),
      el('div', { className: 'desk-newp__ways', role: 'group', 'aria-label': t('bench.new.how') }, way(false, t('bench.new.by_lead')), way(true, t('bench.new.by_me'))),
      draft.own ? el('div', { className: 'desk-newp__steps' },
        el('ol', { className: 'desk-list' }, draft.steps.map((step, at) => stepRow(step, at, people, alone))),
        el('div', { className: 'desk-row' }, draft.steps.length < 20 ? button(t('bench.new.step_add'), () => { draft.steps.push(blank()); render() }, 'btn-secondary', { lead: icon('plus', 14), data: { key: 'np-add' } }) : null)) : null,
      el('p', { className: 'desk-note' }, t(draft.own ? alone ? 'bench.new.note_alone' : 'bench.new.note_own' : 'bench.new.note_lead')),
      el('div', { className: 'desk-row' },
        button(t(sending ? 'bench.new.going' : 'bench.new.go'), null, 'btn-primary', { type: 'submit', disabled: sending || !people.length }),
        button(t('panels.cancel'), () => exitTransientView(), 'btn-secondary')))]
  },
}
