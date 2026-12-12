import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { close, readQuota, resetQuotaCacheForTest } from './quota.mjs'

const NOW = Date.parse('2026-12-12T12:00:00.000Z')
const fixedNow = () => NOW

function codexFrames() {
  return [
    { id: 1, result: {} },
    {
      id: 2,
      result: {
        rateLimits: {
          primary: { windowDurationMins: 300, usedPercent: 41.5, resetsAt: 1_800_000_000 },
          secondary: { windowDurationMins: 10_080, usedPercent: 72, resetsAt: 1_800_500_000 },
        },
      },
    },
  ]
}

test('Codex：app-server 读到的窗口换成界面名，observed_at 是读取时刻', async () => {
  resetQuotaCacheForTest()
  const rows = await readQuota('codex', { now: fixedNow, collectFrames: async () => codexFrames() })
  assert.equal(rows.length, 2)
  assert.deepEqual(rows.map(row => row.window), ['fiveHours', 'week'])
  assert.equal(rows[0].used_percent, 41.5)
  assert.equal(rows[1].used_percent, 72)
  assert.equal(rows[0].observed_at, '2026-12-12T12:00:00.000Z')
  assert.equal(rows[0].resets_at, new Date(1_800_000_000 * 1000).toISOString())
})

test('Codex：主动读失败退到会话记录，observed_at 用记录自己的时间', async () => {
  resetQuotaCacheForTest()
  const home = mkdtempSync(join(tmpdir(), 'codex-home-'))
  const sessions = join(home, 'sessions', '2026', '12')
  mkdirSync(sessions, { recursive: true })
  const recordedAt = '2026-12-12T09:30:00.000Z'
  writeFileSync(join(sessions, 'rollout-1.jsonl'), [
    JSON.stringify({ timestamp: recordedAt, payload: { type: 'token_count', rate_limits: {
      primary: { window_minutes: 300, used_percent: 55, resets_at: 1_800_000_000 },
      secondary: { window_minutes: 10080, used_percent: 80, resets_at: 1_800_500_000 },
    } } }),
  ].join('\n') + '\n')

  const rows = await readQuota('codex', {
    now: fixedNow,
    codexHome: home,
    collectFrames: async () => { throw Error('没有 codex 引擎') },
  })
  assert.deepEqual(rows.map(row => row.window), ['fiveHours', 'week'])
  assert.equal(rows[0].used_percent, 55)
  assert.equal(rows[0].observed_at, recordedAt, '后备来源要用记录时间，不是读取时刻')
  assert.match(rows[0].reason, /会话记录/)
})

test('Codex：两条路都不通时 used_percent 是 null，不是 0', async () => {
  resetQuotaCacheForTest()
  const home = mkdtempSync(join(tmpdir(), 'codex-empty-'))
  const rows = await readQuota('codex', {
    now: fixedNow,
    codexHome: home,
    collectFrames: async () => { throw Error('没有 codex 引擎') },
  })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].used_percent, null)
  assert.equal(rows[0].window, null)
  assert.match(rows[0].reason, /读不到 Codex 额度/)
})

test('Codex：错误文字里不带密钥形状的串', async () => {
  resetQuotaCacheForTest()
  const home = mkdtempSync(join(tmpdir(), 'codex-scrub-'))
  const rows = await readQuota('codex', {
    now: fixedNow,
    codexHome: home,
    collectFrames: async () => { throw Error('bad key sk-abcdefghijklmnopqrstuvwxyz012345') },
  })
  assert.equal(rows[0].reason.includes('sk-abcdefghijklmnopqrstuvwxyz012345'), false)
})

test('Antigravity：remaining_fraction 换算成已用，窗口名换成 fiveHours/week', async () => {
  resetQuotaCacheForTest()
  const payload = JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'usage', data: { groups: [
      { name: 'Gemini Models', buckets: [
        { window: 'weekly', remaining_fraction: 0.25, reset_time: '2026-12-18T00:00:00Z' },
        { window: '5h', remaining_fraction: 0.9, reset_time: '2026-12-12T15:00:00Z' },
      ] },
      { name: 'Claude and GPT', buckets: [
        { window: 'weekly', remaining_fraction: 0.01, reset_time: '2026-12-18T00:00:00Z' },
      ] },
    ] } },
  })
  const rows = await readQuota('antigravity', { now: fixedNow, runCommand: async () => payload })
  assert.equal(rows.length, 2)
  const week = rows.find(row => row.window === 'week')
  assert.equal(week.used_percent, 75)
  assert.equal(week.resets_at, '2026-12-18T00:00:00.000Z')
  assert.equal(rows.find(row => row.window === 'fiveHours').used_percent, 10)
  // 只判成员实际在用的那一组，不跨组取最严
  assert.equal(rows.some(row => row.used_percent === 99), false)
})

test('Antigravity：没有那一组时给未知，不拿别的组顶替', async () => {
  resetQuotaCacheForTest()
  const payload = JSON.stringify({ command: { name: 'usage', data: { groups: [
    { name: 'Claude and GPT', buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z' }] },
  ] } } })
  const rows = await readQuota('antigravity', { now: fixedNow, runCommand: async () => payload })
  assert.equal(rows[0].used_percent, null)
  assert.match(rows[0].reason, /没有找到成员在用的组/)
  assert.match(rows[0].reason, /Claude and GPT/)
})

test('Antigravity：reset_time 是 1970 时当作没有重置时间', async () => {
  resetQuotaCacheForTest()
  const payload = JSON.stringify({ command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ window: 'weekly', remaining_fraction: 0.5, reset_time: '1970-01-01T00:00:00Z' }] },
  ] } } })
  const rows = await readQuota('antigravity', { now: fixedNow, runCommand: async () => payload })
  assert.equal(rows[0].used_percent, 50)
  assert.equal(rows[0].resets_at, null)
})

test('Antigravity：命令起不来时给未知，不抛', async () => {
  resetQuotaCacheForTest()
  const rows = await readQuota('antigravity', { now: fixedNow, runCommand: async () => { throw Error('spawn agy ENOENT') } })
  assert.equal(rows[0].used_percent, null)
  assert.match(rows[0].reason, /读不到 Antigravity 额度/)
})

test('Claude：这一期没接上，返回没读到而不是 0', async () => {
  resetQuotaCacheForTest()
  const rows = await readQuota('claude', { now: fixedNow })
  assert.equal(rows[0].used_percent, null)
  assert.match(rows[0].reason, /还没接上/)
})

test('不认识的平台：给未知，带平台名', async () => {
  resetQuotaCacheForTest()
  const rows = await readQuota('dsh', { now: fixedNow })
  assert.equal(rows[0].used_percent, null)
  assert.match(rows[0].reason, /这一期不搬/)
})

test('缓存：同一个平台第二次读不再起子进程', async () => {
  resetQuotaCacheForTest()
  let calls = 0
  const collectFrames = async () => { calls += 1; return codexFrames() }
  await readQuota('codex', { now: fixedNow, collectFrames })
  await readQuota('codex', { now: fixedNow, collectFrames })
  assert.equal(calls, 1)
})

test('close()：没有活着的子进程时也能安全调用', () => {
  assert.doesNotThrow(() => close())
})
