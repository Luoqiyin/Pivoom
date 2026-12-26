import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AVATAR_PACK_MAX_FILE_BYTES,
  AVATAR_PACK_MAX_ITEMS,
  AVATAR_PACK_MAX_ITEM_BYTES,
  _resetAvatarPacksForTest,
  commitAvatarPack,
  deleteAvatarPack,
  importedPresetTooltip,
  listAvatarPacks,
  parseAvatarPackJson,
  prepareAvatarPackForConfirm,
} from './avatar-packs.ts'
import { avatarGroups, resolvePreset } from './looks.ts'

// Minimal valid WebP header bytes (RIFF....WEBP) encoded as base64 for pure unit tests.
const SAMPLE_WEBP = 'data:image/webp;base64,UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA='
const SAMPLE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7+fX0AAAAASUVORK5CYII='
const fakeNormalizer = async () => SAMPLE_WEBP

function packJson(overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    name: 'AI娘社区头像包',
    version: '1.0.0',
    author: '社区整理',
    license: 'CC BY-NC-SA 4.0（仅供个人非商业使用）',
    notice: '形象版权归原作者所有，仅供个人非商业使用，不得商用，与各 AI 厂商无官方关联。',
    items: [
      { id: 'claude-chan', label: 'Claude 娘', source: 'https://example.com/11', license: 'CC BY-NC-SA 4.0', image: SAMPLE_WEBP },
      { id: 'deepseek-whale', label: 'DeepSeek 娘', source: 'https://example.com/03', license: 'CC BY-NC-SA 4.0', image: SAMPLE_PNG },
    ],
    ...overrides,
  })
}

test('normal import prepares, commits, surfaces imported group with source/license tooltip, and matches core preset id rule', async () => {
  _resetAvatarPacksForTest()
  const prep = await prepareAvatarPackForConfirm(packJson(), undefined, fakeNormalizer)
  assert.equal(prep.ok, true)
  if (!prep.ok) return
  assert.equal(prep.pack.replacingExisting, false)
  assert.equal(prep.pack.items.length, 2)
  // Confirmation gate: prepareAvatarPackForConfirm must not persist before commitAvatarPack.
  assert.equal(listAvatarPacks().length, 0)

  const saved = await commitAvatarPack(prep.pack)
  assert.equal(saved.ok, true)
  if (!saved.ok) return
  assert.equal(saved.replaced, false)
  assert.equal(listAvatarPacks().length, 1)

  const groups = avatarGroups()
  const importedGroup = groups.find((g) => g.imported && g.name === 'AI娘社区头像包')
  assert.ok(importedGroup, 'imported pack appears as its own group')
  assert.equal(importedGroup.items.length, 2)

  const first = importedGroup.items[0]!
  assert.match(first.id, /^[a-z0-9][a-z0-9-]{0,39}$/)
  assert.ok(first.tooltip.includes('Claude 娘'))
  assert.ok(first.tooltip.includes('出处：https://example.com/11'))
  assert.ok(first.tooltip.includes('许可：CC BY-NC-SA 4.0'))

  const resolved = resolvePreset(first.id)
  assert.ok(resolved && resolved.img === SAMPLE_WEBP && resolved.imported === true)
  assert.equal(importedPresetTooltip({ label: 'A', source: 'S', license: 'L' }), 'A\n出处：S\n许可：L')
})

test('deleting an imported pack removes it cleanly and active preset ids fall back to undefined (default avatar)', async () => {
  _resetAvatarPacksForTest()
  const prep = await prepareAvatarPackForConfirm(packJson(), undefined, fakeNormalizer)
  assert.ok(prep.ok)
  if (!prep.ok) return
  const saved = await commitAvatarPack(prep.pack)
  assert.ok(saved.ok)
  if (!saved.ok) return

  const usedPresetId = saved.pack.items[0]!.presetId
  assert.ok(resolvePreset(usedPresetId), 'preset resolves before deletion')

  const del = await deleteAvatarPack(saved.pack.id)
  assert.deepEqual(del, { ok: true, removedName: 'AI娘社区头像包' })
  assert.equal(listAvatarPacks().length, 0)
  assert.equal(resolvePreset(usedPresetId), undefined, 'deleted preset falls back cleanly without throwing')
  assert.equal(avatarGroups().some((g) => g.imported), false)
})

test('rejects malformed JSON and broken schema cleanly', () => {
  _resetAvatarPacksForTest()
  assert.equal(parseAvatarPackJson('{not json').ok, false)
  assert.equal(parseAvatarPackJson('[]').ok, false)
  assert.equal(parseAvatarPackJson(packJson({ name: '   ' })).ok, false)
  assert.equal(parseAvatarPackJson(packJson({ items: [] })).ok, false)
  assert.equal(listAvatarPacks().length, 0)
})

test('rejects SVG data URIs, inline SVG, and non-raster image URLs', () => {
  _resetAvatarPacksForTest()
  const svgUri = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64')
  const r1 = parseAvatarPackJson(packJson({
    items: [{ id: 'bad-svg', label: '恶意矢量', source: '', license: '', image: svgUri }],
  }))
  assert.equal(r1.ok, false)
  if (!r1.ok) assert.match(r1.error, /SVG/)

  const r2 = parseAvatarPackJson(packJson({
    items: [{ id: 'bad-url', label: '外链', source: '', license: '', image: 'https://evil.example/a.png' }],
  }))
  assert.equal(r2.ok, false)
  if (!r2.ok) assert.match(r2.error, /PNG、JPEG 或 WebP/)
})

test('rejects oversize whole pack (>5 MB), oversize single item (>256 KB), and >100 items', () => {
  _resetAvatarPacksForTest()
  const tooBigPack = parseAvatarPackJson(packJson(), AVATAR_PACK_MAX_FILE_BYTES + 1)
  assert.equal(tooBigPack.ok, false)
  if (!tooBigPack.ok) assert.match(tooBigPack.error, /5 MB/)

  const bigB64 = Buffer.alloc(AVATAR_PACK_MAX_ITEM_BYTES + 64, 1).toString('base64')
  const tooBigItem = parseAvatarPackJson(packJson({
    items: [{ id: 'huge', label: '超大单图', source: '', license: '', image: `data:image/webp;base64,${bigB64}` }],
  }))
  assert.equal(tooBigItem.ok, false)
  if (!tooBigItem.ok) assert.match(tooBigItem.error, /256 KB/)

  const tooMany = parseAvatarPackJson(packJson({
    items: Array.from({ length: AVATAR_PACK_MAX_ITEMS + 1 }, (_, i) => ({
      id: `item-${i}`, label: `图 ${i}`, source: '', license: '', image: SAMPLE_WEBP,
    })),
  }))
  assert.equal(tooMany.ok, false)
  if (!tooMany.ok) assert.match(tooMany.error, /100/)
})

test('failed image decode aborts entire import with zero partial persistence', async () => {
  _resetAvatarPacksForTest()
  let calls = 0
  const failingSecond = async (_url: string, label: string) => {
    calls += 1
    if (calls === 2) throw new Error(`「${label}」图片损坏或无法解码，已取消本次导入。`)
    return SAMPLE_WEBP
  }
  const prep = await prepareAvatarPackForConfirm(packJson(), undefined, failingSecond)
  assert.equal(prep.ok, false)
  if (!prep.ok) assert.match(prep.error, /无法解码/)
  assert.equal(listAvatarPacks().length, 0)
})

test('re-importing a pack with the same name flags replacingExisting and overwrites without duplicating', async () => {
  _resetAvatarPacksForTest()
  const firstPrep = await prepareAvatarPackForConfirm(packJson({ version: '1.0.0' }), undefined, fakeNormalizer)
  assert.ok(firstPrep.ok)
  if (!firstPrep.ok) return
  await commitAvatarPack(firstPrep.pack)
  assert.equal(listAvatarPacks().length, 1)

  const secondPrep = await prepareAvatarPackForConfirm(packJson({
    version: '2.0.0',
    items: [{ id: 'claude-chan', label: 'Claude 娘 v2', source: 'https://example.com/11', license: 'CC BY-NC-SA 4.0', image: SAMPLE_WEBP }],
  }), undefined, fakeNormalizer)
  assert.ok(secondPrep.ok)
  if (!secondPrep.ok) return
  assert.equal(secondPrep.pack.replacingExisting, true)

  const secondSaved = await commitAvatarPack(secondPrep.pack)
  assert.ok(secondSaved.ok)
  if (!secondSaved.ok) return
  assert.equal(secondSaved.replaced, true)
  assert.equal(listAvatarPacks().length, 1, 'no duplicate pack with same name')
  assert.equal(listAvatarPacks()[0]!.version, '2.0.0')
  assert.equal(listAvatarPacks()[0]!.items.length, 1)
})
