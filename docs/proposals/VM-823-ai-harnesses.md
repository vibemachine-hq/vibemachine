# VM-823 — Which harness runs Gemini, OpenRouter and local Ollama models

**Status:** Gemini, OpenRouter and the opencode harness were removed in VM-1726 (owner decision 2026-12-13); the
Ollama part still applies (Ollama runs on Claude Code). Kept as a record.

Research run `01M94X575XEHP2XDGPEN43E414`, 2026-12-06. Task: VM-823 (M14, P2, owner request 2026-12-06), spec
basis VM-816 (SPEC §17.44, commit `bfdf9f81`). Probes and recordings: [`docs/research/vm-823/`](../research/vm-823/)
(fake providers [`fake-anthropic.mjs`](../research/vm-823/fake-anthropic.mjs) and
[`fake-openai.mjs`](../research/vm-823/fake-openai.mjs), recorded CLI output in `fixtures/`, replay test
[`harness-replay.test.ts`](../research/vm-823/harness-replay.test.ts):
`pnpm vitest run --config docs/research/vm-823/vitest.config.mts`, 5/5 green).

No real provider was called. Every CLI run below was pointed at a local fake server on a test port (rule 5 / run
rules). Real-model trials, which the acceptance asks for, are not possible in this run; §6 hands them to the owner.

## 1. Question

Which agent CLI ("harness") should VibeMachine run for the three new AI providers that SPEC §17.44 lists for M14
(`gemini`, `openrouter`, `ollama`)? The task asks the following for each candidate:

- tool-use quality;
- MCP support;
- session resume;
- usage and limit reporting;
- arm64 and amd64 availability;
- cost;
- the integration fields it needs;
- which run modes cheap or local models may take, and how config enforces that.

Candidates are Gemini CLI, Claude Code with an Anthropic-compatible base URL, Codex with other providers, and
opencode or similar CLIs.

## 2. Current state

**Harness = provider today.** `PROVIDERS = ['claude', 'codex']` is defined in
`packages/shared/src/schemas/common.ts:138` and `packages/agent-adapters/src/index.ts:1`. A provider name selects at
the same time:

- the adapter: `ClaudeCodeAdapter` at `packages/agent-adapters/src/claude.ts:32` or `CodexAdapter`;
- the CLI package in the node's tools catalog: `@anthropic-ai/claude-code` and `@openai/codex`, at
  `packages/node/src/tools.ts:73-86`;
- the account's credential env (`ACCOUNT_AUTH_ENV`, `packages/master/src/accounts/service.ts:34-37`);
- the egress allowlist (`PROVIDER_ENDPOINTS`, `packages/shared/src/config/network.ts:12-15`);
- the price table (`packages/agent-adapters/src/pricing.ts:20-23`) and context windows (`context-window.ts:11`).

**Adapter contract.** `ProviderAdapter` is at `packages/shared/src/extensions/provider-adapter.ts:156-171`:

- `command(spec)` returns argv, env and stdin;
- `parse(line)` returns `AgentEvent[]` (session, text, tool, usage, limit, result, context, error, …,
  `provider-adapter.ts:87-150`);
- `steer` and `userMessage` are optional.

Claude Code runs as `claude -p --input-format stream-json --output-format stream-json --model … --effort …
--permission-mode bypassPermissions --mcp-config … --strict-mcp-config --plugin-dir … [--resume id]`
(`claude.ts:55-82`). Codex runs as `codex exec --json --dangerously-bypass-approvals-and-sandbox -m … -c …
[resume id]` (`codex.ts:59-77`).

**Config that names a provider:**

- `modes.<mode>.provider`;
- `modes.design.variants[].provider` (`packages/shared/src/config/schema.ts:197-200`);
- `limits.fallback.<mode>` (`:257`);
- `limits.accounts.<mode>` (account lists per mode, `:266`);
- `model_policy.rules[].when.providers` and `.set.provider`, and `model_policy.providers.<p>` (`:278-302`).

The only per-mode restriction that exists is the account list (`limits.accounts.<mode>`). Nothing stops a mode from
being given a provider or model.

**Planned (SPEC §17.44, `bfdf9f81`):**

- Integrations of kind `ai` cover the providers `claude`, `codex`, `gemini`, `openrouter` and `ollama` ("local, on
  a node").
- Their capabilities are `runs`, `models`, `limits` and `device_login`.
- The project role `integrations.roles.ai` narrows the account pool.
- AI credentials remain the one documented exception to "no provider credential in run containers".
- The testing strategy includes "Ollama with a tiny model" in a container and live smoke tests for Gemini and
  OpenRouter with owner test accounts (VM-861).

**Milestone tasks** (all `ready`): VM-824 (Claude/Codex accounts as AI integrations), VM-825 (Gemini), VM-826
(OpenRouter) and VM-827 (local Ollama). VM-825 to VM-827 depend on VM-823 and say "runs with the harness chosen in
A1".

## 3. Findings

### 3.1 Comparison

Versions are from `npm view` on 2026-12-06:

| Package | Version | Licence |
| --- | --- | --- |
| `@google/gemini-cli` | 0.72.0 | Apache-2.0 |
| `@opencode/cli` | 2.4.5 | MIT |
| `@openai/codex` | 0.174.0 | Apache-2.0 |
| `@anthropic-ai/claude-code` | 2.1.337 | "SEE LICENSE IN README.md" |

**Measured** means run here against a fake server. **Doc** means taken from vendor documentation (§8).

| | Claude Code + base URL | opencode 2.4.5 | Gemini CLI 0.72.0 | Codex 0.174 + `model_providers` | Antigravity CLI (`agy`) |
| --- | --- | --- | --- | --- | --- |
| Gemini | no native backend (would need a LiteLLM-style proxy) | built-in `google` / `google-vertex` providers (doc) | native. The README says it is "designed for Gemini Code Assist Standard / Enterprise"; free and AI Pro/Ultra access "moved to Antigravity CLI on June 18, 2026"; API/Vertex keys are "legacy" (doc, verified) | no | native, but proprietary (no licence file); wrapping is "not supported under consumer plans" (forum quote, unverified) |
| OpenRouter | `ANTHROPIC_BASE_URL=https://openrouter.ai/api`; guaranteed only for Anthropic models, others "may not work correctly" (doc) | native `openrouter` provider; any OpenAI-compatible endpoint works (measured with the fake) | no | `wire_api="responses"` only; chat wire removed Feb 2026 (doc) | no |
| Ollama | `/v1/messages`; Ollama documents Claude Code as an integration (doc, verified). **Measured:** a full tool-use run with `--model qwen3-coder:30b`, parsed by today's adapter with zero conformance drift | native ollama / OpenAI-compatible (measured with the fake) | no | `--oss` or a custom provider over `/v1/responses` (doc) | no |
| Headless output | stream-json, existing adapter | `run --format json`. NDJSON events `step_start`, `tool_use` (input, output, exit), `text`, `step_finish` (tokens input/output/reasoning/cache, cost), `retry` (measured) | `-p -o stream-json` (`--help`) | `exec --json` (existing adapter) | `-p --output-format stream-json` (doc) |
| Resume | `--resume <id>` | `--session <id>`: same id, full history resent (6 messages on turn 2, measured) | `--session-id <uuid>` to start, `--resume latest\|<index>` (`--help`); fine with one session per run home | `exec resume <id>` | `--conversation <id>` (doc) |
| MCP | `--mcp-config`, `--strict-mcp-config` | `mcp` key in config, inline through `OPENCODE_CONFIG_CONTENT`; project config can be switched off with `OPENCODE_DISABLE_PROJECT_CONFIG` (env names from the binary, behaviour not yet tested) | `settings.json`, `--allowed-mcp-server-names` | `-c mcp_servers…` | config file (doc) |
| Limits | 429 → `error: "rate_limit"`, result `api_error_status: 429`, exit 1, no retry, no reset time (measured) → today's adapter emits `limit` | 429 → `retry` event with `error.type: "provider.rate-limit"`, `status`, `retryAfterMs`, and it keeps retrying (measured) → the adapter must stop it | not confirmed | `turn.completed` usage; limits as for Codex | 5-hour limit errors (doc) |
| Usage and cost | tokens are correct; `costUSD` uses Anthropic default prices (`costBasis: "unknown"`, 0.0103 USD for a local model, measured); context window reported as 1,000,000 unless `CLAUDE_CODE_MAX_CONTEXT_TOKENS` is set (measured: 65536 → 65536) | per step `tokens` and `cost` (cost from its model catalog; 0 for the fake) | `stats` per model (doc) | tokens incl. reasoning | tokens (doc) |
| Prompt overhead (first request, no project files, no MCP, no skills) | **48.7 KB**, 12 tools (measured) | **20.6 KB**, 12 tools, plus one extra title-generation call of 2.1 KB (measured) | not measured | not measured | — |
| arm64 / amd64 | yes (in use) | npm with native `linux-arm64`, `linux-x64`, musl and baseline builds (`optionalDependencies`); about 260 MB per binary | npm, Node ≥ 20, about 96 MB | yes (in use) | Go binary; arm64 unconfirmed |
| Licence fit (rule 3) | proprietary CLI, already in use | MIT | Apache-2.0 | Apache-2.0 | proprietary, wrapping restricted |

### 3.2 What the probes show

1. **Claude Code over an Anthropic-compatible backend needs no adapter change.** Recorded run:
   `fixtures/claude-code-anthropic-compat.jsonl`. The fake answered a `Bash` tool call, then text. Claude Code wrote
   the file. Today's `ClaudeCodeAdapter` emitted session, tool, usage (model `qwen3-coder:30b`), context and a
   successful result, and `checkConformance('claude', …)` reported no drift.
   - Fix 1, cost: Claude Code's `costUSD` must be replaced by the integration's price (0 for local).
   - Fix 2, context window: pass `CLAUDE_CODE_MAX_CONTEXT_TOKENS=<num_ctx>`. Otherwise Claude Code assumes 1M tokens
     and never compacts before Ollama truncates.
   - Fix 3, limit meaning: a 429 becomes a `limit` with `reason: 'usage'`, which is right for OpenRouter but has no
     meaning for a local Ollama.
2. **opencode is a usable harness with a small, parseable event stream.**
   - A prototype parser (in the replay test) maps the stream to the existing `AgentEvent`s with no contract change.
   - The model id is not in the events; the adapter knows it from the spec.
   - Run it with `--standalone`. By default it attaches to a shared background service, which is wrong for one
     process per container.
   - Its title call doubles the requests of a one-shot run. A `small_model` or title setting should be checked in
     phase 2.
3. **Prompt overhead matters for local models.** Claude Code sends about 12k tokens (48.7 KB at roughly 4 chars per
   token) before VibeMachine's prompt and the repo's `CLAUDE.md`; opencode sends about 5k. Ollama's default context
   since 0.15.5 is 4,096 tokens on machines with less than 24 GiB VRAM (doc, unverified here), so either harness
   **fails silently** unless `num_ctx` is raised to at least 32k (opencode) or 64k (Claude Code). On CPU-only nodes
   (the 8 GB arm64 board), processing a 12k+ token prompt makes local dev runs impractical.
4. **Gemini CLI is a weaker choice than it looks.** Its own README now positions it for Code Assist enterprise
   licences and calls API keys legacy. The consumer path (Antigravity CLI) is proprietary and restricts wrapping.
   Its resume is workable (`--session-id` plus a per-run home), so resume is not the deciding factor.

## 4. Options

| | Harnesses | New adapters | Pros | Cons |
| --- | --- | --- | --- | --- |
| A. One vendor CLI each | Gemini CLI / Codex for OpenRouter / Claude Code for Ollama | 1 (Gemini) plus Codex provider config | vendor-maintained per backend | Gemini CLI's API-key path is "legacy"; Codex with non-OpenAI models over the Responses API is unproven; three different behaviours |
| B. Claude Code everywhere | Claude Code + base URL (+ a LiteLLM proxy for Gemini) | 0 | no new adapter; skills, MCP, steer and background tasks all work | non-Anthropic models on OpenRouter "may not work correctly"; Gemini needs a long-lived proxy service; 12k-token overhead; terms of a proprietary CLI driving third-party models (Q5) |
| **C. opencode for cloud, Claude Code for Ollama first** | opencode for Gemini and OpenRouter; Claude Code + `/v1/messages` for Ollama, with opencode as an alternative | 1 (opencode) | one MIT adapter covers every non-Anthropic API; Ollama ships early with zero adapter code (measured); per-integration harness choice keeps a way out | two harnesses to maintain for non-default providers; opencode moves fast (2.x, event schema undocumented → pin a version and record fixtures) |
| D. opencode everywhere | opencode for all three | 1 | one adapter; smallest prompt for local models | Ollama waits for the new adapter; loses Claude Code's skills plugin dir and steer path for local runs until opencode equivalents are wired |

## 5. Recommendation

**Option C.**

- Add one new adapter, `OpencodeAdapter` (opencode pinned to 2.4.x, `run --standalone --format json --auto`), as the
  harness for **Gemini** (paid API key or Vertex) and **OpenRouter** (any model).
- Run **Ollama** through the **existing Claude Code adapter** against Ollama's `/v1/messages`, with integration env
  only. That ships first.
- The owner's real-task trials (§6, phase 0) decide whether Ollama's default switches to opencode, which would make
  it option D for Ollama because of its smaller prompt.
- Do **not** use Antigravity CLI (proprietary, wrapping restricted) or Codex for OpenRouter (Responses API only,
  unproven for non-OpenAI models).

| Provider | Harness (default) | Alternative | Why |
| --- | --- | --- | --- |
| `gemini` | opencode (`google`, `google-vertex`) | Gemini CLI 0.72 with a paid key | MIT, arm64 native, resume by id, measured event stream; Gemini CLI's own README calls API keys legacy |
| `openrouter` | opencode (`openrouter`) | Claude Code + base URL, **only** for `anthropic/*` models | any model; Claude Code is guaranteed for Anthropic models only |
| `ollama` | Claude Code + `/v1/messages` | opencode (`ollama`) | zero adapter code, measured with today's parser and conformance check; officially documented by Ollama |

### 5.1 Model: a provider maps to a harness

`PROVIDERS` grows to `claude, codex, gemini, openrouter, ollama`, so the config meaning of "provider" stays the same
(`modes.chat.provider: ollama`). A new map `HARNESS_OF` in `packages/agent-adapters` selects the adapter:

- `claude` → claude;
- `codex` → codex;
- `gemini` → opencode;
- `openrouter` → opencode;
- `ollama` → claude.

An ai integration may override this with `settings.harness`, restricted to the alternatives above. The tools catalog
gets `opencode`, which `ensure` installs per node like the others. Install only the node's own platform package,
because npm pulled about 1 GB of other platforms' binaries here.

### 5.2 Integration fields (ai kind, SPEC §17.44 entity)

| Provider | `url` | `auth` | `settings` | Run env (built by the adapter from the integration) | `models`, `limits` capabilities |
| --- | --- | --- | --- | --- | --- |
| `gemini` | null (or a Vertex endpoint) | `token`: secret ref to a Gemini API key; or Vertex service-account JSON as a secret ref | `backend: api\|vertex`, `vertex_project`, `vertex_location`, `harness` | opencode config via `OPENCODE_CONFIG_CONTENT` (provider options, MCP), `OPENCODE_DISABLE_AUTOUPDATE`, `OPENCODE_DISABLE_MODELS_FETCH`, `OPENCODE_DISABLE_PROJECT_CONFIG`; key in the provider's env (exact variable to confirm in phase 2) | model list from the Gemini models API; limits from 429s (format to record in phase 2) |
| `openrouter` | `https://openrouter.ai/api/v1` | `token`: secret ref to an OpenRouter key (ideally a key with its own credit limit) | `provider_order[]` or `preset`, `data_collection: deny`, `harness` | as Gemini, with the `openrouter` provider | models from `GET /api/v1/models`; credits from `GET /api/v1/key` (`limit_remaining`, `limit_reset`, daily/weekly/monthly usage) → account state `exhausted` on 402 or credit 0 (`reason: 'credits'`); per-step cost from opencode |
| `ollama` | `http://10.0.1.x:11434`, or `node` (a node id: Ollama on that node, runs placed there) | `none`, or `token` when behind an auth proxy | `num_ctx` (default 65536, minimum 32768), `harness`, `keep_alive`; minimum server version 0.14.0 | `ANTHROPIC_BASE_URL=<url>`, `ANTHROPIC_AUTH_TOKEN=ollama`, `ANTHROPIC_API_KEY=` (empty), `CLAUDE_CODE_MAX_CONTEXT_TOKENS=<num_ctx>` (measured), `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1`, `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL=<model>` (names from the 2.1.337 binary; keeps subagents off `claude-*` names; to verify) | models via `GET /api/tags`, pull via `POST /api/pull` (VM-827 card), version via `GET /api/version`; no limits; cost 0 |

These apply to every ai integration:

- **`run_modes[]`** (§5.3).
- **`price_overrides`**: input/output/cache price per MTok, used instead of the CLI's cost. Default 0 for `ollama`;
  for `openrouter`, opencode's catalog cost.
- **Egress:** `PROVIDER_ENDPOINTS` (`network.ts:12`) becomes per integration: `generativelanguage.googleapis.com`
  (plus `aiplatform.googleapis.com` for Vertex), `openrouter.ai`, the Ollama URL's host. opencode's models fetch
  (`models.dev`) is switched off rather than allowed.

### 5.3 Which run modes cheap and local models may take, enforced by config

Add a new owner-only field on every ai integration, **`run_modes: RunMode[]`**. Empty means the provider's default.
Like `allowed_projects`, it is set only through the integration (owner), so controllers cannot widen it (SPEC
§17.44).

Defaults until the owner's trials say otherwise:

| Provider | Default `run_modes` | Reason |
| --- | --- | --- |
| `claude`, `codex` | all | today's behaviour |
| `gemini`, `openrouter` | `chat`, `research`, `dev` | a dev result still goes through a test run on a frontier provider (test is not in the list); research writes only proposals |
| `ollama` | `chat`, `research` | local models are slow and context-limited; nothing they produce merges without another run |
| any | never `controller`, `test` or `merge` unless the owner adds them | controllers hold wide rights (VM-803); test and merge are the quality gate |

Enforcement:

1. **Config validation.** Refuse with 400 `mode_not_allowed` any of the following when no enabled integration of
   that provider allows the mode: `modes.<m>.provider`, `limits.fallback.<m>`, `modes.design.variants[].provider`,
   and `model_policy.rules[].set.provider` whose `when.modes` includes the mode, or every mode when `when.modes` is
   absent.
2. **Account selection** (the hard check). Integrations whose `run_modes` exclude the run's mode are not candidates.
   No candidate is handled like "no usable account" (`limits.on_limit`, fallback). This also covers a task's
   `model_override` and `integrations.roles.ai`.
3. **Run record.** The started run's event names the integration and the rule that admitted it, as `model_policy`
   reasons already do.

## 6. Phased plan

**Phase 0: owner trials (acceptance 3; needs real providers, `vibem ask`).**

- Run three VibeMachine tasks per candidate model:
  - a research task (proposal only);
  - a small dev fix with unit tests;
  - a chat Q&A on the codebase.
- Candidates:
  - Gemini: current Pro and Flash through opencode.
  - OpenRouter: two open-weight coding models of the owner's choice through opencode, plus one Anthropic model
    through Claude Code for comparison.
  - Ollama: one tool-capable coding model on a GPU node, through both Claude Code and opencode.
- Record per run: done/review/blocked, tool-call errors, attempts, tokens, wall time and cost.
- Prerequisites: VM-861 test accounts with spend caps and an Ollama host. If no GPU node exists, the trial should
  say so: the arm64 board only fits tiny models.
- Output: the defaults in §5.3 confirmed or changed, and Ollama's default harness confirmed.

**Phase 1: VM-827, Ollama through Claude Code.**

- Ollama integration fields, env injection, `price_overrides` 0, context window from `num_ctx`, run placement next to
  the Ollama node, `ollama` in `PROVIDERS`, egress host.
- IT with an Ollama container and a tiny model (SPEC §17.44 testing item 2). Unit tests replay
  `fixtures/claude-code-anthropic-compat*.jsonl`.

**Phase 2: `OpencodeAdapter` (part of VM-825) plus Gemini.**

- Add `opencode@2.4.x` to the tools catalog. The adapter covers command, parse, resume via `--session`, `retry` →
  `limit` with the CLI stopped, cost, and conformance schema `OPENCODE_OUTPUT_SCHEMA` built from recorded fixtures.
- Gemini integration and live smoke as an owner check.
- Also verify: steer support (opencode `run` has no open stdin, so `steer` stays unset), skills (opencode reads
  `.claude` skills unless `OPENCODE_DISABLE_CLAUDE_CODE*`), and MCP via inline config.

**Phase 3: VM-826, OpenRouter on the same adapter.**

- Credits via `/api/v1/key` into the account state.
- `harness: claude` allowed for `anthropic/*` models.

**Phase 4: `run_modes` enforcement (§5.3) in the AI integration cards (VM-824)**, applied to all ai providers.

## 7. Open questions (for the owner)

- **Q1. Gemini auth.**
  - a. Paid API key, the default.
  - b. Vertex service account.
  - c. Code Assist enterprise licence through Gemini CLI.
- **Q2. Where Ollama runs.**
  - a. A GPU node joined to the cluster, the default.
  - b. Ollama's cloud models.
  - c. The arm64 board with tiny models, for chat only.
- **Q3. Trials (phase 0).**
  - a. The owner provides capped test keys (VM-861) and allows one later run with live provider usage to run the
    protocol, the default.
  - b. The owner runs them.
  - c. Skip them and start with the §5.3 defaults.
- **Q4. Default `run_modes`.** Are the §5.3 defaults right, especially `dev` for Gemini and OpenRouter?
- **Q5. Terms.** Is it acceptable to drive non-Anthropic models (Ollama, OpenRouter) with Claude Code? Ollama and
  OpenRouter both document it, but the CLI's licence is "SEE LICENSE IN README.md". If not, option D (opencode
  everywhere).
- **Q6. Tool cache size.** opencode adds about 260 MB per arch to the node tool cache.

## 8. Sources

**Code** (this tree, 2026-12-06):

- `packages/shared/src/schemas/common.ts:115-138`
- `packages/shared/src/extensions/provider-adapter.ts:74-171`
- `packages/agent-adapters/src/claude.ts:32-82` and `codex.ts:55-77`
- `packages/master/src/accounts/service.ts:29-37`
- `packages/node/src/tools.ts:73-86`
- `packages/shared/src/config/network.ts:12-15`
- `packages/shared/src/config/schema.ts:197-302`
- SPEC §17.44 at commit `bfdf9f81`

**Measured here** (2026-12-06, local fakes on ports 3111–3117):

- `docs/research/vm-823/fixtures/*.jsonl`
- `harness-replay.test.ts`
- CLIs: `claude` 2.1.337, `opencode` 2.4.5 (`run --help`), `gemini` 0.72.0 (`--help`)
- Env names: `strings` of the claude 2.1.337 and opencode 2.4.5 binaries

**Packages:** `npm view` 2026-12-06 for `@google/gemini-cli` 0.72.0, `@opencode/cli` 2.4.5 (MIT; platform packages
listed in `optionalDependencies`), `@openai/codex` 0.174.0 and `@anthropic-ai/claude-code` 2.1.337.

**Docs I checked myself on 2026-12-06:**

- Gemini CLI README on main: https://github.com/google-gemini/gemini-cli/blob/main/README.md
- Ollama Anthropic compatibility: https://docs.ollama.com/api/anthropic-compatibility

**Docs from the web-research pass of 2026-12-06** (not re-checked here; versions as stated there):

- Gemini CLI to Antigravity transition, 2026-05-19:
  https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/
- Antigravity CLI headless (v1.5.x): https://antigravity.google/docs/cli/headless.md and
  https://antigravity.google/docs/install/?tab=cli
- OpenRouter with Claude Code: https://openrouter.ai/docs/guides/guides/claude-code-integration
- OpenRouter limits and key endpoint: https://openrouter.ai/docs/api/reference/limits
- Codex chat-wire removal, announced 2025-12-09: https://github.com/openai/codex/discussions/7782
- Codex exec and config: https://learn.chatgpt.com/docs/non-interactive-mode and
  https://learn.chatgpt.com/docs/config-file/config-advanced
- Ollama OpenAI compatibility (Responses API since 0.13.3; `/v1/messages` since 0.14.0, 2026-01-10; VRAM-based
  default context since 0.15.5, 2026-02-03; latest 0.40.21, 2026-12-04):
  https://docs.ollama.com/api/openai-compatibility
- opencode repository `anomalyco/opencode` (MIT, v2.4.5, 2026-12-04)
