import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { registerCli, registerDesktop, type DesktopRow } from './platform-registry.mts'
import { openHost } from './host.mts'

test('a member in a desktop conversation is asked for its handover there and takes it into the new one', async t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-handover-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const platform = 'test-handover', member_id = randomUUID(), leaving = { action: 'new', surface: 'desktop', purpose: '接着做', reason: '太长了' }
  const rows: DesktopRow[] = [], sent: { attempt: string; body: any; to: unknown }[] = []
  const answers = [
    { reply: '开始了', progress: '列到第三条', next: '核对图片', work: { action: 'progress', progress: '列到第三条', next: '核对图片' } },
    { reply: '换一条', progress: '列到第三条', next: '核对图片', session_action: leaving },
    { reply: '换一条', progress: '列到第三条', next: '核对图片', session_action: leaving, handover: { settled: ['一共十条'], done: '列到第三条', next: '核对图片', waiting: '不等谁', files: [root] } },
    { reply: '接上了' },
  ]
  const factory = () => ({ load: async () => {}, close: async () => {}, prompt: async () => assert.fail('unexpected CLI prompt') })
  registerCli(platform, { adapter: factory, list: async () => [], create: async () => assert.fail('unexpected CLI create') })
  registerDesktop(platform, () => ({
    nativeApprovalPolicy: 'notify_only', service: ({ report }) => report('connected'), availability: () => true, watch: () => () => {}, inventory: async () => rows,
    async create(title) { const row: DesktopRow = { nativeId: randomUUID(), title, state: 'idle' }; rows.push(row); return row },
    async rename() {}, cancel() {},
    async send(message: any) {
      const attempt = message.memberOrigin.attemptId, text: string = message.text
      sent.push({ attempt, to: message.nativeId ?? message.sessionId ?? message.target, body: JSON.parse(text.slice(text.lastIndexOf('\n') + 1).replace(/^[^{]*/, '')) })
      return { state: 'replied', replyText: JSON.stringify({ attempt, kind: 'reply', ...answers[sent.length - 1] }) }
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
    await call('/spaces/lobby/members/' + member_id + '/session-pin-new', { surface: 'desktop', lock: false })
    const say = async (body: string, until: string) => {
      await call('/spaces/lobby/messages', { client_request_id: randomUUID(), body, mentioned_member_ids: [member_id] })
      for (const end = Date.now() + 5000; ; await delay(10)) {
        assert.ok(Date.now() < end, 'no answer came: ' + until)
        if ((await call('/spaces/lobby/snapshot')).messages.at(-1).body === until) return
      }
    }
    await say('整理发布清单', '开始了')
    await say('接着做', '换一条')
    assert.equal(sent.length, 3)
    assert.equal(sent[1]!.attempt, sent[2]!.attempt, 'the same turn, asked once more')
    assert.deepEqual(sent[2]!.body.missing, ['settled', 'done', 'next', 'waiting', 'files'])
    assert.equal(rows.length, 1, 'still in the old conversation')
    await say('到哪了', '接上了')
    assert.equal(rows.length, 2)
    assert.deepEqual([sent[3]!.body.session.handoff.written.settled, sent[3]!.body.session.handoff.report], [['一共十条'], true])
  } finally { await host.close() }
})
