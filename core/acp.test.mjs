import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AcpClient } from './acp.mjs'

function mock(t, callbacks = {}) {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() })
  child.stdin.on('finish', () => { child.stdout.end(); child.emit('close', 0) })
  const frames = []
  const events = new EventEmitter()
  child.stdin.on('data', b => {
    frames.push(JSON.parse(b.toString()))
    events.emit('frame')
  })
  const cfg = { session_ref: 'sample', cwd: 'isolated', executable: 'fake', domain: 'cli' }
  const client = new AcpClient(cfg, callbacks, (exe, args, opts) => {
    assert.equal(exe, 'fake')
    assert.deepEqual(args, ['acp','--stdio'])
    assert.equal(opts.cwd, 'isolated')
    return child
  })
  t.after(() => client.close())
  const send = data => child.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...data }) + '\n')
  async function next() {
    if (!frames.length) await once(events, 'frame', { signal: AbortSignal.timeout(2000) })
    return frames.shift()
  }
  return { client, next, send, child }
}

test('ACP v1 exact selected session, permission RPC, scoped updates and cancellation notification', async t => {
  const updates = []
  const { client, next, send } = mock(t, {
    update: u => updates.push(u), permission: async () => 'once',
  })
  const loading = client.load()
  const init = await next()
  assert.equal(init.method, 'initialize')
  send({ id: init.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  const load = await next()
  assert.equal(load.method, 'session/load')
  assert.equal(load.params.sessionId, 'sample')
  send({ id: load.id, result: {} })
  await loading
  const prompt = client.prompt('test')
  const turn = await next()
  assert.equal(turn.method, 'session/prompt')
  for (const sessionId of ['other', 'sample']) {
    send({ method: 'session/update', params: { sessionId, update: { sessionId } } })
    send({ method: 'session/request_permission', id: 'tool', params: { sessionId } })
    const { result } = await next()
    assert.equal(result.outcome.outcome, sessionId === 'sample' ? 'selected' : 'cancelled')
  }
  assert.deepEqual(updates, [{ sessionId: 'sample' }])
  const amendment = client.steer('attempt', 'edit')
  const second = await next()
  assert.equal(second.method, 'session/prompt')
  assert.equal(second.params.sessionId, turn.params.sessionId)
  assert.notEqual(second.id, turn.id)
  send({ id: second.id, result: { stopReason: 'end_turn' } })
  await amendment
  client.cancel()
  assert.deepEqual(await next(), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'sample' } })
  send({ id: turn.id, result: { stopReason: 'cancelled' } })
  assert.equal((await prompt).stopReason, 'cancelled')
})

test('unsupported ACP server cannot silently create a new conversation', async t => {
  const { client, next, send } = mock(t)
  const task = client.load()
  send({ id: (await next()).id, result: { protocolVersion: 1, agentCapabilities: {} } })
  await assert.rejects(task, /unsupported_acp/)
})
