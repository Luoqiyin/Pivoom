// What the usage service and its readers agree on. A reader answers with what
// the account itself reported; whatever came over the wire is checked first.
import type { MemberUsageView, MoneyAmount, UsageWindow } from '../shared/core.mts'

export interface UsageReading {
  kind: MemberUsageView['kind']
  reason: string | null
  observed_at: string | null
  source: MemberUsageView['source']
  windows?: UsageWindow[]
  balances?: MoneyAmount[]
  metered?: NonNullable<MemberUsageView['metered']>
  missing?: string | null
}

/** The part of fetch the readers use. */
export type GetJson = (url: string, init: { method: string; headers: Record<string, string>; redirect: 'error' }) =>
  Promise<{ ok: boolean; status?: number; json?: () => Promise<unknown> }>

export interface AccountReaderInput { credential: string | null; fetchImpl?: GetJson; now?: () => number }
export type AccountReader = (input: AccountReaderInput) => Promise<UsageReading>

export interface QuotaRow { window?: string | null; used_percent?: number | null; resets_at?: string | null; observed_at?: string | null; reason?: string | null }
export type ReadQuota = (platform: string, options?: { agyGroup?: string }) => Promise<QuotaRow[]>
export interface BuiltinReaderInput { platform: string; readQuota: ReadQuota; agyGroup?: string; now?: () => number }
export type BuiltinReader = (input: BuiltinReaderInput) => Promise<UsageReading>

export type Fields = { [key: string]: unknown }
export const fields = (value: unknown): Fields | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : null

export const unread = (reason: string, now: () => number): UsageReading =>
  ({ kind: 'unknown', reason, observed_at: new Date(now()).toISOString(), source: 'provider_api' })
/** Why the provider did not answer: a refused key is the user's to fix, anything else is not. */
export const refusal = (status: number | undefined) => status === 401 || status === 403 ? 'credential_rejected' : 'provider_unavailable'
