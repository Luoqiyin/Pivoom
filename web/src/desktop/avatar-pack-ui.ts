// Shared in-app confirmation modal & file-import flow for community avatar packs (*.pivoom-avatars.json).
import {
  AVATAR_PACK_MAX_FILE_BYTES,
  commitAvatarPack,
  prepareAvatarPackForConfirm,
  type PreparedAvatarPack,
} from './avatar-packs.ts'
import { el } from './dom.ts'
import { iconButton } from './icons.ts'
import { t } from '../i18n/index.ts'

export interface ImportAvatarPackOptions {
  say: (text: string, opts?: { duration?: number }) => void
  onImported?: (packName: string, count: number, replaced: boolean) => void
}

let activeModal: HTMLElement | null = null

export function closeAvatarPackModal(): void {
  if (activeModal) {
    activeModal.remove()
    activeModal = null
  }
}

function openConfirmModal(pack: PreparedAvatarPack, onConfirm: () => Promise<void>): void {
  closeAvatarPackModal()

  const close = () => {
    window.removeEventListener('keydown', onKey, true)
    closeAvatarPackModal()
  }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
    }
  }
  window.addEventListener('keydown', onKey, true)

  const confirmBtn = el('button', {
    type: 'button',
    className: 'btn-primary',
    data: { key: 'avatar-pack:confirm' },
    onclick: async () => {
      confirmBtn.disabled = true
      confirmBtn.textContent = t('looks.pack.importing')
      try {
        await onConfirm()
      } finally {
        close()
      }
    },
  }, pack.replacingExisting ? t('looks.pack.replace_import') : t('looks.pack.confirm_import'))

  const cancelBtn = el('button', {
    type: 'button',
    className: 'btn-secondary',
    data: { key: 'avatar-pack:cancel' },
    onclick: close,
  }, t('looks.pack.cancel'))

  const metaBits = [
    t('looks.pack.count', { count:pack.items.length }),
    pack.version ? t('looks.pack.version', { version:pack.version }) : '',
    pack.author ? t('looks.pack.author', { author:pack.author }) : '',
    pack.license ? t('looks.pack.license', { value:pack.license }) : '',
  ].filter(Boolean)

  const previewStrip = el('div', { className: 'avpack-modal__thumbs' },
    pack.items.slice(0, 8).map((item) =>
      el('img', {
        className: 'avpack-modal__thumb',
        src: item.image,
        alt: item.label,
        title: item.label,
        draggable: false,
      }),
    ),
    pack.items.length > 8 ? el('span', { className: 'avpack-modal__more' }, `+${pack.items.length - 8}`) : null,
  )

  const dialog = el('div', {
    className: 'avpack-modal',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': t('looks.pack.modal_label'),
    data: { key: 'avatar-pack:modal' },
  },
  el('div', { className: 'avpack-modal__head' },
    el('h3', { className: 'avpack-modal__title' }, pack.replacingExisting ? t('looks.pack.replace_title') : t('looks.pack.import_title')),
    iconButton('close', t('looks.pack.close'), close, 'desk-icon avpack-modal__close')),
  el('div', { className: 'avpack-modal__body' },
    el('div', { className: 'avpack-modal__packname' },
      el('strong', {}, pack.name),
      el('span', { className: 'desk-looks__badge' }, t('looks.pack.badge'))),
    el('p', { className: 'avpack-modal__meta' }, metaBits.join(' · ')),
    previewStrip,
    pack.replacingExisting
      ? el('p', { className: 'avpack-modal__warn' }, t('looks.pack.replace_warning', { name:pack.name }))
      : null,
    el('div', { className: 'avpack-modal__notice' },
      el('div', { className: 'avpack-modal__notice-head' }, t('looks.pack.license_title')),
      el('p', {}, pack.notice || t('looks.pack.notice_default'))),
    el('p', { className: 'avpack-modal__hint' }, t('looks.pack.hint'))),
  el('div', { className: 'avpack-modal__foot' }, cancelBtn, confirmBtn))

  const backdrop = el('div', {
    className: 'avpack-backdrop',
    data: { key: 'avatar-pack:backdrop' },
    onclick: (event: MouseEvent) => { if (event.target === backdrop) close() },
  }, dialog)

  document.body.append(backdrop)
  activeModal = backdrop
  confirmBtn.focus()
}

export async function handleAvatarPackFile(file: File, opts: ImportAvatarPackOptions): Promise<void> {
  if (file.size > AVATAR_PACK_MAX_FILE_BYTES) {
    opts.say(t('looks.pack.file_too_big', { mb:(file.size / (1024 * 1024)).toFixed(1) }), { duration: 4800 })
    return
  }
  let text = ''
  try {
    text = await file.text()
  } catch {
    opts.say(t('looks.pack.read_failed'), { duration: 4500 })
    return
  }
  const prep = await prepareAvatarPackForConfirm(text, file.size)
  if (!prep.ok) {
    opts.say(prep.error, { duration: 5000 })
    return
  }
  openConfirmModal(prep.pack, async () => {
    const saved = await commitAvatarPack(prep.pack)
    if (!saved.ok) {
      opts.say(saved.error, { duration: 4800 })
      return
    }
    opts.say(
      saved.replaced
        ? t('looks.pack.updated', { name:saved.pack.name, count:saved.pack.items.length })
        : t('looks.pack.imported', { name:saved.pack.name, count:saved.pack.items.length }),
      { duration: 4000 },
    )
    opts.onImported?.(saved.pack.name, saved.pack.items.length, saved.replaced)
  })
}

export function createAvatarPackFileInput(opts: ImportAvatarPackOptions): HTMLInputElement {
  const input = el('input', {
    type: 'file',
    accept: '.pivoom-avatars.json,.json,application/json',
    hidden: true,
    'aria-label': t('looks.pack.choose_file'),
    data: { key: 'avatar-pack:file-input' },
    onchange: async () => {
      const file = input.files?.[0]
      input.value = ''
      if (!file) return
      await handleAvatarPackFile(file, opts)
    },
  })
  return input
}
