// Where the readable folders of goals, projects and tasks are kept, and moving them to another place while Pivoom runs.
// They hold what members and the user made, so nothing here deletes: the caller puts the old folder in the recycle bin.
import type { Stats } from 'node:fs'

const fs = require('node:fs') as typeof import('node:fs')
const path = require('node:path') as typeof import('node:path')

export interface ArchivePlace { dir: string; usual: string }

/** The first start names the folder in the language of that day; it keeps that name when the language changes. */
function readPlace(file: string, documents: string, name: string): ArchivePlace {
  let kept: Partial<ArchivePlace> = {}
  try { kept = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<ArchivePlace> } catch {}
  const good = (value: unknown): value is string => typeof value === 'string' && path.isAbsolute(value)
  if (good(kept?.dir) && good(kept?.usual)) return { dir: kept.dir, usual: kept.usual }
  const usual = path.join(documents, name)
  const place = { dir: usual, usual }
  keepPlace(file, place)
  return place
}
function keepPlace(file: string, place: ArchivePlace): void {
  const next = file + '.new'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(next, JSON.stringify(place, null, 2) + '\n')
  fs.renameSync(next, file)
}

const real = (one: string): string => { try { return fs.realpathSync.native(one) } catch { return path.resolve(one) } }
/** Is it this folder or something in it? Links are followed first, so a link cannot lead out of it. */
function within(root: string, one: string): boolean {
  const way = path.relative(real(root), real(one))
  return way === '' || (!way.startsWith('..' + path.sep) && way !== '..' && !path.isAbsolute(way))
}

function* files(root: string, at = ''): Generator<{ rel: string; stat: Stats }> {
  for (const entry of fs.readdirSync(path.join(root, at), { withFileTypes: true })) {
    const rel = path.join(at, entry.name)
    if (entry.isDirectory()) yield* files(root, rel)
    else yield { rel, stat: fs.lstatSync(path.join(root, rel)) }
  }
}

/** Copies everything and looks at it again. The old folder stays as it is; a copy that failed is taken away again. */
async function copyArchive(from: string, to: string): Promise<{ ok: true } | { ok: false; code: string }> {
  const fresh = !fs.existsSync(to)
  try {
    if (!fs.existsSync(from)) { fs.mkdirSync(to, { recursive: true }); return { ok: true } }
    let bytes = 0
    for (const { stat } of files(from)) bytes += stat.size
    fs.mkdirSync(to, { recursive: true })
    const room = fs.statfsSync(to)
    if (Number(room.bavail) * Number(room.bsize) < bytes * 1.05 + 16 * 1024 * 1024) { undo(to, fresh); return { ok: false, code: 'not_enough_space' } }
    await copy(from, to)
    if (!sameFiles(from, to)) { undo(to, fresh); return { ok: false, code: 'other' } }
    return { ok: true }
  } catch { undo(to, fresh); return { ok: false, code: 'other' } }
}
const copy = (from: string, to: string) => fs.promises.cp(from, to, { recursive: true, force: true, preserveTimestamps: true, verbatimSymlinks: true })
/** Only what was copied there: the folder was empty, or not there, before. */
function undo(to: string, fresh: boolean): void {
  try { for (const name of fs.readdirSync(to)) fs.rmSync(path.join(to, name), { recursive: true, force: true }); if (fresh) fs.rmdirSync(to) } catch {}
}
/** Everything of the old folder is in the new one, as long and not older. */
function sameFiles(from: string, to: string): boolean {
  try {
    for (const { rel, stat } of files(from)) {
      const there = fs.lstatSync(path.join(to, rel), { throwIfNoEntry: false })
      if (!there || !stat.isSymbolicLink() && there.size !== stat.size && there.mtimeMs <= stat.mtimeMs) return false
    }
    return true
  } catch { return false }
}
/** Once the new place is in use: what was still saved into the old one meanwhile comes along, never over something newer. */
async function catchUp(from: string, to: string): Promise<boolean> {
  try {
    for (const { rel, stat } of files(from)) {
      const target = path.join(to, rel), there = fs.lstatSync(target, { throwIfNoEntry: false })
      if (there && there.mtimeMs >= stat.mtimeMs) continue
      fs.mkdirSync(path.dirname(target), { recursive: true })
      await fs.promises.cp(path.join(from, rel), target, { force: true, preserveTimestamps: true, verbatimSymlinks: true })
    }
    return sameFiles(from, to)
  } catch { return false }
}

const api = { readPlace, keepPlace, within, copyArchive, catchUp }
export type ArchivePlaceModule = typeof api
module.exports = api
