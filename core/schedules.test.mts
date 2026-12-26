import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ScheduledTasks } from './schedules.mts'

function database(file = ':memory:') {
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE members (member_id TEXT PRIMARY KEY, display_name TEXT NOT NULL);
    CREATE TABLE spaces (space_id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE grants (space_id TEXT,member_id TEXT,can_read INTEGER);
    INSERT INTO members VALUES ('operator','用户'),('a','甲'),('b','乙');
    INSERT INTO spaces VALUES ('lobby','active');
    INSERT INTO grants VALUES ('lobby','a',1),('lobby','b',1);
  `)
  return db
}

function stubLedger(db: any, options: any = {}) {
  const requests = new Map()
  const calls: any[] = []
  return {
    db, calls, requests,
    space(id: any) {
      const row = db.prepare('SELECT * FROM spaces WHERE space_id=?').get(id)
      return row && { space_id: id, state: row.state }
    },
    submit(space: any, kind: any, input: any) {
      calls.push({ space, kind, input })
      if (options.afterCommit) options.afterCommit(input)
      if (requests.has(input.client_request_id)) {
        return { [kind]: { message_id: requests.get(input.client_request_id), status: 'posted' }, deduplicated: true }
      }
      if (options.fail) throw Object.assign(new Error('disk busy'), { code: 'disk_busy' })
      const messageId = randomUUID()
      requests.set(input.client_request_id, messageId)
      return { [kind]: { message_id: messageId, status: 'posted', body: input.body }, deduplicated: false }
    },
  }
}

const task = (extra = {}) => ({
  client_request_id: randomUUID(), title: '每日读书会', body: '给四个成员的任务正文。',
  space_id: 'lobby', member_ids: ['a', 'b'], timezone: 'Asia/Shanghai', local_time: '20:30', mode: 'daily', ...extra,
})

test('an explicit Beijing wall time stays 20:30 regardless of the computer timezone, including New York DST', () => {
  const db = database()
  const previously = process.env.TZ
  process.env.TZ = 'America/Los_Angeles'
  try {
    const clocks = [
      ['2026-12-24T03:00:00Z', '2026-12-24T12:30:00.000Z'],
      ['2026-12-24T12:30:00Z', '2026-12-25T12:30:00.000Z'],
    ]
    for (const [now, expected] of clocks) {
      const ledger = stubLedger(db)
      const kernel = new ScheduledTasks(ledger, { clock: () => Date.parse(now) })
      assert.equal(kernel.create(task()).schedule.next_run_at, expected)
    }
    const ny = new ScheduledTasks(stubLedger(db), { clock: () => Date.parse('2026-03-07T20:00:00Z') })
    assert.equal(ny.create(task({ timezone: 'America/New_York', local_time: '09:00' })).schedule.next_run_at, '2026-03-08T13:00:00.000Z')
    assert.throws(() => ny.create(task({ timezone: 'Mars/Olympus' })), /invalid_input|Invalid time zone/i)
  } finally {
    if (previously === undefined) delete process.env.TZ
    else process.env.TZ = previously
  }
})

test('create is idempotent by request id and rejects changed input under that id', () => {
  const db = database()
  const k = new ScheduledTasks(stubLedger(db), { clock: () => Date.parse('2026-12-24T03:00:00Z') })
  const input = task()
  const first = k.create(input)
  const second = k.create(input)
  assert.equal(first.deduplicated, false)
  assert.equal(second.deduplicated, true)
  assert.equal(first.schedule.schedule_id, second.schedule.schedule_id)
  assert.equal(k.list().length, 1)
  assert.throws(() => k.create({ ...input, title: '另一个任务' }), (e: any) => e.message === 'request_conflict')
})

test('the exact due instant delivers once; another tick and a restarted instance cannot deliver it again', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pivoom-schedules-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  let db = database(join(dir, 'core.sqlite'))
  let now = Date.parse('2026-12-24T03:00:00Z')
  let ledger = stubLedger(db)
  let k = new ScheduledTasks(ledger, { clock: () => now })
  const made = k.create(task()).schedule
  assert.deepEqual(k.tick(Date.parse('2026-12-24T12:29:59.999Z')), [])
  now = Date.parse('2026-12-24T12:30:00Z')
  const sent = k.tick(now)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].result, 'delivered')
  assert.equal(sent[0].skipped, 0)
  assert.equal(ledger.calls[0].input.body, '给四个成员的任务正文。', 'source is metadata, not a Chinese prefix in the text')
  assert.deepEqual(ledger.calls[0].input.mentioned_member_ids, ['a', 'b'])
  assert.equal(k.get(made.schedule_id).last_result, 'delivered')
  assert.equal(k.get(made.schedule_id).last_message_id, sent[0].message_id)
  assert.deepEqual([k.get(made.schedule_id).last.state, k.get(made.schedule_id).last.late, k.source(sent[0].message_id).kind],
    ['sent', false, 'scheduled'])
  assert.deepEqual(k.tick(now), [])
  db.close()
  db = new DatabaseSync(join(dir, 'core.sqlite'))
  const restartedLedger = stubLedger(db)
  const restarted = new ScheduledTasks(restartedLedger, { clock: () => now })
  assert.deepEqual(restarted.tick(now), [])
  assert.equal(restartedLedger.calls.length, 0)
  assert.equal(restarted.get(made.schedule_id).last_message_id, sent[0].message_id)
  db.close()
})

test('many missed periods collapse to only the latest due issue, marked as a catch-up', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now })
  const made = k.create(task()).schedule
  // Due Dec 24,25,26; wake seven and a half hours after the Dec 26 occurrence.
  now = Date.parse('2026-12-26T20:00:00Z')
  const results = k.tick(now)
  assert.equal(results.length, 1)
  assert.equal(results[0].skipped, 2)
  assert.equal(new Date(results[0].scheduled_for).toISOString(), '2026-12-26T12:30:00.000Z')
  assert.equal(ledger.calls.length, 1)
  assert.equal(results[0].late, true)
  assert.equal(k.source(results[0].message_id).late, true)
  assert.equal(k.source(results[0].message_id).catch_up, true)
  assert.equal(k.source(results[0].message_id).title, '每日读书会')
  assert.equal(k.get(made.schedule_id).next_run_at, '2026-12-27T12:30:00.000Z')
})

test('an occurrence more than twelve hours late is recorded as missed and is never sent', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now })
  const made = k.create(task()).schedule
  now = Date.parse('2026-12-27T01:00:00Z')
  assert.deepEqual(k.tick(now), [])
  assert.equal(ledger.calls.length, 0)
  const view = k.get(made.schedule_id)
  assert.deepEqual([view.last.state, view.last.sent_at, view.last.reason, view.last.late], ['missed', null, 'expired_over_12h', false])
  assert.equal(view.next_run_at, '2026-12-27T12:30:00.000Z')
})

test('pause stops claiming and resume schedules only a future occurrence', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now })
  const made = k.create(task()).schedule
  const paused = k.control('pause', { schedule_id: made.schedule_id, generation: made.generation }).schedule
  assert.deepEqual([paused.enabled, paused.generation], [false, 2])
  now = Date.parse('2026-12-25T13:00:00Z')
  assert.deepEqual(k.tick(now), [])
  const resumed = k.control('resume', { schedule_id: made.schedule_id, generation: paused.generation }).schedule
  assert.equal(resumed.enabled, true)
  assert.equal(resumed.generation, 3)
  assert.equal(resumed.next_run_at, '2026-12-26T12:30:00.000Z')
  now = Date.parse('2026-12-26T12:30:00Z')
  assert.equal(k.tick(now).length, 1)
  assert.equal(ledger.calls.length, 1)
})

test('a committed send followed by a crash is replayed with the same request id; it is not sent twice', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  let state = { afterCommit: true }
  const ledger = stubLedger(db, {
    afterCommit(input: any) {
      if (state.afterCommit) {
        state.afterCommit = false
        // The message was committed, but the process died before recording it.
        ledger.requests.set(input.client_request_id, 'kept-message-id')
        throw new Error('simulated crash after commit')
      }
    },
  })
  const k = new ScheduledTasks(ledger, { clock: () => now, leaseMs: 1000 })
  const made = k.create(task()).schedule
  now = Date.parse('2026-12-24T12:30:00Z')
  const first = k.tick(now)
  assert.equal(first[0].result, 'unsure')
  assert.equal(k.get(made.schedule_id).last_result, 'unsure')
  assert.equal(k.get(made.schedule_id).last.state, 'unsure')
  assert.deepEqual(k.tick(now + 500), [])
  assert.deepEqual(k.tick(now + 1000), [], 'an unknown result is not resent automatically even after a lease expires')
  k.control('retry', { schedule_id: made.schedule_id, generation: made.generation, scheduled_for: now })
  const recovered = k.tick(now + 1000)
  assert.equal(recovered[0].result, 'delivered')
  assert.equal(recovered[0].deduplicated, true)
  assert.equal(recovered[0].message_id, 'kept-message-id')
  assert.equal([...ledger.requests.values()].filter((v) => v === 'kept-message-id').length, 1)
  assert.equal(ledger.calls.length, 2)
})

test('a crash after claiming but before any send waits for the lease and then delivers exactly once', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now, leaseMs: 5000 })
  const made = k.create(task()).schedule
  now = Date.parse('2026-12-24T12:30:00Z')
  const claimed = k.claimDue(now)
  assert.equal(claimed.length, 1)
  assert.equal(ledger.calls.length, 0)
  assert.equal(k.get(made.schedule_id).last_result, 'delivering')
  assert.deepEqual(k.claimDue(now + 1), [], 'another live worker must not take a fresh claim')
  const restarted = new ScheduledTasks(ledger, { clock: () => now + 5000, leaseMs: 5000 })
  const result = restarted.tick(now + 5000)
  assert.equal(result.length, 1)
  assert.equal(result[0].result, 'delivered')
  assert.equal(result[0].deduplicated, false)
  assert.equal(ledger.calls.length, 1)
})

test('an uncertain throw stays unsure and needs an explicit retry; ordinary ticks do not hammer it', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  let fail = true
  const ledger = stubLedger(db, { fail: false })
  const base = ledger.submit
  ledger.submit = (...args) => {
    if (fail) { fail = false; throw Object.assign(new Error('disk busy'), { code: 'disk_busy' }) }
    return base(...args)
  }
  const k = new ScheduledTasks(ledger, { clock: () => now, leaseMs: 10 })
  const made = k.create(task()).schedule
  now = Date.parse('2026-12-24T12:30:00Z')
  assert.equal(k.tick(now)[0].result, 'unsure')
  assert.equal(k.get(made.schedule_id).last_error, 'disk_busy')
  assert.deepEqual(k.tick(now + 100_000), [])
  assert.equal(ledger.calls.length, 0, 'the failed call never reached the message store')
  assert.throws(() => k.control('retry', { schedule_id: made.schedule_id, generation: made.generation, scheduled_for: 'bad' }), (e: any) => e.message === 'invalid_input')
  assert.equal(k.control('retry', { schedule_id: made.schedule_id, generation: made.generation, scheduled_for: now }).schedule.last_result, 'delivering')
  assert.equal(k.tick(now + 100_000)[0].result, 'delivered')
  assert.equal(ledger.calls.length, 1)
})

test('a definite refusal is failed with its reason, is not expiring/retryable as unsure, and does not appear in attention', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  ledger.submit = () => { throw Object.assign(new Error('space_archived'), { status: 409 }) }
  const k = new ScheduledTasks(ledger, { clock: () => now, leaseMs: 10 })
  const made = k.create(task()).schedule
  now = Date.parse('2026-12-24T12:30:00Z')
  const first = k.tick(now)
  assert.deepEqual([first[0].result, first[0].error], ['failed', 'space_archived'])
  const view = k.get(made.schedule_id)
  assert.deepEqual([view.last.state, view.last.reason, view.last.sent_at], ['failed', 'space_archived', null])
  assert.deepEqual(k.attention(), [])
  assert.throws(() => k.control('retry', { schedule_id: made.schedule_id, generation: made.generation, scheduled_for: now }), (e: any) => e.message === 'schedule_run_not_retryable')
  assert.deepEqual(k.tick(now + 100_000), [])
})

test('selected weekdays follow the local date: Monday 1 through Sunday 7', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z') // Thursday in Beijing
  const k = new ScheduledTasks(stubLedger(db), { clock: () => now })
  const made = k.create(task({ days: [1, 3, 5] })).schedule
  assert.equal(made.next_run_at, '2026-12-25T12:30:00.000Z') // Friday
  now = Date.parse('2026-12-25T13:00:00Z')
  const paused = k.control('pause', { schedule_id: made.schedule_id, generation: made.generation }).schedule
  const resumed = k.control('resume', { schedule_id: made.schedule_id, generation: paused.generation }).schedule
  assert.equal(resumed.next_run_at, '2026-12-28T12:30:00.000Z') // Monday
  assert.throws(() => k.create(task({ days: [0] })), (e: any) => e.message === 'invalid_input')
})

test('editing time, text and members bumps generation, rejects stale cards, and keeps old message provenance after deletion', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now })
  const made = k.create(task()).schedule
  const edited = k.control('update', { schedule_id: made.schedule_id, generation: made.generation,
    title: '改过的名字', body: '改过的正文', local_time: '21:15', member_ids: ['b'] }).schedule
  assert.deepEqual([edited.generation, edited.next_run_at, edited.title, edited.member_ids], [2, '2026-12-24T13:15:00.000Z', '改过的名字', ['b']])
  assert.throws(() => k.control('pause', { schedule_id: made.schedule_id, generation: made.generation }), (e: any) => e.message === 'stale_generation')
  assert.deepEqual(k.tick(Date.parse('2026-12-24T12:30:00Z')), [], 'old time was replaced')
  now = Date.parse('2026-12-24T13:15:00Z')
  const sent = k.tick(now)[0]
  assert.equal(ledger.calls[0].input.body, '改过的正文')
  assert.deepEqual(ledger.calls[0].input.mentioned_member_ids, ['b'])
  assert.deepEqual(k.source(sent.message_id), { kind: 'scheduled', schedule_id: made.schedule_id, title: '改过的名字',
    due_at: '2026-12-24T13:15:00.000Z', sent_at: '2026-12-24T13:15:00.000Z', late: false, catch_up: false, skipped: 0, made_by: null, written_by: null })
  k.control('remove', { schedule_id: made.schedule_id, generation: edited.generation })
  assert.deepEqual(k.list(), [])
  assert.equal(k.source(sent.message_id).title, '改过的名字', 'deleting a task must not erase what old messages were')
})

test('run now asks for one immediate delivery without changing the next regular occurrence', () => {
  const db = database()
  const now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now, leaseMs: 1000 })
  const made = k.create(task()).schedule
  k.control('run_now', { schedule_id: made.schedule_id, generation: made.generation })
  assert.equal(ledger.calls.length, 0, 'control only records the request')
  const sent = k.tick(now)
  assert.equal(sent.length, 1)
  assert.deepEqual([sent[0].result, sent[0].skipped, sent[0].late], ['delivered', 0, false])
  assert.equal(k.get(made.schedule_id).next_run_at, '2026-12-24T12:30:00.000Z')
  assert.deepEqual(k.tick(now), [])
})

test('a one-time task disables itself after delivery and cannot be resumed as a duplicate send', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now })
  const at = Date.parse('2026-12-24T04:00:00Z')
  const made = k.create(task({ mode: 'once', at, local_time: undefined })).schedule
  assert.equal(made.next_run_at, '2026-12-24T04:00:00.000Z')
  now = at
  assert.equal(k.tick(now)[0].result, 'delivered')
  const after = k.get(made.schedule_id)
  assert.equal(after.enabled, false)
  assert.equal(after.completed, true)
  assert.equal(after.next_run_at, null)
  assert.throws(() => k.control('resume', { schedule_id: made.schedule_id, generation: made.generation }), (e: any) => e.message === 'schedule_completed')
  assert.deepEqual(k.tick(at + 100_000), [])
})

test('cut off after the claim and found again a day later: nothing is sent by itself, the operator decides', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now, leaseMs: 10 })
  const made = k.create(task()).schedule
  const due = now = Date.parse('2026-12-24T12:30:00Z')
  assert.equal(k.claimDue(now).length, 1)
  now = Date.parse('2026-12-25T03:00:00Z')
  assert.deepEqual(new ScheduledTasks(ledger, { clock: () => now, leaseMs: 10 }).tick(now), [])
  assert.equal(ledger.calls.length, 0)
  assert.equal(k.get(made.schedule_id).last.state, 'unsure')
  assert.equal(k.attention().length, 1)
  k.control('retry', { schedule_id: made.schedule_id, generation: 1, scheduled_for: due })
  const [sent] = k.tick(now)
  assert.deepEqual([sent.result, sent.late, k.source(sent.message_id).late], ['delivered', true, true])
})

test('a claim taken up again within the hours is marked late', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  const k = new ScheduledTasks(ledger, { clock: () => now, leaseMs: 10 })
  k.create(task())
  now = Date.parse('2026-12-24T12:30:00Z')
  k.claimDue(now)
  now += 3 * 3600_000
  const [sent] = k.tick(now)
  assert.deepEqual([sent.result, sent.late], ['delivered', true])
})

test('an unsure send the operator has seen no longer waits, and is still not called sent', () => {
  const db = database()
  let now = Date.parse('2026-12-24T03:00:00Z')
  const ledger = stubLedger(db)
  ledger.submit = () => { throw new Error('disk busy') }
  const k = new ScheduledTasks(ledger, { clock: () => now, leaseMs: 10 })
  const made = k.create(task()).schedule
  const due = now = Date.parse('2026-12-24T12:30:00Z')
  k.tick(now)
  assert.equal(k.attention().length, 1)
  k.control('settle', { schedule_id: made.schedule_id, generation: 1, scheduled_for: due })
  assert.deepEqual(k.attention(), [])
  assert.deepEqual([k.get(made.schedule_id).last.state, k.get(made.schedule_id).last.settled], ['unsure', true])
  assert.throws(() => k.control('settle', { schedule_id: made.schedule_id, generation: 1, scheduled_for: due + 1 }), (e: any) => e.message === 'schedule_run_not_retryable')
})

test('tasks and messages from before members could make one stay the user\'s', () => {
  const db = database()
  const before = new ScheduledTasks(stubLedger(db), { clock: () => Date.parse('2026-12-24T10:00:00Z') })
  const { schedule } = before.create(task())
  const [sent] = before.tick(Date.parse('2026-12-24T12:30:00Z'))
  for (const [table, columns] of [['scheduled_tasks', ['made_by', 'written_by', 'stopped_by']], ['scheduled_message_sources', ['made_by', 'written_by']]]) {
    for (const name of columns) db.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`)
  }
  const after = new ScheduledTasks(stubLedger(db), { clock: () => Date.parse('2026-12-24T13:00:00Z') })
  const kept = after.get(schedule.schedule_id)
  assert.deepEqual([kept.made_by, kept.written_by, kept.enabled, kept.next_run_at], [null, null, true, '2026-12-25T12:30:00.000Z'])
  assert.deepEqual([after.writer(sent.message_id), after.source(sent.message_id).title], [null, schedule.title])
})
