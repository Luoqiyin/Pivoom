import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { project, publicReply } from './projection.mjs'
import { hubSessionTitle } from './session-title.mts'
import { words } from './language.mts'

test('language: all prompt sections use one language and the original Chinese wording is stable',()=>{
  // The wording members get, without the reply-language rule. Changing it on purpose means changing these too.
  for(const [first,hash] of [
    [true,'dea34fde9de1998907fa31182907b5c2f09bbaea57e92cf0da6e0fad3bbf7f6e'],
    [false,'e743f5d01ec50698c2afb4e7e1682d4056e73d448c2612b554f51cf2b3584682'],
  ] as const){
    const data={members:[{},{}],memory:{},board:{},introduce:true,session:{execute_only:first},first_look:{role:first?'first':'other'},messages:[{attachments:[]}]}
    const prompt=(language:string)=>project({role:'review'},'probe',data,language)
    const original=project({role:'review'},'probe',data)
    assert.equal(original,prompt('zh'))
    const lines=original.split('\n')
    assert.equal(lines.filter(s=>s.startsWith('用对方说话的语言回话')).length,1)
    const previous=lines.filter(s=>!s.startsWith('用对方说话的语言回话')).join('\n')
    assert.equal(createHash('sha256').update(previous).digest('hex'),hash)
    const en=prompt('en')
    assert.doesNotMatch(en,/\p{Script=Han}/u)
    assert.equal(en.split('\n').length,lines.length)
    assert.match(en,/user's most recent message/)
    assert.match(en,/image_index/)
    assert.match(en,first?/Handle this message directly/:/kind=select/)
    assert.deepEqual(JSON.parse(en.split('\n').at(-1)!.slice('User content '.length)),data)
  }
})

test('language: a handover and older words bring their own lines, in both languages, and only then',()=>{
  const body={memory:{},tidy:[{}],session:{execute_only:true,handover_needed:true,handoff:{}},messages:[]}
  const lines=(data:object,language:string)=>project({},'probe',data,language).split('\n').slice(0,-1)
  for(const language of ['zh','en']) {
    const [plain,full]=[lines({memory:{},session:{execute_only:true},messages:[]},language),lines(body,language)]
    assert.equal(full.length,plain.length+3)
    const added=full.filter(line=>!plain.includes(line)).join('\n')
    assert.match(added,/tidied/); assert.match(added,/handover:\{settled/); assert.match(added,/went_on_since/)
    if(language==='en')assert.doesNotMatch(added,/\p{Script=Han}/u)
  }
})

test('language: localized labels use codes, never reinterpret saved text or placeholders',()=>{
  assert.equal(hubSessionTitle('Lobby','session.new_desktop',undefined,'en'),'Pivoom · Lobby / New desktop conversation')
  assert.equal(hubSessionTitle('大厅','新开桌面对话','{room}: {purpose}','en'),'大厅: 新开桌面对话')
  assert.equal(hubSessionTitle('','constructor',undefined,'en'),'Pivoom · Lobby / constructor')
  assert.equal(publicReply('password=sample','en')?.reply,'password=[redacted]')
  assert.equal(publicReply('password=sample')?.reply,'password=[已遮盖]')
  assert.doesNotMatch(JSON.stringify([words('en'),words('en').steer('id','tag')]),/\p{Script=Han}/u)
})
