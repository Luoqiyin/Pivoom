/**
 * core/quota.mjs — 额度读数（Codex / Antigravity / Claude）
 *
 * readQuota(platform) → [{ window, used_percent, resets_at, observed_at }]
 *   window: 'fiveHours' | 'week' | 'month'（界面认的名字；首期是 five_hour/weekly/monthly，这里换好）
 *   读不到 → used_percent: null（不写 0）；到了重置时间不等于已恢复，拿到新读数才算。
 *
 * 约束：不跑模型回合；任何密钥不落盘、不进日志、不进返回值和错误文字。
 * 子进程一律在 collectFrames / close() 里收干净，核心退出时调 close()。
 * 本模块不引用 group/。
 */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { closeSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const CACHE_TTL_MS = 180_000
const SPAWN_TIMEOUT_MS = 20_000
const AGY_TIMEOUT_MS = 25_000
const CODEX_TAIL_BYTES = 4 * 1024 * 1024
const CODEX_FILES = 6

/** 首期窗口名 → 界面名 */
const WINDOW_ALIASES = {
  five_hour: 'fiveHours', fiveHours: 'fiveHours', '5h': 'fiveHours', '5H': 'fiveHours',
  weekly: 'week', week: 'week',
  monthly: 'month', month: 'month',
}

const cache = new Map()
const live = new Set() // 活着的子进程，close() 时统一收

/** 把密钥形状的串抹掉，再进错误文字。 */
function scrub(text) {
  return String(text ?? '')
    .replace(/(sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_\-]{8,}/g, '$1<redacted>')
    .replace(/[A-Za-z0-9_\-]{32,}/g, '<redacted>')
}

function isoOf(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null
}

function secondsToIso(value) {
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null
}

function clampPercent(value) {
  // ★ 先判是不是数字：Number(null) 是 0，会把「没读数」写成 0%
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  return Math.min(100, Math.max(0, Math.round(value * 10) / 10))
}

/** 统一出口：一平台的读数 → 数组；读不到给一条 used_percent: null。 */
function rowsOf(platform, windows, observedAt, reason = null) {
  const at = observedAt ?? null
  if (!windows || !windows.length) {
    return [{
      platform,
      window: null,
      used_percent: null,
      resets_at: null,
      observed_at: at,
      reason: reason ?? '没读到额度',
    }]
  }
  return windows.map(window => ({
    platform,
    window: WINDOW_ALIASES[window.key ?? window.window] ?? window.window ?? null,
    used_percent: window.used_percent ?? null,
    resets_at: window.resets_at ?? null,
    observed_at: at,
    reason,
  }))
}

/** 把失败归成固定代码：不带原始错误文字（那会带出本机路径）。 */
function classifyFailure(message) {
  const text = String(message ?? '')
  if (/ENOENT|not recognized|找不到|not found/i.test(text)) return 'not_installed'
  if (/超时|timeout|ETIMEDOUT/i.test(text)) return 'timeout'
  return 'no_reading'
}

function unknown(platform, reason) {
  return rowsOf(platform, [], null, scrub(reason))
}

function childEnv() {
  // 只给子进程最低限度的环境：不带任何中枢自己的密钥
  return Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(PATH|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMFILES|HOME|CODEX_HOME)$/i.test(name)))
}

/**
 * 起子进程、按时间点喂几行 JSON、收 stdout 帧，直到 isDone 命中、进程结束或超时。
 * 无论成功失败都确保子进程结束（不残留）。
 */
function collectFrames({ bin, args, steps, isDone, timeoutMs = SPAWN_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const frames = []
    const timers = []
    let child = null
    let settled = false
    const finish = error => {
      if (settled) return
      settled = true
      for (const timer of timers) clearTimeout(timer)
      if (child) {
        live.delete(child)
        try { child.stdin.end() } catch { /* 已关 */ }
        try { child.kill() } catch { /* 已退 */ }
      }
      if (error) reject(error)
      else resolve(frames)
    }
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv() })
      live.add(child)
    } catch (error) {
      finish(Error('起不了子进程：' + (error?.message ?? error)))
      return
    }
    child.on('error', error => finish(Error('子进程出错：' + (error?.message ?? error))))
    child.on('close', () => finish())
    createInterface({ input: child.stdout }).on('line', line => {
      const text = line.trim()
      if (!text) return
      try { frames.push(JSON.parse(text)) } catch { /* 非 JSON 帧忽略 */ }
      if (isDone(frames)) finish()
    })
    for (const [delay, payload] of steps) {
      timers.push(setTimeout(() => {
        if (settled) return
        try { child.stdin.write((typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\n') } catch { /* 管道已关 */ }
      }, delay))
    }
    timers.push(setTimeout(() => finish(Error('读额度超时（' + timeoutMs + 'ms）')), timeoutMs))
  })
}

/** 跑一条命令、取 stdout 全文（Antigravity 用），超时与退出码都兜住。 */
function runCommand({ bin, args, timeoutMs = AGY_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() })
      live.add(child)
    } catch (error) {
      reject(Error('起不了子进程：' + (error?.message ?? error)))
      return
    }
    let out = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      live.delete(child)
      try { child.kill() } catch { /* 已退 */ }
      reject(Error('命令超时（' + timeoutMs + 'ms）'))
    }, timeoutMs)
    child.stdout.on('data', chunk => { out += chunk })
    child.on('error', error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      live.delete(child)
      reject(Error('子进程出错：' + (error?.message ?? error)))
    })
    child.on('close', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      live.delete(child)
      resolve(out)
    })
  })
}

// ── Codex：app-server 主动读 + 会话记录后备 ──────────────────────────

function codexWindowKey(windowMinutes) {
  if (!Number.isFinite(windowMinutes)) return null
  if (windowMinutes <= 24 * 60) return 'five_hour'
  if (windowMinutes <= 8 * 24 * 60) return 'weekly'
  return null
}

function codexWindowsFrom(limits) {
  const windows = []
  for (const slot of ['primary', 'secondary']) {
    const raw = limits?.[slot]
    if (!raw) continue
    const mins = raw.windowDurationMins ?? raw.window_minutes
    const key = codexWindowKey(typeof mins === 'number' ? mins : null)
    if (!key) continue
    windows.push({
      key,
      used_percent: clampPercent(raw.usedPercent ?? raw.used_percent),
      resets_at: secondsToIso(raw.resetsAt ?? raw.resets_at),
    })
  }
  return windows
}

async function readCodexAppServer(options) {
  const bin = options.codexBin ?? process.env.HUB_CODEX_BIN ?? 'codex'
  const collect = options.collectFrames ?? collectFrames
  const frames = await collect({
    bin,
    args: ['app-server', '--listen', 'stdio://'],
    steps: [
      [300, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'ah-core', version: '0.0.0' } } }],
      [1400, { jsonrpc: '2.0', method: 'initialized', params: {} }],
      [2400, { jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read' }],
    ],
    // ★ 收到 id:2 的错误帧也要结束，不然没登录时会干等满 20 秒
    isDone: list => list.some(frame => frame?.id === 2 && (frame.result || frame.error)),
  })
  const answer = frames.find(frame => frame?.id === 2 && frame.result)
    ?? frames.find(frame => frame?.result?.rateLimits || frame?.result?.rate_limits)
  if (!answer) throw Error('codex app-server 没有回应 account/rateLimits/read')
  const limits = answer.result?.rateLimits ?? answer.result?.rate_limits
  const windows = codexWindowsFrom(limits)
  if (!windows.length) throw Error('codex app-server 的 rateLimits 里没有可识别窗口')
  return windows
}

function tailLines(path) {
  const size = statSync(path).size
  const start = Math.max(0, size - CODEX_TAIL_BYTES)
  const buffer = Buffer.alloc(size - start)
  const handle = openSync(path, 'r')
  try {
    readSync(handle, buffer, 0, buffer.length, start)
  } finally {
    closeSync(handle)
  }
  const lines = buffer.toString('utf8').split('\n')
  if (start > 0) lines.shift() // 从中间切进去的第一行是残行
  return lines
}

/** 本机所有 Codex 会话文件里时间最晚的一条额度读数（只读 rollout-*.jsonl，不碰凭据）。 */
function latestCodexRateLimit(codexHome) {
  const files = []
  const walk = directory => {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.name.startsWith('rollout-') && entry.name.endsWith('.jsonl')) {
        try { files.push({ path, mtime: statSync(path).mtimeMs }) } catch { /* 读不到跳过 */ }
      }
    }
  }
  walk(join(codexHome, 'sessions'))
  files.sort((left, right) => right.mtime - left.mtime)

  let best = null
  for (const file of files.slice(0, CODEX_FILES)) {
    let lines
    try { lines = tailLines(file.path) } catch { continue }
    for (const line of lines) {
      if (!line.includes('rate_limits')) continue
      let row
      try { row = JSON.parse(line) } catch { continue }
      const payload = row?.payload
      if (payload?.type !== 'token_count') continue
      const limits = payload.rate_limits
      if (!limits || (!limits.primary && !limits.secondary)) continue
      const at = row.timestamp
      if (typeof at !== 'string' || !Number.isFinite(Date.parse(at))) continue
      if (!best || Date.parse(at) > Date.parse(best.at)) best = { at, limits }
    }
  }
  return best
}

async function readCodex(options = {}) {
  const now = options.now ?? Date.now
  const cached = cache.get('codex')
  if (cached && now() - cached.at < CACHE_TTL_MS) return cached.reading

  const attempts = []
  try {
    const windows = await readCodexAppServer(options)
    const reading = rowsOf('codex', windows, isoOf(now()), null)
    cache.set('codex', { at: now(), reading })
    return reading
  } catch (error) {
    attempts.push('app-server：' + scrub(error?.message ?? String(error)))
  }

  const codexHome = options.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex')
  const found = latestCodexRateLimit(codexHome)
  if (found) {
    const windows = codexWindowsFrom(found.limits)
    if (windows.length) {
      // ★ 后备来源的 observed_at 用记录自己的时间，不用读取时刻
      // ★ reason 只给固定代码，不带原始错误文字（那会带出本机路径）
      const reading = rowsOf('codex', windows, isoOf(Date.parse(found.at)), 'record_fallback')
      cache.set('codex', { at: now(), reading })
      return reading
    }
    attempts.push('会话记录：最晚一条读数里没有可识别窗口')
  } else {
    attempts.push('会话记录：没有找到额度读数')
  }
  const reading = unknown('codex', classifyFailure(attempts.join('；')))
  cache.set('codex', { at: now(), reading })
  return reading
}

// ── Antigravity：agy usage --json（按组读，不跨组取最严） ────────────

/** 组名缺省：成员实际在用的那一组 */
const AGY_DEFAULT_GROUP = 'Gemini Models'

function agyWindowsOf(group) {
  const windows = []
  for (const bucket of Array.from(group?.buckets ?? [])) {
    const key = WINDOW_ALIASES[bucket?.window] ? bucket.window : null
    if (!key) continue
    // remaining_fraction 是「还剩多少」⇒ used = (1 - remaining) * 100；不是数字就是没读到
    const remaining = bucket.remaining_fraction
    const used = typeof remaining === 'number' && Number.isFinite(remaining)
      ? clampPercent((1 - remaining) * 100)
      : null
    const resetRaw = bucket.reset_time
    const resets = typeof resetRaw === 'string' && !resetRaw.startsWith('1970-01-01') && Number.isFinite(Date.parse(resetRaw))
      ? new Date(Date.parse(resetRaw)).toISOString()
      : null
    windows.push({ key: bucket.window, used_percent: used, resets_at: resets })
  }
  return windows
}

async function readAntigravity(options = {}) {
  const now = options.now ?? Date.now
  const cached = cache.get('antigravity')
  if (cached && now() - cached.at < CACHE_TTL_MS) return cached.reading
  const bin = options.agyBin ?? process.env.HUB_AGY_BIN ?? 'agy'
  const wanted = options.agyGroup ?? process.env.HUB_AGY_GROUP ?? AGY_DEFAULT_GROUP

  let payload
  try {
    const out = await (options.runCommand ?? runCommand)({ bin, args: ['usage', '--json'] })
    payload = JSON.parse(out)
  } catch (error) {
    const reading = unknown('antigravity', classifyFailure(error?.message ?? String(error)))
    cache.set('antigravity', { at: now(), reading })
    return reading
  }

  const groups = Array.from(payload?.command?.data?.groups ?? [])
  const group = groups.find(item => item?.name === wanted)
  if (!group) {
    // 找不到成员实际在用的那一组：给未知，不拿别的组顶替
    const reading = unknown('antigravity', groups.length ? 'group_missing' : 'no_reading')
    cache.set('antigravity', { at: now(), reading })
    return reading
  }
  const windows = agyWindowsOf(group)
  const reading = rowsOf('antigravity', windows, isoOf(now()), 'group_measured')
  cache.set('antigravity', { at: now(), reading })
  return reading
}

// ── Claude：首期读法一起搬过来，但这一期接不上 ──────────────────────

async function readClaude(options = {}) {
  const now = options.now ?? Date.now
  const cached = cache.get('claude')
  if (cached && now() - cached.at < CACHE_TTL_MS) return cached.reading
  // 这一期不搬：返回没读到（不是 0%），原因给固定代码
  const reading = unknown('claude', 'not_supported')
  cache.set('claude', { at: now(), reading })
  return reading
}

// ── 出口 ───────────────────────────────────────────────────────────

/**
 * 读某平台的额度。
 * @param {'codex'|'antigravity'|'claude'} platform
 * @param {object} [options] 测试注入点：now / collectFrames / runCommand / codexHome / codexBin / agyBin / agyGroup
 * @returns {Promise<Array<{platform: string, window: string|null, used_percent: number|null, resets_at: string|null, observed_at: string|null, reason: string|null}>>}
 */
export async function readQuota(platform, options = {}) {
  const name = String(platform ?? '').toLowerCase()
  if (name === 'codex') return once('codex', () => readCodex(options))
  if (name === 'antigravity' || name === 'agy') return once('antigravity', () => readAntigravity(options))
  if (name === 'claude') return once('claude', () => readClaude(options))
  return unknown(name, 'not_supported')
}

/** 仅测试用：清缓存，避免用例互相影响。 */
export function resetQuotaCacheForTest() {
  cache.clear()
}

/** 同一个平台同时来几次读取，共用一次（单飞）：返回同一个 Promise。 */
const inflight = new Map()

function once(platform, run) {
  const running = inflight.get(platform)
  if (running) return running
  const promise = Promise.resolve()
    .then(run)
    .finally(() => { inflight.delete(platform) })
  inflight.set(platform, promise)
  return promise
}

/** 核心退出时调用：收掉所有还活着的子进程，不留尾巴。 */
export function close() {
  for (const child of live) {
    try { child.stdin?.end() } catch { /* 已关 */ }
    try { child.kill() } catch { /* 已退 */ }
  }
  live.clear()
  cache.clear()
  inflight.clear()
}
