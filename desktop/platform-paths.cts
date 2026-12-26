// Where the platforms keep their program when it is not on PATH. Looked up at every start of the core, and again when
// the user looks for platforms: an update may put the program into another folder, and what was installed while Pivoom
// runs is not on the PATH it was started with. Only looks at names and dates; reads nothing inside.
'use strict'

const fs = require('node:fs') as typeof import('node:fs')
const path = require('node:path') as typeof import('node:path')
const { execFile } = require('node:child_process') as typeof import('node:child_process')

/** What a look around the machine adds to this process's own environment. */
export interface Surroundings { path: string; dsh: string[]; workbuddy?: string }

const isFile = (file: string) => Boolean(fs.statSync(file, { throwIfNoEntry: false })?.isFile())
const folders = (dir: string) => { try { return fs.readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join(dir, entry.name)) } catch { return [] } }
const newest = (files: string[]) => files.filter(isFile).map((file) => [fs.statSync(file).mtimeMs, file] as const).sort((a, b) => b[0] - a[0])[0]?.[1]
const inPath = (value: string | undefined, name: string) => (value || '').split(path.delimiter).filter(path.isAbsolute).map((dir) => path.join(dir, name)).find(isFile)

function platformPaths(env: NodeJS.ProcessEnv = process.env, around: Surroundings = { path: '', dsh: [] }): Record<string, string> {
  const home = env.LOCALAPPDATA
  if (!home) return {}
  // The core looks on the PATH it was started with by itself.
  const own = env.PATH || env.Path
  const beyond = (name: string, ...known: string[]) => (inPath(own, name) ? undefined : inPath(around.path, name) ?? newest(known))
  // DSH's program is a script the core cannot find by name. The desktop program keeps one inside its own folder.
  const dsh = [inPath(own, 'dsh.cmd'), inPath(around.path, 'dsh.cmd'),
    ...around.dsh.filter(path.isAbsolute).map((dir) => path.join(dir, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')),
    env.APPDATA && path.join(env.APPDATA, 'npm', 'dsh.cmd')]
  const found = {
    codex: beyond('codex.exe', ...folders(path.join(home, 'OpenAI', 'Codex', 'bin')).map((dir) => path.join(dir, 'codex.exe'))),
    agy: beyond('agy.exe', path.join(home, 'agy', 'bin', 'agy.exe')),
    claude: beyond('claude.exe'),
    dsh: dsh.find((file): file is string => Boolean(file) && isFile(file!)),
    workbuddy: [around.workbuddy, path.join(home, 'Programs', 'WorkBuddy', 'WorkBuddy.exe')].find((file): file is string => Boolean(file) && path.isAbsolute(file!) && isFile(file!)),
  }
  return Object.fromEntries(Object.entries(found).filter((entry): entry is [string, string] => Boolean(entry[1])))
}

// The PATH as it is saved now, and where the DSH and WorkBuddy desktop programs are. Reads only these values.
const LOOK = `[Console]::OutputEncoding=[Text.Encoding]::UTF8
$dsh=Get-ChildItem HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall,HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall -ErrorAction SilentlyContinue |
  Get-ItemProperty -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'DeepSeek Harness*' -and $_.InstallLocation } | ForEach-Object { [string]$_.InstallLocation }
$wb=(Get-ItemProperty 'Registry::HKEY_CLASSES_ROOT\\workbuddy\\shell\\open\\command' -ErrorAction SilentlyContinue).'(default)'
@{ workbuddy=$(if($wb -match '^"([^"]+\\.exe)"'){$matches[1]}); path=[Environment]::GetEnvironmentVariable('Path','User')+';'+[Environment]::GetEnvironmentVariable('Path','Machine'); dsh=@($dsh) } | ConvertTo-Json -Compress`

function readSurroundings(text: string): Surroundings | null {
  try {
    const read = JSON.parse(text.replace(/^\uFEFF/, ''))
    return { path: typeof read.path === 'string' ? read.path : '', dsh: Array.isArray(read.dsh) ? read.dsh.filter((dir: unknown) => typeof dir === 'string') : [], ...(typeof read.workbuddy === 'string' ? { workbuddy: read.workbuddy } : {}) }
  } catch { return null }
}

/** Null when the look failed: what was known stays. */
function lookAround(env: NodeJS.ProcessEnv = process.env): Promise<Surroundings | null> {
  if (process.platform !== 'win32') return Promise.resolve(null)
  const shell = path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  return new Promise((resolve) => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(LOOK, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 10000, maxBuffer: 1 << 20, encoding: 'utf8' }, (error, stdout) => resolve(error ? null : readSurroundings(stdout)))
  })
}

/** Looks until every missing program is found: an update takes the old one away some time before the new one is there. */
async function lookUntilFound(missing: Set<string>, look: () => Promise<Record<string, string>>, waits = [0, 5000, 30000, 120000, 600000]) {
  for (const wait of waits) {
    if (wait) await new Promise((resolve) => { setTimeout(resolve, wait).unref() })
    const found = await look()
    for (const platform of missing) if (found[platform]) missing.delete(platform)
    if (!missing.size) return
  }
  missing.clear()
}

const api = { platformPaths, lookAround, readSurroundings, lookUntilFound }
/** What require('./platform-paths.cts') gives. */
export type PlatformPathsModule = typeof api
module.exports = api
