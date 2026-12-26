# Language packs

One folder per language, one JSON file per area. Chinese (`zh`) is the base; every other language has the same areas,
keys and `{placeholders}`. `node tools/build-i18n.mjs` checks that and generates `web/src/i18n/messages.ts` (page and
small windows) and `desktop/messages.cts` (main process, `shell` area only). Never edit the generated files.

- `core`: codes the core hands out. Other areas: every key starts with the name of its area, such as `connect.title`.
- Write whole sentences with placeholders. Never build a sentence from pieces: word order differs between languages.
- Page code: `t('area.key', { name })` from `web/src/i18n/index.ts`; `tr(value)` when the value may be a code or a
  person's own text. Fixed words in HTML: `data-t`, `data-t-title`, `data-t-label`, `data-t-hint`, filled by `fillPage()`.
- Main process: `i18n.t('shell.key')` from `desktop/i18n.cts`, inside functions only, since the language is known once
  the app is ready.
- Names of people, rooms, files and platforms, commands, paths and messages are never translated.
- Text for members (what the core sends to a platform) does not belong here.
- `desktop/connect` is the worked example.
