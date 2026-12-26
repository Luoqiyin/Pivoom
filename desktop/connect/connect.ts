// Puts one question of the shell and takes a yes or a no. For connecting it says what that means; which session is used
// is not asked, the member decides that.
import type { ConnectingBridge } from '../../shared/index.mts'
import { fillPage, list, t, tag } from '../../web/src/i18n/index.ts'

// This window's preload puts only this on the page.
const { connecting } = window as unknown as { connecting: ConnectingBridge }
function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id)
  if (!node) throw new Error('missing #' + id)
  return node as T
}
const field = $<HTMLInputElement>('field')
const day = (iso: string) => new Date(iso).toLocaleDateString(tag(), { year: 'numeric', month: 'long', day: 'numeric' })
const about = await connecting.about()
// The shell opens this window only with something to ask.
if (!about) throw new Error('nothing to ask')

fillPage()
if ('message' in about) {
  document.title = about.message
  $('title').textContent = about.message
  $('points').hidden = true
  $('detail').hidden = !about.detail
  $('detail').textContent = about.detail
  $('sign').hidden = false
  $('no').textContent = about.no
  $('yes').textContent = about.yes
  $('form').classList.toggle('grave', about.grave)
  if (about.field) {
    field.hidden = false
    field.required = true
    field.placeholder = about.field
    field.setAttribute('aria-label', about.field)
  }
} else {
  const names = list(about.names)
  $('title').textContent = about.member ? t('connect.title_back', { member: about.member, platform: names }) : t('connect.title', { platform: names })
  // How sessions are chosen is worth knowing but changes nothing about the yes: it waits behind the sign.
  $('more').hidden = false
  $('more').title = [t('connect.what'), t('connect.own_sessions', { platform: names })].join('\n')
  $('more').setAttribute('aria-label', $('more').title)
  $('plugin').hidden = !about.plugins.length
  $('plugin').textContent = t('connect.plugin', { platform: list(about.plugins) })
  $('until').textContent = t('connect.until', { date: day(about.until) })
}
addEventListener('keydown', (event) => { if (event.key === 'Escape') void connecting.answer(false) })
$('no').addEventListener('click', () => connecting.answer(false))
$('form').addEventListener('submit', (event) => {
  event.preventDefault()
  $<HTMLButtonElement>('yes').disabled = true
  void connecting.answer(true, field.hidden ? undefined : field.value)
  field.value = ''
})
// Connecting was asked for just now; anything else starts from no.
$(!field.hidden ? 'field' : 'message' in about ? 'no' : 'yes').focus()
void document.fonts.ready.then(async () => {
  // Measured free of the window it happens to start with, then held to the one it gets.
  $('form').style.maxHeight = 'none'
  const height = $('form').offsetHeight
  $('form').style.maxHeight = ''
  await connecting.size(height)
})
