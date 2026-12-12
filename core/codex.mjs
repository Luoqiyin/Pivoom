import { setTimeout as wait } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { LocalRpc } from './local-rpc.mjs'

const input = text => [{ type:'text', text, text_elements:[] }]
const final = item => item.type === 'agentMessage' && item.phase === 'final_answer'
const options = [{kind:'allow_once',optionId:'accept'},{kind:'reject_once',optionId:'decline'}]

function approval(method, p, change) {
  const tool = { toolCallId:p.itemId, kind:'unknown', title:p.reason || '请在 Codex 核对' }
  if (method === 'item/commandExecution/requestApproval') {
    tool.kind = p.networkApprovalContext ? 'network' : 'execute'
    tool.title = p.command ?? tool.title
  } else if (method === 'item/fileChange/requestApproval' && change?.length && !p.grantRoot) {
    tool.locations = change.map(c=>({path:c.path}))
    tool.kind = change.every(c=>c.kind?.type === 'add' ||
      (c.kind?.type === 'update' && !c.kind.move_path)) ? 'edit' : 'file_change'
  } else if (method === 'item/permissions/requestApproval') {
    const {network,fileSystem} = p.permissions ?? {}
    if (network?.enabled) tool.kind = 'network'
    else if (fileSystem?.read?.length && !fileSystem.write?.length && !fileSystem.entries?.length) {
      tool.kind = 'read'
      tool.locations = fileSystem.read.map(path=>({path}))
    }
  }
  return { toolCall:tool, options:options.filter(o=>!p.availableDecisions || p.availableDecisions.includes(o.optionId)) }
}

// One app-server owns one explicitly selected, idle, exclusive thread. No
// thread discovery, global queue drain, thread creation or config overrides.
export class CodexClient extends LocalRpc {
  constructor(config, callbacks, launch) {
    super(config, callbacks, ['app-server','--listen','stdio://'], launch)
    this.threadId = config.session_ref
  }

  async load() {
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
    const resumed = await this.request('thread/resume',{threadId})
    if (resumed.thread.id !== threadId || resumed.thread.status?.type === 'active') throw Error('wrong_thread')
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

  text(sessionUpdate,text) {
    this.callbacks.update({sessionUpdate,content:{type:'text',text}})
  }

  user(item) {
    if (item.content?.length === 1 && item.content[0].type === 'text') this.text('user_message_chunk',item.content[0].text)
    else this.callbacks.update({sessionUpdate:'user_message_chunk'})
  }

  async prompt(text, attempt = randomUUID()) {
    if (this.active) throw Error('already_active')
    const threadId = this.threadId
    const a = this.active = { attempt, text, changes:new Map(), early:[], done:Promise.withResolvers(),
      started:Promise.withResolvers(), observed:Promise.withResolvers() }
    // The start RPC and notifications can arrive in either order.
    try {
      const {queuedSubmission:q} = await this.request('thread/queue/add',{
        threadId, input:input(text),clientUserMessageId:attempt,
      })
      if (!q?.id || q.clientUserMessageId !== attempt || q.input?.[0]?.text !== text) throw Error('wrong_queue_item')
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
    if (!['item/started','item/completed','turn/completed','thread/tokenUsage/updated'].includes(method)) return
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
    try {
      if (a && p.threadId === this.threadId && p.turnId === await a.started.promise && a === this.active) {
        const request = approval(method,p,a.changes.get(p.itemId))
        yes = await this.callbacks.permission(request) === 'accept' && this.active === a
      }
    } catch { yes = false }
    if (this.dead) return
    const result = method === 'item/permissions/requestApproval'
      ? { permissions:yes ? Object.fromEntries(Object.entries(p.permissions).filter(([,v])=>v != null)) : {}, scope:'turn' }
      : { decision: yes ? 'accept' : 'decline' }
    this.send({id,result})
  }

  event(a,method,p) {
    if (a.finished || (p.turnId ?? p.turn?.id) !== a.turn) return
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
    a.done.resolve({stopReason:({completed:'end_turn',interrupted:'cancelled',failed:'platform_failed'})[turn.status]})
  }
}
