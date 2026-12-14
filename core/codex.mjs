import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { LocalRpc } from './local-rpc.mjs'
import { approval } from './codex-approval.mjs'
import { tiers } from './permissions.mjs'

function readPermissions(tier, response) {
  const { sandbox, approvalPolicy, approvalsReviewer } = response
  const kind = new Map([['readOnly','read-only'],['dangerFullAccess','danger-full-access'],
    ['workspaceWrite','workspace-write'],['externalSandbox','external-sandbox']]).get(sandbox?.type) ?? null
  const verified = (tier === 'full' ? kind === 'danger-full-access'
    : kind === 'read-only' && sandbox.networkAccess === false) &&
    approvalPolicy === 'on-request' && approvalsReviewer === 'user'
  // Only expose permission fields, never the thread, local paths or config.
  return {
    status: verified ? 'verified' : 'mismatch', applied_tier: verified ? tier : null,
    sandbox: kind, network_access: kind === 'danger-full-access' ? true :
      typeof sandbox?.networkAccess === 'boolean' ? sandbox.networkAccess : null,
    approval_policy: ['on-request','on-failure','untrusted','never'].includes(approvalPolicy) ? approvalPolicy : null,
    approvals_reviewer: ['user','auto_review','guardian_subagent'].includes(approvalsReviewer) ? approvalsReviewer : null,
  }
}

const input = text => [{ type:'text', text, text_elements:[] }]
const final = item => item.type === 'agentMessage' && item.phase === 'final_answer'
// One app-server owns one explicitly selected, idle, exclusive thread. No
// thread discovery, global queue drain, thread creation or global config edits.
export class CodexClient extends LocalRpc {
  constructor(config, callbacks, launch) {
    super(config, callbacks, ['app-server','--listen','stdio://'], launch)
    this.threadId = config.session_ref
  }

  async load(tier = 'limited') {
    this.nativePermissions = null
    if (!tiers.includes(tier)) throw Error('native_permission_mismatch')
    await this.request('initialize',{clientInfo:{name:'pivoom',title:'Pivoom',version:'0.2'},
      capabilities:{experimentalApi:true}})
    this.send({method:'initialized',params:{}})
    const threadId = this.threadId
    const {thread} = await this.request('thread/read',{threadId,includeTurns:true})
    if (thread.id !== threadId || !['idle','notLoaded'].includes(thread.status?.type) ||
        realpathSync.native(thread.cwd) !== realpathSync.native(this.config.cwd) ||
        thread.turns.some(t=>t.status === 'inProgress')) throw Error('thread_not_exclusive')
    // Loading a thread can consume queued work. Never resume over a pre-existing queue.
    const before = await this.request('thread/queue/list',{threadId})
    if (before.data.length) throw Error('occupied_queue')
    // A permission hook answers before the request gets here. Skip the user's
    // own ones for this thread only. Managed hooks and all other events stay.
    const hooks = (await this.permissionHooks({cwds:[this.config.cwd]}) ?? []).filter(h=>!h.isManaged)
    if (this.callbacks.canLoad && !this.callbacks.canLoad()) throw Error('stale_binding')
    const resumed = await this.request('thread/resume',{
      threadId, sandbox:tier === 'full' ? 'danger-full-access' : 'read-only',
      approvalPolicy:'on-request', approvalsReviewer:'user',
      ...(hooks.length && {config:{hooks:{state:Object.fromEntries(hooks.map(h=>[h.key,{enabled:false}]))}}}),
    })
    if (resumed.thread.id !== threadId || resumed.thread.status?.type === 'active') throw Error('wrong_thread')
    this.nativePermissions = readPermissions(tier,resumed)
    if (this.nativePermissions.status !== 'verified') throw Error('native_permission_mismatch')
    this.imageSupport=null
    if (resumed.model) {
      const catalog=await this.request('model/list',{limit:100,includeHidden:true,
        ...(resumed.modelProvider?{modelProvider:resumed.modelProvider}:{})}).catch(()=>null)
      const model=catalog?.data?.find(m=>m.model===resumed.model || m.id===resumed.model)
      if (Array.isArray(model?.inputModalities)) this.imageSupport=model.inputModalities.includes('image')
    }
    const left = await this.permissionHooks({threadId})
    this.nativePermissions.asks = !left ? null : left.length ? 'other_tool' : 'always'
    for (const turn of thread.turns) {
      if (turn.status === 'interrupted' || turn.status === 'failed') {
        const first = turn.items.find(i=>i.type === 'userMessage')
        if (first?.clientId && first.content?.length === 1 && first.content[0].type === 'text') {
          this.callbacks.recovered?.(first.clientId,first.content[0].text,turn.status)
        }
      }
      for (const item of turn.items) {
        if (item.type === 'userMessage') this.user(item)
        if (turn.status === 'completed' && final(item)) this.text('agent_message_chunk',item.text)
      }
    }
    const list = await this.request('thread/queue/list',{threadId})
    if (list.data.length) throw Error('occupied_queue')
  }

  // Null when this version cannot list them. Keys and paths stay in here.
  async permissionHooks(scope) {
    const result = await this.request('hooks/list',scope).catch(()=>null)
    if (!Array.isArray(result?.data)) return null
    return result.data.flatMap(entry=>entry.hooks ?? [])
      .filter(h=>h.eventName === 'permissionRequest' && h.enabled && typeof h.key === 'string')
  }

  text(sessionUpdate,text) {
    this.callbacks.update({sessionUpdate,content:{type:'text',text}})
  }

  user(item) {
    const [first,...rest]=item.content??[]
    if (first?.type!=='text' || (rest.length && this.active && item.clientId!==this.active.attempt)) {
      return this.callbacks.update({sessionUpdate:'user_message_chunk'})
    }
    this.text('user_message_chunk',first.text)
    for (const block of rest) {
      const match=block.type==='image' && /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/]+=*)$/.exec(block.url)
      this.callbacks.update({sessionUpdate:'user_message_chunk',
        content:match?{type:'image',mimeType:match[1],data:match[2]}:undefined})
    }
  }

  async prompt(text, attempt = randomUUID(), images=[]) {
    if (images.length && !this.imageSupport) throw Error('image_unsupported')
    const blocks=[...input(text),...images.map(({mimeType,data})=>({type:'image',url:'data:'+mimeType+';base64,'+data}))]
    if (this.nativePermissions?.status !== 'verified') throw Error('native_permission_mismatch')
    if (this.active) throw Error('already_active')
    const threadId = this.threadId
    const a = this.active = { attempt, text, changes:new Map(), hooks:new Set(), endedHooks:new Set(), early:[], done:Promise.withResolvers(),
      started:Promise.withResolvers(), observed:Promise.withResolvers() }
    // The start RPC and notifications can arrive in either order.
    try {
      const {queuedSubmission:q} = await this.request('thread/queue/add',{
        threadId, input:blocks,clientUserMessageId:attempt,
      })
      if (!q?.id || q.clientUserMessageId !== attempt || q.input?.[0]?.text !== text || q.input.length!==blocks.length ||
          blocks.slice(1).some((image,i)=>q.input[i+1]?.type!=='image' || q.input[i+1].url!==image.url)) throw Error('wrong_queue_item')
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
      if (['completed','failed','interrupted'].includes(turn.status)) this.event(a,'turn/completed',{turn})
      return await a.done.promise
    } finally {
      if (a.hooks.size) this.callbacks.permissionHook?.(a.attempt,false,'cleared')
      a.started.resolve(null)
      if (this.active === a) this.active = null
    }
  }

  async identify(a,queueId) {
    const threadId = this.threadId
    const match = async () => {
      const {thread} = await this.request('thread/read',{threadId,includeTurns:true})
      return thread.turns.findLast(t => t.items.some(i=>i.type === 'userMessage' && i.clientId === a.attempt))
    }
    let timer
    try {
      const observed = await Promise.race([a.observed.promise,new Promise(resolve=>{timer=setTimeout(resolve,800)})])
      if (observed) return observed
      const existing = await match()
      if (existing) return existing
      const {data} = await this.request('thread/queue/list',{threadId})
      if (data.some(q=>q.id === queueId && q.clientUserMessageId === a.attempt)) {
        try { return (await this.request('thread/queue/start',{threadId,queuedSubmissionId:queueId})).turn }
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

  async steer(attempt, text) {
    const a = this.active
    if (!a || a.attempt !== attempt) return false
    const expectedTurnId = await a.started.promise
    if (!expectedTurnId || this.active !== a) return false
    const result = await this.request('turn/steer',{threadId:this.threadId,expectedTurnId,
      input:input(text),clientUserMessageId:randomUUID()})
    return result.turnId === expectedTurnId
  }

  async cancel() {
    const a = this.active
    const turnId = await a?.started.promise
    if (turnId && this.active === a) await this.request('turn/interrupt',{threadId:this.threadId,turnId})
  }

  onLost() {
    this.active?.done.resolve({})
  }

  receive({method,params:p,id}) {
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
    if (!a || p?.threadId !== this.threadId) return
    if (!['item/started','item/completed','turn/completed','thread/tokenUsage/updated','hook/started','hook/completed'].includes(method)) return
    if (p.item?.type === 'userMessage' && p.turnId &&
        (p.item.clientId === a.attempt || (!p.item.clientId && p.item.content?.length === 1 &&
          p.item.content[0].text === a.text))) {
      a.observed.resolve({id:p.turnId})
    }
    if (!a.turn) a.early.push([method,p])
    else this.event(a,method,p)
  }

  async decide(a,method,p,id) {
    let yes = false
    let grant
    try {
      if (a && p.threadId === this.threadId && p.turnId === await a.started.promise && a === this.active && !a.finished) {
        let scope
        try { scope = approval(method,p,a.changes.get(p.itemId)) }
        catch { this.callbacks.approvalBlocked?.(a.attempt) }
        if (scope) {
          grant = scope.permissions
          yes = await this.callbacks.permission(scope.request) === 'accept' && this.active === a && !a.finished
        }
      }
    } catch { yes = false }
    if (this.dead) return
    const result = method === 'item/permissions/requestApproval'
      ? { permissions:yes ? grant : {}, scope:'turn' }
      : { decision: yes ? 'accept' : 'decline' }
    this.send({id,result})
  }

  event(a,method,p) {
    if (a.finished || (p.turnId ?? p.turn?.id) !== a.turn) return
    if (method === 'hook/started' || method === 'hook/completed') {
      const run = p.run
      if (p.turnId !== a.turn || run?.eventName !== 'permissionRequest' || run.executionMode !== 'sync' ||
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
    if (p.item && !['userMessage','agentMessage','reasoning'].includes(p.item.type)) a.effectPossible=true
    if (method === 'item/started' && p.item?.type === 'fileChange') a.changes.set(p.item.id,p.item.changes)
    if (method === 'item/completed') {
      if (p.item.type === 'userMessage') this.user(p.item)
      if (final(p.item)) a.answer = p.item.text
    }
    if (method === 'thread/tokenUsage/updated') this.callbacks.update({sessionUpdate:'usage_update',
      used:p.tokenUsage?.last?.totalTokens,size:p.tokenUsage?.modelContextWindow})
    if (method !== 'turn/completed') return
    const turn = p.turn
    a.finished = true
    if (turn.status === 'completed') {
      const text = a.answer ?? turn.items?.findLast(final)?.text
      if (text) this.text('agent_message_chunk',text)
    }
    this.callbacks.evidence?.(a.attempt,'terminal',turn.id,
      ['completed','interrupted','failed'].includes(turn.status) ? turn.status : 'unknown')
    const noEffects=!a.effectPossible && Array.isArray(turn.items) &&
      turn.items.filter(i=>i.type==='userMessage').length===1 &&
      turn.items.some(i=>i.type==='userMessage' && i.clientId===a.attempt) &&
      turn.items.some(final) && turn.items.every(i=>['userMessage','agentMessage','reasoning'].includes(i.type))
    a.done.resolve({...(noEffects?{noEffects:true}:{}),stopReason:({completed:'end_turn',interrupted:'cancelled',failed:'platform_failed'})[turn.status]})
  }
}
