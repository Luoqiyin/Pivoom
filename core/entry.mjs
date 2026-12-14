// Private child entry for both Electron utilityProcess and Node fork.
// Secrets never pass through argv, environment variables, stdout or a discovery file.
import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { CoreError } from './storage.mjs'
import { openHost } from './host.mjs'

const port = process.parentPort
const protocol = 1
const challenge = randomBytes(32).toString('base64url')
let phase = 'hello'
let start
let host
let timer

function post(data) {
  if (port) port.postMessage(data)
  else if (process.connected) process.send(data, err => { if (err) void drain() })
}

function finish(data, status) {
  process.exitCode = status
  if (port) {
    // Electron's parentPort can keep the utility process alive even after
    // the last message listener is removed. The ledger is already closed.
    setImmediate(() => process.exit(status))
    try { port.postMessage(data) } catch { /* parent closed before drain finished */ }
  } else if (process.connected) {
    process.send(data, () => { if (process.connected) process.disconnect() })
  }
}

async function drain() {
  if (phase === 'closing') return
  phase = 'closing'
  clearTimeout(timer)
  try {
    if (start) await (await start).close()
    finish({ type: 'drained', instance_id: host?.keys.instance_id }, 0)
  } catch {
    finish({ type: 'error', code: 'shutdown_failed' }, 1)
  }
}

// The shell has been silent for a minute: it is gone. Counted in short steps, because a computer that slept lets one
// long timer run out the moment it wakes, before the shell could say anything.
const silence = 60000
function watchdog() {
  clearTimeout(timer)
  const step = silence / 12
  let left = silence
  let last = Date.now()
  const tick = () => {
    const now = Date.now()
    left -= Math.min(now - last, step * 2)
    last = now
    if (left <= 0) return drain()
    timer = setTimeout(tick, step)
  }
  timer = setTimeout(tick, step)
}

async function receive(msg) {
  if (phase === 'hello') {
    phase = 'starting'
    clearTimeout(timer)
    try {
      if (msg?.type !== 'init' || msg.protocol !== protocol || msg.challenge !== challenge ||
          typeof msg.data_dir !== 'string' || !isAbsolute(msg.data_dir)) {
        throw new CoreError('bad_handshake')
      }
      start = openHost(msg, { notify: post })
      host = await start
      if (phase === 'closing') return
      phase = 'ready'
      watchdog()
      post({ type: 'ready', protocol, challenge, ...host.keys })
    } catch (err) {
      phase = 'closing'
      finish({ type: 'error', code: err instanceof CoreError ? err.message : 'startup_failed' }, 1)
    }
    return
  }
  if (phase !== 'ready' || msg?.instance_id !== host.keys.instance_id) return
  if (['control','permission.mode','permission.decide','member.connect','member.disconnect','member.renew','platform.sessions','session.allow','session.revoke','memory.change','memory.settings'].includes(msg.type)) {
    const reply = { type: 'command.result', command_id: msg.command_id, instance_id: host.keys.instance_id }
    try { post({ ...reply, ok: true, result: await host.command(msg) }) }
    catch (err) { post({ ...reply, ok: false, error: err instanceof CoreError ? err.message : 'control_failed' }) }
    return
  }
  if (msg.type === 'drain') return drain()
  if (msg.type === 'ping') {
    watchdog()
    post({ type: 'pong', instance_id: host.keys.instance_id })
  }
}

if (!port && !process.send) {
  process.exitCode = 1
} else {
  if (port) {
    port.on('message', event => receive(event.data))
    port.on('close', drain)
  } else {
    process.on('message', receive)
    process.on('disconnect', drain)
  }
  process.once('SIGTERM', drain)
  process.once('SIGINT', drain)
  timer = setTimeout(() => receive(null), 30000)
  post({ type: 'hello', protocol, challenge })
}
