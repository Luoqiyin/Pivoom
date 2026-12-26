// What the browser's tabs and its line say and how much room its page gets: no document, so plain Node can test it.
import type { BrowserState, BrowserTab } from '../../../shared/index.mts'
import { t } from '../i18n/index.ts'

export type Rect = { x: number; y: number; width: number; height: number }

const TROUBLE: Record<string, string> = { login: t('web.trouble.login'), human_check: t('web.trouble.human_check'), list_not_found: t('web.trouble.list_not_found'), page_did_not_open: t('web.trouble.page_did_not_open'), page_did_not_answer: t('web.trouble.page_did_not_answer') }

export const shownTab = (state: BrowserState): BrowserTab | null => state.tabs.find((tab) => tab.id === state.shown) ?? null

/** What a tab is called: the page's own title, or where it is. */
export function tabName(tab: BrowserTab): string {
  let host = ''
  try { host = new URL(tab.url).host } catch { /* nothing open in it yet */ }
  return tab.title.trim() || host || (tab.member ? tab.member.name : t('web.tab_empty'))
}
export function tabHint(tab: BrowserTab): string {
  const whose = tab.member && t(tab.kind === 'messages' ? 'web.tab_messages' : 'web.tab_member', { name: tab.member.name })
  const wrong = tab.stop ? t(tab.stop === 'login' ? 'web.trouble.login' : 'web.trouble.human_check') : tab.trouble ? TROUBLE[tab.trouble] ?? tab.trouble : ''
  return [tabName(tab), whose, tab.news ? t('web.news', { count: tab.news }) : '', wrong].filter(Boolean).join(' · ')
}

/** The one line under the buttons, when there is something to know about the tab that shows. */
export function browserLine(state: BrowserState): { text: string; warn: boolean } | null {
  const tab = shownTab(state)
  if (tab?.stop) return { text: t(tab.stop === 'login' ? 'web.login' : 'web.human_check'), warn: true }
  if (state.failed) return { text: t('web.failed', { why: state.failed }), warn: true }
  if (tab?.trouble) return { text: t('web.trouble', { why: TROUBLE[tab.trouble] ?? tab.trouble }), warn: true }
  if (tab?.busy && tab.member) return { text: t('web.using', { name: tab.member.name }), warn: false }
  return tab?.kind === 'messages' && tab.member ? { text: t('web.watching', { name: tab.member.name }), warn: false } : null
}

/** What part of the place is free for the web page: nothing under something that lies over it, and not where a notice stands. */
export function freePart(place: Rect, covered: boolean, notice: { top: number; left: number; right: number } | null): Rect | null {
  if (covered || place.width < 60 || place.height < 60) return null
  const under = notice && notice.top < place.y + place.height && notice.top > place.y && notice.left < place.x + place.width && notice.right > place.x
  const height = under ? notice.top - 8 - place.y : place.height
  return height < 60 ? null : { ...place, height }
}
