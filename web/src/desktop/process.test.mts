import test from 'node:test'
import assert from 'node:assert/strict'
import { doneText, foreign, gather, gatheredText, liveText, sinceText, spent, type Doing } from './process-text.ts'
import { shellPieces } from './shell-colors.ts'
import { fileName, rowsOf } from './file-names.ts'
import type { ProcessEntry, ProcessSummary } from '../../../shared/process.mts'
import { processExamples } from '../../../shared/process-examples.mts'

const from = '2026-12-23T04:00:00.000Z'
const after = (seconds: number) => Date.parse(from) + seconds * 1000
const item = (view = processExamples.running, more: Partial<ProcessSummary> = {}): ProcessSummary => ({ space_id: 'lobby', member_id: 'm', attempt_id: 'a', source_message_id: 'q', state: view.state, started_at: from, last_activity_at: from, ended_at: null, resumed: false, speeches: 1, steps: 1, failed: 0, now: view.entries.at(-1) ?? null, reply_message_id: null, ...more })

test('the line of a member at work: the step, the words, or only that it is at work', () => {
  assert.equal(liveText(item()), '读取 说明.md')
  assert.equal(liveText(item(processExamples.waiting)), '在等：读取 说明.md')
  assert.equal(liveText(item(), true), '等你同意')
  assert.equal(liveText(undefined), '正在处理')
  const said = processExamples.running.entries[0]!
  assert.equal(liveText(item(undefined, { now: { ...said, text: '**先看**\n再写' } as typeof said })), '先看 再写')
})

test('time: nothing at first, then how long, then that nothing new came', () => {
  assert.equal(sinceText(from, from, after(1)), '')
  assert.equal(sinceText(from, from, after(12)), '12 秒')
  assert.equal(sinceText(from, after(290) + '', after(300)), '5 分 0 秒', 'a time that cannot be read says nothing')
  assert.match(sinceText(from, new Date(after(60)).toISOString(), after(300)), /^5 分 0 秒 · 4 分 0 秒没有新动静$/)
  assert.equal(sinceText(from, null, after(4000)), '1 小时 6 分', 'a member that shows no steps is not called quiet')
  assert.equal(spent(3_599_600), '1 小时 0 分')
})

test('what is left afterwards: steps, time and what went wrong', () => {
  assert.equal(doneText(item(undefined, { steps: 6, failed: 1, ended_at: new Date(after(185)).toISOString() })), '6 步 · 用了 3 分 5 秒 · 1 步没成')
  assert.equal(doneText(item(undefined, { steps: 0, speeches: 2, ended_at: null })), '说了 2 句')
  assert.equal(doneText(item(undefined, { steps: 1, resumed: true, ended_at: new Date(after(9000)).toISOString() })), '1 步', 'the hours between a break and going on are no working time')
})

test('steps between words are drawn together on one line, with what was done, how long and what did not work', () => {
  const base = { space_id: 's', member_id: 'm', attempt_id: 'a', source_message_id: 'q', seq: 1, created_at: '' }
  const step = (kind: string, ms: number, status = 'completed') => ({ ...base, type: 'activity', event_id: kind + ms, step_id: '', kind, summary: kind, status, started_at: new Date(0).toISOString(), ended_at: new Date(ms).toISOString() }) as unknown as ProcessEntry
  const speech = { ...base, type: 'speech', event_id: 'x', message_id: 'x', text: 'hi', phase: 'complete' } as unknown as ProcessEntry
  const thought = { ...base, type: 'thought', event_id: 'y', text: 'hm', detailed: true } as unknown as ProcessEntry
  const groups = gather([step('run', 2000), step('run', 25000, 'failed'), thought, step('write', 100), speech, step('read', 100)])
  assert.deepEqual(groups.map((one) => Array.isArray(one) ? one.length : one.text), [4, 'hi', 1])
  assert.equal(gatheredText(groups[0] as Doing[]), '运行了 2 条命令 · 改了 1 个文件 · 思考了 1 次 · 27 秒 · 1 步没成')
})
test('only words in another language are offered for translation', () => {
  assert.ok(foreign('Let me check the tests first.', 'zh'))
  assert.ok(foreign('Find pending definition.', 'zh') && foreign('Good.  Next step.', 'zh'))
  assert.ok(!foreign('先看 `process-view.mts` 和 README 里怎么写', 'zh'))
  assert.ok(!foreign('```\nconst a = one of many things here\n```', 'zh'))
  assert.ok(foreign('先看测试怎么写的', 'en'))
  assert.ok(!foreign('Let me check the tests first.', 'en'))
})
test('names of files are told from other code, and tables are read cell by cell', () => {
  for (const name of ['抽样-编号.csv', '数据\\说明.md', 'core/host.mts:120', 'D:\\资料\\产出', 'C:/a b/c.txt']) assert.ok(fileName(name), name)
  for (const name of ['console.log', 'ui.attempts', '0.1.7', 'https://a.b/c.html', '../../x.txt', '\\\\host\\share\\a.txt', 'npm test', 'a.b.c()', '20261225']) assert.ok(!fileName(name), name)
  assert.deepEqual(rowsOf('\ufeffa,"b, ""c"" d"\r\n1,2\n', ','), [['a', 'b, "c" d'], ['1', '2']])
})

test('a command is told apart by eye and nothing of it is lost', () => {
  const command = 'export A="b c"\ngrep -n \'x\' $FILE | sort -k2 && node a.mjs # why'
  const pieces = shellPieces(command)
  assert.equal(pieces.map(([, text]) => text).join(''), command)
  assert.deepEqual(pieces.filter(([shade]) => shade === 'run').map(([, text]) => text), ['grep', 'sort', 'node'])
  assert.deepEqual(pieces.filter(([shade]) => shade && shade !== 'run').map(([shade, text]) => shade + ':' + text), ['word:export', 'text:"b c"', "text:'x'", 'var:$FILE', 'note:# why'])
  for (const odd of ['"never closed', '$', "it's", '((']) assert.equal(shellPieces(odd).map(([, text]) => text).join(''), odd)
})
