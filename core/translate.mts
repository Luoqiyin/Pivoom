// Puts one piece of what a member said or thought into the user's language, on this computer. A small model made for nothing
// else (Hy-MT2 by Tencent, Apache-2.0) is run by llama.cpp (MIT). Both are fetched once, when the user asks for them; after
// that nothing leaves the computer and no platform's quota is touched.
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { CoreError } from './storage.mts'
import type { Language } from './language.mts'
import type { TranslatorState } from '../shared/process.mts'

export type Part = { name: string; bytes: number; sha256: string; from: string[]; unpacks?: string }
type Ask = (text: string, language: Language) => Promise<string>

const MODEL = 'Hy-MT2-1.8B-Q4_K_M.gguf', ENGINE = 'llama-b13368'
/** What it takes on this kind of computer; nothing where it has not been tried. Several places hold the same bytes, and the sum tells. */
export const PARTS: Part[] = process.platform === 'win32' && process.arch === 'x64' ? [
  { name: ENGINE + '.zip', unpacks: ENGINE, bytes: 30_696_248, sha256: '77549767d85ad0fa04d8c5823394baad7b24ee032e2f444b065c65d51e125a07',
    from: ['https://github.com/ggml-org/llama.cpp/releases/download/b13368/llama-b13368-bin-win-vulkan-x64.zip'] },
  { name: MODEL, bytes: 1_133_080_448, sha256: 'dc5f44fcf1fa496ee7ad725982c0c8c553a4de00259b53af84c4b89fb0c06699',
    from: ['https://huggingface.co/tencent/Hy-MT2-1.8B-GGUF/resolve/main/' + MODEL,
      'https://modelscope.cn/models/Tencent-Hunyuan/Hy-MT2-1.8B-GGUF/resolve/master/' + MODEL] },
] : []

const NAMES: Record<Language, string> = { zh: '简体中文', en: '英语' }
const LONGEST = 16000, PIECE = 1200, IDLE = 5 * 60_000

/** Whole lines, a page or so at a time: short pieces are done well, and code stays as it is. */
export function pieces(text: string): { text: string; as_is: boolean }[] {
  const out: { text: string; as_is: boolean }[] = []
  for (const part of text.split(/(```[\s\S]*?(?:```|$))/)) {
    if (part.startsWith('```')) { out.push({ text: part, as_is: true }); continue }
    let held = ''
    const put = () => { if (held) out.push({ text: held, as_is: !/\p{L}{2}/u.test(held) }); held = '' }
    for (const line of part.split(/(?<=\n)/)) {
      if (held.length + line.length > PIECE) put()
      held += line
    }
    put()
  }
  return out
}
export async function inPieces(text: string, run: (piece: string) => Promise<string>) {
  let out = ''
  for (const piece of pieces(text.slice(0, LONGEST))) {
    const [, before, words, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(piece.text)!
    out += piece.as_is ? piece.text : before + (await run(words!)).trim() + after
  }
  return out
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer().on('error', reject)
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)) })
})

export class LocalTranslator {
  #dir: string
  #parts: Part[]
  #changed: () => void
  #got: number | null = null
  #failed = false
  #stop: AbortController | null = null
  #child: ChildProcess | null = null
  #up: Promise<{ port: number; key: string }> | null = null
  #line: Promise<unknown> = Promise.resolve()
  #idle: ReturnType<typeof setTimeout> | null = null
  constructor(dir: string, parts = PARTS, changed: () => void = () => {}) { this.#dir = dir; this.#parts = parts; this.#changed = changed }

  #has(part: Part) {
    const found = statSync(join(this.#dir, part.unpacks ?? part.name), { throwIfNoEntry: false })
    return part.unpacks ? Boolean(found?.isDirectory()) : found?.size === part.bytes
  }
  /** null: not on this kind of computer. */
  get state(): TranslatorState | null {
    if (!this.#parts.length) return null
    return { ready: this.#parts.every((part) => this.#has(part)), bytes: this.#parts.reduce((sum, part) => sum + part.bytes, 0), got: this.#got, ...(this.#failed ? { failed: true } : {}) }
  }

  /** Fetches what is missing. One that was cut off goes on where it was. */
  install() {
    if (this.#stop || !this.state || this.state.ready) return
    const stop = this.#stop = new AbortController()
    this.#failed = false; this.#got = 0
    void (async () => {
      mkdirSync(this.#dir, { recursive: true })
      let before = 0
      for (const part of this.#parts) {
        if (!this.#has(part)) await this.#fetch(part, stop.signal, (got) => { this.#got = before + got })
        before += part.bytes; this.#got = before
      }
    })().catch(() => { this.#failed = !stop.signal.aborted }).finally(() => { this.#stop = null; this.#got = null; this.#changed() })
  }
  async #fetch(part: Part, signal: AbortSignal, tell: (got: number) => void) {
    const beside = join(this.#dir, part.name + '.part')
    for (const from of [...part.from, ...part.from]) {
      try {
        let got = statSync(beside, { throwIfNoEntry: false })?.size ?? 0
        if (got > part.bytes) { rmSync(beside); got = 0 }
        if (got < part.bytes) {
          // Silence for a minute is an end too.
          const quiet = new AbortController()
          let timer = setTimeout(() => quiet.abort(), 60_000)
          try {
            const response = await fetch(from, { signal: AbortSignal.any([signal, quiet.signal]), ...(got ? { headers: { range: `bytes=${got}-` } } : {}) })
            if (!response.ok || !response.body) throw Error('refused')
            if (response.status !== 206) got = 0
            const flags = got ? 'a' : 'w'
            const body = Readable.fromWeb(response.body as never)
            body.on('data', (some: Buffer) => { got += some.length; tell(got); clearTimeout(timer); timer = setTimeout(() => quiet.abort(), 60_000) })
            await pipeline(body, createWriteStream(beside, { flags }))
          } finally { clearTimeout(timer) }
        }
        const sum = createHash('sha256')
        for await (const some of createReadStream(beside)) sum.update(some as Buffer)
        if (sum.digest('hex') !== part.sha256) { rmSync(beside, { force: true }); throw Error('other bytes') }
        if (part.unpacks) await this.#unpack(beside, part.unpacks); else renameSync(beside, join(this.#dir, part.name))
        return
      } catch (error) { if (signal.aborted) throw error }
    }
    throw Error('not fetched')
  }
  async #unpack(zip: string, name: string) {
    const into = join(this.#dir, name + '.new')
    rmSync(into, { recursive: true, force: true }); mkdirSync(into)
    // Windows brings one that reads zip files too.
    const tar = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    await new Promise<void>((resolve, reject) => spawn(tar, ['-xf', zip, '-C', into], { windowsHide: true, stdio: 'ignore' }).on('error', reject).on('close', (code) => code ? reject(Error('unpack')) : resolve()))
    renameSync(into, join(this.#dir, name)); rmSync(zip, { force: true })
  }
  /** Gives the room on the disk back. */
  remove() {
    this.#stop?.abort(); this.#down()
    for (const part of this.#parts) for (const name of [part.name, part.name + '.part', ...(part.unpacks ? [part.unpacks, part.unpacks + '.new'] : [])]) rmSync(join(this.#dir, name), { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
    this.#failed = false
  }
  close() { this.#stop?.abort(); this.#down() }

  #down() {
    if (this.#idle) clearTimeout(this.#idle)
    this.#idle = null; this.#up = null
    this.#child?.kill(); this.#child = null
    rmSync(join(this.#dir, 'running.json'), { force: true })
  }
  async #start(more: string[]) {
    // One that outlived a Pivoom that was cut off is known by its key.
    try {
      const left = JSON.parse(readFileSync(join(this.#dir, 'running.json'), 'utf8')) as { port: number; key: string; pid: number }
      const known = await fetch(`http://127.0.0.1:${left.port}/v1/models`, { headers: { authorization: 'Bearer ' + left.key }, signal: AbortSignal.timeout(1000) })
      if (known.ok) process.kill(left.pid)
    } catch {}
    const port = await freePort(), key = randomUUID()
    const child = spawn(join(this.#dir, ENGINE, 'llama-server.exe'), ['-m', join(this.#dir, MODEL), '--host', '127.0.0.1', '--port', String(port), '-c', '4096', '-np', '1', '--no-webui', ...more],
      { cwd: this.#dir, windowsHide: true, stdio: 'ignore', env: { ...process.env, LLAMA_API_KEY: key } })
    let ended = false
    child.on('error', () => { ended = true }).on('exit', () => { ended = true; if (this.#child === child) { this.#child = null; this.#up = null } })
    this.#child = child
    writeFileSync(join(this.#dir, 'running.json'), JSON.stringify({ port, key, pid: child.pid }))
    for (const until = Date.now() + 60_000; Date.now() < until && !ended; await delay(100)) {
      if (await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) }).then((one) => one.ok, () => false)) return { port, key }
    }
    child.kill()
    throw Error('not started')
  }

  run: Ask = (text, language) => {
    const mine = this.#line.then(async () => {
      if (!this.state?.ready) throw new CoreError('translator_missing', 409)
      if (this.#idle) clearTimeout(this.#idle)
      this.#idle = null
      try {
        // A graphics card it cannot get on with is left out.
        this.#up ??= this.#start([]).catch(() => this.#start(['--device', 'none', '-ngl', '0']))
        const { port, key } = await this.#up
        return await inPieces(text, async (piece) => {
          const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(120_000),
            headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
            body: JSON.stringify({ messages: [{ role: 'user', content: `将以下文本翻译为${NAMES[language]}，注意只需要输出翻译后的结果，不要额外解释：\n\n${piece}` }], temperature: 0, repeat_penalty: 1.05, max_tokens: 2000 }) })
          const said = (await response.json() as { choices?: { message?: { content?: string } }[] }).choices?.[0]?.message?.content
          if (!response.ok || !said) throw Error('nothing came')
          return said
        })
      } catch { this.#down(); throw new CoreError('translate_failed', 502) } finally {
        if (this.#child) (this.#idle = setTimeout(() => this.#down(), IDLE)).unref()
      }
    })
    this.#line = mine.catch(() => {})
    return mine
  }
}

/** What was put into words once is not worked out again while Pivoom runs. */
export class Translations {
  #run: Ask
  #done = new Map<string, Promise<string>>()
  constructor(run: Ask) { this.#run = run }
  of(id: string, text: string, language: Language): Promise<string> {
    const key = language + ':' + id + ':' + text.length, known = this.#done.get(key)
    if (known) return known
    if (this.#done.size >= 200) this.#done.delete(this.#done.keys().next().value!)
    const asked = this.#run(text, language)
    this.#done.set(key, asked)
    asked.catch(() => this.#done.delete(key))
    return asked
  }
}
