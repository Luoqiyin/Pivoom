// The page reads fine without this. It opens the version a link points to, and opens or closes all of them.
(() => {
  const all = [...document.querySelectorAll('details.version')]
  const button = document.querySelector('.tools button')
  const label = () => { button.textContent = all.every((one) => one.open) ? button.dataset.none : button.dataset.all }
  const show = () => {
    const one = all.find((each) => `#${each.id}` === location.hash)
    if (one) { one.open = true; one.scrollIntoView() }
    for (const link of document.querySelectorAll('[data-keep-hash]')) link.hash = one ? location.hash : ''
  }
  // Opened straight from the disk there is no server to turn a folder into its page.
  if (location.protocol === 'file:') for (const link of document.querySelectorAll('a[href$="/"]')) link.href += 'index.html'
  button.hidden = false
  button.addEventListener('click', () => { const open = !all.every((one) => one.open); for (const one of all) one.open = open; label() })
  for (const one of all) one.addEventListener('toggle', label)
  addEventListener('hashchange', show)
  // A second click on the same link changes no hash, but still has to open what it points to.
  document.addEventListener('click', (event) => { const link = event.target.closest('a[href^="#v"]'); if (link && link.hash === location.hash) show() })
  show(); label()
})()
