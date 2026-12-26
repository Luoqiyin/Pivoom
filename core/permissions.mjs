import { lstatSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path'

export const tiers = ['observe','limited','trusted','full']

// Only decide on declared operations and paths. Never infer a safe file edit
// from free text, a command line or a diff with an unknown destination.
function within(root, target) {
  const part = relative(root, target)
  return part !== '' && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part)
}

export function localFile(root, name) {
  if (typeof name !== 'string' || !name || /[\0\r\n]/.test(name) ||
      name.split(/[\\/]/).includes('..')) return false
  if (process.platform === 'win32' && (/^[\\/]{2}|^[a-z]:(?![\\/])/i.test(name) ||
      name.replace(/^[a-z]:/i,'').includes(':') ||
      name.split(/[\\/]/).some(p => /[. ]$/.test(p) || /^(?:con|aux|prn|nul|com\d|lpt\d)(?:\.|$)/i.test(p)))) return false
  try {
    const file = resolve(root, name)
    if (!within(root, file)) return false
    const base = realpathSync.native(root)
    const existing = lstatSync(file, { throwIfNoEntry: false })
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1) return false
      return within(base, realpathSync.native(file))
    }
    // A new leaf is safe to classify only under an existing, verifiable parent.
    const parent = realpathSync.native(dirname(file))
    return statSync(parent).isDirectory() && (parent === base || within(base, parent))
  } catch { return false }
}

export function decide(tier, root, tool) {
  if (tier === 'full') return 'allow'
  if (['read','search'].includes(tool.kind)) return 'allow'
  if (tier === 'observe') return 'reject'
  if (tier === 'trusted' && ['create','edit'].includes(tool.kind) &&
      Array.isArray(tool.locations) && tool.locations.length &&
      tool.locations.every(item => localFile(root, item?.path))) return 'allow'
  return 'ask'
}
