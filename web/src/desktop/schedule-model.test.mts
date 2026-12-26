import assert from 'node:assert/strict'
import test from 'node:test'
import { byText, daysText, draftOf, freshDraft, lastView, lastWhy, nextText, scheduleFields, undecided, whenText, zoneChoices, zoneName } from './schedule-model.ts'
import type { ScheduledTask } from '../../../shared/index.mts'

const item = (extra: Partial<ScheduledTask> = {}): ScheduledTask => ({ schedule_id: 's', generation: 3, title: '小测', body: '出题', space_id: 'lobby', member_ids: ['a'], timezone: 'Asia/Shanghai', local_time: '20:30', mode: 'daily', days: null, at: null,
  enabled: true, completed: false, next_run_at: '2026-12-24T12:30:00.000Z', last_run_at: null, last_result: null, last_error: null, last_message_id: null, last: null,
  made_by: null, written_by: null, stopped_by_user: false, ...extra } as ScheduledTask)

test('the days are said the way people say them', () => {
  assert.deepEqual([null, [], [1, 2, 3, 4, 5, 6, 7], [5, 4, 3, 2, 1], [7, 6], [5, 1]].map((days) => daysText(days)), ['每天', '每天', '每天', '工作日', '周末', '周一、周五'])
})

test('a time in another zone names the zone, one in the user\'s own does not', () => {
  assert.equal(whenText(item(), 'Asia/Shanghai'), '每天 20:30')
  assert.equal(whenText(item(), 'Asia/Tokyo'), `每天 20:30（${zoneName('Asia/Shanghai')}）`)
  assert.notEqual(zoneName('Asia/Shanghai'), 'Asia/Shanghai')
  assert.equal(zoneName('Not/AZone'), 'Not/AZone')
  assert.deepEqual(zoneChoices('Asia/Kolkata', 'Asia/Tokyo').slice(0, 2), ['Asia/Tokyo', 'Asia/Kolkata'])
  assert.equal(new Set(zoneChoices('Asia/Tokyo', 'Asia/Tokyo')).size, zoneChoices('Asia/Tokyo', 'Asia/Tokyo').length)
})

test('only what is known to have gone out is shown as sent', () => {
  assert.equal(lastView(item()), null)
  const ran = (state: string, extra: any = {}): any => item({ last: { state, due_at: '2026-12-23T12:30:00.000Z', sent_at: null, late: false, settled: false, ...extra } as any })
  const kinds: any[] = ['sent', 'missed', 'failed', 'unsure', 'something_new', 'unheard'].map((state) => lastView(ran(state)))
  assert.deepEqual(kinds.map((one) => one.kind), ['ok', 'warn', 'danger', 'warn', 'warn', 'danger'])
  assert.equal((lastView({ ...ran('sent'), last_result: 'delivering' }) as any).kind, 'muted')
  assert.match((lastView(ran('sent', { late: true })) as any).text, /补发了$/)
  assert.deepEqual([undecided(ran('unsure')), undecided(ran('unsure', { settled: true })), undecided(ran('failed')), undecided(item()), undecided(ran('unheard'))], [true, false, false, false, true])
  assert.match(kinds[0].text, /已发出$/)
  for (const one of kinds.slice(1)) assert.doesNotMatch(one.text, /已发出/)
  assert.match(nextText(item()), /^下次 /)
  assert.equal(nextText(item({ enabled: false, next_run_at: null })), '已关闭')
  assert.equal(nextText(item({ completed: true, enabled: false })), '已结束')
})

test('what did not go out says why and what to do, what did says nothing', () => {
  const ran = (state: string, extra: any = {}): any => item({ last: { state, due_at: '2026-12-23T12:30:00.000Z', sent_at: null, late: false, settled: false, reason: null, ...extra } as any })
  assert.deepEqual([item(), ran('sent'), { ...ran('failed'), last_result: 'delivering' }].map((one) => lastWhy(one)), ['', '', ''])
  const said = [ran('missed'), ran('unsure'), ran('unsure', { settled: true }), ran('failed', { reason: 'space_archived' }), ran('failed', { reason: 'not_found' }), ran('failed', { reason: 'invalid_input' }), ran('unheard')].map((one) => lastWhy(one))
  assert.equal(new Set(said).size, 7)
  for (const one of said) assert.match(one, /^[^_a-z]+$/, 'said in words, without a code')
  assert.equal(lastWhy(ran('failed', { reason: 'something_new' })), said[5])
})

test('the form says what is missing, and sends the fields as the core takes them', () => {
  const draft = { ...freshDraft('lobby', ['a']), title: ' 小测 ', body: ' 出题 ', time: '20:30', zone: 'Asia/Shanghai' }
  assert.deepEqual(scheduleFields(draft), { fields: { title: '小测', body: '出题', space_id: 'lobby', member_ids: ['a'], timezone: 'Asia/Shanghai', local_time: '20:30', days: null } })
  assert.deepEqual((scheduleFields({ ...draft, days: [5, 1] }) as any).fields.days, [1, 5])
  for (const [missing, change] of Object.entries({ title: { title: ' ' }, body: { body: '' }, space: { space: '' }, members: { members: [] }, time: { time: '' }, days: { days: [] } })) assert.deepEqual(scheduleFields({ ...draft, ...change }), { missing })
})

test('one that happens once keeps its moment, and a moment gone by is not taken', () => {
  const at = '2026-12-25T03:15:00.000Z', now = Date.parse('2026-12-24T00:00:00Z')
  const draft = draftOf(item({ mode: 'once', at, local_time: null }))
  assert.deepEqual((scheduleFields(draft, true, now) as any).fields, { title: '小测', body: '出题', space_id: 'lobby', member_ids: ['a'], timezone: 'Asia/Shanghai', at })
  assert.deepEqual([scheduleFields({ ...draft, at: '' }, true, now), scheduleFields(draft, true, Date.parse(at))], [{ missing: 'time' }, { missing: 'later' }])
})

test('it says which member made it or changed its words, and nothing about the user\'s own', () => {
  const name = (id: string): string => ({ a: '小甲', b: '小乙' } as Record<string, string>)[id]!
  assert.deepEqual([[null, null], ['a', 'a'], ['a', 'b'], ['a', null], [null, 'b']].map(([made_by, written_by]) => byText({ made_by, written_by }, name)),
    ['', '小甲 建的', '小甲 建的 · 小乙 改过内容', '小甲 建的 · 你改过内容', '小乙 改过内容'])
})

test('editing starts from what is there and changes nothing by itself', () => {
  const one = item({ days: [1, 5] })
  const draft = draftOf(one)
  assert.equal(draft.generation, 3)
  assert.deepEqual((scheduleFields(draft) as any).fields, { title: '小测', body: '出题', space_id: 'lobby', member_ids: ['a'], timezone: 'Asia/Shanghai', local_time: '20:30', days: [1, 5] })
  draft.members.push('b'); draft.days.push(2)
  assert.deepEqual([one.member_ids, one.days], [['a'], [1, 5]])
})
