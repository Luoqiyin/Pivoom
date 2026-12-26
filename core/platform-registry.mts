import type { DesktopService } from './desktop-link.mts'

export type CliContext={title?:string,root:string,executable:string,cwd:string,signal:AbortSignal}
export type CliRow={session_ref:string,cwd:string,title?:string,last_used?:string|number,created_at?:string|number,busy?:boolean,unavailable?:boolean}
export interface CliProvider {
  executable?(root:string,configured?:string):string|undefined
  list(ctx:CliContext):Promise<CliRow[]>
  create(ctx:CliContext):Promise<{session_ref:string,cwd:string}>
  inspect?(ctx:CliContext,row:{session_ref:string,cwd:string}):Promise<'idle'|'busy'|'unknown'|'unavailable'>
  adapter(binding:any,callbacks:any):any // load/prompt/steer/cancel/close，沿用现有 Native 回调
  guard?(root:string,cwd:string):void
  verifyTier?:boolean
  exclusiveWriter?:boolean
  requireAskFirst?:boolean
  /** What this platform needs inside a project folder before it works there; `release` takes it back. */
  project?:{ready(folder:string):boolean,prepare(folder:string):void,release(folder:string):void}
  select?:boolean
  limits?:string[]
  /** The platform's terms do not allow everything: its members take part only where the user lets them in (places.mts). */
  optIn?:boolean
  /** For a platform whose sessions come and go outside Pivoom: whether this one can be reached now. */
  live?(cwd:string,sessionRef:string):boolean
  /** Whether one is there that belongs to no member yet. */
  free?(root:string):boolean
}
export type DesktopRow={nativeId:string,title:string|null,state:'idle'|'busy'|'waiting'|'unavailable'|'unknown',workspace?:string|null,createdAt?:string|null,lastUsedAt?:string|null}
/** What a member's turn should run on. null leaves that part to the conversation. */
export type TurnChoice={model:string|null,effort:string|null,provider:string|null}
/** `usage_limit`: refused for want of quota. The same request goes on by itself once there is some again. */
export type DesktopResult={state:'replied'|'failed'|'withheld'|'unknown',reason?:string|null,replyText?:string,used?:{model:string|null,effort:string|null,provider?:string|null}}
// first_message: a conversation handed to the desktop app runs nothing until the person sends it one line there.
export type NativeWait = {nativeId:string,clientRequestId:string,kind:'approval'|'question'|'first_message'}
export type NativeApproval = {
  nativeId:string; clientRequestId:string; itemId:string
  tool:string; kind:string; title:string; locations?:{path:string}[]; cwd?:string
  /** Pre-dialog policy check only. A person can answer only at the platform's actual ask. */
  policyOnly?:boolean
}
export type NativeAnswer='answered'|'stale'|'unknown'
export type ImageInput = 'supported'|'image_model_unsupported'|'image_transport_unsupported'|'image_unknown'
/** A turn that began in the platform's own window: the person's words there, or something finished in the background. */
export type OwnWork={nativeId:string,id:string,state:'running'|'completed'|'failed'|'cancelled'|'unknown',startedAt:string,endedAt:string|null,items:import('./process-writer.mts').ProcessItem[]}
export interface DesktopTransport {
  /** Called only for the authorized session, before claiming its batch. Text-only by default. */
  imageInput?(nativeId:string):Promise<ImageInput>
  /** Existing transports support both operations unless explicitly disabled. */
  readonly canCreate?:boolean
  readonly canRename?:boolean
  /** Opens one of the platform's command-line sessions in its desktop app. Off unless a transport says so. */
  readonly canAdopt?:boolean
  adopt?(nativeId:string):Promise<void>
  /** Read only. A null result withdraws any notice for this send. */
  nativeWait?(clientRequestId:string):NativeWait|null
  /** Puts Pivoom's own plugin into the platform, where the desktop link needs one. Harmless to call again. */
  installPlugin?():Promise<import('./desktop-plugins.mts').PluginOutcome>
  /** What a turn at work said and did, newest state of each entry; null when nothing is new. Asked a few times a second, and once more with last set when the turn ended. */
  process?(nativeId:string,clientRequestId:string,last?:boolean):import('./process-writer.mts').ProcessItem[]|null
  /** The same for turns Pivoom did not start. Absent: the platform does not tell of them. */
  own?():OwnWork[]
  service:DesktopService // core/desktop-link.mts，开关控制生命周期
  nativeApprovalPolicy:'notify_only'|'managed'|'shared'
  nativeApprovals?(clientRequestId:string):NativeApproval[]
  answerNative?(clientRequestId:string,itemId:string,allow:boolean):Promise<NativeAnswer>
  availability():boolean
  /** What the link says while it is on and the program is not there to be spoken to. */
  readonly awayReason?:'app_not_running'|'no_conversation'
  /** The user turned the link off, rather than Pivoom closing. */
  turnedOff?():void
  inventory():Promise<DesktopRow[]>
  create(title:string,language?:import('./language.mts').Language):Promise<DesktopRow>
  rename(nativeId:string,title:string):Promise<void>
  /** How a choice of model reaches a conversation: for that turn alone, or by changing the conversation. Absent: it cannot. */
  readonly takesModel?:'turn'|'session'
  send(input:{nativeId:string,text:string,choice?:TurnChoice,images?:import('./local-rpc.mts').Image[],language?:import('./language.mts').Language,clientRequestId:string,memberOrigin:{attemptId:string,messageId:string,spaceId:string,memberId:string,bindingRev:number,policyRev:number}}):Promise<DesktopResult>
  /** Words for a turn already at work, taken in at its next step; nothing under way is broken off. Settles by the time
   *  that turn has ended: in, returned (it surely never got there), or unsure. Absent: the platform takes none. */
  steer?(input:{nativeId:string,clientRequestId:string,noteId:string,text:string,images?:import('./local-rpc.mts').Image[],language?:import('./language.mts').Language}):Promise<'in'|'returned'|'unsure'>
  /** Where the plugin now running in the platform is too old for it: restart. */
  steers?(nativeId:string,pictures?:boolean):true|'restart'
  /** How much a conversation still has running in the background, for the user to see. */
  background?(nativeId:string):number
  watch(listener:(connected:boolean)=>void):()=>void
  cancel(clientRequestId:string):void|Promise<void>
  setPermission?(nativeId:string):Promise<void>
  /** Native desktop session's own model catalog/current selection. Only platforms exposing a session-scoped selector implement these. */
  desktopModels?(nativeId:string):Promise<{groups:unknown[],selection:unknown}>
  applyModel?(nativeId:string,choice:TurnChoice):Promise<unknown>
  setDesktopModel?(nativeId:string,selection:{provider:string,model:string,reasoningEffort?:string}):Promise<{selection:unknown}>
}

// Trusted startup modules register once. Mutable desktop state belongs to a host.
export type DesktopFactory = (options:{dataDir:string})=>DesktopTransport
export const platformNames=new Map([['codex','Codex'],['agy','Antigravity'],['claude','Claude Code'],['dsh','DeepSeek Harness']])
const cli = new Map<string,CliProvider>()
const desktops = new Map<string,DesktopFactory>()
function register<T>(map:Map<string,T>,platform:string,value:T) {
  if (!/^[a-z][a-z0-9_-]{0,30}$/.test(platform)||map.has(platform)) throw Error('invalid_platform_registration')
  if(!platformNames.has(platform)) platformNames.set(platform,platform)
  map.set(platform,value)
}
export function registerCli(platform:string,provider:CliProvider) { register(cli,platform,provider) }
export function registerDesktop(platform:string,factory:DesktopFactory) {
  register(desktops,platform,factory)
}
export const cliProvider=(platform:string)=>cli.get(platform)
// Host-owned adapters can capture dependencies without exposing them to other factories.
export function desktopFactories(platform:string,factory:DesktopFactory) {
  const factories=new Map(desktops)
  register(factories,platform,factory)
  return factories
}
