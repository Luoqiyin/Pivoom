// Synthetic ACP agent for end-to-end shell checks; no model, no platform. Copy it as acp.js into an
// empty folder, then bind executable = node.exe and cwd = that folder: "node acp --stdio" runs it.
// The user text picks the behaviour: 慢 waits for cancel, 批准 asks for permission
// first, 找人核 asks the other member, who hands the result back, 拿不准 and 看看成果 ask the user something, 看附件 says which words of a file came along, 下线 answers and then
// ends the program, 断 fails without an outcome, 超长 stops at the token limit.
'use strict'

const lines = require('node:readline').createInterface({ input: process.stdin })
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
const waiting = new Map()
let turn = null
let seq = 1000

function say(sessionId, attempt, reply, change, more) {
  const text = JSON.stringify({ attempt, kind: 'reply', reply, progress: '已完成', next: '无', ...(change ? { change } : {}), ...more })
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } })
}

// 长 asks with a long multi-line command, 藏 hides a zero-width character in it.
function titleFor(user) {
  if (user.includes('长')) return '执行 ' + JSON.stringify(Array.from({ length: 40 }, (_, i) => `echo step ${i + 1}`).join('\n') + '\nrm -rf demo')
  return user.includes('藏') ? '执行 "echo a\u200bb"' : '删除 <b>临时文件</b>'
}

async function prompt({ id, params: { sessionId, prompt: parts } }) {
  const { text } = parts[0]
  if (turn && text.startsWith('仅修改')) {
    say(sessionId, turn.attempt, '按新要求改好了', /"change":"([^"]+)"/.exec(text)[1])
    send({ id: turn.id, result: { stopReason: 'end_turn' } })
    turn = null
    return send({ id, result: { stopReason: 'end_turn' } })
  }
  const attempt = JSON.parse(text.split('\n').find((line) => line.startsWith('{"attempt"'))).attempt
  const said = JSON.parse(text.split('\n').at(-1).replace('用户正文 ', ''))
  // The one sentence a connection is tried with: the answer is its last word.
  if (typeof said === 'string') { say(sessionId, attempt, said.split(' ').at(-1)); return send({ id, result: { stopReason: 'end_turn' } }) }
  const user = said.messages.filter((message) => message.wake).map((message) => message.text).join(' / ')
  if (user.includes('慢')) { turn = { id, attempt }; return }
  if (user.includes('断')) return send({ id, error: { code: -32000, message: 'synthetic' } })
  if (user.includes('超长')) return send({ id, result: { stopReason: 'max_tokens' } })
  let reply = '收到：' + user
  if (user.includes('看附件')) reply += /验收码 \d+/.exec(text) ? '｜读到了' + /验收码 \d+/.exec(text)[0] : '｜没有读到'
  if (user.includes('批准')) {
    const request = ++seq
    const outcome = new Promise((resolve) => waiting.set(request, resolve))
    send({ id: request, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 't1', kind: 'delete', title: titleFor(user), locations: [{ path: 'demo/tmp.txt' }] }, options: [{ optionId: 'yes', kind: 'allow_once', name: 'y' }, { optionId: 'no', kind: 'reject_once', name: 'n' }] } })
    reply = (await outcome).optionId === 'yes' ? '已经执行' : '没有执行'
  }
  // One asks, the other hands back, the first one sums up.
  const woke = said.messages.findLast((message) => message.wake)
  const peer = user.includes('找人核') ? said.members.find((one) => one.member_id !== said.self?.member_id && one.state) : said.members.find((one) => one.display_name === woke.author)
  let next = null
  if (user.includes('找人核')) { reply = '请你核对一遍，核完告诉我'; next = peer }
  else if (user.includes('请你核对')) { reply = '核过了，第七条要改'; next = peer }
  else if (user.includes('核过了')) reply = '改好了，两个人都看过'
  // 拿不准 leaves a choice to the user, 看看 a result.
  const ask = user.includes('拿不准') ? { kind: 'choice', question: '走<b>哪条</b>路？', options: [{ label: '大路', note: '稳' }, { label: '小路', note: '快' }], recommended: 1 } : user.includes('看看成果') ? { kind: 'review', question: '这样行吗？' } : null
  // 记下用途 says what the session is for, 记住 keeps one point.
  say(sessionId, attempt, reply, null, { ...(next ? { mentioned_member_ids: [next.member_id] } : {}), ...(said.introduce ? { about_me: '整理文字，核对数字' } : {}), ...(ask ? { ask } : {}), ...(user.includes('记下用途') ? { session_purpose: '记事' } : {}), ...(user.includes('记住') ? { memories: [{ message_id: said.messages.at(-1).message_id, scope: 'work', text: '交稿定在周五', knowledge: 'heard' }] } : {}) })
  send({ id, result: { stopReason: 'end_turn' } })
  if (user.includes('下线')) setTimeout(() => process.exit(0), 500)
}

lines.on('line', (line) => {
  const message = JSON.parse(line)
  if (!message.method) { waiting.get(message.id)?.(message.result.outcome); return }
  if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  else if (message.method === 'session/new') send({ id: message.id, result: { sessionId: 'synthetic-' + process.pid + '-' + message.id } })
  else if (message.method === 'session/list') send({ id: message.id, result: { sessions: [{ sessionId: 'synthetic-old', cwd: process.cwd(), title: '读书<b>笔记</b>', updatedAt: '2026-12-01T08:00:00Z' }] } })
  else if (message.method === 'session/load') send({ id: message.id, result: { modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] } } })
  else if (message.method === 'session/prompt') prompt(message)
  else if (message.method === 'session/cancel' && turn) { send({ id: turn.id, result: { stopReason: 'cancelled' } }); turn = null }
})
lines.on('close', () => process.exit(0))
