// Preload of the shell's own question windows only. The main UI never gets these calls.
// @ts-check
// A sandboxed preload cannot strip types, so this one stays JavaScript and is checked against shared/bridge.mts.
'use strict'

const { contextBridge, ipcRenderer } = require('electron')

/** @type {import('../shared/index.mts').ConnectingBridge} */
const connecting = {
  about: () => ipcRenderer.invoke('connect:about'),
  size: (height) => ipcRenderer.invoke('connect:size', height),
  answer: (yes, text) => ipcRenderer.invoke('connect:answer', yes, text),
}
contextBridge.exposeInMainWorld('connecting', Object.freeze(connecting))
