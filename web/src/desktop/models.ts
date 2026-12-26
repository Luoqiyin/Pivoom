// Which of its platform's models a member uses, here or everywhere, and what is left of the account that model runs on.
import { act, has, nameOf, render, spaceOf, titleOf } from './app.ts'
import { el } from './dom.ts'
import type { DesktopBridge, MemberId, MemberModelsView, MemberUsageView, SelectableModel, SpaceId } from '../../../shared/index.mts'
import { t } from '../i18n/index.ts'
import { effortChoice, platformName } from './view.js'

const core = (window as unknown as { desktop: DesktopBridge }).desktop.core
const FRESH = 60000

interface Seen { models: MemberModelsView | null; usage: MemberUsageView | null; at: number; asking: boolean; failed: boolean; here: boolean | null }
const seen = new Map<string, Seen>()

function look(member_id: MemberId, space_id: SpaceId, refresh = false): Seen {
  const key = member_id + ' ' + space_id
  let entry = seen.get(key)
  if (!entry) seen.set(key, entry = { models: null, usage: null, at: 0, asking: false, failed: false, here: null })
  if (!entry.asking && (refresh || Date.now() - entry.at > FRESH)) {
    entry.asking = true
    const of = { member_id, space_id, ...(refresh ? { refresh } : {}) }
    void Promise.all([has('getMemberModels') ? core.getMemberModels(of) : null, has('getMemberUsage') ? core.getMemberUsage(of) : null]).then(([models, usage]) => {
      // A failed look keeps what was read before; an answer about usage is shown as it came, "not known" included.
      Object.assign(entry, { asking: false, at: Date.now(), failed: Boolean(models && !models.ok), ...(models?.ok ? { models: models.data } : {}), ...(usage?.ok ? { usage: usage.data } : {}) })
      render()
    })
  }
  return entry
}

export const usageOf = (member_id: MemberId, space_id: SpaceId) => (has('getMemberUsage') ? look(member_id, space_id).usage : null)
export const lookAgain = (member_id: MemberId, space_id: SpaceId) => { look(member_id, space_id, true); render() }
export const looking = (member_id: MemberId, space_id: SpaceId) => Boolean(seen.get(member_id + ' ' + space_id)?.asking)

const EFFORT: Record<string, string> = { minimal: t('panels.effort.minimal'), low: t('panels.effort.low'), medium: t('panels.effort.medium'), high: t('panels.effort.high'), xhigh: t('panels.effort.xhigh'), max: t('panels.effort.max'), ultra: t('panels.effort.ultra'), persistent: t('panels.effort.persistent') }
const effortName = (id: string) => EFFORT[id] ?? id
const same = (a: { id: string; provider_id: string }, model: string | null, provider: string | null) => a.id === model && (!provider || a.provider_id === provider)

export function modelPart(member_id: MemberId, space_id: SpaceId) {
  const entry = look(member_id, space_id)
  const view = entry.models
  if (!view) return [el('p', { className: 'desk-note' }, entry.failed ? t('panels.models_unread') : t('panels.models_reading'))]
  const here = entry.here ?? Boolean(view.room_override)
  const choice = here ? view.room_override : view.member_default
  const picked = choice?.model ? view.models.find((one) => same(one, choice.model, choice.provider)) : undefined
  const place = space_id === 'lobby' ? t('panels.lobby') : titleOf(spaceOf(space_id))

  const set = async (model: string | null, provider: string | null, effort: string | null, at = here) => {
    const result = await act('setMemberModel', { member_id, ...(at ? { space_id } : {}), model, provider, effort })
    entry.at = 0
    if (result.ok) entry.models = null
    render()
  }

  // One whose choice cannot be made from here: say where, and which one answered last.
  if (view.platform === 'workbuddy') return [el('p', { className: 'desk-note' }, t('panels.models_there', { app: platformName(view.platform) })), view.actual?.model ? el('p', { className: 'desk-note' }, t('panels.model_used', { model: view.actual.model })) : null]

  // Several providers: each with its own heading, as the platform names them.
  const groups = new Map<string, SelectableModel[]>()
  for (const one of view.models) groups.set(one.provider_name, [...groups.get(one.provider_name) ?? [], one])
  const option = (one: SelectableModel) => el('option', { value: String(view.models.indexOf(one)), selected: one === picked }, one.display_name)
  // One level up: the member's own choice for a single place, the platform's for the member.
  const everywhere = here && view.member_default?.model ? view.models.find((one) => same(one, view.member_default!.model, view.member_default!.provider)) : undefined
  const above = here && view.member_default?.model
    ? everywhere?.display_name ?? view.member_default.model
    : view.models.find((one) => one.is_default)?.display_name
  const follow = here && view.member_default?.model ? t('panels.model_as_everywhere', { model: above ?? '' }) : above ? t('panels.model_follow_named', { model: above }) : t('panels.model_follow')

  const models = el('select', {
    className: 'desk-field', 'aria-label': t('panels.model_of', { name: nameOf(member_id) }), disabled: !view.models.length && !choice?.model, data: { key: 'model:' + member_id },
    onchange: (event: Event) => {
      const one = view.models[Number((event.target as HTMLSelectElement).value || NaN)]
      // A level the user picked goes along to a model that has it; one filled in for the model before does not.
      const kept = choice?.effort && choice.effort !== picked?.default_effort && one?.efforts.includes(choice.effort) ? choice.effort : null
      void set(one?.id ?? null, one?.provider_id ?? null, kept)
    },
  },
  el('option', { value: '', selected: !choice?.model }, follow),
  choice?.model && !picked ? el('option', { value: '-', selected: true, disabled: true }, t('panels.model_gone', { model: choice.model })) : null,
  groups.size > 1 ? [...groups].map(([label, all]) => el('optgroup', { label }, all.map(option))) : view.models.map(option))

  // Always beside the model. Which levels there are depends on the model in use, chosen here or not.
  const used = view.actual?.model ? view.models.find((one) => same(one, view.actual!.model, view.actual!.provider)) : undefined
  const { levels, hold, why } = effortChoice(view, { picked: choice?.model ? picked ?? null : undefined, everywhere, used })
  const chosen = choice?.effort ?? picked?.default_effort ?? null
  const efforts = el('select', {
    className: 'desk-field', 'aria-label': t('panels.effort'), disabled: !levels.length, data: { key: 'effort:' + member_id },
    onchange: (event: Event) => {
      const level = (event.target as HTMLSelectElement).value || null
      void set(level || picked ? hold?.id ?? null : null, level || picked ? hold?.provider_id ?? null : null, level)
    },
  },
  // Where the platform names a level for the model there is always one in force.
  levels.length && picked?.default_effort ? null : el('option', { value: '', selected: !chosen }, t(why === 'panels.effort_none' ? 'panels.effort_none' : 'panels.model_follow')),
  levels.map((id: string) => el('option', { value: id, selected: id === chosen }, effortName(id))))

  const onlyHere = el('label', { className: 'desk-check' }, el('input', {
    type: 'checkbox', checked: here, data: { key: 'model-here:' + member_id },
    onchange: (event: Event) => {
      entry.here = (event.target as HTMLInputElement).checked
      // Taking the tick away takes the choice for this place away with it.
      if (!entry.here && view.room_override) void set(null, null, null, true)
      else render()
    },
  }), t('panels.model_here', { where: place }))

  const usedName = view.actual?.model && [used?.display_name ?? view.actual.model, groups.size > 1 && used?.provider_name, view.actual.effort && effortName(view.actual.effort)].filter(Boolean).join(' · ')
  const app = platformName(view.platform)
  return [
    el('div', { className: 'desk-models' },
      el('label', {}, el('span', {}, t('panels.model')), models),
      el('label', why ? { data: { tip: t(why) } } : {}, el('span', {}, t('panels.effort')), efforts)),
    onlyHere,
    view.session === 'fixed' ? el('p', { className: 'desk-note' }, t('panels.model_fixed', { app })) : null,
    view.session === 'session' ? el('p', { className: 'desk-note' }, t('panels.model_shared', { app })) : null,
    !view.models.length ? el('p', { className: 'desk-note' }, t('panels.models_unread')) : null,
    usedName ? el('p', { className: 'desk-note' }, t('panels.model_used', { model: usedName })) : null,
  ]
}
