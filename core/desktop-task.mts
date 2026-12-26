import type { DesktopService } from './desktop-link.mts'

type Scope = Parameters<DesktopService>[0]
type Result = Parameters<Scope['report']>[0]
type Check = (task: Pick<Scope,'signal'|'retain'>) => Promise<Result>

// A check never survives its owning switch. The transport must pass signal
// through to its I/O. A timeout also invalidates non-cooperative late replies.
export function singleCheck(check:Check, timeoutMs=5000):DesktopService {
  return async ({signal,report})=>{
    if (signal.aborted) return
    const task=new AbortController()
    const held=new Set<Uint8Array>()
    const stop=()=>{
      clearTimeout(timer)
      signal.removeEventListener('abort',stop)
      for (const bytes of held) bytes.fill(0)
      held.clear()
      task.abort()
    }
    const timer=setTimeout(()=>{
      stop()
      if (!signal.aborted) report('unreachable')
    },timeoutMs)
    signal.addEventListener('abort',stop,{once:true})
    const retain=(bytes:Uint8Array)=>{
      if (task.signal.aborted) bytes.fill(0)
      else held.add(bytes)
    }
    let result:Result
    try {
      result=await check({signal:task.signal,retain})
    } catch {
      result='unreachable'
    }
    if (task.signal.aborted) return
    stop()
    if (!signal.aborted) report(result)
  }
}
