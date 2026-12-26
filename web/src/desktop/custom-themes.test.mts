import test from 'node:test'
import assert from 'node:assert/strict'
import {
  THEME_PACKAGE_SCHEMA,
  buildCustomThemeCss,
  deleteCustomTheme,
  duplicateAsCustomTheme,
  exportThemePackage,
  getCustomTheme,
  importThemePackage,
  listCustomThemes,
  renameCustomTheme,
  saveCustomTheme,
  validateThemePackage,
} from './custom-themes.ts'
import {
  canRevertTheme,
  enterSafeThemeMode,
  getActiveTheme,
  getActiveThemeId,
  getThemePreference,
  initTheme,
  revertPreviousTheme,
  updateThemePreference,
} from './theme.ts'

function installMockStorage() {
  const store = new Map<string, string>()
  ;(globalThis as unknown as { localStorage: Storage }).localStorage = {
    get length() { return store.size },
    clear() { store.clear() },
    getItem(k: string) { return store.has(k) ? store.get(k)! : null },
    key(i: number) { return [...store.keys()][i] ?? null },
    removeItem(k: string) { store.delete(k) },
    setItem(k: string, v: string) { store.set(k, String(v)) },
  }
}

test('validateThemePackage accepts rich custom CSS + tokens and rejects bad schemas or oversized payloads', () => {
  const ok = validateThemePackage({
    schema: THEME_PACKAGE_SCHEMA,
    name: '复古咖啡馆',
    baseThemeId: 'warm-amber',
    mode: 'light',
    tokens: { '--accent-human-ink': '#7c2d12', 'radius-md': '16px' },
    customCss: '.desk .msg-card { border-radius: 18px; }',
    script: 'console.log("hi")',
  })
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.equal(ok.hasScript, true)
    assert.equal(ok.value.tokens['accent-human-ink'], '#7c2d12')
    assert.equal(ok.value.baseThemeId, 'warm-amber')
  }

  assert.equal(validateThemePackage({ schema: 'other.v2', name: 'X' }).ok, false)
  assert.equal(validateThemePackage({ name: '   ' }).ok, false)
  assert.equal(validateThemePackage({ name: 'BadToken', tokens: { 'bad key!': '#000' } }).ok, false)
  assert.equal(validateThemePackage({ name: 'Huge', customCss: 'a'.repeat(140 * 1024) }).ok, false)
})

test('custom themes support duplicate, rename, export/import roundtrip, and delete', () => {
  installMockStorage()
  const forked = duplicateAsCustomTheme('liquid-glass', '我的海风玻璃')
  assert.equal(forked.ok, true)
  if (!forked.ok) return

  assert.equal(listCustomThemes().length, 1)
  const renamed = renameCustomTheme(forked.theme.id, '海风微光')
  assert.equal(renamed.ok, true)
  assert.equal(getCustomTheme(forked.theme.id)?.name, '海风微光')

  const saved = saveCustomTheme({
    id: forked.theme.id,
    name: '海风微光',
    baseThemeId: 'liquid-glass',
    tokens: { 'bg-canvas': '#e6f4ff' },
    customCss: '.desk .topbar { letter-spacing: 0.04em; }',
  })
  assert.equal(saved.ok, true)
  if (saved.ok) {
    const css = buildCustomThemeCss(saved.theme)
    assert.ok(css.includes('--bg-canvas: #e6f4ff;'))
    assert.ok(css.includes('.desk .topbar { letter-spacing: 0.04em; }'))
  }

  const exported = exportThemePackage(forked.theme.id)
  assert.ok(exported)
  assert.equal(exported.schema, THEME_PACKAGE_SCHEMA)
  const imported = importThemePackage(JSON.stringify({ ...exported, name: '导入的副本' }), 'agent')
  assert.equal(imported.ok, true)
  assert.equal(listCustomThemes().length, 2)

  assert.equal(deleteCustomTheme(forked.theme.id), true)
  assert.equal(listCustomThemes().length, 1)
})

test('theme engine supports one-click undo, safe-mode reset, and keeps theme scripts disabled by default', () => {
  installMockStorage()
  initTheme()
  assert.equal(getThemePreference().allowThemeScripts, false)

  const created = saveCustomTheme({
    name: 'AI 生成夜间风格',
    baseThemeId: 'midnight-slate',
    author: 'agent',
    tokens: { 'accent-human-ink': '#60a5fa' },
    customCss: '.desk .msg-card { border-width: 2px; }',
    script: 'return () => {}',
  })
  assert.equal(created.ok, true)
  if (!created.ok) return

  updateThemePreference({ themeId: 'liquid-glass', follow: 'manual' })
  updateThemePreference({ themeId: created.theme.id, follow: 'manual' })
  assert.equal(getActiveThemeId(), created.theme.id)
  assert.equal(getActiveTheme().tag, 'AI 定制')
  assert.equal(canRevertTheme(), true)

  // One-click revert brings back liquid-glass
  revertPreviousTheme()
  assert.equal(getActiveThemeId(), 'liquid-glass')

  // Safe mode clears custom theme + disables allowThemeScripts + resets to paper-ink
  updateThemePreference({ themeId: created.theme.id, allowThemeScripts: true })
  assert.equal(getThemePreference().allowThemeScripts, true)
  enterSafeThemeMode()
  assert.equal(getActiveThemeId(), 'paper-ink')
  assert.equal(getThemePreference().allowThemeScripts, false)
  assert.equal(canRevertTheme(), false)
})
