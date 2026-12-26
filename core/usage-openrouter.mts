// OpenRouter credits endpoint. Optional and default off; the key is only sent
// to openrouter.ai and never included in results or errors.
import { fields, refusal, unread, type AccountReaderInput, type UsageReading } from './usage-readers.mts'

export const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/api/v1/credits'
export async function readOpenRouterUsage({ credential, fetchImpl = globalThis.fetch, now = Date.now }: AccountReaderInput): Promise<UsageReading> {
  if (!credential) return unread('credential_required', now)
  try {
    const res = await fetchImpl(OPENROUTER_CREDITS_URL, { method:'GET', headers:{ Authorization:`Bearer ${credential}`, Accept:'application/json' }, redirect:'error' })
    if (!res.ok) return unread(refusal(res.status), now)
    const data = fields(fields(await res.json?.())?.data)
    const total = Number(data?.total_credits), used = Number(data?.total_usage)
    if (!Number.isFinite(total) || !Number.isFinite(used)) return unread('provider_shape_unknown', now)
    return { kind:'balance', balances:[{ amount:Math.round((total - used) * 1e6) / 1e6, currency:'USD' }], reason:null, observed_at:new Date(now()).toISOString(), source:'provider_api' }
  } catch { return unread('provider_unavailable', now) }
}
