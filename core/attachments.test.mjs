import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync,mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { operator } from '../group/state.mjs'
import { openHost } from './host.mts'
import { Ledger } from './ledger.mjs'
import { openStorage,digest } from './storage.mts'
import { limits } from './attachments.mjs'
import { Replay } from './projection.mjs'

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMwChQBAAFQAJhMzygkAAAAAElFTkSuQmCC','base64')
const lobby='/spaces/lobby'
async function setup(t,members=[],disconnect=false) {
  const root=mkdtempSync(join(tmpdir(),'pivoom-files-'))
  const calls=[]
  const bindings=members.map(member_id=>({member_id,display_name:member_id,platform:'agy',domain:'cli',
    session_ref:'fake-'+member_id,purpose:'chat',exclusive:true,space_id:'lobby',binding_rev:1,policy_rev:1,
    expires_at:new Date(Date.now()+600000).toISOString(),cwd:root,executable:join(root,'fake')}))
  const factory=(b,cb)=>({
    imageSupport:b.member_id==='unknown'?null:b.member_id==='yes',
    imageSupportSource:b.member_id==='channel'?'transport':'model',async load(){},async close(){},
    async prompt(text,attempt,images) {
      calls.push({member:b.member_id,text,images,attempt})
      if(disconnect && calls.length===1){
        cb.lost()
        return {stopReason:'cancelled'}
      }
      const echo=content=>cb.update({sessionUpdate:'user_message_chunk',content})
      echo({type:'text',text})
      for (const img of images) echo({type:'image',...img})
      cb.update({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({
        attempt,kind:'silence',reply:'',mentioned_member_ids:[],
      })}})
      return {stopReason:'end_turn'}
    },
  })
  const start=()=>openHost({data_dir:root,bindings},{factory,timing:{quiet:30,limit:50,resumeDelay:25}})
  let host=await start()
  t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true,maxRetries:4})})
  const raw=(path,body,headers={})=>{
    const k=host.keys,write=body!==undefined
    return fetch('http://127.0.0.1:'+k.port+'/api/v2'+path,{method:write?'POST':'GET',body,
      headers:{authorization:'Bearer '+(write?k.write_token:k.read_token),'x-pivoom-instance':k.instance_id,...headers}})
  }
  async function check(res,error) {
    const result=await res.json()
    if (error) assert.equal(result.error,error)
    else assert.ok(res.ok,JSON.stringify(result))
    return result
  }
  const req=async(path,data,error)=>check(await raw(path,JSON.stringify(data),{'content-type':'application/json'}),error)
  const put=async(name,bytes,type='application/octet-stream',error,space=lobby)=>
    (await check(await raw(space+'/attachments',bytes,{'content-type':type,'x-attachment-name':encodeURIComponent(name)}),error)).attachment
  return {root,put,req,raw,calls,restart:async()=>{await host.close();host=await start()},
    inspect:async fn=>{
      await host.close()
      const store=openStorage(root)
      try { fn(store.db,new Ledger(store.db)) } finally { store.close() }
    }}
}

test('staging above 64 KiB, retry after restart, atomic link, withdraw to draft, discard',async t=>{
  const f=await setup(t)
  const bytes=Buffer.alloc(70000,65)
  const file=await f.put('草稿.txt',bytes)
  const key=file.attachment_id
  await f.restart()
  const path=lobby+'/attachments/'+key
  assert.equal((await f.req(lobby+'/attachments')).attachments[0].attachment_id,key)
  const read=await f.raw(path)
  assert.equal(read.headers.get('content-type'),'text/plain')
  assert.equal(read.headers.get('x-content-type-options'),'nosniff')
  assert.deepEqual(Buffer.from(await read.arrayBuffer()),bytes)
  const post={client_request_id:'one',body:'',attachment_ids:[key]}
  await f.req(lobby+'/messages',{...post,attachment_ids:[key,'missing']},'attachment_missing')
  assert.deepEqual((await f.req(lobby+'/snapshot')).messages,[])
  const {message}=await f.req(lobby+'/messages',post)
  assert.deepEqual(message.attachments,[file])
  assert.deepEqual((await f.req(lobby+'/attachments')).attachments,[])
  assert.deepEqual((await f.req(lobby+'/messages',post)).message.attachments,[file])
  await f.req(lobby+'/messages',{...post,body:'changed'},'request_conflict')
  await f.req(path+'/discard',{},'attachment_missing')
  await f.req(lobby+'/messages',{...post,client_request_id:'dup'},'attachment_missing')
  await f.req(lobby+'/messages/'+message.message_id+'/withdraw',{})
  await f.req(lobby+'/messages',post,'message_withdrawn')
  await f.req(path+'/discard',{})
  await f.req(path,undefined,'attachment_missing')
  await f.req(lobby+'/messages',{...post,client_request_id:'again'},'attachment_missing')
})

test('attachment validation, space boundary, archive and normal JSON limits',async t=>{
  const f=await setup(t)
  for (const bad of ['CON.txt','..\\file.txt','bad\u202e.txt','x.txt:stream','a.svg','a.exe','y.png']) {
    await f.put(bad,'fake',undefined,'invalid_attachment')
  }
  await f.put('a.png',png,'image/jpeg','invalid_attachment')
  await f.put('x.docx',Buffer.from([255]),undefined,'invalid_attachment')
  await f.put('x.xls',Buffer.from('504b0304','hex'),undefined,'invalid_attachment')
  await f.put('x.exe',Buffer.from([255]),undefined,'invalid_attachment')
  assert.equal((await f.put('x.txt',Buffer.from([255]))).media_type,'application/octet-stream')
  assert.equal((await f.put('broken.json','{a')).media_type,'application/json')
  await f.put('a.txt',Buffer.alloc(limits.file_bytes+1),undefined,'too_large')
  await f.req(lobby+'/messages',{client_request_id:'a',body:'x'.repeat(65537)},'too_large')
  const room=(await f.req('/rooms',{client_request_id:'room',title:'room'})).space
  const path='/spaces/'+room.space_id
  const file=await f.put('room.png',png,'image/png',undefined,path)
  const data={client_request_id:'msg',attachment_ids:[file.attachment_id]}
  await f.req(lobby+'/attachments/'+file.attachment_id,undefined,'attachment_missing')
  await f.req(lobby+'/messages',data,'attachment_missing')
  await f.req(path+'/messages',{...data,attachment_ids:[file.attachment_id,file.attachment_id]},'invalid_input')
  await f.req(path+'/messages',{...data,attachment_ids:Array.from({length:9},(_,i)=>String(i))},'invalid_input')
  await f.req(path+'/messages',data)
  await f.req(path+'/archive',{revision:room.revision})
  assert.equal((await f.raw(path+'/attachments/'+file.attachment_id)).status,200)
  await f.put('new.png',png,undefined,'space_archived',path)
})

test('image support distinguishes a text-only connection from an unknown model without sending bytes',async t=>{
  const f=await setup(t,['channel','unknown'])
  const view=await f.req(lobby+'/native')
  const file=await f.put('sample.png',png)
  await f.req(lobby+'/messages',{client_request_id:'images',mentioned_member_ids:['channel','unknown'],attachment_ids:[file.attachment_id]})
  for(let i=0;i<150&&f.calls.length<2;i++)await delay(20)
  for(const [member,reason] of [['channel','image_transport_unsupported'],['unknown','image_unknown']]){
    assert.equal(view.members.find(m=>m.member_id===member).image_input_reason,reason)
    const call=f.calls.find(c=>c.member===member)
    assert.deepEqual(call.images,[])
    assert.ok(call.text.includes(reason))
    assert.match(call.text,/有图片，.*图片未送到/)
    assert.doesNotMatch(call.text,/image_unsupported|iVBOR/)
  }
})

test('full native input, omitted files, summary isolation, exact replay hashes and revocation',async t=>{
  const f=await setup(t,['yes','no','background'])
  const view=await f.req(lobby+'/native')
  assert.equal(view.attachment_limits.file_bytes,limits.file_bytes)
  assert.equal(view.members.find(m=>m.member_id==='yes').image_input,true)
  const files=[await f.put('private.png',png),await f.put('private.md','SECRET_NOTE'),
    await f.put('x.pdf','%PDF-1.4\n%%EOF'),await f.put('large.txt','q'.repeat(33000))]
  const key=files[0].attachment_id
  const {message}=await f.req(lobby+'/messages',{client_request_id:'one',mentioned_member_ids:['yes','no'],
    attachment_ids:files.map(a=>a.attachment_id)})
  await f.req(lobby+'/messages',{client_request_id:'two',body:'next',mentioned_member_ids:['background']})
  for (let i=0;i<120 && f.calls.length<3;i++) await delay(20)
  const yes=f.calls.find(c=>c.member==='yes'),no=f.calls.find(c=>c.member==='no')
  assert.equal(yes.images[0].data,png.toString('base64'))
  assert.equal(no.images.length,0)
  assert.match(no.text,/image_model_unsupported/)
  assert.match(no.text,/有图片，图片未送到/)
  assert.match(yes.text,/SECRET_NOTE/)
  const [,,pdf,large]=JSON.parse(yes.text.slice(yes.text.lastIndexOf('\n')+1).replace(/^[^{]*/,'')).messages[0].attachments
  assert.deepEqual([pdf.name,large.name],['x.pdf','large.txt'])
  assert.equal(readFileSync(pdf.file,'utf8'),'%PDF-1.4\n%%EOF')
  assert.equal(readFileSync(large.file,'utf8'),'q'.repeat(33000))
  assert.match(yes.text,/file 是没放进正文的那一份/)
  const summary=f.calls.find(c=>c.member==='background')
  assert.equal(summary.images.length,0)
  assert.doesNotMatch(summary.text,/private|SECRET_NOTE|有图片，/)
  assert.match(summary.text,/summary_only/)
  await f.restart()
  const snap=await f.req(lobby+'/snapshot')
  assert.deepEqual(snap.messages[0].attachments,files)
  assert.doesNotMatch(JSON.stringify(snap),/SECRET_NOTE|iVBORw/)
  const delivery=snap.messages[0].deliveries.find(d=>d.member_id==='yes')
  assert.deepEqual(delivery.attachment_inputs.map(a=>a.mode),['image','text','file','file'])
  assert.notEqual(delivery.state,'withheld')
  await f.inspect((db,ledger)=>{
    assert.deepEqual(ledger.files.imageHashes(yes.attempt),[digest(png)])
    assert.equal(ledger.files.read('lobby',key,'yes').size,png.length)
    db.prepare('DELETE FROM readers WHERE member_id=? AND message_id=?').run('yes',message.message_id)
    assert.throws(()=>ledger.files.read('lobby',key,'yes'),/attachment_missing/)
    db.prepare("UPDATE grants SET can_write=0,can_read=0 WHERE member_id=?").run(operator)
    assert.throws(()=>ledger.files.read('lobby',key),/attachment_missing/)
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM receipts').all()),/SECRET_NOTE|iVBORw|private.png/)
  })
})

test('several documents that do not fit in together all arrive, a changed copy is laid out anew, and a discarded one goes',async t=>{
  const f=await setup(t,['yes'])
  const first='一'.repeat(7000), second='二'.repeat(7000), long='长'.repeat(120)+'.md'
  const files=[await f.put('第一份.md',first),await f.put(long,second),await f.put('旧表.csv',Buffer.from([0xb5,0xa5,0xbc,0xdb,10])),
    await f.put('稿.docx',Buffer.from('504b0304aabb','hex'))]
  const {message}=await f.req(lobby+'/messages',{client_request_id:'docs',mentioned_member_ids:['yes'],attachment_ids:files.map(a=>a.attachment_id)})
  for (let i=0;i<150 && !f.calls.length;i++) await delay(20)
  const {attachments}=JSON.parse(f.calls[0].text.slice(f.calls[0].text.lastIndexOf('\n')+1).replace(/^[^{]*/,'')).messages[0]
  assert.equal(attachments[0].untrusted_text,first)
  assert.equal(attachments[1].name,long)
  assert.ok(attachments[1].file.endsWith('.md') && attachments[1].file.length<f.root.length+130)
  assert.equal(readFileSync(attachments[1].file,'utf8'),second)
  assert.deepEqual(readFileSync(attachments[2].file),Buffer.from([0xb5,0xa5,0xbc,0xdb,10]))
  assert.deepEqual(readFileSync(attachments[3].file),Buffer.from('504b0304aabb','hex'))
  const spare=await f.put('不要了.txt','x')
  await f.inspect((db,ledger)=>{
    ledger.files.folder=join(f.root,'files')
    writeFileSync(attachments[1].file,'别人改过')
    db.prepare('DELETE FROM attachment_inputs').run()
    ledger.files.batch('again','supported').project({space_id:'lobby',message_id:message.message_id,member_id:'yes',mode:'full'})
    assert.equal(readFileSync(attachments[1].file,'utf8'),second)
    const path=ledger.files.lay(ledger.files.read('lobby',spare.attachment_id))
    ledger.files.discard('lobby',spare.attachment_id)
    assert.equal(existsSync(path),false)
    // Nowhere to lay it: the member is told that it is missing, as before.
    ledger.files.folder=join(f.root,'core.sqlite')
    db.prepare('DELETE FROM attachment_inputs').run()
    const out=ledger.files.batch('third','supported').project({space_id:'lobby',message_id:message.message_id,member_id:'yes',mode:'full'})
    assert.deepEqual(out.attachments.slice(1).map(a=>a.reason),['text_limit','local_only','local_only'])
  })
})

test('resume after connection loss rebuilds the image input for the same recipient exactly once',async t=>{
  const f=await setup(t,['yes'],true)
  const file=await f.put('resume.png',png)
  await f.req(lobby+'/messages',{client_request_id:'resume-image',mentioned_member_ids:['yes'],attachment_ids:[file.attachment_id]})
  for(let i=0;i<160&&f.calls.length<2;i++)await delay(25)
  assert.equal(f.calls.length,2)
  const [prior,retry]=f.calls
  assert.notEqual(retry.attempt,prior.attempt)
  assert.ok(retry.text.includes(prior.attempt))
  assert.deepEqual(retry.images.map(i=>Buffer.from(i.data,'base64')),[png])
  await f.inspect((db,ledger)=>{
    assert.deepEqual(ledger.files.imageHashes(retry.attempt),[digest(png)])
    assert.equal(db.prepare('SELECT count(*) AS n FROM attachment_inputs').get().n,1)
  })
})

test('image replay cannot substitute an unrelated block or drop it',()=>{
  for (const data of [null,'YQ==',png.toString('base64')]) {
    const r=new Replay({attempt_id:'fake',prompt_hash:digest('prompt'),images:[digest(png)],amendments:'[]'})
    r.accept({sessionUpdate:'user_message_chunk',content:{type:'text',text:'prompt'}})
    if (data) r.accept({sessionUpdate:'user_message_chunk',content:{type:'image',data}})
    r.accept({sessionUpdate:'agent_message_chunk',content:{type:'text',text:JSON.stringify({attempt:'fake',kind:'reply',reply:'ok'})}})
    assert.equal(r.final()?.reply,data===png.toString('base64')?'ok':undefined)
  }
})

test('public browsing after leave cannot restore files, and an unreadable source hides a derived attachment',async t=>{
  const f=await setup(t,['member'])
  const {space}=await f.req('/rooms',{client_request_id:'room',title:'R',visibility:'all',member_ids:['member']})
  const id=space.space_id,path='/spaces/'+id
  const {message:source}=await f.req(path+'/messages',{client_request_id:'source',body:'source',local_only:true})
  const file=await f.put('name.txt','note',undefined,undefined,path)
  const {message}=await f.req(path+'/messages',{client_request_id:'file',attachment_ids:[file.attachment_id]})
  await f.inspect((db,l)=>{
    const read=()=>l.files.read(id,file.attachment_id,'member')
    assert.equal(read().size,4)
    db.prepare('INSERT INTO sources VALUES(?,?,?)').run(id,message.message_id,source.message_id)
    assert.throws(read,/attachment_missing/)
    db.prepare('INSERT INTO readers VALUES(?,?,?)').run(id,source.message_id,'member')
    assert.equal(read().size,4)
    db.prepare('DELETE FROM sources WHERE space_id=?').run(id)
    l.changeRoom(id,'leave',{},'member')
    assert.equal(l.message(id,message.message_id,'member').attachments,undefined)
    assert.throws(read,/attachment_missing/)
  })
})

test('route image mime allowlist omits disallowed image formats with image_format while passing allowed ones',async t=>{
  const f=await setup(t,['yes'])
  const jpg=Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9','hex')
  const fPng=await f.put('ok.png',png,'image/png')
  const fJpg=await f.put('shot.jpg',jpg,'image/jpeg')
  const {message}=await f.req(lobby+'/messages',{client_request_id:'route-mime',mentioned_member_ids:['yes'],
    attachment_ids:[fPng.attachment_id,fJpg.attachment_id]})
  await f.inspect((db,ledger)=>{
    // On a busy computer the host may have sent it before it was closed.
    db.prepare('DELETE FROM attachment_inputs').run()
    const route={maxFilesPerMessage:4,maxMessageBytes:8*1024*1024,image:{mimeTypes:['image/png'],maxBytes:2*1024*1024}}
    const {images,project}=ledger.files.batch('att-route-1','supported',route)
    const out=project({space_id:'lobby',message_id:message.message_id,member_id:'yes',mode:'full'})
    assert.equal(images.length,1)
    assert.equal(images[0].mimeType,'image/png')
    assert.deepEqual(out.attachments[0],{name:'ok.png',image_index:1})
    assert.equal(out.attachments[1].reason,'image_format')
    assert.match(out.attachments[1].status,/不支持这种图片格式/)
  })
})
