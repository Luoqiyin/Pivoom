import assert from 'node:assert/strict'
import test from 'node:test'
import { parseInline, parseMarkdown, safeUrl, stripMarkdown } from './markdown.js'

test('word-internal underscores stay plain text, while isolated _x_ becomes italic', () => {
  const inline = parseInline('变量 a_b_c 和 foo_bar_baz 不斜体，但 _强调_ 可以')
  assert.equal(inline.some((n) => n.type === 'italic' && n.children[0].value === '强调'), true)
  const plain = inline.filter((n) => n.type === 'text').map((n) => n.value).join('')
  assert.match(plain, /a_b_c/)
  assert.match(plain, /foo_bar_baz/)
})

test('unclosed formatting tokens stay verbatim without swallowing text', () => {
  const text = '**未闭合加粗 `未闭合代码 ~~未闭合删除 [半截链接'
  const ast = parseMarkdown(text)
  assert.equal(ast.length, 1)
  assert.equal(ast[0].type, 'paragraph')
  const flattened = ast[0].lines[0].map((n) => n.value || '').join('')
  assert.equal(flattened, text)
})

test('single line breaks inside a paragraph are preserved', () => {
  const ast = parseMarkdown('第一行\n第二行\n\n第二段')
  assert.equal(ast.length, 2)
  assert.equal(ast[0].type, 'paragraph')
  assert.equal(ast[0].lines.length, 2)
  assert.equal(ast[1].lines.length, 1)
})

test('only http, https and mailto links are allowed; dangerous protocols and raw HTML stay harmless', () => {
  assert.equal(safeUrl('https://pivoom.com'), 'https://pivoom.com')
  assert.equal(safeUrl('mailto:hi@pivoom.com'), 'mailto:hi@pivoom.com')
  assert.equal(safeUrl('javascript:alert(1)'), null)
  assert.equal(safeUrl('file:///C:/Windows/win.ini'), null)
  assert.equal(safeUrl('data:text/html,<h1>x</h1>'), null)

  const inline = parseInline('[坏链](javascript:alert(1)) <script>alert(1)</script> [好链](https://pivoom.com)')
  assert.equal(inline.filter((n) => n.type === 'link').length, 1)
  assert.equal(inline.find((n) => n.type === 'link').url, 'https://pivoom.com')
  assert.match(inline.filter((n) => n.type === 'text').map((n) => n.value).join(''), /<script>alert\(1\)<\/script>/)
})

test('remote image syntax becomes a safe image token rather than loading an img tag', () => {
  const inline = parseInline('看 ![架构图](https://example.com/a.png) 和 ![坏图](javascript:1)')
  const imgs = inline.filter((n) => n.type === 'image')
  assert.equal(imgs.length, 2)
  assert.equal(imgs[0].alt, '架构图')
  assert.equal(imgs[0].url, 'https://example.com/a.png')
  assert.equal(imgs[1].url, null)
})

test('fenced code blocks and tables parse accurately, and unclosed fence keeps original text', () => {
  const md = [
    '```js',
    'const x = "@Claude"',
    '```',
    '',
    '| 名称 | 说明 |',
    '| --- | --- |',
    '| 枢间 | 多房间 |',
  ].join('\n')
  const ast = parseMarkdown(md)
  assert.equal(ast[0].type, 'codeblock')
  assert.equal(ast[0].lang, 'js')
  assert.equal(ast[0].code, 'const x = "@Claude"')
  assert.equal(ast[1].type, 'table')
  assert.equal(ast[1].headers.length, 2)
  assert.equal(ast[1].rows.length, 1)

  const unclosed = parseMarkdown('```js\n没有收尾的代码')
  assert.equal(unclosed[0].type, 'paragraph')
  assert.equal(unclosed[0].lines.length, 2)
})

test('numbers stay as written across blank lines, bullets in between and either sign', () => {
  const [list, ...rest] = parseMarkdown('1. 先看\n   - 路线\n     - 车程\n\n2) 再定\n\n\n3. 出发')
  assert.equal(rest.length, 0)
  assert.deepEqual(list.items.map(({ number, depth }) => [number, depth]), [[1, 0], [null, 1], [null, 2], [2, 0], [3, 0]])
  assert.deepEqual(parseMarkdown('- [x] 好了\n- [ ] 还没\n\n正文').map((block) => block.type), ['list', 'paragraph'])
})

test('signs in sums stay, and a fence may say more than its language', () => {
  assert.deepEqual(parseInline('3*4*5=60').map((node) => node.value), ['3*4*5=60'])
  assert.equal(parseInline('这是*重点*。')[1].type, 'italic')
  const [code, after] = parseMarkdown('```js title="a.js"\n1\n```\n后面')
  assert.deepEqual([code.type, code.lang, after.type], ['codeblock', 'js', 'paragraph'])
  assert.equal(parseMarkdown('|a|b|\n|-|:-:|\n|1|2|')[0].type, 'table')
})

test('stripMarkdown cleans formatting for quotes, search hits, and inbox summaries', () => {
  const out = stripMarkdown('## 结论\n- **优先做** `markdown.js` 见 [官网](https://pivoom.com) ![图](https://a.com/x.png)')
  assert.equal(out, '结论 优先做 markdown.js 见 官网 [图片：图]')
})

test('parseMarkdown caches AST by identical text', () => {
  const a = parseMarkdown('缓存测试 **加粗**')
  const b = parseMarkdown('缓存测试 **加粗**')
  assert.equal(a, b)
})
