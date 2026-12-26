// WorkBuddy has no command line on its free plan, so its members work in a conversation the person opened in
// Pivoom's folder and said a word in. See workbuddy-host.mts for how words get there and back.
//
// Its terms keep the free plan to non-commercial use. A member on it starts with nothing: `optIn` leaves it out of
// every room until the user lets it in there, and a room for making money cannot (places.mts).
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { statSync } from 'node:fs'
import { CoreError } from './storage.mts'
import { registerCli, registerDesktop, platformNames, type CliContext, type DesktopTransport } from './platform-registry.mts'
import { WorkBuddyHost, type Outcome } from './workbuddy-host.mts'

const PLATFORM = 'workbuddy'
platformNames.set(PLATFORM, 'WorkBuddy')
const POLL_MS = 500

// One host per data folder; a member finds its own by the folder its conversations live in.
const hosts = new Map<string, WorkBuddyHost>()
export function workBuddyHost(root: string, make?: () => WorkBuddyHost) {
  let host = hosts.get(root)
  if (!host) hosts.set(root, host = make?.() ?? new WorkBuddyHost())
  return host
}
const hostAt = (folder: string) => [...hosts.values()].find((host) => host.folder === folder)
/** Which conversations already belong to a member. Set by the core, which knows. */
export const bound = new WeakMap<WorkBuddyHost, (session: string) => boolean>()
export const freeConversation = (host: WorkBuddyHost) => host.waiting().find((session) => !bound.get(host)?.(session)) ?? null

type Callbacks = { update?(update: unknown): void; away?(on: boolean): void; modelObserved?(report: { model: string; effort: null }): void }
export class WorkBuddyClient {
  readonly imageSupport = false
  readonly imageSupportSource = 'transport'
  readonly nativePermissions = { status: 'unknown' as const, mode: null, applied_tier: null, asks: null }
  /** Whether the conversation is there to be spoken to; words wait in Pivoom until it is. */
  away = false
  #host: WorkBuddyHost
  #session: string
  #callbacks: Callbacks
  #timer: ReturnType<typeof setInterval> | null = null
  #running: string | null = null // the id its words carry there; an attempt may take several
  #since = 0
  constructor(binding: { cwd: string; session_ref: string }, callbacks: Callbacks) {
    const host = hostAt(binding.cwd)
    if (!host) throw Error('platform_unavailable')
    this.#host = host; this.#session = binding.session_ref; this.#callbacks = callbacks
  }
  async load() {
    // Just after a start everything is still being looked at, and a turn from before may be about to end.
    const until = Date.now() + 45_000
    while (this.#host.on && this.#host.state(this.#session) === 'working' && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    const last = this.#host.last(this.#session)
    if (last) {
      this.#callbacks.update?.({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: last.prompt } })
      if (last.answer.text) this.#callbacks.update?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: last.answer.text } })
    }
    this.away = this.#host.state(this.#session) === 'away'
    this.#timer = setInterval(() => this.#look(), POLL_MS)
    this.#timer.unref?.()
  }
  #look() {
    const gone = !this.#running && this.#host.state(this.#session) === 'away'
    if (!gone) this.#since = 0
    else if (!this.#since) this.#since = Date.now()
    // Between two turns the conversation is out of reach for a moment.
    const away = gone && (this.away || Date.now() - this.#since > this.#host.patience)
    if (away === this.away) return
    this.away = away
    this.#callbacks.away?.(away)
  }
  async prompt(text: string, _attempt: string, images: unknown[] = []) {
    if (images.length) throw Error('image_unsupported')
    const id = this.#running = randomUUID()
    try { return this.#ended(await this.#host.send(this.#session, id, text)) } finally { this.#running = null }
  }
  #ended(outcome: Outcome) {
    if (outcome.state === 'not_sent') { this.away = true; return { stopReason: 'not_sent' } }
    if (outcome.state === 'cancelled') return { stopReason: 'cancelled' }
    if (outcome.state === 'unknown') return { stopReason: 'conversation_' + outcome.why }
    const { text, model, used } = outcome.answer
    this.#callbacks.update?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    if (model) this.#callbacks.modelObserved?.({ model, effort: null })
    if (used) this.#callbacks.update?.({ sessionUpdate: 'usage_update', used, size: null })
    return { stopReason: 'end_turn' }
  }
  cancel() { if (this.#running) this.#host.cancel(this.#running) }
  async close() { if (this.#timer) clearInterval(this.#timer); this.#timer = null; this.cancel() }
}

registerCli(PLATFORM, {
  optIn: true,
  executable: (_root, configured) => configured && isAbsolute(configured) && statSync(configured, { throwIfNoEntry: false })?.isFile() ? configured : undefined,
  // Conversations are the person's to open; there is nothing to choose from here.
  list: async () => [],
  async create({ root }: CliContext) {
    const host = workBuddyHost(root)
    if (!host.on) throw new CoreError('desktop_off', 409)
    const session_ref = freeConversation(host)
    if (!session_ref) throw new CoreError('conversation_needed', 409)
    return { session_ref, cwd: host.folder }
  },
  live: (cwd, session) => hostAt(cwd)?.state(session) !== 'away',
  free: (root) => !!freeConversation(workBuddyHost(root)),
  adapter: (binding, callbacks) => new WorkBuddyClient(binding, callbacks),
  limits: ['non_commercial', 'own_permissions', 'stops_there'],
})

const unsupported = () => { throw new CoreError('unavailable', 409) }
// Only the switch, its risk question and its memory across starts. Members are not carried by it.
export function workBuddySwitch(host: WorkBuddyHost): DesktopTransport {
  return {
    nativeApprovalPolicy: 'notify_only', canCreate: false, canRename: false, awayReason: 'no_conversation',
    service({ signal, report }) {
      const outcome = host.install()
      if (outcome === 'absent') return report('app_not_running')
      if (outcome === 'unreadable') return report('settings_unreadable')
      host.start()
      signal.addEventListener('abort', () => host.stop(), { once: true })
      report('connected')
    },
    turnedOff() { host.stop(true); host.uninstall() },
    availability: () => host.on && host.waiting().length > 0,
    inventory: async () => [],
    create: async () => unsupported(), rename: async () => unsupported(), send: async () => unsupported(),
    watch(listener) {
      let was = false
      return host.watch(() => { const now = host.on && host.waiting().length > 0; if (now !== was) listener(was = now) })
    },
    cancel() {},
  }
}
registerDesktop(PLATFORM, ({ dataDir }) => workBuddySwitch(workBuddyHost(dataDir)))
