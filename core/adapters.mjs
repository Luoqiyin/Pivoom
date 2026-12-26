import './platforms.mjs'
import { cliProvider } from './platform-registry.mts'
import { choiceFor, observedBy, optionsObservedBy, rejectedBy, meterTurn } from './model-runtime.mts'

// Adapters implement load, prompt, steer, cancel and close. Only process-local
// callbacks can report updates, evidence, permissions or connection loss.
export function createAdapter(binding, callbacks) {
  const provider=cliProvider(binding.platform)
  if (!provider) throw Error('unsupported_platform')
  // A selection is read at each turn, so a running turn is never interrupted.
  // Platforms that do not report a choice simply keep their existing path.
  // The caller sets its callbacks later as well, so they are looked up when used, never copied.
  const adapter=provider.adapter(binding,Object.assign(Object.create(callbacks),{
    modelChoice:()=>choiceFor(binding),
    modelObserved:report=>observedBy(binding,report),
    modelOptions:options=>optionsObservedBy(binding.platform,options),
    modelRejected:()=>rejectedBy(binding)}))
  const prompt=adapter.prompt.bind(adapter)
  adapter.prompt=(...args)=>{const result=prompt(...args);if(!result||typeof result.then!=='function')return result;return result.then(value=>{meterTurn(binding,value?.usage?.totalTokens);return value})}
  return adapter
}
