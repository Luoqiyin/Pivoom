// Account usage reported by a platform's own built-in subscription. This is
// only valid when the active provider is that subscription, never a third-party.
import type { UsageWindow } from '../shared/core.mts'
import type { BuiltinReaderInput, UsageReading } from './usage-readers.mts'

export async function readBuiltinUsage({ platform, readQuota, agyGroup, now = Date.now }: BuiltinReaderInput): Promise<UsageReading> {
  const rows = await readQuota(platform, ...(agyGroup ? [{ agyGroup }] : []))
  const windows: UsageWindow[] = rows.flatMap(r => r.window && typeof r.used_percent === 'number'
    ? [{ window:r.window, used_percent:r.used_percent, resets_at:r.resets_at ?? null }] : [])
  if (!windows.length) return { kind:'unknown', windows:[], reason:rows[0]?.reason ?? 'no_reading', observed_at:null, source:'platform_subscription' }
  return { kind:'windows', windows, reason:rows[0]?.reason ?? null,
    observed_at:rows.find(r => r.observed_at)?.observed_at ?? new Date(now()).toISOString(), source:'platform_subscription' }
}
