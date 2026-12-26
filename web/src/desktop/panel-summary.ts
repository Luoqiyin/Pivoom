// Pure status summary for the member panel's always-visible "current session" row,
// ensuring urgent states (disconnected, approval waiting, occupied, locked, load error)
// are never hidden inside a collapsed drawer.

export interface SessionSummaryInput {
  connected: boolean
  problem?: string | null
  error?: string | null
  hasPendingApproval: boolean
  hasOccupiedInbox: boolean
  currentKey?: string | null
  currentTitle?: string | null
  currentSurface?: 'cli' | 'desktop' | null
  currentState?: string | null
  currentReason?: string | null
  locked?: boolean
  assignedTitle?: string | null
}

export type SessionSummaryAlert =
  | 'disconnected'
  | 'approval'
  | 'occupied'
  | 'error'
  | 'locked'
  | null

/** Who settled on this session: the key of the words for it. */
export function chosenBy(source: string | null | undefined): 'locked' | 'recommended' | 'changed' | 'self' | null {
  if (source === 'assigned_locked') return 'locked'
  if (source === 'assigned') return 'recommended'
  if (source === 'self_override') return 'changed'
  return source === 'self' || source === 'binding' ? 'self' : null
}

export interface SessionSummaryView {
  alert: SessionSummaryAlert
  warn: boolean
  surface: 'cli' | 'desktop'
  title: string
}

export function summarizeMemberSession(input: SessionSummaryInput): SessionSummaryView {
  const surface: 'cli' | 'desktop' = input.currentSurface === 'desktop' ? 'desktop' : 'cli'
  const title = (input.currentTitle || input.assignedTitle || '').trim()
  const occupied = input.hasOccupiedInbox || input.currentState === 'occupied' || input.currentReason === 'open_elsewhere'

  if (!input.connected || Boolean(input.problem)) {
    return { alert: 'disconnected', warn: true, surface, title }
  }
  if (input.hasPendingApproval) {
    return { alert: 'approval', warn: true, surface, title }
  }
  if (occupied) {
    return { alert: 'occupied', warn: true, surface, title }
  }
  if (input.error) {
    return { alert: 'error', warn: true, surface, title }
  }
  if (input.locked) {
    return { alert: 'locked', warn: false, surface, title }
  }
  return { alert: null, warn: false, surface, title }
}
