// The demo page's body is desktop.html's, put in place before the UI starts. See demo-entry.ts.
const page = new DOMParser().parseFromString(await (await fetch('./desktop.html')).text(), 'text/html')
page.querySelectorAll('script').forEach((script) => script.remove())
document.body.replaceChildren(...page.body.children)
const lang = new URLSearchParams(location.search).get('lang')
  ?? (() => { try { return localStorage.getItem('pivoom.locale') } catch { return null } })()
  ?? (String(navigator.language || 'zh').toLowerCase().startsWith('zh') ? 'zh' : 'en')
if (lang === 'en') document.title = 'Pivoom (Demo)'
