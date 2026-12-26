import test from 'node:test'
import assert from 'node:assert/strict'
import { calls, card, nameless, related } from './session-catalog.mts'

const row = (n: number, title: string | null, extra = {}) => ({ session_key: 'k' + n, session_ref: `session-${String(n).padStart(8, '0')}-1111-4222-8333-444455556666`, title, purpose: null, progress: null, next: null, cwd: 'C:\\work\\misc', ...extra })
const rows = [row(1, '逆向关闭输入法广告'), row(2, '后续处理日常杂事'), row(3, '接手任务'), row(4, '接手任务', { cwd: 'C:\\work\\orchard' }), row(5, null), row(6, 'Kitchen plan', { progress: 'tiles ordered' }),
  ...Array.from({ length: 40 }, (_, i) => row(100 + i, `广场·12-${i}·小青`))]
const names = (text: string) => related(rows, text).map(r => r.session_key)

test('sessions a message is about: by name, by part of the id, by what it is for, and none for small talk', () => {
  assert.deepEqual(names('把输入法的广告再关一下'), ['k1'])
  assert.deepEqual(names('换到「后续处理日常杂事」'), ['k2'])
  assert.deepEqual(names('用 00000006 那条'), ['k6'])
  assert.deepEqual(names('how is the kitchen going'), ['k6'])
  for (const text of ['你好，在吗', '接着上次的工作继续', 'ok', '']) assert.deepEqual(names(text), [], text)
})
test('two of one name both come up, told apart by id and folder', () => {
  assert.deepEqual(names('换到接手任务').sort(), ['k3', 'k4'])
  const [one, two] = [rows[2], rows[3]].map(r => card({ key: r.session_key, title: r.title, cwd: r.cwd, spaces: [], context: { status: 'unknown' } }, r.session_ref))
  assert.notEqual(one.id, two.id); assert.notEqual(one.cwd, two.cwd)
  assert.deepEqual(Object.keys(one).sort(), ['cwd', 'id', 'key', 'title'], 'nothing empty is sent')
})
test('the user calls for a session by its full name or id; a mention, a refusal or a doubt is no call', () => {
  const [plan, take, orchard] = [row(7, '果园浇水表'), row(3, '接手任务'), row(8, '果园浇水表二号')]
  const yes = (text: string, one = plan, others = [take]) => calls(text, one, others)
  for (const text of ['换到「果园浇水表」', '各自分别换到旧会话：甲换到「接手任务」，乙换到「果园浇水表」。换好了各回一句', '回到果园浇水表那条会话', '用 00000007 那条', 'Switch to "果园浇水表" please']) assert.ok(yes(text), text)
  for (const text of ['果园浇水表做到哪了', '不要换到「果园浇水表」', "don't switch to 果园浇水表", '换到果园那条会话', '你好', '', '换到「接手任务」']) assert.ok(!yes(text), text)
  assert.ok(!yes('换到「果园浇水表」', plan, [row(9, '果园浇水表')]), 'two of that name')
  assert.ok(yes('用 00000007 那条', plan, [row(9, '果园浇水表')]), 'the id tells them apart')
  assert.ok(!yes('换到「果园浇水表二号」会话', plan, [orchard])); assert.ok(yes('换到「果园浇水表二号」会话', orchard, [plan]))
  const named = row(10, 'DeepSeek Harness')
  assert.ok(!calls('@DeepSeek Harness 换到旧会话', named, [], ['DeepSeek Harness'])); assert.ok(calls('换到「DeepSeek Harness」那条会话', named, [], ['DeepSeek Harness']))
  assert.ok(!calls('换到「枢间正式答复协议」会话', row(1, '枢间正式答复协议'), []), 'nor is the start of our own prompt')
})
test('the start of our own prompt is no name', () => {
  assert.ok(nameless(row(1, '枢间正式答复协议。你在本轮'))); assert.ok(nameless(row(1, null)))
  assert.ok(!nameless(row(1, null, { purpose: '整理' }))); assert.ok(!nameless(row(1, '接手任务')))
})
