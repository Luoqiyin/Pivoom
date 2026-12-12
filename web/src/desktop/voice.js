// Voice input controller: explicit mic-in-use bar, live level meter, never auto-sends recognized text,
// stops immediately on disconnect, space switch, or window hide/unload, and never auto-restarts.
import { el } from './dom.js'
import { formatDuration } from './nav-state.js'
import { errorText } from './view.js'

const BARS = 7

export function createVoice({ say, onText, onChange, getVoice }) {
  let session = null
  let startedAt = 0
  let tickTimer = null
  let stopping = false
  let levels = Array(BARS).fill(0.15)
  let barHost = null

  const supported = () => typeof getVoice()?.start === 'function'
  const active = () => Boolean(session) || stopping

  function clearTimer() {
    clearInterval(tickTimer)
    tickTimer = null
  }

  function renderBar(container = barHost) {
    barHost = container || barHost
    if (!barHost) return
    const shown = active()
    barHost.classList.toggle('hidden', !shown)
    if (!shown) { barHost.replaceChildren(); return }
    const elapsed = formatDuration(Date.now() - startedAt)
    barHost.replaceChildren(
      el('span', { className: 'desk-voice__dot', 'aria-hidden': 'true' }),
      el('span', { className: 'desk-voice__label' }, stopping ? '正在转成文字…' : '正在使用麦克风录音'),
      el('span', { className: 'desk-voice__time', 'aria-live': 'off' }, elapsed),
      el('span', { className: 'desk-voice__meter', 'aria-hidden': 'true' },
        levels.map((val) => el('span', {
          className: 'desk-voice__bar',
          style: `height: ${Math.max(20, Math.min(100, Math.round(val * 100)))}%`,
        }))),
      el('span', { className: 'desk-voice__acts' },
        el('button', { type: 'button', className: 'btn-secondary desk-voice__btn', disabled: stopping, onclick: () => cancel() }, '取消'),
        el('button', { type: 'button', className: 'btn-primary desk-voice__btn', disabled: stopping, onclick: () => finish() }, '说完了')))
  }

  function sample() {
    if (!session) return
    let raw = 0.2
    try { raw = Number(session.level?.()) } catch { raw = 0.2 }
    const clamped = Number.isFinite(raw) ? Math.max(0.08, Math.min(1, raw)) : 0.2
    levels = [...levels.slice(1), clamped]
    renderBar()
  }

  async function start() {
    if (!supported() || active()) return
    try {
      const next = await getVoice().start()
      if (!next || typeof next.stop !== 'function') return say('现在无法启动麦克风录音。')
      session = next
      startedAt = Date.now()
      levels = Array(BARS).fill(0.18)
      stopping = false
      clearTimer()
      tickTimer = setInterval(sample, 120)
      renderBar()
      onChange()
    } catch {
      session = null
      stopping = false
      clearTimer()
      renderBar()
      onChange()
      say('没能打开麦克风，请检查系统权限后再试。')
    }
  }

  function cancel(reason = '') {
    if (!session && !stopping) return false
    const current = session
    session = null
    stopping = false
    clearTimer()
    try { current?.cancel?.() } catch { /* ignore */ }
    renderBar()
    onChange()
    if (reason) say(reason)
    return true
  }

  async function finish() {
    if (!session || stopping) return
    const current = session
    session = null
    stopping = true
    clearTimer()
    renderBar()
    onChange()
    try {
      const res = await current.stop()
      stopping = false
      renderBar()
      onChange()
      if (res?.ok && String(res.text || '').trim()) {
        onText(String(res.text).trim())
      } else if (res && res.ok === false) {
        say(res.error ? errorText(res.error) : '没有识别出内容，请再试一次。')
      } else {
        say('没有听清内容，请再试一次。')
      }
    } catch {
      stopping = false
      renderBar()
      onChange()
      say('语音转文字失败，请再试一次。')
    }
  }

  // Always stop recording when window is hidden or closing; never auto-restart when returning.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && active()) cancel('窗口已隐藏，已停止录音')
  })
  window.addEventListener('pagehide', () => { if (active()) cancel() })
  window.addEventListener('beforeunload', () => { if (active()) cancel() })

  return {
    supported,
    active,
    start,
    cancel,
    finish,
    renderBar,
  }
}
