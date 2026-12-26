import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const { platformPaths, readSurroundings, lookUntilFound } = createRequire(import.meta.url)('./platform-paths.cts')

test('the program is found where the newest update put it, and PATH goes first', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pivoom-paths-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const put = (minutes, ...parts) => {
    const file = path.join(home, ...parts)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '')
    const at = new Date(Date.now() - minutes * 60000)
    fs.utimesSync(file, at, at)
    return file
  }
  assert.deepEqual(platformPaths({ LOCALAPPDATA: home, PATH: '' }), {})
  put(90, 'OpenAI', 'Codex', 'bin', 'aaa', 'codex.exe')
  const now = put(5, 'OpenAI', 'Codex', 'bin', 'bbb', 'codex.exe')
  put(1, 'OpenAI', 'Codex', 'bin', 'ccc', 'other.exe')
  const agy = put(5, 'agy', 'bin', 'agy.exe')
  assert.deepEqual(platformPaths({ LOCALAPPDATA: home, PATH: '' }), { codex: now, agy })
  assert.deepEqual(platformPaths({ LOCALAPPDATA: home, PATH: path.dirname(agy) }), { codex: now })
  assert.deepEqual(platformPaths({}), {})
})

test('what was installed while Pivoom runs is found on the PATH as it is saved now', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pivoom-paths-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const put = (...parts) => { const file = path.join(home, ...parts); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, ''); return file }
  const claude = put('new', 'claude.exe')
  const dsh = put('DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
  const env = { LOCALAPPDATA: home, PATH: '' }
  assert.deepEqual(platformPaths(env), {})
  assert.deepEqual(platformPaths(env, { path: path.dirname(claude), dsh: [path.join(home, 'DeepSeek Harness')] }), { claude, dsh })
  assert.deepEqual(platformPaths({ ...env, PATH: path.dirname(claude) }, { path: path.dirname(claude), dsh: [] }), {})
  const workbuddy = put('elsewhere', 'WorkBuddy.exe')
  assert.deepEqual(platformPaths(env, { path: '', dsh: [], workbuddy }), { workbuddy })
  assert.deepEqual(platformPaths(env, { path: '', dsh: [], workbuddy: path.join(home, 'gone.exe') }), {})
})

test('a look that gives anything unexpected adds nothing', () => {
  assert.deepEqual(readSurroundings('{"path":"C:\\\\a","dsh":["D:\\\\b",3]}'), { path: 'C:\\a', dsh: ['D:\\b'] })
  assert.deepEqual(readSurroundings('{"path":"","dsh":[],"workbuddy":"D:\\\\w.exe"}'), { path: '', dsh: [], workbuddy: 'D:\\w.exe' })
  assert.deepEqual(readSurroundings('{"path":"","dsh":[],"workbuddy":null}'), { path: '', dsh: [] })
  assert.deepEqual(readSurroundings('{"path":null,"dsh":"x"}'), { path: '', dsh: [] })
  assert.equal(readSurroundings('oops'), null)
})

test('a missing program is looked for again until it is there, and no longer', async () => {
  const missing = new Set(['codex'])
  const seen = [{}, { agy: 'x' }, { codex: 'y' }, { codex: 'z' }]
  let looks = 0
  await lookUntilFound(missing, async () => seen[looks++], [0, 1, 1, 1])
  assert.deepEqual([looks, missing.size], [3, 0])
  const never = new Set(['codex'])
  looks = 0
  await lookUntilFound(never, async () => { looks += 1; return {} }, [0, 1])
  assert.deepEqual([looks, never.size], [2, 0], 'it stops, and the next failure may ask afresh')
})
