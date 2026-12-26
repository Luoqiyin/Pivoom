// Voice input. One microphone button starts and finishes it; while it records, a cancel button and the words saying
// the microphone is in use sit to its left. The words only ever go into the input, never out.
// Whatever ends it (another space, a lost connection, a hidden window) ends it for good: nothing starts again by itself.
import { el } from './dom.ts'
import { formatDuration } from './nav-state.ts'
import { errorText } from './view.js'
import { t } from '../i18n/index.ts'

const BARS = 7
const LABEL = { starting:t('chat.voice.starting'), recording:t('chat.voice.recording'), writing:t('chat.voice.writing') }

/**
 * @param {{ say: (text: string, options?: { duration?: number }) => void, onText: (text: string) => void, onChange: () => void, getVoice: () => unknown }} options
 */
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
    const close = el('button', { type: 'button', className: 'desk-composer-icon desk-voice__cancel', title: t('chat.voice.cancel_title'), 'aria-label': t('chat.voice.cancel_label'), onclick: () => cancel() })
    close.innerHTML = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
    host.replaceChildren(
      el('span', { className: 'desk-voice__dot', 'aria-hidden': 'true' }),
      el('span', { className: 'desk-voice__label' }, LABEL[state]),
      time,
      el('span', { className: 'desk-voice__meter', 'aria-hidden': 'true' }, meter),
      close)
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
      say(t('chat.voice.no_mic'))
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
    else say(result?.error ? errorText(result.error) : result?.ok ? t('chat.voice.unclear') : t('chat.voice.failed'))
  }

  document.addEventListener('visibilitychange', () => { if (document.hidden && (state === 'starting' || state === 'recording')) cancel(t('chat.voice.window_hidden')) })
  window.addEventListener('pagehide', () => cancel())

  // The microphone button: starts when idle, finishes while recording, and does nothing while it opens or writes.
  const toggle = () => state === 'recording' ? finish() : start()
  const phase = () => state

  return { supported, active, phase, start, toggle, cancel, renderBar }
}
