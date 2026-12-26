// What a scheduled task comes to in words, and what the form sends. Nothing here draws.
import type { MemberId, ScheduledTask, ScheduleFields, SpaceId } from '../../../shared/index.mts'
import { list, t, tag } from '../i18n/index.ts'
import { timeText } from './view.js'

/** Monday is 1, Sunday 7. */
export const WEEK = [1, 2, 3, 4, 5, 6, 7]
export interface ScheduleDraft { schedule_id: string; generation: number; title: string; body: string; space: SpaceId | ''; members: MemberId[]; time: string; zone: string; days: number[]
  /** Set only for one that happens once: day and time as this computer's clock shows them. */
  at: string }

export const localZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'

// 5 January 2026 was a Monday.
export const dayName = (day: number, style: 'narrow' | 'short' | 'long' = 'short') =>
  new Intl.DateTimeFormat(tag(), { weekday: style, timeZone: 'UTC' }).format(Date.UTC(2026, 0, 4 + day))

export function zoneName(zone: string) {
  try {
    return new Intl.DateTimeFormat(tag(), { timeZone: zone, timeZoneName: 'longGeneric' }).formatToParts(new Date()).find((part) => part.type === 'timeZoneName')?.value || zone
  } catch { return zone }
}

/** The user's own zone first, then common ones, and always the one in use. */
export const zoneChoices = (current: string, here = localZone()) =>
  [...new Set([here, ...(current ? [current] : []), 'Asia/Shanghai', 'Asia/Tokyo', 'Europe/London', 'America/New_York', 'America/Los_Angeles', 'UTC'])]

const everyDay = (days?: number[] | null) => !days?.length || new Set(days).size === 7

export function daysText(days?: number[] | null) {
  if (everyDay(days)) return t('timer.every_day')
  const chosen = WEEK.filter((day) => days!.includes(day))
  if (chosen.join() === '1,2,3,4,5') return t('timer.workdays')
  if (chosen.join() === '6,7') return t('timer.weekend')
  return list(chosen.map((day) => dayName(day)))
}

/** The zone is named only when it is not the one this computer goes by. */
export function whenText(item: ScheduledTask, here = localZone()) {
  if (item.mode === 'once') return t('timer.once', { time: timeText(item.at) })
  const time = `${daysText(item.days)} ${item.local_time}`
  return item.timezone === here ? time : t('timer.in_zone', { time, zone: zoneName(item.timezone) })
}

export function nextText(item: ScheduledTask) {
  if (item.completed) return t('timer.over')
  if (!item.enabled) return t('timer.off')
  return item.next_run_at ? t('timer.next', { time: timeText(item.next_run_at) }) : ''
}

/** How the last one went. What is not known for certain is said so, never shown as sent. */
export function lastView(item: ScheduledTask): { text: string; kind: 'ok' | 'warn' | 'danger' | 'muted' } | null {
  if (item.last_result === 'delivering') return { text: t('timer.last.sending'), kind: 'muted' }
  if (!item.last) return null
  const time = timeText(item.last.sent_at ?? item.last.due_at)
  switch (item.last.state) {
    case 'sent': return { text: t(item.last.late ? 'timer.last.late' : 'timer.last.sent', { time }), kind: 'ok' }
    case 'unheard': return { text: t('timer.last.unheard', { time }), kind: 'danger' }
    case 'missed': return { text: t('timer.last.missed', { time }), kind: 'warn' }
    case 'failed': return { text: t('timer.last.failed', { time }), kind: 'danger' }
    default: return { text: t('timer.last.unsure', { time }), kind: 'warn' }
  }
}

/** Why the last one did not go out, and what the user can do about it. Nothing once it did. */
export function lastWhy(item: ScheduledTask): string {
  if (item.last_result === 'delivering' || !item.last) return ''
  switch (item.last.state) {
    case 'sent': return ''
    case 'unheard': return t('timer.unheard_why')
    case 'missed': return t('timer.why.missed')
    case 'unsure': return item.last.settled ? t('timer.why.cut') : t('timer.unsure_why')
    default:
      if (item.last.reason === 'space_archived') return t('timer.why.archived')
      if (item.last.reason === 'not_found') return t('timer.why.gone')
      return t('timer.why.refused')
  }
}

/** Whose it is, when a member had a hand in it. Nothing for the user's own. */
export function byText(item: Pick<ScheduledTask, 'made_by' | 'written_by'>, nameOf: (id: MemberId) => string) {
  const made = item.made_by ? t('timer.by.made', { name: nameOf(item.made_by) }) : ''
  const wrote = item.written_by === item.made_by ? '' : item.written_by ? t('timer.by.wrote', { name: nameOf(item.written_by) }) : t('timer.by.you_wrote')
  return [made, wrote].filter(Boolean).join(' · ')
}

/** An uncertain one, or one nobody got, leaves something to decide: send it, or leave it. */
export const undecided = (item: ScheduledTask) => item.last_result !== 'delivering' && ['unsure', 'unheard'].includes(item.last?.state ?? '') && !item.last!.settled

export const freshDraft = (space: SpaceId | '' = '', members: MemberId[] = []): ScheduleDraft =>
  ({ schedule_id: '', generation: 0, title: '', body: '', space, members, time: '09:00', zone: localZone(), days: [...WEEK], at: '' })

const two = (n: number) => String(n).padStart(2, '0')
/** As the date and time field wants it, in this computer's own time. */
const fieldTime = (iso: string) => { const d = new Date(iso); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}` }

export const draftOf = (item: ScheduledTask): ScheduleDraft => ({
  schedule_id: item.schedule_id, generation: item.generation, title: item.title, body: item.body, space: item.space_id, members: [...item.member_ids],
  time: item.local_time ?? '09:00', zone: item.timezone, days: everyDay(item.days) ? [...WEEK] : [...item.days!],
  at: item.mode === 'once' && item.at ? fieldTime(item.at) : '',
})

/** What is still missing, or the fields as the core takes them. */
export function scheduleFields(draft: ScheduleDraft, once = false, now = Date.now()): { missing: 'title' | 'body' | 'space' | 'members' | 'time' | 'days' | 'later' } | { fields: ScheduleFields } {
  const title = draft.title.trim(), body = draft.body.trim()
  if (!title) return { missing: 'title' }
  if (!body) return { missing: 'body' }
  if (!draft.space) return { missing: 'space' }
  if (!draft.members.length) return { missing: 'members' }
  const words = { title, body, space_id: draft.space, member_ids: [...draft.members], timezone: draft.zone }
  if (once) {
    const at = Date.parse(draft.at)
    return Number.isNaN(at) ? { missing: 'time' } : at <= now ? { missing: 'later' } : { fields: { ...words, at: new Date(at).toISOString() } }
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) return { missing: 'time' }
  const days = WEEK.filter((day) => draft.days.includes(day))
  if (!days.length) return { missing: 'days' }
  return { fields: { ...words, local_time: draft.time, days: days.length === 7 ? null : days } }
}
