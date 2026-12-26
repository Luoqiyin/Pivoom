import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage, record } from './storage.mts'
import { Memory } from './memory.mjs'
import { MemoryOrganizer, auditSamples, ruleSignals } from './memory-organizer.mts'
import { operator } from '../group/state.mjs'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-organizer-'))
  let store = openStorage(root)
  t.after(() => { try { store.close() } catch {} rmSync(root, { recursive: true, force: true }) })
  const ledger: any = { db: store.db, canRead: () => true, space: () => ({ kind: 'lobby', state: 'active', title: '大厅' }) }
  const memory = new Memory(ledger, root) as any
  const org: MemoryOrganizer = memory.organizer
  store.db.prepare("INSERT OR IGNORE INTO members(member_id,display_name) VALUES ('member-a','甲')").run()
  store.db.prepare("INSERT INTO spaces(space_id,kind,title,revision,peer_id) VALUES ('direct-a','direct','私聊',1,'member-a')").run()
  const addMessage = (space: string, id: string, at: string, body: string, author = operator) =>
    store.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status,posted)
      VALUES (?,?,?,?,?,?,'[]','imported',1)`).run(space, id, author, '发言者', body, at)
  return {
    db: store.db, root, memory, org, addMessage,
    reopen() {
      store.close()
      store = openStorage(root)
      ledger.db = store.db
      const next = new Memory(ledger, root) as any
      return { org: next.organizer as MemoryOrganizer, db: store.db }
    },
  }
}

test('delivery and correction triggers are idempotent numeric records, including private vs shared scope', t => {
  const f = fixture(t)
  const at = '2026-12-23T06:00:00.000Z'
  const work = { space_id: 'lobby', work_id: 'w1', generation: 2, result_message_id: 'reply1', owner_id: 'member-a' }
  assert.equal(f.org.delivery(work, 'done', at), true)
  assert.equal(f.org.delivery(work, 'done', at), false)
  assert.equal(f.org.delivery(work, 'progress', at), false)
  assert.equal(f.org.delivery({ ...work, space_id: 'direct-a' }, 'partial', at), true)
  const jobs = f.db.prepare('SELECT trigger,scope,member_id,state,signal FROM memory_org_jobs ORDER BY rowid').all() as any[]
  assert.deepEqual(jobs.map(row => ({ ...row })), [
    { trigger: 'delivery', scope: 'shared', member_id: '', state: 'queued', signal: 'delivered' },
    { trigger: 'delivery', scope: 'private', member_id: 'member-a', state: 'queued', signal: 'delivered' },
  ])
  assert.equal(f.org.correction('lobby', 'member-a', 'card1', 2, 'correct', at), true)
  assert.equal(f.org.correction('lobby', 'member-a', 'card1', 2, 'correct', at), false)
  const correction = f.db.prepare("SELECT scope,state,reason FROM memory_org_jobs WHERE trigger='correction'").get() as any
  assert.deepEqual({ ...correction }, { scope: 'private', state: 'settled', reason: 'user_edited_card' })
  assert.equal((f.db.prepare("SELECT count(*) AS n FROM memory_org_jobs WHERE trigger='correction' AND state='queued'").get() as any).n, 0,
    'a user-edited card never schedules generation of another card')
  const columns = (f.db.prepare('PRAGMA table_info(memory_org_jobs)').all() as { name: string }[]).map(row => row.name)
  assert.equal(columns.some(name => /body|text|quote|content/u.test(name)), false)
  assert.equal(f.org.delivery(work, 'done', at), false)
  assert.equal((f.db.prepare("SELECT n FROM memory_org_counts WHERE trigger='delivery' AND outcome='duplicate'").get() as any).n, 2)
})

test('quiet trigger waits ten minutes, batches a window once, survives restart and is cleaned with its room', t => {
  const f = fixture(t)
  const base = Date.parse('2026-12-23T06:00:00.000Z')
  f.addMessage('lobby', 'm1', new Date(base).toISOString(), '普通的一句')
  assert.equal(f.org.tick(base + 9 * 60_000), 0)
  assert.equal((f.db.prepare('SELECT count(*) AS n FROM memory_org_cursors').get() as any).n, 0)
  assert.equal(f.org.tick(base + 10 * 60_000), 1)
  assert.equal(f.org.tick(base + 15 * 60_000), 0)
  f.addMessage('lobby', 'm2', new Date(base + 11 * 60_000).toISOString(), '第二句')
  assert.equal(f.org.tick(base + 15 * 60_000), 0)
  assert.equal(f.org.tick(base + 21 * 60_000), 1)
  assert.equal((f.db.prepare("SELECT count(*) AS n FROM memory_org_jobs WHERE trigger='quiet'").get() as any).n, 2)
  assert.deepEqual({ ...(f.db.prepare("SELECT scope,member_id FROM memory_org_jobs WHERE trigger='quiet' LIMIT 1").get() as any) },
    { scope: 'shared', member_id: '' })
  assert.deepEqual((f.db.prepare("SELECT subject_id,source_message_id FROM memory_org_jobs WHERE trigger='quiet' ORDER BY rowid").all() as any[]).map(row => ({ ...row })),
    [{ subject_id: 'm1', source_message_id: 'm1' }, { subject_id: 'm2', source_message_id: 'm2' }], 'each window knows where it begins and ends')
  const reopened = f.reopen()
  assert.equal(reopened.org.tick(base + 30 * 60_000), 0, 'cursor is durable; the same quiet window is not queued twice')
  assert.equal((reopened.db.prepare("SELECT count(*) AS n FROM memory_org_jobs WHERE trigger='quiet'").get() as any).n, 2)
  reopened.db.prepare("DELETE FROM memory_org_jobs WHERE space_id='lobby'").run()
  assert.equal(reopened.org.summary('lobby').jobs.length, 0, 'room cleanup deletes these rows through space_id')
})

test('what the user took back leaves no signal', t => {
  const f = fixture(t)
  const base = Date.parse('2026-12-23T06:00:00.000Z')
  f.addMessage('lobby', 'm1', new Date(base).toISOString(), '以后回答都先给结论，再解释理由。')
  f.addMessage('lobby', 'm2', new Date(base).toISOString(), '普通的一句')
  record(f.db, 'lobby', 'message.withdrawn', 'm1', {})
  assert.equal(f.org.tick(base + 10 * 60_000), 1)
  assert.deepEqual({ ...(f.db.prepare('SELECT subject_id,signal FROM memory_org_jobs').get() as any) }, { subject_id: 'm2', signal: '' })
})

test('sentences the rules were never fitted to: half are missed and over half of the wrong ones hit', () => {
  const { positive, negative, tp, fp } = auditSamples(JSON.parse(readFileSync(new URL('./fixtures/memory-organizer-unseen.json', import.meta.url), 'utf8')))
  // Not a target. It is why a hit alone must never become a memory.
  assert.deepEqual({ positive, negative, tp, fp }, { positive: 12, negative: 14, tp: 6, fp: 8 })
})

test('fixed forty-dialogue samples: conservative rules report misses instead of guessing', t => {
  const f = fixture(t)
  const samples = JSON.parse(readFileSync(new URL('./fixtures/memory-organizer-samples.json', import.meta.url), 'utf8'))
  assert.equal(samples.length, 40)
  assert.equal(samples.filter((s: any) => s.label === 'remember').length, 20)
  assert.equal(samples.filter((s: any) => s.label === 'ignore').length, 20)
  const report = auditSamples(samples)
  assert.deepEqual({ total: report.total, positive: report.positive, negative: report.negative, tp: report.tp, fp: report.fp, fn: report.fn, tn: report.tn },
    { total: 40, positive: 20, negative: 20, tp: 13, fp: 0, fn: 7, tn: 20 })
  assert.deepEqual(report.falsePositives, {})
  assert.deepEqual(report.missed, { preference: 1, correction: 5, explicit_fact: 1 })
  assert.deepEqual(ruleSignals('以后再说吧，现在先不管这个。'), [])
  assert.deepEqual(ruleSignals('密码是 hunter2'), [])
  // Rule output is only a signal label, never extracted memory text or a stored card.
  assert.deepEqual(ruleSignals('以后回答都先给结论，再解释理由。'), ['durable_directive'])
  assert.deepEqual(ruleSignals('记住我不喝咖啡'), ['explicit_remember'])
  assert.equal((f.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='memory_cards'").get() as any).n, 0)
})

test('quiet-window signals count only the user\'s own words, not member words sent by a scheduled task', t => {
  const f = fixture(t)
  f.db.exec('CREATE TABLE scheduled_message_sources(message_id TEXT PRIMARY KEY, written_by TEXT)')
  const base = Date.parse('2026-12-23T06:00:00.000Z')
  f.addMessage('lobby', 'scheduled', new Date(base).toISOString(), '以后回答都先给结论，再解释理由。')
  f.db.prepare("INSERT INTO scheduled_message_sources VALUES ('scheduled','member-a')").run()
  assert.equal(f.org.tick(base + 10 * 60_000), 1)
  assert.deepEqual((f.db.prepare('SELECT signal FROM memory_org_jobs ORDER BY rowid').all() as any[]).map(row => row.signal), [''])
  // The same words from the user remain a signal.
  f.addMessage('lobby', 'direct', new Date(base + 11 * 60_000).toISOString(), '以后回答都先给结论，再解释理由。')
  assert.equal(f.org.tick(base + 22 * 60_000), 1)
  assert.deepEqual((f.db.prepare('SELECT signal FROM memory_org_jobs ORDER BY rowid').all() as any[]).map(row => row.signal), ['', 'durable_directive'])
})
