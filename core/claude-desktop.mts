import { words, type Language } from './language.mts'
import type { Image } from './local-rpc.mts'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { registerDesktop } from './platform-registry.mts'
import type { DesktopResult, DesktopRow, DesktopTransport, ImageInput, NativeApproval, NativeAnswer, OwnWork } from './platform-registry.mts'
import { CoreError } from './storage.mts'
import { childEnv, findClaude, observeDesktopLimits, sessionFile, writeKind } from './claude-cli.mts'
import { picturesIn } from './process-feed.mts'
import { verbs, type ProcessItem, type Verb } from './process-writer.mts'
import { oneAtATime, type PluginOutcome } from './desktop-plugins.mts'
import { bundledBridgeVersion, installClaudeBridge, uninstallClaudeBridge } from './claude-bridge-install.mts'

// The other side is Pivoom's own Claude Code plugin (claude-plugins/pivoom-desktop-bridge).
// It acts only while enabled.json exists, so turning the link off stops it everywhere.
const PROTOCOL = 1
const FRESH_MS = 15000
const DAY_MS = 24 * 60 * 60 * 1000
const pictureTypes:Record<string,string> = { 'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp', 'image/gif':'gif' }
const requestId = /^[A-Za-z0-9_-]{8,80}$/
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export type ClaudeNativeWait = { nativeId:string, clientRequestId:string, kind:'approval'|'question'|'first_message' }
type Beat = { sessionId:string, title:string|null, cwd:string|null, status:string, waitingFor:string|null, busyWith:string|null, notes:boolean, background:number, full:boolean, at:number }

// Seeds a named session with Claude Code itself; resolves once the run ended well.
export type Seed = (args:{ executable:string, cwd:string, id:string, title:string, prompt:string }) => Promise<boolean>
export type OpenLink = (url:string) => void

const seedWithCli:Seed = ({ executable, cwd, id, title, prompt }) => new Promise(resolve => {
  const child = spawn(executable, ['-p', prompt, '--session-id', id, '-n', title, '--permission-mode', 'default', '--output-format', 'json'],
    { cwd, env:childEnv(), windowsHide:true, shell:false, stdio:['ignore', 'ignore', 'ignore'] })
  const timer = setTimeout(() => child.kill(), 120000)
  child.once('error', () => { clearTimeout(timer); resolve(false) })
  child.once('close', code => { clearTimeout(timer); resolve(code === 0) })
})
// Hands a claude:// link to the system, which gives it to the Claude desktop app.
const openWithSystem:OpenLink = url => {
  const [command, args] = process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]]
  spawn(command, args as string[], { detached:true, stdio:'ignore', windowsHide:true }).on('error', () => {}).unref()
}

export function claudeHostRoot(home = homedir()) { return join(home, '.pivoom', 'claude-host') }

function readJson(path:string):any {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return null }
}
function writeJson(path:string, value:unknown) {
  const tmp = path + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify(value))
  renameSync(tmp, path)
}
function clean(text:unknown, max:number) {
  return typeof text === 'string' ? Array.from(text.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()).slice(0, max).join('') || null : null
}
const sleep = (ms:number, signal:AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms)
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once:true })
})

const stepStates = new Set(['running', 'waiting', 'completed', 'failed', 'cancelled'])
function itemOf(row:any):ProcessItem[] {
  if (typeof row?.id !== 'string' || !/^\d{1,6}$/.test(row.id)) return []
  if (row.type === 'speech') return typeof row.text === 'string' ? [{ id:row.id, type:'speech', text:row.text, ...(row.thought === true ? { thought:true } : {}) }] : []
  if (row.type !== 'step' || !stepStates.has(row.status)) return []
  return [{ id:row.id, type:'step', verb:verbs.has(row.verb) ? row.verb as Verb : 'other', target:typeof row.target === 'string' ? row.target : null,
    status:row.status, startedAt:row.startedAt, endedAt:row.endedAt, ...(row.detail && typeof row.detail === 'object' ? { detail:row.detail } : {}),
    ...(Array.isArray(row.acts) ? { acts:row.acts.filter((one:any) => typeof one?.name === 'string' && one.input && typeof one.input === 'object') } : {}) }]
}

export class ClaudeDesktopTransport implements DesktopTransport {
  readonly nativeApprovalPolicy = 'shared' as const
  #generation=''
  #shown=new Map<string,string>()
  #sessions=new Map<string,string>()
  #claimed=new Set<string>()

  nativeApprovals(clientRequestId:string):NativeApproval[]{
    const nativeId=this.#sessions.get(clientRequestId)
    if(!nativeId || !this.availability() || this.#observing.get(clientRequestId)?.signal.aborted!==false)return []
    const dir=this.#path('approvals'), prefix=clientRequestId+'.'
    const result:NativeApproval[]=[]
    let names:string[]
    try{names=readdirSync(dir)}catch{return []}
    for(const name of names){
      if(!name.startsWith(prefix)||!name.endsWith('.json'))continue
      const itemId=name.slice(prefix.length,-5)
      if(!uuid.test(itemId)||this.#claimed.has(itemId))continue
      const row=readJson(join(dir,name))
      if(row?.generation!==this.#generation||row.clientRequestId!==clientRequestId||row.nativeId!==nativeId||
         row.itemId!==itemId||!Number.isFinite(row.expiresAt)||row.expiresAt<=Date.now()||
         typeof row.tool!=='string'||typeof row.title!=='string'||typeof row.policyOnly!=='boolean')continue
      const kinds:Record<string,string>={Read:'read',Glob:'search',Grep:'search',Edit:'edit',Write:'create',
        NotebookEdit:'edit',Bash:'execute',PowerShell:'execute',WebFetch:'fetch'}
      const kind=row.tool==='Write'?writeKind(row.path):Object.hasOwn(kinds,row.tool)?kinds[row.tool]!:'other'
      result.push({nativeId,clientRequestId,itemId,tool:row.tool,title:row.title,kind,policyOnly:row.policyOnly,
        cwd:typeof row.cwd==='string'?row.cwd:undefined,locations:typeof row.path==='string'?[{path:row.path}]:[]})
    }
    return result
  }

  async answerNative(clientRequestId:string,itemId:string,allow:boolean):Promise<NativeAnswer>{
    const item=this.nativeApprovals(clientRequestId).find(i=>i.itemId===itemId)
    if(!item||typeof allow!=='boolean')return 'stale'
    const base=this.#path('approvals',clientRequestId+'.'+itemId)
    const generation=this.#generation
    const answer={generation,clientRequestId,itemId,nativeId:item.nativeId,allow}
    this.#claimed.add(itemId)
    let wrote=false
    try{
      writeFileSync(base+'.answer',JSON.stringify(answer),{flag:'wx',mode:0o600})
      wrote=true
      // A file write alone is not acceptance. Wait for the plugin to observe
      // the matching tool run/refusal, or leave its outcome unconfirmed.
      const until=performance.now()+1800
      do{
        const ack=readJson(base+'.ack')
        if(ack?.generation===generation&&ack.itemId===itemId&&ack.clientRequestId===clientRequestId&&
           ack.nativeId===item.nativeId&&ack.allow===allow){
          return ack.outcome==='answered'?'answered':ack.outcome==='stale'?'stale':'unknown'
        }
        if(!this.#enabled||this.#generation!==generation)break
        await new Promise(resolve=>setTimeout(resolve,30))
      }while(performance.now()<until)
      return 'unknown'
    }catch{return 'unknown'}
    finally{
      if(wrote)for(const suffix of ['.answer','.ack'])try{rmSync(base+suffix,{force:true})}catch{}
      this.#claimed.delete(itemId)
    }
  }
  readonly canCreate = true
  readonly takesModel = 'turn' as const
  readonly canRename = false
  nativeWait(clientRequestId:string) { return this.#observing.has(clientRequestId) ? this.waiting(clientRequestId) : null }
  readonly root:string
  readonly pollMs:number
  readonly workspace:string
  #executable:string|null|undefined
  #seed:Seed
  #open:OpenLink
  #fresh = new Map<string, number>()
  #ensurePlugin:(() => Promise<boolean>)|null
  readonly installPlugin?:() => Promise<PluginOutcome>
  #enabled = false
  #connected = false
  #loop:ReturnType<typeof setInterval>|null = null
  #watchers = new Set<(connected:boolean)=>void>()
  #waiters = new Set<(wait:ClaudeNativeWait)=>void>()
  #observing = new Map<string, AbortController>()
  #announced = new Set<string>()

  constructor(options:{ dataDir:string, root?:string, pollMs?:number, executable?:string|null, workspace?:string, seed?:Seed, open?:OpenLink, ensurePlugin?:() => Promise<boolean> }) {
    this.root = options.root ?? claudeHostRoot()
    this.pollMs = options.pollMs ?? 400
    this.workspace = options.workspace ?? join(options.dataDir, 'desktop', 'claude')
    this.#executable = options.executable
    this.#seed = options.seed ?? seedWithCli
    this.#open = options.open ?? openWithSystem
    // Only the real host root installs into the person's Claude Code; a test root never does.
    if (!options.root && !options.ensurePlugin) this.installPlugin = placeBridge
    this.#ensurePlugin = options.ensurePlugin ?? (options.root ? null : async () => ['ready', 'installed'].includes(await placeBridge()))
  }

  #path(...parts:string[]) { return join(this.root, ...parts) }

  // Connecting Claude already put Pivoom's plugin in place; where that did not work, turning the link on tries again.
  service:DesktopTransport['service'] = async ({ signal, report }) => {
    this.#stop()
    if (this.#ensurePlugin && !(await this.#ensurePlugin().catch(() => false))) { if (!signal.aborted) report('plugin_missing'); return }
    if (signal.aborted) return
    try {
      for (const dir of ['sessions', 'inbox', 'outbox', 'approvals', 'pictures', 'process']) mkdirSync(this.#path(dir), { recursive:true })
      this.#tidy()
      this.#generation=randomUUID()
      this.#mark()
    } catch { report('unreachable'); return }
    this.#enabled = true
    let reported = false
    const started = Date.now()
    const check = () => {
      // Gone while the link is on: something else took it away, and without it every conversation lets go.
      if (this.#enabled && !existsSync(this.#path('enabled.json'))) try { this.#mark() } catch {}
      const live = this.#beats().length > 0
      this.#notify(live)
      this.#announce()
      if (!reported && live) { reported = true; report('connected') }
      else if (!reported && Date.now() - started > FRESH_MS) { reported = true; report('app_not_running') }
    }
    this.#loop = setInterval(check, 1000)
    this.#loop.unref?.()
    check()
    signal.addEventListener('abort', () => this.#stop(), { once:true })
  }

  #mark() { writeJson(this.#path('enabled.json'), { protocol:PROTOCOL, enabled:true, generation:this.#generation, since:new Date().toISOString() }) }

  #stop() {
    if (this.#loop) clearInterval(this.#loop)
    this.#loop = null
    this.#enabled = false
    // Only its own: another Pivoom on this computer may hold the link by now.
    if (this.#generation && readJson(this.#path('enabled.json'))?.generation === this.#generation) try { rmSync(this.#path('enabled.json'), { force:true }) } catch {}
    for (const observer of this.#observing.values()) observer.abort()
    this.#observing.clear()
    this.#sessions.clear()
    this.#notify(false)
  }

  #notify(connected:boolean) {
    if (this.#connected === connected) return
    this.#connected = connected
    for (const listener of [...this.#watchers]) { try { listener(connected) } catch {} }
  }

  availability() { return this.#enabled && this.#connected }
  watch(listener:(connected:boolean)=>void) { this.#watchers.add(listener); return () => { this.#watchers.delete(listener) } }
  /** Read-only: a Claude permission prompt is waiting on the person. There is no way to answer it from here. */
  onNativeWait(listener:(wait:ClaudeNativeWait)=>void) { this.#waiters.add(listener); return () => { this.#waiters.delete(listener) } }

  #beats():Beat[] {
    let names:string[] = []
    try { names = readdirSync(this.#path('sessions')) } catch { return [] }
    const rows:Beat[] = []
    for (const name of names) {
      const id = name.slice(0, -'.json'.length)
      if (!name.endsWith('.json') || !uuid.test(id)) continue
      const row = readJson(this.#path('sessions', name))
      const at = Date.parse(row?.updatedAt)
      if (!row || row.protocol !== PROTOCOL || row.sessionId !== id || !Number.isFinite(at) || Date.now() - at > FRESH_MS) continue
      observeDesktopLimits(row.limits, Date.parse(row.limitsAt))
      rows.push({ sessionId:id, title:clean(row.title, 200), cwd:typeof row.cwd === 'string' ? row.cwd : null,
        status:String(row.status), waitingFor:typeof row.waitingFor === 'string' ? row.waitingFor : null,
        busyWith:typeof row.busyWith === 'string' ? row.busyWith : null,
        notes:row.notes === true, background:Number.isSafeInteger(row.background) && row.background > 0 ? row.background : 0,
        full:Array.isArray(row.limits) && row.limits.some((l:any) => l?.percentUsed >= 100 && !(Date.parse(l.resetsAt) <= at)) && at - Date.parse(row.limitsAt) < 60000, at })
    }
    return rows
  }

  #announce() {
    for (const beat of this.#beats()) {
      const id = beat.busyWith
      const firstMessage = beat.waitingFor === 'first message' && beat.status === 'idle'
      if (!id || (!firstMessage && beat.status !== 'waiting') || !this.#observing.has(id)) { if (id) this.#announced.delete(id); continue }
      const kind = firstMessage ? 'first_message' : beat.waitingFor === 'permission prompt' ? 'approval' : beat.waitingFor === 'input needed' ? 'question' : null
      if (!kind || this.#announced.has(id)) continue
      this.#announced.add(id)
      for (const listener of [...this.#waiters]) { try { listener({ nativeId:beat.sessionId, clientRequestId:id, kind }) } catch {} }
    }
  }

  /** The request a session's Claude permission prompt holds, if any. */
  waiting(clientRequestId:string):ClaudeNativeWait|null {
    const beat = this.#beats().find(b => b.busyWith === clientRequestId &&
      (b.status === 'waiting' || (b.status === 'idle' && b.waitingFor === 'first message')))
    if (!beat) return null
    if (beat.waitingFor === 'first message' && beat.status === 'idle') return { nativeId:beat.sessionId, clientRequestId, kind:'first_message' }
    return { nativeId:beat.sessionId, clientRequestId, kind:beat.waitingFor === 'permission prompt' ? 'approval' : 'question' }
  }

  async inventory():Promise<DesktopRow[]> {
    if (!this.#enabled) return []
    return this.#beats().map(b => ({
      nativeId:b.sessionId, title:b.title,
      state:b.status === 'waiting' ? 'waiting' : b.status === 'busy' || b.busyWith ? 'busy' : 'idle',
      workspace:b.cwd, lastUsedAt:new Date(b.at).toISOString(),
    }))
  }

  // Claude's desktop app takes no new conversation from outside, but it imports one Claude Code
  // made: seed a named session with one short turn, then hand claude://resume the id.
  async create(title:string,language?:import('./language.mts').Language):Promise<DesktopRow> {
    if (!this.availability()) throw new CoreError('not_connected', 409)
    const name = clean(title, 80) ?? words(language).app
    const executable = this.#executable === undefined ? findClaude() : this.#executable
    if (!executable) throw new CoreError('platform_not_installed', 409)
    mkdirSync(this.workspace, { recursive:true })
    const id = randomUUID()
    const ok = await this.#seed({ executable, cwd:this.workspace, id, title:name, prompt:words(language).seed(name) })
    if (!ok || !sessionFile(id)) throw new CoreError('create_failed', 502)
    this.#fresh.set(id, Date.now())
    this.#open('claude://resume?session=' + id)
    const stamp = new Date().toISOString()
    return { nativeId:id, title:name, state:'idle', workspace:this.workspace, createdAt:stamp, lastUsedAt:stamp }
  }
  async rename(_nativeId:string, _title:string):Promise<void> { throw new CoreError('unavailable', 409) }

  // A Claude Code session from the command line, opened in the desktop app the same way: the person sends it one line there.
  readonly canAdopt = true
  async adopt(nativeId:string):Promise<void> {
    if (!this.availability()) throw new CoreError('not_connected', 409)
    if (!sessionFile(nativeId)) throw new CoreError('not_found', 404)
    this.#fresh.set(nativeId, Date.now())
    this.#open('claude://resume?session=' + nativeId)
  }

  #result(nativeId:string, id:string):DesktopResult|'pending'|null {
    const row = readJson(this.#path('outbox', nativeId + '.' + id + '.json'))
    if (!row || row.clientRequestId !== id) return null
    if (row.state === 'replied' && typeof row.replyText === 'string') return { state:'replied', replyText:row.replyText,
      ...(typeof row.used?.model === 'string' ? { used:{ model:row.used.model, effort:typeof row.used.effort === 'string' ? row.used.effort : null, provider:'anthropic' } } : {}) }
    if (['failed', 'withheld', 'unknown'].includes(row.state)) return { state:row.state }
    return 'pending'
  }
  // The plugin reads the account's limits as a turn ends and writes them right after its outcome.
  async #outOfQuota(nativeId:string, id:string) {
    const ended = Date.parse(readJson(this.#path('outbox', nativeId + '.' + id + '.json'))?.updatedAt)
    for (const until = Date.now() + 2000; ; await new Promise(resolve => setTimeout(resolve, this.pollMs))) {
      const beat = this.#beats().find(b => b.sessionId === nativeId)
      if (!beat || beat.at >= ended || !Number.isFinite(ended) || Date.now() > until) return beat?.full === true
    }
  }
  #queuedFirst(nativeId:string,id:string) {
    const row=readJson(this.#path('outbox', nativeId + '.' + id + '.json'))
    return row?.clientRequestId===id && row.state==='accepted' && row.waitingFor==='first message'
  }

  // Claude's plugin interface takes text alone, so a picture goes as a local file the conversation opens itself.
  async imageInput():Promise<ImageInput> { return this.availability() ? 'supported' : 'image_unknown' }

  #pictures(id:string, images:Image[], language?:Language, note = '') {
    const dir = join(this.#path('pictures', id), note)
    mkdirSync(dir, { recursive:true })
    const paths = images.map(({ mimeType, data }, i) => {
      const type = Object.hasOwn(pictureTypes, mimeType) ? pictureTypes[mimeType] : null
      if (!type) throw new CoreError('invalid_attachment', 400)
      const path = join(dir, (i + 1) + '.' + type)
      writeFileSync(path, Buffer.from(data, 'base64'), { mode:0o600 })
      return path
    })
    return words(language)[note ? 'notePictures' : 'pictures'] + '\n' + paths.map((path, i) => (i + 1) + '. ' + path).join('\n') + '\n\n'
  }

  // A turn nobody waits for may still be reading its pictures, so those stay for a day.
  #tidy() {
    // What a turn says is read only while Pivoom waits for it, and a new link waits for nothing older.
    for (const name of readdirSync(this.#path('process'))) try { rmSync(this.#path('process', name), { force:true }) } catch {}
    for (const name of readdirSync(this.#path('pictures'))) {
      if (!requestId.test(name)) continue
      try { if (Date.now() - statSync(this.#path('pictures', name)).mtimeMs > DAY_MS) rmSync(this.#path('pictures', name), { recursive:true, force:true }) } catch {}
    }
  }

  process(nativeId:string, id:string, last = false):ProcessItem[]|null {
    if (!uuid.test(nativeId) || !requestId.test(id)) return null
    const path = this.#path('process', nativeId + '.' + id + '.json')
    try {
      const { mtimeMs, size } = statSync(path), mark = mtimeMs + ':' + size
      if (size > 4 * 1024 * 1024 || !last && this.#shown.get(id) === mark) return null
      const row = readJson(path)
      if (row?.generation !== this.#generation || row.clientRequestId !== id || !Array.isArray(row.items)) return null
      this.#shown.set(id, mark)
      return this.#items(nativeId, id, row.items)
    } catch { return null }
    finally { if (last) this.#over(nativeId, id) }
  }
  #items(nativeId:string, id:string, rows:any[]):ProcessItem[] {
    return rows.slice(0, 200).flatMap((one:any) => itemOf(one).map(item => {
      if (item.type !== 'step' || !one.pictures) return item
      // Written once beside the turn, read once.
      const file = this.#path('process', nativeId + '.' + id + '.' + item.id + '.pictures')
      try { if (existsSync(file) && statSync(file).size <= 24 * 1024 * 1024) { item.pictures = picturesIn(readJson(file)); rmSync(file, { force:true }) } } catch {}
      return item
    }))
  }
  #over(nativeId:string, id:string) {
    this.#shown.delete(id)
    try { for (const name of readdirSync(this.#path('process'))) if (name.startsWith(nativeId + '.' + id + '.')) rmSync(this.#path('process', name), { force:true }) } catch {}
  }

  /** Turns at work in these conversations that did not come from Pivoom, newest state of each; only those with news. */
  own():OwnWork[] {
    if (!this.#enabled) return []
    let names:string[] = []
    try { names = readdirSync(this.#path('process')) } catch { return [] }
    return names.flatMap(name => {
      const [nativeId = '', id = '', end] = name.split('.')
      if (end !== 'own' || !uuid.test(nativeId) || !uuid.test(id) || name.endsWith('.tmp')) return []
      const path = this.#path('process', name)
      try {
        const { mtimeMs, size } = statSync(path), mark = mtimeMs + ':' + size
        // Its conversation is gone and will not say how it ended.
        const gone = Date.now() - mtimeMs > FRESH_MS && !this.#beats().some(b => b.sessionId === nativeId)
        if (size > 4 * 1024 * 1024 || !gone && this.#shown.get(id) === mark) return []
        const row = readJson(path)
        if (row?.generation !== this.#generation || row.clientRequestId !== id || !Array.isArray(row.items)) return []
        this.#shown.set(id, mark)
        const state = ['completed', 'failed', 'cancelled'].includes(row.state) ? row.state as OwnWork['state'] : gone ? 'unknown' as const : 'running' as const
        const work = { nativeId, id, state, startedAt:String(row.startedAt), endedAt:typeof row.endedAt === 'string' ? row.endedAt : null, items:this.#items(nativeId, id, row.items) }
        if (state !== 'running') this.#over(nativeId, id)
        return [work]
      } catch { return [] }
    })
  }

  async send({ nativeId, text, clientRequestId, choice, images = [], language }:Parameters<DesktopTransport['send']>[0]):Promise<DesktopResult> {
    if (!this.availability()) throw new CoreError('not_connected', 409)
    if (!uuid.test(nativeId) || !requestId.test(clientRequestId) || typeof text !== 'string' || !text.trim()) throw new CoreError('invalid_input', 400)
    // A request already taken is observed, never written again.
    const before = this.#result(nativeId, clientRequestId)
    if (before && before !== 'pending') return before
    if (!before) {
      // Checked without waiting first, so the request is observed from the moment it is written.
      if (!this.#beats().some(b => b.sessionId === nativeId) && !await this.#joined(nativeId)) throw new CoreError('not_connected', 409)
      writeJson(this.#path('inbox', nativeId + '.' + clientRequestId + '.json'), { protocol:PROTOCOL, generation:this.#generation, clientRequestId,
        text:(images.length ? this.#pictures(clientRequestId, images, language) : '') + text,
        ...(choice?.model && choice.model !== 'default' ? { model:choice.model } : {}), ...(choice?.effort ? { effort:choice.effort } : {}) })
    }
    const observer = new AbortController()
    this.#observing.get(clientRequestId)?.abort()
    this.#observing.set(clientRequestId, observer)
    this.#sessions.set(clientRequestId,nativeId)
    let lastSeen = Date.now()
    try {
      while (!observer.signal.aborted) {
        const result = this.#result(nativeId, clientRequestId)
        if (result && result !== 'pending') {
          if (result.state === 'failed' && await this.#outOfQuota(nativeId, clientRequestId)) result.reason = 'usage_limit'
          if (result.state !== 'unknown') try { rmSync(this.#path('pictures', clientRequestId), { recursive:true, force:true }) } catch {}
          return result
        }
        if (this.#beats().some(b => b.sessionId === nativeId)) lastSeen = Date.now()
        // A known imported-conversation queue survives the desktop ending its
        // inactive process. Keep the same request pending (never resubmit) and
        // let a reopened conversation's reloaded plugin report the real turn.
        // Ordinary mid-turn heartbeats still become unknown after this window.
        else if (!this.#queuedFirst(nativeId,clientRequestId) && Date.now() - lastSeen > FRESH_MS * 2) break
        await sleep(this.pollMs, observer.signal)
      }
      this.#withdraw(nativeId, clientRequestId)
      return { state:'unknown' }
    } finally {
      if (this.#observing.get(clientRequestId) === observer) {
        this.#observing.delete(clientRequestId)
        this.#sessions.delete(clientRequestId)
      }
      this.#announced.delete(clientRequestId)
    }
  }

  steers(nativeId:string) { return this.#beats().find(b => b.sessionId === nativeId)?.notes === false ? 'restart' as const : true }
  background(nativeId:string) { return this.#beats().find(b => b.sessionId === nativeId)?.background ?? 0 }

  // The plugin reports a note once Claude has taken it into the turn. A note it has not even picked up is taken back.
  async steer({ nativeId, clientRequestId, noteId, text, images = [], language }:Parameters<NonNullable<DesktopTransport['steer']>>[0]) {
    const observer = this.#observing.get(clientRequestId)
    if (!observer || !uuid.test(noteId) || !this.#beats().some(b => b.sessionId === nativeId && b.busyWith === clientRequestId && b.notes)) return 'returned' as const
    const path = this.#path('inbox', nativeId + '.' + noteId + '.note'), told = this.#path('outbox', nativeId + '.' + noteId + '.note')
    writeJson(path, { protocol:PROTOCOL, generation:this.#generation, clientRequestId, noteId,
      text:(images.length ? this.#pictures(clientRequestId, images, language, noteId) : '') + text })
    let ended = 0
    try {
      for (;;) {
        const state = readJson(told)?.state
        if (state === 'in' || state === 'returned' || state === 'unsure') return state as 'in'|'returned'|'unsure'
        if (observer.signal.aborted || this.#observing.get(clientRequestId) !== observer) {
          ended ||= Date.now()
          if (Date.now() - ended > 2500) {
            if (state === undefined && existsSync(path)) { rmSync(path, { force:true }); return 'returned' }
            return 'unsure'
          }
        }
        await new Promise(resolve => setTimeout(resolve, this.pollMs))
      }
    } finally { try { rmSync(told, { force:true }) } catch {} }
  }

  // A conversation just handed to the Claude app takes a moment to start there.
  async #joined(nativeId:string) {
    const since = this.#fresh.get(nativeId)
    const until = since === undefined ? 0 : since + FRESH_MS * 2
    for (;;) {
      if (this.#beats().some(b => b.sessionId === nativeId)) { this.#fresh.delete(nativeId); return true }
      if (Date.now() >= until) return false
      await new Promise(resolve => setTimeout(resolve, this.pollMs))
    }
  }

  // Nobody waits for this text any more. Not taken yet: it is taken back. Taken but
  // not started: the plugin lets go of it, or the conversation would read as busy for good.
  #withdraw(nativeId:string, id:string) {
    if (!this.#enabled) return
    try {
      rmSync(this.#path('inbox', nativeId + '.' + id + '.json'), { force:true })
      writeFileSync(this.#path('inbox', nativeId + '.' + id + '.withdraw'), '')
    } catch {}
  }

  // Stops observing only. A turn running in Claude is the person's to stop there.
  cancel(clientRequestId:string) { this.#observing.get(clientRequestId)?.abort() }
}

export function createClaudeDesktopTransport(options:{ dataDir:string, root?:string }) {
  return new ClaudeDesktopTransport(options)
}
registerDesktop('claude', createClaudeDesktopTransport)

// Puts the version this app ships into Claude Code, through Claude Code's own plugin commands.
const placeBridge = oneAtATime(async () => {
  const want = bundledBridgeVersion(), have = claudeBridgeVersion()
  if (have && (!want || have === want) && claudeBridgeInstalled()) return 'ready'
  const claude = findClaude()
  if (!claude) return 'absent'
  // An older copy is taken out first, so Claude Code loads the one this app ships.
  if (have) await uninstallClaudeBridge({ claude })
  return (await installClaudeBridge({ claude })).ok ? 'installed' : 'failed'
})

/** Whether the bridge is installed for Claude Code (read from Claude's plugin list, no credentials). */
export function claudeBridgeVersion(claudeHome = join(homedir(), '.claude')):string|null {
  const v = readJson(join(claudeHome, 'plugins', 'installed_plugins.json'))?.plugins?.['pivoom-desktop-bridge@pivoom']?.[0]?.version
  return typeof v === 'string' ? v : null
}
export function claudeBridgeInstalled(claudeHome = join(homedir(), '.claude')) {
  const list = readJson(join(claudeHome, 'plugins', 'installed_plugins.json'))
  return !!list?.plugins?.['pivoom-desktop-bridge@pivoom']?.length && existsSync(join(claudeHome, 'settings.json')) &&
    statSync(join(claudeHome, 'settings.json')).isFile()
}
