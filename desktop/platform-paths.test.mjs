import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const { platformPaths } = createRequire(import.meta.url)('./platform-paths.cjs')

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
