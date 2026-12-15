import test from 'node:test'
import assert from 'node:assert/strict'
import { nativePath } from './platforms.mjs'

test('a folder named as a URL path is the same folder Windows names', () => {
  assert.equal(nativePath('/D:/%E6%95%B0%E6%8D%AE/sessions/x', true), 'D:\\数据\\sessions\\x')
  assert.equal(nativePath('/C:/work/a/b', true), 'C:\\work\\a\\b')
  assert.equal(nativePath('D:\\data\\sessions\\x', true), 'D:\\data\\sessions\\x')
  assert.equal(nativePath('/srv/a/b', true), '/srv/a/b', 'not a drive: left as it is')
  assert.equal(nativePath('/D:/a', false), '/D:/a', 'only on Windows')
  assert.equal(nativePath('/D:/bad%E4', true), '/D:/bad%E4', 'broken escape: left as it is')
  assert.equal(nativePath(undefined, true), undefined)
})
