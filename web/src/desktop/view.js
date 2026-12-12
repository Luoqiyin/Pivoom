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

// Where a new message can go right now, and why not when it cannot.
export function sendOptions(binding) {
  if (!binding) return { member: false, reason: '这里还没接入成员。消息只存在这台电脑，不会发给任何人。' }
  const name = binding.display_name
  const reason = {
    loading: `正在连接 ${name}，连上后才能发给它`,
    busy: `${name} 正忙，这条还不能发给它。要改要求或叫停，用上面那条消息里的按钮`,
    paused: `你叫停了 ${name}，恢复后才能发给它`,
    unknown: `上一条的结果还没弄清，暂时不能发给 ${name}`,
    unavailable: (UNAVAILABLE[binding.reason] || (() => `现在连不上 ${name}`))(name),
  }[binding.state]
  return { member: binding.state === 'ready', reason: reason || '' }
}

const ERRORS = {
  member_busy: '成员正忙，还没送出。内容还在输入框里，不会自动补发。',
  not_ready: '成员现在不能接新消息，还没送出。内容还在输入框里。',
  no_live_member: '这里没有可用的成员，还没送出。',
  core_unavailable: '本机核心还没准备好，还没送出。',
  not_active: '这件事刚刚已经结束了，没什么可停的。',
  command_unconfirmed: '没收到确认，不知道有没有生效。请看最新状态。',
  invalid_input: '内容是空的，或者超过了 4000 字。',
}
// Nothing came back, so the request may have landed. Retrying reuses the same id and is safe.
const UNSURE = new Set(['timeout', 'core_unreachable', 'core_restarted', 'bad_response'])
export function errorText(code) {
  if (UNSURE.has(code)) return '没收到回音，不确定有没有送出。直接再点一次就行，不会重复发。'
  return ERRORS[code] || '没有送出，内容还在输入框里。'
}

// The attempt a paused member should be resumed from.
export const pausedAttempt = (attempts) => attempts.find((item) => item.control) || null

export function timeText(iso, now = new Date()) {
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return ''
  const time = at.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return at.toDateString() === now.toDateString() ? time : `${at.getMonth() + 1}月${at.getDate()}日 ${time}`
}
