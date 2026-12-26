# Pivoom model choices and provider-aware usage

> 子系统说明，最后核对 2026-12-26。本文记录模型目录、选择与用量读数的设计边界，不是安装或账户开通指南。实际可选项来自各平台当时返回的目录；桌面壳、凭据存储和插件均有后续改动时，以当前源码、[core/README.md](README.md) 与 [docs/README.md](../docs/README.md) 为准。

This feature is core/shared-only. The desktop transport and settings UI belong
to the shell workstream (`ModelCoreCalls` in `shared/bridge.mts` describes the
three HTTP calls).

## HTTP / wire

All routes require the normal read/write bearer token and `X-Pivoom-Instance`.

| Call | Route | Meaning |
| --- | --- | --- |
| `getMemberModels` | `GET /api/v2/members/:member_id/models?space_id=&refresh=1` | Catalog advertised by the platform, effective choice, member default, room override and last platform-reported actual use. |
| `setMemberModel` | `POST /api/v2/members/:member_id/models` with `{model, effort?, provider?, space_id?, refresh?}` | With `space_id` sets only that room; without it sets the member default. `model:null` clears that layer. Unavailable model/effort returns 409 `model_unavailable` / `effort_unavailable` and leaves the previous value intact. |
| `getMemberUsage` | `GET /api/v2/members/:member_id/usage?space_id=&refresh=1` | Reads usage for the effective model → provider → account. `kind` is `windows`, `balance`, `metered` or `unknown`; unknown has `reason` and never a numeric zero. |

Choices live in `<data_dir>/models.json`, written atomically. Resolution is
room override → member default → platform default. A process that runs with
the model layer never writes Codex/Claude/Antigravity/DSH user config. The
adapter wrapper in `adapters.mjs` reads the effective choice before each turn;
`native.mjs` and `shared-approvals.mts` are not edited. `dispatch.mjs` has one
small guard: a balance-backed stop for the exact member/room is checked before
the legacy platform-wide percentage guard.

- Codex: `thread/resume` override `model`/`modelProvider`/`config.model_reasoning_effort`;
  reported `resumed.model` and `modelProvider` are checked, mismatch is
  `model_apply_failed`.
- Claude Code: launch-time `--model` / `--effort`, then stream control
  `set_model` before the next user message when the choice changed.
- Antigravity and DSH: ACP `configOptions`; `session/set_config_option` with
  `configId` `model` or the platform's own level option (`reasoning_effort`, or
  `thought_level` on Antigravity). Values are the opaque values the platform
  advertised, not decoded or guessed.

Desktop conversations take the choice too:

- Claude desktop: for Pivoom's own turn only; the person's turns keep theirs.
- DSH desktop: the conversation itself is changed, before the message goes in.
- Antigravity desktop: goes with the send and stays with that conversation. A
  level alone is combined with the model the conversation last used.

The panel and the quota side read the conversation the member will really use,
also after a restart, before its first turn. What the command line reported is
not shown for a desktop conversation. DSH's command line names a model together
with its provider, its desktop apart; both are kept as provider and model.

DSH's automation profile does not know the providers a person added in DSH's
settings (they are kept in the desktop profile). Pivoom hands those entries to
its own starts as one more `--patch`; keys stay in DSH's credential store.

An effort can be chosen without a model (`model:null` with `effort`). On DSH
and Antigravity desktop, a choice that cannot be applied does not hold back
the message.

If a platform refuses an override, that room/member layer is withdrawn and the
turn fails with `model_apply_failed`; the next turn follows the lower layer or
platform default again. Observation of actual use is evidence and never saved
as a preference. Catalog discovery never sends a model turn. Failures return a
reason and leave chatting usable. A manual refresh failure may show the last
known list marked `cached:true` with the error reason, never as fresh data.

## Usage rules

`UsageService` is the new account-aware reader. The legacy platform-level
`quota.mjs` remains for old callers; its built-in subscription number is used
only when the selected provider is that subscription.

- Built-in subscription (OpenAI on Codex, Anthropic on Claude, Antigravity):
  existing credential-free `readQuota` readers, `source:'platform_subscription'`.
- DeepSeek official: `GET https://api.deepseek.com/user/balance`, balance by
  currency exactly as returned.
- OpenRouter: `GET https://openrouter.ai/api/v1/credits`,
  `balance = total_credits - total_usage`, USD, no conversion between currencies.
- OpenCode Go: `GET https://opencode.ai/inference/go/v1/usage`, rolling five-hour /
  week / month windows. Response names have varied; unknown shapes give
  `provider_shape_unknown`, not zero. A key no Go plan covers (403) gives
  `subscription_required`.
- Other providers: `provider_usage_unavailable`. Never substitute another
  provider's number.

**A key of the user's own:** off until the user puts one in (`usage.key`, from the shell only, never over HTTP). It is typed
into the shell's own window, stored encrypted by the system (`desktop/usage-keys.cts`), held by core in memory and sent
only to that provider's usage address. `MemberUsageView.key` says `missing` or `set`, never the key.

**Credential opt-in:** default off. Core reads only environment variables
already supplied to it, never a token file. Set `PIVOOM_USAGE_OPT_IN=1` and,
only for the provider you want, `OPENROUTER_API_KEY`, `DEEPSEEK_API_KEY` or
`OPENCODE_GO_API_KEY` (the key Agent HUD reads for OpenCode), or the legacy
`OPENCODE_API_KEY` alias. The value is held in memory for that provider request only:
OpenRouter's key is sent as a Bearer header only to openrouter.ai, DeepSeek's to
api.deepseek.com, OpenCode's to opencode.ai; redirects are refused. Results
contain only the provider name, optional account label (currently null), kind,
numbers, observation time and source. Credentials are not logged, persisted,
put in cache keys (only a one-way digest distinguishes accounts) or returned.
Clearing the opt-in removes credential use; cached provider readings disappear
with the process.

The cache key is platform + provider + account digest. Thus members on the same
account share one reading, and switching provider/model never reuses the old
account's reading. `refresh=1` bypasses the 30 second usage cache.

`UsageService({balanceLimits})` computes `MemberUsageView.stop` only for a
balance-backed provider and a user-set `{amount,currency}` matching that
balance. No threshold is set by default. The host refreshes account usage on
the existing 60-second timer and immediately after a model change; `forget`
clears any old stop before the new provider is read. `Dispatch.quotaBlocked`
checks that exact member/room stop.

User thresholds now have a core API and persistence:
`GET /api/v2/usage/limits` returns `{balance_limits}`, and
`POST /api/v2/usage/limits` with `{provider:'openrouter'|'deepseek', amount,
currency}` sets a threshold; `amount:null` removes it. They are stored
atomically in `<data_dir>/usage-limits.json`, survive restart, and are applied
to already-cached balance readings; changing them clears derived stop flags
and refreshes account usage. Invalid provider/amount/currency is
`invalid_input`. The desktop settings control that calls these two routes is
still shell-owned.

Provider attribution is conservative:

- Claude Code with `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`,
  `ANTHROPIC_API_KEY`, `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_USE_VERTEX`
  is not assumed to be Anthropic's subscription: it returns
  `provider_identity_unverified`, never the subscription windows.
- Antigravity maps `gemini-*` to the `Gemini Models` pool and
  `claude-*`/`gpt-*`/`codex-*` to `Claude and GPT`; unknown families return
  `provider_group_unresolved`. The legacy quota cache is keyed by executable
  and group, so one pool cannot satisfy another.

## Round two: desktop DSH, local meter, Claude plugin boundary

- **DSH desktop (plugin 0.2.0):** `pivoom-dsh-host` advertises
  `session_model_select`, `modelCatalog`, `getModel` and `selectModel`.
  Catalog comes from the injected official `llm` service (`listProviders`,
  `listModels`, `resolveModelInfo`). Selection calls only the live Agent's
  `model.select({provider,model,reasoningEffort?})`; it never calls the
  controller's default-saving `selectModel`. The RPC reads
  `agent.model.recordedSelection()` back and fails `model_readback_failed` if
  it does not match. Core exposes `desktopModels/setDesktopModel` through
  `DshDesktopTransport` and HTTP `GET|POST /api/v2/desktop/dsh/models`
  (`native_id`, `provider`, `model`, optional `reasoningEffort`). The new
  plugin version must be installed and DSH restarted by the user/shell; this
  branch did not restart a live DSH.
- **DSH/OpenCode usage:** HUD 0.2 reads `OPENCODE_GO_API_KEY` and requests
  `https://opencode.ai/inference/go/v1/usage`. `credentialsFromEnv` now reads that
  variable (legacy `OPENCODE_API_KEY` accepted), only under the same explicit
  opt-in; no token file is read.
- **Local meter:** `UsageMeter` stores `<data_dir>/usage-meter.json` by
  provider → model → calendar day in the computer's own time zone. Only completed
  turns whose platform result carries a safe integer total are added: Claude
  result usage, Codex token-usage last total, and ACP reported `totalTokens`
  or explicitly reported component counters. Context gauges and estimates are
  not billed usage. `getMemberUsage` returns `kind:'metered'` with
  `source:'pivoom_local'`, total/calls, per-model and per-day tokens; it never
  invents currency or cost.
- **Claude desktop plugin boundary:** the installed Claude Code plugin module
  receives hooks (`session.start`, `session.state`, `turn.start`,
  `turn.complete`, `session.end`, approval interception) and `$` helpers for
  fs/env/clock/session info/approval. It receives no `setSessionModel` or
  model service. `setSessionModel` in the application bundle is internal UI
  state, and `mcp__ccd_session_mgmt__set_session_model` is a tool exposed to
  the conversation's assistant, not a plugin hook. Pivoom's desktop plugin
  therefore cannot switch its session model through an official plugin API.
  It can set the model and effort of single steps (`turn.step`), which is how
  the choice reaches Pivoom's own turns since plugin 0.1.4.
