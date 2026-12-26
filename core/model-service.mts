// Model choices belong to Pivoom, never to a platform's global settings.
// A choice is (provider?, model, effort?) and applies only to the next turn of
// sessions Pivoom opens. Raw provider payloads are validated before use.
import fs from 'node:fs'
import path from 'node:path'
import type { MemberModelsView, ModelChoice, SelectableModel } from '../shared/core.mts'

export const MODEL_CACHE_MS = 5 * 60_000
const DESKTOP_CACHE_MS = 20_000
type Fields={[key:string]:unknown}
type Layer='member'|'room'
/** model null: the platform's own model, with only the effort chosen. */
type SavedChoice={platform:string;model:string|null;effort:string|null;provider:string|null}
type StoredChoice=SavedChoice&{source:'member'|'room'}
type Catalog={platform:string;models:SelectableModel[];observed_at:string|null;reason:string|null}
export interface CatalogView extends Catalog{cached:boolean}
export interface ParsedAcpOptions{models:Fields[];efforts:string[];current:string|null;effort:string|null}
export interface ModelServiceOptions{file?:string|null;discover?:((platform:string,options:{refresh:boolean;provider:string|null})=>Promise<unknown>)|null;now?:()=>number;ttl?:number}
/** Another place to read the same platform's models from, such as its desktop app. */
export interface CatalogSource{key:string;read:()=>Promise<unknown>}
export interface ChooseInput{layer:Layer;member_id:string;space_id?:string|null;platform:string;model:string|null;effort?:string|null;provider?:string|null;refresh?:boolean;from?:CatalogSource|null}
export interface ViewInput{member_id:string;space_id?:string|null;platform:string;refresh?:boolean;from?:CatalogSource|null}
const object=(v:unknown):Fields|null=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Fields:null
const clean=(v:unknown,max=160):string|null=>typeof v==='string'&&v.trim()?v.trim().slice(0,max):null
const copy=<T,>(v:T):T=>v==null?v:JSON.parse(JSON.stringify(v)) as T

/** DSH's command line names a model together with its provider, as a written-out pair; its desktop names them apart. */
export function dshModel(value:string|null):{provider:string|null;model:string|null}{
  if(value?.startsWith('['))try{const pair:unknown=JSON.parse(value);if(Array.isArray(pair)&&pair.length===2&&clean(pair[0])&&clean(pair[1]))return {provider:clean(pair[0]),model:clean(pair[1])}}catch{}
  return {provider:null,model:value}
}
const levels=['minimal','low','medium','high','xhigh','max']
/** Antigravity's list of models names every level as a model of its own: "gemini-x-high", "Gemini X (High)".
 * Its sessions take the two apart, by the same names this gives. */
export function splitAgyModel(id:string|null):{model:string|null;effort:string|null}{
  const cut=id?/^(.+)-([a-z]+)$/.exec(id):null
  return cut&&levels.includes(cut[2]!)?{model:cut[1]!,effort:cut[2]!}:{model:id,effort:null}
}
/** One row per model with its levels beside it. The level listed first is the one the platform puts forward. */
function groupAgyLevels(models:SelectableModel[]):SelectableModel[]{
  const grouped=new Map<string,SelectableModel>()
  for(const m of models){
    const {model,effort}=splitAgyModel(m.id),name=/^(.+) \(([^()]+)\)$/.exec(m.display_name)
    const level=effort&&!m.efforts.length&&name?.[2]?.toLowerCase()===effort?effort:null
    const id=level?model!:m.id,key=`${m.provider_id}\0${id}`,row=grouped.get(key)
    if(row&&level)row.efforts=levels.filter(l=>l===level||row.efforts.includes(l))
    else if(!row)grouped.set(key,level?{...m,id,model:id,display_name:name![1]!,efforts:[level],default_effort:level}:m)
    if(level&&m.is_default)Object.assign(grouped.get(key)!,{is_default:true,default_effort:level})
  }
  return [...grouped.values()]
}

/** Validate each platform's public catalog into stable, credential-free rows. */
export function normalizeCatalog(platform:string,raw:unknown):Catalog{
  const root=object(raw)
  const rows=Array.isArray(raw)?raw:Array.isArray(root?.models)?root.models:Array.isArray(root?.data)?root.data:[]
  const models:SelectableModel[]=[]
  for(const value of rows){
    const row=object(value);if(!row)continue
    if(platform==='codex'||platform==='claude'||platform==='agy'||platform==='dsh'){
      const id=(platform==='dsh'?(x:string|null)=>dshModel(x).model:(x:string|null)=>x)(clean(platform==='codex'?row.id??row.model:platform==='claude'?row.value??row.id??row.model:platform==='agy'?row.id??row.value??row.model:row.value??row.id))
      if(!id)continue
      const sourceProvider=platform==='codex'?row.provider??row.modelProvider??root?.provider??'openai'
        :platform==='claude'?row.provider??row.provider_id??root?.provider??'anthropic'
        :platform==='agy'?row.provider??row.provider_id??root?.provider??'antigravity'
        :row.provider??row.provider_id??root?.provider
      const provider=clean(sourceProvider);if(!provider)continue
      const rawEfforts=platform==='codex'?row.supportedReasoningEfforts??row.efforts:platform==='claude'?row.supportedEffortLevels??row.supported_effort_levels??row.efforts:row.efforts
      const efforts=(Array.isArray(rawEfforts)?rawEfforts:[]).map(e=>clean(platform==='codex'&&object(e)?object(e)?.reasoningEffort:e??(object(e)?object(e)?.id:null))).filter((v):v is string=>v!==null)
      const fast=platform==='claude'&&Boolean(row.supportsFastMode)
      models.push({id,model:clean(platform==='claude'?row.resolvedModel??row.resolved_model:row.model)??id,display_name:clean(row.displayName??row.display_name??row.name,120)??id,
        provider_id:provider,provider_name:clean(row.provider_name??row.providerName,120)??provider,efforts,
        default_effort:clean(row.defaultEffort??row.default_effort??(platform==='codex'?row.defaultReasoningEffort:null)),modes:platform==='claude'?(fast?['fast']:[]):Array.isArray(row.serviceTiers)?row.serviceTiers.map(t=>clean(object(t)?.id)).filter((v):v is string=>v!==null):[],
        supports_fast:fast,is_default:Boolean(row.isDefault??row.is_default??(platform==='claude'&&id==='default'))})
    }
  }
  const unique=[...new Map(models.map(m=>[`${m.provider_id}\0${m.id}`,m])).values()]
  return {platform,models:platform==='agy'?groupAgyLevels(unique):unique,observed_at:clean(root?.observed_at,64)??new Date().toISOString(),reason:clean(root?.reason)}
}

/** The level option: "thought_level" in the protocol, "reasoning_effort" on some platforms. */
const isEffortOption=(o:unknown):boolean=>['reasoning_effort','thought_level'].includes(String(object(o)?.id))||object(o)?.category==='thought_level'
export const effortOptionId=(options:unknown):string=>clean(object((Array.isArray(options)?options:[]).find(isEffortOption))?.id)??'reasoning_effort'

/** Parse ACP configOptions into opaque model values and reasoning choices. */
export function acpModelOptions(options:unknown):ParsedAcpOptions{
  const rows=Array.isArray(options)?options:[]
  const model=object(rows.find(o=>object(o)?.id==='model'))
  const reasoning=object(rows.find(isEffortOption))
  const models:Fields[]=[]
  const visit=(entries:unknown,provider:string|null,providerName:string|null):void=>{
    for(const value of Array.isArray(entries)?entries:[]){
      const row=object(value);if(!row)continue
      const nested=Array.isArray(row.options)?row.options:Array.isArray(row.models)?row.models:null
      if(nested){visit(nested,clean(row.group??row.provider??row.provider_id??row.id??row.name)??provider,clean(row.name??row.provider_name)??providerName);continue}
      const id=clean(row.value);if(!id)continue
      models.push({value:id,id,name:clean(row.name??row.label)??id,model:clean(row.model)??id,provider:clean(row.provider??row.group??row.provider_id)??provider,provider_name:clean(row.provider_name)??providerName??provider})
    }
  }
  visit(model?.options??model?.groups??model?.choices,null,null)
  const effortRows=Array.isArray(reasoning?.options)?reasoning.options:[]
  return {models,efforts:effortRows.map(o=>clean(typeof o==='string'?o:object(o)?.value)).filter((v):v is string=>v!==null),
    current:clean(model?.currentValue??model?.current_value),effort:clean(reasoning?.currentValue??reasoning?.current_value)}
}

export function parseAgyModels(text:unknown):{id:string;displayName:string}[]{
  return String(text??'').split(/\r?\n/).map(line=>{
    const match=/^([^\t]+)\t(.+)$/.exec(line.trim());return match?{id:match[1]!.trim(),displayName:match[2]!.trim()}:null
  }).filter((v):v is {id:string;displayName:string}=>v!==null)
}

export class ModelService{
  file:string|null;discover:ModelServiceOptions['discover'];now:()=>number;ttl:number
  cache=new Map<string,{at:number;value:Catalog}>();observations=new Map<string,NonNullable<MemberModelsView['actual']>>();places=new Map<string,string|null>();inflight=new Map<string,Promise<CatalogView>>()
  data:{version:1;members:Record<string,SavedChoice>;rooms:Record<string,SavedChoice>}
  constructor({file=null,discover=null,now=Date.now,ttl=MODEL_CACHE_MS}:ModelServiceOptions={}){
    this.file=file;this.discover=discover;this.now=now;this.ttl=ttl;this.data={version:1,members:{},rooms:{}}
    if(file){try{const saved:unknown=JSON.parse(fs.readFileSync(file,'utf8'));const obj=object(saved);if(obj?.version===1&&object(obj.members)&&object(obj.rooms))this.data={version:1,members:obj.members as Record<string,SavedChoice>,rooms:obj.rooms as Record<string,SavedChoice>}}catch{/* first run */}}
  }
  #save():void{if(!this.file)return;fs.mkdirSync(path.dirname(this.file),{recursive:true});const tmp=this.file+'.tmp';fs.writeFileSync(tmp,JSON.stringify(this.data),'utf8');fs.renameSync(tmp,this.file)}
  set(layer:Layer,{member_id,space_id=null,platform,model,effort=null,provider=null}:{member_id:string;space_id?:string|null;platform:string;model:string|null;effort?:string|null;provider?:string|null}):void{
    if(!clean(member_id)||!clean(platform))throw Error('invalid_input')
    const choice:SavedChoice|null=clean(model)||clean(effort)?{platform,model:clean(model),effort:clean(effort),provider:clean(model)?clean(provider):null}:null
    if(layer==='member'){if(choice)this.data.members[member_id]=choice;else delete this.data.members[member_id]}
    else{const key=`${space_id}\0${member_id}`;if(choice)this.data.rooms[key]=choice;else delete this.data.rooms[key]}
    this.#save()
  }
  effective(platform:string,member_id:string,space_id:string|null=null):ModelChoice{
    const member=this.data.members[member_id],room=space_id?this.data.rooms[`${space_id}\0${member_id}`]:undefined
    const own=(x:SavedChoice|undefined):SavedChoice|null=>x&&x.platform===platform?x:null
    const pick=own(room)??own(member)
    return pick?{...pick,source:own(room)?'room':'member'}:{platform,model:null,effort:null,provider:null,source:'platform'}
  }
  observe(platform:string,member_id:string,space_id:string|null,report:{model?:string|null;provider?:string|null;modelProvider?:string|null;effort?:string|null},where:string|null=null):void{
    const split=platform==='agy'&&!report.effort?splitAgyModel(clean(report.model)):{model:clean(report.model),effort:clean(report.effort)}
    const model=split.model,provider=clean(report.provider??report.modelProvider);if(!member_id||(!model&&!provider))return
    const at=new Date(this.now()).toISOString();this.observations.set(`${space_id??''}\0${member_id}`,{platform,model,provider,effort:split.effort,observed_at:at});this.places.set(`${space_id??''}\0${member_id}`,where)
  }
  reject({member_id,space_id=null}:{member_id:string;space_id?:string|null}):'member'|'room'|null{
    if(space_id&&this.data.rooms[`${space_id}\0${member_id}`]){delete this.data.rooms[`${space_id}\0${member_id}`];this.#save();return 'room'}
    if(this.data.members[member_id]){delete this.data.members[member_id];this.#save();return 'member'};return null
  }
  observeAcp(platform:string,options:unknown):void{
    // Antigravity's session names the levels of its current model only; its own list has them for each.
    if(platform==='agy'&&this.discover)return
    const parsed=acpModelOptions(options);if(!parsed.models.length)return
    const value=normalizeCatalog(platform,{models:parsed.models.map(m=>({...m,efforts:parsed.efforts})),observed_at:new Date(this.now()).toISOString()})
    if(value.models.length)this.cache.set(`${platform}\0`,{at:this.now(),value})
  }
  async catalog(platform:string,{refresh=false,provider=null,from=null}:{refresh?:boolean;provider?:string|null;from?:CatalogSource|null}={}):Promise<CatalogView>{
    const key=`${platform}\0${from?.key??provider??''}`,hit=this.cache.get(key)
    // What a desktop conversation uses is changed there too, so it is asked again soon.
    if(!refresh&&hit&&this.now()-hit.at<(from?Math.min(this.ttl,DESKTOP_CACHE_MS):this.ttl))return {...copy(hit.value),cached:true}
    const discover=from?.read??this.discover
    if(!discover)return {platform,models:[],observed_at:null,reason:'discovery_unavailable',cached:false}
    const running=this.inflight.get(key);if(running)return copy(await running)
    const job=(async():Promise<CatalogView>=>{try{const value=normalizeCatalog(platform,await discover(platform,{refresh,provider}));this.cache.set(key,{at:this.now(),value});return {...copy(value),cached:false}}
      catch(error:unknown){const code=object(error)?.code;const reason=typeof code==='string'&&/^[a-z][a-z0-9_]{1,40}$/.test(code)?code:'catalog_unavailable';if(hit)return {...copy(hit.value),reason,cached:true};return {platform,models:[],observed_at:null,reason,cached:false}}finally{this.inflight.delete(key)}})()
    this.inflight.set(key,job);return copy(await job)
  }
  async view({member_id,space_id=null,platform,refresh=false,from=null}:ViewInput):Promise<MemberModelsView>{
    const effective=this.effective(platform,member_id,space_id),base=await this.catalog(platform,{refresh,from})
    const rawMember=this.data.members[member_id],rawRoom=space_id?this.data.rooms[`${space_id}\0${member_id}`]:undefined
    const member:ModelChoice|null=rawMember&&rawMember.platform===platform?{...copy(rawMember),source:'member'}:null
    const room:ModelChoice|null=rawRoom&&rawRoom.platform===platform?{...copy(rawRoom),source:'room'}:null
    const seen=`${space_id??''}\0${member_id}`
    // What the command line used says nothing about the desktop conversation the member works in.
    const actual=from&&this.places.get(seen)!==from.key?null:this.observations.get(seen)??null
    return {member_id,space_id,platform,models:base.models,effective,member_default:member,room_override:room,actual:copy(actual),catalog_reason:base.reason,observed_at:base.observed_at,cached:base.cached}
  }
  async choose({layer,member_id,space_id=null,platform,model,effort=null,provider=null,refresh=false,from=null}:ChooseInput):Promise<MemberModelsView>{
    if(model!==null&&!clean(model))throw Object.assign(Error('invalid_model'),{code:'invalid_model'})
    if(model===null&&clean(effort)){
      // The platform's own model, thinking as hard as asked. Where it is not known which one that is, any that offers the level will do.
      const {models}=await this.catalog(platform,{refresh,from}),own=models.find(m=>m.is_default)
      if(models.length&&!(own?.efforts.length?[own]:models).some(m=>m.efforts.includes(effort!)))throw Object.assign(Error('effort_unavailable'),{code:'effort_unavailable'})
    }
    if(model!==null){const base=await this.catalog(platform,{refresh,from}),found=base.models.find(m=>m.id===model&&(!provider||m.provider_id===provider));if(!found)throw Object.assign(Error('model_unavailable'),{code:'model_unavailable'});if(effort&&found.efforts.length&&!found.efforts.includes(effort))throw Object.assign(Error('effort_unavailable'),{code:'effort_unavailable'});provider=found.provider_id;if(!effort)effort=found.default_effort??null}
    this.set(layer,{member_id,space_id,platform,model,effort,provider});return this.view({member_id,space_id,platform,from})
  }
}
