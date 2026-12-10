// Exposes a minimal, read-only surface to the UI. No Node APIs reach the page.
'use strict'

const { contextBridge } = require('electron')

contextBridge.exposeInMainWorld('desktop', Object.freeze({
  shell: 'electron',
  // true only when the shell was started in developer mode (SHELL_DEV=1); the UI hides engineering switches otherwise.
  devMode: process.argv.includes('--desktop-dev-mode'),
}))
