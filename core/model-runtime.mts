// Process-local bridge from the host's ModelService to CLI adapters. Native
// session bookkeeping stays untouched: adapters consult the effective choice
// just before the next turn and report what the platform actually used.
import type { ModelService } from './model-service.mts'
import type { UsageMeter } from './usage-meter.mts'
import type { UsageService } from './usage-service.mts'

type Models = Pick<ModelService, 'effective' | 'observe' | 'observeAcp' | 'reject' | 'observations'>
type Usage = Pick<UsageService, 'blocked'>
type Meter = Pick<UsageMeter, 'record'>
/** Whose turn it is: a member, in one room or in none. */
export interface TurnOwner { platform: string; member_id: string; space_id?: string | null }

let current: Models | null = null
let usage: Usage | null = null
let meter: Meter | null = null
export function setModelRuntime(service: Models | null, usageService: Usage | null = null, usageMeter: Meter | null = null) { current = service; usage = usageService; meter = usageMeter }
export const modelRuntime = () => current
export function choiceFor(binding: TurnOwner | null | undefined) {
  if (!current || !binding?.platform || !binding?.member_id) return null
  return current.effective(binding.platform, binding.member_id, binding.space_id ?? null)
}
export function observedBy(binding: TurnOwner, report: Parameters<Models['observe']>[3], where: string | null = null) {
  current?.observe(binding.platform, binding.member_id, binding.space_id ?? null, report, where)
}
export function optionsObservedBy(platform: string, options: unknown) {
  current?.observeAcp(platform, options)
}
export function rejectedBy(binding: TurnOwner) {
  current?.reject({ member_id:binding.member_id, space_id:binding.space_id ?? null })
}
/** Synchronous scheduler check against the last reading for this exact room/member. */
export function balanceStopReached(binding: TurnOwner | null | undefined) {
  return Boolean(binding) && usage?.blocked({ member_id:binding!.member_id, space_id:binding!.space_id ?? null }) === true
}
/** Called only after a completed turn reports a safe integer token total. */
export function meterTurn(binding: TurnOwner, tokens: unknown) {
  if (!meter || typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens < 0) return
  const effective = current?.effective(binding.platform,binding.member_id,binding.space_id??null)
  const actual = current?.observations.get(`${binding.space_id??''}\u0000${binding.member_id}`)
  const provider = effective?.provider ?? actual?.provider ?? ({codex:'openai',claude:'anthropic',agy:'antigravity',dsh:'dsh'} as Record<string,string>)[binding.platform]
  const model = actual?.model ?? effective?.model ?? 'platform-default'
  if (provider) meter.record({provider:String(provider).toLowerCase(),model,tokens})
}
