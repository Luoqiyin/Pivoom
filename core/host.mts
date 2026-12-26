import type { IncomingMessage, ServerResponse } from 'node:http'
import type { CallData, CallName, CoreEvent, Health, MemberEntry, SpaceHead, SettingsValues, MemoryCard, Message, SessionEntry, PlatformEntry } from '../shared/index.mts'
import {Claims} from './claims.mjs'
import { Board } from './board.mts'
import {Arranger} from './arrange.mts'
import { Memory } from './memory.mjs'
import { Team } from './team.mjs'
import { upload } from './attachments.mjs'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { isAbsolute, join } from 'node:path'
import { Ledger } from './ledger.mjs'
import { Dispatch } from './dispatch.mjs'
import { CoreError, digest, openStorage } from './storage.mts'
import { clearProcess } from './process-store.mts'
import { RoomRemover } from './remove-room.mts'
import { namedFile } from './named-file.mts'
import { LocalTranslator, Translations } from './translate.mts'
import { processSize, processStep, processSummaries, processView } from './process-view.mts'

import { isLanguage, type Language } from './language.mts'
import { parseRole } from './settings.mjs'
import { Preferences } from './preferences.mjs'
import { ScheduledTasks } from './schedules.mts'
import { Archive } from './archive.mts'
import { SharedBrowser } from './browser.mts'
import { readQuota, close as closeQuota } from './quota.mjs'
import { ModelService } from './model-service.mts'
import { createModelDiscovery } from './model-discovery.mts'
import { setModelRuntime } from './model-runtime.mts'
import { UsageService, credentialsFromEnv } from './usage-service.mts'
import { UsageMeter } from './usage-meter.mts'
import { Connections } from './connections.mjs'
import { Platforms } from './platforms.mjs'
import { LinkChoices, type DesktopService } from './desktop-link.mts'
import { createSessionSurfaceRegistry } from './session-contracts.mts'
import { SurfaceSessions } from './surface-sessions.mts'
import { openDesktops } from './desktop-transports.mts'
import { OwnTurns } from './own-turns.mts'
import { bound, workBuddyHost } from './workbuddy.mts'
import { Places } from './places.mts'
import { cliProvider } from './platform-registry.mts'
import { DesktopPlugins, type PluginInstaller } from './desktop-plugins.mts'
import { DesktopSession, desktopCapabilities, requireDesktopCapability } from './desktop-members.mts'
import type { AntigravityDesktopRuntime } from './desktop-antigravity.mts'

type Fields = Record<string,unknown>
export type Init = {
  language?:Language, data_dir:string, legacy_path?:string|null, agy?:Fields|null, bindings?:Fields[]|null, routing?:Fields[]|null,
  platform_paths?:Record<string,string>
  /** Only the real app may put its plugins into the user's own platforms; checks leave them alone. */
  install_plugins?:boolean
  /** The shell has a browser of its own that members may use. */
  browser?:boolean
  /** Where readable folders of goals, projects and tasks are kept; without it there are none. */
  archive_dir?:string
  /** The page may run scripts of a theme, so a message from it is no proof of the user's own yes. */
  page_scripts?:boolean
}
export type Command = Fields & { type:string, instance_id:string }
type Options = {
  desktopService?:DesktopService
  /** Production continuation of the same desktop generation; omitted by old handshake-only tests. */
  desktopRuntime?:AntigravityDesktopRuntime
  surfaceTiming?:{pollMs?:number;waitMs?:number}
  waitDesktopLink?:boolean
  /** Tests put their own in place of the user's platform. */
  translator?:LocalTranslator
  factory?:ConstructorParameters<typeof Dispatch>[3]
  timing?:ConstructorParameters<typeof Dispatch>[4]
  platforms?:ConstructorParameters<typeof Connections>[1]
  quota?:typeof readQuota
  pluginInstallers?:Record<string,PluginInstaller>
  modelService?:any
  usageService?:any
  usageBalanceLimits?:Record<string,{amount:number,currency:string}>
  sessionPolicy?:ConstructorParameters<typeof Connections>[2]
  notify?:(event:Fields)=>void
  /** Folder for readable archive copies. Supplied by the shell; absent means keep no copies (tests and headless use). */
  archive_dir?:string
}
type Keys = { instance_id:string, read_token:string, write_token:string, port?:number }
type Responses = { [K in Exclude<CallName,'readAttachment'>]: CallData<K> } & {
  error: {error:string,field?:string}
  quota: {members:Pick<MemberEntry,'member_id'|'quota'|'quota_guard'>[]}
  turn: {attempt:unknown,deduplicated:boolean}
  // HTTP-only carrier/test routes. These are intentionally absent from CoreCalls/preload.
  surfaceCreateConversation: {conversation:any}
  surfaceAddAttachment: {attachment:any}
  surfaceStagedAttachments: {attachments:any[]}
  surfaceDiscardAttachment: {discarded:true}
  surfaceSendText: any
  surfaceApprovals: any
}

const loopback = '127.0.0.1'
const prefix = '/api/v2'
const token = () => randomBytes(32).toString('base64url')
const matches = (actual:string|undefined, expected:string) => {
  const a = Buffer.from(actual ?? '')
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function authorize(req:IncomingMessage, keys:Keys) {
  const h = req.headers
  if (h.host !== loopback + ':' + keys.port || h.origin !== undefined || h.cookie !== undefined ||
      h['sec-fetch-site'] !== undefined || req.headersDistinct.authorization?.length !== 1 ||
      h['x-pivoom-instance'] !== keys.instance_id) throw new CoreError('unauthorized', 401)
  const read = matches(h.authorization, 'Bearer ' + keys.read_token)
  const write = matches(h.authorization, 'Bearer ' + keys.write_token)
  if (!read && !write) throw new CoreError('unauthorized', 401)
  if (!((req.method === 'GET' && read) || (req.method === 'POST' && write))) {
    throw new CoreError('forbidden', 403)
  }
}

async function readJSON(req:IncomingMessage):Promise<unknown> {
  const invalid = new CoreError('invalid_input', 400)
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) throw invalid
  const chunks:Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 65536) throw new CoreError('too_large', 413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw invalid
  }
}

const MAX_SURFACE_UPLOAD = 4 * 1024 * 1024
async function readSurfaceUpload(req:IncomingMessage):Promise<{name:string;bytes:Buffer}> {
  const invalid = () => new CoreError('invalid_attachment', 400)
  const h = req.headersDistinct
  if (h['content-encoding'] || h['content-type']?.length !== 1 || h['x-surface-attachment-name']?.length !== 1) throw invalid()
  if (h['content-type'][0]!.toLowerCase() !== 'application/octet-stream') throw invalid()
  let name: string
  try { name = decodeURIComponent(h['x-surface-attachment-name'][0]!) } catch { throw invalid() }
  const length = Number(req.headers['content-length'])
  if (!Number.isSafeInteger(length) || length <= 0) throw invalid()
  if (length > MAX_SURFACE_UPLOAD) throw new CoreError('too_large', 413)
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > length) throw new CoreError('too_large', 413)
    chunks.push(chunk)
  }
  if (size !== length) throw invalid()
  return { name, bytes: Buffer.concat(chunks, size) }
}

export function object(value:unknown):value is Fields {
  return value!==null && typeof value==='object' && !Array.isArray(value)
}

// The JS view builders widen literals when imported from TypeScript.
// Check those fields before handing the views to the shared contract.
function check(condition:unknown):asserts condition {
  if (!condition) throw new CoreError('internal_error')
}

// The three shapes of a picture, each with what it must have (core/settings.mjs parseLook says the rest).
const look=(v:unknown)=>object(v) && (
  (v.kind==='text' && typeof v.text==='string' && Number.isInteger(v.hue)) ||
  (v.kind==='image' && typeof v.src==='string') ||
  (v.kind==='preset' && typeof v.id==='string' && (v.hue===undefined || Number.isInteger(v.hue))))
function settingsValues(value:unknown): value is SettingsValues {
  if (!object(value) || !object(value.names) || !object(value.notify) || !object(value.looks) || !object(value.looks.members)) return false
  const {names,notify}=value
  return object(value.quota_limits) && Object.values(value.quota_limits).every(n=>Number.isInteger(n) && Number(n)>=1 && Number(n)<=100) &&
    object(value.quota_override) && Object.values(value.quota_override).every(s=>typeof s==='string' && Number.isFinite(Date.parse(s))) &&
    typeof names.human==='string' && object(names.members) &&
    object(value.roles) && object(value.roles.members) && Object.values(value.roles.members).every(v=>typeof v==='string' && parseRole(v)===v) &&
    Object.values(value.looks.members).every(look) &&
    Object.values(names.members).every(v=>typeof v==='string') &&
    typeof notify.desktop==='boolean' && typeof notify.member_rooms==='boolean' &&
    (notify.rooms==='dot' || notify.rooms==='none')
}

function settingsView(value:ReturnType<Preferences['get']>):CallData<'getSettings'> {
  const {settings,defaults,revision}=value
  check(settingsValues(settings) && settingsValues(defaults) && Number.isSafeInteger(revision))
  return {settings,defaults,revision}
}

function memoryCard(card:ReturnType<Memory['view']>):card is MemoryCard {
  return !!card && (card.from_direct===undefined || card.from_direct===true) &&
    (card.chosen===undefined || card.chosen===true) &&
    (card.private_reason===undefined || card.private_reason==='member_kept' ||
     card.private_reason==='said_private' || card.private_reason==='withdrawn')
}

function messageView(row:ReturnType<Ledger['projectMessage']>):row is Message {
  return row.private_memory===undefined || row.private_memory===true
}

function sessionEntry(row:ReturnType<Connections['book']['list']>['sessions'][number]):row is typeof row & SessionEntry {
  return (row.context.status==='reported'||row.context.status==='unknown') &&
    (row.state==='idle' || row.state==='busy' || row.state==='unavailable') &&
    (row.reason===null || ['scope','occupied','busy_check_unavailable','unavailable','busy','approval_required','other_folder'].includes(row.reason))
}

type CatalogRow=Awaited<ReturnType<Connections['catalog']>>
function platformEntry(row:CatalogRow):row is CatalogRow & PlatformEntry {
  return typeof row.name==='string' && (row.problem===null || row.problem==='unsupported_platform' ||
    row.problem==='not_installed' || row.problem==='discovery_failed')
}

// The ledger and the modules behind it are still JavaScript. What they answer is typed by inference only, which widens
// literals (true becomes boolean) and computed keys. Until they move to TypeScript, such answers are taken as the shared
// type says; the tests check the real shape.
const fromJs = <K extends keyof Responses>(value: unknown) => value as Responses[K]

function json<K extends keyof Responses>(res:ServerResponse, status:number, body:Responses[K]) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

// Events carry invalidations, never message content. A fresh stream always starts from a reset.
function events(instance_id:string) {
  const streams = new Set<ServerResponse>()
  let counter = 0
  const heartbeat = setInterval(() => {
    for (const stream of streams) if (!stream.write(': ping\n\n')) stream.destroy()
  }, 15000)
  heartbeat.unref()
  function send<T extends CoreEvent['type']>(stream:ServerResponse, type:T,
    data:Omit<Extract<CoreEvent,{type:T}>,'instance_id'|'event_id'|'type'>) {
    const event_id = instance_id + '.' + (++counter)
    const frame = JSON.stringify({ type, instance_id, event_id, ...data })
    if (!stream.write('event: core\nid: ' + event_id + '\ndata: ' + frame + '\n\n')) stream.destroy()
  }
  return {
    subscribe(res:ServerResponse, health:Health) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      streams.add(res)
      res.once('close', () => streams.delete(res))
      send(res, 'snapshot.reset', {})
      send(res, 'health.changed', { health })
    },
    changed({ space_id, revision, stream_revision }:SpaceHead, reason:string) {
      for (const stream of streams) send(stream, 'space.changed', { space_id, revision:stream_revision??revision, reason })
    },
    stop(health:Health) {
      clearInterval(heartbeat)
      for (const stream of streams) {
        send(stream, 'health.changed', { health })
        stream.end()
      }
    },
  }
}

export async function openHost({ language='zh', data_dir, legacy_path, agy, bindings, routing, platform_paths, install_plugins, browser:hasBrowser, page_scripts, archive_dir:kept }:Init, { factory, timing, platforms, quota, pluginInstallers, modelService:modelServiceOption, usageService:usageServiceOption, usageBalanceLimits, sessionPolicy, desktopService, desktopRuntime, surfaceTiming, waitDesktopLink=false, notify = () => {}, archive_dir=kept, translator }:Options = {}) {
  // The shell sends a path or nothing; null, which init lets through, means nothing too.
  if (!isLanguage(language)) throw new CoreError('invalid_input',400)
  const storage = openStorage(data_dir, legacy_path ?? undefined, language)
  const ledger = new Ledger(storage.db)
  ledger.language=language
  ledger.files.folder=join(data_dir,'files')
  // Before anything that asks who wrote a message: records of an earlier version get their new columns here.
  const schedules = new ScheduledTasks(ledger)
  let memory:Memory
  try { memory=new Memory(ledger,data_dir) } catch (err) { storage.close();throw err }
  new Team(ledger)
  const places=new Places(ledger)
  Object.assign(ledger,{places})
  const claims=new Claims(ledger)
  const board=new Board(ledger)
  const archive=archive_dir?new Archive(ledger.db,archive_dir):null
  if(archive)Object.assign(ledger,{archive})
  new Arranger(ledger)
  const keys:Keys = { instance_id: randomUUID(), read_token: token(), write_token: token() }
  const stream = events(keys.instance_id)
  const health:Health = { instance_id: keys.instance_id, status: 'running', last_error: null,
    available_native_count: 0, unread_count: 0 }
  const changed = (space:SpaceHead, reason:string) => stream.changed(space, reason)
  const native = new Dispatch(ledger, changed, (data:Fields) => notify({ ...data, instance_id: keys.instance_id }), factory, timing, routing??[])
  const browser=hasBrowser?new SharedBrowser(ledger,(message)=>notify({ ...message, instance_id: keys.instance_id })):undefined
  const preferences:Preferences & {closed?:boolean}=new Preferences(ledger,data_dir,changed,quota??(factory?null:readQuota))
  const provider=platforms??(factory?{
    list:async()=>({installed:false}),executable:()=>null,
    create:async()=>({session_ref:randomUUID(),cwd:data_dir}),
  }:new Platforms(data_dir,platform_paths))
  const local=translator??new LocalTranslator(join(data_dir,'translate')),translations=new Translations(local.run)
  // Model choices and usage follow one member/room → model → provider → account
  // state. Discovery and quota failures are returned as data, never block chat.
  const modelService = modelServiceOption ?? new ModelService({ file:join(data_dir,'models.json'), discover:createModelDiscovery(provider) })
  const usageMeter = new UsageMeter({ file:join(data_dir,'usage-meter.json') })
  const usageService = usageServiceOption ?? new UsageService({ models:modelService, readQuota:quota??readQuota,
    credentials:credentialsFromEnv(process.env, process.env.PIVOOM_USAGE_OPT_IN === '1'), balanceLimits:usageBalanceLimits??{},
    file:join(data_dir,'usage-limits.json'), providerEnv:process.env, meter:usageMeter })
  setModelRuntime(modelService,usageService,usageMeter)
  // The DSH desktop link installs its plugin with the same launcher.
  const useLauncher=(found?:Record<string,string>)=>{ if(found?.dsh&&!factory) process.env.PIVOOM_DSH_LAUNCHER=found.dsh }
  useLauncher(platform_paths)
  const connections=new Connections(native,provider,{pageScripts:page_scripts===true,...sessionPolicy})
  const remover=new RoomRemover({ledger,dispatch:native})
  const surfaceContracts=createSessionSurfaceRegistry()
  const surfaceSessions=new SurfaceSessions(desktopRuntime,join(data_dir,'desktop','agy'),{
    ...(surfaceTiming??{}), notify:(event:Fields)=>notify({ ...event, instance_id:keys.instance_id }),
  })
  const {entries:desktops,agy:agyDesktop}=openDesktops(native,data_dir,surfaceTiming?.pollMs??20,surfaceSessions,desktopRuntime,desktopService,
    ()=>{ if(health.status==='running') changed(ledger.space('lobby'),'platforms') })
  const linkChoices=new LinkChoices(storage.db)
  const ownTurns=new OwnTurns(storage.db,()=>ledger.language,(space,reason)=>{ if(health.status==='running') changed(ledger.space(space),reason) })
  const ownTimer=setInterval(()=>{ if(health.status==='running') for(const [platform,{transport}] of desktops) if(transport.own) ownTurns.take(platform,transport.own()) },500)
  ownTimer.unref()
  const {link:desktopLinks,members:desktopMembers}=agyDesktop
  // WorkBuddy's conversations are the person's to open. One that belongs to nobody yet takes over from one that is gone.
  const workBuddy=workBuddyHost(data_dir)
  const holds=storage.db.prepare("SELECT 1 FROM native_bindings WHERE platform='workbuddy' AND session_hash=?")
  bound.set(workBuddy,ref=>!!holds.get(digest(JSON.stringify(['cli',ref]))))
  const unwatchWorkBuddy=workBuddy.watch(()=>{
    if (health.status!=='running') return
    for(const session of native.sessions.values()) if (session.binding.platform==='workbuddy') session.moveOn?.()
    native.schedule()
  })
  const installers=new Map<string,PluginInstaller>(Object.entries(pluginInstallers??{}))
  if(install_plugins===true&&!pluginInstallers)for(const [platform,{transport}] of desktops)
    if(transport.installPlugin)installers.set(platform,()=>transport.installPlugin!())
  const plugins=new DesktopPlugins(installers,()=>changed(ledger.space('lobby'),'platforms'))
  // Members connected before this version, or before an update that ships a newer plugin.
  const catchUp=setTimeout(()=>{
    const connected=new Set([...native.sessions.values()].filter(s=>s.binding.space_id==='lobby').map(s=>String(s.binding.platform)))
    for(const platform of connected)void plugins.ensure(platform)
  },3000)
  catchUp.unref()
  surfaceSessions.setMemberTierResolver((nativeId:string)=>{
    for(const session of native.sessions.values()){
      if(session instanceof DesktopSession && session.binding.desktopNativeId===nativeId){
        try { return session.turns.check().tier } catch { return null }
      }
      if(session.carrier?.domain==='desktop'&&session.carrier.platform===agyDesktop.platform&&session.carrier.nativeId===nativeId){
        try { return session.turns.check().tier } catch { return null }
      }
    }
    return null
  })
  surfaceSessions.setMemberIdResolver((nativeId:string)=>desktopMembers.memberIdForNative(nativeId))
  surfaceSessions.setPermissionDriftPolicyResolver(()=>ledger.customization.value('permissionDrift') as 'notify'|'silent'|'restore')
  const refresh=()=>{
    const bins=new Map<string,string|undefined>()
    for (const {binding:b,lifecycle} of native.sessions.values()) {
      if (b.space_id==='lobby' && !bins.get(b.platform)) {
        const bin=lifecycle.resolve?lifecycle.resolve(b):b.executable
        bins.set(b.platform,typeof bin==='string'?bin:undefined)
      }
    }
    for(const route of native.sessions.values()){
      const target=native.targetPlatform(route)
      if(!bins.has(target))bins.set(target,undefined)
    }
    return Promise.all([...bins].map(([platform,path])=>preferences.refresh(platform,path)))
  }
  const currentHealth = () => ({ ...health,
    unread_count: ledger.list().spaces.reduce((sum:number,s:{unread:number})=>sum+s.unread,0),
    available_native_count: health.status === 'running' ? native.count : 0,
  })
  const refreshAccountUsage = async () => {
    const seen=new Set<string>()
    for (const s of native.sessions.values()) {
      const b=s.binding,key=b.member_id+'\0'+b.space_id
      if (seen.has(key)) continue; seen.add(key)
      try { await usageService.usage({member_id:b.member_id,space_id:b.space_id,platform:native.targetPlatform(s),from:modelSession(b.member_id,b.space_id).from}) } catch { /* usage never blocks chat */ }
    }
  }
  const modelPlatform = (member:string,space?:string|null) => {
    const s=native.get(space ?? 'lobby',member)??native.root(member)
    if (!s) throw new CoreError('not_found',404)
    return native.targetPlatform(s) as string
  }
  // A desktop conversation has its own list and its own way of taking a choice, or none.
  const modelSession=(member:string,space:string|null)=>{
    const s=native.get(space??'lobby',member)??native.root(member)
    // Until its first turn after a start the member is on no conversation yet; the one it will use is already settled.
    const row=s&&!s.carrier?connections.book.desktopIntent(s.binding):null
    const {platform,nativeId}=s?.carrier?.domain==='desktop'?s.carrier:{platform:row?.platform,nativeId:row?.session_ref}
    const transport=nativeId?desktops.get(platform)?.transport:null
    if(!transport)return {session:null,from:null,apply:null}
    const from=transport.desktopModels?{key:'desktop',read:async()=>{
      const {groups,selection}=await transport.desktopModels!(nativeId)
      if(object(selection))modelService.observe(platform,member,space,{model:selection.model as string,provider:selection.provider as string,effort:selection.reasoningEffort as string},'desktop')
      return {models:groups.filter(object).flatMap(g=>(Array.isArray(g.models)?g.models:[]).filter(object).map(m=>{
        const reasoning=object(m.reasoning)?m.reasoning:null
        return {id:m.id,name:m.name,isDefault:m.isDefault===true,provider:g.id,provider_name:g.name,default_effort:reasoning?.defaultEffort,
          efforts:Array.isArray(reasoning?.efforts)?reasoning.efforts.map(e=>object(e)?e.id:e):[]}
      }))}
    }}:null
    return {session:transport.takesModel??'fixed' as const,from,apply:transport.applyModel?(choice:import('./platform-registry.mts').TurnChoice)=>transport.applyModel!(nativeId,choice):null}
  }
  const desktopModelView=async(platform:string,nativeId:string)=>{
    const desktop=desktops.get(platform)
    if(!desktop?.transport.desktopModels||!nativeId) throw new CoreError('not_found',404)
    const value=await desktop.transport.desktopModels(nativeId)
    return {platform,native_id:nativeId,groups:value.groups,selection:value.selection}
  }

  async function route(req:IncomingMessage, res:ServerResponse) {
    authorize(req, keys)
    if (health.status !== 'running') throw new CoreError('draining', 503)
    const url = req.url ?? ''
    if (req.method === 'GET') {
      const staged=/^\/api\/v2\/spaces\/([\w-]{1,100})\/attachments$/.exec(url)
      if (staged) return json<'stagedAttachments'>(res,200,ledger.files.staged(staged[1]))
      const file=/^\/api\/v2\/spaces\/([\w-]{1,100})\/attachments\/([\w-]{1,100})$/.exec(url)
      if (file) {
        const {bytes,media_type,name}=ledger.files.read(file[1],file[2])
        res.writeHead(200,{'Content-Type':media_type,'Content-Length':bytes.length,
          'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))})
        return res.end(bytes)
      }
      if (url===prefix+'/memory-settings') return json<'memorySettings'>(res,200,memory.settings())
      if (url===prefix+'/schedules') return json<any>(res,200,{items:schedules.list()})
      const query=/^\/api\/v2\/memories(?:\/([\w-]{1,100}))?(?:\?(.*))?$/.exec(url)
      if (query) {
        const params=Object.fromEntries(new URLSearchParams(query[2]))
        if (Object.keys(params).some(k=>!['member_id','scope','state','author','q','after','before','limit','space_id'].includes(k))) throw new CoreError('invalid_input',400)
        if (query[1]) {
          const {memory:card,versions}=memory.detail(query[1],params.member_id)
          check(memoryCard(card))
          return json<'readMemory'>(res,200,{memory:card,versions})
        }
        const {q,member_id,scope,state,author,after,before,limit,space_id}=params
        const {items}=memory.find({q,member_id,scope,state,author,after,before,
          limit:limit===undefined?undefined:Number(limit),space:space_id})
        check(items.every(memoryCard))
        return json<'listMemories'>(res,200,{items})
      }
      if (url === prefix + '/health') return json<'health'>(res, 200, currentHealth())
      if (url === prefix + '/events') return stream.subscribe(res, currentHealth())
      if (url===prefix+'/settings') return json<'getSettings'>(res,200,settingsView(preferences.get()))
      if (url.split('?')[0]===prefix+'/customization/item') {
        const params=new URLSearchParams(url.split('?')[1]??'')
        const input:any={key:params.get('key')}
        for(const key of ['platform','member_id','space_id']){const value=params.get(key);if(value!==null)input[key]=value}
        return json<'readSessionCustomizationItem'>(res,200,ledger.customization.item(input) as any)
      }
      if (url.split('?')[0]===prefix+'/customization/overrides') {
        const params=new URLSearchParams(url.split('?')[1]??'')
        const input:any={};const key=params.get('key');if(key!==null)input.key=key
        return json<'listSessionCustomizationOverrides'>(res,200,ledger.customization.listOverrides(input) as any)
      }
      if (url.split('?')[0]===prefix+'/customization') {
        const params=new URLSearchParams(url.split('?')[1]??'')
        const input:any={}
        for(const key of ['platform','member_id','space_id']){const value=params.get(key);if(value!==null)input[key]=value}
        return json<'readSessionCustomization'>(res,200,ledger.customization.read(input) as any)
      }
      if (url===prefix+'/translator') return json<'translator'>(res,200,{translator:local.state})
      if (url===prefix+'/storage') return json<'dataInfo'>(res,200,{...preferences.storage(),process:processSize(storage.db)})
      const sessions=/^\/api\/v2\/members\/([\w-]{1,100})\/sessions(?:\?(.*))?$/.exec(url)
      if (sessions) {
        const params=new URLSearchParams(sessions[2])
        const id=params.get('space_id')??'lobby'
        const s=native.get(id,sessions[1])??native.root(sessions[1])
        if (!s) throw new CoreError('not_found',404)
        const binding={...s.binding,space_id:id}
        connections.book.scope(binding)
        if (params.get('refresh')==='1') await connections.book.refresh(binding)
        else { try { await desktops.get(binding.platform)?.members.syncPool(sessions[1]) } catch { /* offline keeps already registered desktop rows */ } }
        const view=connections.book.list(binding,{q:params.get('q')??'',page:Number(params.get('page')??1),limit:Number(params.get('limit')??12),key:params.get('key')??''})
        if (s.binding.space_id!==id) view.current=view.reason=null
        const {sessions:entries}=view
        check(entries.every(sessionEntry))
        const transport=desktops.get(binding.platform)?.transport
        return json<'memberSessions'>(res,200,{...view,sessions:entries,desktopCapabilities:desktopCapabilities(transport)})
      }
      if (url===prefix+'/platforms') {
        const {platforms}=await connections.discover()
        check(platforms.every(platformEntry))
        return json<'listPlatforms'>(res,200,{platforms:platforms.map(p=>{
          const desktop=desktops.get(p.platform)
          const plugin=plugins.state(p.platform)
          return {...p,...(cliProvider(p.platform)?.optIn?{opt_in:true as const}:{}),...(p.platform==='workbuddy'?{open_in:workBuddy.folder}:{}),...(desktop?{desktop_link:desktop.view()}:{}),...(plugin?{plugin}:{}),surfaces:{
            cli:{supported:p.problem!=='unsupported_platform',available:p.problem===null},
            desktop:{supported:!!desktop,available:desktop?.available()??false,...desktopCapabilities(desktop?.transport)},
          }}
        })})
      }
      if (url===prefix+'/session-contracts') {
        return json<'sessionContracts'>(res,200,{surfaces:surfaceContracts.list({
          desktopLink:desktopLinks.view(), desktopConnecting:desktopLinks.pending,
        })})
      }
      const assignmentRead=/^\/api\/v2\/spaces\/([\w-]{1,100})\/members\/([\w-]{1,100})\/session-assignment$/.exec(url)
      if (assignmentRead) {
        const space=assignmentRead[1]!,member=assignmentRead[2]!
        const s=native.get(space,member)??native.root(member)
        if (!s) throw new CoreError('not_found',404)
        return json<'readSessionAssignment'>(res,200,connections.book.readAssignment({...s.binding,space_id:space}))
      }
      const surfaceList=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/conversations$/.exec(url)
      if (surfaceList) {
        return json<'surfaceConversations'>(res,200,await surfaceSessions.listConversations({
          platform:surfaceList[1]!, surface:surfaceList[2] as 'desktop'|'cli',
        }))
      }
      const surfaceStaged=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/attachments$/.exec(url)
      if (surfaceStaged) {
        return json<'surfaceStagedAttachments'>(res,200,surfaceSessions.stagedAttachments({
          platform:surfaceStaged[1]!, surface:surfaceStaged[2] as 'desktop'|'cli',
        }))
      }
      const surfaceApprovals=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/approvals$/.exec(url)
      if (surfaceApprovals) {
        return json<'surfaceApprovals'>(res,200,surfaceSessions.listApprovals({
          platform:surfaceApprovals[1]!, surface:surfaceApprovals[2] as 'desktop'|'cli',
        }))
      }
      const surfacePermissions=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/permissions$/.exec(url)
      if (surfacePermissions) {
        return json<'surfacePermissions'>(res,200,await surfaceSessions.listPermissions({
          platform:surfacePermissions[1]!, surface:surfacePermissions[2] as 'desktop'|'cli',
        }))
      }
      const modelRead=/^\/api\/v2\/members\/([\w-]{1,100})\/(models|usage)(?:\?(.*))?$/.exec(url)
      if (modelRead) {
        const params=new URLSearchParams(modelRead[3]??'')
        if (Object.keys(Object.fromEntries(params)).some(k=>k!=='space_id'&&k!=='refresh')) throw new CoreError('invalid_input',400)
        const member=modelRead[1]!,space=params.get('space_id')||null,platform=modelPlatform(member,space)
        if (modelRead[2]==='models') {
          const {session,from}=modelSession(member,space)
          return json<any>(res,200,{...await modelService.view({member_id:member,space_id:space,platform,refresh:params.get('refresh')==='1',from}),session})
        }
        return json<any>(res,200,await usageService.usage({member_id:member,space_id:space,platform,refresh:params.get('refresh')==='1',from:modelSession(member,space).from}))
      }
      const desktopModelRead=/^\/api\/v2\/desktop\/([a-z][a-z0-9_-]{0,30})\/models(?:\?(.*))?$/.exec(url)
      if (desktopModelRead) {
        const params=new URLSearchParams(desktopModelRead[2]??'')
        if (Object.keys(Object.fromEntries(params)).some(k=>k!=='native_id')) throw new CoreError('invalid_input',400)
        return json<any>(res,200,await desktopModelView(desktopModelRead[1]!,params.get('native_id')??''))
      }
      if (url===prefix+'/usage/limits') return json<any>(res,200,usageService.limits())
      if (url===prefix+'/quota') {
        await refresh()
        return json<'quota'>(res,200,{members:native.members('lobby').map(({member_id,quota,quota_guard}:MemberEntry)=>({member_id,quota,quota_guard}))})
      }
      if (url.startsWith(prefix+'/search?')) {
        const params=Object.fromEntries(new URLSearchParams(url.slice((prefix+'/search?').length)))
        if (Object.keys(params).some(k=>!['q','space_id','limit'].includes(k))) throw new CoreError('invalid_input',400)
        const {q,space_id,limit}=params
        const {messages}=ledger.search({q,space_id,limit:limit===undefined?undefined:Number(limit)})
        check(messages.every(messageView))
        return json<'search'>(res,200,{messages})
      }
      if (url === prefix + '/attention') return json<'listInbox'>(res,200,native.attention())
      if (url === prefix + '/spaces') {
        void refresh()
        return json<'listSpaces'>(res, 200, ledger.list())
      }
      if (url===prefix+'/board') return json<'getBoard'>(res,200,board.view())
      if (url===prefix+'/workbench') return json<'getWorkbench'>(res,200,claims.workbench())
      const work=/^\/api\/v2\/spaces\/([\w-]{1,100})\/work$/.exec(url)
      if (work) return json<'listWork'>(res,200,claims.list(work[1]))
      const nativeRead = /^\/api\/v2\/spaces\/([\w-]{1,100})\/native$/.exec(url)
      if (nativeRead) {
        ledger.space(nativeRead[1])
        return json<'native'>(res, 200, native.view(nativeRead[1]))
      }
      const removal=/^\/api\/v2\/spaces\/([\w-]{1,100})\/removal$/.exec(url)
      if (removal) return json<'roomRemoval'>(res,200,{removal:remover.look(removal[1])})
      const processRead=/^\/api\/v2\/spaces\/([\w-]{1,100})\/process(?:\/([\w-]{1,100})|(\?live=1))?$/.exec(url)
      if (processRead) {
        ledger.space(processRead[1])
        if (processRead[2]) return json<'readProcess'>(res,200,{process:processView(storage.db,processRead[1],processRead[2]),translator:local.state})
        return json<'listProcess'>(res,200,{items:processSummaries(storage.db,processRead[1],Boolean(processRead[3]))})
      }
      const fileRead=/^\/api\/v2\/spaces\/([\w-]{1,100})\/file\?([^#]*)$/.exec(url)
      if (fileRead) {
        ledger.space(fileRead[1])
        const {look,...asked}=Object.fromEntries(new URLSearchParams(fileRead[2])) as {look?:string;name:string}
        return json<'readNamedFile'>(res,200,{file:await namedFile(ledger as never,fileRead[1]!,asked,look!=='0')})
      }
      const stepRead=/^\/api\/v2\/spaces\/([\w-]{1,100})\/process\/([\w-]{1,100})\/([\w-]{1,100})$/.exec(url)
      if (stepRead) return json<'readProcessStep'>(res,200,{detail:processStep(storage.db,ledger.space(stepRead[1]).space_id,stepRead[2],stepRead[3]).detail})
      const one=/^\/api\/v2\/spaces\/([\w-]{1,100})\/messages\/([\w-]{1,100})$/.exec(url)
      if (one) {
        const message=ledger.message(one[1],one[2])
        check(messageView(message))
        return json<'readMessage'>(res,200,{message})
      }
      const match = /^\/api\/v2\/spaces\/([\w-]{1,100})\/snapshot(?:\?([^#]*))?$/.exec(url)
      if (match) return json<'snapshot'>(res, 200, ledger.snapshot(match[1],Object.fromEntries(new URLSearchParams(match[2]))))
    } else {
      const stage=/^\/api\/v2\/spaces\/([\w-]{1,100})\/attachments$/.exec(url)
      if (stage) {
        ledger.space(stage[1],true)
        const file=await upload(req)
        if (health.status !== 'running') throw new CoreError('draining',503)
        return json<'addAttachment'>(res,201,ledger.files.stage(stage[1],file))
      }
      const surfaceStage=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/attachments$/.exec(url)
      if (surfaceStage) {
        const { name, bytes } = await readSurfaceUpload(req)
        if (health.status !== 'running') {
          bytes.fill(0)
          throw new CoreError('draining',503)
        }
        return json<'surfaceAddAttachment'>(res,201,surfaceSessions.stageAttachment({
          platform:surfaceStage[1]!, surface:surfaceStage[2] as 'desktop'|'cli',
        },name,bytes))
      }
      const input = await readJSON(req)
      if (health.status !== 'running') throw new CoreError('draining', 503)
      if (url===prefix+'/schedules') {
        if (!object(input) || typeof input.action!=='string') throw new CoreError('invalid_input',400)
        const { action, ...fields } = input
        if (action==='create') {
          const result=schedules.create(fields)
          return json<any>(res,result.deduplicated?200:201,result)
        }
        if (['pause','resume','remove','retry','settle','update','run_now'].includes(action)) {
          return json<any>(res,200,schedules.control(action,fields))
        }
        throw new CoreError('invalid_input',400)
      }
      if (url===prefix+'/board') {
        if (!object(input)) throw new CoreError('invalid_input',400)
        const result=board.control(input)
        changed(ledger.space(result.message?.space_id ?? (result.item??result.work).space_id),result.message?'message':'native')
        native.schedule()
        return json<'controlBoard'>(res,200,result as any)
      }
      if (url===prefix+'/usage/limits') {
        if (!object(input) || !Object.keys(input).every(k=>['provider','amount','currency'].includes(k))) throw new CoreError('invalid_input',400)
        try {
          const limits=usageService.setBalanceLimit({provider:input.provider,amount:input.amount,currency:input.currency})
          void refreshAccountUsage()
          return json<any>(res,200,limits)
        } catch (error:any) {
          if ((error?.code??error?.message)==='invalid_input') throw new CoreError('invalid_input',400)
          throw error
        }
      }
      const desktopModelWrite=/^\/api\/v2\/desktop\/([a-z][a-z0-9_-]{0,30})\/models$/.exec(url)
      if (desktopModelWrite) {
        if (!object(input) || !Object.keys(input).every(k=>['native_id','provider','model','reasoningEffort'].includes(k)) ||
            typeof input.native_id!=='string' || !input.native_id || typeof input.provider!=='string' || typeof input.model!=='string' ||
            (input.reasoningEffort!==undefined && typeof input.reasoningEffort!=='string')) throw new CoreError('invalid_input',400)
        const desktop=desktops.get(desktopModelWrite[1]!)
        if(!desktop?.transport.setDesktopModel||!desktop.transport.desktopModels) throw new CoreError('not_found',404)
        try {
          await desktop.transport.setDesktopModel(input.native_id,{provider:input.provider,model:input.model,
            ...(typeof input.reasoningEffort==='string'?{reasoningEffort:input.reasoningEffort}:{})})
        } catch (error:any) {
          const code=error?.message
          if (code==='model_unavailable'||code==='effort_unavailable'||code==='model_readback_failed') throw new CoreError(code,409)
          throw new CoreError('control_failed',409)
        } finally {
          // A failed readback can still mean the model changed. Recheck at the next delivery.
          for(const session of native.sessions.values())session.invalidateDesktopImages?.(desktopModelWrite[1],input.native_id)
        }
        const view=await desktopModelView(desktopModelWrite[1]!,input.native_id)
        const s=view.selection as {provider?:string,model?:string,reasoningEffort?:string}|null
        if(!s||s.provider!==input.provider||s.model!==input.model||s.reasoningEffort!==(input.reasoningEffort??undefined)) throw new CoreError('model_readback_failed',409)
        return json<any>(res,200,view)
      }
      const modelWrite=/^\/api\/v2\/members\/([\w-]{1,100})\/models$/.exec(url)
      if (modelWrite) {
        if (!object(input) || !Object.keys(input).every(k=>['space_id','model','effort','provider','platform','refresh'].includes(k))) throw new CoreError('invalid_input',400)
        const member=modelWrite[1]!,space=typeof input.space_id==='string'&&input.space_id?input.space_id:null
        const platform=modelPlatform(member,space)
        if (input.platform!==undefined && input.platform!==platform) throw new CoreError('invalid_input',400)
        if (input.model!==null && typeof input.model!=='string') throw new CoreError('invalid_model',400)
        try {
          const {session,from,apply}=modelSession(member,space)
          const view=await modelService.choose({layer:space?'room':'member',member_id:member,space_id:space,platform,model:input.model??null,
            effort:typeof input.effort==='string'?input.effort:null,provider:typeof input.provider==='string'?input.provider:null,refresh:input.refresh===true,from})
          const {model,effort,provider}=view.effective
          // A running platform process cannot be told to forget a choice, so it is loaded anew before the next message.
          if(!model||!effort)for(const s of native.sessions.values())if(s.binding.member_id===member&&!s.carrier)s.stale=true
          if(apply&&(model||effort)){
            await apply({model,effort,provider}).catch(()=>{})
            for(const s of native.sessions.values())s.invalidateDesktopImages?.(platform,s.carrier?.nativeId)
          }
          usageService.forget?.({member_id:member,space_id:space})
          void usageService.usage({member_id:member,space_id:space,platform}).catch(()=>{})
          return json<any>(res,200,{...view,session})
        } catch (error:any) {
          if (['invalid_model','model_unavailable','effort_unavailable','invalid_input'].includes(error?.code??error?.message)) throw new CoreError(error.code??error.message,error.code==='model_unavailable'||error.code==='effort_unavailable'?409:400)
          throw error
        }
      }
      const surfaceConversations=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/conversations$/.exec(url)
      if (surfaceConversations) {
        if (!object(input)) throw new CoreError('invalid_input',400)
        const address={platform:surfaceConversations[1]!,surface:surfaceConversations[2] as 'desktop'|'cli'}
        const desktop=address.surface==='desktop' && desktops.get(address.platform)
        if(desktop) requireDesktopCapability(desktop.transport,'create')
        return json<'surfaceCreateConversation'>(res,201,await surfaceSessions.createConversation(address))
      }
      // The person opens one of a member's command-line sessions in the platform's desktop app to look at it there.
      const adopt=/^\/api\/v2\/members\/([\w-]{1,100})\/sessions\/([\w-]{1,100})\/desktop$/.exec(url)
      if (adopt) {
        const row=connections.book.get(adopt[2]!)
        if (!row||row.member_id!==adopt[1]||(row.domain??'cli')!=='cli') throw new CoreError('not_found',404)
        const transport=desktops.get(row.platform)?.transport
        if (!transport?.adopt||transport.canAdopt!==true) throw new CoreError('desktop_adopt_unsupported',409)
        await transport.adopt(row.session_ref)
        return json<'openSessionInDesktop'>(res,200,{opened:true})
      }
      const surfaceRename=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/conversations\/([A-Za-z0-9_-]{1,100})\/rename$/.exec(url)
      if (surfaceRename) {
        if (!object(input)) throw new CoreError('invalid_input',400)
        const desktop=surfaceRename[2]==='desktop' && desktops.get(surfaceRename[1]!)
        if(desktop) requireDesktopCapability(desktop.transport,'rename')
        return json<'surfaceRenameConversation'>(res,200,await surfaceSessions.renameConversation({
          platform:surfaceRename[1]!,surface:surfaceRename[2] as 'desktop'|'cli',
        },{conversationRef:surfaceRename[3]!,title:input.title as string}))
      }
      const surfaceMessages=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/conversations\/([A-Za-z0-9_-]{1,100})\/messages$/.exec(url)
      if (surfaceMessages) {
        if (!object(input)) throw new CoreError('invalid_input',400)
        return json<'surfaceSendText'>(res,200,await surfaceSessions.sendText({
          platform:surfaceMessages[1]!,surface:surfaceMessages[2] as 'desktop'|'cli',
        },{
          conversationRef:surfaceMessages[3]!,clientRequestId:input.clientRequestId as string,text:input.text as string,
          ...(input.attachmentIds === undefined ? {} : { attachmentIds: input.attachmentIds as string[] }),
        }))
      }
      const surfacePermissionWrite=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/conversations\/([A-Za-z0-9_-]{1,100})\/permission$/.exec(url)
      if (surfacePermissionWrite) {
        if (!object(input)) throw new CoreError('invalid_input',400)
        return json<'surfaceWritePermission'>(res,200,await surfaceSessions.writePermission({
          platform:surfacePermissionWrite[1]!, surface:surfacePermissionWrite[2] as 'desktop'|'cli',
        },{ conversationRef:surfacePermissionWrite[3]!, preset:input.preset as 'request_review' }))
      }
      if (url === '/api/v2/desktop/members') {
        throw new CoreError('not_found',404)
      }
      if(url===prefix+'/customization'){
        if(!object(input)) throw new CoreError('invalid_input',400)
        const result=ledger.customization.write(input)
        connections.book.wakeForCustomization(result.override?.member_id??null)
        return json<'writeSessionCustomization'>(res,200,result as any)
      }
      if(url===prefix+'/customization/clear'){
        if(!object(input)) throw new CoreError('invalid_input',400)
        const result=ledger.customization.clear(input)
        connections.book.wakeForCustomization(typeof input.member_id==='string'?input.member_id:null)
        return json<'clearSessionCustomization'>(res,200,result as any)
      }
      const desktopMemberDisconnect = /^\/api\/v2\/desktop\/members\/([A-Za-z0-9_-]{1,100})\/disconnect$/.exec(url)
      if (desktopMemberDisconnect) {
        throw new CoreError('not_found',404)
      }
      const desktopMemberUseCli = /^\/api\/v2\/desktop\/members\/([A-Za-z0-9_-]{1,100})\/use-cli$/.exec(url)
      if (desktopMemberUseCli) {
        throw new CoreError('not_found',404)
      }
      const assignmentWrite=/^\/api\/v2\/spaces\/([\w-]{1,100})\/members\/([\w-]{1,100})\/session-assignment(\/cancel)?$/.exec(url)
      if (assignmentWrite) {
        if (!object(input)) throw new CoreError('invalid_input',400)
        const space=assignmentWrite[1]!,member=assignmentWrite[2]!
        const s=native.get(space,member)??native.root(member)
        if (!s) throw new CoreError('not_found',404)
        const binding={...s.binding,space_id:space}
        if (assignmentWrite[3]) return json<'cancelSessionAssignment'>(res,200,connections.book.cancelAssignment(binding,input))
        return json<'setSessionAssignment'>(res,200,connections.book.setAssignment(binding,input))
      }
      const pinNew=/^\/api\/v2\/spaces\/([\w-]{1,100})\/members\/([\w-]{1,100})\/session-pin-new$/.exec(url)
      if (pinNew) {
        if (!object(input)) throw new CoreError('invalid_input',400)
        const space=pinNew[1]!,member=pinNew[2]!
        const s=native.get(space,member)??native.root(member)
        if (!s) throw new CoreError('not_found',404)
        return json<'sessionPinNew'>(res,200,await connections.book.pinNew({...s.binding,space_id:space},input) as any)
      }
      const surfaceDiscard=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/attachments\/([A-Za-z0-9_-]{1,100})\/discard$/.exec(url)
      if (surfaceDiscard) {
        if (!object(input)) throw new CoreError('invalid_input',400)
        return json<'surfaceDiscardAttachment'>(res,200,surfaceSessions.discardAttachment({
          platform:surfaceDiscard[1]!, surface:surfaceDiscard[2] as 'desktop'|'cli',
        },surfaceDiscard[3]!))
      }
      const surfaceAnswer=/^\/api\/v2\/surfaces\/([a-z][a-z0-9_-]{0,30})\/(desktop|cli)\/approvals\/([A-Za-z0-9_-]{1,100})\/answer$/.exec(url)
      if (surfaceAnswer) {
        if (!object(input)) throw new CoreError('invalid_input',400)
        // Internal HTTP test channel only; no CoreCall/preload method answers approvals.
        const approval = await surfaceSessions.answerApproval({
          platform:surfaceAnswer[1]!, surface:surfaceAnswer[2] as 'desktop'|'cli',
        },{ itemId:surfaceAnswer[3]!, answer:input.answer as 'allow'|'deny' })
        res.writeHead(200,{ 'Content-Type':'application/json; charset=utf-8' })
        res.end(JSON.stringify(approval))
        return
      }
      const memoryChange=/^\/api\/v2\/memories\/([\w-]{1,100})\/change$/.exec(url)
      if (memoryChange) {
        if (!object(input)) throw new CoreError('invalid_memory',400)
        if (input.action==='share'||input.action==='forget') throw new CoreError('trusted_only',403)
        const result=memory.change(memoryChange[1],input)
        if (!result.deduplicated) changed(ledger.space('lobby'),'memory')
        return json<'changeMemory'>(res,200,result)
      }
      const deny=/^\/api\/v2\/session-access\/([\w-]{1,100})\/deny$/.exec(url)
      if (deny) return json<'denySession'>(res,200,connections.book.decide('deny',{request_id:deny[1]}))
      const talk=/^\/api\/v2\/spaces\/([\w-]{1,100})\/discussion\/stop$/.exec(url)
      if (talk) {
        ledger.space(talk[1],true)
        const stopped=native.talk.stop(talk[1])
        if (stopped) { changed(ledger.space(talk[1]),'native');native.schedule() }
        return json<'stopDiscussion'>(res,200,{stopped})
      }
      const translate=/^\/api\/v2\/spaces\/([\w-]{1,100})\/process\/([\w-]{1,100})\/([\w-]{1,100})\/translate$/.exec(url)
      if (translate) {
        const {text,detail}=processStep(storage.db,ledger.space(translate[1]).space_id,translate[2],translate[3])
        return json<'translateProcess'>(res,200,{text:await translations.of(translate[3],detail?.text??text,ledger.language)})
      }
      if (url===prefix+'/translator/install'||url===prefix+'/translator/remove') {
        if (url.endsWith('install')) local.install(); else local.remove()
        return json<'installTranslator'>(res,200,{translator:local.state})
      }
      if (url===prefix+'/process/clear') return json<'clearProcess'>(res,200,{cleared:Number(clearProcess(storage.db))})
      if (url===prefix+'/settings') {
        if (!object(input)) throw new CoreError('invalid_settings',400)
        return json<'updateSettings'>(res,200,settingsView(preferences.save(input)))
      }
      const turn = /^\/api\/v2\/spaces\/([\w-]{1,100})\/turns$/.exec(url)
      if (turn) {
        ledger.space(turn[1], true)
        const legacy = agy && !bindings && native.sessions.values().next().value
        if (!legacy) throw new CoreError('no_live_member', 409)
        const result = legacy.submit(turn[1], input)
        return json<'turn'>(res, result.deduplicated ? 200 : 201, result)
      }
      if (url === prefix + '/rooms') {
        const result=ledger.createRoom(input)
        if (!result.deduplicated) {
          changed(result.space,'created')
          if (result.space.source) changed(ledger.space(result.space.source.space_id),'source')
        }
        return json<'createRoom'>(res,result.deduplicated?200:201,result)
      }
      const action=/^\/api\/v2\/spaces\/([\w-]{1,100})\/(read|edit|invite|join|leave|pause|resume|archive|reopen)$/.exec(url)
      if (action) {
        const [,id,op]=action
        const result=op==='read'?ledger.read(id,input):ledger.changeRoom(id,op,input)
        changed(result.space,op)
        native.schedule()
        return json<'updateSpace'>(res,200,result)
      }
      const discard=/^\/api\/v2\/spaces\/([\w-]{1,100})\/attachments\/([\w-]{1,100})\/discard$/.exec(url)
      if (discard) return json<'discardAttachment'>(res,200,fromJs<'discardAttachment'>(ledger.files.discard(discard[1],discard[2])))
      const withdraw=/^\/api\/v2\/spaces\/([\w-]{1,100})\/messages\/([\w-]{1,100})\/withdraw$/.exec(url)
      if (withdraw) {
        if (!object(input) || Object.keys(input).length) throw new CoreError('invalid_input',400)
        const result=ledger.withdraw(withdraw[1],withdraw[2])
        if (!result.deduplicated) {
          changed(ledger.space(withdraw[1]),'withdraw')
          native.schedule()
        }
        return json<'withdrawMessage'>(res,200,fromJs<'withdrawMessage'>(result))
      }
      const interject=/^\/api\/v2\/spaces\/([\w-]{1,100})\/messages\/([\w-]{1,100})\/interject$/.exec(url)
      if (interject) {
        if (!object(input) || Object.keys(input).some(name=>name!=='member_id')) throw new CoreError('invalid_input',400)
        const results=native.interject.send(interject[1],interject[2],input.member_id)
        changed(ledger.space(interject[1]!),'native')
        return json<'interjectMessage'>(res,200,{results})
      }
      const closed=/^\/api\/v2\/spaces\/([\w-]{1,100})\/messages\/([\w-]{1,100})\/dismiss$/.exec(url)
      if (closed) {
        const {message,space}=ledger.dismiss(closed[1],closed[2])
        changed(space,'question')
        return json<'dismissQuestion'>(res,200,fromJs<'dismissQuestion'>({message}))
      }
      if (url === prefix + '/spaces') {
        const { space, created } = ledger.direct(input)
        if (created) stream.changed(space, 'created')
        return json<'openDirect'>(res, created ? 201 : 200, { space })
      }
      const match = /^\/api\/v2\/spaces\/([\w-]{1,100})\/(message|task)s$/.exec(url)
      if (match) {
        const [, id, kind] = match
        if (kind==='message' && (!object(input)||input.local_only!==true)) connections.prepare(id)
        // submit checks space access and archival before it validates the payload.
        const result = ledger.submit(id, kind, input)
        if (!result.deduplicated) {
          stream.changed(ledger.space(id), kind)
          native.schedule()
        }
        return json<'postMessage' | 'registerTask'>(res, result.deduplicated ? 200 : 201, fromJs<'postMessage' | 'registerTask'>(result))
      }
    }
    throw new CoreError('not_found', 404)
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    route(req, res).catch(err => {
      if (res.headersSent || res.destroyed) return res.destroy()
      const safe = err instanceof CoreError ? err : new CoreError('internal_error')
      json<'error'>(res, safe.status, { error: safe.message, field:'field' in safe && typeof safe.field==='string'?safe.field:undefined })
    })
  })
  try {
    connections.restore(bindings??(agy?[agy]:[]))
    server.listen(0, loopback)
    await once(server, 'listening')
    const address=server.address()
    if (!address || typeof address==='string') throw new CoreError('startup_failed')
    keys.port = address.port
    ledger.catchUp()
    native.start()
    for (const platform of linkChoices.all()) desktops.get(platform)?.link.restore()
  } catch (err) {
    clearTimeout(catchUp)
    clearInterval(ownTimer)
    plugins.close()
    for(const desktop of desktops.values()) desktop.close()
    stream.stop(health)
    storage.close()
    throw err
  }
  const quotaTimer=setInterval(()=>{void refresh().catch(()=>{});void refreshAccountUsage()},60000)
  quotaTimer.unref()
  const organizerTimer=setInterval(()=>{try{memory.organizer?.tick()}catch{}},60000)
  organizerTimer.unref()
  try{memory.organizer?.tick()}catch{}
  schedules.reach={connect:(space)=>connections.prepare(space),
    heard:(message)=>Boolean(ledger.db.prepare('SELECT 1 FROM deliveries WHERE message_id=? AND wake IS NOT NULL').get(message))}
  const runSchedules=()=>{
    let results:any[]=[]
    try { results=schedules.tick() } catch { return results }
    for (const space of new Set(results.filter((one)=>one.message_id).map((one)=>one.space_id))) {
      try { changed(ledger.space(space),'message') } catch {}
    }
    if (results.some((one)=>one.result==='delivered')) native.schedule()
    return results
  }
  const scheduleTimer=setInterval(runSchedules,15000)
  scheduleTimer.unref()
  try{runSchedules()}catch{}
  let closing:Promise<unknown>|undefined
  return { keys, schedules, async command(msg:Command) {
    if (health.status !== 'running' || msg.instance_id !== keys.instance_id) throw new CoreError('forbidden', 403)
    if (msg.type==='language.set') {
      if (!isLanguage(msg.language)) throw new CoreError('invalid_input',400)
      if (ledger.language!==msg.language) {
        ledger.language=msg.language
        changed(ledger.space('lobby'),'settings')
      }
      return {language:ledger.language}
    }
    if (msg.type==='archive.place') {
      if (typeof msg.dir!=='string'||!isAbsolute(msg.dir)||!archive) throw new CoreError('invalid_input',400)
      archive.move(msg.dir); archive.advance(ledger.language)
      return {ok:true}
    }
    if (msg.type==='desktop.link') {
      const link=desktops.get(String(msg.platform))?.link
      if(!link) throw new CoreError('unsupported_platform',409)
      const done=waitDesktopLink ? link.changeAndWait(msg) : link.change(msg)
      // Both move the switch before they return; a refused one leaves it, and so what is remembered, as it was.
      linkChoices.set(String(msg.platform),link.view().enabled)
      if (!link.view().enabled) desktops.get(String(msg.platform))?.transport.turnedOff?.()
      return done
    }
    // From the shell only: whom the user lets in where, and what a room is for.
    if (msg.type==='place.set'||msg.type==='room.money') {
      const result=msg.type==='place.set'?places.set(msg):places.setMoney(msg)
      if (msg.type==='place.set'&&msg.on===true) connections.prepare(msg.space_id)
      changed(ledger.space(msg.space_id),'binding')
      native.schedule()
      return result
    }
    // The person wants to say something in a conversation that waits for Pivoom. It waits again once that is answered.
    if (msg.type==='conversation.release') {
      const session=native.get(String(msg.space_id),String(msg.member_id))??native.root(String(msg.member_id))
      if (session?.binding.platform!=='workbuddy') throw new CoreError('unsupported_platform',409)
      if (!workBuddy.release(session.binding.session_ref)) throw new CoreError('not_waiting',409)
      return {status:'done'}
    }
    // The user installed something while Pivoom runs: the shell looked again and says where the programs are now.
    if (msg.type==='platform.paths') {
      const paths=msg.paths
      if (!object(paths)||!Object.values(paths).every(p=>typeof p==='string')) throw new CoreError('invalid_input',400)
      if (provider instanceof Platforms) provider.paths=paths as Record<string,string>
      useLauncher(paths as Record<string,string>)
      for(const session of native.sessions.values()) session.foundAgain?.()
      return {status:'done'}
    }
    // From the shell only, never over HTTP. Kept in memory; not one word of it goes into a record or an event.
    if (msg.type==='usage.key') {
      if (!usageService.setKey(msg.provider,msg.key)) throw new CoreError('invalid_input',400)
      void refreshAccountUsage()
      return {status:'done'}
    }
    if (msg.type==='browser.result') {
      browser?.answered(msg.id,msg.result)
      return {status:'done'}
    }
    if (msg.type==='browser.news') {
      if (!browser?.news(msg.space_id,msg.member_id,msg.items)) throw new CoreError('member_away',409)
      changed(ledger.space(msg.space_id as string),'message')
      return {status:'done'}
    }
    if (msg.type==='work.control') {
      const result=claims.control(msg)
      changed(ledger.space(result.space_id),'native')
      return result
    }
    if (['memory.change','memory.settings'].includes(msg.type)) {
      const result=msg.type==='memory.change'?memory.change(msg.id,msg,true):memory.settings(msg)
      changed(ledger.space('lobby'),'memory')
      return result
    }
    if (msg.type==='room.visibility') {
      const result=ledger.setVisibility(msg.space_id,msg.visibility,msg.revision)
      changed(result.space,'visibility')
      native.schedule()
      return {visibility:result.space.visibility}
    }
    if (msg.type==='room.delete') {
      const gone=await remover.remove(msg.space_id,msg.revision)
      changed(gone.head,'deleted')
      if (gone.source) changed(gone.source,'source')
      return {space_id:gone.space_id}
    }
    if (msg.type==='member.connect') {
      const member=await connections.command(msg)
      const platform=native.root(member.member_id)?.binding.platform
      if (platform) void plugins.ensure(platform)
      return member
    }
    if (msg.type==='folder.set') {
      const result=await connections.command(msg)
      changed(ledger.space(msg.space_id),'folder')
      native.schedule()
      return result
    }
    if (['member.disconnect','member.renew','platform.sessions','session.allow','session.revoke','session.assign','customization.write'].includes(msg.type)) return connections.command(msg)
    return native.command(msg)
  }, close() {
    if (!closing) {
      health.status = 'draining'
      clearTimeout(catchUp)
      plugins.close()
      unwatchWorkBuddy()
      browser?.close()
      local.close()
      clearInterval(ownTimer)
      for(const desktop of desktops.values()) desktop.close()
      stream.stop(health)
      clearInterval(quotaTimer)
      clearInterval(organizerTimer)
      clearInterval(scheduleTimer)
      preferences.close()
      if (!factory && !quota) closeQuota()
      closing = Promise.all([connections.close(),native.close(), new Promise<void>(resolve => {
        const timer = setTimeout(() => server.closeAllConnections(), 1000)
        server.close(() => { clearTimeout(timer); resolve() })
      })]).finally(() => storage.close())
    }
    return closing
  } }
}
