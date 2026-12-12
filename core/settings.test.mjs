import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SETTINGS, applySettings, nameOf, namesOf, settingsOf, storageInfo } from './settings.mjs'

const members = [
  { member_id: 'claude', default_name: 'Claude' },
  { member_id: 'codex', default_name: 'Codex' },
]

test('settingsOf：没有保存时给默认值，defaults 同时给出', () => {
  const { settings, defaults } = settingsOf()
  assert.equal(settings.names.human, '我')
  assert.deepEqual(settings.names.members, {})
  assert.deepEqual(settings.notify, { desktop: true, rooms: 'dot', member_rooms: false })
  assert.equal(defaults.names.human, DEFAULT_SETTINGS.names.human)
  assert.equal(defaults.notify.rooms, 'dot')
})

test('settingsOf：只覆盖保存过的键，其余仍是默认', () => {
  const { settings } = settingsOf({ names: { human: '老大' }, notify: { rooms: 'none' } })
  assert.equal(settings.names.human, '老大')
  assert.equal(settings.notify.rooms, 'none')
  assert.equal(settings.notify.desktop, true)
  assert.equal(settings.notify.member_rooms, false)
})

test('applySettings：只改传了的字段，别的原样保留', () => {
  const first = applySettings({}, { notify: { desktop: false } })
  assert.equal(first.changed, true)
  assert.equal(first.saved.notify.desktop, false)
  const second = applySettings(first.saved, { names: { human: '老大' } })
  assert.equal(second.saved.notify.desktop, false)
  assert.equal(second.saved.names.human, '老大')
})

test('applySettings：写 null 恢复默认，并把键删掉（不是存 null）', () => {
  const saved = { names: { human: '老大' }, notify: { desktop: false } }
  const back = applySettings(saved, { names: { human: null }, notify: { desktop: null } })
  assert.equal(back.error, undefined)
  assert.equal(back.saved.names?.human, undefined)
  assert.equal(back.saved.notify?.desktop, undefined)
  assert.equal(settingsOf(back.saved).settings.names.human, '我')
  assert.equal(settingsOf(back.saved).settings.notify.desktop, true)
})

test('applySettings：没有真变化时 changed=false', () => {
  const same = applySettings({ notify: { desktop: false } }, { notify: { desktop: false } })
  assert.equal(same.changed, false)
  const viaNull = applySettings({}, { notify: { desktop: null } })
  assert.equal(viaNull.changed, false)
})

test('applySettings：不认识的字段报错并给完整路径，不悄悄忽略', () => {
  assert.deepEqual(applySettings({}, { notify: { sounds: true } }), { error: 'invalid_settings', field: 'notify.sounds' })
  assert.deepEqual(applySettings({}, { names: { human: 'a', nick: 'b' } }), { error: 'invalid_settings', field: 'names.nick' })
  assert.deepEqual(applySettings({}, { layout: { wide: true } }), { error: 'invalid_settings', field: 'layout' })
  assert.deepEqual(applySettings({}, { notify: { rooms: 'badge' } }), { error: 'invalid_setting', field: 'notify.rooms' })
  assert.deepEqual(applySettings({}, { notify: { desktop: 'yes' } }), { error: 'invalid_setting', field: 'notify.desktop' })
})

test('名字校验：去首尾空格、1–20 个字、不含 @（与首期一致）', () => {
  assert.equal(applySettings({}, { names: { human: '  老大  ' } }).saved.names.human, '老大')
  assert.equal(applySettings({}, { names: { human: '' } }).error, 'invalid_name')
  assert.equal(applySettings({}, { names: { human: '   ' } }).error, 'invalid_name')
  assert.equal(applySettings({}, { names: { human: 'x'.repeat(21) } }).error, 'invalid_name')
  assert.equal(applySettings({}, { names: { human: 'x'.repeat(20) } }).error, undefined)
  assert.equal(applySettings({}, { names: { human: 'a@b' } }).error, 'invalid_name')
  assert.equal(applySettings({}, { names: { human: 7 } }).error, 'invalid_name')
})

test('重名：和所有人比、不分大小写；报错指回刚改的那个字段', () => {
  const clash = applySettings({}, { names: { human: 'CLAUDE' } }, { members })
  assert.deepEqual(clash, { error: 'duplicate_name', field: 'names.human' })
  const memberClash = applySettings({}, { names: { members: { codex: 'claude' } } }, { members })
  assert.deepEqual(memberClash, { error: 'duplicate_name', field: 'names.members.codex' })
  const ok = applySettings({}, { names: { members: { codex: '小码' } } }, { members })
  assert.equal(ok.error, undefined)
  assert.equal(ok.saved.names.members.codex, '小码')
})

test('nameOf：没改过用默认名（default_name），改过用改的', () => {
  assert.equal(nameOf(members[0], {}), 'Claude')
  assert.equal(nameOf(members[1], { names: { members: { codex: '小码' } } }), '小码')
  assert.equal(nameOf({ member_id: 'x', display_name: '显示名' }, {}), '显示名')
})

test('nameOf：默认名撞车时给后来的加 ·2 / ·3，不分大小写', () => {
  const twins = [
    { member_id: 'a', default_name: 'Codex' },
    { member_id: 'b', default_name: 'codex' },
    { member_id: 'c', default_name: 'Codex' },
  ]
  const { members: rows, byId } = namesOf(twins, {})
  assert.deepEqual(rows.map(row => row.name), ['Codex', 'codex·2', 'Codex·3'])
  assert.equal(byId.c, 'Codex·3')
})

test('namesOf：人类名也占位，成员不会和人类重名', () => {
  const { human, byId } = namesOf([{ member_id: 'a', default_name: '我' }], { names: { human: '老大' } })
  assert.equal(human, '老大')
  assert.equal(byId.a, '我')
})

test('storageInfo：把目录下所有文件字节加起来（含 -wal/-shm）', () => {
  const tree = {
    'db.sqlite': 100,
    'db.sqlite-wal': 20,
    'db.sqlite-shm': 4,
  }
  const io = {
    readdir: dir => (dir === 'D:/data'
      ? Object.keys(tree).map(name => ({ name, isDirectory: () => false }))
      : []),
    stat: full => ({ isFile: () => true, size: tree[full.split(/[\\/]/).pop()] ?? 0 }),
  }
  const info = storageInfo('D:/data', io)
  assert.equal(info.bytes, 124)
  assert.equal(info.location, 'D:/data')
})

test('storageInfo：目录不存在时给 0，不抛', () => {
  const info = storageInfo('D:/nope', { readdir: () => { throw new Error('ENOENT') } })
  assert.equal(info.bytes, 0)
})
