import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { namedFile } from './named-file.mts'

function fixture(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'named-file-')))
  const db = new DatabaseSync(':memory:')
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }) })
  db.exec(`CREATE TABLE session_runs(attempt_id TEXT,session_key TEXT); CREATE TABLE session_pool(session_key TEXT,member_id TEXT,cwd TEXT);
    CREATE TABLE native_turns(attempt_id TEXT,space_id TEXT,member_id TEXT); CREATE TABLE board_items(doc TEXT)`)
  db.prepare("INSERT INTO session_pool VALUES('k','m',?)").run(join(root, 'work'))
  db.exec("INSERT INTO session_runs VALUES('a','k'); INSERT INTO native_turns VALUES('a','s','m')")
  const file = (path: string, text: string | Buffer, at = 1000) => { const full = join(root, path); mkdirSync(join(full, '..'), { recursive: true }); writeFileSync(full, text); utimesSync(full, at, at); return full }
  mkdirSync(join(root, 'work'))
  const read = (body: string, name: string) => namedFile({ db, message: () => ({ body, author_id: 'm' }), archive: { root: join(root, 'kept'), pathFor: () => null }, book: { folders: { of: () => null } } }, 's', { name, message_id: 'q' })
  return { root, file, read }
}

test('a file is found where its member works, then among what is kept, the newest of the same name first', async (t) => {
  const f = fixture(t)
  f.file('kept/一/数据/表.csv', 'old', 1000)
  const newer = f.file('kept/二/数据/表.csv', '编号\n1', 2000)
  f.file('kept/三/别处/表.csv', 'not this one', 3000)
  const found = await f.read('落在 `数据\\表.csv`', '数据\\表.csv')
  assert.deepEqual([found.path, found.kind, found.text], [newer, 'text', '编号\n1'])
  const own = f.file('work/产出/数据/表.csv', '自己的', 500)
  assert.equal((await f.read('`数据/表.csv`', '数据/表.csv')).path, own)
  assert.equal((await f.read('看 `表.csv:12`', '表.csv:12')).path, own)
})

test('only what was named is looked for, never upwards or on another computer', async (t) => {
  const f = fixture(t)
  const secret = f.file('elsewhere.txt', 'x')
  const missing = /not_found/
  await assert.rejects(f.read('没提到', secret), missing)
  await assert.rejects(f.read('`../elsewhere.txt`', '../elsewhere.txt'), missing)
  await assert.rejects(f.read('`\\\\host\\share\\a.txt`', '\\\\host\\share\\a.txt'), missing)
  await assert.rejects(f.read('`none.txt`', 'none.txt'), missing)
  assert.equal((await f.read('在 ' + secret, secret)).text, 'x')
})

test('pictures, long and unreadable files each say what they are', async (t) => {
  const f = fixture(t)
  f.file('work/a.png', Buffer.from([1, 2, 3])); f.file('work/b.zip', Buffer.from([80, 0, 1])); f.file('work/c.txt', '长'.repeat(200000)); f.file('work/d.csv', Buffer.from([0xb1, 0xe0, 0xba, 0xc5]))
  const [a, b, c, d] = await Promise.all(['a.png', 'b.zip', 'c.txt', 'd.csv'].map((name) => f.read(name, name)))
  assert.deepEqual([a!.kind, a!.media, a!.image], ['image', 'image/png', 'AQID'])
  assert.deepEqual([b!.kind, b!.text], ['other', undefined])
  assert.ok(c!.truncated && c!.text!.startsWith('长长'))
  assert.equal(d!.text, '编号', 'a table saved by an older spreadsheet program')
  assert.equal((await f.read(join(f.root, 'work'), join(f.root, 'work'))).kind, 'folder')
})
