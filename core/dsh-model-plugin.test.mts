import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:net'
import { apply, pluginVersion } from '../dsh-plugins/pivoom-dsh-host/index.js'

interface Selection{provider:string;model:string;reasoningEffort?:string}
interface Reply{id?:number;ok?:boolean;result?:unknown;error?:{code?:string}}
interface Agent{model:{select(s:Selection):void;recordedSelection():Selection}}
interface Hello{pluginVersion:string;capabilities:string[]}
interface Catalog{groups:{id:string;models:{id:string;reasoning?:{efforts:{id:string}[]}}[]}[]}
interface Chosen{selection:Selection}

test('Pivoom DSH host plugin lists live models and uses session-only agent.model.select with verified readback',async t=>{
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-model-')); const old=process.env.DSH_HOME; process.env.DSH_HOME=home
  mkdirSync(join(home,'pivoom','dsh-host'),{recursive:true}); writeFileSync(join(home,'pivoom','dsh-host','enabled.json'),'{}')
  let current:Selection={provider:'deepseek',model:'deepseek-chat',reasoningEffort:'high'}, called=0
  let disposed:(()=>void)|undefined
  const agent:Agent={model:{select(s:Selection){called++;current={...s}},recordedSelection(){return current}}}
  const ctx={
    sessionController:{resolveAgent:async (id:string)=>id==='s1'?agent:{error:{message:'missing'}},create(){},prompt(){},list(){},rename(){}},
    typertGateway:{},logger:{warn(){}},
    llm:{listProviders:()=>[{id:'deepseek',name:'DeepSeek'}],listModels:async()=>[{id:'deepseek-chat',name:'DeepSeek Chat'},{id:'deepseek-reasoner',name:'Reasoner'}],
      resolveModelInfo:async(_provider:string,id:string)=>({reasoning:{efforts:[{id:'low',name:'Low'},{id:'high',name:'High'}],defaultEffort:id==='deepseek-chat'?'high':undefined}})},
    on(){},effect(setup:()=>()=>void){disposed=setup()},
  }
  apply(ctx)
  t.after(()=>{try{disposed?.()}finally{if(old===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=old;rmSync(home,{recursive:true,force:true,maxRetries:5})}})
  const discovery=join(home,'pivoom','dsh-host','discovery.json')
  for(let i=0;i<80&&!existsSync(discovery);i++)await new Promise(resolve=>setTimeout(resolve,25))
  const {channel}=JSON.parse(readFileSync(discovery,'utf8')) as {channel:string}
  const socket=connect(channel); await new Promise<void>((resolve,reject)=>{socket.once('connect',()=>resolve());socket.once('error',reject)})
  let buffer='',id=0; const pending=new Map<number,(reply:Reply)=>void>()
  socket.setEncoding('utf8'); socket.on('data',(chunk:string)=>{
    buffer+=chunk;let i
    while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);if(!line)continue
      const message=JSON.parse(line) as Reply
      if(message.id!==undefined)pending.get(message.id)?.(message);pending.delete(message.id??-1)}
  })
  const call=<T=unknown,>(method:string,params:Record<string,unknown>={})=>new Promise<T>((resolve,reject)=>{
    const n=++id
    pending.set(n,message=>{
      if(message.ok){resolve(message.result as T);return}
      reject(Object.assign(Error(message.error?.code??'failed'),{code:message.error?.code}))
    })
    socket.write(JSON.stringify({id:n,method,params})+'\n')
  })
  const hello=await call<Hello>('hello',{protocol:1}); assert.equal(hello.pluginVersion,pluginVersion); assert.equal(pluginVersion,'0.2.5'); assert.ok(hello.capabilities.includes('session_model_select'))
  const catalog=await call<Catalog>('modelCatalog'); assert.deepEqual(catalog.groups[0]?.models[0]?.reasoning?.efforts.map(e=>e.id),['low','high'])
  assert.deepEqual((await call<{selection:Selection}>('getModel',{nativeId:'s1'})).selection,current)
  const chosen=await call<Chosen>('selectModel',{nativeId:'s1',provider:'deepseek',model:'deepseek-reasoner',reasoningEffort:'low'})
  assert.deepEqual(chosen.selection,{provider:'deepseek',model:'deepseek-reasoner',reasoningEffort:'low'}); assert.deepEqual((await call<{selection:Selection}>('getModel',{nativeId:'s1'})).selection,chosen.selection)
  await assert.rejects(call('selectModel',{nativeId:'s1',provider:'deepseek',model:'gone'}),/model_unavailable/)
  await assert.rejects(call('selectModel',{nativeId:'s1',provider:'deepseek',model:'deepseek-chat',reasoningEffort:'max'}),/effort_unavailable/)
  assert.equal(called,1); assert.equal((ctx.sessionController as {selectModel?:unknown}).selectModel,undefined); socket.destroy()
  disposed?.();await new Promise(resolve=>setTimeout(resolve,200))
  assert.equal(existsSync(discovery),false,'an unloaded plugin opens nothing again while the switch is still on')
})
