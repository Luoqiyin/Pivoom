import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ModelService, normalizeCatalog, acpModelOptions, effortOptionId, parseAgyModels } from './model-service.mts'
import { UsageService, balanceStop, credentialsFromEnv } from './usage-service.mts'
import { readDeepSeekUsage } from './usage-deepseek.mts'
import { readOpenRouterUsage } from './usage-openrouter.mts'
import { readOpenCodeUsage, windowsFromOpenCode } from './usage-opencode.mts'
import { UsageMeter } from './usage-meter.mts'
import { acpTotalTokens } from './acp.mts'
import { openHost } from './host.mts'
import { choiceFor, setModelRuntime } from './model-runtime.mts'

const codexRaw = { models:[
  { id:'gpt-a', model:'gpt-a', displayName:'GPT A', isDefault:true, defaultReasoningEffort:'medium', supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}], provider:'openai', provider_name:'OpenAI' },
  { id:'acme-large', model:'acme-large', displayName:'Acme Large', defaultReasoningEffort:'deep', supportedReasoningEfforts:[{reasoningEffort:'deep'},{reasoningEffort:'quick'}], provider:'acme', provider_name:'Acme API' },
] }
const claudeRaw = { models:[
  { value:'default', resolvedModel:'claude-opus-test', displayName:'Default (recommended)', isDefault:true, supportsEffort:true, supportedEffortLevels:['low','high','max'] },
  { value:'sonnet', resolvedModel:'claude-sonnet-test', displayName:'Sonnet Test', supportsFastMode:true, supportedEffortLevels:['low','high'] },
] }
const dshOptions = [
  { id:'model', currentValue:'opaque-openrouter-model', options:[
    { group:'openrouter', name:'OpenRouter', options:[{ value:'opaque-openrouter-model', name:'Third Party Large' }] },
    { group:'deepseek', name:'DeepSeek', options:[{ value:'opaque-deepseek-model', name:'DeepSeek Official' }] },
  ] },
  { id:'reasoning_effort', currentValue:'high', options:[{ value:'', name:'Provider default' },{ value:'low', name:'Low' },{ value:'high', name:'High' }] },
]

test('four public catalog shapes normalise without a hard-coded model list; third-party providers stay distinct', () => {
  const codex=normalizeCatalog('codex',codexRaw)
  assert.deepEqual(codex.models.map(m=>[m.id,m.provider_id,m.provider_name]),[['gpt-a','openai','OpenAI'],['acme-large','acme','Acme API']])
  assert.deepEqual(codex.models[1].efforts,['deep','quick'])
  const claude=normalizeCatalog('claude',claudeRaw)
  assert.equal(claude.models[0].model,'claude-opus-test')
  assert.deepEqual(claude.models[0].efforts,['low','high','max'])
  assert.equal(claude.models[1].supports_fast,true)
  assert.deepEqual(claude.models[1].modes,['fast'])
  assert.deepEqual(parseAgyModels('vendor-one\tVendor One\nvendor-two-high\tVendor Two High\n'),[{id:'vendor-one',displayName:'Vendor One'},{id:'vendor-two-high',displayName:'Vendor Two High'}])
  const options=acpModelOptions(dshOptions)
  assert.equal(options.current,'opaque-openrouter-model')
  assert.deepEqual(options.efforts,['low','high'])
  const dsh=normalizeCatalog('dsh',{models:options.models.map(m=>({...m,efforts:options.efforts}))})
  assert.deepEqual(dsh.models.map(m=>[m.id,m.display_name,m.provider_id,m.provider_name]),[
    ['opaque-openrouter-model','Third Party Large','openrouter','OpenRouter'],['opaque-deepseek-model','DeepSeek Official','deepseek','DeepSeek']])
})

test('member default → room override → platform default; invalid model or effort refuses without changing the previous choice', async () => {
  const dir=mkdtempSync(join(tmpdir(),'models-layers-')); const file=join(dir,'models.json')
  let calls=0
  const discover=async()=>{calls++;return codexRaw}
  const models=new ModelService({file,discover,now:()=>1000})
  assert.equal(models.effective('codex','m1','room-1').source,'platform')
  const def=await models.choose({layer:'member',member_id:'m1',platform:'codex',model:'acme-large'})
  assert.equal(def.effective.provider,'acme'); assert.equal(def.effective.effort,'deep'); assert.equal(def.effective.source,'member')
  const room=await models.choose({layer:'room',member_id:'m1',space_id:'room-1',platform:'codex',model:'gpt-a',effort:'high'})
  assert.deepEqual([room.effective.model,room.effective.effort,room.effective.source],['gpt-a','high','room'])
  assert.equal((await models.view({member_id:'m1',space_id:'room-2',platform:'codex'})).effective.model,'acme-large')
  await assert.rejects(models.choose({layer:'room',member_id:'m1',space_id:'room-1',platform:'codex',model:'gone'}),(e:unknown)=>(e as {code?:string}).code==='model_unavailable')
  await assert.rejects(models.choose({layer:'room',member_id:'m1',space_id:'room-1',platform:'codex',model:'gpt-a',effort:'ultra'}),(e:unknown)=>(e as {code?:string}).code==='effort_unavailable')
  assert.equal(models.effective('codex','m1','room-1').model,'gpt-a')
  // One provider being chosen now must not hide the others from the next choice.
  assert.deepEqual((await models.view({member_id:'m1',space_id:'room-2',platform:'codex'})).models.map(m=>m.provider_id),['openai','acme'])
  const cleared=await models.choose({layer:'room',member_id:'m1',space_id:'room-1',platform:'codex',model:null})
  assert.equal(cleared.effective.model,'acme-large'); assert.equal(cleared.effective.source,'member')
  // If the platform later refuses a cached choice, its layer is withdrawn for the next turn instead of pretending it applied.
  await models.choose({layer:'room',member_id:'m1',space_id:'room-1',platform:'codex',model:'gpt-a'})
  assert.equal(models.reject({member_id:'m1',space_id:'room-1'}),'room'); assert.equal(models.effective('codex','m1','room-1').source,'member')
  assert.equal(models.reject({member_id:'m1',space_id:'room-1'}),'member'); assert.equal(models.effective('codex','m1','room-1').source,'platform')
  await models.choose({layer:'member',member_id:'m1',platform:'codex',model:'acme-large'})
  // Persistence is Pivoom's own file; a restarted core sees the same layers.
  calls=0
  const again=new ModelService({file,discover}); assert.equal(again.effective('codex','m1',null).model,'acme-large')
  assert.equal((await again.view({member_id:'m1',platform:'codex'})).cached,false)
  await again.view({member_id:'m1',platform:'codex'}); assert.equal(calls,1)
  assert.equal((await again.view({member_id:'m1',platform:'codex',refresh:true})).cached,false); assert.equal(calls,2)
  const failed=new ModelService({discover:async()=>{throw Object.assign(Error('x'),{code:'timeout'})}})
  const no=await failed.view({member_id:'m1',platform:'claude'}); assert.deepEqual([no.models.length,no.catalog_reason,no.effective.source],[0,'timeout','platform'])
  rmSync(dir,{recursive:true,force:true})
})

test('observed usage is evidence only; actual model/provider can fill the platform-default display but never becomes a saved choice', () => {
  const m=new ModelService({now:()=>123})
  m.observe('claude','m','r',{model:'claude-sonnet-test'}); m.observe('codex','m',null,{model:'acme-large',provider:'acme',effort:'quick'})
  assert.equal(m.observations.get('r\u0000m')?.model,'claude-sonnet-test')
  assert.equal(m.observations.get('\u0000m')?.provider,'acme')
  assert.equal(m.effective('codex','m',null).model,null)
  m.observeAcp('dsh',dshOptions)
  assert.equal(m.cache.get('dsh\u0000')?.value.models.length,2)
})

test('usage routing follows selected provider/account: builtin subscription or third-party balance, never cross-contaminated; shared account read once', async () => {
  const discover=async (platform: any)=>platform==='agy'?{models:[
    {id:'gemini-native',displayName:'Native',provider:'antigravity',provider_name:'Antigravity',efforts:['low']},
    {id:'or-model',displayName:'OR Model',provider:'openrouter',provider_name:'OpenRouter'},
    {id:'ds-model',displayName:'DS Model',provider:'deepseek',provider_name:'DeepSeek'},
    {id:'oc-model',displayName:'OC Model',provider:'opencode',provider_name:'OpenCode'},
    {id:'other-model',displayName:'Other',provider:'mystery',provider_name:'Mystery API'},
  ]}:claudeRaw
  const models=new ModelService({discover})
  const quotaCalls: any=[]; const httpCalls: any=[]
  const fakeFetch: typeof fetch=async(url: any,init: any)=>{httpCalls.push({url,headers:init.headers});return ({ok:true,json:async()=>url.includes('credits')?{data:{total_credits:12,total_usage:4.5}}:{balance_infos:[{currency:'CNY',total_balance:'7.25'}]}}) as unknown as Response}
  let groupSeen
  const usage=new UsageService({models,readQuota:async(p: any,o: any)=>{quotaCalls.push(p);groupSeen=o?.agyGroup;return p==='antigravity'?[{platform:'antigravity',window:'fiveHours',used_percent:21,resets_at:null,observed_at:'2026-12-21T12:00:00.000Z',reason:null}]:[{platform:p,window:null,used_percent:null,resets_at:null,observed_at:null,reason:'not_observed'}]},credentials:{openrouter:'secret-or',deepseek:'secret-ds',opencode:'secret-oc'},fetchImpl:fakeFetch,now:()=>1000})
  await models.choose({layer:'member',member_id:'a',platform:'agy',model:'gemini-native'})
  let u=await usage.usage({member_id:'a',platform:'agy'})
  assert.ok(Array.isArray(u.windows) && u.windows.length,JSON.stringify(u))
  assert.deepEqual([u.kind,u.provider.id,u.source,u.windows[0].used_percent],[ 'windows','antigravity','platform_subscription',21]); assert.deepEqual(quotaCalls,['antigravity']); assert.equal(groupSeen,'Gemini Models'); assert.equal(httpCalls.length,0)
  await models.choose({layer:'member',member_id:'a',platform:'agy',model:'or-model'})
  await models.choose({layer:'member',member_id:'b',platform:'agy',model:'or-model'})
  const orA=await usage.usage({member_id:'a',platform:'agy'}); const orB=await usage.usage({member_id:'b',platform:'agy'})
  assert.equal(orA.kind,'balance'); assert.deepEqual(orA.balances,[{amount:7.5,currency:'USD'}]); assert.equal(orA.source,'provider_api'); assert.equal(orA.stop,null)
  assert.equal(orA.cached,false); assert.equal(orB.cached,true); assert.equal(httpCalls.length,1); assert.equal(quotaCalls.length,1)
  assert.ok(!JSON.stringify(orA).includes('secret-or')); assert.equal(httpCalls[0].url,'https://openrouter.ai/api/v1/credits')
  await models.choose({layer:'member',member_id:'a',platform:'agy',model:'ds-model'})
  const ds=await usage.usage({member_id:'a',platform:'agy'}); assert.equal(ds.kind,'balance'); assert.deepEqual(ds.balances,[{amount:7.25,currency:'CNY'}]); assert.match(httpCalls.at(-1).url,/api\.deepseek\.com/); assert.equal(ds.stop,null)
  await models.choose({layer:'member',member_id:'a',platform:'agy',model:'oc-model'})
  const oc=await usage.usage({member_id:'a',platform:'agy'}); assert.equal(oc.kind,'unknown'); assert.equal(oc.reason,'provider_shape_unknown'); assert.equal(quotaCalls.length,1)
  await models.choose({layer:'member',member_id:'a',platform:'agy',model:'other-model'})
  const other=await usage.usage({member_id:'a',platform:'agy'}); assert.equal(other.kind,'unknown'); assert.equal(other.reason,'provider_usage_unavailable'); assert.equal((other as unknown as {used_percent?:number}).used_percent,undefined); assert.equal(quotaCalls.length,1)
  // No opt-in credentials: provider APIs are never contacted and no platform number is substituted.
  const off=new UsageService({models,readQuota:async()=>{throw Error('must not read builtin')},now:()=>1000})
  await models.choose({layer:'member',member_id:'a',platform:'agy',model:'or-model'})
  const none=await off.usage({member_id:'a',platform:'agy'}); assert.equal(none.kind,'unknown'); assert.equal(none.reason,'credential_required'); assert.equal(none.observed_at,null)
  // A balance threshold can stop only that balance-backed choice; after switching to a window/unknown provider the old stop is cleared.
  const limited=new UsageService({models,readQuota:async()=>[{platform:'antigravity',window:'week',used_percent:1,resets_at:null,observed_at:'2026-12-21T12:00:00Z',reason:null}],credentials:{openrouter:'secret-or'},fetchImpl:fakeFetch,now:()=>1000,balanceLimits:{openrouter:{amount:7.5,currency:'USD'}}})
  const capped=await limited.usage({member_id:'a',platform:'agy'}); assert.equal(capped.stop?.limited,true); assert.equal(limited.blocked({member_id:'a'}),true)
  await models.choose({layer:'member',member_id:'a',platform:'agy',model:'gemini-native'}); limited.forget({member_id:'a'})
  const native=await limited.usage({member_id:'a',platform:'agy'}); assert.equal(native.stop,null); assert.equal(limited.blocked({member_id:'a'}),false)
  assert.deepEqual(credentialsFromEnv({OPENROUTER_API_KEY:'x'},false),{})
  assert.equal(credentialsFromEnv({OPENROUTER_API_KEY:'x'},true).openrouter,'x')
  assert.equal(credentialsFromEnv({OPENCODE_GO_API_KEY:'go-x'},true).opencode,'go-x')
  assert.deepEqual(credentialsFromEnv({OPENCODE_GO_API_KEY:'go-x'},false),{})
})

test('provider payload readers: exact endpoints/auth, currency not converted, unknown shapes not zero', async () => {
  let seen: {u?:string;h?:unknown}|undefined
  const ds=await readDeepSeekUsage({credential:'k-ds',now:()=>5000,fetchImpl:(async(u: any,i: any)=>{seen={u,h:i.headers.Authorization};return {ok:true,json:async()=>({balance_infos:[{currency:'CNY',total_balance:'3.50'},{currency:'USD',total_balance:'0.10'}]})}}) as unknown as typeof fetch})
  assert.deepEqual([seen?.u,seen?.h,ds.kind,ds.balances?.length],['https://api.deepseek.com/user/balance','Bearer k-ds','balance',2])
  const or=await readOpenRouterUsage({credential:'k-or',now:()=>5000,fetchImpl:(async(u: any)=>{seen={u};return {ok:true,json:async()=>({data:{total_credits:5,total_usage:1.25}})}}) as unknown as typeof fetch})
  assert.equal(seen?.u,'https://openrouter.ai/api/v1/credits'); assert.deepEqual(or.balances,[{amount:3.75,currency:'USD'}])
  const shape=await readOpenRouterUsage({credential:'k',fetchImpl:async()=>({ok:true,json:async()=>({oops:true})})}); assert.deepEqual([shape.kind,shape.reason],['unknown','provider_shape_unknown'])
  const denied=await readDeepSeekUsage({credential:'k',fetchImpl:async()=>({ok:false,status:401})}); assert.equal(denied.reason,'credential_rejected')
  const hidden=await readOpenRouterUsage({credential:'secret-key',fetchImpl:async()=>{throw Error('network secret-key')}}); assert.equal(hidden.reason,'provider_unavailable'); assert.ok(!JSON.stringify(hidden).includes('secret-key'))
  const windows=windowsFromOpenCode({five_hour:{usedPercent:12.5,resetsAt:'2026-12-21T18:00:00Z'},weekly:{remainingPercent:70},monthly:{remaining:20,limit:100}})
  assert.deepEqual(windows.map(w=>[w.window,w.used_percent]),[['fiveHours',12.5],['week',30],['month',80]])
  const oc=await readOpenCodeUsage({credential:'k-oc',now:()=>5000,fetchImpl:(async()=>({ok:true,json:async()=>({data:{fiveHours:{usedPercent:25,resetsAt:1700000000}}})})) as unknown as typeof fetch})
  assert.equal(oc.kind,'windows'); assert.equal(oc.windows?.[0].window,'fiveHours'); assert.equal(oc.windows?.[0].used_percent,25)
  assert.deepEqual(balanceStop({amount:2,currency:'USD'},{amount:2,currency:'USD'}),{limited:true,threshold:2,currency:'USD'})
  assert.equal(balanceStop({amount:2,currency:'CNY'},{amount:5,currency:'USD'}),null); assert.equal(balanceStop({amount:2,currency:'USD'},undefined),null)
})

test('member model API over HTTP: list, set room/member layers, clear, unavailable error, usage switches without stale provider numbers', async t=>{
  const root=mkdtempSync(join(tmpdir(),'models-http-'))
  const binding={member_id:'member',display_name:'Fixture',platform:'agy',domain:'cli',session_ref:'fake',purpose:'chat',exclusive:true,space_id:'lobby',binding_rev:1,policy_rev:1,expires_at:new Date(Date.now()+600000).toISOString(),cwd:root,executable:join(root,'fake')}
  const factory=()=>({imageSupport:false,async load(){},async prompt(){return {stopReason:'end_turn'}},async close(){}})
  const models=new ModelService({discover:async()=>({models:[
    {id:'gemini-native',displayName:'Native',provider:'antigravity',provider_name:'Antigravity',efforts:['low','high'],defaultEffort:'low'},
    {id:'third-party',displayName:'Third Party',provider:'openrouter',provider_name:'OpenRouter',efforts:['max']},
  ]})})
  let quotaCalls=0
  const usage=new UsageService({models,file:join(root,'usage-limits.json'),readQuota:async()=>{quotaCalls++;return [{platform:'antigravity',window:'week',used_percent:33,resets_at:null,observed_at:'2026-12-21T12:00:00Z',reason:null}]},now:()=>1000})
  const host=await openHost({data_dir:root,bindings:[binding]},{factory,modelService:models,usageService:usage,timing:{quiet:5,limit:15}})
  t.after(async()=>{await host.close();rmSync(root,{recursive:true,force:true,maxRetries:4})})
  const k=host.keys
  const call=async(path: any,body: any=undefined):Promise<{status:number;body:any}>=>{const res=await fetch('http://127.0.0.1:'+k.port+'/api/v2'+path,{method:body===undefined?'GET':'POST',body:body===undefined?undefined:JSON.stringify(body),headers:{authorization:'Bearer '+(body===undefined?k.read_token:k.write_token),'x-pivoom-instance':k.instance_id,'content-type':'application/json'}});return {status:res.status,body:await res.json() as any}}
  let r=await call('/members/member/models'); assert.equal(r.status,200); assert.equal(r.body.models.length,2); assert.equal(r.body.effective.source,'platform')
  r=await call('/members/member/models',{model:'gemini-native',effort:'high'}); assert.equal(r.status,200); assert.deepEqual([r.body.effective.model,r.body.effective.effort,r.body.effective.source],['gemini-native','high','member'])
  r=await call('/members/member/models',{model:'third-party',space_id:'lobby'}); assert.equal(r.status,200); assert.deepEqual([r.body.effective.provider,r.body.effective.source],['openrouter','room']); assert.equal(r.body.member_default.provider,'antigravity'); assert.equal(r.body.room_override.provider,'openrouter')
  r=await call('/members/member/models',{model:'removed-model',space_id:'lobby'}); assert.equal(r.status,409); assert.equal(r.body.error,'model_unavailable')
  assert.equal((await call('/members/member/models?space_id=lobby')).body.effective.model,'third-party')
  await new Promise(resolve=>setTimeout(resolve,30)); const readsBeforeThirdParty=quotaCalls
  r=await call('/members/member/usage?space_id=lobby'); assert.equal(r.status,200); assert.equal(r.body.kind,'unknown'); assert.equal(r.body.reason,'credential_required'); assert.equal(r.body.provider.id,'openrouter'); assert.equal(quotaCalls,readsBeforeThirdParty)
  r=await call('/members/member/models',{model:null,space_id:'lobby'}); assert.equal(r.body.effective.model,'gemini-native'); assert.equal(r.body.effective.source,'member')
  r=await call('/members/member/usage?space_id=lobby'); assert.equal(r.body.kind,'windows'); assert.equal(r.body.windows[0].used_percent,33); assert.equal(r.body.provider.id,'antigravity'); assert.ok(quotaCalls>=1)
  r=await call('/members/member/models',{model:null}); assert.equal(r.body.effective.source,'platform'); assert.equal(r.body.member_default,null)
  r=await call('/members/member/usage'); assert.equal(r.status,200); assert.equal(r.body.stop,null)
  // Thresholds are user data persisted by core, survive a new service, and can be removed.
  r=await call('/usage/limits'); assert.deepEqual(r.body,{balance_limits:{}})
  r=await call('/usage/limits',{provider:'openrouter',amount:7.5,currency:'USD'}); assert.equal(r.status,200); assert.deepEqual(r.body.balance_limits.openrouter,{amount:7.5,currency:'USD'})
  r=await call('/usage/limits',{provider:'openrouter',amount:'bad',currency:'USD'}); assert.equal(r.status,400); assert.equal(r.body.error,'invalid_input')
  r=await call('/usage/limits',{provider:'unknown-provider',amount:1,currency:'USD'}); assert.equal(r.status,400)
  const reloaded=new UsageService({models,file:join(root,'usage-limits.json'),readQuota:async()=>[]})
  assert.deepEqual(reloaded.limits().balance_limits.openrouter,{amount:7.5,currency:'USD'})
  r=await call('/usage/limits',{provider:'openrouter',amount:null}); assert.equal(r.status,200); assert.deepEqual(r.body.balance_limits,{})
})

test('third-party Claude endpoints never inherit the Anthropic subscription reading; Antigravity models pick only their own pool', async()=>{
  let subscriptionReads=0
  const claudeModels=new ModelService({discover:async()=>claudeRaw})
  const third=new UsageService({models:claudeModels,providerEnv:{ANTHROPIC_BASE_URL:'https://api.example.invalid/anthropic'},readQuota:async()=>{subscriptionReads++;return [{platform:'claude',window:'fiveHours',used_percent:3,resets_at:null,observed_at:'2026-12-21T12:00:00Z',reason:null}]},now:()=>1000})
  await claudeModels.choose({layer:'member',member_id:'c',platform:'claude',model:'sonnet'})
  const unverified=await third.usage({member_id:'c',platform:'claude'})
  assert.equal(unverified.kind,'unknown'); assert.equal(unverified.reason,'provider_identity_unverified'); assert.equal(unverified.provider.id,'claude-third-party'); assert.equal(subscriptionReads,0)
  const firstParty=new UsageService({models:claudeModels,providerEnv:{},readQuota:async()=>{subscriptionReads++;return [{platform:'claude',window:'fiveHours',used_percent:3,resets_at:null,observed_at:'2026-12-21T12:00:00Z',reason:null}]},now:()=>1000})
  const reading=await firstParty.usage({member_id:'c',platform:'claude'}); assert.equal(reading.kind,'windows'); assert.equal(subscriptionReads,1)
  const agyModels=new ModelService({discover:async()=>({models:[{id:'claude-opus-test',displayName:'Opus',provider:'antigravity'},{id:'gemini-test',displayName:'Gemini',provider:'antigravity'}]})})
  const groups: any=[]; const agyUsage=new UsageService({models:agyModels,readQuota:async(_platform: any,opts: any)=>{groups.push(opts.agyGroup);return [{platform:'antigravity',window:'week',used_percent:10,resets_at:null,observed_at:'2026-12-21T12:00:00Z',reason:null}]},now:()=>1000})
  await agyModels.choose({layer:'member',member_id:'g',platform:'agy',model:'claude-opus-test'})
  assert.equal((await agyUsage.usage({member_id:'g',platform:'agy'})).kind,'windows')
  await agyModels.choose({layer:'member',member_id:'g',platform:'agy',model:'gemini-test'})
  await agyUsage.usage({member_id:'g',platform:'agy'})
  assert.deepEqual(groups,['Claude and GPT','Gemini Models'])
})

test('local meter records only reported integer tokens, by provider/model/Shanghai day, and unknown providers expose it as pivoom_local', async()=>{
  const dir=mkdtempSync(join(tmpdir(),'meter-')),file=join(dir,'meter.json')
  const meter=new UsageMeter({file,now:()=>1766400000123}) // 2025-12-22 16:00 UTC = 2025-12-23 00:00 Asia/Shanghai
  assert.equal(meter.record({provider:'openrouter',model:'vendor/model',tokens:120}),true)
  assert.equal(meter.record({provider:'openrouter',model:'vendor/model',tokens:30,at:1766400000123+86400000}),true)
  assert.equal(meter.record({provider:'openrouter',model:'vendor/model',tokens:-1}),false)
  assert.equal(meter.record({provider:'openrouter',model:'vendor/model',tokens:1.5}),false)
  assert.equal(meter.record({provider:'openrouter',model:'vendor/model',tokens:null as any}),false)
  const again=new UsageMeter({file})
  const snap=again.get('openrouter')!; assert.deepEqual([snap.tokens,snap.calls,snap.by_model['vendor/model']],[150,2,150]); assert.deepEqual(snap.by_day,{'2025-12-22':120,'2025-12-23':30})
  const models=new ModelService({discover:async()=>({models:[{id:'custom',displayName:'Custom',provider:'openrouter'}]})})
  await models.choose({layer:'member',member_id:'m',platform:'agy',model:'custom'})
  const usage=new UsageService({models,readQuota:async()=>{throw Error("unused")},meter:again,now:()=>1000})
  const got=await usage.usage({member_id:'m',platform:'agy'}); assert.deepEqual([got.kind,got.missing],['metered','credential_required']); assert.equal(got.source,'pivoom_local'); assert.equal(got.metered?.tokens,150); assert.equal(got.metered?.calls,2); assert.equal(got.provider.id,'openrouter'); assert.equal(got.observed_at,snap.observed_at)
  assert.equal(acpTotalTokens({totalTokens:77}),77); assert.equal(acpTotalTokens({inputTokens:3,outputTokens:4,cacheReadTokens:2}),9); assert.equal(acpTotalTokens({inputTokens:'3',outputTokens:4}),null); assert.equal(acpTotalTokens({}),null); assert.equal(acpTotalTokens({inputTokens:-1,outputTokens:4}),null)
  rmSync(dir,{recursive:true,force:true})
})

test('Antigravity levels become a second choice beside the model, under the names its sessions take', async () => {
  const rows=parseAgyModels('gemini-x-high\tGemini X (High)\ngemini-x-low\tGemini X (Low)\ngemini-x-xhigh\tGemini X (XHigh)\norchestrator-x\tOrchestrator (X)\nodd-high\tOdd one\n')
  const models=new ModelService({discover:async()=>({models:rows}),now:()=>1000})
  const view=await models.view({member_id:'m',platform:'agy'})
  assert.deepEqual(view.models.map(m=>[m.id,m.display_name,m.efforts,m.default_effort]),[
    ['gemini-x','Gemini X',['low','high','xhigh'],'high'],['orchestrator-x','Orchestrator (X)',[],null],['odd-high','Odd one',[],null]])
  setModelRuntime(models)
  try{
    const owner={platform:'agy',member_id:'m'}
    await models.choose({layer:'member',member_id:'m',platform:'agy',model:'gemini-x',effort:'low'})
    assert.deepEqual([choiceFor(owner)?.model,choiceFor(owner)?.effort],['gemini-x','low'])
    await models.choose({layer:'member',member_id:'m',platform:'agy',model:'orchestrator-x'})
    assert.equal(choiceFor(owner)?.model,'orchestrator-x')
    models.observe('agy','m',null,{model:'gemini-x-xhigh'})
    assert.deepEqual([models.observations.get('\0m')?.model,models.observations.get('\0m')?.effort],['gemini-x','xhigh'])
    // What an Antigravity 2 session reports, seen on a real one.
    const options=[{id:'model',category:'model',currentValue:'gemini-x',options:[{value:'gemini-x',name:'Gemini X'}]},
      {id:'thought_level',category:'thought_level',currentValue:'high',options:[{value:'low',name:'Low'},{value:'high',name:'High'}]}]
    assert.deepEqual([acpModelOptions(options).efforts,acpModelOptions(options).effort,effortOptionId(options)],[['low','high'],'high','thought_level'])
    models.observeAcp('agy',options)
    assert.deepEqual((await models.view({member_id:'m',platform:'agy'})).models[0]?.efforts,['low','high','xhigh'],'the fuller list stays')
  }finally{setModelRuntime(null)}
})

test('an effort alone is a choice: the model stays the platform\'s own', async () => {
  const models=new ModelService({discover:async()=>codexRaw,now:()=>1000})
  const one=await models.choose({layer:'member',member_id:'m',platform:'codex',model:null,effort:'high'})
  assert.deepEqual([one.effective.model,one.effective.effort,one.effective.source],[null,'high','member'])
  await assert.rejects(models.choose({layer:'member',member_id:'m',platform:'codex',model:null,effort:'nonsense'}),(e:unknown)=>(e as {code?:string}).code==='effort_unavailable')
  assert.equal((await models.choose({layer:'member',member_id:'m',platform:'codex',model:null})).effective.source,'platform')
})

test('DSH names a model one way everywhere, and what its command line used is not shown for a desktop conversation', async () => {
  const models=new ModelService({discover:async()=>[]}), who={member_id:'one',space_id:'lobby',platform:'dsh'}
  models.observeAcp('dsh',[{id:'model',options:[{group:'mine',name:'Mine',options:[{value:'["mine","flash"]',name:'Flash'}]},{group:'other',name:'Other',options:[{value:'["other","flash"]',name:'Flash'}]}]}])
  assert.deepEqual((await models.view(who)).models.map(m=>[m.provider_id,m.id]),[['mine','flash'],['other','flash']])
  const from={key:'desktop',read:async()=>({models:[{id:'flash',provider:'mine',provider_name:'Mine',efforts:['max']}]})}
  models.observe('dsh','one','lobby',{model:'plain',effort:'high'})
  assert.equal((await models.view(who)).actual?.model,'plain')
  assert.equal((await models.view({...who,from})).actual,null)
  models.observe('dsh','one','lobby',{model:'flash',provider:'mine',effort:'max'},'desktop')
  assert.deepEqual((await models.view({...who,from})).actual?.effort,'max')
  const usage=new UsageService({models,readQuota:async()=>[]})
  assert.equal((await usage.usage({...who,from})).provider?.name,'Mine')
})

test('a key of the user is used for reading what is left, shown nowhere, written nowhere, and forgotten when taken back', async t=>{
  const root=mkdtempSync(join(tmpdir(),'usage-key-')), secret='made-up-key-0123'
  const binding={member_id:'member',display_name:'Fixture',platform:'dsh',domain:'cli',session_ref:'fake',purpose:'chat',exclusive:true,space_id:'lobby',binding_rev:1,policy_rev:1,expires_at:new Date(Date.now()+600000).toISOString(),cwd:root,executable:join(root,'fake')}
  const models=new ModelService({discover:async()=>({models:[{id:'oc',displayName:'OC',provider:'opencode-go',provider_name:'OpenCode',is_default:true}]})})
  const sent:string[]=[]
  const usage=new UsageService({models,readQuota:async()=>[],fetchImpl:(async(url: any,init: any)=>{sent.push(url+' '+init.headers.Authorization);return {ok:true,json:async()=>({fiveHours:{usedPercent:25}})}}) as unknown as typeof fetch})
  const told:string[]=[]
  const host=await openHost({data_dir:root,bindings:[binding]},{factory:()=>({imageSupport:false,async load(){},async prompt(){return {stopReason:'end_turn'}},async close(){}}),modelService:models,usageService:usage,notify:(n: any)=>told.push(JSON.stringify(n)),timing:{quiet:5,limit:15}})
  let open=true
  t.after(async()=>{if(open)await host.close();rmSync(root,{recursive:true,force:true,maxRetries:4})})
  const k=host.keys, seen:string[]=[]
  const request=async(path:string,body?:unknown)=>{const res=await fetch('http://127.0.0.1:'+k.port+'/api/v2'+path,{method:body?'POST':'GET',...(body?{body:JSON.stringify(body)}:{}),headers:{authorization:'Bearer '+(body?k.write_token:k.read_token),'x-pivoom-instance':k.instance_id,'content-type':'application/json'}});const text=await res.text();seen.push(text);return {status:res.status,body:JSON.parse(text)}}
  const read=async()=>(await request('/members/member/usage?space_id=lobby')).body
  const put=(key:string|null,provider='opencode')=>host.command({instance_id:k.instance_id,command_id:'c'+Math.random(),type:'usage.key',provider,key})
  let now=await read(); assert.deepEqual([now.kind,now.reason,now.key],['unknown','credential_required','missing']); assert.equal(sent.length,0)
  await put(secret)
  now=await read(); assert.deepEqual([now.kind,now.windows[0].used_percent,now.key],['windows',25,'set'])
  assert.ok(sent.length && sent.every(one=>one==='https://opencode.ai/inference/go/v1/usage Bearer '+secret))
  assert.ok((await request('/usage/key',{provider:'opencode',key:secret})).status>=400,'only the shell can put one in')
  await assert.rejects(async()=>put('two words'),/invalid_input/)
  await assert.rejects(async()=>put(secret,'openai'),/invalid_input/)
  await request('/spaces/lobby/snapshot'); await request('/spaces/lobby/native')
  await put(null)
  now=await read(); assert.deepEqual([now.kind,now.key],['unknown','missing'])
  await host.close(); open=false
  assert.ok(![...seen,...told].some(text=>text.includes(secret)))
  for(const file of readdirSync(root,{recursive:true,withFileTypes:true}))if(file.isFile())assert.ok(!readFileSync(join(file.parentPath,file.name)).includes(secret),file.name)
})

test('accounts a person added in DSH are recognised by name, and a key opens only its own',async()=>{
  const sent:string[]=[]
  let provider='custom-opencode1'
  const models={view:async()=>({effective:{model:'m',provider,effort:null,source:'member'},actual:null,models:[{id:'m',model:'m',provider_id:provider,provider_name:'opencode1',is_default:true}]})} as unknown as ConstructorParameters<typeof UsageService>[0]['models']
  const usage=new UsageService({models,readQuota:async()=>[],fetchImpl:(async(url:string,init:{headers:Record<string,string>})=>{sent.push(url+' '+init.headers.Authorization);return {ok:true,status:200,json:async()=>({usage:{month:{usedPercent:40}}})}}) as never})
  const read=()=>usage.usage({member_id:'m1',platform:'dsh'})
  const before=await read()
  assert.deepEqual([before.key,before.reason,before.provider.id,before.provider.name],['missing','credential_required','custom-opencode1','OpenCode · opencode1'])
  assert.equal(usage.setKey('custom-opencode1','made-up-key-1'),true)
  const after=await read()
  assert.equal(after.key,'set')
  assert.equal(after.windows?.[0]?.used_percent,40)
  provider='opencode2'
  assert.equal((await read()).key,'missing','the other account has not been given a key')
  assert.deepEqual(sent,['https://opencode.ai/inference/go/v1/usage Bearer made-up-key-1'],'and the first one\'s key is not tried on it')
  provider='custom-relay'
  assert.equal((await read()).key,undefined)
  assert.equal(usage.setKey('custom-relay','made-up-key-1'),false)
  assert.equal(usage.setKey('opencode-go','made-up-key-1'),false,'only under the id the core gives')
})

test('OpenCode: the answer its own documentation shows is read, and a key no plan covers is not called a bad key',async()=>{
  const documented={usage:{rolling:{status:'ok',percent:30,resetsAt:'2026-11-21T15:00:00.000Z'},weekly:{status:'rate-limited',percent:100,resetsAt:'2026-11-23T00:00:00.000Z'},monthly:{status:'ok',percent:0,resetsAt:'2026-12-01T00:00:00.000Z'}}}
  const read=(answer:unknown)=>readOpenCodeUsage({credential:'made-up-key-1',fetchImpl:(async()=>answer) as unknown as typeof fetch})
  assert.deepEqual((await read({ok:true,json:async()=>documented})).windows,[
    {window:'fiveHours',used_percent:30,resets_at:'2026-11-21T15:00:00.000Z'},
    {window:'week',used_percent:100,resets_at:'2026-11-23T00:00:00.000Z'},
    {window:'month',used_percent:0,resets_at:'2026-12-01T00:00:00.000Z'}])
  assert.equal((await read({ok:false,status:403})).reason,'subscription_required')
  assert.equal((await read({ok:false,status:401})).reason,'credential_rejected')
  assert.equal((await read({ok:true,json:async()=>({usage:{}})})).reason,'provider_shape_unknown')
})

test('an account added in DSH is called what the user called it there, whatever its id is',async()=>{
  const models={view:async()=>({effective:{model:'m',provider:'opencode2',effort:null,source:'member'},actual:null,models:[{id:'m',model:'m',provider_id:'opencode2',provider_name:'opencode',is_default:true}]})} as unknown as ConstructorParameters<typeof UsageService>[0]['models']
  const usage=new UsageService({models,readQuota:async()=>[]})
  const seen=await usage.usage({member_id:'a',platform:'dsh'})
  assert.deepEqual([seen.provider.id,seen.provider.name,seen.key],['opencode2','OpenCode · opencode','missing'])
})
