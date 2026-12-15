import { awakeTimeout } from './awake.mjs'
import { delimiter, dirname, isAbsolute, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mkdirSync, statSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { LocalRpc } from './local-rpc.mjs'
import { AcpClient } from './acp.mjs'
import { CoreError } from './storage.mjs'
import { askFirst } from './ask-first.mjs'

export const platformNames=new Map([['codex','Codex'],['agy','Antigravity'],['claude','Claude Code'],['dsh','DeepSeek Harness']])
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
export const supported=p=>p==='codex'||p==='agy'
const availableFile=p=>typeof p==='string' && isAbsolute(p) && statSync(p,{throwIfNoEntry:false})?.isFile()

class Catalog extends LocalRpc {
  receive({id}) {
    if (id!=null) this.send({id,error:{code:-32601,message:'Unsupported request'}})
  }
}

// Discovery and session creation have no prompt or approval capability.
// Only trusted init can supply an executable. Never resolve shell commands.
export class Platforms {
  clients=new Set()
  constructor(root,paths={},launch) { this.root=root; this.paths=paths; this.launch=launch }

  executable(platform) {
    if (!platformNames.has(platform)) return
    if (this.paths[platform]) return availableFile(this.paths[platform])?this.paths[platform]:undefined
    const name=platform+(process.platform==='win32'?'.exe':'')
    return (process.env.PATH??'').split(delimiter).filter(isAbsolute).map(dir=>join(dir,name)).find(availableFile)
  }

  async rpc(platform,config,work) {
    if (this.closed) throw new CoreError('draining')
    const codex=platform==='codex'
    const rpc=codex?new Catalog(config,{},['app-server','--listen','stdio://'],this.launch):new AcpClient(config,{},this.launch)
    this.clients.add(rpc)
    const timer=awakeTimeout(()=>void rpc.close(),20000)
    try {
      if (codex) {
        await rpc.request('initialize',{clientInfo:{name:'pivoom',title:'Pivoom',version:'0.4'},capabilities:{experimentalApi:true}})
        rpc.send({method:'initialized',params:{}})
      } else await rpc.initialize()
      return await work(rpc)
    } finally {
      timer()
      this.clients.delete(rpc)
      await rpc.close()
    }
  }

  async list(platform) {
    const executable=this.executable(platform)
    if (!executable || !supported(platform)) return {installed:!!executable,sessions:[]}
    const config={executable,cwd:this.root,domain:'cli'}
    try {
      const sessions=await this.rpc(platform,config,async rpc=>{
        const rows=[],seen=new Set()
        let cursor
        do {
          const codex=platform==='codex'
          const page=await rpc.request(codex?'thread/list':'session/list',{
            ...(codex?{limit:100,archived:false}:{}),...(cursor?{cursor}:{})})
          for (const t of codex?page.data:page.sessions) {
            rows.push(codex?{session_ref:t.id,cwd:nativePath(t.cwd),title:t.name??t.title,last_used:t.updatedAt*1000,
              created_at:t.createdAt*1000,busy:t.status?.type==='active',unavailable:t.status?.type==='systemError'}
              :{session_ref:t.sessionId,cwd:nativePath(t.cwd),title:t.title,last_used:t.updatedAt})
          }
          cursor=page.nextCursor
          if (!cursor || typeof cursor!=='string' || seen.has(cursor)) break
          seen.add(cursor)
        } while (!this.closed)
        return rows
      })
      return {installed:true,executable,sessions}
    } catch { return {installed:true,executable,sessions:[],problem:'discovery_failed'} }
  }

  async inspect({platform,session_ref:threadId,cwd}) {
    if (platform!=='codex') return 'unknown'
    const executable=this.executable(platform)
    if (!executable) return 'unknown'
    return this.rpc(platform,{executable,cwd:this.root},async rpc=>{
      const {thread}=await rpc.request('thread/read',{threadId,includeTurns:false})
      if (thread?.id!==threadId || thread.cwd!==cwd) return 'unknown'
      if (!['idle','notLoaded'].includes(thread.status?.type)) return 'busy'
      return (await rpc.request('thread/queue/list',{threadId})).data.length?'busy':'idle'
    })
  }

  async create(platform,executable) {
    if (!supported(platform)||!availableFile(executable)) throw new CoreError('platform_unavailable',409)
    const cwd=join(this.root,'sessions',randomUUID())
    mkdirSync(cwd,{recursive:true})
    this.guard({platform,cwd})
    return this.rpc(platform,{executable,cwd,domain:'cli'},async rpc=>{
      if (platform==='codex') {
        const {thread}=await rpc.request('thread/start',{cwd,sandbox:'read-only',approvalPolicy:'on-request',approvalsReviewer:'user'})
        // An unused thread only lives in this process. Naming it writes it to
        // disk, so the client that takes over can resume it without a turn.
        await rpc.request('thread/name/set',{threadId:thread.id,name:'枢间'})
        return {cwd,session_ref:thread.id}
      }
      const result=await rpc.request('session/new',{cwd,mcpServers:[]})
      return {cwd,session_ref:result.sessionId}
    })
  }

  // Renewed on every start, so a changed or missing guard never goes unnoticed.
  guard({platform,cwd}) {
    if (platform==='agy' && dirname(cwd)===join(this.root,'sessions')) askFirst(cwd)
  }

  async close() {
    this.closed=true
    await Promise.all([...this.clients].map(c=>c.close()))
  }
}
