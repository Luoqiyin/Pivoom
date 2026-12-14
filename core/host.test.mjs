import test from 'node:test'
import assert from 'node:assert/strict'
import { fork, spawn } from 'node:child_process'
import { request } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { GroupData, makeReply, parseSubmission, submitMessage, operator } from '../group/state.mjs'
import { openStorage } from './storage.mjs'
import { RuntimeRegistry } from './extensions.mjs'

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-core-'))
  const children = []
  t.after(async () => {
    for (const { child, exit } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exit
    }
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
  })
  async function start(init = {}) {
    const child = fork(new URL('./entry.mjs', import.meta.url), [], {
      silent: true, execArgv: ['--disable-warning=ExperimentalWarning'],
    })
    const exit = once(child, 'exit')
    children.push({ child, exit })
    let output = ''
    for (const pipe of [child.stdout, child.stderr]) pipe.on('data', data => { output += data })
    const next = async () => {
      const [message] = await once(child, 'message', { signal: AbortSignal.timeout(8000) })
      return message
    }
    const hello = await next()
    assert.equal(hello.type, 'hello')
    assert.equal(hello.protocol, 1)
    const first = next()
    child.send({ ...hello, type: 'init', data_dir: root, ...init })
    const ready = await first
    if (ready.type === 'error') {
      assert.equal((await exit)[0], 1)
      assert.equal(output, '')
      return ready
    }
    assert.equal(ready.type, 'ready')
    assert.equal(ready.challenge, hello.challenge)
    const { instance_id, port } = ready
    async function ipc(type) {
      const response = next()
      child.send({ type, instance_id })
      return response
    }
    async function drain() {
      assert.deepEqual(await ipc('drain'), { type: 'drained', instance_id })
      assert.equal((await exit)[0], 0)
      assert.equal(output, '')
    }
    function raw(path, data, overrides = {}, signal = AbortSignal.timeout(5000)) {
      const write = data !== undefined
      return fetch('http://127.0.0.1:' + port + '/api/v2' + path, {
        method: write ? 'POST' : 'GET', signal,
        headers: {
          authorization: 'Bearer ' + (write ? ready.write_token : ready.read_token),
          'X-Pivoom-Instance': instance_id, 'content-type': 'application/json', ...overrides,
        },
        body: write ? JSON.stringify(data) : undefined,
      })
    }
    async function call(path, data, headers) {
      const res = await raw(path, data, headers)
      return { status: res.status, body: await res.json() }
    }
    return { child, exit, ready, ipc, drain, raw, call }
  }
  return { root, start }
}

const base = '/spaces/lobby'
const messages = base + '/messages'
const input = { client_request_id: 'first', body: '合成消息', local_only: true }

test('handshake rejects invalid challenge, exclusive owner survives a second start and drains', async t => {
  const { root, start } = sandbox(t)
  assert.equal((await start({ challenge: 'wrong' })).code, 'bad_handshake')
  assert.deepEqual(readdirSync(root), [])
  const a = await start()
  assert.equal((await start()).code, 'already_running')
  assert.deepEqual(await a.ipc('ping'), { type: 'pong', instance_id: a.ready.instance_id })
  assert.equal((await a.call('/health')).body.status, 'running')
  await a.drain()
  const b = await start()
  b.child.disconnect()
  assert.equal((await b.exit)[0], 0)
})

test('kill after commit, OS unlock, replay once, rotate credentials, no secrets persisted', async t => {
  const { root, start } = sandbox(t)
  const a = await start()
  const original = await a.call(messages, input)
  assert.equal(original.status, 201)
  a.child.kill('SIGKILL')
  await a.exit
  const b = await start()
  for (const name of ['instance_id', 'read_token', 'write_token']) assert.ok(a.ready[name] !== b.ready[name])
  assert.equal((await b.call('/health', undefined, { authorization: 'Bearer ' + a.ready.read_token })).status, 401)
  assert.equal((await b.call(messages, input, { authorization: 'Bearer ' + a.ready.write_token })).status, 401)
  assert.equal((await b.call('/health', undefined, { 'x-pivoom-instance': a.ready.instance_id })).status, 401)
  const replay = await b.call(messages, input)
  assert.equal(replay.status, 200)
  assert.deepEqual(replay.body.message, original.body.message)
  assert.equal((await b.call(base + '/snapshot')).body.messages.length, 1)
  await b.drain()
  for (const f of readdirSync(root,{recursive:true,withFileTypes:true})) {
    if (!f.isFile()) continue
    const content = readFileSync(join(f.parentPath,f.name))
    for (const r of [a.ready, b.ready]) assert.ok(!content.includes(r.read_token) && !content.includes(r.write_token))
  }
})

test('read/write and instance scopes, reject origins, no lab or privileged route, no false delivery', async t => {
  const { start } = sandbox(t)
  const { call, drain, ready } = await start()
  const foreignHost = await new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: ready.port, path: '/api/v2/health',
      headers: { Host: 'foreign.invalid', authorization: 'Bearer ' + ready.read_token,
        'X-Pivoom-Instance': ready.instance_id } }, res => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end()
  })
  assert.equal(foreignHost, 401)
  for (const path of ['/health', '/events', '/spaces']) {
    for (const headers of [{ authorization: '' }, { origin: 'null' }, { cookie: 'x=y' }]) {
      assert.equal((await call(path, undefined, headers)).status, 401)
    }
    assert.equal((await call(path, undefined, { authorization: 'Bearer ' + ready.write_token })).status, 403)
  }
  assert.equal((await call(messages, input, { authorization: 'Bearer ' + ready.read_token })).status, 403)
  for (const p of ['/approve', '/drain', '/lab/probe', '/grant']) assert.equal((await call(p, {})).status, 404)
  for (const fields of [{ author_id: 'other' }, { space_id: 'other' }, { status: 'replied' }, { local_only: 'true' }]) {
    assert.equal((await call(messages, { ...input, ...fields })).status, 400)
  }
  const posted = await call(messages, { body: '留在大厅', client_request_id: 'posted' })
  assert.equal(posted.status, 201)
  assert.deepEqual(posted.body.message.deliveries, [])
  assert.equal((await call(base + '/snapshot')).body.messages.length, 1)
  assert.equal((await call(messages, input)).status, 201)
  await drain()
})

test('SSE reset, progress hints and durable idempotence under concurrent HTTP requests', async t => {
  const { start } = sandbox(t)
  const { call, raw, drain } = await start()
  const stream = await raw('/events')
  assert.equal(stream.status, 200)
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
  let pending = ''
  async function frame() {
    while (!pending.includes('\n\n')) {
      const { value, done } = await reader.read()
      assert.ok(!done)
      pending += value
    }
    const cut = pending.indexOf('\n\n')
    const [event, id, data] = pending.slice(0, cut).split('\n')
    pending = pending.slice(cut + 2)
    assert.equal(event, 'event: core')
    const body = JSON.parse(data.slice(6))
    assert.equal(id, 'id: ' + body.event_id)
    return body
  }
  assert.equal((await frame()).type, 'snapshot.reset')
  assert.equal((await frame()).health.status, 'running')
  const all = await Promise.all(Array.from({ length: 8 }, () => call(messages, input)))
  assert.equal(all.filter(r => r.status === 201).length, 1)
  assert.equal(all.filter(r => r.body.deduplicated === true).length, 7)
  assert.equal((await frame()).revision, 2)
  assert.equal((await call(messages, { ...input, body: '新意图' })).status, 409)
  assert.equal((await call(base + '/tasks', { client_request_id: 'first', title: '清单' })).status, 409)
  const task = { client_request_id: 'task', title: '清单' }
  assert.equal((await call(base + '/tasks', task)).status, 201)
  assert.equal((await call(base + '/tasks', task)).status, 200)
  assert.equal((await frame()).reason, 'task')
  assert.equal((await call(messages, { ...input, client_request_id: 'second' })).status, 201)
  assert.equal((await frame()).revision, 4)
  const snap = (await call(base + '/snapshot')).body
  assert.equal(snap.messages.length, 2)
  assert.equal(snap.tasks[0].space_id, 'lobby')
  await drain()
  assert.equal((await frame()).health.status, 'draining')
  assert.equal((await reader.read()).done, true)
})

function fixture(root) {
  const path = join(root, 'public-group.sqlite')
  const store = new GroupData(path)
  try {
    return store.edit(state => {
      const member = state.members[0]
      member.availability = 'available'
      state.names.human = '测试用户'
      const request = { client_request_id: 'old', body: '原始内容', mentioned_member_ids: [member.member_id] }
      submitMessage(state, parseSubmission(request))
      const first = state.messages[0]
      const delivery = first.deliveries[0]
      delivery.binding = { binding_revision: 1 }
      const reply = makeReply(state, first, member, delivery, { text: '原生回复', session: 'fixture' }, null, [first.id])
      submitMessage(state, parseSubmission({ ...request, client_request_id: 'hidden', body: '撤回原文' }))
      const hidden = state.messages.at(-1)
      const derived = makeReply(state, hidden, member, delivery, { text: '派生受限', session: 'fixture' }, null, [hidden.id])
      hidden.readers = hidden.readers.filter(id => id !== operator)
      return { path, request, reply, peer_id: member.member_id, hidden: hidden.id, derived }
    })
  } finally {
    store.close()
  }
}

test('v1 checkpoint import preserves history, reply, dedup, restricted sources and original rollback', async t => {
  const { start, root } = sandbox(t)
  const { path, request, reply, peer_id, hidden, derived } = fixture(root)
  const before = readFileSync(path)
  const { call, drain } = await start({ legacy_path: path })
  const snap = (await call(base + '/snapshot')).body
  assert.equal(snap.messages.length, 2)
  assert.equal(snap.messages[1].message_id, reply)
  assert.equal(snap.messages[1].author_id, peer_id)
  assert.equal(snap.messages[1].reply_to_message_id, snap.messages[0].message_id)
  assert.equal((await call(messages, request)).body.deduplicated, true)
  assert.equal((await call(messages, { ...request, body: '不同' })).status, 409)
  const absent = { status: 404, body: { error: 'not_found' } }
  for (const ref of [hidden, derived, 'nonexistent']) {
    assert.deepEqual(await call(messages, { ...input, reply_to_message_id: ref }), absent)
  }
  assert.deepEqual(await call(messages, { ...input, client_request_id: 'hidden' }), absent)
  const dm = await call('/spaces', { peer_id })
  assert.equal(dm.status, 201)
  assert.deepEqual((await call('/spaces', { peer_id })).body, dm.body)
  const direct = '/spaces/' + dm.body.space.space_id
  assert.deepEqual(await call(direct + '/messages', { ...input, reply_to_message_id: reply }), absent)
  assert.equal((await call(direct + '/messages', input)).status, 201)
  assert.equal((await call(messages, input)).status, 409)
  assert.equal((await call(direct + '/snapshot')).body.messages.length, 1)
  await drain()

  const next = await start({ legacy_path: path })
  assert.equal((await next.call(base + '/snapshot')).body.messages.length, 2)
  assert.equal((await next.call(direct + '/snapshot')).body.messages.length, 1)
  await next.drain()
  assert.deepEqual(readFileSync(path), before)
  const old = new GroupData(path)
  try { assert.equal(old.read().messages.length, 4) } finally { old.close() }

  const store = openStorage(root)
  store.db.prepare('UPDATE grants SET can_read=0,can_write=0 WHERE space_id=? AND member_id=?')
    .run(dm.body.space.space_id, operator)
  store.close()
  const revoked = await start()
  assert.deepEqual(await revoked.call(direct + '/snapshot'), await revoked.call('/spaces/missing/snapshot'))
  assert.deepEqual(await revoked.call(direct + '/messages', input), absent)
  assert.deepEqual(await revoked.call('/spaces', { peer_id }), absent)
  assert.deepEqual(await revoked.call(messages, input), absent)
  assert.equal((await revoked.call('/spaces')).body.spaces.length, 1)
  await revoked.drain()
})

test('partial import rolls back, retry is clean, different source cannot overwrite migrated state', async t => {
  const { start, root } = sandbox(t)
  const { path } = fixture(root)
  const old = new GroupData(path)
  const saved = old.read()
  old.edit(s => { s.messages.at(-1).input_sources = ['missing'] })
  old.close()
  assert.equal((await start({ legacy_path: path })).code, 'migration_failed')
  const db = new DatabaseSync(join(root, 'core.sqlite'), { readOnly: true })
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 0)
  assert.equal(db.prepare('SELECT count(*) n FROM sqlite_schema').get().n, 0)
  db.close()
  const repaired = new GroupData(path)
  repaired.edit(s => Object.assign(s, saved))
  repaired.close()
  await (await start({ legacy_path: path })).drain()
  const changed = new GroupData(path)
  changed.edit(s => { s.revision++ })
  changed.close()
  assert.equal((await start({ legacy_path: path })).code, 'migration_failed')
  const recovered = await start()
  assert.equal((await recovered.call(base + '/snapshot')).body.messages.length, 2)
  await recovered.drain()
})

test('runtime extension isolates purpose, space, binding revision and evidence status', async () => {
  const registry = new RuntimeRegistry()
  const adapter = Object.fromEntries(['discover','sessions','open','project','deliver','observe','read',
    'reconcile','control','writeback','usage'].map(name => [name, () => assert.fail('unexpected adapter call')]))
  adapter.capabilities = async () => ({ resume: { state: 'DETECTED' } })
  const runtime = { runtime_id: 'sample', platform: 'fake', profile: 'synthetic', version: '1', adapter }
  registry.register(runtime)
  const binding = registry.bind({ member_id: 'member', runtime_id: 'sample', session_ref: 'synthetic',
    space_id: 'lobby', purpose: 'chat', binding_rev: 1 })
  const passport = await registry.passport(binding)
  assert.equal(passport.resume.state, 'DETECTED')
  assert.equal(passport.control.state, 'UNKNOWN')
  assert.throws(() => registry.resolve({ ...binding }), /stale_binding/)
  const another = registry.bind({ ...binding, space_id: 'private' })
  const next = registry.bind({ ...binding, binding_rev: 2 })
  assert.throws(() => registry.resolve(binding), /stale_binding/)
  assert.equal(registry.resolve(another), adapter)
  adapter.capabilities = () => ({ wake: { state: 'ROUNDTRIP_VERIFIED' } })
  await assert.rejects(registry.passport(next), /invalid_capability/)
})

test('crash during a write rolls back uncommitted rows and leaves append-only history intact', async t => {
  const { root, start } = sandbox(t)
  const first = await start()
  assert.equal((await first.call(messages, input)).status, 201)
  await first.drain()
  const code = `
    import { openStorage, record } from './storage.mjs'
    const { db } = openStorage(process.argv[1])
    db.exec("PRAGMA cache_size=1; BEGIN IMMEDIATE; UPDATE messages SET body='partial'")
    for (let i = 0; i < 120; ++i) record(db,'lobby','partial','sample')
    process.send('in_transaction')
    setInterval(() => {}, 10000)
  `
  const worker = spawn(process.execPath, ['--input-type=module', '-e', code, root], {
    cwd: new URL('.', import.meta.url), stdio: ['ignore','ignore','ignore','ipc'], windowsHide: true,
  })
  const exited = once(worker, 'exit')
  try {
    const [stage] = await once(worker, 'message', { signal: AbortSignal.timeout(5000) })
    assert.equal(stage, 'in_transaction')
  } finally {
    worker.kill('SIGKILL')
    await exited
  }
  const store = openStorage(root)
  try {
    assert.equal(store.db.prepare('SELECT body FROM messages').get().body, input.body)
    assert.equal(store.db.prepare('SELECT count(*) n FROM receipts').get().n, 2)
    assert.throws(() => store.db.exec('DELETE FROM receipts'), /append_only/)
    assert.throws(() => store.db.exec("UPDATE receipts SET kind='rewrite'"), /append_only/)
  } finally { store.close() }
})
