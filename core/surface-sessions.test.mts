import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DesktopLinks } from './desktop-link.mts'
import { AntigravityDesktopRuntime } from './desktop-antigravity.mts'
import { SurfaceSessions } from './surface-sessions.mts'
import { openHost } from './host.mts'
import type { CoreConversationList, CoreSendResult } from '../shared/session-contract.mts'
import { CoreError } from './storage.mts'
import type { CoreSurfaceAddress } from '../shared/session-contract.mts'

type Body = Record<string, unknown>
type Reply = { status: number; body: unknown }
type Handler = (name: string, body: Body) => Reply | Promise<Reply>
type Call = { name: string; body: Body; token: string | undefined }
const ADDRESS: CoreSurfaceAddress = { platform: 'agy', surface: 'desktop' }
const fixtureId = (digit:string) => [digit.repeat(8), digit.repeat(4), '4'+digit.repeat(3), '8'+digit.repeat(3), digit.repeat(12)].join('-')
const ID1 = fixtureId('1')
const ID2 = fixtureId('2')
const ID3 = fixtureId('3')
const ID4 = fixtureId('4')
const ID5 = fixtureId('5')
const TS = '2026-12-18T15:00:00.000Z'
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
const json: Reply = { status: 200, body: {} }

function userStatus(model: unknown = 'MODEL_X'): Reply {
  return { status: 200, body: { userStatus: {
    email: 'SECRET_EMAIL_SHOULD_NOT_LEAVE_CORE',
    cascadeModelConfigData: { defaultOverrideModelConfig: { modelOrAlias: model }, clientModelConfigs: [{ modelOrAlias: model, disabled: false }] },
  } } }
}

async function fixture(t: TestContext, handler: Handler) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-surface-'))
  const daemonDir = join(root, 'daemon')
  mkdirSync(daemonDir)
  const calls: Call[] = []
  const instance = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      let body: Body = {}
      try { const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed as Body } catch { /* empty body */ }
      const name = (req.url ?? '').split('/').pop() ?? ''
      const token = req.headers['x-codeium-csrf-token']
      calls.push({ name, body, token: Array.isArray(token) ? token[0] : token })
      Promise.resolve(handler(name, body)).then(reply => {
        res.writeHead(reply.status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(reply.body))
      }, () => { res.writeHead(500).end('{}') })
    })
  })
  instance.listen(0, '127.0.0.1')
  await once(instance, 'listening')
  const port = (instance.address() as import('node:net').AddressInfo).port
  writeFileSync(join(daemonDir, `hub_${port}.json`), JSON.stringify({ pid: process.pid, httpPort: port, httpsPort: -1, lsVersion: '2.42.0', csrfToken: 'synthetic-runtime-token' }))
  const runtime = new AntigravityDesktopRuntime({ daemonDir, timeoutMs: 5000 })
  const links = new DesktopLinks(runtime.service)
  t.after(async () => {
    links.close()
    instance.closeAllConnections()
    await new Promise<void>(resolve => instance.close(() => resolve()))
    await sleep(5)
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  return { root, daemonDir, runtime, links, calls, sessions: new SurfaceSessions(runtime, join(root, 'owned'), { pollMs: 5, waitMs: 300 }) }
}

test('a link that is on follows its program: closed, opened again with another token, and never after it is turned off', async t => {
  const f = await fixture(t, name => name === 'GetUserStatus' ? { status: 200, body: { userStatus: {} } } : { status: 404, body: {} })
  const dir = f.daemonDir, file = join(dir, readdirSync(dir)[0]!), text = readFileSync(file, 'utf8')
  const runtime = new AntigravityDesktopRuntime({ daemonDir: dir, timeoutMs: 5000, watchMs: 5 })
  const seen: string[] = []
  const links = new DesktopLinks(runtime.service, 'agy', { retryMs: 10, changed: () => { const v = links.view(); seen.push(v.reason ?? v.status) } })
  t.after(() => links.close())
  const until = async (status: string) => { for (let i = 0; i < 400 && links.view().status !== status; i++) await sleep(5); assert.equal(links.view().status, status) }
  links.restore()
  await until('connected')
  rmSync(file)
  await until('unavailable')
  assert.equal(links.view().reason, 'app_not_running')
  assert.equal(runtime.connected, false)
  await sleep(40)
  assert.deepEqual(seen, ['connected', 'app_not_running'], 'looking again in vain changes nothing the user sees')
  writeFileSync(file, text)
  await until('connected')
  const first = runtime.generation
  writeFileSync(file, text.replace('synthetic-runtime-token', 'synthetic-second-token'))
  for (let i = 0; i < 400 && runtime.generation <= first; i++) await sleep(5)
  assert.ok(runtime.generation > first, 'a restarted program is connected to anew')
  assert.equal(links.view().revision, 1, 'none of this moves the switch under the user')
  links.change({ platform: 'agy', enabled: false, revision: 1 })
  await sleep(60)
  assert.deepEqual([links.view().status, runtime.connected], ['off', false])
})

async function turnOn(links: DesktopLinks, revision = 0) {
  links.change({ platform: 'agy', enabled: true, revision })
  for (let i = 0; i < 200 && links.pending; i++) await sleep(2)
  assert.equal(links.pending, false)
  assert.equal(links.view().status, 'connected')
}

const isCoreError = (code: string, status: number) => (error: unknown) => error instanceof CoreError && error.message === code && error.status === status

function pngBytes(size = 64): Buffer {
  const bytes = Buffer.alloc(Math.max(45, size))
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(bytes)
  Buffer.from('0000000049454e44ae426082', 'hex').copy(bytes, bytes.length - 12)
  return bytes
}

function jpgBytes(size = 32): Buffer {
  const bytes = Buffer.alloc(Math.max(16, size))
  Buffer.from('ffd8ffe0', 'hex').copy(bytes)
  Buffer.from('ffd9', 'hex').copy(bytes, bytes.length - 2)
  return bytes
}

function webpBytes(size = 32, tag = 'WEBPVP8 '): Buffer {
  const bytes = Buffer.alloc(Math.max(20, size))
  bytes.write('RIFF', 0, 'latin1')
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write(tag, 8, 'latin1')
  return bytes
}

function mp4Bytes(seconds = 1, padding = 0): Buffer {
  const box = (type: string, payload: Buffer): Buffer => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + payload.length, 0)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, payload])
  }
  const mvhd = Buffer.alloc(20)
  mvhd.writeUInt32BE(1000, 12)
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16)
  const file = Buffer.concat([
    box('ftyp', Buffer.from('isom\0\0\0\0isom', 'latin1')),
    box('moov', box('mvhd', mvhd)),
  ])
  return padding > 0 ? Buffer.concat([file, Buffer.alloc(padding)]) : file
}

const TRAJECTORY = fixtureId('a')
const WAIT_INDEX = 4
const WAIT_TARGET = 'printf synthetic-approval-check > approved-by-user.txt'

function approvalStep(target = WAIT_TARGET, options: { trajectoryId?: string; stepIndex?: number; cascadeId?: string; description?: string } = {}): Body {
  return {
    type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_WAITING',
    metadata: {
      toolCall: { id: 'synthetic-call-id', name: 'run_command' },
      sourceTrajectoryStepInfo: {
        trajectoryId: options.trajectoryId ?? TRAJECTORY, stepIndex: options.stepIndex ?? WAIT_INDEX, cascadeId: options.cascadeId ?? ID1,
      },
    },
    requestedInteraction: { permission: {
      resource: { action: 'execute', target },
      persistSuggestionType: 'PERSIST_SUGGESTION_TYPE_UNSPECIFIED', suggestedPersistPattern: target,
      actionDescription: options.description ?? 'Run command outside the sandbox', triggerSource: { type: 'TYPE_DEFAULT_FALLBACK' }, shellName: 'bash',
    } },
    generic: { args: { CommandLine: target, WaitMsBeforeAsync: '5000', toolSummary: 'Run a terminal command' } },
  }
}

function plannerStep(response: string): Body {
  return { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } }
}

async function eventually<T>(read: () => T | null | undefined | false, what: string, ms = 1000): Promise<T> {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const value = read()
    if (value) return value
    await sleep(3)
  }
  assert.fail('timed out waiting for ' + what)
}

test('runtime keeps one retained connection alive; list returns only safe loaded summaries and off invalidates refs', async t => {
  const work = join(tmpdir(), 'synthetic workspace')
  const summaries: Record<string, unknown> = {
    [ID1]: {
      annotations: { title: '  第一行\n第二行  ' }, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 5,
      createdTime: '2026-12-18T15:00:00Z', lastModifiedTime: '2026-12-18T16:00:00Z', workspaces: [{ workspaceFolderAbsoluteUri: pathToFileURL(work).href }],
    },
    [ID2]: { annotations: { title: '运行中' }, status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 2, createdTime: TS, lastModifiedTime: TS },
    [ID3]: { annotations: { title: '等批准' }, status: 'CASCADE_RUN_STATUS_IDLE', waitingSteps: [{ stepIndex: 0 }], createdTime: TS, lastModifiedTime: TS },
    [ID4]: { annotations: { title: '不知道' }, createdTime: TS },
    'not-a-native-uuid': { annotations: { title: '必须忽略' }, status: 'CASCADE_RUN_STATUS_IDLE' },
  }
  const f = await fixture(t, name => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: summaries } }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: [{ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'secret conversation body' } }] } }
    return { status: 404, body: json.body }
  })
  assert.equal(f.runtime.connected, false)
  await turnOn(f.links)
  assert.equal(f.runtime.connected, true)
  const first = await f.sessions.listConversations(ADDRESS)
  assert.equal(first.conversations.length, 4)
  const byTitle = Object.fromEntries(first.conversations.map(row => [row.title, row]))
  assert.equal(byTitle['第一行 第二行']!.state, 'idle')
  assert.equal(byTitle['第一行 第二行']!.workspace, work)
  assert.equal(byTitle['第一行 第二行']!.createdAt, '2026-12-18T15:00:00.000Z')
  assert.equal(byTitle['第一行 第二行']!.lastUsedAt, '2026-12-18T16:00:00.000Z')
  assert.equal(byTitle['第一行 第二行']!.stepCount, 5)
  assert.equal(byTitle['运行中']!.state, 'busy')
  assert.equal(byTitle['等批准']!.state, 'waiting')
  assert.equal(byTitle['不知道']!.state, 'unknown')
  assert.ok(first.conversations.every(row => row.memberId === null), 'unbound conversations report no member')
  assert.ok(first.conversations.every(row => !row.conversationRef.includes('1111') && row.conversationRef.length === 36))
  const serialized = JSON.stringify(first)
  for (const secret of [ID1, ID2, ID3, ID4, 'secret conversation body', 'SECRET_EMAIL_SHOULD_NOT_LEAVE_CORE']) assert.equal(serialized.includes(secret), false)
  const second = await f.sessions.listConversations(ADDRESS)
  assert.deepEqual(second.conversations.map(row => row.conversationRef).sort(), first.conversations.map(row => row.conversationRef).sort())
  assert.deepEqual(f.links.view(), { enabled: true, status: 'connected', reason: null, revision: 1 })
  assert.ok(f.calls.every(call => call.token === 'synthetic-runtime-token'))
  assert.equal(f.calls.filter(call => call.name === 'GetUserStatus').length, 1) // one handshake for the whole generation
  f.links.change({ platform: 'agy', enabled: false, revision: 1 })
  await sleep(5)
  assert.equal(f.runtime.connected, false)
  assert.equal(f.runtime.defaultCascadeConfig, null)
  await assert.rejects(f.sessions.listConversations(ADDRESS), isCoreError('not_connected', 409))
})

test('create uses one managed workspace and StartCascade, rename merges one title and reads it back', async t => {
  let created = false
  let renamed = false
  const summaries = (): Record<string, unknown> => ({
    ...(created ? { [ID5]: { annotations: { title: renamed ? '新标题' : '枢间' }, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 } } : {}),
    [ID1]: { annotations: { title: renamed ? '新标题' : '旧标题' }, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: 1 },
  })
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: summaries() } }
    if (name === 'StartCascade') { created = true; return { status: 200, body: { cascadeId: ID5 } } }
    if (name === 'UpdateConversationAnnotations') { renamed = true; return json }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const made = await f.sessions.createConversation(ADDRESS)
  const start = f.calls.find(call => call.name === 'StartCascade')!
  assert.equal(start.body.source, 'CORTEX_TRAJECTORY_SOURCE_INTERACTIVE_CASCADE')
  const uris = start.body.workspaceUris as string[]
  assert.equal(uris.length, 1)
  assert.equal(uris[0]!.startsWith('file:'), true)
  const folders = readdirSync(join(f.root, 'owned'))
  assert.equal(folders.length, 1)
  assert.equal(statSync(join(f.root, 'owned', folders[0]!)).isDirectory(), true)
  assert.equal(made.conversation.conversationRef.includes(ID5), false)
  assert.equal(made.conversation.title, '枢间')
  assert.equal(made.conversation.state, 'idle')
  const listed = await f.sessions.listConversations(ADDRESS)
  assert.equal(listed.conversations.find(row => row.title === '枢间')!.conversationRef, made.conversation.conversationRef)

  const oldRef = listed.conversations.find(row => row.title === '旧标题')!.conversationRef
  const rename = await f.sessions.renameConversation(ADDRESS, { conversationRef: oldRef, title: '  新标题  ' })
  assert.equal(rename.conversation.title, '新标题')
  const updates = f.calls.filter(call => call.name === 'UpdateConversationAnnotations')
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0]!.body, { cascadeId: ID1, annotations: { title: '新标题' }, mergeAnnotations: true })
  for (const invalid of ['', '   ', 'a\nb', 'x'.repeat(121)]) {
    await assert.rejects(f.sessions.renameConversation(ADDRESS, { conversationRef: oldRef, title: invalid }), isCoreError('invalid_input', 400))
  }
  await assert.rejects(f.sessions.renameConversation(ADDRESS, { conversationRef: 'unknown-ref', title: '新' }), isCoreError('not_found', 404))
  assert.equal(f.calls.filter(call => call.name === 'UpdateConversationAnnotations').length, 1)
})

test('send text: fresh conversation gets default model, one send, waits past intermediate text to the final attributed reply, idempotent', async t => {
  let polling = 0
  let status = 'CASCADE_RUN_STATUS_IDLE'
  let steps: unknown[] = []
  let sends = 0
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: {
      [ID1]: { annotations: { title: '合成对话' }, status, stepCount: steps.length || undefined },
    } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { metadata: {} } } // zero steps omitted
    if (name === 'SendUserCascadeMessage') {
      sends++
      const text = (body.items as { text: string }[])[0]!.text
      steps = [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }] } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '中间态，不是终答' } },
      ]
      status = 'CASCADE_RUN_STATUS_RUNNING'
      return json
    }
    if (name === 'GetCascadeTrajectorySteps') {
      assert.equal(body.stepOffset, 0)
      polling++
      if (polling >= 2 && steps.length === 2) {
        steps.push({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '最终答复' } })
        status = 'CASCADE_RUN_STATUS_IDLE'
      }
      return { status: 200, body: { steps } }
    }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const listed = await f.sessions.listConversations(ADDRESS)
  const ref = listed.conversations[0]!.conversationRef
  const first = await f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'send-1', text: '  你好，合成消息  ' })
  assert.deepEqual({ state: first.state, replyText: first.replyText, reason: first.reason, clientRequestId: first.clientRequestId, conversationRef: first.conversationRef }, {
    state: 'replied', replyText: '最终答复', reason: null, clientRequestId: 'send-1', conversationRef: ref,
  })
  assert.ok(first.elapsedMs >= 0)
  const payload = f.calls.find(call => call.name === 'SendUserCascadeMessage')!.body
  assert.equal(sends, 1)
  assert.deepEqual(payload.items, [{ text: '你好，合成消息' }])
  assert.equal(payload.cascadeId, ID1)
  assert.equal(payload.deliveryStrategy, 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE')
  assert.deepEqual(payload.cascadeConfig, { plannerConfig: { requestedModel: 'MODEL_X' } })
  assert.equal(JSON.stringify(first).includes('SECRET_EMAIL'), false)

  const duplicate = await f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'send-1', text: '你好，合成消息' })
  assert.equal(duplicate, first)
  assert.equal(sends, 1)
  await assert.rejects(f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'send-1', text: '换了内容' }), isCoreError('request_conflict', 409))
  assert.equal(sends, 1)
})

test('existing conversation omits cascadeConfig, uses its step watermark and never returns an old reply', async t => {
  let sent = false
  const old = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '旧消息' }] } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '旧回答' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '' } },
  ]
  const fresh = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '新消息' }] } },
    ...[{ response: '新回答第一段' }, { response: '新回答终段' }].map(plannerResponse => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse })),
  ]
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: { annotations: { title: '已有对话' }, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: old.length + (sent ? fresh.length : 0) } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: old.length, metadata: {} } }
    if (name === 'SendUserCascadeMessage') { sent = true; return json }
    if (name === 'GetCascadeTrajectorySteps') {
      assert.equal(body.stepOffset, 3)
      return { status: 200, body: { steps: sent ? fresh : old } }
    }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const result = await f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'existing-1', text: '新消息' })
  assert.equal(result.state, 'replied')
  assert.equal(result.replyText, '新回答终段')
  const payload = f.calls.find(call => call.name === 'SendUserCascadeMessage')!.body
  assert.equal(Object.hasOwn(payload, 'cascadeConfig'), false)
})

test('fresh zero-step send: metadata without numSteps is baseline 0, and a native reply omitting steps means no new steps yet', async t => {
  let phase: 'idle' | 'busy' = 'idle'
  let incoming = ''
  let stepCalls = 0
  const userInput = () => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: incoming }] } })
  const finalReply = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '收到' } }
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: {
      [ID1]: { annotations: { title: null }, status: phase === 'idle' ? 'CASCADE_RUN_STATUS_IDLE' : 'CASCADE_RUN_STATUS_RUNNING' },
    } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { metadata: {} } } // fresh: numSteps omitted
    if (name === 'SendUserCascadeMessage') { incoming = ((body.items as { text: string }[])[0]!).text; phase = 'busy'; return json }
    if (name === 'GetCascadeTrajectorySteps') {
      stepCalls++
      if (stepCalls === 1) return { status: 200, body: {} } // at-step-end snapshot: no steps array at all
      if (stepCalls === 2) return { status: 200, body: { steps: [userInput()] } }
      phase = 'idle'
      return { status: 200, body: { steps: [userInput(), finalReply] } }
    }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const result = await f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'fresh-zero', text: '合成测试：只回复收到' })
  assert.equal(result.state, 'replied')
  assert.equal(result.replyText, '收到')
  assert.equal(result.reason, null)
  assert.equal(stepCalls, 4, 'once more after it stands idle, so that the answer is the last one')
  assert.equal(f.calls.filter(call => call.name === 'SendUserCascadeMessage').length, 1)
  const payload = f.calls.find(call => call.name === 'SendUserCascadeMessage')!.body
  assert.deepEqual(payload.cascadeConfig, { plannerConfig: { requestedModel: 'MODEL_X' } })
})

test('attachments: raw PNG/MP4/TXT are validated, encoded only as repeated media, consumed on accepted send, and zeroed by discard/off', async t => {
  let incoming = ''
  let status = 'CASCADE_RUN_STATUS_IDLE'
  let polls = 0
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: {
      annotations: { title: '附件测试' }, status,
    } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { metadata: {} } }
    if (name === 'SendUserCascadeMessage') { incoming = ((body.items as { text: string }[])[0]!).text; status = 'CASCADE_RUN_STATUS_RUNNING'; polls = 0; return json }
    if (name === 'GetCascadeTrajectorySteps') {
      polls++
      if (polls < 2) return { status: 200, body: {} }
      status = 'CASCADE_RUN_STATUS_IDLE'
      return { status: 200, body: { steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: incoming }] } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '已看到三份附件' } },
      ] } }
    }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const png = pngBytes()
  const video = mp4Bytes(1)
  const txt = Buffer.from('S0_FILE_TOKEN_5826', 'utf8')
  const expectedPng = png.toString('base64')
  const expectedVideo = video.toString('base64')
  const expectedTxt = txt.toString('base64')
  const stagedPng = f.sessions.stageAttachment(ADDRESS, ' card-7a3f.png ', png).attachment
  const stagedVideo = f.sessions.stageAttachment(ADDRESS, 'clip-9c2e.mp4', video).attachment
  const stagedTxt = f.sessions.stageAttachment(ADDRESS, 'note-4b8d.txt', txt).attachment
  assert.deepEqual({ ...stagedPng, attachmentId: 'id' }, {
    attachmentId: 'id', name: 'card-7a3f.png', kind: 'image', mediaType: 'image/png', size: 64, durationSeconds: null,
  })
  assert.equal(stagedVideo.kind, 'video')
  assert.equal(stagedVideo.mediaType, 'video/mp4')
  assert.equal(stagedVideo.durationSeconds, 1)
  assert.deepEqual({ ...stagedTxt, attachmentId: 'id' }, {
    attachmentId: 'id', name: 'note-4b8d.txt', kind: 'text', mediaType: 'text/plain', size: txt.length, durationSeconds: null,
  })
  assert.equal(f.sessions.stagedAttachments(ADDRESS).attachments.length, 3)
  assert.equal(JSON.stringify(f.sessions.stagedAttachments(ADDRESS)).includes(expectedTxt), false)
  const sent = await f.sessions.sendText(ADDRESS, {
    conversationRef: ref, clientRequestId: 'media-1', text: '请看三份附件',
    attachmentIds: [stagedPng.attachmentId, stagedVideo.attachmentId, stagedTxt.attachmentId],
  })
  assert.equal(sent.state, 'replied')
  assert.equal(sent.replyText, '已看到三份附件')
  const payload = f.calls.find(call => call.name === 'SendUserCascadeMessage')!.body
  assert.deepEqual(payload.items, [{ text: '请看三份附件' }])
  assert.equal(Object.hasOwn(payload, 'images'), false)
  assert.equal(Object.hasOwn(payload, 'attachment_ids'), false)
  assert.deepEqual(payload.cascadeConfig, { plannerConfig: { requestedModel: 'MODEL_X' } })
  const media = payload.media as Record<string, unknown>[]
  assert.equal(media.length, 3)
  assert.deepEqual(media.map(item => item.mimeType), ['image/png', 'video/mp4', 'text/plain'])
  assert.deepEqual(media.map(item => item.inlineData), [expectedPng, expectedVideo, expectedTxt])
  assert.deepEqual(media.map(item => item.displayName), ['card-7a3f.png', 'clip-9c2e.mp4', 'note-4b8d.txt'])
  assert.equal(media[0]!.durationSeconds, undefined)
  assert.equal(media[1]!.durationSeconds, 1)
  assert.equal(media[2]!.durationSeconds, undefined)
  assert.equal(JSON.stringify(payload).includes('base64,data:'), false)
  assert.ok(png.every(byte => byte === 0))
  assert.ok(video.every(byte => byte === 0))
  assert.ok(txt.every(byte => byte === 0))
  assert.equal(f.sessions.stagedAttachments(ADDRESS).attachments.length, 0)
  const duplicate = await f.sessions.sendText(ADDRESS, {
    conversationRef: ref, clientRequestId: 'media-1', text: '请看三份附件',
    attachmentIds: [stagedPng.attachmentId, stagedVideo.attachmentId, stagedTxt.attachmentId],
  })
  assert.equal(duplicate, sent)
  assert.equal(f.calls.filter(call => call.name === 'SendUserCascadeMessage').length, 1)

  const toDiscard = Buffer.from('discard me', 'utf8')
  const discardId = f.sessions.stageAttachment(ADDRESS, 'discard.txt', toDiscard).attachment.attachmentId
  assert.deepEqual(f.sessions.discardAttachment(ADDRESS, discardId), { discarded: true })
  assert.ok(toDiscard.every(byte => byte === 0))
  assert.deepEqual(f.sessions.discardAttachment(ADDRESS, discardId), { discarded: true })
  const offBytes = pngBytes()
  f.sessions.stageAttachment(ADDRESS, 'off.png', offBytes)
  f.links.change({ platform: 'agy', enabled: false, revision: 1 })
  await sleep(5)
  assert.ok(offBytes.every(byte => byte === 0))
  await assert.rejects(async () => f.sessions.stagedAttachments(ADDRESS), isCoreError('not_connected', 409))
})

test('attachments: staged JPEG and WebP are validated, sent as repeated media and zeroed on accepted send', async t => {
  let incoming = ''
  let status = 'CASCADE_RUN_STATUS_IDLE'
  let polls = 0
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: { annotations: { title: 'JPG/WebP 测试' }, status } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') { incoming = ((body.items as { text: string }[])[0]!).text; status = 'CASCADE_RUN_STATUS_RUNNING'; polls = 0; return json }
    if (name === 'GetCascadeTrajectorySteps') {
      polls++
      if (polls < 2) return { status: 200, body: {} }
      status = 'CASCADE_RUN_STATUS_IDLE'
      return { status: 200, body: { steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: incoming }] } },
        { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '已收到 JPG 和 WebP' } },
      ] } }
    }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const jpg = jpgBytes(48)
  const webp = webpBytes(52, 'WEBPVP8L')
  const expectedJpg = jpg.toString('base64')
  const expectedWebp = webp.toString('base64')
  const sJpg = f.sessions.stageAttachment(ADDRESS, 'screen.jpg', jpg).attachment
  const sWebp = f.sessions.stageAttachment(ADDRESS, 'clip.webp', webp).attachment
  const sent = await f.sessions.sendText(ADDRESS, {
    conversationRef: ref, clientRequestId: 'media-jpg-webp-1', text: '请看两张截图',
    attachmentIds: [sJpg.attachmentId, sWebp.attachmentId],
  })
  assert.equal(sent.state, 'replied')
  assert.equal(sent.replyText, '已收到 JPG 和 WebP')
  const payload = f.calls.find(call => call.name === 'SendUserCascadeMessage')!.body
  const media = payload.media as Record<string, unknown>[]
  assert.equal(media.length, 2)
  assert.deepEqual(media.map(item => item.mimeType), ['image/jpeg', 'image/webp'])
  assert.deepEqual(media.map(item => item.displayName), ['screen.jpg', 'clip.webp'])
  assert.deepEqual(media.map(item => item.inlineData), [expectedJpg, expectedWebp])
  assert.ok(jpg.every(byte => byte === 0))
  assert.ok(webp.every(byte => byte === 0))
  assert.equal(f.sessions.stagedAttachments(ADDRESS).attachments.length, 0)
})

test('attachment validation is fail-closed for unsupported formats, malformed bytes, limits, duration and staging capacity', async t => {
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: { annotations: { title: '附件边界' }, status: 'CASCADE_RUN_STATUS_IDLE' } } } }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const rejectStage = (name: string, bytes: Buffer, code: string, status: number) => {
    assert.throws(() => f.sessions.stageAttachment(ADDRESS, name, bytes), isCoreError(code, status))
    assert.ok(bytes.every(byte => byte === 0))
  }
  rejectStage('photo.jpg', pngBytes(), 'invalid_attachment', 400)
  rejectStage('photo.gif', pngBytes(), 'invalid_attachment', 400)
  rejectStage('bad.jpg', Buffer.from('ffd8ff00000000000000000000000000', 'hex'), 'invalid_attachment', 400)
  rejectStage('short.jpeg', Buffer.from('ffd8ff00ffd9', 'hex'), 'invalid_attachment', 400)
  rejectStage('bad-len.webp', (() => { const b = webpBytes(24); b.writeUInt32LE(99, 4); return b })(), 'invalid_attachment', 400)
  rejectStage('bad-tag.webp', webpBytes(24, 'WEBPVP9 '), 'invalid_attachment', 400)
  rejectStage('huge.jpg', jpgBytes(2 * 1024 * 1024 + 1), 'too_large', 413)
  rejectStage('huge.webp', webpBytes(2 * 1024 * 1024 + 1), 'too_large', 413)
  rejectStage('clip.webm', mp4Bytes(), 'invalid_attachment', 400)
  rejectStage('../escape.png', pngBytes(), 'invalid_attachment', 400)
  rejectStage('bad\nname.png', pngBytes(), 'invalid_attachment', 400)
  rejectStage('fake.png', Buffer.from('not a png'), 'invalid_attachment', 400)
  rejectStage('fake.mp4', Buffer.from('not an mp4'), 'invalid_attachment', 400)
  rejectStage('no-duration.mp4', (() => { const bytes = mp4Bytes(); bytes.fill(0, 28); return bytes })(), 'invalid_attachment', 400)
  rejectStage('too-long.mp4', mp4Bytes(16), 'too_large', 413)
  rejectStage('bad-utf8.txt', Buffer.from([0xff, 0xfe]), 'invalid_attachment', 400)
  rejectStage('has-nul.txt', Buffer.from('a\0b'), 'invalid_attachment', 400)
  rejectStage('huge.txt', Buffer.alloc(64 * 1024 + 1, 0x61), 'too_large', 413)
  rejectStage('huge.png', Buffer.concat([pngBytes(), Buffer.alloc(2 * 1024 * 1024)]), 'too_large', 413)
  rejectStage('huge.mp4', Buffer.concat([mp4Bytes(), Buffer.alloc(4 * 1024 * 1024)]), 'too_large', 413)

  const atLimit = Buffer.alloc(64 * 1024, 0x61)
  const held = f.sessions.stageAttachment(ADDRESS, 'limit.txt', atLimit).attachment
  assert.equal(held.size, 64 * 1024)
  const stagedJpg = f.sessions.stageAttachment(ADDRESS, 'shot.jpg', jpgBytes(40)).attachment
  assert.deepEqual({ name: stagedJpg.name, kind: stagedJpg.kind, mediaType: stagedJpg.mediaType, size: stagedJpg.size }, {
    name: 'shot.jpg', kind: 'image', mediaType: 'image/jpeg', size: 40,
  })
  const stagedJpeg = f.sessions.stageAttachment(ADDRESS, 'shot.JPEG', jpgBytes(44)).attachment
  assert.equal(stagedJpeg.mediaType, 'image/jpeg')
  const stagedWebp = f.sessions.stageAttachment(ADDRESS, 'shot.webp', webpBytes(48, 'WEBPVP8L')).attachment
  assert.deepEqual({ name: stagedWebp.name, kind: stagedWebp.kind, mediaType: stagedWebp.mediaType, size: stagedWebp.size }, {
    name: 'shot.webp', kind: 'image', mediaType: 'image/webp', size: 48,
  })
  for (const id of [stagedJpg.attachmentId, stagedJpeg.attachmentId, stagedWebp.attachmentId]) {
    f.sessions.discardAttachment(ADDRESS, id)
  }
  assert.equal(f.sessions.discardAttachment(ADDRESS, held.attachmentId).discarded, true)
  const videoAtLimit = mp4Bytes(15)
  assert.equal(f.sessions.stageAttachment(ADDRESS, 'fifteen.mp4', videoAtLimit).attachment.durationSeconds, 15)
  f.sessions.discardAttachment(ADDRESS, f.sessions.stagedAttachments(ADDRESS).attachments[0]!.attachmentId)

  const staged: string[] = []
  for (let i = 0; i < 16; i++) {
    const bytes = Buffer.from('file-' + i, 'utf8')
    staged.push(f.sessions.stageAttachment(ADDRESS, `part-${i}.txt`, bytes).attachment.attachmentId)
  }
  rejectStage('seventeen.txt', Buffer.from('one too many'), 'staging_full', 409)
  assert.equal(f.sessions.stagedAttachments(ADDRESS).attachments.length, 16)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  await assert.rejects(f.sessions.sendText(ADDRESS, {
    conversationRef: ref, clientRequestId: 'too-many', text: '五个附件', attachmentIds: staged.slice(0, 5),
  }), isCoreError('too_large', 413))
  await assert.rejects(f.sessions.sendText(ADDRESS, {
    conversationRef: ref, clientRequestId: 'missing-stage', text: '没上传', attachmentIds: ['not-staged'],
  }), isCoreError('attachment_missing', 404))
  for (const id of staged) f.sessions.discardAttachment(ADDRESS, id)
  assert.equal(f.calls.filter(call => call.name === 'SendUserCascadeMessage').length, 0)
})

test('attachments: sum of original bytes above maxMessageBytes is rejected before metadata or send; rejected upload bytes zeroed', async t => {
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: { annotations: { title: '总量' }, status: 'CASCADE_RUN_STATUS_IDLE' } } } }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const ids: string[] = []
  const bufs: Buffer[] = []
  for (let i = 0; i < 3; i++) {
    const bytes = mp4Bytes(1, 3 * 1024 * 1024 - mp4Bytes(1).length)
    assert.ok(bytes.length <= 4 * 1024 * 1024)
    bufs.push(bytes)
    ids.push(f.sessions.stageAttachment(ADDRESS, `large-${i}.mp4`, bytes).attachment.attachmentId)
  }
  assert.ok(bufs.reduce((total, bytes) => total + bytes.length, 0) > 8 * 1024 * 1024)
  await assert.rejects(f.sessions.sendText(ADDRESS, {
    conversationRef: ref, clientRequestId: 'too-heavy', text: '三份视频', attachmentIds: ids,
  }), isCoreError('too_large', 413))
  assert.equal(f.calls.filter(call => call.name === 'GetConversationMetadata' || call.name === 'SendUserCascadeMessage').length, 0)
  for (const id of ids) f.sessions.discardAttachment(ADDRESS, id)
  assert.ok(bufs.every(bytes => bytes.every(byte => byte === 0)))
})

test('policy: read reports unmanaged actual values, write sets canonical Request Review with merge, survives reconnect, detects user edits, and restores only explicitly', async t => {
  const annotations: Record<string, Record<string, unknown>> = {
    [ID1]: { title: '受管测试', permissionPreset: 'AGENT_PERMISSION_PRESET_DEFAULT', custom: 'keep-me' },
    [ID2]: { title: 'Auto 测试', permissionPreset: 'AGENT_PERMISSION_PRESET_AUTO' },
    [ID3]: { title: '无档位注解' },
    [ID4]: { title: '未知档位', permissionPreset: 'AGENT_PERMISSION_PRESET_VETTED' },
  }
  const updates: Body[] = []
  let ignoreWrites = false
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries:
      Object.fromEntries(Object.entries(annotations).map(([id, annotation], index) => [id, {
        annotations: { ...annotation }, status: 'CASCADE_RUN_STATUS_IDLE',
        lastModifiedTime: '2026-12-18T17:0' + (9 - index) + ':00Z',
      }])),
    } }
    if (name === 'UpdateConversationAnnotations') {
      updates.push(body)
      const id = body.cascadeId as string
      if (annotations[id] && !ignoreWrites) annotations[id] = { ...annotations[id], ...(body.annotations as Body) }
      return json
    }
    return { status: 404, body: json.body }
  })
  const FIXED = '_looser'
  const statusOf = async (s: SurfaceSessions, title: string) => {
    const listed = await s.listConversations(ADDRESS)
    const ref = listed.conversations.find(row => row.title === title)!.conversationRef
    const entry = (await s.listPermissions(ADDRESS)).permissions.find(row => row.conversationRef === ref)!
    assert.ok(entry)
    return { ref, ...entry.status }
  }
  await turnOn(f.links)
  const initial = await f.sessions.listPermissions(ADDRESS)
  assert.equal(initial.permissions.length, 4)
  const dflt = await statusOf(f.sessions, '受管测试')
  assert.deepEqual(dflt, {
    ref: dflt.ref, state: 'unknown', expected: null, actual: 'AGENT_PERMISSION_PRESET_DEFAULT',
    expectedLabel: null, actualLabel: 'Request Review', platformLooser: true,
    warning: 'permission.unmanaged_looser',
  })
  const auto = await statusOf(f.sessions, 'Auto 测试')
  assert.equal(auto.state, 'unknown')
  assert.equal(auto.expected, null)
  assert.equal(auto.actualLabel, 'Auto')
  assert.equal(auto.platformLooser, true)
  const missing = await statusOf(f.sessions, '无档位注解')
  assert.equal(missing.actual, null)
  assert.equal(missing.actualLabel, null)
  assert.equal(missing.platformLooser, null)
  assert.equal(missing.warning!.includes(FIXED), false)
  const unknownEnum = await statusOf(f.sessions, '未知档位')
  assert.equal(unknownEnum.actual, 'AGENT_PERMISSION_PRESET_VETTED')
  assert.equal(unknownEnum.actualLabel, null)
  assert.equal(unknownEnum.platformLooser, null)

  await assert.rejects(f.sessions.writePermission(ADDRESS, { conversationRef: dflt.ref, preset: 'turbo' as 'request_review' }), isCoreError('invalid_input', 400))
  const wrote = await f.sessions.writePermission(ADDRESS, { conversationRef: dflt.ref, preset: 'request_review' })
  assert.equal(wrote.permission.conversationRef, dflt.ref)
  assert.deepEqual({ ...wrote.permission.status }, {
    state: 'managed', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: 'AGENT_PERMISSION_PRESET_DEFAULT',
    expectedLabel: 'Request Review', actualLabel: 'Request Review', platformLooser: true,
    warning: 'permission.managed_looser',
  })
  assert.equal(updates.length, 1)
  assert.deepEqual(updates[0], {
    cascadeId: ID1, annotations: { permissionPreset: 'AGENT_PERMISSION_PRESET_DEFAULT' }, mergeAnnotations: true,
  })
  assert.equal(annotations[ID1]!.custom, 'keep-me')
  assert.equal(annotations[ID1]!.title, '受管测试')
  assert.equal(annotations[ID2]!.permissionPreset, 'AGENT_PERMISSION_PRESET_AUTO')

  f.links.change({ platform: 'agy', enabled: false, revision: 1 })
  await assert.rejects(f.sessions.listPermissions(ADDRESS), isCoreError('not_connected', 409))
  await turnOn(f.links, 2)
  const afterReconnect = await statusOf(f.sessions, '受管测试')
  assert.equal(afterReconnect.state, 'managed')
  assert.equal(afterReconnect.expected, 'AGENT_PERMISSION_PRESET_DEFAULT')

  // The user changes the native dialog preset outside core. A read must expose, not overwrite, it.
  annotations[ID1] = { ...annotations[ID1], permissionPreset: 'AGENT_PERMISSION_PRESET_AUTO' }
  const changed = await statusOf(f.sessions, '受管测试')
  assert.equal(changed.state, 'changed_by_user')
  assert.equal(changed.expected, 'AGENT_PERMISSION_PRESET_DEFAULT')
  assert.equal(changed.actual, 'AGENT_PERMISSION_PRESET_AUTO')
  assert.equal(changed.expectedLabel, 'Request Review')
  assert.equal(changed.actualLabel, 'Auto')
  assert.equal(changed.platformLooser, true)
  assert.equal(changed.warning, 'permission.changed_looser')
  assert.equal(updates.length, 1)
  assert.equal(annotations[ID1]!.permissionPreset, 'AGENT_PERMISSION_PRESET_AUTO')

  annotations[ID1] = { ...annotations[ID1] }; delete annotations[ID1]!.permissionPreset
  const cleared = await statusOf(f.sessions, '受管测试')
  assert.equal(cleared.state, 'changed_by_user')
  assert.equal(cleared.actual, null)
  assert.equal(cleared.actualLabel, null)
  assert.equal(cleared.platformLooser, null)
  assert.equal(cleared.warning, 'permission.changed_missing')
  assert.equal(updates.length, 1)

  // Customization item 7: silent suppresses the reminder without writing; restore writes the canonical preset once.
  f.sessions.setPermissionDriftPolicyResolver(() => 'silent')
  const hushed = await statusOf(f.sessions, '受管测试')
  assert.equal(hushed.state, 'changed_by_user'); assert.equal(hushed.actual, null); assert.equal(hushed.warning, null)
  assert.equal(updates.length, 1, 'silent never rewrites the platform')
  f.sessions.setPermissionDriftPolicyResolver(() => 'restore')
  const autoRestored = await statusOf(f.sessions, '受管测试')
  assert.equal(autoRestored.state, 'managed'); assert.equal(autoRestored.actual, 'AGENT_PERMISSION_PRESET_DEFAULT'); assert.equal(autoRestored.warning!.includes('permission.managed_looser'), true)
  assert.equal(updates.length, 2, 'restore performs one verified write'); assert.equal(annotations[ID1]!.permissionPreset, 'AGENT_PERMISSION_PRESET_DEFAULT')
  await statusOf(f.sessions, '受管测试'); assert.equal(updates.length, 2, 'managed conversation is not rewritten')
  f.sessions.setPermissionDriftPolicyResolver(null)

  // Explicit restore is the only path that writes again.
  const restored = await f.sessions.writePermission(ADDRESS, { conversationRef: afterReconnect.ref, preset: 'request_review' })
  assert.equal(restored.permission.status.state, 'managed')
  assert.equal(restored.permission.status.actual, 'AGENT_PERMISSION_PRESET_DEFAULT')
  assert.equal(updates.length, 3)
  assert.equal(updates[2]!.mergeAnnotations, true)

  // A native 2xx that never reads back as the written value must not create a baseline or rewrite.
  ignoreWrites = true
  const autoRef = (await statusOf(f.sessions, 'Auto 测试')).ref
  await assert.rejects(f.sessions.writePermission(ADDRESS, { conversationRef: autoRef, preset: 'request_review' }), isCoreError('control_failed', 502))
  assert.equal(updates.length, 4)
  const stillUnknown = await statusOf(f.sessions, 'Auto 测试')
  assert.equal(stillUnknown.state, 'unknown')
  assert.equal(stillUnknown.expected, null)
  assert.equal(stillUnknown.actual, 'AGENT_PERMISSION_PRESET_AUTO')
})

for (const answer of ['allow', 'deny'] as const) {
  test('approval card: wait is observed once, answer ' + answer + ' revalidates and sends Handle exactly once with ONCE scope', async t => {
    let waiting: Body | null = null
    let finalReply: string | null = null
    const handled: Body[] = []
    const f = await fixture(t, (name, body) => {
      if (name === 'GetUserStatus') return userStatus()
      if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: {
        annotations: { title: '审批测试' }, status: waiting ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
        ...(waiting ? { waitingSteps: [{ step: waiting, stepIndex: WAIT_INDEX }] } : {}),
      } } } }
      if (name === 'GetConversationMetadata') return { status: 200, body: { metadata: {} } }
      if (name === 'SendUserCascadeMessage') { waiting = approvalStep(); return json }
      if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '触发审批' }] } },
        plannerStep('准备执行命令'),
        ...(waiting ? [waiting] : []),
        ...(finalReply ? [plannerStep(finalReply)] : []),
      ] } }
      if (name === 'HandleCascadeUserInteraction') {
        handled.push(body)
        waiting = null
        // Real 2.42 behavior: after an explicit deny the model still replies normally ("没运行"),
        // it does not emit ERROR_MESSAGE. Error steps remain covered by the separate outcome test.
        finalReply = (body.interaction as { permission: { allow: boolean } }).permission.allow ? '命令已完成。' : '没运行'
        return json
      }
      return { status: 404, body: json.body }
    })
    await turnOn(f.links)
    const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
    const pending = f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'approval-' + answer, text: '触发审批' })
    const card = await eventually(() => f.sessions.listApprovals(ADDRESS).approvals[0], 'desktop approval card')
    assert.equal(card.kind, 'approval')
    assert.equal(card.reason, 'permission_requested')
    assert.equal(card.platform, 'agy')
    assert.equal(card.surface, 'desktop')
    assert.equal(card.tool, 'run_command')
    assert.equal(card.title, 'Run command outside the sandbox')
    assert.equal(card.detail, 'execute: ' + WAIT_TARGET + ' · Run a terminal command')
    assert.equal(card.note, 'Shell: bash')
    assert.deepEqual(card.actions, { allow: true, deny: true })
    assert.equal(card.scope, 'once')
    assert.equal(card.space_id, 'desktop-surface')
    assert.equal(card.member_id, 'desktop-surface')
    assert.equal(card.conversationRef, ref)
    assert.equal(card.clientRequestId, 'approval-' + answer)
    assert.equal(card.item_id.includes(TRAJECTORY), false)
    const cardJson = JSON.stringify(card)
    for (const nativeDetail of [TRAJECTORY, ID1, 'synthetic-call-id', 'sourceTrajectoryStepInfo', 'stepIndex', 'thinkingSignature', 'suggestedPersistPattern']) {
      assert.equal(cardJson.includes(nativeDetail), false, 'card leaked native field ' + nativeDetail)
    }
    await sleep(20)
    assert.equal(f.sessions.listApprovals(ADDRESS).approvals[0]!.item_id, card.item_id)
    const answered = await f.sessions.answerApproval(ADDRESS, { itemId: card.item_id, answer })
    assert.deepEqual(answered, { approval: { itemId: card.item_id, answer, state: 'answered', reason: null } })
    const result = await pending
    assert.equal(result.state, 'replied')
    assert.equal(result.replyText, answer === 'allow' ? '命令已完成。' : '没运行')
    assert.equal(result.reason, null)
    assert.equal(handled.length, 1)
    assert.deepEqual(handled[0], {
      cascadeId: ID1,
      interaction: { trajectoryId: TRAJECTORY, stepIndex: WAIT_INDEX, permission: { allow: answer === 'allow', scope: 'PERMISSION_SCOPE_ONCE' } },
    })
    const second = await f.sessions.answerApproval(ADDRESS, { itemId: card.item_id, answer })
    assert.equal(second.approval.state, 'not_pending')
    assert.equal(handled.length, 1)
    assert.equal(f.sessions.listApprovals(ADDRESS).approvals.length, 0)
  })
}

test('approval: native window resolving the wait removes the card and no Handle is sent; offline card cannot be answered', async t => {
  let waiting: Body | null = null
  let externalClear = false
  let finalReply: string | null = null
  let handleCalls = 0
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: {
      annotations: { title: '外部批准测试' }, status: waiting ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      ...(waiting ? { waitingSteps: [{ step: waiting, stepIndex: WAIT_INDEX }] } : {}),
    } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') { externalClear = false; finalReply = null; waiting = approvalStep(); return json }
    if (name === 'GetCascadeTrajectorySteps') {
      if (externalClear && waiting) { waiting = null; finalReply = '已在原窗口批准并完成。' }
      return { status: 200, body: { steps: [
        { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '外部批准' }] } },
        ...(waiting ? [waiting] : []),
        ...(finalReply ? [plannerStep(finalReply)] : []),
      ] } }
    }
    if (name === 'HandleCascadeUserInteraction') { handleCalls++; return json }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const pending = f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'external-clear', text: '外部批准' })
  const card = await eventually(() => f.sessions.listApprovals(ADDRESS).approvals[0], 'external approval card')
  externalClear = true
  const result = await pending
  assert.equal(result.state, 'replied')
  assert.equal(result.replyText, '已在原窗口批准并完成。')
  assert.equal(handleCalls, 0)
  assert.equal(f.sessions.listApprovals(ADDRESS).approvals.length, 0)
  const late = await f.sessions.answerApproval(ADDRESS, { itemId: card.item_id, answer: 'allow' })
  assert.equal(late.approval.state, 'not_pending')
  assert.equal(handleCalls, 0)

  // A second turn is left pending until the switch is turned off.
  const next = f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'off-with-approval', text: '外部批准' })
  const secondCard = await eventually(() => f.sessions.listApprovals(ADDRESS).approvals[0], 'second approval card')
  assert.equal(secondCard.clientRequestId, 'off-with-approval')
  f.links.change({ platform: 'agy', enabled: false, revision: 1 })
  const lost = await next
  assert.equal(lost.state, 'unknown_outcome')
  assert.equal(lost.reason, 'connection_lost')
  await assert.rejects(async () => f.sessions.listApprovals(ADDRESS), isCoreError('not_connected', 409))
  await assert.rejects(f.sessions.answerApproval(ADDRESS, { itemId: secondCard.item_id, answer: 'allow' }), isCoreError('not_connected', 409))
  assert.equal(handleCalls, 0)
})

test('approval revalidation: changed request is not answered and a fresh poll mints a new card only for the new request', async t => {
  let waiting: Body | null = null
  let handleCalls = 0
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: {
      annotations: { title: '变更测试' }, status: waiting ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      ...(waiting ? { waitingSteps: [{ step: waiting, stepIndex: WAIT_INDEX }] } : {}),
    } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') { waiting = approvalStep(); return json }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '变更审批请求' }] } },
      ...(waiting ? [waiting] : []),
    ] } }
    if (name === 'HandleCascadeUserInteraction') { handleCalls++; return json }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const sessions = new SurfaceSessions(f.runtime, join(f.root, 'slow-approval'), { pollMs: 300, waitMs: 5000 })
  const ref = (await sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const pending = sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'changed-1', text: '变更审批请求' })
  const card = await eventually(() => sessions.listApprovals(ADDRESS).approvals[0], 'initial approval card')
  waiting = approvalStep('printf different-request > second-file.txt')
  const stale = await sessions.answerApproval(ADDRESS, { itemId: card.item_id, answer: 'allow' })
  assert.deepEqual(stale, { approval: { itemId: card.item_id, answer: 'allow', state: 'not_pending', reason: 'changed' } })
  assert.equal(handleCalls, 0)
  const replacement = await eventually(() => {
    const current = sessions.listApprovals(ADDRESS).approvals[0]
    return current && current.item_id !== card.item_id ? current : null
  }, 'new card for changed request')
  assert.match(replacement.detail, /second-file\.txt/)
  f.links.change({ platform: 'agy', enabled: false, revision: 1 })
  const lost = await pending
  assert.equal(lost.state, 'unknown_outcome')
  assert.equal(lost.reason, 'connection_lost')
  assert.equal(handleCalls, 0)
})

test('approval safety: invalid waiting shapes publish no card; sensitive detail is read-only; waiting timeout clears the card', async t => {
  let target = 'curl -H "Authorization: Bearer top-secret-value" http://127.0.0.1/'
  let unsafeWaiting = true
  let armed = false
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: {
      annotations: { title: '审批安全' }, status: armed && unsafeWaiting ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      ...(armed && unsafeWaiting ? { waitingSteps: [{ step: approvalStep(target), stepIndex: WAIT_INDEX }] } : {}),
    } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') { armed = true; return json }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '敏感详情' }] } },
      ...(unsafeWaiting ? [approvalStep(target)] : []),
    ] } }
    if (name === 'HandleCascadeUserInteraction') assert.fail('must not answer')
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const pending = f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'unsafe-1', text: '敏感详情' })
  const card = await eventually(() => f.sessions.listApprovals(ADDRESS).approvals[0], 'read-only approval card')
  assert.deepEqual(card.actions, { allow: false, deny: false })
  assert.equal(card.detail, 'approval.check_in_antigravity · Run a terminal command')
  assert.equal(JSON.stringify(card).includes('top-secret-value'), false)
  const refused = await f.sessions.answerApproval(ADDRESS, { itemId: card.item_id, answer: 'allow' })
  assert.deepEqual(refused, { approval: { itemId: card.item_id, answer: 'allow', state: 'not_pending', reason: 'not_answerable' } })
  assert.equal(f.sessions.listApprovals(ADDRESS).approvals.length, 0)
  f.links.change({ platform: 'agy', enabled: false, revision: 1 })
  assert.equal((await pending).state, 'unknown_outcome')
})

test('approval: malformed wait publishes no card; a valid wait lasts as long as the platform waits, then retires its card and cannot be answered later', async t => {
  let mode: 'invalid' | 'valid' | 'gone' = 'invalid'
  let sends = 0
  let armed = false
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') {
      const waitingSteps = armed && mode === 'valid'
        ? [{ step: approvalStep(), stepIndex: WAIT_INDEX }]
        : armed && mode === 'invalid' && sends > 0 ? [{ stepIndex: 1 }] : []
      return { status: 200, body: { trajectorySummaries: { [ID1]: {
        annotations: { title: '超时审批' }, status: armed && mode !== 'gone' && sends > 0 ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', waitingSteps,
      } } } }
    }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') {
      sends++
      mode = sends === 1 ? 'invalid' : 'valid'
      armed = true
      return json
    }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: sends === 1 ? '形状不完整' : '等待到超时' }] } },
      mode === 'valid'
        ? approvalStep()
        : { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: mode === 'gone' ? 'CORTEX_STEP_STATUS_DONE' : 'CORTEX_STEP_STATUS_WAITING' },
    ] } }
    if (name === 'HandleCascadeUserInteraction') assert.fail('no card was answerable')
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const sessions = new SurfaceSessions(f.runtime, join(f.root, 'short-approval'), { pollMs: 3, waitMs: 25 })
  const ref = (await sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const malformed = await sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'bad-shape', text: '形状不完整' })
  assert.equal(malformed.state, 'unknown_outcome')
  assert.equal(malformed.reason, 'waiting_permission')
  assert.equal(sessions.listApprovals(ADDRESS).approvals.length, 0)
  armed = false
  const pending = sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'wait-timeout', text: '等待到超时' })
  const card = await eventually(() => sessions.listApprovals(ADDRESS).approvals[0], 'long approval card')
  await sleep(120)
  assert.equal(sessions.listApprovals(ADDRESS).approvals[0]?.item_id, card.item_id, 'taking time to answer loses nothing')
  mode = 'gone'
  const result = await pending
  assert.equal(result.state, 'unknown_outcome')
  assert.equal(result.reason, 'timeout')
  assert.equal(sessions.listApprovals(ADDRESS).approvals.length, 0)
  const late = await sessions.answerApproval(ADDRESS, { itemId: card.item_id, answer: 'allow' })
  assert.equal(late.approval.state, 'not_pending')
})

test('approval recovers when metadata watermark is ahead and exact-offset live steps omit the USER_INPUT at the boundary', async t => {
  let accepted = false
  let answered = false
  const prompt = '边界归属测试'
  const input = { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: prompt }] } }
  const waitingStep = approvalStep()
  const filler = (index: number): Body => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', metadata: { sourceTrajectoryStepInfo: { stepIndex: index } }, plannerResponse: { response: '' } })
  // Positions 4..22 inclusive: old empty planner fillers, USER_INPUT at 20, planner at 21, WAITING at 22.
  const wideWindow: Body[] = Array.from({ length: 19 }, (_, index) => {
    const position = 4 + index
    if (position === 20) return { ...input, metadata: { sourceTrajectoryStepInfo: { stepIndex: 20 } } }
    if (position === 21) return { ...filler(21), plannerResponse: { response: '准备执行' } }
    if (position === 22) return waitingStep
    return filler(position)
  })
  const requests: number[] = []
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: {
      annotations: { title: '边界归属' }, status: answered ? 'CASCADE_RUN_STATUS_IDLE' : accepted ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
      stepCount: accepted ? 23 : 20,
      ...(accepted && !answered ? { waitingSteps: [{ step: waitingStep, stepIndex: WAIT_INDEX }] } : {}),
    } } } }
    // Deliberately ahead of the summary's real step count: the send loop must not use 23 as watermark.
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 23 } }
    if (name === 'SendUserCascadeMessage') { accepted = true; return json }
    if (name === 'GetCascadeTrajectorySteps') {
      const offset = body.stepOffset as number
      requests.push(offset)
      if (offset === 4) return { status: 200, body: { steps: wideWindow } }
      if (offset === 20) {
        if (!accepted) return { status: 200, body: {} }
        // While waiting, the live exact-offset read transiently returns only the WAITING step.
        if (!answered) return { status: 200, body: { steps: [waitingStep] } }
        return { status: 200, body: { steps: [input, plannerStep('执行完成。')] } }
      }
      return { status: 200, body: {} }
    }
    if (name === 'HandleCascadeUserInteraction') { answered = true; return json }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const pending = f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'boundary-1', text: prompt })
  const card = await eventually(() => f.sessions.listApprovals(ADDRESS).approvals[0], 'fallback-window approval card')
  assert.equal(requests.includes(20), true)
  assert.equal(requests.includes(4), true)
  const answeredResult = await f.sessions.answerApproval(ADDRESS, { itemId: card.item_id, answer: 'allow' })
  assert.equal(answeredResult.approval.state, 'answered')
  const result = await pending
  assert.equal(result.state, 'replied')
  assert.equal(result.replyText, '执行完成。')
})

test('long work is waited for as long as it runs, and its answer is taken', async t => {
  let incoming = ''
  let working = false
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: {
      annotations: { title: '合成对话' }, status: working ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
    } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') { incoming = ((body.items as { text: string }[])[0]!).text; working = true; return json }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: !incoming ? [] : [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: incoming }] } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: working ? '还在做' : '做完了' } },
    ] } }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const sessions = new SurfaceSessions(f.runtime, join(f.root, 'long-work'), { pollMs: 3, waitMs: 25 })
  const ref = (await sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const sending = sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'long-1', text: '一件长活' })
  let over = false
  void sending.then(() => { over = true })
  await sleep(200)
  assert.equal(over, false)
  working = false
  const result = await sending
  assert.deepEqual([result.state, result.replyText], ['replied', '做完了'])
})

for (const scenario of ['timeout', 'mixed', 'waiting', 'error'] as const) {
  test('send outcome is honest when awaited turn is ' + scenario, async t => {
    let incoming = ''
    let polls = 0
    const f = await fixture(t, (name, body) => {
      if (name === 'GetUserStatus') return userStatus()
      if (name === 'GetAllCascadeTrajectories') {
        const waiting = scenario === 'waiting' && polls > 0
        return { status: 200, body: { trajectorySummaries: { [ID1]: {
          annotations: { title: '合成对话' }, status: waiting ? 'CASCADE_RUN_STATUS_RUNNING' : ['error', 'timeout'].includes(scenario) ? 'CASCADE_RUN_STATUS_IDLE' : incoming ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE',
          ...(waiting ? { waitingSteps: [{ stepIndex: 1 }] } : {}),
        } } } }
      }
      if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
      if (name === 'SendUserCascadeMessage') { incoming = ((body.items as { text: string }[])[0]!).text; return json }
      if (name === 'GetCascadeTrajectorySteps') {
        polls++
        const input = { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: incoming }] } }
        const reply = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: '不该发布的回答' } }
        if (!incoming) return { status: 200, body: { steps: [] } }
        if (scenario === 'mixed') return { status: 200, body: { steps: [input, { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '用户后来插话' }] } }, reply] } }
        if (scenario === 'waiting') return { status: 200, body: { steps: [input, { type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING' }] } }
        if (scenario === 'error') return { status: 200, body: { steps: [input, { type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE', errorMessage: { message: 'synthetic terminal error' } }] } }
        return { status: 200, body: { steps: [input] } }
      }
      return { status: 404, body: json.body }
    })
    await turnOn(f.links)
    // Keep the timeout case short; the other cases finish early on their terminal classification.
    const sessions = new SurfaceSessions(f.runtime, join(f.root, 'owned'), { pollMs: 3, waitMs: 25 })
    const ref = (await sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
    const result = await sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'outcome-' + scenario, text: '一次发送' })
    const expected = scenario === 'timeout' ? ['unknown_outcome', 'timeout']
      : scenario === 'mixed' ? ['withheld', 'mixed_user_input']
        : scenario === 'waiting' ? ['unknown_outcome', 'waiting_permission'] : ['failed', 'error_step']
    assert.equal(result.state, expected[0])
    assert.equal(result.reason, expected[1])
    assert.equal(result.replyText, null)
    assert.equal(f.calls.filter(call => call.name === 'SendUserCascadeMessage').length, 1)
  })
}

test('closing the switch during an accepted send resolves unknown_outcome and never sends twice', async t => {
  let sends = 0
  let accepted = false
  let incoming = ''
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: { annotations: { title: '合成对话' }, status: accepted ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE', stepCount: 0 } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') { sends++; accepted = true; incoming = ((body.items as { text: string }[])[0]!).text; return json }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: incoming }] } }] } }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const sessions = new SurfaceSessions(f.runtime, join(f.root, 'owned'), { pollMs: 20, waitMs: 3000 })
  const ref = (await sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const pending = sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'drop-1', text: '断开测试' })
  for (let i = 0; i < 100 && sends === 0; i++) await sleep(3)
  assert.equal(sends, 1)
  f.links.change({ platform: 'agy', enabled: false, revision: 1 })
  const result = await pending
  assert.equal(result.state, 'unknown_outcome')
  assert.equal(result.reason, 'connection_lost')
  assert.equal(result.replyText, null)
  assert.equal(sends, 1)
})

test('shell HTTP routes expose list/create/rename/send through the real running generation and fail closed when off', async t => {
  let created = false
  let renamed = false
  let incoming = ''
  let status = 'CASCADE_RUN_STATUS_IDLE'
  let lastSend: Body | null = null
  let permissionPreset: string | null = null
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: {
      [ID1]: { annotations: { title: renamed ? '改后' : '原对话', ...(permissionPreset ? { permissionPreset } : {}) }, status, stepCount: 0 },
      ...(created ? { [ID5]: { annotations: { title: '建的对话' }, status: 'CASCADE_RUN_STATUS_IDLE' } } : {}),
    } } }
    if (name === 'StartCascade') { created = true; return { status: 200, body: { cascadeId: ID5 } } }
    if (name === 'UpdateConversationAnnotations') {
      const ann = body.annotations as Body
      if (typeof ann.title === 'string') renamed = true
      if (typeof ann.permissionPreset === 'string') permissionPreset = ann.permissionPreset
      return json
    }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') { lastSend = body; incoming = ((body.items as { text: string }[])[0]!).text; status = 'CASCADE_RUN_STATUS_IDLE'; return json }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: incoming ? [
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: incoming }] } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'HTTP 答复' } },
    ] : [] } }
    return { status: 404, body: json.body }
  })
  const dataDir = join(f.root, 'host-data')
  mkdirSync(dataDir)
  const host = await openHost({ data_dir: dataDir }, {
    desktopService: f.runtime.service, desktopRuntime: f.runtime,
    waitDesktopLink: true, surfaceTiming: { pollMs: 5, waitMs: 100 },
  })
  const call = async (path: string, write: boolean, body?: unknown) => {
    const res = await fetch(`http://127.0.0.1:${host.keys.port}/api/v2${path}`, {
      method: write ? 'POST' : 'GET',
      headers: {
        authorization: 'Bearer ' + (write ? host.keys.write_token : host.keys.read_token),
        'X-Pivoom-Instance': host.keys.instance_id, 'content-type': 'application/json',
      },
      ...(write ? { body: JSON.stringify(body ?? {}) } : {}), signal: AbortSignal.timeout(5000),
    })
    return { status: res.status, body: await res.json() as Record<string, unknown> }
  }
  try {
    const base = '/surfaces/agy/desktop/conversations'
    const on = await host.command({ type: 'desktop.link', instance_id: host.keys.instance_id, platform: 'agy', enabled: true, revision: 0 })
    assert.equal(on.status, 'connected')
    let listed = await call(base, false)
    assert.equal(listed.status, 200)
    const before = (listed.body as unknown as CoreConversationList).conversations
    assert.equal(before.length, 1)
    assert.equal(before[0]!.title, '原对话')
    assert.equal(JSON.stringify(listed.body).includes(ID1), false)

    const made = await call(base, true, {})
    assert.equal(made.status, 201)
    assert.equal((made.body.conversation as { title: string }).title, '建的对话')
    listed = await call(base, false)
    assert.equal((listed.body as unknown as CoreConversationList).conversations.length, 2)

    const rename = await call(`${base}/${before[0]!.conversationRef}/rename`, true, { title: '改后' })
    assert.equal(rename.status, 200)
    assert.equal((rename.body.conversation as { title: string }).title, '改后')
    const sent = await call(`${base}/${before[0]!.conversationRef}/messages`, true, { clientRequestId: 'http-1', text: '你好 HTTP' })
    assert.equal(sent.status, 200)
    const result = sent.body as unknown as CoreSendResult
    assert.equal(result.state, 'replied')
    assert.equal(result.replyText, 'HTTP 答复')
    assert.deepEqual(result.clientRequestId, 'http-1')
    assert.equal(f.calls.filter(entry => entry.name === 'SendUserCascadeMessage').length, 1)
    const noApprovals = await call('/surfaces/agy/desktop/approvals', false)
    assert.equal(noApprovals.status, 200)
    assert.deepEqual(noApprovals.body.approvals, [])
    const staleAnswer = await call('/surfaces/agy/desktop/approvals/not-a-pending-item/answer', true, { answer: 'allow' })
    assert.equal(staleAnswer.status, 200)
    assert.deepEqual(staleAnswer.body.approval, {
      itemId: 'not-a-pending-item', answer: 'allow', state: 'not_pending', reason: 'resolved_elsewhere',
    })
    let perms = await call('/surfaces/agy/desktop/permissions', false)
    assert.equal(perms.status, 200)
    const beforePermission = (perms.body.permissions as { conversationRef: string; status: Record<string, unknown> }[])
      .find(entry => entry.conversationRef === before[0]!.conversationRef)!
    assert.equal(beforePermission.status.state, 'unknown')
    assert.equal(beforePermission.status.expected, null)
    const wrotePermission = await call(`${base}/${before[0]!.conversationRef}/permission`, true, { preset: 'request_review' })
    assert.equal(wrotePermission.status, 200)
    assert.equal((wrotePermission.body.permission as { status: Record<string, unknown> }).status.state, 'managed')
    assert.equal((wrotePermission.body.permission as { status: Record<string, unknown> }).status.expected, 'AGENT_PERMISSION_PRESET_DEFAULT')
    perms = await call('/surfaces/agy/desktop/permissions', false)
    assert.equal((perms.body.permissions as { conversationRef: string; status: Record<string, unknown> }[])
      .find(entry => entry.conversationRef === before[0]!.conversationRef)!.status.state, 'managed')

    const note = Buffer.from('S0_FILE_TOKEN_5826', 'utf8')
    const uploadedRes = await fetch(`http://127.0.0.1:${host.keys.port}/api/v2/surfaces/agy/desktop/attachments`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + host.keys.write_token, 'X-Pivoom-Instance': host.keys.instance_id,
        'content-type': 'application/octet-stream', 'x-surface-attachment-name': encodeURIComponent('note-4b8d.txt'),
      },
      body: note, signal: AbortSignal.timeout(5000),
    })
    assert.equal(uploadedRes.status, 201)
    const uploaded = await uploadedRes.json() as { attachment: { attachmentId: string; kind: string; size: number } }
    assert.equal(uploaded.attachment.kind, 'text')
    assert.equal(uploaded.attachment.size, note.length)
    let staged = await call('/surfaces/agy/desktop/attachments', false)
    assert.equal(staged.status, 200)
    assert.equal((staged.body.attachments as unknown[]).length, 1)
    const withMedia = await call(`${base}/${before[0]!.conversationRef}/messages`, true, {
      clientRequestId: 'http-attach-1', text: '带附件 HTTP', attachmentIds: [uploaded.attachment.attachmentId],
    })
    assert.equal(withMedia.status, 200)
    assert.equal((withMedia.body as unknown as CoreSendResult).state, 'replied')
    const media = lastSend!.media as Record<string, unknown>[]
    assert.equal(media.length, 1)
    assert.equal(media[0]!.mimeType, 'text/plain')
    assert.equal(media[0]!.displayName, 'note-4b8d.txt')
    assert.equal(media[0]!.inlineData, note.toString('base64'))
    assert.equal(Object.hasOwn(lastSend!, 'images'), false)
    staged = await call('/surfaces/agy/desktop/attachments', false)
    assert.equal((staged.body.attachments as unknown[]).length, 0)

    const unsupported = await call('/surfaces/codex/desktop/conversations', false)
    assert.equal(unsupported.status, 409)
    assert.equal(unsupported.body.error, 'unsupported_platform')
    const unknown = await call(`${base}/not-a-real-ref/messages`, true, { clientRequestId: 'http-2', text: '你好' })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.error, 'not_found')
    await host.command({ type: 'desktop.link', instance_id: host.keys.instance_id, platform: 'agy', enabled: false, revision: 1 })
    const off = await call(base, false)
    assert.equal(off.status, 409)
    assert.equal(off.body.error, 'not_connected')
  } finally { await host.close() }
})

test('step 6: a bound desktop conversation is dispatched as a room member; full auto-allows, observe auto-rejects, limited asks in the same card list', {skip:'superseded by 6A: desktop conversations are pool carriers selected by members'}, async t => {
  let incoming=''
  let waiting:Body|null=null
  let finalReply=''
  let summaryLagUntil=0
  const handled:Body[]=[]
  const notices:Record<string,any>[]=[]
  const f=await fixture(t,(name,body)=>{
    if(name==='GetUserStatus') return userStatus()
    if(name==='GetAllCascadeTrajectories') return { status:200, body:{ trajectorySummaries:{ [ID1]:{
      annotations:{ title:'桌面成员测试对话', permissionPreset:'AGENT_PERMISSION_PRESET_DEFAULT' }, status:waiting?'CASCADE_RUN_STATUS_RUNNING':'CASCADE_RUN_STATUS_IDLE', stepCount:incoming?3:0,
      ...(waiting&&Date.now()>=summaryLagUntil?{ waitingSteps:[{ step:waiting, stepIndex:WAIT_INDEX }] }:{}),
    } } } }
    if(name==='GetConversationMetadata') return { status:200, body:{ numSteps:0 } }
    if(name==='SendUserCascadeMessage') {
      incoming=((body.items as {text:string}[])[0]!).text
      waiting=approvalStep()
      // Reproduce native summary lag: the step is already WAITING before GetAll exposes waitingSteps.
      summaryLagUntil=Date.now()+40
      return json
    }
    if(name==='GetCascadeTrajectorySteps') {
      if(!incoming) return { status:200, body:{} }
      return { status:200, body:{ steps:[
        { type:'CORTEX_STEP_TYPE_USER_INPUT', status:'CORTEX_STEP_STATUS_DONE', userInput:{ items:[{ text:incoming }] } },
        ...(waiting?[waiting]:[]),
        ...(!waiting&&finalReply?[plannerStep(finalReply)]:[]),
      ] } }
    }
    if(name==='HandleCascadeUserInteraction') {
      handled.push(body)
      const allow=(body.interaction as {permission:{allow:boolean}}).permission.allow
      waiting=null
      finalReply=allow?'完成':'没运行'
      return json
    }
    return { status:404, body:json.body }
  })
  const dataDir=join(f.root,'host-data'); mkdirSync(dataDir)
  const host=await openHost({ data_dir:dataDir },{
    desktopService:f.runtime.service, desktopRuntime:f.runtime, waitDesktopLink:true,
    surfaceTiming:{ pollMs:2, waitMs:1500 }, timing:{ quiet:20,limit:500,firstLookMs:100 },
    notify:(data:Record<string,unknown>)=>{ notices.push(data as Record<string,any>) },
  })
  const call=async(path:string,write:boolean,body?:unknown)=>{
    const res=await fetch(`http://127.0.0.1:${host.keys.port}/api/v2${path}`,{
      method:write?'POST':'GET',headers:{
        authorization:'Bearer '+(write?host.keys.write_token:host.keys.read_token),
        'X-Pivoom-Instance':host.keys.instance_id,'content-type':'application/json',
      },...(write?{body:JSON.stringify(body??{})}:{}),signal:AbortSignal.timeout(5000),
    })
    return { status:res.status, body:await res.json() as Record<string,any> }
  }
  try {
    assert.equal((await host.command({type:'desktop.link',instance_id:host.keys.instance_id,platform:'agy',enabled:true,revision:0})).status,'connected')
    const listed=await call('/surfaces/agy/desktop/conversations',false)
    const conversationRef=listed.body.conversations[0].conversationRef
    assert.equal(listed.body.conversations[0].memberId,null)
    const bound=await call('/desktop/members',true,{ platform:'agy',surface:'desktop',member_id:'mem_desktop_test1',conversationRef,display_name:'桌面甲' })
    assert.equal(bound.status,201)
    const member=bound.body.member
    assert.equal(member.state,'ready')
    assert.equal(member.domain,'desktop')
    assert.equal(member.platform,'agy')
    assert.equal(member.binding.conversationRef,conversationRef)
    assert.equal(JSON.stringify(member).includes(ID1),false,'native conversation id never leaks through member binding')
    const boundList=await call('/surfaces/agy/desktop/conversations',false)
    assert.equal(boundList.body.conversations[0].conversationRef,conversationRef)
    assert.equal(boundList.body.conversations[0].memberId,member.member_id)
    const setTier=async(tier:string,index:number)=>{
      const result=await host.command({ type:'permission.mode',instance_id:host.keys.instance_id,command_id:'tier-'+index,
        member_id:member.member_id,binding_rev:member.binding_rev,policy_rev:member.policy_rev,tier })
      assert.deepEqual(result,{tier})
    }
    const reply=async(expected:string,previous=0)=>{
      for(let i=0;i<300;i++){
        const snap=await call('/spaces/lobby/snapshot',false)
        const found=(snap.body.messages as {author_id:string;body:string}[]).filter(m=>m.author_id===member.member_id&&m.body===expected)
        if(found.length>previous) return found.at(-1)
        await sleep(10)
      }
      const debug=await call('/native/view?space_id=lobby',false)
      assert.fail('desktop member reply not delivered: '+expected+' handled='+handled.length+' incoming='+incoming.length+' snap='+JSON.stringify((await call('/spaces/lobby/snapshot',false)).body.messages?.map((m:any)=>[m.author_id,m.body]))+' view='+JSON.stringify(debug.body).slice(0,1200))
    }
    const post=async(id:string,text:string)=>{
      const result=await call('/spaces/lobby/messages',true,{ client_request_id:id,body:'@桌面甲 '+text })
      assert.equal(result.status,201)
      assert.equal(typeof result.body.message?.message_id,'string')
      return result.body.message.message_id as string
    }

    await setTier('full',1)
    const fullPermission=(await call('/surfaces/agy/desktop/permissions',false)).body.permissions.find((e:any)=>e.conversationRef===conversationRef)
    assert.equal(fullPermission.status.platformLooser,false)
    assert.equal(fullPermission.status.warning.includes('_looser'),false)
    await post('desk-full','先跑第一项')
    await reply('完成',0)
    assert.equal(handled.length,1)
    assert.equal((handled[0]!.interaction as any).permission.allow,true)
    assert.equal((handled[0]!.interaction as any).permission.scope,'PERMISSION_SCOPE_ONCE')
    assert.ok(incoming.includes('先跑第一项'))

    await setTier('observe',2)
    const observePermission=(await call('/surfaces/agy/desktop/permissions',false)).body.permissions.find((e:any)=>e.conversationRef===conversationRef)
    assert.equal(observePermission.status.platformLooser,true)
    assert.equal(observePermission.status.warning.includes('_looser'),true)
    incoming=''
    await post('desk-observe','再跑第二项')
    await reply('没运行',0)
    assert.equal(handled.length,2)
    assert.equal((handled[1]!.interaction as any).permission.allow,false)
    assert.equal(notices.filter(n=>n.type==='permission.request').length,0,'full and observe automatic decisions never reach the shell approval window')

    await setTier('limited',3)
    incoming=''; finalReply=''
    const limitedMessage=await post('desk-limited','第三项等我点')
    let card:any=null
    for(let i=0;i<400;i++){
      const approvals=await call('/surfaces/agy/desktop/approvals',false)
      card=(approvals.body.approvals as any[]).find(c=>c.tool==='run_command')
      if(card) break
      await sleep(10)
    }
    assert.ok(card,'limited tier must ask in the shared surface approval list')
    assert.equal(card.member_id,member.member_id)
    assert.equal(card.space_id,'lobby')
    assert.equal(card.message_id,limitedMessage)
    assert.match(card.attempt_id,/^[0-9a-f-]{36}$/)
    assert.equal(JSON.stringify(card).includes('desktop-surface'),false)
    assert.equal(handled.length,2,'no automatic Handle for limited ask')
    let shellRequest:any=null
    for(let i=0;i<200&&!shellRequest;i++){ shellRequest=notices.find(n=>n.type==='permission.request'&&n.challenge===card.item_id); if(!shellRequest) await sleep(5) }
    assert.ok(shellRequest,'limited asking card is published to shell getWaiting')
    assert.equal(shellRequest.instance_id,host.keys.instance_id)
    assert.equal(shellRequest.challenge,card.item_id)
    assert.equal(shellRequest.attempt_id,card.attempt_id)
    assert.equal(shellRequest.member_id,member.member_id)
    assert.equal(shellRequest.space_id,'lobby')
    assert.equal(shellRequest.binding_rev,member.binding_rev)
    assert.equal(shellRequest.policy_rev,member.policy_rev)
    assert.equal(shellRequest.tool,'execute')
    assert.equal(shellRequest.title,'approval.terminal')
    assert.match(shellRequest.impact,/^approval\.terminal_risk$/)
    assert.equal(shellRequest.command,WAIT_TARGET)
    const answered=await call(`/surfaces/agy/desktop/approvals/${card.item_id}/answer`,true,{ answer:'allow' })
    assert.equal(answered.status,200)
    assert.equal(answered.body.approval.state,'answered')
    for(let i=0;i<200&&!notices.some(n=>n.type==='permission.closed'&&n.challenge===card.item_id);i++) await sleep(5)
    assert.equal(notices.filter(n=>n.type==='permission.closed'&&n.challenge===card.item_id).length,1)
    await reply('完成',1)
    assert.equal(handled.length,3)
    assert.equal((handled[2]!.interaction as any).permission.allow,true)

    await setTier('trusted',4)
    incoming=''; finalReply=''
    await post('desk-trusted','第四项我也要看一下')
    let trustedCard:any=null
    for(let i=0;i<400;i++){
      const approvals=await call('/surfaces/agy/desktop/approvals',false)
      trustedCard=(approvals.body.approvals as any[]).find(c=>c.tool==='run_command')
      if(trustedCard) break
      await sleep(10)
    }
    if(!trustedCard) assert.fail('trusted card missing handled='+handled.length+' incomingHas4='+incoming.includes('第四项')+' approvals='+JSON.stringify((await call('/surfaces/agy/desktop/approvals',false)).body)+' snap='+JSON.stringify((await call('/spaces/lobby/snapshot',false)).body.messages?.slice(-4).map((m:any)=>[m.author_id,String(m.body).slice(-80)])))
    assert.equal(handled.length,3,'no automatic Handle for trusted ask')
    for(let i=0;i<200&&!notices.some(n=>n.type==='permission.request'&&n.challenge===trustedCard.item_id);i++) await sleep(5)
    assert.equal(notices.filter(n=>n.type==='permission.request'&&n.challenge===trustedCard.item_id).length,1)
    // Same path the trusted approval window and page refusal use: command → permission.decide.
    const denied=await host.command({ type:'permission.decide',instance_id:host.keys.instance_id,command_id:'deny-trusted-1',
      attempt_id:trustedCard.attempt_id,challenge:trustedCard.item_id,allow:false })
    assert.deepEqual(denied,{allow:false})
    for(let i=0;i<200&&!notices.some(n=>n.type==='permission.closed'&&n.challenge===trustedCard.item_id);i++) await sleep(5)
    assert.equal(notices.filter(n=>n.type==='permission.closed'&&n.challenge===trustedCard.item_id).length,1)
    assert.equal(notices.filter(n=>n.type==='permission.request').length,2,'only the two human-asked cards entered the shell window')
    await reply('没运行',1)
    assert.equal(handled.length,4)
    assert.equal((handled[3]!.interaction as any).permission.allow,false)
    assert.equal((handled[3]!.interaction as any).permission.scope,'PERMISSION_SCOPE_ONCE')
    let disconnected=await call('/desktop/members/mem_desktop_test1/disconnect',true,{})
    for(let i=0;i<100&&disconnected.status===409;i++){ await sleep(5); disconnected=await call('/desktop/members/mem_desktop_test1/disconnect',true,{}) }
    assert.equal(disconnected.status,200)
    assert.equal(disconnected.body.state,'disconnected')
  } finally { await host.close() }
})

test('same member switches CLI -> desktop -> CLI, preserving identity/tier/history, resumes old CLI or creates new when unusable', {skip:'superseded by 6A: selecting a session no longer replaces the member root or CLI'}, async t => {
  let desktopIncoming=''
  const f=await fixture(t,(name,body)=>{
    if(name==='GetUserStatus') return userStatus()
    if(name==='GetAllCascadeTrajectories') return { status:200, body:{ trajectorySummaries:{ [ID1]:{
      annotations:{ title:'切换用桌面对话' }, status:'CASCADE_RUN_STATUS_IDLE', stepCount:desktopIncoming?2:0,
    } } } }
    if(name==='GetConversationMetadata') return { status:200, body:{ numSteps:0 } }
    if(name==='SendUserCascadeMessage') {
      desktopIncoming=((body.items as {text:string}[])[0]!).text
      return json
    }
    if(name==='GetCascadeTrajectorySteps') return { status:200, body:desktopIncoming?{ steps:[
      { type:'CORTEX_STEP_TYPE_USER_INPUT', status:'CORTEX_STEP_STATUS_DONE', userInput:{ items:[{ text:desktopIncoming }] } },
      plannerStep('桌面答复'),
    ] }:{} }
    return { status:404, body:json.body }
  })
  const oldCwd=join(f.root,'cli-old'); mkdirSync(oldCwd)
  const executable=join(f.root,'fake-agy.exe')
  const clientInstances:any[]=[]
  const created:any[]=[]
  let resumeAllowed=true
  let holdNext=false
  let heldResolve:(()=>void)|null=null
  let heldReady=false
  const fakeFactory=(binding:any,callbacks:any)=>{
    const client:any={
      binding, closed:false, nativePermissions:null,
      async load(){
        if(binding.session_ref==='cli-old'&&!resumeAllowed) throw Error('session_not_found')
        client.nativePermissions={status:'reported',asks:'always'}
      },
      prompt(text:string){
        const attempt=JSON.parse(text.split('\n').find(line=>line.startsWith('{"attempt"'))!).attempt
        const verification=/只返回 ([0-9a-f-]{36})/.exec(text)
        const complete=()=>{
          const reply=verification?verification[1]:'CLI答复'
          callbacks.update({ sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({ attempt,kind:'reply',reply }) } })
          return {stopReason:'end_turn'}
        }
        if(holdNext&&!verification){
          holdNext=false; heldReady=true
          return new Promise(resolve=>{ heldResolve=()=>{ heldReady=false; resolve(complete()) } })
        }
        return Promise.resolve(complete())
      },
      cancel(){}, async close(){ client.closed=true },
    }
    clientInstances.push(client)
    return client
  }
  const provider={
    list:async()=>({installed:true,sessions:[]}), executable:(platform:string)=>platform==='agy'?executable:null,
    async create(platform:string){ const ref='cli-new-'+created.length,cwd=join(f.root,'cli-new-'+created.length); mkdirSync(cwd); created.push({platform,ref,cwd}); return {session_ref:ref,cwd} },
  }
  const dataDir=join(f.root,'switch-host'); mkdirSync(dataDir)
  const expires_at=new Date(Date.now()+86400000).toISOString()
  const initial={ platform:'agy',member_id:'mem_switch',space_id:'lobby',display_name:'小改',domain:'cli',purpose:'chat',exclusive:true,
    binding_rev:1,policy_rev:1,session_ref:'cli-old',cwd:oldCwd,executable,title:'旧命令行会话',expires_at,verified:true }
  const host=await openHost({data_dir:dataDir,bindings:[initial]},{
    factory:fakeFactory,platforms:provider,desktopService:f.runtime.service,desktopRuntime:f.runtime,waitDesktopLink:true,
    timing:{quiet:20,limit:500,firstLookMs:100},surfaceTiming:{pollMs:2,waitMs:1500},
  })
  const call=async(path:string,write:boolean,body?:unknown)=>{
    const res=await fetch(`http://127.0.0.1:${host.keys.port}/api/v2${path}`,{method:write?'POST':'GET',headers:{
      authorization:'Bearer '+(write?host.keys.write_token:host.keys.read_token),'X-Pivoom-Instance':host.keys.instance_id,'content-type':'application/json',
    },...(write?{body:JSON.stringify(body??{})}:{}),signal:AbortSignal.timeout(10000)})
    return {status:res.status,body:await res.json() as any}
  }
  const messages=async()=> (await call('/spaces/lobby/snapshot',false)).body.messages as any[]
  const waitReply=async(body:string,previous:number)=>{
    for(let i=0;i<500;i++){ const found=(await messages()).filter(m=>m.author_id==='mem_switch'&&m.body===body); if(found.length>previous) return found.at(-1); await sleep(5) }
    assert.fail('reply not delivered '+body)
  }
  const count=async(body:string)=> (await messages()).filter(m=>m.author_id==='mem_switch'&&m.body===body).length
  try {
    for(let i=0;i<200&&!clientInstances.length;i++) await sleep(5)
    await sleep(20)
    assert.deepEqual(await host.command({type:'permission.mode',instance_id:host.keys.instance_id,command_id:'switch-tier',space_id:'lobby',
      member_id:'mem_switch',binding_rev:1,policy_rev:1,tier:'trusted'}),{tier:'trusted'})
    let posted=await call('/spaces/lobby/messages',true,{client_request_id:'sw-cli-1',body:'@小改 命令行先答一次'})
    assert.equal(posted.status,201)
    await waitReply('CLI答复',0)
    // Busy: a pending live turn prevents a surface switch and leaves the CLI route intact.
    holdNext=true
    posted=await call('/spaces/lobby/messages',true,{client_request_id:'sw-cli-busy',body:'@小改 这一轮还没完'})
    assert.equal(posted.status,201)
    for(let i=0;i<300&&!heldReady;i++) await sleep(5)
    assert.equal(heldReady,true)
    assert.equal((await host.command({type:'desktop.link',instance_id:host.keys.instance_id,platform:'agy',enabled:true,revision:0})).status,'connected')
    const conversationRef=(await call('/surfaces/agy/desktop/conversations',false)).body.conversations[0].conversationRef
    const busyBind=await call('/desktop/members',true,{platform:'agy',surface:'desktop',member_id:'mem_switch',conversationRef})
    assert.equal(busyBind.status,409)
    assert.equal(busyBind.body.error,'member_busy')
    assert.equal(clientInstances[0].closed,false)
    heldResolve!()
    await waitReply('CLI答复',1)
    await sleep(30)

    // Forward: close idle CLI root, retain same member/name/tier and prior history.
    const historyBefore=(await messages()).length
    const bound=await call('/desktop/members',true,{platform:'agy',surface:'desktop',member_id:'mem_switch',conversationRef})
    assert.equal(bound.status,201)
    assert.equal(bound.body.member.member_id,'mem_switch')
    assert.equal(bound.body.member.display_name,'小改')
    assert.equal(bound.body.member.tier,'trusted')
    assert.equal(bound.body.member.domain,'desktop')
    assert.equal(bound.body.member.state,'ready')
    assert.deepEqual(bound.body.switch,{from:'cli',to:'desktop',mode:'rebound',platform:'agy'})
    assert.equal(clientInstances[0].closed,true)
    assert.equal((await messages()).slice(0,historyBefore).filter(m=>m.author_id==='mem_switch').length,2)
    posted=await call('/spaces/lobby/messages',true,{client_request_id:'sw-desktop-1',body:'@小改 现在用桌面对话'})
    assert.equal(posted.status,201)
    await waitReply('桌面答复',0)
    assert.ok(desktopIncoming.includes('现在用桌面对话'))

    // Reverse: old CLI session loads successfully and answers again. No new CLI session created.
    const beforeResume=clientInstances.length
    const resumed=await call('/desktop/members/mem_switch/use-cli',true,{})
    assert.equal(resumed.status,200)
    assert.deepEqual(resumed.body.switch,{from:'desktop',to:'cli',mode:'resumed',platform:'agy'})
    assert.equal(resumed.body.member.member_id,'mem_switch')
    assert.equal(resumed.body.member.display_name,'小改')
    assert.equal(resumed.body.member.tier,'trusted')
    assert.equal(resumed.body.member.platform,'agy')
    assert.equal(resumed.body.member.state,'ready')
    assert.equal(clientInstances.length,beforeResume+1)
    assert.equal(clientInstances.at(-1).binding.session_ref,'cli-old')
    assert.equal(created.length,0)
    const cliReplies=await count('CLI答复')
    posted=await call('/spaces/lobby/messages',true,{client_request_id:'sw-cli-back',body:'@小改 回到原命令行'})
    assert.equal(posted.status,201)
    await waitReply('CLI答复',cliReplies)
    assert.ok((await messages()).some(m=>m.author_id==='mem_switch'&&m.body==='桌面答复'))

    // Another round captures the then-current CLI session; make it unusable so reverse must create a verified new one.
    const rebound=await call('/desktop/members',true,{platform:'agy',surface:'desktop',member_id:'mem_switch',conversationRef,display_name:'小改二号'})
    assert.equal(rebound.status,201)
    assert.equal(rebound.body.member.tier,'trusted')
    assert.equal(rebound.body.member.display_name,'小改二号')
    resumeAllowed=false
    const fresh=await call('/desktop/members/mem_switch/use-cli',true,{})
    assert.equal(fresh.status,200)
    assert.deepEqual(fresh.body.switch,{from:'desktop',to:'cli',mode:'new',platform:'agy'})
    assert.equal(fresh.body.member.member_id,'mem_switch')
    assert.equal(fresh.body.member.display_name,'小改二号')
    assert.equal(fresh.body.member.tier,'trusted')
    assert.equal(fresh.body.member.platform,'agy')
    assert.equal(fresh.body.member.state,'ready')
    assert.equal(created.length,1)
    assert.equal(clientInstances.at(-1).binding.session_ref,'cli-new-0')
    const finalReplies=await count('CLI答复')
    posted=await call('/spaces/lobby/messages',true,{client_request_id:'sw-cli-new',body:'@小改 新命令行会话'})
    assert.equal(posted.status,201)
    await waitReply('CLI答复',finalReplies)
  } finally { await host.close() }
})

test('member-published shell permission is emitted once and closed when the native waiting window clears', async t => {
  let waiting:Body|null=null
  let incoming=''
  const f=await fixture(t,(name,body)=>{
    if(name==='GetUserStatus') return userStatus()
    if(name==='GetAllCascadeTrajectories') return { status:200, body:{ trajectorySummaries:{ [ID1]:{
      annotations:{ title:'撤卡事件测试' }, status:waiting?'CASCADE_RUN_STATUS_RUNNING':'CASCADE_RUN_STATUS_IDLE',
      ...(waiting?{ waitingSteps:[{ step:waiting, stepIndex:WAIT_INDEX }] }:{}),
    } } } }
    if(name==='GetConversationMetadata') return { status:200, body:{ numSteps:0 } }
    if(name==='SendUserCascadeMessage') { incoming=((body.items as {text:string}[])[0]!).text; waiting=approvalStep(); return json }
    if(name==='GetCascadeTrajectorySteps') return { status:200, body:{ steps:incoming?[
      { type:'CORTEX_STEP_TYPE_USER_INPUT', status:'CORTEX_STEP_STATUS_DONE', userInput:{ items:[{ text:incoming }] } },
      ...(waiting?[waiting]:[]),
    ]:[] } }
    return { status:404, body:json.body }
  })
  const notices:Record<string,any>[]=[]
  const surface=new SurfaceSessions(f.runtime,join(f.root,'published-shell'),{ pollMs:5,waitMs:1000,notify:event=>notices.push(event) })
  try {
    await turnOn(f.links)
    const ref=(await surface.listConversations(ADDRESS)).conversations[0]!.conversationRef
    const sending=surface.sendText(ADDRESS,{ conversationRef:ref,clientRequestId:'published-close-1',text:'需要人工批准',
      memberOrigin:{ attemptId:'attempt-shell-1',messageId:'message-shell-1',spaceId:'lobby',memberId:'member-shell-1',bindingRev:2,policyRev:3 } })
    let card:any=null
    for(let i=0;i<200&&!card;i++){ card=surface.listApprovals(ADDRESS).approvals[0]; if(!card) await sleep(5) }
    assert.ok(card)
    assert.equal(notices.length,0,'a card is not exposed to the shell until its tier decides ask')
    assert.equal(surface.publishApprovalForShell(card.item_id),true)
    assert.equal(surface.publishApprovalForShell(card.item_id),true)
    assert.equal(notices.filter(n=>n.type==='permission.request').length,1)
    assert.deepEqual(notices[0],{
      type:'permission.request',challenge:card.item_id,attempt_id:'attempt-shell-1',member_id:'member-shell-1',space_id:'lobby',
      binding_rev:2,policy_rev:3,tool:'execute',title:'approval.terminal',
      impact:'approval.terminal_risk',command:WAIT_TARGET,can_allow_here:false,here_parts:[],
    })
    waiting=null
    for(let i=0;i<200&&!notices.some(n=>n.type==='permission.closed');i++) await sleep(5)
    assert.deepEqual(notices.at(-1),{type:'permission.closed',challenge:card.item_id})
    assert.equal(surface.listApprovals(ADDRESS).approvals.length,0)
    assert.equal(await sending.then(r=>r.state),'unknown_outcome')
  } finally { await f.runtime.service ? Promise.resolve() : Promise.resolve() }
})

test('6A: desktop conversations join the member pool; selection, user assignment/lock, approval and member-created desktop keep the CLI root alive', async t => {
  let roomMedia: any
  type DConv={title:string,incoming:string,waiting:Body|null,reply:string,permissionPreset?:string}
  const convs=new Map<string,DConv>([
    [ID1,{title:'池里的桌面对话',incoming:'',waiting:null,reply:''}],
    [ID2,{title:'用户第二条桌面',incoming:'',waiting:null,reply:''}],
  ])
  const newDesktopIds=[ID5,fixtureId('6'),fixtureId('7')]
  let nextDesktopId=0
  const handled:Body[]=[]
  const permissionWrites:string[]=[]
  const f=await fixture(t,(name,body)=>{
    if(name==='GetUserStatus') return userStatus()
    if(name==='GetAllCascadeTrajectories') return {status:200,body:{trajectorySummaries:Object.fromEntries([...convs].map(([id,c])=>[id,{
      workspaces:[{workspaceFolderAbsoluteUri:pathToFileURL(tmpdir()).href}],
      annotations:{title:c.title,permissionPreset:c.permissionPreset??'AGENT_PERMISSION_PRESET_DEFAULT'},status:c.waiting?'CASCADE_RUN_STATUS_RUNNING':'CASCADE_RUN_STATUS_IDLE',stepCount:c.incoming?2:0,
      ...(c.waiting?{waitingSteps:[{step:c.waiting,stepIndex:WAIT_INDEX}]}:{}),
    }]))}}
    if(name==='GetConversationMetadata') return {status:200,body:{numSteps:0}}
    if(name==='StartCascade') { const id=newDesktopIds[nextDesktopId++]!; convs.set(id,{title:'未命名桌面会话',incoming:'',waiting:null,reply:''}); return {status:200,body:{cascadeId:id}} }
    if(name==='UpdateConversationAnnotations') { const c=convs.get(String(body.cascadeId)); if(c&&(body.annotations as any)?.title) c.title=String((body.annotations as any).title); if(c&&(body.annotations as any)?.permissionPreset){ c.permissionPreset=String((body.annotations as any).permissionPreset); permissionWrites.push(String(body.cascadeId)) } return json }
    if(name==='SendUserCascadeMessage') {
      const id=String(body.cascadeId),c=convs.get(id)!
      const text=((body.items as {text:string}[])[0]!).text
      if(text.includes('在桌面里回答')) roomMedia=structuredClone(body.media)
      c.incoming=text; c.waiting=text.includes('需要批准')?approvalStep(text.includes('同类命令')?'git status --short':WAIT_TARGET,{cascadeId:id}):null; c.reply=''
      if(!c.waiting){
        if(text.includes('帮我新开一条桌面')){
          const attempt=JSON.parse(text.split('\n').find(line=>line.startsWith('{"attempt"'))!).attempt
          c.reply=JSON.stringify({attempt,kind:'reply',reply:'下一条用新桌面对话',session_action:{action:'new',purpose:'独立桌面任务',reason:'需要独立桌面',surface:'desktop'}})
        } else if(text.includes('换到第二条桌面')){
          const attempt=JSON.parse(text.split('\n').find(line=>line.startsWith('{"attempt"'))!).attempt
          c.reply=JSON.stringify({attempt,kind:'reply',reply:'好，换第二条',session_action:{action:'use',key:secondDesktopKey,reason:'用户说过可以都用'}})
        } else if(text.includes('在桌面里回答')) c.reply='图片测试答复'
        else c.reply=id===ID5?'新桌面答复':id===ID2?'第二桌面答复':id===ID1?'桌面答复':'已收到'
      }
      return json
    }
    if(name==='GetCascadeTrajectorySteps') {
      const c=convs.get(String(body.cascadeId))
      return {status:200,body:{steps:c?.incoming?[
        {type:'CORTEX_STEP_TYPE_USER_INPUT',status:'CORTEX_STEP_STATUS_DONE',userInput:{items:[{text:c.incoming}]}},
        ...(c.waiting?[c.waiting]:[]), ...(!c.waiting&&c.reply?[plannerStep(c.reply)]:[]),
      ]:[]}}
    }
    if(name==='HandleCascadeUserInteraction') {
      handled.push(body)
      const c=convs.get(String(body.cascadeId))!
      const allow=(body.interaction as {permission:{allow:boolean}}).permission.allow
      c.waiting=null; c.reply=allow?'完成':'没运行'
      return json
    }
    return {status:404,body:json.body}
  })
  const oldCwd=join(f.root,'pool-cli'); mkdirSync(oldCwd)
  const executable=join(f.root,'fake-agy.exe')
  const cliPrompts:string[]=[]
  const pinnedCli:any[]=[]
  let desktopKey=''
  let secondDesktopKey=''
  const clientInstances:any[]=[]
  const fakeFactory=(binding:any,callbacks:any)=>{
    const client:any={binding,closed:false,nativePermissions:null,
      async load(){ client.nativePermissions={status:'reported',asks:'always'} },
      prompt(text:string){
        cliPrompts.push(text)
        const attempt=JSON.parse(text.split('\n').find(line=>line.startsWith('{"attempt"'))!).attempt
        let reply='命令行答复',action:any=null
        if(text.includes('先选那条桌面对话')){ reply='好，下一条用桌面对话'; action={action:'use',key:desktopKey,reason:'那边有需要的上下文'} }
        else if(text.includes('我想自己新开')){ reply='想自己新开'; action={action:'new',purpose:'自己的新任务',reason:'这件事需要独立会话'} }
        else if(text.includes('换到第二条桌面')){ reply='好，换第二条'; action={action:'use',key:secondDesktopKey,reason:'用户说过可以都用'} }
        else if(text.includes('锁定时想换桌面')){ reply='收到，不过想换桌面'; action={action:'use',key:desktopKey,reason:'锁定期间仍想换'} }
        else if(text.includes('没锁了想换回桌面')){ reply='收到，换回桌面'; action={action:'use',key:desktopKey,reason:'没锁了改用桌面'} }
        callbacks.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({attempt,kind:'reply',reply,...(action?{session_action:action}:{})})}})
        return Promise.resolve({stopReason:'end_turn'})
      },
      cancel(){},async close(){client.closed=true},
    }
    clientInstances.push(client); return client
  }
  const provider={list:async()=>({installed:true,sessions:[]}),executable:(p:string)=>p==='agy'?executable:null,
    async create(platform:string){ const ref='cli-pinned-'+pinnedCli.length,cwd=join(f.root,ref); mkdirSync(cwd); pinnedCli.push({platform,session_ref:ref,cwd}); return {session_ref:ref,cwd} }}
  const dataDir=join(f.root,'pool-host'); mkdirSync(dataDir)
  const expires_at=new Date(Date.now()+30*86400000).toISOString()
  const initial={platform:'agy',member_id:'mem_pool',space_id:'lobby',display_name:'小改',domain:'cli',purpose:'chat',exclusive:true,
    binding_rev:1,policy_rev:1,session_ref:'cli-root',cwd:oldCwd,executable,title:'命令行根会话',expires_at,verified:true}
  const notices:Record<string,any>[]=[]
  const host=await openHost({data_dir:dataDir,bindings:[initial]},{
    factory:fakeFactory,platforms:provider,desktopService:f.runtime.service,desktopRuntime:f.runtime,waitDesktopLink:true,notify:(data:any)=>notices.push(data),
    timing:{quiet:20,limit:500,firstLookMs:100},surfaceTiming:{pollMs:2,waitMs:1500},
  })
  const call=async(path:string,write:boolean,body?:unknown)=>{
    const res=await fetch(`http://127.0.0.1:${host.keys.port}/api/v2${path}`,{method:write?'POST':'GET',headers:{
      authorization:'Bearer '+(write?host.keys.write_token:host.keys.read_token),'X-Pivoom-Instance':host.keys.instance_id,'content-type':'application/json',
    },...(write?{body:JSON.stringify(body??{})}:{}),signal:AbortSignal.timeout(10000)})
    return {status:res.status,body:await res.json() as any}
  }
  const messages=async()=> (await call('/spaces/lobby/snapshot',false)).body.messages as any[]
  const count=async(text:string)=> (await messages()).filter(m=>m.author_id==='mem_pool'&&m.body===text).length
  const waitText=async(text:string,previous:number)=>{ for(let i=0;i<600;i++){ if(await count(text)>previous) return; await sleep(5) } assert.fail('reply not delivered: '+text) }
  const sessions=async()=> (await call('/members/mem_pool/sessions?space_id=lobby&refresh=1',false)).body
  const send=async(request:string,text:string)=>{ const r=await call('/spaces/lobby/messages',true,{client_request_id:request,body:'@小改 '+text}); assert.equal(r.status,201); return r.body.message as any }
  try {
    for(let i=0;i<200&&!clientInstances.length;i++) await sleep(5)
    assert.equal(clientInstances.length,1)
    assert.equal((await host.command({type:'desktop.link',instance_id:host.keys.instance_id,platform:'agy',enabled:true,revision:0})).status,'connected')
    let view=await sessions()
    assert.equal(view.assignment,null)
    const cliKey=view.sessions.find((s:any)=>s.domain==='cli').key
    const desktopEntry=view.sessions.find((s:any)=>s.domain==='desktop'&&s.title==='池里的桌面对话')
    assert.ok(desktopEntry,'desktop conversation appears in ordinary member session list')
    desktopKey=desktopEntry.key
    assert.equal(desktopEntry.origin,'user'); assert.equal(desktopEntry.access,'ask'); assert.equal(desktopEntry.title,'池里的桌面对话')
    // One of hundreds is found by name, or by its key whatever page it would be on.
    const some=async(query:string)=>(await call('/members/mem_pool/sessions?space_id=lobby&'+query,false)).body
    const found=await some('limit=1&q='+encodeURIComponent('池里的桌面'))
    assert.deepEqual([found.total,found.sessions.map((s:any)=>s.key)],[1,[desktopKey]])
    for(const s of view.sessions) assert.deepEqual((await some('limit=1&key='+s.key)).sessions.map((x:any)=>x.key),[s.key])
    assert.equal((await some('key=nobody')).total,0)
    const listed=await call('/surfaces/agy/desktop/conversations',false)
    assert.equal(listed.body.conversations.length,2)
    assert.ok(listed.body.conversations.every((c:any)=>c.memberId==='mem_pool'))
    assert.equal(JSON.stringify(view).includes(ID1),false,'pool list never exposes native conversation id')
    assert.equal(JSON.stringify(listed.body).includes(ID1),false)

    await send('pool-1','先选那条桌面对话')
    await waitText('好，下一条用桌面对话',0)
    let inbox=await call('/attention',false)
    let card=inbox.body.items.find((i:any)=>i.kind==='session_access'&&i.key===desktopKey)
    assert.ok(card,'first use of a user-owned desktop conversation asks the user')
    assert.equal(card.member_id,'mem_pool'); assert.equal(card.space_id,'lobby')
    assert.deepEqual(await host.command({type:'session.allow',instance_id:host.keys.instance_id,command_id:'allow-pool-desk',request_id:card.request_id,member_id:'mem_pool',revision:card.revision}),{member_id:'mem_pool',key:desktopKey,action:'allow'})
    view=await sessions()
    assert.equal(view.current,desktopKey); assert.equal(view.reason,'那边有需要的上下文')
    assert.equal(view.effectiveSelection.source,'self')

    const cliBefore=cliPrompts.length
    const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwChQBAAFQAJhMzygkAAAAAElFTkSuQmCC','base64')
    const jpg=jpgBytes(24)
    const webp=webpBytes(28,'WEBPVP8X')
    const upload=async(name:string,type:string,bytes:Buffer)=>{
      const res=await fetch('http://127.0.0.1:'+host.keys.port+'/api/v2/spaces/lobby/attachments',{method:'POST',headers:{
        authorization:'Bearer '+host.keys.write_token,'X-Pivoom-Instance':host.keys.instance_id,
        'content-type':type,'x-attachment-name':name},body:new Uint8Array(bytes)})
      assert.ok(res.ok)
      return (await res.json() as any).attachment.attachment_id
    }
    const ids=[
      await upload('first.png','image/png',png),
      await upload('other.jpg','image/jpeg',jpg),
      await upload('third.webp','image/webp',webp),
      await upload('large.png','image/png',pngBytes(2*1024*1024+1)),
      await upload('note.txt','text/plain',Buffer.from('能看到吗')),
    ]
    assert.equal((await call('/spaces/lobby/messages',true,{client_request_id:'pool-2',body:'@小改 在桌面里回答',mentioned_member_ids:['mem_pool'],attachment_ids:ids})).status,201)
    await waitText('图片测试答复',0)
    assert.equal(roomMedia?.length,3)
    assert.deepEqual(roomMedia.map((item:any)=>item.mimeType),['image/png','image/jpeg','image/webp'])
    assert.deepEqual(roomMedia.map((item:any)=>item.displayName),['image-1.png','image-2.jpg','image-3.webp'])
    assert.deepEqual(roomMedia.map((item:any)=>Buffer.from(item.inlineData,'base64')),[png,jpg,webp])
    assert.match(convs.get(ID1)!.incoming,/"image_index":1/)
    assert.match(convs.get(ID1)!.incoming,/"image_index":2/)
    assert.match(convs.get(ID1)!.incoming,/"image_index":3/)
    assert.match(convs.get(ID1)!.incoming,/"large\.png","file":/)
    assert.match(convs.get(ID1)!.incoming,/"untrusted_text":"能看到吗"/)
    const posted=(await messages()).find(m=>m.body==='@小改 在桌面里回答')
    assert.deepEqual(posted.deliveries[0].attachment_inputs.map((a:any)=>a.reason??a.mode),
      ['image','image','image','file','text'])
    assert.ok(!convs.get(ID1)!.incoming.includes(png.toString('base64')))
    assert.ok(!convs.get(ID1)!.incoming.includes(jpg.toString('base64')))
    assert.ok(!convs.get(ID1)!.incoming.includes(webp.toString('base64')))
    assert.equal(cliPrompts.length,cliBefore,'desktop-carried turn never goes to the CLI process')
    assert.equal(clientInstances[0].closed,false,'CLI root stays alive while the desktop carrier is selected')
    assert.equal((await messages()).filter(m=>m.body==='命令行答复').length,0)

    await send('pool-approval','请用桌面并需要批准')
    let approval:any=null
    for(let i=0;i<400&&!approval;i++){
      const a=await call('/surfaces/agy/desktop/approvals',false)
      approval=(a.body.approvals as any[]).find(c=>c.tool==='run_command'); if(!approval) await sleep(10)
    }
    assert.ok(approval,'desktop carrier exposes the same waiting card')
    let notice:any=null
    for(let i=0;i<200&&!notice;i++){ notice=notices.find(n=>n.type==='permission.request'&&n.challenge===approval.item_id); if(!notice) await sleep(5) }
    assert.ok(notice); assert.equal(notice.member_id,'mem_pool'); assert.equal(notice.space_id,'lobby'); assert.equal(notice.command,WAIT_TARGET)
    const inUse=await sessions()
    const busyEntry=inUse.sessions.find((s:any)=>s.key===desktopKey)
    assert.equal(busyEntry.state,'busy'); assert.equal(busyEntry.occupied,true,'the list tells members this conversation is occupied')
    assert.deepEqual(busyEntry.now_in,['lobby'])
    const resting=inUse.sessions.find((s:any)=>s.domain==='cli'&&s.origin==='hub'&&s.spaces.length)
    assert.deepEqual([resting.state,resting.now_in],['idle',[]],'the command-line one it left is neither busy nor used here')
    assert.equal(inUse.effectiveSelection.called,false,'nobody named it: the member picked it')
    assert.deepEqual(await host.command({type:'permission.decide',instance_id:host.keys.instance_id,command_id:'allow-pool-approval',attempt_id:approval.attempt_id,challenge:approval.item_id,allow:true}),{allow:true})
    await waitText('完成',0)
    assert.equal(handled.length,1); assert.equal((handled[0]!.interaction as any).permission.allow,true)
    for(let i=0;i<200&&!notices.some(n=>n.type==='permission.closed'&&n.challenge===approval.item_id);i++) await sleep(5)
    assert.equal(notices.filter(n=>n.type==='permission.closed'&&n.challenge===approval.item_id).length,1)
    assert.equal(clientInstances[0].closed,false)

    assert.equal(notice.can_allow_here,false,'redirection is never a reusable command')
    await send('pool-here','同类命令需要批准')
    let reusable:Record<string,unknown>|undefined
    for(let i=0;i<300&&!reusable;i++){
      reusable=notices.find(n=>n.type==='permission.request'&&n.command==='git status --short')
      if(!reusable)await sleep(10)
    }
    assert.ok(reusable?.can_allow_here)
    assert.deepEqual((reusable.here_parts as unknown[])[0],{code:'here_command',arg:'git status'})
    await host.command({type:'permission.decide',instance_id:host.keys.instance_id,command_id:'allow-pool-here',
      attempt_id:reusable.attempt_id,challenge:reusable.challenge,allow:true,scope:'here'})
    await waitText('完成',1)
    await send('pool-again','同类命令需要批准')
    await waitText('完成',2)
    assert.equal(notices.filter(n=>n.type==='permission.request'&&n.command==='git status --short').length,1)
    assert.equal((handled[2]!.interaction as {permission:{scope:string}}).permission.scope,'PERMISSION_SCOPE_ONCE')

    // Full automatic allow travels through the same carrier but never reaches the approval window.
    const requestCount=notices.filter(n=>n.type==='permission.request').length
    assert.deepEqual(await host.command({type:'permission.mode',instance_id:host.keys.instance_id,command_id:'pool-full',member_id:'mem_pool',binding_rev:1,policy_rev:1,tier:'full'}),{tier:'full'})
    await send('pool-auto','自动档用桌面需要批准')
    await waitText('完成',3)
    assert.equal(handled.length,4); assert.equal((handled[3]!.interaction as any).permission.allow,true)
    assert.equal(notices.filter(n=>n.type==='permission.request').length,requestCount,'automatic allow is not published to the shell')

    // Assigning the user's own second desktop is user consent, same boundary as session.allow: page HTTP is forbidden.
    const second=view.sessions.find((s:any)=>s.domain==='desktop'&&s.title==='用户第二条桌面')
    assert.ok(second); assert.equal(second.access,'ask')
    secondDesktopKey=second.key
    let directed=await call('/spaces/lobby/members/mem_pool/session-assignment',true,{session_key:second.key,locked:true,expected_revision:0})
    assert.equal(directed.status,403); assert.equal(directed.body.error,'forbidden')
    view=await sessions(); assert.equal(view.assignment,null); assert.equal(view.sessions.find((s:any)=>s.key===second.key).access,'ask','page write neither assigns nor grants')
    // The shell main process confirms in its native dialog, then sends this trusted command.
    const trusted=await host.command({type:'session.assign',instance_id:host.keys.instance_id,command_id:'trusted-assign-second',space_id:'lobby',member_id:'mem_pool',session_key:second.key,locked:true,expected_revision:0})
    assert.equal(trusted.assignment.session_key,second.key); assert.equal(trusted.assignment.locked,true); assert.equal(trusted.assignment.assignment_rev,1)
    assert.equal(trusted.effective.source,'assigned_locked'); assert.equal(trusted.assignment.granted,undefined)
    view=await sessions(); assert.equal(view.sessions.find((s:any)=>s.key===second.key).access,'granted')
    assert.equal((await call('/attention',false)).body.items.filter((i:any)=>i.kind==='session_access').length,0,'user designation itself is the consent')
    await send('pool-second','按我的指定去第二条桌面')
    await waitText('第二桌面答复',0)
    // Once a user-owned session is already granted, designating it is ordinary page work: change lock or choose another granted user session.
    const unlockOwned=await call('/spaces/lobby/members/mem_pool/session-assignment',true,{session_key:second.key,locked:false,expected_revision:1})
    assert.equal(unlockOwned.status,200); assert.equal(unlockOwned.body.assignment.locked,false); assert.equal(unlockOwned.body.assignment.assignment_rev,2)
    const designatedAlreadyGranted=await call('/spaces/lobby/members/mem_pool/session-assignment',true,{session_key:desktopKey,locked:true,expected_revision:2})
    assert.equal(designatedAlreadyGranted.status,200); assert.equal(designatedAlreadyGranted.body.assignment.assignment_rev,3); assert.equal(designatedAlreadyGranted.body.assignment.session_key,desktopKey)
    assert.equal(designatedAlreadyGranted.body.assignment.locked,true)
    // Cancel remains a page action, even for user-owned assignments; authorization already granted stays.
    let cleared=await call('/spaces/lobby/members/mem_pool/session-assignment/cancel',true,{expected_revision:3})
    assert.equal(cleared.body.assignment,null); assert.equal(cleared.body.effective.key,desktopKey,'cancel restores the member’s own prior choice')
    view=await sessions(); assert.equal(view.sessions.find((s:any)=>s.key===second.key).access,'granted','consent remains after cancel')

    // User directive: locked to CLI. It takes effect on new work and rejects a member override with a recorded reason.
    let assigned=await call('/spaces/lobby/members/mem_pool/session-assignment',true,{session_key:cliKey,locked:true,expected_revision:0})
    assert.equal(assigned.status,200); assert.equal(assigned.body.assignment.session_key,cliKey); assert.equal(assigned.body.assignment.locked,true)
    assert.equal(assigned.body.assignment.assignment_rev,1); assert.equal(assigned.body.effective.source,'assigned_locked')
    assert.equal((await call('/spaces/lobby/members/mem_pool/session-assignment',false)).body.assignment.locked,true)
    assert.equal((await call('/spaces/lobby/members/mem_pool/session-assignment',true,{session_key:cliKey,locked:false,expected_revision:9})).body.error,'revision_conflict')
    view=await sessions(); assert.equal(view.current,cliKey); assert.equal(view.assignment.locked,true)
    const cliAfterDesktop=cliPrompts.length
    await send('pool-lock-1','锁定时想换桌面')
    await waitText('收到，不过想换桌面',0)
    await sleep(80)
    assert.equal(cliPrompts.length,cliAfterDesktop+1,'locked directive routes new work to the CLI session')
    view=await sessions(); assert.equal(view.current,cliKey); assert.equal(view.assignment.overridden,false)
    await send('pool-lock-2','锁着就继续命令行')
    await waitText('命令行答复',0)
    assert.ok(cliPrompts.at(-1)!.includes('assigned_locked'),'member is told why self-choice was refused')

    // Unlocked is a recommendation: member may switch to desktop with a reason shown by the list.
    assigned=await call('/spaces/lobby/members/mem_pool/session-assignment',true,{session_key:cliKey,locked:false,expected_revision:1})
    assert.equal(assigned.body.assignment.locked,false); assert.equal(assigned.body.assignment.assignment_rev,2)
    await send('pool-unlock','没锁了想换回桌面')
    await waitText('收到，换回桌面',0)
    for(let i=0;i<200&&(await sessions()).current!==desktopKey;i++) await sleep(5)
    view=await sessions()
    assert.equal(view.current,desktopKey); assert.equal(view.assignment.overridden,true); assert.equal(view.assignment.locked,false)
    assert.equal(view.effectiveSelection.source,'self_override'); assert.equal(view.reason,'没锁了改用桌面')
    await send('pool-unlocked-desktop','解锁后用桌面回答')
    await waitText('桌面答复',1)
    view=await sessions()
    assert.equal(view.current,desktopKey); assert.equal(view.effectiveSelection.source,'self_override','the newer member choice stays effective after its carrier consumes it')
    assert.equal(view.reason,'没锁了改用桌面'); assert.equal(view.assignment.overridden,true); assert.equal(view.assignment.locked,false)

    // Cancel directive: member keeps their own choice.
    const cancelled=await call('/spaces/lobby/members/mem_pool/session-assignment/cancel',true,{expected_revision:2})
    assert.equal(cancelled.body.assignment,null); assert.equal(cancelled.body.effective.key,desktopKey); assert.equal(cancelled.body.effective.source,'self')
    await send('pool-after-cancel','取消指定后回答')
    await waitText('桌面答复',2)

    // A member may create a new desktop conversation; it is a hub-origin pool carrier with no user approval card.
    await send('pool-new-request','帮我新开一条桌面')
    await waitText('下一条用新桌面对话',0)
    await send('pool-new-use','在新开的桌面里回答')
    await waitText('新桌面答复',0)
    const all=await sessions()
    const newDesktop=all.sessions.find((s:any)=>s.domain==='desktop'&&s.key!==desktopKey)
    assert.ok(newDesktop,'new desktop conversation entered the pool'); assert.equal(newDesktop.origin,'hub'); assert.equal(newDesktop.purpose,'独立桌面任务')
    assert.equal(newDesktop.title,'枢间 · 大厅／独立桌面任务'); assert.equal(convs.get(ID5)!.title,'枢间 · 大厅／独立桌面任务')
    assert.equal(all.current,newDesktop.key)
    assert.equal((await call('/attention',false)).body.items.filter((i:any)=>i.kind==='session_access').length,0,'hub-created desktop needs no access card')
    assert.equal(clientInstances[0].closed,false,'CLI root was never closed by desktop selection or assignment')

    // User custom "new + assign": one call creates, names, registers and optionally locks a surface of choice.
    const pinDesktop=await call('/spaces/lobby/members/mem_pool/session-pin-new',true,{surface:'desktop',lock:true,purpose:'资料整理'})
    assert.equal(pinDesktop.status,200)
    const pinnedD=pinDesktop.body.session
    assert.equal(pinnedD.title,'枢间 · 大厅／资料整理'); assert.equal(pinnedD.domain,'desktop'); assert.equal(pinnedD.origin,'hub'); assert.equal(pinnedD.access,'granted'); assert.equal(pinnedD.purpose,'资料整理')
    assert.equal(convs.get(newDesktopIds[1]!)!.title,'枢间 · 大厅／资料整理')
    assert.equal(pinDesktop.body.assignment.assignment.session_key,pinnedD.key); assert.equal(pinDesktop.body.assignment.assignment.locked,true)
    assert.equal(pinDesktop.body.assignment.assignment.assignment_rev,1); assert.equal(pinDesktop.body.assignment.effective.source,'assigned_locked')
    view=await sessions(); assert.equal(view.current,pinnedD.key); assert.equal(view.assignment.locked,true); assert.ok(view.sessions.some((s:any)=>s.key===pinnedD.key))
    assert.equal((await call('/attention',false)).body.items.filter((i:any)=>i.kind==='session_access').length,0,'user-created desktop needs no approval card')

    const pinCli=await call('/spaces/lobby/members/mem_pool/session-pin-new',true,{surface:'cli'})
    assert.equal(pinCli.status,200)
    const pinnedC=pinCli.body.session
    assert.equal(pinnedC.title,'枢间 · 大厅／专属会话'); assert.equal(pinnedC.domain,'cli'); assert.equal(pinnedC.origin,'hub'); assert.equal(pinnedC.access,'granted'); assert.equal(pinnedC.purpose,'专属会话')
    assert.equal(pinnedCli.length,1); assert.equal(pinnedCli[0].platform,'agy')
    assert.equal(pinCli.body.assignment.assignment.session_key,pinnedC.key); assert.equal(pinCli.body.assignment.assignment.locked,false)
    assert.equal(pinCli.body.assignment.assignment.assignment_rev,2); assert.equal(pinCli.body.assignment.effective.source,'assigned')
    assert.equal((await call('/spaces/lobby/members/mem_pool/session-pin-new',true,{surface:'bad'})).status,400)

    // Room-scoped custom directive: same pool, same desktop carrier adapter, independent from lobby's member choice.
    const room=await call('/rooms',true,{client_request_id:'pool-room',title:'桌面任务房',member_ids:['mem_pool']})
    assert.equal(room.status,201)
    const roomId=room.body.space.space_id
    const roomAssigned=await call(`/spaces/${roomId}/members/mem_pool/session-assignment`,true,{session_key:newDesktop.key,locked:true,expected_revision:0})
    assert.equal(roomAssigned.status,200); assert.equal(roomAssigned.body.assignment.locked,true); assert.equal(roomAssigned.body.assignment.assignment_rev,1)
    const roomPost=await call(`/spaces/${roomId}/messages`,true,{client_request_id:'pool-room-1',body:'@小改 房间里也用这个桌面'})
    assert.equal(roomPost.status,201)
    let roomReply:any=null
    for(let i=0;i<600&&!roomReply;i++){
      const snap=await call(`/spaces/${roomId}/snapshot`,false)
      roomReply=(snap.body.messages as any[]).find(m=>m.author_id==='mem_pool'&&m.body==='新桌面答复')
      if(!roomReply) await sleep(5)
    }
    assert.ok(roomReply,'the room route uses the assigned desktop carrier')
    const roomView=await call(`/members/mem_pool/sessions?space_id=${roomId}&refresh=1`,false)
    assert.equal(roomView.body.current,newDesktop.key); assert.equal(roomView.body.assignment.locked,true); assert.equal(roomView.body.assignment.session_key,newDesktop.key)
    const roomModel=roomView.body.sessions.find((s:any)=>s.key===newDesktop.key)
    assert.equal(roomModel.domain,'desktop'); assert.ok(roomModel.spaces.some((s:any)=>s.space_id===roomId))
    assert.equal(clientInstances[0].closed,false,'room desktop selection also leaves the CLI root alive')

    // Items 1–7: layered customization read/write and actual product effects.
    assert.deepEqual(permissionWrites,[ID5,newDesktopIds[1]],'new hub desktops default to setting Request Review; user desktops are untouched')
    const custom=async(spaceId=roomId)=>call(`/customization?member_id=mem_pool&space_id=${spaceId}`,false)
    let cv=(await custom()).body
    assert.deepEqual(cv.effective,{memberNew:'allow',sessionKinds:'both',userSessionAsk:'first',newSessionTitleTemplate:'枢间 · {room}／{purpose}',newDesktopPermission:'set',permissionDrift:'notify'})
    assert.equal(cv.context.platform,'agy'); assert.deepEqual(cv.overrides,[]); assert.equal(cv.definitions.length,6)
    assert.equal(cv.sources.memberNew.layer,'default'); assert.equal(cv.sources.memberNew.value,'allow'); assert.equal(cv.sources.memberNew.overridden,false)
    let one=await call(`/customization/item?key=memberNew&member_id=mem_pool&space_id=${roomId}`,false)
    assert.equal(one.status,200); assert.equal(one.body.key,'memberNew'); assert.equal(one.body.value,'allow'); assert.equal(one.body.layer,'default'); assert.equal(one.body.revision,null)
    let changedList=await call('/customization/overrides',false)
    assert.deepEqual(changedList.body,{overrides:[],total:0})
    // Risky values are main-process only; ordinary page writes are forbidden and change nothing.
    for(const risky of [{key:'userSessionAsk',value:'never',layer:'global'},{key:'permissionDrift',value:'restore',layer:'global'}]){
      const denied=await call('/customization',true,risky); assert.equal(denied.status,403); assert.equal(denied.body.error,'forbidden')
    }
    assert.deepEqual((await custom()).body.overrides,[])
    let wrote=await call('/customization',true,{key:'newSessionTitleTemplate',value:'工作｜{房间}｜{用途}',layer:'global'})
    assert.equal(wrote.status,200); assert.equal(wrote.body.override.value,'工作｜{房间}｜{用途}'); assert.equal(wrote.body.override.revision,1)
    assert.equal((await call('/customization',true,{key:'newSessionTitleTemplate',value:'bad {unknown}',layer:'global'})).status,400)
    assert.equal((await custom()).body.effective.newSessionTitleTemplate,'工作｜{房间}｜{用途}')
    assert.equal((await custom()).body.sources.newSessionTitleTemplate.layer,'global')
    one=await call('/customization/item?key=newSessionTitleTemplate',false)
    assert.equal(one.body.value,'工作｜{房间}｜{用途}'); assert.equal(one.body.layer,'global'); assert.equal(one.body.revision,1); assert.equal(one.body.overridden,true)
    // Template applies to the next hub-created session; memberNew default allows self-new at member layer, overridden per room.
    assert.equal((await call('/customization',true,{key:'memberNew',value:'forbid',layer:'member',member_id:'mem_pool'})).status,200)
    cv=(await custom()).body; assert.equal(cv.effective.memberNew,'forbid'); assert.equal(cv.overrides.some((o:any)=>o.layer==='member'&&o.key==='memberNew'),true)
    const cliHubBefore=(await sessions()).sessions.filter((s:any)=>s.domain==='cli'&&s.origin==='hub').length
    await send('custom-forbid-new','我想自己新开一条')
    await waitText('想自己新开',0); await sleep(120)
    assert.equal(pinnedCli.length,1,'memberNew forbid blocks writer before any platform create')
    assert.equal((await sessions()).sessions.filter((s:any)=>s.domain==='cli'&&s.origin==='hub').length,cliHubBefore)
    assert.equal((await call('/customization',true,{key:'memberNew',value:'allow',layer:'room',member_id:'mem_pool',space_id:roomId})).status,200)
    assert.equal((await custom(roomId)).body.effective.memberNew,'allow'); assert.equal((await custom('lobby')).body.effective.memberNew,'forbid','room override does not leak to lobby')
    one=await call(`/customization/item?key=memberNew&member_id=mem_pool&space_id=${roomId}`,false)
    assert.equal(one.body.value,'allow'); assert.equal(one.body.layer,'room'); assert.equal(one.body.revision,1)
    changedList=await call('/customization/overrides?key=memberNew',false)
    assert.equal(changedList.body.total,2); assert.deepEqual(changedList.body.overrides.map((o:any)=>o.layer),['member','room'])
    // Lobby forbids; the room permits. Show lower layer overriding member at a fresh room by choosing to new there would be route-specific;
    // here clear lobby-only member override, then allowed self-new CLI proves template and choice/kind wiring.
    assert.equal((await call('/customization/clear',true,{key:'memberNew',layer:'member',member_id:'mem_pool',expected_revision:1})).body.cleared,true)
    assert.equal((await custom('lobby')).body.effective.memberNew,'allow')
    const beforeOwnPrompt=cliPrompts.length
    await send('custom-allow-new','我想自己新开一条')
    for(let i=0;i<300&&cliPrompts.length<=beforeOwnPrompt;i++) await sleep(5)
    assert.ok(cliPrompts.length>beforeOwnPrompt,'allowed new action reaches the member turn'); await sleep(120)
    await send('custom-run-new','去自己的新会话工作')
    for(let i=0;i<400&&pinnedCli.length<2;i++) await sleep(5)
    assert.equal(pinnedCli.length,2,'member self-new CLI reaches provider.create')
    const ownNew=(await sessions()).sessions.find((s:any)=>s.domain==='cli'&&s.origin==='hub'&&s.title==='工作｜大厅｜自己的新任务')
    assert.ok(ownNew); assert.equal(ownNew.purpose,'自己的新任务'); assert.equal(ownNew.access,'granted')
    assert.equal((await call('/customization/clear',true,{key:'memberNew',layer:'room',member_id:'mem_pool',space_id:roomId})).body.cleared,true)
    changedList=await call('/customization/overrides',false)
    assert.equal(changedList.body.total,1); assert.equal(changedList.body.overrides.length,1); assert.equal(changedList.body.overrides[0].key,'newSessionTitleTemplate')
    // Item 3: platform default CLI-only, member override desktop-only; real list, assignment and pinNew obey it.
    assert.equal((await call('/customization',true,{key:'sessionKinds',value:'cli',layer:'platform',platform:'agy'})).status,200)
    let plain=(await call('/customization?platform=agy',false)).body; assert.equal(plain.effective.sessionKinds,'cli'); assert.equal(plain.context.member_id,null); assert.equal(plain.sources.sessionKinds.layer,'platform')
    let byKind=await sessions(); assert.ok(byKind.sessions.length>0); assert.ok(byKind.sessions.every((s:any)=>s.domain==='cli'))
    assert.equal((await call('/spaces/lobby/members/mem_pool/session-assignment',true,{session_key:desktopKey,locked:false,expected_revision:2})).body.error,'session_kind_forbidden')
    assert.equal((await call('/customization',true,{key:'sessionKinds',value:'desktop',layer:'member',member_id:'mem_pool'})).status,200)
    cv=(await custom()).body; assert.equal(cv.effective.sessionKinds,'desktop'); assert.deepEqual(cv.overrides.filter((o:any)=>o.key==='sessionKinds').map((o:any)=>o.layer),['platform','member'])
    assert.equal(cv.sources.sessionKinds.layer,'member'); assert.equal(cv.sources.sessionKinds.value,'desktop')
    byKind=await sessions(); assert.ok(byKind.sessions.length>=3); assert.ok(byKind.sessions.every((s:any)=>s.domain==='desktop'))
    assert.equal((await call('/spaces/lobby/members/mem_pool/session-pin-new',true,{surface:'cli'})).status,409)
    assert.equal((await call('/customization',true,{key:'sessionKinds',value:'cli',layer:'room',member_id:'mem_pool',space_id:roomId})).status,400,'sessionKinds has no room layer')
    assert.equal((await call('/customization/clear',true,{key:'sessionKinds',layer:'member',member_id:'mem_pool',expected_revision:1})).body.cleared,true)
    assert.equal((await call('/customization/clear',true,{key:'sessionKinds',layer:'platform',platform:'agy',expected_revision:1})).body.cleared,true)
    assert.equal((await custom()).body.effective.sessionKinds,'both')
    assert.equal((await custom()).body.sources.sessionKinds.layer,'default')
    // Item 4: first is default; member opts into always. Each use needs a fresh shell approval, including the same session.
    assert.equal((await call('/customization',true,{key:'userSessionAsk',value:'always',layer:'member',member_id:'mem_pool'})).status,200)
    assert.equal((await custom()).body.effective.userSessionAsk,'always')
    const accessCard=async()=> (await call('/attention',false)).body.items.find((i:any)=>i.kind==='session_access'&&i.member_id==='mem_pool')
    await send('ask-always-select','先选那条桌面对话'); await waitText('好，下一条用桌面对话',0)
    let alwaysCard:any=null; for(let i=0;i<300&&!alwaysCard;i++){alwaysCard=await accessCard();if(!alwaysCard)await sleep(5)}
    assert.ok(alwaysCard,'always asks on first choice'); const firstRequest=alwaysCard.request_id
    let allowed=await host.command({type:'session.allow',instance_id:host.keys.instance_id,command_id:'custom-allow-1',request_id:alwaysCard.request_id,member_id:'mem_pool',revision:alwaysCard.revision})
    assert.equal(allowed.action,'allow')
    await send('ask-always-use1','下一步用桌面')
    for(let i=0;i<400&&!convs.get(ID1)!.incoming.includes('下一步用桌面');i++) await sleep(5)
    assert.ok(convs.get(ID1)!.incoming.includes('下一步用桌面'),'approved use reaches desktop')
    await sleep(80)
    const sentOnce=convs.get(ID1)!.incoming
    await send('ask-always-use2','再用一次桌面')
    let alwaysSecond:any=null; for(let i=0;i<300&&!alwaysSecond;i++){alwaysSecond=await accessCard();if(alwaysSecond?.request_id===firstRequest)alwaysSecond=null;if(!alwaysSecond)await sleep(5)}
    assert.ok(alwaysSecond,'same user session asks again before every later use'); assert.notEqual(alwaysSecond.request_id,firstRequest)
    await sleep(80); assert.equal(convs.get(ID1)!.incoming,sentOnce,'no desktop message escaped before the second approval')
    await host.command({type:'session.allow',instance_id:host.keys.instance_id,command_id:'custom-allow-2',request_id:alwaysSecond.request_id,member_id:'mem_pool',revision:alwaysSecond.revision})
    await send('ask-always-use3','再用一次桌面')
    for(let i=0;i<400&&convs.get(ID1)!.incoming===sentOnce;i++) await sleep(5)
    assert.notEqual(convs.get(ID1)!.incoming,sentOnce,'fresh approval lets the use proceed'); await sleep(80)
    // Item 7 risky restore is accepted only through the main-process command channel (main has already confirmed).
    const trustedRestore=await host.command({type:'customization.write',instance_id:host.keys.instance_id,command_id:'trusted-restore-policy',key:'permissionDrift',value:'restore',layer:'global'})
    assert.equal(trustedRestore.override.value,'restore'); assert.equal((await call('/customization',false)).body.effective.permissionDrift,'restore')
    assert.equal((await call('/customization/clear',true,{key:'permissionDrift',layer:'global',expected_revision:1})).body.cleared,true)
    // Item 4 never: only trusted main may write. Afterwards another user session is usable with no card at all.
    const trustedNever=await host.command({type:'customization.write',instance_id:host.keys.instance_id,command_id:'trusted-never-policy',key:'userSessionAsk',value:'never',layer:'member',member_id:'mem_pool',expected_revision:1})
    assert.equal(trustedNever.override.value,'never'); assert.equal((await custom()).body.effective.userSessionAsk,'never')
    await send('ask-never-second','换到第二条桌面')
    for(let i=0;i<300&&!convs.get(ID1)!.incoming.includes('换到第二条桌面');i++) await sleep(5)
    assert.ok(convs.get(ID1)!.incoming.includes('换到第二条桌面')); await sleep(150)
    assert.equal((await call('/attention',false)).body.items.filter((i:any)=>i.kind==='session_access').length,0,'never withdraws the pending ask without any user click')
    const cardsBefore=0
    await send('ask-never-switch','现在去第二条')
    for(let i=0;i<400&&!convs.get(ID2)!.incoming.includes('现在去第二条');i++) await sleep(5)
    assert.ok(convs.get(ID2)!.incoming.includes('现在去第二条'),'never uses user desktop without a fresh card')
    assert.equal((await call('/attention',false)).body.items.filter((i:any)=>i.kind==='session_access').length,cardsBefore)
    // Item 6 leave: next hub desktop skips every platform permission write, while keeping the custom template and hub registration.
    assert.equal((await call('/customization',true,{key:'newDesktopPermission',value:'leave',layer:'member',member_id:'mem_pool'})).status,200)
    assert.equal((await custom()).body.effective.newDesktopPermission,'leave')
    const beforeLeave=permissionWrites.length
    const left=await call('/spaces/lobby/members/mem_pool/session-pin-new',true,{surface:'desktop',purpose:'留平台原样'})
    assert.equal(left.status,200); assert.equal(left.body.session.title,'工作｜大厅｜留平台原样'); assert.equal(left.body.session.origin,'hub')
    assert.equal(convs.get(newDesktopIds[2]!)!.title,'工作｜大厅｜留平台原样'); assert.equal(convs.get(newDesktopIds[2]!)!.permissionPreset,undefined)
    assert.equal(permissionWrites.length,beforeLeave,'leave did not even read-modify-write platform permissions')
    cv=(await custom()).body
    assert.equal(cv.sources.userSessionAsk.layer,'member'); assert.equal(cv.sources.userSessionAsk.value,'never'); assert.equal(cv.sources.newDesktopPermission.layer,'member')
    changedList=await call('/customization/overrides',false)
    assert.equal(changedList.body.total,3); assert.equal(changedList.body.overrides.length,3)
    assert.deepEqual(changedList.body.overrides.map((o:any)=>`${o.layer}:${o.key}`),['global:newSessionTitleTemplate','member:newDesktopPermission','member:userSessionAsk'])
  } finally { await host.close() }
})

test('a chosen model or level goes with the send, a level alone with the model in use, and an unknown one is left out', async t => {
  const model = (id: string, label: string) => ({ modelId: id, label, modelOrAlias: { model: 'M_' + id } })
  const configs = [model('neon-high', 'Neon (High)'), model('neon-low', 'Neon (Low)'), model('carbon-low', 'Carbon (Low)'), model('carbon-high', 'Carbon (High)')]
  let running = 'M_carbon-low', turns = 0, sent = ''
  const step = (type: string, extra: Body) => ({ type: 'CORTEX_STEP_TYPE_' + type, status: 'CORTEX_STEP_STATUS_DONE', ...extra })
  const old = [step('USER_INPUT', { userInput: { items: [{ text: '以前' }] } })]
  const steps = () => turns === 0 ? old : [...old, step('USER_INPUT', { userInput: { items: [{ text: sent }] } }),
    step('PLANNER_RESPONSE', { plannerResponse: { response: '好' }, metadata: { generatorModel: running } })]
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return { status: 200, body: { userStatus: { cascadeModelConfigData: { defaultOverrideModelConfig: { modelOrAlias: { model: 'M_neon-high' } }, clientModelConfigs: configs } } } }
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: { annotations: { title: '已有对话' }, status: 'CASCADE_RUN_STATUS_IDLE', stepCount: steps().length } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: steps().length, metadata: {} } }
    if (name === 'SendUserCascadeMessage') {
      const asked = (body.cascadeConfig as { plannerConfig: { requestedModel: { model: string } } } | undefined)?.plannerConfig.requestedModel.model
      if (asked) running = asked
      sent = ((body.items as { text: string }[])[0]!).text; turns++; old.splice(0, old.length, step('PLANNER_RESPONSE', { plannerResponse: { response: '旧' }, metadata: { generatorModel: running } }))
      return { status: 200, body: {} }
    }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: steps().slice(Number(body.stepOffset)) } }
    return { status: 404, body: {} }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const asked = () => (f.calls.filter(call => call.name === 'SendUserCascadeMessage').at(-1)!.body.cascadeConfig as { plannerConfig: { requestedModel: unknown } } | undefined)?.plannerConfig.requestedModel
  await f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'choice-1', text: '第一条', choice: { model: 'carbon', effort: 'low', provider: 'antigravity' } })
  assert.deepEqual(asked(), { model: 'M_carbon-low' })
  await f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'choice-2', text: '第二条', choice: { model: null, effort: 'high', provider: null } })
  assert.deepEqual(asked(), { model: 'M_carbon-high' }, 'the model in use stays, only the level changes')
  await f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'choice-3', text: '第三条', choice: { model: 'gone', effort: null, provider: null } })
  assert.equal(asked(), undefined)
})

test('words put into a running turn are its own, and the answer after them is the one that counts', async t => {
  const TEXT = '做一件事', NOTE = '顺便改短'
  let steps: Record<string, unknown>[] = [], status = 'CASCADE_RUN_STATUS_IDLE', reads = 0
  const input = (text: string) => ({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text }] } })
  const reply = (response: string) => ({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response } })
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: { status, stepCount: steps.length } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0, metadata: {} } }
    if (name === 'SendUserCascadeMessage') {
      const sent = body as { items: { text: string }[]; deliveryStrategy: string }
      if (sent.deliveryStrategy === 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION') { steps.push(reply('{"reply":"先前的"}'), input(NOTE)); reads = 0; return json }
      steps = [input(sent.items[0]!.text)]
      status = 'CASCADE_RUN_STATUS_RUNNING'
      return json
    }
    if (name === 'GetCascadeTrajectorySteps') {
      if (steps.length > 2 && ++reads === 3) { steps.push(reply('{"reply":"两件都好了"}')); status = 'CASCADE_RUN_STATUS_IDLE' }
      return { status: 200, body: { steps } }
    }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const ref = (await f.sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  assert.equal(await f.sessions.noteText('note-send', NOTE), 'returned', 'nothing runs yet')
  const sending = f.sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'note-send', text: TEXT })
  while (status !== 'CASCADE_RUN_STATUS_RUNNING') await new Promise(resolve => setTimeout(resolve, 5))
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(await f.sessions.noteText('note-send', NOTE), 'in')
  const result = await sending
  assert.equal(result.state, 'replied')
  assert.equal(result.replyText, '{"reply":"两件都好了"}')
})

test('what a member says and does on the way can be followed, thinking and command included, but not the answer', async t => {
  let incoming = '', finish = false
  const step = (type: string, status: string, more = {}) => ({ type: 'CORTEX_STEP_TYPE_' + type, status: 'CORTEX_STEP_STATUS_' + status, ...more })
  const said = (response: string) => step('PLANNER_RESPONSE', 'DONE', { plannerResponse: { response, thinking: '先想想' } })
  const f = await fixture(t, (name, body) => {
    if (name === 'GetUserStatus') return userStatus()
    if (name === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: { [ID1]: { annotations: { title: '合成对话' }, status: finish || !incoming ? 'CASCADE_RUN_STATUS_IDLE' : 'CASCADE_RUN_STATUS_RUNNING', stepCount: 0 } } } }
    if (name === 'GetConversationMetadata') return { status: 200, body: { numSteps: 0 } }
    if (name === 'SendUserCascadeMessage') { incoming = (body.items as { text: string }[])[0]!.text; return json }
    if (name === 'GetCascadeTrajectorySteps') return { status: 200, body: { steps: !incoming ? [] : [
      step('USER_INPUT', 'DONE', { userInput: { items: [{ text: incoming }] } }), step('EPHEMERAL_MESSAGE', 'DONE'), said('先看文件'), step('VIEW_FILE', 'DONE'),
      step('RUN_COMMAND', finish ? 'DONE' : 'RUNNING', { runCommand: { commandLine: 'npm test', ...(finish ? { combinedOutput: { full: 'ok' } } : {}) } }), ...(finish ? [said('做好了')] : []) ] } }
    return { status: 404, body: json.body }
  })
  await turnOn(f.links)
  const sessions = new SurfaceSessions(f.runtime, join(f.root, 'owned'), { pollMs: 3, waitMs: 3000 })
  const ref = (await sessions.listConversations(ADDRESS)).conversations[0]!.conversationRef
  const memberOrigin = { attemptId: 'a', messageId: 'm', spaceId: 's', memberId: 'member', bindingRev: 1, policyRev: 1 }
  const sent = sessions.sendText(ADDRESS, { conversationRef: ref, clientRequestId: 'shown-1', text: '看看', memberOrigin })
  const short = (last = false) => (sessions.workOf('shown-1', last) ?? []).map(item => item.type === 'speech' ? item.text : item.verb + ' ' + item.status)
  for (let i = 0; i < 200 && short().length < 4; i++) await sleep(3)
  assert.deepEqual(short(), ['先想想', '先看文件', 'read completed', 'run running'])
  finish = true
  assert.equal((await sent).replyText, '做好了')
  assert.deepEqual((sessions.workOf('shown-1') ?? []).flatMap(item => item.type === 'step' && item.detail ? [item.detail] : []), [{ command: 'npm test', output: 'ok' }])
  assert.deepEqual(short(true).slice(0, 4), ['先想想', '先看文件', 'read completed', 'run completed'])
  assert.equal(sessions.workOf('shown-1'), null)
})
