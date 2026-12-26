import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DSH_HOST, bundledDshHost, bundledDshHostVersion, dshHostInstalled, dshHostInstalledVersion, dshHostPaths, installDshHost, runDsh, uninstallDshHost } from './dsh-host-install.mts'
import { DshDesktopTransport } from './dsh-desktop.mts'

const pause=(ms:number)=>new Promise(r=>setTimeout(r,ms))
function profile(t:any){
  const home=mkdtempSync(join(tmpdir(),'pivoom-dsh-install-')),p=dshHostPaths(home)
  mkdirSync(p.profile,{recursive:true})
  const base={name:'dsh-profile-desktop',private:true,dependencies:{},dsh:{profile:{bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@deepseek-ai/dsh-desktop-host']}}}
  writeFileSync(join(p.profile,'package.json'),JSON.stringify(base,null,2))
  writeFileSync(join(p.profile,'cordis.patch.yml'),'[]\n')
  t.after(()=>rmSync(home,{recursive:true,force:true}))
  return {home,p,base}
}
function official(args:string[],p:ReturnType<typeof dshHostPaths>){
  const file=join(p.profile,'package.json'),pkg=JSON.parse(readFileSync(file,'utf8'))
  if(args[0]==='plugin'&&args[1]==='--profile'&&args[2]==='desktop'&&args[3]==='add'){
    if(!existsSync(join(args[4],'index.js')))return 1
    pkg.dependencies[DSH_HOST]='link:'+args[4]
    if(!pkg.dsh.profile.bundles.includes(DSH_HOST))pkg.dsh.profile.bundles.push(DSH_HOST)
  } else if(args[0]==='plugin'&&args[1]==='--profile'&&args[2]==='desktop'&&args[3]==='remove'){
    delete pkg.dependencies[DSH_HOST];pkg.dsh.profile.bundles=pkg.dsh.profile.bundles.filter((x:string)=>x!==DSH_HOST)
  } else return 2
  writeFileSync(file,JSON.stringify(pkg,null,2));return 0
}

test('the launcher runs from a folder with spaces, with its arguments whole',{skip:process.platform!=='win32'},async t=>{
  const dir=join(mkdtempSync(join(tmpdir(),'pivoom dsh ')),'DSH next & more');mkdirSync(dir)
  t.after(()=>rmSync(join(dir,'..'),{recursive:true,force:true}))
  writeFileSync(join(dir,'cli.js'),"console.log(process.argv.slice(2).join('|'));process.exitCode=3")
  const file=join(dir,'dsh.cmd');writeFileSync(file,`@echo off\r\n"${process.execPath}" "%~dp0cli.js" %*\r\n`)
  const {code,stdout}=await runDsh(file,['plugin','D:\\a b\\c'],process.env)
  assert.deepEqual([code,stdout.trim()],[3,'plugin|D:\\a b\\c'])
  assert.equal((await runDsh(join(dir,'gone.cmd'),[],process.env)).code,127)
})

test('a failed install puts the profile files back',async t=>{
  const f=profile(t),file=join(f.p.profile,'package.json'),before=readFileSync(file,'utf8')
  const run=async(_:string,args:string[])=>{official(args,f.p);return {code:1,stdout:''}}
  assert.equal((await installDshHost({home:f.home,launcher:'dsh-test',run})).ok,false)
  assert.equal(readFileSync(file,'utf8'),before)
  assert.equal(dshHostInstalled(f.home),false)
})

test('DSH plugin installer backs up only the desktop profile, installs its own package through official plugin commands, and uninstalls cleanly',async t=>{
  const f=profile(t),calls:string[][]=[],envs:any[]=[];let mode='ok'
  const run=async(_file:string,args:string[],env:any)=>{calls.push(args);envs.push(env);return {code:mode==='fail_add'?1:official(args,f.p),stdout:''}}
  const now=()=>new Date('2026-12-20T03:30:45.123Z')
  assert.equal(dshHostInstalled(f.home),false)
  const original=readFileSync(join(f.p.profile,'package.json'),'utf8')
  const installed=await installDshHost({home:f.home,launcher:'dsh-test',run,now})
  assert.equal(installed.ok,true)
  assert.equal((installed as any).changed,true)
  const backup=(installed as any).backup as string,manifest=JSON.parse(readFileSync(join(backup,'manifest.json'),'utf8'))
  // The backup predates the add and hashes the exact original bytes.
  assert.equal(manifest.files.find((x:any)=>x.name==='package.json').sha256,createHash('sha256').update(original).digest('hex'))
  assert.equal(JSON.parse(readFileSync(join(backup,'package.json'),'utf8')).dependencies[DSH_HOST],undefined)
  assert.deepEqual(readdirSync(backup).sort(),['cordis.patch.yml','manifest.json','package.json'])
  assert.equal(calls.length,1);assert.deepEqual(calls[0],['plugin','--profile','desktop','add',f.p.copy])
  assert.ok(existsSync(join(f.p.copy,'index.js')));assert.ok(existsSync(join(bundledDshHost(),'package.json')))
  assert.equal(dshHostInstalled(f.home),true)
  assert.match(bundledDshHostVersion()??'',/^\d+\.\d+\.\d+$/)
  assert.equal(dshHostInstalledVersion(f.home),bundledDshHostVersion())
  const plugin=await import(pathToFileURL(join(bundledDshHost(),'index.js')).href+'?version-test')
  assert.equal(plugin.pluginVersion,bundledDshHostVersion())
  assert.equal(envs[0].ELECTRON_RUN_AS_NODE,'1')
  const removed=await uninstallDshHost({home:f.home,launcher:'dsh-test',run,now})
  assert.equal(removed.ok,true);assert.equal((removed as any).changed,true)
  assert.deepEqual(calls[1],['plugin','--profile','desktop','remove',DSH_HOST])
  assert.equal(dshHostInstalled(f.home),false);assert.equal(existsSync(f.p.copy),false)
  assert.equal((await uninstallDshHost({home:f.home,launcher:'dsh-test',run,now}) as any).changed,false)
  mode='fail_add';assert.deepEqual(await installDshHost({home:f.home,launcher:'dsh-test',run,now}),{ok:false,reason:'install_failed',step:'add'})
  assert.deepEqual(await installDshHost({home:f.home,launcher:'dsh-test',run,source:join(f.home,'missing')}),{ok:false,reason:'source_missing'})
  assert.deepEqual(await installDshHost({home:join(f.home,'empty'),launcher:'dsh-test',run}),{ok:false,reason:'profile_missing'})
})
test('DSH desktop service installs only when no live plugin answers and reports needs_restart; failure reports plugin_missing',async t=>{
  const f=profile(t)
  let sawMarker=false
  const transport=new DshDesktopTransport({dataDir:f.home,dshHome:f.home,connectGraceMs:30,ensurePlugin:async()=>{sawMarker=existsSync(join(f.home,'pivoom','dsh-host','enabled.json'));await pause(5);return true}})
  const stop=new AbortController(),out:string[]=[]
  transport.service({signal:stop.signal,retain(){},report:o=>{out.push(o);if(o!=='connected')stop.abort()}})
  for(let i=0;i<100&&!out.length;i++)await pause(10)
  assert.deepEqual(out,['needs_restart']);assert.equal(sawMarker,true);assert.equal(transport.availability(),false)
  assert.equal(existsSync(join(f.home,'pivoom','dsh-host','enabled.json')),false)
  const missing=new DshDesktopTransport({dataDir:f.home,dshHome:f.home,connectGraceMs:10,ensurePlugin:async()=>false}),stop2=new AbortController(),out2:string[]=[]
  missing.service({signal:stop2.signal,retain(){},report:o=>{out2.push(o);if(o!=='connected')stop2.abort()}})
  for(let i=0;i<100&&!out2.length;i++)await pause(10)
  assert.deepEqual(out2,['plugin_missing'])
})

test('DSH desktop replaces an older installed plugin through official remove/add and only reports needs_restart',async t=>{
  const f=profile(t),oldHome=process.env.DSH_HOME;process.env.DSH_HOME=f.home
  const want=bundledDshHostVersion()!,calls:string[][]=[]
  const older=want==='0.1.0'?'0.0.9':'0.1.0'
  mkdirSync(f.p.copy,{recursive:true});writeFileSync(join(f.p.copy,'package.json'),JSON.stringify({name:DSH_HOST,version:older}));writeFileSync(join(f.p.copy,'index.js'),'// old')
  official(['plugin','--profile','desktop','add',f.p.copy],f.p)
  assert.equal(dshHostInstalledVersion(f.home),older)
  const run=async(_file:string,args:string[])=>{calls.push(args);return {code:official(args,f.p),stdout:''}}
  const transport=new DshDesktopTransport({dataDir:f.home,launcher:'dsh-test',run,connectGraceMs:20})
  const stop=new AbortController(),out:string[]=[]
  try{
    transport.service({signal:stop.signal,retain(){},report:o=>{out.push(o);if(o!=='connected')stop.abort()}})
    for(let i=0;i<100&&!out.length;i++)await pause(10)
    assert.deepEqual(out,['needs_restart'])
    assert.deepEqual(calls.map(a=>a[3]),['remove','add'])
    assert.equal(dshHostInstalled(f.home),true);assert.equal(dshHostInstalledVersion(f.home),want)
    const index=readFileSync(join(f.p.copy,'index.js'),'utf8')
    assert.ok(index.includes('pluginVersion')&&!index.startsWith('// old'))
  }finally{if(oldHome===undefined)delete process.env.DSH_HOME;else process.env.DSH_HOME=oldHome}
})
