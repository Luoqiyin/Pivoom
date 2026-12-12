import { LocalRpc } from './local-rpc.mjs'

export class AcpClient extends LocalRpc {
  constructor(config, callbacks, launch) {
    const args = ['acp', '--stdio']
    if (config.domain === 'desktop') args.push('--app-data-dir', 'antigravity')
    super(config, callbacks, args, launch)
  }

  receive({ id, method, params }) {
    if (method === 'session/update' && params.sessionId === this.config.session_ref) {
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
    return result
  }

  async load() {
    await this.initialize()
    await this.request('session/load', { sessionId: this.config.session_ref, cwd: this.config.cwd, mcpServers: [] })
  }

  prompt(text) {
    return this.request('session/prompt', { sessionId: this.config.session_ref, prompt: [{ type: 'text', text }] })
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
