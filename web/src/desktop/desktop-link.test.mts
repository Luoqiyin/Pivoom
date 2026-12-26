import assert from 'node:assert/strict'
import test from 'node:test'
import { desktopLinkText } from './view.js'

test('the desktop link says what the core reports, never what the switch alone suggests', () => {
  assert.equal(desktopLinkText(undefined), '关着')
  assert.equal(desktopLinkText({ enabled: false, status: 'off', reason: null, revision: 1 }), '关着')
  assert.equal(desktopLinkText({ enabled: true, status: 'unavailable', reason: 'no_supported_auth', revision: 2 }), '不可用 · 尚无可用的桌面授权方式')
  assert.equal(desktopLinkText({ enabled: true, status: 'unavailable', reason: 'app_not_running', revision: 2 }), '不可用 · 桌面程序没开')
  assert.equal(desktopLinkText({ enabled: true, status: 'unavailable', reason: 'unreachable', revision: 2 }), '不可用 · 连不上桌面程序')
  assert.equal(desktopLinkText({ enabled: true, status: 'unavailable', reason: 'no_conversation', revision: 2 }), '不可用 · 还没有对话在等枢间')
  assert.equal(desktopLinkText({ enabled: true, status: 'unavailable', reason: null, revision: 2 }), '不可用 · 原因没读到')
  assert.equal(desktopLinkText({ enabled: true, status: 'connected', reason: null, revision: 3 }), '已接上')
  // Switched off wins over a stale connected state.
  assert.equal(desktopLinkText({ enabled: false, status: 'connected', reason: null, revision: 4 }), '关着')
})
