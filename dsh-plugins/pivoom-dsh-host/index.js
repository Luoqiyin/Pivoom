// Pivoom-owned DSH Cordis host plugin. It uses the official SessionController
// directly; there is no third-party bridge code and no transcript-file access.
import { createServer } from 'node:net'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

export const name='pivoom-dsh-host'
export const inject=['sessionController','typertGateway','llm']
// One source of truth for the running plugin and the installer: package.json.
// A host running a different version from the app's bundled copy is replaced
// by the transport (followed by needs_restart), never upgraded in place.
export const pluginVersion=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).version
if(typeof pluginVersion!=='string'||!pluginVersion)throw Error('pivoom_plugin_version_missing')

function textOf(value){
  if(typeof value==='string') return value
  if(!value||typeof value!=='object') return ''
  if(value.type==='text'&&typeof value.text==='string') return value.text
  if(Array.isArray(value)) return value.map(textOf).join('')
  for(const key of ['content','message','blocks','parts']) if(key in value){const s=textOf(value[key]);if(s)return s}
  return ''
}
// What a step was given and what came of it, for the user to follow on this computer. Pivoom masks secrets before it keeps any.
const STEP_FIELDS=['file_path','notebook_path','path','pattern','query','url','description','skill','command','content','old_string','new_string','prompt']
function stepOf(id,name,args){
  let input=args
  if(typeof args==='string')try{input=JSON.parse(args)}catch{input=null}
  const rawInput={}
  for(const key of STEP_FIELDS)if(typeof input?.[key]==='string')rawInput[key]=input[key].slice(0,4000)
  return {sessionUpdate:'tool_call',toolCallId:String(id),name:String(name),status:'in_progress',rawInput}
}
// The end of a long answer says how it went.
const shortened=text=>text.length<=8000?text:text.slice(0,2000)+'\n…\n'+text.slice(-6000)
function shownOf(event){
  const data=event?.data
  switch(event?.type){
    case 'assistant/message':{
      const blocks=data?.message?.content, text=textOf(data).trim()
      const thought=Array.isArray(blocks)?blocks.filter(one=>one?.type==='reasoning'&&typeof one.text==='string').map(one=>one.text).join('\n\n').trim():''
      return [...(thought?[{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:thought.slice(0,16000)}}]:[]),
        ...(text?[{sessionUpdate:'agent_message_chunk',content:{type:'text',text:text.slice(0,16000)+'\n\n'}}]:[])]
    }
    case 'tool/call':return stepOf(data.callId,data.name,data.arguments)
    case 'tool/ptc-dispatch-start':return stepOf(data.subCallId,data.name,data.arguments)
    case 'tool/result':return {sessionUpdate:'tool_call_update',toolCallId:String(data.message.toolCallId),status:data.message.isError===true?'failed':'completed',rawOutput:shortened(textOf(data.message.content))}
    case 'tool/ptc-dispatch':return {sessionUpdate:'tool_call_update',toolCallId:String(data.subCallId),status:data.isError===true?'failed':'completed'}
  }
  return null
}
function replyOf(records,afterSeq,noted=false){
  const texts=[]
  for(const record of records??[]){
    if(record?.type!=='event'||record.event?.type!=='assistant/message'||record.event.seq<=afterSeq) continue
    const text=textOf(record.event.data).trim(); if(text) texts.push(text)
  }
  // Words put in on the way may be answered along the way too: the last full answer counts, not everything said.
  if(noted)return texts.findLast(text=>/^(?:\{|```)/.test(text))??texts.at(-1)??''
  return texts.join('\n')
}

export function apply(ctx){
  const ctl=ctx.sessionController
  if(!ctl||typeof ctl.create!=='function'||typeof ctl.prompt!=='function') throw Error('official_session_controller_unavailable')
  const gateway=()=>ctx.typertGateway
  const llm=()=>ctx.llm
  const agentOf=async sessionId=>{
    const found=await ctl.resolveAgent(sessionId)
    if(found?.error!==undefined) throw Error('agent_unavailable')
    const agent=found?.agent??found
    if(!agent?.model||typeof agent.model.select!=='function'||typeof agent.model.recordedSelection!=='function') throw Error('session_model_selector_unavailable')
    return agent
  }
  const selectionView=s=>s&&typeof s==='object'&&typeof s.provider==='string'&&typeof s.model==='string'
    ?{provider:s.provider,model:s.model,...(typeof s.reasoningEffort==='string'?{reasoningEffort:s.reasoningEffort}:{})} : null
  const catalog=async()=>{
    const service=llm()
    if(typeof service?.listProviders!=='function'||typeof service?.listModels!=='function') throw Error('model_catalog_unavailable')
    const providers=await service.listProviders()
    const groups=[]
    for(const provider of Array.isArray(providers)?providers:[]){
      if(typeof provider?.id!=='string') continue
      let rows
      try{rows=await service.listModels(provider.id)}catch{rows=[]}
      const models=[]
      for(const model of Array.isArray(rows)?rows:[]){
        if(typeof model?.id!=='string') continue
        let reasoning=null
        try{
          const info=typeof service.resolveModelInfo==='function'?await service.resolveModelInfo(provider.id,model.id):null
          if(Array.isArray(info?.reasoning?.efforts)) reasoning={
            efforts:info.reasoning.efforts.map(e=>({id:String(e.id),name:String(e.name??e.id)})),
            ...(typeof info.reasoning.defaultEffort==='string'?{defaultEffort:info.reasoning.defaultEffort}:{}),
          }
        }catch{}
        models.push({id:model.id,name:String(model.name??model.id),...(reasoning?{reasoning}:{})})
      }
      groups.push({id:provider.id,name:String(provider.name??provider.id),models})
    }
    return {groups}
  }
  const canWithdrawPlatform=()=>{const g=gateway();return typeof g?.settleRemoteEvent==='function'&&g.pendingRemoteEvents instanceof Map}
  const home=process.env.DSH_HOME||join(homedir(),'.dsh')
  const dir=join(home,'pivoom','dsh-host'), enabled=join(dir,'enabled.json'), discovery=join(dir,'discovery.json'), ledger=join(dir,'receipts.json')
  const protocol='pivoom-dsh-host', version=1, instanceId=randomUUID()
  const channel=process.platform==='win32'?`\\\\.\\pipe\\pivoom-dsh-${instanceId}`:join(dir,`${instanceId}.sock`)
  let server=null,timer=null,epochSeq=0,approvalOff=null
  const sockets=new Set(),turns=new Map(),receipts=new Map(),renamedTitles=new Map(),tasks=new Set()
  const approvals=new Map()
  const digest=text=>createHash('sha256').update(text).digest('hex')
  const persist=()=>{
    try{
      mkdirSync(dir,{recursive:true})
      const keep=[...turns.values()].slice(-200).map(t=>({clientRequestId:t.clientRequestId,nativeId:t.nativeId,textHash:t.textHash,turnRef:t.turnRef,state:t.state,...(typeof t.replyText==='string'?{replyText:t.replyText}:{})}))
      const temp=`${ledger}.${process.pid}.tmp`;writeFileSync(temp,JSON.stringify({protocol,version,receipts:keep}));renameSync(temp,ledger)
    }catch{}
  }
  try{
    const saved=JSON.parse(readFileSync(ledger,'utf8'))
    if(saved?.protocol===protocol&&saved?.version===version&&Array.isArray(saved.receipts))for(const r of saved.receipts){
      if(typeof r?.clientRequestId!=='string'||typeof r.nativeId!=='string'||typeof r.turnRef!=='string'||typeof r.textHash!=='string')continue
      // A receipt that was accepted/running when the previous plugin lifetime
      // ended cannot be proven complete or submitted. Keep it queryable as
      // unknown and never submit it again.
      const state=['replied','failed','withheld'].includes(r.state)?r.state:'unknown'
      const turn={nativeId:r.nativeId,textHash:r.textHash,turnRef:r.turnRef,clientRequestId:r.clientRequestId,state,...(state==='replied'&&typeof r.replyText==='string'?{replyText:r.replyText}:{})}
      turns.set(turn.turnRef,turn);receipts.set(turn.clientRequestId,turn)
    }
    persist()
  }catch{}
  const write=socket=>value=>{if(!socket.destroyed&&socket.writable)socket.write(JSON.stringify(value)+'\n')}
  const broadcast=value=>{for(const socket of sockets)write(socket)(value)}
  const turnView=t=>({state:t.state,...(t.state==='replied'?{replyText:t.replyText??''}:{})})
  const approvalView=a=>({nativeId:a.nativeId,clientRequestId:a.clientRequestId,itemId:a.itemId,tool:a.tool,kind:a.kind,title:a.title,...(a.cwd?{cwd:a.cwd}:{})})
  const withdrawTurnApprovals=turn=>{
    for(const entry of [...approvals.values()])if(entry.turn===turn)entry.withdraw()
  }
  const update=turn=>{
    persist()
    withdrawTurnApprovals(turn)
    if(turn.state==='running') return
    broadcast({event:'turn.updated',epoch:instanceId,seq:++epochSeq,turnRef:turn.turnRef,nativeId:turn.nativeId,clientRequestId:turn.clientRequestId,...turnView(turn)})
  }
  // What a turn of Pivoom's says and does while it works, told as it happens. Nothing is told of anybody else's turn.
  const showWork=(session,event)=>{
    if(!sockets.size)return
    try{
      const turn=[...turns.values()].findLast(t=>t.watched&&t.nativeId===String(session?.id))
      if(!turn)return
      if(event?.type==='user/message'){
        const by=rpcIdIn(event.data)
        if(by)turn.ours=by===turn.clientRequestId||!!turn.notes?.includes(by)
        return
      }
      const shown=turn.ours&&shownOf(event)
      for(const update of Array.isArray(shown)?shown:shown?[shown]:[])broadcast({event:'turn.step',epoch:instanceId,seq:++epochSeq,clientRequestId:turn.clientRequestId,update})
    }catch{ /* what is shown of the work has no bearing on the work */ }
  }
  const runTurn=async (turn,images)=>{
    turn.watched=true
    const abort=new AbortController(); tasks.add(abort)
    try{
      const before=await ctl.state({sessionId:turn.nativeId},abort.signal)
      await ctl.prompt({requestId:turn.clientRequestId,sessionId:turn.nativeId,mode:'queue',content:[{type:'text',text:turn.text},...images]},abort.signal)
      turn.state='running';turn.active=true;persist()
      // Wait is the official bounded quiescence observation. It reads only the
      // output window after our admission cursor and does not drive the Agent.
      const announced=new Set()
      for(;;){
        // After a prompt is answered, wait() may block until the entire turn ends.
        // Observe only pendingInput during that interval. Never drive the interaction.
        let checking=announced.size>0,timer
        const checkResume=async()=>{
          if(!checking||abort.signal.aborted||!sockets.size)return
          try{
            const state=await ctl.state({sessionId:turn.nativeId},abort.signal)
            if(!checking||abort.signal.aborted||!sockets.size)return
            if(Array.isArray(state?.pendingInput)&&!state.pendingInput.some(kind=>announced.has(kind))){
              announced.clear()
              broadcast({event:'turn.updated',epoch:instanceId,seq:++epochSeq,turnRef:turn.turnRef,state:'running'})
              return
            }
          }catch{ /* an unavailable observation cannot settle the turn */ }
          if(checking&&!abort.signal.aborted)timer=setTimeout(checkResume,500)
        }
        if(checking)timer=setTimeout(checkResume,500)
        let waited
        try{
          waited=await ctl.wait({sessionId:turn.nativeId,afterSeq:Number(before.cursor??0),timeoutMs:180000,maxMessages:50},abort.signal)
        }finally{checking=false;clearTimeout(timer)}
        const pending=(waited.state?.pendingInput??[]).filter(kind=>['approval','question'].includes(kind))
        const asked=announced.size
        for(const kind of announced)if(!pending.includes(kind))announced.delete(kind)
        if(asked&&!announced.size&&waited.reason!=='idle')broadcast({event:'turn.updated',epoch:instanceId,seq:++epochSeq,turnRef:turn.turnRef,state:'running'})
        for(const kind of pending)if(!announced.has(kind)){
          announced.add(kind)
          // Read-only notification. No interaction id, token, or answer RPC.
          broadcast({event:'turn.waiting_native',epoch:instanceId,seq:++epochSeq,turnRef:turn.turnRef,nativeId:turn.nativeId,clientRequestId:turn.clientRequestId,kind,hint:'请在 DSH 中处理'})
        }
        if(waited.reason==='idle'){
          // Words just put in may only now set it going again: look once more before the answer counts as the last.
          if(turn.steering||turn.steered){
            if(!turn.steering)turn.steered=false
            await new Promise(resolve=>setTimeout(resolve,600))
            continue
          }
          const text=replyOf(waited.output?.records,Number(before.cursor??0),!!turn.notes?.length)
          turn.state='replied';turn.replyText=text;update(turn);return
        }
        // One wait is bounded, the work is not: still busy after it only means looking again.
        // input-required: keep observing read-only until the person answers in
        // DSH. The transport/plugin never answers the native interaction.
        await new Promise(resolve=>setTimeout(resolve,300))
      }
    }catch(error){
      turn.state=abort.signal.aborted?'unknown':'failed'
      update(turn)
    }finally{turn.active=turn.watched=false;tasks.delete(abort);abort.abort()}
  }
  const rpcIdIn=value=>{
    const pending=[value],seen=new Set()
    while(pending.length){
      const item=pending.pop()
      if(!item||typeof item!=='object'||seen.has(item))continue
      seen.add(item)
      for(const [key,child] of Object.entries(item)){
        if(key==='rpcId'&&typeof child==='string')return child
        if(typeof child==='object')pending.push(child)
      }
    }
    return null
  }
  // Outer waterfall listener: the normal desktop forwarder remains downstream
  // and is still invoked with next(). Whichever side answers first settles the
  // single native ApprovalService request; a late answer is discarded there.
  const approvalAnswerer=function(req,next){
    const platform=Promise.resolve().then(()=>next())
    let platformSettled=false,platformOutcome
    const platformDone=platform.then(value=>{
      platformSettled=true
      platformOutcome=['allowed-once','rejected','cancelled','unavailable'].includes(value)?value:'unavailable'
      return platformOutcome
    },()=>{platformSettled=true;platformOutcome='unavailable';return platformOutcome})
    if(!sockets.size)return platformDone
    return (async()=>{
      const nativeId=String(req?.agent?.session?.id??'')
      const turn=[...turns.values()].find(t=>t.active&&t.state==='running'&&t.nativeId===nativeId)
      if(!turn)return platformDone
      let activeRequestId=null,cwd
      try{
        const page=await ctl.page({address:{kind:'session',sessionId:nativeId},turnWindow:{minMessages:2,minTurns:1},maxMessages:40},new AbortController().signal)
        for(const record of page.records??[])if(record?.type==='event'&&record.event?.type==='user/message')activeRequestId=rpcIdIn(record.event.data)??activeRequestId
        const listed=await ctl.list({},new AbortController().signal)
        const row=listed.items?.find(item=>String(item.sessionId)===nativeId)
        if(typeof row?.cwd==='string')cwd=row.cwd
      }catch{return platformDone}
      // No correlation, a later user-originated turn, or Pivoom was switched off
      // while the observation was in flight: leave the platform prompt alone.
      if(platformSettled||!sockets.size||!turn.active||activeRequestId!==turn.clientRequestId&&!turn.notes?.includes(activeRequestId))return platformDone
      const tool=typeof req.toolName==='string'&&req.toolName?req.toolName:'other'
      const lower=tool.toLowerCase()
      const kind=/^(read|view|list|glob|grep)([_\-\s]|$)/.test(lower)?'read':/^(search|find)([_\-\s]|$)/.test(lower)?'search':
        /^(write|create)([_\-\s]|$)|write_file|create_file/.test(lower)?'create':/^(edit|patch|replace)([_\-\s]|$)|edit_file|replace_file/.test(lower)?'edit':
        /^(bash|shell|exec|terminal|command|powershell)([_\-\s]|$)/.test(lower)?'execute':'other'
      return await new Promise(resolve=>{
        let open=true
        const item={nativeId,clientRequestId:turn.clientRequestId,itemId:randomUUID(),tool,kind,title:tool,...(cwd?{cwd}:{})}
        const withdrawPlatform=outcome=>{
          const g=gateway()
          if(!canWithdrawPlatform())return false
          const pending=[...g.pendingRemoteEvents.values()].find(p=>p?.frame?.event==='approval/request'&&p.frame.agentId===req.agent?.id)
          if(!pending)return false
          // The official gateway owns the desktop prompt. Settling it with the
          // same native outcome sends its built-in cancel frame to the UI and
          // resolves the downstream forwardWaterfall listener exactly once.
          g.settleRemoteEvent(pending,{kind:'result',value:outcome})
          return true
        }
        const finish=outcome=>{
          if(!open)return
          open=false;approvals.delete(item.itemId)
          broadcast({event:'native.approval.removed',epoch:instanceId,seq:++epochSeq,itemId:item.itemId,clientRequestId:item.clientRequestId})
          resolve(outcome)
        }
        const entry={...item,turn,withdraw(){
          if(!open)return
          open=false;approvals.delete(item.itemId)
          broadcast({event:'native.approval.removed',epoch:instanceId,seq:++epochSeq,itemId:item.itemId,clientRequestId:item.clientRequestId})
        },answer(allow){
          if(!open)return false
          return withdrawPlatform(allow?'allowed-once':'rejected')
        }}
        approvals.set(item.itemId,entry)
        broadcast({event:'native.approval.updated',epoch:instanceId,seq:++epochSeq,approval:approvalView(entry)})
        void platformDone.then(outcome=>finish(outcome))
        req.signal?.addEventListener('abort',()=>finish('cancelled'),{once:true})
      })
    })()
  }
  // Null: not something to pass on.
  const pictures=(raw=[])=>{
    if(!Array.isArray(raw)||raw.length>8)return null
    const images=[]
    let total=0
    for(const img of raw){
      if(!['image/png','image/jpeg','image/webp'].includes(img?.mimeType)||typeof img.data!=='string'||!img.data)return null
      const size=Buffer.byteLength(img.data,'base64')
      if(size>4*1024*1024||(total+=size)>8*1024*1024||Buffer.from(img.data,'base64').toString('base64')!==img.data)return null
      images.push({type:'image',mediaType:img.mimeType,data:img.data})
    }
    return images
  }
  const handle=(socket,frame)=>{
    const {id,method,params={}}=frame,ok=result=>write(socket)({id,ok:true,result}),fail=code=>write(socket)({id,ok:false,error:{code}})
    if(id===undefined)return
    void (async()=>{
      try{
        if(method==='hello'){
          if(params.protocol!==version)return fail('version_unsupported')
          return ok({protocol:version,instanceId,pluginVersion,runtimeVersion:'official-session-controller',nativeApprovalPolicy:canWithdrawPlatform()?'shared':'notify_only',capabilities:[...(canWithdrawPlatform()?['sessions','controller','native_approvals']:['sessions','controller']),'session_model_select','session_images','steer','steer_images']})
        }
        const sig=new AbortController().signal
        if(method==='listSessions'){
          const value=await ctl.list({},sig)
          return ok({sessions:(value.items??[]).filter(item=>!item.parentSessionId).map(item=>{
            const projected=item.projections?.values?.title??item.projections?.values?.['session/title']
            const title=renamedTitles.get(item.sessionId)??(typeof projected==='string'?projected:null)
            return {nativeId:String(item.sessionId),title,state:item.running?'busy':item.formatStatus==='migration-required'?'unavailable':'idle',workspace:typeof item.cwd==='string'?item.cwd:null,createdAt:null,lastUsedAt:typeof item.updatedAt==='number'?new Date(item.updatedAt).toISOString():null}
          })})
        }
        if(method==='createSession'){
          if(typeof params.title!=='string'||!params.title.trim())return fail('invalid_input')
          const made=await ctl.create({cwd:typeof params.workspace==='string'&&params.workspace?params.workspace:process.cwd()},sig)
          const nativeId=String(made.sessionId)
          let title=params.title
          try{const r=await ctl.rename({sessionId:made.sessionId,title},sig);if(typeof r?.title==='string')title=r.title}catch{}
          renamedTitles.set(nativeId,title)
          return ok({nativeId,title,state:'idle',workspace:typeof params.workspace==='string'?params.workspace:process.cwd(),createdAt:new Date().toISOString(),lastUsedAt:new Date().toISOString()})
        }
        if(method==='renameSession'){
          if(typeof params.nativeId!=='string'||typeof params.title!=='string'||!params.title.trim())return fail('invalid_input')
          const r=await ctl.rename({sessionId:params.nativeId,title:params.title},sig)
          const title=typeof r?.title==='string'?r.title:params.title; renamedTitles.set(params.nativeId,title)
          return ok({renamed:true})
        }
        if(method==='imageInput'){
          if(typeof params.nativeId!=='string'||!params.nativeId)return fail('invalid_input')
          // Match the controller's admission check against the live session, not the default model.
          const found=await ctl.resolveAgent(params.nativeId)
          const current=(found?.agent??found)?.model?.current?.()
          const info=current?await llm().resolveModelInfo(current.provider,current.model):null
          const types=info?.inputModalities
          return ok({supported:Array.isArray(types)?types.includes('image'):null})
        }
        if(method==='send'){
          if(typeof params.nativeId!=='string'||typeof params.text!=='string'||!params.text.trim()||typeof params.clientRequestId!=='string'||!params.clientRequestId)return fail('invalid_input')
          const images=pictures(params.images)
          if(!images)return fail('invalid_input')
          // Preserve old text receipts while binding image retries to the ordered bytes and media types.
          const textHash=images.length?'images:'+digest(JSON.stringify([params.text,images])):digest(params.text)
          let turn=receipts.get(params.clientRequestId)
          const fresh=!turn
          if(fresh){
            turn={turnRef:`turn-${randomUUID()}`,nativeId:params.nativeId,clientRequestId:params.clientRequestId,text:params.text,textHash,state:'accepted'}
            receipts.set(params.clientRequestId,turn);turns.set(turn.turnRef,turn);persist()
          } else if(turn.nativeId!==params.nativeId||turn.textHash!==textHash) return fail('idempotency_conflict')
          ok({accepted:true,turnRef:turn.turnRef})
          if(fresh)void runTurn(turn,images)
          return
        }
        if(method==='steerTurn'){
          if(typeof params.clientRequestId!=='string'||typeof params.noteId!=='string'||!params.noteId||typeof params.text!=='string'||!params.text.trim())return fail('invalid_input')
          const images=pictures(params.images)
          if(!images)return fail('invalid_input')
          const turn=receipts.get(params.clientRequestId)
          if(!turn||turn.nativeId!==params.nativeId||!turn.active||turn.state!=='running'||turn.notes?.includes(params.noteId))return ok({result:'returned'})
          turn.notes=[...(turn.notes??[]),params.noteId]
          turn.steering=(turn.steering??0)+1
          try{
            // DSH's own way to add to a running turn: taken in at the next step, nothing under way is broken off.
            await ctl.prompt({requestId:params.noteId,sessionId:turn.nativeId,mode:'steer',content:[{type:'text',text:params.text},...images]},sig)
            turn.steered=true
            return ok({result:'in'})
          }catch(error){
            turn.notes=turn.notes.filter(id=>id!==params.noteId)
            return ok({result:String(error?.code??error?.message??'').includes('steer-unavailable')?'returned':'unsure'})
          }finally{turn.steering--}
        }
        if(method==='getTurn'){const t=turns.get(params.turnRef);return t?ok(turnView(t)):fail('not_found')}
        if(method==='answerNativeApproval'){
          if(typeof params.clientRequestId!=='string'||typeof params.itemId!=='string'||typeof params.allow!=='boolean')return fail('invalid_input')
          const entry=approvals.get(params.itemId)
          if(!entry||entry.clientRequestId!==params.clientRequestId)return ok({result:'stale'})
          return ok({result:entry.answer(params.allow)?'answered':'stale'})
        }
        if(method==='modelCatalog')return ok(await catalog())
        if(method==='getModel'){
          if(typeof params.nativeId!=='string'||!params.nativeId)return fail('invalid_input')
          const agent=await agentOf(params.nativeId)
          return ok({selection:selectionView(agent.model.recordedSelection())})
        }
        if(method==='selectModel'){
          if(typeof params.nativeId!=='string'||!params.nativeId||typeof params.provider!=='string'||typeof params.model!=='string')return fail('invalid_input')
          const found=await catalog()
          const group=found.groups.find(g=>g.id===params.provider)
          const model=group?.models.find(m=>m.id===params.model)
          if(!model)return fail('model_unavailable')
          const requested={provider:params.provider,model:params.model}
          if(params.reasoningEffort!==undefined&&params.reasoningEffort!==null){
            if(typeof params.reasoningEffort!=='string'||!model.reasoning?.efforts?.some(e=>e.id===params.reasoningEffort))return fail('effort_unavailable')
            requested.reasoningEffort=params.reasoningEffort
          }
          const agent=await agentOf(params.nativeId)
          // Official session-only selector: records a model/selection event on
          // this Agent. It does not call controller.selectModel and does not
          // save a new-session default.
          agent.model.select(requested)
          let selection=selectionView(agent.model.recordedSelection())
          for(let i=0;i<20&&(!selection||selection.provider!==requested.provider||selection.model!==requested.model||selection.reasoningEffort!==requested.reasoningEffort);i++)await new Promise(r=>setTimeout(r,25)),selection=selectionView(agent.model.recordedSelection())
          if(!selection||selection.provider!==requested.provider||selection.model!==requested.model||selection.reasoningEffort!==requested.reasoningEffort)return fail('model_readback_failed')
          return ok({selection})
        }
        if(method==='release')return ok({released:true})
        return fail('not_supported')
      }catch(error){return fail(error?.code&&typeof error.code==='string'?error.code:'controller_failed')}
    })()
  }
  const onConnection=socket=>{
    sockets.add(socket);socket.setEncoding('utf8');socket.once('close',()=>sockets.delete(socket));let tail=''
    socket.on('data',chunk=>{tail+=chunk;const lines=tail.split('\n');tail=lines.pop()??'';for(const line of lines)if(line)try{handle(socket,JSON.parse(line))}catch{}})
  }
  const start=async()=>{
    if(server)return
    try{
      mkdirSync(dir,{recursive:true});if(existsSync(discovery))unlinkSync(discovery)
      server=createServer(onConnection);await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(channel,resolve)})
      if(canWithdrawPlatform())approvalOff=ctx.on('approval/request',approvalAnswerer,{prepend:true})
      writeFileSync(discovery,JSON.stringify({protocol,version,instanceId,pluginVersion,pid:process.pid,channel,startedAt:new Date().toISOString()}))
    }catch{server?.close();server=null}
  }
  const stop=()=>{for(const entry of [...approvals.values()])entry.withdraw();approvalOff?.();approvalOff=null;const active=server;server=null;if(active)active.close();for(const s of sockets)s.destroy();sockets.clear();try{if(existsSync(discovery))unlinkSync(discovery)}catch{}}
  const tick=()=>{if(existsSync(enabled)){if(!server)void start()}else if(server)stop()}
  ctx.on('session/event',showWork)
  tick();timer=setInterval(tick,80);timer.unref?.()
  // This framework has no "dispose" event: what an unloaded plugin leaves running is only undone through an effect.
  ctx.effect(()=>()=>{clearInterval(timer);stop();for(const t of tasks)t.abort()})
}
