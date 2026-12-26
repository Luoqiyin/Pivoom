// A member's picture, as the user chose it: a letter or two on a colour, a picture of the user's own, one of the
// pictures that come with the app, or a locally imported community avatar pack item. The core keeps the choice by
// member id; drawing it is the page's.
import type { Look } from '../../../shared/index.mts'
import { findImportedPreset, importedPresetTooltip, listAvatarPacks } from './avatar-packs.ts'
import { AGENTS } from './looks-agents.ts'
import { ART } from './looks-art.ts'
import { t } from '../i18n/index.ts'

/** The colours offered for a letter, as hues on the same light ground the default uses. */
export const HUES = [210, 250, 290, 330, 10, 35, 95, 160] as const

export interface AvatarPreset {
  label: string
  svg?: string
  img?: string
  hue?: number
  source?: string
  license?: string
  imported?: boolean
}

/** Pictures that come with the app, by id: a plain svg on a 32 grid, no scripts or outside links. One with a hue is
 * drawn in one colour on the ground of a hue, the user's or its own; the others bring their own ground. An unknown id
 * draws as the default. */
export const PRESETS: Record<string, { label: string; svg: string; hue?: number }> = { ...ART, ...AGENTS }

/** How the built-in pictures are offered, a group at a time. */
export const PRESET_GROUPS: [string, string[]][] = [
  [t('looks.group.art'), Object.keys(ART)],
  [t('looks.group.agents'), Object.keys(AGENTS)],
]

/** Resolves either a built-in preset or an avatar from a locally imported community pack. Returns undefined when missing
 * (for example, after an imported pack is deleted), so callers fall back to the default letter avatar cleanly. */
export function resolvePreset(id: string): AvatarPreset | undefined {
  const builtin = PRESETS[id]
  if (builtin) return builtin
  const imported = findImportedPreset(id)
  if (!imported) return undefined
  return {
    label: imported.label,
    img: imported.img,
    source: imported.source,
    license: imported.license,
    imported: true,
  }
}

export interface AvatarGroupView {
  name: string
  imported: boolean
  packId?: string
  items: Array<{ id: string; label: string; tooltip: string }>
}

/** Built-in groups followed by every imported community avatar pack (each marked with imported: true). */
export function avatarGroups(): AvatarGroupView[] {
  const out: AvatarGroupView[] = PRESET_GROUPS
    .filter(([, ids]) => ids.length > 0)
    .map(([name, ids]) => ({
      name,
      imported: false,
      items: ids.map((id) => ({ id, label: PRESETS[id]!.label, tooltip: PRESETS[id]!.label })),
    }))
  for (const pack of listAvatarPacks()) {
    if (!pack.items.length) continue
    out.push({
      name: pack.name,
      imported: true,
      packId: pack.id,
      items: pack.items.map((item) => ({
        id: item.presetId,
        label: item.label,
        tooltip: importedPresetTooltip(item),
      })),
    })
  }
  return out
}

/** The hue a look is drawn on, when it has one to change. */
export const hueOf = (look: Look | null | undefined): number | undefined =>
  look?.kind === 'text' ? look.hue : look?.kind === 'preset' && PRESETS[look.id]?.hue !== undefined ? look.hue ?? PRESETS[look.id]!.hue : undefined

/** The longest picture address the core takes (core/settings.mjs LOOK_IMAGE_MAX). */
const IMAGE_MAX = 48 * 1024

/** The user's picture, cut to its middle square and made small enough to keep with the settings. */
export async function shrinkImage(file: Blob): Promise<string | null> {
  let bitmap: ImageBitmap
  try { bitmap = await createImageBitmap(file) } catch { return null }
  const side = Math.min(bitmap.width, bitmap.height)
  if (!side) return null
  for (const [size, quality] of [[128, 0.86], [96, 0.8], [96, 0.6], [64, 0.6]] as const) {
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = size
    const draw = canvas.getContext('2d')
    if (!draw) return null
    draw.imageSmoothingQuality = 'high'
    draw.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size)
    const src = canvas.toDataURL('image/webp', quality)
    if (src.startsWith('data:image/webp') && src.length <= IMAGE_MAX) { bitmap.close(); return src }
  }
  bitmap.close()
  return null
}

/** The letters a look shows: the chosen ones, or the first of the name. */
export const lettersOf = (look: Look | null | undefined, name: string) =>
  look?.kind === 'text' ? look.text : [...name][0] || '?'
