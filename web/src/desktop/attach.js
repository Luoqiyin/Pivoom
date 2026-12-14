// Attachment staging (the files lie with the core; here only what is needed to show them), paste/drop handling,
// sent message rendering, and image lightbox preview.
import { el } from './dom.js'
import { fileRoute, formatFileSize, quoteFilePath } from './nav-state.js'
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

  // What members cannot be given goes into the input as a path: a member allowed to read it can open it there.
  function asPaths(files, why) {
    const paths = files.map(pathOf).filter(Boolean)
    if (paths.length) insertText(paths.join(' '))
    const left = files.length - paths.length
    say([paths.length ? `${why}，已把文件路径填进输入框，成员可以按路径去看` : '', left ? `${paths.length ? `另有 ${left} 个` : why + '，'}没有加上` : ''].filter(Boolean).join('。'), { duration: 5000 })
  }

  async function addFiles(files, spaceId = getSpace()) {
    if (!files?.length || isClosed() || !has('addAttachment')) return
    const limits = getLimits()
    const given = [...files].map((file) => (file.name ? file : new File([file], isImageType(file.type) ? '粘贴的图片.' + file.type.slice(6).replace('jpeg', 'jpg') : '未命名.txt', { type: file.type })))
    const routes = given.map((file) => fileRoute(file, limits))
    const aside = given.filter((_file, i) => routes[i] === 'path')
    if (aside.length) asPaths(aside, '这类文件没法直接传给成员')
    let going = given.filter((_file, i) => routes[i] !== 'path')
    const room = (limits?.max_files ?? Infinity) - listFor(spaceId).length
    if (going.length > room) {
      going = going.slice(0, Math.max(0, room))
      say(`一条消息最多带 ${limits.max_files} 个文件，多的没有加上`, { duration: 4000 })
    }
    for (const given of going) {
      let file = given
      if (fileRoute(file, limits) === 'redraw') {
        try { file = await redraw(file) } catch { asPaths([given], '这张图片没法直接传给成员'); continue }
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
          say(res?.error ? errorText(res.error) : '附件没有加上，请稍后再试。')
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
        say('读取文件失败，请再试一次。')
      }
    }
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
      asPaths(files, '这一版还不能直接发图片或文件')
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
    recall,
    images: (spaceId) => listFor(spaceId).some((item) => isImageType(item.media_type)),
    renderBar,
    handlePaste,
    bindDrop,
    renderMessageAttachments,
  }
}
