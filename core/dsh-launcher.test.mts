import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { dshCommand, dshDesktopCommand } from './dsh-launcher.mts'

const windows={skip:process.platform!=='win32'}
function place(t:{after(fn:()=>void):void}){
  const root=mkdtempSync(join(tmpdir(),'pivoom-dsh-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  return (text:string,...parts:string[])=>{ const file=join(root,...parts); mkdirSync(dirname(file),{recursive:true}); writeFileSync(file,text); return file }
}

test('the launcher of the official desktop program names the program itself',windows,t=>{
  const put=place(t)
  const exe=put('','app','DeepSeek Harness.exe')
  const cmd=put(['@echo off','setlocal DisableDelayedExpansion','set "ELECTRON_RUN_AS_NODE=1"',
    '"%~dp0..\\..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\..\\..\\app.asar\\cli.js" %*','exit /b %errorlevel%',''].join('\r\n'),
    'app','resources','runtime','cli','bin','dsh.cmd')
  assert.deepEqual(dshCommand(cmd,{}),{file:exe,args:['--expose-internals',join(dirname(exe),'resources','app.asar','cli.js')],env:{ELECTRON_RUN_AS_NODE:'1'}})
})

test('a home given in the launcher counts only when none is set',windows,t=>{
  const put=place(t)
  const node=put('','node.exe')
  const cmd=put(`@echo off\r\nsetlocal\r\nif not defined DSH_HOME set "DSH_HOME=D:\\home"\r\n"${node}" "D:\\x\\bin.js" %*\r\n`,'dsh.cmd')
  assert.deepEqual(dshCommand(cmd,{}),{file:node,args:['D:\\x\\bin.js'],env:{DSH_HOME:'D:\\home'}})
  assert.deepEqual(dshCommand(cmd,{DSH_HOME:'E:\\mine'})?.env,{})
})

test('the script npm writes leads to node and the package beside it',windows,t=>{
  const put=place(t)
  const cmd=put('@ECHO off\r\nanything','npm','dsh.cmd')
  const bin=put('','npm','node_modules','@deepseek-ai','dsh','lib','bin.js')
  const node=put('','nodejs','node.exe')
  assert.deepEqual(dshCommand(cmd,{PATH:dirname(node)}),{file:node,args:[bin],env:{}})
  assert.equal(dshCommand(cmd,{PATH:''}),null)
})

test('a script that does anything else is not started',windows,t=>{
  const put=place(t)
  const exe=put('','a.exe')
  assert.equal(dshCommand(put(`"${exe}" "one.js" %* & del x\r\n`,'bad.cmd'),{}),null)
  assert.equal(dshCommand(put(`"${exe}" "one.js" %*\r\n"${exe}" "two.js" %*\r\n`,'two.cmd'),{}),null)
  assert.equal(dshCommand(put('"C:\\gone\\a.exe" "one.js" %*\r\n','gone.cmd'),{}),null)
  assert.equal(dshCommand('dsh.cmd',{}),null)
})

test('plugin commands go through the desktop program where it brings its own entry',windows,t=>{
  const put=place(t)
  const node=put('','next','resources','runtime','node.exe')
  const bin=put('','next','resources','app','node_modules','@deepseek-ai','dsh','lib','bin.js')
  const cmd=put(`@echo off\r\n"${node}" "${bin}" %*\r\n`,'next','resources','runtime','cli','bin','dsh.cmd')
  assert.deepEqual(dshDesktopCommand(cmd,{}),dshCommand(cmd,{}))
  const own=put('','next','resources','app','lib','desktop-cli.js')
  assert.deepEqual(dshDesktopCommand(cmd,{}),{file:node,args:[own],env:{}})
  assert.deepEqual(dshCommand(cmd,{})?.args,[bin],'conversations keep the launcher as it is')
})
