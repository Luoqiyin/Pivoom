// What belongs into the installed app: everything the entry points lead to, and nothing else. Tests, the demo page, the
// browser UI of the first phase and check scripts stay out because nothing the app starts refers to them.
import fs from 'node:fs'
import path from 'node:path'

const REFERENCES = [
  /\bfrom\s+['"](\.[^'"]+)['"]/g,
  /\bimport\s*\(?\s*['"](\.[^'"]+)['"]/g,
  /\brequire\(\s*['"](\.[^'"]+)['"]\s*\)/g,
  /\bnew URL\(\s*['"](\.[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g,
  /\b(?:src|href)=['"](\.[^'"]+|[\w-]+\.(?:js|css))['"]/g,
]
// Named in main.cts by folder or through path.join, so following references does not reach them.
const STARTS = [
  'desktop/main.cts', 'desktop/preload.cjs', 'desktop/permission-preload.cjs', 'desktop/connect-preload.cjs',
  'desktop/approval/index.html', 'desktop/connect/index.html', 'web/desktop.html', 'core/entry.mts', 'LICENSE',
  'dsh-plugins/permission.yml', 'dsh-plugins/pivoom-permission.js',
]
const FOLDERS = ['desktop/assets/png']
// The plugins Pivoom installs into Claude Code and DSH are copied from the app itself, whole, so they ship as they are.
const TREES = ['claude-plugins/pivoom-desktop-bridge', 'dsh-plugins/pivoom-dsh-host']

export function appFiles(root) {
  const found = new Set()
  const follow = (file) => {
    if (found.has(file)) return
    const full = path.join(root, file)
    if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) throw new Error('missing: ' + file)
    found.add(file)
    if (!/\.(?:[cm]?[jt]s|html)$/.test(file)) return
    // What is imported for its types only, in TypeScript or in a JSDoc comment, is gone when the file runs.
    const text = fs.readFileSync(full, 'utf8').replace(/^import type .*$/gm, '').replace(/\/\*\*[\s\S]*?\*\//g, '')
    for (const pattern of REFERENCES) for (const [, to] of text.matchAll(pattern)) follow(path.posix.join(path.posix.dirname(file), to))
  }
  STARTS.forEach(follow)
  for (const folder of FOLDERS) for (const name of fs.readdirSync(path.join(root, folder))) found.add(`${folder}/${name}`)
  for (const tree of TREES) for (const name of fs.readdirSync(path.join(root, tree), { recursive: true })) {
    const file = `${tree}/${name.split(path.sep).join('/')}`
    if (fs.statSync(path.join(root, file)).isFile()) found.add(file)
  }
  return [...found].sort()
}
