import { realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, relative, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CoreError, now } from './storage.mts'

// The one folder of the user's own that members work in at a place (lobby, room or direct chat). Without one, each
// session gets an empty folder of Pivoom's. Only the main process sets it, after the user picked and confirmed it.

const fold = (path: string) => process.platform === 'win32' ? path.toLowerCase() : path
/** Whether `path` is `parent` itself or somewhere below it. */
function within(path: string, parent: string) {
  const way = relative(fold(parent), fold(path))
  return way === '' || (way !== '..' && !way.startsWith('..' + sep) && !isAbsolute(way))
}
const real = (path: string) => { try { return realpathSync.native(path) } catch { return path } }
const system = () => process.platform === 'win32'
  ? [process.env.SystemRoot, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramData].filter((path): path is string => !!path)
  : ['/bin', '/dev', '/etc', '/lib', '/proc', '/sbin', '/sys', '/usr', '/System', '/Library']

/** The folder's true path. Refuses what is gone, on the network, a whole drive or home, the system's or Pivoom's own. */
export function checkFolder(value: unknown, own?: string): string {
  if (typeof value !== 'string' || value.length > 1000 || /[\0-\x1f]/.test(value) || !isAbsolute(value)) throw new CoreError('invalid_input', 400)
  let path
  try {
    path = realpathSync.native(value)
    if (!statSync(path).isDirectory()) throw Error()
  } catch { throw new CoreError('folder_missing', 409) }
  const home = real(homedir())
  if (/^[\\/]{2}/.test(path) || dirname(path) === path || within(home, path) || system().some(entry => within(path, real(entry))) ||
      (own && (within(path, real(own)) || within(real(own), path)))) throw new CoreError('folder_not_allowed', 409)
  return path
}
export const folderName = (path: string) => basename(path)

export class ProjectFolders {
  db: DatabaseSync
  constructor(db: DatabaseSync) {
    this.db = db
    // Earlier choices stay as rows: a session made for one of them is not used where another folder, or none, is chosen.
    db.exec(`CREATE TABLE IF NOT EXISTS project_folders(
      space_id TEXT NOT NULL,folder TEXT NOT NULL,current INTEGER NOT NULL,set_at TEXT NOT NULL,PRIMARY KEY(space_id,folder)) STRICT`)
  }
  of(space: string): string | null {
    return (this.db.prepare('SELECT folder FROM project_folders WHERE space_id=? AND current=1').get(space) as { folder: string } | undefined)?.folder ?? null
  }
  /** Ever chosen anywhere, so a session in it was opened for a project. */
  known(folder: string) { return !!this.db.prepare('SELECT 1 FROM project_folders WHERE folder=?').get(folder) }
  used(folder: string) { return !!this.db.prepare('SELECT 1 FROM project_folders WHERE folder=? AND current=1').get(folder) }
  /** Does this session folder belong here: the chosen one, or none of the user's when none is chosen. */
  fits(cwd: string, space: string) { return (this.known(cwd) ? cwd : null) === this.of(space) }
  set(space: string, folder: string | null) {
    this.db.prepare('UPDATE project_folders SET current=0 WHERE space_id=?').run(space)
    if (folder) this.db.prepare(`INSERT INTO project_folders VALUES(?,?,1,?)
      ON CONFLICT(space_id,folder) DO UPDATE SET current=1,set_at=excluded.set_at`).run(space, folder, now())
  }
}
