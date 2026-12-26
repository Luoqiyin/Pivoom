import type {WorkItem,ChecklistItem} from '../shared/core.mts'
import {publicReply} from './projection.mjs'
import {line} from './questions.mjs'
import {reviewReceipt,isGeneric} from './work-policy.mjs'

type List=NonNullable<WorkItem['checklist']>
/** What keeps a row a member sent from being recorded. */
export type ItemProblem='list'|'id'|'repeated'|'mark'|'user_item'|'reason'|'evidence'
export type ItemFault={id:unknown;problem:ItemProblem}
type Work=WorkItem & {checklist:List;nudged?:boolean;items_error?:ItemFault[]}
function safe(text:unknown,max:number) {
  const value=line(text,max)
  return value && !publicReply(value)?.redacted ? value : null
}

export function checklist(body:string):List {
  const lines=body.split(/\r?\n/).map(s=>s.trim()).filter(Boolean)
  // An attachment-only request must not pass an empty every() check.
  if(!lines.length) lines.push('')
  return {version:1,items:lines.map((text,i)=>({id:i+1,source:'original',text,mark:null}))}
}

export function append(list:List,text:unknown,source:'owner'|'user') {
  const clean=safe(text,240)
  if(!clean) return false
  list.items.push({id:list.items.length+1,source,text:clean,mark:null})
  list.version++
  return true
}

export function supplement(list:List,extra:unknown) {
  if(extra==null)return true
  if(!Array.isArray(extra)||extra.length>16||!extra.every(text=>safe(text,240)))return false
  for(const text of extra)append(list,text,'owner')
  return true
}

/** A number in quotes means the same line. */
const lineId=(id:unknown)=>typeof id==='string'&&/^\s*\d{1,6}\s*$/.test(id)?Number(id):id
const shownId=(id:unknown)=>typeof id==='number'||typeof id==='string'?String(id).slice(0,20):null

/** Each row that would be refused, or would lose its evidence, and why. */
export function itemFaults(list:List,items:unknown):ItemFault[] {
  if(items==null)return []
  if(!Array.isArray(items))return [{id:null,problem:'list'}]
  const seen=new Set(), faults:ItemFault[]=[]
  for(const change of items){
    const id=lineId(change?.id), item=Number.isSafeInteger(id)?list.items[(id as number)-1]:undefined
    const problem:ItemProblem|null=!item?'id':seen.has(id)?'repeated':
      !['do','skip','na'].includes(change.mark)?'mark':
      item.source==='user'&&change.mark==='na'?'user_item':
      change.mark==='skip'&&(!safe(change.reason,240)||isGeneric(change.reason))?'reason':
      change.mark==='do'&&change.evidence!=null&&change.evidence!==''&&!safe(change.evidence,500)?'evidence':null
    if(item)seen.add(id)
    if(problem)faults.push({id:item?id:shownId(change?.id),problem})
  }
  return faults
}

// Changes are keyed by immutable, one-based line id. Never replace the list
// with a member's copy, which could drop an original or a user-added item.
export function markItems(w:Work,a:{items?:unknown}) {
  const list=w.checklist
  if(!Array.isArray(a.items))return true
  // Evidence that cannot be kept leaves the item without any; everything else refuses the whole.
  if(itemFaults(list,a.items).some(fault=>fault.problem!=='evidence'))return false
  const changes=[]
  for(const change of a.items){
    const item=list.items[(lineId(change.id) as number)-1],mark=change.mark
    const reason=safe(change.reason,240)
    const proof=mark==='do'?safe(change.evidence,500):null
    const evidence=proof && !isGeneric(proof)?proof:null
    if(item.mark!==mark || (item.reason??null)!==reason || (item.evidence??null)!==evidence || item.review?.status==='issue'){
      changes.push({item,mark,reason,evidence})
    }
  }
  for(const {item,mark,reason,evidence} of changes){
    Object.assign(item,{mark,reason,evidence})
    delete item.review
  }
  if(changes.length){
    list.version++
    delete w.delivery
    w.result_message_id=null
  }
  return true
}

export function deliver(w:Work,reply:string) {
  const receipt:NonNullable<WorkItem['delivery']>={message_id:reply,version:w.checklist.version,done:0,skipped:0,na:0,missing:[]}
  for(const item of w.checklist.items){
    const reason=!item.mark?'unmarked':item.mark==='do'&&!item.evidence?'evidence_required':
      item.review?.status==='issue'?'review_issue':null
    if(reason)receipt.missing.push({id:item.id,reason})
    else if(item.mark==='do') receipt.done++
    else if(item.mark==='skip') receipt.skipped++
    else receipt.na++
  }
  w.delivery=receipt
  w.state=receipt.missing.length?'partial':'done'
  w.result_message_id=reply
  w.offered_to=null
}

/** Who may check was settled by the caller: usually one without a part in it. Never its owner. */
export function verify(w:Work,a:{reviews?:unknown},actor:string) {
  const list=w.checklist
  if(!Array.isArray(a.reviews)||!a.reviews.length || w.delivery?.missing.length!==0)return false
  const updates=new Map<number,NonNullable<ChecklistItem['review']>>()
  for(const row of a.reviews){
    const id=lineId(row?.id) as number
    if(!Number.isSafeInteger(id)||!list.items[id-1]||updates.has(id)||!['checked','issue','unable'].includes(row.status))return false
    const review=reviewReceipt({reviewer:actor,owner:w.owner_id??undefined,
      checks:safe(row.checks,200)??undefined,evidence:safe(row.evidence,200)??undefined,findings:safe(row.findings,200)??undefined})
    if(!review)return false
    updates.set(id,{...review,reviewer:actor,status:row.status})
  }
  for(const [id,review] of updates)list.items[id-1].review=review
  list.version++
  if(list.items.some(i=>i.review?.status==='issue')){
    w.state='working'
    w.nudged=false
    w.result_message_id=null
    w.generation++
  }else if(list.items.every(i=>i.review?.status==='checked' && i.review.reviewer!==w.owner_id)){
    const {status,...last}=[...updates.values()].at(-1)!
    w.review=last
    w.state='verified'
  }
  return true
}
