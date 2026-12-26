// Read-only diagnostic for a native Antigravity permission wait.
// It calls only GetAllCascadeTrajectories, GetConversationMetadata and
// GetCascadeTrajectorySteps. It never sends, answers, changes a preset or touches the database.
// The report carries field names/types/enums and lengths; native ids, commands, descriptions,
// signatures and arbitrary strings are masked. The token is never read or written here.
import { writeFileSync } from 'node:fs'

type JsonRecord = Record<string, unknown>
type ProbeRequest = (method: string, payload: JsonRecord) => Promise<{ status: number; body: unknown }>
export interface ApprovalProbeOptions {
  request: ProbeRequest
  reportPath: string
  titleHint?: string
}

function record(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const ENUM = /^[A-Z][A-Z0-9_]{1,100}$/
const ENUM_KEY = /(?:type|status|source|reason|mode|state|scope)$/i
const SAFE_SMALL_VALUE = /^[a-z][a-z0-9_.-]{0,39}$/
const ID_KEY = /(?:^id$|trajectory|cascade|execution|modelapi|conversation|interaction|signature|token|secret)/i
const SAFE_VALUE_KEY = /^(?:action|shellName|name)$/

function shape(value: unknown, key = '', depth = 0): unknown {
  if (depth > 12) return { kind: 'depth_limit' }
  if (value === null) return { kind: 'null' }
  if (typeof value === 'boolean') return { kind: 'boolean', value }
  if (typeof value === 'number') return { kind: 'number', value: Number.isFinite(value) ? value : String(value) }
  if (typeof value === 'string') {
    if (ID_KEY.test(key)) return { kind: 'string', length: value.length, value: '<masked>' }
    if (ENUM.test(value) && ENUM_KEY.test(key)) return { kind: 'string', length: value.length, value }
    if (SAFE_VALUE_KEY.test(key) && SAFE_SMALL_VALUE.test(value)) return { kind: 'string', length: value.length, value }
    return { kind: 'string', length: value.length, value: '<redacted>', ...(/^\d+$/.test(value) ? { numericString: true } : {}) }
  }
  if (Array.isArray(value)) {
    const max = 40
    return {
      kind: 'array', length: value.length,
      items: value.slice(0, max).map(item => shape(item, key, depth + 1)),
      ...(value.length > max ? { omitted: value.length - max } : {}),
    }
  }
  if (record(value)) {
    const fields: Record<string, unknown> = {}
    for (const child of Object.keys(value).slice(0, 160)) fields[child] = shape(value[child], child, depth + 1)
    return { kind: 'object', fieldCount: Object.keys(value).length, fields }
  }
  return { kind: typeof value }
}

type Identity = { trajectoryId: string | null; cascadeId: string | null; stepIndex: number | null }
function identity(step: unknown): Identity {
  const raw = record(step) ? step : null
  const metadata = raw && record(raw.metadata) ? raw.metadata : null
  const source = metadata && record(metadata.sourceTrajectoryStepInfo) ? metadata.sourceTrajectoryStepInfo : null
  return {
    trajectoryId: typeof source?.trajectoryId === 'string' ? source.trajectoryId : null,
    cascadeId: typeof source?.cascadeId === 'string' ? source.cascadeId : null,
    stepIndex: typeof source?.stepIndex === 'number' && Number.isSafeInteger(source.stepIndex) && source.stepIndex >= 0 ? source.stepIndex : null,
  }
}

function diagnosis(nativeId: string, steps: JsonRecord[], summary: JsonRecord | null): JsonRecord {
  const permissionSteps = steps.filter(step => step.status === 'CORTEX_STEP_STATUS_WAITING'
    && record(step.requestedInteraction) && record(step.requestedInteraction.permission))
  const allWaitingSteps = steps.filter(step => step.status === 'CORTEX_STEP_STATUS_WAITING')
  const summaryWaiting = summary && Array.isArray(summary.waitingSteps) ? summary.waitingSteps : []
  const wrapper = summaryWaiting.length === 1 && record(summaryWaiting[0]) ? summaryWaiting[0] : null
  const wrappedStep = wrapper && record(wrapper.step) ? wrapper.step : null
  const first = permissionSteps.length === 1 ? permissionSteps[0]! : null
  const a = identity(first)
  const b = identity(wrappedStep)
  const interaction = first && record(first.requestedInteraction) ? first.requestedInteraction : null
  const permission = interaction && record(interaction.permission) ? interaction.permission : null
  const resource = permission && record(permission.resource) ? permission.resource : null
  const wrapperStepIndex = wrapper && typeof wrapper.stepIndex === 'number' && Number.isSafeInteger(wrapper.stepIndex) && wrapper.stepIndex >= 0
    ? wrapper.stepIndex : null
  let firstFailure = 'none'
  if (permissionSteps.length !== 1) firstFailure = 'permission_waiting_step_count'
  else if (summaryWaiting.length !== 1) firstFailure = 'summary_waiting_count'
  else if (!wrapper || !wrappedStep) firstFailure = 'summary_wrapped_step_missing'
  else if (a.trajectoryId && b.trajectoryId && a.trajectoryId !== b.trajectoryId) firstFailure = 'trajectory_mismatch'
  else if (a.stepIndex !== null && b.stepIndex !== null && a.stepIndex !== b.stepIndex) firstFailure = 'step_index_mismatch'
  else if (a.cascadeId && b.cascadeId && a.cascadeId !== b.cascadeId) firstFailure = 'cascade_mismatch'
  else if ((a.cascadeId && a.cascadeId !== nativeId) || (b.cascadeId && b.cascadeId !== nativeId)) firstFailure = 'cascade_not_target'
  else if (!(a.trajectoryId ?? b.trajectoryId) || (a.stepIndex ?? b.stepIndex ?? wrapperStepIndex) === null) firstFailure = 'identity_missing'
  else if (!resource || typeof resource.action !== 'string' || typeof resource.target !== 'string' || resource.target.trim().length === 0) firstFailure = 'permission_resource_invalid'
  return {
    allWaitingStepsInFetchedRange: allWaitingSteps.length,
    permissionWaitingStepsInFetchedRange: permissionSteps.length,
    summaryWaitingCount: summaryWaiting.length,
    summaryWrapperPresent: !!wrapper,
    summaryWrappedStepPresent: !!wrappedStep,
    identity: {
      stepTrajectoryPresent: !!a.trajectoryId, summaryTrajectoryPresent: !!b.trajectoryId,
      stepTrajectoryEqualsSummary: !!a.trajectoryId && a.trajectoryId === b.trajectoryId,
      stepIndex: a.stepIndex, summaryStepIndex: b.stepIndex, summaryWrapperStepIndex: wrapperStepIndex,
      stepCascadeEqualsTarget: !!a.cascadeId && a.cascadeId === nativeId,
      summaryCascadeEqualsTarget: !!b.cascadeId && b.cascadeId === nativeId,
      stepCascadeEqualsSummary: !!a.cascadeId && a.cascadeId === b.cascadeId,
    },
    firstFailure,
    wouldCoreRecognize: firstFailure === 'none',
  }
}

function textItemsOfUserInput(step: JsonRecord): string[] {
  const userInput = record(step.userInput) ? step.userInput : null
  if (!userInput || !Array.isArray(userInput.items)) return []
  return userInput.items.flatMap(item => record(item) && typeof item.text === 'string' ? [item.text] : [])
}

function sourceStepIndex(step: JsonRecord): number | null {
  const metadata = record(step.metadata) ? step.metadata : null
  const source = metadata && record(metadata.sourceTrajectoryStepInfo) ? metadata.sourceTrajectoryStepInfo : null
  return typeof source?.stepIndex === 'number' && Number.isSafeInteger(source.stepIndex) ? source.stepIndex : null
}

/** Write one sanitized report. Never throws so a diagnostic cannot affect the live link. */
export async function runApprovalShapeProbe(options: ApprovalProbeOptions): Promise<void> {
  const titleHint = options.titleHint?.trim() || 'S0审批观察可丢弃'
  const report: JsonRecord = {
    probe: 'antigravity-approval-shape-read-only-v1', checkedAt: new Date().toISOString(),
    methodsUsed: ['GetAllCascadeTrajectories', 'GetConversationMetadata', 'GetCascadeTrajectorySteps'],
    readOnly: true, tokenIncluded: false,
  }
  try {
    const all = await options.request('GetAllCascadeTrajectories', {})
    report.getAll = { status: all.status, httpOk: all.status >= 200 && all.status < 300 }
    if (all.status < 200 || all.status >= 300 || !record(all.body) || !record(all.body.trajectorySummaries)) {
      ;(report.getAll as JsonRecord).responseShape = shape(all.body)
      writeFileSync(options.reportPath, JSON.stringify(report, null, 2), 'utf8')
      return
    }
    const summaries = all.body.trajectorySummaries
    const entries = Object.entries(summaries).filter((entry): entry is [string, JsonRecord] => record(entry[1]))
    const matches = entries.filter(([, summary]) => record(summary.annotations) && typeof summary.annotations.title === 'string'
      && summary.annotations.title.includes(titleHint))
    const getAll = report.getAll as JsonRecord
    getAll.trajectoryCount = entries.length
    report.titleHint = titleHint
    report.matches = matches.length
    if (matches.length !== 1) {
      getAll.matchFailure = matches.length === 0 ? 'no_title_match' : 'multiple_title_matches'
      writeFileSync(options.reportPath, JSON.stringify(report, null, 2), 'utf8')
      return
    }
    const [nativeId, target] = matches[0]!
    const waitingSteps = Array.isArray(target.waitingSteps) ? target.waitingSteps : null
    report.target = {
      cascadeTail: nativeId.slice(-5),
      summaryStatus: typeof target.status === 'string' && ENUM.test(target.status) ? target.status : '<redacted-or-other>',
      summaryStepCount: typeof target.stepCount === 'number' ? target.stepCount : null,
      summaryKeys: Object.keys(target),
      waitingStepsArray: Array.isArray(target.waitingSteps),
      waitingStepsCount: waitingSteps?.length ?? null,
      waitingStepsShape: waitingSteps ? shape(waitingSteps, 'waitingSteps') : shape(target.waitingSteps, 'waitingSteps'),
    }

    let knownSteps = typeof target.stepCount === 'number' && Number.isSafeInteger(target.stepCount) && target.stepCount >= 0 ? target.stepCount : null
    const metadata = await options.request('GetConversationMetadata', { conversationId: nativeId })
    report.metadata = {
      status: metadata.status, httpOk: metadata.status >= 200 && metadata.status < 300,
      numSteps: record(metadata.body) && typeof metadata.body.numSteps === 'number' ? metadata.body.numSteps : null,
      keys: record(metadata.body) ? Object.keys(metadata.body) : [],
      responseShape: metadata.status >= 200 && metadata.status < 300 ? undefined : shape(metadata.body),
    }
    if (record(metadata.body) && typeof metadata.body.numSteps === 'number' && Number.isSafeInteger(metadata.body.numSteps) && metadata.body.numSteps >= 0) {
      knownSteps = metadata.body.numSteps
    }
    let offset = knownSteps === null ? 0 : Math.max(0, knownSteps - 14)
    let stepsReply = await options.request('GetCascadeTrajectorySteps', { cascadeId: nativeId, stepOffset: offset })
    let steps = record(stepsReply.body) && Array.isArray(stepsReply.body.steps) ? stepsReply.body.steps.filter(record) : []
    let fallbackUsed = false
    if (offset > 0 && !steps.some(step => step.status === 'CORTEX_STEP_STATUS_WAITING'
      || (record(step.requestedInteraction) && record(step.requestedInteraction.permission)))) {
      offset = 0
      fallbackUsed = true
      stepsReply = await options.request('GetCascadeTrajectorySteps', { cascadeId: nativeId, stepOffset: 0 })
      steps = record(stepsReply.body) && Array.isArray(stepsReply.body.steps) ? stepsReply.body.steps.filter(record) : []
    }
    const candidates = steps.filter(step => step.status === 'CORTEX_STEP_STATUS_WAITING'
      || (record(step.requestedInteraction) && record(step.requestedInteraction.permission)))
    const userInputs = steps.filter(step => step.type === 'CORTEX_STEP_TYPE_USER_INPUT')
    const lastInputs = userInputs.length ? textItemsOfUserInput(userInputs[userInputs.length - 1]!) : []
    report.steps = {
      status: stepsReply.status, httpOk: stepsReply.status >= 200 && stepsReply.status < 300,
      requestedOffset: offset, fallbackUsed, returnedCount: steps.length,
      stepsFieldPresent: record(stepsReply.body) && Object.hasOwn(stepsReply.body, 'steps'),
      candidatesCount: candidates.length, candidateShapes: candidates.map(candidate => shape(candidate)),
      lastUserInput: { found: userInputs.length > 0, itemCount: lastInputs.length, lengths: lastInputs.map(text => text.length), containsStep4Prompt: lastInputs.some(text => text.includes('请在终端运行下面这一条命令') || text.includes('step4-')) },
      recent: steps.slice(-10).map((step, index) => ({
        position: offset + steps.length - Math.min(10, steps.length) + index,
        type: typeof step.type === 'string' && ENUM.test(step.type) ? step.type : null,
        status: typeof step.status === 'string' && ENUM.test(step.status) ? step.status : null,
        hasPermission: record(step.requestedInteraction) && record(step.requestedInteraction.permission),
      })),
      responseShapeWhenNoSteps: steps.length === 0 ? shape(stepsReply.body) : undefined,
    }
    report.diagnosis = diagnosis(nativeId, steps, target)
    // Extra read-only checks for the offsets the send loop could use. This distinguishes
    // an offset/pagination behaviour from a shape/identity mismatch.
    const total = knownSteps ?? steps.length
    const checks = [...new Set([
      0, Math.max(0, total - 14), Math.max(0, total - 4), Math.max(0, total - 3),
      Math.max(0, total - 1), total,
    ])].sort((a, b) => a - b)
    const offsetChecks: JsonRecord[] = []
    for (const stepOffset of checks) {
      const reply = await options.request('GetCascadeTrajectorySteps', { cascadeId: nativeId, stepOffset })
      const body = record(reply.body) ? reply.body : null
      const list = body && Array.isArray(body.steps) ? body.steps.filter(record) : []
      const userInputsHere = list.filter(step => step.type === 'CORTEX_STEP_TYPE_USER_INPUT')
      offsetChecks.push({
        requestedOffset: stepOffset, status: reply.status, httpOk: reply.status >= 200 && reply.status < 300,
        stepsFieldPresent: !!body && Object.hasOwn(body, 'steps'), returnedCount: list.length,
        firstSourceStepIndex: list.length ? sourceStepIndex(list[0]!) : null,
        lastSourceStepIndex: list.length ? sourceStepIndex(list[list.length - 1]!) : null,
        typeStatusOutline: list.map(step => ({
          sourceStepIndex: sourceStepIndex(step),
          type: typeof step.type === 'string' && ENUM.test(step.type) ? step.type : null,
          status: typeof step.status === 'string' && ENUM.test(step.status) ? step.status : null,
          hasPermission: record(step.requestedInteraction) && record(step.requestedInteraction.permission),
        })),
        userInputCount: userInputsHere.length,
        userInputLengths: userInputsHere.map(step => {
          const items = textItemsOfUserInput(step)
          return items.length === 1 ? items[0]!.length : items.map(text => text.length)
        }),
        lastUserInputLooksStep4: userInputsHere.length > 0 && textItemsOfUserInput(userInputsHere[userInputsHere.length - 1]!)
          .some(text => text.includes('请在终端运行下面这一条命令') || text.includes('step4-')),
        responseShapeWhenNoSteps: list.length === 0 ? shape(reply.body) : undefined,
      })
    }
    report.offsetChecks = offsetChecks
  } catch (error) {
    report.error = error instanceof Error ? error.message.replace(/[\r\n]+/g, ' ').slice(0, 160) : 'probe_failed'
  }
  try { writeFileSync(options.reportPath, JSON.stringify(report, null, 2), 'utf8') } catch { /* report path errors stay out of the live link */ }
}
