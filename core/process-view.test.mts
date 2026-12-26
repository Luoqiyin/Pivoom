import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from './storage.mts'
import { operator } from '../group/state.mjs'
import type { ProcessEntry } from '../shared/process.mts'
import { processSize, processSummaries, processView } from './process-view.mts'

/** The words of an entry, whichever kind it is. */
const said = (entry: ProcessEntry | null | undefined) => entry && (entry.type === 'activity' ? entry.summary : entry.text)
const T = (s: number) => new Date(Date.parse('2026-12-23T04:00:00.000Z') + s * 1000).toISOString()
function fixture(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'process-view-'))
  const store = openStorage(path)
  t.after(() => { store.close(); rmSync(path, { recursive: true, force: true }) })
  const { db } = store
  db.exec(`INSERT INTO native_bindings(space_id,member_id,binding_rev,policy_rev,session_hash,purpose,display_name,expires_at,platform)
    VALUES ('lobby','${operator}',1,1,'hash','chat','A','later','codex')`)
  let seq = 0
  const message = (id: string, author: string = operator, at = T(0), read = true) => {
    db.prepare("INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status) VALUES('lobby',?,?,'x',?,?,'[]','imported')").run(id, author, 'body of ' + id, at)
    if (read) db.prepare('INSERT INTO readers VALUES(?,?,?)').run('lobby', id, operator)
  }
  const turn = (id: string, state: string, question: string, reply: string | null = null, at = T(1)) => db.prepare(`INSERT INTO native_turns(attempt_id,action_id,client_request_id,space_id,member_id,binding_rev,message_id,created_at,state,prompt_hash,reply_message_id)
    VALUES(?,?,?,'lobby','${operator}',1,?,?,?,'hash',?)`).run(id, 'act' + id, 'req' + id, question, at, state, reply)
  const speech = (id: string, text: string, at: number, status = 'complete') => db.prepare("INSERT INTO process_entries(attempt_id,seq,event_id,type,item_id,created_at,text,status,kind,started_at,ended_at) VALUES(?,?,?,'speech',?,?,?,?,NULL,NULL,NULL)").run(id, ++seq, 'e' + seq, 's' + seq, T(at), text, status)
  const step = (id: string, text: string, at: number, end: number | null, status = end === null ? 'running' : 'completed') => db.prepare("INSERT INTO process_entries(attempt_id,seq,event_id,type,item_id,created_at,text,status,kind,started_at,ended_at) VALUES(?,?,?,'activity',?,?,?,?,'read',?,?)").run(id, ++seq, 'e' + seq, 'p' + seq, T(at), text, status, T(at), end === null ? null : T(end))
  return { db, message, turn, speech, step }
}

test('a member at work shows the step still going on, and what it says once that is newer', (t) => {
  const f = fixture(t)
  f.message('q')
  f.turn('a', 'running', 'q')
  assert.deepEqual(processSummaries(f.db, 'lobby', true).map((one) => [one.state, one.now, one.steps]), [['running', null, 0]])
  f.speech('a', 'first', 2)
  f.step('a', 'long one', 3, null)
  f.step('a', 'quick one', 4, 5)
  assert.equal(said(processSummaries(f.db, 'lobby', true)[0]?.now), 'long one')
  f.speech('a', 'half a sent', 6, 'streaming')
  const [now] = processSummaries(f.db, 'lobby', true)
  assert.ok(now?.now?.type === 'speech')
  assert.deepEqual([now.now.text, now.now.phase], ['half a sent', 'streaming'])
  assert.deepEqual([now.speeches, now.steps, now.failed, now.last_activity_at, now.ended_at], [2, 2, 0, T(6), null])
})

test('one waiting step makes the member wait, whatever else runs beside it', (t) => {
  const f = fixture(t)
  f.message('q')
  f.turn('a', 'running', 'q')
  f.step('a', 'asks', 2, null, 'waiting')
  f.step('a', 'reads', 3, null)
  const [one] = processSummaries(f.db, 'lobby', true)
  assert.deepEqual([one?.state, said(one?.now)], ['waiting', 'asks'])
  assert.equal(processView(f.db, 'lobby', 'a').state, 'waiting')
})

test('once over, a turn is one line with its answer; a step nobody closed is not called running', (t) => {
  const f = fixture(t)
  f.message('q')
  f.message('r', operator, T(30))
  f.turn('a', 'replied', 'q', 'r')
  f.step('a', 'reads', 2, 4)
  f.step('a', 'breaks', 5, 6, 'failed')
  f.step('a', 'left open', 7, null)
  f.message('q2')
  f.turn('b', 'replied', 'q2')
  assert.deepEqual(processSummaries(f.db, 'lobby', true), [])
  const all = processSummaries(f.db, 'lobby')
  assert.equal(all.length, 1, 'a turn that left nothing to see is not listed')
  assert.deepEqual([all[0]?.state, all[0]?.reply_message_id, all[0]?.ended_at, all[0]?.failed, all[0]?.now, all[0]?.resumed], ['completed', 'r', T(30), 1, null, false])
  const view = processView(f.db, 'lobby', 'a')
  assert.deepEqual(view.entries.map((entry) => entry.type === 'activity' && entry.status), ['completed', 'failed', 'cancelled'])
  assert.equal(view.reply?.text, 'body of r')
})

test('work taken up again keeps what came before the break', (t) => {
  const f = fixture(t)
  f.message('q')
  f.message('r', operator, T(900))
  f.turn('a', 'resumed', 'q')
  f.speech('a', 'before', 2)
  f.turn('b', 'replied', 'q', 'r', T(800))
  f.db.prepare("INSERT INTO turn_resumptions VALUES('a','b',1,1,0)").run()
  const all = processSummaries(f.db, 'lobby')
  assert.deepEqual(all.map((one) => [one.attempt_id, one.speeches, one.resumed]), [['b', 1, true]])
  f.step('b', 'after', 801, 802)
  assert.deepEqual(processView(f.db, 'lobby', 'b').entries.map(said), ['before', 'after'])
})

test('a turn whose question the user cannot read shows nothing', (t) => {
  const f = fixture(t)
  f.message('hidden', operator, T(0), false)
  f.turn('a', 'running', 'hidden')
  f.speech('a', 'secret', 2)
  assert.deepEqual(processSummaries(f.db, 'lobby'), [])
  assert.throws(() => processView(f.db, 'lobby', 'a'), /not_found/)
  assert.throws(() => processView(f.db, 'elsewhere', 'a'), /not_found/)
  assert.deepEqual(processSize(f.db), { turns: 1, bytes: 6 })
})
