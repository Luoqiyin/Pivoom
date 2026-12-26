import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DesktopLinks } from './desktop-link.mts'
import { singleCheck } from './desktop-task.mts'
import { antigravityCheck, antigravityDesktopService, ANTIGRAVITY_PROBE_TEXT } from './desktop-antigravity.mts'

type Outcome = 'connected' | 'app_not_running' | 'unreachable' | 'plugin_missing' | 'needs_restart' | 'runs_as_admin' | 'settings_unreadable'
type Body = Record<string, unknown> | null
type ApiCall = { name: string; token: string | undefined; version: string | undefined; body: Body; remote: string | undefined }
type Handler = (name: string, body: Body, req: IncomingMessage, res: ServerResponse, count: number) => 'hold' | void

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 1500): Promise<void> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await check()) return
    await sleep(5)
  }
  assert.fail('timed out waiting for ' + what)
}

function directory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'pivoom-agy-link-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

function hub(dir: string, { port, pid = process.pid, token = 'synthetic-discovery-token', name }: { port: number; pid?: number; token?: string; name?: string }): string {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, name ?? `hub_${port}.json`)
  writeFileSync(file, JSON.stringify({ pid, httpPort: port, httpsPort: -1, lsVersion: '2.42.0', csrfToken: token, subclientType: 'app' }))
  return file
}

async function server(t: TestContext, handle: Handler): Promise<{ port: number; calls: ApiCall[]; closed: string[] }> {
  const calls: ApiCall[] = []
  const closed: string[] = []
  const instance = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      let body: Body = null
      try {
        const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        if (typeof value === 'object' && value !== null && !Array.isArray(value)) body = value as Record<string, unknown>
      } catch { /* an empty or non-JSON body stays null */ }
      const name = (req.url ?? '').split('/').pop() ?? ''
      const one = (value: string | string[] | undefined) => Array.isArray(value) ? value[0] : value
      calls.push({ name, token: one(req.headers['x-codeium-csrf-token']), version: one(req.headers['connect-protocol-version']), body, remote: req.socket.remoteAddress })
      if (handle(name, body, req, res, calls.length) === 'hold') {
        res.once('close', () => closed.push(name))
      }
    })
  })
  instance.listen(0, '127.0.0.1')
  await once(instance, 'listening')
  t.after(async () => {
    instance.closeAllConnections()
    await new Promise<void>(resolve => instance.close(() => resolve()))
  })
  const address = instance.address()
  assert.ok(address && typeof address === 'object')
  return { port: address.port, calls, closed }
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function closedPort(): Promise<number> {
  const probe = createServer()
  probe.listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const address = probe.address()
  assert.ok(address && typeof address === 'object')
  const port = address.port
  await new Promise<void>(resolve => probe.close(() => resolve()))
  return port
}

test('off reads and calls nothing; enabling confirms the discovered loopback service and retains its token as bytes', async t => {
  const dir = directory(t)
  const marker = 'random-' + randomUUID()
  const api = await server(t, (name, body, req, res) => {
    if (name === 'GetUserStatus') return json(res, 200, { userStatus: { present: true } })
    return json(res, 500, {})
  })
  hub(dir, { port: api.port, token: marker })
  const service = antigravityDesktopService({ daemonDir: dir })
  const links = new DesktopLinks(service)
  assert.deepEqual(links.view(), { enabled: false, status: 'off', reason: null, revision: 0 })
  await sleep(25)
  assert.equal(api.calls.length, 0)
  links.change({ platform: 'agy', enabled: true, revision: 0 })
  await until(() => links.view().status === 'connected', 'authenticated loopback status')
  assert.deepEqual(links.view(), { enabled: true, status: 'connected', reason: null, revision: 1 })
  assert.equal(api.calls.length, 1)
  assert.deepEqual(api.calls[0], { name: 'GetUserStatus', token: marker, version: '1', body: { metadata: { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en', ideVersion: 'unknown' } }, remote: '127.0.0.1' })
  links.close()
  await sleep(20)
  assert.equal(links.view().status, 'off')
  assert.equal(api.calls.length, 1)

  // The check itself hands the token bytes to its owner for clearing on stop.
  const held: Uint8Array[] = []
  const controller = new AbortController()
  const outcome = await antigravityCheck({ daemonDir: dir })({ signal: controller.signal, retain: bytes => held.push(bytes) })
  assert.equal(outcome, 'connected')
  assert.equal(held.length, 1)
  assert.equal(Buffer.from(held[0]).toString('utf8'), marker)
  for (const bytes of held) bytes.fill(0)
  assert.ok(held[0].every(byte => byte === 0))
})

test('probe mode sends exactly one synthetic message to the configured disposable conversation and waits for a completed native reply', async t => {
  const dir = directory(t)
  const cascadeId = randomUUID()
  let stepReads = 0
  const api = await server(t, (name, body, req, res) => {
    if (name === 'GetConversationMetadata') return json(res, 200, { numSteps: 7 })
    if (name === 'SendUserCascadeMessage') return json(res, 200, {})
    if (name === 'GetCascadeTrajectorySteps') {
      stepReads++
      if (stepReads === 1) return json(res, 200, { steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE' }] })
      return json(res, 200, { steps: [
        { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE' },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '收到' } },
      ] })
    }
    return json(res, 500, {})
  })
  hub(dir, { port: api.port })
  const service = singleCheck(antigravityCheck({ daemonDir: dir, probeCascadeId: cascadeId, pollMs: 5 }), 2000)
  const report = new Promise<Outcome>(resolve => service({ signal: new AbortController().signal, retain() {}, report: resolve }))
  assert.equal(await report, 'connected')
  assert.deepEqual(api.calls.map(call => call.name), ['GetConversationMetadata', 'SendUserCascadeMessage', 'GetCascadeTrajectorySteps', 'GetCascadeTrajectorySteps'])
  assert.deepEqual(api.calls[0].body, { conversationId: cascadeId })
  const sent = api.calls[1].body
  assert.ok(sent)
  assert.equal(sent.cascadeId, cascadeId)
  assert.deepEqual(sent.items, [{ text: ANTIGRAVITY_PROBE_TEXT }])
  assert.equal(sent.deliveryStrategy, 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE')
  assert.equal('messageText' in sent, false)
  assert.deepEqual(sent.metadata, { ideName: 'antigravity', extensionName: 'antigravity', locale: 'en', ideVersion: 'unknown' })
  assert.ok(api.calls.every(call => call.token === 'synthetic-discovery-token' && call.version === '1' && call.remote === '127.0.0.1'))
  assert.deepEqual(api.calls[2].body, { cascadeId, stepOffset: 7 })
})

test('only the newest discovery file is read; a newer dead file never falls back to an older live server', async t => {
  const dir = directory(t)
  const api = await server(t, (name, body, req, res) => {
    if (name === 'GetUserStatus') return json(res, 200, { userStatus: {} })
    return json(res, 500, {})
  })
  const older = hub(dir, { port: api.port, name: 'hub_11111.json', token: 'live-token' })
  const old = new Date(Date.now() - 60_000)
  utimesSync(older, old, old)
  hub(dir, { port: 22222, name: 'hub_22222.json', pid: 2_147_483_647, token: 'dead-token' })
  const result = await antigravityCheck({ daemonDir: dir })({ signal: new AbortController().signal, retain() {} })
  assert.equal(result, 'app_not_running')
  assert.equal(api.calls.length, 0)
})

test('missing, dead or unreachable services produce only the closed reasons and never call another endpoint', async t => {
  const dir = directory(t)
  const noProbe = antigravityCheck({ daemonDir: dir })
  assert.equal(await noProbe({ signal: new AbortController().signal, retain() {} }), 'app_not_running')
  hub(dir, { port: 33333, pid: 2_147_483_647, token: 'dead-token' })
  assert.equal(await noProbe({ signal: new AbortController().signal, retain() {} }), 'app_not_running')
  const port = await closedPort()
  const liveDir = directory(t)
  hub(liveDir, { port, token: 'live-token' })
  assert.equal(await antigravityCheck({ daemonDir: liveDir })({ signal: new AbortController().signal, retain() {} }), 'unreachable')
})

test('redirects are refused and never followed to another listener', async t => {
  const dir = directory(t)
  let followed = 0
  const second = await server(t, (name, body, req, res) => { followed++; return json(res, 200, { userStatus: {} }) })
  const first = await server(t, (name, body, req, res) => {
    res.writeHead(302, { location: `http://127.0.0.1:${second.port}/elsewhere` })
    res.end()
  })
  hub(dir, { port: first.port })
  const outcome = await antigravityCheck({ daemonDir: dir })({ signal: new AbortController().signal, retain() {} })
  assert.equal(outcome, 'unreachable')
  assert.equal(followed, 0)
  assert.equal(second.calls.length, 0)
})

test('a failed send is not retried, and an accepted send with no reply times out unreachable after one write', async t => {
  const dir = directory(t)
  const cascadeId = randomUUID()
  const rejected = await server(t, (name, body, req, res) => {
    if (name === 'GetConversationMetadata') return json(res, 200, { numSteps: 2 })
    if (name === 'SendUserCascadeMessage') return json(res, 503, { message: 'synthetic refusal' })
    return json(res, 200, { steps: [] })
  })
  hub(dir, { port: rejected.port })
  assert.equal(await antigravityCheck({ daemonDir: dir, probeCascadeId: cascadeId, pollMs: 5 })({ signal: new AbortController().signal, retain() {} }), 'unreachable')
  assert.deepEqual(rejected.calls.map(call => call.name), ['GetConversationMetadata', 'SendUserCascadeMessage'])

  const silentDir = directory(t)
  const silent = await server(t, (name, body, req, res) => {
    if (name === 'GetConversationMetadata') return json(res, 200, { numSteps: 2 })
    if (name === 'SendUserCascadeMessage') return json(res, 200, {})
    if (name === 'GetCascadeTrajectorySteps') return json(res, 200, { steps: [] })
    return json(res, 500, {})
  })
  hub(silentDir, { port: silent.port })
  const service = singleCheck(antigravityCheck({ daemonDir: silentDir, probeCascadeId: cascadeId, pollMs: 5 }), 120)
  const outcome = await new Promise<Outcome>(resolve => service({ signal: new AbortController().signal, retain() {}, report: resolve }))
  assert.equal(outcome, 'unreachable')
  const writes = silent.calls.filter(call => call.name === 'SendUserCascadeMessage')
  assert.equal(writes.length, 1)
  await sleep(30)
  const after = silent.calls.length
  await sleep(60)
  assert.equal(silent.calls.length, after)

  const invalidDir = directory(t)
  const invalid = await server(t, (name, body, req, res) => json(res, 200, {}))
  hub(invalidDir, { port: invalid.port })
  assert.equal(await antigravityCheck({ daemonDir: invalidDir, probeCascadeId: 'not-a-uuid' })({ signal: new AbortController().signal, retain() {} }), 'unreachable')
  assert.equal(invalid.calls.length, 0)
})

test('closing the switch aborts an in-flight authenticated request immediately and leaves the link off', async t => {
  const dir = directory(t)
  const cascadeId = randomUUID()
  let received: () => void = () => {}
  const got = new Promise<void>(resolve => { received = resolve })
  const api = await server(t, (name, body, req, res) => {
    if (name === 'GetConversationMetadata') return json(res, 200, { numSteps: 3 })
    if (name === 'SendUserCascadeMessage') return json(res, 200, {})
    if (name === 'GetCascadeTrajectorySteps') { received(); return 'hold' }
    return json(res, 500, {})
  })
  hub(dir, { port: api.port })
  const links = new DesktopLinks(antigravityDesktopService({ daemonDir: dir, probeCascadeId: cascadeId, pollMs: 5, timeoutMs: 5000 }))
  const opening = links.changeAndWait({ platform: 'agy', enabled: true, revision: 0 })
  await got
  await until(() => api.calls.some(call => call.name === 'GetCascadeTrajectorySteps' && call.body?.stepOffset === 3), 'pending poll request')
  assert.equal(api.calls.filter(call => call.name === 'SendUserCascadeMessage').length, 1)
  const off = links.change({ platform: 'agy', enabled: false, revision: 1 })
  assert.deepEqual(off, { enabled: false, status: 'off', reason: null, revision: 2 })
  assert.deepEqual(await opening, off)
  assert.equal(links.view().status, 'off')
  await until(() => links.view().status === 'off', 'cancel settling')
  links.close()
  await sleep(60)
  assert.deepEqual(links.view(), { enabled: false, status: 'off', reason: null, revision: 2 })
  assert.equal(api.calls.filter(call => call.name === 'SendUserCascadeMessage').length, 1)
  // Existing e59bd85 singleCheck tests prove retained buffers are zeroed on
  // off/drain/timeout; this checks our check does not keep polling after off.
  const afterOff = api.calls.length
  await sleep(60)
  assert.equal(api.calls.length, afterOff)
})
