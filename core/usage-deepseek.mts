// DeepSeek official API account balance. Only with explicit opt-in and only
// sent to api.deepseek.com. The key is never returned, logged or cached.
import { fields, refusal, unread, type AccountReaderInput, type UsageReading } from './usage-readers.mts'

export const DEEPSEEK_BALANCE_URL = 'https://api.deepseek.com/user/balance'
export async function readDeepSeekUsage({ credential, fetchImpl = globalThis.fetch, now = Date.now }: AccountReaderInput): Promise<UsageReading> {
  if (!credential) return unread('credential_required', now)
  try {
    const res = await fetchImpl(DEEPSEEK_BALANCE_URL, { method:'GET', headers:{ Authorization:`Bearer ${credential}`, Accept:'application/json' }, redirect:'error' })
    if (!res.ok) return unread(refusal(res.status), now)
    const payload = fields(await res.json?.())
    const rows = Array.isArray(payload?.balance_infos) ? payload.balance_infos : []
    const balances = rows.map((row: unknown) => ({ amount:Number(fields(row)?.total_balance), currency:String(fields(row)?.currency ?? '') })).filter(b => Number.isFinite(b.amount) && b.currency && b.currency.length <= 8)
    if (!balances.length) return unread('provider_shape_unknown', now)
    return { kind:'balance', balances, reason:null, observed_at:new Date(now()).toISOString(), source:'provider_api' }
  } catch { return unread('provider_unavailable', now) }
}
