import { SessionBook } from './sessions.mjs'
import { awakeTimeout } from './awake.mjs'
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { CoreError, atomic, digest, record, validId } from './storage.mjs'
import { createAdapter } from './adapters.mjs'
import { platformNames, supported } from './platforms.mjs'
import { managed, runtimeHash, validateBinding } from './turns.mjs'
import { project, publicReply, TurnStream } from './projection.mjs'
import { operator } from '../group/state.mjs'

const fail=code=>new CoreError(code,409)
function trustedTitle(value,fallback) {
  if (typeof value!=='string') return fallback
  const text=value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]+/gu,' ').replace(/\s+/gu,' ').trim()
  const safe=publicReply(text)?.reply
  return safe?Array.from(safe).slice(0,80).join(''):fallback
}

function persist(db,b) {
  const {executable,...config}=b
  db.prepare(`INSERT OR REPLACE INTO connections(space_id,member_id,binding_rev,config) VALUES(?,?,?,?)`)
    .run(b.space_id,b.member_id,b.binding_rev,JSON.stringify(config))
}

export class Connections {
  refs=new Map()
  locks=new Set()
  commands=new Set()
  inFlight=new Set()
  liveRefs=new Set()
  constructor(dispatch,provider,policy) {
    this.dispatch=dispatch
    this.provider=provider
    this.ledger=dispatch.ledger
    this.db=dispatch.db
    this.ledger.connections=this
    this.book=new SessionBook(this,policy)
  }

  async discover() {
    const platforms=await Promise.all([...platformNames.keys()].map(platform=>this.catalog(platform)))
    return {platforms}
  }

  async catalog(platform,privateView=false) {
    const name=platformNames.get(platform)
    for (const [token,entry] of this.refs) if (entry.expiry<Date.now()) this.refs.delete(token)
    const source=await this.provider.list(platform).catch(()=>null)
    const installed=!!source?.installed
    const problem=!supported(platform)?'unsupported_platform':!installed?'not_installed':
      source.problem?'discovery_failed':null
    const sessions=[]
    if (supported(platform)&&installed) {
      for (const item of source.sessions??[]) {
        if (item.busy||item.unavailable||!validId(item.session_ref)||!isAbsolute(item.cwd??'')) continue
        const ref=randomUUID()
        const title=name+' · '+(sessions.length+1)
        const time=new Date(item.last_used??NaN)
        this.refs.set(ref,{platform,title,session_ref:item.session_ref,cwd:item.cwd,expiry:Date.now()+300000})
        sessions.push({ref,title:privateView?trustedTitle(item.title,title):title,last_used:Number.isFinite(time.valueOf())?time.toISOString():null})
      }
    }
    const online=[...this.dispatch.sessions.values()].filter(s=>s.binding.platform===platform&&
      ['ready','busy'].includes(s.status)&&s.binding.space_id==='lobby')
    // Members that left from here. Only the platform is kept of their old connection, enough to ask them back.
    const former=this.db.prepare(`SELECT c.member_id FROM connections c JOIN native_bindings n USING(space_id,member_id,binding_rev)
      WHERE c.space_id='lobby' AND c.enabled=0 AND json_extract(c.config,'$.platform')=? ORDER BY n.rowid DESC`).all(platform)
      .map(r=>r.member_id).filter(id=>!this.dispatch.root(id))
    return {platform,name,installed,problem,sessions,former_member_ids:former,connected:!!online.length,
      can_chat:online.some(s=>s.binding.verified===true),can_act:false}
  }

  restore(initial) {
    const saved=this.db.prepare("SELECT * FROM connections ORDER BY space_id='lobby' DESC,rowid").all()
    for (const b of initial) {
      if (!saved.some(row=>row.member_id===b.member_id&&row.space_id===b.space_id)) this.dispatch.add(b)
    }
    for (const row of saved) {
      if (!row.enabled) continue
      const b=JSON.parse(row.config)
      if (b.executable) {
        // Migrate the old fingerprint only if the stored file path, cwd and
        // session all still match the original registration.
        atomic(this.db,()=>{
          const result=this.db.prepare(`UPDATE native_bindings SET runtime_hash=? WHERE space_id=? AND member_id=?
            AND binding_rev=? AND platform=? AND session_hash=? AND runtime_hash=?`)
            .run(runtimeHash({...b,[managed]:true}),b.space_id,b.member_id,b.binding_rev,b.platform,
              digest(JSON.stringify([b.domain,b.session_ref])),runtimeHash(b))
          if (result.changes) persist(this.db,b)
        })
        delete b.executable
      }
      if (b.space_id!=='lobby' && (!this.dispatch.root(b.member_id)||!this.ledger.allowed(b.space_id,b.member_id))) continue
      this.book.remember(b,'legacy')
      this.dispatch.add(b,this.lifecycle(b.lazy))
    }
    this.ledger.preferences.updateNames()
  }

  resolve(b) {
    if (!b.lazy) this.provider.guard?.(b)
    const root=this.dispatch.root(b.member_id)?.binding
    if (b.space_id!=='lobby' && root && !root[managed]) return root.executable
    return this.provider.executable(b.platform)
  }

  lifecycle(lazy=false) {
    const lifecycle={resolve:b=>this.resolve(b),persist:(db,b)=>{persist(db,b);this.book.save(b)}}
    if (lazy) lifecycle.allocate=async b=>{
      const root=this.dispatch.root(b.member_id)
      if (!root || root.status==='unavailable' || this.closed) throw fail('not_ready')
      const actual=await this.book.allocate(b)
      return {...b,cwd:actual.cwd,session_ref:actual.session_ref,choice_reason:actual.choice_reason,user_session:actual.user_session===true,lazy:false}
    }
    return lifecycle
  }

  // Reserve an isolated route without starting a process. Only a delivery
  // with a wake reason can materialize it. No lobby transcript is copied.
  prepare(id) {
    if (id==='lobby') return
    const space=this.ledger.space(id)
    if (space.state==='archived') return
    const members=this.ledger.describe(space).member_ids
    for (const member of members) {
      const root=this.dispatch.root(member)
      if (!root||root.held||root.status==='unavailable'||this.dispatch.get(id,member)) continue
      const b=root.binding
      const previous=this.db.prepare('SELECT max(binding_rev) AS rev FROM native_bindings WHERE space_id=? AND member_id=?').get(id,member)
      const child={member_id:member,display_name:b.display_name,platform:b.platform,space_id:id,domain:'cli',
        cwd:b.cwd,executable:b.executable,session_ref:randomUUID(),title:platformNames.get(b.platform),
        purpose:'chat',exclusive:true,policy_rev:b.policy_rev,binding_rev:(previous.rev??0)+1,
        expires_at:b.expires_at,lazy:true}
      this.dispatch.add(child,{...this.lifecycle(true),save:db=>persist(db,child)})
    }
  }

  command(msg) {
    const task=this.run(msg)
    this.inFlight.add(task)
    const done=()=>this.inFlight.delete(task)
    task.then(done,done)
    return task
  }

  async run(msg) {
    if (!validId(msg.command_id)||this.commands.has(msg.command_id)) throw fail('duplicate_command')
    this.commands.add(msg.command_id)
    if (['session.allow','session.revoke'].includes(msg.type)) return this.book.decide(msg.type.split('.')[1],msg)
    if (msg.type==='platform.sessions') {
      if (!supported(msg.platform)) throw fail('unsupported_platform')
      const {sessions,problem}=await this.catalog(msg.platform,true)
      if (problem) throw fail(problem)
      return {sessions}
    }
    const member=msg.member_id??randomUUID()
    if (!validId(member)||member===operator) throw fail('invalid_binding')
    const previous=this.dispatch.root(member)
    if (msg.member_id && !previous && !this.db.prepare("SELECT 1 FROM native_bindings WHERE space_id='lobby' AND member_id=?").get(member)) {
      throw new CoreError('not_found',404)
    }
    const platform=msg.platform??previous?.binding.platform
    if (msg.ref!=null && !validId(msg.ref)) throw fail('invalid_ref')
    const lock=msg.member_id??('new:'+platform)
    if (this.locks.has(lock)) throw fail('member_busy')
    const old=[...this.dispatch.sessions.values()].filter(s=>s.binding.member_id===member)
    if (msg.type==='member.renew') {
      if (!previous || !previous.binding[managed]) throw fail('not_connected')
      if (msg.binding_rev!==previous.binding.binding_rev) throw fail('binding_conflict')
      this.locks.add(lock)
      try {
        const routes=old.filter(s=>s.binding[managed] && (s===previous ||
          this.db.prepare('SELECT 1 FROM grants WHERE space_id=? AND member_id=? AND can_read=1').get(s.binding.space_id,member)))
        atomic(this.db,()=>{
          for (const s of routes) {
            const b=s.binding
            s.turns.extend(msg.expires_at)
            const changed=this.db.prepare(`UPDATE connections SET config=json_set(config,'$.expires_at',?)
              WHERE space_id=? AND member_id=? AND binding_rev=? AND enabled=1`)
              .run(msg.expires_at,b.space_id,member,b.binding_rev)
            if (!changed.changes) throw fail('binding_conflict')
          }
        })
        await Promise.all(routes.map(s=>s.renew(msg.expires_at)))
        return previous.member('lobby')
      } finally { this.locks.delete(lock) }
    }
    if (old.some(s=>s.preparing||s.running||(!s.deferred&&(['busy','loading','unknown'].includes(s.status)||s.turns.pending())))) throw fail('member_busy')
    if (previous && msg.binding_rev!==previous.binding.binding_rev) throw fail('binding_conflict')
    this.locks.add(lock)
    for (const s of old) s.held=true
    try {
      if (msg.type==='member.disconnect') {
        if (!previous) throw fail('not_connected')
        atomic(this.db,()=>{
          for (const s of old) {
            const b=s.binding
            this.db.prepare(`INSERT OR REPLACE INTO connections VALUES(?,?,?,?,0)`)
              .run(b.space_id,member,b.binding_rev,JSON.stringify({platform:b.platform}))
            record(this.db,b.space_id,'binding.disconnected',member,{binding_rev:b.binding_rev})
          }
          this.blockQueued(member)
        })
        await Promise.all(old.map(s=>this.dispatch.remove(s)))
        return {member_id:member,state:'disconnected'}
      }
      if (!supported(platform)) throw fail('unsupported_platform')
      return await this.connect(msg,platform,member,old)
    } finally {
      this.locks.delete(lock)
      for (const s of old) s.held=false
      if (!this.closed) {
        this.dispatch.changed(this.ledger.space('lobby'),'binding')
        this.dispatch.schedule()
      }
    }
  }

  blockQueued(member) {
    this.db.prepare("UPDATE deliveries SET state='blocked' WHERE member_id=? AND state='queued'").run(member)
  }

  async connect(msg,platform,member,old) {
    if (msg.ref!=null) throw fail('invalid_ref')
    const executable=this.provider.executable(platform)
    if (!executable) throw fail('platform_unavailable')
    const previous=this.db.prepare("SELECT * FROM native_bindings WHERE space_id='lobby' AND member_id=? ORDER BY binding_rev DESC LIMIT 1").get(member)
    const expires_at=msg.expires_at
    if (typeof expires_at!=='string'||!(Date.parse(expires_at)>Date.now())) throw fail('invalid_binding')
    const purpose=msg.purpose??'chat'
    if (!['chat','work','existing'].includes(purpose)) throw fail('invalid_binding')
    let client,reference
    try {
      const target=await this.provider.create(platform,executable)
      if (this.closed) throw fail('draining')
      const b={member_id:member,display_name:platformNames.get(platform),platform,space_id:'lobby',
        domain:'cli',cwd:target.cwd,executable,session_ref:target.session_ref,title:platformNames.get(platform),
        purpose,exclusive:true,policy_rev:previous?.policy_rev??1,binding_rev:(previous?.binding_rev??0)+1,expires_at}
      validateBinding(b)
      const hash=digest(JSON.stringify([b.domain,b.session_ref]))
      if (this.liveRefs.has(hash)) throw fail('binding_conflict')
      this.liveRefs.add(hash)
      reference=hash
      if (this.db.prepare("SELECT 1 FROM native_bindings WHERE session_hash=? AND platform=?").get(hash,platform)) {
        throw fail('binding_conflict')
      }
      const attempt=randomUUID(),nonce=randomUUID()
      const prompt=project(b,attempt,'枢间接入验证。禁止使用工具。请在 reply 中只返回 '+nonce)
      const abort=Promise.withResolvers()
      let lost=false
      const hooks={update:()=>{},permission:()=>null,lost:()=>{
        lost=true
        abort.reject(fail('connection_lost'))
      }}
      client=(this.dispatch.factory??createAdapter)(b,hooks)
      const timer=awakeTimeout(()=>abort.reject(fail('connection_timeout')),60000)
      const cancel=()=>abort.reject(fail('draining'))
      this.cancel.add(cancel)
      try {
        await Promise.race([client.load('limited'),abort.promise])
        if (platform==='codex' && (client.nativePermissions?.status!=='verified'||client.nativePermissions.applied_tier!=='limited')) {
          throw fail('native_permission_mismatch')
        }
        // History replay on load is not an answer to the challenge.
        const live=new TurnStream({attempt_id:attempt,prompt_hash:digest(prompt),amendments:'[]'})
        hooks.update=u=>live.accept(u)
        if (lost||this.closed) throw fail('connection_failed')
        const result=await Promise.race([client.prompt(prompt,attempt),abort.promise])
        if (lost||this.closed) throw fail('connection_lost')
        if (result?.stopReason!=='end_turn'||live.final(true)?.reply!==nonce) throw fail('roundtrip_failed')
      } finally {
        timer()
        this.cancel.delete(cancel)
        hooks.lost=()=>{lost=true}
      }
      b.verified=true
      const session=this.dispatch.add(b,{...this.lifecycle(),replace:true,staged:{client,hooks},save:db=>{
        this.blockQueued(member)
        db.prepare("UPDATE connections SET enabled=0 WHERE member_id=?").run(member)
        persist(db,b)
        this.book.save(b)
        this.ledger.preferences.updateNames()
        record(db,b.space_id,'binding.verified',member,{binding_rev:b.binding_rev,attempt_id:attempt})
      }})
      client=null
      await session.start()
      await this.book.refresh(b)
      await Promise.all(old.map(s=>s.binding.space_id==='lobby'?s.close():this.dispatch.remove(s)))
      if (this.closed) throw fail('draining')
      return session.member('lobby')
    } catch (err) {
      if (err instanceof CoreError) throw err
      throw fail('connection_failed')
    } finally {
      if (reference) this.liveRefs.delete(reference)
      if (client) await Promise.resolve(client.close()).catch(()=>{})
    }
  }

  cancel=new Set()
  async close() {
    this.closed=true
    for(const cancel of this.cancel) cancel()
    await this.provider.close?.()
    await Promise.allSettled([...this.inFlight])
  }
}
