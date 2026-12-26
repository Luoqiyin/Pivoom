import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { operator } from '../group/state.mjs'
import { openHost } from './host.mts'
import { openStorage,atomic,record } from './storage.mts'
import { Ledger } from './ledger.mjs'

function dir(t) {
  const root=mkdtempSync(join(tmpdir(),'pivoom-rooms-'))
  t.hosts=[]
  t.after(async()=>{
    for(const h of t.hosts) await h.close()
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  return root
}

export async function connect(root,bindings=[],options={}) {
  const host=await openHost({data_dir:root,bindings},{timing:{quiet:5,limit:10},...options})
  const {keys}=host
  const req=async(path,body,status)=>{
    const res=await fetch('http://127.0.0.1:'+keys.port+'/api/v2'+path,{
      method:body?'POST':'GET', body:body && JSON.stringify(body),headers:{
        authorization:'Bearer '+(body?keys.write_token:keys.read_token),'x-pivoom-instance':keys.instance_id,
        'content-type':'application/json',
      },
    })
    const out=await res.json()
    if(status) assert.equal(res.status,status,JSON.stringify(out))
    else assert.ok(res.ok,JSON.stringify(out).slice(0,100))
    return out
  }
  return {host,req}
}

const room={client_request_id:'room',title:'blue',summary:'quiet',visibility:'members',member_ids:['a','b']}
const message={client_request_id:'message',body:'hello'}
const seed=(db,ids)=>{
  for (const id of ids) {
    db.prepare('INSERT INTO members VALUES(?,?)').run(id,id)
    db.prepare("INSERT INTO grants(space_id,member_id,can_read,can_write) VALUES('lobby',?,1,0)").run(id)
  }
}

test('who comes in later reads what answers one of Pivoom’s own lines, unless that was told to one member alone',async t=>{
  const root=dir(t),store=openStorage(root),{db}=store
  seed(db,['a','b','c'])
  const l=new Ledger(db)
  const id=l.createRoom({...room,member_ids:['a','b']}).space?.space_id??db.prepare("SELECT space_id FROM spaces WHERE kind='room'").get().space_id
  db.prepare("INSERT INTO members VALUES('app','app')").run()
  record(db,id,'work.system','app')
  let n=0
  const post=(author,body,readers,{to=[],from=null}={})=>{
    const key='m'+ ++n
    db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
      VALUES(?,?,?,?,?,?,?,'local_only')`).run(id,key,author,author,body,new Date().toISOString(),JSON.stringify(to))
    for(const r of readers) db.prepare('INSERT INTO readers VALUES(?,?,?)').run(id,key,r)
    if(author!=='app') db.prepare('INSERT INTO room_posts VALUES(?,?)').run(id,key)
    if(from) db.prepare('INSERT INTO sources VALUES(?,?,?)').run(id,key,from)
    return key
  }
  const open=post('app','talk.close',[operator,'a','b'],{to:['a']}), alone=post('app','not noted',[operator,'a'],{to:['a']})
  const answer=post('a','closed',[operator,'a','b'],{from:open}), other=post('a','again',[operator,'a','b'],{from:alone})
  l.changeRoom(id,'invite',{member_id:'c'})
  assert.ok(l.canRead(id,'c',answer))
  assert.ok(!l.canRead(id,'c',other))
  // One who came in before this was so is put right when Pivoom starts.
  db.prepare("DELETE FROM readers WHERE member_id='c' AND message_id=?").run(open)
  assert.ok(!l.canRead(id,'c',answer))
  store.close()
  const {host}=await connect(root); await host.close()
  const again=openStorage(root)
  try { const now=new Ledger(again.db); assert.ok(now.canRead(id,'c',answer)); assert.ok(!now.canRead(id,'c',other)) } finally { again.close() }
})

test('private rooms, scoped source links, invitations, pause, revision and archive survive reopening',async t=>{
  const root=dir(t)
  const store=openStorage(root)
  seed(store.db,['a','b','c'])
  store.close()
  const {req,host}=await connect(root)
  t.hosts.push(host)
  const source=(await req('/spaces/lobby/messages',message)).message
  const create={...room,source:{space_id:'lobby',message_id:source.message_id}}
  const {space}=await req('/rooms',create,201)
  assert.deepEqual(space.member_ids,['a','b'])
  assert.ok(space.quiet)
  assert.equal((await req('/rooms',create,200)).space.space_id,space.space_id)
  assert.equal((await req('/rooms',{...create,title:'other'},409)).error,'request_conflict')
  const path='/spaces/'+space.space_id
  const change=(action,data={},status)=>req(path+'/'+action,data,status)
  await change('messages',{body:'parallel',client_request_id:'parallel'})
  const {space:r}=await change('edit',{revision:space.revision,title:'new',quiet:false,pinned:true})
  assert.equal((await change('edit',{revision:space.revision,title:'bad'},409)).error,'revision_conflict')
  assert.equal(r.pinned,true)
  await change('messages',{client_request_id:'second',body:'test',mentioned_member_ids:['c']})
  assert.deepEqual((await req(path+'/snapshot')).space.invited_member_ids,['c'])
  assert.equal((await change('pause')).space.paused_by,operator)
  await host.close()
  const again=openStorage(root)
  try {
    const ledger=new Ledger(again.db)
    assert.equal(ledger.list('c').spaces.some(s=>s.space_id===space.space_id),false)
    assert.deepEqual(ledger.snapshot('lobby').messages[0].room_ids,[space.space_id])
    for(const id of ['missing',space.space_id]) {
      assert.throws(()=>ledger.snapshot(id,{},'c'),/not_found/)
      assert.throws(()=>ledger.changeRoom(id,'resume',{},'c'),/not_found/)
    }
    assert.throws(()=>ledger.changeRoom(space.space_id,'resume',{},'a'),/forbidden/)
    ledger.changeRoom(space.space_id,'join',{},'c')
    assert.equal(ledger.snapshot(space.space_id,{},'c').messages.length,2)
    ledger.changeRoom(space.space_id,'leave',{},'c')
    assert.throws(()=>ledger.changeRoom(space.space_id,'join',{},'c'),/not_found/)
  } finally { again.close() }
  const next=await connect(root)
  t.hosts.push(next.host)
  assert.equal((await next.req(path+'/snapshot')).space.state,'paused')
  await next.req(path+'/resume',{})
  await next.req(path+'/archive',{})
  assert.equal((await next.req(path+'/messages',message,409)).error,'space_archived')
  assert.equal((await next.req(path+'/reopen',{})).space.state,'active')
  assert.equal((await next.req(path+'/snapshot')).messages.length,2)
})

test('v6 migration, 5000-message paging, read position, old quote and append performance',async t=>{
  const root=dir(t)
  const store=openStorage(root)
  const {db}=store
  seed(db,['a'])
  db.exec(`DROP TABLE IF EXISTS room_revisions; DROP TABLE IF EXISTS connections; DROP TABLE IF EXISTS member_names; DROP TABLE IF EXISTS preferences;
    DROP INDEX IF EXISTS source_targets; DROP INDEX IF EXISTS message_order;
    DROP TABLE room_posts; DROP TABLE room_people; DROP TABLE room_info; DROP TABLE read_marks;
    PRAGMA user_version=6;`)
  const insert=db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES('lobby',?,'a','a',?,?,'[]','imported')`)
  const grant=db.prepare("INSERT INTO readers VALUES('lobby',?,?)")
  atomic(db,()=>{
    for(let i=1;i<=5000;i++) {
      insert.run('m'+i,'line '+i,new Date().toISOString())
      grant.run('m'+i,operator)
    }
  })
  store.close()
  const {host,req}=await connect(root)
  t.hosts.push(host)
  const base='/spaces/lobby/'
  const start=performance.now()
  const first=await req(base+'snapshot')
  const opened=performance.now()
  assert.equal(first.messages.length,200)
  assert.equal(first.space.unread,0)
  assert.equal(first.space.first_unread_message_id,null)
  assert.equal(first.space.read_message_id,'m5000')
  assert.equal(first.next_before,'m4801')
  await req(base+'messages',{...message,reply_to_message_id:'m1'})
  const sent=performance.now()
  const refresh=await req(base+'snapshot')
  const finish=performance.now()
  t.diagnostic('5000 HTTP ms open, post, refresh '+[opened-start,sent-opened,finish-sent].map(n=>n.toFixed(1)))
  assert.equal(refresh.messages.at(-1).reply_to_message_id,'m1')
  assert.equal((await req(base+'snapshot?before='+first.next_before)).messages.at(-1).message_id,'m4800')
  // More messages arrive after migration. The mark must remain at 5000.
  await host.close()
  const later=openStorage(root)
  atomic(later.db,()=>{
    for(let i=5001;i<=5010;i++){
      later.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
        VALUES('lobby',?,'a','a','new',?,'[]','imported')`).run('m'+i,new Date().toISOString())
      later.db.prepare("INSERT INTO readers VALUES('lobby',?,?)").run('m'+i,operator)
    }
  })
  later.close()
  const mid=await connect(root)
  t.hosts.push(mid.host)
  await mid.req(base+'read',{message_id:'m5005'})
  await mid.req(base+'read',{message_id:'m12'})
  await mid.host.close()
  const next=await connect(root)
  t.hosts.push(next.host)
  const {spaces}=await next.req('/spaces')
  assert.equal(spaces[0].read_message_id,'m5005')
  assert.equal(spaces[0].unread,5)
  assert.equal((await next.req('/health')).unread_count,5)
  const page=await next.req(base+'snapshot?from='+spaces[0].first_unread_message_id+'&limit=2')
  assert.equal(page.messages[0].message_id,'m5006')
  assert.equal((await next.req(base+'snapshot?after='+page.next_after)).messages[0].message_id,'m5008')
  await next.req(base+'snapshot?before=missing',undefined,404)
  await next.req(base+'snapshot?limit=201',undefined,400)
  let before
  const seen=[]
  do {
    const part=await next.req(base+'snapshot'+(before?'?before='+before:''))
    seen.unshift(...part.messages.map(m=>m.message_id))
    before=part.next_before
  } while (before)
  assert.equal(seen.length,5011)
  assert.deepEqual(seen.slice(0,5000),Array.from({length:5000},(_,i)=>'m'+(i+1)))
})

test('attention is a live view with private approvals, unknown outcomes and availability failures',async t=>{
  const root=dir(t)
  const cfg={platform:'agy',space_id:'lobby',member_id:'a',display_name:'A',purpose:'chat',domain:'cli',
    cwd:root,executable:join(root,'dummy'),binding_rev:1,policy_rev:1,exclusive:true,session_ref:'a',
    expires_at:new Date(Date.now()+60000).toISOString()}
  const notices=[]
  const {host,req}=await connect(root,[cfg,{...cfg,member_id:'b',session_ref:'b',expires_at:'2000-01-01T00:00:00Z'}],{
    notify:n=>notices.push(n),factory:(_,cb)=>({async load(){},async close(){},async prompt(){
      await cb.permission({toolCall:{kind:'execute',title:'secret',toolCallId:'x'},options:[{kind:'allow_once',optionId:'yes'}]})
      return {}
    }})})
  t.hosts.push(host)
  await req('/spaces/lobby/messages',{...message,mentioned_member_ids:['a']})
  for(let i=0;i<100&&!notices.length;i++) await wait(10)
  const {items}=await req('/attention')
  assert.ok(items.some(i=>i.reason==='expired'))
  const approval=items.find(i=>i.kind==='approval')
  assert.equal(approval.member_id,'a')
  assert.ok(!JSON.stringify(items).includes('secret')&&!JSON.stringify(items).includes(notices[0].challenge))
  const cmd=m=>host.command({...m,instance_id:host.keys.instance_id,attempt_id:approval.attempt_id})
  await cmd({type:'permission.decide',command_id:'no',challenge:notices[0].challenge,allow:false})
  await wait(15)
  assert.deepEqual((await req('/attention')).items.filter(i=>i.member_id==='a').map(i=>i.kind),['decision'])
  await cmd({type:'control',action:'settle',command_id:'done'})
  assert.equal((await req('/attention')).items.filter(i=>i.member_id==='a').length,0)
})
