// Pure deterministic fingerprint for message-row DOM node reuse in renderStream().
// Includes every rendered input that can change asynchronously or over time:
//   - live attachment loading/url/failed states (not just count)
//   - formatted timeText output (changes across midnight)
//   - resolved @mention display names (changes if a member is renamed)
export type RowSignatureInput = {
  authorName: string
  authorLook: unknown
  body: string
  timeLabel: string
  privateMemory: boolean
  isSaved: boolean
  archived: boolean
  withdrawable: boolean
  pressable: boolean
  isStep: boolean
  to: string
  quotedKey: string
  further: boolean
  attachmentStates: string[]
  askState: string
  deliveryRows: string[]
  process: string
  conclusion: boolean
  synced: string[]
  progressStrip: string
  credit: string
  openedRooms: string[]
  mentionNames: string[]
}

export function buildRowSignature(input: RowSignatureInput): string {
  return JSON.stringify([
    input.authorName,
    input.authorLook ?? null,
    input.body,
    input.timeLabel,
    input.privateMemory,
    input.isSaved,
    input.archived,
    input.withdrawable,
    input.pressable,
    input.isStep,
    input.to,
    input.quotedKey,
    input.further,
    input.attachmentStates,
    input.askState,
    input.deliveryRows,
    input.process,
    input.conclusion,
    input.synced,
    input.progressStrip,
    input.credit,
    input.openedRooms,
    input.mentionNames,
  ])
}
