import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, normalize } from 'node:path'

/**
 * DSH's command is a Windows script (dsh.cmd). Node does not run scripts without a shell, and ending a shell leaves
 * the program it started behind. So the script is read, not run: it names one program, its fixed arguments and a few
 * environment values, and that program is started directly.
 */
export type DshCommand={file:string,args:string[],env:Record<string,string>}

// Only what the known launchers set. Anything else in a script is not carried over.
const VALUES=new Set(['ELECTRON_RUN_AS_NODE','DSH_HOME'])
const isFile=(path:string)=>{ try { return statSync(path).isFile() } catch { return false } }

export function dshCommand(launcher:string,env:NodeJS.ProcessEnv=process.env):DshCommand|null {
  if(!isAbsolute(launcher)||!isFile(launcher)) return null
  if(!/\.(?:cmd|bat)$/i.test(launcher)) return {file:launcher,args:[],env:{}}
  const here=dirname(launcher)
  // The script npm writes looks for node itself; the package always lies next to it.
  const packaged=join(here,'node_modules','@deepseek-ai','dsh','lib','bin.js')
  if(isFile(packaged)){
    const beside=join(here,'node.exe')
    const node=isFile(beside)?beside:(env.PATH??env.Path??'').split(';').filter(isAbsolute).map(dir=>join(dir,'node.exe')).find(isFile)
    return node?{file:node,args:[packaged],env:{}}:null
  }
  let text:string
  try {
    if(statSync(launcher).size>16384) return null
    text=readFileSync(launcher,'utf8')
  } catch { return null }
  const values:Record<string,string>={}
  let command:DshCommand|null=null
  for(const raw of text.split(/\r?\n/)){
    const line=raw.trim().replace(/%~dp0/gi,()=>here+'\\')
    const set=/^(if not defined (\w+) )?set "(\w+)=([^"%]*)"$/i.exec(line)
    if(set){
      const [,given,name,key,value]=set
      if(VALUES.has(key!)&&!(given&&name===key&&env[key!])) values[key!]=value!
      continue
    }
    const run=/^("[^"%]+\.exe")((?: +(?:"[^"%]+"|--[\w-]+))+) +%\*$/i.exec(line)
    if(!run) continue
    if(command) return null
    const file=normalize(run[1]!.slice(1,-1))
    const args=[...run[2]!.matchAll(/"([^"]+)"|(--[\w-]+)/g)].map(m=>m[1]?normalize(m[1]):m[2]!)
    if(!isAbsolute(file)||!isFile(file)) return null
    command={file,args,env:values}
  }
  return command
}

/**
 * DSH lets only its desktop program's own entry change the desktop profile. The official launcher already is that
 * entry. DSH NEXT may leave a launcher to the plain command line, while its own terminal goes through
 * lib/desktop-cli.js, so plugin commands take that way. The launcher's node runs it: starting the program itself
 * would ask for administrator rights where the user has set it to.
 */
export function dshDesktopCommand(launcher:string,env:NodeJS.ProcessEnv=process.env):DshCommand|null {
  const command=dshCommand(launcher,env)
  const app=/^(.+)[\\/]node_modules[\\/]@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js$/i.exec(command?.args.at(-1)??'')?.[1]
  const own=app&&join(app,'lib','desktop-cli.js')
  return command&&own&&isFile(own)?{...command,args:[...command.args.slice(0,-1),own]}:command
}
