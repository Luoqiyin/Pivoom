// Offline verifier for the isolated P1 fixture. No executable path or credential is needed.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digest } from './storage.mts'
import { Replay } from './projection.mjs'

const dir = process.argv[2]
if (!dir) throw Error('Pass the P1 evidence directory')
const rows = file => readFileSync(join(dir, file + '.ndjson'), 'utf8').trim().split('\n').map(JSON.parse)
const prompts = rows('turns')
const history = rows('replay')
const results = rows('results')
const observed = rows('stream').filter(e => e.mode === 'readback' &&
  ['user_message_chunk','agent_message_chunk'].includes(e.k))
assert.equal(prompts.length, 12)
assert.equal(observed.length, history.length)
history.forEach(({ sessionUpdate, content }, i) => {
  assert.equal(sessionUpdate, observed[i].k)
  assert.ok(digest(content.text) === observed[i].hash)
})
const inputs = history.filter(e => e.sessionUpdate === 'user_message_chunk').map(e => digest(e.content.text))
assert.equal(inputs.length, prompts.length)
const db = new DatabaseSync(join(dir, 'state', 'core.sqlite'), { readOnly: true })
try {
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
  const turns = db.prepare('SELECT * FROM native_turns ORDER BY rowid').all()
  const messages = db.prepare('SELECT * FROM messages').all()
  assert.equal(turns.length, 8)
  assert.equal(messages.length, 13)
  assert.ok(!messages.some(m => m.body.includes('蓝莓')))
  assert.ok(history.some(u => u.sessionUpdate === 'agent_message_chunk' && u.content.text.includes('蓝莓')))
  const modes = ['reply','steer','steeragain','silence','cancel','resume','loss','checkpoint']
  const summary = []
  const hashes = []
  for (const [i, turn] of turns.entries()) {
    const mode = modes[i]
    const trace = results.filter(r => r.mode === mode)
    assert.equal(turn.client_request_id, 'test-' + mode)
    assert.ok(trace.some(r => r.attempt === digest(turn.attempt_id)))
    assert.ok(trace.some(r => r.dedup === true))
    hashes.push(turn.prompt_hash, ...JSON.parse(turn.amendments).map(a => a.hash))
    const replay = new Replay(turn)
    history.forEach(update => replay.accept(update))
    const result = replay.final()
    const out = messages.filter(m => m.reply_to_message_id === turn.message_id)
    if (turn.reply_message_id) {
      assert.equal(out.length, 1)
      assert.ok(out[0].message_id === turn.reply_message_id && out[0].space_id === turn.space_id)
      assert.ok(out[0].body === result?.reply && out[0].author_id === turn.member_id)
    } else assert.equal(out.length, 0)
    if (mode === 'reply') assert.ok(result.reply.includes('测试员青竹') && result.reply.includes('23'))
    if (mode === 'steer') assert.equal(turn.state, 'withheld')
    if (mode === 'steeragain') {
      assert.equal(turn.amendment_state, 'acknowledged')
      assert.ok(result.reply === '紫藤')
    }
    if (mode === 'silence') {
      assert.equal(result.kind, 'silence')
      assert.equal(turn.state, 'legitimate_silence')
    }
    if (mode === 'cancel') {
      assert.equal(turn.state, 'stopped')
      assert.ok(trace.some(r => r.result === 'cancelled'))
    }
    if (mode === 'resume') assert.ok(result.reply === '红杉')
    if (mode === 'loss') {
      assert.ok(trace.some(r => r.held && r.original === 'end_turn'))
      assert.ok(trace.some(r => r.outcome === 'unknown_outcome'))
      assert.ok(results.some(r => r.mode === 'recover' && r.outcome === 'replied' &&
        r.attempt === digest(turn.attempt_id)))
      assert.ok(db.prepare(`SELECT 1 FROM receipts WHERE subject_id=? AND
        json_extract(detail,'$.source')='session.load'`).get(turn.attempt_id))
    }
    if (mode === 'checkpoint') {
      assert.equal(turn.state, 'stopped')
      assert.equal(turn.amendment_state, 'acknowledged')
      assert.ok(result.checkpoint?.next && result.checkpoint.progress)
      assert.ok(results.some(r => r.mode === 'readback' && r.loaded === 'paused'))
    }
    if (result?.checkpoint) {
      const row = db.prepare('SELECT summary FROM candidates WHERE attempt_id=?').get(turn.attempt_id)
      assert.ok(row?.summary === JSON.stringify(result.checkpoint))
    }
    summary.push({ mode, state: turn.state, replies: out.length })
  }
  assert.ok(hashes.length === inputs.length - 1 && hashes.every((hash,i) => hash === inputs[i+1]))
  console.log(JSON.stringify({ prompts: prompts.length, events: history.length, messages: messages.length, summary }))
} finally { db.close() }
