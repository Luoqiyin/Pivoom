// Reads the one session the user selected. A missing, broken or expired selection means "no bound
// member"; it must never keep the core, and with it the lobby, from starting.
'use strict'

const fs = require('node:fs')
const path = require('node:path')

const FIELDS = ['executable', 'cwd', 'session_ref', 'member_id', 'display_name', 'space_id', 'purpose', 'binding_rev', 'policy_rev', 'expires_at', 'exclusive', 'domain']

function readBinding(file, now = Date.now()) {
  if (!file) return null
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'))
    const ok = FIELDS.every((key) => raw[key] !== undefined) && raw.exclusive === true &&
      path.isAbsolute(raw.executable) && path.isAbsolute(raw.cwd) && Date.parse(raw.expires_at) > now
    return ok ? Object.fromEntries(FIELDS.map((key) => [key, raw[key]])) : null
  } catch { return null }
}

module.exports = { readBinding }
