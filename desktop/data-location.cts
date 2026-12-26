// Choosing where Pivoom keeps its data. Everything here is main-process work:
// no window, no page and no dependency on Electron, so it can be tested on temporary folders.
// The pointer lives in the usual place (%APPDATA%\Pivoom\data-location.json on Windows).
// The old folder is deleted only after the new copy passed its checks and the app opened it;
// then only Pivoom's own entries go, never unrelated files someone placed there.
'use strict'

import type { Dirent, Stats, StatsFs } from 'node:fs'

const fs = require('node:fs') as typeof import('node:fs')
const path = require('node:path') as typeof import('node:path')
const os = require('node:os') as typeof import('node:os')
const crypto = require('node:crypto') as typeof import('node:crypto')
const { execFileSync } = require('node:child_process') as typeof import('node:child_process')
const { DatabaseSync } = require('node:sqlite') as typeof import('node:sqlite')

const POINTER = 'data-location.json'
const PATH_POINTER = 'data-location.path'
const RESERVE = 8 * 1024 * 1024
const VERSION = 1

export type LocationFailure =
  | 'bad_path' | 'same_location' | 'inside_each_other' | 'system_directory' | 'inside_install'
  | 'network_path' | 'network_drive' | 'drive_type_unknown' | 'not_directory' | 'not_empty'
  | 'not_writable' | 'source_missing' | 'not_enough_space' | 'pointer_damaged'
export interface MoveOutcome { ok: boolean; at: number; to: string; code?: string; message?: string }
export interface PendingMove { id: string; from: string; to: string; at: number; staging: string; made?: true }
export interface Cleanup { from: string; to: string; confirmedAt?: number; lastError?: string; lastAt?: number; keepSessions?: string[] }
interface Pointer { version: number; current?: string; pending?: PendingMove; result?: MoveOutcome; cleanup?: Cleanup; earlier?: string[]; cleaned?: Omit<Cleanup, 'confirmedAt' | 'lastError'> & { at: number } }
export interface LocationOptions {
  defaultRoot: string
  appDirs?: string[]
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  homedir?: string
  driveType?: (root: string) => number | null
  freeBytes?: (dir: string) => number
  remove?: (entry: string) => void
  now?: () => number
}
export interface StartResult {
  root: string
  defaultRoot: string
  pointerFile: string
  moved?: MoveOutcome
  result?: MoveOutcome
  stop?: { code: string; message: string }
}
export interface LocationStatus {
  root: string
  defaultRoot: string
  bytes: number
  pending: PendingMove | null
  result: MoveOutcome | null
  cleanup: Cleanup | null
  cleaned: { from: string; to: string; at: number } | null
  stop?: { code: string; message: string }
}

// Entries Pivoom or the Chromium profile it owns creates directly in userData.
// Anything else someone put in the old folder is deliberately left alone.
const OWNED = new Set([
  'core-v2', 'browser', 'avatar-packs', 'theme-scripts.json', 'language.json', 'usage-keys.json', 'platform-paths.json', 'archive-place.json',
  'blob_storage', 'Cache', 'Code Cache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'DIPS', 'DIPS-wal', 'Extension State',
  'GPUCache', 'GPUPersistentCache', 'GrShaderCache', 'Local State', 'Local Storage', 'Network', 'Preferences',
  'Session Storage', 'ShaderCache', 'Shared Dictionary', 'declarative_performance_observer.db',
  'declarative_performance_observer.db-journal', 'Partitions', 'Service Worker', 'IndexedDB', 'databases', 'File System',
  'Shared Storage', 'WebStorage', 'Network Persistent State', 'TransportSecurity', 'Trust Tokens', 'Reporting and NEL',
  'Private State Tokens', 'Segmentation Platform', 'Site Characteristics Database', 'Crashpad', 'Dictionaries',
  'Safe Browsing', 'SSLErrorAssistant', 'CertificateRevoker', 'ZxcvbnData', 'OriginTrials', 'Subresource Filter',
  'PKIMetadata', 'component_crx_cache', 'extensions_crx_cache', 'First Run', 'Last Version',
])
// What tells where the data is. It stays in the usual folder whatever moves.
const CONTROLS = [POINTER, PATH_POINTER, POINTER + '.tmp', PATH_POINTER + '.tmp']

const norm = (one: string) => path.resolve(one)
const lower = (one: string) => process.platform === 'win32' ? one.toLowerCase() : one
const same = (a: string, b: string) => lower(norm(a)) === lower(norm(b))
function inside(child: string, parent: string): boolean {
  const rel = path.relative(lower(norm(parent)), lower(norm(child)))
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel)
}
const overlap = (a: string, b: string) => same(a, b) || inside(a, b) || inside(b, a)
const pointerOf = (defaultRoot: string) => path.join(norm(defaultRoot), POINTER)

function readPointer(file: string): { value: Pointer; damaged?: boolean; missing?: boolean } {
  if (!fs.existsSync(file)) return { value: { version: VERSION }, missing: true }
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!raw || raw.version !== VERSION || (raw.current !== undefined && typeof raw.current !== 'string')) return { value: { version: VERSION }, damaged: true }
    if (raw.pending && (typeof raw.pending.to !== 'string' || typeof raw.pending.from !== 'string' || typeof raw.pending.id !== 'string' || typeof raw.pending.staging !== 'string' || !path.isAbsolute(raw.pending.to) || !path.isAbsolute(raw.pending.from) || !path.isAbsolute(raw.pending.staging))) return { value: { version: VERSION }, damaged: true }
    if (raw.cleanup && (typeof raw.cleanup.from !== 'string' || typeof raw.cleanup.to !== 'string' || !path.isAbsolute(raw.cleanup.from) || !path.isAbsolute(raw.cleanup.to))) return { value: { version: VERSION }, damaged: true }
    if (raw.current !== undefined && !path.isAbsolute(raw.current)) return { value: { version: VERSION }, damaged: true }
    return { value: raw }
  } catch { return { value: { version: VERSION }, damaged: true } }
}
function writePointer(file: string, value: Pointer): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1), { encoding: 'utf8', flag: 'w' })
  fs.renameSync(tmp, file)
  writeAddresses(file, value)
}
/**
 * For the uninstaller, which cannot read JSON: a place on each line, the one in use first, then those where folders of
 * sessions were left. UTF-16LE with a BOM keeps every path readable. The JSON file is what counts, so failing here
 * never fails a move; every start writes it again when it is not right.
 */
function writeAddresses(file: string, value: Pointer): void {
  const to = path.join(path.dirname(file), PATH_POINTER), places = [value.current ?? path.dirname(file), ...value.earlier ?? []]
  const text = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(places.filter((one, at) => places.findIndex((other) => same(one, other)) === at).join('\r\n'), 'utf16le')])
  try { if (fs.existsSync(to) && fs.readFileSync(to).equals(text)) return } catch {}
  try { fs.writeFileSync(to + '.tmp', text); fs.renameSync(to + '.tmp', to) } catch {}
}

/** One of Pivoom's own earlier places, holding nothing but the pointer and the folders of sessions left there. */
function leftOnly(dir: string, value: Pointer, defaultRoot: string): boolean {
  if (![defaultRoot, ...value.earlier ?? []].some((one) => same(one, dir))) return false
  return fs.readdirSync(dir).every((one) => same(dir, defaultRoot) && (CONTROLS.includes(one) || one === 'lockfile')
    || one === 'core-v2' && fs.readdirSync(path.join(dir, one)).every((below) => below === 'sessions'))
}

/** Number of bytes in ordinary files below a folder. Links and special files are not counted. */
function folderBytes(dir: string, skip?: string): number {
  let total = 0
  const skipped = skip ? CONTROLS.map((one) => path.join(path.dirname(skip), one)) : []
  const visit = (at: string) => {
    for (const ent of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, ent.name)
      if (skipped.some((one) => same(full, one))) continue
      if (ent.isDirectory()) visit(full)
      else if (ent.isFile()) total += fs.lstatSync(full).size
    }
  }
  if (fs.statSync(dir).isDirectory()) visit(dir)
  return total
}

function driveTypeOf(root: string): number | null {
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `[int](New-Object -ComObject Scripting.FileSystemObject).GetDrive('${root.replace(/'/g, '').slice(0, 2)}').DriveType`], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim()
    const value = Number(out)
    return Number.isFinite(value) ? value : null
  } catch { return null }
}

/** Why this folder cannot be the new data folder. null means it can. Nothing is created here. */
function targetProblem(to: string, from: string, options: LocationOptions, known: Pointer = readPointer(pointerOf(options.defaultRoot)).value): { code: LocationFailure; message: string } | null {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  if (!path.isAbsolute(to)) return { code: 'bad_path', message: '请选一个完整的文件夹路径。' }
  const target = norm(to), source = norm(from)
  if (same(target, source)) return { code: 'same_location', message: '新位置和现在的位置是同一个文件夹。' }
  if (inside(target, source) || inside(source, target)) return { code: 'inside_each_other', message: '新位置和现在的数据目录不能互相包含。' }
  const root = path.parse(target).root
  if (platform === 'win32') {
    if (root.startsWith('\\\\') || target.startsWith('\\\\')) return { code: 'network_path', message: '不能把数据放到网络路径上。' }
  }
  const real = platform === 'win32' ? lower(target) : target
  const roots: string[] = []
  if (platform === 'win32') {
    for (const key of ['SystemRoot', 'windir', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'ProgramData']) if (env[key]) roots.push(env[key]!)
    roots.push(path.join(env.SystemDrive || 'C:', 'Windows'))
  } else {
    roots.push('/etc', '/usr', '/bin', '/sbin', '/lib', '/boot', '/dev', '/proc', '/sys', '/run')
  }
  if (same(target, root) || roots.some((one) => same(real, one) || inside(real, one))) return { code: 'system_directory', message: '不能把枢间的数据放在系统目录或整个磁盘的根目录里。' }
  if (options.appDirs?.some((one) => same(real, one) || inside(real, one) || inside(one, real))) return { code: 'inside_install', message: '不能把枢间的数据放在枢间程序所在的目录里。' }
  if (platform === 'win32') {
    const type = (options.driveType ?? driveTypeOf)(root)
    if (type === 3) return { code: 'network_drive', message: '不能把数据放到网络盘上。' }
    if (type !== 1 && type !== 2 && type !== 4) return { code: 'drive_type_unknown', message: '认不出这个位置是本地磁盘还是网络盘，没有更改。' }
  }
  let stat: Stats
  try { stat = fs.statSync(target) } catch { return { code: 'not_directory', message: '新位置的文件夹不存在，请先建好一个空文件夹。' } }
  if (!stat.isDirectory()) return { code: 'not_directory', message: '新位置不是文件夹。' }
  const here = fs.readdirSync(target)
  if (here.length && !leftOnly(target, known, norm(options.defaultRoot))) return { code: 'not_empty', message: '新位置不是空文件夹，请换一个空的。' }
  try {
    fs.accessSync(target, fs.constants.W_OK | fs.constants.R_OK)
    const probe = path.join(target, '.pivoom-write-check-' + process.pid)
    fs.writeFileSync(probe, '', { flag: 'wx' }); fs.unlinkSync(probe)
  } catch { return { code: 'not_writable', message: '这个文件夹不能写，请换一个位置。' } }
  return null
}

function freeOn(dir: string, options: LocationOptions): number {
  if (options.freeBytes) return options.freeBytes(dir)
  const stat: StatsFs = fs.statfsSync(dir)
  return Number(stat.bsize) * Number(stat.bavail)
}
const stagingFor = (to: string, id: string) => path.join(path.dirname(norm(to)), `.${path.basename(norm(to))}.pivoom-moving-${id}`)
const isOwnStaging = (dir: string, to: string) => path.dirname(norm(dir)) === path.dirname(norm(to)) && path.basename(norm(dir)) === `.${path.basename(norm(to))}.pivoom-moving-${path.basename(norm(dir)).slice(`.${path.basename(norm(to))}.pivoom-moving-`.length)}` && /^[a-f0-9-]{20,}$/i.test(path.basename(norm(dir)).slice(`.${path.basename(norm(to))}.pivoom-moving-`.length))

/** Ask for a move to happen on the next start. Settings calls this while the app is still using the old folder. */
function stageMove(to: string, options: LocationOptions, made = false): { ok: true; pending: PendingMove } | { ok: false; code: string; message: string } {
  const defaultRoot = norm(options.defaultRoot), file = pointerOf(defaultRoot), read = readPointer(file)
  if (read.damaged) return { ok: false, code: 'pointer_damaged', message: '存放位置的指路文件损坏了，没有更改。' }
  if (read.value.pending || read.value.cleanup) return { ok: false, code: 'move_pending', message: '已经有一次更换在等重新启动或清理旧数据；先重新打开枢间完成它。' }
  const from = read.value.current ? norm(read.value.current) : defaultRoot
  if (!fs.existsSync(from) || !fs.statSync(from).isDirectory()) return { ok: false, code: 'source_missing', message: '现在用的数据目录不在了，不能从这里搬。' }
  if (!path.isAbsolute(to)) return { ok: false, code: 'bad_path', message: '请选一个完整的文件夹路径。' }
  const target = norm(to), problem = targetProblem(target, from, options)
  if (problem) return { ok: false, ...problem }
  let need: number
  try { need = folderBytes(from, file) } catch { return { ok: false, code: 'source_missing', message: '读不了现在的数据目录，没有安排更换。' } }
  if (freeOn(target, options) < need + RESERVE) return { ok: false, code: 'not_enough_space', message: '新位置空间不够，除了数据本身还要留一点余量。' }
  const id = crypto.randomUUID(), staging = stagingFor(target, id)
  if (fs.existsSync(staging)) return { ok: false, code: 'staging_exists', message: '复制用的临时目录已存在，没有安排更换。' }
  const pending: PendingMove = { id, from, to: target, at: (options.now ?? Date.now)(), staging, ...made ? { made } : {} }
  try { writePointer(file, { ...read.value, pending }) } catch (error) { return { ok: false, code: 'not_saved', message: '没记下要更换的位置：' + String((error as Error)?.message ?? error) } }
  return { ok: true, pending }
}

/** Take a move back before it happened, or put away what the last one came to. A folder made for it goes again when empty. */
function dropMove(options: LocationOptions): boolean {
  const file = pointerOf(options.defaultRoot), read = readPointer(file)
  if (read.damaged || read.missing) return !read.damaged
  const { pending, result, ...value } = read.value
  try { writePointer(file, value) } catch { return false }
  if (pending?.made) { try { fs.rmdirSync(pending.to) } catch {} }
  return true
}

function hash(file: string): string {
  const h = crypto.createHash('sha256'), fd = fs.openSync(file, 'r'), buf = Buffer.allocUnsafe(1024 * 1024)
  try { for (;;) { const n = fs.readSync(fd, buf, 0, buf.length, null); if (!n) break; h.update(buf.subarray(0, n)) } } finally { fs.closeSync(fd) }
  return h.digest('hex')
}
interface Copied { rel: string; bytes: number; digest: string }

function checkedDatabases(root: string, copied: Copied[]): string | null {
  for (const one of copied) {
    if (!one.rel.toLowerCase().endsWith('.sqlite')) continue
    let db: InstanceType<typeof DatabaseSync> | null = null
    try {
      db = new DatabaseSync(path.join(root, one.rel))
      const rows = db.prepare('PRAGMA integrity_check').all() as Record<string, unknown>[]
      const value = rows.length === 1 ? Object.values(rows[0])[0] : null
      if (String(value).toLowerCase() !== 'ok') return `数据库检查没通过：${one.rel}`
    } catch (error) { return `数据库打不开：${one.rel}（${String((error as Error)?.message ?? error)}）` }
    finally { try { db?.close() } catch {} }
  }
  return null
}

/**
 * Copy, read back, check, put in place, and only then commit, which writes the pointer. Whatever fails, commit too,
 * puts the target back as it was; the source is only ever read.
 */
function perform(from: string, to: string, pointer: string, at: number, staging: string, reusable: () => boolean, commit: (done: MoveOutcome) => void): MoveOutcome {
  const done = (ok: boolean, code?: string, message?: string): MoveOutcome => ({ ok, at, to, ...(code ? { code } : {}), ...(message ? { message } : {}) })
  const copied: Copied[] = []
  const beside = path.dirname(pointer)
  const skipped = same(from, beside) ? CONTROLS.map((one) => path.join(beside, one)) : []
  const undo: (() => void)[] = []
  try {
    if (!fs.existsSync(from) || !fs.statSync(from).isDirectory()) return done(false, 'source_missing', '原来的数据目录不见了，没有更换。')
    fs.mkdirSync(staging, { recursive: false, mode: 0o700 })
    const walk = (rel: string) => {
      const sourceDir = path.join(from, rel)
      for (const ent of fs.readdirSync(sourceDir, { withFileTypes: true })) {
        const childRel = path.join(rel, ent.name), source = path.join(from, childRel), target = path.join(staging, childRel)
        if (!rel && ent.name === 'lockfile') continue
        if (skipped.some((one) => same(source, one))) continue
        if (ent.isSymbolicLink()) throw Object.assign(new Error('不复制快捷方式或链接：' + childRel), { code: 'unsupported_link' })
        if (ent.isDirectory()) { fs.mkdirSync(target, { recursive: true, mode: 0o700 }); walk(childRel); continue }
        if (!ent.isFile()) throw Object.assign(new Error('不认识的条目：' + childRel), { code: 'unsupported_entry' })
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL)
        copied.push({ rel: childRel, bytes: fs.statSync(target).size, digest: hash(target) })
      }
    }
    walk('')
    // Read the source again after copying: a file that changed while copying must not be blessed.
    for (const one of copied) {
      const source = path.join(from, one.rel), target = path.join(staging, one.rel)
      if (fs.lstatSync(source).size !== one.bytes || fs.lstatSync(target).size !== one.bytes || hash(source) !== one.digest || hash(target) !== one.digest)
        return done(false, 'copy_mismatch', `复制后核对不一致：${one.rel}。仍在用原来的数据。`)
    }
    const bad = checkedDatabases(staging, copied)
    if (bad) return done(false, 'database_check', bad + '。仍在用原来的数据。')
    const move = (source: string, target: string) => { fs.renameSync(source, target); undo.push(() => fs.renameSync(target, source)) }
    // An earlier place still holds what its sessions work in. Those folders are the live ones, so they stay as they are.
    const fill = (rel: string) => {
      for (const one of fs.readdirSync(path.join(staging, rel))) {
        const here = path.join(rel, one), target = path.join(to, here)
        if (!fs.existsSync(target)) move(path.join(staging, here), target)
        else if (here === 'core-v2' || here === path.join('core-v2', 'sessions')) fill(here)
        else if (rel !== path.join('core-v2', 'sessions')) throw Object.assign(new Error('新位置在复制期间出现了同名条目：' + here), { code: 'not_empty' })
      }
    }
    if (fs.existsSync(to) && (fs.readdirSync(to).length || same(to, beside))) {
      if (!reusable()) return done(false, 'not_empty', '新位置在复制期间不空了，没换。')
      fill('')
    } else {
      if (fs.existsSync(to)) { fs.rmdirSync(to); undo.push(() => fs.mkdirSync(to)) }
      move(staging, to)
    }
    try { commit(done(true)) } catch (error) { throw Object.assign(new Error('没能记下新位置：' + String((error as Error)?.message ?? error)), { code: 'pointer_not_saved' }) }
    undo.length = 0
    return done(true)
  } catch (error) {
    const code = String((error as NodeJS.ErrnoException)?.code)
    return done(false, ['unsupported_link', 'unsupported_entry', 'not_empty', 'pointer_not_saved'].includes(code) ? code : 'copy_failed', String((error as Error)?.message ?? error) + '。仍在用原来的数据。')
  } finally {
    for (const back of undo.reverse()) { try { back() } catch {} }
    try { fs.rmSync(staging, { recursive: true, force: true }) } catch {}
  }
}

/**
 * Called before the core, browser, language or any other file in userData is opened.
 * Returns the folder to use. stop means keep the app closed and show this reason; never make an empty replacement.
 */
function resolveDataLocation(options: LocationOptions): StartResult {
  const defaultRoot = norm(options.defaultRoot), pointer = pointerOf(defaultRoot), now = options.now ?? Date.now
  const base = { defaultRoot, pointerFile: pointer }
  const read = readPointer(pointer)
  if (read.damaged) return { ...base, root: defaultRoot, stop: { code: 'pointer_damaged', message: '存放位置的指路文件损坏了。数据没有被改动，请让成员看一下这个文件：' + pointer } }
  const value: Pointer = { ...read.value }
  let moved: MoveOutcome | undefined
  if (value.pending) {
    const pending = value.pending
    const expected = value.current ? norm(value.current) : defaultRoot
    if (!same(pending.from, expected)) {
      const bad: MoveOutcome = { ok: false, at: now(), to: pending.to, code: 'pending_mismatch', message: '待更换的数据目录和正在用的目录对不上，没有复制。' }
      value.pending = undefined; value.result = bad
      try { writePointer(pointer, value) } catch {}
      return { ...base, root: expected, result: bad }
    }
    if (!isOwnStaging(pending.staging, pending.to)) {
      const bad: MoveOutcome = { ok: false, at: now(), to: pending.to, code: 'staging_mismatch', message: '待搬记录的临时目录不在目标旁边，没有复制，也没有删任何目录。' }
      value.pending = undefined; value.result = bad
      try { writePointer(pointer, value) } catch {}
      return { ...base, root: expected, result: bad }
    }
    // Left by a run cut off during copying. Only the directory named in our own pending record is removed.
    try { if (fs.existsSync(pending.staging)) fs.rmSync(pending.staging, { recursive: true, force: false, maxRetries: 0 }) } catch (error) {
      const bad: MoveOutcome = { ok: false, at: now(), to: pending.to, code: 'staging_busy', message: '上次复制留下的临时目录删不掉：' + String((error as Error)?.message ?? error) + '。请稍后重开枢间再试。' }
      return { ...base, root: expected, result: bad }
    }
    const from = norm(pending.from), to = norm(pending.to)
    const outcome = perform(from, to, pointer, now(), norm(pending.staging), () => leftOnly(to, value, defaultRoot), (result) => {
      const next: Pointer = { ...value, pending: undefined, result, current: to, cleanup: { from, to } }
      writePointer(pointer, next); Object.assign(value, next)
    })
    moved = outcome
    // Not moved: the old data stays in use. If even this cannot be written, the move is simply tried again next time.
    if (!outcome.ok) { value.pending = undefined; value.result = outcome; try { writePointer(pointer, value) } catch {} }
  }
  if (!read.missing) writeAddresses(pointer, value)
  const root = value.current ? norm(value.current) : defaultRoot
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory())
    return { ...base, root, moved, result: value.result, stop: { code: 'target_missing', message: `枢间的数据文件夹不在：${root}。如果是移动盘或网络盘，请接上后重新打开枢间；不会新建一份空数据。` } }
  // Only a cleanup already confirmed after a successful open is retried here,
  // before any database is opened. A move not yet opened is never cleaned.
  let cleaned = value.cleaned
  if (value.cleanup?.confirmedAt) {
    const one = cleanupOld(value, pointer, now(), options.remove)
    if (one.done) { cleaned = value.cleaned; moved = moved ?? { ok: true, at: now(), to: norm(pointerTarget(value, defaultRoot)) } }
  }
  return { ...base, root, moved, result: value.result }
}

const pointerTarget = (value: Pointer, defaultRoot: string) => value.current ?? defaultRoot

/** Session folders still named by the old core database. They stay so an existing CLI session can reopen in its own cwd. */
function sessionsInUse(from: string): string[] {
  const dbFile = path.join(from, 'core-v2', 'core.sqlite')
  if (!fs.existsSync(dbFile)) return []
  const root = path.join(from, 'core-v2', 'sessions'), ids = new Set<string>()
  let db: InstanceType<typeof DatabaseSync> | null = null
  const collect = (value: unknown) => {
    if (typeof value === 'string') {
      if (!path.isAbsolute(value)) return
      const rel = path.relative(lower(root), lower(norm(value)))
      const first = rel.split(/[\\/]/)[0]
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel) && first && first !== '.') ids.add(first)
    } else if (Array.isArray(value)) value.forEach(collect)
    else if (value && typeof value === 'object') Object.values(value).forEach(collect)
  }
  try {
    db = new DatabaseSync(dbFile, { readOnly: true })
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map((one) => one.name))
    if (tables.has('connections')) for (const row of db.prepare('SELECT config FROM connections').all() as { config: string }[]) {
      try { collect(JSON.parse(row.config)) } catch { collect(row.config) }
    }
    if (tables.has('session_pool')) for (const row of db.prepare('SELECT cwd FROM session_pool').all() as { cwd: string }[]) collect(row.cwd)
  } finally { try { db?.close() } catch {} }
  return [...ids]
}

/** Delete only Pivoom's own entries in the old folder. A busy or failed entry stays listed for the next start. */
function cleanupOld(value: Pointer, pointer: string, now: number, remove: (entry: string) => void = (entry) => fs.rmSync(entry, { recursive: true, force: false, maxRetries: 0 })): { done: boolean } {
  const job = value.cleanup
  if (!job || !job.confirmedAt) return { done: false }
  const from = norm(job.from), keep = norm(job.to)
  if (same(from, keep)) { value.cleanup = undefined; return { done: false } }
  let trouble = ''
  if (job.keepSessions === undefined) {
    // Not known yet is not the same as none: nothing is deleted before they could be read.
    try { job.keepSessions = sessionsInUse(from) } catch (error) { trouble = `core-v2: ${String((error as Error)?.message ?? error)}`; job.lastError = trouble }
    job.lastAt = now
    try { writePointer(pointer, value) } catch { return { done: false } }
    if (trouble) return { done: false }
  }
  const kept = new Set(job.keepSessions)
  let entries: Dirent[] = []
  try { entries = fs.existsSync(from) ? fs.readdirSync(from, { withFileTypes: true }) : [] } catch (error) { trouble = String((error as Error)?.message ?? error) }
  for (const ent of entries) {
    if (!OWNED.has(ent.name)) continue
    const full = path.join(from, ent.name)
    if (ent.name === 'core-v2' && kept.size) {
      try {
        for (const inside of fs.readdirSync(full, { withFileTypes: true })) {
          const at = path.join(full, inside.name)
          if (inside.name !== 'sessions') { remove(at); continue }
          for (const session of fs.readdirSync(at, { withFileTypes: true })) if (!kept.has(session.name)) remove(path.join(at, session.name))
        }
      } catch (error) { trouble = `core-v2: ${String((error as Error)?.message ?? error)}` }
      continue
    }
    try { remove(full) } catch (error) { trouble = `${ent.name}: ${String((error as Error)?.message ?? error)}` }
  }
  job.lastAt = now
  if (trouble) { job.lastError = trouble; try { writePointer(pointer, value) } catch {} ; return { done: false } }
  // A custom old folder may become empty; the default one always keeps the pointer.
  if (!same(from, path.dirname(pointer))) { try { if (fs.existsSync(from) && fs.readdirSync(from).length === 0) fs.rmdirSync(from) } catch {} }
  // Folders of sessions stay there: known as an earlier place, it can be moved back to and is cleared on uninstall.
  value.earlier = [...(value.earlier ?? []).filter((one) => !same(one, from)), ...kept.size && fs.existsSync(path.join(from, 'core-v2')) ? [from] : []]
  value.cleaned = { from, to: keep, at: now }; value.cleanup = undefined
  try { writePointer(pointer, value) } catch {}
  return { done: true }
}

/**
 * Main calls this once the core is ready and the new data has actually opened.
 * opened is the folder in use right now; old data goes only when that really is the new one.
 * It confirms the pending cleanup, deletes the old Pivoom entries, and leaves unknown user files.
 * A failure is returned and saved; the next resolveDataLocation retries it.
 */
function confirmDataLocationOpened(options: LocationOptions, opened: string): { ok: boolean; cleaned?: boolean; message?: string } {
  const defaultRoot = norm(options.defaultRoot), file = pointerOf(defaultRoot), read = readPointer(file)
  const current = read.value.current
  if (read.damaged || !current || !read.value.cleanup) return { ok: true, cleaned: false }
  const value = read.value, job = value.cleanup!
  if (!same(job.to, current) || !same(opened, current) || read.value.pending) return { ok: false, cleaned: false, message: '数据目录的清理记录对不上，没有删除旧数据。' }
  job.confirmedAt ??= (options.now ?? Date.now)()
  try { writePointer(file, value) } catch (error) { return { ok: false, cleaned: false, message: '没能记下打开成功，旧数据没有删：' + String((error as Error)?.message ?? error) } }
  const one = cleanupOld(value, file, (options.now ?? Date.now)(), options.remove)
  return one.done ? { ok: true, cleaned: true } : { ok: false, cleaned: false, message: (readPointer(file).value.cleanup?.lastError ?? '旧数据还没删完') + '。下次启动会接着删。' }
}

/** For the settings page: where the data is now, how large, whether a move waits, and the last outcome. */
function locationStatus(options: LocationOptions): LocationStatus {
  const defaultRoot = norm(options.defaultRoot), file = pointerOf(defaultRoot), read = readPointer(file)
  if (read.damaged) return { root: defaultRoot, defaultRoot, bytes: 0, pending: null, result: null, cleanup: null, cleaned: null, stop: { code: 'pointer_damaged', message: '存放位置的指路文件损坏了。' } }
  const root = read.value.current ? norm(read.value.current) : defaultRoot
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) return { root, defaultRoot, bytes: 0, pending: read.value.pending ?? null, result: read.value.result ?? null, cleanup: read.value.cleanup ?? null, cleaned: read.value.cleaned ?? null, stop: { code: 'target_missing', message: `枢间的数据文件夹不在：${root}` } }
  return { root, defaultRoot, bytes: folderBytes(root, file), pending: read.value.pending ?? null, result: read.value.result ?? null, cleanup: read.value.cleanup ?? null, cleaned: read.value.cleaned ?? null }
}

const api = { resolveDataLocation, stageMove, dropMove, locationStatus, targetProblem, folderBytes, confirmDataLocationOpened, OWNED: [...OWNED] }
export type DataLocationModule = typeof api
module.exports = api
