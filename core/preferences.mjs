import { lstatSync,readdirSync } from 'node:fs'
import { operator } from '../group/state.mjs'
import { applySettings, assignDefaultNames, namesOf, settingsOf, storageInfo } from './settings.mjs'
import { atomic, CoreError, now } from './storage.mts'

const defaultsOf=members=>Object.fromEntries(members.map(m=>[m.member_id,m.default_name]))
const reasons=new Set(['no_reading','not_installed','timeout','group_missing','not_supported','record_fallback','group_measured','turn_reported','not_observed'])

export class Preferences {
  quotas=new Map()
  pending=new Map()
  constructor(ledger,dir,changed,quota) {
    this.db=ledger.db
    this.ledger=ledger
    this.dir=dir
    this.changed=changed
    this.quota=quota
    ledger.preferences=this
    this.db.exec('CREATE TABLE IF NOT EXISTS quota_holds(platform TEXT PRIMARY KEY,doc TEXT NOT NULL) STRICT')
    this.holds=new Map(this.db.prepare('SELECT * FROM quota_holds').all().map(r=>[r.platform,JSON.parse(r.doc)]))
    this.refused=new Map()
    this.humanDefault=this.db.prepare('SELECT default_name FROM member_names WHERE member_id=?').get(operator)?.default_name
    this.policy=this.get().settings
    this.startedAt=now()
    this.watchOverrides()
  }

  watchOverrides() {
    clearTimeout(this.overrideTimer)
    const at=Date.now()
    const next=Math.min(...Object.values(this.policy.quota_override).map(Date.parse).filter(t=>t>at))
    if(!Number.isFinite(next))return
    this.overrideTimer=setTimeout(()=>{
      if(this.closed)return
      this.changed(this.ledger.space('lobby'),'quota')
      this.ledger.dispatch?.schedule()
      this.watchOverrides()
    },next-at+1)
    this.overrideTimer.unref()
  }
  close() {
    this.closed=true
    clearTimeout(this.overrideTimer)
  }

  get() {
    const {saved,revision}=this.db.prepare('SELECT * FROM preferences').get()
    return {...settingsOf(JSON.parse(saved),this.humanDefault),revision}
  }

  /** Each member's picture as the user chose it; a member without one is absent. */
  looks() { return this.get().settings.looks.members }

  storage() { return storageInfo(this.dir,{readdir:readdirSync,stat:lstatSync}) }

  updateNames() {
    const {settings}=this.get()
    const names=[settings.names.human,...Object.values(settings.names.members),
      ...this.db.prepare('SELECT default_name FROM member_names').all().map(r=>r.default_name)]
    this.db.prepare('UPDATE members SET display_name=? WHERE member_id=?').run(names[0],operator)
    const members=this.db.prepare(`SELECT m.*,n.default_name FROM members m LEFT JOIN member_names n USING(member_id)
      WHERE m.member_id<>? ORDER BY m.rowid`).all(operator)
    for (const row of members) {
      if (!row.default_name) {
        const base={...row,default_name:row.display_name}
        row.default_name=assignDefaultNames([base],{taken:names,humanDefault:this.humanDefault,language:this.ledger.language})[row.member_id]
        this.db.prepare('INSERT INTO member_names VALUES(?,?)').run(row.member_id,row.default_name)
      }
      names.push(row.default_name)
    }
    const {byId}=namesOf(members,settings,{defaults:defaultsOf(members)})
    for (const row of members) {
      const name=byId[row.member_id]
      if (row.display_name!==name) this.db.prepare('UPDATE members SET display_name=? WHERE member_id=?').run(name,row.member_id)
      this.db.prepare('UPDATE spaces SET title=? WHERE peer_id=? AND title<>?').run(name,row.member_id,name)
    }
  }

  save(data) {
    if (!data || typeof data!=='object' || Array.isArray(data)) throw new CoreError('invalid_settings',400)
    const {revision,...patch}=data
    const row=this.db.prepare('SELECT * FROM preferences').get()
    if (revision!==undefined && row.revision!==revision) throw new CoreError('revision_conflict',409)
    const members=this.db.prepare('SELECT * FROM member_names WHERE member_id<>?').all(operator)
    for (const id of [...Object.keys(patch.names?.members??{}),...Object.keys(patch.looks?.members??{}),...Object.keys(patch.roles?.members??{})]) {
      if (!members.some(m=>m.member_id===id)) throw new CoreError('not_found',404)
    }
    const result=applySettings(JSON.parse(row.saved),patch,{members,defaults:defaultsOf(members),humanDefault:this.humanDefault})
    if (result.error) throw Object.assign(new CoreError(result.error,400),{field:result.field})
    if (result.changed) {
      atomic(this.db,()=>{
        this.db.prepare('UPDATE preferences SET revision=revision+1,saved=?').run(JSON.stringify(result.saved))
        this.updateNames()
      })
      this.policy=this.get().settings
      this.watchOverrides()
      for(const platform of Object.keys(this.policy.quota_limits))this.reconcile(platform)
      this.ledger.dispatch?.schedule()
      this.changed(this.ledger.space('lobby'),'settings')
    }
    return this.get()
  }

  decorate(member) {
    const row=this.db.prepare('SELECT display_name,default_name FROM members LEFT JOIN member_names USING(member_id) WHERE member_id=?')
      .get(member.member_id)
    const platform=member.platform??this.ledger.dispatch.root(member.member_id)?.binding.platform
    const role=this.policy.roles.members[member.member_id]
    return {...member,...(typeof role==='string'?{role}:{}),display_name:row?.display_name??member.display_name,
      default_name:row?.default_name??member.display_name,
      about:this.ledger.team?.about(member.member_id)??null,
      ...(platform?{quota_guard:this.guard(platform)}:{}),
      quota:this.quotas.get(platform)?.rows??null}
  }

  fresh(platform,at=Date.now()) {
    const reading=this.quotas.get(platform)
    return (reading?.rows??[]).filter(r=>Number.isFinite(r.used_percent) &&
      (!r.resets_at||Date.parse(r.resets_at)>at) && at-(Date.parse(r.observed_at)||reading.at)<900000)
  }

  // An expired or missing sample cannot clear a previously confirmed stop.
  // Only a reading of that same window, or a user change, releases it. Claude is the exception: its limits come with a
  // turn and with nothing else, so a full window that has reset is let go, or no turn would ever come to say so.
  reconcile(platform) {
    const limit=this.policy.quota_limits[platform]??100
    const prev=this.holds.get(platform)
    const latest=this.fresh(platform).filter(r=>!(prev?.windows??[]).some(old=>old.window===r.window &&
      Date.parse(old.observed_at)>Date.parse(r.observed_at)))
    const windows=(prev?.windows??[]).filter(r=>r.used_percent>=limit && !latest.some(s=>s.window===r.window) &&
      !(platform==='claude' && Date.parse(r.resets_at)+1000<=Date.now()))
    windows.push(...latest.filter(r=>r.used_percent>=limit))
    if(windows.length){
      const hold={since:prev?.since??now(),windows}
      this.holds.set(platform,hold)
      this.db.prepare('INSERT OR REPLACE INTO quota_holds VALUES(?,?)').run(platform,JSON.stringify(hold))
    }else if(prev){
      this.holds.delete(platform)
      this.db.prepare('DELETE FROM quota_holds WHERE platform=?').run(platform)
    }
  }

  /** The platform refused a request for want of quota, whatever the last reading said. */
  spent(platform,executable) {
    this.refused.set(platform,{since:Date.now(),until:Date.now()+600000,resets_at:null})
    void this.refresh(platform,executable,true)
  }
  // A full window holds the platform by itself. Short of that, wait for the fullest one to reset, or try again a little later.
  settleRefusal(platform) {
    const refused=this.refused.get(platform)
    if(!refused)return
    if(this.holds.has(platform)||refused.until<=Date.now()){this.refused.delete(platform);return}
    const top=this.fresh(platform).sort((a,b)=>b.used_percent-a.used_percent)[0]
    const resets_at=top?.used_percent>=90?top.resets_at:null
    Object.assign(refused,{resets_at,until:resets_at?Date.parse(resets_at)+1000:refused.since+600000})
  }
  refusedUntil(platform) {
    const until=this.refused.get(platform)?.until
    return until>Date.now()?until:undefined
  }

  guard(platform) {
    const at=Date.now(),limit=this.policy.quota_limits[platform]??100
    const until=this.policy.quota_override[platform]
    const refused=this.refusedUntil(platform)?this.refused.get(platform):null
    const hold=this.holds.get(platform),fresh=this.fresh(platform,at)
    const override=Date.parse(until)>at
    const windows=hold?.windows??[]
    const unknown=!fresh.length || fresh.length<(this.quotas.get(platform)?.rows.length??0) || windows.some(w=>!fresh.some(r=>r.window===w.window))
    const resets=windows.map(r=>Date.parse(r.resets_at))
    return {platform,limit,refused:!hold&&!!refused,stopped:!!(hold||refused)&&!override,unknown,
      override_until:override?until:null,windows,
      resets_at:resets.length&&resets.every(t=>t>at)?new Date(Math.max(...resets)).toISOString():refused?.resets_at??null,
      since:hold?.since??(refused?new Date(refused.since).toISOString():null)??this.quotas.get(platform)?.since??this.startedAt}
  }

  async refresh(platform,executable,force=false) {
    if (!this.quota || !['codex','agy','claude','dsh'].includes(platform) || this.closed) return
    if (this.pending.has(platform)) {
      if(force)return this.pending.get(platform).then(()=>this.refresh(platform,executable,true))
      return this.pending.get(platform)
    }
    const previous=this.quotas.get(platform)
    if (!force && previous && Date.now()-previous.at<(platform==='claude'?1000:60000)) return
    const options=platform==='codex'?{codexBin:executable}:platform==='agy'?{agyBin:executable}:{}
    const readable=!!(typeof executable==='string'&&executable)||platform==='claude'||platform==='dsh'
    const task=Promise.resolve().then(()=>readable?this.quota(platform,options):
      [{window:null,used_percent:null,reason:'not_installed'}]).catch(()=>null).then(values=>{
      if (this.closed) return
      const name=platform==='agy'?'antigravity':platform
      const rows=(Array.isArray(values)?values:[]).filter(q=>['fiveHours','week','month',null].includes(q?.window))
        .map(q=>({platform:name,window:q.window,used_percent:q.window && Number.isFinite(q.used_percent) && q.used_percent>=0 && q.used_percent<=100?q.used_percent:null,
          observed_at:date(q.observed_at),resets_at:date(q.resets_at),reason:reasons.has(q.reason)?q.reason:null}))
      if (!rows.length) rows.push({platform:name,window:null,used_percent:null,observed_at:null,resets_at:null,reason:'no_reading'})
      const unavailable=rows.every(r=>r.used_percent===null)
      this.quotas.set(platform,{rows,at:Date.now(),unavailable,since:unavailable&&previous?.unavailable?previous.since:now()})
      this.reconcile(platform)
      this.settleRefusal(platform)
      this.ledger.dispatch?.schedule()
      if (JSON.stringify(rows)!==JSON.stringify(previous?.rows) || this.guard(platform).unknown) this.changed(this.ledger.space('lobby'),'quota')
    }).finally(()=>this.pending.delete(platform))
    this.pending.set(platform,task)
    return task
  }
}
const date=s=>typeof s==='string' && Number.isFinite(Date.parse(s))?new Date(s).toISOString():null
