import {randomUUID,randomBytes} from 'node:crypto'
import {existsSync,lstatSync,mkdirSync,realpathSync} from 'node:fs'
import {dirname,join} from 'node:path'
import {operator} from '../group/state.mjs'
import {CoreError,atomic,digest,now,validId} from './storage.mjs'
import {cleanText,publicReply} from './projection.mjs'

const bad=()=>new CoreError('invalid_memory',400)
const missing=()=>new CoreError('not_found',404)
const privateWords=/私下说|私下聊|不外传|别外传|保密|别告诉|不要告诉|不[要许]分享|不要共享|仅你可见|只告诉你|不要转述|keep (?:it |this )?private|do not share/i
const later=/刚才|刚刚|上一[条句话段]|之前那|前面那/
const secret=/(?:密码|口令|凭据|密钥|令牌|token|secret|authorization|cookie|password|passwd|api[ _-]?key)\s*(?:[:=：]|是|\s)\s*\S|(?:gh[pousr]_|github_pat_|AKIA|AIza|xox[baprs]-)[\w-]{8,}|:\/\/[^/\s]+:[^/\s]+@|eyJ[\w-]+\.[\w-]+\.[\w-]+|-----BEGIN .*KEY/i
export function safeMemory(s,max=500) {
  if (typeof s!=='string'||!s.trim()||s.length>max) return false
  const value=s.normalize('NFKC').replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu,'')
  return cleanText(value,max) && !secret.test(value) && !publicReply(value)?.redacted &&
    !/[\p{Cf}\p{Cs}\x00-\x08\x0b\x0c\x0e-\x1f]/u.test(s)
}

function location(dir) {
  let p=realpathSync.native(dir)
  for (;;) {
    if (existsSync(join(p,'.git'))) throw new CoreError('memory_in_repository',400)
    if (p===dirname(p)) break
    p=dirname(p)
  }
  const root=join(realpathSync.native(dir),'memory')
  mkdirSync(root,{recursive:true,mode:0o700})
  if (lstatSync(root).isSymbolicLink()) throw new CoreError('invalid_memory_path',400)
  return root
}

// Only the core connection writes. SQLite's rollback journal commits the main
// ledger and both attached files together. Never mount two members at once.
export class Memory {
  constructor(ledger,dir) {
    this.l=ledger
    this.db=ledger.db
    this.dir=location(dir)
    this.attach('work','work')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work.options(id INTEGER PRIMARY KEY,salt TEXT,share INTEGER,revision INTEGER) STRICT;
      CREATE TABLE IF NOT EXISTS work.locks(hash TEXT PRIMARY KEY,kind TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS work.dependencies(child TEXT,parent TEXT,PRIMARY KEY(child,parent)) STRICT;
      CREATE INDEX IF NOT EXISTS work.dep_parent ON dependencies(parent);
      CREATE TABLE IF NOT EXISTS work.changes(request TEXT PRIMARY KEY,fingerprint TEXT,receipt TEXT,at TEXT) STRICT;
      CREATE TABLE IF NOT EXISTS work.projections(attempt TEXT PRIMARY KEY,refs TEXT NOT NULL) STRICT;
    `)
    this.db.prepare('INSERT OR IGNORE INTO work.options VALUES(1,?,1,1)').run(randomBytes(32).toString('hex'))
    this.salt=this.db.prepare('SELECT salt FROM work.options').get().salt
    ledger.memory=this
  }
  attach(alias,name) {
    const path=join(this.dir,name+'.sqlite')
    if (existsSync(path) && (!lstatSync(path).isFile() || lstatSync(path).nlink>1)) throw new CoreError('invalid_memory_path',400)
    this.db.prepare('ATTACH DATABASE ? AS '+alias).run(path)
    this.db.exec(`
      PRAGMA ${alias}.synchronous=FULL;
      PRAGMA ${alias}.secure_delete=ON;
      CREATE TABLE IF NOT EXISTS ${alias}.cards(
        id TEXT PRIMARY KEY,member TEXT NOT NULL,space TEXT NOT NULL,message TEXT NOT NULL,attempt TEXT NOT NULL,
        text TEXT NOT NULL,knowledge TEXT NOT NULL,authority TEXT NOT NULL,revision INTEGER NOT NULL,
        state TEXT NOT NULL,created TEXT NOT NULL,updated TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS ${alias}.by_source ON cards(space,message);
      CREATE TABLE IF NOT EXISTS ${alias}.versions(id TEXT,revision INTEGER,body TEXT,PRIMARY KEY(id,revision)) STRICT;
      CREATE VIRTUAL TABLE IF NOT EXISTS ${alias}.words USING fts5(text,tokenize='trigram');
    `)
  }
  mount(member) {
    if (this.member===member) return
    if (!validId(member)||member===operator||!this.db.prepare('SELECT 1 FROM members WHERE member_id=?').get(member)) throw missing()
    if (this.member) this.db.exec('DETACH DATABASE social')
    this.member=null
    this.attach('social','social-'+digest(member))
    this.member=member
  }
  key(value) { return digest(this.salt+JSON.stringify(value)) }
  locked(value,kind) {
    const row=this.db.prepare('SELECT kind FROM work.locks WHERE hash=?').get(this.key(value))
    return !!row && (!kind || row.kind===kind)
  }
  lock(value,kind) { this.db.prepare('INSERT OR IGNORE INTO work.locks VALUES(?,?)').run(this.key(value),kind) }
  settings(input) {
    if (input) {
      if (typeof input.share_direct!=='boolean'||!Number.isSafeInteger(input.revision)) throw bad()
      if (!this.db.prepare('UPDATE work.options SET share=?,revision=revision+1 WHERE revision=?')
        .run(+input.share_direct,input.revision).changes) throw new CoreError('revision_conflict',409)
    }
    const row=this.db.prepare('SELECT share,revision FROM work.options').get()
    return {share_direct:!!row.share,revision:row.revision}
  }

  // Privacy directives are honored synchronously, including when no agent replies.
  observe(space,key,body,privateFlag) {
    if (!privateFlag && !privateWords.test(body)) return
    this.lock(['source',space,key],'private')
    if (!later.test(body)) return
    const prev=this.db.prepare(`SELECT message_id FROM messages WHERE space_id=? AND message_id<>?
      AND author_id=? AND posted=1 ORDER BY rowid DESC LIMIT 1`).get(space,key,operator)
    if (!prev) return
    this.lock(['source',space,prev.message_id],'withdraw')
    for (const row of this.db.prepare('SELECT * FROM work.cards WHERE space=? AND message=?').all(space,prev.message_id)) {
      this.invalidate(row.id)
      this.purge('work',row,'withdraw')
    }
  }
  invalidate(id) {
    const rows=this.db.prepare(`WITH RECURSIVE affected(id) AS (
      SELECT child FROM work.dependencies WHERE parent=? UNION
      SELECT d.child FROM work.dependencies d JOIN affected a ON d.parent=a.id
    ) SELECT id FROM affected`).all(id)
    for (const item of rows) {
      this.lock(['invalid',item.id],'source_changed')
      const derived=this.db.prepare('SELECT * FROM work.cards WHERE id=?').get(item.id)
      if (derived) this.purge('work',derived,'withdraw')
    }
  }
  purge(alias,row,kind) {
    this.lock(['source',row.space,row.message],kind)
    for (const v of this.db.prepare('SELECT body FROM '+alias+'.versions WHERE id=?').all(row.id)) {
      this.lock(['text',JSON.parse(v.body).text],kind)
    }
    this.db.prepare(`DELETE FROM ${alias}.words WHERE rowid=(SELECT rowid FROM ${alias}.cards WHERE id=?)`).run(row.id)
    this.db.prepare(`DELETE FROM ${alias}.versions WHERE id=?`).run(row.id)
    this.db.prepare(`DELETE FROM ${alias}.cards WHERE id=?`).run(row.id)
    this.lock(['deleted',row.id],kind)
  }
  // 中文没有空格，整句当一个词就永远查不到；索引里再放一份三字片段（第 3 条）
  indexText(text) {
    const grams=new Set()
    for (const run of text.match(/[\p{Script=Han}]+/gu)??[]) {
      for (let i=0;i+3<=run.length;i++) grams.add(run.slice(i,i+3))
    }
    for (const word of text.match(/[A-Za-z0-9_]{3,}/g)??[]) grams.add(word.toLowerCase())
    return grams.size? text+' '+[...grams].join(' ') : text
  }

  save(alias,row) {
    const {id,member,space,message,attempt,text,knowledge,authority,revision,state,created,updated}=row
    this.db.prepare(`INSERT INTO ${alias}.cards VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET text=excluded.text,revision=excluded.revision,state=excluded.state,
      authority=excluded.authority,knowledge=excluded.knowledge,updated=excluded.updated`)
      .run(id,member,space,message,attempt,text,knowledge,authority,revision,state,created,updated)
    this.db.prepare(`INSERT INTO ${alias}.versions VALUES(?,?,?)`).run(id,revision,JSON.stringify({text,state,authority,updated}))
    const {rowid}=this.db.prepare(`SELECT rowid FROM ${alias}.cards WHERE id=?`).get(id)
    this.db.prepare(`DELETE FROM ${alias}.words WHERE rowid=?`).run(rowid)
    if (state==='active') this.db.prepare(`INSERT INTO ${alias}.words(rowid,text) VALUES(?,?)`).run(rowid,this.indexText(text))
  }
  source(row,actor) {
    if (!this.l.canRead(row.space,actor,row.message)) return null
    const space=this.l.space(row.space,false,actor)
    if (space.kind==='room' && actor!==operator && !this.l.joined(row.space,actor)) return null
    return {space_id:row.space,message_id:row.message}
  }
  // 第 4、6 条：为什么这条是私人的 —— 说过不外传 / 收回过 / 成员自己判为私人
  privateReason(row,alias) {
    // ① 先看来源锁（说过不外传 / 收回过），再看成员自己判为私人
    const kind=this.db.prepare('SELECT kind FROM work.locks WHERE hash=?').get(this.key(['source',row.space,row.message]))?.kind
    if (kind==='private') return 'said_private'
    if (kind==='withdraw') return 'withdrawn'
    if (alias==='social'&&row.state==='private') return 'member_kept'
    return null
  }

  view(row,alias,actor) {
    if (this.locked(['invalid',row.id])) return
    const source=this.source(row,actor)
    if (!source && (actor===operator || alias==='social')) return
    const kind=this.db.prepare('SELECT kind FROM spaces WHERE space_id=?').get(row.space)?.kind
    return {id:row.id,member_id:row.member,scope:alias,text:row.text,revision:row.revision,state:row.state,
      knowledge:row.knowledge,authority:row.authority,created_at:row.created,updated_at:row.updated,
      ...(this.privateReason(row,alias)?{private_reason:this.privateReason(row,alias)}:{}),
      ...(kind==='direct'?{from_direct:true}:{}),...(source?{source}:{})}
  }
  find({member_id:member,q='',scope,state='active',author,after,before,space,limit=40},actor=operator) {
    if (member && actor!==operator && member!==actor) throw missing()
    if (actor!==operator) member=actor
    if (member) this.mount(member)
    if (typeof q!=='string'||q.length>200||!Number.isInteger(+limit)||+limit<1||+limit>100 ||
        (scope&&!['work','social'].includes(scope)) || (scope==='social'&&!member)) throw bad()
    const out=[]
    // Cap each store independently before merging, even when work is much larger.
    for (const alias of member?['work','social']:['work']) {
      if (scope&&scope!==alias) continue
      const args=[],clauses=[]
      let accepted=0
      if (state!=='all') {clauses.push('state=?');args.push(state)}
      if (author) {clauses.push('member=?');args.push(author)}
      if (after) {clauses.push('updated>=?');args.push(after)}
      if (before) {clauses.push('updated<?');args.push(before)}
      if (space) {clauses.push('space=?');args.push(space)}
      if (q.trim()) {
        if ([...q].length>=3 && state==='active') {
          clauses.push(`rowid IN (SELECT rowid FROM ${alias}.words WHERE words MATCH ?)`)
          args.push('"'+q.replaceAll('"','""')+'"')
        } else {clauses.push('instr(lower(text),lower(?))>0');args.push(q)}
      }
      const rows=this.db.prepare(`SELECT * FROM ${alias}.cards ${clauses.length?'WHERE '+clauses.join(' AND '):''}
        ORDER BY updated DESC,rowid DESC`).iterate(...args)
      for (const row of rows) {
        const card=this.view(row,alias,actor)
        if (card) { out.push(card);if (++accepted>=+limit) break }
      }
    }
    return {items:out.sort((a,b)=>b.updated_at.localeCompare(a.updated_at)).slice(0,+limit)}
  }
  get(id,member) {
    if (member) this.mount(member)
    for (const alias of member?['work','social']:['work']) {
      const row=this.db.prepare(`SELECT * FROM ${alias}.cards WHERE id=?`).get(id)
      if (row && this.view(row,alias,operator)) return {row,alias}
    }
    throw missing()
  }
  detail(id,member) {
    const {row,alias}=this.get(id,member)
    const versions=this.db.prepare(`SELECT revision,body FROM ${alias}.versions WHERE id=? ORDER BY revision DESC`).all(id)
    return {memory:this.view(row,alias,operator),versions:versions.map(r=>({revision:r.revision,...JSON.parse(r.body)}))}
  }

  change(id,input,trusted=false) {
    if (!validId(input?.client_request_id)||!Number.isSafeInteger(input.revision)) throw bad()
    const {action,revision,member_id:member}=input
    if (!['correct','outdated','withdraw','forget','share'].includes(action)) throw bad()
    // ① override 只认 IPC 的 trusted===true；HTTP 一律 403
    const wantedOverride=input.override===true
    const trustedNow=trusted===true
    if (wantedOverride && !trustedNow) throw new CoreError('trusted_only',403)
    if (!trustedNow && ['forget','share'].includes(action)) throw new CoreError('trusted_only',403)
    // ① 指纹含 override：带与不带是两次不同的请求
    const request=this.key(input.client_request_id),fingerprint=this.key([id,action,revision,member,input.text,input.override===true])
    const prior=this.db.prepare('SELECT * FROM work.changes WHERE request=?').get(request)
    if (prior) {
      if (fingerprint!==prior.fingerprint) throw new CoreError('request_conflict',409)
      return {...JSON.parse(prior.receipt),deduplicated:true}
    }
    const {row,alias}=this.get(id,member)
    this.mount(row.member)
    if (row.revision!==revision) throw new CoreError('revision_conflict',409)
    return atomic(this.db,()=>{
      this.invalidate(id)
      const next={...row,revision:revision+1,updated:now()}
      if (action==='forget') this.purge(alias,row,'forget')
      else if (action==='withdraw') {
        if (alias!=='work') throw bad()
        this.purge(alias,row,'withdraw')
        this.save('social',{...next,id:randomUUID(),state:'private'})
      } else if (action==='share') {
        const override=wantedOverride&&trustedNow
        const forgotten=['deleted','forget'].includes(this.db.prepare('SELECT kind FROM work.locks WHERE hash=?')
          .get(this.key(['source',row.space,row.message]))?.kind)
        if (alias!=='social'||!safeMemory(input.text)||forgotten||
            (!override&&(this.locked(['source',row.space,row.message])||privateWords.test(input.text)))||
            this.locked(['text',input.text])) throw bad()
        this.save('social',{...next,state:'shared'})
        next.id=randomUUID()
        next.revision=1
        this.save('work',{...next,state:'active',authority:'user',text:input.text.trim()})
        this.db.prepare('INSERT INTO work.dependencies VALUES(?,?)').run(next.id,id)
      } else {
        if (action==='correct') {
          if (!safeMemory(input.text) || (alias==='work'&&privateWords.test(input.text))) throw bad()
          next.text=input.text.trim()
          next.authority='user'
          next.knowledge='witnessed'
          // 第 5 条：改正就是让它重新算数（说法不一 / 过时的都要变回有效）
          next.state='active'
        } else next.state='outdated'
        this.save(alias,next)
      }
      const receipt={action,id:next.id,revision:next.revision,deduplicated:false}
      this.db.prepare('INSERT INTO work.changes VALUES(?,?,?,?)').run(request,fingerprint,JSON.stringify(receipt),now())
      return receipt
    })
  }

  // Queries run against the current member's private file and shared work only.
  // Keep enough provenance to suppress stale writebacks and linked derivatives.
  project(b,attempt,rows) {
    const member=b.member_id
    const session=this.l.dispatch.get(b.space_id,member)
    if (this.l.book?.policy?.otherHumans || this.member!==member) return {}
    const first=!session.memoryOpened
    // 第 3 条：中文按三字片段查（索引里也存了片段），按命中多少排，再补最近的
    // ④ 摘要投递也算可见内容：用实际可见的正文检索，不只看全文投递
    const text=rows.map(r=>r.body).join(' ')
    const grams=new Set()
    for (const run of text.match(/[\p{Script=Han}]+/gu)??[]) {
      for (let i=0;i+3<=run.length;i++) grams.add(run.slice(i,i+3))
    }
    for (const word of text.match(/[A-Za-z0-9_]{3,}/g)??[]) grams.add(word.toLowerCase())
    // 很短的问句（「钥匙」「发票」）没有三字片段，补两字片段去查，别只剩最近几条
    if (text.trim().length<=12) {
      for (const run of text.match(/[\p{Script=Han}]+/gu)??[]) {
        for (let i=0;i+2<=run.length;i++) grams.add(run.slice(i,i+2))
      }
    }
    const hits=new Map()
    for (const q of [...grams].slice(0,24)) {
      for (const item of this.find({q,limit:3},member).items) {
        hits.set(item.id,{item,score:(hits.get(item.id)?.score??0)+1})
      }
    }
    const matches=[...hits.values()].sort((left,right)=>right.score-left.score).map(hit=>hit.item)
    const recent=['work','social'].map(scope=>this.find({scope,limit:6},member).items)
    for (let i=0;i<6;i++) for (const list of recent) if (list[i]) matches.push(list[i])
    // 第 10 条：老大改过或定下的排最前，单独留一份额度，别被杂事挤掉
    const pinned=this.find({scope:'work',state:'active'},member).items.filter(item=>item.authority==='user')
    matches.unshift(...pinned)
    const cards=[],refs={},shortOf=new Map()
    let budget=first?2000:900
    // 第 10 条：老大那一类单独留额度，别把查询命中的和最近的挤没
    let pinnedBudget=Math.min(first?800:400,budget)
    const pinnedIds=new Set(pinned.map(item=>item.id))
    // 被查询命中的（含老大改过的）走正常额度；只有「没命中的老大定稿」才吃保底额度
    const hitIds=new Set(hits.keys())
    for (const item of matches) {
      if (refs[item.id]) continue
      const {id,revision,member_id,authority,scope,text}=item
      // 第 11 条：给成员的是本轮短号（m1、m2），64 位 id 由核心自己映射回去
      const ref='m'+(shortOf.size+1)
      // 第 9 条：卡上带记录日期，到天就够，成员分得清上周和今天
      const card={id:ref,revision,member_id,authority,scope,text,noted_at:String(item.created_at??'').slice(0,10),
        knowledge:member_id===member?item.knowledge:'heard',...(item.from_direct?{from_direct:true}:{})}
      // Only the same audience may receive an original, never through a shared index.
      if (item.source?.space_id===b.space_id && member_id===member && authority!=='user') {
        const original=this.l.message(b.space_id,item.source.message_id,member).body
        if (safeMemory(original,180) && !this.locked(['source',b.space_id,item.source.message_id])) card.original=original
      }
      const cost=Buffer.byteLength(JSON.stringify(card))
      const keptByReserve=pinnedIds.has(id)&&!hitIds.has(id)
      if (keptByReserve) {
        if (cost>pinnedBudget) continue
        pinnedBudget-=cost
      } else {
        if (cost>budget) continue
        budget-=cost
      }
      refs[id]=revision
      shortOf.set(ref,id) // ③ 只有真的进卡（过了预算）才登记短号
      cards.push(card)
    }
    session.memoryOpened=true
    // '__ref' 存本轮短号 → 真 id；其余键仍是 id → 版本号（finish 的守卫要用）
    const record={...refs,__ref:Object.fromEntries(shortOf)}
    this.db.prepare('INSERT INTO work.projections VALUES(?,?)').run(attempt,JSON.stringify(record))
    return {memory:{member_id:member,cards}}
  }

  finish(b,turn,result) {
    const member=b.member_id
    const seen=this.db.prepare('SELECT refs FROM work.projections WHERE attempt=?').get(turn.attempt_id)
    if (!seen || !Array.isArray(result.memories) || this.member!==member) return
    const record=JSON.parse(seen.refs)
    const shortMap=record.__ref??{}
    const refs=Object.fromEntries(Object.entries(record).filter(([key])=>key!=='__ref'))
    const realId=value=>shortMap[value]??value
    const inputs=JSON.parse(turn.inputs)
    // Never accept an unlabelled paraphrase of stale context. Even a writer
    // omitting based_on cannot reinstate a fact corrected during its turn.
    for (const [id,revision] of Object.entries(refs)) {
      const card=this.db.prepare('SELECT state,revision FROM work.cards WHERE id=? UNION ALL SELECT state,revision FROM social.cards WHERE id=?').get(id,id)
      if (!card||card.state!=='active'||card.revision!==revision||this.locked(['invalid',id])) return
    }
    if (inputs.some(id=>{
      const raw=this.db.prepare('SELECT body FROM messages WHERE space_id=? AND message_id=?').get(b.space_id,id)?.body
      return raw && !safeMemory(raw,65536)
    })) return
    const batchPrivate=inputs.some(message=>this.locked(['source',b.space_id,message]))
    for (const [i,note] of result.memories.slice(0,4).entries()) {
      if (!note || !safeMemory(note.text) || !inputs.includes(note.message_id)) continue
      const message=note.message_id, space=b.space_id
      // 第 1 条：这一轮收到就算数（摘要也算），能不能读由 canRead 决定；不再要求 mode='full'
      const row=this.db.prepare("SELECT m.body,m.author_id FROM messages m JOIN deliveries d USING(space_id,message_id) "+
        "WHERE m.space_id=? AND d.message_id=? AND d.member_id=? AND d.attempt_id=?")
        .get(space,message,member,turn.attempt_id)
      if (!row || !safeMemory(row.body,4000) || !this.l.canRead(space,member,message)) continue
      const lock=this.db.prepare('SELECT kind FROM work.locks WHERE hash=?').get(this.key(['source',space,message]))
      if (lock && lock.kind!=='private') continue
      const text=note.text.trim()
      if (this.locked(['text',text])) continue
      const origin=this.l.space(space,false,member)
      const restricted=origin.kind==='direct'||origin.kind==='room'
      const privateOnly=batchPrivate || lock || privateWords.test(row.body) || privateWords.test(text) ||
        (origin.kind==='direct'&&!this.settings().share_direct)
      const work=note.scope==='work' && !privateOnly && (!restricted ||
        (!text.includes(row.body.trim()) && !text.includes(space) &&
        (origin.kind!=='room'||!text.includes(origin.title))))
      const alias=work?'work':'social'
      // ③ based_on 先判数组；短号必须在本轮映射里，未知一律 fail closed
      const rawParents=note.based_on??[]
      if (!Array.isArray(rawParents)) continue
      const unknown=rawParents.some(value=>!Object.hasOwn(shortMap,value)&&!Object.hasOwn(refs,value))
      if (unknown) continue
      const parents=rawParents.map(realId)
      if (!Array.isArray(parents)||parents.length>8||parents.some(id=>{
        if (!validId(id)||!Object.hasOwn(refs,id)||this.locked(['invalid',id])) return true
        const parent=this.db.prepare('SELECT revision,state FROM work.cards WHERE id=?').get(id) ??
          (!work && this.db.prepare('SELECT revision,state FROM social.cards WHERE id=?').get(id))
        return !parent||parent.state!=='active'||refs[id]!==parent.revision
      })) continue
      // 第 8 条：工作库里已有去掉空白标点后相同的有效条目，就不再新建
      // ⑤ 只去空白和「无意义」标点，保留 + - . % 之类的数学符号，避免把不同的值当成同一件事
      const flat=value=>String(value??'').replace(/[\s\u3000]/gu,'')
        .replace(/[，。、；：！？“”‘’（）【】《》,;:!?()\[\]{}"']/gu,'').toLowerCase()
      if (alias==='work') {
        const same=this.db.prepare("SELECT id,text FROM work.cards WHERE state='active'").all()
          .find(card=>flat(card.text)===flat(text))
        if (same) continue
      }
      const id=this.key([turn.attempt_id,i])
      if (this.locked(['deleted',id]) || this.db.prepare('SELECT 1 FROM work.cards WHERE id=? UNION SELECT 1 FROM social.cards WHERE id=?').get(id,id)) continue
      const at=now()
      // 第 2 条：不是老大本人说的，一律按「听说」记，不能冒充老大说的
      const fromUser=row.author_id===operator
      const knowledge=fromUser
        ? (['witnessed','heard','inferred','generated'].includes(note.knowledge)?note.knowledge:'generated')
        : 'heard'
      // 第 7 条：新说法能不能顶掉旧的，看权威等级（老大 > 成员 > 推断）
      const replacedBy=realId(note.replaces)
      const replaces=validId(replacedBy)&&Object.hasOwn(refs,replacedBy)?replacedBy:null
      const rank=level=>level==='user'?3:level==='member'?2:1
      const mine=fromUser?'user':(knowledge==='inferred'?'inference':'member')
      let state='active'
      if (replaces) {
        const oldWork=this.db.prepare('SELECT * FROM work.cards WHERE id=?').get(replaces)
        const oldRow=oldWork??this.db.prepare('SELECT * FROM social.cards WHERE id=?').get(replaces)
        const oldAlias=oldWork?'work':'social'
        // ② 先校验：旧卡要存在、有效、和新的同库；老大手改过的不许被自动提炼顶掉
        const sameLibrary=oldRow?((oldAlias==='work')===(alias==='work')):false
        const usable=Boolean(oldRow)&&oldRow.state==='active'&&sameLibrary
        if (!usable||oldRow.authority==='user'||rank(mine)<rank(oldRow.authority)) state='disputed'
        else {
          // ② 旧卡加一个新版本（原版保留，不覆盖 versions），再标过时、失效派生
          const replacedAt=now(),nextRevision=oldRow.revision+1
          this.db.prepare('INSERT INTO '+oldAlias+'.versions VALUES(?,?,?)')
            .run(oldRow.id,nextRevision,JSON.stringify({text:oldRow.text,state:'outdated',authority:oldRow.authority,updated:replacedAt,replaced_by:id}))
          this.db.prepare('UPDATE '+oldAlias+'.cards SET state=?,revision=?,updated=? WHERE id=?')
            .run('outdated',nextRevision,replacedAt,oldRow.id)
          this.db.prepare('DELETE FROM '+oldAlias+'.words WHERE rowid=(SELECT rowid FROM '+oldAlias+'.cards WHERE id=?)').run(oldRow.id)
          this.invalidate(oldRow.id)
        }
      }
      this.save(alias,{id,member,space,message,attempt:turn.attempt_id,text,knowledge,revision:1,
        authority:knowledge==='inferred'?'inference':'member',state,created:at,updated:at})
      for (const parent of new Set(parents)) this.db.prepare('INSERT INTO work.dependencies VALUES(?,?)').run(id,parent)
    }
  }
}
