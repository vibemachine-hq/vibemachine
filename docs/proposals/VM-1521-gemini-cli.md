# VM-1521: Running VibeMachine on a Google AI Pro/Ultra subscription (Gemini CLI → Antigravity CLI)

Research run `01M9GK51HE0ER8FD5MBTHZZ7RZ`, 2026-12-10. Task: VM-1521 (M14, P2, owner request 2026-12-10). Attempt 1
(run `01M9GJN660NZ1D9DQTP1VR1DAS`) died before it committed anything. This document re-checks that run's findings
from primary sources. Sources were retrieved on 2026-12-10, and excerpts with retrieval notes are in
[`docs/research/vm-1521/sources.md`](../research/vm-1521/sources.md).

No AI provider or CLI was called. The Antigravity CLI binary was not downloaded or run: rule 5 and this run's rules
forbid it. Evidence for its flags and outputs therefore comes from Google's documentation, its changelog and its
release manifest. The owner check in §5 records real output once.

## TL;DR

- **Gemini CLI is a no-go for a subscription.** Since **2026-06-18**, Gemini CLI no longer serves Google AI Pro,
  Google AI Ultra or free personal accounts. Those tiers moved to **Antigravity CLI (`agy`)**. Gemini CLI now serves
  only Code Assist Standard/Enterprise and paid API keys. VibeMachine already covers the API-key path with opencode.
  The owner accepted this reframing (inbox `01M9GJVF2SMX80DQJWKN3PNZ10`).
- **Antigravity CLI `agy -p` is a conditional go.** Google's Antigravity terms and FAQ, as revised on
  **2026-12-01**, explicitly permit three things:
  - running the unmodified CLI in headless mode;
  - calling it "as a tool or subagent from another harness";
  - doing so on a personal plan.

  They forbid three things:
  - using Antigravity OAuth tokens outside the official runtime;
  - repurposing `agy` as a raw model proxy;
  - sharing or pooling one person's entitlement across several users.

  VibeMachine fits these terms if it runs the unmodified `agy` binary with its own login and never touches the token
  itself. The Antigravity account must belong to the person whose work it runs.
- **The other subscription path does not fit.** Google offers a "Google AI Ultra plan in eligible coding agents"
  pilot, and OpenCode is one of the eligible agents. The pilot is Ultra-only and ends 2027-01-09. Its login is bound to
  one machine and must be reconnected every 7 days. Prompts may be used for training. It does not fit run containers.
- **Recommendation:** add the Google subscription as a **`gemini` account of kind `subscription`** that runs on a new
  **`agy` harness**. The login is node-local, like Codex. Five build tasks are filed in M14; the fifth is the owner's
  one-time live check (§5).

## 1. Question

The owner has a Google AI subscription (Pro or Ultra). They want VibeMachine runs to use it the way Claude
(setup-token) and Codex (device login) accounts work. Today Gemini exists only as an **API-key** AI integration:

- provider `gemini`;
- harness opencode (VM-825, VM-1155, VM-1156);
- Vertex is planned separately in VM-1167.

VM-823 chose opencode with API keys and left Gemini CLI out. The task asks five questions:

1. Do the terms allow a personal subscription in headless, automated runs on the owner's own machines?
2. How does the login work, where does the credential live, and how does it reach containers?
3. How do the CLI's non-interactive mode and adapter map onto VibeMachine's adapter contract?
4. What are the quotas, and how are they reported and shown?
5. Which run modes should it serve by default?

## 2. Current state (VibeMachine)

**Providers, kinds and harnesses**
- `PROVIDERS` is `claude, codex, gemini, openrouter` (`packages/shared/src/schemas/common.ts:138`).
- `ACCOUNT_KINDS` is `subscription, api_key` (`packages/shared/src/schemas/account.ts:8`).
- The harness follows the provider: `HARNESS_OF` maps `gemini` to `opencode` (`packages/agent-adapters/src/index.ts:13-22`).
- `gemini` is API-key only:
  - `ACCOUNT_AUTH_ENV.gemini.subscription = []` (`packages/master/src/accounts/service.ts:43-50`);
  - `API_KEY_PROVIDERS` (`service.ts:53`);
  - `nodeLoginProvider()` accepts only Claude and Codex (`service.ts:82-86`).

**Node logins**
- The Codex device login runs `codex login --device-auth` in a throwaway run-image container. It holds the account
  lock exclusively and parses a URL and code from the output (`packages/node/src/login.ts:60-113`). Only Codex is
  accepted (`login.ts:82-88`).
- Claude's `claude setup-token` runs in a pty through `script`, and the token goes to the vault
  (`packages/node/src/setup-token.ts`).
- The web flow is `DeviceLoginDialog` (`packages/web/src/pages/AccountLogins.tsx:201`) and `SetupTokenPromptView`
  (`AccountAddLogin.tsx`).

**Credential delivery**
- `accounts/<id>/` is mounted read-write at `/vibem/account` in a session that holds the account lease. The CLI is
  pointed there with `CLAUDE_CONFIG_DIR` or `CODEX_HOME` (`packages/node/src/data-dir.ts:484-494`).
- The host's own login directories are refused (`data-dir.ts:500-517`).
- Since task 486, sessions on one node share a lease, and device logins lock exclusively (`data-dir.ts:567-588`).
  `VIBEM_ACCOUNT_SHARING=0` turns sharing off (`packages/node/src/capabilities.ts:226`).
- SPEC: §17.30.1 (`docs/SPEC.md:4791`) and §17.44.4. `SPEC.md:6639` still says "one session at a time", which
  predates task 486.

**Adapter contract**
- `ProviderAdapter { command, parse, steer?, userMessage? }` (`packages/shared/src/extensions/provider-adapter.ts:176-193`).
- Events (`:92-170`):
  - `session`, `text`, `tool`;
  - `usage`, `usage_live`;
  - `limit {resetAt, reason: usage|credits}`;
  - `rate_windows {name, utilization, resetsAt}`;
  - `result`, `context`;
  - `error {reason: auth|resume_not_found}`.
- Codex and opencode argv are built in `codex.ts:59-76` and `opencode.ts:141-155`.
- Fixtures live in `packages/agent-adapters/test/fixtures/<harness>/`, and output schemas in `conformance.ts:260`.

**Limits**
- `USAGE_WINDOWS` maps `five_hour` and `weekly` onto provider windows (`packages/shared/src/account-plan.ts:8-11`).
- `accountLimitedUntil` is at `schemas/account.ts:90`.
- `limit` events set `limited` or `exhausted` (`service.ts:1142-1152`).
- The limits probe exists only for Claude and Codex (`packages/master/src/accounts/probe.ts:39-41`;
  `packages/node/src/account-probe.ts`).

**Other surfaces**
- Egress: `PROVIDER_ENDPOINTS.gemini = ['generativelanguage.googleapis.com']` (`packages/shared/src/config/network.ts:12-19`).
- Tools catalog: npm/uv/binary tool specs (`packages/node/src/tools.ts:17-43`). Opencode is `@opencode/cli` (`:85-107`).
- Default run modes for a Gemini integration: `chat`, `research`, `dev` (`AI_DEFAULT_RUN_MODES`,
  `packages/shared/src/schemas/integration.ts:600-608`).

## 3. Findings

### 3.1 Terms: go/no-go

**Gemini CLI: no.**
- The maintainers' announcement (google-gemini/gemini-cli discussion #27274, 2026-05-19) says: "On June 18, 2026,
  Gemini CLI will stop serving requests for Google AI Pro and Ultra". These tiers "are now supported via Antigravity
  CLI".
- The current README says: "Free individual access and Google AI Pro / Ultra (Google One) moved to Antigravity CLI
  on June 18, 2026". It lists Gemini CLI for "Gemini Code Assist Standard / Enterprise … (plus legacy paid API /
  Vertex keys)".
- Latest npm `@google/gemini-cli` is 0.73.0 (Apache-2.0). It is useless for a Google One subscription. For API keys,
  VibeMachine already has opencode, and the README itself says Gemini CLI is "not tuned for the Gemini 4 series".

**Antigravity CLI (`agy`) headless: yes, with conditions.** These are the rules that apply today:

- **Antigravity Additional Terms of Service, "Do not abuse" clause** (antigravity.google/terms, no date on the page):
  > Do not abuse … (a) using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service
  > directly within third-party software, tools, or services outside the official Antigravity runtime; (b) modifying
  > or bypassing the Antigravity runtime, or repurposing the Antigravity harness to act as a raw model proxy for an
  > external agent loop or inference backend; or (c) sharing, pooling, or reselling individual entitlements across
  > multiple users. However, running the unmodified Antigravity harness through its supported interfaces—such as …
  > calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode … —is
  > permitted. Violations may result in suspension of your Antigravity access with an appeal path for re-enablement.
  > This will have no impact on your broader Google account.
- **Antigravity FAQ, "Can I use Antigravity CLI headless mode from another harness or share accounts?"**:
  > Yes, running the unmodified Antigravity CLI in headless mode (`agy -p`)—including calling it as a tool or
  > subagent from another harness—is permitted under our Terms of Service.
- **FAQ, plans:** personal accounts "can use Google Antigravity on any plan, including the free tier". Pro and Ultra
  get the larger quotas (§3.4).

**The FAQ changed recently.** Web Archive snapshots of `antigravity.google/docs/faq` show the change:

- On **2026-11-30 05:16Z** the FAQ entry read "…in third-party coding agents or automate account switching?":
  > Antigravity CLI headless mode (`agy -p`) is intended for direct scripting and CI workflows. Wrapping agy inside
  > third-party coding agents or applications, or automating account rotation, is not supported under consumer plans.
- By **2026-12-01 05:06Z** it had become the permissive text above.

A Google AI Developers Forum reply of 2026-11-20 says a scheduler that dispatches `agy -p` is "not supported under
consumer Google AI Pro or AI Ultra plans". That reply cites the old FAQ, and its author has no staff badge. It is
superseded.

**How VibeMachine meets each rule:**

| Rule | VibeMachine design |
| --- | --- |
| (a) No Antigravity OAuth token used outside the official runtime | VibeMachine never reads, parses, copies into the vault, or sends the token. Only the `agy` binary uses its own sign-in storage, inside the run container. The account dir is a node-local login, never a vault secret. |
| (b) Unmodified runtime, not a model proxy | The official binary from Google's signed manifest (sha512-checked) runs as the whole agent loop with its own tools: VibeMachine hands it a task, like Claude Code or Codex. VibeMachine does not route its own model calls through `agy`. |
| (c) No sharing or pooling across users | The account belongs to one person, the owner. VibeMachine has no multi-user installs with shared accounts today. The account form must say that the account is personal, and that projects run for other people must not use it. |
| Account rotation (removed from the FAQ on 2026-12-01, but forbidden the day before) | Owner decision 2026-12-10 (Q1 answered (b), VM-1527): several `gemini` subscription accounts are allowed and used in the normal account order like Claude/Codex. The risk that the old FAQ text returns stays with the "terms last checked" date of VM-1525. |
| Data use: "We use Interactions to evaluate, develop, and improve … Google employees and contractors may access, view, review and use Interactions" (Terms; telemetry off does not fully stop it) | The account form must make this visible: consumer-plan runs send repository code to Google under consumer data terms. Whether that needs a per-project opt-in is open question Q2. |

**Verdict: GO**, under four conditions:

1. Only the unmodified `agy` binary runs.
2. The token stays inside `agy`'s own storage.
3. The account is personal (several of the owner's accounts may rotate: Q1, owner decision 2026-12-10).
4. The owner accepts the data terms.

**Risk:** this permission is ten days old and was reversed once in November. The docs task (VM-1525) adds a
"terms last checked" note to the SPEC. The adapter fails closed on an account suspension (§3.4).

### 3.2 Auth: login, storage, delivery

**Sign-in.** Interactive `agy` asks for a login method, "Google OAuth for a personal Google Account". The CLI also
has a **Remote SSH OAuth flow** (Antigravity docs, "Authenticate", CLI tab):

> The CLI detects the SSH environment and prints a unique, secure authorization URL. Copy this URL and paste it into a
> web browser on your local machine. … The browser displays a unique alphanumeric authorization code. Copy this code,
> return to your remote SSH terminal, and paste it into the prompt.

This is a **URL plus pasted code** flow: the owner pastes the code back. Codex's device flow is a code the owner
types at the provider. For VibeMachine, `agy` runs in a pty in the throwaway login container, like `setup-token.ts`.
The node reports the URL, the web dialog takes the code, and the node writes it to the pty.

First launch may also show screens the driver must get through:

- terms and data-use confirmation;
- the Gemini CLI migration checklist (`gcli-migration`);
- trust-workspace prompts.

The login task records this prompt sequence once with the owner and keeps it as a pty transcript fixture.

**Storage.** By default the token is in the OS keyring (Linux secret-service over D-Bus), per the troubleshooting
page. Containers have no D-Bus session. The CLI changelog entry for **v1.1.4 (after 2026-07-16)** covers this case:

> Fixed repeated sign-in prompts on Linux caused by the OS keyring: the CLI now bypasses the keyring when no D-Bus
> session bus is present (headless hosts and containers) … .

A later entry says agy "falls back to file-based token storage". Another says it saves refreshed OAuth tokens
automatically.

In a run container, the login therefore lives in **files under `$HOME/.gemini/`**, and agy rotates and rewrites them
itself. The documented paths are:

- settings: `~/.gemini/antigravity-cli/settings.json`;
- MCP config: `~/.gemini/config/mcp_config.json`;
- updater: `~/.gemini/antigravity-cli/updater/`.

The token file's name is **not documented**. The login task finds it by listing file names after the owner's login,
never their contents.

No env var such as `CODEX_HOME` moves the config dir. The only documented auth env vars are `AGY_ADC_AUTH` (Google
Cloud ADC), `GEMINI_API_KEY` with `modelProvider: "gemini"`, and `AGY_CLI_DISABLE_AUTO_UPDATE`.

**Delivery.** This follows the Codex model (SPEC §17.30.1): a node-local login, never copied across nodes, mounted
read-write into the session.

- `accounts/<id>/gemini/` on the node holds agy's whole `.gemini` tree: login, conversations for resume, and
  settings.
- In the session, `$HOME/.gemini` must resolve to it. The preferred design is a bind mount of
  `accounts/<id>/gemini` at `<run HOME>/.gemini`, with the account dir mounted read-write as today.
- The adapter writes per-session files: `settings.json` keys and the MCP config. Because these would otherwise race
  between parallel sessions on one shared dir:
  - the MCP config goes to `<workspace>/.agents/mcp_config.json`, excluded through `.git/info/exclude`;
  - fixed settings are written once at login.
- If per-session overlays are needed, `$HOME/.gemini` becomes a per-session dir that symlinks the credential file and
  `conversations/` to the account mount. The file name from the login task makes that possible.

**Leases.** Leases are **exclusive** at first: one session per account, as Codex had before task 486, set through
`AccountLocks` per provider. Rotated refresh tokens written by two processes into one file are untested. The owner
check (VM-1526) runs two sessions to decide whether sharing can be turned on.

**Machine binding.** The Ultra pilot binds its login to the machine ("Copying a saved credential file to another
machine does not work", DPoP). Nothing says agy does the same. All containers on one node are the "same machine"
only if agy does not bind to a container identity. The owner check verifies that a login made in the login container
works in a run container on the same node. If it does not, the login has to run in the session's container image
with the same mounts. That is the same image `login.ts` already uses.

**Rejected: Ultra pilot through OpenCode** (AI Studio page "Use your Google AI Ultra plan in eligible coding
agents"). The pilot:
- is Ultra only and runs from 2026-12-10 to 2027-01-09;
- is limited to seven listed apps, and VibeMachine's opencode would qualify;
- says "Google binds each connection session to the machine … Copying a saved credential file to another machine
  does not work";
- requires "reconnecting every 7 days";
- uses Gemini API **unpaid** data terms ("may be logged and used to improve … models");
- warns that "Using your subscription in unlisted apps, unofficial plugins, or proxies may result in permanent loss
  of access".

A weekly re-login per node and a pilot that ends in 30 days are not an account kind worth building.

### 3.3 Harness: `agy` headless mapped onto `ProviderAdapter`

**Version.** The release manifest `…/manifests/linux_arm64.json` and `linux_amd64.json` reports **1.5.28** on
2026-12-10:
- arm64 and amd64 tarballs on `storage.googleapis.com/antigravity-public/antigravity-cli/…`, with sha512;
- glibc ≥ 2.28; a musl build exists.

`api/releases.json` still says 1.5.16, so the docs are ahead of that index. The flags below are from
`docs/cli/headless` and `docs/cli/reference`. `agy usage` needs ≥ 1.5.22.

**Tools catalog.** A new `agy` binary tool (`ToolSpec` kind `binary`):
- download URL and sha512 from the manifest;
- smoke check `agy --version`;
- session env `AGY_CLI_DISABLE_AUTO_UPDATE=true`, since the self-updater writes to `~/.local/bin` and the version must
  stay pinned (`tools.pins`).

**Command.**

```
agy --input-format stream-json --output-format stream-json \
    --model <slug> [--effort <low|medium|high|xhigh|max>] \
    --dangerously-skip-permissions --disable-slash-commands \
    [--conversation <id>]        # resume; alias -r since 1.5.16
# stdin: {"event":"user","message":{"content":"<prompt>"}}   (one line per turn; stdin stays open → userMessage)
```

**Why `--dangerously-skip-permissions`:**
- Headless mode soft-denies anything that needs approval: it exits 0 with a stderr notice, which would silently cut
  tool use.
- The run container is the sandbox, as with Codex's `--dangerously-bypass-approvals-and-sandbox`.
- `--sandbox` needs unprivileged user namespaces, and has "no effect" in containers that block them.

`--print-timeout` is not used, because VibeMachine owns run time limits.

**Event mapping** (stream-json: one `init`, many `step_update`, and one `result` per turn):

| agy event | VibeMachine `AgentEvent` |
| --- | --- |
| `{"event":"init","conversation_id":…,"init":{cwd,tools,permission_mode,model?}}` | `session {id: conversation_id}` |
| `step_update` `step_type:"agent_response"`, `state:ACTIVE|DONE`, `text_delta` | `text` (deltas concatenated per `step_index`) |
| `step_update` `step_type:"tool"`, `tool_info{name,parameters,output,error?}` | `tool` (name, input, output, error) |
| `step_update` with `subagent_info.subagents[]` | `tool` named `subagent` (summary only) |
| `step_update.usage{input_tokens,output_tokens,thinking_tokens,cache_read_tokens,total_tokens}` | `usage_live` |
| `step_type:"checkpoint"` | `compaction` if it carries a summary; else ignored (to confirm on the fixture) |
| `result{status,response,usage,num_turns,duration_seconds,error?}` | `usage` (delta from the previous result: the stream's usage is **cumulative per session**), then `result {ok: status=="SUCCESS"}` |
| `result.status` `ERROR` + `error` text | `error` (`auth` if it matches sign-in/`authentication required`; `resume_not_found` for an unknown conversation), or `limit` (§3.4) |
| `INTERRUPTED` / `CANCELED` | `result {ok:false}` after a stop |

A sample from the docs, a tool step:

```
{"event":"step_update","step_update":{"conversation_id":"edb1c8c1-…","step_index":4,"state":"DONE","step_type":"tool","tool_name":"run_command","duration_seconds":0.07,"tool_info":{"name":"run_command","parameters":{"CommandLine":"echo hello_headless_demo"},"output":"hello_headless_demo\r\n"}}}
```

**Other contract points**
- **Usage and cost.** Token counts come from `usage`: thinking tokens count as output, and `cache_read_tokens` as cache
  read. Cost is the API-equivalent from the existing `gemini` rows in `pricing.ts:31-36`, flagged as a subscription,
  so nothing is billed. The context gauge is `input_tokens` against the 1M window (`context-window.ts`).
- **Stop and interrupt.** SIGINT gives `INTERRUPTED`; closing stdin ends after the current turn and exits 0.
- **Steer.** `userMessage` writes a `user` line after the current turn's `result`; the CLI queues it. There is no
  mid-turn steer in headless mode, so `steer` stays undefined.
- **Model and effort.** `agy models` lists slugs with the effort folded in, for example `gemini-4-hydrogen-medium` and
  `gemini-4-neon-high`. `--effort` also exists. The adapter keeps VibeMachine's ids (`gemini-4-hydrogen` and the
  others, `packages/shared/src/config/controls.ts:66-75`) and passes `--model <id> --effort <e>`. If agy rejects that
  pair, it maps to the `<id>-<effort>` slug. An unknown model exits 1 with `status:"ERROR"` and never falls back
  silently.
- **MCP.** Stdio and Streamable HTTP are supported. The config goes in `mcp_config.json`, with `serverUrl` and
  `headers` for HTTP. VibeMachine's MCP entry is written to the workspace file `.agents/mcp_config.json` (see §3.2).
- **Instructions.** agy reads `AGENTS.md` and `GEMINI.md` in the workspace, so the prompt builder needs no extra
  file.
- **Images.** Stream input accepts only `text` blocks ("Content block type other than text → ERROR, exit 1"), so the
  adapter declares no image capability.
- **Exit codes.** 0 means success or clean stdin close. 1 means malformed input or an unknown model. 2 means a CLI
  slash command or `control_request` in the stream. `--disable-slash-commands` prevents prompts that start with `/`
  from being run as commands.

### 3.4 Limits and usage

**Quotas.** These come from the Plans page, Antigravity docs:
- **Ultra:** "The highest, most generous quota, refreshed every five hours … The highest weekly rate limits".
- **Pro (paid):** "A high, generous quota, refreshed every five hours until the weekly limit is reached … A higher
  weekly rate limit".
- **Pro trials** get lower quotas. **Free and Plus:** weekly only.
- Limits are not published as numbers: they "correlate with the amount of work done by the agent", and "Usage limits
  … are subject to modification".
- `/usage`: "The models in a group share a weekly limit and a five-hour limit". Groups include Gemini models
  (Flash + Pro) and "Claude and GPT models".

**Reporting.**
- `agy usage --json` (≥ 1.5.22, equal to `agy -p "/usage"`) prints "one row per quota limit, showing the model group,
  the limit, how much is left (a percentage or a count), and when it resets". It needs no model call, so it is
  cheaper than the "reply OK" probe Claude and Codex need.
- The JSON shape is not documented. The owner check records it as a fixture.
- Running out mid-run shows as a `result` with `status:"ERROR"` and an error text. The CLI changelog mentions
  "rolling 5-hour usage limit" messaging. The exact text is also recorded in the owner check.

**Mapping.**
- The rows of the group that holds the account's Gemini models become `rate_windows`: `five_hour` and `seven_day` with
  `utilization = 1 − left` and `resetsAt`. `USAGE_WINDOWS` already maps these names, so `accountLimitedUntil`, the
  bars and the 15-minute samples work unchanged.
- Other groups (Claude/GPT through Antigravity) are shown as information only.
- An in-run limit error becomes a `limit` event with `reason:'usage'` and `resetAt` from the next `agy usage` call.
  Otherwise the usual 1 h backoff applies.
- A suspension ("appeal" page or an eligibility error) becomes `error {reason:'auth'}`, so the node login is marked
  invalid and the run is not retried.

**Credits.** Pro and Ultra may spend purchased **AI credits** after the quota runs out (`useG1Credits`, "AI Credit
Overages"; default `false`, "Never"). VibeMachine writes `"useG1Credits": false` into agy's `settings.json` at login
and on every session. Spending money is a gated action, and an account limit must never turn into spend.

**Plan field.** The plan is `pro` or `ultra`, set by the owner. There are no published ratios, so `PLAN_CAPACITY_RATIO`
gets none. Capacity is learned from the windows, as it is for Claude.

### 3.5 Run modes by default

The new kind uses the same defaults as the Gemini API-key integration (`AI_DEFAULT_RUN_MODES.gemini`): **`chat`,
`research`, `dev`**. A dev result still goes through a test run on a frontier provider. It never defaults to
`controller`, `test`, `merge` or `design`, and the owner can add those (VM-903).

Reasons:
- Gemini 4 in agy is untested against VibeMachine's prompts and gate.
- With `limits.account_strategy: order` (owner decision 2026-12-10), the owner places the account in the order
  explicitly.
- Data terms are consumer terms (§3.1).

## 4. Options

| Option | What | Cost and effort | Risk | Fit |
| --- | --- | --- | --- | --- |
| **A. `gemini` subscription on the `agy` harness (recommended)** | Kind `subscription` for provider `gemini`, with the harness chosen per (provider, kind): API key → opencode, subscription → agy. Node-local login like Codex. | 4 dev sessions + owner check. No new npm dependency: agy is a binary tool installed at run time, like the other CLIs. | Terms changed 10 days ago. The token file and login prompts are undocumented until the owner check. Machine binding is unknown. | Keeps models, prices, model policy and AI integration (§17.44) under one provider. Matches the Codex login pattern and the "harness ≠ provider" direction of VM-823. |
| B. New provider `antigravity` | A separate provider with its own models (Gemini and partner Claude/GPT through Antigravity). | Same plus duplicate model/price/policy rows and a new integration provider. | Same, plus partner models muddy limits and policy. | Worse: the owner thinks "Gemini on my subscription". Partner models could come later as options. |
| C. Ultra pilot via opencode | opencode's "Google AI Ultra plan" sign-in. | Small. | Ends 2027-01-09, Ultra only, 7-day reconnect per machine, credentials can't move into containers, training-use data terms. | Poor. |
| D. Gemini CLI | — | — | Does not serve Pro/Ultra since 2026-06-18. | No. |
| E. Do nothing (API key / Vertex only) | — | 0 | Subscription unused. | The owner asked for it. |

## 5. Recommendation and phased plan

**Option A.** Each step ships on its own behind the provider/kind check. All tests use recorded or synthetic fixtures
and no provider call.

1. **VM-1522: account kind and node login.**
   - Kind `gemini` + `subscription` and `agy` in the tools catalog (binary, manifest + sha512, version pin).
   - `nodeLoginProvider` accepts `gemini`. `AccountLogin` gains an `agy` driver: pty, prints URL, the web dialog
     pastes the code, first-launch screens handled. It is replayed from a synthetic pty transcript.
   - `accounts/<id>/gemini` is mounted at `$HOME/.gemini` with an exclusive lease.
   - Egress hosts for agy (from the login transcript).
   - SPEC §17.30.1 and §17.44.4 are updated.
2. **VM-1523: `AgyAdapter`.**
   - Command, stream-json parse (table §3.3), `userMessage`, resume, model and effort.
   - Settings writer (`useG1Credits:false`, `AGY_CLI_DISABLE_AUTO_UPDATE`), MCP in `.agents/mcp_config.json`.
   - Conformance schema and synthetic fixtures from the documented samples (init/step/tool/result, ERROR unknown
     model, auth required, INTERRUPTED).
   - A dev task end to end on the in-process node with `VIBEM_TEST_FAKE_RUNTIME` replay.
3. **VM-1524: limits and usage.**
   - Probe via `agy usage --json` into `rate_windows`; mapping of in-run limit errors; suspension → auth error.
   - Plan `pro`/`ultra`; Usage page per model group. Several accounts rotate in the normal order (Q1 answered (b)):
     no one-account guard.
4. **VM-1525: docs and defaults.**
   - SPEC section "Google subscription accounts (Antigravity CLI)" with the terms conditions and the "terms last
     checked" date; DECISIONS entry; user guide (add account, data terms, credits off); `AI_DEFAULT_RUN_MODES`.
5. **VM-1526: owner check, once.**
   - The owner logs in on one node, then:
     - one small `research` run (low effort, cheapest model);
     - one `agy usage --json`;
     - two parallel sessions to decide whether leases can be shared;
     - a run on a second container to verify machine binding.
   - The recorded outputs, scrubbed, replace the synthetic fixtures.

Order: 1 → 2 → 3, with 4 alongside them, then 5 after 1 to 3. Each is one dev session. Filed 2026-12-10 in M14 as
VM-1522 to VM-1526 (backlog, chained by `depends_on`).

## 6. Open questions (owner)

Both are filed in the inbox (group `VM-1521-terms`): Q1 is `01M9GKPYHK4B5B4NKCBWBVDM4E` and Q2 is
`01M9GKPYSR8E9MR0A3VR32BJJB`. Each defaults to (a).

- **Q1. Rotation between several Google subscription accounts.** Answered 2026-12-10: **(b)**, several in the
  normal account order (VM-1527, DECISIONS.md). The FAQ forbade "automating account rotation" until
  2026-11-30 and no longer mentions it. Options:
  - (a) allow **one** enabled Google subscription account per installation (recommended);
  - (b) allow several in the normal order like Claude/Codex.
- **Q2. Data terms.** Consumer terms let Google review and train on run content, including repository code. Options:
  - (a) allow it by default in the modes above, with a warning on the account form (recommended);
  - (b) require a per-project opt-in (the AI integration role) before any run uses it.

## 7. Sources

Retrieved 2026-12-10 unless noted; excerpts are in [`docs/research/vm-1521/sources.md`](../research/vm-1521/sources.md).

1. google-gemini/gemini-cli discussion #27274, "Gemini CLI transition", 2026-05-19 —
   https://github.com/google-gemini/gemini-cli/discussions/27274
2. Gemini CLI README (main) — https://raw.githubusercontent.com/google-gemini/gemini-cli/main/README.md; npm
   `@google/gemini-cli` 0.73.0 — https://registry.npmjs.org/@google/gemini-cli/latest
3. Google Antigravity Additional Terms of Service — https://antigravity.google/terms
4. Antigravity FAQ (current) — https://antigravity.google/docs/faq; Web Archive snapshots
   `20261130051620` (old entry) and `20261201050611` (new entry) of the same URL.
5. Antigravity CLI headless mode — https://antigravity.google/docs/cli/headless/
6. Antigravity CLI reference (flags, settings keys) — https://antigravity.google/docs/cli/reference/
7. Authenticate (CLI: keyring, Remote SSH OAuth, API key, ADC) — https://antigravity.google/docs/install/
8. CLI troubleshooting (keyring, updater, `AGY_CLI_DISABLE_AUTO_UPDATE`) — https://antigravity.google/docs/cli/troubleshooting/
9. CLI changelog (keyring bypass without D-Bus, v1.1.4; file-based token storage; token refresh) —
   https://antigravity.google/docs/changelog/?tab=cli
10. Model quotas `/usage`, `agy usage --json` — https://antigravity.google/docs/cli/commands/usage/
11. Plans (quotas, overages, AI credits) — https://antigravity.google/docs/plans/ ; CLI AI credits —
    https://antigravity.google/docs/cli/credits/
12. Permissions and unattended runs — https://antigravity.google/docs/learn/permissions-and-unattended-runs/ ;
    Sandbox — https://antigravity.google/docs/sandbox/
13. MCP — https://antigravity.google/docs/mcp/ ; Gemini CLI migration — https://antigravity.google/docs/cli/gcli-migration/
14. Release manifests — https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/linux_arm64.json
    (and `linux_amd64.json`), installer https://antigravity.google/cli/install.sh, index https://antigravity.google/api/releases.json
15. Use your Google AI Ultra plan in eligible coding agents (pilot) — https://aistudio.google.com/docs/google-ai-plan-in-other-apps
16. Google AI Developers Forum: "Is a scheduled agy -p script allowed on Google AI Pro or AI Ultra?" (reply
    2026-11-20) — https://discuss.ai.google.dev/t/is-a-scheduled-agy-p-script-allowed-on-google-ai-pro-or-ai-ultra/202271 ;
    "Is a local single-user orchestrator allowed to invoke the official agy -p CLI?" (unanswered) —
    https://discuss.ai.google.dev/t/is-a-local-single-user-orchestrator-allowed-to-invoke-the-official-agy-p-cli/179013
17. VM-823 proposal — [`docs/proposals/VM-823-ai-harnesses.md`](VM-823-ai-harnesses.md)
