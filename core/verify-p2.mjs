import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

// Offline only. No adapter imports, native commands, session discovery or credentials.
const root = process.argv[2]
const log = readFileSync(join(root,'events.ndjson'),'utf8').trim().split('\n').map(line=>JSON.parse(line))
const history = JSON.parse(readFileSync(join(root,'readback.json'),'utf8'))
const db = new DatabaseSync(join(root,'state','core.sqlite'),{readOnly:true})
try {
  assert.equal(db.prepare('PRAGMA quick_check').get().quick_check,'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
  const turns = db.prepare('SELECT * FROM native_turns ORDER BY rowid').all()
  const reserves = log.filter(e=>e.type==='reserve')
  assert.equal(reserves.length,15)
  assert.equal(history.length,11)
  assert.equal(turns.length,13)
  const find = (id,member='blue')=>turns.find(t=>t.client_request_id===id && t.member_id===member)
  const trace = id=>db.prepare('SELECT kind,detail FROM receipts WHERE subject_id=? ORDER BY seq').all(id)
    .map(r=>({...JSON.parse(r.detail),kind:r.kind}))
  const deliveries = id=>db.prepare('SELECT d.* FROM deliveries d JOIN messages m USING(space_id,message_id) '+
    'WHERE m.client_request_id=? ORDER BY d.rowid').all(id)
  const byEvent = (type,id)=>log.findIndex(e=>e.type===type && e.id===id)
  for (const t of turns) {
    const receipts = trace(t.attempt_id)
    assert.equal(reserves.filter(e=>e.id===t.attempt_id && e.op==='prompt').length,1)
    assert.equal(receipts.filter(r=>r.kind==='turn.submitted').length,1)
    if (t.member_id === 'blue') {
      const matches = history.filter(turn=>turn.inputs[0]?.client===t.attempt_id)
      assert.equal(matches.length,1)
      const [turn] = matches
      assert.deepEqual(turn.inputs.map(i=>i.hash),[t.prompt_hash,...JSON.parse(t.amendments).map(a=>a.hash)])
      assert.equal(turn.status,t.reason==='cancelled'?'interrupted':'completed')
      assert.equal(receipts.filter(r=>r.kind==='native.queued').length,1)
      const native = receipts.filter(r=>['native.started','native.terminal'].includes(r.kind))
      if (native.length) {
        assert.equal(native.length,2)
        assert.ok(native.every(r=>r.ref_hash===turn.hash))
      } else assert.ok(receipts.some(r=>r.kind==='turn.unknown_outcome'))
      for (const hash of turn.final) assert.ok(log.some(e=>e.platform==='codex'&&e.event==='agent_message_chunk'&&e.hash===hash))
    } else {
      assert.ok(log.some(e=>e.platform==='agy'&&e.type==='terminal'&&e.id===t.attempt_id&&e.outcome==='end_turn'))
    }
    if (t.reply_message_id) assert.ok(db.prepare('SELECT 1 FROM messages WHERE space_id=? AND message_id=? AND author_id=? AND reply_to_message_id=?')
      .get(t.space_id,t.reply_message_id,t.member_id,t.message_id))
  }
  const recovered = trace(find('steer').attempt_id)
  assert.ok(recovered.some(r=>r.kind==='turn.unknown_outcome'))
  assert.ok(recovered.some(r=>r.kind==='turn.replied'&&r.source==='session.load'))
  assert.equal(find('steer2').amendment_state,'acknowledged')
  assert.equal(find('checkpoint').amendment_state,'acknowledged')
  assert.ok(JSON.parse(find('checkpoint').checkpoint).next)
  assert.equal(find('stop').reason,'cancelled')
  assert.deepEqual(deliveries('both').map(d=>d.mode),['full','full'])
  assert.deepEqual(deliveries('chat').map(d=>[d.mode,d.wake]),[['summary','conversation'],['summary','conversation']])
  assert.deepEqual(deliveries('busy2').map(d=>d.mode),['full','summary'])
  assert.equal(find('both').state,'replied')
  assert.equal(find('both','green').state,'replied')
  assert.equal(find('chat').state,'replied')
  assert.equal(find('chat','green').state,'legitimate_silence')
  const first = find('busy2').attempt_id
  const next = find('later2').attempt_id
  assert.ok(byEvent('reserve',first)<byEvent('post','later2') && byEvent('post','later2')<byEvent('terminal',first))
  assert.ok(byEvent('terminal',first)<byEvent('reserve',next))
  assert.equal(find('later2','green'),undefined)
  console.log(JSON.stringify({reservations:reserves.length,codex_turns:history.length,
    codex_steers:reserves.filter(r=>r.op==='steer').length,agy_prompts:turns.filter(t=>t.member_id==='green').length,
    queue_receipts:db.prepare("SELECT count(*) n FROM receipts WHERE kind='native.queued'").get().n,
    matched_attempts:turns.length,recovered:'session.load',chat:['replied','legitimate_silence']}))
} finally { db.close() }
