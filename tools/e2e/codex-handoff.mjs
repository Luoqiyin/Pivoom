// Opt-in only. Run with an absolute Codex executable and a disposable parent
// directory. Never use the caller's Codex profile or a production model.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { isAbsolute, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openHost } from '../../core/host.mts'
import { LocalRpc } from '../../core/local-rpc.mts'
import { Platforms } from '../../core/platforms.mjs'
import { CodexClient } from '../../core/codex.mts'

const [, , executable, parent, historyMode='paginated'] = process.argv
if (!executable || !parent || !isAbsolute(executable) || !isAbsolute(parent) || !['legacy','paginated'].includes(historyMode)) {
  throw Error('Usage: node tools/e2e/codex-handoff.mjs <absolute executable> <absolute disposable parent> [legacy|paginated]')
}
const root=mkdtempSync(join(parent,'handoff-')), home=join(root,'home'), temp=join(root,'temp')
mkdirSync(home);mkdirSync(temp)
const env={HOME:root,USERPROFILE:root,APPDATA:root,LOCALAPPDATA:root,CODEX_HOME:home,TEMP:temp,TMP:temp,TMPDIR:temp,
  HTTP_PROXY:'http://127.0.0.1:1',HTTPS_PROXY:'http://127.0.0.1:1',NO_PROXY:'127.0.0.1,localhost',
  ...(process.platform==='win32'?{SystemRoot:process.env.SystemRoot,PATH:join(process.env.SystemRoot,'System32')}:{PATH:'/usr/bin:/bin'})}
const launch=(file,args,options)=>spawn(file,args,{...options,cwd:root,env})
const hold=Promise.withResolvers()
let requests=0
const fixture=createServer(async(req,res)=>{
  const chunks=[]
  for await(const chunk of req)chunks.push(chunk)
  if(!req.url.endsWith('/responses')){res.writeHead(404);res.end();return}
  const {input}=JSON.parse(Buffer.concat(chunks).toString())
  const text=JSON.stringify(input).replaceAll('\\','')
  const attempt=[...text.matchAll(/"attempt":"([A-Za-z0-9_-]+)"/g)].at(-1)?.[1]
  const reply=attempt?JSON.stringify({attempt,kind:'reply',reply:'ok',mentioned_member_ids:[]}):'fixture'
  const n=++requests
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  const emit=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...data})+'\n\n')
  emit('response.created',{response:{id:'rsp_'+n,status:'in_progress'}})
  if(n===1)await hold.promise
  const item={type:'message',id:'msg_'+n,role:'assistant',phase:'final_answer',content:[{type:'output_text',text:reply}]}
  emit('response.output_item.added',{output_index:0,item:{...item,content:[]}})
  emit('response.output_text.delta',{item_id:item.id,output_index:0,content_index:0,delta:reply})
  emit('response.output_item.done',{output_index:0,item})
  emit('response.completed',{response:{id:'rsp_'+n,status:'completed',output:[item],usage:{input_tokens:10,output_tokens:1,total_tokens:11}}})
  res.end()
})
class Peer extends LocalRpc {
  receive({id}){if(id!=null)this.send({id,error:{code:-32601,message:'Unsupported request'}})}
}
async function until(predicate){
  const limit=Date.now()+20000
  while(!await predicate()){assert.ok(Date.now()<limit,'handoff timeout');await delay(100)}
}
const peers=new Set()
async function peer(){
  const rpc=new Peer({cwd:root,executable},{},['app-server','--listen','stdio://'],launch)
  peers.add(rpc)
  await rpc.request('initialize',{clientInfo:{name:'handoff_fixture',version:'1'},capabilities:{experimentalApi:true}})
  rpc.send({method:'initialized',params:{}})
  return rpc
}
let host
try{
  await new Promise(resolve=>fixture.listen(0,'127.0.0.1',resolve))
  writeFileSync(join(home,'config.toml'),[
    'model_provider="fixture"','model="local-fixture"','[model_providers.fixture]','name="fixture"',
    'base_url="http://127.0.0.1:'+fixture.address().port+'/v1"','wire_api="responses"',
    'request_max_retries=0','stream_max_retries=0','[analytics]','enabled=false',
  ].join('\n'))
  const owner=await peer()
  const {thread}=await owner.request('thread/start',{cwd:root,modelProvider:'fixture',sandbox:'read-only',approvalPolicy:'on-request',historyMode})
  assert.equal(thread.modelProvider,'fixture')
  const threadId=thread.id,ref={threadId}
  const prompt=rpc=>rpc.request('turn/start',{threadId,input:[{type:'text',text:'test',text_elements:[]}],clientUserMessageId:randomUUID()})
  await owner.request('thread/name/set',{threadId,name:'initial'})
  await prompt(owner)
  await until(()=>requests===1)
  const observer=await peer()
  const read=async rpc=>(await rpc.request('thread/read',{threadId,includeTurns:true})).thread
  assert.equal((await read(owner)).status.type,'active')
  const seen=await read(observer)
  console.log('Cross-process status:',seen.status.type,seen.turns.at(-1)?.status)
  const platforms=new Platforms(root,{codex:executable},launch)
  assert.ok((await platforms.list('codex')).sessions.some(row=>row.session_ref===threadId))
  const member_id=randomUUID()
  const initial=await platforms.create('codex',executable)
  const binding={platform:'codex',domain:'cli',member_id,display_name:'Fixture',space_id:'lobby',...initial,
    executable,purpose:'chat',exclusive:true,binding_rev:1,policy_rev:1,expires_at:new Date(Date.now()+600000).toISOString()}
  host=await openHost({data_dir:join(root,'core'),bindings:[binding]},{
    platforms,factory:(config,callbacks)=>new CodexClient(config,callbacks,launch),timing:{quiet:10,limit:100,firstLookMs:10},
  })
  const call=async(path,body)=>{
    const keys=host.keys
    const response=await fetch('http://127.0.0.1:'+keys.port+'/api/v2'+path,{method:body?'POST':'GET',
      headers:{authorization:'Bearer '+(body?keys.write_token:keys.read_token),'x-pivoom-instance':keys.instance_id,
        'content-type':'application/json'},body:body?JSON.stringify(body):undefined})
    assert.ok(response.ok)
    return response.json()
  }
  const panel=async(refresh=false)=>(await call('/members/'+member_id+'/sessions?space_id=lobby'+(refresh?'&refresh=1':''))).sessions
  const send=()=>call('/spaces/lobby/messages',{client_request_id:randomUUID(),body:'test',mentioned_member_ids:[member_id]})
  const released=async n=>requests===n && (await panel())[0].writer_state==='unchecked' &&
    (await call('/spaces/lobby/snapshot')).messages.filter(m=>m.author_id===member_id&&m.body==='ok').length===n/2
  const imported=(await panel(true)).find(s=>s.title==='initial')
  assert.equal(imported.origin,'user')
  assert.equal(imported.access,'ask')
  assert.equal(imported.writer_state,'unchecked')
  assert.ok(!JSON.stringify(imported).includes(threadId))
  await host.command({type:'session.assign',instance_id:host.keys.instance_id,command_id:randomUUID(),
    space_id:'lobby',member_id,session_key:imported.key,locked:true,expected_revision:0})
  await send()
  await until(async()=> (await panel())[0].writer_state==='occupied')
  await delay(1800)
  assert.equal((await owner.request('thread/queue/list',ref)).data.length,0)
  assert.equal(requests,1)
  hold.resolve()
  await until(async()=> (await read(owner)).status.type==='idle')
  await owner.close()
  await until(()=>released(2))
  assert.equal((await read(observer)).turns.length,2)
  await observer.request('thread/resume',ref)
  await observer.request('thread/name/set',{threadId,name:'updated'})
  await prompt(observer)
  await until(async()=>requests===3 && (await read(observer)).status.type==='idle')
  const refreshed=await panel(true)
  assert.equal(refreshed.filter(s=>s.key===imported.key).length,1)
  assert.equal(refreshed[0].key,imported.key)
  assert.equal(refreshed[0].title,'updated')
  await observer.close()
  await send()
  await until(()=>released(4))
  console.log('PASS',historyMode,'exclusive writer, two handoffs, fresh title, two verified replies')
} catch(error) {
  console.error('Codex handoff failed after',requests,'local fixture requests',error.name,
    error.stack?.match(/codex-handoff\.mjs:\d+/)?.[0])
  process.exitCode=1
} finally {
  hold.resolve()
  await host?.close()
  await Promise.all([...peers].filter(rpc=>!rpc.dead).map(rpc=>rpc.close()))
  fixture.closeAllConnections()
  fixture.close()
}
