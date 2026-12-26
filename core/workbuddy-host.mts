// WorkBuddy takes words from outside at one point only: as a turn ends, its Stop hook may hand it the next ones.
// So Pivoom adds one Stop hook. In Pivoom's own folder, and only while the user has the link on, it leaves a short
// note that the turn ended and then waits, without any model at work, until there are words for that conversation.
// Everything else happens on this side: reading the finished answer, and knowing whether anybody still waits.
// Nothing of WorkBuddy's own is read but the record of a conversation that waits here; its sign-in never is.
import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

const HOLD = 10 * 60_000 // How long a conversation keeps waiting while Pivoom is closed, so a restart or an update finds it again.
const AWAY = 15_000     // Between two turns it is out of reach for a moment.
const START = 30_000     // A conversation that just answered is back within a few seconds.
const QUIET = 15 * 60_000 // A turn that writes nothing for this long is not waited for any more.
const ref = /^[A-Za-z0-9-]{8,100}$/
const MARK = '.pivoom-workbuddy'

/** Run by WorkBuddy in the shell it starts itself. Sourced, so ending that shell ends the wait; `read` on a pipe
 *  nobody writes to waits without starting a program each time. A file that cannot be read once may be on its way. */
export const WAIT_SCRIPT = `# Pivoom: hands messages to a WorkBuddy conversation opened in Pivoom's folder.
# Anywhere else, and while the link in Pivoom is off, it leaves at once. It keeps nothing of what is said.
[ -f "$b/on" ] || exit 0
p=$(cat)
f() { v=\${p#*\\"$1\\":\\"}; [ "$v" = "$p" ] && v= || v=\${v%%\\"*}; }
f cwd; c=\${v//\\\\\\\\//}; f session_id; s=$v
case $p in *'"Stop"'*) ;; *) exit 0;; esac
case $s in ''|*[!A-Za-z0-9-]*) exit 0;; esac
[ -n "$c" ] && [ -f "$c/${MARK}" ] || exit 0
w=$$; [ -r /proc/$$/winpid ] && read -r w < /proc/$$/winpid
m=$s.$w-$RANDOM$RANDOM
printf '%s\\n%s' "$w" "$p" > "$b/tmp/$m" && mv "$b/tmp/$m" "$b/wait/$m" || exit 0
coproc q { cat; }
exec 8<&\${q[0]}
k=0
while [ $k -lt 4 ]; do
  if read -r u < "$b/on" && [ -f "$b/wait/$m" ]; then k=0; [ "$EPOCHSECONDS" -lt "$u" ] || break; else k=$((k+1)); fi
  if [ -f "$b/say/$m" ] && mv "$b/say/$m" "$b/took/$m"; then cat "$b/took/$m"; break; fi
  read -rt 0.5 -u 8 u
done 2>/dev/null
rm -f "$b/wait/$m"
exit 0
`

const read = (path: string) => { try { return readFileSync(path, 'utf8') } catch { return null } }
const parse = (text: string | null): any => { try { return JSON.parse(text ?? '') } catch { return null } }
const drop = (path: string) => { try { rmSync(path, { force: true }) } catch {} }
// Signal 0 only asks whether the process is there; Node ends nothing with it.
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (error: any) { return error?.code === 'EPERM' } }
const words = (content: unknown) => (Array.isArray(content) ? content : [content]).map((part) => typeof part === 'string' ? part : part?.text ?? '').join('')
const mark = (id: string) => `[Pivoom ${id}]`

function tail(path: string, max = 8 * 1024 * 1024) {
  const { size } = statSync(path), length = Math.min(size, max), bytes = Buffer.alloc(length), file = openSync(path, 'r')
  try { readSync(file, bytes, 0, length, size - length) } finally { closeSync(file) }
  return bytes.toString('utf8').split('\n')
}
export interface Answer { found: boolean; text: string | null; model: string | null; used: number | null }
/** The last words after ours. Somebody else's in between end it: what follows then answers them. */
export function answerIn(path: string, id: string, session: string): Answer {
  const now: Answer = { found: false, text: null, model: null, used: null }
  let other = false
  for (const line of tail(path)) {
    const row = parse(line)
    if (row?.type !== 'message' || (row.sessionId && row.sessionId !== session)) continue
    if (row.role === 'user') {
      if (words(row.content).includes(mark(id))) { Object.assign(now, { found: true, text: null }); other = false }
      else if (now.found) other = true
    } else if (row.role === 'assistant' && now.found && !other) {
      const text = words(row.content).trim()
      if (!text) continue
      const { model, requestModelId } = row.providerData ?? {}, used = usedBy(row)
      Object.assign(now, { text, model: typeof model === 'string' ? model : typeof requestModelId === 'string' ? requestModelId : now.model, used: used ?? now.used })
    }
  }
  return now
}
/** What the conversation held at that answer. The record keeps it in one of a few places. */
function usedBy(row: any): number | null {
  for (const usage of [row.providerData?.usage, row.message?.usage, row.usage, row.providerData?.rawUsage]) {
    const total = usage?.totalTokens ?? usage?.total_tokens ?? (usage?.input_tokens ?? NaN) + (usage?.output_tokens ?? NaN)
    if (Number.isSafeInteger(total) && total > 0) return total
  }
  return null
}

/**
 * Every process from the waiting shell up to WorkBuddy. Closing one in the middle leaves the shell behind, waiting for
 * nobody. The shells end once the words are handed over; WorkBuddy's own are there for as long as it works on them.
 */
export interface Chain { shells: number[]; app: number[] }
export const chainOf = (pid: number): Promise<Chain> => new Promise((resolve) => {
  if (process.platform !== 'win32') return resolve({ shells: [pid], app: [] })
  const shell = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', `$p=${pid};$all=@();$own=@();$keep=0;for($i=0;$i -lt 16 -and $p;$i++){$x=Get-CimInstance Win32_Process -Filter "ProcessId=$p" -Property Name,ParentProcessId;if(!$x){break};$all+=$p;if($x.Name -like 'workbuddy*'){$own+=$p;$keep=$all.Count};$p=$x.ParentProcessId};if($keep){($all[0..($keep-1)] -join ',')+'/'+($own -join ',')}`],
    { windowsHide: true, timeout: 20_000, encoding: 'utf8' }, (_error, out) => {
      const [all = [], app = []] = String(out ?? '').trim().split('/').map((part) => part.split(',').map(Number).filter(Boolean))
      resolve({ shells: all.filter((one) => !app.includes(one)), app })
    })
})

interface Limits { start: number; quiet: number; hold: number; away: number }
export type Outcome =
  | { state: 'answered'; answer: Answer }
  /** Surely never handed over. */
  | { state: 'not_sent' }
  /** Handed over. quiet: nothing was written for a long time. closed: WorkBuddy went away. unclear: the turn ended without an answer to it. */
  | { state: 'unknown'; why: 'quiet' | 'closed' | 'unclear' }
  | { state: 'cancelled'; sent: boolean }

interface Slot { key: string; session: string; pids: Chain | null; transcript: string; since: number }
interface Going { id: string; session: string; key: string | null; app: number[]; transcript: string; size: number; at: number }

export class WorkBuddyHost {
  readonly root: string
  readonly folder: string
  readonly settings: string
  #chain: typeof chainOf
  #every: number
  #limits: Limits
  #slots = new Map<string, Slot>()
  /** What each conversation was last given and has not ended its turn on. Kept on disk, so a restart does not lose it. */
  #going = new Map<string, Going>()
  #transcripts = new Map<string, string>()
  #timer: ReturnType<typeof setInterval> | null = null
  #beat = 0
  #listeners = new Set<() => void>()
  #cancelled = new Set<string>()
  #active = new Set<string>()
  #line = new Map<string, Promise<void>>()
  constructor(options: { root?: string; folder?: string; settings?: string; chain?: typeof chainOf; every?: number; limits?: Partial<Limits> } = {}) {
    this.root = options.root ?? join(homedir(), '.pivoom', 'workbuddy-host')
    this.folder = options.folder ?? join(homedir(), 'Pivoom', 'WorkBuddy')
    this.settings = options.settings ?? join(homedir(), '.workbuddy', 'settings.json')
    this.#chain = options.chain ?? chainOf
    this.#every = options.every ?? 400
    this.#limits = { start: START, quiet: QUIET, hold: HOLD, away: AWAY, ...options.limits }
  }
  #at(...parts: string[]) { return join(this.root, ...parts) }
  get patience() { return this.#limits.away }
  get on() { return this.#timer !== null }

  // ---- the one entry in WorkBuddy's settings ----

  #quoted(path: string) { return `'${path.replaceAll('\\', '/').replaceAll("'", "'\\''")}'` }
  get command() { return `b=${this.#quoted(this.root)}; . ${this.#quoted(this.#at('wait.sh'))}` }
  #ours = (group: any) => Array.isArray(group?.hooks) && group.hooks.some((hook: any) => String(hook?.command).includes(this.#quoted(this.#at('wait.sh'))))
  /** absent: WorkBuddy has never been started here. unreadable: its settings are not what we know, so they stay as they are. */
  install(): 'ready' | 'installed' | 'absent' | 'unreadable' {
    if (!existsSync(join(this.settings, '..'))) return 'absent'
    for (const dir of ['wait', 'say', 'took', 'tmp']) mkdirSync(this.#at(dir), { recursive: true })
    mkdirSync(this.folder, { recursive: true })
    writeFileSync(join(this.folder, MARK), '')
    writeFileSync(this.#at('wait.sh'), WAIT_SCRIPT)
    const raw = read(this.settings), now = raw === null ? {} : parse(raw)
    if (!now || typeof now !== 'object' || Array.isArray(now) || (now.hooks !== undefined && (typeof now.hooks !== 'object' || Array.isArray(now.hooks) || !Array.isArray(now.hooks.Stop ?? [])))) return 'unreadable'
    const stops: any[] = now.hooks?.Stop ?? [], entry = { hooks: [{ type: 'command', command: this.command, timeout: 86400 }] }
    if (stops.some((group) => this.#ours(group) && JSON.stringify(group) === JSON.stringify(entry))) return 'ready'
    now.hooks = { ...now.hooks, Stop: [...stops.filter((group) => !this.#ours(group)), entry] }
    return this.#save(raw, now) ? 'installed' : 'unreadable'
  }
  /** Takes back that entry alone. Where nobody changed the file since, the very bytes from before return. */
  uninstall(): boolean {
    const raw = read(this.settings), now = parse(raw), stops = now?.hooks?.Stop
    if (!Array.isArray(stops) || !stops.some(this.#ours)) return true
    const before = read(this.#at('settings.before')), then = parse(before)
    if (then) {
      const same = { ...then, hooks: { ...then.hooks, Stop: [...(then.hooks?.Stop ?? []), stops.find(this.#ours)] } }
      if (JSON.stringify(same) === JSON.stringify(now) && this.#replace(raw, before!)) return true
    }
    const left = stops.filter((group: any) => !this.#ours(group))
    if (left.length) now.hooks.Stop = left
    else delete now.hooks.Stop
    if (!Object.keys(now.hooks).length) delete now.hooks
    return this.#save(raw, now, false)
  }
  #save(raw: string | null, next: unknown, keep = true) {
    if (keep && raw !== null) copyFileSync(this.settings, this.#at('settings.before'))
    return this.#replace(raw, JSON.stringify(next, null, 2) + (raw?.endsWith('\n') ? '\n' : ''))
  }
  /** Not where another program wrote it in the meantime. */
  #replace(raw: string | null, text: string) {
    const beside = this.settings + '.pivoom.tmp'
    try {
      writeFileSync(beside, text)
      if (read(this.settings) !== raw) return false
      renameSync(beside, this.settings)
      return true
    } catch { return false } finally { drop(beside) }
  }

  // ---- who waits ----

  start() {
    if (this.#timer) return
    for (const dir of ['wait', 'say', 'took', 'tmp']) mkdirSync(this.#at(dir), { recursive: true })
    for (const name of this.#names('say')) drop(this.#at('say', name))
    this.#going = new Map(Object.entries(parse(read(this.#at('going.json'))) ?? {}))
    this.#transcripts = new Map(Object.entries(parse(read(this.#at('records.json'))) ?? {}))
    this.#timer = setInterval(() => this.#look(), this.#every)
    this.#timer.unref?.()
    this.#beat = 0
    this.#look()
  }
  /** off: the user turned the link off, so every conversation is let go now. Otherwise they wait a little for Pivoom to come back. */
  stop(off = false) {
    if (this.#timer) clearInterval(this.#timer)
    this.#timer = null
    this.#slots.clear()
    if (off) drop(this.#at('on'))
    this.#tell()
  }
  watch(listener: () => void) { this.#listeners.add(listener); return () => { this.#listeners.delete(listener) } }
  #tell() { for (const listener of [...this.#listeners]) try { listener() } catch {} }
  #names(dir: string) { try { return readdirSync(this.#at(dir)) } catch { return [] } }

  #look() {
    if (Date.now() - this.#beat > 30_000) {
      this.#beat = Date.now()
      // Written beside and moved: the script must never read half a number.
      try { writeFileSync(this.#at('tmp', 'on'), Math.floor((Date.now() + this.#limits.hold) / 1000) + '\n'); renameSync(this.#at('tmp', 'on'), this.#at('on')) } catch { this.#beat = 0 }
    }
    let changed = false
    const names = new Set(this.#names('wait'))
    for (const [key, slot] of this.#slots) {
      if (names.has(key) && !(slot.pids && [...slot.pids.shells, ...slot.pids.app].some((pid) => !alive(pid)))) continue
      this.#slots.delete(key)
      drop(this.#at('wait', key))
      changed = true
    }
    for (const key of names) {
      if (this.#slots.has(key)) continue
      const text = read(this.#at('wait', key)), cut = text?.indexOf('\n') ?? -1
      const pid = Number(text?.slice(0, cut)), event = parse(text?.slice(cut + 1) ?? null)
      const session = event?.session_id
      if (!Number.isSafeInteger(pid) || pid <= 0 || !ref.test(session) || !key.startsWith(session + '.') || typeof event.transcript_path !== 'string') { drop(this.#at('wait', key)); continue }
      // One conversation, one wait: an older one belongs to a turn that was cancelled.
      for (const [other, slot] of this.#slots) if (slot.session === session) { this.#slots.delete(other); drop(this.#at('wait', other)) }
      const slot: Slot = { key, session, pids: null, transcript: event.transcript_path, since: Date.now() }
      this.#slots.set(key, slot)
      if (this.#transcripts.get(session) !== slot.transcript) { this.#transcripts.set(session, slot.transcript); this.#keep('records.json', this.#transcripts) }
      changed = true
      void this.#chain(pid).then((pids) => {
        if (this.#slots.get(key) !== slot) return
        if (pids.app.length) {
          slot.pids = pids
          // A turn nobody here follows any more has ended.
          const old = this.#going.get(session)
          if (old && !this.#active.has(old.id)) this.#done(old)
        }
        else { this.#slots.delete(key); drop(this.#at('wait', key)) }
        this.#tell()
      })
    }
    if (changed) this.#tell()
  }
  #keep(name: string, map: Map<string, unknown>) {
    try { writeFileSync(this.#at('tmp', name), JSON.stringify(Object.fromEntries(map))); renameSync(this.#at('tmp', name), this.#at(name)) } catch {}
  }
  #slot(session: string) { return [...this.#slots.values()].find((slot) => slot.session === session && slot.pids) }

  /** waiting: can be given words now. working: at words of ours. away: neither, until the person says something there. */
  state(session: string): 'waiting' | 'working' | 'away' {
    if (!this.on) return 'away'
    if (this.#slot(session)) return 'waiting'
    // A wait that has just begun is still being looked at.
    if ([...this.#slots.values()].some((slot) => slot.session === session)) return 'working'
    const going = this.#going.get(session)
    return going?.app?.every(alive) ? 'working' : 'away'
  }
  waiting() { return [...this.#slots.values()].filter((slot) => slot.pids).map((slot) => slot.session) }

  /** Lets the conversation go, so that what the person typed there goes out. It waits again once that is answered. */
  release(session: string): boolean {
    const slot = this.#slot(session)
    if (!slot) return false
    this.#slots.delete(slot.key)
    drop(this.#at('wait', slot.key))
    this.#tell()
    return true
  }

  // ---- one message ----

  /** The last words of ours in a conversation and the answer to them, for a Pivoom that was started again in between. */
  last(session: string): { prompt: string; answer: Answer } | null {
    const path = this.#transcripts.get(session)
    if (!path) return null
    try {
      let id = null, prompt = ''
      for (const line of tail(path)) {
        const row = line.includes('[Pivoom ') ? parse(line) : null
        if (row?.type !== 'message' || row.role !== 'user') continue
        const [, found, said] = /\[Pivoom ([\w-]{1,80})\]\n([\s\S]*)$/.exec(words(row.content)) ?? []
        if (found) { id = found; prompt = said! }
      }
      return id ? { prompt, answer: answerIn(path, id, session) } : null
    } catch { return null }
  }

  /** One at a time: a conversation has one next turn. */
  async send(session: string, id: string, text: string): Promise<Outcome> {
    const before = this.#line.get(session), mine = Promise.withResolvers<void>()
    this.#line.set(session, mine.promise)
    try { await before; return await this.#send(session, id, text) } finally {
      mine.resolve()
      if (this.#line.get(session) === mine.promise) this.#line.delete(session)
    }
  }
  async #send(session: string, id: string, text: string): Promise<Outcome> {
    const began = Date.now(), pause = () => new Promise((resolve) => setTimeout(resolve, Math.min(this.#every, 300)))
    let slot: Slot | undefined
    while (!(slot = this.#slot(session))) {
      if (this.#cancelled.delete(id)) return { state: 'cancelled', sent: false }
      if (!this.on || Date.now() - began > this.#limits.start) return { state: 'not_sent' }
      await pause()
    }
    const { key, pids, transcript } = slot
    const beside = this.#at('tmp', randomUUID())
    const going: Going = { id, session, key, app: pids!.app, transcript, size: 0, at: Date.now() }
    this.#active.add(id)
    this.#going.set(session, going); this.#keep('going.json', this.#going)
    // In plain ASCII, so no program on the way can cut a character in two or take it for another code page.
    writeFileSync(beside, JSON.stringify({ decision: 'block', reason: mark(id) + '\n' + text }).replace(/[^\x00-\x7f]/g, (one) => '\\u' + one.charCodeAt(0).toString(16).padStart(4, '0')))
    try { linkSync(beside, this.#at('say', key)) } catch {} finally { drop(beside) }
    const back = () => {
      // Whoever moves the file away first has it, so a message taken back was surely not handed over.
      try { renameSync(this.#at('say', key), this.#at('tmp', key)); drop(this.#at('tmp', key)) } catch { if (existsSync(this.#at('took', key))) return false }
      this.#done(going)
      return true
    }
    while (!existsSync(this.#at('took', key))) {
      if (this.#cancelled.has(id) && back()) { this.#cancelled.delete(id); return { state: 'cancelled', sent: false } }
      if ((!this.on || !this.#slots.has(key) || Date.now() - going.at > 10_000) && back()) return { state: 'not_sent' }
      await pause()
    }
    going.at = Date.now()
    for (;;) {
      const next = [...this.#slots.values()].find((one) => one.session === session && one.key !== key)
      if (next) {
        // The record may be written a moment after the turn ended.
        for (let i = 0; ; i++) {
          let answer: Answer = { found: false, text: null, model: null, used: null }
          try { answer = answerIn(next.transcript, id, session) } catch {}
          if (answer.text) { this.#done(going); return { state: 'answered', answer } }
          if (i >= 10) { this.#done(going); return { state: 'unknown', why: 'unclear' } }
          await pause()
        }
      }
      if (this.#cancelled.delete(id)) { this.#active.delete(id); return { state: 'cancelled', sent: true } }
      if (!going.app.every(alive)) { this.#done(going); return { state: 'unknown', why: 'closed' } }
      const size = statSync(transcript, { throwIfNoEntry: false })?.size ?? 0
      if (size !== going.size) Object.assign(going, { size, at: Date.now() })
      if (Date.now() - going.at > this.#limits.quiet) { this.#active.delete(id); return { state: 'unknown', why: 'quiet' } }
      await pause()
    }
  }
  #done(going: Going) {
    this.#active.delete(going.id)
    if (going.key) drop(this.#at('took', going.key))
    if (this.#going.get(going.session) !== going) return
    this.#going.delete(going.session); this.#keep('going.json', this.#going)
  }
  /** Not handed over yet: it never will be. Handed over: only Pivoom stops waiting, nothing from here ends a turn in WorkBuddy. */
  cancel(id: string) { this.#cancelled.add(id) }
}
