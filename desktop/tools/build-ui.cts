// Bundles the pages' scripts with esbuild: node desktop/tools/build-ui.cts [--watch]
// Each page loads one file from a dist folder next to it. Nothing is minified or hashed, so a bundle reads like its
// sources. The dist folders are built, never committed: an unpackaged shell builds them at start, pack.mjs before
// it collects the app's files.
'use strict'

import type { BuildOptions } from 'esbuild'
const path = require('node:path') as typeof import('node:path')
const fs = require('node:fs') as typeof import('node:fs')
const esbuild = () => require('esbuild') as typeof import('esbuild')

const root = path.resolve(__dirname, '..', '..')

// Source → bundle. The demo page is for review in a browser only; nothing the app starts refers to its bundle.
const PAGES: [stem: string, bundle: string][] = [
  ['web/src/desktop/app', 'web/dist/desktop.js'],
  ['web/src/desktop/demo-entry', 'web/dist/desktop-demo.js'],
  ['desktop/approval/approval', 'desktop/approval/dist/approval.js'],
  ['desktop/connect/connect', 'desktop/connect/dist/connect.js'],
]

// A page's source is .ts once it is migrated, .js until then.
function source(stem: string): string {
  for (const ext of ['.ts', '.js']) if (fs.existsSync(path.join(root, stem + ext))) return path.join(root, stem + ext)
  throw new Error('no source for ' + stem)
}

function options(): BuildOptions[] {
  return PAGES.map(([stem, out]) => ({
    entryPoints: [source(stem)],
    outfile: path.join(root, out),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    charset: 'utf8',
    legalComments: 'none',
    logLevel: 'warning',
  }))
}

// Fast enough to run on every start of an unpackaged shell, so it never shows an old bundle.
function buildSync(): void {
  for (const page of options()) esbuild().buildSync(page)
}

async function watch(): Promise<void> {
  for (const page of options()) {
    const context = await esbuild().context({ ...page, logLevel: 'info' })
    await context.watch()
  }
  console.log('watching; after a change, reload the window to see it')
}

module.exports = { PAGES, buildSync }

if (require.main === module) {
  if (process.argv.includes('--watch')) watch().catch((error) => { console.error(error); process.exit(1) })
  else {
    try { buildSync() } catch { process.exit(1) }
  }
}
