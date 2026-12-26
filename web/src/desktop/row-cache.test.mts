import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRowSignature, type RowSignatureInput } from './row-cache.ts'
import { timeText } from './view.js'

function baseInput(overrides: Partial<RowSignatureInput> = {}): RowSignatureInput {
  return {
    authorName: 'Member A',
    authorLook: null,
    body: 'Hello @MemberB',
    timeLabel: '09:30',
    privateMemory: false,
    isSaved: false,
    archived: false,
    withdrawable: false,
    pressable: false,
    isStep: false,
    to: '',
    quotedKey: '',
    further: false,
    attachmentStates: [],
    askState: '',
    deliveryRows: [],
    process: '',
    conclusion: false,
    synced: [],
    progressStrip: '',
    credit: '',
    openedRooms: [],
    mentionNames: ['所有人', 'MemberB'],
    ...overrides,
  }
}

test('row cache signature invalidates when an image attachment finishes loading or fails', () => {
  const loadingSig = buildRowSignature(baseInput({ attachmentStates: ['att1:pic.png:1024::0:1'] }))
  const loadedSig = buildRowSignature(baseInput({ attachmentStates: ['att1:pic.png:1024:blob:http://local/1:0:0'] }))
  const failedSig = buildRowSignature(baseInput({ attachmentStates: ['att1:pic.png:1024::1:0'] }))

  assert.notEqual(loadingSig, loadedSig, 'image finishing load must invalidate cached placeholder row')
  assert.notEqual(loadingSig, failedSig, 'image load failure must invalidate cached placeholder row')
  assert.notEqual(loadedSig, failedSig)
})

test('row cache signature invalidates when rendered timeText crosses midnight into a new day', () => {
  const now = new Date()
  const todayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 30).toISOString()
  const yesterdayIso = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 9, 30).toISOString()

  const sameDayLabel = timeText(todayIso)
  const crossDayLabel = timeText(yesterdayIso)
  assert.notEqual(sameDayLabel, crossDayLabel)

  const sigToday = buildRowSignature(baseInput({ timeLabel: sameDayLabel }))
  const sigCrossDay = buildRowSignature(baseInput({ timeLabel: crossDayLabel }))
  assert.notEqual(sigToday, sigCrossDay, 'crossing midnight must invalidate cached row time display')
})

test('row cache signature invalidates when a mentioned member changes display name', () => {
  const beforeRename = buildRowSignature(baseInput({ mentionNames: ['所有人', 'OldName'] }))
  const afterRename = buildRowSignature(baseInput({ mentionNames: ['所有人', 'NewName'] }))
  assert.notEqual(beforeRename, afterRename, 'renaming a mentioned member must invalidate cached row')
})
