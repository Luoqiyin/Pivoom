import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CATEGORIES, CATEGORY_ABOUT, SETTINGS, SHORTCUTS, foldText, resolveLegacyPage, riskBadgeKind, same, scopeText, searchSettings, valueAt, valueText } from './settings-catalog.ts'

test('every setting is written once, in a section that exists, with words to be found by', () => {
  const ids = [...SETTINGS, ...SHORTCUTS].map((entry) => entry.id)
  assert.equal(new Set(ids).size, ids.length)
  const sections = new Set(CATEGORIES.map((entry) => entry.id))
  for (const entry of SETTINGS) {
    assert.ok(sections.has(entry.category), entry.id)
    assert.ok(entry.keywords.length > 0, entry.id)
    assert.equal(entry.id, entry.at.join('.'))
    if (entry.kind === 'choice') assert.ok(entry.options && Object.keys(entry.options).length > 1, entry.id)
    if (entry.kind === 'number') assert.ok(typeof entry.min === 'number' && typeof entry.max === 'number' && entry.unit, entry.id)
  }
  for (const entry of CATEGORIES) assert.ok(CATEGORY_ABOUT[entry.id], entry.id)
})

test('the search finds a setting by what people call it, and says which word did it', () => {
  const quiet = searchSettings('别吵', SETTINGS)
  assert.deepEqual(quiet.map(({ entry }) => entry.id).sort(), ['autonomy.quiet_hours', 'notify.desktop', 'notify.rooms'])
  assert.ok(quiet.every(({ hit }) => hit === '别吵'))
  // A title match comes first and needs no word to explain it.
  const notice = searchSettings('桌面通知', SETTINGS)
  assert.equal(notice[0].entry.id, 'notify.desktop')
  assert.equal(notice[0].hit, '')
  // Every word has to match; spaces and case do not matter.
  assert.deepEqual(searchSettings('额度  刷新', SETTINGS).map(({ entry }) => entry.id), ['autonomy.budget_floor_percent'])
  assert.deepEqual(searchSettings('', SETTINGS), [])
  assert.deepEqual(searchSettings('完全没有这个词', SETTINGS), [])
  assert.ok(searchSettings('ctrl', SHORTCUTS.map((entry) => ({ ...entry, keywords: [...entry.keywords, ...entry.keys] }))).length > 0)
})

test('values read from where the core keeps them, and said in words', () => {
  const store = { notify: { desktop: false }, autonomy: { quiet_hours: { from: '23:00', to: '08:00' } } }
  const at = (id: string) => SETTINGS.find((entry) => entry.id === id)!
  assert.equal(valueAt(store, ['notify', 'desktop']), false)
  assert.equal(valueAt(store, ['app', 'open_at_login']), undefined)
  assert.equal(valueText(at('notify.desktop'), false), '关')
  assert.equal(valueText(at('notify.rooms'), 'dot'), '只在目录里点一下')
  assert.equal(valueText(at('autonomy.hard_cap_percent'), 90), '90 %')
  assert.equal(valueText(at('autonomy.quiet_hours'), { from: '23:00', to: '08:00' }), '23:00 到 08:00')
  assert.equal(valueText(at('autonomy.quiet_hours'), null), '不设')
  assert.ok(same({ a: 1 }, { a: 1 }))
  assert.ok(!same({ from: '22:00' }, { from: '23:00' }))
})

test('the folded part says how many it holds and how many were changed', () => {
  assert.equal(foldText(5, 0), '更多自定义（5 项）')
  assert.equal(foldText(5, 2), '更多自定义（5 项，改过 2 项）')
})

test('a row says where it applies, and which lower levels can set it for themselves', () => {
  assert.equal(scopeText(undefined), '全局')
  assert.equal(scopeText(['room']), '全局 · 每个房间可以单独改')
  assert.equal(scopeText(['member', 'room']), '全局 · 每个成员、房间可以单独改')
  assert.deepEqual(SETTINGS.find((entry) => entry.id === 'notify.rooms')?.layers, ['room'])
})

test('the session settings are found by everyday words, and say which values carry a risk', () => {
  const ids = (q: string) => searchSettings(q, SETTINGS).map(({ entry }) => entry.id)
  assert.ok(ids('不问').includes('session.userSessionAsk'))
  assert.ok(ids('改回').includes('session.permissionDrift'))
  assert.ok(ids('命名').includes('session.newSessionTitleTemplate'))
  assert.deepEqual(SETTINGS.find((entry) => entry.id === 'session.userSessionAsk')?.risky, ['never'])
  assert.deepEqual(SETTINGS.find((entry) => entry.id === 'session.permissionDrift')?.risky, ['restore'])
})

test('settings are compressed into 5 categories with legacy route aliases', () => {
  assert.deepEqual(CATEGORIES.map((c) => c.id), ['general', 'notify', 'platforms', 'members', 'safety'])
  assert.deepEqual(resolveLegacyPage('overview'), { page: 'general' })
  assert.deepEqual(resolveLegacyPage('keys'), { page: 'notify', focus: 'section:keys' })
  assert.deepEqual(resolveLegacyPage('rooms'), { page: 'members', focus: 'section:sessions' })
  assert.deepEqual(resolveLegacyPage('risk'), { page: 'safety', focus: 'section:risk' })
  assert.deepEqual(resolveLegacyPage('memory'), { page: 'safety', focus: 'memory.share_direct' })
  assert.deepEqual(resolveLegacyPage('data'), { page: 'safety', focus: 'section:data' })
  assert.equal(resolveLegacyPage('nonexistent'), null)
  const sync = SETTINGS.find((entry) => entry.id === 'memory.share_direct')
  assert.equal(sync?.category, 'safety')
  assert.equal(sync?.kind, 'toggle')
  assert.ok(searchSettings('同步', SETTINGS).some(({ entry }) => entry.id === 'memory.share_direct'))
})

test('risky toggles say off-by-default instead of one-option-is-risky', () => {
  const scripts = SETTINGS.find((entry) => entry.id === 'appearance.allow_theme_scripts')!
  const ask = SETTINGS.find((entry) => entry.id === 'session.userSessionAsk')!
  assert.equal(riskBadgeKind(scripts, false, false), 'risk_off')
  assert.equal(riskBadgeKind(scripts, true, true), 'on_risk')
  assert.equal(riskBadgeKind(ask, false, false), 'risk_option')
  assert.equal(riskBadgeKind(ask, true, true), 'on_risk')
  assert.equal(riskBadgeKind(ask, true, false), 'changed')
})
