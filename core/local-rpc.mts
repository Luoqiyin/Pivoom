import type { ChildProcessByStdio, SpawnOptionsWithStdioTuple } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { spawn } from 'node:child_process'
import type { Tier } from '../shared/core.mts'

export type Fields = Record<string, unknown>
export function isObject(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
export type Frame = {id?: string | number, method: string, params: Fields}
export type Image = {mimeType:string, data:string}
export type RpcConfig = {executable:string, cwd:string, domain?:string, session_ref:string}
export interface Callbacks {
  update: (update:Fields)=>void
  lost?: ()=>void
  modeChanged?: ()=>void
  limitsChanged?: ()=>void
  permission?: (request:Fields)=>Promise<string|null> | string | null
  approvalBlocked?: (attempt:string)=>void
  permissionHook?: (attempt:string,waiting:boolean,end?:string)=>void
  canLoad?: ()=>boolean
  /** The member's tier when this process starts, for platforms that take their permission only then. */
  tier?: Tier
  recovered?: (id:string,text:string,status:string)=>void
  evidence?: (attempt:string,event:string,ref:string,status?:string)=>void
  /** Pivoom's next-turn model override, resolved by the host; never a platform global setting. */
  modelChoice?: ()=> {model:string|null,effort:string|null,provider:string|null,source:string}|null
  /** What the platform reports it actually used, for this turn. */
  modelObserved?: (report:{model?:string|null,provider?:string|null,effort?:string|null})=>void
  /** Advertised ACP picker state from a Pivoom-owned session; used only as a catalog cache. */
  modelOptions?: (options:unknown[])=>void
  /** Platform refused the Pivoom-only choice; withdraw that layer, then surface model_apply_failed. */
  modelRejected?: ()=>void
}
type Child = ChildProcessByStdio<Writable,Readable,null>
export type Launch = (file:string,args:string[],options:SpawnOptionsWithStdioTuple<'pipe','pipe','ignore'>)=>Child

// Local, line-delimited request/response transport. One process per exclusive binding.
export abstract class LocalRpc {
  readonly config: RpcConfig
  readonly callbacks: Callbacks
  readonly exit: Promise<number|null>
  abstract receive(frame:Frame): void
  onLost?(): void
  #seq = 0
  #pending = new Map<number,{method:string,resolve:(result:unknown)=>void,reject:(error:unknown)=>void}>()
  #child: Child
  #dead = false

  constructor(config:RpcConfig, callbacks:Callbacks, args:string[], launch:Launch = spawn) {
    this.config = config
    this.callbacks = callbacks
    const child = this.#child = launch(config.executable, args, {
      cwd: config.cwd, windowsHide: true, shell: false, stdio: ['pipe','pipe','ignore'],
    })
    this.exit = new Promise(resolve => child.once('close', resolve))
    const fail = () => this.#lost()
    child.once('close', fail)
    child.once('error', fail)
    child.stdin.on('error', fail)
    // JSON lines are separated by LF. Unicode separators may occur inside
    // a valid JSON string and must reach the approval validator intact.
    let tail = ''
    child.stdout.on('error', fail)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk:string) => {
      if (this.#dead) return
      const lines = (tail + chunk).split('\n')
      tail = lines.pop() ?? ''
      for (const line of lines) {
        if (this.#dead) return
        try { this.#receive(JSON.parse(line)) } catch { fail(); return }
      }
    })
  }

  #lost() {
    if (this.#dead) return
    this.#dead = true
    for (const pending of this.#pending.values()) pending.reject(Error('transport_lost'))
    this.#pending.clear()
    this.onLost?.()
    this.callbacks.lost?.()
  }

  get dead() { return this.#dead }

  send(fields:Fields) {
    if (this.#dead) throw Error('transport_lost')
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
  }

  #receive(value:unknown) {
    if (!isObject(value)) throw Error('transport_lost')
    const { id, method, params, error, result } = value
    if (!method) {
      if (typeof id !== 'number') return
      const pending = this.#pending.get(id)
      if (!pending) return
      this.#pending.delete(id)
      if (error) pending.reject(this.rpcError(pending.method,isObject(error)?error:{}))
      else pending.resolve(result)
      return
    }
    if (typeof method !== 'string' || (id != null && typeof id !== 'number' && typeof id !== 'string')) return
    // Keep the request id even on malformed params so unsupported calls can be rejected.
    this.receive({ id:id ?? undefined, method, params:isObject(params) ? params : {} })
  }

  // Adapters may recognize a specific failure without propagating server text.
  protected rpcError(_method:string,error:Fields):Error {
    return Object.assign(Error('rpc_error'),{code:error.code})
  }

  request(method:string, params:Fields): Promise<unknown> {
    const id = ++this.#seq
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { method, resolve, reject })
      try { this.send({ id, method, params }) }
      catch (err) { this.#pending.delete(id); reject(err) }
    })
  }

  async close() {
    this.#lost()
    this.#child.stdin.end()
    const timer = setTimeout(() => this.#child.kill(), 1500)
    try { await this.exit } finally { clearTimeout(timer) }
  }
}
