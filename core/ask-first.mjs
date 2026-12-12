import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Antigravity never asks before it changes files inside its own workspace.
// A workspace hook makes it ask every time, so the request reaches the core
// and the selected tier decides. Only written into folders the core created:
// the user's own folders and global settings stay as they are.
const answer = JSON.stringify({ decision:'force_ask', reason:'枢间按成员的权限档位处理' }) + '\n'
const matcher = 'write_file|edit_file|run_command|call_mcp_tool|mcp_.*|browser_.*'
// Hooks run through cmd on Windows and sh elsewhere, inside .agents. Printing
// a fixed file needs no quoting and leaves no script that could go wrong.
const hooks = JSON.stringify({ 'pivoom-ask-first':{ PreToolUse:[{ matcher,
  hooks:[{ type:'command', command:(process.platform==='win32'?'type':'cat')+' pivoom-ask.json', timeout:10 }] }] } },null,2) + '\n'
const files = [['hooks.json',hooks],['pivoom-ask.json',answer]]

export function askFirst(cwd) {
  mkdirSync(join(cwd,'.agents'),{recursive:true})
  for (const [name,text] of files) writeFileSync(join(cwd,'.agents',name),text)
}

export function asksFirst(cwd) {
  try { return files.every(([name,text])=>readFileSync(join(cwd,'.agents',name),'utf8')===text) }
  catch { return false }
}
