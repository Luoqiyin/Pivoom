// Real Antigravity desktop link, used only while the user's desktop.link switch is on.
// The only file read is the running language server's own discovery file. Its token
// stays in a retained buffer, is zeroed on stop, and is never logged or returned.
import { request } from 'node:http'
import type { ClientRequest } from 'node:http'
import { runApprovalShapeProbe } from './approval-probe.mts'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DesktopService } from './desktop-link.mts'
import { singleCheck } from './desktop-task.mts'

type Outcome = 'connected' | 'app_not_running' | 'unreachable'
type Scope = Pick<Parameters<DesktopService>[0], 'signal' | 'retain'>
type Check = (scope: Scope) => Promise<Outcome>
type RpcReply = { status: number; body: unknown }
type Found = { httpPort: number; token: Buffer; path: string }

export type AntigravityDesktopOptions = {
  daemonDir?: string
  // Only an isolated test build sets this, with a disposable test conversation.
  probeCascadeId?: string
  probeText?: string
  timeoutMs?: number
  pollMs?: number
  /** How often a connected link looks whether the program is still there. */
  watchMs?: number
}

export const ANTIGRAVITY_PROBE_TEXT = '枢间桌面联动真实连接验证（合成消息，不含个人信息）。请只回复：收到'

const RPC = '/exa.language_server_pb.LanguageServerService/'
const MAX_REPLY = 4 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const ANTIGRAVITY_METADATA = Object.freeze({ ideName: 'antigravity', extensionName: 'antigravity', locale: 'en', ideVersion: 'unknown' })
const METADATA = ANTIGRAVITY_METADATA

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function daemonDirectory(options: AntigravityDesktopOptions): string {
  return options.daemonDir ?? process.env.PIVOOM_ANTIGRAVITY_DAEMON_DIR ?? join(homedir(), '.gemini', 'antigravity', 'daemon')
}

// Only the newest `hub_<port>.json` discovery file is opened; an older one is
// never a fallback. A file left by a dead process names no running service.
function findService(dir: string): Found | Outcome {
  let names: string[]
  try {
    names = readdirSync(dir).filter(name => /^hub_\d+\.json$/.test(name))
  } catch {
    return 'app_not_running'
  }
  const files: { path: string; mtime: number }[] = []
  for (const name of names) {
    try {
      const path = join(dir, name)
      const stat = statSync(path)
      if (stat.isFile()) files.push({ path, mtime: stat.mtimeMs })
    } catch { /* a file that vanished is not a candidate */ }
  }
  files.sort((a, b) => b.mtime - a.mtime || (a.path < b.path ? 1 : -1))
  return files[0] ? readService(files[0].path) : 'app_not_running'
}

function readService(path: string): Found | Outcome {
  let raw: Buffer
  try { raw = readFileSync(path) } catch { return 'unreachable' }
  let parsed: unknown
  try {
    const text = raw.toString('utf8')
    raw.fill(0)
    parsed = JSON.parse(text)
  } catch {
    raw.fill(0)
    return 'unreachable'
  }
  if (!record(parsed)) return 'unreachable'
  const pid = parsed.pid
  if (typeof pid !== 'number' || !alive(pid)) return 'app_not_running'
  const port = parsed.httpPort
  const csrf = parsed.csrfToken
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return 'unreachable'
  if (typeof csrf !== 'string' || csrf.length === 0) return 'unreachable'
  const token = Buffer.from(csrf, 'utf8')
  // Do not keep the string-valued copies of the credential around in `parsed`.
  delete parsed.csrfToken
  return { httpPort: port, token, path }
}

/** Whether the program this link was made with still runs. A file caught half written says nothing. */
function stillRuns(found: Found): boolean {
  if (!existsSync(found.path)) return false
  const seen = readService(found.path)
  if (typeof seen === 'string') return seen !== 'app_not_running'
  const same = seen.httpPort === found.httpPort && seen.token.equals(found.token)
  seen.token.fill(0)
  return same
}

function rpc(found: Found, method: string, payload: Record<string, unknown>, signal: AbortSignal): Promise<RpcReply> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('aborted'))
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    let settled = false
    let req: ClientRequest
    const settle = (finish: () => void) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', abort)
      // The request body can contain staged attachment bytes encoded for this one send.
      body.fill(0)
      finish()
    }
    const abort = () => {
      req.destroy()
      settle(() => reject(new Error('aborted')))
    }
    try {
      req = request({
        host: '127.0.0.1',
        port: found.httpPort,
        path: RPC + method,
        method: 'POST',
        agent: false,
        signal,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          'Connect-Protocol-Version': '1',
          'X-Codeium-Csrf-Token': found.token.toString('utf8'),
        },
      }, res => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > MAX_REPLY) {
            req.destroy()
            settle(() => reject(new Error('too_large')))
            return
          }
          chunks.push(chunk)
        })
        res.on('end', () => settle(() => {
          let parsed: unknown
          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* judged by status */ }
          resolve({ status: res.statusCode ?? 0, body: parsed })
        }))
        res.on('error', () => settle(() => reject(new Error('response_failed'))))
        res.on('aborted', () => settle(() => reject(new Error('aborted'))))
      })
    } catch {
      settle(() => reject(new Error('request_failed')))
      return
    }
    req.on('error', () => settle(() => reject(new Error('request_failed'))))
    signal.addEventListener('abort', abort, { once: true })
    if (signal.aborted) return abort()
    req.end(body)
  })
}

function ok(reply: RpcReply): boolean {
  return reply.status >= 200 && reply.status < 300
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) return resolve()
    const done = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

function completedReply(step: unknown): boolean {
  if (!record(step)) return false
  if (step.type !== 'CORTEX_STEP_TYPE_PLANNER_RESPONSE' || step.status !== 'CORTEX_STEP_STATUS_DONE') return false
  const reply = step.plannerResponse
  return record(reply) && typeof reply.response === 'string' && reply.response.trim().length > 0
}

// The check is called only from DesktopLinks' enabled branch (via singleCheck).
// With a configured probe it sends exactly one synthetic message to that
// disposable conversation and waits for a new, completed native reply. Without
// one it only confirms an authenticated, live desktop language service.
export function antigravityCheck(options: AntigravityDesktopOptions = {}): Check {
  return async ({ signal, retain }) => {
    if (signal.aborted) return 'unreachable'
    const found = findService(daemonDirectory(options))
    if (typeof found === 'string') return found
    retain(found.token)
    const probe = options.probeCascadeId?.trim()
    try {
      if (probe !== undefined) {
        if (!UUID.test(probe)) return 'unreachable'
        const meta = await rpc(found, 'GetConversationMetadata', { conversationId: probe }, signal)
        if (!ok(meta) || !record(meta.body)) return 'unreachable'
        const before = meta.body.numSteps
        if (typeof before !== 'number' || !Number.isSafeInteger(before) || before < 0) return 'unreachable'
        const text = options.probeText ?? ANTIGRAVITY_PROBE_TEXT
        if (typeof text !== 'string' || text.trim().length === 0) return 'unreachable'
        const sent = await rpc(found, 'SendUserCascadeMessage', {
          metadata: METADATA,
          cascadeId: probe,
          items: [{ text }],
          deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_WHEN_IDLE',
        }, signal)
        if (!ok(sent)) return 'unreachable'
        // One send only. A failed or unconfirmed write is never repeated.
        while (!signal.aborted) {
          const steps = await rpc(found, 'GetCascadeTrajectorySteps', { cascadeId: probe, stepOffset: before }, signal)
          if (!ok(steps)) return 'unreachable'
          if (record(steps.body) && Array.isArray(steps.body.steps) && steps.body.steps.some(completedReply)) return 'connected'
          await pause(options.pollMs ?? 500, signal)
        }
        return 'unreachable'
      }
      const status = await rpc(found, 'GetUserStatus', { metadata: METADATA }, signal)
      return ok(status) && record(status.body) && record(status.body.userStatus) ? 'connected' : 'unreachable'
    } catch {
      return 'unreachable'
    }
  }
}

// Production wiring: only DesktopLinks.change(enabled:true) invokes this service.
export function antigravityDesktopService(options: AntigravityDesktopOptions = {}): DesktopService {
  return singleCheck(antigravityCheck(options), options.timeoutMs ?? 90000)
}

type RequestFailure = 'not_connected' | 'connection_lost' | 'request_failed' | 'response_failed' | 'too_large'

/** A closed transport failure. Product operations map this to core errors or unknown-outcome results. */
export class AntigravityRequestError extends Error {
  code: RequestFailure
  constructor(code: RequestFailure) {
    super(code)
    this.code = code
  }
}

/** A model as the desktop app lists it. ref is what it wants back, opaque to us. */
export type AntigravityModel = { id: string; name: string; ref: unknown; isDefault: boolean }

function desktopModels(body: unknown, chosen: unknown): AntigravityModel[] {
  const root = record(body) ? body : null
  const status = root && record(root.userStatus) ? root.userStatus : null
  const data = status && record(status.cascadeModelConfigData) ? status.cascadeModelConfigData
    : root && record(root.cascadeModelConfigData) ? root.cascadeModelConfigData : null
  const list = data && Array.isArray(data.clientModelConfigs) ? data.clientModelConfigs.filter(record) : []
  const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200
  return list.filter(item => item.disabled !== true && text(item.modelId) && text(item.label) && (text(item.modelOrAlias) || record(item.modelOrAlias)))
    .map(item => ({ id: item.modelId as string, name: item.label as string, ref: JSON.parse(JSON.stringify(item.modelOrAlias)),
      isDefault: JSON.stringify(item.modelOrAlias) === JSON.stringify(chosen) }))
}

// Only the model alias is kept from GetUserStatus's in-memory response, never the account data.
function requestedModelAlias(body: unknown): unknown {
  const root = record(body) ? body : null
  const status = root && record(root.userStatus) ? root.userStatus : null
  const data = status && record(status.cascadeModelConfigData) ? status.cascadeModelConfigData
    : root && record(root.cascadeModelConfigData) ? root.cascadeModelConfigData : null
  if (!data) return null
  const valid = (value: unknown): boolean => (typeof value === 'string' && value.length > 0 && value.length <= 200)
    || (record(value) && Object.keys(value).length > 0)
  const list = Array.isArray(data.clientModelConfigs) ? data.clientModelConfigs.filter(record) : []
  const override = record(data.defaultOverrideModelConfig) ? data.defaultOverrideModelConfig.modelOrAlias : undefined
  let chosen: unknown = null
  if (valid(override) && !list.some(item => item.modelOrAlias === override && item.disabled === true)) chosen = override
  else {
    const enabled = list.filter(item => item.disabled !== true && valid(item.modelOrAlias))
    const pick = enabled.find(item => item.isRecommended === true) ?? enabled[0]
    if (pick) chosen = pick.modelOrAlias
  }
  if (chosen === null) return null
  try { return JSON.parse(JSON.stringify(chosen)) } catch { return null }
}

type ActiveGeneration = {
  httpPort: number
  token: Buffer
  path: string
  signal: AbortSignal
  generation: number
  requestedModel: unknown
  models: AntigravityModel[]
}

/**
 * Production desktop connection. It reports the same handshake as antigravityDesktopService,
 * then stays alive while DesktopLinks holds the switch on, serving product RPCs only on the
 * token retained for this generation. Closing the switch aborts in-flight requests, clears
 * the token and invalidates this generation before any later call can use it.
 */
export class AntigravityDesktopRuntime {
  #options: AntigravityDesktopOptions
  #service: DesktopService
  #active: ActiveGeneration | null = null
  #generation = 0
  #disconnectListeners = new Set<() => void>()
  #connectListeners = new Set<() => void>()

  constructor(options: AntigravityDesktopOptions = {}) {
    this.#options = options
    this.#service = scope => this.#run(scope)
  }

  get service(): DesktopService { return this.#service }
  get connected(): boolean { return !!this.#active && !this.#active.signal.aborted }
  get generation(): number { return this.connected ? this.#active!.generation : 0 }
  /** A fresh config object for a brand-new conversation's first send; null if status gave no model. */
  get defaultCascadeConfig(): { plannerConfig: { requestedModel: unknown } } | null {
    if (!this.connected || this.#active!.requestedModel === null) return null
    return { plannerConfig: { requestedModel: this.#active!.requestedModel } }
  }
  /** The models the desktop app offered when it was linked. */
  get models(): AntigravityModel[] { return this.connected ? this.#active!.models : [] }
  /** Called after a connection generation ends (switch off, closed link, or failed handshake). */
  onDisconnect(listener: () => void): () => void {
    this.#disconnectListeners.add(listener)
    return () => this.#disconnectListeners.delete(listener)
  }
  /** Called after a new generation is connected and requests can be made. */
  onConnect(listener: () => void): () => void {
    this.#connectListeners.add(listener)
    return () => this.#connectListeners.delete(listener)
  }

  async request(method: string, payload: Record<string, unknown>): Promise<RpcReply> {
    const active = this.#active
    if (!active || active.signal.aborted) throw new AntigravityRequestError('not_connected')
    try {
      return await rpc(active, method, payload, active.signal)
    } catch (err) {
      if (active.signal.aborted || (err instanceof Error && err.message === 'aborted')) throw new AntigravityRequestError('connection_lost')
      const message = err instanceof Error ? err.message : ''
      if (message === 'request_failed' || message === 'response_failed' || message === 'too_large') throw new AntigravityRequestError(message)
      throw new AntigravityRequestError('response_failed')
    }
  }

  async #run({ signal, retain, report }: Parameters<DesktopService>[0]): Promise<void> {
    if (signal.aborted) return
    const found = findService(daemonDirectory(this.#options))
    if (typeof found === 'string') { report(found); return }
    retain(found.token)
    const task = new AbortController()
    const abort = () => task.abort()
    signal.addEventListener('abort', abort, { once: true })
    let timer: NodeJS.Timeout | undefined = setTimeout(() => task.abort(), this.#options.timeoutMs ?? 90000)
    let assigned: ActiveGeneration | null = null
    let watch: NodeJS.Timeout | undefined
    try {
      const status = await rpc(found, 'GetUserStatus', { metadata: METADATA }, task.signal)
      if (signal.aborted) return
      if (!ok(status) || !record(status.body) || !record(status.body.userStatus)) { report('unreachable'); return }
      clearTimeout(timer)
      timer = undefined
      const requestedModel = requestedModelAlias(status.body)
      assigned = {
        httpPort: found.httpPort, token: found.token, path: found.path, signal: task.signal,
        generation: ++this.#generation, requestedModel, models: desktopModels(status.body, requestedModel),
      }
      this.#active = assigned
      report('connected')
      for (const listener of this.#connectListeners) {
        try { listener() } catch { /* a member listener cannot break link setup */ }
      }
      const probeReport = process.env.PIVOOM_ANTIGRAVITY_APPROVAL_PROBE_REPORT?.trim()
      if (probeReport) {
        void runApprovalShapeProbe({
          request: (method, payload) => this.request(method, payload),
          reportPath: probeReport,
          titleHint: process.env.PIVOOM_ANTIGRAVITY_APPROVAL_PROBE_TITLE?.trim() || undefined,
        }).catch(() => { /* the read-only probe never affects the live link */ })
      }
      // Closing or restarting the program ends this link; the switch then looks for the new one.
      watch = setInterval(() => { if (!task.signal.aborted && !stillRuns(found)) report('app_not_running') }, this.#options.watchMs ?? 5000)
      watch.unref()
      await new Promise<void>(resolve => {
        if (task.signal.aborted) resolve()
        else task.signal.addEventListener('abort', () => resolve(), { once: true })
      })
    } catch {
      if (!signal.aborted) report('unreachable')
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      clearInterval(watch)
      signal.removeEventListener('abort', abort)
      const wasCurrent = assigned !== null && this.#active === assigned
      if (wasCurrent) this.#active = null
      found.token.fill(0)
      if (assigned === null || wasCurrent) {
        for (const listener of this.#disconnectListeners) {
          try { listener() } catch { /* a cleanup listener cannot break link teardown */ }
        }
      }
    }
  }
}
