// No desktop adapters are loaded by the P0 host. This boundary accepts trusted
// in-process implementations only. Community code needs an isolated broker.
import { CoreError, validId } from './storage.mjs'

const operations = ['discover', 'capabilities', 'sessions', 'open', 'project', 'deliver',
  'observe', 'read', 'reconcile', 'control', 'writeback', 'usage']
const evidence = new Set(['DOCUMENTED','DETECTED','ROUNDTRIP_VERIFIED','PARTIAL',
  'UNAVAILABLE','UNKNOWN','STALE'])

export class RuntimeRegistry {
  #runtimes = new Map()
  #bindings = new Map()

  register({ runtime_id, platform, version, profile, adapter }) {
    if (!validId(runtime_id) || ![platform, version, profile].every(s => typeof s === 'string' && s.trim()) ||
        this.#runtimes.has(runtime_id) || operations.some(key => typeof adapter?.[key] !== 'function')) {
      throw new CoreError('invalid_runtime')
    }
    this.#runtimes.set(runtime_id, { platform, version, profile, adapter })
  }

  bind({ member_id, runtime_id, session_ref, space_id, purpose, binding_rev }) {
    if (![member_id,runtime_id,space_id,purpose].every(validId) || !this.#runtimes.has(runtime_id) ||
        typeof session_ref !== 'string' || !session_ref || !Number.isSafeInteger(binding_rev) || binding_rev < 1) {
      throw new CoreError('invalid_binding')
    }
    const key = JSON.stringify([space_id, member_id, purpose])
    if ((this.#bindings.get(key)?.binding_rev ?? 0) >= binding_rev) throw new CoreError('stale_binding')
    const binding = Object.freeze({ member_id, runtime_id, session_ref, space_id, purpose, binding_rev })
    this.#bindings.set(key, binding)
    return binding
  }

  // Callers carry the actual issued binding. A self-asserted member ID is insufficient.
  resolve(binding) {
    const key = JSON.stringify([binding.space_id, binding.member_id, binding.purpose])
    if (this.#bindings.get(key) !== binding) throw new CoreError('stale_binding')
    return this.#runtimes.get(binding.runtime_id).adapter
  }

  async passport(binding) {
    const declared = await this.resolve(binding).capabilities(binding)
    this.resolve(binding)
    const result = {}
    for (const key of ['wake','events','resume','control','permissions','usage',
      'image','audio','video','files','queue','skill','mcp','project','writeback']) {
      const item = declared?.[key]
      const state = item?.state ?? 'UNKNOWN'
      if (!evidence.has(state) || (state === 'ROUNDTRIP_VERIFIED' && !item.evidence_ref)) {
        throw new CoreError('invalid_capability')
      }
      result[key] = { state, evidence_ref: item?.evidence_ref ?? null }
    }
    return result
  }
}
