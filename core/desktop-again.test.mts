import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { registerCli, registerDesktop, type DesktopRow } from './platform-registry.mts'
import { openHost } from './host.mts'

test('an answer from a desktop conversation that cannot be read is asked for once, and says why when it stays unreadable', async t => {
  const root = mkdtempSync(join(tmpdir(), 'desktop-again-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const platform = 'test-again', member_id = randomUUID(), nativeId = randomUUID()
  const rows: DesktopRow[] = [], sent: { attempt: string; text: string }[] = [], answers: ((attempt: string) => string)[] = []
  const factory = () => ({ load: async () => {}, close: async () => {}, prompt: async () => assert.fail('unexpected CLI prompt') })
  registerCli(platform, { adapter: factory, list: async () => [], create: async () => assert.fail('unexpected CLI create') })
  registerDesktop(platform, () => ({
    nativeApprovalPolicy: 'notify_only', service: ({ report }) => report('connected'), availability: () => true, watch: () => () => {}, inventory: async () => rows,
    async create(title) { const row: DesktopRow = { nativeId, title, state: 'idle' }; rows.push(row); return row },
    async rename() {}, cancel() {},
    async send({ text, memberOrigin }) {
      sent.push({ attempt: memberOrigin.attemptId, text })
      return { state: 'replied', replyText: answers.shift()!(memberOrigin.attemptId) }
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
    const say = async (body: string, count: number, done: (view: any, messages: any[]) => boolean) => {
      await call('/spaces/lobby/messages', { client_request_id: randomUUID(), body, mentioned_member_ids: [member_id] })
      for (const end = Date.now() + 5000; ; await delay(10)) {
        assert.ok(Date.now() < end, 'the turn did not settle')
        const messages = (await call('/spaces/lobby/snapshot')).messages
        if (sent.length === count && done(messages.find((m: any) => m.body === body).deliveries[0], messages)) return messages
      }
    }
    const reply = (attempt: string, text: string) => JSON.stringify({ attempt, kind: 'reply', reply: text })
    answers.push(a => reply(a, '写坏了').slice(0, -1), a => reply(a, '重发的'))
    let messages = await say('第一件', 2, (_, all) => all.some(m => m.body === '重发的'))
    assert.equal(sent[0]!.attempt, sent[1]!.attempt)
    assert.ok(!sent[1]!.text.includes('第一件'))
    answers.push(a => reply(a.slice(0, 18) + randomUUID().slice(18), '抄花了'))
    await say('第二件', 3, (_, all) => all.some(m => m.body === '抄花了'))
    answers.push(() => '{"attempt":', () => '{"attempt":')
    messages = await say('第三件', 5, delivery => delivery.reason === 'invalid_answer' || delivery.state === 'withheld')
    assert.equal(messages.at(-1).body, '第三件')
    await delay(60)
    assert.equal(sent.length, 5, 'asked for once only')
  } finally { await host.close() }
})
