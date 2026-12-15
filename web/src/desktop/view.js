// Plain-language wording for core states. Pure functions, no DOM, so Node can test them.
// Never claim more than the core reports: a request to stop is not "stopped".
import { stripMarkdown } from './markdown.js'

const CORE = {
  connecting: '正在启动本机核心…',
  ready: '本机核心运行中',
  stopped: '本机核心没有运行。右键托盘图标可以重新启动。',
}
const STOPPED = {
  already_running: '枢间的核心已经在另一处运行。先退出那一个，再从托盘重新启动。',
  migration_failed: '打不开本机数据，原来的文件没有动。先不要反复重启。',
  memory_in_repository: '枢间的数据文件夹在一个 Git 仓库里，记忆可能被误传出去，所以没有启动。把那个仓库移到别处，再重新打开枢间。',
}

export function coreText({ status, error } = {}) {
  return (status === 'stopped' && STOPPED[error]) || CORE[status] || CORE.connecting
}

const MEMBER = { loading: '连接中', ready: '可以聊', busy: '正在忙', paused: '已叫停', unknown: '待确认', unavailable: '连不上' }
const REASON = { expired: '授权到期', not_connected: '没有接入', platform_unavailable: '没找到平台' }
export const memberState = (binding) => (binding ? REASON[binding.reason] || MEMBER[binding.state] || '状态不明' : '没有接入')

const UNAVAILABLE = {
  expired: (name) => `${name} 的接入授权到期了，续上以后接着聊，之前聊的都还在`,
  invalid_binding: (name) => `${name} 的接入设置不对，要断开后重新接入`,
  binding_conflict: (name) => `${name} 的接入有变化，但之前还有一件事没弄清结果。先处理那一条，再重新打开枢间`,
  load_failed: (name) => `没能打开 ${name} 的会话。确认平台能用，再点「再连一次」`,
  native_permission_mismatch: (name) => `${name} 那边实际的权限和你选的档位对不上，先不给派活。重新打开枢间会再核对一次`,
  not_connected: (name) => `${name} 没有接入，收不到消息。说过的话都还在`,
  platform_unavailable: (name) => `这台电脑上没找到 ${name} 用的平台。装好以后重新打开枢间`,
  connection_lost: (name) => `和 ${name} 的连接断了。点「再连一次」，接着用原来的会话`,
}
const BROKEN = new Set(['load_failed', 'connection_lost'])
export const canReconnect = (member) => member?.state === 'unavailable' && BROKEN.has(member.reason)

const WITHHELD = {
  mixed: '中间混进了别处来的内容，分不清哪句是给这里的',
  invalid_answer: '答复的格式对不上，没法确认是给这里的',
  change_unconfirmed: '没法确认对方按你的新要求改过',
  no_outward_answer: '对方没有写出正式答复',
  answer_too_long: '答复太长，超过了能转的上限',
  completed_before_cancel: '你叫停时已经做完了',
}
const ENDED = { max_tokens: '写到了长度上限', max_turn_requests: '步数用完了', refusal: '对方拒绝了这次请求', platform_failed: '平台报错，没做完', approval_incomplete: '有一项操作没有获准' }

const ACTIVE = new Set(['submitted', 'running'])

// { text, warn, actions } for one attempt, or null when the reply itself already says it all.
export function attemptView(attempt, name) {
  const { state, reason, control, amendment_state: amended, checkpoint } = attempt
  if (ACTIVE.has(state)) {
    let text = state === 'running' ? `${name} 正在处理` : `已交给 ${name}，等待开始`
    if (amended === 'requested') text += '。新要求已递过去，还没确认收到'
    if (amended === 'unconfirmed') text += '。新要求没能确认送到'
    if (control === 'stop_now') return { text: `已要求 ${name} 立刻停，等对方确认`, actions: [] }
    if (control === 'stop_checkpoint') return { text: `${name} 正在收尾，到检查点就停`, actions: ['stop_now'] }
    return { text, warn: amended === 'unconfirmed', actions: ['amend', 'stop_checkpoint', 'stop_now'] }
  }
  const saved = checkpoint ? ` 进度：${checkpoint.progress}。下一步：${checkpoint.next}` : ''
  // control is cleared when the user lets the member go on. That alone never redoes what was stopped, so ask for it.
  if (state === 'stopped' && control) return { text: `已停下。${saved}`.trim(), actions: [] }
  if (state === 'stopped') return { text: checkpoint ? `上次停在这里。${saved}` : `${name} 当时被你叫停，这件没有做完`, next: checkpoint?.next, actions: ['go_on'] }
  if (state === 'legitimate_silence') return { text: `${name} 看过了，选择不回复`, actions: [] }
  if (state === 'withheld' && attempt.reply_message_id) return { text: `${name} 的答复已经转过来，但没说明停在哪一步`, actions: [] }
  if (state === 'withheld') return { text: `没有把 ${name} 的输出转过来：${WITHHELD[reason] || '没法确认那是给这里的答复'}。可以到对应的平台窗口里看。`, warn: true, actions: [] }
  if (state === 'ended_without_reply' && reason === 'approval_declined') return { text: `有一项操作没有获准，${name} 就停在这里了。想换个做法，直接告诉它。`, actions: [] }
  if (state === 'ended_without_reply') return { text: `${name} 结束了，但没有正式答复：${ENDED[reason] || '平台没有说明'}。需要的话可以再发一条。`, warn: true, actions: [] }
  if (state === 'settled') return { text: '你确认过不等了。之后就算有答复，也不会再转过来。', actions: [] }
  if (state === 'unknown_outcome') return { text: `不确定 ${name} 有没有做完。先到对应的平台窗口看一眼，别急着重发。看过之后可以选「不等了」，枢间就不再等这一条，也不会重发。`, warn: true, actions: ['settle'] }
  if (reason === 'redacted') return { text: '答复里有像密码或密钥的内容，已经遮住。原文在对应的平台窗口里。', actions: [] }
  return null
}

// Why a member cannot take part right now; '' when it can, or is merely busy (messages queue for it).
export function memberProblem(member) {
  const name = member.display_name
  if (member.state === 'paused') return `你叫停了 ${name}，恢复后才接新消息`
  if (member.state === 'unknown') return `${name} 上一件事的结果还没弄清，看过那条再继续`
  if (member.state === 'unavailable') return (UNAVAILABLE[member.reason] || (() => `现在连不上 ${name}`))(name)
  return ''
}

const names = (list) => list.map((member) => member.display_name).join('、')

// One line under the input: who will see this message. The core decides; the page only explains the approved rule.
export function routeText(space, members, mentioned, { away = [], outside = [], quoted = null, files = null, privateOnly = false } = {}) {
  const route = routeOf(space, members, mentioned, { away, outside, quoted, privateOnly })
  if (!files || !members.length || space?.state === 'archived') return route
  // Only those who get the full text get what is attached.
  const readers = space.kind === 'direct' ? members : mentioned.length ? mentioned : quoted ? [quoted] : []
  if (!readers.length) return '附件只传给 @ 到的成员。想让谁看，就 @ 谁'
  const blind = files.images ? readers.filter((member) => member.image_input === false) : []
  return blind.length ? `${names(blind)} 现在用的模型看不了图片，只知道有附件` : route
}

function routeOf(space, members, mentioned, { away, outside, quoted, privateOnly }) {
  if (!space) return ''
  if (space.state === 'archived') return '这个房间已归档，只能看。重新打开后才能说话。'
  if (space.kind === 'direct') return members.length ? (privateOnly ? `只发给 ${names(members)}，不会记进大家共享的记忆` : `只发给 ${names(members)}`) : ''
  const missed = [away.length ? `${names(away)} 现在连不上` : '', outside.length ? `会请 ${names(outside)} 进来，对方进来以后才看得到` : ''].filter(Boolean).join('。')
  if (!members.length) return missed || '这里还没有能说话的成员，消息会先留在这里'
  if (mentioned.length) return `请 ${names(mentioned)} 看全文${mentioned.length < members.length ? '，其他成员只收到一行摘要' : ''}${missed && '。' + missed}`
  if (missed) return missed
  if (quoted) return `${quoted.display_name} 会先看到，其他成员收到一行摘要`
  return members.length === 1 ? `${names(members)} 会看到，回不回由对方决定` : '没有 @ 谁，空闲的成员会看到，想接话就接'
}

// Asked of this member directly, so staying quiet deserves a word. Anyone else may simply not join in.
const ADDRESSED = new Set(['mention', 'owner', 'direct'])

// Why a member with something to do is not at it yet. It goes on by itself.
const WAIT = {
  busy: (name) => `${name} 要用的会话还在忙，空下来就看`,
  session_unavailable: (name) => `${name} 要用的会话现在打不开，过一会儿会再试`,
  quota_exhausted: (name) => `${name} 的额度用完了，刷新后接着看`,
}

const HELD = {
  busy: (name) => `${name} 正忙，这条排着，忙完就看`,
  paused: (name) => `你叫停了 ${name}，恢复后会看到这条`,
  unknown: (name) => `${name} 上一件事的结果还没弄清，看过那条后才会看到这条`,
  unavailable: (name) => `${name} 现在连不上，连上后再转过去`,
}

const TOGETHER = (name) => `${name} 会和下面那条一起看`
const SEEN = (name) => `${name} 看过了`
const PASSED = (name) => `${name} 看过了，没有接`

// Rows shown under a message: only members this message woke (wake). Others just find it in their inbox,
// which stays in the detail page. messages and members are those of the same space.
export function deliveryRows(message, { attempts, messages, members, nameOf, human, outside = [], offline = false }) {
  if (message.status !== 'posted') return []
  const rows = []
  // Members in the same situation share one line, and whoever has read it still says so: a hint never just disappears.
  const lines = new Map()
  const join = (words, name) => {
    if (!lines.has(words)) { lines.set(words, []); rows.push({ words, actions: [] }) }
    lines.get(words).push(name)
  }
  for (const { member_id, wake, state, attempt_id } of message.deliveries) {
    if (!wake) continue
    const name = nameOf(member_id)
    const attempt = attempt_id && attempts.find((item) => item.attempt_id === attempt_id)
    if (attempt) {
      // Several messages can share one attempt; only the newest one carries its progress and buttons.
      const newest = messages.findLast((item) => item.deliveries?.some((entry) => entry.attempt_id === attempt_id && entry.wake))
      if (newest === message && attempt.approval_reason === 'approval_incomplete') {
        rows.push({ text: `${name} 有一项操作的权限申请没法完整、安全地显示，已经自动拒绝。具体内容到对应的平台窗口里看。`, warn: true, actions: [] })
      }
      if (newest === message && attempt.approval_reason === 'permission_hook_waiting') {
        rows.push({ text: `${name} 的权限申请先交给了你电脑上的另一个工具，枢间还没收到。请到那个工具里处理。`, warn: true, actions: [] })
      }
      if (newest !== message) {
        if (ACTIVE.has(attempt.state)) join(TOGETHER, name)
        else if (['replied', 'legitimate_silence'].includes(attempt.state)) join(SEEN, name)
        else rows.push({ text: `${name} 把这条和下面那条放在一起处理，结果见下面`, actions: [] })
      } else if (offline && ACTIVE.has(attempt.state)) {
        // Away from the core nobody knows whether this is still going on.
        rows.push({ text: `${name} 现在的进展，要等核心恢复后才知道`, actions: [] })
      } else if (attempt.state === 'legitimate_silence' && !ADDRESSED.has(wake)) {
        join(PASSED, name)
      } else {
        const view = attemptView(attempt, name)
        const again = view?.actions.includes('go_on') && messages.some((item) => item.status === 'posted' && item.reply_to_message_id === message.message_id && item.deliveries?.some((entry) => entry.member_id === member_id && entry.wake))
        if (again) rows.push({ text: `${name} 当时停在这里，后来接着做了，见下面`, actions: [] })
        else if (view) rows.push({ ...view, attempt_id, member_id, message_id: message.message_id })
      }
    } else if (state === 'queued') {
      const who = members.find((item) => item.member_id === member_id)
      const held = WAIT[who?.session_wait] || HELD[who?.state]
      if (held) join(held, name)
    } else if (state === 'blocked' && message.author_id && human && message.author_id !== human) rows.push({ text: `没有转给 ${name}：当时房间暂停了，或者对方的接入断开过`, actions: [] })
    else if (state === 'blocked') rows.push({ text: `没有转给 ${name}：对方的接入断开过，这条不再适用。需要的话再说一次。`, warn: true, actions: [] })
  }
  rows.push(...missedFiles(message, nameOf))
  for (const row of rows) if (row.words) { row.text = row.words(lines.get(row.words).join('、')); delete row.words }
  for (const id of message.mentioned_member_ids) {
    if (!message.deliveries.some((entry) => entry.member_id === id)) rows.push(outside.includes(id) ? { text: `已经请 ${nameOf(id)} 进来，对方进来以后才看得到`, actions: [] } : { text: `这条没有转给 ${nameOf(id)}：对方当时用不了，或者还没进来`, warn: true, actions: [] })
  }
  if (!message.deliveries.length && !message.mentioned_member_ids.length) rows.push({ text: '当时没有能看的成员，这条留在这里', actions: [] })
  return rows
}

const LEFT_OUT = { image_unsupported: '用的模型看不了图片', image_unknown: '没法确认能不能收图片', image_limit: '图片太大或太多', text_limit: '文字太长', local_only: '这类文件只留在这里', attachment_missing: '文件已经不在了' }
// Who was not given what is attached, once the core has put the message together. That something was put in is no proof
// that the platform took it, so nothing is claimed then.
function missedFiles(message, nameOf) {
  const told = (message.deliveries || []).filter((entry) => entry.attachment_inputs?.length)
  const reasons = (entry) => [...new Set(entry.attachment_inputs.filter((input) => input.mode === 'omitted').map((input) => input.reason))]
  const rows = told.filter((entry) => entry.mode === 'full' && reasons(entry).length).map((entry) => ({ text: `附件没有全部传给 ${nameOf(entry.member_id)}：${reasons(entry).map((reason) => LEFT_OUT[reason] || '没有说明原因').join('，')}`, warn: true, actions: [] }))
  const others = told.filter((entry) => entry.mode !== 'full' && entry.wake)
  if (others.length && !told.some((entry) => entry.mode === 'full')) rows.push({ text: `${others.map((entry) => nameOf(entry.member_id)).join('、')} 只知道有附件，没收到内容。想让谁看，就引用这条并 @ 谁`, actions: [] })
  return rows
}

const STEP = { submitted: '已交过去', running: '正在处理', replied: '已回复', legitimate_silence: '看过，没有回', withheld: '答复没有转过来', ended_without_reply: '结束了，没有答复', stopped: '已停下', unknown_outcome: '结果不明', settled: '你了结了', included: '已经转过去', blocked: '没有转' }
export function deliveryDetail({ mode, wake, state }) {
  const got = mode === 'full' ? '全文' : mode === 'duty' ? '一行摘要，请对方看看要不要接' : wake ? '一行摘要，想接话就接' : '一行摘要，下次轮到对方时一起看到'
  return { got, step: state === 'queued' ? (wake ? '排着' : '还没看到') : STEP[state] || '不明' }
}

export const TIERS = [
  { id: 'observe', name: '观察', short: '只能看', opens: '读取和搜索', asks: '', blocks: '其他操作都不放行，也不来问你' },
  { id: 'limited', name: '受限', short: '改动前先问你', opens: '读取和搜索', asks: '改文件、联网，还有来申请的命令，每次都问你', blocks: '' },
  { id: 'trusted', name: '信任', short: '工作文件夹里放手改', opens: '读取和搜索；在工作文件夹里新建和修改', asks: '删除、移动、联网、文件夹以外的操作，还有来申请的命令，每次都问你', blocks: '' },
  { id: 'full', name: '完全', short: '不再问你', opens: '所有操作，包括删除和运行命令；每次都留记录', asks: '', blocks: '' },
]
export const tierName = (id) => TIERS.find((tier) => tier.id === id)?.name || '没读到'

const PLATFORM = { agy: 'Antigravity', codex: 'Codex', claude: 'Claude', dsh: 'DeepSeek Harness' }
export const platformName = (id) => PLATFORM[id] || id

const SANDBOX = { 'read-only': '只读', 'workspace-write': '能改工作文件夹', 'danger-full-access': '完全放开', 'external-sandbox': '由别的沙箱管' }
// What the platform itself reports to be in force, next to the tier the user chose. Never fill gaps from the tier.
export function nativeText({ platform, native_permissions: native, tier_pending: pending, state }) {
  const name = platformName(platform) || '对方的平台'
  if (pending) return state === 'busy' ? '换档要等手上这件做完才生效，这件仍按原来的权限做。不想等就点「立刻停」。' : '正在按新档位重新连接，核对好才接新消息。'
  if (platform === 'codex') {
    if (!native) return `还没读到 ${name} 实际用的权限。`
    if (native.status !== 'verified') return `对不上：${name} 实际是「${SANDBOX[native.sandbox] || '没读到'}」，和你选的档位不一样。`
    return native.applied_tier === 'full' ? `已核对：${name} 正在完全放开运行，不会来问你。`
      : `已核对：${name} 按只读、不联网运行。只读的命令直接运行；${native.applied_tier === 'observe' ? '要改文件或联网，一律不放行' : '要改文件或联网，先来申请'}。${native.asks === 'other_tool' ? '申请会先交给你电脑上的另一个工具。' : ''}`
  }
  if (native?.asks === 'always') return `${name} 每次改文件、运行命令前都先来问枢间，按你选的档位处理。`
  if (native?.asks === 'outside_folder') return `这是你自己的会话：它那个文件夹里的文件，${name} 会直接改，不来问。运行命令、联网和动别处的文件才会来申请。想每次都问，在聊天里让对方换到枢间开的会话。`
  const mode = native?.mode ? `现在用的是自己的「${native.mode}」模式` : '没读到现在用的是哪种模式'
  return `档位只管来问枢间的操作，传不进 ${name}。${name} ${mode}，在那边已经放行的，枢间看不到，也拦不住。`
}

const WINDOW = { fiveHours: '5 小时', week: '本周', month: '本月' }
export function quotaText(entry) {
  const label = WINDOW[entry.window] || entry.window || '用了多少'
  if (!Number.isFinite(entry.used_percent)) return { label, value: '没读到', percent: null, at: '' }
  return { label, value: `已用 ${Math.round(entry.used_percent)}%`, percent: Math.min(100, Math.max(0, entry.used_percent)), at: entry.observed_at ? `${timeText(entry.observed_at)} 读到` : '' }
}

const ASKS = { read: '读取', search: '搜索', create: '新建文件', edit: '修改文件', delete: '删除', move: '移动', file_change: '改动文件', write: '写入文件', permissions: '用一组权限', execute: '运行命令', network: '联网', fetch: '联网读取' }
// Some platforms put their own word in front of a file's name; the line above has already said what is to be done.
const WITH_FILES = new Set(['read', 'create', 'edit', 'delete', 'move', 'file_change', 'write'])
export const askText = (ask, name) => ({ text: `${name} 想${ASKS[ask.tool] || '做一个操作'}，等你批准`, note: ask.note ? `说明：${ask.note}` : '', title: WITH_FILES.has(ask.tool) ? ask.title.replace(/^File (?=\S)/, '') : ask.title, why: '你不回应就不会执行。' })

// A matter left to the user. OWN: none of the options, the words alone.
export const OWN = -1
export const ASK = {
  choice: { name: '要你定', hint: '可以补一句，也可以自己写', send: () => '就这么定', title: (name) => `${name} 要你定一件事` },
  question: { name: '要你补充', hint: '写在这里', send: (name) => `告诉 ${name}`, title: (name) => `${name} 要你补充一点` },
  review: { name: '请你过目', hint: '哪里要改，写在这里', send: () => '可以，就这样', title: (name) => `${name} 请你过目` },
}
// What the answer says, in full: the others in the room only see this. Empty while there is no answer yet.
export function answerText(ask, { pick, text }) {
  const words = text.trim()
  const option = ask.options[pick]
  if (option) return `就按「${option.label}」来${words ? '。' + words : '。'}`
  return words || (ask.kind === 'review' ? '可以，就这样。' : '')
}
// Words written beside a decision about a request.
export const besideText = ({ refused, words }) => (refused ? `刚才那个操作我没同意。${words}` : words)

// A member would like to work in a session the user opened in the platform.
export function sessionAskText(ask, name) {
  const platform = platformName(ask.platform)
  return {
    text: `${name} 想用你在 ${platform} 里的一个会话`,
    title: ask.title || '没有名称的会话',
    reason: ask.reason ? `理由：${ask.reason}` : '',
    why: ask.can_allow ? '点头一次就行，以后不再问，随时可以收回。' : `枢间看不到你是不是正在 ${platform} 里用它，现在还不能放行。`,
  }
}

// One row of a member's list of sessions. What nobody wrote down is said to be unknown, never made up.
const SESSION = { idle: '空闲', busy: '正在忙', unavailable: '用不了', unknown: '看不出忙不忙' }
export function sessionText(entry, { current, spaceName, platform }) {
  const own = entry.origin === 'user'
  // One that Pivoom opened is called after the platform until someone names it, which says nothing.
  const name = entry.title === platformName(platform) ? null : entry.title
  const { used, size } = entry.usage || {}
  const at = [entry.progress && `做到：${entry.progress}`, entry.next && entry.next !== '无' && `下一步：${entry.next}`].filter(Boolean).join('。')
  return {
    title: entry.purpose || name || '没有名称的会话',
    state: entry.key === current ? '正在用' : SESSION[entry.state] || '状态不明',
    facts: [
      ['用途', entry.purpose ? null : '没写过'],
      ['名称', entry.purpose && name !== entry.purpose ? name : null],
      ['进度', at],
      ['用在', entry.spaces.map(spaceName).join('、')],
      ['上次用', entry.last_used && timeText(entry.last_used)],
      ['文件夹', entry.cwd],
      ['装了', used >= 0 && size > 0 ? `${Math.min(100, Math.round(used / size * 100))}%` : null],
      ['谁开的', own ? '你' + ({ granted: '，允许过对方用', revoked: '，已经收回', ask: '，用之前会先问你' }[entry.access] || '') : null],
    ],
    revoke: own && entry.access === 'granted',
  }
}
// What the member works with comes first; the user's own sessions it never used are many and wait below.
export function sessionGroups({ sessions, current }) {
  const mine = (entry) => entry.origin === 'user' && entry.access !== 'granted' && !entry.spaces.length && entry.key !== current
  return { used: sessions.filter((entry) => !mine(entry)).sort((a, b) => (b.key === current) - (a.key === current)), own: sessions.filter(mine) }
}

// One thing a member remembers.
export const MEMORY_STATES = [
  { id: 'active', name: '现在有效的' },
  { id: 'disputed', name: '说法不一的' },
  { id: 'outdated', name: '过时的' },
  { id: 'private', name: '收回来的', own: true },
  { id: 'shared', name: '已经转成共享的', own: true },
]
const KNOWN = { witnessed: '亲历的', heard: '听来的', inferred: '推断的', generated: '自己总结的' }
const SECRET = { said_private: '你说过这个不外传。', withdrawn: '你收回过这一条。', member_kept: '对方当时拿不准，留给自己了。' }
export function memoryText(item, { nameOf, place }) {
  const who = nameOf(item.member_id)
  const said = item.authority === 'user' ? '你改过' : KNOWN[item.knowledge] || ''
  const where = item.from_direct ? `来自和 ${who} 的私聊` : place ? `来自 ${place}` : ''
  const badges = []
  if (item.authority === 'user') badges.push({ kind: 'user', text: '你改过' })
  if (item.state === 'disputed') badges.push({ kind: 'warn', text: '说法不一' })
  else if (item.state === 'outdated') badges.push({ kind: 'muted', text: '已过时' })
  else if (item.state === 'private') badges.push({ kind: 'muted', text: '已收回' })
  else if (item.state === 'shared') badges.push({ kind: 'ok', text: '已共享' })
  if (item.scope === 'work' && item.from_direct) badges.push({ kind: 'direct', text: '来自私聊' })
  const note = item.state === 'disputed'
    ? '和另一条说法不一样，成员先不拿它当真。改正以后就算数。'
    : SECRET[item.private_reason]
      || (item.state === 'outdated' ? '已标为过时，保留记录，成员不再拿它当现在的事。' : '')
      || (item.state === 'shared' ? '这条已经转成大家共享的记忆，所有成员都查得到。' : '')
  return {
    from: [`${who} 记的`, said, where].filter(Boolean).join(' · '),
    badges,
    note,
  }
}

export function directMemoryQuery(spaceId, limit = 100) {
  return { scope: 'work', state: 'active', space_id: spaceId, limit }
}

export function indexDirectSharedMemories(items, spaceId) {
  const shared = new Map()
  if (!Array.isArray(items) || !spaceId) return shared
  for (const item of items) {
    if (item.source?.space_id !== spaceId || !item.source.message_id) continue
    const bucket = shared.get(item.source.message_id) || []
    bucket.push(item)
    shared.set(item.source.message_id, bucket)
  }
  return shared
}

export function isShareOverrideRequired(item) {
  return Boolean(item && (item.private_reason === 'said_private' || item.private_reason === 'withdrawn' || item.state === 'private'))
}

export function buildMemoryShareInput(item, text) {
  const override = isShareOverrideRequired(item)
  return {
    ipc: 'shareMemory',
    extra: { action: 'share', text, ...(override ? { override: true } : {}) },
  }
}

export function directMemorySyncText(items) {
  if (!Array.isArray(items) || !items.length) return ''
  if (items.length === 1) {
    const chars = Array.from(String(items[0].text || '').replace(/\s+/g, ' ').trim())
    const excerpt = chars.length > 24 ? chars.slice(0, 24).join('') + '…' : chars.join('')
    return excerpt ? `已同步 1 条工作要点（“${excerpt}”）` : '已同步 1 条工作要点'
  }
  return `已同步 ${items.length} 条工作要点`
}

export const INBOX = { session_access: '等你点头', approval: '等你批准', question: '等你决定', decision: '等你决定', problem: '出了问题' }
// The core says what kind of matter it is; the words are the page's. One broken connection is one matter, however many
// spaces it shows in.
export function inboxItems(items, nameOf, asks = []) {
  const told = new Set()
  return items.flatMap((item) => {
    const name = nameOf(item.member_id)
    if (item.kind === 'approval') {
      // Say what it is about, unless it is unclear which request is meant.
      const own = asks.filter((ask) => ask.ref === item.item_id || (item.attempt_id && ask.attempt_id === item.attempt_id))
      const about = own.length === 1 && askText(own[0], name)
      return [{ ...item, title: about ? about.text : `${name} 有一项操作要你批准`, subject: about ? about.title : '', why: about ? [about.note, about.why].filter(Boolean).join('。') : '你不回应就不会执行。', actions: ['review'] }]
    }
    if (item.kind === 'session_access') {
      const { text, title, reason, why } = sessionAskText(item, name)
      return [{ ...item, ask: item, title: text, subject: title, why: [reason, why].filter(Boolean).join('。'), actions: ['space'] }]
    }
    if (item.kind === 'question') return [{ ...item, title: (ASK[item.reason] || ASK.question).title(name), why: stripMarkdown(item.question), actions: ['open'] }]
    if (item.kind === 'decision') return [{ ...item, title: `不确定 ${name} 有没有做完`, why: '先到对应的平台窗口看一眼，别急着重发。看过之后，在那条消息下面选「看过了，不等了」。', actions: ['open'] }]
    if (item.reason === 'work_unclaimed') return [{ ...item, title: '有件事过了十分钟还没人接', why: '成员们都没说要做。去看一眼，点名请一位，或者说一句不用做了。', actions: ['open'] }]
    if (item.reason === 'work_stalled') return [{ ...item, title: `${name} 负责的事停住了`, why: `${name} 现在接不上，可能是额度用完或断开了。可以等它回来，也可以到工作台把这件事交给别人。`, actions: ['open'] }]
    if (item.reason === 'no_live_member') return [{ ...item, title: '你刚说的话，现在没有成员能接', why: '成员都没连上或暂停了。连上以后，它们会看到这条。', actions: ['open'] }]
    if (item.reason === 'quota_exhausted') return [{ ...item, title: '你刚说的话，成员额度用完了接不了', why: '等额度恢复，或者接入别的成员。', actions: ['open'] }]
    if (item.reason === 'teamwork_limit') return [{ ...item, title: '它们来回商量了很多轮，先停下来等你', why: `最后说话的是 ${name}。看一眼说到哪了，你回一句，它们就接着做。`, actions: ['open'] }]
    if (item.reason === 'quota_unavailable') return [{ ...item, space_id: null, title: `读不到 ${name} 的额度`, why: '不影响聊天。用了多少，可以到对应的平台里看。', actions: ['member'] }]
    const key = item.member_id + ' ' + item.reason
    if (item.kind !== 'problem' || told.has(key)) return []
    told.add(key)
    return [{ ...item, item_id: 'problem ' + key, space_id: null, title: `${name} 现在用不了`, why: memberProblem({ display_name: name, state: 'unavailable', reason: item.reason }), actions: ['member'] }]
  })
}

const FOUND = { not_installed: '这台电脑上没找到', discovery_failed: '装了，但没能打开', unsupported_platform: '还不能接入' }
export const platformState = (entry) => (entry.connected ? '已接入' : FOUND[entry.problem] || (entry.installed ? '已安装，还没接入' : '这台电脑上没找到'))

// Actionable next-step guidance for platforms that cannot be connected immediately.
export function platformHelp(entry) {
  if (!entry || entry.connected) return ''
  if (entry.problem === 'discovery_failed') return '先打开这个软件确认已登录并能正常对话，再点下方「再找一遍」。'
  if (entry.problem === 'unsupported_platform') return '当前版本暂未开放接入。'
  if (entry.problem === 'not_installed' || !entry.installed) return '装好并登录后，点下方「再找一遍」重新检测。'
  return ''
}

// Put ready-to-connect platforms first so first-time users immediately see what they can add.
export function sortPlatforms(list = []) {
  const rank = (entry) => {
    if (entry.installed && !entry.problem && !entry.connected) return 0
    if (entry.connected) return 1
    if (entry.installed && entry.problem && entry.problem !== 'unsupported_platform') return 2
    if (!entry.installed || entry.problem === 'not_installed') return 3
    return 4
  }
  return [...list].sort((a, b) => rank(a) - rank(b))
}

// Lightweight non-coding starter prompts for a brand-new lobby right after connecting the first member.
export function starterPrompts() {
  return [
    '打声招呼，先认识一下',
    '帮我把今天要做的三件事排个先后',
    '介绍一下你平时能帮我做什么',
  ]
}

// Who opened a room, in words.
export const madeBy = (space, human, nameOf) => (space.created_by === human ? '你开的' : `${nameOf(space.created_by)} 开的`)

// Whom a member turned to, when its words do not name them already.
export function turnedTo(message, human, nameOf) {
  if (message.author_id === human) return ''
  const names = (message.mentioned_member_ids || []).map(nameOf).filter((name) => !String(message.body || '').includes('@' + name))
  return names.length ? `对 ${names.join('、')}` : ''
}

// A posted user message can be withdrawn only while every delivery is still queued and no member has started.
export function canWithdrawMessage(message, humanId) {
  if (!message || message.author_id !== humanId || message.status !== 'posted') return false
  if (!Array.isArray(message.deliveries) || !message.deliveries.length) return false
  return message.deliveries.every((entry) => entry.state === 'queued' && !entry.attempt_id)
}

const ERRORS = {
  core_unavailable: '本机核心还没准备好。',
  request_closed: '这个操作刚刚已经有结果了。',
  not_active: '这件事刚刚已经结束了，没什么可停的。',
  command_unconfirmed: '没收到确认，不知道有没有生效。请看最新状态。',
  invalid_input: '内容是空的，或者超过了 4000 字。',
  attachment_missing: '附件已经不在了。放回输入框，重新加一次再发。',
  invalid_attachment: '这个文件的内容和它的后缀对不上，或者是空的，没有加上。',
  too_large: '文件太大了。单个最多 8 MB，一条消息合计最多 16 MB。',
  staging_full: '还没发出去的附件攒得太多了，先发掉或去掉一些。',
  message_withdrawn: '这条已经撤回了，改一改再发。',
  not_reconnectable: '现在不用再连，或者还有一件事没了结。看一眼最新状态。',
  already_started: '成员已经开始处理这条了，没法撤回。可以用下面的「立刻停」或「改要求」。',
  space_archived: '这个房间已归档，重新打开后才能说话。',
  duplicate_name: '这个名字已经有人用了，换一个。',
  revision_conflict: '刚刚有人先改过了，请看最新的样子再改。',
  not_found: '找不到了，可能刚刚有变化。',
  platform_unavailable: '没找到这个平台的程序。装好以后重新打开枢间。',
  unsupported_platform: '这个平台还不能接入。',
  discovery_failed: '没能打开这个平台，先确认它自己能用。',
  invalid_ref: '刚才的列表过期了，再来一次。',
  member_busy: '对方手上还有事，等做完或了结以后再来。',
  binding_conflict: '接入刚刚有变化。看一眼最新状态再试。',
  session_conflict: '这个会话刚刚有变化，看一眼最新的清单再试。',
  busy_check_unavailable: '枢间看不到那个会话是不是正在用，先不能放行。',
  connection_failed: '没有接上，什么都没改。确认平台能用，再试一次。',
  connection_lost: '接到一半断了，什么都没改。可以再试一次。',
  connection_timeout: '等了一分钟没有回音，什么都没改。确认平台能用，再试一次。',
  roundtrip_failed: '平台打开了，但试的那句话没有答对，没有接上。可以再试一次。',
  native_permission_mismatch: '平台实际的权限比「受限」宽，没有接上。',
  not_connected: '对方现在没有接入。',
  invalid_memory: '这一条存不了：太长、像是凭据，或者内容里说了不外传。',
  trusted_only: '这一步要在弹出的窗口里确认。',
  invalid_name: '名字要 1 到 20 个字，不能有 @。',
  work_conflict: '这件事刚有了变化，先看最新的再定。',
}
// Nothing came back, so the request may have landed. Retrying a message reuses its id and is safe.
export const UNSURE = new Set(['timeout', 'core_unreachable', 'core_restarted', 'bad_response'])
export function errorText(code) {
  if (UNSURE.has(code)) return '没收到回音，不确定有没有送到。会自动再试，不会重复。'
  return ERRORS[code] || '没有成功，请看最新状态后再试。'
}

// The attempt a paused member should be resumed from.
export const pausedAttempt = (attempts) => attempts.find((item) => item.control) || null

export function dayText(iso) {
  const at = new Date(iso)
  return Number.isNaN(at.getTime()) ? '' : `${at.getFullYear()}年${at.getMonth() + 1}月${at.getDate()}日`
}

export function timeText(iso, now = new Date()) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const time = at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return at.toDateString() === now.toDateString() ? time : `${at.getMonth() + 1}月${at.getDate()}日 ${time}`
}
