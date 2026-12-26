// Readable copies of goals, projects and tasks. The database is authoritative and files never fail a delivery.
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type ArchiveKind = 'goal' | 'project' | 'todo'
export type ArchiveLanguage = 'zh' | 'en'
export interface ArchiveStep { title: string; owner?: string | null; state?: string | null }
export interface ArchiveItem {
  /** Settled for good: its folder is not made again once the user took it away. */
  over?: boolean
  id: string; kind: ArchiveKind; title: string; parentId?: string | null; standalone?: boolean
  state?: string | null; stateLabel?: string | null; who?: string | null; reviewer?: string | null
  next?: string | null; blocked?: string | null; original?: string | null; what?: string | null
  doneWhen?: string[]; doing?: string | null; updatedAt?: string | null; progress?: string | null; steps?: ArchiveStep[]
}
export interface ArchiveResult { path: string | null; warnings: string[] }
interface Names { about: string; roles: string; progress: string; docs: string; produced: string; standalone: string }
interface Kept { rel: string; names: Names }
type Doc = { [key: string]: any }

const HEAD = {
  zh: '> 枢间自动更新，改动会被覆盖。这里只是给人看的副本，准确记录以枢间数据库为准。',
  en: '> Pivoom updates this file automatically; edits here will be overwritten. The database is authoritative.',
} as const
type Words = Names & { [k: string]: string } & { statuses: { [k: string]: string } }
const CAT = {
  zh: { about:'说明.md', roles:'分工.md', progress:'进度.md', docs:'文档', produced:'产出', standalone:'单件任务', auto:'枢间自动更新，改动会被覆盖。这里只是给人看的副本，准确记录以枢间数据库为准。', aboutTitle:'说明', rolesTitle:'分工', progressTitle:'进度', kind:'类型', goal:'目标', project:'项目', todo:'待办', state:'当前状态', goalText:'要达到什么', what:'要达到什么', doneWhen:'怎样算完成', noDone:'还没写', original:'用户原话', who:'负责', reviewer:'核对', reviewDefault:'交付后由没参与的人核对', doing:'正在做', stepDetails:'分工明细', noSteps:'还没有更细的分工。', stepOwner:'待安排', stepState:'待开始', now:'现在到哪', next:'下一步', nextDefault:'等下一步安排', blocked:'卡在哪', none:'没有记录卡点', nothingLeft:'没有了，已经结束', updated:'最近更新', noTime:'尚未记录时间', children:'下面的事', actual:'实际位置', rolesHead:'分工', progressHead:'进度', noOwner:'暂无人负责', unnamed:'未命名', statuses:{active:'进行中',open:'还没开始',working:'进行中',waiting:'还没开始',held:'在等',planned:'计划中',claimed:'已交付，待核对',partial:'部分完成',done:'已交付，待核对',verified:'已核对完成',closed:'已结束',dropped:'已放下',proposed:'提议等待确认',started:'已开始',reached:'已达到',shelved:'已搁置',stuck:'卡住了'} },
  en: { about:'About.md', roles:'Roles.md', progress:'Progress.md', docs:'Documents', produced:'Outputs', standalone:'Standalone tasks', auto:'Pivoom updates this file automatically; edits here will be overwritten. The database is authoritative.', aboutTitle:'About', rolesTitle:'Roles', progressTitle:'Progress', kind:'Kind', goal:'Goal', project:'Project', todo:'Task', state:'State', goalText:'What to achieve', what:'What to achieve', doneWhen:'Done when', noDone:'not written yet', original:'User’s original words', who:'Owner', reviewer:'Checker', reviewDefault:'someone who did not do the work, once it is delivered', doing:'In hand', stepDetails:'Steps', noSteps:'No finer division yet.', stepOwner:'unassigned', stepState:'not started', now:'Now', next:'Next', nextDefault:'waiting for the next arrangement', blocked:'Blocked', none:'nothing recorded', nothingLeft:'nothing, it is over', updated:'Last update', noTime:'no time recorded yet', children:'What is below', actual:'actual location', rolesHead:'Roles', progressHead:'Progress', noOwner:'nobody yet', unnamed:'Untitled', statuses:{active:'active',open:'not started',working:'in progress',waiting:'not started',held:'waiting',planned:'planned',claimed:'delivered, awaiting check',partial:'partly done',done:'delivered, awaiting check',verified:'checked and done',closed:'closed',dropped:'dropped',proposed:'proposed, awaiting confirmation',started:'started',reached:'reached',shelved:'set aside',stuck:'stuck'} },
} as unknown as Record<ArchiveLanguage, Words>
const DELIVERED = new Set(['verified', 'closed', 'done'])
const norm = (name: string) => name.toLocaleLowerCase()
function safeName(title: string, id: string, names: Names): string {
  let name = String(title ?? '').normalize('NFC').replace(/[\u0000-\u001f\u007f<>:"/\\|?*]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/g, '')
  if (!name) name = names.about === '说明.md' ? '未命名' : 'Untitled'
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)) name = '_' + name
  if ([names.about, names.roles, names.progress, names.docs, names.produced, names.standalone].some((one) => norm(one) === norm(name))) name = '_' + name
  if (name.length > 48) name = name.slice(0, 38).trimEnd() + '…' + createHash('sha256').update(id).digest('hex').slice(0, 6)
  return name
}
export function folderName(title: string, id: string, language: ArchiveLanguage = 'zh'): string { return safeName(title, id, CAT[language]) }
function writeIfChanged(file: string, text: string): void {
  const next = Buffer.from(text, 'utf8')
  try { if (fs.readFileSync(file).equals(next)) return } catch {}
  const tmp = file + '.piv-write-' + process.pid + '-' + Date.now()
  try { fs.writeFileSync(tmp, next); fs.renameSync(tmp, file) } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch {} }
}
const posix = (rel: string) => rel.split(path.sep).join('/')

export class Archive {
  root: string
  db: DatabaseSync
  paths = new Map<string, string>()
  /** Set by saves inside a transaction. Files are written later by dispatch, never in the transaction.
   *  True at first: what was there before this start gets its folder too. */
  stirred = true
  warnings: string[] = []
  /** What could not be written is tried again a minute later, not on every turn of the wheel. */
  retryAt = 0
  /** Folders of what is over, with nothing under way inside. */
  spare = new Set<string>()
  /** The shell copied everything to another place; what is written from now on goes there. */
  move(root: string): void { this.root = root; this.paths.clear(); this.stirred = true }
  /** For the user's own cards: where it is, and whether it may go. */
  shown(id: string): { folder?: string; folder_spare?: boolean } {
    const folder = this.pathFor(id)
    return folder ? { folder, ...(this.spare.has(id) ? { folder_spare: true } : {}) } : {}
  }
  advance(language: ArchiveLanguage = 'zh', now = Date.now()): ArchiveResult | null {
    if (!this.stirred && !(this.retryAt && now >= this.retryAt)) return null
    return this.syncDatabase(language)
  }
  constructor(db: DatabaseSync, root: string) {
    this.db = db; this.root = root
    db.exec(`CREATE TABLE IF NOT EXISTS archive_folders(item_id TEXT PRIMARY KEY, rel TEXT NOT NULL, names TEXT NOT NULL, created_at TEXT NOT NULL) STRICT;`)
  }
  #row(id: string): Kept | null {
    const r = this.db.prepare('SELECT rel,names FROM archive_folders WHERE item_id=?').get(id) as { rel: string; names: string } | undefined
    return r ? { rel: r.rel, names: JSON.parse(r.names) } : null
  }
  folderOf(id: string): string | null { const r = this.#row(id); return r ? path.basename(r.rel) : null }
  pathFor(id: string): string | null {
    const known = this.paths.get(id) ?? (this.#row(id) ? path.join(this.root, ...this.#row(id)!.rel.split('/')) : null)
    if (known) return fs.existsSync(known) ? known : null
    try {
      const row = this.db.prepare('SELECT doc FROM work_items WHERE json_extract(doc,\'$.work_id\')=?').get(id) as { doc: string } | undefined
      const doc = row ? JSON.parse(row.doc) : null
      const project = doc && (doc.step?.project_id ?? doc.todo_id ?? null) as string | null | undefined
      if (project) return this.pathFor(project)
    } catch {}
    return null
  }
  /** Read authoritative board/work rows and bring the readable copies up to date. Never called inside a transaction. */
  syncDatabase(language: ArchiveLanguage = 'zh'): ArchiveResult {
    this.stirred = false
    this.retryAt = 0
    this.warnings = []
    const cat = CAT[language], names: Names = { about:cat.about, roles:cat.roles, progress:cat.progress, docs:cat.docs, produced:cat.produced, standalone:cat.standalone }
    try { fs.mkdirSync(this.root, { recursive: true }) } catch (e) { this.warnings.push(String((e as Error)?.message ?? e)); this.retryAt = Date.now() + 60_000; return { path:null, warnings:[...this.warnings] } }
    const items: ArchiveItem[] = []
    const byId = new Map<string, ArchiveItem>()
    const room = (space: string) => { try { return (this.db.prepare('SELECT kind FROM spaces WHERE space_id=?').get(space) as { kind?: string } | undefined)?.kind ?? '' } catch { return '' } }
    let namesByMember = new Map<string,string>()
    try {
      const columns=(this.db.prepare("SELECT name FROM pragma_table_info('members')").all() as {name:string}[]).map(x=>x.name)
      const nameCol=columns.includes('display_name')?'display_name':columns.includes('name')?'name':null
      if(nameCol) namesByMember=new Map((this.db.prepare(`SELECT member_id,${nameCol} AS shown FROM members`).all() as {member_id:string;shown:string}[]).map(x=>[x.member_id,x.shown]))
    } catch {}
    const who = (id?: string | null) => id ? namesByMember.get(id) ?? id : null
    let boardRows: {doc:string}[]=[], works: Doc[]=[]
    const rawGoals=new Map<string,Doc>(), boardById=new Map<string,Doc>(), workById=new Map<string,Doc>(), workByTodo=new Map<string,Doc>()
    try { boardRows=this.db.prepare('SELECT doc FROM board_items').all() as {doc:string}[] } catch {}
    try { works=(this.db.prepare('SELECT doc FROM work_items').all() as {doc:string}[]).map(r=>JSON.parse(r.doc)) } catch {}
    for (const row of boardRows) {
      let d: Doc; try { d=JSON.parse(row.doc) } catch { continue }
      if(d.item_id)boardById.set(d.item_id,d); if(d.kind==='goal')rawGoals.set(d.item_id,d)
      if (d.kind==='idea' || !['lobby','room'].includes(room(d.space_id))) continue
      const goal=d.kind==='goal'
      const one: ArchiveItem={ id:d.item_id, kind:goal?'goal':'todo', title:d.title??d.text??cat.unnamed, parentId:goal?d.parent_id??null:d.goal_id??null, standalone:!goal&&!d.goal_id, state:d.state, who:who(d.lead_id??d.owner_id), what:goal?d.text:undefined, original:goal?d.request_text??undefined:undefined, doneWhen:Array.isArray(d.done)?d.done:[], updatedAt:d.updated_at, over:['reached','dropped'].includes(d.state) }
      if(one.standalone) one.parentId=null
      items.push(one); byId.set(one.id,one)
    }
    const over=(w:Doc)=>['verified','closed'].includes(w.state)
    // A matter that waits says what for in its next step; what the user is told is the same as on the workbench.
    const stands=(w:Doc)=>w.state==='waiting'?'held':w.state
    const stopped=(w:Doc)=>over(w)?null:w.stuck||w.takeover?cat.statuses.stuck:w.check_stuck?cat.reviewDefault:w.state==='waiting'?w.next??cat.statuses.held:null
    const checkers=(w:Doc)=>{ const ids=new Set<string>([...(w.checklist?.items??[]).map((i:any)=>i.review?.reviewer),w.review?.reviewer].filter(Boolean)); if(!ids.size&&w.checking?.member_id)ids.add(w.checking.member_id); return ids.size?[...ids].map(who).join(language==='zh'?'、':', '):null }
    const asks=(w:Doc,own:boolean)=>(w.checklist?.items??[]).filter((i:any)=>(i.source==='original')===own&&typeof i.text==='string').map((i:any)=>i.text as string)
    const called=(w:Doc)=>w.title&&w.title!=='work.untitled'?w.title:String(asks(w,true)[0]??'').split('\n')[0].slice(0,80)||cat.unnamed
    const projects=new Map<string,ArchiveItem>()
    for (const w of works) {
      if (!['lobby','room'].includes(room(w.space_id))) continue
      if(w.work_id)workById.set(w.work_id,w); if(w.todo_id&&!w.step)workByTodo.set(w.todo_id,w)
      if (w.step) continue
      if (w.todo_id && byId.has(w.todo_id)) {
        const one=byId.get(w.todo_id)!; one.state=stands(w)??one.state; one.who=who(w.owner_id)??one.who; one.next=over(w)?cat.nothingLeft:w.next??one.next; one.blocked=stopped(w); one.reviewer=checkers(w); one.original=asks(w,true).join('\n')||one.original; one.updatedAt=w.updated_at??one.updatedAt; one.progress=w.progress??one.progress; one.over=over(w)
        // A to-do may become the plan that holds separately stored steps. Its existing folder is the project's folder.
        if (Boolean(w.plan)) { one.doneWhen=asks(w,false); projects.set(w.work_id,one) }
        continue
      }
      const plan=Boolean(w.plan)
      if(!plan && !w.goal_id) { if(byId.has(w.work_id)) continue }
      const one:ArchiveItem={id:w.work_id,kind:plan?'project':'todo',title:called(w),parentId:w.goal_id??null,standalone:!plan&&!w.goal_id,state:stands(w),who:who(w.owner_id),reviewer:checkers(w),next:over(w)?cat.nothingLeft:w.next,blocked:stopped(w),original:asks(w,true).join('\n')||null,doneWhen:asks(w,false),over:over(w),updatedAt:w.updated_at,progress:w.progress,steps:[]}
      if(plan)projects.set(w.work_id,one)
      items.push(one); byId.set(one.id,one)
    }
    const parts=new Map<string,Doc[]>()
    for (const w of works) {
      if (!w.step || !projects.has(w.step.project_id) || !['lobby','room'].includes(room(w.space_id))) continue
      parts.set(w.step.project_id,[...(parts.get(w.step.project_id)??[]),w])
    }
    for(const [id,steps] of parts) {
      const p=projects.get(id)!, name=(w:Doc)=>called(w)+(w.owner_id?language==='zh'?`（${who(w.owner_id)}）`:` (${who(w.owner_id)})`:'')
      steps.sort((x,y)=>(x.step.n??0)-(y.step.n??0))
      p.steps=steps.map(w=>({title:called(w),owner:who(w.owner_id),state:stands(w)}))
      const done=steps.filter(w=>DELIVERED.has(String(w.state)))
      p.state=p.stateLabel=`${done.length}/${steps.length}`+(language==='zh'?' 步已交或已核对':' steps delivered or checked')
      // Whoever leads the project stays its owner; the steps tell who is at what.
      const left=steps.filter(w=>!done.includes(w)), inHand=left.filter(w=>w.state!=='planned')
      p.progress=null; p.doing=inHand.map(name).join(language==='zh'?'；':'; ')||null
      const next=left.find(w=>w.state==='planned'); p.next=next?name(next):null
      const stuck=left.filter(w=>stopped(w)); if(stuck.length)p.blocked=stuck.map(w=>`${name(w)}: ${stopped(w)}`).join(language==='zh'?'；':'; ')
      const latest=steps.map(w=>String(w.updated_at??'')).sort().at(-1); if(latest&&latest>String(p.updatedAt??''))p.updatedAt=latest
    }
    // Being set aside is not a work state of its own in the database. Make it explicit here, with the reason people gave.
    const ownAside=(value:any):string|null=>value==null?null:(typeof value.reason==='string'&&value.reason.trim()?value.reason:'')
    const inheritedAside=(goalId?:string|null):string|null=>{
      const goal=goalId?rawGoals.get(goalId):null
      if(!goal)return null
      const own=ownAside(goal.shelved); if(own!==null)return own
      if(goal.released)return null
      return goal.parent_id?inheritedAside(goal.parent_id):null
    }
    for(const item of items){
      if(['verified','closed','reached','dropped'].includes(String(item.state)))continue
      const boardDoc=boardById.get(item.id), workDoc=workById.get(item.id)??(boardDoc?.kind==='todo'?workByTodo.get(item.id):null)
      let own=ownAside(boardDoc?.shelved)
      if(own===null)own=ownAside(workDoc?.shelved)
      let inherited:string|null=null
      const released=Boolean(boardDoc?.released||workDoc?.released)
      if(own===null&&!released&&boardDoc)inherited=inheritedAside(boardDoc.kind==='goal'?boardDoc.parent_id:boardDoc.goal_id)
      if(own===null&&inherited===null&&!released&&workDoc)inherited=inheritedAside(workDoc.goal_id)
      if(own===null&&inherited===null)continue
      item.state='shelved'; item.stateLabel=language==='zh'?'已搁置':'Set aside'
      item.blocked=own!==null?(own?(language==='zh'?`已搁置：${own}`:`Set aside: ${own}`):(language==='zh'?'已搁置':'Set aside')):(inherited?(language==='zh'?`已搁置：${inherited}`:`Set aside: ${inherited}`):(language==='zh'?'上级目标已搁置':'A goal above is set aside'))
    }
    const rows=this.db.prepare('SELECT item_id,rel,names FROM archive_folders').all() as {item_id:string;rel:string;names:string}[]
    const rels=new Map<string,string>(), before=new Set(rows.map(r=>r.item_id))
    this.paths.clear()
    for(const r of rows){ rels.set(r.item_id,r.rel); if(r.item_id!=='__standalone__')this.paths.set(r.item_id,path.join(this.root,...r.rel.split('/'))) }
    const taken=new Map<string,Set<string>>()
    const take=(parentRel:string,name:string)=>{ let s=taken.get(parentRel); if(!s){s=new Set(rows.filter(r=>path.posix.dirname(r.rel)===parentRel||parentRel===''&&!r.rel.includes('/')).map(r=>norm(path.posix.basename(r.rel))));taken.set(parentRel,s)} s.add(norm(name)) }
    for(const r of rows)take(path.posix.dirname(r.rel)==='.'?'':path.posix.dirname(r.rel),path.posix.basename(r.rel))
    const ensured=new Set<string>(),visiting=new Set<string>()
    const ensure=(item:ArchiveItem):string=>{
      if(rels.has(item.id))return rels.get(item.id)!
      if(visiting.has(item.id))return ''
      if(item.id==='__standalone__'){
        let name=names.standalone; const at=taken.get('')??new Set<string>(); taken.set('',at)
        let n=2; while(at.has(norm(name)))name=names.standalone+'-'+n++; at.add(norm(name))
        this.db.prepare('INSERT OR IGNORE INTO archive_folders(item_id,rel,names,created_at) VALUES(?,?,?,?)').run(item.id,name,JSON.stringify(names),new Date().toISOString())
        rels.set(item.id,this.#row(item.id)!.rel); return rels.get(item.id)!
      }
      visiting.add(item.id)
      let parentRel=''
      if(item.parentId&&byId.has(item.parentId)) parentRel=ensure(byId.get(item.parentId)!)
      else if(item.standalone) parentRel=ensure({id:'__standalone__',kind:'todo',title:names.standalone})
      let name=safeName(item.title,item.id,names)
      const set=taken.get(parentRel)??new Set<string>(); taken.set(parentRel,set)
      if(set.has(norm(name))) name=name+'-'+item.id.replace(/[^a-zA-Z0-9]/g,'').slice(0,8)
      let n=2; while(set.has(norm(name)))name=name.replace(/-\d+$/,'')+'-'+n++
      set.add(norm(name))
      let rel=parentRel?parentRel+'/'+name:name
      // Too deep for the platform: put the same folder at the top rather than losing it.
      if(path.join(this.root,...rel.split('/')).length>220){ rel=name; let already=taken.get('')??new Set<string>(); if(already.has(norm(name))){n=2;while(already.has(norm(rel)))rel=name+'-'+n++;already.add(norm(rel))} taken.set('',already) }
      const savedNames:Names = item.id==='__standalone__'?names:{...names}
      this.db.prepare('INSERT OR IGNORE INTO archive_folders(item_id,rel,names,created_at) VALUES(?,?,?,?)').run(item.id,rel,JSON.stringify(savedNames),new Date().toISOString())
      const stored=this.#row(item.id)!; rels.set(item.id,stored.rel); if(item.id!=='__standalone__')this.paths.set(item.id,path.join(this.root,...stored.rel.split('/')))
      visiting.delete(item.id); return stored.rel
    }
    for(const item of items)ensure(item)
    const fmt=(iso?:string|null)=>{ if(!iso)return cat.noTime; const d=new Date(iso); if(!Number.isFinite(d.getTime()))return cat.noTime; try{return new Intl.DateTimeFormat(language==='zh'?'zh-CN':'en-US',{dateStyle:'medium',timeStyle:'short'}).format(d)}catch{return iso} }
    const status=(v?:string|null,label?:string|null)=>label??(v&&cat.statuses[v])??(v?cat.statuses.active:cat.noTime)
    for(const item of items){
      const row=this.#row(item.id); if(!row)continue
      const dir=path.join(this.root,...row.rel.split('/')); const own=row.names
      if(item.over&&before.has(item.id)&&!fs.existsSync(dir))continue
      try{
        fs.mkdirSync(dir,{recursive:true})
        for(const child of [own.docs,own.produced]){ const p=path.join(dir,child); if(fs.existsSync(p)&&!fs.statSync(p).isDirectory()){this.warnings.push(`${dir}: ${child} occupied by a file; left alone`);continue} fs.mkdirSync(p,{recursive:true}) }
        const subs=items.filter(x=>x.parentId===item.id)
        const state=status(item.state,item.stateLabel); const owner=item.who??cat.noOwner
        const explain=[HEAD[language],'',`# ${item.title}`,'',`- ${cat.kind}：${cat[item.kind]}`,`- ${cat.state}：${state}`,...(item.state==='shelved'&&item.blocked?[`- ${cat.blocked}：${item.blocked}`]:[]),'',`## ${item.kind==='goal'?cat.goalText:cat.what}`,'',item.what??item.title,'',`## ${cat.doneWhen}`,'',...(item.doneWhen?.length?item.doneWhen.map(one=>`- ${one}`):[cat.noDone]),...(item.original?['',`## ${cat.original}`,'',item.original]:[]),''].join('\n')
        const roles=[HEAD[language],'',`# ${cat.rolesTitle} · ${item.title}`,'',`- ${cat.who}：${owner}`,`- ${cat.reviewer}：${item.reviewer??cat.reviewDefault}`,'',...(item.steps?.length?[`## ${cat.stepDetails}`,'',...item.steps.map((s,i)=>`${i+1}. ${s.title} — ${s.owner??cat.stepOwner}（${status(s.state)}）`),'']:[cat.noSteps,''])].join('\n')
        const progress=[HEAD[language],'',`# ${cat.progressHead} · ${item.title}`,'',`- ${cat.now}：${item.progress?`${state}${language==='zh'?'。最近一次交代：':'. Last word on it: '}${item.progress}`:state}`,`- ${cat.who}：${owner}`,...(item.doing?[`- ${cat.doing}：${item.doing}`]:[]),`- ${cat.next}：${item.next??cat.nextDefault}`,`- ${cat.blocked}：${item.blocked??cat.none}`,`- ${cat.updated}：${fmt(item.updatedAt)}`,'',...(subs.length?[`## ${cat.children}`,'',...subs.map(s=>{const rp=this.#row(s.id)?.rel??'';const relative=path.posix.relative(row.rel,rp);return `- ${s.title}：${status(s.state)}${relative.startsWith('..')?`（${cat.actual}：${rp}）`:''}`})]:[]),''].join('\n')
        for(const [name,text] of [[own.about,explain],[own.roles,roles],[own.progress,progress]] as const){
          try{writeIfChanged(path.join(dir,name),text.trimEnd()+'\n')}catch(e){this.warnings.push(`${name}: ${String((e as Error)?.message??e)}`)}
        }
      }catch(e){
        // Never made: it is not taken for one the user threw away.
        if(!before.has(item.id)&&!fs.existsSync(dir))this.db.prepare('DELETE FROM archive_folders WHERE item_id=?').run(item.id)
        this.warnings.push(`${item.id}: ${String((e as Error)?.message??e)}`)}
    }
    const at=(id:string)=>rels.get(id)??'', going=items.filter(item=>!item.over)
    this.spare=new Set(items.filter(item=>item.over&&at(item.id)&&!going.some(one=>at(one.id).startsWith(at(item.id)+'/'))).map(item=>item.id))
    if(this.warnings.length)this.retryAt=Date.now()+60_000
    return {path:this.root,warnings:[...this.warnings]}
  }
}
