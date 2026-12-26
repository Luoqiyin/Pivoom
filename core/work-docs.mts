import type { DatabaseSync } from 'node:sqlite'
import type {
  WorkItem, WorkDocument, WorkDocumentRevision, WorkDocumentRequirement,
  WorkDocumentRequirementState, WorkDocumentEvent, WorkDocumentOpenItem,
  WorkDocumentMaterial, WorkDocumentDecision, WorkMemberProjection,
} from '../shared/core.mts'
import { now } from './storage.mts'
import { operator } from '../group/state.mjs'

const HISTORY_LIMIT = 24
const MEMBER_HISTORY_LIMIT = 3
const SUMMARY_LIMIT = 600
const DECISION_LIMIT = 400
const LABEL_LIMIT = 120
const SCHEMA_VERSION = 1 as const

type Snapshot = Omit<WorkDocument, 'revision' | 'updated_at' | 'history' | 'history_truncated'>
type WorkRecord = WorkItem & { sources: string[]; updated_at?: string }
type Attachment = { attachment_id: string; name: string; media_type: string; size: number }
type Context = { materials: WorkDocumentMaterial[]; decisions: WorkDocumentDecision[]; summary: string | null; artifacts: Attachment[] }

function json<T>(text: string): T {
  return JSON.parse(text) as T
}

function clip(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : ''
  return text.length <= max ? text : text.slice(0, max - 1) + '…'
}

function requirementState(mark: WorkDocumentRequirement['mark'], review: WorkDocumentRequirement['review']): WorkDocumentRequirementState {
  if (review?.status === 'issue') return 'changes_requested'
  if (mark === 'do') return 'done'
  if (mark === 'skip') return 'skipped'
  if (mark === 'na') return 'not_applicable'
  return 'pending'
}

function snapshot(w: WorkRecord, context: Context, previous: WorkDocument | null): Snapshot {
  const items = w.checklist?.items ?? []
  const requirements: Omit<WorkDocumentRequirement, 'updated_at'>[] = items.map(item => {
    const copiedReview = item.review ? { ...item.review } : null
    return {
      id: item.id,
      source: item.source,
      text: item.text,
      state: requirementState(item.mark, copiedReview),
      mark: item.mark,
      reason: item.reason ?? null,
      evidence: item.evidence ?? null,
      review: copiedReview,
    }
  })
  const delivery = w.result_message_id ? w.delivery : undefined
  const verification: WorkDocument['verification'] = w.state === 'verified'
    ? {
        status: 'verified',
        by_member_id: w.review?.reviewer ?? null,
        checks: w.review?.checks ?? null,
        evidence: w.review?.evidence ?? null,
        findings: w.review?.findings ?? null,
      }
    : w.state === 'closed'
      ? { status: 'closed', by_member_id: null, checks: null, evidence: null, findings: null }
      : w.state === 'partial'
        ? { status: 'incomplete', by_member_id: null, checks: null, evidence: null, findings: null }
        : w.state === 'done'
          ? { status: 'claimed', by_member_id: null, checks: null, evidence: null, findings: null }
          : items.some(item => item.review?.status === 'issue')
            ? { status: 'changes_requested', by_member_id: null, checks: null, evidence: null, findings: null }
            : { status: 'not_submitted', by_member_id: null, checks: null, evidence: null, findings: null }
  const deliverables: WorkDocument['deliverables'] = {
    status: delivery && ['done', 'verified', 'closed'].includes(w.state) ? 'submitted'
      : w.state === 'partial' ? 'incomplete'
      : 'not_submitted',
    result_message_id: delivery ? w.result_message_id ?? null : null,
    summary: delivery ? context.summary : null,
    artifacts: delivery ? context.artifacts : [],
    checklist_version: delivery ? delivery.version : null,
    done: delivery ? delivery.done : 0,
    skipped: delivery ? delivery.skipped : 0,
    na: delivery ? delivery.na : 0,
    missing: delivery ? delivery.missing.map(row => ({ ...row })) : [],
  }
  const open_items: WorkDocumentOpenItem[] = []
  for (const item of requirements) {
    if (item.review?.status === 'issue') {
      open_items.push({ kind: 'review_issue', requirement_id: item.id, detail: item.review.findings ?? null })
    } else if (item.mark === null) {
      open_items.push({ kind: 'unmarked', requirement_id: item.id, detail: null })
    } else if (item.mark === 'do' && !item.evidence) {
      open_items.push({ kind: 'evidence_required', requirement_id: item.id, detail: null })
    }
  }
  if (w.state === 'waiting') open_items.push({ kind: 'blocked', requirement_id: null, detail: w.next ?? w.progress ?? null })
  if (w.offered_to) open_items.push({ kind: 'handoff', requirement_id: null, detail: w.offered_to })
  // A user addition is authoritative exactly as recorded. Earlier requirements
  // remain verbatim; no heuristic declares one of them replaced.
  const additions: WorkDocumentDecision[] = requirements.filter(item => item.source === 'user').map(item => {
    const id = `requirement:${item.id}`
    const earlier = previous?.decisions.find(decision => decision.id === id)
    return {
      id,
      kind: 'user_requirement' as const,
      at: earlier?.at ?? previous?.requirements.find(old => old.id === item.id)?.updated_at ??
        w.updated_at ?? w.created_at,
      text: item.text,
      previous: requirements.filter(old => old.id < item.id).map(old => old.text).join('；') || null,
      previous_requirement_ids: requirements.filter(old => old.id < item.id).map(old => old.id),
      requirement_id: item.id,
      message_id: null,
      source_message_id: null,
      by: 'user',
    }
  })
  return {
    schema_version: SCHEMA_VERSION,
    work_id: w.work_id,
    space_id: w.space_id,
    title: w.title,
    state: w.state,
    owner_id: w.owner_id,
    participants: [...w.participants],
    created_at: w.created_at,
    materials: context.materials,
    decisions: [...additions, ...context.decisions],
    requirements: requirements as WorkDocumentRequirement[],
    deliverables,
    verification,
    progress: w.progress ?? null,
    next_step: w.next ?? null,
    offered_to: w.offered_to ?? null,
    open_items,
    source_message_ids: [...w.sources],
  }
}

function content(snapshot: Snapshot): string {
  return JSON.stringify(snapshot)
}

function changes(previous: Snapshot | null, current: Snapshot): string[] {
  if (!previous) return ['opened']
  if (content(previous) === content(current)) return []
  const changed: string[] = []
  if (previous.title !== current.title) changed.push('title')
  if (previous.state !== current.state) changed.push(`state:${previous.state}->${current.state}`)
  if (previous.owner_id !== current.owner_id) changed.push('owner')
  if (JSON.stringify(previous.participants) !== JSON.stringify(current.participants)) changed.push('participants')
  const old = new Map(previous.requirements.map(item => [item.id, item]))
  const withoutTime = (item: WorkDocumentRequirement) => {
    const { updated_at: _at, ...itemContent } = item
    return JSON.stringify(itemContent)
  }
  for (const item of current.requirements) {
    const before = old.get(item.id)
    if (!before) changed.push(`requirement_added:${item.id}`)
    else if (withoutTime(before) !== JSON.stringify(item)) changed.push(`requirement_changed:${item.id}`)
  }
  if (previous.requirements.some(item => !current.requirements.some(next => next.id === item.id))) changed.push('requirement_removed')
  for (const key of ['materials', 'decisions', 'deliverables', 'verification', 'progress', 'next_step', 'offered_to', 'open_items', 'source_message_ids'] as const) {
    if (JSON.stringify(previous[key]) !== JSON.stringify(current[key])) changed.push(key)
  }
  return changed
}

function safeAction(action: unknown): string {
  return typeof action === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(action) ? action : 'updated'
}

/**
 * Durable, automatically maintained work documents. `Claims.save` is the one
 * writer of work state; every visible change projects a new immutable
 * revision. Reading also refreshes from append-only context (a conclusion,
 * a withdrawn message or an attachment name), so nothing relies on a member
 * remembering to update notes. No model is called.
 */
export class WorkDocs {
  db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_documents(
        work_id TEXT PRIMARY KEY, space_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
        fingerprint TEXT NOT NULL, doc TEXT NOT NULL, updated_at TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS work_document_revisions(
        work_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
        action TEXT NOT NULL, changes TEXT NOT NULL, doc TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(work_id,revision)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS work_documents_by_space ON work_documents(space_id);
    `)
  }

  latest(workId: string): WorkDocument | null {
    const row = this.db.prepare('SELECT doc FROM work_documents WHERE work_id=?').get(workId) as { doc: string } | undefined
    return row ? json<WorkDocument>(row.doc) : null
  }

  revisions(workId: string): WorkDocumentRevision[] {
    const rows = this.db.prepare(
      'SELECT revision,created_at,action,changes,doc FROM work_document_revisions WHERE work_id=? ORDER BY revision',
    ).all(workId) as { revision: number; created_at: string; action: string; changes: string; doc: string }[]
    return rows.map(row => ({
      revision: row.revision,
      created_at: row.created_at,
      action: row.action,
      changes: json<string[]>(row.changes),
      document: json<WorkDocument>(row.doc),
    }))
  }

  #attachments(space: string, messageId: string): Attachment[] {
    return (this.db.prepare(
      'SELECT attachment_id,name,media_type,size FROM attachments WHERE space_id=? AND message_id=? ORDER BY position',
    ).all(space, messageId) as Attachment[]).map(row => ({
      attachment_id: row.attachment_id,
      name: clip(row.name, 160),
      media_type: clip(row.media_type, 80),
      size: Number.isSafeInteger(row.size) && row.size >= 0 ? row.size : 0,
    }))
  }

  #scheduled() {
    return Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='scheduled_message_sources'").get())
  }

  #context(raw: WorkRecord): Context {
    const ids = [...new Set(raw.sources)]
    const marks = ids.map(() => '?').join(',')
    const messages = ids.length
      ? this.db.prepare(`SELECT message_id,author_id,body FROM messages WHERE space_id=? AND message_id IN (${marks})${this.#scheduled()
        // What a member wrote into a scheduled task is no material from the user.
        ? ' AND NOT EXISTS (SELECT 1 FROM scheduled_message_sources s WHERE s.message_id=messages.message_id AND s.written_by IS NOT NULL)' : ''}`)
          .all(raw.space_id, ...ids) as { message_id: string; author_id: string; body: string }[]
      : []
    const materials: WorkDocumentMaterial[] = []
    for (const message of messages) {
      if (message.author_id !== operator) continue
      const attachments = this.#attachments(raw.space_id, message.message_id)
      const label = clip(message.body, LABEL_LIMIT) || clip(attachments.map(file => file.name).join('、'), LABEL_LIMIT)
      materials.push({ message_id: message.message_id, label, attachments })
    }
    // Attachment order is meaningful in a message; SQL's IN order is not.
    const sourceOrder = new Map(ids.map((id, index) => [id, index]))
    materials.sort((a, b) => (sourceOrder.get(a.message_id) ?? 0) - (sourceOrder.get(b.message_id) ?? 0))

    let summary: string | null = null
    let artifacts: Attachment[] = []
    if (raw.result_message_id) {
      const result = this.db.prepare('SELECT body FROM messages WHERE space_id=? AND message_id=?')
        .get(raw.space_id, raw.result_message_id) as { body: string } | undefined
      if (result) {
        summary = clip(result.body, SUMMARY_LIMIT) || null
        artifacts = this.#attachments(raw.space_id, raw.result_message_id)
      }
    }

    const conclusions: WorkDocumentDecision[] = []
    const hasTalks = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='talks'").get())
    if (hasTalks && ids.length) {
      const rows = this.db.prepare(`SELECT t.message_id source_message_id,t.conclusion,m.body,m.author_id,m.created_at
        FROM talks t JOIN messages m ON m.space_id=t.space_id AND m.message_id=t.conclusion
        WHERE t.space_id=? AND t.conclusion IS NOT NULL
          AND (t.message_id IN (${marks}) OR t.conclusion IN (${marks}))
        ORDER BY m.rowid`).all(raw.space_id, ...ids, ...ids) as
        { source_message_id: string; conclusion: string; body: string; author_id: string; created_at: string }[]
      for (const row of rows) {
        const text = clip(row.body, DECISION_LIMIT)
        if (!text) continue
        conclusions.push({
          id: `conclusion:${row.conclusion}`, kind: 'discussion_conclusion', at: row.created_at,
          text, previous: null, previous_requirement_ids: [], requirement_id: null,
          message_id: row.conclusion, source_message_id: row.source_message_id, by: row.author_id,
        })
      }
    }
    return { materials, decisions: conclusions, summary, artifacts }
  }

  /**
   * Refresh a document from authoritative work state and append-only context.
   * No semantic change means no new revision, even if called before every read.
   */
  sync(raw: WorkRecord, action: string, actor: string | null = null, at = raw.updated_at ?? now()): WorkDocument {
    const priorRow = this.db.prepare('SELECT revision,fingerprint,doc FROM work_documents WHERE work_id=?').get(raw.work_id) as
      { revision: number; fingerprint: string; doc: string } | undefined
    const previous = priorRow ? json<WorkDocument>(priorRow.doc) : null
    const revision = priorRow ? priorRow.revision : 0
    const next = snapshot(raw, this.#context(raw), previous)
    const fingerprint = content(next)
    if (priorRow && priorRow.fingerprint === fingerprint) return previous as WorkDocument
    const oldItems = new Map((previous?.requirements ?? []).map(item => [JSON.stringify({ ...item, updated_at: undefined }), item.updated_at]))
    const requirements: WorkDocumentRequirement[] = next.requirements.map(item => ({
      ...item,
      updated_at: oldItems.get(JSON.stringify({ ...item, updated_at: undefined })) ?? at,
    }))
    const cleanAction = safeAction(action)
    let summary = raw.progress ?? raw.title
    if (cleanAction === 'add_item' || cleanAction === 'assign') {
      const oldTexts = new Set((previous?.requirements ?? []).map(item => item.text))
      const added = requirements.find(item => !oldTexts.has(item.text))
      if (added) summary = added.text
    } else if (cleanAction === 'verify') {
      const finding = requirements.find(item => item.review?.status === 'issue')?.review?.findings
      summary = raw.review?.findings ?? finding ?? raw.progress ?? raw.title
    } else if (cleanAction === 'wait' || cleanAction === 'accept' || cleanAction === 'transfer') {
      summary = raw.next ?? raw.progress ?? raw.title
    } else if (cleanAction === 'refresh') {
      if (next.decisions.length > (previous?.decisions.length ?? 0)) summary = next.decisions.at(-1)?.text ?? summary
      else if (next.deliverables.summary) summary = raw.progress ?? raw.title
    }
    const event: WorkDocumentEvent = {
      revision: revision + 1, at, action: cleanAction, actor, state: raw.state,
      progress: raw.progress ?? null, next: raw.next ?? null, summary,
    }
    const history = [...(previous?.history ?? []), event]
    const current: WorkDocument = {
      ...next,
      schema_version: SCHEMA_VERSION,
      revision: revision + 1,
      updated_at: at,
      requirements,
      history: history.slice(-HISTORY_LIMIT),
      history_truncated: history.length > HISTORY_LIMIT,
    }
    const serialized = JSON.stringify(current)
    this.db.prepare(`INSERT INTO work_documents(work_id,space_id,revision,fingerprint,doc,updated_at) VALUES(?,?,?,?,?,?)
      ON CONFLICT(work_id) DO UPDATE SET space_id=excluded.space_id,revision=excluded.revision,
        fingerprint=excluded.fingerprint,doc=excluded.doc,updated_at=excluded.updated_at`)
      .run(raw.work_id, raw.space_id, current.revision, fingerprint, serialized, at)
    this.db.prepare(`INSERT INTO work_document_revisions(work_id,revision,action,changes,doc,created_at) VALUES(?,?,?,?,?,?)`)
      .run(raw.work_id, current.revision, cleanAction, JSON.stringify(changes(previous, next)), serialized, at)
    return current
  }

  /**
   * One compact work object for a member's prompt. Related matters carry the
   * latest working state; unrelated ones are a one-line index. Requirements
   * replace the old WorkItem.checklist, never appear twice; empty sections are
   * absent. Full history and all scratch fields stay out of the prompt.
   */
  memberView(document: WorkDocument, related: boolean): WorkMemberProjection {
    const base: WorkMemberProjection = {
      work_id: document.work_id, title: document.title, owner_id: document.owner_id, state: document.state,
    }
    if (!related) return base
    const view: WorkMemberProjection = {
      ...base, revision: document.revision, updated_at: document.updated_at,
    }
    if (document.progress) view.progress = document.progress
    if (document.next_step) view.next = document.next_step
    if (document.offered_to) view.offered_to = document.offered_to
    if (document.requirements.length) view.requirements = document.requirements.map(item => {
      const row: Record<string, unknown> = { id: item.id, text: item.text, state: item.state }
      if (item.source !== 'original') row.source = item.source
      if (item.reason) row.reason = item.reason
      if (item.evidence) row.evidence = item.evidence
      if (item.review) {
        row.review = { status: item.review.status, ...(item.review.findings ? { findings: item.review.findings } : {}) }
      }
      return row as unknown as WorkDocumentRequirement
    })
    if (document.materials.length) view.materials = document.materials
    // A requirement the user added is listed once, above; here only when it came.
    if (document.decisions.length) view.decisions = document.decisions.map(item => item.kind === 'user_requirement'
      ? { kind: item.kind, at: item.at, requirement_id: item.requirement_id }
      : { kind: item.kind, at: item.at, by: item.by, text: item.text, message_id: item.message_id })
    if (document.deliverables.status !== 'not_submitted' || document.deliverables.summary) {
      view.deliverables = { ...document.deliverables }
    }
    if (document.open_items.length) view.open_items = document.open_items
    if (document.history.length) {
      view.history = document.history.slice(-MEMBER_HISTORY_LIMIT).map(event => ({
        revision: event.revision, at: event.at, action: event.action, actor: event.actor, state: event.state, summary: event.summary,
      }))
      if (document.history.length > MEMBER_HISTORY_LIMIT || document.history_truncated) view.history_truncated = true
    }
    return view
  }
}
