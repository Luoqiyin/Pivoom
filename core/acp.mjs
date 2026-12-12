import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'

// ACP v1 over stdio. No discovery, credential lookup, model flags or changes to platform settings.
export class AcpClient {
  #seq = 0
  #pending = new Map()
  #child
  #dead = false

  constructor(config, callbacks, launch = spawn) {
    this.config = config
    this.callbacks = callbacks
    const args = ['acp', '--stdio']
    if (config.domain === 'desktop') args.push('--app-data-dir', 'antigravity')
    const child = this.#child = launch(config.executable, args, {
      cwd: config.cwd, windowsHide: true, shell: false, stdio: ['pipe','pipe','ignore'],
    })
    this.exit = new Promise(resolve => child.once('close', resolve))
    const fail = () => this.#lost()
    child.once('close', fail)
    child.once('error', fail)
    child.stdin.on('error', fail)
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    lines.on('error', fail)
    lines.on('line', line => {
      if (this.#dead) return
      try { this.#receive(JSON.parse(line)) } catch { fail() }
    })
  }

  #lost() {
    if (this.#dead) return
    this.#dead = true
    for (const pending of this.#pending.values()) pending.reject(Error('acp_lost'))
    this.#pending.clear()
    this.callbacks.lost?.()
  }

  #send(fields) {
    if (this.#dead) throw Error('acp_lost')
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
  }

  #receive({ id, method, params, error, result }) {
    if (!method) {
      const pending = this.#pending.get(id)
      if (!pending) return
      this.#pending.delete(id)
      if (error) pending.reject(Error('acp_error'))
      else pending.resolve(result)
    } else if (method === 'session/update' && params.sessionId === this.config.session_ref) {
      this.callbacks.update?.(params.update)
    } else if (method === 'session/request_permission' && id != null) {
      const task = params.sessionId === this.config.session_ref ? this.callbacks.permission?.(params) : null
      Promise.resolve(task).catch(() => null).then(optionId => {
        if (this.#dead) return
        const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
        this.#send({ id, result: { outcome } })
      })
    } else if (id != null) {
      this.#send({ id, error: { code: -32601, message: 'Unsupported method' } })
    }
  }

  request(method, params) {
    const id = ++this.#seq
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      try { this.#send({ id, method, params }) }
      catch (err) { this.#pending.delete(id); reject(err) }
    })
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
    this.#send({ method: 'session/cancel', params: { sessionId: this.config.session_ref } })
  }

  async close() {
    this.#lost()
    this.#child.stdin.end()
    const timer = setTimeout(() => this.#child.kill(), 1500)
    try { await this.exit } finally { clearTimeout(timer) }
  }
}
