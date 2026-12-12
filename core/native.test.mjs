import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openHost } from './host.mjs'
import { Replay } from './projection.mjs'
import { digest } from './storage.mjs'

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
    const res = await fetch('http://127.0.0.1:' + keys.port + '/api/v2/spaces/lobby/' + path, {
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
    resolveSteer: () => resolveSteer({ stopReason: 'end_turn' }),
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
  await assert.rejects(f.start({ ...f.b, session_ref: 'different' }), /binding_conflict/)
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
  const mode = { type: 'permission.mode', binding_rev: 1, policy_rev: 1, highest: true, member_id: 'member' }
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
  await f.command(attempt, { ...mode, highest: false })
  const pending = f.callbacks().permission(operation)
  await f.command(attempt, { action: 'stop_now' })
  assert.equal(await pending, null)
  assert.equal(await f.callbacks().permission(operation), null)
})

test('untrusted fields, stale binding, secret-like output and unrelated replay never become public', async t => {
  const f = await fixture(t)
  const base = { body: '样本', client_request_id: 'id', member_id: 'member', binding_rev: 1 }
  assert.equal((await f.request('turns', { ...base, highest: true })).status, 400)
  assert.equal((await f.request('turns', { ...base, binding_rev: 9 })).status, 404)
  assert.equal((await f.request('turns', { ...base, member_id: 'other' })).status, 404)
  assert.equal(f.requests.length, 0)
  const { attempt } = await f.send()
  f.update({ sessionUpdate: 'usage_update', used: 34, size: 3000, other: 'should not expose' })
  f.update(chunk(answer(attempt, { reply: 'password=synthetic' })))
  await f.finish()
  const view = await f.view()
  assert.deepEqual(view.attempts[0].usage, { used: 34, size: 3000 })
  assert.equal(view.attempts[0].state, 'withheld')
  assert.equal((await f.snapshot()).messages.length, 1)
  assert.ok(!JSON.stringify(view).includes(f.b.session_ref))
  assert.ok(!JSON.stringify(view).includes(f.b.executable))
})

test('highest survives restart until user disables it and expires on a new grant or binding', async t => {
  const f = await fixture(t)
  const mode = { type: 'permission.mode', binding_rev: 1, policy_rev: 1, highest: true, member_id: 'member' }
  await f.command(null, mode)
  await f.close()
  await f.start()
  assert.equal((await f.view()).binding.highest, true)
  const { attempt } = await f.send()
  for (let i = 0; i < 2; i++) assert.equal(await f.callbacks().permission(operation), 'yes')
  assert.equal(f.notices.length, 0)
  f.update(chunk(answer(attempt)))
  await f.finish()
  await f.command(null, { ...mode, highest: false })
  await f.close()
  await f.start()
  assert.equal((await f.view()).binding.highest, false)
  await f.command(null, mode)
  await f.close()
  await f.start({ ...f.b, policy_rev: 2 })
  assert.equal((await f.view()).binding.highest, false)
  await assert.rejects(f.command(null, mode), /forbidden/)
  await f.command(null, { ...mode, policy_rev: 2 })
  await f.close()
  await f.start({ ...f.b, binding_rev: 2, policy_rev: 2, session_ref: 'replacement' })
  assert.equal((await f.view()).binding.highest, false)
  const next = await f.request('turns', { member_id: 'member', binding_rev: 2, body: '新授权', client_request_id: 'new' })
  const pending = f.callbacks().permission(operation)
  await f.command(next.attempt, { type: 'permission.decide', challenge: f.notices.at(-1).challenge, allow: false })
  assert.equal(await pending, 'no')
  await f.close()
  await assert.rejects(f.start(), /binding_conflict/)
  const db = new DatabaseSync(join(f.root,'core.sqlite'), { readOnly: true })
  assert.equal(db.prepare("SELECT count(*) n FROM receipts WHERE kind='permission.highest'").get().n, 2)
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
