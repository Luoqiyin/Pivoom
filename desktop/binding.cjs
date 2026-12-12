// Reads the sessions the user selected: one object or a list. A broken entry is left out and the rest still work.
// An expired one still goes to the core, which keeps the space open and reports why.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const FIELDS = ['executable', 'cwd', 'session_ref', 'member_id', 'display_name', 'space_id', 'purpose', 'binding_rev', 'policy_rev', 'expires_at', 'exclusive', 'domain']

const valid = (raw) => raw && FIELDS.every((key) => raw[key] !== undefined) && raw.exclusive === true &&
  path.isAbsolute(raw.executable) && path.isAbsolute(raw.cwd) && !Number.isNaN(Date.parse(raw.expires_at))

function readBindings(file) {
  if (!file) return []
  try {
    return [JSON.parse(fs.readFileSync(file, 'utf8'))].flat().filter(valid)
      .map((raw) => ({ platform: raw.platform || 'agy', ...Object.fromEntries(FIELDS.map((key) => [key, raw[key]])) }))
  } catch { return [] }
}

module.exports = { readBindings }
