// OpenCode Go rolling windows (5 hours / week / month). We do not reuse an
// OpenCode-built-in or Claude/Antigravity subscription reading. Credential is
// optional, kept in memory for this request, and sent only to opencode.ai.
// Address and answer as opencode.ai/docs/go gives them: usage.rolling, weekly and
// monthly, each { status, percent, resetsAt }; 403 is a key no Go plan covers.
// The response has varied across releases; known window names are parsed; an
// unknown shape is reported as such rather than rendered as zero.
import { fields, refusal, unread, type AccountReaderInput, type UsageReading } from './usage-readers.mts'
import type { UsageWindow } from '../shared/core.mts'

export const OPENCODE_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage'
const percent = (value: unknown) => {
  const n = typeof value === 'number' ? value : Number.NaN
  if (!Number.isFinite(n)) return null
  return Math.min(100, Math.max(0, Math.round(n * 10) / 10))
}
function iso(value: unknown) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return new Date(value < 1e12 ? value * 1000 : value).toISOString()
  if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(Date.parse(value)).toISOString()
  return null
}
export function windowsFromOpenCode(payload: unknown): UsageWindow[] {
  const top = fields(payload)
  const root = fields(top?.usage ?? top?.data ?? top) ?? {}
  const aliases = { fiveHours:['fiveHours','five_hours','five_hour','rolling5h','fiveHour','5h','rolling','rollingUsage','rolling_5h','fiveHourUsage','five_hour_usage','rollingFiveHour'], week:['week','weekly','sevenDay','seven_day','weeklyUsage','weekly_usage','sevenDayUsage'], month:['month','monthly','monthlyUsage','monthly_usage'] }
  const windows: UsageWindow[] = []
  for (const [window, names] of Object.entries(aliases)) {
    for (const name of names) {
      const row = fields(root[name])
      if (!row) continue
      let used = percent(row.percent ?? row.used_percent ?? row.usedPercent ?? row.utilization ?? row.used ?? row.percentUsed ?? row.used_percentage ?? row.usagePercent)
      if (used === null && typeof row.remainingPercent === 'number') used = percent(100 - row.remainingPercent)
      if (used === null && typeof row.remaining_percent === 'number') used = percent(100 - row.remaining_percent)
      if (used === null && typeof row.remaining === 'number' && typeof row.limit === 'number' && row.limit > 0) used = percent((1 - row.remaining / row.limit) * 100)
      if (used === null) continue
      windows.push({ window, used_percent:used, resets_at:iso(row.resetsAt ?? row.resets_at ?? row.resetAt ?? row.reset_at ?? row.resetsAtMs ?? row.windowEnd) })
      break
    }
  }
  return windows
}
export async function readOpenCodeUsage({ credential, fetchImpl = globalThis.fetch, now = Date.now }: AccountReaderInput): Promise<UsageReading> {
  if (!credential) return unread('credential_required', now)
  try {
    const res = await fetchImpl(OPENCODE_USAGE_URL, { method:'GET', headers:{ Authorization:`Bearer ${credential}`, Accept:'application/json' }, redirect:'error' })
    if (!res.ok) return unread(res.status === 403 ? 'subscription_required' : refusal(res.status), now)
    const windows = windowsFromOpenCode(await res.json?.())
    if (!windows.length) return unread('provider_shape_unknown', now)
    return { kind:'windows', windows, reason:null, observed_at:new Date(now()).toISOString(), source:'provider_api' }
  } catch { return unread('provider_unavailable', now) }
}
