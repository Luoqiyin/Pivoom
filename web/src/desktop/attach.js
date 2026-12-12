// Attachment staging (in memory only, never persisted to localStorage), paste/drop handling,
// sent message rendering, and image lightbox preview.
import { el } from './dom.js'
import { formatFileSize, quoteFilePath } from './nav-state.js'
import { errorText } from './view.js'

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

export function openLightbox({ url, name, opener = null }) {
  closeLightbox()
  lightboxOpener = opener
  const closeBtn = el('button', { type: 'button', className: 'btn-secondary desk-lightbox__close', onclick: () => closeLightbox() }, '关闭')
  lightboxEl = el('div', {
    className: 'desk-lightbox',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': name || '查看大图',
    onclick: (event) => { if (event.target === lightboxEl) closeLightbox() },
  },
    el('div', { className: 'desk-lightbox__box' },
      el('div', { className: 'desk-lightbox__head' },
        el('span', { className: 'desk-lightbox__name' }, name || '图片'),
        closeBtn),
      el('img', { className: 'desk-lightbox__img', src: url, alt: name || '图片预览' })))
  document.body.append(lightboxEl)
  closeBtn.focus({ preventScroll: true })
}

export function createAttachments({ core, has, say, onChange, onStreamRedraw, getSpace, isClosed, insertText, setDragHint }) {
  // Pending per-space attachments stay in memory only; never serialized into localStorage.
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

  async function addFiles(files, spaceId = getSpace()) {
    if (!files?.length || isClosed() || !has('addAttachment')) return
    for (const file of files) {
      const localId = `att_local_${++seq}`
      const media_type = file.type || 'application/octet-stream'
      const previewUrl = isImageType(media_type) ? URL.createObjectURL(file) : ''
      const entry = {
        localId,
        name: file.name || (isImageType(media_type) ? '粘贴的图片.png' : '未命名文件'),
        media_type,
        size: file.size || 0,
        previewUrl,
        uploading: true,
        attachment: null,
      }
      pending.set(spaceId, [...listFor(spaceId), entry])
      onChange()
      try {
        const bytes = new Uint8Array(await file.arrayBuffer())
        const res = await core.addAttachment({ space_id: spaceId, name: entry.name, media_type: entry.media_type, bytes })
        if (!res?.ok || !res.data?.attachment) {
          remove(spaceId, localId)
          say(res?.error ? errorText(res.error) : '附件没有加上，请稍后再试。')
          continue
        }
        // Taken away again while it was being read.
        if (!listFor(spaceId).includes(entry)) continue
        entry.attachment = res.data.attachment
        entry.uploading = false
        // The message shows the same picture at once, without asking the core for it.
        if (previewUrl) loaded.set(entry.attachment.attachment_id, { url: previewUrl, loading: false, failed: false })
        onChange()
      } catch {
        remove(spaceId, localId)
        say('读取文件失败，请再试一次。')
      }
    }
  }

  function remove(spaceId, localId) {
    const items = listFor(spaceId)
    const target = items.find((item) => item.localId === localId)
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl)
    if (target?.attachment) loaded.delete(target.attachment.attachment_id)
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
    if (!list?.length) return
    const back = list.map((attachment) => ({ localId: `att_local_${++seq}`, name: attachment.name, media_type: attachment.media_type, size: attachment.size, previewUrl: loaded.get(attachment.attachment_id)?.url || '', uploading: false, attachment }))
    pending.set(spaceId, [...back, ...listFor(spaceId)])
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
        title: `去掉 ${item.name}`,
        'aria-label': `去掉 ${item.name}`,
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
          el('span', { className: 'desk-att-chip__size' }, item.uploading ? '准备中…' : formatFileSize(item.size))),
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
    else say('这一版还不能直接发截图，可以先存成图片再把路径贴进来', { duration: 4000 })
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
        ? '松手即可添加到输入框'
        : '这一版还不能直接发图片或文件，松手后会把文件路径填进输入框')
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
      const pathOf = window.desktop?.pathOf
      if (typeof pathOf === 'function') {
        const paths = files.map((file) => {
          try { return quoteFilePath(pathOf(file)) } catch { return '' }
        }).filter(Boolean)
        if (paths.length) {
          insertText(paths.join(' '))
          say('已把文件路径填进输入框（这一版暂不支持直接发附件）', { duration: 4000 })
          return
        }
      }
      say('这一版还不能直接发图片或文件，可以把路径贴进来让成员看', { duration: 4000 })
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
      if (!res?.ok || res.data?.bytes === undefined) return say('暂时打不开这个文件')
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
            title: `查看大图：${att.name || '图片'}`,
            onclick: (event) => openLightbox({ url: state.url, name: att.name, opener: event.currentTarget }),
          }, el('img', { src: state.url, alt: att.name || '图片' }))
        }
        return el('div', { className: 'desk-msg-img desk-msg-img--placeholder' }, state.failed ? `图片暂无法显示（${att.name || '图片'}）` : '正在加载图片…')
      }
      return el('button', {
        type: 'button',
        className: 'desk-msg-file',
        title: att.name,
        onclick: () => downloadFile(spaceId, att),
      },
        el('span', { className: 'desk-msg-file__icon', 'aria-hidden': 'true' }, '📎'),
        el('span', { className: 'desk-msg-file__meta' },
          el('span', { className: 'desk-msg-file__name' }, att.name || '文件'),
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
    renderBar,
    handlePaste,
    bindDrop,
    renderMessageAttachments,
  }
}
