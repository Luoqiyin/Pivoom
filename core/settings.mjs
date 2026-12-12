/**
 * core/settings.mjs — 设置与名字（纯函数，不碰数据库）
 *
 * 输入「已保存的改动」，输出生效值；存取由调用方（闭崽接）负责。
 * 本模块不引用 group/（首期代码以后会退役），也不读任何文件。
 *
 * 已保存的形状（只存改过的）：
 *   {
 *     names:  { human?: string, members?: { [memberId]: string } },
 *     notify: { desktop?: boolean, rooms?: 'dot' | 'none', member_rooms?: boolean },
 *   }
 * 名字写 null 表示恢复默认；notify 写 null 同理。没写的键 = 没改过。
 */

/** 默认值（首期 group/state.mjs 的口径：人类默认名「我」；通知桌面开、房间圆点、成员房间关）。 */
export const DEFAULT_SETTINGS = Object.freeze({
  names: Object.freeze({ human: '我' }),
  notify: Object.freeze({ desktop: true, rooms: 'dot', member_rooms: false }),
})

/** 字段规则：完整路径 → 校验。写 null = 恢复默认。 */
const RULES = {
  'names.human': { kind: 'name' },
  'notify.desktop': { kind: 'bool' },
  'notify.rooms': { kind: 'oneOf', oneOf: ['dot', 'none'] },
  'notify.member_rooms': { kind: 'bool' },
}

/** 成员名走 names.members.<memberId>；这里只校验名字本身，成员是否存在由调用方保证。 */
function ruleOf(path) {
  if (RULES[path]) return RULES[path]
  if (/^names\.members\.[^.]+$/.test(path)) return { kind: 'name' }
  return null
}

/** 名字：去首尾空格后 1–20 个字，不含 @（与首期 parseName 一致）。 */
function parseName(raw) {
  if (typeof raw !== 'string') return { error: 'invalid_name' }
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 20 || trimmed.includes('@')) return { error: 'invalid_name' }
  return { value: trimmed }
}

function parseField(path, raw) {
  if (raw === null) return { value: null }
  const rule = ruleOf(path)
  if (rule.kind === 'name') return parseName(raw)
  if (rule.kind === 'bool') return typeof raw === 'boolean' ? { value: raw } : { error: 'invalid_setting' }
  if (rule.kind === 'oneOf') {
    return rule.oneOf.includes(raw) ? { value: raw } : { error: 'invalid_setting' }
  }
  return { error: 'invalid_setting' }
}

function cloneSaved(saved) {
  const out = {}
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
  return out
}

/**
 * 已保存的改动 → 生效值。
 * @param {object} [saved]
 * @returns {{settings: {names: {human: string, members: object}, notify: object}, defaults: object}}
 */
export function settingsOf(saved) {
  const clean = cloneSaved(saved)
  return {
    settings: {
      names: {
        human: clean.names?.human ?? DEFAULT_SETTINGS.names.human,
        members: { ...(clean.names?.members ?? {}) },
      },
      notify: { ...DEFAULT_SETTINGS.notify, ...(clean.notify ?? {}) },
    },
    defaults: {
      names: { ...DEFAULT_SETTINGS.names, members: {} },
      notify: { ...DEFAULT_SETTINGS.notify },
    },
  }
}

/**
 * 改设置：只改传了的字段，传 null 恢复默认；没真变化要能看出来（changed:false）。
 * @param {object} [saved] 已保存的改动
 * @param {object} change 形如 { names: {human}, notify: {desktop} }，键必须是完整路径的第二段
 * @param {{members?: Array}} [context] members：给了就顺带查重名（改名和所有人比，不分大小写）
 * @returns {{saved: object, changed: boolean} | {error: string, field: string}}
 */
export function applySettings(saved, change, context = {}) {
  if (!change || typeof change !== 'object' || Array.isArray(change)) {
    return { error: 'invalid_settings', field: '' }
  }
  const next = cloneSaved(saved)
  const touched = []
  for (const [group, value] of Object.entries(change)) {
    if (group !== 'names' && group !== 'notify') {
      return { error: 'invalid_settings', field: group }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { error: 'invalid_settings', field: group }
    }
    for (const [key, raw] of Object.entries(value)) {
      // names.members 是一个子对象：逐个成员按 names.members.<id> 校验
      if (group === 'names' && key === 'members') {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          return { error: 'invalid_settings', field: 'names.members' }
        }
        for (const [id, name] of Object.entries(raw)) {
          const path = 'names.members.' + id
          const parsed = parseField(path, name)
          if (parsed.error) return { error: parsed.error, field: path }
          if (parsed.value === null) {
            if (next.names?.members) delete next.names.members[id]
          } else {
            next.names = next.names ?? {}
            next.names.members = next.names.members ?? {}
            next.names.members[id] = parsed.value
          }
          touched.push(path)
        }
        if (next.names?.members && Object.keys(next.names.members).length === 0) delete next.names.members
        continue
      }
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
  const before = JSON.stringify(cloneSaved(saved))
  const after = JSON.stringify(next)
  // 重名检查：给了成员表就和所有人比（不分大小写）；重名指回刚改的那个字段
  const members = Array.from(context?.members ?? [])
  if (members.length) {
    const patched = new Set(touched)
    const seen = new Map()
    const humanName = next.names?.human ?? DEFAULT_SETTINGS.names.human
    seen.set(humanName.toLowerCase(), 'names.human')
    for (const member of members) {
      const id = member?.member_id
      const field = 'names.members.' + id
      const name = next.names?.members?.[id] ?? String(member?.default_name ?? member?.display_name ?? '').trim()
      if (!name) continue
      const key = name.toLowerCase()
      if (seen.has(key)) {
        const earlier = seen.get(key)
        const culprit = patched.has(field) ? field : patched.has(earlier) ? earlier : field
        return { error: 'duplicate_name', field: culprit }
      }
      seen.set(key, field)
    }
  }
  return { saved: next, changed: before !== after, fields: touched }
}

/**
 * 成员生效的名字。
 * - 改过名 → 用改的；没改过 → 用平台给的默认名（default_name，缺省退回 display_name）。
 * - 两位成员默认名相同时，**按传入顺序**给后来的加「·2」「·3」…，直到与已有名字不重（不分大小写）。
 *   后缀只在没有显式改名时加；显式改名由 applySettings 保证不重名。
 * @param {{member_id?: string, display_name?: string, default_name?: string}} member
 * @param {object} [saved]
 * @param {{taken?: Iterable<string>}} [options] taken：先占用的名字（例如人类名、前面成员的生效名）
 */
export function nameOf(member, saved, options = {}) {
  const id = member?.member_id
  const own = id ? saved?.names?.members?.[id] : undefined
  if (typeof own === 'string' && own) return own
  const base = String(member?.default_name ?? member?.display_name ?? id ?? '').trim() || '成员'
  const taken = new Set(Array.from(options.taken ?? [], name => String(name).toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  for (let n = 2; n < 1000; n++) {
    const candidate = base + '·' + n
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
  return base + '·' + Date.now().toString(36)
}

/**
 * 一次算出一组成员与人类的生效名字，重名按上面的规则加后缀。
 * @param {Array} members
 * @param {object} [saved]
 * @returns {{human: string, members: Array<{member_id: string, name: string}>, byId: Record<string,string>}}
 */
export function namesOf(members, saved) {
  const human = saved?.names?.human ?? DEFAULT_SETTINGS.names.human
  const taken = [human]
  const rows = []
  const byId = {}
  for (const member of Array.from(members ?? [])) {
    const name = nameOf(member, saved, { taken })
    taken.push(name)
    rows.push({ member_id: member?.member_id ?? '', name })
    if (member?.member_id) byId[member.member_id] = name
  }
  return { human, members: rows, byId }
}

/**
 * 数据在哪、占多大：目录下所有文件字节数（含数据库附属文件 -wal/-shm 等）。
 * @param {string} directory
 * @param {{readdir?: Function, stat?: Function}} [io] 测试注入点
 * @returns {{location: string, bytes: number}}
 */
export function storageInfo(directory, io = {}) {
  const readdir = io.readdir ?? (() => [])
  const stat = io.stat ?? (() => ({ isFile: () => false, size: 0 }))
  let bytes = 0
  const walk = dir => {
    let entries
    try {
      entries = readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = String(dir).replace(/[\\/]+$/, '') + (String(dir).includes('\\') ? '\\' : '/') + entry.name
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
