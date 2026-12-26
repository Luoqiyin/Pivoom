# Opt-in live transport and CLI checks

These checks are **not** in the default test suite. They only use the caller's isolated/test environment; output is limited to states and counts (no account, token, native session ID, conversation title, or reply text).

## Desktop transports

```
node tools/e2e/desktop-transports.mjs dsh --home <isolated DSH_HOME> [--text ... --request-id ...] [--create ...] [--retry-same] [--allow]
node tools/e2e/desktop-transports.mjs claude --root <isolated or test Claude bridge root> [--text ... --request-id ...] [--retry-same] [--allow]
```

- The desktop app must already be running in the test environment with the Pivoom plugin loaded. The script writes/deletes the normal enable marker in that test bridge/DSH home; never point it at a conversation in use.
- The caller supplies a disposable session/title. Reply length is printed, not reply text. `--allow` is only for an isolated/owned test approval; without it the script never answers native approvals.
- DSH `--home` is the isolated DSH home; the official desktop app/runtime are started separately with a clean environment. Claude `--root` is the bridge host root (`~/.pivoom/claude-host` normally). For an imported Claude conversation the operator must first open that test conversation and type one human sentence; the script reports the read-only wait (`first_message`) until then.

## What this first utility covers

- list conversations; create when supported; send one real request; observe read-only waits and actionable native approval presence; optional isolated test allow; same request-ID retry; switch-off visibility.
- DSH transport: both `nativeApprovals/answerNative` and read-only `nativeWait` interfaces.
- Claude transport: imported first-message read-only hint (`first_message`) and permission/input waits; shared approvals can be observed/answered only when the installed plugin advertises them.

## Still operator-assisted / not automated here

- Native desktop button clicking and visually confirming that the platform dialog was withdrawn. The transport checks only state/count transitions; an operator must confirm the native UI in a real desktop test.

Use the automated core suites for protocol, dedupe, reload and unknown-edge verification. Do not put credentials into these scripts or their environment files.

## CLI flows (live, opt-in)

```
node tools/e2e/cli-flows.mjs claude [--executable FILE] [--allow] [--timeout-ms N]
node tools/e2e/cli-flows.mjs dsh [--executable FILE] [--dsh-home DISPOSABLE_HOME] [--allow] [--timeout-ms N]
```

- Both use a fresh disposable working folder by default and print only phase names, stop reasons (`end_turn` etc.), message character counts, tool-update counts, permission-ask counts/answers, and (Claude only) quota window aliases/percentages/reset presence. No reply text, prompt text, native session ID, cwd, account or credential is printed.
- `claude` selects Claude CLI via the same discovery as the adapter. The default first prompt asks Claude to actually call its Write tool in the disposable folder; `--allow` lets the script select the native `allow` option on that permission request. Without `--allow`, requests are refused. It then starts a **new process** against the same session to check resume, and reports `claudeQuota` observed from Claude's own rate-limit events. Missing quota events print 0 windows rather than inventing a reading.
- `dsh` accepts the shipped launcher (`.cmd` is resolved to its bundled node entry without `cmd.exe`), initializes ACP, creates a disposable session, asks the tool to write in the disposable cwd, then starts a new process and checks `session/resume`. A workspace-write may be allowed by the product without a permission request; the count is reported as observed, not forced. Pass an isolated `--dsh-home` for tests; never point it at the working home when you do not want a new CLI test session there. The CLI must have a usable model/credential configured in the launching environment; scripts never copy/read credential files and print only an RPC error code if it is missing.
- Typical 12-20 live check in disposable environments: Claude new `end_turn`, 1 permission ask answered allow, resume `end_turn`, quota 2 windows; DSH new `end_turn` with tool updates and resume `end_turn`. The DSH probe used its own temporary DSH home and a model key supplied only through environment; that temporary home was removed after the check. Output is diagnostic, not proof of every model/tool choice on every run.

Native desktop button clicking and visually confirming withdrawal still require an operator; these CLI scripts do not claim to automate that GUI step.
