import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage, record } from './storage.mts'
import { clearProcess, expireProcess } from './process-store.mts'
import { processExamples } from '../shared/process-examples.mts'

function fixture(t: TestContext) {
  const path=mkdtempSync(join(tmpdir(),'process-test-'))
  let store=openStorage(path)
  t.after(()=>{store.close();rmSync(path,{recursive:true,force:true})})
  const db=store.db
  db.exec(`
    INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES ('lobby','q','mem_jia','demo','demo','now','[]','imported');
    INSERT INTO native_bindings(space_id,member_id,binding_rev,policy_rev,session_hash,purpose,display_name,expires_at,platform)
    VALUES ('lobby','mem_jia',1,1,'hash','chat','demo','later','codex');
    INSERT INTO native_turns(attempt_id,action_id,client_request_id,space_id,member_id,binding_rev,message_id,created_at,state,prompt_hash)
    VALUES ('a','act','request','lobby','mem_jia',1,'q','now','running','hash');
  `)
  const add=(seq=1,date=new Date().toISOString())=>db.prepare(
    "INSERT INTO process_entries(attempt_id,seq,event_id,type,item_id,created_at,text,status,kind,started_at,ended_at) VALUES('a',?,?,'speech','s',?,'demo','complete',NULL,NULL,NULL)"
  ).run(seq,'event'+seq,date)
  const count=()=>store.db.prepare('SELECT count(*) AS n FROM process_entries').get()?.n
  return {db,add,count,reopen(){store.close();store=openStorage(path)}}
}
test('process snapshots survive reopen, reject duplicates and clear without deleting chat',t=>{
  const f=fixture(t)
  f.add()
  assert.throws(()=>f.add(),/UNIQUE/)
  assert.equal(clearProcess(f.db,'another'),0)
  f.reopen()
  assert.equal(f.count(),1)
})
test('withdrawal and mixed input remove rows and block late arrivals',t=>{
  for(const mixed of [true,false]){
    const f=fixture(t)
    f.add()
    if(mixed) f.db.exec('UPDATE native_turns SET mixed=1')
    else record(f.db,'lobby','message.withdrawn','q',{})
    assert.equal(f.count(),0)
    assert.throws(()=>f.add(),/invalid_process_origin/)
  }
})
test('expire after 30 days and clear on request',t=>{
  const f=fixture(t)
  f.add(1,'2026-01-01T00:00:00.000Z')
  f.add(2,'2026-01-02T00:00:00.000Z')
  assert.equal(expireProcess(f.db,Date.parse('2026-02-01T00:00:00.000Z')),1)
  assert.equal(clearProcess(f.db,'lobby'),1)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM messages').get()?.n,1)
})
test('parallel examples use separate attempts and completed answer appears once',()=>{
  const {parallel:[a,b],completed,lastActivityOnly}=processExamples
  assert.notEqual(a.attempt_id,b.attempt_id)
  assert.notEqual(a.member_id,b.member_id)
  assert.equal(a.source_message_id,b.source_message_id)
  assert.ok(completed.reply)
  const answer=completed.reply.text
  assert.equal(completed.entries.some(row=>row.type==='speech' && row.text===answer),false)
  assert.deepEqual(lastActivityOnly.entries,[])
})
test('activity lifecycle, answer separation and removal with parent attempt',t=>{
  const {db,count}=fixture(t)
  const add=db.prepare("INSERT INTO process_entries(attempt_id,seq,event_id,type,item_id,created_at,text,status,kind,started_at,ended_at) VALUES('a',1,'step',?,'one',?,'read file','running','read',?,NULL)")
  const time=new Date().toISOString()
  assert.throws(()=>add.run('reply',time,time),/CHECK/)
  add.run('activity',time,time)
  assert.throws(()=>db.exec("UPDATE process_entries SET status='completed'"),/CHECK/)
  db.prepare("UPDATE process_entries SET status='completed',ended_at=?").run(time)
  assert.equal(count(),1)
  db.exec("DELETE FROM native_turns WHERE attempt_id='a'")
  assert.equal(count(),0)
})
