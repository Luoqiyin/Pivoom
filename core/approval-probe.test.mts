import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runApprovalShapeProbe } from './approval-probe.mts'

const ID = randomUUID()
const TRAJECTORY = randomUUID()
const PROBE_TOKEN = randomUUID()
const SECRET_COMMAND = `curl -H "Authorization: Bearer ${PROBE_TOKEN}" https://example.invalid/private`
const SECRET_SIGNATURE = 'signed-private-thinking-blob-7f61'
const SECRET_EXECUTION = 'exec-private-3a92'

function nativeStep(): Record<string, unknown> {
  return {
    type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_WAITING',
    metadata: {
      executionId: SECRET_EXECUTION, thinkingSignature: SECRET_SIGNATURE, generatorModel: 'private-model-alias',
      toolCall: { id: 'call-private-id', name: 'run_command', argumentsJson: JSON.stringify({ command: SECRET_COMMAND }) },
      sourceTrajectoryStepInfo: { trajectoryId: TRAJECTORY, stepIndex: 18, metadataIndex: 7, cascadeId: ID },
    },
    requestedInteraction: { permission: {
      resource: { action: 'execute', target: SECRET_COMMAND },
      persistSuggestionType: 'PERSIST_SUGGESTION_TYPE_UNSPECIFIED', suggestedPersistPattern: SECRET_COMMAND,
      actionDescription: 'Run command outside sandbox', triggerSource: { type: 'TYPE_DEFAULT_FALLBACK' }, shellName: 'bash',
    } },
    generic: { args: { CommandLine: SECRET_COMMAND, WaitMsBeforeAsync: '5000', toolSummary: 'hidden summary' } },
  }
}

function mockRequest(stepsOverride?: (step: Record<string, unknown>[]) => unknown) {
  const step = nativeStep()
  const calls: { method: string; keys: string[] }[] = []
  const request = async (method: string, payload: Record<string, unknown>) => {
    calls.push({ method, keys: Object.keys(payload).sort() })
    if (method === 'GetAllCascadeTrajectories') return { status: 200, body: { trajectorySummaries: {
      [ID]: {
        annotations: { title: '枢间 · S0审批观察可丢弃' }, status: 'CASCADE_RUN_STATUS_RUNNING', stepCount: 23,
        waitingSteps: [{ step, stepIndex: 18 }],
      },
      [randomUUID()]: { annotations: { title: 12 }, status: 'CASCADE_RUN_STATUS_IDLE' },
    } } }
    if (method === 'GetConversationMetadata') return { status: 200, body: { numSteps: 23, metadata: {} } }
    if (method === 'GetCascadeTrajectorySteps') {
      const prior = { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response: 'secret intermediate prose' } }
      const input = { type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items: [{ text: '请在终端运行下面这一条命令：' + SECRET_COMMAND }] } }
      return { status: 200, body: { steps: stepsOverride ? stepsOverride([input, prior, step]) : [input, prior, step] } }
    }
    assert.fail('unexpected non-read method ' + method)
  }
  return { request, calls }
}

test('approval probe reports sanitized waiting-step and summary shapes and uses only three read-only methods', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pivoom-approval-probe-'))
  try {
    const reportPath = join(dir, 'report.json')
    const mock = mockRequest()
    await runApprovalShapeProbe({ request: mock.request, reportPath })
    const text = readFileSync(reportPath, 'utf8')
    const report = JSON.parse(text) as Record<string, Record<string, unknown>>
    assert.deepEqual(mock.calls.slice(0, 3).map(call => call.method), ['GetAllCascadeTrajectories', 'GetConversationMetadata', 'GetCascadeTrajectorySteps'])
    assert.ok(mock.calls.slice(3).every(call => call.method === 'GetCascadeTrajectorySteps'))
    assert.deepEqual(mock.calls[1]!.keys, ['conversationId'])
    assert.deepEqual(mock.calls[2]!.keys, ['cascadeId', 'stepOffset'])
    assert.equal(report.probe, 'antigravity-approval-shape-read-only-v1')
    assert.equal(report.readOnly, true)
    assert.equal(report.tokenIncluded, false)
    assert.equal(report.matches, 1)
    assert.equal(report.target!.cascadeTail, ID.slice(-5))
    assert.equal(report.target!.waitingStepsCount, 1)
    assert.equal(report.metadata!.numSteps, 23)
    assert.equal(report.steps!.returnedCount, 3)
    assert.equal((report.steps!.lastUserInput as Record<string, unknown>).containsStep4Prompt, true)
    assert.equal((report.diagnosis as Record<string, unknown>).wouldCoreRecognize, true)
    assert.equal((report.diagnosis as Record<string, unknown>).firstFailure, 'none')
    const offsets = report.offsetChecks as unknown as Record<string, unknown>[]
    assert.equal(offsets.length, 6)
    assert.equal(offsets[0]!.requestedOffset, 0)
    assert.equal(offsets[offsets.length - 1]!.requestedOffset, 23)
    for (const secret of [ID, TRAJECTORY, SECRET_COMMAND, SECRET_SIGNATURE, SECRET_EXECUTION, 'call-private-id', 'private-model-alias', 'secret intermediate prose', PROBE_TOKEN, 'hidden summary']) {
      assert.equal(text.includes(secret), false, 'probe report leaked ' + secret)
    }
    assert.match(text, /"action":\s*\{[^}]*"value":\s*"execute"/)
    assert.match(text, /"status":\s*\{[^}]*"value":\s*"CORTEX_STEP_STATUS_WAITING"/)
    assert.match(text, /"value":\s*"<masked>"/)
    assert.match(text, /"value":\s*"<redacted>"/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('approval probe points to the first mismatching wait shape without sending any answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pivoom-approval-probe-bad-'))
  try {
    const reportPath = join(dir, 'report.json')
    const mock = mockRequest(steps => steps.map(step => step.type === 'CORTEX_STEP_TYPE_GENERIC' ? { ...step, requestedInteraction: { permission: { resource: { action: 'execute' } } } } : step))
    await runApprovalShapeProbe({ request: mock.request, reportPath })
    const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Record<string, Record<string, unknown>>
    assert.equal(report.diagnosis!.wouldCoreRecognize, false)
    assert.equal(report.diagnosis!.firstFailure, 'permission_resource_invalid')
    assert.equal(mock.calls.every(call => ['GetAllCascadeTrajectories', 'GetConversationMetadata', 'GetCascadeTrajectorySteps'].includes(call.method)), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
