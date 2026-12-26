import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { close, readQuota, resetQuotaCacheForTest } from './quota.mjs'

const NOW = Date.parse('2026-12-12T12:00:00.000Z')
const fixedNow = () => NOW
const CODES = new Set(['record_fallback', 'group_missing', 'group_measured', 'no_reading', 'not_installed', 'timeout', 'not_supported', 'not_observed', 'turn_reported'])

function codexFrames(used = 41.5) {
  return [
    { id: 1, result: {} },
    {
      id: 2,
      result: {
        rateLimits: {
          primary: { windowDurationMins: 300, usedPercent: used, resetsAt: 1_800_000_000 },
          secondary: { windowDurationMins: 10_080, usedPercent: 72, resetsAt: 1_800_500_000 },
        },
      },
    },
  ]
}

test('Codex：窗口换成界面名，observed_at 是读取时刻，reason 为 null', async () => {
  resetQuotaCacheForTest()
  const rows = await readQuota('codex', { now: fixedNow, collectFrames: async () => codexFrames() })
  assert.deepEqual(rows.map(row => row.window), ['fiveHours', 'week'])
  assert.equal(rows[0].used_percent, 41.5)
  assert.equal(rows[0].observed_at, '2026-12-12T12:00:00.000Z')
  assert.equal(rows[0].reason, null)
})

test('Codex：读数不是数字时给 null，不是 0%（第 2 条）', async () => {
  resetQuotaCacheForTest()
  const rows = await readQuota('codex', { now: fixedNow, collectFrames: async () => codexFrames(null) })
  assert.equal(rows[0].used_percent, null)
})

test('Codex：主动读失败退到会话记录，observed_at 用记录时间，reason 是代码', async () => {
  resetQuotaCacheForTest()
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  const sessions = join(home, 'sessions', '2026', '12')
  mkdirSync(sessions, { recursive: true })
  const recordedAt = '2026-12-12T09:30:00.000Z'
  writeFileSync(join(sessions, 'rollout-1.jsonl'), JSON.stringify({
    timestamp: recordedAt,
    payload: { type: 'token_count', rate_limits: {
      primary: { window_minutes: 300, used_percent: 55, resets_at: 1_800_000_000 },
      secondary: { window_minutes: 10080, used_percent: 80, resets_at: 1_800_500_000 },
    } },
  }) + '\n')
  const rows = await readQuota('codex', {
    now: fixedNow, codexHome: home, collectFrames: async () => { throw Error('spawn codex ENOENT') },
  })
  assert.equal(rows[0].observed_at, recordedAt)
  assert.equal(rows[0].reason, 'record_fallback')
})

test('Codex：两条路都不通时 used_percent 是 null，reason 是固定代码', async () => {
  resetQuotaCacheForTest()
  const home = mkdtempSync(join(tmpdir(), 'codex-empty-'))
  const rows = await readQuota('codex', {
    now: fixedNow, codexHome: home, collectFrames: async () => { throw Error('spawn codex ENOENT') },
  })
  assert.equal(rows[0].used_percent, null)
  assert.equal(rows[0].reason, 'not_installed')
})

test('reason 只给代码：不带路径、不带原始错误文字（第 5 条）', async () => {
  resetQuotaCacheForTest()
  const home = mkdtempSync(join(tmpdir(), 'codex-path-'))
  const rows = await readQuota('codex', {
    now: fixedNow, codexHome: home,
    // 路径拼接出来：源码里不留本机路径形状（泄露检查会拦）
    collectFrames: async () => { throw Error('spawn ' + ['C:', 'Users', 'somebody', 'AppData', 'Roaming', 'npm', 'codex.exe'].join('/') + ' ENOENT') },
  })
  assert.ok(CODES.has(rows[0].reason), 'reason 必须是固定代码：' + rows[0].reason)
  assert.equal(/[\\/]/.test(rows[0].reason), false)
  assert.equal(rows[0].reason.includes('Users'), false)
})

test('Codex：收到 id:2 的错误帧就当没读到（第 8 条，不再等满超时）', async () => {
  resetQuotaCacheForTest()
  const home = mkdtempSync(join(tmpdir(), 'codex-err-'))
  const rows = await readQuota('codex', {
    now: fixedNow, codexHome: home,
    collectFrames: async () => [{ id: 2, error: { message: 'not logged in' } }],
  })
  assert.equal(rows[0].used_percent, null)
  assert.equal(rows[0].reason, 'no_reading')
})

test('Antigravity：remaining 换成已用，reason 是 group_measured', async () => {
  resetQuotaCacheForTest()
  const payload = JSON.stringify({ command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [
      { window: 'weekly', remaining_fraction: 0.25, reset_time: '2026-12-18T00:00:00Z' },
      { window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-12T15:00:00Z' },
    ] },
    { name: 'Claude and GPT', buckets: [{ window: 'weekly', remaining_fraction: 0.01, reset_time: '2026-12-18T00:00:00Z' }] },
  ] } } })
  const rows = await readQuota('antigravity', { now: fixedNow, runCommand: async () => payload })
  assert.equal(rows.find(row => row.window === 'week').used_percent, 75)
  assert.equal(rows.find(row => row.window === 'fiveHours').used_percent, 10)
  assert.equal(rows[0].reason, 'group_measured')
  assert.equal(rows.some(row => row.used_percent === 99), false, '不跨组取最严')
})

test('Antigravity：remaining_fraction 不是数字时给 null，不是 100%（第 2 条）', async () => {
  resetQuotaCacheForTest()
  const payload = JSON.stringify({ command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: null, reset_time: '2026-12-18T00:00:00Z' }] },
  ] } } })
  const rows = await readQuota('antigravity', { now: fixedNow, runCommand: async () => payload })
  assert.equal(rows[0].used_percent, null)
})

test('Antigravity：缺组给 group_missing，命令失败给 not_installed', async () => {
  resetQuotaCacheForTest()
  const payload = JSON.stringify({ command: { name: 'usage', data: { groups: [
    { name: 'Claude and GPT', buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z' }] },
  ] } } })
  const missing = await readQuota('antigravity', { now: fixedNow, runCommand: async () => payload })
  assert.equal(missing[0].reason, 'group_missing')
  resetQuotaCacheForTest()
  const failed = await readQuota('antigravity', { now: fixedNow, runCommand: async () => { throw Error('spawn agy ENOENT') } })
  assert.equal(failed[0].reason, 'not_installed')
})

test('Antigravity：reset_time 是 1970 时当作没有重置时间', async () => {
  resetQuotaCacheForTest()
  const payload = JSON.stringify({ command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z' }] },
  ] } } })
  const rows = await readQuota('antigravity', { now: fixedNow, runCommand: async () => payload })
  assert.equal(rows[0].resets_at, null)
})

test('Claude 没跑过回合是 not_observed，跑过用回合里报的限额；不认识的平台 not_supported', async () => {
  resetQuotaCacheForTest()
  const claude = await readQuota('claude', { now: fixedNow, claudeQuota: { at: 0, windows: [] } })
  assert.equal(claude[0].used_percent, null)
  assert.equal(claude[0].reason, 'not_observed')
  resetQuotaCacheForTest()
  const seen = await readQuota('claude', { claudeQuota: { at: fixedNow(), windows: [{ key: 'five_hour', used_percent: 42, resets_at: null }, { key: 'week', used_percent: 13, resets_at: null }] } })
  assert.deepEqual(seen.map(r => [r.window, r.used_percent, r.reason]), [['fiveHours', 42, 'turn_reported'], ['week', 13, 'turn_reported']])
  const dsh = await readQuota('dsh', { now: fixedNow })
  assert.equal(dsh[0].reason, 'not_supported')
})

test('缓存：同一个平台第二次读不再起子进程', async () => {
  resetQuotaCacheForTest()
  let calls = 0
  const collectFrames = async () => { calls += 1; return codexFrames() }
  await readQuota('codex', { now: fixedNow, collectFrames })
  await readQuota('codex', { now: fixedNow, collectFrames })
  assert.equal(calls, 1)
})

test('单飞：同时来三次读取只起一次子进程（第 7 条）', async () => {
  resetQuotaCacheForTest()
  let calls = 0
  const collectFrames = async () => {
    calls += 1
    await new Promise(resolve => setTimeout(resolve, 10))
    return codexFrames()
  }
  const [a, b, c] = await Promise.all([
    readQuota('codex', { now: fixedNow, collectFrames }),
    readQuota('codex', { now: fixedNow, collectFrames }),
    readQuota('codex', { now: fixedNow, collectFrames }),
  ])
  assert.equal(calls, 1)
  assert.deepEqual(a, b)
  assert.deepEqual(b, c)
})

test('close()：没有活着的子进程时也能安全调用', () => {
  assert.doesNotThrow(() => close())
})

test('language: quota failures follow the process code regardless of localized message text',async t=>{
  const codexHome=mkdtempSync(join(tmpdir(),'quota-lang-'))
  t.after(()=>rmSync(codexHome,{recursive:true,force:true}))
  for(const [code,message,reason] of [['ETIMEDOUT','找不到','timeout'],['ENOENT','超时','not_installed']]){
    resetQuotaCacheForTest()
    const fail=async()=>{throw Object.assign(Error(message),{code})}
    assert.equal((await readQuota('codex',{codexHome,collectFrames:fail}))[0].reason,reason)
    assert.equal((await readQuota('antigravity',{runCommand:fail}))[0].reason,reason)
  }
  resetQuotaCacheForTest()
})
