/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
// What is asked of a web page. It runs inside the page but apart from the page's own scripts, which can neither see nor
// change it. It is sent as text, so it must not use anything from outside itself.
'use strict'

export type Asked =
  | { do: 'look' } | { do: 'read' } | { do: 'links' } | { do: 'scroll'; to: string }
  | { do: 'talk' } | { do: 'write'; text: string } | { do: 'press'; text: string }
  | { do: 'rows'; known: string[] } | { do: 'pick'; known: string[]; name: string }

export interface Row { name: string; fresh: boolean; badge?: number; text?: string }

const onPage = (ask: Asked): unknown => {
  const seen = (one: Element) => { const box = one.getBoundingClientRect(), css = getComputedStyle(one); return box.width > 1 && box.height > 1 && css.visibility !== 'hidden' && css.display !== 'none' }
  const lines = (one: Element) => ((one as HTMLElement).innerText ?? '').split('\n').map((line) => line.trim()).filter(Boolean)

  if (ask.do === 'look') {
    const frames = [...document.querySelectorAll('iframe')].filter(seen).map((one) => one.src)
    const words = (document.body?.innerText ?? '').slice(0, 20000)
    const human = frames.some((src) => /captcha|punish|baxia|challenges\.cloudflare|geetest/i.test(src)) || /captcha|punish|\/verify/i.test(location.pathname)
      || document.querySelector('.nc-container,#nocaptcha,.g-recaptcha,.h-captcha,.geetest_panel') !== null
      || /拖动.{0,6}滑块|请完成.{0,6}验证|访问验证|人机验证|verify (that )?you are human|not a robot/i.test(words)
    const login = frames.some((src) => /passport|login/i.test(src)) || /(^|\/)(login|signin|passport)(\/|\.|$)/i.test(location.pathname)
      || /^(passport|login|accounts?)\./i.test(location.hostname) || [...document.querySelectorAll('input[type=password]')].some(seen)
    return { url: location.href, stop: human ? 'human_check' : login ? 'login' : null }
  }
  if (ask.do === 'read') return { url: location.href, title: document.title, text: (document.body?.innerText ?? '').replace(/\n{3,}/g, '\n\n'), at: Math.round(scrollY), height: document.documentElement.scrollHeight }
  if (ask.do === 'links') {
    return [...document.querySelectorAll('a')].filter((one) => one.href && seen(one))
      .map((one) => ({ text: (one.innerText || one.title || one.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 80), url: one.href }))
  }
  if (ask.do === 'scroll') {
    const move: Record<string, number> = { down: innerHeight * 0.85, up: -innerHeight * 0.85, top: -1e9, bottom: 1e9 }
    scrollBy({ top: move[ask.to] ?? 0, behavior: 'instant' })
    return true
  }

  // The conversation: from the box one writes in outwards, up to the block that fills most of the height. The list of
  // other conversations beside it is not part of it.
  if (ask.do === 'talk' || ask.do === 'write' || ask.do === 'press') {
    const boxes = [...document.querySelectorAll('textarea')].filter((one) => one.getBoundingClientRect().width > 100)
    const box = boxes.length === 1 ? boxes[0]! : null
    if (!box) return null
    let panel: HTMLElement = box
    while (panel.parentElement && panel.getBoundingClientRect().height < innerHeight * 0.6) panel = panel.parentElement
    if (panel.getBoundingClientRect().left < box.getBoundingClientRect().left - 120) return null
    const buttons = [...panel.querySelectorAll('button')].filter((one) => /^(发送|傳送|send)$/i.test(one.innerText.replace(/\s/g, '')))
    const send = buttons.length === 1 ? buttons[0]! : null
    if (ask.do === 'write') {
      // Set the way the page itself notices, without taking the keyboard away from whoever is typing elsewhere.
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(box, ask.text)
      box.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: ask.text }))
    }
    // Pressed only while the box still holds exactly these words.
    if (ask.do === 'press') { if (!send || send.disabled || box.value !== ask.text) return false; send.click(); return true }
    return { text: panel.innerText, draft: box.value, ready: Boolean(send) }
  }

  // The list of conversations. A known one comes with its last words; of any other only the name and whether it is new,
  // so that what the user talked about before stays unread.
  const alike = (one: Element) => one.getBoundingClientRect().height >= 44 && lines(one).length >= 2
  const siblings = (one: Element) => one.parentElement ? [...one.parentElement.children].filter((other) => other.tagName === one.tagName && alike(other)) : []
  const box = document.querySelector('textarea')?.getBoundingClientRect()
  const left = (one: Element) => !box || one.getBoundingClientRect().right <= box.left
  const when = /^(刚刚|刚才|\d+\s*(秒|分钟|小时|天)前|昨天.*|前天.*|星期.|\d{1,2}[-:/]\d{2}|\d{4}[-/].*|just now|yesterday|\d+\s*(s|m|h|d|sec|min|hour|day)s?( ago)?)$/i
  const names = [...document.querySelectorAll('body *')].filter((one) => !one.children.length && left(one) && one.getBoundingClientRect().height > 0)
  // A row holds a time. Starting from one works even before anybody in the list is known.
  let row: Element | null = names.find((one) => ask.known.includes(one.textContent?.trim() ?? '')) ?? names.find((one) => when.test(one.textContent?.trim() ?? '')) ?? null
  while (row && !(alike(row) && siblings(row).length >= 2)) row = row.parentElement
  if (!row || row === document.body) return null
  const found = siblings(row).map((element) => {
    const all = lines(element), name = all.find((line) => !/^\d+\+?$/.test(line)) ?? ''
    const badge = parseInt(all.find((line) => /^\d+\+?$/.test(line)) ?? '0', 10)
    return { element, name, badge, fresh: all.some((line) => /^(刚刚|刚才|\d+\s*(秒|分钟)前|just now|\d+\s*(s|m|sec|min)s?( ago)?)$/i.test(line)),
      text: all.filter((line) => line !== name && !/^\d+\+?$/.test(line) && !when.test(line)).join(' ').slice(0, 300) }
  })
  if (ask.do === 'pick') {
    const same = found.filter((one) => one.name === ask.name)
    if (same.length === 1) (same[0]!.element as HTMLElement).click()
    return same.length
  }
  return found.map(({ name, fresh, badge, text }): Row => (ask.known.includes(name) ? { name, fresh, badge, text } : { name, fresh }))
}

const asked = (ask: Asked) => `(${onPage.toString()})(${JSON.stringify(ask)})`

module.exports = { asked }
export interface BrowserPageModule { asked: typeof asked }
