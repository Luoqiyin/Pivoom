import type { DatabaseSync } from 'node:sqlite'
import { atomic, digest, now } from './storage.mts'
import { operator } from '../group/state.mjs'

export type OrganizerTrigger = 'delivery' | 'correction' | 'quiet'
export type OrganizerScope = 'shared' | 'private'
export interface OrganizerOptions { quietMs?: number }
export interface SignalCounts { durable_directive: number; explicit_remember: number; repeated_critique: number }

/**
 * Stage one is deliberately measurement-only. It persists trigger jobs and
 * numeric outcomes, never candidate text or cards, and has no model client.
 */
export class MemoryOrganizer {
  readonly db: DatabaseSync
  readonly quietMs: number
  constructor(db: DatabaseSync, options: OrganizerOptions = {}) {
    this.db = db
    this.quietMs = options.quietMs ?? 10 * 60_000
    db.exec(`
      CREATE TABLE IF NOT EXISTS memory_org_jobs(
        job_key TEXT PRIMARY KEY, space_id TEXT NOT NULL, member_id TEXT NOT NULL DEFAULT '',
        trigger TEXT NOT NULL CHECK(trigger IN ('delivery','correction','quiet')),
        scope TEXT NOT NULL CHECK(scope IN ('shared','private')),
        subject_id TEXT, source_message_id TEXT, signal TEXT NOT NULL DEFAULT '',
        state TEXT NOT NULL CHECK(state IN ('queued','settled','held')), reason TEXT,
        created_at TEXT NOT NULL, due_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS memory_org_jobs_state ON memory_org_jobs(state,due_at);
      CREATE TABLE IF NOT EXISTS memory_org_counts(
        space_id TEXT NOT NULL, member_id TEXT NOT NULL DEFAULT '', trigger TEXT NOT NULL,
        scope TEXT NOT NULL, signal TEXT NOT NULL DEFAULT '', outcome TEXT NOT NULL, n INTEGER NOT NULL,
        updated_at TEXT NOT NULL, PRIMARY KEY(space_id,member_id,trigger,scope,signal,outcome)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS memory_org_cursors(
        space_id TEXT PRIMARY KEY, last_rowid INTEGER NOT NULL, updated_at TEXT NOT NULL
      ) STRICT;
    `)
  }

  count(space: string, member: string, trigger: string, scope: string, signal: string, outcome: string, at: string): void {
    this.db.prepare(`INSERT INTO memory_org_counts VALUES(?,?,?,?,?,?,?,?)
      ON CONFLICT(space_id,member_id,trigger,scope,signal,outcome) DO UPDATE SET n=n+1,updated_at=excluded.updated_at`)
      .run(space, member, trigger, scope, signal, outcome, 1, at)
  }

  enqueue(input: {
    key: string; space_id: string; member_id: string | null; trigger: OrganizerTrigger; scope: OrganizerScope;
    subject_id?: string | null; source_message_id?: string | null; signal?: string; state?: 'queued' | 'settled' | 'held';
    reason?: string | null; at?: string; due_at?: string
  }): boolean {
    const at = input.at ?? now()
    const member = input.member_id ?? ''
    const inserted = this.db.prepare(`INSERT OR IGNORE INTO memory_org_jobs
      (job_key,space_id,member_id,trigger,scope,subject_id,source_message_id,signal,state,reason,created_at,due_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.key, input.space_id, member, input.trigger, input.scope,
      input.subject_id ?? null, input.source_message_id ?? null, input.signal ?? '', input.state ?? 'queued',
      input.reason ?? null, at, input.due_at ?? at).changes
    this.count(input.space_id, member, input.trigger, input.scope, input.signal ?? '', inserted ? (input.state ?? 'queued') : 'duplicate', at)
    return Number(inserted) > 0
  }

  /** A verified or incomplete delivery is one trigger, not one per helper reply. */
  delivery(work: any, action: string, at = now()): boolean {
    if (!['done', 'partial'].includes(action) || !work?.result_message_id || !work?.space_id) return false
    // Direct rooms can receive work too; only a direct space is private.
    const row = this.db.prepare('SELECT kind,peer_id FROM spaces WHERE space_id=?').get(work.space_id) as { kind: string; peer_id: string | null } | undefined
    const direct = row?.kind === 'direct'
    const member = direct ? work.owner_id ?? row.peer_id ?? null : null
    const key = digest(JSON.stringify(['delivery', work.space_id, work.work_id, work.generation, work.result_message_id]))
    return this.enqueue({ key, space_id: work.space_id, member_id: member, trigger: 'delivery',
      scope: direct ? 'private' : 'shared', subject_id: work.work_id, source_message_id: work.result_message_id, signal: 'delivered', at })
  }

  /**
   * A user-corrected/deleted card is already the authoritative result. It is
   * counted and settled; later stages must not ask a model to generate another card.
   */
  correction(space: string, member: string, cardId: string, revision: number, action: string, at = now()): boolean {
    if (!['correct', 'outdated', 'withdraw', 'forget'].includes(action)) return false
    const key = digest(JSON.stringify(['correction', space, member, cardId, revision, action]))
    return this.enqueue({ key, space_id: space, member_id: member, trigger: 'correction', scope: 'private',
      subject_id: cardId, signal: action, state: 'settled', reason: 'user_edited_card', at })
  }

  /**
   * Scan activity only after a quiet window. Cursors advance only when a job is
   * durably inserted, so restart neither loses nor re-creates the same window.
   */
  tick(at = Date.now(), limit = 100): number {
    return atomic(this.db, () => this.#scan(at, limit))
  }

  #scan(at: number, limit: number): number {
    const rows = this.db.prepare(`SELECT m.space_id, max(m.rowid) AS last_rowid,
        max(m.created_at) AS last_at, count(*) AS n
      FROM messages m JOIN spaces s USING(space_id)
      LEFT JOIN memory_org_cursors c ON c.space_id=m.space_id
      WHERE m.rowid > coalesce(c.last_rowid,0) AND m.body<>''
        AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.space_id=m.space_id AND r.kind='message.withdrawn' AND r.subject_id=m.message_id)
        AND s.title<>''
      GROUP BY m.space_id ORDER BY max(m.rowid) LIMIT ?`).all(limit) as
      { space_id: string; last_rowid: number; last_at: string; n: number }[]
    let queued = 0
    for (const row of rows) {
      const stamp = Date.parse(row.last_at)
      if (!Number.isFinite(stamp) || at - stamp < this.quietMs) continue
      const atIso = new Date(at).toISOString()
      const space = this.db.prepare('SELECT kind,peer_id FROM spaces WHERE space_id=?').get(row.space_id) as { kind: string; peer_id: string | null } | undefined
      if (!space) continue
      const direct = space.kind === 'direct'
      const member = direct ? space.peer_id : null
      const scheduled = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_message_sources'").get())
      const sources = this.db.prepare(`SELECT message_id,author_id,body FROM messages WHERE space_id=? AND rowid>coalesce(
        (SELECT last_rowid FROM memory_org_cursors WHERE space_id=?),0) AND rowid<=? AND body<>''
        AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.space_id=messages.space_id AND r.kind='message.withdrawn' AND r.subject_id=messages.message_id)
        ${scheduled ? `AND NOT EXISTS (SELECT 1 FROM scheduled_message_sources s WHERE s.message_id=messages.message_id AND s.written_by IS NOT NULL)` : ''}
        ORDER BY rowid`).all(row.space_id, row.space_id, row.last_rowid) as
        { message_id: string; author_id: string; body: string }[]
      let signals: string[] = []
      for (const message of sources) if (message.author_id === operator) signals.push(...ruleSignals(message.body))
      const signal = [...new Set(signals)].sort().join(',')
      const key = digest(JSON.stringify(['quiet', row.space_id, row.last_rowid]))
      const inserted = this.enqueue({ key, space_id: row.space_id, member_id: member, trigger: 'quiet',
        // The window runs from subject to source: whoever works through it later must know where it begins.
        scope: direct ? 'private' : 'shared', subject_id: sources[0]?.message_id ?? null, source_message_id: sources.at(-1)?.message_id ?? null, signal,
        state: 'queued', at: atIso, due_at: atIso })
      this.db.prepare(`INSERT INTO memory_org_cursors(space_id,last_rowid,updated_at) VALUES(?,?,?)
        ON CONFLICT(space_id) DO UPDATE SET last_rowid=excluded.last_rowid,updated_at=excluded.updated_at`)
        .run(row.space_id, row.last_rowid, atIso)
      for (const name of new Set(signals)) this.count(row.space_id, member ?? '', 'quiet', direct ? 'private' : 'shared', name, 'candidate_signal', atIso)
      if (inserted) queued += 1
    }
    return queued
  }

  summary(space?: string) {
    const where = space === undefined ? '' : ' WHERE space_id=?'
    const args = space === undefined ? [] : [space]
    const counts = this.db.prepare(`SELECT trigger,scope,outcome,sum(n) AS n FROM memory_org_counts${where} GROUP BY trigger,scope,outcome ORDER BY trigger,scope,outcome`).all(...args)
    const signals = this.db.prepare(`SELECT trigger,signal,sum(n) AS n FROM memory_org_counts${where} GROUP BY trigger,signal ORDER BY n DESC,trigger,signal`).all(...args)
    const jobs = this.db.prepare(`SELECT state,count(*) AS n FROM memory_org_jobs${where} GROUP BY state ORDER BY state`).all(...args)
    return { jobs, counts, signals }
  }
}

/**
 * These are hints for later review, never a memory write. They intentionally
 * ignore bare "应该/不要", future plans without commitment, questions and
 * third-party habits. The fixed fixture measures what remains.
 */
export function ruleSignals(text: unknown): string[] {
  if (typeof text !== 'string') return []
  const raw = text.replace(/[\u200b-\u200f\ufeff]/g, '').trim()
  if (raw.length < 6 || raw.length > 500 || /[?？]\s*$/.test(raw) || /吗[。！!]?\s*$/.test(raw)) return []
  if (/(?:以后|今后|往后|下次).{0,10}(?:再说|再议|再看|看情况|到时候|有机会|可能|也许|或许)|如果.{0,20}(?:就|再)/.test(raw)) return []
  if (/(?:密码|口令|验证码|密钥|token|银行卡|身份证号)\s*[:：=]?/i.test(raw)) return []
  const out = new Set<string>()
  const remember = /^(?:请|麻烦)?\s*(?:你|你们)?\s*(?:一定|要|得|给我)?\s*(?:记住|记一下|记牢)[，,：: ]*(.+)$/.exec(raw)
  if (remember && remember[1].length >= 4 && !/^(?:了|了吗|没|什么|吗)/.test(remember[1])) out.add('explicit_remember')
  const durable = /^(?:以后|今后|往后|从今以后|从现在起|从今天起)|(?:以后|今后|往后|从今以后)(?:你|你们|咱们|我们|回复|回答|交付|做事|写|说话)/.test(raw)
  if (durable && !/(?:当时|那一次|这次|今天的|明天的)/.test(raw.slice(0, 8))) out.add('durable_directive')
  if (/(?:你|你们)(?:每次|总是|老是|总是都|总是先|又)[^。！!]{1,40}(?:不要|别|不能|不用|改|直接)/.test(raw)) out.add('repeated_critique')
  return [...out]
}

export function auditSamples(samples: readonly { label: 'remember' | 'ignore'; type: string; messages: readonly string[] }[]) {
  let tp = 0, fp = 0, fn = 0, tn = 0
  const missed: Record<string, number> = {}
  const falseHits: Record<string, number> = {}
  for (const sample of samples) {
    const hit = sample.messages.some(text => ruleSignals(text).length > 0)
    if (sample.label === 'remember' && hit) tp += 1
    else if (sample.label === 'remember') { fn += 1; missed[sample.type] = (missed[sample.type] ?? 0) + 1 }
    else if (hit) { fp += 1; falseHits[sample.type] = (falseHits[sample.type] ?? 0) + 1 }
    else tn += 1
  }
  return { total: samples.length, positive: tp + fn, negative: tn + fp, tp, fp, fn, tn, missed, falsePositives: falseHits }
}
