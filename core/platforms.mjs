import { cliProvider, registerCli, platformNames } from './platform-registry.mts'
import { CodexClient } from './codex.mts'
import { awakeTimeout } from './awake.mjs'
import { basename, delimiter, dirname, isAbsolute, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { LocalRpc } from './local-rpc.mts'
import { AcpClient } from './acp.mts'
import { CoreError } from './storage.mts'
import { askFirst, canAskFirst, stopAskingFirst } from './ask-first.mjs'
import { checkFolder } from './project-folders.mts'
import './claude-cli.mts'
import './dsh-cli.mts'
import './claude-desktop.mts'
import './dsh-desktop.mts'
import './workbuddy.mts'

export { platformNames }
// Antigravity names a folder as a URL path (/D:/a%20b); the core keeps the folder as Windows writes it. Without
// this the same session reads as moved to another folder, and its member silently stops being sent anything.
export function nativePath(value,win=process.platform==='win32') {
  if (typeof value!=='string' || !value) return value
  try {
    if (/^file:\/\//i.test(value)) return normalize(fileURLToPath(value))
    if (win && /^\/[A-Za-z]:[\/\\]/.test(value)) return normalize(decodeURIComponent(value.slice(1)).replaceAll('/','\\'))
  } catch { return value }
  return value
}
export const supported=p=>!!cliProvider(p)
const availableFile=p=>typeof p==='string' && isAbsolute(p) && statSync(p,{throwIfNoEntry:false})?.isFile()

class Catalog extends LocalRpc {
  receive({id}) {
    if (id!=null) this.send({id,error:{code:-32601,message:'Unsupported request'}})
  }
}

// Only these built-ins use paginated local RPC. Other providers can use any protocol.
function catalogProvider(open,method,params,rows) {
  return async ctx=>open(ctx,async rpc=>{
    const sessions=[],seen=new Set()
    let cursor
    do {
      const page=await rpc.request(method,{...params,...(cursor?{cursor}:{})})
      for (const row of rows(page)) sessions.push(row)
      cursor=page.nextCursor
      if (!cursor || typeof cursor!=='string' || seen.has(cursor)) break
      seen.add(cursor)
    } while (!ctx.signal.aborted)
    return sessions
  })
}

async function rpc(ctx,client,initialize,work) {
  const close=()=>void client.close()
  ctx.signal.addEventListener('abort',close,{once:true})
  const timer=awakeTimeout(close,20000)
  try {
    await initialize(client)
    return await work(client)
  } finally {
    timer()
    ctx.signal.removeEventListener('abort',close)
    await client.close()
  }
}
const config=({executable,cwd})=>({executable,cwd,domain:'cli'})
const codexRpc=(ctx,work)=>rpc(ctx,new Catalog(config(ctx),{},['app-server','--listen','stdio://'],ctx.launch),async client=>{
  await client.request('initialize',{clientInfo:{name:'pivoom',title:'Pivoom',version:'0.4'},capabilities:{experimentalApi:true}})
  client.send({method:'initialized',params:{}})
},work)
const agyRpc=(ctx,work)=>rpc(ctx,new AcpClient(config(ctx),{},ctx.launch),client=>client.initialize(),work)

registerCli('codex',{
  verifyTier:true,select:true,exclusiveWriter:true,
  adapter:(binding,callbacks)=>new CodexClient(binding,callbacks),
  list:catalogProvider(codexRpc,'thread/list',{limit:100,archived:false},page=>page.data.map(t=>({
    session_ref:t.id,cwd:nativePath(t.cwd),title:t.name??t.title,last_used:t.updatedAt*1000,
    created_at:t.createdAt*1000,busy:t.status?.type==='active',unavailable:t.status?.type==='systemError',
  }))),
  inspect:(ctx,{session_ref:threadId,cwd})=>codexRpc(ctx,async rpc=>{
    const {thread}=await rpc.request('thread/read',{threadId,includeTurns:false})
    if (thread?.id!==threadId || thread.cwd!==cwd) return 'unknown'
    // notLoaded is local to this catalog process. The actual adapter still
    // has to acquire the native writer before this candidate is usable.
    if (!['idle','notLoaded'].includes(thread.status?.type)) return 'busy'
    return (await rpc.request('thread/queue/list',{threadId})).data.length?'busy':'idle'
  }),
  create:ctx=>codexRpc(ctx,async rpc=>{
    const {cwd}=ctx
    const {thread}=await rpc.request('thread/start',{cwd,sandbox:'read-only',approvalPolicy:'on-request',approvalsReviewer:'user'})
    // An unused thread only lives in this process. Naming it writes it to
    // disk, so the client that takes over can resume it without a turn.
    await rpc.request('thread/name/set',{threadId:thread.id,name:ctx.title??'枢间'})
    return {cwd,session_ref:thread.id}
  }),
})
registerCli('agy',{
  requireAskFirst:true,limits:['busy_check_unavailable','folder_writes_may_bypass_approval'],
  adapter:(binding,callbacks)=>new AcpClient(binding,callbacks),
  // Moved data leaves a few old session folders beside the old core-v2; they still need the user's first-run consent.
  guard(root,cwd){ const parent=dirname(cwd); if(parent===join(root,'sessions')||(basename(parent)==='sessions'&&basename(dirname(parent))==='core-v2')) askFirst(cwd) },
  project:{ready:canAskFirst,prepare:askFirst,release:stopAskingFirst},
  list:catalogProvider(agyRpc,'session/list',{},page=>page.sessions.map(t=>({
    session_ref:t.sessionId,cwd:nativePath(t.cwd),title:t.title,last_used:t.updatedAt,
  }))),
  create:ctx=>agyRpc(ctx,async rpc=>{
    const {cwd}=ctx
    const result=await rpc.request('session/new',{cwd,mcpServers:[]})
    return {cwd,session_ref:result.sessionId}
  }),
})

// Discovery and session creation have no prompt or approval capability.
// Only trusted init can supply an executable. Never resolve shell commands.
export class Platforms {
  clients=new Map()
  constructor(root,paths={},launch) { this.root=root; this.paths=paths; this.launch=launch }

  executable(platform) {
    if (!platformNames.has(platform)) return
    const provider=cliProvider(platform)
    if (provider?.executable) {
      const path=provider.executable(this.root,this.paths[platform])
      return availableFile(path)?path:undefined
    }
    if (this.paths[platform]) return availableFile(this.paths[platform])?this.paths[platform]:undefined
    const name=platform+(process.platform==='win32'?'.exe':'')
    return (process.env.PATH??'').split(delimiter).filter(isAbsolute).map(dir=>join(dir,name)).find(availableFile)
  }

  async run(executable,cwd,work) {
    if (this.closed) throw new CoreError('draining')
    const controller=new AbortController()
    const job=Promise.resolve().then(()=>{
      controller.signal.throwIfAborted()
      return work({root:this.root,executable,cwd,signal:controller.signal,launch:this.launch})
    })
    this.clients.set(controller,job)
    try { return await job } finally { this.clients.delete(controller) }
  }

  async list(platform) {
    const provider=cliProvider(platform), executable=this.executable(platform)
    if (!executable || !provider) return {installed:!!executable,sessions:[]}
    try {
      const sessions=await this.run(executable,this.root,ctx=>provider.list(ctx))
      return {installed:true,executable,sessions}
    } catch { return {installed:true,executable,sessions:[],problem:'discovery_failed'} }
  }

  async inspect(row) {
    const provider=cliProvider(row.platform)
    if (!provider?.inspect) return 'unknown'
    const executable=this.executable(row.platform)
    if (!executable) return 'unknown'
    return this.run(executable,this.root,ctx=>provider.inspect(ctx,row))
  }

  /** Without a project folder of the user's, a new session gets an empty one of its own. */
  async create(platform,executable,title,folder=null) {
    const provider=cliProvider(platform)
    if (!provider||!availableFile(executable)) throw new CoreError('platform_unavailable',409)
    const cwd=folder?checkFolder(folder,this.root):join(this.root,'sessions',randomUUID())
    if (folder) this.prepareProject({platform,cwd})
    else {
      mkdirSync(cwd,{recursive:true})
      this.guard({platform,cwd})
    }
    return this.run(executable,cwd,ctx=>provider.create({...ctx,title}))
  }

  guard({platform,cwd}) { cliProvider(platform)?.guard?.(this.root,cwd) }
  prepareProject({platform,cwd}) {
    const project=cliProvider(platform)?.project
    if (!project) return
    if (!project.ready(cwd)) throw new CoreError('folder_hooks_taken',409)
    project.prepare(cwd)
  }

  async close() {
    this.closed=true
    for(const controller of this.clients.keys()) controller.abort()
    await Promise.allSettled(this.clients.values())
  }
}
