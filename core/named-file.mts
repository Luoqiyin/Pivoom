// A file a member named in a message or in a step, found and read for the user who clicked it.
// Only what was really named there is looked for, only for the user, and nothing is run: a look at it, no more.
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { CoreError } from './storage.mts'
import { processStep } from './process-view.mts'
import type { NamedFile } from '../shared/bridge.mts'

export type Named = { name: string; message_id?: string; attempt_id?: string; event_id?: string }
type Ledger = { db: DatabaseSync; message: (space: string, id: string) => { body: string; author_id: string }; archive?: { root: string; pathFor(id: string): string | null } | null; book?: { folders: { of(space: string): string | null } } }

const TEXT_MOST = 400 * 1024, IMAGE_MOST = 12 * 1024 * 1024, ENTRIES = 30000, DEEP = 10, PATIENCE = 3000
const IMAGES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp' }
const SKIP = new Set(['node_modules', '.git', '.venv', '__pycache__'])
const missing = () => new CoreError('not_found', 404)

/** Newest file under these folders whose path ends as it was named. Looks nearest first and gives up on a very large tree. */
async function search(roots: string[], tail: string[]): Promise<string | null> {
  const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
  const seen = new Set<string>(), until = Date.now() + PATIENCE
  let best: { path: string; at: number } | null = null, count = 0
  let level = roots.map((dir) => ({ dir, parts: [] as string[] }))
  for (let depth = 0; depth <= DEEP && level.length; depth++) {
    const next: typeof level = []
    for (const { dir, parts } of level) {
      if (seen.has(dir)) continue
      seen.add(dir)
      const rows = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
      if ((count += rows.length) > ENTRIES || Date.now() > until) return best?.path ?? null
      for (const row of rows) {
        const full = path.join(dir, row.name), here = [...parts, row.name]
        if (row.isDirectory()) { if (!SKIP.has(row.name)) next.push({ dir: full, parts: here }) }
        else if (row.isFile() && here.length >= tail.length && tail.every((part, i) => same(part, here[here.length - tail.length + i]!))) {
          const at = (await fs.stat(full).catch(() => null))?.mtimeMs ?? 0
          if (!best || at > best.at) best = { path: full, at }
        }
      }
    }
    level = next
  }
  return best?.path ?? null
}

function decode(bytes: Buffer, whole: boolean) {
  // Cut in the middle of a sign, the end does not count as broken.
  const part = whole ? bytes : bytes.subarray(0, bytes.length - 4)
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(part)
  try { return new TextDecoder('utf-8', { fatal: whole }).decode(part) } catch { return new TextDecoder('gb18030').decode(part) }
}

export async function namedFile(ledger: Ledger, space: string, asked: Named, look = true): Promise<NamedFile> {
  let words: string[], author: string | null = null
  if (asked.message_id) { const message = ledger.message(space, asked.message_id); words = [message.body]; author = message.author_id }
  else if (asked.attempt_id && asked.event_id) {
    const { text, detail } = processStep(ledger.db, space, asked.attempt_id, asked.event_id)
    words = [text, ...[detail?.path, detail?.command, detail?.text, detail?.output, ...(detail?.changes ?? []).map((one) => one.path)].filter((one): one is string => Boolean(one))]
    author = (ledger.db.prepare('SELECT member_id FROM native_turns WHERE attempt_id=?').get(asked.attempt_id) as { member_id: string } | undefined)?.member_id ?? null
  } else throw new CoreError('invalid_input', 400)
  const { name } = asked
  if (typeof name !== 'string' || !name.trim() || name.length > 1000 || !words.some((one) => one.includes(name))) throw missing()
  const plain = name.trim().replace(/(?::\d+){1,2}$/, '').replace(/^~(?=[\\/])/, () => homedir())
  // Opening a path on another computer would send it the user's sign-in.
  if (/^[\\/]{2}/.test(plain) || /[\0\n]/.test(plain)) throw missing()
  const tail = plain.split(/[\\/]+/).filter((part) => part && part !== '.')
  if (!tail.length || tail.includes('..')) throw missing()
  let found: string | null = null
  if (path.isAbsolute(plain)) found = path.normalize(plain)
  else {
    const project = ledger.book?.folders.of(space) ?? null
    const direct = project && path.join(project, ...tail)
    if (direct && await fs.stat(direct).then((one) => one.isFile(), () => false)) found = direct
    const cwds = (ledger.db.prepare(`SELECT p.cwd,max(t.rowid) at,max(p.member_id=?) own FROM session_runs r JOIN native_turns t ON t.attempt_id=r.attempt_id JOIN session_pool p ON p.session_key=r.session_key
      WHERE t.space_id=? AND p.cwd IS NOT NULL GROUP BY p.cwd ORDER BY own DESC,at DESC LIMIT 8`).all(author, space) as { cwd: string }[]).map((row) => row.cwd)
    // A session opened in the home folder or at the top of a disk says nothing about where its files are.
    const narrow = [project, ...cwds].filter((dir): dir is string => Boolean(dir) && path.dirname(dir!) !== dir && path.resolve(dir!) !== homedir())
    const items = ledger.archive ? (ledger.db.prepare("SELECT json_extract(doc,'$.item_id') id FROM board_items WHERE json_extract(doc,'$.space_id')=?").all(space) as { id: string }[])
      .flatMap(({ id }) => { const dir = ledger.archive!.pathFor(id); return dir ? [dir] : [] }) : []
    found ??= await search([...narrow, ...items], tail)
    if (!found && ledger.archive) found = await search([ledger.archive.root], tail)
  }
  const stat = found ? await fs.stat(found).catch(() => null) : null
  if (!found || !stat) throw missing()
  const file: NamedFile = { path: found, name: path.basename(found), size: stat.size, modified: stat.mtime.toISOString(), kind: stat.isDirectory() ? 'folder' : 'other' }
  if (!stat.isFile() || !look) return file
  const media = IMAGES[path.extname(found).slice(1).toLowerCase()]
  if (media) return stat.size > IMAGE_MOST ? file : { ...file, kind: 'image', media, image: (await fs.readFile(found)).toString('base64') }
  const handle = await fs.open(found, 'r')
  try {
    const size = Math.min(stat.size, TEXT_MOST), bytes = Buffer.alloc(size)
    const { bytesRead } = await handle.read(bytes, 0, size, 0)
    const read = bytes.subarray(0, bytesRead), wide = read[0] === 0xff && read[1] === 0xfe
    if (!wide && read.subarray(0, 8192).includes(0)) return file
    return { ...file, kind: 'text', text: decode(read, bytesRead === stat.size), ...(bytesRead < stat.size ? { truncated: true } : {}) }
  } finally { await handle.close() }
}
