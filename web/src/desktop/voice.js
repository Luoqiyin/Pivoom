// Voice input. The bar says when the microphone is in use; the words only ever go into the input, never out.
// Whatever ends it (another space, a lost connection, a hidden window) ends it for good: nothing starts again by itself.
import { el } from './dom.js'
import { formatDuration } from './nav-state.js'
import { errorText } from './view.js'

const BARS = 7
const LABEL = { starting: '正在打开麦克风…', recording: '正在使用麦克风录音', writing: '正在转成文字…' }

export function createVoice({ say, onText, onChange, getVoice }) {
  let state = 'idle'
  let turn = 0 // an answer that belongs to an earlier turn is dropped
  let session = null
  let startedAt = 0
  let timer = null
  let levels = []
  let drawn = null
  let time = null
  let meter = []

  const supported = () => typeof getVoice()?.start === 'function'
  const active = () => state !== 'idle'

  function become(next) {
    state = next
    clearInterval(timer)
    if (next === 'recording') timer = setInterval(sample, 120)
    else session = null
    onChange()
  }

  // The buttons stay the same elements while it records; only the time and the level move.
  function sample() {
    let raw = 0
    try { raw = Number(session.level()) || 0 } catch { /* no level to show */ }
    levels = [...levels.slice(1), Math.max(0.2, Math.min(1, raw))]
    time.textContent = formatDuration(Date.now() - startedAt)
    meter.forEach((bar, i) => { bar.style.height = `${Math.round(levels[i] * 100)}%` })
  }

  function renderBar(host) {
    if (drawn === state) return
    drawn = state
    host.classList.toggle('hidden', state === 'idle')
    if (state === 'idle') return host.replaceChildren()
    time = el('span', { className: 'desk-voice__time', 'aria-live': 'off' }, state === 'recording' ? '00:00' : '')
    meter = state === 'recording' ? levels.map(() => el('span', { className: 'desk-voice__bar' })) : []
    host.replaceChildren(
      el('span', { className: 'desk-voice__dot', 'aria-hidden': 'true' }),
      el('span', { className: 'desk-voice__label' }, LABEL[state]),
      time,
      el('span', { className: 'desk-voice__meter', 'aria-hidden': 'true' }, meter),
      el('span', { className: 'desk-voice__acts' },
        el('button', { type: 'button', className: 'btn-secondary desk-voice__btn', onclick: () => cancel() }, '取消'),
        state === 'recording' ? el('button', { type: 'button', className: 'btn-primary desk-voice__btn', onclick: finish }, '说完了') : null))
  }

  async function start() {
    if (!supported() || active()) return
    const mine = ++turn
    become('starting')
    try {
      const next = await getVoice().start()
      // Given up while the system was still asking.
      if (mine !== turn) return next?.cancel?.()
      session = next
      startedAt = Date.now()
      levels = Array(BARS).fill(0.2)
      become('recording')
    } catch {
      if (mine !== turn) return
      become('idle')
      say('没能打开麦克风。看看系统有没有允许枢间使用它，再试一次。')
    }
  }

  function cancel(reason = '') {
    if (!active()) return false
    turn += 1
    try { session?.cancel() } catch { /* it is over either way */ }
    become('idle')
    if (reason) say(reason)
    return true
  }

  async function finish() {
    if (state !== 'recording') return
    const mine = turn
    const said = session.stop()
    become('writing')
    let result
    try { result = await said } catch { result = null }
    if (mine !== turn) return
    become('idle')
    const text = String(result?.text || '').trim()
    if (result?.ok && text) onText(text)
    else say(result?.error ? errorText(result.error) : result?.ok ? '没有听清，再说一次吧。' : '没能转成文字，再试一次吧。')
  }

  document.addEventListener('visibilitychange', () => { if (document.hidden && (state === 'starting' || state === 'recording')) cancel('窗口收起来了，录音已经停下') })
  window.addEventListener('pagehide', () => cancel())

  return { supported, active, start, cancel, renderBar }
}
