import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Installs Pivoom's own Claude Code plugin through Claude Code's own plugin commands.
// Claude's settings and plugin lists are copied aside first, with their hashes, so
// the person can put them back by hand if anything goes wrong.
export const BRIDGE = 'pivoom-desktop-bridge'
export const MARKETPLACE = 'pivoom'
// In the installed app the plugin sits unpacked beside the archive (see desktop/tools/pack.mjs).
export const unpacked = (path:string) => path.replace(/([\\/])app\.asar(?=[\\/])/, '$1app.asar.unpacked')
// The version the app ships; an installed plugin of another version is replaced when the link is turned on.
export function bundledBridgeVersion(source = bundledBridge()):string|null {
  try { const v = JSON.parse(readFileSync(join(source, '.claude-plugin', 'plugin.json'), 'utf8')).version; return typeof v === 'string' ? v : null } catch { return null }
}
export const bundledBridge = () => unpacked(join(dirname(fileURLToPath(import.meta.url)), '..', 'claude-plugins', BRIDGE))

type Run = (file:string, args:string[]) => Promise<{ code:number, stdout:string }>
const run:Run = (file, args) => new Promise(resolve => {
  execFile(file, args, { windowsHide:true, timeout:120000, maxBuffer:1 << 20 }, (error, stdout) => {
    resolve({ code:error ? (typeof (error as any).code === 'number' ? (error as any).code : 1) : 0, stdout:String(stdout ?? '') })
  })
})

export type BridgeOptions = { claude:string, home?:string, source?:string, run?:Run, now?:()=>Date }
export type BridgeResult = { ok:true, backup?:string } | { ok:false, reason:'install_failed'|'uninstall_failed'|'source_missing', step?:string }

function paths(home:string) {
  return {
    copy:join(home, '.pivoom', 'claude-plugin', BRIDGE),
    backups:join(home, '.pivoom', 'claude-host', 'backup'),
    claude:join(home, '.claude'),
  }
}

/** Copies Claude Code's settings and plugin lists aside; returns the backup folder. */
export function backupClaudeSettings(home:string, now = new Date()) {
  const p = paths(home)
  const dir = join(p.backups, now.toISOString().replace(/[:.]/g, '-'))
  mkdirSync(dir, { recursive:true })
  const files:{ name:string, from:string, sha256:string }[] = []
  for (const name of ['settings.json', join('plugins', 'installed_plugins.json'), join('plugins', 'known_marketplaces.json')]) {
    const from = join(p.claude, name)
    if (!existsSync(from)) continue
    const bytes = readFileSync(from)
    const to = join(dir, name.replace(/[\\/]/g, '__'))
    writeFileSync(to, bytes)
    files.push({ name, from, sha256:createHash('sha256').update(bytes).digest('hex') })
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ at:now.toISOString(), files,
    restore:'Copy each file back over the path in "from", with Claude closed.' }, null, 2))
  return dir
}

export async function installClaudeBridge(options:BridgeOptions):Promise<BridgeResult> {
  const home = options.home ?? homedir(), exec = options.run ?? run
  const source = options.source ?? bundledBridge()
  if (!existsSync(join(source, '.claude-plugin', 'plugin.json'))) return { ok:false, reason:'source_missing' }
  const backup = backupClaudeSettings(home, options.now?.())
  const p = paths(home)
  rmSync(p.copy, { recursive:true, force:true })
  mkdirSync(dirname(p.copy), { recursive:true })
  cpSync(source, p.copy, { recursive:true })
  const added = await exec(options.claude, ['plugin', 'marketplace', 'add', p.copy, '--scope', 'user'])
  if (added.code !== 0) return { ok:false, reason:'install_failed', step:'marketplace' }
  const installed = await exec(options.claude, ['plugin', 'install', BRIDGE + '@' + MARKETPLACE, '--scope', 'user'])
  if (installed.code !== 0) return { ok:false, reason:'install_failed', step:'install' }
  return { ok:true, backup }
}

export async function uninstallClaudeBridge(options:BridgeOptions):Promise<BridgeResult> {
  const home = options.home ?? homedir(), exec = options.run ?? run
  const backup = backupClaudeSettings(home, options.now?.())
  const removed = await exec(options.claude, ['plugin', 'uninstall', BRIDGE + '@' + MARKETPLACE, '--scope', 'user'])
  if (removed.code !== 0) return { ok:false, reason:'uninstall_failed', step:'uninstall' }
  await exec(options.claude, ['plugin', 'marketplace', 'remove', MARKETPLACE])
  rmSync(paths(home).copy, { recursive:true, force:true })
  return { ok:true, backup }
}
