import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OwnTurns } from './own-turns.mts'
import type { OwnWork } from './platform-registry.mts'
import { clearProcess } from './process-store.mts'
import { processStep, processSummaries, processView } from './process-view.mts'
import { openStorage } from './storage.mts'

function book(t: TestContext) {
  const path = mkdtempSync(join(tmpdir(), 'own-turns-')), store = openStorage(path), { db } = store
  t.after(() => { store.close(); rmSync(path, { recursive: true, force: true }) })
  // One conversation that worked in two rooms, last in the second.
  const columns = db.prepare('PRAGMA table_info(spaces)').all().map((c) => String(c.name))
  db.exec(`INSERT INTO spaces(${columns}) SELECT ${columns.map((c) => (c === 'space_id' ? "'room'" : c === 'kind' ? "'room'" : c))} FROM spaces WHERE space_id='lobby'`)
  db.exec("INSERT OR IGNORE INTO grants(space_id,member_id,can_read,can_write) VALUES('room','mem_jia',1,1),('lobby','mem_jia',1,1)")
  db.exec('CREATE TABLE IF NOT EXISTS session_runs(attempt_id TEXT PRIMARY KEY,session_key TEXT NOT NULL,platform TEXT NOT NULL,move TEXT) STRICT')
  db.exec(`INSERT INTO session_pool(session_key,member_id,platform,session_hash,session_ref,cwd,origin,access,domain) VALUES('key','mem_jia','claude','h','native','','user','granted','desktop')`)
  for (const [space, n] of [['lobby', 1], ['room', 2]] as const) db.exec(`
    INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status) VALUES('${space}','q${n}','mem_jia','demo','demo','now','[]','imported');
    INSERT INTO native_bindings(space_id,member_id,binding_rev,policy_rev,session_hash,purpose,display_name,expires_at,platform) VALUES('${space}','mem_jia',1,1,'hash','chat','demo','later','claude');
    INSERT INTO native_turns(attempt_id,action_id,client_request_id,space_id,member_id,binding_rev,message_id,created_at,state,prompt_hash) VALUES('t${n}','act${n}','r${n}','${space}','mem_jia',1,'q${n}','now','replied','hash');
    INSERT INTO session_runs(attempt_id,session_key,platform) VALUES('t${n}','key','claude');`)
  return db
}
const work = (state: OwnWork['state'], extra: Partial<OwnWork> = {}): OwnWork => ({ nativeId: 'native', id: 'own-1', state, startedAt: '2026-01-01T00:00:00.000Z', endedAt: state === 'running' ? null : '2026-01-01T00:01:00.000Z',
  items: [{ id: '1', type: 'step', verb: 'read', target: 'a.md', status: state === 'running' ? 'running' : 'completed', detail: { path: 'C:/x/a.md' } }], ...extra })

test('a turn of its own stands in the room its conversation works for, live and afterwards, for the user alone', (t) => {
  const db = book(t), told: string[] = [], own = new OwnTurns(db, () => 'zh', (space, reason) => told.push(space + ':' + reason))
  own.take('claude', [work('running'), work('running', { id: 'stranger', nativeId: 'nobody' })])
  assert.deepEqual(processSummaries(db, 'lobby', true), [])
  const [live, more] = processSummaries(db, 'room', true)
  assert.equal(more, undefined)
  assert.deepEqual([live!.source_message_id, live!.state, live!.now?.type === 'activity' && live!.now.summary], [null, 'running', '读取 a.md'])
  own.take('claude', [work('completed')])
  assert.deepEqual(processSummaries(db, 'room', true), [])
  const [done] = processSummaries(db, 'room')
  assert.deepEqual([done!.state, done!.steps, done!.started_at, done!.ended_at], ['completed', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z'])
  assert.deepEqual([told[0], told.at(-1)], ['room:process', 'room:own_turn'])
  const view = processView(db, 'room', 'own-1')
  assert.equal(processStep(db, 'room', 'own-1', view.entries[0]!.event_id).detail!.path, 'C:/x/a.md')
  assert.throws(() => processView(db, 'lobby', 'own-1'), /not_found/)
  db.exec("UPDATE grants SET can_write=0,can_read=0 WHERE space_id='room'")
  assert.deepEqual(processSummaries(db, 'room'), [], 'not in that room, not shown')
})

test('the room it was given to comes first; one cut off by closing Pivoom is over, and clearing leaves nothing', (t) => {
  const db = book(t)
  db.exec("INSERT INTO session_assignments VALUES('lobby','mem_jia','key',0,1,'mem_jia','now','now')")
  new OwnTurns(db, () => 'zh', () => {}).take('claude', [work('running')])
  assert.equal(processSummaries(db, 'lobby', true).length, 1)
  new OwnTurns(db, () => 'zh', () => {})
  assert.deepEqual(processSummaries(db, 'lobby').map((one) => [one.state, one.steps]), [['unknown', 1]])
  clearProcess(db)
  assert.deepEqual([processSummaries(db, 'lobby'), db.prepare('SELECT count(*) n FROM own_turns').get()!.n], [[], 0])
})
