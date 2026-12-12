// Preload of the trusted connecting window only. The main UI never gets these calls.
'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('connecting', Object.freeze({
  about: () => ipcRenderer.invoke('connect:about'),
  sessions: () => ipcRenderer.invoke('connect:sessions'),
  answer: (yes, ref) => ipcRenderer.invoke('connect:answer', yes, ref),
}))
