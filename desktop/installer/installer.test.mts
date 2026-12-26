import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// The installer is a Windows NSIS script, so its words cannot be run here. These checks read the script itself:
// every word shown to people must come from a LangString that exists for every installer language, Chinese keeps
// its exact wording, English has no Chinese and calls the product Pivoom, and nothing is typed straight into the
// script again.
const { OWNED } = createRequire(import.meta.url)('../data-location.cts') as import('../data-location.cts').DataLocationModule
const here = path.dirname(fileURLToPath(import.meta.url))
const desktop = path.resolve(here, '..')
const root = path.resolve(desktop, '..')
const mainScript = path.join(here, 'installer.nsh')

// The Chinese words the installer showed before it learned English. They must stay word for word.
const ORIGINAL_ZH = [
  '枢间正在运行，要先关掉才能继续。$\\r$\\n$\\r$\\n成员手上的事会停下，聊天记录不受影响。',
  '要把聊天记录和设置也一起删掉吗？$\\r$\\n$\\r$\\n选「否」会留着，以后重装还能接着用。选「是」就找不回来了。',
  '枢间会装到下面这个文件夹里。想换地方就点「浏览」，会在你选的位置新建一个 ${APP_FILENAME} 文件夹。',
  '在桌面放一个快捷方式',
  '加到开始菜单',
  '枢间装好了',
  '点「完成」关闭这个窗口。',
  '现在打开枢间',
  '卸载(&U)',
  '卸载枢间',
  '点「卸载」就开始。枢间还开着的话，会先关掉它。$\\r$\\n$\\r$\\n聊天记录和设置要不要一起删，等下会问你。',
  '枢间卸载好了',
  '枢间',
  '枢间 ${VERSION}',
]

// NSIS language switches, as written in a LangString line, for each locale pack.mjs asks for.
const LANG_TOKENS: Record<string, string[]> = {
  zh_CN: ['zh_cn', 'simpchinese', 'chinese', 'prchinese', 'lang_simpchinese', 'lang_chinese', 'lang_prchinese', '2052'],
  en_US: ['en_us', 'english', 'lang_english', '1033'],
}
const localeOf = (token: string) => {
  const cleaned = token.replace(/^\$\{|\}$/g, '').toLowerCase()
  for (const [locale, tokens] of Object.entries(LANG_TOKENS)) if (tokens.includes(cleaned)) return locale
  return null
}

// What the installer languages are comes from pack.mjs, so adding one there requires its words here too.
function installerLanguages() {
  const text = fs.readFileSync(path.join(desktop, 'tools', 'pack.mjs'), 'utf8')
  const list = text.match(/installerLanguages\s*:\s*\[([^\]]*)\]/)
  assert.ok(list, 'pack.mjs has installerLanguages')
  const languages = [...list[1].matchAll(/['"]([^'"]+)['"]/g)].map((match) => match[1])
  assert.ok(languages.length >= 2, 'the installer offers more than one language')
  assert.ok(languages.includes('zh_CN') && languages.includes('en_US'), 'Chinese and English are both offered')
  return languages
}

// A line without its "; comment", keeping semicolons that are inside a quoted string.
function stripComment(line: string) {
  let quote: string | null = null
  for (let i = 0; i < line.length; i++) {
    const char = line[i]
    if (quote) {
      if (char === '$' && line[i + 1] === '\\') { i += 2; continue }
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue }
    if (char === ';') return line.slice(0, i)
  }
  return line
}

const LANGSTRING = /^\s*LangString\s+(\S+)\s+(\S+)\s+(["'`])(.*)\3\s*$/i
const INCLUDE = /^\s*!include\s+(?:\/[Nn][Oo][Nn][Ff][Aa][Tt][Aa][Ll]\s+)?"?([^"\s]+)"?/i

// The script and any local .nsh it pulls in. Included files shipped by NSIS or electron-builder are not here.
function readScripts(file: string, seen = new Set<string>()): string[] {
  const full = path.resolve(file)
  if (seen.has(full) || !fs.existsSync(full)) return [...seen]
  seen.add(full)
  const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/)
  for (const line of lines) {
    const include = stripComment(line).match(INCLUDE)
    if (!include) continue
    const target = path.resolve(path.dirname(full), include[1].replace(/\\/g, path.sep))
    if (fs.existsSync(target)) readScripts(target, seen)
  }
  return [...seen]
}

function parse() {
  const files = readScripts(mainScript)
  const strings = new Map<string, Map<string, string[]>>() // key -> Map(locale -> [values])
  const duplicates: string[] = []
  const unknown: string[] = [] // LangString lines whose language switch the test does not know
  const code: { where: string, line: string }[] = [] // lines outside LangString declarations, comments removed
  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
    lines.forEach((raw, index) => {
      const line = stripComment(raw)
      const where = `${path.relative(root, file)}:${index + 1}`
      const declared = line.match(LANGSTRING)
      if (declared) {
        const [, key, token, , value] = declared
        const locale = localeOf(token)
        if (!locale) { unknown.push(`${where}: ${line.trim()}`); return }
        const byLocale = strings.get(key) ?? new Map<string, string[]>()
        const values = byLocale.get(locale) ?? []
        if (values.length > 0) duplicates.push(`${key} ${locale} at ${where}`)
        values.push(value)
        byLocale.set(locale, values)
        strings.set(key, byLocale)
        return
      }
      code.push({ where, line })
    })
  }
  return { files, strings, duplicates, unknown, code }
}

const normalizeZh = (text: string) => text.replace(/^STR:/, '').replace(/\$\{APP_FILENAME\}/g, 'Pivoom')
const hasHan = (text: string) => /\p{Script=Han}/u.test(text)

// NSIS falls back to the first language when the system speaks none of the installer's languages.
test('English comes first, so a system with neither installer language shows English', () => {
  assert.equal(installerLanguages()[0], 'en_US', 'English is the first installer language')
})

test('every language the installer offers has a string for every key', () => {
  const { strings, duplicates, unknown } = parse()
  const languages = installerLanguages()
  for (const language of languages) {
    assert.ok(LANG_TOKENS[language], `no NSIS language switch is known for ${language}; add it to this test`)
  }
  assert.deepEqual(unknown, [], 'every LangString names a language this test knows')
  assert.deepEqual(duplicates, [], 'no key is defined twice for the same language')
  assert.ok(strings.size > 0, 'installer.nsh defines LangString entries for its words')
  const missing: string[] = []
  for (const [key, byLocale] of strings) {
    for (const language of languages) {
      const values = byLocale.get(language)
      if (!values || values.length === 0) missing.push(`${key} is missing ${language}`)
    }
  }
  assert.deepEqual(missing, [], 'every LangString has every installer language')
})

// Quoted text the script needs that nobody reads. Anything else in quotes must be a LangString, so a hardcoded word
// in Chinese or English fails; a new path or switch has to be added here on purpose.
const NOT_WORDS = new Set([
  'getProcessInfo.nsh', '\\', '" --quit', '\\Pivoom', '\\Pivoom\\data-location.path', '\\Pivoom\\data-location.json', '\\Pivoom-Setup\\Pivoom', '\\Pivoom-Setup', 'STR:', 'open', 'StartApp',
  'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)', '1',
  '$\\r', '$\\n', '\\', ...OWNED,
])
// Lines that put words in front of people: each must take its text from a $(key).
const SHOWS_WORDS = /^\s*(?:Name|Caption|SubCaption|BrandingText|DetailPrint|MessageBox|!define\s+(?:\/\w+\s+)*(?:PRODUCT_NAME|MUI_\w*(?:TEXT|TITLE)\w*))\s/i

test('every word the installer shows comes from a LangString, never typed in directly', () => {
  const { strings, code } = parse()
  // No Chinese may stay in the script outside a LangString.
  const hardcoded = code.filter(({ line }) => hasHan(line)).map(({ where, line }) => `${where}: ${line.trim()}`)
  assert.deepEqual(hardcoded, [], 'Chinese shown to people must come from a LangString, not be typed into the script')
  // Nor may English (or any other word) be typed straight into a quoted string.
  const typed: string[] = []
  for (const { where, line } of code) {
    const quoted = [...line.matchAll(/"([^"]*)"|'([^']*)'|`([^`]*)`/g)].map((match) => match[1] ?? match[2] ?? match[3])
    const rest = quoted.map((text) => text.replace(/\$\([^)]*\)|\$\{[^}]*\}|\$\w+/g, '').replace(/^"\\(?=")/, '').trim())
    if (rest.some((text) => text && !NOT_WORDS.has(text))) typed.push(`${where}: ${line.trim()}`)
    else if (SHOWS_WORDS.test(line) && !/\$\([^)]+\)/.test(line)) typed.push(`${where}: ${line.trim()}`)
  }
  assert.deepEqual(typed, [], 'words shown to people must come from a LangString, in Chinese or English')
  // Every $(key) the script uses must have a LangString. $(^Name) and the like are NSIS's own built-in strings.
  const used = new Map<string, string>()
  for (const { where, line } of code) {
    for (const match of line.matchAll(/\$\(([^)\s]+)(?:\s[^)]*)?\)/g)) {
      if (match[1].startsWith('^')) continue
      if (!used.has(match[1])) used.set(match[1], where)
    }
  }
  const undefinedKeys = [...used].filter(([key]) => !strings.has(key)).map(([key, where]) => `${key} used at ${where}`)
  assert.deepEqual(undefinedKeys, [], 'every string key the installer shows is defined')
  assert.ok(used.size > 0, 'the installer uses its LangString words')
})

test('the Chinese words stay exactly as they were', () => {
  const { strings } = parse()
  const expected = new Set(ORIGINAL_ZH.map(normalizeZh))
  const zh = [...strings].flatMap(([key, byLocale]) => (byLocale.get('zh_CN') ?? []).map((value) => ({ key, value })))
  assert.ok(zh.length > 0, 'there are Chinese LangStrings')
  const changed = zh.filter(({ value }) => !expected.has(normalizeZh(value)))
    .map(({ key, value }) => `${key}: ${value}`)
  assert.deepEqual(changed, [], 'a Chinese string differs from the wording used before')
  const present = new Set(zh.map(({ value }) => normalizeZh(value)))
  const lost = [...expected].filter((value) => !present.has(value))
  assert.deepEqual(lost, [], 'every Chinese wording that was shown before is still there')
})

test('English is English, and the product is Pivoom', () => {
  const { strings } = parse()
  const problems: string[] = []
  for (const [key, byLocale] of strings) {
    const zh = byLocale.get('zh_CN') ?? []
    const en = byLocale.get('en_US') ?? []
    en.forEach((value, index) => {
      if (!/[A-Za-z]/.test(value)) problems.push(`${key}: English text has no words: ${value}`)
      if (hasHan(value)) problems.push(`${key}: English text has Chinese: ${value}`)
      if (/\b(?:shu\s*jian|shujian)\b/i.test(value)) problems.push(`${key}: English uses a romanized name: ${value}`)
      const zhText = zh[index] ?? zh[0] ?? ''
      if (zhText.includes('枢间') && !value.includes('Pivoom')) problems.push(`${key}: English does not say Pivoom: ${value}`)
      if (value === zhText) problems.push(`${key}: English is the Chinese text: ${value}`)
    })
  }
  assert.deepEqual(problems, [])
})

test('uninstalling takes the same entries as moving the data does', () => {
  const { code } = parse()
  assert.deepEqual(code.flatMap(({ line }) => /^\s*!insertmacro PIVOOM_OWN "([^"]+)"/.exec(line)?.[1] ?? []), OWNED)
})

test('installing and uninstalling still do what they did', () => {
  const { files } = parse()
  const script = fs.readFileSync(mainScript, 'utf8')
  const kept = [
    '!macro customCheckAppRunning', '${isUpdated}', '--quit', 'Sleep 500', 'IntOp $R1 $R1 + 1',
    '${if} $R1 > 12', '!insertmacro _CHECK_APP_RUNNING',
    '!macro customUnInstall', 'FileReadUTF16LE $R1 $R0', 'Delete "$R0\\${NAME}"', 'RMDir /r "$R0\\${NAME}"', 'RMDir "$APPDATA\\Pivoom"', 'SetShellVarContext current', 'keepData:',
    '!macro preInit', 'RMDir "$TEMP\\Pivoom-Setup\\Pivoom"', 'RMDir "$TEMP\\Pivoom-Setup"',
    '!macro customPageAfterChangeDir', 'Page custom ownFolder', '${GetFileName} $INSTDIR $0', 'MUI_PAGE_DIRECTORY',
    '${NSD_CreateCheckbox}', '${NSD_Check}', 'WinShell::UninstShortcut', 'CreateShortCut', 'SHChangeNotify',
    '!macro customFinishPage', 'StdUtils.ExecShellAsUser', 'MUI_PAGE_FINISH', 'MUI_FINISHPAGE_RUN',
    '!macro customInit', 'Call ownFolder', '!macro customUnWelcomePage', 'MUI_UNPAGE_WELCOME',
    '!macro customUninstallPage', '!macro customHeader', 'AllowRootDirInstall true', '!macro customInstallMode',
    'StrCpy $isForceCurrentInstall "1"',
  ]
  const missing = kept.filter((piece) => !script.includes(piece))
  assert.deepEqual(missing, [], 'the installer keeps its setup and removal steps')
  // One question before removing a running app, one about keeping data.
  assert.equal((script.match(/\bMessageBox\b/g) ?? []).length, 2, 'still exactly two questions')
  assert.ok(script.includes('/SD IDOK') && script.includes('/SD IDNO'), 'both questions keep their safe defaults')
  assert.equal((script.match(/MB_YESNO\|MB_ICONQUESTION\|MB_DEFBUTTON2/g) ?? []).length, 1)
  assert.ok(files.length >= 1)
})
