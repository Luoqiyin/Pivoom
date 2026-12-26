// Private child entry for both Electron utilityProcess and Node fork.
// Secrets never pass through argv, environment variables, stdout or a discovery file.
import { randomBytes } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { isLanguage } from './language.mts'
import { CoreError } from './storage.mts'
import type { Init, Command } from './host.mts'
import { openHost, object } from './host.mts'
import { antigravityDesktopService, AntigravityDesktopRuntime } from './desktop-antigravity.mts'

// Only Electron utilityProcess has parentPort. Node's fork delivers the
// same untrusted envelope directly, without a MessageEvent wrapper.
interface ParentPort {
  postMessage(data:object):void
  on(event:'message',listener:(message:{data:unknown})=>void):void
  on(event:'close',listener:()=>void):void
}
const port = (process as NodeJS.Process & {parentPort?:ParentPort}).parentPort
const protocol = 1
const challenge = randomBytes(32).toString('base64url')
let phase = 'hello'
let start:ReturnType<typeof openHost>|undefined
let host:Awaited<ReturnType<typeof openHost>>|undefined
let timer:NodeJS.Timeout

function post(data:object) {
  if (port) port.postMessage(data)
  else if (process.connected) process.send?.(data, (err:Error|null) => { if (err) void drain() })
}

function finish(data:object, status:number) {
  process.exitCode = status
  if (port) {
    // Electron's parentPort can keep the utility process alive even after
    // the last message listener is removed. The ledger is already closed.
    setImmediate(() => process.exit(status))
    try { port.postMessage(data) } catch { /* parent closed before drain finished */ }
  } else if (process.connected) {
    process.send?.(data, () => { if (process.connected) process.disconnect?.() })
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

function init(msg:unknown):msg is Init {
  return object(msg) && msg.type==='init' && msg.protocol===protocol && msg.challenge===challenge &&
    typeof msg.data_dir==='string' && isAbsolute(msg.data_dir) &&
    (msg.language===undefined || isLanguage(msg.language)) &&
    (msg.legacy_path==null || typeof msg.legacy_path==='string') &&
    (msg.agy==null || object(msg.agy)) &&
    (msg.bindings==null || (Array.isArray(msg.bindings) && msg.bindings.every(object))) &&
    (msg.routing==null || (Array.isArray(msg.routing) && msg.routing.every(object))) &&
    (msg.install_plugins===undefined || typeof msg.install_plugins==='boolean') &&
    (msg.browser===undefined || typeof msg.browser==='boolean') &&
    (msg.archive_dir===undefined || (typeof msg.archive_dir==='string' && isAbsolute(msg.archive_dir))) &&
    (msg.platform_paths===undefined || (object(msg.platform_paths) &&
      Object.values(msg.platform_paths).every(path=>typeof path==='string')))
}

// Validate the command envelope here. Payload semantics
// (including optional fields and replay checks) belong to the specific handler.
const commands = new Set([
  'control','work.control','permission.mode','permission.decide','listAllowed','revokeAllowed',
  'room.visibility','room.delete','member.connect','member.disconnect','member.renew','platform.sessions','desktop.link',
  'session.allow','session.revoke','session.assign','folder.set','customization.write','memory.change','memory.settings','platform.paths','language.set','usage.key','browser.result','browser.news','archive.place',
  'place.set','room.money','conversation.release',
])

function envelope(msg:unknown):msg is Command {
  return object(msg) && typeof msg.type==='string' && typeof msg.instance_id==='string'
}

// A disconnect may have started draining while openHost was awaited.
const closing=()=>phase==='closing'

async function receive(msg:unknown) {
  if (phase === 'hello') {
    phase = 'starting'
    clearTimeout(timer)
    try {
      if (!init(msg)) {
        throw new CoreError('bad_handshake')
      }
      // The real desktop link is started only by an enabled desktop.link command.
      // A disposable test conversation is set only for an isolated test build.
      const probeCascadeId = process.env.PIVOOM_ANTIGRAVITY_PROBE_CASCADE?.trim() || undefined
      const desktopRuntime = probeCascadeId ? undefined : new AntigravityDesktopRuntime()
      const desktopService = probeCascadeId ? antigravityDesktopService({ probeCascadeId }) : desktopRuntime!.service
      start = openHost(msg, {
        notify: post, desktopService, ...(desktopRuntime ? { desktopRuntime } : {}), waitDesktopLink: true,
      })
      host = await start
      if (closing()) return
      phase = 'ready'
      watchdog()
      post({ type: 'ready', protocol, challenge, ...host.keys })
    } catch (err) {
      phase = 'closing'
      finish({ type: 'error', code: err instanceof CoreError ? err.message : 'startup_failed' }, 1)
    }
    return
  }
  if (phase !== 'ready' || !host || !envelope(msg) || msg.instance_id !== host.keys.instance_id) return
  if (commands.has(msg.type)) {
    const reply = { type: 'command.result', command_id: msg.command_id, instance_id: host.keys.instance_id }
    try {
      post({ ...reply, ok: true, result: await host.command(msg) })
    } catch (err) { post({ ...reply, ok: false, error: err instanceof CoreError ? err.message : 'control_failed' }) }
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
