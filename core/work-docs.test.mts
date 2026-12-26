import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openStorage } from './storage.mts'
import { Claims } from './claims.mjs'
import { WorkDocs } from './work-docs.mts'
import { append, markItems, deliver, verify } from './checklist.mts'
import { operator } from '../group/state.mjs'
import type { WorkDocument } from '../shared/core.mts'
import { Memory } from './memory.mjs'
import { seenNotesAudit } from './recall.mjs'

function mustDoc(claims: any, space: string, workId: string, actor?: string): WorkDocument {
  const doc = claims.document(space, workId, actor) as WorkDocument | null
  assert.ok(doc)
  return doc
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-work-doc-'))
  let store = openStorage(root)
  t.after(() => { try { store.close() } catch {} rmSync(root, { recursive: true, force: true }) })
  store.db.exec(`INSERT OR IGNORE INTO members(member_id,display_name) VALUES
    ('member-a','甲'),('member-b','乙'),('reviewer-b','核对者')`)
  store.db.prepare(`INSERT OR IGNORE INTO members(member_id,display_name) VALUES (?,?)`).run(operator, '用户')
  store.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES ('lobby','root',?,?,?,?,'[]','imported')`).run(operator, '用户', '把交付编号改对\n交付时附上验证记录', '2026-12-23T00:00:00.000Z')
  store.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES ('lobby','reply-1',?,?,?,?,'[]','imported')`).run('member-a', '甲', '做完了', '2026-12-23T00:10:00.000Z')
  store.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES ('lobby','reply-2',?,?,?,?,'[]','imported')`).run('member-a', '甲', '交付结果：编号已改为 ZX-7319，依据见修改记录。', '2026-12-23T00:20:00.000Z')
  store.db.exec(`UPDATE messages SET posted=1 WHERE space_id='lobby'`)
  store.db.prepare(`INSERT INTO attachments(space_id,attachment_id,owner,name,media_type,size,bytes,sha256,message_id,position,created_at) VALUES
    ('lobby','att-root',?, '编号要求.txt','text/plain',1,X'00','${'0'.repeat(64)}','root',1,'2026-12-23T00:00:00.000Z'),
    ('lobby','att-result',?, '改好的交付.md','text/markdown',1,X'00','${'0'.repeat(64)}','reply-2',1,'2026-12-23T00:20:00.000Z')`)
    .run(operator, 'member-a')
  const access = { allow: true, read: true }
  const ledger = {
    db: store.db,
    query(sql: string) { return store.db.prepare(sql) },
    allowed() { return access.allow },
    canRead() { return access.read },
    space() { return { kind: 'group', state: 'active', title: '大厅' } },
  }
  const claims = new Claims(ledger)
  return {
    db: store.db, claims, access,
    reopen() {
      store.close()
      store = openStorage(root)
      ledger.db = store.db
      ledger.query = sql => store.db.prepare(sql)
      return new Claims(ledger)
    },
  }
}

test('work document is derived on open, follows changes automatically and keeps immutable revisions', t => {
  const f = fixture(t)
  const w = f.claims.open('lobby', 'root', 1, '修改交付编号')
  assert.ok(w)
  let doc: any = mustDoc(f.claims, 'lobby', w.work_id)
  assert.equal(doc.schema_version, 1)
  assert.equal(doc.revision, 1)
  assert.equal(doc.state, 'open')
  assert.deepEqual(doc.requirements.map((x: any) => x.text), ['把交付编号改对', '交付时附上验证记录'])
  assert.equal(doc.history[0].action, 'opened')
  assert.equal(doc.deliverables.status, 'not_submitted')
  assert.deepEqual(doc.materials, [{message_id:'root', label:'把交付编号改对 交付时附上验证记录', attachments:[
    {attachment_id:'att-root', name:'编号要求.txt', media_type:'text/plain', size:1},
  ]}])

  w.owner_id = 'member-a'
  w.generation++
  w.state = 'working'
  w.progress = '正在核原始记录'
  w.participants = ['member-a']
  w.offered_to = 'member-b'
  w.next = '交给乙'
  f.claims.save(w, 'transfer', 'member-a')
  doc = mustDoc(f.claims, 'lobby', w.work_id)
  assert.equal(doc.owner_id, 'member-a')
  assert.equal(doc.revision, 2)
  assert.equal(doc.progress, '正在核原始记录')
  assert.ok(doc.open_items.some((x: any) => x.kind === 'handoff' && x.detail === 'member-b'))

  // A requirement change made by the user is already an authoritative
  // checklist mutation: no model has to remember to append it.
  assert.equal(append(w.checklist, '最终编号必须写 ZX-7319，旧编号只能作为修改依据', 'user'), true)
  w.state = 'working'
  w.generation++
  f.claims.save(w, 'add_item', operator)
  doc = mustDoc(f.claims, 'lobby', w.work_id)
  assert.equal(doc.revision, 3)
  assert.equal(doc.requirements.at(-1).source, 'user')
  assert.match(doc.requirements.at(-1).text, /ZX-7319/)
  assert.equal(doc.history.at(-1).summary, '最终编号必须写 ZX-7319，旧编号只能作为修改依据')
  assert.equal(doc.decisions.length, 1)
  assert.equal(doc.decisions[0].kind, 'user_requirement')
  assert.equal(doc.decisions[0].text, '最终编号必须写 ZX-7319，旧编号只能作为修改依据')
  assert.equal(doc.decisions[0].previous, '把交付编号改对；交付时附上验证记录')
  assert.deepEqual(doc.decisions[0].previous_requirement_ids, [1, 2])
  const addedUpdatedAt = doc.requirements[2].updated_at
  assert.equal(doc.decisions[0].at, addedUpdatedAt)
  const addedChanges = f.claims.documentRevisions('lobby', w.work_id)[2].changes
  assert.ok(addedChanges.includes('requirement_added:3'))
  assert.equal(addedChanges.some(x => x.startsWith('requirement_changed:')), false, 'untouched requirements are not reported as changed')
  // Claiming/handoff bookkeeping without visible change must not create noise.
  f.claims.save(w, 'nudged', null)
  assert.equal(mustDoc(f.claims, 'lobby', w.work_id).revision, 3)
  assert.equal(f.claims.documentRevisions('lobby', w.work_id).length, 3)

  // Partial delivery is explicit; an unverified mark cannot pass as done.
  assert.equal(markItems(w, { items: [
    { id: 1, mark: 'do', evidence: '编号已在结果第一条写明' },
    { id: 2, mark: 'skip', reason: '最终用户只要求编号，不需要验证记录' },
  ] }), true)
  deliver(w, 'reply-1')
  w.state = 'partial'
  f.claims.save(w, 'done', 'member-a')
  doc = mustDoc(f.claims, 'lobby', w.work_id)
  assert.equal(doc.owner_id, 'member-a')
  assert.equal(doc.requirements[2].source, 'user')
  assert.equal(doc.requirements[2].state, 'pending')
  assert.equal(doc.requirements[2].updated_at, addedUpdatedAt, 'new requirement timestamp survives edits to other requirements')
  assert.ok(doc.requirements[0].updated_at !== doc.requirements[2].updated_at)
  assert.equal(doc.deliverables.status, 'incomplete')
  assert.deepEqual(doc.deliverables.missing, [{ id: 3, reason: 'unmarked' }])
  assert.ok(doc.open_items.some((x: any) => x.requirement_id === 3 && x.kind === 'unmarked'))
  assert.equal(doc.deliverables.summary, '做完了')
  assert.deepEqual(doc.deliverables.artifacts, [])

  // Finish the latest requirement with evidence, deliver, and record an
  // independent review that finds a concrete issue.
  assert.equal(markItems(w, { items: [{ id: 3, mark: 'do', evidence: '结果第一条为 ZX-7319，旧编号列在修改依据' }] }), true)
  deliver(w, 'reply-2')
  w.state = 'done'
  f.claims.save(w, 'done', 'member-a')
  assert.equal(mustDoc(f.claims, 'lobby', w.work_id).deliverables.status, 'submitted')
  assert.deepEqual(mustDoc(f.claims, 'lobby', w.work_id).open_items, [])
  assert.equal(mustDoc(f.claims, 'lobby', w.work_id).deliverables.summary, '交付结果：编号已改为 ZX-7319，依据见修改记录。')
  assert.deepEqual(mustDoc(f.claims, 'lobby', w.work_id).deliverables.artifacts,
    [{attachment_id:'att-result', name:'改好的交付.md', media_type:'text/markdown', size:1}])
  assert.equal(verify(w, { reviews: [1, 2, 3].map(id => ({
    id, status: id === 3 ? 'issue' : 'checked', checks: '核对了对应要求', evidence: '结果第一条与原始记录，逐项比对了编号和出处',
    findings: id === 3 ? '编号已改对，验证记录说明仍缺原始出处' : '这一项的数字和原文对得上',
  })) }, 'reviewer-b'), true)
  f.claims.save(w, 'verify', 'reviewer-b')
  doc = mustDoc(f.claims, 'lobby', w.work_id)
  assert.equal(doc.state, 'working')
  assert.equal(doc.verification.status, 'changes_requested')
  assert.equal(doc.deliverables.status, 'not_submitted')
  assert.equal(doc.deliverables.result_message_id, null)
  assert.equal(doc.deliverables.summary, null)
  assert.deepEqual(doc.deliverables.artifacts, [])
  assert.ok(doc.open_items.some((x: any) => x.kind === 'review_issue'))
  assert.equal(doc.history.at(-1).summary, '编号已改对，验证记录说明仍缺原始出处')

  // Re-delivery and a clean independent check are represented separately
  // from the earlier claimed completion.
  assert.equal(markItems(w, { items: [{ id: 3, mark: 'do', evidence: '结果第二条补了原始记录出处，编号仍为 ZX-7319' }] }), true)
  deliver(w, 'reply-2')
  w.state = 'done'
  assert.equal(verify(w, { reviews: [1, 2, 3].map(id => ({
    id, status: 'checked', checks: '逐项核对最新交付和证据', evidence: '结果第二条及编号原文', findings: '最新编号和证据一致',
  })) }, 'reviewer-b'), true)
  assert.equal(w.state, 'verified')
  f.claims.save(w, 'verify', 'reviewer-b')
  doc = mustDoc(f.claims, 'lobby', w.work_id)
  assert.equal(doc.state, 'verified')
  assert.equal(doc.verification.status, 'verified')
  assert.equal(doc.verification.by_member_id, 'reviewer-b')
  assert.equal(doc.verification.findings, '最新编号和证据一致')
  assert.equal(doc.deliverables.status, 'submitted')
  assert.equal(doc.history.at(-1).action, 'verify')
  assert.equal(doc.history.at(-1).actor, 'reviewer-b')

  // A recorded discussion conclusion is append-only context; reading refreshes
  // it without any member editing the document or passing an active message.
  f.db.exec(`CREATE TABLE talks(space_id TEXT,message_id TEXT,conclusion TEXT)`)
  f.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES ('lobby','talk-final',?,?,?,?,'[]','imported')`).run('reviewer-b', '核对者', '结论：以 ZX-7319 为准，旧编号只作修改依据。', '2026-12-23T00:30:00.000Z')
  f.db.exec("UPDATE messages SET posted=1 WHERE message_id='talk-final'")
  f.db.exec("INSERT INTO talks VALUES ('lobby','root','talk-final')")
  const withConclusion: any = mustDoc(f.claims, 'lobby', w.work_id)
  assert.equal(withConclusion.revision, doc.revision + 1)
  assert.deepEqual(withConclusion.decisions.at(-1), {
    id:'conclusion:talk-final', kind:'discussion_conclusion', at:'2026-12-23T00:30:00.000Z',
    text:'结论：以 ZX-7319 为准，旧编号只作修改依据。', previous:null, previous_requirement_ids:[],
    requirement_id:null, message_id:'talk-final', source_message_id:'root', by:'reviewer-b',
  })
  assert.equal(mustDoc(f.claims, 'lobby', w.work_id).revision, withConclusion.revision, 'unchanged context does not add versions')

  // Reopening the database must not requalify old snapshots or duplicate history.
  const revisions = f.claims.documentRevisions('lobby', w.work_id)
  const before = withConclusion.revision
  const reopened = f.reopen()
  const after: any = mustDoc(reopened, 'lobby', w.work_id)
  assert.equal(after.revision, before)
  assert.equal(after.requirements.at(-1).text, '最终编号必须写 ZX-7319，旧编号只能作为修改依据')
  assert.deepEqual(reopened.documentRevisions('lobby', w.work_id), revisions)
})

test('documents cross visibility boundaries only with the work item, and start in the next member prompt', t => {
  const f = fixture(t)
  const w = f.claims.open('lobby', 'root', 1, '交接测试')
  w.owner_id = 'member-a'
  w.participants = ['member-a']
  w.state = 'working'
  w.progress = '做到第二步'
  w.next = '换乙接着做'
  f.claims.save(w, 'progress', 'member-a')
  const binding = { space_id: 'lobby', member_id: 'member-b' }
  const projected = f.claims.project(binding, 'attempt-b', [{ message_id: 'root', wake: true }])
  assert.equal(projected.work!.length, 1)
  assert.equal(projected.work![0].next, '换乙接着做')
  assert.equal(projected.work![0].progress, '做到第二步')
  assert.equal(projected.work![0].work_id, w.work_id)
  assert.equal((projected.work![0] as any).document, undefined, 'one unified shape, not the old item plus a duplicate document')

  f.access.read = false
  assert.equal(f.claims.document('lobby', w.work_id, 'member-b'), null)
  assert.deepEqual(f.claims.documentRevisions('lobby', w.work_id, 'member-b'), [])
  assert.equal(f.claims.project(binding, 'attempt-c', [{ message_id: 'root', wake: true }]).work, undefined)
  assert.equal((f.claims.docs as any).latest(w.work_id).title, '交接测试', 'permission gate does not erase the record')
})

test('history is bounded in the prompt copy while all revisions remain available', t => {
  const f = fixture(t)
  const w = f.claims.open('lobby', 'root', 1, '长任务')
  w.owner_id = 'member-a'
  w.participants = ['member-a']
  w.state = 'working'
  for (let i = 1; i <= 30; i++) {
    w.progress = '第 ' + i + ' 步'
    w.generation++
    f.claims.save(w, 'progress', 'member-a')
  }
  const d: any = new WorkDocs(f.db).latest(w.work_id)
  assert.equal(d.revision, 31)
  assert.equal(d.history.length, 24)
  assert.equal(d.history_truncated, true)
  assert.equal(d.history.at(-1).progress, '第 30 步')
  assert.equal(new WorkDocs(f.db).revisions(w.work_id).length, 31)
})

test('member projection gives one full shape only to related work and still reaches a verified record when cited', t => {
  const f = fixture(t)
  f.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status)
    VALUES ('lobby','other-root',?,?,?,?,'[]','imported')`).run(operator, '用户', '另一件无关小事', '2026-12-23T00:40:00.000Z')
  f.db.exec("UPDATE messages SET posted=1 WHERE message_id='other-root'")
  const w = f.claims.open('lobby', 'root', 1, '修改交付编号')
  const other = f.claims.open('lobby', 'other-root', 1, '另一件无关小事')
  w.owner_id = 'member-a'; w.participants = ['member-a']; w.state = 'working'; w.progress = '做到第二步'; w.next = '交给核对人'
  f.claims.save(w, 'progress', 'member-a')
  const binding = { space_id: 'lobby', member_id: 'member-b' }
  const projected = f.claims.project(binding, 'attempt-related', [{ message_id: 'root', wake: true }])
  const full: any = projected.work!.find((row: any) => row.work_id === w.work_id)
  const brief: any = projected.work!.find((row: any) => row.work_id === other.work_id)
  assert.equal(full.title, '修改交付编号')
  assert.equal(full.progress, '做到第二步')
  assert.equal(full.next, '交给核对人')
  assert.equal(full.requirements.length, 2)
  assert.ok(full.materials.length >= 1)
  assert.equal('checklist' in full, false)
  assert.equal('sources' in full, false)
  assert.equal('document' in full, false)
  assert.deepEqual(brief, { work_id: other.work_id, title: '另一件无关小事', owner_id: null, state: 'open' })
  assert.equal('requirements' in brief, false)
  assert.equal('progress' in brief, false)

  // Once no current input mentions a verified matter, it is only omitted from
  // the ambient list, never erased. Mentioning its root brings back its summary.
  w.state = 'verified'
  w.result_message_id = 'reply-2'
  w.delivery = { message_id: 'reply-2', version: 1, done: 2, skipped: 0, na: 0, missing: [] }
  f.claims.save(w, 'verify', 'reviewer-b')
  const irrelevant = f.claims.project(binding, 'attempt-other', [{ message_id: 'other-root', wake: true }])
  assert.deepEqual(irrelevant.work!.map((row: any) => row.work_id), [other.work_id])
  assert.equal(mustDoc(f.claims, 'lobby', w.work_id).state, 'verified')
  const cited = f.claims.project(binding, 'attempt-cite', [{ message_id: 'root', wake: true }])
  const verified: any = cited.work!.find((row: any) => row.work_id === w.work_id)
  assert.equal(verified.state, 'verified')
  assert.equal(verified.deliverables.summary, '交付结果：编号已改为 ZX-7319，依据见修改记录。')
  assert.deepEqual(verified.deliverables.artifacts.map((file: any) => file.name), ['改好的交付.md'])
})

test('every memory-bearing reply records numeric counts and a fixed rejection rule without note text', t => {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-memory-report-'))
  const store = openStorage(root)
  t.after(() => { try { store.close() } catch {} rmSync(root, { recursive: true, force: true }) })
  store.db.exec('PRAGMA foreign_keys=OFF')
  store.db.prepare('INSERT OR IGNORE INTO members(member_id,display_name) VALUES (?,?)').run('member-a', '甲')
  store.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status,posted)
    VALUES ('lobby','m-user',?,?,?,?,'[]','imported',1)`).run(operator, '用户', '以后交付说明都写中文', '2026-12-23T00:00:00.000Z')
  const insertDelivery = store.db.prepare(`INSERT INTO deliveries(space_id,message_id,member_id,binding_rev,policy_rev,mode,state,attempt_id,created_ms)
    VALUES ('lobby','m-user','member-a',1,1,'full','finished',?,1)`)
  const ledger = {
    db: store.db,
    canRead: () => true,
    space: () => ({kind:'lobby', state:'active', title:'大厅'}),
  }
  const memory = new Memory(ledger, root)
  memory.mount('member-a')
  const reply = (attempt: string, memories: any[] | undefined, audit?: any) => {
    store.db.exec("DELETE FROM deliveries WHERE space_id='lobby' AND member_id='member-a'")
    insertDelivery.run(attempt)
    store.db.prepare('INSERT INTO work.projections VALUES(?,?)').run(attempt, '{}')
    memory.finish({member_id:'member-a', space_id:'lobby'}, {attempt_id:attempt, space_id:'lobby', member_id:'member-a', inputs:'["m-user"]'},
      {...(memories === undefined ? {} : {memories}), ...(audit ? {memory_audit:audit} : {})})
    return JSON.parse((store.db.prepare("SELECT detail FROM receipts WHERE kind='memory.report' AND subject_id=?").get(attempt) as any).detail)
  }
  assert.deepEqual(reply('accepted', [{message_id:'m-user',scope:'work',text:'以后交付说明都写中文',knowledge:'heard'}]),
    {carried:1, offered:1, checked:1, accepted:1, rejected:0, rules:{}})
  assert.deepEqual(reply('without', undefined, {notes:[],offered:0,rules:{}}),
    {carried:0, offered:0, checked:0, accepted:0, rejected:0, rules:{}})
  const invalid = {message_id:'m-user', scope:'work', text:'password: do-not-store-this-value', knowledge:'heard'}
  const rejected = reply('invalid', [invalid], {notes:[invalid],offered:1,rules:{}})
  assert.deepEqual(rejected, {carried:1, offered:1, checked:1, accepted:0, rejected:1, rules:{invalid_note:1}})
  const raw = (store.db.prepare("SELECT detail FROM receipts WHERE kind='memory.report' AND subject_id='invalid'").get() as any).detail as string
  assert.equal(raw.includes('do-not-store-this-value'), false)
  assert.equal(raw.includes('password'), false)
  // The candidate prefilter reports its own outcome codes before storage.
  const pre = seenNotesAudit(store.db, {attempt_id:'accepted',space_id:'lobby',member_id:'member-a'}, [
    ...Array(4).fill({message_id:'not-delivered',text:'候选'}),
    ...Array(2).fill({message_id:'over-limit',text:'多余'}),
  ])
  assert.equal(pre.offered, 6)
  assert.equal(pre.notes.length, 0)
  assert.deepEqual(pre.rules, {limit:2,message_not_received:4})
})

test('a matter comes in full when it is called by name, in hand, or asked for; otherwise by its title', t => {
  const f = fixture(t)
  const add = f.db.prepare(`INSERT INTO messages(space_id,message_id,author_id,author_name,body,created_at,mentions,status) VALUES ('lobby',?,?,'用户',?,?,'[]','imported')`)
  for (const [id, body, at] of [['two', '写一份读书会安排', '01'], ['three', '整理旧照片目录', '02'], ['say', '随便', '03']]) add.run(id, operator, body, `2026-12-23T01:${at}:00.000Z`)
  f.db.exec("UPDATE messages SET posted=1")
  const [one, two, three] = [['root', '修改交付编号'], ['two', '写一份读书会安排'], ['three', '整理旧照片目录']].map(([id, title]) => f.claims.open('lobby', id, 1, title))
  three.owner_id = 'member-b'; three.participants = ['member-b']; three.state = 'working'
  f.claims.save(three, 'claim', 'member-b')
  const fullFor = (member_id: string, body: string, attempt: string) => (f.claims.project({ space_id: 'lobby', member_id }, attempt, [{ message_id: 'say', author_id: operator, body, wake: 'mention' }]).work ?? [])
    .filter((row: any) => row.requirements).map((row: any) => row.work_id)
  assert.deepEqual(fullFor('member-a', '你来接手读书会安排那件', 'named'), [two.work_id])
  assert.deepEqual(fullFor('member-b', '接着做', 'mine'), [three.work_id])
  assert.deepEqual(fullFor('member-a', '你核对一下', 'unnamed'), [three.work_id], 'the one touched last, and only that')
  const looked: any = f.claims.look({ space_id: 'lobby', member_id: 'member-a' }, one.work_id)
  assert.equal(looked.requirements.length, 2)
  f.access.read = false
  assert.equal(f.claims.look({ space_id: 'lobby', member_id: 'member-a' }, one.work_id), null)
})
