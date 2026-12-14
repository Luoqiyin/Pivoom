import { LocalRpc } from './local-rpc.mjs'
import { asksFirst } from './ask-first.mjs'

const configMode = options => Array.isArray(options) ? options.find(o=>o?.id === 'mode') : null

export class AcpClient extends LocalRpc {
  constructor(config, callbacks, launch) {
    const args = ['acp', '--stdio']
    if (config.domain === 'desktop') args.push('--app-data-dir', 'antigravity')
    super(config, callbacks, args, launch)
  }

  reportMode(id) {
    const mode = typeof id === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(id) ? id : null
    this.nativePermissions = { status:mode ? 'reported' : 'unknown', mode, applied_tier:null, asks:this.asks ?? null }
    this.callbacks.modeChanged?.()
  }

  receive({ id, method, params }) {
    if (method === 'session/update' && params.sessionId === this.config.session_ref) {
      if (params.update?.sessionUpdate === 'current_mode_update') this.reportMode(params.update.currentModeId)
      if (params.update?.sessionUpdate === 'config_option_update') {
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
    if (result?.protocolVersion !== 1 || !result.agentCapabilities?.loadSession) throw Error('unsupported_acp')
    this.imageSupport=result.agentCapabilities.promptCapabilities?.image===true
    return result
  }

  async load() {
    // Read before the platform does: the guard it starts with is the one that counts.
    this.asks = asksFirst(this.config.cwd) ? 'always' : 'outside_folder'
    await this.initialize()
    const result = await this.request('session/load', { sessionId: this.config.session_ref, cwd: this.config.cwd, mcpServers: [] })
    const mode = result?.modes?.currentModeId
    const option = configMode(result?.configOptions)?.currentValue
    if (mode && option && mode !== option) this.reportMode(null)
    else if (mode || option || !this.nativePermissions) this.reportMode(mode ?? option)
  }

  prompt(text,_attempt,images=[]) {
    if (images.length && !this.imageSupport) throw Error('image_unsupported')
    const prompt=[{type:'text',text},...images.map(({mimeType,data})=>({type:'image',mimeType,data}))]
    return this.request('session/prompt', { sessionId: this.config.session_ref, prompt })
  }

  // Antigravity's documented ACP extension: another prompt during an active
  // turn steers it. RPC success alone does not prove adoption by that turn.
  steer(_attempt, text) {
    return this.prompt(text)
  }

  cancel() {
    this.send({ method: 'session/cancel', params: { sessionId: this.config.session_ref } })
  }
}
