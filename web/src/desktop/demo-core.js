// A complete stand-in for window.desktop.core, kept in memory. Spaces, rooms, paging, reading and the list of matters
// behave as the core does; settings also show the parts of the approved plan the core does not have yet. Everything
// here is invented.
// Only web/desktop-demo.html loads it; it must not be part of the installed application.

// The same id the real core gives the user: the UI goes by it, nothing tells it otherwise.
const HUMAN = 'mem_jia'
const query = new URLSearchParams(location.search)
const isEn = (() => {
  const fromQuery = query.get('lang')
  if (fromQuery === 'en' || fromQuery === 'zh') return fromQuery === 'en'
  try {
    const saved = localStorage.getItem('pivoom.locale')
    if (saved === 'en' || saved === 'zh') return saved === 'en'
  } catch {}
  return !String(navigator.language || 'zh').toLowerCase().startsWith('zh')
})()
const L = (zh, en) => (isEn ? en : zh)
const DOT = (() => { const c = document.createElement('canvas'); c.width = 640; c.height = 400; const g = c.getContext('2d'); g.fillStyle = 'rgb(120 150 140)'; g.fillRect(0, 0, 640, 400); g.fillStyle = 'white'; g.font = '38px sans-serif'; g.textAlign = 'center'; g.fillText(L('示例截图', 'Sample Preview'), 320, 215); return c.toDataURL('image/png').split(',')[1] })()
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString()
const copy = (value) => JSON.parse(JSON.stringify(value))
const ok = (data = {}) => ({ ok: true, status: 200, data: copy(data) })
const fail = (error, field) => ({ ok: false, status: 400, error, ...(field ? { field } : {}) })

const member = (id, name, platform, extra = {}) => ({ member_id: id, display_name: name, default_name: name, platform, state: 'ready', tier: 'limited', binding_rev: 1, policy_rev: 1, binding: { title: L('枢间专用会话', 'Pivoom dedicated session'), exclusive: true, expires_at: ago(-14 * 1440) }, quota: [], ...extra })
const members = [
  member('mem_claude', 'Claude', 'claude', { about: L('想方案、写文字、把大家的结果收成一份', 'Plans, drafts, and pulls everyone’s work into one piece'), quota: [{ window: 'fiveHours', used_percent: 31, observed_at: ago(2) }, { window: 'week', used_percent: 64, observed_at: ago(2) }] }),
  member('mem_gpt', 'GPT', 'codex', { about: L('查资料、算数字、整理表格', 'Researches, checks numbers, and organizes tables'), tier: 'trusted', quota: [{ window: 'fiveHours', used_percent: 12, observed_at: ago(4) }, { window: 'week', used_percent: 20, observed_at: ago(4) }] }),
  member('mem_gemini', 'Gemini', 'agy', { domain: 'desktop',  state: 'busy', binding: { title: L('界面讨论', 'UI review'), exclusive: false, expires_at: ago(-3 * 1440) }, quota: [{ window: 'week', used_percent: null }] }),
  member('mem_deepseek', 'DeepSeek', 'DeepSeek Harness', { state: 'unavailable', reason: 'connection_lost', quota: [{ window: 'month', used_percent: 58, observed_at: ago(40) }] }),
]
// ?limited: a member whose platform allows non-commercial use alone, let in nowhere yet. =away: its conversation is closed.
if (query.has('limited')) members.push(member('mem_workbuddy', 'WorkBuddy', 'workbuddy', { limited: true, ...(query.get('limited') === 'away' ? { state: 'unavailable', reason: 'conversation_away' } : {}) }))
// ?spent: one platform's quota is used up until tomorrow.
if (query.has('spent')) Object.assign(members[1], { session_wait: 'quota_limit', quota_guard: { platform: 'codex', limit: 100, refused: false, stopped: true, unknown: false, override_until: null, windows: [], resets_at: ago(-1440), since: ago(1440) } })
const letIn = new Set()
const everyone = members.map((entry) => entry.member_id)
const space = (id, kind, title, extra = {}) => ({ space_id: id, kind, title, summary: '', visibility: 'all', state: 'active', paused_by: null, pinned: false, quiet: false, member_ids: everyone, created_by: HUMAN, source: null, revision: 1, read: null, ...extra })
const spaces = [
  space('lobby', 'lobby', L('大厅', 'Lobby')),
  space('room_trip', 'room', L('周末去哪玩', 'Weekend Getaway'), { pinned: true, summary: L('挑个地方，把路线和花费列出来', 'Pick a spot and compare routes and costs'), member_ids: ['mem_claude', 'mem_gemini'], created_by: 'mem_claude' }),
  space('room_notes', 'room', L('读书笔记整理', 'Reading Notes'), { summary: L('把散在各处的笔记归成一份', 'Pull scattered notes into one clean list'), member_ids: ['mem_claude', 'mem_gpt'], created_by: 'mem_gpt' }),
  space('room_inner', 'room', L('校对分工', 'Proofreading Split'), { visibility: 'members', quiet: true, member_ids: ['mem_gpt', 'mem_gemini'], created_by: 'mem_gpt' }),
  space('room_old', 'room', L('上个月的清单', 'Last Month’s List'), { state: 'archived', member_ids: ['mem_claude'] }),
  space('direct_claude', 'direct', 'Claude', { member_ids: ['mem_claude'] }),
]
let seq = 100
const next = (prefix) => `${prefix}${++seq}`
const say = (space_id, author_id, body, minutes, extra = {}) => ({ space_id, message_id: next('m'), author_id, author_name: members.find((entry) => entry.member_id === author_id)?.display_name || L('我', 'Me'), body, created_at: ago(minutes), reply_to_message_id: null, mentioned_member_ids: [], deliveries: [], status: author_id === HUMAN ? 'posted' : 'native_reply', ...extra })
const asking = (kind, question, options = [], recommended = null) => ({ ask: { kind, question, options: options.map(([label, note = '']) => ({ label, note })), recommended, state: 'open', answer_message_id: null } })
const messages = [
  say('lobby', HUMAN, L('周末想出去走走，别太远，两天来回。有什么主意？', 'Looking for a quick weekend trip—nothing too far, two days round trip. Any ideas?'), 38, { deliveries: [{ member_id: 'mem_claude', mode: 'summary', wake: 'conversation', state: 'replied', attempt_id: 'x1' }, { member_id: 'mem_gpt', mode: 'summary', wake: 'conversation', state: 'legitimate_silence', attempt_id: 'x0' }, { member_id: 'mem_gemini', mode: 'summary', wake: null, state: 'included', attempt_id: null }] }),
  say('lobby', 'mem_claude', L('可以看看山里的小镇，车程两小时以内的有三处。我开了个房间「周末去哪玩」，路线和花费放那里比。', 'We could look at small mountain towns—there are three within a two-hour drive. I opened a room called "Weekend Getaway" to compare routes and costs.'), 36, { session_move: { kind: 'opened', title: L('周末出行', 'Weekend trip'), domain: 'cli', source: 'self', reason: L('和手上的事不相干，另开一条', 'Unrelated to current work, opened a separate thread') } }),
  say('lobby', 'mem_gemini', L('我补一句：周日下午有雨，行程最好把户外的排在周六。', 'One quick note: rain is forecast for Sunday afternoon, so it’s best to keep outdoor plans on Saturday.'), 35, { session_move: { kind: 'blocked', title: L('大厅里的日常', 'Daily lobby chat'), wanted_title: L('旧行程', 'Old itinerary'), domain: 'cli', reason: 'other_folder' } }),
  say('room_trip', 'mem_claude', L('三处都列好了，住一晚的花费差不多，差别主要在路上的时间。', 'All three options are laid out. Overnight costs are roughly the same—the main difference is drive time.'), 30, { ...asking('choice', L('去哪一处？', 'Which spot should we pick?'), [[L('溪口镇', 'Creekside Town'), L('最近，一小时二十分，周六人多', 'Closest at 1h 20m, busy on Saturday')], [L('云上村', 'Cloudridge Village'), L('风景最好，山路要开两小时', 'Best views, two-hour mountain drive')], [L('老码头', 'Old Harbor'), L('吃的多，住宿贵一点', 'Great food, slightly pricier stays')]], 0), collaboration: { author_id: 'mem_claude', contributors: [{ member_id: 'mem_gemini', role: 'assist' }], verification: { state: 'verified', by_member_id: 'mem_gemini', checked_count: 3, fixed_count: 1 } } }),
  say('room_trip', HUMAN, L('@Gemini 把每处适合拍照的地方也标一下', '@Gemini Mark the best photo spots for each place too'), 4, { mentioned_member_ids: ['mem_gemini'], deliveries: [{ member_id: 'mem_gemini', mode: 'full', wake: 'mention', state: 'running', attempt_id: 'x2' }, { member_id: 'mem_claude', mode: 'summary', wake: null, state: 'queued', attempt_id: null }] }),
  say('room_notes', 'mem_gpt', L('重复的笔记有十一条，我先按主题并成四组，原来的都留着。', 'Found 11 duplicate notes. I merged them into four topic groups and kept all the originals.'), 22, { ...asking('review', L('四组这样分行不行？', 'Do these four groups look right?')), collaboration: { author_id: 'mem_gpt', solo: true, verification: { state: 'claimed' } } }),
  say('room_inner', 'mem_gpt', L('前半份我来校，后半份你来。', 'I’ll proofread the first half; you take the second half.'), 50, { mentioned_member_ids: ['mem_gemini'], deliveries: [{ member_id: 'mem_gemini', mode: 'full', wake: 'mention', state: 'replied', attempt_id: 'x4' }] }),
  say('room_inner', 'mem_gemini', L('后半份校完，第七条的数字和前面对不上，已经标出来了。', 'Second half done. Item 7 has a number mismatch with the first half—flagged it.'), 46, { mentioned_member_ids: ['mem_gpt'], deliveries: [{ member_id: 'mem_gpt', mode: 'full', wake: 'mention', state: 'replied', attempt_id: 'x5' }] }),
  say('direct_claude', 'mem_claude', L('你昨天说的那本书我看完目录了，想聊的时候叫我。', 'I went through the table of contents for the book you mentioned yesterday—ping me whenever you want to talk about it.'), 90, asking('question', L('那本书你打算读到哪一章为止？', 'Which chapter are you planning to read up to?'))),
  say('direct_claude', HUMAN, L('对了，周五之前要把清单发出去。礼物还没定，先别让其他人知道。', 'Also, we need to send the list out before Friday. The gift isn’t decided yet—keep it quiet from the others for now.'), 89, { deliveries: [{ member_id: 'mem_claude', mode: 'full', wake: 'direct', state: 'replied', attempt_id: null }] }),
]
spaces[1].source = { space_id: 'lobby', message_id: messages[0].message_id }
for (const entry of spaces.slice(0, 2)) entry.read = messages.findLast((message) => message.space_id === entry.space_id).message_id
// What the core works out for every space: how far it has been read and what came after.
function describe({ read, ...entry }) {
  const here = messages.filter((message) => message.space_id === entry.space_id)
  const fresh = here.slice(here.findIndex((message) => message.message_id === read) + 1).filter((message) => message.author_id !== HUMAN)
  const room = entry.kind === 'room'
  return { ...entry, read_message_id: read, first_unread_message_id: fresh[0]?.message_id ?? null, unread: room ? 0 : fresh.length, activity: room && fresh.length > 0 && settings.notify.rooms !== 'none' }
}
const attempt = (id, message_id, member_id, state) => ({ attempt_id: id, message_id, member_id, state, reason: null, control: null, amendment_state: null, checkpoint: null, reply_message_id: null, created_at: new Date().toISOString() })
const attempts = [attempt('x1', messages[0].message_id, 'mem_claude', 'replied'), attempt('x0', messages[0].message_id, 'mem_gpt', 'legitimate_silence'), attempt('x2', messages[4].message_id, 'mem_gemini', 'running')]
// What members say and do while at work, as the core keeps it: one list per turn.
const processes = new Map()
// What a member did in its own window.
const ownTurns = []
// Comes down in a few seconds here; ?translator shows it as already there.
const translating = { since: query.has('translator') ? 1 : null }
const translatorNow = () => { const far = translating.since ? Math.min(1, (Date.now() - translating.since) / 5000) : 0; return { ready: far === 1, bytes: 1_163_776_696, got: translating.since && far < 1 ? far * 1_163_776_696 : null } }
let processSeq = 0
function did(attempt_id, type, fields, at = Date.now()) {
  const rows = processes.get(attempt_id) ?? []
  processes.set(attempt_id, rows)
  const own = find([...attempts, ...ownTurns], 'attempt_id', attempt_id)
  const origin = { space_id: own.space_id ?? find(messages, 'message_id', own.message_id).space_id, member_id: own.member_id, attempt_id, source_message_id: own.message_id ?? null }
  const time = new Date(at).toISOString()
  const row = { ...origin, type, event_id: 'e' + (++processSeq), seq: rows.length + 1, created_at: time, ...(type === 'speech' ? { message_id: 's' + processSeq, phase: 'complete' } : { step_id: 'p' + processSeq, kind: 'read', status: 'completed', started_at: time, ended_at: time }), ...fields }
  rows.push(row)
  return row
}
const ENDED = { replied: 'completed', legitimate_silence: 'completed', stopped: 'cancelled', settled: 'cancelled', withheld: 'failed', ended_without_reply: 'failed' }
function processOf(own) {
  const entries = processes.get(own.attempt_id) ?? []
  const active = ['submitted', 'running'].includes(own.state)
  const steps = entries.filter((entry) => entry.type === 'activity')
  const open = active ? steps.findLast((entry) => !entry.ended_at) : null
  const last = entries.reduce((at, entry) => { const time = entry.ended_at || entry.created_at; return at && at > time ? at : time }, null)
  const space_id = own.space_id ?? find(messages, 'message_id', own.message_id).space_id
  return { summary: { space_id, member_id: own.member_id, attempt_id: own.attempt_id, source_message_id: own.message_id ?? null, state: active ? (open?.status === 'waiting' ? 'waiting' : 'running') : ENDED[own.state] ?? 'unknown', started_at: own.created_at, last_activity_at: last, ended_at: active ? null : last, resumed: false, speeches: entries.filter((entry) => entry.type === 'speech').length, steps: steps.length, failed: steps.filter((entry) => entry.status === 'failed').length, now: active ? open ?? entries.at(-1) ?? null : null, reply_message_id: own.reply_message_id }, entries }
}
let inbox = [
  { item_id: 'i1', kind: 'approval', reason: 'permission_requested', space_id: 'room_notes', member_id: 'mem_gpt', attempt_id: null, message_id: null, created_at: ago(3) },
  { item_id: 'i2', kind: 'problem', reason: 'connection_lost', space_id: 'lobby', member_id: 'mem_deepseek', attempt_id: null, message_id: null, created_at: ago(12) },
]
// What each member's sessions are for. The first is the one in use.
const session = (key, extra) => ({ key, title: null, cwd: L('D:\\示例\\工作文件夹', 'D:\\Sample\\Workspace'), origin: 'hub', created_at: ago(9000), last_used: ago(60), purpose: null, progress: null, next: null, usage: null, usage_at: null, spaces: [], state: 'idle', reason: null, access: 'granted', revision: 1, domain: 'cli', occupied: false, assigned: false, ...extra })
// What the user set per (room, member), as the core keeps it.
const assigned = {}
let customs = []
const CUSTOM_DEFS = [
  { key: 'memberNew', defaultValue: 'allow', options: ['allow', 'forbid'], layers: ['member', 'room'], risky: [] },
  { key: 'sessionKinds', defaultValue: 'both', options: ['both', 'cli', 'desktop'], layers: ['platform', 'member'], risky: [] },
  { key: 'userSessionAsk', defaultValue: 'first', options: ['first', 'always', 'never'], layers: ['global', 'member'], risky: ['never'] },
  { key: 'newSessionTitleTemplate', defaultValue: L('枢间 · {room}／{purpose}', 'Pivoom · {room} / {purpose}'), layers: ['global'], risky: [] },
  { key: 'newDesktopPermission', defaultValue: 'set', options: ['set', 'leave'], layers: ['global', 'member'], risky: [] },
  { key: 'permissionDrift', defaultValue: 'notify', options: ['notify', 'silent', 'restore'], layers: ['global'], risky: ['restore'] },
]
const pinOf = (space_id, member_id) => assigned[space_id + ' ' + member_id] ?? null
const at = (id) => ({ space_id: id, title: spaces.find((entry) => entry.space_id === id).title })
const sessionsOf = {
  mem_gpt: { recommended: 's2', reason: L('笔记的分组做到一半，接着这个最省事', 'Note grouping is halfway done—continuing here saves time'), sessions: [
    session('s1', { purpose: L('整理读书笔记', 'Organize reading notes'), progress: L('重复的挑出来了，分成四组', 'Duplicates separated into four groups'), next: L('等你看过分组', 'Waiting for your review'), usage: { used: 96000, size: 258000 }, spaces: [at('lobby'), at('room_notes')], last_used: ago(22) }),
    session('s2', { purpose: L('校对稿子的前半份', 'Proofread first half of draft'), progress: L('校到第三章', 'Through chapter 3'), next: L('第四章', 'Chapter 4'), usage: { used: 214000, size: 258000 }, spaces: [at('room_inner')], last_used: ago(50) }),
    session('s3', { title: L('搬家清单', 'Moving checklist'), cwd: L('D:\\示例\\家里', 'D:\\Sample\\Home'), origin: 'user', last_used: ago(2 * 1440) , spaces: [at('lobby')] }),
    session('s4', { title: L('给照片改名的小工具', 'Photo rename script'), cwd: L('D:\\示例\\照片', 'D:\\Sample\\Photos'), origin: 'user', access: 'ask', last_used: ago(3 * 1440), reason: 'approval_required' }),
    session('s5', { title: L('学做面包', 'Bread baking notes'), cwd: L('D:\\示例\\家里', 'D:\\Sample\\Home'), origin: 'user', access: 'ask', last_used: ago(8 * 1440), reason: 'approval_required' }),
  ] },
  mem_gemini: { reason: L('界面的事在桌面里那个对话聊过，接着聊', 'UI details were already discussed in that desktop thread'), sessions: [
    session('d1', { domain: 'desktop', context: { status: 'reported', used: 129000, size: 258000 }, title: L('界面讨论', 'UI review'), purpose: L('配色和图标', 'Colors and icons'), progress: L('图标改到第二版', 'Icons updated to v2'), origin: 'user', spaces: [at('room_trip')], last_used: ago(8) }),
    session('d2', { domain: 'desktop', title: L('周报', 'Weekly report'), origin: 'user', access: 'ask', last_used: ago(1440), reason: 'approval_required' }),
    session('g2', { purpose: L('旧行程', 'Old itinerary'), cwd: L('D:\\示例\\家里', 'D:\\Sample\\Home'), last_used: ago(2 * 1440), reason: 'other_folder' }),
    session('g3', { purpose: L('整理照片', 'Sort photos'), last_used: ago(200), reason: 'occupied' }),
    session('g1', { purpose: L('大厅里的日常', 'Daily lobby chat'), spaces: [at('lobby')], last_used: ago(90) }),
  ] },
}
// Conversations open in the desktop program; one is Gemini's, its permission changed by the user in the program.
const talks = [
  { conversationRef: 'c-ui', title: L('界面讨论', 'UI review'), state: 'idle', createdAt: ago(3000), lastUsedAt: ago(8), workspace: null, stepCount: 40, memberId: 'mem_gemini', status: { state: 'changed_by_user', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: null, expectedLabel: 'Request Review', actualLabel: null, platformLooser: null, warning: L('这个对话的权限档位已被修改；原生已移除该对话的预设字段，实际生效档位无法从摘要确认。', 'Permissions for this conversation were modified; the native preset field was removed, so the effective level cannot be confirmed from the summary.') } },
  { conversationRef: 'c-week', title: L('周报', 'Weekly report'), state: 'idle', createdAt: ago(9000), lastUsedAt: ago(1440), workspace: null, stepCount: 12, memberId: null, status: null },
  { conversationRef: 'c-none', title: null, state: 'busy', createdAt: ago(60), lastUsedAt: ago(2), workspace: null, stepCount: 3, memberId: null, status: null },
]
const memory = (id, member_id, text, extra) => ({ id, member_id, scope: 'work', text, revision: 1, state: 'active', knowledge: 'heard', authority: 'member', created_at: ago(300), updated_at: ago(300), ...extra })
let memories = [
  memory('c1', 'mem_gemini', L('周日下午有雨，户外的行程排在周六', 'Rain expected Sunday afternoon; keep outdoor activities on Saturday'), { source: { space_id: 'lobby', message_id: messages[2].message_id }, updated_at: ago(34) }),
  memory('c2', 'mem_claude', L('备选的三处都在两小时车程以内，住一晚花费差不多', 'All three trip options are within a two-hour drive with similar overnight costs'), { knowledge: 'witnessed', source: { space_id: 'room_trip', message_id: messages[3].message_id }, updated_at: ago(30) }),
  memory('c3', 'mem_gpt', L('读书笔记按主题分四组，原来的都留着', 'Reading notes are grouped into four topics with originals kept'), { knowledge: 'witnessed', revision: 2, authority: 'user', versions: [L('读书笔记按时间分组', 'Reading notes grouped by date')], updated_at: ago(20) }),
  memory('c4', 'mem_claude', L('周五之前要把清单发出去', 'Send the list out before Friday'), { from_direct: true, source: { space_id: 'direct_claude', message_id: messages[8].message_id }, updated_at: ago(89) }),
  memory('c5', 'mem_gpt', L('稿子后半份由 GPT 校', 'GPT proofreads the second half of the draft'), { state: 'disputed', knowledge: 'inferred', updated_at: ago(45) }),
  memory('c6', 'mem_claude', L('聊到那本书时特别有兴致，想找机会接着聊', 'Enjoyed discussing that book and wants to continue later'), { scope: 'social', knowledge: 'witnessed', from_direct: true, source: { space_id: 'direct_claude', message_id: messages[7].message_id }, updated_at: ago(88) }),
  memory('c7', 'mem_claude', L('礼物还没定，先别让其他人知道', 'Gift is not decided yet; keep private from others'), { scope: 'social', private_reason: 'said_private', from_direct: true, source: { space_id: 'direct_claude', message_id: messages[8].message_id }, updated_at: ago(87) }),
]
let memorySettings = { share_direct: true, revision: 1 }
let desktopLink = { enabled: false, status: 'off', reason: null, revision: 1 }
const workbench = () => ({
  since: ago(10 * 60),
  generated_at: ago(0),
  digest: [
    { event_id: 'ev1', kind: 'blocked', title: L('周末出游三处备选已排完，等你拍板去哪一处', 'Three weekend trip options are ready—waiting for your pick'), detail: L('溪口镇最近但周六人多，云上村风景最好；周日下午有雨，户外已挪到周六', 'Creekside Town is closest; Cloudridge has the best views. Rain Sunday afternoon—outdoor stops moved to Saturday'), member_id: 'mem_claude', space_id: 'room_trip', message_id: messages[3].message_id, created_at: ago(30), window: 'overnight' },
    { event_id: 'ev2', kind: 'claimed', title: L('读书笔记重复项已并成四组，等待你过目并核验', 'Duplicate reading notes merged into four groups—ready for review'), detail: L('原文都留着，另有一项新建文件操作正在等你批准', 'Originals are preserved; one new-file action is waiting for your approval'), member_id: 'mem_gpt', space_id: 'room_notes', message_id: messages[5].message_id, created_at: ago(22), window: 'overnight' },
    { event_id: 'ev3', kind: 'member_problem', title: L('DeepSeek 连接断开，暂未接收新消息', 'DeepSeek disconnected and is not receiving new messages'), detail: L('其余成员照常运行，可点击下方「再连一次」恢复', 'Other members keep running normally; click Reconnect to restore'), member_id: 'mem_deepseek', space_id: 'lobby', message_id: null, created_at: ago(12), window: 'overnight' },
    { event_id: 'ev4', kind: 'verified', title: L('稿子校对分工已核对边界', 'Proofreading split verified'), detail: L('GPT 负责前半份，Gemini 负责后半份，已完成交叉核对', 'GPT covered the first half and Gemini the second; cross-check complete'), member_id: 'mem_gemini', space_id: 'room_inner', message_id: messages[6].message_id, created_at: ago(50), window: 'day' },
    { event_id: 'ev5', kind: 'room_opened', title: L('从大厅讨论新开了房间「周末去哪玩」', 'Opened room "Weekend Getaway" from Lobby'), detail: L('把路线与花费单独放在房间里比，大厅保持清爽', 'Comparing routes and costs in a dedicated room to keep Lobby clean'), member_id: 'mem_claude', space_id: 'room_trip', message_id: messages[0].message_id, created_at: ago(36), window: 'day' },
  ],
  works: works.filter((item) => item.state !== 'closed').map((item) => ({ ...copy(item), folder: folderOf(item.title), folder_spare: item.state === 'verified', held: !item.step && isHeld(item) })),
  ended: works.filter((item) => item.state === 'closed').map(copy),
  running: [],
})
// One matter as the real core shows it.
const item = (id, text, mark = null, evidence = null, review = null) => ({ id, source: 'original', text, mark, evidence, ...(review ? { review } : {}) })
const work = (work_id, title, space_id, asked, fields) => ({
  work_id, title, space_id, message_id: messages[asked].message_id, part: 1, generation: 1, state: 'active', owner_id: null, participants: [], created_at: messages[asked].created_at, updated_at: ago(4),
  origin: { space_id, message_id: messages[asked].message_id }, source: { space_id, message_id: messages[asked].message_id }, version: 'v1', progress: null, next_step: null, blocker: null, takeover: false, offered_to: null, live: [], result: null, checklist: { version: 1, items: [] }, costs: [], verification: { state: 'pending', by_member_id: null, summary: null }, ...fields,
})
const handed = (at, artifacts = []) => ({ result_message_id: messages[at].message_id, result: { message_id: messages[at].message_id, summary: messages[at].body, artifacts } })
const sheet = { attachment_id: 'att_demo', name: L('分组对照.csv', 'note-groups.csv'), media_type: 'text/csv', size: 1480 }
const step = (n, title, owner_id, after, fields) => work('w_book' + n, title, 'lobby', 0, { owner_id, state: 'planned', updated_at: ago(6), step: { project_id: 'w_book', n, after, check: true }, checklist: { version: 1, items: [item(1, title)] }, ...fields })
const ran = (state, minutes, extra = {}) => ({ state, due_at: ago(minutes), sent_at: null, late: false, message_id: null, reason: null, settled: false, ...extra })
const timer = (id, fields, extra = {}) => ({ schedule_id: id, generation: 1, mode: 'daily', days: null, at: null, enabled: true, completed: false, next_run_at: ago(-600), last_run_at: null,
  last_result: null, last_error: null, last_message_id: null, last: null, made_by: null, written_by: null, stopped_by_user: false, ...fields, ...extra })
const schedules = [
  timer('timer_quiz', { title: L('每日小测', 'Daily quiz'), body: L('出三道题：一道问原理，一道问怎么选，一道换个场合再问。先看我上次怎么答的。', 'Ask three questions: one on concepts, one on trade-offs, and one in a new scenario. Check my last answers first.'), space_id: 'room_trip', member_ids: ['mem_claude', 'mem_gpt'], timezone: isEn ? 'America/New_York' : 'Asia/Shanghai', local_time: '20:30' },
    { last_result: 'delivered', last: ran('sent', 700, { sent_at: ago(700) }), made_by: 'mem_claude', written_by: 'mem_claude' }),
  timer('timer_week', { title: L('周五收尾', 'Friday wrap-up'), body: L('把这周没做完的事列出来，说清卡在哪里。', 'List unfinished tasks from this week and call out any blockers.'), space_id: 'lobby', member_ids: ['mem_gemini'], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, local_time: '18:00' },
    { days: [5], enabled: false, next_run_at: null, last_result: 'failed', last: ran('failed', 4000, { reason: 'space_archived' }) }),
  timer('timer_news', { title: L('早上的天气', 'Morning weather'), body: L('查今天的天气，要带伞就说一声。', 'Check today’s forecast and let me know if I need an umbrella.'), space_id: 'lobby', member_ids: ['mem_gpt'], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, local_time: '07:30' },
    { days: [1, 2, 3, 4, 5], last_result: 'unsure', last: ran('unsure', 120) }),
  timer('timer_once', { title: L('提醒寄快递', 'Return parcel reminder'), body: L('提醒我把退货寄出去。', 'Remind me to ship the return package.'), space_id: 'lobby', member_ids: ['mem_gpt'], timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, local_time: null },
    { mode: 'once', at: ago(-1500), next_run_at: ago(-1500), made_by: 'mem_gpt', written_by: null }),
]
const works = [
  work('w_book', L('办一次周末读书会', 'Host a weekend book club'), 'lobby', 0, { owner_id: 'mem_claude', plan: { state: 'active' }, updated_at: ago(6), checklist: { version: 1, items: [item(1, L('办一次周末读书会', 'Host a weekend book club'))] } }),
  step(1, L('查三处能坐十个人的场地', 'Find 3 venues that seat 10 people'), 'mem_gemini', [], { state: 'verified', ...handed(1), step: { project_id: 'w_book', n: 1, after: [], check: true } }),
  step(2, L('定日期，写通知', 'Pick a date and draft the invite'), 'mem_gpt', [1], { state: 'blocked', stuck: 'quota', blocker: { reason: 'work.stuck.quota' } }),
  step(3, L('把通知发到群里', 'Post the invite to the group'), 'mem_claude', [2], { step: { project_id: 'w_book', n: 3, after: [2], check: false, external: true } }),
  step(4, L('整理报名名单', 'Compile the RSVP list'), 'mem_gemini', [2, 3, 5], {}),
  step(5, L('交场地押金', 'Pay the venue deposit'), 'mem_deepseek', [1], { state: 'blocked', next_step: L('等你把押金付给老图书馆', 'Waiting for you to pay the deposit to Old Library'), blocker: { reason: L('等你把押金付给老图书馆', 'Waiting for you to pay the deposit to Old Library') } }),
  work('w_photo', L('每处适合拍照的地方标出来', 'Mark the best photo spots for each place'), 'room_trip', 4, { owner_id: 'mem_gemini', live: [{ attempt_id: 'x2', member_id: 'mem_gemini' }], participants: [{ member_id: 'mem_claude', role: 'assist' }], next_step: L('标完老码头，再补一份下雨时的备选', 'Finish Old Harbor, then add rainy-day backups'), checklist: { version: 1, items: [item(1, L('每处至少两个机位', 'At least 2 viewpoints per spot'), 'do', L('溪口镇、云上村已标', 'Creekside Town & Cloudridge marked')), item(2, L('注明几点光线最好', 'Note the best lighting hours'))] } }),
  work('w_trip', L('周末两天出游的路线和花费', 'Weekend trip routes and budget'), 'lobby', 0, { owner_id: 'mem_claude', updated_at: ago(30), next_step: L('等定下去哪一处，再排两天的时间', 'Once you pick a destination, build the two-day schedule'), checklist: { version: 1, items: [item(1, L('两小时车程以内', 'Within a 2-hour drive'), 'do', L('三处都在两小时内', 'All 3 options are under 2 hours')), item(2, L('两天来回的花费', 'Two-day round-trip budget')), item(3, L('避开周日下午的雨', 'Avoid Sunday afternoon rain'), 'do', L('户外排在周六', 'Outdoor stops placed on Saturday'))] } }),
  work('w_count', L('把上周的开支对一遍', 'Reconcile last week’s expenses'), 'lobby', 0, { owner_id: 'mem_deepseek', state: 'blocked', takeover: true, updated_at: ago(12), blocker: { reason: 'work.owner_unavailable' } }),
  work('w_notes', L('读书笔记去重，按主题分组', 'Deduplicate reading notes by topic'), 'room_notes', 5, { owner_id: 'mem_gpt', state: 'claimed', check_candidates: ['mem_claude', 'mem_gemini'], updated_at: ago(22), next_step: L('分组看过以后，再新建「读书笔记.md」', 'After you check the groups, create "reading-notes.md"'), ...handed(5, [sheet]), checklist: { version: 1, items: [item(1, L('原来的句子一条不丢', 'Keep every original note'), 'do', L('十一条都在对照表里', 'All 11 entries are in the mapping sheet')), item(2, L('按主题分组', 'Group by topic'), 'do', L('分成四组', 'Grouped into 4 topics'))] }, delivery: { done: 2, skipped: 0, na: 0, missing: [] }, verification: { state: 'claimed', by_member_id: null, summary: null } }),
  work('w_bill', L('把两份水电账单合成一张表', 'Merge two utility bills into one sheet'), 'lobby', 0, { owner_id: 'mem_gpt', check_stuck: 'rounds', updated_at: ago(18), checklist: { version: 1, items: [{ ...item(1, L('两份账单的合计要对得上', 'Combined totals must match both bills'), 'do', L('合计在表的最后一行', 'Total is on the bottom row')), review: { status: 'issue', findings: L('三月少算了一笔', 'One March charge was missed') } }] } }),
  work('w_proof', L('长稿前后两半的校对', 'Proofread both halves of the long draft'), 'room_inner', 6, { owner_id: 'mem_gemini', state: 'verified', updated_at: ago(46), participants: [{ member_id: 'mem_gpt', role: 'reviewer' }], ...handed(7), verification: { state: 'verified', by_member_id: 'mem_gpt', summary: L('第七条的数字改对了', 'Item 7 figure fixed and verified') } }),
]
// Goals, to-dos and ideas, as the real core shows them.
const kept = (kind, item_id, text, state, fields = {}) => ({ item_id, kind, text, state, space_id: 'lobby', message_id: null, by: null, created_at: ago(300), updated_at: ago(300), generation: 1, ...(kind === 'idea' ? { notes: [], talks: [], todo_id: null } : { done: [] }), ...(kind === 'todo' ? { goal_id: null, owner_id: null, external: false, rank: 0, idea_id: null, work_id: null } : {}), ...(kind === 'goal' ? { lead_id: null, parent_id: null, auto: false } : {}), ...fields })
let board = [
  kept('goal', 'g_read', L('每个月办成一次读书会', 'Host a monthly book club'), 'active', { lead_id: 'mem_claude', auto: true, done: [L('每次至少来八个人', 'At least 8 attendees each time'), L('花费不超过三百', 'Keep budget under $50')] }),
  kept('goal', 'g_people', L('让更多人知道有这个会', 'Spread the word about the club'), 'active', { parent_id: 'g_read', lead_id: 'mem_gpt' }),
  kept('goal', 'g_list', L('攒一份大家都想读的书单', 'Build a shared reading wishlist'), 'proposed', { by: 'mem_claude', message_id: messages[2].message_id }),
  kept('goal', 'g_move', L('搬家', 'Apartment move'), 'active', { shelved: { at: ago(200), by: null, reason: L('等房子定下来', 'Waiting until the lease is signed') } }),
  kept('todo', 't_poster', L('画一张读书会的海报', 'Design a book club poster'), 'waiting', { goal_id: 'g_people', done: [L('写明时间地点', 'Include date and venue'), L('手机上也看得清', 'Readable on mobile')], rank: 1 }),
  kept('todo', 't_print', L('把海报印二十张', 'Print 20 copies of the poster'), 'waiting', { goal_id: 'g_people', owner_id: 'mem_gpt', external: true, rank: 2 }),
  kept('todo', 't_tea', L('算一下茶点要多少钱', 'Estimate refreshment costs'), 'proposed', { by: 'mem_gemini', goal_id: 'g_read', space_id: 'room_trip', rank: 3 }),
  kept('todo', 't_box', L('数一数要多少个纸箱', 'Count how many moving boxes we need'), 'waiting', { goal_id: 'g_move', rank: 4 }),
  kept('idea', 'i_swap', L('读书会可以加一个换书的环节，带一本换一本', 'Add a book-swap corner—bring one, take one'), 'new', { message_id: messages[0].message_id, notes: [{ by: 'mem_gemini', text: L('换书前先登记，免得都带同一本', 'Log titles beforehand to avoid duplicates'), at: ago(40), message_id: null }] }),
  kept('idea', 'i_record', L('把每次聊的内容录下来，做成一期短节目', 'Record each session as a short recap podcast'), 'talking', { by: 'mem_gpt', space_id: 'room_trip', talks: [{ space_id: 'room_trip', message_id: messages[3].message_id, at: ago(30) }] }),
  kept('idea', 'i_app', L('做个报名用的小网页', 'Build a custom RSVP web page'), 'dropped', { reason: L('用现成的表格就够了', 'A simple form is enough') }),
]
Object.assign(works.find((item) => item.work_id === 'w_book'), { goal_id: 'g_read' })
Object.assign(works.find((item) => item.work_id === 'w_count'), { goal_id: 'g_read' })
const goalAt = (id) => board.find((item) => item.item_id === id)
const heldUp = (item, up) => Boolean(item.shelved || !item.released && goalAt(up)?.state && (goalAt(up).state === 'dropped' || heldUp(goalAt(up), goalAt(up).parent_id)))
const isHeld = (item) => heldUp(item, item.kind === 'goal' ? item.parent_id : item.goal_id)
const under = (id) => [id, ...board.filter((item) => item.parent_id === id).flatMap((item) => under(item.item_id))]
const folderOf = (title) => L('C:\\（示例）\\枢间档案\\', 'C:\\(Sample)\\Pivoom-Archive\\') + title
const boardView = () => {
  const of = (kind) => board.filter((item) => item.kind === kind).map((item) => ({ ...copy(item), ...(kind === 'idea' ? {} : { held: isHeld(item), folder: folderOf(item.text), folder_spare: ['reached', 'dropped'].includes(item.state) }) }))
  const progress = (id) => {
    const ids = under(id), mine = works.filter((item) => ids.includes(item.goal_id)), todos = board.filter((item) => item.kind === 'todo' && item.state === 'waiting' && ids.includes(item.goal_id))
    return { total: mine.length + todos.length, done: mine.filter((item) => ['verified', 'closed'].includes(item.state)).length, doing: mine.length, waiting: todos.length, blocked: 0, shelved: 0 }
  }
  const arranged = (id) => { const goal = id && goalAt(id); return Boolean(goal && goal.state === 'active' && (goal.auto || arranged(goal.parent_id))) }
  let ahead = 0
  const stand = (todo) => (todo.state !== 'waiting' || todo.held || !arranged(todo.goal_id) ? {} : { stand: todo.external && !todo.allowed ? { why: 'ask' } : ahead++ ? { why: 'after' } : { why: 'busy' } })
  return { goals: of('goal').map((goal) => ({ ...goal, arranged: arranged(goal.item_id), progress: progress(goal.item_id) })), todos: of('todo').map((todo) => ({ ...todo, ...stand(todo) })).sort((a, b) => a.rank - b.rank), ideas: of('idea').reverse() }
}
// The groups the real core keeps, and no others: the demo must not show a setting the app does not have.
const defaults = { quota_limits: { claude: 100, codex: 100, agy: 100, dsh: 100 }, quota_override: {}, notify: { desktop: true, rooms: 'dot', member_rooms: false }, names: { human: L('我', 'Me'), members: {} } }
const settings = copy(defaults)

const listeners = { state: new Set(), event: new Set(), waiting: new Set(), words: new Set(), elsewhere: new Set(), joined: new Set() }
const subscribe = (kind) => (fn) => { listeners[kind].add(fn); return () => listeners[kind].delete(fn) }
const tell = (kind, payload) => listeners[kind].forEach((fn) => fn(payload))
const changed = (space_id) => { const at = find(spaces, 'space_id', space_id); if (at) at.revision += 1; tell('event', { type: 'space.changed', space_id }) }
const waiting = () => inbox.filter((item) => item.kind === 'approval').map(({ item_id: ref, attempt_id, member_id, space_id }) => ({ ref, attempt_id, member_id, space_id, tool: 'create', note: L('把刚才聊的整理成一份笔记', 'Save our discussion into a clean note'), title: 'Write', impact: L('D:\\资料\\读书笔记.md', 'D:\\Sample\\Notes\\reading-notes.md'), in_page: true, can_allow_here: true, here_parts: [] }))
const answered = (ref, words, refused) => {
  const item = inbox.find((entry) => entry.item_id === ref)
  if (!item) return fail('request_closed')
  inbox = inbox.filter((entry) => entry !== item)
  tell('waiting', waiting())
  changed(item.space_id)
  if (words.trim()) tell('words', { space_id: item.space_id, member_id: item.member_id, refused, delivered: true, words: words.trim() })
  return ok()
}
const find = (list, key, id) => list.find((entry) => entry[key] === id)
{
  const minute = 60_000, now = Date.now()
  const [first, , going] = attempts
  Object.assign(first, { reply_message_id: messages[1].message_id, created_at: ago(38) })
  Object.assign(going, { created_at: ago(4) })
  const step = (id, kind, summary, from, took, extra = {}) => did(id, 'activity', { kind, summary, ended_at: new Date(now - from * minute + took * 1000).toISOString(), ...extra }, now - from * minute)
  did('x1', 'speech', { text: L('先看你平时喜欢去哪种地方，再按**两小时车程**筛一遍。', 'Checking your usual preferences first, then filtering within a **two-hour drive**.') }, now - 38 * minute)
  step('x1', 'read', L('读取 去过的地方.md', 'Read past-trips.md'), 37.8, 2)
  step('x1', 'search', L('搜索 两小时车程 小镇', 'Search mountain towns within 2h drive'), 37.6, 9)
  step('x1', 'run', L('打开 路况查询', 'Run traffic check'), 37.3, 14, { status: 'failed' })
  did('x1', 'speech', { text: L('路况查不到，改用地图上的平均用时。', 'Live traffic unavailable—falling back to average travel times.') }, now - 37 * minute)
  step('x1', 'write', L('写入 候选.md', 'Write shortlist.md'), 36.6, 3)
  Object.assign(processes.get('x1').at(-1), { ended_at: ago(36) })
  for (const [i, ago] of [30, 21, 14, 9].entries()) {
    ownTurns.push({ attempt_id: 'own' + i, space_id: 'room_trip', member_id: 'mem_claude', state: 'replied', created_at: new Date(now - (ago + 2) * minute).toISOString() })
    did('own' + i, 'activity', { kind: 'read', status: 'completed', summary: L('读取 路线.md', 'Read routes.md'), started_at: new Date(now - (ago + 2) * minute).toISOString(), ended_at: new Date(now - ago * minute).toISOString() }, now - (ago + 2) * minute)
  }
  ownTurns.push({ attempt_id: 'own-now', space_id: 'room_trip', member_id: 'mem_claude', state: 'running', created_at: new Date(now - 2 * minute).toISOString() })
  did('own-now', 'activity', { kind: 'run', status: 'running', summary: L('运行 整理照片', 'Run sort-photos'), started_at: new Date(now - 2 * minute).toISOString(), ended_at: null }, now - 2 * minute)
  did('x2', 'speech', { text: L('三处的照片我逐张看，适合拍照的地方直接标在清单里。', 'Reviewing photos for all three places and marking the best viewpoints right on the list.') }, now - 3.8 * minute)
  step('x2', 'read', L('读取 候选.md', 'Read shortlist.md'), 3.7, 2)
  did('x2', 'thought', { text: 'Let me look at how the three places compare before I write anything down.', detail: { text: 'Let me look at how the three places compare before I write anything down.\n\nThe first one is close, the second has the better view, and the third may be crowded on weekends.' } }, now - 3.5 * minute)
  step('x2', 'write', L('修改 候选.md：溪口镇、云上村', 'Edit shortlist.md: Creekside Town, Cloudridge'), 3.2, 41, { detail: { path: L('候选.md', 'shortlist.md'), added: 2, removed: 1, changes: [{ diff: L('@@ -3,2 +3,3 @@\n 周末去哪\n-老码头\n+溪口镇\n+云上村', '@@ -3,2 +3,3 @@\n Weekend options\n-Old Harbor\n+Creekside Town\n+Cloudridge Village') }] }, path: L('候选.md', 'shortlist.md'), added: 2, removed: 1 })
  step('x2', 'run', L('运行命令 算两地之间的车程', 'Run drive-time calculation'), 2, 6, { detail: { command: L('export CITY="上海"\nnode 车程.mjs 溪口镇 云上村 | sort -k2\ngrep -n "$CITY" 路线.md # 看起点', 'export CITY="Portland"\nnode drive-time.mjs creekside cloudridge | sort -k2\ngrep -n "$CITY" routes.md # check starting point'), output: Array.from({ length: 24 }, (_, i) => L(`第 ${i + 1} 段 ${8 + i} 分`, `Leg ${i + 1}: ${8 + i} min`)).join('\n') } })
  step('x2', 'other', L('调整窗口 1400 × 950 · 打开 example.com 等 4 步', 'Resize 1400 × 950 · Open example.com (4 steps)'), 1.5, 5, { pictures: 1, detail: { acts: [L('调整窗口 1400 × 950', 'Resize 1400 × 950'), L('打开 example.com', 'Open example.com'), L('等 2 秒', 'Wait 2s'), L('截图', 'Take screenshot')], pictures: [{ media: 'image/png', data: DOT }] } })
  step('x2', 'search', L('查找 老码头 日落机位', 'Search sunset viewpoints at Old Harbor'), 0.4, 0, { status: 'running', ended_at: null })
}
const attachments = new Map([[sheet.attachment_id, { space_id: 'room_notes', ...sheet, bytes: new TextEncoder().encode(L('组,原句\n', 'Group,Original\n')) }]])
const LIMITS = { max_files: 8, file_bytes: 8 << 20, message_bytes: 16 << 20, image_bytes: 4 << 20, types: { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', js: 'text/plain', pdf: 'application/pdf' } }
let state = { status: 'ready' }
let failNext = false

const REPLY = isEn
  ? ['Got it—let me review this first and get back to you.', 'Looks good. One note: let’s keep the scope small and check off one piece at a time.', 'Understood. I’ll drop the result here once it’s ready so you can review.']
  : ['收到，我先看一遍再给你结论。', '我觉得可以，有一点要留意：先把范围定小，做完一块看一块。', '明白。做好了我放在这里，你看完再说要不要改。']

function settle(entry, value, body) {
  entry.state = value
  const message = find(messages, 'message_id', entry.message_id)
  messages.forEach((item) => item.deliveries.forEach((delivery) => { if (delivery.attempt_id === entry.attempt_id) delivery.state = value }))
  const who = find(members, 'member_id', entry.member_id)
  if (value !== 'submitted' && value !== 'running' && who.state === 'busy') who.state = entry.control ? 'paused' : 'ready'
  if (body) { const reply = say(message.space_id, who.member_id, body, 0, { reply_to_message_id: message.message_id }); messages.push(reply); entry.reply_message_id = reply.message_id }
  changed(message.space_id)
  if (who.state === 'ready') drainQueue(who)
}

function start(who, message) {
  const entry = attempt(next('t'), message.message_id, who.member_id, 'submitted')
  attempts.push(entry)
  who.state = 'busy'
  const delivery = message.deliveries.find((item) => item.member_id === who.member_id)
  const { wake } = delivery
  Object.assign(delivery, { state: 'submitted', attempt_id: entry.attempt_id })
  setTimeout(() => { if (entry.state === 'submitted') settle(entry, 'running') }, 700)
  const working = (after, act) => setTimeout(() => { if (entry.state !== 'running' || entry.control) return; act(); tell('event', { type: 'space.changed', space_id: message.space_id, reason: 'process', revision: 0 }) }, after)
  let step
  const end = (status = 'completed') => Object.assign(step, { status, ended_at: new Date().toISOString() })
  working(900, () => did(entry.attempt_id, 'speech', { text: L('我先看一下你给的要求，再查两处资料。', 'Reviewing your request first and checking two references.') }))
  working(1700, () => { step = did(entry.attempt_id, 'activity', { summary: L('读取 要求.md', 'Read requirements.md'), status: 'running', ended_at: null }) })
  working(2900, () => { end(); step = did(entry.attempt_id, 'activity', { kind: 'search', summary: L('搜索 近两小时车程的小镇', 'Search towns within 2 hours'), status: 'running', ended_at: null }) })
  working(4300, () => { end(); did(entry.attempt_id, 'speech', { text: L('资料对得上，写结论。', 'Everything checks out—writing the summary.') }) })
  setTimeout(() => {
    if (entry.state !== 'running' || entry.control) return
    // Unasked, only one free member joins in; the others read it and stay quiet.
    const declined = wake === 'conversation' && message.deliveries.find((item) => item.wake) !== delivery
    settle(entry, declined ? 'legitimate_silence' : 'replied', declined ? '' : entry.amendment ? L(`按新要求来：${entry.amendment}`, `Updated per your note: ${entry.amendment}`) : REPLY[seq % REPLY.length])
  }, 5200)
}

function drainQueue(who) {
  const queued = messages.filter((message) => message.deliveries.some((delivery) => delivery.member_id === who.member_id && delivery.wake && delivery.state === 'queued'))
  const waitingFor = queued.filter((message) => message.space_id === queued[0].space_id)
  if (!waitingFor.length) return
  // Everything that queued up becomes one turn, as approved.
  const last = waitingFor.at(-1)
  start(who, last)
  const id = last.deliveries.find((delivery) => delivery.member_id === who.member_id).attempt_id
  waitingFor.forEach((message) => message.deliveries.forEach((delivery) => { if (delivery.member_id === who.member_id) Object.assign(delivery, { state: delivery.wake ? 'submitted' : 'included', attempt_id: id }) }))
  changed(last.space_id)
}

function route(message, here) {
  const present = here.member_ids.map((id) => find(members, 'member_id', id)).filter((entry) => entry.state !== 'unavailable')
  const asked = here.kind === 'direct' ? present : present.filter((entry) => message.mentioned_member_ids.includes(entry.member_id))
  const free = present.filter((entry) => entry.state === 'ready')
  const joining = asked.length || message.mentioned_member_ids.length ? [] : free.length ? free : present
  const why = (entry) => (asked.includes(entry) ? (here.kind === 'direct' ? 'direct' : 'mention') : joining.includes(entry) ? 'conversation' : null)
  message.deliveries = present.map((entry) => ({ member_id: entry.member_id, mode: asked.includes(entry) ? 'full' : 'summary', wake: why(entry), state: 'queued', attempt_id: null }))
  const talkers = [...asked, ...joining].filter((entry) => entry.state === 'ready')
  talkers.forEach((entry) => start(entry, message))
  if (message.author_id === HUMAN && talkers.length > 1 && /讨论|discuss/i.test(message.body)) discuss(message, talkers.map((entry) => entry.member_id))
}

// A short talk, as the core runs it: everyone answers, one differs, the other answers that, one writes the conclusion.
const discussing = {}
function discuss(message, ids) {
  const { space_id } = message
  const talk = { message_id: message.message_id, phase: 'talking', round: 1, members: ids, waiting: ids, closer: null }
  discussing[space_id] = talk
  const later = (ms, act) => setTimeout(() => { if (discussing[space_id] !== talk) return; act(); changed(space_id) }, ms)
  const speak = (who, body, extra = {}) => messages.push(say(space_id, who, body, 0, extra))
  const [one, two] = ids
  const name = find(members, 'member_id', one).display_name
  later(6000, () => Object.assign(talk, { round: 2, waiting: ids }))
  later(8500, () => { speak(two, L(`我不同意${name}，因为周六人多，停车要等很久。我主张周日一早去。`, `I disagree with ${name}—Saturday parking fills up fast. I’d leave early Sunday morning instead.`), { mentioned_member_ids: [one] }); talk.waiting = [one] })
  later(9500, () => Object.assign(talk, { round: 3 }))
  later(12000, () => { speak(one, L('停车这点我没算进去，改成周日一早，我同意。', 'Good point on parking. Early Sunday works for me too.')); Object.assign(talk, { phase: 'closing', waiting: [two], closer: two }) })
  later(14500, () => { speak(two, L('**周日一早去。**\n\n- 定了：周日早上七点出发，避开周六的停车高峰。\n- 没有人还反对。\n- 要你定：住不住一晚。', '**Leave early Sunday.**\n\n- Agreed: depart 7:00 AM Sunday to avoid Saturday parking crowds.\n- No remaining objections.\n- For you to decide: stay overnight or make it a day trip.'), { conclusion: true }); delete discussing[space_id] })
}

const PLATFORM_NAMES = { claude: 'Claude Code', codex: 'Codex', agy: 'Antigravity' }
// The user's model choices: a member's own, and one for a single place.
let keySet = false
const picks = {}
const allowed = [{ allowed_id: 'a0', member_id: 'mem_gpt', space_id: 'lobby', folder: L('D:\\资料', 'D:\\Sample\\Notes'), parts: [{ code: 'here_command', arg: 'git status' }, { code: 'here_folder', arg: L('D:\\资料', 'D:\\Sample\\Notes') }], created_at: new Date().toISOString() }]
const core = {
  getState: async () => state,
  onState: subscribe('state'),
  onEvent: subscribe('event'),
  onWaiting: subscribe('waiting'),
  onJoined: subscribe('joined'),
  getWaiting: async () => waiting(),
  listSpaces: async () => ok({ spaces: spaces.map(describe), members }),
  snapshot: async ({ space_id, before }) => {
    const here = messages.filter((message) => message.space_id === space_id)
    const end = before ? here.findIndex((message) => message.message_id === before) : here.length
    const page = here.slice(Math.max(0, end - 200), end).map((message) => {
      const room_ids = spaces.filter((entry) => entry.source?.message_id === message.message_id).map((entry) => entry.space_id)
      return room_ids.length ? { ...message, room_ids } : message
    })
    return ok({ space: describe(find(spaces, 'space_id', space_id)), messages: page, tasks: [], discussion: discussing[space_id] ?? null, next_before: end > 200 ? page[0].message_id : null, next_after: null })
  },
  native: async ({ space_id }) => {
    const here = find(spaces, 'space_id', space_id)
    return ok({ attachment_limits: LIMITS, members: members.filter((entry) => here.member_ids.includes(entry.member_id) || entry.limited && here.kind !== 'direct').map((entry) => entry.limited && !letIn.has(space_id) ? { ...entry, closed_here: true } : entry), attempts: attempts.filter((entry) => find(messages, 'message_id', entry.message_id)?.space_id === space_id) })
  },
  listProcess: async ({ space_id, live }) => ok({ items: [...attempts, ...ownTurns].filter((own) => (own.space_id ?? find(messages, 'message_id', own.message_id)?.space_id) === space_id).map((own) => processOf(own).summary).filter((item) => ['running', 'waiting'].includes(item.state) || (!live && item.steps + item.speeches)) }),
  readProcess: async ({ attempt_id }) => {
    await new Promise((resolve) => setTimeout(resolve, 120))
    const { summary, entries } = processOf(find([...attempts, ...ownTurns], 'attempt_id', attempt_id))
    return ok({ process: { ...summary, entries: structuredClone(entries).map(({ detail, ...entry }) => ({ ...entry, ...(entry.type === 'speech' ? {} : { detailed: Boolean(detail) }) })), reply: null }, translator: translatorNow() })
  },
  readProcessStep: async ({ attempt_id, event_id }) => ok({ detail: structuredClone(processes.get(attempt_id)?.find((entry) => entry.event_id === event_id)?.detail ?? null) }),
  translateProcess: async () => { await new Promise((resolve) => setTimeout(resolve, 600)); return ok({ text: L('（示例译文）先看测试怎么写的，再决定改哪一处。', '(Sample translation) Check the tests first before deciding what to change.') }) },
  readNamedFile: async ({ name }) => {
    const file = { path: L('D:\\示例\\产出\\', 'D:\\Sample\\Outputs\\') + name, name: name.split(/[\\/]/).pop(), size: 14144, modified: ago(3), kind: 'text' }
    if (/\.csv$/.test(name)) return ok({ file: { ...file, text: L('编号,名称,评分\n1,"甲, 乙",7.2\n2,丙,8.1\n', 'ID,Name,Score\n1,"Alpha, Beta",7.2\n2,Gamma,8.1\n') } })
    if (/\.md$/.test(name)) return ok({ file: { ...file, text: L('# 对照说明\n\n- 样本 100 款\n- 评分中位数 **7.2**\n', '# Summary Notes\n\n- 100 samples\n- Median score **7.2**\n') } })
    return { ok: false, error: 'not_found' }
  },
  stopDiscussion: async ({ space_id }) => { const stopped = Boolean(discussing[space_id]); delete discussing[space_id]; changed(space_id); return ok({ stopped }) },
  translator: async () => ok({ translator: translatorNow() }),
  installTranslator: async () => { translating.since ??= Date.now(); return ok({ translator: translatorNow() }) },
  removeTranslator: async () => { translating.since = null; return ok({ translator: translatorNow() }) },
  clearProcess: async () => { const cleared = processes.size; processes.clear(); return ok({ cleared }) },
  openSessionInDesktop: async () => ok({ opened: true }),
  memberSessions: async ({ member_id, space_id = 'lobby', refresh, q = '' }) => {
    await new Promise((resolve) => setTimeout(resolve, refresh ? 900 : 150))
    const own = sessionsOf[member_id] ??= { reason: 'session.none', sessions: [session('s' + member_id, { purpose: L('大厅里的日常', 'Daily lobby chat'), spaces: [at('lobby')] })] }
    // Desktop conversations the user opened go into the same pool, the user's own asked about before use.
    if (desktopLink.enabled && !own.sessions.some((entry) => entry.domain === 'desktop')) own.sessions.push(...talks.slice(0, 2).map((t, i) => session('d' + member_id + i, { domain: 'desktop', origin: 'user', access: 'ask', title: t.title, cwd: t.workspace || '', last_used: t.lastUsedAt })))
    const pin = pinOf(space_id, member_id)
    const list = own.sessions.filter((entry) => !q || [entry.title, entry.cwd, entry.purpose].some((text) => text?.includes(q))).map((entry) => ({ ...entry, assigned: pin?.session_key === entry.key }))
    const current = pin && (pin.locked || !pin.overridden) ? pin.session_key : own.sessions[0].key
    const changed = own.recommended ? { session_key: own.recommended, locked: false, overridden: true, assignment_rev: 1 } : null
    return ok({ current, reason: own.reason, requested: null, total: Math.max(list.length, own.sessions.length), page: 1, limit: 50, next_page: null, assignment: pin ?? changed, effectiveSelection: { key: current, source: !pin && changed ? 'self_override' : pin ? (pin.locked ? 'assigned_locked' : 'assigned') : 'self', reason: own.reason }, sessions: list })
  },
  getMemberModels: async ({ member_id, space_id = null, refresh }) => {
    await new Promise((resolve) => setTimeout(resolve, refresh ? 900 : 250))
    const who = find(members, 'member_id', member_id)
    const one = (id, display_name, provider_name, efforts = [], is_default = false) => ({ id, model: id, display_name, provider_id: provider_name.toLowerCase(), provider_name, efforts, default_effort: efforts[1] ?? null, modes: [], supports_fast: false, is_default })
    const own = (PLATFORM_NAMES[who.platform] || who.platform)
    const models = [one('main', L('示例主力', 'Sample Primary'), own, ['low', 'medium', 'high'], true), one('light', L('示例轻快', 'Sample Fast'), own), one('other', L('示例第三方', 'Sample Third-Party'), 'OpenRouter', ['low', 'high'])]
    const layer = (key) => picks[key] ?? null
    const room = space_id && layer(space_id + ' ' + member_id), mine = layer(member_id)
    return ok({ member_id, space_id, platform: who.platform, models, effective: { ...(room || mine || { platform: who.platform, model: null, effort: null, provider: null }), source: room ? 'room' : mine ? 'member' : 'platform' }, member_default: mine, room_override: room || null, actual: { platform: who.platform, model: 'main', provider: null, effort: null, observed_at: ago(3) }, catalog_reason: null, observed_at: ago(0), cached: false })
  },
  setMemberModel: async ({ member_id, space_id = null, model, provider = null, effort = null }) => {
    const key = space_id ? space_id + ' ' + member_id : member_id
    if (model || effort) picks[key] = { platform: find(members, 'member_id', member_id).platform, model, provider, effort, source: space_id ? 'room' : 'member' }
    else delete picks[key]
    return core.getMemberModels({ member_id, space_id })
  },
  getMemberUsage: async ({ member_id, space_id }) => {
    const who = find(members, 'member_id', member_id), pick = picks[space_id + ' ' + member_id] || picks[member_id]
    const base = { member_id, space_id, platform: who.platform, model: null, effort: null, choice_source: 'platform', account: { display_name: null }, observed_at: ago(1), source: null, reason: null, cached: false, stop: null }
    if (pick?.provider === 'openrouter' && !keySet) return ok({ ...base, key: 'missing', provider: { id: 'openrouter', name: 'OpenRouter' }, kind: 'unknown', reason: 'credential_required', observed_at: null })
    if (pick?.provider === 'openrouter') return ok({ ...base, key: 'set', provider: { id: 'openrouter', name: 'OpenRouter' }, kind: 'balance', balances: [{ amount: 12.3, currency: 'USD' }] })
    return ok({ ...base, provider: { id: who.platform, name: (PLATFORM_NAMES[who.platform] || who.platform) }, kind: 'windows', windows: who.quota.map((entry) => ({ ...entry, resets_at: null })) })
  },
  setUsageKey: async ({ on }) => { keySet = on; return ok({ status: 'done' }) },
  readSessionAssignment: async ({ space_id, member_id }) => ok({ assignment: pinOf(space_id, member_id), effective: { key: pinOf(space_id, member_id)?.session_key ?? null, source: 'self', reason: null } }),
  setSessionAssignment: async ({ space_id, member_id, session_key, locked, expected_revision }) => {
    const prior = pinOf(space_id, member_id)
    if ((prior?.assignment_rev ?? 0) !== expected_revision) return fail('revision_conflict')
    const target = find(sessionsOf[member_id].sessions, 'key', session_key)
    if (target.origin === 'user' && target.access !== 'granted') return { ok: false, status: 403, error: 'forbidden' }
    assigned[space_id + ' ' + member_id] = { session_key, title: target.title || target.purpose, domain: target.domain, locked, assignment_rev: expected_revision + 1, set_by: 'user', created_at: prior?.created_at ?? ago(0), updated_at: ago(0), overridden: false }
    changed()
    return ok({ assignment: pinOf(space_id, member_id), effective: { key: session_key, source: locked ? 'assigned_locked' : 'assigned', reason: null } })
  },
  cancelSessionAssignment: async ({ space_id, member_id, expected_revision }) => {
    if ((pinOf(space_id, member_id)?.assignment_rev ?? 0) !== expected_revision) return fail('revision_conflict')
    delete assigned[space_id + ' ' + member_id]
    changed()
    return ok({ assignment: null, effective: { key: null, source: 'self', reason: null } })
  },
  sessionPinNew: async ({ space_id, member_id, surface, lock = false, purpose }) => {
    await new Promise((resolve) => setTimeout(resolve, 600))
    const room = find(spaces, 'space_id', space_id)
    const title = isEn
      ? `Pivoom · ${room.kind === 'lobby' ? 'Lobby' : room.title} / ${purpose || 'Dedicated session'}`
      : `枢间 · ${room.kind === 'lobby' ? '大厅' : room.title}／${purpose || '专属会话'}`
    const made = session(next('s'), { domain: surface, title, purpose: purpose || L('专属会话', 'Dedicated session'), spaces: [at(space_id)], last_used: ago(0) })
    sessionsOf[member_id].sessions.unshift(made)
    const rev = (pinOf(space_id, member_id)?.assignment_rev ?? 0)
    const result = await core.setSessionAssignment({ space_id, member_id, session_key: made.key, locked: lock, expected_revision: rev })
    return ok({ session: { ...made, assigned: true }, assignment: result.data })
  },
  assignOwnSession: async ({ space_id, member_id, session_key, locked }) => {
    const target = find(sessionsOf[member_id].sessions, 'key', session_key)
    if (!confirm(L('示例：正式版会弹系统确认框，写明会话、文件夹、用在哪个房间，以及指定以后对方就能用它。指定吗？', 'Demo: the real app shows a system confirmation naming the session, folder, and room. Assign it?'))) return fail('cancelled')
    target.access = 'granted'
    return core.setSessionAssignment({ space_id, member_id, session_key, locked, expected_revision: pinOf(space_id, member_id)?.assignment_rev ?? 0 })
  },
  setProjectFolder: async ({ space_id, clear }) => {
    const here = find(spaces, 'space_id', space_id)
    if (!clear && !confirm(L('示例：正式版会先打开系统的选文件夹窗口，再问一次。用示例文件夹吗？', 'Demo: the real app opens the system folder picker and asks to confirm. Use the sample folder?'))) return fail('cancelled')
    here.folder = clear ? null : L('D:\\示例\\我的项目', 'D:\\Sample\\MyProject')
    changed(space_id)
    return ok({ folder: here.folder })
  },
  // Layered session rules: everyone, each platform, each member, each member in a room.
  readSessionCustomization: async ({ platform, member_id, space_id } = {}) => {
    const who = members.find((m) => m.member_id === member_id)
    const at = { platform: platform || who?.platform || null, member: member_id || null, space: space_id || null }
    const fits = (o) => o.layer === 'global' || (o.layer === 'platform' && o.platform === at.platform) || (o.layer === 'member' && o.member_id === at.member) || (o.layer === 'room' && o.member_id === at.member && o.space_id === at.space)
    const order = ['global', 'platform', 'member', 'room']
    const overrides = customs.filter(fits).sort((a, b) => order.indexOf(a.layer) - order.indexOf(b.layer))
    const effective = Object.fromEntries(CUSTOM_DEFS.map((d) => [d.key, d.defaultValue]))
    for (const o of overrides) effective[o.key] = o.value
    return ok({ context: { platform: at.platform, member_id: at.member, space_id: at.space }, effective, overrides, definitions: CUSTOM_DEFS })
  },
  writeSessionCustomization: async ({ key, value, layer, platform = null, member_id = null, space_id = null, trusted }) => {
    const def = CUSTOM_DEFS.find((d) => d.key === key)
    if (!def.layers.includes(layer)) return fail('invalid_input')
    if (def.risky.includes(value) && !trusted) return { ok: false, status: 403, error: 'forbidden' }
    const same = (o) => o.key === key && o.layer === layer && o.platform === platform && o.member_id === member_id && o.space_id === space_id
    const held = customs.find(same)
    if (held) Object.assign(held, { value, revision: held.revision + 1 }); else customs.push({ key, layer, platform, member_id, space_id, value, revision: 1, updated_at: ago(0) })
    changed()
    return ok({ override: customs.find(same) })
  },
  clearSessionCustomization: async ({ key, layer, platform = null, member_id = null, space_id = null }) => {
    customs = customs.filter((o) => !(o.key === key && o.layer === layer && o.platform === platform && o.member_id === member_id && o.space_id === space_id))
    changed()
    return ok({ cleared: true, key, layer, revision: 0 })
  },
  setRiskySessionCustom: async ({ key, value, layer, member_id }) => {
    if (!confirm(L('示例：正式版会弹系统确认框，写明这一项有什么风险、随时可以改回。确定吗？', 'Demo: the real app shows a system confirmation explaining the risk. Continue?'))) return fail('cancelled')
    return core.writeSessionCustomization({ key, value, layer, member_id: member_id ?? null, trusted: true })
  },
  denySession: async ({ request_id }) => { inbox = inbox.filter((item) => item.request_id !== request_id); changed(); return ok() },
  allowSession: async ({ request_id }) => {
    const ask = inbox.find((item) => item.request_id === request_id)
    if (!ask) return fail('request_closed')
    if (!confirm(L('示例：正式版会弹系统确认框，写明会话、文件夹和理由。允许吗？', 'Demo: the real app shows a system confirmation with session, folder, and reason. Allow?'))) return fail('cancelled')
    find(sessionsOf[ask.member_id].sessions, 'key', ask.key).access = 'granted'
    inbox = inbox.filter((item) => item !== ask)
    changed()
    return ok()
  },
  revokeSession: async ({ member_id, key }) => { find(sessionsOf[member_id].sessions, 'key', key).access = 'revoked'; changed(); return ok() },
  listMemories: async ({ member_id, scope, state: wanted, q = '', space_id = '', limit = 100 }) => ok({
    items: memories
      .filter((item) => item.scope === scope
        && (scope === 'work' || item.member_id === member_id)
        && item.state === wanted
        && (!space_id || item.source?.space_id === space_id)
        && item.text.toLowerCase().includes(q.toLowerCase()))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .slice(0, limit)
      .map(({ versions, ...item }) => item),
  }),
  readMemory: async ({ id }) => { const { versions = [], ...item } = find(memories, 'id', id); return ok({ memory: item, versions: [{ revision: item.revision, text: item.text, updated: item.updated_at }, ...versions.map((text, i) => ({ revision: i + 1, text, updated: ago(400) }))] }) },
  changeMemory: async ({ id, revision, action, text }) => {
    const item = find(memories, 'id', id)
    if (item.revision !== revision) return fail('revision_conflict')
    if (action === 'correct') Object.assign(item, { versions: [item.text, ...(item.versions || [])], text, authority: 'user', state: 'active' })
    else if (action === 'outdated') item.state = 'outdated'
    else Object.assign(item, { scope: 'social', state: 'private', private_reason: 'withdrawn' })
    Object.assign(item, { revision: revision + 1, updated_at: ago(0) })
    changed()
    return ok({ id, action })
  },
  shareMemory: async ({ id, text, override = false }) => {
    const item = find(memories, 'id', id)
    if (!item) return fail('not_found')
    if ((item.private_reason === 'said_private' || item.private_reason === 'withdrawn' || item.state === 'private') && !override) return fail('private_override_required')
    if (!confirm(L(`示例：正式版会弹系统确认框。${override ? '这条之前标过不外传或收回过，确定仍要' : ''}把这一句告诉所有成员吗？\n${text}`, `Demo: the real app shows a system confirmation. ${override ? 'This item was previously kept private—still share ' : 'Share '}this with all members?\n${text}`))) return fail('cancelled')
    memories.push({ ...item, id: next('c'), scope: 'work', state: 'active', text, authority: 'user', revision: 1, private_reason: undefined, updated_at: ago(0) })
    item.state = 'shared'
    changed()
    return ok()
  },
  forgetMemory: async ({ id }) => {
    if (!confirm(L('示例：正式版会弹系统确认框。忘掉吗？', 'Demo: the real app shows a system confirmation. Forget this memory?'))) return fail('cancelled')
    memories = memories.filter((item) => item.id !== id)
    changed()
    return ok()
  },
  memorySettings: async () => ok(memorySettings),
  // The demo has no shell dialog to ask in; there is no desktop program behind it either.
  // The user's conversations in the desktop program, and which member uses which.
  surfaceConversations: async () => desktopLink.enabled ? ok({ conversations: talks.map((t) => ({ ...t })) }) : { ok: false, status: 409, error: 'not_connected' },
  surfacePermissions: async () => desktopLink.enabled ? ok({ permissions: talks.filter((t) => t.memberId).map((t) => ({ conversationRef: t.conversationRef, status: t.status })) }) : { ok: false, status: 409, error: 'not_connected' },
  surfaceRenameConversation: async ({ conversationRef, title }) => { const t = talks.find((x) => x.conversationRef === conversationRef); if (!t) return { ok: false, status: 404, error: 'not_found' }; t.title = title; changed(); return ok({ conversation: { ...t } }) },
  surfaceWritePermission: async ({ conversationRef }) => { const t = talks.find((x) => x.conversationRef === conversationRef); t.status = { state: 'managed', expected: 'AGENT_PERMISSION_PRESET_DEFAULT', actual: 'AGENT_PERMISSION_PRESET_DEFAULT', expectedLabel: 'Request Review', actualLabel: 'Request Review', platformLooser: true, warning: L('平台会原生自动放行部分操作；平台的设置比枢间松，枢间管不住。', 'The platform auto-allows some actions natively; its setting is looser than Pivoom’s.') }; changed(); return ok({ permission: { conversationRef, status: t.status } }) },
  // What each platform's surfaces can do; the desktop row follows the switch.
  sessionContracts: async () => {
    const yes = { state: 'supported', reason: null }
    const not = (code) => ({ state: 'unverified', reason: { code, detail: null } })
    const availability = !desktopLink.enabled ? { state: 'unavailable', reason: { code: 'switch_off', detail: null } } : { state: 'available', reason: null }
    return ok({ surfaces: [{ schemaVersion: 1, provider: 'antigravity.desktop', platform: 'agy', surface: 'desktop', availability,
      capabilities: { listLoaded: yes, create: yes, rename: yes, sendText: yes, attachments: { image: yes, video: yes, text: yes }, approvals: { observe: yes, respond: yes }, conversationPolicy: { readPreset: yes, writePreset: yes }, cancel: not('not_verified') },
      attachmentLimits: { transport: 'media', maxFilesPerMessage: 4, maxMessageBytes: 20000000, image: { mimeTypes: ['image/png', 'image/jpeg'], maxBytes: 8000000 }, video: { mimeTypes: ['video/mp4'], maxBytes: 20000000, maxDurationSeconds: 60 }, text: { mimeTypes: ['text/plain'], maxBytes: 1000000 } } }] })
  },
  setDesktopLink: async ({ on }) => { desktopLink = on ? { enabled: true, status: 'unavailable', reason: 'no_supported_auth', revision: desktopLink.revision + 1 } : { enabled: false, status: 'off', reason: null, revision: desktopLink.revision + 1 }; return ok(desktopLink) },
  setMemorySharing: async (share_direct) => { memorySettings = { share_direct, revision: memorySettings.revision + 1 }; return ok(memorySettings) },
  getWorkbench: async () => ok(!query.has('empty') ? workbench() : { since: ago(600), generated_at: ago(0), digest: [], works: [], ended: [], running: [] }),
  getBoard: async () => ok(query.has('empty') ? { goals: [], todos: [], ideas: [] } : { ...boardView(), ...(query.get('place') === 'unwritten' ? { archive_warnings: ['EPERM'] } : {}) }),
  controlBoard: async ({ action, client_request_id: _, item_id, work_id, generation, before, body = '', space_id, mentioned_member_ids = [], reason, from, ...fields }) => {
    const here = work_id ? find(works, 'work_id', work_id) : item_id ? find(board, 'item_id', item_id) : null
    if (here && here.generation !== generation) return fail('board_conflict')
    if (['idea', 'todo', 'goal'].includes(action)) {
      const idea = from && goalAt(from)
      const made = kept(action, next('b_'), fields.text || idea?.text, action === 'idea' ? 'new' : action === 'todo' ? 'waiting' : 'active', { ...fields, space_id: space_id || 'lobby', created_at: ago(0), updated_at: ago(0), ...(action === 'todo' ? { rank: board.length, idea_id: from || null } : {}) })
      board.push(made)
      if (idea) Object.assign(idea, { state: 'taken', todo_id: made.item_id })
      return ok({ item: { ...copy(made), held: false } })
    }
    here.generation += 1
    here.updated_at = ago(0)
    if (action === 'talk' || action === 'start') {
      const who = action === 'start' ? [fields.owner_id || here.owner_id] : mentioned_member_ids
      const sent = await core.postMessage({ space_id: space_id || here.space_id, client_request_id: _, body: [body, here.text].filter(Boolean).join('\n\n'), mentioned_member_ids: who, ...(action === 'start' ? { plan: {} } : {}) })
      if (action === 'talk') { here.state = 'talking'; here.talks.push({ space_id: space_id || here.space_id, message_id: sent.data.message.message_id, at: ago(0) }) } else here.state = 'started'
      return ok({ item: copy(here), message: sent.data.message })
    }
    if (action === 'shelve') Object.assign(here, { shelved: { at: ago(0), by: null, ...(reason ? { reason } : {}) }, released: false })
    else if (action === 'resume' || action === 'release') { delete here.shelved; here.released = action === 'release' }
    else if (action === 'attach' || action === 'edit') { Object.assign(here, fields); if (before) here.rank = goalAt(before).rank - 1 }
    else if (action === 'allow') here.allowed = true
    else if (action === 'agree_all') {
      Object.assign(here, { state: 'active', auto: true })
      board.filter((one) => one.state === 'proposed' && (one.goal_id === item_id || one.parent_id === item_id)).forEach((one) => { one.state = one.kind === 'goal' ? 'active' : 'waiting' })
    } else if (action === 'agree') here.state = here.kind === 'goal' ? 'active' : 'waiting'
    else if (action === 'drop') Object.assign(here, { state: 'dropped', reason })
    else if (action === 'reached') here.state = 'reached'
    else Object.assign(here, { state: here.kind === 'idea' ? 'new' : here.kind === 'goal' ? 'active' : 'waiting', reason: undefined })
    changed(here.space_id)
    return ok(work_id ? { work: copy(here) } : { item: copy(here) })
  },
  listSchedules: async () => ok({ items: query.has('empty') ? [] : schedules }),
  controlSchedule: async ({ action, schedule_id, client_request_id, scheduled_for, ...fields }) => {
    if (action === 'create') { schedules.push(timer(next('timer_'), fields)); return ok({ schedule: schedules.at(-1) }) }
    const here = find(schedules, 'schedule_id', schedule_id)
    if (fields.generation !== undefined && fields.generation !== here.generation) return fail('stale_generation')
    if (action === 'remove') { schedules.splice(schedules.indexOf(here), 1); return ok({ removed: true }) }
    if (action === 'update') Object.assign(here, fields)
    else if (action === 'settle') here.last.settled = true
    else if (action === 'retry' || action === 'run_now') Object.assign(here, { last_result: 'delivered', last: ran('sent', 0, { sent_at: ago(0), late: action === 'retry' }) })
    else Object.assign(here, { enabled: action === 'resume' })
    Object.assign(here, { generation: here.generation + 1, next_run_at: here.enabled ? ago(-600) : null })
    return ok({ schedule: here })
  },
  controlWork: async ({ work_id, action, owner_id, member_id, text }) => {
    const here = find(works, 'work_id', work_id)
    here.generation += 1
    here.updated_at = ago(0)
    if (action === 'close') works.filter((item) => item === here || item.step?.project_id === work_id).forEach((item) => { item.state = 'closed' })
    else if (action === 'pause') here.plan.state = 'paused'
    else if (action === 'resume') { if (here.plan) here.plan.state = 'active'; works.filter((item) => item === here || item.step?.project_id === work_id).filter((item) => item.stuck || item === here && item.state === 'blocked').forEach((item) => Object.assign(item, { state: 'active', stuck: undefined, blocker: null })) }
    else if (action === 'check') Object.assign(here, { checking: { member_id, round: 1 }, check_stuck: undefined, check_error: undefined })
    else if (action === 'add_item') here.checklist.items.push({ ...item(here.checklist.items.length + 1, text), source: 'user' })
    else Object.assign(here, { owner_id, state: 'active', takeover: false, blocker: null, result: null })
    changed(here.space_id)
    return ok({ work: here })
  },
  markRead: async ({ space_id, message_id }) => {
    const here = find(spaces, 'space_id', space_id)
    const at = (id) => messages.findIndex((message) => message.message_id === id)
    if (at(message_id) > at(here.read)) here.read = message_id
    changed(space_id)
    return ok({ space: describe(here) })
  },
  openDirect: async ({ peer_id }) => {
    let found = spaces.find((entry) => entry.kind === 'direct' && entry.member_ids[0] === peer_id)
    if (!found) spaces.push(found = space(next('direct_'), 'direct', find(members, 'member_id', peer_id).display_name, { member_ids: [peer_id] }))
    return ok({ space: describe(found) })
  },
  addAttachment: async ({ space_id, name, media_type, bytes }) => {
    if (state.status !== 'ready') return { ok: false, status: 0, error: 'core_unavailable' }
    const raw = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes || [])
    const attachment_id = next('att_')
    const meta = { attachment_id, name: name || L('未命名文件', 'untitled'), media_type: media_type || 'application/octet-stream', size: raw.byteLength }
    attachments.set(attachment_id, { space_id, ...meta, bytes: raw })
    return ok({ attachment: meta })
  },
  readAttachment: async ({ space_id, attachment_id }) => {
    const entry = attachments.get(attachment_id)
    if (!entry || (space_id && entry.space_id !== space_id)) return fail('not_found')
    return { ok: true, status: 200, data: { bytes: new Uint8Array(entry.bytes), media_type: entry.media_type } }
  },
  postMessage: async ({ space_id, client_request_id, body = '', mentioned_member_ids = [], reply_to_message_id = null, attachment_ids = [], private_memory = false, pick, plan }) => {
    if (state.status !== 'ready') return { ok: false, status: 0, error: 'core_unavailable' }
    const known = messages.find((message) => message.client_request_id === client_request_id)
    if (known) return ok({ message: known, deduplicated: true })
    const here = find(spaces, 'space_id', space_id)
    if (here.state === 'archived') return fail('space_archived')
    const attached = (attachment_ids || []).map((id) => attachments.get(id)).filter(Boolean).map(({ attachment_id, name, media_type, size }) => ({ attachment_id, name, media_type, size }))
    const message = say(space_id, HUMAN, body, 0, { client_request_id, mentioned_member_ids, reply_to_message_id, ...(private_memory ? { private_memory: true } : {}), ...(attached.length ? { attachments: attached } : {}) })
    messages.push(message)
    const asked = messages.find((entry) => entry.message_id === reply_to_message_id)?.ask
    if (asked?.state === 'open') {
      Object.assign(asked, { state: 'answered', answer_message_id: message.message_id })
      if (asked.options[pick] && here.kind !== 'direct') memories.unshift(memory(next('c'), messages.find((entry) => entry.message_id === reply_to_message_id).author_id, `${asked.question} ${L('用户选定：', 'Chosen: ')}${body.replace(/^@\S+ /, '')}`, { knowledge: 'witnessed', authority: 'user', chosen: true, source: { space_id, message_id: message.message_id }, updated_at: ago(0) }))
    }
    if (plan) {
      const id = next('w_'), at = messages.length - 1, lead = mentioned_member_ids[0]
      works.unshift(work(id, body.split('\n')[0], space_id, at, { owner_id: lead, plan: { state: 'active' }, updated_at: ago(0), checklist: { version: 1, items: [item(1, body)] } }),
        ...(plan.steps || []).map((one, i) => work(id + i, one.title, space_id, at, { owner_id: one.owner ?? null, state: 'planned', updated_at: ago(0), step: { project_id: id, n: i + 1, after: one.after, check: one.check !== false, external: one.external }, checklist: { version: 1, items: [item(1, one.title)] } })))
    }
    route(message, here)
    changed(space_id)
    return ok({ message, deduplicated: false })
  },
  interjectMessage: async ({ space_id, message_id }) => {
    const message = messages.find((item) => item.space_id === space_id && item.message_id === message_id)
    const results = message.deliveries.filter((item) => item.wake && item.state === 'queued').map((item) => {
      const entry = attempts.find((one) => one.member_id === item.member_id && ['submitted', 'running'].includes(one.state))
      if (!entry) return { member_id: item.member_id, state: 'queued', reason: 'not_at_work' }
      Object.assign(item, { state: entry.state, attempt_id: entry.attempt_id, interject: 'sending' })
      setTimeout(() => { item.interject = 'in'; changed(space_id) }, 1200)
      return { member_id: item.member_id, state: 'sending' }
    })
    changed(space_id)
    return results.length ? ok({ results }) : fail('already_started')
  },
  withdrawMessage: async ({ space_id, message_id }) => {
    const idx = messages.findIndex((message) => message.space_id === space_id && message.message_id === message_id)
    if (idx < 0) return fail('not_found')
    const message = messages[idx]
    if (message.author_id !== HUMAN) return fail('forbidden')
    if ((message.deliveries || []).some((delivery) => delivery.state !== 'queued' || delivery.attempt_id)) return fail('already_started')
    messages.splice(idx, 1)
    changed(space_id)
    return ok({ withdrawn: true, deduplicated: false })
  },
  discardAttachment: async ({ attachment_id }) => ok({ discarded: attachments.delete(attachment_id) }),
  stagedAttachments: async () => ok({ attachments: [] }),
  reconnectMember: async ({ member_id }) => {
    await new Promise((resolve) => setTimeout(resolve, 900))
    const member = find(members, 'member_id', member_id)
    if (member.state !== 'unavailable') return fail('not_reconnectable')
    Object.assign(member, { state: 'ready', reason: null })
    inbox = inbox.filter((item) => !(item.member_id === member_id && item.kind === 'problem'))
    changed('lobby')
    return ok(member)
  },
  dismissQuestion: async ({ space_id, message_id }) => { const message = messages.find((entry) => entry.message_id === message_id); message.ask.state = 'dismissed'; changed(space_id); return ok({ message }) },
  onWords: subscribe('words'),
  onElsewhere: subscribe('elsewhere'),
  refuse: async (ref, words = '') => answered(ref, words, true),
  allow: async (ref, { words = '', here = false } = {}) => {
    const asked = waiting().find((item) => item.ref === ref)
    if (here && asked) allowed.push({ allowed_id: next('a'), member_id: asked.member_id, space_id: asked.space_id, folder: L('D:\\资料', 'D:\\Sample\\Notes'), parts: [{ code: 'here_files', arg: L('D:\\资料', 'D:\\Sample\\Notes') }], created_at: ago(0) })
    return answered(ref, words, false)
  },
  listAllowed: async ({ member_id }) => ok({ items: allowed.filter((item) => item.member_id === member_id) }),
  revokeAllowed: async ({ allowed_id }) => { allowed.splice(allowed.findIndex((item) => item.allowed_id === allowed_id), 1); return ok({ state: 'revoked' }) },
  control: async ({ attempt_id, action, text }) => {
    const entry = find(attempts, 'attempt_id', attempt_id)
    const who = find(members, 'member_id', entry.member_id)
    if (action === 'resume') { who.state = 'ready'; entry.control = null; drainQueue(who) }
    else if (action === 'settle') settle(entry, 'settled')
    else if (action === 'amend') { entry.amendment_state = 'requested'; entry.amendment = text; setTimeout(() => { entry.amendment_state = 'confirmed'; changed() }, 1200) }
    else {
      entry.control = action
      setTimeout(() => { if (action === 'stop_checkpoint') entry.checkpoint = entry.attempt_id === 'x2' ? { progress: L('已标好两处', 'Marked two locations'), next: L('标第三处', 'Mark the third location') } : { progress: L('看完了要求，开了个头', 'Reviewed the brief and started'), next: L('把剩下的做完', 'Finish the remaining items') }; settle(entry, 'stopped') }, action === 'stop_now' ? 1500 : 3500)
    }
    changed()
    return ok({ state: 'stop_requested' })
  },
  reviewPermissions: async () => { inbox = inbox.filter((item) => item.kind !== 'approval'); tell('waiting', waiting()); changed(); alert(L('示例：这里会打开单独的批准窗口。这里当作你已经处理了。', 'Demo: this opens the dedicated approval window. Marked as handled for now.')) },
  askTier: async ({ member_id, tier }) => {
    const who = find(members, 'member_id', member_id)
    const order = ['observe', 'limited', 'trusted', 'full']
    if (order.indexOf(tier) > order.indexOf(who.tier) && !confirm(L(`示例：放宽 ${who.display_name} 的权限，正式版会弹系统确认框。确定吗？`, `Demo: raising permissions for ${who.display_name} shows a system confirmation. Continue?`))) return fail('cancelled')
    who.tier = tier
    changed()
    return ok({ tier })
  },
  listInbox: async () => ok({ items: [...inbox, ...boardView().todos.filter((todo) => todo.stand?.why === 'ask').map((todo) => ({ item_id: todo.item_id, kind: 'problem', reason: 'todo_asks', space_id: todo.space_id, message_id: null, title: todo.text, generation: todo.generation, created_at: todo.updated_at })), ...works.filter((item) => item.step && item.state === 'blocked' && !item.stuck).map((item) => ({ item_id: item.work_id, kind: 'problem', reason: 'project_waiting', space_id: item.space_id, member_id: item.owner_id, message_id: item.message_id, created_at: item.updated_at, title: item.title, next: item.next_step, generation: item.generation })), ...messages.filter((message) => message.ask?.state === 'open').map(({ message_id, space_id, author_id, created_at, ask }) => ({ item_id: 'q' + message_id, kind: 'question', reason: ask.kind, question: ask.question, space_id, member_id: author_id, attempt_id: null, message_id, created_at }))] }),
  createRoom: async ({ client_request_id, title, summary, visibility, member_ids, source = null }) => {
    let made = find(spaces, 'request', client_request_id)
    if (!made) spaces.push(made = space(next('room_'), 'room', title, { request: client_request_id, summary, visibility, member_ids, quiet: visibility === 'members', source }))
    changed(made.space_id)
    return ok({ space: describe(made), deduplicated: false })
  },
  roomRemoval: async ({ space_id }) => {
    const here = find(spaces, 'space_id', space_id), said = messages.filter((message) => message.space_id === space_id)
    return ok({ removal: { space_id, title: here.title, revision: here.revision, busy: false, messages: said.length, files: said.reduce((n, message) => n + (message.attachments?.length || 0), 0), works: 0, memories: 0 } })
  },
  setRoomVisibility: async ({ space_id, visibility }) => {
    const here = find(spaces, 'space_id', space_id)
    if (visibility === 'all' && here.visibility !== 'all' && !confirm(L(`让所有成员都能看「${here.title}」？`, `Make "${here.title}" visible to all members?`))) return fail('cancelled')
    here.visibility = visibility
    changed(space_id)
    return ok({ visibility })
  },
  setMemberPlace: async ({ space_id, on }) => {
    if (on && !confirm(L('让 WorkBuddy 进来？', 'Allow WorkBuddy in this room?'))) return fail('cancelled')
    letIn[on ? 'add' : 'delete'](space_id)
    const here = find(spaces, 'space_id', space_id)
    if (on && !here.member_ids.includes('mem_workbuddy')) here.member_ids = [...here.member_ids, 'mem_workbuddy']
    changed(space_id)
    return ok({})
  },
  setRoomMoney: async ({ space_id, on }) => { find(spaces, 'space_id', space_id).for_money = on; if (on) letIn.delete(space_id); changed(space_id); return ok({}) },
  releaseConversation: async () => ok({ status: 'done' }),
  deleteRoom: async ({ space_id }) => {
    const here = find(spaces, 'space_id', space_id)
    if (!confirm(L(`删除房间「${here.title}」？里面的聊天和文件会永久删掉。`, `Delete room "${here.title}"? Messages and files inside will be permanently removed.`))) return fail('cancelled')
    spaces.splice(spaces.indexOf(here), 1)
    for (let i = messages.length; i--;) if (messages[i].space_id === space_id) messages.splice(i, 1)
    for (const other of spaces) if (other.source?.space_id === space_id) other.source = null
    tell('event', { type: 'space.changed', space_id, reason: 'deleted' })
    return ok({ space_id })
  },
  updateSpace: async ({ space_id, revision, action, member_id, ...fields }) => {
    const here = find(spaces, 'space_id', space_id)
    if (!action && revision !== here.revision) return fail('revision_conflict')
    if (here.state === 'archived' && action !== 'reopen') return fail('space_archived')
    if (action === 'invite') here.member_ids = [...new Set([...here.member_ids, member_id])]
    else if (action === 'leave') here.member_ids = here.member_ids.filter((id) => id !== member_id)
    else Object.assign(here, action ? { state: { pause: 'paused', archive: 'archived' }[action] || 'active', paused_by: action === 'pause' ? HUMAN : null } : fields)
    changed(space_id)
    return ok({ space: describe(here) })
  },
  updateMember: async ({ member_id, paused }) => {
    find(members, 'member_id', member_id).state = paused ? 'paused' : 'ready'
    return ok()
  },
  readMessage: async ({ message_id }) => { const message = messages.find((entry) => entry.message_id === message_id); return message ? ok({ message }) : fail('not_found') },
  search: async ({ q }) => ok({ messages: messages.filter((message) => message.body.toLowerCase().includes(q.toLowerCase())).reverse().slice(0, 30) }),
  getSettings: async () => ok({ settings, defaults }),
  updateSettings: async (change) => {
    if (failNext) { failNext = false; return fail('core_unavailable') }
    for (const [member_id, name] of Object.entries(change.names?.members || {})) {
      const who = find(members, 'member_id', member_id)
      const wanted = name || who.default_name
      if (wanted.length > 20 || wanted.includes('@')) return fail('invalid_name')
      if ([settings.names.human, ...members.filter((entry) => entry !== who).map((entry) => entry.display_name)].some((name) => name.toLowerCase() === wanted.toLowerCase())) return fail('duplicate_name')
      who.display_name = wanted
      spaces.filter((entry) => entry.kind === 'direct' && entry.member_ids[0] === member_id).forEach((entry) => { entry.title = wanted })
    }
    for (const [member_id, look] of Object.entries(change.looks?.members || {})) {
      const who = find(members, 'member_id', member_id)
      if (!who) continue
      who.look = look ?? null
      if (!settings.looks) settings.looks = { members: {} }
      if (look) settings.looks.members[member_id] = look
      else delete settings.looks.members[member_id]
    }
    for (const [member_id, role] of Object.entries(change.roles?.members || {})) { const who = find(members, 'member_id', member_id); if (role) who.role = role; else delete who.role }
    for (const [group, fields] of Object.entries(change)) for (const [key, value] of Object.entries(fields)) if (key !== 'members') settings[group][key] = value === null ? defaults[group][key] : value
    changed()
    return ok({ settings, defaults })
  },
  listPlatforms: async () => {
    await new Promise((resolve) => setTimeout(resolve, 400))
    const on = (id) => members.some((m) => m.platform === id && m.binding)
    // ?none: a computer with nothing to bring in yet.
    if (query.has('none')) return ok({ platforms: [['claude', 'Claude'], ['codex', 'Codex'], ['agy', 'Antigravity'], ['dsh', 'DeepSeek Harness']].map(([platform, name]) => ({ platform, name, installed: false, connected: false, can_chat: false, can_act: false, sessions: [], problem: 'not_installed' })) })
    return ok({ platforms: [
      { platform: 'codex', name: 'Codex', installed: true, connected: on('codex'), can_chat: on('codex'), can_act: false, sessions: [], problem: null },
      { platform: 'claude', name: 'Claude', installed: true, connected: on('claude'), can_chat: on('claude'), can_act: false, sessions: [], problem: null, ...(on('claude') ? { plugin: 'installed' } : {}) },
      { platform: 'agy', name: 'Antigravity', installed: true, connected: false, can_chat: false, can_act: false, sessions: [], problem: null, desktop_link: desktopLink },
      ...(query.has('limited') ? [{ platform: 'workbuddy', name: 'WorkBuddy', installed: true, connected: false, can_chat: false, can_act: false, sessions: [], problem: null, opt_in: true, open_in: 'D:\\Pivoom\\WorkBuddy', desktop_link: { enabled: true, status: 'unavailable', reason: 'no_conversation', revision: 2 } }] : []),
      { platform: 'later', name: L('以后的平台', 'Future Platform'), installed: true, connected: false, can_chat: false, can_act: false, sessions: [], problem: 'unsupported_platform' },
      { platform: 'dsh', name: 'DeepSeek Harness', installed: false, connected: false, can_chat: false, can_act: false, sessions: [], problem: 'not_installed' },
    ] })
  },
  connectMember: async ({ platform, member_id }) => {
    await new Promise((resolve) => setTimeout(resolve, 600))
    const existing = member_id && find(members, 'member_id', member_id)
    if (existing) {
      Object.assign(existing, { state: 'ready', reason: null, tier: 'limited', binding: { title: L('枢间专用会话', 'Pivoom dedicated session'), exclusive: true, expires_at: ago(-365 * 1440) } })
      changed()
      return ok({ member_id: existing.member_id })
    }
    const base = { claude: 'Claude', codex: 'GPT' }[platform]
    if (!base) return fail('roundtrip_failed')
    const same = members.filter((who) => who.platform === platform).length
    const created = member(same ? next('mem_' + platform) : { claude: 'mem_claude', codex: 'mem_gpt' }[platform], same ? `${base}·${same + 1}` : base, platform, { tier: 'limited', quota: [{ window: 'fiveHours', used_percent: 5, observed_at: ago(0) }] })
    members.push(created)
    if (!spaces[0].member_ids.includes(created.member_id)) spaces[0].member_ids.push(created.member_id)
    changed('lobby')
    return ok({ member_id: created.member_id })
  },
  connectMembers: async ({ platforms }) => {
    const results = []
    for (const platform of platforms) { const result = await core.connectMember({ platform }); const one = { platform, ok: result.ok, error: result.error }; results.push(one); tell('joined', one) }
    return ok({ results })
  },
  renewMember: async ({ member_id }) => { find(members, 'member_id', member_id).binding.expires_at = ago(-365 * 1440); changed(); return ok() },
  disconnectMember: async ({ member_id }) => {
    const who = find(members, 'member_id', member_id)
    if (!confirm(L(`示例：断开 ${who.display_name}，正式版会弹系统确认框。确定吗？`, `Demo: disconnecting ${who.display_name} shows a system confirmation. Continue?`))) return fail('cancelled')
    Object.assign(who, { state: 'unavailable', reason: 'not_connected', tier: null, binding: null, quota: [] })
    changed()
    return ok()
  },
  dataInfo: async () => ok({ location: L('（示例）本机用户目录', '(Sample) Local user folder'), bytes: 18_400_000, process: { turns: processes.size, bytes: [...processes.values()].flat().reduce((sum, row) => sum + (row.text ?? row.summary).length * 3, 0) } }),
}

// ?showcase: clean screenshot preset where every member is online and only one approval awaits the user.
if (query.has('showcase')) {
  Object.assign(find(members, 'member_id', 'mem_deepseek'), { state: 'ready', reason: null })
  inbox = inbox.filter((item) => item.item_id === 'i1')
  for (const m of messages) if (m.ask?.state === 'open') m.ask.state = 'answered'
  const tPrint = find(board, 'item_id', 't_print')
  if (tPrint) tPrint.allowed = true
  const gList = find(board, 'item_id', 'g_list')
  if (gList) gList.state = 'active'
  const tTea = find(board, 'item_id', 't_tea')
  if (tTea) tTea.state = 'waiting'
  Object.assign(find(works, 'work_id', 'w_book2'), { state: 'planned', stuck: undefined, blocker: null })
  Object.assign(find(works, 'work_id', 'w_book5'), { state: 'planned', next_step: null, blocker: null })
  Object.assign(find(works, 'work_id', 'w_count'), { state: 'verified', takeover: false, blocker: null, verification: { state: 'verified', by_member_id: 'mem_claude', summary: L('上周开支已逐笔核对无误', 'Last week’s expenses checked and reconciled') } })
  Object.assign(find(works, 'work_id', 'w_bill'), { state: 'verified', check_stuck: undefined, verification: { state: 'verified', by_member_id: 'mem_claude', summary: L('两份账单合计已核对一致', 'Both bill totals match') } })
  for (const s of schedules) if (s.last_result === 'failed' || s.last_result === 'unsure') Object.assign(s, { enabled: true, next_run_at: ago(-600), last_result: 'delivered', last: ran('sent', 120, { sent_at: ago(120) }) })
}
// ?empty shows the first run; ?down shows the page while the core is away and back six seconds later.
if (query.has('empty')) { members.length = 0; messages.length = 0; inbox = []; memories = []; spaces.splice(1); spaces[0].member_ids = [] }
if (query.has('down')) {
  state = { status: 'connecting' }
  setTimeout(() => { state = { status: 'ready' }; tell('state', state) }, 6000)
}
// Levers for test/motion-check.cjs: what the core would otherwise bring about by itself.
const demo = {
  redraw: () => changed(),
  link: (status) => { state = { status }; tell('state', state) },
  arrive: (space_id, count, more = '') => { for (let i = 0; i < count; i += 1) messages.push(say(space_id, 'mem_claude', L(`第 ${demo.count += 1} 条，示例内容。${more}`, `Message #${demo.count += 1}, sample content. ${more}`), 0)); changed(space_id) },
  ask: () => { inbox.push({ item_id: next('i'), kind: 'decision', reason: 'connection_lost', space_id: 'lobby', member_id: 'mem_gpt', attempt_id: null, message_id: messages[0].message_id, created_at: ago(0) }); changed() },
  askHere: (space_id, member_id = members[0]?.member_id || 'mem_gpt') => { inbox.push({ item_id: next('i'), kind: 'approval', reason: 'permission_requested', space_id, member_id, attempt_id: next('x'), message_id: null, created_at: ago(0) }); tell('waiting', waiting()); changed() },
  askSession: (space_id, can_allow = true) => { const id = next('q'); inbox.push({ item_id: id, request_id: id, kind: 'session_access', space_id, member_id: 'mem_gpt', message_id: null, reason: L('照片改名的脚本在里面，接着改比重写快', 'The photo rename script is already in there—faster to reuse than rewrite'), key: 's4', platform: 'codex', title: L('给照片改名的小工具', 'Photo rename script'), cwd: L('D:\\示例\\照片', 'D:\\Sample\\Photos'), revision: 1, limits: ['platform_requests_only'], can_allow, created_at: ago(0) }); changed() },
  done: (id) => { inbox = inbox.filter((item) => item.item_id !== id); changed() },
  failNext: () => { failNext = true },
  count: 0,
}
const voice = {
  start() {
    let phase = 0
    let ended = false
    return {
      level() {
        if (ended) return 0
        phase += 0.6
        return Math.min(1, Math.max(0.14, 0.45 + 0.34 * Math.sin(phase) + 0.16 * Math.cos(phase * 2.1)))
      },
      async stop() {
        ended = true
        await new Promise((resolve) => setTimeout(resolve, 240))
        return { ok: true, text: L('把这三处地方按车程和预算排个表，周六早上出发。', 'Put the three destinations in a table by drive time and budget, departing Saturday morning.') }
      },
      cancel() { ended = true },
    }
  },
}
// Moves nothing: it only shows how each case looks. ?place=failed and ?place=left show the two that need a word.
const place = { root: L('C:\\（示例）\\Pivoom', 'C:\\(Sample)\\Pivoom'), usual: true, pending: null, failed: null, left: null, ...{ failed: { failed: 'not_enough_space' }, left: { root: L('E:\\枢间的数据', 'E:\\Pivoom-Data'), usual: false, left: L('D:\\旧的数据', 'D:\\Old-Data') } }[new URLSearchParams(location.search).get('place')] }
const dataPlace = {
  state: async () => ({ ...place }),
  move: async () => { place.pending = L('D:\\枢间的数据\\Pivoom-Data', 'D:\\Pivoom-Data\\Pivoom'); place.failed = null; return { ok: true } },
  drop: async () => { place.pending = null; place.failed = null; return { ok: true } },
  restart: async () => ({ ok: true }),
}
const filed = { dir: L('C:\\（示例）\\枢间档案', 'C:\\(Sample)\\Pivoom-Archive'), usual: true, there: true, left: null }
const archive = {
  state: async () => ({ ...filed }), open: async () => ({ ok: true }), trash: async () => ({ ok: true }),
  move: async (usual) => { Object.assign(filed, usual ? { dir: L('C:\\（示例）\\枢间档案', 'C:\\(Sample)\\Pivoom-Archive'), usual: true } : { dir: L('E:\\枢间档案', 'E:\\Pivoom-Archive'), usual: false }); return { ok: true } },
}
window.desktop = { shell: 'demo', appVersion: '0.1.0', openDataFolder: async () => ({ ok: true }), dataPlace, archive, core, demo, voice, privateMemory: true, showNamedFile: async () => ({ ok: true }) }
