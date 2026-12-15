import {Claims} from './claims.mjs'
import { Memory } from './memory.mjs'
import { Team } from './team.mjs'
import { upload } from './attachments.mjs'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { Ledger } from './ledger.mjs'
import { Dispatch } from './dispatch.mjs'
import { CoreError, openStorage } from './storage.mjs'

import { Preferences } from './preferences.mjs'
import { readQuota, close as closeQuota } from './quota.mjs'
import { Connections } from './connections.mjs'
import { Platforms } from './platforms.mjs'

const loopback = '127.0.0.1'
const prefix = '/api/v2'
const token = () => randomBytes(32).toString('base64url')
const matches = (actual, expected) => {
  const a = Buffer.from(actual ?? '')
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

function authorize(req, keys) {
  const h = req.headers
  if (h.host !== loopback + ':' + keys.port || h.origin !== undefined || h.cookie !== undefined ||
      h['sec-fetch-site'] !== undefined || req.headersDistinct.authorization?.length !== 1 ||
      h['x-pivoom-instance'] !== keys.instance_id) throw new CoreError('unauthorized', 401)
  const read = matches(h.authorization, 'Bearer ' + keys.read_token)
  const write = matches(h.authorization, 'Bearer ' + keys.write_token)
  if (!read && !write) throw new CoreError('unauthorized', 401)
  if (!((req.method === 'GET' && read) || (req.method === 'POST' && write))) {
    throw new CoreError('forbidden', 403)
  }
}

async function readJSON(req) {
  const invalid = new CoreError('invalid_input', 400)
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) throw invalid
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 65536) throw new CoreError('too_large', 413)
    chunks.push(chunk)
  }
  try {
    return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(Buffer.concat(chunks)))
  } catch {
    throw invalid
  }
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

// Events carry invalidations, never message content. A fresh stream always starts from a reset.
function events(instance_id) {
  const streams = new Set()
  let counter = 0
  const heartbeat = setInterval(() => {
    for (const stream of streams) if (!stream.write(': ping\n\n')) stream.destroy()
  }, 15000)
  heartbeat.unref()
  function send(stream, type, data) {
    const event_id = instance_id + '.' + (++counter)
    const frame = JSON.stringify({ type, instance_id, event_id, ...data })
    if (!stream.write('event: core\nid: ' + event_id + '\ndata: ' + frame + '\n\n')) stream.destroy()
  }
  return {
    subscribe(res, health) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' })
      streams.add(res)
      res.once('close', () => streams.delete(res))
      send(res, 'snapshot.reset', {})
      send(res, 'health.changed', { health })
    },
    changed({ space_id, revision, stream_revision }, reason) {
      for (const stream of streams) send(stream, 'space.changed', { space_id, revision:stream_revision??revision, reason })
    },
    stop(health) {
      clearInterval(heartbeat)
      for (const stream of streams) {
        send(stream, 'health.changed', { health })
        stream.end()
      }
    },
  }
}

export async function openHost({ data_dir, legacy_path, agy, bindings, routing, platform_paths }, { factory, timing, platforms, quota, sessionPolicy, notify = () => {} } = {}) {
  const storage = openStorage(data_dir, legacy_path)
  const ledger = new Ledger(storage.db)
  let memory
  try { memory=new Memory(ledger,data_dir) } catch (err) { storage.close();throw err }
  new Team(ledger)
  new Claims(ledger)
  const keys = { instance_id: randomUUID(), read_token: token(), write_token: token() }
  const stream = events(keys.instance_id)
  const health = { instance_id: keys.instance_id, status: 'running', last_error: null,
    available_native_count: 0, unread_count: 0 }
  const changed = (space, reason) => stream.changed(space, reason)
  const native = new Dispatch(ledger, changed, data => notify({ ...data, instance_id: keys.instance_id }), factory, timing, routing)
  const preferences=new Preferences(ledger,data_dir,changed,quota??(factory?null:readQuota))
  const provider=platforms??(factory?{
    list:async()=>({installed:false}),executable:()=>null,
    create:async()=>({session_ref:randomUUID(),cwd:data_dir}),
  }:new Platforms(data_dir,platform_paths))
  const connections=new Connections(native,provider,sessionPolicy)
  const refresh=()=>{
    const bins=new Map()
    for (const {binding:b,lifecycle} of native.sessions.values()) {
      if (b.space_id==='lobby' && !bins.has(b.platform)) {
        bins.set(b.platform,lifecycle.resolve?lifecycle.resolve(b):b.executable)
      }
    }
    return Promise.all([...bins].map(([platform,path])=>preferences.refresh(platform,path)))
  }
  const currentHealth = () => ({ ...health,
    unread_count: ledger.list().spaces.reduce((sum,s)=>sum+s.unread,0),
    available_native_count: health.status === 'running' ? native.count : 0,
  })

  async function route(req, res) {
    authorize(req, keys)
    if (health.status !== 'running') throw new CoreError('draining', 503)
    const url = req.url
    if (req.method === 'GET') {
      const staged=/^\/api\/v2\/spaces\/([\w-]{1,100})\/attachments$/.exec(url)
      if (staged) return json(res,200,ledger.files.staged(staged[1]))
      const file=/^\/api\/v2\/spaces\/([\w-]{1,100})\/attachments\/([\w-]{1,100})$/.exec(url)
      if (file) {
        const {bytes,media_type,name}=ledger.files.read(file[1],file[2])
        res.writeHead(200,{'Content-Type':media_type,'Content-Length':bytes.length,
          'Content-Disposition':"attachment; filename*=UTF-8''"+encodeURIComponent(name).replace(/['()*]/g,c=>'%'+c.charCodeAt(0).toString(16))})
        return res.end(bytes)
      }
      if (url===prefix+'/memory-settings') return json(res,200,memory.settings())
      const query=/^\/api\/v2\/memories(?:\/([\w-]{1,100}))?(?:\?(.*))?$/.exec(url)
      if (query) {
        const params=Object.fromEntries(new URLSearchParams(query[2]))
        if (Object.keys(params).some(k=>!['member_id','scope','state','author','q','after','before','limit','space_id'].includes(k))) throw new CoreError('invalid_input',400)
        return json(res,200,query[1]?memory.detail(query[1],params.member_id):memory.find({...params,space:params.space_id}))
      }
      if (url === prefix + '/health') return json(res, 200, currentHealth())
      if (url === prefix + '/events') return stream.subscribe(res, currentHealth())
      if (url===prefix+'/settings') return json(res,200,preferences.get())
      if (url===prefix+'/storage') return json(res,200,preferences.storage())
      const sessions=/^\/api\/v2\/members\/([\w-]{1,100})\/sessions(?:\?(.*))?$/.exec(url)
      if (sessions) {
        const params=new URLSearchParams(sessions[2])
        const id=params.get('space_id')??'lobby'
        const s=native.get(id,sessions[1])??native.root(sessions[1])
        if (!s) throw new CoreError('not_found',404)
        const binding={...s.binding,space_id:id}
        ledger.book.scope(binding)
        if (params.get('refresh')==='1') await ledger.book.refresh(binding)
        const view=ledger.book.list(binding,{q:params.get('q')??'',page:params.get('page')??1,limit:params.get('limit')??12})
        if (s.binding.space_id!==id) view.current=view.reason=null
        return json(res,200,view)
      }
      if (url===prefix+'/platforms') return json(res,200,await connections.discover())
      if (url===prefix+'/quota') {
        await refresh()
        return json(res,200,{members:native.members('lobby').map(({member_id,quota})=>({member_id,quota}))})
      }
      if (url.startsWith(prefix+'/search?')) {
        const params=Object.fromEntries(new URLSearchParams(url.slice((prefix+'/search?').length)))
        if (Object.keys(params).some(k=>!['q','space_id','limit'].includes(k))) throw new CoreError('invalid_input',400)
        return json(res,200,ledger.search(params))
      }
      if (url === prefix + '/attention') return json(res,200,native.attention())
      if (url === prefix + '/spaces') {
        void refresh()
        return json(res, 200, ledger.list())
      }
      if (url===prefix+'/workbench') return json(res,200,ledger.claims.workbench())
      const work=/^\/api\/v2\/spaces\/([\w-]{1,100})\/work$/.exec(url)
      if (work) return json(res,200,ledger.claims.list(work[1]))
      const nativeRead = /^\/api\/v2\/spaces\/([\w-]{1,100})\/native$/.exec(url)
      if (nativeRead) {
        ledger.space(nativeRead[1])
        return json(res, 200, native.view(nativeRead[1]))
      }
      const one=/^\/api\/v2\/spaces\/([\w-]{1,100})\/messages\/([\w-]{1,100})$/.exec(url)
      if (one) return json(res,200,{message:ledger.message(one[1],one[2])})
      const match = /^\/api\/v2\/spaces\/([\w-]{1,100})\/snapshot(?:\?([^#]*))?$/.exec(url)
      if (match) return json(res, 200, ledger.snapshot(match[1],Object.fromEntries(new URLSearchParams(match[2]))))
    } else {
      const stage=/^\/api\/v2\/spaces\/([\w-]{1,100})\/attachments$/.exec(url)
      if (stage) {
        ledger.space(stage[1],true)
        const file=await upload(req)
        if (health.status !== 'running') throw new CoreError('draining',503)
        return json(res,201,ledger.files.stage(stage[1],file))
      }
      const input = await readJSON(req)
      if (health.status !== 'running') throw new CoreError('draining', 503)
      const memoryChange=/^\/api\/v2\/memories\/([\w-]{1,100})\/change$/.exec(url)
      if (memoryChange) {
        if (['share','forget'].includes(input?.action)) throw new CoreError('trusted_only',403)
        const result=memory.change(memoryChange[1],input)
        if (!result.deduplicated) changed(ledger.space('lobby'),'memory')
        return json(res,200,result)
      }
      const deny=/^\/api\/v2\/session-access\/([\w-]{1,100})\/deny$/.exec(url)
      if (deny) return json(res,200,ledger.book.decide('deny',{request_id:deny[1]}))
      if (url===prefix+'/settings') return json(res,200,preferences.save(input))
      const turn = /^\/api\/v2\/spaces\/([\w-]{1,100})\/turns$/.exec(url)
      if (turn) {
        ledger.space(turn[1], true)
        const legacy = agy && !bindings && native.sessions.values().next().value
        if (!legacy) throw new CoreError('no_live_member', 409)
        const result = legacy.submit(turn[1], input)
        return json(res, result.deduplicated ? 200 : 201, result)
      }
      if (url === prefix + '/rooms') {
        const result=ledger.createRoom(input)
        if (!result.deduplicated) {
          changed(result.space,'created')
          if (result.space.source) changed(ledger.space(result.space.source.space_id),'source')
        }
        return json(res,result.deduplicated?200:201,result)
      }
      const action=/^\/api\/v2\/spaces\/([\w-]{1,100})\/(read|edit|invite|join|leave|pause|resume|archive|reopen)$/.exec(url)
      if (action) {
        const [,id,op]=action
        const result=op==='read'?ledger.read(id,input):ledger.changeRoom(id,op,input)
        changed(result.space,op)
        native.schedule()
        return json(res,200,result)
      }
      const discard=/^\/api\/v2\/spaces\/([\w-]{1,100})\/attachments\/([\w-]{1,100})\/discard$/.exec(url)
      if (discard) return json(res,200,ledger.files.discard(discard[1],discard[2]))
      const withdraw=/^\/api\/v2\/spaces\/([\w-]{1,100})\/messages\/([\w-]{1,100})\/withdraw$/.exec(url)
      if (withdraw) {
        if (!input || typeof input!=='object' || Array.isArray(input) || Object.keys(input).length) throw new CoreError('invalid_input',400)
        const result=ledger.withdraw(withdraw[1],withdraw[2])
        if (!result.deduplicated) {
          changed(ledger.space(withdraw[1]),'withdraw')
          native.schedule()
        }
        return json(res,200,result)
      }
      const closed=/^\/api\/v2\/spaces\/([\w-]{1,100})\/messages\/([\w-]{1,100})\/dismiss$/.exec(url)
      if (closed) {
        const {message,space}=ledger.dismiss(closed[1],closed[2])
        changed(space,'question')
        return json(res,200,{message})
      }
      if (url === prefix + '/spaces') {
        const { space, created } = ledger.direct(input)
        if (created) stream.changed(space, 'created')
        return json(res, created ? 201 : 200, { space })
      }
      const match = /^\/api\/v2\/spaces\/([\w-]{1,100})\/(message|task)s$/.exec(url)
      if (match) {
        const [, id, kind] = match
        if (kind==='message' && input?.local_only!==true) connections.prepare(id)
        const result = ledger.submit(id, kind, input)
        if (!result.deduplicated) {
          stream.changed(ledger.space(id), kind)
          native.schedule()
        }
        return json(res, result.deduplicated ? 200 : 201, result)
      }
    }
    throw new CoreError('not_found', 404)
  }

  const server = createServer({ requestTimeout: 15000, headersTimeout: 10000 }, (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    route(req, res).catch(err => {
      if (res.headersSent || res.destroyed) return res.destroy()
      const safe = err instanceof CoreError ? err : new CoreError('internal_error')
      json(res, safe.status, { error: safe.message, field:safe.field })
    })
  })
  try {
    connections.restore(bindings??(agy?[agy]:[]))
    server.listen(0, loopback)
    await once(server, 'listening')
    keys.port = server.address().port
    native.start()
  } catch (err) {
    stream.stop(health)
    storage.close()
    throw err
  }
  let closing
  return { keys, async command(msg) {
    if (health.status !== 'running' || msg.instance_id !== keys.instance_id) throw new CoreError('forbidden', 403)
    if (msg.type==='work.control') {
      const result=ledger.claims.control(msg)
      changed(ledger.space(result.space_id),'native')
      return result
    }
    if (['memory.change','memory.settings'].includes(msg.type)) {
      const result=msg.type==='memory.change'?memory.change(msg.id,msg,true):memory.settings(msg)
      changed(ledger.space('lobby'),'memory')
      return result
    }
    if (['member.connect','member.disconnect','member.renew','platform.sessions','session.allow','session.revoke'].includes(msg.type)) return connections.command(msg)
    return native.command(msg)
  }, close() {
    if (!closing) {
      health.status = 'draining'
      stream.stop(health)
      preferences.closed=true
      if (!factory && !quota) closeQuota()
      closing = Promise.all([connections.close(),native.close(), new Promise(resolve => {
        const timer = setTimeout(() => server.closeAllConnections(), 1000)
        server.close(() => { clearTimeout(timer); resolve() })
      })]).finally(() => storage.close())
    }
    return closing
  } }
}
