# VM-524 — Claude artifacts / DesignSync and Codex image generation in headless design runs

Spike of VM-217 (design mode). Research run 01M8WHATW1XP086DV98F4YN6TW, 2026-12-02. Claude Code 2.1.334,
codex-cli 0.173.0 (the versions in the node's `tools/`).

## 1. Question

VM-217 (owner update 2026-11-30) makes Claude artifacts the primary design tool of the Claude provider and Codex
image generation an optional tool of the Codex provider. Before we build on that, we need to know:

1. Which of Claude Code's `Artifact`, `ArtifactData`, `ArtifactComments`, `ArtifactCheck` and `DesignSync` tools a
   **headless** VibeMachine run gets with the account's claude.ai login (`accounts/<id>`, SPEC §17.30).
2. What they need (OAuth scopes, settings, permissions).
3. Whether a run can read the project's existing design artifact (linked from `docs/DESIGN.md:3`) as a reference.
4. The same for Codex image generation.

If the tools are not available headless, the local HTML path (VM-521) stays the default. Standalone claude.ai/design
closes on 2026-12-14.

## 2. Current state

**How runs authenticate.** A Claude subscription account is a long-lived `claude setup-token` token in the master
vault. The node delivers it per session as the env var `CLAUDE_CODE_OAUTH_TOKEN` (SPEC §17.30.1, `docs/SPEC.md:2805`;
`packages/master/src/accounts/service.ts:28-32`). Per-node OAuth logins exist only for Codex (device login,
`CODEX_HOME` = the account directory, `packages/node/src/data-dir.ts:475`). The SPEC names a per-node Claude login
only as a fallback, and nothing builds it.

**How runs start Claude.** In a stream-json print session (this run's own process line):
`claude -p --input-format stream-json --output-format stream-json --verbose --model … --effort … --permission-mode
bypassPermissions --mcp-config /tmp/vibem-mcp.json --strict-mcp-config --plugin-dir …`, with
`CLAUDE_CODE_ENTRYPOINT=sdk-cli`. `HOME` is a fresh directory per container. `~/.claude` holds no credentials file,
and `~/.claude.json` has no `oauthAccount`.

**How runs start Codex.** `codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -m … -c
model_reasoning_effort=…` (`packages/agent-adapters/src/codex.ts:59-76`). `CODEX_HOME` is the account directory
(`codex.ts:8`). The adapter's item parser knows `agent_message`, `command_execution`, `mcp_tool_call`, `file_change`
and `web_search` (`codex.ts:113-130`). It has no case for `image_generation_call`.

**Design mode today.** The design mode (VM-521) draws standalone HTML in `docs/design/proposals/<KEY>/` and takes
screenshots with Playwright (SPEC §6.2.1 "Design"). The SPEC leaves artifacts and Codex images open, pending this
spike.

## 3. Findings

### 3.1 Claude: which tools a headless run gets

| Tool | In the run's tool list? | Usable? | Why |
| --- | --- | --- | --- |
| `Artifact`, `ArtifactData`, `ArtifactComments`, `ArtifactCheck` | **No** | No | Off by default for `-p` and SDK entrypoints. They also need a full claude.ai `/login`, which runs don't have (below). |
| `DesignSync` | **Yes** (deferred tool) | **No** | Every call needs a design-system authorization (`/design-login`), which a non-interactive session cannot obtain. |

**Evidence (observed in this run, 2026-12-02, no model calls spent):**

- A deferred-tool search for "artifact" in this session returns only `DesignSync`. The four Artifact tools are not
  registered.
- The recorded init event of a headless run (`packages/agent-adapters/test/fixtures/claude/resume.jsonl:1`, Claude
  Code 2.1.332, `apiKeySource: none`) lists `DesignSync` and none of the Artifact tools.
- One read-only call, `DesignSync {method: list_projects}`, was refused locally with:
  *"DesignSync needs design-system authorization, and /design-login cannot run in this non-interactive session. Ask
  the user to run /design-login once from an interactive Claude Code session on this machine — headless and SDK runs
  here then reuse that authorization."*
- The account's cached feature flags (`~/.claude.json`, `cachedGrowthBookFeatures`) have the artifact rollout flags
  on, for example `tengu_cobalt_plinth_lovage: true`. **The account has artifacts, but the run's session type and
  credential don't.**

**Why (official docs).** The Artifacts page, "Availability" table (code.claude.com/docs/en/artifacts, read
2026-12-02), says:

- Authentication: *"The session is backed by a claude.ai account: sign in with `/login` … Sessions using an API key,
  gateway token, or cloud-provider credential cannot publish."*
- Surface: *"Off by default in the Agent SDK, the GitHub Action, and MCP-server contexts, when you run Claude Code with
  `-p` from your own terminal or scripts…"*
- Plan: Pro, Max, Ultra, Team or Enterprise. Not on Bedrock, Vertex or Foundry. Not with CMEK, HIPAA or ZDR.

**Why (inferred from the shipped 2.1.334 bundle; reverse-read, not documented, may change in any release):**

- **Default off for SDK entrypoints.** Entrypoints `sdk-cli`, `sdk-ts` and `sdk-py` (also `claude-code-github-action`
  and `mcp`) report Artifacts as `sdk_default_off` unless the env var **`CLAUDE_CODE_ARTIFACT`** is truthy. A falsy
  value gives `artifact_env_off`. `CLAUDE_CODE_DISABLE_ARTIFACT=1` and `"enableArtifact": false` turn them off on
  every surface.
- **Scopes of a setup token.** `claude setup-token` runs the OAuth flow with `inferenceOnly: true`, so the token
  carries only the scope **`user:inference`**. A full `/login` asks for `user:profile user:inference
  user:sessions:claude_code user:mcp_servers user:file_upload` (plus `user:plugins` and others when registered).
- **Env-injected credentials.** The bundle has a dedicated refusal for sessions whose credential the host injects
  (`CLAUDE_CODE_OAUTH_TOKEN` is such a credential): *"Artifacts need a claude.ai login, but this session authenticates
  with a credential injected by its host environment, which takes precedence and cannot be changed here."*
- **Design scopes.** `DesignSync` needs **`user:design:read`** and **`user:design:write`**, which neither a setup
  token nor a plain `/login` carries. `/design-login` adds them to the claude.ai login ("Added user:design:read and
  user:design:write to your claude.ai login"). A hidden command `claude design-login --json [--status]` (for the VS
  Code extension) runs the same sign-in as JSON lines and refuses a TTY. VibeMachine could in principle relay it like
  `setup-token` (SPEC §17.30.1 "Log in here").

**Conclusion for Claude.** With today's account model (a vault setup token as an env var), **no Artifact tool and no
working DesignSync** are possible in a design run, whatever we configure. Getting them takes all three of:

1. a **full claude.ai OAuth login** stored in the account directory (`CLAUDE_CONFIG_DIR`). Its refresh token rotates,
   so it needs one login per node and one session at a time, exactly like the Codex device login (SPEC §17.30.1, task
   209's burnt-token lesson);
2. `CLAUDE_CODE_ARTIFACT=1` in the run's env, so the SDK default-off is lifted;
3. for DesignSync only, the design scopes from `/design-login` on that same login.

The undocumented parts (2, the env-credential refusal, the hidden `design-login --json`) are unverified live, because
this run may not call providers.

**DesignSync is not worth building on.** It syncs *design-system projects* of standalone claude.ai/design, which
closes on 2026-12-14 (tool description; docs "Move a design system from standalone Claude Design"). After that,
design systems live as artifacts and `/design-sync` publishes through the Artifact tools. The tool's lifetime is
shorter than any implementation of it.

### 3.2 Claude: reading the existing design artifact

The project's mockups artifact (the link in `docs/DESIGN.md:3`, short form `claude.ai/artifact/<id>`) is private to
the owner's account. Reading it needs the `Artifact` tool's `read` action in a session signed in to that account
(docs: "Read an artifact shared with you"). So:

- **Not possible in a run today.** No Artifact tool is registered, and WebFetch cannot read private claude.ai pages.
- **With option B below**, a run on a full login of the owner's account could read it. In `bypassPermissions` mode,
  reads of *another organization's* public artifacts are refused unless approved in the conversation. Reads of the
  owner's own artifact are not affected.
- **What runs use now:** the repo export `docs/design/mockups/project/*.dc.html` (exported 2026-11-27,
  `docs/design/mockups/README.md:3`). It stays the reference for every provider, and for reviews without claude.ai
  access.

### 3.3 Codex image generation

- codex-cli 0.173.0 has the feature **`image_generation` — stable, on** (`codex features list`). It also bundles the
  `$imagegen` skill. Its text, from the binary, says the built-in **`image_gen`** tool is the default path and
  *"Does not require `OPENAI_API_KEY`"*. Outputs go to **`$CODEX_HOME/generated_images/…`**, and the skill tells the
  model to copy finals into the repo (`output/imagegen/`). A fallback `scripts/image_gen.py` needs `OPENAI_API_KEY`
  and network access.
- Third-party write-ups (2026-04 and 2026-06) say the built-in tool works with a ChatGPT sign-in and uses
  `gpt-image-2`. OpenAI's own Codex docs found in this run do not describe it. **Not verified live** (no provider
  calls in this run).
- **Traps for VibeMachine:**
  - (a) `CODEX_HOME` is the **account directory**, so generated images would land in the node's
    `accounts/<id>/generated_images/` and pile up across sessions. A run must move them into the repo, and the node
    should sweep or redirect them.
  - (b) The adapter drops `image_generation_call` items, so they would not show in the transcript.
  - (c) Images are raster concept art, not editable HTML. They supplement the HTML mockups and cannot replace them:
    the repo outputs (`docs/design/proposals/<KEY>/*.html` + screenshots) stay the contract.

## 4. Options

### A. Keep local HTML as the only design path (status quo of VM-521)
- Cost/effort: none. Risk: none. Licence: n/a.
- Fit: matches SPEC §6.2.1 and decision "standalone claude.ai/design is not used by runs". Works for every provider
  and every reviewer.
- Loss: no live artifact link to share or comment on, and no reading of the old Design artifact. The repo export
  covers the reading.

### B. Claude per-node OAuth login for design runs (Artifacts on)
- A new Claude account method, "node login" (`claude /login` relayed like the Codex device login, or `claude
  auth login` if it can run without a TTY), stored in `accounts/<id>/` and mounted as `CLAUDE_CONFIG_DIR` for **one
  session at a time**. Design runs get `CLAUDE_CODE_ARTIFACT=1`. The harness publishes one artifact per design task,
  puts the link into the task (an artifact of kind link, never into the public tree), and still writes the repo copy.
- Effort: medium (account method, login relay, lock, env flag, harness text, tests with the fake provider).
- Risk: rotating refresh tokens (task 209: a shared login burnt a token), one session per login (a design run blocks
  other runs on that account on that node), reliance on undocumented behaviour (the env var, the env-credential
  refusal), and SPEC §17.30.1's owner decision to prefer setup tokens. Artifacts go to the owner's claude.ai gallery.
- Fit: the owner's 2026-11-30 wish (artifacts primary for Claude). Needs a DECISIONS entry.

### C. DesignSync via `/design-login`
- Builds on B plus the design scopes, relayed through `claude design-login --json`.
- Rejected: its target (standalone design-system projects) closes 2026-12-14. After that it is the artifact path of B
  anyway.

### D. Codex image generation as an optional concept-image tool
- `modes.design.tools` allows `image_gen` for Codex accounts (ChatGPT login). The harness says: concept images only,
  copy finals into `docs/design/proposals/<KEY>/img/`, HTML mockups are still required. The node redirects or sweeps
  `$CODEX_HOME/generated_images`, and the adapter maps `image_generation_call` to a tool event.
- Effort: small to medium. Risk: unverified on our setup (one small live smoke needed), images land in the account dir
  unless handled, and image calls spend the ChatGPT plan's limits.
- Independent of A, B and C.

## 5. Recommendation

**Keep A as the default now and do not build C.** In a headless VibeMachine run the Claude artifact tools are not
there with the vault setup token, by design of the CLI: an inference-only token, SDK default-off, and a refusal for
env-injected credentials. DesignSync dies with standalone Design on 2026-12-14.

Treat **B** as an owner decision. It is the only way to get Claude artifacts into runs, and it reverses the "setup
token first" stance for one account. Make it a small, verified step before any build.

Treat **D** as a small optional follow-up after one live smoke.

## 6. Phased plan

Each step ships on its own:

1. **Now (docs only, this spike).** SPEC §6.2.1 "Still open: … (VM-524)" becomes "artifacts need a per-node claude.ai
   login and `CLAUDE_CODE_ARTIFACT=1`; vault setup tokens cannot publish; DesignSync not used". The design harness
   says: "no Artifact or DesignSync tools in runs; reference = `docs/design/mockups/`; if the owner attached an
   artifact export, use it". A dev task edits SPEC and the harness text, since research runs may not change them.
2. **Live check, owner-approved, ≤ 3 tiny calls.** On one node, a throwaway Claude login in a fresh `CLAUDE_CONFIG_DIR`
   (the owner signs in once). Run `claude -p` with `CLAUDE_CODE_ARTIFACT=1` and the stream-json flags and check the
   init tool list for `Artifact*`. Run one `Artifact` read of the mockups artifact and one tiny publish. Also check
   whether `CLAUDE_CODE_OAUTH_TOKEN` + `CLAUDE_CODE_ARTIFACT=1` lists the tools and what a call answers, to confirm
   the env-credential refusal. Results go to DECISIONS.md.
3. **Codex smoke (≤ 1 call).** `codex exec` on a ChatGPT-login account: "generate a 256 px test icon with image_gen".
   Record the event shape (`image_generation_call`), the output path and the limit cost. Add a recorded fixture under
   `packages/agent-adapters/test/fixtures/codex/`.
4. **Codex adapter + harness (if step 3 works).** Map `image_generation_call` to a tool event. Add a `modes.design.tools`
   entry `codex_image_gen` (default off). The node points generated images at the session (or sweeps
   `accounts/<id>/generated_images` after the run). Harness: copy chosen images into
   `docs/design/proposals/<KEY>/img/`.
5. **Claude node login (if the owner picks B and step 2 works).** Account method "node login" for Claude, with a lock
   and the relay like the Codex device login. Design runs on such an account get `CLAUDE_CODE_ARTIFACT=1`. The harness
   publishes one artifact per design task, records the link as a task artifact (private) and still writes the repo
   copy. Owner item on finish carries the link (VM-523).

## 7. Open questions (owner)

1. Do you want option B, a per-node claude.ai OAuth login for a Claude account used by design runs (one session at a
   time, rotating refresh token), so runs can publish and read artifacts? Or do we stay with setup tokens and local
   HTML (A)?
2. May a run spend ≤ 3 small calls on the live check of step 2 (needs one interactive sign-in by you), and ≤ 1 Codex
   image call for step 3?
3. Should design artifacts be published under your account's gallery at all, or should runs keep only the repo
   copies and you upload chosen ones yourself?

## 8. Sources

Inside:
- `docs/SPEC.md:2689` (§17.30), `docs/SPEC.md:2805` (§17.30.1), §6.2.1 "Design" (VM-521).
- `packages/master/src/accounts/service.ts:28-32` (Claude subscription = setup-token → `CLAUDE_CODE_OAUTH_TOKEN`).
- `packages/node/src/data-dir.ts:18,475` (`CLAUDE_CONFIG_DIR` / `CODEX_HOME` = account dir).
- `packages/agent-adapters/src/codex.ts:8,59-76,113-130`; `packages/agent-adapters/test/fixtures/claude/resume.jsonl:1`
  (headless init tool list, 2.1.332).
- `docs/DESIGN.md:3`, `docs/design/mockups/README.md:3` (Design artifact and its repo export).
- This run's process line, env and `~/.claude.json` feature-flag cache (2026-12-02, Claude Code 2.1.334).
- One `DesignSync list_projects` call in this run (refused locally, quoted above).
- Claude Code 2.1.334 bundle (`/vibem/tools/claude/2.1.334/…/claude.exe`), strings read 2026-12-02: OAuth scope
  constants (`user:inference`, `user:design:read`, `user:design:write`), `inferenceOnly` for `setup-token`, artifact
  availability (`sdk_default_off`, `CLAUDE_CODE_ARTIFACT`), `ARTIFACT_LOGIN_HOST_MANAGED_MESSAGE`, `design-login --json`.
- codex-cli 0.173.0 (`codex features list`; native binary strings: `$imagegen` skill text, `image_generation_call`,
  `generated_images`).

Outside:
- Claude Code docs, "Share session output as artifacts", https://code.claude.com/docs/en/artifacts (read 2026-12-02):
  Availability table, Read an artifact, Sync a design system, Move from standalone Claude Design.
- Claude Code docs, settings reference, https://code.claude.com/docs/en/settings-reference (read 2026-12-02):
  `enableArtifact` ("no file can turn it back on").
- Community bug report "Artifact tool not loaded in claude -p even with enableArtifact: true",
  https://claudeissues.com/issue/80606-bug-artifact-tool-not-loaded-in-claude-p-even-with-enableartifact-true-in-user-s
  (consistent with the SDK default-off above).
- OpenAI Codex authentication docs, https://developers.openai.com/codex/auth (ChatGPT sign-in vs API key).
- D. Vaughan, "Image Generation in Codex CLI: gpt-image-2, the $imagegen Skill…", 2026-04-27,
  https://codex.danielvaughan.com/2026/04/27/codex-cli-image-generation-gpt-image-2-visual-development-workflows/ (third party).
- "Codex CLI Visual Workflows … v0.137", 2026-06-04,
  https://codex.danielvaughan.com/2026/06/04/codex-cli-visual-workflows-image-input-gpt-image-2-generation-asset-pipelines-v0137/ (third party).
