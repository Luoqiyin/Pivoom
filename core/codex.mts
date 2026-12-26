/// <reference lib="es2024.promise" />
import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import type { NativePermissions, Tier } from '../shared/core.mts'
import type { Callbacks, Fields, Frame, Image, Launch, RpcConfig } from './local-rpc.mts'
import { LocalRpc, isObject } from './local-rpc.mts'
import { approval } from './codex-approval.mts'
import { tiers } from './permissions.mjs'

type Permissions = Extract<NativePermissions,{sandbox:unknown}>
type Turn = {id:string,status?:string,items?:Fields[],spent?:boolean}
type TurnResult = {noEffects?:boolean,stopReason?:string,usage?:{totalTokens:number}}
type Active = {
  attempt:string, wire:string, text:string, turn?:string, finished?:boolean, effectPossible?:boolean, asked?:Set<unknown>, answer?:string,
  tokens?:number, seen?:Set<string>,
  changes:Map<string,unknown>, notes:Set<string>, hooks:Set<string>, endedHooks:Set<string>, early:[string,Fields][],
  done:PromiseWithResolvers<TurnResult>,
  started:PromiseWithResolvers<string|null>, observed:PromiseWithResolvers<Turn>
}

function object(value:unknown):Fields {
  if (!isObject(value)) throw Error('rpc_error')
  return value
}
function rows(value:unknown): Fields[] {
  if (!Array.isArray(value) || !value.every(isObject)) throw Error('rpc_error')
  return value
}
/** The account has no quota left. Other limits, such as a spending cap, do not come back with time. */
const quotaSpent=(error:unknown)=>isObject(error) && error.codexErrorInfo==='usageLimitExceeded'

function turnOf(value:unknown):Turn {
  const turn=object(value)
  if (typeof turn.id!=='string' || !turn.id) throw Error('missing_turn')
  return {id:turn.id,status:typeof turn.status==='string'?turn.status:undefined,spent:quotaSpent(turn.error),
    items:turn.items==null?undefined:rows(turn.items)}
}
function memberOf<const T extends string>(value:unknown, values:readonly T[]):value is T {
  return values.some(v=>v===value)
}
function readPermissions(tier:Tier, response:Fields):Permissions {
  const { approvalPolicy, approvalsReviewer } = response
  const sandbox = isObject(response.sandbox)?response.sandbox:{}
  const kind = new Map<string,Permissions['sandbox']>([['readOnly','read-only'],['dangerFullAccess','danger-full-access'],
    ['workspaceWrite','workspace-write'],['externalSandbox','external-sandbox']]).get(typeof sandbox.type==='string'?sandbox.type:'') ?? null
  const verified = (tier === 'full' ? kind === 'danger-full-access'
    : kind === 'read-only' && sandbox.networkAccess === false) &&
    approvalPolicy === 'on-request' && approvalsReviewer === 'user'
  // Only expose permission fields, never the thread, local paths or config.
  return {
    status: verified ? 'verified' : 'mismatch', applied_tier: verified ? tier : null,
    sandbox: kind, network_access: kind === 'danger-full-access' ? true :
      typeof sandbox?.networkAccess === 'boolean' ? sandbox.networkAccess : null,
    approval_policy: memberOf(approvalPolicy,['on-request','on-failure','untrusted','never']) ? approvalPolicy : null,
    approvals_reviewer: memberOf(approvalsReviewer,['user','auto_review','guardian_subagent']) ? approvalsReviewer : null,
  }
}

const input = (text:string, images:Image[] = []) => [{ type:'text', text, text_elements:[] },
  ...images.map(({mimeType,data})=>({type:'image',url:'data:'+mimeType+';base64,'+data}))]
const final = (item:Fields):item is Fields & {text:string} => typeof item.text==='string' && item.type === 'agentMessage' && item.phase === 'final_answer'
// One app-server owns one explicitly selected, idle, exclusive thread. No
// thread discovery, global queue drain, thread creation or global config edits.
export class CodexClient extends LocalRpc {
  readonly threadId:string
  nativePermissions:Permissions|null = null
  readonly imageSupportSource='model'
  imageSupport:boolean|null = null
  active:Active|null = null
  appliedChoice = ''

  constructor(config:RpcConfig, callbacks:Callbacks, launch?:Launch) {
    super(config, callbacks, ['app-server','--listen','stdio://'], launch)
    this.threadId = config.session_ref
  }

  // A separate app-server reports notLoaded even for an active desktop turn.
  // Only the native writer acquisition on resume arbitrates between processes.
  readonly releaseWriterWhenIdle = true
  writerActive = false
  protected override rpcError(method:string,error:Fields):Error {
    if (method==='thread/resume' && error.code===-32600 &&
        error.message==='thread '+this.threadId+' already has an active writer') {
      return Error('thread_writer_busy')
    }
    return super.rpcError(method,error)
  }

  async readThread(threadId:string) {
    const {thread}=object(await this.request('thread/read',{threadId,includeTurns:true}))
    if (!isObject(thread) || thread.id!==threadId) throw Error('thread_not_exclusive')
    return {cwd:thread.cwd,status:isObject(thread.status)?thread.status.type:null,turns:rows(thread.turns)}
  }

  async queue(threadId:string) {
    return rows(object(await this.request('thread/queue/list',{threadId})).data)
  }

  async load(tier:Tier = 'limited') {
    this.nativePermissions = null
    if (!tiers.includes(tier)) throw Error('native_permission_mismatch')
    await this.request('initialize',{clientInfo:{name:'pivoom',title:'Pivoom',version:'0.2'},
      capabilities:{experimentalApi:true}})
    this.send({method:'initialized',params:{}})
    const threadId = this.threadId
    const thread = await this.readThread(threadId)
    if (typeof thread.cwd!=='string' || !memberOf(thread.status,['idle','notLoaded']) ||
        realpathSync.native(thread.cwd) !== realpathSync.native(this.config.cwd) ||
        thread.turns.some(t=>t.status === 'inProgress')) throw Error('thread_not_exclusive')
    // Loading a thread can consume queued work. Never resume over a pre-existing queue.
    if ((await this.queue(threadId)).length) throw Error('occupied_queue')
    // A permission hook answers before the request gets here. Skip the user's
    // own ones for this thread only. Managed hooks and all other events stay.
    const hooks = (await this.permissionHooks({cwds:[this.config.cwd]}) ?? []).filter(h=>!h.isManaged)
    if (this.callbacks.canLoad && !this.callbacks.canLoad()) throw Error('stale_binding')
    const choice = this.callbacks.modelChoice?.() ?? null
    const override:Fields = {...(choice?.model?{model:choice.model}:{}),...(choice?.provider?{modelProvider:choice.provider}:{})}
    if (choice?.effort) override.config = {model_reasoning_effort:choice.effort}
    let resumed:Fields
    try {
      resumed = object(await this.request('thread/resume',{
        threadId, sandbox:tier === 'full' ? 'danger-full-access' : 'read-only',
        approvalPolicy:'on-request', approvalsReviewer:'user',
        ...(hooks.length && {config:{hooks:{state:Object.fromEntries(hooks.map(h=>[h.key,{enabled:false}]))}}}),
        ...override,
        ...(choice?.effort && hooks.length ? {config:{model_reasoning_effort:choice.effort,hooks:{state:Object.fromEntries(hooks.map(h=>[h.key,{enabled:false}]))}}} : {}),
      }))
    } catch (error) {
      if (choice?.model || choice?.effort) { this.callbacks.modelRejected?.(); throw Error('model_apply_failed') }
      throw error
    }
    if (!isObject(resumed.thread) || resumed.thread.id !== threadId ||
        (isObject(resumed.thread.status) && resumed.thread.status.type === 'active')) throw Error('wrong_thread')
    this.nativePermissions = readPermissions(tier,resumed)
    if (this.nativePermissions.status !== 'verified') throw Error('native_permission_mismatch')
    this.appliedChoice = choice?.model || choice?.effort ? `${choice?.provider??''}\0${choice?.model??''}\0${choice?.effort??''}` : ''
    if (this.appliedChoice) {
      if (choice?.model && resumed.model !== choice.model) { this.callbacks.modelRejected?.(); throw Error('model_apply_failed') }
      if (choice?.provider && resumed.modelProvider && resumed.modelProvider !== choice.provider) { this.callbacks.modelRejected?.(); throw Error('model_apply_failed') }
    }
    this.callbacks.modelObserved?.({model:typeof resumed.model==='string'?resumed.model:null,
      provider:typeof resumed.modelProvider==='string'?resumed.modelProvider:null,
      effort:typeof resumed.reasoningEffort==='string'?resumed.reasoningEffort:null})
    this.imageSupport=null
    if (resumed.model) {
      const catalog=await this.request('model/list',{limit:100,includeHidden:true,
        ...(resumed.modelProvider?{modelProvider:resumed.modelProvider}:{})}).catch(()=>null)
      const model=isObject(catalog) && Array.isArray(catalog.data)
        ? catalog.data.filter(isObject).find(m=>m.model===resumed.model || m.id===resumed.model) : undefined
      if (Array.isArray(model?.inputModalities)) this.imageSupport=model.inputModalities.includes('image')
    }
    const left = await this.permissionHooks({threadId})
    this.nativePermissions.asks = !left ? null : left.length ? 'other_tool' : 'always'
    for (const turn of thread.turns) {
      const items=rows(turn.items)
      if (turn.status === 'interrupted' || turn.status === 'failed') {
        const first = items.find(i=>i.type === 'userMessage')
        if (typeof first?.clientId==='string' && first.clientId && Array.isArray(first.content) && first.content.length===1 &&
            isObject(first.content[0]) && first.content[0].type==='text' && typeof first.content[0].text==='string') {
          this.callbacks.recovered?.(first.clientId,first.content[0].text,quotaSpent(turn.error)?'usage_limit':turn.status)
        }
      }
      for (const item of items) {
        if (item.type === 'userMessage') this.user(item)
        if (turn.status === 'completed' && final(item)) this.text('agent_message_chunk',item.text)
      }
    }
    if ((await this.queue(threadId)).length) throw Error('occupied_queue')
  }

  // Null when this version cannot list them. Keys and paths stay in here.
  async permissionHooks(scope:Fields) {
    const result = await this.request('hooks/list',scope).catch(()=>null)
    if (!isObject(result) || !Array.isArray(result.data)) return null
    return rows(result.data).flatMap(entry=>rows(entry.hooks ?? []))
      .filter((h):h is Fields & {key:string}=>h.eventName === 'permissionRequest' && h.enabled===true && typeof h.key === 'string')
  }

  text(sessionUpdate:string,text:string) {
    this.callbacks.update({sessionUpdate,content:{type:'text',text}})
  }

  user(item:Fields) {
    const [first,...rest]=rows(item.content??[])
    if (first?.type!=='text' || typeof first.text!=='string' || (rest.length && this.active && item.clientId!==this.active.wire && !this.active.notes.has(String(item.clientId)))) {
      return this.callbacks.update({sessionUpdate:'user_message_chunk'})
    }
    this.text('user_message_chunk',first.text)
    for (const block of rest) {
      const match=block.type==='image' && typeof block.url==='string' && /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/]+=*)$/.exec(block.url)
      this.callbacks.update({sessionUpdate:'user_message_chunk',
        content:match?{type:'image',mimeType:match[1],data:match[2]}:undefined})
    }
  }

  async prompt(text:string, attempt:string = randomUUID(), images:Image[]=[], wire=attempt) {
    if (images.length && !this.imageSupport) throw Error('image_unsupported')
    const blocks=input(text,images)
    if (this.nativePermissions?.status !== 'verified') throw Error('native_permission_mismatch')
    if (this.active) throw Error('already_active')
    const choice = this.callbacks.modelChoice?.() ?? null
    const wanted = choice?.model || choice?.effort ? `${choice?.provider??''}\0${choice?.model??''}\0${choice?.effort??''}` : ''
    if (wanted !== this.appliedChoice) {
      if (!wanted) throw Error('model_reset_requires_new_session')
      const config = choice?.effort ? {model_reasoning_effort:choice.effort} : undefined
      try {
        const next = object(await this.request('thread/resume',{threadId:this.threadId,
          ...(choice?.model?{model:choice.model}:{}),...(choice?.provider?{modelProvider:choice.provider}:{}),
          ...(config?{config}:{})}))
        if (choice?.model && next.model !== choice.model) throw Error('mismatch')
        this.appliedChoice = wanted
        this.callbacks.modelObserved?.({model:typeof next.model==='string'?next.model:null,
          provider:typeof next.modelProvider==='string'?next.modelProvider:null})
      } catch { this.callbacks.modelRejected?.(); throw Error('model_apply_failed') }
    }
    const threadId = this.threadId
    const a:Active = {
      attempt, wire, text, changes:new Map(), notes:new Set(), hooks:new Set(), endedHooks:new Set(), early:[],
      done:Promise.withResolvers<TurnResult>(), started:Promise.withResolvers<string|null>(),
      observed:Promise.withResolvers<Turn>(),
    }
    this.active=a
    // The start RPC and notifications can arrive in either order.
    try {
      const {queuedSubmission:q} = object(await this.request('thread/queue/add',{
        threadId, input:blocks,clientUserMessageId:wire,
      }))
      if (!isObject(q) || typeof q.id!=='string' || !q.id || q.clientUserMessageId!==wire ||
          !Array.isArray(q.input) || !q.input.every(isObject)) throw Error('wrong_queue_item')
      const echoed:Fields[]=q.input
      if (echoed[0]?.text!==text || echoed.length!==blocks.length ||
          blocks.slice(1).some((image,i)=>echoed[i+1]?.type!=='image' || !('url' in image) ||
            echoed[i+1].url!==image.url)) throw Error('wrong_queue_item')
      this.callbacks.evidence?.(attempt,'queued',q.id)
      // The owning server can consume the queue immediately on add. Match
      // the exact client id and wait for that turn, never issue a second start.
      const turn = await this.identify(a,q.id)
      if (!turn?.id) throw Error('missing_turn')
      a.turn = turn.id
      this.callbacks.evidence?.(attempt,'started',turn.id)
      a.started.resolve(turn.id)
      for (const [method,p] of a.early) this.event(a,method,p)
      a.early.length = 0
      if (memberOf(turn.status,['completed','failed','interrupted'])) this.event(a,'turn/completed',{turn})
      return await a.done.promise
    } finally {
      if (a.hooks.size) this.callbacks.permissionHook?.(a.attempt,false,'cleared')
      a.started.resolve(null)
      if (this.active === a) this.active = null
    }
  }

  async identify(a:Active,queueId:string) {
    const threadId = this.threadId
    const match = async () => {
      const thread = await this.readThread(threadId)
      const found=thread.turns.findLast(t => rows(t.items).some(i=>i.type === 'userMessage' && i.clientId === a.wire))
      return found && turnOf(found)
    }
    let timer:NodeJS.Timeout|undefined
    try {
      const observed = await Promise.race([a.observed.promise,new Promise<void>(resolve=>{timer=setTimeout(resolve,800)})])
      if (observed) return observed
      const existing = await match()
      if (existing) return existing
      const data = await this.queue(threadId)
      if (data.some(q=>q.id === queueId && q.clientUserMessageId === a.wire)) {
        try { return turnOf(object(await this.request('thread/queue/start',{threadId,queuedSubmissionId:queueId})).turn) }
        catch { /* concurrent native dequeue, look up the original only */ }
      }
      for (let i=0; i<20; i++) {
        const started = await Promise.race([a.observed.promise,wait(450)])
        if (started) return started
        const known = await match()
        if (known) return known
      }
      return null
    } finally { clearTimeout(timer) }
  }

  async steer(attempt:string, text:string, images:Image[]=[]) {
    const a = this.active
    if (!a || a.attempt !== attempt) return false
    const expectedTurnId = await a.started.promise
    if (!expectedTurnId || this.active !== a) return false
    const wire = randomUUID()
    a.notes.add(wire)
    try {
      const result = await this.request('turn/steer',{threadId:this.threadId,expectedTurnId,
        input:input(text,images),clientUserMessageId:wire})
      return object(result).turnId === expectedTurnId
    } catch (error) {
      // An answer that says no is certain: the turn is over or takes nothing more. A lost connection is not.
      if (this.dead) throw error
      return false
    }
  }

  async cancel() {
    const a = this.active
    const turnId = await a?.started.promise
    if (turnId && this.active === a) await this.request('turn/interrupt',{threadId:this.threadId,turnId})
  }

  onLost() {
    this.active?.done.resolve({})
  }

  receive({method,params:p,id}:Frame) {
    const a = this.active
    if (id != null) {
      if (!['item/commandExecution/requestApproval','item/fileChange/requestApproval',
        'item/permissions/requestApproval'].includes(method)) {
        this.send({id,error:{code:-32601,message:'Unsupported request'}})
        return
      }
      void this.decide(a,method,p,id)
      return
    }
    if (p?.threadId !== this.threadId) return
    // A separately queued input can run on our server after our own turn.
    // Do not release a live writer or submit over that work.
    if (method==='thread/status/changed' && isObject(p.status)) {
      const active=p.status.type==='active'
      if (active!==this.writerActive) {
        this.writerActive=active
        this.callbacks.modeChanged?.()
      }
      return
    }
    if (!a) return
    if (!['item/started','item/completed','turn/completed','thread/tokenUsage/updated','hook/started','hook/completed'].includes(method)) return
    if (isObject(p.item) && p.item.type === 'userMessage' && typeof p.turnId==='string' && p.turnId &&
        (p.item.clientId === a.wire || (!p.item.clientId && Array.isArray(p.item.content) && p.item.content.length === 1 && isObject(p.item.content[0]) &&
          p.item.content[0].text === a.text))) {
      a.observed.resolve({id:p.turnId})
    }
    if (!a.turn) a.early.push([method,p])
    else this.event(a,method,p)
  }

  async decide(a:Active|null,method:string,p:Fields,id:string|number) {
    let yes = false
    let grant
    try {
      if (a && p.threadId === this.threadId && p.turnId === await a.started.promise && a === this.active && !a.finished) {
        let scope
        try { scope = approval(method,p,typeof p.itemId==='string'?a.changes.get(p.itemId):undefined) }
        catch { this.callbacks.approvalBlocked?.(a.attempt) }
        if (scope) {
          grant = scope.permissions
          yes = await this.callbacks.permission?.(scope.request) === 'accept' && this.active === a && !a.finished
        }
      }
    } catch { yes = false }
    if (this.dead) return
    const result = method === 'item/permissions/requestApproval'
      ? { permissions:yes ? grant : {}, scope:'turn' }
      : { decision: yes ? 'accept' : 'decline' }
    this.send({id,result})
  }

  // What the user may follow of the work. Only a completed commentary item is speech; unlabelled text is never shown.
  progress(a:Active,item:Fields,end:boolean) {
    const id=item.id
    if (typeof id!=='string'||!id) return
    const seen=a.seen??=new Set<string>()
    if (seen.has('end:'+id)) return
    if (item.type==='agentMessage') {
      if (end && item.phase==='commentary' && typeof item.text==='string') {
        seen.add('end:'+id)
        this.callbacks.update({sessionUpdate:'process_speech',text:item.text})
      }
      return
    }
    if (item.type==='reasoning') {
      const text=Array.isArray(item.summary)?item.summary.map(one=>typeof one==='string'?one:isObject(one)?one.text:'').filter(one=>typeof one==='string'&&one).join('\n\n'):''
      if (end && text) { seen.add('end:'+id); this.callbacks.update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text}}); this.callbacks.update({sessionUpdate:'agent_thought_chunk',content:{type:'text',text:''}}) }
      return
    }
    let fields:Fields
    switch (item.type) {
      case 'commandExecution': fields={kind:'execute',rawInput:{command:item.command},...(end?{rawOutput:item.aggregatedOutput}:{})}; break
      case 'fileChange': {
        const change=Array.isArray(item.changes)?item.changes.find(isObject):null
        const path=typeof change?.path==='string'?change.path:null
        fields={kind:'edit',rawInput:{path,changes:item.changes}}; break
      }
      case 'webSearch': fields={name:'web_search',rawInput:{query:item.query}}; break
      case 'imageView': fields={kind:'read'}; break
      case 'collabAgentToolCall': fields={name:'agent'}; break
      case 'mcpToolCall': case 'dynamicToolCall': case 'imageGeneration': fields={kind:'other',...(isObject(item.arguments)?{rawInput:item.arguments}:{})}; break
      default: return
    }
    const begins=!seen.has('start:'+id)
    if (!begins && !end) return
    seen.add('start:'+id)
    if (end) seen.add('end:'+id)
    const status=!end?'running':memberOf(item.status,['declined','cancelled','interrupted'])?'cancelled':
      item.status==='failed'||item.success===false||item.error!=null||(typeof item.exitCode==='number'&&item.exitCode!==0)?'failed':'completed'
    this.callbacks.update({sessionUpdate:begins?'tool_call':'tool_call_update',toolCallId:id,status,...fields})
  }

  event(a:Active,method:string,p:Fields) {
    if (a.finished || (p.turnId ?? (isObject(p.turn)?p.turn.id:undefined)) !== a.turn) return
    if (method === 'hook/started' || method === 'hook/completed') {
      const run = p.run
      if (p.turnId !== a.turn || !isObject(run) || run.eventName !== 'permissionRequest' || run.executionMode !== 'sync' ||
          typeof run.id !== 'string' || !run.id) return
      if (method === 'hook/completed') {
        a.endedHooks.add(run.id)
        if (a.hooks.delete(run.id) && !a.hooks.size) this.callbacks.permissionHook?.(a.attempt,false)
      } else if (run.status === 'running' && !a.endedHooks.has(run.id)) {
        const first = !a.hooks.size
        a.hooks.add(run.id)
        if (first) this.callbacks.permissionHook?.(a.attempt,true)
      }
      return
    }
    const item=p.item
    if (isObject(item) && !memberOf(item.type,['userMessage','agentMessage','reasoning'])) a.effectPossible=true
    if (method === 'item/started' && isObject(item) && item.type==='fileChange' && typeof item.id==='string')
      a.changes.set(item.id,item.changes)
    if (isObject(item) && (method==='item/started'||method==='item/completed')) {
      try { this.progress(a,item,method==='item/completed') } catch { /* display is optional */ }
    }
    if (method === 'item/completed' && isObject(item)) {
      if (item.type === 'userMessage') { this.user(item); (a.asked??=new Set()).add(item.clientId) }
      if (final(item)) a.answer = item.text
    }
    if (method === 'thread/tokenUsage/updated') {
      const usage=isObject(p.tokenUsage)?p.tokenUsage:undefined
      const total=isObject(usage?.last)?usage.last.totalTokens:undefined
      if(typeof total==='number'&&Number.isSafeInteger(total)&&total>=0)a.tokens=total
      this.callbacks.update({sessionUpdate:'usage_update',
        used:isObject(usage?.last)?usage.last.totalTokens:undefined,size:usage?.modelContextWindow})
    }
    if (method !== 'turn/completed') return
    const turn = turnOf(p.turn)
    a.finished = true
    if (turn.status === 'completed') {
      const text = a.answer ?? turn.items?.findLast(final)?.text
      if (text) this.text('agent_message_chunk',text)
    }
    const status=memberOf(turn.status,['completed','interrupted','failed']) ? turn.status : 'unknown'
    this.callbacks.evidence?.(a.attempt,'terminal',turn.id,status)
    // The end of a turn carries only a summary of it, so this rests on every item reported along the way.
    const noEffects=!a.effectPossible && a.asked?.size===1 && a.asked.has(a.wire) && a.answer!==undefined &&
      (turn.items??[]).every(i=>memberOf(i.type,['userMessage','agentMessage','reasoning']))
    const stopReason={completed:'end_turn',interrupted:'cancelled',failed:turn.spent?'usage_limit':'platform_failed',unknown:undefined}[status]
    a.done.resolve({...(noEffects?{noEffects:true}:{}),stopReason,...(a.tokens!==undefined?{usage:{totalTokens:a.tokens}}:{})})
  }
}
