import { lstatSync,readdirSync } from 'node:fs'
import { operator } from '../group/state.mjs'
import { applySettings, assignDefaultNames, namesOf, settingsOf, storageInfo } from './settings.mjs'
import { atomic, CoreError, now } from './storage.mjs'

const defaultsOf=members=>Object.fromEntries(members.map(m=>[m.member_id,m.default_name]))
const reasons=new Set(['no_reading','not_installed','timeout','group_missing','not_supported','record_fallback','group_measured'])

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
  }

  get() {
    const {saved,revision}=this.db.prepare('SELECT * FROM preferences').get()
    return {...settingsOf(JSON.parse(saved)),revision}
  }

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
        row.default_name=assignDefaultNames([base],{taken:names})[row.member_id]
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
    const members=this.db.prepare('SELECT * FROM member_names').all()
    for (const id of Object.keys(patch.names?.members??{})) {
      if (!members.some(m=>m.member_id===id)) throw new CoreError('not_found',404)
    }
    const result=applySettings(JSON.parse(row.saved),patch,{members,defaults:defaultsOf(members)})
    if (result.error) throw Object.assign(new CoreError(result.error,400),{field:result.field})
    if (result.changed) {
      atomic(this.db,()=>{
        this.db.prepare('UPDATE preferences SET revision=revision+1,saved=?').run(JSON.stringify(result.saved))
        this.updateNames()
      })
      this.changed(this.ledger.space('lobby'),'settings')
    }
    return this.get()
  }

  decorate(member) {
    const row=this.db.prepare('SELECT display_name,default_name FROM members LEFT JOIN member_names USING(member_id) WHERE member_id=?')
      .get(member.member_id)
    const platform=member.platform??this.ledger.dispatch.root(member.member_id)?.binding.platform
    return {...member,display_name:row?.display_name??member.display_name,
      default_name:member.member_id===operator?'我':row?.default_name??member.display_name,
      about:this.ledger.team?.about(member.member_id)??null,
      quota:this.quotas.get(platform)?.rows??null}
  }

  async refresh(platform,executable) {
    if (!this.quota || !['codex','agy'].includes(platform) || this.closed) return
    if (this.pending.has(platform)) return this.pending.get(platform)
    const previous=this.quotas.get(platform)
    if (previous && Date.now()-previous.at<60000) return
    const options=platform==='codex'?{codexBin:executable}:{agyBin:executable}
    const task=Promise.resolve().then(()=>executable?this.quota(platform,options):
      [{window:null,used_percent:null,reason:'not_installed'}]).catch(()=>null).then(values=>{
      if (this.closed) return
      const name=platform==='agy'?'antigravity':platform
      const rows=(Array.isArray(values)?values:[]).filter(q=>['fiveHours','week','month',null].includes(q?.window))
        .map(q=>({platform:name,window:q.window,used_percent:q.window && Number.isFinite(q.used_percent)?q.used_percent:null,
          observed_at:date(q.observed_at),resets_at:date(q.resets_at),reason:reasons.has(q.reason)?q.reason:null}))
      if (!rows.length) rows.push({platform:name,window:null,used_percent:null,observed_at:null,resets_at:null,reason:'no_reading'})
      const unavailable=rows.every(r=>r.used_percent===null)
      this.quotas.set(platform,{rows,at:Date.now(),unavailable,since:unavailable&&previous?.unavailable?previous.since:now()})
      if (JSON.stringify(rows)!==JSON.stringify(previous?.rows)) this.changed(this.ledger.space('lobby'),'quota')
    }).finally(()=>this.pending.delete(platform))
    this.pending.set(platform,task)
    return task
  }
}
const date=s=>typeof s==='string' && Number.isFinite(Date.parse(s))?new Date(s).toISOString():null
