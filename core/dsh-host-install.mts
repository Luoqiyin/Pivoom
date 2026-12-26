import { unpacked } from './claude-bridge-install.mts'
import { dshDesktopCommand } from './dsh-launcher.mts'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Installs Pivoom's own in-process DSH plugin through DSH's official plugin
// manager. Only the desktop profile is touched, after copying its small control
// files aside with hashes and a manual restore manifest. Running DSH processes
// are never restarted, signalled or watched by name.
export const DSH_HOST = 'pivoom-dsh-host'
export const bundledDshHost = () => unpacked(join(dirname(fileURLToPath(import.meta.url)), '..', 'dsh-plugins', DSH_HOST))
/** Version the installed app ships; installed copies of another version are replaced on enable. */
export function bundledDshHostVersion(source=bundledDshHost()):string|null {
  try {
    const version=JSON.parse(readFileSync(join(source,'package.json'),'utf8')).version
    return typeof version==='string'&&/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)?version:null
  } catch { return null }
}

type Run = (file:string,args:string[],env:NodeJS.ProcessEnv) => Promise<{code:number,stdout:string}>
export const runDsh:Run=(launcher,args,env)=>new Promise(resolve=>{
  // The program the launcher names is started directly, without a shell; arguments are fixed plus Pivoom's own
  // copied package directory (never conversation input).
  const command=dshDesktopCommand(launcher,env)
  if(!command)return resolve({code:127,stdout:''})
  execFile(command.file,[...command.args,...args],{env:{...command.env,...env},windowsHide:true,timeout:180000,maxBuffer:1<<20},(error,stdout)=>{
    resolve({code:error?(typeof (error as any).code==='number'?(error as any).code:1):0,stdout:String(stdout??'')})
  })
})

export type DshHostOptions={
  home:string, launcher:string, source?:string, run?:Run, now?:()=>Date,
  node?:string, pnpm?:string, env?:NodeJS.ProcessEnv
}
export type DshHostResult={ok:true,backup:string,changed:boolean}|{ok:false,reason:'source_missing'|'profile_missing'|'install_failed'|'uninstall_failed',step?:string}

export function dshHostPaths(home:string){
  const own=join(home,'pivoom','dsh-host-install')
  return {
    profile:join(home,'profiles','desktop'),
    copy:join(home,'pivoom','dsh-plugin',DSH_HOST),
    backups:join(own,'backup'),
    bin:join(own,'bin'),
  }
}

/** The official profile's declared dependency + bundle are the receipt. */
export function dshHostInstalled(home:string){
  try{
    const pkg=JSON.parse(readFileSync(join(dshHostPaths(home).profile,'package.json'),'utf8'))
    return Boolean(pkg?.dependencies?.[DSH_HOST])&&Array.isArray(pkg?.dsh?.profile?.bundles)&&pkg.dsh.profile.bundles.includes(DSH_HOST)
  }catch{return false}
}

/** Version of the package the desktop profile actually resolved, with our stable copy as fallback. */
export function dshHostInstalledVersion(home:string):string|null {
  const p=dshHostPaths(home)
  for(const file of [join(p.profile,'node_modules',DSH_HOST,'package.json'),join(p.copy,'package.json')]){
    try {
      const version=JSON.parse(readFileSync(file,'utf8')).version
      if(typeof version==='string'&&version)return version
    } catch {}
  }
  return null
}

/** Copy only the desktop profile's small control files; never node_modules or sessions. */
export function backupDshDesktopProfile(home:string,now=new Date()){
  const p=dshHostPaths(home),base=join(p.backups,now.toISOString().replace(/[:.]/g,'-'))
  let dir=base,sequence=0
  while(existsSync(dir))dir=base+'-'+ ++sequence
  mkdirSync(dir,{recursive:true})
  const files:{name:string,from:string,sha256:string}[]=[]
  for(const name of ['package.json','cordis.patch.yml','cordis.yml','pnpm-workspace.yaml','pnpm-lock.yaml']){
    const from=join(p.profile,name);if(!existsSync(from))continue
    const bytes=readFileSync(from),to=join(dir,name)
    writeFileSync(to,bytes);files.push({name,from,sha256:createHash('sha256').update(bytes).digest('hex')})
  }
  writeFileSync(join(dir,'manifest.json'),JSON.stringify({at:now.toISOString(),profile:p.profile,files,
    restore:'Close DSH, copy each backed-up file over the path in "from", then reopen DSH. If Pivoom is still listed as a dependency or bundle, remove only the pivoom-dsh-host entries from package.json before restoring when the manifest predates installation.'},null,2))
  return dir
}

/** A failed install leaves the profile as it was: files that changed since the backup are put back. */
function restoreDshDesktopProfile(dir:string){
  const {files}=JSON.parse(readFileSync(join(dir,'manifest.json'),'utf8')) as {files:{name:string,from:string}[]}
  for(const {name,from} of files){
    const before=readFileSync(join(dir,name))
    if(!existsSync(from)||!readFileSync(from).equals(before))writeFileSync(from,before)
  }
}

/** Derive the bundled Node/pnpm pair for the official launcher layout; tests can pass run directly. */
export function dshRuntimeTools(launcher:string,home:string){
  const runtime=join(dirname(launcher),'..','..'),base=join(runtime,'primary-runtime','dependencies')
  const node=join(base,'node','bin',process.platform==='win32'?'node.exe':'node')
  const pnpm=join(base,'pnpm','bin','pnpm.cjs')
  const bin=dshHostPaths(home).bin
  const env={...process.env}
  if(existsSync(node)&&existsSync(pnpm)&&process.platform==='win32'){
    mkdirSync(bin,{recursive:true})
    const shim=join(bin,'pnpm.cmd')
    writeFileSync(shim,`@\"${node}\" \"${pnpm}\" %*\r\n`)
    env.PATH=bin+';'+(env.PATH??env.Path??'')
  }
  return {...env,ELECTRON_RUN_AS_NODE:'1'}
}

async function command(o:DshHostOptions,args:string[]){
  const env=o.env??{...(o.node&&o.pnpm?{...process.env,PATH:`${dshHostPaths(o.home).bin};${process.env.PATH??''}`}:dshRuntimeTools(o.launcher,o.home))}
  if(o.node&&o.pnpm&&process.platform==='win32'&&!o.run){
    const bin=dshHostPaths(o.home).bin;mkdirSync(bin,{recursive:true});writeFileSync(join(bin,'pnpm.cmd'),`@\"${o.node}\" \"${o.pnpm}\" %*\r\n`)
  }
  // The profile that was backed up is the one that changes, whatever the launcher would take by itself.
  return (o.run??runDsh)(o.launcher,args,{...env,DSH_HOME:o.home})
}

export async function installDshHost(o:DshHostOptions):Promise<DshHostResult>{
  const p=dshHostPaths(o.home),source=o.source??bundledDshHost()
  if(!existsSync(join(source,'package.json'))||!existsSync(join(source,'index.js')))return {ok:false,reason:'source_missing'}
  const want=bundledDshHostVersion(source)
  if(!want)return {ok:false,reason:'source_missing'}
  if(!existsSync(join(p.profile,'package.json')))return {ok:false,reason:'profile_missing'}
  const backup=backupDshDesktopProfile(o.home,o.now?.())
  rmSync(p.copy,{recursive:true,force:true});mkdirSync(dirname(p.copy),{recursive:true});cpSync(source,p.copy,{recursive:true})
  const added=await command(o,['plugin','--profile','desktop','add',p.copy])
  const step=added.code!==0?'add':!dshHostInstalled(o.home)||dshHostInstalledVersion(o.home)!==want?'verify':null
  if(step){restoreDshDesktopProfile(backup);return {ok:false,reason:'install_failed',step}}
  return {ok:true,backup,changed:true}
}

export async function uninstallDshHost(o:DshHostOptions):Promise<DshHostResult>{
  const p=dshHostPaths(o.home)
  if(!existsSync(join(p.profile,'package.json')))return {ok:false,reason:'profile_missing'}
  const backup=backupDshDesktopProfile(o.home,o.now?.())
  if(!dshHostInstalled(o.home)){rmSync(p.copy,{recursive:true,force:true});return {ok:true,backup,changed:false}}
  const removed=await command(o,['plugin','--profile','desktop','remove',DSH_HOST])
  if(removed.code!==0)return {ok:false,reason:'uninstall_failed',step:'remove'}
  if(dshHostInstalled(o.home))return {ok:false,reason:'uninstall_failed',step:'verify'}
  rmSync(p.copy,{recursive:true,force:true})
  return {ok:true,backup,changed:true}
}
