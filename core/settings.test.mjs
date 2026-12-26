import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  LOOK_IMAGE_MAX,
  parseLook,
  DEFAULT_SETTINGS, applySettings, assignDefaultNames, nameOf, namesOf, settingsOf, storageInfo,
} from './settings.mjs'

const twins = [
  { member_id: 'a', default_name: 'Codex' },
  { member_id: 'b', default_name: 'codex' },
  { member_id: 'c', default_name: 'Codex' },
]

test('settingsOf：没有保存时给默认值，defaults 同时给出', () => {
  const { settings, defaults } = settingsOf()
  assert.equal(settings.names.human, '我')
  assert.deepEqual(settings.names.members, {})
  assert.deepEqual(settings.notify, { desktop: true, rooms: 'dot', member_rooms: false })
  assert.equal(defaults.names.human, DEFAULT_SETTINGS.names.human)
})

test('settingsOf：只覆盖保存过的键，其余仍是默认', () => {
  const { settings } = settingsOf({ names: { human: '队长' }, notify: { rooms: 'none' } })
  assert.equal(settings.names.human, '队长')
  assert.equal(settings.notify.rooms, 'none')
  assert.equal(settings.notify.desktop, true)
})

test('applySettings：只改传了的字段，别的原样保留', () => {
  const first = applySettings({}, { notify: { desktop: false } })
  assert.equal(first.changed, true)
  const second = applySettings(first.saved, { names: { human: '队长' } })
  assert.equal(second.saved.notify.desktop, false)
  assert.equal(second.saved.names.human, '队长')
})

test('applySettings：写 null 恢复默认，并把键删掉', () => {
  const back = applySettings({ names: { human: '队长' }, notify: { desktop: false } },
    { names: { human: null }, notify: { desktop: null } })
  assert.equal(back.saved.names?.human, undefined)
  assert.equal(settingsOf(back.saved).settings.names.human, '我')
  assert.equal(settingsOf(back.saved).settings.notify.desktop, true)
})

test('applySettings：没有真变化时 changed=false', () => {
  assert.equal(applySettings({ notify: { desktop: false } }, { notify: { desktop: false } }).changed, false)
  assert.equal(applySettings({}, { notify: { desktop: null } }).changed, false)
})

test('applySettings：不认识的字段报错并给完整路径', () => {
  assert.deepEqual(applySettings({}, { notify: { sounds: true } }), { error: 'invalid_settings', field: 'notify.sounds' })
  assert.deepEqual(applySettings({}, { layout: { wide: true } }), { error: 'invalid_settings', field: 'layout' })
  assert.deepEqual(applySettings({}, { notify: { rooms: 'badge' } }), { error: 'invalid_setting', field: 'notify.rooms' })
  assert.deepEqual(applySettings({}, { notify: { desktop: 'yes' } }), { error: 'invalid_setting', field: 'notify.desktop' })
})

test('名字校验：去首尾空格、1–20 个字、不含 @', () => {
  assert.equal(applySettings({}, { names: { human: '  队长  ' } }).saved.names.human, '队长')
  assert.equal(applySettings({}, { names: { human: '' } }).error, 'invalid_name')
  assert.equal(applySettings({}, { names: { human: 'x'.repeat(21) } }).error, 'invalid_name')
  assert.equal(applySettings({}, { names: { human: 'x'.repeat(20) } }).error, undefined)
  assert.equal(applySettings({}, { names: { human: 'a@b' } }).error, 'invalid_name')
})

test('两位成员默认名相同，不影响改设置（第 3 条）', () => {
  const same = [{ member_id: 'a', default_name: 'Codex' }, { member_id: 'b', default_name: 'Codex' }]
  const result = applySettings({}, { notify: { desktop: false } }, { members: same })
  assert.equal(result.error, undefined, '默认名撞车不是用户改出来的冲突，不该拦')
  assert.equal(result.saved.notify.desktop, false)
})

test('改名撞到别人已有的名字才报 duplicate_name，并指回刚改的字段', () => {
  const defaults = assignDefaultNames(twins, {})
  const members = twins.map(member => ({ ...member, default_name: defaults[member.member_id] }))
  assert.equal(defaults.b, 'codex·2')
  const clash = applySettings({}, { names: { members: { a: 'codex·2' } } }, { members })
  assert.deepEqual(clash, { error: 'duplicate_name', field: 'names.members.a' })
  const vsHuman = applySettings({}, { names: { human: 'CODEX' } }, { members })
  assert.deepEqual(vsHuman, { error: 'duplicate_name', field: 'names.human' })
  const ok = applySettings({}, { names: { members: { a: '小码' } } }, { members })
  assert.equal(ok.error, undefined)
})

test('接入时存下默认名：显示与查重都用存的那份，别人名字不动', () => {
  // 接入时调一次 assignDefaultNames 存下来，之后一直用这份
  const stored = assignDefaultNames(twins, {})
  const shown = namesOf(twins, {}, { defaults: stored }).byId
  assert.deepEqual(shown, { a: 'Codex', b: 'codex·2', c: 'Codex·3' })
  // 想改成别人正在用的名字 → 拒绝；拒绝之后谁的名字都没变
  const clash = applySettings({}, { names: { members: { a: 'codex·2' } } }, { members: twins, defaults: stored })
  assert.deepEqual(clash, { error: 'duplicate_name', field: 'names.members.a' })
  assert.deepEqual(namesOf(twins, {}, { defaults: stored }).byId, shown)
  // 改成没人用的名字 → 接受，且只有他变
  const ok = applySettings({}, { names: { members: { a: '阿码' } } }, { members: twins, defaults: stored })
  assert.equal(ok.error, undefined)
  const after = namesOf(twins, ok.saved, { defaults: stored }).byId
  assert.deepEqual(after, { a: '阿码', b: 'codex·2', c: 'Codex·3' })
})

test('改名不会牵动别人的名字（第 4 条）', () => {
  const defaults = assignDefaultNames(twins, {})
  const members = twins.map(member => ({ ...member, default_name: defaults[member.member_id] }))
  const saved = applySettings({}, { names: { members: { a: '阿码' } } }, { members }).saved
  const after = namesOf(members, saved, { defaults })
  assert.deepEqual(after.members.map(row => row.name), ['阿码', 'codex·2', 'Codex·3'])
})

test('assignDefaultNames：撞车按传入顺序加 ·2 / ·3，不分大小写', () => {
  const names = assignDefaultNames(twins, {})
  assert.deepEqual(names, { a: 'Codex', b: 'codex·2', c: 'Codex·3' })
})

test('assignDefaultNames：人类名与别人改过的名字先占位', () => {
  const members = [{ member_id: 'a', default_name: '队长' }, { member_id: 'b', default_name: '我' }]
  const names = assignDefaultNames(members, { saved: { names: { human: '队长' } } })
  assert.equal(names.a, '队长·2')
  assert.equal(names.b, '我')
})

test('nameOf：改过用改的，没改过用 default_name，不再现算后缀', () => {
  assert.equal(nameOf({ member_id: 'a', default_name: 'Codex' }, {}), 'Codex')
  assert.equal(nameOf({ member_id: 'a', default_name: 'Codex' }, { names: { members: { a: '阿码' } } }), '阿码')
})

test('storageInfo：缺省实现读真实目录（第 1 条）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'storage-'))
  writeFileSync(join(dir, 'db.sqlite'), Buffer.alloc(5000, 1))
  mkdirSync(join(dir, 'nested'))
  writeFileSync(join(dir, 'nested', 'db.sqlite-wal'), Buffer.alloc(300, 2))
  const info = storageInfo(dir)
  assert.equal(info.bytes, 5300, '不注入 io 时必须走真正的 node:fs')
  assert.equal(info.location, dir)
})

test('storageInfo：注入时按注入的读数算', () => {
  const tree = { 'db.sqlite': 100, 'db.sqlite-wal': 20 }
  const io = {
    readdir: () => Object.keys(tree).map(name => ({ name, isDirectory: () => false })),
    stat: full => ({ isFile: () => true, size: tree[full.split(/[\\/]/).pop()] ?? 0 }),
  }
  assert.equal(storageInfo('D:/data', io).bytes, 120)
})

test('storageInfo：目录不存在时给 0，不抛', () => {
  assert.equal(storageInfo('D:/nope').bytes, 0)
})

test('looks：三种头像都能存，多余字段不留，写 null 恢复默认', () => {
  const src = 'data:image/webp;base64,UklGRg=='
  let r = applySettings({}, { looks: { members: { a: { kind: 'text', text: ' 喵 ', hue: 35, extra: 1 }, b: { kind: 'image', src }, c: { kind: 'preset', id: 'cat-1' }, d: { kind: 'preset', id: 'agent-x', hue: 160 } } } })
  assert.deepEqual(r.saved.looks.members, { a: { kind: 'text', text: '喵', hue: 35 }, b: { kind: 'image', src }, c: { kind: 'preset', id: 'cat-1' }, d: { kind: 'preset', id: 'agent-x', hue: 160 } })
  assert.deepEqual(settingsOf(r.saved).settings.looks.members.a, { kind: 'text', text: '喵', hue: 35 })
  assert.deepEqual(settingsOf().settings.looks, { members: {} })
  r = applySettings(r.saved, { looks: { members: { a: null, b: null, c: null, d: null } } })
  assert.equal(r.saved.looks, undefined)
  assert.equal(r.changed, true)
})

test('looks：不合规的头像一律拒收，并给完整路径', () => {
  const bad = [
    { kind: 'text', text: '', hue: 10 }, { kind: 'text', text: '三个字', hue: 10 }, { kind: 'text', text: '@', hue: 10 },
    { kind: 'text', text: 'A', hue: 360 }, { kind: 'text', text: 'A', hue: 1.5 },
    { kind: 'image', src: 'https://example.com/a.png' }, { kind: 'image', src: 'data:image/svg+xml;base64,PHN2Zz4=' },
    { kind: 'image', src: 'data:image/png;base64,' + 'A'.repeat(LOOK_IMAGE_MAX) },
    { kind: 'preset', id: '../x' }, { kind: 'preset', id: 'a', hue: 400 }, { kind: 'preset', id: 'a', hue: '10' }, { kind: 'other' }, 'A', [],
  ]
  for (const look of bad) {
    const r = applySettings({}, { looks: { members: { m1: look } } })
    assert.equal(r.error, 'invalid_setting', JSON.stringify(look).slice(0, 60))
    assert.equal(r.field, 'looks.members.m1')
  }
  assert.equal(applySettings({}, { looks: { human: { kind: 'preset', id: 'a' } } }).error, 'invalid_settings')
})

test('looks：两个表情算两个字，存下来的坏头像读出时被丢掉', () => {
  assert.equal(parseLook({ kind: 'text', text: '👩‍💻🐱', hue: 0 }).error, undefined)
  const { settings } = settingsOf({ looks: { members: { ok: { kind: 'preset', id: 'a' }, bad: { kind: 'image', src: 'javascript:1' } } } })
  assert.deepEqual(Object.keys(settings.looks.members), ['ok'])
})
