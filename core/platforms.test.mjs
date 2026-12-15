import test from 'node:test'
import assert from 'node:assert/strict'
import { nativePath } from './platforms.mjs'

test('a folder named as a URL path is the same folder Windows names', () => {
  assert.equal(nativePath('/D:/Agent%E4%B8%AD%E6%9E%A2/sessions/x', true), 'D:\\Agent中枢\\sessions\\x')
  assert.equal(nativePath('/C:/Users/a/b', true), 'C:\\Users\\a\\b')
  assert.equal(nativePath('D:\\data\\sessions\\x', true), 'D:\\data\\sessions\\x')
  assert.equal(nativePath('/home/a/b', true), '/home/a/b', 'not a drive: left as it is')
  assert.equal(nativePath('/D:/a', false), '/D:/a', 'only on Windows')
  assert.equal(nativePath('/D:/bad%E4', true), '/D:/bad%E4', 'broken escape: left as it is')
  assert.equal(nativePath(undefined, true), undefined)
})
