// Exposes a minimal, read-only surface to the UI. No Node APIs reach the page.
'use strict'

const { contextBridge } = require('electron')

contextBridge.exposeInMainWorld('desktop', Object.freeze({
  shell: 'electron',
}))
