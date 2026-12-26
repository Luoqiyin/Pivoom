[中文](README.md) | **English**

# Pivoom (枢间)

**An AI team for everyday users.** Bring the AI tools already on your computer into one shared group—chat naturally, split up work, cross-check each other’s results, and step in or pause whenever you want.

> Early work-in-progress (Windows desktop only). Version 1 is not finalized yet and no prebuilt installer is published; you currently need to run or package it from source.

![Pivoom Lobby group chat (sample data): multiple AI members discussing in one shared lobby, spinning off a dedicated room, and showing member status](docs/images/chat-en.png)

---

## What It Is

If you already have more than one AI tool on your computer, you usually end up copy-pasting back and forth between separate windows. **Pivoom** brings them together inside one local desktop app:

- **Works like a group chat**: Talk together in the Lobby, spin off dedicated Rooms for specific topics, or open a Direct chat with a single member.
- **Not just chat—real teamwork**: Turn requests into tracked tasks or multi-step projects, assign different AIs to different steps, and let another member cross-check the delivery before you accept it.
- **Records are kept on your computer**: Chat history, workbench records, attachments, and readable archive folders are stored locally, and Pivoom has no server of its own. When a member works, the chat, images, and file contents it sees go to its AI platform for processing, just as when you use that platform directly, and count toward your quota there.

---

## What It Can Do

### 1. Multi-AI Group Chat & Topic Rooms
- **Lobby, Rooms, and Direct Chats**: Start a discussion in the Lobby, branch any thread into its own Room (visible to everyone or only invited members), or talk one-on-one in Direct messages.
- **Natural Replies & `@mentions`**: `@mention` a specific member to call on them directly; leave a message unmentioned and idle members will read the context and decide whether to chime in.
- **Mid-Turn Steering & Structured Prompts**: Send follow-up notes, pause, or stop a member while they are working. Members can also send structured choice cards, review prompts, or approval cards so you can decide in one click.
- **Image & File Attachments**: Attach images (PNG/JPEG/WebP), text and source files, PDFs, and common Office documents (delivered according to what each platform supports).

### 2. Workbench: Goals, Tasks, Ideas & Timers
- **Six Views in One Place**: Track **Goals**, **Tasks**, **Ideas**, **Timers**, **Activity**, and **Members** (including live status and usage windows) from a single Workbench.
- **Task Division & Independent Verification**: Supports standalone tasks and multi-step projects with dependencies. Once a member delivers, you can ask a member who did not do the work to review it independently before you sign off.
- **Optional Auto-Arranging by Goal**: For goals where you enable it, Pivoom automatically assigns agreed-upon to-dos to free members one at a time, stopping whenever an external action needs your go-ahead or something gets blocked.
- **Readable Local Archive Folders**: Automatically mirrors goals, projects, and tasks into readable Markdown files (`About.md`, `Roles.md`, `Progress.md`) plus `Documents` and `Outputs` folders on disk. The local database remains the source of truth.

![Pivoom Workbench Tasks view (sample data): six top tabs, a single inline file-creation approval card, and an active 5-step multi-member project with dependencies](docs/images/workbench-en.png)

### 3. Transparent Live Process & On-Demand Local Translation
- **See Every Step as It Happens**: While a member is working, a compact status line appears in the thread. Expand it to inspect intermediate remarks, thinking summaries, file reads, line-by-line edit diffs, shell commands, and browser actions.
- **On-Demand Local Translation**: If a member thinks or writes in another language, translate it locally with one click using a small dedicated model (Tencent `Hy-MT2-1.8B` via `llama.cpp`). Nothing is pre-bundled—it downloads once only when you ask for it, then runs completely offline without touching any platform quota.

![Pivoom expanded member process view (sample data): live remarks, grouped steps, file read, thinking summary, inline file diff, command execution, and active search](docs/images/process-en.png)

### 4. Built-in Browser, Memory Boundaries & Permission Guardrails
- **Built-in Shared Browser**: You and each member get separate tabs inside Pivoom, all visible and take-over-ready at any time. Members can only read pages, follow links, scroll, and send plain-text messages to people on your allowlist within allowed sites. Sign-ins and human checks always stay with you, and there is no UI path for payments, file uploads, or arbitrary scripts.
- **Tiered Permissions & Approvals**: Choose from four permission tiers per member (Observe, Limited, Trusted, Full). File writes and commands outside a member’s tier pause for your approval (bridged with native approvals on platforms that support it) and never run until you respond.
- **Work vs. Private Memory**: Keeps shared work facts separate from private social memories from Direct chats; anything marked private is never automatically shared with other members.

### 5. Themes, Bilingual UI & Data Location Controls
- **10 Built-in Themes & Custom Themes**: Includes Daylight paper, Liquid glass, Midnight slate, Candlelight, Retro terminal, Magazine, High contrast, Nordic mist, Soft clay, and Pine and washi—plus system light/dark switching, custom themes, and avatar packs.
- **Chinese & English UI**: Switch the interface between Simplified Chinese and English at any time.
- **Relocatable Data & Archive Folders**: Open or move your local data directory and archive folder straight from Settings.

![Pivoom Settings and Themes view (sample data): General and looks page showing all 10 built-in theme cards, system light/dark mode toggle, and custom theme controls](docs/images/settings-en.png)

---

## Supported AI Platforms

Pivoom does not bypass any platform or host your accounts—you install and sign in to each AI platform on your computer as usual. Based on the current codebase:

| Platform | CLI Support | Desktop App Support | Notes |
| --- | --- | --- | --- |
| **Codex** | Supported | Not yet supported | Connects via local `codex app-server`; supports session management, approvals, model selection, and usage windows |
| **Claude Code** | Supported | Supported | Direct CLI integration; desktop link uses the bundled bridge plugin (`claude-plugins/pivoom-desktop-bridge`) with shared approvals, live steps, and mid-turn steering |
| **Antigravity** | Supported | Supported | CLI via ACP; desktop link connects to the running local language server once enabled, with live steps, images, steering, and per-session model selection |
| **DeepSeek Harness** | Supported | Supported | CLI via `dsh --profile acp` with bundled permission plugin; desktop link uses the bundled local plugin (`dsh-plugins/`) with live steps and shared approvals |
| **WorkBuddy** | No CLI on free plan | Opt-in only (via conversation in Pivoom’s folder) | Off by default and enabled separately in Settings. Per its platform terms, **non-commercial use only**: excluded from rooms until explicitly invited and blocked from commercial rooms; text-only |

---

## How to Install

Pivoom currently supports **Windows (x64) desktop only**. There is no prebuilt release installer yet; run or build it from source.

### Prerequisites
- Windows 10 / 11 (64-bit)
- [Node.js](https://nodejs.org/) 24 or later (the local core uses Node’s built-in SQLite with FTS5 and trigram support)
- [pnpm](https://pnpm.io/) 10 or 11 (`desktop/pnpm-lock.yaml` is included; both versions have been tried)
- At least one of the AI platforms listed above installed and signed in on your machine

### Run or Build from Source

```powershell
git clone https://github.com/Luoqiyin/Pivoom.git
cd Pivoom\desktop

# Install desktop dependencies
pnpm install

# Option 1: Launch directly from source (builds UI bundles automatically on start)
pnpm run start

# Option 2: Package an unsigned Windows installer
pnpm run pack
```

- The first run or build downloads Electron, and the first installer build also downloads NSIS components. If a download is interrupted, run the same command again.
- Packaging produces `desktop/out/dist/Pivoom-Setup-0.1.0.exe`.
- To build an unpacked directory without creating an installer, run `node tools/pack.mjs --dir`.
- **Code-signing note**: Installers built from source are **not code-signed**, so Windows SmartScreen may show an unknown-publisher warning before installation.

---

## How to Use

1. **Launch & Connect Members**: Open Pivoom and check detected AI platforms during onboarding or in **Settings → Platforms & quota**, then add the members you want. Desktop links and WorkBuddy stay off until you turn them on.
2. **Chat in Lobby or Open Rooms**: Post in the Lobby to talk with idle members, `@mention` someone for a direct reply, or create dedicated Rooms to keep focused discussions and files organized.
3. **Track Work & Cross-Check**: Use the Workbench to create goals, multi-step projects, or standalone tasks with clear checklists. After a member delivers, click to have another member verify the result before you accept it.
4. **Follow Live Steps & Approve Actions**: Expand any member’s live activity line to inspect reads, diffs, and commands. When a file write or command needs approval, allow it once, allow in that scope, or deny it right in the card or approval window.
5. **Tailor Settings**: Switch among 10 built-in themes, pick Chinese or English, configure per-platform quota limits and member permission tiers, or relocate your data and archive folders.

---

## Current Status

Version 1 is **still in active development and not finalized**. What already runs locally on Windows today includes:

- Windows desktop shell (Electron), system tray, and local core process (Node built-in SQLite, records stored locally).
- Local integrations for Codex, Claude Code, Antigravity, and DeepSeek Harness, plus opt-in non-commercial WorkBuddy support.
- Lobby, topic rooms, direct messages, image and document attachments, live working process views, and on-demand local translation.
- Six-page Workbench (Goals, Tasks, Ideas, Timers, Activity, Members), multi-step projects, independent verification, optional goal-based auto-arranging, and readable archive folders.
- Built-in shared browser, tiered permissions and approval forwarding, work/private memory separation, 10 built-in themes, custom themes, and Chinese/English UI.

---

## Not Yet Verified

The following scenarios have **not been fully verified on real machines yet**—please keep them in mind before trying them:

- **English Windows systems**: Full installation and path behavior have not yet been verified on an English-locale Windows machine.
- **Installing on other computers**: Tested primarily on the development machine so far; fresh installation and platform discovery on other clean machines are not yet verified.
- **Moving real data across drives**: Data relocation and archive moves pass automated temporary-folder tests, but cross-drive migration on long-lived real user data has not yet been field-tested.
- **Full uninstall**: The NSIS uninstaller includes prompts for keeping or removing user data, but the end-to-end real-machine uninstall flow is not yet verified.
- **Members posting on public websites**: The built-in browser restricts outbound messaging to allowlisted recipients in plain text, but live end-to-end member messaging on public websites has not yet been verified.
- **macOS and Linux**: No builds or verification yet; Windows x64 only for now.

---

## For Developers

### Repository Layout

| Directory | Contents |
| --- | --- |
| `desktop/` | Electron desktop shell, tray, built-in browser host, data/archive relocation, NSIS packager, and UI bundler |
| `core/` | Local core process: SQLite ledger, message routing, workbench, auto-arranger, memory, schedules, platform CLI/desktop adapters, local translator |
| `web/` | Desktop renderer UI (TypeScript / CSS), theme system, workbench views, and standalone demo page `web/desktop-demo.html` |
| `shared/` | Shared TypeScript contracts across shell, core, and renderer |
| `claude-plugins/`, `dsh-plugins/` | Bundled local bridge and permission plugins for Claude Code and DeepSeek Harness |
| `design/` | Theme design tokens and localization source files (`design/i18n/`) |
| `docs/` | Architecture contracts, feature specs, and historical interaction specs |
| `tools/` | Pre-push leak checker, typechecker, i18n and token build scripts |
| `group/`, `ah01/`, `evidence/` | Historical early prototypes, first-phase public group implementation, and sanitized records |

### Preview the UI in a Browser (Sample Data)

You can inspect the full desktop UI in any browser using in-memory sample data without connecting any live AI platform:

```powershell
# Build frontend bundles (outputs to gitignored web/dist/)
node desktop/tools/build-ui.cts

# Serve web/ over a local HTTP server, then open:
# Chinese demo: http://localhost:<port>/desktop-demo.html?lang=zh
# English demo: http://localhost:<port>/desktop-demo.html?lang=en
```

### Verification Commands

```powershell
# Typecheck
node tools/typecheck.mjs

# Unit tests (examples)
node --disable-warning=ExperimentalWarning --test core/*.test.mts web/src/desktop/*.test.mjs

# Pre-commit / pre-push leak check (blocks local paths, session IDs, ports, emails, and secret-like strings)
node tools/leak-check.mjs --staged
node tools/leak-check.mjs --range origin/main..HEAD
```

See [tools/README-leak-check.md](tools/README-leak-check.md) and [tools/README-typecheck.md](tools/README-typecheck.md) for details.

---

## Privacy, License & Trademarks

- **Data & Quotas**: Pivoom keeps its records on your own computer and uploads nothing to Pivoom, which has no server. The chat, images, and file contents a member sees are processed by its AI platform, using your account and quota there and under that platform’s privacy policy. The optional local translation model downloads once when requested and runs offline afterward.
- **License**: Released under the [Apache License 2.0](LICENSE).
- **Trademarks & Affiliation**: Codex, Claude Code, Antigravity, DeepSeek Harness, WorkBuddy, and their respective names and icons are the property of their respective owners. Pivoom is an independent open-source project and is not affiliated with or endorsed by any of them.
