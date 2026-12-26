// Pivoom's own meter. It records only token totals a platform explicitly
// reported for a completed turn; a context gauge, missing number or estimate
// never becomes billed usage. This is not a provider invoice.
import fs from 'node:fs'
import path from 'node:path'

type Bucket={tokens:number;calls:number;last_at:number}
type Stored={version:1;providers:Record<string,Record<string,Record<string,Bucket>>>}
export interface MeterReading{tokens:number;calls:number;source:'pivoom_local';first_day:string;last_day:string;observed_at:string|null;by_model:Record<string,number>;by_day:Record<string,number>}
export interface MeterRecord{provider:string;model:string;tokens:number;at?:number}
function empty():Stored{return {version:1,providers:{}}}
function valid(value:unknown):value is Stored{
  if(!value||typeof value!=='object'||Array.isArray(value))return false
  const v=value as Record<string,unknown>
  return v.version===1&&v.providers!==null&&typeof v.providers==='object'&&!Array.isArray(v.providers)
}

export class UsageMeter {
  file:string|null
  now:()=>number
  timeZone:string|undefined
  data:Stored=empty()
  constructor({file=null,now=Date.now,timeZone=undefined}:{file?:string|null;now?:()=>number;timeZone?:string}={}){this.file=file;this.now=now;this.timeZone=timeZone;this.#load()}
  #load(){if(!this.file)return;try{const value:unknown=JSON.parse(fs.readFileSync(this.file,'utf8'));if(valid(value))this.data=value}catch{/* first run */}}
  #save(){if(!this.file)return;fs.mkdirSync(path.dirname(this.file),{recursive:true});const tmp=this.file+'.tmp';fs.writeFileSync(tmp,JSON.stringify(this.data),'utf8');fs.renameSync(tmp,this.file)}
  day(at:number):string{return new Intl.DateTimeFormat('en-CA',{timeZone:this.timeZone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at))}
  record({provider,model,tokens,at=this.now()}:MeterRecord):boolean{
    if(typeof provider!=='string'||!/^[a-z0-9_-]{1,64}$/i.test(provider)||typeof model!=='string'||!model||model.length>200)return false
    if(!Number.isSafeInteger(tokens)||tokens<0)return false
    const day=this.day(at),p=this.data.providers[provider]??(this.data.providers[provider]={})
    const m=p[model]??(p[model]={}),b=m[day]??(m[day]={tokens:0,calls:0,last_at:at})
    if(!Number.isSafeInteger(b.tokens+tokens)||!Number.isSafeInteger(b.calls+1))return false
    b.tokens+=tokens;b.calls++;b.last_at=Math.max(Number(b.last_at)||0,at);m[day]=b;this.#save();return true
  }
  get(provider:string):MeterReading|null{
    const p=this.data.providers[provider];if(!p)return null
    let tokens=0,calls=0;const by_model:Record<string,number>={},by_day:Record<string,number>={};let first:string|null=null,last:string|null=null,lastAt:number|null=null
    for(const [model,days] of Object.entries(p))for(const [day,value] of Object.entries(days)){
      const b:unknown=value
      if(!b||typeof b!=='object'||Array.isArray(b))continue
      const raw=b as Record<string,unknown>,bt=raw.tokens,bc=raw.calls,ba=raw.last_at
      if(typeof bt!=='number'||!Number.isSafeInteger(bt)||typeof bc!=='number'||!Number.isSafeInteger(bc))continue
      tokens+=bt;calls+=bc;by_model[model]=(by_model[model]??0)+bt;by_day[day]=(by_day[day]??0)+bt
      if(typeof ba==='number'&&Number.isFinite(ba))lastAt=Math.max(lastAt??0,ba)
      if(first===null||day<first)first=day;if(last===null||day>last)last=day
    }
    return calls&&first!==null&&last!==null?{tokens,calls,source:'pivoom_local',first_day:first,last_day:last,observed_at:lastAt===null?null:new Date(lastAt).toISOString(),by_model,by_day}:null
  }
}
