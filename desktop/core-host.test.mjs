// Injected regression: CoreHost against a synthetic core. Run: node --test desktop/core-host.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { createRequire } from 'node:module'

const { CoreHost, CALL_NAMES } = createRequire(import.meta.url)('./core-host.cts')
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
  assert.equal((await post({ body: '就按「海边」来', reply_to_message_id: 'm1', pick: 0 })).data.message.pick, 0)
  assert.equal('pick' in (await post({ body: '平常话' })).data.message, false)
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
  // The steps of a project go through as far as they are steps at all.
  const project = (plan) => host.call('postMessage', { space_id: 'lobby', client_request_id: 'r-plan', body: '办聚会', mentioned_member_ids: ['m1'], plan })
  for (const steps of [[], 'x', [null], [{ title: ' ' }], [{ title: '甲', after: ['1'] }], [{ title: '甲', check: true }], [{ title: '甲', owner: '../x' }], Array(21).fill({ title: '甲' })]) {
    const refused = await project({ steps })
    assert.deepEqual([refused.error, refused.field], ['invalid_input', 'plan'], JSON.stringify(steps))
  }
})

test('session assignment calls reach only their scoped routes with validated inputs', async (t) => {
  const { host } = setup(t)
  host.start()
  await ready(host)
  assert.deepEqual((await host.call('readSessionAssignment', { space_id: 'lobby', member_id: 'mem_desk_t1' })).data,
    { asked: '/spaces/lobby/members/mem_desk_t1/session-assignment' })
  assert.deepEqual((await host.call('setSessionAssignment', { space_id: 'lobby', member_id: 'mem_desk_t1', session_key: 'session-key-1', locked: true, expected_revision: 0, extra: 'dropped' })).data,
    { asked: '/spaces/lobby/members/mem_desk_t1/session-assignment', body: { session_key: 'session-key-1', locked: true, expected_revision: 0 } })
  assert.deepEqual((await host.call('cancelSessionAssignment', { space_id: 'lobby', member_id: 'mem_desk_t1', expected_revision: 1 })).data,
    { asked: '/spaces/lobby/members/mem_desk_t1/session-assignment/cancel', body: { expected_revision: 1 } })
  assert.deepEqual((await host.call('sessionPinNew', { space_id: 'lobby', member_id: 'mem_desk_t1', surface: 'desktop', lock: true, purpose: '资料整理', extra: 'dropped' })).data,
    { asked: '/spaces/lobby/members/mem_desk_t1/session-pin-new', body: { surface: 'desktop', lock: true, purpose: '资料整理' } })
  assert.deepEqual((await host.call('sessionPinNew', { space_id: 'lobby', member_id: 'mem_desk_t1', surface: 'cli' })).data,
    { asked: '/spaces/lobby/members/mem_desk_t1/session-pin-new', body: { surface: 'cli' } })
  assert.equal((await host.call('readSessionAssignment', { space_id: 'lobby', member_id: 'bad/id' })).error, 'invalid_input')
  assert.equal((await host.call('setSessionAssignment', { space_id: 'lobby', member_id: 'mem_desk_t1', session_key: 'k', locked: 'yes', expected_revision: 0 })).error, 'invalid_input')
  assert.equal((await host.call('cancelSessionAssignment', { space_id: 'lobby', member_id: 'mem_desk_t1', expected_revision: -1 })).error, 'invalid_input')
  assert.equal((await host.call('sessionPinNew', { space_id: 'lobby', member_id: 'mem_desk_t1', surface: 'other' })).error, 'invalid_input')
  assert.equal((await host.call('sessionPinNew', { space_id: 'lobby', member_id: 'mem_desk_t1', surface: 'cli', lock: 'yes' })).error, 'invalid_input')
  assert.deepEqual((await host.call('readSessionCustomization', { platform: 'agy', member_id: 'mem_desk_t1', space_id: 'room-1', extra: 1 })).data,
    { asked: '/customization?platform=agy&member_id=mem_desk_t1&space_id=room-1' })
  assert.deepEqual((await host.call('readSessionCustomizationItem', { key: 'userSessionAsk', platform: 'agy', member_id: 'mem_desk_t1', space_id: 'room-1', extra: 1 })).data,
    { asked: '/customization/item?key=userSessionAsk&platform=agy&member_id=mem_desk_t1&space_id=room-1' })
  assert.deepEqual((await host.call('listSessionCustomizationOverrides', { extra: 'dropped' })).data, { asked: '/customization/overrides' })
  assert.deepEqual((await host.call('listSessionCustomizationOverrides', { key: 'memberNew', extra: 'dropped' })).data, { asked: '/customization/overrides?key=memberNew' })
  assert.deepEqual((await host.call('writeSessionCustomization', { key: 'newSessionTitleTemplate', layer: 'global', value: '工作｜{房间}｜{用途}' })).data,
    { asked: '/customization', body: { key: 'newSessionTitleTemplate', layer: 'global', value: '工作｜{房间}｜{用途}' } })
  assert.deepEqual((await host.call('writeSessionCustomization', { key: 'userSessionAsk', layer: 'member', member_id: 'mem_desk_t1', value: 'always', extra: 'dropped' })).data,
    { asked: '/customization', body: { key: 'userSessionAsk', layer: 'member', value: 'always', member_id: 'mem_desk_t1' } })
  assert.deepEqual((await host.call('clearSessionCustomization', { key: 'sessionKinds', layer: 'platform', platform: 'agy' })).data,
    { asked: '/customization/clear', body: { key: 'sessionKinds', layer: 'platform', platform: 'agy' } })
  assert.equal((await host.call('writeSessionCustomization', { key: 'unknown', layer: 'global', value: 'x' })).error, 'invalid_input')
  assert.equal((await host.call('readSessionCustomizationItem', { key: 'unknown' })).error, 'invalid_input')
  assert.equal((await host.call('listSessionCustomizationOverrides', { key: 'unknown' })).error, 'invalid_input')
  assert.equal((await host.call('writeSessionCustomization', { key: 'permissionDrift', layer: 'global', value: 'restore', trusted: true })).data.body.trusted, undefined, 'trusted is never forwarded by the page mapping')
})

test('a model is chosen for one place or for all of them, and only with plain words', async (t) => {
  const { host } = setup(t)
  host.start()
  await ready(host)
  for (const bad of [{ member_id: 'm' }, { member_id: 'm', model: 3 }, { member_id: '../x y', model: null }, { member_id: 'm', model: 'a', effort: {} }]) {
    assert.equal((await host.call('setMemberModel', bad)).error, 'invalid_input', JSON.stringify(bad))
  }
  assert.equal((await host.call('setUsageLimit', { provider: 'elsewhere', amount: 1 })).error, 'invalid_input')
  assert.notEqual((await host.call('setMemberModel', { member_id: 'm', space_id: 'lobby', model: null })).error, 'invalid_input')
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

test('every move on the board goes through to the core, and nothing else does', async (t) => {
  const { host } = setup(t)
  host.start()
  await ready(host)
  const sent = async (input) => { const { data } = await host.call('controlBoard', input); return data?.body }
  for (const action of ['idea', 'todo', 'goal']) assert.deepEqual(await sent({ action, client_request_id: 'r1', text: 'x' }), { action, client_request_id: 'r1', text: 'x' })
  for (const action of ['talk', 'start']) assert.deepEqual(await sent({ action, client_request_id: 'r1', item_id: 'i1', generation: 2 }), { action, client_request_id: 'r1', item_id: 'i1', generation: 2 })
  for (const action of ['edit', 'agree', 'agree_all', 'allow', 'drop', 'reopen', 'reached', 'shelve', 'resume', 'release']) assert.deepEqual(await sent({ action, item_id: 'i1', generation: 2 }), { action, item_id: 'i1', generation: 2 })
  assert.deepEqual(await sent({ action: 'attach', work_id: 'w1', space_id: 'room', generation: 2, goal_id: null }), { action: 'attach', work_id: 'w1', space_id: 'room', generation: 2, goal_id: null })
  for (const action of ['constructor', 'toString', 'delete', '', null]) assert.equal((await host.call('controlBoard', { action, item_id: 'i1', generation: 2 })).field, 'action')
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
  assert.deepEqual(await sent('updateSettings', { looks: { members: { a: { kind: 'text', text: ' 喵 ', hue: 35, extra: 1 }, b: { kind: 'image', src: 'data:image/webp;base64,AA==', text: 'x' }, c: { kind: 'preset', id: 'cat' }, d: null, e: { kind: 'preset', id: 'agent-x', hue: 160, src: 'x' }, f: { kind: 'text', text: '👨‍👩‍👧‍👦👨‍👩‍👧‍👦', hue: 1 } } } }),
    ['/settings', { looks: { members: { a: { kind: 'text', text: '喵', hue: 35 }, b: { kind: 'image', src: 'data:image/webp;base64,AA==' }, c: { kind: 'preset', id: 'cat' }, d: null, e: { kind: 'preset', id: 'agent-x', hue: 160 }, f: { kind: 'text', text: '👨‍👩‍👧‍👦👨‍👩‍👧‍👦', hue: 1 } } } }])
  for (const looks of [{ members: [] }, { members: { a: { kind: 'other' } } }, { members: { a: 'A' } }, { members: { '../x': null } }, { members: { a: { kind: 'image', src: 'x'.repeat(48 * 1024 + 1) } } }]) assert.equal((await host.call('updateSettings', { looks })).error, 'invalid_input')
  assert.equal((await host.call('search', { q: '' })).error, 'invalid_input')
  assert.equal(await sent('listMemories', { scope: 'work', state: 'active', space_id: 'direct_1', extra: 1 }), '/memories?limit=100&scope=work&state=active&space_id=direct_1')
  assert.equal(await sent('getWorkbench'), '/workbench')
  assert.equal(await sent('listWork', { space_id: 'room_1' }), '/spaces/room_1/work')
  const timer = { title: ' 小测 ', body: '出题', space_id: 'room_1', member_ids: ['a'], timezone: 'Asia/Shanghai', local_time: '20:30', extra: 1 }
  const kept = { title: '小测', body: '出题', space_id: 'room_1', member_ids: ['a'], timezone: 'Asia/Shanghai', local_time: '20:30' }
  assert.equal(await sent('listSchedules'), '/schedules')
  assert.deepEqual(await sent('controlSchedule', { action: 'create', client_request_id: 'r1', ...timer, days: null }), ['/schedules', { action: 'create', client_request_id: 'r1', ...kept }])
  assert.deepEqual(await sent('controlSchedule', { action: 'update', schedule_id: 's1', generation: 2, ...timer, days: [1, 5] }), ['/schedules', { action: 'update', schedule_id: 's1', generation: 2, ...kept, days: [1, 5] }])
  assert.deepEqual(await sent('controlSchedule', { action: 'pause', schedule_id: 's1', generation: 2, title: 'x' }), ['/schedules', { action: 'pause', schedule_id: 's1', generation: 2 }])
  assert.deepEqual(await sent('controlSchedule', { action: 'retry', schedule_id: 's1', generation: 1, scheduled_for: 5 }), ['/schedules', { action: 'retry', schedule_id: 's1', generation: 1, scheduled_for: 5 }])
  assert.deepEqual((await sent('controlSchedule', { action: 'update', schedule_id: 's1', generation: 2, ...timer, days: null }))[1].days, null)
  const { local_time, days, ...once } = timer
  assert.deepEqual((await sent('controlSchedule', { action: 'update', schedule_id: 's1', generation: 2, ...once, at: '2026-12-25T08:00:00+09:00' }))[1].at, '2026-12-24T23:00:00.000Z')
  for (const bad of [{ at: 'soon' }, { at: '2026-12-25T08:00:00Z', local_time: '08:00' }]) assert.equal((await host.call('controlSchedule', { action: 'update', schedule_id: 's1', generation: 2, ...once, ...bad })).error, 'invalid_input')
  for (const bad of [{ action: 'other', schedule_id: 's1' }, { action: 'pause', generation: 1 }, { action: 'pause', schedule_id: 's1' }, { action: 'settle', schedule_id: 's1', generation: 1 }, { action: 'create', client_request_id: 'r1', ...timer, local_time: '24:00' }, { action: 'create', client_request_id: 'r1', ...timer, days: [0] }, { action: 'create', client_request_id: 'r1', ...timer, days: [] }]) assert.equal((await host.call('controlSchedule', bad)).error, 'invalid_input')
})

test('connecting is out of the reach of the page, and says exactly what was confirmed', async (t) => {
  const { host } = setup(t)
  assert.ok(!CALL_NAMES.some((name) => /connect|renew|allow|revoke/i.test(name)))
  assert.ok(!CALL_NAMES.some((name) => /folder/i.test(name)), 'a project folder is set only on the main-process command path')
  assert.ok(!CALL_NAMES.includes('assignSession'), 'user-owned session assignment stays on the main-process command path')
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
  assert.deepEqual(await fields(host.setFolder({ space_id: 'lobby', folder: null, expected: null, extra: 'dropped' })), ['folder.set', { space_id: 'lobby', folder: null, expected: null }])
  assert.equal((await host.setFolder({ space_id: '../x', folder: null, expected: null })).error, 'invalid_input')
  // Deleting a room and who may see it: the page can only look at what would go.
  assert.ok(!CALL_NAMES.some((name) => /deleteRoom|visibility/i.test(name)))
  assert.deepEqual(await fields(host.deleteRoom({ space_id: 'r', revision: 4, extra: 'dropped' })), ['room.delete', { space_id: 'r', revision: 4 }])
  assert.deepEqual(await fields(host.setRoomVisibility({ space_id: 'r', visibility: 'all', revision: 4 })), ['room.visibility', { space_id: 'r', revision: 4, visibility: 'all' }])
  assert.equal((await host.setRoomVisibility({ space_id: 'r', visibility: 'some', revision: 4 })).error, 'invalid_input')
  assert.equal((await host.deleteRoom({ space_id: '../x', revision: 4 })).error, 'invalid_input')
  // Where a member with terms of its own may go, and what is for money, is said through the shell alone.
  assert.ok(!CALL_NAMES.some((name) => /place|money|release/i.test(name)))
  assert.deepEqual(await fields(host.setMemberPlace({ space_id: 'r', member_id: 'm', on: true, extra: 'dropped' })), ['place.set', { space_id: 'r', member_id: 'm', on: true }])
  assert.deepEqual(await fields(host.setRoomMoney({ space_id: 'r', on: false })), ['room.money', { space_id: 'r', on: false }])
  assert.deepEqual(await fields(host.releaseConversation({ space_id: 'r', member_id: 'm' })), ['conversation.release', { space_id: 'r', member_id: 'm' }])
  assert.equal((await host.setMemberPlace({ space_id: '../x', member_id: 'm', on: true })).error, 'invalid_input')
  assert.deepEqual(await fields(host.assignSession({ space_id: 'lobby', member_id: 'm', session_key: 'k', locked: true, expected_revision: 0, extra: 'dropped' })),
    ['session.assign', { space_id: 'lobby', member_id: 'm', session_key: 'k', locked: true, expected_revision: 0 }])
  for (const bad of [{ space_id: 'lobby', member_id: 'm', session_key: 'k', locked: 'yes', expected_revision: 0 }, { space_id: 'lobby', member_id: 'm', session_key: 'k', locked: false, expected_revision: -1 }, { space_id: 'bad/id', member_id: 'm', session_key: 'k', locked: false, expected_revision: 0 }]) {
    assert.equal((await host.assignSession(bad)).error, 'invalid_input')
  }
  assert.deepEqual(await fields(host.writeSessionCustomizationTrusted({ key: 'userSessionAsk', value: 'never', layer: 'member', member_id: 'm', trusted: true })),
    ['customization.write', { key: 'userSessionAsk', value: 'never', layer: 'member', member_id: 'm' }])
  assert.deepEqual(await fields(host.writeSessionCustomizationTrusted({ key: 'permissionDrift', value: 'restore', layer: 'global' })),
    ['customization.write', { key: 'permissionDrift', value: 'restore', layer: 'global' }])
  assert.equal((await host.writeSessionCustomizationTrusted({ key: 'unknown', value: 'x', layer: 'global' })).error, 'invalid_input')
  assert.deepEqual(await fields(host.listAllowed('m')), ['listAllowed', { member_id: 'm' }])
  assert.deepEqual(await fields(host.revokeAllowed('a1')), ['revokeAllowed', { allowed_id: 'a1' }])
  assert.equal((await host.revokeAllowed({ all: true })).error, 'invalid_input')
  assert.deepEqual(await fields(host.revokeSession({ key: 'k', member_id: 'm', revision: 3 })), ['session.revoke', { key: 'k', member_id: 'm', revision: 3 }])
  const memory = { id: 'c', revision: 2, client_request_id: 'q1', member_id: 'm', text: ' 一句 ', action: 'withdraw', extra: 1 }
  assert.deepEqual(await fields(host.changeMemory(memory, 'share')), ['memory.change', { id: 'c', client_request_id: 'q1', revision: 2, action: 'share', member_id: 'm', text: '一句', override: true }])
  assert.deepEqual(await fields(host.changeMemory(memory, 'forget')), ['memory.change', { id: 'c', client_request_id: 'q1', revision: 2, action: 'forget', member_id: 'm' }])
  assert.deepEqual(await fields(host.setMemorySharing(false, 4)), ['memory.settings', { share_direct: false, revision: 4 }])
  // The desktop link is the shell's own control: only platform, on or off, and the revision the user saw go through.
  assert.deepEqual(await fields(host.setDesktopLink({ platform: 'agy', enabled: true, revision: 2, path: 'x' })), ['desktop.link', { platform: 'agy', enabled: true, revision: 2 }])
  // The page draws the switch from the link the core answers with, so its own fields pass.
  const link = (await host.setDesktopLink({ platform: 'agy', enabled: false, revision: 3 })).data
  assert.deepEqual([link.enabled, link.status, link.revision], [false, 'off', 4])
  for (const bad of [{ platform: 'agy', enabled: 'yes', revision: 2 }, { platform: '../agy', enabled: true, revision: 2 }, { platform: 'agy', enabled: false, revision: 1.5 }, { platform: 7, enabled: false, revision: 1 }]) {
    assert.equal((await host.setDesktopLink(bad)).error, 'invalid_input')
  }
  assert.deepEqual(await fields(host.setUsageKey('opencode', 'made-up-key-1')), ['usage.key', { provider: 'opencode', key: 'made-up-key-1' }])
  assert.deepEqual(await fields(host.setUsageKey('opencode', null)), ['usage.key', { provider: 'opencode', key: null }])
  assert.equal((await host.setUsageKey('opencode', '')).error, 'invalid_input')
  assert.equal((await host.call('setUsageKey', { provider: 'opencode', key: 'made-up-key-1' })).ok, false, 'not a call of the page')
  assert.equal((await host.call('setDesktopLink', { platform: 'agy', enabled: true, revision: 2 })).ok, false, 'not a call of the page')
  for (const action of ['share', 'forget']) assert.equal((await host.call('changeMemory', { ...memory, action })).error, 'invalid_input', 'not a call of the page')
  const work = { space_id: 'lobby', work_id: 'w', generation: 2, owner_id: 'b', extra: 1 }
  assert.deepEqual(await fields(host.controlWork({ ...work, action: 'assign' })), ['work.control', { space_id: 'lobby', work_id: 'w', generation: 2, action: 'assign', owner_id: 'b' }])
  assert.deepEqual(await fields(host.controlWork({ ...work, action: 'close' })), ['work.control', { space_id: 'lobby', work_id: 'w', generation: 2, action: 'close' }])
  for (const bad of [{ ...work, action: 'claim' }, { ...work, action: 'close', generation: -1 }]) assert.equal((await host.controlWork(bad)).error, 'invalid_input')
  assert.equal((await host.call('controlWork', { ...work, action: 'close' })).error, 'unknown_call', 'not a call of the page')
})

test('the core is told the language at every start and when it changes, and a member role goes out as written', async (t) => {
  let language = 'en'
  const { host, seen } = setup(t, '', { language: () => language })
  const sent = []
  const watch = () => { const child = seen.child, real = child.send.bind(child); child.send = (message, ...rest) => { sent.push(message); return real(message, ...rest) } }
  assert.deepEqual(await host.setLanguage('zh'), { ok: false, error: 'core_unavailable' })
  host.start()
  watch()
  await ready(host)
  assert.equal(sent.find((message) => message.type === 'init').language, 'en')
  language = 'zh'
  void host.setLanguage(language)
  await until(() => sent.some((message) => message.type === 'language.set' && message.language === 'zh'), 'language.set')
  assert.deepEqual((await host.call('updateSettings', { roles: { members: { mem_fake: '先查资料', mem_other: null }, extra: 1 } })).data.body, { roles: { members: { mem_fake: '先查资料', mem_other: null } } })
  assert.equal((await host.call('updateSettings', { roles: { members: [] } })).ok, false)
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
    // Native ACP approval decisions and member tiers stay private. The scoped desktop surface
    // approval/policy calls are explicit product capabilities and cannot answer native challenges.
    assert.ok(!CALL_NAMES.some((name) => /permission|decide|tier/i.test(name) && !name.startsWith('surface')))
      assert.deepEqual(CALL_NAMES.filter((name) => /approval/i.test(name)).sort(), [])
      for (const removed of ['surfaceAnswerApproval','surfaceApprovals','surfaceSendText','surfaceCreateConversation','surfaceAddAttachment','surfaceStagedAttachments','surfaceDiscardAttachment','desktopMemberBind','desktopMemberUnbind','desktopMemberSwitchToCli']) {
        assert.equal(CALL_NAMES.includes(removed), false, removed + ' is not a page call')
      }
      assert.deepEqual(CALL_NAMES.filter((name) => /SessionAssignment$|^sessionPinNew$/.test(name)).sort(), ['cancelSessionAssignment','readSessionAssignment','sessionPinNew','setSessionAssignment'])
      assert.deepEqual(CALL_NAMES.filter((name) => /^surface/.test(name)).sort(), ['surfaceConversations','surfacePermissions','surfaceRenameConversation','surfaceWritePermission'])
  await host.control({ attempt_id: 'a-1', action: 'amend', text: '<b>改这里</b>' })
  await until(() => host.permissions.length === 1, 'request')
    assert.equal(host.permissions[0].title, '<b>改这里</b>')
    assert.equal(host.permissions[0].command, 'printf synthetic')
    assert.ok(!JSON.stringify(host.permissions).includes('must-not-pass'))
  assert.deepEqual(await host.decide('c-1', false), { ok: true, data: { allow: false } })
  assert.equal((await host.decide('c-1', true)).error, 'request_closed')
  // A yes for more of the same is passed on only where the core offered it, and never with a no.
  for (const [text, allow, status] of [['more of the same', true, 'here'], ['just this', true, undefined], ['more of the same', false, undefined]]) {
    await host.control({ attempt_id: 'a-1', action: 'amend', text })
    await until(() => host.permissions.length === 1, text)
    assert.equal((await host.decide('c-1', allow, true)).data.status, status)
  }
  await host.control({ attempt_id: 'a-1', action: 'amend', text: 'x' })
  await until(() => host.permissions.length === 1, 'second request')
  const member = { space_id: 'lobby', member_id: 'mem_fake', binding_rev: 1, policy_rev: 1 }
  assert.deepEqual(await host.setTier(member, 'trusted'), { ok: true, data: { tier: 'trusted' } })
  assert.equal((await host.setTier(member, 'root')).error, 'invalid_input')
  seen.child.kill()
  await until(() => host.permissions.length === 0, 'cleared')
  assert.deepEqual(lists.map((list) => list.length), [1, 0, 1, 0, 1, 0, 1, 0, 1, 0])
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
