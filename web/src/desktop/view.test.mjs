import test from 'node:test'
import assert from 'node:assert/strict'
import { OWN, TIERS, answerText, askText, attemptView, besideText, buildMemoryShareInput, canReconnect, canWithdrawMessage, coreText, deliveryDetail, deliveryRows, directMemoryQuery, directMemorySyncText, errorText, inboxItems, indexDirectSharedMemories, isShareOverrideRequired, madeBy, memberProblem, memberState, memoryText, nativeText, pausedAttempt, platformHelp, platformState, quotaText, routeText, sessionAskText, sessionGroups, sessionText, sortPlatforms, starterPrompts, timeText, turnedTo } from './view.js'

test('a member turning to another is shown unless the words already name them', () => {
  const name = (id) => ({ a: '甲', b: '乙' })[id]
  assert.equal(turnedTo({ author_id: 'a', body: '请核对', mentioned_member_ids: ['b'] }, 'me', name), '对 乙')
  assert.equal(turnedTo({ author_id: 'a', body: '@乙 请核对', mentioned_member_ids: ['b'] }, 'me', name), '')
  assert.equal(turnedTo({ author_id: 'me', body: '看看', mentioned_member_ids: ['b'] }, 'me', name), '')
  assert.equal(turnedTo({ author_id: 'a', body: '好' }, 'me', name), '')
})

const base = { state: 'running', control: null, amendment_state: null, checkpoint: null }
const a = { member_id: 'a', display_name: '深白', state: 'ready' }
const b = { member_id: 'b', display_name: '青竹', state: 'busy' }
const nameOf = (id) => ({ a: '深白', b: '青竹' })[id]

test('a stop request never reads as stopped', () => {
  const asked = attemptView({ ...base, control: 'stop_now' }, '青竹')
  assert.match(asked.text, /等对方确认/)
  assert.deepEqual(asked.actions, [])
  assert.deepEqual(attemptView({ ...base, control: 'stop_checkpoint' }, '青竹').actions, ['stop_now'], 'finishing can still be cut short')
  assert.match(attemptView({ ...base, state: 'stopped', control: 'stop_checkpoint', checkpoint: { progress: '一半', next: '继续' } }, '青竹').text, /^已停下.*一半.*继续/)
})

test('every outcome without a reply says why, and only the risky ones warn', () => {
  assert.equal(attemptView({ ...base, state: 'replied' }, 'x'), null)
  assert.ok(!attemptView({ ...base, state: 'legitimate_silence' }, 'x').warn)
  for (const state of ['withheld', 'unknown_outcome']) assert.ok(attemptView({ ...base, state }, 'x').warn)
  assert.deepEqual(attemptView({ ...base, state: 'unknown_outcome' }, 'x').actions, ['settle'])
  assert.match(attemptView({ ...base, state: 'withheld', reason: 'answer_too_long' }, 'x').text, /太长/)
  assert.ok(!attemptView({ ...base, state: 'withheld', reason: 'checkpoint_missing', reply_message_id: 'm' }, 'x').warn, 'the reply did arrive')
  assert.match(attemptView({ ...base, state: 'ended_without_reply', reason: 'max_tokens' }, 'x').text, /长度上限/)
  assert.match(attemptView({ ...base, state: 'replied', reason: 'redacted' }, 'x').text, /遮住/)
  assert.match(attemptView({ ...base, amendment_state: 'requested' }, 'x').text, /还没确认收到/)
})

test('the input line explains who reads the message', () => {
  const lobby = { kind: 'lobby', state: 'active' }
  assert.match(routeText(lobby, [a, b], []), /想接话就接/)
  assert.match(routeText(lobby, [a], []), /深白 会看到/)
  assert.match(routeText(lobby, [a, b], [], { quoted: b }), /青竹 会先看到/)
  assert.match(routeText(lobby, [a, b], [a]), /请 深白 看全文，其他成员只收到一行摘要/)
  assert.equal(routeText(lobby, [a, b], [a, b]), '请 深白、青竹 看全文')
  assert.equal(routeText(lobby, [a], [], { away: [b] }), '青竹 现在连不上')
  assert.match(routeText(lobby, [a], [a], { away: [b] }), /深白 看全文。青竹 现在连不上/)
  assert.match(routeText(lobby, [], []), /先留在这里/)
  assert.match(routeText({ kind: 'direct' }, [a], []), /只发给 深白/)
  assert.match(routeText({ kind: 'room', state: 'archived' }, [a], []), /只能看/)
})

const posted = (id, deliveries, mentioned_member_ids = []) => ({ message_id: id, status: 'posted', deliveries, mentioned_member_ids })
const rowsOf = (message, attempts = [], messages = [message], members = [a, b]) => deliveryRows(message, { attempts, messages, members, nameOf })

test('rows under a message follow who it woke, and shared progress shows once on the newest message', () => {
  // The core anchors a batch on its first message; the page shows it on the last.
  const attempts = [{ ...base, attempt_id: 't', message_id: 'm1' }]
  const first = posted('m1', [{ member_id: 'a', mode: 'full', wake: 'mention', state: 'running', attempt_id: 't' }])
  const last = posted('m2', [{ member_id: 'a', mode: 'summary', wake: 'conversation', state: 'running', attempt_id: 't' }, { member_id: 'b', mode: 'summary', wake: null, state: 'queued', attempt_id: null }])
  const later = posted('m3', [{ member_id: 'a', mode: 'summary', wake: null, state: 'included', attempt_id: 't' }])
  const all = [first, last, later]
  assert.match(rowsOf(first, attempts, all)[0].text, /和下面那条一起/)
  assert.equal(rowsOf(last, attempts, all).length, 1)
  assert.ok(rowsOf(last, attempts, all)[0].actions.includes('stop_now'))
  assert.deepEqual(rowsOf(later, attempts, all), [])
})

test('once the user lets a member go on, what was stopped can be taken up again, once', () => {
  const stopped = { ...base, attempt_id: 's', state: 'stopped', checkpoint: { progress: '一半', next: '后半' } }
  const asked = posted('m1', [{ member_id: 'a', mode: 'full', wake: 'mention', attempt_id: 's' }])
  assert.deepEqual(rowsOf(asked, [{ ...stopped, control: 'stop_checkpoint' }])[0].actions, [], 'still paused')
  const [row] = rowsOf(asked, [{ ...stopped, control: null }])
  assert.match(row.text, /上次停在这里.*一半.*后半/)
  assert.deepEqual([row.actions, row.next, row.message_id, row.member_id], [['go_on'], '后半', 'm1', 'a'])
  assert.match(rowsOf(asked, [{ ...stopped, control: null, checkpoint: null }])[0].text, /没有做完/)
  const again = { ...posted('m2', [{ member_id: 'a', mode: 'full', wake: 'mention', attempt_id: null }]), reply_to_message_id: 'm1' }
  const after = rowsOf(asked, [{ ...stopped, control: null }], [asked, again])
  assert.match(after[0].text, /后来接着做了/)
  assert.deepEqual(after[0].actions, [])
})

test('messages read together keep a word each after the turn is over', () => {
  const wake = (id) => posted(id, [{ member_id: 'a', mode: 'summary', wake: 'conversation', attempt_id: 't' }, { member_id: 'b', mode: 'summary', wake: 'conversation', attempt_id: 'u' }])
  const all = [wake('m1'), wake('m2')]
  const texts = (message, one, two) => rowsOf(message, [{ ...base, attempt_id: 't', state: one }, { ...base, attempt_id: 'u', state: two }], all).map((row) => row.text)
  assert.deepEqual(texts(all[0], 'replied', 'legitimate_silence'), ['深白、青竹 看过了'])
  assert.deepEqual(texts(all[1], 'replied', 'legitimate_silence'), ['青竹 看过了，没有接'])
  assert.deepEqual(texts(all[1], 'legitimate_silence', 'legitimate_silence'), ['深白、青竹 看过了，没有接'])
  assert.match(texts(all[0], 'withheld', 'replied')[0], /结果见下面/)
  assert.deepEqual(texts(all[0], 'running', 'submitted'), ['深白、青竹 会和下面那条一起看'])
})

test('a permission request refused unseen is reported once, whatever the attempt came to', () => {
  const at = (state, reason) => rowsOf(posted('m', [{ member_id: 'a', wake: 'mention', attempt_id: 'p' }]), [{ ...base, attempt_id: 'p', state, reason, approval_reason: 'approval_incomplete' }]).map((row) => row.text)
  assert.equal(at('replied', 'approval_incomplete').length, 1)
  assert.match(at('running', 'approval_incomplete')[0], /自动拒绝/)
  assert.match(at('ended_without_reply', 'approval_incomplete')[1], /没有获准/)
  assert.match(at('ended_without_reply', 'max_tokens')[1], /长度上限/)
})

test('the permissions really in force come from the platform, never from the chosen tier', () => {
  const codex = (fields, rest) => nativeText({ platform: 'codex', tier: 'limited', native_permissions: fields, ...rest })
  assert.match(codex({ status: 'verified', applied_tier: 'limited', sandbox: 'read-only' }), /已核对.*只读/)
  assert.match(codex({ status: 'verified', applied_tier: 'full', sandbox: 'danger-full-access' }), /完全放开/)
  assert.match(codex({ status: 'mismatch', applied_tier: null, sandbox: 'danger-full-access' }), /对不上.*完全放开/)
  assert.match(codex({ status: 'verified', applied_tier: 'observe', sandbox: 'read-only' }), /一律不放行/)
  assert.match(codex(null), /还没读到/)
  assert.match(codex(null, { tier_pending: true, state: 'busy' }), /仍按原来的权限/)
  assert.match(codex(null, { tier_pending: true, state: 'loading' }), /核对好才接/)
  assert.match(nativeText({ platform: 'agy', native_permissions: { status: 'reported', mode: 'default', applied_tier: null } }), /传不进 Antigravity.*default/)
  assert.match(nativeText({ platform: 'agy', native_permissions: null }), /没读到/)
  assert.match(nativeText({ platform: 'agy', native_permissions: { status: 'reported', mode: 'default', asks: 'always' } }), /每次.*先来问枢间/)
  assert.match(nativeText({ platform: 'agy', native_permissions: { status: 'reported', mode: 'default', asks: 'outside_folder' } }), /会直接改，不来问/)
  assert.match(memberProblem({ ...a, state: 'unavailable', reason: 'native_permission_mismatch' }), /对不上/)
  const held = rowsOf(posted('m', [{ member_id: 'a', wake: 'mention', attempt_id: 'h' }]), [{ ...base, attempt_id: 'h', reason: 'permission_hook_waiting', approval_reason: 'permission_hook_waiting' }])
  assert.match(held[0].text, /另一个工具/)
  assert.ok(held[1].actions.includes('stop_now'), 'the user can still stop while another tool holds the request')
})

test('waiting, refused and unheard messages each say why', () => {
  const queued = (wake = 'mention') => posted('m', [{ member_id: 'b', mode: 'full', wake, state: 'queued', attempt_id: null }])
  const held = (state) => rowsOf(queued(), [], undefined, [{ ...b, state }])[0]?.text
  assert.match(held('busy'), /排着/)
  assert.match(held('paused'), /恢复后/)
  assert.match(held('unavailable'), /连上后/)
  assert.equal(held('ready'), undefined, 'about to go out: nothing to say')
  assert.match(rowsOf(posted('m', [{ member_id: 'a', wake: null, state: 'queued' }], ['b']))[0].text, /没有转给 青竹/)
  assert.match(rowsOf(posted('m', []))[0].text, /没有能看的成员/)
  assert.ok(rowsOf(posted('m', [{ member_id: 'a', wake: 'mention', state: 'blocked' }]))[0].warn)
  const silent = [{ ...base, state: 'legitimate_silence', attempt_id: 'd' }]
  const by = (wake, mode) => rowsOf(posted('m', [{ member_id: 'b', mode, wake, attempt_id: 'd' }]), silent)
  assert.match(by('duty', 'duty')[0].text, /没有接/)
  assert.match(by('conversation', 'duty')[0].text, /没有接/, 'everyone was busy and this member was picked to look')
  assert.match(by('mention')[0].text, /选择不回复/)
  assert.match(by('conversation')[0].text, /看过了，没有接/, 'a hint that was there must not just disappear')
  assert.deepEqual(deliveryRows({ status: 'native_reply', deliveries: [] }, {}), [])
  assert.match(deliveryDetail({ mode: 'summary', wake: null, state: 'queued' }).step, /还没看到/)
})

test('members, tiers and quota never claim more than was read', () => {
  for (const state of ['loading', 'ready', 'busy', 'paused', 'unknown', 'unavailable', 'new_state']) assert.equal(typeof memberState({ state }), 'string')
  assert.equal(memberProblem(b), '', 'busy members still receive messages')
  assert.match(memberProblem({ state: 'unavailable', reason: 'expired', display_name: 'x' }), /到期/)
  assert.deepEqual(TIERS.map((tier) => tier.id), ['observe', 'limited', 'trusted', 'full'])
  assert.equal(quotaText({ window: 'week', used_percent: null }).value, '没读到')
  assert.equal(quotaText({ window: 'week', used_percent: 41.6 }).value, '已用 42%')
})

test('unsure results are not reported as failures', () => {
  assert.match(errorText('timeout'), /不确定/)
  assert.match(errorText('whatever'), /没有成功/)
  assert.match(coreText({ status: 'stopped', error: 'already_running' }), /另一处/)
  assert.equal(pausedAttempt([{ control: null }, { control: 'stop_now', attempt_id: 'a' }]).attempt_id, 'a')
  assert.equal(timeText('bad'), '')
})

test('a request for permission says who wants what, also for a kind the page does not know', () => {
  assert.deepEqual(askText({ tool: 'edit', title: 'File one.txt' }, '青竹'), { text: '青竹 想修改文件，等你批准', note: '', title: 'one.txt', why: '你不回应就不会执行。' })
  assert.equal(askText({ tool: 'execute', title: 'File x' }, '青竹').title, 'File x')
  assert.match(askText({ tool: 'new_kind', title: 'x' }, '青竹').text, /想做一个操作，等你批准/)
  assert.equal(askText({ tool: 'execute', title: 'x', note: '新建一个文件' }, '青竹').note, '说明：新建一个文件')
})

test('matters waiting for the user are put in words; one broken connection is told once', () => {
  const item = (kind, reason, space_id) => ({ item_id: kind + space_id, kind, reason, space_id, member_id: 'a', attempt_id: null, message_id: 'm', created_at: '2026-12-12T00:00:00Z' })
  const seen = inboxItems([item('approval', 'permission_requested', 's1'), item('problem', 'expired', 's1'), item('problem', 'expired', 's2'), item('problem', 'load_failed', 's2'), item('decision', 'platform_failed', 's1'), item('later', 'x', 's1')], nameOf)
  assert.deepEqual(seen.map((entry) => [entry.kind, entry.actions[0]]), [['approval', 'review'], ['problem', 'member'], ['problem', 'member'], ['decision', 'open']])
  assert.equal(new Set(seen.map((entry) => entry.item_id)).size, 4)
  const asked = { ...item('approval', 'permission_requested', 's1'), attempt_id: 'x' }
  const ask = { ref: 'r', attempt_id: 'x', tool: 'create', title: 'File a.md' }
  assert.deepEqual(inboxItems([asked], nameOf, [ask]).map((entry) => [entry.title, entry.subject]), [['深白 想新建文件，等你批准', 'a.md']])
  assert.equal(inboxItems([asked], nameOf, [ask, { ...ask, ref: 'q' }])[0].subject, '', 'two at once: none is guessed')
  assert.match(seen[1].why, /深白 的接入授权到期/)
  assert.ok(!JSON.stringify(seen.map(({ title, why }) => [title, why])).includes('platform_failed'), 'codes are not shown')
})

test('a list of sessions says what is known and nothing more; the own ones never used wait apart', () => {
  const entry = (key, extra) => ({ key, title: null, cwd: null, origin: 'hub', last_used: null, purpose: null, progress: null, next: null, usage: null, spaces: [], state: 'idle', access: 'granted', ...extra })
  const list = { current: 'b', sessions: [entry('a', { purpose: '整理' }), entry('b', { title: '旧名字' }), entry('c', { origin: 'user', access: 'ask' }), entry('d', { origin: 'user', access: 'granted' })] }
  const groups = sessionGroups(list)
  assert.deepEqual([groups.used, groups.own].map((group) => group.map((item) => item.key)), [['b', 'a', 'd'], ['c']])
  const told = (item) => { const view = sessionText(item, { current: 'b', spaceName: (space) => space.title }); return { ...view, facts: Object.fromEntries(view.facts.filter((row) => row[1])) } }
  assert.deepEqual(told(entry('b', { title: '旧名字' })), { title: '旧名字', state: '正在用', facts: { 用途: '没写过' }, revoke: false })
  assert.deepEqual(told(entry('a', { purpose: '整理', title: '旧名字', progress: '一半', usage: { used: 50, size: 200 }, spaces: [{ title: '甲间' }] })).facts, { 名称: '旧名字', 进度: '做到：一半', 用在: '甲间', 装了: '25%' })
  assert.equal(told(entry('d', { origin: 'user' })).revoke, true)
  assert.equal(told(entry('c', { origin: 'user', access: 'ask' })).revoke, false)
})

test('a session of the user\'s own is asked for once, and a limit is told instead of promised away', () => {
  const ask = { item_id: 'q', request_id: 'q', kind: 'session_access', member_id: 'a', space_id: 's1', platform: 'codex', title: '旧活', reason: '接着做快', can_allow: true }
  const [seen] = inboxItems([ask], nameOf)
  assert.deepEqual([seen.title, seen.subject, seen.actions, seen.ask], ['深白 想用你在 Codex 里的一个会话', '旧活', ['space'], ask])
  assert.match(seen.why, /接着做快.*以后不再问/)
  assert.match(sessionAskText({ ...ask, can_allow: false }, '深白').why, /还不能放行/)
})

test('a memory says who noted it, how they know and where it came from', () => {
  const card = { member_id: 'a', scope: 'work', knowledge: 'heard', authority: 'member', state: 'active' }
  assert.equal(memoryText(card, { nameOf, place: '大厅' }).from, '深白 记的 · 听来的 · 来自 大厅')
  const directUser = memoryText({ ...card, from_direct: true, authority: 'user' }, { nameOf, place: '深白' })
  assert.equal(directUser.from, '深白 记的 · 你改过 · 来自和 深白 的私聊')
  assert.deepEqual(directUser.badges.map((b) => b.text), ['你改过', '来自私聊'])
  assert.match(memoryText({ ...card, state: 'disputed' }, { nameOf }).note, /说法不一样/)
  assert.match(memoryText({ ...card, state: 'outdated' }, { nameOf }).note, /不再拿它当现在的事/)
  assert.match(memoryText({ ...card, private_reason: 'said_private' }, { nameOf }).note, /不外传/)
  assert.equal(directMemorySyncText([{ text: '周五之前要把清单发出去' }]), '已同步 1 条工作要点（“周五之前要把清单发出去”）')
  assert.equal(directMemorySyncText([{ text: 'a' }, { text: 'b' }]), '已同步 2 条工作要点')
  assert.equal(directMemorySyncText([]), '')
  assert.match(routeText({ kind: 'direct' }, [a], [], { privateOnly: true }), /不会记进大家共享的记忆/)
})

test('waiting for a session or for quota is told, whatever else the member does', () => {
  const row = (session_wait, state) => deliveryRows(posted('m', [{ member_id: 'a', wake: 'mention', state: 'queued' }], ['a']), { attempts: [], messages: [], members: [{ ...a, state, session_wait }], nameOf })[0].text
  assert.match(row('busy', 'ready'), /会话还在忙/)
  assert.match(row('quota_exhausted', 'ready'), /额度用完了/)
  assert.match(row(undefined, 'busy'), /正忙/)
})

test('someone named from outside the room is asked in and shown nothing yet', () => {
  assert.match(routeText({ kind: 'room' }, [b], [], { outside: [a] }), /会请 深白 进来/)
  const row = deliveryRows(posted('m', [{ member_id: 'b', wake: 'conversation', state: 'queued' }], ['a']), { attempts: [], messages: [], members: [b], nameOf, outside: ['a'] }).at(-1)
  assert.match(row.text, /已经请 深白 进来/)
  assert.ok(!row.warn)
})

test('connecting, quota and a missing platform each say what is the matter', () => {
  assert.deepEqual([{ connected: true }, { installed: true }, { installed: true, problem: 'unsupported_platform' }, { installed: false, problem: 'not_installed' }].map(platformState), ['已接入', '已安装，还没接入', '还不能接入', '这台电脑上没找到'])
  const fresh = inboxItems([
    { item_id: 'w1', kind: 'problem', reason: 'work_unclaimed', space_id: 'lobby', message_id: 'm', member_id: null },
    { item_id: 'w2', kind: 'problem', reason: 'work_stalled', space_id: 'lobby', message_id: 'm', member_id: 'a' },
    { item_id: 'o1', kind: 'problem', reason: 'no_live_member', space_id: 'lobby', message_id: 'm' },
    { item_id: 'o2', kind: 'problem', reason: 'quota_exhausted', space_id: 'lobby', message_id: 'm' },
  ], nameOf)
  assert.equal(fresh.length, 4)
  assert.ok(fresh.every((entry) => entry.actions[0] === 'open' && !/undefined|null/.test(entry.title + entry.why)))
  const [stopped] = inboxItems([{ item_id: 'team-m', kind: 'problem', reason: 'teamwork_limit', space_id: 'room', message_id: 'm', member_id: 'a' }], nameOf)
  assert.deepEqual([stopped.space_id, stopped.message_id, stopped.actions], ['room', 'm', ['open']])
  const ordered = sortPlatforms([
    { platform: 'missing', installed: false, problem: 'not_installed' },
    { platform: 'unsupported', installed: true, problem: 'unsupported_platform' },
    { platform: 'done', installed: true, connected: true },
    { platform: 'ready', installed: true, connected: false },
  ])
  assert.deepEqual(ordered.map((p) => p.platform), ['ready', 'done', 'missing', 'unsupported'])
  assert.match(platformHelp({ installed: true, problem: 'discovery_failed' }), /再找一遍/)
  assert.match(platformHelp({ installed: false, problem: 'not_installed' }), /装好并登录/)
  assert.equal(platformHelp({ installed: true, connected: true }), '')
  assert.equal(starterPrompts().length, 3)
  const [quota] = inboxItems([{ item_id: 'q', kind: 'problem', reason: 'quota_unavailable', space_id: 'lobby', member_id: 'a' }], nameOf)
  assert.match(quota.title, /读不到 深白 的额度/)
  assert.match(quota.why, /不影响聊天/)
  assert.equal(quotaText({ window: null, used_percent: null, reason: 'timeout' }).label, '用了多少')
  for (const code of ['member_busy', 'roundtrip_failed', 'connection_timeout', 'platform_unavailable', 'binding_conflict']) assert.notEqual(errorText(code), errorText('whatever'))
  const told = { author_id: 'b', status: 'posted', mentioned_member_ids: [], deliveries: [{ member_id: 'a', wake: 'mention', state: 'blocked' }] }
  assert.match(deliveryRows(told, { attempts: [], messages: [], members: [], nameOf, human: 'me' })[0].text, /房间暂停/)
})

test('a disconnected member is not called broken, and who opened a room is told', () => {
  const there = { ...a, state: 'unavailable', reason: 'not_connected' }
  assert.equal(memberState(there), '没有接入')
  assert.match(memberProblem(there), /说过的话都还在/)
  assert.equal(madeBy({ created_by: 'a' }, 'me', nameOf), '深白 开的')
  assert.equal(madeBy({ created_by: 'me' }, 'me', nameOf), '你开的')
})

test('an answer says in full what was decided, and nothing is sent without one', () => {
  const choice = { kind: 'choice', question: '去哪', options: [{ label: '海边', note: '' }, { label: '爬山', note: '' }] }
  assert.equal(answerText(choice, { pick: null, text: ' ' }), '')
  assert.equal(answerText(choice, { pick: OWN, text: '' }), '')
  assert.equal(answerText(choice, { pick: OWN, text: ' 在家 ' }), '在家')
  assert.equal(answerText(choice, { pick: 1, text: '' }), '就按「爬山」来。')
  assert.equal(answerText(choice, { pick: 0, text: '早点走' }), '就按「海边」来。早点走')
  assert.equal(answerText({ kind: 'review', options: [] }, { pick: null, text: '' }), '可以，就这样。')
  assert.equal(answerText({ kind: 'question', options: [] }, { pick: null, text: '' }), '')
  assert.match(besideText({ refused: true, words: '先备份' }), /没同意。先备份/)
  assert.equal(besideText({ refused: false, words: '先备份' }), '先备份')
  const [item] = inboxItems([{ item_id: 'q', kind: 'question', reason: 'choice', question: '去哪', space_id: 's', member_id: 'a', message_id: 'm' }], nameOf)
  assert.deepEqual([item.title, item.why, item.actions], ['深白 要你定一件事', '去哪', ['open']])
})

test('who gets a file is said before sending, and who did not get it afterwards', () => {
  const [a, b] = [{ member_id: 'a', display_name: '深白', image_input: false }, { member_id: 'b', display_name: '乙', image_input: null }]
  const lobby = { kind: 'lobby' }
  assert.match(routeText(lobby, [a, b], [], { files: { images: true } }), /就 @ 谁/)
  assert.match(routeText(lobby, [a, b], [a], { files: { images: true } }), /^深白 现在用的模型看不了图片/)
  assert.match(routeText(lobby, [a, b], [a], { files: { images: false } }), /看全文/)
  assert.doesNotMatch(routeText(lobby, [a, b], [b], { files: { images: true } }), /看不了/)
  assert.match(routeText({ kind: 'direct' }, [a], [], { files: { images: false } }), /只发给/)
  const message = (deliveries) => ({ status: 'posted', message_id: 'm', mentioned_member_ids: [], deliveries: deliveries.map((entry) => ({ wake: 'mention', state: 'included', ...entry })) })
  const told = (deliveries) => deliveryRows(message(deliveries), { attempts: [], messages: [], members: [a, b], nameOf }).map((row) => row.text)
  assert.deepEqual(told([{ member_id: 'a', mode: 'full', attachment_inputs: [{ mode: 'text' }, { mode: 'image' }] }]), [])
  assert.match(told([{ member_id: 'a', mode: 'full', attachment_inputs: [{ mode: 'text' }, { mode: 'omitted', reason: 'image_unsupported' }] }]).join(), /没有全部传给 深白：用的模型看不了图片/)
  assert.match(told([{ member_id: 'a', mode: 'duty', wake: 'open', attachment_inputs: [{ mode: 'omitted', reason: 'summary_only' }] }]).join(), /深白 只知道有附件/)
})

test('a broken connection can be tried again, others cannot', () => {
  for (const reason of ['load_failed', 'connection_lost']) assert.equal(canReconnect({ state: 'unavailable', reason }), true)
  for (const member of [null, { state: 'ready' }, { state: 'unavailable', reason: 'expired' }]) assert.equal(canReconnect(member), false)
})

test('queued messages can be withdrawn only before any member starts processing', () => {
  const mine = { author_id: 'me', status: 'posted', deliveries: [{ member_id: 'b', state: 'queued', attempt_id: null }] }
  assert.equal(canWithdrawMessage(mine, 'me'), true)
  assert.equal(canWithdrawMessage(mine, 'other'), false)
  assert.equal(canWithdrawMessage({ ...mine, deliveries: [{ member_id: 'b', state: 'submitted', attempt_id: 't1' }] }, 'me'), false)
  assert.equal(canWithdrawMessage({ ...mine, deliveries: [{ member_id: 'a', state: 'queued', attempt_id: null }, { member_id: 'b', state: 'running', attempt_id: 't2' }] }, 'me'), false)
  assert.equal(canWithdrawMessage({ ...mine, deliveries: [] }, 'me'), false)
  assert.match(errorText('already_started'), /已经开始处理/)
})

test('directMemorySyncText truncates by Unicode code points without splitting emoji surrogate pairs', () => {
  const line = directMemorySyncText([{ text: '01234567890123456789012🎉后续内容' }])
  assert.equal(line, '已同步 1 条工作要点（“01234567890123456789012🎉…”）')
  assert.equal(directMemorySyncText([{ text: 'a' }, { text: 'b' }]), '已同步 2 条工作要点')
})

test('directMemoryQuery filters old direct-chat work notes by space_id before applying limit', () => {
  const baseMs = Date.parse('2026-12-15T00:00:00Z')
  const synthetic = [
    {
      id: 'm_old_dm',
      scope: 'work',
      state: 'active',
      text: '旧私聊里的工作结论',
      source: { space_id: 'direct_old', message_id: 'msg_dm_1' },
      updated_at: new Date(baseMs - 30 * 86400_000).toISOString(),
    },
    ...Array.from({ length: 120 }, (_, i) => ({
      id: `m_lobby_${i}`,
      scope: 'work',
      state: 'active',
      text: `大厅工作要点 ${i}`,
      source: { space_id: 'lobby', message_id: `msg_lobby_${i}` },
      updated_at: new Date(baseMs - i * 60_000).toISOString(),
    })),
  ]
  const simulateCoreList = ({ scope, state, space_id = '', limit = 100 }) => synthetic
    .filter((item) => item.scope === scope && item.state === state && (!space_id || item.source?.space_id === space_id))
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, limit)

  // Without space_id, the old direct-chat memory falls outside the latest 100 work items.
  const withoutSpace = simulateCoreList({ scope: 'work', state: 'active', limit: 100 })
  assert.equal(indexDirectSharedMemories(withoutSpace, 'direct_old').size, 0)

  // With directMemoryQuery(space_id), core filters by source space first and returns the old direct-chat item.
  const query = directMemoryQuery('direct_old')
  assert.deepEqual(query, { scope: 'work', state: 'active', space_id: 'direct_old', limit: 100 })
  const withSpace = simulateCoreList(query)
  const indexed = indexDirectSharedMemories(withSpace, 'direct_old')
  assert.equal(indexed.size, 1)
  assert.equal(directMemorySyncText(indexed.get('msg_dm_1')), '已同步 1 条工作要点（“旧私聊里的工作结论”）')
})

test('share memory always routes through trusted shareMemory IPC including override:true for private items', () => {
  const normal = buildMemoryShareInput({ id: 'c6', scope: 'social', state: 'active' }, '普通分享句')
  assert.deepEqual(normal, { ipc: 'shareMemory', extra: { action: 'share', text: '普通分享句' } })

  for (const locked of [
    { id: 'c7', scope: 'social', state: 'active', private_reason: 'said_private' },
    { id: 'c8', scope: 'social', state: 'private', private_reason: 'withdrawn' },
    { id: 'c9', scope: 'social', state: 'private' },
  ]) {
    assert.equal(isShareOverrideRequired(locked), true)
    const req = buildMemoryShareInput(locked, '重新确认后共享')
    assert.equal(req.ipc, 'shareMemory')
    assert.deepEqual(req.extra, { action: 'share', text: '重新确认后共享', override: true })
  }
})
