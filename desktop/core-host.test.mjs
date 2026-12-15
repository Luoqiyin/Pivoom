// Injected regression: CoreHost against a synthetic core. Run: node --test desktop/core-host.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { createRequire } from 'node:module'

const { CoreHost, CALL_NAMES } = createRequire(import.meta.url)('./core-host.cjs')
const ENTRY = fileURLToPath(new URL('./test/fake-core.mjs', import.meta.url))

function setup(t, mode = '', options = {}) {
  const seen = { spawned: 0, tokens: [], states: [], events: [], child: null }
  const host = new CoreHost({
    dataDir: 'unused',
    restartDelays: [20, 20, 20],
    eventRetry: 20,
    ...options,
    spawn: () => {
      seen.spawned += 1
      const child = fork(ENTRY, [], { env: { ...process.env, FAKE_CORE: mode }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] })
      seen.child = child
      return {
        send: (message) => { if (child.connected) child.send(message, () => {}) },
        onMessage: (fn) => child.on('message', (message) => {
          if (message.type === 'ready') seen.tokens.push(message.read_token, message.write_token)
          fn(message)
        }),
        onExit: (fn) => child.on('exit', fn),
        kill: () => child.kill(),
      }
    },
  })
  host.on('state', (state) => seen.states.push(state))
  host.on('event', (event) => seen.events.push(event))
  t.after(() => host.drain())
  return { host, seen }
}

async function until(fn, what) {
  const limit = Date.now() + 5000
  while (!fn()) {
    if (Date.now() > limit) throw new Error('timed out: ' + what)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}
const ready = (host) => until(() => host.state.status === 'ready', 'ready')
const stopped = (host) => until(() => host.state.status === 'stopped', 'stopped')

test('files go and come as they are, a message may be files alone, and what is out of bounds stays here', async (t) => {
  const { host } = setup(t)
  host.start()
  await ready(host)
  const sent = await host.call('addAttachment', { space_id: 'lobby', name: '图 1.png', bytes: new Uint8Array([0, 200, 13, 10]), path: 'C:/x' })
  assert.deepEqual(sent.data, { asked: '/spaces/lobby/attachments', type: 'application/octet-stream', name: encodeURIComponent('图 1.png'), bytes: [0, 200, 13, 10] })
  const back = await host.call('readAttachment', { space_id: 'lobby', attachment_id: 'a1' })
  assert.deepEqual([[...back.data.bytes], back.data.media_type], [[0, 255, 10, 13], 'image/png'])
  for (const bytes of [new Uint8Array(0), 'text', new Uint8Array(8 * 1024 * 1024 + 1)]) assert.equal((await host.call('addAttachment', { space_id: 'lobby', name: 'a.txt', bytes })).ok, false)
  const post = (fields) => host.call('postMessage', { space_id: 'lobby', client_request_id: 'files-1', ...fields })
  const alone = await post({ body: ' ', attachment_ids: ['a1'] })
  assert.deepEqual([alone.data.message.body, alone.data.message.attachment_ids], ['', ['a1']])
  assert.equal((await post({ body: '悄悄话', private_memory: true })).data.message.private_memory, true)
  assert.equal('private_memory' in (await post({ body: '平常话', private_memory: 'yes' })).data.message, false)
  assert.equal((await post({ body: ' ', attachment_ids: [] })).error, 'invalid_input')
  assert.equal((await post({ body: 'x', attachment_ids: Array.from({ length: 9 }, (_, i) => 'a' + i) })).error, 'invalid_input')
  assert.deepEqual((await host.call('withdrawMessage', { space_id: 'room', message_id: 'm1', force: true })).data, { asked: '/spaces/room/messages/m1/withdraw', body: {} })
})

test('handshake, split tokens, reads and writes', async (t) => {
  const { host, seen } = setup(t)
  assert.equal((await host.call('health')).error, 'core_unavailable')
  host.start()
  await ready(host)
  const spaces = await host.call('listSpaces')
  assert.equal(spaces.data.spaces[0].space_id, 'lobby')
  const saved = await host.call('postMessage', { space_id: 'lobby', client_request_id: 'r-1', body: ' 你好 ', local_only: false, url: 'http://x' })
  assert.equal(saved.status, 201)
  assert.equal(saved.data.message.body, '你好')
  assert.deepEqual([saved.data.message.local_only, saved.data.message.mentioned_member_ids], [undefined, []])
  assert.equal('url' in saved.data.message, false)
  await until(() => seen.events.some((event) => event.type === 'space.changed'), 'space.changed')
})

test('tokens and untrimmed event data never leave the host', async (t) => {
  const { host, seen } = setup(t)
  host.start()
  await ready(host)
  await until(() => seen.events.length > 0, 'first event')
  const results = []
  for (const name of CALL_NAMES) results.push(await host.call(name, { space_id: 'lobby', peer_id: 'p', client_request_id: 'r', body: 'b', title: 't' }))
  const exposed = JSON.stringify([results, seen.events, seen.states, host]) + inspect(host, { depth: 9, showHidden: true })
  assert.equal(seen.tokens.length, 2)
  for (const token of seen.tokens) assert.equal(exposed.includes(token), false)
  assert.equal(seen.events[0].type, 'snapshot.reset')
  assert.equal(JSON.stringify(seen.events).includes('must-not-pass'), false)
  assert.equal(seen.events.some((event) => event.type === 'debug.dump'), false)
})

test('only listed calls with valid input are proxied', async (t) => {
  const { host } = setup(t)
  host.start()
  await ready(host)
  for (const name of ['constructor', '__proto__', 'GET /health', 'approve']) assert.equal((await host.call(name)).error, 'unknown_call')
  for (const space_id of ['..', '../health', 'a/b', 'a?b', '', null, 5]) assert.equal((await host.call('snapshot', { space_id })).error, 'invalid_input')
  assert.equal((await host.call('snapshot', null)).error, 'invalid_input')
  assert.equal((await host.call('postMessage', { space_id: 'lobby', client_request_id: 'bad id', body: 'x' })).field, 'client_request_id')
  assert.equal((await host.call('dismissQuestion', { space_id: 'lobby', message_id: '../x' })).field, 'message_id')
  assert.equal((await host.call('postMessage', { space_id: 'lobby', client_request_id: 'r', body: 'x'.repeat(4001) })).field, 'body')
  for (const before of ['', '..', 'a&limit=1', 5]) assert.equal((await host.call('snapshot', { space_id: 'lobby', before })).error, 'invalid_input')
  const room = { client_request_id: 'r', title: 't', visibility: 'all', member_ids: [] }
  for (const [field, value] of [['title', ' '], ['visibility', 'everyone'], ['member_ids', 'a'], ['member_ids', ['a/b']], ['source', { space_id: 'lobby' }]]) assert.equal((await host.call('createRoom', { ...room, [field]: value })).field, field)
  for (const change of [{ action: 'read' }, { action: 'constructor' }, { pinned: true }, { revision: 1, pinned: 'yes' }, { revision: 1, title: '' }, { action: 'invite', member_id: '../x' }]) assert.equal((await host.call('updateSpace', { space_id: 'room', ...change })).error, 'invalid_input')
  const redirected = await host.call('snapshot', { space_id: 'elsewhere' })
  assert.deepEqual([redirected.ok, redirected.status], [false, 302], 'redirects are not followed')
})

test('rooms, reading and older messages reach the core as it expects them, with known fields only', async (t) => {
  const { host } = setup(t)
  host.start()
  await ready(host)
  const sent = async (name, input) => { const { data } = await host.call(name, { ...input, actor: 'someone else' }); return data.body ? [data.asked, data.body] : data.asked }
  assert.equal(await sent('snapshot', { space_id: 'lobby', before: 'm1' }), '/spaces/lobby/snapshot?before=m1')
  assert.deepEqual(await sent('markRead', { space_id: 'room', message_id: 'm2' }), ['/spaces/room/read', { message_id: 'm2' }])
  const room = { client_request_id: 'r', title: ' 计划 ', summary: '', visibility: 'members', member_ids: ['a'] }
  assert.deepEqual(await sent('createRoom', { ...room, source: { space_id: 'lobby', message_id: 'm1', body: '原话' } }), ['/rooms', { ...room, title: '计划', source: { space_id: 'lobby', message_id: 'm1' } }])
  assert.deepEqual(await sent('updateSpace', { space_id: 'room', revision: 3, pinned: true }), ['/spaces/room/edit', { revision: 3, pinned: true }])
  assert.deepEqual(await sent('updateSpace', { space_id: 'room', action: 'invite', member_id: 'a' }), ['/spaces/room/invite', { member_id: 'a' }])
  assert.deepEqual(await sent('updateSpace', { space_id: 'room', revision: 3, summary: ' 挑地方 ' }), ['/spaces/room/edit', { revision: 3, summary: '挑地方' }])
  assert.deepEqual(await sent('updateSpace', { space_id: 'room', revision: 3, summary: '' }), ['/spaces/room/edit', { revision: 3, summary: '' }])
  assert.deepEqual(await sent('updateSpace', { space_id: 'room', action: 'pause' }), ['/spaces/room/pause', {}])
})

test('settings, search and platforms go out with known fields only', async (t) => {
  const { host } = setup(t)
  host.start()
  await ready(host)
  const sent = async (name, input) => { const { data } = await host.call(name, input); return data.body ? [data.asked, data.body] : data.asked }
  assert.equal(await sent('search', { q: ' 花费&limit=9 ', limit: 999 }), '/search?limit=30&q=' + encodeURIComponent('花费&limit=9'))
  assert.deepEqual([await sent('getSettings'), await sent('dataInfo'), await sent('listPlatforms')], ['/settings', '/storage', '/platforms'])
  assert.deepEqual(await sent('updateSettings', { names: { human: ' 我自己 ', members: { a: '小青', b: null }, secret: 1 }, notify: { desktop: false, rooms: null, other: 1 }, autonomy: { x: 1 } }),
    ['/settings', { names: { human: '我自己', members: { a: '小青', b: null } }, notify: { desktop: false, rooms: null } }])
  for (const input of [{}, { autonomy: { x: 1 } }, { notify: { desktop: 'yes' } }, { names: { members: { '../x': 'a' } } }, { names: { human: ' ' } }]) assert.equal((await host.call('updateSettings', input)).error, 'invalid_input')
  assert.equal((await host.call('search', { q: '' })).error, 'invalid_input')
  assert.equal(await sent('listMemories', { scope: 'work', state: 'active', space_id: 'direct_1', extra: 1 }), '/memories?limit=100&scope=work&state=active&space_id=direct_1')
  assert.equal(await sent('getWorkbench'), '/workbench')
  assert.equal(await sent('listWork', { space_id: 'room_1' }), '/spaces/room_1/work')
})

test('connecting is out of the reach of the page, and says exactly what was confirmed', async (t) => {
  const { host } = setup(t)
  assert.ok(!CALL_NAMES.some((name) => /connect|renew|allow|revoke/i.test(name)))
  assert.equal((await host.connect({ platform: 'codex', expires_at: 'x' })).error, 'core_unavailable')
  host.start()
  await ready(host)
  const fields = async (result) => { const { data } = await result; assert.ok(!JSON.stringify(data).includes('must-not-pass')); return [data.state, JSON.parse(data.display_name)] }
  assert.deepEqual(await fields(host.connect({ platform: 'codex', expires_at: 'x' })), ['member.connect', { platform: 'codex', expires_at: 'x', purpose: 'chat' }])
  assert.deepEqual(await fields(host.connect({ platform: 'agy', ref: 'r', expires_at: 'x', member_id: 'm', binding_rev: 2 })), ['member.connect', { platform: 'agy', expires_at: 'x', purpose: 'chat', member_id: 'm', binding_rev: 2 }], 'no session is ever named')
  // Connecting again is a control of the shell's own; the page cannot send it as one.
  assert.equal((await host.reconnect({ space_id: 'lobby', member_id: 'm', binding_rev: 2 })).ok, true)
  assert.equal((await host.control({ attempt_id: 'a-1', action: 'reconnect' })).ok, false)
  assert.deepEqual(await fields(host.renew({ member_id: 'm', binding_rev: 2, expires_at: 'x', tier: 'full' })), ['member.renew', { member_id: 'm', binding_rev: 2, expires_at: 'x' }])
  assert.deepEqual(await fields(host.disconnect({ member_id: 'm', binding_rev: 2 })), ['member.disconnect', { member_id: 'm', binding_rev: 2 }])
  assert.deepEqual(await fields(host.allowSession({ request_id: 'q', member_id: 'm', revision: 3, key: 'other' })), ['session.allow', { request_id: 'q', member_id: 'm', revision: 3 }])
  assert.deepEqual(await fields(host.revokeSession({ key: 'k', member_id: 'm', revision: 3 })), ['session.revoke', { key: 'k', member_id: 'm', revision: 3 }])
  const memory = { id: 'c', revision: 2, client_request_id: 'q1', member_id: 'm', text: ' 一句 ', action: 'withdraw', extra: 1 }
  assert.deepEqual(await fields(host.changeMemory(memory, 'share')), ['memory.change', { id: 'c', client_request_id: 'q1', revision: 2, action: 'share', member_id: 'm', text: '一句', override: true }])
  assert.deepEqual(await fields(host.changeMemory(memory, 'forget')), ['memory.change', { id: 'c', client_request_id: 'q1', revision: 2, action: 'forget', member_id: 'm' }])
  assert.deepEqual(await fields(host.setMemorySharing(false, 4)), ['memory.settings', { share_direct: false, revision: 4 }])
  for (const action of ['share', 'forget']) assert.equal((await host.call('changeMemory', { ...memory, action })).error, 'invalid_input', 'not a call of the page')
  const work = { space_id: 'lobby', work_id: 'w', generation: 2, owner_id: 'b', extra: 1 }
  assert.deepEqual(await fields(host.controlWork({ ...work, action: 'assign' })), ['work.control', { space_id: 'lobby', work_id: 'w', generation: 2, action: 'assign', owner_id: 'b' }])
  assert.deepEqual(await fields(host.controlWork({ ...work, action: 'close' })), ['work.control', { space_id: 'lobby', work_id: 'w', generation: 2, action: 'close' }])
  for (const bad of [{ ...work, action: 'claim' }, { ...work, action: 'close', generation: -1 }]) assert.equal((await host.controlWork(bad)).error, 'invalid_input')
  assert.equal((await host.call('controlWork', { ...work, action: 'close' })).error, 'unknown_call', 'not a call of the page')
})

test('a crashing core is restarted three times, then stays stopped until a manual retry', async (t) => {
  const { host, seen } = setup(t, 'crash')
  host.start()
  await stopped(host)
  assert.equal(seen.spawned, 4)
  assert.equal(host.state.error, 'core_exited')
  host.retry()
  await until(() => seen.spawned === 5, 'manual retry')
})

test('a restart uses a new instance and new tokens', async (t) => {
  const { host, seen } = setup(t)
  host.start()
  await ready(host)
  const first = (await host.call('health')).data.instance_id
  seen.child.kill()
  await until(() => host.state.status === 'connecting', 'connecting')
  await ready(host)
  assert.notEqual((await host.call('health')).data.instance_id, first)
  assert.equal(new Set(seen.tokens).size, 4)
})

test('an already running core and a bad handshake are not retried', async (t) => {
  for (const [mode, code] of [['already_running', 'already_running'], ['bad_challenge', 'bad_handshake']]) {
    const { host, seen } = setup(t, mode)
    host.start()
    await stopped(host)
    assert.deepEqual([host.state.error, seen.spawned], [code, 1])
  }
})

test('a core that stops answering pings is ended and restarted', async (t) => {
  const { host, seen } = setup(t, 'mute', { pingEvery: 30, pongTimeout: 90 })
  host.start()
  await until(() => seen.spawned >= 2, 'restart')
  assert.ok(seen.states.some((state) => state.error === 'core_unresponsive'))
})

test('drain waits for a clean exit; a hung core is ended after the limit', async (t) => {
  const clean = setup(t)
  clean.host.start()
  await ready(clean.host)
  assert.deepEqual(await clean.host.drain(), { clean: true })
  assert.deepEqual([clean.host.state.status, clean.seen.spawned, clean.seen.child.exitCode], ['stopped', 1, 0])
  const hung = setup(t, 'hang_drain', { drainTimeout: 80 })
  hung.host.start()
  await ready(hung.host)
  assert.deepEqual(await hung.host.drain(), { clean: false })
  assert.equal(hung.seen.spawned, 1)
})

test('controls answer with known fields only, and silence is reported as unconfirmed', async (t) => {
  const { host } = setup(t, '', { commandTimeout: 60 })
  assert.equal((await host.control({ attempt_id: 'a-1', action: 'stop_now' })).error, 'core_unavailable')
  host.start()
  await ready(host)
  assert.deepEqual(await host.control({ attempt_id: 'a-1', action: 'stop_now' }), { ok: true, data: { state: 'stop_requested' } })
  assert.deepEqual(await host.control({ attempt_id: 'a-1', action: 'stop_checkpoint' }), { ok: false, error: 'not_active' })
  assert.deepEqual(await host.control({ attempt_id: 'a-1', action: 'resume' }), { ok: false, error: 'command_unconfirmed' })
  for (const bad of [{ attempt_id: 'a-1', action: 'permission.decide' }, { attempt_id: 'a 1', action: 'stop_now' }, { attempt_id: 'a-1', action: 'amend' }, null]) {
    assert.equal((await host.control(bad)).error, 'invalid_input')
  }
})

test('a permission request is answered once, bound to its attempt, and dropped with the core', async (t) => {
  const { host, seen } = setup(t)
  const lists = []
  host.on('permissions', (list) => lists.push(list))
  host.start()
  await ready(host)
  assert.ok(!CALL_NAMES.some((name) => /permission|decide|tier/i.test(name)), 'approvals are not page calls')
  await host.control({ attempt_id: 'a-1', action: 'amend', text: '<b>改这里</b>' })
  await until(() => host.permissions.length === 1, 'request')
  assert.equal(host.permissions[0].title, '<b>改这里</b>')
  assert.ok(!JSON.stringify(host.permissions).includes('must-not-pass'))
  assert.deepEqual(await host.decide('c-1', false), { ok: true, data: { allow: false } })
  assert.equal((await host.decide('c-1', true)).error, 'request_closed')
  await host.control({ attempt_id: 'a-1', action: 'amend', text: 'x' })
  await until(() => host.permissions.length === 1, 'second request')
  const member = { space_id: 'lobby', member_id: 'mem_fake', binding_rev: 1, policy_rev: 1 }
  assert.deepEqual(await host.setTier(member, 'trusted'), { ok: true, data: { tier: 'trusted' } })
  assert.equal((await host.setTier(member, 'root')).error, 'invalid_input')
  seen.child.kill()
  await until(() => host.permissions.length === 0, 'cleared')
  assert.deepEqual(lists.map((list) => list.length), [1, 0, 1, 0])
})

test('after a sleep the same core goes on, and the page is told to read afresh', async (t) => {
  const { host, seen } = setup(t)
  host.wake()
  host.start()
  await ready(host)
  const resets = () => seen.events.filter((event) => event.type === 'snapshot.reset').length
  await until(() => resets() === 1, 'first stream')
  host.wake()
  await until(() => resets() === 2, 'a new stream')
  assert.equal(seen.spawned, 1)
  assert.equal(host.state.status, 'ready')
})
