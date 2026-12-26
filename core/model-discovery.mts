// Read-only model catalogs from each platform's own public protocol/CLI.
// No credentials are read here, no model turn is sent and no user setting is written.
import { spawn } from 'node:child_process'
import { parseAgyModels } from './model-service.mts'
import { fields } from './usage-readers.mts'

const failure = (code: string) => Object.assign(Error(code), { code })
function capture(file: string, args: string[], { timeout = 15_000 } = {}) {
  return new Promise<string>((resolve, reject) => {
    const start = () => { try { return spawn(file, args, { stdio:['pipe','pipe','ignore'], windowsHide:true }) } catch { throw failure('platform_unavailable') } }
    const child = start()
    let out = '', settled = false
    const finish = (error: Error | null, value = '') => { if (settled) return; settled = true; clearTimeout(timer); try { child.stdin.end() } catch {} try { child.kill() } catch {} error ? reject(error) : resolve(value) }
    const timer = setTimeout(() => finish(failure('timeout')), timeout)
    child.on('error', () => finish(failure('platform_unavailable')))
    child.stdout.setEncoding('utf8'); child.stdout.on('data', (chunk: string) => { out += chunk })
    child.on('exit', code => finish(code === 0 ? null : failure('catalog_unavailable'), out))
  })
}

async function codex(exe: string) {
  const child = spawn(exe, ['app-server','--listen','stdio://'], { stdio:['pipe','pipe','ignore'], windowsHide:true })
  let buffer = '', id = 0, done = false
  const pending = new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>()
  const finish = (error: unknown, value: {models:unknown[]} = {models:[]}) => { if (done) return; done = true; clearTimeout(timer); try { child.stdin.end() } catch {} try { child.kill() } catch {} error ? reject(error) : resolve(value) }
  const { promise:result, resolve, reject } = Promise.withResolvers<{models:unknown[]}>()
  const timer = setTimeout(() => finish(failure('timeout')), 20_000)
  child.on('error', () => finish(failure('platform_unavailable')))
  child.stdout.setEncoding('utf8'); child.stdout.on('data', (chunk: string) => { buffer += chunk; let i; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0,i); buffer = buffer.slice(i+1); let m; try { m = fields(JSON.parse(line)) } catch { continue } const p = typeof m?.id === 'number' ? pending.get(m.id) : undefined; if (m && p) { pending.delete(m.id as number); m.error ? p.reject(failure('catalog_unavailable')) : p.resolve(m.result) } } })
  const rpc = (method: string, params: object) => new Promise<unknown>((a,b) => { const n = ++id; pending.set(n,{resolve:a,reject:b}); child.stdin.write(JSON.stringify({id:n,method,params}) + '\n') })
  try {
    await rpc('initialize',{clientInfo:{name:'pivoom',title:'Pivoom',version:'0.2'},capabilities:{experimentalApi:true}})
    child.stdin.write(JSON.stringify({method:'initialized',params:{}}) + '\n')
    const providers = fields(await rpc('modelProvider/list',{}))
    const list = Array.isArray(providers?.data) ? providers.data.map(p => fields(p) ?? {}) : [{id:providers?.defaultProviderId ?? 'openai',name:providers?.defaultProviderId ?? 'OpenAI'}]
    const models: unknown[] = []
    for (const provider of list) {
      let cursor: string | undefined
      const seen = new Set<string>()
      do {
        const page = fields(await rpc('model/list',{limit:100,includeHidden:false,modelProvider:provider.id,...(cursor?{cursor}:{})}))
        for (const row of Array.isArray(page?.data) ? page.data : []) models.push({...fields(row),provider:provider.id,provider_name:provider.name})
        cursor = typeof page?.nextCursor === 'string' ? page.nextCursor : undefined
        if (cursor && seen.has(cursor)) break; if (cursor) seen.add(cursor)
      } while (cursor)
    }
    finish(null,{models})
  } catch (error) { finish(error) }
  return result
}

async function claude(exe: string) {
  const child = spawn(exe,['-p','--input-format','stream-json','--output-format','stream-json','--verbose','--permission-mode','default','--permission-prompts','host','--permission-prompt-tool','stdio','--no-session-persistence'],{stdio:['pipe','pipe','ignore'],windowsHide:true})
  return new Promise<{models:unknown[]}>((resolve,reject) => {
    let buffer='', done=false
    const finish=(error:Error|null,value:{models:unknown[]}={models:[]})=>{if(done)return;done=true;clearTimeout(timer);try{child.stdin.end()}catch{}try{child.kill()}catch{}error?reject(error):resolve(value)}
    const timer=setTimeout(()=>finish(failure('timeout')),15_000)
    child.on('error',()=>finish(failure('platform_unavailable')))
    child.stdout.setEncoding('utf8');child.stdout.on('data',(chunk: string)=>{buffer+=chunk;let i;while((i=buffer.indexOf('\n'))>=0){const line=buffer.slice(0,i);buffer=buffer.slice(i+1);let m;try{m=fields(JSON.parse(line))}catch{continue}const answer=fields(m?.response);if(m?.type==='control_response'&&answer?.subtype==='success'){const rows=fields(answer.response)?.models;finish(null,{models:Array.isArray(rows)?rows.map((r:unknown)=>({...fields(r),provider:'anthropic',provider_name:'Anthropic'})):[]})}}})
    child.stdin.write(JSON.stringify({type:'control_request',request_id:'pivoom-models',request:{subtype:'initialize'}})+'\n')
  })
}

export function createModelDiscovery(platforms: { executable?: (platform: string) => string | null | undefined } | null | undefined) {
  return async (platform: string): Promise<{ models: unknown[] }> => {
    const exe = platforms?.executable?.(platform)
    if (platform === 'dsh') {
      // DSH advertises its catalog on an ACP session, not on initialize.
      // The adapter reports it when a Pivoom-owned session is loaded; never create a stray session just to browse.
      throw failure('session_required')
    }
    if (!exe) throw failure('platform_unavailable')
    if (platform === 'codex') return codex(exe)
    if (platform === 'claude') return claude(exe)
    if (platform === 'agy') return { models:parseAgyModels(await capture(exe,['models'],{timeout:25_000})) }
    throw failure('unsupported_platform')
  }
}
