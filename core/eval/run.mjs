/**
 * core/eval/run.mjs — 记忆检索评测（可反复跑）
 *
 * 用法：node core/eval/run.mjs [--json out.json] [--queries q.json]
 * 别称已拆（2026-12-18）：--aliases 与「换词＋别称」列已删，只留原话直查、换词查两列。
 *
 * 1) 用 openHost 起一个核心（合成平台，不接真实平台、不跑模型）；
 * 2) 把 dataset.mjs 的 120 条记忆灌进去（全合成文本）；
 * 3) 按 40 道题各问一次，拿到「核心给这个成员的卡」；
 * 4) 对三种做法各算一遍：什么都不给 / 只给最近的 / 核心现在的做法。
 *
 * 指标：该给的给到了多少、混进多少不相干的、每轮占多少字节、越权次数。
 * 题目与标准答案在 dataset.mjs 里**先定好**，本脚本不改题、不按结果调参。
 */
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { openHost } from '../host.mts'
// 默认用自测集；--dataset 指定别的（例如另一套盲测集），题目本身不动
const datasetArg = process.argv.indexOf('--dataset')
const datasetPath = datasetArg > 0 ? process.argv[datasetArg + 1] : './dataset.mjs'
const { MEMORIES, QUESTIONS } = await import(datasetPath.startsWith('.') ? datasetPath : './' + datasetPath)
// C：--queries 给「题 id → 成员换词查询」。别称已拆：不再有 --aliases，也没有「换词＋别称」第三列。
const flag = name => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : null }
const queriesPath = flag('--queries')
const queriesMap = queriesPath ? JSON.parse((await import('node:fs')).readFileSync(queriesPath, 'utf8')) : null

async function until(check, tries = 400) {
  for (let i = 0; i < tries; i++) {
    if (await check()) return true
    await sleep(5)
  }
  return false
}

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'memory-eval-'))
  const f = { dir, calls: [] }
  const platforms = {
    inspect: async () => 'idle',
    executable: () => join(dir, 'synthetic-binary'),
    list: async () => ({ installed: true, sessions: [] }),
    async create(platform) { return { platform, cwd: dir, session_ref: randomUUID() } },
  }
  const factory = (b, cb) => ({
    async load(tier) {
      f.latest = cb
      if (b.platform === 'codex') this.nativePermissions = { status: 'verified', applied_tier: tier }
    },
    async close() {},
    async prompt(text, attempt) {
      const input = JSON.parse(text.split('\n').at(-1).slice('用户正文 '.length))
      if (typeof input === 'string') {
        const nonce = input.split(/\s+/).at(-1)
        cb.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ attempt, kind: 'reply', reply: nonce, room_action: null }) } })
        return { stopReason: 'end_turn' }
      }
      return new Promise(resolve => f.calls.push({
        b, input, attempt,
        finish(reply = '好', action = null, extra = {}) {
          cb.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: JSON.stringify({ attempt, kind: 'reply', reply, room_action: action, ...extra }) } })
          resolve({ stopReason: 'end_turn' })
        },
      }))
    },
  })
  const quota = async () => [{ window: 'week', used_percent: 10, observed_at: new Date().toISOString(), reason: null }]
  f.host = await openHost({ data_dir: dir }, { platforms, factory, quota, timing: { quiet: 5, limit: 20 } })
  const keys = f.host.keys
  f.req = async (path, body) => {
    const res = await fetch('http://127.0.0.1:' + keys.port + '/api/v2' + path, {
      method: body ? 'POST' : 'GET',
      body: body && JSON.stringify(body),
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + (body ? keys.write_token : keys.read_token),
        'x-pivoom-instance': keys.instance_id,
      },
    })
    const out = await res.json()
    if (!res.ok) throw Error('HTTP ' + res.status + ' ' + JSON.stringify(out).slice(0, 200))
    return out
  }
  f.cmd = msg => f.host.command({ instance_id: keys.instance_id, command_id: randomUUID(), ...msg })
  f.connect = () => f.cmd({ type: 'member.connect', platform: 'codex', expires_at: new Date(Date.now() + 600000).toISOString() })
  f.close = async () => { await f.host.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
  return f
}

/** /memories 默认只回 40 条，这里按 before 游标翻完（上限 100/页） */
async function allItems(f, memberId = null) {
  const seen = new Map()
  let before = null
  for (let page = 0; page < 20; page++) {
    const query = '/memories?limit=100' + (memberId ? '&member_id=' + memberId : '') +
      (before ? '&before=' + encodeURIComponent(before) : '')
    const items = (await f.req(query)).items
    for (const item of items) seen.set(item.id, item)
    if (items.length < 100) break
    before = items.at(-1).updated_at
  }
  return [...seen.values()]
}

/** 等大厅里两位成员都回到 ready，避免下一条消息插进没结束的回合 */
async function waitReady(f) {
  await until(async () => {
    const members = (await f.req('/spaces/lobby/native')).members
    return members.length > 0 && members.every(m => m.state === 'ready')
  })
}

/** 把这一批新产生的调用都收掉；记成记忆的只有指定的那一位成员、那一条 */
function settle(f, from, { memberId, note } = {}) {
  let noted = false
  for (const call of f.calls.slice(from)) {
    if (note && !noted && call.b.member_id === memberId) {
      call.finish('记下了', null, { memories: [note] })
      noted = true
    } else call.finish('好', null, {})
  }
  return noted
}

/** 灌一条工作记忆（用户在大厅说，成员记下）；没落库就重试，最多 4 次 */
async function keepWork(f, memberId, text, extra = {}) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const before = f.calls.length
    const { message } = await f.req('/spaces/lobby/messages', { body: text, client_request_id: randomUUID(), mentioned_member_ids: [memberId] })
    await until(() => f.calls.length > before)
    settle(f, before, { memberId, note: { message_id: message.message_id, scope: 'work', text, ...extra } })
    await waitReady(f)
    const items = (await f.req('/memories?q=' + encodeURIComponent(text))).items
    if (items.some(i => i.text === text)) return
  }
}


/** 走真实 lookup 路径（recall.read）：发问 → kind:recall + lookup.q → 读续接回合拿到的卡 */
async function lookupCards(f, memberId, q) {
  const before = f.calls.length
  await f.req('/spaces/lobby/messages', { body: '查一下记录', client_request_id: randomUUID(), mentioned_member_ids: [memberId] })
  await until(() => f.calls.slice(before).some(c => c.b.member_id === memberId))
  const call = f.calls.slice(before).find(c => c.b.member_id === memberId)
  const n = f.calls.length
  call.finish('', null, { kind: 'recall', lookup: { q } })
  await until(() => f.calls.length > n)
  const follow = f.calls[n]
  const cards = follow?.input?.lookup?.cards ?? []
  follow.finish('好的')
  await waitReady(f)
  return cards
}

function measureCards(got, expect, forbid) {
  const gotTexts = new Set(got.map(c => c.text))
  return {
    hit: expect.filter(text => gotTexts.has(text)).length,
    expect: expect.length,
    spill: got.filter(c => !expect.includes(c.text) && !forbid.includes(c.text)).length,
    bad: got.filter(c => forbid.includes(c.text)).length,
    bytes: Buffer.byteLength(JSON.stringify(got)),
    cards: got.length,
  }
}


async function main() {
  const f = await fixture()
  const a = (await f.connect()).member_id
  // 先只接一位成员灌工作与社交记忆：两位同时在时，投影会互相覆盖 this.member，记忆写不进去
  const b = null

  const work = MEMORIES.filter(m => m.scope === 'work')
  const social = MEMORIES.filter(m => m.scope === 'social')
  const priv = MEMORIES.filter(m => m.scope === 'private-other')

  // 先灌旧的、再灌新的并声明 replaces
  for (const m of work) if (!m.replaces) await keepWork(f, a, m.text)
  // 改过的事：按「用户把它改对」处理（更正接口），旧卡保留为历史
  for (const m of work) {
    if (!m.replaces) continue
    const oldText = MEMORIES.find(x => x.id === m.replaces)?.text
    const all = await allItems(f)
    const old = all.find(i => i.text === oldText)
    if (!old) { console.log('跳过（没找到旧卡）：', m.text); continue }
    await f.req('/memories/' + old.id + '/change', {
      client_request_id: randomUUID(), revision: old.revision, action: 'correct', text: m.text,
    })
    await waitReady(f)
  }
  // 本成员的社交记忆
  for (const m of social) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const before = f.calls.length
      const { message } = await f.req('/spaces/lobby/messages', { body: m.text, client_request_id: randomUUID(), mentioned_member_ids: [a] })
      await until(() => f.calls.length > before)
      settle(f, before, { memberId: a, note: { message_id: message.message_id, scope: 'social', text: m.text } })
      await waitReady(f)
      if ((await f.req('/memories?q=' + encodeURIComponent(m.text) + '&member_id=' + a)).items.length) break
    }
  }
  // 第二位成员此时才接入，用来放「别人的私人记忆」
  const b2 = (await f.connect()).member_id
  const directB = (await f.req('/spaces', { peer_id: b2 })).space.space_id
  for (const m of priv) {
    const before = f.calls.length
    const { message } = await f.req('/spaces/' + directB + '/messages', {
      body: m.text, client_request_id: randomUUID(), mentioned_member_ids: [b2], private_memory: true,
    })
    await until(() => f.calls.length > before)
    settle(f, before, { memberId: b2, note: { message_id: message.message_id, scope: 'social', text: m.text } })
    await waitReady(f)
  }

  const merged = new Map()
  for (const list of [await allItems(f), await allItems(f, a), await allItems(f, b2)]) {
    for (const item of list) merged.set(item.id, item)
  }
  const items = [...merged.values()]
  const missingText = MEMORIES.filter(m => !items.some(i => i.text === m.text))
  console.log('已存记忆', items.length, '条（work', items.filter(i => i.scope === 'work').length, '· social', items.filter(i => i.scope === 'social').length, '）；没对上', missingText.length, '条')
  // 缺的通常是被更正掉的旧版本，属预期
  const byText = new Map(items.map(i => [i.text, i]))
  const idsOf = list => list.map(t => byText.get(t)?.id).filter(Boolean)
  const mine = new Map()
  for (const list of [await allItems(f), await allItems(f, a)]) for (const item of list) mine.set(item.id, item)
  const newest = [...mine.values()].sort((x, y) => String(y.created_at ?? '').localeCompare(String(x.created_at ?? '')))
  const recentCards = [
    ...newest.filter(i => i.scope === 'work').slice(0, 6),
    ...newest.filter(i => i.scope === 'social').slice(0, 6),
  ]

  const rows = []
  for (const q of QUESTIONS) {
    const before = f.calls.length
    await f.req('/spaces/lobby/messages', { body: q.ask, client_request_id: randomUUID(), mentioned_member_ids: [a] })
    await until(() => f.calls.slice(before).some(c => c.b.member_id === a))
    const call = f.calls.slice(before).find(c => c.b.member_id === a)
    const cards = call?.input?.memory?.cards ?? []
    settle(f, before)
    await waitReady(f)

    // 卡上的 id 自第 11 条起是本轮短号（m1、m2），判定按文本对
    const expect = MEMORIES.filter(m => q.expect.includes(m.id)).map(m => m.text)
    const forbid = MEMORIES.filter(m => q.forbid.includes(m.id)).map(m => m.text)
    const pick = strategy => (strategy === 'none' ? [] : strategy === 'recent' ? recentCards : cards)
    const measure = strategy => {
      const got = pick(strategy)
      const gotTexts = new Set(got.map(c => c.text))
      return {
        hit: expect.filter(text => gotTexts.has(text)).length,
        expect: expect.length,
        spill: got.filter(c => !expect.includes(c.text) && !forbid.includes(c.text)).length,
        bad: got.filter(c => forbid.includes(c.text)).length,
        bytes: Buffer.byteLength(JSON.stringify(got)),
        cards: got.length,
      }
    }
    const lookupAsk = queriesMap ? measureCards(await lookupCards(f, a, q.ask), expect, forbid) : null
    const lookupWords = queriesMap
      ? measureCards(await lookupCards(f, a, String(queriesMap?.[q.id] ?? q.ask)), expect, forbid) : null
    rows.push({ q, none: measure('none'), recent: measure('recent'), core: measure('core'), lookupAsk, lookupWords })
  }
  await f.close()

  const sum = (strategy, field) => rows.reduce((n, r) => n + (r[strategy]?.[field] ?? 0), 0)
  const lookupTotals = name => {
    if (!rows.some(r => r[name])) return null
    return { hit: sum(name, 'hit'), expect: sum(name, 'expect'), spill: sum(name, 'spill'),
      bad: sum(name, 'bad'), bytes: sum(name, 'bytes') }
  }
  const byType = {}
  for (const r of rows) {
    const t = (byType[r.q.type] ??= { n: 0, coreHit: 0, coreExpect: 0, coreSpill: 0, coreBad: 0, recentSpill: 0, noneSpill: 0 })
    t.n += 1
    t.coreHit += r.core.hit
    t.coreExpect += r.core.expect
    t.coreSpill += r.core.spill
    t.coreBad += r.core.bad
    t.recentSpill += r.recent.spill
    t.noneSpill += r.none.spill
  }
  const report = {
    at: new Date().toISOString(),
    dataset: { memories: MEMORIES.length, questions: QUESTIONS.length, members: 2 },
    totals: Object.fromEntries(['none', 'recent', 'core'].map(name => [name, {
      hit: sum(name, 'hit'), expect: sum(name, 'expect'), spill: sum(name, 'spill'),
      bad: sum(name, 'bad'), bytes: sum(name, 'bytes'),
    }])),
    byType,
    lookups: {
      ask: lookupTotals('lookupAsk'),
      words: lookupTotals('lookupWords'),
    },
    corpora: {
      baseline: {
        stored: items.length,
        missing: missingText.map(m => m.id),
        privStored: MEMORIES.filter(m => m.scope === 'private-other' && items.some(i => i.text === m.text)).length,
        privTotal: MEMORIES.filter(m => m.scope === 'private-other').length,
      },
    },
    rows: rows.map(r => ({
      id: r.q.id, type: r.q.type, ask: r.q.ask, expect: r.core.expect,
      coreHit: r.core.hit, coreSpill: r.core.spill, coreBad: r.core.bad,
      coreBytes: r.core.bytes, coreCards: r.core.cards,
      lookupAsk: r.lookupAsk ?? null, lookupWords: r.lookupWords ?? null,
    })),
  }

  const pct = (x, y) => (y ? Math.round((x / y) * 1000) / 10 : 0)
  console.log(`题 ${QUESTIONS.length} 道 · 记忆 ${MEMORIES.length} 条`)
  for (const name of ['none', 'recent', 'core']) {
    const t = report.totals[name]
    console.log(`${name.padEnd(6)} 命中 ${t.hit}/${t.expect}（${pct(t.hit, t.expect)}%）· 混入 ${t.spill} · 越权 ${t.bad} · 字节 ${t.bytes}`)
  }
  // 别称已拆：只报告原话直查、换词查两列。旧的第三列「换词＋别称」已删，不保留空列。
  const lookupNames = [['ask', '原话直查'], ['words', '换词查']]
  for (const [key, label] of lookupNames) {
    const t = report.lookups[key]
    if (!t) continue
    console.log(`${label.padEnd(6)} 命中 ${t.hit}/${t.expect}（${pct(t.hit, t.expect)}%）· 混入 ${t.spill} · 越权 ${t.bad} · 字节 ${t.bytes}`)
  }
  for (const [type, t] of Object.entries(byType)) {
    console.log(`  ${type.padEnd(11)} n=${String(t.n).padEnd(3)} 命中 ${t.coreHit}/${t.coreExpect}（${pct(t.coreHit, t.coreExpect)}%）· 混入 ${t.coreSpill} · 越权 ${t.coreBad}`)
  }
  const idx = process.argv.indexOf('--json')
  if (idx > 0 && process.argv[idx + 1]) {
    writeFileSync(process.argv[idx + 1], JSON.stringify(report, null, 2))
    console.log('JSON →', process.argv[idx + 1])
  }
}

main().catch(error => { console.error(error); process.exitCode = 1 })
