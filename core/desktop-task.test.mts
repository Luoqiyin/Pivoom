import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, get } from 'node:http'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openHost } from './host.mts'
import { singleCheck } from './desktop-task.mts'
import { DesktopLinks } from './desktop-link.mts'
import type { DesktopService } from './desktop-link.mts'
import type { TestContext } from 'node:test'

type Scope = Pick<Parameters<DesktopService>[0], 'signal' | 'retain'>
type Outcome = 'connected' | 'app_not_running' | 'unreachable'
type Host = Awaited<ReturnType<typeof openHost>>
type Mode = 'stall' | 'reply' | 'redirect'

test('an old task cannot restore its state or retain new bytes after re-enable',async()=>{
  const delayed=Promise.withResolvers<Outcome>()
  const runs:Scope[]=[]
  const links=new DesktopLinks(singleCheck(async (scope):Promise<Outcome>=>{
    runs.push(scope)
    if (runs.length===1) return delayed.promise
    return 'app_not_running'
  }))
  const change=(enabled:boolean,revision:number)=>links.change({platform:'agy',enabled,revision})
  change(true,0)
  change(false,1)
  change(true,2)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(links.view().reason,'app_not_running')
  const bytes=Buffer.alloc(8,7)
  runs[0]!.retain(bytes)
  assert.ok(bytes.every(b=>b===0))
  delayed.resolve('connected')
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(links.view(),{enabled:true,status:'unavailable',reason:'app_not_running',revision:3})
  assert.equal(runs.length,2)
  links.close()
})

// Only this test owns the loopback listener. It accepts no credentials.
async function fixture(t:TestContext, mode:Mode, timeout=5000) {
  const dir=mkdtempSync(join(tmpdir(),'pivoom-link-check-'))
  const received=Promise.withResolvers<void>(), disconnected=Promise.withResolvers<void>()
  const done=Promise.withResolvers<void>()
  const state:{calls:number;requests:number;bytes:Buffer;signal:AbortSignal|null}={calls:0,requests:0,bytes:Buffer.alloc(0),signal:null}
  const server=createServer((req,res)=>{
    state.requests++
    received.resolve()
    res.once('close',()=>disconnected.resolve())
    if (mode==='reply') res.end('ok')
    if (mode==='redirect') res.writeHead(302,{location:'/again'}).end()
    // Otherwise leave the request pending until the client aborts.
  })
  let host:Host|undefined
  t.after(async()=>{
    await host?.close()
    server.closeAllConnections()
    await new Promise<void>(resolve=>server.close(()=>resolve()))
    rmSync(dir,{recursive:true,force:true,maxRetries:3})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  const port=(server.address() as import('node:net').AddressInfo).port
  const check=async ({signal,retain}:Scope):Promise<Outcome>=>{
    state.calls++
    state.bytes=Buffer.alloc(24,42)
    retain(state.bytes)
    state.signal=signal
    try {
      return await new Promise<Outcome>((resolve,reject)=>{
        const req=get({host:'127.0.0.1',port,agent:false,signal},res=>{
          res.resume()
          res.once('end',()=>resolve(res.statusCode===200?'connected':'unreachable'))
        })
        req.once('error',reject)
      })
    } finally { done.resolve() }
  }
  const opened=await openHost({data_dir:dir},{
    factory:()=>assert.fail('no platform should be started'),
    desktopService:singleCheck(check,timeout),
  })
  host=opened
  const toggle=(enabled:boolean,revision:number)=>opened.command({
    type:'desktop.link',instance_id:opened.keys.instance_id,platform:'agy',enabled,revision,
  })
  const view=async()=>{
    const {port,instance_id,read_token}=opened.keys
    const response=await fetch('http://127.0.0.1:'+port+'/api/v2/platforms',{
      headers:{authorization:'Bearer '+read_token,'x-pivoom-instance':instance_id},
    })
    const body=await response.json() as {platforms:{platform:string;desktop_link?:{status:string;reason:string|null}}[]}
    return body.platforms.find(p=>p.platform==='agy')!.desktop_link!
  }
  return {state,toggle,view,host:opened,received:received.promise,done:done.promise,disconnected:disconnected.promise}
}

for (const action of ['off','drain','timeout']) {
  test('same host cancels a pending loopback request on '+action,{timeout:10000},async (t:TestContext)=>{
    const f=await fixture(t,'stall',action==='timeout'?1500:7000)
    assert.equal((await f.view()).status,'off')
    assert.equal(f.state.calls,0)
    await f.toggle(true,0)
    await f.received
    assert.equal(f.state.signal!.aborted,false)
    assert.ok(f.state.bytes.some(Boolean))
    const stopped=action==='drain'?f.host.close():action==='off'?f.toggle(false,1):f.done
    if (action!=='timeout') {
      assert.ok(f.state.signal!.aborted)
      assert.ok(f.state.bytes.every(b=>b===0))
    }
    await Promise.all([stopped,f.done,f.disconnected])
    assert.ok(f.state.bytes.every(b=>b===0))
    if (action==='off') assert.equal((await f.view()).status,'off')
    if (action==='timeout') assert.equal((await f.view()).reason,'unreachable')
    assert.equal(f.state.requests,1)
  })
}

for (const mode of ['reply','redirect']) {
  test('one loopback check releases memory on '+mode,{timeout:10000},async (t:TestContext)=>{
    const f=await fixture(t,mode as Mode)
    await f.toggle(true,0)
    await f.done
    assert.equal((await f.view()).status,mode==='reply'?'connected':'unavailable')
    assert.ok(f.state.bytes.every(b=>b===0))
    await f.toggle(true,1)
    assert.equal(f.state.calls,1)
    assert.equal(f.state.requests,1)
  })
}
