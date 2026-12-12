import test from 'node:test'
import assert from 'node:assert/strict'
import { Outbox } from './outbox.js'

const memory = () => { const map = new Map(); return { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) } }
const unsure = (code) => code === 'timeout'

test('waiting messages survive a restart, go out in order and keep their request id', async () => {
  const storage = memory()
  const first = new Outbox(storage)
  first.add({ client_request_id: 'r1', body: 'a' })
  first.add({ client_request_id: 'r2', body: 'b' })
  const seen = []
  assert.equal(await first.flush(async (item) => { seen.push(item.client_request_id); return { ok: false, error: 'timeout' } }, unsure), false)
  assert.deepEqual(seen, ['r1'], 'a later message never overtakes an unclear one')
  const again = new Outbox(storage)
  await again.flush(async (item) => { seen.push(item.client_request_id); return { ok: true } }, unsure)
  assert.deepEqual(seen, ['r1', 'r1', 'r2'])
  assert.deepEqual(new Outbox(storage).items, [])
})

test('a refused message stays with its reason and does not block the next', async () => {
  const box = new Outbox(memory())
  box.add({ client_request_id: 'r1' })
  box.add({ client_request_id: 'r2' })
  assert.equal(await box.flush(async (item) => (item.client_request_id === 'r1' ? { ok: false, error: 'space_archived' } : { ok: true }), unsure), true)
  assert.deepEqual(box.items.map((item) => [item.client_request_id, item.error]), [['r1', 'space_archived']])
})

test('unsent messages with attachments keep their text across restart and warn instead of sending without files', () => {
  const storage = memory()
  const first = new Outbox(storage)
  first.add({ client_request_id: 'r-att', body: '看这张图', attachment_ids: ['att1'], attachments: [{ bytes: [1, 2, 3] }] })
  const saved = storage.getItem('pivoom_desktop_outbox_v1')
  assert.ok(!saved.includes('bytes'), 'attachment bytes must never be saved to storage')
  const reloaded = new Outbox(storage)
  assert.equal(reloaded.items.length, 1)
  assert.equal(reloaded.items[0].body, '看这张图')
  assert.equal(reloaded.items[0].error, 'attachments_lost')
  assert.equal(reloaded.items[0].attachment_ids, undefined)
})
