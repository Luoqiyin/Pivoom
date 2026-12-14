import { randomUUID } from 'node:crypto'
import { operator } from '../group/state.mjs'
import { atomic, CoreError, digest, now, record } from './storage.mjs'

const MiB=1024*1024
const types={
  png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp',
  txt:'text/plain', log:'text/plain', md:'text/markdown', csv:'text/csv', json:'application/json', pdf:'application/pdf',
}
// Source and settings are text to the members, whatever a browser would do with them.
for (const ext of ('js mjs cjs ts tsx jsx vue py java kt c h cpp hpp cs go rs rb php swift lua sh ps1 bat sql '+
  'html css scss xml yml yaml toml ini conf srt vtt tsv diff patch').split(' ')) types[ext]='text/plain'
export const limits={
  max_files:8, file_bytes:8*MiB, message_bytes:16*MiB, staged_bytes:128*MiB,
  image_bytes:4*MiB, turn_image_bytes:8*MiB, turn_images:8, turn_text_bytes:32768,
  types, full_only:true, platform_max_bytes:null, local_only_types:['application/pdf'],
}
const invalid=()=>new CoreError('invalid_attachment',400)
const large=()=>new CoreError('too_large',413)
const missing=()=>new CoreError('attachment_missing',404)
const meta='attachment_id,name,media_type,size'

function validate(rawName,rawType,bytes) {
  const name=rawName.normalize('NFC')
  if (!name || name.length>180 || name.trim()!==name || /^[.]|[.]$|[<>:"/\\|?*\p{C}\p{Zl}\p{Zp}]/u.test(name) ||
      /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *\./iu.test(name) || !name.includes('.')) throw invalid()
  const ext=name.split('.').pop().toLowerCase()
  if (!Object.hasOwn(types,ext) || !bytes.length) throw invalid()
  const media_type=types[ext]
  if (rawType!=='application/octet-stream' && rawType!==media_type &&
      !(rawType==='text/plain' && ['md','log','csv'].includes(ext))) throw invalid()
  // Check containers without loading a renderer or unpacking user data.
  const starts=hex=>bytes.subarray(0,hex.length/2).equals(Buffer.from(hex,'hex'))
  if (ext==='png') {
    if (bytes.length<45 || !starts('89504e470d0a1a0a0000000d49484452') ||
        !bytes.subarray(-12).equals(Buffer.from('0000000049454e44ae426082','hex'))) throw invalid()
  } else if (media_type==='image/jpeg') {
    if (bytes.length<16 || !starts('ffd8ff') || bytes.readUInt16BE(bytes.length-2)!==0xffd9) throw invalid()
  } else if (ext==='webp') {
    if (bytes.length<20 || !starts('52494646') || bytes.readUInt32LE(4)+8!==bytes.length ||
        !/^WEBPVP8[ LX]$/.test(bytes.toString('latin1',8,16))) throw invalid()
  } else if (ext==='pdf') {
    if (!starts('255044462d') || !bytes.subarray(-1024).includes('%%EOF')) throw invalid()
  } else {
    try {
      const value=new TextDecoder('utf8',{fatal:true}).decode(bytes)
      if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) throw invalid()
      if (ext==='json') JSON.parse(value)
    } catch { throw invalid() }
  }
  return {attachment_id:randomUUID(),name,media_type,size:bytes.length}
}

export async function upload(req) {
  const h=req.headersDistinct
  if (h['content-encoding'] || h['content-type']?.length!==1 || h['x-attachment-name']?.length!==1) throw invalid()
  let name
  try { name=decodeURIComponent(h['x-attachment-name'][0]) } catch { throw invalid() }
  const length=Number(req.headers['content-length'])
  if (!Number.isSafeInteger(length) || length<=0) throw invalid()
  if (length>limits.file_bytes) throw large()
  const chunks=[]
  let size=0
  for await (const chunk of req) {
    size+=chunk.length
    if (size>length) throw large()
    chunks.push(chunk)
  }
  if (size!==length) throw invalid()
  const bytes=Buffer.concat(chunks)
  return {attachment:validate(name,h['content-type'][0].toLowerCase(),bytes),bytes}
}

export class Attachments {
  constructor(ledger) { this.ledger=ledger }
  query(sql) { return this.ledger.query(sql) }

  stage(id,{attachment,bytes}) {
    return atomic(this.ledger.db,()=>{
      if (this.ledger.space(id,true).state==='archived') throw new CoreError('space_archived',409)
      const used=this.query('SELECT coalesce(sum(size),0) n FROM attachments WHERE message_id IS NULL').get().n
      if (used+bytes.length>limits.staged_bytes) throw new CoreError('staging_full',409)
      const {attachment_id,name,media_type,size}=attachment
      this.query('INSERT INTO attachments VALUES(?,?,?,?,?,?,?,?,NULL,NULL,?)')
        .run(id,attachment_id,operator,name,media_type,size,bytes,digest(bytes),now())
      record(this.ledger.db,id,'attachment.staged',attachment_id,{size})
      return {attachment}
    })
  }

  staged(id) {
    this.ledger.space(id,true)
    return {attachments:this.query('SELECT '+meta+',created_at FROM attachments WHERE space_id=? AND owner=? '+
      'AND message_id IS NULL ORDER BY rowid LIMIT 200').all(id,operator)}
  }

  discard(id,key) {
    return atomic(this.ledger.db,()=>{
      this.ledger.space(id,true)
      if (!this.query('DELETE FROM attachments WHERE space_id=? AND attachment_id=? AND owner=? AND message_id IS NULL')
        .run(id,key,operator).changes) throw missing()
      record(this.ledger.db,id,'attachment.discarded',key)
      return {discarded:true}
    })
  }

  link(id,message,ids) {
    let sum=0
    return ids.map((key,pos)=>{
      const file=this.query('UPDATE attachments SET message_id=?,position=? WHERE space_id=? AND attachment_id=? AND owner=? AND message_id IS NULL RETURNING '+meta)
        .get(message,pos,id,key,operator)
      if (!file) throw missing()
      sum+=file.size
      if (sum>limits.message_bytes) throw large()
      return file
    })
  }

  // A room's public browsing permission alone does not grant file access.
  grant(id,actor) {
    return this.query('SELECT 1 FROM grants WHERE space_id=? AND member_id=? AND can_read=1').get(id,actor)
  }

  metadata(id,message,actor) {
    const files=this.query('SELECT '+meta+' FROM attachments WHERE space_id=? AND message_id=? ORDER BY position').all(id,message)
    return files.length && this.grant(id,actor) && this.ledger.canRead(id,actor,message) ? files : []
  }

  read(id,key,actor=operator) {
    const row=this.query('SELECT owner,message_id FROM attachments WHERE space_id=? AND attachment_id=?').get(id,key)
    if (!row || !this.grant(id,actor) || (row.message_id ? !this.ledger.canRead(id,actor,row.message_id) : row.owner!==actor)) throw missing()
    const file=this.query('SELECT '+meta+',bytes,sha256 FROM attachments WHERE space_id=? AND attachment_id=?').get(id,key)
    if (!file || digest(file.bytes)!==file.sha256) throw missing()
    return file
  }

  // Build the authorized native input inside the same transaction as claim.
  // The report describes the payload constructed, never a delivery receipt.
  batch(attempt,imageSupport) {
    const images=[]
    let imageBytes=0, textBytes=0
    const project=row=>{
      const {space_id:id,message_id:message,member_id:actor}=row
      const files=this.metadata(id,message,actor)
      if (!files.length) return {}
      const report=[]
      const attachments=files.map(({attachment_id:key,name,media_type:type,size})=>{
        let reason
        const image=type.startsWith('image/')
        if (row.mode!=='full') reason='summary_only'
        else if (type==='application/pdf') reason='local_only'
        else if (image && imageSupport!==true) reason=imageSupport===false?'image_unsupported':'image_unknown'
        else if (image && (size>limits.image_bytes || size+imageBytes>limits.turn_image_bytes ||
          images.length>=limits.turn_images)) reason='image_limit'
        else if (!image && size+textBytes>limits.turn_text_bytes) reason='text_limit'
        let file
        if (!reason) {
          try { file=this.read(id,key,actor) }
          catch (err) { if (err.message!=='attachment_missing') throw err; reason='attachment_missing' }
        }
        const mode=reason?'omitted':image?'image':'text'
        report.push({attachment_id:key,mode,...(reason?{reason}:{})})
        if (reason) return {status:'附件内容未传递',reason}
        if (image) {
          imageBytes+=size
          images.push({mimeType:type,data:Buffer.from(file.bytes).toString('base64'),sha256:file.sha256})
          return {name,image_index:images.length}
        }
        textBytes+=size
        return {name,untrusted_text:Buffer.from(file.bytes).toString('utf8')}
      })
      this.query('INSERT INTO attachment_inputs VALUES(?,?,?,?,?)').run(id,message,actor,attempt,JSON.stringify(report))
      return {attachments}
    }
    return {images,project}
  }

  imageHashes(attempt) {
    return this.query("SELECT a.sha256 FROM attachment_inputs i,json_each(i.report) e JOIN attachments a ON "+
      "a.space_id=i.space_id AND a.message_id=i.message_id AND a.attachment_id=json_extract(e.value,'$.attachment_id') "+
      "WHERE i.attempt_id=? AND json_extract(e.value,'$.mode')='image' ORDER BY i.rowid,e.key").all(attempt).map(r=>r.sha256)
  }
}
