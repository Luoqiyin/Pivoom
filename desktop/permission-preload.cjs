// Preload of the trusted approval window only. The main UI never gets these calls.
// @ts-check
// A sandboxed preload cannot strip types, so this one stays JavaScript and is checked against shared/bridge.mts.
'use strict'

const { contextBridge, ipcRenderer } = require('electron')

/** @type {import('../shared/index.mts').ApprovalBridge} */
const approval = {
  list: () => ipcRenderer.invoke('permission:list'),
  decide: (challenge, allow, words) => ipcRenderer.invoke('permission:decide', challenge, allow, words),
  onList: (listener) => { ipcRenderer.on('permission:list', (_event, payload) => listener(payload)) },
  onElsewhere: (listener) => { ipcRenderer.on('permission:elsewhere', (_event, payload) => listener(payload)) },
}
contextBridge.exposeInMainWorld('approval', Object.freeze(approval))
