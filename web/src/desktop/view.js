// Plain-language wording for core states. Pure functions, no DOM, so Node can test them.
// Never claim more than the core reports: a request to stop is not "stopped".

const CORE = {
  connecting: '正在启动本机核心…',
  ready: '本机核心运行中',
  stopped: '本机核心没有运行。右键托盘图标可以重新启动。',
}
const STOPPED = {
  already_running: '枢间的核心已经在另一处运行。先退出那一个，再从托盘重新启动。',
  migration_failed: '打不开本机数据，原来的文件没有动。先不要反复重启。',
}

export function coreText({ status, error } = {}) {
  return (status === 'stopped' && STOPPED[error]) || CORE[status] || CORE.connecting
}

const MEMBER = { loading: '连接中', ready: '可以聊', busy: '正在忙', paused: '已叫停', unknown: '待确认', unavailable: '连不上' }
export const memberState = (binding) => (binding ? (binding.reason === 'expired' ? '授权到期' : MEMBER[binding.state] || '状态不明') : '还没接入')

const UNAVAILABLE = {
  expired: (name) => `${name} 的接入授权到期了，要重新授权才能发给它`,
  invalid_binding: (name) => `${name} 的接入设置不对，要重新选会话`,
  binding_conflict: (name) => `${name} 换了会话或授权，但之前还有一件事没弄清结果。先处理那一条，再重新打开枢间`,
  load_failed: (name) => `没能打开 ${name} 的会话。确认平台能用，再重新打开枢间`,
  connection_lost: (name) => `和 ${name} 的连接断了。重新打开枢间会再连`,
}

const WITHHELD = {
  mixed: '中间混进了别处来的内容，分不清哪句是给这里的',
  invalid_answer: '答复的格式对不上，没法确认是给这里的',
  change_unconfirmed: '没法确认它按你的新要求改过',
  no_outward_answer: '它没有写出正式答复',
  answer_too_long: '答复太长，超过了能转的上限',
  completed_before_cancel: '你叫停时它已经做完了',
}
const ENDED = { max_tokens: '写到了长度上限', max_turn_requests: '步数用完了', refusal: '它拒绝了这次请求' }

const ACTIVE = new Set(['submitted', 'running'])

// { text, warn, actions } for one attempt, or null when the reply itself already says it all.
export function attemptView(attempt, name) {
  const { state, reason, control, amendment_state: amended, checkpoint } = attempt
  if (ACTIVE.has(state)) {
    let text = state === 'running' ? `${name} 正在处理` : `已交给 ${name}，等它开始`
    if (amended === 'requested') text += '。新要求已递过去，还没确认收到'
    if (amended === 'unconfirmed') text += '。新要求没能确认送到'
    if (control === 'stop_now') return { text: `已要求 ${name} 立刻停，等它确认`, actions: [] }
    if (control === 'stop_checkpoint') return { text: `${name} 正在收尾，到检查点就停`, actions: ['stop_now'] }
    return { text, warn: amended === 'unconfirmed', actions: ['amend', 'stop_checkpoint', 'stop_now'] }
  }
  const saved = checkpoint ? ` 进度：${checkpoint.progress}。下一步：${checkpoint.next}` : ''
  if (state === 'stopped') return { text: `已停下。${saved}`.trim(), actions: [] }
  if (state === 'legitimate_silence') return { text: `${name} 看过了，选择不回复`, actions: [] }
  if (state === 'withheld' && attempt.reply_message_id) return { text: `${name} 的答复已经转过来，但它没说明停在哪一步`, actions: [] }
  if (state === 'withheld') return { text: `没有把 ${name} 的输出转过来：${WITHHELD[reason] || '没法确认那是给这里的答复'}。可以到它的平台窗口里看。`, warn: true, actions: [] }
  if (state === 'ended_without_reply') return { text: `${name} 结束了，但没有正式答复：${ENDED[reason] || '平台没有说明'}。需要的话可以再发一条。`, warn: true, actions: [] }
  if (state === 'settled') return { text: '你确认过不等了。它之后就算有答复，也不会再转过来。', actions: [] }
  if (state === 'unknown_outcome') return { text: `不确定 ${name} 有没有做完。先到它的平台窗口看一眼，别急着重发。看过之后可以选「不等了」，枢间就不再等这一条，也不会重发。`, warn: true, actions: ['settle'] }
  if (reason === 'redacted') return { text: '答复里有像密码或密钥的内容，已经遮住。原文在它的平台窗口里。', actions: [] }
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

// One line under the input: who will see this message in full. The core decides; the page only explains the rule.
export function routeText(space, members, mentioned, away = []) {
  if (!space) return ''
  if (space.state === 'archived') return '这个房间已归档，只能看。重新打开后才能说话。'
  if (space.kind === 'direct') return members.length ? `只有 ${names(members)} 能看到` : ''
  if (!members.length) return '这里还没有能说话的成员，消息会先留在这里'
  const missed = away.length ? `${names(away)} 现在连不上，看不到这条` : ''
  if (missed && !mentioned.length) return missed
  if (mentioned.length) return `请 ${names(mentioned)} 看全文${mentioned.length < members.length ? '，其他成员只收到一行摘要' : ''}${missed && '。' + missed}`
  return '没有 @ 谁，会先请一位成员看看，接不接由他决定'
}

// Rows shown under a message: only what moved because of it. Summaries stay in the detail page.
export function deliveryRows(message, attempts, nameOf) {
  const rows = []
  for (const delivery of message.deliveries || []) {
    if (delivery.mode === 'summary') continue
    const name = nameOf(delivery.member_id)
    const attempt = attempts.find((item) => item.attempt_id === delivery.attempt_id)
    if (attempt) {
      // Several messages can share one attempt; only the newest one carries its progress and buttons.
      if (attempt.message_id !== message.message_id) {
        if (ACTIVE.has(attempt.state)) rows.push({ text: `已和下面那条一起交给 ${name}`, actions: [] })
        continue
      }
      const duty = delivery.mode === 'duty'
      const view = duty && attempt.state === 'legitimate_silence' ? { text: `${name} 看过了，没有接`, actions: [] } : attemptView(attempt, name)
      if (view) rows.push({ ...view, attempt_id: attempt.attempt_id })
    } else if (delivery.state === 'queued') {
      rows.push({ text: `${name} 正忙，这条排着，忙完就看`, actions: [] })
    }
  }
  return rows
}

const MODE = { full: '全文', duty: '全文，请他先看要不要接', summary: '一行摘要，下次醒来时看到' }
const STEP = { queued: '排着', submitted: '已交过去', running: '正在处理', replied: '已回复', legitimate_silence: '看过，选择不回', withheld: '答复没有转过来', ended_without_reply: '结束了，没有答复', stopped: '已停下', unknown_outcome: '结果不明', settled: '你了结了', waiting: '还没看' }
export const deliveryDetail = (delivery) => ({ got: MODE[delivery.mode] || '不明', step: STEP[delivery.state] || '不明' })

export const TIERS = [
  { id: 'observe', name: '观察', short: '只能看', opens: '读取和搜索', asks: '', blocks: '其他操作都不放行，也不来问你' },
  { id: 'limited', name: '受限', short: '改动前先问你', opens: '读取和搜索', asks: '改文件、运行命令、联网，每次都问你', blocks: '' },
  { id: 'trusted', name: '信任', short: '工作文件夹里放手改', opens: '读取和搜索；在工作文件夹里新建和修改', asks: '删除、移动、运行命令、联网、文件夹以外的操作，每次都问你', blocks: '' },
  { id: 'full', name: '完全', short: '不再问你', opens: '所有操作，包括删除和运行命令；每次都留记录', asks: '', blocks: '' },
]
export const tierName = (id) => TIERS.find((tier) => tier.id === id)?.name || '没读到'

const WINDOW = { fiveHours: '5 小时', week: '本周', month: '本月' }
export function quotaText(entry) {
  const label = WINDOW[entry.window] || entry.window
  if (!Number.isFinite(entry.used_percent)) return { label, value: '没读到', percent: null, at: '' }
  return { label, value: `已用 ${Math.round(entry.used_percent)}%`, percent: Math.min(100, Math.max(0, entry.used_percent)), at: entry.observed_at ? `${timeText(entry.observed_at)} 读到` : '' }
}

export const INBOX = { approval: '等你批准', decision: '等你决定', problem: '出了问题', result: '有结果可看' }

const ERRORS = {
  core_unavailable: '本机核心还没准备好。',
  not_active: '这件事刚刚已经结束了，没什么可停的。',
  command_unconfirmed: '没收到确认，不知道有没有生效。请看最新状态。',
  invalid_input: '内容是空的，或者超过了 4000 字。',
  space_archived: '这个房间已归档，重新打开后才能说话。',
  duplicate_name: '这个名字已经有人用了，换一个。',
  invalid_name: '名字要 1 到 20 个字，不能有 @。',
}
// Nothing came back, so the request may have landed. Retrying a message reuses its id and is safe.
export const UNSURE = new Set(['timeout', 'core_unreachable', 'core_restarted', 'bad_response'])
export function errorText(code) {
  if (UNSURE.has(code)) return '没收到回音，不确定有没有送到。会自动再试，不会重复。'
  return ERRORS[code] || '没有成功，请看最新状态后再试。'
}

// The attempt a paused member should be resumed from.
export const pausedAttempt = (attempts) => attempts.find((item) => item.control) || null

export function timeText(iso, now = new Date()) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const time = at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return at.toDateString() === now.toDateString() ? time : `${at.getMonth() + 1}月${at.getDate()}日 ${time}`
}
