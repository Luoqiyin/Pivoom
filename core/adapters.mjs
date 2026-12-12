import { AcpClient } from './acp.mjs'
import { CodexClient } from './codex.mjs'

// Adapters implement load, prompt, steer, cancel and close. Only process-local
// callbacks can report updates, evidence, permissions or connection loss.
export function createAdapter(binding, callbacks) {
  if (binding.platform === 'codex') return new CodexClient(binding, callbacks)
  if (binding.platform === 'agy') return new AcpClient(binding, callbacks)
  throw Error('unsupported_platform')
}
