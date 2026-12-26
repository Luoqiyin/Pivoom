import { words } from './language.mts'
import { brief, calls, card, nameless, related } from './session-catalog.mts'
import { cliProvider, platformNames } from './platform-registry.mts'
import { requireDesktopCapability } from './desktop-members.mts'
import {randomUUID} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {operator} from '../group/state.mjs'
import {atomic,CoreError,digest,now,record,validId} from './storage.mts'
import {publicReply} from './projection.mjs'
import {hubSessionTitle} from './session-title.mts'
import {Handovers,readHandover} from './handover.mts'
import {ProjectFolders,checkFolder,folderName} from './project-folders.mts'

const idOf=b=>digest(JSON.stringify([b.domain??'cli',b.session_ref]))
const date=n=>Number.isFinite(new Date(n??NaN).valueOf())?new Date(n).toISOString():null
const conflict=()=>new CoreError('session_conflict',409)

// N07 2.5 (39): lobby and rooms may share a session. A direct chat
// retains its own boundary. No cross-audience proof exists for other humans.
export function mayCarry({otherHumans=false}={},kinds=[]) {
  return !otherHumans && kinds.every(kind=>kind==='lobby'||kind==='room')
}

export class SessionBook {
  safe(s,n=160) {
    return typeof s==='string'?publicReply(s.replace(/[\p{Cc}\p{Cf}]/gu,' '),this.l.language)?.reply.slice(0,n)??null:null
  }
  constructor(connections,policy) {
    this.c=connections
    this.d=connections.dispatch
    this.l=this.d.ledger
    this.db=this.l.db
    this.policy=policy
    this.folders=new ProjectFolders(this.db)
    this.handovers=new Handovers(this.l)
    this.l.book=this
    this.db.exec(`CREATE TABLE IF NOT EXISTS session_runs(
      attempt_id TEXT PRIMARY KEY,session_key TEXT NOT NULL,platform TEXT NOT NULL) STRICT;
      CREATE INDEX IF NOT EXISTS runs_by_session ON session_runs(session_key);`)
    if(!this.db.prepare('PRAGMA table_info(session_runs)').all().some(c=>c.name==='move')) this.db.exec('ALTER TABLE session_runs ADD COLUMN move TEXT')
  }
  q(sql) { return this.l.query(sql) }
  get(key) { return this.q('SELECT * FROM session_pool WHERE session_key=?').get(key) }
  current(b) {
    return this.q('SELECT * FROM session_pool WHERE member_id=? AND platform=? AND session_hash=?')
      .get(b.member_id,b.platform,idOf(b))
  }
  setting(key,b,space=b.space_id) {
    return this.l.customization?.value(key,{platform:b.platform,member_id:b.member_id,space_id:space})??this.l.customization?.definitions?.().find(d=>d.key===key)?.defaultValue
  }
  kindsAllowed(b,kind) {
    const allowed=this.setting('sessionKinds',b)
    return !allowed||allowed==='both'||allowed===kind
  }
  userSessionAllowed(row,b) {
    if (!row||row.origin!=='user') return true
    if (row.access==='revoked') return false
    if (row.access==='granted') return true
    return this.setting('userSessionAsk',b)==='never'
  }
  userSessionNeedsAsk(row,b,policy=this.setting('userSessionAsk',b)) {
    if (!row||row.origin!=='user') return false
    if (row.access==='revoked') return true
    if (policy==='never') return false
    if (policy==='always') return true
    return row.access!=='granted'
  }
  /** The user's own message named this session. That is the consent the card would ask for, so it is not asked twice. */
  calledFor(b,target,message) {
    // Scripts in the page could write as the user; then only the window of the shell counts. "Always ask" stays what it says.
    if (this.policy?.pageScripts || !message || target?.origin!=='user' || target.access!=='ask' || this.setting('userSessionAsk',b)!=='first') return false
    return this.namedIn(b,message,[target]).length>0
  }
  /** Whether the user's own message brought the member here. The choice itself is gone once a command-line session took over. */
  wasNamed(b,row,choice) {
    if (!row) return false
    const message=choice?.message_id??this.q(`SELECT json_extract(detail,'$.message_id') id FROM receipts
      WHERE space_id=? AND subject_id=? AND kind IN ('session.requested','session.called_for') AND json_extract(detail,'$.target')=?
        AND json_extract(detail,'$.message_id') IS NOT NULL ORDER BY seq DESC LIMIT 1`).get(b.space_id,b.member_id,row.session_key)?.id
    return !!message&&this.namedIn(b,message,[row]).length>0
  }
  /** Those of these sessions that the user's own message calls for. */
  namedIn(b,message,rows) {
    const row=message&&this.q('SELECT author_id,body FROM messages WHERE space_id=? AND message_id=?').get(b.space_id,message)
    if (row?.author_id!==operator || this.l.schedules?.writer(message) || !this.l.canRead(b.space_id,b.member_id,message)) return []
    const people=[...platformNames.keys(),...platformNames.values(),...this.l.team.roster(b.space_id,b.member_id).map(who=>who.display_name)].filter(who=>typeof who==='string')
    const maybe=rows.filter(r=>calls(row.body,r,[],people))
    if (!maybe.length) return []
    const all=this.q("SELECT * FROM session_pool WHERE member_id=? AND (platform=? OR domain='desktop')")
      .all(b.member_id,b.platform).filter(r=>this.usable(r,b))
    return maybe.filter(r=>calls(row.body,r,all.filter(other=>other.session_key!==r.session_key),people))
  }
  rawChoice(b) { return this.q('SELECT * FROM session_choices WHERE space_id=? AND member_id=?').get(b.space_id,b.member_id) }
  assignment(b) { return this.q('SELECT * FROM session_assignments WHERE space_id=? AND member_id=?').get(b.space_id,b.member_id) }
  /** The one effective selection: a user directive overrides an older member preference; unlocked newer member choice wins. */
  choice(b) {
    const raw=this.rawChoice(b), assigned=this.assignment(b)
    if (!assigned) return raw?{...raw,source:'self'}:null
    if (assigned.locked) return {
      space_id:assigned.space_id,member_id:assigned.member_id,target:assigned.session_key,purpose:null,
      reason:'session.locked',request_id:'assignment:'+assigned.assignment_rev,state:'ready',created_at:assigned.created_at,
      message_id:null,source:'assigned_locked',
    }
    if (['ready','active'].includes(raw?.state) && raw.overrode_assignment_rev===assigned.assignment_rev) return {...raw,source:'self_override'}
    return {
      space_id:assigned.space_id,member_id:assigned.member_id,target:assigned.session_key,purpose:null,
      reason:'session.recommended',request_id:'assignment:'+assigned.assignment_rev,state:'ready',created_at:assigned.created_at,
      message_id:null,source:'assigned',
    }
  }
  assignmentView(b,effective=this.choice(b)) {
    const assigned=this.assignment(b)
    if (!assigned) return null
    const target=this.get(assigned.session_key)
    return {
      session_key:assigned.session_key,title:target?this.redactRooms(b,target.title):null,domain:target?.domain??'cli',
      locked:!!assigned.locked,assignment_rev:assigned.assignment_rev,set_by:assigned.set_by,
      created_at:assigned.created_at,updated_at:assigned.updated_at,
      overridden:effective?.source==='self_override',
    }
  }
  readAssignment(b) {
    this.scope(b)
    const effective=this.choice(b), row=this.current(b)
    return {
      assignment:this.assignmentView(b,effective),
      effective:{key:effective?.target??row?.session_key??null,source:effective?.source??(row?'binding':'none'),reason:effective?.reason??null},
    }
  }
  setAssignment(b,input,{trusted=false}={}) {
    this.scope(b)
    if (!validId(input?.session_key)||typeof input.locked!=='boolean'||!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0)
      throw new CoreError('invalid_input',400)
    const target=this.get(input.session_key)
    if (!target||target.member_id!==b.member_id||(target.domain!=='desktop'&&target.platform!==b.platform)||!this.allowed(target,b.space_id))
      throw new CoreError('not_found',404)
    if(!this.kindsAllowed(b,target.domain??'cli')) throw new CoreError('session_kind_forbidden',409)
    if(this.elsewhere(target,b.space_id)) throw new CoreError('other_folder',409)
    const prior=this.assignment(b), needsGrant=target.origin==='user'&&target.access!=='granted'
    // A user-owned session that is not already granted is the user's own consent boundary, same level as session.allow.
    // Only a trusted main-process command (after a native confirmation) may designate it and grant access.
    // A session that is already granted can be designated normally; cancel/lock and hub targets remain ordinary page actions.
    if(needsGrant&&!trusted) throw new CoreError('forbidden',403)
    const stamp=now()
    const result=atomic(this.db,()=>{
      const current=this.assignment(b)
      if ((current?.assignment_rev??0)!==input.expected_revision||current?.session_key!==prior?.session_key) throw new CoreError('revision_conflict',409)
      const rev=(prior?.assignment_rev??0)+1
      if (needsGrant) this.q('UPDATE session_pool SET access=?,revision=revision+1 WHERE session_key=?').run('granted',target.session_key)
      this.q(`INSERT INTO session_assignments(space_id,member_id,session_key,locked,assignment_rev,set_by,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(space_id,member_id) DO UPDATE SET session_key=excluded.session_key,locked=excluded.locked,
        assignment_rev=excluded.assignment_rev,set_by=excluded.set_by,updated_at=excluded.updated_at`).run(
          b.space_id,b.member_id,target.session_key,input.locked?1:0,rev,operator,prior?.created_at??stamp,stamp)
      record(this.db,b.space_id,'session.assigned',b.member_id,{session_key:target.session_key,locked:input.locked,assignment_rev:rev,granted:needsGrant,trusted})
      return this.readAssignment(b)
    })
    this.wakeMember(b.member_id)
    return result
  }
  cancelAssignment(b,input) {
    this.scope(b)
    if (!Number.isSafeInteger(input?.expected_revision)||input.expected_revision<0) throw new CoreError('invalid_input',400)
    const result=atomic(this.db,()=>{
      const prior=this.assignment(b)
      if ((prior?.assignment_rev??0)!==input.expected_revision) throw new CoreError('revision_conflict',409)
      if (prior) {
        this.q('DELETE FROM session_assignments WHERE space_id=? AND member_id=?').run(b.space_id,b.member_id)
        record(this.db,b.space_id,'session.assignment_cleared',b.member_id,{session_key:prior.session_key,assignment_rev:prior.assignment_rev})
      }
      return this.readAssignment(b)
    })
    this.wakeMember(b.member_id)
    return result
  }
  /**
   * User custom action: create one hub-owned session, register it, then assign it to this member/room.
   * This is the only page-reachable creation path; SurfaceSessions itself is never called by the page.
   */
  async pinNew(b,input) {
    this.scope(b)
    const surface=input?.surface
    if (!['cli','desktop'].includes(surface) || (input.lock!==undefined&&typeof input.lock!=='boolean')
      || (input.purpose!==undefined&&typeof input.purpose!=='string')
      || (input.expected_revision!==undefined&&(!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0)))
      throw new CoreError('invalid_input',400)
    const prior=this.assignment(b)
    const expected=input.expected_revision??prior?.assignment_rev??0
    if (expected!==(prior?.assignment_rev??0)) throw new CoreError('revision_conflict',409)
    const purpose=this.safe(input.purpose,80)||words(this.l.language).dedicated
    if(!this.kindsAllowed(b,surface)) throw new CoreError('session_kind_forbidden',409)
    let row
    if (surface==='desktop') {
      row=await this.d.desktops.get(b.platform)?.members.createFor(b.member_id,purpose,b.space_id)
      if(!row) throw new CoreError('not_connected',409)
    } else {
      let created
      const title=this.newTitle(b,purpose)
      try { created=await this.c.provider.create(b.platform,this.c.resolve(b),title,this.folders.of(b.space_id)) } catch(error) {
        if(error instanceof CoreError) throw error
        throw new CoreError('session_create_failed',409)
      }
      if(!created||!validId(created.session_ref)||!isAbsolute(created.cwd??'')) throw new CoreError('session_create_failed',409)
      row=this.registerHubCli(b,created,purpose,title)
    }
    const assignment=this.setAssignment(b,{session_key:row.session_key,locked:input.lock===true,expected_revision:expected})
    record(this.db,b.space_id,'session.pin_new',row.session_key,{member_id:b.member_id,surface,locked:input.lock===true,assignment_rev:assignment.assignment?.assignment_rev??null})
    const view=this.list(b,{page:1,limit:50})
    const session=view.sessions.find(item=>item.key===row.session_key)
    if(!session) throw new CoreError('session_create_failed',409)
    return {session,assignment}
  }
  newTitle(b,purpose) {
    return hubSessionTitle(this.l.space(b.space_id)?.title,purpose,this.l.customization?.value('newSessionTitleTemplate'),this.l.language)
  }
  /** Register a newly created CLI conversation as a named, hub-owned member session. */
  registerHubCli(b,created,purpose=words(this.l.language).dedicated,title=this.newTitle(b,purpose)) {
    if(!created||!validId(created.session_ref)||!isAbsolute(created.cwd??'')) throw new CoreError('session_create_failed',409)
    const key=randomUUID(),stamp=now(),hash=idOf({domain:'cli',session_ref:created.session_ref})
    this.q(`INSERT OR IGNORE INTO session_pool
      (session_key,member_id,platform,session_hash,session_ref,cwd,origin,title,created_at,last_used,external_state,access,revision,domain,purpose)
      VALUES(?,?,?,?,?,?,'hub',?,?,?,'idle','granted',1,'cli',?)`).run(
        key,b.member_id,b.platform,hash,created.session_ref,created.cwd,title,stamp,stamp,purpose)
    return this.q("SELECT * FROM session_pool WHERE platform=? AND session_hash=? AND domain='cli'").get(b.platform,hash)??this.get(key)
  }
  wakeMember(member_id) {
    for (const s of this.d.sessions.values()) if (s.binding.member_id===member_id) {
      s.retryAt=0; s.catalogHash=null; s.changed()
    }
    this.d.schedule?.()
  }
  relaxUserAsks(member_id) {
    const rows=this.q(`SELECT c.space_id,c.member_id,c.target,p.access AS target_access,p.origin AS target_origin,p.platform AS target_platform
      FROM session_choices c JOIN session_pool p ON p.session_key=c.target WHERE c.state='ask'`)
      .all().filter(r=>r.target_origin==='user'&&(!member_id||r.member_id===member_id))
    for(const r of rows){
      const b=this.d.root(r.member_id)?.binding??{space_id:r.space_id,member_id:r.member_id,platform:r.target_platform}
      const policy=this.setting('userSessionAsk',{...b,space_id:r.space_id})
      if(policy==='never'||(policy==='first'&&r.target_access==='granted'))
        this.q("UPDATE session_choices SET state='ready',request_id=?,created_at=? WHERE space_id=? AND member_id=? AND target=? AND state='ask'")
          .run(randomUUID(),now(),r.space_id,r.member_id,r.target)
    }
  }
  wakeForCustomization(member_id) {
    this.relaxUserAsks(typeof member_id==='string'?member_id:null)
    if(typeof member_id==='string'&&member_id) this.wakeMember(member_id)
    else for(const id of new Set([...this.d.sessions.values()].map(s=>s.binding.member_id))) this.wakeMember(id)
  }
  /** Whether a member at work in the first place keeps what is said in the second waiting: only the same conversation does. */
  holdsUp(s,b) {
    if (cliProvider(b.platform)?.live) return true
    const c=this.choice(b), next=c && ['ready','active'].includes(c.state) ? c.target : this.current(b)?.session_key
    return !!next && next===(s.carrier?.domain==='desktop' ? s.carrier.sessionKey : this.current(s.binding)?.session_key)
  }
  desktopIntent(b) {
    const effective=b&&this.choice(b)
    if (!effective || !['ready','active'].includes(effective.state)) return null
    if (!effective.target) return effective.domain==='desktop'&&this.setting('memberNew',b)!=='forbid'&&this.kindsAllowed(b,'desktop')?{pendingNew:true,purpose:effective.purpose}:null
    const row=this.get(effective.target)
    return row?.domain==='desktop'&&row.member_id===b.member_id?row:null
  }
  remember(b,origin='hub') {
    if (b.lazy || this.current(b)) return
    this.q(`INSERT INTO session_pool(session_key,member_id,platform,session_hash,session_ref,cwd,origin,title,created_at,last_used,access)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),b.member_id,b.platform,idOf(b),b.session_ref,b.cwd,origin,
        this.safe(b.title),origin==='hub'?now():null,now(),'granted')
  }
  async refresh(b) {
    try { await this.d.desktops.get(b.platform)?.members.syncPool(b.member_id) } catch { /* desktop offline leaves its registered pool rows available for inspection */ }
    const source=await this.c.provider.list(b.platform).catch(()=>null)
    if (this.c.closed || !source?.installed || source.problem) return false
    for (const item of source.sessions??[]) {
      if (!validId(item.session_ref)||!isAbsolute(item.cwd??'')) continue
      const hash=idOf(item)
      if (this.q('SELECT 1 FROM native_bindings WHERE platform=? AND session_hash=? AND member_id<>?')
        .get(b.platform,hash,b.member_id)) continue
      const prev=this.current({...b,session_ref:item.session_ref})
      if (prev && prev.cwd!==item.cwd) {
        this.q("UPDATE session_pool SET external_state='changed' WHERE session_key=?").run(prev.session_key)
        continue
      }
      this.q(`INSERT INTO session_pool(session_key,member_id,platform,session_hash,session_ref,cwd,origin,title,created_at,last_used,access,external_state)
        VALUES(?,?,?,?,?,?,'user',?,?,?,'ask',?)
        ON CONFLICT(member_id,platform,session_hash) DO UPDATE SET
        title=coalesce(excluded.title,title),created_at=coalesce(excluded.created_at,created_at),
        last_used=coalesce(excluded.last_used,last_used),external_state=excluded.external_state`)
        .run(randomUUID(),b.member_id,b.platform,hash,item.session_ref,item.cwd,this.safe(item.title),
          date(item.created_at),date(item.last_used),item.busy?'busy':item.unavailable?'unavailable':'idle')
    }
    return true
  }
  spaces(row) {
    if (row.domain==='desktop') return this.q('SELECT space_id FROM session_spaces WHERE session_key=?').all(row.session_key).map(r=>r.space_id)
    return this.q('SELECT DISTINCT space_id FROM native_bindings WHERE member_id=? AND platform=? AND session_hash=?')
      .all(row.member_id,row.platform,row.session_hash).map(r=>r.space_id)
  }
  markUsed(row,space) {
    if (row.domain==='desktop') this.q('INSERT INTO session_spaces(session_key,space_id,used_at) VALUES(?,?,?) ON CONFLICT(session_key,space_id) DO UPDATE SET used_at=excluded.used_at')
      .run(row.session_key,space,now())
  }
  allowed(row,space) {
    const used=this.spaces(row)
    if (!used.length || (used.length===1 && used[0]===space)) return true
    const kind=id=>this.q('SELECT kind FROM spaces WHERE space_id=?').get(id)?.kind
    return mayCarry(this.policy,[...used,space].map(kind))
  }
  scope(b) {
    this.l.space(b.space_id,true)
    if (!this.q('SELECT 1 FROM grants WHERE space_id=? AND member_id=? AND can_read=1').get(b.space_id,b.member_id)) throw new CoreError('not_found',404)
  }
  // Only live readers can be stale. Restored routes always load from the platform.
  writing(writer) {
    const b=writer.binding
    for (const s of this.d.sessions.values()) {
      if (s!==writer && s.binding.platform===b.platform && idOf(s.binding)===idOf(b)) {
        s.stale=true
        s.checkedBatch=null
      }
    }
  }
  /** One of our own sessions, opened for another project folder than the one chosen here. The user's own are not judged. */
  elsewhere(row,space) {
    // Where the person opens the conversations, they are in the one folder that platform has.
    return !!row && row.origin!=='user' && row.domain!=='desktop' && !cliProvider(row.platform)?.live && !this.folders.fits(row.cwd,space)
  }
  /** The user picks where members work at one place, or that they stop. It takes effect with each member's next turn. */
  setFolder(msg) {
    const id=msg.space_id
    if (!validId(id)||!(msg.folder===null||typeof msg.folder==='string')||!(msg.expected===null||typeof msg.expected==='string'))
      throw new CoreError('invalid_input',400)
    const space=this.l.space(id,true)
    if (space.state==='archived') throw new CoreError('space_archived',409)
    const before=this.folders.of(id)
    if (msg.expected!==before) throw new CoreError('revision_conflict',409)
    const root=this.c.provider.root
    const folder=msg.folder===null?null:checkFolder(msg.folder,typeof root==='string'?root:undefined)
    if (folder===before) return {folder}
    const here=[...this.d.sessions.values()].filter(s=>s.binding.space_id===id)
    if (here.some(s=>s.running||s.preparing||s.turns.pending())) throw new CoreError('member_busy',409)
    if (folder && here.some(s=>cliProvider(s.binding.platform)?.project?.ready(folder)===false)) throw new CoreError('folder_hooks_taken',409)
    atomic(this.db,()=>{
      this.folders.set(id,folder)
      // The newer word is where to work. Older choices of a session here end; a session of the user's own that the
      // user assigned stays assigned.
      this.q('DELETE FROM session_choices WHERE space_id=?').run(id)
      for (const row of this.q('SELECT a.member_id,p.* FROM session_assignments a JOIN session_pool p USING(session_key) WHERE a.space_id=?').all(id))
        if (this.elsewhere(row,id)) this.q('DELETE FROM session_assignments WHERE space_id=? AND member_id=?').run(id,row.member_id)
      for (const s of here) if (!s.deferred && !this.assignment(s.binding)) this.toFolder(s.binding)
      record(this.db,id,'space.folder_set',operator,{chosen:!!folder})
    })
    if (before && !this.folders.used(before)) {
      for (const platform of new Set([...this.d.sessions.values()].map(s=>s.binding.platform))) cliProvider(platform)?.project?.release(before)
    }
    for (const s of here) { s.retryAt=0; s.catalogHash=null; s.changed() }
    return {folder}
  }
  /** Whether the member's session here lies in a folder no longer used here; its next turn then has another lined up. */
  leaving(b) {
    if (!this.elsewhere(this.current(b),b.space_id)) return false
    if (!this.choice(b)) this.toFolder(b)
    return true
  }
  /** Lines the member's next turn here up with a session in the right folder: one it has, else a new one. */
  toFolder(b) {
    if (cliProvider(b.platform)?.live) return
    const folder=this.folders.of(b.space_id)
    const ready=this.q("SELECT * FROM session_pool WHERE platform=? AND member_id=? AND origin='hub' AND domain='cli' ORDER BY last_used DESC")
      .all(b.platform,b.member_id).find(r=>!this.reason(r,b))
    this.q(`INSERT OR REPLACE INTO session_choices
      (space_id,member_id,target,purpose,reason,request_id,state,created_at,message_id,domain,overrode_assignment_rev)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(b.space_id,b.member_id,ready?.session_key??null,
        folder?this.safe(folderName(folder),80)||words(this.l.language).dedicated:words(this.l.language).dedicated,
        'session.project_folder',randomUUID(),'ready',now(),null,'cli',null)
  }
  /** The session used here is gone and only the person can bring it back: another that is there, if there is one, takes over. */
  startOver(b) {
    const provider=cliProvider(b.platform)
    if (provider?.live?.(b.cwd,b.session_ref)) return false
    if (this.rawChoice(b)?.state==='ready') return true
    const other=this.q("SELECT * FROM session_pool WHERE platform=? AND member_id=? AND origin='hub' AND domain='cli' ORDER BY last_used DESC")
      .all(b.platform,b.member_id).find(r=>provider?.live?.(r.cwd,r.session_ref)&&!this.reason(r,b))
    if (!other && !provider?.free?.(this.c.provider.root)) return false
    this.q(`INSERT OR REPLACE INTO session_choices
      (space_id,member_id,target,purpose,reason,request_id,state,created_at,message_id,domain,overrode_assignment_rev)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(b.space_id,b.member_id,other?.session_key??null,words(this.l.language).dedicated,
        'session.conversation_gone',randomUUID(),'ready',now(),null,'cli',null)
    return true
  }
  canInspect(r) {
    if (r?.domain==='desktop') return !!this.d.desktops.get(r.platform)?.available()
    return !!r && !!this.c.provider.inspect && (!!cliProvider(r.platform)?.inspect||this.c.provider.canInspectAgy===true)
  }
  occupied(row,b) {
    if (row.domain==='desktop') {
      return [...this.d.sessions.values()].some(s=>s.binding.space_id!==b.space_id && s.carrier?.domain==='desktop' &&
        s.carrier.sessionKey===row.session_key && (s.running||s.preparing||s.turns.pending()) ||
        s.binding.space_id!==b.space_id && s.preparing && s.preparingKey===row.session_key)
    }
    return [...this.d.sessions.values()].some(s=>s.binding.space_id!==b.space_id &&
      s.binding.platform===row.platform && idOf(s.binding)===row.session_hash &&
      (s.running || s.preparing || (!s.deferred && s.status==='loading') || s.turns.pending()))
  }
  reason(row,b) {
    if (row.member_id!==b.member_id || (row.domain!=='desktop'&&row.platform!==b.platform) || !this.allowed(row,b.space_id)) return 'scope'
    if (row.domain==='desktop') {
      if (!this.d.desktops.get(row.platform)?.available() || ['changed','unavailable'].includes(row.external_state)) return 'unavailable'
      if (this.occupied(row,b)||row.external_state==='busy') return 'busy'
      if (row.origin==='user' && !this.userSessionAllowed(row,b)) return 'approval_required'
      return null
    }
    if (this.q('SELECT 1 FROM native_bindings WHERE platform=? AND session_hash=? AND member_id<>?')
      .get(row.platform,row.session_hash,b.member_id)) return 'occupied'
    if (cliProvider(row.platform)?.live?.(row.cwd,row.session_ref)===false) return 'unavailable'
    if (this.elsewhere(row,b.space_id)) return 'other_folder'
    if (row.origin==='user' && !this.canInspect(row)) return 'busy_check_unavailable'
    if (['changed','unavailable'].includes(row.external_state)) return 'unavailable'
    if (this.occupied(row,b)||row.external_state==='busy') return 'busy'
    if (row.origin==='user' && !this.userSessionAllowed(row,b)) return 'approval_required'
    return null
  }
  desktopOccupied(row) {
    return [...this.d.sessions.values()].some(s=>s.carrier?.domain==='desktop' &&
      s.carrier.sessionKey===row.session_key && (s.running||s.preparing||s.turns.pending()))
  }
  redactRooms(b,text) {
    if (!text) return text
    const rooms=this.q("SELECT title,space_id FROM spaces WHERE kind='room'").all()
    for (const r of rooms) if (!this.l.joined(r.space_id,b.member_id) || !this.l.allowed(r.space_id,b.member_id)) {
      text=text.replaceAll(r.space_id,'…')
      if (r.title) text=text.replaceAll(r.title,'…')
    }
    return text
  }
  list(b,{q='',page=1,limit=12,key='',member=false}={}) {
    this.scope(b)
    if (typeof q!=='string' || q.length>120 || !Number.isSafeInteger(+page) || +page<1 ||
        !Number.isSafeInteger(+limit) || +limit<1 || +limit>50) throw new CoreError('invalid_input',400)
    page=+page
    limit=+limit
    const current=this.current(b), effective=this.choice(b), choice=this.rawChoice(b)
    const kinds=this.setting('sessionKinds',b)
    const kindOk=row=>!row||kinds==='both'||(row.domain??'cli')===kinds
    const selected=effective?.target?this.get(effective.target):null
    const shownCurrent=(kindOk(selected)?selected:null)??(kindOk(current)?current:null)
    const effectiveVisible=effective&&shownCurrent&&effective.target===shownCurrent.session_key?effective:null
    const needle=q.trim().toLowerCase()
    const every=this.q("SELECT * FROM session_pool WHERE member_id=? AND (platform=? OR domain='desktop') ORDER BY last_used DESC,session_key")
      .all(b.member_id,b.platform).filter(r=>kindOk(r)&&(!key||r.session_key===key)&&(!member||r.session_key===shownCurrent?.session_key||this.usable(r,b)))
    const holds=r=>{
      const text=[r.title,r.cwd,r.purpose,r.progress,r.next].map(part=>this.redactRooms(b,part)??'').join('\n').toLowerCase()+'\n'+r.session_ref.toLowerCase()
      return needle.split(/\s+/).every(word=>text.includes(word))
    }
    let rows=needle?every.filter(holds):every
    // A member names what it looks for in its own words; near ones beat none.
    if (member && needle && !rows.length) rows=related(every.map(r=>this.redacted(b,r)),needle)
    // Without a name or a purpose there is nothing to choose one by, so those wait behind the rest.
    else if (member && !needle) rows=[...rows.filter(r=>!nameless(r)),...rows.filter(nameless)]
    // Pin the current session and interleave recent hub and user sessions.
    // Only materialize usage and source permissions for this page.
    const ordered=[],hub=[],user=[]
    for (const row of rows) {
      if (row.session_key===shownCurrent?.session_key) ordered.push(row)
      else if (row.origin==='user') user.push(row)
      else hub.push(row)
    }
    for (let i=0;i<Math.max(hub.length,user.length);i++) {
      if (hub[i]) ordered.push(hub[i])
      if (user[i]) ordered.push(user[i])
    }
    const sessions=ordered.slice((page-1)*limit,page*limit).map(r=>{
        const context=this.context(r,b)
        const spaces=this.spaces(r).filter(id=>this.l.allowed(id,operator)&&this.l.allowed(id,b.member_id) &&
          (this.l.space(id).kind!=='room'||this.l.joined(id,b.member_id))).map(id=>({space_id:id,title:this.l.space(id).title}))
        const reason=this.reason(r,b)
        const live=[...this.d.sessions.values()].find(s=>(r.domain==='desktop'
          ? s.carrier?.domain==='desktop'&&s.carrier.sessionKey===r.session_key
          // While a desktop conversation carries this member, its command-line one is at rest.
          : s.carrier?.domain!=='desktop' && s.binding.member_id===b.member_id && s.binding.platform===r.platform && idOf(s.binding)===r.session_hash))
        const writer=r.domain!=='desktop'&&cliProvider(r.platform)?.exclusiveWriter
          ? (live?.writerState??'unchecked'):null
        const state=['busy_check_unavailable','unavailable'].includes(reason)||live?.status==='unavailable'
          ? 'unavailable' : reason==='busy'||live?.running||writer==='occupied'||(writer&&live?.status==='busy')?'busy':'idle'
        return {...(writer?{writer_state:writer}:{}),key:r.session_key,title:r.title,cwd:r.cwd,origin:r.origin,domain:r.domain??'cli',created_at:r.created_at,last_used:r.last_used,
          purpose:this.redactRooms(b,r.purpose),progress:this.redactRooms(b,r.progress),next:this.redactRooms(b,r.next),context,usage:context.status==='reported'?{used:context.used,...(context.size?{size:context.size}:{})}:null,usage_at:context.at,
          spaces,now_in:spaces.filter(({space_id})=>{const c=this.choice({...b,space_id});return !c?.target||c.target===r.session_key}).map(({space_id})=>space_id),state,reason:reason??(state==='idle'?null:state),access:r.access,revision:r.revision,
          occupied:r.domain==='desktop'&&this.desktopOccupied(r),assigned:this.assignment(b)?.session_key===r.session_key}
      })
    return {current:shownCurrent?.session_key??null,reason:this.redactRooms(b,effectiveVisible?.reason??b.choice_reason)??null,requested:choice?.target??null,
      assignment:this.assignmentView(b,effective),
      effectiveSelection:{key:shownCurrent?.session_key??null,source:effectiveVisible?.source??(shownCurrent?'binding':'none'),reason:effectiveVisible?.reason??null,
        called:this.wasNamed(b,shownCurrent,effectiveVisible)},
      total:rows.length,page,limit,next_page:page*limit<rows.length?page+1:null,sessions}
  }
  redacted(b,r) { return {...r,title:this.redactRooms(b,r.title),purpose:this.redactRooms(b,r.purpose),progress:this.redactRooms(b,r.progress),next:this.redactRooms(b,r.next)} }
  /** Whether the member could go on in this one now or once it is free or allowed. */
  usable(r,b) {
    if (!this.checked) return this.pickable(r,b)
    if (!this.checked.has(r.session_key)) this.checked.set(r.session_key,this.pickable(r,b))
    return this.checked.get(r.session_key)
  }
  pickable(r,b) {
    if (r.access==='revoked' || (r.origin==='user'&&r.domain!=='desktop'&&!this.canInspect(r))) return false
    return !['scope','occupied','other_folder','busy_check_unavailable','unavailable'].includes(this.reason(r,b))
  }
  /** A session by our key or by the platform's own id, which is what the user can name. */
  named(b,ref) {
    if (!validId(ref)) return null
    const own=this.get(ref)
    if (own) return own
    const same=this.q('SELECT * FROM session_pool WHERE member_id=? AND session_ref=?').all(b.member_id,ref)
    return same.find(r=>this.usable(r,b))??same[0]??null
  }
  cards(view) { return view.sessions.map(entry=>card(entry,this.get(entry.key).session_ref)) }
  /** Asked for by the member in the middle of a turn, answered in the same one. */
  lookup(b,q,page=1) {
    const asked=this.safe(q,120)??''
    const view=this.list(b,{q:asked,page,member:true})
    // What was meant may be there and out of reach, and another of a like name must not hide that: the member says why.
    const word=asked.toLowerCase()
    const unusable=(asked?this.list(b,{q:asked,limit:view.total?50:3}).sessions:[]).map(item=>this.get(item.key))
      .filter(r=>!view.total||!this.usable(r,b)&&[r.title,r.session_ref,r.session_key].some(name=>name?.toLowerCase()===word)).slice(0,3).map(r=>this.barred(b,r))
    return {total:view.total,sessions:view.total?this.cards(view):[],...(view.next_page?{next_page:view.next_page}:{}),...(unusable.length?{unusable}:{})}
  }
  barred(b,r) { return {id:r.session_ref,title:this.redactRooms(b,r.title),domain:r.domain??'cli',
    reason:r.access==='revoked'?'session_revoked':!this.kindsAllowed(b,r.domain??'cli')?'session_kind_forbidden':this.reason(r,b)??'unavailable'} }
  /** Those the user's message names that cannot be used now, each with its reason. */
  out(b,message) {
    const rows=this.q("SELECT * FROM session_pool WHERE member_id=? AND (platform=? OR domain='desktop') ORDER BY last_used DESC,session_key").all(b.member_id,b.platform)
      .filter(r=>!this.kindsAllowed(b,r.domain??'cli')||!this.usable(r,b))
    const found=this.namedIn(b,message,rows).slice(0,3).map(r=>this.barred(b,r))
    return found.length?{unusable:found}:{}
  }
  /** Those the message seems to be about and the member has not been shown yet. */
  matches(b,text,shown,message) {
    if (!text) return []
    const rows=this.q("SELECT * FROM session_pool WHERE member_id=? AND (platform=? OR domain='desktop') ORDER BY last_used DESC,session_key").all(b.member_id,b.platform)
      .filter(r=>this.kindsAllowed(b,r.domain??'cli')&&this.usable(r,b)).map(r=>this.redacted(b,r))
    // What the user names is always in sight, shown before or not, and with the user's yes already in it.
    const named=this.namedIn(b,message,rows)
    return [...named,...related(rows,text).slice(0,5).filter(r=>!shown.has(r.session_key)&&!named.includes(r))]
      .flatMap(r=>this.cards(this.list(b,{key:r.session_key,member:true})).filter(item=>item.key===r.session_key)
        .map(item=>this.calledFor(b,r,message)?this.agreed(item):item))
  }
  opensDesktop(b) {
    const desktop=this.d.desktops.get(b.platform)
    try { if(desktop)requireDesktopCapability(desktop.transport,'create'); return !!desktop&&this.kindsAllowed(b,'desktop') } catch { return false }
  }
  /** What a session is for and how far it got, from the work itself rather than from what the member remembers to write. */
  worked(attempt,title,progress,next) {
    this.q(`UPDATE session_pool SET purpose=coalesce(purpose,?),progress=?,next=? WHERE session_key=(SELECT session_key FROM session_runs WHERE attempt_id=?)`)
      .run(this.safe(title)??null,this.safe(progress?title+'：'+progress:title,500)??null,this.safe(next,500)??null,attempt)
  }
  agreed({reason,...item}) { return {...item,...(reason&&reason!=='approval_required'?{reason}:{}),access:'granted'} }
  /** Where the member's own request to change session stands, so that it need not guess from what it said before. */
  standing(b) {
    const about=key=>{const r=this.get(key);return r?{id:r.session_ref,title:this.redactRooms(b,r.title)}:null}
    const raw=this.rawChoice(b)
    if (raw?.state==='ask'&&raw.target) return {request:{...about(raw.target),state:'waiting_for_user'}}
    // Agreed to, but the member is not there yet: nothing to ask again.
    if (raw?.state==='ready'&&raw.target&&this.get(raw.target)?.origin==='user') return {request:{...about(raw.target),state:'granted'}}
    // Told until a turn that saw it came to its end; one that broke off may not have got to it.
    const last=this.q("SELECT max(created_at) at FROM native_turns WHERE space_id=? AND member_id=? AND state NOT IN ('submitted','running','unknown_outcome','resumed')").get(b.space_id,b.member_id)?.at??''
    const no=this.q(`SELECT subject_id FROM receipts WHERE space_id=? AND kind='session.deny' AND json_extract(detail,'$.member_id')=? AND created_at>?
      ORDER BY rowid DESC LIMIT 1`).get(b.space_id,b.member_id,last)
    return no?{request:{...about(no.subject_id),state:'declined'}}:{}
  }
  context(row,b) {
    const unknown={status:'unknown',used:null,size:null,at:null}
    if(!row || !this.userSessionAllowed(row,b))return unknown
    const sample=this.q(`SELECT t.usage,t.created_at,t.space_id,t.message_id FROM session_runs r
      JOIN native_turns t USING(attempt_id) WHERE r.session_key=? AND t.member_id=?
      ORDER BY t.rowid DESC LIMIT 1`).get(row.session_key,b.member_id)
    if(!sample?.usage || !this.l.canRead(sample.space_id,b.member_id,sample.message_id))return unknown
    const {used,size}=JSON.parse(sample.usage)
    if(!Number.isSafeInteger(used)||used<0)return unknown
    return {status:'reported',used,size:Number.isSafeInteger(size)&&size>0?size:null,at:sample.created_at}
  }

  /** Given until a turn in the new session has come to its end: one that broke off may not have got to it. */
  handoff(b,current) {
    if(!current)return
    const prior=this.q(`SELECT r.session_key,t.inputs,t.checkpoint,t.reply_message_id,t.attempt_id
      FROM native_turns t JOIN session_runs r USING(attempt_id)
      WHERE t.space_id=? AND t.member_id=? AND (t.reply_message_id IS NOT NULL OR t.state='legitimate_silence') ORDER BY t.rowid DESC LIMIT 1`)
      .get(b.space_id,b.member_id)
    if(!prior || prior.session_key===current.session_key)return
    const source=this.get(prior.session_key)
    const readable=id=>this.l.canRead(b.space_id,b.member_id,id)
    // What the old session said about itself. Out of reach or taken back, the record of the work still says how it stands.
    const open=source && this.userSessionAllowed(source,b) && source.member_id===b.member_id &&
      JSON.parse(prior.inputs).every(readable) && (!prior.reply_message_id||readable(prior.reply_message_id))
    const point=open?JSON.parse(prior.checkpoint):null
    const clean=text=>this.redactRooms(b,this.safe(text,500))??null
    const own=this.handovers.inHand(b).slice(0,6)
    const touched=open?this.q('SELECT work_id FROM work_attempts WHERE attempt_id=?').all(prior.attempt_id)
      .map(r=>this.l.claims.get(b.space_id,r.work_id)).filter(w=>this.l.claims.visible(w,b.member_id)&&!own.some(o=>o.work_id===w.work_id)):[]
    const works=[...touched,...own].map(w=>({...this.handovers.brief(w,b.member_id),progress:clean(w.progress),next:clean(w.next),missing:w.delivery?.missing??[],
        evidence:(w.checklist?.items??[]).filter(i=>i.evidence).map(i=>({id:i.id,text:clean(i.evidence)}))}))
    if (!open && !works.length) return
    const left=open?this.handovers.written(b,prior.session_key):null
    return {kind:'derived_summary',...(open?{from:source.session_key}:{}),
      ...(left?{written:{...left.doc,at:left.at,...(left.attempt!==prior.attempt_id?{went_on_since:true}:{})}}:{}),
      progress:clean(point?.progress),next:clean(point?.next),source_message_id:open?prior.reply_message_id:null,
      ...(own.length?{report:true}:{}),works}
  }
  /** Whether this answer asks for another session than the one it was given in. */
  leaves(b,turn,{session_action:a}) {
    if (!['use','new'].includes(a?.action) || turn.amendment_state || this.waiting(b).length) return false
    if (a.action==='use') {
      const target=this.named(b,a.key)
      return !!target && target.session_key!==(this.desktopIntent(b)??this.current(b))?.session_key
    }
    return !!this.safe(a.purpose)
  }

  /** Whether this very message can still go to another session, rather than only what comes after it. */
  handsOver(b,message) {
    const second=this.q("SELECT 1 FROM native_turns WHERE space_id=? AND member_id=? AND state IN ('selected','resumed') AND message_id=?")
      .get(b.space_id,b.member_id,message)
    return !second && !!cliProvider(b.platform)?.select && !this.waiting(b).length
  }
  /** Whether this turn runs in another session than the member last answered from here, or it asked for one it did not get. */
  move(b,current,view,route) {
    const last=this.q(`SELECT r.session_key FROM session_runs r JOIN native_turns t USING(attempt_id)
      WHERE t.space_id=? AND t.member_id=? AND t.reply_message_id IS NOT NULL ORDER BY t.rowid DESC LIMIT 1`).get(b.space_id,b.member_id)?.session_key
    const said={source:view.effectiveSelection.source,reason:view.reason}
    if (last && last!==current.session_key) {
      const known=current.origin==='user' || this.q(`SELECT 1 FROM session_runs r JOIN native_turns t USING(attempt_id)
        WHERE r.session_key=? AND (t.reply_message_id IS NOT NULL OR t.state='selected') LIMIT 1`).get(current.session_key)
      return JSON.stringify({kind:known?'switched':'opened',...said})
    }
    return route.choiceError?JSON.stringify({kind:'blocked',reason:route.choiceError,wanted:route.choiceWanted??null}):null
  }
  /** For the user, above the answer that came from it. Names are read as they are now, so none outlives its session. */
  moved(space,message) {
    const run=this.q(`SELECT r.session_key,r.move FROM session_runs r JOIN native_turns t USING(attempt_id)
      WHERE t.space_id=? AND t.reply_message_id=? AND r.move IS NOT NULL`).get(space,message)
    if (!run) return
    const {wanted,...move}=JSON.parse(run.move), row=this.get(run.session_key), other=wanted&&this.get(wanted)
    const name=r=>r?.purpose??r?.title??null
    return {...move,title:name(row),domain:row?.domain??'cli',...(other?{wanted_title:name(other)}:{})}
  }
  project(b,message,attempt,text='') {
    // One look at each session does for the whole projection; there may be hundreds.
    this.checked=new Map()
    try { return this.shown(b,message,attempt,text) } finally { this.checked=null }
  }
  shown(b,message,attempt,text) {
    const route=this.d.get(b.space_id,b.member_id)
    if (!this.current(b)&&!route?.carrier&&!this.desktopIntent(b)) return {}
    const view=this.list(b,{...route.listRequest,member:true})
    const current=route.carrier?.domain==='desktop'?this.get(route.carrier.sessionKey):this.current(b)
    const handoff=this.handoff(b,current)
    if(current&&attempt)this.q('INSERT INTO session_runs VALUES(?,?,?,?)').run(attempt,current.session_key,current.platform,this.move(b,current,view,route))
    const context=view.sessions.find(row=>row.key===current?.session_key)?.context??this.context(current,b)
    const flags={context,...(handoff?{handoff}:{}),...(this.handovers.inHand(b).length?{handover_needed:true}:{}),execute_only:!this.handsOver(b,message),...this.standing(b),...this.out(b,message),...(this.opensDesktop(b)?{desktop_new:true}:{}),choice_error:route.choiceError??null}
    route.choiceError=null
    // Clock and usage updates alone need not resend the catalog.
    const stable=view.sessions.map(({last_used,usage,usage_at,context,...item})=>item).sort((a,b)=>a.key.localeCompare(b.key))
    const key=digest(JSON.stringify([view.total,stable]))
    if (!route.listRequest && !flags.choice_error && route.catalogHash===key) {
      const matches=this.matches(b,text,route.shown??=new Set(),message)
      for (const item of matches) route.shown.add(item.key)
      return {session:{current:view.current,...(matches.length?{matches}:{}),...flags}}
    }
    if (!route.listRequest) route.catalogHash=key
    const asked=!!route.listRequest
    route.listRequest=null
    const sessions=this.cards(view)
    if (asked) return {session:{...view,sessions,...flags}}
    route.shown=new Set(sessions.map(item=>item.key))
    const matches=this.matches(b,text,route.shown,message)
    for (const item of matches) route.shown.add(item.key)
    const others=view.next_page?this.list(b,{limit:42,member:true}).sessions.map(item=>this.redacted(b,this.get(item.key))).filter(r=>!route.shown.has(r.session_key)&&!nameless(r)).map(brief):[]
    const {assignment,effectiveSelection,page,limit,next_page,requested,...said}=view
    const told=new Set(matches.map(item=>item.key))
    return {session:{...said,...(assignment?{assignment}:{}),sessions:sessions.filter(item=>!told.has(item.key)),...(matches.length?{matches}:{}),...(others.length?{others}:{}),...flags}}
  }
  attention() {
    const items=[]
    for (const c of this.q("SELECT * FROM session_choices WHERE state='ask'").all()) {
      const r=this.get(c.target)
      if (!r || !this.canInspect(r) || !this.d.root(c.member_id) || !this.l.allowed(c.space_id,operator) ||
          !this.l.allowed(c.space_id,c.member_id) || (c.message_id&&!this.l.canRead(c.space_id,operator,c.message_id))) continue
      items.push({kind:'session_access',item_id:c.request_id,request_id:c.request_id,created_at:c.created_at,
        member_id:c.member_id,space_id:c.space_id,message_id:c.message_id,reason:c.reason,key:r.session_key,
        platform:r.platform,title:r.title,cwd:r.cwd,revision:r.revision,
        limits:cliProvider(r.platform)?.limits??['platform_requests_only'],
        can_allow:true})
    }
    return items
  }
  decide(action,msg) {
    const result=atomic(this.db,()=>{
      const revoke=action==='revoke'
      const card=!revoke && this.attention().find(i=>i.request_id===msg.request_id)
      if (!revoke&&!card) throw conflict()
      const r=this.get(revoke?msg.key:card.key)
      if (!r || r.origin!=='user' || (action!=='deny' && (r.member_id!==msg.member_id||r.revision!==msg.revision))) throw conflict()
      if (action==='allow' && !card.can_allow) throw new CoreError('busy_check_unavailable',409)
      if (action!=='deny') {
        this.q('UPDATE session_pool SET access=?,revision=revision+1 WHERE session_key=?')
          .run(revoke?'revoked':'granted',r.session_key)
      }
      if (action==='allow') {
        this.q("UPDATE session_choices SET state='ready' WHERE target=?").run(r.session_key)
        const s=this.d.get(card.space_id,r.member_id)
        if (s) this.arrive(s.binding,this.rawChoice(s.binding))
      }
      else if (revoke) {
        this.q('DELETE FROM session_choices WHERE target=?').run(r.session_key)
        this.q('DELETE FROM session_assignments WHERE session_key=?').run(r.session_key)
      }
      else {
        // Declining a repeated "always ask" use withdraws that standing grant; later work must not auto-ask in a loop.
        const raw=this.rawChoice({space_id:card.space_id,member_id:r.member_id})
        if(r.origin==='user'&&raw?.request_id===card.request_id&&raw.target===r.session_key&&r.access==='granted')
          this.q("UPDATE session_pool SET access='ask',revision=revision+1 WHERE session_key=?").run(r.session_key)
        this.q('DELETE FROM session_choices WHERE request_id=?').run(card.request_id)
      }
      record(this.db,card?.space_id??'lobby','session.'+action,r.session_key,{member_id:r.member_id})
      return {member_id:r.member_id,key:r.session_key,action}
    })
    for (const s of this.d.sessions.values()) if (s.binding.member_id===result.member_id) {
      s.retryAt=0
      s.catalogHash=null
      s.changed()
    }
    return result
  }
  choose(b,action,space,message) {
    const target=action?.action==='use'?this.named(b,action.key):null
    const reason=this.safe(action?.reason),purpose=this.safe(action?.purpose)
    if (!reason || (!target && !(action?.action==='new' && purpose))) throw conflict()
    const dest={...b,space_id:space}
    this.scope(dest)
    const assigned=this.assignment(dest)
    if (assigned?.locked && (!target || target.session_key!==assigned.session_key)) {
      record(this.db,space,'session.selection_denied',b.member_id,{reason:'assigned_locked',target:target?.session_key??null,
        assignment_rev:assigned.assignment_rev,turn:message??null})
      throw new CoreError('assigned_locked',409)
    }
    const domain=target?.domain??((action?.domain==='desktop'||action?.surface==='desktop')?'desktop':'cli')
    if (!target&&action?.action==='new'&&this.setting('memberNew',dest)==='forbid') {
      record(this.db,space,'session.selection_denied',b.member_id,{reason:'new_session_forbidden',surface:domain,turn:message??null})
      throw new CoreError('new_session_forbidden',409)
    }
    if (!this.kindsAllowed(dest,domain)) {
      record(this.db,space,'session.selection_denied',b.member_id,{reason:'session_kind_forbidden',surface:domain,target:target?.session_key??null,turn:message??null})
      throw new CoreError('session_kind_forbidden',409)
    }
    if (!target && domain==='desktop') {
      const desktop=this.d.desktops.get(b.platform)
      if(desktop) requireDesktopCapability(desktop.transport,'create')
    }
    if (target?.origin==='user'&&target.access==='revoked') throw new CoreError('session_revoked',409)
    const problem=target&&this.reason(target,dest)
    if (problem && !['busy','approval_required'].includes(problem)) throw new CoreError(problem,409)
    const called=this.calledFor(dest,target,message)
    if (called) {
      this.q("UPDATE session_pool SET access='granted',revision=revision+1 WHERE session_key=?").run(target.session_key)
      record(this.db,space,'session.called_for',b.member_id,{target:target.session_key,message_id:message})
    }
    const ask=!called && this.userSessionNeedsAsk(target,dest)
    this.q(`INSERT OR REPLACE INTO session_choices
      (space_id,member_id,target,purpose,reason,request_id,state,created_at,message_id,domain,overrode_assignment_rev)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(space,b.member_id,target?.session_key??null,
      purpose,reason,randomUUID(),ask?'ask':'ready',now(),message??null,domain,assigned?.assignment_rev??null)
    record(this.db,space,'session.requested',b.member_id,{target:target?.session_key,ask,...(message?{message_id:message}:{})})
  }
  room(b,space,action) {
    const source=this.current(b)
    if (!source) return
    if (action?.action==='new') this.choose(b,action,space)
    else if (this.allowed(source,space) && !this.elsewhere(source,space)) this.choose(b,{action:'use',key:source.session_key,reason:'session.continue_room'},space)
  }
  finish(b,turn,result,pure) {
    const r=this.desktopIntent(b)??this.current(b)
    if (!r) return false
    const {checkpoint,session_action:a}=result
    this.q(`UPDATE session_pool SET last_used=?,purpose=coalesce(?,purpose),progress=coalesce(?,progress),next=coalesce(?,next)
      WHERE session_key=?`).run(now(),this.safe(result.session_purpose),checkpoint?.progress??null,checkpoint?.next??null,r.session_key)
    const left=readHandover(result.handover)
    if ('ok' in left) this.handovers.save(b,r.session_key,turn.attempt_id,left.ok)
    const route=this.d.get(b.space_id,b.member_id)
    if (a?.action==='list') {
      route.listRequest={q:this.safe(a.q??a.keyword,120)??'',page:Number.isSafeInteger(a.page)&&a.page>0?a.page:1}
    }
    if (this.l.preferences?.guard(r.platform??b.platform)?.stopped || (result.kind==='select' && !cliProvider(b.platform)?.select)) return false
    if (!['use','new'].includes(a?.action)) return false
    const prior=this.q(`SELECT 1 FROM native_turns WHERE member_id=? AND space_id=? AND state='selected' AND message_id=?`)
      .get(b.member_id,b.space_id,turn.message_id)
    if (prior || turn.amendment_state || (a.action==='use' && this.named(b,a.key)?.session_key===r.session_key)) return false
    try {
      if (this.waiting(b).length) throw new CoreError('pending_choice',409)
      // Nobody leaves work behind without a word. The user's own order stands even so: what the record says goes along then.
      if (!('ok' in left) && this.handovers.inHand(b,result).length &&
          !(a.action==='use' && this.namedIn(b,turn.message_id,[this.named(b,a.key)].filter(Boolean)).length)) throw new CoreError('handover_needed',409)
      this.choose(b,a,b.space_id,turn.message_id)
    } catch (err) {
      route.choiceError=err instanceof CoreError?err.message:'session_conflict'
      route.choiceWanted=a.action==='use'?this.named(b,a.key)?.session_key??null:null
      record(this.db,b.space_id,'session.selection_denied',turn.attempt_id,{reason:route.choiceError})
    }
    if (!pure || result.kind!=='select' || !JSON.parse(turn.inputs).length) return false
    record(this.db,b.space_id,'session.selected',turn.attempt_id,{batch:this.giveBack(turn.attempt_id,'session_choice')})
    return true
  }
  /** Retain the attempt intact. Only its exact inputs wait again. */
  giveBack(attempt,reason) {
    this.q("UPDATE native_turns SET state='selected',reason=? WHERE attempt_id=?").run(reason,attempt)
    // What had a turn of its own keeps it.
    const kind=/^(?:look|review)-/.exec(this.q('SELECT batch FROM deliveries WHERE attempt_id=? AND batch IS NOT NULL LIMIT 1').get(attempt)?.batch??'')?.[0]??''
    const batch=kind+randomUUID()
    this.q(`UPDATE deliveries SET state='queued',batch=CASE WHEN wake IS NULL THEN NULL ELSE ? END,
      due_ms=CASE WHEN wake IS NULL THEN NULL ELSE 0 END,attempt_id=NULL WHERE attempt_id=?`).run(batch,attempt)
    this.q('DELETE FROM attachment_inputs WHERE attempt_id=?').run(attempt)
    return batch
  }
  /** The user asked for this change of session, so it happens now and the member says so there. Without it the change
   * would wait for the next message, and the user would have to ask whether it worked. */
  arrive(b,choice) {
    const raw=this.rawChoice(b),space=b.space_id
    if (raw?.state!=='ready' || !raw.target || raw.request_id!==choice?.request_id || this.choice(b)?.target!==raw.target ||
        this.l.space(space).state!=='active' || this.live(b)===raw.target) return
    // Where every use needs a yes, this one belongs to the work the user has in mind, not to a word of greeting.
    if (this.get(raw.target)?.origin==='user' && this.setting('userSessionAsk',b)==='always') return
    // Work that already waits is about to be read there anyway.
    if (this.q("SELECT 1 FROM deliveries WHERE space_id=? AND member_id=? AND state='queued' AND wake IS NOT NULL").get(space,b.member_id)) return
    const id=randomUUID(),at=Date.now()
    this.d.say(space,id,'session.arrived',b.member_id,raw.message_id)
    for (const actor of [operator,...this.d.members(space).map(m=>m.member_id)]) this.q('INSERT OR IGNORE INTO readers VALUES(?,?,?)').run(space,id,actor)
    this.q(`INSERT INTO deliveries(space_id,member_id,binding_rev,policy_rev,message_id,mode,created_ms,due_ms,batch,wake)
      VALUES(?,?,?,?,?,'full',?,?,?,'mention')`).run(space,b.member_id,b.binding_rev,b.policy_rev,id,at,at+this.d.quiet,randomUUID())
    this.q('UPDATE spaces SET revision=revision+1 WHERE space_id=?').run(space)
  }
  /** After a turn: did the user's own message call for the session just chosen? */
  called(b,turn) {
    const raw=this.rawChoice(b)
    if (raw?.target && raw.message_id===turn.message_id && this.namedIn(b,turn.message_id,[this.get(raw.target)]).length) this.arrive(b,raw)
  }
  /** The session this member really works in here at the moment. */
  live(b) { const s=this.d.get(b.space_id,b.member_id); return s?.carrier?.domain==='desktop'?s.carrier.sessionKey:this.current(b)?.session_key }
  reuse(b) {
    const choice=this.choice(b)
    if (choice) return choice.target && this.get(choice.target)
    return this.q(`SELECT * FROM session_pool WHERE member_id=? AND platform=? AND origin='hub'
      ORDER BY last_used DESC`).all(b.member_id,b.platform).find(r=>!this.reason(r,b))??null
  }
  async allocate(b) {
    const r=this.reuse(b),pick=this.choice(b)
    if (r) {
      await this.checkTarget(r,b)
      return {session_ref:r.session_ref,cwd:r.cwd,user_session:r.origin==='user',choice_reason:pick?.reason??'session.recent_idle'}
    }
    const created=await this.c.provider.create(b.platform,b.executable,words(this.l.language).app,this.folders.of(b.space_id))
    return {...created,choice_reason:pick?.reason??'session.none'}
  }
  save(b,origin='hub') {
    this.remember(b,origin)
    const choice=this.rawChoice(b)
    if (choice && !b.lazy) {
      if (!choice.target && choice.state==='ready') this.q('UPDATE session_pool SET purpose=? WHERE session_key=?').run(choice.purpose,this.current(b).session_key)
      this.q('DELETE FROM session_choices WHERE space_id=? AND member_id=?').run(b.space_id,b.member_id)
    }
  }
  // An optional suggestion never blocks the queue. A pure choice suspends
  // just its original inputs (including summaries), not later batches.
  waiting(b) {
    const pick=this.rawChoice(b)
    if (this.choice(b)?.request_id!==pick?.request_id || pick?.state!=='ask' || !this.canInspect(this.get(pick.target))) return []
    const turn=this.q(`SELECT inputs FROM native_turns WHERE space_id=? AND member_id=? AND message_id=? AND state='selected'`)
      .get(b.space_id,b.member_id,pick.message_id)
    return turn?JSON.parse(turn.inputs):[]
  }
  gate(s,batch) {
    const b=s.binding, row=this.current(b)
    // Nobody chose this session, and it is not in the folder the user chose for this place.
    if (row && !s.carrier && !this.choice(b) && this.elsewhere(row,b.space_id) && this.kindsAllowed(b,'cli')) this.toFolder(b)
    let rawStored=this.rawChoice(b)
    const storedAskPolicy=this.setting('userSessionAsk',b)
    const storedAskTarget=rawStored?.target?this.get(rawStored.target):null
    if(storedAskPolicy!=='always'&&rawStored?.state==='ask'&&storedAskTarget?.origin==='user'&&(storedAskPolicy==='never'||storedAskTarget.access==='granted')){
      this.q("UPDATE session_choices SET state='ready',request_id=?,created_at=? WHERE space_id=? AND member_id=?")
        .run(randomUUID(),now(),b.space_id,b.member_id)
      rawStored={...rawStored,state:'ready'}
    }
    const choice=this.choice(b)
    const pick=choice&&['ready','active'].includes(choice.state)?choice:null
    const pickRow=pick?.target?this.get(pick.target):null
    const kinds=this.setting('sessionKinds',b)
    const kindOk=kind=>kinds==='both'||kinds===kind
    if (!row&&s.carrier?.domain!=='desktop'&&!(pickRow?.domain==='desktop'||(pick&&!pick.target&&pick.domain==='desktop'))) return true
    const desiredRow=choice?.target?this.get(choice.target):null
    if (s.carrier?.domain==='desktop' && (desiredRow?.domain!=='desktop'||!kindOk('desktop'))) {
      s.clearDesktop()
    }
    const pickedKind=pick?(pickRow?.domain??pick.domain??'cli'):(s.carrier?.domain==='desktop'?'desktop':row?.domain??'cli')
    if(pick&&!kindOk(pickedKind)){
      s.waitReason='session_kind_required'; s.retryAt=Date.now()+2000; return false
    }
    if(!pick&&!s.carrier&&row&&!kindOk(row.domain??'cli')){
      s.waitReason='session_kind_required'; s.retryAt=Date.now()+2000; return false
    }
    // User-owned sessions: first/always/never is evaluated on every work selection, before any carrier runs.
    const raw=(['self','self_override'].includes(choice?.source)||(rawStored?.target&&rawStored.target===choice?.target))?rawStored:null
    const policy=this.setting('userSessionAsk',b)
    if(policy!=='never'){
      const rawTarget=raw?.target?this.get(raw.target):null
      const carrierTarget=s.carrier?.domain==='desktop'?this.get(s.carrier.sessionKey):null
      if(raw?.state==='ask'&&(policy==='always'||raw.target===row?.session_key||(s.carrier?.domain==='desktop'&&raw.target===s.carrier.sessionKey))){
        s.waitReason='approval_required'; s.retryAt=Date.now()+60000; return false
      }
      const approvedForThisBatch=s.carrier?.domain==='desktop'&&s.checkedBatch===batch&&s.carrier.sessionKey===raw?.target
      if(policy==='always'&&raw?.state==='active'&&rawTarget?.origin==='user'&&!approvedForThisBatch){
        this.q("UPDATE session_choices SET state='ask',request_id=?,created_at=?,message_id=NULL WHERE space_id=? AND member_id=?")
          .run(randomUUID(),now(),b.space_id,b.member_id)
        s.waitReason='approval_required'; s.retryAt=Date.now()+60000; return false
      }
      const assignedUser=['assigned','assigned_locked'].includes(choice?.source)&&choice.target?this.get(choice.target):null
      if(policy==='always'&&assignedUser?.origin==='user'&&!(raw?.state==='ready'&&raw.target===assignedUser.session_key)){
        this.q(`INSERT OR REPLACE INTO session_choices
          (space_id,member_id,target,purpose,reason,request_id,state,created_at,message_id,domain,overrode_assignment_rev)
          VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(b.space_id,b.member_id,assignedUser.session_key,null,'session.confirm_each',randomUUID(),'ask',now(),null,assignedUser.domain??'cli',null)
        s.waitReason='approval_required'; s.retryAt=Date.now()+60000; return false
      }
      if(policy==='always'&&!raw&&carrierTarget?.origin==='user'){
        if(carrierTarget.access==='granted'){
          this.q(`INSERT OR REPLACE INTO session_choices
            (space_id,member_id,target,purpose,reason,request_id,state,created_at,message_id,domain,overrode_assignment_rev)
            VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(b.space_id,b.member_id,carrierTarget.session_key,null,'session.confirm_each',randomUUID(),'ask',now(),null,carrierTarget.domain??'cli',null)
          s.waitReason='approval_required'; s.retryAt=Date.now()+60000; return false
        }
        if(s.carrier?.domain==='desktop'){
          s.clearDesktop()
          if(!row||!kindOk(row.domain??'cli')||row.access==='revoked'){ s.waitReason='approval_required';s.retryAt=Date.now()+60000;return false }
        } else if(row?.origin==='user'){
          const fallback=this.q("SELECT * FROM session_pool WHERE platform=? AND member_id=? AND origin='hub' ORDER BY last_used DESC")
            .all(b.platform,b.member_id).find(r=>!this.reason(r,b)&&kindOk(r.domain??'cli'))
          if(fallback) this.choose(b,{action:'use',key:fallback.session_key,reason:'session.fallback_hub'},b.space_id)
          s.waitReason='approval_required'; s.retryAt=Date.now()+60000; return false
        }
      }
      if(policy==='once'&&!raw&&carrierTarget?.origin==='user'&&carrierTarget.access!=='granted'){
        s.waitReason='approval_required'; s.retryAt=Date.now()+60000; return false
      }
      if(policy==='once'&&!raw&&row?.origin==='user'&&row.access!=='granted'){
        s.waitReason='approval_required'; s.retryAt=Date.now()+60000; return false
      }
    }
    if(this.l.preferences?.guard(pickRow?.platform??b.platform)?.stopped)return false
    if (s.preparing) return false
    if (!pick && row?.access==='revoked') {
      const fallback=this.q(`SELECT * FROM session_pool WHERE platform=? AND member_id=? AND origin='hub' ORDER BY last_used DESC`)
        .all(b.platform,b.member_id).find(r=>!this.reason(r,b))
      const action=fallback?{action:'use',key:fallback.session_key}:{action:'new',purpose:'session.continue_work'}
      this.choose(b,{...action,reason:'session.revoked'},b.space_id)
      return false
    }
    const desktopPrepared=!!(s.carrier?.domain==='desktop'&&pickRow?.domain==='desktop'&&pickRow.session_key===s.carrier.sessionKey&&s.checkedBatch===batch)
    const alreadyOnCli=!!(pick&&pickRow&&pickRow.domain!=='desktop'&&row?.session_key===pickRow.session_key&&!s.carrier&&!s.stale&&s.status==='ready')
    if (!desktopPrepared && !alreadyOnCli && (pick || s.stale || (row?.origin==='user' && s.checkedBatch!==batch))) {
      // Two places that want the same conversation at the same moment would each find the other in the way, again and again.
      const wanted=pick?pickRow:row
      if (wanted && this.occupied(wanted,b)) { s.waitReason='busy'; s.retryAt=Date.now()+1500; return false }
      s.preparing=true
      s.preparingKey=wanted?.session_key??null
      const task=this.prepare(s,pick,row,batch).catch(e=>{
        s.waitReason=e.message==='busy'?'busy':String(e.message).startsWith('folder_')?'folder_unavailable':['conversation_needed','desktop_off'].includes(e.message)?e.message:'session_unavailable'
        s.retryAt=Date.now()+(s.waitReason==='busy'?1500:15000)
      }).finally(()=>{
        s.preparing=false
        s.preparingKey=null
        this.c.inFlight.delete(task)
        if (!this.c.closed) s.changed()
      })
      this.c.inFlight.add(task)
      return false
    }
    s.checkedBatch=null
    if(alreadyOnCli){
      this.q("UPDATE session_choices SET state='active' WHERE space_id=? AND member_id=? AND target=? AND state='ready'")
        .run(b.space_id,b.member_id,pickRow.session_key)
    }
    if(s.carrier?.domain==='desktop') return true
    if(!row) return true
    if (this.reason(row,b)) { s.retryAt=Date.now()+1000;return false }
    return true
  }
  async checkTarget(target,b) {
    if (target.domain==='desktop') {
      if (target.origin==='user' && !this.userSessionAllowed(target,b)) throw conflict()
      const state=await this.d.desktops.get(target.platform)?.members.inspectTarget(target)
      if (state) throw Error(state)
      const imageInput=await this.d.desktops.get(target.platform)?.transport?.imageInput?.(target.session_ref)
      const live=this.get(target.session_key)
      const problem=this.reason(live,b)
      if (problem) throw Error(problem)
      return imageInput
    }
    if (target.origin==='user') {
      if (!this.userSessionAllowed(target,b) || !this.canInspect(target)) throw conflict()
      const state=await this.c.provider.inspect(target)
      if (state!=='idle') throw Error(state==='busy'?'busy':'unavailable')
      this.q("UPDATE session_pool SET external_state='idle' WHERE session_key=?").run(target.session_key)
    }
    const live=this.get(target.session_key)
    const reason=this.reason(live,b)
    if (reason) throw Error(reason)
  }
  async prepare(s,pick,current,batch) {
    const b=s.binding
    let target=pick?(pick.target?this.get(pick.target):null):current
    if(pick&&!target){
      const kind=pick.domain??'cli'
      // Moving to the chosen folder is the user's doing, not the member opening one session more.
      if(this.setting('memberNew',b)==='forbid'&&!['session.project_folder','session.conversation_gone'].includes(pick.reason)) throw Error('new_session_forbidden')
      if(!this.kindsAllowed(b,kind)) throw Error('session_kind_forbidden')
    }
    if (pick && (target?.domain==='desktop'||(target===null&&pick.domain==='desktop'))) {
      if (!target) {
        const made=await this.d.desktops.get(b.platform)?.members.createFor(b.member_id,pick.purpose??'session.new_desktop',b.space_id)
        if (!made) throw Error('desktop_unavailable')
        this.q("UPDATE session_choices SET target=?,domain='desktop' WHERE request_id=?").run(made.session_key,pick.request_id)
        target=made
      }
      const imageInput=await this.checkTarget(target,b)
      if (this.c.closed || s.binding!==b || this.choice(b)?.request_id!==pick.request_id) throw conflict()
      this.scope(b)
      if (this.reason(this.get(target.session_key),b)) throw conflict()
      this.markUsed(target,b.space_id)
      s.useDesktop(target,imageInput)
      this.q("UPDATE session_choices SET state='active' WHERE space_id=? AND member_id=? AND target=? AND state='ready'").run(b.space_id,b.member_id,target.session_key)
      s.checkedBatch=batch
      s.waitReason=null
      s.retryAt=0
      return
    }
    if (s.carrier?.domain==='desktop') s.clearDesktop()
    target=pick?(pick.target?this.get(pick.target):null):current
    if (target) await this.checkTarget(target,b)
    if (this.c.closed || !this.q("SELECT 1 FROM deliveries WHERE space_id=? AND member_id=? AND state='queued' AND batch IS NOT NULL")
      .get(b.space_id,b.member_id)) return
    const sameWriter=s.stale && cliProvider(b.platform)?.exclusiveWriter && target && current?.session_key===target.session_key
    if (pick && !sameWriter) {
      const purpose=pick.purpose??words(this.l.language).dedicated
      const title=target?undefined:this.newTitle(b,purpose)
      const dest=target??await this.c.provider.create(b.platform,this.c.resolve(b),title,this.folders.of(b.space_id))
      if(!target) this.registerHubCli(b,dest,purpose,title)
      if (this.c.closed || s.binding!==b || this.choice(b)?.request_id!==pick.request_id) throw conflict()
      this.scope(b)
      if (target && this.reason(this.get(target.session_key),b)) throw conflict()
      await s.retarget({session_ref:dest.session_ref,cwd:dest.cwd,choice_reason:pick.reason,user_session:target?.origin==='user'})
    } else await s.reload()
    if (s.deferred) return
    if (s.status==='ready') s.checkedBatch=batch
    s.waitReason=null
    s.retryAt=0
  }
}
