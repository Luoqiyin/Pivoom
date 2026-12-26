import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import type { ArchivePlaceModule } from './archive-place.cts'

const { readPlace, keepPlace, within, copyArchive, catchUp } = createRequire(import.meta.url)('./archive-place.cts') as ArchivePlaceModule
const temp = (t: { after(f: () => void): void }) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pivoom-place-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir }
const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text) }

test('the first name is kept when the language changes; a damaged note falls back to the usual place', (t) => {
  const home = temp(t), file = path.join(home, 'data', 'archive-place.json')
  assert.equal(readPlace(file, home, '枢间档案').dir, path.join(home, '枢间档案'))
  assert.equal(readPlace(file, home, 'Pivoom Archive').dir, path.join(home, '枢间档案'))
  keepPlace(file, { dir: path.join(home, 'x'), usual: path.join(home, '枢间档案') })
  assert.equal(readPlace(file, home, 'n').dir, path.join(home, 'x'))
  fs.writeFileSync(file, '{"dir":3'); assert.equal(readPlace(file, home, 'n').dir, path.join(home, 'n'))
})

test('only what lies in the archive may be opened; a link does not lead out of it', (t) => {
  const home = temp(t), root = path.join(home, 'a'), out = path.join(home, 'ab')
  fs.mkdirSync(path.join(root, '..文档'), { recursive: true }); fs.mkdirSync(out)
  assert.equal(within(root, root), true); assert.equal(within(root, path.join(root, '..文档')), true)
  for (const one of [out, home, path.join(root, '..', 'ab'), 'C:\\Windows']) assert.equal(within(root, one), false, one)
  fs.symlinkSync(out, path.join(root, 'link'), 'junction')
  assert.equal(within(root, path.join(root, 'link')), false)
})

test('a move copies all of it, brings along what was saved meanwhile and leaves the old folder to the caller', async (t) => {
  const home = temp(t), from = path.join(home, 'old'), to = path.join(home, 'new', 'place')
  put(path.join(from, '目标', '文档', 'a.md'), '一'); put(path.join(from, '目标', '进度.md'), 'before'); fs.mkdirSync(path.join(from, '目标', '产出'))
  assert.deepEqual(await copyArchive(from, to), { ok: true })
  assert.equal(fs.existsSync(path.join(to, '目标', '产出')), true)
  // The new place is written to already; the old one still got a file and a longer one.
  put(path.join(to, '目标', '进度.md'), 'after, longer'); fs.utimesSync(path.join(to, '目标', '进度.md'), new Date(Date.now() + 5000), new Date(Date.now() + 5000))
  put(path.join(from, '目标', '产出', 'late.txt'), 'late'); put(path.join(from, '目标', '文档', 'a.md'), '一二三')
  fs.utimesSync(path.join(from, '目标', '文档', 'a.md'), new Date(Date.now() + 5000), new Date(Date.now() + 5000))
  assert.equal(await catchUp(from, to), true)
  assert.equal(fs.readFileSync(path.join(to, '目标', '文档', 'a.md'), 'utf8'), '一二三')
  assert.equal(fs.readFileSync(path.join(to, '目标', '产出', 'late.txt'), 'utf8'), 'late')
  assert.equal(fs.readFileSync(path.join(to, '目标', '进度.md'), 'utf8'), 'after, longer')
  assert.equal(fs.existsSync(path.join(from, '目标', '文档', 'a.md')), true)
})

test('a copy that cannot be made leaves nothing behind, and an archive that is not there yet only needs the folder', async (t) => {
  const home = temp(t), from = path.join(home, 'old'), blocked = path.join(home, 'file')
  put(path.join(from, 'a.md'), 'x'); fs.writeFileSync(blocked, 'x')
  assert.equal((await copyArchive(from, path.join(blocked, 'in'))).ok, false)
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'x')
  assert.deepEqual(await copyArchive(path.join(home, 'none'), path.join(home, 'new')), { ok: true }); assert.equal(fs.existsSync(path.join(home, 'new')), true)
})
