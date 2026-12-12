import { spawn } from 'node:child_process'

// Local, line-delimited request/response transport. One process per exclusive binding.
export class LocalRpc {
  #seq = 0
  #pending = new Map()
  #child
  #dead = false

  constructor(config, callbacks, args, launch = spawn) {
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
    child.stdout.on('data', chunk => {
      if (this.#dead) return
      const lines = (tail + chunk).split('\n')
      tail = lines.pop()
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

  send(fields) {
    if (this.#dead) throw Error('transport_lost')
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...fields }) + '\n')
  }

  #receive({ id, method, params, error, result }) {
    if (!method) {
      const pending = this.#pending.get(id)
      if (!pending) return
      this.#pending.delete(id)
      if (error) pending.reject(Object.assign(Error('rpc_error'), { code: error.code }))
      else pending.resolve(result)
    } else this.receive({ id, method, params })
  }

  request(method, params) {
    const id = ++this.#seq
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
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
