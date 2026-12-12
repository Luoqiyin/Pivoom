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
    markRead: call('markRead'),
    createRoom: call('createRoom'),
    updateSpace: call('updateSpace'),
    listInbox: call('listInbox'),
    listPlatforms: call('listPlatforms'),
    search: call('search'),
    dataInfo: call('dataInfo'),
    getSettings: call('getSettings'),
    updateSettings: call('updateSettings'),
    openDirect: call('openDirect'),
    postMessage: call('postMessage'),
    registerTask: call('registerTask'),
    native: call('native'),
    // stop_now | stop_checkpoint | amend | resume | settle. Resolves to { ok, data } or { ok: false, error }.
    control: (input) => ipcRenderer.invoke('core:control', input),
    // Only opens the shell's own windows; the page can neither answer a request nor change a member's permissions.
    reviewPermissions: () => ipcRenderer.invoke('core:review-permissions'),
    askTier: (input) => ipcRenderer.invoke('core:ask-tier', input),
    // These open a window or a dialog of the shell; nothing happens until the user confirms there.
    connectMember: (input) => ipcRenderer.invoke('core:connect', input),
    renewMember: (input) => ipcRenderer.invoke('core:renew', input),
    disconnectMember: (input) => ipcRenderer.invoke('core:disconnect', input),
    getWaiting: () => ipcRenderer.invoke('core:waiting'),
    onWaiting: subscribe('core:waiting'),
  }),
}))
