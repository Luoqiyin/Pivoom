// Attachment staging (the files lie with the core; here only what is needed to show them), paste/drop handling,
// sent message rendering, and image lightbox preview.
import { el } from './dom.ts'
import { fileRoute, formatFileSize, quoteFilePath } from './nav-state.ts'
import { errorText } from './view.js'
import { t } from '../i18n/index.ts'

// A kind the core takes, whatever its size.
const takes = (file, limits) => Object.hasOwn(limits?.types ?? {}, String(file.name).split('.').pop().toLowerCase())
const isImageType = (type) => String(type || '').toLowerCase().startsWith('image/')

function toBlob(bytes, mediaType) {
  if (bytes instanceof Blob) return bytes
  if (bytes instanceof Uint8Array) return new Blob([bytes], { type: mediaType || 'application/octet-stream' })
  if (bytes instanceof ArrayBuffer) return new Blob([new Uint8Array(bytes)], { type: mediaType || 'application/octet-stream' })
  if (Array.isArray(bytes)) return new Blob([new Uint8Array(bytes)], { type: mediaType || 'application/octet-stream' })
  if (typeof bytes === 'string') {
    const clean = bytes.includes(',') ? bytes.slice(bytes.indexOf(',') + 1) : bytes
    const bin = atob(clean)
    const arr = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i)
    return new Blob([arr], { type: mediaType || 'application/octet-stream' })
  }
  return new Blob([], { type: mediaType || 'application/octet-stream' })
}

// A picture the core does not take, by kind or size, once more as a plain and not too large one.
const WIDEST = 2560
async function redraw(file) {
  const picture = await createImageBitmap(file)
  const scale = Math.min(1, WIDEST / Math.max(picture.width, picture.height))
  const canvas = el('canvas', { width: Math.round(picture.width * scale), height: Math.round(picture.height * scale) })
  const pen = canvas.getContext('2d')
  pen.fillStyle = '#fff'
  pen.fillRect(0, 0, canvas.width, canvas.height)
  pen.drawImage(picture, 0, 0, canvas.width, canvas.height)
  picture.close()
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9))
  return new File([blob], file.name.replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg' })
}

let lightboxEl = null
let lightboxOpener = null

export function closeLightbox() {
  if (!lightboxEl) return false
  lightboxEl.remove()
  lightboxEl = null
  if (lightboxOpener?.isConnected) lightboxOpener.focus({ preventScroll: true })
  lightboxOpener = null
  return true
}

/** @param {{ url: string, name?: string, opener?: HTMLElement | null }} picture */
export function openLightbox({ url, name, opener = null }) {
  closeLightbox()
  lightboxOpener = opener
  const closeBtn = el('button', { type: 'button', className: 'btn-secondary desk-lightbox__close', onclick: () => closeLightbox() }, t('chat.attach.close'))
  lightboxEl = el('div', {
    className: 'desk-lightbox',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': name || t('chat.attach.view_image'),
    onclick: (event) => { if (event.target === lightboxEl) closeLightbox() },
  },
    el('div', { className: 'desk-lightbox__box' },
      el('div', { className: 'desk-lightbox__head' },
        el('span', { className: 'desk-lightbox__name' }, name || t('chat.attach.image')),
        closeBtn),
      el('img', { className: 'desk-lightbox__img', src: url, alt: name || t('chat.attach.preview') })))
  document.body.append(lightboxEl)
  closeBtn.focus({ preventScroll: true })
}

/**
 * @param {{ core: import('../../../shared/index.mts').DesktopCore, has: (name: string) => boolean, say: (text: string, options?: { duration?: number }) => void,
 *   onChange: () => void, onStreamRedraw: () => void, getSpace: () => string, isClosed: () => boolean,
 *   insertText: (text: string) => void, setDragHint: (text: string) => void, getLimits?: () => import('../../../shared/index.mts').AttachmentLimits | null | undefined }} options
 */
export function createAttachments({ core, has, say, onChange, onStreamRedraw, getSpace, isClosed, insertText, setDragHint, getLimits = () => null }) {
  // Files above the input, per space.
  const pending = new Map()
  // Cache of loaded attachment object URLs by attachment_id so renderStream redraws never flicker.
  const loaded = new Map()
  let seq = 0

  const listFor = (spaceId) => pending.get(spaceId) || []

  const fileInput = el('input', { type: 'file', multiple: true, className: 'hidden', tabindex: -1, 'aria-hidden': 'true' })
  document.body.append(fileInput)
  fileInput.addEventListener('change', () => {
    const files = [...(fileInput.files || [])]
    fileInput.value = ''
    if (files.length) addFiles(files, getSpace())
  })

  const pathOf = (file) => { try { return quoteFilePath(window.desktop?.pathOf?.(file)) } catch { return '' } }

  // What the core does not take goes into the input as a path: a member allowed to read it can open it there.
  function asPaths(files, reason) {
    const paths = files.map(pathOf).filter(Boolean)
    if (paths.length) insertText(paths.join(' '))
    const left = files.length - paths.length
    if (!paths.length) say(t('chat.attach.path.none', { reason }), { duration:5000 })
    else say(t(left ? 'chat.attach.path.added_extra' : 'chat.attach.path.added', { reason, count:left }), { duration:5000 })
  }

  async function addFiles(files, spaceId = getSpace()) {
    if (!files?.length || isClosed() || !has('addAttachment')) return
    const limits = getLimits()
    const given = [...files].map((file) => (file.name ? file : new File([file], isImageType(file.type) ? t('chat.attach.pasted_image') + file.type.slice(6).replace('jpeg', 'jpg') : t('chat.attach.untitled'), { type: file.type })))
    const routes = given.map((file) => fileRoute(file, limits))
    /** @type {{ file: File, why: 'type' | 'empty' | 'size' | 'image' | 'broken' | 'total' }[]} */
    const aside = given.filter((_file, i) => routes[i] === 'path').map((file) => ({ file, why: !file.size ? 'empty' : takes(file, limits) ? 'size' : 'type' }))
    let going = given.filter((_file, i) => routes[i] !== 'path')
    const room = (limits?.max_files ?? Infinity) - listFor(spaceId).length
    if (going.length > room) {
      going = going.slice(0, Math.max(0, room))
      say(t('chat.attach.too_many', { count:limits.max_files }), { duration: 4000 })
    }
    for (const given of going) {
      let file = given
      if (fileRoute(file, limits) === 'redraw') {
        try { file = await redraw(file) } catch { aside.push({ file: given, why: 'image' }); continue }
      }
      const localId = `att_local_${++seq}`
      const media_type = file.type || 'application/octet-stream'
      const previewUrl = isImageType(media_type) ? URL.createObjectURL(file) : ''
      const entry = {
        localId,
        name: file.name,
        media_type,
        size: file.size || 0,
        previewUrl,
        uploading: true,
        attachment: null,
      }
      pending.set(spaceId, [...listFor(spaceId), entry])
      onChange()
      try {
        const total = listFor(spaceId).reduce((sum, item) => sum + item.size, 0)
        const hand = async (what) => core.addAttachment({ space_id: spaceId, name: what.name, media_type: what.type, bytes: new Uint8Array(await what.arrayBuffer()) })
        let res = total > (limits?.message_bytes ?? Infinity) ? { ok: false, error: 'too_large' } : await hand(file)
        // Some cameras add data of their own after a picture.
        if (res?.error === 'invalid_attachment' && isImageType(media_type)) res = await redraw(file).then(hand, () => res)
        if (!res?.ok || !res.data?.attachment) {
          remove(spaceId, localId)
          const why = { too_large: 'total', invalid_attachment: isImageType(media_type) ? 'image' : 'broken' }[res?.error]
          if (why) aside.push({ file: given, why })
          else say(res?.error ? errorText(res.error) : t('chat.attach.not_added'))
          continue
        }
        // Taken away again while it was being read.
        if (!listFor(spaceId).includes(entry)) { discard(spaceId, res.data.attachment); continue }
        entry.attachment = res.data.attachment
        entry.uploading = false
        // The message shows the same picture at once, without asking the core for it.
        if (previewUrl) loaded.set(entry.attachment.attachment_id, { url: previewUrl, loading: false, failed: false })
        onChange()
      } catch {
        remove(spaceId, localId)
        say(t('chat.attach.read_failed'))
      }
    }
    if (!aside.length) return
    const sizes = { size: formatFileSize(limits?.file_bytes), total: formatFileSize(limits?.message_bytes) }
    const reasons = [...new Set(aside.map((entry) => entry.why))].map((why) => t('chat.attach.path.' + why, {
      name: aside.filter((entry) => entry.why === why).map((entry) => entry.file.name).join(t('view.left.join')), size: sizes[why] || '' }))
    asPaths(aside.map((entry) => entry.file), reasons.join(t('chat.attach.path.join')))
  }

  // Nobody needs it any more. Should this fail, the core keeps it a while; nothing else depends on it.
  const discard = (spaceId, { attachment_id }) => { if (has('discardAttachment')) core.discardAttachment({ space_id: spaceId, attachment_id }) }

  function remove(spaceId, localId) {
    const items = listFor(spaceId)
    const target = items.find((item) => item.localId === localId)
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
    if (target?.attachment) {
      loaded.delete(target.attachment.attachment_id)
      discard(spaceId, target.attachment)
    }
    const next = items.filter((item) => item.localId !== localId)
    if (next.length) pending.set(spaceId, next)
    else pending.delete(spaceId)
    onChange()
  }

  function consume(spaceId) {
    const ready = listFor(spaceId).filter((item) => item.attachment).map((item) => item.attachment)
    pending.delete(spaceId)
    return { attachment_ids: ready.map((item) => item.attachment_id), attachments: ready }
  }

  // Files of a message that was taken back stand above the input again.
  function restore(spaceId, list) {
    const known = new Set(listFor(spaceId).map((item) => item.attachment?.attachment_id))
    list = (list || []).filter((attachment) => !known.has(attachment.attachment_id))
    if (!list.length) return
    const back = list.map((attachment) => ({ localId: `att_local_${++seq}`, name: attachment.name, media_type: attachment.media_type, size: attachment.size, previewUrl: loaded.get(attachment.attachment_id)?.url || '', uploading: false, attachment }))
    pending.set(spaceId, [...back, ...listFor(spaceId)])
    onChange()
  }

  // Like the words of a draft, files not sent yet are still there after a restart. sending names those that wait in
  // the outbox.
  const recalled = new Set()
  async function recall(spaceId, sending) {
    if (recalled.has(spaceId) || !has('stagedAttachments')) return
    recalled.add(spaceId)
    const res = await core.stagedAttachments({ space_id: spaceId })
    if (!res?.ok) { recalled.delete(spaceId); return }
    if (listFor(spaceId).some((item) => item.uploading)) return
    const waiting = sending()
    const list = res.data.attachments.filter((entry) => !waiting.has(entry.attachment_id)).slice(-8)
    restore(spaceId, list)
    for (const entry of list) if (isImageType(entry.media_type)) preview(spaceId, entry)
  }

  async function preview(spaceId, attachment) {
    const item = listFor(spaceId).find((entry) => entry.attachment?.attachment_id === attachment.attachment_id)
    if (!item || item.previewUrl) return
    const res = await core.readAttachment({ space_id: spaceId, attachment_id: attachment.attachment_id })
    if (!res?.ok || item.previewUrl) return
    item.previewUrl = URL.createObjectURL(toBlob(res.data.bytes, attachment.media_type))
    loaded.set(attachment.attachment_id, { url: item.previewUrl, loading: false, failed: false })
    onChange()
  }

  function renderBar(container, spaceId) {
    const items = listFor(spaceId)
    container.classList.toggle('hidden', !items.length)
    if (!items.length) { container.replaceChildren(); return }
    container.replaceChildren(...items.map((item) => {
      const dropBtn = el('button', {
        type: 'button',
        className: 'desk-att-chip__del',
        title: t('chat.attach.remove', { name:item.name }),
        'aria-label': t('chat.attach.remove', { name:item.name }),
        onclick: () => remove(spaceId, item.localId),
      }, '×')
      if (item.previewUrl) {
        return el('div', { className: 'desk-att-chip desk-att-chip--img' + (item.uploading ? ' is-uploading' : ''), title: item.name },
          el('img', { className: 'desk-att-chip__thumb', src: item.previewUrl, alt: item.name }),
          item.uploading ? el('span', { className: 'desk-att-chip__busy' }, '…') : null,
          dropBtn)
      }
      return el('div', { className: 'desk-att-chip desk-att-chip--file' + (item.uploading ? ' is-uploading' : ''), title: item.name },
        el('span', { className: 'desk-att-chip__icon', 'aria-hidden': 'true' }, '📎'),
        el('span', { className: 'desk-att-chip__info' },
          el('span', { className: 'desk-att-chip__name' }, item.name),
          el('span', { className: 'desk-att-chip__size' }, item.uploading ? t('chat.attach.preparing') : formatFileSize(item.size))),
        dropBtn)
    }))
  }

  function handlePaste(event) {
    if (isClosed()) return
    const dt = event.clipboardData
    if (!dt) return
    const files = []
    if (dt.items) {
      for (const item of dt.items) {
        if (item.kind === 'file') {
          const file = item.getAsFile()
          if (file) files.push(file)
        }
      }
    } else if (dt.files?.length) {
      files.push(...dt.files)
    }
    if (!files.length) return
    // Tables and documents bring a picture of themselves along; what is meant is their text.
    if (dt.getData('text/plain')) return
    event.preventDefault()
    if (has('addAttachment')) addFiles(files, getSpace())
    else say(t('chat.attach.screenshot_legacy'), { duration: 4000 })
  }

  function bindDrop(stageEl, composerBoxEl) {
    let depth = 0
    const hasFiles = (event) => Array.from(event.dataTransfer?.types || []).includes('Files')
    const clearHover = () => {
      depth = 0
      composerBoxEl.classList.remove('is-dragover')
      setDragHint('')
    }
    stageEl.addEventListener('dragenter', (event) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      depth += 1
      if (isClosed()) return
      composerBoxEl.classList.add('is-dragover')
      setDragHint(has('addAttachment')
        ? t('chat.attach.drop_ready')
        : t('chat.attach.drop_paths'))
    })
    stageEl.addEventListener('dragover', (event) => {
      if (!hasFiles(event)) return
      event.preventDefault()
    })
    stageEl.addEventListener('dragleave', (event) => {
      if (!hasFiles(event)) return
      depth = Math.max(0, depth - 1)
      if (depth === 0) clearHover()
    })
    stageEl.addEventListener('drop', (event) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      clearHover()
      if (isClosed()) return
      const files = [...(event.dataTransfer?.files || [])]
      if (!files.length) return
      if (has('addAttachment')) {
        addFiles(files, getSpace())
        return
      }
      asPaths(files, t('chat.attach.path.version'))
    })
  }

  function ensureLoaded(spaceId, att) {
    const id = att.attachment_id
    const cached = loaded.get(id)
    if (cached) return cached
    if (!has('readAttachment')) return { url: '', loading: false, failed: true }
    const entry = { url: '', media_type: att.media_type, name: att.name, size: att.size, loading: true, failed: false }
    loaded.set(id, entry)
    core.readAttachment({ space_id: spaceId, attachment_id: id }).then((res) => {
      if (res?.ok && res.data?.bytes !== undefined) {
        const blob = toBlob(res.data.bytes, res.data.media_type || att.media_type)
        entry.url = URL.createObjectURL(blob)
        entry.loading = false
      } else {
        entry.loading = false
        entry.failed = true
      }
      onStreamRedraw?.()
    }).catch(() => {
      entry.loading = false
      entry.failed = true
      onStreamRedraw?.()
    })
    return entry
  }

  async function downloadFile(spaceId, att) {
    if (!has('readAttachment')) return
    const cached = loaded.get(att.attachment_id)
    let url = cached?.url
    if (!url) {
      const res = await core.readAttachment({ space_id: spaceId, attachment_id: att.attachment_id })
      if (!res?.ok || res.data?.bytes === undefined) return say(t('chat.attach.open_failed'))
      const blob = toBlob(res.data.bytes, res.data.media_type || att.media_type)
      url = URL.createObjectURL(blob)
      loaded.set(att.attachment_id, { url, media_type: res.data.media_type || att.media_type, name: att.name, size: att.size, loading: false, failed: false })
    }
    const a = el('a', { href: url, download: att.name || 'file' })
    document.body.append(a)
    a.click()
    a.remove()
  }

  function renderMessageAttachments(spaceId, list) {
    if (!Array.isArray(list) || !list.length) return null
    return el('div', { className: 'desk-msg-atts' }, list.map((att) => {
      if (isImageType(att.media_type)) {
        const state = ensureLoaded(spaceId, att)
        if (state.url) {
          return el('button', {
            type: 'button',
            className: 'desk-msg-img',
            title: t('chat.attach.view_named', { name:att.name || t('chat.attach.image') }),
            onclick: (event) => openLightbox({ url: state.url, name: att.name, opener: event.currentTarget }),
          }, el('img', { src: state.url, alt: att.name || t('chat.attach.image') }))
        }
        return el('div', { className: 'desk-msg-img desk-msg-img--placeholder' }, state.failed ? t('chat.attach.unavailable', { name:att.name || t('chat.attach.image') }) : t('chat.attach.loading'))
      }
      return el('button', {
        type: 'button',
        className: 'desk-msg-file',
        title: att.name,
        onclick: () => downloadFile(spaceId, att),
      },
        el('span', { className: 'desk-msg-file__icon', 'aria-hidden': 'true' }, '📎'),
        el('span', { className: 'desk-msg-file__meta' },
          el('span', { className: 'desk-msg-file__name' }, att.name || t('chat.attach.file')),
          el('span', { className: 'desk-msg-file__size' }, formatFileSize(att.size))))
    }))
  }

  return {
    count: (spaceId) => listFor(spaceId).length,
    uploading: (spaceId) => listFor(spaceId).some((item) => item.uploading),
    hasReady: (spaceId) => {
      const items = listFor(spaceId)
      return items.length > 0 && items.every((item) => !item.uploading && item.attachment)
    },
    pickFiles: () => fileInput.click(),
    addFiles,
    remove,
    consume,
    restore,
    recall,
    images: (spaceId) => listFor(spaceId).some((item) => isImageType(item.media_type)),
    renderBar,
    handlePaste,
    bindDrop,
    renderMessageAttachments,
    /** Snapshot of each attachment's current load state so message-row caching invalidates when images load or fail. */
    attachmentStates: (list) => (list || []).map((att) => {
      const st = loaded.get(att.attachment_id)
      return `${att.attachment_id}:${att.name || ''}:${att.size || 0}:${st?.url || ''}:${st?.failed ? 1 : 0}:${st?.loading ? 1 : 0}`
    }),
  }
}
