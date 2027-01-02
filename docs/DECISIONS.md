# VibeMachine — owner decisions

Planning chat with the owner, 2026-11-24. Newest decisions at the bottom; never reversed without the owner.

1. VibeMachine is a new product, not a fork of an existing agent web UI; AGPL-licensed tools are used for ideas
   only, **no code copied** (option A). All dependencies permissive so the licence stays the owner's choice.
2. Providers v1: **Claude Code and Codex CLI** only.
3. Architecture like Kubernetes: **master + nodes**; the master is also a node with its own rules. **One image**
   `vibemachine` with roles master / node / master+node; compose profiles for master, node, bundled Gitea.
4. Git provider: **bundled Gitea or the owner's existing Gitea**; code moves between machines through git, not NFS.
   NFS/Samba only for large data, decided separately.
5. **One run per project at a time** (v1). Merge conflicts handled by merge runs with a separate prompt the agent
   may edit (versioned).
6. **Docker runtime from the start** (per-project run image built on top of `vibemachine-run`).
7. **Single owner**; access only from LAN + VPN in v1; **login + automatic login from trusted networks**; TLS later.
8. Projects are created **by name only**; display name renameable; folder slug is immutable.
9. A project has **N repos** (workspace / code / reference), e.g. SyncMusic internal + public repo.
10. **Controllers**: one pinned controller per project + one global controller. Runs are read-only in UI;
    manual chats remain.
11. **Inbox**: structured questions/approvals from agents in one inbox for all projects, separate menu with badge;
    push via PWA web push, Telegram optional.
12. Memory: **structured memory in the DB replaces a hand-kept progress file**; git gets a generated export.
13. `done` only via a **testing session**, switchable per project.
14. On usage limits: **default wait**, behaviour configurable (wait / fallback / ask). **Account pool** with
    switching between accounts when limits run out.
15. **Hardware is a node resource**; node settings decide what may be passed into Docker.
16. Default MCP servers preinstalled: only those without paid keys (playwright, chrome-devtools, context7,
    deepwiki, fetch for codex, gitea with auto-provisioned token).
17. CLI name: **`vibem`**. Product name: VibeMachine.
18. Default models: **dev on Opus**, test/merge on Sonnet, controller on Opus.
19. UI: **own visual style** (not the owner's generic design system); design in `docs/DESIGN.md`.
20. Development of VibeMachine first runs under the owner's **previous agent supervisor** (a shell loop over a task
    file); VibeMachine runs beside the existing tools during development (port 3100) and does not replace them
    until the owner decides (see 39).
21. **Everything in English**: docs, prompts, code and the UI (English-only, no uk locale). The owner may still
    chat in Ukrainian.
22. **UI palette: orange shades, no purple/violet.** Orange is the accent (primary action, "needs you", blocked,
    approvals); review/test use yellow instead of purple. Tokens in `docs/DESIGN.md`.
23. **Node resource limits** (owner 2026-11-25): nodes have an owner-set allocatable budget and per-run maximum for
    CPU, memory, disk and PIDs; runs have requests (reserved by the scheduler) and limits (enforced by Docker /
    measured for disk). **GPUs** (NVIDIA/AMD/Intel) are node resources usable by runs and limitable (count,
    exclusive/shared, VRAM monitored). SPEC §4.7.1, §4.8.
24. **MCP servers can be added from the UI** (owner 2026-11-25): global or per project, stdio (npx/uvx/pip/docker/
    binary) or remote http/sse, secrets from the vault, JSON/TOML import, per-node install into a tool cache, health
    check with tool list and context-cost estimate. SPEC §13.
25. **Native install without Docker** (owner 2026-11-25): install script/bundle with systemd units; nodes offer a
    `host` runtime (systemd transient units with cgroup limits) besides `docker`. Supersedes "Docker only" in #6 for
    environments without Docker; Docker stays the default where available. SPEC §3.4.
26. **Everything must work as root** (services and runs; host-run user configurable, root flagged + audited). SPEC §3.4.
27. **Prompt builder** for dev/test/merge: structured options (full tests or not, allowed actions, …) + free-text
    blocks per layer, preview with tokens, versions. SPEC §6.3.1.
28. **Controllers can change all settings**; they use a **built-in MCP server** (`vibem-mcp`) and **built-in skills**.
    Refines principle 2 (CLI stays the default for unattended runs). SPEC §1.1, §10, §13.1, §13.2.
29. **Architecture foundations** (owner 2026-11-25): optimistic concurrency, idempotency keys, durable outbox,
    extension interfaces, artifacts, worktree per run, full version stamping of runs, normalised usage, log/trace
    correlation + metrics, master→node tunnel; plus automations (hooks), environments/deployments, integration
    strategy (direct or PR), project templates, project export/import, context providers. SPEC §17.
30. **Workbench** (owner 2026-11-25): built-in browser (live view, owner and agent share the same Chromium session),
    file viewer incl. images/PDF/diffs (read-only v1), terminals (workspace, run, node host). SPEC §14.1.
31. **More foundations** (owner 2026-11-25): entity history + undo, runaway guards + rate limits, jobs for long
    operations, cursor pagination/list conventions, event schema versions, model policy, inbox auto-resolve + owner
    timezone, optional config-as-code sync, run network policy, upgrades without killing runs + single-master lock.
    SPEC §17.18–17.27.
32. **Containers and images control** (owner 2026-11-25): mandatory `vibem.*` labels (injected for agent-started
    containers), per-node inventory, project Containers tab and node Docker section, actions (logs, stop, remove,
    rebuild, prune as jobs), orphan detection. Unmanaged containers read-only by default. SPEC §17.28.
33. **Live run monitor and manual control** (owner 2026-11-25): process tree, background jobs, ports, child
    containers, browser sessions, subagents of a running run; owner/controller can kill processes, pause/resume, stop
    gracefully or kill, change time and resource limits live, and **steer** the running session with a message.
    SPEC §17.29.
34. **Node data directory** (owner 2026-11-25): one read-write data dir per node for tools (claude, codex, MCP
    servers, versioned + autonomous updates without rebuilding images), per-account credentials (mounted read-write
    into one session at a time) and shared configs. Answers the agent's credentials question (task 41/209). SPEC §17.30.
35. **No hard image size budget** (owner 2026-11-25; the 400 MB limit came from the planning task 7 and is dropped):
    image sizes are only reported by the gate/compose smoke, with a warning when an image grows >20 % between builds
    (catches accidental bloat such as dev dependencies), never a failure.
36. **Licence: MIT** (owner 2026-11-25) — the placeholder stays.
37. **Provider auth distribution** (owner 2026-11-25): Claude via long-lived `setup-token` in the master vault (env
    per session); Codex via an independent device-code login per node; API keys from the vault; secrets only over the
    node channel, never on node disk; account × node state with one-click re-login. SPEC §17.30.1.
38. **Provider test kit** (owner 2026-11-25): mock `claude`/`codex` CLIs with the real output formats, scenario DSL
    with real tool effects and failure injection, scenario library for acceptance, record/replay, format-drift
    conformance. Tests never need a subscription. SPEC §17.31.
39. **Dogfooding after M5, gated by owner testing** (owner 2026-11-25): after M5 acceptance the agent pauses for
    the owner's manual testing (a manual test guide); only after the owner's OK VibeMachine's own development moves
    from the previous supervisor to a stable VibeMachine **prod** instance (port 3200) that never deploys itself; new
    builds go to the dev instance (3100) and are promoted to prod only with the owner's approval. The previous
    supervisor stays paused as fallback. ROADMAP M5.5.
40. **Login always, 48 h sliding sessions** (owner 2026-11-25): no automatic login for whole networks; sessions
    slide for 48 h of inactivity (auto-refresh on use), absolute max 30 days; auto-login only for explicitly listed
    single addresses, off by default. Supersedes the trusted-network part of decision 7. SPEC §12.
41. **Threat model + security test sessions** (owner 2026-11-25): `docs/SECURITY.md` (trust boundaries, threats,
    controls, how each is verified); every 5th testing session is a security session following it.
42. **MVP = M0–M5.5** (owner 2026-11-25); M6–M8 = v1 complete.
43. **Stay on TypeScript; fast CLI + performance budgets** (owner 2026-11-25): no language change (backend is not the
    bottleneck: master 62 MB RSS, API 3–7 ms on the Pi). The `vibem` CLI is bundled with compile cache (target ≤ 150 ms
    cold start, was ~350 ms); the gate reports perf budgets (CLI start, API p95, master/node RSS) and warns on >20 %
    regressions. A Go rewrite of the node daemon stays an option for later only. Tasks 227, 228.
44. **Internal master⇄node TLS with a self-signed CA** (owner 2026-11-25): the master's own CA, pinned via the join
    token; with it nodes receive secrets without the insecure flag. Public HTTPS stays later (M9). Task 260.
45. **No provider CLIs or optional tools in images** (owner 2026-11-25): Claude Code, Codex, Playwright + its
    browsers, chrome-devtools, MCP servers and similar optional tools are not baked into `vibemachine-run` (or any
    image); nodes install them on first use from the official sources into the node data dir (`tools/`, versioned)
    and keep them updated (§17.30). The base image keeps only the OS, language runtimes (Node, Python/uv), git, build
    tools and **system libraries** that tools need at runtime (e.g. Chromium's shared libs/fonts — they cannot be
    installed later without root/apt). Supersedes "fallback copies" in SPEC §17.30. Task 259.
    Workbench features stay unchanged (built-in browser, terminal, file viewer — SPEC §14.1): terminal and files need
    no extra tools. **The preinstall list is a master setting**: while installing/setting up the master the owner
    chooses which tools every node installs right away (global config `tools.preinstall`; pre-selected: Claude Code,
    Codex, Playwright + Chromium; optional: MCP servers and any tool added to the catalog later). A node asks nothing:
    on join (and whenever the list changes) it receives the list from the master and installs it as jobs. Anything not
    on the list is installed on first use. The list is edited later in global Settings → Tools (optional per-node
    exclusions, e.g. a node without a browser).
46. Owner answers 2026-11-25: timezone **Europe/Lisbon**; Codex/OpenAI cost stays `n/a`; MCP `default_modes` is only
    a UI hint; the run image size (~3.8 GB without the CLIs) is fine.
47. **Preview hostnames** (owner 2026-11-25): per-run preview origins `<run>-<port>.<suffix>`; default suffix is a
    public wildcard IP DNS service (`<master-ip-dashed>.sslip.io`, nip.io as alternative) so it works with zero setup in
    LAN and VPN; the owner can set an own wildcard domain in Settings (`VIBEM_PREVIEW_HOST` / config `preview.host`),
    with step-by-step DNS instructions in the docs and UI (router/dnsmasq, Pi-hole, AdGuard Home, Umbrel, VPN DNS) and
    a built-in "check DNS" button. Task 253.
48. **ntfy as a notification channel** (owner 2026-11-25): besides web push and Telegram — public ntfy.sh or a
    self-hosted server (optional bundled compose profile `ntfy` for LAN/VPN-only push), with answer buttons for inbox
    items. Task 289.
49. **Seed tool catalog with descriptions** (owner 2026-11-26): curated useful tools (agents, browser testing, code
    search/refactor, data, quality/security, performance, git/CI, media, toolchains, keyless MCP servers) with
    descriptions, official sources and sizes in `docs/TOOLS-CATALOG.md`; `recommended` preset ≈ 1.3 GB per node. Task 296.
50. **Packages via Nix** (owner 2026-11-26): system packages install without root into the node data dir via a
    single-user Nix store mounted at `/nix` (read-only in sessions), official cache, pinned nixpkgs, profiles `shared`
    and per project, declarative lists replicated to all nodes, agent requests with policy `catalog` (default: catalog
    auto, others need approval), and a **Packages UI** for control. SPEC §17.32. Tasks 297–299.
51. **Controllers: approvals and security keys owner-only by default, with danger switches** (owner 2026-11-26):
    confirms the agent's restriction (task 306) and adds owner-only toggles `controllers.allow_approvals` /
    `controllers.allow_security_changes` (default off) in a red Danger zone with a loud warning, password re-entry,
    auto-revert timer, audit and a persistent banner while on. Refines decision 28. Task 319.
52. **Any git, Gitea optional** (owner 2026-11-26): providers `builtin` (bare repos hosted by the master over smart
    HTTP — the default without external setup), `generic` (any remote via vault credentials or SSH deploy keys, no
    API), `gitea`, later `github`/`gitlab`; capability flags with graceful degradation; mixed providers per repo and
    mirror remotes. Supersedes decision 4's "bundled or owner's Gitea" as the only options. SPEC §17.33. Tasks 321–324.
53. **Workshop projects** (owner 2026-11-26): `kind: workshop` for ad-hoc/rare work (chat-first, files auto-committed,
    chat summaries, runbooks on demand or on rare schedules — **ask first by default**, cron/auto per runbook — sleep
    when idle, promote to product, import plain folders). SPEC §17.34. Tasks 328, 329, 330, 331.
54. **Parallel lanes** (owner 2026-11-26): default one stream per project; the controller may open lanes for
    independent work (disjoint tasks and owned paths), up to `parallel.max_lanes` (default 2) concurrent dev runs,
    serialized merges, tests exclusive. SPEC §17.35. Task 114 (moved from M9 to M5).
55. **No importer for the previous supervisor** (owner 2026-11-26): VibeMachine is meant for general use where
    that tool does not exist; existing projects (incl. VibeMachine itself at M5.5) are moved by hand. Task 100 cancelled; generic imports
    (plain folders, project export/import) stay.
56. **Workshops can attach existing repos** (owner 2026-11-26): cloned/fetched before every chat and runbook run
    (e.g. an upstream tool for debloatTV). SPEC §17.34.
57. **`parallel.max_lanes` defaults to 1 and only the owner can raise it** (owner 2026-11-26; refines decision 54):
    owner-only key; controllers open lanes only within what the owner allowed. SPEC §17.35.
58. **Repo credentials and remotes are owner-only** (owner 2026-11-26): confirms the agent's restriction (task 337);
    controllers cannot bind credentials to repos or change remotes, no "git-use" secret delegation. Can only be
    relaxed together with the danger switch `controllers.allow_security_changes` (decision 51).
59. **Git providers configurable at runtime** (owner 2026-11-27): several providers at once (builtin, Gitea, generic,
    later GitHub/GitLab) managed in Settings → Git (owner-only), one default for new projects, per-project choice at
    creation; existing projects keep their repos. Moving a project between providers: not planned (task 367 cancelled);
    by hand via mirror → push → change remote. Task 366.
60. **Automations stay owner-only** (owner 2026-11-27; confirms task 159): controllers may only propose an automation
    via the inbox (owner approves → created). Relaxed only with `controllers.allow_security_changes` (decision 51).
61. **Controller MCP tool set** (owner 2026-11-27): the built-in `vibem` MCP for project controllers adds `config`,
    `runs` and `prompts` (project scope) to the lean set (tasks, milestones, inbox, memory, search); the global
    controller additionally gets `projects` and `nodes`. Owner-only keys stay refused.
62. **Fonts: OFL-1.1 allowed for font assets only** (owner 2026-11-27): Inter and JetBrains Mono are bundled with the
    web app (self-hosted, no Google Fonts requests) and listed in `THIRD_PARTY.md`; code dependencies stay
    MIT/Apache/BSD/ISC/0BSD. Workshop UI (task 331) moved to M5.
63. **Adding nodes: manual or autonomous** (owner 2026-11-27): the recommended way is a one-time **bootstrap line**
    (`curl … | sudo sh`) that installs a probe; a provisioning agent inspects the machine, proposes a plan, executes it
    after the owner's OK (dangerous steps approved individually, never cutting remote access), joins the node and saves
    a reusable node recipe. Manual join stays. Supported node OSes: full Linux distributions with systemd (server or
    desktop: Debian, Ubuntu, Fedora, Arch, …); SteamOS/immutable console OSes are out of scope. SPEC §17.36. Tasks 420–422.
64. **Self-test + "Diagnose with controller"** (owner 2026-11-27): `vibem doctor` checks master and nodes; any failure
    can be handed to the global controller, which reads logs, explains, proposes fixes and applies them after owner
    approval; local `vibem-master doctor --fix` fallback. SPEC §17.37. Tasks 423, 424.
65. **Delete project** (owner 2026-11-27): owner-only, confirm by typing the name, plan preview; repos VibeMachine
    created are deleted by default (per-repo keep), external remotes are never deleted (only unlinked), node data and DB
    data are removed, export offered first; 7-day trash with restore, then purge job. Archive stays as the non-destructive
    option. Workshop attached-repo forks: not needed (owner). Tasks 452, 453.
66. **Owner answers 2026-11-28** (tasks 485–488): (1) workspace terminals run in the agent's environment (tools, Nix,
    env, project secrets, optional account and root), auto-commit on close and merge like chats by default
    (`terminal.merge`), with helpers to make system changes permanent; (2) check whether sessions on one node may share
    one account dir (codex locks) and relax the single-writer rule per node if safe; (3) host `setup.sh` runs as the run
    user, system steps via an owner-only `host.root_setup`; (4) `notifications.allow_approvals` for all channels,
    **default on**, per-channel override and a warning; (5) M6 acceptance (PWA/web push) checked by the owner at M5.5
    via the Chrome insecure-origin flag. Lanes: tests wait for lanes and the conservative overlap check stay.
67. **Full machine access mode** (owner 2026-11-28): owner-only, opt-in on the node (`allow_full_access`) and on the
    project (`full_access`): host runtime with passwordless sudo for the run user (or root), all actions allowed, network
    full; Docker equivalent = container root with default capabilities. Loud badges + audit; off by default and never
    implied on the master Pi. Task 489.
68. **Public code repo, private companion repo** (owner 2026-11-29, task VM-57): the code is published at
    `github.com/vibemachine-hq/vibemachine` (push mirror of the primary Gitea's `main`). Installation-specific
    material — the owner's dev/prod deploy scripts and compose overrides, host wrappers, the dogfooding runbook, the
    manual test guide, host reports and host operating rules for agents — lives in a separate Gitea-only repo
    (`vibemachine-internal`, attached to the project as repo `internal` at path `internal/`, never mirrored); it
    deploys the public checkout it finds (`VIBEM_CODE_DIR`, the parent directory or a sibling `../vibemachine`). The
    old task-file backlog and supervisor leftovers are deleted (the backlog lives in VibeMachine). The public tree
    names no personal identity (single contact `vibemachinehq@gmail.com`, licence holder "VibeMachine contributors"),
    no real LAN addresses or host names (examples use `10.0.1.x`, `192.0.2.x`, `gitea.example.com`); the gate's
    public-tree check fails on a deny-list stored only as salted hashes (`scripts/public-tree-denylist.json`, plain
    list in the private repo). History rewrite of the published identity is a separate step (VM-58).
69. **Runs use the node's resources by default** (owner 2026-11-29, task VM-130; supersedes the node reserve default
    1 CPU / 2048 MB of task 131 and the run limit defaults 2 CPUs / 3072 MB of task 212): `resources.limits.cpus` and
    `.memory_mb` default to null = the node's per-run max; a number in any layer caps the run, and a number above the
    node's per-run max is capped at it with a note — runs never wait for it. Default node reserve: 0 CPU (CPU limits
    only throttle; run containers get a low CPU weight instead) and memory max(768 MB, 10 % of RAM) capped at 4 GB.
    Every run keeps a hard memory limit (never unlimited) plus a high OOM score and `memory.high` below the limit, so
    the kernel reclaims and kills run processes before the master, the node or other host services. Requests still drive
    placement. **Concurrent runs**: a run with an automatic memory limit that starts next to others gets
    min(per-run max, allocatable − the memory limits of the node's other active runs), with its request as the
    floor; automatic CPU is not shared (all of the per-run max: throttling plus CPU weight keep runs fair).
    **Superseded 2026-12-01 (owner, task VM-303):** placement blocks only the minimum — a run reserves its requests,
    and its automatic memory limit is the node's per-run max like automatic CPU, never shared with other runs' limits;
    limits may overcommit the node's RAM (the hard per-run limit and OOM score 800 keep the host safe). The concurrent
    rule gave the first run on a node most of the memory and later ones the 2048 MB floor (a run was OOM-killed).

70. **Integrations: one model for everything external** (owner 2026-12-06, agreed in the global controller chat; task
    VM-816, SPEC §17.44): git hosts, registries, notification services, AI providers, trackers, deploy targets, secret
    managers and third-party MCP servers become one entity, the integration (kind, provider, URL, auth as a secret
    ref, detected capabilities, allowed projects, health); one provider fills several roles with one credential, and
    projects pick an integration per role. The platform core calls provider APIs directly. **Agents use integrations
    through `vibem` (CLI/MCP), executed by the master with its credentials** — provider tokens never enter run
    containers. Third-party MCP servers are an optional "MCP for agents" toggle on an integration, fed from the same
    credentials, preferably through a master-side proxy. **The MCP catalog moves under Integrations as its own tab;
    Claude and Codex accounts move to Integrations › AI;** Settings keep only global behaviour. **Old API endpoints and
    CLI commands stay as deprecated aliases**; nothing that works today breaks. Order: core (M13) → AI → Git →
    Registry → Notifications (not Gotify/Pushover) → Trackers with intake rules → Deploy → Vault only; later SSO; not
    wanted: storage/backup, network, mobile stores; undecided: monitoring, Figma. Testing: adapter contract tests on
    recorded HTTP, self-hosted providers in containers, live smoke tests for cloud providers as owner checks with
    owner-provided test tokens.

71. **One Tools section: Tools and Packages merged** (owner 2026-12-06, request in the global controller chat; task
    VM-865, SPEC §17.32.1): one list per scope is the only way to add a tool, for the owner and for agents; the nix
    package lists are derived from it and no longer edited by hand. A nixpkgs package that is not in the catalog becomes
    a custom entry. `vibem pkg install|rm` stay as deprecated aliases; agent requests keep their approval policy
    (`packages.agent_policy` → `tools.agent_policy` with an alias). The nixpkgs revision, pins, sync and gc stay as
    internal machinery under Tools → Advanced (Nix). Migration with a dry-run diff first; no node loses a package.

## Agent decisions

- 2026-11-24 (task 7): the `vibemachine` image has **no git binary** (keeps it under the 400 MB budget: 363 MB
  arm64). Git work (merges, pushes) runs on nodes in `vibemachine-run` containers, matching SPEC §6.5 "master
  (via a node)". npm/yarn/corepack are also removed from the runtime image. tini is the entrypoint.
- 2026-11-24 (task 1): TypeScript 6.0 rather than 7.0 because typescript-eslint does not support TS 7 yet.
- 2026-11-24 (task 3): API conventions not fixed by the planning docs, now in API.md "Conventions": `{items}` list
  envelope, 201 on create / 200 `{ok:true}` on delete and actions, id-or-slug/key path params. Schema additions:
  task `waiting_on`, inbox item `gate`, account `usage_windows {five_hour, weekly}`, milestone `acceptance` as a
  list of strings. OpenAPI is built with zod's `z.toJSONSchema` + a small builder (no extra dependency).
- 2026-11-24 (tasks 115–117): `GET /version` returns the shared `VersionInfo` `{version, protocol, api}` (SPEC's
  `proto` is the field name inside node WS messages, not this endpoint). `GET /openapi.json` is **public** — it
  describes the API and holds no data. Logged request URLs have secret-looking query parameters (`token`,
  `access_token`, `key`, `*_token`, …) redacted, and 404 messages never echo the query string.
- 2026-11-24 (task 4): config module in `packages/shared/src/config` (`ConfigSchema`, `DEFAULT_CONFIG`,
  `resolveConfig` with provenance). SPEC §5 gained `merge` entries in the per-mode maps (`limits.fallback`,
  `placement`) and `context.dynamic_budget_tokens` (the §6.3 "configurable" budget); arrays and label maps replace
  instead of merging; strict keys. `GlobalConfig` is now the override-layer schema. Where the *mode* layer is
  stored is left to the config API task; `resolveConfig` takes it as an explicit layer.
- 2026-11-24 (task 6): database layer. SQLite via better-sqlite3 13 (ships N-API prebuilds, no native build on the
  Pi) + drizzle-orm; SQL migrations generated by drizzle-kit and committed in `packages/master/drizzle/` (shipped
  via the package `files`, so `pnpm deploy` puts them next to `dist/`). DB path from `VIBEM_DB_PATH` (default
  `<VIBEM_DATA_DIR>/vibemachine.db`). Schema additions to SPEC §4: project `key_prefix` (immutable, derived from the
  slug, see §4.1) with an internal task counter, task `seq`, run `created_at` (queue order before `started_at`), a
  `prompt_versions` table, `events.seq` as the integer cursor. Enum values are not CHECK-constrained in SQL (zod
  validates at the API boundary); FKs cascade from projects/nodes/prompts and set null for optional links (milestone,
  parent task, node/account of a run, device lock, superseded memory). Repositories return the shared zod shapes
  (`key_prefix` / run `created_at` were added to them in task 120). The Dockerfile prunes better-sqlite3 sources/other-platform prebuilds and
  drizzle-orm maps/CJS/typings from the master bundle (~73 MB → ~10 MB added) to stay within the 400 MB image budget.
- 2026-11-24 (task 120): vitest resolves workspace packages to their **sources** in the SSR environment too
  (`ssr.resolve.conditions` with `@vibem/source` in `vitest.config.ts`); before, master tests silently ran against a
  stale `packages/shared/dist`.
- 2026-11-24 (task 10): owner auth details not fixed by SPEC §12: first run uses **`POST /auth/setup {password}`**
  (public, only while no password exists; 409 afterwards; it opens a session). Logout is `POST /auth/logout`.
  `GET /auth/me` is public and returns `{setup_required, authenticated, via, scope, expires_at}`. Password 8–1024
  chars, argon2id via `@node-rs/argon2` (19 MiB, t=2, p=1). Session cookie `vibem_session` (HttpOnly, SameSite=Lax,
  Path=/, Secure only over https so LAN http keeps working), 30-day sliding expiry, only the SHA-256 of the 32-byte
  secret is stored (`sessions` table; password hash in the single-row `owner` table). Login rate limit: 5 failures per
  IP within 15 min → 429 `rate_limited` with `Retry-After`; logins are serialised so parallel guesses cannot outrun
  it; in memory (reset on restart). Before setup, anyone who can reach the master can claim it — first-run setup is
  expected right after install (task 11 trusted networks / deployment docs should say so).
- 2026-11-24 (task 11): trusted networks are **master env settings** (`VIBEM_TRUSTED_CIDRS`,
  `VIBEM_TRUSTED_PROXIES`), not keys of the layered config: project config is writable by controller tokens, so a
  `trusted_cidrs` there would let a controller grant owner access to any network. Empty by default (always ask).
  Proxies are passed to Fastify `trustProxy` (proxy-addr), so `request.ip`/`request.protocol` come from
  `X-Forwarded-For`/`-Proto` only through trusted hops; the first untrusted hop is the client. Trusted clients get a
  per-request owner principal (`via: trusted`), no cookie is issued. With Docker port publishing, LAN clients keep
  their source IP, but connections from the host itself arrive from the bridge gateway — trust the host via its
  LAN address or the gateway explicitly. A UI editor for these settings (Settings screen) needs a non-layered,
  owner-only settings store; it is left to the Settings task.
- 2026-11-24 (task 12): API tokens are sent as `Authorization: Bearer vbm_<43 chars>`; only the SHA-256 of the
  secret is stored. A bearer header always wins over cookie and trusted network and is never widened: a run token
  from a trusted LAN address stays run-scoped, an invalid/expired one makes the request anonymous (401). Scopes:
  `controller:<project>` is stored with the project ULID (slug accepted on create); `run:<id>` tokens die as soon as
  the run reaches a terminal status (no expiry bookkeeping needed); tokens of deleted projects/nodes die too; a new
  scope `join` (route scope `join`) is reserved for single-use node join tokens. Project isolation is enforced by
  the route guard from the path (`/projects/:id…`, `/tasks/:id…`, `/runs/:id…`, `/memory/:id`, `/inbox/:id…`),
  `?project=` or body `project_id`/`project`: another project → 403 `forbidden`, a missing object → 404 for confined
  tokens; routes without a project target (lists) must filter by `projectRestriction(grant)` in their handler.
  Global inbox items are reachable only by owner and global controller.
- 2026-11-24 (task 13): the WS event `seq` is the `events` table seq — every durable bus event is an activity-log
  row (task/run/inbox/… changes double as the audit trail), so resume needs no second log. High-volume `run.event`
  and `node.heartbeat` are not stored (transcripts have their own storage) and carry the last durable seq.
  Replay and subscription happen in one synchronous step (SQLite and publishing are synchronous), so no event can
  fall between them. `@fastify/websocket` (MIT, on `ws`) is registered on the root app for all WS routes.
- 2026-11-24 (tasks 121–124): browser hardening for cookie/trusted callers. An unknown `Host` is not rejected (the
  master must stay reachable under names the owner has not configured yet); it only loses trusted-network auto-login
  and must log in — DNS rebinding cannot reach the cookie of the real host, so this closes the hole without a
  hard 421. New env `VIBEM_PUBLIC_HOSTS` (names, no port) and `VIBEM_ALLOWED_ORIGINS` (full origins, for a UI dev
  server or a separate UI host). Every request without a bearer token that carries a foreign `Origin` is rejected
  with 403 (all methods and WS upgrades, also anonymous ones such as `/auth/logout`), so CSRF needs no token scheme;
  same-origin is computed from the request's scheme/host/port as resolved through trusted proxies
  (`X-Forwarded-Host/-Proto`). The session cookie is re-issued whenever the expiry slides (at most once per touch
  interval). Free-text inputs got limits: names 100, titles 200, bodies 64 KiB (`TEXT_LIMITS` in shared).
- 2026-11-24 (task 18): secrets vault. Without `VIBEM_MASTER_KEY`/`VIBEM_MASTER_KEY_FILE` the master generates
  `<data dir>/master.key` (0600) instead of refusing to start, so a fresh install works out of the box; the key then
  lives in the same volume as the database (a backup of the volume contains both — set a docker secret to separate
  them). Values are stored as `v1.<base64url(iv|tag|ciphertext)>` with the secret name as AAD. A wrong key does not
  stop the master (secret metadata stays listable, decrypting fails with 500 `internal`, unreadable names are logged);
  there is no key-check record, so with zero stored secrets a changed key goes unnoticed. Secret names must be env
  var names (they become run env vars). Deleted/rotated values stay registered with the redactor for the process
  lifetime (they may still appear in running containers' output). The event bus redacts every summary/data (vault
  values + token patterns, now including `vbm_` tokens) before storing or broadcasting. `vibem secret` lands with the
  CLI task (26).
- 2026-11-25 (task 14): Gitea tokens are scoped by category, not by repo, so repo-scoped credentials use a
  **machine account per project** (`vibem-<slug>`) that is a collaborator on that project's repos only. Gitea
  requires basic auth to manage a user's tokens: each issue resets the machine account's password to a fresh random
  value (admin API), uses it once and never stores it. The Gitea URL/owner come from env (`VIBEM_GITEA_*`), the
  admin token from the vault — no settings API for the provider yet (Settings screen, M4). Integration test:
  `scripts/gitea-it.sh` (throwaway `vibem-test-gitea`, 512 MB, port 3118); not part of the gate (needs Docker).
- 2026-11-25 (task 15): project creation does **not** create a controller record yet — a controller is a
  `controller` run (SPEC §10) and lands with the controllers manager (M5). Repo provisioning is synchronous in the
  request (Gitea calls take well under a second); on failure the project row and created remote repos are rolled
  back. Without a configured git provider projects are still created (empty remotes) so the master is usable
  stand-alone; repos can get remotes later via `PATCH /projects/:id/repos/:repo` (task 16). The workspace repo is
  seeded through Gitea's contents API, so the master needs no git binary (DECISIONS task 7).
- 2026-11-25 (task 19): task status rules beyond SPEC §4.3 — `reopen` also moves `backlog` → `ready` (no separate
  action); owner/controller `done` works from any open status; merge and chat runs follow the dev-run action set;
  test runs cannot `done` a task with `owner_review` (they `verify`, the owner approves). `require_test_verification:
  false` is not honoured yet (needs the config API, task 17). Bulk ops are not atomic (per-op results) so a large
  import reports exactly which items failed.
- 2026-11-25 (task 149): optimistic concurrency — the version check happens in the request handler right before
  the write; better-sqlite3 is synchronous and handlers do load → check → write without awaiting, so two requests
  with the same `If-Match` cannot both pass (race test in `packages/master/test/concurrency.test.ts`). The node's
  software version field, formerly `Node.version`, is now **`vibem_version`** so `version` is the concurrency counter
  on every entity (migration 0002 copies the old values; prompts keep their own content `version`, which is bumped
  on every change and serves as ETag too). `DELETE` honours `If-Match` as well; API token `last_used_at` touches do
  not bump the version (metadata only).
- 2026-11-25 (task 150): idempotency keys are handled centrally in `registerRoute` for every authenticated POST
  (table `idempotency_keys`, migration 0003). Only 2xx responses are stored, so a request that failed can be retried
  with the same key; the fingerprint is a hash of method, route, params, query and body (sorted keys) — the body
  itself is never stored. `POST /tokens` is excluded (its response holds the token secret). A key whose request is
  still running answers 409 (in-memory guard; one master process). Expired rows are purged on writes at most once a
  minute until the jobs system (task 172) runs a scheduled cleanup.
- 2026-11-25 (task 151): durable outbox — `EventBus.atomic(fn)` runs a change and its event rows in one SQLite
  transaction (nested calls are savepoints) and hands events to live listeners (WebSocket fan-out) only after the
  outermost commit; services (tasks, projects) and the token/secret routes write through it. WebSocket clients are
  not persisted consumers: they resume with `since_seq` from the `events` table as before. Durable consumers
  (notifications, webhooks, automations — later milestones) register with `app.outbox` (`OutboxDispatcher`): cursor
  per consumer in `outbox_cursors` (migration 0004), at-least-once in `seq` order, retry after a failed handler
  without skipping, `lag()` for the metrics endpoint (task 153). Exception: the async project create keeps its
  provider saga — the project row is written before provisioning (rolled back on failure) and `project.created`
  commits after it, so a crash in between leaves a project without its event.
- 2026-11-25 (task 152): extension interfaces live in `packages/shared/src/extensions/` with an `ExtensionRegistry`
  (kind → name → implementation, capability lookup); fakes in `@vibem/shared/testing` (the git fake stays in the
  master because it shares Gitea naming code that uses `node:crypto`). `GitProvider.kind` became `name` +
  `capabilities` (`repos`, `scopedTokens`, `pullRequests`); the project service checks `capabilities.repos` instead
  of the `none` name. `VIBEM_GIT_PROVIDER` accepts any registered name (unknown → startup error instead of an env
  validation error). The interfaces for runtimes, adapters, notifications, triggers, artifacts, context and
  integration are first drafts; the tasks that implement them may refine signatures (update docs/EXTENDING.md).
- 2026-11-25 (task 153): correlation uses AsyncLocalStorage per request (`observability/context.ts`); request logs
  get `request_id`/`trace_id` from the child logger, the pino mixin adds `project_id`/`task_id`/`run_id`/`node_id`
  annotated by the route guard and the task service; events store the same five fields (migration 0005). Metrics
  are served at `/api/v1/metrics` (owner/trusted or global controller token — Prometheus supports bearer tokens)
  by a small built-in Prometheus text writer instead of `prom-client`, keeping the image under its size budget; no
  OpenTelemetry SDK yet — only W3C `traceparent` ids, compatible with a later OTel exporter.
- 2026-11-25 (task 170): entity history is written by the repositories (`entity_history`, migration 0006) on every
  insert/update/delete of tasks, projects, milestones and the global config — so side-effect changes (a deleted
  dependency, a cascaded status) get versions too — with the actor from the correlation context (`system` outside
  requests). Prompts keep their own `prompt_versions`; skills/MCP/automations/environments join when they exist.
  Revert restores the entity's editable fields (tasks: also status, attempts, handoff, …; references to deleted
  tasks/milestones are dropped) as a new version; deleted entities cannot be reverted (409). Undo goes back to the
  version before the actor's first change in the range, deletes tasks/milestones the actor created, and skips
  entities changed by someone else afterwards or deleted; it previews by default. Retention: `history.purge()`
  exists; the configurable schedule arrives with the config API (task 17) and jobs (task 172).
- 2026-11-25 (task 171): guard and rate counters live in memory (a master restart gives running runs a fresh
  allowance; runs stay bounded by `max_run_minutes`). Limits come from the effective config (defaults → global →
  project layer); an invalid stored layer falls back to the defaults instead of failing requests. Per-credential
  rate limits use `rate_limited` (existing code); run guards use the new `guard_exceeded`. Stopping a guarded run
  only marks it `stopped` here — the node runtime (M2) acts on that status.
- 2026-11-25 (task 174): payload schemas are zod objects in `packages/shared/src/schemas/event-payloads.ts`
  (`EVENT_PAYLOADS`), loose (extra fields allowed — additive changes keep the version), exported to OpenAPI. The
  version is stamped by the bus (`events.schema_version`, migration 0007). Validation is enforced by a test that
  drives the API and validates every stored event, not at runtime. Free-form activity types without a schema keep
  version 1. `inbox.created` emitted by the guard now carries the item itself like the task service does.
- 2026-11-25 (bug 189): history revert/undo of a task restores content fields only; status, attempts,
  started/done timestamps and `waiting_on` follow the state machine. A reverted status of ready/blocked/cancelled/
  done is reached through reopen/block/cancel/done (with their inbox side effects) when legal from the current
  status; run-only statuses (in_progress/review/verified) are never restored. Revert honours `If-Match`.
- 2026-11-25 (bug 188): an idempotent replay counts as an API call and against the rate bucket, but not against the
  content guards (tasks_created, inbox_items, prompt_edits, memory_entries).
- 2026-11-25 (task 173): list pagination is keyset with opaque base64url cursors (the encoded sort key of the last
  item), not offsets. Per-project lists (tasks, history, projects, tokens, secrets) are filtered and paged in memory
  over the full list (small enough on one master); the activity log pages in SQL by seq and takes only its
  shorthands, not `filter[…]`. Filters use bracket query syntax parsed by a custom Fastify querystring parser
  (`parseQueryString` in shared; prototype keys dropped, nesting ≤ 3). Default page size 25 for run/controller
  tokens, 100 for the owner. `?fields=` projection is generic in `registerRoute`. The `vibem` CLI flags
  (`--limit/--cursor/--fields/--filter`) arrive with the CLI (task 26).
- 2026-11-25 (task 172): jobs run in the master process with concurrency 1 (Pi) and a timer-driven worker; a runner
  per kind receives an AbortSignal, `progress()` and `log()`. Backoff `2 s · 2^(n-1)` capped at 5 min, no jitter
  (one master). Crash recovery counts the interrupted attempt; graceful shutdown does not. Idempotency by
  `kind + key` returns the queued/running/succeeded job (failed/cancelled → a new job). Retry by hand reuses the job
  row with a fresh attempt budget instead of creating a new job (history stays in the logs, `attempt` per line).
  Jobs have no FK to projects (they are audit records). `runs_on: node` jobs are only stored until the node
  channel (M2) dispatches them. The first real kind is `gc` (`POST /system/gc`, expired idempotency keys).
- 2026-11-25 (task 17): config writes are JSON Merge Patches (RFC 7396) per layer with empty objects pruned (label
  maps excepted); there is no PUT. The mode and task layers of SPEC §5 are not stored yet (the config API serves the
  global and project layers; mode/task overrides arrive with the run policy in M2/M3). History retention lives in
  config `history.retention_days` (task 90 d, others null = keep all) and is applied by the `gc` job; nothing
  schedules gc yet (`POST /system/gc`; schedules come later).
- 2026-11-25 (task 21): milestone `status` is derived, not writable (PATCH ignores it; history revert does not restore
  it); the acceptance check is a stored `checked {at, by, note}` set by `POST …/milestones/:mid/check` (test runs,
  owner, controllers). A milestone without tasks is done once checked. Responses carry computed `progress` counts
  (`MilestoneView`).
- 2026-11-25 (task 191): remote repo names stay the readable `<slug>-<repo>` (SPEC §4.2); because that mapping is
  not injective (`a-b`+`c` vs `a`+`b-c`), a name already taken in the provider falls back to
  `<slug>-<repo>-<hash6(slug/repo)>` instead of failing — the actual clone URL is stored on the repo row, so the
  name does not need to be derivable later. Repo names ending in `.git/.wiki/.rss/.atom` are rejected with 400.
- 2026-11-25 (task 176): `auto_resolve_after` is in minutes (like the other `*_minutes` settings) and the deadline
  `auto_resolve_at` is computed at creation (quiet-hour pauses included, with the config at that moment), so a
  config change does not move existing deadlines. The owner timezone is `schedule.timezone` in the config (global
  layer; null = master host zone). Auto-resolved items get the existing `expired` status (not `resolved`), so they
  stay visible for review; per-type defaults exist for `question|decision|proposal|blocked` (`approval` never: owner
  reviews come from the verify flow and gated approvals need the owner). Defaults: questions and decisions 1 day
  (low) / 2 days (normal), urgent and other types never.
- 2026-11-25 (tasks 24, 192): memory search uses an FTS5 table keyed by the memory id (not an external-content table
  on the implicit rowid, which VACUUM may renumber). The project state is a chain of superseding `state` entries
  (≤ 16 384 chars) instead of a separate table, so its history comes for free. The memory export commits through the
  git provider API (new `GitProvider.commitFiles`) rather than a git checkout, because the master image has no git;
  it is synchronous (three small files) and returns `commit: null` when nothing changed.
- 2026-11-25 (tasks 26, 193): the CLI parses arguments with Node's built-in `util.parseArgs` and a small command
  registry instead of commander: the CLI ships in the master image, which is at its size budget, and startup must
  stay under 300 ms on the Pi (measured ≈ 0.2 s for `vibem --version`). Task 26 is split into 193–197 by command
  group.
- 2026-11-25 (task 30): joining a node is a `vibem-node join` command of the node daemon (`packages/node`), not
  `vibem node join` — it writes the node's own config and token and belongs with the daemon; `vibem node token
  create` stays in the CLI. The join token travels in the body (`POST /nodes/join` is otherwise public) and is used
  up by the join. The daemon uses Node's built-in WebSocket client (no new dependency). Heartbeats do not bump the
  node `version`, so an owner's `If-Match` on node settings does not go stale every 10 s.
- 2026-11-25 (task 30, reopened): Node 22's built-in WebSocket fires `error` but never `close` when the handshake
  fails, so the node agent treats an error before `open` (and a 15 s handshake timeout) as a failed connect; the
  `vibem-node run` loop holds the event loop itself instead of relying on the socket.
- 2026-11-25 (task 33): `vibemachine-run` is `node:22-bookworm-slim` + apt build tools/Python 3 + `uv` (copied from
  the pinned `ghcr.io/astral-sh/uv` image) + global npm packages pinned by build args (Claude Code, Codex,
  Playwright, `@playwright/mcp`, `chrome-devtools-mcp`, `@upstash/context7-mcp`), `mcp-server-fetch` as a uv tool and
  the checksum-verified `gitea-mcp` release binary. One Playwright Chromium (`/usr/local/bin/chromium`) serves
  Playwright tests and both browser MCPs: Playwright MCP shares the browser revision, and chrome-devtools-mcp is
  started with `--executablePath /usr/local/bin/chromium` because Google Chrome has no Linux arm64 build (task 40
  renders that). The run user is `vibem` (uid 1000, the base image's `node` user renamed), workdir `/workspace`;
  the pins are listed in the `io.vibemachine.versions` label for version stamping (task 156). The image has no size
  budget (Chromium alone is several hundred MB); `scripts/run-image-smoke.sh` is the acceptance check.
- 2026-11-25 (task 34): project images are built with the docker CLI (`docker build --progress plain`) under
  `nice -n 10` with a 30 min timeout. BuildKit's default builder has no per-build memory/CPU limit; a dedicated
  `docker-container` buildx builder with limits would add a long-lived container per node, so this is deferred until a
  build actually starves the Pi. The cache key covers the base image **id** (a rebuilt `vibemachine-run:latest`
  rebuilds every project image) but not images pulled by other `FROM` lines in the project Dockerfile.
- 2026-11-25 (tasks 35, 154): the workspace manager was built directly on the mirror + worktree model of task 154
  (owner note: do 154 with/before the runtime work) instead of a shared working directory. Git runs through a
  `GitRunner` (host git); the `vibemachine` image has no git, so the in-process node of `master+node` needs git
  in that image or a git helper container — follow-up task. Fetch credentials reach git through an inline
  `credential.helper` reading env vars, never through a URL or a file.
- 2026-11-25 (task 36): the Docker runtime talks to the Engine API over the unix socket with `node:http` (a small
  client in `packages/node/src/docker/engine.ts`) instead of dockerode, which the task suggested: the node package is
  bundled into the master image (`master+node`), which is at its size budget, and the runtime needs only create,
  archive upload, attach (HTTP upgrade), start, wait, kill, delete and list. Run containers: `vibem-run-<run id>`,
  labels `vibem.managed=true`, `vibem.kind=run`, `vibem.run`, memory = memory+swap, `Init`, `no-new-privileges`,
  restart policy `no`, never the host network; `files` are written as a tar owned by uid/gid 1000 before start.
  Default limits without a spec: 2 GiB, 2 CPUs, 1024 PIDs (per-run requests arrive with task 131).
- 2026-11-25 (task 206, security): linked worktrees of the shared bare mirror were replaced by **per-session repos
  borrowing the mirror's objects through alternates**. A worktree's common dir is the mirror, so a run could plant
  hooks and rewrite the mirror config that the node later used on the host (code execution, credential leak). Now
  the mirror is node-only and mounted read-only; the run owns only its session `.git`; the node imports the run
  branch from it after checking its layout and pushes to the URL from the master record, with hooks and fsmonitor
  disabled on every host git call. `WorkspaceManager.push` takes the session id; `PreparedWorkspace.projectDir` became
  `mounts`. Residual risk: single pack files inside the session `objects` dir are not checked for symlinks — the import
  only takes objects reachable from the run branch, so a run would need the SHA of a foreign object to pull it in. Per-worktree config (`extensions.worktreeConfig`) is no longer used.
- 2026-11-25 (task 207): run containers run as the **node's uid:gid** (owner of the session repos, from
  `PreparedWorkspace.user`) instead of the image user 1000, so runs can write their repos and the node can import
  and delete what they wrote — no chown, no hard-coded uid. The run image entrypoint (`vibem-run-entrypoint`, after
  tini) adds a passwd entry for an unknown uid through `libnss-wrapper` and points `HOME` at `/home/vibem` (now mode
  1777); the user shows as `vibem-run`. The dead push URL `vibem-push-denied://<repo>/…` is served by a remote helper
  in the image that prints why the push is refused and that the node pushes after the run.
- 2026-11-25 (task 37): the Claude Code adapter runs `claude -p --input-format stream-json --output-format
  stream-json --verbose --model M --effort E --permission-mode bypassPermissions [--mcp-config F] --strict-mcp-config
  [--resume S]` with the prompt as one `user` message on stdin (stdin closed → the CLI exits after the turn).
  Interrupt is the runtime stop (SIGINT, grace, kill); a mid-turn control-message interrupt needs an open stdin and
  waits for chats (M5). Limits: structural first (`rate_limit_event` with `status: rejected` + `resetsAt`, assistant
  messages with `error: rate_limit | billing_error`), text fallback only inside error messages; the `limit` event got
  an optional `reason` (`usage` | `credits`, SPEC §6.4 exhausted). Usage per turn comes from
  `model_usage_since_last_result` (Claude Code 2.1.332), because `total_cost_usd`/`modelUsage` are cumulative over a
  resumed session. Fixtures: two recorded haiku runs (tool call, resume; < $0.01) + synthetic limit/credit/prose
  fixtures in the recorded shapes.
- 2026-11-25 (task 38): the Codex adapter runs `codex exec --json --dangerously-bypass-approvals-and-sandbox
  --skip-git-repo-check -m M -c model_reasoning_effort="E" --color never -C <cwd> -` (resume: `codex exec resume
  … <thread id> -`), prompt on stdin. Codex's own sandbox is bypassed because the run container is the sandbox.
  MCP config: `codex exec resume` has no `--profile`, so the run gets its own `CODEX_HOME` and `mcpConfigPath` must be
  `<CODEX_HOME>/config.toml` (tasks 40/41 render it and place the account's `auth.json` beside it). Codex reports
  limits only as error text (`turn.failed`/`error`), parsed by the shared `limitFromText` (also "try again in 2 hours
  15 minutes" / "at 3:05 PM"); `Reconnecting... n/5` errors are dropped. Usage: OpenAI counts cached input inside
  `input_tokens`, so `input` = input − cached and `cache_read` = cached; the stream names no model (`model: ''`).
  Fixtures are synthetic except one recorded auth failure — the recording burnt the host's Codex refresh token
  (task 209), so the real Pi smoke run of the acceptance waits for the owner's re-login.
- 2026-11-25 (task 39): transcripts are stored per provider output **line** (`{seq, at, line, events}`), so one record
  serves both `format=raw` and `format=normalized` and the seq is assigned on the node before parsing can fail.
  Protocol bumped to 2 (`run.event`, `run.ack`); a node with protocol 1 is cordoned until updated, as SPEC §3.3 says.
  The master acknowledges the highest *contiguous* seq it stored; the node resends only on reconnect (one WS
  connection is ordered, so gaps only come from a disconnect). The transcript store is synchronous file appends in
  the data volume (`transcripts/<run>.jsonl`, gzip when finalised — the run lifecycle of task 42 calls
  `finalize`); `buildApp` defaults to an in-memory store so tests never write into `.data`. Entries of runs that do not
  belong to the sending node are acknowledged and dropped.
- 2026-11-25 (task 40): the MCP catalog got `description`, `providers`, `env`, `builtin` (migration 0013); the six
  servers of the run image are seeded when missing (owner edits kept). The gitea server gets the run's repo-scoped
  git token through `${VIBEM_GIT_TOKEN}` (task 14's machine account), not a separate Gitea token. Rendering lives in
  `@vibem/agent-adapters` (`renderMcpConfig`) and runs on the node at run start; the master resolves which entries a
  project/mode gets (`GET /projects/:id/mcp`). The check is a node library (`checkMcpServer`: stdio through the
  runtime in the run image, Streamable HTTP via fetch) verified by a Docker IT over all built-ins; dispatching
  `POST /mcp/:name/check` from the master to a node needs master→node commands and moves to task 137.
- 2026-11-25 (task 157): usage is recorded on the master as transcripts are ingested (every adapter `usage` event):
  `run.usage` accumulates and `usage_buckets` (migration 0014) sums per minute × project × account × provider × model.
  `Usage` gained optional `reasoning`, `requests`, `cost_estimated`, `window_ids` (optional so older runs stay valid).
  Missing provider costs are estimated from the versioned price table `PRICE_TABLE_VERSION` in
  `@vibem/agent-adapters` (Anthropic first-party prices of 2026-11-03, cache writes as 1-hour cache); models not in
  the table — currently every OpenAI model — get no estimate (cost 0) rather than a guess. The master now depends on
  `@vibem/agent-adapters` directly (already in the image via the node). `window_ids` stays empty until accounts
  (task 41) track provider limit windows.
- 2026-11-25 (task 131, split): the node half is done — resource settings on the node (migration 0015), computed
  `effective_resources`, `PATCH /nodes/:id` (also labels/taints/capacity/work windows, owner or global controller)
  and `vibem node set`, heartbeat `cpus`, OOM detection in the Docker runtime. Config `resources` as
  requests/limits per global → project → mode → task, validation against `limits_per_run_max`, the run failure
  reason `oom` and scheduler accounting moved to a new task (they need the run lifecycle of task 42). Disk totals
  are the host filesystem of the node's root/workspace; disk quotas stay with task 132.
- 2026-11-25 (task 225): decision 40 implemented — `SESSION_TTL_MS` 48 h sliding, `SESSION_MAX_AGE_MS` 30 days from
  the session's `created_at`; the cookie's Max-Age is the remaining server-side lifetime. `VIBEM_TRUSTED_CIDRS`
  rejects subnets at startup (`VIBEM_TRUSTED_PROXIES` still accepts subnets — a proxy range is not an auto-login).
  The "remember this device" text belongs to the login page of the web UI (M4, web app shell task 60); the CLI is unaffected
  (it stores an owner API token).
- 2026-11-25 (task 210): the node data dir is mounted at fixed `/vibem/*` paths and the provider CLIs find the
  account through `CLAUDE_CONFIG_DIR` / `CODEX_HOME` (both supported by the CLIs; the Codex adapter already sets
  `CODEX_HOME` from the per-run `config.toml` path) rather than bind mounts onto `~/.claude`/`~/.codex`, because the
  session uid/HOME is assigned at run time (task 207). Non-root nodes default to `~/.local/share/vibemachine/node`.
- 2026-11-25 (task 213, spike part 1 — no provider limits used): run image `vibemachine-run:dev` ships Claude Code
  2.1.332 and codex-cli 0.172.0. `claude setup-token` exists (no options; interactive browser OAuth, needs a
  subscription) — the resulting token is meant for `CLAUDE_CODE_OAUTH_TOKEN`. `codex login --device-auth` works
  **headless** in a throwaway container (`--user <node uid>`, `CODEX_HOME=/acct/codex` bind-mounted from the account
  dir, bridge network): it prints `https://auth.openai.com/codex/device` and a one-time code (expires in 15 minutes)
  with ANSI colours (strip them before relaying to the owner), then polls; before completion it already creates
  `auth.json.lock`, `auth.lock`, `log/`, `tmp/` in `CODEX_HOME`. Part 2 (a real env-token Claude call in two parallel
  sessions, a completed device login, two independent Codex dirs) needs the owner's interactive steps — owner task
  229.
- 2026-11-25 (task 213, spike part 2 — 3 tiny real calls, ~$0.003): **Claude** — the owner's `setup-token`
  (vault `CLAUDE_SETUP_TOKEN`) works as the **only** credential: two parallel `vibemachine-run:dev` containers
  (`--user 1000:1000 -e HOME=/tmp`, no `~/.claude`, no `CLAUDE_CONFIG_DIR`, token via `--env-file` as
  `CLAUDE_CODE_OAUTH_TOKEN`) ran `claude -p "Reply with exactly: OK<n>" --model haiku --max-turns 1
  --output-format json` at the same time; both succeeded (`OK1`/`OK2`, model `claude-haiku-5-5`, cost reported
  ≈ $0.0014 each). So one token serves concurrent sessions and nothing has to be written back (no refresh) —
  delivering it as session env (SPEC §17.30.1) is enough. **Codex** — the device login the owner completed into
  `<node data>/accounts/codex-pi/codex` works headless: `docker run --user <node uid> -e HOME=/tmp
  -e CODEX_HOME=/acct/codex -v <account dir>:/acct/codex vibemachine-run:dev codex exec --skip-git-repo-check
  -c model_reasoning_effort=low "Reply with exactly: OK"` → `OK`; `codex login status` → "Logged in using ChatGPT".
  The host's own independent login (`~/.codex`, task 209) stayed valid next to it (two independent logins coexist).
  Caveats: (1) Codex writes much more than credentials into `CODEX_HOME` (`sessions/`, `*.sqlite` state, `cache/`,
  `log/`, `shell_snapshots/`, `memories_1.sqlite`) — the account dir must stay read-write and single-session (SPEC
  §17.30 rule) and per-run state may later be split from credentials (task 215 decides; e.g. copy `auth.json` into a
  per-run `CODEX_HOME` and write the refreshed one back). (2) Codex warns that `bubblewrap` is not on PATH and uses
  its bundled copy; runs use the adapter's own sandbox flags, so this is harmless but noisy — the tool installer
  (task 259) can install `bubblewrap` with the image's system libs. The dev master's in-process node keeps its data dir
  in the `vibem-dev-data` volume (task 254), not in `~/.local/share/vibemachine/node`, so the `codex-pi` login is in the
  host node dir used by spikes and a host-run `vibem-node`; moving it is an owner/agent step for task 215.
- 2026-11-25 (task 38, real Codex smoke): codex-cli 0.172 refuses `model_reasoning_effort="minimal"`; its models
  accept `none`, `low`, `medium`, `high`, `xhigh`, `max` (larger ones also `ultra`). Config `effort` now accepts the
  union `none|minimal|low|medium|high|xhigh|max|ultra`; each adapter validates its own subset (Claude `low`…`max`,
  Codex `none`…`ultra`, `minimal` kept as an alias of `none`). Codex usage now reports `cache_write_input_tokens`,
  normalised into `cache_write` (subtracted from input like cache reads).
- 2026-11-25 (tasks 267/268, runs on nodes): `POST /projects/:id/runs` places a manual run itself (explicit node, else
  the first ready, connected node that accepts runs and has a usable account) — the M3 scheduler will reuse
  `RunService.place`. Node protocol **7** adds `run.start`/`run.stop` (master → node) and `run.status`/`run.exit`
  (node → master). `run.start` carries **no secrets**: the run token (`VIBEM_TOKEN`, minted per `secrets.request`,
  older tokens of the run revoked), the account credential and vault secrets travel only in `secrets.result`, so the
  TLS/loopback rule of task 214 covers them too. The node decides the outcome (`succeeded` = exit 0 and no failed
  result; a limit event → `limited`; a stop → `stopped` with the owner's reason; OOM/auth failures → `failed` with
  the reason). Until the harness prompts (task 44) the prompt is the task title/description or "pick the next task".
  Post-run git (task 269): the master issues a repo-scoped token of the project's machine account (label `vibem-runs`,
  replaced per run — runs of a project are sequential until M9) at dispatch and keeps it in memory for the session
  env; the node clones with it, and after the container exited lists `base..branch` commits and pushes the run branch
  of repos with commits (never reference/read-only repos); git problems are appended to the run's reason, they do not
  change the agent's outcome. Recovery: `hello.active_runs` (proto 7) — the master ends the node's other active runs as
  `lost`; nodes remove leftover `vibem-run-*` containers at start (`VIBEM_NODE_REAP_ORPHANS=0` disables it; the test
  config sets it so tests never touch real instances on the host). Still open: MCP config in runs, resume.
- 2026-11-25 (task 270, M2 acceptance on the Pi): `packages/master/test/run-docker.it.test.ts` runs a dev run of a
  sample project through `POST /projects/demo/runs` on a real master with its in-process node, real Docker
  (`vibemachine-run:dev`, 1 GiB cap) and a local bare remote: with the mock Codex CLI (`VIBEM_IT_DOCKER=1`) and, opt-in,
  with the real CLIs (`VIBEM_IT_REAL=codex,claude`): Codex `gpt-6-luna`/low through the owner's node login
  `accounts/codex-pi/` (mounted by name), Claude `claude-haiku-5-5`/low with only the vault setup-token as
  `CLAUDE_CODE_OAUTH_TOKEN` — both created `src/hello.txt`, committed, the node pushed `vibem/run-<id>`, transcript and
  usage were stored (2026-11-25, two tiny real calls). The same flow on the compose deployment needs the docker socket
  and host-path data dir of task 232; run-level network policies are task 272.
- 2026-11-25 (task 227): the `vibem` CLI ships as an esbuild bundle (`packages/cli/dist/bundle/main.mjs`, ~140 KB, all
  workspace code inlined from sources) behind a tiny `vibem.mjs` that enables Node's compile cache
  (`$XDG_CACHE_HOME/vibem/compile-cache`) before importing it. The CLI imports runtime code only from the new zod-free
  entry `@vibem/shared/light` (client core driven by a generated route manifest `api/manifest.ts`, guarded by
  `manifest.test.ts` and `light.test.ts`); the full client adds zod response validation. HTTP goes through
  `node:http` (no undici start-up cost, no pooling). Measured on the Pi against a test master: `--version` 50 ms,
  `project ls` 88 ms, `task ls` 92 ms warm; cold (empty compile cache) ≤ 116 ms (was ~200 ms warm). `packages/cli/bench.mjs`
  checks the budgets (cold ≤ 150, warm ≤ 100 ms). The run image link changes with its next rebuild.
- 2026-11-25 (task 180, part 1): node protocol **3** adds the `inventory` message (node → master, after `welcome` and
  every 60 s). The master keeps only the last report per node in memory (no table): it is a snapshot that nodes resend
  within a minute after a master restart, and history of container state is not needed. The label contract is
  `VIBEM_LABELS`/`managedLabels()` in `@vibem/shared`; the runtime always sets `vibem.managed`, `vibem.kind`,
  `vibem.run` and `vibem.created_by` (default `system`); MCP health checks use kind `mcp_install` (was the ad-hoc
  `mcp-check`), project images carry `managed`/`image_build`. Nodes still on protocol 2 are cordoned until updated.
  Task 180 is split: actions → 233, orphan detection/auto-stop → 234.
- 2026-11-25 (task 178): run egress control is a per-run internal Docker network plus a Node egress-proxy sidecar
  (no iptables/nftables on the node: works rootless and identically on every node). Name-based allow rules are
  checked at the proxy (CONNECT host), not by IP, so DNS tricks inside the run do not widen the list; clients that
  ignore `HTTP(S)_PROXY` simply have no network. `none` still allows the required endpoints (provider, git provider,
  master) — a run without them cannot work at all; containers that need truly no network use `network: none`
  directly (e.g. MCP checks). Default policy stays `full` for every mode (no behaviour change until the owner opts in).
  Wiring into run start (task 42) uses `planRunNetwork(config.network[mode], provider, masterUrl, gitUrls)`.
- 2026-11-25 (task 235): repo remotes are validated for every principal (owner included) instead of restricting
  controllers to the provider host: what makes a remote dangerous is the transport (local paths, `file://`, `ext::`)
  and where the node's credentials go, and both are now enforced on the node (http(s)-only `protocol.allow`, credential
  helper scoped to `GitCredentials.origin`). External http(s) remotes (public upstreams) stay usable by controllers —
  they simply get no credentials. ssh remotes are accepted by the API but not usable on nodes yet (node allows
  http/https only); enabling ssh needs per-node key management (later task if needed).
- 2026-11-25 (task 239): first-run setup needs a **one-time setup code** instead of being restricted to loopback/trusted
  addresses: in compose the owner's browser arrives through the Docker port mapping (never loopback) and trusted
  addresses are off by default, so an address rule would either lock the owner out or protect nothing. The code is
  generated per start (Crockford base32, 4×4, ~80 bits) and printed as a `warn` log line (`docker compose logs`) while no
  password exists; `VIBEM_SETUP_CODE` fixes it for scripted installs/tests (≥ 12 characters, never logged). Matching
  ignores case, spaces and dashes; wrong codes count against the per-IP login limiter. The M4 setup screen needs a
  setup-code field.
- 2026-11-25 (task 246): registered vault values are **redacted on write** from every API JSON body (tasks, memory,
  inbox, summaries, configs…) except `/secrets` and `/auth/*`, by one `preValidation` hook — not per service, so new
  text fields are covered automatically. Exact values only and only values of ≥ 8 characters: pattern redaction (as in
  logs/events) would mangle legitimate content (git SHAs, example keys in docs tasks), and a very short vault value
  would wipe ordinary words. Pattern-looking tokens in stored text stay verbatim (they are not known secrets of this
  master); the event/activity copies keep full pattern redaction.
- 2026-11-25 (task 179): the single-master lock is a **lock file with a heartbeat**, not an OS lock (`flock` is
  advisory, per-host and unreliable on network/bind-mounted volumes; two containers on one volume see different pid
  namespaces). The DB part of "data dir (and DB)" is a `<db>.lock` file next to a database outside the data dir rather
  than a row in the database, so a refused master never writes to the database it does not own. The pre-migration
  backup uses `VACUUM INTO` (consistent while WAL is on) and is only taken for a database with applied migrations and
  at least one pending one. Node protocol N-1 is accepted as long as every master→node message of N-1 is unchanged
  (true for 2→3: protocol 3 only added the node→master `inventory`); a future protocol bump that changes a
  master→node message must keep the N-1 form for such nodes. The "reconnecting" UI state belongs to the web app shell
  (task 60).
- 2026-11-25 (task 233): Docker actions are authorised by the **master against the node's last inventory report**
  (labels), not by asking the node first: project-confined tokens may only name objects the inventory shows for their
  project/run (a blind request for an unknown object is 404 without reaching the node), and the node re-checks the
  `vibem.managed` label itself (unmanaged only with `allow_unmanaged`). The per-node opt-in for unmanaged control is a
  node **label** (`vibem.allow-unmanaged-control=true`, set with `vibem node set`/PATCH) rather than a new column. Actions
  are synchronous request/response over the channel (60 s timeout), not jobs — prune (many objects, preview) will be a
  job (task 247). `Context.call` in the CLI got an untyped implementation signature: resolving the typed input over
  every operation hit TypeScript's union limit (TS2590) once the route registry grew past ~130 operations.
- 2026-11-25 (task 236): run containers drop **all** capabilities; no `ReadonlyRootfs`: agents legitimately install
  packages and toolchains inside their own per-run container (it is removed after the run, and the workspace/cache
  are separate mounts), so a read-only root would break normal work for little gain. An explicit root user keeps a
  minimal set for package managers. Secrets leave `Env` with task 214 (tmpfs files over the node channel).
- 2026-11-25 (task 214): session secrets are **pulled by the node** (`secrets.request {run_id}` right before the
  session starts) instead of pushed with a `run.start` message: run start wiring (task 42) does not exist yet and a
  pull keyed by run id works for start, restart and resume alike; the master checks run ↔ node and the run status on
  every request. The transport rule from SECURITY.md G2 is enforced on **both** ends (node: master URL https or
  loopback; master: TLS/trusted-proxy https or loopback peer) with one owner opt-in, `VIBEM_NODE_SECRETS_INSECURE=1`,
  because the owner's own LAN setup is plain http today and TLS (task 110) is not built yet. Only project-scoped
  vault secrets are delivered (a secret without projects is master-only). Wipe skips accounts whose single-writer lock
  a session holds (reported as `busy`) rather than killing that session. How the env reaches the container (tmpfs
  file instead of Docker `Env`, which Docker keeps in the container config on disk until removal) is part of the run
  start (task 42) — tracked as a follow-up task. The redactor moved to `@vibem/shared` so the node uses the same code.
- 2026-11-25 (task 136): MCP server names stay one global namespace (the catalog key), also for project-only entries
  (`scope: project` + `project_id`): a name means the same server everywhere and config `mcp.<mode>` lists stay
  unambiguous. A vault secret referenced by `{{secret:NAME}}` in an MCP entry is delivered to every run that gets that
  server, **regardless of the secret's project scoping** — enabling the server for a project is the owner's grant;
  import stores detected secrets scoped to the import's project (global without one). Writes are owner-only for now
  (controllers would need per-project confinement of names). Literal secret-looking values are refused instead of
  silently moved to the vault (only import moves them, with the dry-run preview as the confirmation step). The TOML
  import uses a small built-in reader for the `[mcp_servers.*]` subset instead of a new dependency.
- 2026-11-25 (task 158): previews are served under the API prefix (`/api/v1/preview/<run>/<port>/`) so they reuse
  the owner authentication and origin checks, and the previewed app is isolated with a **sandbox CSP** (opaque
  origin) instead of a separate origin for now: an agent-written app must never run same-origin with the master's
  API and the owner's session. Consequence: client-side requests of the app carry no cookies; a per-run preview
  origin with preview tokens is follow-up task 253. The tunnel messages joined protocol 5 (not deployed yet) instead
  of a protocol 6. Flow control is credit-based per stream (the HTTP client's drain paces the target) and the
  tunnel carries base64 in JSON frames like every other channel message — simple and fast enough for previews;
  binary frames can come later if terminals need it. The default `preview.ports` (3000, 4173, 5173, 8000, 8080) are
  common dev-server ports; only the owner can open them.
- 2026-11-25 (task 232): the compose master/node runs as the **owner of the node data dir** (`VIBEM_UID:VIBEM_GID`,
  default 1000) with the Docker socket and the node data dir bind-mounted at the identical host path. On the Pi the
  dev instance uses the host user's node data dir (`~/.local/share/vibemachine/node`), so the owner's existing Codex
  device login (`codex-pi`) stays in one place (single writer) instead of being copied into a volume; the deploy
  script gives the `vibem-dev-data` volume to that uid once. Because the dev instance, test masters and a host node
  now share one Docker daemon, everything a node creates is labelled `vibem.node=<node id>`, and both the node's
  orphan reaper and the master's orphan auto-stop act only on their own node's containers (unlabelled ones are left
  alone).
- 2026-11-25 (task 156): run grouping is a separate endpoint `GET /runs/stats?group_by=…` instead of `GET /runs?group_by=…`
  (SPEC §17.7 wording): the grouped answer has another shape than the paged run list, and one route keeps one response
  schema. `prompt_hash` masks the run's own id in the prompt (`{run}`), otherwise every manual-run prompt would hash
  differently and the stamp could not group anything.
- 2026-11-25 (task 212): a resource request above its limit is **capped** at the limit instead of being a config
  error — otherwise the default request (2048 MB) would make every existing project with a lower `mem_limit_mb`
  (pre-212 key, still read as `resources.limits.memory_mb`) invalid. OOM detection also reads the container's `oom`
  event from Docker's event history at exit: `State.OOMKilled` is false when the cgroup OOM killer hits a child
  process (verified on the Pi), which is the usual case for an agent's builds and tests.
- 2026-11-25 (task 211): tool installs run `npm install -g --prefix tools/<name>/<version>` in a throwaway
  `vibemachine-run` container as the node's uid (the master image has no npm and decision 45 keeps CLIs out of
  images), with the version directory mounted at the identical path. Session PATHs name the concrete version
  directory instead of `tools/<name>/current/bin`, which is what makes "running sessions keep their version" true
  (a `current` switch would otherwise change the binary of the next `claude`/`codex` spawn inside a running session).
- 2026-11-25 (task 238): run containers get a **read-only** git token (`VIBEM_GIT_TOKEN`, Gitea token label
  `vibem-runs`, read scopes); the push-capable `vibem-runs-push` token (`VIBEM_GIT_PUSH_TOKEN`) is delivered with the
  session env to the node only, never into the container. The node already pushes the run branch after the container
  exited (task 269), so agents lose nothing but the ability to push elsewhere (main, other branches). Consequence: the
  `gitea` MCP server in runs is read-only (no PR/issue writes); publishing stays a gated action (SPEC §6.5). Both
  tokens are revoked when the run ends. Same-label tokens are still replaced per run (one active run per project, v1).
- 2026-11-25 (task 288): Playwright and its Chromium leave `vibemachine-run` as the node tool `playwright` (its
  post-install downloads the browser revision into the version dir); the image keeps the system libraries and a
  `/usr/local/bin/chromium` wrapper so MCP configs keep one stable executable path whatever Playwright version a node
  has. Which runs get it is computed on the master (`run.start.needs`: config `tools.require` + browser MCP servers of
  the mode), so the default `test` mode (Playwright MCP) installs it on a node's first test run. `chrome-devtools-mcp`
  is a node tool too; `@playwright/mcp`, context7, fetch and gitea-mcp stay in the image until task 257. The node
  protocol stays 8 (`needs` is optional; an older node ignores it and its runs simply lack the browser).
  Result: `vibemachine-run:dev` 1649 MiB (was 2830 MiB); a node's `tools/playwright/1.65.1` is ~730 MiB (Chrome for
  Testing + the headless shell).
- 2026-11-25 (task 257): MCP servers are installed per node into `tools/mcp-<name>/<version>/` (the node data dir of
  decision 34) instead of the `vibem-mcp-cache` volume SPEC §13 described. Only pinned `npx` (npm) and `uvx`/`pip` (uv
  with its own managed Python 3.12 per server, ~60 MB each, installed with the dir mounted at its session path because
  uv writes absolute paths) are supported now; `binary`/`docker` and taking gitea-mcp out of the image are task 291.
  Node protocol is 9 (`mcp.install`); a protocol-8 node keeps working but cannot install MCP servers. The smoke test of
  an MCP install is only "the bin exists" — the real proof is the MCP check that the install job runs right after.
  `chrome-devtools-mcp` left the tool catalog of task 288 (it is an MCP install now).
- 2026-11-25 (task 252): session secrets reach run containers over stdin, not as Docker `Env` and not as a tmpfs file:
  the entrypoint reads one base64 line of `export` statements and evaluates it before `exec`, so the values exist only
  in process memory (a tmpfs file filled after start would need an exec into the running container and would sit in
  a file the agent can read anyway). Consequence: images that replace the `vibemachine-run` entrypoint would pass the
  secrets line to the CLI's stdin — project Dockerfiles must keep it (they extend the image). A key the network plan
  or the CLI adapter sets keeps winning over a secret of the same name, as before.
- 2026-11-25 (task 287): the push allowlist of protected branches is the **admin account of the git provider token**
  (the identity the master already uses to seed and commit files) instead of a separate merge machine account; M3's
  merge step (task 52) must push merges with that identity (or add its own account to `protectBranches`). Protection
  failures never undo a project creation (listed as `unprotected` in `project.created`); the start-up reconcile retries.
- 2026-11-25 (task 292): Codex MCP servers are passed as `-c mcp_servers.<name>={…}` overrides instead of a per-run
  `CODEX_HOME/config.toml`: `CODEX_HOME` is the node-login account directory (its `auth.json` refreshes in place), so a
  per-run copy or symlink would risk the refresh token, and writing into it would clobber the account's own config.
  Overrides merge with the account's `config.toml` (VibeMachine never puts MCP servers there).
- 2026-11-25 (task 291): `binary` MCP installs download the release asset inside the install container (curl,
  sha256sum, tar/unzip of the run image) and require integrity (pinned per-arch `sha256` and/or a checksums file); the
  built-in gitea entry pins sha256 for arm64/amd64 instead of trusting a checksums file from the same host. `docker`
  installs stay unsupported on nodes: a containerised MCP server would need Docker inside runs (task 97).
- 2026-11-26 (task 256): hard disk quotas are only requested where the storage driver enforces them (overlay2 on
  xfs, btrfs, zfs, probed via `GET /info`): Docker with the containerd snapshotter accepts `--storage-opt size` and
  silently ignores it (verified on the Pi: 100 MB written into a 50 MB quota), so "accepted" cannot mean "enforced".
  Elsewhere the measured quota of task 132 stays, now with an immediate `run.stop` on the node.

- 2026-11-26 (task 217): format-drift conformance runs **inside the tool update** (`tools.update {conformance: true}`
  → `NodeToolChange.conformance`) instead of as a separate node→master event: no protocol bump (older masters strip the
  field, older nodes ignore the flag and are never asked for a call they do not know), and manual updates, scheduled
  auto updates and preinstall share one path; the update waits for the call (≤ 2 min, inside the 15 min tool timeout).
  Config `tools.conformance: on` (default) only asks; the node calls only with a **node login** of the provider
  (`accounts/<a>/<provider>/` with its credential file), never waits for a login a session holds, and a vault
  credential (Claude setup token) counts as "no account" — so a node without logins never spends a call. The call is
  the run argv with a one-word prompt at effort `low` (models `haiku` / `gpt-6-luna`, node env
  `VIBEM_CONFORMANCE_MODEL_CLAUDE|CODEX`). The schema is structural (event types, discriminated variants, required
  fields and their JSON types; extra fields are fine); drift opens one `node` inbox item per tool, version and node;
  a call that fails without drift (auth, limit, no result) is `failed` and opens nothing. The recorder ships as
  `node testkit/mock-cli.mjs record …` (no `vibem-mock` bin yet) and adds a `files:` key to the DSL for the workspace a
  replay needs (files the transcript showed); events the DSL cannot express are replayed as `raw` lines.

- 2026-11-26 (task 47): mode choice (SPEC §6.2) is a pure rule table (`packages/master/src/runs/mode.ts`) over
  actionable work per mode (the same `tasks.next` a run would use — a `ready` task of mode `any` is work for test runs
  too), the review count and counters derived from run history (nothing stored): dev runs **started** since the last
  test run started, and the start of that test run (else of the first dev run since). Count- and time-based tests
  (`test_every_runs`, `test_max_hours`) need at least one dev run since the last test, so an idle project does not
  test every few hours; the review threshold and "only test work" do not. A merge task precedes even a forced mode
  other than `merge` (SPEC order). A manual `vibem run start` without `--mode` follows the choice (with `--task`: the
  task's mode — merge task → merge, in review → test); with no work in any mode it still starts `dev`. The reason is in
  the `run.queued` summary and data (`mode_reason`); `GET /projects/:id/next-mode` / `vibem run mode` preview it.

- 2026-11-26 (task 52): the post-run merge runs on the **git provider** (`GitProvider.mergeBranch`) instead of on a
  node: the master's admin token can merge into the protected `merge_to` branches (task 287) without a new node
  protocol message or a checkout, and providers without merge support simply leave run branches unmerged. Gitea has no
  plain "merge branch" API, so the admin opens a pull request and merges it immediately (`fast-forward-only`, else
  `merge`); Gitea 1.22 reports a conflict exactly like a mergeability check in progress ("Please try again later",
  `mergeable: false`), so a pull request that is still not mergeable after 10 s counts as a conflict (worst case under
  load: a merge task whose run finds nothing to resolve). Only runs that ended `succeeded`, `stopped` or `limited` are
  merged; a failed run's commits stay on its branch. The agent-editable merge prompt is the project prompt
  `merge-rules`, seeded on the project's first conflict and appended to merge-run prompts until task 46 assembles
  prompts.

- 2026-11-26 (task 54): the master's fallback summary and handoffs are **text extracts, not model calls** (no provider
  limits spent after every run): the final `result` text of the transcript, else its last three assistant messages
  (≤ 1500 characters), plus outcome, commits and tasks. Handoff enforcement covers the run's tasks and every task it
  changed through the API (`task.updated` events by `run:<id>`) that is still ready / in progress / blocked and got no
  handoff (from anyone) since the run started. Harness prompt fingerprints are now sha256 hashes
  (`HARNESS_PREVIOUS`), and a test requires the current defaults to be listed, so each harness change keeps upgrading
  unedited prompts.

- 2026-11-26 (task 175): the model policy is a first-match rule list in config (`model_policy.rules`, replaced as a
  whole per layer) applied to the mode profile, so owners tune it like any other setting; there is no task size
  field yet, so size is a label (`small`). Default rules only touch Claude profiles (a Codex project keeps its
  model). "Near limits" = the provider cannot be placed now (no usable account on a placeable node): then
  `limits.on_limit: fallback` switches to `limits.fallback.<mode>` with the `model_policy.providers` profile; `wait`
  and `ask` keep the provider (the scheduler, task 50, handles waiting). Budget share = the project's spend in the
  last 24 h against `budget.daily_usd`. The reason is stamped as `Run.stamps.model_reason` (JSON stamps, no migration).

- 2026-11-26 (task 297): Nix runs **only in throwaway helper containers** of the run image (store bind-mounted
  read-write at `/nix`, the node's uid, one writer at a time), never in the node process — the in-process node of
  the master image has no Nix and needs no `/nix` volume; the node reads profile manifests from the data dir. Nix is
  bootstrapped from the official release tarball (pinned 2.31.2, sha256 checked) without the installer (no root,
  no daemon, `sandbox = false`, only `cache.nixos.org` with signatures). Project profiles are keyed by **project
  id** (`project-<id>`), not slug, so renames keep them; profiles get explicit GC roots. Sessions get the profiles'
  `bin` on PATH and `MANPATH`, **no `LD_LIBRARY_PATH`** (Nix binaries carry their rpath; Nix's glibc must not leak
  into the image's programs). Packages are installed with `nix profile add github:NixOS/nixpkgs/<rev>#<attr>`.

- 2026-11-26 (task 302): runs get the node's own `vibem` CLI bundle (node data dir `cli/<hash>`, read-only at
  `/vibem/cli`, first on PATH) instead of the run image's build, so master/CLI updates reach runs without rebuilding
  `vibemachine-run`; `Run.stamps.vibem_cli` records which one ran.

- 2026-11-26 (task 300): runs may read every session repo (the session credential helper answers for all of them —
  the run token is read-only since task 238); conflicting run branches are deleted by the master once a later merge
  put them into `merge_to` (`GitProvider.deleteMergedBranch`).

- 2026-11-26 (task 296): the seed catalog's CLI utilities, media tools and language toolchains are **nixpkgs packages**
  (SPEC §17.32) instead of per-tool GitHub-release installers: the cluster's nixpkgs revision pins their versions, the
  official cache's signatures replace hand-kept checksums, and arm64/x86 builds come from the same attribute. Agent
  CLIs and Playwright browsers keep their official npm installers (decision 45). A `nix` entry on `tools.preinstall`
  goes into every node's shared Nix profile; the recommended preset is the one of docs/TOOLS-CATALOG.md.

- 2026-11-26 (task 306): **approvals are owner-only** — `POST /inbox/:id/answer` on an `approval` item (every approval
  carries a gate) answers 403 to controller and run tokens; the package installer also ignores approvals not answered
  by `owner`. API.md's "C(if told)" delegation is dropped (never implemented). Controllers also cannot change the
  security policy keys `gates`, `packages.agent_policy`, `network`, `run_as`, `docker_in_run` (403 naming the paths);
  internal writers (setup, deploy scripts via owner tokens) are unaffected.

- 2026-11-26 (task 45): `CLAUDE.md`/`AGENTS.md` are generated by the **node** at session start from the session's own
  `.vibemachine/rules.md` (no master round trip, works for chats/takeovers too) and are no longer seeded into new
  workspace repos (the template's `.gitignore` lists them). They contain only the rules, not the harness: the harness
  is the run prompt (§6.3 item 1) and duplicating it in auto-loaded files would cost tokens twice. "The project wants
  them committed" = the repo tracks them.

- 2026-11-26 (task 48): the scheduler has an on/off switch at two levels — config `cluster.scheduler` (owner/global
  controller, runtime) and env `VIBEM_SCHEDULER` (process; compose default `1`). the dev-instance deploy script deploys
  vibem-dev with `VIBEM_SCHEDULER=0` so the dev instance never spends provider limits on its own; the owner turns it on
  with `VIBEM_DEV_SCHEDULER=1`. Per-node `capacity.max_runs` caps scheduler starts only; manual starts keep the
  resource-fit placement (§8) so the owner can always start a run by hand.

- 2026-11-26 (task 53): the "privileged master job" of a gated action is a **signed webhook** (`gate_hooks.<gate>`,
  owner-only config, HMAC-SHA256 with a vault secret) rather than scripts run by the master: the master container has
  no business running host scripts, and a webhook reaches any deploy/publish system (CI, a small receiver on the
  host, Gitea Actions). Richer actions (deploy to environments §17.12, automations §17.11) build on the same job.
  `vibem approve-request` now waits for the answer by default (`--no-wait` restores the old behaviour); the dev/test/
  merge harness says so.

- 2026-11-26 (task 142): prompt builder options live in **config** (`prompt_builder.*`) instead of a separate builder
  store: they get layering, validation, history/undo, `If-Match`, provenance and owner/controller access rules for
  free, and `vibem config set prompt_builder.dev.full_gate never` is the "build" command (no separate `vibem prompt
  build`). Block texts are code (tested, versioned with VibeMachine); owners who want different wording edit the
  mode prompt in the prompt store as before, which then replaces the built-in blocks.
- 2026-12-10 (task VM-1491, supersedes the 2026-11-26 task 56 M3 acceptance): the fake-provider loop behavior is
  covered by focused scenarios in `packages/master/test/scenarios.e2e.test.ts`: dev/test verification, stall, usage
  limits, merge conflicts and a one-task gated deploy. Do not retain the aggregate five-task acceptance test; it
  repeated those cases and waited through a real-minute stall cooldown. The real variant `m3-real.e2e.test.ts`
  (`VIBEM_IT_DOCKER=1 VIBEM_IT_REAL=codex`) runs one task through the real loop in Docker with Codex
  `gpt-6-luna`/low and the owner's node login: passed 2026-11-26 with 3 tiny runs (dev 15.4k/0.5k tokens + commit,
  dev 14.2k/0.7k → review, test 10.8k/0.3k → verified, merged to main). A full 5-task real loop would cost ~12 runs,
  beyond "a few per session"; the focused fake scenarios cover the mechanics.
- 2026-11-26 (task 56): two loop fixes the acceptance found. (1) A merge task the merge run hands to `review` is
  verified by a **test run** like any other task (`tasks/next?mode=test` includes merge tasks in review; ready merge
  tasks still go only to merge runs) — before, it stayed in review forever and the project idled. (2) A run's **own
  summary** (`vibem summary`, memory kind `run_summary`) no longer counts as progress: every run writes one, so a stuck
  agent that reports dutifully never stalled. Handoffs still count (SPEC §6.4 lists them).
- 2026-11-26 (task 164): worktree context providers (repo map, code search) run **on the node** after checkout and
  append their sections to the master's prompt (`run.start.context`, tokens back in `run.status.context`) — the master
  has no worktree. Code search uses **`git grep`** instead of ripgrep: always available where git is, respects
  `.gitignore`, and keeps optional tools out of images (decision 45). Budgets `context.repo_map_tokens` (1500) and
  `context.code_search_tokens` (1000), 0 = off.
- 2026-11-26 (task 60): the master serves the web UI itself (no reverse proxy needed): every non-`/api/` path gets
  the built SPA (`VIBEM_WEB_DIR`, else `/app/web` in the image, else `packages/web/dist`), unknown client routes get
  `index.html`, hashed assets are cached immutable, missing assets are real 404s. The UI uses the zod-free client core
  (`@vibem/shared/light`) so no schemas ship to the browser; live updates come from one `/api/v1/events` socket that
  invalidates TanStack Query keys by event domain and reconnects with `since_seq`.
- 2026-11-26 (tasks 332–335, 323 — any git, SPEC §17.33): credentials of remotes that have no read-only variant (a
  generic remote's `repo.credential`, the project's SSH deploy key) go to the **run's node only** — the session env
  carries them, the node strips them before the container starts, so agents inside a run cannot fetch such remotes
  themselves (the mirror's branches are copied into the session repo instead). Node-side merges, mirror pushes and the
  poller never force-push. The SSH deploy key is an ed25519 PKCS#8 PEM in an unscoped vault secret
  `VIBEM_DEPLOY_KEY_<project id>` (OpenSSH reads it as is); host keys are pinned by `ssh-keyscan` from the master on
  the first run of a project with that host, nodes connect with `StrictHostKeyChecking=yes`, `IdentitiesOnly`, no
  agent and no ssh config, and a node refuses SSH remotes entirely without a deploy key (never the node user's own
  keys). Mirror pushes and host-key-change approvals are identified by their inbox item title (inbox items carry no
  structured payload). Polling (334) keeps remote heads in memory: pushes while the master is down are not reported.
  Polling and mirrors are http(s)-only for now.
- 2026-11-26 (task 322): built-in git hosting serves flat repo names (`/git/<slug>-<repo>.git`, the names the master
  already gives provider repos) instead of `/git/<slug>/<repo>.git`, and keeps run-scoped git tokens in its own hashed
  store (`<data>/git/tokens.json`) rather than as API tokens (they must outlive the run's API token for the node's
  post-run push). It becomes the default provider only where `VIBEM_DATA_DIR` is set (every image), so tests and bare
  checkouts never write repos into the working tree. Clone URLs are absolute (`VIBEM_GIT_BASE_URL` /
  `VIBEM_RUN_MASTER_URL`): when the master's address changes, existing repo remotes must be updated.
- 2026-11-26 (task 337): a repo's `credential` and an existing repo's `remote` are **owner only** (403 for project and
  global controllers, also in `POST /projects` repos), like mirrors (task 335): together they decide where the node
  sends a vault secret or a provider push token, so a controller could exfiltrate any unscoped secret (e.g. the Claude
  setup token). Controllers may still clear a credential (`null`) and add repos without one.
- 2026-11-26 (task 325): the file browser's stale-mirror problem is **shown, not fixed**: the master reads the remote's
  branch head with `git ls-remote` (repo credential or the hosted provider's identity, cached 60 s) and adds it to
  ref-mode trees as `remote_head`; the UI says "the remote is at …" when the node's copy is behind. Sending a
  short-lived read token to the node so it could fetch was rejected: repo credentials stay with the master outside a
  session (decision 58), and the copy refreshes anyway on the node's next run of the project.
- 2026-11-26 (task 345): project deploy keys (`VIBEM_DEPLOY_KEY_*`) are system secrets: `POST`/`DELETE /secrets` on
  them answer 409 (use `vibem git key rotate`); Settings › Secrets lists them read-only.
- 2026-11-26 (task 144): `vibem-mcp` is served at **`/api/v1/vibem-mcp`**, not `/api/v1/mcp` (that path is the MCP
  catalog API since task 136). The stdio bin ships in the **CLI bundle** (`packages/cli`, `dist/bundle/vibem-mcp.mjs`,
  a second esbuild entry) instead of a new `packages/mcp`: it shares the CLI's settings and client, nodes already mount
  that bundle into runs (task 302). JSON-RPC is implemented in `@vibem/shared` (`mcp/`, tools only) — no MCP SDK
  dependency. Tool calls are replayed through the API (`inject` on the master, the HTTP client on stdio), never
  executed directly, so scopes/guards/audit cannot drift. Auth, token and secret operations are not exposed.
- 2026-11-27 (task 350): `vibem-mcp` reaches sessions as an ordinary **built-in catalog entry `vibem`** (stdio,
  `preinstalled`), so enabling it per mode is the existing `mcp.<mode>` list; `mcp` now has keys for all five session
  modes (`controller`, `chat` default `[vibem]`, work modes off). The per-mode allowlist is a new config key
  `vibem_mcp.tools.<mode>` (lean defaults, `[]` = all) that the dispatcher puts into the entry's `VIBEM_MCP_TOOLS`
  rather than the entry's generic `tool_allowlist` (that only hides tools from Claude via `--allowedTools`; the
  schemas would still cost context). Its context cost and check are computed on the master (the tools are generated
  from its own routes) instead of starting the server on a node, which would need a session token. Nodes ship
  `vibem-mcp.mjs` in the session CLI bundle so runs never use an older image's server.
- 2026-11-27 (task 159): automations are **owner-only** for now (controllers get 403) — actions start runs and call
  webhooks; delegation can come with task 147 (controllers changing config). Rules only see events committed after
  the consumer started (`from: now`), and **events caused by automations never trigger automations** (actor
  `automation:<id>`), plus a per-rule `max_per_hour` (default 20) — simpler than cycle detection and enough to make
  loops impossible. Conditions are plain path → value(s) equality on the event context instead of an expression
  language. Delivery is at-least-once from the outbox; an execution row unique per (rule, event seq) makes each
  action run once.
- 2026-11-27 (task 165): browser sessions run as `runtime.start` containers named `vibem-run-browser-<id>` and the
  tunnel addresses them with `run_id = browser-<id>` (protocol 15) — the run resolver and preview proxy are reused
  unchanged. Chromium keeps DevTools on loopback (its `--remote-debugging-address` is not reliable across headless
  modes) and a small Node forwarder in the container exposes port 9222 on the container address, reachable only by
  the node. The node is the source of truth for sessions (no master table): they die with the node process (reaped
  on restart), and the master rebuilds its id → node map from `browser.list`.
- **2026-11-27 — Sidebar state is the user's, not the page's (task 369).** DESIGN §3 collapsed the sidebar to the rail
  on "dense" pages, so navigating between pages switched its width — the "jumping" the owner reported. Now one stored
  state applies to every page (default rail only below 1100 px), and nav icons are 18 px in both states (the mockups
  used 16 px in the sidebar and 18 px in the rail). DESIGN.md updated.
- **2026-11-27 — The run image entrypoint stays the command's parent to report OOM kills (task 368).** Docker sometimes
  never publishes a container's `oom` event when it exits right after the kill (3/8 under load), so the entrypoint
  now runs the command as a foreground child instead of `exec`, compares the cgroup's `oom_kill` counter and prints a
  marker the node trusts for failed exits. tini runs with `-g`, so the node's SIGINT reaches the whole process group
  (graceful stops unchanged; like Ctrl-C in a terminal, the agent's children get it too). Plain images (no run image
  entrypoint) still rely on the event.
- **2026-11-27 — The setup wizard reads a public `GET /auth/setup` before setup only (task 379).** The 4-step wizard
  (code → password → tools → git provider) needs the tool catalog and the deploy-time git provider before anyone is
  signed in. `GET /auth/setup` returns them without authentication only while no owner password exists and answers 409
  afterwards; it exposes nothing secret (the public catalog, the default preinstall list, the provider kind). The setup
  code is still checked once, by `POST /auth/setup`, so a wrong code sends the owner back to step 1.
- **2026-11-27 — Automation scripts run in a throwaway checkout as a one-attempt master job (task 356).** The
  `script` action enqueues job `automation_script`; the master sends `script.run` (protocol 17) to a connected ready
  node, which checks the repos out like a run (credentials via `secrets.request` with the script id) and runs
  `sh -c <command>` in the run image (memory-capped, `vibem.kind=job`, nothing pushed). Git: the project's own machine
  account with the same repo access a run gets and a **read-scoped** token under a per-script label, issued through
  the run dispatcher's per-principal queue — a separate `<slug>-scripts` account could be another project's slug, and
  read-only access would downgrade a concurrent run. The job never re-runs: a cancel or shutdown reports the execution
  failed (the node's container ends at its timeout; there is no `script.stop` yet), a requeued attempt whose execution
  ended skips, and a restart fails executions whose job it ended. The command is used verbatim — `{{path}}`
  placeholders would put agent-written event text into a shell command. Live log streaming is left out: the node
  returns the 64 KiB output tail at the end. The deploy-dev template moved to task 402 because it needs Docker inside
  the container (task 97).
- **2026-11-27 — Runs attach to an open browser session only; restricted runs through the egress sidecar (task 358).**
  A run never opens a browser session by itself (each costs ~1 GB): when its project has one open on the run's node,
  the run's Playwright MCP connects to it over CDP (`PLAYWRIGHT_MCP_CDP_*` env per server, since Codex starts MCP
  servers with only their configured env). Restricted runs reach it through a TCP forward of their egress sidecar
  rather than connecting the browser container to the run's internal network (no network changes to undo at run
  end). Chromium's DevTools refuses non-IP Host headers, so the session's forwarder presents a placeholder Host and
  rewrites the URLs in `/json` answers to the name the run used.
- **2026-11-27 — Interactive sessions go `idle`, not ended; a resume reuses the run (task 360).** Controller and chat
  runs are started interactive (idle after 30 min, a constant for now). An idle exit — or a node process restart
  when the provider session id is known — sets the new non-terminal status `idle` (run tokens revoked, no merge, the
  node keeps the session dir) instead of ending the run; `POST /runs/:id/input` resumes it on the same node with
  `resume_session` and `transcript_after`, so one chat stays one run with one transcript and branch. A new protocol
  field (`run.start.transcript_after`, protocol 17) lets the node continue transcript numbering, because its spool
  forgot the run at the idle exit and the master stores each seq once. Starting chats/controllers from the API comes
  with tasks 76/80; `RunService.start(…, {interactive})` is the entry point. Vault-backed accounts keep the CLI
  history in a per-session config dir inside the kept session dir (task 404).
- **2026-11-27 — Deploy actions are commands in a throwaway checkout; the deploy gate's webhook is skipped for them
  (task 160).** A minimal environment model for dogfooding: one action kind (`script`) run by the automation-script
  machinery, so compose and systemd deploys are commands too (they need Docker/host access, tasks 97/140), plus an
  HTTP health check and an `approval` gate. Approvals use the configured `deploy` gate (inbox items must name a
  configured gate), and the gate-hook service ignores approvals that belong to a deployment so a `gate_hooks.deploy`
  webhook does not deploy a second time. One deployment per environment at a time; jobs have one attempt.
- 2026-11-27 (task 145): **skills are delivered as a session plugin (Claude) and `$HOME/.agents/skills` (Codex)**
  instead of `~/.claude/skills`: `CLAUDE_CONFIG_DIR`/`CODEX_HOME` are the account dirs, which runs must not write
  (decision on task 209/292), and the repo's `.claude/`/`.agents/` would be committed by agents. Both mechanisms were
  checked locally without model calls. Claude shows them namespaced (`vibem:<name>`). Built-ins live in code
  (`master/src/skills/builtin.ts`, versioned by their hash); custom skills in the `skills` table with entity history.
  Node protocol 18 (N-1 nodes ignore `run.start.skills`; their runs get no skills although stamped).
- 2026-11-27 (task 411): **git providers in the DB, env as seed**: `VIBEM_GIT_PROVIDER` only sets the default on a
  fresh install (later the stored default wins, so a Settings change survives restarts); the env Gitea row follows its
  env vars and cannot be edited or removed through the API; added providers are Gitea only (builtin and none exist
  once). Provider names are immutable keys; projects store the name. Switching the default never moves projects.
  Plugin providers get kind `plugin`. A master given an explicit `git` (tests, embedders) keeps a single fixed
  provider and answers provider changes with 409.
- 2026-11-27 (task 364): **one Docker bridge network per project** (`vibem-proj-<id>`) instead of the default bridge
  for `full` runs, browser sessions and egress sidecars. Created on demand (idempotent), removed when the last
  container of the project on this node exits and nothing else is attached (in-process refcount guards a starting
  run; node start GCs idle ones) — Docker's default address pools allow only ~30 bridge networks, so idle projects
  must not hold one. A node inside a container attaches its own container to each project network (`/.dockerenv` +
  host name = container id) so tunnels reach run ports.
- 2026-11-27 (task 414): **provider access is an explicit per-repo flag** (`repos.provider_access`) instead of being
  derived from remotes: set when the provider provisions the repo for the project or the owner sets its remote (an
  owner may deliberately share a provider repo between projects), never for controller-added repos. Run tokens,
  provider merges and branch protection require it. Controllers adding a remote the project's provider hosts (checked
  with `getRepo` + clone URL) or a provider ref get 403 as defence in depth. Migration 0033 grants existing repos
  except those whose `repo.created` event names a controller.
- 2026-11-27 (task 77): **the global controller lives in an internal project** (`projects.internal`, one per master,
  hidden from `GET /projects`) instead of making runs project-less: it reuses the controller session machinery
  (interactive runs, idle/resume, transcripts, workspace, account selection) unchanged; only its token scope
  (`controller:global`), MCP tool set and harness differ. Routes `GET|POST /controller` instead of the planned
  `/controllers/global`. Without a repo-hosting provider the internal project keeps no repos (it needs none).

- 2026-11-27 (task 428): **a project without repos gets a local scratch workspace** on the node (an empty git repo on
  the session branch, no remote, nothing committed or pushed) instead of a mandatory workspace repo; used by the global
  controller's internal project on masters whose git provider hosts no repos.
- 2026-11-27 (task 427): **the global controller reads accounts but does not change them**: `GET /accounts[/:id]`
  allow `controller:global` (metadata only — the `secret` field names a vault secret, never its value); registering,
  changing, logging in and deleting accounts stay owner-only (like repo credentials, decision 58). No `accounts` group
  was added to `vibem_mcp.tools.global_controller` (decision 61); the session uses `vibem account ls`.
- 2026-11-27 (task 80): **every manual chat works on its own `vibem/chat-<run id>` branch**, not only while a run is
  active (SPEC §10 said "if a run is active"): a chat's work never mixes with a run's branch, and whether a run is
  active can change during a long chat anyway. It merges into `merge_to` like a run when the chat ends; stopping an
  idle chat merges what it pushed when it went idle. Chats are listed through `GET /runs?mode=chat` and messaged/ended
  through the run endpoints instead of separate `/chats/:id/*` routes.
- 2026-11-27 (task 78): **controller refresh writes the summary without a model call** (owner messages, last answers,
  open items, recent decisions from the DB) and ends the session; the next message starts the fresh session (no
  provider turn is spent on the refresh itself). The automatic refresh checks an idle session's approximate context
  (`usage.input + cache_write + output`) against `controller.refresh_after_tokens` when the next message arrives.
- 2026-11-27 (task 328): **workshops are a project `kind`, not a separate entity**; their folder of files is the usual
  `workspace` repo. Quick create is two calls (`POST /projects {kind: workshop}` then `POST /projects/:id/chats`)
  instead of a `first_message` on create, so the project exists even when no node can start the chat. The global
  controller may open chats **in workshops only** (products stay owner-only); promote is owner + global controller and
  one way. The rest of §17.34 is split into tasks 439–442 (and 330).
- 2026-11-27 (task 146): **built-in skills are short and enabled lean by default** — dev `vibem-protocol, ui-testing`,
  test `+ test-session`, merge `vibem-protocol, merge-resolution`, project controllers `roadmap-planning,
  project-config, inbox-triage, troubleshoot-runs`, chats none (each skill costs ≈ 100 tokens of metadata per session,
  its body ≈ 0.5–1k only when used). `project-setup` and `node-and-accounts` are global: a global controller session
  gets them on top of `skills.controller` unless the internal project sets its own `skills.controller` (no new config
  key). A unit test checks every `vibem …` command and option the skills teach against the CLI, so renames break the
  build instead of agents' sessions.
- 2026-11-27 (task 330): **folder import is client-side git + a short-lived owner push token**, not an upload: the CLI
  commits the folder through a temporary git dir (the folder is only read; `.gitignore`, size cap and secret-name
  rules apply) and pushes to a `vibem/import-*` branch that the master merges into the protected `merge_to` — so big
  folders (debloatTV 158 MB, LenovoTabTweaks 185 MB) never pass the 5 MB API body limit and every provider works the
  same way. The folder's own git history is not imported.
- 2026-11-27 (task 147): **"ask the owner in chat" for destructive controller calls is enforced by the master**, not
  left to the prompt: a `destructive` flag on registry routes, 409 `confirmation_required` + an owner-only approval
  inbox item (gate `confirm`, stored with a fingerprint of the exact call in `confirmations`, migration 0037), and a
  one-use `X-Vibem-Confirm` retry within 24 h. The owner answers it from cards above the controller chat (or the
  Inbox) instead of typing "yes" in chat, because a chat message cannot be told apart from the controller answering its
  own approval. The `allow_approvals` danger switch does not let controllers answer these. Deleting tasks, milestones,
  memory and skills is routine planning and stays unconfirmed (entity history keeps them); secrets stay owner-only
  instead of "confirmed".
- 2026-11-27 (task 452): **delete project details.** "Repos VibeMachine created" are recognised from the
  `project.created` (`provisioned`) and `repo.created` (`provisioned: true`) events plus the provider hosting the
  remote — repo rows have no such flag, and a repo without that proof (e.g. events past retention, or an owner-set
  provider remote) is only unlinked, never deleted. A trashed project is frozen by one guard in the route registry
  (non-GET calls targeting it → 409 `project_deleted`, except restore/purge); deleting refuses while runs are live
  instead of stopping them. Node data goes through a new node message `project.purge` (protocol 20); offline or older
  nodes are reported in the job log and keep a pending purge (`node_purges`, task 454) that is sent again on the node's
  next hello.
  Activity events, usage buckets and job records stay after the purge (audit and cost history).
- 2026-11-27 (task 104): **schedules carry one simple action** (create task, inbox item, start run, deploy, or only the
  `schedule.fired` event) instead of the full automation action set; scripts and webhooks on a timer are automation
  rules on `schedule.fired`, so there is one script/webhook machinery. Fires missed while the master was down collapse
  into **one** catch-up fire (no burst of nightly runs after a week offline). Project controllers manage their own
  project's schedules (they may create tasks and start runs anyway); global schedules stay owner-only like automations
  (decision 60).
- **2026-11-28 — Explicit null in config layers (task 463).** RFC 7396 `null` removes an override, so nullable keys
  whose default is not null (`schedule.quiet_hours`, `notifications.digest`, inbox auto-resolve minutes,
  `resources.requests.*`, `workshop.sleep_after_days`, `history.retention_days.task`) could never be turned off. A
  config PATCH now accepts the marker `{"$null": true}`, which stores an explicit `null` in the layer (it overrides lower
  layers like any value); plain `null` still removes. `vibem config set <path> null` sends the marker, `vibem config
  unset` removes; the UI stores the marker when a field is cleared and `null` on Reset. Chosen over per-key "off"
  strings so every nullable key works the same and consumers keep seeing plain `null`.
- **2026-11-28 — Host runtime = transient systemd services with the container path layout (tasks 466–468).** Host runs
  are `systemd-run --wait --pipe` services, not scopes: a service gets its own mount namespace, so `BindPaths=` keep
  every path the executor already uses (`/vibem/*`, `/nix`, workspace paths) and the executor needed no host-specific
  path translation. Found on the Pi: systemd expands `$VAR`/`%` in the command line (→ `--expand-environment=no`),
  `OOMPolicy=continue` hides child OOM kills from `Result` (→ a wrapper counts the cgroup's `oom_kill`, as the run
  image's entrypoint does), and binds to missing targets leave stubs on the host (→ `TemporaryFileSystem=` roots,
  always for `/vibem`). A root node runs host sessions as a dedicated `vibem` user (the owner's login user would expose
  their home) and hands read-write mounts to it; `runtime` is an owner-only security key like `run_as`; host runs
  need network policy `full` (no egress sidecar on the host). `setup.sh` was split off (task 469) because a
  repo-controlled script run as root on the host would let a non-root run escalate.
- **2026-11-28 — Internal TLS on the same port, CA pinned by fingerprint (task 260, decision 44).** The master speaks
  TLS and plain HTTP on its one port (the first byte of a connection decides), so no second port has to be opened,
  forwarded or added to the compose project, and browsers keep `http://…:3100`. Certificates are made with
  `node:crypto` and a small DER writer instead of a dependency (EC P-256; verified with `X509Certificate` and real
  handshakes). The node pins the CA from the join token's fingerprint and skips host name checks: the CA is the
  master's own, so the node works under any address (VPN, NAT, renamed host). Found while building it: Node's TLS layer
  does not notice a client hanging up during the handshake of a socket handed over this way, and the inner HTTPS
  server has no closing state — the polyglot tracks those sockets and closes them itself. Run sessions keep plain HTTP
  for now (their CLI does not know the private CA): task 470. Node client certificates (mTLS) are not issued yet.
- 2026-11-28 (task 474): **parallel lanes, backend rules.** Path overlap is checked conservatively on the globs'
  fixed directory parts (no repo map lookup — a false "overlap" only asks for narrower globs, a missed one would let
  two lanes edit the same files). A lane's task set may be dynamic (milestone/label filter). `parallel.*` is outside
  what `controllers.allow_security_changes` opens (decision 57: only the owner raises it). The `lanes` MCP group joins
  the project controller's default allowlist (≈ +0.85k tokens, ≈ 12.7k); chat and the global controller keep decision
  61's set.

- 2026-11-28 (task 480): **terminals use Docker's own PTY, not `node-pty`.** SPEC §1 names `node-pty` + `xterm.js`;
  `node-pty` is a native module (a compiler toolchain in the node image or prebuilt binaries per arch/libc), while
  every container terminal can be a TTY `docker exec` the node already talks to over the Engine API (resize through
  `/exec/:id/resize`). Host terminals (task 482) still need a PTY on the host and decide there. The node keeps a 256 KiB
  scrollback per terminal so the UI re-attaches after reloads; a run's terminal takes input only while the run is
  taken over (checked by the master per input frame). `xterm.js` stays the UI (task 483).

- 2026-11-28 (task 498): **workspace terminals survive node restarts without storing credentials.** The node keeps
  only the terminal's spec and checkout layout on disk (`<node-data>/terminals/<id>.json`); push credentials stay
  in memory as before. After a crash the next node process commits the leftovers (in a container, never on the node)
  and asks the master again with `secrets.request`; a restarted master, which keeps open terminals in memory only,
  re-issues the terminal's git tokens when the audit log has its `terminal.opened` on that node and no
  `terminal.closed`. The master also lists node terminals every 30 s so ended ones are merged without anyone opening
  the list.

- 2026-11-28 (task 486, answering decision 66's question): **a node's sessions share its node-local login.** Verified on
  the Pi: two parallel `codex exec` calls (0.172.0, low effort, tiny prompt) in separate run-image containers with the
  same account dir bind-mounted both succeeded; `auth.json` stayed untouched. Codex keeps `auth.json.lock` and
  thread-writer locks in the dir and Claude Code is used concurrently in one `~/.claude` on this host every day, so
  each CLI serialises its own refresh. A *forced* token refresh under concurrency was **not** exercised (it would risk
  the owner's only Codex login); if a refresh ever breaks a shared login, set `VIBEM_ACCOUNT_SHARING=0` on that node.
  Device logins stay exclusive; a login copied across nodes stays forbidden.
- 2026-11-28 (task 488, implementing decision 66 (4)): **`notifications.*` is owner-only config.** With approvals
  answerable from notifications (default on), whoever picks the channels, the ntfy topic or the Telegram chat receives
  one-time approve buttons — a controller that could set `notifications.ntfy.topic` to a topic it reads could approve
  its own gated action. So the whole `notifications` subtree joined the security keys (task 306; only
  `controllers.allow_security_changes` opens it). Answer links name their channel and the switch is re-checked when a
  button is pressed. Web push got answer actions for all inbox items (it had none; at most two buttons).
- 2026-11-28 (tasks 420/503/504): **the provisioning probe is a Node single executable, not a hand-written static
  binary.** "Single static binary" (SPEC §17.36) became one self-contained file per arch built from the same
  TypeScript (shared schemas, no second language/toolchain): a Node SEA, ~120 MB raw / ~43 MB gzipped, dynamically
  linked only to glibc/libstdc++. Provisioning tokens live in their own table (not an API-token scope: they grant no API
  access). The bootstrap script is fetched over plain HTTP (LAN trust, like copying a join command); the CA check and
  everything after it are pinned. Commands run only inside a session the master opened on that probe, refused on both
  sides otherwise.
- 2026-11-28 (tasks 97/181): **docker-in-run is a per-run filtering proxy in the node, not a third-party socket
  proxy.** Label scoping, create rewrites and ownership checks need run context a generic endpoint filter
  (tecnativa/docker-socket-proxy) does not have. Choices: test stacks are torn down when the run's container exits
  (also when an interactive session goes idle); published ports go to the node's loopback; the run container joins the
  networks its stack creates; BuildKit is not proxied; image pulls use the daemon's network.
- 2026-11-28 (tasks 509/510): **provisioning is guarded on the master, not only by the skill.** Before the owner
  approves the plan only inspection commands run; afterwards a changing command names an approved step, and commands
  that touch network/SSH/firewall, disks or the kernel/bootloader/drivers run only in a step the owner approved for
  that danger (pattern-based, best effort; reading is never a danger). The plan approval (also from the inbox and its
  notification buttons) never covers dangerous steps — each needs its own approval. The provisioning agent is a chat of
  the global controller's internal project; only its run token reaches its session. The node joins with a single-use
  join token inside a node-service script; `/provisions/:id/exec` is exempt from request-body redaction so the token
  reaches the machine (the audit line and transcripts stay redacted).
- 2026-11-28 (task 513, owner answer): owner workspace terminals get full egress by default (`terminal.network: full`,
  owner-only); `project` restores task 491's behaviour. Run terminals and session shells follow the project policy.
- 2026-11-28 (task 511): **the node smoke test after provisioning is master-run checks, not a mock-provider run.**
  Production images have no mock provider (the fakes live in tests), and a real provider call would spend the owner's
  limits. When a session ends `done` with a joined node the master checks the node is `ready` with the machine's
  architecture, runs a throwaway container (`--network none`, 64 MB) on the machine's Docker through the probe, and
  checks GPU (`nvidia-smi -L` / `/dev/dri`) and `/dev/kvm` when the inventory reported them. The executed step scripts
  (successful ones, secrets redacted, the node-service script only as its first line) become the node recipe — a
  runbook `node-recipe-<node>` of the global controller's project with input `session`, policy `ask`, replaced on
  re-provisioning; re-applying it is a new provisioning session (same approvals). The probe is then removed from the
  machine (a transient systemd service stops and deletes it) and from the master (its secret's hash deleted), also when
  the smoke test failed — the machine is a node now. The periodic "re-check & update" of a node is a follow-up task.
- 2026-11-28 (tasks 518/519): **devices come from sysfs in the heartbeat; `no-format` is best effort.** The node
  container sees the host's `/sys` but not its `/dev`, so discovery reads sysfs and passthrough uses Docker `Devices`
  (resolved on the host). Identity is vendor:product:serial, else the USB port. `readonly` is enforced by the device
  cgroup; Docker cannot allow writes but forbid formatting a block device, so `no-format` passes the device read-write
  and tells the agent (`VIBEM_DEVICES`). A run whose required device is missing or locked fails to start (409) until
  placement waits for devices (task 93).

- 2026-11-28 (agent, task 450): **Codex controller/chat sessions are per-message processes.** `codex exec` takes no
  live input, so an answered message (exit 0) of an interactive Codex session now leaves the run `idle` (session dir
  kept) and the next message resumes it with `exec resume` — before, the session *ended* after its first answer and the
  owner's "OK" started a fresh controller without the proposal (found by the real-provider M5 acceptance). Messages
  that reach a running session which cannot take them live are queued on the master (in memory; lost on a master
  restart) and resume the session as soon as it is idle.
- 2026-11-28 (agent, task 450): **M5 acceptance with a real provider** — `packages/master/test/m5-acceptance.e2e.test.ts`
  (`VIBEM_IT_DOCKER=1 VIBEM_IT_REAL=codex`; a mock twin runs in the default suite): real `codex` gpt-6-luna/low in
  `vibemachine-run:dev` with the node login `codex-pi`. The global controller answered "I want a small CLI that converts
  CSV to JSON" with a proposal (2 milestones with acceptance, first tasks, workspace repo only, one open question) and
  created nothing; after "OK" it created `csv-to-json-cli` (product), milestones M0/M1 and tasks CTJC-1/2 with
  acceptance and a dependency, and recorded the agreed defaults as decisions. After `POST /controller/refresh` a fresh
  session answered the slug from the refresh summary; the project controller added CTJC-3 (`--pretty`) with acceptance.
  No secrets in the transcripts. Usage: 3 controller sessions, in ≈51k / out ≈2.4k tokens. Two earlier attempts found
  the Codex fixes above (idle after each answer, queued messages, refresh summaries with Codex answers).
  Re-run after task 524 (2026-11-28, dev 58, log `/var/tmp/vm-d58-m5-real.log`): passed again (CTJC-1..4, refresh →
  slug recalled, CTJC-5 `--pretty`; in ≈32k / out ≈2.8k). Since 524 the refresh summary no longer depends on the last
  answer naming the project: it lists what the session changed (projects/milestones/tasks from the activity log) and,
  for the global controller, the active projects — the mock twin asserts this with an answer that names nothing.
- 2026-11-28 (agent, task 521): **Devices have a project allowlist, empty by default.** `allowed_projects[]` +
  `all_projects` (like an account's `allowed_projects`, but fail-closed: an empty list means *no* project, because any
  task can name a label). Devices exposed before the migration therefore reach no run until the owner picks projects
  (Edit device › Projects, or `vibem device set <node> <dev> --projects slug,…|all`). Only the owner changes it; the
  internal project cannot be picked.
- 2026-11-29 (agent, task 532): **Fewer, fuller runs.** The owner's csv2json loop on :3100 (9 small tasks → 5 dev + 9
  test runs) had two causes, both fixed: (1) dev runs ended because a task whose dependency was in `review` was not
  ready (only `done` unblocked it) — now `review` satisfies a dependency for dev and test selection (the dependency's
  run branch is merged already; merge tasks still wait for `done`); (2) test runs verified only the task named in
  their prompt — the prompt now lists the whole review queue (oldest first, `prompt_builder.test.max_tasks`, default
  10) and the harness says to verify all of it. Defaults changed: `prompt_builder.dev.max_tasks` 10 (was unlimited),
  `alternation.test_every_runs` null = off (was 2), `alternation.test_review_threshold` 10 (was 5, aligned with
  the previous supervisor's review threshold). Unedited dev/test harness prompts upgrade automatically. If a dependency is later
  rejected, its dependents stay in review/ready — the rejection note and the test run decide what follows.
- 2026-11-29 (agent, task 530): **The scheduler switch is the Settings value.** Supersedes the env half of the task 48
  decision: `VIBEM_SCHEDULER` no longer disables the scheduler process-wide (that hid it while Settings said on); it
  seeds `cluster.scheduler` once (only `0` writes anything, since on is the default). A hard lock for safety is
  `VIBEM_SCHEDULER_LOCK=off`. The dev-instance deploy script no longer forces it off: it passes a seed only when
  `VIBEM_DEV_SCHEDULER=0|1` is given, otherwise Settings decides (an instance without a stored value starts on).
- 2026-11-29 (agent, task 528): **Limit bars come from the provider.** Claude reports account-wide windows in every
  `rate_limit_event` (`unifiedWindows`), so the master stores them per account (`provider_limits`, migration 0055) and
  the UI shows that share (16 % / 24 % on one of the owner's Claude accounts instead of full token bars). `codex exec
  --json` prints no rate limits (only the session rollout file under the account's `CODEX_HOME` has `rate_limits`
  primary/secondary): reading it on the node after a session is task 540; the "Refresh now" minimal call (and the
  Add-account wizard's test step using it) is task 541. Until then Codex accounts show "unknown".
- 2026-11-29 (agent, task 533): **Root terminals get Docker's default capabilities.** A root shell is a `docker exec -u
  0` into the workspace container, whose bounding set was empty (cap-drop ALL + no-new-privileges, task 236), so apt
  and su failed. Only an owner root workspace terminal's container now starts with Docker's defaults (runtime flag
  `rootShell`); agent runs, chats and non-root terminals are unchanged (`packages/node/test/root-terminal.it.test.ts`).
- 2026-11-29 (agent, task 541): **Limits refresh is a node job, not a run.** "Refresh now" sends `account.probe`
  (protocol 22) to one node, which makes the conformance call (task 217: "reply OK", cheapest model, effort low) with
  the account in a throwaway container and returns only the reported windows. No run, workspace, branch or transcript
  is created; a vault credential travels by `secrets.request` keyed by the probe id (pending probes only, that node
  only, secure channel only, the account's credential only). Protocol 22 moves the N-1 window to ≥ 21.
- 2026-11-29 (agent, task 527): **Pasted credentials become `VIBEM_ACCOUNT_<NAME>` vault secrets.** The Add-account
  wizard sends the token/key as `credential`; the master stores it without project scope (so it never reaches runs as
  a project secret — only through the account) and deletes it with the account unless another account references it.
  Existing secrets stay selectable under Advanced. The "Log in here" relay of `claude setup-token` is split into
  task 545 (new interactive node protocol); re-login from an inbox item button needs the account id on the item.
- 2026-11-29 (agent, task 537): **Chat attachments travel inline with the message.** Images and files are base64 in
  the message body (`attachments`, those routes allow ~34 MB; config `attachments` caps count and sizes, ≤ 24 MB per
  message) instead of a separate upload step: one request, no orphaned uploads, and the run (and so the artifact's
  owner) exists by the time they are stored — for a chat/controller opened by the message too. Images are downscaled
  in the browser (no image library on the master; the master only checks sizes and the image signature). Every
  attachment is an artifact of the run (new kind `attachment`, 30 days) and a file in the session workspace under
  `attachments/<date>/<HHMMSS>-<name>`: the time prefix keeps pasted `image.png`s apart, the directory is in
  `.git/info/exclude` so autocommits and WIP commits never pick it up; the agent commits a file with `git add -f` when
  it belongs in the repo. Images go to Claude as image blocks (and are saved too, so the agent can reference them) and
  to Codex as `--image <path>` (placed first in argv because `exec --image` takes several values). Text files are
  redacted with the log redaction rules before they are saved, stored or sent. Node protocol bumped to 22 (the master
  sends attachments only to nodes of 22+), so protocol-20 nodes fall out of the N-1 window. The node writes into the
  run-owned workspace with `lstat`/`realpath`-checked directories and `O_EXCL|O_NOFOLLOW` files; a race between the
  directory check and the create remains theoretically possible while the run's container is live, but it can only
  ever create a new file with the owner's own attachment, never overwrite one.
- 2026-11-29 (agent, task 539): **Pinned projects are an owner preference on the master; recency stays per browser.**
  No owner/UI preference store existed (theme, rail and board view are localStorage), so a single-row `preferences`
  table (migration 0056) with `GET|PATCH /preferences` holds the ordered `pinned_projects` (SPEC §17.39). PATCH sends the
  whole list (simple, last writer wins unless `If-Match` is given). Archived/trashed projects are filtered on read and
  pruned on the next write instead of hooking every status change. The sidebar's "Recent" order (recently opened) is
  per browser; the open project's own visit does not move it, so the sidebar never shifts while a project page loads.
  The Projects list shows pinned projects first at every width (not only on phones), regardless of the sort.
- 2026-11-29 (agent, task 545): **Claude "Log in here" relays `claude setup-token` through a node; the CLI runs in a
  pty from util-linux `script`.** Claude Code 2.1's `setup-token` is an Ink app that needs a terminal: under `script
  -qfec "stty cols 500 …; exec claude setup-token"` it prints the authorize URL (an OSC 8 hyperlink, spaces drawn as
  cursor moves) and waits at "Paste code here"; the node strips the escapes, finds the URL, writes the code and Enter
  through the container's stdin and scans for `sk-ant-oat…`. Verified up to the URL with the real CLI 2.1.325 (fresh
  `HOME`, no sign-in); the code → token half follows the documented flow and is covered by a mock built from the
  recorded screen — the first real sign-in with the owner present confirms it (rule 5). The token travels node →
  master under the run-secrets rule (TLS/loopback or the owner's insecure opt-in). Protocol bumped to 23, so
  protocol-21 nodes fall out of the N-1 window. The account target is checked before the code is sent because a code
  works only once; a refused code ends the login (start again).
- 2026-11-29 (task 222, part 1): the **prod instance** (`vibem-prod`, :3200) is deployed only from a git tag
  (the prod deploy script, `--tag`, cuts `prod-YYYYMMDD-HHMM` on a clean `main`), built from a `git archive` export so
  uncommitted work cannot leak in; image `vibemachine:prod-<sha>` (current + previous kept). Own data volume
  `vibem-prod-data`, own node data dir `~/.local/share/vibemachine/node-prod` (separate vault, accounts and node id,
  so neither instance reaps the other's run containers), memory limit 768 MB (dev 512 MB: prod carries the real
  projects), scheduler seeded on. Nothing inside VibeMachine deploys prod; prod runs deploy to :3100 only (an
  environment `dev`), and docker-based deploy commands wait for task 402. The deploy scripts and the runbook live in the installation's private companion repo (decision 68).
- **2026-11-29 — Provider refs resolve on save (task VM-48).** A repo remote `<provider>:owner/repo` names the project's
  git provider by row name (`home-gitea:agent/app`) or kind (`gitea:agent/app`). The master resolves it to the
  provider's clone URL when the repo is saved (`POST /projects`, `POST`/`PATCH /projects/:id/repos`) and stores the
  URL, so nodes, run tokens, merges and branch protection only see URLs. Refs resolve only to repos of the provider
  owner (what `getRepo` finds); another provider's name, a provider without repos or a missing repo → 400
  `provider_ref_unresolvable`. Rows saved earlier with a raw ref refuse a run start with 409 `repo_unresolved_ref`
  (save the remote again to resolve it). Before, refs were stored as typed and reached the node as a local path.
- **2026-11-29 — Run system log (task VM-54).** Stored in its own table `run_log` (FK to the run, cascade) rather
  than the transcript files: steps come from two sources (master and node) and are read as structured entries. Node
  steps travel as the new node → master message `run.step` (protocol 24); a node sends it only when the `welcome`
  agreed on ≥ 24, so a protocol-23 master never sees an unknown type (which would close the channel). Master → node
  messages are unchanged, so N-1 nodes keep working. `run.log` events are ephemeral (live views only; the table is the
  record) so the activity feed does not fill with steps. No separate `image` step yet: the run image is pulled or
  built inside the runtime start, so it is part of `container`.
- **2026-11-29 — Inline secrets API core (task VM-65, part of VM-43).** A secret-taking field is a `SecretInput`
  union (`"NAME"` | `{"secret"}` | `{"value"}`); the bare string stays valid so existing clients keep working. A named
  secret must now exist (404, as for accounts) — before, a git provider could reference a missing secret. Ownership is
  a nullable `secrets.created_for = <kind>:<id>` column (migration 0059) instead of a link table; `used_by` is computed
  from registered sources (accounts, git providers; later parts add theirs) so it cannot go stale. A pasted value never
  overwrites a hand-made secret (it may be shared): only a secret auto-created for the same user is rotated. Unused
  auto-created secrets are not deleted silently: DELETE reports them and deletes only with `delete_secret=true`, plus
  `POST /secrets/cleanup` (a POST path, because `DELETE /secrets/unused` would collide with a secret named `unused`).
  The CLI takes `--token -`/`@file` only, never the value as an argument (like `vibem secret set`). The task-246
  stored-text redaction exempts exactly the registered `{"value"}` positions (`SECRET_INPUT_FIELDS`), otherwise a value
  already in the vault (two providers sharing a token) would be stored as `[REDACTED]`.
- **2026-11-29 — Inline secrets for MCP, notifications and gate hooks (task VM-67).** MCP env/header values accept
  `{"value"}`/`{"secret"}` next to plain text, so existing clients keep working; a pasted value is owner-only (a global
  controller may write MCP servers after confirmation, but must not mint vault secrets). Settings take the inputs at the
  paths whose control is `secret` plus `gate_hooks.*.secret` (gate hooks are a JSON-edited map, so no dedicated form);
  the config service resolves them inside the patch transaction (a refused patch leaves no secret). Owner key of a
  setting is `setting:<path>` (`setting:project:<slug>:<path>` for a project layer). Secrets found by `POST /mcp/import`
  are now marked `created_for = mcp_server:<name>` too, so they show as used and can be cleaned up. Automation webhook
  `secret` (an automation action, not a gate hook) is left for a follow-up.
- **2026-11-29 — Inline secrets for repo and mirror credentials (task VM-68).** Resolved in the routes (which already
  allow credentials and mirrors to the owner only) before the services see the input; the services get names
  (`ResolvedRepoInput`). A name input is passed through unchanged so the service keeps refusing deploy keys (400) before
  checking existence (404); a pasted value on an ssh remote is refused before it is stored. Owner keys are
  `repo:<slug>/<repo>` / `repo_mirror:<slug>/<repo>/<mirror>`; for `POST /projects` the slug is `slugify(name)` (a
  suffixed slug only means a later rotation creates a new secret). Renaming a repo has the same effect (the old secret
  then shows as unused). Mirrors stay CLI/API-edited (the web lists them); `vibem repo add|set --credential-value -`.
- **2026-11-29 — Master certificate names (task VM-81).** The node TLS server certificate takes the host of
  `VIBEM_RUN_MASTER_URL` in addition to `VIBEM_PUBLIC_HOSTS`, because the deploy scripts already set it to the host's
  LAN address and a master in Docker cannot discover that address itself; this needs no compose change. IP literals
  are iPAddress SANs (as dNSName they never match an IP target). The certificate is not re-issued from request `Host`
  headers (a client could make it grow at will); instead provisioning tokens return `cert_hosts` and the Add-node dialog
  warns with the fix.
- **2026-11-29 — Git provider in the setup wizard (task VM-44).** The choice travels in the one `POST /auth/setup`
  (`git`), applied after the password is set (a choice the master cannot apply is refused with 400 before). Testing a
  Gitea instance before anyone is signed in needs a public endpoint: `POST /auth/setup/git-test` checks the setup code
  without using it up (wrong code counts as a failed attempt, same rate limit), only while setup is pending, and never
  stores the pasted token. "Generic remote host" = the `none` provider (projects bring their own remotes); the wizard
  adds a Gitea instance as `gitea-<host>`. A failure while applying the choice after setup is logged and leaves the
  deploy-time default (the owner is already signed in; Settings › Git fixes it).
- **2026-11-29 — Controller and chat sessions have no wall-clock limit (task VM-87, owner decision).** The time limit
  is a guard against runaway work runs; an interactive session already lets go of its container when idle, so a timer
  only killed live conversations (incident: a controller ended `timed out after 120 min` mid-chat and lost its
  context). The master sends `max_run_minutes: null` for `controller`/`chat` (the node protocol field became
  nullable; taken-over work runs keep their limit); the owner can still set one with the `time_limit` control. A
  controller session that ends without a refresh (error, lost, Stop) gets the refresh-style generated summary instead
  of the generic "last output" one, since the next session's prompt carries the last controller summary.
- **2026-11-29 — Dev runs stop at a full review queue (task VM-88).** The threshold was only checked when a run was
  chosen, so a long dev run kept filling the queue while the test run waited. The gate sits in the task API (409
  `review_queue_full` from `tasks/next` and `tasks/:id/start` for a dev run that already claimed a task, for any task
  not its own) plus a line in the dev prompt; the run finishes the task in progress rather than abandoning it. Not
  configurable for now (the task's optional `modes.dev.stop_at_review_threshold` was left out: modes share one schema
  and no one asked to turn the gate off).
- **2026-11-29 — Renames resolve old names through the audit log (task VM-46).** Accounts already had a stable id;
  git providers are keyed by name, so a rename rewrites the row and `projects.git_provider` in one transaction.
  Config values that store account names (`limits.account_order`, every layer) are rewritten with the rename. The
  "old name keeps working for a while" rule is served by the newest `account.renamed` / `git_provider.renamed`
  event from that name (no alias column): it lasts while the event is retained and ends as soon as another entity
  takes the name. The CLI notices a different name in the answer and prints a hint on stderr. Other owner-named
  entities (nodes, environments, automations, runbooks, schedules, MCP entries, skills, secrets, API tokens) follow
  in a subtask. Built-in git provider names (`none`, `builtin`, `gitea`) stay reserved (task VM-45).
- **2026-11-29 — Environment, runbook, schedule and automation renames (task VM-103).** Same rule as VM-46: the old
  name resolves through the newest `<kind>.renamed` event. An environment rename also rewrites the `deploy` actions of
  its project's automations and schedules in one transaction (deploy rules are always project rules). Schedule names
  are now unique per project / among global schedules (409 on create and rename) because the CLI addresses them by
  name; existing duplicates stay until renamed. Automations are addressed by id only, so their names stay non-unique.
  The CLI resolves old names via `GET /activity` (owner and controller tokens, the only ones these commands accept).
- **2026-11-30 — Secret and API token renames (task VM-105).** A secret rename moves the vault row (value decrypted and
  encrypted again: the name is the AEAD's additional data) and rewrites every registered user of the name in one transaction
  — settings, accounts, git providers, repo/mirror credentials, automations, MCP env/headers. Each `used_by` source registers
  a rename target; a source without one, or a reference marked fixed (the env-seeded `gitea` provider, whose secret name comes
  from `VIBEM_GITEA_TOKEN_SECRET` on every start), refuses the rename with the list of those users instead of leaving a
  dangling name. Project-scoped secrets are run env under their name, so runs see the new variable name; that is stated in
  the UI, not refused. Old names resolve through the newest `secret.renamed` event for named inputs and `PATCH`, but `DELETE`
  never deletes by a former name (404 says where it went). API tokens are addressed by id: a rename is the display name only.
- **2026-11-30 — Diagnose with controller through the probe and the existing confirmations (task VM-30).** The
  diagnostic session is the global controller's own session: `POST /diagnose` (owner) sends it a brief (subject,
  related self-test results, node state, recent events, log tail); no separate node-scoped session kind. Root access to
  a machine goes only through its provisioning probe (matched by name, by hostname only with a network address of the connected node (VM-2437), a diagnostic probe session per call,
  every command audited as `probe.exec`): `POST /diagnostics/inspect` runs reading commands only (the provisioning
  inspection allowlist) without approval; `POST /diagnostics/fix` is a destructive route, so the owner approves the
  exact plan via the task-147 confirmation (409 → inbox → repeat with `X-Vibem-Confirm`). A step the provisioning guard
  classes as network (SSH/VPN/firewall), disk or kernel/bootloader must be a plan of its own (422
  `danger_needs_own_plan`, checked before an approval is raised), which makes the approval per step. A machine without
  a probe gets 409 `no_probe` with the bootstrap hint (probes are removed once a machine became a node, task 511). The
  route registry now validates a request (and a route's own pre-check) before asking for a confirmation, so invalid
  calls never raise approval items. `vibem-master doctor --fix` only fixes data-dir permissions (the one local fix that
  is safe without the master) and lists the rest.
- **2026-11-30 — Owner checks wait on an inbox item, not in review (task VM-113, first part).** A run that cannot
  check an acceptance criterion hands it to the owner with `vibem task wait-owner`: the task moves to `waiting`
  (`waiting_on` = the `owner_task` item id — the field already held the request task id for cross-project requests),
  so test runs do not pick it again and the review queue (VM-88 gate) is not clogged. The owner's `done` finishes the
  task directly (the owner's check replaces verify and owner review), anything else is a `reject` with the note. The
  watchdog, the inbox checklist UI, answers in every queued task's context and live steering are VM-138..VM-141.
- **2026-11-30 — A run's in-progress tasks are released when it ends (task VM-128).** Dev candidates are `ready`
  tasks and an `in_progress` task is only picked by the run holding it, so a task left in progress by an ended run was
  never given out again. The release happens in the run's end transaction (no extra component to fail), plus a
  reconciliation for restarts/lost runs. It is a `task.updated` event (`action: released`) rather than a new event
  type; attempts count only for failed runs (a lost run or one the owner stopped is not the task's fault).
- **2026-11-30 — Health items are code-owned episodes keyed in the database (task VM-125, part A).** The owner's
  decision (inbox for everything, scripts first, no LLM needed) is implemented as an inbox type `health` and a
  `dedup_key` column: an episode is "the open health item with this key", so a master restart neither duplicates nor
  forgets it, and a session raising the same key gets the existing item. Self-test failures moved from type `node` to
  `health` and now resolve themselves on recovery; `node` stays for join/provisioning results.
- **2026-11-30 — Gitea works with a regular user's token; per-run access is a separate step (task VM-64, part A).**
  Only machine accounts and their tokens need a site admin, so the provider no longer refuses a non-admin token: it
  detects the role (`GET /user` `is_admin`, re-read on every `check()` because the token can be rotated) and runs in
  `regular` mode with repos, branch protection and merges on and `scopedTokens` off. Operations that need an admin
  fail with a 403 naming the mode instead of half-working, revocations are no-ops (nothing was created), and
  `check()` stays ok while listing what is degraded, so a regular token is a supported setup, not an error. How runs
  reach provider repos without machine accounts (deploy keys vs. a master git proxy) is decided and built in VM-146;
  until then runs of projects on a regular-mode provider get no Gitea credential.
- **2026-11-30 — Task attachments are run-less artifacts (task VM-74, API part VM-147).** Files the owner (or a
  controller, or a run for its own tasks) attaches to a task are stored as ordinary artifacts with `run_id` null and the
  task in `task_ids`, instead of a separate table: one store, one content route, one retention rule (kept while a linked
  task is open). They come in as base64 JSON validated exactly like message attachments, so limits and redaction are
  the same everywhere; agents send `{path}` items to MCP `add_task_attachments` and vibem-mcp reads the files (VM-149). There is no inline `attachments` field on create/update: a create plus one attach call keeps the lean controller tool set small. Images become
  `screenshot`, other files `attachment`, so existing kind filters and viewers apply.
- **2026-11-30 — Task files reach runs at start and on demand (task VM-150).** The master reads the task's own files
  (not the artifacts runs produced) when it starts a run whose prompt names that task and sends them in
  `run.start.attachments` under `attachments/task-<KEY>/` (node protocol 26; the master accepts N-1, so protocol-24
  nodes are now cordoned like any N-2 node). Dev runs pick later tasks themselves with `vibem next`, which names the
  files, and `vibem task files <KEY>` fetches them — no new node message is needed for those.
- **2026-11-30 — Controller context is the current context, the refresh threshold a share of the window (task
  VM-78).** The meter and the automatic refresh used the session's cumulative usage, which only grows (every re-cache
  adds to it) and never drops after a compaction, against a fixed 150k that had nothing to do with the model's real
  window (200k to 1M). Now the adapters report the latest call's size (`context` event) and the model's window
  (Claude result `modelUsage.contextWindow`); the master keeps both on the run (`context_tokens`, reset by a
  compaction; `context_window`, seeded from the last session of the same account and model) and refreshes at
  `controller.refresh_after` — a share of the window (default 0.8), or tokens when > 1. `refresh_after_tokens` stays
  as a legacy absolute value that wins when set, so existing overrides keep working; without any known window a
  share means 150k as before. Codex reports neither, so its sessions use a per-provider fallback window and the old
  cumulative estimate. The chat-side "count since the last compaction" of VM-77 was dropped in favour of the
  master's number.
- **2026-11-30 — `/model` and `/effort` change controllers only; a manual chat keeps its model (task VM-80).** The
  task asked for both chats and controllers. A controller's model and effort are project config
  (`controller.model`/`controller.effort`), so the commands patch that override and it applies from the next
  controller session (a resumed idle session keeps the run's model). A manual chat's model and effort are fixed on
  its run when New chat starts it and no API changes a run's model, so in a chat the commands show the current value
  and say to start a new chat; changing a chat's model on resume can follow as its own task if wanted.
- **2026-11-30 — Code-raised items move to `health`; items whose answer drives code keep their types (task VM-166).**
  Disk, guard, re-login, tool, MCP, package, automation/schedule and deployment failure items are now keyed `health`
  episodes that resolve themselves where code sees the recovery. `limit` stays a type of its own: limit and budget
  items are questions whose answers (wait / fallback / continue) the scheduler reads, and the inbox gives them their
  own chip and pill. The stall and setup-failure holds stay `blocked` for the same reason (Resume / Keep holding drive
  the project hold), as do task blockers and approvals. Because the replaced `blocked` items pushed through
  `inbox_blocking` and `inbox_question` has no default channel, a `health` item now routes as `inbox_blocking` unless
  it is low urgency — which also makes the self-test and watch items push on their own, as the owner's decision
  (scripts create the item and push) asked.
- **2026-11-30 — The master-down watchdog lives in the node agent and gets its channels from the master (task
  VM-144).** The owner asked for a node-side script that pushes with "the credentials it already has": nodes had none,
  so the master hands each node the enabled channels' credentials over the node channel (`watchdog.config`, protocol
  27) under the session-secret rule (TLS or loopback, or the explicit insecure opt-in) and the node keeps them in a
  private data-dir folder that is never mounted into sessions. Web Push is included — the encryption moved to
  `@vibem/shared/webpush` so the node sends it with the master's VAPID keys — because it is the default channel; without
  it most installations would get no push at all. The watchdog is part of the node daemon, not a separate script or
  unit: it watches the very channel that defines "master unreachable" (a dead process, the network, or a failing
  database, which breaks the handshake) and needs no extra install. Outages become one `master-down` health item that
  does not resolve itself (it is already over when it can be written); it is low urgency when a node already pushed it,
  so the owner is not notified twice. Quiet hours are not applied on the node (it does not know the owner's timezone
  rules, and a master outage is the most urgent case).
- **2026-11-30 — Health items get their own push route; muting a check resolves its item (task VM-145).**
  `notifications.routes.health` (default web push) replaces routing health items as `inbox_blocking`, so the owner
  can send system health to another channel (e.g. ntfy only) without touching blocking questions; low-urgency health
  items still route as `inbox_question` (no push by default). A mute is stored on the item (`muted_until`) rather than
  in config: it belongs to one check (`dedup_key`), is set from the item, expires by itself and stays visible in the
  archive. Muting resolves the item — the owner has seen it and does not want it back for that period — and the
  helper raises nothing for the key meanwhile (no item, no push); when the mute ends a still-failing check opens a new
  episode. The master-down watchdog on nodes ignores routes and mutes (it alerts when the master cannot).
- **2026-11-30 — Pause points instead of gate tasks; a paused project gives runs no new task (task VM-95).** The
  owner's opt-in pause after chosen tasks or a milestone is a stored pause point checked on task and milestone events,
  not a gate task every new task must depend on. Firing reuses the existing project pause (no new status) and asks
  with a plain question whose "Resume now" answer resumes; `focus` narrows `task next` while the point is pending.
  Runs of a paused project now get 409 `project_paused` for tasks they have not claimed (before, a running run kept
  taking tasks after a pause). Tasks that are cancelled count as reached; a milestone without tasks never fires.
- **2026-11-30 — Agent decisions become low-urgency inbox items (task VM-97).** The owner saw none of the agents' own
  decisions: `vibem assume` only wrote `task.assumptions[]`. Every assumption now also raises an inbox item of a new
  type `assumption` (rather than `decision` with a kind: its options, routing, sorting and auto-resolve differ from an
  agent's question, and a type keeps filters and the API simple). It is never blocking — the dev prompt's "ask only
  when blocked, otherwise assume" rule stays — so the item is a notice with OK / Change / Discuss, low urgency, sorted
  after everything else and pushed only through its own route `inbox_assumption` (no channel by default; inbox and
  digest only). Unanswered it counts as confirmed after `inbox.auto_resolve_minutes.assumption` (one value, 48 h by
  default, per project override, null = never), since the work already continued with it; Change afterwards still
  creates a "Revisit assumption" task. No backfill of older assumptions: the owner accepted the three open ones
  (VM-44, VM-47, VM-67) on 2026-11-29, and an item created already resolved would only add noise.
- **2026-11-30 — MCP entry and skill renames (task VM-104).** Same rule as VM-46/VM-103: the old name resolves through
  the newest `mcp.renamed` / `skill.renamed` event. MCP entries are keyed by name, so a rename moves the row and its
  node checks in one transaction and rewrites the `mcp.<mode>` lists of every config layer and the `created_for` of
  secrets auto-created for it. Built-in MCP entries keep their names: the master seeds them by name and would add the
  old one back. A skill's name is its SKILL.md frontmatter name, so a rename rewrites that line (editing the
  frontmatter name is a rename too, instead of the earlier 400); a global skill's rename leaves projects that have
  their own skill of the old name alone, since that one is what their lists mean. Free-text prompts are not rewritten.
- **2026-11-30 — Regular-mode Gitea: the node uses the provider token; the global controller has its own git (task
  VM-178).** On prod the global controller's internal project was provisioned on an added Gitea in regular mode
  (non-admin token): no machine accounts, so no run tokens, and every controller message and the provisioning session
  failed with `could not read Username` (reproduced by `gitea.it.test.ts` with a non-admin user; the admin path on an
  added provider works). Until VM-146 brings scoped in-container access, a provider that mints no run tokens (known up
  front or found out by the first token call) gives the run's **node** its own credential for the project's provider
  repos, delivered like a repo credential (`VIBEM_GIT_REMOTE_CREDS`, never in the container): the node already clones
  and pushes, and this is what the owner's manual workaround (`--credential`) did, now automatic. The container
  still gets no Gitea credential. Other token failures stay failures. The internal project no longer follows the
  default provider: `builtin` (or `none`), so an external git server can never take the global controller down; an
  existing one is moved once with a fresh seeded workspace (its state lives in the master's database; the old
  workspace stays on the old provider).
- **2026-11-30 — A machine of another architecture builds its node image itself; join tokens listable (task VM-181).**
  The master can only serve its own architecture's image (`docker save` of its daemon), so the Steam Deck (amd64)
  could not join the Pi (arm64): no image to load, no registry to pull from. Of the options (build on the target, a
  native install, a per-arch artifact store) the build on the target came first: it stays native (no QEMU) and uses
  the exact source the master runs. The source comes from the master itself — its image carries its own build
  context (≈ 3 MB, only what the Dockerfile copies, so a private checkout next to the sources never leaks) served
  over the pinned TLS with the join token — because the public mirror may lag or be empty; a git URL
  (`VIBEM_NODE_SOURCE_REPO`, public repo by default, BuildKit git context at the master's commit, then version tag)
  is the fallback for masters not running from their image. The cost is time (10–30 min) and internet access on the machine; a registry (VM-118/119) or a per-arch image
  cache can replace it later. Join-token leaks came from the redaction pattern's word boundary (`\nvbm_…` in
  JSON-escaped text, `%3Dvbm_…`), so the distinctive prefixes now match anywhere; unused join tokens are listed and
  revoked with `vibem node token ls|rm` over the existing token API (UI: VM-186).
- **2026-11-30 — The owner can start anyway on a full node; force skips only the requests sum (task VM-177).** A
  provisioning agent could not start because a dev run and a controller held the master's allocatable memory. The
  requests sum is a reservation, not a measurement, so the owner may override it — and only it: every other placement
  filter stays, since overriding those (an offline node, a missing runtime, a run above the per-run max) cannot work
  or would only move the failure. Controllers cannot force (it is the owner's call on the owner's machine). The run
  keeps its Docker limits and records the overcommit (`stamps.overcommit`, activity) so an OOM kill afterwards has an
  explanation.
- **2026-11-30 — Provisioning agents reserve 0.5 CPU / 512 MB; a gone agent is the session's error (task VM-179).**
  The owner asked for provisioning to start while dev runs hold the node. The agent sends commands through the probe
  and builds nothing, so it reserves little (its Docker limits stay the configured ones, so it can still use more when
  free); this revises the VM-177 note that kept the default request. A session whose agent run ended (e.g. its
  workspace clone failed) used to wait for nobody: the end reason is now the session's `error`, shown with a retry on
  the session page, and the Add node dialog stays open with the reason, retry and Start anyway when the agent cannot
  start.
- **2026-11-30 — Removing a machine deletes its records; undo uses the plan's own rollbacks (task VM-182).** After a
  failed provisioning the owner wanted no trace of the machine left. Deleting the probe also deletes its sessions
  (their transcripts stay with the runs, the audit event names what went), instead of keeping cancelled sessions
  forever. Undo on the machine reuses the rollbacks the agent declared per step — the owner approved them with the
  plan — run newest first, rather than a second agent session; steps without a rollback are left as they are, and the
  result lists each rollback so the owner sees what remains. Done sessions are kept by `clear`: they document how a
  node was set up and its recipe.
- **2026-11-30 — Node settings are one catalog; existing node fields stay (task VM-134).** The owner wanted every
  resource, placement, runtime and maintenance knob editable per node with description, default and effective value.
  One zod-free catalog in `shared` drives the UI, CLI help and API validation, so a new knob is one entry. Knobs that
  already had node fields (resources, capacity, labels, taints, work windows, status) keep them — no data migration,
  older clients keep working — and `PATCH /nodes/:id` routes catalog keys to them; the new knobs live in one flat
  `settings` map. Node settings are ceilings: a wider project value is capped for that node's runs with a note on the
  run (`resources.notes`, `stamps.node_caps`), never a wait. Placement-level knobs (allowed runtimes/modes, per-mode
  limits) refuse with the setting's name instead. `runs.memory_high_pct` 95 reproduces the VM-130 formula. The
  auto-update channel is stored but not applied yet (VM-199): there is no node self-update mechanism to drive.
- **2026-12-01 — Host setup script is owner-only config text, run once per node and hash (task VM-33).** Not a repo
  `.vibemachine/setup.sh`: repo content is agent-writable, so a non-root run could plant what a later root host run
  executes. `host_setup` is a security config key (controllers need the danger switch). The node remembers the last
  successful hash per project in its runtime state dir; failures are not remembered (retried by the next host run),
  so a transient apt failure does not need a script change. It runs in a unit built from the run's own spec, so it
  sees exactly what the run will (user, mounts, env) — and nothing more.
- **2026-12-01 — Repo setup.sh as the run user, owner-only root setup as root (task VM-35, decision 66).** The repo
  `.vibemachine/setup.sh` comes back next to the owner's `host_setup` (VM-33) because it runs as the run user — root
  only for root runs. That adds no escalation: a root run already executes repo code an earlier non-root run could
  have written (builds, tests), and a non-root unit has `NoNewPrivileges`. Its state is kept per run user kind, so a
  version a user run ran still runs for the first root run. System steps go into `host_root_setup`, which is stricter
  than the security keys: the danger switch does not open it (it is root on every node the project uses). It runs
  without the run's mounts, secrets and files (owner text that only needs the system, and nothing an agent wrote is in
  reach), once per node and hash across projects (the same apt line in two projects runs once), and every execution
  is audited by the master from the node's `run.step` (an optional field, so older masters just drop it). Named
  `host_root_setup` rather than `host.root_setup` to sit next to the flat `host_setup` key.
- **2026-11-30 — Node mounts and env: lists on the node, checked twice, required sources checked by the node (task
  VM-135).** Mounts and env vars are two node fields with their own add/remove routes rather than catalog keys (they
  are lists of records, and rw needs a per-call confirmation): `destructive` on `POST /nodes/:id/mounts` only when
  `mode: rw`, so a controller's ro mount needs no approval, an rw one does; owners are trusted. The master refuses
  forbidden paths by name; the node repeats the check on the resolved real path (symlinks, its data dir, directories
  holding logins) because only it sees the filesystem. For the same reason a **required** source is checked by the
  node when the run starts (the run fails before workspace/secrets with `placement refused on this node: …`) instead
  of at master placement — the master has no view of node paths, and adding a path report to the heartbeat was not
  worth a protocol change now. Secret refs resolve only to vault secrets scoped to the run's project, so a node env
  var cannot widen a secret's reach. Node env is the lowest env layer so it can never override VibeMachine's own
  variables. Runtimes never chown an owner's rw path (`keepOwner`).

- 2026-11-30 (VM-212): the gate's e2e step is selective. `scripts/e2e-select.mjs` takes the files changed against the
  merge base (`origin/$VIBEM_MERGE_TO`, else `origin/main`, else `main`) plus uncommitted/untracked ones and maps them
  through `e2e/affected.json` (page file or directory → Playwright `--grep` over test titles; the three small specs map
  to themselves). Only master/node/cli/docs changes → no e2e (stated in the summary). Full suite when unsure: shared UI
  (`ui/`, shell, App, styles, lib), a web file without a rule, `packages/shared`, infra (global-setup, playwright config,
  seed, lockfile, package.json, gate/selector), `e2e/screens.spec.ts` edits, no merge base, no diff at all, or a
  selection that lists no test (checked with `playwright --list` before running). `VIBEM_GATE_E2E=all` forces full,
  `0` skips. Trade-off accepted: a master-only change is not UI-checked in the dev run. Where the full suite runs: a
  gate on the merge target itself (`main`, nothing to diff — the gate before a deploy) runs it automatically; test runs
  and merge runs set `VIBEM_GATE_E2E=all` (CLAUDE.md), so nothing stays unchecked for long.

- 2026-12-01 (VM-112/VM-223): side modes. `research` is a run mode beside dev/test/merge (`RUN_MODES`), listed in
  `SIDE_MODES` with `design` to follow; every per-mode config map (`modes`, placement, run_as, runtime, network,
  fallback, guards, mcp, skills, vibem_mcp, prompt_builder) got a `research` key rather than a separate `side_modes`
  tree, so a side run reuses placement, model policy and dispatch unchanged. The scheduler fills side slots after the
  work pass (a side run never takes the node a work run needed) and only for ready tasks of the side's types; side
  runs are outside `cluster.max_parallel_runs` (owner: must not block development). Routing is by task **type**
  (`modes.research.task_types`), not by task `mode`, and only while the side mode is enabled — off restores the old
  behaviour. Test runs still verify research tasks in review (verification is not working them, and the review
  threshold would otherwise count tasks nobody verifies). The path guard runs on the node's `changed_paths` at run end;
  a pushed repo without listed paths is refused too (fail safe). A refused run ends `failed` (its tasks go back with an
  attempt counted), its branch is kept, nothing is merged. Default `enabled: true` (the owner asked for the mode).
  Node protocol: `run.start` accepts every run mode, so nodes must be updated together with the master before research
  runs reach them (an older node rejects the start message).

- 2026-12-01 (VM-116): instances no longer share `vibemachine-run:latest`. A deploy builds the run image from the
  commit it deploys as `vibemachine-run:<instance>-<sha>` and starts the master with `VIBEM_RUN_IMAGE` pointing to it
  (`scripts/lib/run-image.sh`, sourced by an installation's deploy scripts), so image changes reach runs with the build
  that carries them, and a dev deploy never changes prod's runs. The image is labelled
  `org.vibemachine.run-image.inputs=<hash>` — the git trees of what its Dockerfile copies (`images/vibemachine-run`,
  the root workspace files, `packages/shared`, `packages/cli`; uncommitted changes included when deploying a working
  tree) — and an image with the same inputs is retagged instead of rebuilt (also across instances: same inputs, same
  content, separate tags). The label is not `vibem.*` (those mark VibeMachine's managed objects). A rollback restores
  the previous master **and** run image (read from the old container's `VIBEM_RUN_IMAGE`); old tags of the instance
  are pruned, images a running session still uses stay (Docker refuses to remove them). Projects' images follow on
  their own: their cache key includes the base image id. `--no-run-image` keeps the instance's previous run image.

- 2026-12-01 (VM-120): `limits.account_order` names existing accounts only. Default `[]` (the old default named the
  placeholders `claude-main`/`codex-main`). The first account of an empty pool joins the global order; later accounts
  do not (owner: they follow by priority and name until ordered). Deleting an account removes its name from the global
  order and every project's; an order it empties stays empty and a low-urgency `health` item says so (no `info` inbox
  type exists; `health` gives one item per episode via its dedup key and is resolved when an account enters the order
  again). A patch that **adds** an unknown name is refused with 400 `validation_failed` (`reason: unknown_reference`)
  — an existing error code rather than a new one. Names the layer already held are let through, so removing one of
  several stale names in Settings still saves; history reverts write stored versions as they were (restores are not
  patches), and the start sweep drops unknown names from every stored order with a `config.cleaned` event. The check
  is generic (`config/refs.ts`: a reference = config path + entity kind + the names that exist) for VM-124.

- 2026-12-01 (VM-124 part 1, VM-233): one registry of settings that name entities (`CONFIG_REFS` in shared, beside
  `SETTINGS_META`), kinds account, secret, MCP server, skill. Unknown **secrets warn** instead of being refused: the
  CLI flow `vibem config set …_secret NAME` then `vibem secret set NAME` is legitimate, and the inline-secret flow
  already creates the secret in the same patch. Unknown accounts, MCP servers and skills are refused. "Exists" is
  lenient on scope (an entity of that name anywhere) so no valid project setup is refused; `GET /config/check` reports
  per layer. Providers and models are left out: providers are an enum the schema already enforces, and a model id is
  the provider's to accept or refuse at run time (the model list changes without VibeMachine knowing). Built-in MCP
  servers and skills in the defaults are fine (they are seeded on every install); a test keeps the defaults to those.

- 2026-12-01 (VM-146 part 1, VM-236): run access in Gitea regular mode (no admin token, no per-run tokens) goes
  through a **read-only git proxy on the master** (`git/read-proxy.ts`, `/git-proxy/<repo>.git`), not per-repo deploy
  keys. Runs never push from their container (task 238; the node pushes with its own credentials since VM-178), so
  the container needs fetch only: upload-pack is forwarded to the provider's clone URL with the regular token, which
  never enters a container; receive-pack is refused. A run gets a random read token (kept as a SHA-256 hash in memory,
  limited to its project's repos, revoked at run end; a master restart ends them, as runs re-dispatch with new ones).
  Deploy keys were not chosen: they need SSH from the run and per-repo key management through the owner's token, and
  a key mistakenly whitelisted for protected branches would grant push. Wiring into dispatch: VM-237; the Gitea MCP
  in regular mode and gitea-it end to end: VM-238.

- 2026-12-01 (VM-154): **push on demand** (owner decision 2026-11-30: no push token in the container; task 238 stays).
  A run asks its node to push its own run branch now (`POST /runs/:id/push`, `vibem run push`, MCP `push_run`, node
  protocol 28 `run.push`); the node uses the credentials it already holds for post-run git. Choices: (1) the session
  repos are the run's and untrusted, and task 220 checks them only after the container is gone, because a live run
  could swap its `.git` (config includes, symlinks, alternates) between the check and git's read — so the node
  **freezes the run container** (the cgroup freezer of run control, task 184) only while it checks and imports the
  branch into the node-owned mirror, thaws it, and pushes from the mirror; a slow remote never keeps the run frozen.
  A run the owner paused stays paused. Host runs have no freezer yet, so they get a clear refusal instead of an unsafe
  push (post-run git still pushes them). (2) Never force: a rewritten branch is refused by the remote and reported as
  that repo's error. (3) Rate limit on the master, once per 60 s per run, in memory (a master restart forgets it); a
  request the node answered counts even with per-repo errors, one it refused does not. A tip already pushed on demand
  answers `up_to_date` without a network push. (4) Merges stay post-run only: pushing early saves work, it does not
  merge it.

- 2026-12-01 (VM-155): **salvage of lost runs** (owner decision 2026-11-30: work of a run whose node died or restarted
  is not lost; replaces "uncommitted work of a lost run is not kept"). Choices: (1) the node keeps a bookkeeping file
  per live run (repos + prepared checkout, no secrets) beside the workspace terminals' (task 498), so the next start
  knows which leftover dirs are runs and how to commit and push them; it is dropped when the run's execution ends, so
  an interactive session that went idle and a run that ended normally behave as before. (2) The WIP commit runs in a
  network-less run-image container like the terminal salvage (decision 66: the session repo is the run's, its git
  config and hooks never run on the node). (3) Credentials: the run's own tokens were revoked when it was lost, so the
  master issues fresh read + push tokens under a salvage name, only for a run `lost` on the asking node and at most 7
  days old, through the existing `secrets.request` (no new request type) — and delivers git credentials only, never the
  run token, vault secrets or the account credential. (4) The session dir goes only after every push worked; a failed
  push keeps it for the next start (disk GC bounds it), while a master refusal (not lost, too old) removes it as
  before — there is nobody to push it for. (5) The salvaged branch is not merged automatically (the run never
  finished); the run's tasks were already released to `ready` by the lost run (VM-128), the salvage puts a note naming
  the branch on top of their handoff and raises one `node` inbox item (scripted). (6) `run.salvaged` shares protocol 28
  with `run.push` (VM-154, same release). Not covered: a run the master marks lost while its node stays alive and keeps
  the session (a network partition): the node still runs it and post-run git pushes it when it ends.
- **2026-12-01 — Pause stops work, not the owner's conversations (task VM-160).** A paused project refused every run
  start, so the owner could not talk to its controller (a new or refreshed session) or open a chat. Pause now refuses
  only work runs (dev/test/merge/research, manual or scheduled; 409 as before); interactive controller and chat
  sessions start in a paused project. Archived, done and trashed projects still refuse every start.
- **2026-12-01 — A test run verifies a UI task only with a screenshot, or says why not (task VM-161).** A test run
  verified UI tasks on unit/e2e results only and attached no screenshots, although the prompt asks for a browser
  pass. `verify` by a test run now needs a `screenshot` artifact of that run linked to the task (409
  `browser_check_missing`), or `no_browser` with a reason that goes into the task history and the run summary's
  "UI checks" line. A UI task is one with a label ui/web/frontend/e2e, or one named by a dev commit whose
  conventional-commit scope is one of these. The master keeps no file list per commit, and computing the merged diff
  at verify time would need a node and a checkout, so the commit scope stands in for "the diff touches
  packages/web". Projects with `browser_checks: never` and owner/controller verifications are not gated.
- **2026-12-01 — Registry setting and its test (task VM-206).** Config key `registry {kind none|gitea|external,
  provider, url, namespace, username, secret}`, global with project override (SPEC §17.40). For `gitea` everything
  unset falls back to the git provider: its host, its owner as namespace and username, and its token. A Gitea admin
  token can read and write packages, so a fresh setup works with just `kind: gitea`; a scoped packages token can
  replace it via `registry.secret`. The username is a plain setting next to the secret (GHCR, Docker Hub and Harbor
  need one); open question 3 of the VM-248 design asks the owner whether it should move into the vault. The test
  runs on a node (protocol 29, `registry.test`), because nodes are what push and pull. The node uses `docker` with a
  throwaway `--config` dir and `--password-stdin`, so nothing is stored or visible in `ps`. The password travels only
  over TLS/loopback, like session secrets. The test pushes one fixed tag (`vibem-registry-test:latest`) and leaves it
  in the registry: deleting a package needs the registry's own API, and VM-209 brings the Gitea packages API. A
  pasted token is stored as `REGISTRY_TOKEN`, not as a bare `SECRET`.
- **2026-12-01 — Joining machines pull the node image from the registry with a read-only token (task VM-268).** *(Superseded by 2026-12-11, VM-1581.)* The
  write token (`registry.secret`) never goes to a machine being provisioned. A separate `registry.pull_secret` holds
  a read-only token; without one the pull is anonymous (public packages). The script fetches the location and login
  at run time from `GET /bootstrap/node-registry/<arch>`, authenticated by the join token it already holds, so
  nothing is baked into the script that the audit and the probe keep. The answer is four plain text lines rather than
  JSON: the script runs under plain `sh` on fresh machines that may lack `jq`/`python3`. Image names are per
  architecture (`vibemachine:<version>-<arch>`); a multi-arch manifest tag may come with VM-269 but is not needed to
  select by architecture.
- **2026-12-01 — Machines never build the node image themselves; the build-on-target path is removed (task VM-181).** *(Registry and node-build parts superseded by 2026-12-11, VM-1581.)*
  Owner decision 2026-11-30 after the Steam Deck check: Debian's Docker 26.1 / buildx 0.13 could not load the
  source tarball from stdin ("no http response from session"), the GitHub fallbacks had neither the commit nor the
  tag, and a 10–30 min build on a machine being provisioned is fragile anyway. The entry of 2026-11-30 above is
  superseded: the node-service script tries the registry (VM-268), the master's own image (same architecture) and a
  plain pull, then stops with a hint naming how to get the architecture's image into the registry (Build on a node
  of it, VM-277/278/279, or a hand push). `GET /bootstrap/node-source.tar.gz` and `VIBEM_NODE_SOURCE_REPO` are gone;
  the master image keeps its build context because joined nodes build from it over their own token
  (`GET /nodes/source.tar.gz`, VM-277) and extract it to a directory first. The provisioning agent is told not to
  build an image itself but to fail the step and tell the owner, who retries it once the image is there.
- **2026-12-01 — Pause points in the UI live in the drawers and under the project header (task VM-175).** The task
  and milestone pages have no item menus, so *Pause after this* sits in their drawers next to the other actions, and
  the pending points are chips under the scheduler line of the project header — visible from every tab, which is
  where the owner looks for "why is nothing running". "Paused by" is derived, not stored: the latest fired point while
  the project's "Paused: …" question is open (a manual pause after a resume names none). Project controllers get the
  three pause point tools by name rather than the whole `projects` group, which would also hand them archive/promote.
- **2026-12-01 — Run requests are inbox items first, then a controller message (task VM-244).** A request a run files
  for the project controller is stored as a `question` item before anything else, so it survives a controller that
  is idle, refreshed or cannot start, shows in the owner's inbox and satisfies the post-run "Needs you" check
  (VM-245). Sending it into the controller's session (start or resume) rather than waiting for the controller to poll
  the inbox keeps the reaction immediate; the controller answers the item (Done / Declined) or leaves it for the
  owner. This costs a controller turn per request, accepted because requests are rare and replace the owner reading
  run summaries. Run tokens get one route for their own run only; there is no new inbox type, so filters, push and
  the UI treat requests like other questions.
- **2026-12-01 — A lost provider conversation continues in a fresh session, once (task VM-252).** Owner request: a
  message must not be lost because the provider no longer has the session it resumes. The adapters recognise the
  CLIs' own "not found" answers (recorded from Claude Code 2.1.333 and codex-cli 0.172) instead of guessing from exit
  codes, so other failures keep failing as before. The master, not the node, starts the fresh session: it owns the
  message, the attachments, the controller's refresh summary and the session record, and the fresh start goes through
  the normal placement. Only resumes that never started a turn qualify (the first text or tool call clears it), and
  the fresh session is a start, not a resume, so it cannot loop. Chats have no refresh summary; the fresh chat is told
  that the previous one was lost rather than silently losing context. The node-side root cause (idle sessions' dirs
  reaped on restart) is VM-288.
- **2026-12-01 — Danger switch `allow_all`: the owner may open `parallel.*` to controllers for a while (task VM-264,
  part A VM-289).** Owner decision 2026-12-01 extends decisions 51 and 57: a third switch, `controllers.allow_all`, on
  only with the owner password and auto-reverting like the others, lets controllers change every owner-only config key
  — `parallel.*` and the security keys. Decision 57 otherwise stands: with the switch off only the owner sets
  `parallel.*`. Never, even with it on: the switches themselves (`controllers.*`, no self-extension) and
  `host_root_setup` (decision 66: it runs as root on the nodes; recorded as an assumption for the owner to confirm).
  Runs never get it. Every config change a switch allowed names it in the audit (`(controller under allow_all)`,
  `data.under_switch`), so the Activity shows what the controller did with it. Owner-only API routes and actions under
  the switch follow in VM-290.
- **2026-12-01 — Owner checks carry their build (task VM-276).** Owner request: never ask the controller to push
  before an owner check. The master, not the agent, pushes at `wait-owner` time because it knows the run is running
  and owns push on demand; the response waits for that one push so the item is complete when the owner sees it (a
  rate-limited push is retried once). The commands use a detached worktree from `FETCH_HEAD` in the owner's existing
  clone, so no URL or credential is printed and the owner's checkout is never switched. The section is plain markdown
  in the item context (one heading, replaced in place), so CLI, notifications and the UI show the same text; the UI
  only adds a Copy button.
- **2026-12-01 — The node image ships the docker CLI and buildx as pinned static binaries (task VM-291).** The node
  runs `docker` for registry tests, node image builds (BuildKit) and project images, and the image had none. Static
  binaries (Apache-2.0) from download.docker.com and the buildx releases, pinned by sha256 per architecture, add about
  100 MB but keep one code path (the CLI the unit tests fake) instead of a second Engine-API implementation; Debian's
  `docker.io` would bring the daemon too. A plain-HTTP registry is the daemon's decision (`insecure-registries`), so
  VibeMachine only names it: verdict `insecure_registry`, a note under an `http://` URL in Settings › Registry and a
  hint in the join script. After the owner check (the daemon answered an `http://` URL with an x509 error, not "HTTP
  response to HTTPS client") the scheme decides: for an `http://` URL any TLS/x509 failure is `insecure_registry`
  (decided on the master, which knows the URL; the node protocol is unchanged) and the join script gets the scheme as
  a fifth line of `/bootstrap/node-registry/<arch>` (older scripts read four).
- **2026-12-01 — Environments run on node deploy targets; the node advertises them in its hello (task VM-231).**
  Placement by target needs the master to know which node declares which target, but the targets file is the owner's
  on the node and must stay there (VM-230: no master can widen a target). So the node only *names* its targets in the
  hello (`capabilities.deploy_targets`, protocol 31) and re-reads the file for every deployment, refusing a target it
  no longer declares; the master stores nothing (an offline or older node simply has none). The deploy container
  needs the docker CLI and compose, which the run image does not ship: instead of a bigger run image it gets the
  project's run tools like a workspace terminal (Nix profiles), so `docker-client` in the project's packages provides
  both, pinned like every other Nix package. `vibem env set` now keeps deploy fields that are not given (before, a new
  `--command` dropped timeout and memory), so `--target` can change alone.
- **2026-12-01 — Registry credentials stay on the node; deploy containers get only the image prefix (task VM-208).**
  Images go through the registry as `<registry>/<namespace>/<project>-<image>:<tag>`. The write token travels to a
  node only inside a deployment's session env as the node-only `VIBEM_REGISTRY_AUTH` (protocol 31 nodes strip it
  before any container starts; older nodes do not get it), never in `script.run`/`run.start` or a container: the
  node logs in itself (throwaway Docker config) for project run images, and the deploy-target Docker socket adds
  `X-Registry-Auth` to pushes and pulls of the project's prefix and refuses pushes anywhere else. A `docker login`
  inside the deploy container was rejected: the token would sit in a file a deploy script can read and push anywhere.
  The project run image cache key keeps the base image id, so nodes share images only when their base image is the
  same (pulled from the registry, pinned to the master version); `ProjectImages` was wired into run start later
  (VM-302, entry below).
- **2026-12-01 — Transcript retention deletes, it does not compress (task VM-7).** SPEC §15 said "keep N per mode per
  project + runs linked to open tasks; compress older". Every finished transcript is already gzip-compressed when its
  run ends (task 39), so "compress older" alone would change nothing; retention therefore deletes the transcripts past
  the newest N (config `transcripts.keep_per_mode`, default 100, null = keep all) and only compresses finished ones a
  master restart left plain. Live runs (idle controllers/chats included) never count and are always kept. The run row
  stays with `transcript_ref` null. "Provider session files created by the platform" are the CLI conversations in the
  node's account dirs (`accounts/<id>/<provider>/`), deleted by the node through a new message `sessions.prune`
  (protocol 31) rather than by a node-side age sweep, because only the master knows which runs retention removed and
  that none of them will be resumed. `session_ref` is cleared once the node confirmed, so a node that was offline is
  asked again without a pending table. The `gc` job, until now on demand only, is queued daily so retention (and the
  artifact and history retention) actually runs.

- **2026-12-01 — Full machine access as built (decision 67, task VM-36).** The project key `full_access` is owner-only
  like `host_root_setup` (not even `controllers.allow_all` opens it) and so is the node setting
  `runtime.allow_full_access` (the only node setting a global controller may not change). Full access keeps the
  configured runtime: host runs keep `run_as` and get passwordless sudo through a sudoers drop-in per systemd unit
  (`vibem-full-<unit>`, visudo-checked) that lives exactly as long as the unit — so "turning the mode off removes the
  drop-in" holds as soon as the runs started under the mode have ended (running ones are not killed); Docker runs are
  container root with Docker's default capabilities. The mode is stamped on the run at creation (`runs.full_access`)
  and the dispatch refuses a node that no longer allows it rather than downgrading. Network `full` and an empty
  `prompt_builder.<mode>.forbid` are applied on top of the config for these runs only (the settings pages keep showing
  the configured values). Controller and chat sessions of the project get the mode too ("every run").

- **2026-12-01 — Test sessions beside dev, opt-in (task VM-183, owner request 2026-11-30).** New owner-only key
  `parallel.concurrent_test` (default false = test sessions stay exclusive, SPEC §17.35). With it on, dev runs keep
  starting while a test session runs and a due test starts beside dev runs, one test session per project. "Verifies
  `merge_to` as of its start" is implemented without new storage: a review task is in a concurrent test session's scope
  when its task history shows it entered review before the session was created and no run holding it was still active
  or ended after that; the scheduler does not start such a session while the project's post-run merge queue is busy,
  so every run that ended before it is merged. Tasks outside the scope just stay in `review` for the next session. A
  chosen merge keeps today's serialization (alone without lanes; on the main stream beside lanes, never beside a test
  session). Like `parallel.max_lanes` the key is opened to controllers only by `controllers.allow_all` (VM-264, decided
  after the task was filed), not by `allow_security_changes`.
- **2026-12-01 — The dev instance deploys from a job with classic builds and tag-scoped images (task VM-232).**
  Forwarding BuildKit through the deploy proxy would mean proxying its gRPC session API, where build options such as
  the host network cannot be checked without parsing protobuf; instead deploy containers keep the classic builder and
  build from generated classic copies of the Dockerfiles (`scripts/lib/classic-dockerfile.sh`). The BuildKit files
  stay the source (hand deploys keep their pnpm cache mount); the copy drops only what is a speed-up (cache mounts) or
  has an exact equivalent (`COPY --chmod` → `RUN chmod`) and fails on anything else rather than build something
  different. Images were "shared" in VM-230: any deploy could tag or build onto any name, so a dev deploy could
  overwrite `vibemachine:prod-<sha>`, the image prod rolls back to. Builds, tags and removals now stay within the
  target's `image_repos`, which takes `repo:prefix*` (dev: `vibemachine:deploy-*`, `vibemachine-run:dev-*`). The proxy
  still protects against mistakes, not against the deployed build: dev's master gets the host Docker socket by design,
  so the trust boundary for dev deploys stays the owner's target file plus the deploy gate (`--gate approval`).
- **2026-12-01 — A deploy source is per project, resolved by the node (task VM-255).** Projects have several repos
  (VibeMachine: the code repo and the internal one), but tags and release branches usually live in one of them. A
  branch or tag source therefore applies to every repo that has it and leaves the others at their merge branch (said
  at the top of the job output); only when no repo has it does the deployment fail. Commits are pinned per repo, and
  a previous deployment is re-deployed by its recorded commits, so rollback and promotion (VM-256, phase 3) build on
  the same path. The node resolves refs because it already holds the mirrors and the credentials; the master checks
  only what it knows (repo names, the referenced deployment). `script.run.checkout` raised the protocol to 32 and a
  deployment with a source refuses older nodes: they would ignore the field and deploy the heads.
- **2026-12-01 — Rollback re-deploys a succeeded deployment with the environment version it ran with (task VM-256).**
  "Roll back" has to mean the code *and* how it was deployed (a changed deploy command or health check is often the
  very thing being undone), so environments joined the entity history and deployments record their version when the
  job starts (after a possible approval wait, i.e. what really ran). A rollback is a normal new deployment
  (`source {deployment}`, `rollback_of`), so the gate, one-at-a-time and the history apply unchanged; the
  environment itself is not reverted (that stays the history revert, which never restores the name because a rename
  moves automations along). The default target is the succeeded deployment before the newest succeeded one (taken as
  what runs now); after a failed deploy that left the old build running, `--to` names the last good one.
- **2026-12-01 — "Redeploy dev after every session" is an environment deploy on `run.integrated` (task VM-27).**
  The template from task 159 was a script rule on `run.ended`; by now the dev deploy needs a node deploy target
  (VM-231/232), which only environments give (with their gate and history), and `run.ended` fires before the run's
  branches are merged, so the deploy would build the old merge branch. A new event `run.integrated` (once per run or
  terminal, after its merges, only when something landed) is the trigger; per-repo `run.merged` would deploy a
  two-repo run twice and the second would hit "deployment active". No mode filter: whatever lands in the merge branch
  is what the dev instance should run.
- **2026-12-01 — Environment secrets are a scope on vault secrets; gated environments get only their own (task
  VM-259).** Owner answer 2026-12-01: staging/prod must not receive every project secret. Instead of a second store,
  a secret carries `environment_ids` next to `project_ids` (ids, so an environment rename needs nothing and a secret
  rename keeps the scope); an environment-scoped secret is left out of everything a project's runs can reach (the run
  env and node env vars), so a run cannot read prod credentials even when the same secret also names the project.
  Variables are plain environment data (versioned with it, part of a rollback); anything secret belongs in the vault.

- **2026-12-02 — Parallel test sessions split the review queue (task VM-333, owner request 2026-12-01).** New
  owner-only key `parallel.max_test_sessions` (1–8, default 1 = unchanged; controllers only under
  `controllers.allow_all`, like `parallel.*`). A session beyond the first starts only while at least 2 unclaimed review
  tasks wait per session (target `min(max, ⌊unclaimed/2⌋)` including the running ones), so no test run starts empty;
  extra sessions never start beside a merge run or while a merge is in flight, and without `concurrent_test` never
  beside dev. The split needs no new storage: a test run's `vibem next` claims its task by adding it to the run's
  `task_ids` inside the same transaction as the choice (SQLite serializes writers), other active test runs skip it,
  their run context leaves it out and their task actions on it get 409 `claimed_by_test_session`. A claim lasts while
  the run is active; a task left in `review` returns to the pool when it ends. With the setting at 1 `vibem next`
  claims nothing (behaviour unchanged). Extra sessions of a project take their slots in the project's turn of the pass,
  like lane runs.

- **2026-12-02 — Read-proxy wiring for regular-mode runs (task VM-237).** The dispatcher issues the proxy read token only
  for runs (not scripts or terminals) whose provider repos got node-only credentials, for the repos in those
  credentials (proxy name = last path segment of the remote). The session env carries the token as
  `VIBEM_GIT_USER`/`VIBEM_GIT_TOKEN` **without** `VIBEM_GIT_ORIGIN`, so nodes (also older ones, which ignore the new
  `VIBEM_GIT_PROXY`) never use it for their own git — no node protocol bump. The node builds the proxy URL from its
  run master URL (the one runs already use for the API), so it works behind the CA-pinned plain-http port too. The
  proxy resolves names and the provider credential per run project (`cloneUrl/authorization` get the grant's run).
  The Gitea regular-mode degraded note now says runs fetch through the proxy and only the Gitea MCP server is missing
  (VM-238), instead of dropping the line, so Settings › Git still names what regular mode lacks.

- **2026-12-02 — The background-job hold follows the job's state and is capped (task VM-338).** Test runs hung up to
  60 min after their final result because VM-213 held stdin for any `run_in_background` call of the turn, even one
  that had long finished. The node now keeps the pending jobs from the adapter's `background_task` events and holds
  only while one is still running, at most `runs.background_hold_minutes` (new key, default 10, 0 = never) after a
  result; a run that called `vibem summary` never holds. Controller and chat sessions are interactive and never used
  this hold (their idle timer applies), so the cap covers every session that does. The "finished summary" text of a
  result is not guessed from prose (adapters never guess from the agent's own text); `vibem summary` is the signal.
  When the last job completes during a hold, stdin stays open for the 30 s quiet time so the CLI's notification turn
  (where an agent that waited for its gate continues) is not cut off.

- **2026-12-02 — Gitea MCP server in regular mode: unavailable, not proxied (task VM-238).** A regular-mode run has no
  Gitea API token of its own (the read proxy's token only fetches git), and the regular token is the user's whole
  identity, so an API proxy limited to the run's repos would have to allow-list Gitea's REST surface path by path
  (search, user, org and notification endpoints would otherwise expose the user's other repos) and track gitea-mcp's
  calls across versions — a lot of security surface for a convenience: VibeMachine's own tasks/inbox replace issues and
  PRs, and runs read code through the git proxy. So the dispatcher drops every MCP server that needs
  `${VIBEM_GITEA_URL}` from a run without one (regular mode, or token issuance failed): no install on the node, no
  config for the provider CLI, an `info` line in the run log's dispatch step. With an admin token nothing changes. If
  the owner wants it later, an API proxy is a new task. `scripts/gitea-it.sh` now covers a non-admin user end to end:
  the run clones its repo through the proxy with the node's session git config, a push through the proxy and another
  repo of the same user are refused, and the token is dead after the run ends.
- **2026-12-02 — `allow_all` part B: owner-only routes and actions, with a never-list (task VM-290).** Implements the
  owner's 2026-12-01 request (VM-264): while `controllers.allow_all` is on for a controller, owner-only API routes and
  owner-only actions answer it as they would the owner. Decisions made: (1) a project controller stays confined to its
  project — owner-only routes only for calls targeting it, so a project-level switch cannot reach global objects (nodes,
  known hosts, global schedules); the global controller gets everything not on the never-list. (2) The never-list is
  by route tag where a whole area is credentials or the owner's own surface (auth, tokens, secrets, accounts,
  terminals, browsers, push, preferences) plus single operations: the danger switches, wiping node accounts,
  provisioning and join tokens (root on new machines — not partly opened), and the owner's conversation with sessions
  (take over/release, controller/chat messages, run input): a controller must not speak as the owner. Node
  full-access settings stay owner-only like `host_root_setup` (decision 67). (3) Destructive calls keep the owner
  confirmation unless `allow_approvals` is on too — the owner opts into both. (4) Opened inline checks keep the
  controller as the actor (history, events, `provider_access` decided by a separate `trusted` flag), and every call
  the switch allowed is audited as `controller.allow_all` with the operation. (5) Under the switch the vibem MCP tool
  list of a controller includes the opened tools, so they are callable by name. Routes outside the registry
  (WebSockets, git proxy, `/metrics`) are not opened.
- **2026-12-01 (owner), implemented 2026-12-02 — VibeMachine has its own built-in container registry (task VM-292).**
  Owner decision 2026-12-01, replacing the part of the 2026-11-29 decision (VM-118) that made Gitea's Packages the
  built-in registry: the master serves an OCI registry itself, in process like the builtin git provider serves git
  (still no extra container), and it is the default kind `builtin`; the owner can connect their own instead (`gitea`,
  `external`) or opt out (`none`). Rejected: the bundled Gitea as the registry (an optional compose profile, plain
  HTTP, absent on a default install). Why: an installation with the builtin git provider had nowhere to put the amd64
  node image, and a plain-HTTP Gitea needs `insecure-registries` plus a Docker restart on every machine that joins.
  Implementation choices: the registry is served on the master's existing port over the one-port internal TLS, so a
  machine only needs the CA in `/etc/docker/certs.d/<host:port>/ca.crt` (the join script copies the CA it already
  pinned); Basic auth only (Docker and BuildKit accept it; no token server) with owner, node and join API tokens plus
  master-signed, scoped, expiring registry tokens (`vmreg_…`) for everything the master hands out — no vault secret,
  so the default works with zero configuration; blobs content-addressed under `<data dir>/registry` with
  per-repository links (a pull credential for one repository cannot read another's layers by digest); garbage
  collection after the registry cleanup job. Switching kinds does not migrate images.
- **2026-12-02 — amd64 node test under QEMU on the arm64 host (task VM-198, owner decision 2026-11-30).** QEMU user
  emulation of amd64 is allowed for **tests** of amd64 nodes only (`CLAUDE.md` rule 4 exception); production, run and
  node images stay natively built per architecture. The scenario lives in `scripts/cluster-it.sh`
  (`VIBEM_IT_FOREIGN_ARCH=amd64`) and, like the cluster test, runs only for node work, never in the default gate. No
  image is built (the VM-181 "build from master sources" path was dropped 2026-12-01; real amd64 nodes pull theirs
  from the registry, VM-207/VM-269): the node role is pure JS, so the amd64 node is a plain amd64
  `node:22-bookworm-slim` container with `vibemachine:dev`'s `/app/master` and this tree's overlay `docker cp`'d in
  before it starts — inside runs the proxy forces the classic builder, which cannot do multi-step foreign-platform
  builds, and refuses `docker commit`/`rmi`. Emulation is probed through Docker, not `/proc/sys/fs/binfmt_misc`
  (empty in run containers); the owner registers binfmt once on the host (`qemu-user-binfmt`), runs never do. The owner's
  check on the Pi 5 (2026-12-02) showed Node.js cannot run under qemu-user amd64 on its default 16 KiB-page kernel
  (V8's 4 KiB `mprotect` fails in `OS::SetPermissions`; `--jitless` too slow to finish): an emulated scenario on a
  kernel whose page size is not 4096 is skipped with that reason (`VIBEM_IT_FOREIGN_FORCE=1` overrides), and amd64
  checks belong on a real amd64 node or a Pi booted with its 4 KiB-page kernel. Found on
  the way: nodes report Node's `os.arch()` (`x64` on amd64), so amd64 nodes were stored as `x64` and a provisioning
  smoke test compared `x64` with the probe's `amd64`; the master now normalizes the join/hello arch to `amd64`/`arm64`
  (`normalArch`), and a node that joined earlier is corrected at its next hello.

- **2026-12-02 — Device tasks wait for their device; the scheduler starts them on hotplug (task VM-2).** Devices reach a
  run only through the tasks it was started for (dispatch passes them into the container at start, task 519), so a
  run never takes a device task later: `tasks/next` for a run skips device tasks it does not own, and for everyone else
  (mode choice, scheduler, the owner's `vibem next`) a device task is work only while a `ready` node can give it every
  device (shared check `pickDevices` in `nodes/devices.ts`, the same rule dispatch applies). When a stream's next dev
  task requires devices the scheduler starts the run for that task, and placement (new device filter after the taints)
  puts it on the node with the device. `device.connected`/`device.updated` trigger a scheduler pass, so plugging the
  device in (or the owner exposing it) starts the waiting task. Task priority is kept: a device task jumps no queue, it
  only stops blocking or being lost to a run that could not use it. Projects request devices through their tasks
  (`requirements.devices`); no project-wide device key was added (assumption, nothing in the spec asks for one). A
  narrow race remains: a lock is taken at dispatch, so two starts placed in the same instant may both pass placement;
  the second then fails at dispatch with `device_locked` as before.

- **2026-12-02 — Node updates run through a one-time probe on the owner's approval (task VM-196).** The owner's
  2026-11-30 addition to VM-37 ("the global controller can apply what is needed, only after the owner approved that
  concrete plan; no standing root") is built on what exists: the confirmation flow of destructive routes (the card
  shows the request body — reason, downtime, exact commands) and the provisioning probe (root, session-bound
  commands, audited). `POST /nodes/:id/update` runs the approved steps in a probe session and then always removes the
  probe (uninstall script + record deleted, so its secret is dead even when the uninstall could not run, e.g. after a
  reboot step). Trade-off, as the task foresaw: there is no root path without the owner — each update needs the owner
  to run the bootstrap line on the machine (Nodes → Add machine), besides approving the plan. That is the price of
  having no standing root component; adding one stays the owner's call. Cordon/drain (VM-5) is not built yet, so the
  route cordons the node itself only for the call (status restored in a `finally`, never left cordoned by a refused
  or failed call) and waits a bounded `drain_wait_s` for active runs instead of a separate drain state. The node
  reports its new state at its next own check (≤ 6 h); the call's answer carries the re-read `updates_after` at once.
  Steps and outputs are node activity events (not appended to the `node-recipe-<node>` runbook: a recipe is the setup
  to re-apply, not a log).

- **2026-12-02 — Placement knows node mount sources (task VM-226, owner request 2026-12-01).** Mounts are configured
  per node, so the master asks each node about its own sources (`mounts.watch`) and the node answers in its heartbeat
  (`mount_sources`) with the same rules it applies at run start — no new node API, no file contents, an additive message
  (protocol 32 nodes; older ones simply report nothing and are never refused on it). A required mount reported missing
  refuses only that node; a run of its scope then goes to a node without that mount, which is what "skip the node
  instead of failing the run" means for per-node configuration. The owner-facing signal reuses the scheduler's
  "Runs cannot start" health item (owner-fixable reasons, VM-117) with a mount-specific fix line instead of a second
  item kind; it resolves when a run starts after the node reports the path. A start-time refusal (race) counts no task
  attempt: the release step skips attempts for `placement refused on this node: …` reasons.

- **2026-12-02 — Controllers edit tasks freely (task VM-344, owner request 2026-12-02).** Extends task 19's rule
  "owner/controller `done` from any open status": the owner and controllers set any status through `PATCH /tasks/:id`
  (`status` + a required `reason` of ≥ 10 characters), and every field incl. `source` (controllers may write `owner`
  for relayed owner requests; runs still cannot, they keep their own source) and `attempts`; they remove and replace
  task artifacts of their project (`DELETE /artifacts/:id`, project-confined like every controller call). Choices:
  the status set is one PATCH rather than a new action, so the MCP `update_task` and `vibem task set --status -m`
  carry it with no new tool; the bookkeeping is the target status's (an inbox item for `blocked`/`verified`, waiters
  of a request released) so a moved task looks like one that got there by the actions. A run holding the task is
  steered off it through the existing steer path (fire and forget after the commit; a steer failure never fails the
  change), never stopped — ending runs properly means steering them (owner feedback 2026-12-02); a run not running
  yet loses the task from its `task_ids` instead. The task text calls task delete "a confirmed destructive call as
  today", but today it is not: the 2026-11-27 decision (task 147) keeps deleting tasks unconfirmed, so it stays as it
  is (assumption recorded on VM-344; flag `deleteTask` destructive if the owner wants a confirmation). Approvals,
  security keys and danger switches stay owner-only unless `controllers.allow_all` (decisions 51/57, VM-264).

- **2026-12-02 — Global controller standing rights (task VM-346, owner request 2026-12-02).** Extends decisions 51,
  60 and 61: the global controller manages nodes and server settings like the owner, without a danger switch. Built as
  route scopes (`global_controller` added to the owner-only routes it needs) plus field guards where a route mixes
  metadata with credentials (account `secret`/`credential`; git provider `url`/`token_secret`; automation `deploy`
  rules, pasted secret values and `delete_secret`), and a `globalController` config writer that passes the security
  keys on the global layer only. Where "every key" meets an approval or credential boundary it stays the owner's:
  `gates` and `gate_hooks` (which actions need the owner), the notification destinations and `allow_approvals`
  (channels carry approve buttons and approve links, decision 66; redirecting them would hand approvals away), adding
  a git provider or changing its URL or token (pointing a stored admin token at another host would leak it), deploy
  automations (deploys sit behind the owner's gate), `parallel.*` (decision 57 is not among the extended ones) and
  the strict keys. New destructive routes for controllers: package GC, MCP import and git provider delete. The
  devices' project allow-list (task 521: owner only) is now the global controller's too, as the task lists devices.
  Join and provision tokens need a delivery path that keeps the value out of the controller's transcript: split into
  VM-437. Project controllers and runs are unchanged.

- **2026-12-02 — Automatic retry after an OOM kill (task VM-322, owner request 2026-12-01).** The master, not the
  node, decides and starts the retry: it knows every node's per-run max and the requests its runs hold, and the
  normal start path keeps placement, accounts, lanes and the run log as for any run. The decision is made before the
  killed run's tasks are released, so a retried run costs its task no attempt; a run that is not retried counts as
  before (the crash-loop and OOM items catch a loop). The raised limit is a run option stamped on the run
  (`resources.limit_source: oom_retry`, `oom_retry_of`), never written into the project config; one retry per chain
  is read from that stamp. Choices the task left open: the retry takes the killed run's first open task (runs work on
  one task at a time; others go back to ready and `vibem next` gives them out), skips the node's `max_runs` like a
  manual start (it replaces the killed run's slot), and other nodes are tried by name after the same node. Research
  runs count as work runs here too.

- **2026-12-02 — Search snippet hit delimiters are private-use characters (task VM-359).** `SearchHit.snippet` marked
  hits with `**…**`, the same text as Markdown bold, so a memory body with `**in progress**` showed "in progress" as
  a hit. The FTS snippet now wraps hits in U+E000/U+E001 (`SEARCH_MARK_START`/`SEARCH_MARK_END` in shared); the web
  renders only those as `<mark>` and drops paired Markdown bold markers from the shown text, the CLI prints hits as
  `**hit**` as before. Chosen over stripping Markdown before indexing: no reindex migration, and the index keeps the
  text as written. API.md changed with it.

- **2026-12-02 — Run stats count chat/controller sessions apart (task VM-410).** Usage showed "0 % succeeded" for a
  project whose only ended runs were a stopped chat and controller sessions: `GET /runs/stats` put every ended status
  that was not `succeeded`/`failed` into `other`, and the success rate divided by all of them; `idle` sessions even
  counted as active. `RunGroup` gains `sessions` (ended or idle `chat`/`controller` runs); `succeeded`, `failed` and
  `other` now count unattended runs only (dev, test, merge, research) and `active` only queued/starting/running.
  A failed controller session counts as a session too: interactive runs end by the owner's or controller's hand, so
  they are left out of every success rate rather than judged. The Usage Runs tile says what the rate is taken over
  ("67 % of 6 succeeded"); the Average run tile, whose base is runs with both timestamps (sessions included), says
  "N timed runs" instead of "ended runs".

- **2026-12-02 — Manual node update: route, CLI and the offer channel (task VM-448, owner request 2026-12-02).** The task
  names `vibem node update <node>`; `POST /nodes/:id/update` and `vibem node update --step …` already apply OS update
  plans (VM-196). The image update is `POST /nodes/:id/image-update`, and `vibem node update <node>` runs it unless
  `--reason/--downtime/--step` are given (then the OS plan, as before). The update offer is sent only when the owner
  started an update of that node (never to every refused node; since VM-2320 also for the automatic update of a node
  that follows the master) and rides on the existing `protocol_mismatch` error,
  read by nodes from the raw JSON so later protocol changes cannot break it. Images are built inline in the update
  job (master jobs run one at a time, so waiting on a separate `node.image_build` job would deadlock); the job result
  records them and later updates count them as present. Nodes of protocols before this change have no offer
  handler: the Steam Deck is updated by hand once more.

- **2026-12-02 — Diagnostics read joined nodes through the node, read-only (task VM-136, owner answer 2026-12-02,
  option a).** A machine that became a node has no probe any more (task 511), so `vibem diag inspect --node` reads it
  through the node: one command in a throwaway container of the node's run image with the host's `/` read-only at
  `/host`, non-root, no capabilities, no network (protocol 34 `host.inspect`, audited `node.inspect`, owner and
  global controller only). Root commands and fixes on nodes come through the owner-approved node exec (task VM-347),
  not through this path. Choices the answer left open: the container user is `nobody` plus group `adm` (gid 4) so the
  journal and `/var/log` are readable on Debian-family hosts; the run image gains `systemd` (for `journalctl` only,
  ~15 MB); `via: auto` prefers a connected probe (root) and falls back to the node; the inspection guard (reading
  commands only) applies to both ways.

- **2026-12-02 — Cordon reasons; the master lifts only its own protocol cordon (task VM-450, owner report
  2026-12-02).** A node cordoned for a protocol mismatch stayed cordoned after its update. Nodes now store
  `cordon_reason` (`protocol_mismatch | owner | drain | auto_update | update_plan`): a compatible hello lifts only
  `protocol_mismatch`, updates lift only their own, the owner's cordon stays until `POST /nodes/:id/uncordon`
  (owner and global controller; `vibem node uncordon`, Uncordon button) — which lifts any. Choices left open: existing
  cordons are migrated to `protocol_mismatch` (before this the master only cordoned for mismatches and updates, and
  updates lift their own), so the cordoned Steam Deck comes back by itself on its next compatible hello; `POST
  /nodes/:id/cordon` ships too (an owner cordon is needed to test that it survives); drain stays with VM-5.

- **2026-12-02 — The manual node update cordons with its own reason `image_update` (merge task VM-476).** VM-448's
  `POST /nodes/:id/image-update` and VM-450's cordon reasons landed in parallel: the update cordoned without a reason
  and set any cordoned node back to `ready` afterwards, which would lift an owner's cordon. It now cordons with
  `cordon_reason: image_update` and lifts only that one and, after a successful update, `protocol_mismatch` (the node
  is back on a compatible build); an owner's or a drain's cordon stays. Node problems show it as "Cordoned for an
  update".

- **2026-12-02 — Idle sessions' kept state is persisted; it expires after 14 days (task VM-288).** A node restart
  reaped the session dirs of idle interactive sessions (their run state is dropped at idle, the kept entry lived in
  memory only), and with them the CLI's conversation of sessions without a node login (`<provider>-config`), so a
  resume found no conversation. Of the two options in the task, the kept state is now written next to the run states
  (`<runStateDir>/kept/<id>.json`) and reloaded at start (dir kept, session shells work again) rather than moving the
  config dir out of the session dir: the worktree must survive too, and a dir outside the session would need its own
  cleanup. The master's `run.stop` for an idle run cannot reach a node that is down, so a kept state expires 14 days
  after the run went idle (`keptSessionTtlMs`) and its dir is reaped then; a run with run state too (died during a
  resumed turn) is salvaged as before, which also drops its kept state.

- **2026-12-02 — Commands on nodes; root only where the owner allows it, approved per call (task VM-347, owner request
  2026-12-02; supersedes VM-136's open root part).** The owner and the global controller run shell commands on nodes
  (`POST /nodes/:id/exec`, `vibem node exec`, MCP `exec_node`; SPEC §17.41). `as: node` runs as the node's own
  non-root user with no switch; `as: host` is root on the machine. Choices the request left open: a **dedicated**
  owner-only node setting `runtime.allow_host_exec` (default off) rather than reusing `runtime.allow_full_access`,
  which hands a machine to project runs — a different grant; the per-call approval for controllers is the existing
  destructive-route confirmation (destructive when `as: host`), so the exception for `controllers.allow_all` +
  `allow_approvals` (VM-290) applies to it like to every confirmation, not `allow_approvals` alone; owners never
  confirm. A command is a job that starts at once (`JobService.startNow`: outside the master's one job slot, at most
  4 per node) and is never repeated by a master restart (a root command must not re-run on its own); its output is
  the job log (`out| ` / `err| ` lines) and a failing command fails the job with its result kept. Limits: 600 s
  (task), memory 16–4096 MB, default 512 MB — `as: node` via `ulimit -v` (address space; the node's own container
  shares its cgroup), `as: host` via the helper's Docker memory limit. Root on a container node goes through a
  short-lived privileged helper of the node image entering PID 1's namespaces with `nsenter` (the node container
  itself stays unprivileged); a native root node runs root commands itself and drops `as: node` ones to its run user
  (`vibem`, else nobody). The node redacts its own token from the output (the `node` user can read its config) and
  can refuse root regardless of the master with `VIBEM_HOST_EXEC=off`. Project controllers and runs never get the
  route, also not under `allow_all` (never-list).

- **2026-12-02 — Memory suggestion from recorded peaks (task VM-442, part 2 of VM-323).** Resources are project-wide
  config, so the per-mode peaks are shown and one suggestion is made from all measured runs: request = p50 × 1.25,
  limit = p95 × 1.25 (the task named p95 × 1.25 for both; a request at p95 would reserve far more than a typical run
  uses), rounded up to 128 MB, at least 256 MB, from 5 measured runs on, over the newest 50 ended runs by default.
  Apply writes both project overrides; owner decision 2026-12-01 (automatic limits) stays the default until the owner
  applies a suggestion.
- **2026-12-02 — The image's healthcheck follows the role; a node judges its own health from a state file (task
  VM-454).** The node role has no HTTP port, so `vibem-node run` writes `node-health.json` next to its config and
  `vibem-node health` judges it (no port, no master call from the check). Unhealthy: file older than 90 s, Docker not
  answering, protocol refused (`incompatible`), or not connected to the master for more than 5 min — short master
  restarts and the agent's reconnect backoff stay healthy, a lasting outage shows. The self-update swap keeps no
  healthcheck of its own, so an updated container gets the new image's check.

- **2026-12-02 — The node's own log: stored on the master, shipped on hello, live follow as a `logs.open` source (task
  VM-470, part 2 of VM-449).** Choices the task left open: the buffer rides on the **hello** (and heartbeats) rather
  than a message of its own, because a master refuses an incompatible node at the hello and closes the channel — the
  hello's log is stored before that check, so exactly the node the owner needs to understand (protocol mismatch)
  still shows its last lines; extra hello/heartbeat fields are ignored by older masters, so no gating is needed on
  the hello. Lines are kept in a table (not in memory) so a disconnected node's lines survive a master restart; dedupe
  by `(boot, seq)` (a reconnect re-sends the whole buffer). The 24 h window counts from receipt (the node's clock may
  be off). Levels come from the words of a line: the node writes plain sentences, not structured logs. Live follow
  reuses `logs.open` with `source: node` (same tunnel stream, credit window and abort as a container follow, task
  258) behind protocol 36 plus the `node_log` capability; the stream is NDJSON so the master can redact and filter it
  line by line. `vibem node logs -f` on a node that cannot be followed prints the stored lines and why, exit 0
  (reading the log is the point; the reason is on stderr).

- **2026-12-02 — The master applies migrations by hash, not by stamp (task VM-455).** Drizzle's SQLite migrator
  applies only journal entries stamped after the newest applied row, so a migration merged after a newer-stamped one
  (two branches, or dev running a run-branch build first) was skipped silently. The master now runs its own migrator
  over drizzle's journal and `__drizzle_migrations` table (same hash, same rows): every entry whose hash or stamp has
  no row is applied, in journal order, in one transaction; out-of-order ones are logged as a warning. Matching by hash
  *or* stamp keeps a re-stamped entry and a reformatted file from running twice. Rows no entry matches count as
  "a newer version ran" (doctor warn, admin commands refuse), not as applied entries, so a count can no longer hide a
  skipped migration. The gate fails on a journal whose stamps are not strictly increasing; a branch's migration
  stamped before the merge target's newest is only a warning (it can only be fixed at merge time, where the journal
  conflicts anyway and `migrations-check.mjs --fix` re-stamps it).
- **2026-12-02 — Join and provisioning tokens of the global controller go to the owner's inbox (task VM-437, split
  from VM-346).** The global controller creates node join and provisioning tokens by its standing scope (routes
  `[O, CG]`), but the value never reaches it: the answer is a reference (`TokenSentToInbox`), the token and its line
  go to an owner-only inbox item. Choices: the value lives in its own table (`inbox_secrets`), not in the item, so
  every existing path that serialises items (API reads and lists, `inbox.created`/`inbox.resolved` event data,
  Activity, push/ntfy/Telegram notifications, discuss messages to controllers) stays clean by construction; the item
  carries only the flag `has_owner_value` (a `*_secret` key would be masked by the event redactor). The owner reads it
  with a new owner-only `GET /inbox/:id/secret` (on `ALLOW_ALL_NEVER_OPS`), behind a "Show the line" button. Item type
  `node` (not `owner_task`, whose context the inbox parses as an owner checklist), one option Done, auto-resolving at
  the token's expiry; the value is deleted whenever the item closes. Both create operations stay on
  `ALLOW_ALL_NEVER_OPS`: the global controller passes by scope, so the never-list only keeps project controllers out
  under `allow_all`. The node image build line (`createNodeImageBootstrap`) is unchanged and stays owner-only until
  the owner asks for it.
- **2026-12-02 — Update notices are one calm `update` digest, not health items (task VM-486, owner request).** Owner:
  update notices read like problems (red "System health", one item per tool × version × node and per node). New inbox
  type `update` (blue, "Updates"), separate from `health`, so health counts and red stay for real problems. One open
  digest (`dedup_key` `updates`) instead of many items; it is **derived** on every refresh from stored state — the
  newest succeeded `tool_update` job per node (policy `notify` offers) and the nodes' heartbeats (OS updates, reboot,
  agent) — so no new table and nothing lost on restart; a version installed by hand counts until that node's next
  check (in memory, keyed by the check's job id, not by clocks). Refreshes: a finished `tool_update` job, a
  `node.tool_changed` event, a changed node update check, and at start (which also resolves the older
  `tool-update:*`/`node-updates:*` health items, "moved into the Updates digest"). Announced once like a non-blocking
  question (`inbox_question` route); text changes are silent. "Update all" = `POST /updates/apply`, reusing the
  `tool_update` job with `apply` (offered versions install like `auto`, same smoke test and failure items). Successful
  automatic updates: one resolved `update` item per UTC day (`updates-applied:<day>`) plus event `updates.applied` —
  no push. Failures (tool update, node auto-update, format drift, preinstall) and a node cordoned for a protocol
  mismatch stay `health`.
- **2026-12-02 — Research tasks are linked to the asking task; findings go to its handoff; a task gate for side runs
  (task VM-225, part 3 of VM-112).** New task columns `for_task_id` (FK to tasks, set null on delete, same project) and
  `allow_tasks` (bool, default false). Findings flow back by copying the research task's handoff in front of the
  asking task's handoff when the research task goes to review — not as a comment (tasks have no comment thread) and
  not by making the asking task wait (research must never block development; a dev run that needs the answer before
  continuing blocks or picks other work as usual). The gate is enforced by the master, not only the prompt: a side run
  gets 403 for tasks outside its mode's task types unless one of its tasks has `allow_tasks`, and such tasks are forced
  to `backlog` so the owner or a controller reviews them before any run picks them up. A side run cannot grant
  `allow_tasks` (it would let research tasks it files escalate), and `allow_tasks` is run-locked on existing tasks. The
  dev harness gains one line on `--type research --for` (dev token budget 1600 → 1650). *Amended 2026-12-07 (VM-880):
  side runs file any type without `allow_tasks`, as `backlog`; `allow_tasks` now lets them file `ready` follow-ups.*
- **2026-12-02 — Research runs are configured and prompted like the work modes (task VM-262, owner request).** The
  research harness is seeded as the global `research` prompt (with its fingerprint in `HARNESS_PREVIOUS`, so an
  unedited prompt keeps following the built-in text and the mode's `write_paths`/`max_tasks`, and an owner's edit wins)
  instead of being built-in only; an owner-stored `research` prompt from before is kept as an edit. Provider, model
  and effort of research runs needed no new settings — the `modes.*` metadata already covers `modes.research` — so the
  work was making the UI take its mode lists from shared constants: `SCHEDULED_MODES` (prompt builder, task model
  override) and the new `SESSION_MODES` (MCP and skills per mode). Lists that mean "work runs" (automation start
  modes, MCP catalog default modes, lanes, slots) stay `WORK_MODES`, because their backends accept only those. Design
  (VM-217) joins by being added to `SIDE_MODES`.
- **2026-12-02 — The review-queue gate has its own switch (task VM-305, owner request 2026-12-01).** One key,
  `alternation.test_review_threshold`, both chose the next work run (test at the threshold) and stopped running dev
  runs (VM-88); the owner wants dev runs (main stream and lanes) to keep going while the queue is full. New
  `alternation.review_gate` (bool, default true = VM-88 unchanged, so no installation changes behaviour on upgrade);
  false = the threshold only picks the next work run. The gate check and the dev prompt both read it, so a run is never
  told to end by its prompt while the master would still hand it tasks (or the reverse). The switch sits next to the
  threshold in Settings (Basic).
- **2026-12-02 — A lane paused for a merge conflict resumes when the merge run's branch lands, not when the merge task
  is verified (task VM-480, owner request).** Once the merge run's branch is merged into `merge_to`, main already has
  the resolved code; waiting for the test run that verifies the merge task (25+ minutes observed) only idled the lanes.
  The post-run merge calls `onMerged` when every repo of the run reached its merge branch (fast-forward, merge commit
  or up to date; never on a conflict, provider error or a workspace terminal), and lanes paused on a merge task the run
  holds in `task_ids` resume with "<KEY> merged into <base>". The merge task's review/verification is unchanged, and
  "merge task done or cancelled" stays as a fallback for branches merged by hand and cancelled tasks. If the merge task
  is later rejected, the lane does not pause again: main is consistent either way, and the rejected task goes back to
  the merge queue like any other.
- **2026-12-02 — One merge run merges every pending branch (task VM-327, owner request 2026-12-01).** With parallel
  lanes, each conflicting branch got its own merge task and its own merge run (5 in 15 minutes). The merge run now
  claims every `ready` merge task when it is dispatched (started like its first one since VM-195, so `task_ids` and
  routing keep working, and no other merge run can take them), capped by the new `prompt_builder.merge.max_tasks`
  (default 20). Its context lists the batch and the files several branches share, parsed from the merge tasks'
  descriptions, which already list the branch's files; the diff stat itself is a command the run executes in its own
  checkout (the master has no clone to compute it, and provider compare APIs differ). The harness asks for a written
  merge plan (order, strategy) before any merge. Merge tasks filed during the run reach it through `vibem next`; the
  scheduler already starts no second main-stream run while one is active.
- **2026-12-02 — A research run may raise its own task limit once (task VM-445, owner decision 2026-12-02).** The VM-350
  UI audit was split across five research runs and four were stopped by the `tasks_created` guard at 10, each losing
  its unfinished work. The guard stays (10 for research) as the protection against a runaway loop, but a run that knows
  its number of findings says so up front: one raise per run, above the current limit, at most
  `guards.run.<mode>.self_raise_max` (new; research 50, the other modes null so nothing changes for them), with a
  reason; afterwards the limit is exactly that number. No approval (the owner decided a cap is enough), but it is
  visible: run stamp, `run.guard_raised` event, a low-urgency non-blocking info item (type `proposal` with a single OK,
  so it never asks for a decision) and the run page. The raise lives in the run's stamps, not the guard's in-memory
  counters, so a master restart keeps the raised limit. Only the run's own token may raise it: a sibling run, a
  controller or the owner raising it would defeat the point of a self-declared count (the owner changes the config).
- **2026-12-02 — Tool updates are information, not health problems (task VM-488, owner feedback).** The per-tool
  "Tool update: X is available" `health` items (one per tool, version and node) read as problems and piled up. VM-488
  was built in parallel with VM-486 (the `update` digest above); when the two were merged (merge task VM-501) the
  digest was kept for what both did — offers (policy `notify`), Update all (`POST /updates/apply`) and the summary of
  successful automatic updates — and VM-488's own "Tools updated" / "Tool updates available" `node` items and its
  `update_all` inbox option were dropped as superseded. Kept from VM-488: failed updates are one `health` item per
  node (`tool-update-failed@<node>`) listing what failed, rewritten by each check and resolved by the next check
  without failures (the per-version failure items of earlier versions are resolved on start and by each check), and
  open `node`/info items get their options and Resolve in the inbox row. The reported "policy says notify while the
  config says auto" was not a lookup bug (the global `tools.policy` resolves correctly): those items kept the text of
  the policy at the time they were raised and nothing re-checked them after the policy changed.

- **2026-12-02 — Tests may run foreign-architecture containers under QEMU; owner checks only for what Docker cannot verify (task VM-508, owner decision).**
  Rule 4 of `CLAUDE.md` widens the VM-198 exception: tests (unit/integration/e2e/IT, also in runs) may run
  `--platform linux/amd64|arm64` containers under QEMU when the node has binfmt registered. Production, run and node
  images are still built and run natively; runs never register binfmt or start privileged containers. `scripts/qemu-check.sh
  <platform>` reports whether a platform runs on the Docker host. Runs verify in Docker first and file an owner check
  only for what it cannot show.
- **2026-12-02 — Nodes set up QEMU binfmt and report their container platforms (task VM-509, owner request).**
  Provisioning proposes a default-on "Foreign-architecture test containers (QEMU binfmt)" step (the distribution's
  package; no danger: no kernel module or reboot) with a check: the foreign binfmt entry has the `F` flag and
  `docker run --platform` prints the foreign `uname -m`. "Default on, owner can opt out" is the plan approval itself
  (the owner rejects the plan with a note to drop it) rather than a new session option: no schema or migration for a
  choice the plan already carries. Re-applying an older recipe adds the step (ask-first, the plan is approved again).
  The manual path documents it as an optional step (docs/INSTALL-NODE.md, Add node › Manual). Nodes report
  `system.platforms` (native + emulated) from binfmt_misc rather than by running a foreign image: reading the entries
  needs no network or image pull, and a node in a container reads the host's through the existing read-only host
  inspection container (VM-136) because its own `/proc` has no binfmt_misc mounted. Only `F` entries count (without
  it the interpreter path must exist inside the container, so emulation would be reported but not work). The run
  context names the platforms of the run's node, so runs neither guess nor register binfmt themselves.
- **2026-12-02 — A pending merge starts beside dev runs instead of blocking the project (task VM-506).** With lanes a
  merge run only started on a free main stream; an owner-started main-stream dev run held a ready merge task for over
  an hour, and since the mode choice puts `merge` before a due `test`, no test session started either although review
  stood at its threshold (15/15) — the review gate also kept dev runs from new tasks, so the project stalled. Of the
  two fixes considered (a due test starting beside dev while the merge waits, or the merge starting beside dev) the
  second was chosen: a merge run works on its own branch, so it serializes only against test sessions and other merge
  runs (and in-flight merges of ended runs), with or without lanes and with or without `concurrent_test`; the due
  test then follows the merge, so it verifies the merged result instead of failing tasks whose branch did not land
  yet. A project without lanes and without `concurrent_test` stays one stream. `GET /scheduler` names what waits and
  why (`waits[]`, SPEC §17.35).
- **2026-12-02 — A lane owns the subtasks of its tasks (task VM-505).** Lanes listed tasks by id; their open work had
  become subtasks filed under those tasks (parents are containers, VM-108), which fell to the main stream, so lane
  runs found nothing and ended in seconds while the main stream was busy. A lane's scope is now derived: its tasks,
  its filter's tasks and all their subtasks, recursively (no stored copy to keep in sync, so later subtasks join on
  their own). A subtask explicitly listed in another lane would make the lanes overlap and is refused by the usual
  independence check. Why nothing is actionable is reported where it is asked (`tasks/next` `reason`, lane
  `idle_reason`) instead of only in the master log.
- **2026-12-02 — Test runs loop `vibem next`; one continuation nudge at an early summary (task VM-511).** Sonnet/low
  test runs ended after one verified task (35 of 39 on 2026-12-02) although the queue held many, paying setup, install
  and build again per task. The test prompt now spells out the loop (take a task with `vibem next`, verify or reject,
  call it again; end only when it has no task, `prompt_builder.test.max_tasks` are settled or it answers
  `too_late_in_run`; the summary says which). The guard sits on `POST /runs/:id/summary` rather than on the session's
  last turn: it reaches the agent as tool output inside its turn, works for Claude and Codex alike (Codex exec takes
  no live input) and needs no node change. A running test run whose summary arrives while `vibem next` would still
  give it a task, at least `min_minutes_for_new_task` (≥ 1) minutes are left and fewer than `max_tasks` are settled
  gets `continue {waiting, message}` once (event `run.continue_nudge`); the summary is stored either way. A run that
  ends without writing a summary is not nudged. `GET /runs/stats` groups carry `test_tasks {runs, tasks}` (ended test
  runs and the tasks they verified or rejected) so a regression shows on the Usage page and in `vibem run stats`.
- **2026-12-02 — Built-in skills may cost up to 4000 tokens on use (owner decision, task VM-516).** The on-use budget
  of a built-in skill (what its body adds when a session loads it) rises from 1500 to 4000 tokens: `node-provision`
  grew to about 1900 with the QEMU binfmt step (VM-509), and the step belongs in the skill the provisioning agent
  reads, not in a doc it may not open. The always-loaded part (name and description) keeps its limit of 110 tokens.
- **2026-12-02 — Design is the second side mode; VM-217 split (task VM-521).** Design runs reuse the research side
  mode unchanged (slot, routing by task type, path guard, seeded harness): `design` joins `SIDE_MODES` and
  `TASK_TYPES`, with its own `modes.design` profile (Opus, high effort, `docs/design/**`) and harness. The local
  HTML-mockup path is the default for every provider; Claude artifacts and Codex image generation wait for the spike
  (VM-524). VM-217 was too big for one session and is split into VM-521 (core), VM-522 (UI/CLI), VM-523 (owner inbox
  item on finish, the asking task waits for its design) and VM-524 (spike).
- **2026-12-02 — Tests run in parallel up to the run's CPUs: one knob, `VIBEM_TEST_WORKERS` (owner request, task
  VM-530).** `scripts/test-workers.mjs` decides the worker count for vitest (`maxWorkers`), the UI e2e suite and
  click-QA (Playwright `workers`): an explicit `VIBEM_TEST_WORKERS` wins; otherwise the CPUs this process may use (the
  cgroup CPU quota of the run, else `os.availableParallelism()`), at most 3 when it has less than 10 GiB of memory — so
  the 8 GB board keeps its old limit and the steamdeck-class runs (8 CPUs, ~14 GB) use 8. The e2e suite uses
  per-worker masters instead of shards: a worker-scoped fixture (`e2e/fixtures.ts`) seeds and starts a throwaway
  master on a free 3101–3119 port with its own login state when the worker's first test needs one, and the tests run
  `fullyParallel` (Playwright gives each worker an ordered share; a worker restarted after a failure gets a fresh
  master). Sharding was rejected: it needs several Playwright processes and a merge of their reports, and balances
  worse than one queue. Workers are capped by the free test ports (minus 2 kept for specs with their own servers, e.g.
  the setup wizard with a fake Gitea); none free fails at once with a message. Screenshot paths stay per test and
  project (`$VIBEM_E2E_SHOTS/<project>/<name>.png`), not per worker: every test writes its own names, and a path that
  depended on the scheduling would break reviews that look screenshots up by name. Click-QA runs one test per screen
  and joins the per-screen parts into `<project>[-dark].json` after the run (`e2e/qa-merge.ts`). Reruns: suites run
  once; only failures rerun once — vitest through `scripts/test-rerun.mjs` (`pnpm test`; failed files again), e2e via
  Playwright `retries: 1` (failed tests only). Passing on the rerun is reported as flaky (output and the gate summary
  line; the run files or updates a flaky-test task); failing again fails the step. `VIBEM_TEST_RERUN=0` and
  `VIBEM_E2E_RETRIES=0` turn the reruns off. This relaxes the CLAUDE.md rule "vitest at most 3 workers" to "at most 3
  on the small host by default".
- **2026-12-03 — Danger mode's owner-equivalent grant: what it opens and what it audits (task VM-472).** The global
  controller's grant stays a controller grant; under danger mode the route guard lets it through every owner-only
  route except a short never-list (`auth`, `tokens`, `getInboxSecret`, `setDangerSwitch`; `controllers.*` stays
  closed by the config service) — no new token scope, so ending the mode (off or expiry) revokes it at once without
  touching tokens. Chosen narrowly on two points the task left open: destructive calls still ask for the owner's
  confirmation (owner-equivalent access, but a controller never confirms its own destructive call; `allow_approvals`
  lifts it as under `allow_all`), and approval items keep their rules (danger mode does not imply `allow_approvals`).
  Audit: `controller.danger` for each write and each owner-only call that reached its handler (failed ones with the
  error status), not for plain reads — auditing every GET would bury the trail in polling; refused calls (403) are
  not calls made with the grant. Inline checks opened under the mode are audited as `controller.danger` too, not
  twice as `controller.allow_all`.
- **2026-12-03 — Danger mode's session: placement and revocation (task VM-473).** The global controller's session
  is not upgraded in place: a session's runtime and rights are fixed at start, so when danger mode starts or ends the
  session with the wrong rights is ended like a refresh (summary kept, history visible) and the next message starts the
  right one. Ending the mode stops an elevated session at once, mid-turn too — "Stop now" must revoke the rights, not
  wait for a turn. The node's own full-access allowance (`runtime.allow_full_access`, decision 67) still applies:
  danger mode is the owner's switch for the controller, the node setting is the owner's switch for the machine, and
  both must agree. Without a node of its own (role `master`) and none chosen, the start is refused rather than placed
  on an arbitrary node.
- **2026-12-02 — Node-managed privileged test machines are the only privileged containers a run can obtain (owner
  request, task VM-534).** Owner checks of machine installs and joins (first: VM-270, a fresh amd64 machine joins via
  the registry) are done by runs, not by the owner. Rule 4 stays — runs never start privileged containers and the run's
  Docker proxy stays strict — so the node agent creates and owns the machine (systemd as PID 1, its own dockerd,
  privileged with a private cgroup namespace, memory capped, labelled `vibem.kind=test-machine`) and the run only asks
  for one and execs into it through the API. Chosen from the owner's options as "a dedicated test-only capability the
  owner can switch on per node": the node setting `runtime.allow_test_machines` and the project config
  `test_machines.enabled`, both owner-only and opened by no danger switch. State lives in the containers' labels (no
  table): lists ask the nodes, and the machines go at run end, at their expiry (also while the master is unreachable)
  and by label-based orphan reaping that never touches anything else. The machine sits on the node's default bridge,
  so projects with a restricted run network are refused. SPEC §17.43.
- **2026-12-03 — A run provisions and joins its own test machine without the owner (task VM-535).** For VM-270 a run
  must take a fresh machine through the real bootstrap → probe → session → join path. With the test machine already
  behind both owner opt-ins (§17.43), the run gets a bootstrap line bound to its machine, starts a session only on that
  machine's probe (no provisioning agent) and approves every step itself, dangerous ones included; nothing reaches the
  owner's inbox. The blast radius stays the throwaway container: the joined node is tainted
  `vibem.test-machine:NoSchedule` and refused by placement even when a run requires its label, the run may remove only
  that node, and the node, its probe and sessions go with the machine. Bindings are columns on `provision_tokens`,
  `probes` and `provision_sessions` (migration 0082). SPEC §17.36, §17.43.
- **2026-12-03 — Builds are named by their commit; images are tagged by it (owner request, task VM-533).** Every
  build reported the package version (`0.4.0`) and node images were tagged `<version>-<arch>`, so two builds looked
  the same: a stale image was listed as "current" and `node update` could not tell images apart (VM-531). One build
  identity everywhere — `<version>+<short sha>` (8 hex, `-dirty` for a dirty tree, `+unknown` without a commit) in
  `/version` (`build`), Settings › About, `vibem --version`, `Node.build`, run stamps and the OCI labels — and node
  images tagged `<version>-<short sha>-<arch>` (Docker tags cannot hold `+`). The package version stays the field
  that is compared for protocol/auto-update purposes; the ident is additive. Moving aliases (`<version>-<arch>`,
  `latest-<arch>`, multi-arch `<version>`, `latest`) are written by the master through the distribution API after a
  push (same manifest bytes, same digest), so older nodes that only know the `version` field still produce commit
  tags. "Current" means an image of the master's own commit; an alias of another build is "older build (<sha>)", and a
  master without a commit has nothing current. Joins, `node update` and auto-update pull the commit tag only, never an
  alias. Cleanup keeps the master's commit and the newest other build per architecture plus whatever an alias names.
  The run image keeps its `<instance>-<sha>` tag from the deploy scripts. SPEC §17.40 "Build identity".
- **2026-12-03 — A node refused for its protocol builds its own update image over a build-only connection (task
  VM-531).** *(Superseded by 2026-12-11, VM-1581.)* After a protocol bump the only node of a foreign architecture is cordoned for the mismatch and was the only
  machine that could build its new image natively (rule 4), so `node update` failed with "no amd64 builder". Instead of
  a new message the master holds the refused node's next connection open for `image.build` alone: the build existed
  since protocol 30 and nodes handle it before `welcome`, so nodes of older protocols (back to 30) take part without an
  update of their own. Nothing else of the channel opens — no greeting, placement, heartbeats or uncordon — and the
  master closes it with 4426 once the images are pushed, so the node's restart brings it to the update offer. Building
  foreign-arch images right after a deploy (part 3 of the bug) is a separate follow-up.
- **2026-12-03 — Steer between turns is queued and resumes the session (task VM-527).** A work run's stdin closes after
  a result once nothing holds it (VM-338 caps a background-job hold at `runs.background_hold_minutes`), but the Claude
  CLI can live on (its job's notification starts a new turn) and a closed pipe cannot be reopened. Instead of refusing
  ("the run is ending") the node queues the steer and, when the CLI exits with a succeeded outcome and no stop, starts
  a continuation process with `--resume <session id>` and the queued messages as stdin before post-run. Steer is
  refused only once post-run began (409 `post_run`); steers left queued at a stop/failure are reported as owner events
  `steer_not_delivered`. The hold cap itself is unchanged. SPEC §17.29.
- **2026-12-03 — Salvaged branches become merge tasks; nodes record why they restarted (task VM-528).** The
  2026-12-02 21:55Z steamdeck incident was a real restart of the node process (salvage only runs at a node start), not
  a misjudged reconnect; its log and container state were gone by the next update, so the cause (likely an OOM kill of
  the 256 MB node agent or an unhandled rejection, which kills Node 22) could not be confirmed. Nodes now record the
  cause (crash record / marker without a clean stop) and send it in the first hello; lost runs name it. A salvaged
  branch is no longer left to the next run: it becomes a merge task like a conflict, and the run's tasks in review
  depend on it, so no test run verifies code that is in no merge branch. SPEC §3.3.
- **2026-12-03 — Accounts per role: per-mode lists and reserved accounts in config (task VM-503).** Owner request
  2026-12-02. `limits.accounts.<mode>` (session modes + `global_controller`) names a mode's accounts in order and, when
  it names accounts of the run's provider, restricts the mode to them; `limits.reserved_accounts` keeps accounts for the
  modes that list them. Reserved is a config list of names (not an account field) so the existing reference machinery
  (unknown names refused, renames and deletions followed, start sweep) covers it and projects can override it. Empty
  lists keep today's behaviour. A provider without accounts in a mode's list (a limit fallback) uses the common order,
  so fallbacks keep working; a mode's list must match its configured provider (400 otherwise).
- **2026-12-03 — Test runs get only review work that is merged (task VM-529).** A test run verified (and kept
  re-taking) a task whose run was lost: its work was on no merge branch, so the test checked code that was not there.
  `tasks/next?mode=test` now skips review tasks whose newest work run is active or was lost within 24 h without a merge
  task in review/done that the task depends on, and a merge conflict makes the run's review tasks depend on the merge
  task. The 24 h grace keeps old lost runs (work merged by hand, or none) from blocking verification forever; the
  dependency on the merge task is the durable signal. SPEC §6.5.
- **2026-12-02 — Design runs: no Claude artifacts or DesignSync headless; local HTML mockups stay the default (VM-524
  finding, recorded by task VM-536).** The VM-524 spike found that a headless design run gets none of the Artifact
  tools (off by default for `-p`/SDK entrypoints; publishing needs a full claude.ai login, and the vault setup token
  is inference-only and injected by the host) and that `DesignSync` is listed but refused without an interactive
  `/design-login`; standalone claude.ai/design closes 2026-12-14. The design harness therefore says runs have no
  Artifact/DesignSync tools and uses the repo export `docs/design/mockups/` as the reference. A per-node claude.ai
  login (option B) and Codex image generation (option D) are open owner questions, not built. SPEC §6.2.1.
- **2026-12-03 — Danger session workspace: extra repos as run-spec checkouts under `danger/` (task VM-548).** The
  danger session's VibeMachine and companion checkouts are ordinary entries of its run spec, cloned by the node like
  any repo, instead of bind mounts of existing host paths: the node already isolates, fetches and pushes them, the
  session ends with the mode (VM-473) so nothing needs cleaning up, and no host path of the installation enters the
  public tree. Which projects is a config list of slugs (`controllers.danger_repos`), the companion a remote plus a
  vault secret; all owner-only under `controllers.*`. Pushing follows the run rules (session branch, never merged by
  itself) — the owner or the controller merges through the normal paths; direct pushes to a base branch stay out.
  Credentials stay node-only: each project's own machine account issues the tokens, so the internal project gets no
  standing access to other projects' repos. Masters whose internal project has no workspace repo get no checkouts
  (the node's scratch workspace holds no other repos) — a node change for later if needed.
- **2026-12-03 — The node agent reports its own memory; the 256 MB default stays (task VM-551).** Measured in Docker
  with a 256 MB limit: a joined node replaying runs uses about 50 MB (peak 91 MB with file cache), and git preparing a
  127 MB / 2000-file workspace (mirror clone, session clone, status, gc) adds about 20 MB of anonymous memory. That
  does not come near the limit, so the default is not raised blindly; the steamdeck restart (VM-528) may have had
  another cause or a load the test does not reproduce. Instead the agent reports `agent_memory` in every heartbeat and
  warns at 80 % of its limit (problem + health item), so a node near the limit is seen before it is killed.
- **2026-12-03 — Deleting a project prompt archives its history in the event (task VM-151).** `DELETE
  /projects/:id/prompts/:name` removes the row and its versions (the unique project+name index stays simple, and a
  re-created override starts at v1); the deleted prompt with every version goes into its `prompt.changed` event
  (`deleted: true`), so the activity log keeps it. Only project prompts are deletable: the global harness prompts would
  be seeded again on start anyway, and runs never delete (they only edit agent-editable prompts).
- **2026-12-03 — Danger mode's Host admin keys live under `controllers.danger_*`, and the block is appended, not a
  prompt of its own (task VM-474).** VM-458 named the keys `danger.host_rules` and `danger.changelog_path`. They are
  `controllers.danger_host_rules` and `controllers.danger_changelog_path` instead, beside the other danger keys
  (`danger_mode_node`, `danger_repos`, `danger_companion_*`): every `controllers.*` key is owner-only and never
  changeable by a controller (not even under `allow_all`), which a new `danger.*` section would have to repeat. The
  block is appended to the global controller's effective harness at dispatch, so an owner-edited global controller
  prompt cannot drop it, and only the danger session (internal project, `controller` mode, full access, mode on)
  gets it. The master does not yet enforce a denylist on host commands; the block tells the session to ask first.
- **2026-12-03 — Backups are plain directories with a manifest; restore is a local admin command (task VM-6).** A
  backup is a directory (not a tarball): no archive dependency, any part can be copied out by hand, and `rsync` of the
  backup directory to another disk is incremental. The database goes through SQLite's online backup API (consistent
  next to a running master, like the pre-migration `VACUUM INTO` copy of task 179). Restore is not an API call: the
  master cannot replace its own open database, so `vibem-master restore` runs on the stopped master and takes the
  same locks a master takes, which also makes "restore while running" impossible. It refuses a data dir with state
  unless `--force`, which moves the old state aside instead of deleting it. The vault key is copied only when it lives
  in the data dir — a key the owner supplied as a docker secret or variable is theirs to keep, and copying it into the
  same volume would undo that separation (task 18). Registry images are off by default (large and
  rebuildable); transcripts are on. Scheduled backups are checked hourly against the newest backup's age instead of a
  fixed timer, so a master that restarts often still backs up once per interval. `backups.*` is owner-only: a
  controller must not redirect or thin out the owner's backups.
- **2026-12-03 — The bundled Gitea is provisioned by a one-shot compose service and handed over through a token file
  (task VM-10).** Gitea cannot create its admin from environment variables, and the master must not exec into other
  containers (it has the Docker socket only for its node's runs). So `gitea-init` (the same Gitea image) runs
  `gitea admin user create` / `generate-access-token` against the shared data volume once Gitea is healthy and writes
  the token to a volume the master mounts read-only; the master imports it into the vault once and never overwrites an
  existing secret, so a rotated token survives restarts. The master switches to the bundled Gitea only when the token
  file exists and no external `VIBEM_GITEA_URL` is set, so the same compose file without the profile keeps built-in
  git hosting, and an install that adds the profile later keeps its default provider (the default is set once on a
  fresh database). The task's note that the bundled Gitea is the built-in registry is superseded by VM-292: Packages
  is on so the registry setting can point at it, but the default registry stays the master's own.
- **2026-12-03 — The native bundle is cut from the native image and carries its own Node.js (task VM-582).** The
  image build already produces the production master (pnpm deploy, native modules for its arch), CLI, web UI and
  probes, so `scripts/native-bundle.sh` copies them out of the image instead of a second build path that could
  drift. Shipping the image's Node.js binary (MIT) instead of installing Node 22 from a package source makes the
  install offline, identical across distributions and immune to a host Node upgrade; the cost is ~45 MB. Releases
  live side by side under `/opt/vibemachine/releases` with `current`/`previous` links, so an upgrade is a link swap and
  a rollback (VM-583) the reverse. Settings files are written once and never rewritten (the owner edits them); every
  path in them goes through `current`, so upgrades need no edits. Default service user is root (SPEC §3.4: the host
  runtime needs root); `--user` creates a system user. Full systemd start is verified on a systemd machine, not in
  the plain-container test (the run's Docker cannot boot systemd).
- **2026-12-03 — The morning digest is one global inbox item with per-project sections (task VM-200).** The owner
  asked for the digest in the inbox (2026-11-30). One item per day instead of one per project: the owner reads one
  summary in the morning, the inbox does not fill up with a digest per dormant project, and system parts (nodes,
  accounts, spend) belong to no project. It is built by code from the event log, tasks, inbox and usage (no provider
  usage, like health items). It covers the time since the previous digest, is created at the digest time (or when the
  quiet hours end) once per local day, and only when something happened — open items alone do not make one. It
  resolves itself after 24 h as `resolved` (not `expired`, which would ask the owner to review an auto-answer). The
  existing held-notifications push becomes its announcement and links to it. Relative app links (`/inbox?item=…`) are
  now allowed in the markdown renderer (same origin only, never `//host`) so the digest can link into the UI.
- **2026-12-03 — Lane path overlap compares segments, not only directories (task VM-300).** The directory-only check
  refused lane C's `packages/web/src/pages/SearchPage.tsx` against lane B's `packages/web/src/pages/NodesPage*`. Globs
  are now compared segment by segment: `**` still overlaps everything below, a literal segment against a wildcard one
  only when it matches, two wildcards when their literal prefixes are compatible; braces/classes count as overlapping.
  One consequence: `*.md` no longer overlaps `src/**` (it names root files only).
- **2026-12-03 — Run sessions use the internal TLS with the CA pinned, not the host name (task VM-34).** Sessions
  reached the master over plain HTTP, so run tokens crossed the LAN in clear. Adding every address a session may use to
  the certificate does not work: restricted runs reach the master through the egress sidecar's TCP forward, whose name
  differs per run, and a master in Docker does not know the host's addresses. The vibem CLI in the session therefore
  trusts the CA it gets as `VIBEM_CA_FILE` and skips the host-name check — the same model as the node channel (the
  private CA issues only the master's certificate). Clients that cannot do that (git over libcurl) keep the plain port
  for the read proxy; a follow-up covers it (VM-580, entry below).
- **2026-12-03 — git reaches the read proxy over TLS under a fixed certificate name, `vibem-master` (task VM-580).**
  libcurl cannot pin a CA without the host-name check, and the names a run uses for the master differ per run (the
  egress sidecar) or are unknown to a master in Docker. Options weighed: pinning the server's public key with
  verification off (breaks on every certificate re-issue, which brings a new key), a git remote helper tunnelling
  through the vibem CLI (a new transport to maintain), a TLS-terminating forward in the sidecar (restricted runs only).
  Chosen: one fixed name in every master certificate and per-run name resolution — an alias of the sidecar on the
  run's internal network, an `/etc/hosts` entry in `full` runs — with git trusting the CA for the proxy URL only. A
  master whose certificate lacks the name and the host runtime keep the plain port (logged by the node).
- **2026-12-03 — A run finds its test machine's probe on the machine, not in the probe list (task VM-554).** Run tokens
  still cannot list or read probes (their inventory and other machines' probes are the owner's). Instead
  `TestMachine` gains `probe_id`: the newest probe registered from that machine's bootstrap line, null before it ran.
  The run already owns the machine, so this reveals nothing new; `provision start` keeps taking a probe id.
- **2026-12-03 — `vibem self-update` is driven by the running CLI; the rollback is the old release's code (task
  VM-583).** The new bundle's `install.sh` does the switch (units, wrappers and settings handling live in one place),
  but the health wait and the rollback run in the CLI of the release being replaced: a broken new release cannot break
  its own rollback. A checksum is mandatory (the `.sha256` next to the bundle or `--sha256`); an update without one
  is refused rather than trusted. The master is backed up before the switch because a new release may migrate the
  database; the rollback does not restore it automatically (it would drop writes made since) but names the backup.
  `install.sh` writes `<etc>/install.conf` so the CLI finds non-default paths, and the `vibem` wrapper exports its
  path. Without systemd the restart and rollback cannot be checked, so self-update refuses unless `--no-restart`.
  The plain-container test drives units through a test-only `systemctl` stand-in because the run's Docker cannot boot
  systemd; real systemd is checked on a systemd machine.
- **2026-12-03 — The master makes built-in registry logins survive the N-1 node's header encoding (task VM-532).**
  The padded `X-Registry-Auth` fix lives in the node, but a node update runs in the old node, which still sends
  unpadded base64url; dockerd (checked on 26.1.5) then pulls anonymously in two of three JSON lengths. The built-in
  registry ignores the login name, so the master picks `vibem` plus zero to two `-` to make the JSON a multiple of
  3 bytes (no padding to lose) for every login it hands to nodes (node image pulls for joins and updates, project image
  access). No protocol bump and no helper container. External registries keep their configured name: an old node
  pulling from one with credentials can still hit it until it is updated (or the update is done by hand once).
- **2026-12-03 — The master serves native bundles to nodes with their node token; nodes follow the master's build
  (task VM-590).** `vibem self-update` without `--to` needs no download site: the owner drops bundles into the master's
  bundle directory. The download is authenticated (owner, global controller, node token), not public: a node-only
  machine already holds a node token in `node.json`, and anonymous downloads of large files would let anyone use up
  the master's bandwidth. A node installs the bundle of the master's own build by default (master and node versions
  stay in step, protocol skew avoided), else the newest; a master machine reads the directory locally (no token needed
  as root) and takes the newest, never downgrading on its own. Versions order like semver on the part before `+` (the
  build metadata is the commit), ties by file time. The listing's checksum is the `.sha256` beside the file: the
  master does not hash large bundles on every request.
- **2026-12-03 — Node agent: 512 MB default, heap from the container limit, bounded transcript spool (task VM-592).**
  The steamdeck node agent died of a V8 heap OOM ("Reached heap limit", ~245 MB live of ~259 MB) after ~11 h; Node 22
  picks a 259 MB heap for any cgroup limit ≤ 512 MB, so in the 256 MB container the heap was effectively bounded by
  swap. Measured in the run: 10–12 dev runs with multi-MB transcripts (Claude and Codex mock CLIs) leave the node's
  heap flat, and heartbeat/inventory/disk collection shows no growth, so nothing grows on its own; the only unbounded
  holders were buffers that depend on the master acknowledging transcripts (the spool kept every unacknowledged entry
  in memory, cut lines pinned their multi-MB originals, event payloads were uncut, a reconnect queued the whole backlog)
  and Docker attach output without backpressure. Fixed: spool memory budget (16 MB) with read-back from the file, send
  window (4 MB/run), event strings cut at 32 KB, attach backpressure while read; `--max-old-space-size` derived from the
  cgroup limit; heap in the heartbeat and its problem/health item. Owner request (via controller): the default node
  limit is 512 MB everywhere (compose, the provisioned `docker run`, docs; join commands use the compose file). This
  supersedes VM-551's "256 MB stays". Existing nodes keep their limit until their container is recreated.
- **2026-12-03 — The master prebuilds its node and run images for joined architectures, on by default (task VM-553).** *(Superseded by 2026-12-11, VM-1581.)*
  Part 3 of VM-531: after a deploy the master queues `node.image_build` for every architecture of a joined remote node
  whose image of the master's commit is not in the registry, on a connected node of that arch, while it still speaks
  the previous protocol. Chosen over a deploy hook: deploys are installation-specific (companion scripts) and the
  master knows its own commit when it starts, so a periodic pass (2 min after start, then every 10 min) covers deploys,
  nodes that join or reconnect later and builds that failed, without the deploy script knowing about nodes. Guarded so
  it never loops: one build per tag and arch (job key), one retry after 30 min, one at a time per node, nothing
  without a commit. On by default (`registry.prebuild_node_images`) because it replaces a build the owner would wait
  for during `node update`; the cost is a build on each foreign-arch node per deploy. The in-process node's own arch
  only counts when a remote node shares it.
- **2026-12-03 — Agent memory counts what the kernel cannot reclaim; master+node is worded for the master container
  (task VM-600).** `agent_memory.used_mb` was `memory.current - inactive_file`: on a master+node container (768 MB) the
  master's active file cache (SQLite pages, logs) raised "the node agent uses 626 MB" though nothing was at risk, and the
  fix it named (`VIBEM_NODE_MEM_LIMIT`) does not apply there. Now `used_mb` sums `memory.stat` anon + shmem + kernel
  memory without reclaimable slab + sock (fallback without `anon`: `memory.current` minus both file LRUs); `peak_mb`
  stays `memory.peak`. The in-process node sends `with_master: true` (an additive heartbeat field, no protocol bump:
  older masters ignore it, older nodes keep the node wording) and the master words the problem and health item for
  the master container/process with `VIBEM_MEM_LIMIT`; both wordings show the process's RSS and heap. The heap share
  (VM-592) still drives the warning when it is the worse one.
- **2026-12-03 — Node channel liveness through an app-level `heartbeat.ack`, no WebSocket ping (task VM-601).** The
  node's socket is Node's global (undici) WebSocket, which answers pings but cannot send them or report pongs, so the
  master answers every heartbeat with `heartbeat.ack` and the node reconnects when it hears nothing for 3 heartbeat
  intervals (at least 30 s; `bufferedAmount` goes into the log line). Additive, no protocol bump: older nodes drop the
  unknown message, and a node arms the timeout only after the first ack on a connection, so it never times out on an
  older master that sends none. The master side (closing a connection whose node stopped heartbeating, so the node
  can be declared lost) is a separate task.
- **2026-12-03 — A poison transcript entry must never take the node channel down (task VM-630).** The master redacted
  the *serialized JSON* of an entry's events and parsed it back; a secret value next to an escape (`\n` + value, a
  value splitting `\uXXXX`) broke the JSON, the throw closed the channel (4400), the node replayed the same entry on
  every reconnect (each second, because a `welcome` reset its backoff) and each reconnect's `hello` ended runs that
  had finished meanwhile as lost (their queued `run.exit` came after the `hello`). Fixed: redaction walks the strings
  (raw line + every event string), an entry that still fails is stored as one `error` event and acknowledged, a batch
  that cannot be stored is acknowledged and dropped (losing a transcript entry beats losing the node), a message
  failing in the master raises one `health` item per node, the node's backoff resets only after 30 s of stable
  connection, and `hello`'s `active_runs` include runs whose `run.exit` is still queued. No protocol change.
- **2026-12-03 — Owner: root commands on nodes keep the per-call approval, also in danger mode (VM-631, for VM-462).**
  The node opt-in `runtime.allow_host_exec` allows root commands (`POST /nodes/:id/exec` as host) in principle; each
  such command from a controller still needs the owner's approval, and danger mode does not drop it (as VM-472: danger
  mode keeps confirmations). This settles the question VM-462 left open; the behaviour was already implemented
  (VM-347) and is covered by `packages/master/test/node-exec.test.ts`.
- **2026-12-03 — Owner checks taken by the global controller in danger mode (task VM-460).** "Take this check" is
  its own owner-scope route (`POST /inbox/:id/take`), not a variant of Discuss: Discuss tells the controller to answer
  only on the owner's word, Take tells it to run the check and answer it; danger mode opens the route to the global
  controller too (VM-472), so it can work through a batch itself. Refused unless the mode is on, only for open
  `owner_task` items. "Never answer a check it did not run" cannot be proven by the master, so it enforces what it can
  see: every controller's answer to an owner check — project controllers too, which could already answer them — needs
  a text of at least 40 characters (the evidence), the owner's own answers are unchanged; the rest is the skill
  `owner-checks`, always in the global controller's set (≈ 100 tokens) and telling it to only discuss checks outside
  danger mode. Gap left open: a throwaway machine's bootstrap line still goes to the owner's inbox for the global
  controller (decision of VM-437, not reversed here), so a fresh-machine check needs the owner for that line until a
  follow-up decides whether danger mode may receive it; the skill says so.
- **2026-12-03 — Database maintenance through the master, not raw SQLite (task VM-461).** Choices the task left
  open: copies are `VACUUM INTO` files next to the pre-migration copies (`<backups dir>/<db>.bak-<stamp>`, newest 10),
  not the full backup job (a repair needs only the database, at once); only actions that change data take one — the
  integrity check, the migration list, the secret scan and reads do not (a copy before a read protects nothing). Applying
  migrations runs the same out-of-order-aware migrator as the start (VM-455), so it fixes a database a start skipped
  without a restart. Danger mode gets everything here except credential tables in SQL (`inbox_secrets`, `secrets`,
  `api_tokens`, `provision_tokens`, `sessions`, `owner`: matched by name in the statement, 403), keeping VM-472's "secret
  values stay the owner's"; `allow_all` gets nothing (tag `database` on the never-list). A controller's SQL write reuses
  the confirmation flow of task 147 instead of a new item type; the item gains a preview line from a dry run. Node
  status repair writes the stored status like the planning chat did (VM-450's uncordon remains the normal way).
  SQL kinds are an allowlist by text, not SQLite's read-only flag (review of attempt 1): SQLite calls PRAGMA settings,
  ATTACH/DETACH and transaction control read-only and applies many PRAGMA settings already while compiling them (also
  under `EXPLAIN` and as the first of several statements), so the text is checked before `prepare`: one statement;
  reads SELECT/WITH/VALUES/EXPLAIN or a PRAGMA from a read allowlist (introspection with one argument, settings only
  bare); writes INSERT/UPDATE/DELETE/REPLACE/CREATE/DROP/ALTER; ATTACH/DETACH, VACUUM, ANALYZE, REINDEX, transaction
  control and every PRAGMA setting are refused for everyone, the owner too (copies, integrity and migrations have
  endpoints; a connection setting changed on the live master is not a data repair). Refused statements fail the
  route's validation, so a controller's refused write asks the owner nothing.
- **2026-12-03 — Danger mode's node admin is node exec plus the existing node ops (task VM-462).** The task was written
  before VM-347 (node exec), VM-448/466 (updates of protocol-mismatch nodes through the update offer), VM-277 (node
  image builds) and VM-292/451 (the node writes the registry CA into `certs.d` itself) were done; together they cover
  its list, so no `node shell` and no new helper were added. A protocol-mismatch node is disconnected, so only the
  update offer reaches it — by design. Kept as built: root on a node needs the node's owner-only opt-in
  (`runtime.allow_host_exec`, not opened by danger mode) and the owner's approval per call (VM-472: danger mode keeps
  confirmations). The owner kept that per-call approval in danger mode too (VM-631, entry above).
- **2026-12-03 — A history revert of config follows PATCH /config and never turns a danger switch on (task VM-603).**
  Reverts wrote stored config versions as they were, so reverting to a version written while a switch was on turned it
  back on without the password and with an `_until` in the past or far away, and a controller could revert owner-only
  keys. Now the revert runs the owner-only check of `PATCH /config` with the reverting actor and refuses any switch that
  would go from off to on, for the owner too: the password and the auto-revert of `POST /config/danger` are the only way
  on. The web history page shows the refusal inline; no web change was needed.
- **2026-12-03 — Secrets never reach `idempotency_keys`; a replay of a secret answer is 409 (task VM-325).** The
  stored replies of join, provision and bootstrap token routes held raw tokens for 24 h, readable from any database
  copy. Option (a) of the task: routes are marked `returnsSecret` (a guard test finds every POST answer with a field
  named `secret`, `token`, `script`, … and fails on an unmarked one; vault secret names are listed), their key is kept
  with a marker instead of the body and a replay answers `409 idempotent_secret`; any other answer holding a `vbm_`
  token is kept out the same way. `POST /tokens`, `/nodes/tokens` and `/nodes/join` used to ignore the key (a retry
  minted a second token silently); they now follow the same rule, so a CLI retry after a lost answer says so instead.
  Rows from before go at start; backups and the maintenance copies empty the table.
- **2026-12-03 — One preinstall item per node-level cause; removing a node resolves its items (task VM-326).** A node
  without its run image raised nine per-tool items with the same Docker error. A pass now groups failures with a known
  node-level cause (no such image, Docker unreachable, no disk, the node disconnected) or the same error for several
  tools (tool name taken out) into one `tool-preinstall-node:<node>` item; tool-specific failures keep their per-tool
  items. Skipping the pass while the run image is missing was not done: the master does not know whether a node has
  the image before it tries (the update state only knows the tag), and the single item already says so. Removing a
  node resolves its open `health` and `node` items with a note (questions and approvals stay: they may still need an
  answer); the provisioning report now carries the node's id so it is among them.
- **2026-12-03 — Controller messages wait for a usage limit instead of being lost (task VM-645).** A controller at its
  5-hour limit got two run requests; each resumed turn failed at once, the limit text became its "answer" and the
  requests were never retried while the API said `routed_to: controller`. Messages to a controller whose account is
  limited (known before delivery, or the turn fails on a `limit` event) are now persisted in `controller_pending` and
  delivered together, oldest first, just after the reset; an idle session on a limited account moves to another free
  account first. `ControllerRequestResult.routed_to` gains `controller_queued` (with `reason` = the item's note and
  `queued_until`) — a new enum value, so clients that switch on it must handle it; the CLI prints the reason. Kept
  simple: one timer on the master (re-armed from the table at start), no per-message editing of held messages (the
  session's own Queued block stays for busy turns), files of held owner messages are not kept (only their names), and
  a turn refused mid-work is sent again whole (marked "again"; the controller checks what is done). Long waits (> 2 h,
  weekly, unknown reset) note the item for the owner once rather than taking it from the controller.
- 2026-12-03 (task VM-677): archiving or trashing a project resolves its open inbox items (and global health/node
  items it caused) instead of leaving them open; the inbox routes are exempt from the trash freeze so the owner can
  still close items of a gone project. The "one-time migration" for items left open before the fix is a start-up
  sweep in the inbox service rather than a SQL migration: it needs the project status and names for the note, and it
  also catches items a crash left open between the project change and its event. Items created later for an archived
  project stay open until the owner closes them or the next master start.
- **2026-12-03 — One gate session per pass of parallel test sessions (task VM-657).** With two parallel test sessions
  both ran the full gate on the same main, on the same node, doubling the load that makes e2e flaky (VM-560). The
  first session of a pass is now the gate session (`run.test_role`, new nullable column); the others get targeted
  checks in step 1 and a block naming the gate run. Role chosen at creation from the project's test runs (no separate
  scheduler state): a pass = overlapping test sessions; a gate session that succeeded counts for the rest of its pass,
  one that ended otherwise hands the role to the oldest active session by a steer message. Not done: detecting from
  the transcript whether a succeeded gate session really ran the gate (VM-170's gate state could feed it later).
  The interim `prompt_builder.test.extra` paragraph "One full gate per test pass" is to be removed once this ships
  (controller request filed).
- 2026-12-03 (task VM-632): a `dev`/`merge` run that ends `lost` or `failed` puts its tasks in `review` back to
  `ready` (no attempt counted), since its branch is never merged; it used to leave them in review, where a lost merge
  run's merge task kept lanes paused with no merge run to pick it up. A later salvage returns such dev tasks to review
  behind the salvage merge task, and folds a lost merge run's salvaged branch into its own merge task instead of filing
  a second one. A paused lane whose merge task no run holds is reported as `stuck` (API, CLI, Board, merge run's
  `next` reason); it does not resume on its own, since resuming without the merge could hide real conflicts.
- 2026-12-03 (task VM-664): the project switch `test_machines.enabled` gets a Danger zone card ("Test machines", owner
  only, confirmation on, the nodes with `runtime.allow_test_machines` listed); the node half already showed in Node →
  Settings → Runtime & isolation through the generic catalog. The optional "controller asks, owner confirms in the
  Inbox, controller repeats with `--confirm`" flow for owner-only keys is **not** built: `test_machines` and
  `full_access` are strict owner paths (SPEC §17.43), and a confirmation would let a controller set them with an
  inbox click. The owner now has a one-click UI instead.
- 2026-12-03 (task VM-598): the global controller's danger session does **not** receive bootstrap lines or join
  tokens; VM-437's owner-only routing stays. This follows the owner's decision of 2026-12-02 (runs get privileged
  test machines only through the node, VM-534/535): a fresh-machine install/join check is handed to a run, which
  creates a node-managed test machine and provisions it with self-approval. The built-in skill owner-checks says so
  instead of telling the session to start a privileged container and fetch the line.
- 2026-12-03 (task VM-642): the master detects a half-open node connection by application silence (no message of
  any kind for the 60 s unreachable limit, checked by the existing sweep) instead of `ws` ping/pong: heartbeats are
  already every 10 s, it needs no new timer per socket and works the same with fake sockets in tests. A new close
  code 4410 tells a live node to simply reconnect; the in-process node and build-only connections are exempt.
- 2026-12-04 (task VM-429): products keep the **Runbooks** project tab (runbooks are per project in SPEC §17 and a
  product's controller saves them too); DESIGN §4 `ProjectTabs` and CONFORMANCE now list it as the 12th tab instead of
  hiding it on products. The runbook policy switch (ask|auto) shows only on a runbook with a schedule.
- 2026-12-04 (task VM-688): soak of master + node agent (in-process, many big runs, node reconnects, on-disk
  transcripts): heap after GC flat (+1.3 MB over 10 runs, JIT code only); 4 concurrent runs cost ~7 MB of heap each
  (in-flight transcript lines, bounded by VM-592) and return to the baseline. The steamdeck "heap 320 of 387 MB" is
  heap in use including uncollected garbage (it dropped at the next GC); no prod heap snapshot was taken. Unbounded per-run holders found by audit were fixed by
  capping or dropping them at the run's end; per-run tokens leave the redactor 1 h after revocation instead of never
  (vault values and provider credentials stay).
- **2026-12-04 — Project run images at run start (task VM-302).** `.vibemachine/Dockerfile` is built on the run's
  effective image, not on whatever `vibemachine-run:latest` is on the node: `FROM vibemachine-run[:tag]` is rewritten
  for the build (a `--build-arg` would need every project's Dockerfile to declare it; BuildKit named contexts depend on
  the builder). The template's bare `FROM` line builds nothing, so every new project's first run does not pay for a
  build of an identical image. A failed build warns and runs the base image with a note to the agent instead of
  failing the run: a failing run could never fix its own Dockerfile. Runs get the registry access node-only whenever a
  registry is configured. Recorded as assumptions on VM-302 for the owner.
- 2026-12-04 (task VM-616): **an expected empty state is not an HTTP error.** The browser logs every 4xx a page
  fetches as a console error, so screens whose normal state is "nothing there" ask in a way that answers 200:
  `GET /registry/node-images?target=run` without `VIBEM_RUN_IMAGE` answers `configured: false, reason: no_run_image`
  (was 409; the build route keeps its 409), and the web asks lists with `filter[id]` / `filter[slug]` (new `id`
  filters on `GET /runs` and `GET /projects`) before the single-item routes for a chat id, a project slug and the
  global controller's session (as task 526 did for the project controller). The single-item routes keep their 404s.
- 2026-12-04 (task VM-495): **a ready `mode=test` task is dev work.** Since VM-467 test runs take no ready work, so a
  ready task with task `mode=test` (e.g. a type=test task) was offered to no run and never counted as work by the mode
  choice. Of the three options (test runs may start ready test tasks; dev runs take them; refuse `mode=test` on ready
  tasks) dev runs take them: it keeps VM-467's rule that a test run only verifies, needs no new run actions and no data
  migration. `tasks/next?mode=dev` offers ready tasks of every task mode, a run started for one ready `mode=test`
  task is a dev run; the task `mode` no longer routes ready work (a label only — every task in review goes to test runs).
- 2026-12-04 (task VM-504, subtasks VM-747/748/749): **design variants are subtasks that merge like any design run.**
  `modes.design.variants` draws a design once per profile as design subtasks of the design task (label
  `design-variant:<name>`), each given only to a run the scheduler starts for it with the variant's
  provider/model/effort/accounts, so existing machinery carries them: per-task runs, artifacts, the container
  semantics of parents, changes rounds. Each variant writes its own folder `docs/design/proposals/<KEY>/<name>/`, so
  variant branches merge into the merge branch as soon as their run ends (no conflicts; the merge deletes the branch
  as for every run) instead of being held unmerged until the pick: holding branches would need a per-run "no merge"
  state, an unconditional branch delete in every git provider and a deferred merge path. The pick therefore decides
  which folder is the design (dev runs get it); not-chosen variants stay in the repo and on their cancelled
  subtasks. With `modes.design.approval: none` the pick still goes to the owner: there is nothing to choose by.
- 2026-12-04 (task VM-558, owner's live check of VM-537): **headless Claude sessions get artifacts with a full
  claude.ai login.** `scripts/design-tools-check.mjs`, run by the owner on the Pi with an existing claude.ai login
  (Claude CLI 2.1.325, haiku, 3 sessions, about $0.01): with `CLAUDE_CODE_ARTIFACT=1` the session lists `Artifact`,
  `ArtifactData`, `ArtifactComments` and `DesignSync`; reading the project's Design mockups artifact worked; publishing
  worked once the session could write the file first (the script's prompt forbade every other tool, which made the
  first publish fail with "File not found"; the prompt now allows Write). Not run: the injected-token session
  (`CLAUDE_CODE_OAUTH_TOKEN`, the vault's setup token) and the Codex `image_gen` call (it would rotate a Codex refresh
  token). So local HTML mockups stay the design path of every run (option A); artifacts for design runs need a Claude
  node-login account (option B, filed as VM-750 in backlog; owner 2026-12-05, VM-755: stay with A, VM-750 stays in backlog) and Codex concept
  images need one owner-run smoke first (option D, VM-751 in backlog). DesignSync (option C) stays out: its target
  closes 2026-12-14.
- 2026-12-05 (task VM-672): **native units get a memory cap.** `install.sh` writes `MemoryMax` into
  `vibemachine-master.service` (default `1G`: the master with its in-process node) and `vibemachine-node.service`
  (default `512M`, the compose node limit); `--memory-max <size|infinity>` overrides it and is kept in `install.conf`
  across upgrades and self-updates. Runs are not in these cgroups (Docker containers, host-runtime transient units), so
  the cap only bounds the services; Node sizes its heap from it as in the containers.
- 2026-12-05 (task VM-699): **search counts per type and pages.** `GET /search` returns `counts` (hits per requested
  type over the whole match, capped at 1000 so a common word over a big transcript index stays cheap; the UI shows
  "1000+") and takes `offset` (≤ 900) for pages of the same merged list. The search screen's type chips show these
  counts instead of counting the merged top 50, and Load more fetches the next 50. Additive: older clients ignore
  `counts`.
- 2026-12-05 (task VM-260): **a run's deployment gets only the environment's own secrets.** Runs may deploy
  environments with `runs_may_deploy` (default on for ungated ones, per the accepted deployment model), and the source
  may be the run's own branch, so the deployed code is the run's. An ungated deployment normally also gets the
  project's vault secrets (VM-259); for a deployment a run triggered (`triggered_by: run:<id>`) the master asks the
  node for the gated scope instead, keeping project secrets out of run-written code ("never runs", §17.12). The owner
  scopes a secret to the environment when a run's deploy needs it. Run tokens may list environments and read
  deployments (to wait); create/patch/rollback/record stay with the owner (and controllers where they had them).
- 2026-12-05 (task VM-758): **default pids limit 4096 per run, request 1024.** The two gate test runs that died with
  exit 134 hit the 1024 pids limit: the cgroup pids controller counts threads, and a Node process that cannot create
  its platform threads aborts (`Assertion failed: (0) == (uv_thread_create(...))`, exit 134 — reproduced in a
  `vibemachine:dev` container with `--pids-limit 48`). Measured in a dev run on the 8-CPU steamdeck node: a full gate
  (`VIBEM_GATE_E2E=all VIBEM_TEST_WORKERS=8`, 708 e2e tests, 8 vitest workers, one seeded master per e2e worker)
  peaked at 940 pids in the run's cgroup (`pids.peak`, the agent included; unit tests alone 380). So 1024 left nothing
  for the agent's own extra test runs or a browser. `resources.limits.pids` is now 4096 (4× the gate; a fork bomb
  still stops), and `resources.requests.pids` 1024 (it used to fall back to the limit), so placement still fits 8 runs
  on a default node (allocatable 8192) instead of 2. Runs now report their pids peak and limit hits, so the value can be
  re-based on data like memory. The project-layer 4096 the controller set on 2026-12-05 matches the new default.
- 2026-12-05 (task VM-752): **run image: `/etc/passwd` and `/etc/group` writable, nss_wrapper only as a fallback.**
  Runs execute as the node's uid, which has no passwd entry in the image; the entrypoint used to give it one by
  preloading libnss_wrapper into every process. Under that preload every full Chromium build hangs at launch (its
  crashpad handler deadlocks on a futex; reproduced in a run, also with `NSS_WRAPPER_DISABLE_DEEPBIND=1` and with
  nss_wrapper 1.1.16 built on bookworm, so no upgrade fixes it), so a project's own `chromium.launch({executablePath})`
  hung where the browser MCPs' wrapper (VM-478) did not. The image now leaves both files writable (0666) and the
  entrypoint appends the run user there; nothing is preloaded. A forged entry gains nothing: runs have
  `no-new-privileges` and no capabilities (setuid bits are ignored), and a run can already start root sibling
  containers through its Docker proxy. When the files are not writable (an older image, a read-only rootfs) the
  entrypoint falls back to nss_wrapper as before.
- 2026-12-05 (task VM-712): **the workshop Chat tab is built to DESIGN `Workshop`, with three recorded deviations.**
  Tabs are DESIGN's six — Chat (default) · Files · Runbooks · Memory · Terminal (the workbench terminal pane) ·
  Settings; the Chat tab has the chat (or, with none open, a composer whose first message starts one; Options… opens New
  chat) in the main column and a right column with runbook cards (Run now, schedule or "on demand", ask | auto when
  scheduled, last run), attached repos and the newest three chat summaries. Deviations: (1) a workshop keeps the
  product tabs it can use (Controller, an optional Board, Runs, Repos, Automations, Containers) behind a **More**
  toggle that opens a second row, instead of losing them — runbook runs, attached repos and the controller need a
  place; (2) the chat list sits at the top of the right column (the mockup shows one chat only, but workshops have
  many); (3) the master keeps no per-repo fetch time, so an attached repo shows "fetched <age of the newest chat's
  start>" (every chat fetches them, SPEC §17.34) or "fetched when a chat starts". The wake step as a tool row in the
  transcript is not part of this change.
- 2026-12-05 (task VM-23): **project archives are database rows, imported under new ids; repo contents do not travel.**
  An archive is one JSON document of rows per entity type (column names = API field names), not a tar of per-entity
  files: one document is simpler to validate and to send through the JSON API, and the CLI gzips it. Import always
  allocates new ids and rewrites every string equal to an archived id or task key (ULIDs and keys are unique strings),
  so an archive can come back to its own master and links survive without per-column knowledge. The archive carries no
  git data: a repo the source's provider hosted is provisioned empty on the target (`--remote repo=url` links one the
  owner pushed instead) — repo history can be large and is moved with git itself. Live state (in-progress and waiting
  tasks, inbox, events, deployments, usage, sessions) stays on the source, and the imported project arrives paused.
- **2026-12-05 — Pull-request integration and issue sync (task VM-21).** Polled, not webhook-driven: the sync runs
  every `git.poll_minutes` (the existing remote-poll knob) and on `POST /projects/:id/git/sync`, so it works before
  Gitea webhooks (VM-14) exist; webhooks will trigger the same pass. Review comments become task **notes in the
  handoff** (plus a `git.comment` event per task), not inbox items: the owner wrote them, and the handoff is what the
  next run reads. Tasks behind an open pull request wait (`waiting`, `waiting_on` = PR URL) instead of sitting in
  `review`, where a test run would verify `merge_to` without the work; "request changes" or an unmerged close sends
  them back to `ready`, and the reworking run's pull request supersedes the old one (closed with a comment) rather than
  pushing onto the old branch. Issues closed in the provider cancel only tasks nobody started. The
  `IntegrationStrategy` extension point stays unimplemented as a class: the strategy is a repo field the merge service
  reads, which keeps one merge queue per project.
- **2026-12-05 — Gitea webhooks (task VM-14).** The receiver lives outside the route contract (a plain Fastify route
  with its own raw-body parser) because the HMAC covers the exact bytes Gitea sent; it is public and trusts only the
  signature. Webhooks do not carry the work themselves: issue and review events just schedule the VM-21 sync pass (2 s
  coalescing), so polling and webhooks share one code path and a missed delivery is healed by the next poll. CI
  failures file tasks only for merge branches (one open task per repo, branch and check) and become notes on pull
  requests VibeMachine opened; failures on other branches are ignored rather than flooding the backlog. Hooks are
  installed explicitly (`vibem git webhooks install`), not on every repo change, because the URL Gitea must reach is
  installation-specific. Gitea's `status` payload names no branch, so the branch is the watched one whose head is
  the commit; Gitea 1.22 never sends status webhooks (1.23+ does; the IT checks it with `VIBEM_TEST_GITEA_IMAGE`).
- **2026-12-05 — GitHub and GitLab API providers (task VM-16).** Both run without per-run tokens: GitHub cannot mint
  repo-scoped tokens from a personal access token (only a GitHub App can), and GitLab project access tokens are one
  per project and a paid feature on gitlab.com; the Gitea regular-mode path (VM-178: the node pushes with the provider
  token, runs read through the master's read proxy) already gives runs no credential, so it is reused instead of a
  GitHub App setup. GitHub merges move the branch ref when it fast-forwards and use the merges API otherwise, both
  synchronous; GitLab has no "move a branch" API, so its merges go through a merge request and follow the project's
  merge method (a merge commit by default) — the owner picks fast-forward in GitLab if they want a linear history.
  GitHub branch protection uses one repository ruleset rather than classic protection, because rulesets apply to
  branches that do not exist yet (the merge branch of a fresh repo). Webhook receivers for both stay out of this
  task: PR mode and issue sync already poll.
- 2026-12-05 (task VM-61): **published images come from GHCR, built natively per architecture in GitHub Actions;
  amd64 is verified there.** `.github/workflows/images.yml` builds `images/vibemachine` and `images/vibemachine-run`
  on GitHub's amd64 (`ubuntu-24.04`) and arm64 (`ubuntu-24.04-arm`) runners — no QEMU, so rule 4's "images are built
  natively" holds — and publishes `ghcr.io/vibemachine-hq/vibemachine` and `ghcr.io/vibemachine-hq/vibemachine-run`
  as multi-arch manifests with the built-in `GITHUB_TOKEN` (no stored secret). Tags (`scripts/image-release.mjs`):
  `sha-<8 hex>` for every published build, `main` for a push to main, `vX.Y.Z` + `latest` for a git tag equal to
  `v` + package.json's version (a mismatched tag fails the run; a pre-release such as `-rc.1` never moves `latest`).
  Each per-arch image is pushed untagged by digest, pulled back by that digest on its own architecture and
  smoke-tested (`scripts/image-smoke.sh`: labels, master health and `/version`, tools; the run image through
  `scripts/run-image-smoke.sh`); only then the merge job tags the manifest, so a tag never points at an untested arch.
  OCI labels carry `source`, `revision` (the commit) and `version` = the build identity `<version>+<short sha>` of
  `scripts/build-info.mjs` (the same value `/version` reports, VM-533), plus SBOM and provenance (mode=max)
  attestations. Pull requests touching the images build and smoke-test both arches without pushing; forks never push.
  Since the owner's machines are arm64, the CI smoke is where amd64 images get their regular check. `GITHUB_TOKEN`
  cannot change a package's visibility: the owner makes each package public once in its GitHub settings (the
  workflow warns while an anonymous pull fails). Deploying from these images is VM-62.
- **2026-12-05 — `test_max_hours` counts from the oldest untested work (task VM-771).** The owner's "test every 2 h"
  means untested work is never older than 2 h, not a test every 2 h of wall clock. The time trigger now counts from
  the end of the oldest dev run that ended after the last test run started, and only ended dev runs count as work to
  test (`devRunsSinceTest`, also for `test_every_runs`): a running dev run has produced nothing yet. Before, after an
  idle gap longer than `test_max_hours` the first dev run that merely started made a test due at once, and with
  `concurrent_test` off every other stream waited for that run and then for a test with one run to verify. A dev run
  that started before the last test and ended after it now counts too (its work was not in the tested tree).
- **2026-12-05 — The TLS proxy is an override file, not a profile in `docker-compose.yml` (task VM-13).** Caddy has
  to sit at an address the master trusts for `X-Forwarded-*`, which needs a network with a fixed subnet that the
  master joins; a profile cannot make the master's network membership conditional, so with a profile every install
  would create that subnet (and could collide with the host's networks) even without the proxy.
  `docker-compose.proxy.yml` adds the network, the master's membership and `VIBEM_TRUSTED_PROXIES` only when it is
  used, and the proxy service joins the `master` profile. TLS stays out of the master: Caddy terminates it (internal
  CA by default, Let's Encrypt with an e-mail), the master keeps deriving the cookie's `Secure` flag from
  `request.protocol`, and login rules are unchanged (password always, trusted networks by the real client address).
- **2026-12-05 — GitHub and GitLab webhooks (task VM-781).** One receiver class serves `/webhooks/gitea|github|gitlab/
  :project` with the same per-project vault secret and the same handling (sync pass for issue/review events, CI
  failures → notes or merge-branch bug tasks), so only authentication and payload reading differ per kind. GitLab does
  not sign bodies — it sends the configured secret token in `X-Gitlab-Token` — so the token is compared in constant
  time (both sides hashed first) instead of an HMAC. GitLab CI failures come from `pipeline` hooks (one per pipeline,
  failed jobs listed) rather than `job` hooks, which would note every failed job separately; GitHub keeps Gitea's
  `workflow_job` + `status`. Push events stay unsubscribed for all three kinds (repo events go through sync, and the
  receivers publish no `repo.pushed`); `push_events` in the capabilities means "the server notifies the master".
- 2026-12-05 (task VM-24): **config as code: git edits carry a controller's rights; owner-only parts need the owner's
  answer.** Runs commit to the workspace repo and their branches are merged automatically, so whoever can steer a run
  could otherwise edit `.vibemachine/project.yaml` to add a script automation, change a deploy action or lift a
  security setting — all owner-only through the API. A file edit is therefore applied with a project controller's
  rights; one that touches automations, environments or owner-only settings raises an inbox item and is applied only
  when the owner answers it. Conflicts are three-way against the last document both sides agreed on (stored per
  project), so formatting-only edits change nothing and a sync never loops. The sync needs a provider that can read a
  file: `GitProvider.readFile` was added (Gitea contents API, built-in `git cat-file`); projects whose workspace repo is
  an external remote do not sync (status `error`). Milestones removed from the file are not deleted (deleting
  milestones re-files tasks; the next commit restores them in the file).
- 2026-12-05 (task VM-777): **project templates reuse the config-as-code shapes and apply as the owner; danger
  settings and MCP definitions are not copied.** A template bundle stores automations and environments in the shapes
  of `.vibemachine/project.yaml` (VM-24) rather than VM-23 archive rows: archive rows carry ids, versions and
  timestamps a template must not have, while the file shapes are already validated, id-free and human-editable.
  Templates are owner-written (`POST /templates`, save-as-template are owner-only), so applying one at project creation
  creates its automations and environments with the owner's rights even when the global controller creates the
  project. Saving never copies danger switches, `full_access`, `test_machines` or `host_root_setup`: a template is
  reused for unrelated projects, and machine access must be granted per project. Project-scoped MCP server definitions
  stay out (catalog names are unique per master); the `mcp` selection of the config travels, and a selection this
  master cannot satisfy is skipped with a note instead of failing the project.
- **2026-12-05 — GitHub mirror failures surface at once (task VM-59).** A public mirror that silently falls behind is
  worse than a noisy one, so a `mirror_push` job that fails for good raises its own `health` item
  (`mirror:<repo id>:<mirror>`) right away instead of waiting for the three-failure job crash loop; the next
  successful push to that mirror resolves it. Job errors name the step and keep git's `remote:` lines (GitHub's push
  protection and ruleset messages explain themselves there) plus a hint by pattern. Pushes stay non-forced: a mirror
  that someone pushed to needs a human, not an overwrite. The push time limit is 30 min (was 10) for the first push of
  a long history from a small host. Test fixtures no longer carry token-shaped literals (`glpat-…`, `ghp_…` built at
  runtime or replaced by `fake-…-token-for-tests`) so GitHub push protection has nothing to match in new commits;
  the setup is in `docs/PUBLISHING.md`.

- **2026-12-05 — Merge tasks filed during a merge run wait for the next one (task VM-787).** Supersedes the VM-327
  line that a merge run takes merge tasks filed meanwhile through `vibem next`: the run's read credentials and refs
  cover only the branches that existed at its setup (VM-237), so it could not fetch the new branch and had to reopen
  the task and ask for a fresh merge run through the inbox. `vibem next` of a merge run now skips merge tasks created
  after the run was queued; the scheduler still starts no second merge run beside it and starts the next one for them
  once it ends. Refreshing credentials for a running session was the alternative and stays open if waiting turns out
  too slow.
- **2026-12-05 — Provider push webhooks publish `repo.pushed` (task VM-784; revises the push part of the VM-781 entry).**
  Automations on `repo.pushed` fired only for generic remotes (the poller), although provider repos advertise
  `push_events`. The installed hooks now subscribe to pushes (Gitea/GitHub `push`, GitLab `push_events`; tag pushes stay
  off) and the receivers publish the poller's event with the same skips. Two differences from polling: a delivery can
  arrive before the master has recorded the `run.merged` of the merge that caused it, so the own-commit check runs
  about 5 s after the delivery (answered 202 at once); and VibeMachine's own file commits through the provider API
  (`config.synced`, `memory.exported`) count as own commits too (also for the poller), so config-as-code and memory
  exports do not trigger push automations. Existing hooks get the push event on the next `vibem git webhooks install`.
- **2026-12-06 — Repos "machine account · token ok · Re-issue token" fitted to per-run tokens (task VM-795).** The
  mockup assumed one long-lived project token. Since task 238 runs get scoped tokens of the project's machine account
  at start and lose them at the end, so there is no token whose state could be "ok". The Repos page shows the account
  (exists or not yet, live runs holding tokens, a token count where the provider can tell without side effects) and
  "Re-issue tokens" deletes the account with every token it holds (`revokePrincipal`); the next run recreates it.
  Revoking only the tokens was the alternative, but on Gitea that resets the account password to list them, and
  deleting the account also drops stale collaborator grants. Refused while runs are live, so a re-issue never breaks a
  running session. Read-only status never resets a password (Gitea token counts stay unknown). The owner plans to
  rework the integration foundations (2026-12-05), so the provider side is one optional `machineAccount()` method,
  easy to replace.
- **2026-12-06 — Integrations spec: the choices the owner left open (task VM-816, SPEC §17.44).** (1) An integration
  has `kinds[]`, not one kind: the roles a provider fills with one credential are one row, shown under each kind's
  tab, so a GitLab token is entered, tested and rotated once. (2) Roles are owner-only config keys
  (`integrations.roles.*`, global → project), because re-pointing a repo host, registry or notification channel moves
  code, images or approvals; a separate project-roles table was the alternative, but the config layers already give
  effective value + source and history. (3) Kind-specific state stays in its own table keyed by the integration id
  (accounts keep the **same id**, so runs, usage and `limits.*` stay valid); one wide table would mix account usage
  windows with webhook secrets. (4) Migrated records keep their names (`gitea`, `builtin`, `webpush`, `ntfy`,
  `telegram`) so `notifications.routes` and other config values need no rewrite. (5) Old tables and keys are not
  dropped in the migrating release, so rollback is the previous binary on the pre-migration backup (VM-858). (6) Agent
  access is a typed op catalog per adapter (`POST /integrations/:id/ops/:op`) from which CLI and MCP tools are
  generated (CLI first, VM-801), scoped to the project's own resources and the run type's permissions, every call
  audited. (7) The MCP toggle prefers a master-side proxy; a server that needs the token in the container gets a
  short-lived per-run token after an owner warning, never the integration's own credential. AI credentials in the
  container (the provider CLI needs them) remain the documented exception. (8) "Integration" the entity is distinct
  from the repo's integration strategy (§17.13), which keeps its name. (9) Generic git remotes stay per-repo URLs
  with a credential (VM-833), not integrations: they have no API to detect or health-check.
- **2026-12-06 — One tool list: the choices decision 71 left open (task VM-871, SPEC §17.32.1).** (1) The project
  list is a new key `tools.project` (effective per project, `tools.require` becomes its alias), not a project-layer
  `tools.preinstall`: config arrays are replaced whole across layers, so a project value of `tools.preinstall` would
  hide the node-wide list in the effective config. (2) Only the owner's (and the global controller's, which may already
  add custom entries) adds create custom catalog entries; a project controller or an approved agent request lists
  `nix:<attr>` in the project list, because the catalog is global and owner-curated. For the same reason project lists
  migrate to `nix:` entries, while the owner's `packages.shared` migrates to custom entries as the owner asked. The
  agent allowlist `packages.catalog` stays its own list: the seed catalog has 26 `nix` tools the default allowlist
  lacks (trivy, semgrep, dotnet-sdk, …), so "catalog = the tool catalog" would let agents add them unasked. (3) The migration is an owner action (dry run, then apply), not an
  automatic upgrade step; until it is applied the legacy lists are unioned into the derived profiles, so neither the
  upgrade nor the migration can remove a package (apply refuses a profile that would shrink). (4) `tools.preinstall`
  grows to 500 entries, the size of `packages.shared`. (5) `POST /tools/list {add, remove, project?}` does the
  resolve-and-patch in one audited call, so the CLI and UI do not create the custom entry and patch the list in two
  steps.
- **2026-12-06 — Ordered lanes (task VM-863).** The owner asked for a strict order inside a lane instead of depends_on
  chains (which misuse dependencies). The lane's explicit task list is the order (no second list): `ordered`,
  `order_policy` (`stop` default, `skip`) and `wait_for_merge` are lane fields, and the order walk lives in
  `tasks/next` so the scheduler, `vibem next`, idle reasons and the manual start all see the same task. "Unfinished"
  for dev means not done, cancelled, verified or in review — review/test never hold the next dev task, as asked;
  `wait_for_merge` reuses the test sessions' "work not on the merge branch yet" check (VM-529) and holds the lane
  regardless of the policy, since the next task builds on the merged branch. A container's subtasks take its place
  and filter matches follow the list, so filters and subtasks keep working in ordered lanes. Positions in order edits
  name a neighbour task (`before`/`after`) rather than an index, so concurrent edits do not shift each other.
- **2026-12-06 — Permissions foundation: shipped defaults are today's rights; permissions.* is a strict owner key
  (task VM-897, part of VM-864).** VM-864 says the defaults are the VM-803 target matrix and that the upgrade keeps
  today's behaviour. The targets are not built yet (VM-878..888), so the catalog ships today's measured rights and each
  of those tasks flips its own default as it lands — the two statements hold at every step. `permissions` joins the
  strict owner keys (with `controllers.*`, `host_root_setup`, `full_access`): `allow_all` and danger mode do not open
  it, so a prompt-injected controller cannot grant itself or a run anything. Inside a layer the most specific key wins,
  across layers the higher layer wins even with a wildcard, so a project can narrow (or widen) everything for its runs
  with one `*`. Presets are documents written into a layer (a version-checked merge patch that replaces the role's
  document), not a separate field, so the stored config always shows what is in force. The catalog lives in a zod-free
  module exported from `@vibem/shared/light` because the CLI must not load zod at startup.
- **2026-12-06 — Permissions enforcement: explicit layer values decide, the default keeps the proven-equal check
  (task VM-898, part of VM-864).** Every run/controller route maps to one capability, and the services resolve the
  finer ones (task actions and fields, inbox, sibling runs, other projects, Docker images, git proxy, config security
  keys). A layer's explicit allow opens past the route scope and the service rule; an explicit deny or `ask` refuses
  with 403 `permission_denied`. With no layer value the existing check runs. The alternative, deciding only by the
  resolved value, would make a wrong catalog default silently change rights on upgrade. Here the route map test
  asserts default ⇔ scope for every mapped route and role, so the default *is* the setting, and the VM-803 probe matrix
  is identical before and after. To make that equality hold, the catalog defaults were corrected to today's rights
  (`tasks.start` denied to test runs, `nodes.read` denied to the project controller, `accounts.read` and
  `integrations.edit` the global controller's). Capabilities were added for routes the foundation had not covered
  (memory edit/state, milestones, repos, environments, node inspect/manage/test machines, global config read/write,
  automations, schedules, skills, tools, project management, system). An explicit deny beats `controllers.allow_all`,
  the standing rights and the security switch, because the owner's most specific statement wins. Confirmations of
  destructive calls, the other run-locked task fields and `permissions.*` stay outside any grant.
- **2026-12-06 — Permissions 'ask' is the confirmation flow, not a deferred replay (task VM-899, part of
  VM-864).** The task text suggested answering 202 and having the master carry the call out once the owner approves.
  A replay by the master would act with a run token that may have expired by then, and the caller would never see the
  result or the error. Instead `ask` reuses the destructive-call confirmation (task 147): 409 `confirmation_required`,
  an owner-only `confirm` approval card, then the exact repeat with `X-Vibem-Confirm` runs once. Runs and controllers
  already handle this flow (CLI `--confirm`, MCP `confirm`), and its fingerprint, one-use and 24 h expiry rules carry
  over. Capabilities resolved inside services cannot be seen by the guard before the handler runs. So the guard lets
  a header with a valid approval of exactly this call mark the request as approved (AsyncLocalStorage), and a
  service's unapproved `ask` throws an error the guard turns into the card. `controllers.allow_approvals` does not
  skip an `ask`: it opens destructive confirmations, and `ask` is the owner's explicit per-capability choice.
- **2026-12-06 — Permission expiries are a sibling key; a run's permissions are a dispatch stamp (task VM-900, part
  of VM-864).** Expiries live in `permissions_until.<role>` (key → ISO time) beside `permissions.<role>` in the same
  layer, not inside the role document. The document stays a plain allow/deny/ask map that presets and the merge patch
  replace as a whole. The resolver drops expired keys at once, so there is no window until the sweep runs, and the
  sweep keeps the stored config honest and audited. The run snapshot goes into `Run.stamps` (the run's
  facts-at-start, no migration). It holds the role and the two layer documents, not the resolved values, so the
  display explains layer and key like the live view. "Fixed at its start" is applied literally: a deny the owner adds
  mid-run does not reach a running run. Stopping the run is the immediate lever, which keeps a run's rights
  predictable for the agent. The dangerous-grant check compares the effective values before and after the patch
  rather than the keys. A wildcard (`*: allow`, `nodes.*`) counts, and narrowing never asks.
- **2026-12-06 — CLI list flags, paging and the controllers' MCP default (task VM-854; follows the VM-801 decision).**
  Repeated single-value options used to keep the last value silently (`task ls --status ready --status backlog` listed
  backlog only). The list shorthands (`--status`, `--mode`, `--type`, `--urgency`, `--kind`, `--tag`) of task, run,
  inbox, job and memory lists now take repeats and comma lists (one value → the endpoint's shorthand, several →
  `filter[field]=a,b`), `task ls --open` lists every status but done/cancelled, and any other single-value option
  given twice with different values is a usage error. Paging: the hint stays on stderr and now says `use --all`; the
  page size and the non-TTY behaviour stay as they are, because agents' tool output is never a TTY and an implicit
  `--all` would undo the 25-item agent page (token economy) for every list. `task set -m` goes with any edit (a note
  in the history; status still needs ≥ 10 characters). `config get` without a project reads the global layer (the
  global controller has none); writes still need `--project` or `--global`. `artifact add -p <slug>` attaches to a
  task outside the run's project (as `task attach`). MCP: tools were already generated from the route table the CLI
  calls; a parity test now pins it (explicit exclusions), and controllers/chats get only the structured-write set by
  default (≈ 3.7k instead of ≈ 12–16k tokens) — the owner widens it per mode in `vibem_mcp.tools.<mode>`.
- **2026-12-06 — CLI/API compatibility policy (task VM-862).** The CLI is the agents' primary interface (VM-801), so its
  machine output is a contract: the `--json` output of task/run/inbox/memory/node/config's main commands has versioned
  JSON Schema baselines (`packages/cli/contracts/<command>.v<n>.json`, the route responses) and a contract test that
  runs each command against a test master and refuses breaking schema changes (removed field, field that may now be
  missing or null, other type). New fields and new enum values are additive: consumers must ignore unknown fields and
  tolerate unknown enum values (otherwise every API addition would be a new version). Human output and stderr messages
  may change. Deprecation window: at least two releases and 60 days, whichever ends later; one `Deprecation` entry
  type for CLI commands, options and API routes drives the CLI warning (stderr, never stdout), the `Deprecation`/
  `Sunset` headers (RFC 9745/8594), OpenAPI `deprecated` and the MCP description; a guard test checks the window and
  that `docs/COMPATIBILITY.md` lists every entry with its dates. No interface alias is deprecated today; the
  integrations migration (VM-819) uses this for its aliases. Header-based warnings in the CLI were the alternative,
  but the CLI already ships the route manifest, so it warns before the call without parsing response headers.
- **2026-12-06 — Mirror pre-push scan: where it runs and how it is answered (task VM-869).** (1) The scan runs in the
  `mirror_push` master job on the master-side fetch cache, not on a node: the cache already holds the branch and the
  mirror's heads, and a node job would add a round trip for a few seconds of work; the master image therefore ships a
  pinned gitleaks (8.30.1, MIT, sha256 per arch) and a master without it fails closed (`gitleaks-unavailable`
  finding, answerable with Allow this once). (2) The range is the tip `--not` every mirror head the cache has, not just
  the mirror's copy of the branch, so a first push of a new branch does not rescan history the mirror already has.
  (3) Findings use a new internal gate `mirror_scan` (like `confirm`: raised by the master only, answered by the owner
  only, not opened by `allow_approvals`), because "allow once" and "false positive" decide what becomes public; a
  `health` item would have no actions. (4) A blocked push is a job failure marked `permanent` (new: `err.permanent`
  skips the retries) — rescanning the same commits cannot change the answer. (5) Under `push_public` the scan runs
  before the approval (a scan-only job), so the owner approves a known-clean range; approving scans again because the
  branch is pushed as it is then. (6) False positives go to the project config `mirrors.scan_allow` (owner-only key,
  audited as `config.changed`) rather than a commit, since VibeMachine never commits to the repo on its own; a
  `.gitleaksignore` in the repo is honoured too and this repo carries one for its 22 known fake fixtures. (7) Denied
  path defaults avoid `core.*` (it would match `core.ts`): `core`, `core.[0-9]*`, `*.pem`, `*.p12`, `*.pfx`,
  `id_rsa`, `id_ecdsa`, `id_ed25519`, `.env`.
- **2026-12-06 — Review gate: tasks a run filed are its own (task VM-881).** The gate exempted only `run.task_ids`,
  so a flaky test a dev run filed and fixed sat in ready (409 `review_queue_full` on start) until a controller moved it.
  A task with `created_by` `run:<id>` now counts as that run's own for the gate only (deadline and pause checks are
  unchanged); a task another run filed is still refused. `POST /tasks/:id/review` from `ready` is allowed for such a
  task (start + review, two task events) because the fix is already committed; for every other task review still
  needs `in_progress`.
- **2026-12-06 — Tool migration drops a project layer's `packages.shared` (task VM-916).** The config API accepted
  `packages.shared` on a project layer, but only the global layer's list feeds the shared profile, so the copy did
  nothing, and `vibem tool migrate` left it behind while saying nothing was left. The migration now drops it from
  project layers without moving it (moving it into the project's tool list would install packages that were never
  installed). It leaves that layer's tool lists alone (a fresh `tools.project` would freeze what the project inherits),
  and the CLI names the reason. Refusing the key on project layers is left to the legacy keys' deprecation.
- **2026-12-06 — A dependency in review unblocks only once it is merged (task VM-923).** Task 532 let `review`
  dependencies unblock dev and test work on the grounds that "the dependency's run branch is already merged". That
  holds only once the run has ended and its post-run merge went through. A run that puts a task into review and keeps
  working holds its branch until it ends, and a conflicting branch waits for a merge task and the merge run after it.
  Meanwhile `vibem next` handed out dependent tasks whose base was not on main (VM-817 while VM-816's run was still
  working). The rule is now: `review` counts for dev/test once the dependency's work is merged, by the same test as the
  test-run queue (VM-529 `unmergedReview`: newest non-test run not active, a lost run salvaged), plus the conflict
  merge task the post-run merge adds to the dependency (`verified`/`done`, or `review` with its merge run ended). The
  asking run's own tasks are exempt (its branch has their work). Not done: tracking the post-run merge itself (a few
  seconds after the run ends, before the node has pushed), which the VM-529 rule also leaves out.
- **2026-12-06 — Project controllers read nodes and their project's images (task VM-815, owner answer to VM-801
  Q4).** The owner chose "open only what runs already read": `nodes.read` (`GET /nodes`, `/nodes/:id`, `vibem node
  ls|show`) is now a project controller default and the route scope is `O C R`; the VM-898 correction that denied it
  is reverted by this answer. Node logs, history, inventory, devices and tools (`nodes.inspect`) and accounts stay the
  global controller's, and every node write stays refused. `vibem image ls` (and `container ls`, `volume ls`) needs
  the inventory, which lists every project's and unmanaged objects, so instead of opening `nodes.inspect` the CLI
  falls back on a 403 to `GET /projects/:id/containers` of `$VIBEM_PROJECT` (already open to controllers) and says so
  on stderr. Decision 61 is unchanged: the project controller's MCP tool set still has no `nodes` group; the CLI is
  the primary interface (VM-801).

- **2026-12-06 — Every run type reads its project's repos through the master's proxy (task VM-804).** The read proxy
  (VM-237) served only Gitea regular mode, with a repo list fixed at session start. On a project whose repos are
  generic remotes with a vault credential (the dogfooding install) no run could `git fetch` at all: the credential is
  node-only and the container got nothing, which is why merge runs and controllers could not see branches other runs
  pushed later (artifact detours, VM-787). Now every run type gets a proxy read token whatever the provider, and the
  proxy resolves the repo per fetch: own project for every run, every project for the global controller (owner
  decision 2026-12-06), 404 for anything else. Kept from VM-237: the session env names (`VIBEM_GIT_TOKEN` still
  carries the proxy token when the provider issued none, so older nodes keep working), the flat `/git-proxy/<name>.git`
  path, no credential in the container. The proxy token lives as long as the run (revoked at run end, re-issued on
  resume) rather than being short-lived and refreshed: a fetch needs no API round trip and the token never outlives
  the session. Repos with per-run provider tokens keep fetching directly from the provider; only node-only remotes are
  rewritten to the proxy. `vibem repo clone/fetch` build the proxy URL from `VIBEM_GIT_PROXY_URL` (set by the node) or
  `VIBEM_API` + `/git-proxy` (older nodes) and store an env-reading credential helper, never the token. Each proxied
  fetch is a master log line (run, project, repo, scope), not an event: fetches are frequent and carry no decision.

- **2026-12-06 — Agents push their run branch through the master's proxy, checked in plain JS (task VM-806).** The
  owner chose proxy-enforced pushes to the own branch (option 2 of 3) and confirmed one branch per run. The master
  image has no git binary, so the proxy parses the receive-pack request itself: ref commands, then the pack (deltas
  resolved within the pack; a thin delta on an object the upstream has is judged by its result size and its literal
  inserts). Force is "the new commit does not reach the old one through the pushed commits": exact for every normal
  push, and a push that only moves the branch to a commit the upstream already has (no pack) is refused as well — the
  agent can merge instead. The old value itself is checked by the upstream's receive-pack (stale values fail there).
  Secret checks use only the distinctive token shapes of the transcript redaction rules: the broad ones (URL
  passwords, `*_TOKEN=` assignments, 40-hex next to `token`) match ordinary code and this repo's own tests, and a
  refused push only delays sharing (post-run git still pushes the branch, with its own VM-675 size guard). The push is
  buffered in memory up to `git.push_max_mb` (200 MiB default) to check it before anything reaches the upstream.
  The token is the VM-804 proxy token (same lifetime, revoked at run end), not a second one: one secret in the
  session, and the grant names the one branch it may push.

- **2026-12-06 — The git proxy limits pack transfers, not requests or runs (task VM-857).** Measured on the run node
  (amd64, `scripts/git-proxy-load.mjs`, the vibe-machine repo: 29.8 MiB pack, 2375 commits; 1/4/8 parallel full
  clones): the proxy process grows by 36–56 MiB however much it moves (8 clones = 240 MiB through it) and uses 10–13 %
  of one core, because fetches were already piped with backpressure; only pushes are held in memory (VM-806, ≤
  `git.push_max_mb`). The cost is upstream: with the built-in provider (git on the master) 8 unlimited clones peaked at
  485 MiB in `git` processes, 303 MiB with 4 slots, and the 8 clones finished sooner (8.0 s against 10.3 s). So the
  limit is on pack transfers (`POST …/git-upload-pack|git-receive-pack`, default 4 at once, 50 waiting, 10 minutes
  of waiting, 30 minutes per operation); ref advertisements stay free (cheap, and a slot cannot be held across git's
  separate requests). It is master-wide (global layer only): the master's memory is one budget, whichever project
  asks. Per-run caps were left out: runs clone their few repos one after another, and the queue is fair in arrival
  order. Git's smart HTTP has no way to show progress before the pack, so a waiting clone just waits; the clear
  message comes once the queue is full or the wait is over. Git prints a `text/plain` error body only for a failed
  ref advertisement (a failed POST is just "RPC failed; HTTP 503"), so a full queue already refuses there with 503,
  and a pack request is refused with git's own `ERR` packet (HTTP 200, like VM-806's push refusals), which git prints
  as `remote error: …` in protocol v0 and v2.

- **2026-12-06 — The run clones its repos in its own container, from a plan, with full clones (task VM-951, VM-805).**
  The clone step is a plain-Node script in the run image, run by the entrypoint before the command. It is not node
  code that runs git in the session dir: the owner wants each run to clone with its own read credentials (VM-805),
  and the node's git would use the node's. The node only writes a plan into the read-only meta dir, so the run cannot
  change what is cloned or which credentials are asked for. Progress comes back as stderr markers, like the OOM and
  pids reports (VM-368, VM-758), so no protocol change: the master sees the existing `workspace` step. Full clones,
  because the measured cost is small (29 MiB / 2–3 s for the largest repo), and partial clones would make later
  `git log`/merge-base fetch blobs through the proxy one by one. A failed clone has its own exit code (86) and the run
  fails at start with git's whole error and a hint, not later at the first git command.

- **2026-12-06 — The clone step runs in a first container of the run; the node finishes the session on the clone
  (task VM-952, VM-805).** VM-951 put the clone in the run image's entrypoint, but the node reads the checkout before
  the agent's container exists: rule files, worktree context (repo map, code search) appended to the prompt, the
  project image built from `.vibemachine/`, host setup scripts, the fetch report. Cloning only in the agent's container
  would have dropped those. So the node starts the run image once with `argv true` and the run's mounts, secrets and
  network policy (`<run id>-clone`), lets the entrypoint clone from the plan, then runs `afterClone` and starts the
  agent's container, which finds the repos and keeps them. The clone still happens in a container of the run with its
  own read token, which is what the owner decided. The node only reads the clone (hooks/fsmonitor off), as it read the
  session repos before. Costs one extra container start, about a second. Not done: a node-side clone (it would use the
  node's credentials) or the clone only in the agent's container (it would lose the features above). Interim: SSH
  sessions keep the mirror path (VM-954 until VM-961), and post-run git still stages through the mirror (VM-953). A run
  image without the clone step falls back to the mirror path, so a newer node with an older image keeps working.

- **2026-12-06 — Post-run git stages in a repo per session, merges in a repo per merge (task VM-953, VM-805).**
  Pushing through the master's proxy (VM-806) was the other option, but the node's push is the gate that never lets
  a run's credentials push: it uses the node's own push credential, checks file sizes and core dumps against the
  remote's branches and pushes only to the record URL. Moving that into the proxy would change who pushes. So the
  node keeps pushing, from a bare repo inside the session dir instead of the shared mirror: nothing outlives the
  session, parallel sessions share no lock, and a salvage after a node restart finds it with the session. The first
  import copies the session's history (a full clone, ~30 MiB for the largest repo); the remote fetch before a push is
  then incremental. Node merges fetch into a throwaway repo (a clone's cost, 2–3 s, VM-805 measurements) for the full
  history the merge base needs. The shared mirror stays only as the file browser's copy (refreshed after pushes,
  best effort, a failure never fails a push) and for SSH sessions until VM-961. VM-955 decides whether to keep it.

- **2026-12-06 — A paused project stops only automatic run starts (owner decision, task VM-939).** Reverses the part
  of VM-95 that gave runs of a paused project no new task, and VM-160's refusal of manual work runs. Found when a
  design run finished VM-928 after the owner paused the project: its `task start` was refused with `project_paused`,
  and the controller's start + review moved the status without the design review item (only a design run's review
  created it). Now `RunService.start` refuses with 409 `project_paused` only for the automatic actors (`scheduler`,
  `system` for OOM retries, `schedule:*`, `automation:*`); the owner, controllers and runs start any mode by hand. The
  task API no longer checks the pause, so active runs claim, finish and send tasks to review as usual. A design task
  sent to review by the owner or a controller gets the same design review item as from its design run (naming the
  task's newest design run, if any); a dev run reviewing a design task still goes to tests. An OOM retry counts as an
  automatic start: a paused project does not restart a killed run by itself.

- **2026-12-06 — Sleep is the existing idle state, on demand (task VM-957, part of VM-950).** The owner asked for a
  Sleep that stops a controller/chat container and frees its node without losing context. An `idle` session already
  does that: its container is gone, placement counts only queued/starting/running runs, no run holds an account slot,
  and the next message resumes it with `--resume`. So Sleep is not a new run status but a `run.control` action (`sleep`,
  node protocol 38) that fires the node's idle let-go now — after the current turn when one runs — and the UI calls idle
  sessions "sleeping". The fixed 30-minute idle time became `sessions.auto_sleep_minutes.{controller,chat}` (default
  30; 0 = never; at least 5, the shortest prompt-cache time). The Sleep button is left out of the narrow phone status
  bar, where it clipped the session state; phones rely on auto-sleep and the CLI. Wake-ups and background jobs of a
  sleeping session (VM-958) and waking when the node or account is gone (VM-959) are separate tasks.
- 2026-12-06 (task VM-817, integrations core): adapters register as extension kind **`adapter`** (`integration` was
  already the merge strategy), named by provider. A provider of the §17.44.2 table without an adapter on this master can
  still be recorded (the migration VM-819 and later milestones need the rows); its Test answers "no adapter" and it gets
  no health checks. The dry-run test is `POST /integrations/test` with the create body (nothing stored, a pasted value
  is used in memory only). Until project roles exist (VM-818) the periodic health check covers every enabled
  integration with an adapter. Check results (health, capabilities, last test) do not bump `version`, so a running
  check never turns the owner's pending edit into a version conflict. Integrations are not in the entity history yet
  (§17.18 covers tasks, projects, milestones, config, skills, environments); the events are the audit trail. The
  `builtin`/`webpush` rows of §17.44.1 are created by the migration (VM-819), not by this task. The new config section
  `integrations` is owner-only as a whole (roles route credentials and approvals). A failing integration's health item
  has urgency `normal`.
- 2026-12-06 (task VM-858, migration safety): infrastructure changes are **data migrations in code**
  (`packages/master/src/db/data-migrations.ts`, table `data_migrations`) run at master start after the SQL migrations,
  each in one transaction with its record. One marked `infrastructure` needs a full backup first (written by the master
  into `backups.path`, path recorded); no backup = refused and the master does not start (in-memory test masters are
  exempt). The dry run copies a database (`--db` = a copy of production), applies schema and pending data migrations to
  the copy and diffs the migrations' declared tables by primary key, masking `*_enc`/`*hash` columns. Rollback =
  restore of that backup with the master stopped (`vibem-master migrate rollback <id>`) plus a `rolled_back` record so
  the same binary does not re-apply it; `migrate retry <id>` releases it. "Dev before prod" stays a runbook step: the
  deploy scripts are installation-specific (private companion repo).
- 2026-12-06 (task VM-819, integrations migration): the git, registry, notification and account code keeps reading the
  **legacy records** until M14–M17 move the adapters, so the migration is a mirror plus a bridge rather than a move.
  (1) `syncLegacyIntegrations` derives rows from the legacy records (keyed by `migrated_from`) and the roles from the
  legacy settings, and keeps a fingerprint per legacy record and per pinned role in `integration_legacy_state`: a value
  is re-applied only when its legacy source changed, so a rerun is a no-op, owner edits through `/integrations` stay,
  and a migrated row the owner deleted is not recreated while its legacy record is unchanged. The data migration runs
  it once (backup first); the app re-runs it at start and after old-path writes, only while the migration is recorded
  as applied (a rolled-back migration stops the mirror and the bridge). (2) Writes on `accounts`/`git_providers` rows
  go through `AccountService`/`GitProviderService` (same checks, same events), and creating a `claude`/`codex` or
  `gitea`/`github`/`gitlab` integration creates the account / provider; rows mirrored from settings (ntfy, Telegram,
  external registry) answer 409 `legacy_setting` until their adapters exist rather than drifting from the setting the
  platform uses. (3) Global roles the owner changes are written back (repo_host → default provider, notify →
  `notifications.channels`, registry → `registry.*`); project roles are not (projects keep their provider, decision
  59; a project registry/notify override stays the legacy override). (4) Headers follow VM-862 (`Deprecation:
  @<time>` per RFC 9745 + `Sunset`) plus `Link: rel="successor-version"`, instead of `Deprecation: true`. (5) Deprecated
  now: git provider CRUD/default and account create/delete (routes, `vibem git provider ls|add|set|rm|default`,
  `vibem account add|rm`); not deprecated: account reads and `PATCH /accounts/:id` / `account ls|show|set` (kind state
  stays in the account table) and every test route (`git provider test`, `registry test`, ntfy/Telegram test) until
  integration Test has their adapters. A deprecated command prints its own one line; the routes it calls do not warn
  again. (6) Mapping details: plugin git providers keep their name as provider; an account's `kind` goes to
  `settings.account_kind`; a gitea registry's differing namespace/username/secret/pull secret become
  `settings.registry_namespace`, `auth.username`, `auth.extra.registry`/`pull_secret`; ntfy/Telegram rows exist when a
  layer enables the channel or it is configured; the gitea MCP toggle goes to the integration named `gitea` (else the
  default provider when it is a Gitea, else the first Gitea); other MCP catalog entries stay in `mcp_catalog`.
- 2026-12-06 (task VM-818, integration roles): role values are integration **names** (an old name resolves through the
  rename alias). A config write checks only the names it adds (like other references), so an integration disabled later
  does not block unrelated edits; a disabled integration is refused on write (`not_allowed`) and left out on read with a
  warning. The global layer is checked for existence, kind and enabled only — it is every project's default, so a
  project the integration is not allowed for drops it with a warning. Narrowing allowed projects is refused only for
  projects whose **own** role names it (the global default falls back per project). `vibem integration use` adds to list
  roles (from the role's current value there) and sets single roles; `--remove` takes a name out.

- **2026-12-06 — SSH remotes through the git proxy: a per-request SSH bridge on the master (task VM-960, from VM-954
  option a).** Runs clone fresh through the master's proxy (VM-805), which only spoke http(s) upstream, so sessions
  with SSH remotes stayed on the node's mirror path and nodes held the deploy key. The proxy now keeps its smart HTTP
  side for SSH repos too and opens one SSH channel per request (`git-upload-pack '<path>'` with the deploy key and the
  pinned host keys only, locked-down ssh options). Smart HTTP is stateless and the SSH service stateful, so `info/refs`
  takes the advertisement up to its flush and ends the session cleanly, and each POST is a fresh channel whose
  advertisement is dropped; a v0 negotiation round makes upload-pack hang up after its ACK/NAK lines, which is not
  a failure once bytes reached the client. No cache or mirror on the master (VM-805 still holds); the key file lives
  only while its channel does. A host key mismatch reuses task 323's rescan + pending-key inbox flow. Pushes to SSH
  remotes are VM-962, the sessions' switch to the proxy VM-961; nodes keep the key for their own git until the
  proposal's phase 4 moves merges and salvage to the master.

- **2026-12-06 — SSH repos clone in the run through the proxy; the master says when it can (task VM-961).** With
  VM-960's bridge the node rewrites SSH repos to the proxy like provider repos and drops VM-952's interim mirror path
  for them. A node cannot tell from the proxy URL whether its master serves SSH, and a fresh clone of an SSH repo
  against an older master would fail with a 404, so the master adds `VIBEM_GIT_READ_PROXY_SSH=1` to the session env
  and only then do SSH sessions clone in the run (else the mirror path, as before). `insteadOf` covers the record
  spelling and its `ssh://`/scp-like equivalents: tools often rewrite one form into the other, and hosted forges take
  both. The deploy key still reaches the node (never a container) for post-run pushes, merges and salvage; moving those
  to the master is the proposal's phase 4, pushes from runs are VM-962.

- **2026-12-06 — Agent pushes to SSH remotes go through the same checks, then a receive-pack channel (task VM-962).**
  VM-806's push rules lived in the proxy's https path only, so an agent push to an SSH repo answered 403. `servePush`
  now takes a sender: after `checkPush` the buffered, inflated push goes either to the https upstream or down one SSH
  `git-receive-pack '<path>'` channel of the bridge (the advertisement skipped, the body written, stdin closed), and
  the remote's report-status is streamed back unchanged. Rules, limits, the VM-857 slot and the audit are shared, so
  there is one code path to keep right. A push takes two channels (advertisement + pack), as git takes two requests.
  The audit's `ok` for SSH is receive-pack's exit 0 (the HTTP status is always 200 once streaming started); the bridge
  no longer kills the channel when the response finished but the process has not exited yet (it gets 30 s), so a
  successful push is not recorded as an error.

- **2026-12-06 — One question per inbox card, question groups (owner request, task VM-927).** Runs packed several
  questions into one item (VM-823: Q1–Q5 behind options that fitted only Q3; VM-803: five choices behind one a/b/c),
  so the owner could not answer them one by one and the default answered all at once. `POST /inbox` now refuses a
  `question`/`decision` that holds several questions, found by a heuristic (two or more Q-number or "Question n"
  markers, two or more numbered lines ending in "?", numbered questions in the title, option keys of several
  questions); proposals keep their open-point lists. It is applied at the API (CLI, MCP, UI), not to items the master
  raises itself. Related questions share a `group` (no new table: a nullable `group_key` column, plus
  `recommended_option` — the recommendation the VM-928 design asked for); answering, defaults and auto-resolve stay
  per item, so nothing about a group needs its own state. "A run waiting on a group" is covered three ways without a
  new wait state: blocking items already unblock a task only with the last open blocker, `vibem inbox wait --group`
  polls the group like `approve-request` does, and each live answer tells the run what of its group is still open.
  Notifications stay per item: an item is now one question, so counting items counts questions. The full card look
  (★ recommended, Accept n recommended, discuss the group) is VM-930's and later tasks' of the VM-928 design.

- **2026-12-06 — Stale inbox items are marked, then resolve themselves (owner request, task VM-934).** Stale is stored
  (`stale_reason`, `stale_at`), not computed per read: the auto-resolve delay counts from the first mark, and the
  list, CLI and digest read it without extra lookups. The minute sweep that already applies defaults marks, unmarks
  and resolves. Rules: all linked tasks done/cancelled; no linked task and the asking run ended (`idle` sessions
  resume, and controller requests stay because the controller acts on them); a question/decision whose normalised
  title repeats an answered one in the same project. Default `inbox.stale: auto` with 60 minutes, so a stale card is
  visible (dashed, with the reason) for an hour before it closes; `mark` leaves clearing to the owner. Clearing is a
  resolve with a note, never an answer: no default or revisit task follows. The per-project "Resolve n stale" of the
  VM-928 design comes with the project grouping (VM-929); the header pill clears the current project filter or all.
- **2026-12-06 — Accounts are balanced by provider-reported headroom by default (owner request, task VM-968, part of
  VM-946).** Replaces "first usable account in `limits.account_order`" as the default; `limits.account_strategy:
  order` keeps it. The score uses the provider's 5 h and weekly utilization because they already include use outside
  VibeMachine and are relative to each account's own plan; adding the run's expected cost divided by the window's
  estimated capacity makes a run a bigger step on a small plan, so equal percentages put proportionally more work on a
  bigger plan (owner: a Max account must carry more than a Pro one). Capacity is estimated from our own count only
  from 10 % utilization (smaller samples are noise) and only when our window lies inside the provider's; aligning our
  windows to the provider's resets (VM-969) and the plan's nominal ratio as a fallback (VM-970) come next. Scores
  within 0.01 tie and keep the order, so two idle accounts do not alternate on rounding noise and an account without
  reports keeps its place. API-key accounts are not scored and come after subscriptions: they have no windows and
  cost money per token, so "0 % used" must not make them first. A design variant's accounts stay a pin. A mode's own
  account list is balanced inside, not taken in order: the owner described eligibility per mode, and order is still
  available as a strategy (global or per project).

- **2026-12-06 — Placement counts live memory, idle sessions at 512 MB (owner report, task VM-973, part of VM-947).**
  Requests alone let two idle controllers (5120 MB requested, 427 MB used) block a 6200 MB node, while dev runs above
  their requests could overcommit another. An active run now holds `max(live use, base)`, base = its request — except
  a controller/chat session between turns, whose base is 512 MB: the owner's "small baseline", enough for a resumed
  turn to start; when the turn starts its full request counts again (a short burst is allowed, as asked). Work runs
  keep their request as the floor: their use spikes (builds, tests) faster than the 30 s stats, so their reservation
  never shrinks, it only grows with real use. The live check uses the node's own free RAM, which also sees processes
  outside VibeMachine, and the existing `capacity.min_free_ram_mb` as the safety margin, with the new run's request as
  its expected peak (requests follow measured p50 with VM-974). Stats older than 90 s fall back to requests, so a node
  that stopped reporting is judged as before.

- **2026-12-06 — Our usage windows follow the provider's (task VM-969, part of VM-946).** Our 5 h / weekly counts
  used to start at the first use after the previous one elapsed, so the owner's weekly began six days before the
  provider's and a capacity estimate (our cost / the provider's share) would have mixed two provider weeks. Once the
  provider reports a window, ours starts at its start (reset minus length) and restarts with it. A report that shows a
  different start re-cuts ours from the usage buckets, which keep every minute per account, so the aligned window is
  exact from the first report on instead of after one more window. The estimate needs 10 % utilization; below that
  rounding of the provider's share makes it noise. Shown as "holds about $X" per window (the Accounts card, `vibem
  account show`), not as a limit: it is VibeMachine's view of a plan whose real size the provider does not publish.

- **2026-12-06 — Sleeping sessions keep their wake-ups; running background jobs keep them awake (task VM-958, part
  of VM-950).** Sleep (VM-957) stops the container, which kills its background jobs and dropped the wake-up the agent
  had scheduled: a controller that said "I'll check the gate in 20 min" never came back. The wake-up is already in the
  transcript (activity `wake`), so the master, not the node, owns it: a 30 s tick resumes a sleeping session whose
  wake-up is due, which also works after a node or master restart. Background jobs cannot survive a sleep, so the node
  keeps such a session awake instead of killing the job, bounded (2 h past the auto-sleep time) because a job whose end
  is never reported would otherwise pin a node forever; a manual Sleep is refused with the job named rather than
  silently killing a build. The wake message tells the agent its jobs from before the sleep are gone.

- **2026-12-06 — Account plans from the login, owner override, nominal ratio before measurement (task VM-970).** The
  balanced strategy (VM-968) only learns a plan's size once a window reaches 10 % utilization, so a fresh Max 20x
  account and a fresh Pro account looked equal and got the same share of work until then. The plan is already in the
  credential files the node checks for a login, so the node reads just those fields (never a token) and reports them;
  the owner can override a wrong or missing one. The strategy uses the plan only to fill in a missing capacity
  (measured capacity per plan unit of the other accounts, else a nominal base) — measured capacity always wins,
  because nominal ratios are the providers' marketing figures and the real weekly limits differ.

- **2026-12-06 — A sleeping session that cannot wake where it slept restarts from its summary (task VM-959, part of
  VM-950).** Moving the kept session dir to another node was considered and not done: the dir lives on the node that
  is unavailable, so there is nothing to copy from, and the provider's conversation is tied to that node's CLI state
  too. A fresh session from the controller's refresh summary (the path a lost provider conversation already takes,
  VM-252) works for every cause — node gone, account limited, login refused. The fresh start is checked before the
  old session ends, so a message that nothing can take leaves the session asleep instead of losing it. Sleeping
  sessions expire after 14 days because the node drops kept dirs after that long anyway.

- **2026-12-06 — Per-mode memory defaults from measured peaks (task VM-974, part 2 of VM-947).** Config resources are
  project-wide, not per mode, and the shipped default request is 2048 MB, so "unset" cannot mean null: a key counts as
  set when the project or global layer gives it (config explain source ≠ `default`, explicit null included). Unset →
  the run's mode's p50/p95 × 1.25 of its newest 50 measured runs (≥ 5), per mode so idle controllers (a few hundred MB)
  stop reserving what dev runs need and dev runs reserve what they really use. Session peaks are merged across
  idle/resume segments (max, OOM sticky) and idle sessions count in the stats; no protocol change was needed — nodes
  already report a peak on every session exit. Stats rows became per-mode windows so rare modes are not crowded out by
  work runs in the `last` window; the overall suggestion keeps the old window.

- **2026-12-06 — Node repo mirrors leave the run path; the file browser keeps a copy of its own (task VM-955, last
  part of VM-805).** Where a run cannot clone itself (older master without the proxy, a run image without the clone
  step, SSH under a master that does not serve it) the node no longer falls back to the shared mirror: it clones each
  repo fresh into the session dir before the run, with its credentials on the command line only — slower than a warm
  mirror for big repos, but the owner's "no repo cache" rule (VM-805) holds on every path and the old mirror lock queue
  and alternates handling go. The only remaining node-wide repo is the file browser's ref-mode copy
  (`<slug>/browse/<repo>.git`), refreshed after pushes, never mounted; merges already used throwaway repos (VM-953) and
  backups never contained node workspaces. Old `mirrors/` dirs are removed at node start and after releases once no
  session borrows from them; kept pre-VM-955 sessions (idle chats) are dissociated with `git repack -a -d` on their
  next turn rather than mounted, so no run mounts a mirror even during the upgrade.

- **2026-12-06 — Integration test kit: the master runs live smoke, fixtures scrub at record time (task VM-822).**
  Live smoke tests run **on the master**, not in a test run: principle 1/2 of §17.44 keep provider tokens out of run
  containers, and runs have no generic way to get vault secrets into their env. The tokens live under fixed vault names
  (`SMOKE_<PROVIDER>_…`, `LIVE_SMOKE_PROVIDERS` in `@vibem/shared`); each check is one read-only call that spends
  nothing (no completions, no writes). "Never the owner's main accounts" is enforced where it can be: a smoke secret
  whose value equals a secret that anything else uses (`InlineSecrets.uses()`: integrations, git providers, accounts,
  settings) is refused. A missing token skips the provider under **one** `owner_task` item (`live-smoke:tokens`, low
  urgency, resolved only by a run over every provider, so a subset run never hides a missing token); failures keep one
  `health` item. Nightly = a global schedule with the new action `integration_smoke` (global only: the tokens are
  global). The last report is kept in memory (the event `integration.smoke` is the history).
  The contract suite (`packages/master/test/integration-contract.ts`) covers detect/test/health, capability names,
  error shape (short, no HTML, no stack) and credential leaks in results and console output; ops join it with VM-821.
  Its subjects in the gate are the fake adapter and a **test-only** OCI example adapter replaying fixtures recorded
  against `registry:2` — the real registry adapters are M16. Fixtures do not record request headers (credentials
  travel there) and keep an allowlist of response headers; the base URL becomes `{{base}}`, e-mails and non-loopback
  IPv4 addresses are replaced, and a recording that still contains a credential value is not written.
  `scripts/it-services.mjs` reaches services by container name on their **native** port inside runs (a network of
  its own, like `it-docker.sh`, but without making each service listen on a test port) and labels its containers
  `it-service.vibemachine` (the run's Docker proxy reserves `vibem.*` labels). Ollama is left out (dropped from the
  plan, owner 2026-12-06); docker-in-docker and kind need privileged containers and therefore a test machine; Harbor
  and Plane are multi-container and stay unwired until a node fits them (VM-860) / the tracker milestone.

- **2026-12-06 — The run's branch state: local commits from the node on request, the pushed tip recorded on the run
  (task VM-944).** The Branches card said `No branch yet` for a whole run because `branches`/`commits` come only with
  `run.exit`. Local commits now come from a node request (protocol 39 `run.git_status`) rather than a periodic report:
  reading the untrusted session repo safely needs the same freeze + import into the node-owned staging repo as push on
  demand (no cheaper safe way: git must not run inside a repo the run can rewrite while it reads), so it happens only
  while someone looks — the master asks at most every 20 s per run and the node coalesces within 3 s. The node returns
  the commit ids (≤ 500) so the master can place the pushed tip among them without a second read. The pushed tip is a
  new run field `pushed` (migration 0103) rather than reusing `branches`, which keeps its meaning (what post-run git
  pushed, read by merges and task release). It is recorded where every push is seen: the git proxy's push audit
  (`result: ok`; per-ref rejections inside git's report are not parsed — the proxy already refuses force and other
  refs, so a stale-old-sha rejection is the only miss, and the next push corrects it), push on demand's answer and
  `run.exit`; an older tip never replaces a newer one.

- **2026-12-06 — The SSH deploy key is master-only: nodes use a node token of the git proxy, SSH merges run on the
  master (task VM-963, VM-954 phase 4).** After VM-960–VM-962 only the node's own git still needed the key (node
  clones, post-run push, push on demand, salvage, terminal pushes, `git.merge`). Instead of a node-side SSH path the
  node now reaches SSH repos through the same proxy as runs, with its **own** token (`VIBEM_GIT_NODE_PROXY_TOKEN`,
  node-only): a separate grant because the run's read token is revoked at run end while post-run git and salvage come
  later, and because the node pushes the session branch for every run type, so the agent's `git.push_own` permission
  must not apply to it — VM-806's push rules (own branch only, no force/delete, size and secret checks) still do. It
  lives 6 h, is re-issued on every `secrets.request` and revoked on `run.salvaged`. The node reaches the proxy as a host
  run does (`vibem-master` + `http.curloptResolve` over TLS) and passes the token as an `extraHeader` through
  `GIT_CONFIG_*` env, so it is in no argv, file or container; ssh is no longer an allowed transport on nodes at all.
  Merges of SSH remotes run on the master like the built-in provider's (a throwaway bare repo per merge, removed
  afterwards, no repo cache — VM-805 holds); `git.merge` lost its `ssh` field (an older master's is stripped by the
  schema). Older nodes that still expect the key get none: their SSH repos fail visibly until they update, which is
  acceptable because SSH sessions already required the VM-961 node. Generic remotes with vault credentials keep the
  node path for now; the same move fits them later (`VIBEM_GIT_REMOTE_CREDS`).

- 2026-12-06 (task VM-938, live usage): a running Claude turn's usage is counted per model call (`usage_live` from
  assistant `message.usage`) and replaced by the result's exact `model_usage_since_last_result`, instead of being
  counted only at the result — a long single-turn dev run showed 0 tokens for its whole life. The provisional part is
  persisted as `run.usage.live` (additive, optional) so a master restart mid-turn still takes it back (attributed to
  the run's model, as the per-model split is kept in memory only); the account windows get one net change at the
  result and never go below zero. Streamed output counts are partial (the CLI writes a call's lines before its output
  is complete), so live output runs low until the result. Codex has no per-call usage in `exec --json`: unchanged.

- **2026-12-06 — A finished work session that does not exit is stopped with its leftovers (task VM-966).** After the
  final result closed stdin, the node gives the CLI `runs.leftover_grace_minutes` (new key, default 5, at least 1) to
  exit, then stops the session and every process in it and ends the run like a finished one (`succeeded` with an ok
  last result, push and merge). A dev run once stayed "running" for 30+ min because a `pgrep -f` wait loop matched
  itself and kept the Claude CLI alive; nothing stopped it because no job was tracked (a foreground command the CLI had
  moved to the background) and no hold was running. Jobs are matched to processes by command text (the start of the
  command without quotes and spaces inside the `bash -c` line) — a heuristic, so a job is only marked finished when a
  process list exists and none runs its command; without one (host runtime) jobs stay as reported. The run prompt now
  points to completion notifications, `wait $pid` and `vibem run|node|job wait` instead of polling loops.
- **2026-12-06 — Placement refuses overloaded nodes and nodes with a stale heartbeat (task VM-1042, part of VM-1030).**
  Requests and free RAM did not stop the scheduler from placing a 5th dev run on an 8-core node at load ~70: the
  node then lost its heartbeat. New node setting `max_load_per_core` (default 1.5, 0 = off): placement refuses a node
  whose 1-minute load is above cores × the setting, naming load, threshold and free RAM. A connected node whose last
  heartbeat is older than 90 s (the live-memory freshness of VM-973) is refused too: a starved node agent stops sending
  heartbeats, so its last numbers would look fine. A forced start (VM-177) does not skip these filters; only the
  requests sum stays forceable. Per-run CPU budgets (VM-1040) wait for the owner because they would supersede decision 69.
- **2026-12-06 — Heartbeats survive overload; the master waits longer for an overloaded node (task VM-1043, part of
  VM-1030).** On a host with load 98 on 8 cores the heartbeat's slow probes stalled, the master closed the channel
  after 60 s and runs looked lost. The node now sends a degraded heartbeat (last full one + fresh cheap metrics +
  `slow_collect_s`) when collecting takes over 5 s, and a node whose last heartbeat showed overload gets an
  `overloaded` problem and up to 5 min (5 × the unreachable limit) before the channel is closed. Self-shedding
  (lowering a run's CPU quota on sustained overload) is left to a follow-up task.
- **2026-12-06 — Node load shedding lowers CPU limits instead of freezing or renicing (task VM-1048, part of
  VM-1030).** VM-1043's description proposed freezing or renicing the newest run. Freezing stalls the session's own
  network and timers (the provider connection drops), and renicing inside a container is undone by the cgroup weight
  the runs already share. The node instead halves the newest run's CPU limit (Docker `NanoCpus`, the same live update
  as the owner's limits control) after 2 min over cores × `max_load_per_core`, one more run per further 2 min, and
  restores them after 3 min below. The threshold reuses the placement setting, sent with `run.start` (additive), so
  there is one knob; 0 turns both off.
- **2026-12-06 — Agent access to integrations: own capabilities, role-named integrations, a JSON-only MCP proxy (task
  VM-821, SPEC §17.44.6).** The spec named `integrations.read|write` for ops; those ids already govern the integration
  records (`integrations.read` = controllers, `integrations.edit` = global controller), so ops got their own
  capabilities: `integrations.ops_read` (every role: listing PRs or issues is what agents need, and the scope already
  confines it to the project's own repos) and `integrations.ops_write` (controllers only until the owner opens it:
  comments are visible outside). A run reaches an integration that is enabled, allowed for its project **and** named
  by one of its roles; because the git code does not read `integrations.roles` yet (VM-819 pins them only for some
  projects), the project's current git provider counts as named. Repo ops never take a provider path: the agent names
  the project's repo, the master resolves its name at the provider and refuses repos hosted elsewhere. The audit event
  `integration.called` is published for every call the service sees, refusals included, never with args or bodies; a
  call refused earlier by the route guard (a run naming another project) is not an op call and is not audited there.
  Runs are limited to 60 calls per minute in memory (ops and MCP tool calls together). The MCP proxy speaks Streamable
  HTTP in its JSON form: each POST is forwarded, an SSE answer is read up to the response and returned as JSON, and the
  optional GET stream is not offered (clients fall back). Tools count as writes unless the server annotates them
  `readOnlyHint`; write tools need the toggle's `write_tools` and the caller's `ops_write`. The run's entry points at
  `${VIBEM_API}/api/v1/integrations/<id>/mcp` with the session token as header: MCP urls take no references, so the
  node replaces that one prefix with the master URL the run reaches (an older node skips the server with a reason).
  The toggle is owner-only like the url (it decides where the credential is sent on behalf of runs).
- **2026-12-06 — Sleep on phones through a session menu (task VM-967).** VM-957 left the Sleep button out of the narrow
  chat/controller status bar because it clipped the session state, so a phone could not put a session to sleep. On
  narrow cards (below the `@md` container width) the bar now shows one "⋯" Session actions button whose menu holds
  Sleep (running sessions), Fresh context and End chat, each with a one-line description (no tooltips on touch); wide
  cards keep the icon buttons. One 44 px button instead of up to three leaves the state pill more room than before.
- **2026-12-06 — Chat requests: the shared mechanism of the chat widgets (task VM-994).** A session's request is a
  row of its own (`chat_requests`), not an inbox item: it belongs to one chat, renders inline there and its answer is
  a message to that session (summary line + JSON) through the normal input path, which also wakes a sleeping session.
  The answer is delivered before the request is marked answered, so a failed delivery leaves it answerable. The CLI
  takes the spec as a positional argument (`vibem chat request <kind> <json|-|@file>`) instead of the task's
  `--json <spec>`: `--json` is the CLI's global output flag. The first kind is `text` (prompt, quick picks, free
  answer); secret, questions and apply-as-owner are further kinds (VM-995, VM-996, VM-998). Expiry (7 days) and an
  ended chat are applied when a request is read; a refreshed controller's requests stay answerable and go to its
  current session.
- **2026-12-06 — The rights matrix of run types and controllers is the contract (task VM-878, VM-803 T-spec).** SPEC
  §12.1 "Rights of run types and controllers" holds the VM-803 matrix (proposal §4.1): run type × capability for dev,
  test (incl. parallel test), merge, research, design, chat and both controllers, today's value and the target, each
  change with its reason and task (VM-879..888). It is the shipped default of `permissions.<role>` (VM-864): the
  capability ids are the catalog's (`packages/shared/src/permissions-catalog.ts`; the proposal's singular `task.*`,
  `node.*`, `search.project` became `tasks.*`, `nodes.*`, `activity.search`; `tasks.revert_own`, `notices.create`
  and `followups.create` are new ids their tasks add). Since VM-864 landed first, "today" is what the catalog ships
  now; VM-804/VM-806 (git) and VM-815 (project controllers read nodes) are already in. The research probe moved into
  the gate as `packages/master/test/rights.e2e.test.ts`: tokens minted by `NodeRunDispatcher.sessionEnv`, one call
  per row asserted for nine roles, and an owner-only block (secrets, tokens, inbox secret answers, danger switches,
  `controllers.*`, `permissions.*`, gates, gate approvals, host exec, node runtime switches) that must stay refused for
  all of them. Host exec is called on a connected node (a real `NodeAgent` on a test port): without one the global
  controller, which the route admits, was stopped by "node not connected" (409) and the probe could not show that the
  owner-only setting `runtime.allow_host_exec` refuses it. A task that changes a right changes the catalog default,
  its test rows and the SPEC cell in one commit.
- **2026-12-06 — Tasks get append-only notes; runs note others' tasks instead of asking the controller (task VM-879,
  VM-803 T-notes).** Six of 47 Run requests were notes or evidence for another task: tasks had no comment thread
  (VM-225 copies research findings into the handoff for that reason) and the protocol line sent "others' tasks" to
  `vibem controller request`. Notes live in a table of their own (`task_notes`), not in a task column: appending one
  does not bump the task's version (no conflict with the holder's edits), task history and its revert never touch them,
  and only `tasks/next` carries a capped slice (newest 10 + total). They are signed (actor, run, mode, time), redacted,
  never edited or deleted, audited as `task.note`, and allowed to every role (`tasks.note` in the catalog, enforced by
  the route; SPEC §12.1). VM-225's handoff copy of research findings stays as it is. The run protocol line now says:
  notes on any task with `vibem task note`, edit only tasks you work on or filed, controller requests only for what a
  run may not do. The dev/test/merge harness token budgets in `harness.test.ts` grew by 25–30 tokens for that line.
- **2026-12-06 — Run edits are scoped to related tasks; handoffs of others are appended to; runs revert their own last
  write (task VM-886, VM-803 T-scope, owner's answer to Q2).** The scope is a rule of the task service, not a new route
  check: `tasks.edit`, `tasks.depends_on` and `tasks.priority` stay `allow` in the catalog (the route lets a run in) and
  the service narrows a run to related tasks (priority: tasks it filed); an explicit `allow` in a `permissions.<role>`
  layer widens the role back to the project, a `deny` still closes the route. Refusals are 403 with
  `details.hint = "vibem task note <KEY>"`. A handoff's author is not a new column: it is the actor of the newest task
  history version that changed the handoff. A run appends a section headed `--- handoff by run:<id> (<mode> run, <time>)
  ---` to a handoff anyone else wrote (also the owner's or a controller's — they keep their wording), and its later
  writes replace only its own section, so a run that writes its handoff several times does not stack sections.
  `POST /tasks/:id/revert` (`tasks.revert_own`, every role) restores the version before the caller's newest version
  only when that version is still the task's newest; any later write by someone else makes it 409 `changed_since`
  (undoing it would also drop their write — that stays a controller's history revert). A second revert undoes the
  first.
- **2026-12-06 — Duplicate tasks are caught on create by a lexical check, not by agents (task VM-1021).** Creates through
  the API (`POST /projects/:id/tasks`, bulk create ops; CLI and MCP use them) compare the new title/description with the
  project's open tasks (not `done`/`cancelled`): a normalised exact title (case, accents, punctuation, whitespace) always
  matches; otherwise the Sørensen–Dice score of the title trigrams, raised (never lowered) by the word overlap of two
  descriptions of ≥ 5 words (`max(t, 0.6 t + 0.4 d)`), from `duplicates.threshold` (default 0.85, null = exact titles
  only). No LLM, no embeddings, no index: a few hundred open tasks are compared in memory per create. Runs get 409
  `duplicate_task` with `details.duplicate_of` (no override); the owner and controllers get 409 `possible_duplicate` with
  `details.candidates` and repeat with `allow_duplicate` (`--allow-duplicate`, the board's "Create anyway"). A run
  repeating a create of the same normalised title within `duplicates.window_minutes` (default 10) gets its first task
  back (201) — keyed on `created_by` so retries never file twice. Internal creates (merge/salvage, retrospectives,
  automations, schedules, webhooks, provider sync) skip the check: their titles are generated and their own dedup
  rules apply.
- **2026-12-06 — Secret widget: the master stores the value after the delivery and generates keys itself (task
  VM-995).** The owner's submit carries the value (`answer.secret.value`, the one field of the answer route the
  vault-value redaction exempts, like every other pasted secret input) but the stored answer, the session's message
  and the events carry only `{name, scope, type, project?, public_key?}`. Order: everything is checked first, then the
  name is delivered, then the value stored — a delivery that fails leaves no orphan secret, so submitting again works
  (store-first would leave the name taken and the retry refused). Creating over an existing name is refused
  (`secret_exists`): the owner picks it as an existing secret instead, so a chat never silently replaces a secret.
  The SSH key pair is generated by the master, not the browser, so the private key never crosses the network; it is
  stored in OpenSSH format (usable with `ssh -i` as is) and only the public key is returned. A chat-created secret
  has `created_for` null like one created by hand: the inline-secret cleanup must not delete it as unused.
- **2026-12-07 — Questions and forms: answers checked by the master, form files as message attachments (task
  VM-996).** Both kinds are checked against their spec on the master (options offered, one answer for a single
  choice, required answers, number bounds, picker names that exist), so a session can trust the structure it gets.
  Pickers deliver names, not ids: the session uses them with `vibem` directly; the secret picker only names an
  existing secret (creating one stays the `secret` kind, which keeps the value out of the session). A form's files
  are not a new storage path: they go with the answer message as its attachments, so the existing attachment rules
  apply (config limits, image detection, redaction of text files, workspace path, artifact of the run) and the
  session reads them where it reads every owner file. The answer JSON is built before delivery, so a file field names
  its attachment (`<field id>-<file name>`, the end of the workspace path) instead of the full path with its time
  prefix. The controller prompt's token budget grows from 960 to 1020 for the questions rule.
- **2026-12-07 — Apply as owner replays the call with the owner's own credentials (task VM-998).** The master does
  not execute a proposal on its own authority: Apply injects the exact call into the API with the headers of the
  owner's apply request (cookie or token), like `vibem-mcp` over HTTP. So the call can never exceed what that owner
  may do, and every API rule (authorization, guards, confirmations, idempotency, history, audit) applies unchanged;
  a proposal cannot carry a credential the session could not see anyway. The audit links both sides through the
  request id `chat-request.<id>` on the call's events plus one `owner via controller proposal <id>` event. Unlike the
  other kinds, the request is answered before the delivery (apply-then-store-then-deliver): a call that ran must not
  stay applicable because the session could not be told. Sign-in, tokens, secret values, account logins, danger
  switches, shells and chat requests are refused as proposals: they have their own owner flows (SecretField, the
  danger dialog, terminals), and a one-click path would bypass the friction they deliberately have. Controller token
  budget 1020 → 1065 for the owner_action hint.
- **2026-12-07 — Plans: the session applies the approved items itself and reports per item (task VM-999).** The
  master does not apply plan items: they are of many kinds (tasks, lanes, config, memory, inbox answers) and the
  session already has the commands and rights for each, so the plan window only collects the owner's decision and
  edits and returns them — checked against the proposal so a field keeps its type, options and read-only state. The
  per-item results live in the request's answer (`answer.results`, merged by item) instead of a new table: they belong
  to the one window and are written by the one session that asked (`POST /chat-requests/:id/results`). Generic
  fields (key, value, options, multiline, readonly) instead of per-kind forms keep the widget usable for every kind
  the controller proposes; the controller fills in title, type, priority, milestone and acceptance for tasks. The
  chat-window rules of the controller prompt became one bullet (token budget 1090).
- **2026-12-07 — Diff previews: owner-only changes reuse the owner action flow, the rest stays with the session
  (task VM-1000).** "Apply with the controller's rights" is done by the controller itself after the approval, not by
  the master on its behalf: the master never holds a session's token, and minting one for the apply would be a second
  way to act as a run. So a diff without a prepared call is an approval the session acts on (and reports with the
  results route, item `change`), and a diff with `apply` is an owner action in a diff's clothes — same checks at
  request time (no sign-in, tokens, secret values, danger switches, shells), same replay with the owner's
  credentials and the same audit. The diff is computed in the browser from before/after (the transcript's line diff),
  so the session only sends the two texts it already has.
- **2026-12-07 — Task actions for runs: release, start by mode, cancel any unstarted duplicate (task VM-885).** Per the
  VM-803 proposal (T-actions) and the owner's answer to its Q1. (1) `release` is a new status action (`POST
  /tasks/:id/release`, `tasks.release`, every role): a run gives back an `in_progress` task it holds with a required
  note; the note is appended to the handoff, the task leaves `run.task_ids`, and `task.released` is emitted besides the
  usual `task.updated` (the board and lanes keep following `task.updated`). Owner and controllers may release too; the
  holders are then steered off it like on a status patch. (2) `start` by a merge, research or design run is limited to
  what the scheduler routes to its mode (`merge`; `modes.<mode>.task_types`, or the mode's own type when the mode is
  off). A task already in the run's `task_ids` is always startable (a run started for it), and an explicit
  `tasks.start: allow` lifts the limit, like VM-886's scope rules. Dev and chat stay unrestricted. (3) A run's
  duplicate cancel now takes any `backlog`/`ready` task, whoever filed it, unless another active run holds it; run-filed
  tasks in later statuses (allowed by VM-243) are no longer cancellable by runs — started work is planning. The
  original must be open or done. Checks run status/holder first (403/409) and then the inputs (400). (4) The owner's
  notice is a low-urgency, non-blocking `proposal` item with Keep (default) / Reopen, identified by `dedup_key`
  `cancelled-duplicate:<status>:<task id>`, because non-blocking notices (VM-882) do not exist yet; it is excluded from
  stale detection (its task is cancelled by design) and resolves itself as Keep after 7 days instead of staying
  `expired` for review. Reopen restores the status the task had rather than `ready`, so a backlog idea stays in the
  backlog. (VM-882 kept it a `proposal`: it has a real choice, Reopen, which a notice does not.)
- **2026-12-07 — Notices are an inbox type of their own (task VM-882).** The VM-803 proposal allowed either a new kind
  or a `proposal` with a single OK. A new type `notice` was chosen: the web inbox can list it as FYI (never "Needs
  you"), push can skip it, and the post-run "Needs you" check does not mistake it for the run having asked — a
  `proposal` is all three. Notices come only through `POST /projects/:id/notices` (`vibem notice`), never `POST
  /inbox`, so the type always means "nobody answers". They resolve themselves after a fixed 7 days (resolved, not
  `expired`: nothing to review) rather than a config key, and a lane notice lives in the inbox item's `dedup_key`
  (`notice-lane:<lane id>`) instead of a new column. "Until the lane's next merge" = until a `run.merged` event of a
  run of that lane newer than the notice. The duplicate-cancel notice of VM-885 stays a `proposal` because it offers
  Reopen. The run protocol names `vibem notice` and `vibem task release`; the dev/test/merge harness token budgets grew
  by 40/15/15 for it.
- **2026-12-07 — Deferred follow-ups: a backlog task plus a trigger row; "merged" = done, "deployed" by time (task
  VM-887).** A follow-up is an ordinary task in `backlog` (so the scheduler never offers it and the board shows it)
  with a row in a new `followups` table (migration `0106_followups`) holding the trigger. "Merged" is the task being
  `done`: a task is only verified after its work is on the merge branch (VM-529), so no git check is needed in the
  master. "Deployed" compares times instead of commit ancestry, which the master cannot check without git: a
  succeeded deployment that started after the task was done deployed the merge branch with it (deployments start
  from the `merge_to` heads unless a source is given). For the platform itself, `@master` means the running master's
  build time (`build-info.json`) is after the task was done; a master from sources (no build time) never fires it.
  Triggers are checked at creation, on every stored event of the project (cheap: only projects with waiting rows) and
  by a 5-minute sweep. A controller follow-up does not make its task ready (that would hand controller work to a dev
  run); it sends the controller a message and leaves the task in the backlog for the controller to close. Research
  and design runs may file follow-ups of any type, because the task is always backlog (VM-880's rule for them). The
  dev/test/merge harness budgets grew by 35/30/35 tokens for the protocol line.
- **2026-12-07 — An approved confirmation is executed by the master, not repeated by the controller (task VM-1035).**
  Owner request 2026-12-06: Approve must run the action right away. The confirmation row stores the exact request
  (method, URL, params, query, body, the caller's token id, `expires_at`); the owner's approval (`inbox.answered`, and
  the answer route path) replays it in-process with `app.inject` as the caller: a one-time in-memory nonce
  (`x-vibem-replay`) gives the request the caller's grant (rebuilt from the actor: `controller:<project|global>`, a
  live `run:<id>` — the session token may already be revoked when the controller went idle), so scopes, permissions,
  guards and audit are the caller's. One execution is decided by the state transition pending → running; a request
  past its 30 min TTL or whose stored copy no longer matches the fingerprint is not executed. The caller's later
  repeat with `X-Vibem-Confirm` answers the stored result instead of `confirmation_invalid` (one use either way; the
  old controller flow keeps working). A failed execution stays retryable on the same approval (24 h), as failed
  confirmed calls were before (node updates refused while runs are active). Owner 2026-12-06: approval never wakes or
  messages the session — no live answer, no turn; a still-waiting `GET /confirmations/:id?wait=` (the CLI's
  `--approval-wait`, default 120 s for controllers) returns it, otherwise undelivered outcomes are prefixed as context
  to the owner's next controller message.
- **2026-12-07 — Request causes: a column, set only by the controller-request route; the weekly count lives in the
  morning digest (task VM-888).** The cause is a nullable `inbox_items.cause` column (migration `0107_inbox_cause`,
  indexed with `created_at`), not a title tag or a JSON field, so `GET /inbox?cause=` filters in SQL. Only `POST
  /runs/:id/controller-request` sets it (an internal argument of `InboxService.create`); `POST /inbox` stays without it,
  so the count means "run requests". A request without a cause is stored as `other` (the CLI prints a hint), as the
  proposal says. "The controller digest" of the proposal does not exist as such: the count goes into the morning
  digest (the daily summary the owner and the controllers read), as a rolling 7-day window per project and cause next
  to the 7 days before, rather than calendar weeks, so every digest shows a comparable week. Older requests (title
  `Run request: …`, no cause) are counted as "no cause" so the first weeks compare with something. The dev/test/merge
  harness budgets grew by 30 tokens each for the `--cause` line.
- **2026-12-07 — Progress cards: answered by the master, Stop through the existing APIs, Retry as an owner replay
  (task VM-1001).** A `progress` card is a chat request nobody answers: the master answers it with the outcome when
  its job or run ends (event-driven on `job.finished`/`run.ended`, plus a sweep at start), so the session gets one
  structured finish message instead of polling, and the existing answer/dismiss/expiry machinery applies unchanged.
  Stop calls the jobs/runs API from the browser (the owner's rights already); Retry goes through the master
  (`POST /chat-requests/:id/retry`) because the card must follow the retried work — a run retry is a *new* run — so
  the master reopens the request with the new reference. The retry itself is replayed through the API with the
  owner's credentials (as owner actions are, VM-998), so its checks and audit are the API's. Only `job` and `run`
  references: pipeline runs execute as jobs (VM-988), so a separate `pipeline_run` type would duplicate `job`.
- **2026-12-07 — Run reads: existing capability ids, related runs by shared task, two new controller-only ids (task
  VM-883).** The proposal named `inbox.read`, `search.project` and `activity.project`; the catalog already had
  `inbox.read_project`, `activity.search` and `activity.read` for exactly these reads (VM-897 renamed `search.project`
  to `activity.search`), so they keep their ids and only their defaults change: `runs.read`, `activity.search` and
  `activity.read` are allowed for every role, `inbox.read_project` for research, design and chat (also workshop
  chats). Q3 follows the proposal's recommendation (the owner's answer was not readable from the run): dev, test and
  merge runs read **related runs**, runs whose `task_ids` share a task the reading run holds now; research, design and
  chat runs read every run of their project. The scope is the service's (`runs/read-scope.ts`), like `tasks.edit`: the
  default reads related runs, an explicit `allow` widens to the project, a `deny` closes other runs. The own run's log
  and transcript move to `runs.read_own` (route map) so a `deny` of `runs.read` never hides a run's own log. The list
  is filtered to what the caller may read rather than refused. Because `runs.read` and `activity.read` also governed
  the run monitor, inputs, stats, scheduler state, jobs, entity history, usage and memory stats, those routes move to
  two new controller-only capabilities, `runs.inspect` and `activity.history`, so the new reads open nothing else (an
  owner who had granted `runs.read` or `activity.read` for those must grant the new ids). Search confines run tokens to
  their project and drops result types a direct read would refuse (inbox hits without `inbox.read_project`, run hits
  without a project-wide `runs.read`) instead of filtering hits, so counts stay right. Transcript reads by another run
  write one `run.read` event per reader/run pair (looked up in the events table, so polling a live transcript writes
  one event); log and show reads are not audited, controllers' reads neither.
- **2026-12-07 — Controller follow-ups are a chat request kind, checked against stored state (task VM-1002).** A
  `follow_up` is a chat request the master answers when its condition holds, so the card, Cancel, expiry, the
  delivery that wakes a sleeping session and the routing to a refreshed controller's current session are VM-994's.
  Conditions are checked against the stored state and the event log since the follow-up was registered — not only
  the live event — on relevant events, at start and every 30 s (plus a timer for a time before the next sweep), so a
  restart or a missed event never loses one. A condition that can no longer hold fires as "cannot happen" instead of
  waiting to expire, and an expired one tells the session: the session must not wait silently for something that
  will not come. `task_merged` counts a merge of one of the task's runs into its merge branch, or the task verified
  or done (VM-887's `merged:` waits for done; a controller checking a push wants the earlier signal). A cron
  condition fires once at its next match: repeating work belongs to schedules. VM-887's task follow-ups ("do X when
  Y" as a backlog task) stay as they are: they create work for a run; these wake the session that asked.
- **2026-12-07 — Side runs file any task type into backlog; run tokens file in bulk (task VM-880, VM-803 T-filing;
  amends the VM-225 entry of 2026-12-02).** Research and design runs could not file the implementation tasks their
  proposals found without a task that had `allow_tasks`, which cost a controller round-trip per research task (Run
  requests #8, #20, #25) and protected nothing the backlog does not: those tasks were forced to `backlog` anyway. Now a
  side run files tasks of any type without `allow_tasks`, always as `backlog` whatever status it asked for, with the
  priority it chooses; its own mode's types are filed as asked, as before. A side run still never sets `allow_tasks`
  (403) and no run changes it later. `allow_tasks` keeps one meaning (owner question Q5, the proposal's
  recommendation; the owner's answer was not readable from the run): side runs working on that task may file `ready`
  follow-ups (the status they ask for). Run tokens may call `POST /tasks/bulk` (`tasks.create_bulk` now allowed for
  every role, scope `R` on the route): create ops only, each checked by the same `create` path as a single create
  (side-run gate, source, `max_attempts`, duplicates); update, delete and action ops fail per op with `forbidden`
  rather than refusing the whole request, matching the per-op semantics bulk already has (project confinement is
  per op too) and keeping the run's single-route scopes (VM-886) the only way it edits. The runaway guard counted
  bulk create ops already (`guards.run.<mode>.tasks_created`); a request that would pass the limit is refused whole
  and stops the run. Research and design harness texts name the rule and `vibem task bulk`; CLI help of
  `--allow-tasks` / `--no-allow-tasks` and `task bulk` updated.

- **2026-12-07 — Tables and charts are display-only chat requests; datasets are resolved by the master (task
  VM-1003).** `table` and `chart` reuse VM-994's card, list and events but nobody answers them: the master stores them
  answered at once and delivers nothing, so they never wait, expire or show in a "waiting" strip. A dataset reference
  (account usage, account limit windows, node history, run stats) is stored as the reference and read through `GET
  /chat-requests/:id/data` when the card is shown, so a chart stays current and the session sends no raw rows; the
  card refreshes every minute. Project scoping happens when the request is sent: a project session's usage and run
  stats are pinned to its project; node history and account limits may be shown to the owner by any session (they
  are the owner's view) but are read back through the data route only by the owner and the global controller. The
  charts are the app's own SVG (like the node history and usage charts), not a chart library: no new dependency.
- **2026-12-07 — Runs remove the images and volumes they built; kept images expire (task VM-884, VM-803 T-images,
  Q4).** About 7.5 GB of test images were left on one node because the run's Docker proxy refused every image
  delete and run end removed only containers, networks and volumes. The proposal's Q4 recommendation is applied (the
  owner's answer was not readable from the run; the defaults are a node setting and `permissions.<role>`). Through
  its proxy a run removes images labelled with it (by id or tag) and the tags it created on other images. The proxy
  records those tags in memory, so a node restart forgets them and they stay. On an image the run did not build a
  remove is only an untag: no force, no prune, and only while another tag still names the image (else 409). So a
  shared base can never be removed through a run's tag. The proxy also refuses to move a tag that already names an
  image the run neither built nor tagged. Before, a run could re-point the node's own tags, e.g. `vibemachine:dev`.
  `vibem.keep=true|false` is the one `vibem.*` label a run may set. At run end the proxy untags its tags on other
  images, then removes its images except kept ones. The TTL for kept images runs on the master, not the node. The
  master already has every node's inventory (with each image's container count) and knows when each run ended, as
  the orphan tracker does for containers. It sends `image.rm` through `docker.action` once the run ended
  `runtime.run_image_ttl_hours` ago (a node setting, default 72), and only for test-stack images of that node. This
  also catches images a crashed node never cleaned up. Through the API, run tokens may remove images and volumes of
  kind `test_stack` that their own run or an ended run of their project created. Chats may remove only their own
  run's. A running run's object gets 403 and another project's 404. Objects without a run label, or of another kind
  (`image_build`, the run container's), get 403. `nodes.images_rm`/`volumes_rm` default to allow for every role, and
  the service applies the scope. An explicit allow widens a run's scope to the project's managed objects, as before
  (VM-898), and a deny closes it.
- **2026-12-07 — Login cards: the session posts the card, the owner starts the sign-in (task VM-1005).** The task
  text has the controller start `vibem account login` / `account setup-token start` and post the URL. Those routes
  are owner-only (§17.30.1, the VM-803 rights matrix), and a controller starting logins would hold an account's
  single-writer lock on a node and spend one-time codes without the owner. So the session only posts a `login` card
  (flow, account or new name, node, why), and the owner's **Start sign-in** runs the login with the owner's rights
  (`POST /chat-requests/:id/login`). That is one click more and no new right for controllers. The card's live state
  (URL, device code, node, expiry, failure) is stored in the request's `spec.session` so it survives reloads. A
  setup-token's code goes through the normal answer route as `{code}`. It is passed to the node and dropped, never
  stored, delivered or logged (the answer names only the account). A device login is answered from the node's
  `account.login_done`, chained after the account service's own handling.
- **2026-12-07 — Failed runs and merge problems go to the controller for a diagnosis (task VM-1022).** The owner
  asked for this after a morning digest reported "12 merge problems, 3 runs failed" that nobody had looked at. The
  rules are in SPEC §6.4 "Failure diagnosis". `failures.auto_diagnose` defaults to `act`, as the owner asked, and is
  configurable globally and per project. `notify` means only the owner gets the facts as a notice, with no controller
  turn and no cost. Repeats of a cause within 24 h are grouped (a counter, never a second message). New causes are
  capped per project and hour (`failures.diagnoses_per_hour`, 6), so a broken setup cannot flood the controller.
  A first merge conflict is not diagnosed: the platform already turns it into a merge task. Only a merge run's own
  conflict, or a failed merge, means the normal path did not work. Platform-level failures go to the global
  controller. The global controller's own failures never go back to it (that would loop): they reach the owner. The
  controller reports with `vibem diagnosis done`, and the owner gets one notice line per cause. The controller still
  does the action itself (retry, file a bug, reopen, an owner action for a config fix); the platform only records it.
  Jobs that fail repeatedly (mentioned in the request) are not covered yet: follow-up task.
- **2026-12-07 — Dev runs verify only what they changed; the container refuses e2e (task VM-1031).** This makes the
  owner's 2026-12-06 decision a product default (it had been a hand-written `dev.extra` paragraph in one project) and
  enforces it outside the prompt. The new dev step 3: typecheck, targeted tests and lint, one test command at a time;
  no gate and no e2e; the handoff names the e2e specs. `prompt_builder.dev.full_gate` now defaults to `never`, which
  changes the effective prompt of every project that kept the default. `prompt_builder.dev.verification
  targeted|full` and `allow_e2e` are new. The enforcement is a Node `--require` guard that the run image's entrypoint
  preloads when the master sets `VIBEM_E2E_GUARD=1` for dev runs. We chose it over a `playwright` shim on PATH because
  `pnpm e2e` and `npx` resolve `node_modules/.bin` first. Matching the CLI's script path catches every entry point
  and costs nothing in other Node processes. Cypress is covered the same way. Host-runtime runs have no entrypoint and
  keep the prompt rule only. Test runs list the specs the dev handoffs name, taken from the whole handoff (the queue
  view clips it).
- **2026-12-07 — Built-in git and Gitea run on integration adapters; Gitea scopes are detected by probes (task
  VM-828).** The `vibemachine` and `gitea` adapters are registered next to the git providers. The platform builds
  every Gitea through the `gitea` adapter's git facet, so its git code path now goes through the integration core.
  The `GitProvider` interface and the `git_providers` records stay as the facet and the legacy mirror until the M15
  provider work retires them. The facet is given a config whose secret is a getter over the vault. That keeps the old
  per-call token read, so a rotated token applies without rebuilding the provider. Gitea has no API that lists a
  token's scopes. It does check scopes before it looks up the target, so `detect` sends requests that cannot change
  anything: a hook, an issue or a package delete on the name `vibem~probe` (`~` is invalid in repo and package names),
  and empty create bodies. A 403 names the missing scope; otherwise the scope is present. This was verified on Gitea
  1.22 and 1.24. The Gitea adapter keeps the spec's kinds (git, registry, tracker), so project roles are unchanged. The
  built-in adapter's facet looks the `builtin` provider up on every call, so its token store and merge queue stay a
  single instance.
- **2026-12-07 — Pipelines spec: values as env vars, own job queue, node deploy targets kept (task VM-986).** SPEC
  §17.45 puts the owner's 2026-12-06 pipeline decisions into the spec. Choices made while writing it:
  (1) Event text is agent-written. Trigger data, vars, secrets and step outputs therefore reach commands only as
  environment variables, as the script action already did. Placeholders are allowed only in HTTP steps, escaped for
  their position.
  (2) Pipeline runs get a job queue of their own (at most `pipelines.max_parallel`, 2). Master jobs run one at a time,
  so a long deploy would otherwise hold every other job.
  (3) The `merge` trigger listens to `run.merged` and `repo.pushed` on the merge branch, because `repo.pushed` leaves
  out VibeMachine's own merges. `tag` needs a new `repo.tagged` event.
  (4) The owner-only node file `deploy-targets.json` stays the boundary for host Docker. Pipelines use it through the
  `node` target's `docker_target`. A node still refuses its own instance, so VibeMachine updates itself through an
  `ssh` step or `vibem self-update` (VM-1025).
  (5) Turning approval off and turning `runs_may_run` on are owner-only, so a controller cannot open the way to a
  server on its own.
  (6) Removal (§17.45.8) also covers `vibem rollback`, the schedule action `deploy`, `gate_hooks.deploy` and the
  `deploy` prompt block. The migration refuses to drop non-empty tables.
  Each M19 task got a "Spec check" note in its description.
- **2026-12-07 — Pipeline executor: interrupted runs fail, one job per pipeline, outputs stored redacted (task
  VM-988).** (1) A `pipeline_run` job has one attempt. A master shutdown or restart fails the run instead of queueing
  it again, because steps deploy and must not run twice unasked; the owner reruns it from the step. (2) Runs of one
  pipeline get their job one at a time (the next when the previous ends), so the `queue` rule needs no lock and
  `replace` only cancels. The pipelines' own queue is a second job service filtered by kind, with
  `pipelines.max_parallel` (new setting, default 2) read live. (3) Step outputs are stored redacted. Later steps of
  the same run get the values as written, and a rerun gets the stored (redacted) ones, so a secret never lands in the
  database through an output. (4) Until VM-989 adds the approval card, only the owner starts a pipeline with
  `approval` on: their start is the approval. Controllers get 409, so the approval can't be bypassed. (5) The target
  interface cancels through the step's AbortSignal (timeout, cancel, shutdown), not a `cancel` method. A target that
  ignores the signal is left behind after a 10 s grace, and the step fails.
- **2026-12-07 — Pipeline triggers: one fire per pipeline and event, owner's manual start is the approval (task
  VM-989).** (1) Dedupe is per pipeline and event, not per trigger. Two triggers that match the same event start
  one run, and the fire is recorded in `pipeline_fires` together with its outcome, so a redelivered event starts
  nothing. (2) The loop guard counts only fires that started a run. Fires the guard skips do not keep it closed.
  (3) A schedule never fires a slot from before the pipeline's last change, and missed slots collapse into the
  newest one (as schedules do, §17.38). (4) When the owner starts a pipeline with approval on by hand, that start is
  the approval. A trigger, a controller or a run gets the owner-only card (gate `pipeline`). (5) `run.merged` is also
  published when a merged branch is cleaned up, so the merge trigger counts only `result.status` merged or
  fast-forward. (6) `repo.tagged` comes from provider push webhooks for now (GitLab also subscribes tag pushes); the
  built-in server and the poller follow in VM-1128.
- **2026-12-07 — Usage insights: per-run hourly usage and fixed efficiency definitions (task VM-1007).** (1) Usage is
  also summed per run, model and hour (`run_usage`), so grouping by mode, lane, milestone or task is exact for any
  period instead of guessing from run start times; existing runs are backfilled at their start hour. (2) Wasted spend
  counts runs that ended failed, stopped or lost, and for a task returned from review the last dev run created before
  the return (earlier attempts were already judged). (3) Cost per finished task is all-time (work before the period
  belongs to the task), split equally among a run's tasks; controller and chat sessions never count as task cost and
  are always reported apart from work. (4) Throughput days are UTC days.
- 2026-12-07 (task VM-1144): **a product project's setup tabs sit behind "More".** With Lanes and Inbox the row had 14
  tabs and no longer fit at 1280 px. Containers, Repos, Automations and Runbooks now open from a "More" toggle at the
  end of the row, the same toggle and second row that workshops use (VM-712). The row opens by itself while one of
  them is current. The other ten tabs (Controller · Board · Milestones · Lanes · Runs · Inbox · Chats · Workbench ·
  Memory · Settings) stay in DESIGN order. This deviates from DESIGN `ProjectTabs`, which lists all fourteen in one row.
- **2026-12-07 — Friendly integration commands reach the project's integration by role (task VM-1056).** (1) Runs
  cannot read a project's roles (`integrations.read` is controllers-only), so `:ref` of the ops endpoints also takes a
  role name (`repo_host`, `issue_sources`, …): the first usable integration the project's role resolves to.
  `repo_host` falls back to the project's current git provider and `issue_sources` to the repo host, since issues come
  from the repos' git provider until the tracker adapters (M18). An integration named like a role is reached by its id
  then. (2) The generic git ops take `repo` as optional: without it the master picks the project's only non-reference
  repo on that integration, else its workspace repo, else it refuses with the choices. (3) New generic git ops
  `pr.list` (`GitProvider.listPullRequests`: one page, newest first, at most 50; GitLab's `closed` includes merged and
  locked merge requests, as on the other providers) and `issue.get` (`GitProvider.getIssue`), which `vibem pr show` and
  `vibem issue show` need.
- **2026-12-07 — Forgejo is the Gitea adapter with its own server check (task VM-829).** Forgejo keeps Gitea's API and
  scope checks, so the `forgejo` adapter reuses the Gitea adapter and provider; what is its own: Test refuses a server
  that is not Forgejo (version without `+gitea-` and no `/api/forgejo/v1/version`), and the Codeberg preset lives on
  the adapter (`GET /integration-providers`), used by the web add dialog and `vibem integration add --preset`. Feature
  checks that depend on the Gitea version use the Gitea version Forgejo names (commit-status webhooks: ≥ 1.23).
  Projects still pick their repo host from the git providers until the git code reads `integrations.roles` (M15).
- **2026-12-07 — GitHub integration authenticates with a personal access token; a GitHub App comes later (task
  VM-830).** The task left PAT vs GitHub App to the spec. A personal token (classic or fine-grained) is what the GitHub
  provider (VM-16) already uses, works for a user or an organisation and needs no public callback URL, app
  registration or private key in the vault. Its limits stay visible as capabilities: no per-run tokens, no machine
  accounts, fine-grained permissions not listable. A GitHub App (auth method `app`: installation tokens, per-run
  tokens) is a follow-up. The fixtures in the tree are synthetic (GitHub's documented answers through the real
  recorder) until the owner's test account re-records them.
- **2026-12-07 — Test sessions wait for in-flight merges in the one-stream loop too (task VM-1141).** Before, only
  `parallel.concurrent_test` held a due test session back while a merge of an ended run was in flight; the one-stream
  loop started it at once, so right after a dev run it checked out the old `merge_to` and rejected the work it was
  meant to verify (seen as flaky scenario tests under load). Now no test session starts while merges of the project's
  ended runs are in flight, in every mode; the scheduler status already said "test waits: merges of ended runs are in
  flight".
- **2026-12-07 — Pipeline step targets: own checkout per node step, pins written into the pipeline, via_node later
  (task VM-848).** (1) A node step is one `script.run` with its own checkout; later node steps of the run check out
  the commits the first one got, so build and deploy see the same code. Files are not shared between steps yet, and
  a cancel stops only the wait (the node ends the container at the step's timeout): both need node protocol (a kept
  workspace, `script.stop`) and are VM-1152. (2) A node step's container gets only the step's env, none of the
  project's other vault secrets (an isolated script session), so a pipeline secret list is the whole exposure.
  (3) An SSH first-use pin (also by the dry-run) is written into every ssh step of the pipeline to that host and port
  as a new version, so the owner sees it in the history and a revert unpins it. The run itself uses the pin at once.
  (4) SSH and HTTP run from the master only: `via_node` and SSH-host integrations are refused at save until VM-1151
  instead of being silently ignored. (5) Global pipelines cannot have node steps (no project repos to check out).
- **2026-12-07 — Pipeline docker steps run on a node against the remote engine; rollback images kept per run (task
  VM-849).** (1) A docker step is a node step (fresh checkout, so compose files are there) with the project's tools
  mounted and `DOCKER_HOST` at the remote engine, not Engine API calls from the master: the master never runs step
  commands, and compose needs the CLI. Mounting the tools without a deploy target needs node protocol 40
  (`script.run.tools`). (2) Plain `tcp://` without TLS is refused; `ssh://` uses the ssh target's pins (one pin per
  host and port per pipeline). (3) The images a docker step replaced are kept by the target for the rest of the run
  and handed to later docker steps as `VIBEM_PREVIOUS_IMAGE_<NAME>`, because the executor drops the outputs of a
  failed step, and a failed deploy is exactly when the rollback needs them. The first image a container had in the
  run wins, so a retry or the rollback itself does not overwrite it. (4) The acceptance test runs against
  docker-in-docker inside the run's test machine (the only place a run gets a privileged container); the test
  machine is not reachable from the run's network, so the test executes the target's commands there
  (`scripts/docker-target-it.sh`).
- **2026-12-07 — Pipeline portainer steps call Portainer from a node; the rollback version is kept per run (task
  VM-850).** (1) A portainer step runs on a node like a docker step (curl and jq in the run image), not from the
  master: the compose file comes from the step's checkout and the master never runs step commands. The token reaches
  curl through a header file. (2) The version a run replaced (the stack file before the first update, or "created")
  is kept by the target, like the docker images, because the executor drops a failed step's outputs and a stack file
  may be larger than an output. A rollback step of the same stack redeploys that file or removes the created stack.
  (3) Updates keep the stack's env and prune removed services. (4) The acceptance test runs Portainer CE in the run's
  test machine (`scripts/portainer-it.sh`), for the same reason as the docker IT.
- **2026-12-07 — Pipeline kubernetes steps run kubectl/helm on a node; rollback by recorded revisions (task VM-851).**
  (1) Like docker and portainer steps, on a node with the project's tools: the manifests and charts are in the
  checkout, and the master runs no step commands. (2) The credential is a kubeconfig or a bearer token with the CA as
  `auth.extra.ca` (no insecure TLS option). (3) Rollback restores the revisions recorded before the run's first change
  (`rollout undo --to-revision`, `helm rollback <rev>`) instead of "one back", so a failed retry or several deploys in
  one run still return to the state before the run. Objects the run created are deleted or uninstalled. Only
  workloads are restored for manifests: ConfigMaps and Services have no revisions. (4) The rollout wait uses the
  step's timeout less a 20 s margin, so the step reports a clear rollout timeout before the node kills it. (5) The
  acceptance test runs k3d (k3s in Docker) in the run's test machine (`scripts/k8s-target-it.sh`). Its token scenario
  uses a static API-server token: a service-account JWT read through `vibem test-machine exec` comes back redacted.
- **2026-12-07 — Gemini provider: an API-key account on opencode, protocol 41, no price table entries yet (task
  VM-1155).** (1) `gemini` joins `PROVIDERS` as an account provider (the legacy bridge creates an `api_key` account for
  a gemini integration), so selection, usage windows, budgets and the accounts pages work unchanged; a subscription
  is refused (no node login). (2) Node protocol 41 (40 went to `script.run.tools`, VM-849, in the merge): `run.start.provider` may be `gemini`; the master accepts N-1 nodes,
  so placement refuses protocol-40 nodes for gemini runs instead of failing at dispatch. (3) No Gemini prices: current
  per-token prices could not be confirmed, so the run cost is opencode's own per-step `cost`; context windows use the
  default. (4) Vertex AI credentials and gemini chats are left for follow-up tasks.
- **2026-12-07 — Gemini prices in the price table (task VM-1168).** Follow-up of VM-1155 (3): the Gemini API paid-tier
  standard prices read on 2026-12-07 from the official pricing page (aistudio.google.com/docs/pricing) are in
  `PRICES` (`PRICE_TABLE_VERSION` 2026-12-07): Gemini 4 Carbon 4/20, Neon 3/15, Hydrogen 1.5/7.5, Flash-Lite 3.5
  0.3/2.5 USD per 1M input/output, cache reads 5 % of input (Flash-Lite 10 %); caching is implicit, so cache writes
  are priced as input; the deprecated Argon as Carbon. Context window 1M for Gemini 4; none for Flash-Lite (not
  published). Model ids may carry opencode's `google/` prefix.
- **2026-12-07 — Cloud git integrations poll when their webhooks cannot reach the master (task VM-859).** (1) Mode per
  integration in `settings.events` (`auto` default, `webhook`, `poll`), interval in `settings.poll_seconds` over the
  global `integrations.poll_seconds` (300 s): switching is one settings write, nothing else changes. `auto` decides per
  project from authenticated deliveries in the last 24 h, so a working webhook turns polling off by itself and a dead
  one turns it back on; the master cannot tell otherwise whether a provider reaches it. (2) Polls watch only what the
  webhooks deliver: branch heads (→ `repo.pushed`) and "something changed" on issues/pull requests (→ a provider sync
  pass, which already reads the details). The REST API with conditional requests was chosen over `git ls-remote`, which
  costs no API budget but cannot be conditional and does not cover issues. (3) Budget: the provider's own rate-limit
  headers; under 10 % left polling stops until the reset and a health item opens, so merges and pull requests keep the
  rest. (4) Poll state and the budget stay in memory, not in the integration row: they change every pass and would
  bump its version and history; a restart starts with a baseline pass.
- **2026-12-07 — The registry setting runs on registry integration facets; a generic `oci` adapter (task VM-834).**
  The `registry` facet (address, namespace, `login(use)` for nodes and runs, catalog and delete) is the old
  `RegistryCatalog` bound to one integration, so cleanup and usage keep their behaviour. As with git (VM-828), the
  `registry.*` setting stays the source of truth until the role takes over: `RegistryService.facet()` builds a config
  from it and asks the provider's adapter (`vibemachine`, `gitea`, else the provider guessed from the host when it has
  an adapter, else `oci`). The built-in registry is the `vibemachine` adapter's registry facet: it gets the master's
  token minter and in-process catalog through a getter, because the registry exists only once the app is built. The
  test-only example OCI adapter (VM-822) became the real `oci` adapter; it handles the Bearer challenge as well, since
  most registries other than registry:2 use it. Push cannot be detected without writing: it is assumed from a working
  login. Delete is reported unknown until a cleanup tries. The live run exposed a latent catalog bug: auth was cached
  per origin and scope only, so a second login on the same registry reused the first one's header. The cache key now
  includes a hash of the credential. `POST /registry/test` and `vibem registry test` are not deprecated: they push
  and pull through a node, which an integration Test (master-side HTTP) does not replace.
- **2026-12-07 — Harbor adapter: robot accounts, the Harbor API for catalog and cleanup, a fake Harbor in the gate
  (task VM-835).** Robot accounts are the intended login. They cannot list `/v2/_catalog`, so the facet lists and
  deletes through `/api/v2.0` (project repositories, artifacts, delete by digest). Capabilities come from Harbor's
  permission API; when Harbor refuses that call, a listing probe is the fallback. The project is checked, not created:
  creating projects needs a Harbor admin, which a robot is not. Harbor's own tag retention is named in Test, not
  managed. A real Harbor does not fit a run (multi-container, 2–4 GB against the run's 2 GB Docker budget) and is not
  wired in the test kit yet (VM-1177). The gate therefore runs both contracts against a fake Harbor that serves
  Harbor's API and `/v2/` over the master's real built-in registry, so pushes, digests and deletes are real. The live
  suites run when `VIBEM_IT_HARBOR_*` is set. The registry contract accepts Harbor's artifact size, which counts the
  manifest's own bytes.
- **2026-12-07 — GHCR and Docker Hub adapters work through their providers' APIs and are tested against fakes in the
  gate (task VM-836).** Neither registry offers the catalog or the manifest delete of the distribution API. GHCR
  lists and deletes package versions through the GitHub API; Docker Hub lists repositories and tags and deletes tags
  through the Hub API. Both read manifests from the registry itself. One GitHub integration serves git and GHCR: the
  `github` adapter's registry facet is the `ghcr` facet. Capabilities never come from a write: GHCR uses the classic
  token scopes, and fine-grained tokens are refused because GitHub Packages does not accept them. Docker Hub uses the
  actions its token service grants for a probe repository, and its delete permission stays unknown until a cleanup
  runs. The gate runs the contracts against fakes of both services over the real built-in registry instead of
  synthetic JSON fixtures, so the registry contract really pushes, lists and deletes. The live suites with the owner's
  test accounts are the owner check. They are not part of the read-only live smoke (`vibem integration smoke`)
  because they write.
- **2026-12-07 — ntfy's write access is tested with a publish ntfy refuses (task VM-838).** ntfy has no read-only
  write check and `/v1/account` does not list the ACL grants set with `ntfy access`; a test message would reach the
  owner's phone. ntfy authorises a publish before it parses it, so Test publishes with an invalid priority: 403 means
  the login may not write the topic, 400 means it may, and nothing is delivered. Telegram has no scopes; a chat the
  bot is not in is reported as `send` missing `member:<chat>`. The legacy notification settings stay the source of
  truth (like registries in VM-834): the push service sends through the adapters' `notify` facet with a config built
  from them, so routing, digests and answers do not move.

- **2026-12-07 — Discord notifies without answer buttons (task VM-839).** Discord link buttons only open a URL (a GET)
  and the signed answer links are POST-only. Interactive buttons need a public interactions endpoint with Ed25519
  verification, or a gateway bot. Discord therefore delivers only: messages list the options and link to the item,
  and the Telegram bot stays the two-way chat channel. A webhook URL is the easy setup and a bot token with a channel
  id is the alternative; both are one vault secret (`notifications.discord.secret`). Telegram and Discord contract
  fixtures are synthetic, recorded from fakes of their APIs: live answers carry the owner's chat and guild ids, so
  the live suites check and do not record. Discord stays out of the master-down watchdog for now.
- **2026-12-07 — Environments and deployments removed: a refusing migration guard, refusals instead of silent drops
  (task VM-991).** Owner decision 2026-12-06 (SPEC §17.45: pipelines replace environments, no aliases) carried out:
  (1) Migration `0119_drop_environments` gets a guard (`packages/master/src/db/migration-guards.ts`, checked by
  `runMigrations` before a pending migration; a refusal rolls the batch back and the master does not start). Beyond the
  spec's environments, deployments and deploy/script automations and schedules, it also refuses on secrets scoped to
  environments and custom project templates with environments: dropping those would silently widen a secret's scope or
  lose part of a template. (2) A `project.yaml`, template bundle or project archive that still has `environments` is
  refused with a message (400) rather than ignored, for the same reason. (3) The retired `environments` capability
  group stays known (`RETIRED_CAPABILITY_GROUPS`), so stored permission overrides that name it do not break the
  permission docs check. (4) `deployed:<KEY>[@<name>]` follow-ups and controller `deployed` requests keep their syntax
  and now wait for a succeeded pipeline run (of that pipeline, else any of the project); `@master` stays. (5) The node
  `script.run` transport moves into `pipelines/node-scripts.ts` (`NodeScripts`) for the pipeline `node`, docker,
  portainer and kubernetes steps; the node side and deploy targets are unchanged. (6) The browser pane's quick links
  only listed environment URLs and left with them.
- **2026-12-07 — Account usage windows are re-summed from the usage buckets; implausible capacities are discarded
  (task VM-1163).** One Claude account's weekly counter held $2.84 of a $524 week (start = the provider's, counts since a 5 h
  restart), so its capacity looked like $5 and `balanced` never picked it. (1) The running counters are no longer
  trusted alone: a re-cut to the provider's window sums again from `usage_buckets` (a usage event no longer empties a
  window of ours that ran into the provider's; without the usage repository the counts are kept), and every account's
  windows are summed again at the master's start and, per account, at most every 10 minutes on a provider report — so a
  counter that lost usage for any reason heals by itself (the exact path of the wipe could not be read back from
  production; both emptying paths are closed). (2) The strategy discards a measured capacity below 1/5 of its
  reference (same-provider peers per plan unit, else the plan's nominal) and uses the reference; the reason says so.
  Larger estimates are not capped: a broken peer would otherwise drag a healthy account down.
- **2026-12-07 — Pipeline node steps share one checkout per run and node; a cancel stops the step (task VM-1152).**
  (1) The node keeps a script workspace under a key the master chooses (`script.run.workspace_key`, protocol 42) instead
  of the pipeline uploading files between steps: one per pipeline run, node and repo set (`pipe-<run>-<digest>`), so a
  step limited to other repos or with its own `ref` keeps a fresh checkout and never sees a different tree. The first
  script with the key checks out; the others' `checkout` is ignored there (the commits are pinned by the run anyway).
  (2) Lifetime: `script.release` at the run's end, else 6 h idle on the node, else the node's restart reap — a master
  that crashes mid-run cannot leak checkouts for long. (3) `script.stop` stops the container (grace, then kill) and the
  result says `stopped`; older nodes keep the per-step checkout and end a cancelled step at its timeout.

- **2026-12-07 — Slack answers over Socket Mode, Matrix only delivers (task VM-840).** Slack's interactive buttons
  post to the app's Request URL, which would need a public master; Socket Mode delivers the same `block_actions` over a
  WebSocket the master opens with an app-level token (`xapp-…`), so LAN masters get buttons like Telegram's long poll.
  The app token is optional and a second secret (`notifications.slack.app_token_secret`, extra `app_token` on the
  integration); without it Slack only delivers. Presses answer as the owner like Telegram's buttons, approvals per the
  `slack` override; with a bot, only presses from its channel count (a webhook's channel is unknown to the master).
  Matrix has no buttons in the spec, so it delivers like Discord; answering by reply over `/sync` is left for later.
  Slack fixtures are synthetic from a fake Web API (live answers carry workspace ids); Matrix fixtures are recorded
  against a throwaway Conduit by room alias, so replays need no live room ids. Matrix sends use a fresh transaction id
  per message (an injected deterministic one in tests).

- **2026-12-07 — Email over an own SMTP client; webhooks signed over timestamp and body (task VM-841).** The common
  Node mail library is MIT-0, which the licence policy does not list, and a notifier needs little of it: the master
  speaks SMTP itself (`integrations/smtp-client.ts`: implicit TLS or STARTTLS, required when asked, AUTH PLAIN/LOGIN,
  envelope, DATA). Its Test checks login and envelope without DATA, so nothing is delivered; the gate runs both
  contracts against an in-process SMTP server (STARTTLS with a throwaway certificate) and live against Mailpit. The
  webhook signs `"<timestamp>.<body>"` (HMAC-SHA256, like Stripe/Slack) so a receiver can refuse replays; retries keep
  the delivery id for deduplication, and Test posts a `ping` event since a generic receiver can only be checked by a
  request. Channels are named after their providers (`smtp`, `webhook`) like the others, labelled Email and Webhook.
- **2026-12-07 — Telegram chat with the global controller; what it asks for is approved in VibeMachine (task VM-842).**
  `notifications.telegram.controller_chat` (off by default): a message from the configured chat that answers no item
  goes to the global controller (`say` as the owner, meta `via: telegram`) and the text of its turn comes back when the
  turn's `result` arrives. A Telegram account is weaker than the owner's VibeMachine login, so the chat must not reach
  further than reading and asking: approvals the global controller creates (its confirmations and gated approvals,
  `created_by` its actor) get no buttons and are never answered from Telegram while the chat is on, whatever
  `notifications.allow_approvals` says; and while a Telegram turn runs (until its result, 30 min at most) the global
  controller answers no approval itself, whatever `controllers.allow_approvals` says. Messages and button presses from
  other chats are ignored and recorded as `telegram.ignored` activity (chat id only, no text).
- **2026-12-07 — The pipeline-planning skill dry-runs a disabled draft (task VM-992).** `vibem pipeline test` takes a
  saved pipeline (there is no dry-run of an unsaved definition), so "dry-run, show, create after the owner's OK" is
  done as: add the draft with `enabled: false` (no trigger fires it, a manual run is refused), test it, show the plan
  in a `diff` window, then `vibem pipeline set <name> --enable` on approval, or `vibem pipeline rm` on a rejection.
  The draft is visible on the Pipelines page as disabled meanwhile. A dry-run endpoint for unsaved YAML was not added:
  the saved draft also gives the owner the editor's view and history. The skill is a `skills.controller` default and a
  global controller skill (kept when the owner's own list drops it).
- **2026-12-07 — VibeMachine updates itself through a pipeline that survives its own restart (task VM-1025).** The
  master that runs the pipeline is the one being replaced, and a run interrupted by a restart failed (a deploy step
  must never run twice unasked). Steps now take `resume_after_restart`: only a step that is safe to repeat (a wait,
  a check) puts the run back in the queue when a shutdown or crash interrupts it. The update itself runs detached on
  the host (`scripts/self-update.sh start`), so the SSH session ending with the master does not stop it; the resumable
  `wait` step reads its result. A rollback restores the backup taken first, not only the previous image, because an
  older version cannot read a database a newer one migrated. The template is global and has approval on (an update
  of the platform is the owner's call); it is a file to edit (`docs/pipelines/self-update.yaml`), not a built-in
  pipeline, because hosts, users and image sources are installation-specific. *Superseded 2026-12-11 (VM-1582): the master never updates itself.*
- **2026-12-07 — An agent step is a work run with the step instead of the task loop; its verdict is an explicit call
  (task VM-1190).** The run is a normal `research`/`test` run of the project (its mode's config, resources, network and
  credentials; placement and limits as any run) marked with `run.pipeline_step`, which replaces the harness and the
  task loop by the instruction and the inputs' values; it does not reuse chat sessions (they stay open after a turn and
  have no mode config). The result is never read from prose: `vibem verdict pass|fail -m <why>` stores `run.verdict`,
  and the step waits for the run to end and passes on `pass` only (no verdict = fail). The step's input values are in
  the run's record and prompt, so only vars and outputs, never secrets, can be inputs (already enforced at save).
  Chat mode, the `account` field and global pipelines are refused at save for now (a run belongs to a project;
  account choice is the model policy's); the token cap and headroom skip follow in VM-1191, the editor in VM-1192.
- **2026-12-07 — An agent step's token cap counts written tokens and is checked against the account's headroom in
  dollars (task VM-1191).** The cap counts input, output and cache-write tokens: cache reads re-read the whole context
  on every turn and would exhaust any cap that is meaningful for the written work, while costing a tenth of an input
  token. Provider windows are known as a share used, so headroom is estimated in USD (the account's window capacity ×
  what is not used, the tighter window) and the cap is priced at the model's input price — a lower bound of what the
  tokens cost, so the check skips only when the account clearly cannot hold the step. A step without a cap is skipped,
  not run uncapped: agent steps are the exception and must say what they may spend. Skipping (not failing) keeps a
  pipeline going when only a check could not run; the note says why.
- **2026-12-07 — Vault refs: async reads, a short cache and no stale values (task VM-852).** About 50 places reveal a
  vault secret synchronously; making them all async was out of scope. External refs therefore resolve asynchronously
  where the master can wait (integration Test, health, ops, MCP proxy and polls call `prepare` first) and from an
  in-memory cache everywhere else, kept fresh by a 15 s pass that reads every ref used in the last hour again at half
  its TTL. An expired value is not served when Vault is down (a revoked or rotated secret must not live on); uses fail
  with a clear 503 instead. The cache setting is `integrations.secret_cache_seconds` (beside the other integration
  timers) instead of a new top-level `secrets.cache_seconds`. Refs are accepted in integration credentials only for now,
  not on legacy-backed rows (accounts, git providers), whose records keep plain vault names until their migration; a
  secrets integration's own credential stays local (no chains, no loops). AppRole's role id goes in `auth.username`
  (not a secret by Vault's design), the secret id in the vault.
- 2026-12-07 (task VM-1203): **pipeline SSH pins carry the host public key; no key scan before a pinned login.** SPEC
  §17.45.2 said every ssh attempt starts with `ssh-keyscan`; OpenSSH >= 9.8 `PerSourcePenalties` counts each such
  connection without a login against the master's address and `MaxStartups` drops parallel ones, so the owner's
  dry-run pinned mixed key types and runs failed with "Connection closed". Now a pin records `host_public_key` beside
  `host_key` and `ssh` checks it in the connection that logs in (a changed key fails there, before login, rather than
  before connecting); a scan runs only without the key, once per host per run or dry-run, one key type per connection,
  never two at once; connections sshd closes before login are retried after 16 s and 32 s with
  PerSourcePenalties/MaxStartups named as the likely cause.
- **2026-12-07 — A stdio "MCP for agents" server is one shared sidecar per integration on one node, reached over the
  node channel (task VM-1058).** The master cannot run containers itself, so the sidecar lives on a node and every
  JSON-RPC message travels as `mcp.sidecar` (protocol 43) answered by `command.result`, like `mcp.check`; no new tunnel
  or port. A stdio server is a single MCP session, so the sidecar initializes it once, answers each caller's
  `initialize` from that result and maps request ids, instead of one container per run (memory) or per MCP session (the
  proxy is stateless). It runs the run image only: the credential reaches the process through the image entrypoint's
  session-secret line, never Docker `Env`; a custom image would need that entrypoint. Node choice is sticky to the last
  node while it stays connected (one warm sidecar), with an optional `node` on the toggle; a credential needs a secure
  channel, like secrets. Idle sidecars stop after 10 minutes and the master stops them after integration writes that
  switch the form off; a master restart forgets where they run, so those idle out.
- **2026-12-07 — Per-run MCP tokens are minted with the session secrets and revoked by the master (task VM-1205).** The
  exception of §17.44.6 (a server that must run beside the agent) gets a token minted from the integration when the
  run's node asks for its session secrets, not at dispatch: the token then lives only in the session env (registered
  with the redactor) and is minted only for runs that really start; the run's MCP entry names it as
  `${VIBEM_MCP_TOKEN_<id>}`, so a failed mint just skips the server. The master records only the provider's token id
  (`integration_run_tokens`) and revokes at `run.ended` plus a 10-minute sweep (a master that was down at run end, idle
  interactive sessions whose container is gone, failed revokes; an expired token is closed without a call). The owner's
  confirmation is stored on the toggle and dropped when the form changes, so switching to another form and back asks
  again. Scope: the project's repos on the integration, read-only unless the toggle's `write_tools` and the run's
  `integrations.ops_write` (controller sessions count as their project controller). The provider minters are separate
  tasks because each provider mints differently (GitLab by day expiry, Gitea needs basic auth or sudo, GitHub an App).
- **2026-12-07 — Per-run MCP tokens on GitHub come from a GitHub App set up beside the personal token (task
  VM-1208).** Rather than a separate `app` auth method that would replace the personal token (and with it the git,
  registry and tracker facets the PAT drives), the App is extra setup on the same `github` row: settings `app_id`
  (optionally `app_installation_id`, else looked up on the owner) and the App's private key as the extra secret
  `app_private_key`. It is used only to mint installation tokens for MCP servers in run containers (repositories = the
  project's repos, contents/issues/pull_requests read or write, metadata read). GitHub fixes their lifetime at one hour,
  so the toggle's `ttl_minutes` does not apply on GitHub; a session started later in the run gets a fresh one. The
  token is revoked as itself (`DELETE /installation/token`), so it is kept in the master's memory under a random ref
  and never stored; after a master restart the revoke is a no-op and the token expires within the hour. A row without
  the App refuses the container form (400 `run_tokens_unsupported` naming what is missing) through the minter's new
  `unavailable(setup)` check. The add/edit dialog has no field for extra secrets yet: the App is set up with
  `vibem integration set <gh> --setting app_id=… --extra-secret app_private_key=<vault secret>`.
- 2026-12-07 (VM-1127): the `vibem` bundle is split. `main.mjs` (~13 KB) loads only the command modules a line can
  name: a lazy registry (`packages/cli/src/commands/registry.ts`) maps each module to the first words of its commands,
  and esbuild code splitting puts the modules and their shared code in `dist/bundle/chunks/`. A unit test keeps the
  registry and `COMMANDS` in step. On the amd64 node, compared with the 800 KB single file: `--version` 81 → 64 ms
  cold, 68 → 56 ms warm; `next` −10 ms, `task show` and `node ls` −4 to −5 ms. Top-level `vibem --help`, `vibem help`
  and unknown commands load every chunk and are ~30 ms slower (~120 ms cold). Nodes copy `chunks/` with the bundle
  into the session CLI dir, and the chunks are part of its hash.
- **2026-12-08 — Pipeline ssh/http `via_node` run in a run-image container on the node, not a new node protocol
  message (task VM-1151).** The node target's `script.run` already delivers secrets as session env (never in a
  message), enforces timeouts and stops on cancel, and the run image has OpenSSH and Node 22; a scratch workspace
  (`repos: []`) skips the checkout. So no node protocol change and nodes of any protocol ≥ 17 work. Consequences:
  (1) only project pipelines (`script.run` belongs to a project); (2) key scans for a via-node step run from that
  node too (a scan from the master may reach another host or none), one container per key type, with the same pins
  and checks (`HostKeys` with a per-step key scan), so a scan is not shared with the master's or another step's;
  (3) the log comes when the container ends (no live lines); (4) the dry-run starts no container, so it does not
  check a via-node host key.
- **2026-12-08 — Docker-host integrations keep the engine in `settings.docker_host`; pins stay on the step (task
  VM-1157).** An integration's `url` is http(s) without credentials (§17.44), so a Docker engine
  (`tcp://host:2376`, `ssh://user@host`) goes in the provider setting `docker_host` (a dialog field), the SSH key or
  TLS client key in `auth.secret` and the TLS CA and client certificate in `auth.extra.ca`/`cert`. Host key pins of
  an ssh:// engine are written into the pipeline's steps that use the integration, like an inline url, not into the
  integration: a pipeline run never changes an integration, and the pin stays owner-visible in the pipeline history.
- **2026-12-08 — External refs in a pipeline are read once when the run starts (agent decision, task VM-1218).** A run
  resolves every external ref of its pinned version before the first step instead of at each use: steps keep their
  synchronous secret lookup, a Vault outage fails the run before anything was deployed (never halfway), and one run
  sees one value even if the secret rotates while it runs. A global pipeline may name only integrations that are not
  limited to projects, the same rule as its vault secrets.
- **2026-12-08 — Untrusted issue tasks: an explicit mark, approval by moving them on (agent decision, task VM-844).**
  The mark is a task column (`untrusted`, with `external_url` and `trust_approved_by`), not derived from
  `source: external:*`: CI-failure bug tasks keep `external:<kind>` and stay trusted. Issues by the repo owner are
  trusted; everyone else's (collaborators too) are untrusted. There is no separate approve action: the owner or a
  controller moving the task to ready (or starting it, or answering the intake card with "Create task (ready)") is the
  approval; the `system` actor and inbox auto-answers never approve. Pull-request review comments stay unquoted in the
  handoff (the reviewers of VibeMachine's own pull requests); only issue comments are quoted as untrusted data.
- **Trackers are issue sources of the provider sync, not a sync of their own** (agent, VM-846, 2026-12-08): a
  `tracker` facet exposes the git provider's issue methods keyed by a scope (a Jira project key), and a tracker named
  in `issue_sources` replaces the repo host for the project's `issue_sync` repos. Intake rules, cards, untrusted
  marking, comments and the done report are shared code, and the links stay `git_links` of the repo. Status sync both
  ways keeps one agreed status per link (`reported`); VibeMachine wins when both sides moved, the tracker never sets
  statuses runs own, and a move the task cannot make (e.g. ready for an unapproved untrusted task) is reverted on the
  issue. Jira fixtures are synthetic (scripted site) until a test Jira Cloud site exists.
- **Plane on synthetic fixtures, comment numbers from creation times** (agent, VM-847, 2026-12-08): a self-hosted Plane
  needs five services and well over the 512 MB a light integration service may use, so its contract runs on fixtures
  generated from a scripted instance (as the acceptance allows). Plane comment ids are UUIDs while the provider sync
  orders comments by a numeric id; the adapter uses the creation time in ms, which orders them the same way.
- **Pull-request review comments are trusted only from owners and collaborators** (agent, VM-1305, 2026-12-08): this
  refines the VM-844 entry (review comments unquoted). On a public repo anyone can review VibeMachine's pull requests,
  so comments by authors below collaborator are quoted as untrusted data in the handoff and their "request changes"
  reopens nothing. A provider without an author lookup (Bitbucket) therefore quotes every review comment.
- **Pushes through the git proxy are never thin** (agent, VM-1271, 2026-12-08): this replaces the VM-806 rule that a
  thin delta is judged by its result size and literal inserts. A secret whose distinctive part is copied from the base
  (a private key filled into a template with the BEGIN/END lines) passed that way. The master has no git binary and no
  copy of the upstream's objects to rebuild a delta, so the proxy adds `no-thin` to the receive-pack ref advertisement
  (HTTPS and SSH remotes): git then sends every changed object whole and the scan sees whole files; a pack that still
  holds thin deltas (a client that ignores the capability) is refused with "git push --no-thin". Pushes grow by the
  size of the changed files (compressed), which the push size limit already bounds.
- **Deploy targets record their rollback point on the log stream** (agent, VM-1286, 2026-12-08): `$VIBEM_OUTPUT` is
  printed when the step ends, so a step the node kills at its timeout lost what kubernetes/portainer/docker steps
  record for a rollback, exactly when the rollback is needed. The scripts print `<marker> key=value` lines (marker in
  `VIBEM_RECORD`) before they change anything; the target keeps them out of the log. The node's hard timeout is kept
  (no inner `timeout` in the wrapper). A docker step killed before its epilogue cannot tell which containers changed,
  so every container it saw before is kept with its earlier image: a rollback may redeploy unchanged containers with
  the image they already run, which is harmless, while missing one is not.
- **Creating guards refuse the call, the run goes on** (owner request, VM-1309, 2026-12-08): run guards on creating actions (`tasks_created`, `inbox_items`,
  `prompt_edits`, `memory_entries`) refuse only the call over the limit (429 `guard_exceeded`, `stopped: false`, a
  `hint`); the run goes on, the owner gets one low-urgency notice per run and guard (updated with the refused count)
  instead of a "Run stopped" health item. Two bug-hunt research runs were cut off before their report while filing real
  findings. `api_calls` still stops the run at the first excess; `guards.stop_after_refusals` (default null = off)
  stops a loop of refused creating calls in a row.
- **Placement memory mode `used`: recent peak + headroom, with guards** (owner request, VM-1311, 2026-12-08): a second
  `placement.memory_mode` counts an active run's memory as `max(peak over the last 10 min × 1.3, 512 MB)` instead of its
  request, so a node whose runs use a fraction of what they reserve takes more of them; `reserved` stays the default.
  The peak window lives in the master's memory (fed by the `node.heartbeat` events), not in the database: a restart
  only makes runs count their request until they are measured again, the safe direction. Guards instead of a new node
  report: an OOM kill on the node (a run failed `oom…` or one that lost a process to it, found among the node's 50
  newest runs) switches that node back to reserved for `placement.memory_oom_fallback_min`, and swap use above
  `placement.memory_swap_max_pct` stops new runs in used mode. PSI was not reported by nodes yet, so it was not a guard
  (added by VM-1317). The node layer is a node setting (`inherit|reserved|used`); the node page and `vibem node show`
  show the global config's view, a project with its own mode counts its own runs its way.
- **Memory PSI as a used-mode guard: `full` avg10 above `placement.memory_psi_max` (agent, VM-1317, 2026-12-08).**
  Nodes report `/proc/pressure/memory` (`some`/`full` avg10 and avg60) in every heartbeat, the quick one of an
  overloaded host too (a synchronous procfs read). The guard uses `full` avg10 (all non-idle tasks stalled on memory,
  the thrashing signal, as systemd-oomd uses `full`), not `some`, which a busy build with page-cache churn raises
  without harm; default 10 %. avg10 reacts within a heartbeat or two and recovers as fast, so a short spike holds
  placement only briefly. A node without PSI (or a stale heartbeat) is not checked: swap and OOM guards remain.
- **OpenRouter provider: an API-key account on opencode, credits from the key, the run's model declared (agent,
  VM-1313, 2026-12-08).** (1) `openrouter` joins `PROVIDERS` like gemini (api_key only, `OPENROUTER_API_KEY`; node
  protocol 44 for `run.start.provider` `openrouter`). (2) Credits: Test reads `GET /api/v1/key`; a key with a credit
  limit becomes a `credits` provider window (never a blocking window) and remaining ≤ 0 = `exhausted`, credits back =
  `ok`. Only the Test reads them: health never calls providers (VM-824), so a run's 402 is what marks a key exhausted
  between Tests. (3) Measured with opencode 2.4.5 against a fake OpenRouter: it asks `/api/v1/models/user` first and
  allows only that list plus models declared in its config, so the node declares the run's model rather than limit
  runs to a catalog; ids are kept as `openrouter/<vendor>/<model>` so a bare `anthropic/...` never gets mistaken
  for another provider. (4) Cost = OpenRouter's billed `usage.cost` as opencode reports it; no price table entries.
- **OpenRouter routing: integration settings into opencode's provider options, protocol 45 for openrouter runs
  (agent, VM-1314, 2026-12-08).** (1) The openrouter integration's settings take `provider_order` (OpenRouter provider
  slugs) or `preset` (a preset slug), and `data_collection` (`allow|deny`, default `deny`); its schema is strict (an
  unknown key or a list with a preset is a 400), and a settings PATCH of an account-backed row now replaces the settings
  like on every other row (keeping only the mirror's `account_kind`), so a dropped order cannot linger beside a new
  preset. (2) Measured with opencode 2.4.5 against a fake OpenRouter: `provider.openrouter.options.provider` goes into
  the request as OpenRouter's `provider` object and `options.preset` as `preset`, unchanged, so the node writes
  `{provider: {order?, data_collection}, preset?}` there (fixture `requests-openrouter-routing.json`). (3) The master
  sends the routing as `run.start.openrouter` (protocol 45), and openrouter runs need protocol 45: a protocol-44 node
  would ignore the field and send prompts without `data_collection: deny`, which must not happen silently. A node with
  no routing on an openrouter run writes `deny`. `allow_fallbacks`, `sort`, `only`/`ignore` and the other routing keys
  are not offered yet (strict schema; a later task can add them).
- **OpenRouter through Claude Code: per-integration `harness: claude`, anthropic/* models only (agent, VM-1316,
  2026-12-08).** (1) The harness is a run property (`run.start.harness`, protocol 45 together with VM-1314): the
  master sets `claude` when the account's integration says `harness: claude` and the model is `anthropic/*`; any other
  model of that integration stays on opencode instead of failing, so one OpenRouter key serves both. (2) The node runs
  `ClaudeCodeAdapter` per OpenRouter's Claude Code guide: base URL `https://openrouter.ai/api`, the key as
  `ANTHROPIC_AUTH_TOKEN` (copied on the node from the session secret, never in the stored env), `ANTHROPIC_API_KEY`
  empty, nonessential traffic off (the run's egress allows openrouter.ai only); `--model` is the id without
  `openrouter/anthropic/`, which OpenRouter maps to its Anthropic model — not checked against the live API here (no
  key; live check with the VM-1216 smoke accounts). (3) Claude Code sends no OpenRouter `provider` object, so
  `data_collection: deny` cannot be enforced per request: `harness: claude` is refused with `provider_order`/`preset`
  and without an explicit `data_collection: allow`, instead of silently dropping the default deny.
- **A silent cordoned node goes `unreachable` too; the master's own cordons are not swept (agent, VM-1278,
  2026-12-08).** A cordon stops new runs but lets active ones finish, so a node cordoned by the owner (or left cordoned
  by a drain, or without a recorded reason) and then powered off must have its runs lost after the grace like any other
  node (VM-4). The sweep marks it `unreachable` and keeps the reason (a reason-less one becomes `owner`), so it comes back
  `cordoned` (VM-557). `protocol_mismatch` and the update cordons (`image_update`, `auto_update`, `update_plan`) stay
  out of the sweep: a mismatched node reconnects without heartbeats (it would flap every sweep) and the update flows
  read `status: cordoned` while the node restarts.
- 2026-12-08 (task VM-1325): **master image: an unknown uid gets a passwd entry; no setuid binaries.** Compose runs the
  master as `VIBEM_UID:VIBEM_GID` (the host user, often not 1000), which the image did not know, and OpenSSH's ssh
  refuses to start without a passwd entry ("No user exists for uid 1001"): every pipeline ssh step, the docker-over-ssh
  target and SSH git remotes failed on such installs (the master's tests run as uid 1000). Like the run image
  (VM-752), `/etc/passwd` and `/etc/group` are writable and the entrypoint appends a `vibem` entry (HOME = a writable
  HOME, else the data dir, else `/tmp/vibem-home`). The master container keeps Docker's default capabilities, so
  every setuid/setgid bit (su, passwd, ssh-keysign, …) is removed at build: a forged entry then gains nothing.
  nss_wrapper was not chosen: an LD_PRELOAD on the whole master process for one binary, and an extra package.
- 2026-12-08 (task VM-1331): **release compose = an overlay with a pull-only run-image service.** The published
  images run through `docker-compose.release.yml` on top of `docker-compose.yml` (`build: !reset null`, GHCR images of
  `VIBEM_TAG`), not a second full compose file: every setting, profile and volume stays in one place and cannot drift
  between the source and the release install (compose 2.24+ for `!reset`, already needed by the IT overrides).
  `VIBEM_TAG` is required (`${VIBEM_TAG:?}`) so a release install is always pinned and the update check can compare
  versions. The node never pulls a run image it lacks (only the master's from the platform registry, VM-298), so the
  overlay adds a `run-image` service whose only job is that `up`/`pull` fetches the run image of the same tag; its
  stopped container keeps the image referenced.
- 2026-12-08 (task VM-1332): **one-line installer: compose files + .env in /opt/vibemachine, no generated secrets.**
  `install.sh` installs the release compose (VM-1331) rather than a bundle: the same files the docs describe, managed
  with plain `docker compose` in the install dir (`COMPOSE_FILE`/`COMPOSE_PROFILES`/`COMPOSE_PROJECT_NAME` in `.env`).
  It writes no secrets: the master generates its vault key in its data volume on first start and the owner password
  is set through the printed setup code, so nothing secret sits in `.env` (still 0600). `.env` is rewritten on every
  run from the options and what is installed (re-run = repair/move to `--version`), keeping the user's lines below a
  marker. Health is read from the image's HEALTHCHECK and setup state from `/api/v1/auth/me` inside the container, so
  a firewalled port does not fail the install. Docker is never installed by the script (owner plan: print the
  distro's line instead).
- 2026-12-08 (task VM-1333): **nodes of a published master pull GHCR directly; the registry is the fallback; no forced
  auto-update.** A master on `ghcr.io/vibemachine-hq/vibemachine:<tag>` gives nodes exactly that ref (one multi-arch
  manifest, public): no per-arch builds into the platform registry, no credentials. Runs try the published run image
  first and the platform registry second, so a node without internet still works when the registry has the image
  (filled by `vibem node image build --run`). The node auto-update channel stays `off` by default (the owner decides
  when nodes restart); instead a node behind the master's version shows the `behind_master` problem saying why it is
  not updated and how (Update node, or the channel). "Published" is a registry-qualified image name; a master on a
  local `vibemachine:<tag>` (source builds, the owner's own deploys) keeps the registry path unchanged.
- **One configurable commit identity per project; owner-only; API merges stay the provider's** (owner request,
  VM-1337, 2026-12-08): the three hard-coded identities (`VibeMachine agent`, `VibeMachine <vibemachine@localhost>`,
  `VibeMachine import`) become `git.identity`, default the one most commits already carried (`VibeMachine agent
  <agent@vibemachine.invalid>`). It is a strict owner key: an agent that could change it could make its own merges look
  like someone else's. The node gets it as an optional run-start/merge field without a protocol bump (older nodes keep
  the default, nothing breaks). Merges a git provider performs through its API keep the provider account as author:
  those APIs either ignore an author or need extra per-provider calls, out of scope here. The optional
  `mode_suffix` was left out.
- 2026-12-08 (task VM-1248): **the master's generated keys are rotated by deleting them.** API.md already said that
  deleting `VIBEM_VAPID_KEYS` rotates the Web Push keys, but `DELETE /secrets/:name` refused it (and `VIBEM_ANSWER_KEY`)
  with a 409 saying "delete it to rotate". DELETE of these two now works; the push service and the answer links drop
  their cached key once the vault no longer has it, so the running master generates new ones on next use. POST and
  PATCH stay refused; deploy keys stay refused everywhere. Settings › Secrets shows them as `system · …` with Rotate as
  the only action.
- **2026-12-08 — The master update check reads GHCR tags and GitHub releases without a token; Update now is the
  self-update pipeline (task VM-1334).** The tags of the published image are the truth of what can be deployed (a
  GitHub release without its image cannot be pulled), so the check lists them through the registry's anonymous pull
  token and only reads the release notes from GitHub; `main` takes the newest commit that already has its
  `sha-<short>` image. The find is a small file in the data dir rather than a table: it is a cache of a remote state,
  rebuilt by the next check. It joins the one Updates digest item instead of an item of its own (a new version is not a
  problem). Update now starts the existing global `self-update` pipeline with `TAG` instead of a second update path,
  so backup, health check and rollback stay in one place; a global pipeline is the owner's, so the global
  controller's `vibem system update apply` starts the run itself but it waits for the owner's approval card.
  `updates.auto_apply` is off by default (owner plan 2026-12-08: notify, never auto-update unless turned on). *Superseded 2026-12-11 (VM-1582): the master never updates itself.*
- **2026-12-08 — install.sh installs update themselves through a helper container that runs the release's install.sh
  (task VM-1345).** The master of an install.sh install has the host's Docker socket but no SSH to the host, and the
  update replaces the master's own container, so the work runs in a detached container the restart does not end
  (`docker:27-cli`: compose and busybox, which install.sh needs; the master image has no compose plugin). Running the
  target release's install.sh instead of a second update script keeps one code path that knows how a release is laid
  out (compose files, `.env`, run image, health wait), and it is what the owner would run by hand. The steps are a
  new pipeline target `self` (global pipelines only) rather than hidden code, so the run, its approval card, logs,
  resume after the restart and the rollback step are the pipeline's like any deploy; the pipeline is created once at
  start and stays the owner's to edit or delete. *Superseded 2026-12-11 (VM-1582): the master never updates itself.*

- **2026-12-08 — Releases are cut by a tag push; the GitHub Release waits for the images and carries the changelog
  section (task VM-1335).** One trigger (`v<package version>`) for images.yml and release.yml keeps the image tags, the
  release and install.sh's `releases/latest` on the same commit; the release job polls the tag's Images run instead of
  a `workflow_run` trigger so a dispatch (dry run) of an existing tag behaves the same. The notes come from
  `CHANGELOG.md` (generated from commits and done tasks, edited by hand) rather than GitHub's generated notes, because
  the history is one long series of agent commits whose task keys say more than PR titles. The assets are the three
  files install.sh fetches plus `SHA256SUMS`; image signing (cosign) is left for later: GHCR images already carry
  SBOM and provenance attestations (VM-61).
- **2026-12-08 — The notify role writes `notifications.channels` in the same config write; nodes get ntfy/Telegram
  targets by name** (task VM-1354, part of VM-1322; SPEC §17.44.5, §17.37). The role used to reach the channels through
  the legacy bridge after the write (built-in channels only), which also had to guess which channels the role did not
  speak for. A `rolePatch` hook of the config service extends the patch that sets the role, so the role and the
  channels change together, per layer, and a patch that sets the channels itself wins. An added integration with no
  route yet joins the events already routed somewhere, because a channel without routes delivers nothing and "switch
  it on" should mean notifications arrive. The master-down watchdog keeps its per-channel slots for older nodes and
  adds an optional `integrations` list (no protocol bump: older nodes drop the unknown key); only ntfy and Telegram,
  the providers a node already pushes to without the master.
- 2026-12-08 (task VM-1256): **the run preview answers a refused start with 200.** `POST /projects/:id/runs/preview`
  backs the Start run confirm, and "no node can take the run" (or a paused project, a budget, a repo without a
  remote) is a normal state of that dialog, but its 409 logged a failed request in the browser console on every open
  and field change, which e2e and click-QA count as errors (VM-616's rule). The preview now answers 200
  `{refused: {code, message, details}}` with exactly the start's 409 error body; the web turns it back into the same
  error, so the dialog and Start anyway are unchanged. The start itself keeps its 409s; 404 and 403 stay errors on the
  preview too. The route is not an MCP tool, so agents see no change.
- **2026-12-08 — A project switches to another git provider after its repos were moved by hand (task VM-1355).**
  Decision 59 keeps moving a project between providers a manual job (mirror → push → change remote), but its last step
  was missing: the project stayed on the old provider, so the new remotes got the old provider's credential, merges,
  protection and the PR/issue sync went to the old provider. The owner's move of VibeMachine to GitHub (2026-12-08)
  needs that step. `POST /projects/:id/git-provider {provider, dry_run?}` (owner only, `vibem project move-git`)
  switches `Project.git_provider` once the new provider hosts every repo the old one still hosts (both asked through
  their API; a 409 with `details.reason` `not_hosted` names the others), sets `provider_access` per repo to "the new
  provider hosts it" and drops the project's PR/issue links (their numbers name other objects on the new provider: the
  sync would reopen or close the wrong tasks). Repos are not copied: that stays by hand, as decision 59 says. PATCH
  still refuses `git_provider`.
- **2026-12-08 — Nodes push repos of a GitHub App provider through the master's git proxy (task VM-1355).** An App's
  installation token lives an hour; the node got one copy at session start and pushed with it after runs of up to
  several hours. A provider reports `gitCredentialExpires()`; then its http(s) repos are named in the node-only
  `VIBEM_GIT_NODE_PROXY_REPOS` with the node's proxy token (as SSH repos, VM-963) and the node rewrites them to the
  proxy, which reads the credential per request. A personal token keeps the old path.
- **2026-12-08 — The update channel `main` becomes `prerelease`: nightlies of develop and release candidates (task
  VM-1360).** With the move to GitHub, work lands on `develop` and `main` only gets releases, so a `main` channel
  would follow nothing new. `prerelease` offers the newest by semver of releases, rcs and nightlies (never older than
  the newest release); a stored `main` is read as `prerelease`, so no config migration. A nightly is built at 02:00
  UTC only when develop changed and its CI passed, as `X.Y.Z-nightly.YYYYMMDD` (the next patch: semver puts it after
  the current release and before the next) and gets a git tag of the same name, because install.sh and the
  install.sh self-update read compose files and install.sh by the image tag's name. CI now runs on pushes to develop.
- **2026-12-09 — GitHub is the primary host of the code repo; the Gitea keeps a backup mirror (task VM-1379, after
  the VM-1355 cutover).** The owner's move to GitHub (decision log 2026-12-08) was carried out: the code repo lives at
  `github.com/vibemachine-hq/vibemachine`, runs merge into `develop` there through the GitHub App, `main` changes only
  through the `release` pipeline, and the former primary Gitea gets a private auto backup mirror after every merge.
  This replaces the "push mirror of the primary Gitea's `main`" in decision 68; the public/private split itself
  stays. Release tags are pushed to GitHub directly (`docs/RELEASING.md` step 6). The live cutover showed that
  `PATCH` of a repo's `remote` kept its `credential`: a repo moved to the new provider had to have it cleared
  (`vibem repo set <repo> --no-credential`) before `vibem project move-git`, or the move counts it as not hosted and
  gives it no provider access.
- **2026-12-09 — A remote moved to another host drops the old host's credential (task VM-1380).** A repo credential
  is bound to a host: kept across a remote change to another scheme, host or port it is sent to the new host on every
  fetch and push (the mirror fetch prefers it over the provider's access) and it makes the provider move treat the
  repo as not hosted. The change now clears it unless the same call sets a credential, and says so in the answer
  (`warnings[credential_dropped]`, printed by `vibem repo set`, shown on the Repos page). Same origin keeps it. An ssh
  remote with a key switched to https on the same host is no longer refused for the kept key: the key is dropped.
- **2026-12-09 — Installations run published images pinned by digest; an approved update deploys exactly the
  approved image (task VM-62).** Building on the host was the only way to deploy before the GHCR images (VM-61); now
  the release overlay takes a whole image reference (`VIBEM_IMAGE`, besides `VIBEM_RUN_IMAGE`), and deploys start
  `<registry>/vibemachine:<tag>@sha256:<hex>`: the tag stays readable (About, node updates: `publishedImage` keeps
  tag and digest, nodes pull the pinned reference), the digest decides what runs, so a moved or re-pushed tag never
  changes a running install behind the owner's back. The update check also records the found tag's manifest digest
  and Update now passes it to the `self-update` pipeline as `DIGEST`, the owner's approval card covers that run and the
  pull is pinned to it (a tag that moved since the check is refused rather than deployed). Rollback goes to the
  previous image reference, which an installation keeps next to the current one. A local build stays the fallback
  for unreleased code. For an operator's own deploy of a Docker host with a socket proxy (the dev deploy job, task
  402), pulling replaces the classic-builder workaround: no build runs in the job at all when the commit's image is
  published.
- **2026-12-09 — GitHub CI: no runs on develop pushes, a nightly full gate on develop, pre-release images from main
  (task VM-1386, owner decision "develop → nightly-tested main → release tag").** VibeMachine's own test runs gate
  every change on develop, so a GitHub CI run per develop push only repeated them. Instead the nightly workflow runs
  the full gate with the whole e2e suite on GitHub's runners once per develop head (the commit check `Nightly gate`;
  a commit that has it is not tested again unless forced), the `nightly-promote` pipeline merges a green develop into
  main, and a push to main publishes the pre-release images and moves the `nightly` git tags — the same tags and
  versions as the VM-1360 nightlies, so masters on the prerelease channel and install.sh keep working. The pre-release
  version is computed in one place (`nightlyVersion`), and a main push no longer depends on the repository's default
  branch (it is develop since the GitHub move, so main pushes had stopped getting their tags).
- **2026-12-09 — The nightly flow's pipelines: nightly-promote merges exactly the gated develop commit, the release
  only tags main; the nightly gate job is never skipped (task VM-1388).** `nightly-promote` (schedule, no approval)
  reads the newest `Nightly gate` check of the develop head (the git target's new `check_ci check`: only that name
  counts and it must exist), then merges develop into main with `expect` pinned to the checked sha — a develop that
  moved since the check merges nothing rather than shipping untested commits — and `fast_forward`, so main mostly
  equals a tested develop commit instead of collecting a merge commit per night. The release pipeline no longer merges:
  it reads the version on main, requires main's CI green and tags exactly that checked commit (v0.5.0 was the last
  release cut by the merging pipeline of VM-1361). GitHub reports a skipped job's check as green, so a skipped
  `Nightly gate` (no gate that night, or a failed decision) would have read as a pass: the gate job now always runs and,
  without a gate, only repeats the earlier result (green only after a green gate). For the same reason only a green
  gate counts as tested; a red develop head is tested again the next night (this changes VM-1386's "any result",
  which a failed decision would otherwise have made permanent).

- **2026-12-09 — nightly-promote merges the newest gated develop commit even after develop moved on (task VM-1405,
  global controller review).** Runs merge into develop around the clock (20–50 merges a day), so by the 07:00
  promotion the head has almost always moved past the commit the 01:00 `Nightly gate` tested, and VM-1388's "a
  develop that moved since the check merges nothing" would rarely advance main. The gate step now searches
  (`check_ci` `search: 50`) for the newest develop commit with a green `Nightly gate`, and `merge` with `expect`
  merges exactly that commit (`MergeBranchInput.sha`) on hosts that can (`capabilities.mergeCommit`: GitHub, built-in);
  hosts that merge only branch heads keep refusing when the head moved. Still never an untested commit; this replaces
  VM-1388's "moved since the check merges nothing" for hosts that merge a commit.

- **2026-12-09 — A limited controller moves to a free account at once (task VM-1418, owner request).** VM-645 moved
  only an idle controller session to another account; a running one, or a turn that failed on the limit, held its
  messages until the original account's reset even while another account was `ok`. Now every case first asks the
  runs' account choice for the controller mode (so `limits.accounts`, `reserved_accounts` and `account_strategy`
  apply) and refreshes the session onto the account it names; the hold until the reset stays only for "no account
  free". A mid-turn move first persists the turn's messages (nothing lost if the master stops), so a running session is
  cut off mid-turn here — unlike the automatic token refresh, which waits for idle: the turn has already failed.
- **2026-12-09 — `ci:` follow-ups read completed workflow runs from the webhook, else poll only while one waits (task
  VM-1421).** A controller waiting for a nightly had to wake on a timer and query GitHub itself. Completed GitHub
  Actions runs now become `git.workflow_run` events, recorded once per host run: the `workflow_run` webhook (added to
  the GitHub hook's events; its failures are still reported job by job through `workflow_job`, so the run adds no
  second CI-failure task) and, for installs without the webhook or hooks installed before it, a poll of
  `GET /repos/:o/:r/actions/runs?status=completed` every 2.5 min — only for projects and branches a `ci:` follow-up
  waits on, so an idle master makes no Actions calls. A run counts when it *completed* after the follow-up was set
  (the API query looks a day further back so a long run started earlier is found). Gitea/GitLab are refused with a
  reason for now: their adapters have no workflow-run listing.
- **2026-12-09 — The global controller trashes the workshops it created, with the owner's confirmation (task
  VM-1423, owner request).** Decision 65 kept deleting projects owner-only, so throwaway workshops a controller made
  stayed around. Projects now store `created_by` (backfilled from the `project.created` event's actor, else the
  owner), and `DELETE /projects/:id` (plus its deletion plan) opens to the global controller only for a workshop or
  archived project whose creator is that controller; the call is destructive (confirmation card) and the trash rules
  are unchanged. A project controller never creates projects, so the route stays out of its scope. Anything else is
  refused with the owner-only 403 before a card is raised, so the owner is never asked about a call that cannot pass.
- **2026-12-09 — A revisit task only when the default was used, one per item (task VM-1425, owner request).** Any
  non-default answer to a question with a default filed a P1 "Revisit assumption" chore, even when the asking run was
  still working and simply read the answer, or the linked work was cancelled (VM-1406). The master cannot see whether
  a running agent already built on the default, so "used" means: the item auto-resolved, the asking run ended, or a
  linked task reached `review`/`verified`/`done`. Agent decisions (`vibem assume`) count as used at once. Every path
  reuses an existing revisit of the item (thread line `Revisit task: <KEY>.`, older ones by their description) and
  files none when all linked tasks are cancelled (a thread note says so).
- **2026-12-09 — The bundled Gitea profile is removed (task VM-1453, owner request).** The master's built-in git
  server (git + registry) is the bundled git host; shipping a second one (`gitea` + `gitea-init` compose services, the
  token-file import, `scripts/gitea-bundle-it.sh`) only cost maintenance. Supersedes decision 4's "bundled Gitea" and
  the 2026-12-03 entry on its provisioning; Gitea stays an external git integration. Existing installs are not
  broken: the update does not remove the container or volumes (compose leaves the orphan), and the master turns an env
  `gitea` provider whose URL disappeared into an added provider with the same URL, owner and token secret instead of
  leaving its projects without a provider. Rejected: keeping a deprecated profile for one release (it would keep the
  provisioning code alive and new installs could still pick it).
- **2026-12-09 — Seven project tabs, no "More" (task VM-1440, design VM-1426, owner answer a).** Supersedes VM-1144's
  More row. A product project's tabs are Controller · Board · Runs · Workbench · Memory · Automation · Settings; the
  project Inbox tab became the header's **Needs you · N** button (the global Inbox filtered to the project). Old tab
  URLs redirect to the new homes with a one-time note. The follow-ups redraw the new homes (Board › Lanes VM-1442,
  Board › Milestones VM-1443, Controller chats VM-1444, Automation VM-1445, Settings › Repos & Git VM-1446,
  Workbench › Containers VM-1447); until each lands, its home shows the earlier page so no function is lost (owner OK
  on the assumption 2026-12-09). Settings › Repos is `?section=repos` (Settings sections are query parameters), not
  the design's `settings/repos`.

- **2026-12-09 — Board toolbar in one row; Done shows the last 7 days (task VM-1441, design VM-1426).** The Board's
  filter selects and toggles move into a Filters popover at every width (the count of active ones on the button), the
  active filters show as removable chips, and the lane strip above the toolbar becomes one "Lanes: N open" chip in the
  same chip row, collapsed by default everywhere (it was open on desktop, VM-481). Kanban's Done shows the tasks done
  in the last 7 days with "Show all N" (it was the latest 10). On phones the view switch is full width, Filters,
  Board and + Task are icon buttons and the column switch replaces the column headers. Why: on a project of real size
  the toolbar and lane strip took ~180 px at 1280 and the first card started at 700 px on a phone; Done listed 1,263
  cards. Every filter stays reachable and in the URL.

- **2026-12-09 — Lane settings in a LaneDrawer on Board › Lanes (task VM-1442, design VM-1426).** The per-lane forms of
  the Lanes tab (VM-1014) move into a drawer opened from each swimlane's Settings (`?lane_settings=<key>`); the lane
  controls (limit, + Lane, closed lanes) sit above the swimlanes; `/projects/<slug>/lanes` keeps redirecting to
  `board?view=lanes` (VM-1440). Every VM-1014 setting stays editable. Why: the tab stacked an open form per lane over
  full task lists (3,928 px for 3 lanes at 1280); Board › Lanes with 3 lanes is now ~1,130 px.

- **2026-12-09 — Board › Milestones as a grouped table (task VM-1443, design VM-1426).** The Milestones cards
  (VM-1016/1129: sorted by progress with finished ones last, a sort row, move arrows, Hide finished) become one dense
  table grouped Current → Open, work left → Nothing left, check acceptance → Done (collapsed), in plan order by default
  (`?msort=progress|due` sorts inside the groups); rows expand in place, the drawer (`?m=`) stays behind Details, a
  milestone with nothing left gets **Check…** on its row (one dialog records pass or failure), and the open group is
  reordered by drag or Alt+↑/↓ instead of arrows. The dependency graph moves from `?view=graph` (which the Board's
  `view` now owns) to `?graph=1`; the old URL redirects. Why: 19 milestones took 4,102 px at 1280 with five finished ones
  first and the current one tenth, and finished-but-unchecked milestones offered no action; the table of the same 19
  is ~1,060 px with the current one first.
- **2026-12-10 — Automation tab of compact rows (task VM-1445, design VM-1426 artboard 07).** Pipelines, rules,
  schedules and runbooks become one-line `AutomationRow`s under `AutomationSection` headers, with a section switch
  (`?section=`) at 1280 and the rule execution log as one line linking to Activity. Supersedes VM-426's `RuleCard`
  clause chips and VM-429's runbook cards sized to their content: the clauses become the row's trigger text, a
  runbook's inputs, needs, expectation and ask | auto switch a small line under its row. Edit, Delete, Test…, Runs and
  Schedule… move into each row's ⋮ menu; the switch and Run stay on the row. Settings › Automations, `/pipelines` and a
  workshop's Runbooks tab share the rows. Why: the four former tabs held one or two items each and the schedules sat
  below the fold of Automations; one page of rows shows all of a project's automation in one screen.
- **2026-12-10 — Settings › Repos & Git (task VM-1446, design VM-1426 artboard 08).** A project's repos and its
  commit identity share one Settings section, "Repos & Git"; the Git section is gone (`?section=git` opens Repos &
  Git, the old Repos tab URL redirects there since VM-1440). The repo cards become one row each (name with role and
  hosting pills, remote, branches · path, integration · mirror count, Edit, Remove) that open in place to the run
  branches, credential, push rules, integration, issue sync and mirrors; `?repo=<name>` opens one from a link.
  Why: both edited the same git setup on two pages, and two 500 px cards per repo pushed the commit identity off screen.
- **2026-12-10 — Controller and chats in one list (task VM-1444, design VM-1426 artboard 06).** A product project's
  Controller tab lists its manual chats beside the controller: a 248 px list with the controller pinned first, then
  the chats with New; `?chat=<id>` opens a chat, no id the controller. Phones get a switcher (a select of the same
  list) and a New button. The Controller · Chats switch and the empty "Pick a chat" pane are gone; `?view=chats` is
  no longer a state (the old `chats` / `chats/<id>` URLs redirect to `controller` / `controller?chat=<id>`).
  Workshops keep their Chat tab. Why: two tabs with two chat UIs, and a chats page that opened on 900 px of nothing.
- **2026-12-10 — CI runs from VibeMachine: `vibem ci ls|run|wait` (task VM-1470).** The controller starts the GitHub
  Nightly itself and follows it instead of the owner clicking Actions › Run workflow. Built as generic git ops of the
  repo host (`ci.runs`, `ci.run` read; `ci.dispatch` write) rather than new routes, so the API, MCP (`callIntegrationOp`)
  and the rights (`integrations.ops_read|ops_write`: dispatch by default controllers only, no owner approval — it
  changes no code and costs only CI minutes) come from the op catalog. GitHub names the started run
  (`return_run_details`); a server that does not gets a plain dispatch and one lookup of the newest manual run. The
  GitHub App permission `actions` is now required at write (Actions: Read and write); a refused call names it.
- **2026-12-10 — CI logs for agents (task VM-1382).** `vibem ci logs` (op `ci.logs`) reads a run's failed or named
  jobs' logs, and every CI-failure task of an Actions job gets that job's last 200 lines attached plus its highlights
  in the handoff, so runs and the controller see which tests failed without the owner pasting the log. The tail and
  highlights are cut on the master (timestamps and colours removed, at most five jobs and 96 KiB each) rather than
  handing over whole logs, which run to megabytes; the download redirect is followed without the token.
- **2026-12-10 — Release notes since the previous release (task VM-1477).** Owner request: every release and
  pre-release says what changed — a release since the previous release (all nightlies together), a nightly since the
  previous pre-release. One generator (`scripts/release.mjs changes`) groups the commits between two refs by task key
  into Security, Features, Fixes and Other and folds tests/CI/release chores into a count. A release no longer needs a
  hand-written CHANGELOG.md section (one written by hand still wins): the Release workflow generates it, with the
  `## Unreleased` notes on top, and commits it to develop afterwards, because the tag's commit on main cannot change
  and the version bump is automatic (VM-1479). Task titles are only used where the task list is at hand (`--tasks`);
  in GitHub Actions the commit subjects name the entries.
- **2026-12-10 — Nightlies are GitHub pre-releases (task VM-1476).** Owner decision: every nightly published from
  main keeps its own tag `X.Y.Z-nightly.YYYYMMDD` and gets a GitHub pre-release (never Latest) with the release files
  and the notes since the previous pre-release, published by images.yml's *Nightly pre-release* job right after its
  images, so it never exists without them. The moving git tag `nightly` is removed: the update check takes a
  nightly's notes and commit from its pre-release (the image tag `nightly` stays). The newest 14 nightlies are kept;
  older ones lose pre-release and git tag together (their GHCR images stay). A second main push on one day moves
  that day's tag and replaces its pre-release rather than inventing a second version of the day.
- **2026-12-10 — Versions move by themselves (task VM-1479).** Owner decisions: develop's package.json always carries
  the version the next release gets. The release pipeline tags main and then moves develop to the next patch (git
  `set_version`, one commit through the repo host; nothing when develop is ahead already), so nightlies take
  package.json's version as it is (no next-patch arithmetic, except when main still carries a tagged version) and
  pressing release again after a nightly releases the next patch. Minor and major versions are the owner's: the
  `set-version` pipeline (approval) sets a higher version on develop. The files that carry the version are listed in
  the pipelines (eight today) rather than discovered, so a new package must be added there. The one-line installer
  uses the latest release's install.sh (`releases/latest/download/install.sh`), never main's; nightlies install by tag.
- **2026-12-10 — Postgres plan approved; only the quick wins start now (task VM-1066, VM-1520).** Owner decision (global
  controller chat, inbox item of VM-1066, option a): SQLite stays the default and only database for now. Phase 0a
  starts now: the `events` indexes (VM-1504) and a 180-day default retention of the activity log, deleted by the daily
  gc (VM-1505). The async data layer (0b, milestone M24, VM-1506..1510), Postgres for one master (phase 1, M25,
  VM-1511..1514) and master failover (phase 2, M26, VM-1515) stay in the backlog and start only when a trigger of
  `docs/proposals/VM-1066-postgres.md` §10 fires: the owner wants a second server, write p95 > 20 ms for a day, lock
  failures on 3 days, or a database above 5 GB.
- **2026-12-10 — Several Google subscription accounts rotate like Claude/Codex (task VM-1521, VM-1527).** Owner
  decision (inbox Q1 of VM-1521, option b, not the recommended a): `gemini` subscription accounts (Antigravity CLI) are
  not limited to one per installation; several are used in the normal account order, like Claude and Codex accounts.
  Antigravity's FAQ forbade "automating account rotation" until 2026-11-30 and no longer mentions it; the docs task
  (VM-1525) keeps the "terms last checked" date so a returning restriction is noticed. The other conditions stand:
  unmodified `agy`, its token never leaves its own storage, the accounts are the owner's own.

- **2026-12-10 — Test-machine file transfer uses streamed Docker archives (VM-1534).** The run-scoped API transfers Docker tar archives over protocol 46 in bounded chunks with acknowledgements, enforcing run ownership before node access. This keeps large files out of exec arguments and avoids buffering the archive in the master.

- **2026-12-10 — Test-machine CLI file copy streams one file at a time (VM-1535).** `vibem test-machine cp <local> <id>:/path` and its reverse use the streamed run-scoped archive API; local files are packed/unpacked as a single USTAR entry without buffering the payload.

- **2026-12-10 — e2e in tiers: @smoke + affected by default, the full suite nightly (task VM-1437).** Supersedes the
  VM-212 rule that test runs and merge runs force the full e2e suite. The gate's default e2e tier runs every `@smoke`
  test plus the tests the change affects (each once); when the affected tests cannot be told it runs `@smoke` only.
  The full suite (`VIBEM_GATE_E2E=all`) runs in the GitHub Nightly gate, whose failures the CI-failure intake
  (VM-1382/VM-1402) files as tasks; its JSON reports are kept as a workflow artifact.
- **2026-12-11 — CI output of our own workflows on protected refs is trusted (task VM-1538).** Since `vibem ci logs`
  (VM-1382) every run that read CI logs had its merge held as untrusted input (VM-856), although the logs were output of
  the project's own code on develop/main (controller review of the held runs of 2026-12-10). Now the CI ops judge each
  answer: a CI run started by `push`, `schedule` or `workflow_dispatch` of the repo itself (not a fork) on its default
  or merge branch, `main`, `master` or a release tag `v…` is trusted; everything else — fork pull requests, other
  `pull_request*` events, other branches — stays untrusted and holds the merge. Only writers of the repo (or its own
  schedule) can start trusted runs, which is the same trust their pushes already have. No actor allow-list: the host
  does not tell the project's App/owner apart reliably, and a writer can push code anyway. The untrusted-merge card says
  why each source is untrusted. The CI-failure intake follows the same rule: a fork's failed workflow job, even on a
  branch named `develop`, files no task (when its run cannot be read, only a failure at the branch head counts).
- **2026-12-11 — No test run for review tasks no test run can take (task VM-1540).** Review tasks behind a merge held
  for the owner's review (VM-856) made the scheduler start test runs that ended within seconds ("no actionable task"),
  in waves stopped only by the stall cooldown, each wave raising "runs without progress" items (2026-12-10/11, holds
  VM-1532/VM-1536). The mode choice now counts only review tasks a test run can take: with review tasks but no test work,
  test is not due on the counters and waits with the reason (`inputs.test_held`), the held-merge card being the one item;
  the next pass after the owner's merge starts the test. A test is no longer due merely because dev runs ended since the
  last one while every review task is held — the suites run again with the next verifiable work.
- **2026-12-11 — Project archives carry notes, pipelines, follow-ups and git links (task VM-1541).** The reinstall
  rehearsal (VM-1482) lost task notes and the project's pipelines. The archive (still format version 1: older archives
  read the new arrays as empty) gains `task_notes`, `pipelines`, `followups` (waiting ones) and `git_links`. Imported
  pipelines arrive disabled: an import beside its source (a copy on the same master, or both masters up during a move)
  must not let merge/tag/schedule triggers deploy twice; the import note names them. Links travel only for repos kept on
  the same remote, which also stops the issue intake from re-filing their open issues. Chat requests, config-sync state
  and `answered:` follow-ups stay behind as live state; SPEC §17.16 lists what stays.
- **2026-12-11 — Project-specific test rules stay out of the generic dev harness (task VM-1547).** VM-1498 put this
  repo's unit-test rules (memoryDb template, rights.e2e rows, …) into the dev harness every project's runs get, which
  broke its token budget and its fingerprint list in the Nightly. They live in `CLAUDE.md` only; the VM-1498 prompt's
  fingerprint stays upgradable. Also: a backup with nothing to back up (or an unknown built-in repo) fails at once
  instead of retrying (`permanent`), so `vibem backup --wait` no longer polls through the retry delay.
- **2026-12-11 — The global controller's workspace exports and imports into the internal project (task VM-1542).**
  The reinstall (VM-1482) would lose it: export refused the internal project. It now exports (marked
  `source.internal`) and imports only into the target's internal project, never as a second "internal" or an ordinary
  project. Its workspace history replaces the target's branches by a forced push: on the fresh master of a reinstall
  that is only the template seed, and an owner importing the global controller's archive asks for exactly that state.
  Rows are added (task numbers continue), and a name/key clash refuses the whole import (409) instead of merging.
- **2026-12-11 — Selective archives and import into an existing project (task VM-1487).** Parts are coarse (settings,
  prompts, skills, mcp, automations, pipelines, lanes, milestones, tasks, memory, history) and repos always travel, so
  any archive still makes a new project. Import into an existing project never overwrites rows: what it has by name,
  key or title stays and the archived copy is dropped (the preview counts them); only the config is merged (archive
  wins per key) or, on request, replaced. Updating rows in place (prompt versions, pipeline definitions) was left out:
  it needs per-entity rules and a review UI the owner did not ask for; deleting and re-adding would lose their history.
- **2026-12-11 — Master settings travel in their own archive (task VM-1543).** `vibem settings export|import` carries
  the global config, integrations, global prompts, skills, MCP servers, automations, schedules, pipelines and node
  settings; users and tokens do not. Import only adds: what exists stays (a global prompt gets a new version, never
  loses one). The task asked for integrations with a missing secret to "arrive disabled"; the integration service
  refuses dangling secret names by design, so they are skipped with the reason instead and a second
  import after the secrets file creates them. Integrations restricted to projects not yet imported arrive disabled
  (restricting them to nothing would open them to every project). Danger switches never travel.
- **2026-12-11 — An imported project keeps a missing git provider's name (task VM-1544).** Importing an archive whose
  external provider is not on this master used to leave the project on the built-in git, so nothing held its runs.
  It now keeps the archived provider name: the needs-secrets hold (VM-1517) names it until the integration exists.
  The repos stay without provider access meanwhile (no other provider's credential reaches them), and `move-git` onto
  the project's own provider is allowed when it changes some repo's access (it connects them; same provider, so the
  PR/issue links stay). The hold clears when the integration exists, before `move-git`: the import note and the
  install guide name both steps.
- **2026-12-11 — Older archives: only `builtin` is the built-in git (task VM-1545).** Archives from before VM-1519
  record no provider kind, and import used to provision every provider-hosted repo anew from them, silently moving a
  Gitea repo into the new master's built-in git (against the owner decision of VM-1519). The built-in git's provider is
  always named `builtin`, so an archive without the kind now counts only that name as built-in: other providers' repos
  are connected again by URL, their bundles are not pushed, and a note names them (`--remote` links elsewhere).
- **2026-12-11 — Clones fail on 120 s without progress, not at the run's kill (task VM-1560).** On steamdeck every
  clone hung until the run was killed (exit 143 after ~11 min): no git command of the clone step had a timeout below
  30 min and a stalled connection never ends by itself. The clone script now kills git after `VIBEM_CLONE_STALL_S`
  (120 s) without progress and names the stage; the node stops a silent step itself (4 min after a progress marker),
  and the egress sidecar's tunnels use TCP keepalive. Trade-off: a pack request queued longer than 120 s in the
  master's git proxy (`git.proxy_queue_wait_s`, default 600 s) now fails as a `ref listing` stall instead of waiting;
  with 4 active slots and ~8 s clones that needs dozens of queued clones, and the run can be retried.
- **2026-12-11 — The Nightly has fallbacks; nothing to promote is no failure (task VM-1563).** GitHub's schedule is best
  effort: the 2026-12-10 01:00 Nightly started at 14:59 and the 2026-12-11 one never, so main was not promoted and
  nightly-promote failed. The crons moved off the top of the hour (01:17 UTC) with a fallback at 02:47 UTC, and the
  master's pipeline `nightly-dispatch` (new git action `run_ci`) starts one more with `fallback: true` before the
  promotion; a fallback tests only when no Nightly started that night. nightly-promote ends as a success with
  `promote` skipped when no commit has a green gate (`check_ci` `on_not_green: end_run`), and `check_ci` lets the
  newest completed run of a named check decide, so a second Nightly still running on the same commit no longer hides
  a green one.
- **2026-12-11 — A diverged mirror is reset only with the owner's approval or as a one-way mirror (task VM-1561).**
  The internal → Gitea backup push failed with `fetch first`: two commits (a deploy change and its revert, net diff
  empty) were pushed straight to the Gitea `main` on 2026-12-10, after the GitHub cutover had made Gitea a push-only
  backup. Mirror pushes still never force by default. A diverged branch now fails the push with the commits a reset
  would drop and an owner-only "Mirror diverged" item whose **Reset mirror to source** force-pushes with a lease on the
  head shown (CLI `push-mirror --reset <sha>`). A mirror marked `force` (one-way, for backups nobody should write to)
  resets on its own. Every reset is in the activity log with the dropped commits (`repo.mirror_reset`).
- **2026-12-11 (owner) — VibeMachine's own images come only from GHCR; nodes no longer build them (task VM-1581).**
  The master, node and run images are the published, digest-pinned `ghcr.io/vibemachine-hq/vibemachine[-run]:vX@sha256:…`.
  Building them on nodes into the platform registry is given up: `vibem node image build` (with `--all-arches`),
  `build-line` and `ls`, `POST /nodes/:id/image-build`, `GET /registry/node-images`, `POST
  /registry/node-images/prebuild`, `POST /registry/node-image-bootstrap`, `GET /nodes/source.tar.gz` and `GET
  /bootstrap/build-node-image/<token>[/source.tar.gz]` are removed, and so are the master image's
  `/app/node-source.tar.gz`, the prebuild pass and `registry.prebuild_node_images`, the `node.image_build` job and the
  `image.build` / `image.build_cancel` protocol messages with the node's handler, the build-only connection, and the
  Node images cards (Settings › Registry, the node page). `node update` and auto-update hand the node the published
  refs the master runs itself (`VIBEM_IMAGE`, `VIBEM_RUN_IMAGE`), pulled anonymously, without a registry lookup or
  build; a master on a local build answers 409 `local_build` (auto-update: the same reason, nothing done) and its
  nodes are updated with the deploy scripts. `GET /bootstrap/node-registry/<arch>` returns the master's published ref
  (anonymous, no CA) and 404 on a local build (the script then loads the image from the master or pulls); join tokens
  have no access to the built-in registry any more. The built-in registry stays for project images (build/push, cleanup, usage) with its CA trust on nodes. Supersedes the
  registry join of 2026-12-01 (VM-268) and the registry/node-build parts of 2026-12-01 (VM-181), the build-only
  connection (VM-531) and the prebuild (VM-553) of 2026-12-03.
- **2026-12-11 (owner) — Lanes write no decisions; decisions of finished tasks and closed lanes go stale (task
  VM-1595).** Project memory filled with decisions nobody needed (51 of about 120 were "Lane X opened" / "Lanes round"
  entries) and with decisions about cancelled or finished work, and run prompts got them. Opening, changing or closing
  a lane now writes only history (the lane and its `lane.*` events with the justification), no memory entry. Memory
  entries get a third state beside current and superseded: **stale** (out of run prompts and default lists, listed
  with `include_stale` / `vibem memory ls --stale|--all`, still found by search, never deleted). VibeMachine marks an
  entry stale when its expiry passed (`until` a date or a task done/cancelled), when it is a decision about a closed
  lane, or when it is a decision whose linked tasks are all done or cancelled; the owner and controllers mark one
  stale or make it current again (which keeps it current), runs cannot. Durable decisions linked to their task are
  written with `keep`. The data migration `VM-1595-lane-decisions` links each lane's old decision to its lane, makes
  the decisions of closed lanes and the unlinked "Lane X opened" / "Lanes round" decisions stale and sweeps every
  project once (decisions of finished tasks go stale then); nothing is deleted. Supersedes the lane justification as
  a `decision` memory entry (SPEC §17.35, task 474).
- **2026-12-11 (owner) — Nodes follow the master by default (task VM-1593).** After a master update every node stayed
  behind until someone ran `vibem node update`. `maintenance.auto_update` gets `follow_master`, the default for new and
  existing nodes (an explicit `off`, `latest` or `stable` stays): when the master's build changes, the master queues the
  existing `node.update` job for the node at any time of day; the job drains it (cordon, wait for active runs), pulls
  the master's published images, swaps the container, smoke-tests and rolls back on failure. A success is a digest
  line; a failure is one inbox item per node and build and is not retried by itself (only with a new master build or
  a manual update). The "Behind the master" problem and the update banner stay away while the node is about to update
  itself and come back when it is `off`, failed, or has waited over 2 h for its runs. A master on a local build updates
  no node (the node page says why). `latest`/`stable` keep their idle-and-window behaviour.
- **2026-12-11 (owner) — The master never updates itself; no self-update pipeline (task VM-1582).** Prod is updated
  one way only: the owner runs the installation's own deploy command on the host with the release's tag (used for
  v0.5.1). The self-update pipeline is given up: `docs/pipelines/self-update.yaml`, `scripts/self-update.sh` and its
  IT, Update now (`POST /system/update/apply`, `vibem system update apply`), `updates.auto_apply` (a stored value is
  dropped when the config is read), the pipeline the master created on install.sh installs and the `self` pipeline
  target with its restart reconcile (VM-1345, VM-1393, VM-1395, VM-1400) are removed. The update check stays (GHCR
  every 6 h, Settings › Updates & backups, the Updates inbox item) and now shows the command that installs the
  release: config `updates.command` with `{tag}` (a deployment's own script), else the `install.sh --update --version
  <tag>` line of an install.sh install. Supersedes "Self-update pipeline lives in prod with approval on" (2026-12-07,
  VM-1025), Update now as the self-update pipeline (2026-12-08, VM-1334), the install.sh self-update pipeline
  (VM-1345) and the digest hand-off to the pipeline (VM-62; the check still records the digest).

- **2026-12-11 — Decisions retired; what replaced them (task VM-1583).** VibeMachine development now happens fully
  on GitHub and its Gitea mirrors are removed, superseding the backup-mirror part of the 2026-12-09 entry and the
  mirror wording in decision 68. GitHub publication is active, replacing the 2026-12-06 pause. Account strategy is
  `order` by choice, not until VM-1163 (VM-1178 cancelled). VibeMachine images come only from GHCR (VM-1581),
  replacing amd64/Steam Deck joins through the built-in registry with node-side builds. Pipelines replace deployment
  model M-B and VM-232 (VM-991). Test runs are exclusive; `parallel.concurrent_test` remains a generic setting,
  default off, replacing tests beside dev. The 2026-12-10 release flow replaces the develop-to-main merge inside a
  release and the 2026-12-09 branch flow: main is nightly-tested, a release tags main, and the version is bumped on
  develop. Prod deploys use `deploy-prod.sh --tag` only (VM-1582), replacing the self-update pipeline. The nightly
  heavy GitLab suite (VM-1149) is dropped; the live GitLab contract runs on demand, while GitHub Nightly runs the gate
  and e2e with replayed contracts only. Closed-lane decisions, one-off v0.5.0 decisions, the M5 pause and the main
  history rewrite are done/history.

- **2026-12-11 — Nightly tags are immutable (task VM-1588).** The release flow of 2026-12-10 keeps nightlies on
  immutable `X.Y.Z-nightly.YYYYMMDD` tags. `scripts/image-release.mjs` looks the day's nightly tag up with the release
  tag; when it is on another commit, a second main push of that day publishes its images as `sha-<short>`, `main` and
  `nightly` only, with no dated image tag, git tag or pre-release, and a notice in the run. The prerelease job never
  forces a tag. The update check no longer falls back to the moving git tag `nightly`: a nightly whose pre-release has
  no notes takes its commit from its own tag. Supersedes "a second main push on one day moves that day's tag" of the
  2026-12-10 pre-release entry (VM-1476).

- **2026-12-11 — A release is the tested main build, retagged (task VM-1589).** Following the release flow of
  2026-12-10 (a release is a tag on the tested main commit, no rebuild), a `vX.Y.Z` tag builds nothing: images.yml's
  job *retag* copies the commit's `sha-<short>` index of both images to `vX.Y.Z` (+ `latest`) byte for byte through
  the registry API (`scripts/image-retag.mjs`), so the digests are equal and the SBOM/provenance attestations stay
  attached; it fails when the commit is not on main or has no main build. The images keep the stamp of the nightly
  they were published as. Choice for the version a release reports: no labels-only rebuild (that would be a new
  digest); the master reports the release when `VIBEM_IMAGE` names `vX.Y.Z[-rc.N]` and the stamp is the nightly of
  that `X.Y.Z` (version `X.Y.Z`, `release` true: `/version`, Settings › Updates, the update check, node auto-update
  `stable`), and the release's native bundles are re-stamped with it (`native-bundle.sh --release`). Image labels,
  `vibem --version` in the image and a master on `latest` or `sha-<short>` show the nightly stamp. The VM-1474 skip of
  a main push whose commit carries the release tag is removed: the release no longer pushes main and the tag
  together.

- **2026-12-11 — A task's type picks its mode; side runs file code as dev tasks; type changes hand tasks back (tasks
  VM-1596, VM-1617).** Owner request after VM-1583 (created as research, changed to chore while a research run held
  it). Defined behaviour instead of a run's judgement: a research or design task whose acceptance needs code (or
  other changes outside the mode's `write_paths`) is analysed or designed by its side run, which files the
  implementation as dev tasks and hands over with "implementation filed as <KEYS>" (harness rule; a refused
  `task start` repeats it). A type change of a held task steers a work run whose mode no longer takes the new type
  to hand it back (handoff, release); a holder not yet running drops it and the task returns to `ready`. Clients say
  which mode takes a type (`taskRoute`/`taskRouteText`, a code-change hint for side-mode types; a hint, never a
  block): the CLI now, the web forms and MCP with VM-1618.

- **2026-12-11 — `script.run` drops the deploy-era health checks and environment (task VM-1590).** Follow-up of the
  VM-1583 leftover review (§3.5, F6): `script.run.health_checks` (VM-258), `ScriptRunResult.health` and
  `script.run.env` (VM-259) belonged to the removed environments/deploy model (VM-991); no master set them since
  pipelines pass `session_env`. The fields, the node's health-check runner and the `NodeHealthCheck` /
  `HealthCheckResult` schemas are removed. Mixed versions stay compatible: the schemas strip unknown keys, so an older
  master's fields and an older node's `health` are dropped, not refused. Protocol numbers are unchanged (32 still
  means `checkout`).

- **2026-12-11 — A health check that comes back within 6 h reopens its item (task VM-1619, VM-1594).** The owner
  found the inbox noisy: one check flapping made 95 items in three days and usage-limit waits came back with every
  reset. `HealthItems.raise` now reopens the key's item when it recovered less than 6 h ago (counter in the title,
  latest facts, `inbox.updated`, no new notification) instead of creating one; only after a quiet cool-down is a
  failure a new episode with its own item and push. Hysteresis before an item opens stays per check (agent memory:
  3 min, VM-686). Chosen over a new column: the episode count lives in a hidden context marker like the limit and
  budget markers.
- **2026-12-14 — One live health status per cause, notified on opening and escalation only (task VM-1760, owner
  2026-12-13).** vibe-machine had 91 health items, mostly the same few causes again. The 6 h cool-down of VM-1619 no
  longer starts a new item: a cause keeps its item for good (counter, latest facts, first seen = `created_at`, last
  seen in the episode marker) and resolves itself when the cause is gone. Notifications: an opening (a new item, or a
  reopen after the cool-down) and an escalation (higher urgency) announce it again with `inbox.created`, the event
  the push already uses; repeats and quick reopens only update the UI. Items the owner answered ("Got it") or closed
  by hand still raise a new item, so acknowledging keeps its meaning. No new column or table: the marker parser moved
  to `@vibem/shared` so the Dashboard's status strip reads the same facts.

- **2026-12-11 — No repeat "Updates available" for a node update known to fail (task VM-1620, VM-1594).** The Updates
  item for "node agent 0.5.0 (master 0.5.1)" came back three times in a day after the owner closed it, while the
  update was known to fail. The digest now leaves out a node's agent line for 24 h after its last `node.update` to the
  master's build failed; the failed-update item is the one place for it. A newer build, a manual retry or the end of
  the 24 h brings the line back.

- **2026-12-11 — Agent decisions are inbox cards only when risky (task VM-1621, VM-1594).** 153 assumption cards
  reached the prod inbox, nearly all auto-confirmed unread after 48 h. New setting `inbox.assumption_cards`
  (`risky_only` default, `all`, `off`): only `vibem assume --risky` (risky or hard to undo) opens a card; the others
  are recorded already confirmed (Archive, still changeable), on the task and in the morning digest's per-project
  "Agent decisions" lines. The item is kept rather than dropped so Change and the task's answered-assumption line work
  as before. The default dev prompt is unchanged (its token budget); the `vibem-protocol` skill and the CLI help name
  `--risky`.

- **2026-12-11 (owner) — The global controller is called "Controller" in the UI and comes first in the menu (task
  VM-1599).** Owner: "Let's call it just Controller, and keep Project controller as it is"; it should be easier to
  reach, especially on a phone, without a new button or floating chat. Every text a person reads (menu, page, chat,
  inbox and notification texts, settings labels, the permission role label) says Controller; internal ids
  (`global_controller`, `controller:global`, the `global-controller` project), agent prompts and API docs keep their
  names. It is the first sidebar entry and the first row of the phone's More page. A run another controller stopped
  now reads "stopped by project controller" next to "stopped by Controller".
- 2026-12-12 (task VM-1601, workflow v2, owner decision 4 of 2026-12-11, proposal VM-1592 §4.4/§6): **fewer cycle
  settings; retired ones are migrated with a note, never silently reinterpreted.** Removed: `alternation.test_every_runs`
  (off since task 532), `alternation.review_gate` (the review-queue gate is always on; its VM-305 switch is gone) and
  `schedule.mode_windows.{dev,test,merge}` (VM-188; `schedule.work_windows` stays). Derived from
  `modes.<m>.max_run_minutes` for all five modes: `min_minutes_for_new_task` = min(30, ⌊limit/4⌋), `warn_before_minutes`
  = min(15, ⌊limit/4⌋) — today's dev and test defaults; merge goes 0/15 → 7/7, research/design 20/15 → 22/15.
  Constants: `duplicates.window_minutes` 10, `runs.background_hold_minutes` 10, `runs.leftover_grace_minutes` 5,
  `failures.diagnoses_per_hour` 6. The migration framework later v2 tasks reuse: `migrateConfigLayer` reads every layer
  on its own (renames mapped, an explicit new key in the same layer wins; retired keys dropped) and names each change;
  an idempotent sweep at every master start rewrites stored layers as a new version with `config.migrated` and one
  low-urgency notice per layer listing every change; patches with old keys are accepted and mapped for one release
  with `deprecated: [{key, use, note}]` in the answer (the CLI prints it), then refused. The sweep runs at every start
  rather than as a one-time data migration, so layers arriving later (project import, config as code) are swept too
  and each later v2 task only adds its rows. The older silent mappings (pre-212 resource keys, `updates.channel: main`,
  `registry.prebuild_node_images`, `updates.auto_apply`) now go through the same path and get a notice too.
- 2026-12-12 (task VM-1602, workflow v2, owner decisions of 2026-12-11, proposal VM-1592 §4.6): **one verification
  level per mode.** `prompt_builder.dev.verification` `minimal | targeted | full` replaces `targeted_tests`,
  `full_gate` and `allow_e2e`; the new `prompt_builder.test.verification` `queue | full` (default `full`) replaces
  `full_suite` and `browser_checks`. Owner answer to open question 1 (inbox group VM-1592-cycle, option a): dev `full`
  lifts the e2e guard (VM-1031) and runs the full gate including e2e before each task goes to review; `minimal` and
  `targeted` keep the guard, which is now set from the level. The default dev prompt is byte for byte unchanged; the
  default test prompt gains one line: a project without a web UI skips the browser checks and says so. With
  `browser_checks: never` gone, the browser-check gate of UI tasks (VM-161) is always on; a project without a UI has
  no UI tasks, and `--no-browser -m "<why>"` stays the way through. Mapping per layer, strongest setting wins: e2e on,
  a full gate or `verification: full` → `full`; else `targeted_tests: false` → `minimal`; else `targeted`. The old
  defaults (`full_gate: never`, `allow_e2e: false`) set no level, so the built-in Documents template's "no covering
  tests, no gate" stays `minimal`. Assumption: a layer that stored only `verification: full` (no old key beside it) is
  left without a notice. The sweep cannot tell it from a new `full`, and re-noting it at every start would break the
  sweep's idempotence; its meaning grew from "the unit suite once" to the full gate with e2e.
- 2026-12-12 (task VM-1603, workflow v2, owner decision 1 of 2026-12-11, proposal VM-1592 §4.1): **a dev run's
  review merges the task now (master side).** `POST /tasks/:id/review {integrate: [{repo, sha}]}` merges each named
  commit into `merge_to` through the project's merge queue (secret scan first, fast-forward else a merge commit, the
  run branch kept) and records `tasks.merged {<repo>: {sha, at, run_id, base, paths}}` (a nullable JSON column,
  migration 0130) plus `task.merged`. A conflict is 409 `merge_conflict` and the task stays in progress. No merge task
  is filed: the run that wrote the change resolves it in its own context. Test selection treats a review task with a
  `merged` record of its active run as merged. Choices made here: the record is written by the queued job itself,
  not by the request, so a review that gave up after 2 min (503 `merge_pending`) finds it on its retry (`up_to_date`).
  A record counts only for the run that wrote it, so newer work of another run is not taken as merged. `paths` come from
  the merge-scan cache (`git diff --name-only merge_to...sha`) and are empty where it cannot fetch (SSH remotes).
  `run.integrated` at the run end counts the run's per-task merges, so deploy-after-merges triggers keep firing
  once per run, not once per task. Known gap: "Allow this once" on a secret-scan block raised by a per-task merge
  does nothing while the run is active (`mergeAgain` merges ended runs only); the run-end merge scans again and asks
  again (follow-up task). The CLI side (`vibem task review` sync/push loop, 3 attempts,
  `--no-merge`) is VM-1604.
- 2026-12-12 (task VM-1604, workflow v2, proposal VM-1592 §4.1): **`vibem task review` syncs, pushes and integrates
  in dev runs.** The CLI merges `origin/<merge_to>` into the run branch, stops with exit 3 `behind_merge_to` on a
  conflict or on files changed on both sides (a clean textual merge of overlapping files may still break behaviour, so
  the agent re-runs the touched tests first), pushes and calls the review with `integrate`. Choices made here: the
  attempt counter lives in the workspace's `.git/vibem-review-attempts.json` (survives the agent's process, not
  committed, gone with the workspace); an attempt is a stop (exit 3) or a 409 `merge_conflict`; after 3 the task goes
  to review unmerged (the run-end merge as before). Repos come from the run's clone plan; a repo with nothing beyond
  `merge_to` is not integrated. The MCP review tool gets `integrate` from the route schema but does no git sync (it
  runs outside the workspace's git); the harness teaches the CLI. The acceptance's scripted cluster IT with two merged
  tasks was not run in the dev run (the cluster IT runs only for node work and needs Docker); the scripted `replay-dev`
  scenario already calls `vibem task review`, so it exercises the new path with one task.
- 2026-12-12 (task VM-1605, workflow v2, proposal VM-1592 §4.1 "What stays"): **the run-end merge carries only the
  leftovers.** No new mechanism was needed for the merge itself: the run branch already contains what merged on
  review, so the provider merges only the newer commits or answers `up_to_date`. Choices made here: on `up_to_date`
  the master deletes the run branch through `deleteMergedBranch` (Gitea, GitHub, GitLab and Bitbucket keep a head they
  did not merge; builtin and node merges dropped it already). A per-task 409 publishes `task.merge_conflict` for the
  measures but never calls the lane-pause hook. A salvaged branch's leftovers are the commits the node lists before
  the newest sha a review of that run merged (the node's `git log` order, newest first) — no git call on the master;
  when no merged sha is listed all commits count, as before. A lost run's review task with a `merged` record of that
  run is test work at once. Cycle measures: `merges` counts attempts (merged repos + conflicts) so `rate` is the
  per-task conflict rate; `fallback_merge_tasks` = run-end conflicts of dev runs; both null while a window has no
  per-task merge, so pre-v2 windows stay comparable to the baseline. `waited_ms` on `task.merged` gives the latency.
- 2026-12-12 (task VM-1606, workflow v2, proposal VM-1592 §4.5, the owner's cycle idea): **one setting, `cycle.size`
  (default 10), replaces `prompt_builder.dev.max_tasks`, `prompt_builder.test.max_tasks` and
  `alternation.test_review_threshold`; `alternation.test_max_hours` became `cycle.max_hours` and the `alternation`
  namespace is gone.** Choices made here: until the stored cycle record (T8) a cycle is computed from task states —
  room = size − dev tasks in progress − dev tasks in review — so "tasks of the filling cycle" equals the unverified dev
  work; merge, design and research tasks and tasks behind an owner's merge hold take no room. `max_hours` counts from
  the oldest review task's last move into review (`task.updated` events, else its `updated_at`). The gate now also
  covers a dev run's first task; to keep a queued run's slot the dispatcher starts that task when there is room (as for
  merge runs) and a repeated `start` by the holding run is a no-op (the mock and real agents call it). The room check
  and the start are synchronous on the master's single thread inside one SQLite transaction, which is what makes
  concurrent starts safe (a test races two runs over six tasks with size 3). 409 `cycle_full` carries the old
  `review_queue_full` fields (`threshold` = size) plus `alias` for one release. Mode choice v2: merge → test when the
  cycle is full with nothing in progress, closed by max_hours, or no dev work → dev while room; with a full cycle and
  tasks still in progress nothing starts. The proposal's internal `context_full` guard is not part of this task.
- 2026-12-12 (task VM-1607, workflow v2, proposal VM-1592 §4.5): **work cycles are stored (`cycles` table,
  `tasks.cycle_seq`), but the room gate stays computed from task states.** The record is bookkeeping beside the task
  moves (same transaction) and the test runs' start/end events; making it the gate would let a missed event block dev
  work, while the computed room cannot drift. Choices made here: only a dev run's start joins a cycle (owner starts
  join none); a task leaves a filling cycle when it goes back to ready/blocked/waiting/backlog/cancelled, a rejected
  task leaves its cycle in any state; a test pass is the project's test sessions from the first start to the last end —
  it tests the oldest full cycle, else closes the filling one early (`max_hours` or `no_dev_work`) when it has tasks in
  review, and at its end the cycle is done and its unverified tasks move on to the filling cycle. Pause after this
  cycle closes the filling cycle (`closed_by: pause`). The `context_full` guard (above 60 % of the window, dev runs,
  `tasks/next` only, the run's own tasks exempt) is a constant, not a setting, as the proposal says. `cycle_time_hours`
  is first start → done of the tasks done in the window.
- 2026-12-12 (task VM-1608, workflow v2, proposal VM-1592 §4.3, owner decision 3): **`parallel.tests: beside_dev |
  exclusive` (default beside_dev) replaces `parallel.concurrent_test`; `parallel.max_test_sessions` is
  `parallel.test_sessions`.** Choices made here: the layer migration writes `exclusive` where a layer set
  `concurrent_test: false` (the old default chosen explicitly is kept) and `beside_dev` for `true`; layers that never
  chose get the new default. The "default changed" notice is a one-shot SQL migration (`0132`) instead of part of the
  start sweep: it fires once, only on databases that already had runs and whose global layer never chose, so fresh
  installs and test databases get none, without a marker table. A test session takes only its cycle's tasks: while a
  cycle is `testing`, review tasks of a later cycle (`tasks.cycle_seq`, VM-1607) are out of its scope; tasks without
  a cycle (before VM-1607, owner starts) stay in scope. The prompt block ids (`concurrent_test`, `parallel_tests`)
  were kept so stored previews and tests that name them still match; their text names the new keys. The merge
  service now gets the app's clock (`merged.at` and run times on one clock).
- 2026-12-12 (task VM-1642, workflow v2, proposal VM-1592 §4.2, owner decision 2; part 1 of VM-1609):
  **`parallel.dev_runs` (1–8, default 1, owner-only) replaces `parallel.max_lanes`** as the total dev runs of a
  project, lanes included; decision 57 holds for the new key (only the owner raises it). Layers migrate through the
  start sweep with the value as it is (8 stays 8, open question 2's rule for every user) and its per-layer notice;
  no extra SQL notice, since the default does not change. Lanes still open up to the value, and the 409s
  `lanes_disabled` / `lane_limit` carry `details.dev_runs` instead of `details.max_lanes`. Until the auto stream
  (VM-1644) lands the scheduler behaves as before: open lanes plus one main-stream dev run, together at most
  `dev_runs`.
- 2026-12-12 (task VM-1643, workflow v2, proposal VM-1592 §4.2; part 2 of VM-1609): **task `paths` and footprints.**
  `paths` validates like a lane's owned glob and is open to runs (they are asked to set it on the tasks they file);
  it is not run-locked. The footprint module is pure (`@vibem/shared`), so the scheduler, `tasks/next` and the UI can
  share it. Choices made here: text paths need a file name, a wildcard, a trailing slash or a usual repo directory as
  first segment, so prose like `API/CLI/MCP` or `beside_dev/exclusive` is no path; bare file names (`BoardPage.tsx`)
  are not used, because without a repo map their only glob would be `**/BoardPage.tsx`, which the conservative glob
  test treats as overlapping everything. A path within two levels below its package root stays as written (a file or
  a glob), so `docs/SPEC.md` and `packages/master/src/scheduler/service.ts` are not widened to their directory. The
  CLI prints paths space-separated and splits `--paths` on commas outside braces (`packages/{web,cli}/**`).
- 2026-12-12 (task VM-1644, workflow v2, proposal VM-1592 §4.2; part 3 of VM-1609): **the auto stream reserves by
  dispatch, not by a scheduler-side pick.** The proposal starts each auto run with its task chosen at dispatch;
  dispatch already chooses and starts a dev run's first task (VM-1606), so the scheduler adds at most one auto run per
  pass and none while a queued main-stream dev run holds no task yet. That keeps the room check and the task start in
  dispatch's one transaction and never lets two queued runs race for the same task, at the cost of one pass (seconds)
  per extra run. The filter lives in `tasks/next` (main-stream dev runs, and the scheduler's `lane: null` question)
  so the scheduler, the dispatch pick and a run's own `vibem next` agree; it only looks at tasks `in_progress` in other
  active runs, so a task in review whose work is merged per task no longer blocks overlapping work. The owner's
  unscoped `vibem next` stays unfiltered (it is a look, not a pick).
- 2026-12-12 (task VM-1610, workflow v2, proposal VM-1592 §4.2): **learned footprints and computed hot files.**
  Learned globs come from the closest relation that has merged tasks — same parent, else a shared label, else the
  same milestone — not from all three at once: a milestone like M27 spans most of the tree, and a union would block
  nearly everything beside a task with no other source. Only the newest 10 related tasks count, so old layouts fade.
  Hot files need 10 merged tasks before the 30 % share applies (two of three tasks changing a file says little); the
  fixed list (`docs/CONFIG.md`, lockfiles) holds from the start. Hot files are also dropped from lane globs that name
  them exactly. Prediction quality in cycle stats judges each task by what was known when it started (learned only
  from tasks merged before), counts a pair only across different runs and only with both tasks merged per task, and
  leaves lane globs out (lane membership is not kept per task).
- 2026-12-12 (task VM-1655, proposal VM-1597 §3.1 phase 1): **limit-aware placement thresholds.** A blocking window
  at 98 % takes no new run (not 100 %): the 27 runs that ended limited within a minute started on accounts that were
  at or just below their limit, and the last 2 % of a 5 h window is less than one run. The account is not marked
  `limited` for it (no `account.state` change, no inbox item): only new starts skip it until the reset or a report
  below 98 %. The 5 h room check skips an account only with a measured capacity (not the plan's nominal figure, which
  is a rough relative guess) and a cost history; when every account lacks room, the run waits like at a limit rather
  than starting on the account with the most room. The transaction re-check covers limits reported between the
  account choice and the run's row; placement and the write already run without an await in between.
- 2026-12-12 (task VM-1656, proposal VM-1597 §3.2, owner decision option a): **soft stops.** Every stop that is not
  the owner's gets a 2-minute window after a steer message; the owner's stop (not only the kill) stays immediate: the
  owner asks for it while looking at the run, and the six lost research proposals were all guard stops. A guard trip
  no longer ends the run in the database: that is what lost the commits, since the node's later exit report (with the
  pushed branches) was ignored for an ended run. Now every stop goes through the node, so committed work is pushed and
  merged; sessions that take no live input (Codex, scripted) are stopped at once that way, without a window, because
  a message they cannot read buys nothing. After an `api_calls` trip 30 plain calls still pass, or the run could not
  write its handoff; creating calls stay refused. The time limit keeps its own node-side warning and grace.
- 2026-12-12 (task VM-1657, proposal VM-1597 §3.3, owner decision option a): **guided first run.** Steps 5–6 run after
  the setup request, signed in, because adding an account or a project needs the owner's session; the setup request
  itself stays one call. A session flag (not the server) keeps the wizard open across a reload: the server has nothing
  to remember, and skipping simply clears it. The sample task is opt-in per project create (`sample_task`), checked by
  default only in the wizard, so templates never file tasks on their own. "Time to first run" is a field pair on the
  owner row, not an event: events are pruned, and it must be recorded exactly once per install (a conditional update);
  installs that already had a succeeded run get it from the migration, so the checklist never shows on them. The e2e
  start is answered by a stand-in run: the setup spec's fresh master has no node, and real runs never happen in e2e.
- 2026-12-12 (task VM-1658, proposal VM-1597 §3.4): **first-run defaults.** The wizard fills the time zone and the UI
  address from the browser but leaves them editable and sends nothing for an emptied field (the master keeps null), so
  a wizard opened through `localhost` or a tunnel can be corrected before it is stored. The scheduler switch starts
  from the master's current value (`VIBEM_SCHEDULER` seeds it, e.g. off in test masters) and is sent only when the
  owner flips it: a default "on" in the browser would otherwise silently undo a deploy-time "off". The Compose
  setup-code command is `docker logs vibem-master-1`, which works from any directory, unlike `docker compose logs`.
- 2026-12-12 (task VM-1659, proposal VM-1597 §3.5): **task size and model scorecard.** Size is a field (S/M/L,
  default M), not a label: rules, the form and the CLI can rely on three known values, and the `small` label rule was
  the only size signal so far, so migration 0136 maps it to S and the built-in rule moved to `when.sizes`. Size L gets
  effort high but keeps the model: a bigger task needs more thinking, not necessarily a dearer model. The scorecard
  credits a verdict to both the judging test run and the judged run (dev, merge, …) so both modes get a rejection
  rate from the same events, without a table of its own. Findings only state what the numbers show (≥ 30 verdicts per
  side, cheaper by at least 20 %, rejecting at most one point more); they never change a rule, the owner does.
- 2026-12-12 (task VM-1661, proposal VM-1597 §3.7, owner decision option a): **re-adopting run containers.** Docker
  closes a container's stdin when the attach that opened it goes (`StdinOnce`), and that EOF is how a session ends
  once its last message is answered (and how Codex reads its prompt); keeping stdin open across attaches would need
  another way to send EOF, which Docker does not have. So a re-adopted session continues with stdin closed: it finishes
  its turn and takes no steer; the exit timer of a closed stdin (VM-966) ends it. The master hands a re-adopted run its
  env again without a new run token (`secrets.request.adopt`, protocol 47), because every ordinary request revokes the
  run's tokens and would break the session's own `vibem` calls; that answer is also the check that the master still
  lists the run as active. The output offset is a line count of what reached the transcript spool, saved every 2 s and
  on a clean stop, and the container's whole log is read again and skipped up to it: Docker's attach has no timestamps,
  and following the log instead of attaching for every run would split long lines (16 KB log entries). Docker-in-run
  is adopted too, because most of this project's own runs use it: its socket moved into a directory of its own that the
  container mounts (`/run/vibem-docker`, `DOCKER_HOST`), since a bind-mounted socket file keeps pointing at the dead
  listener of the old process. Runs whose session needs the node process (a browser session, host units, interactive
  sessions) are not adopted yet and are still drained before an update; the node says which runs it can adopt in its heartbeat
  (`adoptable_runs`), so the master need not guess. The cluster test's replay runtime keeps its sessions on disk and
  driven by the clock, so a restarted node container re-adopts them like containers.
- 2026-12-12 (task VM-1662, proposal VM-1597 §3.8, owner decision option a): **owner checks need run evidence.**
  `wait-owner` requires `verified_in` (`docker`, `test_machine`, `fixtures`, `none`), an `evidence` reference unless
  `none`, a `reason` with `none`, and `left_for_owner`, for every caller (runs, controllers, the owner): the rule is
  about the check, not who files it, and a required field is what turns the prompt rule into a gate. The evidence is a
  free-text reference (artifact id, run id with log lines, test file), not a validated id: what proves a check differs
  per place, and a wrong id format would only push runs to invent one. The item keeps it as a `## Evidence` section
  of its context (`- Verified in: <place>` lines), like the build and verified sections, instead of new inbox
  columns: the card and the cycle measure read it back, and items made before it simply show none (`unknown` in
  the measure). The measure is part of the cycle stats (`owner_checks`) rather than a separate insights endpoint, so
  the Runs tab card and `vibem cycle stats` show it next to the other workflow measures.
- 2026-12-12 (task VM-1671, part of VM-1663): **flaky-test trend from report times on the record.** The per-day
  trend needs when each report happened; the registry kept only counts and first/last seen. Each record now keeps its
  last 100 report times (`seen`, a JSON column like `runs`) instead of a table of occurrences or a trend endpoint: the
  card already reads the whole list (a project has few flaky tests), 100 reports per test covers the 30-day window,
  and no new route or rights row is needed. Existing records are backfilled with their last report.
- 2026-12-12 (task VM-1674, part of VM-1660, proposal VM-1597 §3.6): **retired built-in model rules, and VM-1660
  split.** The chore and 80 %-budget rules are removed rather than rewritten: size S already picks the cheaper model,
  and a budget rule only matters where the owner set a budget, so it is theirs to add. A stored copy is dropped only
  when it equals the old built-in exactly (condition, change and reason): an edited rule is the owner's. Configs
  inheriting the defaults get one notice from a SQL migration (like VM-1608's 0132), not from the start sweep, so a
  fresh install is not told about a change it never saw. The run stamps the deciding rule as text
  (`model_rule`) instead of its index alone: rules are edited and reordered later, the stamp must stay readable.
  VM-1660's profile schema (VM-1675) and its settings UI (VM-1676) are separate tasks: replacing
  `modes.<mode>.provider/model/effort` touches about 50 test files and every config reader and needs its own run.
- 2026-12-12 (task VM-1665, proposal VM-1597 §3.11, owner decision option a): **native installs as a system user.**
  New native installs run as `vibemachine`; upgrades keep the recorded user, so an existing root install changes only
  when the owner re-runs `install.sh --user vibemachine` (its data is chowned then): moving users under a running
  install silently would break its host runs. "Refuse host runs under root" is a setting the installer writes
  (`VIBEM_HOST_RUNTIME=off` for `--user root` without `--allow-root-runs`) rather than a node rule: the node's own
  `auto` mode also serves development and test machines, and the settings file is where an owner reads and changes
  it. A `vibemachine` install has no host runtime at all (it needs root to start units), so without Docker the
  installer says that runs need Docker or `--user root --allow-root-runs`.
- 2026-12-12 (task VM-1666): **the default MCP lists' `gitea` follows the repo host, resolved at read time.** The
  defaults name `gitea` for every project, which put a server that cannot work into the cost and the project view of
  GitHub, GitLab and built-in projects (runs already skipped it, task 327). Instead of per-host default lists in the
  config schema (a new config shape, migrations for stored copies), the master resolves it where the list is used:
  only while a mode's list equals the default one, so a list the owner set is never changed behind their back. A
  GitHub or GitLab host gets no generic replacement: their servers come from the integration's MCP toggle (VM-821),
  which already adds them per project and mode.
- 2026-12-12 (task VM-1667): **the docs' UI paths are checked against the navigation, two levels deep.** README,
  INSTALL* and OPERATIONS named pages and sections that had moved (Accounts, Settings › Integrations). The gate's
  `docs-paths` step reads the labels straight from `nav.ts`, `SETTINGS_NAV` and `INTEGRATION_TABS` (no import of the
  web sources, no build) and checks a path's page and, for Settings and Integrations, its section. Deeper segments
  (buttons, dialogs, groups inside a section) are left unchecked: their labels are spread over many components, and a
  list of them kept for the check would itself go stale. A lowercase place before the `›` ("the node page › System")
  is a place in a page, not a navigation entry, and is skipped.
- 2026-12-12 (task VM-1672, part of VM-1597 §3.1): **one usage-limit wait item per provider, not per project; the
  resume-after-limit part split off.** A limit episode hits every project on the provider's accounts at once, and one
  item per project (plus re-raises) made the wait the most common health item (22 in 12 days). The item is now keyed
  by provider and lists the waiting projects; a project leaves it when its own run gets through, so a project whose
  accounts reset later still shows. The list lives in a hidden marker of the context like the episode count, not in
  a new column. Keeping a limited run's provider session and resuming it after the reset or on another account needs
  the node to keep the session and worktree of an autonomous run and to move the session between accounts under the
  one-writer rule (SPEC §17.30); that is node work verified with the cluster IT, and it goes to its own task.
- 2026-12-12 (task VM-1679): **context thresholds are a block of their own, `context_limits`, absolute tokens capped by
  the window.** `context` already holds the prompt builder's dynamic budgets, so the per-kind thresholds got a new
  name rather than a mixed namespace. Absolute defaults (300k work runs, 400k controllers) follow the task; a session
  whose window is smaller (200k Claude models) would never reach them, so an absolute value is capped at 80 % (`warn`)
  / 95 % (`critical`) of a known window instead of a separate per-window table. `controller.refresh_after(_tokens)`
  moves to `context_limits.controller.warn` and `global_controller.warn` (tokens first, like its old precedence) with
  an owner notice. A run past `critical` is stamped past `warn` too, so it takes no new task and a succeeded end in
  its soft-stop window still says "context limit". The run-stats grouping, the meter's warn/critical ticks for work
  runs and the controller's refresh right after a turn past `critical` are a follow-up task.
- 2026-12-12 (task VM-1681): **a context warning a session cannot take is stamped anyway, not queued on the node.**
  Codex exec sessions take no live input, so the steer fails; retrying it on every context report would flood the
  log, and queueing it on the node for the next Codex turn needs node work for a message most runs never reach. The
  master stamps the warning with `delivered: false` and says so in the `run.steer` event; the 409 `context_limit` on
  the next task request carries the same instruction. The run ends are grouped into three fixed groups (`context
  limit`, `context critical`, other) rather than by raw reason text, which holds run ids and token counts.
- 2026-12-12 (task VM-1664): **Settings v2 starts with a `default` inside each per-mode group, expanded per layer at
  read time; the effective config stays flat.** A separate top-level `defaults` block would have needed a second
  inheritance rule (does a project's `defaults.run_as` beat the global `run_as.dev`?) and a change in every reader. A
  `default` key inside the group, expanded within its own layer before the merge, keeps the layer order as the only
  rule and leaves every reader of the effective config untouched, which is the "one release of both forms" for API
  clients. Stored layers are not compacted yet (`compactModeCopies` exists and is tested): the Settings UI must show a
  stored `default` first, so the sweep comes with the UI task. Design: `docs/design/settings-v2.md`.
- 2026-12-12 (task VM-1683): **stored layers are compacted at master start, patches never.** In a stored layer five
  equal modes and a `default` read the same, so the sweep may rewrite one into the other (with a notice and a new
  version). In a JSON Merge Patch they differ: five modes overwrite what the layer stores for each, a `default` keeps
  the modes the layer names as exceptions — compacting a patch would change what the owner asked for. `?form=flat` is
  the one-release bridge for clients that read stored layers per mode; the effective config never changed form.
- 2026-12-12 (task VM-1684): **the guard level replaces only the built-in numbers.** `strict` could have been a
  multiplier over whatever the layers set, but then an owner who set `tasks_created: 20` for research would get 10
  without asking. The level instead swaps the built-in table (half, at least 1, no own raise) for every run guard no
  layer set; anything set by hand stays as set. Controller guards and rate limits keep one table: they are not
  per-mode copies and protect the master, not the project.
- 2026-12-12 (task VM-1693): **a notification channel's settings live only on its integration row; the senders read
  the row.** Keeping `notifications.<channel>` as the source and mirroring it into rows left two places to edit and
  rows that go stale on internal config writes (a secret rename does not trigger the mirror). A one-time data migration
  moves the stored values onto the row (created when missing, detached from the mirror), the keys are retired with a
  notice that never echoes the value (a pasted credential stays out of notices and logs), and each sender takes the
  enabled row of its provider named like the channel, else the migrated one. Redirecting a channel stays owner-only:
  the integrations API keeps url, settings and auth owner-only, which is what `notifications.*` being a security key
  protected before. `smtp(s)://` became a valid integration URL, without which no email integration could be added.
- 2026-12-12 (task VM-1695): **`registry.*` is gone; the `registry` role names the row, and the row holds the values.**
  Reading the role while `registry.*` still existed would have raced the asynchronous legacy mirror (VM-1694), so the
  switch, the data migration and dropping the keys are one change. The migration reads every raw stored layer once and
  keeps what each layer meant: a project that only overrode part of the registry keeps the merged meaning on a row of
  its own (`registry-<slug>`), a Gitea's registry login and tokens move onto its git row (the git record has no column
  for them, so the mirror now keeps `registry_namespace`, the username and the extra secrets), and an external setting
  that equals the row the layer's role already names (a GitLab row, VM-837) keeps that role instead of a duplicate row.
  The role defaults to `builtin` so a master without a stored role keeps the built-in registry; a role naming the
  built-in row before the mirror made it still means the built-in registry. The built-in row stays built in except for
  the two values that were settings (its address and namespace), which the Container registry card edits; everything
  else about a registry is edited on its integration. A Gitea that is a registry keeps a card on the Git tab so its
  registry tokens stay reachable.
- 2026-12-12 (task VM-1696): **the pre-merge gate is decided from changed paths and counts, and runs in a test run,
  not in the dev run.** Dev runs refuse e2e (VM-1031) and the per-task merge (VM-1603) is a provider merge the master
  does at review, so neither can run the suite before the merge itself. The gate therefore holds a matching merge
  and lets the next test run check the held branches, merged together onto the current `merge_to`, once per batch;
  only branches touching a configured shared area, too many packages or too many tasks wait, so most merges stay as
  fast as today. The matching is a pure function over `merge.pre_gate` (paths, globs, thresholds) so the merge
  service, the scheduler and the UI share one answer; the setting is off by default (no commands) and turned on per
  project. The work is split: config and matcher (VM-1698), the held merge (VM-1702) and the gate run (VM-1703), visibility
  (VM-1700), turning it on for this repo and the one-week Nightly check (VM-1701).
- 2026-12-12 (task VM-1702): **a merge the pre-merge gate holds reuses the untrusted-input hold until the gate run
  exists.** A new pending state on the task would have needed its own UI, scheduler rule and override before anything
  could settle it. The VM-856 hold already keeps the branch unmerged, makes the review tasks wait (so no test run
  verifies work that is not on the merge branch) and gives the owner Merge and Decline. So a gated run is usable from
  the first step; the gate run (VM-1703) settles the same hold task. The run-end decision looks at the whole branch
  and the run's task count; the per-task merge at the commit's paths, so the rest of a run still merges on review.
- 2026-12-12 (task VM-1704): **a failed pre-merge gate sends every review task of the held run back, with the
  failures, and files no fix task.** The task asked for rejecting the owning tasks, or a fix task when the owner
  cannot be told. But nothing of a held run is on the merge branch, so a review task left in review would be verified
  against code that is not there, and a fix task would fix work no branch carries. Each task's note lists the
  failures that name it first, then the rest, and the branch to continue from. Only the owner and test runs report
  a gate: a controller passing it would merge what no test ran on. The hold task's transitions are made as the
  system, because the reporting test run holds neither it nor the run's review tasks.
- 2026-12-12 (task VM-1700): **the pre-merge gate's state is a record on the tasks, and its measures come from the
  hold tasks, not from events.** The drawer and `task show` need it on every task of the held run without a join over
  runs and events, so one `pre_gate` JSON column holds it, copied to the hold task and the run's tasks on hold and on
  settle. The cycle stats count only the hold tasks' records (one per gate), which also gives the hold time and the
  owner's overrides; holds made before the column existed are not counted. "Run stats" here means the cycle stats:
  `GET /runs/stats` groups runs by stamps and a gate belongs to a hold, not to a run group.
- 2026-12-12 (task VM-1706): **a pending pre-merge gate comes before the work cycle in the mode choice and rides
  on `tasks/next`.** The held branches block their review tasks and, through them, the next cycle; waiting for the
  cycle to fill or close would leave develop without the work for hours. So right after merges the next run is a
  test run. The gates come as a list on the test run's `tasks/next` answer, not as tasks to start: a hold task is
  settled by a report, never claimed or verified, and a separate route for the list would be one more call for the
  harness to forget.
- 2026-12-13 (task VM-1713): **"Finish and stop" is a stamp on a running run, not a new run status.** The task asked
  for the run to be marked `finishing`. A new `RunStatus` would have touched every consumer of run states (placement,
  the scheduler's slot count, the node channel, list filters, stats) for a state in which the run is in every respect
  still running. So the request is `stamps.finish_request` (like the context warning, VM-1679): the task routes refuse
  new tasks with 409 `finish_requested`, the UI shows "finishing <KEY>" from it, Cancel removes it, and the run keeps
  its slot until it ends, which is what keeps the scheduler from starting a follow-up for it. It rides on `POST
  /runs/:id/stop` (`finish`, `cancel_finish`) instead of a route of its own, so rights stay those of Stop (owner and
  controllers). The ceiling is `modes.<mode>.finish_timeout_minutes` (default 30, optional in the schema so stored
  configs stay valid), after which the VM-1656 soft stop takes over with kind `finish`. Node drains (`?finish=1`,
  `vibem node drain --finish`) and node image updates (`finish`, `vibem node update --drain`) reuse it.
- 2026-12-13 (task VM-1716, owner hotfix): **fetch packs through the git read proxy are spooled and retried.** Clones
  through the master's proxy stopped at ~44 of 51 MiB and the client waited until the node killed it at 120 s; during
  the stall the master had no connection to GitHub left: the upstream had cut the answer, and `pipe()` never ends the
  destination when its source is cut, so the client was never told. The same request without the proxy (anonymous,
  fast or throttled, with pauses up to 70 s) always got the whole pack. Fix: a cut of a streamed answer destroys the
  client's answer (git fails at once); and a fetch's pack answer is read into memory at full speed (≤ 96 MiB and 60 s,
  `VIBEM_GIT_PROXY_SPOOL_MB`, 0 = off) and only then sent, so the upstream is never throttled to the client's pace and a
  cut short answer is requested again (3 tries) before the client has seen a byte. This amends VM-857's "never a whole
  pack in memory" for fetches: with `git.proxy_max_active` 4, at most ~384 MiB; past the limit it streams as before.
- 2026-12-13 (task VM-1716): **a fetch's upstream is stalled after 30 s of silence, and a stall writes the proxy's
  view into the run log.** The proxy's 120 s upstream socket timeout equalled the node's clone watchdog, so a mid-pack
  stall always ended at the node as "no progress for 120 s" with nothing said about the master side. Fetch packs now
  count 30 s (`VIBEM_GIT_PROXY_IDLE_S`) without upstream bytes as a stall, since git's upload-pack sends keep-alives
  every 5 s while it prepares a pack; the check is skipped while the answer waits for the client to drain, so a slow
  client is never taken for a stalled upstream. Tries and spooling share one 60 s deadline so the client sees its
  first byte in time. The view line reads the kernel queues from `/proc/net/tcp` instead of running `ss`: no extra
  tool in the image, no process per stall, and it is read while the client's connection is still open (a slow client
  is recorded after 60 s, before the node gives up), because after the client closed its queue says nothing.
- 2026-12-13 (task VM-1767): **the master, not the CLI, files the `owner_action` card of an owner-only refusal.** The
  CLI-only offer of VM-1419 missed every refusal of owner-only config keys or fields on routes a controller may call
  (`parallel.dev_runs`, `test_machines.enabled`, `mirrors`, `security.secret_scan_allow`, git provider fields): those
  403s carried no refused call, and vibem-mcp offered nothing at all. Such 403s now carry the call like route-level
  ones, and the master files the card for a live controller or chat session (the session is the token's run, or the
  run a controller token was minted for), with a diff and one card per pending call; the session's why travels in the
  `X-Vibem-Call-Context` header (CLI `--why`, the MCP tools' `why`). Filing at the source keeps one rule for every
  client. Credential fields and danger switches (`controllers.*`, also inside a config patch refused at route level)
  stay `owner_action: false`. A controller token the owner made by hand has no session, so it keeps the plain 403;
  so does a session without a chat (no inbox fallback: an inbox item cannot apply a call).
- 2026-12-13 (task VM-1742): **`docs/CONFIG.md` is generated and never committed; every release carries it.** It was
  the top merge-conflict file (18 % of run-end merges, 35 % in lanes): every settings branch committed its own
  regenerated copy, and two copies of a generated table always conflicted. Of the two options (stop committing it, or a
  `.gitattributes` merge driver that regenerates plus a staleness check) the first was taken: a merge driver lives in
  each clone's git config, so the master's per-task merges, merge runs and every developer's clone would need it set
  up, and regenerating needs the workspace's dependencies, which a merge does not have; a "take either side" driver
  would leave a stale copy that fails the staleness check after the merge. Instead the file is in `.gitignore`, the
  gate's tree files check fails on a committed copy, `pnpm docs:config` writes it locally, and `release.yml` and the
  nightly pre-release job of `images.yml` generate it from the tag and attach it as the release file `CONFIG.md`
  (in SHA256SUMS) — current by construction. README, INSTALL and OPERATIONS link the latest release's copy (the
  in-app Settings pages show the same descriptions). Lockfiles, vitest snapshots, the migration journal and
  `perf/baseline.json` stay committed (the tree needs them to install, test and build); AGENTS.md and the merge rules
  prompt say how each is regenerated in a merge instead.
- 2026-12-13 (owner request, task VM-1752): **'Needs me' is one queue of every open owner action and the first entry
  of the navigation.** Owner actions were spread over the inbox (questions, decisions, approvals, assumptions), owner
  checks, chat request windows and health items. One screen (`/needs-me`, `GET /needs-me`) lists them across projects,
  most blocking first, each with what it blocks, the recommended answer and its answer in place; *Accept all
  recommended* reuses the inbox's bulk `accept_recommended` rules, so it never takes approvals, owner checks or chat
  requests. It is the first sidebar entry and the first phone tab with a count badge; to keep five phone tabs the Inbox
  moved to More (it stays as it was, with its own badge in the sidebar). Chat requests are not accepted in bulk: none
  of their kinds has a single recommended answer that is safe to send unseen.
- 2026-12-13 (task VM-1746): **a task's extra verification checks count as reported by text, not by a checklist.**
  The owner asked for a `verification` field whose checks dev and test runs must report in the handoff, and for test
  runs not to verify a task whose checks are unreported. A structured per-check result (a list of done/not-possible
  records) would need a new API, CLI and UI for each check and would break every time someone rewords a check. The
  handoff is already where runs report, so the master matches it: a check counts as reported when the handoff or the
  verify note repeats it (whitespace, case and backticks aside) or names all its anchors — the backticked parts and
  the words that look like a path, file, command or measure. That keeps runs free to write "cluster-it.sh: green" or
  "390 px: not possible, no browser" while a forgotten check still stops `verify` with 409 `verification_unreported`
  naming it. A check without anchors must be repeated. Only test runs are gated; the owner and controllers verify as
  they see fit.
- 2026-12-13 (task VM-1784, part 1 of VM-1723, owner plan 2026-12-13): **`workflow.mode: direct | parallel` with
  `workflow.max_dev_runs` (default 8) and `workflow.max_merge_test_runs` (default 2) replaces `parallel.dev_runs`,
  `parallel.tests` and `parallel.test_sessions`; all owner-only.** Choices made here: the owner named one "max
  merge/test instances" number, so it is one key that caps merge runs and test runs each. Direct mode allows lanes up
  to `max_dev_runs` (the owner's direct mode runs one dev run per open lane), so lanes are no longer off by default;
  a project that wants none sets `max_dev_runs` 1. The migration maps `dev_runs` above 1 to mode parallel with that
  maximum (vibe-machine: 4 dev runs, 2 test sessions) and 1 to direct, renames `test_sessions` and drops `tests` with
  a notice (no silent change); old keys in a patch keep working through the same migration. Every reader goes through
  `workCycle(config)` (`@vibem/shared`). Until VM-1785/VM-1786 land, direct means today's one stream with tests
  exclusive and no automatic parallel runs, parallel today's automatic parallelism with tests beside dev; the strict
  dev → merge → test phases and merge runs beside dev come with them. `cycle.*` stays until VM-1785.
- 2026-12-13 (task VM-1733, owner decision 2026-12-13): **No platform-bug filing in the product.** The built-in
  `file-bug` skill, its `skills.controller` default and global controller entry, and the global controller harness
  section "Finding and filing VibeMachine bugs" are gone (its read-only source and duplicate-search lines stay as
  "Tasks for projects and other projects' code"). Failure diagnosis no longer says "a platform or code bug → file
  it": a platform-level cause ends with outcome `report` (the owner's notice with the cause and the facts); `bug`
  with `--ref` stays accepted for a controller that has a custom bug-filing skill. Choice made here: the migration
  of a stored `skills.controller` equal to the old default runs only in the master's startup sweep, and leaves the
  list alone when a custom `file-bug` skill answers for that layer: the owner's instance pins exactly the old default
  next to its custom `file-bug`, and stripping it there would undo the owner's setup. Patches are taken as written
  (the shared `migrateConfigLayer` also runs on reads and patches, where it cannot see the skills table).
- 2026-12-13 (task VM-1785): **Direct mode phases are read from the runs; `cycle.size` stays until parallel mode
  drops it.** `workflow.mode` direct chooses by phase (SPEC §6.2): the current phase is derived from the project's active runs and
  the mode of the last started work run, the dev phase's start from its first dev run after the last merge or test run
  — nothing is stored, like the cycle. A test phase is one batch of test runs (review left over waits for the next test
  phase) so a test that cannot settle its tasks never starves dev; a merge phase is one merge run at a time, as before.
  The task asked to retire `cycle.size` here, but `parallel` mode still chooses test by the cycle until VM-1786 gives
  it its own trigger: `cycle.size` and its migration move to VM-1786.
- 2026-12-13 (task VM-1807): **An approval whose gate has a hook never goes stale by its run ending.** The stale rule
  "no linked task and the run that asked ended" (VM-934) resolved such approvals an hour later, while GateHooks told the
  owner that approving still calls the hook (task 314): after that the hook could never run. The rule now skips
  approvals whose gate has a `gate_hooks` entry in the project's effective config (SPEC Stale items). Gated approvals
  without a hook still go stale: approving them would only record the decision.
- 2026-12-13 (task VM-1726, owner decision, plan 01M9QSTD23Q55DE41YN5VA2ARD): **Gemini and OpenRouter are removed,
  and the opencode harness with them.** This supersedes the provider decisions of VM-1155, VM-1168, VM-1313..VM-1316
  and the paid live smoke checks of VM-861. `PROVIDERS` is `claude`, `codex` again (Ollama stays an ai integration on
  Claude Code); the model catalog, prices, egress hosts, the `opencode` tool, the opencode MCP and skills formats,
  `run.start.openrouter` / `run.start.harness` and `integrations.smoke_spend_cap_usd` are gone (the protocol version
  is not bumped: the fields were optional and only sent for the removed providers). Choices made here: stored config
  layers lose every setting that names them on the next read and in the startup sweep, with a notice line each
  (a profile's provider/model, a design variant, a fallback, model rules that can no longer match or would switch to
  them, `model_policy.providers.<p>`); the data migration `VM-1726-removed-providers` (infrastructure: backup first)
  deletes their accounts and integration rows, prunes their names from stored account lists and `integrations.roles.ai`,
  and keeps the vault secrets (the notice names them for the owner to delete). Run history keeps its provider values.
  VM-1522..VM-1526 (Google subscription / Antigravity) are cancelled.
- 2026-12-13 (task VM-1786): **Parallel mode starts every mode as soon as its work is ready; `cycle.size` is gone.**
  `workflow.mode` parallel plans merge, test and dev starts independently per pass (SPEC §17.35 "Parallel mode"): merge
  runs up to `workflow.max_merge_test_runs` (a further one only while the active ones hold their tasks, since a merge
  run claims every ready merge task at dispatch), test sessions as soon as a task can be verified (more up to the same
  limit while the queue feeds them), dev runs up to `workflow.max_dev_runs`. Merge and test now run beside each other
  and dev starts beside a merge run: the owner asked for "everything at once", a test session verifies `merge_to` as of
  its start either way (dev review merges already land beside it), and only in-flight merges of ended runs still hold
  merge and test back (VM-195, VM-1141). With tests no longer waiting for a cycle to fill, the cycle size had no job
  left: `cycle.size` (and `alternation.test_review_threshold`, which had become it) is dropped with a notice; the
  `cycle_full` gate remains only as the end of the direct-mode dev phase (`cycle.max_hours`, while review or merge
  work waits for the next phases — without that the phase just goes on, since nothing could follow it). A test run's
  queue cap, which `cycle.size` set, is a fixed 20 (`TEST_RUN_MAX_TASKS`). Stored cycles keep their table; new ones get
  size 0 and close when a test pass starts. vibe-machine's project layer (`parallel {dev_runs 4, test_sessions 2}`,
  `cycle {size 30, max_hours 2}`) migrates to `workflow {parallel, 4, 2}` + `cycle {max_hours 2}` with a notice.
- 2026-12-13 (task VM-1732, owner request, plan 01M9QSTD23Q55DE41YN5VA2ARD): **one agent policy and one pin list for
  tools and packages.** `packages.agent_policy` is migrated into `tools.agent_policy` (no longer nullable, default
  `catalog`) and `packages.pins` into `tools.pins`, whose value tells what it pins: an exact version pins a tool, a
  40-hex nixpkgs commit pins a package's attribute (`pinKind`). The startup sweep rewrites each layer with a notice;
  the effective policy and pins do not change, so runs get the same tools and packages. One merged tools-and-packages
  list was declined by the owner the same day (memory 01M9QSY9), so the Tools section keeps its views (Tools /
  Projects / Advanced (Nix), VM-875) with the duplicated knobs made one; `tools.require` already was the only require
  list, and the legacy `packages.shared`/`packages.project` lists keep their owner-run migration (`vibem tool migrate`,
  VM-873).
- 2026-12-13 (task VM-1839, part 1 of VM-1727, owner plan 01M9QSTD23Q55DE41YN5VA2ARD): **Research and design tasks
  run in dev runs; a dev run keeps one kind of work.** The scheduler no longer starts research/design runs: dev runs
  take those tasks, and the task's type picks the rules (harness steps, `write_paths`, guards, filing, design review)
  from the existing `modes.research` / `modes.design` entries until VM-1840 moves them. Choices made here: a dev run's
  kind is its first task's, and it takes and starts only tasks of that kind, so the path guard can judge the whole
  run branch at its end like a side run's; for the same reason its review does not merge per task (`skipped`), the
  run end merges after the guard. A dev run started for such a task gets the kind's model (until the model table has
  type rows); one that picks it up later keeps its own. Design variants keep their slot (`modes.design.concurrency`)
  and start dev runs with the variant's profile. Runs recorded in mode research/design keep their mode and rules.
- 2026-12-13 (task VM-1734, owner request, plan 01M9QTSKPQF564SDM6Y9Q358YV): **notifications are one event × channel
  table.** `notifications.routes` is the table (rows = events, columns = channels and added notify integrations by
  name); `notifications.channels` is retired — a channel is on where a row names it, and a sender counts as set up
  when its integration is enabled and configured (the table alone picks its events, so the "Send test" buttons and the
  Telegram chat no longer need a channel switch). `notifications.allow_approvals` + `allow_approvals_channels.*`
  become one owner-only flag per column, `notifications.approvals.{webpush,ntfy,telegram,slack}` (default on; an added
  integration follows its provider's flag). Migration per layer with a notice: each row keeps only the channels that
  were on (a row the layer does not set is read from the defaults — exact for the global layer, which alone drives
  delivery; project layers only feed the notify role's display), and an override wins over the general switch. A patch
  from an older client that sets `notifications.channels` narrows the layer's current table instead. Choices made
  here: a channel that was on but routed nowhere sent nothing and now is off — it also leaves the master-down watchdog,
  which takes the channels the table names; the notify role rewrites the layer's rows (a target left out leaves every
  row, null leaves the table), since there is no switch list left to set. `urgent_bypass_quiet`, `digest_inbox` and
  `watchdog` stay separate keys ("Other notification keys" on the same page, "Reports and alerts" since VM-2804): they are not per channel. Settings ›
  Notifications shows a table at ≥ 768 px and one card per event below; Integrations › Notifications lists each
  built-in channel with the number of events it gets instead of a switch.
- 2026-12-13 (task VM-1857): **The first-run wizard identifies the installation kind and prints one usable setup-code command.**
  `/auth/setup` returns `install_kind` (`compose` or `native`), set by each installer. The master writes generated codes
  as one plain `Setup code: …` line to stderr, while keeping the structured startup warning; the wizard and installer
  instructions filter that line. Configured setup codes are never printed.
- 2026-12-13 (task VM-1883): **The task start the master makes at dispatch is not the run's progress.** Since VM-1606
  the master starts a dev run's first task (and, since VM-195, a merge run's task) in the run's name, so every such run
  had a `task.updated` event by itself and never counted as a run without progress: projects stopped stalling. That
  start is now published with `at_dispatch: true` and the stall monitor skips it; the agent's own `vibem task start`
  still counts.
- 2026-12-13 (task VM-1874): **A test run takes every review task that reached review before it started, whatever its
  work cycle.** VM-1608 held back review tasks of a cycle later than the testing one; a testing cycle left over from a
  missed pass end then hid the full cycle's 30 review tasks from every test run while the full cycle stopped dev runs
  (prod deadlock 2026-12-13). The cycle record now only names batches; a test session starting with no other active
  test session ends a leftover testing cycle first.
- 2026-12-13 (task VM-1840, part 2 of VM-1727): **Research and design leave every per-mode config section; their
  rules live in `task_types.<type>`.** `task_types.research` {`write_paths`, `max_tasks`, `guards`} and
  `task_types.design` (+ `approval`, `concurrency`, `variants`) replace `modes.research|design` and
  `guards.run.research|design`; `run_as`, `runtime`, `network`, `placement`, `limits.fallback`, `limits.accounts`,
  `context_limits`, `mcp`, `skills`, `vibem_mcp.tools` and `prompt_builder` have no research/design entries, and a
  model rule's `when.modes` names only real modes (research/design become `dev` + `types`). `migrateConfigLayer`
  rewrites stored layers with a notice per change. Choices made here: a stored research/design
  provider/model/effort becomes a `model_policy` rule for dev runs of that type (the only per-type exception the
  config has); the other copies (network, MCP, skills, accounts, run user, …) are dropped, not kept as type
  exceptions, because no other section has per-type rows — dev runs of such tasks use the dev values (research's
  former default network `full` and MCP `context7` are in dev's defaults; design's former `playwright` MCP is not — dev
  runs have taken design tasks with the dev lists since VM-1839, and a project adds it to `mcp.dev` if it wants it). The prompt builder keeps
  the research and design harness prompts (edit, preview, project override) without options of their own: the dev
  options apply. Permission roles `research`/`design` stay for now (runs recorded in those modes); dev runs of such
  tasks use the dev role.
- 2026-12-13 (task VM-1761, owner request): **Owner checks the controller can do go to the controller first.** New
  per-project setting `inbox.owner_checks` = `controller_first` (default) | `owner` | `off`. The classification is
  rule-based on the check's words (no LLM call when a check is created): a deterministic, testable split, and a wrong
  "controller" guess costs little because the controller hands back what needs the owner (`needs the owner: …`) and
  a check nobody answered returns after 24 h. The routed item keeps type `owner_task` and its options; a new
  `handled_by`/`handled_at` pair (migration 0142) hides it from pushes and "Needs you" instead of a new type or
  status, so every existing owner-check path (task waiting, evidence rule, answer flow) stays one. Choices made here
  (the plan was not readable from the run): `owner` = "always owner" also refuses Take this check for the project;
  `off` only switches the routing off; only checks raised by runs are classified.
- **2026-12-14 — Commands instead of agent workarounds (task VM-1769, owner request 2026-12-13).** Transcripts
  showed curl to the GitHub API, `--json | node -e` rewrites of task text, `until … grep; sleep` loops and clones to
  read one file. New: `vibem ci jobs <run>` and `vibem ci checks <ref>` (git ops `ci.jobs`, `ci.checks`; checks are
  trusted only for a protected branch or release tag, like CI runs, VM-1538), `vibem repo rulesets` (op
  `repo.rulesets`, GitHub rulesets with the organisation's), `vibem repo heads` / `vibem repo cat <repo>
  <ref>:<path>`, `vibem task set --append-description|--append-acc` and `vibem run wait <id> --step <step>`. Choices:
  `repo cat`/`heads` run in the CLI through the git read proxy (`git ls-remote`; a cached bare copy per repo) instead
  of a new master endpoint — the proxy already enforces each session's read scope and audits every fetch, and it works
  for built-in, hosted and SSH repos alike; appends are applied by the master to the stored text in the same write
  (`append_description`/`append_acceptance` on `PATCH /tasks/:id`), so two writers cannot lose each other's text and
  MCP's `update_task` gets them too. The controller prompts and the `vibem-protocol` and `troubleshoot-runs` skills
  name the commands and say no curl to a provider's API; API.md has the before/after example.
- **2026-12-14 — Exclusive task claims for every run (task VM-1772, owner plan 2026-12-13).** Test runs failed with
  "cannot verify a task that is done" and dev runs built a task another run had started (the start refusal was lost in
  their output, the handoff and review of the foreign task were accepted). Now a task one active run holds is refused
  to the others with 409 `taken_by_run` naming the holder: start/review/handoff of in-progress work, verify/reject of a
  review task another test run took (the old 409 `claimed_by_test_session`, which applied only with several test
  sessions, is folded into it). Every test run's `vibem next` claims its task. Choices: a run's own tasks and tasks it
  filed stay exempt; a `ready` task counts as held only by a run started for it that has not begun (queued/starting) —
  a running run that still lists a rejected or released task was steered off it and must not lock it; review and
  verify repeated by the holder answer the task as it is, and a repeated review with `integrate` merges what the first
  one did not (VM-1721's "review before the first push"), so "review again" works as the message says. `vibem next`
  does not start a dev task in the same call: the refusal at `start` now says who took it and to take another task.
- **2026-12-14 — Rules in one place instead of `prompt_builder.*.extra` (task VM-1735, owner request 2026-12-13, plan
  01M9QTSKPQF564SDM6Y9Q358YV).** Run instructions lived in four places (prompts, config additional instructions per
  layer and mode, `.vibemachine/rules.md`, the repo's AGENTS.md/CLAUDE.md). Now a layer's instructions are its rules:
  the prompts `rules` and `rules.<dev|test|merge>` of the prompt store, edited on Settings › Rules and Project ›
  Settings › Rules or with `vibem rules`, versioned and revertible; the config keys are gone and a data migration moved
  every stored text with one owner notice (SPEC §6.3.2). Choices: rules reuse the prompt store under reserved names
  instead of a new table — versions, diffs, revert, templates, exports and the run guard `prompt_edits` come with it;
  layers add up (global, then project) rather than the project replacing the global text, as the global and project
  additional instructions did; the blocks keep the old headings (`## Additional instructions (…)`) so a migrated
  project's prompt is byte for byte what it was (prompt hashes unchanged); research and design read the dev rules
  like the dev builder options (VM-1840); clearing writes an empty version instead of deleting, so the history stays.
  `.vibemachine/rules.md` stays the repository's own source of the CLAUDE.md/AGENTS.md each checkout gets — versioned
  with the code and read by the provider CLIs — and is not generated from the Rules page or the other way round; the
  Rules page says so.
- **2026-12-14 — One CI task per workflow run (task VM-1897, owner request 2026-12-14).** One red Nightly made one
  task per failed job plus a controller's own "Nightly red" bug. Now failures are grouped by their workflow run id and
  any open task naming the run takes them as notes; a new run failing the same tests is folded into the open task once
  its log is read (SPEC §17.13). Choices: the run id, not the workflow name, is the key — GitHub's job checks do not
  carry the workflow's name, and the per-check title stays so "the check passes again" still closes the task; the
  failing tests are known only from the log and annotations, which arrive after the task is filed, so the duplicate is
  filed and then cancelled with its section moved to the older task, instead of holding back the filing; test ids match
  by file name and line so a bug written by hand without the directory still counts.
- 2026-12-14 (VM-1774): a Claude session that ends mid tool use (`[ede_diagnostic] … stop_reason=tool_use`) is resumed
  by the node (at most twice per run) instead of failing the run. The four runs that failed this way (2026-12-08/10)
  all predate VM-1501's fix of the exit timer that killed working sessions; the resume is the safety net for any other
  cause (an external kill, a CLI abort), since the conversation is intact and the work would otherwise be lost.
- **2026-12-14 — One Schedule block; an unset timezone is UTC (task VM-1736, owner request 2026-12-13, plan
  01M9QTSKPQF564SDM6Y9Q358YV).** The timezone, work windows, quiet hours, the urgent bypass, the auto-resolve pause and
  the morning digest time sat in three places (General's Schedule and Notifications groups, Notifications › Other
  notification keys). They are now one "Times of day" subgroup leading the Schedule group (global and project
  settings), the timezone first; the Notifications page no longer lists them. Each time says its zone. Choices: a
  null `schedule.timezone` now means UTC on the master too (it was the master host's zone): the UI states it as UTC,
  and a native install with a host `TZ` would otherwise apply times in a zone the UI never names. The browser's zone
  is offered as a button and staged by itself with the first time set while none is set or staged (the owner sees it
  in the pending changes before saving); nothing is changed without a save.
- 2026-12-14 (VM-1903): the "MCP for agents" run modes of an integration are the session modes (dev, test, merge,
  controller, chat). Research and design tasks run as dev runs since VM-1839/1840, so a toggle on only for `research`
  would never reach a session: reads and writes map `research`/`design` to `dev` (`mcpSessionModes`) and the data
  migration `VM-1903-mcp-modes` rewrites stored rows with one owner notice, instead of dropping the server silently.
  `RUN_MODES` keeps both for the history of older runs.
- 2026-12-14 (task VM-1841, part 3 of VM-1727): **No screen or CLI list offers research or design as a run mode;
  their rules are a Task types block in Settings.** Settings › How agents work is split into Models, Model policy,
  Context limits and Task types (the subgroups VM-1646 introduced, with a note per subgroup in the metadata); the
  Task types block edits `task_types.research|design`. Run now ▾ / Start a run offer Auto, Dev, Test, Merge, and dev's
  task picker lists research and design tasks. Choices: the runs list keeps reading `?mode=research|design` (old
  runs keep their mode; a saved link still works) but the select offers them only while one is chosen; a task's
  `model_override.research|design` entry is kept on save rather than deleted, since a dev run reads `dev` and the old
  value does no harm; the prompt builder keeps the two harness tabs — the harness texts still exist — but names them
  "research tasks" / "design tasks"; `vibem run start --mode research|design` is a usage error with a hint instead
  of passing them on, while the API still accepts them because the pipeline `agent` step starts `research` runs
  (moving it to dev runs is VM-1905).
- 2026-12-14 (VM-1904): the `run_modes` of ai integrations are the session modes too (dev, test, merge, controller,
  chat), like VM-1903's MCP modes: an integration listing only `research` never served those tasks once they ran as dev
  runs. Writes and reads map `research`/`design` to `dev` (`mcpSessionModes`), the run-mode check maps the asked mode
  (`aiServesMode`, `configModeOf`), and the data migration `VM-1904-ai-run-modes` rewrites stored rows with one owner
  notice. Writes still accept the two modes from older clients and archives; the CLI no longer offers them. Defaults:
  Ollama serves chat only (its old research default would otherwise widen to every dev run), other ai providers chat
  and dev.
- 2026-12-14 (VM-1750): onboarding v2 implements the approved VM-1749 proposal: the setup wizard has five screens
  (code and password, AI account, first project, first task, ready check) and no longer asks the tool list or the git
  provider — setup keeps the recommended preinstall list and the installer's provider; `POST /auth/setup` still takes
  `tools` and `git` for scripted setups, so `setup-git.spec.ts` went with the wizard's git step (the API keeps its
  master tests). Choices: the ready check is composed in the browser from existing APIs (accounts, nodes, the last
  self-test, the start's dry run `POST /projects/:id/runs/preview`) instead of a new endpoint; "run image present"
  has no node report of its own, so a missing image shows through the start's refusal and the tools row. "From a
  description" creates the project with its description and prefills the first task "Plan <name> and build its first
  step" — the first dev run plans and files the rest — rather than starting a controller chat run before any account
  is confirmed. The dashboard checklist hides once the first run reached review (a task in review counts, not only the
  recorded succeeded run).
- 2026-12-14 (VM-1675, part 1 of the owner's 2026-12-13 model table): `models.<mode>.<provider> {model, effort}` for
  the session modes dev, test, merge, controller and chat is the only place a model and effort live;
  `modes.<m>.model|effort`, `controller.model|effort`, `model_policy.providers` and `limits.fallback` are gone and
  migrate with a notice per key (stored layers through the config sweep). `modes.<m>.provider` and
  `controller.provider` stay until VM-1906 lets the account pick the provider. Choices: a layer's `model`/`effort`
  without a provider in the same layer goes into the column of the model's provider, else both columns (the provider
  below is unknown when a layer is read alone); `modes.dev.*` also fills the chat row, since chats ran on the dev
  profile; `model_policy.providers.<p>` fills the `<p>` cells of rows whose provider is another (where a run switched
  to it). The limit fallback is the other provider's cell for every mode, so a `limits.fallback.<m>: none` no longer
  holds that mode back (its note says so) — the owner's table has no per-mode fallback. Controller sessions now take
  `models.controller` with `controller.provider` (they used the dev profile before; `controller.model` was a setting no
  run read). A cell holding another provider's model falls back to the shipped cell default, since the cell itself is
  the provider's own profile now. The stamped reason names the cell (`model table (dev, claude)`); Start run still
  hides the plain cell line.
- 2026-12-14 (VM-1905, follow-up of VM-1841): **the runs API and the pipeline `agent` step stop starting research or
  design runs.** `RunStart.mode` is a work mode (`dev|test|merge`); `research|design` answer 400 `validation_failed`
  with the CLI's hint in `details` (body.mode), and `RunService.start` refuses them for callers that build the body
  themselves. An agent step keeps its stored `mode: research` (no pipeline rewrite, the editor still offers
  test/research) but starts a **dev** run carrying `pipeline_step.kind: research`, which the side rules read like a
  research task: `task_types.research` guards, path guard and filing gate stay as they were for research steps — a
  separate `research` step kind was rejected as churn for the same behaviour. Old research/design runs stay readable
  (`RUN_MODES`); their OOM retry and the stuck-placement "start now" fix start dev runs. The editor's typical-usage hint
  for a research step still reads old research-mode runs (fades out; dev runs would overstate a step's cost).
- 2026-12-14 (VM-1906, part 2 of the owner's 2026-12-13 model table; owner: accounts are used in order, the provider
  follows the account): `modes.<m>.provider` and `controller.provider` are gone (the `controller` namespace with them);
  a run's provider is the provider of the first serviceable account in its mode's order (`AccountService.providerFor`
  → the `provider` input of `chooseModel`). Choices: the order is `limits.accounts.<mode>` (either provider) followed
  by every other non-reserved account by `limits.account_order`, priority and name — the selection order of VM-503
  across both providers; `limits.account_strategy` does not decide the provider, it picks among that provider's
  accounts. Serviceable = enabled, not `invalid`, allowed for the project, the integration serves the mode and a
  credential exists somewhere (vault, or a node login not refused on every node); a `limited` or `exhausted` account
  still counts, so a limit keeps going through `limits.on_limit` (wait, ask or fallback to the other provider's cell)
  instead of silently switching providers. With no serviceable account the first account of the order decides (its
  placement error names the provider the owner set up), with no accounts `claude` (today's messages). Layers drop the
  two keys with one notice each, after the model-table move still read them for the column; nothing is written in
  their place, since a layer cannot see the accounts. The VM-503 check `account_provider_mismatch` and the
  `modes.<m>.provider`/`controller.provider` paths of the run-mode check (VM-903) are removed: a list may now name a
  codex account to make a mode's runs codex. Web: the model table has no `in use` column (it would need the account
  order per project); the fallback readiness warning treats each provider with serviceable accounts as falling back
  to the other; the controller's next-session chip shows the claude cell before a session exists (the provider of an
  account is not in the config document). Terminals take the dev provider from the same account order.
- 2026-12-14 (VM-1910): run profiles of tasks and lanes (part of VM-1782). `run_profile` `{account?, model?, effort?,
  allow_fallback}` is one nullable JSON column on `tasks` and `lanes` (migration 0143), stored normalized: unset fields
  dropped, `allow_fallback` explicit, and a profile that sets nothing (no account, model or effort, `allow_fallback`
  not true) stored as null. Bodies replace the whole profile (`null` clears); the CLI edits it field by field by
  reading the stored one first (`none` clears a field, all cleared → null). Inheritance is whole-profile: a task that
  sets anything replaces its lane's profile entirely (`effectiveRunProfile` in shared), so a task naming only an effort
  does not pick up the lane's account. Validation on write in the master (`tasks/run-profile.ts`): unknown account
  name, unknown `provider:<p>`, a model `modelProvider` places at the other provider than the account's, an effort not
  in `PROVIDER_EFFORTS` of the account's provider (without an account: of the model's evident provider) → 400
  `validation_failed` with `details[{path: body.run_profile.<field>}]`; unknown model names pass, as elsewhere. It is
  run-locked like `model_override` (a run neither sets it on create nor changes it: 403), because it decides which
  account's limits a task spends. Lanes already had `--model` (the lane's preferred model), so the lane CLI names the
  profile's model flag `--run-model`; tasks use `--model`. History: tasks revert it like other fields; lanes record it
  in `lane.updated` `fields`. The per-mode `model_override` stays. Runs do not honour the profile yet (VM-1911/1912).
- 2026-12-14 (VM-1911): run profiles decide dev runs. Precedence task profile > task `model_override` > lane profile >
  lane `model` > rules > cell, field by field within that order (the whole-profile inheritance of VM-1910 picks which
  profile; inside the model choice it only overrides what it names). A pin is an account name, `provider:<p>`, or a
  model whose provider `modelProvider` knows (a Codex model cannot run on Claude, so it pins Codex). A pinned account
  bypasses `limits.accounts.<mode>` and `limits.reserved_accounts` (`AccountQuery.pin`, strict: never widened like a
  design variant's names) because the owner chose that account for that work. A pin that cannot take the run makes
  the task wait instead of following `limits.on_limit` (owner request: never silently elsewhere); `allow_fallback`
  first tries other accounts of the same provider, then the other provider. The wait is a new nullable `tasks.run_wait`
  JSON column (migration 0144) rather than moving the task to `blocked`/`waiting`: those statuses open inbox items and
  need an explicit move back, while the wait ends by itself the next time a start for the task succeeds; it is
  written only when its reason changes so a scheduler retry loop does not bump the task version. Lane runs without a
  task are refused with the same 409 but record nothing on a task.
- 2026-12-14 (VM-1912): runs never mix run profiles. The identity of a profile is `runProfileKey` (account, model,
  effort; `allow_fallback` is left out: it only changes what happens when the account is limited, not which run the
  task needs), stamped on the run as `stamps.run_profile` (no new column: it is fixed at start like the other
  stamps). Matching is exact: a plain run takes only plain tasks, so profiled work never runs on the plain stream by
  accident. A dedicated run is started per profile, not per task: further tasks of the profile reach it through `vibem
  next`, which keeps runs few. Dedicated runs count toward `workflow.max_dev_runs` and in lanes respect one run per
  lane (lane path ownership), so a lane task with a profile other than its lane's waits until its lane is free.
- 2026-12-14 (VM-1728, owner plan 01M9QSTD23Q55DE41YN5VA2ARD): account choice from the account's priority only.
  `limits.account_order`, `limits.account_strategy`, `limits.accounts.<mode>` (with its `default`) and
  `limits.reserved_accounts` are removed. A run takes a usable account of its provider with the best (lowest)
  priority; of several with that priority, the one with the most headroom (the former `balanced` score), ties by name —
  "priority, then health": an account that is limited, near its limit, short of room for the run, disabled or invalid
  is skipped, so the next priority serves. `pace` and `order` are no longer choosable (equal priorities balance, distinct
  priorities fill in order, which covers the owner's 2026-12-10 "used in order" choice). The provider follows the
  first serviceable account by priority (VM-1906 unchanged otherwise). Migration: the layer migration drops the keys
  with one note per key that held something (empty lists silently, so a stored copy of the old defaults makes no
  noise); at master start the sweep first turns the global `account_order` into account priorities (listed accounts
  in order, then the rest by priority and name; each gets its position, only changed ones are written, in the sweep's
  transaction) and names them in the notice. A project's order cannot become global priorities and is only dropped
  (its note says to set the priorities). Mode lists and reserved accounts have no equivalent and are dropped with
  notes: every mode uses the same pool, the model table's other column is the limit fallback. Accounts no longer
  touch the config on create, rename or delete (the VM-120 order bookkeeping, the `account-order-empty` health items
  and the start clean-up are gone; `config.cleaned` is no longer published for accounts). UI: the Accounts page arrows
  renumber priorities (one PATCH per changed account) and Edit has a Priority field (ties allowed); Settings › Limits
  shows a read-only priority list linking to Accounts; role chips and `vibem account ls` roles are gone. The
  removed-providers data migration (VM-1726) keeps pruning names from the old lists: it runs before the sweep that
  drops them.
- 2026-12-14 (VM-1738, owner plan 01M9QTSKPQF564SDM6Y9Q358YV): one network policy and one allow list. The schema keeps
  `network.<mode>` (the effective config stays flat, settings v2); stored layers use `network.default` plus the modes
  that differ. The startup sweep folds each layer key by key (the value most modes name becomes the default; a key some
  mode does not name stays put, since a default would replace what that mode inherits). Allow lists that do nothing
  (their runs get `full` without "no network", or `none`, in every effective config the layer reaches) are merged into
  one list, the union, instead of being dropped: the hosts the owner collected are kept for the day the policy becomes
  allowlist. Lists that decide a run's egress are never merged, so no run's network changes. The settings pages mark an
  allow list inactive (policy full or none for every mode it applies to, staged edits included).
- 2026-12-14 (task VM-1917): **run output is pulled line by line, and the node names its heap's allocation sites.**
  The steamdeck node died of a heap OOM (old space 604 MB, large objects 129 MB) with 5 active runs while two more
  cloned their workspace. The clone's pack never passes through the node process (the clone container's git talks to
  the master's read proxy), and Node's fatal-OOM report has no JS stack, so the report could not name the retainer.
  Measured instead: the runtimes read a run's output with `readline`'s async iterator, which queues up to 1024 lines of
  any size before it pauses the stream; with 200 KB provider lines and a consumer stalled for 2 s that was a 572 MB
  heap peak against 39 MB for a reader that pulls one chunk per line (`streamLines`, Docker and host runtimes). So
  that the next OOM names its retainer, the node keeps V8's sampling heap profiler running (one stack walk per 512 KiB
  allocated) and writes the live heap by allocation site at 50/65/80 % of the heap limit; the next start's crash
  detail names the top sites. A heap snapshot near the limit stays dropped (VM-602: it needs a multiple of the heap).
  The master's read proxy keeps only 4 MiB of a spooled fetch pack in memory and the rest in a temp file (VM-1716's
  retry unchanged).
- 2026-12-14 (task VM-1809): **limit pacing paces a project only when every account its dev runs may use is tight.**
  A window is tight when its forecast at the current pace runs out before its reset; the outlook's `queue_fits` is not
  used, since a long ready queue never fits one window and would pace every busy project all the time. One account
  with room (or an API key) lifts the pacing, because `choose` then places the runs there. Paced: one dev run at a time
  per project, L tasks held for dev runs, and S dev tasks, merge and test runs take the cheapest of the provider's
  dev/test/merge cells by model price (unknown prices, e.g. Codex models, never switch; the provider never changes).
  `limits.pacing` (on by default, per project) turns it off.
- 2026-12-14 (task VM-1925, part 1 of VM-1762): **worker run summaries live on the run, not in memory.** On
  2026-12-13 87 % of the project's memory entries were run summaries (about 50 a day), so a memory search for a topic
  returned summaries instead of the decision. A dev/test/merge/research/design run's summary is now a `runs.summary`
  column, read only by `GET /runs/:id` (lists stay small), shown on the run page and by `vibem run show`; the prompt's
  "Last <mode> run summary" reads the runs. Controller and chat summaries stay memory, because the next session is
  built from them. The existing worker summaries moved by a one-time data migration with a notice; their memory
  entries were deleted (the text is kept on the run). The memory export's changelog therefore no longer lists worker
  runs. Retention of the remaining memory is VM-1926.
- 2026-12-14 (task VM-1756, owner 2026-12-13): **one verification level instead of ten verification settings.**
  `verification.level` (`quick | standard | thorough`, `standard` = the old defaults) presets dev and test
  verification, dev browser checks and whether test runs write tests; the other verification keys (subagents, focus
  areas, the test-run requirement, the pre-merge gate) are project-specific and only ever exceptions. A key set at or
  below the level's layer wins over the level, one set above it does not, so a project that picks `thorough` gets it
  even where the global layer set a key. Stored global and project layers move once (a data migration, not a
  read-time mapping: the keys stay valid exceptions) to their nearest level with one notice, and every project keeps
  its effective values (keys the levels would change are pinned as project exceptions).
- 2026-12-14 (task VM-1928, part 2 of VM-1754, owner 2026-12-13): **danger switches are time-boxed permission
  presets; owner-only capabilities no layer opens.** `allow_approvals`, `allow_security_changes` and `allow_all` write
  `allow` keys with a `permissions_until` of the switch's expiry into `permissions.<controller role>` of their layer
  (global: both controllers; project: that project's controller), and only permissions decide: route guard, inline
  owner checks, config and inbox services. The owner password, the banner, `vibem config danger on|off` and the audit
  (`controller.allow_all`, `data.under_switch`) stay. `controllers.<switch>`/`_until` remain as the preset's marker:
  its keys are found by layer, value `allow` and an expiry equal to the marker's, so no new config key was needed and
  the owner's own keys (also an existing deny) are never overwritten or removed. Hence presets are always timed:
  "until turned off" became the longest window, 7 days. Every owner-only route `allow_all` opened got a capability (new
  ones where none fitted) so the preset grants exactly what the switch opened: proved route by route in the scope
  matrix against the old rule. A project controller's preset holds only capabilities whose owner-only routes all name
  a project in the path, which keeps project confinement in the route guard; two routes that named the project only
  in the query or body (none a controller needs) are no longer opened, and a project-layer switch no longer opens
  that project's security keys to the global controller. The never-list became catalog `ownerOnly` capabilities that
  keep their shipped value whatever a layer says (`*: allow` included): an owner's explicit grant of tokens, secrets,
  accounts, the owner's session, provisioning or the switches stored before stops counting, as the owner asked
  ("owner-only stays owner-only"). Danger mode keeps its own path until VM-1929.
- 2026-12-14 (task VM-1929, part 3 of VM-1754, owner 2026-12-13): **the danger switches leave `controllers.*`;
  danger mode becomes the global controller's `allow_all` preset.** A preset's marker is `permissions_presets.<switch>`
  = its expiry, next to `permissions` / `permissions_until` (one family for rights), replacing the six keys
  `controllers.allow_approvals|allow_security_changes|allow_all` (+ `_until`). A marker is still needed: a preset's
  keys cannot be told from the owner's own without one (the owner's existing values are skipped when a preset
  writes), and the banner, `vibem config danger` and the rights table name the preset. Stored switches move once in
  the startup config sweep, one notice per changed layer naming each switch (`config.migrated`): a timed one keeps
  its time, an untimed one gets the 7-day window (presets always end, VM-1928), an expired one is dropped with the keys
  VM-1928 wrote for it. A patch or imported layer still naming an old key has it dropped with a deprecation note
  rather than refused, so older clients turning a switch off do no harm. Danger mode keeps its switch, window and
  host node (and its separate keys: `danger_repos`, `danger_companion_*`, `danger_host_rules`,
  `danger_changelog_path`); its window's implied `allow_all` is now written as that preset's keys for the global
  controller only, ending at `danger_mode_until` (the later end wins when the owner's own `allow_all` preset is on),
  so the config service's separate danger-mode path is gone. Danger mode's owner-level route grant (VM-472) is not a
  permission capability set and stays its own rule. `vibem config danger on|off` and `POST /config/danger` keep their
  shape.
- 2026-12-14 (VM-1779): **simple / expert interface mode** is an owner preference (`ui_mode` in `GET|PATCH
  /preferences`, SPEC §17.39), not a config key: it changes what the UI shows, never what the platform does, and every
  device of the owner shows the same. A new install starts simple; installs from before keep expert through the data
  migration `VM-1779-ui-mode` (an install with a project of its own and no stored choice), so nothing disappears for
  an existing owner. Hidden pages are not blocked: links, Ctrl K and `?advanced=1` still open them, and a hidden tab,
  board view or settings section stays listed while it is the open one. The switch sits next to the theme (sidebar
  footer, phone ⋮ menu, More) — there is no separate profile page. A master without the field means expert.
- 2026-12-14 (VM-1739, owner 2026-12-13, plan 01M9QTSKPQF564SDM6Y9Q358YV): **run time limits in one block; one
  finish timeout.** Settings › Work cycle gets a Run limits block (it replaces the Time block) with every time limit
  of runs and the cycle: `modes.<mode>.max_run_minutes`, the "Finish and stop" limit, `cycle.max_hours` (from the
  Cycle block, VM-1723/1724), `cluster.slice_hours` (from Resources) and `review.stale_after_hours` (from Review and
  merge). The config paths stay as they are — only the UI grouping moves. The finish limit becomes one value through
  the per-mode `default` of Settings v2 (VM-1664): `modes` is a per-mode group limited to `finish_timeout_minutes`
  (`keys`), so `modes.default.finish_timeout_minutes` stands for every mode a layer does not name and the settings
  page shows one row plus exceptions; the run lengths stay per mode (their defaults differ on purpose) and are never
  folded or compacted. The effective config keeps the flat `modes.<mode>.finish_timeout_minutes`, so readers are
  unchanged. Migration: the startup config sweep compacts a layer that sets the same finish limit for every mode into
  the default, with a line in that layer's notice; differing values stay as exceptions.
- 2026-12-14 (VM-1770, owner 2026-12-13, plan 01M9QWVAB74TDS1DMEKH4WKP96): **MCP write calls a model can fix in one
  more call.** The failed `create_task` / `create_memory` / `bulk_tasks` calls were made without the tool's schema
  (Claude Code defers MCP tools behind tool search, which shows descriptions only), so the eight write tools models
  use most carry a minimal example call in their description — the one place the 160-character description cap is
  passed; it costs the lean controller set ≈ 120 tokens (budget 4.5k → 4.7k). Every `validation_failed` names the
  exact path and what is expected there (required with its type, union types, enum values, the allowed keys of an
  unknown one — also for bodies that would only drop it, once the call failed anyway); body schemas stay as strict
  or lenient as they were. Controllers already file relayed owner requests with `source: owner` (VM-344; the refusals
  were before it); the task's creation event now says `owner request relayed by <controller>` and `vibem task show`
  prints `source: owner (relayed by …)`, while the actor stays the controller.
- 2026-12-14 (VM-1917, second pass): **the node's steady heap climb was the repo map's outline cache.** The node keeps
  one `RepoMapProvider` for its lifetime, caching each commit's outline (file → top-level symbols) for 32 commits. A
  symbol came from `split('\n')` and a regex capture, which V8 keeps as a view into the file's whole text (substrings of
  13 characters or more), so every cached commit pinned the source of every outlined file — ≈ 15 MB of this repo's
  TypeScript (more as two-byte strings), files over 128 KiB in large-object space. Each run on a new HEAD (develop moves
  with every merge) added one: the climb with active runs, flat while idle, matching the 2026-12-14 OOMs (old 604 MB,
  large object 129 MB). The outline now holds copies (`ownString`) of the symbols, paths and commit, and keeps the last
  8 commits. A unit test (`context-heap.test.ts`) measures it: 12 commits of 20 × 200 KB files retained 50 MB before,
  under 5 MB now. The earlier fixes (pull-based output lines, the spooled git proxy, heap-site reports) stay.

- **2026-12-14 — Node history follows `nodes.read`; a scope refusal names the capability (task VM-1942, owner request
  2026-12-14).** `GET /nodes/:id/history` (`vibem node history`) was `nodes.inspect` with scope `O CG`, so the project
  controller answering a node-leak request (VM-1917) got "owner only" although its role has `nodes.read`, and dev runs
  diagnosing it could not read it either. The history holds only CPU, load, memory, disk, temperature and the agent's
  RSS/heap — node state like `GET /nodes/:id`, no secrets or env — so it moves to `nodes.read` (every role by default,
  scope `O C R`); the chat dataset `node_history` follows the same capability (account limits stay the owner's).
  Node logs, inventory, devices and tools stay `nodes.inspect` (global controller): logs and inventory name other
  projects' objects. A refusal by a route's scope now says which capability the role lacks
  (`… (owner only; needs permission nodes.inspect)`, `details.capability`); an explicit deny answers 403
  `permission_denied` as before. Partly revises the VM-815 entry above (history was listed with `nodes.inspect`).
- **2026-12-14 — Every run reads the runs and jobs of its project; a run's given tasks are its own whatever their
  type; runs attach files to the tasks they filed (task VM-1773, owner request 2026-12-13, plan
  01M9QWVAB74TDS1DMEKH4WKP96).** Owner decision; it revises the VM-883 rule (Q3) that dev, test and merge runs read
  only related runs: nine dev runs could not read the log of the failed run they were debugging. `runs.read` now opens
  every run of the run's project for every role — list, show, transcript, system log, activity, the event stream —
  and the project's jobs with their logs (`GET /jobs`, `/jobs/:id`, `/jobs/:id/logs` move from `runs.inspect` to
  `runs.read`, scope `O C R`; global jobs stay the owner's and the global controller's). Other projects stay 403, an
  explicit deny still closes other runs and jobs, transcripts and logs are redacted on write as for controllers, and a
  transcript read by another run is still audited (`run.read`). A task in a run's `task_ids` is the run's own whatever
  its type: `vibem next` offers it (it filtered own tasks by the run's kind, so a research run given a chore never saw
  it, never started it, and its review failed with "cannot review a task that is ready"); start already passed.
  `POST /tasks/:id/attachments` (`vibem task attach`) accepts a run token for its run's tasks and the tasks the run
  filed (`created_by: run:<id>`), so a research run attaches screenshots to the bugs it filed.
- **2026-12-14 — Integration roles and issue intake leave the settings groups; the `ai` role is dropped; the scans move
  to Safety (task VM-1757, owner request 2026-12-13, plan 01M9QW370NAVRZRD0N71HAPJ2Y).** The global value of each
  integration role is "Used for" on the card of an integration of its kind (repo host of new projects, registry for
  project images, issue source, notification channel, default deploy target); a project's own choice stays in its
  Settings › Integrations. The issue intake rules sit on the Trackers tab (platform) and in the project's Integrations
  section. `security.secret_scan*` and `security.vuln_*` move from Advanced to Safety and isolation. Keys and API are
  unchanged except `integrations.roles.ai`: no code read it when a run got its account (the account priority and each
  account's allowed projects decide), so it showed `[]` while Claude and Codex served every run. It is removed from the
  schema; the config sweep drops a stored value with a notice, and an AI integration is usable by a project's runs
  (ops, MCP for agents) when it is enabled and allowed for the project — what the empty role meant before (VM-1255).
- **2026-12-14 — The `research` and `design` permission roles are dropped; research and design work uses the dev role
  (task VM-1890, follow-up of VM-1840).** Research and design tasks run as dev runs since VM-1839/1840, so no new run
  had either role; only runs recorded in those modes before still resolved them. Kept as type-specific rights they
  would have been the only per-task-type exception in permissions, and the owner's VM-1840 answer dropped every other
  per-mode copy (network, MCP, skills, accounts, …) instead of adding type exceptions. So `PERMISSION_ROLES` loses
  both, a run recorded as research/design and its permission stamp read as `dev`, and the config sweep drops a stored
  `permissions.research|design` / `permissions_until.research|design` with a notice pointing at `permissions.dev`
  (an empty document goes silently). One right changes: `inbox.read_project` (VM-883) was open to research and design
  runs; dev runs of those tasks see their own and task-linked inbox items like other dev runs (an owner who wants more
  sets `permissions.dev`). Their task rules stay by kind (VM-880 filing as backlog, VM-885 starts of their type, path
  guard, harness). Integration `run_modes` had already lost research/design in VM-1904.
- **2026-12-14 — A guard hit pauses the run and asks its controller instead of stopping it (task VM-1763, owner
  request 2026-12-13, plan 01M9QW71RGHG8K842HC4YFED4R).** Seven runs were stopped or cut short by guards. Now a
  running run's first hit of a guard (`api_calls` or a creating guard it cannot raise itself) pauses it:
  `stamps.guard_hold`, calls of that kind (`api_calls`: every call) answer 429 `guard_exceeded` with `paused: true`, the
  run is told to go on with work that needs none of them, and the project controller decides with `vibem guard decide
  <run> raise <n>|end -m "<why>"` (`POST /runs/:id/guards/decide`, right `runs.stop`): raise once up to twice the
  limit (four times under `guards.level: loose`), or end cleanly through the soft stop (handoff, push). Owner-only
  holds — `guards.level: strict`, controller/chat sessions, or no controller to ask — go to the owner as one health card
  with Raise (twice the limit) / End; the owner may raise up to ten times on the API. Unanswered within 15 min
  (`GUARD_HOLD_MS`, a constant rather than a key: the settings page stays as small as VM-1758 wants) the run ends
  cleanly, never by a hard kill. The card (`guard-hold:<run>`) shows the outcome. A decided guard hit again falls back
  to the earlier rules (`api_calls` soft stop, creating calls refused); `stop_after_refusals` is unchanged.
- **2026-12-14 — Same-day pre-releases get `X.Y.Z-nightly.YYYYMMDD.N` (task VM-1949, owner request 2026-12-14).**
  Since VM-1588 a second main push on one day got only `sha-<short>`, `main` and `nightly`: no dated tag, no
  pre-release, so masters saw no update and install.sh could not pick it. Now the first main push of a day keeps
  `X.Y.Z-nightly.YYYYMMDD` and later ones get `….YYYYMMDD.1`, `.2`, … (one above the highest of the day on GitHub;
  `scripts/image-release.mjs`), each with its image tags, git tag, build stamp and GitHub pre-release. Existing tags
  stay immutable; a re-run of a commit republishes its own tag of the day. Semver puts `.N` after the day's first and
  before the next day's (numeric N), so the update check, install.sh (`ver_gt` now compares pre-release parts like
  semver), `vibem self-update` and the 14-nightlies retention (each `.N` counts) need no other rule.
- **2026-12-14 — Refusals during a guard hold count towards `stop_after_refusals` (task VM-1951).** After VM-1763 a
  creating-guard hit paused the run and the paused refusals no longer counted, so the opt-in loop stop never fired (a
  scripted session that ignores the pause kept calling until it ended by itself). Refused creating calls during the hold
  now count like any refused creating call; the one that completes the loop settles the hold (`end` by `system`) and
  stops the run. `api_calls` holds are unchanged (an `api_calls` hit trips only once the guard was decided).
- **2026-12-14 — `deployed:<KEY>` follow-ups wait for the running master, not for any pipeline (task VM-1954).**
  `deployed:<KEY>` without `@` fired on any succeeded pipeline run of the project, so nightly-promote (main and a
  pre-release) fired four follow-ups (VM-1901, 1868, 1847, 1935) whose features the prod master did not run yet.
  Follow-ups need master and CLI features, so no `@` now means the master: the build's commit (`build-info.json`) must
  have the task's merge commit (`merged[repo].sha`) in its history, checked with git in the master-side merge-scan
  cache (fetching the build commit when the merge branch lacks it). A time check (built after the task was done) is
  only the fallback for tasks merged at run end, which record no merge commit, and for builds without a commit in the
  stamp. Projects the master is not built from (no repo has the build commit) keep the old meaning (any pipeline),
  so ordinary projects' deploy follow-ups still fire; `@<pipeline>` is unchanged and `@master` now means the same as
  no `@`.
- **2026-12-14 — Research and design tasks get rows of the model table (task VM-1957, owner request 2026-12-14).**
  The owner could not find where the research worker's model is set: since VM-1840 it came from two built-in
  `model_policy.rules` entries, which the Settings model table does not show. `models` now has the rows `research` and
  `design` (defaults: Claude opus-5-5 high as the rules had, Codex the dev cell), shown under Dev runs as dev task types
  with the layer each cell comes from (built-in, global, project); `vibem config get --explain` shows them like any
  cell. A dev run of such a task starts from its row; the two built-in rules are gone and a layer's stored copy of them
  is dropped with a notice (`RETIRED_MODEL_RULES`). On those rows a rule that does not name the type in `when.types`
  changes only the effort, so the built-in "size S → sonnet" rule keeps not downgrading research and design (it was
  shadowed by the research rule before); a rule naming the type still wins over the row. Design variants on the other
  provider take the `design` row's cell. Old `modes.research|design` model settings still migrate to a type-naming rule
  (VM-1840), which keeps applying over the row.
- **2026-12-14 — Codex rollouts are followed while the session runs; a past reset reads unknown (task VM-1984, owner
  report 2026-12-14).** A two-hour Codex dev run ended on the 5-hour limit while the Accounts page still showed the
  previous day's 20 %: `codex exec --json` reports usage only at `turn.completed` (none on `turn.failed`) and the node
  read the rollout's `rate_limits` only after the process ended. The node now reads the thread's rollout every 30 s
  while it runs: each model call's `token_count` becomes `usage_live` (the turn's exact usage replaces it; between a
  turn's result and the next `turn.started` nothing is counted, so a late line is never added twice) and the windows a
  `rate_windows` event when they change or every 5 minutes. A provider window past its reported `resets_at` is shown as
  unknown ("reset since report") instead of 0 % or its old share; placement and the forecasts keep treating it as a
  fresh window (`windowUtilization` 0, VM-1008).
- **2026-12-14 — A main push claims its nightly git tag before the images are built (task VM-1964).** The images
  workflow serialises runs per commit, so two main pushes of one day ran their *Release metadata* jobs at the same
  time, both computed the same free `X.Y.Z-nightly.YYYYMMDD.N` and both published images under it before either
  pushed the git tag. The meta job now runs `scripts/image-release.mjs --claim` on main pushes of the canonical repo:
  it pushes the computed tag to origin at once (never forced, so the push fails when the tag exists) and, when
  another commit won it, looks the day's tags up again and takes the next free `.N` (at most 5 tries). A re-run finds
  its commit's tag and pushes nothing. The job therefore has `contents: write`. A build that fails after the claim
  leaves a nightly tag without a pre-release; a re-run of that commit publishes it, and the prune step removes such
  tags like any old nightly tag.
- 2026-12-15 (VM-2002). **Exclude merged upstream changes from run-end path checks.** Research and design reviews
  skip the CLI's per-task sync because their merge waits for the path guard (VM-1839). An agent can also merge
  the target manually. For both the guard and lane warnings, the node therefore advances the session comparison
  point to the common ancestor of the pushed branch and the target fetched from the recorded remote, when it
  descends from the session base. The agent can change its clone's tracking refs, so those cannot establish which
  changes came from upstream. An unavailable target leaves the original session comparison in place.
- 2026-12-15 (VM-2011). **Event sockets lose access with their credential.** The master checks the original token
  or session by ID before replay, before each matching live delivery and on the 30-second ping. A ping alone would
  leave a window for post-revocation events. Read-only checks preserve session expiry and avoid storing a second
  copy of the bearer or cookie secret. A dead credential closes the stream with code 4401.
- 2026-12-15 (VM-2013). **Keep active runs' Git access across master restarts.** A running container cannot pick up
  a replacement proxy token. The master persists SHA-256 hashes of run and node tokens with the original scope,
  branch and node expiry. The run grant ends with the run and the node grant still covers salvage. A node that
  re-adopts the run needs provider credentials for post-run Git. To avoid rotating tokens still in use, the master
  seals the provider environment under the vault key, bound to the run ID, separately from user-managed secrets.
  Startup restores redaction and drops inactive records. This requires the same database and master key.
- 2026-12-15 (VM-2016). **Require trusted CI for pipelines and chat follow-ups.** A fork can use the same branch
  and workflow names as the project. Webhooks and polls now apply the full VM-1538 rule before publishing a
  completion. Only events bearing the positive verdict can start work, including on replay. A branch filter or
  pinned run narrows the eligible runs without granting trust. Old events stay in the log for audit.

### 2026-12-15 — Current task claims and run history (VM-2021)

Rejection and reassignment withdraw claims without removing historical task links used by summaries and cost
attribution. A voluntary release still removes its link (VM-885). A run cannot reclaim withdrawn work through
`next`, a retry or a review with integration. An explicit run start respects existing claims. Test sessions
check their checkout for rejection as well as verification. Run cleanup and salvage leave later attempts alone.

### 2026-12-15 — Config history restores use the config service (VM-2025)

A revert or applied undo replaces the whole layer through the same checks and audits as PATCH. Legacy switches
are migrated before validation so the next restart cannot enable a preset. The owner can confirm a dangerous
permission grant with `--yes`. Turning on a danger switch still requires the separate password flow.

### 2026-12-15 — Pin per-task merges to the reviewed commit (VM-1995)

SSH and node-side merges verify the named commit against the fetched run branch. The master requires protocol
48 for a pinned node merge because older nodes would ignore the SHA. A provider that can merge only a branch
head skips per-task integration and keeps its usual run-end merge. Checking the head in a separate request
would leave a race with the next push.

### 2026-12-15 — Multiple reviews of one pushed commit (VM-1997)

When no writable repository has new commits, review still requests integration for each HEAD already in
`merge_to` that matches the remote run branch tip. This lets the master record the contained commit on each
task. When reviewing new work, the CLI continues to omit unchanged repositories (VM-1604).

## 2026-12-15 — Merge pipelines include review merges (VM-1998)

Use the run integration summary to fire each matching merge pipeline once, including when all changes landed
at review. Keep the reviewed commit for task tracking and record the actual resulting tip separately so webhook
and polling deliveries of our own merges do not start extra pipelines.

### 2026-12-15 — The proxy's force check asks the upstream for fast-forwards outside the pack (VM-1999)

Since per-task merges (VM-1603), a run that fast-forwards to `merge_to` pushes a pack whose path to the old tip runs
through `merge_to` commits the upstream has, so the VM-806 rule "the new commit reaches the old one through the
pushed commits" refused normal pushes, and for SSH remotes the node's post-run push too. When the pack alone does not
show it, the master now fetches the pack's boundary commits (parents it lacks, or the pushed commit itself) from the
same upstream with its credential into a commits-only cache per remote (`<data>/git-proxy-ancestry`, `--filter=tree:0`
where supported) and accepts the push when the old tip is their ancestor; every other check still applies. This
narrows VM-806's "a push that only moves the branch to a commit the upstream already has is refused": it now passes
when it is a fast-forward. A real rewrite is still refused. A commit the upstream lacks fails the fetch, which
counts as no. The master image has git (the VM-806 note that it lacks one is stale). Asking `merge_to` alone would
not cover fast-forwards to other branches.

### 2026-12-15 — A held run-end merge leaves the tasks merged on review alone (VM-2000)

VM-1704 sends every review task of a held run back because none of the run's work was on the merge branch. Per-task
merges (VM-1603) made that untrue: a task merged on review has its work on `merge_to`, and the hold covers only the
commits after it. Such a task (a `merged` record naming the run) no longer depends on the hold. A failed pre-merge
gate or the owner's Decline does not send it back either; the other review tasks still go back as before. This is
the same rule VM-1789 applied to runs that end before their branch merges.

### 2026-12-15 — `vibem task review` on a remote without merge_to reviews unmerged (VM-2005)

A new project's first run often pushes to an empty remote. The in-run review fetched `merge_to` first and failed
there, so the first task could not reach review. A missing remote branch (`git ls-remote --exit-code` answers 2) now
pushes the run branch and reviews the task unmerged; the run-end merge creates the branch, as VM-69 describes. The
CLI does not integrate on review here, because only the built-in git creates a missing base on merge and external
providers may not. Any other fetch failure still fails the review.

### 2026-12-15 — A run's tokens die on every end, and a controller session token is checked against its run (VM-2008)

Only the dispatcher's paths revoked a run's tokens. A controller session the owner stopped while its node was out
of reach ended in RunService and kept its `controller:<project>` token for good. Now every terminal transition
(RunService's end record) deletes the run's tokens. The token check also refuses a controller token named
`run <id>` whose run has ended or is idle. That covers any path that misses the revoke. A controller token with
such a name but no such run (an owner's own token) is unaffected.

### 2026-12-15 — Parking a task and a test run's done follow the claim checks (VM-2009)

`block` and `wait-owner` take a task out of its holder's hands, so a run that does not hold the task gets 409
`taken_by_run` when another active run holds it. A refused call does not make the caller a second holder. A
blocking inbox item a run files has the same holder check. This is only the holder check, not the run's role
table, so a test session still blocks its own review task. A test run's `done` of a review task now passes
every check its `verify` passes: another session's claim, the as-of-start checkout (VM-1962), browser evidence
(VM-161) and the reported verification checks (VM-1746). `done` stays in the test role because owners may have
granted it. The first VM-1772 implementation had covered done and block, and a merge lost that.

### 2026-12-15 — Bulk task ops check the single routes' capabilities per op (VM-2010)

`tasks.create`, `tasks.edit` and `tasks.delete` lived only in the route guard, so a role the owner denied one of
them could still use `POST /tasks/bulk` with `tasks.create_bulk`. Each create, update and delete op now asks for
its own capability, with the target task's project. An explicit deny fails the op with `forbidden`, and without an
override the default is unchanged. The check is not in `TaskService.delete`, because the bulk rollback of a run's
failed creates and history reverts call it without `tasks.delete`. Action ops already resolve their capabilities
in `act`.

### 2026-12-15 — Run merges survive a master restart (VM-2012)

The run merge queue lived only in memory. A master restart between a run's end and its merge lost the merge for
good, and test runs then took the run's tasks as merged. Before a run merge is queued (at the run's end, on an
approved held merge, on a passed pre-merge gate, or an "Allow this once"), the master now writes
`stamps.merge_pending` on the run. The hold task is completed only after that write. The mark is removed when the
merge has run. When the app is ready, it queues marked runs again. It also queues runs that ended with work in the
last 48 hours and have no merge outcome event; that covers runs from before the mark existed. A repeated merge
answers `up_to_date`.

### 2026-12-15 — A pipeline approval card closed without an answer rejects the run (VM-2017)

Only an answered pipeline approval card reached `PipelineRunService.decide`. A Resolve, Dismiss or bulk resolve closed
the card and left the run `waiting_approval` for ever; with `concurrency: skip` every later run was skipped. The
master now treats an `inbox.resolved` pipeline approval card without an answer as "not approved": the run ends
`rejected` (SPEC §17.45.4, the same rule VM-1270 set for confirmations). Cards the executor closes itself (cancel,
replace) belong to runs that already left `waiting_approval`, so nothing changes for them.

### 2026-12-15 — Danger presets travel through no archive or template (VM-2026)

Since VM-1929 a danger switch is a preset marker (`permissions_presets.<switch>`) plus `allow` keys in `permissions`
/ `permissions_until`. Project export/import copied the config layer as is, so an imported project got an active
preset without the password (and a pre-VM-1929 `controllers.allow_all` became a 7-day preset at the next start).
Save-as-template stripped only `controllers`, so a template saved during a preset failed its whole config on apply,
and the settings archive kept the preset's keys, so its config import failed. One helper, `withoutDangerKeys`
(`auth/presets.ts`), now drops the markers, the old switches with their `_until`, danger mode and the keys whose
expiry is one of those times; project export and import, template save and apply and the settings archive use it.
The owner's own permission keys stay. Imports and template applies note the switches that were on.

### 2026-12-15 — Master messages the controller cannot take now are held, not lost (VM-2018)

A fired controller follow-up and a chat follow-up's instruction are sent once: the follow-up is `fired` / the chat
request `answered` before delivery, so a failed delivery was only logged. Such messages now use the controller queue
of VM-645 (`controller_pending`) when the controller cannot take them now: its session is queued or starting (409
`controller_starting`) or a fresh session is refused (a 409/503 such as no node). The row's `reason` says why and
`limited_until` is null. A controller `run.started` delivers them at once, otherwise the queue's 15-minute retry
does. The owner's own messages keep the 409, because API.md tells clients to send again. Holding instead of keeping
the follow-up waiting keeps delivery at most once, without a second delivered mark. The held-messages header now
reads "at your usage limit or not running yet".

### 2026-12-15 — Provider windows from before a limit do not clear it (VM-2031)

Two Codex sessions share an account. The node re-sends a session's newest rollout windows every 5 minutes, and a
sibling that made no model call since the limit re-sent its pre-limit snapshot (say 96 %). The master took that as a
fresh free-windows report and set the account back to `ok` (VM-1459). Codex `rate_windows` events now carry the
rollout line's time (`observedAt`). While an account is `limited`, a report older than the limit (the in-memory limit
time, or the master's start after a restart) is ignored unless it shows a used-up window. A persisted limit time was
not needed: the master start is a safe lower bound for limits learnt before it.

### 2026-12-15 — A stop waits for a disconnected node instead of ending the run (VM-2014)

A stop that could not reach the run's node ended the run `stopped (node unreachable)` at once. A node that was only
disconnected came back with the session, the master killed it, and the node's exit with the pushed branch was dropped
because the run had already ended. The branch was never merged and the tasks were redone. Now, when the node's
channel is down (`NodeService.connected`), the run keeps running with `stamps.stop_pending`. `onNodeSessions` sends the
stop when the node reports the session again, and the 30 s soft-stop tick retries it. It goes out as a kill when a
soft stop's window is over (the session already had its wrap-up turn), and otherwise as it was asked. Runs on a node
past the unreachable grace are lost as before. A stop that fails on a connected node (it has no such session) still
ends the run at once. This replaces the documented "ends at once while the node is unreachable" in API.md.

### 2026-12-15 — Review tasks waiting for dev work hold no cycle gate or drain (VM-2037)

In `workflow.mode` direct, the cycle gate counted every dev task in review. That included a task waiting for a
dependency or subtask that is still ready, blocked or in the backlog. No test run can take such a task (VM-1540), so
past `cycle.max_hours` nothing started, not even the dependency it waited for. A pause after cycle likewise waited
for ever for its test. Such tasks (`waitsForDevWork`, `tasks/review-gate.ts`) now hold no dev phase closed, and a
drain leaves them over unless their blockers are the cycle's own `include` fix-ups. Tasks that are only briefly
untestable (an active run, a merge in flight, an offline device) still count, so dev phases do not run past
`max_hours` because of them.

### 2026-12-15 — Node account locks carry the process incarnation, not only the pid (VM-2034)

In the node and master+node containers the agent gets the same pid on every restart (tini → entrypoint →
`exec node`). A lock left by a crashed agent therefore looked like the new process's own live lock, and it blocked
sessions or device logins until someone deleted the file. Each lock now also records a random incarnation of the
writing process. A lock with this process's pid and another incarnation is stale. A lock with another pid is still
judged by `kill(pid, 0)`. A session lease whose holder is a run kept for re-adoption (its run state has
`adopt.leaseKey`) stays live until the re-adopting process takes it as its own. Locks of older node versions carry no
incarnation and are stale when they have this process's pid. A boot id plus process start time was not used: it has
no advantage for this process's own pid, and in tests several instances stand for one process.

### 2026-12-15 — The git proxy reads the upstream's report-status before it audits a push ok (VM-1996)

The proxy audited a push `ok` whenever the upstream answered HTTP 200 (https) or receive-pack exited 0 (SSH). It did
so even when receive-pack's report-status refused the ref (`ng`: a declining pre-receive hook, push protection, a
ruleset, a stale old value). `recordProxyPush` then moved the run's pushed tip to a sha the remote lacks, and
`run.agent_push` said "agent push ok", which fired `run_pushed` follow-ups. The proxy now captures the answer (up to
4 MiB, inflated, side-band demuxed) and parses report-status. A `ng` ref, a failed unpack or a band-3 fatal error is
audited `refused` with git's reason. An answer it cannot read (no report, over the cap) keeps the old HTTP or exit
code verdict. The answer still streams to git unchanged.

### 2026-12-15 — Idempotency-Key on every write, not only POST (VM-2004)

The CLI retries a call after a network failure or a 502–504, but only POSTs carried an `Idempotency-Key` and only
POSTs were deduplicated. If the master had applied a PATCH whose answer was then lost, the retry applied it again:
`--append-description` appended twice, and an `--if-version` write reported a version conflict against its own
write. Clients now send the key on PATCH, PUT and DELETE too, and the master stores and replays their first
successful answer the same way (24 h per credential). We kept the retries instead of dropping them for non-POST
calls: the command then succeeds instead of failing after a write that was applied.

### 2026-12-15 — An old research/design model in a layer without rules goes to the model table row (VM-2027)

VM-1840 moved a layer's `modes.research|design` model and effort into a model rule. In a layer without rules of its
own it wrote that rule followed by the built-in rules. Arrays replace in the merge, so a project layer stopped
inheriting the owner's global `model_policy.rules`. Such a layer now gets the VM-1957 model table row
(`models.<kind>.<provider>`; the provider picks the column and is dropped, as VM-1906 decided for every mode) and
keeps inheriting the rules. A layer that already has rules still gets the rule first in its own list. A layer an
earlier sweep rewrote, whose list is exactly the moved rules followed by the built-in rules, is repaired the same way.
A list the owner changed since then is left alone. This applies to the global layer too: there the result is the same
as before (no list means the built-in rules), except that a provider-only research/design setting is dropped with a
note, as `modes.dev.provider` already was.

### 2026-12-15 — Imports read older archives as their current form (VM-2028)

Project and settings imports merged and diffed an archive's raw config. A pre-VM-1735 settings archive lost its run
instructions without a trace: `patchGlobal` dropped `prompt_builder.extra` and the import reported it as applied.
Importing a pre-VM-1784 project archive into a project kept the project's `workflow.*` over the archive's
`parallel.*`, although the dry run listed the archived keys. Both imports now first move the instructions into rules
prompts (`splitRuleExtras`, as template apply does) and then run `migrateConfigLayer`. This happens before the merge
and the dry-run diff, and the import notes name each conversion. The archive's own rules prompts win over converted
instructions of the same name.

### 2026-12-15 — A resumed kept session keeps its dev phase start and its test pass (VM-2040)

A session kept on a usage limit and resumed (VM-1677) gets a new `started_at` per segment and another `run.started`.
The direct-mode dev phase restarted its `cycle.max_hours` clock at the resume, and a resumed test session ended its
own pass and opened another. The node's first start is now recorded as `stamps.first_started_at`, and
`devPhaseStart` measures the phase from it. `cycleRunEvent` ignores the `run.started` of a resume, which it detects
as `first_started_at` ≠ `started_at`. `started_at` itself stays the start of the current segment: the deadline and the
node timer count from it (VM-1805).

### 2026-12-15 — A lane paused by several conflicts waits for all of them (VM-2042)

SPEC §17.35 paused a lane until the merge task of its conflict landed, but said nothing about a second, unrelated
conflict involving the same lane, and the code moved the pause to the newest merge task. When that one landed first,
the lane resumed while its own conflict was still open. `lane.paused.task_ids` now lists every merge task the lane
waits for, with `task_id` as the first one. A landed or finished merge task leaves the list, and the lane resumes when
the list is empty. Only a merge run's own re-conflict replaces the tasks it worked on, as before.

### 2026-12-15 — Pipeline runs outlive their pipeline (VM-2100)

`pipeline_runs.pipeline_id` referenced `pipelines.id` with `ON DELETE CASCADE`, so deleting a pipeline deleted every
run and its step logs, although the delete dialog and API.md promised that the history stays. The runs are the deploy
record (who deployed what, logs, rollback points), so they now stay: migration 0148 rebuilds `pipeline_runs` without
that foreign key (the project's still removes them with the project). Deleting a pipeline first cancels its waiting
and running runs, so nothing runs for a pipeline that no longer exists. The run page shows such a run as read-only
with the pipeline marked deleted. The VM-1582 data migration that removes the system self-update pipeline now
removes its runs explicitly.

### 2026-12-15 — A signed-out browser session notices at once (VM-2089)

VM-2011 closed a revoked session's event socket only at its next matching event or ping (up to 30 s), and the web
client took that close for a network drop: it reconnected with back-off forever while every card read
"Authentication required.". Now a session sign-out (one revoked, the others signed out, a password change, a logout)
makes the master recheck its open event sockets at once, so the signed-out ones close with 4401 right away. The web
client asks `/auth/me` again on every socket close and every 401 answer; a session that ended while the app is open
gets a "You were signed out" sign-in over the still mounted page (drafts and the route kept), and the sign-in
refetches everything and reconnects. Sign out on the device itself still shows the plain sign-in card.
- **2026-12-15 — `vibem test-machine cp` destinations follow `cp` (VM-2105).** A destination ending in `/` or naming an existing directory gets the file under its source name; any other destination is the file's own path (parent must exist), in both directions. Before, a machine destination was always treated as `dirname` + the source name. The machine side is probed with an empty archive (Docker extracts nothing; it fails unless the path is a directory), so no node protocol change; the master now answers a copy into a missing path with 404 `path_not_found` and into a non-directory with 409 `not_a_directory` instead of a 500.

### 2026-12-15 — Attachments up to 100 MB per file, streamed (VM-2106)

Owner request: chat and task attachments up to 100 MB per file and 200 MB per message. The 24 MB cap came from
sending files as base64 inside one JSON body. Large files are now uploaded first (`POST /uploads`, raw body streamed to
the master's data dir, kept 6 h for their uploader) and named by `upload_id`; the master validates and redacts them in
chunks on disk, stores them as artifacts from a file stream, and files over 1 MiB reach the node by reference: the
node streams them from the artifact store over node protocol 49 into the workspace. Caps: `file_max_mb` ≤ 100 (the
artifact store's largest object), `total_max_mb` ≤ 1024, `image_max_mb` ≤ 24 (images still travel inline as provider
image input). A protocol-48 node is refused a large message attachment (409) and gets no large task files.

### 2026-12-17 — Parallel chats with the global controller (VM-2116, VM-2120)

Owner decision 2026-12-17: up to 5 chats with the global controller at once, each its own provider session; memory,
inbox and the workspace repo shared; unaddressed events to one main chat; a chat's own requests, follow-ups and answers
back to it. The master keeps one controller per project and adds a chat key to the global controller's controller runs
(`runs.chat_id`, null = the main chat, so every existing run and every project controller stays as it was) and a
`controller_chats` table for the other chats (the main chat has no row and cannot be closed). Each chat keeps its own
run branch per session, merged when the session ends as before, so two chats never commit onto one branch. Held
messages (VM-645) carry the chat too. Hosting all chats in one worker container is a node runtime change of its own
(VM-2121, chats as sessions exec'd into one holder container); until it lands each chat session is its own container.

### 2026-12-17 — One holder container for the global controller's chats (VM-2121)

The node hosts the global controller's chat sessions as `docker exec` sessions in one holder container per share key
(`run.start.share_key`, optional, no protocol bump: an older node ignores it and starts a container per session). A
session whose mounts or devices differ from the live holder's falls back to its own container instead of restarting
the holder under live chats. The holder is not adopted after a node restart: interactive sessions were never adopted,
and the chats resume their provider sessions on the next message. SPEC §10 (Chats) lists what does not reach a shared session
yet (run control, monitor stats, terminals, tunnels).

### 2026-12-17 — Making another chat the main one swaps sessions, not the routing (VM-2117)

The owner may make any open chat the main one (then close the former main chat). The master keeps "null chat = main
chat" for routing and swaps the two chats' sessions instead (`runs.chat_id` and held messages, one transaction): every
delivery path stays as it was and the id `main` always names the main chat; the history follows the title. A refresh
summary belongs to the chat of the session it summarises (looked up by its `run:<id>` tag), so a swapped chat still
starts from its own summary. The main chat's title lives in a `controller_chats` row with `main` set, which never counts
against the limit and is never closed. Unread markers are kept per browser (localStorage), not on the master: one owner,
and the list's `last_activity_at` is all the master has to give.

### 2026-12-18 — The review-queue limit is back, for both workflow modes (VM-2126)

Owner request 2026-12-17: when 15 tasks wait in review, dev runs get no more tasks and test runs start. The VM-88 gate
(gone with the cycle size, VM-1786) returns as `workflow.max_review_tasks` (default 15, 0 = off) in the same module as
the direct-mode `cycle_full` gate (`tasks/review-gate.ts` `devGate`, checked first) with its old error code
`review_queue_full {review, limit}`: one mechanism for the task API, the dispatch start of a queued run's first task,
the scheduler's dev starts and the prompt. The old keys `alternation.test_review_threshold` and `cycle.size` migrate to
it (a stored `alternation.review_gate: false` is only named in the notice, not turned into 0: the threshold was the
owner's last number). The queue is counted as the cycle counts it: tasks behind an owner's merge hold or waiting for
dev work do not count, so the pause cannot wait on work that only dev or the owner moves. In direct mode a full queue
closes the dev phase like `cycle.max_hours` (running dev runs finish their task and end, then the test phase); it does
not stop them mid-task. Parallel mode already starts test runs beside dev as soon as a task waits in review; the limit
only stops new dev work there.

### 2026-12-18 — macOS container install lives in ~/Library/VibeMachine (VM-2165)

Owner request 2026-12-18: install.sh supports macOS, containers by default (Docker Desktop, OrbStack or Colima, never
installed by the script). The install directory is `~/Library/VibeMachine` (a node `~/Library/VibeMachine-node`), not
`/usr/local/vibemachine` or `~/Library/Application Support/VibeMachine`: it needs no root, it is inside the home
directory that all three runtimes share with their Linux VM by default (`/usr/local` is not shared by Docker Desktop or
Colima), and it has no space in its path, which the node data dir needs because it is bind-mounted at the identical
path into the master and the run containers. A `--dir` with spaces is refused on macOS. Nothing in the node changes for
the capacity: it reads `os.totalmem()`/`os.cpus()` inside its container, which on a Mac are already the Docker VM's.

### 2026-12-18 — The macOS host runtime maps paths and lists what it cannot enforce (VM-2167)

Owner request 2026-12-18 (VM-2166): runs directly on macOS behind `--native`, for Xcode/iOS builds. macOS has no
systemd, cgroups, mount or network namespaces, so the Linux host runtime's model (a transient unit with binds at the
container paths) cannot be copied. The macOS runtime runs a session as a process group in a per-run directory as the
run user and maps the container paths (`/vibem/tools`, `/home/vibem`, …) to host paths in argv, env and the working
directory, the way the test process runtime already did; mounts in the home become symlinks. Limits and isolation that
cannot be had are not emulated with half-measures (per-user `RLIMIT_NPROC`, polling RSS) but listed per run
(`Run.stamps.isolation_gaps`, the run log) and per node (`system.host.isolation_gaps`), as the owner asked: "reported,
not silently skipped". `sandbox-exec` is used only for `network: none` (the node's own commit jobs): applied to agent
sessions it would break Xcode and SwiftPM, which apply sandboxes of their own and cannot nest. Tasks target a Mac with
the placement labels `os` and `xcode` derived from the node's system facts instead of a new node field (no migration;
owner labels still win).

### 2026-12-19 — macOS native install: launchd agents or daemons, darwin bundles built from source (VM-2168)

Owner decision 2026-12-18 (VM-2166): `--native` on macOS runs VibeMachine directly on the Mac. There is no macOS image
to cut a bundle from, so the darwin bundles are built from source on GitHub's macOS runners (arm64 and Intel) with the
official darwin Node.js of the build's version (the native modules' ABI) and pinned gitleaks, and installed for real
on the same runners before they are uploaded. Without root the services are LaunchAgents of the user (Docker
Desktop's and OrbStack's sockets belong to that user, so container runs need this form); with sudo they are
LaunchDaemons running as a hidden `vibemachine` user. The master keeps serving Linux bundles only (no API change): a
Mac updates through `install.sh --update --native`, which downloads the darwin bundle and hands it to
`vibem self-update --to`. Until the darwin jobs have proven themselves the nightly pre-release waits for them but does
not require them; a missing darwin bundle is a warning on the run.

### 2026-12-19 — A cancelled dependency no longer holds a review task's test; green CI ends a worked-on CI task done (VM-2175)

VM-2168 waited 22 h in review because its dependency VM-2173 (an auto-filed CI bug) was cancelled: the provider sync
cancelled it when the darwin check went green while it waited for its owner check, and a cancelled dependency never
counted as met. Now (a) test selection (`next`, a test run's queue, the cycle and mode choice through them) counts a
cancelled dependency as met — the dependant's work is merged and a cancelled task never moves again — except a
cancelled merge task (its branch did not merge); dev and merge work keep waiting and say so; (b) a passing check ends
its CI task `done` when it is in review, waits for an owner check, or a run ever started it, and cancels it only when
nobody worked on it; (c) the mode choice keeps the test blockers in its reason and lists the skipped review tasks with
their reasons (`inputs.review_skipped`, `vibem run mode`, project header, task drawer).

### 2026-12-21 — Repo test-access gets its own capability `repos.test_access` (VM-2179)

`POST /projects/:id/repos/:repo/test-access` (VM-2176) was governed by `repos.known_hosts`, whose other routes
(`/known-hosts`, `/git/test`) name no project. The `allow_all` preset gives a project controller only capabilities whose
owner-only routes all name a project object, so it never got `repos.known_hosts` and the route stayed closed to it,
unlike every other owner-only project route. The route now has its own owner-only capability `repos.test_access`
(as `inbox.acknowledge_many`, VM-1928): `allow_all` opens it to the project's own controller; an owner who allowed
`repos.known_hosts` explicitly allows `repos.test_access` too to keep the test open.

### 2026-12-21 — Basic settings are about ten controls, each linking to its full section (VM-1758)

Owner plan of 2026-12-13: Settings › General's Basic view shows the work cycle, the model table, the limit policy, the
daily budget, the run access ladder, the verification and guard levels, the timezone with quiet hours and the
notification table — nothing else. The work cycle's numbers, the longest dev phase, network per mode, the cluster
knobs, work windows, the digest time and `ui.send_with` lost their `basic` mark; the ladder's step keys and
`notifications.routes.*` gained it, so docs/CONFIG.md's Basic marks are what the page shows. Groups without a Basic
control are left out of Basic (no per-group "advanced settings" rows); each Basic card links to its group in the
Advanced view (`?advanced=1&group=<id>`). The cadence presets and the account priority card show in Advanced only. The
notification table is a card of the Notifications group on both settings pages and the one editor of its keys there.

### 2026-12-21 — Host runs and live input survive a node agent restart (VM-1673)

Follow-up of VM-1661. A session's stdin now comes from a relay inside the session (a `sh` loop that copies a named
pipe in a dir shared with the node into the command), not from a pipe of the node process. A plain pipe cannot work:
when its writer goes the reader sees EOF, which ends the CLI. Docker's `StdinOnce=false` keeps stdin open across
attaches, but then there is no way at all to send the EOF that ends a session. The relay opens the pipe again when the
writer goes, and only an end marker file, written by the node before it closes its end on purpose, ends the loop.
The node opens the pipe non-blocking and retries while nobody reads (`ENXIO`), so neither side waits on the other.
Host runs write their output to files (`StandardOutput=append:`) instead of `systemd-run --pipe`, so the unit no
longer dies with the node's pipes; a re-adopting node reads on from saved byte offsets. The cost is that a stalled
reader no longer holds the command (VM-1972): output waits on disk instead of in memory, and the files go with the
unit. The relay needs the pipe on the same kernel, so it is on for Docker on Linux only (`VIBEM_STDIN_RELAY=0` turns
it off) and never in a shared session container. Browser sessions still live in the node process and are drained.

### 2026-12-21 — A push the remote refuses fails the run and holds the project like a setup failure (VM-2182)

From research VM-2178 (case R2): with a read-only repo credential every dev run did its work, its post-run push got a
403, the run still ended `succeeded`, the task went back to `ready` and the scheduler started the next run about every
5 s. The master now reads the node's `git_errors`: a push the remote refuses for auth/permission ends the run `failed`
with the remote's message, and it counts as a setup failure, so the second one in a row holds the project with one
inbox item naming the repo and the fix. The task's assumption said its task should go to `review` with a "push
blocked" note. It goes back to `ready` instead, without an attempt counted, with the reason at the top of its handoff:
in `review` a test run would verify work that never reached the remote, and the hold already stops the loop. The
detection is on the master (older nodes report the same error text) and limited to `git push failed` entries, so the
node's own refusals (VM-675), non-fast-forward pushes and network errors are not holds.

### 2026-12-21 — Subscription logins are proven by free usage endpoints, never by a model call or a token refresh (VM-2208)

From research VM-2178 (case A1) and VM-2189: a Claude setup token or a Claude/Codex node login that expired or was
revoked showed only when the first run using it failed. The limits refresh (task 541) could prove it, but it is a model
call that spends limits, so it cannot run on a schedule. The login check uses the endpoints the CLIs' own `/usage` and
`/status` read instead: Claude's OAuth usage endpoint and ChatGPT's `wham/usage`. They take the login's access token,
spend nothing, and answer 401 for a revoked token. Neither is a documented public API, so only an unambiguous 401 marks
a login invalid; every other answer (scope 403, 429, 5xx, a changed shape, no network) is `unchecked` and changes
nothing. A setup token has only the inference scope, so the usage endpoint is expected to answer a valid one with a
scope 403, which counts as accepted. The node never refreshes a token for the check: Claude and Codex rotate refresh
tokens, and a refresh whose write is lost burns the login (task 209). An idle login whose access token has expired
therefore stays `unchecked` until its next session. The node capability is a `hello.capabilities` flag
(`account_auth_check`) rather than a protocol bump, as for `smoke_run`: older nodes never get the message.

### 2026-12-21 — The pipeline dry-run logs in to its targets (VM-2192)

From research VM-2178 (case P1): an SSH step with a wrong password passed the dry-run, which only compared the host
key, and failed the real run with "Permission denied". The dry-run (§17.45.5) said "nothing is sent"; it now logs in
to each ssh, docker, kubernetes and portainer target with the step's credentials and does nothing else there (`true`,
the engine's version, a SelfSubjectAccessReview, the environment list). The logins go from the master, while the steps
run from nodes (docker, kubernetes, portainer) or via a node: a target the master cannot reach is a `warn`, never an
`error`, so a cluster only a node can reach does not fail the dry-run. Secrets are read under the run's rules (exists,
allowed for the pipeline's project); external refs are not read by a dry-run (`warn`). For kubernetes manifests the
check is "may create Deployments" as a `warn` when denied (the manifests may hold no Deployment); Helm's "may create
Secrets" is an `error`, since Helm cannot store a release without it. Error messages never quote a credential (a
broken kubeconfig names the line only).

### 2026-12-21 — Missing role scopes degrade integration health (VM-2187)
VM-1341 kept health `ok` when a Test found only missing scopes ("the integration answers, it just cannot do
everything"). Research VM-2178 showed the cost: a Gitea token that cannot push and an ntfy token that may not publish
stayed green until runs failed at the push or alerts never arrived. Now the scopes a kind's role needs
(`ROLE_CAPABILITIES`, shared with the setup dialogs' Test connection, VM-2186) make health `degraded` with one inbox item
`integration-scope:<id>`; other missing scopes stay informational. Only capabilities that fail for a **named scope**
count, so setups that are merely not finished (web push without a device, an anonymous registry) do not raise items.

### 2026-12-21 — A registry's Test pulls the way nodes pull and pushes for real (VM-2191)

Research VM-2178 (case Reg1): a registry:2 with htpasswd added without a pull token passed its Test and stayed green,
because the Test pulled with the write login while nodes and deploys pull with the pull token or anonymously. The `oci`
adapter now checks `registry.pull` with what nodes use; a refusal is the gap `pull token` (worded "nodes will not be able
to pull: add a pull token" in the dialog, the card's health and the `integration-scope:<id>` item). Push is no longer
assumed from a working login: the Test opens a blob upload and cancels it at once (no blob or manifest is written); when
the registry answers something else the capability reads `not checked: …` and fails no role, so a registry that cannot
be probed this way still saves without "anyway".

### 2026-12-21 — Webhook silence counts only after a push VibeMachine made (VM-2195)

Research VM-2178 (case W1): in "Webhooks" mode the master never polls, so a git server that cannot reach it (or signs
with another secret) loses every event without a word. The task asked for a health item on "a long silence", but a quiet
repo sends nothing either, so silence alone would raise false alarms on every idle project. The item
`integration-webhook:<id>` opens only when a merge VibeMachine itself pushed to a provider repo of the integration
(`run.merged`, `task.merged`) brought no authenticated delivery within an hour; the next delivery or another mode
resolves it. Installing webhooks sends a harmless test delivery (Gitea's before = after push, GitHub's `ping`) and can
wait for it, so the owner learns at install time whether the server reaches the master. GitLab gets no test delivery:
its hook test re-sends a real push, which could start push pipelines. Install times, deliveries and refused signatures
live in memory like the rest of the poll state.

### 2026-12-22 — Claude Opus 5.6 and Sonnet 5.6 are the platform defaults (VM-2217)

Owner request: Anthropic released Claude Opus 5.6 and Sonnet 5.6 on 2026-12-21 (same prices as 5.5: $4/$20 and $2/$10
per MTok, cache reads 5 % of input, 1M context, effort `low`…`max`, default `medium`). Both join `MODEL_CATALOG` and the
price table; the `opus` and `sonnet` aliases name them, and retired models now point to them. The built-in model table
uses Opus 5.6 for dev, controller, chat, research and design and Sonnet 5.6 for test and merge; the size S rule sets
Sonnet 5.6. Opus 5.5 and Sonnet 5.5 stay in the catalog and stay selectable; explicit pins in stored config are not
rewritten (a stored copy of the old built-in rules still counts as the built-ins). The maintained catalog stays the
base for subscription logins, which cannot read the provider's Models API (next entry, VM-2218).

### 2026-12-22 — New Claude models come from the Models API, the maintained catalog stays the base (VM-2218)

Every Claude release needed a code change before the pickers offered it. With an Anthropic API-key account the master now
reads `GET /v1/models` once a day and the pickers add what is new, marked "from the provider". The maintained catalog is
not replaced: subscription logins have no API key, and the API gives no hints, aliases or prices. The API also lists older
models it still serves, which the catalog leaves out on purpose, so only models released after the newest maintained one of
their family are added. Defaults and aliases never move to a provider model by themselves, and it has no cost estimate
until `pricing.ts` knows its price.

### 2026-12-22 — A failed release is finished by dispatch, with develop's publish scripts (VM-2219)

v0.5.3 was tagged but not published: right after the push GHCR still answered `latest` with v0.5.2's digest, the retag
took that for a failure, and the native bundles and the GitHub Release were skipped. The retag now reads a tag back up
to 6 times, 5 s apart. A release tag never moves, so a tag's own scripts can never be fixed: `release.yml` therefore
takes `github-release.sh` from the ref it runs on (develop when started by hand), and that script accepts an Images run
started by hand on the tag as well as the one of the push. Release files and notes still come from the tag.

### 2026-12-22 — A session that was mid-turn at a node restart is kept, not salvaged (VM-2220)

After the update to 0.5.3 a controller failed to resume with "bind source path does not exist: …/meta". The session
layout had not changed. The node treated the interrupted session as a lost run and salvaged it, which ends with
removing its dir, while the master kept it `idle` and resumed it 3 s later: the dir went away under the starting
container. Without a quick resume the dir, and with it the conversation of sessions without a node login, was lost
silently. The salvage now asks the master before it touches anything and keeps the session when the run is idle or
resuming, and a start of the same run takes over from its salvage. This replaces the last sentence of the VM-288 entry
(a run that died during a resumed turn is salvaged) for interactive sessions. The node reads "is idle" from the
master's refusal text, so it works with masters of either version; a test on the master pins that text.

### 2026-12-22 — Transcript entries refetch no lists; proxy transfers move 2 MiB per loop turn (VM-2234)

Runs sat in `starting` for 10-15 minutes. The web app mapped every `run.*` event, also each transcript entry and log
line, to the run lists, the whole board and the activity feed, 150 ms after it came: a few open tabs sent about 18
requests per second. The git proxy moved a pack 64 KiB at a time, about 9 event-loop turns per MiB, so on that busy loop a
114 MiB clone took over 10 minutes. Now `run.event` and `run.log` refetch nothing, other events refetch a query once per
burst with a rest that grows with its load time, and the proxy's buffers are 2 MiB. Chosen over patching the cached board
from event payloads: they do not carry the task, and one reload per burst is cheap enough. The cost: during a burst a
view may be a few seconds behind (at most 30 s plus a load for a very slow list).

### 2026-12-22 — `node exec` limits the memory a command uses, not its address space (VM-2235)

`--memory` was `ulimit -v`. V8 and Go reserve far more address space than they use, so `node` and `docker` crashed at
startup under the default 512 MB, and even at 4096 MB `fetch` in Node.js failed (WebAssembly reserves gigabytes). The
node often runs in a container without systemd or a writable cgroup, so a cgroup per command is not available. The node
now watches the real memory of the command's processes and kills them past the limit, with an error that names
`--memory`. `ulimit -d`, 1 GB above the limit, bounds what one process can take between two looks: it counts only
private writable memory, not reservations. Accepted: a command can be over its limit for about 100 ms. This replaces the
`ulimit -v` part of the VM-347 entry. In `sudo` mode the node now signals root's processes through `sudo`, since it may
not signal them itself.

### 2026-12-22 — A lost run's session dir stays until its uncommitted work is committed (VM-2256)

The salvage of a lost run removed the session dir also when the WIP commit had failed, for example on an `index.lock`
of a git killed with the node. The dir was the only copy of that work, and with nothing pushed nobody heard of the error.
Now the dir stays and the next node start tries again, like after a failed push, and the owner gets an inbox item. The
salvage also removes stale git locks before it commits, or each retry would fail the same way; that is safe because no
container of the run is left. Commits the run made are pushed at once rather than held back until the rest is saved. The
7-day window of VM-155 still ends the retries. `run.salvaged.kept` is an additive field: an older master ignores it, and
a report without pushed commits.

### 2026-12-22 — A terminal whose salvage fails stays open and is kept for 7 days (VM-2274)

The salvage of a workspace terminal had the same loss as that of a lost run (VM-2256), and also removed the checkout
after a failed push. It now keeps the checkout and tries again on the next node start. The failure is reported in a
new list, `terminal.list` `kept`, not in `ended`: an ended terminal is closed on the master, which would then refuse the
credentials of the next try, and an older master ignores the new field. A terminal has no end date the master could
measure from, so the node stops 7 days after the first failure, the same time a lost run gets.

### 2026-12-22 — Closing a terminal keeps its checkout too when the commit or push fails (VM-2300)

The normal end of a workspace terminal (close, shell exit, idle, node stop) lost work the same way. It now hands over to
the salvage of VM-2274. A node can run for weeks, so waiting for its next start is too long for work the owner just
closed: the node tries again after a minute, which also covers a container that died before the commit, and then every
hour. The close still succeeds for the owner; the inbox item says what is not saved yet.

### 2026-12-23 — Integrations act only on repos whose remote the owner set (VM-2270)

`provider_access` covers the project's own git provider. For another integration named by a role, `repos.remote_trusted`
records that the owner set the remote, and the integration's provider is asked whether it hosts it: one more request per
call. Existing repos are trusted where the activity log or the project's creator shows that the owner set the remote; the
others work again once the owner sets the same remote, with the command the refusal names.

### 2026-12-23 — The node reads session worktrees through its own git dir (VM-2255)

The file browser and the prompt context run git on a session worktree with a temporary git dir the node writes: its own
config, copies of HEAD, index and excludes, the session's refs and objects by path. Chosen over switching single
settings off per call, because the list of settings grows with git and the run can change its config at any time.
Consequences: changes inside a submodule do not mark it as modified in the file browser (a moved submodule commit
does), and the node user's own git config does not apply to these reads.

### 2026-12-23 — A request names one project (VM-2228)

The route guard checks every project a request names (path, `?project=`, body `project_id`/`project`), not one of them.
It does so for undeclared fields too, so a new route needs no list of its own. Query and body naming different projects
is a 400 for every caller, the owner included: permissions, the trash freeze and the audit follow one project, which
must be the one that changes. An object in the path still wins, as the handlers read it.

### 2026-12-23 — History reverts follow the rules of the entity's own route (VM-2230, VM-2345, VM-2346)

`HistoryService` checks each restored entity before it writes: the capability of the entity's edit or delete route, the
pipeline write rule and the trash. The capabilities are read from `ROUTE_CAPABILITIES`, so a remapped route also changes
its revert. A project's status is no longer restored, because pause, archive, trash and restore each have their own
rules. An undo skips what the caller may not change and applies the rest; a capability on `ask` asks the owner once for
the whole call. `POST /history/undo` has no route capability on purpose: an explicit allow of `tasks.history_revert`
would open it to project controllers, so the service only applies the deny. `POST /tasks/:id/revert` keeps
`tasks.revert_own` as its only capability.

### 2026-12-23 — Every owner WebSocket ends with its login (VM-2229)

The rule of VM-2011 and VM-2089 (a dead credential closes the socket with 4401, a session sign-out at once) now lives
in one helper, `LiveLogins`, and also covers the terminal, preview and browser sockets. They check before each frame and
every 30 s when idle. They send no pings of their own, so a busy client is not dropped for a late pong. The terminal's
shell stays open: the owner may have signed out only one of several devices, and sees and closes it in the Workbench. A
preview origin has its own cookie, so its link and session remember the login they came from and end with it.

### 2026-12-23 — The master logs an unhandled promise rejection and goes on (VM-2338)

Node's default ends the process, which in the master stops every page, transfer and pipeline step for one failed
request. The master logs it as an error instead. An uncaught exception still ends the process, because the code it
interrupted may have left its state half changed. The separate node process keeps its crash recorder: it restarts
without ending its runs.

### 2026-12-23 — Master messages for a sleeping session wait for its node (VM-2226)

VM-2018 held the master's one-time messages only when the controller session had ended. A session asleep on a node that
is away refused them with 409 `resume_blocked`, and they were lost, for example at every master start before the nodes
reconnect. They now go into the same queue, which is also tried when a node connects, one pass at a time so two nodes
connecting together cannot send a message twice. Chats have no such queue: a follow-up or progress outcome that did not
reach an open chat (`delivered_to` null) is sent again with the 30-second follow-up sweep. A master that stops between
sending and recording the delivery can send it to a chat twice, which is better than losing it.

### 2026-12-23 — The git proxy spools packs up to 512 MiB (VM-2236)

- A full clone of this repo is 120 MiB, over the 96 MiB of VM-1716, so a cut near its end was no longer retried. That
  limit dated from packs held in memory; since VM-1917 only 4 MiB per pack are, the rest is a temp file. New default:
  512 MiB per pack, at most 2 GiB of disk with `git.proxy_max_active` 4 (four clones of this repo: 480 MiB), and never
  more than an eighth of the free disk per pack: on a nearly full disk a big pack streams, as over the limit.
- The 60 s stay: the client sees nothing while a pack is spooled, and the node gives up a clone after 120 s without
  progress. 120 MiB need 2 MiB/s; a clone through the production proxy took 18.5 s in all.

### 2026-12-23 — A review task behind one that waits for the owner is no test work (VM-2243)

VM-2037 left review tasks out of the cycle gate and the drain only when a dependency or subtask was ready, blocked or in
the backlog. One behind a task at the owner's check (`waiting`) or approval (`verified`) still counted, though no test
run can take it: direct mode stood still, the review queue filled up and a pause after cycle never ended, all until the
owner answered. `waitsForDevWork` now asks the rules of the test selection (`dependencySatisfied`, `supersededMerge`,
`subtaskSettled` with `review.complete_parent_on`) instead of a list of its own. A design waiting for its review item
and a cancelled merge task nobody replaced count as waiting for the owner too. A blocker that is in progress or waits
for a test run still counts, as decided with VM-2037.

### 2026-12-23 — A task revert leaves out a link that would form a cycle (VM-2247)

An edit with such a link is refused (400). A revert restores many fields at once, so it leaves out only that link, as it
already does for links to deleted tasks, and says so in the event's summary. An undo of several tasks judges a link by
what the other tasks get back, so turning two links round and undoing it restores both.

### 2026-12-23 — A recurring pause point does not fire again after a master restart or an import (VM-2244)

Whether a recurring point's condition already held was known in memory only, so the first task event after a restart
paused the project again. The master now works it out for all recurring points when it starts, before it handles an
event, and for the points of an imported project, instead of storing it: the task and milestone states already say it
and no migration is needed. A condition that turned true while no master checked it (a crash right between the change
and its event) counts as already held.

### 2026-12-23 — Codex usage counts the difference between running totals (VM-2252)

`codex exec resume` ends with the token total of the whole thread, and the master added it as one more turn. It now
remembers per run what it counted of the thread (`usage.thread`) and adds the rest. This is done on the master, by
provider, so nodes of an older version are counted right too. A total lower than the counted part adds nothing: missing
one turn is a smaller error than counting a whole conversation again. A run from before this change has no remembered
total: its usage so far stands for it, so its next turn may add too little; from then on the total is
remembered. Recorded usage is not corrected afterwards.

### 2026-12-23 — The outcome of a replaced account credential does not touch the new one (VM-2249)

A session still running with the old vault credential marked the account invalid again after the owner had stored a fresh
one. The master now compares the credential the session got (its SHA-256, in memory) with the stored one, which also
covers `vibem secret set` and sessions that woke up with the new credential. After a master restart the run's start
against the new column `accounts.credential_at` decides. Spent credits and successes of the old credential are ignored
too. Usage limits still count whichever credential reports them: they belong to the provider account and reset by
themselves.

### 2026-12-23 — An import writes versions, not past the history (VM-2248)

A project import set config and definition of done with a raw update and stored the archived project's versions under the
id of the project it went into, so a later revert or undo restored empty settings or another project's. The imported
settings now go through the config service as one new version; a new project's number continues after the archived ones,
and an existing project takes none of the archived project's versions. Settings that do not validate refuse the whole
import with 400 instead of being stored (the settings page then answered 500) or dropped (the project would run without
its gates and limits). What the settings name and this master lacks still only shows in the result, as before. Global
skills and pipelines of a settings import get their first history entry.

### 2026-12-23 — Pull request comments are read by id, and only when they can be acted on (VM-2313)

The provider sync remembered the highest review and comment id it had read. A review has its id since its draft, and
Bitbucket's verdict ids are hashes, so a later review could count as read. Pull request links now keep every id read
(`seen.ids`); a link from before starts with the ids listed up to its marks, so a review missed before the update stays
missed. Issues keep the mark: their comments have growing ids. The author's rights and the pull request are read first.
If a lookup fails (not "no such user", which is an answer), the comments of that author wait for the next pass with an
error in the sync report; on a pull request merged or closed meanwhile they are noted as untrusted data, because no
later pass reads it. GitHub's rate limit on the collaborator lookup (403) counts as such a failure, not as "no
collaborator".

### 2026-12-23 — A run's session dir goes only when its work is pushed (VM-2283)

VM-155 kept the dir of a run that died with its node process, but the normal end of a run removed it whatever became of
the last push. It now stays when a push failed, when the node ended the run with an error, and when the master stops a
run it had given up; the salvage of VM-155 then pushes the work with fresh credentials. This replaces the assumption that
post-run git pushes the work of a returning node: its tokens are withdrawn by then. The node tries again after a minute
and then every hour, because it can run for weeks. The master hands credentials only for runs whose exit says
`work_kept`, not for every ended run, and issues them anew for each try, since an earlier answer may be empty or expired.
A rewritten branch goes to `<branch>-salvaged`: forcing it would drop commits, and the owner sees both. What a normal end
would not merge is not merged this way either, and work on untrusted input still waits for the owner. The protocol number
stays: the fields are optional, and with an older master the node removes the dir as before.

### 2026-12-23 — Links go with the repository a repo pointed at (VM-2312)

Pull request and issue links are found by number, and every repository counts from 1, so after a remote change old links
finished tasks through somebody else's pull request and closed foreign issues. A remote change now deletes the links in
the same transaction. Closing them is not enough: a repo holds each number once. Tasks that wait for a dropped pull
request go back to `ready`, like after one closed without a merge, because nobody follows it any more. The provider
decides whether it is the same repository: the new optional `GitProvider.resolveRepo` follows its redirect of a renamed
repo, within the API's origin only, since a token must not leave it. When the provider gives no such answer the links go:
an issue taken in twice is a smaller error than a wrong task finished. A transfer to another owner counts as another
repository, because a provider here has one owner. Links that an older version kept are recognised by the repository name
in their URL and dropped by the next sync pass.

### 2026-12-23 — A run says that it draws a design variant (VM-2302)

Since VM-1839 variant runs are dev runs, and nothing on them said otherwise: they filled the work slots, and the automatic
retries lost the variant's model and accounts. The start now stamps `stamps.design_variant {name, accounts}`. Stamped runs
are left out of the cluster cap, the project's active runs, the direct-mode phases and slice fairness; a node's
`capacity.max_runs` still counts them. Retries take the provider, model and effort from the killed run, not from the
config, which may have changed since. A run started by hand for a variant's task is stamped too, with no accounts of its
own. Runs from before the update have no stamp: they count as work until they end, but their retries and kept sessions
look the accounts up in the config.

### 2026-12-23 — Pipeline windows and `replace` apply when a run starts (VM-2263)

Both were decided when a run was created: a run that had to wait for approval or its window stopped a running deploy, and
a queued run started after the window closed. They now apply when a run gets its turn. A new run cancels older ones that
have not started at once, but one waiting for approval cancels only others waiting for approval: it may be declined, and
an approved deploy must not be lost to it. A queued run outside the window waits, or is skipped with `window_policy:
skip`; in a pipeline with `approval` it waits, like an approval given after the window closed. A run that stopped a
running one starts even if the window closes while the old one stops, and a run interrupted by a restart continues
outside the window: a half-done deploy is worse than a late one. A rerun of an old version follows the pipeline's
current rules.

### 2026-12-23 — Provisional usage becomes final at a new CLI process, not at a session line (VM-2329)

Claude Code prints its `system init` line at the start of every turn. The master took each for a new session and made the
provisional usage final, so what a background subagent spent between two turns counted again in the next result. The node
knows when it starts a process, so it marks the first `session` event of each one (`newProcess`), and only that settles
Claude's provisional usage; Codex starts a process per turn and settles as before. While a node is older than its master
nothing is marked: a killed turn's provisional usage is then replaced by the next result instead of kept. Figures recorded
before the update are not corrected.

### 2026-12-23 — Nodes refused for their protocol follow the master too (VM-2320)

The automatic update looked only at connected nodes in service, so a release that raised the protocol by two or more left
out exactly the nodes that need it. VM-448 (2026-12-02) sent an update to a refused node only when the owner started
one; the owner's later request that nodes update themselves (VM-1593, 2026-12-11) covers these nodes as well, so the
`follow_master` channel now starts the same `node.update` job for them. A cordon of the owner stays, and `latest` and
`stable` still need a connection: they update inside a window, over the live channel.

### 2026-12-23 — A Telegram chat message is followed to its own turn (VM-2339)

The Telegram channel took the next `result` of the controller's session as the end of the message's turn, which is wrong
when the message waits. It now follows the message by its `run.input` events, and the run service keeps the channel of a
message (`via`) wherever it waits: behind a turn, for the usage limit (stored) or while a fresh session starts for it.
Approvals stay held from its arrival to the end of that turn; the 30 minutes count from when it goes in. When messages go
in together, the reply is the text of their common turn.

### 2026-12-23 — Issue trackers look a repo up by project and by a name the owner set (VM-2272)

One Jira or Plane integration may serve several projects, and its `projects` setting named repos only by name. Entries
may now be `<project slug>/<repo name>`; a bare name stays valid for repos the owner named (`repos.name_trusted`). A
mark of its own, not `remote_trusted`: a provisioned remote is trusted whoever chose the repo's name, and a rename must
not take the remote's mark away. Existing names are trusted by the last add or rename in the activity log, without one
in projects the owner created. Repos of other projects that a bare entry names stop syncing with an error that gives
both ways out. An issue call without `repo` follows the project's own repos and asks when they lead to several tracker
projects.

### 2026-12-23 — A waiting `/compact` is an input of its own (VM-2352)

Claude Code reads everything after `/compact` as instructions for the summary, so joining the waiting messages (VM-1416)
lost the ones behind the command and turned the command behind a message into plain text. The queue now goes in as up to
three inputs, one per turn: the messages before the command, the command, the messages after it. When the messages move
to a fresh session, the command is dropped: there is nothing to compact.

### 2026-12-23 — What a controller's turn got is stored until the turn ends well (VM-2354)

Only messages sent through the controller route were remembered for a turn that fails on the usage limit, and only in
memory. The run service now records every message where it goes into a controller session, in the table
`controller_turn_inputs`. The activity log was not enough as a source: it does not know which turn ended well, and it
holds messages joined and without their inbox item. Messages still waiting behind a turn stay in memory, as before.

### 2026-12-23 — A run kept on a usage limit steps aside for the other provider (VM-2328)

Kept sessions (VM-1677) count as the project's active run (VM-2035), which switched off `limits.on_limit: fallback` and
the owner's answer to `ask` for the usual limited run. The kept run now stops counting while the policy allows the other
provider and only that one has a usable account. It is not ended: the node would delete what the session had not
committed, and the session is worth resuming after the reset. The price is that its own tasks wait, at most the 36 h of
VM-1677, and that it resumes only when the project has room again. A limit question whose reset has passed is resolved
and asked anew; nobody is asked while another account of the provider is free.

### 2026-12-23 — A silent node's runs are given up under the master's own cordons too (VM-2359)

VM-1278 left the master's own cordons (`protocol_mismatch`, node updates) out of the sweep so that the status does not
flap. That also kept the runs of such a node `running` until it was back. The status still stays `cordoned`, but the runs
are lost 10 minutes after the last heartbeat, as on any silent node. A refused node that updates itself (VM-2320) within
that time keeps its sessions; one that takes longer has them stopped when it is back.

### 2026-12-23 — The CLI's waits outlast a master that is away (VM-2381)

A poll without an answer (no connection, a gateway's 502–504) counts as "not yet" until the wait's own deadline, also the
first one: a wait is often started again during the restart that ended the last one. A wrong address therefore ends a
wait only at its timeout, but the note on stderr names the error at once. A 502 for which the master gives a
`details.reason` (an integration that failed) is an answer and ends the wait as before. Single calls keep their two
retries.

### 2026-12-23 — The native uninstaller removes by name, from the paths of install.conf (VM-2371)

It deleted the whole `--prefix`, `--data` and `--etc` directories, but only the default ones unless the options were
repeated. It now reads the install's `install.conf` and removes only what the installer and the services made there. An
`--uninstall` without `--purge` renames that file to `uninstalled.conf`: a later `--purge` finds the data, and `--update`
does not take the machine for an installed one. In `<data>`, the service user's home, only known entries (`.cache`,
`.config`, …) owned by a user the installer created go; anything else stays and is named. Settings that belong to
another install are refused.

### 2026-12-23 — A lock whose pid belongs to another process now is dead (VM-2383)

After a power cut a leftover lock often names a pid that another boot service got, and the master refused to start until
someone deleted the file. The master's lock has a heartbeat, so its silence decides, not the process: another boot id or
10 minutes without a beat, and no beat while the new master watches for 25 s. The watching keeps a machine that wakes
from sleep, or whose clock was just set, from losing its lock. The node's account locks have no heartbeat: they now
record the boot id and the process's start (Linux), which need no clock. This adds to VM-2034, which left them out
because they do not help with the process's own pid. On macOS, and for locks of older versions, the time of the lock is
compared with the start of the process or the boot.

### 2026-12-23 — install.sh --update restores the backup only after the switch (VM-2389)

Every failure of the new release's install.sh led to a restore, also a failed download, which threw away what the
running master had stored since the backup. The Docker update now runs that install.sh twice: first with `--no-start`
and `VIBEM_INSTALL_PREPARE=1`, which gets the files and images, then, after the backup, to start them. Whether the old
container still exists tells if the new version took its place; until then only `.env` and the compose files go back,
from local copies. The rollback uses the same copies instead of the old release's install.sh, which may be gone (pruned
nightlies). The installed version is the running container's image, not only `.env`.

### 2026-12-23 — A kept run waits while its project is put away or its node is drained (VM-2331)

A run kept on a usage limit resumed whatever had become of its project or node. Archive and done do not end it: both are
undone with one click, and ending it would drop what the session had not committed. It waits, and ends after its 36 h as
before. Deleting is refused like for a live run, so nothing in the trash can come back to life. The drain still does not
wait for kept runs (that could take 36 h); the node just does not take them back until it is uncordoned. The owner's
plain cordon keeps its meaning (VM-959): the node goes on with its own sessions. A message from the owner still wakes a
sleeping chat of an archived or done project; only the master's own wake-ups stop.

### 2026-12-23 — A registry row is read by its own provider's rules (VM-2393)

GHCR, Docker Hub and Harbor rows were read like a plain OCI registry (URL + `settings.namespace`) and could not be used.
Host, namespace and login now follow the provider of the row; only `oci` rows are still guessed from the host. The
`registry` role refuses a row that lacks one of them instead of failing at the first image. GHCR without `owner` and
without a login name is refused too: asking GitHub for the token's login at every use would make the setting depend on
the network. A GitHub App row is refused: GHCR takes no installation tokens, and its secret is the App's private key.

### 2026-12-23 — Backups of chosen parts have a retention of their own (VM-2384)

`backups.keep` and the schedule counted every backup alike, so a daily copy of one part replaced the full ones. A backup
now counts as a scheduled one only when it holds every part a scheduled one would take; the others are kept `keep` times
again, apart. So up to twice `keep` directories may lie there. A guard keeps the newest backup of a part that no other
kept one has: it covers a part that just appeared or a changed `backups.parts`, where older full backups count as
partial. Parts switched off (transcripts, registry) are not guarded, or their large old copies would never go.

### 2026-12-23 — The CI poll reads as far back as a run can have started (VM-2394)

GitHub lists workflow runs by creation, so a long nightly ends behind the younger runs and never was among the 30 the poll
read. It now reads all pages of the time window (at most 1000 runs, GitHub's own limit), only the workflow's own runs when
it is named by its file, and a pinned run by its id. To keep the calls few it records only runs something waits for and
asks for the failed jobs of those alone; before, other runs of the page were recorded too. Naming the file is the cheaper
form on a busy repo.

### 2026-12-23 — The node uploads a run's Git LFS files itself (VM-2410)

Refusing every new pointer would have been enough to lose nothing, but would have stopped all work on projects with LFS.
The node runs `git lfs push` from its staging repo instead of the repo's hooks, which the run could have changed. It
ignores the address in `.lfsconfig`, which the run can write too: another server means a refusal, not an upload there.
The image gets Debian's `git-lfs` without its system-wide filters; with them every checkout of the node would download
LFS files. On a native node git-lfs stays the owner's choice: without it only runs that add LFS files are refused.

### 2026-12-23 — A kept run takes its turn for a slot in the scheduler's pass (VM-2357)

A run kept on a usage limit asked once a minute for a free slot, which the scheduler had always filled seconds after a
run ended. The pass now resumes it itself, ordered like its project (priority, then least recently run) and before that
project's new runs. Reserving a slot for the minute check was the other way; it leaves slots empty and needs the same
order twice. A better project priority still goes first, so a kept run of a low-priority project may wait longer. The
minute check stays: it ends sessions after 36 h and resumes them while the scheduler is off.

### 2026-12-23 — A host setup script can be stopped and has a time limit (VM-2417)

A script that hung held its run, and every host run waiting for the same script, until the node restarted. A stop now
ends the wait. `host_setup` and the repo script run in a unit with the workspace and account of the run that started
them, so they end with that run and a waiting one starts them again; the root script uses nothing of the run and goes on
while anyone waits. The limit is the run's own `max_run_minutes`, at least 60 minutes, so that a mode with short runs
does not cut off a first install, and there is no new setting.

### 2026-12-23 — A tracker issue moves its task only when the issue itself moved (VM-2426)

The status sync compared the issue's mapped status with the task's. Those differ for good where no tracker status stands
for the task's (Jira's To Do is backlog and ready alike, blocked has none), so untouched issues pulled ready and blocked
tasks back. The link now keeps the issue's own last status (`remote_status`) and only a change of it counts. Links from
before the update have none: their first pass only notes it, so a move made in the tracker right around the update is
not taken over. An issue filed directly in a status mapped to ready still makes its trusted task ready, as before; for one
taken in by a card the owner's answer decides.

### 2026-12-23 — A transcript goes on after entries the master lost (VM-2430)

The master acknowledges a batch it cannot store (VM-630), and a power loss can take lines it had acknowledged. It still
waited for the first of them, so the run's transcript, usage and limits ended there. The node sends in order from the
first entry not acknowledged, so a gap in front of an entry never fills: it is now marked by one error entry and
accepted. Not acknowledging on a full disk would lose nothing, but the node sends a batch again only after a reconnect;
that needs a protocol change and is left out.

### 2026-12-23 — Commits a run made outside its run branch are kept (VM-2422)

An agent that starts a feature branch or ends on a detached HEAD lost its commits: the node reads only the run branch.
When HEAD continues the run branch the node takes it as the run branch, because that is the run's work under another
name. Other commits may be a dropped try, so they are not merged: the node pushes them to a branch beside the run branch
and names them in the run's git errors. Keeping the session dir for them instead would hold the test work of the run's
tasks for up to 7 days over a forgotten branch. Only commits made since the run was created count, so a pull request an
agent fetched to look at is neither taken over nor saved. Not covered: a detached HEAD in an extra `git worktree`.

### 2026-12-23 — Deploy keys and auto-created secrets survive a move to a new master (VM-2458)

A deploy key's name holds the project's id, which a project import changes. The secrets file now names the project, and
the import stores the key under the id the project has here; without the project it is left out, because a key under the
old id would never be used. `created_for` goes along too, but integrations and automations get new ids. Instead of
mapping them in the file, a pasted value also rotates an auto-created secret whose only user is the field's owner, who
then counts as the one it was created for. That needs no order between the secrets and the settings import. A secret
made by hand, or used elsewhere too, is still never overwritten.

### 2026-12-23 — Pipelines of a closed project start nothing (VM-2423)

Triggers and waiting runs looked only at the pipeline's own switch, so an archived or trashed project went on deploying.
A done project counts too, as for schedules (VM-2819). The status is checked where runs start and on the 30 s tick, not
by switching the pipelines off when the project closes: so a resumed project has them as the owner left them. A skipped
trigger is recorded as fired, else the last missed nightly deploy would run the moment the project is resumed. A running
deploy is not cut off, because half a deploy is worse than a finished one. A start by hand is refused as for agent runs.

### 2026-12-23 — The built-in registry keeps what a tag needs, nothing else (VM-2444)

Its garbage collection counted every manifest as in use, so the images below a deleted index and the former images of a
moving tag stayed on the master's disk for good. It now starts from the tags. The former image of a moved tag does not
count as "previous": the policy counts tagged versions, no list shows an untagged one, and a rollback by tag could not
reach it. An image that a deployment pins by digest therefore needs a tag of its own (one tag per build, as the image
recipe does). It keeps an hour after losing its tag, so that a pull can end. A repository with an upload in progress is
skipped until the next collection: a push longer than an hour has sent its other layers long before its manifest, and
nothing tells which of them belong to it. That may delay the freed space by a day.

### 2026-12-23 — The provisioning guard lists allowed forms, not refused ones (VM-2439)

The inspection allowlist named tools, but for several of them it only refused known changing options and verbs. Tools
accept shortened and bundled spellings, so every such list has gaps. For the tools whose options or verbs decide
(requests, `tar`, `sed`, the network tools, wrappers) the guard now lists the reading forms, and the same check decides
the `network` danger inside approved steps. Tools whose first operand is the verb take only listed options before it:
the value of an unknown one could be read as the verb. The cost: an unusual but harmless option (`systemctl --prop=Id
show x`, `xargs -I{} cat {}`) needs the owner's approval; the agent can rephrase it. The guard stays best effort: inline
interpreter code is still judged by patterns. Options that only exist at run time were not seen; VM-2900 closed that.

### 2026-12-23 — A kept session goes on with the repos it has (VM-2474)

A resume carries the project's repos of today. A repo added since the session's first start is not cloned into it: the
workspace belongs to the run by then, so the node would write where an agent may have put a symlink, and SPEC §6.1 says
that a kept session clones nothing. The agent hears that the repo is missing and how to read it; work on it needs a new
session. A repo whose folder changed in the project stays in its old folder, because its open work is there.

### 2026-12-23 — `check_ci` fails when GitHub does not show all checks (VM-2463)

A refused list of check runs read as "no checks", which counts as green, so a merge or release could go out on red CI.
Either list refused (check runs or commit statuses) now fails the step, also with `check: <name>`: a red status of that
name could be in the refused list. An App without `Commit statuses: Read` that passed so far has to be given it; the
error names it. The CI poll still takes the one list it can read, because it only files the failures it sees.

### 2026-12-23 — A pipeline rerun takes the commits of the old run, from any step (VM-2476)

The commits were kept in memory by run id, so a rerun of a failed deploy and a run resumed after a restart deployed the
branch as it was by then, with outputs built from older code. They are stored on the run now. A rerun from the first step
could take the new head without mixing anything, but SPEC §17.45.5 says "same commits", and a button that repeats a run
should not depend on the step it starts at. To run the new head, start the pipeline again.

### 2026-12-23 — A rerun of a CI run is another completion (VM-2469)

"Recorded once per host run" (VM-1421) meant one completion seen by the webhook and by the poll. GitHub keeps the run's
id when failed jobs are run again, so a nightly that turned green on the second attempt was dropped, and what waited for
its success did not start. Runs are now recorded once per attempt. Where an attempt is unknown (events of an older
master) the conclusion tells a rerun apart; the time does not, as GitHub changes `updated_at` for other reasons too. A
rerun also keeps the creation time GitHub filters by: the poll asks for runs up to 7 days older, but reads no more pages
for them. A rerun of an older run is seen by the webhook only.

### 2026-12-23 — A wake-up that never started the agent is no end (VM-2477)

The node treated every error of a run as its end and deleted the session's folder, also when a session asleep for days
was only being woken and Docker was restarting. It now reports such a session as still asleep, with `resume_failed`. The
outcome stays `idle` / `limited` + `session_kept`, so an older master keeps the session as well. The messages wait on
the master and wake the session again after 5 min, doubling to an hour. Trying at once, as after an ordinary idle, would
loop for as long as the cause lasts. The retries have no limit of their own: the session's 14 days and a kept run's 36 h
end them, so neither starts again on a failed wake-up. The waiting messages are in the master's memory like all held
ones: after a master restart the next message wakes the session.

### 2026-12-23 — A tracker issue counts as closed only when it is (VM-2425)

After reporting a finished task the sync recorded its issue as closed without looking. Where a Jira workflow has no step
to Done, the next pass took the open issue for reopened and brought the task back. The sync now reads the issue after the
report (one request per finished task) and keeps the link open when the issue is. It does not walk the workflow through
the steps between: each may notify people or need fields, so the task asks the owner to close the issue by hand.

### 2026-12-23 — The disk cleanup removes images of earlier releases, the previous one late (VM-2483)

The node knew VibeMachine's images by a tag starting with `vibemachine`; published ones start with `ghcr.io/…` or have
only a digest, so they counted as 0 MB and stayed for good. They are recognised by their title label now. Projects'
images inherit that label, so only an image whose every name is VibeMachine's own counts as a release. The previous
release is kept for going back, but not at any price: it goes after the caches and before workspaces, because an image
can be pulled again and unpushed work cannot. It uses the step `old_run_image`, so an older master understands the
result. A node's reported disk use rises by these images with the update; one over 90 % of its budget cleans up then.

### 2026-12-23 — A refused close is tried again without a second report (VM-2427)

The sync posted a finished task's report and closed its issue in one step, and recorded both only when both worked. A
host that refuses the close got the report again on every pass; with webhooks the comment itself asked for the next one.
The report is now recorded first. Which closes are still open is kept in memory, not in the database: after a master
restart the link looks like one whose issue somebody reopened, which the sync must not close, and the task's note
already asks for a close by hand. One issue's failure no longer ends the pass for the others; an unreachable host or a
rate limit still does, or each issue would wait for its own timeout.

### 2026-12-23 — A workspace terminal ends by a result, not by its absence (VM-2479)

The master took a terminal missing from the node's list for ended, but the node takes it off the list before it commits
and pushes; and the node told each end once, to whoever asked first. So a page reload, a run that ended, a slow push or a
restart left pushed branches unmerged. Now every end is a report with an id that the node repeats until the master
confirms it. The confirmation is an optional field of `terminal.list`, so the protocol version stays: an older node
ignores it, and an older master gets each report once as before. A terminal nobody reports keeps its git tokens for 15
minutes instead of none: revoking them early is what broke pushes, and a late report is merged from the audit trail
anyway. With an older node, a close that times out is still not reported.

### 2026-12-23 — The master's own questions are never repeats (VM-2487)

The stale rules (VM-934) look at titles and linked tasks. A runbook that asks first asks the same question every week, and
a pause point's question names tasks that are done by design, so both were closed after an hour with nobody told. The
repeat rule now skips what the master files itself (`system`, `schedule:`, `runbook:`) and controller requests. The rule
on closed tasks stays for the master's other items: one about a task is unneeded once the task is closed. Only the pause
question is exempt from it; answering it or resuming the project ends it.

### 2026-12-23 — The clean-up at node start does not depend on Docker (VM-2494)

One failed Docker call skipped all of it until the node's next start. Each runtime now has its own part, and only that
part waits. Docker is asked every 5 s for 10 min: Docker Desktop needs minutes after a login, and a machine without
Docker should not be asked for ever. Lost host runs do not wait, since their task may start again meanwhile. Their
uncommitted work still needs a container, so it is tried once more as soon as Docker answers. Where a runtime never
answers, leftover session dirs stay: one may belong to a session the node cannot see.

### 2026-12-23 — The git proxy serves Git LFS and refuses pointers without contents (VM-2888)

Serving LFS alone would not have been enough: a push with `--no-verify`, or from a clone without the git-lfs hook, brought
the pointer alone to the remote, and the node's check looks only at commits that are not there yet. So the proxy does
both. Transfer addresses are the proxy's own, because servers put credentials into theirs (Gitea repeats the caller's,
which here is the master's). It asks the server again for every transfer instead of remembering the answer: one more
small request, but no state, and the rights are checked each time. Transfers do not wait for a proxy slot, since git-lfs
drops a connection that is silent for 30 s. Projects whose `.lfsconfig` names another LFS server cannot push new
pointers from a run, as already decided for the node (VM-2410). The node uploads through the proxy with its own few
requests, not with git-lfs, which cannot be given the address behind the certificate's name.

### 2026-12-23 — A chat that ends with an error commits its files too (VM-2499)

Only sleep and a stop were covered; a Codex chat at its usage limit lost everything it had changed in that turn. Every
end the owner did not ask for now commits first. A kill still gives the work up. Work runs that end `failed` or
`limited` keep their rules: they are told to commit, and a run at a limit keeps its session.

### 2026-12-23 — An update plan does not wait for the session that asked for it (VM-2890)

With one node the controller always works on the machine it wants to update, so its own turn refused every plan. Only the
calling session is left out of the wait; another controller chat may be in the middle of something and still counts. The
stored call keeps the session's run id, because its token is replaced with every turn and the approval may come later.
Starting the plan only after the caller's turn was the alternative, but the CLI waits for the approval within that turn.
A step that restarts Docker therefore may end the caller's turn. That is accepted: the owner approved the commands and
the downtime, and the master, not the session, runs the plan and keeps its result.

### 2026-12-23 — `check_ci` reads every commit status on Gitea and Forgejo (VM-2892)

Gitea 1.22–1.25 and Forgejo 9–13 page the combined status of a commit (30 by default, at most 50), its `state` and
`total_count` cover only that page, and only the `x-total-count` header has the real count. All pages are read now, and
fewer statuses than that count fail the step after three tries, as on GitHub (VM-2463).

### 2026-12-23 — The provisioning guard refuses words that may become options (VM-2900)

Refusing every run-time word would have sent ordinary loops over disks or interfaces to the owner, so the guard follows
the variables a script sets itself: plain values pass, everything else (`read`, `$(…)`, the environment, `$1`) may be an
option. Tools that read whatever they get (`cat`, `grep`, `stat` …) are not affected. The cost: `sed -n 1p "$f"` with a
file name read from a pipe needs `--` before it, `sysctl` and `nft` take no variables, and `find "$HOME"` needs the path
spelled out.

### 2026-12-23 — Commits made in a terminal outside its branch are kept (VM-2891)

The rule of VM-2422 for runs also holds for workspace terminals: HEAD that continues the terminal branch is the terminal
branch and merges per `terminal.merge`; other commits go to a branch beside it, which the owner merges or deletes. They
are named among the pushed branches, not as errors, because an error keeps the checkout and tries again.

### 2026-12-23 — Native installs name the master's LAN address; loopback built-in remotes follow it (VM-2906)

`install.sh` of the native bundle writes `VIBEM_RUN_MASTER_URL` like the compose installer, also into older settings
files, because run containers cannot use the `127.0.0.1` fallback. Clone URLs are absolute (task 322), so existing repos
would stop matching the provider; the master moves them itself, but only its own repos on a loopback host and its own
port. A change from one LAN address to another is still the owner's to make: the old address may be another master's.
On a Mac without Docker nothing is written, as host runs work over loopback and laptops change networks.

### 2026-12-23 — An undo applies the previewed plan or nothing (VM-2543)

A preview answers a `plan` (the newest history record it saw and a hash of what it would do). A fixed end time alone
would not do: a revert goes back to the version before the range, so it would also drop a later edit of a previewed
entity by the same actor. Such an edit makes the undo fail as a whole instead of skipping the item, because the owner
confirmed a set of changes. Without `plan` (the CLI, older callers) the range is judged when it is applied, as before.

### 2026-12-23 — *Update anyway* waits for active runs: `reinstall` next to `force` (VM-2570)

`force` of `POST /nodes/:id/image-update` means two things: update when nothing differs, and do not wait for active runs.
The dialog therefore preselected it on an up-to-date node, and without it the master refused (409 `up_to_date`), so no
update of such a node could wait. `reinstall` is the first half alone; *Update anyway* sends it, and Force in the dialog
only means "do not wait" and is never preselected. The dialog counts the runs the restarted node re-adopts (VM-1661)
apart: they go on either way.

### 2026-12-23 — Usage of an account does not bump its version (VM-2571)
Every turn of a run raised the account's `version` through its usage counters, so on an account in use every owner edit
with `If-Match` was stale. Counters, provider limit windows, `checked_at` and `last_ok_at` are telemetry, stored like
node heartbeats (VM-729) without a bump. State changes (limited, invalid) still bump it: an owner who marks a login as
working should see the newest refusal first. The on/off switch sends no `If-Match`: it sets one absolute value.

### 2026-12-23 — A provisioning approval names its plan revision (VM-2639)

`POST /provisions/:id/approve` takes `plan_revision` and requires it from the owner, so a script or an older `vibem`
that approves without it gets 400 `revision_required` instead of a silent default. Filling in the current revision on
the server or in the CLI would approve a plan nobody named. A counter, not a hash: step progress changes the stored
plan but not what was approved. A run approving its own throwaway test machine proposes the plan itself and may leave it out.

### 2026-12-23 — Deploy targets are tested by the pipelines' own login; a test may end "not tested" (VM-2703)

Changes the VM-817 note of 2026-12-06: the Test of a provider without an adapter answered `ok: false`, which counted as a
failed health check, so a working target stood as failing for good. `docker`, `kubernetes` and `portainer` now have
adapters that reuse the pipeline dry-run's login, so a test and a dry-run cannot disagree. A third outcome,
`not_tested`, covers a provider without a test and a target the master cannot reach: steps connect from a node, so the
master's view proves nothing. The price: a target that goes down shows as "not checked", not as failing, also when the
master reached it before; an alert from the wrong place that no edit can clear was the worse error.

### 2026-12-23 — A node without Docker is a host runtime node, not a broken one (VM-2705)

Every node lists the docker runtime and `docker_ok: false` looked the same for "never installed" and "crashed". The master
now keeps when Docker last answered (`docker_last_ok_at`); a node that takes host runs and never had it is *host only*.
Offering the host runtime alone does not make it so: a normal root install offers both, and a Docker crash there must
stay an error. The master stamps it, so older nodes need no update. An owner who removes Docker from a node for good
says so with `runtime.allowed_runtimes: [host]`. A node whose Docker was already down when the master was updated reads
as host only until Docker answers once.

### 2026-12-23 — Tools on a Linux machine without Docker (VM-2711)

A Linux node with the host runtime whose Docker daemon is not there installs its tools natively into the common `tools/`,
with npm from the native bundle. No tool set of its own as on macOS: the builds and the session paths are the same, so
Docker can come later without a reinstall. System libraries of browsers are not installed by VibeMachine; the error names
the command. `install.sh --allow-root-runs` creates the run user `vibem`.

### 2026-12-23 — An invalid message does not cost a node its channel (VM-2919)

One Docker label of 1590 characters closed a node's channel (4400) after every reconnect, and nothing said why. The master
now keeps a greeted node connected, uses the parts of the message that pass the schema and drops the rest. Reports the
node sends only once (`run.exit`, `run.salvaged`) get defaults for unusable fields: a run that ends with a wrong reason is
better than one that never ends. Free text is cut to its limit; ids, branches and commits never are. The price is data
that can go missing quietly, hence the log line and the health item.

### 2026-12-23 — Document-only research closes at review without a test run (VM-2736)

Owner: bug hunts and audits need no test run. The check is by what the runs changed, not by the task type alone, and
what is not known counts as code. It is kept on the run, not read from the activity log, which is pruned. Any task may
opt in, also by a run: the opt-in cannot skip the test of a change outside the document paths.

### 2026-12-23 — The task drawer has one order at every width, the phone's (VM-2755)

Owner: the drawer and the task page use the order of the phone drawer (VM-1598 §3) everywhere: what is read first
(facts, description, acceptance, handoff, notes) stands above the fields, which fold together with runs, commits and
attachments. One action row stands under the title; the rarer moves are behind ⋯. Fields leave out default values. This
replaces the earlier desktop order (all status buttons, then the fields grid, then the description).

### 2026-12-23 — The project name stands only in the top bar (VM-2756)

Owner: the name with pencil and pin leaves the project header, which repeated it 50 px below the top bar. This replaces
the part of VM-2056 that kept it there as an h2; the top bar's h1 stays. The header is one row with one status line:
blocked, node unreachable, account limited, else what runs; the other lines open on a click and close with the section,
so every page starts with its full height. Slug, priority and repos are read in Settings › General.

### 2026-12-23 — In a workshop Send is the only main button (VM-2763)

Owner: one orange button in the Workshop, Send. Run now on runbook cards is a normal button everywhere, which replaces
"Run now (primary)" of DESIGN `RunbookCard`; New chat is a normal button too and puts the caret into the message box
instead of opening a second way to write the same message. This replaces the Options… button of VM-712: model, effort
and node are a chip in the box.

### 2026-12-24 — One add button per Integrations tab, one form for git (VM-2784)

The "+ Provider" dialog of the Git tab is gone: the integration form adds every git provider (a Gitea, GitHub or GitLab
still becomes a git provider record), with "Make it the default for new projects" and that record's name rules. The
pencil of a Git providers row keeps its own dialog. This replaces the two buttons that VM-1087 and VM-1250 kept on Git,
AI and MCP: AI and MCP ask for the kind in the first step.

### 2026-12-24 — Cordon acts at once and always shows its result (VM-2786)

Owner (2026-12-23): Cordon asks nothing, because one click on Uncordon undoes it; the result must be visible at once,
also on an unreachable node, whose status stays `unreachable` while the cordon is held (VM-557). The node page shows a
second pill `cordoned` and the button Uncordon then. Drain… asks first; Rename and Remove node… are in the ⋮ menu.

### 2026-12-24 — Force starts a waiting node update at once; a bootstrap line stays at one hour (VM-2830)

`POST /nodes/:id/image-update {force: true}` answered 409 `update_running` while an update waited for the node's runs, so
the only way on was to cancel it and start again. It now makes that same job stop waiting; at every other step the 409
stays. "Valid for" in Add node offers 1 hour, 1 day and 7 days for a join token. The bootstrap line keeps its limit of one
hour (SPEC §17.36), because it is fetched over plain HTTP and gives root on the machine: the longer ones are shown
disabled with the reason.

### 2026-12-24 — The owner sends and closes failure diagnoses (VM-2828)

The Failures fold of the Runs page needs two things the API lacked. `POST /diagnoses/:id/send` (owner only) sends a held
diagnosis to its controller, past the hourly limit and `notify`, because the owner asks for that one turn; the global
controller's own failure is still never sent to it. An outcome the owner records closes the open Inbox notice and makes
no new one: the owner does not need to read what they just wrote. A controller's outcome still reaches them as a notice.

### 2026-12-24 — A cancelled duplicate keeps its original; undo is previewed (VM-2826)

`duplicate_of` was read for runs only and stored nowhere, so nothing could link the two tasks. It is a field of the
cancelled task now, for whoever cancels it, and goes with the cancelled status. The caller's own undo got a read-only
preview (`GET /tasks/:id/revert`) instead of a diff computed in the browser: which fields come back is the master's rule.
The "no node can meet this" warning of the task form is computed in the browser from the node list, by the placement
rules moved to `packages/shared/src/node-fit.ts`; offline, full or busy nodes count as able, because that passes.

### 2026-12-24 — Follow-ups can be listed, and the form refuses an event that is over (VM-2827)

The board has to say what a waiting follow-up waits for, and nothing listed them: `GET /projects/:id/followups` joins the
name of the trigger, so the browser needs no lookup per card. A follow-up whose event already holds still fires at once
for the CLI and runs, which rely on it; the form sends `refuse_held` and gets a 409, because an owner who picks a merged
task by mistake wants a normal task. Follow-ups take the task's other fields from the owner and controllers only: the type
gate of research and design runs does not apply to follow-ups, so a run keeps to title and description.

### 2026-12-24 — "What runs may push" names remotes, not branches (VM-2831)

The task asked for "Allowed branches" and "Denied branches", but `push_allow` and `push_deny` hold names of git remotes,
and only `origin` has an effect. A branch typed there would look protected and change nothing, so the Edit repo dialog
says "Allowed remotes" and "Denied remotes" and refuses what cannot be a remote's name. Branches need no rule: a run
pushes only its own branch (owner decision 2026-12-06, VM-806), and the example branch shows that. The branch name of
runs is editable on the workspace repo only, because that pattern names the branch in every repo of the project.

### 2026-12-24 — A folder is imported by upload with the CLI's checks (VM-2833)

The checks and the commit of `vibem project import-folder` moved to `@vibem/shared/import-folder`; the master unpacks the
archive to its data dir and runs them there, because `.gitignore` is git's to read. A dry run therefore unpacks too, but
removes it with the request and creates nothing; the real import uploads the archive again instead of keeping it staged.
The zip and tar readers are our own: the master image has no `unzip`, and both tools write before the paths, links and
size can be checked. The limits are fixed values, not settings. A link to the outside refuses the archive (the CLI only
leaves links out), because in an upload it is either an attack or a file the owner would miss. The files go straight to
the seeded branch before it is protected, so a failed push undoes the project; the CLI needs its import branch only
because it pushes later.

### 2026-12-24 — Deleting unused secrets deletes the listed ones only (VM-2836)

`POST /secrets/cleanup` deleted whatever was unused at that moment, which can be more than the preview showed. It takes
`names` now, and Settings › Secrets sends the names of its question. The master still checks each one: a secret in use
again or made by hand stays. "Clean up now" asks nothing, because the same job runs every day with the same limits.

### 2026-12-24 — The CI card uses the integration operations and starts a log at its first error (VM-2838)

Settings › Repos & Git shows CI through the `ci.*` operations of the project's `repo_host`, with no route of its own: the
master already checks the rights and the repo there and audits each call. The last 2000 lines of a long log can miss the
failure, so `ci.logs` takes `first_error` and answers the lines around the first error instead. A failure a tool marks
(`##[error]`, `FAIL`, `error TS…`) goes before a line that only starts like an error, because passing tests print such
lines, and GitHub's "exit code" line comes last. The download holds the shown lines; the whole log is at the provider.
"Run workflow…" takes a file name with suggestions from the listed runs: no operation lists a repo's workflows.

### 2026-12-24 — Which settings a project may override follows what the code reads (VM-2840)

A key is marked `master` only when no code resolves it with a project's layer. The audit VM-2225 took more keys for
whole-master ones (`placement.memory_*`, `git.push_max_*`, `mirrors.*`, `terminal.merge`, `config_sync.*`,
`vibem_mcp.tools.<mode>`); they do work per project and keep their rows. The notification table and the approval flags do
not: the project page showed them, but notifications are sent by the global table only, so they left that page and a
project's `notify` role no longer writes a table nobody reads. Stored values are not migrated away: the owner removes
them from the note.

### 2026-12-24 — Settings › Permissions opens on what was changed (VM-2881)

Owner decision 2026-12-23 (VM-2224): the page opens on "Changed from default" when something differs, and an unchanged
cell is plain text until a click or Enter makes it a select. This replaces the matrix of about 800 selects of VM-901.
Ours: the diff is editable, else opening on it would cost a click more for every change; kept unsaved edits open the
matrix, because the diff shows saved values only; a project's value that equals the shipped default but not the global
value stays a select, because it is the owner's change; the view is chosen once, so a save never switches it.

### 2026-12-24 — All pull requests and issues are read at the provider, and a blocking rule is named with its certainty (VM-2839)

The "All" view reads the repo host through the `pr.*` and `issue.*` operations and stores nothing: the synced links stay
those of VibeMachine. `pr.comment` is an operation of its own, because on GitLab an issue and a merge request can have the
same number and `issue.comment` picks the issue. Checks are read by the head commit, not the branch name: a fork's `main`
is not ours. A task made of an entry waits in the backlog even when the owner makes it, so the text is approved by moving
it to ready. Rules that refuse every push (`update`, `pull_request`, `merge_queue`) without bypass actors "refuse" merges;
all others "may", because GitHub names bypass actors by id only and some rules depend on the commit. The rules are read
when a repo is opened, not for every row: each ruleset costs a call.

### 2026-12-24 — The native uninstall stops the host-runtime sessions (VM-2922)

`vibem-run-*` units outlive the services on purpose (a restarted node takes them over), so the uninstaller stops them
itself, also without `--purge`: nothing would watch them any more. It goes by the state files in the install's node
data, not by the unit name pattern, because another install on the machine may have sessions of its own. Without
`--purge` the state files stay, so the node of a reinstall reports how the sessions ended. A session that survives
SIGKILL is named and makes the uninstall exit 1.

### 2026-12-24 — A pipeline run's rollback point is stored with the run (VM-2264)

What the docker, portainer and kubernetes steps replaced lived in the master's memory, so a restart during a health check
lost it. It is a table of its own, not a field of the run: runs go to the API and into lists, and a stack file can be large
and hold credentials (the values are sealed with the master key). A rerun from a later step takes it over only while no
other run of the pipeline started since, because an old version is a worse rollback than none. A portainer or kubernetes
rollback step that does not know the version the run replaced fails: deploying its own files put the bad version there
again and reported success.

### 2026-12-24 — "No such session" at a node's hello does not end a run with a waiting stop (VM-2288)

The master sends a waiting stop (VM-2014) while it handles the node's hello, before the `welcome`, and the node sends
queued exits only after the `welcome`. Its answer to that stop therefore says nothing about an exit on its way. Ending the
run on it dropped the exit, and the pushed branch was never merged. The stop of the next 30 s tick is answered after the
queued exits on the same channel, so that answer ends the run. A stop without any answer (a timeout) no longer ends a run:
it waits like one for a disconnected node. This changes the "ends at once" of VM-2014 for those two cases.

### 2026-12-24 — A run merge waits for its node (VM-2265)

VM-2012 kept the mark of a run merge over a master restart, but a merge that runs on the run's node (a remote with its own
credential) failed at once, because a master that shuts down or has just started has no node connected. An unreachable
node is now a reason to wait, not a failure: the mark stays with the repos that are left and the merge runs when the node
connects. It waits 15 minutes and then fails visibly as before, so a node that is really gone does not hold the project's
tests for long. This also covers a node that restarts by itself. The other repos of the run are merged at once;
`run.integrated` waits, so "deploy after merges" still fires once per run. If the node finished the merge while the master
went down, the run branch is gone; the master then asks for the run's newest commit, and a merge branch that has it means
merged.

### 2026-12-24 — An approved call keeps its condition and does not survive a restart (VM-2297)

A call the owner decides later is stored with its `If-Match`: the condition is part of the fingerprint and the card, and
the execution (or Apply of an `owner_action` card) sends it, so a newer version answers 409 and is not overwritten. An
execution that a master stop or crash cuts off is not repeated by itself: nobody knows how far it got. It ends `failed`
at the next start with its approval used up, and the same call asks the owner again. A normal stop first waits up to
3 seconds for running calls.

### 2026-12-24 — The focus of a recurring pause point rests while its condition holds (VM-2311)

A recurring point is always pending, so its focus stayed after it fired and a resumed project was offered only finished
tasks. The option says "until then": the focus now applies only while the condition does not hold, worked out from the
task states each time. The point stays listed as pending with its focus option, and the focus is back when the condition
stops holding (a new or reopened task).

### 2026-12-24 — Deleting a milestone removes its pending pause points (VM-2386)

A point whose milestone is gone can never fire, and with focus it held back all work. Its pending points are now deleted
with the milestone, also when the creation of the milestone is undone, and the delete dialog says so. Points left by an
earlier delete stay listed until they are removed, but their focus holds nothing. An existing milestone without tasks
still never fires (VM-95).

### 2026-12-24 — Who adds an integration without being the owner brings its credential (VM-2349)

`integrations.create` opens adding and testing integrations and git providers, not the vault: from a caller that is not
the owner their credentials are pasted values, and the name of a stored secret or an external ref is refused (403),
whatever permissions or presets allow. Changing a git provider keeps the rule of VM-917 (an explicit allow of
`integrations.edit` opens `url` and `token_secret`).

### 2026-12-24 — Bulk acknowledge follows an explicit deny of the health capabilities (VM-2350)

`POST /inbox/bulk` `acknowledge` asks for `inbox.answer`; a health item in it now also follows an explicit deny (or
`ask`) of `inbox.acknowledge` or `inbox.acknowledge_many` and fails with `forbidden`, as VM-2010 did for bulk task ops.
Without an override nothing changes: a project controller may still acknowledge health items of its project in bulk.

### 2026-12-24 — The answer on a blocked merge uses the stored scan result (VM-2351)

What "Allow this once" and "Mark false positive" accept is stored with the item as the event `run.merge_scan_blocked`, like
the mirror scan takes it from its job. The item's text is for reading. An item that is still open from an earlier version
has no stored result: its answer accepts nothing, the branch is scanned again and a new item asks.

### 2026-12-24 — A refused node keeps the owner's cordon or drain, also from offline or draining (VM-2364)

The master's `protocol_mismatch` cordon no longer replaces a cordon held while the node was offline, nor a drain still
waiting for its runs: after its update the node comes back `cordoned` with the old reason until it is uncordoned. While
such a node keeps trying with its old protocol (last try at most 5 min ago) the sweep leaves it `cordoned`; otherwise it
would switch between offline and cordoned with every try, each time with a new offline item.

### 2026-12-24 — Follow-ups keep the pipeline, not its name (VM-2376)

`deployed:<KEY>@<pipeline>` and a chat's `deployed:<pipeline>` store the pipeline's id (`followups.pipeline_id`,
`when.pipeline_id`). A renamed pipeline is still the one named, also when another takes its old name. A deleted one
cancels the follow-up with a note, unless it deployed the task before. Waiting rows from before get the id by name in
migration 0163; one whose name no pipeline has any more is cancelled as gone. `@master` keeps its meaning.

### 2026-12-24 — A failed macOS bundle job does not hold back a release (VM-2391)

What VM-2168 set for nightlies holds for vX.Y.Z releases too: the darwin bundles are waited for, not required.
`github-release.sh` reads the jobs of an Images run that did not succeed and releases with a warning when only *Native
bundle darwin (…)* jobs failed. Any other failed job still stops the release, and the message names it. A later green
re-run of the job and another Release run add the bundles.

### 2026-12-24 — The activity feed and the event stream follow the read permissions (VM-2404)

What VM-883 set for the search holds for `GET /activity` and the events WebSocket: a run gets the entries its direct
reads answer. Inbox and notice entries follow `GET /inbox` (its own and task-linked items, all with
`inbox.read_project`), messages into other sessions follow `runs.read`. Such entries are left out, not reduced; a page
is filled with older ones. The WebSocket needs `activity.read` like the feed; denied while a stream is open, it closes
with `4403`.

### 2026-12-24 — A request in flight does not hold up the master's shutdown (VM-2415)

A closing master stops its job runners first, then answers every `GET /confirmations/:id?wait=` with the state it has
(approved calls being executed still get 3 s to end). Other long answers (git packs, MCP calls, long polls) may end
until 10 s before `VIBEM_SHUTDOWN_TIMEOUT_MS` (at most half of it before); then their connections are closed, so that
the close hooks run and the database and the lock are released in order.

### 2026-12-24 — Probe and master ping each other (VM-2434)

The provisioning probe pings the master every 30 s itself, instead of waiting for the master's first ping: every
WebSocket server answers pings, so this works with older masters too. The master pings its probes the same way. Each
side ends the connection after three pings without a word. Pings are counted, not clock time, so that a machine back
from suspend does not drop a live connection and the command running on it.

### 2026-12-24 — The git poller counts webhook deliveries per repo and never guesses from a cut list (VM-2461)

This replaces "`auto` decides per project" of 2026-12-07 (VM-859). A working webhook makes polling needless, but a hook
is set per repo: a repo added later, one whose hook could not be created and every reference repo has none, and nobody
saw its pushes while another repo of the project delivered. `auto` now polls each repo without a delivery of its own in
24 h. A quiet repo with a working hook is therefore polled too; those requests are conditional and mostly free.

A branch list longer than 10 pages is cut. Deletions and creations are not reported from it, because a branch may only
have moved past the last page and a false "created" of the merge branch starts a deploy. `merge_to` and the default
branch are asked for by name, so their pushes are always seen; for the others the limit stays, and the card says so.

### 2026-12-24 — Node settings and scopes no longer name research and design (VM-2471)

These two modes stayed in the node settings and in the mount and env scopes when research and design tasks became dev
runs (VM-1839 to VM-1841), without any effect. They are gone; a data migration drops stored ones with one notice. They
are not turned into `dev` beside other modes, as VM-1904 did for AI integrations: a node the owner closed for dev runs
would open. Only a list that named nothing else becomes `dev`, since an empty scope would mean every mode.
A per-run maximum above what a shrunken machine has is a warning and is capped for runs; a patch is refused only for a
maximum it sets itself or pushes out of range.

### 2026-12-24 — An OOM retry is planned with the start's own checks (VM-2480)

The plan looked at a node's status and memory only, so the owner was told of retries whose start was then refused. It
now runs the checks of an ordinary start (`checkStart`, one synchronous step) for each node, in the same transaction
that ends the run. What still changes between the plan and the start is corrected by `run.oom_retry_failed`.
The run of a pipeline `agent` step is not retried: its pipeline follows only that run, and the step's own failure
handling decides. A retry that carries the step would need the pipeline to follow a second run.

### 2026-12-24 — Controller sessions count against `guards.controller`, per 24 hours (VM-2481)

The limits existed, but only chats reached them: a controller session's token is not a run token. Its session is now found
through the token. A controller session lives for days, so a limit per session would sooner or later stop one that does
nothing wrong; the counts of controller and chat sessions therefore start anew every 24 hours. The defaults stay. A
hold stays as decided in VM-1763: the owner has 15 minutes, then the session ends cleanly, and the next message or event
starts a fresh one. Calls the owner approved are not counted when the master makes them, so a paused session cannot
make an approval fail.

### 2026-12-24 — A workspace terminal is written down before it opens, and a refusal deletes nothing (VM-2482)

Opening a workspace terminal takes up to minutes, and the master knew of it only after the node's answer. When that got
lost, the terminal was usable, but the master refused its push and the node then deleted the only copy. The master now
records `terminal.opening` first. The node no longer takes a refused request for credentials as final: it cannot tell a
terminal that is over from one the master lost track of, so the checkout stays for the 7 days of VM-2274. The time a
node cannot reach its master is no failed try and does not use up these 7 days.

### 2026-12-24 — Automation and gate webhooks do not follow redirects (VM-2488)

A 301 or 302 turned the POST into a GET without the event, and the 200 of the page behind it was logged as delivered.
Any redirect now fails the execution or the gate job, with the new address in the error, as in the notification webhook
and the pipelines' http step. This includes 307 and 308, which keep the POST and used to work: the signed message would
go to an address the owner never entered. Such a webhook needs its final address as the URL.

### 2026-12-24 — A host run's command is a staged script, not the unit's command line (VM-2889)

The wrapper, the stdin relay and the argv were passed to `systemd-run` as text of several lines. systemd 252 writes
them into the transient unit file unescaped and cannot read the file back after a `daemon-reload`. The unit then runs
on as `LoadState=error`, and systemd no longer knows its limits and `OOMPolicy`. Checked on Debian 12: the cgroup kept
the limits, also after a `daemon-reexec`. The script is now a file bound at `/vibem/run.sh` like the run's other files,
and the command line is `/bin/sh /vibem/run.sh`. It has no `$` or `%`, so `--expand-environment=no` and the `$$`
escaping for systemd < 254 (VM-714) are gone, and the node no longer asks for systemd's version. Environment values with
line breaks stay unit properties: systemd escapes those correctly.

### 2026-12-24 — Work a sleeping session could not push outlives the session's end (VM-2869)

VM-2283 kept the session dir of a run that ended with a failed push, but not that of a session that went idle with one
and was ended later. The node now remembers the repos in the kept state and salvages them at the end. It does not retry
while the session sleeps: the next turn pushes anyway, and the master gives an idle run no credentials. The 14 days of a
kept session do not apply to one with such work, because the dir is the only copy; it stays until the session ends.
A stop that did not reach the node is repeated when the node connects: waiting for its next restart could take longer
than the 7 days in which the master still gives credentials.

### 2026-12-24 — The built-in git server stores Git LFS files in the repo's directory (VM-2901)

The task allowed a sentence in the docs instead. Serving LFS was small, since the runs' proxy already speaks it, and the
built-in git is the default: a project on it could not use LFS at all. The contents live in `<name>.git/lfs` instead of
one shared store: nothing has to be counted or cleaned across repos, and backups, sizes and removal cover them without
code of their own. The price is that two repos with the same file keep it twice. Contents no commit points to any more
stay, as git objects do on this server (`gc.auto 0`).

### 2026-12-24 — A pinned `ci:` follow-up waits for a rerun in progress (VM-2893)

A run id pins a run, not an attempt, so the failure recorded before "Re-run failed jobs" answered the follow-up at once.
Before a completion older than the follow-up counts, the master now asks the host whether the run is queued or running
again, and waits for that attempt if so. A host that cannot be read is asked three times, 2.5 min apart; then the
recorded completion counts, as before. Once a rerun is known, a host that is away no longer ends the wait. At the
follow-up's expiry the session gets the recorded attempt with a note that the run is still being run again.

### 2026-12-24 — git-lfs in runs reaches a TLS master (VM-2902)

Two causes. git-lfs looks a CA up by host only, so the one set for the proxy's path was not found; it is now also set for
the master's host and port. This hit container runs too, not only host runs. And git-lfs does not know
`http.curloptResolve`: host runs now use the master's own address when its certificate names it, which works with any
git version, and keep the pinned name otherwise. A relay on the node would have covered an address outside the
certificate as well, but it is one more server with run tokens; the owner can add the address to `VIBEM_PUBLIC_HOSTS`.

### 2026-12-24 — `If-Match` on a write without a version is refused (VM-2948)

It was ignored, so the caller believed the write was protected. The routes that check a version are now marked `ifMatch`
in the route registry, and only their handlers get the version, so the compiler finds a missing mark. Every other write
answers 400 before anything runs. Giving all those entities a version was the alternative; most are created and removed,
hardly ever edited, and nobody asked for it. The CLI used to send `--if-version` with every write of a command: it now
sends it to marked routes only, refuses it before the first write otherwise, and commands without a versioned write no
longer have the option. An older CLI with `--if-version` on such a command gets the 400. A chat proposal with `if_match`
for such a call is refused when it is made; one stored before fails with the 400 when the owner applies it.

### 2026-12-24 — A mirror push copies Git LFS contents before the refs (VM-2967)

The master streams each file from the source's LFS server to the mirror's and keeps no copy. A mirror without LFS refuses
the push, by file name, as the runs' proxy does. Contents the source itself lacks do not hold a push back: a project whose
`.lfsconfig` names another server has a complete mirror, since the clone reads the same file, and contents lost long ago
would otherwise block the mirror for good. The job's log names them.

### 2026-12-24 — The mirror scan reads Git LFS contents, large ones pass unread (VM-2973)

Contents up to `mirrors.max_blob_mb` go through gitleaks before a mirror gets them. Larger files are what LFS is for, so
they are no finding; blocking them would block every such mirror. The approval card and the job say how many were not
scanned. The files are downloaded once for the scan and again for the copy, at most 256 MiB on the master's disk at a time.

### 2026-12-24 — A lane's preferred node is a preference, not a pin (VM-2539)

A run of the lane goes to the preferred node when that node can take it, else to any node placement chooses; before, a
node that was misspelled, removed, cordoned or full held the lane. Work that needs a certain node says so with the
task's requirement labels or a run profile's account. An unknown node is refused when the lane is written.

### 2026-12-24 — A LaunchAgent install without a login session gets Background jobs (VM-2951)

Checked on GitHub's Intel macOS 15 runner as a user that never logged in, over SSH: `launchctl bootstrap user/<uid>`
refuses a plist without `LimitLoadToSessionType`, or with `Aqua`, with error 5, and takes one with `Background`. So
install.sh writes `Background` when the job goes into `user/<uid>`. Not both types: a login could then load a second
copy into `gui/<uid>`, which would fight over the port and the data. Updates and rollbacks keep a loaded job in its
domain. `scripts/native-macos-it.sh` step 5 covers the install, a rolled-back update, an update and the removal.

### 2026-12-24 — A fire does not bump the version of its schedule or runbook (VM-2578)

Same rule as VM-2571: `last_run_at`, `last_status`, `last_error` and `next_run_at` of a schedule and `last_run_id` /
`last_run_at` of a runbook record what happened and are no edits. A schedule firing every few minutes could hardly be
edited. A runbook's `updated_at` also stays: it is the time of the last edit. Two edits at once still conflict; the
dialogs then say so, and Save again replaces the other version knowingly.

### 2026-12-24 — A failed milestone check is kept beside the passed one (VM-2602)

`failed_check {at, by, note}` is a field of its own: `checked` keeps meaning "passed" for every reader (status, CLI,
API clients). One is set at most. Other acceptance criteria clear both, as a failure of the old ones says nothing about
the new. Checks that failed before the upgrade are not filled in from the activity log; the next check shows.

### 2026-12-24 — Attachments keep the name the user gave; only the workspace path is ASCII (VM-2648)

The artifact's name (lists, downloads, chat cards) takes letters of any script. `NodeAttachment.path` stays ASCII: nodes
check it against their own `ATTACHMENT_PATH`, and an older one would refuse the whole message. A path that loses
letters ends in a hash of the full name, so the master, the prompt and `vibem task files` get the same file without
storing it, and the agent is told the given name beside the path. Names stored before this stay as they are.

### 2026-12-24 — Settings, lower part of Advanced: fewer rows, Revert stays where it adds something (VM-2814)

Danger mode's repos, companion repo and host rules must be set before it is turned on, so they are folded behind "Show
its settings" while it is off, not removed. The line under a changed field keeps its Revert (owner request, VM-1751)
unless the row's Reset does the same, that is when the layer had no value before the change. The limits per kind of
session stay the one block under the guard level that VM-2824 made of them.

### 2026-12-24 — The event stream says it is alive, when asked (VM-2728)

A page cannot see WebSocket ping frames, so the master sends `{type: "alive"}` with each ping to clients that connect
with `alive=1`; others (scripts, runs) see only events, as before. The page gives up a silent connection only after its
master sent one `alive`, so a page kept open over a downgrade to an older master does not reconnect every minute.

### 2026-12-24 — An SSH host keeps its address in `settings.ssh_host` (agent decision, VM-2920)

An integration's `url` is http(s) without credentials (§17.44), so an SSH host could only be added with an address that
means nothing for it. It follows the Docker host (`settings.docker_host`, VM-1157): the dialog asks for
`ssh://user@host[:port]` and the private key, and for no URL. SSH hosts added before keep their `url`. Pipelines still
take no SSH-host integrations; the dialog says so.

### 2026-12-23 — Task cards name a source only when it is not the owner; the lane limit is grey (owner, VM-2751)

Nearly every card said "owner", in two places, and the lane limit wore the accent colour, which means "needs you". A
card now shows its source only when somebody else filed the task, always in its last line. The limit is part of one grey
chip ("Lanes 3 of 8"), orange only while a lane is stuck; a board without open lanes has no lanes row, and + Lane is in
Board › Lanes. In the same task: Review cards are marked once merged, not before.

### 2026-12-23 — Needs me and the Inbox draw an item with one card (owner decision, VM-2767)

The same open item looked different on the two pages (pill words, order and tones, a second way to the Inbox, the
recommended answer twice). Both now use `ItemCard`. Needs me stays the queue; the Inbox adds groups, FYI and history.
A chat request keeps its own window, which on Needs me has no frame of its own.

### 2026-12-23 — Settings carry a source badge only where a value was changed (owner, VM-2882)

Expert mode had a DEFAULT badge on nearly every row; a mark on every row says nothing. A row now has a badge only when
the platform or the project set a value that differs from the built-in one, or put the built-in one back over another
layer's. The source of any value stays in the row's explanation (click the label) and Reset stays where it was.

### 2026-12-25 — A template's name is fixed; repos, config and automations are edited in its file (agent decision, VM-2843)

Custom templates can be changed (`PATCH /templates/:name`, versioned). The name is what `vibem project new --template`
and scripts use, so an edit changes the title and a copy gets a new name. The editor has fields for text, files,
milestones, skills and prompts; the other parts are structured settings with editors of their own in a project, so they
go through the downloaded file (create it again with Replace) or through a project saved as a template.

### 2026-12-25 — SQL reads hide columns with secrets for the owner too (VM-2842)

`POST /admin/db/sql` got a dialog in Settings › Diagnostics. The redactor covers vault values and token shapes, not
password and token hashes, sealed values or the owner-only values of inbox items. The master now hides those columns by
their origin, in the UI and in `vibem admin db sql`. A statement that computes on such a column or unites it with others
gets its results hidden as a whole, because SQLite does not name their origin; counts and other columns stay readable.

### 2026-12-25 — Server settings are shown, not edited; the compose file hands its own values over (agent decision, VM-2847)

The `VIBEM_*` variables stay in the machine's `.env` or service file: the master cannot restart itself with other ones,
so Settings › About shows the values with the file and command. Values only Compose reads were invisible to the master;
`docker-compose.yml` now passes them as text in `VIBEM_COMPOSE_SETTINGS`. It also passes `VIBEM_MASTER_KEY`,
`VIBEM_SETUP_CODE`, `VIBEM_NODE_SECRETS_INSECURE`, `VIBEM_NODE_LOST_AFTER_S` and `VIBEM_DB_TIMING`, which the guide
documented but which had no effect from `.env`. Secrets leave the master only as "set" or "not set".

### 2026-12-25 — The native uninstall stops its node's containers and macOS sessions (agent decision, VM-2937)

Both outlive the services on purpose, as the systemd units do (VM-2922). Containers are matched by the label `vibem.node`,
because several installs may share one Docker; a master+node kept its node id only in the database, so it now writes it to
`<node data>/node-id`. A container also inherits its image's labels, so one started by hand from an image that a run built
looks like the node's: when the image carries the label too, the container goes on and is covered by the note about other
containers. Without `--purge` containers are stopped, not removed, so the node of a reinstall reports how the runs ended.
On macOS a process group number alone is no proof after a reboot, so the uninstaller makes the node's own check (boot id
and start time of the leader) and names a group it cannot tell.

### 2026-12-25 — The machine console checks a fix plan with a dry run; inspect and plan output is redacted (agent decision, VM-2841)

The page has to name the dangers before the start, and only the master's guard knows them, so `POST /diagnostics/fix`
takes `dry_run: true`: the same refusals, the probe and each step's dangers, without running anything and without an
approval. The answers of inspect, fix and update plans went out as the machine sent them; they are now redacted like a
job log, for controllers too. Their commands carry the node in the activity log (`GET /activity?node=`).

### 2026-12-25 — Inspections and plans run as jobs only when asked (agent decision, VM-3036)

The machine console needs output while a command runs and after a reload, so inspect, fix and update take `wait: false`
and answer with a job. The default stays the synchronous answer: the CLI, controllers and stored approvals read the
result from it, and a controller's many inspections would fill the job list. The exit code of such a job is an answer to
whoever started it, so it raises neither a failure diagnosis nor a "keeps failing" item.

### 2026-12-25 — An upgrade of the whole system is a kernel danger (agent decision, VM-3040)

`apt-get install linux-image-amd64` needed a step of its own while `apt-get dist-upgrade`, which can replace the same
package, did not. Every upgrade without a package selection now carries the `kernel` danger (apt, dnf/yum, zypper,
pacman, apk; plain `apt-get upgrade` too, because it replaces a kernel package that keeps its name), and so does an
upgrade that names a kernel package. Upgrades of named other packages, simulations and downloads do not. The package
lists can be refreshed in the same step (`apt-get update && apt-get upgrade -y`), so one approved plan still does it.

### 2026-12-25 — A pipeline run can be cancelled while its project is in the trash (agent decision, VM-3053)

A run that already runs goes on to its end in the trash (VM-2423), with retries for hours and later deploy steps, and only
Restore and then Cancel stopped it. `POST /pipeline-runs/:id/cancel` is now one of the few writes the trash allows, and the
run's page keeps its Cancel button. The move to the trash is still not refused for a live pipeline run: a deploy may finish.
`POST /jobs/:id/cancel` stays refused there, because it would also stop a purge half-way.

### 2026-12-25 — `check_ci` counts each check by the newest run of its workflow (agent decision, VM-3073)

GitHub's `filter=latest` is per check suite, so a second run of a workflow on the same commit added its checks to those
of the first, and a cancelled job blocked a release that a green run by hand had already answered. The workflow runs of
the commit now say which result is newer. It stays strict where it could hide a failure (VM-2463): only a completed run
replaces an older result, a skipped check replaces nothing, and after "Re-run failed jobs" a kept result whose attempt is
unknown does not count as newer. Without Actions read access every check counts, as before. `check_ci` with a named
`check` keeps its own rule (VM-1563).

### 2026-12-27 — A containerised node looks mount sources up on the Docker host (agent decision, VM-3074)

The node checked a mount source in its own container, where a host path does not exist, so it was "missing" unless the
owner also added the volume to the node service. It now reads the host through a throwaway container, like
`host.inspect`, but with a fixed script, its own image (a fresh node has no run image yet) and root limited to
`DAC_READ_SEARCH`: as `nobody` a source below a private home would look missing and a login in an unreadable directory
would be overlooked. Asking Docker to create a container with the bind mount would also show whether the source exists,
but not where its symlinks lead, which the safety rules need. As host paths became visible, the host paths of the data
dirs (behind a symlink or another bind) are refused explicitly. A lookup that fails is "unknown" in the heartbeat, never
"missing", so a Docker hiccup does not stop placement.

### 2026-12-27 — Unlabelled Docker leftovers are a choice of their own, never part of the GC (agent decision, VM-3077)

A node had 120 GB in Docker that no cleanup offered: the classic builder labels only the last stage of a build, so
earlier stages, failed steps and the build cache carry no `vibem.*` label. They cannot be told from what the owner's own
builds left, so the automatic GC and the scheduled prune still leave them alone; a separate request lists them by kind
and removes the picked kinds. Only what is older than 24 h counts: a finished stage of a build in progress looks exactly
like a leftover. Images pulled by digest are not offered (the digest is their name), nor is an exited container that was
started from an image name (someone's `docker run`). New builds in runs clean up after themselves: the proxy cannot label
a stage without rewriting the Dockerfile, so it reads the image ids from the build's output and removes them at run end.
The price is that a later run no longer finds those stages in the build cache.

### 2026-12-27 — An image is removed with all its names, and a job with failed items stays `succeeded` (agent decision, VM-3076)

Docker refuses to remove an image by its id without force when it has several names, so Clean up never got rid of a run
image with a registry and a local tag. The node now removes the names one by one. It does not use force, which would also
take an image from under a stopped container, and it first checks that no container uses the image, because names removed
before a refusal stay gone. Somebody who names one tag of several still gets a 409: the id or `--force` means them all.
A clean-up that could not remove some objects did the rest of its work, so the job keeps the status `succeeded` (its
result lists what was removed); its message, its Activity line and the Jobs page say how many items failed and why.

### 2026-12-27 — Only repos that push through the master's proxy negotiate their pushes (agent decision, VM-3080)

`push.negotiate` (VM-2959) was in the git config of the whole run, so every push negotiated, also to a throwaway local
repo. Git before 2.47 (Debian 12 has 2.39) then prints `fatal: --negotiate-only needs …` on a push that only deletes,
and a similar line on the first push to an empty local repo, although both succeed; agents and scripts took that for a
failure. The setting now sits in the config of each session repo whose push URL is the proxy: there it keeps pushes
small, and the proxy refuses deletions anyway. The price: a repo whose `push_allow` lets the run push straight to its
remote no longer negotiates, so such a push can carry more history once the remote has moved on. A `git` wrapper on PATH
would have kept that, but it would sit in front of every git call of a run.

### 2026-12-27 — The board loads in two steps and follows changes (agent decision, VM-3078)

A project with 3,000 tasks sent 13 MB on every open and on every task change. Now the first load is the open tasks and
the newest 100 closed ones, and later loads ask what changed since the last one. Older closed tasks load once, all
together, when a view needs them, and the filters keep running in the browser, so their results stay the same as
before; server-side filters with pages would have needed every filter and count twice. Only the text search moved to
the master, because cards carry no description. Done therefore opens with at most the newest 100 tasks of its seven
days.

### 2026-12-27 — The node repairs duplicate project networks itself (agent decision, VM-3082)

Docker before 25 (Debian 12 ships 20.10) checks for a duplicate network name only best effort: two creates at once both
succeed, and from then on no container starts on that name. One node now changes a project's network one step at a time.
Two nodes on one engine share no lock, so each start also looks for duplicates and removes the unused ones; every node
keeps the same one (most containers, else the oldest). A duplicate that containers are attached to stays and is logged,
because moving a running container to the other network would cut its connections. The price is two more small API
calls per start.

### 2026-12-27 — The page asks for the board before the app runs (agent decision, VM-3078)

With little data left to load, the
board still took 1.8 s: the app's start and four requests one after the other. An inline script now asks for the session,
project and board while the bundle loads. It repeats three URLs of the app; `early.test.ts` fails when they differ, and
then the app would only ask again. The bundle built every API schema at start (300 ms), because pages import constants
from the schema files; the web build marks them as free of side effects instead of moving hundreds of constants. Loading
the pages as separate chunks was left out: it is a larger change, and on the test machine the board opens within a second without it.

### 2026-12-27 — The web bundle is compressed at build time, in two encodings (agent decision, VM-3084)

The master sent 3.6 MB of script on the first open after every update; now 0.8 MB with brotli or 1.0 MB with gzip. Both
copies are needed: browsers ask for brotli only over HTTPS and on localhost, and many installations are plain HTTP on a
LAN. Compressing in the master, once at its start, would have cost a Pi seconds of CPU at each restart; the build pays
a few seconds and the install about 2 MB instead. A proxy in front leaves an answer alone that already has a
`content-encoding` (checked with Caddy and `encode`). Splitting the pages into chunks of their own is VM-3085.

### 2026-12-27 — A project-only MCP server is judged only in its project's run image (agent decision, VM-3083)

A server installed by `.vibemachine/Dockerfile` failed every check, because checks ran in the plain run image, and runs
then lost it. A check now uses the image of the project's last run on that node. It does not build one: that needs a
checkout and can take many minutes. Without the image the result is "not checkable here" and the server stays in: a
server missing by mistake costs a run more than one that does not start. The upgrade marks earlier failures of such
servers as not checkable, so runs get them back at once. After a change of the Dockerfile the check sees the new image
only once a run has built it; a failure found before that ends with the next check (daily, or `vibem mcp check`).

### 2026-12-27 — Pages load on demand, the board stays in the first script (agent decision, VM-3085)

The browser parsed all 3.6 MB of the app before the first page. The first script is now 1.25 MB: the shell, the project
frame and the board, which is the page opened most (VM-3078). With 10 Mbit/s, 60 ms and a CPU slowed four times the
dashboard opened in 1.7 s instead of 3.5 s and the board in 2.1 s instead of 2.6 s, both already compressed. `React.lazy`
was not used: it shows its fallback also for a page already loaded, and it keeps a failed load until the page reloads.
The bundler alone made 198 files, 93 of them at the start; two groups in `vite.config.ts` make it 45 and one.

### 2026-12-27 — Labels from the image do not make a container VibeMachine's (agent decision, VM-3088)

Prune removed a stopped container the owner had made from a project's image, because Docker copies image labels to
containers. The node now compares a container's `vibem.*` labels with its image's: all equal means unmanaged. Only a
container a run starts from an image it built itself looked the same, so the run's Docker proxy adds
`vibem.container=true`. Such containers from before the update count as unmanaged; the run's own clean-up still takes
them. When the image is gone, the kind decides. Taking the labels off project images was not an option: the disk clean-up
and the image list need them.

### 2026-12-27 — A project purge keeps what a hand-made container uses (agent decision, VM-3089)

Deleting a project force-removed every container with its label, also running ones the owner had made from a project
image. The purge now tells them apart as the prune does (VM-3088) and keeps such a container with the project images and
volumes it uses, running or stopped: a forced removal would take the image from under a stopped one. They are reported
as "kept" in the job log, not as errors, because an error sends the purge again at every reconnect of the node. A kept
image goes with the daily prune once no container uses it; a kept volume stays until the owner removes it.

### 2026-12-28 — A background job that still works is waited for (agent decision, VM-3090)

A test run ended its turn with the gate in the background; the 10 min hold (VM-338) killed the gate at minute 10 of 26
and the run counted as a plain success. The hold now looks at what the job does: CPU time of its process tree or a
growing output file. After the first 10 min it goes on only while the last work is less than 5 min old, so an idle
command still ends at 10 min and a gate with a quiet phase does not. Servers are told apart by their listening port.
Not covered: a command that only waits for work outside the run's processes without printing anything (a silent
`docker build` step) counts as idle, and one that prints for ever holds until the run's time limit. The run stays
`succeeded`, because its commits and tasks are as the agent left them; its reason and summary name the stopped commands.

### 2026-12-28 — CI artifacts go through the master, the CLI unpacks them (agent decision, VM-3094)

`vibem ci artifact get` gets the whole zip streamed through the master and picks the files in the session. Handing out
GitHub's short-lived download address would be cheaper, but it opens the artifact to anyone who sees it and skips the
right and the audit. Unpacking on the master would put a zip from outside on the machine that holds the credentials. The
cost is the traffic: a 200 MB artifact passes the master for one screenshot, without being held in memory or on disk
there. The download needs `integrations.ops_read` set to `allow`: an approved call is made by the master and its answer
stored, which does not fit a file of this size, so `ask` refuses it.

### 2026-12-28 — An unset global repo host means the master's own default, not "none" (agent decision, VM-3100)

Clearing the global `repo_host` role made `none` the default git provider: switching "Use for repos of new projects" on
and off again on an integration card, or reverting the global config to one of its first versions, silently left new
projects without repos. A null role cannot say whether the owner chose no git server or only took a choice back, and the
second is what clearing does. It now sets the provider of `VIBEM_GIT_PROVIDER` (`builtin` on normal installs) and writes
that name back to the role. No git server is still chosen under Git providers or in setup, and stays through other
config changes. The cost: `none` cannot be chosen by clearing the role, and a revert to a version in which the owner had
chosen `none` gives the built-in server. A master whose default already became `none` this way is not changed, since it
looks the same as a choice.

### 2026-12-28 — The global repo host takes only what new projects can use (agent decision, VM-3101)

New projects are created on a git provider record, and Forgejo and Bitbucket integrations have none. The global
`repo_host` role still accepted them, changed nothing, and clearing it then replaced the owner's default with the
built-in server. The master now refuses such a name on the global layer and the card does not offer the switch. A role
stored by an earlier master is rewritten to the default that was in use all along, at start and after config writes. A
project's own `repo_host` role still takes any git integration, because pull requests, issues and CI go through it.
Hosting new projects on Forgejo or Bitbucket is a feature of its own; the refusal says "yet".

### 2026-12-28 — Search rows of tasks and inbox items have an integer key of their own (agent decision, VM-3103)

`id` is an unindexed column of the FTS5 tables, so the triggers read the whole search table on every edit of a title,
description or label. `tasks_fts_ids` and `inbox_fts_ids` (migration 0172) now map each id to the rowid of its search
row; the triggers look it up there. The implicit rowid of `tasks` would need no extra table, but VACUUM may renumber it
and every backup is a vacuumed copy. The migration fills both search tables anew. With 3100 tasks an edit of a
description went from 3.9 to 0.4 ms. SQL maintenance does not count the two maps as data, like the index itself.

### 2026-12-28 — Memory and transcript search rows are found by key too (agent decision, VM-3104)

Migration 0174 does for memory what 0172 did for tasks. A transcript has many search rows and an FTS5 table takes no
triggers, so triggers on `transcript_index`, written after the rows in the same transaction, keep
`transcripts_fts_ids`. Writing the map in the master's code was tried first and dropped: an older master that is back
after a failed update would index rows the map does not know, and removing such a transcript would leave its text in the
search. The transcript index is mapped in place, not filled anew: it is the largest search table and FTS5 keeps its
rowids through a VACUUM. With 180,000 entries of 3000 runs, removing one run's transcript went from about 110 to 10 ms.

### 2026-12-29 — A session's confirmation is a card in its chat, and its outcome wakes the session (owner request, VM-3111)

A root command the global controller asked for expired unseen: the 409 made an inbox item, and the bar at the top of the
chat was scrolled away. The owner wants the request where they talk about it. It is not a chat request of a new kind:
a second record would need its own state, and two places to answer could disagree. The card is a view of the inbox item
(`GET /runs/:id/confirmations`) and Approve is the Inbox's own answer route, so rights, request hash and the single
execution stay as they are. `execNode` stays refused as an `owner_action`.

This replaces "approval never wakes or messages the session" (2026-12-07, VM-1035): an outcome no waiting CLI call took
goes to the session as a message. An expiry is sent too, with the instruction not to ask again by itself, or a session
nobody watches would ask, expire and be woken in a circle; **Ask again** is the owner's.

A request in a chat waits 120 minutes instead of 30 (agent decision): long enough for a meeting or a meal, short enough
that a root command is not approved against a machine that changed since. The setting `inbox.confirmation_minutes` is
owner-only, also for the global controller. Requests of other callers keep 30 minutes. Outcomes from before the update
are not told again: the migration links only open requests to their session.

### 2026-12-30 — The project's work runs say whether it has an image of its own (agent decision, VM-3107)

A node decided from its own last session whether a project runs on the plain image. A chat or controller on a checkout
without the Dockerfile was enough, and the check of a server from the project's image then failed there and reached the
inbox. The master knows the image of the latest work run on any node and now sends that with the check. A project
without an image of its own is still judged on the plain one, so its broken servers are reported. The node could not
decide this alone: it does not see the other nodes' runs.

- 2026-12-30 (task VM-3075, agent decisions): **project files are copied before the run starts, not fetched on
  demand.** On demand needs a FUSE mount on every node and makes a run fail in the middle when the master is away; a
  cached copy costs one transfer per node. Nodes fetch over HTTP with their node token, not in channel messages: `Range`
  gives resume, and base64 pieces of several GB would delay heartbeats. Runs only read by default; publishing is a
  permission the owner may give a run type. An external store (S3, NAS) can come later behind the same API.
- 2026-12-30 (task VM-3123, agent decisions): **the master probes git servers; registries and package sources are judged
  only when a run runs into one.** Clones and pushes go through the master, so its view of a git server is the runs'
  view. A registry is often not needed (the image is on the node) and a master may have no internet, so probing it up
  front would hold projects for nothing. A run caught by an outage ends `stopped` rather than waiting `queued`: its task
  is free, and `stopped` already costs no attempt, stall or setup hold. The owner can start anyway with `force`.

### 2026-12-30 — A card for an agent decision needs a kind of risk; the digest lists them all (agent decision, VM-3122)

101 assumption "cards" of one week, all expired, were not cards: a decision without a card is stored as `expired` with
OK by `auto`, the state of a card nobody answered. Lists now call it `recorded`. The stored state stays, because Change
and the Archive work on it. `--risky` took any choice, so it now names what is at stake (data loss, publishing, money,
security, the owner's devices) and the CLI refuses anything else. The API still takes a bare `risky: true` from older
run images: one card too many is better than a lost security guess. The digest cut each project at 8 decisions while a
busy day had 51; it now lists up to 100 in one last section, each with a Change link.

## 2026-12-30 — Test devices on the network are held by one run (VM-3120)

### 2026-12-30 — One registry of test devices, whatever connects them (VM-3120)

Owner request: one registry for every kind of test device, with one reservation. Agent decisions:

- A device is asked for by name in `requirements.devices`, like a node device's label, so names and labels may not
  overlap. The hold starts when the run is created, not at its dispatch, so two starts at once cannot both count on the
  device. The owner's "in use" mark does not take a device from the run that holds it. A device that does not answer is
  given to no run.
- An attached device (USB, serial) refers to the device its node discovered and gives it its name as label. The node
  keeps doing what it did (discovery, passing it into the container); reservation is the registry's. Node devices that
  nobody registers work as before.
- A run cannot take an attached device after its start or give it back early: it is part of the run's container.
- Each Android device has an ADB key of its own, made when it is added. A device has to accept a key once; a key per run
  would ask on its screen every time, and one key for all would let a run into devices it does not hold.
- The run that takes a device reads its facts, with one script for every connection. The master needs no way in for
  that, and it also works for devices only a node reaches. The master itself uses adb only to pair a device.

### 2026-12-30 — Nodes propose test devices, by USB and mDNS only (agent decision, VM-3128)

- No port scans: a network belongs to more people than the owner of the node, and what wants to be found announces
  itself. The queries are one-shot from an ordinary port, so the host's own mDNS daemon is not disturbed.
- Findings are not stored and cannot be dismissed: they come with every heartbeat and vanish with the device. Machines
  with SSH, of which a network may have many, are folded instead.
- Only the port of a known Android device follows an announcement, never its address: anybody can announce anything,
  and ADB does not prove to the client which device it reached.
- Nodes in a container do not see the LAN's multicast. Host networking for them would cost more isolation than the
  convenience is worth; the owner types the address there.

### 2026-12-30 — A repo may live on another git host than its project (agent decision, VM-3117)

`repos.host` names the git integration, for every provider, also Forgejo and Bitbucket, which cannot host a whole
project yet. A repo asked for by host, name or visibility gets exactly that name or a 409: the hashed second name is
only for names VibeMachine chose. A controller's public repo waits for the owner; the owner's `allow_approvals` preset
counts as that approval. New projects refuse the three fields, or a template could publish without a question. A host
that is gone hosts nothing: the project's credential never goes to another host. Hosts that mint tokens give runs one
for these repos only, held by the node; the built-in server's own credential would open every project.

GitHub does not list a fine-grained token's permissions, so the test sends requests without their required fields:
403 = permission missing, 422 = present, nothing created. Checked against the docs and scripted answers, not yet live.

Two accounts of one provider may hold repos of the same name: a webhook delivery goes to the repo whose full path it
names. An import takes an archived host only from an integration open to every project; it never widens one.

- **2026-12-30 — Owner checks are split into a run's part and a person's part (task VM-3124, owner request).** The run
  that files the check names both parts (`run_steps`, `owner_steps`); free text from runs is refused, because a word
  list cannot tell who can do a step. The run's part goes first and stays on the task in review, so the existing test
  run, device reservation and reject paths carry it, and a failure there never reaches the owner. Git commands and
  builds are refused in the owner's part, and the card's build section lost its git commands (it had them since
  VM-276). A session is a registered test device across projects, else a place name within one project: the same words
  in two projects may mean two places. `inbox.owner_checks: owner|off` keeps every step with the owner.

### 2026-12-30 — A run merge waits for a git server that does not answer (agent decision, VM-3135)

The run-end merge uses the mark and the queue of a merge that waits for its node (VM-2265), but without a time limit: the
outage has a card and holds the project's runs already, so there is nothing to fail early for. The whole merge of the run
waits, also for its repos on servers that answer: the pre-merge gate judges all paths of a run together, and a secret scan
that cannot fetch would raise a card about the outage. After the wait the holds are judged again. The server is asked
directly instead of guessing from the error text; the text only decides whether a short cut is tried once more. A merge on
review does not wait, since the agent would sit idle: the run-end merge takes the work.

### 2026-12-30 — Confirmations of one kind share a card, not an approval (owner request, VM-3125)

Four MCP servers added in a row were four cards. They are now one, but only in how they are shown: every call keeps its
item, hash, expiry, answer and result, and the card answers the ticked items one after another. A batch approval of its
own was rejected: it would need a rule for calls that join while the owner reads. Now such a call starts unticked.
Agent decisions: 10 minutes from the newest open call (a waiting CLI call takes up to 2 minutes, so four in a row
are already several minutes apart), at most 20 calls, the same session, operation and project. Calls that act on a
machine never join a card, so a root command is always approved by itself.

### 2026-12-30 — The gallery reads the artifacts (agent decision, VM-3126)

Files of tasks, runs and chats are artifacts already, so the gallery is a filtered, paged view of them, not a store of
its own: rights, retention and deletion stay one thing. Thumbnails are the files themselves, loaded when they come near
the window; the master makes no small copies (no image library). Every project gets a Gallery tab in both interface
modes; the page of all projects is an expert entry, as simple mode's sidebar is the owner's list. Workshops have the
tab behind More.

### 2026-12-30 — Builds have a project tab (agent decision, VM-3140)

A ninth tab beside the Gallery instead of a section of Runs: a build outlives its run, and the question is which version
to use, not which run made it. Simple mode shows the tab once the project has a build, as most projects make none. The
page has no filters besides the channel: packages are few, and old builds fold behind Show all.

### 2026-12-30 — Builds are records of their own (owner request VM-3127, VM-3139)

Agent decisions: a build is a row that points to an artifact or an image, not a flag on an artifact, because an image has
no artifact and the record must outlive the file. "Superseded" and "current on a target" are computed, so they cannot
disagree with the mark or the installation history. Builds use the rights of artifacts instead of a group of their own:
whoever may store a file for the project may say what it is. Commit and repo are recorded as given; checking them would
need a clone for every record.

### 2026-12-30 — Facts of builds are parsed in the master, without tools (VM-3141)

Agent decisions: small parsers of our own instead of `aapt`, `apksigner` or `dpkg-deb`, which the master image does not
have and which would run on untrusted files. The tar reader of the folder import moved to `src/archive/tar.ts` and
serves both. One new dependency, `xz-decompress` (MIT, WebAssembly, no dependencies of its own): Debian packs its
control files with xz, which Node cannot unpack. Signatures are not checked: that would vouch for a file, and nothing
here decides on it.

### 2026-12-30 — A push that came late is merged as at the run's end (agent decision, VM-3143)

A run that ended with work is finished whether or not its git server was up at that minute, so once the node has pushed
the run branch the ordinary run-end merge takes it, with the same scan and holds. This replaces the merge task of
VM-2283 for that case. It does not ask whether an outage was recorded: a cut too short for one leaves the same finished
branch. Merge tasks stay for work somebody has to look at: lost runs, WIP commits, rewritten branches.

### 2026-12-30 — Builds as pipeline input and record (VM-3142)

Agent decisions: the input build is fixed when the run is created, not when its first step starts, so the owner approves
the build that is then deployed. A record that fails does not fail its step, because `on_failure: rollback` would undo a
working deploy for it. The file is mounted outside the checkout, so it changes no `git status` and no build context. A
file a step builds itself cannot be recorded yet: node steps have no way to store an artifact (added by VM-3148, below).

### 2026-12-30 — A pipeline step stores the file it built (VM-3148)

Agent decisions: the file is named in `record_build.file` instead of by an upload command in the step, so scripts still
get no token and no way to write to the master. The node uploads it after the command succeeded, over the existing
artifact endpoint and with the script's id, and the master takes one file per script. An upload that fails does not fail
the step, like any record that fails. The path takes `*` but no placeholders: the node does not know the step's outputs.

### 2026-12-31 — A message to a session has an id and is reported read (VM-3158, first part)

Agent decisions: `run.input` and `run.start` may carry a UUID for their message. Claude Code gets it as the message's
`uuid` and, with `--replay-user-messages` in interactive sessions, echoes a message when it takes it; the adapter turns
that into an `input_read` event, so "read" is what the CLI says and not a guess from later output. The transcript keeps
only the id of the echo, because the echo repeats the text and its images. A message the CLI folds into a running turn
gets no result of its own: after a quiet time without output the node counts it as answered, else the session would
never sleep. Nodes that do not know the ids ignore them, so the protocol number stays.

### 2026-12-31 — An owner's answer is its own event, delivered exactly once (VM-3158, second part)

Agent decisions: the stored request is the queue of its answer (`delivery` waiting, delivered, read). Answers enter
neither the queue of a busy session nor `controller_pending`, so nothing can join them with other messages, and a master
restart finds them again. A send with an unknown outcome is repeated with the same message id: Claude Code 2.1.358
echoes a message whose `uuid` it has already but does not run it. Only after a known failure (a usage limit before the
session read it, a session that ended) the id is new, and the message says that it is sent again. An answer read in a
turn that then hits the limit is not sent again; the session gets a line telling it to go on. A session that refuses an
answer at once gives the request back to the owner, as before; a dismissal always stands and is told later. A session
that polls (`--wait`) gets 8 s to fetch the answer itself. Codex takes no input while it works: it gets the answer when
its turn ends, before the owner's texts.

### 2026-12-31 — An owner's answer shows on its card (VM-3158, third part)

Agent decisions: the chats drop the answer row (VM-1150) wherever the request's card is in the same chat; the card says
what was chosen, where the answer is and what came of it. The work an answer causes stays ordinary transcript, not
nested in the card: a card that contains a turn would hide it from the filters, the windowed list and "Expand all".
Instead the card moves to the answer when that answer started a turn and the conversation had gone on since the
question (an owner's message, or more than one reply or turn), with a marker left behind. An answer given into a
running turn leaves its card in place, because the output after it belongs to both; its result shows on the card. The
Run page keeps the answer rows: it shows no cards.

### 2026-12-31 — Requests from runs are events with a queue of their own (VM-3159, first part)

- Owner request: runs must not keep writing into the owner's conversation with a controller. Run requests, owner checks,
  diagnoses, design reviews, guard holds and controller follow-ups are stored as `controller_events`, one turn each,
  instead of messages in the controller's queue, where they were joined with the owner's.
- One event is one turn, so the work and the reply belong to exactly one card. The cost is more turns when many wait.
- An item the controller handles is `handled_by` it from the start (before: owner checks only), so only what it hands
  over reaches the owner. A request it leaves open at the end of the turn counts as handed over.
- Second part (web, digest, prompts): a card stands where the controller got the request, not where it was filed, so it
  never splits an answer to the owner and handled ones stand together. The owner check and diagnosis notices in the
  Inbox stay (they push nothing); the digest line sums up, it does not replace them.

### 2027-01-01 — Runs do small own actions themselves (VM-3161)

- Owner request 2026-12-31, seven points approved 2027-01-01. Seven narrow capabilities instead of opening
  `memory.edit`, `integrations.ops_write` or `tasks.set_status`, which reach everybody's entries, comments and statuses.
- Routes of their own, not a wider scope on the existing ones: a route's scope equals its capability's default for
  every role, and these routes require a reason.
- Limits are counted from the stored `run.right_used` events, not in memory: a master restart gives no fresh allowance.
- A task created in the backlog is not "on hold"; one the owner or a controller moved there is. Without history it
  counts as held.
- A workflow's name says nothing about its content on the run's own branch, so the file (and the files the entry names)
  must equal the merge branch's. This is a guard against mistakes, not a wall: a run pushes its branch anyway, and what
  a push starts is the repo host's setting.
- Runs raise to priority 1 at most; 0 stays with the owner and the controllers.

### 2027-01-01 — A CI start by a run is tied to one commit (VM-3163)

- Files are compared at the branch's head commit, and the started CI run must be on that commit. Hosts start a branch,
  not a commit, so this is checked after the start: another commit is cancelled and refused.
- A start whose commit the host does not show within about 10 seconds is refused too, and the controller is told.
- The report is the platform's own inbox item, so the run that caused it cannot withdraw it.
- A start that fails without a clear refusal (no answer, a broken connection, a 5xx) is treated like an answered one
  (VM-3164): it counts, its run is looked for and checked. When none shows up the controller is told too, although
  often nothing started: a needless look is cheaper than a run nobody checked. Only a refusal (4xx) or a connection
  that was never made is a plain failure.

### 2027-01-01 — Measurements are not repeated; the owner closes a task in review without a test run (VM-3175)

- Owner request 2027-01-01. `task_types.test.test_verification` is off by default, like research: type `test` is mostly
  measurements, and a change outside the document paths still gets its test run. It uses `research.write_paths`: a
  second path list would only drift from it. `task_types.test` has no other rules; test tasks stay plain dev work.
- No second action: "Mark done" already closed a task in review. There it is now called "Done without test", and
  the history says so and by whom.
- A running test run is told to clean up, never killed: it may hold a device, a mount or a changed setting.
- An explicit choice (`test_verification`) also closes a task a test run already has; an automatic close leaves the
  answer to that run.

### 2027-01-02 — An unreachable clone address is a warning, never rewritten (VM-3176)
- The integration test stays ok and warns: the API, issues and webhooks work, and the address may be meant for others.
  A new repo on such a host is kept and answers a warning, as its clone URL is right once the server is fixed.
- The clone URL is not replaced by the integration's address. What the provider says it hosts decides where its
  credential goes (VM-1364). An explicit owner setting for it changes stored remotes too and is a task of its own.

### 2027-01-02 — The owner may build clone URLs on the integration's URL (VM-3182)
- The provider itself answers with the rewritten URL, so everything that compares clone URLs agrees and VM-1364 holds: one
  address is the host's, and only it gets the credential.
- Stored remotes move in the transaction of the switch. A server that cannot be asked refuses the switch; a half-moved
  state would take repos their provider access at the next master start (VM-1369).
- No permission opens it to controllers, as it decides where the credential goes.

### 2027-01-02 — A failed branch cleanup is a warning, and a run branch never stays the host's default (VM-3177)

- The host's default branch changes only when it is the merged branch about to be deleted. A merge that creates a
  missing branch in any other case (a pipeline creating `main` from `develop`) leaves the default branch alone.
- The platform deletes the branch in a request of its own after the merge, not with the host's "delete source branch"
  option: Gitea answers the whole merge with an error when only that deletion fails, GitLab keeps the branch silently.

### 2027-01-02 — The number of global controller chats is a setting: 10 by default, at most 30 (VM-3181)

- Owner request 2027-01-02, replaces the fixed 5 of 2026-12-17. `sessions.global_controller_chats`, global layer only.
  Lowering it closes no chat.
- The setting counts chats; the node decides how many sessions run. Waking a sleeping chat had no room check, harmless
  with 5 chats: it now follows the placement rule for a new session. Without room the message is held and retried, like
  one held for a usage limit.
- The only chat awake on a node is exempt: the owner must reach the Controller on a node full of runs.
- A message with files is refused, not held: held messages keep no files.

### 2027-01-02 — The first merge into an empty repo is scanned whole (VM-3180)

- Whether the merge branch is missing is asked of the remote (`git ls-remote`) after a failed fetch, never read from
  git's message. Any other failure stays "could not run": a warning under `warn`, a block under `block`.
- The changed paths then count the whole branch, so a configured pre-merge gate also applies to a first merge.

### 2027-01-02 — Git integrations without a provider record are equal hosts (VM-3178)

- Owner request 2027-01-02. No `git_providers` rows are made for Forgejo and Bitbucket: the provider service reads the
  integration itself, and the global `repo_host` role is the stored default. Rows would be a second copy of a record
  that is going away.
- `move-git` takes the own http(s) credential off a repo the new host serves (the secret stays in the vault): with it
  the repo would stay a generic remote without pull requests and protection. The dry run names it. SSH keys stay.
- An integration limited to some projects cannot be the default: a new project is none of them.
- The move's dry run is open to controllers by the route's `dryRunScopes`; the move stays the owner's.
- An import whose archived host is here but disabled or limited links the repos by URL only. The host is not even kept as
  a pending one: a limited integration's credential would then serve a project it does not allow.
- The Git tab lists each host as one row with the integration dialog; the provider-only dialog is gone.

### 2027-01-02 — Repository settings: the host is the truth, each setting has its own outcome (VM-3118, VM-3188)

- VibeMachine stores no copy of a repo's settings and does not reconcile them: a change is a one-time act on the named
  settings, and what someone sets at the host by hand stays.
- A refusal by the host is a result (200, `refused` with the reason), not an error: the other settings are applied. No
  rollback: undoing what worked would need the same rights and could fail halfway.
- `repos.edit` changes them, as it creates repos; only making a repo public asks the owner, like a new public repo
  (VM-3117), and is skipped by the same `allow_approvals` preset.

### 2027-01-02 — The GitHub test asks for every permission the agent ops use (agent decision, VM-3184)

- A git-only GitHub integration reports the issue capabilities too, as its ops read and comment issues. They stay
  optional: a missing one is named by the test but raises no inbox item and does not degrade the integration.
- `Actions: write` is asked with a workflow dispatch without its required `ref`, at a real workflow. In a repo without
  one it is listed as not tested: an unknown workflow's 404 would not tell a missing permission from a missing workflow.

### 2027-01-02 — Publishing to another repository is a pipeline step that waits for the owner (agent decision, VM-3119)

- A step kind `publish` instead of a record of its own: triggers, several targets, logs, reruns and the CI wait exist in
  pipelines already.
- Its card uses the owner-only gate `pipeline`, not `push_public`: runs may file `push_public` and it can be switched
  off, while a publish must always ask, after the scan and with the exact commit.
- The run waits without a job or a checkout. The approved commit is kept on the master, so nothing is built
  again between the approval and the push.
- "Made by VibeMachine" means a commit recorded in `pipeline_publishes`, never judged by its author: anyone can write that
  name. After a restored backup the newest publishes may count as foreign, and the step asks.
- The owner can go on above foreign commits; they stay in the history. There is no option to overwrite them.
- A known secret in the export blocks, although the diff would show it masked: the push would not be.
- Following a release works on GitHub only, as `wait_ci` does; other hosts get the push and the tag.

### 2027-01-02 — Repository settings of GitLab, Bitbucket, Gitea and Forgejo (agent decision, VM-3190)

- A setting is mapped only where the host has the same switch. GitLab's one merge method is not presented as three
  switches, and branch protections are not presented as rulesets: both show as unsupported with the reason.
- Gitea and Forgejo take a repo's openness from its owner. `public` below a private organisation would open the repo to
  that organisation and not be what was asked for, so the adapter refuses it first. `limited` counts as `internal`.
- GitLab shows a maintainer the value of a masked variable; VibeMachine drops it when it reads the list.
- A CI secret and a CI variable of one name are never converted into each other: that could make a secret readable.
- Checked live: Gitea 1.22 and 1.24, Forgejo 9. The fixtures of GitLab and Bitbucket are scripted from their
  documentation, not recorded. Bitbucket does not document that a `PUT` with a few fields keeps the others; assumed.

### 2027-01-02 — CI secrets, variables and rulesets in the repository settings (agent decision, VM-3189)

- A controller that fills a CI secret from the vault waits for the owner, also for a secret of its own project: whoever can
  push a workflow to that repo can print the value, so it leaves the reach of the vault's rules. Removing one does not ask.
- A missing or foreign vault secret refuses the whole request before anything is sent: it is the caller's mistake, not the
  host's refusal. The error does not repeat the given name, which may be a value pasted by mistake.
- Rulesets are matched by name, and fields left out stay as they are at the host; only the list of rules is replaced.
  Deleting a ruleset is not offered: an import that lacks one must not remove protection.
- New dependency `libsodium-wrappers` (ISC): GitHub takes secrets only as a libsodium sealed box, and Node's crypto has
  neither XSalsa20 nor BLAKE2b with a chosen length. It is loaded on first use.
- A GitHub App now shows `Variables: write` and `Secrets: write` among the permissions it may lack.

### 2027-01-02 — Git hosts are integrations only (owner request, VM-3179)

- Owner: the old git providers layer goes away now that every git integration can do its work. This lifts "old tables are not
  dropped" (2026-12-06, VM-819) for `git_providers`; the infrastructure backup before the migration is the way back.
- `vibem git provider …` and `/git/providers` stay as thin aliases onto integrations until 0.6.0 and 2027-02-04: the
  deprecation policy (COMPATIBILITY.md) promises that date, and its guard test holds it (agent).
- A disabled integration that still hosts a project is enabled by the migration, with a notice: the old record hosted
  regardless of that switch, so leaving it off would stop the project's clones and merges (agent).
- The default host is the global role `repo_host`, which may name `none`. A host limited to some projects cannot be the
  default (agent).

### 2027-01-02 — The WIP commit of a lost host run runs in the host runtime (VM-2897)

It always took a run-image container, so on a machine without Docker uncommitted work was never saved. A host run's
commit now runs where the run did: a short unit as the run's user, hooks off, still never in the node process. This
replaces the extra try "as soon as Docker answers" of VM-2494. The unit is `vibem-run-<id>-commit`, because units are
named after the run: under the session's own name a node that dies during the commit would re-adopt it as the session.
Docker runs keep their container. State files of nodes before VM-2494 do not say where the run ran and count as Docker.

### 2027-01-02 — A serial number that two devices share counts with the USB port (agent decision, VM-3109)

- Nodes report the port of every USB device. The master goes by port only for a serial number it has seen on two devices
  at once, so a device with a serial number of its own keeps its record at every port.
- This stays so after one of them is unplugged: the one that is left could be either, and a label with its exposure must
  not move on a guess. The price is that such a device is new, and not exposed, at another port.
- No list of known placeholder serial numbers: it would never be complete, and a single handheld would lose its record
  at every other port.
- The mark covers all functions with the serial number (USB device, disk, serial port), since a second device's disk may
  show up later than the device itself.

### 2027-01-02 — The parts of one USB device count only when it has several (agent decision, VM-3202)

- Nodes report the interface (disks: and the LUN) of every USB disk and serial port. The master puts it into the identity
  only for a device that showed two parts of one kind at once, so a device with one part keeps its record when its
  interface number changes (a phone that switches its USB mode).
- A record from before stays with the part under its `/dev` name while connected, since that is the one runs got; an
  unplugged one goes to the first part.
