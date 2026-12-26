import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRequire } from 'node:module'
import type { DataLocationModule, LocationOptions } from './data-location.cts'

const { resolveDataLocation, stageMove, dropMove, locationStatus, targetProblem, folderBytes, confirmDataLocationOpened } = createRequire(import.meta.url)('./data-location.cts') as DataLocationModule

function place(t: { after(fn: () => void): void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pivoom-location-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const base = path.join(root, 'default'), target = path.join(root, 'moved'), third = path.join(root, 'moved-again')
  fs.mkdirSync(base); fs.mkdirSync(target); fs.mkdirSync(third)
  const options: LocationOptions = { defaultRoot: base, appDirs: [path.join(root, 'installed')], driveType: () => 2, now: () => 1000 }
  return { root, base, target, third, options }
}
const write = (file: string, data: string | Buffer) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, data) }

test('no pointer: the usual folder is used and nothing is made just by asking', (t) => {
  const { base, options } = place(t)
  assert.equal(resolveDataLocation(options).root, base)
  assert.equal(fs.existsSync(path.join(base, 'data-location.json')), false)
})

test('a target must be an empty real folder, away from the system, install, source and network', (t) => {
  const { root, base, target, options } = place(t)
  const bad = (to: string, extra: Partial<LocationOptions> = {}) => targetProblem(to, base, { ...options, ...extra })?.code
  assert.equal(bad(path.join(root, 'missing')), 'not_directory')
  assert.equal(bad(base), 'same_location')
  assert.equal(bad(path.join(base, 'below')), 'inside_each_other')
  assert.equal(bad(path.dirname(base)), 'inside_each_other')
  if (process.platform === 'win32') assert.equal(targetProblem(target, base, { ...options, driveType: undefined }), null, 'the real Windows drive check accepts a local disk')
  write(path.join(target, 'something.txt'), 'mine')
  assert.equal(bad(target), 'not_empty')
  assert.equal(bad('relative'), 'bad_path')
  assert.equal(bad('\\\\server\\share\\data'), 'network_path')
  assert.equal(bad(target, { driveType: () => 3 }), 'network_drive')
  assert.equal(bad(target, { driveType: () => null }), 'drive_type_unknown')
  if (process.platform === 'win32') {
    const win = process.env.SystemRoot || 'C:\\Windows'
    assert.equal(bad(path.join(win, 'Pivoom')), 'system_directory')
    assert.equal(bad(path.join(root, 'installed', 'data')), 'inside_install')
  }
})

test('moving keeps every file and database; old Pivoom data is deleted only after the new location opened, user files stay', (t) => {
  const { base, target, options } = place(t)
  const old = path.join(base, 'core-v2')
  write(path.join(old, 'sessions', 'a.json'), '一条记录')
  write(path.join(base, 'browser', 'Cookies'), Buffer.from([0, 255, 1, 2]))
  write(path.join(base, 'usage-keys.json'), '{"keys":{}}')
  write(path.join(base, '我的笔记.txt'), '不要删')
  const db = new DatabaseSync(path.join(old, 'core.sqlite')); db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('记忆')"); db.close()
  const staged = stageMove(target, options)
  assert.equal(staged.ok, true)
  // Not copied yet while the old app is still running.
  assert.equal(fs.readdirSync(target).length, 0)
  assert.equal(locationStatus(options).pending?.to, target)
  const started = resolveDataLocation(options)
  assert.equal(started.root, target); assert.equal(started.stop, undefined); assert.equal(started.result?.ok, true)
  assert.equal(started.moved?.code, undefined)
  assert.equal(fs.readFileSync(path.join(target, 'core-v2', 'sessions', 'a.json'), 'utf8'), '一条记录')
  assert.deepEqual(fs.readFileSync(path.join(target, 'browser', 'Cookies')), Buffer.from([0, 255, 1, 2]))
  const read = new DatabaseSync(path.join(target, 'core-v2', 'core.sqlite'), { readOnly: true })
  assert.equal((read.prepare('SELECT v FROM t').get() as { v: string }).v, '记忆'); read.close()
  assert.equal(fs.existsSync(path.join(base, 'core-v2', 'core.sqlite')), true, 'old copy kept before confirmed open')
  assert.equal(fs.existsSync(path.join(target, 'data-location.json')), false, 'pointer is not copied into the data folder')
  assert.equal(locationStatus(options).root, target)
  assert.equal(folderBytes(target), folderBytes(base, path.join(base, 'data-location.json')))
  const confirmed = confirmDataLocationOpened(options, locationStatus(options).root)
  assert.equal(confirmed.ok, true); assert.equal(confirmed.cleaned, true)
  assert.equal(fs.existsSync(path.join(base, 'core-v2')), false)
  assert.equal(fs.existsSync(path.join(base, 'usage-keys.json')), false)
  assert.equal(fs.readFileSync(path.join(base, '我的笔记.txt'), 'utf8'), '不要删')
  assert.equal(fs.existsSync(path.join(base, 'data-location.json')), true)
  assert.equal(locationStatus(options).cleanup, null)
  assert.equal(locationStatus(options).cleaned?.to, target)
})

test('a second move uses the new current folder, then removes only its own old data after confirmation', (t) => {
  const { base, target, third, options } = place(t)
  write(path.join(base, 'core-v2', 'one.txt'), 'first')
  assert.equal(stageMove(target, options).ok, true); assert.equal(resolveDataLocation(options).root, target)
  assert.equal(confirmDataLocationOpened(options, locationStatus(options).root).cleaned, true)
  write(path.join(target, 'core-v2', 'two.txt'), 'second')
  const plan = stageMove(third, options); assert.equal(plan.ok, true)
  assert.equal((plan as { pending: { from: string } }).pending.from, target)
  const started = resolveDataLocation(options); assert.equal(started.root, third); assert.equal(started.result?.ok, true)
  assert.equal(fs.readFileSync(path.join(third, 'core-v2', 'one.txt'), 'utf8'), 'first')
  assert.equal(fs.readFileSync(path.join(third, 'core-v2', 'two.txt'), 'utf8'), 'second')
  assert.equal(fs.existsSync(path.join(target, 'core-v2', 'one.txt')), true)
  assert.equal(confirmDataLocationOpened(options, locationStatus(options).root).cleaned, true)
  assert.equal(fs.existsSync(path.join(target, 'core-v2', 'one.txt')), false)
})

test('a damaged database or a symlink stops the move before the pointer changes', (t) => {
  const { base, target, third, options } = place(t)
  write(path.join(base, 'core-v2', 'bad.sqlite'), 'this is not sqlite')
  assert.equal(stageMove(target, options).ok, true)
  const bad = resolveDataLocation(options)
  assert.equal(bad.root, base); assert.equal(bad.stop, undefined); assert.equal(bad.result?.ok, false); assert.equal(bad.result?.code, 'database_check')
  assert.equal(fs.existsSync(path.join(base, 'core-v2', 'bad.sqlite')), true)
  assert.equal(locationStatus(options).root, base)
  fs.rmSync(path.join(base, 'core-v2', 'bad.sqlite'))
  const { root } = place(t)
  const outside = path.join(os.tmpdir(), 'outside-' + process.pid + '-' + Date.now())
  try {
    fs.mkdirSync(outside, { recursive: true }); write(path.join(outside, 'secret.txt'), 'not ours')
    fs.symlinkSync(outside, path.join(base, 'core-v2', 'link'), 'junction')
    // target and third are from the first fixture; make a fresh empty target for this source.
    const next = path.join(root, 'next'); fs.mkdirSync(next)
    const plan = stageMove(next, { ...options, defaultRoot: base }); assert.equal(plan.ok, true)
    const outcome = resolveDataLocation({ ...options, defaultRoot: base })
    assert.equal(outcome.root, base); assert.equal(outcome.result?.ok, false); assert.equal(outcome.result?.code, 'unsupported_link')
    assert.equal(fs.readFileSync(path.join(outside, 'secret.txt'), 'utf8'), 'not ours')
  } finally { try { fs.unlinkSync(path.join(base, 'core-v2', 'link')) } catch {} ; fs.rmSync(outside, { recursive: true, force: true }) }
  void third
})

test('too little room, an unfinished move and missing destination never lose the old data', (t) => {
  const { base, target, options } = place(t)
  write(path.join(base, 'core-v2', 'core.sqlite'), '')
  write(path.join(base, 'core-v2', 'file.bin'), Buffer.alloc(4096, 7))
  assert.equal((stageMove(target, { ...options, freeBytes: () => 1 }) as { code: string }).code, 'not_enough_space')
  assert.equal(fs.existsSync(path.join(base, 'data-location.json')), false)
  assert.equal(stageMove(target, options).ok, true)
  assert.equal((stageMove(target, options) as { code: string }).code, 'move_pending')
  assert.equal(resolveDataLocation(options).root, target)
  fs.rmSync(target, { recursive: true, force: true })
  const missing = resolveDataLocation(options)
  assert.equal(missing.stop?.code, 'target_missing'); assert.equal(missing.root, target)
  assert.equal(fs.existsSync(target), false, 'never creates an empty data folder at a missing destination')
  assert.equal(folderBytes(base, path.join(base, 'data-location.json')) > 0, true)
})

test('a damaged pointer stops rather than silently starting an empty default folder', (t) => {
  const { base, options } = place(t)
  write(path.join(base, 'data-location.json'), '{not json')
  const got = resolveDataLocation(options)
  assert.equal(got.root, base); assert.equal(got.stop?.code, 'pointer_damaged')
  assert.equal(stageMove(path.join(base, 'other'), options).ok, false)
  assert.equal(locationStatus(options).stop?.code, 'pointer_damaged')
})

test('the page gets the place and its size without moving anything', (t) => {
  const { base, options } = place(t)
  write(path.join(base, 'core-v2', 'one.txt'), '12345')
  const status = locationStatus(options)
  assert.equal(status.bytes, 5); assert.equal(status.root, base); assert.equal(status.pending, null)
})

test('the staging folder is named in the pending record before copying, and a leftover is removed next start', (t) => {
  const { base, target, options } = place(t)
  write(path.join(base, 'core-v2', 'a.txt'), 'chat')
  const plan = stageMove(target, options); assert.equal(plan.ok, true)
  const pending = (plan as { pending: { id: string; staging: string } }).pending
  assert.equal(path.dirname(pending.staging), path.dirname(target))
  assert.equal(path.basename(pending.staging).startsWith('.' + path.basename(target) + '.pivoom-moving-'), true)
  assert.equal(fs.existsSync(pending.staging), false)
  write(path.join(pending.staging, 'core-v2', 'a.txt'), 'half copied chat')
  const started = resolveDataLocation(options)
  assert.equal(started.root, target); assert.equal(started.result?.ok, true)
  assert.equal(fs.existsSync(pending.staging), false)
  assert.equal(fs.readFileSync(path.join(target, 'core-v2', 'a.txt'), 'utf8'), 'chat')
})

test('a pending record cannot make startup delete a directory outside its target', (t) => {
  const { root, base, target, options } = place(t)
  write(path.join(base, 'a.txt'), 'a')
  const victim = path.join(root, 'not-ours'); write(path.join(victim, 'keep.txt'), 'keep')
  assert.equal(stageMove(target, options).ok, true)
  const ptr = path.join(base, 'data-location.json'), record = JSON.parse(fs.readFileSync(ptr, 'utf8'))
  record.pending.staging = victim; fs.writeFileSync(ptr, JSON.stringify(record))
  const got = resolveDataLocation(options)
  assert.equal(got.root, base); assert.equal(got.result?.code, 'staging_mismatch')
  assert.equal(fs.readFileSync(path.join(victim, 'keep.txt'), 'utf8'), 'keep')
})

test('moving back to the default folder treats its own pointer as empty, replaces it and keeps the pointer', (t) => {
  const { base, target, options } = place(t)
  write(path.join(base, 'core-v2', 'first.txt'), 'first')
  assert.equal(stageMove(target, options).ok, true); assert.equal(resolveDataLocation(options).result?.ok, true)
  write(path.join(target, 'core-v2', 'later.txt'), 'later')
  assert.equal(confirmDataLocationOpened(options, locationStatus(options).root).cleaned, true)
  const back = stageMove(base, options)
  assert.equal(back.ok, true, JSON.stringify(back))
  const returned = resolveDataLocation(options)
  assert.equal(returned.root, base); assert.equal(returned.result?.ok, true, JSON.stringify(returned.result))
  assert.equal(fs.readFileSync(path.join(base, 'core-v2', 'later.txt'), 'utf8'), 'later')
  const pointer = JSON.parse(fs.readFileSync(path.join(base, 'data-location.json'), 'utf8'))
  assert.equal(pointer.current, base)
  assert.equal(fs.readdirSync(path.dirname(base)).some((one) => one.includes('pointer-backup')), false)
  assert.equal(confirmDataLocationOpened(options, locationStatus(options).root).ok, true)
  assert.equal(fs.existsSync(path.join(target, 'core-v2')), false)
})

test('cleanup keeps old CLI session folders named by connections and session_pool, and removes other old data', (t) => {
  const { base, target, options } = place(t)
  const oldSessions = path.join(base, 'core-v2', 'sessions'), keep = path.join(oldSessions, 'keep-cli'), pool = path.join(oldSessions, 'pool-cli'), orphan = path.join(oldSessions, 'orphan-cli')
  write(path.join(keep, 'notes.txt'), 'still here'); write(path.join(pool, 'notes.txt'), 'still pooled'); write(path.join(orphan, 'notes.txt'), 'old')
  const db = new DatabaseSync(path.join(base, 'core-v2', 'core.sqlite'))
  db.exec('CREATE TABLE connections (config TEXT); CREATE TABLE session_pool (cwd TEXT)')
  db.prepare('INSERT INTO connections VALUES (?)').run(JSON.stringify({ platform: 'codex', nested: { cwd: keep } }))
  db.prepare('INSERT INTO session_pool VALUES (?)').run(pool); db.close()
  write(path.join(base, 'browser', 'Cookies'), 'login')
  assert.equal(stageMove(target, options).ok, true); assert.equal(resolveDataLocation(options).result?.ok, true)
  const confirmed = confirmDataLocationOpened(options, locationStatus(options).root)
  assert.equal(confirmed.cleaned, true, JSON.stringify(confirmed))
  assert.equal(fs.existsSync(keep), true); assert.equal(fs.readFileSync(path.join(keep, 'notes.txt'), 'utf8'), 'still here')
  assert.equal(fs.existsSync(pool), true)
  assert.equal(fs.existsSync(orphan), false)
  assert.equal(fs.existsSync(path.join(base, 'core-v2', 'core.sqlite')), false)
  assert.equal(fs.existsSync(path.join(base, 'browser')), false)
})

test('a move can be taken back before it happens, with the folder made for it', (t) => {
  const { base, target, third, options } = place(t); write(path.join(base, 'core-v2', 'a.txt'), 'a')
  for (const [to, made] of [[target, true], [third, false]] as const) {
    assert.equal(stageMove(to, options, made).ok, true)
    assert.equal(dropMove(options), true)
    assert.equal(resolveDataLocation(options).root, base)
    assert.equal(fs.existsSync(to), !made, 'only a folder made for it goes')
  }
  assert.equal(stageMove(third, options).ok, true); write(path.join(third, 'mine.txt'), 'x')
  assert.equal(resolveDataLocation(options).result?.code, 'not_empty')
  assert.equal(dropMove(options), true); assert.equal(locationStatus(options).result, null)
})

const addresses = (base: string) => fs.readFileSync(path.join(base, 'data-location.path'))
/** A data folder with a database that names the folder one session works in, and another nobody uses. */
function withSession(base: string) {
  const live = path.join(base, 'core-v2', 'sessions', 'live')
  write(path.join(live, 'notes.txt'), 'first'); write(path.join(base, 'core-v2', 'sessions', 'unused', 'notes.txt'), 'old')
  const db = new DatabaseSync(path.join(base, 'core-v2', 'core.sqlite'))
  db.exec('CREATE TABLE connections (config TEXT)'); db.prepare('INSERT INTO connections VALUES (?)').run(JSON.stringify({ cwd: live })); db.close()
  return live
}

test('the uninstaller reads one place on a line, in UTF-16LE, the one in use first', (t) => {
  const { base, target, options } = place(t)
  write(path.join(base, 'core-v2', 'a.txt'), 'a')
  assert.equal(stageMove(target, options).ok, true); assert.equal(resolveDataLocation(options).result?.ok, true)
  assert.deepEqual([...addresses(base).subarray(0, 2)], [0xff, 0xfe])
  assert.equal(addresses(base).subarray(2).toString('utf16le'), target)
  fs.rmSync(path.join(base, 'data-location.path'))
  resolveDataLocation(options)
  assert.equal(addresses(base).subarray(2).toString('utf16le'), target, 'every start puts it right again')
})

test('folders of sessions left behind do not stop a move back, and stay the ones in use', (t) => {
  const { base, target, third, options } = place(t), live = withSession(base)
  const go = (to: string) => { assert.deepEqual([stageMove(to, options).ok, resolveDataLocation(options).result?.ok, confirmDataLocationOpened(options, to).cleaned], [true, true, true], to) }
  go(target)
  assert.deepEqual(fs.readdirSync(path.join(base, 'core-v2')), ['sessions'])
  assert.equal(addresses(base).subarray(2).toString('utf16le'), target + '\r\n' + base)
  write(path.join(live, 'notes.txt'), 'worked on since')
  write(path.join(target, 'core-v2', 'sessions', 'made-here', 'x.txt'), 'x')
  go(third); go(base)
  assert.equal(fs.readFileSync(path.join(live, 'notes.txt'), 'utf8'), 'worked on since')
  assert.equal(fs.readFileSync(path.join(base, 'core-v2', 'sessions', 'made-here', 'x.txt'), 'utf8'), 'x')
  assert.equal(fs.existsSync(path.join(base, 'core-v2', 'core.sqlite')), true)
  assert.deepEqual(fs.readdirSync(path.dirname(base)).filter((one) => one.includes('moving')), [])
  write(path.join(third, 'core-v2', 'sessions', 'z', 'z.txt'), 'z')
  assert.equal(targetProblem(third, base, options)?.code, 'not_empty', 'only a place it was in before counts')
})

test('when the new place cannot be written down, both folders are as before and nothing old is ever deleted', (t) => {
  for (const back of [false, true]) {
    const { base, target, options } = place(t), live = withSession(base)
    if (back) { stageMove(target, options); resolveDataLocation(options); confirmDataLocationOpened(options, target) }
    const [from, to] = back ? [target, base] : [base, target], before = fs.readdirSync(to)
    assert.equal(stageMove(to, options).ok, true)
    const pointer = path.join(base, 'data-location.json'), rename = fs.renameSync
    fs.renameSync = ((a: string, b: string) => { if (b === pointer) throw Object.assign(new Error('no room'), { code: 'ENOSPC' }); rename(a, b) }) as typeof fs.renameSync
    let got; try { got = resolveDataLocation(options) } finally { fs.renameSync = rename }
    assert.deepEqual([got.root, got.moved?.code], [from, 'pointer_not_saved'])
    assert.deepEqual(fs.readdirSync(to).filter((one) => !one.endsWith('.tmp')), before)
    assert.equal(confirmDataLocationOpened(options, got.root).cleaned, false)
    assert.equal(fs.existsSync(path.join(from, 'core-v2', 'core.sqlite')), true)
    assert.equal(fs.existsSync(path.join(live, 'notes.txt')), true)
    assert.equal(resolveDataLocation(options).root, to, 'tried again on the next start')
  }
})

test('the old data stays when another folder was opened than the new one', (t) => {
  const { base, target, options } = place(t); withSession(base)
  stageMove(target, options); resolveDataLocation(options)
  assert.equal(confirmDataLocationOpened(options, base).ok, false)
  assert.equal(fs.existsSync(path.join(base, 'core-v2', 'core.sqlite')), true)
})

test('not writing the address for the uninstaller never fails a move', (t) => {
  const { base, target, options } = place(t); withSession(base)
  stageMove(target, options); fs.mkdirSync(path.join(base, 'data-location.path.tmp'))
  assert.equal(resolveDataLocation(options).root, target)
  assert.equal(fs.existsSync(path.join(target, 'core-v2', 'core.sqlite')), true)
})

test('sessions in use that cannot be read once are not taken for none', (t) => {
  const { base, target, options } = place(t), live = withSession(base), file = path.join(base, 'core-v2', 'core.sqlite')
  stageMove(target, options); resolveDataLocation(options)
  const good = fs.readFileSync(file); fs.writeFileSync(file, 'not a database at all, for a moment')
  assert.equal(confirmDataLocationOpened(options, target).ok, false)
  fs.writeFileSync(file, good); resolveDataLocation(options)
  assert.deepEqual([fs.existsSync(live), fs.existsSync(file)], [true, false])
})

test('new location that was never opened keeps old data; cleanup interrupted halfway resumes next start', (t) => {
  const { base, target, options } = place(t)
  write(path.join(base, 'core-v2', 'core.sqlite'), '')
  write(path.join(base, 'core-v2', 'memory', 'keep.json'), '记忆')
  write(path.join(base, 'usage-keys.json'), 'encrypted')
  write(path.join(base, 'user.txt'), '我的')
  assert.equal(stageMove(target, options).ok, true)
  const started = resolveDataLocation(options)
  assert.equal(started.root, target)
  assert.equal(fs.existsSync(path.join(base, 'core-v2', 'memory', 'keep.json')), true, 'not opened yet: nothing deleted')
  let left = 1
  const stoppedAtOnce = options.remove ?? ((one: string) => {
    if (left-- <= 0) throw Object.assign(new Error('文件正被占用'), { code: 'EBUSY' })
    fs.rmSync(one, { recursive: true, force: false })
  })
  const partial = confirmDataLocationOpened({ ...options, remove: stoppedAtOnce }, target)
  assert.equal(partial.ok, false); assert.match(partial.message ?? '', /下次启动会接着删/)
  assert.equal(fs.existsSync(path.join(base, 'core-v2')), false, 'first entry was removed before interruption')
  assert.equal(fs.existsSync(path.join(base, 'usage-keys.json')), true, 'remaining entry stays for retry')
  assert.match(locationStatus(options).cleanup?.lastError ?? '', /占用/)
  const resumed = resolveDataLocation(options)
  assert.equal(resumed.root, target)
  assert.equal(fs.existsSync(path.join(base, 'usage-keys.json')), false)
  assert.equal(fs.readFileSync(path.join(base, 'user.txt'), 'utf8'), '我的')
  assert.equal(locationStatus(options).cleanup, null)
})

test('if the new location cannot be opened, old data is untouched and missing destination still stops', (t) => {
  const { base, target, options } = place(t)
  write(path.join(base, 'core-v2', 'core.sqlite'), '')
  assert.equal(stageMove(target, options).ok, true)
  assert.equal(resolveDataLocation(options).root, target)
  // The caller could not open its core here, so confirmDataLocationOpened is never called.
  assert.equal(fs.existsSync(path.join(base, 'core-v2', 'core.sqlite')), true)
  fs.rmSync(target, { recursive: true, force: true })
  const next = resolveDataLocation(options)
  assert.equal(next.stop?.code, 'target_missing')
  assert.equal(fs.existsSync(target), false)
  assert.equal(fs.existsSync(path.join(base, 'core-v2', 'core.sqlite')), true, 'old data was never deleted without a successful open')
})
