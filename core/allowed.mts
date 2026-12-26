import { randomUUID } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { atomic, CoreError, now, record, validId } from './storage.mts'
import { localFile } from './permissions.mjs'
import type { AllowedItem } from '../shared/core.mts'

type Context={member_id:string; space_id:string; platform:string; cwd?:string}
type Tool={kind:string; locations?:{path:string}[]; rawInput?:unknown; cwd?:unknown; command?:unknown; url?:unknown; domain?:unknown}
type Operation={code:'here_files'|'here_command'|'here_domain';arg:string}
export type Grant=Omit<Context,'cwd'> & {folder:string; identity:string; operation:Operation}
const invalid=()=>new CoreError('invalid_input',400)

export function checkScope(scope:unknown,allow:unknown,available:boolean) {
  if(scope===undefined || scope==='once')return false
  if(scope!=='here'||allow!==true||!available)throw invalid()
  return true
}

function directory(path:unknown){
  if(typeof path!=='string'||!isAbsolute(path)||/[\p{Cc}\p{Cf}]/u.test(path))return null
  if(process.platform==='win32'&&/^[\\/]{2}/.test(path))return null
  try{
    const folder=realpathSync.native(path), info=statSync(folder,{bigint:true})
    return info.isDirectory()?{folder,identity:String(info.dev)+'/'+String(info.ino)}:null
  }catch{return null}
}

// Only literal program/subcommand pairs. Never interpret shell syntax or
// derive authority from a display title. Keep arguments out of the database.
function command(value:unknown){
  if(typeof value!=='string'||/[^a-zA-Z0-9._=+@, -]/.test(value))return null
  const [program,sub,...args]=value.trim().split(/ +/)
  if(!program||!sub||!/^[A-Za-z0-9][\w-]*(?:\.exe)?$/i.test(program)||!/^[a-zA-Z][\w-]*$/.test(sub))return null
  if(/^(?:cmd|powershell|pwsh|bash|sh|zsh|fish|dash|wsl|env|sudo|runas|start|call|exec|eval|rm|del|erase|rd|rmdir|move|mv|ren|rename|remove-item|move-item|rename-item|curl|wget|ssh|node|python\d*|ruby|perl|npx|xargs|find)(?:\.exe)?$/i.test(program) ||
     /^(?:rm|delete|move|mv|rename|remove|clean|uninstall|exec|eval|shell)$/i.test(sub))return null
  if(args.some(a=>a.includes('..')||/^(-C|--cwd|--directory|--work-tree|--git-dir|--output|--delete|--remove)(=|$)/.test(a)))return null
  return program+' '+sub
}

function domain(value:unknown,hostOnly:boolean){
  if(typeof value!=='string'||/[\s\\]/.test(value))return null
  if(hostOnly?!/^[a-zA-Z0-9.-]+$/.test(value):!/^https?:\/\/[^/]/i.test(value))return null
  try{
    const url=new URL(hostOnly?'https://'+value:value)
    const host=url.hostname
    if(url.username||url.password||!host.includes('.')||host.length>253||/^[\d.]+$/.test(host)||
       !host.split('.').every(s=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(s)))return null
    return host
  }catch{return null}
}

function operation(folder:string,tool:Tool):Operation|null{
  const raw=tool.rawInput
  if(raw!=null&&(typeof raw!=='object'||Array.isArray(raw)))return null
  const input=(raw??{}) as Record<string,unknown>
  for(const cwd of [tool.cwd,input.cwd])if(cwd!=null&&directory(cwd)?.folder!==folder)return null
  const paths=tool.locations??[]
  if(!Array.isArray(paths))return null
  const only=(keys:string[])=>Object.keys(input).every(k=>keys.includes(k))
  if(tool.kind!=='execute'&&tool.command!=null)return null
  if(!['fetch','network'].includes(tool.kind)&&(tool.domain!=null||tool.url!=null))return null
  if(['create','edit'].includes(tool.kind)){
    if(!paths.length||!paths.every(p=>localFile(folder,p?.path)))return null
    if(!only(['file_path','path','notebook_path','content','old_string','new_string','replace_all','cwd']))return null
    for(const key of ['file_path','path','notebook_path'])if(input[key]!=null&&!paths.some(p=>p.path===input[key]))return null
    return {code:'here_files',arg:folder}
  }
  if(paths.length)return null
  if(tool.kind==='execute'){
    if(!only(['command','cwd','description','timeout']))return null
    if(tool.command!=null&&input.command!=null&&tool.command!==input.command)return null
    const prefix=command(tool.command??input.command)
    if(prefix)return {code:'here_command',arg:prefix}
  }
  if(['network','fetch'].includes(tool.kind)){
    if(!only(['url','domain','host','prompt','cwd']))return null
    const urls=[tool.url,input.url].filter(u=>u!=null).map(u=>domain(u,false))
    const hosts=[tool.domain,input.domain,input.host].filter(h=>h!=null).map(h=>domain(h,true))
    const all=[...urls,...hosts]
    if(all[0]&&all.every(h=>h===all[0]))return {code:'here_domain',arg:all[0]}
  }
  return null
}

export function classify(context:Context,tool:Tool):Grant|null{
  const dir=directory(context.cwd)
  if(!dir)return null
  const op=operation(dir.folder,tool)
  if(!op)return null
  const {member_id,space_id,platform}=context
  return {member_id,space_id,platform,...dir,operation:op}
}

function parts(folder:string,op:Operation){
  return op.code==='here_files'?[op]:[op,{code:'here_folder',arg:folder}]
}
export function scopeFields(grant:Grant|null){
  return {can_allow_here:!!grant,here_parts:grant?parts(grant.folder,grant.operation):[]}
}

export class Allowed {
  db:DatabaseSync
  constructor(db:DatabaseSync){
    this.db=db
    db.exec('CREATE TABLE IF NOT EXISTS permission_allowed ('+
      'allowed_id TEXT PRIMARY KEY,member_id TEXT NOT NULL,space_id TEXT NOT NULL,platform TEXT NOT NULL,'+
      'folder TEXT NOT NULL,identity TEXT NOT NULL,code TEXT NOT NULL,arg TEXT NOT NULL,created_at TEXT NOT NULL,'+
      'UNIQUE(member_id,space_id,platform,folder,identity,code,arg)) STRICT')
  }

  match(g:Grant|null){
    if(!g)return
    return this.db.prepare('SELECT allowed_id FROM permission_allowed WHERE member_id=? AND space_id=? AND platform=? AND folder=? AND identity=? AND code=? AND arg=?')
      .get(g.member_id,g.space_id,g.platform,g.folder,g.identity,g.operation.code,g.operation.arg)?.allowed_id as string|undefined
  }
  save(g:Grant){
    this.db.prepare('INSERT OR IGNORE INTO permission_allowed VALUES(?,?,?,?,?,?,?,?,?)')
      .run(randomUUID(),g.member_id,g.space_id,g.platform,g.folder,g.identity,g.operation.code,g.operation.arg,now())
    return this.match(g)!
  }
  forget(member:string){
    this.db.prepare('DELETE FROM permission_allowed WHERE member_id=?').run(member)
  }
  enter(context:Context){
    if(!this.db.prepare('SELECT 1 FROM permission_allowed WHERE member_id=? AND space_id=?').get(context.member_id,context.space_id))return
    const dir=directory(context.cwd)
    this.db.prepare('DELETE FROM permission_allowed WHERE member_id=? AND space_id=? AND (platform<>? OR folder<>? OR identity<>?)')
      .run(context.member_id,context.space_id,context.platform,dir?.folder??'',dir?.identity??'')
  }
  listAllowed({member_id,space_id}:{member_id?:unknown;space_id?:unknown}={}){
    if(member_id!==undefined&&!validId(member_id)||space_id!==undefined&&!validId(space_id))throw invalid()
    const rows=this.db.prepare('SELECT * FROM permission_allowed WHERE (? IS NULL OR member_id=?) AND (? IS NULL OR space_id=?) ORDER BY created_at, rowid')
      .all(member_id??null,member_id??null,space_id??null,space_id??null)
    const items:AllowedItem[]=rows.map(r=>({
      allowed_id:String(r.allowed_id),member_id:String(r.member_id),space_id:String(r.space_id),
      folder:String(r.folder),parts:parts(String(r.folder),{code:r.code as Operation['code'],arg:String(r.arg)}),created_at:String(r.created_at),
    }))
    return {items}
  }
  revokeAllowed({allowed_id}:{allowed_id:unknown}){
    if(!validId(allowed_id))throw invalid()
    return atomic(this.db,()=>{
      const row=this.db.prepare('DELETE FROM permission_allowed WHERE allowed_id=? RETURNING space_id').get(allowed_id)
      if(!row)throw new CoreError('not_found',404)
      record(this.db,String(row.space_id),'permission.revoked',allowed_id)
      return {state:'revoked'}
    })
  }
}
