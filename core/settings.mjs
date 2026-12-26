import { words } from './language.mts'
/**
 * core/settings.mjs — 设置与名字（纯函数，不碰数据库）
 *
 * 输入「已保存的改动」，输出生效值；存取由调用方负责。
 * 本模块不引用 group/；storageInfo 默认用 node:fs，其余是纯函数。
 *
 * 已保存的形状（只存改过的）：
 *   {
 *     roles:  { members?: { [memberId]: string } },
 *     names:  { human?: string, members?: { [memberId]: string } },
 *     notify: { desktop?: boolean, rooms?: 'dot' | 'none', member_rooms?: boolean },
 *     looks:  { members?: { [memberId]: Look } },
 *   }
 * Look（成员头像，用户任选，跟着成员 ID 走）是三种之一：
 *   { kind: 'text', text, hue }   一两个字加底色（hue 0–359）
 *   { kind: 'image', src }        用户挑的图，界面已缩小成 data:image/(png|jpeg|webp) 地址，最多 LOOK_IMAGE_MAX 字
 *   { kind: 'preset', id, hue? }  内置头像之一，图形在界面里；单色的那些可另带底色
 * 写 null 恢复默认（名字首字加按成员 ID 算的颜色）。
 * 名字写 null 表示恢复默认；notify 写 null 同理。没写的键 = 没改过。
 */
import { readdirSync, statSync } from 'node:fs'

/** 默认值（首期口径：人类默认名「我」；通知桌面开、房间圆点、成员房间关）。 */
export const DEFAULT_SETTINGS = Object.freeze({
  names: Object.freeze({ human: words().human }),
  notify: Object.freeze({ desktop: true, rooms: 'dot', member_rooms: false }),
})

/** 字段规则：完整路径 → 校验。写 null = 恢复默认。 */
const platforms=['codex','agy','claude','dsh']
const limits=Object.fromEntries(platforms.map(p=>[p,100]))
const RULES = {
  'names.human': { kind: 'name' },
  'notify.desktop': { kind: 'bool' },
  'notify.rooms': { kind: 'oneOf', oneOf: ['dot', 'none'] },
  'notify.member_rooms': { kind: 'bool' },
}

/** 成员名走 names.members.<memberId>；这里只校验名字本身，成员是否存在由调用方保证。 */
function ruleOf(path) {
  if (Object.hasOwn(RULES,path)) return RULES[path]
  if (/^(quota_limits|quota_override)\.(codex|agy|claude|dsh)$/.test(path))return {kind:path.split('.')[0]}
  if (/^names\.members\.[^.]+$/.test(path)) return { kind: 'name' }
  if (/^roles\.members\.[^.]+$/.test(path)) return { kind: 'role' }
  if (/^looks\.members\.[^.]+$/.test(path)) return { kind: 'look' }
  return null
}

/** 名字：去首尾空格后 1–20 个字，不含 @（与首期 parseName 一致）。 */
function parseName(raw) {
  if (typeof raw !== 'string') return { error: 'invalid_name' }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 20 || trimmed.includes('@')) return { error: 'invalid_name' }
  return { value: trimmed }
}

/** 头像图片地址的上限：整份设置要能放进核心 64 KB 的请求里。 */
export const LOOK_IMAGE_MAX = 48 * 1024
const IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/
const PRESET = /^[a-z0-9][a-z0-9-]{0,39}$/
const letters = (text) => [...new Intl.Segmenter('zh', { granularity: 'grapheme' }).segment(text)].length

/** 头像：三种形状之一，多余的字段不留。 */
export function parseLook(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'invalid_setting' }
  if (raw.kind === 'text') {
    const text = typeof raw.text === 'string' ? raw.text.trim() : ''
    const n = letters(text)
    if (n < 1 || n > 2 || text.includes('@') || !Number.isInteger(raw.hue) || raw.hue < 0 || raw.hue > 359) return { error: 'invalid_setting' }
    return { value: { kind: 'text', text, hue: raw.hue } }
  }
  if (raw.kind === 'image') {
    if (typeof raw.src !== 'string' || raw.src.length > LOOK_IMAGE_MAX || !IMAGE.test(raw.src)) return { error: 'invalid_setting' }
    return { value: { kind: 'image', src: raw.src } }
  }
  if (raw.kind === 'preset') {
    if (typeof raw.id !== 'string' || !PRESET.test(raw.id)) return { error: 'invalid_setting' }
    if (raw.hue === undefined) return { value: { kind: 'preset', id: raw.id } }
    if (!Number.isInteger(raw.hue) || raw.hue < 0 || raw.hue > 359) return { error: 'invalid_setting' }
    return { value: { kind: 'preset', id: raw.id, hue: raw.hue } }
  }
  return { error: 'invalid_setting' }
}

// One line of user-provided data. Count Unicode code points, not UTF-16 units.
export function parseRole(raw) {
  if (typeof raw !== 'string' || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(raw)) return null
  const text=raw.trim()
  return text && [...text].length<=200 ? text : null
}

function parseField(path, raw) {
  if (raw === null) return { value: null }
  const rule = ruleOf(path)
  if (!rule) return { error: 'invalid_settings' }
  if(rule.kind==='quota_limits')return Number.isInteger(raw)&&raw>=1&&raw<=100?{value:raw}:{error:'invalid_setting'}
  if(rule.kind==='quota_override'){
    const until=typeof raw==='string'?Date.parse(raw):NaN
    const at=Date.now()
    return until>at && until<=at+30*60000?{value:new Date(until).toISOString()}:{error:'invalid_setting'}
  }
  if (rule.kind === 'name') return parseName(raw)
  if (rule.kind === 'role') {
    const value=parseRole(raw)
    return value ? {value} : {error:'invalid_setting'}
  }
  if (rule.kind === 'look') return parseLook(raw)
  if (rule.kind === 'bool') return typeof raw === 'boolean' ? { value: raw } : { error: 'invalid_setting' }
  if (rule.kind === 'oneOf') return rule.oneOf.includes(raw) ? { value: raw } : { error: 'invalid_setting' }
  return { error: 'invalid_setting' }
}

function cloneSaved(saved) {
  const out = {}
  for(const group of ['quota_limits','quota_override']){
    for(const platform of platforms){
      const parsed=parseField(group+'.'+platform,saved?.[group]?.[platform])
      if(parsed.value!=null)(out[group]??={})[platform]=parsed.value
    }
  }
  const names = saved?.names
  if (names && typeof names === 'object') {
    const copy = {}
    if (typeof names.human === 'string') copy.human = names.human
    if (names.members && typeof names.members === 'object') {
      const members = {}
      for (const [id, name] of Object.entries(names.members)) {
        if (typeof name === 'string') members[id] = name
      }
      if (Object.keys(members).length) copy.members = members
    }
    if (Object.keys(copy).length) out.names = copy
  }
  const notify = saved?.notify
  if (notify && typeof notify === 'object') {
    const copy = {}
    if (typeof notify.desktop === 'boolean') copy.desktop = notify.desktop
    if (notify.rooms === 'dot' || notify.rooms === 'none') copy.rooms = notify.rooms
    if (typeof notify.member_rooms === 'boolean') copy.member_rooms = notify.member_rooms
    if (Object.keys(copy).length) out.notify = copy
  }
  const roles=saved?.roles?.members
  if (roles && typeof roles==='object' && !Array.isArray(roles)) {
    const members={}
    for(const [id,raw] of Object.entries(roles)){
      const role=parseRole(raw)
      if(role)members[id]=role
    }
    if(Object.keys(members).length)out.roles={members}
  }
  const looks = saved?.looks?.members
  if (looks && typeof looks === 'object' && !Array.isArray(looks)) {
    const members = {}
    for (const [id, look] of Object.entries(looks)) {
      const parsed = parseLook(look)
      if (!parsed.error) members[id] = parsed.value
    }
    if (Object.keys(members).length) out.looks = { members }
  }
  return out
}

/**
 * 已保存的改动 → 生效值。
 * @param {object} [saved]
 * @returns {{settings: {names: {human: string, members: object}, notify: object}, defaults: object}}
 */
export function settingsOf(saved,humanDefault=DEFAULT_SETTINGS.names.human) {
  const clean = cloneSaved(saved)
  return {
    settings: {
      quota_limits:{...limits,...clean.quota_limits},quota_override:{...clean.quota_override},
      names: {
        human: clean.names?.human ?? humanDefault,
        members: { ...(clean.names?.members ?? {}) },
      },
      notify: { ...DEFAULT_SETTINGS.notify, ...(clean.notify ?? {}) },
      roles: { members: { ...(clean.roles?.members ?? {}) } },
      looks: { members: { ...(clean.looks?.members ?? {}) } },
    },
    defaults: {
      quota_limits:{...limits},quota_override:{},
      names: { human:humanDefault, members: {} },
      notify: { ...DEFAULT_SETTINGS.notify },
      roles: { members: {} },
      looks: { members: {} },
    },
  }
}

/**
 * 改设置：只改传了的字段，传 null 恢复默认；没真变化要能看出来（changed:false）。
 *
 * 重名只查「改名」引起的冲突：两位成员默认名本身就相同时，那不是用户改出来的错，
 * 由 assignDefaultNames 在接入时定好不重复的 default_name，这里不拦。
 *
 * @param {object} [saved] 已保存的改动
 * @param {object} change 形如 { names: {human}, notify: {desktop} }
 * @param {{members?: Array, defaults?: Record<string,string>}} [context]
 *   members：给了就顺带查重名；defaults：接入时存下来的默认名（不给就按同一条规则现推）
 * @returns {{saved: object, changed: boolean, fields: string[]} | {error: string, field: string}}
 */
export function applySettings(saved, change, context = {}) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) {
    return { error: 'invalid_settings', field: '' }
  }
  const next = cloneSaved(saved)
  const touched = []
  for (const [group, value] of Object.entries(change)) {
    if (group !== 'names' && group !== 'notify' && group !== 'looks' && group !== 'roles' && group !== 'quota_limits' && group !== 'quota_override') {
      return { error: 'invalid_settings', field: group }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { error: 'invalid_settings', field: group }
    }
    for (const [key, raw] of Object.entries(value)) {
      // names.members、roles.members、looks.members 是子对象：逐个成员按 <组>.members.<id> 校验
      if ((group === 'names' || group === 'roles' || group === 'looks') && key === 'members') {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return { error: 'invalid_settings', field: group + '.members' }
        }
        for (const [id, value] of Object.entries(raw)) {
          const path = group + '.members.' + id
          const parsed = parseField(path, value)
          if (parsed.error) return { error: parsed.error, field: path }
          if (parsed.value === null) {
            if (next[group]?.members) delete next[group].members[id]
          } else {
            next[group] = next[group] ?? {}
            next[group].members = next[group].members ?? {}
            next[group].members[id] = parsed.value
          }
          touched.push(path)
        }
        if (next[group]?.members && Object.keys(next[group].members).length === 0) delete next[group].members
        continue
      }
      if (group==='roles') return {error:'invalid_settings',field:group+'.'+key}
      const path = group + '.' + key
      if (!ruleOf(path)) return { error: 'invalid_settings', field: path }
      const parsed = parseField(path, raw)
      if (parsed.error) return { error: parsed.error, field: path }
      if (parsed.value === null) {
        if (next[group]) delete next[group][key]
      } else {
        next[group] = next[group] ?? {}
        next[group][key] = parsed.value
      }
      touched.push(path)
    }
    if (next[group] && Object.keys(next[group]).length === 0) delete next[group]
  }

  // 重名检查：只看改名引起的那一类（默认名互相撞车交给 assignDefaultNames）
  const members = Array.from(context?.members ?? [])
  const renamed = new Set(touched.filter(path => path.startsWith('names.members.')))
  const humanRenamed = touched.includes('names.human')
  const seen = new Map()
  const humanName = next.names?.human ?? context.humanDefault ?? DEFAULT_SETTINGS.names.human
  seen.set(humanName.toLowerCase(), { field: 'names.human', renamed: humanRenamed })
  // 没改过名的成员用「接入时定好的默认名」：调用方存过就用存的，没存就按同一条规则推，
  // 这样「显示的名字」和「查重比的名字」永远一致。
  // 优先用调用方存下来的默认名（接入时定的那份）；没存过才按同一条规则现推
  const assigned = context?.defaults ?? assignDefaultNames(members, { saved, humanDefault:context.humanDefault })
  for (const member of members) {
    const id = member?.member_id
    const field = 'names.members.' + id
    const name = next.names?.members?.[id] ?? assigned[id] ?? ''
    if (!name) continue
    const key = name.toLowerCase()
    if (seen.has(key)) {
      const earlier = seen.get(key)
      if (renamed.has(field) || earlier.renamed) {
        return { error: 'duplicate_name', field: renamed.has(field) ? field : earlier.field }
      }
      continue
    }
    seen.set(key, { field, renamed: renamed.has(field) })
  }

  const before = JSON.stringify(cloneSaved(saved))
  const after = JSON.stringify(next)
  return { saved: next, changed: before !== after, fields: touched }
}

/**
 * 成员生效的名字：改过用改的，没改过用接入时定好的 default_name（缺省退回 display_name）。
 * 这里不再现算后缀 —— 后缀在 assignDefaultNames 里一次定好、由调用方存下来。
 */
export function nameOf(member, saved, language) {
  const id = member?.member_id
  const own = id ? saved?.names?.members?.[id] : undefined
  if (typeof own === 'string' && own) return own
  return String(member?.default_name ?? member?.display_name ?? id ?? '').trim() || words(language).member
}

/**
 * 接入成员时用一次：给每个成员定一个不重复的 default_name，调用方存下来，以后不再变。
 *
 * 规则：先用平台默认名（default_name / display_name）；撞了（不分大小写）就按传入顺序加
 * 「·2」「·3」…，直到不与已有名字冲突。已有名字包括：人类名、成员改过的名字、本次已定的名。
 * 定好之后再改名，别人的名字不会被牵动（nameOf 只读 default_name）。
 *
 * @param {Array} members
 * @param {{saved?: object, taken?: Iterable<string>}} [options]
 * @returns {Record<string, string>} member_id → default_name（改过名的成员给的是他改后的名字）
 */
export function assignDefaultNames(members, options = {}) {
  const saved = options.saved ?? {}
  const taken = new Set(Array.from(options.taken ?? [], name => String(name).toLowerCase()))
  const humanName = saved?.names?.human ?? options.humanDefault ?? DEFAULT_SETTINGS.names.human
  taken.add(humanName.toLowerCase())
  for (const name of Object.values(saved?.names?.members ?? {})) {
    if (typeof name === 'string' && name) taken.add(name.toLowerCase())
  }
  const out = {}
  for (const member of Array.from(members ?? [])) {
    const id = member?.member_id
    if (!id) continue
    const renamed = saved?.names?.members?.[id]
    if (typeof renamed === 'string' && renamed) {
      out[id] = renamed // 已改过名的，生效名就是它，不再定默认名
      continue
    }
    const base = String(member?.default_name ?? member?.display_name ?? id).trim() || words(options.language).member
    let candidate = base
    for (let n = 2; taken.has(candidate.toLowerCase()) && n < 1000; n++) candidate = base + '·' + n
    taken.add(candidate.toLowerCase())
    out[id] = candidate
  }
  return out
}

/**
 * 一次算出一组成员与人类的生效名字（只读，不改别人）。
 * @param {Array} members
 * @param {object} [saved]
 * @param {{defaults?: Record<string,string>}} [options] defaults：assignDefaultNames 的结果
 */
export function namesOf(members, saved, options = {}) {
  const human = saved?.names?.human ?? DEFAULT_SETTINGS.names.human
  // 没给 defaults 就按接入时同一条规则推：显示的名字必须与查重用的名字一致
  const defaults = options.defaults ?? assignDefaultNames(members, { saved })
  const rows = []
  const byId = {}
  for (const member of Array.from(members ?? [])) {
    const id = member?.member_id ?? ''
    const name = nameOf({ ...member, default_name: defaults[id] ?? member?.default_name }, saved, options.language)
    rows.push({ member_id: id, name })
    if (id) byId[id] = name
  }
  return { human, members: rows, byId }
}

/**
 * 数据在哪、占多大：目录下所有文件字节数（含数据库附属文件 -wal/-shm 等）。
 * 默认用真正的 node:fs；io 只给测试注入。
 * @param {string} directory
 * @param {{readdir?: Function, stat?: Function}} [io]
 * @returns {{location: string, bytes: number}}
 */
export function storageInfo(directory, io = {}) {
  const readdir = io.readdir ?? (dir => readdirSync(dir, { withFileTypes: true }))
  const stat = io.stat ?? (path => statSync(path))
  let bytes = 0
  const walk = dir => {
    let entries
    try {
      entries = readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const base = String(dir).replace(/[\\/]+$/, '')
      const full = base + (base.includes('\\') ? '\\' : '/') + entry.name
      if (entry.isDirectory?.()) {
        walk(full)
        continue
      }
      try {
        const info = stat(full)
        if (info?.isFile?.() !== false && Number.isFinite(info?.size)) bytes += info.size
      } catch { /* 读不到就跳过 */ }
    }
  }
  walk(directory)
  return { location: String(directory ?? ''), bytes }
}
