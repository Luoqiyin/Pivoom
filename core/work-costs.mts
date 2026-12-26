// One attempt may use more than one native prompt (claim/recall/review).
// Only count turn receipts. A context gauge or change to a shared account
// window is not a measurement of what this work cost.
import type {DatabaseSync} from 'node:sqlite'
import type {WorkItem} from '../shared/core.mts'
type Work=Pick<WorkItem,'work_id'|'space_id'>
type Cost=NonNullable<WorkItem['costs']>[number]

export class WorkCosts {
  db:DatabaseSync
  constructor(db:DatabaseSync) {
    this.db=db
    db.exec(`CREATE TABLE IF NOT EXISTS work_attempts(
      work_id TEXT,attempt_id TEXT,PRIMARY KEY(work_id,attempt_id)) STRICT;
      CREATE INDEX IF NOT EXISTS work_by_attempt ON work_attempts(attempt_id);
      CREATE TABLE IF NOT EXISTS work_usage(
        attempt_id TEXT,wire TEXT,tokens INTEGER,PRIMARY KEY(attempt_id,wire)) STRICT;`)
  }
  link(w:Work,id:string) {
    this.db.prepare('INSERT OR IGNORE INTO work_attempts VALUES(?,?)').run(w.work_id,id)
  }
  begin(id:string,wire=id) {
    this.db.prepare('INSERT OR IGNORE INTO work_usage VALUES(?,?,NULL)').run(id,wire)
  }
  report(id:string,wire=id,tokens:unknown) {
    if(typeof tokens==='number' && Number.isSafeInteger(tokens) && tokens>=0)
      this.db.prepare('UPDATE work_usage SET tokens=? WHERE attempt_id=? AND wire=? AND tokens IS NULL').run(tokens,id,wire)
  }
  forWork(w:Work):Cost[] {
    const costs=new Map<string,{platform:string;tokens:number;unknown_calls:number;reported_calls:number}>()
    const rows=this.db.prepare(`SELECT coalesce(r.platform,b.platform) platform,t.attempt_id,u.tokens,
      EXISTS(SELECT 1 FROM work_attempts x WHERE x.attempt_id=t.attempt_id AND x.work_id<>?) shared,
      coalesce((SELECT wake_count FROM turn_resumptions WHERE previous=t.attempt_id),
        (SELECT count(*) FROM deliveries d WHERE d.attempt_id=t.attempt_id AND d.wake IS NOT NULL)) wakes
      FROM work_attempts a JOIN native_turns t USING(attempt_id)
      JOIN native_bindings b USING(space_id,member_id,binding_rev)
      LEFT JOIN session_runs r USING(attempt_id)
      LEFT JOIN work_usage u USING(attempt_id)
      WHERE a.work_id=? AND t.space_id=? ORDER BY t.rowid`).all(w.work_id,w.work_id,w.space_id) as {platform:string;tokens:number|null;shared:number;wakes:number}[]
    for(const row of rows){
      const c=costs.get(row.platform)??{platform:row.platform,tokens:0,unknown_calls:0,reported_calls:0}
      if(row.shared || row.wakes!==1 || row.tokens===null || !Number.isSafeInteger(c.tokens+row.tokens))c.unknown_calls++
      else {c.tokens+=row.tokens;c.reported_calls++}
      costs.set(row.platform,c)
    }
    return [...costs.values()].map(c=>({...c,tokens:c.reported_calls?c.tokens:null,
      status:!c.reported_calls?'unknown':c.unknown_calls?'partial':'reported'}))
  }
}
