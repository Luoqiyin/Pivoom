import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { writeKind, ClaudeClient, claudeQuota, findClaude, listClaudeSessions } from './claude-cli.mts'

type FakeChild = EventEmitter & { stdin:PassThrough, stdout:PassThrough, exitCode:number|null, signalCode:string|null, kill:()=>void }
const ref = randomUUID()

function fixture(onUser:(child:FakeChild, msg:any)=>void) {
  const seen:{ file:string, args:string[] }[] = [], sent:any[] = []
  let child!:FakeChild
  const launch = (file:string, args:string[]) => {
    seen.push({ file, args })
    child = Object.assign(new EventEmitter(), { stdin:new PassThrough(), stdout:new PassThrough(), exitCode:null, signalCode:null, kill(){} })
    child.stdin.on('finish', () => { child.exitCode = 0; child.emit('close', 0) })
    let tail = ''
    child.stdin.on('data', (b:Buffer) => {
      tail += b.toString(); const lines = tail.split('\n'); tail = lines.pop() ?? ''
      for (const line of lines) if (line) {
        const msg = JSON.parse(line); sent.push(msg)
        if (msg.type === 'control_request' && msg.request.subtype === 'initialize') {
          child.stdout.write(JSON.stringify({ type:'control_response', response:{ subtype:'success', request_id:msg.request_id,
            response:{ current_permission_mode:'default', account:{ email:'never-kept' } } } }) + '\n')
        } else if (msg.type === 'user') onUser(child, msg)
      }
    })
    return child
  }
  return { seen, sent, launch, get child() { return child } }
}
const out = (c:FakeChild, ...frames:any[]) => { for (const f of frames) c.stdout.write(JSON.stringify(f) + '\n') }
const tick = () => new Promise(r => setTimeout(r, 10))

test('Claude CLI asks the host, keeps the answer text and reads limits without credentials', async () => {
  let ask:any
  const f = fixture((c, msg) => {
    assert.deepEqual(msg.message.content, [{ type:'text', text:'hello' }])
    out(c, { type:'assistant', parent_tool_use_id:null, message:{ content:[{ type:'thinking', thinking:'Check first.' }, { type:'text', text:'先看看' }, { type:'tool_use', id:'t1', name:'Write', input:{} }] } },
      { type:'rate_limit_event', rate_limit_info:{ unifiedWindows:{ five_hour:{ utilization:0.42, resetsAt:1797697200 }, seven_day:{ utilization:0.13, resetsAt:1798275600 } } } },
      { type:'control_request', request_id:'perm-1', request:{ subtype:'can_use_tool', tool_name:'Write', display_name:'Write',
        input:{ file_path:'C:\\work\\a.txt', content:'hi' }, tool_use_id:'t1' } })
  })
  const updates:any[] = []
  const client = new ClaudeClient({ executable:'claude-test', cwd:'C:\\work', session_ref:ref },
    { update:u => updates.push(u), permission:r => { ask = r; return 'allow' } }, f.launch as any)
  await client.load()
  assert.ok(f.seen[0]!.args.includes('--permission-prompt-tool'))
  assert.deepEqual(f.seen[0]!.args.slice(-4), ['--session-id', ref, '-n', '枢间'])
  assert.equal(client.nativePermissions?.status, 'reported')
  assert.ok(!JSON.stringify(client.nativePermissions).includes('never-kept'))
  const turn = client.prompt('hello')
  await tick()
  assert.equal(ask.toolCall.kind, 'create')
  assert.deepEqual(ask.toolCall.locations, [{ path:'C:\\work\\a.txt' }])
  assert.deepEqual(f.sent.at(-1).response, { subtype:'success', request_id:'perm-1',
    response:{ behavior:'allow', updatedInput:{ file_path:'C:\\work\\a.txt', content:'hi' } } })
  out(f.child, { type:'user', parent_tool_use_id:'t9', message:{ content:[{ type:'tool_result', tool_use_id:'inner', content:'x' }] } },
    { type:'user', parent_tool_use_id:null, message:{ content:[{ type:'tool_result', tool_use_id:'t1', is_error:true, content:'output-stays' }] } },
    { type:'assistant', parent_tool_use_id:'t9', message:{ content:[{ type:'text', text:'subagent noise' }] } },
    { type:'assistant', parent_tool_use_id:null, message:{ model:'synthetic',usage:{input_tokens:12,cache_read_input_tokens:5}, content:[{ type:'text', text:'好了' }] } },
    { type:'result', subtype:'success', is_error:false, result:'好了', modelUsage:{synthetic:{contextWindow:6000}}, usage:{input_tokens:12,cache_read_input_tokens:5,output_tokens:8} })
  assert.deepEqual(await turn, { stopReason:'end_turn', usage:{totalTokens:25} })
  assert.deepEqual(updates.map(u => u.sessionUpdate), ['agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'tool_call_update', 'usage_update', 'agent_message_chunk', 'usage_update'])
  assert.deepEqual(updates[0], { sessionUpdate:'agent_thought_chunk', content:{ type:'text', text:'Check first.' }, aloud:true })
  assert.deepEqual(updates[3], { sessionUpdate:'tool_call_update', toolCallId:'t1', status:'failed', rawOutput:'output-stays' })
  assert.deepEqual(updates.at(-1),{sessionUpdate:'usage_update',used:17,size:6000})
  assert.equal(updates.at(-2).content.text, '好了')
  assert.deepEqual(claudeQuota.windows.map(w => [w.key, w.used_percent]), [['five_hour', 42], ['week', 13]])
  await client.close()
})

test('Claude CLI denies without an answer, cancels by interrupt and reports failures', async () => {
  const f = fixture((c, msg) => {
    if (msg.message.content[0].text === 'fail') return out(c, { type:'result', subtype:'success', is_error:true })
    out(c, { type:'control_request', request_id:'perm-2', request:{ subtype:'can_use_tool', tool_name:'Bash', input:{ command:'x' }, tool_use_id:'t2' } })
  })
  const client = new ClaudeClient({ executable:'claude-test', cwd:'C:\\work', session_ref:ref }, { update:() => {}, permission:() => null }, f.launch as any)
  await client.load()
  assert.deepEqual(await client.prompt('fail'), { stopReason:'platform_failed' })
  const turn = client.prompt('run')
  await tick()
  assert.equal(f.sent.at(-1).response.response.behavior, 'deny')
  await assert.rejects(client.prompt('again'), /busy/)
  client.cancel()
  await tick()
  assert.equal(f.sent.at(-1).request.subtype, 'interrupt')
  out(f.child, { type:'result', subtype:'error_during_execution', is_error:true })
  assert.deepEqual(await turn, { stopReason:'cancelled' })
  await client.close()
  assert.throws(() => new ClaudeClient({ executable:'x', cwd:'C:\\work', session_ref:'../evil' }, { update:() => {} }), /invalid_session/)
})

test('Claude sessions list reads only titles and folders, newest first', () => {
  const home = mkdtempSync(join(tmpdir(), 'pivoom-claude-'))
  try {
    const dir = join(home, 'projects', 'C--work')
    mkdirSync(dir, { recursive:true })
    writeFileSync(join(dir, ref + '.jsonl'), [
      JSON.stringify({ type:'custom-title', customTitle:'旧名', sessionId:ref }),
      JSON.stringify({ type:'user', cwd:'C:\\work', entrypoint:'cli', timestamp:'2026-12-20T00:00:00.000Z', message:{ content:'secret words' } }),
      JSON.stringify({ type:'custom-title', customTitle:'新名', sessionId:ref }),
    ].join('\n') + '\n')
    writeFileSync(join(dir, 'not-a-session.jsonl'), '{}\n')
    const rows = listClaudeSessions(home)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.title, '新名')
    assert.equal(rows[0]!.cwd, 'C:\\work')
    assert.equal(rows[0]!.entrypoint, 'cli')
    assert.ok(!JSON.stringify(rows).includes('secret'))
  } finally { rmSync(home, { recursive:true, force:true }) }
})

test('Claude executable prefers PATH, then the newest desktop copy', () => {
  const root = mkdtempSync(join(tmpdir(), 'pivoom-claude-bin-'))
  try {
    const name = process.platform === 'win32' ? 'claude.exe' : 'claude'
    for (const v of ['2.1.9', '2.1.352']) {
      const dir = join(root, 'Claude-Data', 'claude_x', 'claude-code', v, 'abc')
      mkdirSync(dir, { recursive:true }); writeFileSync(join(dir, name), '')
    }
    assert.match(findClaude(undefined, { PATH:'', LOCALAPPDATA:root })!, /2\.1\.352/)
    const bin = join(root, 'bin'); mkdirSync(bin); writeFileSync(join(bin, name), '')
    assert.equal(findClaude(undefined, { PATH:bin, LOCALAPPDATA:root }), join(bin, name))
  } finally { rmSync(root, { recursive:true, force:true }) }
})

test('a Pivoom run does not inherit a desktop entrypoint', async () => {
  const { childEnv } = await import('./claude-cli.mts')
  const env = childEnv({ PATH:'x', CLAUDE_CODE_ENTRYPOINT:'claude-desktop' })
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined)
  assert.equal(env.PATH, 'x')
})

test('language: Claude names a new session only, never a resumed session',()=>{
  const initialTitle='Pivoom · Lobby / Reports'
  const c=new ClaudeClient({executable:'claude-test',cwd:tmpdir(),session_ref:ref,initialTitle},{update:()=>{}})
  assert.deepEqual(c.args(false).slice(-4),['--session-id',ref,'-n',initialTitle])
  assert.deepEqual(c.args(true).slice(-2),['--resume',ref])
  assert.ok(!c.args(true).includes(initialTitle))
})

test('replacing a file that is there is a change, not a new file; network paths are not looked up', () => {
  assert.equal(writeKind(process.execPath), 'edit')
  assert.equal(writeKind(process.execPath + '.none'), 'create')
  for (const path of ['\\\\server\\share\\a.txt', '//server/share/a.txt', 'package.json', undefined]) assert.equal(writeKind(path), 'create')
})

test('Claude CLI says when it is the quota that ran out', async () => {
  const f = fixture((c, msg) => {
    if (msg.message.content[0].text === 'spent') out(c, { type:'rate_limit_event', rate_limit_info:{ status:'rejected' } })
    out(c, { type:'result', subtype:'success', is_error:true })
  })
  const client = new ClaudeClient({ executable:'claude-test', cwd:'C:\\work', session_ref:ref }, { update:() => {}, permission:() => null }, f.launch as any)
  await client.load()
  assert.deepEqual(await client.prompt('spent'), { stopReason:'usage_limit' })
  assert.deepEqual(await client.prompt('other'), { stopReason:'platform_failed' })
  await client.close()
})
