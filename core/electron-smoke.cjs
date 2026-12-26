// Optional headless desktop-runtime check. Run with Electron and a disposable user-data-dir.
const { app, utilityProcess } = require('electron')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')

async function smoke() {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-core-electron-'))
  const child = utilityProcess.fork(join(__dirname, 'entry.mts'), [], { serviceName: 'Core test' })
  const exit = once(child, 'exit')
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; child.kill() }, 5000)
  const next = async () => (await once(child, 'message', { signal: AbortSignal.timeout(5000) }))[0]
  try {
    const hello = await next()
    assert.equal(hello.type, 'hello')
    child.postMessage({ ...hello, type: 'init', data_dir: root })
    const ready = await next()
    assert.equal(ready.type, 'ready')
    assert.ok(ready.challenge === hello.challenge)
    const { instance_id } = ready
    const health = await fetch('http://127.0.0.1:' + ready.port + '/api/v2/health', {
      headers: { Authorization: 'Bearer ' + ready.read_token, 'X-Pivoom-Instance': instance_id },
    })
    assert.equal((await health.json()).status, 'running')
    child.postMessage({ type: 'ping', instance_id })
    assert.equal((await next()).type, 'pong')
    child.postMessage({ type: 'drain', instance_id })
    assert.equal((await next()).type, 'drained')
    assert.equal((await exit)[0], 0)
    assert.equal(timedOut, false, 'child failed to exit on drain')
    console.log('Electron', process.versions.electron, 'utilityProcess handshake, HTTP, heartbeat and drain OK')
  } finally {
    clearTimeout(timer)
    if (child.pid) child.kill()
    await exit
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

app.disableHardwareAcceleration()
app.whenReady().then(smoke).then(() => app.exit(0), err => {
  console.error(err.name, err.code, err.stack?.split('\n').find(line => line.includes('electron-smoke.cjs')))
  app.exit(1)
})
