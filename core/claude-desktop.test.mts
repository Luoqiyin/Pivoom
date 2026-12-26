import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ClaudeDesktopTransport } from './claude-desktop.mts'
import { claudeQuota } from './claude-cli.mts'

const tick = (ms = 30) => new Promise(r => setTimeout(r, ms))

function setup(t:any) {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-claude-host-'))
  const transport = new ClaudeDesktopTransport({ dataDir:root, root, pollMs:10 })
  const controller = new AbortController(), reports:string[] = []
  t.after(() => { controller.abort(); rmSync(root, { recursive:true, force:true }) })
  const beat = (id:string, extra:Record<string, unknown> = {}) => writeFileSync(join(root, 'sessions', id + '.json'), JSON.stringify({
    protocol:1, sessionId:id, title:'调研', cwd:'C:\\work', status:'idle', waitingFor:null, busyWith:null, updatedAt:new Date().toISOString(), ...extra }))
  return { root, transport, controller, reports, beat, start:() => transport.service({ signal:controller.signal, retain:() => {}, report:o => reports.push(o) }) }
}

test('Claude desktop link writes the switch file, lists live conversations and removes it when off', async t => {
  const f = setup(t)
  assert.equal(f.transport.availability(), false)
  f.start()
  assert.ok(existsSync(join(f.root, 'enabled.json')))
  assert.deepEqual(await f.transport.inventory(), [])
  const id = randomUUID()
  f.beat(id)
  writeFileSync(join(f.root, 'sessions', randomUUID() + '.json'), JSON.stringify({ protocol:1, sessionId:'x', updatedAt:new Date().toISOString() }))
  await tick(1100)
  assert.deepEqual(f.reports, ['connected'])
  assert.equal(f.transport.availability(), true)
  const rows = await f.transport.inventory()
  assert.equal(rows.length, 1)
  assert.deepEqual({ ...rows[0], lastUsedAt:undefined }, { nativeId:id, title:'调研', state:'idle', workspace:'C:\\work', lastUsedAt:undefined })
  f.controller.abort()
  assert.equal(existsSync(join(f.root, 'enabled.json')), false)
  assert.equal(f.transport.availability(), false)
})

test('Claude desktop send writes one request, reads its reply, and never writes it twice', async t => {
  const f = setup(t)
  const id = randomUUID(), req = 'req-' + randomUUID()
  f.start()
  f.beat(id)
  await tick(1100)
  const waits:any[] = []
  f.transport.onNativeWait(w => waits.push(w))
  const sending = f.transport.send({ nativeId:id, text:'你好', clientRequestId:req, memberOrigin:{} as any })
  await tick()
  const inbox = readdirSync(join(f.root, 'inbox'))
  assert.deepEqual(inbox, [id + '.' + req + '.json'])
  assert.equal(JSON.parse(readFileSync(join(f.root, 'inbox', inbox[0]!), 'utf8')).text, '你好')
  // The plugin takes it and Claude asks the person for a permission.
  rmSync(join(f.root, 'inbox', inbox[0]!))
  writeFileSync(join(f.root, 'outbox', id + '.' + req + '.json'), JSON.stringify({ protocol:1, clientRequestId:req, state:'running' }))
  f.beat(id, { status:'waiting', waitingFor:'permission prompt', busyWith:req })
  await tick(1100)
  assert.deepEqual(waits, [{ nativeId:id, clientRequestId:req, kind:'approval' }])
  assert.deepEqual(f.transport.waiting(req), { nativeId:id, clientRequestId:req, kind:'approval' })
  writeFileSync(join(f.root, 'outbox', id + '.' + req + '.json'), JSON.stringify({ protocol:1, clientRequestId:req, state:'replied', replyText:'在' }))
  assert.deepEqual(await sending, { state:'replied', replyText:'在' })
  assert.deepEqual(await f.transport.send({ nativeId:id, text:'你好', clientRequestId:req, memberOrigin:{} as any }), { state:'replied', replyText:'在' })
  assert.deepEqual(readdirSync(join(f.root, 'inbox')), [])
  await assert.rejects(f.transport.send({ nativeId:randomUUID(), text:'x', clientRequestId:'req-' + randomUUID(), memberOrigin:{} as any }), /not_connected/)
  await assert.rejects(f.transport.send({ nativeId:id, text:'x', clientRequestId:'bad id', memberOrigin:{} as any }), /invalid_input/)
})

test('Claude desktop tells a turn refused for want of quota from one that failed', async t => {
  const f = setup(t)
  const id = randomUUID()
  f.start()
  f.beat(id)
  await tick(1100)
  const ended = async (percentUsed:number) => {
    const req = 'req-' + randomUUID(), sending = f.transport.send({ nativeId:id, text:'长任务', clientRequestId:req, memberOrigin:{} as any })
    const at = new Date().toISOString()
    writeFileSync(join(f.root, 'outbox', id + '.' + req + '.json'), JSON.stringify({ protocol:1, clientRequestId:req, state:'failed', updatedAt:at }))
    await tick(60)
    // The limits follow the outcome a moment later.
    const limitsAt = new Date().toISOString()
    f.beat(id, { limits:[{ kind:'five_hour', percentUsed, resetsAt:new Date(Date.now() + 60000).toISOString() }], limitsAt, updatedAt:limitsAt })
    return sending
  }
  assert.deepEqual(await ended(100), { state:'failed', reason:'usage_limit' })
  f.beat(id, { updatedAt:new Date(Date.now() - 1000).toISOString() })
  assert.deepEqual(await ended(40), { state:'failed' })
})

test('Claude desktop cancel takes back a text not yet taken and the result reads unknown', async t => {
  const f = setup(t)
  const id = randomUUID(), req = 'req-' + randomUUID()
  f.start()
  f.beat(id)
  await tick(1100)
  const sending = f.transport.send({ nativeId:id, text:'长任务', clientRequestId:req, memberOrigin:{} as any })
  await tick()
  f.transport.cancel(req)
  assert.deepEqual(await sending, { state:'unknown' })
  // Left there it would be sent later, beside the new request that follows an unknown one.
  assert.deepEqual(readdirSync(join(f.root, 'inbox')), [id + '.' + req + '.withdraw'])
})

test('Claude desktop limits from the beat become the account reading, never replacing a newer one', async t => {
  const f = setup(t), id = randomUUID(), at = Date.now()
  t.after(() => Object.assign(claudeQuota, { at:0, windows:[] }))
  f.start()
  f.beat(id, { limits:[{ kind:'five_hour', percentUsed:23.5, resetsAt:'2030-01-01T00:00:00.000Z' }, { kind:'seven_day', percentUsed:61 }], limitsAt:new Date(at).toISOString() })
  await f.transport.inventory()
  assert.deepEqual(claudeQuota, { at, windows:[{ key:'five_hour', used_percent:23.5, resets_at:'2030-01-01T00:00:00.000Z' }, { key:'week', used_percent:61, resets_at:null }] })
  f.beat(id, { limits:[{ kind:'five_hour', percentUsed:9 }], limitsAt:new Date(at - 5000).toISOString() })
  await f.transport.inventory()
  assert.equal(claudeQuota.windows[0]!.used_percent, 23.5)
})

test('Claude desktop create seeds a named session, hands it to the app and waits for it to join', async t => {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-claude-create-'))
  const before = process.env.CLAUDE_CONFIG_DIR
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude')
  const seeds:any[] = [], links:string[] = []
  const transport = new ClaudeDesktopTransport({ dataDir:root, root:join(root, 'host'), pollMs:10, executable:'claude.exe',
    seed:async args => {
      seeds.push(args)
      mkdirSync(join(root, 'claude', 'projects', 'p'), { recursive:true })
      writeFileSync(join(root, 'claude', 'projects', 'p', args.id + '.jsonl'), '{}\n')
      return true
    },
    open:url => links.push(url) })
  const controller = new AbortController()
  t.after(() => { controller.abort(); process.env.CLAUDE_CONFIG_DIR = before; rmSync(root, { recursive:true, force:true }) })
  await assert.rejects(transport.create('枢间 · 大厅'), /not_connected/)
  transport.service({ signal:controller.signal, retain:() => {}, report:() => {} })
  const beat = (id:string) => writeFileSync(join(root, 'host', 'sessions', id + '.json'), JSON.stringify({
    protocol:1, sessionId:id, title:'x', cwd:null, status:'idle', waitingFor:null, busyWith:null, updatedAt:new Date().toISOString() }))
  beat(randomUUID())
  await tick(1100)
  assert.equal(transport.canCreate, true)
  assert.equal(transport.canRename, false)
  const row = await transport.create('枢间 · 大厅 · 调研')
  assert.equal(seeds.length, 1)
  assert.deepEqual({ id:seeds[0].id, title:seeds[0].title, cwd:seeds[0].cwd }, { id:row.nativeId, title:'枢间 · 大厅 · 调研', cwd:join(root, 'desktop', 'claude') })
  assert.deepEqual(links, ['claude://resume?session=' + row.nativeId])
  assert.equal(row.workspace, join(root, 'desktop', 'claude'))
  // The first message waits for the conversation to start in the app instead of failing.
  const req = 'req-' + randomUUID()
  const sending = transport.send({ nativeId:row.nativeId, text:'开始', clientRequestId:req, memberOrigin:{} as any })
  await tick(200)
  assert.deepEqual(readdirSync(join(root, 'host', 'inbox')), [])
  beat(row.nativeId)
  await tick(100)
  assert.deepEqual(readdirSync(join(root, 'host', 'inbox')), [row.nativeId + '.' + req + '.json'])
  writeFileSync(join(root, 'host', 'outbox', row.nativeId + '.' + req + '.json'), JSON.stringify({ protocol:1, clientRequestId:req, state:'replied', replyText:'收到' }))
  assert.deepEqual(await sending, { state:'replied', replyText:'收到' })
  // A seed that failed creates nothing.
  const failing = new ClaudeDesktopTransport({ dataDir:root, root:join(root, 'host'), pollMs:10, executable:'claude.exe', seed:async () => false, open:url => links.push(url) })
  failing.service({ signal:controller.signal, retain:() => {}, report:() => {} })
  await tick(1100)
  await assert.rejects(failing.create('x'), /create_failed/)
  assert.equal(links.length, 1)
  await transport.create('Pivoom · Lobby / Reports','en')
  assert.doesNotMatch(seeds[1]!.prompt,/\p{Script=Han}/u)
  assert.match(seeds[1]!.prompt,/Reply only with OK/)
})

test('Claude imported conversation waiting for its first human message is a read-only question, then withdraws before the real reply', async t => {
  const f=setup(t),id=randomUUID(),req='req-'+randomUUID(),waits:any[]=[]
  f.start();f.beat(id);await tick(1100)
  f.transport.onNativeWait(w=>waits.push(w))
  const sending=f.transport.send({nativeId:id,text:'排队的话',clientRequestId:req,memberOrigin:{} as any})
  await tick()
  rmSync(join(f.root,'inbox',id+'.'+req+'.json'))
  const outbox=join(f.root,'outbox',id+'.'+req+'.json')
  writeFileSync(outbox,JSON.stringify({protocol:1,clientRequestId:req,state:'accepted',waitingFor:'first message'}))
  f.beat(id,{status:'idle',waitingFor:'first message',busyWith:req})
  await tick(1100)
  assert.deepEqual(waits,[{nativeId:id,clientRequestId:req,kind:'first_message'}])
  assert.deepEqual(f.transport.waiting(req),{nativeId:id,clientRequestId:req,kind:'first_message'})
  assert.deepEqual(f.transport.nativeWait(req),{nativeId:id,clientRequestId:req,kind:'first_message'})
  assert.deepEqual(f.transport.nativeApprovals(req),[],'first-message hint is not a shared actionable approval')
  // The person types in Claude; the native state becomes busy and the hint disappears.
  writeFileSync(outbox,JSON.stringify({protocol:1,clientRequestId:req,state:'running'}))
  f.beat(id,{status:'busy',waitingFor:null,busyWith:req})
  for(let i=0;i<30&&f.transport.waiting(req);i++)await tick(100)
  assert.equal(f.transport.waiting(req),null);assert.equal(f.transport.nativeWait(req),null)
  assert.equal(waits.length,1)
  writeFileSync(outbox,JSON.stringify({protocol:1,clientRequestId:req,state:'replied',replyText:'接上了'}))
  assert.deepEqual(await sending,{state:'replied',replyText:'接上了'})
})

test('Claude first-message request survives an inactive desktop heartbeat gap, but ordinary lost turns stay unknown', async t => {
  const realNow=Date.now
  t.after(()=>{Date.now=realNow})
  const f=setup(t),id=randomUUID(),req='req-'+randomUUID()
  f.start();f.beat(id);await tick(1100)
  const sending=f.transport.send({nativeId:id,text:'等第一句',clientRequestId:req,memberOrigin:{} as any})
  await tick();rmSync(join(f.root,'inbox',id+'.'+req+'.json'))
  const outbox=join(f.root,'outbox',id+'.'+req+'.json')
  writeFileSync(outbox,JSON.stringify({protocol:1,clientRequestId:req,state:'accepted',waitingFor:'first message'}))
  f.beat(id,{status:'idle',waitingFor:'first message',busyWith:req})
  await tick(100)
  // The desktop ended the inactive process: heartbeat gone, queued marker remains.
  rmSync(join(f.root,'sessions',id+'.json'))
  let skew=31001;Date.now=()=>realNow()+skew
  const pending=Symbol('pending')
  assert.equal(await Promise.race([sending.then(()=>false),tick(150).then(()=>pending)]),pending,'must not turn into unknown')
  assert.deepEqual(readdirSync(join(f.root,'inbox')),[],'must not resubmit while closed')
  // The person reopens it, the reloaded plugin re-adopts the same queued request.
  Date.now=realNow
  f.beat(id,{status:'idle',waitingFor:'first message',busyWith:req})
  await tick(120)
  writeFileSync(outbox,JSON.stringify({protocol:1,clientRequestId:req,state:'running'}))
  f.beat(id,{status:'busy',waitingFor:null,busyWith:req})
  assert.equal(await Promise.race([sending.then(()=>false),tick(100).then(()=>pending)]),pending)
  writeFileSync(outbox,JSON.stringify({protocol:1,clientRequestId:req,state:'replied',replyText:'后来真的回了'}))
  assert.deepEqual(await sending,{state:'replied',replyText:'后来真的回了'})
  assert.deepEqual(readdirSync(join(f.root,'inbox')),[])
  // A normal turn whose plugin heartbeat disappears still takes the old unknown path.
  const other='req-'+randomUUID(),lost=f.transport.send({nativeId:id,text:'普通回合',clientRequestId:other,memberOrigin:{} as any})
  await tick();rmSync(join(f.root,'inbox',id+'.'+other+'.json'))
  writeFileSync(join(f.root,'outbox',id+'.'+other+'.json'),JSON.stringify({protocol:1,clientRequestId:other,state:'running'}))
  rmSync(join(f.root,'sessions',id+'.json'))
  skew=31001;Date.now=()=>realNow()+skew
  assert.deepEqual(await lost,{state:'unknown'})
  Date.now=realNow
})

test('a command-line session is opened in the desktop app by its id, only while linked', async () => {
  const { ClaudeDesktopTransport } = await import('./claude-desktop.mts')
  const { mkdtempSync, mkdirSync: mk, writeFileSync: wf } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const home = mkdtempSync(join(tmpdir(), 'pivoom-adopt-'))
  const id = randomUUID()
  mk(join(home, 'projects', 'p'), { recursive:true }); wf(join(home, 'projects', 'p', id + '.jsonl'), '{}\n')
  const before = process.env.CLAUDE_CONFIG_DIR; process.env.CLAUDE_CONFIG_DIR = home
  const opened:string[] = []
  const t = new ClaudeDesktopTransport({ dataDir:home, root:join(home, 'host'), open:(url) => { opened.push(url) } })
  try {
    assert.equal(t.canAdopt, true)
    await assert.rejects(t.adopt(id), /not_connected/)
    const off = new AbortController(); await t.service({ signal:off.signal, retain:() => {}, report:() => {} })
    ;(t as any).availability = () => true
    await t.adopt(id)
    assert.deepEqual(opened, ['claude://resume?session=' + id])
    await assert.rejects(t.adopt(randomUUID()), /not_found/)
    off.abort()
  } finally { if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = before }
})

test('the installed plugin version is read from Claude Code\'s own list', async () => {
  const { claudeBridgeVersion } = await import('./claude-desktop.mts')
  const home = mkdtempSync(join(tmpdir(), 'pivoom-ver-'))
  assert.equal(claudeBridgeVersion(home), null)
  mkdirSync(join(home, 'plugins'), { recursive:true })
  writeFileSync(join(home, 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins:{ 'pivoom-desktop-bridge@pivoom':[{ version:'0.1.2' }] } }))
  assert.equal(claudeBridgeVersion(home), '0.1.2')
})

test('Claude desktop pictures go as local files named before the text, and are gone once the turn is answered', async t => {
  const f = setup(t)
  const id = randomUUID(), req = 'req-' + randomUUID()
  assert.equal(await f.transport.imageInput(), 'image_unknown')
  f.start()
  f.beat(id)
  await tick(1100)
  assert.equal(await f.transport.imageInput(), 'supported')
  const png = Buffer.from('first picture'), jpg = Buffer.from('second picture')
  const sending = f.transport.send({ nativeId:id, text:'看图', clientRequestId:req, language:'en', memberOrigin:{} as any,
    images:[{ mimeType:'image/png', data:png.toString('base64') }, { mimeType:'image/jpeg', data:jpg.toString('base64') }] })
  await tick()
  const dir = join(f.root, 'pictures', req)
  const { text } = JSON.parse(readFileSync(join(f.root, 'inbox', id + '.' + req + '.json'), 'utf8'))
  assert.match(text, /^The pictures attached to this turn/)
  assert.ok(text.includes('1. ' + join(dir, '1.png') + '\n2. ' + join(dir, '2.jpg') + '\n\n看图'))
  assert.deepEqual(readFileSync(join(dir, '1.png')), png)
  assert.deepEqual(readFileSync(join(dir, '2.jpg')), jpg)
  writeFileSync(join(f.root, 'outbox', id + '.' + req + '.json'), JSON.stringify({ protocol:1, clientRequestId:req, state:'replied', replyText:'red' }))
  assert.deepEqual(await sending, { state:'replied', replyText:'red' })
  assert.equal(existsSync(dir), false)
  await assert.rejects(f.transport.send({ nativeId:id, text:'x', clientRequestId:'req-' + randomUUID(), memberOrigin:{} as any,
    images:[{ mimeType:'text/html', data:'' }] }), /invalid_attachment/)
})

test('Claude desktop link puts its switch file back when it is taken away, and leaves another Pivoom\'s alone', async t => {
  const f = setup(t), file = join(f.root, 'enabled.json')
  f.start()
  const mine = JSON.parse(readFileSync(file, 'utf8')).generation
  rmSync(file)
  await tick(1100)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).generation, mine)
  writeFileSync(file, JSON.stringify({ protocol:1, enabled:true, generation:'somebody-else' }))
  f.controller.abort()
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).generation, 'somebody-else')
})
