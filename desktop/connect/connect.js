// Says what connecting means, and takes a yes or a no. Which session is used is not asked: the member decides that.
const $ = (id) => document.getElementById(id)
const day = (iso) => { const at = new Date(iso); return `${at.getFullYear()} 年 ${at.getMonth() + 1} 月 ${at.getDate()} 日` }
const about = await window.connecting.about()

$('title').textContent = about.member ? `给「${about.member}」接上 ${about.name}` : `接入 ${about.name}`
$('until').textContent = day(about.until)
for (const node of document.querySelectorAll('.platform')) node.textContent = about.name
$('no').addEventListener('click', () => window.connecting.answer(false))
$('form').addEventListener('submit', (event) => {
  event.preventDefault()
  $('yes').disabled = true
  window.connecting.answer(true)
})
$('yes').focus()
