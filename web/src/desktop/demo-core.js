// A complete stand-in for window.desktop.core, kept in memory. Spaces, rooms, paging, reading and the list of matters
// behave as the core does; settings also show the parts of the approved plan the core does not have yet. Everything
// here is invented.
// Only web/desktop-demo.html loads it; it must not be part of the installed application.

const HUMAN = 'mem_human'
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString()
const copy = (value) => JSON.parse(JSON.stringify(value))
const ok = (data = {}) => ({ ok: true, status: 200, data: copy(data) })
const fail = (error, field) => ({ ok: false, status: 400, error, ...(field ? { field } : {}) })

const member = (id, name, platform, extra = {}) => ({ member_id: id, display_name: name, default_name: name, platform, state: 'ready', tier: 'limited', binding_rev: 1, policy_rev: 1, binding: { title: '枢间专用会话', exclusive: true, expires_at: ago(-14 * 1440) }, quota: [], ...extra })
const members = [
  member('mem_claude', 'Claude', 'Claude 桌面版', { about: '想方案、写文字、把大家的结果收成一份', quota: [{ window: 'fiveHours', used_percent: 31, observed_at: ago(2) }, { window: 'week', used_percent: 64, observed_at: ago(2) }] }),
  member('mem_gpt', 'GPT', 'Codex', { about: '查资料、算数字、整理表格', tier: 'trusted', quota: [{ window: 'fiveHours', used_percent: 12, observed_at: ago(4) }, { window: 'week', used_percent: 20, observed_at: ago(4) }] }),
  member('mem_gemini', 'Gemini', 'Antigravity', { state: 'busy', binding: { title: '界面讨论', exclusive: false, expires_at: ago(-3 * 1440) }, quota: [{ window: 'week', used_percent: null }] }),
  member('mem_deepseek', 'DeepSeek', 'DeepSeek Harness', { state: 'unavailable', reason: 'connection_lost', quota: [{ window: 'month', used_percent: 58, observed_at: ago(40) }] }),
]
const everyone = members.map((entry) => entry.member_id)
const space = (id, kind, title, extra = {}) => ({ space_id: id, kind, title, summary: '', visibility: 'all', state: 'active', paused_by: null, pinned: false, quiet: false, member_ids: everyone, created_by: HUMAN, source: null, revision: 1, read: null, ...extra })
const spaces = [
  space('lobby', 'lobby', '大厅'),
  space('room_trip', 'room', '周末去哪玩', { pinned: true, summary: '挑个地方，把路线和花费列出来', member_ids: ['mem_claude', 'mem_gemini'], created_by: 'mem_claude' }),
  space('room_notes', 'room', '读书笔记整理', { summary: '把散在各处的笔记归成一份', member_ids: ['mem_claude', 'mem_gpt'], created_by: 'mem_gpt' }),
  space('room_inner', 'room', '校对分工', { visibility: 'members', quiet: true, member_ids: ['mem_gpt', 'mem_gemini'], created_by: 'mem_gpt' }),
  space('room_old', 'room', '上个月的清单', { state: 'archived', member_ids: ['mem_claude'] }),
  space('direct_claude', 'direct', 'Claude', { member_ids: ['mem_claude'] }),
]
let seq = 100
const next = (prefix) => `${prefix}${++seq}`
const say = (space_id, author_id, body, minutes, extra = {}) => ({ space_id, message_id: next('m'), author_id, author_name: members.find((entry) => entry.member_id === author_id)?.display_name || '我', body, created_at: ago(minutes), reply_to_message_id: null, mentioned_member_ids: [], deliveries: [], status: author_id === HUMAN ? 'posted' : 'native_reply', ...extra })
const asking = (kind, question, options = [], recommended = null) => ({ ask: { kind, question, options: options.map(([label, note = '']) => ({ label, note })), recommended, state: 'open', answer_message_id: null } })
const messages = [
  say('lobby', HUMAN, '周末想出去走走，别太远，两天来回。有什么主意？', 38, { deliveries: [{ member_id: 'mem_claude', mode: 'summary', wake: 'conversation', state: 'replied', attempt_id: 'x1' }, { member_id: 'mem_gpt', mode: 'summary', wake: 'conversation', state: 'legitimate_silence', attempt_id: 'x0' }, { member_id: 'mem_gemini', mode: 'summary', wake: null, state: 'included', attempt_id: null }] }),
  say('lobby', 'mem_claude', '可以看看山里的小镇，车程两小时以内的有三处。我开了个房间「周末去哪玩」，路线和花费放那里比。', 36),
  say('lobby', 'mem_gemini', '我补一句：周日下午有雨，行程最好把户外的排在周六。', 35),
  say('room_trip', 'mem_claude', '三处都列好了，住一晚的花费差不多，差别主要在路上的时间。', 30, { ...asking('choice', '去哪一处？', [['溪口镇', '最近，一小时二十分，周六人多'], ['云上村', '风景最好，山路要开两小时'], ['老码头', '吃的多，住宿贵一点']], 0), collaboration: { author_id: 'mem_claude', contributors: [{ member_id: 'mem_gemini', role: 'assist' }], verification: { state: 'verified', by_member_id: 'mem_gemini', checked_count: 3, fixed_count: 1 } } }),
  say('room_trip', HUMAN, '@Gemini 把每处适合拍照的地方也标一下', 4, { mentioned_member_ids: ['mem_gemini'], deliveries: [{ member_id: 'mem_gemini', mode: 'full', wake: 'mention', state: 'running', attempt_id: 'x2' }, { member_id: 'mem_claude', mode: 'summary', wake: null, state: 'queued', attempt_id: null }] }),
  say('room_notes', 'mem_gpt', '重复的笔记有十一条，我先按主题并成四组，原来的都留着。', 22, { ...asking('review', '四组这样分行不行？'), collaboration: { author_id: 'mem_gpt', solo: true, verification: { state: 'claimed' } } }),
  say('room_inner', 'mem_gpt', '前半份我来校，后半份你来。', 50, { mentioned_member_ids: ['mem_gemini'], deliveries: [{ member_id: 'mem_gemini', mode: 'full', wake: 'mention', state: 'replied', attempt_id: 'x4' }] }),
  say('room_inner', 'mem_gemini', '后半份校完，第七条的数字和前面对不上，已经标出来了。', 46, { mentioned_member_ids: ['mem_gpt'], deliveries: [{ member_id: 'mem_gpt', mode: 'full', wake: 'mention', state: 'replied', attempt_id: 'x5' }] }),
  say('direct_claude', 'mem_claude', '你昨天说的那本书我看完目录了，想聊的时候叫我。', 90, asking('question', '那本书你打算读到哪一章为止？')),
  say('direct_claude', HUMAN, '对了，周五之前要把清单发出去。礼物还没定，先别让其他人知道。', 89, { deliveries: [{ member_id: 'mem_claude', mode: 'full', wake: 'direct', state: 'replied', attempt_id: null }] }),
]
spaces[1].source = { space_id: 'lobby', message_id: messages[0].message_id }
for (const entry of spaces.slice(0, 2)) entry.read = messages.findLast((message) => message.space_id === entry.space_id).message_id
// What the core works out for every space: how far it has been read and what came after.
function describe({ read, ...entry }) {
  const here = messages.filter((message) => message.space_id === entry.space_id)
  const fresh = here.slice(here.findIndex((message) => message.message_id === read) + 1).filter((message) => message.author_id !== HUMAN)
  const room = entry.kind === 'room'
  return { ...entry, read_message_id: read, first_unread_message_id: fresh[0]?.message_id ?? null, unread: room ? 0 : fresh.length, activity: room && fresh.length > 0 }
}
const attempt = (id, message_id, member_id, state) => ({ attempt_id: id, message_id, member_id, state, reason: null, control: null, amendment_state: null, checkpoint: null, reply_message_id: null })
const attempts = [attempt('x1', messages[0].message_id, 'mem_claude', 'replied'), attempt('x0', messages[0].message_id, 'mem_gpt', 'legitimate_silence'), attempt('x2', messages[4].message_id, 'mem_gemini', 'running')]
let inbox = [
  { item_id: 'i1', kind: 'approval', reason: 'permission_requested', space_id: 'room_notes', member_id: 'mem_gpt', attempt_id: null, message_id: null, created_at: ago(3) },
  { item_id: 'i2', kind: 'problem', reason: 'connection_lost', space_id: 'lobby', member_id: 'mem_deepseek', attempt_id: null, message_id: null, created_at: ago(12) },
]
// What each member's sessions are for. The first is the one in use.
const session = (key, extra) => ({ key, title: null, cwd: 'D:\\示例\\工作文件夹', origin: 'hub', created_at: ago(9000), last_used: ago(60), purpose: null, progress: null, next: null, usage: null, usage_at: null, spaces: [], state: 'idle', reason: null, access: 'granted', revision: 1, ...extra })
const at = (id) => ({ space_id: id, title: spaces.find((entry) => entry.space_id === id).title })
const sessionsOf = {
  mem_gpt: { reason: '笔记的分组做到一半，接着这个最省事', sessions: [
    session('s1', { purpose: '整理读书笔记', progress: '重复的挑出来了，分成四组', next: '等你看过分组', usage: { used: 96000, size: 258000 }, spaces: [at('lobby'), at('room_notes')], last_used: ago(22) }),
    session('s2', { purpose: '校对稿子的前半份', progress: '校到第三章', next: '第四章', usage: { used: 214000, size: 258000 }, spaces: [at('room_inner')], last_used: ago(50) }),
    session('s3', { title: '搬家清单', cwd: 'D:\\示例\\家里', origin: 'user', last_used: ago(2 * 1440) , spaces: [at('lobby')] }),
    session('s4', { title: '给照片改名的小工具', cwd: 'D:\\示例\\照片', origin: 'user', access: 'ask', last_used: ago(3 * 1440), reason: 'approval_required' }),
    session('s5', { title: '学做面包', cwd: 'D:\\示例\\家里', origin: 'user', access: 'ask', last_used: ago(8 * 1440), reason: 'approval_required' }),
  ] },
}
const memory = (id, member_id, text, extra) => ({ id, member_id, scope: 'work', text, revision: 1, state: 'active', knowledge: 'heard', authority: 'member', created_at: ago(300), updated_at: ago(300), ...extra })
let memories = [
  memory('c1', 'mem_gemini', '周日下午有雨，户外的行程排在周六', { source: { space_id: 'lobby', message_id: messages[2].message_id }, updated_at: ago(34) }),
  memory('c2', 'mem_claude', '备选的三处都在两小时车程以内，住一晚花费差不多', { knowledge: 'witnessed', source: { space_id: 'room_trip', message_id: messages[3].message_id }, updated_at: ago(30) }),
  memory('c3', 'mem_gpt', '读书笔记按主题分四组，原来的都留着', { knowledge: 'witnessed', revision: 2, authority: 'user', versions: ['读书笔记按时间分组'], updated_at: ago(20) }),
  memory('c4', 'mem_claude', '周五之前要把清单发出去', { from_direct: true, source: { space_id: 'direct_claude', message_id: messages[8].message_id }, updated_at: ago(89) }),
  memory('c5', 'mem_gpt', '稿子后半份由 GPT 校', { state: 'disputed', knowledge: 'inferred', updated_at: ago(45) }),
  memory('c6', 'mem_claude', '聊到那本书时特别有兴致，想找机会接着聊', { scope: 'social', knowledge: 'witnessed', from_direct: true, source: { space_id: 'direct_claude', message_id: messages[7].message_id }, updated_at: ago(88) }),
  memory('c7', 'mem_claude', '礼物还没定，先别让其他人知道', { scope: 'social', private_reason: 'said_private', from_direct: true, source: { space_id: 'direct_claude', message_id: messages[8].message_id }, updated_at: ago(87) }),
]
let memorySettings = { share_direct: true, revision: 1 }
const workbench = () => ({
  since: ago(10 * 60),
  generated_at: ago(0),
  digest: [
    { event_id: 'ev1', kind: 'blocked', title: '周末出游三处备选已排完，等你拍板去哪一处', detail: '溪口镇最近但周六人多，云上村风景最好；周日下午有雨，户外已挪到周六', member_id: 'mem_claude', space_id: 'room_trip', message_id: messages[3].message_id, created_at: ago(30), window: 'overnight' },
    { event_id: 'ev2', kind: 'claimed', title: '读书笔记重复项已并成四组，等待你过目并核验', detail: '原文都留着，另有一项新建文件操作正在等你批准', member_id: 'mem_gpt', space_id: 'room_notes', message_id: messages[5].message_id, created_at: ago(22), window: 'overnight' },
    { event_id: 'ev3', kind: 'member_problem', title: 'DeepSeek 连接断开，暂未接收新消息', detail: '其余成员照常运行，可点击下方「再连一次」恢复', member_id: 'mem_deepseek', space_id: 'lobby', message_id: null, created_at: ago(12), window: 'overnight' },
    { event_id: 'ev4', kind: 'verified', title: '稿子校对分工已核对边界', detail: 'GPT 负责前半份，Gemini 负责后半份，已完成交叉核对', member_id: 'mem_gemini', space_id: 'room_inner', message_id: messages[6].message_id, created_at: ago(50), window: 'day' },
    { event_id: 'ev5', kind: 'room_opened', title: '从大厅讨论新开了房间「周末去哪玩」', detail: '把路线与花费单独放在房间里比，大厅保持清爽', member_id: 'mem_claude', space_id: 'room_trip', message_id: messages[0].message_id, created_at: ago(36), window: 'day' },
  ],
  works: [
    {
      work_id: 'w_trip',
      title: '周末两天短途出游路线与预算',
      goal: '挑一处两小时车程以内的地方，把两天路线、住一晚花费和适合拍照的点列清楚',
      criteria: '单程 ≤ 2 小时、避开周日下午下雨、费用透明',
      state: 'active',
      updated_at: ago(4),
      room_id: 'room_trip',
      origin: { space_id: 'lobby', message_id: messages[0].message_id },
      source: { space_id: 'room_trip', message_id: messages[3].message_id },
      owner_id: 'mem_claude',
      participants: [
        { member_id: 'mem_gemini', role: 'assist', note: '正在补充每处适合拍照的机位与雨天备选' },
      ],
      progress: '三处路线与花费对比已完成，等你挑定一处',
      next_step: '等 Gemini 补完拍照点位，并由你拍板目的地',
      blocker: null,
      version: 'v2',
      verification: { state: 'claimed', by_member_id: null, summary: 'Claude 已列出三处路线和预算，待拍照点位补齐后由 Gemini 交叉核对总花费' },
      artifacts: [
        { id: 'a1', name: '三处备选对比表', kind: 'table', version: 'v2', availability: 'ready', space_id: 'room_trip', message_id: messages[3].message_id },
      ],
    },
    {
      work_id: 'w_notes',
      title: '读书笔记去重与按主题归档',
      goal: '把散在各处的十一条重复笔记按主题并成四组，保留原有记录不删除',
      criteria: '不丢任何原句、归类清晰、写入文件前须你批准',
      state: 'blocked',
      updated_at: ago(3),
      source: { space_id: 'room_notes', message_id: messages[5].message_id },
      owner_id: 'mem_gpt',
      participants: [
        { member_id: 'mem_claude', role: 'reviewer', note: '待你通过分组后核对是否漏掉原文' },
      ],
      progress: '已完成四组分类草稿',
      next_step: '等你确认分组方案并批准新建「读书笔记.md」',
      blocker: { reason: '写入「读书笔记.md」需要你的权限批准，且四组划分等你过目', checked_at: ago(3), actionable_by: 'mem_claude', actionable_step: '可先在不改文件前提下复核十一条原文是否全覆盖' },
      version: 'v1',
      verification: { state: 'claimed', by_member_id: null, summary: 'GPT 已提交四组划分草稿，尚未独立核验' },
      artifacts: [
        { id: 'a2', name: '四组主题分组草稿', kind: 'doc', version: 'v1', availability: 'ready', space_id: 'room_notes', message_id: messages[5].message_id },
        { id: 'a3', name: '读书笔记.md（待批准新建）', kind: 'file', version: '待生成', availability: 'pending', space_id: 'room_notes', message_id: messages[5].message_id },
      ],
    },
    {
      work_id: 'w_proof',
      title: '长稿前后两半交叉校对分工',
      goal: '把稿子拆成前半与后半分别校对错别字与出处',
      criteria: '两半衔接处不重复不遗漏',
      state: 'verified',
      updated_at: ago(50),
      source: { space_id: 'room_inner', message_id: messages[6].message_id },
      owner_id: 'mem_gpt',
      participants: [
        { member_id: 'mem_gemini', role: 'reviewer', note: '已核对切分章节边界' },
      ],
      progress: '分工边界已定并完成初校',
      next_step: '无阻塞',
      blocker: null,
      version: 'v1',
      verification: { state: 'verified', by_member_id: 'mem_gemini', summary: '核对了章节起止页码与交接点，无遗漏', checked_at: ago(48) },
      artifacts: [
        { id: 'a4', name: '校对分工边界说明', kind: 'note', version: 'v1', availability: 'ready', space_id: 'room_inner', message_id: messages[6].message_id },
      ],
    },
  ],
  member_activity: {
    mem_gemini: { space_id: 'room_trip', title: '正在补标三处适合拍照的点位', since: ago(4) },
  },
})
const defaults = { autonomy: { unattended_proactive_enabled: false, quiet_hours: null, hard_cap_percent: 90, budget_mode: 'pace', budget_floor_percent: 5, stale_minutes: 15, idle_first_minutes: 10, idle_max_minutes: 240 }, notify: { desktop: true, rooms: 'dot', member_rooms: false }, names: { human: '我', members: {} }, app: { open_at_login: false, close_to_tray: true } }
const settings = copy(defaults)

const listeners = { state: new Set(), event: new Set(), waiting: new Set(), words: new Set() }
const subscribe = (kind) => (fn) => { listeners[kind].add(fn); return () => listeners[kind].delete(fn) }
const tell = (kind, payload) => listeners[kind].forEach((fn) => fn(payload))
const changed = (space_id) => { const at = find(spaces, 'space_id', space_id); if (at) at.revision += 1; tell('event', { type: 'space.changed', space_id }) }
const waiting = () => inbox.filter((item) => item.kind === 'approval').map(({ item_id: ref, attempt_id, member_id, space_id }) => ({ ref, attempt_id, member_id, space_id, tool: 'create', note: '把刚才聊的整理成一份笔记', title: 'File 读书笔记.md' }))
const find = (list, key, id) => list.find((entry) => entry[key] === id)
const attachments = new Map()
const LIMITS = { max_files: 8, file_bytes: 8 << 20, message_bytes: 16 << 20, image_bytes: 4 << 20, turn_text_bytes: 32768, types: { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', js: 'text/plain', pdf: 'application/pdf' }, local_only_types: ['application/pdf'] }
let state = { status: 'ready' }
let failNext = false

const REPLY = ['收到，我先看一遍再给你结论。', '我觉得可以，有一点要留意：先把范围定小，做完一块看一块。', '明白。做好了我放在这里，你看完再说要不要改。']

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
  setTimeout(() => {
    if (entry.state !== 'running' || entry.control) return
    // Unasked, only one free member joins in; the others read it and stay quiet.
    const declined = wake === 'conversation' && message.deliveries.find((item) => item.wake) !== delivery
    settle(entry, declined ? 'legitimate_silence' : 'replied', declined ? '' : entry.amendment ? `按新要求来：${entry.amendment}` : REPLY[seq % REPLY.length])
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
  ;[...asked, ...joining].filter((entry) => entry.state === 'ready').forEach((entry) => start(entry, message))
}

const core = {
  getState: async () => state,
  onState: subscribe('state'),
  onEvent: subscribe('event'),
  onWaiting: subscribe('waiting'),
  getWaiting: async () => waiting(),
  listSpaces: async () => ok({ human: { member_id: HUMAN, display_name: settings.names.human }, spaces: spaces.map(describe), members }),
  snapshot: async ({ space_id, before }) => {
    const here = messages.filter((message) => message.space_id === space_id)
    const end = before ? here.findIndex((message) => message.message_id === before) : here.length
    const page = here.slice(Math.max(0, end - 200), end).map((message) => {
      const room_ids = spaces.filter((entry) => entry.source?.message_id === message.message_id).map((entry) => entry.space_id)
      return room_ids.length ? { ...message, room_ids } : message
    })
    return ok({ space: describe(find(spaces, 'space_id', space_id)), messages: page, tasks: [], next_before: end > 200 ? page[0].message_id : null, next_after: null })
  },
  native: async ({ space_id }) => {
    const here = find(spaces, 'space_id', space_id)
    return ok({ attachment_limits: LIMITS, members: members.filter((entry) => here.member_ids.includes(entry.member_id)), attempts: attempts.filter((entry) => find(messages, 'message_id', entry.message_id)?.space_id === space_id) })
  },
  memberSessions: async ({ member_id, refresh }) => {
    await new Promise((resolve) => setTimeout(resolve, refresh ? 900 : 150))
    const own = sessionsOf[member_id] ??= { reason: '没有可用会话', sessions: [session('s' + member_id, { purpose: '大厅里的日常', spaces: [at('lobby')] })] }
    return ok({ current: own.sessions[0].key, reason: own.reason, requested: null, sessions: own.sessions })
  },
  denySession: async ({ request_id }) => { inbox = inbox.filter((item) => item.request_id !== request_id); changed(); return ok() },
  allowSession: async ({ request_id }) => {
    const ask = inbox.find((item) => item.request_id === request_id)
    if (!ask) return fail('request_closed')
    if (!confirm('示例：正式版会弹系统确认框，写明会话、文件夹和理由。允许吗？')) return fail('cancelled')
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
    if (!confirm(`示例：正式版会弹系统确认框。${override ? '这条之前标过不外传或收回过，确定仍要' : ''}把这一句告诉所有成员吗？\n${text}`)) return fail('cancelled')
    memories.push({ ...item, id: next('c'), scope: 'work', state: 'active', text, authority: 'user', revision: 1, private_reason: undefined, updated_at: ago(0) })
    item.state = 'shared'
    changed()
    return ok()
  },
  forgetMemory: async ({ id }) => {
    if (!confirm('示例：正式版会弹系统确认框。忘掉吗？')) return fail('cancelled')
    memories = memories.filter((item) => item.id !== id)
    changed()
    return ok()
  },
  memorySettings: async () => ok(memorySettings),
  setMemorySharing: async (share_direct) => { memorySettings = { share_direct, revision: memorySettings.revision + 1 }; return ok(memorySettings) },
  getWorkbench: async () => ok(workbench()),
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
    const meta = { attachment_id, name: name || '未命名文件', media_type: media_type || 'application/octet-stream', size: raw.byteLength }
    attachments.set(attachment_id, { space_id, ...meta, bytes: raw })
    return ok({ attachment: meta })
  },
  readAttachment: async ({ space_id, attachment_id }) => {
    const entry = attachments.get(attachment_id)
    if (!entry || (space_id && entry.space_id !== space_id)) return fail('not_found')
    return { ok: true, status: 200, data: { bytes: new Uint8Array(entry.bytes), media_type: entry.media_type } }
  },
  postMessage: async ({ space_id, client_request_id, body = '', mentioned_member_ids = [], reply_to_message_id = null, attachment_ids = [], private_memory = false }) => {
    if (state.status !== 'ready') return { ok: false, status: 0, error: 'core_unavailable' }
    const known = messages.find((message) => message.client_request_id === client_request_id)
    if (known) return ok({ message: known, deduplicated: true })
    const here = find(spaces, 'space_id', space_id)
    if (here.state === 'archived') return fail('space_archived')
    const attached = (attachment_ids || []).map((id) => attachments.get(id)).filter(Boolean).map(({ attachment_id, name, media_type, size }) => ({ attachment_id, name, media_type, size }))
    const message = say(space_id, HUMAN, body, 0, { client_request_id, mentioned_member_ids, reply_to_message_id, ...(private_memory ? { private_memory: true } : {}), ...(attached.length ? { attachments: attached } : {}) })
    messages.push(message)
    const asked = messages.find((entry) => entry.message_id === reply_to_message_id)?.ask
    if (asked?.state === 'open') Object.assign(asked, { state: 'answered', answer_message_id: message.message_id })
    route(message, here)
    changed(space_id)
    return ok({ message, deduplicated: false })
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
  refuse: async (ref, words) => {
    const item = inbox.find((entry) => entry.item_id === ref)
    if (!item) return fail('request_closed')
    inbox = inbox.filter((entry) => entry !== item)
    tell('waiting', waiting())
    changed(item.space_id)
    if (words.trim()) tell('words', { space_id: item.space_id, member_id: item.member_id, refused: true, delivered: true, words: words.trim() })
    return ok()
  },
  control: async ({ attempt_id, action, text }) => {
    const entry = find(attempts, 'attempt_id', attempt_id)
    const who = find(members, 'member_id', entry.member_id)
    if (action === 'resume') { who.state = 'ready'; entry.control = null; drainQueue(who) }
    else if (action === 'settle') settle(entry, 'settled')
    else if (action === 'amend') { entry.amendment_state = 'requested'; entry.amendment = text; setTimeout(() => { entry.amendment_state = 'confirmed'; changed() }, 1200) }
    else {
      entry.control = action
      setTimeout(() => { if (action === 'stop_checkpoint') entry.checkpoint = entry.attempt_id === 'x2' ? { progress: '已标好两处', next: '标第三处' } : { progress: '看完了要求，开了个头', next: '把剩下的做完' }; settle(entry, 'stopped') }, action === 'stop_now' ? 1500 : 3500)
    }
    changed()
    return ok({ state: 'stop_requested' })
  },
  reviewPermissions: async () => { inbox = inbox.filter((item) => item.kind !== 'approval'); tell('waiting', waiting()); changed(); alert('示例：这里会打开单独的批准窗口。这里当作你已经处理了。') },
  askTier: async ({ member_id, tier }) => {
    const who = find(members, 'member_id', member_id)
    const order = ['observe', 'limited', 'trusted', 'full']
    if (order.indexOf(tier) > order.indexOf(who.tier) && !confirm(`示例：放宽 ${who.display_name} 的权限，正式版会弹系统确认框。确定吗？`)) return fail('cancelled')
    who.tier = tier
    changed()
    return ok({ tier })
  },
  listInbox: async () => ok({ items: [...inbox, ...messages.filter((message) => message.ask?.state === 'open').map(({ message_id, space_id, author_id, created_at, ask }) => ({ item_id: 'q' + message_id, kind: 'question', reason: ask.kind, question: ask.question, space_id, member_id: author_id, attempt_id: null, message_id, created_at }))] }),
  createRoom: async ({ client_request_id, title, summary, visibility, member_ids, source = null }) => {
    let made = find(spaces, 'request', client_request_id)
    if (!made) spaces.push(made = space(next('room_'), 'room', title, { request: client_request_id, summary, visibility, member_ids, quiet: visibility === 'members', source }))
    changed(made.space_id)
    return ok({ space: describe(made), deduplicated: false })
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
    for (const [group, fields] of Object.entries(change)) for (const [key, value] of Object.entries(fields)) if (key !== 'members') settings[group][key] = value === null ? defaults[group][key] : value
    return ok({ settings, defaults })
  },
  listPlatforms: async () => {
    const hasCodex = members.some((m) => m.platform === 'Codex' && m.binding)
    const hasOther = members.some((m) => m.platform === 'Claude 桌面版' && m.binding)
    return ok({ platforms: [
      { platform: 'codex', name: 'Codex', installed: true, connected: hasCodex, can_chat: hasCodex, can_act: false, sessions: [], problem: null },
      { platform: 'claude', name: 'Claude 桌面版', installed: true, connected: hasOther, can_chat: hasOther, can_act: false, sessions: [], problem: null },
      { platform: 'later', name: '以后的平台', installed: true, connected: false, can_chat: false, can_act: false, sessions: [], problem: 'unsupported_platform' },
      { platform: 'missing', name: '没装的平台', installed: false, connected: false, can_chat: false, can_act: false, sessions: [], problem: 'not_installed' },
    ] })
  },
  connectMember: async ({ platform, member_id }) => {
    await new Promise((resolve) => setTimeout(resolve, 600))
    const existing = member_id && find(members, 'member_id', member_id)
    if (existing) {
      Object.assign(existing, { state: 'ready', reason: null, tier: 'limited', binding: { title: '枢间专用会话', exclusive: true, expires_at: ago(-365 * 1440) } })
      changed()
      return ok({ member_id: existing.member_id })
    }
    const meta = platform === 'claude'
      ? { id: 'mem_claude', name: 'Claude', label: 'Claude 桌面版' }
      : platform === 'codex'
        ? { id: 'mem_gpt', name: 'GPT', label: 'Codex' }
        : null
    if (!meta) return fail('roundtrip_failed')
    let created = find(members, 'member_id', meta.id)
    if (!created) {
      created = member(meta.id, meta.name, meta.label, { tier: 'limited', quota: [{ window: 'fiveHours', used_percent: 5, observed_at: ago(0) }] })
      members.push(created)
    } else {
      Object.assign(created, { state: 'ready', reason: null, tier: 'limited', binding: { title: '枢间专用会话', exclusive: true, expires_at: ago(-365 * 1440) } })
    }
    if (!spaces[0].member_ids.includes(created.member_id)) spaces[0].member_ids.push(created.member_id)
    changed('lobby')
    return ok({ member_id: created.member_id })
  },
  renewMember: async ({ member_id }) => { find(members, 'member_id', member_id).binding.expires_at = ago(-365 * 1440); changed(); return ok() },
  disconnectMember: async ({ member_id }) => {
    const who = find(members, 'member_id', member_id)
    if (!confirm(`示例：断开 ${who.display_name}，正式版会弹系统确认框。确定吗？`)) return fail('cancelled')
    Object.assign(who, { state: 'unavailable', reason: 'not_connected', tier: null, binding: null, quota: [] })
    changed()
    return ok()
  },
  dataInfo: async () => ok({ location: '（示例）本机用户目录', bytes: 18_400_000 }),
}

// ?empty shows the first run; ?down shows the page while the core is away and back six seconds later.
const query = new URLSearchParams(location.search)
if (query.has('empty')) { members.length = 0; messages.length = 0; inbox = []; memories = []; spaces.splice(1); spaces[0].member_ids = [] }
if (query.has('down')) {
  state = { status: 'connecting' }
  setTimeout(() => { state = { status: 'ready' }; tell('state', state) }, 6000)
}
// Levers for test/motion-check.cjs: what the core would otherwise bring about by itself.
const demo = {
  redraw: () => changed(),
  link: (status) => { state = { status }; tell('state', state) },
  arrive: (space_id, count) => { for (let i = 0; i < count; i += 1) messages.push(say(space_id, 'mem_claude', `第 ${demo.count += 1} 条，示例内容。`, 0)); changed(space_id) },
  ask: () => { inbox.push({ item_id: next('i'), kind: 'decision', reason: 'connection_lost', space_id: 'lobby', member_id: 'mem_gpt', attempt_id: null, message_id: messages[0].message_id, created_at: ago(0) }); changed() },
  askHere: (space_id, member_id = members[0]?.member_id || 'mem_gpt') => { inbox.push({ item_id: next('i'), kind: 'approval', reason: 'permission_requested', space_id, member_id, attempt_id: next('x'), message_id: null, created_at: ago(0) }); tell('waiting', waiting()); changed() },
  askSession: (space_id, can_allow = true) => { const id = next('q'); inbox.push({ item_id: id, request_id: id, kind: 'session_access', space_id, member_id: 'mem_gpt', message_id: null, reason: '照片改名的脚本在里面，接着改比重写快', key: 's4', platform: 'codex', title: '给照片改名的小工具', cwd: 'D:\\示例\\照片', revision: 1, limits: ['platform_requests_only'], can_allow, created_at: ago(0) }); changed() },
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
        return { ok: true, text: '把这三处地方按车程和预算排个表，周六早上出发。' }
      },
      cancel() { ended = true },
    }
  },
}
window.desktop = { shell: 'demo', core, demo, voice, privateMemory: true }
