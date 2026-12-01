# Proposal: deployment model for VibeMachine-managed projects (VM-111)

Status: **proposal for owner discussion** — nothing here is decided or built. No implementation tasks exist yet; the
candidate tasks in §6 are filed only after the owner and the project controller agree on the model.
Research run 01M8RJ00G36PKMTYSDTTFKX5YE, 2026-12-01.

## 1. Question

Owner request 2026-11-29 (task VM-111): VibeMachine needs a deployment plan for the projects it builds — and for
VibeMachine itself. Which node a project is deployed on (labels, capabilities, several nodes, external hosts), how
(compose project, systemd unit, registry image, static site, custom script, previews), who builds and where artifacts
live, config and secrets per environment, gates and promotion dev → staging → prod, health checks, rollback and
history, coexistence on small hosts, how runs trigger and verify a deploy, the UI/CLI/API shape, and how VibeMachine's
own dev/prod fits without ever deploying itself.

Why now: environments exist (task 160) but are only "a shell command in a throwaway checkout"; the first real
deploy path (dev :3100 from a job, VM-110 → VM-230/231/232) is half built; the registry work (VM-118 → VM-206..209)
and GHCR images (VM-62) are queued. Without one model these pieces risk growing three different ideas of a deploy.

## 2. Current state

### 2.1 Environments and deployments (built, task 160)

- An environment is `{name, url, gate none|approval, deploy {kind: script, command, timeout_minutes (15),
  memory_mb (1024)}, health {url, expect_status (200), timeout_seconds (60)}}`; a deployment is `{environment,
  status pending_approval|queued|running|succeeded|failed|rejected, commits {repo: sha}, triggered_by, job_id,
  inbox_item_id, error}` — `docs/SPEC.md:1857-1885`, `docs/API.md:557-574`.
- A deploy (owner, controller, automation action `deploy`, schedule action `deploy`) queues job `deployment` with
  **one attempt**; a gated environment opens an approval item (gate `deploy`) first — `docs/API.md:572`,
  `packages/master/src/environments/service.ts:1-8`, decision log 2026-11-27 (`docs/DECISIONS.md:958-963`).
- The job runs the command **like an automation script**: a fresh checkout of the project's repos in a run-image
  container on a node, memory-capped, nothing pushed (`packages/master/src/automations/scripts.ts:1-13`). The node is
  simply **the first ready node by name that speaks protocol 17** (`scripts.ts:86-95`) — there is no target choice.
- The checkout is the repos' branch heads at the time of the job (`script.run` carries only `default_branch`/`merge_to`
  per repo, no commit — `packages/shared/src/schemas/node-protocol.ts:547-557, 860-881`). The deployment records the
  commits it **found** (`service.ts:324`), but nothing can deploy a **chosen** commit, so there is no rollback other than
  "revert in git and deploy again".
- Health = the **master** polls one HTTP URL until the expected status or the timeout (`service.ts:372-395`); a URL only
  reachable on the target node (`127.0.0.1:…`) cannot be checked. A failure opens one keyed `health` inbox item per
  environment, resolved by the next success (VM-166, `service.ts:59-70`).
- Secrets: environments have no secret field; the deploy command gets **all project-scoped secrets** like a run
  (`docs/API.md:121-122`). There is no per-environment configuration (variables) either.
- "compose"/"systemd" deploys are just commands and need Docker or host access in the deploy container, which a plain
  script container does not have (`docs/SPEC.md:1870-1871`).
- Runs cannot deploy: `POST /environments/:id/deploy` is owner + controller only (`docs/API.md:572`). A run can only ask
  the owner through `vibem approve-request deploy …`.
- UI: environment cards on the project's Automations/Environments tab with a Deploy / Request deploy button, health
  pill, gate pill and last deploy (`docs/DESIGN.md:137, 345-347`); environment URLs are Workbench quick links.

### 2.2 Node deploy targets (VM-230 built, VM-231/232 open)

- The owner declares on a node, in `<node data dir>/deploy-targets.json`, what a deploy may do with the host's Docker:
  `targets {<name>: {compose_project, ports, binds, volumes, image_repos, env}}`. The file is never mounted into a
  container, so no run, script or master can widen it; a target naming the compose project of the instance the node
  runs in is refused ("an instance never deploys itself") — `packages/node/src/docker/deploy-targets.ts:1-20, 99-125`,
  `docs/SPEC.md:1872-1885`.
- A deploy container of a target gets its own Docker socket (`deploy-proxy.ts`), filtered to that compose project:
  creates must carry the project label and `<project>-` name, **a memory limit** (`deploy-policy.ts:139`), listed host
  ports and bind sources; no exec/attach/prune/privileged; legacy builds only (`DOCKER_BUILDKIT=0`).
- Wiring an environment to a target (`deploy.target`, the job picks a node advertising the target) is VM-231; the dev
  instance end to end is VM-232. The owner accepted the design and its honest limit (a target that binds the Docker
  socket hands the deployed service host Docker; the boundary is the owner's file + the deploy gate) — assumption on
  VM-110, revisit task VM-250.

### 2.3 Neighbouring pieces

| Piece | What it gives a deploy model | Where |
|---|---|---|
| Placement | labels (`require`/`prefer`), taints, resource fit, work windows, thermal policy — for **runs** only | `docs/SPEC.md:1112-1137` |
| Node resources | `allocatable`, `reserve` (host share), per-run requests/limits; long-running deployed services are **not** counted | `docs/SPEC.md:491-583` |
| Host runtime | systemd transient units with MemoryMax/CPUQuota/TasksMax, run user, `host_setup` — for runs | `docs/SPEC.md:101-165` (task 466–468, VM-33) |
| Docker-in-run | label-scoped socket proxy, siblings capped by `docker_in_run.mem_limit_mb`, ports bound to 127.0.0.1, all removed at run end | `docs/SPEC.md:1412-1431` |
| Previews | per-run origins `<run>-<port>.<suffix>` through the master → node tunnel (sslip.io default, own wildcard domain) | `docs/PREVIEW-DNS.md`, decision 47 |
| Registry | setting `none` (local Docker per node, default) / `gitea` (Gitea Packages) / `external`; no bundled registry container | owner decision 2026-11-29 (memory), VM-118 → VM-206..209 |
| GHCR images | VibeMachine's own images pulled by tag, rollback to the previous reference | VM-62 (backlog) |
| Bootstrap line | any systemd Linux machine joins via a probe; the master runs root commands only in sessions it opened | `docs/SPEC.md:2597-2625` |
| Gate hooks | a gated action can call a signed webhook (CI, host receiver, Gitea Actions) | `docs/DECISIONS.md:826-829` |
| Out of scope v1 | Kubernetes, TLS termination (v1 = LAN + VPN) | `docs/SPEC.md:32-34` |

### 2.4 VibeMachine's own dev and prod (dogfooding)

- dev :3100 = compose project `vibem-dev`, any commit, `vibemachine:deploy-<sha>`; prod :3200 = `vibem-prod`, **only a
  git tag** (`prod-YYYYMMDD-HHMM` cut on a clean `main`), built from a `git archive` export — `internal/docs/DOGFOODING.md`
  (table, §1).
- Both scripts already do what a platform deploy should: per-commit image tags, the run image pinned per instance
  (VM-116), health wait, **automatic rollback to the previous image when unhealthy**, keep current + previous image,
  prune older — `internal/deploy/deploy-dev.sh`, `internal/deploy/deploy-prod.sh`.
- Prod never redeploys itself: only the owner runs `deploy-prod.sh` on the host; prod's runs may deploy only to :3100
  through an environment `dev` (decision 39, `docs/DECISIONS.md:1240-1246`), which waits for VM-231/232.
- M8 still lists "VibeMachine deployed as its own compose project on the Pi" (VM-12, `docs/ROADMAP.md`).

### 2.5 Gaps, in short

1. No target choice (first node by name), no several-node or external-host deploys.
2. One method (a script); compose needs VM-231/232; systemd, image pull and static have no first-class form.
3. Deploys are not pinned to a commit or an artifact: no promotion of "the thing that passed staging", no rollback.
4. Every deploy builds in its own checkout; no artifact is kept or reused (registry work is separate).
5. Secrets are project-wide; no per-environment config.
6. Health only from the master, one URL; no automatic rollback in the platform (only in the owner's scripts).
7. Long-running deployed services are invisible to node resource accounting — on an 8 GB Pi they silently eat the
   memory placement thinks is free.
8. Runs cannot deploy or verify a deploy themselves.

## 3. Comparable self-hosted tools (ideas only)

Docs read on 2026-12-01 (Kamal docs 2.12.0; Coolify v4 docs mentioning v4.7.7; Dokku docs current with 0.39.x;
CapRover, Dokploy, Komodo pages unversioned). Only ideas are taken; no code is read or copied.

| | Kamal | Dokku | Coolify v4 | CapRover |
|---|---|---|---|---|
| Target | `servers` grouped in roles; destinations (`-d staging`) merge their own config [K1]; agentless over SSH, root by default [K2] | one host, `docker-local` scheduler (k3s/Nomad optional) [D1] | servers = localhost or remote hosts over SSH, no agent; a destination = a Docker network on a server; one app may go to several servers [C1][C2][C3] | Docker Swarm; more than one node needs a push registry; apps with persistent data stay on one node [R1] |
| Build | locally or on a remote builder per arch (amd64/arm64), from a clean git clone; push to a registry, pull on servers [K3][K4][K5] | on the host: buildpacks, CNB, Dockerfile, Nixpacks; or a prebuilt image (`git:from-image`, pinned by digest) [D2][D3] | Nixpacks, Dockerfile, Compose, Docker image, Static; on the target or an optional build-only server; registry optional [C4] | `captain-definition`: Dockerfile or image name; builds on the server, CI suggested for heavy images [R2][R3] |
| Config/secrets | `clear` vs `secret` env, secrets per destination file [K6] | `config:set` global < group < app; build-time vs runtime differs by builder [D4] | build-time vs runtime scopes, shared variables per team/project/environment, locked secrets, log redaction; previews get their own set [C5][C6] | env on the service; build args via Dockerfile [R4] |
| Environments/previews | destinations only; no approvals [K1] | none built in; review apps via the official GitHub Action [D5] | project → environments; PR previews `{{pr_id}}.{{domain}}`, deleted on close; no promotion/approval step [C7][C6] | none |
| Health / switch | kamal-proxy checks `/up`, then switches traffic and stops the old container [K7][K4] | `app.json` healthchecks; failing checks → "the previous containers continue to serve traffic"; no checks → process uptime; old containers retire after 60 s [D6] | HTTP/CMD health checks in the container; rolling updates only without host ports/fixed names and not for Compose [C8][C9] | Swarm start-first updates [R5] |
| Rollback / history | `kamal rollback <version>` starts the previous image, "nothing needs to be downloaded"; old containers pruned after 3 days; 5 retained [K8][K1] | no command; a failed deploy keeps the previous image; manual = redeploy an old digest or commit [D3] | older image **with the current configuration**; images to keep locally or the last 10 successful production builds in a registry; API [C10] | "Revert to this version" restores the image, not env/domains/data [R3] |
| Routing/TLS | kamal-proxy on 80/443 by host name, Let's Encrypt (single server) [K7] | nginx default, Caddy/Traefik/HAProxy per app; letsencrypt plugin [D7] | Traefik on 80/443 + Let's Encrypt [C11] | nginx, `<app>.<root domain>` on a wildcard DNS name [R6] |
| Limits | Docker `options` per role (memory, cpus) [K9] | `resource:limit`/`reserve` per process type, also for **builds** [D8] | CPU/memory per app [C12] | Swarm service override (`MemoryBytes`) [R7] |
| Triggers | CLI, hooks, deploy lock [K4] | git push, `git:sync`, CLI, CI | git app/webhooks, API `POST /deploy` (`cancel_previous`), UI [C13][C14] | per-app webhook, CLI, tarball, image name [R8] |

Also looked at: **Dokploy** (Docker + Traefik; remote servers over SSH; build servers push to a registry; PR previews
capped at 3 per app; rollback via Swarm health or registry images [P1][P2][P3]), **Komodo** (a small stateless
*Periphery agent* per server; stacks and builds; resource syncs from git shown as a diff and applied after confirmation
[M1][M2]) and **Portainer** (git-backed stacks redeployed on webhook/poll [N1]).

What fits VibeMachine:

- **Agent on the target beats SSH** for us (Komodo's Periphery is the closest analogue): VibeMachine already has a
  node agent with a pinned channel, telemetry and a bootstrap line; Kamal/Coolify/Dokploy's SSH model would add a
  second transport and hand the whole host to a key. → targets are nodes (T2/T5).
- **Owner-side boundary**: none of the four limits *what* a deploy may do on a host beyond Docker itself; our
  `deploy-targets.json` + scoped proxy (VM-230) is stricter and stays.
- **Keep N releases, roll back without rebuilding** (Kamal: previous image, no pull; Coolify: images to keep / last 10
  in the registry; CapRover: version history). Dokku's "rebuild an old commit" is slow on a Pi. → keep 2 releases per
  target, rollback = re-release a recorded artifact.
- **Say what a rollback restores.** Coolify uses the old image with the *current* config; CapRover restores the image
  only. VibeMachine has entity history (§17.18), so a deployment can record the environment version it used and a
  rollback can re-apply both — or say plainly that it does not.
- **Health gate before switching, old one keeps serving on failure** (Dokku, Kamal). On one Pi a true blue/green
  doubles memory, so v1 is "stop-start + auto-rollback"; zero-downtime is an opt-in per environment, refused (not
  silently degraded, as Coolify does) when a fixed host port makes it impossible.
- **Build once on a capable node, targets only pull** (Coolify build server, Dokploy build servers, Kamal remote
  builder per arch) → phase 3 with the Gitea registry; **limit builds too** (Dokku's `build` resource type) because
  builds are what take a Pi down.
- **Separate build-time and runtime values; previews never get prod secrets** (Coolify fixed exactly that in v4.7.7)
  → environment-scoped secrets (S2).
- **Previews on a URL template with a cap and cleanup on close** (Coolify, Dokploy) → our preview host names already
  exist; preview environments later with a TTL and a per-project cap.
- **Collapse bursts**: Coolify's `cancel_previous` — agents may trigger many deploys; queue at most one pending deploy
  per environment (today: 409 while one is active).
- **Avoid**: Swarm or another orchestrator (CapRover — registry mandatory, heavy for 1–3 small hosts); a bundled
  proxy with ACME (TLS is out of scope for v1); host validation that installs or restarts Docker (Coolify) — it would
  break "leave the host alone".

## 4. Options

Each axis has options; §4.8 combines them into whole models.

### 4.1 Where a deploy runs (targets)

| Option | How | Pros | Cons |
|---|---|---|---|
| **T1. First connected node** (today) | `pickNode()` | nothing to configure | random once a second node joins; no isolation |
| **T2. Owner-declared node targets** (VM-230, generalised) | the owner names targets in the node's `deploy-targets.json`; an environment names a target; the master picks the node that advertises it | the host boundary stays on the host, out of reach of agents (fits decisions 5/7 of the security model); already built for compose | one file per node to write by hand; a UI can only show it |
| **T3. Label selector** | environment `target: {require: {role: web}}` like run placement | flexible, several nodes | a label is master data — an agent-writable controller could point a deploy at any matching node; needs T2 underneath anyway |
| **T4. External hosts over SSH** (Kamal-style) | vault SSH key, the deploy container runs `ssh`/`docker -H ssh://` | no agent on the target | the whole host trusts the key; no resource reporting, no health from inside, a second transport to secure; the bootstrap line already turns any systemd Linux box into a node |
| **T5. Deploy-only node** | any machine joins (bootstrap line) with a taint like `deploy-only:NoSchedule` and `runtime.allowed_modes` empty; it runs no agent sessions, only deploy jobs | one transport, one trust model, resource and health telemetry for free | a node process on every target (~node RAM), a VibeMachine version on servers |

### 4.2 How (methods as pluggable strategies)

A node-side `DeployStrategy {plan, apply, status, rollback, prune}` per kind, registered like the other extension
interfaces (`packages/shared/src/extensions/`, decision log task 152). Candidates:

| Strategy | Release = | Rollback | Needs on the target | Fit |
|---|---|---|---|---|
| **script** (today) | whatever the command does | none (redeploy an old commit) | the deploy container | escape hatch; keep forever |
| **compose** | `docker compose -p <target project> up -d` with the image tag of this deployment (`<repo>:<env>-<sha>`) | previous tag, kept per target (like `deploy-dev.sh`) | Docker, a T2 compose target | the main path for web apps and for VibeMachine dev; VM-231/232 build half of it |
| **image** | compose (or one container) with a **pulled** image reference/digest, nothing built on the target | previous digest | Docker + registry (VM-206/208) | promotion of an artifact; multi-node; small targets that should not build |
| **systemd** | a release directory `releases/<sha>/` + `current` symlink + a unit `vibem-app-<project>-<env>.service` with MemoryMax/CPUQuota from the environment | switch the symlink back, restart | root node with the host runtime (task 466) | daemons, Pis without Docker, hardware access |
| **static** | a build output directory synced to `releases/<sha>/`, atomic `current` switch | switch back | a bind dir declared in the target; served by the owner's web server, or by the master through an environment host name (§4.6) | docs sites, SPAs; cheap |
| **preview** | compose/static per task or branch, named `<env>-<task>`, TTL | delete | as compose/static | review apps; later |

### 4.3 Who builds and where artifacts live

| Option | Pros | Cons |
|---|---|---|
| **B1. Build on the target in the deploy job** (today, Dokku/CapRover style) | no registry, native arch automatically | every environment rebuilds → "staging passed" says nothing about the prod build; builds on a busy Pi compete with runs |
| **B2. Build job on any node of the target's arch → registry → targets pull** (Kamal/Coolify-with-registry style) | build once, promote the same digest; small targets never build | needs a registry (`gitea`/`external`, VM-206); arch-matched builder (no QEMU for production images, hard rule 4) |
| **B3. External CI builds, VibeMachine only releases** | uses Gitea Actions/GitHub Actions if the owner has them | a second system; webhooks for status (gate hooks already exist) |
| **B4. Local image cache only** (`registry: none`): build on node A, `docker save | load` via the master to node B | works without a registry | slow on big images, master disk/memory; VM-181 chose "build on the target" over this for node images |

Artifact record per deployment: `artifact {kind image|archive|none, ref, digest, arch, built_from {repo: sha},
build_job_id}` — so promote and rollback re-release a recorded artifact instead of rebuilding.

### 4.4 Config and secrets per environment

| Option | Pros | Cons |
|---|---|---|
| **S1. Project secrets for every deploy** (today) | simple | prod credentials reach every environment's deploy container and every run of the project |
| **S2. Environment variables + environment-scoped secrets**: `environment.vars {NAME: value}` (versioned, entity history) and secrets with a scope `environment:<id>`, given to the deploy container **and** written for the deployed service (compose `.env` file / systemd `EnvironmentFile=` 0600, never in git or logs) | per-env values, prod secrets reach only prod's deploy; runs of the project never see them | a new scope in the vault; renames must follow (VM-105 pattern) |
| **S3. Secrets only on the target node** (in `deploy-targets.json` `env`) | never leave the host | not editable in the UI; no rotation story; fine for host-specific paths (already used so) |

### 4.5 Promotion, gates and approvals

| Option | Pros | Cons |
|---|---|---|
| **P1. Independent environments** (today): each deploys its branch head | simple | prod may get a commit staging never saw |
| **P2. Ordered stages with `promote_from`**: prod accepts only an artifact (or commit set) that **succeeded** in its `promote_from` environment; `vibem promote staging prod` re-releases that artifact; gate per environment (`none`, `approval`) | the "same bits" guarantee; one click per stage; fits the existing gate/inbox | needs artifact records (§4.3) or at least commit pinning |
| **P3. Git-tag driven** (VibeMachine prod today): a stage deploys only tags matching a pattern | familiar; works without registry | tags are created by whom? (agents must not cut prod tags) |

Gates: keep `gate: none|approval` per environment; add an **owner-set standing approval** per environment
(`gate: {kind: approval, standing_until?}` or a Danger-zone style time switch, `docs/DESIGN.md:414-420`), so runs can
deploy `dev` freely for a period while `prod` always asks.

### 4.6 Health, routing, rollback, history

- **Health**: (a) master HTTP check (today); (b) **checked on the target node** (127.0.0.1 URLs, container
  healthchecks, `systemctl is-active`) and reported in the job; (c) a command health (`curl`, a smoke script) in the
  deploy container; (d) **agent verification**: an optional test run against the environment URL after the deploy
  (spends provider limits — only when the owner opts in per environment).
- **Auto-rollback**: compose/image/systemd/static strategies re-release the previous successful deployment when the
  health fails (`on_unhealthy: rollback | keep`, default rollback for gated environments) — what `deploy-dev.sh` and
  `deploy-prod.sh` already do by hand.
- **Routing**: (a) only a URL link (today); (b) **environment host names through the master** like previews:
  `<env>--<project>.<suffix>` → tunnel → target node port, owner auth optional per environment — zero DNS work beyond
  the existing preview wildcard (`docs/PREVIEW-DNS.md`); (c) a bundled reverse proxy (Traefik/Caddy) per node — more
  moving parts, TLS is out of scope for v1 (`docs/SPEC.md:33`).
- **History**: deployments already form a history; add `artifact`, `source` (`branch|commit|tag|deployment`),
  `rollback_of`, `promoted_from`, the target node, and the strategy's release id; keep N releases per target
  (default 2, like the dogfooding scripts).

### 4.7 Coexistence and limits (Pi rules)

- Names: everything a strategy creates is `<prefix><project>-<env>…` where the target's compose project / unit prefix
  is declared by the owner (VibeMachine's own: `vibem-`; managed projects: the owner's choice, e.g. `app-<project>-<env>`
  — open question).
- Ports: only the target's declared `ports` (already enforced by the deploy proxy).
- Memory: every container/unit has a limit (enforced for compose by `deploy-policy.ts:139`; systemd via MemoryMax).
  **New**: deployed services' limits are subtracted from the node's `allocatable` for runs (a `deployments` line in
  the node's resource view, VM-130's `reserve` concept), so placement stops counting memory a running app already holds.
- Builds: one deploy build per node at a time, `-j2` equivalents via env; `df -h` floor checked like image builds.

### 4.8 Whole models

| Model | Summary | Effort | Risk |
|---|---|---|---|
| **M-A. Scripts only** | keep `script`, add target choice (T2) and docs/templates for compose/systemd commands | S | every project re-invents health, rollback, naming; agents write deploy scripts with host power |
| **M-B. Typed environments on owner-declared targets** | T2 (+T5 later) · strategies compose/image/systemd/static + script · B1 now, B2 when a registry exists · S2 · P2 · node-side health + auto-rollback · environment host names | M→L, phased | more product surface; each strategy needs fake-backed tests |
| **M-C. Delegate to an external PaaS** (run Coolify/Dokku/CapRover beside VibeMachine; deploy = webhook) | reuse a mature tool via gate hooks | S in VibeMachine, L in ops | a second self-hosted platform on the Pi (RAM), two UIs, its own agents/proxy; history and health live elsewhere; fights the Pi limits and the "leave the host alone" rule |
| **M-D. External CI + VibeMachine releases** | B3 + P2 | M | needs CI the owner may not have; fine as an optional input to M-B |

## 5. Recommendation

**M-B: typed environments on owner-declared node targets, built in small phases, with `script` kept as the escape
hatch.**

Why:

- It extends what exists instead of replacing it: environment/deployment tables, the job, the gate, health items
  (task 160, VM-166), and the VM-230 target boundary, which the owner already accepted (VM-110 assumption).
- The security boundary stays where the owner put it: **the host decides what may be deployed where** (target file on
  the node), the master only names a target, agents only trigger what an environment allows. External hosts become
  nodes (bootstrap line) instead of SSH keys in the vault.
- It turns the owner's proven dogfooding scripts (per-commit tags, health wait, auto-rollback, keep 2 images) into
  the platform's behaviour for every project.
- It respects the Pi: no bundled PaaS or proxy, memory limits everywhere, deployed services counted in node resources.

Concretely the recommended model:

```yaml
environment:
  name: staging                     # [a-z][a-z0-9-]{0,39}
  stage: 1                          # order for promotion (dev 0, staging 1, prod 2)
  target: web                       # node deploy target name (owner-declared on the node); several = later
  strategy: compose                 # script | compose | image | systemd | static
  source: { branch: main }          # or { tag: "v*" } or { promote_from: dev }
  build: { on: target }             # target (B1) | builder (B2, needs a registry) | external (B3)
  compose: { file: deploy/compose.yml, service_image: APP_IMAGE }   # per strategy
  vars: { LOG_LEVEL: info }         # versioned, visible
  secrets: [DATABASE_URL]           # vault secrets scoped environment:<id>
  health: { on: target, url: http://127.0.0.1:8080/health, expect_status: 200, timeout_seconds: 60 }
  on_unhealthy: rollback            # rollback | keep
  switch: stop_start                # stop_start (default, one copy in memory) | start_first (opt-in; refused with fixed host ports)
  build_limits: { memory_mb: 1536 } # builds are capped like runs
  keep_releases: 2
  gate: approval                    # none | approval (+ standing approval until <time>, owner-set)
  runs_may_deploy: false            # runs of the project may trigger it (gate still applies)
  expose: { host: true, auth: owner }   # <env>--<project>.<preview suffix> through the master
  url: http://staging-myapp.10-0-1-140.sslip.io:3100/
```

```text
deployment: { environment, environment_version, source {branch|commit|tag|deployment}, commits {repo: sha},
  artifact {kind, ref, digest, arch}, node, target, strategy, release_id,
  status pending_approval|queued|building|releasing|verifying|succeeded|failed|rolled_back|rejected,
  rollback_of?, promoted_from?, triggered_by, job_id, health {checks[]}, logs }
```

A rollback re-applies the old artifact **with the environment version that deployment recorded** (vars, secret names,
strategy settings from entity history, §17.18); secret *values* are the current ones (the vault keeps no old values).
This is stricter than Coolify (old image + current config) and CapRover (image only), and the deployment says which
version it applied.

CLI/API shape (additions to `docs/API.md` "Environments"):

| Action | API | CLI |
|---|---|---|
| deploy a branch head / commit / tag | `POST /environments/:id/deploy {source?}` | `vibem deploy <env> [--commit sha \| --tag t] [--wait]` |
| promote | `POST /environments/:id/deploy {source: {deployment: <id>}}` (must have succeeded in `promote_from`) | `vibem promote <from-env> <to-env>` |
| roll back | `POST /environments/:id/rollback {to?: <deployment id>}` (default: last succeeded before the current) | `vibem rollback <env> [--to id]` |
| live status | `GET /environments/:id/status` → release, image/digest, containers/units with memory, health | `vibem env status <env>` |
| targets of a node (read-only) | `GET /nodes/:id` capabilities `deploy_targets[]` (+ refused with reasons) | `vibem node show <n>` |
| logs | `GET /deployments/:id` + job logs | `vibem deployment logs <id>` |
| external record | `POST /environments/:id/deployments/record {commits, artifact, status}` (owner token / CI) | `vibem deployment record …` |

Runs: `vibem deploy <env> --wait` is allowed for a run when the environment has `runs_may_deploy: true`; a gated
environment still opens the approval item (and the run waits like `approve-request`). The command prints the result,
the URL and the health checks, so the run verifies in the same session (curl through the preview/host name, or a
Playwright check against the URL) and records it in its handoff.

VibeMachine itself:

- dev :3100 stays the target `dev` (compose project `vibem-dev`) — VM-231/232 are phase 0 of this model; later its
  environment switches from `script` (`internal/deploy/deploy-dev.sh`) to the built-in compose strategy.
- prod :3200 stays **outside** VibeMachine's control: the owner runs `deploy-prod.sh` on the host; the target loader
  keeps refusing an instance's own compose project. The only change offered: the prod script **records** the
  deployment in prod (`vibem deployment record`), so history, health items and the environment card show prod too,
  without prod ever executing it.
- VM-62 (GHCR images) is the `image` strategy for VibeMachine's own images and is unaffected.

## 6. Phased plan (candidate tasks — not filed)

Sizes: S ≤ 1 run, M 1–2 runs, L 3+ runs. Each step ships and is useful on its own.

**Phase 0 — finish the dev path (already filed)**: VM-231 (environment → target, scoped proxy), VM-232 (dev :3100 from
a job), VM-27 (redeploy-dev automation template) after them.

**Phase 1 — pin, record, roll back (no new methods)**

| # | Candidate task | Size |
|---|---|---|
| 1.1 | Deploy a chosen source: `script.run` (and the target job) checks out given commits; `deploy {source: branch\|commit\|tag\|deployment}`; deployment stores `source` | M |
| 1.2 | Rollback = redeploy a previous succeeded deployment's commits with its recorded environment version (`POST /environments/:id/rollback`, `vibem rollback`), history fields `rollback_of`, `environment_version` | S |
| 1.3 | Target choice for every deploy: environments must name a target (or `any`, today's behaviour, for script); refuse when no node advertises it; node page lists its targets read-only | S |
| 1.4 | Health on the target node (127.0.0.1 URLs, command checks) in addition to the master check; checks listed in the deployment | S |
| 1.5 | Environment `vars` and environment-scoped secrets (vault scope `environment:<id>`, rename-safe); deploy containers stop getting all project secrets for gated environments | M |
| 1.6 | `runs_may_deploy` + `vibem deploy --wait` for runs, standing approval per environment (owner-only, time-limited) | M |
| 1.7 | `deployment record` for externally run deploys (prod's owner script, CI) | S |

**Phase 2 — built-in compose strategy (the dogfooding scripts, generalised)**

| # | Candidate task | Size |
|---|---|---|
| 2.1 | `DeployStrategy` interface on the node + `compose` strategy: per-deployment image tag, `up -d`, health, auto-rollback to the previous tag, keep N, prune — fake Docker tests | L |
| 2.2 | Deployed services in node resources: limits of running deployments reduce run `allocatable`; node page shows them | M |
| 2.3 | `GET /environments/:id/status` + environment card live status (release, memory, health) | M |
| 2.4 | Switch VibeMachine's `dev` environment from `script` to `compose` (DOGFOODING, internal repo) | S |

**Phase 3 — build once, promote the same artifact (after the registry, VM-206/208)**

| # | Candidate task | Size |
|---|---|---|
| 3.1 | `build: builder` — a build job on a node of the target's arch pushes `<registry>/<project>:<sha>` and records the digest | L |
| 3.2 | `image` strategy (pull by digest, no build on the target) | M |
| 3.3 | Stages + `promote_from` + `vibem promote`; prod refuses artifacts that did not succeed in its `promote_from` | M |

**Phase 4 — more methods**

| # | Candidate task | Size |
|---|---|---|
| 4.1 | `static` strategy (release dirs + `current` switch in a declared bind dir) | M |
| 4.2 | `systemd` strategy on host-runtime nodes (release dirs, `vibem-app-*` units with MemoryMax/CPUQuota, rollback) — target kind `systemd` in `deploy-targets.json` | L |
| 4.3 | Environment host names through the master (`<env>--<project>.<suffix>`, owner auth optional) | M |

**Phase 5 — scale out (only when needed)**

| # | Candidate task | Size |
|---|---|---|
| 5.1 | Several targets per environment (sequential, stop at the first failure, roll all back) | M |
| 5.2 | Deploy-only nodes (bootstrap line option, taint + no agent modes) | S |
| 5.3 | Preview environments per task/branch with TTL and auto-cleanup | L |
| 5.4 | Optional agent verification run after a deploy (opt-in per environment; spends provider limits) | M |

## 7. Open questions for the owner

1. **Model**: M-B as recommended, or the lighter M-A (scripts + target choice only) for now?
2. **External hosts**: are targets always VibeMachine nodes (deploy-only nodes via the bootstrap line), or do you want
   SSH-only targets (Kamal-style, a vault key) as well?
3. **Builds**: build on the target (no registry) as the default until the registry exists, then build-once/promote —
   or require a registry for staging/prod from the start?
4. **Secrets**: may gated environments stop receiving all project secrets (only their own scope)? This changes what
   existing deploy commands see.
5. **Runs and deploys**: may runs trigger `dev`-like environments themselves (`runs_may_deploy`), and should a standing
   approval (time-limited, owner-set) exist for them?
6. **Routing**: should VibeMachine expose environments under host names through the master (like previews), or stay
   link-only and leave routing to your own proxy?
7. **Naming of managed projects' objects**: what prefix should targets for non-VibeMachine projects use
   (`app-<project>-<env>`?), given hard rule 2 reserves `vibem-` for VibeMachine itself?
8. **VibeMachine prod**: keep it fully manual (recommended) with only a `deployment record` from the script, or
   allow a gated `prod` environment executed by the **dev** instance (a different instance, so not "self")?
9. **Agent verification** after deploys: wanted at all, given it spends provider limits?
10. **Zero-downtime**: is stop-start with auto-rollback enough for v1 (one copy in memory on the Pi), with start-first
    as an opt-in per environment?

## 8. Sources

Inside (this repo, commit `6f2ea2a6` and the internal repo at this run's checkout):

- `docs/SPEC.md` §1.2 (32-34), §3.4 (101-165), §4.7.1 (491-583), §8 (1112-1137), §12 Docker-in-run (1412-1431),
  §17.12 (1857-1885), §17.36 (2597-2625)
- `docs/API.md` 121-122 (secrets of environments), 557-574 (Environments), 572 (who may deploy)
- `docs/DECISIONS.md` 39 (dogfooding, 84-88), 2026-11-25 task 152 extension interfaces (335), 47 (preview host names, 116-120), 2026-11-26 task 53 gate hooks
  (826-829), 2026-11-27 task 160 (958-963), 2026-11-29 task 222 prod instance (1240-1246), 2026-11-30 VM-181
  (1465-1475), 2026-12-01 VM-116 (1549-)
- `docs/DESIGN.md` 137, 345-347 (environment cards), 414-420 (Danger zone time switches)
- `docs/PREVIEW-DNS.md`, `docs/ROADMAP.md` (M5.5, M8)
- `packages/master/src/environments/service.ts` (1-8, 300-336, 372-395), `packages/master/src/automations/scripts.ts`
  (1-13, 86-95), `packages/shared/src/schemas/node-protocol.ts` (547-557, 860-881),
  `packages/node/src/docker/deploy-targets.ts` (1-20, 99-125), `deploy-policy.ts` (99-139), `deploy-proxy.ts` (1-45)
- `internal/docs/DOGFOODING.md`, `internal/deploy/deploy-dev.sh`, `internal/deploy/deploy-prod.sh`
- Tasks VM-12, VM-27, VM-62, VM-110 (+ its accepted assumption), VM-118, VM-206..209, VM-230, VM-231, VM-232, VM-250;
  memory: "Container registry: Gitea's built-in registry, no separate bundled registry" (owner decision 2026-11-29)

Outside (all read 2026-12-01; facts marked in §3; spot-checked verbatim: K8, D6, C10):

- [K1] Kamal configuration overview — https://kamal-deploy.org/docs/configuration/overview/ (Kamal 2.12.0)
- [K2] Kamal SSH — https://kamal-deploy.org/docs/configuration/ssh/
- [K3] Kamal builders — https://kamal-deploy.org/docs/configuration/builders/
- [K4] Kamal deploy command — https://kamal-deploy.org/docs/commands/deploy/
- [K5] Kamal Docker registry — https://kamal-deploy.org/docs/configuration/docker-registry/
- [K6] Kamal environment variables — https://kamal-deploy.org/docs/configuration/environment-variables/
- [K7] Kamal proxy — https://kamal-deploy.org/docs/configuration/proxy/
- [K8] Kamal rollback — https://kamal-deploy.org/docs/commands/rollback/
- [K9] Kamal roles — https://kamal-deploy.org/docs/configuration/roles/
- [D1] Dokku schedulers — https://dokku.com/docs/deployment/schedulers/scheduler-management/
- [D2] Dokku builders — https://dokku.com/docs/deployment/builders/builder-management/
- [D3] Dokku git / image deploys — https://dokku.com/docs/deployment/methods/git/, https://dokku.com/docs/deployment/methods/image/
- [D4] Dokku environment variables — https://dokku.com/docs/configuration/environment-variables/
- [D5] Dokku GitHub Action (review apps) — https://github.com/dokku/github-action
- [D6] Dokku zero-downtime deploys — https://dokku.com/docs/deployment/zero-downtime-deploys/
- [D7] Dokku proxy management — https://dokku.com/docs/networking/proxy-management/; letsencrypt plugin https://github.com/dokku/dokku-letsencrypt
- [D8] Dokku resource management — https://dokku.com/docs/advanced-usage/resource-management/
- [C1] Coolify servers — https://coolify.io/docs/knowledge-base/server/introduction
- [C2] Coolify destinations — https://coolify.io/docs/core/networking/destinations/overview
- [C3] Coolify multi-server deployments — https://coolify.io/docs/core/infrastructure/scaling/multi-server-deployments
- [C4] Coolify build packs — https://coolify.io/docs/applications/build-packs/overview
- [C5] Coolify environment variables — https://coolify.io/docs/knowledge-base/environment-variables
- [C6] Coolify preview deployments — https://coolify.io/docs/applications/ci-cd/github/preview-deploy
- [C7] Coolify concepts — https://coolify.io/docs/get-started/concepts
- [C8] Coolify health checks — https://coolify.io/docs/knowledge-base/health-checks
- [C9] Coolify rolling updates — https://coolify.io/docs/knowledge-base/rolling-updates
- [C10] Coolify rollbacks — https://coolify.io/docs/applications/deployments/rollbacks
- [C11] Coolify Traefik — https://coolify.io/docs/knowledge-base/proxy/traefik/overview
- [C12] Coolify application configuration — https://coolify.io/docs/applications/configuration/overview
- [C13] Coolify CI/CD — https://coolify.io/docs/applications/ci-cd/introduction
- [C14] Coolify deploy API — https://coolify.io/docs/api-reference/api/operations/deploy-by-tag-or-uuid
- [R1] CapRover cluster — https://caprover.com/docs/app-scaling-and-cluster
- [R2] CapRover captain-definition — https://caprover.com/docs/deployments/captain-definition
- [R3] CapRover builds and logs — https://caprover.com/docs/deployments/builds-logs
- [R4] CapRover applications — https://caprover.com/docs/applications
- [R5] CapRover scaling — https://caprover.com/docs/scaling
- [R6] CapRover domains — https://caprover.com/docs/domains
- [R7] CapRover advanced app config — https://caprover.com/docs/applications/advanced
- [R8] CapRover deployments — https://caprover.com/docs/deployments, https://caprover.com/docs/deployments/git
- [P1] Dokploy core — https://docs.dokploy.com/docs/core; [P2] remote servers https://docs.dokploy.com/docs/core/remote-servers;
  [P3] previews / rollbacks https://docs.dokploy.com/docs/core/applications/preview-deployments,
  https://docs.dokploy.com/docs/core/applications/rollbacks
- [M1] Komodo intro — https://komo.do/docs/intro; [M2] resource syncs https://komo.do/docs/automate/sync-resources
- [N1] Portainer stacks — https://docs.portainer.io/user/docker/stacks/add
