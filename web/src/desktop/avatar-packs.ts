// Community avatar packs (*.pivoom-avatars.json): user-imported raster avatar packs.
// Security boundaries:
// - Strictly allows PNG, JPEG, and WebP base64 data URIs; rejects SVG and all other formats.
// - Single image <= 256 KB, whole pack <= 5 MB, at most 100 items per pack.
// - Every image is decoded and resized to 256x256 WebP BEFORE any data is persisted (no half-imports).
// - Persisted in Electron userData/avatar-packs/ via desktop.avatarPacks IPC, with localStorage fallback for demo/tests.
import type { SaveAvatarPackPayload, StoredAvatarPack, StoredAvatarPackItem } from '../../../shared/index.mts'
import { t } from '../i18n/index.ts'

export const AVATAR_PACK_MAX_FILE_BYTES = 5 * 1024 * 1024
export const AVATAR_PACK_MAX_ITEM_BYTES = 256 * 1024
export const AVATAR_PACK_MAX_ITEMS = 100
export const AVATAR_PACK_TARGET_SIZE = 256

const STORAGE_KEY = 'pivoom.avatarPacks.v1'
const RASTER_DATA_URI = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/
const WEBP_DATA_URI = /^data:image\/webp;base64,([A-Za-z0-9+/]+={0,2})$/
const PRESET_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/

export type ImportedAvatarItem = StoredAvatarPackItem
export type ImportedAvatarPack = StoredAvatarPack

export interface PreparedAvatarPackItem {
  presetId: string
  id: string
  label: string
  source: string
  license: string
  image: string
}

export interface PreparedAvatarPack {
  id: string
  name: string
  version: string
  author: string
  license: string
  notice: string
  replacingExisting: boolean
  items: PreparedAvatarPackItem[]
}

export type ImageNormalizer = (dataUrl: string, label: string) => Promise<string>

let packs: ImportedAvatarPack[] = []
let loaded = false
const listeners = new Set<() => void>()

function emit() {
  for (const fn of listeners) {
    try { fn() } catch { /* listener error ignored */ }
  }
}

export function onAvatarPacksChange(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

export function makePackId(name: string): string {
  return `p${fnv1aHex(name.trim().toLowerCase())}`
}

export function makePresetId(packId: string, itemId: string, index: number): string {
  const clean = itemId.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '')
  const suffix = clean ? clean.slice(0, 20) : `i${index + 1}`
  const hash = fnv1aHex(`${packId}:${itemId}`).slice(0, 6)
  const candidate = `pk-${packId.slice(1, 7)}-${suffix}-${hash}`.slice(0, 40).replace(/-+$/, '')
  return PRESET_ID_RE.test(candidate) ? candidate : `pk-${packId.slice(1, 7)}-${hash}`
}

function base64ByteLength(b64: string): number {
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((b64.length * 3) / 4) - pad)
}

function desktopBridge() {
  return (globalThis as unknown as {
    desktop?: {
      avatarPacks?: {
        list(): Promise<{ ok: true; packs: StoredAvatarPack[] } | { ok: false; error: string }>
        save(pack: SaveAvatarPackPayload): Promise<{ ok: true; packs: StoredAvatarPack[] } | { ok: false; error: string }>
        remove(packId: string): Promise<{ ok: true; packs: StoredAvatarPack[] } | { ok: false; error: string }>
      }
    }
  }).desktop?.avatarPacks
}

function readLocalFallback(): ImportedAvatarPack[] {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((p): p is ImportedAvatarPack =>
      Boolean(p && typeof p.id === 'string' && typeof p.name === 'string' && Array.isArray(p.items)),
    )
  } catch {
    return []
  }
}

function writeLocalFallback(next: ImportedAvatarPack[]): boolean {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next))
    return true
  } catch {
    return false
  }
}

export function listAvatarPacks(): ImportedAvatarPack[] {
  if (!loaded && !desktopBridge()) {
    packs = readLocalFallback()
    loaded = true
  }
  return packs
}

export function findImportedPreset(presetId: string): (ImportedAvatarItem & { packId: string; packName: string }) | undefined {
  for (const pack of listAvatarPacks()) {
    for (const item of pack.items) {
      if (item.presetId === presetId) return { ...item, packId: pack.id, packName: pack.name }
    }
  }
  return undefined
}

export function importedPresetTooltip(item: Pick<ImportedAvatarItem, 'label' | 'source' | 'license'>): string {
  const lines = [item.label]
  if (item.source) lines.push(t('looks.pack.source', { value:item.source }))
  if (item.license) lines.push(t('looks.pack.license', { value:item.license }))
  return lines.join('\n')
}

export async function initAvatarPacks(): Promise<ImportedAvatarPack[]> {
  const bridge = desktopBridge()
  if (bridge) {
    try {
      const res = await bridge.list()
      if (res.ok) packs = res.packs
    } catch {
      /* keep current in-memory list */
    }
    loaded = true
    emit()
    return packs
  }
  packs = readLocalFallback()
  loaded = true
  emit()
  return packs
}

/** Strict parse & schema/size/format validation before any decoding or saving. */
export function parseAvatarPackJson(
  rawText: string,
  fileBytes?: number,
): { ok: true; pack: PreparedAvatarPack } | { ok: false; error: string } {
  const size = typeof fileBytes === 'number' ? fileBytes : new TextEncoder().encode(rawText).byteLength
  if (size <= 0) return { ok: false, error: t('looks.pack.err_empty') }
  if (size > AVATAR_PACK_MAX_FILE_BYTES) {
    return { ok: false, error: t('looks.pack.err_too_big', { mb:(size / (1024 * 1024)).toFixed(1) }) }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, error: t('looks.pack.err_json') }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: t('looks.pack.err_top') }
  }

  const obj = parsed as Record<string, unknown>
  const name = typeof obj.name === 'string' ? obj.name.trim() : ''
  if (!name) return { ok: false, error: t('looks.pack.err_name_missing') }
  if (name.length > 40) return { ok: false, error: t('looks.pack.err_name_long') }

  if (!Array.isArray(obj.items) || obj.items.length === 0) {
    return { ok: false, error: t('looks.pack.err_no_items') }
  }
  if (obj.items.length > AVATAR_PACK_MAX_ITEMS) {
    return { ok: false, error: t('looks.pack.err_too_many', { max:AVATAR_PACK_MAX_ITEMS, count:obj.items.length }) }
  }

  const version = typeof obj.version === 'string' ? obj.version.trim().slice(0, 32) : ''
  const author = typeof obj.author === 'string' ? obj.author.trim().slice(0, 80) : ''
  const license = typeof obj.license === 'string' ? obj.license.trim().slice(0, 120) : ''
  const notice = typeof obj.notice === 'string' ? obj.notice.trim().slice(0, 600) : ''
  const packId = makePackId(name)
  const replacingExisting = listAvatarPacks().some((p) => p.id === packId || p.name === name)

  const seenIds = new Set<string>()
  const seenPresetIds = new Set<string>()
  const items: PreparedAvatarPackItem[] = []

  for (let i = 0; i < obj.items.length; i += 1) {
    const raw = obj.items[i] as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: t('looks.pack.err_item_damaged', { index:i + 1 }) }
    }
    const id = typeof raw.id === 'string' ? raw.id.trim() : ''
    const label = typeof raw.label === 'string' ? raw.label.trim() : ''
    const image = typeof raw.image === 'string' ? raw.image.trim() : ''
    const display = label || id || `#${i + 1}`

    if (!id) return { ok: false, error: t('looks.pack.err_id_missing', { index:i + 1 }) }
    if (seenIds.has(id)) return { ok: false, error: t('looks.pack.err_id_duplicate', { id }) }
    seenIds.add(id)

    if (!label) return { ok: false, error: t('looks.pack.err_label_missing', { index:i + 1, id }) }
    if (!image) return { ok: false, error: t('looks.pack.err_image_missing', { index:i + 1, name:display }) }

    if (/image\/svg|<svg\b/i.test(image)) {
      return { ok: false, error: t('looks.pack.err_svg', { index:i + 1, name:display }) }
    }
    const match = RASTER_DATA_URI.exec(image)
    if (!match) {
      return { ok: false, error: t('looks.pack.err_format', { index:i + 1, name:display }) }
    }
    const bytes = base64ByteLength(match[2]!)
    if (bytes === 0) {
      return { ok: false, error: t('looks.pack.err_image_empty', { index:i + 1, name:display }) }
    }
    if (bytes > AVATAR_PACK_MAX_ITEM_BYTES) {
      return { ok: false, error: t('looks.pack.err_item_big', { index:i + 1, name:display, kb:Math.ceil(bytes / 1024) }) }
    }

    const presetId = makePresetId(packId, id, i)
    if (seenPresetIds.has(presetId)) {
      return { ok: false, error: t('looks.pack.err_id_conflict', { index:i + 1, name:display }) }
    }
    seenPresetIds.add(presetId)

    items.push({
      presetId,
      id: id.slice(0, 80),
      label: label.slice(0, 60),
      source: typeof raw.source === 'string' ? raw.source.trim().slice(0, 300) : '',
      license: typeof raw.license === 'string' ? raw.license.trim().slice(0, 120) : license,
      image,
    })
  }

  return {
    ok: true,
    pack: { id: packId, name, version, author, license, notice, replacingExisting, items },
  }
}

/** Browser image decoder & 256x256 WebP resizer: validates every pixel buffer before saving. */
export async function defaultNormalizeAvatarImage(dataUrl: string, label: string): Promise<string> {
  const match = RASTER_DATA_URI.exec(dataUrl)
  if (!match) throw new Error(t('looks.pack.bad_bitmap', { name:label }))
  const mime = `image/${match[1]!}`
  const binary = atob(match[2]!)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  const blob = new Blob([bytes], { type: mime })

  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(blob)
  } catch {
    throw new Error(t('looks.pack.bad_image', { name:label }))
  }
  const side = Math.min(bitmap.width, bitmap.height)
  if (!side) {
    bitmap.close()
    throw new Error(t('looks.pack.bad_size', { name:label }))
  }
  try {
    for (const quality of [0.88, 0.78, 0.66]) {
      const canvas = document.createElement('canvas')
      canvas.width = AVATAR_PACK_TARGET_SIZE
      canvas.height = AVATAR_PACK_TARGET_SIZE
      const ctx = canvas.getContext('2d')
      if (!ctx) throw new Error(t('looks.pack.no_canvas'))
      ctx.imageSmoothingEnabled = true
      ctx.imageSmoothingQuality = 'high'
      ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, AVATAR_PACK_TARGET_SIZE, AVATAR_PACK_TARGET_SIZE)
      const out = canvas.toDataURL('image/webp', quality)
      const outMatch = WEBP_DATA_URI.exec(out)
      if (outMatch && base64ByteLength(outMatch[1]!) <= AVATAR_PACK_MAX_ITEM_BYTES) return out
    }
    throw new Error(t('looks.pack.still_big', { name:label }))
  } finally {
    bitmap.close()
  }
}

/** Validates, decodes, and resizes every image in a pack without mutating persisted state yet. */
export async function prepareAvatarPackForConfirm(
  rawText: string,
  fileBytes?: number,
  normalizer: ImageNormalizer = defaultNormalizeAvatarImage,
): Promise<{ ok: true; pack: PreparedAvatarPack } | { ok: false; error: string }> {
  const parsed = parseAvatarPackJson(rawText, fileBytes)
  if (!parsed.ok) return parsed

  const normalized: PreparedAvatarPackItem[] = []
  for (let i = 0; i < parsed.pack.items.length; i += 1) {
    const item = parsed.pack.items[i]!
    try {
      const webpDataUrl = await normalizer(item.image, item.label)
      const m = WEBP_DATA_URI.exec(webpDataUrl)
      if (!m) return { ok: false, error: t('looks.pack.err_webp', { index:i + 1, name:item.label }) }
      if (base64ByteLength(m[1]!) > AVATAR_PACK_MAX_ITEM_BYTES) {
        return { ok: false, error: t('looks.pack.err_webp_big', { index:i + 1, name:item.label }) }
      }
      normalized.push({ ...item, image: webpDataUrl })
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : t('looks.pack.err_decode', { index:i + 1, name:item.label }) }
    }
  }
  return { ok: true, pack: { ...parsed.pack, items: normalized } }
}

/** Commits a confirmed & normalized avatar pack atomically to userData (or localStorage fallback). */
export async function commitAvatarPack(
  prepared: PreparedAvatarPack,
): Promise<{ ok: true; pack: ImportedAvatarPack; replaced: boolean } | { ok: false; error: string }> {
  const importedAt = new Date().toISOString()
  const replaced = listAvatarPacks().some((p) => p.id === prepared.id || p.name === prepared.name)
  const payload: SaveAvatarPackPayload = {
    id: prepared.id,
    name: prepared.name,
    version: prepared.version,
    author: prepared.author,
    license: prepared.license,
    notice: prepared.notice,
    importedAt,
    items: prepared.items.map((it) => ({
      presetId: it.presetId,
      id: it.id,
      label: it.label,
      source: it.source,
      license: it.license,
      dataUrl: it.image,
    })),
  }

  const bridge = desktopBridge()
  if (bridge) {
    const res = await bridge.save(payload)
    if (!res.ok) return { ok: false, error: res.error || t('looks.pack.save_failed') }
    packs = res.packs
    loaded = true
    emit()
    const saved = packs.find((p) => p.id === prepared.id) || packs[packs.length - 1]!
    return { ok: true, pack: saved, replaced }
  }

  const stored: ImportedAvatarPack = {
    id: prepared.id,
    name: prepared.name,
    version: prepared.version,
    author: prepared.author,
    license: prepared.license,
    notice: prepared.notice,
    importedAt,
    items: prepared.items.map((it) => ({
      presetId: it.presetId,
      id: it.id,
      label: it.label,
      source: it.source,
      license: it.license,
      img: it.image,
    })),
  }
  const next = listAvatarPacks().filter((p) => p.id !== stored.id && p.name !== stored.name)
  next.push(stored)
  if (!writeLocalFallback(next) && typeof globalThis.localStorage !== 'undefined') {
    return { ok: false, error: t('looks.pack.no_space') }
  }
  packs = next
  loaded = true
  emit()
  return { ok: true, pack: stored, replaced }
}

/** Deletes an entire imported avatar pack. Members still referencing its IDs fall back to default avatars cleanly. */
export async function deleteAvatarPack(packId: string): Promise<{ ok: true; removedName: string } | { ok: false; error: string }> {
  const existing = listAvatarPacks().find((p) => p.id === packId)
  if (!existing) return { ok: false, error: t('looks.pack.not_found') }

  const bridge = desktopBridge()
  if (bridge) {
    const res = await bridge.remove(packId)
    if (!res.ok) return { ok: false, error: res.error || t('looks.pack.delete_failed') }
    packs = res.packs
    loaded = true
    emit()
    return { ok: true, removedName: existing.name }
  }

  const next = listAvatarPacks().filter((p) => p.id !== packId)
  writeLocalFallback(next)
  packs = next
  loaded = true
  emit()
  return { ok: true, removedName: existing.name }
}

/** Test helper: resets in-memory cache and optional localStorage state. */
export function _resetAvatarPacksForTest(): void {
  packs = []
  loaded = false
  try { globalThis.localStorage?.removeItem(STORAGE_KEY) } catch { /* ignore */ }
}
