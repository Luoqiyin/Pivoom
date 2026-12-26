import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { openStorage, record } from './storage.mts'
import { ProcessWriter, spoken, stepSummary, type ProcessItem } from './process-writer.mts'
import { picturesIn } from './process-feed.mts'
import { keepPictures } from './process-store.mts'
import { processStep, processSummaries, processView } from './process-view.mts'
import { ClaudeDesktopTransport } from './claude-desktop.mts'

const pause=(ms=20)=>new Promise(r=>setTimeout(r,ms))
function book(t:TestContext) {
  const path=mkdtempSync(join(tmpdir(),'process-writer-'))
  const store=openStorage(path)
  t.after(()=>{store.close();rmSync(path,{recursive:true,force:true})})
  const db=store.db
  db.exec(`
    INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES ('lobby','q','mem_jia','demo','demo','now','[]','imported');
    INSERT INTO native_bindings(space_id,member_id,binding_rev,policy_rev,session_hash,purpose,display_name,expires_at,platform)
    VALUES ('lobby','mem_jia',1,1,'hash','chat','demo','later','claude');
    INSERT INTO native_turns(attempt_id,action_id,client_request_id,space_id,member_id,binding_rev,message_id,created_at,state,prompt_hash)
    VALUES ('a','act','request','lobby','mem_jia',1,'q','now','running','hash');
  `)
  return { db, rows:()=>db.prepare('SELECT seq,type,text,status,kind,ended_at FROM process_entries ORDER BY seq').all() as {seq:number,type:string,text:string,status:string,kind:string|null,ended_at:string|null}[] }
}
const step=(id:string,status:'running'|'waiting'|'completed'|'failed',target='说明.md'):ProcessItem=>({id,type:'step',verb:'read',target,status})

test('an entry is written once, brought up to date in place, and told about at most every 400 ms',t=>{
  const f=book(t)
  // The test's own clock: a slow computer must not change what is counted.
  let clock=1000,told=0
  t.mock.method(performance,'now',()=>clock)
  t.mock.timers.enable({apis:['setTimeout']})
  const pass=(ms:number)=>{clock+=ms;t.mock.timers.tick(ms)}
  const writer=new ProcessWriter(f.db,'a','zh',()=>{told++})
  writer.write([{id:'1',type:'speech',text:'先看说明。'},step('2','running')])
  assert.equal(told,1)
  writer.write([{id:'1',type:'speech',text:'先看说明。'},step('2','running')])
  pass(450)
  assert.equal(told,1,'the same news twice is no news')
  writer.write([step('2','waiting')]);writer.write([step('2','completed')]);writer.write([step('3','failed')])
  assert.equal(told,2)
  pass(399)
  assert.equal(told,2)
  pass(1)
  assert.equal(told,3)
  assert.deepEqual(f.rows().map(r=>[r.seq,r.text,r.status,!!r.ended_at]),[[1,'先看说明。','complete',false],[2,'读取 说明.md','completed',true],[3,'读取 说明.md','failed',true]])
  writer.close()
  const next=new ProcessWriter(f.db,'a','zh',()=>{})
  next.write([step('1','running')])
  assert.equal(f.rows().at(-1)?.seq,4,'a turn that goes on writes under what it already said')
  next.close();next.write([step('9','running')])
  assert.equal(f.rows().length,4)
})
test('a withdrawn message takes its process along and the writer goes quiet',t=>{
  const f=book(t),writer=new ProcessWriter(f.db,'a','zh',()=>{})
  writer.write([step('1','running')])
  record(f.db,'lobby','message.withdrawn','q',{})
  writer.write([step('1','completed'),step('2','running')])
  writer.write([step('3','running')])
  assert.equal(f.rows().length,0)
})
test('the answer envelope and secrets never read as speech, and a summary stays one short line',()=>{
  const answer=JSON.stringify({attempt:'x',kind:'reply',reply:'好'})
  assert.equal(spoken(answer,'zh'),null)
  assert.equal(spoken('```json\n'+answer+'\n```','zh'),null)
  assert.equal(spoken('先说一句。\n'+answer,'zh'),'先说一句。')
  assert.equal(spoken('配置写成 {"port":1} 就行','zh'),'配置写成 {"port":1} 就行')
  assert.doesNotMatch(spoken('password=hunter2secret 用这个','zh')!,/hunter2/)
  assert.equal(stepSummary('run',null,'zh'),'运行命令')
  assert.equal(stepSummary('run','跑\n测试','zh'),'运行命令 跑 测试')
  const long=stepSummary('search','😀'.repeat(300),'en')
  assert.ok(long.length<=240&&encodeURIComponent(long))
})

test('what a step was given and brought back is kept short, with secrets masked, and only read when it is opened',t=>{
  const f=book(t),writer=new ProcessWriter(f.db,'a','zh',()=>{})
  f.db.prepare("INSERT INTO readers VALUES('lobby','q','mem_jia')").run()
  writer.write([{id:'1',type:'step',verb:'run',target:'测试',status:'running',detail:{command:'login --password=hunter2secret'}}])
  writer.write([{id:'1',type:'step',verb:'run',target:'测试',status:'completed',detail:{command:'login --password=hunter2secret',output:'x'.repeat(50000)+'全部通过'}}])
  writer.write([{id:'1',type:'step',verb:'run',target:'测试',status:'completed'}])
  writer.write([{id:'2',type:'speech',thought:true,text:'先想一想。'+'长'.repeat(400)}])
  writer.close()
  const view=processView(f.db,'lobby','a')
  assert.deepEqual(view.entries.map(one=>[one.type,'detailed' in one&&one.detailed]),[['activity',true],['thought',true]])
  const [counted]=processSummaries(f.db,'lobby',true)
  assert.deepEqual([counted?.speeches,counted?.steps],[0,1],'a thought is nothing said')
  assert.doesNotMatch(JSON.stringify(view),/login|xxxx/)
  const {detail}=processStep(f.db,'lobby','a',view.entries[0]!.event_id)
  assert.doesNotMatch(detail!.command!,/hunter2/)
  assert.ok(detail!.output!.length<9000&&detail!.output!.endsWith('全部通过'),'the end says how it went')
  assert.equal(processStep(f.db,'lobby','a',view.entries[1]!.event_id).detail!.text!.length,405)
  assert.throws(()=>processStep(f.db,'other','a',view.entries[0]!.event_id),/not_found/)
  assert.throws(()=>processStep(f.db,'lobby','b',view.entries[0]!.event_id),/not_found/)
})

const DOT='iVBORw0KGgo='
test('a change is kept as lines put in and taken out, counted before it is cut; a file written over another is not',t=>{
  const f=book(t),writer=new ProcessWriter(f.db,'a','zh',()=>{})
  f.db.prepare("INSERT INTO readers VALUES('lobby','q','mem_jia')").run()
  const step=(id:string,verb:'write'|'create',detail:object)=>writer.write([{id,type:'step',verb,target:'a.md',status:'completed',detail}])
  step('1','write',{path:'a.md',changes:[{old:'一\n二\n三',new:'一\n2\n2.5\n三'}]})
  step('2','write',{path:'a.md',changes:[{new:'整份\n重写'}]})
  step('3','create',{path:'b.md',changes:[{new:'新\n的'}]})
  step('4','write',{path:'c.md',added:900,removed:3,changes:[{diff:'@@ -1,1 +1,900 @@\n'+'+x\n'.repeat(20)}]})
  writer.close()
  const view=processView(f.db,'lobby','a')
  assert.deepEqual(view.entries.map(one=>one.type==='activity'&&[one.path,one.added,one.removed]),[['a.md',2,1],['a.md',undefined,undefined],['b.md',2,0],['c.md',900,3]])
  assert.equal(processStep(f.db,'lobby','a',view.entries[0]!.event_id).detail!.changes![0]!.diff,' 一\n-二\n+2\n+2.5\n 三')
})
test('pictures a step brought back are read with it, make room when there are too many, and go with it',t=>{
  const f=book(t),writer=new ProcessWriter(f.db,'a','zh',()=>{}),seen=picturesIn([{type:'text',text:'x'},{type:'image',source:{type:'base64',media_type:'image/png',data:DOT}},{type:'image',mimeType:'image/svg+xml',data:DOT}])
  f.db.prepare("INSERT INTO readers VALUES('lobby','q','mem_jia')").run()
  const step={id:'1',type:'step',verb:'other',target:'computer',status:'completed',acts:[{name:'navigate',input:{url:'https://example.com/a?b=c'}},{name:'computer',input:{action:'wait',duration:2}},{name:'computer',input:{action:'screenshot'}}]} as const
  writer.write([{...step,acts:[...step.acts],pictures:seen}])
  writer.write([{...step,acts:[...step.acts],pictures:seen}])
  writer.close()
  const [entry]=processView(f.db,'lobby','a').entries
  assert.ok(entry?.type==='activity')
  assert.deepEqual([entry.summary,entry.pictures,entry.detailed],['打开 example.com · 等 2 秒 等 3 步',1,true])
  assert.deepEqual(processStep(f.db,'lobby','a',entry.event_id).detail,{acts:['打开 example.com','等 2 秒','截图'],pictures:[{media:'image/png',data:DOT}]})
  assert.equal(keepPictures(f.db,'later',[{media:'image/png',data:DOT}],10),1)
  assert.deepEqual(f.db.prepare('SELECT event_id FROM process_pictures').all().map(one=>one.event_id),['later'])
  f.db.prepare('UPDATE process_pictures SET event_id=?').run(entry.event_id)
  f.db.exec('DELETE FROM process_entries')
  assert.equal(f.db.prepare('SELECT count(*) n FROM process_pictures').get()!.n,0)
})
test('pictures and exact changes come from Claude\'s own window too',async t=>{
  const f=await claude(t),{id}=await f.begin()
  await f.use('Edit',{file_path:'C:/x/a.md',old_string:'a',new_string:'b'},async()=>({result:{structuredPatch:[{oldStart:4,oldLines:1,newStart:4,newLines:2,lines:['-a','+b','+c']}]}}))
  await f.use('mcp__Some_Browser__computer',{action:'screenshot'},async()=>({result:[{type:'image',source:{type:'base64',media_type:'image/png',data:DOT}}]}))
  await f.tick()
  const items=f.transport.process(f.session,id)!,[edit,shot]=items
  assert.ok(edit?.type==='step'&&shot?.type==='step')
  assert.deepEqual([edit.detail!.added,edit.detail!.removed,edit.detail!.changes![0]!.diff],[2,1,'@@ -4,1 +4,2 @@\n-a\n+b\n+c'])
  assert.deepEqual([shot.acts,shot.pictures],[[{name:'computer',input:{action:'screenshot'}}],[{media:'image/png',data:DOT}]])
})

// The plugin keeps one conversation per loaded copy, as Claude runs it.
const plugin=(tag:string)=>import(new URL('../claude-plugins/pivoom-desktop-bridge/hooks/register.js',import.meta.url).href+'?live='+tag) as Promise<{register:(on:Function)=>void}>
async function claude(t:TestContext) {
  const home=mkdtempSync(join(tmpdir(),'claude-live-')),root=join(home,'.pivoom','claude-host'),session=randomUUID()
  const transport=new ClaudeDesktopTransport({root,dataDir:home,pollMs:10}),link=new AbortController()
  t.after(()=>{link.abort();rmSync(home,{recursive:true,force:true,maxRetries:3})})
  const hooks=new Map<string,Function>(),timers:(()=>void)[]=[]
  ;(await plugin(session)).register((event:string,fn:Function)=>hooks.set(event,fn))
  let queued=''
  const $={
    fs:{write:writeFileSync,read:(p:string)=>readFileSync(p,'utf8'),rename:renameSync,exists:async(p:string)=>existsSync(p),remove:unlinkSync,list:(p:string)=>readdirSync(p).map(name=>({name}))},
    env:{get:(key:string)=>key==='CLAUDE_CODE_ENTRYPOINT'?'claude-desktop':home},
    session:{info:()=>({transcriptPath:join(home,session+'.jsonl')})},
    clock:{every:(_ms:number,fn:()=>void)=>timers.push(fn),sleep:pause},
    prompt:{submit:async({text}:{text:string})=>{queued=text;return {text}}},
  }
  const invoke=(event:string,args:object,next:Function=async()=>({}))=>hooks.get(event)!($,args,Object.assign(next,{origin:{plugin:'engine'}}))
  const tick=async()=>{for(const fn of timers)fn();await pause(25)}
  const until=async(check:()=>boolean)=>{const end=Date.now()+5000;while(!check()){if(Date.now()>end)throw Error('condition not met');await tick()}}
  const turnId='turn-1'
  return { root, session, transport, invoke, tick, turnId,
    relink:()=>transport.service({signal:link.signal,retain:()=>{},report:()=>{}}),
    async begin() {
      await invoke('session.start',{cwd:home})
      transport.service({signal:link.signal,retain:()=>{},report:()=>{}})
      await until(()=>transport.availability())
      const id='req-'+randomUUID()
      const sent=transport.send({nativeId:session,clientRequestId:id,text:'看看说明',memberOrigin:{} as never})
      await until(()=>queued!=='')
      await invoke('turn.start',{turnId,text:queued})
      return { id, sent }
    },
    /** One model request: what it says, then the steps it asked for. */
    async say(answer:string,toolUses:object[]=[],during=async()=>{},thinking:string[]=[]) {
      const stream=invoke('turn.step',{turnId,model:'m'},async function*(){for(const [index,text] of thinking.entries())yield {kind:'thinking',index,text};await during();return {answer,toolUses}})
      for(;;) if((await stream.next()).done) return
    },
    use:(tool:string,input:object,run:()=>Promise<object>=async()=>({result:{}}))=>invoke('tool.call',{tool,tool_use_id:randomUUID(),...input},run),
    end:(answer:string)=>invoke('turn.complete',{turnId,reason:'answer',answer}),
  }
}

test('what a Claude desktop turn says and does arrives while it runs, in order, with what each step was given and brought back, but not the answer',async t=>{
  const f=await claude(t),{id,sent}=await f.begin()
  const file='C:'+'\\secret-folder\\说明.md', answer=JSON.stringify({attempt:'a',kind:'reply',reply:'好了'})
  let release=()=>{}
  const held=new Promise<void>(r=>{release=r})
  // The step starts while the words before it are still arriving.
  let reading:Promise<unknown>=Promise.resolve()
  await f.say('我先看说明。',[{}],async()=>{reading=f.use('Read',{file_path:file},async()=>{await held;return {result:'file-content-marker'}});await pause()})
  await f.tick()
  assert.deepEqual(f.transport.process(f.session,id)?.map(i=>i.type==='speech'?i.text:[i.verb,i.target,i.status]),['我先看说明。',['read','说明.md','running']])
  assert.equal(f.transport.process(f.session,id),null,'nothing new, nothing said')
  await f.invoke('session.state',{status:'waiting',waitingFor:'permission prompt'})
  await f.tick()
  assert.equal((f.transport.process(f.session,id)?.at(-1) as {status:string}).status,'waiting')
  await f.invoke('session.state',{status:'busy'})
  release();await reading
  await f.say('',[{}])
  await f.use('Bash',{command:'command-marker --token abc',description:'跑一遍 /srv/someone/project 的测试'},async()=>({isError:true,text:'没跑起来'}))
  await f.use('ToolSearch',{query:'x'})
  await f.use('Write',{file_path:join(f.root,'new.md')})
  await f.use('Write',{file_path:join(f.root,'enabled.json')})
  await f.invoke('tool.call',{tool:'Read',agentId:'sub',tool_use_id:randomUUID(),file_path:'inner-marker'},async()=>({result:{}}))
  await f.say(answer)
  await f.tick()
  const raw=readFileSync(join(f.root,'process',f.session+'.'+id+'.json'),'utf8')
  assert.doesNotMatch(raw,/file-content-marker|inner-marker|attempt|好了/)
  const details=JSON.parse(raw).items.filter((one:{type:string})=>one.type==='step').map((one:{detail:object})=>one.detail)
  assert.deepEqual(details[0],{path:file},'what a file holds is in the file')
  assert.deepEqual(details[1],{command:'command-marker --token abc',output:'没跑起来'})
  await f.end(answer)
  assert.deepEqual((await sent).state,'replied')
  assert.deepEqual(f.transport.process(f.session,id,true)?.map(i=>i.type==='speech'?i.text:[i.verb,i.target,i.status]),
    ['我先看说明。',['read','说明.md','completed'],['run','跑一遍 project 的测试','failed'],['create','new.md','completed'],['write','enabled.json','completed']])
  assert.deepEqual(readdirSync(join(f.root,'process')),[])
})
test('words the person types into the turn, and notices, do not end what is shown',async t=>{
  const f=await claude(t),{id}=await f.begin()
  await f.say('第一句。',[{}])
  await f.invoke('prompt.submit',{text:'done',origin:{kind:'task-notification'},wait:false,turnId:f.turnId})
  await f.say('以为说完了。')
  await f.say('第二句。',[{}])
  await f.invoke('prompt.submit',{text:'我插一句私话',origin:{kind:'composer'},wait:false,turnId:f.turnId})
  await f.say('回应私话。',[{}]);await f.use('Read',{file_path:'b.md'})
  await f.tick()
  assert.deepEqual(f.transport.process(f.session,id)?.map(i=>i.type==='speech'?i.text:[i.target,i.status]),['第一句。','以为说完了。','第二句。','回应私话。',['b.md','completed']])
})
test('thinking Claude shows comes along: a line or two like words, more of it as a thought, before what is said',async t=>{
  const f=await claude(t),{id}=await f.begin()
  await f.say('我先看说明。',[{}],async()=>{},['先核对两处。','想得很细。'.repeat(120)])
  await f.tick()
  assert.deepEqual(f.transport.process(f.session,id)?.map(i=>i.type==='speech'?[i.text.length,Boolean(i.thought)]:null),[[6,false],[600,true],[6,false]])
})
test('a long turn writes a short file and Pivoom still keeps every step',async t=>{
  const f=await claude(t),{id}=await f.begin(),b=book(t),writer=new ProcessWriter(b.db,'a','zh',()=>{})
  for(let round=0;round<4;round++){
    for(let i=0;i<30;i++)await f.use('Read',{file_path:round+'-'+i+'.md'})
    await f.tick()
    const items=f.transport.process(f.session,id)!
    assert.ok(items.length<=40)
    writer.write(items)
  }
  writer.close()
  assert.equal(b.rows().length,120)
  assert.equal(b.rows().at(-1)?.text,'读取 3-29.md')
})
test('work begun in Claude\'s own window is told of apart from what Pivoom asked, once there is a step in it, and never what was typed',async t=>{
  const f=await claude(t),{id,sent}=await f.begin()
  await f.use('Read',{file_path:'asked.md'})
  await f.end('{"attempt":"a","kind":"reply","reply":"x"}')
  await sent
  f.transport.process(f.session,id,true)
  const go=async(turnId:string,answer:string,steps:string[],reason='answer')=>{
    await f.invoke('turn.start',{turnId,text:'typed-marker'})
    const say=async(text:string,more:boolean)=>{ const s=f.invoke('turn.step',{turnId,model:'m'},async function*(){return {answer:text,toolUses:more?[{}]:[]}}); while(!(await s.next()).done); }
    if(steps.length)await say('先看两处。',true)
    for(const one of steps)await f.use('Read',{file_path:one})
    await say(answer,false)
    await f.tick()
    const during=f.transport.own()
    await f.invoke('turn.complete',{turnId,reason,answer})
    await f.tick()
    return [during,f.transport.own()]
  }
  assert.deepEqual(await go('talk','只是说话。',[]),[[],[]])
  const [during,after]=await go('work','都看完了。',['a.md','b.md'])
  assert.deepEqual(during!.map(w=>[w.nativeId,w.state,w.items.length]),[[f.session,'running',3]])
  assert.deepEqual(after!.map(w=>[w.state,w.items.map(i=>i.type==='speech'?i.text:i.target)]),[['completed',['先看两处。','a.md','b.md','都看完了。']]])
  assert.equal(after![0]!.id,during![0]!.id)
  assert.deepEqual([f.transport.own(),readdirSync(join(f.root,'process'))],[[],[]])
  // Asked for something else before it was done, and one that breaks off.
  await f.invoke('turn.start',{turnId:'left',text:'x'});await f.use('Read',{file_path:'c.md'});await f.tick()
  const last=await go('next','好。',['d.md'],'aborted')
  assert.deepEqual([...last[0]!,...last[1]!].map(w=>[w.state,w.items.filter(i=>i.type==='step').map(i=>i.type==='step'&&i.target).join()]).sort(),[['cancelled','d.md'],['completed','c.md'],['running','d.md']])
  // Pivoom starts again meanwhile: what is still open and what follows is told of under a new name.
  await f.invoke('turn.start',{turnId:'long',text:'x'});await f.use('Read',{file_path:'before.md'});await f.tick()
  const [before]=f.transport.own(),flag=JSON.parse(readFileSync(join(f.root,'enabled.json'),'utf8'))
  f.relink();await f.tick();await f.tick()
  assert.notEqual(JSON.parse(readFileSync(join(f.root,'enabled.json'),'utf8')).generation,flag.generation)
  await f.use('Read',{file_path:'after.md'});await f.tick()
  const [again]=f.transport.own()
  assert.deepEqual([again!.id===before!.id,again!.items.map(i=>i.type==='step'&&i.target)],[false,['after.md']])
  assert.doesNotMatch(readdirSync(join(f.root,'outbox')).map(n=>readFileSync(join(f.root,'outbox',n),'utf8')).join(),/typed-marker/)
})
