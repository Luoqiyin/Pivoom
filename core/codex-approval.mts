import { approvalLabel } from './projection.mjs'

import type { Fields } from './local-rpc.mts'

type FileGrant = {
  read?: string[]
  write?: string[]
  entries?: {access:'read'|'write'|'deny',path:{type:'path',path:string}}[]
  globScanMaxDepth?: number
}
type Grant = { network?: {enabled:true}, fileSystem?:FileGrant }
type Locate = (operation:string,path:unknown)=>string

const options = [{kind:'allow_once',optionId:'accept'},{kind:'reject_once',optionId:'decline'}]
const common = ['threadId','turnId','itemId','startedAtMs','reason','environmentId']
const commands = ['kind','approvalId','command','cwd','commandActions','networkApprovalContext',
  'additionalPermissions','proposedExecpolicyAmendment','proposedNetworkPolicyAmendments','availableDecisions']

function requireScope(condition:unknown): asserts condition {
  if (!condition) throw Error('incomplete_approval')
}

function fields(value:unknown, allowed:string[]): asserts value is Fields {
  requireScope(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key=>allowed.includes(key)))
}

function label(value:unknown):string {
  // Keep original paths and commands for the grant. JSON.stringify escapes
  // their display copies once, then we check the complete title below.
  requireScope(typeof value === 'string' && approvalLabel(value) !== null)
  return value
}

// Build a grant from exactly the fields described to the operator. Never
// return a platform-supplied profile wholesale after approval.
function profile(value:unknown, describe:(text:string)=>void, locate:Locate) {
  fields(value,['network','fileSystem'])
  const grant:Grant = {}
  const actions = new Set<string>()
  if (value.network != null) {
    fields(value.network,['enabled'])
    requireScope(typeof value.network.enabled === 'boolean' || value.network.enabled === null)
    if (value.network.enabled) {
      describe('network_any')
      grant.network = {enabled:true}
      actions.add('network')
    }
  }
  const fs = value.fileSystem
  if (fs != null) {
    fields(fs,['read','write','entries','globScanMaxDepth'])
    const paths:FileGrant = {}
    for (const kind of ['read','write'] as const) {
      if (fs[kind] == null) continue
      requireScope(Array.isArray(fs[kind]))
      if (!fs[kind].length) continue
      actions.add(kind)
      paths[kind] = fs[kind].map((path:unknown)=>locate(kind==='write'?'write':'read',path))
    }
    if (fs.entries != null) {
      requireScope(Array.isArray(fs.entries))
      if (fs.entries.length) paths.entries = fs.entries.map((entry:unknown)=>{
        fields(entry,['access','path'])
        const {access,path} = entry
        requireScope(access==='read'||access==='write'||access==='deny')
        fields(path,['type','path'])
        // No guessed expansion of special roots or patterns.
        requireScope(path.type === 'path')
        actions.add(access)
        const name = locate(({read:'read',write:'write',deny:'deny'})[access],path.path)
        return {access,path:{type:'path',path:name}}
      })
    }
    if (fs.globScanMaxDepth != null) {
      requireScope(typeof fs.globScanMaxDepth==='number' && Number.isSafeInteger(fs.globScanMaxDepth) && fs.globScanMaxDepth>=0)
      describe('scan_depth '+fs.globScanMaxDepth)
      paths.globScanMaxDepth = fs.globScanMaxDepth
    }
    if (Object.keys(paths).length) grant.fileSystem = paths
  }
  return { grant, actions }
}

export function approval(method:string, p:Fields, changes:unknown) {
  const parts:string[] = []
  const locations:{path:string}[] = []
  const describe = (text:string)=>parts.push(text)
  const locate:Locate = (operation,path)=>{
    const name=label(path)
    locations.push({path:name})
    describe(operation+' '+JSON.stringify(path))
    return name
  }
  let kind:string, permissions:Grant | undefined
  if (method === 'item/permissions/requestApproval') {
    fields(p,[...common,'cwd','permissions'])
    describe('grant_turn')
    const {grant,actions} = profile(p.permissions,describe,locate)
    requireScope(actions.size && !(actions.size===1 && actions.has('deny')))
    permissions = grant
    kind = actions.size===1 ? [...actions][0] : 'permissions'
  } else if (method === 'item/commandExecution/requestApproval') {
    fields(p,[...common,...commands])
    requireScope(p.kind == null || typeof p.kind==='string' && ['command','humanCommand','writeStdin'].includes(p.kind))
    kind = 'execute'
    describe((p.kind==='writeStdin'?'write_stdin ':'execute ')+JSON.stringify(label(p.command)))
    const context = p.networkApprovalContext
    if (context != null) {
      fields(context,['host','protocol'])
      requireScope(typeof context.protocol==='string' && ['http','https','socks5Tcp','socks5Udp'].includes(context.protocol))
      requireScope(!/[\s/@?#\\]/u.test(label(context.host)))
      describe('network '+context.protocol+'://'+context.host)
    }
    if (p.additionalPermissions != null) profile(p.additionalPermissions,describe,locate)
  } else if (method === 'item/fileChange/requestApproval') {
    fields(p,[...common,'grantRoot'])
    requireScope(Array.isArray(changes) && changes.length)
    kind = 'edit'
    const files:unknown[]=changes
    for (const file of files) {
      requireScope(file && typeof file==='object' && 'kind' in file && 'path' in file)
      fields(file.kind,['type','move_path'])
      const type=file.kind.type
      requireScope(type==='add' || type==='delete' || type==='update')
      const action = ({add:'create',delete:'delete',update:'update'})[type]
      locate(action,file.path)
      if (file.kind.type === 'delete') kind = 'file_change'
      if (file.kind.move_path != null) {
        locate('move_to',file.kind.move_path)
        kind = 'file_change'
      }
    }
    if (p.grantRoot != null) {
      locate('write_root',p.grantRoot)
      kind = 'file_change'
    }
  } else throw Error('unsupported_approval')
  if (p.cwd != null) describe('cwd '+JSON.stringify(label(p.cwd)))
  if (p.environmentId != null) describe('environment '+JSON.stringify(label(p.environmentId)))
  if (p.reason) describe('platform_reason '+JSON.stringify(label(p.reason)))
  const title = label(parts.join(' · '))
  // Keep argument boundaries, including quotes and embedded separators.
  const title_parts=parts.map(part=>{
    const split=part.indexOf(' ')
    return split<0?{code:part,arg:null}:{code:part.slice(0,split),arg:part.slice(split+1)}
  })
  if (locations.length) label(locations.map(l=>l.path).join(', '))
  const choices = options.filter(o=>p.availableDecisions == null ||
    (Array.isArray(p.availableDecisions) && p.availableDecisions.includes(o.optionId)))
  requireScope(choices.some(o=>o.optionId==='accept'))
  // Turn-wide rights, additional capabilities and combined command/network
  // approvals must never be reduced to a reusable command prefix.
  const simple=kind==='execute'&&p.kind!=='writeStdin'&&p.networkApprovalContext==null&&p.additionalPermissions==null&&p.environmentId==null
  return { request:{toolCall:{toolCallId:label(p.itemId),kind,title,title_parts,locations,
    ...(simple?{command:p.command,cwd:p.cwd}:{}),...(p.environmentId!=null?{rawInput:{environmentId:p.environmentId}}:{})},options:choices}, permissions }
}
