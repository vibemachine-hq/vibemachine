# VibeMachine — API and CLI

REST over HTTP (JSON), prefix `/api/v1`. Events over WebSocket `/api/v1/events`. Node channel `/api/v1/nodes/ws`.
Schemas: zod in `packages/shared` → OpenAPI at `/api/v1/openapi.json`. Every endpoint lists its allowed token scopes:
**O** owner, **C** controller (project or global), **R** run (own project only), **N** node.

The CLI `vibem` mirrors the API 1:1 (`vibem <resource> <action>`); default output is compact text designed for agents
(one line per item, only key fields); `--json` for full objects. `VIBEM_API` and `VIBEM_TOKEN` come from env (runs and
controllers get them automatically). Inside a run, `--project` defaults to the run's project.
CLI details (task 193): settings come from env (`VIBEM_API`, `VIBEM_TOKEN`, `VIBEM_PROJECT`), then the config file
(`$VIBEM_CONFIG`, default `~/.config/vibem/config.json`, 0600), then `http://localhost:3100`; `--api` overrides.
`vibem login` reads the owner password from stdin, creates an owner token `vibem-cli@<host>` and stores it;
`vibem logout` revokes it. Without the password, inside the master container: `vibem-master reset-password` (stdin) and
`vibem-master token create [--name N] [--scope S]` (SPEC §12 local recovery; task 264). Every invocation sends one `X-Request-Id` and a W3C `traceparent`; each POST carries an
`Idempotency-Key` that is reused when the CLI retries (network failure, 502–504; at most 2 retries). Write commands
take `--if-version <n>` (If-Match; a conflict prints the current version). List commands take `--limit`, `--cursor`,
`--all` (follow `next_cursor`), `--fields a,b` and repeatable `--filter field[op]=value` (`field=value` = `eq`); the
next cursor is printed on stderr. Exit codes: 0 ok, 1 error from the master or network, 2 usage error.

## Conventions
- Route definitions (method, path, scopes, zod schemas) live in `packages/shared/src/api/routes.ts`; the master
  registers routes from them, `buildOpenApi()` generates the OpenAPI 3.1 document and `createClient()` (typed client,
  used by CLI and web) is derived from them. Paths use `:param`, relative to `/api/v1`.
- Lists (SPEC §17.21, `packages/shared/src/api/list.ts`) return `{items: [...], next_cursor}` and all take:
  - `?limit=` 1–500 (default 100 for the owner, **25** for run and controller tokens) and `?cursor=` (the previous
    page's `next_cursor`; `null` on the last page). Pagination is keyset over a stable sort (tasks by key number,
    projects/tokens by creation, secrets by name, history newest version first, activity newest seq first), so
    items inserted or deleted while paging never shift a page. A malformed cursor → 400.
  - `?filter[<field>]=<value>` and `?filter[<field>][<op>]=<value>` on the fields each list declares (OpenAPI
    `filter` deepObject parameter). Operators by field kind: text `eq|ne|contains` (case-insensitive substring),
    enums/booleans `eq|ne`, numbers/timestamps `eq|ne|gt|gte|lt|lte`, arrays `eq` (any element) / `ne` (no
    element). A comma-separated `eq`/`ne` value means any of the values; `null` matches null. Unknown field,
    unsupported operator or a value of the wrong type → 400 `validation_failed`. Endpoint shorthands (`?status=`,
    `?label=`, `?q=`, …) keep working and combine with `filter`. The activity log pages in the database and takes
    only its shorthands.
  - `?fields=a,b,c` projects every item to the listed top-level fields (unknown field → 400) — compact output for
    agents. The typed client skips response validation for projected lists.
- Creates return **201** with the object; deletes and fire-and-forget actions return
  **200** `{ok: true}`. Bodies whose fields are all optional may be omitted (the master treats a missing body as `{}`).
- `:id` of a project accepts its ULID or slug; `:id` of a task accepts its ULID or key (`SM-123`); task
  references in paths and bodies (`depends_on`, `parent_id`, `ref_task`, `task_ids`) are case-insensitive (`sm-123`).
- Auth: owner session cookie (web UI; 48 h sliding, at most 30 days), a trusted single address (SPEC §12), or `Authorization: Bearer <secret>` with an API token
  (secrets start with `vbm_`). A bearer header always takes precedence and is never widened; an unknown/expired token
  → 401. Scope not allowed → 403 `forbidden`; controller:<project> and run tokens reaching another project's object
  (path `:id`, `?project=`, body `project_id`) → 403, a missing object → 404.
- Browser checks (requests without a bearer token, incl. WebSocket upgrades): an `Origin` header other than the
  master's own origin or a `VIBEM_ALLOWED_ORIGINS` entry → 403 `forbidden` (`Origin: null` included); no `Origin` →
  not checked. Trusted-network access is granted only when `Host` is an IP literal, `localhost` or a
  `VIBEM_PUBLIC_HOSTS` name (otherwise the request is anonymous). A session whose expiry slides gets a fresh
  `Set-Cookie: vibem_session` (Max-Age 30 d).
- Free-text limits (→ 400 `validation_failed`): names (project, token) ≤ 100 chars, titles (task, milestone, inbox,
  memory) ≤ 200, bodies (descriptions, acceptance items, notes, comments, context, handoff, assumptions) ≤ 65 536,
  labels (task labels, requirement label keys/values, device names, inbox option keys, defaults, gates and answer
  options) ≤ 50 chars and ≤ 50 per task, inbox option labels ≤ 200, option descriptions and answer texts are bodies,
  ≤ 50 options per inbox item, model names ≤ 100.
  Names, titles, labels and model names must not contain control characters (C0 incl. CR/LF/ESC/NUL, DEL, C1,
  U+2028/2029) or bidi controls (U+202A–202E, U+2066–2069); bodies allow tab, LF and CR only.
- Token creation returns the secret once: `{token, secret}`. Scopes: `owner`, `controller:global`,
  `controller:<project id|slug>` (stored as the ULID), `run:<id>` (dies when the run ends), `node:<id>`, `join`. `GET tasks/next` returns `{task | null, answers}`.
- Scope letters map to `owner` (O), `controller` / `global_controller` (C), `run` (R), `node` (N), `public` (any).
- Optimistic concurrency (SPEC §17.1): every mutable entity has an integer `version` (1 on create, +1 on every
  change, also when a change is a side effect, e.g. a deleted dependency). Single-entity responses carry
  `ETag: "<version>"` (lists don't; their items have `version`). PATCH/PUT, state actions, handoff/assumptions,
  DELETE and secret replace accept `If-Match` (`"3"`, `W/"3"`, `3`, a comma list, or `*` = no check; malformed → 400):
  a stale version → **409 `version_conflict`** with `error.details.current` = the current entity and its `ETag`.
  Without `If-Match` the write applies (last writer wins). Bulk ops take `expected_version` per update/delete/action
  op (stale → that op fails with `version_conflict`). `If-Match` on `POST /secrets` requires the secret to exist
  (missing → 404). Typed client: `RequestOptions.ifVersion`; CLI `--if-version <n>`; MCP `expected_version`.
- Idempotency (SPEC §17.2): every authenticated POST accepts `Idempotency-Key` (1–255 visible ASCII chars, else
  400). The first **successful** response is stored per credential (API token, or the owner for session/trusted
  access) + key for 24 h; a retry with the same method, path and body (key order irrelevant) gets the stored status
  and body plus `Idempotent-Replayed: true`; the key with a different request → **422 `idempotency_mismatch`**; a
  duplicate while the first is still running → 409 `conflict`. Failed requests are not stored. Exception:
  `POST /tokens` ignores the header (its response holds a one-time secret that is never stored). Typed client:
  `RequestOptions.idempotencyKey`, or `idempotencyKeys: 'auto'` (one random key per call); the CLI/MCP send one key
  per invocation and reuse it on their retries.
- Guards (SPEC §17.19): every authenticated request takes a token from its credential's bucket
  (`guards.rate.{run,controller,owner}`: `per_minute` refill, `burst` size) → **429 `rate_limited`** with
  `Retry-After`. Run tokens also count per run: every request (`api_calls`), task creates (incl. bulk create ops),
  inbox items, prompt edits and memory entries against `guards.run.<mode>` (`guards.controller` for controller/chat
  runs); the first excess → **429 `guard_exceeded`** (`details: {guard, limit, count}`), the run is stopped
  (`reason: guard`, its token dies) and a `blocked` inbox item lists the counts and the last requests.
- Correlation (SPEC §17.9): every response carries `X-Request-Id` (a well-formed incoming one — `[A-Za-z0-9._:-]`,
  ≤ 128 chars — is kept, otherwise `req-<hex>`) and a W3C `traceparent` (the caller's trace id is continued when
  its `traceparent` is valid, with the master's own span id). Log lines carry `request_id`, `trace_id` and, where
  known, `project_id`, `task_id`, `run_id`, `node_id`; stored events (`GET /activity`) have the same fields and
  WebSocket envelopes `request_id`/`trace_id`. The CLI/MCP and nodes send `traceparent` + `X-Request-Id` so one
  trace spans CLI → master → node.
- **Browser security headers** (task 241) on every response: `X-Frame-Options: DENY`,
  `Content-Security-Policy: frame-ancestors 'none'` (the full CSP arrives with the web UI), `X-Content-Type-Options:
  nosniff`, `Referrer-Policy: same-origin`.

## Projects
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /projects | O C | `vibem project ls` |
| POST | /projects `{name, description?, repos?, template?, key_prefix?, git_provider?}` (`git_provider`: owner only, default = the default provider; `Project.git_provider` records it, task 411) | O C(global) | `vibem project new <name> [--git-provider p]` |
| GET | /projects/:id | O C R | `vibem project show` |
| PATCH | /projects/:id `{name, description, priority, definition_of_done}` (`git_provider` → 400: a project keeps its provider, task 415) | O C | `vibem project set` |
| POST | /projects/:id/pause · /resume · /archive · /done | O C | `vibem project pause|resume|archive` |
| GET / PATCH | /projects/:id/config (`?effective=1&explain=1`) → ConfigDocument; a controller patch touching the owner-only security keys `gates`, `gate_hooks`, `packages.agent_policy`, `network`, `run_as`, `docker_in_run`, or removing a runtime-mapped `prompt_builder.<mode>.forbid` value (`network`, `sudo`, `system_packages`; adding stays allowed) → 403 (tasks 306, 312) unless the owner's danger switch `controllers.allow_security_changes` is on in the layers being changed; `controllers.*` is never writable by controllers, and a plain patch may only turn a switch off (turning on → 403, use `/config/danger`) | O C, R read | `vibem config get|set` |
| GET / POST / PATCH / DELETE | /projects/:id/repos[/:repo] (`:repo` = name, case-insensitive, or ULID). `remote`: http(s) or ssh URL (no password), `user@host:path`, or a provider ref `gitea:owner/repo`; local paths, `file://` and `<transport>::` helpers → 400. `credential` (task 332): vault secret with the credential of a **generic** http(s) remote not hosted by the git provider — `user:password` or a bare token (username `git`); the repo is not provisioned, gets no provider token, and only the node uses the credential (mirror fetch, run-branch push; never in the run container: use a secret **not** scoped to the project, scoped secrets are run env). 404 unknown secret, 400 without a remote or on an ssh remote (deploy keys, task 323) and for the projects' deploy-key secrets `VIBEM_DEPLOY_KEY_*` (also as mirror credentials, task 344); `null` clears it. Setting a `credential` (also in `POST /projects` repos) and changing the `remote` of an existing repo are **owner only** (403 for controllers, task 337); controllers may clear a credential. Adding a repo whose remote the project's git provider hosts (or a provider ref `gitea:…`) is **owner only** too (403 for controllers, also in `POST /projects` repos, task 414); read-only `provider_access` tells whether runs get provider tokens/merges for the repo (provisioned or owner-set remote) | O C | `mirrors[{name, url, credential, auto}]` (task 335, **owner only** — 403 for controllers): push-only http(s) mirror remotes; `credential` a vault secret (404 unknown), `auto` pushes `merge_to` after every merge VibeMachine did — through a `push_public` approval item ("Push <repo> <branch> to mirror <name>", one open per mirror/branch; approving queues the push of the branch as it is then) when that gate is in the project's gates, else at once. Events `repo.mirrored {repo_id, repo, mirror, branch, sha}` | O C | `vibem repo ls|add|set|rm` (`--credential NAME`, `set --no-credential`, `set --mirror name=url[,credential=S][,auto]` (repeatable, replaces), `set --no-mirrors`) |
| GET / POST | /git/:name.git/info/refs · /git-upload-pack · /git-receive-pack (outside `/api/v1`) — smart HTTP of the built-in git provider (task 322, `VIBEM_GIT_PROVIDER=builtin`, the default of the images): HTTP Basic, password = an owner API token (all repos, protected branches included) or a run's scoped git token (`VIBEM_GIT_TOKEN` read / node push token write, only its project's repos); 401 without credentials, 404 for unknown or not granted repos, pushes to `main`/`merge_to` by run tokens refused by the pre-receive hook | O, run git tokens | `git clone http://x:<token>@<master>/git/<slug>-<repo>.git` |
| GET / POST | /projects/:id/deploy-key · /deploy-key/rotate → `DeployKey {project_id, public_key, fingerprint, created_at}` — the project's SSH deploy key (task 323): ed25519, generated on first use, private part only in the vault (unscoped secret `VIBEM_DEPLOY_KEY_<project id>`, sent to the run's node with the pinned host keys, never to the container); add `public_key` on every SSH remote; rotate = new pair (owner) | O C (rotate O) | `vibem git key show` · `vibem git key rotate` |
| GET | /git/provider → `GitProviderInfo {kind, ok, url, owner, version, error, capabilities {repos, scoped_tokens, pull_requests, branch_protection, merge, push_events}, poll_minutes}` — the master's **default** git provider (SPEC §17.33, task 324; `push_events` false = generic remotes are polled every `git.poll_minutes`) | O C | — (UI: Settings › Git) |
| GET | /git/providers + list conventions (filters `name`, `kind`, `is_default`) → `GitProviderEntry {name, version, kind (builtin\|gitea\|none\|plugin), url, owner, token_secret, is_default, env, projects, capabilities, error, created_at, updated_at}` (`error`: why a stored provider cannot be used on this master, e.g. a row with an invalid URL — listed, never a 500; null = fine, task 415) — configured providers (decision 59, task 411): `none`, `builtin` and the env Gitea are seeded at start (`env: true`, changed through env vars only), owners add Gitea instances; `VIBEM_GIT_PROVIDER` is the default on a fresh install, then the stored default wins | O C | `vibem git provider ls` |
| POST | /git/providers `GitProviderCreate {name, kind: gitea, url, owner?, token_secret}` → 201; 409 `exists`; `url` http(s) without user/password (400, task 415) | O | `vibem git provider add <name> --url u --token-secret S [--owner org] [--default]` |
| PATCH | /git/providers/:name `{url?, owner?, token_secret?}` (If-Match; env providers 409) | O | `vibem git provider set <name> [--url] [--owner] [--token-secret]` |
| DELETE | /git/providers/:name (409 for env providers, the default, or while projects use it) | O | `vibem git provider rm <name>` |
| POST | /git/providers/:name/test → `GitProviderInfo` (reachability, version, capabilities) | O | `vibem git provider test <name>` |
| POST | /git/providers/:name/default → the entry: new projects are hosted there; existing projects keep theirs | O | `vibem git provider default <name>` |
| POST | /git/test `{remote, credential?}` → `GitRemoteTestResult {ok, branches[≤50], heads, error}` — `git ls-remote --heads` of an http(s) remote from the master, anonymously or with a vault secret (`user:password` or a token); a failed connect is `ok: false` with git's message (the credential masked); 400 ssh remotes (checked on a project's first run with its deploy key) and deploy-key secrets, 404 unknown secret (task 324) | O | — (UI: Settings › Git) |
| GET / POST / DELETE | /known-hosts · /known-hosts/:host/accept · /known-hosts/:host (`:host` = `host` or `[host]:port`, URL-encoded) → `{items: KnownHost[]}` / `KnownHost {host, keys, fingerprints, pending_keys, pending_fingerprints, pinned_at, changed_at}` — pinned SSH host keys (task 323): pinned by `ssh-keyscan` on the first run that needs the host; a changed key stays pending (git over SSH to it fails) with an urgent inbox decision (accept / keep); accept pins it (409 nothing pending, 404 unknown host); delete forgets the host (re-pinned on the next run). Events `known_host.pinned`, `known_host.changed` | O | `vibem git known-hosts ls\|accept <host>\|rm <host>` |
| POST | /projects/:id/repos/:repo/mirrors/:mirror/push `{branch?}` → 202 `JobAccepted` — the `mirror_push` master job (task 335): fetches the branch (default `merge_to`) from the repo's remote with its credential (generic) or the git provider's identity into `<data>/mirror-cache/<repo id>.git` and pushes it to the mirror without force; 404 unknown mirror | O | `vibem repo push-mirror <repo> <mirror> [--branch b]` |
| GET | /projects/:id/prompts (effective: own + inherited global ones it does not override, `scope` tells which; task 303) · /prompts/:name (`?version=&history=1`) | O C R | `vibem prompt ls [-p p]` · `vibem prompt show` |
| GET | /projects/:id/harness?mode=dev\|test\|merge · /harness?mode= (global) → `PromptPreview {mode, project_id, text, tokens, base: {scope, version}\|null, blocks[{id, tokens, text, sources[{path, source}]}], context[{name: dynamic\|repo_map\|code_search, budget_tokens, where: master\|node, path, source}]}` — the assembled harness from the prompt builder options (config `prompt_builder`, task 142) | O C R (global: O C) | `vibem prompt preview [-m mode] [--blocks] [-p p\|--global]` |
| POST | /projects/:id/harness/preview · /harness/preview `HarnessDraft {mode, prompt_builder (object\|null)}` → `PromptPreview` — the harness as it would be with a draft `prompt_builder` replacing the edited layer's (project, or global); nothing is saved; an invalid draft → 400 with the field (task 143, the prompt builder UI's live preview) | O C | — (UI: Settings › Prompts) |
| PUT | /projects/:id/prompts/:name `{body, agent_editable?}` | O C, R if agent_editable | `vibem prompt edit` |
| POST | /projects/:id/prompts/:name/revert `{version}` | O C | `vibem prompt revert` |

- Prompts (SPEC §4.11): names are `[a-z0-9][a-z0-9._-]{0,63}`; `PUT` creates the prompt or appends a version when
  the body changes (same body → unchanged; a flag-only change adds no version) with a unified diff against the
  previous version and the author; `version` is the If-Match version. `GET …/prompts/:name` falls back to the global
  prompt of that name (`scope: global`); `?version=N` returns that version's body with `version: N` and `updated_at` of that version, `?history=1` adds `versions` (newest
  first). Runs may only `PUT` an existing project prompt with `agent_editable: true` and never change the flag (403);
  global prompts are never agent-editable (400). `revert` appends a version with the old body (no-op when equal; 404
  unknown version). Every change is a `prompt.changed` event `{prompt, version, author, reverted_from?}` and counts
  against the run guard `prompt_edits`. The harness prompts `dev`, `test`, `merge`, `controller` are seeded as global
  prompts (author `system`) when missing.
- `POST /projects`: 201 with the project; 400 for an unknown `template` or invalid `repos` (names, paths — no `.git`
  segment, not under `.vibemachine/`, no path equal to/inside another repo path, case-insensitive —, two
  workspace repos, reference repo without remote); 409 when `key_prefix` is taken or a remote repo with the derived
  name already exists; 503 `unavailable` when the git provider fails (nothing is left behind). Slug/repo rules: SPEC
  §4.1. Project controllers list/see only their project; status actions → 409 `invalid_transition` when not allowed.
- Config (SPEC §5): `GET` returns a ConfigDocument `{layer: global|project, project_id, data (this layer's
  overrides), version, updated_at, effective? (with ?effective=1: defaults → global → project merged), explain? (with
  ?explain=1: `[{path, value, source: default|global|project, overridden: [{source, value}]}]` per leaf)}`. `PATCH`
  takes a JSON Merge Patch (RFC 7396) of the overrides: objects merge, `null` removes a key (falls back to the lower
  layer), arrays/scalars replace; objects left empty are dropped (label maps under `placement.*.require|prefer` keep
  an explicit `{}`). The result is validated on its own and as part of the effective config → 400
  `validation_failed` with `details[].path` like `body.modes.dev.efort` ("unknown key"). `If-Match`: the global
  config row version (0 before the first write) or the project version; ETag likewise. A change writes entity
  history (`config`/`global` or the project) and a `config.changed` event `{layer, paths}`; a no-op patch changes
  nothing.
- Repos (SPEC §4.2): list = workspace repo first, then by name. `POST` `{name, role? (code|reference; default code),
  remote?, path? (default = name), default_branch?, readonly?, push_allow?, push_deny?, agent_branch_pattern?,
  merge_to?}` → 201; the same rules as on project creation (400: second workspace repo, bad name, path not relative /
  with `.git` / in `.vibemachine/` / equal to or nested in another repo path, name ending in `.git`/`.wiki`/`.rss`/
  `.atom`, reference repo without remote; 409: name taken). A code repo without `remote` is created in the git
  provider as `<slug>-<name>`, or `<slug>-<name>-<hash6>` when that name is taken (409 when both are taken / 503
  provider down — nothing is left behind); without a provider it stays without a remote. Branch names follow git
  ref rules; `agent_branch_pattern` must contain `{run}`. `PATCH` (role is immutable; the workspace repo stays at
  ".") and `DELETE` honour `If-Match`; `DELETE` keeps the remote repository and refuses the workspace repo (409).
  Events `repo.created|updated|deleted`; `repo.pushed {repo_id, repo, branch, before, after}` when polling a generic
  remote (task 334, every `git.poll_minutes`, default 5, 0 = off) finds a branch moved, created or deleted outside
  VibeMachine (run branches and VibeMachine's own merges are not reported).

## Tasks and milestones
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /projects/:id/tasks `?status&source&mode&milestone&label&q` | O C R | `vibem task ls` |
| GET | /projects/:id/tasks/next `?mode=dev\|test\|merge` (run tokens: their run's mode, another → 403; else default dev) → `{task \| null, answers}` (answered inbox items linked to the task). For a run token the run's own unfinished task comes first (its `--task`, or one it started: dev/merge `ready\|in_progress`, test also `review`); every task action of a run adds the task to `run.task_ids` (task 301) | R C | `vibem next` (compact text: task + acceptance + handoff + answers, `formatTaskNext` in shared) |
| POST | /projects/:id/tasks | O C R | `vibem task add "<title>" [-d] [--acc …] [--dep …]` |
| GET | /tasks/:id | O C R | `vibem task show <key>` |
| PATCH | /tasks/:id | O C R | `vibem task set <key> …` |
| DELETE | /tasks/:id | O C | `vibem task rm <key>` |
| POST | /tasks/:id/start · /review · /verify · /done · /reject · /block · /reopen · /cancel | per rules¹ | `vibem task <action> <key> [-m note]` |
| POST | /tasks/:id/handoff `{text}` | R C | `vibem handoff <key> "<text>"` |
| POST | /tasks/:id/assumptions `{text}` | R | `vibem assume <key> "<text>"` |
| POST | /tasks/bulk `{ops:[…]}` | O C | `vibem task bulk [-f file.json] < file.json` (JSON `{ops}` or an array; create ops default to `--project`; exit 1 when an op failed) |
| GET/POST/PATCH/DELETE | /projects/:id/milestones[/:mid] (`:mid` = key `M1` or ULID; responses add `progress {total, done, cancelled, open}`; list by `order`, then key) | O C, R read | `vibem milestone ls\|show\|add\|set\|rm` |
| POST | /projects/:id/milestones/:mid/check `{passed, note?}` — acceptance check: passed sets `checked {at, by, note}`, failed clears it | O C, R (test runs) | `vibem milestone check <mid> --passed\|--failed [-m note]` |
| POST | /projects/:id/requests `{to_project, title, …, ref_task}` | R C O | `vibem request <project> "<title>" [-d] [--acc …] [-p prio] [--task KEY]` (or `--to <project> "<title>"`) |

¹ Dev runs: start, review, block, handoff. Test runs: verify, done, reject. Owner/controller: all.

- Cross-project requests (`POST /projects/:id/requests`, `:id` = the calling project; runs and project controllers
  only for their own project): creates a `request` task in `to_project` (slug or ULID; 404 unknown, 400 the same
  project, 409 archived/done) with `source: project:<from id>` and a description that names the caller; counts as a
  created task for the run guards. `ref_task` (a task of the calling project in `backlog|ready|in_progress`, else
  400/409) becomes `waiting` with `waiting_on` = the request id; the response is `{request, waiting}`. When the
  request becomes `done`, each waiting task goes back to `ready` with `Request <key> delivered: <note of the done/verify
  action, else the request's handoff>` prepended to its handoff; a cancelled or deleted request frees it the same way
  with a note.

- Status actions (SPEC §4.3): `start` ready → in_progress · `review` in_progress → review · `verify` review → done
  (or → verified + `approval` inbox item when `owner_review`) · `done` review|verified → done (test runs only from
  review without `owner_review`; owner/controller from any open status) · `reject` review|verified → ready,
  attempts+1, note becomes the handoff; at `max_attempts` → blocked + `blocked` inbox item · `block` → blocked +
  `blocked` inbox item (note = context) · `reopen` any other status (incl. backlog) → ready · `cancel` open → cancelled.
  Illegal move → 409 `invalid_transition`; action not allowed for the run's mode → 403 (merge/chat runs act like dev
  runs). Run-created tasks get `source: agent` (test runs: `test`) whatever the body says; only the owner may set
  `source: owner`. Runs may not change `owner_review`, `max_attempts`, `mode`, `model_override` or `requirements` of
  an existing task (403); on create they may not set `max_attempts` above the default 3 or a `model_override`.
- Inbox items follow their task: when a task leaves `blocked` (or is blocked again) its open `blocked` items, and
  when it leaves `verified` its open `approval` items, become `resolved` (`inbox.resolved` event) in the same
  transaction — at most one open `blocked` item per task.
- `depends_on` may reference tasks of any project (no self-dependency, no cycles → 400); `parent_id` and
  `milestone_id` must belong to the same project. Deleting a task removes it from other tasks' `depends_on` and
  detaches its subtasks; keys are never reused.
- `POST /tasks/bulk` (≤ 1000 ops): ops run in order and independently (`results[i].ok`, `error.code`); a create op
  may carry `ref` (alias, e.g. an external id) that other ops in the request use as `id`, `depends_on` or
  `parent_id`; dependencies on aliases created later are applied after all ops — if they fail, the created task is
  deleted again and the op reports `ok: false` (a failed op never leaves a task behind); a create op that asked for
  a rolled-back alias (`depends_on`/`parent_id`) is rolled back too with `dependency_failed`, and every remaining
  ok result shows the task as stored after the rollbacks. A `ref` repeated in one
  request → that op fails with `validation_failed`. Project controllers only reach their
  project (others → `not_found` per op).

## Runs
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /runs `?project&node&status&mode&since` (newest first; controller tokens: own project) | O C | `vibem run ls [--project] [--node] [--status] [--mode] [--since]` |
| GET | /runs/:id (a run token reads only its own run: 403 for siblings). `Run.stamps` (SPEC §17.7, task 156): `{vibem_version, node_version, cli_version, cli_source: tools\|image, image, host_fingerprint, prompt_hash, prompt_blocks[], options_hash, skills[], mcp[{name, revision, version, tools[]}], config_hash, model_reason, vibem_cli} (`model_reason`: why the run got its provider/model/effort, model policy task 175; `vibem_cli`: hash of the node's CLI bundle the run used, null = the run image's own vibem, task 302)` (hashes = 16 hex of sha256; `prompt_hash` masks the run's own id; `null` = unknown, e.g. runs from before) plus `image_digest`. `Run.resources {limits {cpus, memory_mb, pids, disk_gb}, requests {…}}` (task 212; null for older runs) | O C R(self) | `vibem run show <id>` |
| GET | /runs/stats `?group_by=f1[,f2…]&project&node&status&mode&provider&model&since` → `RunStats {group_by, groups[{key {field: value\|null}, runs, succeeded, failed, other, active, input, output, cost_usd}], total}`: runs grouped by 1–4 of `project_id, node_id, account_id, mode, status, provider, model, effort, image_digest, vibem_version, node_version, cli_version, image, prompt_hash, options_hash, config_hash` (largest groups first, ≤ 500); unknown field → 400 (task 156) | O C | `vibem run stats --by model[,cli_version…] [--project] [--node] [--status] [--mode] [--since]` |
| GET | /runs/:id/transcript `?format=normalized|raw&after_seq&limit` → `{run_id, format, items[{seq, at, events}|{seq, at, line}], last_seq, next_after_seq}` (normalised pages skip lines without events) | O C | `vibem run log <id> [--raw] [--after N]` |
| GET | /runs/:id/monitor → `RunMonitor {run_id, node_id, node_name, status, collected_at, container {id, name, state, memory_mb, memory_limit_mb, pids}\|null, processes[{pid, ppid, state, cpu_pct, rss_mb, elapsed_s, cmd, background}], ports[{port, address, pid}], previews[{port, path, mode: origin\|path}] (`origin`: `path` = `/api/v1/preview-open/<run>/<port>`, the run's own preview origin; `path`: the sandboxed `/api/v1/preview/<run>/<port>/` with `preview.host: off`, task 294), children[{id, name, image, state, kind}], agent {last_tool {name, at}\|null, subagent_calls, last_event_at}, error}`: a live snapshot from the run's node (node protocol 6 `run.monitor`; processes and listening ports read in the container's namespaces; `background` = left running on the container's init; CPU % since the previous snapshot within a minute, else lifetime average) merged with the transcript. A disconnected node answers 200 with empty live lists, `container: null` and `error` set (the transcript part still filled, task 355). 409 `run_not_active`, 409 `node_outdated \| node_unsupported`, 502 node-side failure (SPEC §17.29, task 183) | O C | `vibem run top <id>` |
| POST | /projects/:id/runs `{mode?, node?, task?}` → 201 `Run` (`queued`; task 267): `mode` forces the mode once; without it the mode is chosen by SPEC §6.2 (task 47; with `task`: merge task → merge, task in review → test, else dev; no work in any mode → dev; the reason is in the `run.queued` event `data.mode_reason`); provider/model/effort from the project's effective `modes.<mode>`, `as_root` from `run_as`, `task` = key or ULID of a task of the project; node = `node` (name or ULID) or the first `ready`, connected node accepting runs (disk) whose `limits_per_run_max` covers the run's `resources.limits` and whose allocatable minus the requests of its active runs covers `resources.requests` (task 212), with a usable account (§9, `AccountService.select`); 409 `{reason: no_placement, nodes[]}` lists why each node was refused, 409 for a paused/archived project; 409 `{reason: budget_exceeded}` while a daily budget holds the project (task 55); 409 `{reason: repo_without_remote, repos[]}` when a project repo has no remote (planned without a git provider, task 276); `run.queued` event. The run is then handed to its node (task 268) | O C | `vibem run start [-p\|--project p] [--mode test] [--node n] [--task KEY]` |
| GET | /projects/:id/next-mode → `NextModeView {mode: dev\|test\|merge\|null, reason, inputs {merge_work, dev_work, test_work, review, dev_runs_since_test, last_test_at, ever_tested, alternation}}` (`ever_tested` false: `last_test_at` is the first dev run's start, the counter base; task 303) — the mode a start without `mode` would get now (SPEC §6.2, task 47) | O C | `vibem run mode [--project p]` |
| POST | /runs/:id/stop `RunStopRequest {kill?}` · /takeover · /release — stop: a `queued` run (or one whose node is unreachable) ends `stopped` at once with `run.ended`; an active run is stopped by its node (interrupt + grace period, or with `kill: true` at once; a paused run is resumed first), which reports the exit (`reason` records who asked: `stopped by …` / `killed by …`); an ended run → 409 | O C | `vibem run stop [--kill]\|takeover\|release` |
| POST | /runs/:id/steer `RunSteerRequest {text (1–4000)}` → `Run`: a message into a **running** Claude session without takeover (node protocol 12 `run.steer`): written to the CLI's live stream-json input, seen by the agent at its next turn, recorded in the transcript as an owner event `{kind: owner, action: steer, text, by}` and audited as `run.steer {text}` (SPEC §17.29, task 316). 409 `not_running`, 409 for Codex runs (no live input) or a session that already finished its last turn, 400 empty text | O C | `vibem run steer <id> <text\|->` |
| POST | /runs/:id/control `RunControlAction {action: pause \| resume \| kill {pid ≥ 2, group?, signal? TERM\|KILL\|INT, grace_s? ≤ 120} \| stop_container {container} \| limits {cpus?, memory_mb?} \| time_limit {max_run_minutes}}` → `Run` with `control {paused_at, max_run_minutes, cpus, memory_mb}`: manual control of a **running** run on its node (node protocol 12 `run.control`; SPEC §17.29, task 184). `kill` signals a process (group) inside the run container as the run user, then KILL after the grace (default 5 s); `stop_container` only stops+removes a child container labelled with the run; `limits` = `docker update` within the node's `limits_per_run_max` (above → 400 `above_max`); `time_limit` counts from the run's start (already past → the run stops now). Every action is audited as event `run.control {action, state}`. 409 `not_running`, 409 with the node's message (no such process, not a child container, `node_unsupported`, node without control), 503 without nodes | O C | `vibem run pause\|resume <id>`, `vibem run kill <id> <pid> [--group] [--signal S] [--grace s]`, `vibem run stop-container <id> <container>`, `vibem run limit <id> [--cpus n] [--memory MB]`, `vibem run time <id> <minutes>` |
| GET | /projects/:id/controller → `Run`: the project's pinned controller session (its newest controller run that has not ended); 404 when there is none (task 76) | O | `vibem controller show [-p p]` |
| POST | /projects/:id/controller `RunInputRequest {text}` → `Run`: a message to the project controller — delivered to its running session, resuming an idle one, or starting a new interactive `controller` run with it (dev model/resources; session token scope `controller:<project>`, revoked when the session idles or ends; MCP servers of `mcp.controller` incl. the built-in `vibem` server with `vibem_mcp.tools.controller`). 409 `controller_starting` while its session starts | O | `vibem controller say <text\|-> [-p p]` |
| POST | /runs/:id/input `RunInputRequest {text (1–20000)}` → `Run`: a user message to a **controller/chat** session (task 360). `running` → delivered into the live session (node protocol 16 `run.input`); `idle` (let go after `INTERACTIVE_IDLE_MINUTES` = 30 without input, or its node process restarted) → resumed on its node: `run.start` with `resume_session` = the provider session id (`session_ref`, from the transcript's `session` event), the text as prompt and `transcript_after` = the last stored seq, so the run keeps its id, branch, worktree and transcript; the run is `starting` until the node reports it running. Audited as `run.input {text, resumed}`. 409 `not_interactive` (other modes), `not_running` (other states), `no_session`, `resume_failed` (node unreachable; the run stays idle) | O | `vibem run say <id> <text\|->` |
| POST | /runs/:id/summary `{text}` → `{ok}`: memory entry `run_summary` tagged `run:<id>` (+ mode) linked to the run's tasks; a rewrite supersedes the previous one. Only the run's own token (403 otherwise). After every run that started, the master writes a summary when the run wrote none (tag `generated`: outcome, commits, tasks, the final result text or last assistant messages from the transcript) and a handoff on each task the run had or changed that is still ready/in progress/blocked without a handoff since the run started (task 54) | R(self) | `vibem summary "<text>" [--run id]` (default `$VIBEM_RUN_ID`) |

| GET | /projects/:id/files/tree · /files/read · /files/search · /files/diff `?repo&ref\|run&path&q&base` → `FilesTree {commit, entries[{path, type: file\|dir\|link\|submodule, size, status?: A\|M\|D\|R\|?}], truncated, remote_head?: {branch, sha, checked_at}}` · `FilesRead {path, size, mime, encoding: utf8\|base64\|null, content, too_large, hint}` · `FilesSearch {names[], matches[{path, line, text}], truncated}` · `FilesDiff {base, head (commit or worktree), files[{path, status, additions, deletions}], patch, truncated}` — read-only file browser (SPEC §14.1, task 167) through node protocol 13 `files`: `repo` defaults to the workspace repo; `run` = that **active** run's live worktree (uncommitted and untracked changes, diff base = the commit its session started from), else `ref` (default the repo's default branch) of the repo mirror on the node of the project's latest run, then any other node of protocol ≥ 13 with a copy; diff base default `merge_to` (merge-base diff). Ref names resolve in the mirror as the remote branch (`refs/remotes/origin/<name>`), then a session branch (`refs/heads/<name>`, e.g. `vibem/run-<id>`), then as given (sha, tag, `origin/<b>`); the mirror is as fresh as its last fetch (before the latest session on that node) — `commit` tells which commit is shown; ref-mode trees of http(s) remotes also carry `remote_head`, the branch head the master reads with `git ls-remote` (the repo credential, else the hosted provider's identity; cached 60 s; absent for shas, ssh remotes or an unreachable remote), so a client can flag a stale copy (task 325). Text inline as utf8, png/jpg/gif/webp/pdf as base64, more than 2 MB or other binaries only a hint. 400 missing `path`/`q`, bad path (`..`) or ref; 404 unknown repo/ref/file or no node with a copy; 403 symlink out of the repo; 409 ended run (browse `ref=vibem/run-<id>`) or no capable node | O C | — (UI: Workbench · Files, task 168) |
## Chats and controllers
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /controller → `Run`: the **global controller**'s session (task 77; replaces the planned `/controllers/global`); 404 when there is none | O | `vibem controller show --global` |
| POST | /controller `RunInputRequest {text}` → `Run`: a message to the global controller — like `POST /projects/:id/controller`, in the master's **internal project** (`Project.internal`, created on first use as "Global controller", hidden from `GET /projects`; without a repo-hosting git provider it has no repos and its sessions run in a local scratch workspace — an empty git repo with no remote, nothing pushed): session token scope `controller:global`, no `VIBEM_PROJECT`, the vibem MCP tool set `vibem_mcp.tools.global_controller`, harness = the internal project's `controller` prompt, else the built-in global harness (proposal → owner OK → setup of new projects) | O | `vibem controller say <text\|-> --global` |
| POST | /controllers/:id/message `{text, attachments?}` | O | — |
| POST | /projects/:id/controller/refresh · /controller/refresh → `Run` (the old session, `stopped` or stopping): refresh the project's / the global controller (task 78; replaces the planned `/controllers/:id/refresh`) — writes the session's refresh summary (`run_summary`, tags `controller`, `refresh`), ends it (`run.refreshed` event), the next message starts a fresh session with the summary in its prompt; 404 without a session, 409 `controller_starting` while it starts. Automatic on the next message once an idle session's context reached `controller.refresh_after_tokens` | O | `vibem controller refresh [-p <project>\|--global]` |
| POST | /projects/:id/chats `ChatStart {text (1–20000), provider?, model?, effort?, node?}` → `Run` (201, mode `chat`, `starting`): a manual chat (task 80) opened with its first message on its own branch `vibem/chat-<run id>`; without provider/model/effort the dev profile (model policy) decides, another provider than the dev profile's takes `model_policy.providers.<provider>` unless `model` is given (a model of the other provider is replaced). Messages: `POST /runs/:id/input`; end: `POST /runs/:id/stop` (what it pushed merges into `merge_to` like a run, also for an idle chat); list: `GET /runs?project_id=<id>&mode=chat` (replaces the planned `GET /projects/:id/chats` and `/chats/:id/message · /stop`) | O | `vibem chat new <text\|-> [-p] [--provider] [--model] [--effort] [--node]`; `vibem run say\|stop <id>`, `vibem run ls --mode chat` |

## Inbox, activity
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /inbox `?status&project (slug, ULID or global)&type&urgency&mine` + list conventions (newest first) | O C, R(own items) | `vibem inbox ls` / `vibem inbox mine` |
| GET | /inbox/:id | O C, R(own items) | `vibem inbox show <id>` |
| POST | /inbox/:id/messages `{text}` — append to the thread | O C, R(own items) | `vibem inbox say <id> "…"` |
| POST | /inbox `{type, title, context, options, default, urgency, blocking, task_ids, auto_resolve_after}` | O C R | `vibem ask "<q>" --opt a="…" --opt b="…" --default a [--blocking] [--urgent\|--low] [--task K]… [--auto-resolve 30m\|2h\|1d\|never] [-c ctx]` |
| POST | /inbox (type=proposal) | C R | `vibem propose "<title>" -d …` |
| POST | /inbox (type=approval, gate) — the gate must be in the effective config `gates` (400 `unknown gate …` otherwise; `package_install` is internal: 400). Owner approval runs the project's `gate_hooks.<gate>` webhook as master job `gate_action` (POST JSON `{event: gate.approved, gate, delivery, project, item, approval, run_id, tasks, sent_at}`, `X-VibeMachine-Signature: sha256=<HMAC of the body with vault secret gate_hooks.<gate>.secret>`, timeout `timeout_seconds` default 30, one attempt; outcome noted in the item thread, failure = failed job) (task 53) | R C | `vibem approve-request <gate> "<what>" [-d text] [--no-wait] [--timeout s]` (options approve/reject; waits for the answer, default 3600 s: exit 0 approved, 1 rejected/dismissed/timeout) |
| POST | /inbox/:id/answer `{option?, text?}`; approvals (gated actions: package_install, deploy, …) only by the owner — 403 for controllers, which may `inbox say` (task 306) | O, C (not approvals) | `vibem inbox answer <id> [option] [-m text]` |
| POST | /inbox/:id/resolve | O C | `vibem inbox resolve <id>` |
| POST | /inbox/:id/discuss → `InboxDiscussResult {ok, run_id}` — notes the request in the item's thread (`inbox.discuss`); from the **owner** it also sends the item (type, title, context, options with the default, the recent thread, how to answer) as a message to the project controller — global items: the global controller — starting, resuming or reaching its session (`run_id`; errors of starting it, e.g. 409 no node, are returned). The controller answers it only on the owner's instruction (task 79) | O C | `vibem inbox discuss <id>` |

- Create: runs may create `question|decision|approval|proposal|blocked`, owner/controllers also `owner_task`;
  `limit`/`node` items come from the runtime (403). Run/controller items belong to their project; `task_ids` (ULIDs
  or keys) must be tasks of the item's project (400); option keys unique. `blocked` items are blocking by default.
- Blocking items set their linked tasks to `blocked` (the item is the reason: no second `blocked` item). Answering
  or resolving moves a task back to `ready` once no other open blocking item holds it; answered items linked to a
  task are returned by `tasks/next` (`answers`).
- Non-blocking question with a `default`: the default is recorded as an assumption on the linked tasks, which keep
  their status. Answering with the default option (no text) resolves the item; any other answer creates a follow-up
  task "Revisit assumption: …" (chore, P1, label `assumption`).
- Approvals without a gate (owner review of a `verified` task): option `approve` → task `done`, otherwise `reject`
  (back to `ready`, attempts + 1, the text as rejection note); the item is resolved.
- Auto-resolve (SPEC §17.24): an item with a `default` gets `auto_resolve_after` (minutes; omitted = config
  `inbox.auto_resolve_minutes.<type>.<urgency>`, `null` = never; 400 without a default or on a gated approval —
  approvals never auto-resolve) and `auto_resolve_at`. Quiet hours (`schedule.quiet_hours` in the owner timezone
  `schedule.timezone`, null = the master host's zone) pause the countdown when `inbox.pause_in_quiet_hours` is set.
  The master sweeps every minute: the default is applied as answer `{option: default, by: "auto"}` (`inbox.answered`
  event), blocking items release their tasks, and the item becomes `expired` (listed with `?status=expired` for
  review). Answering an expired item with the default (no text) resolves it, any other answer is recorded and creates
  a "Revisit assumption" task; `resolve` dismisses it.
- Answer: option must be one of the item's options (400); only `open` items (else 409); `If-Match` on answer and
  resolve. Events `inbox.created|answered|resolved|message|discuss`.
| GET | /activity `?project&type&since&until&actor&limit&cursor` (`before_seq` = older spelling of the cursor; `actor` = an exact actor or its kind — `controller` matches `controller:*`; task 385) | O C | `vibem activity` |

- `/activity`: newest first; `type` = comma list of types or prefixes (`task` = `task` + `task.*`); `since` = ISO
  timestamp (`ts >= since`); `limit` 1–500 (default 100, 25 for controllers); `next_cursor` pages backwards. Project controllers see only
  their project (another `?project` → 403). Audit entries (`actor` = `owner`, `controller:<id|global>`, `run:<id>`,
  `node:<id>`, `system`) include `token.created|revoked`, `auth.password_reset` (actor `admin:local`) and `secret.put|deleted` (names/scopes only, never values).

## Memory
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /projects/:id/memory `?kind&tag&q&include_superseded` + list conventions | O C R | `vibem memory search ["<q>"] [--kind K] [--tag T] [--superseded] [--body]` |
| POST | /projects/:id/memory | O C R | `vibem memory add --kind decision "<title>" -b … [--tag t]… [--task K]… [--supersedes ID]` |
| PATCH/DELETE | /memory/:id | O C | `vibem memory set|rm` |
| GET/PUT | /projects/:id/state | O C, R read | `vibem state [--set -\|file]` |
| POST | /projects/:id/memory/export | O C | `vibem memory export` |

- Entries: `{kind, title, body?, tags?, task_ids?, source?, supersedes?}`. Tags are labels (≤ 50 chars, ≤ 50),
  lower-cased and de-duplicated; `task_ids` (ULIDs or keys) must be tasks of the project; `source` defaults from the
  token (runs always `agent`, only the owner may write `owner`). `supersedes` sets the old entry's `superseded_by`
  (400 another project, 409 already superseded); `PATCH superseded_by` rejects self-references and cycles (400),
  `null` makes an entry current again, deleting the newer entry does too. Events `memory.created|updated|deleted`.
- Lists hide superseded entries unless `include_superseded=1`; newest first. `q` is a full-text search (SQLite FTS5,
  unicode61 tokenizer: case- and diacritic-insensitive, Latin and Cyrillic) over title, tags and body: every word is
  prefix-matched and must occur; FTS operators in `q` are plain words; results are ranked best first (bm25, title
  weighs most, then tags, then body) and paged in that order.
- Export (`POST …/memory/export`, O C): writes `docs/vibemachine/state.md` (current state), `decisions.md` (every
  decision as `ADR-NNN`, oldest first, superseded ones marked) and `changelog.md` (run summaries, newest first) into
  the workspace repo's default branch in one commit through the git provider (`commitFiles`: create or update,
  unchanged files skipped). Response `{files, commit}` — `commit: null` when nothing changed. 409 when the workspace
  repo has no remote in the git provider (no provider, external remote), 503 when the provider fails. Event
  `memory.exported {files, changed, commit}`. The files say they are generated; the DB stays the source of truth.
- Project state: one document (≤ 16 384 chars). `PUT` (and `POST …/memory` with `kind: state`) creates a new `state`
  entry that supersedes the current one, so earlier states stay listed with `include_superseded`; `GET` returns
  `{body, updated_at}` of the current one (`{"", null}` before the first). The cap and the "runs only read the state"
  rule hold for every path: `POST …/memory` with `kind: state` from a run token is 403, a longer body (also via
  `PATCH /memory/:id` of a state entry) is 400.

## Nodes, devices, accounts
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /nodes · /nodes/:id → `Node` + `runs_resources {active_runs, requested {cpus, memory_mb, pids, disk_gb}, runs[{run_id, project_id, status, requests\|null, limits\|null, usage {cpu_pct\|null, memory_mb\|null, disk_mb\|null}\|null}]}` (the node's queued/starting/running runs; usage from the last heartbeat's `run_stats`/`run_disk_mb`, task 277) | O C(global), R(read own) | `vibem node ls|show` (show prints `requested … of allocatable` and one line per active run) |
| ANY | /preview/:run/:port[/*] — HTTP (any method, streamed bodies) and WebSocket upgrade to `port` inside an active run, through the node tunnel (task 158). Owner only (401/403); port must be in the project's effective `preview.ports` (default 3000, 4173, 5173, 8000, 8080; else 403); run not active → 409 `run_not_active`; node offline/outdated → 409 (`node_unavailable` / `node_outdated`; `node_unsupported` for a node without a tunnel); target refused → 502; no answer in 60 s → 504. Responses get `Content-Security-Policy: sandbox …` (no `allow-same-origin`); `Authorization` and `vibem_*` cookies are not forwarded; `Set-Cookie` is confined to the preview path; absolute redirects stay inside it; the target gets `X-Forwarded-Prefix/-Proto/-Host` | O | — (UI preview links, M4) |
| GET | /settings/preview → `PreviewSettings {suffix, source: config\|env\|default\|off\|none, master_ip}`: the host suffix of preview origins — config `preview.host`, `VIBEM_PREVIEW_HOST` or `<master ip>.sslip.io` (task 271) | O | `vibem preview host` |
| POST | /settings/preview/check-dns → `PreviewDnsCheck {suffix, source, master_ip, host, addresses[], expected[], ok, message}`: resolves a random `<name>-1.<suffix>` and compares it with the master IPv4 (docs/PREVIEW-DNS.md) (task 271) | O | `vibem preview host --check-dns` (exit 1 when not ok) |
| GET | /preview-open/:run/:port → 302 to the preview: with a preview suffix (config `preview.host`, `VIBEM_PREVIEW_HOST` or the sslip.io default, task 271) to `<run>-<port>.<suffix>/__vibem_preview?token=…` (single-use, 1 min; the preview host sets a host-only `vibem_preview` cookie and redirects to `/`, then proxies everything on that host without sandbox or path rewriting, and answers 404 for any API path), else to `/api/v1/preview/<run>/<port>/`. Same checks as the preview (owner, active run, port in `preview.ports`) (task 253) | O | — (UI preview links) |
| POST | /nodes/:id/wipe-accounts → `NodeAccountsWiped {node_id, node_name, removed[], busy[]}`: the node removes its local account logins (`accounts/<id>/`); accounts held by a session are kept and listed in `busy`. 409 `{reason: node_unavailable \| node_outdated}` (protocol < 5), 409 `node_unsupported` (node started without an account store), 502 node-side failure (task 214, SPEC §17.30.1) | O | `vibem node wipe-accounts <node>` |
| POST | /nodes/:id/gc `NodeDiskGcRequest {dry_run? (default true), target_mb? (default 80 % of allocatable.disk_gb)}` → `NodeDiskGcResult {node_id, node_name, dry_run, before_mb, after_mb, target_mb, over_target, items:[{step: dangling_image\|old_run_image\|inactive_cache\|archived_workspace, target, label, freed_mb, error?}]}`: disk GC on the node in the SPEC §4.7.1 order until usage ≤ target (images used by a container, the newest image per project, caches of active projects and workspaces with an active session are kept). 409 `no_budget` (no heartbeat with disk totals and no `target_mb`), 409 `{reason: node_unavailable \| node_outdated}` (protocol < 6), 409 `node_unsupported`, 502 node-side failure (task 132) | O | `vibem node gc <node> [--apply] [--target-mb n]` (preview unless `--apply`) |
| GET | /nodes/:id/tools → `NodeTools {node_id, node_name, tools[{name, package, current, versions[]}]}`: provider CLIs in the node data dir (`tools/<name>/<version>/`, SPEC §17.30; catalog: claude `@anthropic-ai/claude-code`, codex `@openai/codex`, playwright `playwright`, chrome-devtools-mcp; `GET /tools/catalog`). 409 `node_unavailable \| node_outdated` (protocol < 8) (task 211) | O | `vibem tool ls --node <node>` |
| GET | /tools/catalog → `ToolCatalog {tools[{name, category, description, source: tool\|nix\|mcp, package (npm package, nixpkgs attribute or MCP catalog name), size_mb, licence, recommended, smoke, login, unavailable[], custom, preinstall}], preinstall[], exclude{<node name>: [tool]}}`: the seed catalog of docs/TOOLS-CATALOG.md (task 296; categories agent, browser, search, data, quality, performance, git, media, toolchain, mcp) plus custom entries (`tools.custom`) and the master-level preinstall list (config `tools.preinstall`, per-node `tools.exclude`). Every node installs the list when it connects and whenever it changes: `tool` entries as a `tool_preinstall` job (`tools.update`), `mcp` entries through `mcp.install` in the same job, `nix` entries into its shared Nix profile by `package_sync` (job result per tool `{outcome: present\|installed\|failed\|unknown\|packages, version}`; a failure opens one `node` inbox item) (tasks 266, 296) | O | `vibem tool catalog [--search <text>]` |
| POST | /tools/catalog/custom `{name, attr, description, category?, smoke?, size_mb?, licence?}` → `ToolCatalog`: add/replace a custom entry (a nixpkgs package under a catalog name, config `tools.custom`); 409 for seed names (task 296) | O | `vibem tool catalog add <name> --nix <attr> --description <text> [--category] [--smoke]` |
| DELETE | /tools/catalog/custom/:name → `ToolCatalog`: remove a custom entry (also from `tools.preinstall`); 404 unknown (task 296) | O | `vibem tool catalog rm <name>` |
| GET | /packages[?project=] → `PackagesOverview {scope: shared\|project, project_id, nixpkgs, channel, pins{attr: commit}, agent_policy, wanted[], nodes[{node_id, node_name, state: ok\|pending\|offline\|outdated\|error, bootstrapped, installed[{attr, version, revision}], missing[], error}]}`: a Nix package list — the shared list (config `packages.shared`, global) or a project's effective `packages.project` — and what every node has of it (live `packages.list`; SPEC §17.32, task 298) | O C | `vibem pkg ls [-p <project>]` |
| POST | /packages/requests `{attrs[], project?, reason?}` → `PackageRequestResult {status: listed\|installing\|pending_approval, project, attrs[], approval_id}`: an agent asks for packages for its project (run/project-controller tokens: their own; owner and global controller name `project`). Effective `packages.agent_policy`: `allow` adds them to `packages.project`; `catalog` (default) adds them when all are in `packages.catalog`, else asks; `ask` always asks; the owner is never asked. Asking = one `approval` inbox item (gate `package_install`, versions + descriptions from the index, the run and its tasks; an identical open request is reused); approving adds the packages (as the answering owner), rejecting changes nothing (task 305) | O C R | `vibem pkg install <attr…>` inside a run (or `--request`) |
| GET | /packages/requests/state?attrs=a,b&approval=&project= → `{state: pending_approval\|rejected\|installing\|installed\|failed, missing[], error}`: requested packages on the requesting run's node (other tokens: every connected node); `failed` when the node's install failed (open inbox item) (task 305) | O C R | (`vibem pkg install` waits on it, default 30 min, `--no-wait`, `--timeout`) |
| GET | /packages/search?q=&limit= → `{revision, items[{attr, version, description}]}`: nixpkgs packages of the cluster revision, attribute matches (exact, prefix, substring) before description matches. The master indexes each revision once from the channel release's official `packages.json.br` (streamed into `<data>/nixpkgs/index-<rev>.tsv`, ~10 MB; a `nixpkgs_index` job, ~20 s on the Pi); until then 409 `{reason: index_building, job_id}` (task 304) | O C | `vibem pkg search <query>` (waits for the index) |
| POST | /packages/nixpkgs/preview `{channel?}` → 202 `{job_id}`: a `nixpkgs_preview` job comparing every listed package (shared + live projects, pinned ones excluded) between `packages.nixpkgs` and the channel's newest revision; result `{channel, from, to, changes[{attr, from, to, scopes[]}], unchanged}` (task 304) | O | `vibem pkg update-nixpkgs` |
| POST | /packages/nixpkgs `{revision}` → `{nixpkgs, previous}`: move the cluster to a nixpkgs commit (config `packages.nixpkgs`; nodes re-install in `package_sync`) (task 304) | O | `vibem pkg update-nixpkgs --apply` |
| POST | /packages `{attrs[], project?}` → `{scope, wanted[]}`: add packages to the shared list or a project list (a config change: audited `config.changed`, history/undo). Every connected node of protocol ≥ 11 converges in a `package_sync` job (also on node connect when anything is wanted; a node with nothing to install never bootstraps Nix); profiles of archived projects are emptied; a failed package opens one `node` inbox item per node and package. 400 bad attribute (also an attribute the indexed cluster revision does not have, with suggestions; task 304), 404 project | O C | `vibem pkg install <attr…> [-p <project>]` |
| POST | /packages/remove `{attrs[], project?}` → `{scope, wanted[]}`: remove packages from a list (nodes drop them in `package_sync`) | O C | `vibem pkg rm <attr…> [-p <project>]` |
| POST | /packages/pins `{attr, revision\|null}` → `{pins}`: keep a package at a nixpkgs commit (config `packages.pins`; nodes install `attr@commit`), null unpins | O | `vibem pkg pin <attr> <commit>` / `--unpin` |
| POST | /packages/sync `{node?}` → 202 `{job_ids[]}`: queue `package_sync` now (one node or every connected node of protocol ≥ 11) | O C | `vibem pkg sync [--node <node>]` |
| POST | /packages/gc `{node?}` → 202 `{job_ids[]}`: queue `package_gc` (old profile generations + unreferenced store paths; result `{freed_mb, deleted_paths}`) | O | `vibem pkg gc [--node <node>]` |
| POST | /nodes/:id/tools/check → 202 `{job_id, job}`: queues a `tool_update` job for the node now (one active per node): each catalog tool installed on the node is compared with the registry's latest and handled by config `tools.policy` — `auto` installs (as `update`), `notify` opens one `node` inbox item per tool/version/node, `manual` nothing; a failed automatic update keeps the old version and opens an inbox item. The job result lists per tool `{outcome: up_to_date\|updated\|failed\|notified\|already_notified\|manual\|not_installed\|error, current, latest, error?, conformance?}` (`conformance`: status of the format-drift check of an update, task 217). The master also queues it on its own every `tools.check_interval_hours` (task 279) | O | `vibem tool check --node <node>` |
| POST | /nodes/:id/tools/:name/update `{version?}` → `NodeToolChange {node_id, node_name, name, previous, current, action: installed\|switched\|unchanged, smoke, removed[], conformance?}`: installs the version (default: the npm registry's latest; `VIBEM_NPM_REGISTRY` on the node overrides the registry) with npm in a throwaway run-image container as the node's uid, smoke-tests `<bin> --version` (must name the version), switches `current` atomically and keeps current + the 2 previous versions (and every version a live session runs). Sessions run the version that was current when they started. With config `tools.conformance: on` (default) a new claude/codex version is followed by the format-drift check (one cheap real call with a free node login of the provider, SPEC §17.31, task 217): `conformance {status: ok\|drift\|skipped\|failed, account?, events?, drift?[], reason?}` in the result (absent when no check ran); drift opens one `node` inbox item. Failure → 502 `{reason: install_failed\|smoke_failed}` with the old version still current; unknown tool / version not installed / bad version → 400; a running update of the same tool → 409 `busy`. Audited as `node.tool_changed` (task 211) | O | `vibem tool update <tool> --node <node> [--version x.y.z]` |
| POST | /nodes/:id/tools/:name/rollback `{version?}` → `NodeToolChange`: makes an installed version current again (default: the newest one older than current; any installed version directory, e.g. the test kit's `mock`, while update needs an exact semver — task 303) (task 211) | O | `vibem tool rollback <tool> --node <node> [--version v]` |
| POST | /nodes/:id/prune · POST /projects/:id/prune `PruneRequest {containers? (default true), images? (default true), volumes? (default false), dry_run? (default true), node? (project prune; default the only node with objects of the project)}` → 202 `JobAccepted` (job `docker.prune`; result `{node_id, node_name, dry_run, would_remove[] \| removed[] + failed[]}`, items `{kind, target, name, reason}`, each also a job log line). Removes only **managed** objects: stopped containers not of active runs, images no container uses except the newest of each project, volumes of throwaway kinds (test_stack, environment, mcp_install, job, browser); unmanaged objects and unlabelled data volumes are never touched. Each removal is an audited `docker.action` (SPEC §17.28, task 247) | O (node) · O C (project) | `vibem container prune --node N \| --project P [--volumes] [--no-images] [--no-containers] [--apply]` (waits for the job, prints the items) |
| PATCH | /nodes/:id `{name, labels, taints, capacity, work_windows, resources: {allocatable, reserve, limits_per_run_max}}` (If-Match; resource keys merged, `null` → default; per-run max ≤ allocatable, allocatable ≤ and reserve < the detected totals, else 400). Nodes carry `resources` (owner-set) and `effective_resources {totals, reserve, allocatable, limits_per_run_max, warnings[]}` | O CG | `vibem node set <node> [--allocatable cpus=3,memory_mb=5120] [--reserve …] [--per-run-max …] [--max-runs n] [--label k=v] [--taint t]` |
| POST | /nodes/:id/cordon · /uncordon · /drain · /update | O | `vibem node cordon …` |
| POST | /nodes/tokens `{name?, expires_in_s? (60–604800, default 3600)}` → `{token, secret}` (single-use `join` token) | O | `vibem node token create [--name] [--ttl s]` |
| POST | /nodes/join `{token, name, hello: {proto, vibem_version, arch, capabilities}}` → 201 `{node, token, heartbeat_interval_ms}` (node token returned once; join token used up; an existing name re-registers that node and revokes its old node tokens; bad/used token → 401) | join token (in the body) | on the node: `vibem-node join --master URL --token T [--name N]` (token also `$VIBEM_JOIN_TOKEN`), then `vibem-node run` |
| WS | /nodes/ws (bearer node token) — node → master `hello {proto, vibem_version, arch, capabilities, active_runs?}` (within 10 s; `active_runs` = live sessions, proto 7: the master ends the node's other `starting`/`running` runs as `lost`, task 269), `heartbeat {heartbeat}`; `run.event {run_id, entries[{seq, at, line, events}]}` (proto 2); `inventory {inventory}` after `welcome` and every 60 s (proto 3, `NodeInventory`); `docker.result {request_id, ok, result?, error?: {code, message}}` (proto 4); `secrets.request {request_id, run_id}` and `command.result {request_id, ok, result?, error?}` (proto 5); tunnel streams both ways (proto 5, task 158): master → node `tunnel.open {stream_id, run_id, port, kind: http\|ws, method, path, headers[[k, v]]}`, node → master `tunnel.response {stream_id, status (101 = ws open), headers}`, both `tunnel.data {stream_id, data (base64), binary?}`, `tunnel.end {stream_id, code?}`, `tunnel.ack {stream_id, bytes}` (flow-control credit, window 256 KiB, chunks ≤ 48 KiB, ≤ 64 streams per node), `tunnel.error {stream_id, code, message}`; master → node `welcome {node_id, name, proto, heartbeat_interval_ms, at}`, `error {code, message}`, `run.ack {run_id, seq}`, `docker.action {request_id, action: container.logs\|inspect\|stop\|restart\|rm \| image.rm \| volume.rm, target, tail?, force?, allow_unmanaged?}` (proto 4), `secrets.result {request_id, ok, env?: {NAME: value}, error?: {code: not_found\|forbidden, message}}` (proto 5: only for a `starting`/`running` run placed on that node, only over TLS or loopback unless `VIBEM_NODE_SECRETS_INSECURE=1`; env = the project-scoped vault secrets + account auth; audited as `secrets.delivered` with names), `accounts.wipe {request_id}` (proto 5), `disk.gc {request_id, target_mb, dry_run, projects[{id, slug, state}], active_runs[]}` (proto 6, task 132), `mcp.check {request_id, server {name, transport, command, args, url, env, headers}}` (proto 6, task 137), `run.monitor {request_id, run_id}` (proto 6, task 183), `account.login {request_id, account_id, name, provider}` (proto 8, task 281; result `{url, code, expires_at}`, codes `unsupported_provider`, `busy`, `no_prompt`, `failed`), `tools.list {request_id}`, `tools.update {request_id, name, version\|null, keep?[]}`, `tools.rollback {request_id, name, version\|null}` (proto 8, task 211; results `{tools[]}` / a tool change, errors with codes `unknown_tool`, `bad_version`, `install_failed`, `smoke_failed`, `not_installed`, `busy`), `run.start {request_id, run {id, project_id, project_slug, mode, provider, model, effort, as_root, prompt, resume_session, branch, max_run_minutes, resources, network {policy, allow}, account {id, node_login}\|null, repos[], tools? {<tool>: version}}}` (`tools` = project pins, task 280) and `logs.open {stream_id, container, tail, allow_unmanaged?}` (proto 10, task 258: a followed container log answered with `tunnel.response {status: 200}` / `tunnel.error {code: not_found\|forbidden\|unsupported}`, then `tunnel.data` under the tunnel credit window and `tunnel.end` when the container stops; the master aborts it with `tunnel.error`), `inventory.request {request_id}` (proto 10, task 262: the node sends a fresh `inventory`, then `command.result {}`; the prune job asks for one before planning), `packages.converge {request_id, revision (40 hex nixpkgs commit), profiles[{scope: shared\|project, project_id?, attrs[]}]}` → `{revision, profiles[{scope, project_id?, packages[{attr, version, revision, store_paths[]}], installed[], removed[], failed[{attr, error}]}]}`, `packages.list {request_id}` → `{bootstrapped, profiles[]}`, `packages.gc {request_id}` → `{freed_mb, deleted_paths}` (proto 11, task 297: Nix packages, SPEC §17.32; error codes `invalid`, `bootstrap_failed`, `failed`), `files {request_id, request {op: tree\|read\|search\|diff, project_slug, repo {name, path}, source {ref} \| {session, base?}, path?, query?, base?}}` (proto 13, task 167: the read-only file browser, result FilesTree/Read/Search/Diff; error codes `not_found`, `invalid`, `forbidden`), `git.merge {request_id, project_slug, repo, head, base, title, delete_head, credentials: {username, password}\|null}` (proto 14, task 333: merge of a generic remote in the node's mirror — up to date, fast-forward, else a `merge-tree` merge commit by VibeMachine — and a non-force push of `base`; result `MergeBranchResult` `{status: fast_forward\|merged\|up_to_date\|conflict\|missing, sha?, files?, message?}`; the master sends it to the run's node with the repo credential only over TLS/loopback unless `VIBEM_NODE_SECRETS_INSECURE=1`), `run.stop {request_id, run_id, reason}` (proto 7, task 268; no secrets in `run.start` — the session env comes from `secrets.request`) — all answered by `command.result`; node → master `account.login_done {account_id, ok, error?}` (proto 8, task 281), `run.status {run_id, status: running, at, image, image_digest?, cli_version?, cli_source?: tools\|image, vibem_cli?}` (version stamps, task 156; `vibem_cli` task 302) and `run.exit {run_id, outcome: succeeded\|failed\|stopped\|limited, reason, exit_code, oom, killed, at, branches?, commits?, git_errors?}` (after the container is gone the node lists the run's commits per repo, pushes the run branch of repos with commits using the run's git credentials from the session env — `VIBEM_GIT_USER/TOKEN/ORIGIN`, a project-scoped machine-account token issued at dispatch — and releases the session; task 269) (proto 7; queued while disconnected, ignored for ended runs); node → master heartbeats may carry `disk_usage` (with `nix_mb` from proto 11, task 297) and `run_disk_mb` (task 132). The master accepts nodes of protocol N and N-1 and sends `docker.action` only to protocol ≥ 4, `accounts.wipe` only to ≥ 5, the protocol-6 commands only to ≥ 6 `run.start`/`run.stop` only to ≥ 7 `tools.*` only to ≥ 8 and `packages.*` only to ≥ 11. Close codes: 4400 bad message, 4408 no hello, 4409 replaced by a newer connection / re-joined, 4426 protocol mismatch (node cordoned, do not reconnect) | N | — |
| GET | /nodes/:id/inventory → `{node_id, node_name, received_at, inventory: {collected_at, containers[], images[], volumes[], networks[], truncated, error} \| null}` — the node's last report (in memory; nodes report every 60 s). Items carry Docker data plus `labels`, `managed` (`vibem.managed=true`), `project_id`, `kind` (SPEC §17.28 label contract); containers also `run_id`, `ports[]`, `orphan` (master-computed: `{reason: run_ended\|run_unknown\|project_archived\|project_unknown, since, stop_at, stopped_at, stop_error}` or null; running orphans are auto-stopped 10 min after `since`, task 234); images `size_bytes`, `containers` | O CG | `vibem container ls` / `vibem image ls` / `vibem volume ls` `[--node N] [--unmanaged]` |
| GET | /projects/:id/containers → `{containers[], images[], volumes[]}` (managed objects labelled with the project on every node, each with `node_id`, `node_name`) | O C | `vibem container ls` / `image ls` / `volume ls` `--project P` |
| GET | /nodes/:id/containers/:container/logs `?tail=` (default 200, max 5000) `&follow=true` (task 258: `text/plain` stream of the tail and then new output until the container stops or the client disconnects; node protocol ≥ 10, else 409 `node_outdated`) · GET /nodes/:id/containers/:container (inspect) · POST …/:container/stop · POST …/:container/restart · DELETE /nodes/:id/containers/:container `?force=true` → `DockerActionResult {node_id, node_name, action, target, name, result}` (`target` = resolved id / volume name, `name` = container name, first image tag or 12-char id; `result.logs` / `result.inspect`). `:container` = id, unique id prefix or name. Owner / global controller: managed objects, unmanaged ones read-only (logs, inspect) unless the node has the label `vibem.allow-unmanaged-control=true`; `controller:<p>`: managed objects of project p (others 404); run tokens: only containers labelled with their run (403). 409 `{reason: node_unavailable \| node_outdated}`, 404 unknown object, 409 conflict (e.g. running container without force), 502 node-side failure, 504 timeout. Changes are audited (`docker.action` activity) and followed by a fresh inventory report (task 233) | O C R | `vibem container logs\|inspect\|stop\|restart\|rm <container> [--node N] [--tail n] [-f\|--follow] [--force]` (node: `--node`, `$VIBEM_NODE`, else the inventory that lists it) |
| DELETE | /nodes/:id/images/:image (URL-encoded id or reference) · DELETE /nodes/:id/volumes/:volume — `?force=true`; same rules (run tokens refused) | O C | `vibem image rm <image>` / `vibem volume rm <volume>` `[--node N] [--force]` |
| GET / PATCH | /nodes/:id/devices[/:dev] `{label, expose, exclusive, protect}` | O | `vibem device ls|set` |
| GET/POST/PATCH/DELETE | /accounts[/:id] (`:id` = ULID or name; task 41). Create `{provider, name, kind, priority?, allowed_projects? (ULIDs or slugs), secret?}`: `secret` = vault secret with the credential — Claude subscription `setup-token` (→ session env `CLAUDE_CODE_OAUTH_TOKEN`), API keys (→ `ANTHROPIC_API_KEY`, Codex `CODEX_API_KEY` + `OPENAI_API_KEY`); without `secret` the account is a node-local login (`<node data>/accounts/<id>/`, Codex device login; `nodes[]` lists where). `api_key` needs `secret` (400), a Codex subscription cannot have one (400), an unknown secret → 404, duplicate name → 409. PATCH `{name?, priority?, allowed_projects?, secret? (null = node login), state?: "ok", node?}` (`ok` clears `limited_until`/`state_reason` and every node state after a re-login; with `node` only that node's login state, task 215). `node_states {<node id>: {state: ok\|invalid, reason, invalid_at, last_ok_at}}`: a node login refused in a run on a node is `invalid` there only (placement skips the pair, urgent inbox item "Re-login account X on node Y"). State is set by the master from run transcripts: limit → `limited` (until the reset, default +1 h), spend/credits → `exhausted`, login failure → `invalid` + urgent inbox item "Re-login account X". Events `account.created\|updated\|deleted\|state` | O (GET also C(global), read-only, task 427) | `vibem account ls` · `show <a>` · `add <name> --provider claude\|codex [--kind subscription\|api_key] [--secret NAME] [--priority n] [--projects a,b]` · `set <a> [--name] [--priority] [--projects a,b\|all] [--secret NAME \| --no-secret] [--state ok [--node n]]` · `rm <a>` |
| POST | /accounts/:id/login `{node}` → `AccountLoginPrompt {account_id, node_id, node_name, url, code, expires_at}`: starts the provider's device login of a node account on the node (Codex `codex login --device-auth` in a throwaway run-image container under the account's single-writer lock); the login finishes on the node when the owner confirms the code in a browser → the node login is `ok` with `last_login_at`, the node is added to `nodes[]`, open "Re-login account X on node Y" items are resolved; a failure is recorded as `account.login_failed`. 400 for vault accounts (store a fresh credential) and providers without a device login (Claude: `claude setup-token`), 409 `busy` (a session uses the account on that node), 409 `node_unavailable \| node_outdated` (protocol < 8) (task 281) | O | `vibem account login <a> --node <n> [--wait]` |
| GET | /usage `?project&account&provider&model&since&until&by=minute|hour|day` (since/until: ISO or `90m`/`24h`/`7d`; default last 24 h by hour) → `{since, until, by, series[{bucket, provider, model, input, output, cache_read, cache_write, reasoning, requests, cost_usd, unpriced}], totals}` (`unpriced` = usage records with unknown cost, excluded from `cost_usd`; the CLI prints `cost n/a` / `excl. N unpriced`) | O C | `vibem usage [-p|--project p] [--since 7d] [--by day]` |

## Global
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET/PATCH | /config (`?effective=1&explain=1`) → ConfigDocument; owner-only security keys as for project config (task 306) | O, C(global) | `vibem config get|set --global` |
| GET | /config/danger → `DangerState {active[{switch, layer, project_id, project_name, until, banner}], warning}` — danger switches on right now (expired ones count as off); the UI's red banner (decision 51, task 319) | O, C | `vibem config danger` |
| POST | /config/danger `{switch: allow_approvals\|allow_security_changes, on, project?, password?, revert_after_minutes? (default 60, null = until turned off, max 7 days)}` → DangerState — owner only; turning on needs the re-entered owner password (400 without, 401 wrong, 429 after repeated failures — the login rate limit); audited as `config.changed` with `data.danger` (Activity); the master turns expired switches off every 30 s (`data.danger.auto_reverted`). `allow_approvals` lets controllers (never runs) answer approvals of that layer's projects; `allow_security_changes` lets them change the security keys of that layer | O | `vibem config danger on <switch> [--global\|-p] [--minutes N\|--until-off] < password` · `vibem config danger off <switch>` |
| GET | /prompts · /prompts/:name (global; `?version=&history=1`) | O C | `vibem prompt … --global` |
| PUT · POST | /prompts/:name `{body}` · /prompts/:name/revert `{version}` | O C(global) | `vibem prompt edit|revert --global` |
| POST | /runs/:id/artifacts `?name=&kind=screenshot\|test_report\|coverage\|log\|build\|diff\|other&task=KEY…` — raw body = content, `Content-Type` = its mime → 201 `Artifact {id, project_id, run_id, task_ids, kind, name, mime, size, sha256, created_at, created_by, expires_at}`. Run tokens: own run (403); nodes: runs placed on them (404); linked to the run's tasks + `task`s of its project. Caps: 100 MiB per artifact, 1 GiB per run → 413 `{reason: too_large}`; malformed Content-Type → 415 (task 155) | O C R N | `vibem artifact add <file> [--run id (default $VIBEM_RUN_ID)] [--kind k] [--name n] [--task KEY…] [--mime t]` |
| GET | /artifacts `?project=&run=&task=` + `filter[kind]…` (confined tokens: own project) · /artifacts/:id · /artifacts/:id/content (the bytes with their mime type, `X-Content-Type-Options: nosniff`, CSP `sandbox`, `ETag` = sha256; HTML/SVG/XML/JS/PDF only as attachment) · DELETE /artifacts/:id (owner). Retention: the `gc` job removes artifacts `expires_at` after creation (screenshot 30 d, test_report 90, coverage 30, log 14, build 14, diff 90, other 30) unless a linked task is open | O C R (DELETE: O) | `vibem artifact ls [--run id] [--project p] [--task KEY]` · `vibem artifact show <id>` · `vibem artifact get <id> [-o file\|-] [--force]` · `vibem artifact rm <id>` |
| POST | /vibem-mcp — the built-in MCP server `vibem-mcp` over Streamable HTTP (SPEC §13.1, task 144): body = a JSON-RPC message or batch (`initialize`, `ping`, `tools/list`, `tools/call`, notifications → 202), answer `application/json` (no SSE; GET → 405). Tools = the owner/controller/run operations of this table in snake_case (`create_task`, `patch_project_config`, …; not auth/tokens/secrets), args = path params + `query` + `body`; each call is replayed through the API with the caller's credentials and IP, so a refused call comes back as a tool result with `isError` and the API status (`403 forbidden: …`). `VIBEM_MCP_TOOLS` (master env) limits the tools. 401 without credentials | O C | `vibem-mcp` (stdio: `VIBEM_API`, `VIBEM_TOKEN`, `VIBEM_MCP_TOOLS`) |
| GET | /mcp (list; built-in entries seeded from the run image) · /mcp/:name | O CG | `vibem mcp ls` · `vibem mcp show <name>` |
| GET | /projects/:id/mcp `?mode=dev|test|merge|controller|chat&provider=claude|codex&node=` → `{servers, missing, not_for_provider, disabled, failing, schema_tokens, unchecked}` (effective config `mcp.<mode>` looked up in the catalog; the built-in `vibem` server's `schema_tokens` come from `vibem_mcp.tools.<mode>`, never unchecked — task 350) | O C | `vibem mcp ls --mode <m> [--provider p] [--project p] [--node n]` |
| POST | /mcp `McpServerCreate {name, transport, command?, args?, url?, headers?, env?, install?: {kind: npx\|uvx\|pip\|docker\|binary\|preinstalled, package?, version?, arch?, sha256?, checksums?, member?}, providers?, default_modes?, enabled?, tool_allowlist?, resources?: {memory_mb?}, description?, notes?, project?}` → `McpServer` (`project` = slug/id makes it project-only: `scope: project`). Values in `env`/`headers`: literals, `${VAR}` (run env) or `{{secret:NAME}}` (vault; must exist). Literal secret-looking values (secret-ish key names, token shapes) → 400 naming the field; stdio needs `command`, http/sse need an http(s) `url`; installs need a pinned version; `binary` needs an https `package` URL template (`{version}`, `{arch}`; `arch {arm64?, amd64?}` renames the arch) and `sha256 {arm64?, amd64?}` and/or an https `checksums` URL template (task 291); `docker` is not installable on nodes. 409 name exists (task 136) | O | `vibem mcp add <name> [--command c --arg a…] [--url u --header K=V…] [--env K=V…] [--install npx:pkg@ver] [--provider p] [--modes dev,test] [--allow-tool t…] [--project p] [--disabled]` |
| PATCH | /mcp/:name `McpServerPatch` (If-Match): any field above; built-ins keep `transport, command, args, url, install` (400) · DELETE /mcp/:name (built-ins → 409, disable them instead). Disabled entries and project-only entries of another project are never rendered: `GET /projects/:id/mcp` lists them in `disabled` | O | `vibem mcp set <name> [same options] [--enable\|--disable]` · `vibem mcp rm <name>` |
| POST | /mcp/import `{text, format?: claude\|codex (detected), project?, dry_run = true, replace = false}` → `McpImportResult {format, dry_run, servers[], secrets[{server, field, secret}], created[], skipped[{name, reason}]}`: Claude `.mcp.json` (`mcpServers` or the bare map) or Codex `[mcp_servers.*]` (`env`, `env_vars` → `${VAR}`, `bearer_token_env_var`, `http_headers`, `env_http_headers`, `enabled_tools` → allowlist). Literal secrets become `{{secret:MCP_<SERVER>_<KEY>}}` (the auth scheme of a header stays) and are stored in the vault (scoped to `project` if given) only when `dry_run` is false; `${VAR}` naming a vault secret becomes `{{secret:VAR}}`. Built-in names and existing ones (without `replace`) are skipped | O | `vibem mcp import <file\|-> [--format f] [--project p] [--apply] [--replace]` |
| POST | /mcp/:name/check `McpCheckRequest {node?}` → `McpCheckList {name, checks:[McpCheck {name, node_id, node_name, ok, tools[], schema_tokens, ms, error, skipped_env[], checked_at}]}`: every connected node (or `node`) starts the server the way runs do (stdio in the run image, http over the network), lists its tools and estimates their schema tokens; the latest result per node is stored. `${VAR}` run-env references are left out of the check and `{{secret:…}}` values only travel over a secure node channel (else left out) — both listed in `skipped_env`. A failing enabled server raises one `node` inbox item per node until a check passes. Changing transport/command/args/url/env/headers/install forgets the checks. 409 `node_unavailable` (no node connected), 409 `node_outdated` (protocol < 6) (task 137) | O | `vibem mcp check <name> [--node N]` (exit 1 when a check fails) |
| POST | /mcp/:name/install `{node?}` → 202 `{job_id, job}`: an `mcp_install` job installs the server's pinned version on one node or every connected node of protocol ≥ 9 — `install.kind` `npx` (npm) or `uvx`/`pip` (uv tool on a uv-managed Python 3.12) into `tools/mcp-<name>/<version>/` (made current; `docker`/`binary` → 400 until task 291) — then checks it there; the job result lists per node `{ok, tool, version, installed, tools, schema_tokens, error?}` and fails when no node succeeded. A check (`POST /mcp/:name/check`) of such a server runs the installed version (tools mounted, on PATH) and fails with "not installed on this node" before an install; runs install their mode's servers on demand (`run.start.mcp_installs`) (task 257) | O | `vibem mcp install <name> [--node <node>]` |
| GET | /mcp/:name/checks → `McpCheckList` (task 137) | O C | `vibem mcp show <name>` (lists the checks) |
| GET/POST/DELETE | /secrets[/:name] (values write-only; POST creates or replaces `{name, value, project_ids?}` → 201 metadata; `project_ids` accept ULIDs or slugs, kept on replace; `VIBEM_DEPLOY_KEY_*` deploy keys are system secrets: POST/DELETE on them → 409, use `vibem git key rotate`) | O | `vibem secret set|ls|rm` |
| GET | /tokens + list conventions (filters `name, scope, created_at, expires_at, last_used_at`) → `ApiToken` metadata (never the secret) | O | `vibem token ls` |
| POST | /tokens `ApiTokenCreate {scope, name?, expires_at? (ISO time, null = never)}` → 201 `{token: ApiToken, secret}` — the secret is shown **once**; `scope` = `owner`, `controller:<project id or slug>`, `controller:global`, `run:<id>`, `node:<id>` or `join` (400 otherwise), e.g. `{"scope": "controller:shop", "name": "shop bot"}` | O | `vibem token new <scope> [--name n] [--expires t]` |
| DELETE | /tokens/:id (revoke) | O | `vibem token rm <id>` |
| GET/POST/PATCH/DELETE | /schedules | O C | `vibem schedule …` |
| POST | /backup | O | `vibem backup` |
| GET | /search `?q&types=task,inbox,memory&project&since&limit` (≤ 100, default 20; `since` = tasks updated / inbox items and memory created at or after it, task 385) → `{items: SearchHit[]}` | O C | `vibem search "<q>" [--type task,inbox] [--project P] [-n N]` |
| GET | /health · /version (`{version, protocol, api, commit, dirty, built_at, image, uptime_s}` — `version` is the root `package.json` version (0.<milestone>.x); commit/dirty/built_at come from the build stamp `dist/build-info.json` written by `scripts/build-info.mjs` at `pnpm build` (image builds: build args `VIBEM_BUILD_COMMIT/DIRTY/TIME`, set by `deploy-dev.sh`/`compose-smoke.sh`), null when the master runs from sources; `image` = `VIBEM_IMAGE` (compose sets the tag); task 371) | any | `vibem status` (adds a commit/build/image line) · UI: Settings › About |
| GET | /openapi.json (OpenAPI 3.1 of this API) | any | — |
| GET | /history?entity=task\|project\|milestone\|config&id= (versions newest first: `{seq, entity, entity_id, project_id, version, op, data, actor, event_seq, at}`) | O C | `vibem history <entity> <id>` |
| GET | /history/diff?entity&id&from&to → `{from, to, changes:[{field, from, to}]}` | O C | `vibem history diff <entity> <id> <from> <to>` |
| POST | /history/revert `{entity, id, version}` → the new version (old content applied as a new version; a task's status moves only via its state actions — ready/blocked/cancelled/done, else it stays; `If-Match` on the current version; deleted entities → 409) | O C | `vibem history revert <entity> <id> <version>` |
| POST | /history/undo `{actor, since, until?, dry_run? (default true)}` → `{dry_run, items:[{entity, entity_id, action: revert\|delete\|skip, to_version?, reason?, applied}]}` | O C(global) | `vibem history undo --actor A --since <iso\|10m\|2h\|1d> [--until …] [--apply]` (preview unless `--apply`) |
| GET | /metrics (Prometheus text 0.0.4: HTTP requests/latency by route template, tasks and runs by status, usage tokens/cost by provider+model, outbox last seq + lag per consumer, process uptime/RSS) | O C(global) | — |
| GET | /auth/me → `{setup_required, authenticated, via, scope, expires_at, client_ip}` (`client_ip` = the caller's address as the master sees it, task 387) | any | `vibem status` |
| GET | /auth/setup — first-run wizard data `{tools: [catalog entries], default_tools, git: {provider}}`; public, only while no owner password is set (409 afterwards; task 379) | any | — |
| POST | /auth/setup `{password, setup_code, tools?}` (`tools`: `recommended` \| `none` \| catalog names — stored as global config `tools.preinstall`, default `VIBEM_SETUP_TOOLS` else `recommended`; an unknown tool → 400 before the password is set; task 266) (first run only, 409 afterwards; the one-time code from the master log or `VIBEM_SETUP_CODE`, wrong code → 403 `forbidden` `{reason: setup_code}`, rate limited → 429) · /auth/login `{password}` (rate limited, 429; a wrong password → 401 with `details.remaining_attempts` before the lock-out, task 387) · /auth/logout — set/clear the `vibem_session` cookie | any | `vibem login` |
| POST | /auth/password `{current_password, new_password}` → `{ok, sessions_signed_out}` — change the owner password (current password checked with the login rate limit: 401 wrong, 429 locked out; 400 too short or unchanged); every other session is signed out; audited `auth.password_changed` (task 370) | O | — (UI: Settings › Security) |
| GET | /auth/sessions → `{items: AuthSession[{id, created_at, last_seen_at, expires_at, ip, user_agent, current}]}` (most recent first) | O | — |
| DELETE / POST | /auth/sessions/:id · /auth/sessions/sign-out-others → `{ok}` / `{ok, signed_out}` — sign out one session (404 unknown; the own one also clears the cookie) or all but the current one; audited `auth.session_revoked` / `auth.sessions_revoked` | O | — |
| POST | /push/subscribe | O | — |

- Search (task 28): FTS5 over tasks (key, title, description, acceptance, labels), inbox items (title, context,
  options) and current memory entries (title, body, tags); words are prefix-matched and must all occur (same
  tokenizer and sanitising as memory search). Hits `{type, id, project_id, key, title, status (task/inbox status or
  memory kind), snippet (hits in `**…**`), rank}` are merged across types by bm25 rank (titles weigh most). A query
  that is a task key (`sm-12`) returns that task first. Project controllers search only their project (another
  `project` → 403); runs use `vibem task|inbox|memory` instead (403).

## Browser sessions (SPEC §14.1, task 165)
Headless Chromium per project on a node (node protocol 15), owner only. CDP through the master:
`/api/v1/browsers/<id>/cdp/*` (HTTP and WebSocket, owner auth like the API; `/json/version` and `/json/list` name
WebSocket URLs on the master), e.g. Playwright `chromium.connectOverCDP('<master>/api/v1/browsers/<id>/cdp', {headers:
{authorization: 'Bearer <owner token>'}})`.
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /browsers + list conventions (filters `project_id, node_id`) → `BrowserSession {id, project_id, node_id, node_name, persistent, memory_mb, idle_minutes, started_at, last_used_at, browser, cdp_path}` from the connected nodes | O | `vibem browser ls` |
| POST | /projects/:id/browsers `{node?, persistent?, memory_mb? (256–16384, default 1024), idle_minutes? (default 30)}` → `BrowserSession` once CDP answers (may install the node's playwright tool first); 409 `node_unavailable` without a node of protocol ≥ 15 | O | `vibem browser open [--project p] [--node n] [--persistent] [--memory-mb n] [--idle-minutes n]` |
| DELETE | /browsers/:id | O | `vibem browser close <id>` |

## Environments (SPEC §17.12, task 160)
Deploy targets of a project. `Environment {id, version, project_id, name ([a-z][a-z0-9-]{0,39}), url, gate (none|approval),
deploy {kind: script, command, timeout_minutes? (1–120, default 15), memory_mb? (128–16384, default 1024)}, health
{url, expect_status? (200), timeout_seconds? (60)} | null, created_at, updated_at}`. `Deployment {id, project_id,
environment_id, environment, status (pending_approval|queued|running|succeeded|failed|rejected), commits {repo: sha},
triggered_by, job_id, inbox_item_id, error, created_at, started_at, ended_at}`. A deployment runs as job `deployment`
(log: `GET /jobs/:id/logs`): the command in a fresh checkout of the project's repos on a ready node of protocol ≥ 17,
then the health check; failure → `failed` + a non-blocking inbox item. Gated: an approval item (gate `deploy`) first;
the owner's approve queues it, anything else → `rejected`.
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /projects/:id/environments + list conventions (filter `name`) | O C | `vibem env ls [-p p]`, `vibem env show <name> [-p p]` |
| POST | /projects/:id/environments `EnvironmentCreate {name, deploy, url?, gate?, health?}` → 201; 409 `exists` | O | `vibem env add <name> --command <cmd> [--url u] [--health u [--expect-status n]] [--gate approval] [--timeout min] [--memory MB] [-p p]` |
| PATCH | /environments/:id `{url?, gate?, deploy?, health?}` (If-Match) | O | `vibem env set <name> [same options] [-p p]` |
| DELETE | /environments/:id (with its deployments) | O | `vibem env rm <name> [-p p]` |
| POST | /environments/:id/deploy → 202 `Deployment` (`queued`, or `pending_approval` with `inbox_item_id`); 409 `deployment_active` | O C | `vibem deploy <env> [-p p]` |
| GET | /projects/:id/deployments + list conventions (filters `environment, status, created_at`), newest first | O C | `vibem deployment ls [-p p]` |
| GET | /deployments/:id | O C | — |

## Skills (SPEC §13.2, task 145)
Claude Code `SKILL.md` skills (frontmatter `name` = the skill name `[a-z0-9-]{1,64}`, `description` ≤ 1024 characters;
SKILL.md ≤ 64 KB, ≤ 20 extra text files ≤ 64 KB each, ≤ 256 KB per skill). `Skill {id (ULID, built-ins
\`builtin:<name>\`), version, name, scope (builtin|global|project), project_id, description, content (the whole
SKILL.md), files {path: text}, overrides_builtin, hash (16 hex, run stamps \`name@hash\`), created_at, updated_at}`.
A name resolves **project > global > built-in**: a custom skill named like a built-in or a global skill overrides it
in its scope. Config `skills.<mode>` (dev, test, merge, controller, chat) lists the enabled names (default
\`vibem-protocol\` for dev/test/merge); unknown names are skipped. Every change is a version in the entity history
(`GET /history?entity=skill&id=`, revert). Global skills: owner and global controller; project controllers and runs
see built-ins, global skills and their own project's; built-ins are read-only. Delivery (protocol 18): Claude gets a
session-only plugin `vibem` (`--plugin-dir /tmp/vibem-skills/vibem`, skills shown as \`vibem:<name>\`), Codex
`$HOME/.agents/skills/<name>/` with `HOME=/home/vibem` — never the account dir or the repo.
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /skills + list conventions (filters `name`, `scope`; `?project=` adds that project's own) | O C | `vibem skill ls [--scope s]` |
| GET | /skills/:id (`builtin:<name>` for built-ins) | O C | `vibem skill show <name\|id> [-p p]` |
| POST | /skills `SkillCreate {project?, content, files?}` → 201; 409 `exists` (name taken in that scope) | O C | `vibem skill add <SKILL.md\|-> [-p p] [--file path=@local]…` |
| PATCH | /skills/:id `{content?, files?}` (If-Match; the frontmatter name cannot change; built-ins 403) | O C | `vibem skill edit <name\|id> <SKILL.md> [-p p] [--file …]` |
| DELETE | /skills/:id (an overridden built-in applies again) | O C | `vibem skill rm <name\|id> [-p p]` |
| GET | /projects/:id/skills + list conventions → `ProjectSkill` = `Skill` + `{modes[], tokens_always, tokens_on_use, shadows[]}` | O C R | `vibem skill ls -p p`; `vibem skill enable\|disable <name> --mode dev,test [-p p \| --global]` (edits config `skills.<mode>`) |

## Automations (SPEC §17.11, task 159)
Owner-only rules `when <events> [if <conditions>] then <action>`, global (`project_id` null: every project's events)
or per project, evaluated from the outbox (rules see events committed after they exist, also while the master was
down, once each). Conditions are `{path: value | [values]}` over the event context `type, actor, project_id, run_id,
task_id, node_id, data.…` (all must hold; a missing path equals null). Action text fields take `{{path}}`
placeholders. Actions: `create_task {title, description?, priority?}` and `start_run {mode?}` (the rule's project, or
the event's for global rules), `inbox {title, context?, urgency?}` (a `blocked` item), `webhook {url (no `user:password@`, 400; task 362), secret?,
timeout_seconds?}` (POST `{automation, delivery, event {seq, ts, type, project_id, actor, summary, run_id, task_id,
data}, sent_at}`, `X-VibeMachine-Signature: sha256=<hmac>` with the vault secret; non-2xx fails), `script {command,
timeout_minutes? (1–120, default 10), memory_mb? (128–16384, default 1024)}` (task 356: `sh -c` verbatim — no
placeholders — in a fresh checkout of the project's repos on a node of protocol ≥ 17, as job `automation_script`; the
execution stays `running` with `{job_id}` until it ends, the output is in the job log, a non-zero exit, timeout or OOM
fails it; no node able to run it fails at once), `deploy {environment}` (task 160: deploys the project to that
environment, see "Environments"; result `{deployment_id, status}`). Each execution is
logged (`automation.executed` / `automation.failed` events); failures keep one open, non-blocking inbox item per rule
(`Automation <name> failed (N times)`, the newest error in its context and thread), resolved by the rule's next
success (task 362). Loop guards: events with
actor `automation:<id>` and `automation.*` events never trigger rules; `max_per_hour` (default 20) skips further
executions in a rolling hour and reports that once.
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /automations + list conventions (filters `project_id, name, enabled, created_at`) → `Automation {id, project_id, name, enabled, when {events[], if?}, then, max_per_hour, created_at, updated_at, version}` | O | `vibem automation ls` |
| GET | /automations/:id | O | `vibem automation show <id>` |
| POST | /automations `{project?, name, enabled?, when, then, max_per_hour?}` — `when {events[1–20] (event types or prefixes, any of them), if? {<context path>: value \| [values]} (all must hold, e.g. "data.run.mode": "dev")}`; `then` is **one action, discriminated by `kind`**: `create_task {title, description?, priority? 0–3}` · `inbox {title, context?, urgency?}` · `start_run {mode? dev\|test\|merge}` · `webhook {url (http(s), no user:password), secret? (vault name, HMAC signature header), timeout_seconds? 1–120}` · `script {command, timeout_minutes? 1–120, memory_mb? 128–16384}` (no `{{…}}` substitution) · `deploy {environment}`. Text fields of the other kinds may hold `{{path}}` placeholders of the event context. Example: `{"name":"note failed runs","when":{"events":["run.ended"],"if":{"data.run.status":"failed"}},"then":{"kind":"inbox","title":"Run {{data.run.id}} failed"}}` | O | `vibem automation add <name> --on <event> [--if path=value] --do <action> [--title --text --priority --urgency --mode --url --secret --command --timeout <min> --memory <MB> --env <name>] [--project p] [--max-per-hour n]` |
| PATCH | /automations/:id `{name?, enabled?, when?, then?, max_per_hour?}` (If-Match) | O | `vibem automation set <id> [same options] [--enable\|--disable]` |
| DELETE | /automations/:id (with its log) | O | `vibem automation rm <id>` |
| GET | /automations/:id/executions + list conventions, newest first → `{id, automation_id, event_seq, event_type, project_id, status (running\|succeeded\|failed\|skipped), result, error, started_at, ended_at}` | O | `vibem automation log <id>` |

## Jobs (SPEC §17.20)
Operations that outlast a request return **202** `{job_id, job}`; follow the job with `GET /jobs/:id`, its logs and
`job.*` events.
| Method | Path | Scopes | CLI |
|---|---|---|---|
| GET | /jobs `?status&kind&project` + list conventions (newest first; filters `kind, scope, project_id, node_id, runs_on, status, key, attempts, created_by, created_at, started_at, ended_at`) | O C | `vibem job ls` |
| GET | /jobs/:id → `{id, version, kind, scope (global\|project\|node), project_id, node_id, runs_on (master\|node), status (queued\|running\|succeeded\|failed\|cancelled), progress {percent, message}, params, result, error, attempts, max_attempts, next_attempt_at, key, cancel_requested, created_by, created_at, updated_at, started_at, ended_at}` | O C | `vibem job show` |
| GET | /jobs/:id/logs → list of `{seq, at, attempt, line}`, oldest first (secrets redacted, ≤ 2000 lines per job) | O C | `vibem job logs` |
| POST | /jobs/:id/cancel → the job: queued → `cancelled` at once; running → `cancel_requested: true`, the runner is aborted and the job ends `cancelled`; finished → 409 `invalid_transition`; `If-Match` | O C | `vibem job cancel` |
| POST | /jobs/:id/retry → 202 `{job_id, job}`: a `failed`/`cancelled` job is queued again with a fresh attempt budget (else 409); `If-Match` | O C | `vibem job retry` |
| POST | /system/gc `{key?}` → 202 `{job_id, job}`: garbage collection (expired idempotency keys, …); while a gc job is queued/running the same job is returned | O C(global) | `vibem gc` |
- Project controllers see and act on their project's jobs only (a global or other project's job → 403).
- Failed attempts are retried after `2 s · 2^(n-1)` (max 5 min) until `max_attempts` (default 3). A master restart
  queues jobs it left `running` again (the interrupted attempt counts); a graceful shutdown re-queues them without
  counting. `runs_on: node` jobs wait for the node channel (M2). Creating a job with a `key` returns the existing
  job of the same kind + key unless it failed or was cancelled.
- Events: `job.created {job}`, `job.updated {job, change: started|progress|retry_scheduled|cancel_requested|requeued}`
  (progress at most once a second), `job.finished {job}`.

## WebSocket events
`/api/v1/events?topics=…` — envelope `{seq, ts, type, project_id?, data, schema_version, request_id?, trace_id?}`. Types: `task.created|updated|deleted`,
`run.queued|context|started|event|ended` (`run.context`: what went into the prompt, task 46), `project.stalled` (task 49: `{until, item_id, runs}`), `budget.exceeded` (task 55: `{scope: run|project|global, spent_usd, limit_usd, until?, run_id?, item_id}`), `inbox.created|answered|resolved`, `node.heartbeat|status|device`,
`account.state`, `memory.created`, `config.changed`, `prompt.changed`, `job.created|updated|finished`, `activity`. Clients resume with `since_seq`.
- Query: `topics` (comma list of types or prefixes, e.g. `task,inbox.created`; unknown → 400; default all),
  `project` (ULID or slug), `since_seq` (replay durable events with a greater seq, then go live).
- Scopes: O, C, R (cookie or `Authorization: Bearer`; errors are HTTP responses before the upgrade). Project
  controller and run tokens only receive events of their own project; N/join → 403.
- Durable events are rows of the activity log (`seq` = cursor); activity types outside the list arrive as
  `activity` with the whole log entry as `data`. `run.event` and `node.heartbeat` are live only and repeat the last
  durable `seq` (dedupe by seq only for durable types). Post-run merges (task 52) are activity types
  `run.merged` / `run.merge_conflict` / `run.merge_failed` with `{repo, branch, base, result {status:
  fast_forward|merged|up_to_date|conflict|missing|error, sha?, files?, message?}, task?}` (one per repo).
- Payload schemas (SPEC §17.22): every stored event has `schema_version`; the payload of each type is a component
  `<Type>EventV<n>` in `/openapi.json` (e.g. `TaskUpdatedEventV1`; registry `EVENT_PAYLOADS` in `@vibem/shared`).
  A breaking change bumps the version and ships a conversion to the previous one for a release; durable consumers
  (webhooks, automations) declare the versions they understand and get converted payloads.
- Close codes: `4410` too far behind (> 10 000 events to replay) → reload state, reconnect without `since_seq`;
  `1013` slow consumer → reconnect with the last seq. The server pings every 30 s.

## Error format
`{error: {code, message, details?}}`, HTTP 4xx/5xx; CLI prints `error <code>: <message>` and exits non-zero.
A stored config that no longer validates (found e.g. while starting a session) answers 409 `conflict` with
`details {reason: config_invalid, layer, errors[{path, message}]}` instead of a 500 (task 429).
