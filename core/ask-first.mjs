import { existsSync, lstatSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Antigravity never asks before it changes files inside its own workspace.
// A workspace hook makes it ask every time, so the request reaches the core
// and the selected tier decides. Written into folders the core created, and into
// a project folder the user chose for members to work in, where the shell says so
// first. Global settings and any other folder of the user stay as they are.
const answer = JSON.stringify({ decision:'force_ask', reason:'approval.member_policy' }) + '\n'
const matcher = 'write_file|edit_file|run_command|call_mcp_tool|mcp_.*|browser_.*'
// Hooks run through cmd on Windows and sh elsewhere, inside .agents. Printing
// a fixed file needs no quoting and leaves no script that could go wrong.
const hooks = JSON.stringify({ 'pivoom-ask-first':{ PreToolUse:[{ matcher,
  hooks:[{ type:'command', command:(process.platform==='win32'?'type':'cat')+' pivoom-ask.json', timeout:10 }] }] } },null,2) + '\n'
const files = [['hooks.json',hooks],['pivoom-ask.json',answer]]
// Keeps these files, and only these, out of the user's commits. A list the project already has there is left alone.
const ignore = [...files.map(([name])=>name),'.gitignore'].join('\n') + '\n'

export function askFirst(cwd) {
  mkdirSync(join(cwd,'.agents'),{recursive:true})
  for (const [name,text] of files) writeFileSync(join(cwd,'.agents',name),text)
  try { writeFileSync(join(cwd,'.agents','.gitignore'),ignore,{flag:'wx'}) } catch {}
}

// A project may have hooks of its own. How the platform weighs two answers is not known, so ours is never mixed in.
const ours = text => { try { return Object.keys(JSON.parse(text)).join()==='pivoom-ask-first' } catch { return false } }
export function canAskFirst(folder) {
  const own=join(folder,'.agents')
  try { if (!lstatSync(own).isDirectory()) return false } catch { return true }
  const file=join(own,'hooks.json')
  try { return !existsSync(file) || ours(readFileSync(file,'utf8')) } catch { return false }
}

/** Takes back what askFirst put into a project folder; anything else in there stays. */
export function stopAskingFirst(folder) {
  if (!existsSync(join(folder,'.agents','hooks.json')) || !canAskFirst(folder)) return
  for (const [name] of files) try { unlinkSync(join(folder,'.agents',name)) } catch {}
  const list=join(folder,'.agents','.gitignore')
  try { if (readFileSync(list,'utf8')===ignore) unlinkSync(list) } catch {}
  try { rmdirSync(join(folder,'.agents')) } catch {}
}

export function asksFirst(cwd) {
  try { return files.every(([name,text])=>readFileSync(join(cwd,'.agents',name),'utf8')===text) }
  catch { return false }
}
