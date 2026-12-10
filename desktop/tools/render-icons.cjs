// Renders assets/icons/*.svg to PNG (tray: 16 and 32 px; app icon: 16/32/48/256 px) using Electron's canvas.
// Run: electron tools/render-icons.cjs
'use strict'
const { app, BrowserWindow } = require('electron')
const fs = require('node:fs')
const path = require('node:path')

const SRC = path.join(__dirname, '..', 'assets', 'icons')
const OUT = path.join(__dirname, '..', 'assets', 'png')

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false })
  await win.loadURL('about:blank')
  fs.mkdirSync(OUT, { recursive: true })
  let count = 0
  for (const file of fs.readdirSync(SRC).filter((f) => f.endsWith('.svg'))) {
    const svg64 = fs.readFileSync(path.join(SRC, file)).toString('base64')
    const base = file.replace(/\.svg$/, '')
    const sizes = base === 'app-icon' ? [16, 32, 48, 256] : [16, 32]
    for (const size of sizes) {
      const dataUrl = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const img = new Image()
        img.onload = () => {
          const c = document.createElement('canvas'); c.width = ${size}; c.height = ${size}
          c.getContext('2d').drawImage(img, 0, 0, ${size}, ${size}); resolve(c.toDataURL('image/png'))
        }
        img.onerror = () => reject(new Error('svg load failed'))
        img.src = 'data:image/svg+xml;base64,${svg64}'
      })`)
      fs.writeFileSync(path.join(OUT, `${base}-${size}.png`), Buffer.from(dataUrl.split(',')[1], 'base64'))
      count++
    }
  }
  console.log('rendered', count, 'files')
  app.quit()
})
