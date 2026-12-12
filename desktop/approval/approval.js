// One request at a time. Everything from the platform is written as plain text.
const $ = (id) => document.getElementById(id)
const KIND = { read: '读取', search: '搜索', create: '新建文件', edit: '修改文件', delete: '删除', move: '移动', file_change: '改动文件（含移动或删除）', write: '写入文件', permissions: '一组权限', execute: '运行命令', network: '联网', fetch: '联网读取', unknown: '平台没有说明类型' }
let current = null
let armed = false

// The core shows line breaks as \n inside a quoted command. Keep the mark and also break the line there.
const layout = (text) => text.replace(/"(?:[^"\\]|\\.)*"/g, (quoted) => quoted.replace(/\\(.)/g, (mark, char) => (char === 'n' ? mark + '\n' : mark)))

// Text below the fold could be the part that matters: "allow" stays off until every field was seen to its end.
const FIELDS = ['title', 'impact']
const unseen = new Set()
function look() {
  for (const key of [...unseen]) {
    const node = $(key)
    if (node.scrollHeight - node.scrollTop - node.clientHeight < 4) unseen.delete(key)
  }
  $('more').hidden = !unseen.size
  $('allow').disabled = !armed || unseen.size > 0
}
for (const key of FIELDS) $(key).addEventListener('scroll', look)
addEventListener('resize', look)

let armTimer = null
// With words written neither button stands out: they may go with a yes or with a no.
const label = () => { $('card').classList.toggle('said', Boolean($('words').value.trim())); $('deny').textContent = $('words').value.trim() ? `不允许，让 ${$('member').textContent} 改` : '不允许' }
$('words').addEventListener('input', label)

function show(list) {
  const next = list[0]
  $('card').hidden = !next
  if (!next) return
  $('count').textContent = list.length > 1 ? `还有 ${list.length - 1} 项在等` : ''
  if (next.challenge === current) return
  current = next.challenge
  $('member').textContent = next.member_name || next.member_id || '成员'
  for (const key of ['title', 'tool', 'impact']) $(key).textContent = layout(String(next[key] ?? '平台没有说明'))
  $('tool').textContent = KIND[next.tool] || $('tool').textContent
  $('error').textContent = ''
  $('words').value = ''
  label()
  $('deny').disabled = false
  armed = false
  for (const key of FIELDS) { $(key).scrollTop = 0; unseen.add(key) }
  look()
  $('deny').focus()
  // A request can pop up while the user is clicking elsewhere: arm "allow" only after a moment.
  clearTimeout(armTimer)
  armTimer = setTimeout(() => { armed = true; look() }, 800)
}

async function answer(allow) {
  const challenge = current
  armed = false
  clearTimeout(armTimer)
  $('deny').disabled = $('allow').disabled = true
  const result = await window.approval.decide(challenge, allow, $('words').value)
  if (!result.ok && current === challenge) $('error').textContent = '没有确认送达，请回到主窗口看最新状态。'
}

$('deny').addEventListener('click', () => answer(false))
$('allow').addEventListener('click', () => answer(true))
window.approval.onList(show)
show(await window.approval.list())
