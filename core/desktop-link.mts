import type { DatabaseSync } from 'node:sqlite'
import type { DesktopLink } from '../shared/index.mts'
import { CoreError, now } from './storage.mts'

// plugin_missing: the platform's Pivoom plugin is not installed and could not be. needs_restart: it is installed,
// but the platform reads plugins only when it starts. runs_as_admin: Windows keeps this program out of one that was
// started as administrator; only the user can change how it starts. settings_unreadable: Pivoom needs an entry in the
// platform's settings and leaves a file it cannot read as it is.
type Outcome = 'connected' | 'app_not_running' | 'unreachable' | 'plugin_missing' | 'needs_restart' | 'runs_as_admin' | 'settings_unreadable'
// Runs only while the switch is on. A service must cancel its work on abort and
// transfer ownership of any sensitive bytes to retain() before using them.
export type DesktopService = (scope: {
  signal: AbortSignal
  retain: (bytes: Uint8Array) => void
  report: (outcome: Outcome) => void
}) => void | Promise<void>

/** The switches the user turned on. They stay on until the user turns them off, over any number of starts. */
export class LinkChoices {
  #db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec('CREATE TABLE IF NOT EXISTS desktop_links(platform TEXT PRIMARY KEY,set_at TEXT NOT NULL) STRICT')
  }
  all(): string[] { return this.#db.prepare('SELECT platform FROM desktop_links ORDER BY platform').all().map(row => String(row.platform)) }
  set(platform: string, on: boolean) {
    if (on) this.#db.prepare('INSERT INTO desktop_links VALUES(?,?) ON CONFLICT(platform) DO NOTHING').run(platform, now())
    else this.#db.prepare('DELETE FROM desktop_links WHERE platform=?').run(platform)
  }
}

// What the user can put right in the other program at any moment, by opening or restarting it, is looked at again
// by itself. A plugin that could not be installed is not: that would run the installer over and over.
const AGAIN = new Set<Outcome>(['app_not_running', 'unreachable', 'needs_restart', 'runs_as_admin'])

export class DesktopLinks {
  #state: DesktopLink = {enabled:false,status:'off',reason:null,revision:0}
  #active?: AbortController
  #service?: DesktopService
  #pending?: Promise<DesktopLink>
  #resolvePending?: (view:DesktopLink)=>void

  #platform:string
  #changed:()=>void
  #retryMs:number
  #retry?:NodeJS.Timeout
  constructor(service?:DesktopService,platform='agy',{changed=()=>{},retryMs=10000}:{changed?:()=>void,retryMs?:number}={}) {
    this.#service=service; this.#platform=platform; this.#changed=changed; this.#retryMs=retryMs
  }

  /** At start: the user left this switch on. */
  restore() { if (!this.#state.enabled) this.#apply(this.#platform,true,this.#state.revision) }

  view(): DesktopLink { return {...this.#state} }
  /** True while this generation's single connection check is still running. */
  get pending():boolean { return this.#pending!==undefined }

  change({platform,enabled,revision}:Record<string,unknown>): DesktopLink {
    return this.#apply(platform,enabled,revision)
  }

  // For a caller that shows the outcome to the user: turning on waits until
  // this instance's single check reports, or the switch/host is closed.
  async changeAndWait(input:Record<string,unknown>):Promise<DesktopLink> {
    this.#apply(input.platform,input.enabled,input.revision)
    return this.#pending ?? this.view()
  }

  #apply(platform:unknown,enabled:unknown,revision:unknown):DesktopLink {
    if (platform!==this.#platform) throw new CoreError('unsupported_platform',409)
    if (typeof enabled!=='boolean' || !Number.isSafeInteger(revision)) throw new CoreError('invalid_input',400)
    if (revision!==this.#state.revision) throw new CoreError('conflict',409)
    if (enabled===this.#state.enabled) return this.view()
    if (!enabled) this.close()
    else {
      this.#state={enabled:true,status:'unavailable',reason:'no_supported_auth',revision:revision+1}
      if (this.#service) this.#pending=new Promise(resolve=>{ this.#resolvePending=resolve })
      if (this.#service) this.#start(this.#service)
    }
    return this.view()
  }

  #settle() {
    const resolve=this.#resolvePending
    this.#pending=undefined
    this.#resolvePending=undefined
    resolve?.(this.view())
  }

  #start(service:DesktopService,again=false) {
    const active=this.#active=new AbortController()
    const {signal}=active
    const held=new Set<Uint8Array>()
    signal.addEventListener('abort',()=>{
      for (const bytes of held) bytes.fill(0)
      held.clear()
    },{once:true})
    const retain=(bytes:Uint8Array)=>{
      if (signal.aborted) bytes.fill(0)
      else held.add(bytes)
    }
    const report=(outcome:Outcome)=>{
      if (this.#active!==active) return
      const {status:before,reason:why}=this.#state
      if (outcome==='connected') {
        this.#state={...this.#state,status:'connected',reason:null}
      } else {
        const reason=outcome==='app_not_running'||outcome==='plugin_missing'||outcome==='needs_restart'||outcome==='runs_as_admin'||outcome==='settings_unreadable'?outcome:'unreachable'
        this.#state={...this.#state,status:'unavailable',reason}
        this.#active=undefined
        active.abort()
        if (AGAIN.has(outcome)) {
          this.#retry=setTimeout(()=>this.#start(service,true),this.#retryMs)
          this.#retry.unref()
        }
      }
      this.#settle()
      if (this.#state.status!==before||this.#state.reason!==why) this.#changed()
    }
    if (!again) this.#state.reason='unreachable'
    try {
      const pending=service({signal,retain,report})
      if (pending) void pending.catch(()=>report('unreachable'))
    } catch { report('unreachable') }
  }

  close() {
    if (!this.#state.enabled) return
    this.#state={enabled:false,status:'off',reason:null,revision:this.#state.revision+1}
    clearTimeout(this.#retry)
    const active=this.#active
    this.#active=undefined
    active?.abort()
    this.#settle()
  }
}
