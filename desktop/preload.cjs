// Exposes a minimal surface to the UI: named core calls and notices, no Node APIs, no tokens, no core address.
'use strict'

const { contextBridge, ipcRenderer } = require('electron')

const call = (name) => (input) => ipcRenderer.invoke('core:call', name, input)
const subscribe = (channel) => (listener) => {
  const handler = (_event, payload) => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('desktop', Object.freeze({
  shell: 'electron',
  // true only when the shell was started in developer mode (SHELL_DEV=1); the UI hides engineering switches otherwise.
  devMode: process.argv.includes('--desktop-dev-mode'),
  // Calls resolve to { ok, status, data } or { ok: false, status, error }.
  core: Object.freeze({
    getState: () => ipcRenderer.invoke('core:state'),
    onState: subscribe('core:state'),
    onEvent: subscribe('core:event'),
    health: call('health'),
    listSpaces: call('listSpaces'),
    snapshot: call('snapshot'),
    openDirect: call('openDirect'),
    saveLocalMessage: call('saveLocalMessage'),
    registerTask: call('registerTask'),
  }),
}))
