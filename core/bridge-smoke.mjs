// Optional integration with the trusted sibling desktop bridge, no Electron or UI required.
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { on } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const bridge = process.argv[2] ? resolve(process.argv[2]) : '../desktop/core-host.cjs'
const { CoreHost } = createRequire(import.meta.url)(bridge)
const dataDir = mkdtempSync(join(tmpdir(), 'pivoom-bridge-'))
const host = new CoreHost({
  dataDir,
  spawn() {
    const child = fork(new URL('./entry.mjs', import.meta.url), [], { silent: true })
    return {
      send: value => child.send(value),
      onMessage: fn => child.on('message', fn),
      onExit: fn => child.on('exit', fn),
      kill: () => child.kill(),
    }
  },
})
const events = on(host, 'event', { signal: AbortSignal.timeout(8000) })
const next = async () => (await events.next()).value[0]
try {
  host.start()
  assert.equal((await next()).type, 'snapshot.reset')
  assert.equal((await next()).type, 'health.changed')
  assert.equal((await host.call('health')).data.status, 'running')
  const lobby = (await host.call('listSpaces')).data.spaces[0]
  const ref = { space_id: lobby.space_id }
  const message = { ...ref, body: '合成消息', client_request_id: 'sample-message' }
  assert.equal((await host.call('saveLocalMessage', message)).status, 201)
  assert.equal((await next()).type, 'space.changed')
  assert.equal((await host.call('saveLocalMessage', message)).status, 200)
  const task = { ...ref, title: '合成任务', client_request_id: 'sample-task' }
  assert.equal((await host.call('registerTask', task)).status, 201)
  const data = (await host.call('snapshot', ref)).data
  assert.equal(data.tasks.length, 1)
  assert.equal(data.messages.length, 1)
  assert.equal(data.messages[0].status, 'local_only')
} finally {
  await events.return()
  const { clean } = await host.drain()
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 })
  assert.ok(clean)
}
console.log('CoreHost HTTP + SSE + drain OK')
