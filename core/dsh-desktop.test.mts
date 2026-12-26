import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server, Socket } from 'node:net'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DshDesktopTransport, dshDesktopPaths } from './dsh-desktop.mts'
import { bundledDshHostVersion } from './dsh-host-install.mts'
import type { DesktopTransport } from './platform-registry.mts'

const sleep=(ms:number)=>new Promise(r=>setTimeout(r,ms))
async function until(check:()=>boolean,ms=3000){const end=Date.now()+ms;while(!check()){if(Date.now()>end)throw Error('condition timeout');await sleep(10)}}

test('DSH desktop transport starts only with the marker, is idempotent and checks after a disconnect',async t=>{
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-desktop-'))
  const oldHome=process.env.DSH_HOME; process.env.DSH_HOME=home
  const paths=dshDesktopPaths(home)
  const channel=process.platform==='win32'?`\\\\.\\pipe\\pivoom-dsh-test-${randomUUID()}`:join(home,'plugin.sock')
  const sends:string[]=[],renamed:any[]=[],released:string[]=[],waits:any[]=[]
  let selection:any={provider:'deepseek',model:'chat',reasoningEffort:'low'}; const selected:any[]=[]
  let connections=0,disconnected=false; const sockets=new Set<Socket>()
  const sendLine=(socket:Socket,value:any)=>socket.write(JSON.stringify(value)+'\n')
  const server:Server=createServer((socket:Socket)=>{
    connections++; sockets.add(socket); socket.once('close',()=>sockets.delete(socket)); let tail=''
    socket.on('data',(b:Buffer)=>{
      tail+=b.toString(); const lines=tail.split('\n'); tail=lines.pop()??''
      for(const line of lines){
        if(!line) continue
        const m=JSON.parse(line); const reply=(result:any)=>sendLine(socket,{id:m.id,ok:true,result})
        if(m.method==='hello') reply({protocol:1,instanceId:'fake-instance',pluginVersion:bundledDshHostVersion(),runtimeVersion:'test',nativeApprovalPolicy:'shared',capabilities:['sessions','native_approvals']})
        else if(m.method==='listSessions') reply({sessions:[{nativeId:'native-old',title:'旧会话',state:'busy',workspace:home,createdAt:null,lastUsedAt:null}]})
        else if(m.method==='createSession') reply({nativeId:'native-new',title:m.params.title,state:'idle',workspace:home,createdAt:null,lastUsedAt:null})
        else if(m.method==='renameSession'){renamed.push(m.params);reply({renamed:true})}
        else if(m.method==='getModel') reply({selection})
        else if(m.method==='selectModel'){
          if(m.params.model==='gone') sendLine(socket,{id:m.id,ok:false,error:{code:'model_unavailable'}})
          else{const {nativeId:_,...rest}=m.params;selection=rest;selected.push(rest);reply({selection})}
        }
        else if(m.method==='release'){released.push(m.params.turnRef);reply({released:true})}
        else if(m.method==='getTurn') reply(disconnected?{state:'replied',replyText:'S1成功'}:{state:'running'})
        else if(m.method==='send'){
          sends.push(m.params.clientRequestId); reply({accepted:true,turnRef:'turn-1'})
          sendLine(socket,{event:'turn.waiting_native',seq:1,turnRef:'turn-1',nativeId:m.params.nativeId,clientRequestId:m.params.clientRequestId,kind:'approval',hint:'请在 DSH 中处理'})
          setTimeout(()=>{disconnected=true;socket.destroy()},10)
        } else sendLine(socket,{id:m.id,ok:false,error:{code:'not_supported'}})
      }
    })
  })
  await new Promise<void>(resolve=>server.listen(channel,resolve))
  try{
    const transport:DesktopTransport=new DshDesktopTransport({dataDir:home,dshHome:home})
    const status:boolean[]=[]; transport.watch(v=>status.push(v))
    assert.deepEqual(await transport.inventory(),[],'disabled transport does nothing')
    assert.equal(existsSync(paths.enabled),false)
    const stop=new AbortController(),outcomes:string[]=[]
    transport.service({signal:stop.signal,retain:()=>{},report:o=>outcomes.push(o)})
    assert.equal(existsSync(paths.enabled),true)
    if(typeof (transport as any).onNativeWait==='function') (transport as any).onNativeWait((w:any)=>waits.push(w))
    writeFileSync(paths.discovery,JSON.stringify({protocol:'pivoom-dsh-host',version:1,instanceId:'fake-instance',pid:process.pid,channel,startedAt:new Date().toISOString()}))
    await until(()=>transport.availability())
    assert.equal(outcomes[0],'connected')
    assert.equal(await transport.imageInput?.('native-old'),'image_transport_unsupported')
    assert.deepEqual(await transport.inventory(),[{nativeId:'native-old',title:'旧会话',state:'busy',workspace:home,createdAt:null,lastUsedAt:null}])
    const made=await transport.create('枢间 · 大厅／新任务'); assert.equal(made.nativeId,'native-new'); assert.equal(made.title,'枢间 · 大厅／新任务')
    await transport.rename('native-new','枢间 · 大厅／改名'); assert.deepEqual(renamed,[{nativeId:'native-new',title:'枢间 · 大厅／改名'}])
    // Only what was chosen changes; the rest is what the conversation already has.
    await transport.applyModel!('native-new',{model:null,effort:'low',provider:null}); assert.deepEqual(selected,[],'nothing to change')
    await transport.applyModel!('native-new',{model:null,effort:'high',provider:null})
    await transport.applyModel!('native-new',{model:'reasoner',effort:null,provider:'deepseek'})
    assert.deepEqual(selected,[{provider:'deepseek',model:'chat',reasoningEffort:'high'},{provider:'deepseek',model:'reasoner'}],'a level of the old model is not carried to another')
    // A choice that cannot be taken does not cost the message.
    const result=await transport.send({nativeId:'native-new',choice:{model:'gone',effort:null,provider:'deepseek'},text:'只回复 S1成功',clientRequestId:'request-stable-1',memberOrigin:{attemptId:'a',messageId:'m',spaceId:'lobby',memberId:'mem',bindingRev:1,policyRev:1}})
    assert.deepEqual(result,{state:'replied',replyText:'S1成功'})
    assert.deepEqual(sends,['request-stable-1'],'disconnect recovery checks getTurn and never resends')
    assert.equal(waits.length,1); assert.equal(waits[0].kind,'approval'); assert.equal(waits[0].hint,'approval.wait_dsh')
    assert.equal('answerInteraction' in transport,false); assert.equal('approve' in transport,false)
    assert.ok(connections>=2,'reconnected to query the receipt')
    stop.abort(); await until(()=>!existsSync(paths.enabled))
    assert.equal(transport.availability(),false)
    assert.deepEqual(await transport.inventory(),[])
  } finally { for(const s of sockets)s.destroy(); await new Promise<void>(resolve=>server.close(()=>resolve())); if(oldHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=oldHome; rmSync(home,{recursive:true,force:true}) }
})

test('DSH shared native approvals answer once, accept the platform first, and become stale afterwards',async()=>{
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-approval-'))
  const oldHome=process.env.DSH_HOME;process.env.DSH_HOME=home
  const paths=dshDesktopPaths(home),channel=process.platform==='win32'?`\\\\.\\pipe\\pivoom-dsh-approval-${randomUUID()}`:join(home,'approval.sock')
  const answers:any[]=[],sockets=new Set<Socket>()
  const sendLine=(socket:Socket,value:any)=>socket.write(JSON.stringify(value)+'\n')
  const event=(socket:Socket,value:any)=>sendLine(socket,{event:value.event,epoch:'fake',seq:++seq,...value})
  let seq=0
  const server=createServer((socket:Socket)=>{
    sockets.add(socket);socket.once('close',()=>sockets.delete(socket));let tail=''
    socket.on('data',(b:Buffer)=>{
      tail+=b.toString();const lines=tail.split('\n');tail=lines.pop()??''
      for(const line of lines){
        if(!line)continue
        const m=JSON.parse(line),reply=(result:any)=>sendLine(socket,{id:m.id,ok:true,result})
        if(m.method==='hello')reply({protocol:1,instanceId:'fake',pluginVersion:bundledDshHostVersion(),nativeApprovalPolicy:'shared'})
        else if(m.method==='send'){
          const id=m.params.clientRequestId,turnRef=`turn-${id}`,itemId=`item-${id}`
          reply({accepted:true,turnRef})
          event(socket,{event:'native.approval.updated',approval:{nativeId:m.params.nativeId,clientRequestId:id,itemId,tool:'write_file',kind:'create',title:'write_file',cwd:home}})
          if(id==='platform-first')setTimeout(()=>{
            event(socket,{event:'native.approval.removed',itemId,clientRequestId:id})
            event(socket,{event:'turn.updated',turnRef,nativeId:m.params.nativeId,clientRequestId:id,state:'replied',replyText:'平台先批'})
          },30)
          else if(id==='allow')setTimeout(()=>event(socket,{event:'turn.waiting_native',turnRef,nativeId:m.params.nativeId,clientRequestId:id,kind:'approval',hint:'请在 DSH 中处理'}),10)
        } else if(m.method==='answerNativeApproval'){
          answers.push(m.params);reply({result:'answered'})
          const id=m.params.clientRequestId,itemId=m.params.itemId,turnRef=`turn-${id}`
          event(socket,{event:'native.approval.removed',itemId,clientRequestId:id})
          event(socket,{event:'turn.updated',turnRef,nativeId:'native-1',clientRequestId:id,state:'replied',replyText:'允许后回复'})
        } else if(m.method==='getTurn')reply({state:'running'})
        else sendLine(socket,{id:m.id,ok:false,error:{code:'not_supported'}})
      }
    })
  })
  await new Promise<void>(resolve=>server.listen(channel,resolve))
  try{
    const transport=new DshDesktopTransport({dataDir:home,dshHome:home}),stop=new AbortController()
    transport.service({signal:stop.signal,retain(){},report(){}})
    writeFileSync(paths.discovery,JSON.stringify({protocol:'pivoom-dsh-host',version:1,instanceId:'fake',pid:process.pid,channel}))
    await until(()=>transport.availability())
    assert.equal(transport.nativeApprovalPolicy,'shared')
    const pending=transport.send({nativeId:'native-1',text:'写文件',clientRequestId:'allow',memberOrigin:{attemptId:'a',messageId:'m',spaceId:'lobby',memberId:'mem',bindingRev:1,policyRev:1}})
    await until(()=>transport.nativeApprovals('allow').length===1)
    assert.deepEqual(transport.nativeApprovals('allow'),[{nativeId:'native-1',clientRequestId:'allow',itemId:'item-allow',tool:'write_file',kind:'create',title:'write_file',cwd:home}])
    assert.deepEqual(transport.nativeApprovals('another-request'),[],'only the Pivoom turn can see its own approval')
    await until(()=>transport.nativeWait('allow')?.kind==='approval')
    assert.equal(transport.nativeWait('allow')?.kind,'approval','readonly wait remains available as fallback')
    assert.equal(await transport.answerNative('wrong-request','item-allow',true),'stale')
    assert.equal(answers.length,0)
    assert.equal(await transport.answerNative('allow','item-allow',true),'answered')
    assert.deepEqual(await pending,{state:'replied',replyText:'允许后回复'})
    assert.deepEqual(transport.nativeApprovals('allow'),[])
    assert.equal(await transport.answerNative('allow','item-allow',false),'stale')
    assert.equal(answers.length,1)
    const platform=await transport.send({nativeId:'native-1',text:'再写一个',clientRequestId:'platform-first',memberOrigin:{attemptId:'a',messageId:'m',spaceId:'lobby',memberId:'mem',bindingRev:1,policyRev:1}})
    assert.deepEqual(platform,{state:'replied',replyText:'平台先批'})
    assert.deepEqual(transport.nativeApprovals('platform-first'),[])
    assert.equal(await transport.answerNative('platform-first','item-platform-first',true),'stale')
    assert.equal(answers.length,1,'platform-first leaves no late Pivoom answer to send')
    stop.abort();await until(()=>!existsSync(paths.enabled))
    assert.equal(await transport.answerNative('allow','item-allow',true),'unknown')
  } finally {for(const s of sockets)s.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));if(oldHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=oldHome;rmSync(home,{recursive:true,force:true})}
})

test('DSH transport says so when the program runs as administrator, once, and installs nothing for it',async()=>{
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-admin-')),paths=dshDesktopPaths(home); let ensures=0
  const refuse=()=>{ const s=new Socket(); setImmediate(()=>s.destroy(Object.assign(Error('no'),{code:'EPERM'}))); return s }
  const transport=new DshDesktopTransport({dataDir:home,dshHome:home,connectGraceMs:900,connect:refuse,ensurePlugin:async()=>{ensures++;return true}})
  const stop=new AbortController(),said:string[]=[]
  try{
    transport.service({signal:stop.signal,retain(){},report:o=>said.push(o)})
    writeFileSync(paths.discovery,JSON.stringify({protocol:'pivoom-dsh-host',version:1,channel:'x',pluginVersion:'1'}))
    await until(()=>said.length>0); await sleep(1000)
    assert.deepEqual(said,['runs_as_admin']); assert.equal(ensures,0); assert.equal(transport.availability(),false)
  } finally { stop.abort(); await sleep(20); rmSync(home,{recursive:true,force:true}) }
})

test('DSH transport rejects an older live plugin, upgrades once, reports needs_restart, and only reconnects after the new plugin is running',async t=>{
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-version-')),oldHome=process.env.DSH_HOME
  process.env.DSH_HOME=home;const paths=dshDesktopPaths(home)
  const channel=process.platform==='win32'?`\\\\.\\pipe\\pivoom-dsh-version-${randomUUID()}`:join(home,'version.sock')
  const sockets=new Set<Socket>();let liveVersion='0.0.9',ensures=0
  const server:Server=createServer((socket:Socket)=>{
    sockets.add(socket);socket.once('close',()=>sockets.delete(socket));let tail=''
    socket.on('data',(b:Buffer)=>{
      tail+=b.toString();const lines=tail.split('\n');tail=lines.pop()??''
      for(const line of lines){if(!line)continue;const m=JSON.parse(line)
        if(m.method==='hello')socket.write(JSON.stringify({id:m.id,ok:true,result:{protocol:1,instanceId:'fake',pluginVersion:liveVersion,nativeApprovalPolicy:'shared'}})+'\n')
      }
    })
  })
  await new Promise<void>(resolve=>server.listen(channel,resolve))
  try{
    const transport=new DshDesktopTransport({dataDir:home,dshHome:home,ensurePlugin:async()=>{ensures++;await sleep(15);return true}})
    const stop1=new AbortController(),first:string[]=[]
    transport.service({signal:stop1.signal,retain(){},report:o=>first.push(o)})
    writeFileSync(paths.discovery,JSON.stringify({protocol:'pivoom-dsh-host',version:1,channel,pluginVersion:liveVersion}))
    await until(()=>first.length>0)
    assert.deepEqual(first,['needs_restart']);assert.equal(ensures,1);assert.equal(transport.availability(),false)
    await sleep(80);assert.equal(ensures,1,'retrying ticks must not run the installer repeatedly')
    stop1.abort();await until(()=>!existsSync(paths.enabled))
    // Restart is simulated only by the external host changing its live code.
    liveVersion=bundledDshHostVersion()!
    const stop2=new AbortController(),second:string[]=[]
    transport.service({signal:stop2.signal,retain(){},report:o=>second.push(o)})
    await until(()=>transport.availability())
    assert.deepEqual(second,['connected']);assert.equal(ensures,1,'a compatible live plugin needs no install')
    stop2.abort()
  }finally{for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));if(oldHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=oldHome;rmSync(home,{recursive:true,force:true})}
})

test('DSH transport keeps working with the plugin a running DSH still has, and puts the newer one in place quietly',async()=>{
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-older-')),paths=dshDesktopPaths(home)
  const channel=process.platform==='win32'?`\\\\.\\pipe\\pivoom-dsh-older-${randomUUID()}`:join(home,'older.sock')
  const sockets=new Set<Socket>();let ensures=0
  const server:Server=createServer((socket:Socket)=>{
    sockets.add(socket);socket.once('close',()=>sockets.delete(socket))
    socket.on('data',(b:Buffer)=>{ for(const line of b.toString().split('\n').filter(Boolean)){const m=JSON.parse(line)
      if(m.method==='hello')socket.write(JSON.stringify({id:m.id,ok:true,result:{protocol:1,instanceId:'older',pluginVersion:'0.2.3',nativeApprovalPolicy:'shared',capabilities:['sessions']}})+'\n') }})
  })
  await new Promise<void>(resolve=>server.listen(channel,resolve))
  const stop=new AbortController(),said:string[]=[]
  try{
    const transport=new DshDesktopTransport({dataDir:home,dshHome:home,ensurePlugin:async()=>{ensures++;return true}})
    transport.service({signal:stop.signal,retain(){},report:o=>said.push(o)})
    writeFileSync(paths.discovery,JSON.stringify({protocol:'pivoom-dsh-host',version:1,channel,pluginVersion:'0.2.3'}))
    await until(()=>transport.availability()&&ensures===1)
    await sleep(60)
    assert.deepEqual(said,['connected']);assert.equal(transport.availability(),true)
    assert.equal(transport.steers(),'restart')
  }finally{stop.abort();for(const socket of sockets)socket.destroy();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(home,{recursive:true,force:true})}
})
