/**
 * core/work-policy.mjs — 事项的核对与提醒人选（纯函数，同步，不碰数据库、不发请求）
 *
 * 两个函数：reviewReceipt 校验「独立核对」的回执；pickHelper 从候选里挑提醒人。
 * 依据：团队/开箱会配合-核心做法-v0.1.md 第 3、4 条。
 */

/** 泛称：只有这些词的回执不算核对过 */
const GENERIC = new Set([
  '没问题', '没有问题', '无问题', '没事', '无', '没有', '正常', '良好', '可以', '好', '行',
  '通过', '已通过', '已核对', '已检查', '看过', '核过', '已核验', 'checked', 'verified', 'looksgood', 'looksfine', 'noissues', 'passed', 'ok', 'okay', 'fine', 'good', 'none', 'na', 'n/a', 'nil',
])

/** 短文：去首尾空白后 1–200 字符，不含控制字符 */
const MAX_CHARS = 200
function shortText(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  if (!text || [...text].length > MAX_CHARS) return null
  // 控制字符（保留换行与制表）
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null
  return text
}

/** 去掉空白与标点后的小写形态，用来认出「没问题」「OK。」这类泛称 */
function flat(value) {
  return String(value ?? '')
    .replace(/[\s\u3000]/gu, '')
    .replace(/[，。、；：！？“”‘’（）【】《》,;:!?()\[\]{}"'…—－-]/gu, '')
    .toLowerCase()
}

export function isGeneric(value) {
  const key = flat(value)
  return !key || GENERIC.has(key)
}

/**
 * 校验一份独立核对回执。
 *
 * 规则（第 3 条）：
 * - 核对人、负责人都是成员 ID；**核对人不能是负责人，也不能参与过这件事**；
 * - 检查项、依据、发现三项各是一段非空短文（≤200 字，无控制字符），泛称「没问题」不算；
 * - 系统只证实记录齐全，不判断核对结论对不对。
 *
 * @param {{reviewer?: string, owner?: string, participants?: string[], checks?: string, evidence?: string, findings?: string}} input
 * @returns {{checks: string, evidence: string, findings: string} | null} 有效给三项（已去首尾空白），无效给 null
 */
export function reviewReceipt(input) {
  if (!input || typeof input !== 'object') return null
  const reviewer = typeof input.reviewer === 'string' ? input.reviewer.trim() : ''
  const owner = typeof input.owner === 'string' ? input.owner.trim() : ''
  if (!reviewer || !owner || reviewer === owner) return null
  const participants = Array.isArray(input.participants) ? input.participants : []
  if (participants.some(id => typeof id === 'string' && id.trim() === reviewer)) return null

  const checks = shortText(input.checks)
  const evidence = shortText(input.evidence)
  const findings = shortText(input.findings)
  if (!checks || !evidence || !findings) return null
  if (isGeneric(checks) || isGeneric(evidence) || isGeneric(findings)) return null
  return { checks, evidence, findings }
}

/**
 * 从候选里挑提醒人（第 4 条）。
 *
 * 规则：只挑 `state === 'ready'` 且额度非零的；余量高的优先；额度未知的排在已知的后面；
 * 同分保持传入顺序（稳定）。挑不到给 null。
 *
 * @param {Array<{member_id?: string, state?: string, quota_left_percent?: number|null}>} candidates
 * @returns {string | null}
 */
export function pickHelper(candidates) {
  if (!Array.isArray(candidates)) return null
  const usable = []
  candidates.forEach((candidate, index) => {
    if (!candidate || typeof candidate !== 'object') return
    const id = typeof candidate.member_id === 'string' ? candidate.member_id.trim() : ''
    if (!id || candidate.state !== 'ready') return
    const raw = candidate.quota_left_percent
    const known = typeof raw === 'number' && Number.isFinite(raw)
    if (known && raw <= 0) return // 额度耗尽不派
    usable.push({ id, known, quota: known ? raw : null, index })
  })
  if (!usable.length) return null
  usable.sort((left, right) => {
    if (left.known !== right.known) return left.known ? -1 : 1
    if (left.known && right.known && left.quota !== right.quota) return right.quota - left.quota
    return left.index - right.index
  })
  return usable[0].id
}
