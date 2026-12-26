import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Archive, folderName } from './archive.mts'

function fresh(t: { after(f: () => void): void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pivoom-archive-'))
  t.after(() => fs.rmSync(base, { recursive: true, force: true }))
  const db = new DatabaseSync(':memory:'), root = path.join(base, '枢间档案')
  db.exec(`CREATE TABLE members(member_id TEXT, display_name TEXT); INSERT INTO members VALUES('m1','甲甲'),('m2','乙乙');
    CREATE TABLE spaces(space_id TEXT,kind TEXT); INSERT INTO spaces VALUES('lobby','lobby'),('room','room'),('dm','direct');
    CREATE TABLE board_items(doc TEXT); CREATE TABLE work_items(doc TEXT);`)
  const board = (d: any) => db.prepare('INSERT INTO board_items VALUES(?)').run(JSON.stringify(d))
  const work = (d: any) => db.prepare('INSERT INTO work_items VALUES(?)').run(JSON.stringify(d))
  return { db, root, base, board, work }
}
const goal = (id: string, text: string, extra: any = {}) => ({ item_id:id,kind:'goal',space_id:'lobby',text,state:'active',done:[],...extra })
const todo = (id: string, text: string, goal_id?: string, extra: any = {}) => ({ item_id:id,kind:'todo',space_id:'lobby',text,goal_id:goal_id??null,state:'waiting',done:[],...extra })

test('names are safe; relative location is kept when a title or parent changes and parent shows where it really is', (t) => {
  const { db, root, board } = fresh(t)
  board(goal('g1','旧目标')); board(todo('t1','子任务','g1'))
  const a = new Archive(db,root); assert.deepEqual(a.syncDatabase().warnings,[])
  const old = a.pathFor('t1')!; assert.equal(fs.existsSync(old),true)
  assert.equal(folderName('CON','x').startsWith('_'),true)
  assert.equal(folderName('a/b:c*?','x').includes('/'),false)
  db.prepare('DELETE FROM board_items').run()
  board(goal('g1','改名了')); board(goal('g2','新目标')); board(todo('t1','子任务改名','g2'))
  a.syncDatabase(); assert.equal(a.pathFor('t1'),old,'folder stays put')
  assert.match(fs.readFileSync(path.join(old,'说明.md'),'utf8'),/子任务改名/)
  const progress = fs.readFileSync(path.join(a.pathFor('g2')!,'进度.md'),'utf8')
  assert.match(progress,/子任务改名.*实际位置：旧目标\/子任务/)
})

test('reserved names cannot occupy generated files or the owning folder; long paths fall back to the archive root', (t) => {
  const { db, root, board } = fresh(t)
  board(goal('g1','上级')); board(goal('g2','文档','g1')); board(goal('g3','产出','g1'))
  const long = Array.from({length:8},(_,i)=>'长名字'.repeat(i+8)).join('')
  board(goal('g4',long,'g1'))
  const a=new Archive(db,root), result=a.syncDatabase(); assert.deepEqual(result.warnings,[])
  for(const id of ['g2','g3']) assert.notEqual(path.basename(a.pathFor(id)!),'文档')
  assert.equal(a.pathFor('g2')!.length <= root.length+1+48,true)
  assert.equal(path.dirname(a.pathFor('g4')!),root,'overlong nested folder is placed at top level')
  assert.equal(fs.existsSync(path.join(a.pathFor('g2')!,'说明.md')),true)
})

test('unchanged content is not rewritten, no timestamp is invented, and user documents and outputs are never touched', (t) => {
  const { db, board } = fresh(t); board(goal('g1','工作'))
  const a=new Archive(db,'ROOT'); a.root=path.join(path.dirname(fs.mkdtempSync(path.join(os.tmpdir(),'piv-r-'))),'archive-test-'+process.pid); t.after(()=>fs.rmSync(a.root,{recursive:true,force:true}))
  a.syncDatabase(); const p=a.pathFor('g1')!, file=path.join(p,'进度.md')
  const text=fs.readFileSync(file,'utf8'); assert.match(text,/尚未记录时间/); assert.doesNotMatch(text,/2026-/)
  const stamp=new Date('2020-01-02T03:04:05Z'); fs.utimesSync(file,stamp,stamp); const m=fs.statSync(file).mtimeMs
  a.syncDatabase(); assert.equal(fs.statSync(file).mtimeMs,m)
  fs.writeFileSync(path.join(p,'文档','mine.md'),'不许动'); fs.writeFileSync(path.join(p,'产出','成品.bin'),'不许删')
  a.syncDatabase(); assert.equal(fs.readFileSync(path.join(p,'文档','mine.md'),'utf8'),'不许动'); assert.equal(fs.readFileSync(path.join(p,'产出','成品.bin'),'utf8'),'不许删')
})

test('the first language fixes folder and generated file names; content still follows current language', (t) => {
  const { db, root, board } = fresh(t); board(goal('g1','工作'))
  const a=new Archive(db,root); a.syncDatabase('en'); const p=a.pathFor('g1')!
  assert.equal(fs.existsSync(path.join(p,'About.md')),true); assert.equal(fs.existsSync(path.join(p,'Documents')),true)
  assert.match(fs.readFileSync(path.join(p,'About.md'),'utf8'),/^> Pivoom updates/m)
  a.stirred=true; a.syncDatabase('zh'); assert.equal(path.dirname(p),path.dirname(a.pathFor('g1')!)); assert.match(fs.readFileSync(path.join(p,'About.md'),'utf8'),/^\> 枢间自动更新/m)
})

test('standalone tasks live under one folder; project roles and progress are computed from separate step records', (t) => {
  const { db, root, board, work } = fresh(t)
  board(todo('solo','单件小事'))
  board(goal('g1','经营')); work({work_id:'p1',space_id:'lobby',title:'做网站',state:'working',goal_id:'g1',owner_id:'m1',plan:{state:'active'},next:'很早以前的下一步',updated_at:'2026-12-24T08:00:00Z'})
  work({work_id:'s1',space_id:'lobby',title:'画原型',state:'verified',owner_id:'m1',step:{project_id:'p1'}})
  work({work_id:'s2',space_id:'lobby',title:'写接口',state:'working',owner_id:'m2',step:{project_id:'p1'}})
  const a=new Archive(db,root), got=a.syncDatabase(); assert.deepEqual(got.warnings,[],JSON.stringify(got))
  assert.equal(path.basename(path.dirname(a.pathFor('solo')!)),'单件任务'); assert.equal(fs.existsSync(path.join(a.pathFor('solo')!,'说明.md')),true)
  assert.equal(a.pathFor('s2'),a.pathFor('p1'),'a step uses its project folder')
  const roles=fs.readFileSync(path.join(a.pathFor('p1')!,'分工.md'),'utf8'), prog=fs.readFileSync(path.join(a.pathFor('p1')!,'进度.md'),'utf8')
  assert.match(roles,/画原型.*甲甲.*已核对完成/); assert.match(roles,/写接口.*乙乙.*进行中/)
  assert.match(prog,/1\/2/); assert.match(prog,/写接口/); assert.doesNotMatch(prog,/很早以前的下一步|working|2026-12-24T/)
})

test('private talks get no folder; a file or unwritable location reports warnings without throwing', (t) => {
  const { db, root, base, board } = fresh(t); board(todo('secret','私聊','',{space_id:'dm'})); board(goal('g1','公开'))
  const a=new Archive(db,root); a.syncDatabase(); assert.equal(a.pathFor('secret'),null); assert.equal(fs.readdirSync(root).some(n=>n.includes('私聊')),false)
  const p=a.pathFor('g1')!; fs.rmSync(path.join(p,'文档'),{recursive:true}); fs.writeFileSync(path.join(p,'文档'),'用户的同名文件')
  const got=a.syncDatabase(); assert.equal(got.warnings.some(w=>w.includes('文档')),true); assert.equal(a.advance('zh',Date.now()+1000),null,'not on every turn'); assert.notEqual(a.advance('zh',Date.now()+61_000),null,'tried again later'); assert.equal(fs.readFileSync(path.join(p,'文档'),'utf8'),'用户的同名文件')
  const f=path.join(base,'not-folder'); fs.writeFileSync(f,'x'); const failed=new Archive(db,f).syncDatabase(); assert.equal(failed.path,null); assert.equal(failed.warnings.length>0,true)
})

test('what was there before a start gets its folder at once, and the folder alone tells what it is, who leads and how far it is', (t) => {
  const { db, root, work } = fresh(t)
  const item = (id: number, source: string, text: string, review?: any) => ({ id, source, text, ...(review ? { review } : {}) })
  work({ work_id:'p1',space_id:'lobby',title:'办读书会：第一次',state:'working',owner_id:'m1',plan:{state:'active'},progress:'很早以前的进度',next:'很早以前的下一步',
    checklist:{items:[item(1,'original','周末办一次读书会'),item(2,'owner','至少六个人到')]} })
  work({ work_id:'s2',space_id:'lobby',title:'订场地',state:'waiting',owner_id:'m2',next:'等店家回电话',step:{project_id:'p1',n:2} })
  work({ work_id:'s1',space_id:'lobby',title:'选书',state:'verified',owner_id:'m1',step:{project_id:'p1',n:1} })
  work({ work_id:'s3',space_id:'lobby',title:'发通知',state:'planned',owner_id:'m1',step:{project_id:'p1',n:3} })
  work({ work_id:'w1',space_id:'lobby',title:'单件',state:'verified',owner_id:'m1',next:'请人核对',checklist:{items:[item(1,'original','修好它',{reviewer:'m2'})]} })
  const a = new Archive(db, root)
  assert.notEqual(a.advance('zh'), null, 'no change is needed first'); assert.equal(a.advance('zh'), null)
  const read = (id: string, name: string) => fs.readFileSync(path.join(a.pathFor(id)!, name), 'utf8')
  assert.equal(path.basename(a.pathFor('p1')!), '办读书会：第一次', 'ordinary punctuation stays')
  const about = read('p1','说明.md'), roles = read('p1','分工.md'), progress = read('p1','进度.md')
  assert.match(about, /怎样算完成\n\n- 至少六个人到/); assert.match(about, /用户原话\n\n周末办一次读书会/)
  assert.match(roles, /负责：甲甲/); assert.match(roles, /1\. 选书[^]*2\. 订场地 — 乙乙（在等）[^]*3\. 发通知/)
  assert.match(progress, /现在到哪：1\/3/); assert.match(progress, /正在做：订场地（乙乙）/); assert.match(progress, /下一步：发通知（甲甲）/); assert.match(progress, /卡在哪：订场地（乙乙）: 等店家回电话/)
  assert.doesNotMatch(about + progress, /很早以前/)
  assert.match(read('w1','分工.md'), /核对：乙乙/); assert.doesNotMatch(read('w1','进度.md'), /请人核对/)
})

test('what is over may be put away and is not made again; what is under way always has its folder', (t) => {
  const { db, root, board, work } = fresh(t)
  board(goal('g1','做完的目标',{state:'reached'})); board(goal('g2','也做完了',{state:'reached'})); work({work_id:'w1',space_id:'lobby',title:'还在做',state:'working',goal_id:'g2'})
  work({work_id:'w2',space_id:'lobby',title:'做完的事',state:'verified'})
  const a = new Archive(db, root); a.syncDatabase()
  assert.deepEqual(['g1','g2','w1','w2'].map((id) => a.shown(id).folder_spare ?? false), [true,false,false,true], 'one with something under way inside stays')
  const gone = a.pathFor('w2')!, kept = a.pathFor('w1')!
  fs.rmSync(gone, { recursive: true }); fs.rmSync(kept, { recursive: true })
  assert.deepEqual(a.shown('w2'), {})
  a.syncDatabase(); assert.equal(fs.existsSync(gone), false); assert.equal(fs.existsSync(kept), true)
  // Another place: written there from now on.
  const to = root + '-2'; a.move(to); a.advance('zh'); assert.equal(a.pathFor('w1')!.startsWith(to), true); assert.equal(fs.existsSync(path.join(a.pathFor('w1')!, '进度.md')), true)
})

test('review fixes: a to-do that becomes a plan keeps its steps and lookup, goals name their lead, and setting aside is visible with its reason', (t) => {
  const { db, root, board, work } = fresh(t)
  board(goal('g1','产品手册',{lead_id:'m1'}))
  board(todo('t1','写一本手册','g1',{state:'started'}))
  work({work_id:'w1',todo_id:'t1',space_id:'lobby',title:'写一本手册',state:'working',owner_id:'m2',goal_id:'g1',plan:{state:'active'}})
  work({work_id:'s1',space_id:'lobby',title:'列目录',state:'verified',owner_id:'m1',step:{project_id:'w1',n:1}})
  work({work_id:'s2',space_id:'lobby',title:'写正文',state:'working',owner_id:'m2',step:{project_id:'w1',n:2}})
  board(goal('g3','等预算',{lead_id:'m2',shelved:{at:'2026-12-24T08:00:00Z',reason:'预算还没批'}}))
  board(todo('t3','买设备','g3',{state:'started'}))
  const a=new Archive(db,root), got=a.syncDatabase(); assert.deepEqual(got.warnings,[])
  const folder=a.pathFor('t1')!
  assert.equal(a.pathFor('w1'),folder,'plan id resolves to the folder its to-do already had')
  assert.equal(a.pathFor('s1'),folder,'step resolved through its project then its to-do')
  assert.equal(a.pathFor('s2'),folder)
  const roles=fs.readFileSync(path.join(folder,'分工.md'),'utf8'), progress=fs.readFileSync(path.join(folder,'进度.md'),'utf8')
  assert.match(roles,/列目录.*甲甲.*已核对完成/); assert.match(roles,/写正文.*乙乙.*进行中/)
  assert.match(progress,/1\/2/); assert.match(progress,/写正文/)
  const gRoles=fs.readFileSync(path.join(a.pathFor('g1')!,'分工.md'),'utf8')
  assert.match(gRoles,/负责：甲甲/); assert.doesNotMatch(gRoles,/暂无人负责/)
  for(const id of ['g3','t3']){
    const dir=a.pathFor(id)!, about=fs.readFileSync(path.join(dir,'说明.md'),'utf8'), p=fs.readFileSync(path.join(dir,'进度.md'),'utf8')
    assert.match(about,/已搁置/); assert.match(about,/预算还没批/); assert.match(p,/已搁置：预算还没批/); assert.doesNotMatch(p,/现在到哪：进行中/)
  }
})

test('review boundaries: done children keep their outcome, releases stop inheritance, and own shelving without a reason is not called inherited', (t) => {
  const { db, root, board, work } = fresh(t)
  board(goal('gparent','父目标',{lead_id:'m1',shelved:{at:'2026-12-24T08:00:00Z',reason:'等孩子'} }))
  board(todo('tchild','搁置子项','gparent',{state:'started'}))
  board(todo('tdone','完成子项','gparent',{state:'verified'}))
  board(todo('trelease','放行子项','gparent',{state:'active',released:true}))
  board(goal('grelease','放行目标',{parent_id:'gparent',released:true}))
  board(goal('gtop','无原因停项',{lead_id:'m2',shelved:{at:'2026-12-24T08:00:00Z'}}))
  board(todo('tsimple','普通待办','gparent',{state:'started',released:true}))
  work({work_id:'wsimple',todo_id:'tsimple',space_id:'lobby',title:'普通待办',state:'working',owner_id:'m1'})
  const a=new Archive(db,root), got=a.syncDatabase(); assert.deepEqual(got.warnings,[])
  const read=(id:string,name:string)=>fs.readFileSync(path.join(a.pathFor(id)!,name),'utf8')
  assert.equal(a.pathFor('wsimple'),a.pathFor('tsimple'),'an ordinary to-do work resolves to its to-do folder too')
  const parent=read('gparent','进度.md')
  assert.match(parent,/搁置子项：已搁置/); assert.doesNotMatch(parent,/搁置子项：进行中/)
  assert.match(parent,/完成子项：已核对完成/); assert.doesNotMatch(read('tdone','进度.md'),/已搁置/)
  assert.match(parent,/放行子项：进行中/); assert.doesNotMatch(read('trelease','进度.md'),/已搁置/)
  assert.doesNotMatch(read('grelease','进度.md'),/已搁置/)
  const top=read('gtop','说明.md')
  assert.match(top,/当前状态：已搁置/); assert.match(top,/卡在哪：已搁置/); assert.doesNotMatch(top,/上级目标已搁置/)
})
