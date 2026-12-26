// Builds the Windows installer: node desktop/tools/pack.mjs [--dir]   (--dir stops at the unpacked app)
// Result in desktop/out/dist. Copies the app's files into a clean folder first, so only those can end up inside.
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { appFiles } from './app-files.mjs'

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const root = path.resolve(desktop, '..')
const out = path.join(desktop, 'out')
const stage = path.join(out, 'app')
const about = JSON.parse(fs.readFileSync(path.join(desktop, 'package.json'), 'utf8'))
const require = createRequire(path.join(desktop, 'package.json'))

// An .ico is a list of pictures; Windows takes PNG inside. Our small sizes are drawn for themselves, so none is scaled.
function icon(files) {
  const pictures = files.map((file) => fs.readFileSync(file))
  const head = Buffer.alloc(6 + 16 * pictures.length)
  head.writeUInt16LE(1, 2)
  head.writeUInt16LE(pictures.length, 4)
  let offset = head.length
  pictures.forEach((data, index) => {
    const at = 6 + 16 * index
    head.writeUInt8(data.readUInt32BE(16) % 256, at)
    head.writeUInt8(data.readUInt32BE(20) % 256, at + 1)
    head.writeUInt16LE(1, at + 4)
    head.writeUInt16LE(32, at + 6)
    head.writeUInt32LE(data.length, at + 8)
    head.writeUInt32LE(offset, at + 12)
    offset += data.length
  })
  return Buffer.concat([head, ...pictures])
}

// The pages load bundles, which are built, never committed.
require('./tools/build-ui.cts').buildSync()
fs.rmSync(stage, { recursive: true, force: true })
fs.rmSync(path.join(out, 'dist'), { recursive: true, force: true })
for (const file of appFiles(root)) {
  fs.mkdirSync(path.dirname(path.join(stage, file)), { recursive: true })
  fs.copyFileSync(path.join(root, file), path.join(stage, file))
}
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({
  name: about.name, productName: about.productName, version: about.version, description: '枢间', author: 'Pivoom',
  license: about.license, main: 'desktop/main.cts',
}, null, 2))
fs.writeFileSync(path.join(out, 'app.ico'), icon([16, 32, 48, 256].map((size) => path.join(desktop, 'assets', 'png', `app-icon-${size}.png`))))

const electronHome = path.dirname(require.resolve('electron/package.json'))
const electron = path.join(electronHome, 'dist')
// Electron fetches its program the first time it is started, which on a fresh copy may not have happened yet.
if (!fs.existsSync(path.join(electron, 'version'))) execFileSync(process.execPath, [path.join(electronHome, 'install.js')], { stdio: 'inherit' })
const unpacked = process.argv.includes('--dir')
const config = {
  appId: 'com.pivoom.desktop',
  productName: about.productName,
  electronVersion: fs.readFileSync(path.join(electron, 'version'), 'utf8').trim(),
  electronDist: electron,
  directories: { app: stage, output: path.join(out, 'dist'), buildResources: path.join(desktop, 'installer') },
  files: ['**/*'],
  asar: true,
  // The plugins are copied out into Claude Code and DSH by plain file copies and other programs, which cannot read an archive.
  asarUnpack: ['claude-plugins/**', 'dsh-plugins/**'],
  // Nothing outside this repository is inside: there are no packages to collect or rebuild.
  beforeBuild: async () => false,
  // Electron's own sample app, which would start if ours were missing.
  afterPack: async ({ appOutDir }) => fs.rmSync(path.join(appOutDir, 'resources', 'default_app.asar'), { force: true }),
  publish: null,
  electronLanguages: ['zh-CN', 'en-US'],
  // The program runs the app and nothing else: not as a plain Node, not with switches from the environment.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
  },
  win: { target: [{ target: 'nsis', arch: ['x64'] }], icon: path.join(out, 'app.ico') },
  nsis: {
    oneClick: false,
    perMachine: false,
    selectPerMachineByDefault: false,
    allowElevation: false,
    packElevateHelper: false,
    allowToChangeInstallationDirectory: false, // the page for it is in installer.nsh
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: '枢间',
    uninstallDisplayName: '枢间 ${version}',
    artifactName: 'Pivoom-Setup-${version}.${ext}',
    installerLanguages: ['en_US', 'zh_CN'],
    differentialPackage: false,
    include: path.join(desktop, 'installer', 'installer.nsh'),
    installerSidebar: path.join(desktop, 'installer', 'side.bmp'),
    uninstallerSidebar: path.join(desktop, 'installer', 'side.bmp'),
  },
}
process.env.CSC_IDENTITY_AUTO_DISCOVERY = 'false' // not signed yet
const { build } = require('electron-builder')
await build({ projectDir: desktop, config, win: [unpacked ? 'dir' : 'nsis'], x64: true, publish: 'never' })
