// Reads the sessions the user selected: one object or a list. A broken entry is left out and the rest still work.
// An expired one still goes to the core, which keeps the space open and reports why.
'use strict'

const fs = require('node:fs') as typeof import('node:fs')
const path = require('node:path') as typeof import('node:path')

const FIELDS = ['executable', 'cwd', 'session_ref', 'member_id', 'display_name', 'space_id', 'purpose', 'binding_rev', 'policy_rev', 'expires_at', 'exclusive', 'domain']

type Raw = Record<string, unknown>

const absolute = (value: unknown) => typeof value === 'string' && path.isAbsolute(value)
const valid = (raw: Raw | null): raw is Raw => Boolean(raw) && FIELDS.every((key) => raw![key] !== undefined) && raw!.exclusive === true &&
  absolute(raw!.executable) && absolute(raw!.cwd) && !Number.isNaN(Date.parse(String(raw!.expires_at)))

function readBindings(file: string | null | undefined): Raw[] {
  if (!file) return []
  try {
    return [JSON.parse(fs.readFileSync(file, 'utf8')) as Raw | Raw[]].flat().filter(valid)
      .map((raw) => ({ platform: raw.platform || 'agy', ...Object.fromEntries(FIELDS.map((key) => [key, raw[key]])) }))
  } catch { return [] }
}

const api = { readBindings }
/** What require('./binding.cts') gives. */
export type BindingModule = typeof api
module.exports = api
