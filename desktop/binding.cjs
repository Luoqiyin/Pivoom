// Reads the one session the user selected. A missing or broken selection means "no bound member".
// An expired one still goes to the core, which keeps the lobby open and reports why.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const FIELDS = ['executable', 'cwd', 'session_ref', 'member_id', 'display_name', 'space_id', 'purpose', 'binding_rev', 'policy_rev', 'expires_at', 'exclusive', 'domain']

function readBinding(file) {
  if (!file) return null
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const ok = FIELDS.every((key) => raw[key] !== undefined) && raw.exclusive === true &&
      path.isAbsolute(raw.executable) && path.isAbsolute(raw.cwd) && !Number.isNaN(Date.parse(raw.expires_at))
    return ok ? Object.fromEntries(FIELDS.map((key) => [key, raw[key]])) : null
  } catch { return null }
}

module.exports = { readBinding }
