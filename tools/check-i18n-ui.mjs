// Guards the page/shell localization migration. Comments are ignored; strings,
// template text, markup and attributes are scanned for hard-coded Han text.
// A line kept on purpose says why on the line above it: `// i18n-ok: <reason>`.
// `--strict` also rejects files still listed as pending (for final delivery).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
export const owned=[
  'desktop/main.cts','desktop/approval/index.html','desktop/approval/approval.ts',
  'desktop/connect/index.html','desktop/connect/connect.ts',
  'web/src/desktop/first-run.ts','web/src/desktop/panels.js','web/src/desktop/view.js','web/src/desktop/settings-catalog.ts','web/src/desktop/settings-center.ts','web/src/desktop/themes-data.ts',
  'web/src/desktop/app.ts','web/desktop.html','web/src/desktop/attach.js','web/src/desktop/voice.js','web/src/desktop/markdown.js','web/src/desktop/cards.js','web/src/desktop/fold.ts','web/src/desktop/menu.js','web/src/desktop/sides.ts','web/src/desktop/workbench.js','web/src/desktop/workbench-model.js','web/src/desktop/board-model.ts','web/src/desktop/board-view.ts','web/src/desktop/memory.js','web/src/desktop/saved-view.js','web/src/desktop/quick-jump.js','web/src/desktop/quick-jump-model.js','web/src/desktop/looks-agents.ts','web/src/desktop/looks-art.ts','web/src/desktop/looks.ts','web/src/desktop/avatar-packs.ts','web/src/desktop/avatar-pack-ui.ts','web/src/desktop/custom-themes.ts','web/src/desktop/theme.ts',
]
const notOurs=['web/src/desktop/demo-core.js','web/index.html']
// Migration is being delivered area by area. These entries are not exemptions:
// strict mode (and final delivery) must have no pending files.
const pending=new Map([
])
const han=/[\u3400-\u9fff]/u
/** Remove JS/TS comments while retaining strings and template text. */
export function stripComments(source){
  let out='',i=0,quote=null,templateDepth=[]
  while(i<source.length){
    const c=source[i],n=source[i+1]
    if(quote){
      out+=c
      if(c==='\\'){out+=n??'';i+=2;continue}
      if(quote==='`'&&c==='$'&&n==='{'){out+='{';i+=2;templateDepth.push(0);quote=null;continue}
      if(c===quote){quote=null}
      i++;continue
    }
    if(c==='/'&&n==='/'){while(i<source.length&&source[i]!=='\n')i++;continue}
    if(c==='/'&&n==='*'){i+=2;while(i<source.length&&!(source[i]==='*'&&source[i+1]==='/')){if(source[i]==='\n')out+='\n';i++}i+=2;continue}
    if(c==='"'||c==="'"||c==='`'){quote=c;out+=c;i++;continue}
    if(templateDepth.length){
      if(c==='{')templateDepth[templateDepth.length-1]++
      if(c==='}'&&--templateDepth[templateDepth.length-1]<0){templateDepth.pop();out+='`';quote='`';i++;continue}
    }
    out+=c;i++
  }
  return out
}
export function stripHtmlComments(source){return source.replace(/<!--[\s\S]*?-->/g,'')}
export function scan(source,file){
  const raw=source.split('\n')
  const clean=file.endsWith('.html')?stripHtmlComments(source):stripComments(source)
  const bad=[]
  clean.split('\n').forEach((line,index)=>{if(han.test(line)&&!/^\s*(?:\/\/|\/?\*)/.test(raw[index])&&!/^\s*\/\/ i18n-ok: \S/.test(raw[index-1]??''))bad.push({line:index+1,text:line.trim().slice(0,100)})})
  return bad
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const strict=process.argv.includes('--strict'),failed=[],skipped=[]
  for(const file of owned){
    if(pending.has(file)){if(strict)failed.push({file,reason:'pending: '+pending.get(file)});else skipped.push(file);continue}
    const bad=scan(fs.readFileSync(path.join(root,file),'utf8'),file)
    if(bad.length)failed.push({file,reason:bad.map(x=>`${x.line}: ${x.text}`).join('\n  ')})
  }
  for(const item of failed)console.error(`[FAIL] ${item.file}\n  ${item.reason}`)
  for(const file of skipped)console.log(`[PENDING] ${file}: ${pending.get(file)}`)
  console.log(`Checked ${owned.length} owned files; ${skipped.length} pending migration, ${notOurs.length} out of scope (not scanned).`)
  if(failed.length)process.exit(1)
  console.log(strict?'UI i18n guard passed (strict).':'UI i18n guard passed for migrated files; pending entries remain.')
}
