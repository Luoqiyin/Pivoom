// Exposes a minimal surface to the UI: named core calls and notices, no Node APIs, no tokens, no core address.
// @ts-check
// A sandboxed preload cannot strip types, so this one stays JavaScript and is checked against shared/bridge.mts.
'use strict'

const { contextBridge, ipcRenderer, webUtils } = require('electron')

/** @typedef {import('../shared/index.mts').DesktopBridge} DesktopBridge */
/** @typedef {import('../shared/index.mts').CallName} CallName */

/** @type {(name: CallName) => (input?: unknown) => Promise<any>} */
const call = (name) => (input) => ipcRenderer.invoke('core:call', name, input)
// Object.freeze, with the type of what it is given: the calls below take theirs from the shared bridge.
/** @type {<T>(value: T) => T} */
const freeze = Object.freeze
/** @type {(channel: string) => (listener: (payload: any) => void) => () => void} */
const subscribe = (channel) => (listener) => {
  /** @param {unknown} _event @param {unknown} payload */
  const handler = (_event, payload) => listener(payload)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const versionArg = process.argv.find((arg) => arg.startsWith('--desktop-app-version='))
const appVersion = versionArg ? versionArg.slice('--desktop-app-version='.length) : ''

/** @type {DesktopBridge} */
const desktop = {
  shell: 'electron',
  // true only when the shell was started in developer mode (SHELL_DEV=1); the UI hides engineering switches otherwise.
  devMode: process.argv.includes('--desktop-dev-mode'),
  appVersion,
  openDataFolder: () => ipcRenderer.invoke('app:open-data-folder'),
  // Where the data is kept. The shell picks the folder, asks, and moves it at the next start.
  dataPlace: freeze({
    state: () => ipcRenderer.invoke('place:state'),
    move: (usual) => ipcRenderer.invoke('place:move', usual === true),
    drop: () => ipcRenderer.invoke('place:drop'),
    restart: () => ipcRenderer.invoke('app:restart'),
  }),
  // The readable folders of goals, projects and tasks.
  showNamedFile: (ask) => ipcRenderer.invoke('file:show', ask),
  archive: freeze({
    state: () => ipcRenderer.invoke('archive:state'),
    open: (folder) => ipcRenderer.invoke('archive:open', folder),
    trash: (folder) => ipcRenderer.invoke('archive:trash', folder),
    move: (usual) => ipcRenderer.invoke('archive:move', usual === true),
  }),
  // The core can keep one message between the user and the member it was said to.
  privateMemory: true,
  // Where a file the user dropped on the page lies. Only files handed over by the user have one; '' otherwise.
  pathOf: (file) => { try { return webUtils.getPathForFile(/** @type {File} */ (file)) } catch { return '' } },
  // Opt-in custom theme script flag; CSP relaxes for main UI only after restart.
  themeScripts: freeze({
    active: process.argv.includes('--desktop-theme-scripts'),
    set: (on) => ipcRenderer.invoke('theme:set-scripts', Boolean(on)),
  }),
  // The language chosen in settings, so the shell's own dialogs follow it; null is the system's.
  setLanguage: (language) => ipcRenderer.invoke('language:set', language),
  setAppearance: (look) => ipcRenderer.invoke('appearance:set', look),
  // Community avatar packs persisted inside Electron userData.
  avatarPacks: freeze({
    list: () => ipcRenderer.invoke('avatars:list'),
    save: (pack) => ipcRenderer.invoke('avatars:save', pack),
    remove: (packId) => ipcRenderer.invoke('avatars:remove', String(packId || '')),
  }),
  browser: freeze({
    state: () => ipcRenderer.invoke('browser:state'),
    onState: subscribe('browser:state'),
    place: (rect) => ipcRenderer.send('browser:place', rect),
    go: (typed, fresh) => ipcRenderer.invoke('browser:go', String(typed), fresh === true),
    find: (text, back) => ipcRenderer.send('browser:find', String(text), back === true),
    onWant: subscribe('browser:want'),
    act: (name, tab) => ipcRenderer.invoke('browser:act', String(name), tab === undefined ? undefined : String(tab)),
  }),
  // Calls resolve to { ok, status, data } or { ok: false, status, error }.
  core: freeze({
    getState: () => ipcRenderer.invoke('core:state'),
    onState: subscribe('core:state'),
    onEvent: subscribe('core:event'),
    health: call('health'),
    listSpaces: call('listSpaces'),
    snapshot: call('snapshot'),
    readMessage: call('readMessage'),
    markRead: call('markRead'),
    getWorkbench: call('getWorkbench'),
    getBoard: call('getBoard'),
    controlBoard: call('controlBoard'),
    listSchedules: call('listSchedules'),
    controlSchedule: call('controlSchedule'),
    listWork: call('listWork'),
    createRoom: call('createRoom'),
    updateSpace: call('updateSpace'),
    listInbox: call('listInbox'),
    listPlatforms: call('listPlatforms'),
    getMemberModels: call('getMemberModels'),
    getMemberUsage: call('getMemberUsage'),
    setMemberModel: call('setMemberModel'),
    getUsageLimits: call('getUsageLimits'),
    setUsageLimit: call('setUsageLimit'),
    sessionContracts: call('sessionContracts'),
    surfaceConversations: call('surfaceConversations'),
    surfacePermissions: call('surfacePermissions'),
    surfaceWritePermission: call('surfaceWritePermission'),
    surfaceRenameConversation: call('surfaceRenameConversation'),
    readSessionAssignment: call('readSessionAssignment'),
    setSessionAssignment: call('setSessionAssignment'),
    cancelSessionAssignment: call('cancelSessionAssignment'),
    sessionPinNew: call('sessionPinNew'),
    readSessionCustomization: call('readSessionCustomization'),
    readSessionCustomizationItem: call('readSessionCustomizationItem'),
    listSessionCustomizationOverrides: call('listSessionCustomizationOverrides'),
    writeSessionCustomization: call('writeSessionCustomization'),
    clearSessionCustomization: call('clearSessionCustomization'),
    search: call('search'),
    dataInfo: call('dataInfo'),
    getSettings: call('getSettings'),
    updateSettings: call('updateSettings'),
    openDirect: call('openDirect'),
    postMessage: call('postMessage'),
    withdrawMessage: call('withdrawMessage'),
    interjectMessage: call('interjectMessage'),
    addAttachment: call('addAttachment'),
    readAttachment: call('readAttachment'),
    stagedAttachments: call('stagedAttachments'),
    discardAttachment: call('discardAttachment'),
    dismissQuestion: call('dismissQuestion'),
    registerTask: call('registerTask'),
    native: call('native'),
    listProcess: call('listProcess'),
    readProcess: call('readProcess'),
    readProcessStep: call('readProcessStep'),
    readNamedFile: call('readNamedFile'),
    translateProcess: call('translateProcess'),
    stopDiscussion: call('stopDiscussion'),
    roomRemoval: call('roomRemoval'),
    clearProcess: call('clearProcess'),
    translator: call('translator'),
    installTranslator: call('installTranslator'),
    removeTranslator: call('removeTranslator'),
    memberSessions: call('memberSessions'),
    openSessionInDesktop: call('openSessionInDesktop'),
    denySession: call('denySession'),
    listMemories: call('listMemories'),
    readMemory: call('readMemory'),
    changeMemory: call('changeMemory'),
    memorySettings: call('memorySettings'),
    // stop_now | stop_checkpoint | amend | resume | settle. Resolves to { ok, data } or { ok: false, error }.
    control: (input) => ipcRenderer.invoke('core:control', input),
    // The user answers a request on its card. The shell takes no yes from the page while themes may run scripts in it,
    // and never lets the page change a member's permissions: for that it only opens the shell's own windows.
    refuse: (ref, words) => ipcRenderer.invoke('core:refuse', ref, words),
    allow: (ref, answer) => ipcRenderer.invoke('core:allow', ref, answer),
    onShowRequest: subscribe('core:show-request'),
    // What the user wrote beside a decision, to be posted by the page like any other message.
    onWords: subscribe('core:words'),
    onElsewhere: subscribe('core:elsewhere'),
    reviewPermissions: () => ipcRenderer.invoke('core:review-permissions'),
    askTier: (input) => ipcRenderer.invoke('core:ask-tier', input),
    // These open a window or a dialog of the shell; nothing happens until the user confirms there.
    connectMember: (input) => ipcRenderer.invoke('core:connect', input),
    connectMembers: (input) => ipcRenderer.invoke('core:connect-several', input),
    onJoined: subscribe('core:joined'),
    renewMember: (input) => ipcRenderer.invoke('core:renew', input),
    disconnectMember: (input) => ipcRenderer.invoke('core:disconnect', input),
    reconnectMember: (input) => ipcRenderer.invoke('core:reconnect', input),
    allowSession: (input) => ipcRenderer.invoke('core:allow-session', input),
    assignOwnSession: (input) => ipcRenderer.invoke('core:assign-session', input),
    setRoomVisibility: (input) => ipcRenderer.invoke('core:room-visibility', input),
    deleteRoom: (input) => ipcRenderer.invoke('core:delete-room', input),
    setMemberPlace: (input) => ipcRenderer.invoke('core:member-place', input),
    setRoomMoney: (input) => ipcRenderer.invoke('core:room-money', input),
    releaseConversation: (input) => ipcRenderer.invoke('core:release', input),
    setProjectFolder: (input) => ipcRenderer.invoke('core:project-folder', input),
    setRiskySessionCustom: (input) => ipcRenderer.invoke('core:risky-custom', input),
    shareMemory: (input) => ipcRenderer.invoke('core:share-memory', input),
    forgetMemory: (input) => ipcRenderer.invoke('core:forget-memory', input),
    // Who takes a matter over, or that it is over: asked again in the shell's own dialog.
    controlWork: (input) => ipcRenderer.invoke('core:work-control', input),
    setMemorySharing: (on) => ipcRenderer.invoke('core:memory-sharing', on),
    revokeSession: (input) => ipcRenderer.invoke('core:revoke-session', input),
    listAllowed: (input) => ipcRenderer.invoke('core:list-allowed', input),
    revokeAllowed: (input) => ipcRenderer.invoke('core:revoke-allowed', input),
    // Turning on is asked again in the shell's own dialog, with the risk said there.
    setUsageKey: (input) => ipcRenderer.invoke('core:usage-key', input),
    setDesktopLink: (input) => ipcRenderer.invoke('core:desktop-link', input),
    getWaiting: () => ipcRenderer.invoke('core:waiting'),
    onWaiting: subscribe('core:waiting'),
  }),
}
contextBridge.exposeInMainWorld('desktop', freeze(desktop))
