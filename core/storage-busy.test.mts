import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { Worker } from 'node:worker_threads'
import { openStorage } from './storage.mts'

/** Someone else, who reads the file for so long, as a backup does. Resolves once it is at it. */
async function reader(file: string, ms: number) {
  const worker = new Worker(`
    const { DatabaseSync } = require('node:sqlite'), { workerData, parentPort } = require('node:worker_threads')
    const db = new DatabaseSync(workerData.file, { readOnly: true })
    db.exec('BEGIN'); db.prepare('SELECT count(*) FROM spaces').get()
    parentPort.postMessage('reading')
    setTimeout(() => { db.exec('COMMIT'); db.close() }, workerData.ms)`, { eval: true, workerData: { file, ms } })
  await once(worker, 'message')
  return { over: once(worker, 'exit'), stop: () => worker.terminate() }
}

test('while someone reads the file a write and a start wait for them, and one who stays too long is no damage', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-busy-')), file = join(root, 'core.sqlite')
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  const store = openStorage(root)
  let other = await reader(file, 500)
  store.db.exec('UPDATE spaces SET revision=revision+1')
  store.close()
  await other.over
  other = await reader(file, 500)
  openStorage(root).close()
  await other.over
  other = await reader(file, 60000)
  // The shell starts the core again after this one; after migration_failed or already_running it would not.
  assert.throws(() => openStorage(root), /startup_failed/)
  await other.stop()
  openStorage(root).close()
})
