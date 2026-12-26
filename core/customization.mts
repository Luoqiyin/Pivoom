import { words } from './language.mts'
import { atomic, CoreError, now, record, validId } from './storage.mts'
import { platformNames } from './platforms.mjs'
import { DEFAULT_SESSION_TITLE_TEMPLATE, validateTitleTemplate } from './session-title.mts'

type Def = { key:string; defaultValue:string; options?:string[]; layers:string[]; risky:string[]; summary:string }
type Scope = { def:Def; key:string; layer:string; platform:string; member:string; space:string }
type Context = { platform:string|null; member:string|null; space:string|null }

const ORDER: readonly string[] = ['global', 'platform', 'member', 'room']
const DEFS: Def[] = [
  { key:'memberNew', defaultValue:'allow', options:['allow','forbid'], layers:['member','room'], risky:[],
    summary:'setting.memberNew' },
  { key:'sessionKinds', defaultValue:'both', options:['both','cli','desktop'], layers:['platform','member'], risky:[],
    summary:'setting.sessionKinds' },
  { key:'userSessionAsk', defaultValue:'first', options:['first','always','never'], layers:['global','member'], risky:['never'],
    summary:'setting.userSessionAsk' },
  { key:'newSessionTitleTemplate', defaultValue:DEFAULT_SESSION_TITLE_TEMPLATE, layers:['global'], risky:[],
    summary:'setting.titleTemplate' },
  { key:'newDesktopPermission', defaultValue:'set', options:['set','leave'], layers:['global','member'], risky:[],
    summary:'setting.newDesktopPermission' },
  { key:'permissionDrift', defaultValue:'notify', options:['notify','silent','restore'], layers:['global'], risky:['restore'],
    summary:'setting.permissionDrift' },
]
const BY_KEY = new Map<string,Def>(DEFS.map(def => [def.key, def]))
const invalid = () => new CoreError('invalid_input', 400)
const conflict = () => new CoreError('revision_conflict', 409)

export class Customization {
  ledger:any
  db:any
  constructor(ledger:any) {
    this.ledger=ledger
    this.db=ledger.db
  }
  #default(def:Def):string {
    return def.key==='newSessionTitleTemplate' ? words(this.ledger.language).template : def.defaultValue
  }
  definitions():any[] {
    return DEFS.map(def => ({ key:def.key, defaultValue:this.#default(def), ...(def.options?{options:[...def.options]}:{}),
      layers:[...def.layers], risky:[...def.risky], summary:def.summary }))
  }
  #checkPlatform(value:unknown):string {
    if (typeof value!=='string' || !platformNames.has(value)) throw invalid()
    return value
  }
  #scope(input:any,_forWrite=false):Scope {
    const key=input?.key
    const def=typeof key==='string'?BY_KEY.get(key):undefined
    if (!def) throw invalid()
    const layer=input?.layer
    if (!def.layers.includes(layer)) throw invalid()
    let platform='',member='',space=''
    if (layer==='platform') platform=this.#checkPlatform(input.platform)
    if (layer==='member'||layer==='room') {
      if (!validId(input.member_id) || !this.db.prepare('SELECT 1 FROM members WHERE member_id=?').get(input.member_id)) throw invalid()
      member=input.member_id
    }
    if (layer==='room') {
      const row=validId(input.space_id)?this.db.prepare('SELECT kind FROM spaces WHERE space_id=?').get(input.space_id):null
      if (!row || row.kind!=='room') throw invalid()
      space=input.space_id
    }
    if (input.expected_revision!==undefined && (!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0)) throw invalid()
    return { def,key,layer,platform,member,space }
  }
  #validateValue(def:Def,value:unknown):string|null {
    if (def.key==='newSessionTitleTemplate') return validateTitleTemplate(value)
    if (typeof value!=='string'||!def.options!.includes(value)) throw invalid()
    return value
  }
  #view(row:any):any {
    if (!row) return null
    return { key:row.key, layer:row.scope_kind, platform:row.scope_platform||null, member_id:row.scope_member||null,
      space_id:row.scope_space||null, value:JSON.parse(row.value), revision:row.revision, updated_at:row.updated_at }
  }
  #row(key:string,layer:string,platform='',member='',space=''):any {
    return this.db.prepare(`SELECT * FROM customization_settings WHERE scope_kind=? AND scope_platform=? AND scope_member=? AND scope_space=? AND key=?`)
      .get(layer,platform,member,space,key)
  }
  write(input:any,{trusted=false}:{trusted?:boolean}={}):{override:any} {
    const scope=this.#scope(input,true)
    const value=this.#validateValue(scope.def,input.value)
    if (value===null) throw invalid()
    if (!trusted && scope.def.risky.includes(value)) throw new CoreError('forbidden',403)
    const stamp=now()
    const result=atomic(this.db,()=>{
      const current=this.#row(scope.key,scope.layer,scope.platform,scope.member,scope.space)
      if (input.expected_revision!==undefined && (current?.revision??0)!==input.expected_revision) throw conflict()
      const revision=(current?.revision??0)+1
      this.db.prepare(`INSERT INTO customization_settings
        (scope_kind,scope_platform,scope_member,scope_space,key,value,revision,updated_at,updated_by)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(scope_kind,scope_platform,scope_member,scope_space,key) DO UPDATE SET
        value=excluded.value,revision=excluded.revision,updated_at=excluded.updated_at,updated_by=excluded.updated_by`).run(
          scope.layer,scope.platform,scope.member,scope.space,scope.key,JSON.stringify(value),revision,stamp,trusted?'shell-main':'local-operator')
      record(this.db,'lobby','customization.set',scope.key,{layer:scope.layer,platform:scope.platform||null,member_id:scope.member||null,
        space_id:scope.space||null,revision,trusted})
      return this.#view(this.#row(scope.key,scope.layer,scope.platform,scope.member,scope.space))
    })
    return {override:result}
  }
  clear(input:any):any {
    const scope=this.#scope(input,false)
    const result=atomic(this.db,()=>{
      const current=this.#row(scope.key,scope.layer,scope.platform,scope.member,scope.space)
      if (input.expected_revision!==undefined && (current?.revision??0)!==input.expected_revision) throw conflict()
      if (current) {
        this.db.prepare('DELETE FROM customization_settings WHERE scope_kind=? AND scope_platform=? AND scope_member=? AND scope_space=? AND key=?')
          .run(scope.layer,scope.platform,scope.member,scope.space,scope.key)
        record(this.db,'lobby','customization.cleared',scope.key,{layer:scope.layer,platform:scope.platform||null,member_id:scope.member||null,
          space_id:scope.space||null,previous_revision:current.revision})
      }
      return { cleared:!!current,key:scope.key,layer:scope.layer,revision:current?.revision??0 }
    })
    return result
  }
  #context(input:any={}):Context {
    let platform:string|null=null,member:string|null=null,space:string|null=null
    if (input.platform!==undefined) platform=this.#checkPlatform(input.platform)
    if (input.member_id!==undefined) {
      if (!validId(input.member_id)||!this.db.prepare('SELECT 1 FROM members WHERE member_id=?').get(input.member_id)) throw invalid()
      member=input.member_id
    }
    if (input.space_id!==undefined) {
      if (!validId(input.space_id)||!this.db.prepare('SELECT 1 FROM spaces WHERE space_id=?').get(input.space_id)) throw invalid()
      space=input.space_id
    }
    if (platform===null && member) {
      try { platform=this.ledger.dispatch?.root(member)?.binding?.platform??this.ledger.connections?.dispatch?.root(member)?.binding?.platform??null } catch {}
    }
    return {platform,member,space}
  }
  #item(key:string,context:any):any {
    const def=BY_KEY.get(key)
    if (!def) throw invalid()
    let value=this.#default(def)
    let source='default',revision:number|null=null,updated_at:string|null=null
    const ctx=this.#context(context)
    const scopes=[['global','','',''],['platform',ctx.platform??'','',''],['member','',ctx.member??'',''],['room','',ctx.member??'',ctx.space??'']]
    for (const [layer,platform,member,space] of scopes) {
      if (!def.layers.includes(layer)) continue
      if ((layer==='platform'&&!ctx.platform)||((layer==='member'||layer==='room')&&!ctx.member)||(layer==='room'&&!ctx.space)) continue
      const row=this.#row(key,layer,platform,member,space)
      if (row) {
        value=JSON.parse(row.value); source=row.scope_kind; revision=row.revision; updated_at=row.updated_at
      }
    }
    return {key,value,defaultValue:this.#default(def),layer:source,revision,updated_at,overridden:source!=='default',
      context:{platform:ctx.platform,member_id:ctx.member,space_id:ctx.space}}
  }
  /** Effective value for product logic. Missing context naturally falls back to broader layers/defaults. */
  value(key:string,context:any={}):string {
    if (!BY_KEY.has(key)) throw invalid()
    return this.#item(key,context).value
  }
  /** Read one item: its effective value plus the layer/default it actually came from. */
  item(input:any):any {
    if (!input||typeof input!=='object'||Array.isArray(input)||!BY_KEY.has(input.key)) throw invalid()
    for (const name of Object.keys(input)) if (!['key','platform','member_id','space_id'].includes(name)) throw invalid()
    return this.#item(input.key,input)
  }
  /** Every stored override, optionally for one key. `total` is the number of separately customized places. */
  listOverrides(input:any={}):{overrides:any[];total:number} {
    if (!input||typeof input!=='object'||Array.isArray(input)) throw invalid()
    for (const name of Object.keys(input)) if (name!=='key') throw invalid()
    if (input.key!==undefined&&!BY_KEY.has(input.key)) throw invalid()
    const rows:any[]=input.key===undefined
      ?this.db.prepare('SELECT * FROM customization_settings ORDER BY scope_kind,key,scope_platform,scope_member,scope_space').all()
      :this.db.prepare('SELECT * FROM customization_settings WHERE key=? ORDER BY scope_kind,scope_platform,scope_member,scope_space').all(input.key)
    const overrides=rows.map((row:any)=>this.#view(row)).sort((a:any,b:any)=>ORDER.indexOf(a.layer)-ORDER.indexOf(b.layer)||a.key.localeCompare(b.key))
    return {overrides,total:overrides.length}
  }
  read(input:any={}):any {
    if (!input || typeof input!=='object'||Array.isArray(input)) throw invalid()
    for (const name of Object.keys(input)) if (!['platform','member_id','space_id'].includes(name)) throw invalid()
    const ctx=this.#context(input)
    const effective:Record<string,string>={},sources:Record<string,any>={}
    for (const def of DEFS) {
      const item=this.#item(def.key,input)
      effective[def.key]=item.value; sources[def.key]=item
    }
    const overrides:any[]=[]
    for (const [layer,platform,member,space] of [['global','','',''],['platform',ctx.platform??'','',''],['member','',ctx.member??'',''],['room','',ctx.member??'',ctx.space??'']]) {
      if ((layer==='platform'&&!ctx.platform)||((layer==='member'||layer==='room')&&!ctx.member)||(layer==='room'&&!ctx.space)) continue
      for (const row of this.db.prepare(`SELECT * FROM customization_settings WHERE scope_kind=? AND scope_platform=? AND scope_member=? AND scope_space=? ORDER BY key`)
        .all(layer,platform,member,space)) overrides.push(this.#view(row))
    }
    overrides.sort((a:any,b:any)=>ORDER.indexOf(a.layer)-ORDER.indexOf(b.layer)||a.key.localeCompare(b.key))
    return {context:{platform:ctx.platform,member_id:ctx.member,space_id:ctx.space},effective,sources,overrides,definitions:this.definitions()}
  }
}
