// Preload of the trusted approval window only. The main UI never gets these calls.
'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('approval', Object.freeze({
  list: () => ipcRenderer.invoke('permission:list'),
  decide: (challenge, allow, words) => ipcRenderer.invoke('permission:decide', challenge, allow, words),
  onList: (listener) => ipcRenderer.on('permission:list', (_event, payload) => listener(payload)),
}))
