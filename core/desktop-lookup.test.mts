import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { registerCli, registerDesktop, type DesktopRow } from './platform-registry.mts'
import { openHost } from './host.mts'

test('a member in a desktop conversation looks through its sessions and still answers the same message', async t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-lookup-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const platform = 'test-lookup', member_id = randomUUID(), nativeId = randomUUID()
  const rows: DesktopRow[] = [], sent: { attempt: string; request: string; body: any }[] = []
  const factory = () => ({ imageSupport: true, load: async () => {}, close: async () => {}, prompt: async () => assert.fail('unexpected CLI prompt') })
  registerCli(platform, { adapter: factory, list: async () => [], create: async () => assert.fail('unexpected CLI create') })
  registerDesktop(platform, () => ({
    nativeApprovalPolicy: 'notify_only', service: ({ report }) => report('connected'), availability: () => true, watch: () => () => {}, inventory: async () => rows,
    async create(title) { const row: DesktopRow = { nativeId, title, state: 'idle' }; rows.push(row); return row },
    async rename() {}, cancel() {},
    async send({ text, clientRequestId, memberOrigin, images }) {
      assert.equal(images, undefined, 'text-only desktop never borrows CLI image support')
      const attempt = memberOrigin.attemptId
      sent.push({ attempt, request: clientRequestId, body: JSON.parse(text.slice(text.lastIndexOf('\n') + 1).replace(/^[^{]*/, '')) })
      return { state: 'replied', replyText: JSON.stringify(sent.length === 1
        ? { attempt, kind: 'recall', reply: '', lookup: { sessions: '果园' } } : { attempt, kind: 'reply', reply: '没有那条，还在这里' }) }
    },
  }))
  const bindings = [{ platform, member_id, display_name: platform, space_id: 'lobby', domain: 'cli', purpose: 'chat', exclusive: true, binding_rev: 1, policy_rev: 1,
    session_ref: randomUUID(), cwd: root, executable: process.execPath, verified: true, expires_at: new Date(Date.now() + 600000).toISOString() }]
  const host = await openHost({ data_dir: root, bindings }, { factory, waitDesktopLink: true, timing: { quiet: 10, limit: 500, firstLookMs: 50 }, surfaceTiming: { pollMs: 5 } })
  try {
    const { keys } = host
    const call = async (path: string, body?: unknown): Promise<any> => (await fetch('http://127.0.0.1:' + keys.port + '/api/v2' + path, { method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + (body ? keys.write_token : keys.read_token), 'X-Pivoom-Instance': keys.instance_id, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json()
    await host.command({ type: 'desktop.link', platform, instance_id: keys.instance_id, enabled: true, revision: 0 })
    await call('/spaces/lobby/members/' + member_id + '/session-pin-new', { surface: 'desktop', lock: true })
    const upload = await fetch('http://127.0.0.1:' + keys.port + '/api/v2/spaces/lobby/attachments', {
      method: 'POST', headers: { authorization: 'Bearer ' + keys.write_token, 'X-Pivoom-Instance': keys.instance_id,
        'content-type': 'image/png', 'x-attachment-name': 'sample.png' },
      body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwChQBAAFQAJhMzygkAAAAAElFTkSuQmCC','base64'),
    })
    assert.ok(upload.ok)
    const { attachment } = await upload.json() as { attachment: {attachment_id:string} }
    await call('/spaces/lobby/messages', { client_request_id: randomUUID(), body: '换到果园那条', mentioned_member_ids: [member_id], attachment_ids:[attachment.attachment_id] })
    let messages: any[] = []
    for (const end = Date.now() + 5000; messages.length < 2; await delay(10)) {
      assert.ok(Date.now() < end, 'no answer came')
      messages = (await call('/spaces/lobby/snapshot')).messages
    }
    assert.equal(messages.at(-1).body, '没有那条，还在这里')
    assert.equal(sent.length, 2)
    assert.deepEqual(sent[0]!.body.messages[0].attachments, [
      { status: '有图片，当前接入方式无法传图，图片未送到。', reason: 'image_transport_unsupported' },
    ])
    assert.deepEqual(messages[0].deliveries[0].attachment_inputs, [
      { attachment_id: attachment.attachment_id, mode: 'omitted', reason: 'image_transport_unsupported' },
    ])
    assert.equal(sent[0]!.attempt, sent[1]!.attempt, 'one turn, looked up and answered')
    assert.notEqual(sent[0]!.request, sent[1]!.request)
    assert.deepEqual(sent[1]!.body.lookup, { sessions: { total: 0, sessions: [] } })
  } finally { await host.close() }
})
