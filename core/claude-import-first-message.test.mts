import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

const pause=(ms=20)=>new Promise(r=>setTimeout(r,ms))
async function until(check:()=>boolean|Promise<boolean>,limit=1000){const end=Date.now()+limit;while(!(await check())){if(Date.now()>end)throw Error('condition not met');await pause(5)}}
async function hookModule(tag:string){
  const url=new URL('../claude-plugins/pivoom-desktop-bridge/hooks/register.js',import.meta.url)
  return (await import(url.href+'?case='+tag) as any).register
}
function fixture(t:any){
  const home=mkdtempSync(join(tmpdir(),'pivoom-claude-import-')),session=randomUUID(),root=join(home,'.pivoom','claude-host')
  const enabled=join(root,'enabled.json'),sessions=join(root,'sessions'),inbox=join(root,'inbox'),outbox=join(root,'outbox')
  for(const d of [root,sessions,inbox,outbox])mkdirSync(d,{recursive:true})
  const generation=randomUUID()
  const link=(value:string)=>writeFileSync(enabled,JSON.stringify({enabled:true,generation:value}))
  link(generation)
  const oldHome=process.env.USERPROFILE,oldEntry=process.env.CLAUDE_CODE_ENTRYPOINT
  process.env.USERPROFILE=home;process.env.CLAUDE_CODE_ENTRYPOINT='claude-desktop'
  t.after(()=>{if(oldHome===undefined)delete process.env.USERPROFILE;else process.env.USERPROFILE=oldHome;if(oldEntry===undefined)delete process.env.CLAUDE_CODE_ENTRYPOINT;else process.env.CLAUDE_CODE_ENTRYPOINT=oldEntry;rmSync(home,{recursive:true,force:true})})
  const fsApi={
    read:async(path:string,opts?:any)=>opts?.offset?readFileSync(path).subarray(opts.offset,opts.offset+(opts.length??0)).toString():readFileSync(path,'utf8'),
    write:async(path:string,data:string)=>writeFileSync(path,data),rename:async(a:string,b:string)=>renameSync(a,b),
    exists:async(path:string)=>existsSync(path),remove:async(path:string)=>unlinkSync(path),list:async(path:string)=>readdirSync(path).map(name=>({name})),
    stat:async(path:string)=>({size:readFileSync(path).length}),
  }
  const submitted:string[]=[],timers:(()=>void)[]=[],hooks:Record<string,Function>={},sent:string[]=[]
  const $:any={fs:fsApi,env:{get:async(name:string)=>process.env[name]??null},session:{info:async()=>({transcriptPath:join(home,session+'.jsonl')}),usage:async()=>({rateLimits:$.limits})},
    limits:[] as any[],
    prompt:{submit:async({text}:any)=>{submitted.push(text);sent.push(text);return {}}},clock:{every:(_ms:number,cb:()=>void)=>{timers.push(cb)},sleep:(ms:number)=>pause(ms)}}
  const on=(name:string,fn:Function)=>{hooks[name]=fn}
  const tick=async()=>{for(const cb of timers)cb();await pause(25)}
  const beat=()=>JSON.parse(readFileSync(join(sessions,session+'.json'),'utf8'))
  const result=(id:string)=>JSON.parse(readFileSync(join(outbox,session+'.'+id+'.json'),'utf8'))
  const begin=async(tag='one')=>{const register=await hookModule(tag);register(on);await hooks['session.start']!($,{cwd:home},async(e:any)=>e)}
  return {generation,link,home,root,session,enabled,sessions,inbox,outbox,submitted,tick,beat,result,begin,hooks,$,sent}
}

test('imported Claude conversation marks waiting for first message, clears it on the human turn, then reports the real queued reply',async t=>{
  const f=fixture(t),req='req-'+randomUUID(),{generation}=f
  await f.begin('initial')
  writeFileSync(join(f.inbox,f.session+'.'+req+'.json'),JSON.stringify({clientRequestId:req,text:'排队的话',generation}))
  const realNow=Date.now
  let skew=0;Date.now=()=>realNow()+skew
  t.after(()=>{Date.now=realNow})
  try{
    await f.tick()
    await until(()=>f.result(req).state==='accepted')
    assert.deepEqual(f.sent,['排队的话'])
    assert.equal(f.beat().waitingFor,null)
    skew=8001;await f.tick();await until(()=>f.result(req).waitingFor==='first message')
    assert.equal(f.result(req).state,'accepted');assert.equal(f.result(req).pendingText,'排队的话')
    assert.equal(f.beat().waitingFor,'first message');assert.equal(f.beat().busyWith,req);assert.equal(f.beat().status,'idle')
    // The human types their own first sentence. Claude goes busy immediately:
    // the imported queue hint is withdrawn; the unrelated turn is not claimed.
    await f.hooks['session.state']!(f.$,{status:'busy',waitingFor:null},async(e:any)=>e)
    assert.notEqual(f.beat().waitingFor,'first message');assert.equal(f.beat().status,'busy')
    await f.hooks['turn.start']!(f.$,{agentId:undefined,turnId:'human-turn',text:'你好'},async(e:any)=>e)
    assert.equal(f.result(req).state,'accepted')
    // The queued Pivoom message is picked up by the now-active native session.
    await f.hooks['turn.start']!(f.$,{agentId:undefined,turnId:'queued-turn',text:'[queued] 排队的话'},async(e:any)=>e)
    assert.equal(f.result(req).state,'running');assert.equal(f.result(req).waitingFor,undefined);assert.equal(f.result(req).pendingText,undefined)
    assert.notEqual(f.beat().waitingFor,'first message')
    await f.hooks['turn.complete']!(f.$,{agentId:undefined,turnId:'queued-turn',reason:'answer',answer:'接上了'},async(e:any)=>e)
    assert.equal(f.result(req).state,'replied');assert.equal(f.result(req).replyText,'接上了');assert.equal(f.beat().busyWith,null)
    assert.deepEqual(f.sent,['排队的话'],'the plugin never typed a human message or submitted twice')
  }finally{Date.now=realNow}
})

test('plugin reload re-adopts a queued first-message request without resubmitting or guessing success',async t=>{
  const f=fixture(t),req='req-'+randomUUID()
  await f.begin('before-reload')
  writeFileSync(join(f.inbox,f.session+'.'+req+'.json'),JSON.stringify({clientRequestId:req,text:'仍在队列里',generation:f.generation}))
  const realNow=Date.now
  let skew=0;Date.now=()=>realNow()+skew
  t.after(()=>{Date.now=realNow})
  try{
    await f.tick();await until(()=>f.result(req).state==='accepted')
    skew=8001;await f.tick();await until(()=>f.result(req).waitingFor==='first message')
    assert.equal(f.sent.length,1)
    // Simulate the desktop ending the inactive session and discarding the old
    // module, then reopening it: a fresh module reads the durable marker.
    rmSync(join(f.sessions,f.session+'.json'),{force:true})
    f.submitted.length=0
    await f.begin('after-reload');await f.tick()
    await until(()=>existsSync(join(f.sessions,f.session+'.json')))
    assert.deepEqual(f.submitted,[],'reload did not submit the queued prompt again')
    assert.equal(f.result(req).state,'accepted');assert.equal(f.result(req).unknown,undefined)
    assert.equal(f.beat().waitingFor,'first message');assert.equal(f.beat().busyWith,req)
    // No success is invented until the native engine reports the queued turn.
    await f.hooks['turn.start']!(f.$,{agentId:undefined,turnId:'after-open',text:'新的包装 仍在队列里'},async(e:any)=>e)
    assert.equal(f.result(req).state,'running')
    await f.hooks['turn.complete']!(f.$,{agentId:undefined,turnId:'after-open',reason:'answer',answer:'恢复后的回复'},async(e:any)=>e)
    assert.equal(f.result(req).state,'replied');assert.equal(f.result(req).replyText,'恢复后的回复')
  }finally{Date.now=realNow}
})

async function queued(f:any,text:string){
  const req='req-'+randomUUID()
  writeFileSync(join(f.inbox,f.session+'.'+req+'.json'),JSON.stringify({clientRequestId:req,text,generation:f.generation}))
  await f.tick();await until(()=>existsSync(join(f.outbox,f.session+'.'+req+'.json')))
  return req
}
const pass=async(e:any)=>e

test('a text Claude never started is let go after a later turn, and the next text is taken',async t=>{
  const f=fixture(t),realNow=Date.now
  let skew=0;Date.now=()=>realNow()+skew
  t.after(()=>{Date.now=realNow})
  try{
    await f.begin('lost')
    const lost=await queued(f,'丢了的话')
    skew=9000;await f.tick();assert.equal(f.beat().busyWith,lost,'waiting alone is not a loss')
    await f.hooks['session.state']!(f.$,{status:'busy',waitingFor:null},pass)
    await f.hooks['turn.start']!(f.$,{agentId:undefined,turnId:'person',text:'别的话'},pass)
    skew=30000;await f.tick();assert.equal(f.result(lost).state,'accepted','a running turn is not a loss')
    await f.hooks['turn.complete']!(f.$,{agentId:undefined,turnId:'person',reason:'answer',answer:'好'},pass)
    await f.hooks['session.state']!(f.$,{status:'idle',waitingFor:null},pass)
    await f.tick();assert.equal(f.beat().busyWith,lost,'the queue gets its moment')
    skew=39000;await f.tick()
    assert.equal(f.result(lost).state,'unknown');assert.equal(f.beat().busyWith,null)
    const next=await queued(f,'下一条')
    assert.equal(f.beat().busyWith,next);assert.deepEqual(f.sent,['丢了的话','下一条'])
  }finally{Date.now=realNow}
})

test('a text Pivoom no longer waits for is let go: withdrawn, or left by an earlier link',async t=>{
  const f=fixture(t)
  await f.begin('withdrawn')
  const first=await queued(f,'不等了')
  writeFileSync(join(f.inbox,f.session+'.'+first+'.withdraw'),'')
  await f.tick();assert.equal(f.result(first).state,'unknown')
  await f.tick();assert.deepEqual(readdirSync(f.inbox),[],'the note is cleaned up')
  const second=await queued(f,'旧的一次连接')
  f.link(randomUUID());await f.tick()
  assert.equal(f.result(second).state,'unknown');assert.equal(f.beat().busyWith,null)
  // One written for the earlier link and never taken is not sent late.
  writeFileSync(join(f.inbox,f.session+'.req-leftover1.json'),JSON.stringify({clientRequestId:'req-leftover1',text:'过期的',generation:f.generation}))
  await f.tick();assert.deepEqual(readdirSync(f.inbox),[]);assert.deepEqual(f.sent,['不等了','旧的一次连接'])
})

test('a started text is never let go by a withdrawal, and a reload does not pick up an earlier link\'s text',async t=>{
  const f=fixture(t)
  await f.begin('running')
  const req=await queued(f,'在跑')
  await f.hooks['turn.start']!(f.$,{agentId:undefined,turnId:'mine',text:'在跑'},pass)
  writeFileSync(join(f.inbox,f.session+'.'+req+'.withdraw'),'');await f.tick()
  assert.equal(f.result(req).state,'running')
  await f.hooks['turn.complete']!(f.$,{agentId:undefined,turnId:'mine',reason:'answer',answer:'好了'},pass)
  assert.equal(f.result(req).state,'replied')
  writeFileSync(join(f.outbox,f.session+'.req-old00001.json'),JSON.stringify({clientRequestId:'req-old00001',state:'accepted',waitingFor:'first message',pendingText:'旧',generation:randomUUID()}))
  await f.begin('running-reload');await f.tick()
  assert.equal(f.result('req-old00001').state,'unknown');assert.equal(f.beat().busyWith,null)
})

test('the account limits go out with the beat as Claude Code last heard them',async t=>{
  const f=fixture(t)
  await f.begin('limits');await f.tick()
  assert.equal(f.beat().limits,null,'no reading is never a zero')
  f.$.limits=[{kind:'five_hour',percentUsed:23.5,resetsAt:'2030-01-01T00:00:00.000Z'},{kind:'spend_limit',percentUsed:1}]
  await f.hooks['turn.complete']!(f.$,{agentId:undefined,turnId:'any',reason:'answer',answer:'好'},pass)
  await f.hooks['session.state']!(f.$,{status:'idle',waitingFor:null},pass)
  assert.deepEqual(f.beat().limits,[{kind:'five_hour',percentUsed:23.5,resetsAt:'2030-01-01T00:00:00.000Z'}])
  assert.ok(Date.parse(f.beat().limitsAt))
})

test('the chosen model and effort hold for Pivoom\'s own turn alone',async t=>{
  const f=fixture(t),req='req-'+randomUUID(),asked:any[]=[]
  const step=async(e:any)=>{const run=f.hooks['turn.step']!(f.$,e,async function*(x:any){asked.push([x.model,x.effort]);return{}});for await(const _ of run);}
  await f.begin('choice')
  writeFileSync(join(f.inbox,f.session+'.'+req+'.json'),JSON.stringify({clientRequestId:req,text:'想深一点',generation:f.generation,model:'opus',effort:'max'}))
  await f.tick()
  await step({turnId:'person',model:'sonnet',effort:'low'})
  await f.hooks['turn.start']!(f.$,{agentId:undefined,turnId:'mine',text:'想深一点'},pass)
  await step({turnId:'mine',model:'sonnet',effort:'low'})
  await step({turnId:'mine',agentId:'helper',model:'haiku'})
  await f.hooks['turn.complete']!(f.$,{agentId:undefined,turnId:'mine',reason:'answer',answer:'好'},pass)
  await step({turnId:'later',model:'sonnet',effort:'low'})
  assert.deepEqual(asked,[['sonnet','low'],['opus','max'],['haiku',undefined],['sonnet','low']])
  assert.deepEqual(f.result(req).used,{model:'opus',effort:'max'})
})
