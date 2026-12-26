import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from './storage.mts'
import { Ledger } from './ledger.mjs'
import { operator } from '../group/state.mjs'

// canRead keeps its answer until something is written. locate works it out afresh each time: the two must never differ.
test('who may see a message is never told from before a change, taken back or not', t => {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-history-'))
  const store = openStorage(root), db = store.db
  t.after(() => { store.close(); rmSync(root, { recursive:true, force:true }) })
  const ledger:any = new Ledger(db)
  const actors = [operator, 'member-a', 'member-b'], keys = Array.from({ length:12 }, (_, i) => 'm' + i)
  for (const who of actors) {
    db.prepare('INSERT OR IGNORE INTO members VALUES(?,?)').run(who, who)
    db.prepare("INSERT OR IGNORE INTO grants(space_id,member_id,can_read,can_write) VALUES('lobby',?,1,1)").run(who)
  }
  for (const key of keys) db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES('lobby',?,?,'x','x','2026-12-24T00:00:00.000Z','[]','imported')`).run(key, operator)
  const truth = (who:string, key:string) => {
    try { ledger.locate(ledger.space('lobby', false, who), who, key); return true } catch (err:any) { if (err.status === 404) return false; throw err }
  }
  let shown = 0, hidden = 0
  const same = (when:string) => {
    for (const who of actors) for (const key of [...keys, 'nobody-wrote-this', '../x']) {
      const want = truth(who, key)
      want ? shown++ : hidden++
      assert.equal(ledger.canRead('lobby', who, key), want, when + ' ' + who + ' ' + key)
    }
  }
  let seed = 7
  const pick = (n:number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n
  const change = () => {
    const who = actors[pick(3)]!, key = keys[pick(12)]!, other = keys[pick(12)]!
    const kind = pick(6)
    if (kind < 2) db.prepare("INSERT OR IGNORE INTO readers(space_id,message_id,member_id) VALUES('lobby',?,?)").run(key, who)
    else if (kind === 2) db.prepare("DELETE FROM readers WHERE space_id='lobby' AND message_id=? AND member_id=?").run(key, who)
    else if (kind === 3 && key !== other) db.prepare("INSERT OR IGNORE INTO sources(space_id,message_id,source_id) VALUES('lobby',?,?)").run(key, other)
    else if (kind === 4) db.prepare("DELETE FROM sources WHERE space_id='lobby' AND message_id=?").run(key)
    else db.prepare("UPDATE grants SET can_write=0,can_read=1-can_read WHERE space_id='lobby' AND member_id=?").run(who)
  }
  for (const who of actors) for (const key of keys) db.prepare("INSERT OR IGNORE INTO readers(space_id,message_id,member_id) VALUES('lobby',?,?)").run(key, who)
  same('start')
  for (let round = 0; round < 150; round++) {
    if (pick(3)) { change(); same('written ' + round); continue }
    db.exec('BEGIN')
    if (pick(2)) same('nothing written yet ' + round)
    change(); same('under way ' + round)
    db.exec(pick(2) ? 'ROLLBACK' : 'COMMIT')
    same('after ' + round)
  }
  assert.ok(shown > 300 && hidden > 300, `${shown} ${hidden}`)
})
