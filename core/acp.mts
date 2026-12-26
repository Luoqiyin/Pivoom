import type { NativePermissions } from '../shared/core.mts'
import type { Callbacks, Frame, Image, Launch, RpcConfig } from './local-rpc.mts'
import { LocalRpc, isObject } from './local-rpc.mts'
import { asksFirst } from './ask-first.mjs'
import { acpModelOptions, effortOptionId } from './model-service.mts'

/** ACP usage may report totalTokens or its components; sum only reported non-negative counters, never estimate. */
export function acpTotalTokens(usage:unknown):number|null {
  if(!isObject(usage)) return null
  if(typeof usage.totalTokens==='number'&&Number.isSafeInteger(usage.totalTokens)&&usage.totalTokens>=0) return usage.totalTokens
  const keys=['inputTokens','outputTokens','cacheReadTokens','cacheWriteTokens','thoughtTokens'] as const
  // Any present counter must be valid; missing counters are zero only when the schema omitted them.
  if(!keys.some(k=>usage[k]!==undefined)) return null
  if(keys.some(k=>usage[k]!==undefined&&(typeof usage[k]!=='number'||!Number.isSafeInteger(usage[k])||(usage[k] as number)<0))) return null
  const values=keys.map(k=>usage[k]).filter((v):v is number => typeof v==='number')
  const total=values.reduce((a,b)=>a+b,0);return Number.isSafeInteger(total)?total:null
}

function configMode(options:unknown) {
  if (Array.isArray(options)) {
    for (const option of options) if (isObject(option) && option.id === 'mode') return option
  }
  return null
}

export class AcpClient extends LocalRpc {
  nativePermissions: NativePermissions | null = null
  asks?: 'always' | 'outside_folder'
  readonly imageSupportSource='transport'
  imageSupport?: boolean
  configOptions: unknown[] = []
  #appliedChoice = ''

  constructor(config:RpcConfig, callbacks:Callbacks, launch?:Launch) {
    const args = ['acp', '--stdio']
    if (config.domain === 'desktop') args.push('--app-data-dir', 'antigravity')
    super(config, callbacks, args, launch)
  }

  reportMode(id:unknown) {
    const mode = typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : null
    this.nativePermissions = { status:mode ? 'reported' : 'unknown', mode, applied_tier:null, asks:this.asks ?? null }
    this.callbacks.modeChanged?.()
  }

  receive({ id, method, params }:Frame) {
    if (method === 'session/update' && params.sessionId === this.config.session_ref) {
      if (!isObject(params.update)) return
      if (params.update.sessionUpdate === 'current_mode_update') this.reportMode(params.update.currentModeId)
      if (params.update.sessionUpdate === 'config_option_update') {
        this.captureOptions(params.update.configOptions)
        const option = configMode(params.update.configOptions)
        if (option) this.reportMode(option.currentValue)
      }
      this.callbacks.update?.(params.update)
    } else if (method === 'session/request_permission' && id != null) {
      const task = params.sessionId === this.config.session_ref ? this.callbacks.permission?.(params) : null
      Promise.resolve(task).catch(() => null).then(optionId => {
        if (this.dead) return
        const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
        this.send({ id, result: { outcome } })
      })
    } else if (id != null) {
      this.send({ id, error: { code: -32601, message: 'Unsupported method' } })
    }
  }

  async initialize() {
    const result = await this.request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'Pivoom', version: '1' },
    })
    if (!isObject(result) || result.protocolVersion !== 1 || !isObject(result.agentCapabilities) ||
        result.agentCapabilities.loadSession !== true) throw Error('unsupported_acp')
    const caps=result.agentCapabilities.promptCapabilities
    this.imageSupport=isObject(caps)&&typeof caps.image==='boolean'?caps.image:undefined
    return result
  }

  captureOptions(options:unknown) {
    if (!Array.isArray(options)) return
    this.configOptions = options
    this.callbacks.modelOptions?.(options)
    const parsed = acpModelOptions(options)
    if (parsed.current) this.callbacks.modelObserved?.({model:parsed.current,effort:parsed.effort})
  }

  async applyChoice() {
    const c = this.callbacks.modelChoice?.() ?? null
    const wanted = c?.model || c?.effort ? `${c?.model??''}\0${c?.effort??''}` : ''
    if (wanted === this.#appliedChoice) return
    if (!wanted) throw Error('model_reset_requires_new_session')
    try {
      if (c?.model) { const changed:any = await this.request('session/set_config_option',{sessionId:this.config.session_ref,configId:'model',value:c.model}); this.captureOptions(changed?.configOptions) }
      if (c?.effort) { const changed:any = await this.request('session/set_config_option',{sessionId:this.config.session_ref,configId:effortOptionId(this.configOptions),value:c.effort}); this.captureOptions(changed?.configOptions) }
      this.#appliedChoice = wanted
    } catch { this.callbacks.modelRejected?.(); throw Error('model_apply_failed') }
  }

  async load() {
    // Read before the platform does: the guard it starts with is the one that counts.
    this.asks = asksFirst(this.config.cwd) ? 'always' : 'outside_folder'
    await this.initialize()
    const result = await this.request('session/load', { sessionId: this.config.session_ref, cwd: this.config.cwd, mcpServers: [] })
    this.captureOptions(isObject(result) ? result.configOptions : undefined)
    const mode = isObject(result) && isObject(result.modes) ? result.modes.currentModeId : undefined
    const option = configMode(isObject(result) ? result.configOptions : undefined)?.currentValue
    if (mode && option && mode !== option) this.reportMode(null)
    else if (mode || option || !this.nativePermissions) this.reportMode(mode ?? option)
  }

  prompt(text:string,_attempt?:string,images:Image[]=[]) {
    if (images.length && !this.imageSupport) throw Error('image_unsupported')
    const prompt=[{type:'text',text},...images.map(({mimeType,data})=>({type:'image',mimeType,data}))]
    return this.applyChoice().then(()=>this.request('session/prompt', { sessionId: this.config.session_ref, prompt })).then(result=>{
      // An unrecognised stop reason stays unknown in NativeSession.
      if (!isObject(result) || typeof result.stopReason!=='string') return {}
      const total=acpTotalTokens(result.usage)
      if(total!==null) return {...result,usage:{...(isObject(result.usage)?result.usage:{}),totalTokens:total}}
      return result
    })
  }

  // Antigravity's documented ACP extension: another prompt during an active
  // turn steers it. RPC success alone does not prove adoption by that turn.
  steer(attempt:string, text:string, images:Image[]=[]) {
    return this.prompt(text,attempt,images)
  }

  cancel() {
    this.send({ method: 'session/cancel', params: { sessionId: this.config.session_ref } })
  }
}
