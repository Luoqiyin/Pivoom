import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openHost } from './host.mts'
import { Replay } from './projection.mjs'
import { NativeSession } from './native.mjs'
import { digest } from './storage.mts'

const chunk = (text, sessionUpdate = 'agent_message_chunk') => ({
  sessionUpdate, content: { type: 'text', text },
})
const user = text => chunk(text, 'user_message_chunk')
const sleep = () => new Promise(resolve => setImmediate(resolve))
const answer = (turn, extra = {}) => JSON.stringify({
  kind: 'reply', reply: '正式答复', progress: '已核第一项', next: '核第二项', attempt: turn.attempt_id, ...extra,
})
const options = [{ kind: 'allow_always', optionId: 'always' }, { kind: 'allow_once', optionId: 'yes' },
  { kind: 'reject_once', optionId: 'no' }]
const operation = { toolCall: { toolCallId: 'one', kind: 'edit', title: '修改合成样本' }, options }

async function fixture(t, steering = false) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-native-'))
  const history = []
  const requests = []
  const notices = []
  const b = { executable: join(root, 'not-executable'), domain: 'cli', cwd: root, session_ref: 'test-session',
    space_id: 'lobby', purpose: 'chat', member_id: 'member', binding_rev: 1, policy_rev: 1,
    display_name: '示例', expires_at: new Date(Date.now()+3600000).toISOString(), exclusive: true }
  let host
  let callbacks
  let finish
  const controls = []
  const client = {
    async load() { history.forEach(item => callbacks.update(item)) },
    prompt(text) {
      requests.push(text)
      return new Promise(resolve => { finish = (stopReason = 'end_turn') => resolve({ stopReason }) })
    },
    cancel() { controls.push('cancel') },
    async close() {},
  }
  let resolveSteer
  if (steering) client.steer = async (id, text) => {
    controls.push(text)
    if (steering === 'deferred') return new Promise(resolve => { resolveSteer = resolve })
    return true
  }
  async function start(binding = b) {
    host = await openHost({ data_dir: root, agy: binding }, {
      factory: (_, cb) => { callbacks = cb; return client },
      notify: message => notices.push(message),
    })
  }
  t.after(async () => {
    await host?.close()
    rmSync(root, { force: true, recursive: true, maxRetries: 3 })
  })
  await start()
  const request = async (path, body) => {
    const { keys } = host
    const res = await fetch('http://127.0.0.1:' + keys.port + '/api/v2/' +
      (path.startsWith('/') ? path.slice(1) : 'spaces/lobby/' + path), {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + (body ? keys.write_token : keys.read_token),
        'X-Pivoom-Instance': keys.instance_id, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, ...await res.json() }
  }
  const send = (id = randomUUID(), body = '合成输入') => request('turns', {
    body, client_request_id: id, member_id: b.member_id, binding_rev: 1,
  })
  const command = (turn, args) => host.command({ type: 'control', command_id: randomUUID(),
    instance_id: host.keys.instance_id, attempt_id: turn?.attempt_id, ...args })
  return { root, b, requests, notices, history, send, command, controls, request,
    resolveSteer: (stopReason = 'end_turn') => resolveSteer({ stopReason }),
    snapshot: () => request('snapshot'), view: () => request('native'), start, close: () => host.close(),
    update: value => callbacks.update(value), callbacks: () => callbacks,
    finish: async reason => { finish(reason); await sleep() } }
}

test('projection and one outward reply, no thoughts, tool output or platform-only history, silence is explicit', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send('once')
  assert.equal(attempt.state, 'submitted')
  assert.match(f.requests[0], /示例/)
  assert.match(f.requests[0], /合成输入/)
  assert.equal((await f.send('once')).deduplicated, true)
  assert.equal((await f.send('once', 'changed')).status, 409)
  assert.equal((await f.send()).status, 409)
  f.update(chunk('内部草稿'))
  f.update(chunk('私有推理', 'agent_thought_chunk'))
  f.update({ sessionUpdate: 'tool_call', title: '内部工具输出' })
  const out = answer(attempt)
  f.update(chunk(out.slice(0, 8)))
  f.update(chunk(out.slice(8)))
  await f.finish()
  f.update(user('平台私聊'))
  f.update(chunk('平台私答'))
  const snap = await f.snapshot()
  assert.equal(snap.messages.length, 2)
  assert.equal(snap.messages[1].body, '正式答复')
  assert.equal(snap.messages[1].reply_to_message_id, attempt.message_id)
  assert.equal(snap.messages[1].status, 'native_reply')
  assert.equal((await f.view()).attempts[0].state, 'replied')
  const silent = (await f.send()).attempt
  f.update(chunk(answer(silent, { kind: 'silence', reply: '' })))
  await f.finish()
  assert.equal((await f.view()).attempts[0].state, 'legitimate_silence')
  assert.equal((await f.snapshot()).messages.length, 3)
  await f.send()
  await f.finish()
  assert.equal((await f.view()).attempts[0].state, 'withheld')
  assert.equal(f.requests.length, 3)
  await f.close()
  const db = new DatabaseSync(join(f.root, 'core.sqlite'), { readOnly: true })
  assert.equal(db.prepare('SELECT count(*) n FROM candidates').get().n, 2)
  db.close()
})

test('mixed turn withheld and explicit tool reply deduplicates the automatic path', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send()
  f.update(user('平台窗口的另一条消息'))
  f.update(chunk(answer(attempt)))
  await f.finish()
  assert.equal((await f.view()).attempts[0].state, 'withheld')
  assert.equal((await f.snapshot()).messages.length, 1)
  f.callbacks().groupReply(attempt.attempt_id, '手动摘录')
  const second = (await f.send()).attempt
  f.callbacks().groupReply(second.attempt_id, '已用工具回群')
  f.update(chunk(answer(second)))
  await f.finish()
  assert.deepEqual((await f.snapshot()).messages.map(m => m.body),
    ['合成输入','手动摘录','合成输入','已用工具回群'])
})

test('recovery follows original prompt only, ignores unrelated private replies, no second dispatch', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send('original')
  f.callbacks().lost()
  assert.equal((await f.view()).attempts[0].state, 'unknown_outcome')
  await f.close()
  f.history.push(user('不相关'), chunk(answer(attempt)))
  await f.start()
  assert.equal((await f.send()).status, 409)
  assert.equal((await f.view()).binding.state, 'unknown')
  await f.close()
  f.history.push(user(f.requests[0]), chunk(answer(attempt)), user('另一轮'), chunk('私聊不转'))
  await f.start()
  assert.equal((await f.send('original')).deduplicated, true)
  assert.equal((await f.view()).attempts[0].state, 'replied')
  assert.equal((await f.snapshot()).messages.length, 2)
  assert.equal(f.requests.length, 1)
  await f.close()
  await f.start({ ...f.b, session_ref: 'different' })
  assert.equal((await f.view()).binding.reason, 'binding_conflict')
  assert.equal((await f.snapshot()).messages.length, 2)
})

test('immediate controls never enqueue, checkpoint upgrades, late results stay withheld', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send()
  assert.deepEqual(await f.command(attempt, { action: 'amend', text: '改正文' }),
    { state: 'not_delivered', earliest: 'next_turn' })
  assert.equal((await f.command(attempt, { action: 'stop_checkpoint' })).earliest, 'turn_end')
  assert.equal((await f.command(attempt, {})).state, 'stop_requested')
  assert.deepEqual(f.controls, ['cancel'])
  f.update(chunk(answer(attempt)))
  await f.finish()
  assert.equal((await f.view()).attempts[0].state, 'withheld')
  assert.equal((await f.snapshot()).messages.length, 1)
  assert.equal((await f.send()).status, 409)
  await f.command(attempt, { action: 'resume' })
  const next = (await f.send()).attempt
  await f.command(next, { action: 'stop_now' })
  await f.finish('cancelled')
  assert.equal((await f.view()).attempts[0].state, 'stopped')
  assert.equal(f.requests.length, 2)
})

test('steering adapter gets amendment immediately, checkpoint persists with user pause across restart', async t => {
  const f = await fixture(t, true)
  const { attempt } = await f.send()
  assert.equal((await f.command(attempt, { action: 'amend', text: '改要求' })).state, 'steer_requested')
  assert.match(f.controls[0], /改要求/)
  f.update(user(f.controls[0]))
  await f.command(attempt, { action: 'stop_checkpoint' })
  assert.equal((await f.view()).attempts[0].amendment_state, 'requested')
  const change = f.controls.at(-1).match(/"change":"([^"]+)"/)[1]
  f.update(chunk(answer(attempt, { change })))
  await f.finish()
  await f.close()
  await f.start()
  const { binding, attempts } = await f.view()
  assert.equal(binding.state, 'paused')
  assert.deepEqual(attempts[0].checkpoint, { progress: '已核第一项', next: '核第二项' })
  assert.equal(attempts[0].state, 'stopped')
  assert.equal(attempts[0].amendment_state, 'acknowledged')
  await f.command(attempt, { action: 'resume' })
  assert.equal((await f.view()).binding.state, 'ready')
})

test('permission challenge scoped to one attempt and instance, revocation, highest and stop', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send()
  for (const route of ['permission.mode','permission.decide','control','approve','grant']) {
    assert.equal((await f.request(route, {})).status, 404)
  }
  const mode = { type: 'permission.mode', binding_rev: 1, policy_rev: 1, tier: 'full', member_id: 'member' }
  await assert.rejects(f.command(attempt, { ...mode, policy_rev: 2 }), /forbidden/)
  await assert.rejects(f.command(attempt, { ...mode, instance_id: 'other' }), /forbidden/)
  for (const allow of [false, true]) {
    const decision = f.callbacks().permission(operation)
    const { challenge } = f.notices.at(-1)
    assert.ok(challenge)
    const cmd = { type: 'permission.decide', challenge, allow }
    await assert.rejects(f.command({ attempt_id: 'other' }, cmd), /forbidden/)
    await f.command(attempt, cmd)
    assert.equal(await decision, allow ? 'yes' : 'no')
    await assert.rejects(f.command(attempt, cmd), /forbidden/)
  }
  await f.command(attempt, mode)
  assert.equal(await f.callbacks().permission(operation), 'yes')
  await f.command(attempt, { ...mode, tier: 'limited' })
  const pending = f.callbacks().permission(operation)
  await f.command(attempt, { action: 'stop_now' })
  assert.equal(await pending, null)
  assert.equal(await f.callbacks().permission(operation), null)
})

test('a platform that ends its turn at a refusal is reported as refused, not as a lost answer', async t => {
  const f = await fixture(t)
  for (const allow of [false, true]) {
    const { attempt } = await f.send()
    const decision = f.callbacks().permission(operation)
    await f.command(attempt, { type: 'permission.decide', challenge: f.notices.findLast(n => n.type === 'permission.request').challenge, allow })
    await decision
    await f.finish()
    const { state, reason } = (await f.view()).attempts[0]
    assert.deepEqual([state, reason], allow ? ['withheld', 'no_outward_answer'] : ['ended_without_reply', 'approval_declined'])
  }
})

test('a platform that hangs while opening a session is tried once more, then reported', async t => {
  const limit = NativeSession.loadLimit
  NativeSession.loadLimit = 40
  t.after(() => { NativeSession.loadLimit = limit })
  for (const hangs of [1, 9]) {
    const root = mkdtempSync(join(tmpdir(), 'pivoom-hang-'))
    let tries = 0, closed = 0
    const host = await openHost({ data_dir: root, agy: { executable: join(root, 'no'), domain: 'cli', cwd: root, session_ref: 's',
      space_id: 'lobby', purpose: 'chat', member_id: 'member', binding_rev: 1, policy_rev: 1, display_name: '示例',
      expires_at: new Date(Date.now() + 3600000).toISOString(), exclusive: true } },
    { factory: () => ({ load: () => ++tries > hangs ? Promise.resolve() : new Promise(() => {}), async close() { closed++ } }) })
    t.after(async () => { await host.close(); rmSync(root, { force: true, recursive: true, maxRetries: 3 }) })
    const view = async () => (await (await fetch('http://127.0.0.1:' + host.keys.port + '/api/v2/spaces/lobby/native', {
      headers: { Authorization: 'Bearer ' + host.keys.read_token, 'X-Pivoom-Instance': host.keys.instance_id } })).json()).binding
    for (let i = 0; i < 100 && (await view()).state === 'loading'; i++) await new Promise(resolve => setTimeout(resolve, 10))
    const { state, reason } = await view()
    assert.deepEqual([state, reason, tries, closed], hangs === 1 ? ['ready', null, 2, 1] : ['unavailable', 'load_failed', 2, 2])
  }
})

test('untrusted fields, stale binding, secret-like output and unrelated replay never become public', async t => {
  const f = await fixture(t)
  const base = { body: '样本', client_request_id: 'id', member_id: 'member', binding_rev: 1 }
  assert.equal((await f.request('turns', { ...base, tier: 'full' })).status, 400)
  assert.equal((await f.request('turns', { ...base, binding_rev: 9 })).status, 404)
  assert.equal((await f.request('turns', { ...base, member_id: 'other' })).status, 404)
  assert.equal(f.requests.length, 0)
  const { attempt } = await f.send()
  f.update({ sessionUpdate: 'usage_update', used: 34, size: 3000, other: 'should not expose' })
  f.update(chunk(answer(attempt, { reply: 'password=synthetic' })))
  await f.finish()
  const view = await f.view()
  assert.deepEqual(view.attempts[0].usage, { used: 34, size: 3000 })
  assert.equal(view.attempts[0].state, 'replied')
  assert.equal(view.attempts[0].reason, 'redacted')
  assert.equal((await f.snapshot()).messages[1].body, 'password=[已遮盖]')
  assert.ok(!JSON.stringify(view).includes(f.b.session_ref))
  assert.ok(!JSON.stringify(view).includes(f.b.executable))
})

test('highest survives restart until user disables it and expires on a new grant or binding', async t => {
  const f = await fixture(t)
  const mode = { type: 'permission.mode', binding_rev: 1, policy_rev: 1, tier: 'full', member_id: 'member' }
  await f.command(null, mode)
  await f.close()
  await f.start()
  assert.equal((await f.view()).binding.tier, 'full')
  const { attempt } = await f.send()
  for (let i = 0; i < 2; i++) assert.equal(await f.callbacks().permission(operation), 'yes')
  assert.equal(f.notices.length, 0)
  f.update(chunk(answer(attempt)))
  await f.finish()
  await f.command(null, { ...mode, tier: 'limited' })
  await f.close()
  await f.start()
  assert.equal((await f.view()).binding.tier, 'limited')
  await f.command(null, mode)
  await f.close()
  await f.start({ ...f.b, policy_rev: 2 })
  assert.equal((await f.view()).binding.tier, 'limited')
  await assert.rejects(f.command(null, mode), /forbidden/)
  await f.command(null, { ...mode, policy_rev: 2 })
  await f.close()
  await f.start({ ...f.b, binding_rev: 2, policy_rev: 2, session_ref: 'replacement' })
  assert.equal((await f.view()).binding.tier, 'limited')
  const next = await f.request('turns', { member_id: 'member', binding_rev: 2, body: '新授权', client_request_id: 'new' })
  const pending = f.callbacks().permission(operation)
  await f.command(next.attempt, { type: 'permission.decide', challenge: f.notices.at(-1).challenge, allow: false })
  assert.equal(await pending, 'no')
  await f.close()
  await f.start()
  assert.equal((await f.view()).binding.reason, 'binding_conflict')
  assert.equal((await f.view()).binding.tier, null)
  await f.close()
  const db = new DatabaseSync(join(f.root,'core.sqlite'), { readOnly: true })
  assert.equal(db.prepare("SELECT count(*) n FROM receipts WHERE kind='permission.automatic'").get().n, 2)
  assert.equal(db.prepare("SELECT count(*) n FROM receipts WHERE kind='permission.invalidated'").get().n, 2)
  db.close()
})

test('busy is explicit and leaves no pending request; duplicate replay still succeeds', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send('one')
  assert.deepEqual(await f.send('two'), { status: 409, error: 'member_busy' })
  assert.equal((await f.send('one')).deduplicated, true)
  assert.equal((await f.send('one','不同')).error, 'request_conflict')
  assert.equal((await f.view()).attempts.length, 1)
  f.update(chunk(answer(attempt)))
  await f.finish()
  assert.equal(f.requests.length, 1)
  assert.equal((await f.send('two')).status, 201)
})

test('early end_turn after amendment keeps the same stream until the second RPC settles', async t => {
  const f = await fixture(t, 'deferred')
  const { attempt } = await f.send()
  const change = await f.command(attempt, { action: 'amend', text: '使用新要求' })
  assert.equal(change.state, 'steer_requested')
  const tag = f.controls[0].match(/"change":"([^"]+)"/)[1]
  await f.finish()
  assert.equal((await f.view()).binding.state, 'busy')
  assert.equal((await f.send()).error, 'member_busy')
  f.update(chunk(answer(attempt, { change: tag, reply: '新答复' })))
  f.resolveSteer()
  await sleep()
  assert.equal((await f.view()).attempts[0].amendment_state, 'acknowledged')
  assert.equal((await f.snapshot()).messages.at(-1).body, '新答复')
})

test('history with two native answers and one amendment recovers only the confirmed correction', () => {
  const turn = { attempt_id: 'one', prompt_hash: digest('input'),
    amendments: JSON.stringify([{ tag: 'change', hash: digest('correction') }]) }
  const replay = new Replay(turn)
  replay.accept(user('input'))
  replay.accept(chunk(answer(turn)))
  assert.equal(replay.final(), null)
  replay.accept(user('correction'))
  replay.accept(chunk(answer(turn, { change: 'change', reply: '修订答复' })))
  replay.accept(user('platform-only'))
  replay.accept(chunk('private'))
  assert.equal(replay.final().reply, '修订答复')
})

test('invalid, expired and conflicting bindings cannot break the host or activate an old grant', async t => {
  const f = await fixture(t)
  const first = f.callbacks()
  for (const [changes, reason] of [
    [{ expires_at: '2000-01-01T00:00:00Z' }, 'expired'],
    [{ exclusive: false }, 'invalid_binding'],
    [{ expires_at: 'bad' }, 'invalid_binding'],
    [{ session_ref: 'other' }, 'binding_conflict'],
    [{ purpose: 'work' }, 'binding_conflict'],
  ]) {
    await f.close()
    await f.start({ ...f.b, ...changes })
    const { binding } = await f.view()
    assert.equal(binding.state, 'unavailable')
    assert.equal(binding.reason, reason)
    assert.equal(f.callbacks(), first)
    assert.equal((await f.request('/health')).available_native_count, 0)
    const direct = await f.request('/spaces', { peer_id: 'member' })
    const path = '/spaces/' + direct.space.space_id
    assert.equal((await f.request(path + '/messages', {
      body: '私聊', local_only: true, client_request_id: randomUUID(),
    })).status, 201)
    assert.equal((await f.request(path + '/snapshot')).messages.at(-1).body, '私聊')
    assert.equal((await f.send()).status, 409)
    await assert.rejects(f.command(null, { type: 'permission.mode', tier: 'full',
      member_id: 'member', binding_rev: 1, policy_rev: 1 }), /forbidden/)
    assert.equal((await f.request('messages', { local_only: true, body: '本机消息', client_request_id: randomUUID() })).status, 201)
    assert.equal((await f.snapshot()).messages.at(-1).body, '本机消息')
  }
  assert.equal(f.requests.length, 0)
})

test('confirmed terminal limits never block a new turn and only expose fixed reasons', async t => {
  const f = await fixture(t, 'deferred')
  for (const reason of ['max_tokens','max_turn_requests','refusal']) {
    const { attempt } = await f.send()
    f.update(chunk(answer(attempt)))
    await f.finish(reason)
    const { binding, attempts } = await f.view()
    assert.equal(binding.state, 'ready')
    assert.equal(attempts[0].state, 'ended_without_reply')
    assert.equal(attempts[0].reason, reason)
    await assert.rejects(f.command(attempt, { action: 'settle' }), /not_active/)
  }
  const { attempt } = await f.send()
  await f.command(attempt, { action: 'amend', text: '补充条件' })
  await f.finish()
  f.resolveSteer('max_tokens')
  await sleep()
  await f.close()
  await f.start()
  assert.equal((await f.view()).attempts[0].reason, 'max_tokens')
  assert.equal((await f.snapshot()).messages.length, 4)
  assert.equal((await f.send()).status, 201)
})

test('trusted settlement is final and audited, never republishes, fences late events and keeps deduplication', async t => {
  const f = await fixture(t)
  const cmd = { action: 'settle' }
  const { attempt } = await f.send('settle-once')
  const stale = f.callbacks()
  await assert.rejects(f.command(attempt, cmd), /not_active/)
  await f.finish('private platform diagnostic')
  const view = await f.view()
  assert.equal(view.attempts[0].state, 'unknown_outcome')
  assert.equal(view.attempts[0].reason, 'outcome_unconfirmed')
  assert.ok(!JSON.stringify(view).includes('private platform diagnostic'))
  assert.equal((await f.request('control', { ...cmd, attempt_id: attempt.attempt_id })).status, 404)
  await assert.rejects(f.command(attempt, { ...cmd, instance_id: 'old' }), /forbidden/)
  await assert.rejects(f.command({ attempt_id: 'wrong' }, cmd), /forbidden/)
  f.history.push(user(f.requests[0]), chunk(answer(attempt)))
  assert.deepEqual(await f.command(attempt, cmd), { state: 'settled' })
  await assert.rejects(f.command(attempt, cmd), /not_active/)
  const old = await f.send('settle-once')
  assert.equal(old.deduplicated, true)
  assert.equal(old.attempt.state, 'settled')
  assert.equal(old.attempt.reason, 'operator_settled')
  assert.equal(f.requests.length, 1)
  assert.equal((await f.view()).binding.state, 'ready')
  assert.equal((await f.send()).status, 201)
  stale.update(chunk('迟到的原回复'))
  stale.lost()
  assert.throws(() => stale.groupReply(attempt.attempt_id, '原回合迟到'), /forbidden/)
  f.update(chunk('当前回复'))
  await f.finish()
  await f.close()
  await f.start()
  assert.deepEqual((await f.snapshot()).messages.map(m => m.body), ['合成输入','合成输入','当前回复'])
  assert.equal(f.requests.length, 2)
  const db = new DatabaseSync(join(f.root, 'core.sqlite'), { readOnly: true })
  const log = db.prepare("SELECT detail FROM receipts WHERE kind='turn.settled' AND subject_id=?").all(attempt.attempt_id)
  assert.equal(log.length, 1)
  assert.equal(JSON.parse(log[0].detail).previous_reason, 'outcome_unconfirmed')
  db.close()
})

test('unknown can be settled after expiry or a blocked replacement without granting platform access', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send()
  f.callbacks().lost()
  await f.close()
  const replacement = { ...f.b, binding_rev: 2, session_ref: 'new-session' }
  await f.start(replacement)
  assert.equal((await f.view()).binding.reason, 'binding_conflict')
  await f.close()
  await f.start({ ...f.b, expires_at: new Date(0).toISOString() })
  assert.equal((await f.view()).binding.reason, 'expired')
  await f.command(attempt, { action: 'settle' })
  assert.equal((await f.view()).binding.state, 'unavailable')
  assert.equal((await f.view()).attempts[0].state, 'settled')
  await f.close()
  await f.start(replacement)
  assert.equal((await f.view()).binding.state, 'ready')
  assert.equal(f.requests.length, 1)
})

test('settling a lost cancellation cannot undo a user pause', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send()
  await f.command(attempt, { action: 'stop_now' })
  f.callbacks().lost()
  await f.command(attempt, { action: 'settle' })
  assert.equal((await f.view()).binding.state, 'paused')
  assert.equal((await f.send()).status, 409)
  await f.command(attempt, { action: 'resume' })
  assert.equal((await f.view()).binding.state, 'ready')
  assert.equal(f.requests.length, 1)
})

test('long and live plain replies work, secrets are masked across chunks without swallowing the answer', async t => {
  const f = await fixture(t)
  const long = '长'.repeat(65536)
  const { attempt } = await f.send()
  f.update(chunk(answer(attempt, { reply: long })))
  await f.finish()
  assert.equal((await f.snapshot()).messages.at(-1).body, long)
  await f.send()
  f.update(chunk('RAW 普通一句话'))
  await f.finish()
  assert.equal((await f.snapshot()).messages.at(-1).body, 'RAW 普通一句话')
  await f.send()
  f.update(chunk('说明 api_ke'))
  f.update(chunk('y = "示例 值"，后文 Bearer synthetic-only\n'))
  f.update(chunk('-----BEGIN PRIVATE KEY-----\n测试值\n-----END PRIVATE KEY-----\n结尾'))
  await f.finish()
  const view = await f.view()
  assert.equal(view.attempts[0].reason, 'redacted')
  assert.equal((await f.snapshot()).messages.at(-1).body, '说明 api_key = [已遮盖]，后文 Bearer [已遮盖]\n[已遮盖]\n结尾')
  assert.ok(!JSON.stringify(view).includes('测试值'))
  const extra = (await f.send()).attempt
  f.update(chunk(answer(extra, { reply: long + '溢' })))
  await f.finish()
  assert.equal((await f.view()).attempts[0].reason, 'answer_too_long')
  assert.equal((await f.snapshot()).messages.length, 7)
})

test('plain fallback cannot bypass mixed provenance, amendment, malformed envelope or history guards', async t => {
  const f = await fixture(t, true)
  for (const [text, reason] of [
    [answer({attempt_id: 'wrong'}), 'invalid_answer'],
    ['未完整的 {"attempt":"wrong"', 'invalid_answer'],
    ['原生平台直接回复', 'mixed'],
    ['修改前的旧答复', 'change_unconfirmed'],
    ['', 'no_outward_answer'],
  ]) {
    const { attempt } = await f.send()
    if (reason === 'mixed') f.update(user('私人输入'))
    if (reason === 'change_unconfirmed') await f.command(attempt, { action: 'amend', text: '新要求' })
    f.update(chunk(text))
    await f.finish()
    if (reason === 'invalid_answer') {
      f.update(chunk(text))
      await f.finish()
    }
    const current = (await f.view()).attempts[0]
    assert.equal(current.state, 'withheld')
    assert.equal(current.reason, reason)
    assert.equal(current.reply_message_id, null)
  }
  await f.send()
  f.callbacks().lost()
  await f.close()
  f.history.push(user(f.requests.at(-1)), chunk('历史中没有正式标记的回答'))
  await f.start()
  assert.equal((await f.view()).binding.state, 'unknown')
  assert.equal((await f.snapshot()).messages.length, 6)
})

test('a partly garbled attempt still answers, and an unreadable answer is asked for once more', async t => {
  const f = await fixture(t, true)
  const flip = (id, from, to) => id.slice(0, from) + id.slice(from, to).replace(/[\da-f]/g, c => c === '0' ? '1' : '0') + id.slice(to)
  for (const [from, to] of [[18, 36], [0, 18], [9, 23]]) {
    const { attempt } = await f.send(), asked = f.requests.length
    f.update(chunk(answer(attempt, { attempt: flip(attempt.attempt_id, from, to), reply: '抄花了 ' + from })))
    await f.finish()
    assert.equal((await f.snapshot()).messages.at(-1).body, '抄花了 ' + from)
    assert.equal(f.requests.length, asked, 'accepted without asking again')
  }
  const old = (await f.view()).attempts[0].attempt_id
  for (const broken of [
    () => answer({ attempt_id: old }, { reply: '别轮的旧答复' }),
    turn => answer(turn, { reply: '写坏了' }).slice(0, -1),
    turn => '先说一句\n' + answer(turn, { reply: '外面多了字' }),
  ]) {
    const { attempt } = await f.send(), asked = f.requests.length
    f.update(chunk(broken(attempt)))
    await f.finish()
    assert.equal((await f.view()).attempts[0].reply_message_id, null)
    assert.equal(f.requests.length, asked + 1)
    assert.ok(f.requests.at(-1).includes(attempt.attempt_id))
    assert.ok(!f.requests.at(-1).includes('合成输入'), 'the work is not handed over again')
    f.update(chunk(answer(attempt, { reply: '重发的答复' })))
    await f.finish()
    const now = (await f.view()).attempts[0]
    assert.equal(now.state, 'replied')
    assert.equal(now.attempt_id, attempt.attempt_id)
    assert.equal((await f.snapshot()).messages.at(-1).body, '重发的答复')
  }
  assert.ok(!(await f.snapshot()).messages.some(m => m.body.includes('别轮的旧答复')))
})

test('v3 upgrade preserves old audit, backfills safe codes and leaves interrupted work recoverable', async t => {
  const f = await fixture(t)
  await f.send()
  f.update(user('混合'))
  await f.finish()
  const { attempt } = await f.send()
  await f.close()
  const db = new DatabaseSync(join(f.root, 'core.sqlite'))
  db.exec(`DROP TABLE deliveries;
    ALTER TABLE native_turns DROP COLUMN inputs;
    ALTER TABLE messages DROP COLUMN posted;
    ALTER TABLE native_bindings DROP COLUMN tier;
    ALTER TABLE native_bindings DROP COLUMN platform;
    ALTER TABLE native_bindings ADD COLUMN highest INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE native_turns DROP COLUMN reason; PRAGMA user_version=3`)
  db.prepare("UPDATE native_turns SET state='running' WHERE attempt_id=?").run(attempt.attempt_id)
  db.close()
  await f.start()
  assert.equal((await f.view()).binding.tier, 'full')
  await f.close()
  await f.start({ ...f.b, binding_rev: 2 })
  const { binding, attempts } = await f.view()
  assert.equal(binding.reason, 'binding_conflict')
  assert.equal(attempts[0].reason, 'interrupted')
  assert.equal(attempts[1].reason, 'mixed')
  await f.command(attempt, { action: 'settle' })
  await f.close()
  await f.start({ ...f.b, binding_rev: 2 })
  assert.equal((await f.view()).binding.state, 'ready')
  assert.equal((await f.view()).attempts[0].state, 'settled')
})

test('long approval title and impact reach the trusted prompt unabridged; unsafe labels never offer approval',async t=>{
  const f=await fixture(t)
  const {attempt}=await f.send()
  const ask=(title,path)=>f.callbacks().permission({
    options,toolCall:{kind:'execute',toolCallId:'synthetic',title,locations:[{path}]},
  })
  const long='示'.repeat(4000)
  const pending=ask(long,long)
  const prompt=f.notices.at(-1)
  assert.equal(prompt.title,long)
  assert.equal(prompt.impact,long)
  await f.command(attempt,{type:'permission.decide',challenge:prompt.challenge,allow:true})
  assert.equal(await pending,'yes')
  const multiline=ask('第一行\r\n\t第二行','示例\n目标')
  const next=f.notices.at(-1)
  assert.equal(next.title,'第一行\\r\\n\\t第二行')
  assert.equal(next.impact,'示例\\n目标')
  await f.command(attempt,{type:'permission.decide',challenge:next.challenge,allow:false})
  assert.equal(await multiline,'no')
  assert.equal((await f.view()).attempts[0].approval_reason,null)
  const count=f.notices.length
  assert.equal(await ask(long+'!','path'),'no')
  assert.equal(await ask('合法',long+'!'),'no')
  assert.equal(await ask('不可显示\u200b','path'),'no')
  assert.equal(f.notices.length,count)
  assert.equal((await f.view()).attempts[0].reason,'approval_incomplete')
  f.update(chunk(answer(attempt)))
  await f.finish()
  await f.close()
  await f.start()
  const view=await f.view()
  assert.equal(view.attempts[0].state,'replied')
  assert.equal(view.attempts[0].approval_reason,'approval_incomplete')
  assert.ok(!JSON.stringify(view).includes('不可显示'))
})

test('adapter rejection survives a distinct terminal reason, stays scoped, and cannot bypass the full tier',async t=>{
  const f=await fixture(t)
  const {attempt}=await f.send()
  f.callbacks().approvalBlocked('wrong')
  assert.equal((await f.view()).attempts[0].approval_reason,null)
  f.callbacks().approvalBlocked(attempt.attempt_id)
  await f.finish('max_tokens')
  const previous=(await f.view()).attempts[0]
  assert.equal(previous.reason,'max_tokens')
  assert.equal(previous.approval_reason,'approval_incomplete')
  await f.send()
  f.callbacks().approvalBlocked(attempt.attempt_id)
  assert.equal((await f.view()).attempts[0].approval_reason,null)
  await f.command(null,{type:'permission.mode',member_id:'member',binding_rev:1,policy_rev:1,tier:'full'})
  const ask=title=>f.callbacks().permission({options,toolCall:{kind:'execute',toolCallId:'full-test',title}})
  assert.equal(await ask('alpha\n\t'+'b'.repeat(500)),'yes')
  assert.equal(await ask('x'.repeat(4001)),'no')
  assert.equal((await f.view()).attempts[0].approval_reason,'approval_incomplete')
  assert.equal(f.notices.length,0)
})

test('what a command line turn says before a step and does shows while it runs, with its thinking, without the answer', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send()
  const seen = async () => (await f.request('process/' + attempt.attempt_id)).process.entries
    .map(e => e.type !== 'activity' ? e.text : [e.kind, e.summary, e.status])
  const step = (toolCallId, title, extra) => f.update({ sessionUpdate: 'tool_call', toolCallId, title, ...extra })
  const end = (toolCallId, status = 'completed') => f.update({ sessionUpdate: 'tool_call_update', toolCallId, status, content: '输出原文' })
  f.update(chunk('先看'))
  f.update(chunk('说明。'))
  assert.deepEqual(await seen(), [], 'what is said last may be the answer')
  step('a', 'Read', { kind: 'read', rawInput: { file_path: join(f.root, '说明.md') } })
  step('b', 'npm run deploy -- --secret-flag', { kind: 'execute', rawInput: { command: 'npm run deploy', description: '部署' } })
  end('a')
  step('t', 'TodoWrite', { rawInput: {} })
  assert.deepEqual(await seen(), ['先看说明。', ['read', '读取 说明.md', 'completed'], ['run', '运行命令 部署', 'running']])
  const asked = f.callbacks().permission({ toolCall: { toolCallId: 'b', kind: 'edit', title: '修改合成样本' }, options })
  assert.equal((await seen()).at(-1)[2], 'waiting')
  await f.command(attempt, { type: 'permission.decide', challenge: f.notices.findLast(n => n.type === 'permission.request').challenge, allow: false })
  assert.equal(await asked, 'no')
  assert.equal((await seen()).at(-1)[2], 'running')
  end('b', 'failed')
  f.update(chunk('再写。'))
  f.update(chunk('想一想', 'agent_thought_chunk'))
  f.update(chunk('写新文件。'))
  step('c', 'Write', { kind: 'create', rawInput: { file_path: join(f.root, '新.md') } })
  f.update(chunk(answer(attempt)))
  await f.finish()
  const all = await seen()
  assert.deepEqual(all.slice(2), [['run', '运行命令 部署', 'failed'], '再写。', '想一想', '写新文件。', ['write', '新建 新.md', 'cancelled']])
  assert.doesNotMatch(JSON.stringify(all), /secret-flag|输出原文|正式答复/)
  assert.equal((await f.view()).attempts[0].state, 'replied')
})

test('a command line turn someone else wrote into leaves nothing to follow', async t => {
  const f = await fixture(t)
  const { attempt } = await f.send()
  f.update(chunk('先看说明。'))
  f.update({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Read', kind: 'read' })
  f.update(user('平台窗口的另一条消息'))
  f.update(chunk('回应它。'))
  f.update({ sessionUpdate: 'tool_call', toolCallId: 'b', title: 'Read', kind: 'read' })
  await f.finish()
  assert.deepEqual((await f.request('process/' + attempt.attempt_id)).process.entries, [])
})
