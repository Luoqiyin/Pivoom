import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { inPieces, LocalTranslator, pieces, Translations } from './translate.mts'

test('a piece is translated once, only when asked, and asked again after it failed', async () => {
  let asked = 0, broken = true
  const translations = new Translations(async (text, language) => { asked++; if (broken) throw Error('down'); return language + ':' + text })
  await assert.rejects(translations.of('e', 'hi', 'zh'))
  await new Promise((resolve) => setImmediate(resolve))
  broken = false
  assert.deepEqual(await Promise.all([translations.of('e', 'hi', 'zh'), translations.of('e', 'hi', 'zh')]), ['zh:hi', 'zh:hi'])
  assert.equal(asked, 2)
})

test('long words are cut at lines, and code, blank lines and their order stay', async () => {
  const text = 'First.\n\n```js\nconst a = 1\n```\n\n' + 'A line of words.\n'.repeat(200) + '---\n'
  assert.equal(pieces(text).map((one) => one.text).join(''), text)
  assert.ok(pieces(text).every((one) => one.text.length <= 1300))
  const seen: string[] = []
  const out = await inPieces(text, async (piece) => { seen.push(piece); return ' ' + piece.toUpperCase() + '\n' })
  assert.equal(out, text.replace('First.', 'FIRST.').replaceAll('A line of words.', 'A LINE OF WORDS.'))
  assert.ok(seen.every((piece) => !piece.includes('const a')))
})

test('it is fetched once, goes on where it was cut off, and other bytes are never taken', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'translate-')), whole = Buffer.from('model '.repeat(5000))
  const asked: string[] = []
  const server = createServer((request, response) => {
    asked.push(request.url + ' ' + (request.headers.range ?? ''))
    if (request.url === '/wrong') return response.end(Buffer.alloc(whole.length))
    const from = Number(/bytes=(\d+)-/.exec(request.headers.range ?? '')?.[1] ?? 0)
    response.writeHead(from ? 206 : 200); response.end(whole.subarray(from))
  }).listen(0, '127.0.0.1')
  await new Promise((resolve) => server.once('listening', resolve))
  t.after(() => { server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }) })
  const at = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const part = (from: string[]) => [{ name: 'model.bin', bytes: whole.length, sha256: createHash('sha256').update(whole).digest('hex'), from: from.map((one) => at + one) }]
  const done = async (one: LocalTranslator) => { for (const end = Date.now() + 8000; one.state!.got !== null; await delay(10)) assert.ok(Date.now() < end) }

  const none = new LocalTranslator(dir, part(['/wrong']))
  assert.deepEqual({ ...none.state }, { ready: false, bytes: whole.length, got: null })
  await assert.rejects(none.run('hello', 'zh'), /translator_missing/)
  none.install(); await done(none)
  assert.equal(none.state?.failed, true); assert.deepEqual(readdirSync(dir), [])

  writeFileSync(join(dir, 'model.bin.part'), whole.subarray(0, 1000))
  asked.length = 0
  const local = new LocalTranslator(dir, part(['/right']))
  local.install(); local.install(); await done(local)
  assert.deepEqual(asked, ['/right bytes=1000-'])
  assert.deepEqual(local.state, { ready: true, bytes: whole.length, got: null })
  assert.ok(readFileSync(join(dir, 'model.bin')).equals(whole))
  local.remove()
  assert.deepEqual(readdirSync(dir), [])
  assert.equal(new LocalTranslator(dir, []).state, null, 'nothing to offer on other computers')
})
