// Where the platforms keep their program when it is not on PATH. Looked up at every start of the core: an update may
// put the program into another folder. Only looks at names and dates; reads nothing inside.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const isFile = (file) => Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile())
const folders = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)) } catch { return [] } }
const newest = (files) => files.filter(isFile).map((file) => [fs.statSync(file).mtimeMs, file]).sort((a, b) => b[0] - a[0])[0]?.[1]

function platformPaths(env = process.env) {
  const home = env.LOCALAPPDATA
  if (!home) return {}
  const onPath = (name) => (env.PATH || env.Path || '').split(path.delimiter).filter(path.isAbsolute).some((dir) => isFile(path.join(dir, name)))
  const found = {
    codex: onPath('codex.exe') ? null : newest(folders(path.join(home, 'OpenAI', 'Codex', 'bin')).map((dir) => path.join(dir, 'codex.exe'))),
    agy: onPath('agy.exe') ? null : newest([path.join(home, 'agy', 'bin', 'agy.exe')]),
  }
  return Object.fromEntries(Object.entries(found).filter(([, file]) => file))
}

module.exports = { platformPaths }
