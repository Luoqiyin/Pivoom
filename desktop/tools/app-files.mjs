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
// Named in main.cjs by folder or through path.join, so following references does not reach them.
const STARTS = [
  'desktop/main.cjs', 'desktop/preload.cjs', 'desktop/permission-preload.cjs', 'desktop/connect-preload.cjs',
  'desktop/approval/index.html', 'desktop/connect/index.html', 'web/desktop.html', 'core/entry.mjs', 'LICENSE',
]
const FOLDERS = ['desktop/assets/png']

export function appFiles(root) {
  const found = new Set()
  const follow = (file) => {
    if (found.has(file)) return
    const full = path.join(root, file)
    if (!fs.statSync(full, { throwIfNoEntry: false })?.isFile()) throw new Error('missing: ' + file)
    found.add(file)
    if (!/\.(?:[cm]?js|html)$/.test(file)) return
    const text = fs.readFileSync(full, 'utf8')
    for (const pattern of REFERENCES) for (const [, to] of text.matchAll(pattern)) follow(path.posix.join(path.posix.dirname(file), to))
  }
  STARTS.forEach(follow)
  for (const folder of FOLDERS) for (const name of fs.readdirSync(path.join(root, folder))) found.add(`${folder}/${name}`)
  return [...found].sort()
}
