// Asks which session to use. Titles come from the platform and are written as plain text.
const $ = (id) => document.getElementById(id)
const day = (iso) => { const at = new Date(iso); return `${at.getFullYear()} 年 ${at.getMonth() + 1} 月 ${at.getDate()} 日` }
const about = await window.connecting.about()

$('title').textContent = about.member ? `给「${about.member}」接上 ${about.name}` : `接入 ${about.name}`
$('until').textContent = day(about.until)
if (about.direct) $('shared').append(`它那个文件夹里的文件，${about.name} 会直接改，不来问你。`)
$('no').addEventListener('click', () => window.connecting.answer(false))
$('form').addEventListener('change', () => { $('shared').hidden = !$('form').elements.session.value })
$('form').addEventListener('submit', (event) => {
  event.preventDefault()
  $('yes').disabled = true
  window.connecting.answer(true, $('form').elements.session.value || null)
})
$('yes').focus()

const found = await window.connecting.sessions()
$('looking').hidden = found.ok && found.sessions.length > 0
$('looking').textContent = found.ok ? '没有空闲的已有会话。' : '没能列出已有的会话，可以先新开一个。'
for (const session of found.ok ? found.sessions : []) {
  const label = document.createElement('label')
  label.className = 'choice'
  const input = Object.assign(document.createElement('input'), { type: 'radio', name: 'session', value: session.ref })
  const words = document.createElement('span')
  words.append(session.title)
  if (session.last_used) words.append(Object.assign(document.createElement('span'), { className: 'soft', textContent: `最近用过：${day(session.last_used)}` }))
  label.append(input, words)
  $('sessions').append(label)
}
