// The demo page for review in a browser: the same UI on invented data. Never part of the installed app.
// The invented core must be in place before the UI starts, and the UI needs desktop.html's body first. Imports run in
// this order, each waiting for the one before. The UI is not imported on demand: in a bundle that would wrap it and
// the modules it shares a cycle with in lazy starters, which then wait on each other for ever.
import './demo-core.js'
import './demo-page.ts'
import './app.ts'
