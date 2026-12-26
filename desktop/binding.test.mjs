import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const { readBindings } = createRequire(import.meta.url)('./binding.cts')

test('missing, broken or shared selections are left out, the rest still work', () => {
  const dir = mkdtempSync(join(tmpdir(), 'binding-'))
  const file = join(dir, 'b.json')
  const good = { executable: process.execPath, cwd: dir, session_ref: 's', member_id: 'm', display_name: 'n', space_id: 'lobby', purpose: 'chat', binding_rev: 1, policy_rev: 1, expires_at: new Date(Date.now() + 60000).toISOString(), exclusive: true, domain: 'cli' }
  const read = (value) => { writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value)); return readBindings(file) }
  assert.deepEqual(read({ ...good, args: ['--x'] }), [{ platform: 'agy', ...good }])
  assert.deepEqual(read([good, { ...good, cwd: 'relative' }, null, { ...good, member_id: 'n2' }]).map((entry) => entry.member_id), ['m', 'n2'])
  assert.equal(read({ ...good, expires_at: '2020-01-01T00:00:00Z' }).length, 1, 'the core explains an expired grant')
  assert.deepEqual(readBindings(null), [])
  assert.deepEqual(readBindings(join(dir, 'none.json')), [])
  for (const bad of ['{', { ...good, exclusive: false }, { ...good, expires_at: 'soon' }, { ...good, cwd: 'relative' }, { ...good, domain: undefined }]) assert.deepEqual(read(bad), [])
})
