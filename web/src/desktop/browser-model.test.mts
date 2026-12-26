import test from 'node:test'
import assert from 'node:assert/strict'
import { browserLine, freePart, tabHint, tabName } from './browser-model.ts'
import type { BrowserState, BrowserTab } from '../../../shared/index.mts'

const member = { member_id: 'a', name: 'Finder' }
const tab = (more: Partial<BrowserTab> = {}): BrowserTab => ({ id: '1', url: 'https://example.org/a', title: '', icon: null, loading: false, kind: 'page', member: null, busy: false, stop: null, trouble: null, news: 0, ...more })
const state = (one: BrowserTab, more: Partial<BrowserState> = {}): BrowserState => ({ tabs: [tab({ id: '0', stop: 'login' }), one], shown: '1', url: one.url, failed: null, can_back: false, can_forward: false, can_reopen: false, open_to_members: true, zoom: 100, found: null, ...more })

test('the line is about the tab that shows, first what needs the user, then who is at it', () => {
  assert.equal(browserLine(state(tab())), null, 'not about the other tab')
  const busy = { kind: 'member', member, busy: true } as const
  assert.match(browserLine(state(tab(busy)))!.text, /Finder/)
  assert.equal(browserLine(state(tab(busy)))!.warn, false)
  assert.equal(browserLine(state(tab({ ...busy, stop: 'login' })))!.warn, true)
  assert.match(browserLine(state(tab(), { failed: 'ERR_CONNECTION_REFUSED' }))!.text, /ERR_CONNECTION_REFUSED/)
  const watched = { kind: 'messages', member } as const
  assert.match(browserLine(state(tab(watched)))!.text, /Finder/)
  assert.equal(browserLine(state(tab({ ...watched, trouble: 'login' })))!.warn, true)
  assert.doesNotMatch(browserLine(state(tab({ ...watched, trouble: 'login' })))!.text, /web\./)
})

test('a tab says what it is and whose', () => {
  assert.equal(tabName(tab({ title: ' A page ' })), 'A page')
  assert.equal(tabName(tab()), 'example.org')
  assert.equal(tabName(tab({ url: '', member, kind: 'member' })), 'Finder')
  assert.ok(tabName(tab({ url: '' })))
  assert.match(tabHint(tab({ kind: 'messages', member, news: 3, trouble: 'human_check' })), /example\.org · .*Finder.* · .*3.* · /)
})

test('the web page gives way to what lies over it and stops above a notice', () => {
  const place = { x: 100, y: 50, width: 600, height: 500 }
  assert.deepEqual(freePart(place, false, null), place)
  assert.equal(freePart(place, true, null), null)
  assert.equal(freePart({ ...place, width: 20 }, false, null), null)
  assert.deepEqual(freePart(place, false, { top: 480, left: 200, right: 400 }), { ...place, height: 422 })
  assert.deepEqual(freePart(place, false, { top: 480, left: 800, right: 900 }), place, 'a notice beside it does not matter')
})
