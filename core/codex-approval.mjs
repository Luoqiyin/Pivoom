import { approvalLabel } from './projection.mjs'

const options = [{kind:'allow_once',optionId:'accept'},{kind:'reject_once',optionId:'decline'}]
const common = ['threadId','turnId','itemId','startedAtMs','reason','environmentId']
const commands = ['kind','approvalId','command','cwd','commandActions','networkApprovalContext',
  'additionalPermissions','proposedExecpolicyAmendment','proposedNetworkPolicyAmendments','availableDecisions']

function requireScope(condition) {
  if (!condition) throw Error('incomplete_approval')
}

function fields(value, allowed) {
  requireScope(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key=>allowed.includes(key)))
}

function label(value) {
  // Keep original paths and commands for the grant. JSON.stringify escapes
  // their display copies once, then we check the complete title below.
  requireScope(approvalLabel(value) !== null)
  return value
}

// Build a grant from exactly the fields described to the operator. Never
// return a platform-supplied profile wholesale after approval.
function profile(value, describe, locate) {
  fields(value,['network','fileSystem'])
  const grant = {}
  const actions = new Set()
  if (value.network != null) {
    fields(value.network,['enabled'])
    requireScope([true,false,null].includes(value.network.enabled))
    if (value.network.enabled) {
      describe('联网（未限定主机）')
      grant.network = {enabled:true}
      actions.add('network')
    }
  }
  const fs = value.fileSystem
  if (fs != null) {
    fields(fs,['read','write','entries','globScanMaxDepth'])
    const paths = {}
    for (const kind of ['read','write']) {
      if (fs[kind] == null) continue
      requireScope(Array.isArray(fs[kind]))
      if (!fs[kind].length) continue
      actions.add(kind)
      paths[kind] = fs[kind].map(path=>locate(kind==='write'?'写入':'读取',path))
    }
    if (fs.entries != null) {
      requireScope(Array.isArray(fs.entries))
      if (fs.entries.length) paths.entries = fs.entries.map(entry=>{
        fields(entry,['access','path'])
        const {access,path} = entry
        requireScope(['read','write','deny'].includes(access))
        fields(path,['type','path'])
        // No guessed expansion of special roots or patterns.
        requireScope(path.type === 'path')
        actions.add(access)
        locate(({read:'读取',write:'写入',deny:'排除'})[access],path.path)
        return {access,path:{type:'path',path:path.path}}
      })
    }
    if (fs.globScanMaxDepth != null) {
      requireScope(Number.isSafeInteger(fs.globScanMaxDepth) && fs.globScanMaxDepth>=0)
      describe('扫描深度 '+fs.globScanMaxDepth)
      paths.globScanMaxDepth = fs.globScanMaxDepth
    }
    if (Object.keys(paths).length) grant.fileSystem = paths
  }
  return { grant, actions }
}

export function approval(method, p, changes) {
  const parts = []
  const locations = []
  const describe = text=>parts.push(text)
  const locate = (operation,path)=>{
    locations.push({path:label(path)})
    describe(operation+' '+JSON.stringify(path))
    return path
  }
  let kind, permissions
  if (method === 'item/permissions/requestApproval') {
    fields(p,[...common,'cwd','permissions'])
    describe('本轮授权')
    const {grant,actions} = profile(p.permissions,describe,locate)
    requireScope(actions.size && !(actions.size===1 && actions.has('deny')))
    permissions = grant
    kind = actions.size===1 ? [...actions][0] : 'permissions'
  } else if (method === 'item/commandExecution/requestApproval') {
    fields(p,[...common,...commands])
    requireScope(p.kind == null || ['command','humanCommand','writeStdin'].includes(p.kind))
    kind = 'execute'
    describe((p.kind==='writeStdin'?'写入标准输入 ':'执行 ')+JSON.stringify(label(p.command)))
    const context = p.networkApprovalContext
    if (context != null) {
      fields(context,['host','protocol'])
      requireScope(['http','https','socks5Tcp','socks5Udp'].includes(context.protocol))
      requireScope(!/[\s/@?#\\]/u.test(label(context.host)))
      describe('联网 '+context.protocol+'://'+context.host)
    }
    if (p.additionalPermissions != null) profile(p.additionalPermissions,describe,locate)
  } else if (method === 'item/fileChange/requestApproval') {
    fields(p,[...common,'grantRoot'])
    requireScope(Array.isArray(changes) && changes.length)
    kind = 'edit'
    for (const file of changes) {
      fields(file.kind,['type','move_path'])
      const action = ({add:'新建',delete:'删除',update:'修改'})[file.kind.type]
      requireScope(typeof action === 'string')
      locate(action,file.path)
      if (file.kind.type === 'delete') kind = 'file_change'
      if (file.kind.move_path != null) {
        locate('移动到',file.kind.move_path)
        kind = 'file_change'
      }
    }
    if (p.grantRoot != null) {
      locate('本会话写入根目录',p.grantRoot)
      kind = 'file_change'
    }
  } else throw Error('unsupported_approval')
  if (p.cwd != null) describe('工作目录 '+JSON.stringify(label(p.cwd)))
  if (p.environmentId != null) describe('执行环境 '+JSON.stringify(label(p.environmentId)))
  if (p.reason) describe('平台说明 '+JSON.stringify(label(p.reason)))
  const title = label(parts.join(' · '))
  if (locations.length) label(locations.map(l=>l.path).join(', '))
  const choices = options.filter(o=>p.availableDecisions == null ||
    (Array.isArray(p.availableDecisions) && p.availableDecisions.includes(o.optionId)))
  requireScope(choices.some(o=>o.optionId==='accept'))
  return { request:{toolCall:{toolCallId:label(p.itemId),kind,title,locations},options:choices}, permissions }
}
