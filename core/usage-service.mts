// Usage follows the same member/room → model → provider → account choice as
// model selection. No platform subscription number is ever reused for a
// third-party provider, and stale numbers are never served across a switch.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { MemberModelsView, MemberUsageView, MoneyAmount, SelectableModel } from '../shared/core.mts'
import { readBuiltinUsage } from './usage-builtin.mts'
import { readDeepSeekUsage } from './usage-deepseek.mts'
import { readOpenRouterUsage } from './usage-openrouter.mts'
import { readOpenCodeUsage } from './usage-opencode.mts'
import { fields, type AccountReader, type BuiltinReader, type GetJson, type ReadQuota, type UsageReading } from './usage-readers.mts'
import type { UsageMeter } from './usage-meter.mts'
import type { CatalogSource } from './model-service.mts'

const BUILTIN:{[platform:string]:{id:string,name:string}} = { codex:{ id:'openai', name:'OpenAI' }, claude:{ id:'anthropic', name:'Anthropic' }, agy:{ id:'antigravity', name:'Antigravity' }, dsh:{ id:'dsh', name:'DeepSeek Harness' } }
const USAGE_TTL_MS = 30_000
type Stop=MemberUsageView['stop']
interface Models {
  view(input:{member_id:string;space_id?:string|null;platform:string;refresh?:boolean;from?:CatalogSource|null}):Promise<MemberModelsView>
}
interface Resolved {
  state:MemberModelsView; selected:MemberModelsView['effective']; actual:MemberModelsView['actual']; model:SelectableModel|null
  provider_id:string|null; provider_name:string; model_id:string|null; effort:string|null; source:MemberModelsView['effective']['source']
}
interface Route {id:string;name:string;kind:'unknown'|'builtin'|'openrouter'|'deepseek'|'opencode';reason?:string;platform?:string}
interface CacheEntry {at:number;value:UsageReading}
interface UsageConfig {
  models:Models;readQuota:ReadQuota;credentials?:Record<string,string|null|undefined>
  fetchImpl?:GetJson;now?:()=>number;ttl?:number;balanceLimits?:Record<string,MoneyAmount>;readers?:Record<string,AccountReader>;builtinReader?:BuiltinReader
  file?:string|null;providerEnv?:NodeJS.ProcessEnv;meter?:UsageMeter|null
}
interface UsageInput {member_id:string;space_id?:string|null;platform:string;refresh?:boolean;from?:CatalogSource|null}
const unknown = (reason:string):UsageReading => ({ kind:'unknown', reason, observed_at:null, source:null })
/** Only explicit opt-in exposes credentials already present in the environment. Nothing is read from disk. */
export function credentialsFromEnv(env:NodeJS.ProcessEnv = process.env, optedIn = false):Record<string,string|null> {
  if (!optedIn) return {}
  // Agent HUD 0.2's OpenCode provider reads the same opt-in environment key
  // and calls GET https://opencode.ai/inference/go/v1/usage. Never read token files.
  return { openrouter:env.OPENROUTER_API_KEY || null, deepseek:env.DEEPSEEK_API_KEY || null, opencode:env.OPENCODE_GO_API_KEY || env.OPENCODE_API_KEY || null }
}

/** A balance limit is applied only when the user configured one for this provider and currency. */
export function balanceStop(balance:MoneyAmount|null|undefined, limit:MoneyAmount|undefined):Stop {
  if (!balance || !limit || typeof limit.amount !== 'number' || balance.currency !== limit.currency) return null
  return { limited:balance.amount <= limit.amount, threshold:limit.amount, currency:limit.currency }
}

/** Antigravity pools usage by model family; never charge the Gemini pool to a Claude/GPT model. */
export function agyGroupFor(model:unknown):string|null {
  const id=String(model??'').toLowerCase()
  if (/^(?:claude|gpt|codex)-/.test(id)) return 'Claude and GPT'
  if (/^gemini-/.test(id)) return 'Gemini Models'
  return null
}

type KeyKind='openrouter'|'deepseek'|'opencode'
const KEYED:Record<KeyKind,string>={ openrouter:'OpenRouter', deepseek:'DeepSeek', opencode:'OpenCode' }
/** An account read with the user's own key. One a person added in the platform (DSH calls it custom-opencode1) is an
 * account of its own with a key of its own. Its address says nothing, as it may be a relay on this computer; its name does.
 * desktop/usage-keys.cts has the same rule, and a test holds the two together. */
export function keyedAccount(id:string):{id:string;name:string;kind:KeyKind}|null {
  const kind=(/^(?:custom-)?(opencode|deepseek|openrouter)(?:[-_]?(?:go|zen|official|api))?[-_]?\d{0,3}$/.exec(id)?.[1] ?? null) as KeyKind|null
  if(!kind)return null
  if([kind,'opencode-go','opencode-zen','deepseek-official','deepseek-api'].includes(id))return { id:kind,name:KEYED[kind],kind }
  return { id,name:`${KEYED[kind]} · ${id.replace(/^custom-/,'')}`,kind }
}

export class UsageService {
  models:Models; readQuota:UsageConfig['readQuota']; credentials:Record<string,string|null|undefined>; fetchImpl:GetJson
  now:()=>number; ttl:number; balanceLimits:Record<string,MoneyAmount>; cache=new Map<string,CacheEntry>()
  file:string|null; providerEnv:NodeJS.ProcessEnv; meter:UsageMeter|null
  last=new Map<string,{stop:Stop}>(); readers:Record<string,AccountReader>; builtinReader:BuiltinReader
  constructor({ models, readQuota, credentials = {}, fetchImpl = globalThis.fetch, now = Date.now, ttl = USAGE_TTL_MS, balanceLimits = {}, readers = {}, builtinReader = readBuiltinUsage, file = null, providerEnv = {}, meter = null }:UsageConfig) {
    this.models = models; this.readQuota = readQuota; this.credentials = credentials; this.fetchImpl = fetchImpl; this.now = now; this.ttl = ttl
    this.balanceLimits = { ...balanceLimits }; this.file = file; this.providerEnv = providerEnv; this.meter = meter
    this.readers = { deepseek:readDeepSeekUsage, openrouter:readOpenRouterUsage, opencode:readOpenCodeUsage, ...readers }
    this.builtinReader = builtinReader
    if (file) {
      try {
        const saved:unknown=JSON.parse(fs.readFileSync(file,'utf8'))
        for (const [provider,value] of Object.entries(fields(fields(saved)?.balance_limits) ?? {})) {
          const entry=fields(value)
          if (/^[a-z][a-z0-9_-]{1,30}$/.test(provider) && entry && typeof entry.amount==='number' && Number.isFinite(entry.amount) && entry.amount>=0 && typeof entry.currency==='string' && /^[A-Z]{3,8}$/.test(entry.currency))
            this.balanceLimits[provider]={amount:entry.amount,currency:entry.currency}
        }
      } catch { /* no saved limits */ }
    }
  }
  #saveLimits():void {
    if (!this.file) return
    fs.mkdirSync(path.dirname(this.file),{recursive:true})
    const tmp=this.file+'.tmp'
    fs.writeFileSync(tmp,JSON.stringify({version:1,balance_limits:this.balanceLimits}),'utf8')
    fs.renameSync(tmp,this.file)
  }
  limits():{balance_limits:Record<string,MoneyAmount>} { return { balance_limits: structuredClone(this.balanceLimits) } }
  /** User-set remaining-balance threshold. null clears it; no threshold means no automatic balance stop. */
  setBalanceLimit({provider,amount,currency}:{provider:string;amount:number|null;currency?:string}):{balance_limits:Record<string,MoneyAmount>} {
    if (typeof provider!=='string' || !/^[a-z][a-z0-9_-]{1,30}$/.test(provider) || !['openrouter','deepseek'].includes(provider)) throw Object.assign(Error('invalid_input'),{code:'invalid_input'})
    if (amount===null) { delete this.balanceLimits[provider]; this.#saveLimits(); this.#refreshStops(); return this.limits() }
    if (typeof amount!=='number' || !Number.isFinite(amount) || amount<0 || amount>1e12 || typeof currency!=='string' || !/^[A-Z]{3,8}$/.test(currency)) throw Object.assign(Error('invalid_input'),{code:'invalid_input'})
    this.balanceLimits[provider]={ amount:Math.round(amount*1e6)/1e6, currency }; this.#saveLimits(); this.#refreshStops(); return this.limits()
  }
  /** A flag computed under the old threshold must not keep a member stopped. */
  #refreshStops():void { this.last.clear() }
  /** A key the user put in for reading what is left, or null to take it back. Memory only: the shell keeps it, encrypted. */
  setKey(provider:unknown,key:unknown):boolean {
    if (typeof provider!=='string' || keyedAccount(provider)?.id!==provider || (key!==null && (typeof key!=='string' || !/^[\x21-\x7e]{8,512}$/.test(key)))) return false
    this.credentials={ ...this.credentials, [provider]:key }
    this.reset(); this.last.clear()
    return true
  }
  route(platform:string,provider:string|null):Route {
    const p = (provider ?? '').toLowerCase()
    // Its models are its own; how much is left is shown in its window alone.
    if (!p && platform==='workbuddy') return { id:'workbuddy', name:'WorkBuddy', kind:'unknown', reason:'provider_usage_unavailable' }
    if (!p) return { id:'unresolved', name:'Unknown', kind:'unknown', reason:'provider_unresolved' }
    const keyed = keyedAccount(p)
    if (keyed) return keyed
    if (p.startsWith('openrouter-')) return { id:'openrouter', name:'OpenRouter', kind:'openrouter' }
    if (platform==='claude' && p==='anthropic') {
      const e=this.providerEnv
      const thirdParty=Boolean(e.CLAUDE_CODE_USE_BEDROCK||e.CLAUDE_CODE_USE_VERTEX||e.ANTHROPIC_BASE_URL||e.ANTHROPIC_AUTH_TOKEN||e.ANTHROPIC_API_KEY)
      if (thirdParty) return { id:'claude-third-party', name:'Third-party Claude endpoint', kind:'unknown', reason:'provider_identity_unverified' }
    }
    const builtin = BUILTIN[platform]
    if (builtin && p === builtin.id.toLowerCase()) return { id:p, name:builtin.name, kind:'builtin', platform }
    return { id:p, name:provider ?? p, kind:'unknown', reason:'provider_usage_unavailable' }
  }
  async resolve({ member_id, space_id = null, platform, from = null }:UsageInput):Promise<Resolved> {
    const state = await this.models.view({ member_id, space_id, platform, from })
    const selected = state.effective, actual = state.actual
    let model:SelectableModel|null = selected.model ? state.models.find(m => m.id === selected.model && (!selected.provider || m.provider_id === selected.provider)) ?? null : null
    if (!model && actual?.model) model = state.models.find(m => (m.id === actual.model || m.model === actual.model) && (!actual.provider || m.provider_id === actual.provider)) ?? null
    if (!model && !selected.model && state.models.length) model = state.models.find(m => m.is_default) ?? state.models[0] ?? null
    const providerId = selected.provider ?? model?.provider_id ?? actual?.provider ?? null
    const providerName = model?.provider_name ?? providerId ?? 'Unknown'
    return { state, selected, actual, model, provider_id:providerId, provider_name:providerName, model_id:selected.model ?? actual?.model ?? model?.id ?? null,
      effort:selected.effort ?? actual?.effort ?? null, source:selected.source }
  }
  forget({ member_id, space_id = null }:{member_id:string;space_id?:string|null}):void { this.last.delete(`${space_id ?? ''}\0${member_id}`) }
  blocked({ member_id, space_id = null }:{member_id:string;space_id?:string|null}):boolean { return this.last.get(`${space_id ?? ''}\0${member_id}`)?.stop?.limited === true }
  async usage(input:UsageInput):Promise<MemberUsageView> {
    const out = await this.#usage(input)
    this.last.set(`${input.space_id ?? ''}\0${input.member_id}`, { stop:out.stop })
    return out
  }
  async #usage({ member_id, space_id = null, platform, refresh = false, from = null }:UsageInput):Promise<MemberUsageView> {
    const resolved = await this.resolve({ member_id, space_id, platform, from })
    const route = this.route(platform, resolved.provider_id)
    const now = this.now()
    const own = keyedAccount(route.id)?.name.includes(' · ') ? keyedAccount(route.id) : null
    const head = { member_id, space_id, platform, model:resolved.model_id, effort:resolved.effort, choice_source:resolved.source,
      // One that a person added has only the name given to it there.
      provider:{ id:route.id, name:route.kind==='unknown'&&route.name===resolved.provider_id?resolved.provider_name:
        own&&resolved.provider_name!==resolved.provider_id?`${KEYED[own.kind]} · ${resolved.provider_name}`:route.name }, account:{ display_name:null } }
    const metered=(missing:string|null=null):MemberUsageView|null=>{
      const local=this.meter?.get(route.id)
      return local?{...head,kind:'metered',reason:null,missing,observed_at:local.observed_at,source:'pivoom_local',
        metered:{tokens:local.tokens,calls:local.calls,source:'pivoom_local',first_day:local.first_day,last_day:local.last_day,by_model:local.by_model,by_day:local.by_day},stop:null,cached:false}:null
    }
    if (route.kind === 'unknown') return metered(route.reason??'provider_unknown') ?? { ...head, ...unknown(route.reason??'provider_unknown'), cached:false, stop:null }
    const credential = route.kind === 'builtin' ? null : (this.credentials[route.id] ?? null)
    if (route.kind !== 'builtin' && !credential) Object.assign(head,{key:'missing'})
    if (route.kind !== 'builtin' && !credential) return metered('credential_required') ?? { ...head, ...unknown('credential_required'), cached:false, stop:null }
    if (credential) Object.assign(head,{key:'set'})
    // Account identity never contains key material. A changed opt-in key is a different cache entry.
    const accountKey = credential ? createHash('sha256').update(credential).digest('hex').slice(0, 16) : 'builtin'
    const quotaGroup=platform==='agy'&&route.kind==='builtin' ? agyGroupFor(resolved.model?.model ?? resolved.model_id) : null
    const key = `${platform}\0${route.id}\0${quotaGroup??''}\0${accountKey}`
    const hit = this.cache.get(key)
    if (!refresh && hit && now - hit.at < this.ttl) {
      const out:MemberUsageView = { ...head, ...hit.value, cached:true, stop:null, reason:hit.value.reason??null }
      out.stop = out.kind === 'balance' ? balanceStop(out.balances?.[0],this.balanceLimits[route.id]) : null
      return out
    }
    let value:UsageReading
    try {
      if (route.kind === 'builtin') {
        if (platform === 'dsh') value = unknown('dsh_usage_unavailable')
        else if (platform==='agy' && !quotaGroup) value = unknown('provider_group_unresolved')
        else {
          value = await this.builtinReader({ platform:platform === 'agy' ? 'antigravity' : platform, readQuota:this.readQuota, agyGroup:quotaGroup ?? undefined, now:this.now })
        }
      } else {
        const reader = this.readers[route.kind]
        value = !reader ? unknown('provider_usage_unavailable') : await reader({ credential, fetchImpl:this.fetchImpl, now:this.now })
      }
    } catch { value = unknown('provider_unavailable') }
    this.cache.set(key, { at:now, value })
    const out:MemberUsageView = { ...head, ...value, cached:false, stop:null, reason:value.reason??null }
    if (out.kind === 'balance') out.stop = balanceStop(out.balances?.[0],this.balanceLimits[route.id])
    if(out.kind==='unknown'){
      const local=metered(out.reason)
      if(local){
        this.cache.set(key,{at:now,value:{kind:'metered',reason:null,missing:out.reason,observed_at:local.observed_at,source:'pivoom_local',metered:local.metered}})
        return local
      }
    }
    return out
  }
  reset():void { this.cache.clear() }
}
