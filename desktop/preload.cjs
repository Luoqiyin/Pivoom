// Exposes a minimal surface to the UI: named core calls and notices, no Node APIs, no tokens, no core address.
'use strict'

const { contextBridge, ipcRenderer, webUtils } = require('electron')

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
  // The core can keep one message between the user and the member it was said to.
  privateMemory: true,
  // Where a file the user dropped on the page lies. Only files handed over by the user have one; '' otherwise.
  pathOf: (file) => { try { return webUtils.getPathForFile(file) } catch { return '' } },
  // Calls resolve to { ok, status, data } or { ok: false, status, error }.
  core: Object.freeze({
    getState: () => ipcRenderer.invoke('core:state'),
    onState: subscribe('core:state'),
    onEvent: subscribe('core:event'),
    health: call('health'),
    listSpaces: call('listSpaces'),
    snapshot: call('snapshot'),
    readMessage: call('readMessage'),
    markRead: call('markRead'),
    getWorkbench: call('getWorkbench'),
    listWork: call('listWork'),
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
    withdrawMessage: call('withdrawMessage'),
    addAttachment: call('addAttachment'),
    readAttachment: call('readAttachment'),
    stagedAttachments: call('stagedAttachments'),
    discardAttachment: call('discardAttachment'),
    dismissQuestion: call('dismissQuestion'),
    registerTask: call('registerTask'),
    native: call('native'),
    memberSessions: call('memberSessions'),
    denySession: call('denySession'),
    listMemories: call('listMemories'),
    readMemory: call('readMemory'),
    changeMemory: call('changeMemory'),
    memorySettings: call('memorySettings'),
    // stop_now | stop_checkpoint | amend | resume | settle. Resolves to { ok, data } or { ok: false, error }.
    control: (input) => ipcRenderer.invoke('core:control', input),
    // The page can turn a request down, with a word on what to do instead. It can neither allow one nor change a
    // member's permissions: for that it only opens the shell's own windows.
    refuse: (ref, words) => ipcRenderer.invoke('core:refuse', ref, words),
    // What the user wrote beside a decision, to be posted by the page like any other message.
    onWords: subscribe('core:words'),
    reviewPermissions: () => ipcRenderer.invoke('core:review-permissions'),
    askTier: (input) => ipcRenderer.invoke('core:ask-tier', input),
    // These open a window or a dialog of the shell; nothing happens until the user confirms there.
    connectMember: (input) => ipcRenderer.invoke('core:connect', input),
    renewMember: (input) => ipcRenderer.invoke('core:renew', input),
    disconnectMember: (input) => ipcRenderer.invoke('core:disconnect', input),
    reconnectMember: (input) => ipcRenderer.invoke('core:reconnect', input),
    allowSession: (input) => ipcRenderer.invoke('core:allow-session', input),
    shareMemory: (input) => ipcRenderer.invoke('core:share-memory', input),
    forgetMemory: (input) => ipcRenderer.invoke('core:forget-memory', input),
    // Who takes a matter over, or that it is over: asked again in the shell's own dialog.
    controlWork: (input) => ipcRenderer.invoke('core:work-control', input),
    setMemorySharing: (on) => ipcRenderer.invoke('core:memory-sharing', on),
    revokeSession: (input) => ipcRenderer.invoke('core:revoke-session', input),
    getWaiting: () => ipcRenderer.invoke('core:waiting'),
    onWaiting: subscribe('core:waiting'),
  }),
}))
