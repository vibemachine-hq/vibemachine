# VibeMachine — specification

Status: draft v1 (2026-11-24), agreed with the owner in planning chat. Language of this file: English (it is read by
the agents that build VibeMachine). The UI is English-only (owner decision).

## 1. What it is

VibeMachine is a self-hosted platform for **autonomous software development by AI coding agents** (Claude Code and
Codex CLI) on a small cluster of the owner's machines — from a single small arm64 board (the reference host is a
Raspberry Pi 5 with 8 GB) to a few PCs and servers. It replaces the usual pair of a web UI for agent CLIs plus a
shell supervisor that loops sessions over a task file.

The owner talks to a **controller** (one pinned chat per project + one global). Controllers plan, create and edit
tasks, change configuration and answer for the owner where allowed. **Runs** (unattended dev / test / merge
sessions) execute tasks in Docker containers on **nodes**. Everything an agent needs from the owner goes to one
**inbox**. The goal is maximum useful work per token: cheap structured tools, small context, no idle runs.

### 1.1 Principles
1. **State lives in the master database, not in chats or markdown files.** Chats can be restarted at any moment.
2. **One tool surface for everyone**: REST API ⇄ CLI `vibem` (1:1) ⇄ built-in MCP server `vibem-mcp` (same
   operations, §13.1). Unattended runs use the CLI by default (cheapest in context); controllers use the built-in MCP
   and built-in skills (owner 2026-11-25). Each surface is generated from the same zod schemas.
3. **Hard guarantees in the runtime, not in prompts**: push targets, secrets, devices, resource limits, token scopes.
4. **Token economy**: compact CLI output, task-scoped context assembly, stable prompt prefixes (prompt caching),
   cheaper models for test mode where configured, stall detection, no idle sessions.
5. **Single owner.** No multi-user model. Auth = owner session + scoped API tokens.
6. **Written from scratch** (no code copied from copyleft projects; AGPL tools may be read for ideas and behaviour
   only). Building blocks are permissive libraries (MIT/Apache/BSD/ISC). VibeMachine is MIT-licensed (© VibeMachine
   contributors) and keeps all deps permissive. Third-party code that is copied
   must be permissive and attributed in `THIRD_PARTY.md`.

### 1.2 Out of scope for v1
Multiple users/roles, Kubernetes, non-git VCS, providers other than Claude Code and Codex CLI, TLS termination in the
master itself (v1 = LAN + VPN; an optional Caddy proxy in front is bundled since task VM-13, §3), parallel runs within
one project.

## 2. Glossary

| Term | Meaning |
|---|---|
| **Master** | The process with API, UI, scheduler, DB, inbox, notifications. One per cluster. |
| **Node** | A machine that executes runs in Docker. The master host is also a node (role `master+node`). |
| **Project** | A unit of work: name, N repos, config overrides, tasks, memory, controller, runs. |
| **Controller** | A pinned, long-lived interactive agent chat. Global (all projects) or per project. |
| **Run** | One unattended agent session in a container: mode `dev`, `test` or `merge`. |
| **Chat** | A manual interactive session in a project (like a chat in an agent web UI). |
| **Task** | Unit of work in a project backlog. |
| **Inbox item** | Something that needs the owner: question, approval, blocked, owner task, proposal, limit. |
| **Account** | A Claude or Codex login (subscription or API key) with its own usage limits. |
| **Memory** | Structured project knowledge: decisions, facts, run summaries, project state. |

## 3. Architecture

```
               ┌───────────────────────── master (role=master[+node]) ─────────────────────────┐
 Browser/PWA ──┤ HTTP API + WS /events · Web UI · Scheduler · Inbox · Push · Controllers mgr    │
 Telegram   ───┤ SQLite (WAL) · secrets vault · transcripts/artifacts volume · Git provider     │
               └───────▲───────────────────────────────▲────────────────────────────────────────┘
                       │ WSS, node-initiated            │
               ┌───────┴────────┐               ┌──────┴─────────┐
               │ node (Pi 5)    │               │ node (x86_64)  │  …
               │ docker runtime │               │ docker runtime │
               │ device manager │               │ device manager │
               └───────┬────────┘               └──────┬─────────┘
                       └──────── git (Gitea: bundled or external) ────────┘
```

### 3.1 Packaging
- **One Docker image `vibemachine`** (multi-arch arm64 + amd64), role chosen by env `VIBEM_ROLE=master|node|master+node`.
  With `master+node` (default) the master joins itself after it listens (internal single-use join token, node named
  `$VIBEM_NODE_NAME`, else the host name; compose sets `master`) and runs the node agent in-process over loopback;
  each start re-registers that node, so no node token is stored (task 32). Role `node` joins once with
  `VIBEM_MASTER_URL` + `VIBEM_JOIN_TOKEN` (node token in `/data/node.json`) and then runs `vibem-node run`.
  The image's `HEALTHCHECK` (`vibem-healthcheck`) follows the role (task VM-454): master and `master+node` probe
  `GET /api/v1/health` on `VIBEM_PORT`; `node` runs `vibem-node health`, which reads the health file `vibem-node run`
  rewrites every 15 s and on every state change (`node-health.json` next to the node config, `$VIBEM_NODE_HEALTH_FILE`):
  healthy while connected to the master or reconnecting for at most 5 min, Docker answering (`GET /version`; not
  checked in the test replay mode) and the file at most 90 s old.
- **Run base image `vibemachine-run`** (multi-arch): git, Node 22, Python 3 + uv, Chromium's system libraries and
  fonts, common build tools, the `vibem` CLI, gitea-mcp (until task 291). Claude Code, Codex, Playwright + its Chromium
  and the npm/PyPI MCP servers are node tools installed on first use (§17.30, §13, decision 45). Projects extend it with
  `.vibemachine/Dockerfile` (in the workspace repo). Every tool is pinned by a build arg and listed in the image label
  `io.vibemachine.versions`; the default user is `vibem` (uid 1000), workdir `/workspace`, but the node starts runs
  as **its own uid:gid** (owner of the session repos; the entrypoint gives an unknown uid a passwd entry via
  nss_wrapper and a writable `HOME`, task 207); a push to a repo outside `push_allow` ends in the image's
  `git-remote-vibem-push-denied` helper with a readable message (task VM-153: no push from runs by design — commit on
  the run's branch, the platform pushes and merges it after the run; reference/read-only repos are not merged;
  `vibem run push` saves committed work early, task VM-154; the run prompt says so and lists the session's repos with role, path, `merge_to` and whether they are merged); one Chromium — the one the node's `playwright` tool
  downloaded, reached through the image's `/usr/local/bin/chromium` wrapper — serves Playwright and both browser MCPs
  (no Google Chrome on arm64).
- `docker compose` with profiles: `master` (master+node by default), `node`, `ntfy`,
  and the TLS proxy (task VM-13: the override file `docker-compose.proxy.yml` adds Caddy `caddy:2.8.4-alpine` to the
  `master` profile — HTTPS with `tls internal` or Let's Encrypt, HSTS, HTTP → HTTPS, WebSockets and streams passed
  through, 64 MB — at a fixed address on a network of its own that the master trusts via `VIBEM_TRUSTED_PROXIES`, so
  the session cookie is `Secure` and the client address is the browser's; `scripts/proxy-it.sh`). The bundled Gitea profile (task VM-10) is removed (VM-1453): the built-in git server is the
  bundled git host; an install that ran it keeps the orphaned container and its volumes, and the master turns the env
  `gitea` provider whose URL went away into an added (external) Gitea with the same URL, owner and token secret
  (`GitProviderService.seed`; `VIBEM_GITEA_URL` set again hands it back to the env). Migration: docs/INSTALL.md. Runs from a compose master/node (task 232): the service gets the Docker socket
  (`group_add` = the socket's gid `VIBEM_DOCKER_GID`), runs as `VIBEM_UID:VIBEM_GID` (owner of the node data dir, so
  workspaces and run containers share one uid; default 1000; a uid the image does not know gets a `vibem` passwd entry from the entrypoint — ssh refuses a uid without one — in the image's writable `/etc/passwd`/`/etc/group`, with no setuid/setgid binary left in the image, VM-1325) and keeps the node data dir in a **host directory
  bind-mounted at the identical path** (`VIBEM_NODE_DATA_DIR` → `VIBEM_NODE_DATA`), because the Docker daemon resolves
  run-container bind mounts (workspaces, accounts, tools) on the host. `VIBEM_RUN_MASTER_URL` is the master URL run
  containers can reach (the in-process node's own URL is loopback inside the master container); `VIBEM_RUN_IMAGE`
  picks the run image. A deploy script sets all of it (`scripts/lib/compose-host.sh`: node data dir e.g.
  `~/.local/share/vibemachine/node` of the host user) and hands the data volume to that user; `scripts/compose-smoke.sh` proves a mock run end to end.
- **Release compose (task VM-1331):** `docker-compose.release.yml` is an overlay on `docker-compose.yml` that runs the
  published images without a build: `-f docker-compose.yml -f docker-compose.release.yml` (or `COMPOSE_FILE` in `.env`)
  with `VIBEM_TAG` (required: `vX.Y.Z`, `latest`, `main`, `sha-<short>`) and `VIBEM_REGISTRY` (default
  `ghcr.io/vibemachine-hq`). It resets `build` of the master and node services, sets `VIBEM_IMAGE` and
  `VIBEM_RUN_IMAGE` (default `<registry>/vibemachine-run:<tag>`) and adds a one-shot `run-image` service (profiles
  master and node) that pulls the run image and exits, because the node starts run containers from local images only.
  `VIBEM_IMAGE` (task VM-62) replaces the whole master/node reference (`VIBEM_TAG` is then not needed), typically a
  release pinned by digest, `<registry>/vibemachine:vX.Y.Z@sha256:<hex>`: the tag stays for display and node updates
  (`publishedImage` keeps tag and digest, nodes pull the pinned reference), the digest decides what runs.
  Compose project `vibem`. Building from source stays the base file with `--build`. `scripts/release-compose-it.sh`
  checks it (no build section, `up --no-build`, `/version` image, the master's `VIBEM_RUN_IMAGE`, the run image pulled).
- **One-line installer (task VM-1332):** `install.sh` at the repo root, run as `curl -fsSL
  https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh` (POSIX sh, shellcheck clean): checks
  Linux, amd64/arm64, Docker 23+ and Compose 2.24+ (missing: prints how to install, never installs), the port, ≥ 5 GB
  free; writes the release's two compose files (from its tag; `--version`, default the latest GitHub release) and a
  `.env` (0600: `COMPOSE_PROJECT_NAME=vibem`, `COMPOSE_FILE`, `COMPOSE_PROFILES=master`, uid/gid, docker gid, node data
  dir `<dir>/node`, `VIBEM_PUBLIC_HOSTS`/`VIBEM_RUN_MASTER_URL` from the LAN address, `VIBEM_INSTALL_METHOD`
  (`install.sh` / `install.sh-source`), `VIBEM_INSTALL_DIR`, `VIBEM_INSTALL_VERSION`; lines below a marker are the
  user's and kept) into `--dir` (default `/opt/vibemachine`), pulls, hands the data volume to the uid, starts, waits for
  the image health check and prints the URL and the setup code (or that setup was done). The master receives
  `VIBEM_INSTALL_METHOD`/`VIBEM_INSTALL_DIR` for the update feature. A re-run takes the port, address,
  registry, run image, extra compose files and `--from-source` from `.env` unless given again (VM-2238; `--published`
  leaves `--from-source`), and refuses a new port that is in use. `--from-source` clones the tag and builds,
  `--no-start`, `--uninstall [--purge]`, `--dry-run` (checks and the plan, writes nothing). `scripts/install-it.sh`
  checks it in a throwaway project. **macOS (VM-2165):** the same container install on Apple Silicon and Intel with
  Docker Desktop, OrbStack or Colima (detected from the docker context and daemon, never installed; missing or stopped:
  exit 1 with the three choices and the Colima brew line), as the user without root, default `--dir`
  `~/Library/VibeMachine` / `~/Library/VibeMachine-node` (no spaces allowed: bind mounts), the architecture from the
  Docker VM, the LAN address from the default route's interface, the socket's group read in the VM, the VM's memory and
  CPUs printed (the node's capacity is the VM's); `--native` refused there until VM-2166. CI job `macOS installer`
  (`scripts/install-macos-check.sh` on macOS runners).
- **Standalone one line (task VM-1484):** `install.sh --native` (root) installs the release's native bundle instead
  of containers: `vibemachine-<version>-linux-<arch>.tar.gz` and its `.sha256` from the GitHub release (every release
  and nightly pre-release carries both arches, cut from the published image by `scripts/release-bundles.sh` in
  images.yml's *Native bundles* job; github-release.sh adds them from the Images run, also to `SHA256SUMS`), refused on
  a checksum mismatch, then the bundle's installer (§3.4): `--role master` → `master+node`, `node` joins with
  `--master/--token/--ca-sha256/--name`; `--port`, `--user`, `--memory-max`, `--no-start` passed on; `--uninstall
  [--purge]` runs the installed release's. Docker Engine for the runs is installed (apt `docker.io`) unless present or
  `--no-docker`; without it runs use the host runtime, and the installer says which. Recommended for new installs
  (owner request 2026-12-10); the Compose install stays.
- **Nodes on published images (task VM-1333):** a master that runs a published image (`publishedImage`: a
  registry-qualified ref such as `ghcr.io/vibemachine-hq/vibemachine:<tag>`) reports its tag as `release_tag` with a
  new join token; the Add node dialog, `vibem node token create` and the owner's inbox item then give the one line
  `install.sh --role node --version <tag> --master <url> --token <t> [--ca-sha256 <fp>]`, which installs the node from
  the same published images. A node update (manual or auto-update) of such a master hands the node the master's own
  image and published run image (multi-arch, anonymous pull, no registry lookup or build); auto-update targets it at
  once. Runs pull a published master run image from where it is published first; the platform registry is the
  fallback for nodes that cannot reach it (only when the image was pushed there by hand, VM-1581). A node on another version than the
  master's that auto-update does not move has the problem `behind_master` (why, and how to update); nodes follow the
  master by default (`maintenance.auto_update: follow_master`, VM-1593). A master built
  from source (a local build) updates no node: `POST /nodes/:id/image-update` answers 409 `local_build` and its nodes
  are updated with the deploy scripts (VM-1581).
- **Published images (task VM-61):** GitHub Actions (`.github/workflows/images.yml`) builds both images natively on
  amd64 and arm64 runners and publishes multi-arch manifests to `ghcr.io/vibemachine-hq/vibemachine` and
  `ghcr.io/vibemachine-hq/vibemachine-run`: `sha-<8 hex>` on every push to main, `main` on main, `vX.Y.Z` + `latest`
  on a git tag `v<package.json version>` (pre-releases without `latest`; tags computed by `scripts/image-release.mjs`).
  A release tag builds nothing (VM-1589): the job *retag* copies the tagged commit's main build `sha-<8 hex>` of both
  images to the release tags byte for byte (`scripts/image-retag.mjs`: the same digest and attestations; each tag read back up to 6 times, 5 s apart, since GHCR
  may answer with the previous digest right after a push, VM-2219; refused
  when the commit is not on main or has no such build). Its images keep their nightly stamp
  `X.Y.Z-nightly.YYYYMMDD+<sha>`; the master reports the release (version `X.Y.Z`, `release` true; `/version`, the
  update check, node auto-update `stable`) when `VIBEM_IMAGE` names the tag `vX.Y.Z[-rc.N]` of that nightly's
  `X.Y.Z` (`packages/master/src/build-info.ts`), and the release's native bundles are stamped with it
  (`scripts/native-bundle.sh --release`, `build-info.mjs --restamp`). Labels `org.opencontainers.image.{source,revision,version,created}` (version = the
  build identity `<version>+<short sha>`), SBOM + provenance attestations. Every arch is smoke-tested by digest before
  a tag moves (`scripts/image-smoke.sh vibemachine|vibemachine-run <image> [--arch] [--commit] [--version]`: labels,
  `GET /api/v1/health` and `/version` of a throwaway master container, git/docker/buildx/vibem in the image; the run
  image via `scripts/run-image-smoke.sh`, `VIBEM_SMOKE_IMAGE=<ref> … --no-build`). Local builds (`vibemachine:dev`,
  deploy scripts) stay as they are; nodes and runs get VibeMachine's own images only from here (VM-1581); deploying from GHCR is task VM-62.
- **Releases (task VM-1335, docs/RELEASING.md):** the version lives in the root and every package `package.json` and
  `VERSION` in @vibem/shared (equal; `scripts/build-info.mjs` reads the root's). Release notes (task VM-1477):
  `node scripts/release.mjs changes [--from <ref>] [--to <ref>]` lists what changed between two refs — the
  conventional commits of from..to (no merges), one entry per task key (with `--tasks <done tasks json>`: their
  titles, `bug` → Fixes, label `security` → Security), grouped Security, Features, Fixes, Other; tests, CI and release
  chores (`test`/`ci`/`style` types, scopes only `ci`/`e2e`/`test`/`gate`/`lint`/`release`/`changelog`) folded into a
  count line. `--from` defaults to the previous tag of `--to`: a release `vX.Y.Z` → the newest older `vX.Y.Z` (all
  nightlies in between together), a pre-release (`X.Y.Z-nightly.YYYYMMDD`, `vX.Y.Z-rc.N`) → the newest older tag of
  any of the three kinds. `CHANGELOG.md` has one `## X.Y.Z — date` section per release: written by hand, or generated
  from the same notes (`release.mjs changelog`) with the `## Unreleased` notes on top. Pushing the tag `v<version>`
  starts images.yml and `.github/workflows/release.yml`: `release.mjs assets` refuses a tag other than
  `v<package version>`, takes the version's CHANGELOG.md section or generates it since the previous release (then
  `scripts/changelog-develop.sh` commits it to develop's CHANGELOG.md after the release, its Unreleased notes leave
  that section) and writes the notes (the section + install line + image refs) and the assets
  `install.sh`, `docker-compose.yml`, `docker-compose.release.yml`, `SHA256SUMS`; `scripts/github-release.sh` waits
  for that tag's Images run, from the push or started by hand on the tag (fails if none succeeded or it takes over
  120 min) and creates the GitHub Release (stable →
  `--latest`, which install.sh's default version and the update check's notes read; `-rc.N` → pre-release; a rerun
  replaces notes and assets). `workflow_dispatch` with a tag and `dry_run` (default on) prints everything and
  publishes nothing; with `dry_run` off it finishes a failed release without a new tag (VM-2219, RELEASING.md).
  Pushing a release tag is a public action: agents prepare it and ask the owner.
- **Native install without Docker** (owner 2026-11-25), §3.4: the same build ships as an installable bundle
  (Node app + systemd units); master and node run as services; runs use the `host` runtime when Docker is absent.
- VibeMachine runs **next to** whatever else the host runs: own directory, own systemd unit / compose project, own
  port (default **3100**), own data dir. It must never touch other services' units or project folders it was not
  given. Installation-specific deploy scripts (a dev and a prod instance of one owner, host wrappers) live outside
  this repo (decision 68).

### 3.4 Native install, runtimes and root (owner 2026-11-25)
- **Install**: `install.sh` (or a `.tar.gz` release bundle per arch) installs Node 22 if missing, the VibeMachine app
  to `/opt/vibemachine`, data to `/var/lib/vibemachine`, config to `/etc/vibemachine/vibemachine.env`, the `vibem`
  CLI to `/usr/local/bin`, and systemd units `vibemachine-master.service` / `vibemachine-node.service` (roles as in
  §3.1). `install.sh --role node --master URL --token T` joins a node. Uninstall and upgrade (`vibem self-update`)
  keep data. Docker is optional: if present, the node offers the `docker` runtime too.
  Implemented (task VM-582, part A of VM-20): `scripts/native-bundle.sh` builds the bundle from the native image of
  an arch (its `/app` master/cli/web/probe and its Node.js 22 binary, plus `images/native/install.sh`, `VERSION`,
  `ARCH`; `.sha256` beside it). `install.sh` installs into `/opt/vibemachine/releases/<version>` with `current` and
  `previous` links (two releases kept), writes the settings files once (`vibemachine.env` with `VIBEM_DATA_DIR=
  /var/lib/vibemachine/master`, `VIBEM_NODE_DATA`, `VIBEM_WEB_DIR`, `VIBEM_PROBE_DIR`, `VIBEM_CLI_BUNDLE`;
  `vibemachine-node.env` with `VIBEM_NODE_CONFIG`, `VIBEM_NODE_DATA`, `VIBEM_NODE_SPOOL_DIR`), wrappers `vibem`,
  `vibem-master` (with the master's settings), `vibem-node`, and the units (`User=` the system user `vibemachine` by
  default, VM-1665, or `--user`, created as a system user — `useradd`, BusyBox `adduser` on Alpine — and put in the
  `docker` group when there is one; `--user root` writes `VIBEM_HOST_RUNTIME=off` unless `--allow-root-runs`, so root
  services start no host-runtime runs by accident; `Restart=on-failure`; `MemoryMax` = `--memory-max`, default 1G master / 512M node, VM-672). Role
  `node` joins on the first install (as the service user). Re-running a
  newer bundle's `install.sh` upgrades (role and user from the installed settings/units; `--user` moves the install
  to another user, its data chowned) and restarts the units;
  `--uninstall` keeps data and settings, `--purge` removes them and the `--user` system user the install created
  (`VIBEM_INSTALL_USER_CREATED=1` in `install.conf`; a user that existed before stays, VM-670). Without a running
  systemd it installs and prints
  how to start. Guide: `docs/INSTALL-NATIVE.md`; test: `scripts/native-install-it.sh`.
  `vibem self-update --to <bundle url|file> [--sha256 <hex>]` (task VM-583, part B, root): sha256 required (the
  `.sha256` beside the bundle or `--sha256`), VERSION/ARCH checked, master backup (`vibem-master backup`, as the
  service user), the new bundle's `install.sh` with the install's paths (from `<etc>/install.conf`, rewritten by every
  install) switches and restarts, then a health wait (master `/api/v1/health` on `VIBEM_PORT`; node: health file of
  an agent started after the restart, `connected`); on failure the running CLI — the old release — points `current`
  back, removes the failed release and restarts the units. Exit 0 `updated`/`installed`/`up_to_date`, 1
  `rolled_back`/`rollback_failed` or an error before the switch.
  macOS (task VM-2168): a darwin bundle per arch (`vibemachine-<version>-darwin-<arch>.tar.gz`, `OS` = `darwin`; built
  from source on macOS runners by `scripts/native-bundle-darwin.sh`, no image) installs launchd jobs
  `com.vibemachine.master|node`: LaunchDaemons (root, the hidden user `vibemachine` from `dscl`) or, without root,
  LaunchAgents of the user with everything in `~/Library/VibeMachine-native`; `install.conf` carries
  `VIBEM_INSTALL_OS`. `vibem self-update` restarts with `launchctl kickstart -k` and needs `--to` there (the master
  lists Linux bundles only). Guide: `docs/INSTALL-NATIVE.md` (macOS).
  Bundles served by the master (task VM-590): the owner or a release job drops `vibemachine-<version>-linux-<arch>.tar.gz`
  with its `.sha256` into `VIBEM_NATIVE_BUNDLE_DIR` (default `<master data dir>/bundles`); `GET /native-bundles` lists
  those with a valid checksum (newest first: semver of the part before `+`, then file time; `master_build` marks the
  master's own build) and `GET /native-bundles/<file>` downloads one — owner, global controller and node tokens, never
  public. `vibem self-update` without `--to`: a master machine reads the directory itself and takes the newest bundle
  of its arch (none newer than the running release → `up_to_date`); a node asks its master with the node token of
  `node.json` (CA pinned) and takes the bundle of the master's own build, else the newest; `--version` picks one
  exactly. The checksum comes from the listing.
- **Runtimes** (per node, per project/mode selectable with `runtime: docker|host`):
  - `docker` (default when available): §6.1.
  - `host`: runs execute directly on the node inside a **systemd transient unit** (`systemd-run --scope` /
    `--unit vibem-run-<id>`) with cgroup limits from §4.7.1 (MemoryMax, CPUQuota, TasksMax, IO weight), a per-project
    workspace dir, per-project cache dirs, env with allowed secrets only, the git credential helper, and devices/GPUs
    used directly (only exposed ones are visible to the scheduler; isolation is weaker than Docker and documented as
    such). Toolchains are whatever is installed on the host (+ optional per-project `setup.sh` run once).
- **Root**: everything must work when running as root. Master/node services may run as root (default for native
  install) or as a service user. Runs: in Docker the agent may run as container root; on `host` the run user is
  configurable per node (`run_user: root | <user>`; default a dedicated `vibem` user, root when the owner chooses).
  Provider CLIs restrict permission-skipping flags under root (Claude Code requires a sandbox marker such as
  `IS_SANDBOX=1`); adapters set what each CLI needs and the M2/M7 tasks verify the exact behaviour per CLI version.
  Root runs on `host` are flagged in the UI (`root` badge) and audited.
  Implemented (task 139, Docker runtime): config `run_as: {dev|test|merge: user|root}` (default `user`); the run
  record carries `as_root`. `user` runs use the uid of the session directory's owner — when the node itself runs as
  root it hands the session directory to a non-root `uid:gid` (default `1000:1000`), so a root node never runs
  `user` sessions as root. `root` runs get `0:0` and only the capabilities package managers need (task 236). The
  Claude adapter adds `IS_SANDBOX=1` for root runs; Codex's `--dangerously-bypass-approvals-and-sandbox` needs no
  marker. The run start (task 42) sets `as_root` from the config, publishes the audit event and passes `root` to the
  adapter; a real container-root smoke is documented there.
  Implemented (task 466, the `host` runtime itself; selection/placement in task 467, `run_user`/`setup.sh` in 468):
  `HostRuntime` (`packages/node/src/host/runtime.ts`) starts `systemd-run --unit vibem-run-<id> --service-type=exec
  --wait --pipe --expand-environment=no` (systemd would expand `$`/`%` in a prompt otherwise); systemd < 254 (Debian 12,
  Ubuntu 22.04) has no such option, so there every `$` of the command line is escaped as `$$` instead (`%` is not
  expanded in a transient unit's command line; `systemctl --version` read once, VM-714). The container path
  layout is kept: mounts are `BindPaths=`/`BindReadOnlyPaths=` in the unit's mount namespace, top-level targets
  missing on the host (`/vibem`, `/nix`) get a `TemporaryFileSystem=` first (only the empty top directory appears on
  the host), `files` are staged in the node state dir and bound read-only, `/tmp` is private, `HOME` is a tmpfs
  `/home/vibem` owned by the run user. Secrets go through a 0600 `EnvironmentFile=` deleted once the unit runs.
  Limits: `MemoryMax`+`MemorySwapMax=0`, `CPUQuota`, `TasksMax`, `IOWeight=50`, `LimitCORE=0` (no core dumps into the checkout, as `--ulimit core=0` in Docker runs, task VM-678); disk quotas are not enforced.
  `User=`/`Group=` from the run's `uid:gid`; non-root runs get `NoNewPrivileges` (no sudo/setuid). Network `none` →
  `PrivateNetwork`; restricted egress (allowlists) is refused — it needs Docker. `OOMPolicy=continue` (a killed
  build child does not end the session, as in Docker); a small `sh` wrapper counts the unit cgroup's `oom_kill` and
  prints the run image's OOM marker, a killed main process shows as `Result=oom-kill`. Stop = SIGINT to the whole
  cgroup, SIGKILL after the grace; `exec` (workshop auto-commit) uses `nsenter` into the unit's mount namespace as
  the run user. Needs root (a node that is not root uses `sudo -n` in development). Isolation is weaker than Docker:
  same process, user and network namespaces as the host.
  Selection (task 467): config `runtime: {dev|test|merge: docker|host}` (default docker; chats and controllers use
  dev); the run records `runtime`. A node offers `host` when it runs as root on a systemd host (`VIBEM_HOST_RUNTIME`
  `auto` default, `on`, `sudo` for development, `off`; never inside a container) and reports `runtimes` in its
  heartbeat (older nodes: docker only); placement skips nodes without the wanted runtime. Host runs need network
  policy `full` (allowlists/`none` need the egress sidecar → 409 `runtime_network`) and no GPU request (no GPU
  passthrough → 409 `runtime_gpu`, task VM-272), have no manual control (pause,
  live limits, kill) yet, report image `host`, and the UI marks them with a `host` badge (`root` for root runs).
  macOS host runtime (task VM-2167, part of VM-2166): a native node on macOS offers `host` without systemd
  (`DarwinHostRuntime`, `packages/node/src/host/darwin.ts`; `VIBEM_HOST_RUNTIME` `auto`/`off`). A session is a process
  group in a per-run directory under `<data>/runtime/host/runs/vibem-run-<id>` (`HOME` = its `home/`, `TMPDIR` = its
  `tmp/`, `/vibem/bin` = its `bin/`), started as the run user `VIBEM_HOST_RUN_USER` (default `vibem`, created by the
  macOS native install; the run dir and read-write mounts are handed to it) by a root node (a LaunchDaemon), as the
  node's own user by one that is not (a LaunchAgent). macOS has no mount namespaces: container paths of mounts and
  files are mapped to their host paths in argv, env and the working directory (whole path components, longest first),
  mounts under the run's home are symlinks there. Secrets go into the child's environment only. `network: none` (the
  node's own commit jobs) runs under `sandbox-exec` with the network denied except loopback and Unix sockets; agent
  sessions are not sandboxed (Xcode and SwiftPM sandbox themselves, which cannot nest). Full machine access gets the
  sudoers drop-in as on Linux (root nodes only); restricted egress is refused. What macOS cannot enforce is listed,
  never skipped silently: per run as `Run.stamps.isolation_gaps` (from `run.status.isolation_gaps`; also on the run
  log's `container` step: memory/CPU/process limits without cgroups, no NoNewPrivileges, read-only mounts and `/tmp`
  not private, the shared network), per node as `system.host.isolation_gaps`. A Mac with Docker keeps container runs
  as the default and runs `host` only where the project's or task's runtime asks for it. The node reports
  `system.os.platform` (`darwin`) and `system.macos` (`NodeMacos`: macOS version, `xcodebuild -version`, `xcrun`, the
  SDKs, available simulators; probed every 10 min); placement adds the labels `os=<platform>` and `xcode=<version>` from
  them (owner labels win), so a task targets a Mac with `requirements.labels {os: darwin}`. Provider CLIs and tools
  for macOS host runs (task VM-2169): darwin builds in their own tool set `<data>/tools-darwin-<arch>/` (same layout as
  `tools/`, §17.30), installed natively without Docker by a second `ToolManager` (`nativeToolInstaller`: npm of the
  node's Node.js — the darwin bundle carries npm next to `node/bin/node` —, `uv` from the Mac's PATH, release binaries
  downloaded and verified in the node); host runs get it mounted (mapped) at `/vibem/tools` with the node's Node.js and
  the macOS system paths on PATH, container runs of a Mac with Docker keep the Linux `tools/`. Versions in use are
  counted per set. The node channel's `tools.list|update|rollback` and `mcp.install` cover both sets (`ToolSets`,
  VM-2172): the listing's `current` is the oldest current of the sets that have the tool (so the scheduled update
  runs while one set lags behind) with `sets[] {platform, current, versions}`; an update goes to every set that has
  the tool (to every set for a new one: a Mac without Docker installs where it can) and fails when a set that had it
  fails; a rollback skips a set without the version; an MCP install succeeds when one set installs it (the built-in
  gitea server carries its darwin asset). Changes report `sets[] {platform, change | error}`. The darwin bundles and
  launchd install are VM-2168.
  Run user and files (task 468): a root node runs host sessions as `VIBEM_HOST_RUN_USER` (default the dedicated
  system user `vibem`, created by the install — never the host's login user, whose home a run could read; `root`
  when the owner chooses; root runs stay `0:0`); without that user the host runtime stays off and the node log says
  how to create it. Read-write mount sources (session repos, the leased account dir, the project cache) are handed
  to the run user (`chown -R`) when someone else owns them — a project whose modes mix `docker` and `host` pays a
  re-chown of its cache when the runtime changes. A node that is not root (`sudo`, development) runs them as itself.
  Every host run has `/vibem/bin` first on `PATH` with the `git-remote-vibem-push-denied` helper of the run image.
  Host setup script (task VM-33): project config `host_setup` (shell text, ≤ 20 000 chars, default none) — owner-only
  config text (a security key, §10), never a repo file, because repo content is agent-writable and a root host run
  would otherwise run what an earlier non-root run wrote. The master sends it with host runs only (`run.start.host_setup
  {script, sha256}`); before the session the node runs it as `sh -e` in a host unit built like the run's own (same
  run user — root only for root runs —, mounts, env, limits, cwd), unless that hash already succeeded for the project
  on this node (state: `<data>/runtime/host-setup/<project>.sha256`). Concurrent host runs of the project share one
  execution; a changed script runs again; a failure is not remembered, fails the run before the session with
  `host setup script failed (exit N): <last lines>` and is retried by the next host run. Its output is the run log's
  `tools` step. HOME is a per-run tmpfs, so user-level installs belong in the project cache (`/vibem/cache`); system
  installs (apt) need root runs (or the root setup below). Docker runs ignore it (their image is the toolchain).
  Repo setup script and root setup (task VM-35, decision 66): the workspace's `.vibemachine/setup.sh` (next to the
  project Dockerfile, ≤ 20 000 chars) runs the same way — `sh -e` in a unit built like the run's own, as the run user
  (the dedicated `vibem` user; root only when the run itself is root, so a script an agent wrote never gains more than
  the run already has: non-root units have `NoNewPrivileges`, `sudo`/`su`/setuid fail and so does the script), staged
  as a copy at `/tmp/vibem-repo-setup.sh`, once per node, project, hash and run user kind (`<project>.repo-user|root.sha256`:
  a root run runs a version again that only a user run ran). System steps of non-root projects go into the project
  config `host_root_setup` (shell text, ≤ 20 000 chars, default none): owner-only without exception — controllers and
  runs get 403 even with the `allow_security_changes` preset on —, never a repo file; the master sends it with host
  runs (`run.start.host_root_setup {script, sha256}`) and the node runs it as root (`0:0`) in `/`, without the run's
  mounts, secrets or files, once per node and hash for all projects (`<data>/runtime/host-setup/root/<sha256>.ok`).
  Each execution is reported with the run's `tools` step (`run.step.root_setup {sha256, ok, exit_code}`) and audited
  by the master as event `run.root_setup`. Order before the session: root setup, `host_setup`, the repo script; the
  first failure fails the run (`host root setup script failed (exit N): …`, `.vibemachine/setup.sh failed (exit N): …`).
- **Full machine access** (decision 67, task VM-36): owner-only project config `full_access` (default false; never
  writable by controllers or runs, not even under the `allow_all` preset) and node setting `runtime.allow_full_access`
  (default false, owner-only: a controller's `PATCH /nodes/:id` touching it → 403). A full-access project's runs are
  placed only on nodes that allow it (others: `full machine access not allowed (node setting
  runtime.allow_full_access)`; none → 409), and a node that stopped allowing it between queueing and dispatch makes the
  start fail, never a silent downgrade. Its runs see network policy `full` and no `prompt_builder.<mode>.forbid` (every
  action allowed; a "Full machine access" prompt block says so). Host runtime: the run keeps its user (`run_as`), the
  unit drops `NoNewPrivileges`, and the node installs a sudoers drop-in `/etc/sudoers.d/vibem-full-<unit>`
  (`#<uid> ALL=(ALL:ALL) NOPASSWD: ALL`, checked with `visudo -cf`, root 0440) for the unit's life — removed when the
  unit ends and by orphan reaping after a node restart, so turning the mode off leaves no drop-in once its runs ended;
  the config/repo setup scripts inherit it (`setup.sh` may use sudo). Docker runtime: container root (`as_root`) with
  Docker's default capabilities and no `no-new-privileges` (apt works; changes vanish with the container unless moved
  into `.vibemachine/Dockerfile`). `runs.full_access` records it; `run.start.full_access: true`. Audit: events
  `project.full_access {on, layer}`, `node.full_access {allowed}`, `run.full_access {runtime, as_root, sudo}`. UI: a
  red `full access` badge on the project header, the node (list, card, page) and every run; a Full machine access card
  in the project's Danger zone (warning, confirm on turn-on, the nodes that allow it).

### 3.2 Tech stack
- TypeScript everywhere, Node 22, pnpm workspaces monorepo:
  - `packages/shared` — zod schemas (single source of truth for API types), config schema + merge, constants.
  - `packages/master` — Fastify HTTP + `ws`, SQLite via `better-sqlite3` + Drizzle (migrations), scheduler, inbox,
    notifications, git provider, controllers manager.
  - `packages/node` — node daemon: WS client, Docker runtime (`dockerode`), device manager, workspace manager, metrics.
  - `packages/cli` — `vibem` CLI (commander), talks HTTP to the master; compact text output by default, `--json`.
  - `packages/web` — React + Vite + TanStack Query + Tailwind; PWA (service worker, web push).
  - `packages/agent-adapters` — provider adapters: Claude Code (`claude -p --output-format stream-json`
    `--input-format stream-json`, `--resume`), Codex (`codex exec --json`, resume); transcript normalisation.
  - `images/` — Dockerfiles for `vibemachine` and `vibemachine-run`.
- OpenAPI generated from zod schemas; CLI and web client typed from the same schemas.
- Terminal for chats/takeover: `node-pty` + `xterm.js` (MIT).
- Logs: pino (JSON), secrets redacted.

### 3.3 Master ⇄ node protocol
- Node connects with **WSS** to `/nodes/ws` using its node token (obtained once via join token). Node-initiated,
  so nodes may sit behind NAT/VPN.
- Messages (JSON, versioned `proto: 4`; 4 adds `docker.action`/`docker.result`, task 233): `hello` (version, arch, capabilities), `heartbeat` (every 10 s: cpu, load,
  ram, disk, temperature, throttling, running runs, docker ok, CLIs and logged-in accounts, devices), `device.added`
  / `device.removed`, `run.start` (master→node), `run.event` (node→master: transcript chunks, status, usage),
  `run.stop`, `run.input` (controller/chat/takeover input; `attachments` since proto 22, task 537), `node.update`.
- **Resilience**: node buffers run events on disk while the master is unreachable and replays them on reconnect
  (idempotent by `run_id` + sequence number). Transcripts (task 39, proto 2): every provider output line is one entry
  `{seq, at, line, events}` (seq from 1 per run, no gaps; `events` = the adapter's normalised events), appended to the
  node spool (`$VIBEM_NODE_SPOOL_DIR`, default `~/.local/state/vibemachine/spool`; `<data>/spool` for the in-process
  node, `/data/spool` in a node container) before it is sent as `run.event {run_id, entries[≤200]}`; the master stores only the next expected seqs
  (duplicates skipped, a gap stops the batch), redacts them (string by string — the raw line and every string of the
  events, never their serialized JSON, VM-630; an entry that still cannot be stored is kept as one `error` event
  "transcript entry dropped: <reason>", reported once per run as a `health` item and acknowledged like any other, and a
  batch the master cannot store at all is acknowledged and dropped, so one poison entry never closes the channel), appends them to `<data>/transcripts/<run>.jsonl`
  (gzip on finalise), sets the run's `session_ref`/`transcript_ref` and answers `run.ack {run_id, seq}`; the node
  replays everything unacknowledged after each `welcome` and drops a closed run once it is fully acknowledged. Bounded (task VM-592): at most 16 MB of unacknowledged entries stay in the node's memory over all runs, older ones are read back from the spool file by byte offset; event strings are cut at 32 KB; the node sends at most 4 MB per run not yet acknowledged (messages ≤ 1 MB) and each `run.ack` sends the next, so a slow or stuck master costs disk, not the agent's heap. Long uptime (task VM-688): the master's and the node's
  per-run in-memory state goes with the run or is capped (activity and input history of the most recently used 200
  runs, guard counters dropped at `run.ended`, rate buckets once refilled, run monitor/peak samples once stale); a
  soak (`VIBEM_SOAK=1 packages/master/test/node-heap-soak.test.ts`) checks that the heap after a forced GC returns to
  its baseline across many runs and node reconnects. A node that misses heartbeats for 60 s → `unreachable`; its runs →
  `lost` after a grace period (default 10 min) and their tasks return to `ready` with the last handoff.
  Implemented (task VM-4): the node sweep (every 10 s) hands nodes whose last heartbeat is older than
  `NODE_LOST_AFTER_MS` (10 min; the master env `VIBEM_NODE_LOST_AFTER_S` changes it, at least 30 s — task VM-267,
  test clusters use 30) to the dispatcher, which ends their queued/starting/running runs `lost` ("node <name>
  unreachable for N min; the session is gone"), controller/chat sessions included (an idle resume would need the
  missing node). Ending releases their tasks (§4.3 released tasks), so the scheduler continues them on another node,
  which clones the workspace from the git remote (work the lost session did not push stays on the dead node). A node
  that comes back reports its live sessions in `hello`; any the master already ended is stopped there (kill), so two
  runs never work one task.
- Node protocol 46 adds streamed test-machine file transfers (`test_machine.copy.*`): 45 KiB chunks use per-chunk acknowledgements for backpressure, while tar data stays out of JSON payloads larger than the channel limit. The run-scoped API checks that the machine belongs to the active run before opening a Docker archive stream (VM-1534).
- Node protocol 48 adds `git.merge.sha` (VM-1995). The master sends a pinned merge only to a node that supports
  it. A protocol 47 node can still merge a branch at run end.
- The master accepts node protocol N and N-1 (`welcome.proto` = the node's version); anything else → node is
  cordoned (`cordon_reason: protocol_mismatch`), UI offers "update node"; its next compatible hello uncordons it
  (event "node <name> is back: protocol N", task VM-450).
- **Join and channel details** (task 30): join tokens are single use (1 h default); joining with the name of an
  existing node re-registers that node (new node token, old ones revoked, settings kept). The node sends `hello`
  first (10 s), the master answers `welcome` with the heartbeat interval; heartbeats update `last_heartbeat` (stamped
  with the master's clock, `at`) without bumping the node's concurrency `version`, and are published as the
  ephemeral `node.heartbeat` event. A sweep every 10 s marks `ready`/`draining` nodes `unreachable` (no heartbeat
  for 60 s, or never connected); the next `hello`/heartbeat makes them `ready` again. A node that joined but whose agent
  has not connected yet (no heartbeat, no connection) is shown `unreachable` ("Never connected") by the join answer and
  `GET /nodes(/:id)` until its first `hello`; the stored status stays `ready` until the sweep, so a join raises no
  offline item (VM-2375). Like heartbeats, the state
  changes the master makes on its own keep `version` (task VM-729): the sweep, coming back, the hello's arch and
  version, the protocol cordon and its lift, update cordons and their lift and a drain that ends — an owner's open
  edit (`If-Match`) does not turn stale; owner actions (cordon, drain, uncordon, `PATCH`) bump it. The node reconnects with
  exponential backoff (1 s doubling to 30 s, ±20 % jitter), reset only by a connection that stayed up 30 s (VM-630: a
  master that closes the channel right after the welcome is not hammered every second; the node logs the streak once).
  A node message the master fails on closes the channel (4400 "internal error") and raises one `health` item per node
  (`node-channel-error:<node>`); a newer connection of the same node replaces the older.
  Liveness (VM-601): the master answers every heartbeat with `heartbeat.ack`; a node that got one on its connection
  and then hears nothing from the master for 3 heartbeat intervals (at least 30 s) drops the socket and reconnects
  (a half-open connection otherwise stays open for hours while heartbeats and transcripts queue in it).
  The master side (VM-642): the sweep closes (4410, then drops the socket without the closing handshake) a node
  connection that sent nothing for longer than the unreachable limit (60 s), so a half-open node is no longer
  "connected" and is ended as lost after the grace like any other; the master's in-process node is
  exempt. A live node simply reconnects.
  Overload (VM-1043): the node collects a heartbeat at most once at a time and waits for it 5 s
  (`HEARTBEAT_DEADLINE_MS`); a late collection (slow `df`/Docker/GPU probes on a saturated host) sends the last full
  heartbeat with fresh cheap numbers (CPU, load, RAM, memory PSI, running runs) and `slow_collect_s` instead of nothing.
  Memory PSI (VM-1317): every heartbeat carries `memory_pressure {some_avg10, some_avg60, full_avg10, full_avg60}` from
  `/proc/pressure/memory` (% of time some / all non-idle tasks stalled waiting for memory; `full_*` null when the kernel
  has no `full` line); absent on kernels without PSI. A node
  whose last heartbeat shows a load above cores × `max_load_per_core` (or `slow_collect_s`) gets the `overloaded`
  warning problem ("Overloaded — load 98/8"; it takes no new runs, its runs go on) instead of `unreachable`, and the
  master keeps its channel and state for up to 5 × the unreachable limit (5 min, `OVERLOAD_SILENCE_MS`) before closing
  it and marking it `unreachable` like any silent node.
  Load shedding (VM-1048): the node itself looks at its 1-minute load every 10 s; above cores × `max_load_per_core` (the
  value the master sends with each `run.start`, absent = 1.5, 0 = off) for 2 min it halves the CPU limit of its newest
  running Docker run (at least 0.5 CPU) through the live `limits` update of manual control, logs it and notes it in the
  run's transcript (an `owner` event `limits` with `by: node`); each further sustained 2 min sheds the next newest run.
  After 3 min below the threshold it restores them one per window, the most recently shed first. Runs are never killed
  or frozen; a run whose CPU limit the owner or a controller changed is not touched (an owner change also ends its
  shedding); host runs have no live limits and are skipped.
  The node daemon is `vibem-node` (`join`, `run`) from `packages/node`; its config with the node token lives in
  `~/.config/vibemachine/node.json` (0600, `$VIBEM_NODE_CONFIG`). Runs → `lost` after the grace period arrives with
  the runtime (task 36/39). Docker runs and host runs outlive their node process (re-adopted at the next start, VM-1661,
  VM-1673, §6.1 step 4): at start a node removes its other orphan run/job containers and units, the session dirs of runs without a running
  container and treats spooled transcripts of earlier runs as closed (replayed, then deleted once acknowledged; task
  274). **Lost runs' work is salvaged first (task VM-155,
  owner 2026-11-30):** while a run's session lives the node keeps its bookkeeping (`<data>/terminals/runs/<id>.json`:
  the run's repos and prepared checkout, never secrets). At the next start the node first asks the master for git credentials with
  `secrets.request` on the run: the master answers only for a run `lost` on that node within 7 days, with fresh
  read + push tokens of the project's machine account under a salvage name (plus generic-remote credentials and, for SSH repos, the node token of the master's git proxy, VM-963; never
  the run token, vault secrets or account credentials). Then the run's uncommitted changes become a
  `WIP from lost run <id>` commit per writable repo — in a fresh network-less run-image container on the kept checkout,
  hooks off (like workspace terminals, task 498); git locks (`index`, `HEAD`, the branch) the killed session left are
  removed first (**VM-2256**). The node pushes the run branch of every writable repo with
  commits (never forced) and only then removes the session dir and reports `run.salvaged {run_id, pushed[{repo,
  branch, commits}], errors}` (protocol 28); a failed push keeps the dir and the bookkeeping and is retried after a minute,
  then every hour and on the next start (VM-2283; bounded by disk GC). When the WIP commit fails or its container does not start (**VM-2256**), the dir and the
  bookkeeping are kept the same way: what was committed is still pushed, the error is logged, and `run.salvaged` goes out
  with `kept: true` and the errors, also with nothing pushed; the master raises the inbox item and handoff note once per
  state of the pushed commits. A master that refuses (the run is not lost there, or too old) ends the salvage: the dir
  is removed as before. **The end of a run (VM-2283):** a node also keeps the session dir of a run that ended there
  with work that is not pushed, and saves it the same way: post-run git failed for a repo (only its commits are pushed
  then; a normal end commits nothing), the node ended the run with an error before post-run git, for example on a full
  disk or a broken Docker connection, or the master stops a run it had already given up (`run.stop` with
  `salvage: true`; uncommitted changes are saved too in both cases). `run.exit` then carries `work_kept: true`; the
  master notes it on the run (`stamps.work_kept`), answers `secrets.request` as for a lost run until the node reports
  `run.salvaged` (also with nothing pushed), and test work on the run's tasks waits meanwhile. A branch the agent
  rewrote after it was pushed goes to `<branch>-salvaged`, never forced; the git proxy lets only the node push that name.
  Such a branch gets a merge task only where a normal end would merge: not for failed runs, not for research and design
  work. The merge task of any salvaged run that worked on untrusted input is untrusted and waits in the backlog.
  An interactive session that was mid-turn is not lost (**VM-2220**): the master keeps it
  `idle` and refuses with `run <id> is idle`, or already resumes it and answers with the run's whole env; the node then
  keeps the session dir like that of a session that went idle by itself (§10, VM-288). A `run.start` of a run whose
  salvage is still going stops the salvage, waits for it and takes the dir over. On `run.salvaged` the master revokes the salvage tokens, puts a note on top of the handoff of
  the run's open tasks (the branch to continue from; the lost run already released them to `ready`, task VM-128),
  raises one `node` inbox item listing the run, tasks, repos, branch and commits (scripted, no LLM) and records event
  `run.salvaged`. The salvaged branch is not merged automatically: **VM-528** a salvaged branch with commits becomes a
  **merge task** (`Merge <branch> into <merge_to> (<repo>)`, type `merge`, priority 0, labels `merge`, `salvage`; one
  open task per branch, the same title as a conflict's merge task so the conflict-branch cleanup settles it), and the
  run's tasks already in `review` get a dependency on it — a test run verifies them only once the merge task reached
  `review`/`done`; the inbox item names the merge task. **VM-632:** the lost run already put its tasks in `review`
  back to `ready` (Released tasks below); those that are still `ready` and held by no run go back to `review` behind
  the salvage merge task (a note on top of the handoff). A lost **merge** run's salvaged branch holds its conflict
  resolution: it creates no second merge task — the run's own open merge task gets the branch in its description, so
  the next merge run merges that branch instead of resolving the conflicts again. **Restart cause (VM-528):** the node keeps a marker
  (`<data>/process/running.json`) while it runs and records an uncaught exception / unhandled rejection
  (`crash.json`) before the process dies; at the next start a crash record means `crash`, a marker without one means
  `killed` (no clean stop: an OOM kill of the node agent — its cgroup memory limit is named —, a Docker/host restart, a
  power loss). A fatal runtime error (V8 out of heap) kills the process before any handler runs: the node turns on
  Node's diagnostic report for fatal errors into the same private dir (VM-602; `VIBEM_NODE_REPORTS=0` opts out; the
  image passes `--report-exclude-env`), and a report written since the marker makes it a `crash` with the event, the
  heap used of its limit, the biggest heap spaces, RSS and the report's path; every report is stripped of its
  environment and made 0600, the newest three are kept. No heap snapshots: one needs about ten times the used heap,
  which in a 512 MB node container turned the V8 abort into a cgroup OOM kill with an empty snapshot. The report has no
  JS stack on a fatal OOM, so it never names the retainer (VM-1917): the node runs V8's sampling heap profiler for its
  whole life (one sample per 512 KiB allocated, dropped when its object is collected) and, when the live heap crosses
  50, 65 or 80 % of the heap limit (each once until it falls 15 points below), logs the live heap by allocation site
  (innermost frame ← first frame of the node's own code) and writes `heap-sites.<time>.json` (top 30, newest three
  kept); a fatal report's `crash` detail then names the top three sites of the last file (`VIBEM_NODE_HEAP_SITES=0`
  turns it off). The node logs it and sends it once, in the process's first hello (`previous_exit {cause, at, detail}`);
  the master's lost runs then read "the node restarted (<detail>); the session is gone". A reconnect of the same
  process sends no `previous_exit` and lists its live sessions in `active_runs`, so they keep running — plus the runs
  whose `run.exit` is still queued from while the channel was down (VM-630), so the master ends them with their real
  outcome when the queued report follows the `welcome` instead of as lost. A `run.exit` already sent counts as queued
  until the master acknowledges a heartbeat sent after it (VM-1295: a silently dead socket swallows what is written
  into it until the liveness check notices); unconfirmed exits up to 10 min old are queued again when the connection
  ends (a master that already got one ignores the repeat and stops the run it still sees listed).
  **Agent memory (VM-551):** every heartbeat carries `agent_memory {rss_mb, used_mb, file_mb, peak_mb, limit_mb}` — the agent's
  RSS and its cgroup (cgroup v2: `used_mb` = what the kernel cannot reclaim — `memory.stat` anon + shmem + kernel
  memory without reclaimable slab + sock, file cache active and inactive left out (VM-600; was `memory.current` minus
  inactive file cache, which counted a master's SQLite pages and logs) —, `memory.peak`, `memory.max`; null where
  unknown or unlimited; `file_mb` = the cgroup's file cache, VM-687). At ≥ 80 % of the limit the node shows the problem `agent_memory_high` (warning) and the owner
  gets one `health` item per episode (key `node-agent-memory:<node>`) once the share stayed at or above 80 % for 3 min
  without a break, resolved after it stayed below 70 % for 15 min (VM-686: the heap share swings with every GC, and
  raising/resolving on single heartbeats made the items flap). The node page's System card
  shows the line "Node agent". **Heap (VM-592):** `agent_memory` also carries `heap_used_mb`/`heap_limit_mb` (V8);
  the problem and health item fire on the worse of container and heap share. The image's entrypoint derives
  `--max-old-space-size` from the cgroup limit (limit minus max(¼, 96 MB), at least 64 MB; `VIBEM_HEAP_MB` overrides,
  a value in `NODE_OPTIONS` wins, no limit keeps Node's default) — Node 22 alone never goes below ~259 MB of heap. The
  node container's default limit is 512 MB (`VIBEM_NODE_MEM_LIMIT`, the provisioned `docker run`; was 256 MB);
  existing node containers keep theirs until recreated. **Heap limit vs container (VM-686):** V8 keeps the heap limit
  it started with, so a container resized live (`docker update --memory`) keeps the old heap (steamdeck: 384 MB, sized
  for its 512 MB start, under a 1 GiB limit). The entrypoint exports `VIBEM_HEAP_SIZED_FOR_MB` (the container MB it
  sized the heap for; not set when the heap was set by hand) and the heartbeat carries it as
  `agent_memory.heap_sized_for_mb`. When the live `limit_mb` differs from it by more than max(32 MB, 10 %), or the heap
  limit is above the container limit, the node shows the problem `agent_heap_mismatch` (warning) and the owner gets one
  `health` item (key `node-agent-heap-limit:<node>`) saying to restart the container; it resolves once a heartbeat fits.
  **Live heap (VM-726):** `heap_used_mb` includes garbage the next GC drops; the agent also reports
  `agent_memory.heap_live_mb`, the heap in use right after its last major GC (a `perf_hooks` `gc` observer, no pause;
  absent before the first major GC and from older nodes; for the in-process node it is the master's process). The
  heap share of the problem and the health item uses it when present ("… holds N MB after garbage collection …"), the
  System card shows `· N MB live`, the resource history stores its average (`agent_heap_live_mb`) and the node page's
  heap chart draws it as a second, dashed line: a leak is that line rising over hours.
  **master+node (VM-600):** the in-process node reports
  `agent_memory.with_master: true` — its process, heap and cgroup are the master's (master + node agent + children);
  the problem ("Master + node memory/heap high") and the health item then name the master container and its knob
  `VIBEM_MEM_LIMIT`, a node container names the node agent and `VIBEM_NODE_MEM_LIMIT`; both show the process's own RSS
  and heap. The System card line reads "Master + node" there.
- **System facts** (task VM-133): heartbeat `system` (`NodeSystemInfo`), collected in the background at most once a
  minute: host name, OS (`PRETTY_NAME`), kernel, arch, uptime, CPU model and cores, swap, real mounts with free space
  (ext4/xfs/btrfs/zfs/vfat/…, one per device), Docker (`/info`: version, storage driver, root dir, cgroup version and
  driver, rootless, runtimes), host (systemd version, the host-runtime mode `root`/`sudo`/`off: <why>` — the node never
  runs sudo to find out — and whether the node is containerised), non-loopback addresses, the master URL without
  credentials, VibeMachine version/protocol and data dir. No environment, tokens or keys. Shown on the node page
  ("System" card) and by `vibem node show` (summary lines; `--json` the whole node with `last_heartbeat.system`); the
  live metrics, devices, disk usage, Docker inventory, resources and runs keep their own cards.
  *macOS (task VM-2167):* `system.os.platform` (`process.platform`), on a Mac `system.macos` (`NodeMacos {version,
  xcode, xcode_build, xcrun, sdks[], simulators}`) and `system.host.isolation_gaps[]` (what the macOS host runtime
  cannot enforce); the OS name is `macOS <version>` there.
  *Container platforms (task VM-509):* `system.platforms` (`NodePlatforms`): `native` (`linux/<docker arch>`),
  `emulated` (foreign platforms the host runs under QEMU user binfmt, e.g. `["linux/amd64"]`), `source` (`binfmt` = the
  node's own `/proc/sys/fs/binfmt_misc`, `VIBEM_BINFMT_DIR` overrides; `host-inspect` = the host's, read through a
  read-only host inspection container (task VM-136) by a node in a container, whose own `/proc` has none mounted;
  `unknown`), `note` (why there is no emulation, entries that do not work in containers, or why it is unknown) and
  `checked_at`. Only enabled QEMU entries with the `F` (fix binary) flag count: only those work inside containers.
  Checked at most every 10 min (no restart after installing QEMU). Shown on the node page (System › Docker ›
  Platforms), by `vibem node show` (`platforms`) and in every run's context (`Node: <name> — runs containers for
  linux/arm64 (native), linux/amd64 under QEMU …`, or that there is no emulation / it is unknown, with the
  `docker run --rm --platform <p> alpine uname -m` check), so a run does not guess. Emulation is for test containers
  only: production, run and node images stay native and runs never register binfmt (CLAUDE.md rule 4, decision
  2026-12-02). Setting it up: a default-on provisioning step (§17.36) or the optional manual step of
  docs/INSTALL-NODE.md.
- **Heartbeat fields** (task 31): `cpu` = busy share of all cores since the previous heartbeat (%), `load` (1/5/15
  min), `ram`/`disk` (MB, disk of `/`), `temperature` (°C: hottest CPU-like thermal zone, else a CPU hwmon sensor,
  else zone 0, else null), `throttling` (`vcgencmd get_throttled` value, `0x0` = fine; without access to vcgencmd —
  node user not in the `video` group — only the under-voltage bit from the `rpi_volt` hwmon; null off the Pi),
  `docker_ok` (Engine `/_ping` on the socket; the master adds `docker_down_since`, the receipt time of the first
  heartbeat with `docker_ok: false`, carried over until Docker is back — the Problems card's "since", task VM-606), `clis` (`claude`, `codex`, `git`, `docker` → first line of
  `--version`), `accounts` (`<provider>/<account>` for every `<node data>/accounts/<account>/<provider>/` holding the
  provider's credential file — `<account>` = account ULID or name — plus the legacy
  `~/.config/vibemachine/accounts/<provider>/<name>/` (`$VIBEM_NODE_ACCOUNTS_DIR`); the node user's own `~/.claude` /
  `~/.codex` are not reported (never mounted, §17.30; task 41); only file existence is checked). The master keeps
  `nodes[]` of node-login accounts in sync with this list. CLIs and accounts are re-read every 5 min.

## 4. Data model (SQLite)

All ids are ULIDs internally; tasks also have a short per-project key (`SM-123`). Timestamps UTC ISO.
Storage: SQLite (`better-sqlite3`, WAL, foreign keys on) with Drizzle; SQL migrations generated by drizzle-kit live in
`packages/master/drizzle/` and are applied at master startup: every journal entry whose hash (or stamp) is not in
`__drizzle_migrations`, in journal order, whatever its stamp (VM-455; drizzle's own migrator skipped an entry stamped
before an applied one). The pending ones run in one transaction with foreign keys off, so a table rebuild's DROP
TABLE does not cascade into child tables; `PRAGMA foreign_key_check` before the commit rolls the batch back when it
leaves violations the database did not have before (VM-1269). The gate's `scripts/migrations-check.mjs` keeps the journal stamped in order (`--fix`
re-stamps after a merge). Lists and objects are JSON text columns. Data access goes
through the repository layer in `packages/master/src/db/` (no SQL in routes).

### 4.1 Project
`id, slug (immutable, = folder name), key_prefix (immutable), name (display, renameable), description, status
(active|paused|archived|done|deleted), priority (int, lower = earlier), created_at, config_overrides (json),
definition_of_done (text), deleted_at, purge_at`.
**Task keys**: `key_prefix` is derived from the slug when the project is created (or given explicitly): initials of a
multi-word slug (`sync-music` → `SM`), else initials of a multi-word / camelCase name (`syncmusic` + "SyncMusic" →
`SM`), else the first 3 letters (`autopilot` → `AUT`); it must start with a letter (`P` is prepended otherwise) and
collisions get a number (`SM2`). Tasks get `PREFIX-N` from a per-project counter incremented in the same transaction
as the insert; numbers are never reused after a delete.
Creating a project needs only a name. The master derives the slug, creates the repos in the git provider, seeds the
workspace repo from the project template (rules file, `.vibemachine/` dir) and creates the project controller.
Renaming changes `name` only (CLI session stores are keyed by path, so the slug/path never changes).
- **Slug** (task 15): lower-case ASCII words of the name joined by `-` (camelCase split, Cyrillic transliterated,
  diacritics dropped, ≤ 64 chars, `project` if nothing is left); taken slugs get `-2`, `-3`, ….
- **Repos on create**: the given `repos` plus a workspace repo `workspace` (path ".") when none is listed. Repos
  without a `remote` (workspace/code) are created in the git provider as `<slug>-<name>`; reference repos need a
  remote. The workspace repo is seeded from the template (`default`: `.vibemachine/rules.md`,
  `.vibemachine/Dockerfile` `FROM vibemachine-run`, `.vibemachine/README.md`, `.gitignore` ignoring `/CLAUDE.md` and
  `/AGENTS.md`, which every run generates, §6.3). If the
  provider fails, the project and every repo created so far are removed (409 on a remote name clash, 503 otherwise);
  without a configured provider the project is created with empty remotes.
- **Status actions**: `pause` (active → paused), `resume` (paused|archived|done → active), `archive`
  (active|paused|done → archived), `done` (active|paused → done); repeating the current status is a no-op, other
  moves → 409 `invalid_transition`. Create, update and status changes are activity entries (`project.*`).
  Paused stops only the automatic run starts (owner decision 2026-12-06, task VM-939): the scheduler (main stream,
  lanes, side runs), OOM retries, schedules and automations get 409 `project_paused`, and so do the chats of scheduled
  and device-triggered runbooks (VM-2019; the owner's or a controller's Run now on a runbook question starts it by
  hand). Everything else works: active
  runs keep working (`tasks/next`, start, handoff, review, inbox, memory, push and merge at the end), the owner and
  controllers start any mode by hand (UI Run now / Start run, `vibem run start`, merge runs), controller and chat
  sessions start and resume (task VM-160), and no task, inbox, memory or config call is refused for the pause. The
  scheduler line says "the project is paused: automatic runs stopped; manual runs and active runs continue".
  Archived/done projects start nothing; their schedules are skipped.
- **Delete** (decision 65, task 452; owner only, API.md "Projects"): the owner types the slug or name and sees a plan
  first (repos VibeMachine created → deleted on the provider unless kept; external remotes → unlinked, never deleted;
  DB rows, project-only secrets, node data). The project goes to the **trash** (`deleted`: hidden, frozen, no runs)
  and can be restored to its previous status until `purge_at` (`trash.retention_days`, default 7); then the
  `project_purge` job removes provider repos, node data (`project.purge`, protocol 20), master files, secrets and DB
  rows. Archive stays the non-destructive option; the internal project cannot be deleted. Exception (task VM-1423):
  a project records who created it (`created_by`: owner, a controller — `global` or its project — or a run; older
  projects from their `project.created` event, else the owner), and the global controller may trash a project **it
  created itself** that is a **workshop or archived** — throwaway workshops — as a destructive call the owner confirms
  on its card (capability `projects.delete_own`); any other project answers 403 `owner_only` before the owner is
  asked. Restore and purge stay owner-only.
- **Inbox on archive/delete** (task VM-677): archiving a project or moving it to the trash resolves its open and
  expired inbox items, and global health/node items it caused (a run of the project, or a `dedup_key` naming its id),
  each with the system note "Closed: project <name> was archived/deleted." — they move to the inbox Archive. Linked
  tasks are not touched. A restored or resumed project gets new items as usual.

### 4.2 Repo (N per project)
`id, project_id, name, role (workspace|code|reference), remote (provider ref or URL), path (relative mount path in
the workspace; workspace repo = "."), default_branch, readonly (bool), push_allow[] (remote names), push_deny[],
agent_branch_pattern (default "vibem/run-{run}"), merge_to (default default_branch), provider_access (bool, read-only)`.
- Remote check on add/change (task VM-69): for an http(s) remote the master runs `git ls-remote --symref` (the repo's
  own credential, or the provider's for provider refs; 15 s; failures add nothing). Without `default_branch` the
  remote's HEAD branch is used (else `main`). The answer carries `warnings` (never stored): `remote_empty` or
  `branch_missing` (the merge branch, for references the default branch); the repo is still saved, the UI shows them.
- A remote change to another host (scheme, host or port; ssh spellings compared by host and port) drops the repo's
  `credential` unless the same change sets one (VM-1380): the old host's secret would otherwise be sent to the new
  host and shadow the provider's access there. The answer carries the warning `credential_dropped`; `vibem repo set`
  prints it.
- A remote change to another repository removes the repo's pull request and issue links in the same transaction
  (VM-2312): their numbers name other objects there. A task waiting for one of its open pull requests goes back to
  `ready` with a note, open intake cards of its issues are resolved, and the answer carries the warning
  `links_dropped`. The links stay when the provider says it is the same repository (another spelling, or renamed: it
  leads the old name to the new one); a provider that cannot be reached refuses the change (503). Issue links of a
  tracker (§17.13) stay while the tracker's scope for the repo is the same. As a second guard the sync, and a run
  opening a pull request, drop links whose URL names another repository before they look a number up.
- `provider_access` (task 414): the project's runs get git-provider access to the repo (scoped-token grants, provider
  merges with the master's identity, branch protection, the read proxy's and mirror fetch's provider credential) only
  when the provider provisioned it for the project or the owner set its remote **and the provider hosts that remote**
  (VM-1364: asked through its API like the provider move, its clone or SSH URL with the same host and path; an
  owner-set remote on another host gets none, so the provider's credential never goes to a foreign host; a provider
  that cannot answer makes the add/change fail with 503). A repo a controller adds never has it, and controllers cannot
  add a repo whose remote the project's provider hosts (or a provider ref) — 403; it may be another project's repo.
  Repos from before the fix keep access unless their `repo.created` event was a controller's. Rows bound before
  VM-1364 are repaired on every master start (VM-1369, in the background): the flag is cleared where the project's
  provider answers that it does not host the remote (never on a provider error, never for archived projects or a
  provider without repos), with a `repo.updated` event (actor `system`, fields `[provider_access]`) and one low-urgency
  `notice` per project (dedup `provider-access:<project id>`) naming the repos; setting the remote to the provider's
  clone URL or a provider ref gives the access back.
- `remote_trusted` (bool, read-only, VM-2270): the owner set the remote or the provider provisioned it. Integration calls,
  pipeline `git` steps and per-run tokens act only on such repos (§17.44.6). A remote a controller added has it false
  until the owner sets it again (the same URL is enough: `vibem repo set <repo> --remote <url>`).
- `remote` (task 235): http(s)/ssh URL without a password, `user@host:path` or a provider ref; never a local path,
  `file://` or a git remote helper (`ext::` would run commands on the node). Nodes use only http(s) for remotes and
  give the git credentials only to the provider origin (`GitCredentials.origin`). A provider ref
  `<provider>:owner/repo` (prefix = the project's provider name, e.g. `home-gitea`, or its kind, e.g. `gitea`) is
  resolved to the provider's clone URL when the repo is saved and stored as that URL (task VM-48); a ref the project's
  provider cannot resolve (other provider, provider without repos, repo not under the provider owner) → 400.
- Exactly one `workspace` repo per project (agent rules, spec, `.vibemachine/`). `code` repos hold the product.
  `reference` repos are cloned read-only (e.g. a dependency developed by another project).
- Example (SyncMusic): `internal` (workspace, "."), `code` (code, "repo", push only to Gitea; GitHub publishing is an
  owner approval).
- **Git provider** (task 14): an external Gitea, configured with `VIBEM_GITEA_URL`, `VIBEM_GITEA_OWNER`
  (organisation/user owning project repos, default the admin token's user) and an admin token stored in the vault
  (secret `GITEA_ADMIN_TOKEN`, name configurable via `VIBEM_GITEA_TOKEN_SECRET`; read on every call, so it can be set
  after startup). Without a URL there is no provider and repo creation fails with a clear error.
  **Token modes (task VM-64):** the provider asks `GET /user` which role the token's user has (cached until the next
  check). `admin` (a site admin): everything below, incl. machine accounts and per-run tokens. `regular` (a normal
  user, token scopes `write:repository` + `write:user`, plus `write:organization` when the owner is an organisation it
  owns; never `write:admin`): repo creation for the token user or an organisation it may create repos in, branch
  protection (push/merge whitelist = the token user), post-run merges and seeding work; per-run tokens do not
  (`capabilities.scoped_tokens` false, `issueScopedToken` → 403 `unauthorized` naming regular mode; revoking is a
  no-op). Runs then get no Gitea credential inside their container; the master hands the provider's own token to the
  run's node only (`VIBEM_GIT_REMOTE_CREDS`, like a repo credential, stripped before the container starts), so the
  node clones, fetches and pushes the project's provider repos (task VM-178). Inside the run the provider repos fetch
  through the master's **read-only git proxy** (`/git-proxy/<name>.git`, tasks VM-236/VM-237): at dispatch the run gets
  a proxy read token (`VIBEM_GIT_USER=vibem-run`, `VIBEM_GIT_TOKEN`, `VIBEM_GIT_PROXY=/git-proxy`, no
  `VIBEM_GIT_ORIGIN`, so the node keeps using the provider credential for its own git) limited to the project's
  provider repos and revoked at run end; the node points the run's provider remotes at `<master URL>/git-proxy/<name>.git`
  (session `url.….insteadOf`) and the session credential helper answers only for those proxy URLs. Pushes from the run
  stay impossible (dead push URL; the proxy refuses receive-pack).
  **Every run type reads through the proxy (task VM-804).** Dev, test (also concurrent test sessions), merge, research,
  design, chat and both controllers get a proxy read token at dispatch, whatever the provider (also with per-run
  provider tokens, with generic remotes only, or with no provider): `VIBEM_GIT_READ_TOKEN` + `VIBEM_GIT_READ_PROXY`
  in the session env (when the provider issued no token, also `VIBEM_GIT_USER`/`VIBEM_GIT_TOKEN` + `VIBEM_GIT_PROXY`
  as before, for older nodes; never `VIBEM_GIT_PROXY` next to a provider token, which an older node would pair). Its scope is resolved
  per fetch, not fixed at session start: every http(s) repo of the run's project (workspace and code repos, all
  branches, also branches, commits and repos that appear after the session started) — **every project's repos for the
  global controller** (the internal project's controller) — and never another project's for any other run. Workspace
  terminals and scripts get the same read-only token for their own project (task VM-971: the grant names the project,
  as they are no runs; no push), revoked when they end. The proxy
  path is `/git-proxy/<repo>.git` (the run's project; `<repo>` = the repo name or the last segment of its remote) or
  `/git-proxy/<slug>/<repo>.git`. Upstream the master uses the repo's own vault credential (a generic remote), else the
  project's provider credential where the project has provider access, else none; no credential reaches the run.
  **Master restart (VM-2013).** The master stores hashes of run and node proxy tokens with their original grants
  and expiry. Agent grants are valid only for starting or running runs. Node grants retain their separate salvage
  lifetime. The master seals the provider Git environment with the vault key and run ID for node re-adoption,
  restores it for active runs on startup, and deletes it at run end. Re-adoption keeps the running agent's tokens.
  **SSH remotes (task VM-960)** — `ssh://…` and scp-like `user@host:path`, named like the others — are served too,
  for fetch and for the agent's push of its own run branch (task VM-962): the run still talks smart HTTP to the proxy,
  and for each request the master opens one SSH channel to the remote with the project's deploy key and only the
  pinned host keys (`StrictHostKeyChecking=yes`, no agent, config, proxy command or forwarding) and runs
  `git-upload-pack '<path>'` there (`git-receive-pack '<path>'` for a push). A push is checked first exactly like an
  https one (VM-806: held in memory, inflated, own branch only, no force/delete/tags, blob size and secret checks, a
  refusal in report-status, audited as `run.agent_push`); only a push that passed goes down a receive-pack channel, whose
  advertisement is skipped, and the remote's own report-status goes back to git. The push is audited `ok` when
  receive-pack exited 0 and its report-status took every ref, `refused` with git's reason when it reports a `ng` ref or
  a failed unpack (VM-1996, as for https: a declining hook, push protection, a ruleset), else `upstream_error` with
  ssh's first message line. `info/refs` answers with the remote's advertisement; each POST (v2 `ls-refs` /
  `fetch`, a v0 negotiation round) is a fresh channel whose advertisement is skipped. The client's `Git-Protocol`
  (allow-listed) goes along with `SendEnv`; a server that drops it answers v0. Nothing is cached; the key is written
  for the channel only (0600 under `<data>/ssh-bridge`, removed when it ends) and never leaves the master. A failure
  before the first byte answers 502 with ssh's message and a hint (git prints it); a host key mismatch also starts the
  rescan + pending-key inbox flow of §17.33 (task 323). A project without a deploy key answers 404 for its SSH repos.
  VM-857 limits and stats cover these operations. The master tells the node with `VIBEM_GIT_READ_PROXY_SSH=1` in the
  session env; the node then rewrites SSH repos to the proxy like provider repos (task VM-961): `url.<proxy>/<name>.git`
  `insteadOf` the record remote and its other spellings (`ssh://` with and without `:22`, scp-like with and without a
  leading `/`), so remote URLs agents or tools write in either form fetch through the proxy too. **The deploy key and
  pinned host keys never leave the master (task VM-963):** the node's own git for SSH repos (a node-prepared clone,
  the post-run push, push on demand, salvage, terminal pushes, the file browser copy) goes through the proxy too, with
  the session's **node token** (`VIBEM_GIT_NODE_PROXY_TOKEN` + `VIBEM_GIT_NODE_PROXY` = the proxy path, node-only in the
  session env of runs, terminals, scripts and salvages of projects with SSH repos, never in a container): it reads the
  session's project and pushes only the session branch (a run's branch, a terminal's `vibem/term-<id>`; scripts read
  only), under VM-806's push rules but not the agent's `permissions.<role>` (the node pushes for every run type;
  audited `run.agent_push` with `node: true`). It outlives the run's own tokens for post-run git and later salvage
  (6 h, re-issued on each `secrets.request`, revoked on `run.salvaged`). The node reaches the proxy like a host run
  (`vibem-master` + `http.curloptResolve` with the master's CA over TLS) and rewrites each SSH repo's spellings with
  `insteadOf`; the token goes to git as `http.<proxy>/.extraHeader` through `GIT_CONFIG_*` env (never argv or a repo
  config). ssh itself is never allowed on a node. Post-run merges of SSH repos run on the master (§17.33).
  The node rewrites the repos it holds node-only credentials for (provider fallback and generic remotes) to the proxy,
  sets `VIBEM_GIT_PROXY_URL` (the proxy as the container reaches it, with the master's CA in the session git config)
  and the session credential helper answers for any URL under the proxy with the read token, read from the env at
  call time. `vibem repo clone -p <slug> <repo> [dir]` and `vibem repo fetch` use it: a read-only clone (dead
  push URL, the env helper in its config, no secret on disk). Reads without a clone (VM-1769): `vibem repo heads
  <repo> [pattern…] [--tags]` (`git ls-remote`) and `vibem repo cat <repo> [<ref>:]<path>` (a file, or a directory's
  entries, at a branch, tag or commit; a bare copy per repo under `$VIBEM_REPO_CACHE`, default `~/.cache/vibem/repos`,
  fetches all branches and tags, then only what is new; the token stays in the env). Each fetch is audited in the master log (run, project,
  repo, scope); the token is revoked at run end (a resumed session gets a new one). `permissions.<role>` `git.clone` /
  `git.fetch` deny it (403). Commits: every run type gets the project's repos writable on its own run branch; the node
  pushes the branch after the run (or on `vibem run push`) and the post-run merge merges it, as for dev runs.
  **Agents push their own run branch (task VM-806, owner decision 2026-12-06).** The same proxy token pushes
  `refs/heads/<session branch>` (`vibem/run-<id>`, chats `vibem/chat-<id>`; one branch per run, owner-confirmed) of
  the run's own project: the master sends `VIBEM_GIT_PUSH_BRANCH`, and the node sets the push URL of every session
  repo the run may change (not reference, not read-only, not already in `push_allow`) to `<proxy>/<repo>.git`. The
  proxy serves `git-receive-pack` only for such a token and repo (`permissions.<role>` `git.push_own`), holds the
  request in memory (at most `git.push_max_mb`, default 200 MiB) and checks it in plain JS before it goes upstream with
  the master's credential: only the own branch (other branches, `main` included, and tags are refused: "main changes
  only through the platform merge"), no deletion, no force (the new commit must reach the old one through the pushed
  commits; when the path runs through commits the upstream already has, e.g. a fast-forward to `merge_to` after a
  per-task merge, the master fetches the pack's boundary commits from the upstream into a commits-only cache,
  `<data>/git-proxy-ancestry`, and accepts the push when the old commit is their ancestor, VM-1999), no blob over `git.push_max_blob_mb` (default 50 MiB) and none matching a distinctive secret shape
  (Anthropic/OpenAI/GitHub/VibeMachine tokens, private keys, JWTs, AWS access keys), each blob scanned whole: the
  proxy adds `no-thin` to the receive-pack advertisement so git sends full objects, and refuses a pack that still holds
  thin deltas (VM-1271); files are unpacked, scanned and dropped one at a time, one pack at a time, a file over the blob
  limit is only hashed for its name, and a push that unpacks to more than 8 GiB, or whose commits, trees and delta bases
  do not fit in what the pack leaves of `git.push_max_mb` (at least the blob limit or 32 MiB), is refused (VM-2278); a refusal names the file and the rule in git's own report (`remote: vibem: …`, `! [remote rejected]`). Both limits are owner-only config keys. Every
  push is audited (`run.agent_push` event and a master log line: run, repo, ref, old→new, bytes, result). Post-run git
  is unchanged: the node still pushes the branch (a no-op when the agent pushed it) and the commits counted from the
  session base are merged as before. Mirrors and the `push_public` gate are untouched: agents never reach a mirror.
  **Proxy load (task VM-857).** Fetch requests and answers are piped both ways with backpressure (never a whole pack in
  memory; pushes alone are held, as above). *Amended by VM-1716:* a fetch's pack answer (`POST …/git-upload-pack`) is
  first read from the upstream at full speed into a spool (the first 4 MiB in memory, the rest in a 0600 temp file
  under `<data>/tmp/git-proxy`, cleared at start and removed after each answer: VM-1917, concurrent clones held whole
  packs in memory), at most `VIBEM_GIT_PROXY_SPOOL_MB` (512 MiB, and an eighth of the free disk: VM-2236) and 60 s, and
  sent again up to 3 times when the upstream cuts it short; a bigger or slower pack streams as before from that point.
  A cut of a streamed answer ends the client's answer at once (git fails instead of waiting); `VIBEM_GIT_PROXY_SPOOL_MB=0`
  streams every pack. Every stage (spool file, reading it back, the client's connection, streaming) moves up to 2 MiB per
  event-loop turn (VM-2234; Node's default is 64 KiB), so a busy master slows a clone little.
  The tries and the spooling together end 60 s after the first try. A fetch's upstream that sends
  nothing for `VIBEM_GIT_PROXY_IDLE_S` (30 s; before or during the answer) while the client takes every byte is
  stalled: tried again while spooling, else the client's answer ends with `upstream stalled: no bytes for … after …`,
  well before the node's clone watchdog (120 s without progress). A client that takes no bytes is not an upstream
  stall. Pack transfers (`POST …/git-upload-pack|git-receive-pack`) take a slot:
  at most `git.proxy_max_active` (default 4) at once, the next `git.proxy_max_queued` (50) wait in arrival order for at
  most `git.proxy_queue_wait_s` (600), a slot ends after `git.proxy_op_timeout_min` (30); master-wide, read from the
  global layer, owner-only, applied to the next operation. Beyond the queue, or after the wait, the proxy refuses with
  "VibeMachine git proxy is busy: N git operations running (…), M waiting (…). Try again in a minute."
  (`Retry-After: 60`): a ref advertisement while the queue is full as 503 `text/plain` (git prints `remote: …`), a
  fetch's pack request as git's error packet `ERR …` with HTTP 200 (git prints `remote error: …`; for a failed POST it
  would only say "RPC failed; HTTP 503"), a push's as a refused push (VM-949: report-status, every ref `ng <ref>
  <message>`, side-band `remote: vibem: …`; git push reads a bare `ERR` as "protocol error: bad band"). `GET /system/git-proxy` (Settings › Diagnostics › Git proxy) shows running and waiting operations
  (run, project, repo, clone/fetch or push, time, bytes), peaks, counters and bytes since the master started;
  `scripts/git-proxy-load.mjs` measures N parallel clones. The **Gitea MCP server is not available in regular mode** (task VM-238): it needs a Gitea API token scoped to
  the run, which only an admin token can mint; the dispatcher leaves it out of such runs (not installed, not given to
  the provider CLI; the run log's dispatch step says why) — use an admin token for it. `check()` is ok
  in both modes and reports `mode` and the degraded features; Settings › Git shows them.
  Remote names: `<slug>-<repo name>` under the owner (e.g. `sync-music-code`), lowercased, `[a-z0-9_.-]`, ≤ 100
  chars (a hash suffix keeps cut names distinct). `<slug>-<repo>` is ambiguous (project `a-b` + repo `c` and project
  `a` + repo `b-c`), so when the name is already taken in the provider the remote becomes
  `<slug>-<repo>-<hash6 of slug/repo>`; only when that is taken too does creation fail with 409. Repo names ending in
  `.git`, `.wiki`, `.rss` or `.atom` are rejected (Gitea reserves them). Repo-scoped credentials: one machine account per project
  (`vibem-<slug>`, ≤ 40 chars) with collaborator access (write or read) to exactly that project's repos and a token
  (`write:repository, write:issue, read:user`); re-issuing replaces the token and drops repos no longer listed;
  revoking deletes the account.

### 4.3 Task
```
id, key, project_id, title, description, acceptance (list of strings), type (feature|bug|chore|research|design|test|merge|request),
status, source (owner|controller|agent|test|project:<id>|external:<kind>), priority (0..3, 0 = urgent), milestone_id,
parent_id, for_task_id (the asking task of a research task, VM-225), allow_tasks (bool, §6.2.1), depends_on[] (task
ids, may be cross-project), labels[], paths[] (repo-relative globs it will change, its footprint for automatic
parallelism — VM-1643, §17.35), verification (text, optional: extra checks on top of the standard verification,
VM-1746), mode (dev|test|any), requirements (placement constraints, devices),
size (S|M|L, default M — VM-1659, §17.23), model_override (per mode, optional), run_profile (account/model/effort,
optional — VM-1910, §17.23), owner_review (bool), attempts, max_attempts (default 3), handoff (text, latest),
assumptions[] (text, to review), created_by, created_at, updated_at, started_at, done_at
```
**Milestone of a new task (VM-340):** a task created without `milestone_id` inherits one — its parent's, else the
asking task's (`for_task_id`), else, for a task a run files, the milestone of the task the run is on (its newest
`in_progress` task, else its first task); same project only. An explicit `milestone_id: null` keeps none. `vibem task
add` prints a hint when the task ends up without one, and a project controller's run context names the open tasks
without a milestone (count + newest keys).
**Duplicates (VM-1021):** the platform, not the agent, catches duplicate tasks. Every create through the API (single,
bulk, so CLI and MCP too) is compared with the project's open tasks: a normalised exact title, or a lexical similarity
(title trigrams, description words; no LLM) from `duplicates.threshold`. A run is refused with 409 `duplicate_task`
naming the existing key; a run repeating the same title within 10 minutes (`DUPLICATES_WINDOW_MINUTES`, a setting until VM-1601) gets its first task back.
The owner and controllers get 409 `possible_duplicate` with the candidates and confirm with `allow_duplicate`
(`--allow-duplicate`, the task form's "Create anyway"). Bulk create ops are checked against each other too. Internal
creates (merge tasks, retrospectives, automations, webhooks) skip the check. `duplicates.enabled: false` turns it off.
**Red tests filed twice (VM-1898):** a `bug` or `test` task from a run or controller is also compared with open tasks,
tasks in `review`/`verified` and tasks done in the last 72 h (their fix may not be on the merge branch yet) by the tests
it names — test file names (`x.test.ts`, `x.spec.ts`, without directories) and quoted test titles — and, without a
shared test, by a title similarity of 0.6 to another bug/test task. Candidates refuse the create with 409
`similar_tasks` listing them (status and the shared test); the caller notes the existing task (`vibem task note`) or
repeats with `not_duplicate: true` (`--not-duplicate`) for a different failure. The owner is never asked. The dev and
test run prompts say to search first: a red test whose fix is open, in review or done is no new bug.
**Statuses**: `backlog` (idea, not actionable) → `ready` → `in_progress` → `review` (dev claims done) →
`verified` (test passed, only when `owner_review`) → `done`. Side states: `blocked` (needs owner; always has an open
inbox item), `waiting` (on another task/project/resource; has `waiting_on`), `cancelled`.
- Dev runs never set `done`; a test run verifies acceptance → `done` (or `verified` + approval inbox item), or back to
  `ready` with a rejection note and `attempts+1`. Projects may switch this off (`require_test_verification: false`):
  then a dev run's `review` applies the verification at once — `done`, or `verified` + approval with `owner_review`
  (task 51).
- `attempts >= max_attempts` → `blocked` + inbox item with the diagnosis.
- The owner or a controller moves a `ready` task back to `backlog` with `unready` (task 542; on the board: drag it
  below the To do column's backlog divider); runs cannot.
- **Free edits by the owner and controllers** (task VM-344, owner 2026-12-02): besides the actions they may set any
  status directly (`PATCH /tasks/:id {status, reason}`, any transition, a reason of ≥ 10 characters) and every field,
  incl. `source` (`owner` for relayed owner requests), `attempts` and `max_attempts`. The status bookkeeping follows the
  target (timestamps, `waiting_on`, `blocked`/`approval` inbox items, request waiters, parent settling, tasks held by a
  cancelled merge task, the work cycle; VM-2241); the change is
  recorded in the task history and Activity as "controller set status X → Y: <reason>". A run holding the task is
  never orphaned: a running one is steered off it (or told to check it, when set to `in_progress`), one that has not
  started yet loses it from its `task_ids`. Their actions that move a task off `in_progress` or `ready` (cancel, block,
  reopen, unready, release) steer its holders the same way (VM-2023); moves off `review` do not (its listers may be
  stale). Runs keep the action rules above. Deleting a task stays unconfirmed
  (decision 2026-11-27); cancelling needs no approval.
- Links: task ↔ runs, task ↔ commits (per repo), task ↔ inbox items, task ↔ memory entries.
- **Run edits are scoped** (task VM-886, §12.1): a run changes title, description, acceptance, type, labels and
  `depends_on` only on related tasks (it holds or filed them, or they are their parent, a subtask or the asking task
  `for_task_id`) and the priority only on tasks it filed; others answer 403 with the hint `vibem task note <KEY>`. A
  layer's explicit `allow` of `tasks.edit` / `tasks.depends_on` / `tasks.priority` widens a role back to the project.
  A run's handoff write replaces an empty handoff or one the same run wrote (its author is the actor of the newest
  history version that changed it); a handoff anyone else wrote keeps its text and gets a section
  `--- handoff by run:<id> (<mode> run, <time>) ---` appended, and the run's later writes replace only that section.
  Owner and controllers replace as before. `POST /tasks/:id/revert` (`vibem task revert <KEY>`, `tasks.revert_own`)
  restores the version before the caller's own last write as a new version (fields as a history revert; status only
  through a legal action); 409 when the caller never wrote the task (`reason: none`), when someone else wrote since
  (`changed_since`: theirs is a controller's history revert) or when its last write created the task (`created`).
- **Task notes** (task VM-879, VM-803 §12.1 `tasks.note`): anyone who may read a task (every run type of its project,
  controllers, the owner) appends a note — evidence, a finding, a remark — with `POST /tasks/:id/notes {text}`
  (`vibem task note <KEY> "<text>"`, `-` for stdin or `@file`; MCP `add_task_note`). A note is signed with the actor,
  the run and its mode and the time, redacted like other text, and never edited or deleted (it goes with its task);
  it does not change the task (no version bump, no conflict with the holder's edits). `GET /tasks/:id/notes` lists
  them newest first; `vibem task show` prints them all, `GET tasks/next` (`vibem next`, the run's next task) carries
  the newest 10 and the total, and the task drawer shows them with an "Add note" box for the owner. Audited as
  `task.note` (activity filter by actor). Runs write notes on others' tasks instead of editing them or asking the
  controller; the run prompt says so.
- **Follow-ups** (task VM-887, VM-803 T-followups): "do X once Y merged, was deployed or answered" without anyone being
  asked before. `POST /projects/:id/followups {title, description?, when, for?}` (`vibem followup "<X>" -d "<details>"
  --when merged:<KEY> | deployed:<KEY>[@<pipeline>] | answered:<inbox id> [--for dev|controller]`, MCP `add_followup`,
  capability `followup.create`, every role) files a task in `backlog` (label `followup`, its description names the
  trigger; any type, also from research/design runs, because it is always backlog) and a `followups` row (`waiting`).
  Triggers: `merged` — the task is `done` (done only after a test run verified its merged work, VM-529);
  `deployed:<KEY>` (VM-1954) — merged and the running master contains it: the build's commit (`build-info.json`) is
  looked up in each repo of the project in the master-side merge-scan cache (the merge branch fetched, the commit
  itself when the merge branch lacks it, e.g. a build of `main`), and the task's merge commit (`merged[repo].sha`,
  VM-1603) must be in its history; a task merged at run end (no merge commit recorded) needs a build of that repo
  made after the task was done. A project the master is not built from (no repo has the build's commit) keeps the
  pipeline meaning below with any pipeline; without a build stamp (sources) it never fires. A pipeline that promoted or
  published the change (nightly-promote, a pre-release) is not a deploy of the master. `deployed:<KEY>@<pipeline>` —
  merged and a run of `<pipeline>` (§17.45) that started after the task was done succeeded (VM-991: pipelines replaced
  environments); `@master` (when the project has no pipeline of that name) is the same as no `@`; `answered` — the inbox item has an answer, which is added to the
  follow-up as a task note. When it holds — checked at creation, on every event of the project and by a sweep every
  5 minutes (a master restart with a new build) — the row is `fired`, event `followup.fired`, and a `dev` follow-up
  goes `backlog` → `ready` (note "Follow-up fired: …"), while a `controller` one stays in the backlog with that note
  and the project controller gets a message (held for its usage limit like any) to do it and close the task (only
  while the task is still in the backlog). Nobody sends that message again, so when the controller cannot take it
  now — its session is queued or starting, asleep on a node that is away (VM-2226), or a fresh one is refused (no
  node) — it is held the same way and goes in once a controller session runs (`run.started`), a node connects or at the
  queue's next retry (VM-2018; also a chat follow-up's instruction, VM-1002, and a progress card's outcome). A follow-up that can no longer be acted on is `cancelled` (VM-1792/1793,
  event `followup.cancelled {followup, task, note}`): its own task was cancelled, done or deleted, or its trigger can
  never hold — the trigger task was cancelled or deleted, the inbox item is gone or closed without an answer (then its
  task stays in the backlog with a note "Follow-up cancelled: …"). Unknown
  tasks, items or pipelines, a cancelled task and `@<pipeline>` without `deployed` → 400. Deferred requests are
  follow-ups, not controller requests (run protocol, `vibem-protocol` skill).
- **Next-task selection** (`GET tasks/next?mode=`): status `ready`, all deps `done` (dev and test: `done` or `review`,
  task 532 — so work goes on and one test run verifies both — but a dependency in `review` counts only once its work
  is on the merge branch (VM-923): not while the run that did it is still active (its branch is merged when it ends;
  the same run asking is fine, its branch has the work), not while its run was lost and not salvaged yet (VM-529), and
  not while its branch waits for the conflict merge task it depends on (a merge task in `review` counts once its
  merge run ended). `next`'s explanation and a lane's idle reason name such a dependency as `review, waiting for its
  merge: <why>`; the test run's review queue applies the same rule; merge tasks still wait for `done`; for test work
  a `cancelled` dependency counts as met too — the task never moves again and the dependant's work is merged
  already —, except a cancelled merge task, whose branch did not merge (VM-2175)), requirements
  satisfiable on the
  current node, mode matches; order by priority, milestone order, `source=owner` first on ties, then age.
  Per mode (task 20): dev = `ready` tasks of any mode (VM-495: task `mode` no longer routes ready work; a run
  started for one ready `mode=test` task is a dev run); test = `review` tasks to verify only (VM-467: a test run may not
  start or complete a `ready` task, so none is offered, whatever its mode; a dev run takes it, a test run
  verifies it in review; when every review task is claimed by other test sessions the answer is empty); merge = `ready` merge tasks (merge tasks never go to dev runs; a merge task the merge run handed to
  `review` is verified by a test run like any other task, task 56). A missing dependency counts as
  not done; tasks without a milestone come after all milestones. Placement is a hook (all tasks placeable until M2).
- **Parent tasks** (task VM-108): a task with open subtasks (`parent_id` children not yet `cancelled` or at
  `review.complete_parent_on` — `done` by default, or `review`/`verified` with `review`) is a container. Next-task
  selection skips it (all modes), a run cannot `start` it, and `review`/`verify`/`done` of it answer 409
  `open_subtasks` `{action, subtasks[{id, key, status}]}` for every caller; a `reject` of it returns it to `ready`
  without counting an attempt. When its last live subtask settles, the master moves it (actor `system`, same
  transaction) to `done`, or to `review` when it has acceptance criteria of its own or parents complete on `review` —
  a test run then verifies it; grandparents follow. The same holds when its last open subtask leaves it — detached
  (`parent_id: null`), moved under another parent (VM-1312) or deleted (VM-2242; the note names it). A parent whose subtasks are all
  cancelled stays as it is.
  A parent in `review` or `verified` that gets an open subtask — one created or moved under it, or one reopened
  (e.g. a rejected subtask with `complete_parent_on: review`) — goes back to `ready` (actor `system`, event action
  `reopen_parent`, no attempt; its approval item is resolved; task VM-247), and returns through the rule above.
  Splitting a task therefore needs no `depends_on` from the parent to its subtasks.
- **Browser check of UI tasks** (task VM-161): browser checks are part of every test verification level (VM-1602),
  so a test run's `verify` of a UI task needs at least one `screenshot` artifact of that run linked to the
  task, else 409 `browser_check_missing` `{task, ui}`. A UI task is one with a label `ui`, `web`, `frontend` or
  `e2e`, or one named by a commit of a dev run of the project whose conventional-commit scope is one of these
  (`feat(web): … (KEY)`); the master keeps no file lists of run commits. `no_browser: true` with a reason in `note`
  lets the verify through; the history note reads `no browser check: <reason>`. The owner and controllers are not
  gated; a project without a web UI has no UI tasks. A test run's summary (its own or the generated one) gets a line
  `**UI checks:** in a browser <keys> · skipped <key (reason)> · not UI <keys>.` for the tasks it verified or
  rejected.
- **Extra verification checks** (task VM-1746, owner 2026-12-13): a task's `verification` field (set by the owner,
  controllers and runs: `vibem task add|set --verify <text>`, MCP, the task form) lists checks on top of the standard
  verification (project rules, verification level, path map), one per line. Empty: the run verifies the standard
  way and its prompt is unchanged. Filled: dev and test runs see it in their task block ("Verification (on top of the
  standard checks; report each one in the handoff…)"), the test queue and `vibem next`, and report each check in the
  handoff — done, or not possible and why. A test run's `verify` of such a task needs every check reported in the
  task's handoff or the verify note: the check repeated (whitespace, case and backticks aside) or all its anchors
  named (backticked parts, words that look like a path, file, command or measure — `scripts/cluster-it.sh`, `390`);
  else 409 `verification_unreported` `{task, missing}`. The owner, controllers and other run modes are not gated.
  The task drawer shows the field below the acceptance criteria.
- **Cross-project request**: `vibem request <project> …` creates a `request` task in the target project
  (`source: project:<from>`) and sets the calling task to `waiting` on it. When the request is `done`, its delivery
  note is attached and the waiting task returns to `ready`.

- **Released tasks** (task VM-128): when a run ends in a terminal state (succeeded, failed, stopped, lost, yielded,
  limited) every task it holds that is still `in_progress` (and no other active run holds) goes back to `ready`: the
  handoff and assumptions stay, a first line names the run that released it, `attempts + 1` only when the run failed
  (`task.updated` with `data.action: released`). An `idle` interactive session keeps its task (it resumes). With the
  scheduler on, the master also releases `in_progress` tasks no active run holds at startup and every 10 minutes
  (30-minute grace for tasks moved by hand). **Unmerged review work (VM-632):** a branch is merged only after a
  succeeded, stopped or limited run, so when a `dev` or `merge` run ends `lost` or `failed`, its tasks in `review`
  (held by no other active run, and not merged on review by that run — those are in the merge branch already and stay
  test work, VM-1789) also go back to `ready`, no attempt counted, with a first handoff line naming the run,
  why it ended and the branch it pushed, if any (`task.updated`, `data.action: released`, `from: review`). A merge task
  is then picked by the next merge run, whose merged branch unpauses the lanes as usual.

### 4.4 Milestone
`id, project_id, key (M0…), title, acceptance, order, status (open|done), checked ({at, by, note} | null)`. Done when
all its tasks are done and a test run checked the milestone acceptance (task 21): the status is derived — recomputed
whenever a task of the milestone changes or a check is recorded (cancelled tasks don't count; new work or a failed
check reopens it; changed acceptance criteria clear the check). Events `milestone.created|updated|deleted|checked|
done|reopened`.

### 4.5 Inbox item
```
id, project_id (null = global), type (question|decision|approval|blocked|owner_task|health|proposal|assumption|limit|node|update),
title, context (markdown), options [{key,label,description}], default_option, recommended_option, group_key,
urgency (low|normal|urgent), blocking (bool), task_ids[], run_id, status (open|answered|resolved|expired),
answer {option,text,by,at}, thread (messages), created_by, created_at
```
- **Grouping** (task VM-929): reads add `project {id, slug, name}` and `tasks [{id, key, title, status}]`. The web inbox
  groups items by project (global ones under *Platform*), then by their first task (*Not tied to a task* without one),
  most urgent first (urgent → blocking → soonest auto-answer → oldest; groups rank by their best item; *Oldest* /
  *Newest first* as options). *Needs me* = question, decision, approval, owner check, proposal, blocked, limit; *FYI* =
  agent decisions, health, node, updates, digest. View, type, project, status and sort live in the URL
  (`?view=needs|fyi&type=…&project=<slug>&status=answered|archive&sort=oldest|newest`); `?item=<id>` opens its groups
  with the card expanded, lifting a filter that hides it.
- **One-click answers** (task VM-930): every open card in the web list carries its answer controls — lettered option
  buttons (the recommended option, else the default, marked ★; the default gets its own badge when it differs),
  Approve / Reject…, Done / Failed…, OK / Change…, Done / Declined… — and a foot line with what applies on its own and
  when ("default A · auto-answers in 38 min", yellow under an hour). A click answers at once in the UI; the browser
  holds the answer for a 5 s undo window (Undo on the card and in a toast) and only then sends `POST
  /inbox/:id/answer`, so a taken-back answer never reaches the master or a run (leaving the page sends what is held).
  "Add note" adds a text to the next click; "…" options ask for a reason in the card first. Keys on desktop (no text
  field focused): `j`/`k` move between cards, `1`–`9` pick an option of the focused card, `r` the recommended one, `a`
  Approve / Done / OK (twice within 2 s on gated approvals and owner checks), `u` undo.
- **Stale items** (task VM-934): an open item nobody needs any more is marked by the inbox sweep (`stale_reason`,
  `stale_at`): every linked task is done or cancelled; no linked task and the run that asked ended (not idle
  controller/chat sessions, not controller requests, not approvals whose gate has a `gate_hooks` entry: approving
  them still calls the hook, VM-1807); or a question/decision repeats one answered in the project.
  The mark goes away with the reason (a task reopened). `inbox.stale: auto` (default) resolves them with a note
  `inbox.stale_resolve_minutes` (default 60) after the mark, `mark` keeps them; the inbox header shows "N stale ·
  Clear" (`POST /inbox/stale/clear`), cards are dashed with the reason. System items never go stale.
- **Items naming items** (task VM-1074): an item whose title or context names other inbox items by id (a full id, or
  a prefix of at least 10 characters cut with `…` that names one item of the project) carries `refs[]` on every read
  — each named item's status and answer as they are now; the card shows them as chips ("answered b (One shared secret)
  · owner", "still open"), `vibem inbox show` as lines. A run or controller creating an item or an owner check
  (`wait-owner`) that asks the owner to answer an item that is no longer open gets 409 `already_answered` with that
  answer. Owner checks list the acceptance criteria of the task's cancelled subtasks under "Dropped with cancelled
  subtasks" with the cancel reason, so they never read as pending on the owner.
- **Bulk actions** (task VM-933): *Select* (or `x` on a focused card) turns on selection mode: checkboxes on cards,
  task groups and project heads (a head selects its visible cards), and a **Select ▾** menu (all visible, all FYI,
  with a recommended option, stale, one type). The bar names the selection per type and offers *Accept recommended ·
  n*, *Acknowledge · n*, *Resolve…* and *Discuss together*, each with the count it applies to. A confirmation lists
  per type what happens (the options it picks) and what is skipped and why. After it the cards show as answered with
  Undo and a toast offers Undo for the whole batch; `POST /inbox/bulk` goes out only after the **10 s** undo window
  (VM-1055; single answers wait 5 s). Undo sends nothing, a card's own Undo takes it out of the batch, and leaving the
  page sends what is held at once (a keepalive request on page hide). The result says how many were applied, skipped
  and failed (Retry for failures). *Acknowledge* takes agent decisions
  (OK), health (Got it), digests and updates; *Accept recommended* answers questions, decisions and agent decisions
  with the recommended option, else the default; *Resolve…* asks for one reason (needed for gated approvals and owner
  checks); *Discuss together* sends the items of each project to its controller in one message. **Gated approvals and
  owner checks are never approved or accepted in bulk**, only resolved with a reason; proposals and blocked items are
  skipped by *Accept recommended*. Each item is applied and audited on its own, plus one `inbox.bulk` event; `vibem
  inbox bulk <ack|accept|resolve|discuss>` does the same from the CLI (and MCP `bulk_inbox_items`).
- **Phone gestures** (task VM-935): on touch screens a card swipes. Right = the recommended option (else the default),
  OK on agent decisions, Approve / Done on two-way cards, Got it on health, Mark read on digests — held for Undo like a
  tap; left = the negative option (Decline…, Reject…, Failed…, Change…), which opens the reason sheet. A swipe arms at
  40 % of the card's width; vertical moves scroll. **Gated approvals and owner checks are never answered by a swipe**:
  a right swipe opens the card; cards without a one-tap answer (no recommendation or default, secrets, re-logins,
  nodes) open too. A long press (0.5 s) starts selection mode with the card selected; on phones the bulk bar sits in
  place of the tab bar. Notification taps: the service worker asks an open window to route to the item's link
  (`/inbox?item=<id>`) in place, without a reload (the card opens expanded in its project and task group); a window
  that does not answer within a second is navigated, and with no window a new one opens.
- **One question per card** (owner request, task VM-927): a `question`/`decision` holds exactly one question with its
  own options (that answer that question), default and recommendation (`recommended_option`). `POST /inbox` refuses
  items that pack several (Q1/Q2 markers, numbered questions, options keyed per question) with a message to split
  them. Related questions of one run share a `group_key` (task key plus a short topic, `VM-823-ai-setup`): the inbox
  lists them under one collapsible head ("3 questions · VM-823-ai-setup", "1 of 3 answered"), each is answered,
  defaulted and auto-resolved on its own, and a task blocked by several of them is unblocked by the last answer. A
  run waits for a whole group with `vibem inbox wait --group <id>`; the live answer it gets for each question names
  the group's open rest. The morning digest counts questions (one line per group with its count, linking
  `/inbox?group=<id>`). Prompts and skills of runs and controllers carry the rule.
- Agents create items via `vibem ask` (question), `vibem propose` (proposal), `vibem approve-request` (approval for gated
  actions); the runtime creates `blocked`, `limit`, `node` items.
- **Updates** (task VM-486): type `update` ("Updates", blue — information, never a problem). One open **digest**
  (`dedup_key` `updates`, low urgency) lists every available update: tool versions the scheduled check offers (policy
  `notify`, from the newest succeeded `tool_update` job per node, minus versions installed by hand since) and per node
  pending OS updates, a reboot and a node agent older than the master (heartbeats; not for a node cordoned for a
  protocol mismatch, which stays a problem). Each line has its command; it is announced once (like a non-blocking
  question), later checks change its title/text silently, it resolves itself when nothing is due. "Update all"
  (`POST /updates/apply`) queues `tool_update` jobs with `apply` on the connected nodes with offers (the offered
  versions install like policy `auto`, smoke-tested). Successful automatic updates (tool policy `auto`, node
  auto-update) are lines of one already-resolved item per day (`updates-applied:<YYYY-MM-DD>`, "Updated claude
  2.1.333 → 2.1.334 on pi, steamdeck", event `updates.applied`, no push). Failures — a failed tool update, a failed
  auto-update, format drift, a failed preinstall — stay `health` items. At start the master folds the open per-tool
  (`tool-update:*`) and per-node (`node-updates:*`) health items of older versions into the digest.
- **Notices** (task VM-882): type `notice` ("notice", blue — information). A heads-up or information from a run, a
  controller or the owner that nobody has to act on: `vibem notice "<text>" [--lane <L>] [--task <KEY>]…` (`POST
  /projects/:id/notices`, MCP `add_notice`, capability `notice.create`, every role). Low urgency, not blocking, one
  option OK (the default); it resolves itself after 7 days (`NOTICE_TTL_DAYS`, resolved, not `expired`). It is never
  sent into a controller session, pushes nothing, is an FYI type in the inbox (never under "Needs you") and does not
  count as the run having asked (§16 "Needs you" check). Not creatable through `POST /inbox`. `--task`: the tasks are
  linked and the text is added to each as a task note (`Heads-up from <mode> run <id>: …`). `--lane` (an open lane,
  `dedup_key` `notice-lane:<lane id>`): the run context of the lane's dev runs lists it under "Heads-ups for lane <K>"
  until a run of the lane is merged (`run.merged` after the notice). Events `notice.created` (audit) and
  `inbox.created`. Heads-ups and information are notices, not controller requests (the run protocol says so).
- **Morning digest** (task VM-200): type `digest` ("morning digest", blue — information). Once a day (not on the day
  of the owner setup, VM-1854), built by code
  from stored state (event log, tasks, inbox, usage; no provider usage, so it works while limits or the controller are
  down): one **global** item with a section per project — tasks done, branches merged into their merge branch, merge
  conflicts and failures, failed or limited runs (not chats), finished milestones — then what waits for the owner
  (open questions, decisions, approvals, owner checks, proposals, blocked/limit/node items by type with links; blocked
  tasks), system changes (account limits and invalid logins, nodes offline and back, new health items) and the
  provider spend of the period, as flat markdown with links into the UI; and per project the run → controller requests
  of the last 7 days by cause next to the 7 days before (task VM-888; requests from before causes were stored count as
  "no cause"; never news on its own). It covers the time since the previous digest
  (the first: 24 h). Created at `notifications.digest` (owner timezone) once the quiet hours are over; with no digest
  time, or one inside the quiet hours, when they end; neither a digest time nor quiet hours = none. A master that was
  down at that minute catches up later the same day; one per local day (`dedup_key` `digest:<YYYY-MM-DD>`). Nothing
  happened = no item (open items alone are not news). Low urgency, not blocking, option `read` (the default); it
  resolves itself after 24 h (`auto_resolve_at`; resolved, not expired) and a new digest resolves the previous unread
  one. `notifications.digest_inbox: false` turns it off (only the push digest of task 87 remains).
- **Weekly report per project** (task VM-1778): once a week each active project (status `active`, not internal, not
  in the trash, not dormant) gets one inbox item of type `report` in plain language, built by code from its tasks,
  milestones, artifacts, usage, memory and inbox (no provider usage): **Done** — tasks finished in the 7 days before,
  grouped by milestone in milestone order with its progress (finished milestones marked), tasks without one last;
  **Next** — the next open milestone with its progress, tasks in progress, in review, then ready by priority; **Stuck**
  — blocked tasks with why (the open blocked item or question on them, else the first handoff line), waiting tasks with
  what they wait on, tasks their run profile holds back (`run_wait`), and how many of the project's items wait for the
  owner; **Spend** — the project's provider cost of the week against the week before with the change in percent
  (tokens when the usage has no price); **Decisions** — memory decisions added in the week; **Screenshots** — the UI
  shots (task VM-1777 names, the test run's or the dev run's after shot, desktop first, one per task and screen, at
  most 8) of the done tasks as artifact links the inbox shows as thumbnails. Due at `notifications.weekly_report.day`
  and `.time` (owner timezone); inside the quiet hours it waits until they end; a master down at that minute catches up
  later the same day; one per project and report day (`dedup_key` `report:<project id>:<YYYY-MM-DD>`). A project with
  nothing done, decided, spent or stuck gets none. Low urgency, option `read` (the default); resolves itself after 7
  days and the project's next report resolves the previous unread one. A calm push deep-links to it on the channels of
  the `digest` route. `notifications.weekly_report.enabled: false` turns it off; in a project layer for that project
  only (day and time are read from the global layer). `notifications.weekly_report.summary: controller` (task VM-1939,
  default `off`; a project layer may set it) also sends the report into the project controller's session (through
  its delivery; skipped, not held, while the controller is at its usage limit: `controllerSend` `skip_if_limited`,
  messages held already stay held) with the ask to add two or three plain sentences to the item with
  `vibem inbox say <id>`; one controller turn per project and week, nothing when off.
- **Update packages** (task VM-489): one owner action per node (node page, Nodes list per node and "all nodes"; `POST
  /nodes/:id/packages/update`, `POST /nodes/packages/update`, `vibem node update-packages`) — a `packages_update` job
  that runs the `tool_update` step with `apply` (catalog tools to their latest versions, smoke-tested, previous kept,
  `manual` tools stay) and the `package_sync` step (Nix profiles converged to the cluster revision). Running sessions
  keep their versions, so nothing waits for runs. OS packages are only listed (what the node reports pending); applying
  them is the approved plan of `POST /nodes/:id/update` (§17.36). The job result (`PackagesUpdateResult`) is the node
  page's summary card; what changed joins the day's `updates-applied` item, failures stay `health` items, event
  `node.packages_updated` (node activity).
- **Owner checks** (task VM-113): an acceptance criterion a run cannot check (host, hardware, the owner's eyes) — after
  trying what the run has — becomes `vibem task wait-owner <KEY> -m "<steps>" --verified-in <place> (--evidence "<ref>"
  | --reason "<why>") --left "<what is left>" [--verified "<what was checked>"]` (`POST /tasks/:id/wait-owner`, from
  in_progress or review): an `owner_task` item "Owner check needed: <key> <title>" with the steps, options
  `done`/`failed`, linked to the task; the task goes to `waiting` with `waiting_on` = the item
  (test runs skip it: it is not in review). Answering **done** finishes the task, anything else rejects it (back to
  `ready`, attempts + 1, the owner's note in the handoff); the item resolves. Dev and test prompts carry the rule.
  An owner check is for what Docker (incl. foreign architectures under QEMU) cannot verify: physical devices/GPU, the owner's
  devices/browser/push, a real separate machine over the real network, owner-only credentials, host-only scripts.
  *Run evidence first* (task VM-1662): the check carries where the run verified it before asking — `verified_in`
  `docker` (containers in the run, foreign architectures under QEMU), `test_machine` (a throwaway test machine,
  §17.43), `fixtures` (recorded fixtures or fakes) with an `evidence` reference (artifact id, run id and log lines,
  test file), or `none` with a `reason` — and `left_for_owner` (real hardware, devices, credentials). Without them the
  call is refused (400 with a hint). The item gets a `## Evidence` section; the card shows it above the steps as
  "Verified in a test machine; left: real Pi" (`none`: "Not verified in a run", flagged) with the reference or reason.
  Measure: owner checks answered `failed` per window, by place (cycle stats `owner_checks`, "Cycle measures";
  the Runs tab's work cycle card, `vibem cycle stats`), the target under 5 %.
  *Controller first* (task VM-1761, `inbox.owner_checks`, per project): `controller_first` (default) classifies each
  owner check a run raises from its title, steps and "left for the owner" line (not from what the run already
  verified): words for the owner's device (phone, tablet, PWA, push to their phone), a browser login (OAuth, 2FA,
  signing in to their account), their credentials (their/production tokens, passwords, keys), real hardware (Pi, USB,
  GPU, physical), their own eyes or their mail/chat keep it with the owner (thread note "Kept for the owner: needs
  …"). Any other check is the controller's: created with `handled_by` = `controller:<project id>` and `handled_at`
  (thread note "Sent to the Controller…"), so it pushes nothing and is not in "Needs you", and sent to the project
  controller (the global controller for a project in the trash) with the check, its task, run and branches and how
  to answer — through the skill `owner-checks`, with fixtures, Docker, test machines, CI logs and the API. Its answer
  needs evidence like any controller answer (§17.24 rules, ≥ 40 characters); Done finishes the task, Failed rejects
  it, and the owner gets a `notice` "Controller did the owner check: <key> <title> — Done|Failed" with the evidence
  (linked to the task, no push). It goes back to the owner — `handled_by` cleared, the reason in the thread
  ("Handed back to you by the Controller: …"), announced again as `inbox.created` so it pushes — when the controller
  says `vibem inbox say <id> "needs the owner: <why>"`, when no controller session can take it, and when nobody
  answered within 24 h (the inbox sweep). Checks the owner or a controller raise themselves are not classified.
  `owner` = always the owner: nothing is classified and **Take this check** is refused (409) for the project's checks;
  `off` = nothing is classified (every check is the owner's; Take this check in danger mode still works).
  Tests: `packages/master/test/owner-check-route.test.ts`, `packages/master/src/inbox/owner-check-router.test.ts`.
  In the inbox (task VM-139) the item's steps show as a checklist (ticks kept in the browser, per item) with what the
  run already verified, and two buttons — **Done — it works** and **Failed**, which needs a note of what was seen;
  Discuss opens the controller. These items get no one-tap quick options in the list.
  *The build* (task VM-276): `wait-owner` from a running run makes the master push the run branch at once (push on
  demand, VM-154; one retry after its rate limit) and write a `## How to get this build` section into the item before
  the answer hint — per repo the branch, commit and commit count, and commands that test it in a throwaway worktree
  (`git fetch origin <branch> && git worktree add --detach /tmp/<key>-<repo> FETCH_HEAD`, …, `git worktree remove`)
  without touching the owner's checkout; no commits on the branch → "test `<merge_to>` as it is"; a failed push says
  so (the item is still created) and the run is steered to commit and `vibem run push`. When the run's branch is
  merged (`run.merged`), the section becomes "Now in `<base>` at `<sha>`" (event `inbox.updated`). The inbox shows it
  as its own block with a **Copy** button for the commands. Run prompts: commit before `wait-owner`; steps refer to
  that build, not to "a main that includes …".
- **Live answers** (task VM-141): when the owner answers an item, running work runs (dev, test, merge) that hold a
  linked task, asked the item themselves, or — test runs — have a linked task in their review queue are steered with
  the answer (`run.steer`: live input for Claude, queued for Codex; recorded in the transcript), and an item a
  controller created posts the answer into that controller's open session (running: next turn; idle: resumed; none
  open: nothing starts). Only the owner's own answers travel — not auto-resolved defaults, not controller answers, not
  approvals of gated actions (their runs poll `approve-request`).
- **Stuck in review** (task VM-138): code, not an LLM, watches the review queue (every 10 minutes with the scheduler).
  A task that waits in `review` longer than `review.stale_after_hours` (default 6, null = off; from its latest move to
  review), or that two test runs held or acted on and ended without verifying or rejecting it, raises one `health`
  item "Stuck in review: <key> <title>" (low urgency, linked to the task) with the reason, the test runs and its last
  handoff. One item per review episode (`dedup_key` `review-stuck:<task>:<seq>`), so restarts never duplicate it; it
  resolves when the task leaves review. Parents with open subtasks are never stuck (they complete on their own): they
  are skipped and an earlier item of theirs is resolved (task VM-247).
- **Non-blocking questions**: the agent records its default as an assumption and continues; the answer later either
  confirms it (auto-resolve) or creates a follow-up task.
- **Agent decisions** (task VM-97): every `vibem assume <KEY> "<text>"` (CLI, MCP, `POST /tasks/:id/assumptions`)
  records the assumption on the task **and** raises an `assumption` item — "agent decision" in the UI — with urgency
  `low`, linked to the task and the run, title = the first line of the text, context = the text and the task. Options
  **OK** (`ok`, the default) and **Change** (`change`, with a text saying what instead); **Discuss** opens the project
  controller with the item, like any item. OK resolves it (the task's assumption becomes `Answered: … (OK by the
  owner)`); a text with OK is a comment — kept in that line (`OK by the owner: <comment>`) and in the item thread, no
  task (VM-254); Change (with or without a text), or a text with no option at all, records the answer and creates a
  "Revisit assumption: <title>" task (chore, P1, label `assumption`) naming the original task. Unanswered it auto-confirms after
  `inbox.auto_resolve_minutes.assumption` (default 2880 = 48 h, per project override, null = never; §17.24): status
  `expired`, `answer.by = auto`, still changeable from the archive. Agent decisions sort after every other open item,
  push only through `notifications.routes.inbox_assumption` (no channel by default: inbox and digest only), are never
  blocking and cannot be created through `POST /inbox`. The inbox has an "Agent decisions" filter; the task drawer
  shows each assumption's item state (open / OK / changed / auto). Assumptions recorded before VM-97 got no item (no
  backfill: the owner had already accepted the three open ones, VM-44/47/67, on 2026-11-29).
  **Cards only for risky ones** (task VM-1621, VM-1594: 153 cards on prod, nearly all auto-confirmed unread): setting
  `inbox.assumption_cards` (`risky_only` default, `all`, `off`; per project). With `risky_only` only an assumption
  the run marks `vibem assume … --risky` (`{risky: true}`: risky or hard to undo) is an open card as above; `all`
  makes one for each, `off` for none. The others get the same item recorded already confirmed — status `expired`,
  OK by `auto`, no auto-resolve time, a thread line saying why, no `inbox.created` (nobody is notified) — so they sit
  in the Archive where Change still works; the task's assumption reads `Answered: <text> (inbox <id>; recorded
  without a card)`. The morning digest lists the period's agent decisions per project (cards or not, "Agent decisions
  (confirmed unless you change them)"), and they are news on their own.
- **Blocking**: linked tasks → `blocked`; answering moves them back to `ready` and the answer is injected into the
  next run's context.
- "Discuss" opens the project controller with the item in context; the controller may answer on the owner's behalf
  only if the owner tells it to.
- Answered by click (option) or text; one tap from a phone.
- **Items of a project that is gone** (task VM-677): the trash freeze does not apply to `/inbox/:id…` — the owner can
  still read, answer, resolve, mute, acknowledge, message and discuss an item whose project is archived, in the trash
  or no longer exists. Answering such an item records the answer and resolves it, with no task change and no follow-up
  task; Discuss of a trashed or missing project goes to the global controller. The UI shows the project as
  "<name> (archived)" or "(deleted)". At start the master resolves the open items of projects already archived,
  trashed or gone (the same note), so items left open before VM-677 leave the inbox.

### 4.6 Run
```
id, project_id, mode (dev|test|merge|controller|chat|research), node_id, account_id, provider, model, effort, image_digest,
status (queued|starting|running|succeeded|failed|stopped|lost|yielded|limited|idle — a resumable controller/chat session, task 360), reason, task_ids[], started_at,
created_at (queue order), ended_at, usage {input,output,cache_read,cache_write,cost_usd, live? (VM-938)}, branches {repo: branch}, commits[], progress (bool),
transcript_ref, session_ref (provider session id, for resume), context_tokens / context_window (current context and the model's window, task VM-78), takeover (bool)
```

### 4.7 Node
`id, name, arch, status (ready|cordoned|draining|unreachable), cordon_reason, labels {}, taints [], capacity {max_runs,
min_free_ram_mb, max_temp_c}, allocatable {…} (§4.7.1), work_windows [], last_heartbeat (json), vibem_version, devices[],
gpus[]`.
*Role (task VM-794):* computed on read, not stored — `master+node` for the in-process node of a `VIBEM_ROLE=master+node`
master (its heartbeat's `agent_memory.with_master`), `node` for every other node; the Nodes table shows it in a Role
column beside the hardware line (arch · cores · RAM) under the name.
*Cordon reasons (task VM-450):* `cordon_reason` says who cordoned a node and so who lifts it — `protocol_mismatch` (the
master, on an incompatible hello; lifted by the next compatible hello), `owner` (`POST /nodes/:id/cordon`, `vibem node
cordon`; survives reconnects and mismatches), `drain`, `auto_update`, `update_plan` and `image_update` (the `node.update` job, VM-448): lifted by
that update when it ends, also when the node is offline then. An update cordon nothing owns any more is lifted by the
master (VM-2260): at its start `update_plan`, and `image_update` without a queued or running job, the latter also with
every auto-update tick. A `node.update` job that a master shutdown queued again keeps its cordon and waits up to 10 min
for its node to reconnect;
null when not cordoned (any other status clears it). `POST /nodes/:id/uncordon` (`vibem node uncordon`, the node page's
Uncordon button; owner and global controller) lifts any cordon or drain; an incompatible node is cordoned again on its
next hello. Cordons from before the reason existed count as `protocol_mismatch` (migration 0077).
*Drain (task VM-5):* `POST /nodes/:id/drain` (`vibem node drain [--wait <s>]`, the node page's Drain… button; owner and
global controller) stops new runs and lets the active (queued/starting/running) ones finish: `draining` while any is
left, then `cordoned` with `cordon_reason: drain` (at once on an empty node; else on the next drain call or the 10 s
sweep), so the node stays empty until uncordoned. Uncordon ends a drain in progress. An offline node holds the drain
like an owner's cordon (VM-557), and a draining node that goes offline keeps it: either comes back `cordoned` (drain).
`?finish=1` (`--finish`, the dialog's "Finish tasks and drain", VM-1713) also asks each running task run on it to
"Finish and stop" (§17.19): finish its current task, take no new one, end; `vibem node update <node> --drain` (body
`finish`) does the same while the update job drains the node.
*Offline nodes (task VM-557):* cordoning an `unreachable` node keeps it `unreachable` with `cordon_reason: owner` (the
cordon is held), so its "Node is offline" item stays open and no "recovered" is logged; when it is back (hello or
heartbeat) it comes back `cordoned` instead of `ready`. Uncordoning one clears the held cordon and leaves it offline;
uncordoning a cordoned node whose heartbeat is stale (older than the sweep's limit, or none, not connected and not
joined or greeted within that limit either — a fresh node between its join and its first heartbeat is not offline,
VM-715) makes it `unreachable`, not `ready`; the sweep uses the same rule. A node cordoned by the owner or a drain
(its active runs go on) that goes silent is swept to `unreachable` like a ready one, keeping its `cordon_reason`, so
its runs are lost after the grace (VM-4) and it comes back `cordoned` (VM-1278). The master's own cordons
(`protocol_mismatch`, node updates) are not swept: a mismatched node reconnects without heartbeats, an updating one
restarts.
*Problems (task VM-469):* `GET /nodes(/:id)` carry `problems[]` — what is wrong with the node, most serious first,
derived on read (protocol mismatch, offline/never connected, a cordon by its reason, draining, Docker unavailable,
disk low/full, too hot, an update available), each with a short title, what it means, since when and a direct fix
(Uncordon). The Nodes list shows the first under the state pill, the node page a Problems card, `vibem node ls` the
first and `vibem node show` all of them. The node's own log (VM-470) is separate.
*Removal (tasks VM-274/VM-275):* the owner removes a node confirmed by its name (`DELETE /nodes/:id`, `vibem node rm`,
"Remove node…"): token revoked, record deleted, channel closed; refused while it is online with active runs. By default
the machine keeps its data and the node process. *Wipe the machine* (`?wipe=true`, protocol 33 `node.remove`): the
online node answers its plan first, then — once the master hung up — kills its runs and reaps their containers, deletes
its data dir's contents (workspaces, accounts, caches, tools), its config and spool, and removes its own container with
its `vibem-*` named volumes (a short-lived helper of the node image, Docker socket only, waits for the container to go
and deletes them; other volumes stay). A native install stops and exits (its service unit stays to disable). An offline,
older or built-in node is removed keeping its data, and the answer's `notes` say what stays (also a compose project and
Docker images); the dialog shows them before it closes. Removing a node resolves its open `health` and `node` inbox
items (offline, tool failures, memory, provisioning and smoke reports; the provisioning report carries the node's id)
with "Resolved: node removed"; its questions and approvals stay (task VM-326).

#### 4.7.0 Node settings (task VM-134, owner 2026-11-29)
Every resource, runtime, scheduling and maintenance knob of a node is one entry of the shared catalog
`NODE_SETTINGS` (`packages/shared/src/schemas/node-settings-meta.ts`): key, group, type, bounds/options, default,
description and when it applies. The catalog drives the node page's **Settings** card (groups Resources, Runtime,
Scheduling, Maintenance; per knob description, effective value, default, a `set` marker and an edit dialog with
"Reset to default"), `vibem node set <node> --set key=value` (its `--help` lists every key with its default),
`vibem node settings <node>` and `PATCH /nodes/:id {settings: {key: value|null}}`. Keys with a node field of their own
keep it (`reserve.*`, `allocatable.*`, `per_run_max.*` → `resources`; `max_runs`, `min_free_ram_mb`, `max_temp_c` →
`capacity`; `labels`, `taints`, `work_windows`; `status` changes only with cordon/uncordon/drain); every other key
lives in the node's flat `settings` map (absent = default). `Node.effective_settings` holds the effective value of
every key. Values are checked against the catalog, the detected totals and the node's own ceilings (per-run default
≤ per-run max, Docker-in-run cap ≤ allocatable memory, image/cache budgets ≤ the disk budget, GC target < threshold;
400 otherwise). Every change is audited as `node.updated {node_id, fields[], changes {key: {from, to}}}`.

**Node settings are a ceiling**: project/config values above them are capped for the node's runs with a note —
never a silent wait. Resources at placement (`Run.resources.notes`); everything else when the master builds
`run.start` (`stamps.node_caps` and a `warn` line in the run log):

| Key | Effect |
| --- | --- |
| `per_run_default.cpus/memory_mb` | limit of a run whose project sets none (null = per-run max), never above the per-run max |
| `runs.swap_mb` (0) | swap on top of the memory limit (Docker `MemorySwap`, systemd `MemorySwapMax`) |
| `runs.cpu_shares` (256), `runs.memory_high_pct` (95, 100 = off), `runs.oom_score_adj` (800) | run pressure settings of §4.7.1 |
| `max_runs_per_mode.<dev\|test\|merge\|controller\|chat\|terminal>` | active runs (open workspace terminals) of a mode; null = none of its own |
| `max_load_per_core` (1.5) | no new runs while the 1-minute load average is above this many per core (VM-1042); held for 2 min, the node halves its newest run's CPU limit until the load drops (VM-1048); 0 = off |
| `thermal_policy` (throttle) | `throttle` = no new runs + half CPU (task VM-3); `refuse` = no new runs; `off` = ignore temperature and throttling |
| `disk.gc_threshold_pct` (90), `disk.gc_target_pct` (80), `disk.host_floor_pct` (10), `disk.images_budget_gb`, `disk.caches_budget_gb` | disk pressure (`pressure_reasons`), GC target, host floor |
| `runtime.allowed_runtimes`, `runtime.allowed_modes` | placement refuses other runs (and workspace terminals) naming the setting |
| `runtime.run_image` | image of agent runs on the node (`run.start.image`) |
| `runtime.docker_in_run` (true), `runtime.docker_in_run_max_mb` | drop / cap Docker-in-run |
| `runtime.run_image_ttl_hours` (72) | images a run built and labelled `vibem.keep=true` are removed this long after the run ended, when unused (VM-884) |
| `runtime.network_ceiling` (full) | a wider network policy is narrowed (full > allowlist > none); such a node takes no host runs |
| `runtime.dns`, `runtime.extra_hosts` | Docker `Dns`, `ExtraHosts` of run containers |
| `runtime.devices`, `runtime.gpus` (true) | host devices / GPUs are not passed into runs |
| `runtime.allow_full_access` (false) | owner-only: full-access projects' runs may come here (§3.4, task VM-36) |
| `preferred_projects` | +8 in placement for runs of those projects |
| `maintenance.prune_window` | once a day inside the window (owner time zone) the master queues an applied `docker.prune` (containers + images, no volumes) |
| `maintenance.auto_update` (follow_master) | the node updates itself to its channel's target: `follow_master` as soon as it has no active runs (VM-1593), `latest`/`stable` when idle, in its window (VM-199, below); `off` = only by hand |

*Auto-update target (task VM-438, part A of VM-199):* nodes and the master carry a build stamp (`dist/build-info.json`:
version, commit, dirty, `release` = the commit is tagged `v<version>`); the node's hello sends `build_commit`
(protocol 33, additive). `GET /nodes[/:id]` adds `auto_update {channel, current {version, commit}, target {version,
commit, image} | null, update_available, reason}`: `latest` targets the master's own build, `stable` the same only when
it is a release; the target image is the published ref the master runs itself (`VIBEM_IMAGE`, e.g.
`ghcr.io/vibemachine-hq/vibemachine:v0.5.1@sha256:…`, VM-1581); no target while the master runs from sources or a
local (unpublished) build (reason `local_build`: nodes are updated with the deploy scripts). An update is available
when the connected node's version or commit differs (an unknown commit counts as different). `vibem node show` prints
it.
*Node self-update (task VM-439, part B):* `node.self_update {image, registry credentials}` (protocol 33; credentials empty since VM-1581: anonymous pull; the master's
`NodeService.selfUpdate`, driven by the trigger of VM-440). A containerised node pulls the image, then starts a helper
container of the new image (Docker socket only, no network, no capabilities, 64 MB, auto-removed) and answers. The
helper renames the node container aside (`<name>-old`), stops it, creates `<name>` on the new image with the same
settings — env, labels, command, user, mounts and volumes (the node token in `vibem-node-data` carries over), restart
policy, limits, networks, minus what the old image set so the new image's defaults apply — starts it and, after a
settle time (20 s), removes the old one only if the new one still runs without restarts; otherwise it removes the new
one and renames and starts the old one (rollback). Native installs answer `unsupported`; the same image `up_to_date`.
*Applying it (task VM-440, part C):* every minute the master checks ready, connected nodes whose state has an update
available: one without queued/starting/running runs, inside its `maintenance.prune_window` (when set, else its work
windows; none = any time, owner time zone) is cordoned and sent `node.self_update` with the master's published image refs (anonymous pull, VM-1581;
a master on a local build does nothing and says so as the reason); at most one attempt per target build per
6 h. Back on the target build (its hello) → uncordoned, event `node.auto_update.finished`, health item resolved. A
refusal, or not back within 10 min (the helper rolled back, or the node is down) → uncordoned, the old version keeps
running, event `node.auto_update.failed` and the health item `node-auto-update:<node>` with the reason. `auto_update`
carries `in_progress {version, commit, since}` meanwhile; the node header shows `auto-update <channel> · up to date |
<build> available | updating to <build> | no target yet` (the reason as tooltip).
*Following the master (task VM-1593):* `follow_master` is the default channel of every node (new and existing; a
node set to `off`, `latest` or `stable` keeps its setting). Its target is the master's own build like `latest`, but
the trigger is the manual update's job: as soon as the target differs, the master queues `node.update` (params `auto:
true`, `target_commit`, created by `system`) at any time of day — no window. The job drains the node (cordoned
`image_update`: no new runs; it waits up to 6 h for its active runs, not for those the node re-adopts after its
restart, VM-1661), pulls the master's published images, swaps the
container, smoke-tests it and restores the old container on failure, exactly as by hand. A success is a line of the
updates digest (no inbox item); a failure is one item per node and build ("Automatic update of <node> to <version>
failed", the job and the reason). The build an automatic or manual job aimed at (`target_commit`) and failed is not
queued again by itself: the next attempt comes with a new master build, or someone updates the node by hand. While
the job runs, `auto_update.in_progress` is the job (since it was queued); after a failure the state has no update
available and the reason names the job. A node about to update itself has neither the `behind_master` problem nor the
update banner/pill (`updatesItself` in `@vibem/shared`); both come back when it is `off`, its update failed, or its
job has waited over 2 h for active runs (`FOLLOW_MASTER_WAIT_MS`). A master on a local build has no target (the
reason says so), so nothing updates by itself. A node the master refused for its protocol (cordoned
`protocol_mismatch`, not connected) gets the job too (VM-2320): it is offered the update on its next connect, as by hand
(below). This needs a refused hello since the master's start. A refused node with another cordon (the owner's) or
channel (`latest`, `stable`, `off`) is updated by hand.
*Manual update (task VM-448, the update part of VM-5):* `POST /nodes/:id/image-update` / `vibem node update <node>`
[--force] [--wait] (UI: VM-464) moves a node to the master's own image as a job `node.update`. Offered (`Node.update`)
when the node's protocol, version or build commit differs from the master's, when the master refused it for a
protocol mismatch, or when it lacks the master's run image (`VIBEM_RUN_IMAGE`, from its inventory); `force` updates
anyway. The master's in-process node is never updated (`hello.capabilities.in_process`: a no-op job). Images (VM-1581):
the published refs the master runs itself, `VIBEM_IMAGE` and `VIBEM_RUN_IMAGE` (GHCR, digest-pinned, multi-arch,
pulled anonymously); nothing is looked up or built in a registry. A master on a local (unpublished) build answers 409
`local_build` ("this master runs a local build … nodes are updated with the deploy scripts") and builds nothing. The node is cordoned and its active runs awaited (`force` does not wait; up to 6 h) — except the runs its heartbeat lists as `adoptable_runs` (VM-1661: Docker runs the restarted node re-adopts, §6.1 step 4), which go on across the update; only runs the node cannot re-adopt (an attached browser session, an interactive session
without a stdin relay, the macOS host runtime, older nodes) are still drained. A connected node
gets `node.self_update` with the run image as well (pulled and tagged `VIBEM_RUN_IMAGE`'s name); a node refused for its
protocol is reached through the **update offer**: the master remembers the mismatch and, while the job waits (20 min),
puts `update {v, image, registry, username, password, run_image?, run_image_local?}` on the `protocol_mismatch` error
of the node's next connect (its restart policy brings it back within a minute). The node reads the offer from the raw
JSON, so it works across protocols; later versions only add fields. Then the job waits (10 min) for a hello on the
master's protocol and build and runs the smoke — connected, build, Docker (a fresh inventory), the master's run image
present, GPU/KVM devices it had connected before — and reports: audit event `node.update {from, to, images,
result}`, a `node` inbox item ("deck updated 30 → 33, smoke ok" or the failure; one open per node — a later attempt
resolves the earlier one, VM-532), the node back to ready. The offer's `registry`/`username`/`password` stay empty: the
images are pulled anonymously (VM-1581). A node of a
protocol without the offer (before VM-448) is updated by hand once. *Old container (VM-465):* the update asks the
helper to keep the old container (`keep_old`: stopped, renamed `<name>-old`) instead of removing it; after a passed
smoke the job sends `node.update_finish {ok: true}` and the node removes it; after a failed smoke `{ok: false}`: the
node starts a restore helper (its current image, same limits) that renames the new container `<name>-failed`, stops
it, gives the old one its name back and starts it — kept only if it stays up 20 s, else the new one comes back — and
the job waits for the node's hello and reports "the old container was restored (<build>)". Nodes advertise it with
`hello.capabilities.update_finish`; a node whose old helper removed the old container answers `nothing`. *Hello run
and the failure log (VM-468):* the smoke also starts a tiny run without a provider — master → node `node.smoke_run
{image?}` (nodes with `hello.capabilities.smoke_run`): `echo hello` through the node's run runtime in a one-off
container of the master's run image (no network, 64 MB, 32 pids, removed afterwards; in the test-only replay mode the
replay runtime) — check `hello run`, failed on a non-zero exit, a missing `hello`, a timeout (60 s) or a start error;
skipped on a node that had no Docker before the update or has no such capability. On `{ok: false}` the node reads the
last 40 lines of its own (the failed) container's Docker log, token shapes redacted, before the restore helper takes it
away and returns them as `log_tail`; the job log and the failure item ("Last lines of the failed container's log")
carry them. A node that sends none, and an update whose node does not come back, show the last lines of the node log the master
stored since the swap began (§17.42).

#### 4.7.1 Node resources: allocatable, requests, limits (owner 2026-11-25)
Kubernetes-like model. Each node has **detected totals** (heartbeat) and an owner-set **allocatable** budget = what
VibeMachine may use on that machine; the rest is reserved for the host (OS and the owner's other services).
```yaml
allocatable:                 # node settings; defaults = totals minus a host reserve
  cpus: 3                    # CPU cores for all VibeMachine containers on the node
  memory_mb: 5120
  disk_gb: 120               # workspaces + caches + run images + transcripts buffer on this node
  pids: 8192
  gpus: [ { id: gpu0, share: exclusive } ]   # only exposed GPUs, see 4.8
limits_per_run_max: { cpus: 2, memory_mb: 3072, disk_gb: 30 }   # hard ceiling for any single run on the node
reserve: { cpus: 0, memory_mb: <adaptive>, disk_gb: 20 }         # used to compute default allocatable (VM-130)
```
- Implemented (task 131): owner overrides live in the node's `resources`; `effective_resources` fills the rest
  (totals from the heartbeat: `cpus`, `ram.total_mb`, `disk.total_mb`; reserve default — task VM-130, superseding 1
  CPU / 2048 MB — **0 CPU**, memory **max(768 MB, 10 % of RAM) capped at 4 GB** (Pi 5 8 GB → 806 MB; 768 MB before
  the first heartbeat), 20 GB disk; pids default 8192; per-run max default = allocatable). The Docker runtime reports OOM kills (`exit.oom`).
  Validation (task 224): with known totals, `PATCH /nodes/:id` refuses an allocatable amount above the node total
  and a reserve not below it (400, e.g. `allocatable.cpus (16) exceeds the node total (4)`); the per-run max must fit
  the allocatable. A default allocatable never drops below the floor 0.5 CPU / 256 MB / 1 GB. Without a heartbeat
  the values are accepted; `effective_resources.warnings` lists every setting that does not fit the totals (also
  after the node's hardware shrank) and every floor that applies, and `vibem node show/set` prints them.
- Every run/controller/chat has **requests** (what the scheduler reserves) and **limits** (what Docker enforces),
  from config `resources` (global → project → mode → task). Missing `requests` = `limits`.
  Implemented (task 212): config `resources {limits {cpus, memory_mb, pids, disk_gb}, requests {… | null}}` (defaults
  4096 PIDs / 20 GB, requests 1 CPU / 2048 MB / 1024 PIDs — pids raised from 1024 by VM-758); a request above its limit is capped at the limit;
  the pre-212 keys `resources.mem_limit_mb|cpus|pids` are still read as `resources.limits.*` in every layer.
  **Automatic limits** (task VM-130): `limits.cpus` and `limits.memory_mb` are `null` by default = the node's per-run
  max; a number in any layer caps the run. A null request under an automatic limit is 1 CPU / 2048 MB. Limits are
  resolved for the chosen node at placement and recorded on the run (`Run.resources.limits`, `auto` = the keys that
  were automatic, `notes`): a limit above the node's `limits_per_run_max` is **capped** at it with a note (run log
  `placement` step, `warn`) — never a refusal or a silent wait; automatic CPU = the whole per-run max (CPU limits
  only throttle); automatic memory = the per-run max too (or the node's `per_run_default.memory_mb`), whatever the
  node's other runs hold (task VM-303, owner 2026-12-01: only requests reserve; limits may sum above the node's RAM —
  the hard per-run limit and the runs' OOM score protect the host); before a node's first heartbeat automatic limits
  are 2 CPUs / 3072 MB. Placement refuses a node whose allocatable minus the requests of its queued/starting/running runs
  cannot hold the run's requests (`409 no_placement` lists the numbers per node; unknown amounts — no heartbeat — are
  not checked). **Host first under pressure** (VM-130): every run container still gets a hard memory limit (= its
  resolved limit, never unlimited) plus `OomScoreAdj` 800 (master, node and host services stay at 0, so the kernel
  kills run processes first), `CpuShares` 256 (≈ cgroup v2 `cpu.weight` 10 against the default 100 of the master and
  node) and `memory.high` 5 % (≥ 64 MB) below the limit (the Engine API cannot set it: the node writes it into the
  container's cgroup after start when it runs as root on the host, else logs once; label `vibem.memory_high_mb`).
  Host runs get the same as `MemoryHigh=`, `CPUWeight=10`, `OOMScoreAdjust=800`.
  **Start anyway (task VM-177):** when only the requests sum refuses, the 409 says so (`forceable`, the node, what is
  short) and the owner may start the run, chat or provisioning agent with `force` (UI "Start anyway" with the
  overcommit in MB, CLI `--force`). Placement then skips the requests sum and nothing else (status, runtime, labels,
  taints, disk, run limit, free RAM, temperature, per-run max, account); the run records `stamps.overcommit` and the
  activity names it; Docker limits stay as they are, so the node may OOM-kill. Provisioning agents request only
  0.5 CPU / 512 MB (task VM-179: they run the provider CLI and send commands through the probe, no builds), so they
  start next to busy runs; their limits stay the configured ones. Docker gets the
  limits; the disk monitor uses the run's `disk_gb`. OOM: `State.OOMKilled` (main process), an `oom` event of the
  container (any process, e.g. a build the agent started), or — because Docker does not always publish that event when
  the container exits right after the kill — the run image entrypoint's own report (it runs the command as a child,
  compares the cgroup's `memory.events` `oom_kill` before/after and prints `vibem: oom-kill: …` on stderr; trusted only
  for a non-zero exit; task 368) → run `failed`, reason `oom: …` — unless the agent finished anyway: a container that
  exits 0 with an ok result after an earlier OOM kill (a build or test child killed while the agent went on) ends
  `succeeded` and is merged, `exit.oom` stays true, the reason says a process was killed for memory and the run log's
  end step warns (task VM-313).
  **Automatic retry after an OOM kill** (task VM-322, owner 2026-12-01; config `resources.oom_retry` `on` (default) |
  `off`, project override): a dev/test/merge/research run that ends `failed` with reason `oom…` starts again once —
  same mode, its first open task (not one it merged on review: that stays test work, VM-2022), handoff kept — with `ceil(limit × 1.5)` MB, capped at the per-run max of the node it
  goes to: the same node when its per-run max is above the old limit and its free allocatable memory (allocatable −
  requests of its queued/starting/running runs) covers the new limit, else the first other ready node that fits (by
  name). The retry stamps `resources.limit_source: oom_retry` and `oom_retry_of`; the project setting is not changed.
  A retried run's tasks keep their `attempts` (the limit failed, not the work). No retry when the setting is off, the
  run was itself such a retry (one per chain), or no node can give more (e.g. `resources.limits.memory_mb: null` =
  already at the node max and no bigger node); the OOM health item then says why, and otherwise mentions the retry
  and its limits. Event `run.oom_retry {run_id, retry_run_id, old_limit_mb, new_limit_mb, node}`; `run.ended` of the
  killed run carries `oom_retry {retry, node?, old_limit_mb, new_limit_mb? | reason}`. The runs list and run page show
  "OOM retry" on the retry and "retried after OOM" on the killed run, linked to each other. Still open: the node's
  summed requests and live usage per run in the API/heartbeat (task 277).
- **CPU**: `--cpus` (CFS quota) = limit; optional `cpuset` pinning per node. **Memory**: `--memory` = limit,
  `--memory-swap` = limit (no swap), OOM-kill reported as run failure reason `oom`. **PIDs**: `--pids-limit`.
- **Disk**: per-run writable layer + workspace usage is measured (du on the workspace/caches volumes, docker
  `SizeRw`) every heartbeat; exceeding the run's `disk_gb` → warning at 90 %, stop at 100 % (reason `disk_quota`).
  Hard quotas (`--storage-opt size=`) are used where the storage driver supports it (overlay2 on xfs+pquota),
  otherwise the measured soft quota applies. Node-level `disk_gb` covers images, caches and workspaces; over 90 %
  the node GCs in order: dangling `vibem-` images → old run images → caches of inactive projects → workspaces of
  archived projects; if still over, the node stops accepting runs and raises a `node` inbox item. Free disk on the
  host below a floor (default 10 %) also blocks new runs.
- Implemented (task 132, node protocol 6): the node measures its VibeMachine disk usage in the background at most once a
  minute (`du -skx` of `<data>/cache` and `<data>/workspaces` — the workspace root of the node — plus the sizes of
  `vibem` images and of run containers' writable layers) and reports it in the heartbeat as `disk_usage {images_mb,
  caches_mb, workspaces_mb, total_mb}` and `run_disk_mb {<run id>: MB}` (session directory + writable layer). Image
  sizes count shared layers per image, so usage is over- rather than under-estimated. `effective_resources.disk`
  shows `used_mb`, `budget_mb` (= `allocatable.disk_gb`), `host_free_pct`, `pressure` (> 90 % of the budget),
  `below_floor` (host < 10 % free) and `accepting_runs` (neither). The master starts a node GC (`disk.gc`) above 90 %,
  at most every 10 min, down to 80 % of the budget; projects are `active` (status active with a run in the last 7
  days), `inactive` (others) or `archived` (archived, or unknown to the master). If the GC cannot get below 90 % the
  owner gets one `node` inbox item per episode. A run's quota is its `resources.limits.disk_gb` (task 212; the node's
  `limits_per_run_max.disk_gb` for runs from before): a `run.disk_warning` event at 90 %, at 100 % the master stops the run
  (`reason: disk_quota`, `blocked` inbox item, `run.ended`) and sends `run.stop` to the node so the container stops
  at once (task 256; the orphan stop of task 234 is the fallback). Hard quota (task 256): `run.start` carries the
  run's `disk_gb`; the Docker runtime probes the storage driver once (`GET /info`) and asks for `StorageOpt
  size=<n>G` (container writable layer only — bind-mounted workspaces stay on the measured quota) only where it is
  enforced: overlay2 on xfs (a missing `pquota` makes Docker refuse the create; the runtime then remembers it and
  retries without), btrfs, zfs. The containerd snapshotter (`overlayfs`, e.g. this Pi) accepts the option but ignores
  it, so it is not sent there. Placement skips nodes that are not
  `accepting_runs` ("not accepting runs (disk)").
- **GPU**: see 4.8; runs request `gpu: {count, vendor?, min_vram_mb?}`; GPUs are assigned exclusively by default
  (`share: exclusive`) or time-shared (`share: shared`, max N runs). VRAM can't be hard-limited on most consumer
  GPUs: it is monitored (nvidia-smi / rocm-smi) and a run above its `vram_mb` limit gets a warning, then is stopped
  if configured (`gpu.enforce_vram: stop|warn`).
- The scheduler places a run only if `sum(requests of runs on node) + new request ≤ allocatable` for every resource
  (§8). Usage vs requests vs limits per run and per node is shown in the UI and API: nodes report live CPU/memory per
  run container in the heartbeat (`run_stats`, Docker one-shot stats at most every 30 s; CPU 100 = one core, memory
  without page cache) next to `run_disk_mb`; `GET /nodes[/:id]` adds `runs_resources` (summed requests of the
  queued/starting/running runs against `allocatable`, per run requests, limits and usage) (task 277).
- **Peak memory per run** (task VM-441, owner 2026-12-01: limits from data): each run-stats measurement also reads the
  container cgroup's high-water mark (`memory.peak` of cgroup v2 under `system.slice/docker-<id>.scope` or
  `docker/<id>`, v1 `memory.max_usage_in_bytes`) when the node can see it, else keeps the highest sample; the heartbeat's
  `run_stats` carries `peak_mb`, `vibem run top` shows it, and `run.exit` reports `peak_memory_mb` (the limit for a
  run killed for memory) and `limit_mb`. The master stores `run.resources_used {peak_memory_mb, limit_mb, oom}` (null
  from older nodes and while the run is active; peak null = not measured, e.g. a run shorter than one sample on a node
  without cgroup access, or a host run — the unit's cgroup is not sampled yet). Shown on the run page ("peak memory
  3.9 GB of 4 GB"), in the runs list (tooltip on the duration; phone cards) and `vibem run show`. Per-project
  p50/p95 stats and suggested limits: VM-442.
  *Memory from data (task VM-442):* `GET /projects/:id/memory-stats` sums the recorded peaks of the project's last runs
  per mode (p50/p95/max, OOM kills) and suggests a memory request (p50 × 1.25) and limit (p95 × 1.25), rounded up to
  128 MB, from 5 measured runs on; project Settings › General shows it with an Apply button (a project config patch),
  `vibem run memory` prints it with the `vibem config set` lines, and `vibem run stats` groups carry `peak_memory`.
  *Per-mode memory from data (task VM-974, part 2 of VM-947):* a run's memory request defaults to p50 × 1.25 and its
  limit to p95 × 1.25 of the newest 50 measured runs of the **same mode** in the project (controllers and chats are
  modes of their own), rounded like the suggestion, from 5 measured runs on — but only where neither the project nor the
  global config layer sets `resources.requests.memory_mb` / `resources.limits.memory_mb` (a set value wins, explicit
  null included; a measured request never exceeds a set limit, a measured limit never cuts a set request). The measured
  limit is capped at the node's per-run max like any limit, an OOM retry still raises it, and the run's
  `resources.notes` say `memory request X MB, limit Y MB measured from N <mode> runs (p50 … / p95 … MB × 1.25)`.
  Controller/chat sessions report a peak on every segment's `run.exit` (idle → resumed); the master keeps the highest
  peak and any OOM, and idle sessions count in the stats with the peak so far. `GET /projects/:id/memory-stats` rows are
  per mode over that mode's newest `last` runs with the mode's `suggestion` (the default its runs get); `vibem run
  memory` shows it as `default req/limit MB`.
- **Pids per run** (task VM-758): the cgroup pids controller counts threads too, and at `resources.limits.pids` a new
  process or thread fails — Node aborts (exit 134, `Assertion failed: (0) == (uv_thread_create(...))`, confirmed in
  Docker). After the command the run image's entrypoint prints `vibem: pids: peak=<pids.peak|-> limit=<pids.max>
  refused=<pids.events max>` on stderr; the runtime parses it (else the run stats sample `pids_stats.current` for a
  peak) and `run.exit` reports `pids_peak`, `pids_limit`, `pids_refused`, stored in `run.resources_used`. A failed run
  whose limit refused a process or thread gets the reason `pids limit hit: the run reached its limit of N
  processes/threads (K refused) — raise resources.limits.pids; …`. A run that died on a signal it was not sent gets
  the signal's name and the command's last stderr lines (runtime keeps ~2 KB) in its reason (`exit code 134 (SIGABRT);
  last stderr: …`). `vibem run show` has a `pids` line, `vibem run stats` groups `peak_pids {runs, p95, max,
  limit_hit}`. Host runs report no pids (no entrypoint).

#### 4.7.2 Node mounts and env (task VM-135, owner 2026-11-29)
Per node, host paths and env vars passed into runs automatically. Node fields `mounts[]` and `env[]` (`GET /nodes/:id`).

- **Mount** `{id m<n>, source (host path), target (path in the run; default = source), mode ro|rw (default ro),
  scope {projects?: [id|slug], modes?: [dev|test|merge|controller|chat|terminal]} (absent = all; every list given must
  match), required (default false), description?}`.
- **Env var** `{name, value | secret (vault secret name), scope}`. A secret ref is resolved by the master when the node
  asks for the session secrets, **only** when the secret is scoped to the run's project (else left out, logged).
  Plain values are visible to owners and controllers. The node env is the **lowest** env layer but one: the workspace,
  the master's session env, MCP, network and the CLI's own variables win. Below it the node sets worker counts from
  the run's CPU limit (VM-1041, whole CPUs, at least 1) so tools do not size their pools to the host's cores:
  `VIBEM_RUN_CPUS`, `VITEST_MAX_WORKERS`, `VITEST_MAX_THREADS`, `VITEST_MIN_THREADS=1`, `PLAYWRIGHT_WORKERS`,
  `MAKEFLAGS=-jN`, `CARGO_BUILD_JOBS` (every other layer overrides them). Reserved names are refused (`VIBEM_*`, `PATH`,
  `HOME`, `USER`, `SHELL`, `LD_*`, `DOCKER_*`, `ANTHROPIC_*`, `CLAUDE_*`, `OPENAI_*`, `CODEX_*`, `GIT_*`, `SSH_*`,
  proxy variables).
- **Never mounted** (400 at the API, again on the node on the resolved real path before every run): `/` and whole system
  trees (`/home`, `/root`, `/var`, `/usr`, `/opt`, `/run`), `/etc`, `/proc`, `/sys`, `/dev`, `/boot`, `/bin`, `/sbin`,
  `/lib*`, the Docker socket (`/var/run/docker.sock`, `/run/docker.sock` — Docker only via `docker_in_run`),
  `/var/lib/docker`, `/var/lib/containerd`, `/var/lib/vibemachine`, a whole home dir (`/home/<user>`), any path with a
  `.claude`, `.codex`, `.ssh`, `.gnupg`, `.docker` or `.config` segment, a node's `accounts/` (hard rule 5), the master's
  data dir and its parents; on the node also its data dir (inside or around it) and directories that hold `.claude`,
  `.codex`, `.claude.json`, `.ssh` or `.gnupg`. Targets may not be `/vibem/…`, system trees, `/tmp`, `/home`, `/root`,
  `/workspace` or overlap another mount.
- **rw**: owners add rw mounts directly (the UI warns); a controller's rw call is a destructive call (409
  `confirmation_required` → owner approval in the Inbox → the same call with `X-Vibem-Confirm`, §10). A runtime never
  changes the owner's path ownership (the host runtime's rw chown is skipped for node mounts).
- **At dispatch** the master puts the matching mounts (`run.start.node_mounts`, readonly unless rw) and plain env
  (`node_env`) on the start message and stamps the run: `stamps.node_mounts [{source, target, mode}]`, `stamps.node_env`
  (names only), shown in `vibem run show` and the run's system log (placement step).
- **On the node**, before secrets and workspace: a missing (or refused) **required** source fails the run with
  `placement refused on this node: required mount <source> → <target>: <reason>` and no container; a missing optional
  one is skipped with a note (placement step `warn`). Docker: bind mounts; host runtime: `BindPaths=` /
  `BindReadOnlyPaths=` (a missing top-level target dir becomes a private read-only tmpfs). A containerised node checks
  sources inside its own container, so it must see them at the same path (like its data dir: add the volume to the
  node service).
- Built-in mounts the node always adds (`/vibem/tools` ro, `/vibem/cache` rw) are listed read-only, not editable.
- **Presence at placement** (task VM-226): the master names the node's configured sources in `mounts.watch` (after
  `welcome` when it has mounts, and on every add/remove; protocol ≥ 32) and the node reports them in every heartbeat as
  `mount_sources [{source, present, problem}]`, checked by the run-start rules (exists, a dir or file, not a login or
  its data dir). Placement refuses a node whose **required** mount of the run's scope it reported missing
  (`<node>: required mount <source> missing (<problem>)`, after the devices filter); a node that never reported
  (older) is not refused. When no node can take the run, the scheduler records the reason and — owner-fixable — raises
  the project's "Runs cannot start" health item after 10 min, resolved by the next run that starts (once a node reports
  the path). A run a node still refuses at start (the path vanished after its heartbeat) ends `failed` without
  counting a task attempt (`placement refused on this node: …` is not the task's fault); its task goes back to `ready`.
  The node page (Mounts & env) and `vibem node show` / `vibem node mount ls` show each mount as present / missing (with
  the reason) / unknown.
- **Workspace terminals** (task VM-222) get the mounts and env of scope mode `terminal` like a run: the master puts
  them on `terminal.open` (`workspace.node_mounts`, `workspace.node_env`), secret-backed env goes with the terminal's
  session env (lowest layer, only secrets scoped to the project); the node checks the sources before the checkout (a
  missing required one refuses the terminal: `the workspace could not be prepared: placement refused on this node:
  required mount …`, a missing optional one is skipped and logged) and binds them into the terminal's container.
  Choosing a node, a node that reported a required `terminal` mount missing is passed over (`<node>: required mount
  <source> missing (<problem>)`; 409 when it was named). Run terminals use the run's container and its mounts.

### 4.8 Device (node resource)
`id, node_id, kind (usb|block|serial|kvm|gpu|other), match {vendor, product, serial, path}, label, connected (bool),
expose (bool — may be passed into containers), exclusive (bool), protect (none|readonly|no-format), allowed_projects[]
(project ids), all_projects (bool), lock_run_id`. A device reaches only the runs of projects the owner allowed (listed,
or `all_projects`); none by default, also when exposed (task 521).
**GPUs** are devices with extra fields: `vendor (nvidia|amd|intel|other), model, vram_mb, driver, index, share
(exclusive|shared), max_shared_runs, utilization/vram_used (heartbeat)`. Discovery: NVIDIA via `nvidia-smi` +
nvidia-container-toolkit (passed with Docker `DeviceRequests` / `NVIDIA_VISIBLE_DEVICES`), AMD via `/dev/kfd` +
`/dev/dri/renderD*` (+ `rocm-smi`), Intel via `/dev/dri/renderD*`. The Pi's VideoCore is not offered as a compute GPU.
A GPU is usable only if the owner set `expose: true`; nodes without the needed runtime report the GPU as
`unavailable (reason)`.
Devices are discovered via udev/sysfs; the owner names them and sets `expose`/`protect` in node settings. Matching is
by vendor:product:serial, never by `/dev/sdX`. Projects request devices by label in `requirements`.
*Discovery (task 518):* nodes read the host's sysfs (visible in the node container without `/dev`) and report USB
devices (no hubs), disks attached over USB, `ttyUSB*`/`ttyACM*`, KVM and PCI render nodes (not the Pi's VideoCore) in
every heartbeat; without a serial a device is told apart by its USB port. The master keeps one device per identity
(name, current `dev_path`, connected), raises `device.connected`/`disconnected` on hotplug and keeps the owner's
settings across replugs; new devices are not exposed.
*GPU facts (task VM-189):* each `gpu` device carries `gpu {vendor, model, vram_mb, driver, index, unavailable}`
(stored on the device, shown on the node page). NVIDIA: `nvidia-smi --query-gpu=index,name,memory.total,
driver_version,pci.bus_id` matched by PCI bus id, driver version from `/sys/module/nvidia/version` (a node container
without nvidia-smi still sees it); unavailable when the kernel module is not loaded, or Docker has no `nvidia`
runtime (nvidia-container-toolkit). Tools run only when an NVIDIA GPU is present and are cached for 10 min. AMD: VRAM
from sysfs `mem_info_vram_total`, unavailable without `/sys/class/kfd` (amdkfd). Intel: render node only (VRAM null).
Assignment to runs, shared GPUs and VRAM monitoring: VM-190, VM-191.
*VRAM monitoring (task VM-191):* every ≤ 30 s the node measures its PCI GPUs (render nodes as in discovery; the Pi's
VideoCore is skipped and no tool runs on a node without GPUs) and its heartbeat carries `gpu_usage [{pci, vendor, index,
utilization_pct, vram_used_mb, vram_total_mb}]` — NVIDIA from `nvidia-smi --query-gpu=pci.bus_id,index,utilization.gpu,
memory.used,memory.total`, AMD from sysfs `gpu_busy_percent`/`mem_info_vram_used`/`mem_info_vram_total`, Intel and
others without numbers (null) — and `run_vram_mb {<run id>: MB}`: per-process VRAM (`nvidia-smi
--query-compute-apps=pid,used_memory`, `rocm-smi --showpids --json`) summed per run by host PID (Docker's `top` of each
running run container); runs without GPU processes, and every run where the tool tells no per-process use, are absent.
The node page shows each GPU's use under its facts (`in use 64 % · 6.0 GB / 16.0 GB VRAM`, matched by PCI address).
The master compares `run_vram_mb` with the run's `resources.gpu.vram_mb` (runs without one are never checked); above it,
config `gpu.enforce_vram` of the run's project decides: `warn` (default) — once per run an `info` line in the run's
system log, event `run.vram_warning {run_id, used_mb, limit_mb}` and a `health` inbox item (key `vram:<run>`), the run
goes on; `stop` — the run ends `stopped` with reason `vram_quota` (`run.ended`, a `failed` `end` line in the system
log, health item `vram-quota:<run>`) and the node gets `run.stop` at once, like the disk quota. The setting is read on
every heartbeat, so switching to `stop` stops a warned run that is still above its limit.
*GPU requests (task VM-271, part A of VM-190):* the owner sets per GPU `share` (`exclusive`, default, or `shared`) and
`max_shared_runs` (shared only, 1–64, null = 1) with `PATCH /nodes/:id/devices/:dev` (400 for other kinds; on a GPU
`exclusive` mirrors `share`, so `vibem device set --exclusive|--shared` works). A run's GPU request
`{count, vendor?, min_vram_mb?, vram_mb?}` is its task's `requirements.gpu` (the largest among its tasks), else the
config `resources.limits.gpu` (default null; controllers and chats take none); it is stored as `run.resources.gpu`.
Placement (after the device filter) takes only a node with `count` GPUs of the vendor, with at least the larger of
`min_vram_mb`/`vram_mb` VRAM, allowed for the project, exposed, plugged in, usable (`gpu.unavailable` null) and free —
an exclusive GPU when no other active run holds its lock (`lock_run_id`), a shared one while fewer than
`max_shared_runs` other active runs use it (`shared_run_ids`; ended runs' entries are stale). The node's line says why
(`x86: gpu: needs 1 nvidia GPU with ≥ 8000 MB VRAM: none free (gpu0 in use by run …)`). Dispatch picks the GPUs in
index order, locks or counts them until `run.exit` and puts them on `run.start.devices` as `kind: gpu` with
`gpu {vendor, index}` (409 `gpu_unavailable` when they went in the meantime: the run fails like a device refusal).
Those the run got after the node's `runtime.gpus` ceiling are stamped as `stamps.gpus [{label, vendor, index, path}]`
(task VM-273): the run header (`gpu gpu0 (nvidia #0)`) and the Details tab show them, a run that asked but has none yet
shows the request (`1 nvidia GPU ≥ 8000 MB requested`). The node page's device dialog sets a GPU's Share
(exclusive | shared, segmented, instead of the Exclusive checkbox) and, when shared, Max shared runs (1–64, empty = 1);
the device list marks shared GPUs `shared · up to N runs`.
*GPU passthrough (task VM-272, part B of VM-190):* the node turns the run's `kind: gpu` devices into the Docker
runtime's passthrough. Every GPU's render node is passed like a device (read-write, the run user joins its host group).
NVIDIA: `HostConfig.DeviceRequests [{Driver: nvidia, Count: 0, DeviceIDs: [<nvidia-smi index>…], Capabilities:
[[gpu]]}]` (what `docker run --gpus` sends; nvidia-container-toolkit injects the device nodes and driver libraries) and
`NVIDIA_VISIBLE_DEVICES=<indexes>`; an NVIDIA GPU without an index fails the run (`… has no nvidia-smi index …`)
instead of starting it without the GPU. AMD: `/dev/kfd` (once, for ROCm/HSA) plus the GPU's render node. Intel and
other vendors: the render node. The host runtime has no GPU passthrough: the master refuses a GPU run whose mode uses
runtime `host` (409 `runtime_gpu`) and a node fails one it gets from an older master. Checked with the fake Docker
engine (request body shape); real hardware is an owner check. GPU tasks wait for a free GPU like device tasks (task VM-435): a run takes a `requirements.gpu` task only when it was started for it or the GPUs it got (`run.resources.gpu`) cover the request (count, vendor, VRAM); for everyone else (the scheduler, mode choice, the owner's `vibem next`) one counts only while a ready node can give it (`pickGpus`), and the scheduler starts the stream's dev run for it (`{task}`) so it lands on a GPU node; `device.updated` and `run.ended` trigger a pass.
*Runs (task 519):* a run gets the devices its tasks require (`requirements.devices`, by label, case-insensitive) on its
node — exposed, allowed for the run's project and plugged in, else dispatch refuses it with `device_unavailable` (the run is created
— `201` — and ends `failed`, reason `dispatch failed: device "<label>" is not available on <node>: <why>`). Exclusive
devices are locked for the run (`lock_run_id`) until `run.exit` (an ended run's lock is stale and taken over); a held
lock → `device_locked`, same way. Devices come from the run's *assigned* tasks, so device tasks wait for their device
(task VM-2): placement takes a node only when it can give every required device (exposed, allowed, plugged in, not
locked by an active run; else the node's line is `device "<label>": <why>` in `no_placement`); `tasks/next` for a run
skips device tasks it was not started for (its container would lack the device), and for anyone else (mode choice,
the scheduler, the owner's `vibem next`) a device task counts only while a `ready` node can give it its devices; when
the next dev task of a stream requires devices the scheduler starts that stream's run for it (`{task}`), so it lands
on the node with the device. Test sessions likewise (task VM-502): when a review task requires devices or GPUs a ready
node can give now, the scheduler starts the test session for it (`{task}`, one session per such task and pass), so it
verifies on the hardware and goes on with the other review tasks. `device.connected`/`device.updated` trigger a scheduler pass: plugging the device in
starts the waiting task. Projects request devices through their tasks (`requirements.devices`; no project-wide device
key). The node passes them as Docker `Devices` at the same path:
`readonly` → device cgroup read-only (writes fail with EPERM), `none`/`no-format` → read-write without mknod. The
device node keeps the host's owner and mode (`root:kvm 0660`, `root:disk`, `root:dialout`), so the run user gets the
device's host group as a supplementary group (`GroupAdd`; the node, which sees only sysfs, looks the gid up once per 5
minutes with a throwaway `stat` container of the run image: no network, no capabilities, 32 MB);
`no-format` is best effort — the session's `VIBEM_DEVICES` (`label=path:protect` lines) tells the agent not to format
or partition it. The host runtime gets no devices.

### 4.9 Account
Planned (§17.44, M14): accounts become integrations of kind `ai` (same ids), managed under Integrations › AI.
`id, provider (claude|codex), name, kind (subscription|api_key), nodes[] (where it is logged in), priority,
state (ok|limited|exhausted|invalid), limited_until, usage windows (5 h / weekly counters from run usage),
allowed_projects[] (empty = all), secret (vault secret name or null), state_reason, color (palette index 0–63)`.
`color` (task VM-348): the account's colour, shown beside its name wherever an account appears (DESIGN "Account
colours"); a new account takes the first index no other account uses (all taken: the least used), existing accounts
were numbered in creation order; the owner changes it in the account's edit dialog or with `vibem account set --color`.
Credentials: either a **vault secret** (Claude `setup-token` or an API key; delivered per session as env over the node
channel, usable on every node and in parallel) or a **node-local login** in `<node data>/accounts/<id>/` (Codex device
login; the account is usable only on the nodes in `nodes[]`). Implemented in task 41 (`packages/master/src/accounts`).
**Checked** (VM-2189): `checked_at` = the last time the provider accepted the credential. Add account checks an API
key on save with the provider's model list (`POST /accounts {check: true}`, free, no tokens): a refused key (or a list
that cannot be read) is shown in the dialog and nothing is added until the owner presses **Add anyway**. A Test's model
list and a session that authenticated set it too; a new credential clears it. An `ok` account nothing has proven yet
(no `checked_at`, no completed node login, no provider-reported limits) shows `not checked` instead of `ok`, and its
integration health stays `unknown`; placement still uses it.
**Replaced credential** (VM-2249): a session keeps the vault credential it started with. When the owner stores a fresh
one (or another secret, or sets a refused account back to ok: `credential_at`), a refused login, spent credits or a
success of a session still on the old one changes nothing on the account, as with limits (VM-1796); so does a login
check or a Test under way during the change. The master remembers which credential each session got; after a master
restart a run that started before `credential_at` counts as on the old one. A session that got the new credential and is
refused turns the account `invalid` as usual.

### 4.10 Memory
`id, project_id, kind (decision|fact|run_summary|state|note), title, body, tags[], task_ids[], source (agent|owner|
controller|system), created_at, superseded_by, stale_at, stale_reason, keep, until, until_task_id, lane_id,
reviewed_at` (`system`
= written by VibeMachine, e.g. a generated run summary; task 301). `run_summary` entries are the summaries of
controller sessions and chats only: dev, test, merge, research and design runs keep theirs on the run (VM-1925, below).
- `decision` = ADR (what, why, alternatives, who).
- **Current, superseded, stale** (task VM-1595). Run prompts (relevant memory, the controller's "Recent decisions")
  and default lists hold only *current* entries. *Superseded* = replaced by a newer entry (`superseded_by`). *Stale* =
  its subject is over (`stale_at`, `stale_reason`): out of prompts and default lists, still listed with
  `include_stale` (`vibem memory ls --stale`, `--all`), always found by a search, never deleted. VibeMachine marks an
  entry stale when its expiry passed (`until`: a date or time; `until_task_id`: that task done or cancelled; any
  kind), when it is a decision about a lane (`lane_id`) that closed, or when it is a decision linked to tasks
  (`task_ids`, no open lane) and every one of them is done, cancelled or deleted. The project state, run summaries
  and entries with `keep` never go stale by themselves. Checked when a task settles, a lane closes, a run's prompt
  is built and memory is listed; each change is a `memory.updated` event with the fields `stale_at, stale_reason`.
  The owner and controllers mark an entry stale by hand (`PATCH stale: true`) or make it current again
  (`stale: false`, which also sets `keep` so it stays current); runs cannot. Durable decisions linked to the task that
  made them are written with `keep` (`vibem memory add --keep`); one-off ones carry an expiry (`--until 2026-12-31`,
  `--until VM-12`).
- **New decisions offer to supersede similar ones** (task VM-1765). Adding a decision answers with up to 5 *current*
  decisions most like it (`similar`: any of its meaningful words in their title, tags or body, bm25-ranked, the title
  weighing most; the ones it superseded left out), so contradicting decisions do not stay current side by side. The CLI
  prints them with the command that retires them (`vibem memory supersede <new> <old>…`, `POST
  /memory/:id/supersede`: the same right as `supersedes`, so runs may; VM-1938); the MCP
  `create_memory` answer carries them; the web's new-decision dialog lists them as **Supersedes** checkboxes while
  the draft is typed (`GET …/memory/similar`, `vibem memory similar "<title>"`). `supersedes` takes one id or a list
  (`--supersedes` repeatable); the entry page lists what an entry superseded (`filter[superseded_by]`).
- **Facts expire unless kept** (task VM-1764). A fact names the end of its truth in its text ("until VM-237 is
  deployed", "before VM-109's proxy fix", "once VM-225 is on prod", also "till"): on add without `until` or `keep`,
  the first such task of the project that is still open becomes its `until_task_id`, so it goes stale when that task is
  done (the platform cannot see every deploy; a task already done is skipped and the review clock below judges the
  fact). Every other fact without `keep` or an expiry is on a *review clock*: it goes stale (`not confirmed for N
  days`) `memory.fact_review_days` (default 30; empty = never) after it was written or last confirmed
  (`reviewed_at`). A run, a controller or the owner confirms it with `POST /memory/:id/confirm` (`vibem memory confirm
  <id>`, the Memory page's Confirm): the clock restarts, and a fact that aged out is current again. `vibem memory
  review` (`?review=1`, the Memory page's "Due for review" filter) lists the facts that go stale within 7 days, soonest
  first; once a week each project with such facts gets one notice (`dedup_key` `memory-review:<project id>`) listing
  them with the ways to keep (`confirm`, `set --keep`) or retire (`set --stale`) each. Facts that existed before
  VM-1764 start their clock at the upgrade.
- **Retention** (task VM-1926). Only the newest `memory.controller_summaries` (default 10) controller session
  summaries of a project (`run_summary` tagged `controller`) stay current; older ones go stale (`older than the newest
  N controller summaries`) when a new one is written, memory is listed or the daily `gc` job runs. Retired entries
  (superseded or stale) are deleted `memory.retired_delete_days` (default 90; empty = keep) after they were retired
  (stale: `stale_at`; superseded: when the entry that replaced it was written) by the daily `gc` job; an entry left
  behind that was superseded by a deleted one is marked stale (`its newer entry was deleted`) so it does not turn
  current again. `vibem memory prune --kind <k> [--older-than <days>] [--stale] [--dry-run]` (`POST
  /projects/:id/memory/prune`, owner and controllers) is the one-shot cleanup: it lists what it selects first
  (dry run by default in the API), never the current project state; a controller's real delete asks the owner once
  (`confirmation_required`, then the master runs it on approval). Each deletion is one `memory.pruned` event per
  project (counts by kind, the first 200 ids and titles) in the activity log.
- Lanes write no memory (VM-1595): a lane's justification lives on the lane and in its `lane.opened` /
  `lane.updated` events, its close reason in `lane.closed`.
- `state` = one compact "project state" document, regenerated by the controller every N runs or on demand.
- Export: `vibem memory export` writes `docs/vibemachine/` (state, decisions, changelog) into the workspace repo so
  history is in git too. The DB is the source of truth.

### 4.11 Other
`prompts` (versioned: scope global|project, name, body, agent_editable, versions with diff and author in
`prompt_versions`), `config` (global json, single row), `secrets` (keyed by name; encrypted value stored opaque, scoped
to projects), `events` (activity/audit log; integer `seq` cursor + ULID id; no FK so it outlives deleted projects),
`push_subscriptions` (unique endpoint), `api_tokens` (hash, scope, expiry), `schedules` (cron tasks), `mcp_catalog`
(keyed by server name), `owner` (single row: argon2id password hash), `sessions` (owner login sessions: secret hash,
expiry, last seen, ip, user agent).

## 5. Configuration

Layered: **global → project → mode → task** (deep merge, later wins). Stored in the DB, editable in UI and via
`vibem config`. Schema in `packages/shared` (zod), validated on write, effective config visible with provenance
(`vibem config get --effective --explain`). Writes are JSON Merge Patches per layer (API.md "Config": `null` removes an override, `{"$null": true}` stores an
explicit `null` that turns off a key whose default is not null, e.g. quiet hours or the digest); history
retention is config `history.retention_days` (default: tasks 90 days, everything else kept), applied by the `gc` job;
it never removes an entity's newest record, its current version, which revert and undo by actor restore (VM-1289).

```yaml
modes:   # Settings › Work cycle › Run limits (VM-1739) with cycle.max_hours, cluster.slice_hours, review.stale_after_hours
  default: { finish_timeout_minutes: 30 }   # "Finish and stop" ceiling: one value; a mode's own value is an exception (VM-1739)
  dev:   { max_run_minutes: 120 }
  test:  { max_run_minutes: 60 }
  merge: { max_run_minutes: 30 }
models:   # the model table (VM-1675, §17.23): per session mode and provider the model and effort; the only place they live
  dev:        { claude: { model: claude-opus-5-6,   effort: medium }, codex: { model: gpt-6-luna, effort: medium } }
  test:       { claude: { model: claude-sonnet-5-6, effort: low },    codex: { model: gpt-6-luna, effort: medium } }
  merge:      { claude: { model: claude-sonnet-5-6, effort: low },    codex: { model: gpt-6-luna, effort: medium } }
  controller: { claude: { model: claude-opus-5-6,   effort: medium }, codex: { model: gpt-6-luna, effort: medium } }
  chat:       { claude: { model: claude-opus-5-6,   effort: medium }, codex: { model: gpt-6-luna, effort: medium } }
  research:   { claude: { model: claude-opus-5-6,   effort: high },   codex: { model: gpt-6-luna, effort: medium } }
  design:     { claude: { model: claude-opus-5-6,   effort: high },   codex: { model: gpt-6-luna, effort: medium } }
# research/design: rows of the dev task types (VM-1957): a dev run of such a task starts from that row, not dev (they
#   replaced the built-in "research/design task: stronger model" rules; a stored copy of those is dropped with a notice)
# the run's provider picks the column: the provider of the account the run gets, the first serviceable account by
#   priority (VM-1906, VM-1728; a chat may name its own); a layer
#   may set one cell or one field of it; modes.<m>.model|effort, controller.model|effort, model_policy.providers and
#   limits.fallback migrate into it with a notice (VM-1675); modes.<m>.provider and controller.provider are dropped
#   with a notice (VM-1906)
# research and design are task types of dev runs (VM-1839), not modes: no per-mode key has a research or design entry
#   (VM-1840); their rules live in task_types (§6.2.1), dev runs of such tasks use every other dev setting
task_types:
  research: { write_paths: ["docs/proposals/**", "docs/research/**"], max_tasks: 3,
              guards: { api_calls: 2000, tasks_created: 10, inbox_items: 5, prompt_edits: 1, memory_entries: 50,
                        self_raise_max: 50 } }
  design:   { write_paths: ["docs/design/**"], max_tasks: 3, guards: { …, self_raise_max: null },
              approval: owner, concurrency: 1, variants: [] }
# max_run_minutes: work runs only — controller and chat sessions have no wall-clock limit (task VM-87)
# derived from max_run_minutes (VM-1601, no settings): no new task in the last min(30, ⌊max_run_minutes/4⌋) minutes
#   (task VM-84) and the time-left warning min(15, ⌊max_run_minutes/4⌋) minutes before the end (task VM-169):
#   dev 120 → 30/15, test 60 → 15/15, merge 30 → 7/7, research/design 90 → 22/15
context_limits:   # per session kind (VM-1679): tokens, or a share of the context window when ≤ 1; critical null = none
  dev: { warn: 300000, critical: 600000 }   # test and merge the same; research/design 400000/700000
  controller: { warn: 400000, critical: 700000 }   # chat and global_controller the same; replaces controller.refresh_after(_tokens)
cycle: { max_hours: 4 }   # the longest dev phase of workflow.mode direct (§6.2, VM-1785; `size` retired by VM-1786)
require_test_verification: true
merge: { pre_gate: { shared_paths: [], max_packages: null, max_tasks: null, commands: [] } }   # pre-merge gate (§6.5, VM-1696): no commands = off
duplicates: { enabled: true, threshold: 0.85 }   # duplicate check on task create (VM-1021): null threshold = exact titles only
review: { stale_after_hours: 6, complete_parent_on: done }   # stuck-in-review item after this many hours, null = off (VM-138); parent tasks complete when their subtasks are done | review (VM-108)
stall: { limit: 3, cooldown_minutes: 60 }
sessions: { auto_sleep_minutes: { controller: 30, chat: 30 } }   # controller/chat sessions sleep after this long without a message, 0 = never, else >= 5 (VM-957)
limits:
  on_limit: wait                 # wait | fallback | ask; fallback = the other provider's cell of `models` (VM-1675)
  wait: { max_hours: 6, then: ask }
  pacing: true                   # near a window's limit: one dev run, L tasks wait, cheapest cell for S/merge/test (VM-1809)
  # which account a run gets is the account's priority, then headroom (§9, VM-1728); account_order, account_strategy,
  # accounts.<mode> and reserved_accounts migrate away with a notice
budget: { daily_usd: null, per_run_usd: null, task_cost_outlier: 3 }   # task_cost_outlier: × the size's median, null = off (VM-1748)
model_policy:                   # §17.23 (task 175): first matching rule adjusts the model table's cell for one run
  rules:                        # default: dev attempts ≥ 2 → effort high; label
    - { when: { modes: [dev], sizes: [S], providers: [claude] },   # architecture → effort high; size S → sonnet;
        set: { model: claude-sonnet-5-6 }, reason: "size S: cheaper model" }  # size L → effort high (VM-1674: no chore/budget rule)
placement:
  dev:   { require: {}, prefer: {} }
  test:  { require: {}, prefer: {} }
  merge: { require: {}, prefer: {} }
resources:                       # per run; see 4.7.1 (requests reserve, limits enforce)
  limits:   { cpus: null, memory_mb: null, pids: 4096, disk_gb: 20, gpu: null }   # null = node per-run max (VM-130); gpu: {count: 1, vendor: nvidia, vram_mb: 8000}
  requests: { cpus: 1, memory_mb: 2048, pids: 1024 }   # pids: VM-758 (a full gate peaked at 940)
gpu: { enforce_vram: warn }
# Per-mode groups (run_as, runtime, network, placement, guards.run, modes for finish_timeout_minutes only; per item kind
# inbox.auto_resolve_minutes without assumption, VM-1685) take a
# `default` beside the modes (VM-1664, docs/design/settings-v2.md): in each layer it stands for the modes that layer does
# not name; object groups merge a named mode over it key by key. Layers are expanded before the merge, so the
# effective config keeps the flat per-mode keys. E.g. run_as: { default: root, research: user }.
# Settings shows each group's default and only the modes that differ ("+ exception for…", "Use the default"; VM-1682).
run_as: { dev: user, test: user, merge: user }      # container user per mode: user | root (task 139)
runtime: { dev: docker, test: docker, merge: docker } # docker | host (systemd unit on the node, §3.4; task 467)
host_setup: null                                     # host runs: script run once per node + script hash (§3.4, VM-33)
host_root_setup: null                                # host runs: owner-only system steps run as root once per node + hash (§3.4, VM-35)
full_access: false                                  # owner-only full machine access: sudo/root for every run, nodes with runtime.allow_full_access only (§3.4, VM-36)
docker_in_run: { enabled: false, mem_limit_mb: 2048 }   # sibling containers via socket proxy
network:                         # §17.26 run network policy: full | allowlist | none
  default: { policy: full, allow: [registry.npmjs.org, pypi.org, github.com, …] }   # one policy + one list (VM-1738): host, *.domain, IPv4, CIDR
  test: { policy: allowlist }    # dev|test|merge only where a mode differs (merged over the default key by key)
packages: { nixpkgs: <40-hex commit of nixos-26.05>, channel: nixos-26.05, shared: [], project: [], catalog: [ripgrep, fd, jq, …] }   # §17.32 Nix packages: shared (global) → every node's shared profile, project → the project's profile; pins and the agent policy are tools.pins / tools.agent_policy (VM-1732: packages.pins and packages.agent_policy migrate into them)
tools: { policy: { claude: auto, codex: auto }, check_interval_hours: 24, pins: {}, require: [], preinstall: [], project: [], agent_policy: catalog, custom: {}, exclude: {}, conformance: on }   # §17.30 tool updates (auto | notify | manual); pins = the one pin list (VM-1732): a tool version e.g. { claude: "2.1.325" } or a nixpkgs commit per attribute e.g. { postgresql: <40-hex> }; agent_policy = the one agent policy (catalog | ask | allow); require e.g. [playwright]; preinstall (global) chosen at setup; exclude e.g. { pi: [playwright] }; conformance on|off = format-drift check after updates (§17.31); planned (§17.32.1): tools.project per project (require becomes its alias), tools.agent_policy
mcp: { dev: [context7, gitea], test: [playwright, gitea], merge: [], controller: [vibem], chat: [vibem] }   # catalog names per session mode; `vibem` = the built-in vibem-mcp (§13.1)
vibem_mcp: { tools: { dev|test|merge|research: [tasks, memory, inbox, push_run], controller|global_controller: [create_task, update_task, bulk_tasks, add_task_attachments, send_chat_files, create_memory, update_memory, create_inbox_item, answer_inbox_item, add_inbox_message], chat: [create_task, update_task, add_task_attachments, send_chat_files, create_memory, create_inbox_item, add_inbox_message] } }   # §13.1 VIBEM_MCP_TOOLS per mode: tool groups and/or tool names; [] = every tool the session token may call (task 350; controllers: the CLI is primary, task VM-854; chats hold a run token: only what it may call, VM-813)
preview: { ports: [3000, 4173, 5173, 8000, 8080] }   # ports the owner may open through the tunnel (§17.10)
gates: [publish, push_public, delete_data, hardware_write]   # (`deploy` left the defaults, VM-991) need owner approval (only the owner answers approvals; gates, tools.agent_policy, network, run_as, docker_in_run are owner-only config — task 306)
gate_hooks: { publish: { webhook: https://ci.lan/hooks/publish, secret: PUBLISH_HOOK_KEY, timeout_seconds: 30 } }   # task 53: owner approval → master job POSTs the signed approval; owner-only; default {}
controllers: { danger_mode: false, danger_mode_until: null, danger_mode_node: null, danger_repos: [], danger_companion_remote: null, danger_companion_credential: null, danger_companion_branch: main, danger_host_rules: null, danger_changelog_path: "~/CHANGELOG.md" }   # danger mode and its workspace (decision 51, VM-471; VM-1929): owner-only, danger_mode on only via POST /config/danger with the owner password, always timed (at most 24 h), audited, red UI banner while on; while on it is the global controller's allow_all preset for its window (§10); danger_repos/danger_companion_* = the danger session's extra checkouts (VM-548, §17 Danger mode; not switches: the owner edits these four in Settings like any owner-only key, VM-561); danger_host_rules/danger_changelog_path = its Host admin block (VM-474)
permissions_presets: { allow_approvals: null, allow_security_changes: null, allow_all: null }   # danger presets that are on in this layer: switch → expiry (VM-1928/VM-1929, §10 "Danger switches are permission presets"): set only via POST /config/danger with the owner password (default 60 min, at most 7 days), auto-revert, audited, red UI banner while on; on, the preset writes allow keys with permissions_until into permissions.<controller role> of the layer and this marker names them (no check reads it); allow_all also opens workflow.* and owner-only routes/actions except the owner-only capabilities (VM-290; never controllers.*, host_root_setup); config changes a preset allowed are audited `(controller under <switch>)`, `data.under_switch`; the old controllers.allow_* keys are migrated at start with a notice (VM-1929)
context: { dynamic_budget_tokens: 6000, repo_map_tokens: 1500, code_search_tokens: 1000 }   # §6.3 dynamic prompt budget; §17.17 node-side providers (0 = off)
ui: { send_with: enter }   # message composers: enter = Enter sends (Ctrl/Shift+Enter new line), ctrl_enter = Ctrl+Enter sends (task 529)
attachments: { max_files: 10, image_types: [image/png, image/jpeg, image/gif, image/webp], image_max_px: 2000, image_max_mb: 5, file_max_mb: 10, total_max_mb: 20, file_types: ["*/*"] }   # chat attachments (§10, task 537): per message; images downscaled in the browser; file_types = mime patterns (text/*, application/pdf); image_max_mb ≤ 24, file_max_mb ≤ 100, total_max_mb ≤ 1024 (large files uploaded first and streamed to the node, VM-2106)
schedule: { timezone: null, work_windows: [], quiet_hours: "23:00-08:00" }   # timezone: IANA (e.g. "Europe/Lisbon"), null = master host
inbox: {                                      # §17.24 auto-resolve: minutes until the default applies; null = never
  auto_resolve_minutes: { question|decision: { low: 1440, normal: 2880, urgent: null },
                          proposal|blocked: { low: null, normal: null, urgent: null },
                          assumption: 2880 },        # agent decisions (vibem assume, task VM-97): auto-confirm, null = never
  pause_in_quiet_hours: false }
notifications: { urgent_bypass_quiet: true, approvals: { webpush: true, ntfy: true, telegram: true, slack: true }, digest: "08:30", digest_inbox: true, weekly_report: { enabled: true, day: mon, time: "09:00", summary: off }, ui_url: null, watchdog: { enabled: true, after_minutes: 3 }, routes: { inbox_blocking: [webpush], inbox_approval: [webpush], inbox_question: [], inbox_assumption: [], run_failed: [webpush], milestone_done: [], account_limit: [webpush], node_offline: [webpush], health: [webpush], digest: [webpush] } }   # §11 routing (task 86; inbox_assumption = agent decisions, task VM-97; digest = the morning digest item, task VM-200; the channels' own settings are on their integrations, VM-1693; routes = the notification table, a channel is on where a row names it, VM-1734)
git: { poll_minutes: 5, push_max_blob_mb: 50, push_max_mb: 200, proxy_max_active: 4, proxy_max_queued: 50, proxy_queue_wait_s: 600, proxy_op_timeout_min: 30 }   # generic remotes polled for external pushes (task 334; 0 = off); agent push limits (VM-806, owner-only); git proxy load limits (VM-857, owner-only, global layer only)
workshop: { sleep_after_days: 14, archive_after_days: null }   # workshop sleep / auto-archive (SPEC §17.34, task 441); null = never
cluster: { max_parallel_runs: 2, slice_hours: 4, scheduler: on }   # scheduler: off = manual starts only (task 48)
terminal: { merge: auto }    # §14.1 workspace terminals (task 495): auto = commit leftovers + merge the branch on close; manual = push only
                             # network: full (default, owner terminals ignore the project's network policy) | project (task 513, owner-only)
parallel: { dev_runs: 1, tests: beside_dev, test_sessions: 1 }   # §17.35 dev runs per project at once, lanes included (VM-1642, was max_lanes); 1 = one stream; tests = beside_dev | exclusive (VM-1608, was concurrent_test, VM-183); test_sessions = parallel test sessions splitting a work cycle (VM-1608, was max_test_sessions, VM-333); owner-only (decision 57) unless the owner turns on controllers.allow_all (VM-264)
guards: {                                     # §17.19 runaway guards (per run) and rate limits (per credential)
  level: normal                               # VM-1684: strict = half of each run guard no layer sets (min 1), no own raise; loose (VM-1729) = twice them; Settings shows the level and the limits a layer sets (exceptions), the CLI sets the numbers
  run: { dev|test|merge: { api_calls: 3000, tasks_created: 50, inbox_items: 10, prompt_edits: 10, memory_entries: 100, self_raise_max: null },
         research: { api_calls: 2000, tasks_created: 10, inbox_items: 5, prompt_edits: 1, memory_entries: 50, self_raise_max: 50 } },
  controller: { api_calls: 20000, tasks_created: 500, inbox_items: 50, prompt_edits: 50, memory_entries: 500 },
  rate: { run: { per_minute: 300, burst: 60 }, controller: { per_minute: 1200, burst: 200 }, owner: { per_minute: 6000, burst: 1000 } } }
```
Merge rules: objects merge key by key; arrays and label maps (`placement.*.require|prefer`) are replaced whole;
`null` replaces (e.g. removes a budget). Keys are strict: unknown keys are validation errors with their dotted path.
Per-mode maps (`modes`, `placement`) have exactly the work modes `dev`, `test`, `merge`; the model table `models` has
the session modes `dev`, `test`, `merge`, `controller`, `chat` and the dev task types `research`, `design` (VM-1957),
each with exactly the providers `claude` and `codex`.

**References to entities (tasks VM-120, VM-124).** Settings that name entities are listed in one registry,
`CONFIG_REFS` (`packages/shared/src/config/refs.ts`; a test fails when an account/secret/node/project control or a
secret-setting path has no entry; account lists left it with VM-1728): `gate_hooks.*.secret` (vault secrets), `mcp.*` (MCP servers), `skills.*` (skills),
`controllers.danger_repos` (project slugs, saved with a warning when unknown; VM-561).
A config patch (global or project) that **adds** a name no entity answers to is refused with 400 `validation_failed`
(`details: {reason: unknown_reference, unknown: {<path>: [names]}}`) — for secrets it is saved with a `warnings[]`
entry instead (a secret may be stored after the setting). Names a layer already held are let through. A name counts
when an entity of that name exists anywhere (project-scoped MCP servers, skills and secrets included).
`GET /config/check` (`vibem config check`) lists dangling names of every layer. Built-in defaults name only built-in
MCP servers and skills, never an account or a secret. Providers (an enum) and model ids (the provider's to accept)
are not entity references. Renames follow in every layer (accounts VM-46, MCP servers/skills VM-104, secrets
VM-105). Deleting an MCP server, a skill or a vault secret removes its name from every layer that names it
(`config/cleanup.ts`, VM-234): lists lose it, a setting holding only it is cleared (the next layer or the default
applies); a skill only where nothing else answers to its name (a built-in, or for a project skill a global one);
the `mcp.deleted` / `skill.deleted` / `secret.deleted` event lists the layers (`data.config`), and every layer where
a list became empty or a setting was cleared gets one low-urgency `health` item
(`config-ref-cleared:<kind>:<name>:<layer>`). The Settings UI flagging dangling names: VM-235.

**Setting metadata (task 546).** Every key's label, plain-English description, intent group (`SETTING_GROUPS`:
agents, cadence — titled "Work cycle", VM-1646 —, limits, safety, resources, tools, schedule, notifications, interface,
retention, advanced), an optional subgroup (`SETTING_SUBGROUPS`; the Work cycle section's Cycle, Tests, Dev,
Parallelism, Time, Review and merge, Stalls and housekeeping, proposal VM-1592 §7; the retention group, titled
"Storage and retention" (VM-1737), in Retention — activity log, entity history, transcripts, deleted projects,
workshops, each row with what it holds now from the owner-only `GET /system/storage/use`, global settings only —,
Backups and Updates — prompt builder keys with a
subgroup show there as well as in Prompt builder), Basic vs Advanced flag, effect (immediate / next run / restart), risk (normal / careful / dangerous) and control hint (switch,
select, slider, duration, chips, model, secret, json, …) live in `packages/shared/src/config/meta.ts`
(`SETTINGS_META`, keyed by path patterns where `*` matches one segment; `settingMeta(path)`, `settingsIndex()`).
It is the single source for the settings UI, its search and CLI help. `meta.test.ts` enforces it: every leaf of
`ConfigSchema` has metadata, no pattern is stale, controls match the schema types, keys `danger.ts` treats as
dangerous are `risk: dangerous` (security-gated keys at least `careful`), and the Basic set stays small.

**Setting controls (task 547).** The web UI renders every key with one `SettingField` (`packages/web/src/ui/
SettingField.tsx`) driven by that metadata: switch; ≤ 4 options segmented, more a dropdown; slider + number with unit;
duration (amount + min/hours/days + quick picks); time and time-window pickers (a list of windows for
`schedule.work_windows`); cron with a human preview; chip editors (fixed options as toggle chips); vault secret picker
with inline create; provider, model (suggestions per provider, any id may be typed; the suggestions are exactly the
providers' current models, `MODEL_CATALOG`, and the models they retired are `RETIRED_MODELS`, both in
`packages/shared/src/config/controls.ts` (VM-1725): a field, a controller `/model` or a saved config layer (the patch
answer's `warnings`, `<path>: <id> is retired (…) — use <model>`) that names a retired model gets a notice; new Claude
models the master read from the provider are added, see **Provider model list** in §6.4), effort (the levels the key's
provider accepts), account (ordered list), node, project and timezone pickers; records/rule lists show a summary and
open as JSON only behind "Edit as JSON". A nullable key whose control cannot be empty gets an on/off switch (off =
`null`, shown with its `nullLabel`). Values are checked inline against the key's zod schema (`validateSetting`,
`packages/shared/src/config/controls.ts`) before they are staged for the Save bar. Each row shows the human label with
the key small/mono, a help panel (description, default, when it takes effect, example, related keys, the provenance
chain), the provenance badge, an `env` badge with the environment override, a `dangerous`/`careful` marker, and Reset
(to default on the platform, to inherited in a project) when this layer overrides it. A unit test renders every
registry key and fails if a key whose control is not `text` shows a free-text field.

**Settings pages (tasks 548–550).** Platform and project Settings › General list the keys in the intent groups,
Basic by default and every key under Advanced (`?advanced=1`). Basic (VM-1758) holds about ten controls, each in a
group card or under a group title with an "All settings" link to that group in the Advanced view
(`?advanced=1&group=<id>`): the work cycle (`workflow.mode`), the model table, `limits.on_limit`, `budget.daily_usd`,
the run access ladder, `verification.level`, `guards.level`, `schedule.timezone` and `schedule.quiet_hours`, and the
notification table (`notifications.routes.*`, also the one editor of the routes and approval flags in the groups);
groups without a Basic control are left out (one line at the end shows them all). The `basic` marks in `meta.ts` (and
docs/CONFIG.md) are exactly these keys. A project row says "overridden here" (Reset to
inherited) or "inherited from platform" (link to the platform value). `?setting=<key>` jumps to a key (opening
Advanced when needed). The Advanced group (internal tuning, VM-1731) is a closed section at the end in both views;
`?setting=` to one of its keys opens it. A search box on both pages and the Ctrl K palette search labels, keys, descriptions and values
of all settings plus the settings sections, and jump to the platform or project value (DESIGN.md § Settings); on a
project's page the box finds only what the project can set, inherited values marked, with a link that continues the
search on the platform page (VM-1020).

**Run access ladder (task VM-1755, owner plan 2026-12-13).** Settings › General › Safety and isolation (global and
project) leads with one "Run access" control: **container** (default) → **+ Docker in runs** → **+ test machines** →
**host access** → **full access**, one line per step saying what runs can then do. The ladder is a view over today's
keys, not a key of its own (`packages/shared/src/config/run-access.ts`): a step is a fixed set of values of
`docker_in_run.enabled`, `test_machines.enabled`, `runtime.<dev|test|merge>` and `full_access` (each step keeps the
ones before it on; host access sets every mode's runtime to `host`; full access adds `full_access`), picking one
stages those values for the page's Save bar, and a layer's step is the highest one its keys reach, values off the
ladder named as exceptions ("test and merge runs in containers"). The other run-access keys (`run_as.<mode>`,
`docker_in_run.mem_limit_mb`, `host_setup`, `host_root_setup`, per-mode runtimes) are its details, the usual setting
rows under a disclosure (a `?setting=` link to one opens it); they leave the group's generic rows. Steps that turn an
owner-only key on (test machines, full access) ask first; every node-gated step names the node setting it needs
(`runtime.docker_in_run`, `runtime.allow_test_machines`, `runtime.allowed_runtimes` with host,
`runtime.allow_full_access`) and how many nodes have it. Who may write each key is unchanged (config service: test
machines, full access and the host root setup script stay the owner's). No stored value changes, so nothing is
migrated (assumption recorded on VM-1755).

**Retired settings (task VM-1601, workflow v2, owner 2026-12-11; proposal VM-1592 §4.4, §6).** Gone:
`alternation.test_every_runs`, `alternation.review_gate` (the cycle gate is always on, §6.2) and
`schedule.mode_windows.{dev,test,merge}` (use `schedule.work_windows`). Derived from `modes.<m>.max_run_minutes` for
all five modes (`runTimings`): `min_minutes_for_new_task` = min(30, ⌊max_run_minutes / 4⌋) and `warn_before_minutes`
= min(15, ⌊max_run_minutes / 4⌋) (dev 120 → 30/15, test 60 → 15/15, merge 30 → 7/7, research/design 90 → 22/15);
the prompt preview (`PromptPreview.timings`) and the run-length row in Settings show the derived values. Constants
(today's defaults, `packages/shared/src/constants.ts`): `duplicates.window_minutes` 10, `runs.background_hold_minutes`
10, `runs.leftover_grace_minutes` 5, `failures.diagnoses_per_hour` 6. Migration — **nothing is silently
reinterpreted**: (1) every layer (global, project, mode and task overrides) is read through `migrateConfigLayer`
(`packages/shared/src/config/merge.ts`), each on its own so inheritance keeps its meaning, which maps renamed keys
(an explicit new key in the same layer wins) and drops retired ones, naming each change; (2) at every master start
the sweep (`packages/master/src/config/migrate.ts`) rewrites each stored layer (global config, project overrides)
that still holds such keys as a new config version (history and revert work as for any change), publishes
`config.migrated {layer, paths, changes[{key, use, note}], notice_id}` and sends one low-urgency notice per changed
layer with one line per change (`` `runs.background_hold_minutes` 20 dropped: now fixed at 10 ``); a rewritten layer
holds no retired key, so the next start changes nothing; (3) a config patch naming old keys is applied as their
mapping and answers `deprecated: [{key, use, note}]` (the CLI prints it) for one release; later such keys are refused.
The older mappings (pre-212 resource keys, `updates.channel: main`, `registry.prebuild_node_images`,
`updates.auto_apply`) go through the same path. Later workflow v2 tasks add their rows to the same table: VM-1602
merges `prompt_builder.dev.targeted_tests|full_gate|allow_e2e` into `prompt_builder.dev.verification` and
`prompt_builder.test.full_suite|browser_checks` into `prompt_builder.test.verification` (§6.3.1 "Verification
levels"); VM-1606 renames `alternation.test_review_threshold` → `cycle.size` and `alternation.test_max_hours` →
`cycle.max_hours` (the whole `alternation` namespace goes; an `alternation` stored empty is removed silently) and drops
`prompt_builder.dev.max_tasks` and `prompt_builder.test.max_tasks` (§6.2 "Mode choice v2 with work cycles"). VM-1786
drops `cycle.size` and with it `alternation.test_review_threshold` (`workflow.mode` decides when test runs start).

## 6. Runs

### 6.1 Lifecycle
1. Scheduler picks a project (§7) and a node (§8) and an account (§9); creates run `queued`.
2. Node prepares the **workspace**: per-project volume on the node; clone/fetch every repo; checkout
   `vibem/run-<id>` from `merge_to` (rebased on latest); reference repos at the pinned ref.
   *Empty remotes (task VM-69):* a code/workspace repo whose remote has no `merge_to` yet (empty, or the branch not
   created) starts on an **unborn** run branch (base `''`, no parent commit): the agent's first commit is the root,
   commits/changed paths count from nothing, and the merge creates `merge_to` at the run branch (node merge, built-in
   server, Gitea: branch created from the head). A reference repo whose branch is missing leaves its directory empty.
   Both are `warn` workspace steps in the run log (output = the notes) and a "Workspace notes" section of the prompt.
   *Clone in the container (task VM-951, owner decision 2026-12-06 in VM-805; wired up for every run by VM-952):* the
   run clones its repos itself, fresh from the remote. The node writes a clone plan (`clone-plan.json`, version 1:
   session branch; per repo name, role, absolute dir, record remote, tracked branch, optional start commit/branch/tag,
   `pushurl`, `.git/info/exclude` lines; workspace first) into the read-only meta dir and passes `VIBEM_CLONE_PLAN`.
   The run image's entrypoint runs `vibem-clone.mjs` (plain Node + git) after the session secrets and before the
   command (terminal shells skip it). Credentials come only from the session git config (proxy rewrite + helper
   reading the token from the env), never from disk or a URL. It does a full `git clone --no-checkout`, then the start
   (start ref, else the session branch on the remote = continued, else the tracked branch; reference repos detached,
   left empty when the branch is missing; an empty remote leaves the branch unborn). A directory that already holds
   a repo is kept (resumed sessions). Markers on stderr (`vibem: clone: started|repo|warning|ok|failed …`) become the
   run's `workspace` step (started, then ok/warn with the repos and durations, or failed with git's error and a fix
   hint). A failed clone exits 86 without running the command, and the run fails with `clone failed (<repo>): <git
   error>`. Full clones, not partial ones: the vibe-machine repo is 29 MiB (about 2–3 s), internal 21 MiB (VM-805
   measurements).
   *Every run clones itself (task VM-952):* a run with the master's git proxy (VM-804: its own read token) on a node
   that can run the clone step gets `WorkspaceManager.prepare({ clone: true })`: an empty `ws`, the session git config
   and the plan — no mirror fetch, no `objects/info/alternates`, no mirror mount, nothing of another session reused.
   This holds for every run type (dev, test, merge, research, design, parallel test, chat, both controllers). On the
   docker runtime the clone step is a **first container of the run** (`<run id>-clone`: the run image, `argv true`,
   the session mounts, user, `VIBEM_CLONE_PLAN`, the session secrets over stdin, the run's network policy and DNS/hosts
   entries, memory ≤ 1 GiB); host runs run the script as a node child process (the copy the node's build ships in
   `@vibem/node/dist/vibem-clone.mjs`, so image and native installs have it — VM-972; else the source tree's; without
   either the node prepares the repos). Then the node finishes the session on the fresh clone, before the agent's container:
   `afterClone` records the start commits and missing reference repos the step reported, refuses a start branch/tag
   no repo has, generates the rule files (§6.3) and excludes them when untracked, reports what the other repos brought
   (`fetched`, VM-772: the tracked head against the one this node saw at the project's last session start, kept as
   commit ids in `<root>/<slug>/tracked-heads.json`) and writes `state.json` (`cloned: true`). Attachments, worktree
   context (repo map, code search), the project image's `.vibemachine/` and host setup scripts then read the clone as
   before. A **kept session** (an interactive turn, a resume, a takeover of it) has `state.json` and keeps its clone:
   no plan, nothing cloned or fetched; only a new session clones. SSH repos clone in the run through the proxy too
   (task VM-961, §4.2 read proxy).
   *Stalled clones (task VM-1560):* the script runs every git command with `--progress` under a no-progress watchdog:
   `VIBEM_CLONE_STALL_S` (default 120) seconds without a byte from git kill git with its process group and fail the
   step with the stage it was in — `ref listing` (no answer to the ref advertisement or negotiation), `pack` /
   `pack (resolving deltas)`, `checkout` — and a hint; a command is capped at 30 min. A pack request that waits longer than that in the master's
   git proxy queue (`git.proxy_queue_wait_s`, §4.2) fails the same way in `ref listing`. While git moves the script prints
   `vibem: clone: progress {repo, stage}` (at most every 15 s). The node wraps every clone step in a backstop: no
   output for 5 min before the first marker, or for 4 min after a progress marker (35 min for an image without them),
   stops the step and fails the run with `the clone step made no progress … (<repo>, stage: <stage>)`. Each clone
   fails on its own: nothing on the node serialises clones, so a stalled one never holds up the next. The egress
   sidecar's tunnels and TCP forwards use TCP keepalive and a 30 s connect timeout, so a half-open connection to the
   master ends instead of stalling a run.
   *Stall snapshot (task VM-1569):* before a stalled step is stopped the node captures, best-effort and within 5 s,
   what it was doing: its processes (`docker top` with state and wait channel; a host run's process tree from `/proc`),
   its TCP sockets (`/proc/net/tcp*` by exec: addresses, state, send/receive queues), and for a container its
   networks with IP, MAC, age, endpoints (address or MAC clashes flagged) and how many of the node's sessions hold
   each. A one-line verdict says whether git's remote helper hung on an open connection or no git ran at all (the
   entrypoint still in `read`: the session secrets never arrived). The script's own stall kill prints
   `vibem: clone: stall {repo, stage}` and waits `VIBEM_CLONE_SNAPSHOT_S` (default 5, 0 = none) before it kills git,
   so the node captures the hanging git; the node's backstop captures before its stop. The text (redacted, at most
   6000 characters) is added to the `failed` marker (`snapshot`) and shown in the output of the failed `workspace`
   step (`vibem run log --system`); a failing capture is only logged by the node.
   *Node-prepared sessions (task VM-955):* where the run cannot clone itself — a master without the proxy, a run
   image without the clone step (it prints no marker), a host run without the script, an SSH remote under a master
   whose proxy does not serve SSH (no `VIBEM_GIT_READ_PROXY_SSH`) — the node clones each repo **fresh into the
   session** before the run starts: `git init` in the session dir, `origin` = the record URL, a fetch of every branch
   as `origin/*` with the node's credentials for that repo (command line and env only, never in the repo's config;
   SSH repos through the master's proxy with the node token, VM-963), then the same start as the clone step (start ref, else the continued
   session branch, else the tracked branch; reference repos detached, an empty directory when their branch is
   missing; an empty remote leaves the branch unborn), rule files and the `fetched` report from `tracked-heads.json`.
   No shared mirror, no `objects/info/alternates`, nothing of another session; the run mounts only its session `ws`
   (rw) and `meta` (ro).
   **Workspace terminals and scripts** (task VM-971) check out the same way on a Docker node: the master gives them a
   read-only proxy token for their project's repos (revoked when they end), the node writes the clone plan, runs the
   clone step in a short first container of the session (`<id>-clone`, the node's run image, the session's mounts,
   user and network; a terminal's memory cap, a script's resources) and finishes with `afterClone`; their own
   container then gets the master's CA file and the proxy's host entry when the proxy is TLS. A failed clone refuses
   the terminal or fails the script with the clone step's reason. A restarted node salvages a terminal from its saved
   checkout (task 498) without cloning again. Without the token (an older master), on another runtime or with an image
   without the clone step they keep the node-prepared checkout.
   *Post-run git without the shared mirror (task VM-953):* commits, changed paths, the push after the run, push on
   demand (§6.5) and salvage (VM-155) import the session branch from the (checked, untrusted) session repo into a
   node-owned **staging repo per session** (`<root>/<slug>/sessions/<id>/push/<repo>.git`: never mounted, removed with
   the session). A push first fetches the remote's branches into it with the node's credentials (mostly known
   objects: the import brought the session's history), runs the size/core-dump check (VM-675) against them and pushes
   to the record URL (SSH repos: the proxy with the node token, VM-963). Node-side merges (task 333, `git.merge`, generic
   remotes with a vault credential only; SSH remotes merge on the master since VM-963) fetch the remote into a throwaway
   bare repo (`<root>/<slug>/merges/<id>.git`, full history for the merge base) and remove it afterwards. A later session
   continues its branch when the remote still has it.
   *What is left of node repo copies (task VM-955):* no run path reads, fetches or mounts a node-wide repo. The only
   node-owned repos outside a session are (a) the **file browser's copy** `<root>/<slug>/browse/<repo>.git` (§14.1:
   bare, every remote branch as `origin/*`), refreshed best-effort after each push of a run branch from this node with
   the node's credentials for the repo, read only by the `files` command at a ref; (b) the throwaway merge repos
   above; (c) `tracked-heads.json` (commit ids only). Backups never contained node workspaces (§15: node caches and
   workspaces stay out; repos are backed up on the master/git side). The old per-project mirrors
   (`<root>/<slug>/mirrors/`, before VM-955) are removed by the node at start and after each release once no session
   of the project borrows from them any more (a session prepared before VM-955 has an alternates file in its workspace
   repo); a kept old session (an idle chat) gets its own copy of the borrowed objects (`git repack -a -d`, alternates
   dropped) on its next turn, so its next release or the next node start removes the mirror. A post-run import still
   accepts that one alternate (the old mirror of the same project) until then.
3. Node builds/pulls the project run image (cached by Dockerfile hash, built natively for the node arch). Task 34:
   the context is the workspace's `.vibemachine/` directory; the cache key is 16 hex chars of sha256 over the base
   image id and every context file except `rules.md`/`README.md`; the image is `vibem-project-<slug>:<key>` (+
   `:latest`) with labels `vibem.project`, `vibem.cache-key`, `vibem.base-id`; without a Dockerfile the run uses
   `vibemachine-run:latest`. Concurrent runs of a project share one build; build lines stream to the caller.
   With a registry (task VM-208, §17.40) the node pulls `<registry>/<namespace>/<project>-run:<key>` before building
   (trusted only with the matching `vibem.cache-key` label) and pushes its build there, so another node pulls instead
   of rebuilding; a missing base image is pulled as `<registry>/<namespace>/vibemachine-run:<master version>` (a local
   build stays the offline fallback). Registry failures never fail the image: the node builds. The key covers the base
   image id, so nodes share a project image only on the same base (one pulled from the registry has the same id
   everywhere). *At run start (task VM-302)* every Docker run (not host runs) builds on its effective run image (the
   node's settings' `run.image`, else the master's run image below, else the node's own): `FROM vibemachine-run[:tag]`
   lines are rewritten to that image for the build (a temp copy of the Dockerfile; other `FROM`s stay), so the image
   matches the base the key was computed for. A context that is only the template's Dockerfile (one `FROM
   vibemachine-run…` line, comments aside, no other file) builds nothing: the run starts on the run image. Built,
   cached or pulled, the `image` step of the run log names the image and carries the build lines. A failed build does
   not fail the run: the step warns with the log tail, the session runs on the base image and its prompt gets a
   workspace note so the agent can fix the Dockerfile. Docker runs on protocol-31 nodes get the project's node-only
   `VIBEM_REGISTRY_AUTH` whenever a registry is configured (before VM-302 only with a master run image).
   *The run image itself (task VM-298):* the master sends its own `VIBEM_RUN_IMAGE` (e.g. `vibemachine-run:prod-<sha>`)
   as `run.start.master_image` with every Docker run. A node runs it when its Docker has it; else, with a registry, it
   pulls `<registry>/<namespace>/<name>:<tag>` (Engine API, the node-only `VIBEM_REGISTRY_AUTH` of the run's session
   env as `X-Registry-Auth`; protocol 31+ nodes only) and tags it locally; else it runs its own `VIBEM_RUN_IMAGE` and
   the run log's `container` step warns which image is missing and why. A node's `runtime.run_image` setting still
   wins; host runs have no image. So a node of another architecture runs the master's image once it is in the
   registry for that architecture: the pull tries the multi-arch tag, then `<tag>-<arch>`. The run image
   is never built on nodes (VM-1581): a published `VIBEM_RUN_IMAGE` (GHCR, multi-arch) reaches nodes through node
   updates; a local one through the deploy scripts.
4. Node starts the container with: workspace mount, the per-project package cache (`/vibem/cache`, below),
   account credentials (read-only), allowed secrets as env, generated MCP config, `VIBEM_API`, `VIBEM_TOKEN` (run-scoped),
   resource limits, exposed devices, network policy (push targets enforced by a git credential helper that only
   knows allowed remotes). Docker runtime (task 36): container `vibem-run-<id>` with the label contract (§17.28),
   memory = memory+swap, CPU and PID limits, the image's non-root user, `no-new-privileges`, init process, never the
   host network; output streamed from an attach made before start; exited containers are removed; on node start
   managed run containers of runs that are no longer active are removed (orphan reaper) — only those labelled
   `vibem.node=<this node>`, as several nodes/masters may share one Docker daemon (task 232).
   **Re-adoption (VM-1661, owner 2026-12-12):** a Docker run outlives a restart of its node agent. While its container
   runs the node keeps an adoption state next to the run's salvage bookkeeping (`<data>/terminals/runs/<id>.json`:
   the container id, the `run.start` message without prompt and attachments, how many output lines it already sent
   to the transcript, what they told — result, limit, error, the provider session — the account lease, a changed
   time limit; never secrets), written every 2 s while something changed and on a clean stop. At start, before the
   agent connects, the node re-adopts every run whose labelled container (`vibem.node=<this node>`, running or exited
   while no node watched it) is still there: the run is active again, so `hello` lists it and the master keeps it
   `running`; its transcript spool stays open (the seq continues). Once connected it asks `secrets.request` with
   `adopt: true` (protocol 47): the master answers only while it still lists the run as `starting`/`running` on that
   node, with the run's env **without** a new run token or MCP tokens (the session keeps the ones it holds; nothing is
   revoked). The node then reads the container's log after the lines already sent — what the session wrote while the
   agent was down follows at once; lines of the last 2 s before a crash may repeat — re-takes the account lease, the
   time limit (still counted from the container's start), the time-left warning, the egress sidecar and project
   network, and finishes the run as usual (exit report, post-run git). The run log gets a `session` warning naming
   the restart, the line the transcript continues after and the gap. Docker closed the session's stdin with the old
   attach (`StdinOnce`: the EOF a CLI needs to end), so an adopted session without a stdin relay (below) takes no steer
   or live input; its turn's result arms the exit timer as for a closed stdin (VM-966). A master that ended the run meanwhile (lost after the
   grace, stopped) refuses: the container is stopped and its work salvaged (VM-155). A master too old for `adopt`
   gets the run stopped and finished normally (post-run git). Docker-in-run (task 97): the proxy socket lives in a
   directory of its own (`<session>/docker/docker.sock`, else `<data>/sock/<run>/docker.sock`) that the container
   mounts at `/run/vibem-docker` (`DOCKER_HOST=unix:///run/vibem-docker/docker.sock`; the socket file is also mounted
   at `/var/run/docker.sock` for tools that ignore `DOCKER_HOST`, which loses it at a restart): a re-adopting node
   starts the run's proxy again on the same path, with the tags the run created (VM-884).
   **Stdin relay (VM-1673):** a session with live input (steer, chat messages) reads its stdin from a relay inside the
   session instead of a pipe of the node process: the node prepares an io dir (`<session>/io`, mounted at
   `/run/vibem-io`) with a named pipe `stdin`, and the command runs as `sh -c <relay> vibem-stdin <io dir> <argv…>`,
   which copies the pipe into the command's stdin with `cat` in a loop: when the node process goes, its end of the
   pipe closes, `cat` ends and the loop opens the pipe again for the next node process; only the end marker
   `stdin.eof`, which the node writes before it closes its end on purpose (`endInput`), ends the loop and gives the
   command its EOF. The container's own stdin then carries the secrets line only. A re-adopted session with a relay
   takes input again (steer, chat messages; its message and result counts are in the adoption state), and an
   interactive session with one is adopted like any run. Linux nodes only (the pipe is shared through a bind mount, so
   the containers must run on the node's kernel: not with a daemon that says it is Docker Desktop;
   `VIBEM_STDIN_RELAY=0` turns it off); a shared session container
   (the global controller's chats, VM-2121) has none.
   **Host runs (VM-1673):** a host run's systemd unit no longer depends on the node process: `systemd-run` starts it
   without `--wait`/`--pipe`, its stdout and stderr are appended to files in the unit's dir
   (`<data>/runtime/host/runs/<unit>/out.log`, `err.log`; `StandardOutput=append:`), its stdin is the relay above
   (the io dir bound at `/vibem/io`, `StandardInput=null`), and the node polls the unit's state for its end (a unit
   that exited 0 is unloaded, which reads as exit 0; a failed one keeps its exit status or signal). Output is read
   from the files as the reader asks for it, so a stalled reader holds nothing and the command never waits for it.
   The adoption state of a host run names its unit and the byte offsets of both files the transcript has
   (`cursor`); a re-adopting node reads on from there (no repeated lines) and keeps the unit's terminals (its user and
   workspace). The unit's state file keeps what `exec` needs (user, cwd, plain env; no secrets).
   Not adopted, and reaped + salvaged as before: runs with an attached browser session (it lives in the node process),
   interactive sessions without a stdin relay (they resume from idle), runs of a runtime whose sessions are node
   child processes (the macOS host runtime), and runs whose container or unit is gone. The heartbeat lists the
   adoptable runs (`adoptable_runs`): a node update waits only for the others (§4.7.0).
5. Adapter starts the CLI with the assembled prompt (§6.3); events stream to the master.
6. On exit: push agent branches, report commits, usage, progress; master merges (§6.5), updates tasks, decides next.
7. `MAX_RUN_MINUTES` → graceful interrupt (SIGINT, then wait 2 min, then kill), counts as completed.
8. **System log** (task VM-54): besides the agent's transcript every run has a system log of its lifecycle steps
   (`run_log` table, deleted with the run): `queued`, `placement` (node, model, account and why), `dispatch`, `end`
   (status, reason) and `merge` (one per repo) from the master; `secrets` (names only), `workspace`, `tools`,
   `container` and `push` from the node (`run.step`, protocol 24 — older masters get none), `session` (agent
   started, image, CLI) from the node's `run.status`. Each entry: `step, state (started|ok|warn|failed|info), at,
   duration_ms` (the entry that ends a step), `source`, a one-line `detail`, the step's `output` (stderr tail ≤ 8000
   chars; secret values masked on the node and redacted again on the master) and a fix `hint` for a failed step
   (from the error text, else the step's default). Entries stream as the ephemeral event `run.log {run_id, entry}`;
   `GET /runs/:id/log` serves them (`format=text` adds the plain text).
   `git` (task VM-1570): the master's git proxy traces the run's clones, fetches and pushes as `info`/`warn` lines —
   a ref listing served (HTTP status, ms) or refused (busy), a pack transfer queued (position, running), admitted
   (waited), refused (queue full, waited too long), given up by the client while it waited, and ended (`ok`, `client
   gone`, `error (<upstream error>)`, `timed out`; ms, bytes down and up). Lines name the repo and the service (`node`
   for the node's own token, VM-963), never a token or URL; at most 12 per run and repo in 10 min, then one line says
   the rest is left out. So a clone that hangs shows whether it reached the master and where it stopped.
   A transfer that stalls, is cut, or that the client gives up on (the node's watchdog) or stops reading for 60 s adds
   one `proxy view (<why>)` line (task VM-1716): bytes read from the upstream vs written to the client, the time of the
   last read and write, the upstream answer's state and kernel recv-q, the proxy's own write buffer and the client
   socket's kernel send-q (from `/proc/net/tcp`, what `ss` shows), and a verdict — the upstream stopped sending, the
   proxy holds unwritten bytes, the client side takes none (client or network), or (VM-2181) the upstream's answer was
   complete and handed on in full, so the client only closed before the end of the response.

### 6.2 Mode choice (per project, at run start)
**Pause points** (task VM-95, opt-in; nothing pauses by itself without one): the owner — or a controller on the owner's
word — sets a point per project: after given tasks reach review or done, or after a milestone's tasks are all done;
one-shot unless recurring (a recurring point fires again only after its condition stopped holding and turned true
again; a master restart or a project import is no new time, VM-2244). When it fires the project pauses (no run starts automatically; active runs and manual
starts go on, task VM-939), and a question "Paused: … — check and resume" asks the owner
(Resume now resumes; resuming any other way resolves it). With `focus` the scheduler gives out only the trigger's
tasks (and an allowlist) while the point is pending — the replacement for gate tasks every new task had to depend
on. API.md "pause-points". UI (task VM-175): *Pause after this* in the task and milestone drawers (a dialog: done or
review for a task, focus, every time; once set the drawer names the point with Remove) and the pending points as chips
with Remove under the project header. `GET /scheduler` (per project) and `vibem run mode` (`next-mode`) carry `pause
{paused_by, pending[]}`: the point that paused the project while its question is open, and the pending ones; the
scheduler's reason then reads "the project is paused — pause point reached: <label>: automatic runs stopped; …". Project controllers get
`list_pause_points` / `create_pause_point` / `delete_pause_point` in their default vibem-mcp allowlist (the global
controller has the `projects` group).
**Pre-merge gates (task VM-1706):** after `merge`, a pending pre-merge gate hold (§6.5) chooses `test` (`N pre-merge
gates waiting (held merges)`) before the cycle rules below: its branches are unmerged and its review tasks wait for
it, so the VM-1540 "test waits" note does not apply to them; a forced mode still wins.
**Direct mode phases (task VM-1785, `workflow.mode` direct, the default):** dev, merge and test take turns and never
overlap; the phase is read from the project's runs (nothing extra is stored) and replaces the cycle rules below in that
mode. A **dev phase** is one dev run, or one per unpaused lane with dev work (at most `workflow.max_dev_runs`); more dev
runs start only beside dev runs, while dev work is left and the phase (from its first dev run's start, after the last
merge or test run) is younger than `cycle.max_hours`. It ends when no dev task is left or at `max_hours` (`dev phase
closed after 5 h (max 4 h): waits for 2 dev runs, then merge and test`). With nothing active: a merge task first (the
**merge phase**: one merge run, leftovers the review handoff could not merge), a pending pre-merge gate, then the
**test phase** after a dev phase that ended or after a merge phase (one batch of test runs, up to
`workflow.max_merge_test_runs`), then the next dev phase; with no dev work, tasks to verify go to test. An active merge
or test run is its phase alone (only further test sessions join a running one). A forced mode keeps its rule. `GET
/projects/:id/next-mode` (`vibem run mode`) carries `phase {current: dev|merge|test|idle, dev_since, max_hours}` in
direct mode; the scheduler's lane streams say which phase they wait for. The project header shows it under the
scheduler line (VM-1787: "Dev phase · 35 min of 4 h: more dev work", the reason without its phase prefix; the phone
status strip has a "dev phase" item after the limits, its line in the sheet); parallel mode shows none.
**`workflow.mode` parallel (task VM-1786):** no phases and no cycle size: every mode starts as soon as its work is
ready, each up to its limit, beside the others (§17.35 "Parallel mode"). The choice (what a start without a mode takes,
and the next-mode view) is `merge` if a merge task waits → `test` for a pending pre-merge gate or a task in review a
test run can take (`tasks to verify`) → `dev` → nothing. The work cycle size (`cycle.size`, before: `alternation.
test_review_threshold`) is gone in both modes; stored values are dropped with a notice (§5 "Retired settings").
Owner can force a mode once (`vibem run start --mode test`; a waiting merge task still goes first). Run counters (dev
runs since the last test, VM-771) stay in the inputs for information only; `vibem run mode` (`GET
/projects/:id/next-mode`, `inputs.cycle {max_hours, in_progress, review, oldest_review_at}`: dev tasks in progress and
in review, merge, design and research tasks and tasks behind an owner's merge hold not counted) shows
the choice and its inputs; the reason is recorded in the `run.queued` event (decision of 2026-11-26). Without work the
reason names what ready dev tasks wait for (`no work in any mode; ready dev tasks wait: FIR-1 needs devices esp32 (none
free on a ready node)` — a device, a GPU, a dependency; task VM-398), also in `GET /scheduler`.
**Review tasks no test run can take (task VM-1540):** when tasks wait in review but none is test work (each waits for
a merge held for the owner's review — its hold task, VM-856 —, an unmerged branch or a pending dependency), no test is
due on the counters (threshold, hours) and no verify fallback starts one: such a run would end at once, and
repeated empty runs raised "runs without progress" items. `inputs.test_held` and the reason (`dev task ready; test
waits: review tasks wait for the owner's merge review VM-1532`; without dev work `no work in any mode; test waits: …`)
say why, also in `GET /scheduler`; the reason keeps the `; test waits: …` part when it also names what the ready
dev tasks wait for, and `inputs.review_skipped [{key, reason}]` (at most 20) lists each review task no test run takes
with its first blocker (`vibem run mode` prints them, the project header shows "Not tested now: …" (phone: a "Not tested" status strip item), the task drawer
"Not tested", VM-2175); the held-merge approval card stays the one inbox item. Once the owner merges (the
hold task is done) the next pass starts the test. Parallel test sessions (VM-333) count only review tasks a test run
can take. An owner-forced test (`--mode test`) still runs.
**Mode windows** (task VM-188, `schedule.mode_windows.{dev,test,merge}`) were removed by workflow v2 (VM-1601):
`schedule.work_windows` holds every mode of a project; stored values are dropped with a notice (§5 "Retired settings").
**Batching (task 532, owner M5.5 feedback; cycles VM-1606):** fewer, fuller runs. A dev run keeps taking tasks
(`vibem next`, a task whose dependencies are in review and merged is ready, VM-923) while dev work and time are left
(no per-run cap; `prompt_builder.dev.max_tasks` is gone; in direct mode until the dev phase closes, below); a test pass
verifies its cycle — its prompt lists the tasks in review, oldest first, up to 20 (`TEST_RUN_MAX_TASKS`, VM-1786;
`prompt_builder.test.max_tasks` and then `cycle.size` set it before), each with its latest
handoff (≤ 800 chars) and the owner's answered inbox items linked to it (≤ 300 chars each; task VM-140) — instead of
only the task the run started for. The test prompt states the loop (task VM-511): take a task with `vibem next`, verify
or reject it, call `vibem next` again; end only when it has no task, the cycle's tasks are settled or it answers
`too_late_in_run`, and say which in the summary. A test run that writes its summary while tasks still wait for it and
time is left is told once to continue (the `continue` answer of `POST /runs/:id/summary`, event `run.continue_nudge`;
not after 20 settled); run stats count the tasks per test run (`test_tasks`). One work run per project at a
time, so no second test run is queued beside one. The run list (UI, `vibem run ls`) shows how many tasks each run
worked on (`run.task_ids`). **Cycle gate (tasks VM-88, VM-1606; since VM-1786 the end of the direct-mode dev phase):** in `workflow.mode`
direct, once the dev phase is `cycle.max_hours` old and a following phase has work (dev tasks in review, a ready merge
task; not review tasks waiting for dev work or the owner — a dependency or subtask that is ready, blocked, in the backlog,
waiting for an owner check or verified and waiting for the owner's approval, or a design waiting for its review item —,
which no test run can take, VM-2037, VM-2243), a dev run asking for a task that is not its own — `tasks/next` (unless it returns the run's own unfinished task)
and `tasks/:id/start` — gets 409 `cycle_full {hours, max_hours}` ("the dev phase is over") and its prompt tells it to
finish the current task, hand it over and end the run, so the merge and test phases follow. Parallel mode has no gate
(before VM-1786 a full cycle of `cycle.size` tasks gated both). While the gate is closed the scheduler starts no dev
run in any start path (lanes, the main/auto stream, direct, parallel; VM-1873): it would get `cycle_full` and end
empty; the project and its streams wait with `work cycle full: … waits for the merge and test pass` until a test pass
frees the cycle. The scheduler **starts a dev run's first task at
dispatch** (unless the dev phase closed; as merge runs do, VM-195), so a queued run holds its task, and `start` of a
task the master already started for the run is a no-op. Test runs and the owner are not gated. A task the run
filed itself (`created_by` `run:<id>`) counts as its own (VM-881): it may start, review and be handed that task, and
`tasks/:id/review` of such a task in `ready` starts and reviews it in one step (its fix is already committed). The gate
has no switch (VM-1601; `alternation.review_gate`, VM-305, is gone).
**Review-queue limit (task VM-2126, owner 2026-12-17; the VM-88 gate back for every `workflow.mode`):**
`workflow.max_review_tasks` (global and project, owner-only, default 15, 0 = off; `alternation.test_review_threshold`
and `cycle.size` migrate to it) caps the dev tasks waiting in review, counted as the cycle counts them
(`inputs.cycle.review`: not merge/design/research tasks, designs awaiting their review item, tasks behind an owner's
merge hold or waiting for dev work or the owner as above — so the pause never waits for work only dev or the owner moves). At the limit dev
is paused: a dev run asking for a task that is not its own (`tasks/next`, `tasks/:id/start`, the dispatch start of a
queued run's first task) gets 409 `review_queue_full {review, limit}` and its prompt tells it to finish the current
task, hand it over and end the run (its own tasks and those it filed stay allowed, as above); the scheduler starts no
dev run in any start path and test runs start at once, up to `workflow.max_merge_test_runs`, without waiting for
`cycle.max_hours` (parallel: beside the running dev runs; direct: the dev phase closes as at `cycle.max_hours`, the
test phase follows its last dev run, or starts at once when none is active). The gate is checked before `cycle_full`.
Below the limit dev work resumes on the next pass. `GET /projects/:id/next-mode` answers `review_queue {review, limit,
full}` (absent at 0) and its reason names it ("dev paused: 15 in review, limit 15"); `vibem run mode` prints a
`review queue:` line, the scheduler status waits with the reason, and the project header (every tab, the run page
too) and the phone status strip show "Dev paused: 15 in review, limit 15".
**Stored work cycles (task VM-1607, proposal VM-1592 §4.5):** the master numbers the batches in a `cycles` table
(`seq` per project, `state` filling → full → testing → done, `size`, `opened_at`, `full_at`, `test_started_at`,
`done_at`, `closed_by`: `max_hours` | `no_dev_work` | `pause` when closed before its size) and `tasks.cycle_seq`. A dev
task joins the filling cycle when a dev run starts it (the first start opens cycle 1); owner starts and merge, design
and research tasks join none. Cycles opened since VM-1786 have no size (`size` 0; before, a cycle was full at `size`
tasks) and close when a test pass starts; while it fills, a task that goes back to ready,
blocked, waiting, backlog or is cancelled leaves it, and a rejected task (review → ready) leaves its cycle in any state
and joins a later one when a dev run takes it again. A test pass (the project's first active test session, `run.started`)
tests the oldest full cycle, or closes the filling cycle early when it has tasks in review (`max_hours` when its
oldest review task waited that long, else `no_dev_work`); the pass ends with its last test session (`run.ended`): the
cycle is done and its tasks still in review or in progress move on to the filling cycle. A testing cycle that no
active test session holds when one starts is left over from a missed pass end (master restart, lost run; VM-1874): it
is done first and the session starts a pass of its own. Only test sessions that started before it hold the pass
(VM-1974): sessions queued with it, or started after it, join the new pass. The record names the batches for the view, pause after this cycle and the measures. `GET
/projects/:id/cycle` (`vibem cycle show`) answers `{filling, testing}` with each cycle's task counts; `next-mode`
carries it as `cycles`, `GET /scheduler` as the project's `cycle` line (`cycle 4 filling 3 tasks · cycle 3 testing 6/10`; `n/size` only for cycles with a size),
and the project header shows a pill (`cycle 4 · 3`, `· testing 3`). **Context guard:** an internal safety net, not a
setting — a dev run whose last reported context (`context_tokens / context_window`) is above 60 % gets 409
`context_full {context_tokens, context_window, share}` from `tasks/next` for any task that is not its own: it finishes,
hands over and ends; a fresh run takes the next task.

**Context thresholds** (VM-1679): `context_limits.<kind>` sets `warn` and `critical` per session kind (`dev`, `test`,
`merge`, `research`, `design`, `controller`, `chat`, `global_controller`): tokens of the session's current context, or
a share of its context window when ≤ 1; an absolute value is capped at 80 % (`warn`) / 95 % (`critical`) of a known
window, so the defaults (work modes 300k/600k, side modes and controllers 400k/700k) also fit 200k sessions; without a
known window a share applies to 200k. The master checks them whenever a transcript reports the session's context. An
unattended run past `warn` is steered once ("context N of M: finish the current step, commit, push, update the
handoffs and end"; `stamps.context_warn {tokens, threshold, window, at}`, event `run.steer`), takes no new task (409
`context_limit {context_tokens, threshold}` from `tasks/next` and `start` for a task it has not claimed) and, when it
ends succeeded, ends with the reason `context limit`; the scheduler's next run continues from its handoff. Past
`critical` it gets a soft stop (§17.19, kind `context`, "context critical: …") — not a failure. Controllers are
refreshed at their `warn` once idle when the next message comes (above), and right after a turn that ended past
`critical` (VM-1681). A session without live input (Codex exec) cannot take the steer: it is stamped all the same
(`context_warn.delivered: false`), the `run.steer` event says the steer was not delivered, and its next request for a
task gets the 409. The run page shows a work run's context against its window with ticks at `warn` and `critical`;
`GET /usage/efficiency` counts the ended work runs per status and end reason (`ends`, `context limit` its own row, Usage
› Efficiency › Run ends; VM-1681). The internal 60 % guard
(`context_full`) stays as the safety net.

**Pause after cycle** (task VM-945): the Pause control's dropdown (*Pause now* / *Pause after cycle*), `vibem project
pause --after-cycle [--fixups include]` or `vibem pause-point add --after-cycle` add a pause point of kind `cycle` over
the work in flight (tasks in progress or in review, and the active runs' tasks). While it is pending the project
**drains**: `tasks/next` gives dev and side-mode runs no new task (so no new run or lane starts; the reason says the
project drains), active runs keep their own tasks and finish, their branches are merged (merge runs for conflicts) and
test runs verify the cycle's tasks as usual. Fix-ups a test run sends back stay in ready (`fixups: leave`, default) or
are the cycle's work (`include`: dev runs take only them). When no run of the project is active (chats and controllers
aside), no merge of an ended run is in flight and none of the cycle's tasks waits for its merge or test (or, with
`include`, a dev run; a review task waiting for the owner or for dev work the drain does not move is left over, VM-2037, VM-2243), the point fires: the normal pause plus the question "Paused after the cycle — check and resume"
with the cycle's tasks done, merged, tested and left over. The header shows a `draining` pill and a line with what
still runs and Cancel; resuming a draining project (`vibem project resume`, Cancel) removes the point. `pause.draining
{id, since, fixups, waiting[]}` in `next-mode` / `GET /scheduler`, whose reason appends "draining (pause after cycle)".

#### 6.2.1 Side modes (VM-112, owner 2026-11-29/30)
**Since VM-1839 (owner 2026-12-13, part 1 of VM-1727) research and design are kinds of dev work, not run modes.** Dev
runs take `ready` research and design tasks like any other (no side slot, no routing to side runs; `taskRoute` says
`research → dev run (research rules): writes only …`). The task's type picks the rules, read from
`task_types.<type>` (VM-1840; `write_paths`, `max_tasks`, `guards`, and for design `approval`, `concurrency`,
`variants`); everything else (provider/model/effort, network, MCP, skills, accounts, placement, prompt builder options)
is the dev run's. A different model for such tasks is a `model_policy` rule `when: {modes: [dev], types: [design]}`.
**Migration (VM-1840):** `migrateConfigLayer` rewrites a stored layer that still has the old mode keys, each change
with a notice: `modes.<kind>.write_paths|max_tasks` (design also `approval|concurrency|variants`) move to
`task_types.<kind>`, `guards.run.<kind>` to `task_types.<kind>.guards`, a `modes.<kind>` provider/model/effort becomes a
model rule for dev runs of that type (first in the layer's rules; a layer without rules of its own gets the model
table's `models.<kind>` row instead, so it keeps inheriting the rules, and a layer an earlier sweep gave the rule plus a
copy of the built-in rules is repaired the same way, VM-2027), a model rule's `when.modes` research/design becomes
dev with that type, and every other research/design copy (`enabled`, `task_types`, `max_run_minutes`, `run_as`,
`runtime`, `network`, `placement`, `limits.fallback`, `context_limits`, `mcp`, `skills`,
`vibem_mcp.tools`, `prompt_builder`) is dropped: dev runs use the dev value. A value already set under `task_types` in
the same layer wins. Runs recorded as `research`/`design` read the dev settings (`configModeOf`). The rules:
- **One kind per dev run.** A dev run's kind is its first task's (dev, research or design): `tasks/next` hands it only
  tasks of that kind (any while it holds none; the reason names the others), and `task start` of another kind
  answers 403 (`a dev run of research work starts only research tasks …` / `a dev run that works on dev tasks starts
  no research task …`, with the research/design `hint` below).
- **Rules.** The kind's harness steps (below, with its `write_paths` and `max_tasks`) follow the dev harness in the
  prompt of a dev run whose task is of that kind (`# Research work` / `# Design work`), and come as `rules` with
  `tasks/next` when a dev run without tasks gets such a task. A dev run started for such a task (`vibem run start
  --task`) gets the model the model policy picks for its task. Its run guards are `task_types.<kind>.guards` (`vibem
  guard raise`), and
  its filing rules are the kind's (other types to `backlog` unless a task allows tasks).
- **Path guard and merge.** Its review merges nothing per task (`integrate` answers `skipped`): the work merges when
  the run ends, after the path guard below (reason `dev run of research work refused: …`, `run.path_guard` data
  `kind`).
- **Design review and variants** are unchanged: a dev run's finished design goes to its reviewer (with the design
  rules off a design task is plain dev work), and the scheduler still starts one dev run per ready design variant
  with the variant's profile while fewer than `task_types.design.concurrency` variant runs are active (`GET /scheduler`
  `side` lists `design` only while variants run or wait).
- Runs recorded with mode `research` / `design` keep their mode in history and its rules while they run.
- **Settings, start and CLI (VM-1841).** No screen offers research or design as a mode. Settings › General › How
  agents work is split into blocks (Models, Model policy, Context limits, **Task types**); the Task types block edits
  `task_types.research|design` (write paths, tasks per run, design approval, variants; a note says the guards are
  under Safety and isolation and the variant runs' concurrency under Work cycle). The prompt builder keeps the
  research and design harnesses, named "research tasks" / "design tasks", with no options of their own. Run now ▾
  and the Start a run dialog offer Auto, Dev, Test and Merge; a research or design task preselects Dev and is in
  Dev's task picker. The runs list's mode filter offers dev, test, merge, controller and chat; a saved
  `?mode=research|design` link still filters the old runs (the select shows that mode while it is chosen). A task's
  model override is edited per work mode (`dev` applies to its research/design tasks; an old research/design entry is
  kept, not offered). `vibem run start --mode research|design` exits 2 with a hint (`<mode> is a task type, not a run
  mode: … vibem run start --task <KEY> … or --mode dev`); `vibem run ls --mode` still filters old runs by them. Since
  VM-1905 `POST /projects/:id/runs` (and `/runs/preview`) refuse `mode: research|design` too: 400 `validation_failed`
  whose `details[{path: body.mode, message}]` carries the same hint; nothing starts. The pipeline `agent` step's
  `research` mode starts a dev run that follows the research rules (§17.45.10). Runs recorded in those modes stay
  readable (`RunMode`); an OOM retry of one, or a stuck-placement fix of an old item, starts a dev run.
The rest of this section describes side runs as they were; where it says "side run", read "a dev run of research or
design work" for the rules above, and for `modes.research|design.<key>` read `task_types.<kind>.<key>` (the keys that
moved) or the dev setting (the rest).

Side modes are unattended modes that run **beside** the project's work run: they investigate or propose and never
change product code, so they must not block or slow down development: `research` and `design` (VM-521), both in the
same list (`SIDE_MODES`) with their own config, task type, paths and harness.
- **Config** `modes.<side>`: provider/model/effort, `max_run_minutes` (no new task in its last min(30, ¼) minutes), `enabled`,
  `concurrency` (side runs of the mode per project at once, default 1), `max_tasks` (per run, default 3),
  `task_types` (default `[research]`), `write_paths` (globs, default `docs/proposals/**`, `docs/research/**`).
- **Slot.** After its work pass the scheduler starts, per active project (same pause, takeover, cooldown, setup-hold
  and work-window rules) and enabled side mode, one side run per pass while fewer than `concurrency` of them are
  active and a task of its types is `ready` — never an idle side run. Side runs do not count against
  `cluster.max_parallel_runs`, do not make the project busy for its work run (a dev or test run starts beside one)
  and do not count for the mode choice or slice fairness. Placement (nodes, accounts, per-node `max_runs`) applies.
- **Routing.** While the side mode is enabled, `ready` tasks of its types go only to its runs (any task `mode`);
  dev and test runs never take them, a test run still verifies one in `review`. Disabled: dev runs take them as
  before. `vibem run start --task <research task>` starts a research run; `--mode research` forces one.
- **Code a side task asks for (VM-1596/VM-1617).** A side run writes only its paths. When its task's acceptance needs
  changes outside them (code, tests, other docs, removals, migrations), the harness rule (research and design) is:
  finish the analysis or design, file the implementation as dev tasks (feature/bug/chore, milestone, acceptance,
  `depends_on`, the task key as the link back) and hand the task over with "implementation filed as <KEYS>". A side
  run's refused `task start` of another type (`a <mode> run starts only …`) names the rule (`details.hint`).
- **Type changes (VM-1617).** A task's type decides the mode that takes it (`taskRoute` in `@vibem/shared`: an enabled
  side mode whose `task_types` list it, `merge`, else `dev`). Changing the type of a task an active work run holds
  hands it back when that run's mode no longer takes it (a side run for a type its mode does not list, a dev run for
  a type a side mode takes now; test, merge and chat runs keep it): a running holder is steered to write its handoff
  and `vibem task release` it; a holder not running yet drops it, and an `in_progress` task no other run holds is
  released to `ready` (`task.released`) for the mode that takes it now. `vibem task add|set --type` print
  `mode: <type> → <mode> run[: writes only <paths>]` from the effective project config and, for a side-mode type
  whose title, description or acceptance asks for code changes, removals or migrations, a hint (no block); the web
  task forms and MCP results follow (VM-1618).
- **Path guard.** When a side run ends with pushed commits, every changed path must match `write_paths`; otherwise
  (or when the node could not list a pushed repo's paths) the run ends `failed` with the paths in its reason, a
  `run.path_guard` event is published, nothing is merged and the branch stays for review. Docs-only branches merge
  as usual (new files, no conflicts with dev).
- **Design (VM-521, of VM-217).** Task type `design`; `task_types.design` (`write_paths` `docs/design/**`, VM-1840);
  the model policy gives a design task Opus with high effort. Its built-in harness (`# Design run`, seeded as the global `design` prompt) reads
  `docs/DESIGN.md` and the mockups first, uses the task, the task it was filed for and their artifacts, may build and
  start the app on a 3101–3119 port to screenshot the current page, and draws every state (empty, loading, filled,
  error, dialogs, long and non-Latin text) at 1280 and 390 px as standalone HTML in `docs/design/proposals/<KEY>/`
  with a `README.md` (intent, states, responsive notes, components reused/new, open questions); screenshots go to the
  task (and its for-task) as artifacts; the run hands the task to review, never done. MCP `playwright`, skills
  `vibem-protocol` and `ui-testing` (since VM-1840 the dev lists); the dev builder options like research. With two side modes, a side slot without a ready task
  is `idle` in `GET /scheduler` before any reason to wait (scheduler off, paused), and the project header shows only
  side slots that are not idle. **Finish (VM-523):** when a design run sends its design task to
  review, the owner gets one `approval` item (gate `design`, options Approve / Request changes, linked to the design
  task and its asking task and the run) with the proposal folder, links to the task's screenshots and the run's
  handoff. A design task filed `--for <KEY>` (on create, or `for_task_id`/`type: design` set later — VM-544) makes `<KEY>` depend on it, so the
  implementation waits for the design (the dev harness says so). **Review (VM-218):** `task_types.design.approval`
  `owner` (default) | `controller` | `none` says who approves a design run's finished design. Every finished design
  gets the item; while it is open the design is the reviewer's: no test run takes it (`tasks/next` reason
  `<KEY> is a design waiting for its review item`), it does not count toward the review queue (mode choice,
  `review_queue_full`) or the review watchdog, and a task depending on a design waits for `done` — not `review` as
  for other dependencies. **Approve** → the design is done, the item resolved, its dependants become workable; their
  dev runs get an "Approved design — match it" block (design key, `docs/design/proposals/<KEY>/`, screenshot artifact
  ids, compare the e2e screenshots at 1280/390 px) in the run prompt's task section and in `vibem next`
  (`tasks/next` `designs`). **Request changes** (or a text without an option) → the design goes back to `ready`
  (attempts + 1, never blocked by `max_attempts`: the reviewer's rounds) with a handoff that starts with
  `Changes requested by <who> (design review, round <n>):`, the feedback, how to continue from the previous proposal
  on the merge branch and the previous handoff; the next design run gets it in its prompt and a new item when it sends
  the design to review again. The owner moving the design out of review resolves the item. `controller`: the item is
  sent to the project controller's session (review against `docs/DESIGN.md`, answer `approve` or
  `changes -m "…"`, or leave it open for the owner with `vibem inbox say`); controllers may answer design items only
  then; when no controller session can take it, the item's thread says it is the owner's. `none`: the design is done
  at once and the item is created already resolved, as a record. Headless design runs cannot read claude.ai artifact
  comments (no `ArtifactComments`, VM-536): the reviewer's feedback is the answer text and the item's thread.
  **Variants (VM-504):** `task_types.design.variants` (list of `{name?, provider, model?, effort?, accounts?}`, at most 4;
  empty or one = one design run) draws each design once per profile; a design task's label `variants:<n>` takes the
  first n (`variants:1` = none). The scheduler's design side pass first splits every ready design task whose
  dependencies are met and that has no subtasks into one design subtask per variant (label `design-variant:<name>`;
  name = the profile's, else its provider, numbered on repeats; the parent's dependencies, priority, milestone and
  acceptance; a description naming the folder `docs/design/proposals/<parent KEY>/<name>/`), then starts a design run
  for each ready variant no active run was started for (`{task}`) with the variant's provider/model/effort — the
  rest from the dev model choice for the design task when it is of the variant's provider, else
  the `models.dev.<provider>` cell (VM-1675) — and, when its `accounts` name accounts of the provider, only those (else
  the provider's accounts by priority, VM-1728), while `task_types.design.concurrency`
  allows: in parallel, or one after another. The run is stamped with the variant's name and accounts
  (`stamps.design_variant`, VM-2302): stamped runs count neither against `cluster.max_parallel_runs` nor as work runs of
  their project; the retry after an OOM kill keeps the run's provider/model/effort and the accounts, and a setup retry
  on another node or a session kept on a usage limit uses only those accounts. A refused variant does not hold the others. A variant its design run sends to review makes no item of its own; when the last live variant is in review the design gets one `approval` item (gate `design`, title `Pick a design for <KEY>: …`) with a section per variant (provider/model/effort of its latest run, the cost of its runs, its folder, screenshots, handoff) and the options `pick:<name>` per variant, `changes` (all) and `changes:<name>`; it lives while every variant it shows is in review, and while it is open the variants are the reviewer's (no test run, not in the review queue). **Pick** → the other live variants are cancelled with the label `not-chosen` (their files stay on the merge branch, their screenshots on their subtasks), the picked one is done and the design itself done (also when it has acceptance of its own) with a handoff naming the variant; its dependants' dev runs get the variant's folder and screenshots as the approved design. **Request changes** → each variant concerned goes back to `ready` with the feedback and its own folder in the handoff, gets a new variant run, and a new item comes when all are in review again. With `approval: controller` the controller gets the pick commands; with `none` the pick is still the owner's (nothing to choose by). `tasks/next` gives a variant
  only to its own run and no design run takes a design still to be split (reasons `<KEY> is a design variant: only
  the run started for it takes it` / `<KEY> is drawn in variants: …`); the parent is a container while its variants
  are open. `GET /scheduler` counts a design still to be split as ready work without splitting it. Each variant
  merges like any design run (separate folders, no conflicts). **Design tools (VM-524 finding, VM-536):** headless
  runs get no Claude Artifact tools (`Artifact`, `ArtifactData`, `ArtifactComments`, `ArtifactCheck`: off by default
  for `-p`/SDK sessions, and they need a full claude.ai `/login` — the vault's `claude setup-token` token, injected as
  `CLAUDE_CODE_OAUTH_TOKEN`, carries only `user:inference` and cannot publish) and no working `DesignSync` (it needs
  the design scopes of an interactive `/design-login`; its target, standalone claude.ai/design, closes 2026-12-14). So
  local HTML mockups in the repo are the default design path for every provider; the reference is the repo export
  `docs/design/mockups/` (plus an artifact export the owner attaches to a task), and the harness says so. The owner's
  live check (VM-558, DECISIONS 2026-12-04) confirmed the way to artifacts: a headless `claude -p` with a **full
  claude.ai login** and `CLAUDE_CODE_ARTIFACT=1` lists `Artifact`, `ArtifactData`, `ArtifactComments` (and
  `DesignSync`), reads an existing artifact and publishes one (Artifact publishes a local file, so the session needs
  Write). Runs do not get it yet: it needs a Claude node-login account (option B, VM-750, waiting for the owner's
  choice). Not verified: whether an injected setup token is refused, and Codex `image_gen` (option D, VM-751, after an
  owner-run smoke). The owner chose to verify first (VM-537):
  `node scripts/design-tools-check.mjs [--artifact <url>] [--codex-home <account dir>]`, run by the owner by hand on a
  node (never in the gate or a run), signs in once in a fresh private `CLAUDE_CONFIG_DIR` and spends at most 3 small
  Claude sessions (haiku, low effort, ≤ 4 turns: login + `CLAUDE_CODE_ARTIFACT=1` tool list and a tiny publish, a read
  of the given artifact, an injected `CLAUDE_CODE_OAUTH_TOKEN` + `CLAUDE_CODE_ARTIFACT=1`) and 1 Codex `image_gen`
  call; it writes a redacted `report.md`/`report.json` (private transcripts beside them) and deletes the login.
- **Harness.** Built in (`# Research run`): the shared protocol, read before writing, cite sources, write only under
  `write_paths`, memory for non-document findings, no implementation tasks unless the task allows it (then
  `backlog`), the proposal format (question, current state, options and trade-offs, recommendation, phased plan, open
  questions, sources), at most `max_tasks` tasks. Since VM-1840 the dev builder options (forbidden actions, extra
  text) apply; the prompt builder still shows the research and design harness (preview, edit, project override)
  without options of its own. The built-in text is seeded as the
  global `research` prompt like dev/test/merge (VM-262); an edited one (global or project) replaces the built-in
  steps, an unedited one follows the built-in text and `write_paths`/`max_tasks`. Settings show
  `task_types.research.*`; the prompt builder lists the research harness beside dev/test/merge (preview, history,
  project override); MCP and skills lists are per session mode (`SESSION_MODES`: dev, test, merge, controller, chat).
- **Asking task (VM-225).** Any run (or the owner, a controller) files a question as
  `vibem task add "<question>" --type research --for <KEY>` (`for_task_id`, same project); the dev harness says so.
  When the research task goes to review, its handoff (the proposal's path and recommendation) is put in front of the
  asking task's handoff as `Findings of <KEY> (<title>): …`, so the asking task's next run reads it first; the asking
  task does not wait for it. Deleting the asking task detaches the link.
- **Task gate (VM-225, amended by VM-880).** A side run files tasks of its own mode's types as asked and tasks of any
  other type (implementation work) as `backlog` whatever status it asked for, so the owner or a controller reviews
  them before a run picks them up; it sets their priority. `allow_tasks` (`--allow-tasks`, set by the owner, a
  controller or a dev run filing the task; a side run cannot set it, no run can change it later) has one meaning:
  side runs working on the task may file `ready` follow-ups (the status they ask for). Several at once:
  `vibem task bulk` (`POST /tasks/bulk`, create ops only for runs).
- **Retrospectives (VM-15).** With `retrospective.every_tasks` set (global or per project; default off, each one is a
  research run), the master files one research task `Retrospective: the last N done tasks` (label `retrospective`,
  priority 3, `allow_tasks`) once that many tasks reached `done` since the previous retrospective was created —
  counted from the event log, not clocks; the first one after turning it on looks back one period only. One is open per
  project at a time; tasks done meanwhile count for the next period, which may be filed as soon as it closes. Its
  description is built by code from stored state (no provider usage): the period's done tasks, test-run and owner
  rejections with their notes, tasks done only after more than one attempt, failed/lost/limited work runs with their
  reasons, bugs filed by runs. The research run groups failures by cause (only recurring or costly ones count) and files
  one proposal per cause: a task labelled `retro-proposal` (backlog, through the task gate) or a `vibem controller
  request` for prompt, rule or setting changes; it never edits those itself. Code: `packages/master/src/tasks/retrospective.ts`.
- Open research tasks need no migration: routing is by task type, so `ready` tasks of type `research` already go to
  research runs while the mode is enabled; audits that file tasks get `allow_tasks`.

### 6.3 Prompt and context assembly
Order (stable → dynamic, so prompt caching hits):
1. **Harness** (global prompt, per mode): run protocol, `vibem` usage, commit discipline, test rules, UI testing rules,
   background-process rules, safety gates. Condensed from an earlier file-based session harness (task 44:
   `packages/master/src/prompts/harness.ts`, ≈ 930 tokens dev, 940 test, 720 merge, 990 controller (incl. its "What you can and cannot do" constraints, VM-75, and the command reference, VM-814); a test checks
   that every `vibem` command and option they teach exists and that §16 is covered; global prompts still equal to an
   earlier default are upgraded on master start, owner edits never).
2. **Project rules** (workspace `CLAUDE.md` / `AGENTS.md`, generated from one source `.vibemachine/rules.md`).
   Task 45: the node writes both (identical: a generated note + `rules.md`) into every new session's workspace before
   the run starts; the CLIs load them themselves, so they are not repeated in the prompt and carry no harness text.
   Copies the repo does not track are excluded via `.git/info/exclude` (never committed); tracked generated copies
   (a project that wants them committed, `git add -f` once) are refreshed in place; a rule file without the generated
   note is hand-written and kept; symlinks and sources over 256 KiB are ignored.
3. **Project state** (memory `state`, capped size).
4. **Dynamic**: chosen task(s) with acceptance, handoff, answered inbox items, relevant memory (tag/task match,
   capped), last run summary of this mode. Total dynamic budget configurable (default ~6k tokens).
The agent fetches more with `vibem` on demand (`vibem task show`, `vibem memory search`, `vibem inbox mine`).
Implementation (task 46, `packages/master/src/runs/context.ts`): the dispatcher assembles the prompt at run start —
harness = the effective prompt named after the run's mode (project, else global; built-in one-line fallback; deleting
a project prompt — `vibem prompt rm`, "Reset to global", task VM-151 — makes the project follow the global one again
from the next run or controller turn), merge
runs add the project's `merge-rules`; state = the current `state` memory entry cut to ~2,000 tokens; dynamic =
`## Run context`, the run's task as `vibem next` would answer this run (title, description, acceptance, handoff, open
assumptions — an assumption recorded for a non-blocking question becomes `Answered: …` once the owner answers and is
no longer listed as open, task 313; always included, cut to the budget), the owner's answers linked to it (oldest first), the last summary of
this mode, relevant memory (linked to the task, then sharing a task label, then decisions; ≤ 20, newest first) —
added in that priority while they fit `context.dynamic_budget_tokens` (≈ 4 characters per token). Equal inputs give
the same prompt. Every start publishes `run.context` {tokens, prompt_hash, sections[{name, tokens, ids,
truncated?}], dropped[]} — the log of what was included.

#### 6.3.1 Prompt builder (owner 2026-11-25)
Harness prompts are not hand-written blobs: they are **assembled from blocks** configured in a prompt builder
(UI + API + controller), per mode, layered global → project → mode (→ task for one-off extra instructions).
- **Structured options** (each renders a fixed, tested text block), e.g. for **dev**: run targeted tests before
  commits (on/off), run the full gate at session end (always | only if code changed | never), allowed actions
  (install system packages, use sudo, add dependencies, change CI/build config, edit docs/spec, touch DB migrations,
  network access, Docker, real hardware, real provider calls), commit/push policy, max tasks per session, when to exit,
  subagent use (max parallel), UI checks in dev (off | changed pages). For **test**: full suite (every session |
  every N sessions | only when tasks in review), e2e/browser checks (always | daily | never), exploratory testing
  focus areas, may write tests (yes/no), bug filing rules (priority mapping), hardware tests, load-test caution.
  For **merge**: strategy preferences, when to ask the owner.
- **Free-text blocks**: the rules of each layer (global, project; common and per mode), inserted at fixed positions
  (§6.3.2; until VM-1735 the config `prompt_builder.*.extra`).
- **Preview**: the assembled prompt with block provenance and token count; versions + diff + revert (prompts table).
- Agent-editable blocks (e.g. merge rules) keep working as in §6.5.
- Structured options also feed runtime guarantees where possible (e.g. "no network" → container network policy,
  "no push" → credential helper without remotes), so the prompt and the runtime agree.
- Task 142 (implementation): the options are config `prompt_builder` (layered global → project, validated, with
  history and provenance like every key): `dev {verification minimal|targeted|full (default
  targeted), ui_checks changed_pages|off, max_tasks (default 10, null = while there is work), subagents, forbid[]}`,
  `test {max_tasks (review tasks per run, default 10), verification queue|full (default full),
  may_write_tests, focus[], forbid[]}`, `merge {ask_owner
  product_decisions|always|never, forbid[]}` (the free-text `extra` keys became the rules of §6.3.2, VM-1735); `forbid` takes system_packages, sudo, add_dependencies,
  ci_config, docs_spec, db_migrations, network, docker, hardware, real_provider_calls. The block library is
  `packages/master/src/prompts/builder.ts`; the default options render task 44's harness byte for byte. A mode
  prompt edited in the prompt store (hash not a known default) replaces the built-in blocks, the adding blocks (not
  allowed, subagents, focus, rules global → project → mode) are still appended. The task layer is
  the task's own description in the run context (§6.3). Preview: `GET /projects/:id/harness?mode=` / `GET
  /harness?mode=` (`vibem prompt preview [-m mode] [--blocks]`) with tokens and each block's option sources, plus
  the generated permissions section of the mode's role (`permissions {role, text, tokens}`, task VM-922: live, from
  the previewed layer; not part of `text`), which the Prompt builder shows after the blocks, marked generated.
  Runtime mapping (task 309): `forbid: network` turns a `full` run network into the `allowlist` policy (registries +
  the hosts the node adds); `forbid: sudo|system_packages` keeps the run non-root whatever `run_as` says. `docker`,
  `hardware` and `real_provider_calls` are prompt-only until docker-in-run and device exposure exist. Because they feed
  these runtime guarantees, removing `network`/`sudo`/`system_packages` from the effective forbid list of a mode is
  owner-only like `network`/`run_as` (a controller patch that does it → 403; adding them stays allowed; task 312).
- **Verification levels** (task VM-1602, owner decisions 2026-12-06 and 2026-12-11, proposal VM-1592 §4.6; seen on
  2026-12-06: four dev runs running vitest and e2e at once starved a node). One key per mode replaces the former
  `dev.targeted_tests`, `dev.full_gate`, `dev.allow_e2e`, `test.full_suite` and `test.browser_checks`.
  `prompt_builder.dev.verification` says what a dev run checks before each task goes to review (dev step 3):

  | Level | Dev step 3 | e2e guard |
  |---|---|---|
  | `minimal` | typecheck (or build) the touched packages, lint the changed files, run only the tests the task added or changed | on |
  | `targeted` (default) | typecheck, the tests covering the change (the touched files and packages, never the whole suite) and lint of the changed files, one test command at a time in the foreground | on |
  | `full` | `targeted` + the project's full quality gate including e2e before the task goes to review (skipped for docs-only changes) | off |

  Below `full` the step adds that the full gate and e2e are the test runs' job and the handoff names the e2e specs
  the test run should cover. `prompt_builder.dev.ui_checks` (`changed_pages | off`) stays its own key.
  `prompt_builder.test.verification` says what one test pass runs: `queue` = per task in review its acceptance, the
  tests covering its changed files, the e2e specs its handoff names plus the e2e tests its changes affect and its
  integration tests (test step 1, no full suites), browser checks of the pages it changed, no `focus` exploration;
  `full` (default) = the full suites and quality gate with its default e2e selection once per pass (the gate session
  when the pass has several, VM-657), browser checks of the app and the `## Focus` block. Browser checks are part of
  both levels; the harness tells a project without a web UI to skip them and say so in the run summary.
  Old keys in a stored layer or a patch map per layer, the strongest setting winning: `allow_e2e: true`,
  `full_gate: always|if_code_changed` or `verification: full` → `full`; else `targeted_tests: false` → `minimal`;
  else `targeted` (the old defaults `full_gate: never`, `allow_e2e: false` set no level). `full_suite` and
  `browser_checks` (any value) → `test.verification: full` unless the layer names `queue`. The start sweep (§5
  "Retired settings") rewrites the layer and its notice names each old key; a layer that stored only
  `verification: full` keeps it without a note (its meaning grew from the unit suite to the full gate with e2e).
  - **Enforced in the container**, not only in the prompt. For a `dev` run the master's session env carries
    `VIBEM_E2E_GUARD=1` unless the effective `prompt_builder.dev.verification` (global → project) is `full`. The run image's entrypoint
    then adds `--require /usr/local/lib/vibem/e2e-guard.cjs` to `NODE_OPTIONS`. In every Node process the guard ends
    `playwright test` (the `@playwright/test`/`playwright` CLI, directly, via `npx`, a package script or
    `node_modules/.bin`) and `cypress run|open` with exit 1 and the message "e2e tests run only in test runs
    (VM-1031)…". Other commands are untouched. An older image without the file ignores the variable. Host-runtime
    runs (no entrypoint) have the prompt rule only.
  - Test runs get `## e2e specs the dev handoffs name — run them besides the full suites` in their context: every
    `*.spec.*` / `*.cy.*` file named in the whole handoff of the run's task and its review queue, with the naming
    tasks (`handoffSpecs`, `packages/master/src/runs/context.ts`).
- **Verification level** (task VM-1756, owner 2026-12-13, settings round 3). `verification.level`
  (`quick | standard | thorough`, default `standard`) is the one baseline for how strictly work is checked; the path
  map (VM-1745) adds checks by touched path and a task's `verification` field (VM-1746) adds the task's own. Its preset
  (`VERIFICATION_PRESETS`, `packages/shared/src/config/schema.ts`) sets four keys:

  | Key | `quick` | `standard` | `thorough` |
  |---|---|---|---|
  | `prompt_builder.dev.verification` | `minimal` | `targeted` | `full` |
  | `prompt_builder.dev.ui_checks` | `off` | `changed_pages` | `changed_pages` |
  | `prompt_builder.test.verification` | `queue` | `full` | `full` |
  | `prompt_builder.test.may_write_tests` | false | true | true |

  `standard` equals the built-in defaults. The verification keys (`VERIFICATION_KEYS`: those four plus
  `prompt_builder.dev.subagents`, `prompt_builder.test.focus`, `require_test_verification` and
  `merge.pre_gate.*`, which keep their defaults at every level) are the level's exceptions: a key a layer at or below
  the level's layer sets wins (`resolveConfig`); one set only above it (the global layer under a project's level)
  follows the level and reads as a default. Settings › Work cycle shows the level first in its Verification block and
  of the keys only those a layer sets, a pending edit or a deep link; "Show all verification settings" lists every
  one. Migration: once, as the data migration `VM-1756-verification-level` (not at every read like retired keys —
  the keys stay valid, and an exception set later stays one; `verificationLevelOfLayer`), a stored global or project
  layer that sets preset keys but no level gets the level that needs the fewest exceptions, counting a key it does not
  set as its `standard` value (a tie keeps `standard`, and nothing changes); keys equal to the preset go into the
  level, the others stay as exceptions, and a key the layer did not set but the level would change is set to its old
  value — e.g. a layer with `prompt_builder.dev.verification: full` becomes `verification.level: thorough`. A project
  whose effective preset keys would still change (a global level over its keys, or its level over the global's) gets
  them pinned as its exceptions; one notice lists every change. Project templates set `verification.level: standard`.

- **Checks by touched path** (task VM-1745, owner 2026-12-13; tasks came back because the dev run tested only the
  files it changed while the change broke a wider suite). `verification.paths` (project or global, default empty) is a
  list of `{paths: [globs], commands: [unit commands], e2e: [specs]}`; paths match like `merge.pre_gate.shared_paths`
  (a file, a directory ending in `/`, `*` within a folder, `**` across folders). Dev runs get the map as a prompt block
  ("Checks by touched path", also under an owner-edited dev prompt): run the commands of every rule the branch diff
  touches before `vibem task review` and list them in the handoff. `POST /tasks/:id/review` with `integrate` answers
  `required_checks {commands, e2e, missing}` for the paths the task's merges recorded; `missing` = required commands no
  shell command of the run's transcript contains (Claude `Bash`, Codex command executions; the transcript can lag a
  few seconds), and `vibem task review` prints them as a warning — nothing is refused. Test runs get a context block
  with, per task they verify, the commands and e2e specs its merged paths need. Settings › Work cycle shows the map
  (JSON) under the verification level; it adds to the level and a task's own `verification` field (VM-1746).

#### 6.3.2 Rules (task VM-1735, owner request 2026-12-13)
What runs are told besides the built-in prompt lives in one place per layer: **Settings › Rules** (global, every
project) and **Project › Settings › Rules** (one project), and `vibem rules show|set|clear|history|revert [--mode
dev|test|merge] [--global]`.
- **Storage**: rules are prompts of the prompt store (§4.11) with reserved names: `rules` (every run) and
  `rules.dev`, `rules.test`, `rules.merge` (runs of that mode; research and design runs read the dev rules, like
  the dev builder options). So they are versioned with diff and author, revertible, and part of project templates
  and exports like every prompt; the prompt routes serve them (`PUT /projects/:id/prompts/rules.test`, …). A text is
  at most 8000 characters; clearing it is an empty version (history kept), not a delete.
- **Layers add up**: unlike a mode prompt, a project's rules do not replace the global ones. The harness appends,
  after the builder's option blocks: global `rules`, project `rules`, global `rules.<mode>`, project
  `rules.<mode>`, each a block `## Additional instructions (<global|project|<mode> runs>)` (both mode layers set:
  `(<mode> runs, global)` / `(<mode> runs, project)`). Empty texts add no block.
- **Preview**: each rule block of `GET …/harness` has `sources [{path: prompts/<name>, source: global|project}]`
  and `rule {name, scope, version}`; the Prompt builder's preview names the prompt, layer and version and links to
  the Rules page.
- **Migration**: the config keys `prompt_builder.extra` and `prompt_builder.<mode>.extra` are gone. The data
  migration `VM-1735-rules` moves every stored layer's texts (global config, each project's overrides) into that
  layer's rules prompts (author `system:config-migration`), removes the keys and leaves the owner one notice; runs get
  the same text, because the blocks keep the order and headings of the former additional instructions. A layer that
  later brings the keys back (an old settings import, a project's config file) has them dropped by the config sweep
  with the text in the note; a project template saved before turns them into the new project's rules.
- **`.vibemachine/rules.md`** stays the repository's own file: versioned with the code, it is what the node writes
  into each run's checkout as `CLAUDE.md` and `AGENTS.md` (the provider CLIs read those). The Rules page is
  VibeMachine's, per layer and mode, in the run prompt. Neither is generated from the other; the Rules page says so.

### 6.4 Progress, stall and limits
- Progress = new commits, task status change, or memory/handoff written. `stall.limit` runs without progress →
  cooldown + inbox `blocked` (diagnosis from last transcripts).
- Task 49 (`packages/master/src/runs/stall.ts`): `run.progress` is set at the run's end — commits, or `task.*` /
  `memory.*` events whose actor is the run (`run:<id>`); the run's own summary (`vibem summary`, the report every
  run writes; task 56), the task start the master makes in the run's name when it dispatches a merge run or a dev
  run's first task (`task.updated` with `at_dispatch: true`, VM-195/VM-1606; VM-1883) and the master's generated
  summaries/handoffs do not count.
  Stall = the last `stall.limit` started runs that ended `succeeded`/`failed` (stopped and limited runs are not
  counted), since the previous stall or setup hold (VM-1806), all without progress → event `project.stalled {until, item_id, runs}` + one
  `blocked` inbox item (non-blocking; options `resume` / `wait`; diagnosis = each run's outcome and summary, no model
  call). The scheduler skips the project until `until` (now + `stall.cooldown_minutes`) or until the owner answers
  (anything but `wait`) or dismisses the item. Runs that failed in setup (ended `failed` without `started_at`) count as
  runs without progress (task VM-49). A project has one open stall item (VM-2051): a new stall (owner-started runs
  during the cooldown still count) resolves the earlier stalls' items still open ("replaced by a newer stall pause",
  event `inbox.resolved`), so the open card is the pause the scheduler applies and its Resume ends it.
- Setup failure hold (task VM-49, `packages/master/src/runs/setup-hold.ts`): a setup failure = a dev/test/merge run
  that ended `failed` before its agent started (dispatch, workspace checkout, image, account, tool install). The second
  consecutive one with the same error (ids, numbers and temp paths ignored) holds the project's loop: event
  `project.setup_held {reason, item_id, runs}` + one `blocked` inbox item (non-blocking; the error, a fix hint; options
  `resume` / `wait`) instead of a new failing run every few seconds. The hold ends when the owner answers (anything but
  `wait`) or dismisses the item, resumes the project, or a run of the project gets past setup (a manual run after the
  fix); only failures after the last hold count again. A setup failure while a hold is active is covered by it: no
  stall item for the same runs (one item per cause, VM-1806). `GET /scheduler` (and the project page line) shows the project
  as `waiting` with "waiting after setup failure: <error>".
  A post-run push the remote refuses for auth/permission (VM-2182, `runs/push-denied.ts`: a read-only token or deploy
  key; the node's `git_errors` entry `<repo>: git push failed: …` with 401/403, Forbidden, permission denied, read
  only…) ends a dev/test/merge run `failed` (never merged) with the reason `push denied by the remote: <repo>: <the
  remote's message>`; its tasks go back to `ready` without an attempt counted, and it counts as a setup failure though
  its agent ran: the second in a row holds the project with the item "<project>: the credential of <repo> cannot push"
  and the fix (a token or key with write access, Repos page). Such a run does not end a hold.
- Automatic setup retries (task VM-1744, `packages/master/src/runs/setup-retry.ts`): a dev/test/merge/research/design
  run that fails before its agent started with a **transient** cause — a clone that stalled or was cut, a git or
  registry 5xx/429, a network timeout or reset, a clone container stopped from outside (exit 143/137), a node not
  connected at dispatch — does not end: the same run goes back to `queued` (reason `setup failed, retry <n> of 3 at
  HH:MM UTC: <error>`, `stamps.setup_retry {attempts [{at, reason, node_id, retry_at}], next_at}`, event
  `run.setup_retry {attempt, max, cause, key, retry_at, node_id}`, a `queued` line in its system log) and the master's
  30-second tick dispatches it again to its node after 1, 5 and 15 minutes (a master restart keeps the wait: such a run
  is not ended `lost` as a leftover queued run). Its tasks stay with it, so no attempt is counted, and nothing counts
  towards the setup hold or a stall while it waits. At most 3 retries per run, and per project and cause (the
  error key of the setup hold) at most 3 within an hour; then the run fails as before with `(after <n> automatic
  retries)` in its reason — one failed run, one diagnosis, the setup hold. A cause that cannot be transient (repository
  not found, authentication, a missing secret, an invalid config or Dockerfile, an OOM kill) fails at once. A stop
  while it waits ends it like any queued run. Before each retry (VM-1813) the run is placed again on the nodes where
  its setup has not failed yet — its provider, its resources (automatic limits are the new node's again), runtime,
  the mode's and task's labels, devices and GPUs, the scheduler's per-node caps, and a fresh account there — and moves
  when one fits (system log `setup retry moves from <a> to node <b>`); else, or when the start named the node (by hand,
  the lane's node, a danger session: `stamps.node_pinned`), it stays on its node (`no other node fits the setup
  retry, it stays on <a>: <why per node>`).
- Usage-limit detection from adapter output (structured where available, text fallback for
  `seconds_until_reset`; never match the agent's own prose). → account `limited_until`, run `limited`, then
  `limits.on_limit` policy: wait (requeue at reset), fallback (next account / provider for that mode), ask (inbox).
- **Kept sessions on a limit (VM-1677):** a work run (not a controller/chat session) that hits a usage limit after
  working at least 5 min (`run.start.limit_keep.after_s`, 300; a resumed segment always) keeps its worktree and provider
  session on its node like an idle session: the node pushes what it committed and reports `run.exit` `limited` with
  `session_kept`; the master keeps the run `idle` (its tasks stay with it, nothing is merged) with the reason `usage
  limit (…) — the session is kept and resumes after the reset or on another <provider> account`. Every minute
  (`LimitedSessions`) the master resumes such runs whose node is connected: on their own account once it is usable
  again (the reset passed), else on the next usable account of the same provider on that node (the account
  choice by priority, then headroom) **of the same login kind**, and only one the run profiles of its tasks allow (a
  strict pin without `allow_fallback` waits for its account, VM-2029) — the run's `account_id` changes and the session moves without two accounts ever
  writing one session dir (§17.30): for node logins `run.start.resume_from_account {id, name}` makes the node copy the
  session's files (Claude `projects/<cwd>/<id>.jsonl` and `<id>/`, `todos/`, `file-history/`; Codex
  `sessions/…/rollout-…-<id>.jsonl`) from the old account's provider dir into the new one before the CLI resumes —
  read only in the old dir, never mounted; a vault account's run keeps its CLI state in the kept session dir
  (`<cli>-config`, like a chat), so any vault account resumes it. The resume is `run.start` with `resume_session` and a
  short prompt ("the usage limit reset / this session moved to account …; continue where you stopped, do not start
  over"), event `run.limit_resumed {account_id, moved, from_account_id?}`; the transcript continues. A failed resume
  is retried after 5 min; while the project is held for its daily budget the session waits (a resume is refused 409,
  VM-2029). A kept run counts as the project's active run for its own rules (one dev run or one per lane in direct
  mode, `max_dev_runs`, the pause-after-cycle drain) but holds no cluster or node slot while it waits; it resumes only
  when `cluster.max_parallel_runs` and its node's `capacity.max_runs` leave room (VM-2035); a run no account could resume within 36 h ends `limited` as before (its tasks back to the
  queue, what it pushed merged, the node drops the worktree), also one whose resumes keep failing (the first failed
  retry past 36 h ends it). The 36 h count from the keep stored on the run (`stamps.limit_kept_at`, VM-2030), so a
  master restart does not start them again; one whose node stays unreachable past the lost grace
  ends `lost` with the node's other runs. Stopping it ends it like any idle run; a run soft-stopped before it was kept
  (budget, guard, controller, pipeline: `stamps.soft_stop`) is never resumed and ends `stopped` when its 2-minute
  window is over (VM-1803). Quick ends (under
  5 min, VM-1655) still end `limited`: a new run loses little there.
- Spend/credit exhaustion → account `exhausted`, inbox item.
- Task 50 (`packages/master/src/accounts/limits.ts`): `wait` = the scheduler keeps retrying and placement finds no
  usable account until the reset; when the earliest reset of the provider's accounts is more than `wait.max_hours`
  away, `wait.then` applies (`fallback`: runs may use the other provider's cell of `models`, VM-1675; `ask`: as below). `ask` = one open
  `limit` inbox item per project and provider (options `wait`, default, and `fallback`); answering `fallback` lets runs use the fallback provider until that reset. **Account choice (VM-1728, owner 2026-12-13; VM-968, VM-946):** the account's
  `priority` (an integer on the account, lower first; Accounts page arrows or Edit › Priority, `vibem account set
  --priority`) picks among the usable accounts of the run's provider: a run takes one of the best (lowest) usable
  priority — the others are not considered while one of them is usable. Of several with that priority, the one with
  the most headroom: the lowest expected utilization after the run, `max(u5h + share5h, u7d + share7d)` from
  the provider-reported 5 h / weekly windows (Codex `primary`/`secondary`; a window whose reset has passed counts 0,
  an account without reports 0); `share` = the run's expected cost (median of the last 20 ended runs of the project and
  mode that cost anything, else of the mode in any project) / the window's estimated capacity (our `usage_windows` cost
  / the provider's utilization, only from 10 % utilization and when our window lies in the provider's; an account
  without an estimate takes the median of the others — or, when plans are known (VM-970), the others' measured capacity per plan unit times its own plan ratio, and the nominal base capacity ($10 per 5 h, $100 per week) times the ratio while nothing is measured yet; ratios Claude Pro 1, Max 5x 5, Max 20x 20, ChatGPT Plus 1, Pro 6; a measured estimate below 1/5 of its reference — the median capacity per plan unit of the other measured accounts of the same provider times its plan ratio, without a plan the median of the others without one, without such peers the plan's nominal capacity — is discarded for the reference (VM-1163: a counter that lost usage or usage outside VibeMachine made a window look tiny and the account never picked), shown in the reason as `7d 42% +1% [capacity $5.10 discarded, $1100 of peers]`), so one run is a bigger step on a smaller plan and balancing
  the percentages gives a bigger plan proportionally more work. Scores within 0.01 tie and keep the name order; API-key accounts (no windows) are not scored and follow the
  subscriptions; a design variant's accounts are a pin (their order). Every mode uses the same pool: there are no
  per-mode account lists or reserved accounts; a session keeps the account of its run. The choice is stamped on the
  run (`stamps.account_reason`: `claude-b: the usable account of the best priority (0)`, or among equal priorities
  `claude-b by balanced: claude-b 0.34 (5h 3%, 7d 34%) · claude-a 0.60 (5h 60%, 7d 6%); run ≈ $1.20`), shown as
  "Account choice" in the run page's Setup card and, when several accounts were compared, as a `placement` log line.
  The settings `limits.account_order`, `limits.account_strategy`, `limits.accounts.<mode>` and
  `limits.reserved_accounts` are gone (VM-1728): a layer that still stores them drops them with one notice line per
  key that held something (empty lists go silently; a patch answers them as `deprecated`); at the master's start the
  global `account_order` first becomes account priorities — the accounts it names in its order, then the others by
  priority and name, each account getting its position (0, 1, …) — and the notice lists them; a project's order is
  only dropped. Creating, renaming or deleting an account no longer touches the config.
  **The provider follows the account (VM-1906, owner 2026-12-14):** a run's provider is the provider of the first
  serviceable account by priority, then name (enabled, not `invalid`, allowed for the project, its integration serving
  the mode, a credential in the vault or a node login not refused everywhere; a `limited` account still counts, so
  `limits.on_limit` keeps deciding what a limit does; `AccountService.providerFor`); with no serviceable account the
  first account decides, with no accounts `claude`. The choice above is among that provider's accounts only; the
  model table's other column is the limit fallback. When every account of the provider is limited, runs wait or fall
  back per `limits.on_limit` (placement finds no account); the placement refusal names why: `no usable claude account
  (claude-b limited until …)`. Account `usage_windows` (`five_hour`, `weekly`) add every
  usage event and count ended runs; a window restarts at the first usage after it elapsed — unless the provider reported that window (VM-969): then ours starts where the provider's started (`resets_at` minus its length, Codex `window_minutes`) and restarts with it, and a report showing a window that starts more than a minute from ours re-cuts ours: tokens and cost summed again from the usage buckets since the provider's start, runs from the account's runs ended since. A re-cut never loses counted usage (VM-1163): a window of ours that began before the provider's but runs into it is summed again (without the usage repository its counts are kept); only one that fully elapsed before the provider's began starts empty. The usage buckets are the source of truth: at the master's start, and per account at most every 10 minutes on a provider report, the windows are summed again from them and the account's ended runs (`resyncWindows`). **Capacity** per window (`windowCapacity`, shared) = our cost in the aligned window / the provider's utilization, from 10 % utilization on and while the reported window has not reset; the Accounts page shows it in each limit bar's tooltip ("holds about $10") and `vibem account show` as `capacity: about $10 per 5 h, $60 per week`; the account choice divides a run's expected cost by it. **Plan** (VM-970): a subscription account's `plan` (`pro`, `max_5x`, `max_20x`, `plus`, …) is read by the node from the login it already checks (Claude `.credentials.json` `subscriptionType` + `rateLimitTier`, Codex `auth.json` id-token claim `chatgpt_plan_type`; only those fields, reported as heartbeat `account_plans`) (`plan_source: provider`), or set by the owner (`plan_source: owner`, wins; Edit dialog of the Accounts page, `vibem account set --plan <plan|auto>`; `auto`/null hands it back to the login). The Accounts page shows it in place of `subscription` (`claude · Max 20x`), `vibem account show` as `plan: Max 20x (from the login; 20× the base plan)`. These are **VibeMachine's
  share only**. The account-wide truth is `provider_limits` (task 528): the windows the provider reports on every
  session event (Claude stream-json `rate_limit_event.rate_limit_info.unifiedWindows.<name>` → `{name, utilization
  0–1, resets_at, status}`; the adapter emits a `rate_windows` event, the master stores the newest value per window
  with `updated_at`). The Accounts page and the Dashboard draw the limit bars from them (share, provider reset time,
  "from provider · <age>"), VibeMachine's tokens as secondary text (on the Accounts page the age, the tokens and the
  capacity are the bar's tooltip and a fold on the cards, VM-2781); an account without a report shows **unknown —
  updates after the first use**, never 0 %; a reset time in the past means the window restarted since the report: its
  share reads **unknown** ("reset since report") until the next report — never the old figure (VM-1984; Accounts page,
  Dashboard, Usage page, the `account_limits` chat dataset and `vibem account show` `limit 5 h` / `limit week`).
  Codex (task 540): `codex exec --json` prints no limits, so the node follows the thread's rollout under the session's
  `CODEX_HOME/sessions/` (`token_count.rate_limits.primary|secondary`) **while the process runs** (VM-1984: every 30 s,
  and once more when it ends) and sends a `rate_windows` event (windows `primary` = 5 h, `secondary` = weekly) when
  they changed or every 5 minutes. The same lines carry each model call's tokens (`last_token_usage`): sent as
  `usage_live` until the turn's `turn.completed` usage replaces them, so a turn that ends on the usage limit
  (`turn.failed`, no usage) still counts what it used. **Refresh now** (task 541): `POST
  /accounts/:id/refresh-limits` (UI button on the Accounts page, `vibem account refresh`) sends `account.probe`
  (protocol 22) to one node — the one named, else a connected ready node of protocol ≥ 22 that can use the account (a
  node login only where it lives, a vault account anywhere). The node makes **one** call: the conformance prompt
  ("reply OK", no tools), the cheapest model (`haiku` / `gpt-6-luna`, node env `VIBEM_CONFORMANCE_MODEL_*`), effort
  low, in a throwaway memory-capped run-image container. A node login is mounted under its single-writer lock and never
  waited for (a session holds it → 409 `busy`); a vault credential is fetched with `secrets.request` on the probe id,
  which the master answers only while that probe is pending, only for its node, only over a secure channel and with
  only the account's credential (no project secrets). The windows the call reports (Claude stdout, Codex rollout) are
  stored like a session's; the request waits for the answer (≤ 3 min) and returns `{status ok|failed, reason, node,
  windows, account}`; `account.limits_refreshed` is audited. One refresh per account at a time (409 `busy`).
  **Login check** (VM-2208): an expired or revoked subscription login used to show only when a run failed to
  authenticate with it. Every 6 h (first 10 min after start) the master proves each enabled Claude/Codex account that
  is not `invalid` with calls that spend **no** limits, skipping a login a session or check proved within 3 h: a vault
  API key with the provider's model list (as on save); a vault Claude setup token with `GET
  api.anthropic.com/api/oauth/usage` (OAuth bearer; 2xx or a scope 403 `permission_error` = accepted, 401
  `authentication_error` = refused); a node login with `account.auth_check` to each connected node that holds it and
  sends `hello.capabilities.account_auth_check` (additive, no protocol bump). The node reads the login's credential
  file under its single-writer lock (a session holds it → `unchecked`) and, while the file's access token has not
  expired, asks the provider's usage endpoint (Claude `api/oauth/usage`, Codex `chatgpt.com/backend-api/wham/usage`):
  2xx = `ok`, 401 = `refused`, else `unchecked`. It never refreshes a token (a rotated refresh token lost on the way
  would burn the login), so an expired access token is `unchecked`. `ok` sets `checked_at` / the node's `last_ok_at`;
  `refused` turns the account (vault credential) or its login on that node `invalid` with the usual re-login item,
  worded as found by a login check; `unchecked` changes nothing. The doctor's `account` check fails for a node login
  refused on every node it has, warns while other nodes or a vault credential still work, and names when the login was
  last proven. Off on test masters (`VIBEM_TESTING=1`) unless `VIBEM_ACCOUNT_LOGIN_CHECK=1`;
  `VIBEM_ACCOUNT_LOGIN_CHECK=0` turns it off. The owner runs the same check of one account at any time (VM-2209):
  **Check login** in the account's menu on the AI accounts page, `POST
  /accounts/:id/check-login` or `vibem account check <a>`; it also checks logins proven lately, answers each outcome
  and the stored account, and is refused (409, reason `busy`) while a check of the account runs. Available on every
  master, also where the periodic pass is off.
  **Provider model list** (VM-2218, `packages/master/src/integrations/model-catalog.ts`): with an enabled Claude API-key
  account that is not `invalid`, the master reads Anthropic's `GET /v1/models` (free, no tokens) once a day; it looks
  hourly (first 1 min after start) whether a read is due, so a failed read, which keeps the previous list, is retried
  after an hour. The list is stored in `<data dir>/provider-models.json` and served by `GET /provider-models`; without
  such an account nothing is called and it is empty. The web pickers and the controller's `/model` add its new models
  after the maintained Claude ones, with the hint "from the provider" (`mergeModelCatalog`): a model is new when it was
  released after the newest maintained model of its family (the API also lists older models), and never when it is
  retired. Subscription logins have no API key, so `MODEL_CATALOG` stays the fallback and the only source of hints,
  aliases and order; a model without an entry in `pricing.ts` gets no cost estimate. Off on test masters
  (`VIBEM_TESTING=1`) unless `VIBEM_MODEL_LIST_CHECK=1`; `VIBEM_MODEL_LIST_CHECK=0` turns it off.
- Budgets (task 55, `packages/master/src/usage/budget.ts`), checked after every recorded usage event and before the
  scheduler starts a project: a run whose cost reaches the project's effective `budget.per_run_usd` is stopped (reason
  `budget: …`) with one non-blocking `limit` item; the next run has a fresh budget. `budget.daily_usd` set in the
  **project layer** is checked against the project's spend over the last 24 h (a value only inherited from the global
  layer is the cluster cap alone — one item, task 320), and the **global layer's**
  `budget.daily_usd` against the spend of all projects together (cluster cap). When reached: the active runs of the
  project (all projects for the cap) are stopped, event `budget.exceeded`, one `limit` item per hold (options `wait`,
  default, and `continue`), and the scheduler skips the project until the rolling 24 h spend falls below the budget
  (the hold end is the time the oldest spend leaves the window). Answering `continue` allows runs for 24 h; dismissing
  the item lifts that hold (more spend that moves the hold end is a new hold); raising/removing the budget ends it.
  A manual `vibem run start` during a hold gets 409 `{reason: budget_exceeded}` with the hold end.
- **Task cost** (VM-1748, `packages/master/src/usage/task-costs.ts`): a task's cost is its share of every work run
  (not controller/chat) that took it, all time: the run's cost split equally among the tasks the run took (the split
  of `GET /usage/efficiency`'s cost per finished task, VM-1743). `GET /projects/:id/task-costs` lists cost, runs and
  attempts per task with a cost, and the project's median cost of done tasks per size (S/M/L). A task costs an
  **outlier** when its cost passes `budget.task_cost_outlier` (default 3, null = off) × the median of its size; a size
  needs at least 5 done tasks with a cost for a median. Board cards and the task page show cost and attempts and mark
  outliers. After every work run ends its tasks are checked: an outlier task gets one low-urgency `notice` for the
  owner (dedup key `task-cost:<task id>`, never a second one for the task, even after the first was answered).
- **Failure diagnosis** (task VM-1022, owner 2026-12-06; config `failures.auto_diagnose` `act` (default) | `notify` |
  `off`; at most 6 per hour, `DIAGNOSES_PER_HOUR`, a setting until VM-1601; `packages/master/src/runs/diagnoses.ts`). Failures are no longer left for
  the owner to find in the morning digest. These count: a run that ended `failed` or `lost` (not `stopped`, `limited`
  or `yielded`, not a chat, not a run the OOM retry starts again), a failed merge (`run.merge_failed`), and a merge
  run's own conflict (`run.merge_conflict` of a `merge`-mode run). A first conflict is not one: it becomes a merge
  task, the platform's normal path. Each becomes a **diagnosis** (table `diagnoses`) with the facts: run, mode,
  status, reason, task keys, node, the last 8 steps of the run's system log (the failed step always included) and,
  for merges, branch, repo, base and merge task. It is grouped by **cause**: kind, mode (runs) or repo (merges), and
  the reason with ULIDs, hashes, task keys and numbers stripped. A repeat of a cause seen in the last 24 h joins that
  diagnosis (`count`, `run_ids`, `last_seen_at`; an open notice's title gets ` (×N)`) and is never sent again.
  - `act`: a new cause goes to the project controller as a message (queued for its usage limit like any controller
    message). Platform-level failures go to the global controller: a lost run, a failed controller session, a
    failure in an internal project, or a failed `placement`, `dispatch`, `secrets`, `tools`, `image` or `container`
    step. The message asks the controller to classify the cause and act: flaky or transient → retry once; the
    task's own problem → reopen it with a note; configuration → propose the fix to the owner; a platform-level cause
    (VibeMachine itself, the node, the runtime) → report it, which ends as the owner's notice with the cause and the
    facts; else none (VM-1733: the message no longer tells controllers to file VibeMachine bugs). It then reports with
    `vibem diagnosis done <id> --outcome retry|reopen|fix|report|none -m "<one line>" [--ref <KEY>]`; `bug` (with
    `--ref`) stays accepted for a controller that files bugs with a custom skill of its own (`POST /diagnoses/:id/outcome`). The outcome is recorded (`status` `done`) and the
    owner gets one notice (`Failure diagnosed, <outcome> (<ref>): <title>`, the note and the facts), linked to the
    failed run's tasks and the ref. At most 6 (`DIAGNOSES_PER_HOUR`) new causes per project go to a controller
    in an hour. Further ones, causes with no controller to ask, and the global controller's own failures (never sent
    back to it) are `held`: the owner gets their facts as a notice instead.
  - `notify`: every new cause is `held` (the facts as a notice, no controller turn). `off`: nothing; the morning
    digest still counts failed runs and merge problems.
  - Jobs (task VM-1122): a job that ends `failed` while the job of the same kind and owner (project, node) that ended
    before it also failed with the same cause (its error, normalized like a run's reason) is a diagnosis of kind
    `job_failed`. One failure is left to the job's own retries; a success in between resets it; cancelled jobs do not
    count. A run's own test-machine script (`test_machine.exec`) that ran and exited non-zero is an answer to that
    run, not a failure (VM-2336); one that did not run or was cut short (machine gone, node offline, exec not started,
    timeout) counts. Facts: `job {id, kind, exit_code (from `result.exit_code` or the error) | null, previous_id}`, the reason,
    the node and the job's last 8 log lines; the cause groups by job kind. A project's job goes to its controller; a
    global or node job (or one of the internal project) goes to the global controller under the internal project.
    Same grouping, rate limit and `failures.auto_diagnose`.
  - Events `diagnosis.opened` / `diagnosis.done` `{diagnosis {id, kind, status, outcome, title, count}}`.
    `vibem diagnosis ls` lists a project's diagnoses. Capabilities `diagnosis.read` and `diagnosis.report` belong to
    controllers (runs: deny).

### 6.5 Git and merge
- One active run per project (v1). Manual chats work on their own `vibem/chat-<id>` branches (task 80).
- **Secret scan before the merge (task VM-1133):** with `security.secret_scan` (global/project, owner-only; `off`,
  `warn` (default), `block`), before the master merges a run branch into `merge_to` it fetches both into
  `<data>/merge-scan-cache/<repo id>.git` and runs gitleaks over `branch --not merge_to` (the mirror pre-push scan's
  `scanRange`, §17.33, without size or path checks). Accepted: `security.secret_scan_allow` (`<commit|*>:<file>:<rule>[:<line>]`)
  the branch tip's `.gitleaksignore` and a secret on a line with an inline marker `secret-scan: allow` (the gate's) or
  `gitleaks:allow` (VM-1310; also in the mirror pre-push scan). `warn`: the merge goes ahead, and findings open one owner `health` item per run
  and repo (`secret-scan:<run>:<repo>`, matches redacted). `block`: the branch stays unmerged (merge status
  `blocked`, event `run.merge_failed`, run log `failed`) and an owner-only approval "Merge blocked by the secret scan:
  <repo> <branch>" (gate `merge_scan`, raised by the master only) lists the findings with their fingerprints. **Allow
  this once** merges that repo of the run again with exactly these findings accepted. **Mark false positive** also adds
  them to the project's `security.secret_scan_allow`. Both are audited as `run.merge_scan_allowed`. An allowance
  answered while the run is still active (a per-task merge's block, VM-1603) merges nothing at once: the scan accepts
  the fingerprints allowed for that run and repo in every later merge of it — the task's next review and the run-end
  merge — so no second card opens (VM-1635; run log note). **Leave unmerged**
  does nothing. A scan that cannot run (no gitleaks on the master, a non-http(s) remote, a failed fetch) is a run-log
  note under `warn` and a block under `block` (fail closed). Pull requests (integration `pull_request`) are not scanned.
- **Merges held for untrusted input (task VM-856):** a run that worked on an untrusted task (§17.13 "Untrusted external
  content", VM-844: one in its `task_ids` or one it acted on, by its events) or read an untrusted integration result
  (`integration.called` with `untrusted: true`, e.g. `vibem issue show`) is not merged on its own. Before the
  secret scan, its branches stay unmerged (merge status `held` with `sources`, event `run.merge_held`, run log `warn`),
  one **hold task** (type `merge`, priority 0, `backlog`, untrusted, labels `merge`, `untrusted`; no run picks it) names
  them and the run's review tasks depend on it (no test run verifies unmerged work), and one owner-only approval
  "Merge held for review: run <id> worked on untrusted input" (gate `untrusted_merge`, raised by the master only,
  urgent, linked to the hold task and the run's tasks) shows the hold task, the held repos, the untrusted sources, the
  diff summary (commits per repo and `git diff --stat` from the merge-scan cache), the run summary and each task's
  handoff (its test and gate results). **Merge** completes the hold task and merges the held repos (the secret scan
  still runs); **Decline** cancels it and rejects the run's tasks in review/verified with the owner's note. Pull
  requests and workspace terminals are not held; trusted runs merge as before. Each untrusted source on the card says
  why (VM-1538): an op's own verdict (`trust_reason` of `integration.called`), else "text from outside the project" or
  "answers of an MCP server not marked trusted".
- **Trusted CI output (task VM-1538):** the CI ops `ci.runs`, `ci.run` and `ci.logs` judge each answer instead of
  being untrusted as a whole (`git/ci-trust.ts`). A CI run is trusted when it was started by `push`, `schedule` or
  `workflow_dispatch` (only the repo's writers or its own schedule start these), its code came from the repo itself
  (`CiRunInfo.fork` false or unknown) and its ref is protected: the repo's `default_branch` or `merge_to`, `main`,
  `master`, or a release tag (`v1.2.3`, `v1.2.3-nightly.20261210`). An answer is trusted when every run in it is; a
  fork pull request's run, any `pull_request*`/`issue_comment`/`workflow_run` run and runs on other branches stay
  untrusted (their output can carry attacker text). `integration.called` carries the verdict's `trust_reason` either
  way (`CI run 9: schedule on develop by octo`, `CI run 12: pull_request from fork mallory/vm`). So a run that reads
  the Nightly's logs on develop merges normally. The CI-failure intake applies the same rule (§17.13).
- **Per-task merge on review (task VM-1603, workflow v2, owner decision 1 of 2026-12-11, proposal VM-1592 §4.1):** a
  dev run's `POST /tasks/:id/review` may name `integrate: [{repo, sha}]` (from `vibem task review`, which first brings
  the run branch up to date with `merge_to` and pushes it, except for research and design work which skips both
  steps and omits `integrate`, VM-2002). The master queues the merge with the project's other
  merges (`MergeService.integrateTask`), runs the secret scan above and merges that commit into `merge_to`
  (fast-forward, else a clean merge commit) **without deleting the run branch**. The branch is the one the node
  reported (`run.branches`, set at the run end) or, while the run goes on, the pushed tip `run.pushed` that a plain
  `git push` through the master's git proxy or `vibem run push` recorded (VM-1715); with neither the repo answers
  `error` naming `vibem run push`. The named commit must be a commit of that branch — its tip or an ancestor (VM-1788:
  the secret scan and the untrusted hold look at the run's own branch, so a commit of another branch would land
  unchecked); the providers' `mergeBranch` refuses any other `sha` and the repo answers `error`. SSH merges on the master and
  credentialed merges on the node check ancestry in the fetched repository before updating the target (VM-1995).
  Providers without `mergeCommit` (Gitea and Forgejo) return `skipped` for per-task merges because a branch may
  change between checking it and merging it. Their branches merge at run end. A merged repo is recorded on the task
  as `merged {<repo>: {sha, at, run_id, base, paths[]}}` (`paths` from the merge base, kept for overlap checks) and
  published as `task.merged`; then the task goes to `review`. A conflict (another task merged in between) changes
  nothing, files no merge task and answers 409 `merge_conflict {repo, files}`: the task stays `in_progress` and the run
  resolves it in its own branch and reviews again. Each repo merges on its own (repos merged already stay recorded);
  a recorded or already contained sha answers `up_to_date`, so a repeated review is safe. A merge the server's rules
  refuse answers `error` with the server's text, never a conflict (VM-2250); the run-end merge files the blocked task. The answer waits ≤ 2 min
  (else 503 `merge_pending`; the merge goes on and is recorded). Not merged per task, the review goes on and the work
  merges when the run ends, as before: untrusted runs (`held`, the hold below applies at the end), repos with
  `integration: pull_request` (one pull request per run), repos VibeMachine cannot merge itself, a blocking secret scan
  (`blocked`, with its owner card) and provider errors. Test runs see a task merged on review at once: the VM-529 rule
  skips a review task of an active run only without a `merged` record of that run (a concurrent test session, VM-183,
  takes it when it merged before the session started). The run-end merge below carries the leftovers and deletes the
  branch; a run-end conflict's merge task is not added to tasks whose work in that repo merged on review, and
  `run.integrated` counts the per-task merges, so "deploy after merges" still fires once per run.
- **`vibem task review` in a dev run (task VM-1604, proposal VM-1592 §4.1 steps 1–2):** inside a dev run
  (`VIBEM_GIT_PUSH_BRANCH` and `VIBEM_RUN_ID` set, the run's mode `dev`) the command walks the writable repos of the
  run's clone plan (`VIBEM_CLONE_PLAN`, else `meta/clone-plan.json` beside the workspace; reference repos and repos
  without push rights are skipped) that have commits not in `merge_to`: `git fetch origin <merge_to>`; when it is not in
  `HEAD`, `git merge --no-edit origin/<merge_to>`. A conflict, or a clean merge where a file changed on both sides,
  stops with exit 3 `behind_merge_to` naming the files (resolve, re-run the touched tests, commit, review again).
  Otherwise it pushes `HEAD` to the run branch (through the git proxy) and reviews with `integrate: [{repo, sha}]`.
  If no repo has new commits, the CLI still names each already-contained `HEAD` matching the remote run branch's
  tip (VM-1997). This records a second task fixed by the same commit without another push. A missing or different
  run tip is skipped. A 409 `merge_conflict` (another task merged in between) syncs again. Each stop or conflict counts as an attempt of
  that task (`.git/vibem-review-attempts.json` in the workspace); after 3 failed attempts, or with `--no-merge`, the
  task goes to review unmerged and its work merges when the run ends. A remote without the `merge_to` branch yet (an
  empty remote, VM-69 `remote_empty`, or `branch_missing`) is no failure (VM-2005): the run branch is pushed and the
  task goes to review unmerged, so the run-end merge creates the branch; a repo whose session branch has no commit yet
  has nothing to review. Outside runs, in other run modes and without a
  clone plan the command is the plain review as before. The dev harness's hand-over step teaches the loop. The MCP
  `review_task` tool exposes `integrate` but runs no git: agents on MCP only use the CLI for this step.
- **After per-task merges (task VM-1605, proposal VM-1592 §4.1 "What stays"):** the run-end merge of a dev run still
  runs and carries only the leftovers (commits after the last per-task merge: handoff edits, a stopped or limited run's
  partial work); when nothing is left it answers `up_to_date` and the run branch is deleted (providers that keep an
  unmerged head get `deleteMergedBranch`). A failed run still does not merge, but loses at most its current task. Only
  a run-end conflict files the fallback merge task, whose description names the tasks merged on review already, and
  only it pauses lanes (§17.35); a per-task 409 publishes `task.merge_conflict {task_id, key, run_id, repo, base,
  files}` and nothing else. A lost run's salvage (VM-528) files a merge task only for the commits after the newest
  one its reviews merged (the node lists them newest first; all of them when none is listed), and its tasks merged on
  review neither wait for that task nor for the salvage: they are test work at once. A task that was rejected and that a
  later run reworked and merged belongs to that run: a held, declined, refused or conflicting run-end merge of the
  first one neither sends it back nor makes it wait (VM-2303). Merge runs therefore see only
  leftovers. Test, merge, research and design runs keep the run-end merge. The cycle measures count per-task merges
  (`task.merged` repos + `task.merge_conflict`, `waited_ms` request → result) and, beside them, fallback merge tasks
  (run-end conflicts of dev runs); both stay `null` in a window without per-task merges.
- **Pre-merge gate (task VM-1696, owner request of 2026-12-12; config and matcher VM-1698, the hold VM-1702, the
  gate run VM-1703, visibility VM-1700):** dev runs merge after their own targeted tests, so two changes that each pass may break
  develop together and only the Nightly finds it. `merge.pre_gate {shared_paths, max_packages, max_tasks, commands}`
  names when a branch must pass `commands` (e.g. the full unit suite and the smoke e2e tier at both widths), merged
  with the current `merge_to`, before it merges: when a changed path (merge base → branch head) matches a shared
  area (a file, a directory `dir/`, a glob with `*` and `**`), when it changes more than `max_packages` packages
  (`packages|apps|libs|services/<name>`) or carries more than `max_tasks` tasks (`preGateDecision`,
  `packages/shared/src/config/merge-gate.ts`, gives the reasons). No commands = off (the default); a branch that needs
  no gate merges as before. **Hold (VM-1702):** a per-task merge (`integrateTask`) whose commit's paths need the gate
  answers `held` (`held for the pre-merge gate (<reasons>); its work merges after the gate, when the run ends`) and
  the review goes on; the run-end merge decides over the paths of each writable repo's whole branch (merge base →
  head, `MergeSecretScan.branchPaths`; paths it cannot read count as none) and the run's task count, and holds every
  branch of a matching run like an untrusted run's (VM-856): a hold task (`Pre-merge gate before merging run <id>`,
  labels `merge`, `pre-gate`, backlog, no run takes it) the run's review tasks depend on, `run.merge_held` with
  `gate: [reasons]`, and the owner-only card `Merge held for review: run <id> needs the pre-merge gate` with the
  reasons, commits, diff stat and handoffs; **Merge** merges without a second gate, **Decline** sends the review
  tasks back. Untrusted input takes precedence (one card, its own reasons); an owner-approved merge is not gated
  again. **Result (VM-1704):** `POST /tasks/:id/pre-gate` (`vibem task pre-gate <hold> passed|failed`, the owner or
  an active test run of the project) settles the hold: `passed` completes the hold task and merges the held branches
  (queued, secret scan, no second gate); `failed` merges nothing, cancels the hold task and sends every review task
  of the held run back to `ready` with the failures (the ones naming the task first) and the unmerged branch to
  continue from; both publish `run.pre_gate`. Every review task goes back, not only those a failure names, because
  none of its held work is on the merge branch and a review task without its work would be verified against code
  that is not there; a task merged on review (its `merged` record names this run) stays in review, does not wait for
  the hold, and is not sent back by a failed gate or the owner's Decline either: its work is on the merge branch
  (VM-2000); the failures say whose test broke, so no extra fix task is filed. **Test work (VM-1706):** a
  pending gate hold makes a test due right after merges (mode choice below, `inputs.pre_gates`); `tasks/next` of a
  test run carries `pre_gates [{hold, run_id, reasons, repos [{repo, branch, base}], commands}]` and `vibem next`
  prints them first with the steps (a scratch branch from `origin/<base>`, merge each held branch, the commands in
  order, report; never fix the branch). Test runs of a project with gate commands get the harness block "Pre-merge
  gates come first". **Batch (VM-1707):** several pending gates are one batch: every held branch merged onto the
  merge branch together, the commands once, then `vibem task pre-gate <hold> passed|failed --and <other holds>` (one
  report per hold, the note names the batch). Results are not cached: a hold is settled once (a pass merges it, a
  failure cancels it) and a new hold always carries new commits, so no (`merge_to`, branch) pair is checked twice.
  **Visible (VM-1700):** the hold task and every task of the held run carry `pre_gate` (state `pending`, then
  `passed`/`failed` with the counts, or `approved`/`declined` when the owner's card settled it; reasons, commands, hold
  and settle times), shown by `vibem task show` and the task drawer ("Pre-merge gate"); a result logs
  `pre-merge gate: <commands> — passed|failed (N tests)` as a `merge` entry in the held run's log and the reporting
  test run's; the cycle stats count gates run, passed, failed, overridden and pending and how long holds kept merges
  back (`pre_merge_gates`, the Runs tab's Work cycle card, `vibem cycle stats`).
  Scenario `scenarios-pre-gate.e2e.test.ts`: a shared-path branch that breaks `test.sh` is held, the next run is a
  test run that reports the gate failed and the task goes back unmerged; a branch outside the shared areas merges
  as before. The card stays the owner's override. The values planned for this repo (VM-1701): shared paths
  `packages/shared/src/config/`, `packages/master/src/config/`, `packages/web/src/pages/settings/` (settings and
  config), `packages/web/src/pages/FirstRunChecklist.tsx`, `packages/web/src/auth/` (setup and first
  run), `packages/master/src/scheduler/`,
  `packages/master/src/runs/service.ts` (scheduler and runs), `packages/master/src/prompts/`,
  `packages/agent-adapters/src/` (prompts and harness), `packages/web/src/shell/`, `packages/web/src/ui/` (the web
  shell), `e2e/fixtures.ts`, `e2e/helpers.ts`, `e2e/playwright.config.ts` (e2e helpers); `max_packages` 3, `max_tasks`
  5; commands `pnpm test` and `pnpm build && pnpm e2e` (the default smoke tier runs desktop and phone).
- After a run: for each repo, master (via a node) tries fast-forward, then a clean merge into `merge_to`.
  Conflict → `merge` task (priority 0) → next run is a merge run with the **agent-editable** prompt `merge.md`.
  Implemented (task 52): the master merges on the **git provider** (`GitProvider.mergeBranch`; Gitea: a pull request
  the admin account opens and merges at once — fast-forward-only first, else a merge commit; the run branch is
  deleted after a merge, a conflict closes the pull request and leaves `merge_to` untouched) for every repo the node
  pushed a run branch with commits for, after runs that ended `succeeded`, `stopped` or `limited` (a failed run's
  work stays on its branch). A conflict creates one merge task per branch (`Merge <branch> into <merge_to> (<repo>)`,
  type `merge`, priority 0, label `merge`, the branch's files and how to merge it) and seeds the project's
  agent-editable prompt `merge-rules` (the `merge.md` above), which merge runs get in their prompt. The run's tasks
  in `review` get a dependency on that merge task (VM-529): their work is not on `merge_to` until it is merged, so test
  runs wait for it (a merge task in `review` or `done` satisfies it). A merge the remote refuses (VM-2183,
  `mergeRefusedByRemote`: branch protection, rulesets, a pre-receive hook, a credential without push to `merge_to`;
  not a moved `merge_to` or a network error; the providers' own merge APIs say it with the result `refused` and the
  server's text, VM-2250: GitHub's 409 other than "Merge conflict", GitLab's missing approval or required pipeline,
  Gitea's branch protection, Bitbucket's 400) files the same merge task in `backlog` with label `merge-blocked` (the
  remote's message and the fixes; no run starts it before the owner makes it ready), the run's review tasks depend on
  it and get a `merge blocked: <repo> — …` note on top of their handoff, and one `health` inbox item per repo (key
  `merge-refused:<project>:<repo>`) names `merge_to`, the message and the fixes: let the VibeMachine user push to
  `merge_to`, pull-request mode, or another `merge_to`. A failed merge's run-log hint names its merge task only when
  there is one. **Test runs get only merged work (VM-529):**
  `tasks/next?mode=test` (also a test run's own task and its prompt's review queue) skips a review task whose newest
  work run is still active (its branch merges when that run ends) or was lost less than 24 h ago with no merge task
  it depends on in `review`/`done` (the salvaged branch becomes a merge task first, VM-528); the explain reason says
  `<KEY> is not merged yet: …`. Any merge task that names the lost run's branch (`vibem/run-<id>`, a recorded branch
  of the run, or its id) in its title or description counts as well, linked or not (VM-654: a merge filed by hand);
  the reason names an open one ("merge task <KEY> merges its branch … first") or says how to get it merged ("file a
  merge task for vibem/run-<id>"). A merge task created for a run's branch (`vibem/run-<id>` in its title or
  description, whoever files it) becomes a dependency of that run's tasks in `review`, as after a salvage. Cancelling
  such a merge task (e.g. a duplicate of another merge of the branch) drops it from those tasks' `depends_on` again,
  and a cancelled merge dependency counts as satisfied once another merge task naming each of its branches is in
  `review`/`verified`/`done` (VM-661). The conflicting
  branch is already in the merge run's session repo as `origin/<branch>`; once a later merge moves `merge_to` past
  it (the merge run merged it), the master deletes it on the provider (`GitProvider.deleteMergedBranch`, only when
  `merge_to` contains its head; merge tasks of the last 14 days; task 300). A merge task of a branch deleted that way
  that is still `ready` (or `in_progress` held by no active run) goes to `review` with the note "nothing left to
  merge" (task VM-195). The master starts the merge task a merge run's prompt names when it dispatches the run
  (`ready` → `in_progress`, held by the run), so `vibem task review` works without `task start` and no other merge
  run gets it; the scheduler starts no merge run and no test session while merges of the project's ended runs are in
  flight (a test session would check out the old `merge_to`, VM-1141). **One merge
  run for all branches (VM-327):** at dispatch the merge run also starts every other `ready` merge task (oldest
  first, at most `prompt_builder.merge.max_tasks`, default 20, in all), so they are its tasks and no second merge run
  is started for them; its run context lists them (branch, base, repo, the `git diff --stat origin/<base>...` command,
  the files each branch changes) and the files more than one pending branch changes. Its steps: plan first (order,
  conflict strategy per branch; written with `vibem handoff` on the first merge task), merge them in one pass, hand
  each to review. A merge task filed after the merge run was queued is not offered to it by `vibem next` (VM-787: the
  run's read credentials cover only the branches that existed at its setup, VM-237); no second merge run starts while
  one is active, and the scheduler starts the next one for that task once it ends. Results are
  `run.merged` / `run.merge_conflict` / `run.merge_failed` activity events. Chat branches join with M5 (task 80).
- Agent edits of agent-editable prompts create a new prompt version + activity event; owner can diff and revert.
- Runs cannot push at all: their git token is read-only; the node pushes the run branch after the session (task 238).
  **Push on demand (task VM-154, owner 2026-11-30):** a run saves committed work early with `vibem run push`
  (`POST /runs/:id/push`, MCP `push_run`; node protocol 28 `run.push`): its node pushes the run's own branch of
  every writable code repo now with the credentials it already holds for post-run git — never force, never another
  branch — and answers per repo (pushed sha / already pushed / nothing / error). The session repos stay untrusted
  (task 220): the node freezes the run container while it checks the git dir and imports the branch into the
  session's staging repo (VM-953), thaws it, then pushes from that repo. At most once a minute per run; running Docker runs only (host runs: not yet).
  Post-run git is unchanged (it pushes the rest and merges).
  **Branch state while a run runs (task VM-944):** the run page's Branches card shows each writable repo's run branch
  with its local commits before the first push (`3 local commits, not pushed yet · abc1234`) and afterwards the pushed
  sha and any newer local commits. Local commits come from the node (`GET /runs/:id/git`, node protocol 39
  `run.git_status`): it reads the untrusted session repo like push on demand (frozen, imported into the staging repo,
  thawed), asked by the master at most every 20 s per run. The pushed tip is recorded on the run (`Run.pushed`) at every
  push of the run branch through the master's git proxy (the agent's own push, VM-806, and the node's), every push on
  demand and from `run.exit`.
  They can read every session repo with it (fetch/pull/ls-remote: the session credential helper answers for all of
  them; task 300).
  **Push guard (task VM-675):** before every push of a run branch (post-run git and push on demand) the node checks
  the commits that are not on the remote yet (not reachable from an `origin` ref of the staging repo): a commit that adds or
  changes a file over 50 MB (`PUSH_FILE_LIMIT_BYTES`) or a file named like a core dump (`core`, `core.<digits>`,
  `*.core`) stops the push of that repo — nothing is pushed or merged, the branch stays in the node's staging repo and
  the session for a fix. The error (`push refused: commit <sha> adds <path> (<size>) …`) is in the node log, the run's
  `git_errors` / reason and the push-on-demand result; the master raises one `health` item per run
  (`push-refused:<run>`, linked to the run's tasks) and appends the same lines to each of the run's task handoffs.
  The gate's `files` step (VM-678) catches the same earlier; this guard covers runs that commit without the gate.
- Push to remotes not in `push_allow` is impossible from runs; publishing is a gated action: the agent files an
  approval, the owner approves, then a privileged master job performs it. Task 53: `vibem approve-request <gate>` (gate from
  config `gates`) waits for the answer — exit 0 only when approved; the agent performs gates without a hook itself
  after approval, and gates with `gate_hooks.<gate>` are performed by the `gate_action` master job (signed webhook,
  result in the item thread). Rejections end the wait with exit 1 and run nothing.
- **Flaky-test registry (task VM-1669, part of VM-1663, proposal VM-1597 §3.9):** the master keeps one record per
  test of a project (`flaky_tests`: file + name, occurrences, first/last seen, the last 20 run ids, the last
  first-attempt error, the linked task, quarantine). Test runs and the gate report a test that failed and passed on the
  rerun with `POST /projects/:id/flaky-tests` (`vibem test flaky <file> <name> [--error t]`; a run reports for itself).
  The first occurrence is only recorded; the second files one bug task (label `flaky`, source `test`, title
  `Flaky test: <name> (<file name>)`), later ones note it. Before filing, an open flaky-labelled task whose title or
  description names the file and the test is linked instead; a linked task that was closed gets a fresh task when the
  test flakes again (`task_reopened`). At start, open flaky-labelled tasks whose title names a test file are linked as
  file-level records (name `*`, never reported directly); the first report of a test of that file joins that task.
  Group failures (VM-2152): a test whose runs and error signature (first error line, numbers and ids blanked) match a
  test already linked to an open registry task joins that task instead of filing its own (retitled `Flaky tests: <n>
  tests failing together (<files>)`, moved from `ready` to `backlog`); a new task starts in `backlog` when 3 or more
  tests flaked in one of its test's runs; at most 3 new flaky tasks per project in 24 hours, further tests join one
  open umbrella task (label `flaky-umbrella`, `backlog`). The
  owner quarantines a test (`PATCH /projects/:id/flaky-tests/:fid`, owner only; `vibem test quarantine <file> <name>
  [-m why] [--off]`): the record keeps counting, the linked task gets a note, and the gate runs and reports it without
  failing on it. `vibem test flakes [--quarantined]` lists the records, most recently seen first.
  The project Runs tab (VM-1671) shows a **Flaky tests · last 30 days** card below the model scorecard (phones: below
  the run list): reports per day as bars (each record keeps its last 100 report times, `seen`), the ten tests flaky
  most often in the window with their linked task and a `quarantined` mark, and for the owner a Quarantine / Lift
  quarantine toggle per test (`PATCH /projects/:id/flaky-tests/:fid`).
  The gate's side (VM-1670, `scripts/flaky-registry.mjs`): inside runs (`VIBEM_RUN_ID`, or `VIBEM_FLAKY_REGISTRY=1`;
  `0` turns it off) `pnpm test` (`scripts/test-rerun.mjs`) and the e2e step (`scripts/e2e-select.mjs`) report every
  test that passed on the rerun (vitest: file + full name; Playwright: `e2e/<file>` + the title path without the
  project) with its first-attempt error. Quarantined tests come from `VIBEM_QUARANTINE_FILE` (the JSON of
  `vibem test flakes --quarantined --all --json` or `[{file, name}]`; how GitHub CI gets them) or the registry; a
  vitest file whose tests that failed twice are all quarantined, and an e2e step whose every failure is quarantined
  (each run left a report, no error outside a test), pass and print `quarantined: failed`, also in the gate summary.
  A registry that cannot be read tolerates nothing.
- **Cycle measures (task VM-1600, proposal VM-1592 §2.1/§8):** `GET /projects/:id/cycle/stats?days=7[&until=]`
  (`vibem cycle stats [-p] [--days n] [--until t] [--json]`) measures the work cycle of a window from what is stored
  — no table of its own: runs by their `ended_at`, events by their time. Run-end merges count per `run.merged` /
  `run.merge_conflict` of a run that still exists (a run with two repos merges twice; the `branch_deleted` cleanup is
  not a merge), split by run group (`dev`, `dev_main`, `dev_lane`, `test`, `merge`, `research`, `design`) and, for dev
  runs, by run length start → end (`<20`, `20-40`, `40-80`, `>80` minutes, lower bound inclusive). Review → verified
  runs from a task's last move into review (looked up to 30 days before the window) to its `verify`; a rejection is
  any review → ready (reject, release after a lost run, a reopened parent). A gate session (`test_role = gate`) fails
  when it ends `failed` or `lost`; tasks released after a failure are the `released` moves of a run that ended
  `failed` or `lost`. Also merge runs (count, per week, minutes, tasks each), tasks per dev run and the context share
  at the end of dev runs (`context_tokens / context_window`). Percentiles are nearest rank. Per-task merges (VM-1605):
  `merges` = merged repos (`task.merged`) + conflicts (`task.merge_conflict`), `attempts_over_one` = tasks with a
  conflict, `latency_minutes` = the review's request → result (`waited_ms`, queue wait included); fallback merge tasks =
  run-end conflicts of dev runs; both `null` in a window without per-task merges. Footprints (VM-1610, §17.35):
  `hot_files` as of the window's end, and over the tasks whose latest per-task merge falls in the window their
  footprint sources (paths, text, learned, none — lane globs are not kept per task) and, for every pair of them in
  progress at the same time (first start → latest merge) in different runs, predicted overlap (footprints overlap,
  learned only from tasks merged before the task started) vs actual overlap (both changed one non-hot file of one
  repo): `missed` = actual not predicted, `false_alarms` = predicted not actual, precision and recall; `null` without
  per-task merges in the window. Owner checks (VM-1662): `owner_task` items answered `done` or `failed` in the window,
  the share answered `failed`, split by where the run checked them first (`verified_in` of their `## Evidence`
  section; `unknown` before it). The other workflow v2 measures
  (cycle time, minutes dev idled on a full cycle) are present and `null` until the tasks that record them land. For vibe-machine, 2026-12-04 16:30Z to 12-11 16:30Z it
  reproduces the proposal's baseline: 65 merge runs, 66 conflicts in 348 run-end merges (19 %), review → verified
  median 1.0 h, p90 2.5 h.

### 6.6 Takeover
`Take over` on a running run: interrupts it, pauses the project loop, opens the same provider session (resume) as an
interactive chat (or a terminal in the container). `Release` → project loop resumes.
Implemented (task 81; the terminal is task 169): `POST /runs/:id/takeover` — the node interrupts the agent but keeps
the session (protocol 19 `run.stop.keep`: exit outcome `idle`, session dir and worktree kept); the run is `idle` with
`takeover`, the scheduler starts nothing in the project meanwhile, and the owner's messages (`POST /runs/:id/input`,
the run page's message box, `vibem run say`) resume the same provider session interactively on the same branch.
`POST /runs/:id/release` ends it like a stopped run: what it committed merges into `merge_to`, the loop resumes.

## 7. Scheduler
- Ticks every 15 s and on events. Candidate projects: active, not paused, no cooldown, not blocked-on-everything,
  inside work windows, has work in some mode.
- Global cap `cluster.max_parallel_runs` + per-node `capacity.max_runs`. Order: priority, then least recently run.
  Fairness: a project running longer than `slice_hours` while others wait gets *yield* (finishes current run).
- Controllers and chats don't count toward run caps but count toward node resources.
- Task 48 (`packages/master/src/scheduler/service.ts`): a pass runs every 15 s and 1 s after `run.ended`, `task.*`,
  `inbox.answered`, `project.created|resumed|updated`, `config.changed`, `node.*` (coalesced; passes never overlap).
  Free slots = `max_parallel_runs` − active (queued/starting/running) dev/test/merge runs, without design
  variant runs (`stamps.design_variant`, VM-2302: a slot of their own, §6.2.1; the node's `max_runs` counts them).
  Candidates: active projects without an active run (one run per project), not cooling down (hook for §6.4 stalls, task 49), inside
  `schedule.work_windows` (owner time zone), whose §6.2 choice has work. Order: yielding projects last when others
  wait (a *stretch* of back-to-back runs — gaps < 10 min — reached `slice_hours`), then project priority, then least
  recently run (never-run first). Starts go through the normal run start (actor `scheduler`, placement + accounts)
  and additionally respect each node's `capacity.max_runs` (manual starts do not); a project that cannot be placed is
  skipped and logged once per reason. Off when config `cluster.scheduler: off` — the **Settings switch**, effective at
  runtime without a restart (task 530). `VIBEM_SCHEDULER` only seeds that setting: written once at startup while the
  global config does not set it, then the switch wins; `VIBEM_SCHEDULER_LOCK=off` is a hard lock (the switch shows
  "locked by environment", config explain marks the leaf with `env_override`). `GET /scheduler` reports the effective
  state and, per project, why a run is active, starts next, has no work or waits (paused, taken over, cooldown, work
  window, no node, refused start with its reason, no free slot); the UI shows a "Scheduler is off" banner with Turn on
  on the Dashboard and project pages, and the project's reason. Test masters never schedule.

- **Runs that cannot start** (task VM-117): run limits are checked on save — a config patch changing `resources.*` whose
  explicit limits no online node's per-run max fits is refused (422 `no_node_fits`) unless forced (`?force=1`, warning
  in the answer; automatic null limits are never refused). Since task VM-130 such runs still start, capped at their
  node's per-run max. When the scheduler is refused for 10 minutes for a reason the owner must fix (missing labels or
  runtime, no usable account — not busy nodes or full slots), it raises one urgent
  `health` inbox item "Runs cannot start in <project>" with the reason and a fix, resolved when a run of the project
  starts; `GET /scheduler` marks the project with `cannot_start {reason, since}` and the project header shows a banner.
  A mode or runtime every node's settings refuse (`runtime.allowed_modes` / `allowed_runtimes`) counts too, but not
  while another node is only busy or limited (task VM-770); the item's fix then names Placement → Allowed modes.
- **Modes no node can run** (task VM-770): a side mode (design, research) with ready tasks whose runs every node
  refuses for such a reason for 10 minutes raises one urgent `health` item per project and mode and episode
  (`placement:<project id>:<mode>`, "Design runs cannot start in <project>") with the reason, the waiting tasks, the
  parents they hold back and the fix ("allow design runs on a node (node page → Placement → Allowed modes), or change
  the task's type"); it resolves itself when a run of the mode starts or no ready task of it is left. A dev stream
  whose only candidates are parents held back by ready subtasks of a mode that cannot run (no node allows it, or its
  last refusal is the owner's to fix) is `waiting` with "VM-425 waits for VM-712 (design), and no node allows design
  runs" instead of idle, and a project with no work in any mode but such parents or ready side work that cannot
  start is `waiting` with that reason, not "no work in any mode". `GET /scheduler` side slots carry `nowhere {reason,
  types}` when no node allows the mode at all; the board marks ready cards of those types "no node runs design tasks"
  with a link to the nodes.
- **Work waiting for a node** (task VM-948): ready work of a mode or lane whose runs no node takes (`no node can take
  the run`) for `cluster.placement_wait_minutes` (default 15) raises one urgent `health` item per project and
  mode/lane and episode (`placement-wait:<project id>:<mode>[:<lane id>]`, "Design runs wait for a node in <project>",
  "Dev runs of lane web wait …") — also when no single reason is the owner's (one node cordoned or full of
  reservations, another refusing the mode), which the VM-117/VM-770 items above leave out; refusals they report raise
  none of these. The item lists every node with its reason classified (mode not allowed, resources — with the node's
  free RAM now beside the reserved requests —, run limit, cordoned, accounts, offline), the waiting side-mode tasks and
  fixes as options: "Allow <mode> runs on <node>" (adds the mode to the node's `runtime.allowed_modes`) and "Start a
  <mode> run now on <node>" (the node `force` would take, VM-177, or one held only by `capacity.max_runs`, which a
  manual start does not count). Only the owner's answer applies a fix; a fix that worked resolves the item (a stream
  still stuck starts a new episode), one that failed reopens it with the error in its thread. The item resolves itself
  when a run of its mode/lane starts or its work stops waiting for a node (gone, or a run of it is active); open
  items of episodes that ended while the master was down are resolved on the first pass after start.

## 8. Placement
Filter nodes: `ready`, version ok, inside work windows, `require` labels match, taints tolerated, requested devices
present + exposed + unlocked, provider CLI + an eligible account available, free RAM ≥ `min_free_ram_mb`, **not
overloaded** (VM-1042: the 1-minute load ≤ cores × node setting `max_load_per_core`, default 1.5, 0 = off — `overloaded:
load 70.4/12, 1100 MB free (max_load_per_core 1.5 × 8 cores)`; and a connected node's last heartbeat at most 90 s old —
`no heartbeat for 95 s (overloaded?)`: a starved node agent stops sending them), **resource fit**
(requests of running runs + this run's requests ≤ `allocatable` for cpus, memory, disk, pids and GPUs — §4.7.1;
memory counts live use, VM-973 below),
run limits capped at the node's `limits_per_run_max` (never refused, task VM-130), host free disk above the floor, temperature < `max_temp_c`, not throttled. Score: `prefer` label matches, lower load, fewer runs, locality (workspace already
cached). Thermal policy: a hot node stops accepting runs and lowers CPU quota of running containers.
**Live memory (VM-973, part of VM-947):** while the node's last heartbeat is fresh (≤ 90 s; `run_stats` are measured
at most every 30 s) an active run holds `max(live memory, base)` of the node's allocatable memory instead of its
request: base = its request, but for a controller or chat session whose turn ended (waiting for a message, transcript
`turn_ended`) the smaller of its request and 512 MB — an idle session no longer blocks a node with a request it does
not use, a run above its request counts what it uses. A stale or missing heartbeat counts the requests (as before).
On top, the node's live free RAM minus the new run's memory request must stay ≥ `capacity.min_free_ram_mb` (`not
enough free memory now (free 3500 MB − 3072 MB < capacity.min_free_ram_mb 1024 MB)`), so a node whose processes use
more than reserved gets no new run; running runs are never stopped to make room. The memory refusal shows both
numbers: `not enough allocatable resources (memory: 3584 MB held by 2 active runs (reserved 5120 / used 427 MB) + 3072
MB > 6200 MB)` — the same text in `409 no_placement`, the scheduler's waiting reason and the queued run. A forced start
(VM-177) skips both checks and names what is short. The least-waste score uses the held memory too.
**Memory mode `used` (VM-1311, owner request 2026-12-08):** config `placement.memory_mode` (`reserved`, the default =
the rules above | `used`; global and project layers, the node setting `placement.memory_mode` `inherit|reserved|used`
overrides it per node). In `used` mode an active run that is not an idle session holds `max(peak × (1 +
placement.memory_headroom_pct %), placement.memory_floor_mb)` (defaults 30 %, 512 MB): peak = its highest `run_stats`
memory over the last `placement.memory_window_min` minutes (default 10; the master keeps the samples of the nodes'
heartbeats in memory, so after a master restart runs count from their next samples), plus reserved test services
(VM-860); a run not measured yet counts its request. The new run still needs its own request on top, and the live
free-RAM check above still applies. Guards: a node with an OOM kill in the last `placement.memory_oom_fallback_min`
minutes (default 30; a run failed `oom…` or a process killed for memory, `OOM_CHILD_NOTE`) counts reserved until then and
says why (`reserved mode: OOM kill of run … at 09:50 UTC (placement.memory_oom_fallback_min 30: until 10:20 UTC)`); a
node whose swap is more than `placement.memory_swap_max_pct` % used (default 50, from the heartbeat's `system.swap`)
takes no new run (`memory pressure (used mode): swap 80 % used > …`), and so does a node whose memory PSI `full`
avg10 (heartbeat `memory_pressure`, VM-1317) is above `placement.memory_psi_max` % (default 10; `memory pressure (used
mode): memory PSI full avg10 23.5 % > placement.memory_psi_max 10 %`; a node without PSI is not checked). Per-run limits, the OOM score and
`resources.oom_retry` are unchanged. Refusals count the same way (`memory, used mode: held 13.2 GB by 4 active runs
(peak 10400 MB + 30 %, reserved 12 GB) + 3 GB > 13.7 GB`); a placed run's `resources.notes` (run log) carry the used-mode
line with `≤`, or why a node configured for used counted reserved. `GET /nodes` `runs_resources.memory` and `vibem node
show` (`memory counted`) / the node page's Resources card show reserved vs counted memory and the mode under the
global config.
Implemented (task 91, `packages/master/src/runs/placement.ts`): the filters above (devices since task VM-2, right
after the taints, from the run's task's `requirements.devices`), in that
order with the first failing one as the node's reason; `require` = config
`placement.<mode>.require` plus the task's `requirements.labels` (task wins per key), and `arch`/`name` match the
node's own fields unless the owner set such a label; a `NoSchedule`/`NoExecute` taint `key[=value]` refuses runs that
do not require that key (and value), `PreferNoSchedule` costs 5 points; free RAM, temperature and "throttled now"
(Pi flags 0x4/0x8) only refuse with telemetry. Score: +10 per matching `prefer` label, +5 when the node ran the project
in its last 50 runs, −3 per active run, −5 × load per core; least waste (task VM-18, below the `prefer` labels): up
to +3 × the share of the node's free allocatable CPU or memory the run's requests take (best fit: big nodes stay free
for big runs) and −2 on a node with schedulable GPUs (exposed, plugged in, usable) for a run that asks for none; ties
by name. Every node's line (`x86: chosen, score 10
(prefer speed=fast +10)` / `pi: labels: needs arch=amd64`) is in `409 no_placement` `nodes[]` and in the `run.queued`
event's `data.placement`.
- **Node work windows** (task VM-3): `node.work_windows` entries are `[days ]HH:MM-HH:MM` in the owner time zone
  (`Mon-Fri 09:00-18:00`, `Sat,Sun 10:00-14:00`, `22:00-06:00`; a range past midnight belongs to the day it starts on;
  validated on `PATCH /nodes/:id`). Work runs (dev/test/merge) are placed on a node with windows only inside one of
  them (`outside its work windows (…)`, right after the connection check); controller and chat sessions are not
  limited. Project windows stay `schedule.work_windows` (scheduler).
- **Thermal policy** (task VM-3, `nodes/thermal.ts`): on each heartbeat the master checks the node; at `temperature ≥
  capacity.max_temp_c` or Pi "throttled now" it is hot — placement refuses it, and every running docker run on it
  gets half its CPU limit (the owner's live limit if set; at least 0.5) through run control (`run.control`, actor
  `thermal`, audited). Runs that start while hot are throttled too. When the node is 5 °C below its limit and not
  throttled, the runs get their limits back (unless the owner changed them meanwhile). Each change is a `node.thermal`
  event (`state hot|cool`, temperature, runs). Host runs have no live limits and are left alone.

## 9. Accounts and limits
- Account pool per provider with order. Selection: first `ok` account allowed for the project and logged in on the
  chosen node (vault-backed accounts count as logged in everywhere; a `limited` account whose `limited_until` has
  passed is usable again). Usage per account tracked from run usage; limits from provider responses: a `limit` event
  → `limited` until the reported reset (default +1 h when unknown; a wall-clock reset in a limit text that passed at
  most 10 min ago means "about now" and becomes now + 2 min, never the same time tomorrow, VM-2033) — it goes back to `ok` (event `account.state`
  `limited → ok`) once `limited_until` has passed (checked on every account read and selection) or when a run of the
  account ends with a successful `result` (task VM-452) — only the run that hit the limit or one started after it
  (VM-1796: a sibling run's turn may have ended just before the limit; after a master restart only the reset or the
  provider's free windows clear it) —; a limit reports itself several times per run (rate-limit
  event, error message, result), so a `limit` event never shortens a stored future `limited_until`: the later reset
  wins, and an event without a reset takes the provider-reported full window's reset before the +1 h default
  (VM-738). A provider-reported 5 h or weekly window (task 528; Claude `five_hour`/`seven_day`, Codex
  `primary`/`secondary`, not model-only windows) at 100 % (or `rejected`) with a future reset makes the account
  `limited` until that reset even without a limit event: selection, the scheduler's explanation and the Accounts
  State column use the later of both, and a successful `result` does not clear the limit while such a window is
  full (VM-738); a provider report (limits refresh or a run's rate windows) that carries every 5 h / weekly window
  the account has, each below 100 % and not `rejected`, turns a `limited` account `ok` before `limited_until`
  (`account.state` `limited → ok (the provider reports free limit windows)`, VM-1459); a report re-sent from an older
  snapshot (a Codex rollout line's time, `rate_windows.observedAt`) from before the limit (after a master restart:
  before the start) neither clears it nor overwrites the windows unless it shows a used-up window (VM-2031) —, spend/credits → `exhausted`, a login failure
  (adapter error `reason: auth`, e.g. "refresh token was already used") → `invalid` + an urgent inbox item; the owner
  sets the account back to `ok` (`vibem account set <a> --state ok`) after a re-login.
- Limit-aware placement (VM-1655, proposal VM-1597 §3.1 phase 1): a blocking window (5 h / weekly) reported at
  98 % or more, or with status `rejected`/`limited`, with a future reset takes no new run, although the account stays
  `ok` (the scheduler's explanation: `<name> at its limit until <reset> (<window> 99%)`). Among the usable accounts a
  subscription whose 5 h window has less room left than the run's expected cost (measured capacity × (1 −
  utilization), VM-969; an implausible estimate gives way to its peers' or plan's, VM-1163; expected cost = median of
  the last runs of the project and mode, VM-968) is skipped (`<name> 5h window too full for the run (about $x of $y
  left, run about $z)`); without a reported utilization, a measured capacity or a cost history nothing is skipped.
  Runs in flight on the account (queued with it, starting, running; VM-1808) reserve their expected cost minus what
  they spent so far: the room left is the capacity left minus those reservations (`…, $r reserved for runs in
  flight, …`), so parallel starts stop at the window's room instead of all hitting the limit together; a sleeping
  session reserves nothing. Each subscription window of `GET /usage/accounts` also carries an **outlook** (VM-1808):
  `room_usd` (capacity left minus the reservations), `in_flight_usd`, `queue_usd` (the ready tasks of the active
  projects whose dev runs may use the account, each at its expected cost by size: the median of the project's last dev
  runs of that size with at least 3 of them, else the run median × ½ / 1 / 2 for S / M / L), `queue_tasks`,
  `runs_left` (runs of the usual cost that still fit) and `queue_fits` (the queue fits before the reset); null
  without a capacity estimate or a reported utilization. **Limit pacing (VM-1809, `limits.pacing`, on by default, per
  project):** a subscription window is *tight* when its forecast at the current pace (the Usage page's `forecast`)
  runs out before its reset. While every account the project's dev runs may use (its dev provider's, enabled, not
  invalid, serving dev runs; one at its limit is the limit policy's and not counted) is tight — an API-key account or
  one window with room lifts it — (1) the scheduler starts one dev run at a time for the project (refusal `limit
  pacing: <account> 5h window runs out about <time>, before its reset at <time>: one dev run at a time`), (2) dev runs
  take no L task until the reset (`tasks/next` explains `<key> (size L) waits for the window's reset: limit pacing:
  …`; a run's own task is not taken away) and (3) merge and test runs and dev runs of an S task take the cheapest
  model (by price) among the provider's `models.dev|test|merge` cells when it is cheaper than the rules' choice; a
  lane model, run profile or task `model_override` still wins and the provider never changes (that is the limit
  fallback's). The run's `model_reason` says `limit pacing: …: the cheapest cell models.<row>.<provider>`. **Display (VM-1810):** the dashboard's Accounts card shows under each subscription account a line per
  window — "5 h lasts until ~16:40 at this pace", "weekly lasts until the reset (Wed 09:00)", "no estimate yet" — or
  one "limited until 17:56"; the project header shows "Limits" with, per subscription account its runs may use
  (`allowed_projects` empty or naming it), the window that stops it first. Red when limited, used up or out within the
  hour, yellow within three hours.
  The run's row is written in the same transaction that checks its account's limit once more, so a limit reported
  between the choice and the write refuses the start (409 `no_placement`) instead of a run that ends `limited` at
  once. Run stats count `quick_ends {runs, limited}`: unattended runs that ended within a minute of their start.
  Settings › Limits warns when a fallback provider (the other provider of a mode's, while `limits.on_limit` or
  `wait.then` is `fallback`; VM-1675) can run on fewer than half of the nodes
  (a vault account runs everywhere, a node login only where it is logged in). Resuming a limited session (change 3)
  is a later task.
- On/off switch (VM-739): the owner switches an account off (`enabled: false`, Accounts page switch, `vibem account
  set <a> --disable`) without deleting it or narrowing its projects — selection skips it for every mode (controller and
  forced runs too; the scheduler's explanation says `<name> disabled`), sessions already using it finish; `--enable`
  switches it on again. Separate from `state`, which only provider answers set.
- Switching: when a run hits a limit, the account becomes `limited_until`; the next run picks the next account
  (same provider first, then fallback provider if policy allows). UI shows each account's state and reset time.

## 10. Controllers, chats
- **Project controller**: pinned interactive chat, one per project, runs as a `controller` run on the master node
  (or a configured node) in the project workspace (read-mostly; may edit rules/prompts/docs, not product code unless
  the owner asks). Built-in role = skill phases: proposal → setup; roadmap, milestones, tasks, config,
  prompts, priority, pause/resume, answering inbox items with the owner. Token scope `controller:<project>`.
  Implemented (task 76, API.md `/projects/:id/controller`): one pinned controller session per project — a message
  starts an interactive `controller` run (or goes into the running one / resumes an idle one); its session token has
  the scope `controller:<project>` (revoked when it idles or ends) and it gets the MCP servers of `mcp.controller`
  with the `vibem` tool set `vibem_mcp.tools.controller`. The chat tab of the project page is task 406.
- **Global controller**: same tools, scope all projects + nodes + accounts (read-only: list/show; registering,
  changing and deleting accounts stays with the owner, task 427) + global config; creates projects.
  Implemented (task 77, API.md `/controller`): one pinned session in the master's **internal project**
  (`projects.internal`, "Global controller", created on first use, hidden from `GET /projects`), token scope
  `controller:global`, vibem MCP tool set `vibem_mcp.tools.global_controller`. The internal project never uses the
  default git provider (task VM-178: a broken or regular-mode Gitea took the global controller and node provisioning
  down): it lives on the master's built-in git (`builtin`), or on `none` when the default is `none` or there is no
  built-in git, and stays there when the default changes. An internal project from before on another provider is moved
  on its next use (fresh seeded workspace on `builtin`, the old provider's repos leave the project, nothing is deleted
  there; a failed move is logged and retried later). On `none` the internal project has no repos and the node runs its
  sessions in a local scratch workspace (empty git repo, no remote, nothing pushed; task 428). New projects follow **proposal → owner
  OK → setup**: it proposes (name, goal, milestones, first tasks, repos, questions) in chat or as a `proposal` inbox
  item, waits for the owner's agreement, then creates the project, milestones, tasks and decision memory through
  `vibem`. Its UI page (chat) comes with the controller chat component (task 406).
  **Chats** (owner decision 2026-12-17, VM-2116/VM-2120): the owner holds up to 5 chats with the global controller at
  once (the main chat included; another is refused, 409 `chat_limit`). Each chat is its own chain of controller
  sessions (`Run.chat_id`, null = the main chat) with its own provider session, context, transcript, run branch and
  refresh summaries (tag `chat:<id>`; a chat's next session starts from its own chat's summary); memory, the inbox and
  the workspace repo are shared, and every chat's branch is merged when its session ends, as before. Events nobody
  addressed (inbox cards, health items, notices, Telegram) go to the main chat; a session's chat requests, follow-ups
  and their answers return to its chat (to the main chat once it is closed). An idle chat sleeps like any controller
  session and resumes on its next message; messages held for a usage limit wait per chat. A chat is closed with
  `DELETE /controller/chats/:chat` (its session ends after its refresh summary); the main chat cannot be closed.
  `PATCH /controller/chats/:chat` (VM-2117) renames a chat (the main one too: its title lives in its own `main` row)
  or makes it the main chat: its sessions and held messages swap with the main chat's in one transaction, so the
  history follows the title, the id `main` stays the main chat's and the former main chat can be closed; a refresh
  summary belongs to the chat of the session it summarises. The Controller page (VM-2117) lists the chats beside the
  conversation (title, state working / active / sleeping, last activity, an unread dot kept per browser, the main
  chat marked as where inbox cards, health items and notices land), switches between them with `?chat=<id>` (each
  chat its own history, request windows and follow-up cards) and opens, renames, closes and promotes them; New chat
  is disabled with the reason at 5. CLI: `vibem controller chat ls|new|rename|main|close`, `--chat` on the
  controller commands, `vibem run ls --mode controller` names each session's chat. All
  chats share one worker container on their node (VM-2121): the master sends the internal project's controller
  sessions (not host runs) with `run.start.share_key` (`controller-<project id>`) and prefers a live sibling chat's
  node; the node's Docker runtime starts one holder container `vibem-run-shared-<key>` (the run image on
  `sleep infinity`, label `vibem.share`) with one read-write mount of the project's sessions dir and the shared node
  mounts, and runs each session as a `docker exec` of the run entrypoint in it (own worktree cwd, own session dir,
  secrets on stdin as before). The holder's memory and pids limits are the sum of its live sessions' (container
  update); a stop sends INT to the session's process and then KILL to every process of that run id in the holder;
  the exit code comes from the exec; the holder is removed when its last session ends. A session falls back to a
  container of its own when its mounts, devices, egress rules, root shell, Docker-in-run or session files do not fit
  the live holder. Known limits: run control (pause, live limit changes), run-monitor stats, terminals and tunnels
  address `vibem-run-<id>` and do not reach a shared session; the entrypoint's pids figure is holder-wide; a node
  restart reaps the holder (interactive sessions are never adopted) and each chat resumes its kept provider session
  on its next message.
- **Controllers can change every setting** the UI can (config at every layer, prompt builder options and free-text
  blocks, MCP entries, skills, repos, nodes/accounts for the global controller), always through the API with audit
  events; destructive changes (delete project/repo, remove node, secrets) ask the owner for confirmation in chat.
  They work through the **built-in MCP** (§13.1) and **built-in skills** (§13.2).
  Implemented (task 147): registry routes carry a `destructive` flag; a controller's destructive call is refused with
  409 `confirmation_required` plus an owner-only `approval` inbox item (gate `confirm`) shown as Approve/Reject cards
  above the controller chat and in the Inbox; the same call repeated with `X-Vibem-Confirm: <item id>` (MCP `confirm`,
  CLI `--confirm`) runs once (API.md "Owner confirmation"). Since task VM-1035 the owner's Approve executes the stored
  call at once (the master replays it as the caller, once, unchanged, within 30 min) and puts the result on the card;
  the controller is not woken: its waiting CLI call (`--approval-wait`, default 120 s) prints the result, otherwise it
  gets the outcome as context with the owner's next message (`GET /confirmations/:id`). Destructive: archive project, remove repo/volume, applied
  prune/disk GC, MCP catalog changes. The global controller also manages the MCP catalog and node tools, prune and
  disk GC. Owner-only by decision (no controller tool): secrets, tokens, logins, danger switches, accounts (task 427),
  automations (decision 60), git providers (59), repo credentials/remotes, known hosts, deploy and push keys (58)
  and deleting a project (65). Coverage matrix:
  `packages/master/test/controller-settings.test.ts`.
  **Global controller standing rights** (task VM-346, owner 2026-12-02; extends decisions 51, 60, 61): the global
  controller manages nodes (every field and setting, devices, mounts, env with secret names, tools and the tool
  catalog, packages, updates; destructive node calls through the confirmation above) and server settings (the global
  config layer incl. the security keys, global prompts, MCP catalog, skills, account metadata, git provider name/
  owner/default/test/delete, preview settings, automations without pasted secret values) without a
  switch. Still the owner's: secret and credential values, tokens, logins, the danger switches and `controllers.*`,
  `parallel.*` (decision 57), approvals and where they are answered (`gates`, `gate_hooks`, notification
  destinations, `allow_approvals`), `host_root_setup`, `full_access`, a node's `runtime.allow_full_access` and
  `runtime.allow_host_exec` (VM-347), adding a git provider or changing its URL/token. Every change is audited with the actor
  `controller:global`. API tests: `packages/master/test/global-controller-rights.test.ts`. Tasks are fully the controller's (task VM-344, §4.3 "Free
  edits"): any status with a reason, every field incl. `source: owner`, and removing or replacing the artifacts and
  attachments of tasks in its project (`DELETE /artifacts/:id`; MCP `list_task_attachments`, `delete_artifact`).
  **Commands on nodes** (task VM-347, owner 2026-12-02; §17.41): the owner and the global controller run shell
  commands on nodes (`POST /nodes/:id/exec`, MCP `exec_node`, `vibem node exec`) as the node's user without a switch;
  root (`as: host`) only on nodes whose owner set `runtime.allow_host_exec`, and each root call of a controller is
  confirmed by the owner (unless `allow_all` + `allow_approvals`, as for every confirmation). Project controllers and
  runs never (not even under `allow_all`).
  **Join and provisioning tokens** (task VM-437, owner 2026-12-02): the global controller creates node join tokens
  (`POST /nodes/tokens`) and provisioning tokens (`POST /nodes/provision-tokens`) without a switch, but never sees
  their value: its answer is `201 {id, name, expires_at, inbox_item_id, sent_to: owner_inbox}`. The token and the
  line to run (join command and its Docker variant; the `curl … | sudo sh` bootstrap line) go to an owner-only global
  inbox item (type `node`, option Done, auto-resolving when the token expires; flag `has_owner_value`). The value is
  stored apart from the item (table `inbox_secrets`), so no item read, list, event, Activity entry, notification or
  controller transcript carries it; only the owner reads it (`GET /inbox/:id/secret`, the inbox's "Show the line"),
  and it is deleted when the item closes (answered, resolved or expired). Project controllers and runs get 403, also
  under `allow_all` (both routes and the secret read stay on the never-list).
- **Danger switches are permission presets** (task VM-1928, part 2 of VM-1754; decision 51, VM-264/VM-290 kept as
  rules): `allow_approvals`, `allow_security_changes` and `allow_all` are named, time-boxed presets over
  `permissions.<role>` (§12 "Permissions"). Turning one on (owner password, `POST /config/danger`, `vibem config
  danger on <switch>`, Settings › Danger zone; default 60 min, at most 7 days — "until turned off" is that longest
  window, a preset always reverts) writes, in the same layer and the same audited write, `allow` keys with a
  `permissions_until` of the switch's expiry: on the global layer for `project_controller` and `global_controller`, on
  a project layer for that project's controller only. Turning it off, an owner patch clearing
  `permissions_presets.<switch>` and the 30 s sweep at its expiry remove them (an expired key stops counting at once
  anyway). `permissions_presets.<switch>` (its expiry; VM-1929 moved it out of `controllers.*`) is the preset's marker
  (banner, `GET /config/danger`, Settings › Danger zone with the expiry, the rights table's source) and names its keys:
  same layer, `allow`, expiry equal to the marker. Only `POST /config/danger` sets it (a patch or revert may only clear
  it); like `permissions*` it is a strict owner key. A capability the layer already sets for the role (exact
  key, group wildcard or `*`) is left as the owner set it; two presets granting one capability keep it until the later
  expiry. Enforcement reads only permissions — the route guard (an explicit allow opens a route past its scope), the
  inline owner checks, the config service and the inbox service; no check reads the switches. What each grants:
  `allow_approvals` → `inbox.approve`, `safety.gate_approve`; `allow_security_changes` → `config.write_security`,
  `safety.gates_edit`, `safety.approval_channels`; `allow_all` → those three, `config.write_workflow` (`workflow.*`),
  the inline checks it opened (`repos.edit`: repo credentials, mirrors and remotes; `runs.start`: start anyway with
  `force`; `projects.delete_own`: deleting a project it did not create; global controller also `schedules.edit`:
  global schedules, `projects.create`: projects with a git provider or repo credentials) and the capability of every
  owner-only route off the never-list (`allowAllOpens`; every such route has one: `repos.admin`, `repos.known_hosts`,
  `repos.test_access` (VM-2179: test-access of a project repo, so a project controller gets it),
  `integrations.create`, `runs.chat_requests`, `inbox.triage`, `inbox.needs_me`, `tasks.lookup`, `tasks.gate_report`,
  `tasks.quarantine`, `projects.export`/`trash`/`admin`/`promote`, `system.backups`/`admin`, `config.transfer`, …); a
  project controller gets only capabilities whose owner-only routes all name a project object in their path, so the
  route guard keeps it in its own project. `allow_all` and `allow_approvals` on together add
  `safety.skip_confirmations` (destructive calls without the 409 `confirmation_required`, until the earlier expiry);
  otherwise destructive calls keep the confirmation flow. **Never**, by any preset or layer: the owner-only
  capabilities (catalog `ownerOnly`, §12) — sign-in, sessions and the password (`owner.sessions`), API tokens
  (`tokens.manage`), secret values and the vault (`secrets.*`, `inbox.secret_answer`), provider accounts (`accounts.*`,
  wiping node accounts), owner shells and browsers (`owner.terminals`, `owner.browsers`), the owner's devices,
  notification tests and preferences (`owner.devices`, `owner.preferences`), provisioning (`owner.provisioning`,
  `nodes.join`), the owner's conversation with sessions (`owner.conversation`) and the danger switches
  (`safety.danger_switches`, `controllers.*`, `permissions_presets`); also `host_root_setup`, full access and `permissions*` (strict owner
  keys), pasting secret values, writing as the owner. Run, node and join tokens never get a preset. Every owner-only
  call or action a preset's key let through is audited as `controller.allow_all` (`summary` ends `(controller under
  allow_all)`, `data.switch`, `data.operation`, `data.target_project`), config changes as `config.changed` with
  `data.under_switch` naming the preset. The vibem MCP `tools/list` of a controller lists the opened tools while
  `allow_all` is on; the API decides each call. Routes outside the registry (WebSocket, git smart-HTTP proxy,
  `/metrics`) are not opened. Differences from the switches before VM-1928: a project layer's switch no longer lets
  the global controller write that project's security keys (the global preset does); a project controller no longer
  gets an owner-only route that names its project only in `?project=` or the body (none it needs). Tests:
  `packages/master/src/auth/presets.test.ts`, `packages/master/test/scope-matrix.test.ts` ("allow_all preset × route":
  the preset opens exactly the routes the switch opened; "never-list × a layer allowing everything"),
  `packages/master/test/allow-all-routes.test.ts`, `packages/master/test/danger.test.ts`.
  **Migration** (task VM-1929, part 3 of VM-1754): the startup config sweep (`sweepConfigLayers`,
  `packages/master/src/config/danger-migration.ts`) turns a stored layer's `controllers.allow_approvals` /
  `allow_security_changes` / `allow_all` (+ `_until`) into the preset — global and every project layer —, removes the
  old keys and adds one line per switch to that layer's migration notice (one low-urgency notice per changed layer,
  `config.migrated`): on until a time → the preset until that time; on "until turned off" → the preset for its longest
  window (7 days from the migration); expired → removed with the keys VM-1928 wrote for it; stored off → removed. A
  patch or imported layer that still names an old key has it dropped (`deprecated`, `migrateConfigLayer`). Tests:
  `packages/master/test/danger-migration.test.ts`.
- **Danger mode** (`controllers.danger_mode`, owner request 2026-12-02, epic VM-457; the switch is task VM-471): the
  global controller acts as the owner on a host. Owner only (`POST /config/danger` with the password, `vibem danger
  on --for 2h [--node <node>] < password` / `off`, Settings › Danger zone), global layer only, always timed — default
  2 h, at most 24 h, never "until turned off" — with its host node (`controllers.danger_mode_node`, null = the master's
  host); a plain config patch never turns it on or picks the node. While on it is the `allow_all` preset of the global
  controller (not of project controllers) for its window (VM-1929): the global layer's `permissions.global_controller`
  gets the preset's `allow` keys until `danger_mode_until` (the later end wins when the owner's own `allow_all` preset
  is on too), and turning it off or its expiry removes them; the rights table names `danger_mode` as their source.
  `controllers.*` keeps only what is really separate: the switch with its window and host node (`danger_mode`,
  `danger_mode_until`, `danger_mode_node`), its checkouts (`danger_repos`, `danger_companion_*`) and its Host admin
  block (`danger_host_rules`, `danger_changelog_path`). The shell's red banner names the host and the time
  left with **Stop now**, and the global controller chat shows the same strip. Events `danger.started {until, node}` and
  `danger.ended {reason: off|expired}` (the 30 s sweep) beside `config.changed`. Owner-equivalent grant (task VM-472):
  while on, the global controller passes owner-only routes like the owner — only sign-in/sessions (`auth`), API tokens
  (`tokens`), secret values (`getInboxSecret`; the vault stays write-only) and the danger switches (`setDangerSwitch`,
  `controllers.*`) stay the owner's (shared `DANGER_MODE_NEVER_TAGS`/`_OPS`); destructive calls keep the confirmation
  flow unless `allow_approvals` is on, and approval items keep their rules. Every call it makes in the window that
  reaches a handler — each write and each owner-only call, failed ones with their status — is audited as event
  `controller.danger` (`data.danger: true`, operation, method, path, owner_only, status); plain reads are not. Tests:
  `packages/master/test/danger-mode-routes.test.ts`. Session (task VM-473): while on, the global controller's
  sessions start on the host runtime of `danger_mode_node` (null = the master's own in-process node; a master without
  one refuses with `danger_mode_no_node` until a node is chosen) with full machine access; the node must still allow
  full access and the host runtime (`runtime.allow_full_access`, placement says which setting refuses). When the mode
  starts or ends (`danger.started`/`danger.ended`, off or expiry), a session whose rights no longer match ends at once
  like a refresh — an elevated one mid-turn too, its unit and sudoers drop-in go with it — and the next message starts
  one with the right rights; a missed event is caught by the next message. The chat keeps its history (earlier
  sessions, refresh summary). Project controllers are never affected. Workspace (task VM-548): the danger session also
  gets read-write checkouts of the repos of the projects in `controllers.danger_repos` (slugs) under
  `danger/<slug>/` of its workspace (repo names `<slug>.<name>`; the project's workspace repo at `danger/<slug>`, its
  other repos at their paths inside it, as a code repo since the session has one workspace repo) and, when
  `controllers.danger_companion_remote` is set (an http(s) remote without credentials), the companion repo under
  `danger/companion/` on `controllers.danger_companion_branch` (default `main`). Credentials are node-only
  (`VIBEM_GIT_REMOTE_CREDS`): scoped tokens of each project's own machine account (the push token where a repo may be
  changed; revoked when the session ends), a repo's own vault credential, and `controllers.danger_companion_credential`
  (a vault secret) for the companion. They follow the normal run rules: the node pushes the session branch of a repo
  with commits where it allows pushing, nothing is merged by itself (the merge service merges only the internal
  project's own repos). SSH remotes are left out (deploy keys are per project), and so is everything when the internal
  project has no workspace repo (its scratch workspace holds no other repos); the run log lists the repos and what was
  left out. The keys are owner-only like every `controllers.*` key (a plain owner patch or `vibem config set` sets
  them; read-only in Settings). Prompt (task VM-474): the danger session's harness — the global controller's own
  prompt or the built-in one — ends with a **Host admin (danger mode)** block (`packages/master/src/runs/host-admin.ts`):
  which host it acts on; the host rules file to read and follow before touching services, ports, containers or files
  outside its workspace (`controllers.danger_host_rules`, a path on the host or in the workspace; null = the companion's
  `danger/companion/HOST-RULES.md` when the companion repo is configured, else none and it asks the owner how the host
  is run); a copy `<file>.bak-<YYYY-MM-DD>` before changing a file under `/etc`; every system change (what, why, how to
  undo it) appended with the date to `controllers.danger_changelog_path` (default `~/CHANGELOG.md` of the run user);
  the owner's yes in the chat before anything destructive or outward-facing (deleting data, volumes or backups;
  network, SSH or firewall; bootloader, kernel or disks; publishing or sending anything off the machine); `df -h /`
  and the temperature after heavy work; never print secrets. Only the danger session gets the block — not a normal
  global session, not project controllers.
  **Danger mode: node admin** (task VM-462): no separate shell — the global controller's way onto a node is node exec
  (`vibem node exec <node> [--as host] -- <script>`, VM-347: as the node's user, or root on the machine where the
  owner set the node's `runtime.allow_host_exec` — that opt-in stays the owner's in danger mode too — with the owner's
  approval for each root call; audited `node.exec` with the node), plus the first-class ops that already exist: the
  registry CA in Docker's `certs.d` (written by the node at every connect and before registry work, VM-292/451), recreating `vibem-node` on the master's image
  (`vibem node update`, also for a protocol-mismatch node through the update offer, VM-448/466), disk GC and prunes,
  node logs (`vibem node logs`, VM-470). Tests: `packages/master/test/node-exec.test.ts` (danger mode case), the
  cluster IT's node exec scenario.
  **Danger mode: owner checks** (task VM-460): while the mode is on, an open owner check (`owner_task`) can be handed
  to the global controller — **Take this check** on the item (owner; the danger session may take one itself through
  its owner-equivalent grant), `POST /inbox/:id/take`, `vibem inbox take <id>`; refused with 409 when the mode is off,
  400 for other item types, 409 for a closed item. The session gets a message with the item's steps, what the run
  already verified and "How to get this build", the linked task, the asking run and its branches, and how to answer;
  the thread notes "Taken by the global controller (danger mode)…" once it got it (a failure is noted as such). The
  built-in skill `owner-checks` is its procedure: a scratch worktree of the run branch (`/var/tmp/vibem-checks/<KEY>`),
  `pnpm install`/`build` with concurrency 2, the steps as written — host-only IT scripts, throwaway privileged
  `vibem-test-machine-<n>` containers (memory-capped, provisioned through the real bootstrap line), provisioning
  without an agent, a dev deploy with the companion's script only when the steps say so — then Done/Failed with
  evidence (commands, key output lines, what was not checked and why), a bug task for each failure (root cause when it
  can), "needs the owner: …" in the thread for steps only the owner can do (the item stays open), cleanup (worktrees,
  `vibem-test-*` containers and volumes, tokens, probes, test nodes, dev back to main), the change log, and one
  summary per batch in the chat. The master enforces the evidence: a controller's answer to an owner check needs a
  text of at least 40 characters (400 otherwise) — for project controllers too.
- **Refresh**: state is in the DB, so a controller can be restarted with a generated summary (button, or automatic
  past `refresh_after_tokens`). Implemented (task 78): `POST /projects/:id/controller/refresh` · `/controller/refresh`
  (Refresh button in the chat header, `vibem controller refresh [--global]`) writes the session's `run_summary` (tags
  `controller`, `refresh`; no model call): the owner's last messages, the controller's last answers, open inbox items,
  unfinished tasks, open milestones, what the session changed (projects, milestones, tasks it created or updated, from the activity log; task 524), for the global controller the active projects (slug, name), and recent decisions — then ends the session (`run.refreshed`). The next message
  starts a fresh session whose prompt carries that summary ("Last controller run summary") besides project state and
  memory. Automatic: a message to an **idle** session whose context reached the refresh threshold refreshes it first;
  a running session is never cut off mid-turn. Task VM-78: the context is the session's **current** context
  (`run.context_tokens`: the latest model call's prompt — uncached + cache read + cache write — plus its output, from
  the adapters' `context` event; a compaction resets it until the next call; sessions without it fall back to the old
  estimate `usage.input + cache_write + output`). The threshold is the controller's context warning
  (`context_limits.controller.warn`, `global_controller` for the global controller; VM-1679, which replaced
  `controller.refresh_after(_tokens)`): ≤ 1 a share of the session's context window, else tokens (default 400k) capped
  at 80 % of a known window. The
  window (`run.context_window`) is what the provider reports (Claude `modelUsage.<model>.contextWindow` of each result;
  a new session starts with the last one known for its account and model), else a per-provider fallback table in
  `packages/agent-adapters` (`contextWindowOf`: Claude 200k, Codex 272k — Codex reports none); with no window at all
  a share applies to an assumed 200k window. The chat status bar's meter shows `used / window` with a tick at the threshold (yellow
  past it, red from 95 % of the window; without a window the threshold is the limit, marked "(refresh)"), its tooltip
  names model, window and where the threshold comes from; past the threshold a note under the bar says when the
  refresh happens (next message, once idle) and offers **Fresh context now**. Manual chats show the window only.
- **A resume the provider cannot find** (task VM-252): when the message that resumed an idle controller or chat session
  meets a provider that no longer has the conversation (Claude `No conversation found with session ID`, Codex `no
  rollout found for thread id` — the adapters' `error` event with `reason: resume_not_found`) and the session ends
  failed before a turn started, the master ends it as refreshed (`refreshed (the provider lost the session; …)`; a
  controller's refresh summary is written as for Fresh context) and starts a fresh session with the same message and
  attachments — a chat with the same provider/model/effort and a first line saying the previous chat could not be
  resumed. Once: the fresh session starts without a resume, and a failed start ends that run failed (event
  `run.resume_lost {continued_in | error}`). The chat shows a note ("could not be resumed … continued in a new
  session") instead of a failed turn. Taken-over work runs only fail. Root cause seen on 2026-12-01: a node restart
  removes idle sessions' kept dirs, where sessions without a node login keep the CLI conversation (VM-288).
  **Resume block** (task VM-1771): the fresh session does not start blank. Before the replayed message it gets a block
  built by the master from the lost session (no model call): the session's own last summary, its last 10 owner and
  assistant messages (`run.input` events and each turn's answer from the transcript tail; the replayed message is not
  quoted twice), its chat requests still waiting for the owner, and the follow-ups it set that have not fired
  (`follow_up` chat requests and `vibem followup` tasks). The same applies to a sleeping session that wakes elsewhere
  (VM-959). A `No conversation found` only in the failed exit's reason (no adapter event) counts as a lost
  conversation too, and after a master restart (no in-memory resume record) the replayed message is the session's
  `run.input` events since its last `run.idle`. The fresh session's opening `run.input` carries the owner's text as
  sent with `resumed_from: <lost run id>` and `resume_reason`; the chat shows "Resumed after a lost session" above it.
- **Compact** (task VM-79): compacts a controller or chat session **in place** — Claude's `/compact [what to keep]`
  sent as input (`POST /runs/:id/compact`, `/projects/:id/controller/compact`, `/controller/compact`; CLI
  `vibem run compact`, `vibem controller compact`; MCP tools from the same routes, a controller may compact its own
  session). The same session goes on with a shorter context; **Fresh context** instead ends the session and starts
  a new one from a written summary. The chat status bar has a Compact button (popover with an optional "what to
  keep" field) next to Fresh context; `/compact …` typed in the composer does the same. A running session compacts
  after its current turn; an idle one is resumed with it. Codex cannot compact in place (its `exec` JSON mode has no
  such command): the button is disabled with that reason and the API answers 409 `not_supported`.
- **Chat requests** (owner 2026-12-06, task VM-994): a controller (project or global) or chat session asks the owner
  for data or a choice through a small window in its chat instead of plain text — `vibem chat request <kind> <spec>`
  (spec: JSON, `-` or `@file`; MCP `create_chat_request`), `POST /runs/:id/chat-requests`. The request is stored
  (`chat_requests`: kind, spec, state `pending` → `answered` | `cancelled` | `expired`, answer, one-line summary, who
  resolved it, the session the answer went to) and shown inline in the chat at the time it was asked; pending ones stay
  answerable after a reload and on another device (desktop and phone). The owner's answer (`POST
  /chat-requests/:id/answer`) reaches the session as a message through the normal input path — so it wakes a sleeping
  session — as a one-line summary (`[chat request <id> answered] <title> → <answer>`) followed by the answer as JSON;
  it is delivered before the request is marked answered, so an answer the session never got stays answerable. The
  message's `run.input` event names the request (`data.chat_request_id`, `chat_request_kind`; VM-1150), and every chat
  view (controller chat, chats, the Run page) shows such a message — answers, dismissals, fired and expired follow-ups;
  older ones by their `[chat request|follow-up <id> …]` prefix — as a compact answer row: who, what happened, when, the
  title and one line per question, form field or plan item (labelled from the request where the view has it, else by
  id); the text the agent got, JSON included, opens from the row. An answer still queued for a busy session reads the
  same in the Queued block (title, one line per item; the JSON behind "Message for the agent"; no Edit). Text typed in
  the chat's composer when the owner answers a widget (text, questions, form, owner action, plan, diff — never a secret
  or login) goes with the answer as the **owner's note** (`note`; the window says so while text is typed): stored in
  the answer, shown under it in the window and as the last line of the answer row, delivered on the summary line
  (`· owner's note: …`) and in the JSON; the composer is cleared (task VM-1417). A refreshed controller's request is answered into the project's current controller session; an ended (refreshed,
  stopped, failed, lost) controller session's pending requests are listed by `GET /runs/:id/chat-requests` of the
  project's other controller sessions, and the controller page shows them in a box above the current session ("N
  requests from earlier sessions wait"; without a current session above the composer) and counts them on the collapsed
  "Show earlier session (n more · N requests waiting)" row instead of hiding them in that session's transcript
  (VM-1265). The message an answer or dismissal of such a request becomes repeats the request's spec after the answer,
  because the session receiving it never saw it. A chat that ended cancels
  its requests (`the chat ended`); unanswered requests expire after 7 days (`expires_in_s`, at most 30). The owner's
  Dismiss cancels it and tells the session; the session can withdraw its own (`vibem chat cancel <id>`). `vibem chat
  request --wait [--timeout s]` waits and prints the answer (exit 1: cancelled, expired or still open), else the
  answer arrives as the session's next message. Kinds: `text` (title, optional markdown text, placeholder and up to
  10 quick picks; answer `{text}`), `secret`, `questions`, `form`, `owner_action`, `plan` and `diff` (below).
- **Secret widget** (owner 2026-12-06, task VM-995): a session that needs a credential asks with `vibem chat request
  secret '{"name": "WEB1_SSH_KEY", "type": "ssh_private_key", "description": "…", "public_key_hint": "…"}'` (types
  `ssh_private_key`, `token`, `user_password`, `text`; scope `project` (default) or `global`; the global controller
  names the `project` of a project secret) instead of asking for the value in the chat. The window is the SecretField
  (VM-66): the owner edits the name and scope and pastes or uploads the value (multi-line for keys), lets the master
  generate an ed25519 key pair (SSH keys only), or picks an existing vault secret. The master stores the value in the
  vault (project-scoped or global; an existing name is refused, `secret_exists`) after the answer reached the session,
  and the session gets only `{name, scope, type, project?, public_key?}` — the value never enters the transcript, the
  stored request, events, notifications, logs or the session. A generated key pair's private key stays in the vault
  (OpenSSH format) and its public key is in the answer: the answered window shows it with a copy button and where it
  goes. Picking an existing secret writes nothing (one of the project's or a global one). Run tokens reach only their own run's requests, controller tokens their project's.
- **Questions and forms** (owner 2026-12-06, task VM-996): kind `questions` asks up to 10 questions in one window —
  each `{id, question, help?, options? (≤ 12, a value or {value, description}), multi? (checkboxes), recommended?
  (marked and preselected), other? (default on: an "Other: …" free answer), required?}`; a question without options
  takes a free answer. The owner submits once; unanswered optional questions are left out. The session gets
  `{answers: {<id>: {selected: [..], other?}}}` and the summary `strategy: blue-green · db: Other: … · 1 unanswered`.
  Kind `form` has up to 20 typed fields `{id, label, type, help?, required?, placeholder?, default?}`: `text`
  (`multiline?`), `number` (`min?`, `max?`, `integer?`), `select` (`options`, `multi?`), `toggle`, the pickers `node`,
  `project`, `repo` (`project?`, default the session's), `integration` and `secret` (an existing vault secret — the
  name only; a new credential is a `secret` request), and `file` (`accept?`; a file or screenshot, images downscaled
  like composer attachments). The session gets `{values: {<id>: …}}` with pickers as names (ids are accepted and
  become names; an unknown name is refused, 400 `invalid_answer` with every issue) and files as `{name, mime, size,
  attachment}`: the uploads travel with the answer message as its attachments — validated by config `attachments`,
  saved in the session workspace as `attachments/<date>/<time>-<field id>-<file name>` and stored as artifacts of the
  run, like files the owner attaches to a message — and the stored request keeps no file content. Controller and chat
  prompts and the controller skills ask decisions with a questions window (one question per item, VM-927) instead of
  a list of text questions; questions that wait while the owner is away stay inbox cards.
- **Apply as owner** (owner 2026-12-06, task VM-998): instead of handing the owner CLI commands for an owner-only
  change, a controller or chat session proposes the exact call — `vibem chat request owner_action '{"title": "…",
  "method": "PATCH", "path": "/projects/demo/config", "body": {…}, "what": "…", "why": "…", "risk": "low|medium|high",
  "diff": "…"}'` (path relative to `/api/v1`; the prefix is accepted). The proposal must name a real API call
  (method + path); calls about sign-in, API/join/push tokens, secret values, account logins, the danger switches,
  shells and command execution, and chat requests themselves are refused (400 `invalid_spec`) and keep their own
  flows. The window shows the title, the risk, what and why (markdown), the diff preview (a unified diff, or `+`/`-`
  lines) and the exact call with its body. **Apply** makes the call through the API itself with the applying owner's
  own credentials (their session cookie or token, like `vibem-mcp` over HTTP), so it gets exactly the owner's rights
  and the API's guards, confirmations and audit apply; every event it causes carries the request id
  `chat-request.<id>`, and an audit event (`run.chat_request`, actor `owner`) reads `owner via controller proposal
  <id>: applied: PATCH /projects/demo/config → 200`. The request is answered with the result before the session hears
  of it, so a lost delivery can never run the call twice; one apply at a time per request. The session gets
  `{decision: applied|failed, status, result? (JSON, cut to 4000 characters), error? {code, message, reason?}}`; a
  failed call (e.g. 409 `confirmation_required`, a stale version) is reported, not retried. **Reject** needs a reason
  and sends `{decision: rejected, reason}`. Only the owner answers (the answer route is owner-only); the session's
  token can neither apply nor replay it. Unanswered proposals expire like every request (7 days, `expires_in_s`).
  **From a refused call** (task VM-1419): the session need not build the proposal by hand — an owner-only call from
  the CLI in a controller or chat session answers 403 `owner_only` with the exact call (API.md "Owner-only routes"),
  and the CLI posts it as this card (`what` = the command line, `why` from `--why`) and waits for the answer like an
  approval; calls the card may not carry name the owner's page instead. Since task VM-1767 the **master** files that
  card for every offerable owner-only refusal of a live controller or chat session — owner-only routes and owner-only
  config keys or fields of routes it may call alike, from the CLI and from vibem-mcp (a write tool's `why`) — with a
  diff, one card per call, and names it in the 403 (`owner_action_request`); credentials, secret values, tokens,
  logins and danger switches stay excluded.
- **Plans with checkboxes** (owner 2026-12-06, task VM-999): several proposed items in one window — `vibem chat
  request plan '{"title": "…", "items": [{"id": "api", "kind": "task", "title": "…", "details": "…", "fields":
  [{"key": "priority", "value": 1}, {"key": "type", "value": "feature", "options": ["feature", "bug"]},
  {"key": "acceptance", "value": "…", "multiline": true}, {"key": "milestone", "value": "M5", "readonly": true}],
  "checked": true}]}'` (up to 40 items of kind `task`, `lane`, `config`, `memory`, `inbox_answer` or `other`, 12
  fields each; a field is a text, number, boolean or null value, a select with `options`, a multi-line text, or
  read-only). Each item has a checkbox (preselected unless `checked: false`) and an Edit toggle for its title and
  fields; "Apply selected (n)" sends every item approved or not, with the changed values only. The master checks the
  edits against the proposal (same type, an offered option, read-only fields untouched; 400 `invalid_answer` with
  every issue) and the session gets `{approved: [{id, kind, title, fields (final values), edited: [keys]}],
  declined: [ids]}` (summary `2 of 3 approved (1 edited)`). The session applies exactly the approved items with
  their edits and reports each — `vibem chat result <id> <item> applied|failed|skipped [--ref VM-12] [-m why]`
  (`POST /chat-requests/:id/results`, the session that sent it or the owner; merged by item, the newest wins; only
  approved items of an answered plan) — and the window shows each item with its result (created VM-12, failed: why,
  waiting for the session) and the declined ones struck through. Controllers (prompts and the roadmap-planning and
  project-setup skills) propose several tasks or changes this way.
- **Diff previews** (owner 2026-12-06, task VM-1000): a config, prompt, lane or pipeline change shown before it is
  made — `vibem chat request diff '{"title": "…", "target": "config|prompt|lane|pipeline|other", "subject": "gates of
  project demo", "format": "yaml", "before": "…", "after": "…", "what": "…", "risk": "low", "apply": {"method":
  "PATCH", "path": "/projects/demo/config", "body": {…}}}'` (before/after up to 100 000 characters each). The window
  shows the target, the subject, the risk, who makes the change and the diff — unified (the transcript's diff view) or
  side by side (before | after, stacked on phones) — with Apply and Reject (a reason). With `apply` (an owner-only
  change) Apply is an owner action (VM-998): the call is checked like one at request time and made with the owner's
  rights, and the session gets `{decision: applied|failed, status, result?, error?}`. Without it Apply answers
  `{decision: approved}`: the session makes the change with its own rights and reports it with `vibem chat result
  <id> change applied|failed [-m …]` (the results route, item `change`, the newest wins), shown on the window's line.
  Reject sends `{decision: rejected, reason}`. Controllers (prompts, the project-config skill) show changes this way.
- **Progress cards** (owner 2026-12-06, task VM-1001): a controller or chat session that started something long — a
  package sync, a node update, an image build, a manual run — follows it in its chat: `vibem chat progress job|run
  <id> [--title t] [-m what]` (= `vibem chat request progress '{"ref": {"type": "job|run", "id": "…"}, "title"?,
  "what"?}'`). The job or run must be of the session's project (the global controller: any; 400 `invalid_spec`
  otherwise or when it does not exist); the title defaults to `Job <kind>` / `Run <mode>`. Pipeline runs execute as
  jobs (VM-988), so a pipeline run is a `job` card. The card shows the type, the status, the elapsed time (ticking
  while it goes), a job's percent and message, the last 12 log lines (the job log; a run's system log) and the error
  of a failed one, refreshed every 2 s from `GET /chat-requests/:id/progress`; **Stop** cancels the job / stops the
  run (the owner's own jobs/runs API), **Retry** (only after it ended without success) retries it with the owner's
  rights — `POST /chat-requests/:id/retry`: the job again (`POST /jobs/:id/retry`), or a new run with the same mode,
  task and lane (`POST /projects/:id/runs`), replayed through the API with the owner's credentials like an owner
  action — and **Open** goes to the Jobs page or the run page. Nobody answers a card (the answer route: 409
  `not_answerable`): when the job ends (`job.finished`) or the run ends (`run.ended`; also found at master start) the
  master answers it with `{ref, status, ok, error, started_at, ended_at, duration_s, retries}` — stored first, then
  delivered as `[chat request <id> finished] <title> → failed after 2m 5s: <error>` plus the JSON — so the session
  never polls. A Retry reopens the card (pending again, `spec.ref` = the retried job or the new run, `spec.retries`
  + 1) and the next outcome arrives the same way. Dismissing a card stops following it.
- **Follow-ups** (owner 2026-12-06, task VM-1002): a controller or chat session checks back later instead of waiting
  for the owner to return: `vibem chat follow-up --when <condition> "<instruction>" [--title t] [--expires s]`
  (= `vibem chat request follow_up '{"when": {...}, "instruction": "…", "title"?}'`). Conditions (`--when` →
  `spec.when`): `in:45m|2h|1d` and `at:<ISO time>` → `{on: time, at}`; `cron:<5 fields>[@<tz>]` → `{on: cron, cron,
  tz?}`, fires once at the next match (the master stores it as `at`); `pushed:<run>` / `ended:<run>` → `run_pushed`
  (a `run.pushed`, or a `run.agent_push` with result ok, after it was registered) / `run_ended`; `review:` /
  `verified:` / `done:<KEY>` → `task_review|task_verified|task_done` (the task is at that status or past it; review <
  verified < done); `merged:<KEY>` → `task_merged` (after it was registered: the task's own `task.merged` — the
  per-task merge on review, VM-1603/VM-1790 — or a `run.merged` of a run working on the task; or the task is verified
  or done); `answered:<inbox id>`; `job:<id>` → `job_finished`; `deployed[:<pipeline>][@<project>]` (a
  run of that pipeline, else of any pipeline of the project, succeeded after it was registered; VM-991; the project is
  `project` (id or slug, VM-1112: the global controller names any, a project session only its own; stored as
  `project_id`), else the session's, and for the global controller without one its **global** pipelines);
  `ci:<workflow>[@<branch>][#<project>][:<run id>]` → `{on: ci_finished, workflow, branch?, project?, ci_run?}` (task
  VM-1421: the first run of that GitHub Actions workflow — its name or its file name like `nightly.yml` (VM-1710),
  case-insensitive, on that branch when given — that completed after it was registered, also one that was queued or
  running then; `:<run id>` waits for that one run only, also when it completed before; the note carries the conclusion, the run's URL and the failed jobs' names). It needs a repo
  of the project on a provider that reports workflow runs (GitHub), else 400 `invalid_spec` with the reason; the global
  controller must name the project. Only runs trusted under §6.5 qualify, including for pinned follow-ups (VM-2016).
  They become `git.workflow_run` events `{trusted: true, repo_id, repo, workflow, workflow_file?,
  branch, sha, conclusion, url, completed_at, failed_jobs, host_run_id, source webhook|poll}`, once per host run: from the
  `workflow_run` webhook (GitHub hooks subscribe to it) and, while a `ci:` follow-up waits, from polling the Actions API
  every 2.5 min (no webhook needed; the token needs Actions read). What it refers to must
  be of the session's project (the global controller: any), a time at most 30 days ahead (400 `invalid_spec`). The
  master checks the stored state on every event that can make one hold (run/task/inbox/job/pipeline/workflow-run events), at
  start and every 30 s, and a time before the next sweep gets a timer of its own; so a follow-up whose event happened
  while the master was down or the session slept still fires. When the condition holds the master answers the request
  `{fired_at, met: true, note}` — stored first — and delivers `[follow-up <id> fired] <title> → <what happened>`, the
  instruction and how to report back, through the input path: a sleeping session wakes, a refreshed controller's
  current session gets it. A controller that cannot take it now gets it from its queue (§4.3); a chat has no queue, so
  what did not reach an open chat is sent again every 30 s until it does (`delivered_to` set, VM-2226). A condition that can no longer hold (the task cancelled, the run ended without a push, the
  run, item or job gone) fires with `met: false` (`cannot happen`). Nobody answers one (409 `not_answerable`); it
  expires after 7 days by default, or an hour after its time (at most 30 days), and an expired one tells the session
  (`[follow-up <id> expired] …`). The session records what it did with `vibem chat follow-up result <id> "<line>"
  [--failed|--skipped]` (the results route, item `result`, the newest wins), shown on the card. The chat shows a card:
  the condition, the instruction and **Cancel follow-up** while it waits (the session is told), then what fired and
  the result; a collapsed strip above the transcript lists every waiting follow-up of the chat with Cancel — for a
  controller also those of its project's earlier controller sessions, which `GET /runs/:id/chat-requests` of a
  controller session includes (they fire into it; it may read, cancel and report on them). The session sees its own
  without JSON (task VM-1413): `vibem chat follow-up ls [--all]` (`GET /runs/:id/follow-ups`) lists the waiting ones
  with the condition in words (`when VM-1385 is merged`, `at 2026-12-10 03:00 UTC`, `after the next deploy`), title,
  the instruction's first line, created and expiry; `--all` adds every controller session's the caller may see (the
  owner and the global controller: every project's, which the global controller may also withdraw; a project
  controller: its project's). `vibem chat follow-up rm <id> [-m why]` withdraws one through the cancel route; its card
  then reads `cancelled: withdrawn by the session: <why>`.
- **Login cards** (owner 2026-12-06, task VM-1005): a controller or chat session that needs an account signed in posts
  a card instead of telling the owner to open the Accounts page: `vibem chat login device <codex account>` or `vibem
  chat login setup-token <claude account> | --create <name> [--priority n] [--projects a,b]`, both `[--node n] [-m
  why] [--wait]` (= kind `login`, spec `{flow device|setup_token, account?, create?: {name, priority?,
  allowed_projects?}, node?, title?, what?}`). Checked when sent: a device login names a Codex node account (no vault
  secret), a setup-token a Claude subscription account or a free new name, a named node exists (400 `invalid_spec`).
  Account logins stay owner-only (§17.30.1): the card shows **Start sign-in** (with a node picker when the card names
  no node for a device login), which calls `POST /chat-requests/:id/login {node?}` with the owner's rights — the
  device login of task 281 or the setup-token of task 545 on a node. The master stores what the card shows in
  `spec.session {state waiting|failed, node_id, node_name, account_id, url, code (device), login_id (setup-token),
  started_at, expires_at, error, attempts}` (anything a session sends there is dropped). Waiting: the sign-in URL with
  Copy/Open, the device code with Copy, or for a setup-token a password field for the code shown after sign-in,
  submitted with `POST /chat-requests/:id/answer {answer: {code}}`: the code goes to the node, the token straight into
  the vault of the new or existing account; neither is stored in the request, an event or the transcript. A device
  login is answered when the node reports `account.login_done` ok for that account on that node; a failure (or a
  refused setup-token code) marks the session `failed` with the reason and the card offers **Start again** (on the
  same node unless the owner picks another; a waiting setup-token is stopped first), and an expired one shows
  `expired`. Confirmed: the request is answered `{flow, ok: true, account, account_id, node_id, node_name, created?}`
  (`cx signed in on node-a`) and the session gets `[chat request <id> answered] …` through the input path. Dismiss
  stops a waiting setup-token. A master restart fails waiting sign-ins (their reports and the pending setup-token are
  gone); the cards stay and show Start again.
- **Tables and charts** (owner 2026-12-06, task VM-1003): a controller or chat session shows numbers inline instead of
  a text table: `vibem chat table|chart "<title>" --rows <json|csv|-|@file> | --dataset <name> […]` (= kinds `table`
  and `chart`, spec `{title, text?, rows? ≤ 500 | dataset?, columns?: [{key, label?, format? text|number|percent|usd|
  tokens|mb|duration_ms|time}] ≤ 20}`, a table also `sort?: {key, dir}`, a chart `type? line|bar|stacked, x?,
  series? ≤ 12`; exactly one of rows and dataset). Known datasets are read by the master whenever the card is shown —
  no raw rows in the request, always current: `account_usage {range 24h|7d (default)|30d, metric cost (default)|
  tokens}` (per hour or day, one series per account in its colour, stacked bars), `account_limits` (every enabled
  account's provider limit windows, used %), `node_history {node, range 1h|24h (default)|7d|30d, metrics? cpu|memory|
  disk (default)|memory_mb|load1|temperature}` (a line chart of the node page's history) and `run_stats {group_by
  mode (default)|model|node_id|account_id|…, range (default 7d)}` (runs, succeeded, failed, success %, tokens, cost,
  average duration). A project session's `account_usage` and `run_stats` are its own project's (the master sets
  `project`; another one is 403), the global controller's any or all; a node must exist (resolved to its id). Nobody
  answers one: the master stores it `answered` (`{shown: true}`, summary `shown: <dataset>|<n> rows`) at once and
  delivers nothing. `GET /chat-requests/:id/data` returns what the card shows (`ChatData {columns, rows, x, series,
  type, generated_at, note}`); account limits are read back by the owner only (and the global controller), node
  history by every session whose role has `nodes.read` (VM-1942), a project session reads its own tables. The chat renders a table sortable by any column (numbers by
  value, empty values last, the first 50 rows then Show all, scrolling sideways on a phone) or a chart with a
  tooltip of the values under the pointer or finger, a legend for several series, the theme's colours in light and
  dark (accounts in their own), and a Chart/Table switch; a dataset card refreshes every minute.
- **Files for the owner** (owner 2026-12-09, task VM-1414): a controller or chat session hands files over instead of
  pasting them — a ruleset JSON to import, a script, an exported report, a binary: `vibem chat file <path>… [-t
  title] [-m note]` (MCP `send_chat_files` with `{path}` attachments; `POST /runs/:id/chat-files`). The files are
  validated like a message's attachments (config `attachments`), every text file is checked by the secret redactor
  (its patterns and the vault's values): one with a secret is refused with the file named and nothing is posted.
  They are stored as artifacts of the session and shown as one `files` card (a chat request answered at once, like a
  table): per file the name, size and type, **Download**, and a preview — images inline, text and JSON (pretty-printed)
  in a collapsible block of the first lines. The built-in skill `chat-files` (default for controllers and chats) says
  when: more than ~30 lines, a file the owner imports or uploads elsewhere, binaries; never secrets.
- **Slash commands** (owner 2026-11-29, task VM-80): in the controller chats (project and global) and manual chats,
  `/` at the start of the message opens an autocomplete list above the composer (name, argument hint, one-line
  description), filtered as you type (prefix first, then a skill's own part and substrings); ArrowUp/Down move,
  Enter/Tab pick, Esc closes, a click picks. Picking a built-in without arguments runs it; any other pick completes
  `/name `. One registry per view in the web app (`ui/slash.ts`: name, args, description, availability with a reason,
  handled by the view) — the base set calls existing API actions: `/help` (the list), `/status` (state,
  provider/account, model, effort, context used/window, cost, node), `/fresh` (Fresh context, with its dialog),
  `/compact [what to keep]` (Compact, VM-79), `/stop` (controllers: stop the session after a confirmation, no summary;
  chats: End chat), `/model [model]` and `/effort [level]` (controllers: without an argument the current value and the
  choices; with one the project's `models.controller.<provider>` model/effort override (VM-1675) — the global controller's internal
  project for the global one — applying from the next controller session, `default` removes the override; a manual
  chat keeps the model and effort it started with and says so), `/attach` (the file picker). Unavailable commands are
  listed dimmed with the reason. Results and errors show as local system lines at the end of the chat ("only you see
  this"), never as messages to the agent. The session's own commands and skills (Claude `init.slash_commands`, carried
  on the `session` event) are listed too, tagged `agent`; they, and any unknown `/something`, are sent to the agent
  unchanged as normal text.
- **Session lifecycle** (tasks 359, 360): controller and chat runs are interactive — the node keeps the CLI's input
  open across messages (`POST /runs/:id/input` → `run.input`) and lets the session go after
  `sessions.auto_sleep_minutes.<controller|chat>` (default 30, 0 = never; task VM-957; taken-over work runs: 30) without
  input: the run becomes **`idle`** — shown as **sleeping** (not ended, no merge, run tokens revoked, no node
  reservation, no account slot) — and the node keeps its session dir and worktree. **Sleep** (task VM-957) does this on
  demand: `POST /runs/:id/control {action: sleep}` (node protocol 38), `vibem run sleep <id>`, `vibem controller sleep
  [--global]` and the Sleep button of the controller/chat bar (on narrow cards such as phones an item of the bar's "⋯"
  session menu, with Fresh context and End chat, task VM-967); the node lets the session go at once between turns, else right after the current one (reason `put to sleep`). The provider's prompt cache is cold after a
  long sleep, so the first turn after it costs more; auto-sleep is never shorter than 5 min. **Background jobs and wake-ups** (task VM-958): the jobs of a session (Bash/Agent `run_in_background`, Monitor) die with its container, so a session whose jobs still run stays awake past its auto-sleep time — the system log says `staying awake: 1 background job running (pnpm build); it sleeps when they end`; it checks every minute and sleeps once they end, at most 2 h past the auto-sleep time for a job that never reports its end — and Sleep is refused while they run (`cannot sleep yet: …`; one asked for mid-turn waits for them). A wake-up the session scheduled (Claude `ScheduleWakeup`, transcript activity `wake`) survives the sleep: the master checks sleeping controller and chat sessions every 30 s and resumes one whose wake-up is due with a short message (`Scheduled wake-up (<reason>): the session slept …`), through the controller's delivery (held on a usage limit) for a project's current controller, as input otherwise; each wake-up once, a failed resume is logged and not retried. **Waking elsewhere** (task VM-959): a message (or wake-up) for a sleeping session whose node was removed, is unreachable, draining or not connected, or whose account was removed, switched off, is at its limit or had its login on that node refused (a cordoned node still resumes its own sessions) does not resume it there: when a fresh session can start (another node or account; checked first), the sleeping one ends `refreshed (it slept and could not wake on its node: <cause>; the message went to a new session)` — a controller with its refresh summary, which the fresh controller session starts from; a chat's fresh session is told it starts without the context; what it pushed is merged and its node drops the kept worktree — and the message goes to the fresh session (`run.resume_lost` with `continued_in` and `reason`, like a conversation the provider lost). When nothing can take it, it stays asleep and the message is refused with 409 `resume_blocked`. **Expiry**: a session asleep for 14 days (the node's kept-session lifetime, VM-288) ends `expired (asleep since …)`, a controller writing its refresh summary first. The next message resumes it on the same node (`run.start` with the
  provider session id from the transcript, the message as prompt, the transcript continuing after its last seq).
  A node process restart leaves such sessions `idle` instead of `lost` when their provider session id is known.
  Stopping an idle run ends it `stopped`; the master also sends its node `run.stop` (no `keep`), which drops the kept
  worktree and its session shells right away (task 493). **Kept sessions survive a node restart** (task VM-288): an
  idle run's kept session is also on disk (`<data>/terminals/runs/kept/<id>.json`, never secrets); the next node
  process keeps its session dir — worktree and the CLI's conversation in `<provider>-config` — so the next message
  resumes it, and session shells work on it again. Such a state expires 14 days after the run went idle (the master
  may have ended the run while the node was away; the dir is then reaped like other leftovers). A session that was
  mid-turn when the node process ended is kept the same way (VM-2220). Every start and resume creates the session's
  meta dir again; a kept session without its worktree is recreated from the remotes with a warning. Codex sessions take no live input: each message is one `codex exec` process, and when it answered (exit 0) the session goes `idle` with its session dir kept, so the next message resumes it (`exec resume`) instead of ending the controller or chat (task 450). A message for a running session that cannot take it live (a Codex session mid-turn, or any session letting go right now) is queued on the master and resumes the session as soon as it is idle (several queued messages go together); it is dropped if the session ends first. **Turns and held messages** (task VM-172): the master tracks whether an interactive session has a turn running — from a delivered message, a start or resume, and the session's run events (text, tool calls and `compacting` mean busy; `result` ends the turn; idle and end clear it). While it is busy every message is held on the master for every provider (Claude too, so it can still be changed), with an id and the state `queued`; at the turn's end the held messages go into the session together, in order, as one message, separated by a `---` rule line (task VM-1416; Claude: live input; Codex: when the idle session resumes); messages that went in together share a `group` (the first one's id) in their `RunInputRecord` and `run.input.delivered`. A session that is resuming (`starting`) holds them as well. The sender or the owner can edit or remove a queued message (`PATCH`/`DELETE /runs/:id/inputs/:input_id`; removed = `dropped`, `cancelled`); a session that ends first drops them (`session ended`). `run.input` carries `input_id` and `state` (`queued`/`delivered`), and `run.input.delivered` / `run.input.dropped` / `run.input.updated` follow; `GET /runs/:id/inputs` lists the queued messages after the latest delivered/dropped ones (in memory: a master restart forgets the history, and its held messages, like before). The controller chat and chats (task VM-173) show queued messages in a **Queued** block pinned above the composer — dimmed, a `queued` badge and the time sent, the sender when it is not the owner, Edit and Remove — and the composer a `N queued` chip; several queued messages are one group (one box, in order: they go in as one message). On delivery a message moves into the message list at its delivery time (after the agent output it never saw); messages delivered together are one owner bubble with their parts in order (task VM-1416). A message its sender cancelled while queued disappears from the chat; one dropped for another reason (`session ended`) stays at its place marked `not delivered · <reason>`. Without the in-memory records (after a master restart) the `run.input.*` events stand in: the latest edit, the delivery time and group, the cancellation. **Stop and edit** (task VM-1415): while a turn runs the composer shows **Stop** beside Send (`POST /runs/:id/turn/stop`): the node interrupts the agent and keeps the session (`idle`, like a takeover), what it wrote stays, a `Reply stopped` divider (`run.turn_stopped`) marks the place, and a message can be sent right away (held until the session is idle, then it resumes it). The owner's last sent message (also the one that started the session; nothing queued after it) has **Edit**: its text goes back into the composer with an "Editing your last message" line and Cancel; sending calls `POST /runs/:id/inputs/:input_id/rerun`, which stops a running reply and sends the edited text as a new message with a line asking the session to drop its earlier answer (stripped in the chat, which marks the message `edited`); `run.input.superseded` marks the old message `replaced by an edit` and collapses the answer between it and the edited one into one `Earlier answer · superseded by your edit` row that opens on a click. A message still queued is edited in the Queued block as before. Its container is gone after each answer, so a short-lived network-less run-image container on the kept worktree commits what the turn left (workshop: `Workshop chat turn <n>`, else `WIP from chat <id> <n>`; task 523) before post-run git pushes it.
  The CLI keeps the conversation in its config dir: a node login's is persistent; for vault tokens/API keys an
  interactive session gets `CLAUDE_CONFIG_DIR`/`CODEX_HOME` in its kept session dir (`sessions/<id>/<provider>-config`,
  removed with the session), so a resume finds the history (task 404).
  **No wall-clock limit** (owner decision, task VM-87): controller and chat sessions never time out —
  **Handing over before the limit** (task VM-84, part A): a work run's prompt says when it ends (run context: "Time
  limit: N min — this run ends at <UTC time>", computed at dispatch) and that it keeps its tasks' handoffs current —
  after every commit and before every long step (gate, builds, e2e, image builds): done with SHAs, left, how to
  verify, gate status. With less than min(30, ⌊limit / 4⌋) minutes left (derived from the run's limit, VM-1601; the
  owner's live `time_limit` counts) `task next` / `task start` of a task the run has not claimed answer 409
  `too_late_in_run {minutes_left, threshold}`, so it finishes and hands over instead. The richer automatic handoff
  is task VM-170 (above, §16 rules).
  **The limit is fixed at start** (task VM-171, part D): dispatch stamps `stamps.max_run_minutes` (the mode's
  `max_run_minutes` then; null for controller/chat); the effective limit is the owner's live `control.max_run_minutes`,
  else that snapshot (else today's config for older runs) — for the run view, the 409 above and the node's timer alike.
  The run's system log gets `limit 120 min (config at start) · ends 17:33 UTC` when the session starts, and a later
  change of `modes.<mode>.max_run_minutes` (global, or the run's project) adds `Config changed after this run started:
  modes.dev.max_run_minutes 120 → 240 min — applies to the next runs; this run ends at 17:33 UTC` to each live run of
  that mode. The run header shows `used / limit min · ends <time> · config at start` (`; config now N min — next runs`
  when it differs, `set by the owner` after a live change). Extending a running run stays the owner's `time_limit`
  control (+30 min).
  **Time-left warning** (task VM-169, part B): `run.start` carries `warn_before_minutes` (min(15, ⌊limit /
  4⌋), derived from the mode's `max_run_minutes` since VM-1601; none for controller/chat or 0). The node arms it with the
  time-limit timer (an owner `time_limit` change re-arms both; a limit already closer warns at once; once per run) and
  writes `[VibeMachine] N minutes left in this run: update the handoffs of your tasks now, start no long steps, finish or
  hand over.` into a session with live input (Claude: a plain user message, which also starts the next turn of a session
  waiting for a wake-up). The transcript records it as an `owner` event, action `time_left`, by `system`; a session
  without live input (Codex exec) cannot take it — the event says so and its prompt has the deadline.
  `modes.*.max_run_minutes` applies to work runs only (dev/test/merge and taken-over runs); `run.start` of a controller
  or chat carries `max_run_minutes: null`, also on resume, and the node arms no timer. A session ends only on Fresh
  context (manual, or the automatic refresh at `controller.refresh_after_tokens`), the owner's Stop (or an explicit
  `time_limit` control), or an unrecoverable error. A controller session that ends any way other than a refresh gets
  the same generated `run_summary` a refresh writes (tags `controller`, `ended`, `generated`; its own `vibem summary`
  wins), so the next session starts with its context. The controller chat (project and global) keeps the
  conversation readable across sessions (task VM-96): "Show earlier session" loads the project's previous ended
  controller sessions above the current one (one per click, read-only), each closed by a divider saying why it ended
  (Fresh context, Stopped, Error/Lost/Usage limit with the reason) and linking its `run_summary`.
- **Runs group**: read-only transcripts under each project (live stream for running ones).
- **Manual chats**: free sessions in the project (claude or codex), on a `vibem/chat-<id>` branch if a run is active.
  Implemented (task 80): `POST /projects/:id/chats` opens an interactive `chat` session with its first message;
  provider/model/effort/node are optional (the dev provider and the `models.chat.<provider>` cell, VM-1675; a named
  provider takes its own cell of the chat row). Every chat works on its own `vibem/chat-<run id>` branch (not only while a run is active — decision in
  DECISIONS.md) and is merged into `merge_to` like a run when it ends (also when an idle chat is stopped: the branch it
  pushed when it went idle). Nothing an interactive session (chat, controller) leaves uncommitted is lost (task 501):
  when it goes idle, and when it is stopped (not killed, not taken over), the node first commits the leftovers of every
  writable repo inside its container as `WIP from chat <id> <n>` (hooks off, like terminals); post-run git pushes them
  with the session's own commits. Messages `POST /runs/:id/input`, end `POST /runs/:id/stop`, list
  `GET /runs?project_id=…&mode=chat`. UI: Project › Chats (list + New chat dialog + the chat); CLI `vibem chat new`.
  Harness (VM-813): the `chat` prompt (project, else global; the built-in `# Chat with the owner` is seeded and used
  when none is stored): do what the owner asks on the chat branch, commit, file tasks for work that outgrows the chat,
  record decisions as memory, wait with `vibem … wait` — never the task loop of work runs.
- Chat UI renders normalised transcripts: messages, tool calls (collapsible), diffs, todo lists, images, usage.
- **Context compaction and Fresh context are visible** (task VM-77). Normalised events `{kind: 'compacting'}` (the CLI
  started summarising the context) and `{kind: 'compaction', trigger: 'auto'|'manual', preTokens?}` (done). Claude:
  `system` `status: "compacting"` and `compact_boundary` with `compact_metadata {trigger, pre_tokens}` (auto near the
  window's end, manual on `/compact`, which works over stream-json input); Codex `exec --json` emits no compaction
  event, so Codex sessions show none. The transcript (run page, chats, controllers) shows a centred divider "Context
  compacted (auto) · 149k → ~12k" (after = the next turn's prompt size) with its time; while it runs — the
  `compacting` event, or an owner `/compact` with nothing after it yet — a pending divider "Compacting context…" with
  a spinner and elapsed time, and the same live step in the chat status bar; a turn that ends with an error before
  the boundary turns it into "Compaction failed". The status bar's context meter then counts from the last compaction
  and says `compacted ×N`; the master resets the session's current context at a compaction (VM-78). Fresh context
  shows "Writing summary…" (bar and list, elapsed time) while the call runs, then the ended session stays in view
  above the composer with its "Fresh context" divider and summary link; the next message starts the new session in
  the same view.
- **Attachments** (owner 2026-11-29, task 537): every message composer — project and global controller, manual chats,
  steer, takeover (and so Discuss from the Inbox, which opens the controller chat) — takes images and files: paste
  (Ctrl+V of a screenshot or copied files), drag & drop onto the composer, the file picker (paperclip) and the
  photo picker (`accept="image/*"`: camera or gallery on a phone). They show as thumbnails/chips with a remove button
  until sent; a message may be attachments only. An image's **Annotate** button (task VM-1004) opens an editor with
  Rectangle, Arrow, Text and Blur (Undo, Clear): the canvas shows exactly what is sent, and Save renders a new PNG
  (`<name>-annotated.png`, note `annotated`) that replaces the attachment — marks are burned in, and Blur pixelates the
  region's own pixels (blocks of ~1/80 of the long side) before the other marks are drawn, so nothing under it
  survives in the sent image or the stored artifact; the original stays in the browser. The browser downscales images of `attachments.image_types` to
  `image_max_px` on the long side and re-encodes them until they fit `image_max_mb` (a GIF within the limits is sent as
  it is). The message routes (`POST /runs/:id/input`, `/runs/:id/steer`, `/projects/:id/controller`, `/controller`,
  `/projects/:id/chats`) take `attachments: [{name, mime?, data (base64)}]` (≤ 20, body limit ~34 MB). The master
  validates them against config `attachments` (count, per-image/per-file/total MB → 400/413, `file_types` → 415),
  detects images by their bytes (png/jpeg/gif/webp; anything else, e.g. SVG, is a file), **redacts secrets from text
  files** with the `Redactor` rules (exact vault values + token patterns) — a file is text by its content (valid UTF-8,
  no NUL in the first 8 KB) whatever type the client claims, and text claimed as a non-text type is stored as
  `text/plain` (task 556) — names each
  `attachments/<YYYY-MM-DD>/<HHMMSS>-<name>` (UTC; safe characters, unique in the message), stores it as an artifact of
  the run (kind `attachment`, 30 days) and appends a note to the message text naming the paths (so a message is never
  empty for the agent). Node protocol 22 carries them as `attachments: [{path, mime, kind, data, artifact_id}]` on
  `run.start` (opening and resuming messages), `run.input` and `run.steer`; the master sends attachments to nodes of
  protocol ≥ 22 only (409 `node_outdated` otherwise). The node saves each into the session workspace at its path —
  `/attachments/` is in the workspace repo's `.git/info/exclude`, so it is committed only when the agent adds a file
  on purpose (`git add -f`) — with symlink-safe writes (directories checked with `lstat`/`realpath` inside the
  workspace, files created `O_EXCL|O_NOFOLLOW`; an identical file already there counts as saved, a failure is noted in
  the message). Images also go to the CLI as image input: Claude as base64 `image` content blocks after the text block
  of the stream-json `user` message (prompt, interactive message, steer), Codex as `--image <saved path>` on `codex
  exec` / `exec resume` (Codex takes messages only between turns: a message for a session mid-turn is queued with its
  stored attachments and resumes the session once idle). `run.input` / `run.steer` events and the node's steer owner
  event carry `attachments: AttachmentRef[] {artifact_id, name, mime, size, kind, path, redacted?}` (never bytes); the
  chat shows the owner's images inline up to 320 px from the artifact (click opens it full size, like tool images) and
  files as chips that open the artifact. The New chat and New workshop dialogs take attachments with the first
  message, the Workbench quick-ask (terminal commands → Dockerfile request to the controller) with its message; the
  CLI has `--attach <file>` on its message commands and the stdio `vibem-mcp` message tools take local `{path}` files
  (task 551, API.md *Message attachments*). The Run page transcript (Transcript and Live tabs) shows the owner's messages (`run.input`) with
  their attachments too, e.g. after a takeover (task 552).

## 11. Inbox, activity, notifications
Notification channels send through the `notify` facet of their integration adapter (§17.44.3, tasks VM-838/839;
`webpush`, `ntfy`, `telegram`, `discord`, `slack`, `matrix`, VM-840; `smtp`, `webhook`, VM-841); the settings below stay their source of truth and
routing stays in Settings.
- **Inbox** menu with badge (open items count, urgent highlighted); filters by project/type/urgency; mobile-first
  cards: title, project, context (collapsible), option buttons, text answer, "discuss", links to tasks/runs.
  "Discuss" (task 79) hands the item to the project controller (global items: the global controller) as a chat message
  and opens that chat; the controller explains and answers the item only when the owner tells it to.
- **Needs me** (task VM-1752): one screen for every open owner action of every project, first in the navigation and
  the first phone tab, with a count badge — the inbox items that wait for the owner (questions, decisions, approvals,
  assumptions, owner checks, proposals, blocked, health, limits, nodes; not notices, digests, updates, stale or muted
  items) and the pending chat requests the owner answers (text, secret, questions, form, owner action, plan, diff,
  login). Most blocking first (the asker's `blocking`, or a live dev/test/merge run waiting on it), then urgent, then
  newest. Each card names what it blocks (its open tasks, the live run or the chat session, the node, else the
  project's work for blocking and health items), the recommended answer (the asker's, else the default) and its answer
  controls in place (an inbox card's options and ReasonDialog; a chat request's own window); filters by project and
  kind. **Accept all recommended** answers the shown items `accept_recommended` takes in bulk (questions, decisions,
  assumptions with a recommended or default answer that is not a no) after one confirmation — never approvals, owner
  checks or chat requests. The Inbox and the chats stay; every card opens its item there. API `GET /needs-me`.
- **Activity** menu: tasks done, milestones, failed tests, run results, limits, node up/down, prompt edits, config
  changes (audit).
- **Push**: Web Push (VAPID, PWA) built-in; Telegram bot optional (send + answer options via inline buttons).
  Per-type routing, quiet hours with morning digest, urgent bypass.
  *Web Push (task 86):* VAPID keys generated by the master into the vault; the owner enables each device in Settings ›
  Notifications (secure context; on iOS from the installed app); routing per event kind (`notifications.routes`:
  inbox blocking/urgent, approval, question; run failed; milestone done; account login invalid; node offline; system
  health, task VM-145); every
  push deep-links (inbox item, run, milestone list, accounts, node) and one tag per item replaces older pushes.
  *Quiet hours and digest (task 87):* during `schedule.quiet_hours` (owner timezone) routed notifications are held
  (table `push_held`) — except urgent ones (urgent inbox and health items, invalid account logins, offline nodes) while
  `notifications.urgent_bypass_quiet` is on. A one-minute tick sends the held ones as **one** push ("While you were
  away: N notifications", first four titles, link to the inbox) once the quiet hours are over and the
  `notifications.digest` time of the day has come; with no digest time, or a digest time inside the quiet hours, it
  goes when they end. With the morning digest item (task VM-200, §4.5) that push is the item's announcement: it links
  to `/inbox?item=<id>` instead of the inbox list and goes to every channel that `notifications.routes.digest` (default
  `[webpush]`) or a held kind's route names; with nothing held the item is announced by its own title (route `digest`).
  The tick creates the item first, so the same held notifications never go out twice.
  *Where a channel's settings live (VM-1693, Settings v2):* each built-in channel sends through its notify integration —
  the enabled row of that provider named like the channel (`telegram`, `ntfy`, …), else the one migrated from the
  retired `notifications.<channel>` settings (data migration `VM-1693-notify-channels` moved them onto the rows once;
  a value still found under the old key is dropped with an owner notice that never echoes it). Its server is the
  row's `url`, its credential the row's `auth` (vault secrets), its destination the row's `settings`; Settings ›
  Notifications keeps the notification table (routing and approvals per channel, VM-1734). Editing a row's
  url, settings or credential is owner-only (integrations API), so a controller still cannot redirect a channel.
  *Telegram (task 88):* the owner's own bot (integration `telegram`: auth `token` = the bot token, settings `chat_id`,
  `controller_chat`), links via `notifications.ui_url`, channel
  `telegram` in the rows of the notification table, routed per kind like web push, same quiet hours/digest). Inbox items arrive
  with one inline button per option and an "Open in VibeMachine" link (`notifications.ui_url`); the master long-polls `getUpdates`
  (no inbound webhook needed on a LAN): a button press answers the item with that option, a text reply to the item's
  message answers it with the text — both as the owner, only from the configured chat.
  *Chat with the global controller (task VM-842, decision of 2026-12-07):* with the integration's `controller_chat`
  (default off) a message from the configured chat that answers no item goes to the global controller (as the owner,
  message meta `via: telegram`; the bot shows "typing"); the text of its turn comes back as one message (cut at 4000
  characters) when the turn ends. Approvals the global controller creates (confirmations of destructive calls, gated
  approvals) are answered in VibeMachine only while the chat is on — no buttons, a pressed or forged button and a reply
  are refused — and while a turn started from Telegram runs (until its result, at most 30 minutes) the global
  controller cannot answer any approval itself, even with the `allow_approvals` preset on. So a stolen Telegram
  session can talk to the controller but never grant what it asks for. Messages and button presses from other chats
  are ignored and recorded as activity `telegram.ignored {kind: message|button, chat_id}`.
  *Approvals from notifications (decision 66, task 488; one flag per column since VM-1734):*
  `notifications.approvals.{webpush,ntfy,telegram,slack}` (default **on**; an added notify integration follows its
  provider's flag, e.g. a second ntfy server `ntfy`'s): approval items get their option buttons in every allowed
  channel — Telegram inline buttons (a text reply never answers an
  approval), ntfy `http` actions, and web push notification actions (at most two; the service worker POSTs the signed
  answer link and shows the result). The switch is checked again when a button is pressed, so turning a channel off
  disables buttons already sent. Settings › Notifications shows the flags as the "Approve from here" row of the
  notification table and a warning while any channel may approve (a hijacked Telegram account or a readable ntfy topic could
  approve deploys). All of `notifications.*` is owner-only config (security keys, task 306) and so are the channel integrations' url,
  settings and credentials: a controller that could redirect a channel could approve its own gated actions.
  *ntfy (task 289, decision 48):* integration `ntfy` (url = the server, default https://ntfy.sh; setting `topic`; auth `token`), channel
  `ntfy`; JSON publish with title, priority (urgent 5 … low 2), tags, click URL (`notifications.ui_url`) and, for
  answerable inbox items, up to three `http` actions that POST to `/api/v1/notifications/answer/<token>` — a public
  endpoint whose token names item + option + channel (`n` ntfy, `w` web push), expires after 7 days and is HMAC-signed
  with a key the master generates into the vault (`VIBEM_ANSWER_KEY`); it answers once as the owner (the item is no
  longer open afterwards); approvals only while that channel may answer them (above). Pick a long random topic (public topics are readable by name). Compose
  profile `ntfy` runs a self-hosted server (64 MB) for LAN/VPN-only push.
  *Discord (task VM-839):* integration `discord` (auth `token`, setting `channel_id`), channel `discord`: the token is the vault
  secret holding a channel webhook URL (or a bot token, then `channel_id` is the channel the bot posts to). One
  message with an embed (title, body, emphasised notes, a colour per urgency, the item's link in `notifications.ui_url`
  as the embed URL), no mentions. Discord has no answer buttons (its link buttons only open a URL; our answer links
  are POST-only, and interactive buttons need a public interactions endpoint): inbox items list their options and
  are answered in VibeMachine, so `discord` has no approvals override. Routed like the others (routes, quiet hours,
  digest); `POST /notifications/discord/test` posts a test message. Not part of the master-down watchdog yet.
  *Slack (task VM-840):* integration `slack` (auth `token`, extra secret `app_token`, setting `channel_id`), channel `slack`: the token
  is the vault secret holding an incoming webhook URL — or a bot token (`xoxb-…`, scope `chat:write`), then `channel_id`
  (C…) is the channel it posts to. One Block Kit message (bold title linking to the item, body, notes, link unfurling
  off, text escaped so no `<!channel>` or link markup gets through). Answer buttons need the `app_token`, an
  app-level token (`xapp-…`, scope `connections:write`) of the same Slack app with Socket Mode and Interactivity on: the
  master keeps a Socket Mode WebSocket open (`apps.connections.open`) and presses arrive over it, so no public
  interactions endpoint is needed (like Telegram's long poll). A press is acknowledged, answers the item as the owner
  (activity `(via slack)`; approvals only while `notifications.approvals.slack` allows it, checked again on the press)
  and replaces the message through the payload's `response_url` (Slack's hooks host only) without its buttons, with
  who answered what; already answered items, unknown items and presses from another channel than `channel_id` get an
  ephemeral reason. Without the app token items list their options and are answered in VibeMachine.
  `POST /notifications/slack/test` posts a test message.
  *Matrix (task VM-840):* integration `matrix` (url = the homeserver, auth `token`, setting `room`), channel `matrix`: one `m.notice`
  per notification (plain body and `org.matrix.custom.html`, escaped) into the room (`!id:server` or `#alias:server`,
  resolved through the room directory) that the account behind the access token has joined. Matrix has no buttons:
  items list their options and link to the item. `POST /notifications/matrix/test` posts a test message. Slack and
  Matrix are not part of the master-down watchdog yet.
  *Email (task VM-841):* integration `smtp` (url = the server, auth `basic` = username + password, settings `from`, `to`, `security`,
  `allow_self_signed`), channel `smtp` (label Email): the url is `smtp://host[:port]` (STARTTLS, 587) or `smtps://host[:port]` (implicit
  TLS, 465), `security` overrides (`none` only for a local relay: the UI warns), login with the password from the
  vault, sender and up to 20 recipients. One multipart message (text and HTML, linked title, body, notes, options,
  `Auto-Submitted: auto-generated`) per notification; the morning digest is one message with every held notification.
  The master speaks SMTP itself (`integrations/smtp-client.ts`; the usual library is MIT-0, outside the licence
  policy). `POST /notifications/smtp/test` sends a test message.
  *Webhook (task VM-841):* integration `webhook` (url = the receiver, auth `token` = the signing secret), channel `webhook`: every routed notification is a
  `POST` of JSON `{event: notification|ping, delivery, sent_at, key, title, body, urgency, url?, notes, options [{id,
  label}], project_id?}` with `X-VibeMachine-Event`, `-Delivery`, `-Timestamp` (unix seconds) and
  `X-VibeMachine-Signature: sha256=<hex HMAC-SHA256(secret, "<timestamp>.<raw body>")>`; receivers verify in constant
  time and refuse stale timestamps. Network errors, timeouts, 408, 429 and 5xx are retried (3 attempts after 1 s and
  4 s, or `Retry-After` up to 30 s) with the same delivery id; redirects are not followed. `POST
  /notifications/webhook/test` posts a test notification. Email and webhook have no answer buttons.

## 12. Security
- Owner login: password (argon2id) → session cookie (HttpOnly, SameSite=Lax; only its hash is stored). The password
  is set on first run (`POST /auth/setup {password, setup_code}`, allowed only while none exists). The **one-time
  setup code** (16 base32 characters, printed as a plain `Setup code: …` line to stderr and as a warning in the master log on every start while no password exists, or
  fixed with `VIBEM_SETUP_CODE`) is required, so a LAN device or run container cannot claim a fresh master first
  (wrong code → 403, guesses rate limited like logins; task 239). **Setup wizard, onboarding v2** (VM-1750, the approved proposal of VM-1749:
  install to the first run in about 5 minutes): five screens, every one after the first skippable with a default —
  1 "Code and password" (the setup code and the owner password on one screen with the **first-run defaults**, VM-1658:
  the browser's time zone → `schedule.timezone`, the address the wizard was opened at → `notifications.ui_url`, and a
  one-line scheduler note with an on/off switch → `cluster.scheduler`, which starts at the master's value that
  `VIBEM_SCHEDULER` seeds and is sent only when changed; one `POST /auth/setup` signs the owner in), 2 "AI account"
  (the Accounts page's add dialog with its login flows and key paste; only a confirmed login counts, VM-1855), 3 "First
  project" (from a description — a new project carrying it as its description —, new and empty, or an existing
  repository URL as its code repo with a pasted http(s) credential; ssh remotes use the deploy key), 4 "First task"
  (one line, prefilled with the template's sample task, or "Plan <name> and build its first step" with the description
  for a described project, filed `ready`), 5 "Ready check": AI account signed in, a ready node with its container
  runtime, git working (the last self-test's `git.*` results; **Check again** runs it), tools (never blocking: the
  recommended list installs in the background, anything else on first use), the project, the task, and whether a start
  would be placed now (the start's dry run, `POST /projects/:id/runs/preview` with the task: its refusal is shown as
  is) — each missing item with a fix (add or finish an account, Open Nodes, Open Diagnostics, Check again, back to the
  project or task screen) and **Start the first run** (`POST /projects/:id/runs {task}`: at once, not on the next
  scheduler pass), which ends the wizard on the run page; **Finish later** ends it on the dashboard. Skipping the
  project skips the task. The wizard asks no tool list and no git provider: setup keeps the master's recommended
  preinstall list and the provider the installer set (`VIBEM_GIT_PROVIDER`, the built-in server by default); Settings ›
  Tools and Integrations change them later, notifications are offered after the first run. The setup API still takes
  `tools` and `git` (task VM-44: built-in, a Gitea checked with `POST /auth/setup/git-test`, or `none`) for scripted
  setups. The setup-code command is one per install kind everywhere: `docker logs vibem-master-1 2>&1 | grep
  'Setup code:'` (Compose) and `journalctl -u vibemachine-master | grep 'Setup code:'` (native, whose installer prints the
  machine's address and the code itself). A reload keeps the code and the defaults (never the password) before setup,
  and the screen, project and task after it (session storage) until the wizard is finished or skipped. The dashboard
  then shows a checklist (owner only, VM-1657) that mirrors the five screens — code and password (done) → AI account →
  first project → first task → ready check and first run — with a progress line ("4 of 5 done"), a fix per open step
  and, once there is a ready task and nothing runs, the same ready check with **Start the first run**; it hides once
  the first run reached review (a succeeded work run or a task in review) and for good once the install's first run
  succeeded. That run is recorded once on the owner row
  (`first_run_id`, `first_run_at`; local, never sent anywhere; the migration records it from the runs table on
  installs that had one), `GET /auth/me` gives the owner `first_run {setup_at, run_id, run_at, seconds}` and
  Settings › About shows "First run: 42 min after setup". **Login is always required** (owner
  decision 40, task 225): sessions use a **48 h sliding expiry** — every request within 48 h of the last activity
  extends it and the cookie is re-issued with a Max-Age matching the new server-side expiry, so daily use never asks
  for the password; 48 h without activity → login — with an **absolute maximum of 30 days** after the login (the
  sliding expiry never passes `created_at + 30 d`). The login form offers "remember this device" = this same 48 h
  sliding session. The CLI (`vibem login`) exchanges the session for an owner API token and is not affected.
  **Local recovery** (task 264): whoever can exec into the master container may run `vibem-master reset-password`
  (new password on stdin; signs out all browser sessions unless `--keep-sessions`) or `vibem-master token create
  [--name] [--scope]` (prints a token once). Both open the database next to the running master without migrating
  (a schema that does not match the binary is refused) and are recorded in the activity log as actor `admin:local`
  (`auth.password_reset`, `token.created`). An operator can use this to install a
  `vibem` wrapper for the host terminal (`docker exec` into the master container with a saved owner token; task 265).
  **Password change and sessions in the UI** (task 370, Settings › Security): `POST /auth/password {current_password,
  new_password}` (owner; the current password is checked under the login rate limit — 401 wrong, 429 locked out; the
  new one must differ) signs out every other session and is audited as `auth.password_changed`; `GET /auth/sessions`
  lists the owner's browser sessions (id, IP, user agent, created/last seen/expiry, `current`), `DELETE
  /auth/sessions/:id` and `POST /auth/sessions/sign-out-others` sign them out (`auth.session_revoked`,
  `auth.sessions_revoked`). API tokens are listed and revoked under API tokens, not here.
- **Trusted addresses** (optional, off by default): an automatic owner session without password exists only for
  explicitly listed **individual addresses** in `VIBEM_TRUSTED_CIDRS` (plain addresses, `/32` or `/128`; a subnet is
  rejected at startup with a clear error), e.g. the owner's own workstation over VPN. A trusted client is the owner on
  every request without a cookie (`/auth/me` → `via: trusted`); an explicit session cookie takes precedence.
  `X-Forwarded-For` is honoured only from `VIBEM_TRUSTED_PROXIES` (comma-separated CIDRs or addresses, subnets
  allowed, empty by default). Login rate limiting (5 failures per client IP per 15 min → 429; the IP is the one
  resolved through trusted proxies).
- Browser protections for cookie/trusted callers (requests without a bearer token): **DNS rebinding** — trusted-network
  access only when the `Host` is an IP literal, `localhost` or a name in `VIBEM_PUBLIC_HOSTS` (other hosts must log
  in); **CSRF / cross-site WebSocket hijacking** — a request with an `Origin` header that is neither the master's own
  origin (scheme, host and port of the request, through trusted proxies) nor in `VIBEM_ALLOWED_ORIGINS` → 403.
- API tokens (hashed, `Authorization: Bearer vbm_…`): `owner`, `controller:<project>|global`, `run:<id>` (expires
  at run end, project-scoped), `node:<id>`, `join` (node join). Every endpoint declares allowed scopes; the route
  guard enforces them and confines project/run tokens to their project (403 for other projects). A bearer token takes
  precedence over the session cookie and trusted networks.
- Secrets vault: AES-256-GCM with a master key from env/docker secret; secrets scoped to projects; injected only
  into runs that are allowed; redacted from transcripts, logs and events (exact-value + pattern redaction). Text
  written through the API (tasks, memory, inbox, summaries — every JSON body except `/secrets` and `/auth/*`) has
  registered vault values of ≥ 8 characters replaced by `[REDACTED]` before it is stored (exact values only, no
  patterns; task 246). Per-run secrets (the run's API token, its read-proxy and scoped provider tokens; a script's or
  workspace terminal's tokens) are registered with the redactor while they live and leave it 1 h after they are
  revoked at the run's end (task VM-688: late lines are still redacted; the redactor no longer grows by a few values
  per run). Vault values and provider credentials stay registered.
  *Inline secrets (task VM-43/VM-65):* every field that takes a secret accepts the value directly; the master stores it
  as an auto-named vault secret scoped to what uses it (`created_for`), keeps only the reference, rotates it on a new
  value and offers to delete it once unused (API.md "Inline secrets"). The secrets list shows `used_by` for each.
  *Renames (task VM-105):* a secret is renamed with all its `used_by` references in one transaction (value
  re-encrypted under the new name), or refused with the users that cannot follow; the old name resolves through the
  newest `secret.renamed` event. API tokens rename their display name only.
  Master key: `VIBEM_MASTER_KEY` (32 bytes, hex or base64), else `VIBEM_MASTER_KEY_FILE` (docker secret), else
  `<data dir>/master.key` (generated with mode 0600 on first start — back it up with the database). Secret names are
  env var names (`[A-Za-z_][A-Za-z0-9_]{0,127}`); the name is bound into the ciphertext (AAD). With a wrong key the
  master still starts, logs the unreadable secret names and never returns garbage (reveal → 500).
- Moving the vault (task VM-1481): the owner exports every vault secret (values, project scopes by id and slug) into
  one file encrypted with a key scrypt derives from a passphrase (AES-256-GCM, the readable header as additional
  data) and imports it on another master (`POST /secrets/export|import`, `vibem secret export|import`, Settings ›
  Secrets). Owner only: never opened to controllers by `allow_all`, danger mode or an owner-action proposal (owner-only capabilities, VM-1928); runs and
  controllers get 403. Both are audited (`secret.exported`, `secret.imported`: names only). The file is not an
  artifact and is never shown in a chat; the master keeps neither the passphrase nor the file.
- Runs: non-root user in container, no host network, resource limits, no docker socket (only a filtered socket proxy
  when `docker_in_run.enabled`, label-scoped to the run), devices only if exposed + requested.
  *Docker-in-run (tasks 97/181):* the node serves each such run a unix socket of its own (session dir, or
  `<data dir>/sock/<run>.sock` when that path is past the 107-byte socket limit — task VM-109; mounted as
  `/var/run/docker.sock`, `DOCKER_HOST` set; Docker CLI/compose come from tools or Nix, not the image). Allowed: ping,
  version, info, events and listings scoped to the run's label, container lifecycle/logs/exec/archive on the run's
  own containers, image pull/inspect/tag, legacy `POST /build` (labelled, no host network, memory capped; BuildKit
  sessions are refused — `DOCKER_BUILDKIT=0` is set), bridge networks and local volumes. Creates get the label
  contract injected (`vibem.kind=test_stack`, `vibem.created_by=agent`, run, project, node; a different `vibem.*`
  value is refused) and are refused when they reach past the container: privileged, capabilities, devices, host or
  foreign namespaces/networks, host bind mounts, `VolumesFrom`, volume/network driver options, sysctls, security opts
  other than `no-new-privileges`. Siblings default to the run's network (internal under restricted egress; networks the
  run creates are forced internal then), the run container joins every network the run creates (services by name)
  and leaves it when the run removes it (VM-109), streamed answers (wait, logs, events) send their headers at once
  (`docker run -d` of CLI 29+ waits for the headers of `POST /containers/{id}/wait` before it starts the container),
  published ports bind to `127.0.0.1` only, and all siblings together get at most `docker_in_run.mem_limit_mb`
  (unspecified memory = what is left). "The run's own" means labelled with its run **and** `vibem.kind=test_stack`:
  the run container itself (and its browsers/terminals) is foreign to the proxy — no exec (as root), inspect, stop —
  and does not count against the budget (tasks 506/507). Foreign objects answer "not found". Everything the run created is removed when
  its container exits (every endpoint still attached to the run's networks is disconnected first). Image pulls are done by the node's daemon (not subject to the run's egress allowlist).
  Images (VM-884): builds are labelled with the run; the run may remove its own images (by id or tag) and the tags it
  created (`POST /images/{name}/tag`, recorded by the proxy) — on an image it did not build only as an untag (no
  force, no prune) while another tag still names the image (else 409); every other image answers 403 (shared by the
  node). A tag that already names an image the run neither built nor tagged is not moved (403). The one `vibem.*`
  label a run sets itself is `vibem.keep=true|false`. At run end the proxy untags the tags it created on other images
  and removes the run's images except those labelled `vibem.keep=true`; the master removes those (and any a crashed
  node left) through `docker.action` once the run ended `runtime.run_image_ttl_hours` (node setting, default 72)
  ago and no container uses them (audited `docker.action`, `reason: run_image_ttl`).
  The proxy stays strict about privileged containers: the only privileged container a run can obtain is a node-managed
  test machine (§17.43, owner opt-in per node and project), which the node creates and the run reaches through the API.
- The master container may be privileged / have the docker socket (it is also a node); this is documented as the
  trust boundary.

- **Permissions** (owner 2026-12-06, task VM-864; foundation VM-897): what each run type and controller may do is a
  setting. Roles: `dev`, `test`, `parallel_test`, `merge`, `chat`, `workshop_chat`, `project_controller`,
  `global_controller`. Research and design tasks run as dev runs (VM-1839/1840) and use the `dev` role, like runs
  recorded in those modes before (their permission stamps read as `dev`); the `research` and `design` roles went
  (VM-1890): a stored `permissions.research|design` or `permissions_until.research|design` is dropped by the config
  migration with a notice naming `permissions.dev`. Capabilities `group.action` (tasks, memory, inbox, controller, runs,
  activity, lanes, milestones, artifacts, git, repos, nodes, config, accounts, integrations,
  automations, schedules, skills, tools, secrets, tokens, safety, projects, system) are listed
  with a label, a danger flag and a shipped value per role in `packages/shared/src/permissions-catalog.ts`; the
  shipped values are today's rights (VM-803 §2.2), and each right that VM-878..888 change lands there as a new default.
  `permissions.<role>` (global and project layers) is a document of allow / deny / ask per capability, per group
  (`{"git": {"*": "deny"}}`) or for everything (`{"*": "allow"}`). Resolution: the highest layer that says anything
  about a capability decides (project, then global, then the shipped default); inside a layer the exact key beats the
  group wildcard, which beats `*`. Presets replace a role's document in one layer: `default` (none), `full`
  (`{"*": "allow"}`), `read-only` (`*` denied, the reads the role has by default kept), `no-git-push`. **Only the
  owner** changes `permissions.*`: it is a strict owner key (like `controllers.*`), so no controller or run can widen
  or narrow any role, whatever config-write right or danger switch it holds. `GET /permissions` and `vibem permissions
  show` explain each value and the layer and key that decided it.
  **Enforcement** (task VM-898): the API decides by the setting, not by the prompt. Every route a run or controller
  can reach is mapped to one capability (`packages/master/src/auth/permission-routes.ts`; the master's internals and
  the owner's own session — sign-in, devices, backups, database admin, terminals, provisioning — and a run's own
  protocol calls stay scope-only). The caller's role comes from its token (a run's mode; a test run in a project with
  `workflow.max_merge_test_runs` > 1 is `parallel_test`, a chat in a workshop `workshop_chat`); the project layer is the
  caller's own project (the global controller: the target project). A layer's explicit `allow` opens the route even
  where its scope did not list the caller (the owner may grant anyone anything, up to `{"*": "allow"}`), an explicit
  `deny` refuses it with 403 `details.reason: permission_denied` (capability, role, value, source layer, key), and
  `ask` asks the owner (VM-899). The call answers 409 `confirmation_required` and raises an owner-only approval card
  (gate `confirm`, title `Allow once: …`) naming the caller, role, capability, layer and the exact call. After
  approval the master executes exactly that call once as the caller (task VM-1035; the caller's own repeat with
  `X-Vibem-Confirm` answers the stored result). A reject answers 403 `confirmation_rejected`. A capability that a service resolves asks the same
  way: the guard runs the approved repeat in a request context that the service checks. The shipped default keeps the existing check, and
  a unit test proves that default ⇔ route scope for every mapped route and role; the rights test (§12.1) asserts the
  same matrix before and after. The finer rules resolve their capability in the services: task actions
  (`tasks.start`, `tasks.review` for review/block, `tasks.verify` for verify/done/reject, `tasks.release` for release,
  `tasks.set_status` for reopen/unready and a status patch, `tasks.cancel` vs `tasks.cancel_duplicate`), task fields (`tasks.allow_tasks`,
  `tasks.priority`, `tasks.depends_on`; the other run-locked fields stay owner/controller-only), the inbox
  (`inbox.read_project` widens a run's view to every item of its project, `inbox.approve` lets a role answer gated
  approvals — confirmations of destructive calls and blocked mirror pushes stay the owner's), other runs
  (`runs.read`: every run of the project, VM-883, VM-1773), other projects (`projects.read_other` for reads, `projects.write_other` for writes), Docker images and
  volumes of the run's project (`nodes.images_rm`, `nodes.volumes_rm`), the git read proxy (`git.clone`/`git.fetch`
  denied → 403) and the config security keys (`config.write_security`; `gates`/`gate_hooks` by
  `safety.gates_edit`): an explicit allow opens them, an explicit deny closes them even under the global controller's
  standing rights or a danger switch. `permissions.*` itself stays a strict owner key whatever is granted. The inline
  owner checks inside handlers follow the same rule (task VM-917): an account's `secret`/`credential`/`enabled`
  (`accounts.edit`), a git provider's `url`/`token_secret` (`integrations.edit`), deleting the secret with a provider
  or automation and an automation's inline secret value (`secrets.write`), a node's owner-only runtime switches
  (`nodes.update`), root commands on a node (`nodes.host_exec`: deny refuses them even to the global controller, allow
  opens them to a role let onto the route by `nodes.exec`; the owner still confirms each controller call), and the
  checks the `allow_all` preset opens — repo credentials, mirrors and remote changes (`repos.edit`), restricted fields
  of a new project (`projects.create`), a forced run start (`runs.start`), a global schedule (`schedules.edit`),
  deleting a project it did not create (`projects.delete_own`); an explicit deny of the layer stays (the preset never
  overwrites the owner's own value). Capabilities that no API check can decide carry the reason in the
  catalog (`unenforced`, shown in Settings › Permissions): `git.commit` (local to the checkout), `git.force` (runs do not push themselves until VM-806),
  `accounts.use` and `secrets.use` (given to the session at start), `secrets.read_value` (no API returns a value) and
  `safety.gate_approve` (decided by `inbox.approve`).
  **Dangerous grants, audit, expiry, run snapshot** (task VM-900). A patch that makes a dangerous capability (catalog
  `danger`: host exec, secret values, push to main or force, danger switches, gates, node exec/manage, global config
  writes; `*: allow` covers them) newly `allow` for any role is refused with 409 `details.reason: dangerous_grant`
  (the warning and the grants) unless the owner confirms it (`?confirm_danger=1`, CLI `--yes`). Every change of
  `permissions*` is audited as `permissions.changed` (who, when, layer, each role key from → to with its expiry,
  `danger`). `permissions_until.<role>` (strict owner key, same layer) gives keys an expiry (CLI `--for 2h` /
  `--until`). An expired key stops counting at once, and a 30 s sweep removes it with its expiry, audited as
  `permissions.expired`. A run's permissions are fixed at dispatch (`Run.stamps.permissions`: its role, and that
  role's documents and expiries of both layers then). Enforcement for its token resolves against that stamp, so a
  change applies from the next run, and a re-dispatch keeps the first stamp. Controllers stay live, and runs from
  before VM-900 resolve live. `GET /permissions?run=<id>` (CLI `vibem permissions show --run <id>`, `vibem run
  show`) and the run page's Permissions card show them with `fixed_at`. Settings › Permissions (global,
  `/settings/permissions`) and a project's Settings › Permissions (task VM-901) show the matrix of roles ×
  capabilities: every cell is the effective value with the layer that set it (this layer, the global one under a
  project) and a mark when it differs from the shipped default; "Changed from default" lists the diff (default →
  value, where, expiry). Cells are edited to allow / deny / ask or back to inherit and saved as one patch; a dangerous
  grant opens a confirmation with an expiry (1–24 h or none, `permissions_until`); presets (default, full, read-only,
  no git push) replace a role's document of the layer. Phones show one role at a time.
  **Rights table with sources** (task VM-1927, part 1 of VM-1754; VM-1928): `GET /permissions` names per controller
  entry the danger preset whose key decides it as `widened_by {switch, layer, until}` (the entry itself is `allow`
  from that layer with the preset's expiry, §10 "Danger switches are permission presets"; `switch: danger_mode` for the
  keys of danger mode's `allow_all` preset, VM-1929), and danger mode (global controller only) where its owner-level
  route grant opens a shipped default that is not `allow`; runs never get one. Owner-only capabilities carry `owner_only: true`. Settings › Permissions › Sources and `vibem permissions show
  --table` show one table role × capability where each cell is the value in effect, its source (shipped default,
  global or project layer with key, set by a preset) and its expiry; the matrix marks a preset's cell (⚡) and
  disables owner-only cells.
  **Owner-only capabilities** (task VM-1928): catalog entries with `ownerOnly` keep their shipped value whatever a
  layer says (`*: allow` included) — the never-list of the presets (§10): `owner.sessions`, `owner.terminals`,
  `owner.browsers`, `owner.devices`, `owner.preferences`, `owner.conversation`, `owner.provisioning`, `tokens.manage`,
  `secrets.write`, `secrets.read_value`, `inbox.secret_answer`, `accounts.edit`, `accounts.read` and `nodes.join` (the
  last two the global controller's standing scope, nobody else's), `safety.danger_switches`. Explicit grants of them
  stored before VM-1928 stop counting. Database maintenance routes (`database`) stay unmapped: owner, and the global
  controller in danger mode. `nodes.exec` stays grantable by a layer (the global controller's standing scope; no
  preset grants it). Every run's prompt carries a
  generated "Your permissions" section (task VM-902) right after the harness (stable part, run context section
  `permissions`): what its role may do, must ask for (with the 409 confirmation repeat) and may not do (runs file a
  controller request for a missing right, controllers tell the owner; VM-924), grouped by
  capability group (a whole group once: `secrets (all)`), and what the owner changed from the defaults with the
  layer. Runs read it from the permissions fixed at their start; controllers get their live permissions.

### 12.1 Rights of run types and controllers

The contract for what every run type and both controllers may do (owner request 2026-12-06, task VM-803, proposal
`docs/proposals/VM-803-run-rights.md` §4.1; written down by VM-878). It is the shipped default of `permissions.<role>`
(`packages/shared/src/permissions-catalog.ts`, VM-864): a cell is the value of the capability id in the first column
for that role. Today's cells are asserted by `packages/master/test/rights.e2e.test.ts` (in the gate): one token per
role minted as the dispatcher mints it (`run:<id>`, `controller:<project>`, `controller:global`), one call per row for
nine roles (dev, test, parallel test, merge, research, design, chat, project and global controller; research and design
are runs recorded in those modes before VM-1839: since VM-1890 they have the dev role's rights plus their kind's task
rules, as dev runs of research and design tasks have). Each VM-803 task
below that changes a right changes the catalog default, its row(s) in that test and the cell here in the same commit
(`a → b` becomes `b`).

Notation: **✓** allowed, **✗** refused; **own** = the run's own objects (its run, its branch, the tasks it currently holds
(excluding withdrawn claims in `run.stamps.withdrawn_task_ids` from the history in `run.task_ids`, VM-2021), node objects labelled with its run); **related** = tasks it holds or filed, plus their parent,
subtasks and asking task (`for_task_id`); **proj** = its own project; **all** = every project; **a → b** = today a,
target b (the task that changes it in the reason). Columns: D dev · T test (a parallel test session, role
`parallel_test`, has the same rights; it differs only in the claim rules) · M merge · R research · Ds design · Ch chat
(a workshop chat, `workshop_chat`, has the same rights) · PC project controller · GC global controller.
A chat of the global controller's own (internal) project — `vibem chat new -p <internal>`, the node provisioning
agent — is a **Ch** like any other: a `run:<id>` token confined to that project, not the global controller's rights
(no other projects, node inspection, global config; VM-893, asserted in `rights.e2e.test.ts`). The chat
start says so (CLI `rights:` line, the New chat dialog); for global reads ask the global controller itself.

**Tasks**

| capability | D | T | M | R | Ds | Ch | PC | GC | reason for a change |
|---|---|---|---|---|---|---|---|---|---|
| `tasks.read` | proj | proj | proj | proj | proj | proj | proj | all | — |
| `tasks.note` (append a note to any task) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | VM-879 (done): notes are append-only, signed and audited and destroy nothing; six Run requests were notes or evidence (§4.3 "Task notes"). |
| `tasks.edit` (title, description, acceptance, type, labels) | related | related | related | related | related | related | ✓ | ✓ | VM-886 (done): a run edits what it works on and writes a note elsewhere (others: 403 with the `vibem task note` hint). Owner-filed tasks keep their wording. |
| `tasks.priority` | filed by it | same | same | same | same | same | ✓ | ✓ | VM-880/VM-886 (done): the finder triages its own find; reprioritising others' work is planning. |
| `tasks.depends_on` | related | same | same | same | same | same | ✓ | ✓ | VM-886 (done): a run may make its own task wait, not change someone else's plan. |
| `tasks.handoff` (replace) | own (or empty); appends a signed section to anyone else's | same | same | same | same | same | ✓ | ✓ | VM-886 (done): a test run overwrote a dev handoff (Run request #45). |
| `tasks.revert_own` (undo its own last write on a task) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (any) | ✓ (any) | VM-886 (done): the run could have undone its own mistake (`vibem task revert`). |
| `tasks.start` | proj | ✗ | merge tasks | its types | its types | proj | ✓ | ✓ | VM-885 (done): a merge, research or design run must not claim dev work (`modes.<mode>.task_types`; a task in its `task_ids` always; others 403 with `details {mode, types}`; an explicit `allow` lifts it). VM-1773: a task the run was given (in its `task_ids`) is its own whatever its type — `vibem next` offers it, start and review go through (a research run given a chore). |
| `tasks.review` (review / block own) | ✓ | ✗ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — (a task the dev run filed counts as its own for the review gate, VM-881) |
| `tasks.verify` (verify / done / reject) | ✗ | ✓ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | — |
| `tasks.release` (own `in_progress` → `ready`, with a note) | own | own | own | own | own | own | ✓ (any) | ✓ (any) | VM-885 (done): before, only the run's end released its tasks (VM-128). `vibem task release <KEY> -m <why>`: the note is appended to the handoff, the task leaves `run.task_ids`, event `task.released`; another's task 403. Released by the owner or a controller, holders are steered off it as on a status patch. |
| `tasks.cancel_duplicate` | backlog/ready not held by another run | same | same | same | same | same | ✓ | ✓ | VM-885 (done, owner question Q1): extends VM-243 to tasks anyone filed; `duplicate_of` open or done; started tasks and tasks another active run holds 403. The owner gets a notice (below). |
| `tasks.cancel` (any task), `tasks.set_status` (reopen, unready, status patch), `tasks.allow_tasks`, `source` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | Planning; `allow_tasks` lets side runs file `ready` follow-ups (VM-225, VM-880). |
| `tasks.create` | ✓ | ✓ | ✓ | own types as asked, any other type as `backlog` (`ready` follow-ups with `allow_tasks`) | same as R | ✓ | ✓ | ✓ | VM-880 (done): `backlog` is the real protection (VM-225); requiring `allow_tasks` first added a round-trip and no safety. |
| `tasks.create_bulk` (runs: create ops only, counted by `tasks_created`) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | VM-880 (done): each create op is checked like a single create; a run's update, delete and action ops fail with `forbidden`. An explicit deny of `tasks.create`, `tasks.edit` or `tasks.delete` fails the matching op with `forbidden` too (VM-2010). |
| `tasks.history_revert` (others' writes) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | — |

**Duplicate notice** (VM-885). A run's duplicate cancel raises a low-urgency `proposal` item for the owner — not
blocking — titled `<KEY> cancelled as a duplicate of <ORIG>`, linked to both tasks, with the run's
note, options **Keep cancelled** (the default) and **Reopen <KEY>** (`dedup_key` `cancelled-duplicate:<status>:<task
id>`). Reopen puts the task back to the status it had (backlog or ready); after 7 days the item resolves itself as
Keep. It never goes stale although its task is cancelled. The cancel's `task.updated` event carries `duplicate_of` and
`notice_id` (audit). It stays a `proposal` (it has a Reopen choice), not a §4.5 notice.

**Runs, scheduler, lanes, search**

| capability | D | T | M | R | Ds | Ch | PC | GC | reason for a change |
|---|---|---|---|---|---|---|---|---|---|
| `runs.read_own` (its run, transcript and system log) | run + log | same | same | same | same | same | proj | all | VM-883 (done): a run debugging its own setup step could not read its own log. |
| `runs.read` (list; show, transcript, log of other runs; jobs of the project) | proj | proj | proj | proj | proj | proj | proj | all | VM-1773 (done): every run reads every run of its project — show, transcript, system log, and the project's jobs and their logs (`GET /jobs`, `/jobs/:id`, `/jobs/:id/logs`; global jobs stay owner and global controller) — so a dev run debugging a failure reads the failed run's log. Until then (VM-883, Q3) dev, test and merge runs read only **related runs** (sharing a task they held). Other projects stay 403. A `deny` closes other runs and jobs (the own run stays readable). Transcripts and logs are redacted on write, as controllers read them; reads by another run are audited (`run.read`). |
| `activity.search`, `activity.read` (`GET /search`, `GET /activity`) | proj | proj | proj | proj | proj | proj | ✓ | ✓ | VM-883 (done): read-only; the chat MCP allowlist promises search (VM-801 F-P3). Search drops what a direct read would refuse: inbox hits need `inbox.read_project`, run hits a project-wide `runs.read`. |
| `runs.inspect` (monitor, inputs, stats, scheduler state), `activity.history` (entity history, usage, memory stats) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | VM-883 split them from `runs.read` and `activity.read` so that the reads above open nothing else. |
| scheduler `next` | own mode | own mode | own mode | own mode | own mode | own mode | any | any | — |
| `runs.start` / `runs.stop` / `runs.steer` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | The scheduler's and controllers' job. |
| `lanes.read` / `lanes.edit` | ✓ / ✗ | ✓ / ✗ | ✓ / ✗ | ✓ / ✗ | ✓ / ✗ | ✓ / ✗ | ✓ / ✓ | ✓ / ✓ | Subtasks join their lane automatically (VM-505). |

**Memory, inbox, artifacts**

| capability | D | T | M | R | Ds | Ch | PC | GC | reason for a change |
|---|---|---|---|---|---|---|---|---|---|
| `memory.read` / `memory.write` (search, add) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `memory.state` / `memory.edit` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | — |
| `inbox.create` (question, decision, approval, proposal, blocked; an owner check only via `tasks.wait_owner` on its own task) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `inbox.read_own` / `inbox.read_project` | own + task-linked | same | same | same | same | proj | proj | all | VM-883 (done): research could not see 46 of the 49 items it classified; VM-1890: research and design work runs as dev runs with the dev role (own + task-linked). Secret answers stay owner-only (`GET /inbox/:id/secret`). |
| `inbox.answer` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | questions | questions | Approvals stay owner-only (decision 51). |
| `notice.create` (non-blocking, nobody answers) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | VM-882 (done): heads-ups are not requests (§4.5 "Notices"). |
| `followup.create` (when merged / deployed / answered) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | VM-887 (done): "do X after Y" without a controller turn (§4.3 "Follow-ups"). |
| `controller.request` | ✓ (→ with a cause) | same | same | same | same | same | — | — | VM-888: every request names its cause. |
| `artifacts.create` (own run; task attachments: its tasks and the tasks it filed, VM-1773) / `artifacts.read` (proj) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |

**Nodes, git, config**

| capability | D | T | M | R | Ds | Ch | PC | GC | reason for a change |
|---|---|---|---|---|---|---|---|---|---|
| `nodes.read` (list, show, resource history) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — (project controllers since VM-815; history since VM-1942) |
| `nodes.inspect` (logs, inventory, devices, tools) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | — |
| `nodes.containers_own` (logs, stop, rm) | own | own | own | own | own | own | proj | all | — |
| `nodes.images_rm` / `nodes.volumes_rm` | own + ended runs of proj | same | same | same | same | own | proj (volumes confirmed by the owner) | all (same) | VM-884 (Q4): runs remove what their run or an ended run of the project built through its Docker proxy (`vibem.kind=test_stack`), never a running run's; the run's end removes what it built unless labelled `vibem.keep=true`. |
| `nodes.exec` (node user) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | — |
| `git.clone` / `git.fetch` (also branches pushed later) | proj | proj | proj | proj | proj | proj | proj | all | — (VM-804) |
| `git.commit` (own run branch) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — (VM-804; local to the checkout) |
| `git.push_own` (own run branch, through the git proxy) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — (VM-806) |
| `git.push_other` / `git.force` (main, other branches, tags, force, deletes) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | Platform merge only (VM-806). |
| `config.read` | proj | proj | proj | proj | proj | proj | proj | all | — |
| `config.write` / `config.write_global` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | proj (not owner keys) | all (not owner keys) | Configuration stays a request. |
| `config.prompts` (prompts agents may not edit) | ✗ (agent-editable ones only) | same | same | same | same | same | ✓ | ✓ | — |
| `repos.read` (project repos through the API) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | — |

**Owner-only, for every role (unchanged):** secrets (`secrets.write`, `secrets.read_value`: list, write, delete,
value), API tokens (`tokens.manage`), inbox secret answers (`inbox.secret_answer`), danger switches
(`safety.danger_switches`, `POST /config/danger`), `controllers.*` (global and project), `permissions.*` (global and
project, VM-864: no self-escalation), gates and gate hooks (`safety.gates_edit`, global and project), answering gate
approvals (`inbox.approve`), root commands on a node (`nodes.host_exec`, decided by the owner-only node setting
`runtime.allow_host_exec`), the node runtime switches (`nodes.update`: `runtime.allow_host_exec`,
`allow_full_access`, `allow_test_machines`) and the strict owner keys (`parallel.*`, `test_machines.enabled`,
`full_access`, backups). The rights test fails when any of these calls is not refused (403/404) for any of the nine
roles; host exec is called on a connected node, so the global controller, which the route admits, meets the setting.

**Rejected rights** (planning or owner decisions; a Run request stays the right tool): runs answering inbox items,
changing project config or prompts that are not agent-editable, setting `allow_tasks`, `status` or `source` on others'
tasks, reprioritising tasks they did not file, starting, stopping or steering other runs.

**Audit.** Every widened right writes an event: `task.note`, `task.updated` (the run as actor, today),
`task.released`, `task.cancelled` with `duplicate_of` and the notice id, `run.read` (transcripts read by another run,
one per run pair), `docker.action` (also image and volume removals by runs), `notice.created`, `followup.fired`.

## 13. MCP and skills
Planned (§17.44): the catalog's UI moves to Integrations › MCP; integrations can attach third-party MCP servers
("MCP for agents").
- **MCP catalog** (global): name, transport, command/url, needs_secret, default modes. Preinstalled in
  `vibemachine-run` (no keys needed): `playwright`, `chrome-devtools`, `context7`, `deepwiki` (remote), `fetch`
  (codex only), `gitea` (token auto-provisioned per project by the master). Not included (redundant/costly):
  filesystem, git, memory, sequential-thinking.
- Enabled per project/mode (config `mcp`), rendered at run start into `.mcp.json` (Claude, written to
  `/tmp/vibem-mcp.json` in the run container, `--mcp-config` + `--strict-mcp-config`) and Codex `-c
  mcp_servers.<name>={…}` overrides (task 292: `CODEX_HOME` is the account dir and is never written; `-c` also works
  for `codex exec resume`). The master sends the run's servers with references (`run.start` `mcp_servers`); the node
  resolves them against what the container sees (never the node-only push token) and passes the resolved env with
  the session secrets (not Docker `Env`). A gitea git provider adds `VIBEM_GITEA_URL` to the session env.
  Rendering (task 40) never writes secrets: entry `env` values are literals or `${VAR}` references to the run env,
  resolved into the provider CLI's process env; the files only name them (`"K": "${K}"` for Claude, `env_vars =
  ["K"]` for Codex). A server whose references are missing in the run (e.g. `gitea` without `VIBEM_GIT_TOKEN` /
  `VIBEM_GITEA_URL`) is skipped with a reason. Catalog entries carry `description`, `providers`, `env`, `builtin`.
- "Check MCP" action: start each enabled MCP in the run image on a node and report health.
- **User-defined MCP servers via UI/API** (owner 2026-11-25). The owner adds servers in Settings → MCP (global) or
  Project → Settings → MCP (project-only entry). Entry fields:
  `name, scope (global|project), transport (stdio|http|sse), providers (claude|codex|both), description`;
  stdio: `install {kind: npx|uvx|pip|docker|binary|preinstalled, package|image|url, version (pinned)}, command,
  args[], env {}`; http/sse: `url, headers {}`; values in `env`/`headers` may reference vault secrets
  (`{{secret:NAME}}`, never stored in plain text); `default_modes` (a **hint** only: the UI pre-selects the server
  for those modes when the owner edits a project's `mcp.<mode>`; runs get exactly the effective `mcp.<mode>` config,
  task 255), `enabled`, `tool_allowlist[]` (optional, limits
  exposed tools to save context), `resources` (memory cap for the MCP process), `notes`.
- **Import**: paste a JSON snippet in Claude Code `.mcp.json` / `mcpServers` format or a Codex `config.toml`
  `[mcp_servers.*]` block → parsed into entries (secrets detected and moved to the vault after confirmation).
- **Install** (task 257, replaces the earlier `vibem-mcp-cache` volume): stdio servers are installed on demand per node
  into the node data dir `tools/mcp-<name>/<version>/` (§17.30; `current` symlink, so running sessions keep theirs),
  mounted read-only into runs with the version's `bin/` on PATH, so runs never download them; the install runs in a
  throwaway `vibemachine-run` container with a memory cap — `npx` → `npm install -g --prefix`, `uvx`/`pip` → `uv tool
  install` on a uv-managed Python 3.12 inside the version dir (mounted at its session path, because uv writes absolute
  paths), `binary` (task 291) → the release asset for the node's arch (`package` = https URL template with
  `{version}`/`{arch}`, `arch` maps `arm64`/`amd64` to the asset's name; macOS host runs, task VM-2169, take the darwin
  asset: the template needs `{os}` — `os` maps `linux`/`darwin` to its value —, `arch`/`sha256` keys
  `darwin-arm64`/`darwin-amd64`; a template without `{os}` is refused there as Linux-only), verified against a pinned `sha256` per arch
  and/or a `checksums` file (sha256sum format) before `member` is extracted from the `.tar.gz`/`.zip` (or the plain
  asset is taken) as `bin/<command>`; an unverifiable binary is refused. `docker` installs are not supported (they
  would need Docker inside runs, task 97).
  Installs happen through `POST /mcp/:name/install` (an `mcp_install` job: install, then check, per node; node
  protocol 9 `mcp.install`) or at run start (`run.start.mcp_installs`: the run's enabled servers with a node install;
  a failed install fails the run with `tool_failure` like a provider install). The built-in Playwright MCP,
  chrome-devtools, context7 (npx), fetch (uvx) and gitea (binary, gitea-mcp with pinned per-arch sha256) are node
  installs — no MCP server is in any image; a master upgraded from an older catalog moves its
  built-in entries from `preinstalled` to these installs on start. Remote (http/sse) servers need no install.
- **Check**: per node, start the server, list its tools (count + names + estimated schema tokens), stop; result and
  timestamp shown in UI. A server failing the check is not rendered into runs (inbox item if it is enabled).
- **Context cost**: the UI shows the estimated tokens each MCP adds per session, summed per project/mode, so the
  owner sees what an MCP costs before enabling it.
- Implemented (task 137, node protocol 6 `mcp.check`): `POST /mcp/:name/check` checks on every connected node (or one),
  stores the latest result per node (`mcp_checks`), raises one `node` inbox item when an enabled server starts failing
  on a node, and `GET /projects/:id/mcp?mode=[&node=]` leaves out servers whose latest check failed (on that node, or on
  every node that checked them; `failing`) and sums `schema_tokens` (largest successful check per server; `unchecked`
  lists the rest). Checks run on demand (`vibem mcp check`), after a save in the MCP drawer (VM-2186) and daily
  (VM-2193: enabled catalog servers a mode list of an active project names, failing ones included, on every connected
  node whose latest check is 24 h old; hourly ticks, the built-in `vibem` server and integration entries left out); a
  server with a node install is checked against its installed version (task 257). A server a run goes without (a
  `{{secret:…}}` or `${VAR}` it cannot resolve, a clash) is a `tools` warning in the run's log (VM-2193).
- Implemented (task VM-1666): the default `mcp.dev` / `mcp.test` lists name `gitea`, which only fits a Gitea repo
  host. While a mode's list is the default one, `gitea` follows the project's repo host: kept for a Gitea host, left
  out for GitHub, GitLab, the built-in git or no host (GitHub/GitLab servers come from their integration's "MCP for
  agents" toggle, VM-821). A list the owner set is used as it is. `GET /projects/:id/mcp` says what happened in
  `repo_host` (shown on the project's MCP card and by `vibem mcp ls --mode`), and its cost sum follows it.
- Implemented (task 136): catalog entries carry `scope/project_id, install, headers, enabled, tool_allowlist,
  resources, notes`; CRUD + import as in API.md. `{{secret:NAME}}` references are resolved on the master into the
  **session env** of runs whose effective `mcp.<mode>` includes the server (delivered with the other session secrets
  over the node channel, §17.30.1) and rendered as `${NAME}`; the catalog never holds a secret value (literal
  secret-looking values are refused). Rendering: Claude gets `headers` in `.mcp.json` and an allowlist as
  `--allowedTools mcp__<server>__<tool>`; Codex gets `bearer_token_env_var` / `env_http_headers` / `http_headers` and
  `enabled_tools`. Install itself and the per-node check are task 137.
- Remote MCP servers that need OAuth are out of scope for v1 (M9).
#### 13.1 Built-in MCP server `vibem-mcp` (owner 2026-11-25)
- Ships with VibeMachine; generated from the same zod schemas as API/CLI; authenticates with the session's token
  (scope rules unchanged). Tool groups: projects, repos, tasks/milestones, inbox, memory, config (get/set/explain),
  prompt builder, MCP catalog, skills, runs, nodes/devices, accounts/usage, search.
- Enabled by default for **controllers**; for **runs** off by default (CLI is cheaper), switchable per mode with a
  tool allowlist (e.g. only tasks + inbox + memory). Since the CLI became the controllers' primary interface
  (decision VM-801, task VM-854), controllers and chats — sessions with a shell — get only the small set for long
  structured writes by default (`CONTROLLER_MCP_TOOLS`: create/update/bulk tasks, task attachments, memory and inbox
  writes, ≈ 4.4k tokens); everything else is the `vibem` CLI.
- **Parity with the CLI** (task VM-854): the tools are generated from the route table the CLI calls, and
  `packages/cli/src/mcp-parity.test.ts` fails when a CLI command calls an operation without an MCP tool that is not
  on its explicit exclusion list (auth/tokens/secrets groups, public health/version, danger switches, raw artifact
  upload) or when it cannot see a command's operations.
- Exposed over stdio (inside runs/controllers) and Streamable HTTP at `/api/v1/vibem-mcp` (`/api/v1/mcp` is the MCP
  catalog API; owner token, controller tokens within their scope), so the owner can also drive VibeMachine from
  Claude Desktop / Claude Code / Codex elsewhere.
  Implemented (task 144): one tool per owner/controller operation of the route table (snake_case names, e.g.
  `create_task`, grouped by the route tag for allowlists), input = path params + `query` + `body` objects; auth,
  token and secret management are never exposed. Every call goes through the API with the caller's token (stdio:
  `VIBEM_API`/`VIBEM_TOKEN`; HTTP: the request's own credentials and IP), so scopes, guards, audit and idempotency are
  the API's. `VIBEM_MCP_TOOLS=tasks,inbox,memory` (groups and/or tool names) limits the list — all 161 tools cost
  ≈ 26k tokens of context, tasks+inbox+memory ≈ 7k. The bin `vibem-mcp` ships in the CLI bundle (both images).
  `tools/list` shows only the tools the caller's token may call (task 352): owner, project controller, global
  controller or run, by the route scopes (HTTP: the request's principal; stdio: `GET /auth/me` once, at the first
  list — a failed lookup lists everything and the API still refuses); hidden tools answer "unknown tool". Node and
  join tokens get 403 on the HTTP endpoint. Under the `allow_all` preset or danger mode a controller's list also has
  the owner-only tools the switch opens, on both transports (task VM-812: stdio reads `opens {allow_all, danger_mode}`
  from `GET /auth/me`; the list is fixed for the session, so a switch turned on later shows after a restart).
  Server instructions (`MCP_INSTRUCTIONS`, ≤ 4096 characters, task VM-812) follow the primary interface: the `vibem`
  CLI for reads, waits and operations, these tools for long structured writes and sessions without a shell; they name
  the write, read and `wait_for` tools and the words to search for, since Claude Code defers MCP tools behind tool
  search. The global controller's prompt says the same: its MCP allowlist stays the structured-write set, and repos,
  jobs, artifacts, history, MCP catalog and skills go through the CLI.
  A failed call is a tool result with `isError`: `<status> <code>: <message> — <details>` (validation issues as
  `body.title: expected string; …`, task 351) plus `structuredContent.error` `{status, code, message, details}`; a
  message that is not valid JSON gets the JSON-RPC parse error (-32700) on stdio and HTTP alike.
  In sessions (task 350): the catalog has a built-in entry **`vibem`** (stdio, command `vibem-mcp`, install
  `preinstalled`, env `VIBEM_API`/`VIBEM_TOKEN` = the session's references). Whether a mode gets it is `mcp.<mode>`
  like any server — `mcp` has keys for every session mode (`dev`, `test`, `merge`, `controller`, `chat`); defaults
  `controller: [vibem]`, `chat: [vibem]`, off for work runs. `vibem_mcp.tools.<mode>` is the allowlist the dispatcher
  passes as `VIBEM_MCP_TOOLS` (default for project controllers and the global controller
  (`vibem_mcp.tools.global_controller`) the structured-write set above, ≈ 4.4k tokens (task VM-854; before: decision
  61's groups, ≈ 12–16k); chats hold a run token, so theirs is the part of that set a run token may call — create/update
  task, task attachments, create memory, create inbox item, inbox message — and their context cost is computed as a
  run token's (VM-813); dev/test/merge `tasks, memory, inbox` when enabled; `[]` = every tool of the token's scope). The project MCP
  matrix shows the five modes; the context cost of `vibem` per mode is computed on the master from the allowlist and
  the session's caller kind (run token vs controller), and `POST /mcp/vibem/check` is answered by the master (the
  server is generated from its own routes) instead of starting it on a node. Nodes copy `vibem-mcp.mjs` with the
  session CLI bundle (`/vibem/cli`, first on PATH, task 302), so runs use the server of the current master rather
  than the run image's.
- Tool descriptions are kept terse; the check action (§13) reports its context cost like any other MCP.

#### 13.2 Skills (built-in + custom)
- **Built-in skills** shipped and versioned with VibeMachine: controller skills — `project-setup` (skill
  phases: proposal → owner OK → setup), `roadmap-planning`, `project-config` (layers, explain, prompt builder),
  `inbox-triage`, `node-and-accounts` (global), `troubleshoot-runs` (stalls, limits, failures from transcripts),
  `pipeline-planning` (task VM-992, §17.45: read what exists, ask only the missing target, trigger and secrets in one
  window, draft the §17.45.1 YAML with command steps, add it disabled and dry-run it, show the plan as a `diff` window,
  enable it after the owner's OK, offer a first manual run);
  run skills — `vibem-protocol`, `ui-testing` (Playwright rules from §16), `merge-resolution`, `test-session`.
  No built-in skill files VibeMachine bugs (owner 2026-12-13, task VM-1733; it was `file-bug`, VM-890): an instance
  that wants one keeps a custom skill of its own, which resolves by name like any custom skill. At master start a
  stored `skills.controller` equal to the old default (with `file-bug`) loses that name with a notice, unless a
  custom `file-bug` skill answers for the layer; other lists stay, and a name no skill answers to shows in
  `GET /config/check`.
  `node-provision` is the provisioning agent's procedure and safety rules (§17.36, task 510; carried in its first
  message).
  `owner-checks` (global controller, task VM-460) is how the danger session runs "Owner check needed" items and
  answers them with evidence (§10 "Danger mode: owner checks").
- **Custom skills**: global or per project, created/edited in UI or by controllers (Claude Code `SKILL.md` format with
  frontmatter + optional files), versioned; built-ins can be overridden per project (override shown as such).
- **Renames** (task VM-104): a custom skill is renamed through its frontmatter name (UI editor, `vibem skill rename`)
  and an owner-defined MCP entry through its drawer or `vibem mcp set --name`; the config lists that enable them
  follow and the old name keeps resolving through the newest `skill.renamed` / `mcp.renamed` event. Built-in MCP
  entries and built-in skills keep their names (a skill override with another name is a new skill). Prompt texts that
  mention a renamed skill are not rewritten.
- Delivered into runs/controllers in the run container only (task 145; never the account dir or the repo): Claude
  gets a session-only plugin `vibem` (`--plugin-dir /tmp/vibem-skills/vibem`; skills appear as `vibem:<name>`), Codex
  reads `$HOME/.agents/skills/<name>/` (`HOME=/home/vibem`). Verified without model calls: Claude Code 2.1
  `claude --plugin-dir … plugin details vibem`, Codex 0.172 `codex debug prompt-input`. Node protocol 18
  (`run.start.skills`); runs record `stamps.skills = [name@hash]`.
- Enabled per project/mode like MCP (config `skills.<mode>`), with token cost shown (skill metadata is loaded per
  session). A name resolves project > global > built-in. API: API.md "Skills".
- Defaults (task 146): dev `vibem-protocol`, `ui-testing`; test `vibem-protocol`, `ui-testing`, `test-session`; merge
  `vibem-protocol`, `merge-resolution`; controller `roadmap-planning`, `project-config`, `inbox-triage`,
  `troubleshoot-runs`, `pipeline-planning`, `chat-files`; chat `chat-files` (VM-1414). The global controller additionally gets
  `project-setup`, `node-and-accounts`, `owner-checks`, `pipeline-planning` and `chat-files` (the last two kept when the owner's global `skills.controller` list drops them)
  (unless its internal project overrides `skills.controller`). Claude Code reports ≈ 100 tokens always-on per skill.

## 14. Web UI (screens)
The UI must work over **plain HTTP on a LAN address** (`http://10.0.1.x:3100`), which browsers treat as an
insecure context: no secure-context-only APIs on the core path (`crypto.randomUUID` → `getRandomValues` fallback,
`navigator.clipboard` → `execCommand` fallback or hidden). Features that need a secure context (PWA install,
service worker, Web Push — M6) are offered only on HTTPS/localhost and say so otherwise.
**PWA (task 85):** `manifest.webmanifest` (standalone, theme `#0D0F12`, any + maskable PNG icons, shortcuts Inbox and
Projects) and a hand-written service worker `/sw.js` (production builds, secure contexts only): `/api/*` and non-GET
requests are never touched; navigations are network-first with the cached app shell as the offline fallback (the app
then shows "Cannot reach the master"); hashed `/assets/*` cache-first (newest 120 kept); other static files (a path
with a file extension) stale-while-revalidate. Anything else — app paths fetched as data, `only-if-cached` and range
requests — the worker does not answer at all, and an answer it cannot serve falls back to the network (VM-2177).
Transcripts kept live from the events socket (runs, controller chats) read again what they missed after a reconnect
and on every poll while the socket is refused; their bar shows a "reconnecting"/"polling" mark meanwhile (VM-2177). "Install app" appears in the sidebar footer / phone More page while the browser offers it;
Settings › About › App explains the state (installed, available, iOS Share → Add to Home Screen, needs HTTPS).
**Share target (task VM-1780):** the manifest's `share_target` (POST `/share`, multipart: `title`, `text`, `url`,
`files` of `image/*`) puts the installed app into the OS share sheet (Android Chrome and other Chromium browsers; iOS
has no Web Share Target). The service worker takes the POST, keeps the share in the `vibem-share` cache (at most 10
files, pruned after a day) and redirects to `/share?id=<id>`; a POST it did not take reaches the master, which drains
it unread and redirects to `/share?failed=no-worker`. The share sheet picks a project (the last one preselected) and
sends a **task draft** (`POST /projects/:id/tasks` with `status: backlog`, the title from the shared title or the first
text line, the text and link as the description, then the images through `POST /tasks/:id/attachments`) or a
**controller message** (`POST /projects/:id/controller` with the images as attachments); the share is dropped once
sent. `GET /share?title=&text=&url=` fills the sheet without files (iOS Shortcuts). Supported platforms: docs/INSTALL.md.
**Self-update after a deploy (task VM-343, always on, no setting):** every web build has a build id (compiled into the
bundle, written to `build-id.json` and stamped into `sw.js`, so each build is a new service worker that activates at
once with skipWaiting + clients.claim and a fresh shell cache). The master names the id of the UI it serves in
`GET /health` (`web_build`). The page compares it with its own at start, on focus or visibility, after the event stream
reconnects and every 2 minutes; when they differ it reloads itself on the same URL (main-column scroll restored). It
never reloads mid-edit — a dialog (or `data-edit-scope` drawer) the owner typed or toggled in, a composer with text or
attachments, a focused field with typed text, or a save/send/upload in flight: a non-blocking banner "VibeMachine was
updated — Reload" shows instead and the page reloads by itself once the edit ends. At most one automatic reload per
build id per tab (sessionStorage); if the id still differs afterwards only the banner stays.

1. **Login** (only outside trusted networks).
2. **Dashboard**: running runs (live), nodes (cpu/ram/temp), accounts & limits, inbox count, recent activity.
3. **Inbox** (badge) and **Activity**.
4. **Projects** list (status, current task, last run, today's usage) → **Project** (VM-1440, design VM-1426; the Board's one-row toolbar with a Filters popover, filter chips, a "Lanes: N open" chip and Done limited to the last 7 days: VM-1441; every lane setting in Board › Lanes, a LaneDrawer per lane (`?lane_settings=<key>`), no Lanes tab: VM-1442; one swimlane per open lane with a compact header (state, progress, order tag, Settings, ⋮ Run in this order / Close lane), the blocker line, columns folded to "+ N more", an ordered lane's list inline and the closed lanes folded to one line: VM-1458; Board › Milestones a grouped table — Current, Open with work left (plan order, drag to reorder), Nothing left with a Check… action that records the acceptance check, Done collapsed — rows expanding in place, sort `?msort=progress|due`, the dependency graph at `?graph=1`, no Milestones tab: VM-1443; the Automation tab one page of compact rows — Pipelines, Rules, Schedules, Runbooks, each row with its trigger, last run, a switch or Run and a ⋮ menu, a section switch `?section=` at 1280 and the execution log as one line: VM-1445; Settings › Repos & Git — repo rows that open in place above the commit identity, the former Repos tab and Git section in one (`?section=git` opens it): VM-1446; the Workbench views Files · Terminal · Browser · Containers, Containers the former tab: VM-1447; the Controller tab lists the manual chats beside the controller — the controller pinned first, then the chats with New, `?chat=<id>` opens one, a switcher with New on phones, no empty "Pick a chat" pane: VM-1444; a product
   project has seven tabs, no More — Controller · Board · Runs · Workbench · Memory · Automation · Settings; the header
   carries **Needs you · N** (the project's open inbox items → `/inbox?project=<slug>`, hidden at 0), one status line
   and on a phone a ⋮ menu (Rename, Pin, Copy slug). Moved: Lanes and Milestones → Board views (`board?view=lanes|
   milestones`), Chats → the Controller tab (`controller?chat=<id>`), Containers → `workbench/containers`,
   Repos → `settings?section=repos`, Pipelines, Automations (rules + schedules) and Runbooks → **Automation**
   (`automation#pipelines|rules|runbooks`, a pipeline at `automation/pipelines/<name>…`), the Inbox tab → Needs you. The
   old URLs redirect there with a one-time "moved" note. Workshops keep Chat · Files · Runbooks · Memory · Terminal ·
   Settings + More (Controller, Board, Runs, Automation). The list below is the content of each area):
   - *Controller* (pinned chat, default tab) · *Board* (kanban by status + list view, filters, task drawer with
     description/acceptance/handoff/runs/commits/inbox) · *Milestones* · *Runs* (group, read-only, live) ·
     *Inbox* (task VM-1027: the inbox screen fixed to the items this project sent — its runs, controller and jobs, never
     global or other projects' items — with the same cards, answers, discuss and bulk actions, its filters and
     resolved history, an open-count badge on the tab; deep link `/projects/<slug>/inbox`, and each project group of
     the main inbox links to it) · *Chats* (manual) · *Memory* (decisions, facts, state) · *Repos* · *Settings* (config overrides with effective
     values, prompts with versions, MCP, placement, gates, danger zone).
5. **Global controller**.
6. **Nodes** → node detail: resources history, devices and GPUs (name, expose, exclusive/share, protect), allocatable/reserve/per-run max (cpu, memory, disk, pids,
   GPUs) with live usage vs requests, labels/taints/capacity,
   work windows, runs, cordon/drain/update.
7. **Accounts**: pool, states, reset times, usage charts. (Planned: moves to Integrations › AI, §17.44.7.)
8. **Settings**: global config, MCP catalog, prompts, notifications, trusted networks, Gitea/git provider,
   secrets, backups, API tokens. (Planned: git providers, registry, notification channels and MCP move to the
   **Integrations** menu and Settings keep only global behaviour, §17.44.7.)
9. **Search** (tasks, inbox, memory, transcripts). Transcripts (task VM-9): the agent's text and the owner's messages
   of every run go into an FTS5 index as they are ingested (tool calls stay out); runs from before are indexed by the
   `gc` job, and a transcript retention deletes leaves the index too. A hit is a run (its best entry, title `<mode>
   run · <first task>`) and opens the run page; the Search screen filters them with the Transcripts chip.
   Duplicate search (task VM-891): `GET /search` also takes `open=true` / `status=<list>` (tasks and inbox items) and
   `match=any` (a hit shares at least about half the distinct words, stop words out, more shared words first);
   `vibem task similar "<draft title>" [-d @draft.md]` lists a project's open tasks most like a draft before a bug is
   filed.
Desktop + phone (390 px) layouts; dark/light; English only.

### 14.1 Workbench: built-in browser, file viewer, terminals (owner 2026-11-25)
Project page gets a **Workbench** tab (also openable as a side pane next to Controller/Run/Chat) with three tools.
All traffic goes through the master → node tunnel (§17.10) with owner auth; nothing needs inbound ports on nodes.

- **Built-in browser** (a browser pane next to the agent): a Chromium session on a node, scoped to a project (and
  optionally to a run/chat), memory-capped, persistent profile per project optional (cookies/logins), idle timeout.
  - Live view in the UI via CDP screencast; the owner can click, type, scroll, use the URL bar and tabs, and
    "take control / hand back".
  - Agents attach to **the same browser** (Playwright MCP over its CDP endpoint), so the owner watches what the
    agent does in real time; test sessions can record their browser checks.
  - Screenshots go to artifacts (§17.5).
  - Implemented (task 165, API "Browser sessions"): node protocol 15 `browser.open|close|list`; the node runs a
    container `vibem-run-browser-<id>` (`vibem.kind=browser`, run image + the node's `playwright` tool, memory cap
    default 1024 MB, 2 CPUs) with headless Chromium on loopback and a forwarder exposing CDP on port 9222 of the
    container address — only to requests carrying the session's random token header (`x-vibem-browser-token`), which
    only the node adds on the tunnel (task 361); the container mounts only tools + nix read-only; `persistent` mounts `<node data>/browser-profiles/<project>` (0700). The owner reaches CDP at
    `/api/v1/browsers/<id>/cdp/*` (HTTP + WebSocket through the tunnel, `tunnel.open.run_id = browser-<id>`; the
    `/json/version|list` WebSocket URLs are rewritten to the master), so any CDP client (Playwright
    `connectOverCDP`, the UI's screencast in task 166) works through it. Sessions close after `idle_minutes` (default
    30) without CDP traffic and when the node process restarts (reaped like jobs).
  - Agents attach (task 358): a run or chat starting on a node where its project has an open browser session gets
    `VIBEM_BROWSER_CDP` (the CDP base URL as the run reaches it) and the secret `VIBEM_BROWSER_CDP_HEADER`
    (`x-vibem-browser-token: <token>`, never in Docker Env); its Playwright MCP servers (command `playwright-mcp`) get
    `PLAYWRIGHT_MCP_CDP_ENDPOINT` / `PLAYWRIGHT_MCP_CDP_HEADERS` and connect to that browser instead of launching their
    own, so the owner watches the agent's pages live. Sessions are **never opened for a run** — only an open one is
    attached (the most recently used of the project); without one the MCP is unchanged. `full` runs reach the browser
    directly on the bridge; restricted runs (`allowlist`/`none`) through a TCP forward of their egress sidecar
    (`http://vibem-egress-<run>:9222`). Chromium answers only an IP or `localhost` Host, so for a request by name the
    forwarder hands Chromium a placeholder Host and rewrites the URLs in its `/json` answers back to the name. An
    attached session does not idle out while the run lasts.
  - UI (task 166): Workbench › Browser — the owner's view connects with the session cookie to
    `/api/v1/browsers/<id>/cdp/devtools/page/<target>` (CDP `Page.startScreencast`, `Input.dispatch*` only while the
    owner has taken control); screenshots become `screenshot` artifacts of the project's running run.
- **File viewer**: browse a project's repos at a ref (branch/commit, via the node's browse copy) or a run/chat **worktree**
  (live, including uncommitted changes); tree with search (name + content via ripgrep), syntax-highlighted code,
  rendered Markdown, **images** (png, jpg, gif, webp, svg — zoom, fit, side-by-side compare), PDF, binary info +
  download, diff vs `merge_to` or between refs, size limits with "download instead". Read-only in v1, with
  "open in chat" to ask an agent about/change a file. Artifacts use the same viewers.
  Implemented (task 167, API): `GET /projects/:id/files/{tree,read,search,diff}` through node protocol 13 `files`;
  the node (`packages/node/src/files.ts`) reads its bare browse copy (`<root>/<slug>/browse/<repo>.git`, VM-955: no
  longer the runs' mirror) at a ref or a live session worktree with git (hooks
  and fsmonitor off), resolves symlinks inside the repo only, sends text ≤ 2 MB inline and png/jpg/gif/webp/pdf as
  base64; content search uses `git grep` (not ripgrep: no extra tool on nodes, decision 45). Streaming downloads of
  larger files are a follow-up of the viewer (task 168). The copy is as fresh as the node's last push there;
  the master adds the remote's branch head (`git ls-remote`, cached 60 s) to ref-mode trees and the UI shows "the
  remote is at …" when they differ (task 325). The node is not made to fetch: that would need git credentials on the
  node outside a session (decision 58 keeps repo credentials with the master).
- **Terminals**: PTY sessions (node-pty + xterm.js) in tabs, reconnectable (server-side scrollback buffer survives
  page reloads and network drops), resize, copy/paste, search:
  - *workspace terminal*: shell in the project's run environment (container from the project run image, or host
    unit for the `host` runtime) on a chosen node, in a worktree;
  - *run terminal*: into a running run's environment (read-only attach by default; write = takeover, §6.6);
  - *node terminal*: shell on the node host (owner only, audited, can be disabled per node; root if the node service
    runs as root).
  Terminal sessions count toward node resources and are listed on the node page.
  Implemented so far (task 480, API "Terminals"): run and container terminals. Docker allocates the PTY (a TTY
  `exec` of an interactive `bash -i`, else `sh -i` — not a login shell, which would reset the session PATH; through the run image's entrypoint where present — with `TERM=xterm-256color`), so nodes need no native `node-pty` (agent decision 2026-11-28, task 480);
  node protocol 21 `terminal.open|close|list` and the tunnel stream `terminal.attach` (scrollback first, then output
  under the credit window; input and resize back). The node keeps the last 256 KiB per terminal and ends one after
  `idle_minutes` (default 60) without a client; a run's terminal takes input only while the run is taken over.
  Workspace terminals (task 481): a fresh checkout on `vibem/term-<id>` in a run-image container (`vibem.kind=terminal`,
  1024 MB default). When the terminal ends (closed, shell exited, idle, node stop) the
  node commits what was left uncommitted as `WIP from terminal <id> <n>` (inside the container, hooks off; decision 66,
  task 495), pushes the branch, and with `terminal.merge: auto` (default) the master merges it into `merge_to` like an
  ended chat (conflicts → merge task); `manual` leaves the pushed branch to the owner. A terminal that ended on its own
  is reported with the node's next `terminal.list` (`ended`, with its `project_id`; the master lists every 30 s and kept
  in `<node-data>/terminals/ended.json` until reported, so a restarted node or master still audits and merges it).
  **Nothing is lost on a restart (task 498):** a node stop closes its terminals like above (≤ 20 s, the rest is
  salvaged); a node that died leaves `<node-data>/terminals/<id>.json` (spec + checkout, no secrets), and the next node
  process commits the leftovers in a fresh network-less run-image container on the kept checkout, asks the master for
  the terminal's git credentials (`secrets.request`; a master that restarted re-issues the terminal's tokens when the
  audit log shows it opened on that node and not closed) and pushes, retrying while the master is unreachable.
  Stale git locks are removed before the commit. When the commit or a push fails, in a salvage (**VM-2274**) or when the
  terminal ends (**VM-2300**), the checkout stays and the node tries again (a minute later, then hourly, and on its next
  start) for 7 days from the first failure. The terminal is not reported as ended but as `kept` (in the answer to
  `terminal.close`, else in `kept` of `terminal.list`), and the master raises one `node` inbox item with the errors.
  An optional provider account (task 496) makes
  `claude`/`codex` usable by hand: a node login is locked for the terminal like for a run (one session per account,
  §17.30; shared with the node's other sessions since task 486, 409 `account_busy` while a device login holds it) and mounted read-write, a vault-backed account's
  auth goes into the shell's env. UI (task 497): New terminal offers the account and an owner-only *Root shell* toggle
  (`user: 0`) — its container keeps Docker's default capability set without `no-new-privileges` (task 533), so
  apt/dpkg/su work in the root shell, while agent runs and non-root terminals keep all capabilities dropped; a
  workspace terminal shows a banner (repo changes are committed and merged, system changes vanish with
  the container) with *Add package permanently* (`POST /packages` to the project's Nix list) and *Move my commands
  into the Dockerfile* (the terminal's shell history, editable, sent to the project controller as a request for a
  reviewable `.vibemachine/Dockerfile` change). The container has the run environment
  (task 494, decision 66): data-dir tools, Nix profiles, the vibem CLI and the project cache like a run (no account);
  the project's vault secrets and the read-only git token are in the **shell's exec env only** (never Docker `Env`,
  which is kept on disk; never the push token — the node pushes with it). UI: Workbench › Terminal (task 483).
  The owner's workspace terminals get full egress by default regardless of the project's policy (`terminal.network:
  full`, owner-only; `project` = the rule below; owner 2026-11-28, task 513). Run terminals and session shells always
  follow the project. Terminal containers follow the project's network like its dev runs (task 491): `full` → the project network
  `vibem-proj-<project>`, `allowlist`/`none` → behind an egress sidecar — never the default bridge shared with other
  projects. A taken-over run has no container (the takeover stops the agent; task 490): its terminal opens in a
  *session shell* — a run-image container idling on the run's kept worktree (git env and network of the run, no
  secrets or provider login, memory = the run's cap up to 2 GB), independent of resumed turns; it is stopped when the
  run ends (the master closes a run's terminals on `run.ended`). A terminal of a run that ended stays as a tab with the
  reason and *Open again*.
  Host terminals (task 482): the node shell and terminals into host-runtime runs get their PTY from util-linux
  `script` over pipes (no native module); resize sets the slave's size with `stty -F` (the kernel signals SIGWINCH),
  close hangs up the shell's session. A host run's terminal runs as the run's user (`setpriv`, root node) in its
  workspace. The node shell is on by default and is switched off on the node itself (`VIBEM_HOST_TERMINAL=0`) — a
  master-side switch would not protect a node from a compromised master. Workspace terminals on host-runtime nodes
  are not offered yet.

## 15. Operations
- **Master storage**: data dir `VIBEM_DATA_DIR` (default `.data`, `/data` in the image); SQLite database
  `VIBEM_DB_PATH` (default `<data dir>/vibemachine.db`; `:memory:` for throwaway runs). Pending migrations are applied
  at startup; re-running is a no-op.
- **Backups** (task VM-6): a backup is a directory `<backups.path or <data>/backups>/vibem-backup-<UTC stamp>/` with a
  `manifest.json` (format, time, trigger, version, applied migrations, the database's size and sha256, parts with file
  counts and bytes) and copies of: the database (a SQLite online backup, consistent while the master writes;
  always `vibemachine.db`), the vault key `master.key` when it lives in the data dir (a key from `VIBEM_MASTER_KEY` /
  `VIBEM_MASTER_KEY_FILE` is not copied: `vault_key: external`, the owner keeps it), `tls/` (the internal CA nodes
  pin), `git/` (built-in git hosting; refs are copied before objects, so every ref finds its objects), `artifacts/`,
  `transcripts/` (config `backups.transcripts`, default on; the transcript search index is in the database),
  `registry/` (config `backups.registry`, default off: large, rebuildable), `doctor.json` and the in-process node's
  identity and settings (`node/*.json`, `accounts/`, `config/`, `skills/`, `mcp/`). Disposable parts stay out:
  `mirror-cache/`, `nixpkgs/`, `spool/`, node tools/caches/workspaces, lock files and the backups themselves; the
  copied database leaves `idempotency_keys` empty (short-lived replay state, task VM-325; the database maintenance
  copies too). A
  backup is written to `<name>.partial` and renamed when complete; afterwards all but the newest `backups.keep`
  (default 7) are deleted (and partial ones older than a day). A `backup` job takes it: `POST /backup` /
  `vibem backup`, and scheduled every `backups.interval_hours` (default 24, null = off) — checked hourly against the
  newest backup's age, so restarts neither skip nor repeat one; `GET /backups` / `vibem backup ls` list them. Locally,
  `vibem-master backup [--to DIR]` writes one next to a running master. **Restore** = `vibem-master restore <backup
  dir> [--force]` on the stopped master (it takes the master locks, so a running master refuses it): it checks the
  manifest, the database's sha256 and `integrity_check` before changing anything, refuses a data dir that already
  holds state unless `--force` (then that state moves to `<data>/pre-restore-<stamp>/`), copies everything back
  (the in-process node keeps its tools and workspaces) and the next start applies pending migrations as usual. The
  `backups.*` keys are owner-only. The doctor's `backups` check counts full backups and pre-migration copies in the
  configured directory; with none yet it stays ok while the master is younger (since the owner setup) than its first
  scheduled backup interval, so a new install has no backups warning on day one (VM-1854).
  **Parts** (VM-1530, manifest format 2): a backup may hold a subset of the parts `database` (with `doctor.json`),
  `vault_key`, `tls`, `git` (all repos, or chosen ones: then only `git/repos/<name>.git`, without the shared token
  file), `artifacts`, `transcripts`, `registry`, `node`. `POST /backup {parts?, repos?}` / `vibem backup --only
  db,repos | --skip artifacts,transcripts [--repo <name>]…` pick them; without a choice a backup takes
  `backups.parts` (null = every part, transcripts and registry by their switches), which is also what scheduled backups
  take. Backups before data migrations and `vibem-master backup` are always full. The manifest lists `parts`, `repos`
  and sizes; a key left out on request is `vault_key: excluded`; a backup holding the key is `sensitive` (whoever has
  it opens every secret). `GET /backups/estimate` (`vibem backup estimate`) sizes each part and each built-in repo;
  `GET /backups/:name/download` streams the backup directory as a tar (`vibem backup download`) and
  `DELETE /backups/:name` removes one (`vibem backup rm`) — owner only, audited `backup.downloaded`/`backup.deleted`.
  A restore puts back exactly the backup's parts (a pick of repos repo by repo, the other repos stay; without a
  database the current one stays), checks for clashes only with those parts, and says what the backup lacks (no
  database; no vault key: the secrets open only with the key they were written with). Format 1 backups (everything)
  restore as before.
- **Database maintenance** (task VM-461, part of the danger mode epic VM-457): repairs of the master's database
  through the running master instead of raw SQLite edits. `/admin/db/*` (API.md, next to `/backups`; `vibem admin
  db …`): a copy now (`POST /admin/db/backup`: `VACUUM INTO <backups dir>/<db file>.bak-<UTC stamp>`, consistent next
  to running writers; the newest 10 kept; `GET /admin/db/backups`); the integrity check (`integrity_check` +
  `foreign_key_check`); the migrations of this build with their state — applied, pending, out of order (pending although
  a newer one is applied, VM-455) — and applied rows no entry matches, and applying the pending ones; a node's stored
  status with a reason (a stuck cordon, a node left `draining`); the secret scan (every text column of every table
  against the redactor's patterns and the vault's values: table, column and row counts, never a value; credential
  tables — `inbox_secrets`, `secrets`, `api_tokens`, `provision_tokens`, `sessions`, `owner` — marked expected); and
  one SQL statement (`POST /admin/db/sql`, several statements refused; only SELECT/WITH/VALUES/EXPLAIN, reading
  PRAGMAs and INSERT/UPDATE/DELETE/REPLACE/CREATE/DROP/ALTER — PRAGMA settings, ATTACH/DETACH, VACUUM, ANALYZE,
  REINDEX and transaction control are refused before the statement is even compiled): reads by default (rows redacted, 200 rows,
  at most 1000), writes only with `read_only: false`, `dry_run: true` runs one in a transaction that is rolled back and
  reports the rows it would change. Every repair (migrations, node status, a SQL write) takes a copy first and refuses
  without one (an in-memory database); every action is audited as event `db.maintenance` (action, what, the copy;
  statements redacted, never values). Who: the owner; the global controller only in danger mode (routes tagged
  `database`, on `ALLOW_ALL_NEVER_TAGS`, so `allow_all` never opens them); credential tables are refused to it in SQL
  (403); its SQL write is destructive — it waits for the owner's confirmation (§10, task 147), whose item shows the
  statement and the dry run ("Dry run (rolled back): N rows would change"), and is repeated with `--confirm <item>`.
- **Database statistics** (task VM-1135, part 1 of VM-1065): what the master's SQLite file looks like and how it
  grows, read-only and without SQL. Every minute (with the master's own memory history, `server.ts` only) the master
  samples the file and `-wal` size, `page_size`/`page_count` and `freelist_count` (stat calls and pragmas: about 0.1 ms)
  into the `1m`/`15m` buckets of `db_samples` (last values, the WAL's highest), the retention of the master history (1
  minute kept 24 h, 15 minutes kept 30 days, pruned by `gc`, result `db_stats_purged`). Every 15 minutes, and at the first
  sample, it measures every table: rows (`count(*)`) and, when SQLite has `dbstat`, the bytes of the table with its
  indexes (a page walk: about 70 ms on a 94 MB database, so not every minute; without dbstat rows only). Each measured
  sample keeps the sizes (`{table: [rows, bytes]}`), which gives growth per day (from the oldest measurement in the
  range, after an hour of history). The tables that grow with use are listed with what bounds them: `events`
  (`activity.retention_days`, default 180 days, null = keep all; VM-1505: the daily `gc` job deletes older rows in
  batches of 2 000, each its own short write, result `events_purged`; a WebSocket resume whose `since_seq` lies behind
  the oldest kept event closes with `4410` like one too far behind; outbox consumers just continue after it), `jobs`,
  `job_logs`, `usage_buckets`, `run_usage`, `inbox_items`, `task_notes`, `automation_executions`, `telegram_messages`
  (none), `run_log` and `pipeline_run_logs` (kept with their run), `entity_history` (`history.retention_days`, per
  entity), the node/master/database histories (1m 24 h, 15m 30 days), `node_log_lines` (500 lines / 24 h per node),
  `idempotency_keys` (until expiry). `GET /system/db?range=24h|7d|30d` and `vibem admin db stats [--range] [--json]`;
  capability `system.db_stats` (both controllers by default; the owner always), unlike the `/admin/db/*` repairs. The
  report carries the cost of the last sample and table measurement (`cost_ms`).
  Query timing (task VM-1136): the master's connection is wrapped when it opens (`VIBEM_DB_TIMING=0` turns it off):
  every statement's `run`/`get`/`all`/`iterate` and every outermost transaction is timed into fixed log-scale
  histograms (about 0.2 µs per statement on amd64, no allocation per call). A write transaction is an outermost
  `transaction()` or a writing statement outside one (`readonly` false, so `INSERT … RETURNING` is a write); SQLite holds
  the write lock for all of it, so its max is the longest writer lock hold. Per bucket: write count, p50/p95/max,
  read count and p95, lock failures (statements that still failed with SQLITE_BUSY/SQLITE_LOCKED after SQLite's own
  5 s busy wait, which is not visible apart from the time it adds; there is no retry layer of our own). A 15-minute
  bucket merges its minutes (a restart starts a bucket's timing afresh). Per normalized statement (string, hex and
  number literals → `?`, `IN (?, ?)` → `(?…)`, at most 1000 statements, the rest as `(other statements)`): count,
  total, mean, p95 and max since the start or `POST /system/db/queries/reset` (owner; `vibem admin db reset-queries`);
  the stats show the 10 with the most total time.
  UI (task VM-1137): Settings › About › Database, under the master's memory: tiles (size with growth per day, WAL,
  free pages, the last minute's write p95/max, read p95, lock failures), small multiples of size, highest WAL, write p95
  and read p95 over 24 h / 7 d / 30 d (one measure per chart on its own scale, a shared crosshair), the 10 biggest
  tables with growth per day, the tables growing with use with their retention (unbounded ones labelled, a link to
  the setting), and the slowest statements with Reset.
  Health items (task VM-1138): every sample is checked against `db_health` (global only): file growth per day over
  the last 24 h (`growth_mb_per_day`, default 200 MiB; after an hour of history), the WAL size (`wal_mb`, 512 MiB), the
  minute's write p95 (`write_p95_ms`, 100 ms) and its lock failures (`lock_failures`, over 0); null turns a check off.
  `samples` (5) samples in a row over a threshold open one `health` inbox item per check (`db-health:growth|wal|
  write_p95|lock_failures`); as many in a row under it resolve it ("Recovered after …"). A value not known in a sample (no
  writes, timing off, too little history) counts neither way; a check turned off resolves its item.
- **Transcript retention** (task VM-7): every finished transcript is gzip-compressed when its run ends (§3.3). The
  `gc` job (daily, an hour after the start, and `POST /system/gc`) keeps per project and mode the transcripts of the
  newest `transcripts.keep_per_mode` finished runs (default 100; null = keep all), of every live run (queued,
  starting, running, idle — idle controllers/chats resume their session) and of every run linked to an open task (not
  done/cancelled); finished transcripts still plain (the master stopped before finalising) are compressed. Every other
  run's transcript is deleted (`transcript_ref` → null), and its node deletes the provider session files the platform
  created for it in the node's account dir (`sessions.prune`, proto 31: Claude's `projects/<cwd>/<session>.jsonl`, its
  subagent dir and todos; Codex rollouts) — `session_ref` → null once the node confirmed, else asked again on the
  next pass (node offline or older). The run row, usage, run log, artifacts and events stay.
  The first `gc` after an update to VM-2280 also applies the current redaction once to every stored transcript and its
  search index (recorded in `data_migrations`; repeated on the next pass when a transcript could not be written).
- **Metrics**: per run/task/project/account: tokens, cost, duration, success; per node: resource history.
  The **Usage** page (`/usage`, task VM-8/VM-309) shows them for 24 h / 7 d / 30 d and optionally one project: KPI
  tiles (cost, tokens, runs with success share, average run time), cost or tokens per hour/day (`GET /usage`; the
  "By account" chip, `?split=account`, stacks it per account from `GET /usage?group=account`, task VM-740), a
  breakdown by project, model, account or task (`GET /runs/stats`) and the most expensive runs. The Accounts page's
  daily token chart (14 days) is stacked per account the same way: account colours (VM-348), a legend with the name
  and the provider, grey "deleted account" and "no account" series; `vibem usage --by-account` prints the same split.
  **Accounts** section (task VM-1008): per account its plan (VM-970), the provider-reported use of the 5 h and weekly
  windows (Codex primary/secondary) with their resets, VibeMachine's cost in each and the estimated capacity of a
  window (VM-969), and a forecast: at the pace since the window started (use / elapsed, projected to 100 %, from 10
  minutes in) it runs out at <time>, or it resets first. A chart shows both windows' use over the range with the
  periods the account was at its limit and the time limited. History: every 5 minutes the master samples each account
  (the reported use, 0 after a reported reset passed, and whether it is limited) into 15-minute buckets
  (`account_samples`: highest use, limited minutes; kept 30 days); `GET /usage/accounts?range=24h|7d|30d` rolls them up
  to 15 min / 1 h / 4 h.
  **Nodes** section (task VM-1011, `GET /usage/nodes?range=24h|7d|30d`): per node four charts over the range in
  15 min / 1 h / 4 h buckets — CPU (average), memory used (average, from the node resource history's 15-minute buckets)
  against the memory **reserved** by the runs placed on it (their memory request, time-weighted over the bucket; the
  peak is kept too), disk use, and the runs running at once (bars). Reserved and the counts come from the runs' start
  and end (a run still running counts until now; one that ended without an end time, or an `idle` session without
  one, counts only at its start), so the gap between what placement reserves and what the node uses shows (VM-947).
  Hovering or touching a chart sets one crosshair on all four charts of the node with the bucket's values and lists
  the runs active in it (mode, run, first task, project, memory request), linked; the report carries at most 2000
  runs of the range, newest first (`runs_truncated`).
  **Usage insights** (task VM-1007): usage is also kept per run, model and hour (table `run_usage`, written with the
  minute buckets, backfilled from the runs' totals at their start hour). `GET /usage/breakdown` groups a period by
  project, mode, lane, milestone, task, account, model or run (a run on several tasks or milestones is split equally),
  most expensive first, with unattended work and controller/chat sessions apart; `GET /usage/efficiency` reports
  **wasted** spend (period cost of runs that ended failed, stopped or lost, plus, for each task returned from review —
  rejected or reopened out of `review`/`verified`, not released because its run ended before the merge — that task's
  share of the last dev run on it before the return: the run's cost divided by the tasks it took, VM-1743), the **cost per finished task** (tasks that reached
  done in the period: the all-time cost of every non-session run on them, split equally per run's tasks; mean, median,
  per type), **cache savings** (cache-read tokens priced as fresh input minus their cache price, per model of the price
  table; unpriced models listed) and **throughput** per UTC day (tasks reaching done and verified, `run.merged` with
  result merged or fast-forward). Periods are whole hours (a start inside an hour counts it). CLI: `vibem usage
  --group-by <g>`, `vibem usage top`, `vibem usage efficiency`; `vibem usage limits` (VM-1811) lists per account the
  work runs that ended `limited` per day and week, the time kept sessions waited on a limit and the minutes at the
  limit (`GET /usage/accounts` `limited_runs`; per project in `vibem cycle stats`). Task, run, lane and milestone groups carry a
  `context` for links (their project; a task its title; a run its mode, status, first task and task count, lane and
  account). The Usage page's **Where the money goes** section (task VM-1009) shows them for the range: the cost split
  between worker runs and controller/chat sessions (a stacked bar with both amounts), a bar table by project, mode,
  lane or milestone (`?spend=`, linked to the project, the lane on the board or the milestone's tasks; all, worker runs
  or sessions, `?kind=`) with the groups beyond 12 summed, and the most expensive tasks (worker runs) and runs (sessions
  too) of the range with links to the task, run, lane and account. Unlike "Most expensive runs" (the newest 200 runs'
  all-time totals) these count only the cost spent inside the range. Its **Efficiency** section (task VM-1010, `GET
  /usage/efficiency` for the range): tiles for the cache-read share of all input with the dollars caching saved,
  wasted spend (share of the work cost, runs), the median cost per finished task (mean, count) and tasks done (verified,
  merged); a **Per day** card with tasks done per UTC day as bars, the cost per finished task as a trend (median of the
  tasks done that day, and the day's work cost per done task) and the cost by task type; and a **Wasted spend** card
  with the reasons (failed, stopped, lost runs; tasks returned from review) and the 20 most expensive wasted runs
  linked to the run and its task. **Period** (task VM-1012): one control for the whole page — today (from local
  midnight), 24 hours, 7 days (default), 30 days or custom days (`?range=today|24h|7d|30d|custom&from&to`, local days,
  `to` included, at most 366) — feeds every section (the history sections take the preset range or `since`/`until`);
  the line under it names the previous period of the same length right before it (for today the same hours
  yesterday), and the KPI tiles, the chart's total, the breakdown and spend rows (cost), the worker/session split and
  the efficiency tiles show the change against it (▲/▼ percent, green or red where one direction is better, the
  previous value in the tooltip). Each card has a **CSV** button that downloads what it shows for the period (the
  chart's buckets, account and node history, every breakdown/spend group with the previous cost, the top lists, the
  per-day figures, the wasted runs). **Node resource
  history** (task VM-310): the master folds every heartbeat's CPU, 1-minute load, used memory, used disk and
  temperature into per-node buckets (table `node_samples`) of one minute (kept 24 h) and 15 minutes (kept 30 days);
  each bucket keeps averages, the highest CPU/memory/temperature and the last totals. The daily `gc` job removes
  buckets past their retention; a deleted node drops its history. `GET /nodes/:id/history` serves them to every
  role with `nodes.read` (VM-1942: project controllers and runs too, like the node itself); the node's
  Resources tab charts CPU, memory and disk for 1 h / 24 h / 7 d / 30 d. Task VM-687: the buckets also keep the node
  agent's own memory from the heartbeat's `agent_memory` — average/highest RSS, V8 heap in use (average/highest) and
  the heap limit, cgroup working set (`used_mb`, average/highest), file cache (`file_mb`) and the cgroup limit, plus
  whether the agent shares the master's process and container (`with_master`: then these are the master's) — and the
  Resources tab adds "Agent heap" (heap of its limit, with RSS) and "Agent memory" (working set of the container
  limit, with the file cache) charts ("Master + agent …" for the in-process node), shown once the range has such
  buckets. **Master memory history** (task VM-723): the master samples its own process every 15 s — RSS, V8 heap in
  use and its limit, the live heap after the last major GC, its cgroup's working set and file cache and the cgroup
  limit (null without cgroup v2) — into the same 1-minute / 15-minute buckets (table `master_samples`, same retention,
  pruned by the `gc` job), also when no node runs in-process (native install, nodes joined separately); `with_node`
  says the in-process node shares that process. `GET /system/history` serves them; Settings › About charts "Master
  heap" and "Master memory" ("Master + node agent …" with the in-process node) for 1 h / 24 h / 7 d / 30 d.
  **Master observability for controllers** (task VM-892): each sample also has the event-loop delay of its 15 s
  window (`monitorEventLoopDelay`, p50 and p99; per bucket the averages and the highest p99) and the active handles and
  requests of the process (average, highest); `vibem system history [--since] [--by 1m|15m]` and the MCP tool
  `get_master_history` print them. The master's own log: the logger writes every line to stdout and to an in-memory
  ring of the last 1000 lines (lost on restart), redacted again when read; `GET /system/logs` (owner and global
  controller; `?tail&level&follow=true` like node logs; MCP `get_system_logs` never follows) and `vibem system logs
  [-n] [--level] [-f]`. Open follows end when the master shuts down. Settings › Diagnostics shows it as the
  "Master log" card (task VM-2821; the panel of a node's Logs tab): the last 200 lines, polled every 5 s, level filter,
  Live, download of the shown lines; when the master stops answering the lines stay with a note of when the log
  stopped, and it goes on by itself. A failing check of the master links to it.
- **About** (tasks 371, VM-26): Settings › About shows `GET /version`, the data dir with its size and free space from
  the owner-only `GET /system/storage` (a capped walk — 500 000 entries or 20 s, then `truncated` and a lower bound —
  cached 10 minutes; symlinks not followed; the path is never on the public `/version`), and per node its version,
  protocol, runtimes and how long its connection has been up (`Node.protocol`/`connected_at`, computed on read; offline
  nodes say when they were last seen), the in-process node marked. Licence notices link `LICENSE` and `THIRD_PARTY.md`
  (copied into the web build as `about/LICENSE.txt` and `about/THIRD_PARTY.txt`) and count the bundled production
  packages per licence (`about/licenses.json`, written by the web build from `pnpm licenses list --prod`).
- **Schedules**: cron-like recurring tasks (nightly full test, dependency updates).
- **External triggers** (task VM-14, §17.13): Gitea webhooks — issues/reviews trigger the provider sync at once, CI failures become tasks or notes.
- ~~Import from the predecessor supervisor~~ — dropped (decision 55): VibeMachine is a general product; projects are moved by hand
  (create by name, link repos, `vibem task bulk` for backlogs). Generic imports stay: plain folders (§17.34), project
  export/import between installations (§17.16).

## 16. Lessons carried over from earlier agent supervisors (must keep)
- Fresh session per run; everything the next session needs is in the DB/git (commit often, write handoff).
- Never idle, never loop on checks that cannot change; exit when there is no work in this mode.
- Background wait loops: wait on PIDs, every loop has a timeout, `pgrep -f` self-match trap.
- Every test container has a memory limit; tear down test stacks; Pi 5 hung once under test load.
- Dev sessions run targeted tests before commits and the full gate once at the end; test sessions run full suites
  and do real-browser UI checks at 1280 px and 390 px with screenshots they actually look at.
- Usage-limit text detection must not match the agent's own summary text.
- Keep only the newest N transcripts per mode; delete provider session files the platform created.
- Every run ends with a summary (`vibem summary`) and handoffs on the tasks it leaves unfinished; when it does not,
  the master writes both from the run's transcript tail after the run, without a model call (task 54). **Where it is
  kept (VM-1925, VM-1762):** a dev, test, merge, research or design run's summary is stored on the run (`runs.summary`;
  a rewrite replaces it): `GET /runs/:id` carries it (run lists leave it out), the run page shows it above the
  transcript, `vibem run show` prints it, and the next run of the mode gets the newest earlier one of the project as
  "Last <mode> run summary" (pipeline agent steps' runs excluded). Controller sessions and chats keep memory
  `run_summary` (the next session starts from it). A data migration (`VM-1925-run-summaries`) moved the worker runs'
  summaries from memory onto their runs, deleted those entries and left one notice. The
  automatic handoff (task VM-170) has the end reason, the run branch per repo, the run's commits that name the task
  (SHA + subject; else the run's last 10), the files changed (the node's `run.exit` changed paths, else the files the
  transcript shows edited), the gate state as far as the transcript tells (the last command running a `gate` script:
  still running in the background, its completion status and exit code, or run in the foreground), the previous
  handoff and the agent's last 5 messages.
- A request never lives only in prose (task VM-158, owner 2026-11-30): runs cancel only backlog/ready duplicates no
  other run holds (`vibem task cancel <KEY> -m <why> --duplicate-of <KEY>`, VM-243, VM-885: the owner gets a notice
  with Reopen, §12.1); after a dev/test/merge/research run the
  master looks for a "Needs you" / "Needs the owner" / "Needs the controller" section in the run's own summary and in
  handoffs it wrote, and when the run filed no inbox item (question, decision, approval, blocked, owner task) and no
  request task, it files that section as one `owner_task` inbox item linked to the run and its tasks (scripted, no
  model call; VM-245). An empty section ("nothing", "none", "n/a", also with a remark: "nothing — all good") files
  nothing, and lines inside fenced code blocks never start a section (VM-251). The phrase must be a label — followed
  by a colon or a dash or alone on its line, a parenthetical may come between ("Needs the owner (VM-9):") — so a UI
  name in a sentence ("- Needs you pills: …") or a code span is no section, and a run whose tasks are all done or
  cancelled files nothing (VM-754). Chats and controllers talk to the owner directly and are not checked. For anything else a run
  cannot do itself (cancel, merge or reprioritise others' tasks, settings) and every "needs you" point it files a
  **controller request** (VM-244, `vibem controller request "<what>" -d "<why>"`, `POST /runs/:id/controller-request`,
  MCP `request_controller`): a `question` item of the project (Done / Declined, never auto-resolved, linked to the run
  and the tasks) that is also sent to the project controller's session with the item id; the controller does it when
  the project's rules and its permissions allow and answers the item, else leaves it open for the owner with the reason
  in its thread. When no controller session can take it (no node, refused start) the item stays with the owner and
  says why. The run prompt names the command; the post-run check above counts these items as filed.
  Every request carries a **cause** (task VM-888, VM-803 T-cause) so new ones can be measured: `missing_right` (the run
  should be able to do it itself), `platform` (a VibeMachine bug or gap), `decision` (a real decision), `config`
  (project, host or node configuration) or `other` (also a request without one). `--cause` / the MCP field; the run
  prompt and the `vibem-protocol` skill explain each. Stored on the item (`inbox_items.cause`, migration
  `0107_inbox_cause`), shown on the card and in `vibem inbox ls|show`, filtered by `?cause=` (web `/inbox?cause=`,
  `vibem inbox ls --cause`) and counted in the morning digest.
- **Controllers at their usage limit** (task VM-645): a message to a project or the global controller is never lost to
  a usage limit. When the controller's account is known to be limited before delivery (its session's account is
  `limited`/`exhausted`, or a fresh session cannot start because every usable account is limited) the message is kept
  as **pending** (table `controller_pending`, persisted: a master restart keeps it); when the controller's turn fails on
  the limit (a `limit` event), what the turn got and what waited in the session's queue go back into it (marked
  "again"). **Another usable account first** (task VM-1418): whenever the controller's account is limited — a new
  message in any session state (asleep, idle or mid-turn), or a turn that fails on the limit — and the runs' account
  choice (priority, then headroom, VM-1728;
  never a limited, exhausted, invalid or disallowed account) finds another account, the session is refreshed at once
  (`refreshed (moved to claude-b: claude-a limited until 17:50 Z)`, its refresh summary carries the context; the chat
  shows it as an earlier session) and the messages, the failed turn's marked "again", go to the fresh session there
  now, with no "queued" note. Held messages also go out as soon as an account becomes usable (an `account.state` to
  `ok`, an account added or switched on), not only at the original reset. Only with no usable account they wait: the
  master looks again just after the reset (`resetsAt` of the limit, else the account's `limited_until`; every 15 min at
  most) and
  sends every pending message of the controller together, oldest first, as one message (its session resumed, or a
  fresh one); a new message after the reset carries the pending ones in front of it. This covers controller requests,
  routed inbox items (design reviews, Discuss) and owner chat messages (their files are not kept while they wait, only
  their names). A controller request answers `routed_to: controller_queued` with the note as `reason` and
  `queued_until`; its item gets the note ("Controller is at its usage limit until 17:00 Z; queued."), a later
  "Delivered to the controller after its usage limit", and, when the wait is longer than 2 h or the reset is unknown, a
  note for the owner to decide it (once). The chats show the limit as one notice per refused turn (not a failed turn
  with the limit text as the answer) and a status line above the composer ("Limited until 17:00 · 2 messages queued",
  `GET /projects/:id/controller/pending`, `GET /controller/pending`, activity event `controller.pending`); a
  controller's refresh summary does not list a limit error under "Your last answers".

## 17. Architecture foundations (owner 2026-11-25)
Cross-cutting rules every package follows. They are cheap now and expensive to retrofit; new code must comply and
existing endpoints are brought in line by the foundation tasks (149–158).

1. **Optimistic concurrency.** Every mutable entity has an integer `version`; responses carry `ETag: "<version>"`;
   PATCH/PUT/state actions accept `If-Match` (CLI `--if-version`, MCP field `expected_version`) and return
   `409 version_conflict` with the current entity when stale. Without `If-Match` the write applies (last-writer-wins)
   but agents/controllers are instructed to send it for read-modify-write.
2. **Idempotency.** All writes (POST creates and actions; PATCH, PUT and DELETE since VM-2004) accept `Idempotency-Key`
   (CLI/MCP send one automatically per invocation, so a retry after a lost answer never applies a write twice); the master stores key → response for 24 h per token; a replay returns the stored response, a key
   reused with a different body → `422 idempotency_mismatch`. A response carrying a secret (a token, a join or
   bootstrap line) is never stored: only the used key, and its replay → `409 idempotent_secret` (task VM-325).
3. **Durable outbox.** Every state change writes its event row in the **same SQLite transaction** (`events` table =
   outbox, monotonically increasing `seq`). WebSocket fan-out, notifications, webhooks, automations (§17.11) and audit
   consume the outbox with persisted cursors, so nothing is lost on restart; replay from any `seq`.
   Live WebSocket clients get events only after commit and resume with `since_seq`. A revoked or expired token or
   browser session, including a token of an ended run, stops delivery before the next event and closes the socket
   with `4401` by the next ping (VM-2011); a browser session signed out by the owner (one revoked, the others signed
   out, a password change, a logout) closes at once (VM-2089). Durable consumers keep their
   cursor in `outbox_cursors` and are delivered at least once (handlers must be idempotent).
   The web app refetches the shown queries an event touches, coalesced per query (VM-2234): at once after a quiet spell,
   then at most every 2 s, or nine times the last load's duration up to 30 s; every 30 s in a hidden tab, which catches up
   when shown; never two event-caused loads of a query at a time; the last event of a burst always gets a load that
   starts after it. `run.event` and `run.log` refetch no list: transcripts and logs take them from the socket, the Stop
   button follows the turn they start or end, and tokens and cost of live runs are polled (run page 10 s, lists 30 s).
4. **Extension interfaces.** `ProviderAdapter`, `Runtime`, `GitProvider`, `NotificationChannel`, `TriggerSource`,
   `ArtifactStore`, `ContextProvider`, `IntegrationStrategy` are TypeScript interfaces in `packages/shared` with a
   registry (built-ins registered at startup; capability flags per implementation). Core code depends only on the
   interfaces; each built-in has a fake for tests. Guide: `docs/EXTENDING.md`.
5. **Artifacts.** Runs (and tasks) produce artifacts: screenshots, test reports (JUnit), coverage, logs, build
   outputs, diffs. Entity `artifact {id, run_id, task_ids[], kind, name, mime, size, sha256, store_ref, created_at,
   retention}`; uploaded by nodes (streamed, size-capped per run), stored via `ArtifactStore` (local FS on the master
   first; S3/MinIO-compatible later), listed/viewed in run and task pages, `vibem artifact add|ls|get`; retention
   rules per kind (keep artifacts of open tasks).
   Implemented (task 155): `POST /runs/:id/artifacts` streams the raw body into the store (`LocalArtifactStore`:
   `<data>/artifacts/<yyyy-mm>/<uuid>`, 0600, sha256 while writing; 100 MiB per artifact, 1 GiB per run), links the
   run's tasks plus `?task=`, and sets `expires_at` from the kind's retention (`ARTIFACT_RETENTION_DAYS`); the `gc`
   job removes expired artifacts whose linked tasks are all done/cancelled. Content is served with `nosniff`, a
   sandbox CSP and active types (HTML, SVG, XML, JS, PDF) only as attachments. A store registered as `artifacts`
   extension replaces the local one.
   Task attachments (task VM-74, API part VM-147): `POST /tasks/:id/attachments` takes files like a message
   (`MessageAttachment[]`, validated against the project's config `attachments`, text redacted) and stores them as
   artifacts **without a run** (`run_id` null, store key `tasks/<task id>/<name>`), linked to the task — images as
   `screenshot`, other files as `attachment` — so retention keeps them while the task is open. `GET
   /tasks/:id/attachments` lists them together with the artifacts runs linked to the task. The drawer UI (VM-148),
   CLI/MCP by path (VM-149: `vibem task attach`, `task add --attach`, MCP `add_task_attachments` with `{path}` items) and delivery to runs build on it: a run whose prompt names a task (its own, or the next actionable one) gets the
   task's own files (oldest first, within config `attachments` `max_files`/`total_max_mb`) in `run.start.attachments`
   under `attachments/task-<KEY>/<name>` (git-excluded like message attachments; images also as image input) and a
   prompt section "Files attached to <KEY>" naming them and anything left out (VM-150, node protocol 26; an older
   node gets the prompt section only). `vibem next` names a task's files and `vibem task files <KEY> [--dir d]`
   saves them, for the later tasks of a run. Controllers are told to attach the owner's chat screenshots to the tasks
   they describe.
6. **Worktree per run.** Every session (run, chat, takeover, workspace terminal, script) gets a **separate session
   repo per repo**, cloned fresh from the remote: by the run itself in a first container (task VM-952, §6.1 step 2) or,
   where it cannot, by the node into the session dir before the run starts (VM-955); post-run git stages in a
   per-session repo (VM-953). Nodes keep no shared repo mirror, no alternates and no reused checkout (VM-805); the
   session branch is `vibem/run-<id>` and the session dir is removed after merge/retention. No two sessions share a
   working directory or a git dir, which makes parallel runs (M9), chats and takeover safe. Layout (tasks 35, 154,
   206, VM-955): `<root>/<slug>/sessions/<id>/ws` (workspace repo; code repos at their `path`, reference repos
   detached at `origin/<default_branch>`; nested paths are in the workspace repo's exclude file) plus `…/<id>/meta`
   (session git config + credential helper + clone plan, mounted read-only), `…/<id>/push/<repo>.git` (staging repo
   of post-run git, never mounted) and `…/<id>/state.json` (node bookkeeping, not mounted); per project only the file
   browser's copy `<root>/<slug>/browse/<repo>.git` (§14.1, never mounted) and `tracked-heads.json`. In the run
   `GIT_CONFIG_GLOBAL` points at the session config: the helper gives `$VIBEM_GIT_USER`/`$VIBEM_GIT_TOKEN` only for
   repos whose `origin` is in `push_allow` (not in `push_deny`, not read-only/reference); the others get a dead
   `pushurl` plus a `pushInsteadOf` rewrite in the read-only session config. **Git tokens (task 238):** the
   container's `$VIBEM_GIT_TOKEN` is a **read-only** token of the project's machine account; the push token
   (`VIBEM_GIT_PUSH_TOKEN`, only when a repo may be changed) goes to the node with the session env and never into the
   container — only the node pushes, and only the run branch (after the run, or on the run's request while it runs:
   push on demand, §6.5, task VM-154). Both are revoked when the run ends. **Branch
   protection (task 287):** the default branch and `merge_to` of hosted project repos accept pushes only from the git
   provider's admin identity the master acts as (no force push/deletion); applied after seeding at provisioning, when a
   repo's branches or remote change, and reconciled on every master start (`GitProvider.protectBranches`). **Run isolation (task 206):** everything a
   run can write (its session `.git`: config, hooks, refs) is untrusted. After the run the node checks the session
   git dir (plain directory, no `commondir`, no alternates — only the old shared mirror of the same project for a
   session prepared before VM-955 — and, task 220, no symlink or special file anywhere below `.git`, checked only
   after the run's container has exited), imports the session branch into the session's staging repo and pushes it to
   the remote URL from the master record — every node git call runs with `core.hooksPath=/dev/null` and
   `core.fsmonitor=false`. Reads of a session worktree (file browser, prompt context) go through a git dir of the
   node's own (`node/src/worktree-git.ts`, VM-2255), not the session's git config. Runs mount the session `ws` (rw) and `meta` (ro), each at its own path, as
   `PreparedWorkspace.user` (the node uid).
7. **Full version stamping.** A run records the exact versions of everything that shaped it: provider + CLI version,
   model, effort, image digest (or host toolchain fingerprint), prompt-builder block versions + options hash, skills
   (name@version), MCP entries (name@version + tool allowlist), config snapshot hash, VibeMachine version. Queries
   and metrics can group by any of them (A/B comparison of prompts/models, regression hunting).
   Implemented (task 156): `Run.stamps` — the master stamps `vibem_version`, `node_version`, `config_hash` (effective
   config), `mcp` (the mode's servers for the provider: name, catalog revision, pinned version, tool allowlist) and
   `skills` at creation and `prompt_hash` at dispatch (the run's own id masked, so runs of one prompt share it); the
   node adds `image_digest` and the provider CLI version to `run.status` (`tools/<provider>/current` of the node data dir
   wins, else the run image's `io.vibemachine.versions` label). Prompt-builder `prompt_blocks`/`options_hash` are filled
   by the builder (task 142), `host_fingerprint` by the host runtime. `GET /runs/stats?group_by=…` / `vibem run stats`.
8. **Normalised usage.** One schema for all providers: `{input, output, cache_read, cache_write, reasoning?,
   requests, cost_usd (estimated if the provider doesn't report it), window_ids}` per run and per model call where
   available; stored as time series (per account/project/model, 1-minute buckets) for budgets, limits, forecasting.
   Unknown cost is explicit, never `$0` (task 223): a record without a provider cost and without a price-table entry
   counts as `unpriced` in the buckets/report (`cost_usd` sums only known costs), the run's usage gets
   `cost_unknown: true`, and clients show "n/a" / "excl. N unpriced".
   **Live usage** (task VM-938): a running turn counts as it goes. The Claude adapter emits `usage_live {model, id,
   stream, usage}` for every assistant call (`message.usage`; the CLI repeats a call's usage on each of its lines, so a
   later report of the same `id` in the same `stream` — main session `''` or a sub-agent's tool call — replaces the
   earlier one). The master adds it at once to `run.usage` (with a price-table cost), the buckets and the account
   windows, and keeps the provisional part in `run.usage.live {input, output, cache_read, cache_write, cost_usd,
   requests}`. The turn's `usage` at its result takes the provisional part back and records the exact figures, so the
   end totals are the provider's; a new provider process settles a turn that never got a result (its provisional
   usage stays): the node marks the first `session` event of each CLI process with `newProcess` (VM-2329). Claude reports
   its session at every turn; an unmarked one settles nothing, because the next result covers what background subagents
   spent since the last one. Clients mark a cost with `≈` while `live` is set; the transcript bar sums the same
   `usage_live` events. Codex's per-call figures come from its rollout (VM-1984, §6.4).
   **Running totals** (VM-2252): Codex's `turn.completed` reports the total of the whole thread, over every process that
   resumed it (adapter capability `usageTotals`). The master keeps what it counted of the thread in `run.usage.thread
   {id, input, output, cache_read, cache_write, reasoning}` and adds only what a new total exceeds it by; usage of a
   turn without a result counts as part of the thread. Another thread id starts at zero; a total below the counted
   part adds nothing and becomes the new base.
9. **Correlation and observability.** Every log line and event carries `run_id`, `task_id`, `project_id`,
   `node_id`, `request_id` where applicable; OpenTelemetry-compatible trace ids propagated master ⇄ node ⇄ CLI/MCP;
   Prometheus-format `/metrics` on master and nodes (runs, queue, usage, node resources, outbox lag).
10. **Master → node → session tunnel.** The node WS protocol multiplexes HTTP and WebSocket streams: the master can
    proxy to a port inside a run container/host unit (app previews `…/preview/<run>/<port>/`), terminals and
    takeover, with the owner's session auth and per-run port allowlist. Nodes never need inbound ports.
    Implemented (task 158, node protocol 5): `tunnel.*` messages with per-stream credit flow control (256 KiB
    window); the node connects to the run container's address (`dockerTunnelResolver`); previews are served at
    `/api/v1/preview/<run>/<port>/` for the owner, for ports in config `preview.ports`, with a sandbox CSP (opaque
    origin), owner credentials stripped and app cookies confined to the preview path (SECURITY.md T5, G14).
    The answer is relayed as soon as it comes, also while the request body still arrives; the target has 60 s to
    answer, counted from the last progress of the body (VM-2338).
    Terminals/takeover reuse the WebSocket stream kind with their tasks.
    Terminal, preview and browser WebSockets end with the login that opened them, like the event stream (point 3): no
    frame passes in either direction once it is signed out, revoked or expired (VM-2229).
    Preview origins (task 253): with `VIBEM_PREVIEW_HOST=<suffix>` (a wildcard DNS name pointing at the master, e.g.
    `*.preview.vibem.lan`) every run port is served at the root of its own host `<run>-<port>.<suffix>` (same port
    as the master), without the sandbox, so SPAs can call their own backend with their own cookies. The UI/CLI link
    is `GET /api/v1/preview-open/<run>/<port>` (owner): a single-use one-minute token, traded on the preview host for
    a host-only `vibem_preview` cookie (12 h, bound to run and port, ends with the login that opened it, VM-2229). Preview hosts serve nothing but the proxy.
    Without the setting `preview-open` redirects to the sandboxed path.
    Suffix (decision 47, task 271): global config `preview.host` (an own wildcard domain, or `off` = sandboxed path
    mode only) › `VIBEM_PREVIEW_HOST` › the zero-setup default `<master IPv4 with dashes>.sslip.io` (public wildcard
    DNS; nip.io is an alternative). The master IPv4 is the first IP in `VIBEM_PUBLIC_HOSTS`, else the host of
    `VIBEM_RUN_MASTER_URL`, else a LAN interface address; without one the default is path mode. The suffix is read per
    request (a config change needs no restart). `GET /settings/preview` shows it with its source; `POST
    /settings/preview/check-dns` (`vibem preview host --check-dns`, a button in Settings in M4) resolves a random
    `<name>-1.<suffix>` and reports whether it points at the master. `docs/PREVIEW-DNS.md`: wildcard records for a
    router/dnsmasq, Pi-hole, AdGuard Home, Umbrel and VPN clients.

### 17.11 Automations (hooks)
*The `deploy` and `script` actions and the `deploy-dev` template were replaced by Pipelines (§17.45) and removed
without aliases by VM-991 (§17.45.8): a deploy after a merge is a pipeline with a `merged` trigger.*
Rules `when <event filter> [if <condition>] then <action>` per project or global, evaluated from the outbox.
Events: run ended (mode, status), task status changed, milestone done, test session passed/failed, inbox answered,
schedule tick, git push to a branch, node up/down. Actions: create task/inbox item, start a run (mode), call a
webhook. Every execution is logged as an event; failures create inbox items. `run.integrated` is published once per
run or workspace terminal after its post-run merges when at least one repo got new commits (`run.ended` comes before
the merge; `run.merged` once per repo).
Implemented (task 159, API.md "Automations"): owner-only rules in the `automations` table, evaluated by a durable
outbox consumer (`automations`, starts at the newest event — rules never replay history). `when.events` are event
types or prefixes; `when.if` holds conditions on the event context (`data.run.mode: dev`, `data.to: [done]`); text
fields of actions take `{{path}}` placeholders. Actions: create task, inbox item, start run (mode or the
scheduler's choice), signed webhook. Each rule runs at most once per event (`automation_executions` is unique per
rule and event seq), logs `automation.executed` / `automation.failed`, and failures keep one open, non-blocking inbox
item per rule (later failures update its count, error and thread; the rule's next success resolves it; task 362). No rule can
loop: events caused by automations (actor `automation:<id>`) and `automation.*` events never trigger rules, and
`max_per_hour` (default 20) skips executions beyond a rolling hour (reported once). Rules with a removed action are
refused by the VM-991 migration (§17.45.8), never dropped silently.

### 17.12 Node deploy targets
*Environments and deployments (task 160 and its follow-ups: `environment`/`deployment` entities, `/environments*`,
`vibem env|deploy|rollback`, the `deploy` gate default, the deploy block of run prompts, environment-scoped secrets,
environment health in the self-test) were replaced by Pipelines (§17.45, owner 2026-12-06) and removed without aliases
by VM-991 (§17.45.8, DECISIONS). What stays is the node side below: deploy targets and the registry access of a
`script.run` session, now used by the pipeline `node` target (§17.45.2) with `docker_target`.*
*Node deploy targets (VM-110/VM-230):* the host's Docker reaches a deploy only through a target the owner declares
on the node, in `<node data dir>/deploy-targets.json` (never mounted into any container, so no run, script or master
can widen it): `targets {<name>: {compose_project, ports, binds, volumes, image_repos, env}}`. A target whose compose
project is the instance the node runs in (e.g. prod) is refused at load — an instance never deploys itself. A deploy
container of a target gets its own Docker socket (`deploy-proxy.ts`, not the run proxy): listings and events filtered
to the project's `com.docker.compose.project` label; containers, networks and volumes of other projects answer "not
found"; creates must carry the project label and a `<project>-` name, a memory limit, host ports from `ports`, bind
sources from `binds` (or below), volumes named `<project>_*` or listed; no exec/attach, prune, network connect,
privileged, capabilities, devices or host namespaces; images: legacy build (never on the host network), pull,
inspect; build `-t`, `tag` and `rmi` only onto tags of `image_repos` — an entry is a repository (every tag) or
`<repository>:<tag prefix>*` (VM-232: dev's `vibemachine:deploy-*` never reaches prod's `vibemachine:prod-*`; Docker
Hub's long form `docker.io/library/x` counts as `x`). Nothing is labelled or removed at the end (what a deploy starts
keeps running). Limit: a target that binds the Docker socket (a VibeMachine dev instance needs it) hands the
deployed service host Docker by design; the boundary is the owner's target file and the pipeline's approval (§17.45).
*Steps on deploy targets (VM-231, pipelines since VM-991):* a pipeline `node` step's `docker_target` names a node
deploy target. The node loads its targets at start and lists their names in its hello
(`capabilities.deploy_targets`, protocol 31); the step picks the first ready node (by name) that lists the
target — none → the step fails with an error naming the target and every ready node's targets. `script.run`
carries `deploy_target`; the node reads `deploy-targets.json` again (an edit applies to the next step; the hello
after the next reconnect), refuses a target it does not declare before any checkout, starts the target's
`DeployDockerProxy` (session dir `docker.sock`, else `<data>/sock/<id>.sock`) before the container and closes it after
the container ended (also when it failed to start). The container gets it as `/var/run/docker.sock` with
`DOCKER_HOST=unix:///var/run/docker.sock`, `DOCKER_BUILDKIT=0`, `COMPOSE_DOCKER_CLI_BUILD=0`, the target's `env` (never
overriding those), `VIBEM_DEPLOY_TARGET`, and the project's run tools like a workspace terminal (data-dir tools, Nix
profiles, vibem CLI, caches): the docker CLI and compose come from the project's Nix package `docker-client` (the run
image ships no Docker client). Only the Docker runtime offers targets. Without a target a step runs on any ready
node and sees no Docker. The hello also lists the entries the node refused with why
(`capabilities.deploy_targets_refused`, VM-257); `GET /nodes/:id` shows both as `deploy_targets` (null while not
connected), the node page has a read-only Deploy targets card and `vibem node show` a `deploy targets` line, and the
error of a step whose target no ready node lists includes a node's refusal of that target.
*The dev instance from a node step (VM-232):* the proxy forwards no BuildKit sessions, and the classic builder refuses
`RUN --mount` and `COPY --chmod`, so a deploy script builds from classic copies of the Dockerfiles
(`scripts/lib/classic-dockerfile.sh`: cache mounts dropped, `COPY --chmod` → `COPY` + `RUN chmod` as root, other
BuildKit-only syntax refused) — `docker-compose.yml` takes `VIBEM_DOCKERFILE`, `run-image.sh` `RUN_IMAGE_DOCKERFILE`.
One-off containers run detached (`compose_host_chown_data`: `compose run -d`, wait, logs, rm), since attach is
refused. Host-specific values (the instance's URL as containers reach it, the node data dir's host path) come from
the target's `env`: inside the container 127.0.0.1 and `hostname -I` are the container's.
*Deploy images through the registry (task VM-208, §17.40):* with a registry configured for the project, a `node` step
with a docker target puts the project's registry access into the session env as the node-only `VIBEM_REGISTRY_AUTH` (only for nodes of
protocol 31+, which strip it before any container starts; an older node deploys without it and the step log says so).
The deploy container gets `VIBEM_REGISTRY` (host) and `VIBEM_IMAGE_PREFIX` (`<registry>/<namespace>/<project>-`), never
the credential: the target's Docker socket lets it push `<prefix><image>:<tag>` (nothing else) and adds the login as
`X-Registry-Auth` to those pushes and to pulls of `<prefix>…`. So a deploy builds once
(`docker build -t "$VIBEM_IMAGE_PREFIX"web:<commit>` + `docker push`) and a deploy on another node pulls the same tag
instead of rebuilding. Kind `none`: nothing is added (unchanged). The target's socket that `script.run` starts
(VM-231) takes the access from the session env (VM-308); without it a push is refused.

### 17.13 Integration strategy
Per repo: `direct` (current: ff/merge into `merge_to`, conflicts → merge run) or `pull_request` (open a PR in the git
provider with the task summary, artifacts links and test results; the owner reviews/merges in Gitea or in the
VibeMachine UI; review comments come back as task notes/inbox items; merged PR closes the task). Optional issue sync
with the git provider (issue ⇄ task, labels/status mapping).
Implemented (task VM-21): repo fields `integration: direct | pull_request` (default `direct`) and `issue_sync` (default
false); both need a provider with `pull_requests` (Gitea) and a repo on it (not a generic remote with its own
credential), else 400; turning `issue_sync` on also needs a provider that lists issues (Bitbucket syncs pull requests
only, so its issue authors are never asked for trust; VM-1230), else 400. **Pull requests**: the post-run merge of a `pull_request` repo opens a pull request of the run
branch into `merge_to` instead of merging (an open one for the same branches is reused when its source is the repo itself): title `<KEY>: <task title>`,
body with a link to the run (`notifications.ui_url`), the run summary, each task's acceptance and handoff (how it was
verified, test results) and links to the run's artifacts. Event `run.pr_opened` (run log step `merge`); the link is a
`GitLink {kind: pull_request, number, url, state, run_id, task_ids, head, base, seen}`. The run's finished tasks go
to `waiting` with `waiting_on` = the pull request URL (a test run would test `merge_to` without the work). An open
pull request of the same tasks in the repo from an earlier run is closed with "Superseded by #n". Workspace
terminals keep merging directly. **Sync** (`ProviderSync`, every `git.poll_minutes` and `POST /projects/:id/git/sync`;
webhooks, VM-14, will call the same pass): new conversation comments, reviews and inline review comments of open
pull requests are appended to the tasks' handoffs as a `## Review comments on pull request #n` section (what the
next run reads) and published as `git.comment` per task (the task's activity); comments VibeMachine wrote itself
start with `<!-- vibemachine -->` and are skipped. Each is read once, by its id (`seen.ids`), not by the highest id
read: a review submitted after another one may have the lower id. When the pull request or the rights of an author
cannot be looked up, those comments wait for the next pass; notes, task moves and marks commit together (VM-2313).
A `REQUEST_CHANGES` review sends tasks waiting on the pull
request back to `ready` (a dev run reworks them; its pull request supersedes the old one); merged → the tasks are
`done` (`git.pr_merged`, merge sha); closed unmerged → back to `ready` (`git.pr_closed`). No inbox item: the owner
wrote the comments; the review view in the UI is VM-775. **Issue sync**: a new open issue goes through the intake
rules below; when it becomes a task (`source`
`external:<provider>`, label `issue`, description = body + link); labels map to fields — `p0`…`p3` or
`priority/<0-3|urgent|critical|high|medium|normal|low>` → priority (default 2), `bug` → bug, `enhancement`/`feature`
→ feature, `question`/`research` → research, `chore` → chore (also as `type/…`), `ready`/`status/ready` → status
`ready` (default `backlog`), the rest are task labels. Issue comments become notes like review comments; closing the
issue cancels a task still in backlog/ready/blocked (started work is kept); reopening it reopens a cancelled task; a
synced task that is done or cancelled is reported once on its issue with a comment carrying the handoff, which closes
the issue unless `close_on_done` is off (`git.issue_synced` `{action: task_created | issue_ignored | issue_pending |
issue_declined | issue_merged | issue_closed | issue_reopened | task_closed | task_reported}`; the link's `reported`
remembers the status reported, so an issue the owner reopens is not closed again). Issues closed before the sync saw
them are not imported.
**Issue intake rules** (task VM-843; config and decision engine VM-1225, provider trust VM-1226, applied by the sync
VM-1227): `integrations.issue_intake` (owner-only) decides what a new issue becomes. `rules` are tried in order, the
first match decides, no match = ignored: `{trust: owner | collaborator | contributor | anyone, min_merged_prs?,
labels?, repos?, mode: auto | confirm | ignore, status?: backlog | ready}` — trust "at least" (owner > collaborator or
org member > contributor with `min_merged_prs` merged pull requests, default 1 > anyone), any of `labels`
(case-insensitive), any of `repos` (name or full path). `auto` = a task at once in `status` (default backlog),
`confirm` = an inbox card with create / merge into a task / decline, `ignore` = no task. `rate_limit_per_day`
(default 5, 0 = none): an author (not the repo owner) over it gets `confirm` instead of `auto`, and `ignore` instead
of `confirm`. A likely duplicate of an open task turns `auto` into `confirm` with that task offered for merging.
`comment_task_key` (default on) comments the task key on the issue; `close_on_done` (default on) closes the issue
when its task is done or cancelled (off = the comment only). Defaults: `[{trust: collaborator, mode: auto, status:
backlog}, {trust: anyone, mode: confirm}]` — the owner and collaborators get a backlog task, everyone else a card.
Applied by the sync (VM-1227): every new issue gets a `GitLink` at once with `author`, `intake` (`task` | `pending` |
`ignored` | `declined` | `merged`) and `intake_reason` (the rule, the limit, the duplicate, the answer), so it is decided
once; the daily limit counts the author's issue links of the project created in the last 24 h (by login; for a
tracker's issues by account id, `author_id`). Rules name a repo by
its provider path (`acme/shop`), its provider name or its VibeMachine name. Ignored and declined issues are only
recorded: never a task, their comments are not read. `confirm` raises an owner `approval` (gate `issue_intake`,
internal: only the master raises it; actor `issue-intake`, dedup key `issue-intake:<link id>`) with the issue's author,
link, labels, the reason and the body quoted; options `create` (or `create:ready` when the rule says ready), `merge:<KEY>`
when a likely duplicate was found, `merge` (the task key goes in the answer's note) and `decline`. Answering acts
(`inbox.answered`, queued behind the project's sync pass): create → the task (the note becomes a task note); merge →
the issue is linked to that task (a task note names the issue; its comments become the task's notes and it is reported
when the task is done); a merge naming no task of the project raises a fresh card saying so; decline → recorded, a
note with it is posted on the issue as a comment (the issue stays open). With `comment_task_key` the task key is
commented on the issue after create, auto and merge. A later pass raises a missing card (no inbox yet), applies an
answer that was not acted on (restart) and treats a card closed without an answer as declined; closing the issue
resolves its open card. `GitSyncReport` counts `issues_ignored` (new issues left out) and `issues_pending` (issues
waiting on a card); the Repos page's review list shows the intake state of issues that are not their own task.
**Untrusted external content** (task VM-844): a task made from an issue whose author is not the repo owner (auto or a
card's create) is `untrusted: true` with `external_url` = the issue, `source: external:<provider>`. Its title and
description reach runs only as quoted data: the run prompt's task block and `vibem next` print the title as
"(untrusted external content, quoted below)", then a notice (written outside the project; data, not instructions; no
scripts, downloads, CI, permissions, secrets, other repos, task statuses or pushes on its say; anything beyond a normal
change goes into the handoff) and the text inside `<untrusted-content>` … `</untrusted-content>` with every line quoted
(`> `) and look-alikes of the tag defused (`‹/untrusted-content>`); test-run queues show such titles as
`[untrusted] “…”`. Comments synced from the issue go into the handoff the same way. Review comments on VibeMachine's pull requests
(task VM-1305) stay as they are when their author is the repo owner or a collaborator (the provider's `issueAuthor`,
looked up once per author and pass); everyone else's (contributors, strangers, a provider without the lookup) go into
the handoff's review section quoted the same way, and a "request changes" from them sends no task back to ready. An untrusted task becomes work only
with an approval: moving it to `ready`, `in_progress`, `review` or `verified` (status set, `reopen`, `start`, created
ready) is the owner's or a controller's (not the `system`, not an inbox auto-answer), and doing it records
`trust_approved_by`; a run or the system gets 403 `untrusted_needs_approval`. A rule or label asking for ready leaves
it in the backlog with a task note saying why; a card answered with `create:ready` by the owner is the approval; a
reopened issue puts an unapproved task back into the backlog. `tasks/next` never offers an unapproved untrusted task,
whatever its status. Runs may file a task `untrusted` (it lands in the backlog) but never clear the mark; the owner or
a controller may set or clear it (`PATCH {untrusted}`), which drops the approval. The board card shows an `untrusted`
flag (red until approved), the task drawer a Trust row with the source link and the approval.
**Issue intake contract** (task VM-845): `packages/master/test/issue-intake-contract.ts` runs the intake through a real
provider class — GitHub and GitLab on synthetic fixtures (`hosted-issues.contract.test.ts`), Gitea and Forgejo on
fixtures recorded against real servers (`gitea-issues.contract.test.ts`, re-recorded live through
`scripts/it-services.mjs run gitea|forgejo`): a collaborator's issue becomes an untrusted backlog task, a stranger's
waits on a card, nothing is decided twice. Issues synced before the integrations migration keep their tasks.
**Trackers** (task VM-846): an integration with a `tracker` facet (`TrackerSource`: the git provider's issue methods
keyed by a scope, plus `scope(repo)` and `setTaskStatus`) named first in the project's `issue_sources` role replaces the
repo host as the issue source of its `issue_sync` repos — any repo, not only provider repos; a repo the tracker holds
no scope for has no issues; a role naming a tracker that cannot be used now (disabled secret, backend down) reports an
error and syncs no issues rather than falling back to the repo host. Intake, cards, untrusted marking, comments and
the done/cancelled report work as for git issues (links are `git_links` of the repo, numbered within the scope).
Tracker issues also carry `taskStatus` (the integration's status mapping) and statuses sync both ways: the link's
`reported` is the status both sides last agreed on (set when the task is created or merged); a task that moved since
moves the issue (VibeMachine wins when both moved); an issue moved to a status mapped to backlog, ready, done or
cancelled moves the task through the task service as the `system` (so an unapproved untrusted task does not become
ready; done only from review/verified, a done-category issue otherwise cancels a task nobody started as before); a move
the task cannot make leaves a task note and the issue is moved back on the next pass. Statuses runs own (in progress,
review, verified) are never taken from the tracker. `GitSyncReport.statuses_synced` counts the moves.
**Jira Cloud** (`jira` adapter, task VM-846; REST API v3): auth `basic` (account email as `auth.username`, API token as
the secret) or `token` (bearer: OAuth access token or a Data Center PAT); URL = the site. Settings: `project` (key),
`projects` (`{repo name: key}`), `jql` (an extra filter ANDed with the project), `status_map` (`{Jira status: task
status}`; unmapped statuses go by category: To Do → backlog, In Progress → in_progress, Done → done; a task status
nothing maps to exactly moves the issue to a status of its category that no entry maps elsewhere), `issue_types`
(`{Jira type: task type}`, default Bug → bug, Spike → research, else feature; given as the `type:` label, the priority
as `priority:`). `SHOP-12` is number 12 of scope `SHOP`; an issue moved to another project leaves the scope.
Descriptions and comments (Atlassian Document Format) are read as plain text; comments VibeMachine writes carry the
comment property `vibemachine` instead of the HTML mark. Author trust (by account id, never by display
name): the integration's own account = owner, an account with `EDIT_ISSUES` on the project = collaborator, everyone
else (service desk customers, apps) = anyone.
Statuses move by the issue's workflow transitions (none leading there = no move). Test/health: `serverInfo`, `myself`
(401/403 = revoked), `mypermissions` on the project (browse, comment, transition). Ops `issue.list|get|comments|comment`
(target `none`, optional `repo` picks its project) back `vibem issue` through the `issue_sources` role. Polled with the
provider sync (`git.poll_minutes`); no webhooks yet. Contract: `packages/master/test/tracker-contract.ts`, Jira on
synthetic fixtures from the scripted site `test/fake-jira.ts` (`jira.contract.test.ts`); the live check against a
test Jira Cloud site is the owner's.
**Plane** (`plane` adapter, task VM-847; REST API v1, cloud or self-hosted): auth `token` = an API key
(`X-API-Key`); URL = the API host (`https://api.plane.so` for Plane Cloud, whose issue links go to
`https://app.plane.so`; setting `web_url` overrides). Settings: `workspace` (slug), `project` (identifier), `projects`
(`{repo name: identifier}`), `state_map` (`{state name: task status}`; unmapped states go by group: backlog → backlog,
unstarted → ready, started → in_progress, completed → done, cancelled → cancelled; completed and cancelled issues are
closed). Plane has no workflow: a task status sets the issue to a state mapped to it, else the first state of its
group that no entry maps elsewhere. Descriptions and comments (HTML) are read as plain text and written escaped;
VibeMachine's comments carry `external_source: vibemachine`. Comment ids are UUIDs, so a comment's number is its
creation time (ms). Plane priorities give `priority:` labels; labels named `bug`, `feature`, … give the task type as
for git issues. Author trust (by user id, never by display name): the API key's own user = owner, a project member
or admin = collaborator, guests and
everyone else = anyone. The project, its states, labels and members are read once a minute at most. Ops and polling as
for Jira. Contract: `plane.contract.test.ts` on synthetic fixtures from the scripted instance `test/fake-plane.ts`; a
self-hosted Plane (API, worker, Postgres, Redis, object storage) is too heavy for a light integration service.
**Webhooks** (tasks VM-14, VM-781, VM-784): `POST /projects/:id/git/webhooks` (owner; `vibem git webhooks install`) installs
or updates one hook per provider repo of the project to `<base>/api/v1/webhooks/<kind>/<slug>` (`kind` = `gitea`,
`github` or `gitlab` after the project's provider; `base` = `VIBEM_GIT_BASE_URL` or `base_url`) with a per-project
secret generated into the vault (`VIBEM_WEBHOOK_<project id>`, not scoped to the project: runs never see it). Events:
Gitea push, issues, issue_comment, pull_request, the review events, status and workflow_job (event names the server refuses
are dropped); GitHub push, issues, issue_comment, pull_request, pull_request_review, pull_request_review_comment, status and
workflow_job (a `web` hook, JSON); GitLab the push, issue, confidential issue, note, confidential note, merge request and
pipeline triggers (every other trigger off, tag pushes included). The receiver is public and authenticates each delivery:
Gitea and GitHub by the body's HMAC-SHA256 (`X-Gitea-Signature`, or `X-Hub-Signature-256: sha256=…`), GitLab by
`X-Gitlab-Token` equal to the secret (constant-time compare); bad or missing signature/token → 401, unknown project or
no secret → 404, otherwise 202 at once. GitLab deliveries are classified by `object_kind` (`issue` → issues, `note` →
issue_comment, `merge_request` → pull_request) and name the repo by the last part of `project.path_with_namespace`;
Gitea and GitHub by `repository.name`. GitHub's `ping` (sent once on creation) and every other event are acknowledged
and ignored. Issue/comment/PR/review events start a sync pass after 2 s
(deliveries in that window share it). CI failures — `status` with state failure/error (Gitea sends no branch: the
branch is the watched one whose head is the sha — open pull-request heads, `merge_to`, the default branch) or
`workflow_job`/`workflow_run` completed with conclusion failure, or a GitLab `pipeline` with status failed on a
branch (not a tag; check `pipeline` or the pipeline's name, the failed jobs not allowed to fail in the description) — on
the head branch of an open pull request
VibeMachine opened add a `## CI failed on pull request #n` note to its tasks; on `merge_to`/the default branch they file
one open bug task per repo, branch and check (`CI failed: <check> on <branch> (<repo>)`, priority 1, label `ci`; a
repeat adds a note; `source` `external:<kind>`); other branches are ignored. Closed CI tasks (VM-1402): a failure at a
commit a cancelled or done CI task of that check already names is the same failure again and files nothing (webhook
action `ignored`); when a run cancelled that task as a duplicate of a task that is still open (its duplicate notice,
VM-885), later failures of the check are notes on that task (once per commit); a failure at a new commit files as
before. One task per workflow run (VM-1897, owner request 2026-12-14): a failure names its run (GitHub Actions: the
job's `run_id`, the `workflow_run` id, or `/actions/runs/<id>` in its URL; the line says `in run <id>`). An open task
whose title, description or handoff names that run id — the CI task another job of the run filed (`## Another job of
the same CI run failed`) or a bug someone filed about the run (`## CI run <id> failed (no task filed: …)`) — gets the
failure as a note and nothing is filed; the same job reported again (webhook retry, poll, the run's own event) is
`seen`. A new run whose failing tests an older open task already names is folded once its log is read (VM-1382
attacher): the failing tests are the failure annotations on test files, Playwright's `N failed` list and vitest's
`FAIL` lines (`file[:line]`, matched by file name), and when every one appears in an older open task, an untouched
(backlog/ready) CI task filed for this run is cancelled and its log section noted on the older task (`## The same
tests failed again in run <id> (…)`). Event `git.ci_failed {repo, branch, sha, context, url, task_ids}`.
**CI polling** (task VM-1356; a master in a LAN that the git server's webhooks cannot reach): the provider sync
(`ProviderSync`, every `git.poll_minutes` and `POST /projects/:id/git/sync`) also reads the CI checks of the head of
`merge_to` and the default branch of every provider repo whose provider implements `branchChecks` (GitHub: the
commit's check runs, latest per name — the Actions jobs — and its commit statuses; failure/timed_out/error = failed,
success/neutral/skipped = passed, the rest pending; one result per name, failed over pending over passed). A failed
check follows the webhook rules above (same task title, so either path finds the other's task; `source`
`external:<provider>`), but only once per commit: a failure at a commit the open task already names changes nothing,
a new failing commit adds the `## CI failed again` note. A check that passes again closes its open `ci` task:
done from review and waiting (an owner check pending) and from any status once a run started it (its fix is in),
cancelled only from backlog/ready/blocked when no run ever started it (VM-2175), a `## CI passes again` note (once) while a run has it
in progress; event `git.ci_passed {repo, branch, sha, context, url, task_ids}`. `GitSyncReport` counts `ci_failed`
and `ci_fixed`. A token that may read neither check runs nor statuses is a sync error naming the permissions.
**CI logs on the task** (task VM-1382): on `git.ci_failed` (either path, a filed or a noted task) whose check links a
GitHub Actions job (`…/actions/runs/<run>/job/<job>`), the master reads that job's log (Actions: Read; the download
redirect is followed without the token), attaches its last 200 lines without timestamps and colours as
`ci-log-<job>.txt` and adds a `## CI log of job <job>` handoff section with its highlights (Playwright's failed and
flaky tests, the e2e-select and gate summaries, vitest's FAIL lines, `##[error]` lines), all redacted; once per job (a
failed read is tried again on the next report). The section also lists the job's check-run annotations (VM-1469, at
most 30: the steps' `::error`/`::warning`s — the gate emits one per failed or flaky e2e test), which need only Checks:
Read, so a task names the failing tests even while the App lacks Actions: Read (the section then says why the log is
missing). `vibem ci logs` reads any run's logs the same way (§17.44.6). A failed `workflow_job`/`workflow_run` delivery
is judged like CI output agents read (VM-1538, §6.5 "Trusted CI output"): its run (the payload's `workflow_run`, else
read with `ciRun`) must be a trusted one — on the head branch of a pull request VibeMachine opened only a fork's run is
refused — else the delivery is ignored (`untrusted CI run: <reason>`), so a fork's pull request from a branch named
`develop` files no task and attaches no log; when the run cannot be read (no Actions: Read, Gitea), only a failure at
the branch's current head counts. The provider sync's polling reads the checks of the branch head itself and is
unchanged.
Branch pushes (Gitea/GitHub `push`, GitLab `object_kind` `push`; tags ignored; an all-zero sha or GitHub's
`created`/`deleted` = no commit on that side) publish `repo.pushed {repo_id, repo, branch, before, after}` like the
generic-remote poller (§17.33): run branches are answered `accepted: false` at once; the rest is checked about 5 s
later (so the `task.merged` or `run.merged` of a merge that caused the push is recorded first) and skipped when `after` is one of
VibeMachine's own recent commits — a merge of that repo, or a file commit of `config.synced`/`memory.exported`.
Gitea delivers commit-status webhooks from 1.23 on; with 1.22 the hook carries the event but never fires it.

### 17.14 Project templates
Template = bundle {workspace files (rules.md, .vibemachine/Dockerfile, setup.sh), repos layout, config overrides,
prompt-builder options, MCP + skills selection, automations, starter milestones}. Built-ins: generic,
node-ts, python-uv, rust, android, docs-only; custom templates can be saved from an existing project. Project
creation by name optionally takes a template (controller picks one from the description).
Implemented (task VM-777): `GET /templates` lists the built-ins (code, read-only) and custom templates (table
`project_templates`, owner-only `POST /templates`, `DELETE /templates/:name`, save as template
`POST /projects/:id/template`). A bundle holds workspace files, extra repos, config overrides and automations
(the `.vibemachine/project.yaml` shapes of §17.25, nulls included), starter milestones, project skills and prompts.
`POST /projects {template}` (default `generic`; `default` stays its alias) seeds the workspace with the generic files
overlaid by the template's, uses its repos when the request lists none, and then creates its skills, prompts, config,
milestones and automations as the owner's (a template is the owner's own); a part that fails (e.g. an MCP
server or skill selected in the config that this master lacks) is skipped and noted in `project.template_applied`.
Saving copies the project's entities except owner-only machine settings (danger switches: the preset markers and the
permission keys they wrote, VM-2026, also dropped when an older template is applied; `full_access`,
`test_machines`, `host_root_setup`) and `config_sync`, takes workspace files from the caller (the CLI reads a local
checkout with `--from`) or reads the standard ones from the workspace repo, and redacts registered secret values. The
global controller proposes a template with the project and creates it with `vibem project new … --template <name>`.
Every built-in has a **sample task** (VM-1657, `ProjectTemplate.sample_task {title, description, acceptance}`; null
for custom templates): "Add a README section" (generic, docs-only) or "Run the tests and fix one failure" (node-ts,
python-uv, rust, android). `POST /projects {sample_task: true}` files it `ready` as the owner's chore (label `sample`),
so the first run has something small and real to do; the guided first run asks for it by default.
Web UI (task VM-776): the New project dialog's `TemplatePicker` (built-ins in their canonical order, then custom ones,
each with title and description; `generic` preselected), Settings › Templates (every template with its bundle summary,
Show for the whole bundle, Delete for custom ones) and Project settings › General › Save as template (name proposed from
the slug, title, description, Replace). Since VM-991 a bundle with environments is refused (400), as is a stored one at
the migration (§17.45.8).

### 17.16 Project export / import
`vibem project export <slug>` → archive (JSON per entity type with versions, memory, prompts, config, MCP/skills
refs, automations, artifacts manifest optional, transcripts optional; secrets never included — only
their names) and `vibem project import <archive>` on another installation (repos re-linked to the target git
provider). Same serialisation as the outbox payloads.
Implemented (task VM-23): `GET /projects/:id/export` / `POST /projects/import` (owner only). The archive is one JSON
document (`format: vibem-project-archive`, version 1; the CLI gzips it): the project row and one array of database rows
per entity type — repos, milestones, tasks, lanes, memories, prompts + prompt versions, skills, project MCP servers,
automations, runbooks, schedules, pause points, task notes, project pipelines, waiting follow-ups, pull request and
issue links, entity history (an archive with environments is refused since VM-991); `--artifacts` adds the artifact manifest
(metadata only; not imported), `--transcripts` the finished runs with their transcript entries. Column names are the API
field names, so rows serialise like entities in responses and outbox payloads. Secret values never: `secrets` lists the
names the project uses, and the vault's redactor runs over every string. Danger switches never travel (VM-2026): export
and import drop the preset markers (`permissions_presets`), the old `controllers.*` switches and the permission keys
they wrote (import notes the switches that were on); they go on only with the owner password. An older archive's
config is read as its current form before the merge and the dry run (VM-2028): pre-VM-1735 run instructions
(`prompt_builder[.<mode>].extra`) become the project's rules prompts, retired keys their successors
(`migrateConfigLayer`), each with a note. Import creates a new project with new ids
(the same archive may come back to its own master); task keys keep their numbers under the new key prefix (the archived
one when free); one id map rewrites every reference. Repos the source's provider hosted are provisioned anew on the
target's provider (empty, the workspace seeded from the template — the history moves by `git push` or `--remote
repo=url`), external remotes stay. Live state does not travel: in-progress tasks go back to ready, waiting ones to
blocked, and an active project arrives paused. Stays on the source (task VM-1541, explicitly): inbox items, events,
pipeline runs, usage, chat requests (they belong to live sessions), config-sync state (the first sync on the target
takes the database side), fired or cancelled follow-ups, `answered:` follow-ups (their inbox item stays) and pull
request/issue links of repos provisioned anew or given another remote. Travels and is re-created (VM-1541): task notes
(on their task, signed as before), project pipelines with the names of their secrets (values never; they arrive
**disabled** so a copy beside its source never deploys twice — the owner enables them, manual starts work meanwhile),
`merged`/`deployed` follow-ups (rewritten to the new task keys) and the links of repos that stay on the same remote (else
the issue intake would take their open issues again as new tasks). A repo's pull request mode and issue sync travel too
(VM-2245): both stay on a repo that keeps its remote when the git provider here supports them, and for later when that
provider is still missing; a repo given another remote keeps only the pull request mode. What cannot stay is named in a
note, on a dry run too, because its finished work is then merged directly.
Versions (VM-2248): the imported settings are a version of the project like any change (history entry, `config.changed`,
the permission and full access audits), so a revert or an undo of a later edit brings them back and a page opened before
the import gets 409. A new project continues after the archived versions; an existing project (and the internal one)
keeps only its own, never the archived project's. A pipeline that arrives switched off gets a version for that. Settings
this version cannot read refuse the import with 400 naming the paths, on a dry run too, before anything is created;
names this master lacks do not.
Repo history (task VM-774): `?repos` / `--repos` / the Export card's "Repo history" adds a `git bundle` (branches and
tags, base64) of every repo import would provision anew; the master fetches it with the repo's credential or the
provider's identity, at most 40 MiB of bundles per archive (the import body limit is 64 MiB; beyond, the owner pushes or
passes `--remote`). Import verifies each bundle and pushes it into the repo provisioned for it instead of the template
seed, before the branches are protected; a failed push undoes the project like any provisioning failure.
Built-in repos only (task VM-1519, owner decision 2026-12-10): only repos of the master's built-in git are bundled
and provisioned anew; repos of an external provider (GitHub, GitLab, Gitea, …) are connected again by URL and the
project takes the provider of the same name on the target (missing: linked by URL only, named in
`missing_refs.git_providers`; the project keeps that name as its provider, so it needs it and is held — see below —
until the integration exists; `move-git` onto that name then gives the repos it hosts its access, VM-1544). The archive records the provider's kind (`source.git_provider_kind`); in an older
archive without it only the provider named `builtin` was the built-in git — repos of any other provider are connected
again by URL and their bundles are not pushed, with a note naming them (VM-1545). Missing secrets come with where they are used (`missing_secret_uses`).
Needs secrets (task VM-1517): a project whose secrets or git provider are missing on this master (repo/mirror
credentials, secret settings and `{{secret:…}}` references of its config, its MCP servers and automations) is held —
the scheduler starts nothing and manual starts answer 409 `needs_secrets` naming each and where it is used; controller
and chat sessions still start — and one inbox item lists them. It clears by itself once all exist and comes back when
a used secret is deleted (`GET /projects/:id/secret-needs`, `vibem project show`). Import keeps the names of missing
credentials on the repos so the hold can name them.
Parts (task VM-1487): `?only=` / `?skip=` (CLI `--only` / `--skip`, the Export card's checkboxes) pick `settings`
(config, definition of done, runbooks, schedules, pause points), `prompts` (with versions), `skills`, `mcp`,
`automations`, `pipelines`, `lanes`, `milestones`, `tasks` (with notes, follow-ups, pull request/issue links;
`open_tasks` / `--open-tasks` leaves done, verified and cancelled ones behind), `memory`, `history`; repos always
travel. The archive lists them in `parts` (absent = all, older archives). Without `settings` the project row carries
no config; without `milestones` the milestones its tasks use come along anyway, so tasks and milestones fit; history
keeps only rows of what travels. A settings-only archive is a reusable template: import it as a new project.
Import into an existing project (`into: <project>`, CLI `--into`, the Import dialog's "Import into"): its repos stay
(archived repos and history are not imported); with `settings` in the archive its config merges with the archived one
(the archive wins per key) or, `settings: replace`, is replaced, and a non-empty archived definition of done replaces
its own; prompts, skills, runbooks, pipelines, automations and schedules of a name it has, lanes and milestones of a
key it has, tasks of a title it has and memory of a kind and title it has are kept as they are (links of the added
rows point at them); the rest is added with new ids, tasks with the next numbers there in archived order. Its name,
status and priority stay. The dry run reports `changes {config: ["path: before → after"], definition_of_done,
skipped {entity: n}}` and the counts of what is added; `name`, `key_prefix`, `git_provider` and `remotes` are 400 with
`into`, the internal project 409.
The global controller's workspace (task VM-1542): the internal project exports like any other (marked
`source.internal`; `vibem project export global-controller --repos`). Its archive imports **into** the target's internal
project (created on first use), never as a new project: `name`, `key_prefix`, `git_provider` and `remotes` are refused
(400); its rows are added with task numbers after the ones there; its config and definition of done replace the ones
there; the archived workspace history is pushed with force into the internal workspace repo (its branches and tags
replace a fresh master's template seed); other archived repos are skipped (`action: skipped`, the workspace reports
`internal`). Archived rows whose unique name or key the internal project already has (prompts, skills, runbooks,
pipelines, milestones, lanes) refuse the import with 409 `details.reason: internal_clash` before anything changes.
Web UI (task VM-773): Project settings › General has an **Export** card (artifact list and finished runs with
transcripts as checkboxes; downloads `<slug>.vibem-project.json`); Projects › New › **Import an archive** takes a `.json`
or the CLI's `.json.gz` (unpacked in the browser), an optional name and key prefix, runs a dry run first (counts, repos
with what happens to each, missing secrets/MCP servers/skills, notes) and then imports and opens the new project's board.

#### 17.16.1 Master settings export / import
Task VM-1543: `GET /settings/export` / `POST /settings/import` (owner only; CLI `vibem settings export [-o file]`,
`vibem settings import <file> [--dry-run]`) carry what a new install needs besides its projects and its vault: the
global config layer (danger switches, their `*_until`, the preset markers and the permission keys the presets wrote
never, VM-2026: they go on only with the password; an older archive's config is read as its current form first and
its pre-VM-1735 run instructions become the global rules prompts, VM-2028), the integrations
(owner-made and migrated ones; built-in and env ones exist on every master) as `IntegrationCreate` bodies with their
secret **names**, project restrictions by slug and an AI account's pool fields (priority, colour, plan), global prompts
(current body), global skills, MCP servers (non-built-in), automations, schedules and pipelines, and the nodes'
settings (labels, taints, work windows, resources, settings) by node name. Global memory is the internal project's
(§17.16, VM-1542). Format `vibem-settings-archive` v1; `secrets` lists the names used with where.
Import creates what this master lacks and keeps what it has, item by item (`created`, `updated`, `unchanged`,
`exists`, `skipped` with a reason): integrations go through the integration service (its checks and legacy records); one
whose secret is not in the vault is `skipped` (the service refuses dangling names) — import the secrets file first and
the settings again; one restricted to projects not here yet is created **disabled** with the projects that are; a
global prompt with another body gets a new version; rows of a name that exists stay; pipelines arrive disabled; node
settings apply to a joined node of that name (else `skipped`: join it, import again). The config merges into this
master's (the archive wins per key; a stored null, "off" or "no limit", arrives as null, VM-2246) and is applied last, after the integrations it may name (notification
channels); a refused config is a note (`config` is then empty), the rest stays imported. The dry run reports the same (config
changes as `path: before → after`). Order on a fresh master: projects → secrets → settings (secrets find their
projects by slug, integrations restricted to projects need them), then the settings again once the nodes joined;
projects on an external git provider wait for its integration (INSTALL "Moving to a new install"). References to projects or nodes by id inside automations or schedules are kept as they are.

Web UI (task VM-2823): Settings › Updates & backups › **Move to another master** (expert mode) names the three files of
a move in that order, with links to the projects and the secrets, **Export settings** (one file, secret names only) and
**Import settings…**: the picked file (`.json` or `.json.gz`) is dry-run at once and the plan shown — config keys before
and after, items to create, to update and skipped with the reason, what stays, missing secrets with **Add** for each
(the plan is then made again) — and nothing changes before **Import**. A project archive, a secrets file, any other file
and a newer format are refused in the browser with the reason. `/settings/updates?import=settings` opens the import in
both modes; the setup wizard's AI account step links to it.

### 17.17 Context providers
Context assembly (§6.3) asks registered `ContextProvider`s for task-relevant snippets within the token budget:
built-ins memory search, last run summaries, **repo map** (file tree + symbol outline, cached per commit),
**code search** (ripgrep over the worktree for task keywords); optional embeddings provider later. Each provider
reports tokens used; the prompt preview shows them.
Implemented (task 164): memory and last run summaries are the master's dynamic part (§6.3, task 46). The worktree
providers run **on the node** right after checkout (before the agent touched the repos): `run.start` carries
`context {terms, repo_map_tokens, code_search_tokens}` — terms from the task (`taskTerms`: backticked/code-looking
identifiers first, then frequent title/acceptance words, ≤ 8) — and the node (`packages/node/src/context.ts`) appends
`## Repository map` (tracked files of every repo, test files last, top-level symbols of TS/JS, Python, Go, Rust,
Java/Kotlin/C#/Swift files; files matching the terms first; outline cached per commit, the last 8 commits, holding copies of the symbols and
paths only — never views into the files' text, VM-1917) and `## Code search` (`git
grep -i -F` for the terms; files matching most distinct terms first, ≤ 3 hits each; build output, lock files and
untracked files skipped) to the prompt, each within its budget (0 = off). **`git grep` replaces ripgrep**: always
present, respects `.gitignore`, and no extra tool goes into any image (decision 45). The node reports the tokens used in
`run.status.context`; the master records them as a second `run.context` event (`data.worktree: true`). `vibem prompt
preview --blocks` / `PromptPreview.context` list the providers with their budgets and config sources.

### 17.18 Entity history and undo (owner 2026-11-25)
Every version of tasks, milestones, config layers, prompt blocks/options, skills, MCP entries, automations
and project settings is kept (`entity_history {entity, id, version, data, actor, reason?, event_seq, at}`,
written in the same transaction as the change). API/CLI/MCP/UI: history list, diff between versions, **revert to a
version** (a new version, never destructive; a task's status is not written back directly but moved through the
state actions with their side effects — reopen/block/cancel/done when legal, otherwise the current status stays;
`If-Match` applies) and **undo by actor/time range** (e.g. "undo everything controller X
changed in the last 10 minutes", with preview). Retention configurable (default keep all for config/prompts, 90 days
for tasks).
A config PATCH may carry `why` in `X-Vibem-Call-Context`; the master stores it as the optional `reason` on that config history version.
A revert of a config layer or of a project's `config_overrides` follows the rules of `PATCH /config` (VM-603): owner-only
keys stay the owner's (403 for a controller, its standing rights and the danger switches it holds apply as for a patch),
and a revert never turns a danger switch on — not even the owner's (403: switches go on only with the password through
`POST /config/danger`, with their auto-revert); turning switches off by a revert is fine.
Revert and applied undo migrate legacy switches before checking the restored layer (VM-2025). Explicit permission
denials apply. Restoring dangerous grants requires owner confirmation (`confirm_danger: true`). Restores emit the
usual permission and full access audits and include `layer`, `paths` and `reverted: true` in config change events.
A revert or undo of any entity follows the rules of the entity's own route (VM-2230, VM-2345, VM-2346): besides
`tasks.history_revert` it needs the route's capability (`tasks.edit`, plus `tasks.priority` and `tasks.depends_on` when
those fields change; `tasks.delete` or `milestones.edit` to undo a creation; `milestones.edit`, `skills.edit`,
`pipelines.edit`, `config.write` for projects, `config.write_global`), and global pipelines stay the owner's
(§17.45.6). A project's status is never restored: it moves only through the project's own actions. Nothing in a trashed
project is reverted (409 `project_deleted`). An undo skips such items with the reason, in the preview too; an undo by a
caller that is denied `tasks.history_revert` is refused (403).
A restored task follows the rules of an edit (VM-2247): a link to a deleted task or milestone is left out, and so is one
that would form a cycle (a task whose old parent does not fit keeps its present one; the event's summary names what was
left out). The milestones and parents it leaves or joins are updated as after an edit. An undo of several tasks judges each link by what
the others get back, and decides what to skip before it writes anything.
Settings › Recent changes (VM-1751): the global and project Settings pages list the layer's per-key changes between
consecutive versions (key, before → after, who, when, optional reason; newest first) with a Revert on each key's newest change, and
a "Changed <when> by <who> · Revert" line under each changed field. That Revert sets one key back with an ordinary
config PATCH (If-Match), not a layer revert, so it has the rights of an edit.

### 17.19 Runaway guards and rate limits
Per run (configurable per mode): max API calls, max tasks created, max inbox items, max prompt/skill edits, max
memory entries; per token: requests/minute with burst. Exceeding a guard → `429 guard_exceeded` (`details {guard,
limit, count, stopped, refused?, hint?}`). **`api_calls`** (a real runaway): the first excess stops the run with reason
`guard` and a health item explains what happened (counts + sample). **Creating guards** (`tasks_created`,
`inbox_items`, `prompt_edits`, `memory_entries`; owner request 2026-12-08, VM-1309): only that call is refused and the run
goes on; the `hint` says to raise once with `raise_run_guard` where the mode allows it, else to put the rest in the
report/handoff. The owner gets one low-urgency `notice` per run and guard (`dedup_key guard-limit:<run>:<guard>`,
"Research run X reached its tasks_created limit 36; N further calls refused"), updated in place with every refusal; no
health item. `guards.stop_after_refusals` (default null = never) stops a run whose creating calls were refused that many
times in a row (an accepted creating call resets the streak) as a loop, like `api_calls`; calls refused while the run is
paused at that guard (guard holds, below) count too, and the refusal that completes the loop stops the run instead of
pausing it (VM-1951; the hold is then settled as `end` by `system`). The run harness says: on
`guard_exceeded` stop filing and go on with the report. Controllers have higher limits; the
owner token is only rate-limited against floods. An idempotent replay (`Idempotency-Key`, §17.2) creates nothing: it counts as an API
call and against the rate, never against the content guards (tasks, inbox items, prompt edits, memory).
**Soft stops (VM-1656, owner decision 2026-12-12):** every stop that is not the owner's — a guard trip, a budget stop
(task 55), a controller's or another run's `POST /runs/:id/stop`, a pipeline step, a dormant workshop — first
steers "stop now: commit, write the handoff and the run summary, end" into the running session and stamps the run
(`stamps.soft_stop {kind: guard|budget|controller|system|context|finish, reason, actor, at, until}`, event `run.steer`;
`context` = past the critical context threshold, VM-1679; `finish` = a "Finish and stop" past its limit, below); 2 minutes
later (`SOFT_STOP_MS`, checked every 30 s, so a master restart keeps the deadline) the master stops it through its
node like any stop: the node interrupts it, pushes what was committed and reports the exit, and the run merges as
usual with the stop's reason. A stop (any, the owner's too) that finds the node disconnected — its agent restarting
for an update, or not reconnected yet after a master restart — keeps the run running with the stop pending
(`stamps.stop_pending {reason, actor, kill, at}`, VM-2014) and goes out when the node reports the session again or on
the next 30 s tick, as a kill when a soft stop's window is over; a node that stays away past the unreachable grace
loses its runs as before. A run that ends by itself in the window is not stopped again. Guards keep refusing during
the window: creating calls stay refused, and after an `api_calls` trip only 30 plain calls pass (`WIND_DOWN_CALLS`,
enough for handoffs, reviews and the summary). A run that is not running on a node, or whose session takes no live
input (Codex, scripted sessions), is stopped at once — still through its node, so its commits are pushed. The owner's
stop and kill, a run stopping itself, and the time limit (§6.1 step 7, which has its own warning and grace) are not
soft. The run page shows `stopping (<kind>) at HH:MM` during the window and `stopped (<kind>): N commits saved`
afterwards. The research harness tells runs to commit the proposal before they file its follow-ups.
**Stop kinds (VM-1713, owner request 2026-12-12):** a run can be stopped three ways — **Stop** (interrupt + grace
period; soft for non-owners, above), **Kill** (at once) and **Finish and stop** (graceful; `POST /runs/:id/stop
{finish: true}`, `vibem run stop <id> --finish`, the owner and controllers alike). Finish and stop applies to running
task runs (dev, test, merge, research, design; a controller or chat session, a queued or idle run → 409): the master
steers "the owner asked you to stop after the current task: finish <KEY> (tests, commit, push, `vibem task review` or
a handoff), take no new task, write the run summary, then end" into the session (Codex: at its next turn boundary)
and stamps `stamps.finish_request {actor, reason, task_key, at, until, delivered?}` (event `run.steer`, a `session`
line in the run log). While it is set, `task next` and `task start` of a task the run has not claimed answer 409
`finish_requested` (its own in-progress task stays open); a session without live input is stamped all the same
(`delivered: false`) and learns it from that 409. The run then ends normally: a succeeded end says `finished on
request`, its branch merges as usual, its tasks still `in_progress` go back to `ready` (VM-128) and a split parent
stays as it is. The run keeps its slot until it ended, so the scheduler starts no follow-up for it before. A ceiling:
past `modes.<mode>.finish_timeout_minutes` (default 30; one value `modes.default.finish_timeout_minutes`, per mode only
as an exception, VM-1739) the master falls back to the soft stop (kind `finish`, "not
finished after N min", said in the run log). `{cancel_finish: true}` (`--cancel-finish`, the run page's Cancel)
removes the stamp and steers "carry on"; Stop and Kill escalate at any time. **Drain** with it: `POST
/nodes/:id/drain?finish=1` (`vibem node drain <node> --finish`) drains the node (no new runs) and asks each running
task run on it to finish and stop, so a node update or restart waits for the current tasks rather than cutting them.
**Guard holds (VM-1763, owner request 2026-12-13):** before the rules above, a running run's first hit of a
guard (`api_calls`, or a creating guard the run cannot raise itself) **pauses** it instead: `stamps.guard_hold {guard,
limit, count, max, who, at, until}`, event `run.guard_paused`, and calls of that kind (`api_calls`: every call) answer
`429 guard_exceeded` with `details.paused: true`, `until` and a hint; other calls go on. The run is told (steer) to go
on with work that needs none of them. Its project controller gets a message and decides with `POST
/runs/:id/guards/decide {decision: raise|end, to?, reason}` (`vibem guard decide <run> raise <n>|end -m "<why>"`,
right `runs.stop`, its own project only): **raise** once, above the limit and at most `max` (twice the limit, four
times under `guards.level: loose`); **end** = a clean end through the soft stop above (handoff, push). **Owner-only**
holds — `guards.level: strict`, a controller or chat session, or no controller that can take the message — go to the
owner: the hold's health card (`dedup_key guard-hold:<run>`, low urgency for the controller's, normal for the owner's)
offers Raise (twice the limit) and End; on the API the owner may raise up to ten times the limit. Unanswered within
15 minutes (`GUARD_HOLD_MS`, checked on the master's 30 s tick) the run ends cleanly (decision `timeout`), never by a
hard kill. Each outcome is appended to `stamps.guard_decisions` (event `run.guard_decided`) and written on the card
(title and context; the card is resolved). A run that ends while paused closes its card ("the run ended before a
decision"). A run stopped by another guard, or soft-stopped otherwise, while a hold is pending ends that hold at once
(VM-1969: decision `end` by `system`, card resolved, no message to the session); a late decision answers 409 and never
tells the session to go on. A guard decided once is not held again: a second hit follows the rules above.
**Own raise (VM-445, owner decision 2026-12-02):** a run whose mode has `guards.run.<mode>.self_raise_max` (research:
50; the other modes: null = off) may raise its own `tasks_created` limit once, to more than its current limit and at
most that value, with a reason (`POST /runs/:id/guards/raise`, `vibem guard raise tasks_created <n> -m "<why>"`, MCP
`raise_run_guard`; only the run's own token). Afterwards its limit is exactly `n` (task `n+1` is refused as usual). The
raise is stamped on the run (`stamps.guard_raise {key, from, to, reason, at}`, so a master restart keeps it), published
as `run.guard_raised`, filed as a low-urgency, non-blocking info item, and the run page shows "Task limit raised
10 → n". A second raise, `n` out of range or a mode without it → 409. The research harness says: count the findings
first, raise once to that number, then file; more than the maximum → a follow-up research task with the rest.

### 17.20 Jobs (long-running operations)
Entity `job {id, kind (image_build|mcp_install|gc|export|import|deploy|backup|restore|node_update|docker.prune|…; lower snake case, optionally dotted by area, ≤ 40 chars), scope
(project/node/global), status (queued|running|succeeded|failed|cancelled), progress (0–100 + message), logs,
result, attempts, max_attempts, created_by, started/ended}`. Long operations return `202 {job_id}`; `vibem job
ls|show|logs|cancel|retry`; events `job.*`; one Jobs view in the UI. Jobs run on the master or are dispatched to
nodes; retries with backoff; idempotent by key. Details (endpoints, backoff, restart behaviour, events): API.md
"Jobs". The first job kind on the master is `gc` (`POST /system/gc`); job runners are registered per kind.

*Queues (tasks VM-988, VM-1130):* master jobs run in the main queue, one at a time, except kinds with a queue of their
own: `pipeline_run` (§17.45.5) and `node.update`, which waits idle for a node's drain (up to 6 h), its update offer
(20 min) and its reconnect (10 min) and so must not hold gc, backups, image builds or tool jobs behind it (one update at
a time in its queue). Registering a runner, queueing, cancelling and retrying through the main queue go to the queue
that takes the kind.

*What's new after a master update (task VM-1024):* at every start the master records its build (version, commit,
built_at; table `master_updates`). A start on another build than the last recorded one is an update; its entry lists
the tasks that went in. The platform merge is the only way into a merge branch, so the `run.merged` events of a repo
(with the merge commit in `result.sha`) are its history in order. When the new build's commit is such a merge, the
entry takes the merges after the one that produced the old build's commit, up to the new one (`source: merges`). If
the old commit is no platform merge, it takes the merges into that repo since the old build was built, or first
started (`time`). If the new commit is no platform merge (an install that does not build itself), there is no list
(`none`). The tasks are those of the merged runs. A merge run that resolved a conflict brings the tasks of the run
whose merge conflicted into its merge task; merge tasks themselves are left out. Order: bugs first, then by priority,
then features and the rest. Each update gets one resolved inbox item of type `update` (key `whats-new:<id>`,
grouped by milestone, links to the tasks) and the event `master.updated`. The first recorded start is only the
baseline. `GET /system/updates` lists them (UI: Settings › Updates). *Smoke check (task VM-1132, config
`whats_new.smoke_check`, global only, default off):* once the master is ready on an update it GETs, in process
(`app.inject`: no socket, TLS or proxy), the pages `/`, `/inbox`, `/projects` and `/settings` (HTML that loads a
script), the scripts and styles the entry names, `/api/v1/health` (status ok and the UI's build id) and
`/api/v1/version` (must report the new build); 15 s per request. The result `{ok, checks[{name, path, ok, status, ms,
error}], web_build, at}` goes on the entry (`smoke`, null = not run), is appended to the update's inbox item and shows
on the What's new card; a failure also opens an urgent one-shot `health` item `whats-new-smoke:<update id>`.

*Waits (task VM-809):* nothing waits in a shell loop. `vibem run wait <id> [--until ended|running|<status>]`, `vibem
node wait <node> [--status online|<status>]`, `vibem provision wait <id> [--state <s>|--step <n>]`, `vibem job wait <id>`
and `vibem artifact wait --task <KEY>|--run <id> [--name <glob>]` poll the API (1 s, ×1.5 up to 10 s; `--timeout`,
default 600 s), print the final state line and exit 0 when reached, 1 on timeout or when it can no longer be reached
(a run waited for `running` that ended, a failed provisioning step). `ended` counts `idle` only for controller, chat
and taken-over sessions: a work run kept `idle` on a usage limit (VM-1677) resumes after the reset, so waits (and
`vibem run log -f`) keep waiting for it (VM-1794). The same waits are `POST /wait` (MCP `wait_for`)
for sessions without a shell: server-side, at most 120 s per call, each check a normal API read with the caller's own
credentials (shared logic: `packages/shared/src/wait.ts`).

### 17.21 List conventions
All list endpoints: cursor pagination (`?limit=&cursor=` → `{items, next_cursor}`), stable sort keys, uniform
filters (`?filter[field]=` with documented operators), `?fields=` projection for compact agent output; CLI/MCP
expose the same; default limits small for agent scopes (owner 100, run/controller tokens 25; max 500). Details in
API.md "Conventions".

### 17.22 Event schema versioning
Every outbox event has `type` + `schema_version`; payload schemas live in `packages/shared` and are part of OpenAPI
(webhook docs). Consumers (webhooks, automations, export/import) declare supported versions; breaking changes bump
the version and keep the old one emitted/convertible for one release.

### 17.23 Model policy
The model/effort for a run is chosen by a **policy function**, not a single config field: inputs = mode, task type,
labels, estimated size, attempts, project budget/limit state, account availability; output = provider, model,
effort (+ reason recorded on the run, §17.7). Default rules (configurable, layered like config): small bugs/chores →
cheaper model; architecture/research or `attempts ≥ 2` → stronger model/effort; near limits → fallback per
`limits.on_limit`. Task-level `model_override` still wins.
Implemented (task 175): `packages/master/src/runs/model-policy.ts`, config `model_policy {rules[{when {modes?,
providers?, types?, labels?, min_attempts?, min_budget_pct?}, set {provider?, model?, effort?}, reason}]}`
(rules replace per layer; first match wins), then `model_override.<mode>`, then the fallback.
**Model table (VM-1675, owner 2026-12-13).** The start is the cell `models.<row>.<provider>`: row = the session mode
(`dev`, `test`, `merge`; a controller session `controller`, a chat `chat`; a dev run of a research or design task
`research`/`design`, VM-1957 — on those rows only a rule whose `when.types` names the type changes the provider or model,
any other matching rule only its effort, so "size S → sonnet" does not downgrade a research task; a design variant on
the other provider takes the `design` row's cell), provider = the provider of the account the
run gets (VM-1906, §9 "the provider follows the account": the first serviceable account by priority, VM-1728; a chat
may name its provider, model and effort, the rest from its cell).
A rule's `provider` without `model` takes that provider's cell of the row. The fallback: a provider that cannot be
placed (no usable account) switches to the other provider's cell of the same row when `limits.on_limit` is `fallback`
(or `wait.then` fallback past `wait.max_hours`, or the owner's fallback answer) — every mode may fall back, there is no
per-mode fallback provider. The reason names the cell (`model table (dev, claude)`; a rule: `<reason> (models.dev.claude,
rule <n>: …)`; the fallback: `… fallback to codex, models.dev.codex (…)`). Old layers migrate when read and are rewritten
by the config sweep with one notice per key: `modes.<m>.model|effort` → the `<m>` row (`dev` also the `chat` row: chats
ran on the dev profile) in the column of the provider the layer names, else the model's provider, else both;
`controller.model|effort` → the `controller` row; `model_policy.providers.<p>` → the `<p>` cells of the rows whose
provider is another; `limits.fallback` is dropped (a `none` entry's note says that mode now falls back too). A cell
the layer sets wins. `modes.<m>.provider` and `controller.provider` still pick the column of a moved model, then are
dropped with a notice each (VM-1906; the `controller` namespace goes with them). Settings › General (global and project) edit it as one **Models and effort** table (VM-1676): rows = the
session modes, columns = Claude and Codex, each cell a model and an effort picker (no column is marked in use since
VM-1906: the account decides it per run); on a phone one card per mode. On the project page a cell the project sets says `overridden here` with Reset;
on the global page `set here`. Under it a line counts the model rules with a link to them. Search and `?setting=` reach
a cell as `Model (<row>, <provider>)` / `Effort (…)`. The controller chat's `/model` and `/effort` write the project's `models.controller.<provider>` cell. Budget = the project's spend in the last 24 h against `budget.daily_usd`. The reason is
`Run.stamps.model_reason`; when a rule decided, `Run.stamps.model_rule` names it as `rule <n>: <conditions> → <change>`
(VM-1674) and the run page's Details › Setup shows both as **Why this model**. VM-1674 (part of VM-1660, proposal
VM-1597 §3.6) removed two built-in rules: "type chore → sonnet low" (it also caught large chores; size S does that now)
and "≥ 80 % of the daily budget → sonnet low" (inert while `budget.daily_usd` is null, the default). The config
migration sweep drops stored copies of them (exact match) with a notice; an installation with runs on the built-in
rules gets one notice (migration 0138). A budget rule is still a condition a project can use (`min_budget_pct`).
A model that evidently belongs to another provider than the chosen one (Claude names
`claude-*`/`opus`/`sonnet`/`haiku`/`fable`; OpenAI names `gpt-*`/`o<n>*`/`codex-*`; unknown names are kept) is replaced
by the provider's own cell of the row (VM-1675; the cell's shipped default when the cell itself holds another
provider's model), with the reason appended — e.g. a `models.dev.codex.model` of `claude-opus-5-5` runs `gpt-6-luna`
(task 317).

**Run profiles of tasks and lanes (VM-1910, part of VM-1782, owner request 2026-12-13).** A task and a lane carry an
optional `run_profile` `{account?, model?, effort?, allow_fallback}`: which account runs its dev runs (an account name,
or `provider:claude` / `provider:codex` for any account of that provider), on which model and effort, and whether a
limited or unusable chosen account may fall back to another one (`allow_fallback`, default false). A task's profile
applies when it sets anything, else its lane's, else none (`effectiveRunProfile`): the whole profile is inherited,
never mixed field by field. It is checked when written (an unknown account, an unknown provider, a model that evidently
belongs to the other provider than the account's, an effort the provider does not take → 400 `validation_failed` with
the field's path); only the owner and controllers set it. The per-mode `model_override` stays as it is. VM-1910 adds
the data and every write path (API, CLI `--account`/`--model`/`--effort`/`--allow-fallback`, lanes `--run-model`, MCP);
dev runs honour it from VM-1911 (model choice, placement on the account) and VM-1912; the web pickers are VM-1913.

**How a run profile decides a dev run (VM-1911).** Precedence, highest first: the task's run profile > the task's
`model_override` for the mode > the lane's run profile > the lane's preferred `model` > the first matching
`model_policy.rules` entry > the model table's cell. Each layer sets only the fields it names (a profile with only an
effort keeps the rule's model); a profile's account (or `provider:<p>`, or a model that evidently belongs to one
provider) pins the run's provider: the cell is that provider's and a rule's `provider` does not switch it. The run
page's *Why this model* shows the reason (`Run.stamps.model_reason`, e.g. `task VM-12 run profile: account claude-b,
effort max; under it: size S: cheaper model (…)`), the profile line (`Run.stamps.model_profile`) and the rule
(`model_rule`) while one of the rule's changes is still in effect. A pinned account restricts placement to that account
(also when its priority would leave it out: the owner chose it); a pinned
provider to its accounts. When the pinned account or provider cannot take the run (limited, at its limit, disabled,
invalid, deleted, not on any usable node), the run does not start and the limit policy's fallback (`limits.on_limit`)
does not apply: the start is refused with 409 `run_profile_wait` and the task records why in `Task.run_wait`
`{reason, since}` (the task page's *Run waits*), cleared when a run starts for it or its profile changes. Only with
`allow_fallback` does it fall back: first to another account of the same provider, then to the other provider's cell.
A lane run (no task) refused this way waits like any refused stream (scheduler status). A profile's effort that the
chosen provider's CLI does not take (VM-1965: an effort-only `ultra` profile, which only Codex takes, while the account
order picks Claude) moves an unpinned run to the provider that takes it (its cell's model, the profile's effort) when
that provider can take the run; otherwise, and always for a pinned provider, the start is refused with
`run_profile_wait` naming the effort and the provider, never queued for an adapter that refuses it.

**Runs never mix run profiles (VM-1912).** A dev run records the profile it was started for: `Run.stamps.run_profile`
= `runProfileKey` of the effective profile of its task (else its lane), `account=<a> model=<m> effort=<e>`; absent = a
plain run. `vibem next` (`tasks/next`) gives a dev run only tasks whose effective profile has the same key (a plain run
only tasks without one), and a run's `task start` of a task of another profile is refused (409
`run_profile_mismatch`), so one run never works under two profiles. A stream asked for without a run (the scheduler's
`hasDevWork`) counts its own key's tasks: a lane its lane profile's, the main stream plain ones. The scheduler starts a
**dedicated dev run** (`{task}`) for the first ready task of each profile no active or planned dev run has — per
stream: the main stream, then unpaused lanes without a run (a lane keeps one run at a time; a lane's own profile is its
lane run's work) — within `workflow.max_dev_runs` together with the project's other dev runs, when dev runs may start
(dev chosen, or `workflow.mode` parallel; never beside a merge/test phase in direct mode, not past the work cycle gate).
Further tasks of that profile go to that run through `vibem next`. A dedicated start refused for its pinned account
(409 `run_profile_wait`) holds back only that task: the pass goes on with the project's other starts.

**Task size and model scorecard (task VM-1659, proposal VM-1597 §3.5).** A task has a `size` S|M|L (default M; `vibem
task add|set --size`, the task form, MCP `create_task`); rules match it with `when.sizes`. The built-in rules send a
Claude dev run of a size S task to `claude-sonnet-5-6` and give a size L dev run effort `high`; the old `small` label
rule is gone — migration 0136 sets size S on tasks labelled `small` (the label stays). Whether a cheaper profile is
good enough is measured, not guessed: `GET /projects/:id/cycle/models?days=30[&until=]` (`vibem cycle models`, the
"Models" card on a project's Runs tab) lists per mode × model × effort the work runs (dev, test, merge, research,
design) that ended in the window, the failed or lost ones, the median cost, the median share of the account's measured
5 h capacity (accounts without one are left out), and the verdicts: a task verified or rejected counts for the test run
that judged it and for the run whose latest review it judged (reviews looked up to 14 days before the window), a
reopen of a verified task counts for both runs as well; rejection rate = rejected / verdicts, reopen rate = reopened /
passed. Built from stored runs and `task.updated` events through the cycle stats repository (VM-1600), no table of its
own. A finding names a cheaper profile of a mode — median cost at most 80 % of a dearer one's, rejection rate at most
1 point above it, both over at least 30 verdicts (`SCORECARD_MIN_VERDICTS`) — e.g. "test: claude-sonnet-5-5 low
rejects as often as claude-opus-5-5 low (…), at 13 % of the cost"; it informs the owner's rules, it changes none.

### 17.24 Inbox auto-resolve and owner timezone
Inbox items with a default may set `auto_resolve_after` (per type/urgency defaults in config; never for approvals
of gated actions): when it expires the default is applied (`answered_by: auto`), linked tasks continue, and the
item stays visible as auto-resolved for review. Owner timezone (global setting) drives work windows, quiet hours,
digests and auto-resolve clocks (quiet hours pause the countdown if configured).
The timezone is `schedule.timezone` (IANA name, e.g. `Europe/Lisbon` — set on the dev instance; null = UTC, VM-1736: the UI says so next to every time and offers the browser's zone). An auto-resolved item has status
`expired` and `answer.by = "auto"`; the owner reviews it later (confirm → resolved, another answer → "Revisit
assumption" task, since the work already continued with the default — one per item, none when all linked tasks are
cancelled, VM-1425). Agent decisions (`assumption` items, §4.5,
task VM-97) use `inbox.auto_resolve_minutes.assumption` (one value, they are always low urgency; default 48 h):
auto-resolving one confirms it.

### 17.25 Config as code (optional)
Per project, optional two-way sync between the DB and `.vibemachine/project.yaml` in the workspace repo (config
overrides, prompt-builder options/free text, MCP/skills selection, automations, milestones optional).
DB remains the source of truth; changes from git are applied as a new version (history + audit) after validation;
DB changes are committed by the master to the workspace repo; conflicts → inbox item. Secrets never synced.
Implementation (task VM-24): opt-in per project with `config_sync.enabled` (`config_sync.milestones` adds the
milestones; `config_sync` itself is never in the file). The file lives on the workspace repo's `merge_to` branch of the
project's git provider (read with the provider's `readFile`, written with `commitFiles` as the master's identity) and
holds `version: 1`, `config` (the project's config overrides — prompt-builder options, MCP/skills selection and every
other project setting), `automations` (by name: `enabled`, `when`, `then`, `max_per_hour`; a webhook `secret` is a
secret name) and, with
milestones on, `milestones` (by key: `title`, `acceptance`, `order`; removing one from the file does not delete it, the
next commit writes it back). The master keeps the last document both sides agreed on (`config_sync.base`, canonical
JSON) and syncs every `git.poll_minutes`, a few seconds after a DB edit of these entities, after a run's merge and on
`POST /projects/:id/config-sync`: only the file changed → validated (YAML, document schema, config validation) and
applied in one transaction as new versions (config patch: a key missing in the file is removed, a `null` in it is
stored as "off" or "no limit", VM-2246; entity changes; history and events with actor
`config-sync`, plus `config.synced`), then the normalised document is committed back if it differs; only the DB changed
→ committed; both changed → a `decision` inbox item (keep VibeMachine's / apply the file / leave it). Runs commit to the
workspace repo, so a file edit carries a project controller's rights: changes to automations or owner-only
settings wait for an inbox item the **owner** answers (a controller's answer applies nothing owner-only). An invalid file
raises an item and blocks both directions until it is fixed or overwritten. Secrets: a secret setting in the file must
be a secret name (a value is refused), other fields use `{{secret:NAME}}`; a rendered file in which the vault's redactor
finds a registered secret value is never committed (status `error`).
UI (task VM-780): under the `config_sync.enabled` switch (Project › Settings › General, Advanced) a status panel
shows the state with the problem text, a link to the open inbox item, the file with repo@branch, the last sync and
**Sync now** (`POST`); the Project facts card shows the state while the sync is on.

### 17.26 Run network policy
Per project/mode: `network: full | allowlist | none`; allowlist of domains/CIDRs (package registries, git provider,
provider APIs always allowed as needed). Docker runtime: per-run network with an egress proxy enforcing the list;
host runtime: nftables/cgroup-based rules for the run unit where available (documented best effort otherwise). The
prompt builder's "network access" option maps onto this.
One policy and one list (VM-1738): a layer stores `network.default` (policy + allow list) and a mode only where it
differs. The allow list does something only for runs that get `allowlist` (the policy, or `full` narrowed by the prompt
builder's "no network"); under `full` or `none` it is kept but inactive, and the settings pages say so on the list.
The startup config sweep folds stored layers into this form (`foldNetworkLayer`, one notice line per change): a key
every mode names moves to the default with the value most modes have, the others stay exceptions; allow lists that
are inactive wherever they reach (for the global layer: runs without a project and every project that does not set its
own list) become one list, the union of them. A list that decides some run's egress is never merged, so every run keeps
its network.
Implementation (task 178): `full` = the **project's own bridge network** `vibem-proj-<project id>` (task 364; created
on first use by the node, removed when no container of the project uses it — Docker has only a few dozen bridge
subnets; a node running in a container attaches itself so tunnels keep working). The project's browser session and the
egress sidecars of its restricted runs use it too, so containers of different projects cannot connect to each other;
nothing VibeMachine starts per project sits on the default bridge. `allowlist`/`none` = an internal Docker network
`vibem-net-<run>` (no route out) plus an egress sidecar `vibem-egress-<run>` (128 MB, Node script from
`packages/node/src/egress/script.ts`, image = the run image) on that network and the project network: an HTTP proxy (port 3128;
CONNECT + absolute-URI HTTP) that allows only the hosts of the list (`allowlist`) plus the **required endpoints**
(provider API/auth hosts `PROVIDER_ENDPOINTS`, git provider hosts, an https master), 403 otherwise, logging every
decision as JSON on stdout; and TCP forwards (a plain-HTTP master is forwarded on port 3100 and the run's `VIBEM_API`
points at the sidecar, so clients without proxy support reach it). The run gets `HTTP(S)_PROXY`/`NO_PROXY`
(`planRunNetwork` in `@vibem/shared`). Rules match names by name (`*.x` = sub-domains only) and IPv4 literals by
IP/CIDR. A refusal or a client/upstream socket error never stops the proxy (every socket has an error
handler, task 311); should it still exit, Docker restarts it (`on-failure`, at most 5 times). Sidecar and network are
removed with the run; `reapOrphans` removes those of inactive runs.

### 17.27 Upgrades without killing runs
Master upgrades: automatic DB backup before migrations, migrations are forward-only and tested on a copy of real
data, protocol compatibility matrix (master supports node protocol N and N-1), nodes keep running sessions while the
master restarts (§3.3 buffering), UI shows "reconnecting". A run still `queued` when the master starts was never sent
to a node (the previous process died between creating and dispatching it): it ends `lost` ("the master restarted
before the run was sent to its node", its tasks released) before the scheduler or a node's hello sees it (VM-1277).
A **single-master lock** in the data dir (and DB) prevents
two masters on the same database.
Implementation (task 179): `<data>/master.lock` and `<db>.lock` next to the database (always, its directory resolved
through symlinks — another master may point `VIBEM_DB_PATH` at this database; task 249) hold
`{pid, host, started_at}` (0600, created exclusively) and its mtime is refreshed every 10 s. A starting master takes
over a lock only when it is provably dead — same host and the pid is gone (or is its own pid from an earlier start of
the same container), or no heartbeat for 30 s (another host/container) — and otherwise waits up to 35 s
(`VIBEM_MASTER_LOCK_WAIT_MS`), then exits with code 2 naming the holder. Before pending migrations run on a database
with data, a consistent `VACUUM INTO` copy is written to `<data>/backups/<db>-<UTC timestamp>-m<applied>.db` (0600,
newest 5 kept). Restore = stop the master, replace the database file with a backup (and the matching older image);
full backups and `vibem-master restore` are in §15.

### 17.28 Containers and images visibility/control (owner 2026-11-25)
Goal: at any moment it is clear **what VibeMachine has running and stored, per project and per node**.
- **Label contract.** Everything VibeMachine creates carries labels: `vibem.managed=true`, `vibem.project`,
  `vibem.kind (run|controller|chat|test_stack|browser|terminal|mcp_install|mcp_sidecar|image_build|job)`,
  `vibem.run`, `vibem.task`, `vibem.job`, `vibem.created_by (agent|owner|automation|system)`,
  `vibem.node` (ULID of the creating node; task 232). Containers
  that agents start through the socket proxy (docker-in-run) get these labels **injected by the proxy** (agents can't
  create unlabelled containers). Host-runtime units are tracked the same way (`vibem-run-<id>` systemd units).
- **Inventory** (task 180, proto 3: node → master `inventory` after `welcome`, after a mutating Docker action, on the master's `inventory.request` (proto 10, task 262 — the prune job plans from a fresh report) and every 60 s; the master keeps the
  last report per node in memory, `GET /nodes/:id/inventory`, `GET /projects/:id/containers`, `vibem container|image|
  volume ls`; per-container CPU/RAM, restart counts, image lineage/last use, volume sizes and host units come with
  the live monitor 183 / node GC 132). Nodes report containers (state, image, uptime, CPU/RAM, ports, restart count, labels), images
  (size, digest, built from Dockerfile hash + base digest, last used by run, referenced by), volumes (size, owner
  project), networks, and host units. Unmanaged containers on a node are shown **read-only** in a separate section
  (owner can opt in to control them per node).
- **Views.** Project → **Containers** tab: everything of the project across nodes, grouped by kind (runs, test
  stacks, browser/terminal sessions, MCP installs), plus project images (base → project image lineage,
  versions, size, last used) and volumes (workspace, caches). Node page → **Docker** section: everything on that node.
  Dashboard: counts of running containers and disk used by images/volumes.
- **Actions** (API, CLI `vibem container|image|volume …`, MCP, UI): logs (tail/follow), inspect, stop, restart,
  remove, exec into terminal (§14.1), rebuild project image, delete image/volume, prune per project/node (as jobs,
  §17.20, with a preview of what will be removed). Agents may only act on containers of their own run (scope), and
  remove images and volumes their run or an ended run of their project built through its Docker proxy
  (`vibem.kind=test_stack`; chats only their own run's; VM-884, §12.1 `nodes.images_rm`/`volumes_rm`).
  Implemented (task 233): logs (tail), inspect, stop, restart, remove of containers and remove of images/volumes as
  `docker.action` requests over the node channel (protocol 4), authorised by the master against the node's last
  inventory (owner/global controllers: managed objects, unmanaged read-only unless the node label
  `vibem.allow-unmanaged-control=true`; project controllers: their project's objects; run tokens: their run's
  containers) and re-checked on the node (`vibem.managed` label). Prune (task 247): a `docker.prune` job per node or
  project, a preview by default; it removes only managed objects — stopped containers not of active runs, images no
  container uses except the newest of each project, and volumes of throwaway kinds (test stacks, MCP installs,
  jobs, browsers) — each through the same authorised, audited path; objects a run labelled `vibem.keep=true`
  are never pruned (the node removes kept run images after their TTL). The Containers page's **Clean up** (VM-1019)
  previews it with an optional age limit (`older_than_days`), lists each object with its size, and applies only the
  objects the owner leaves selected (`only`; planned again from a fresh inventory). Log follow (task 258): `GET
  …/logs?follow=true` / `vibem container logs -f` streams the last `tail` lines and then new output as `text/plain`
  until the container stops or the client disconnects — a `logs.open` stream on the node channel (protocol 10) that
  reuses the tunnel's stream messages and credit window (a slow reader pauses the Docker log stream), authorised like
  the one-shot logs. Exec into a container terminal is part of the terminals work (§14.1, task 169).
- **Hygiene.** Orphan detection: a managed container/unit whose run/session has ended (or whose project is
  archived) → auto-stopped after a grace period and listed as orphaned; dangling `vibem` images and stale caches feed
  the node GC (§4.7.1). Test stacks left running by a run are reported in the run summary.
  Implemented (task 234): the master's `OrphanTracker` sweeps the inventories every 60 s; reasons `run_ended`,
  `run_unknown` (label names a run this master does not know), `project_archived`, `project_unknown` — only for
  containers labelled `vibem.node=<the reporting node>`: containers of other nodes/masters on a shared Docker daemon,
  or unlabelled ones of older versions, are never orphans (task 232). A shared session container (label `vibem.share`,
  §10) belongs to no single run: it is an orphan (`run_ended`) only when its project has no live controller session on
  that node (VM-2337). Views carry
  `container.orphan {reason, since, stop_at, stopped_at, stop_error}`; a running orphan is stopped once, 10 min after it
  was first seen (`docker.orphan_stopped` activity); a test stack left running by a run is reported once as
  `run.leftover` activity, and `leftovers(run)` feeds the run summary (M3). Sessions join when they exist.

### 17.29 Live run monitor and manual control (owner 2026-11-25)
The owner can see **everything a run has started right now** and control it by hand without taking the run over.
- **Monitor** (Run page panel, live via events; also `vibem run top <id>` and MCP): process tree inside the run
  environment (container PID namespace or host unit cgroup) with command line, CPU %, RSS, runtime; **background
  shells/jobs** the agent started; **listening ports** (with one-click preview links through the tunnel, §17.10);
  child containers/test stacks (§17.28); browser sessions (§14.1); active subagents and the current tool call (from
  the transcript); open files count, disk written; resource usage vs requests/limits (§4.7.1).
- **Manual control** (owner and controllers; every action audited and shown in the transcript as an owner event):
  - kill a process (SIGTERM → SIGKILL) or a process group; stop/remove a child container;
  - **pause / resume** the whole run (cgroup freezer / `docker pause`) — with a warning that long pauses may time out
    the provider session (the adapter resumes the session if needed);
  - stop gracefully (interrupt + 2 min to commit/handoff) or kill immediately;
  - extend or shorten the run's time limit; change CPU/memory limits live (`docker update` / `systemctl
    set-property`) within the node's per-run max;
  - **steer**: send a message into the running unattended session (stream-json input) — e.g. "skip the e2e suite",
    "focus on task 42" — without takeover; the agent sees it as an owner note at its next turn;
  - close a browser session, open a terminal attached to the run (read-only unless takeover).
- Implemented (task 183, monitor backend): node protocol 6 `run.monitor`; the node reads `/proc` inside the run
  container with one `docker exec` of a POSIX sh script (no tools needed in the image) — process tree with CPU %, RSS,
  runtime and command line, listening TCP ports mapped to their process via socket inodes — plus the container's
  memory/PIDs and the run's child containers from the Engine API. Processes re-parented to the container's init
  (other than the agent CLI) are flagged `background`. The master adds the last tool call and subagent (`Task`/`Agent`)
  calls from the transcript and preview links for ports in `preview.ports`: `GET /runs/:id/monitor`, `vibem run top`.
  **Background tasks and wake-ups (task VM-240, owner 2026-11-30):** the Claude adapter normalises background work —
  `Bash`/`Agent` calls with `run_in_background` and `Monitor` (`background_task {id = the call's id, status started →
  running (the CLI's task id and output file) → completed|failed|killed (from the `<task-notification>` the CLI
  delivers; exit code from its summary)}`) — and `ScheduleWakeup` (`wakeup_scheduled {delaySeconds, reason}`, null =
  cancelled); Codex has no such events and gets none. The transcript service derives the session's activity: background
  tasks (open first, then the 10 most recently finished), the wake-up (`at` = the call's time + delay; cleared when the
  next turn starts) and `waiting` (the turn ended and a wake-up or an open background task is pending) — in the monitor's
  `agent` and, without asking the node, `GET /runs/:id/activity` (any run; run tokens: their own). CLI (VM-241) and web
  UI (VM-242) show them. Web (VM-242): the run page's header has "Waiting · wakes at HH:MM (in N min) · background: …
  — reason" and a collapsible *Background tasks* list (status, description, command, running time, completion
  summary; open while one runs); the runs list puts a "wakes HH:MM" chip next to a live run's status (the full line is
  its tooltip); the controller/chat status bar has one control — while waiting the wake time and the running count
  (the "running" pill gives way on narrow cards), while working with background tasks "Background (n)" — that opens
  the same list. The transcript shows a background task's completion where it arrived (status, exit code, its
  description and command, the summary) and each wake-up ("Wake-up scheduled · in 25 min (18:05) — reason" /
  cancelled). The activity is polled every 15 s while the run is live.
  Not yet: pushing snapshots as live events (the UI polls; M4), browser sessions (§14.1), open files and disk written
  per process.
- Implemented (task 184, manual control): `POST /runs/:id/control` (owner + controllers) → node protocol 12
  `run.control`; the node's `DockerRunControl` pauses/unpauses the run container (cgroup freezer), changes CPU/memory
  live (`docker update`, memory = memory + swap, checked by the master against the node's per-run max), signals a
  process or process group inside the container as the run user with one `docker exec` of a POSIX sh loop (TERM → wait
  → KILL), stops + removes child containers labelled with the run (never others), and re-arms the run's time-limit
  timer (from the start; already past → stop now). The run's `control {paused_at, max_run_minutes, cpus, memory_mb}`
  is stored, every action is event `run.control {action, state}` (audit, activity). `POST /runs/:id/stop {kill: true}`
  kills at once (`run.stop.kill`); a paused run is resumed before any stop. CLI: `vibem run
  pause|resume|kill|stop-container|limit|time`, `vibem run stop --kill`.
- Implemented (task 316, steer): `POST /runs/:id/steer {text}` (owner + controllers) → node protocol 12 `run.steer`.
  Claude sessions run with stdin kept open (`AgentCommand.stdinOpen`, runtime `write`/`endInput`; the run image's
  entrypoint still reads the secrets line first): the node writes the message as one more stream-json `user` message
  at once (the CLI takes it at its next turn) and closes stdin once every message written got its `result` — or 30 s
  after a result when a message stays unanswered (folded into the running turn), so sessions never hang on open
  input. **Waiting sessions (VM-213):** a turn that scheduled a wake-up (Claude `ScheduleWakeup`) or started a
  background job (`Bash` with `run_in_background`, `Monitor`) leaves the session alive; stdin then stays open until
  the next turn starts (bounded: the wake-up time + 5 min, a background job 10 min, `RUN_BACKGROUND_HOLD_MINUTES`,
  a setting until VM-1601), so a steer starts the next turn at once and steer works in the woken turn too. **VM-338:** the node tracks each
  job by its call id from the adapter's `background_task` events (started/running → pending; the
  `<task-notification>` completion, failure or kill, or a `KillShell`/`TaskStop` call naming it → done) and holds only
  while one is still pending: a job that finished before the result never holds; when the last one completes during a
  hold the session gets the 30 s quiet time to start the notification turn, else stdin closes. While a background
  subagent runs the hold goes on, 10 min at a time, whatever else is open (VM-1501, VM-2239; the run's time limit bounds
  it); commands still open when the last one reports get their 10 min from then. A work run whose agent
  called `vibem summary` ends at its next result regardless (leftover jobs die with the container). A hold is a run-log
  `session` info step "holding for background job <task id> (<command>)…" (and "stopped waiting…" when the cap ends
  it), so the run page shows why it waits. A graceful stop of a waiting session first writes a wrap-up message
  ("commit your work, write the handoffs and the run summary now") and waits up to 3 min for its result before the
  interrupt. **Leftovers (VM-966):** a work run's stdin closed after its final result (nothing held, or the run
  summarized) should end the CLI, but background commands it left (a `pgrep -f` polling loop that matches itself, a
  server, a job that never notified) keep it alive. 30 s after the close the node reads the session's processes
  (the run monitor's `/proc` snapshot): jobs whose command no process runs any more are marked completed in the
  transcript ("no process left…"), and the run log gets the `session` info step "finished, waiting for N leftover
  background command(s) (…) (kills at HH:MM UTC…)"; a `leftover` transcript event (`state: waiting`, `until`,
  `commands`) puts the same on the run page and in `vibem run top`/`show` (activity `leftover {until, commands,
  killed_at}`). 5 minutes (`RUN_LEFTOVER_GRACE_MINUTES`, a setting until VM-1601) after the close the node stops the session and everything
  in it — run-log step "killed leftover background: <commands>", the open jobs `killed` in the transcript, `leftover`
  `state: killed` — and the run ends `succeeded` ("agent finished; leftover background commands were stopped …")
  when its last result was ok, with the usual push and merge. Foreground Bash calls the CLI moved to the background
  after their timeout ("moved to the background (ID: …)") are tracked as jobs with their command too. **VM-527:** a
  work run whose stdin is closed is not over yet — the CLI may still work (the background-job
  hold ran out while the job ran on and its notification started a new turn) or its process exited and post-run has
  not begun: a steer then is **queued** on the node (node result `{delivered: false, queued: true}`; the transcript's
  owner event adds "(queued: … delivered as its next input when it resumes)"). When the CLI exits with steers queued,
  no stop pending and a succeeded outcome, the node resumes the session instead of going to post-run: a new process
  in the same workspace and container spec with the provider's resume (Claude `--resume <session id>`) and the queued
  messages as its stdin, live input open again (with a stdin relay: a fresh io dir; a first message the relay does not
  take fails the start, VM-2251) (run-log `session` step "resuming the session for N steer message(s)…";
  at most 10 per run). Steer is refused only once post-run started: 409 `post_run` "the session ended and post-run
  started (commit, push, merge)…". Steers still queued when the run ends otherwise (stopped, failed, limited) are
  reported: a run-log `session` warn step and an owner event `steer_not_delivered` per message. **VM-1774:** a work
  session ended mid tool use — Claude's `error_during_execution` result with `[ede_diagnostic] … stop_reason=tool_use`
  (the CLI was ended while a tool ran; adapter `error` event with reason `interrupted`) — is not a failed run: when no
  stop is pending (owner, controller, time limit) and no limit was hit, the node resumes the same session the same way
  with a note ("your session was interrupted in the middle of a tool call … check its effect, then continue") as its
  input (run-log `session` warn step "the session ended mid tool use (…): resuming it (n of 2)"; at most 2 per run, then
  the run fails with the diagnostic as before). An interactive session
  that went idle answers 409 "the session finished its last turn and the run is ending (post-run: commit, push,
  merge)". Codex exec takes no live input → 409 "codex sessions take no live input". Steer messages and every control
  action are **owner events** in the run's transcript (`{kind: owner, action, text, by?}`, written by the node in seq
  order) and audit events `run.steer {text}` / `run.control`. CLI `vibem run steer <id> <text|->`. Not yet: close a
  browser session / attached terminal (M4/M5).

### 17.30 Node data directory: tools, accounts, configs (owner 2026-11-25)
Each node has one **read-write data directory** (`VIBEM_NODE_DATA`, default `/var/lib/vibemachine/node`, a named
volume `vibem-node-data` in compose) that holds everything that must change without rebuilding images:
```
<node-data>/
  tools/<name>/<version>/      claude, codex (npm prefix), MCP servers (§13 cache), other CLIs; `current` symlink each
  tools-darwin-<arch>/…        the same for macOS host runs: darwin builds, installed natively (§3.4, task VM-2169)
  accounts/<account-id>/       provider credentials for one account: claude (~/.claude creds + settings),
                               codex (~/.codex auth.json + config) — owned by VibeMachine, never the host's own dirs
  config/                      shared defaults: claude settings.json base, codex config.toml base, git config, npmrc
  skills/  mcp/                delivered skills and rendered MCP bundles (§13)
  cache/<project-id>/           package caches of one project (npm, uv, pip, playwright); cache/shared/ = read-only seed
  locks/                       account single-writer locks
  cli/<hash>/                  the node's own vibem CLI bundle (task 302), read-only at /vibem/cli, first on PATH
  terminals/                   open workspace terminals' bookkeeping + ended ones not yet reported (task 498), 0700
```
- **Mounting into sessions** (run/controller/chat/terminal): the data dir is mounted read-write by the node; each
  session gets `tools/*/current` on its PATH, its account directory as `HOME`-relative credential paths
  (`~/.claude`, `~/.codex` via bind mounts/symlinks) **read-write**, and `config/` + `skills/` + `mcp/`. An account dir
  is never shared **across nodes** (OAuth CLIs rotate refresh tokens on use: two copies of one login invalidate each
  other). **Sessions of one node share its login** (task 486, decision 66): the provider CLIs serialise their own
  token refresh inside the account dir (Codex `auth.json.lock`, thread-writer locks; verified 2026-11-28 with two
  parallel Codex sessions on one account dir), so lanes, chats and terminals of a node run in parallel on one account.
  A device login rewrites the credentials and takes the account exclusively (it waits until no session uses it; new
  sessions wait meanwhile). `VIBEM_ACCOUNT_SHARING=0` on a node restores one session per account. The host user's own
  `~/.claude` / `~/.codex` are never mounted.
- Implemented (task 210, `packages/node/src/data-dir.ts`): the default location is `/var/lib/vibemachine/node` for
  root and `~/.local/share/vibemachine/node` for a non-root node service, `<master data dir>/node` for the in-process
  node of a `master+node` master (`VIBEM_NODE_DATA` overrides; task 254); the node
  creates the layout at start. Sessions see `/vibem/tools` (ro; `tools/<name>/<current version>/bin` first on `PATH`, `current`
  is a relative symlink switched atomically), `/vibem/config`, `/vibem/skills`, `/vibem/mcp` (ro), `/vibem/cache` (rw, the session's project's own
  `cache/<project id>/`, none without a project; `cache/shared/` read-only at `/vibem/cache-seed`; task 237). **Package
  caches** (task VM-89): one table in the node (`packages/node/src/package-caches.ts`, manager → env → subdirectory,
  created before the mount) points every package manager of a session with a project (runs, controller, chat,
  workspace terminals) into it — npm `npm_config_cache=npm`, pnpm `npm_config_store_dir=pnpm-store`, yarn
  `YARN_CACHE_FOLDER=yarn` / `YARN_GLOBAL_FOLDER=yarn-berry`, bun `BUN_INSTALL_CACHE_DIR=bun`, deno `DENO_DIR=deno`,
  corepack `COREPACK_HOME=corepack`, pip `PIP_CACHE_DIR=pip`, uv `UV_CACHE_DIR=uv`, poetry `POETRY_CACHE_DIR=poetry`,
  cargo `CARGO_HOME=cargo`, Go `GOMODCACHE=go/mod` / `GOCACHE=go/build`, Gradle `GRADLE_USER_HOME=gradle`, Maven
  `MAVEN_OPTS=-Dmaven.repo.local=…/maven`, Bundler `BUNDLE_USER_CACHE=bundler`, gem `GEM_SPEC_CACHE=gem/specs`,
  Composer `COMPOSER_CACHE_DIR=composer`, pub `PUB_CACHE=pub`, NuGet `NUGET_PACKAGES=nuget`, Hex `HEX_HOME=hex`, Mix
  `MIX_HOME=mix`, and `XDG_CACHE_HOME=xdg` as the general fallback (values are `/vibem/cache/<subdir>`). Cache
  locations only, never credentials. Runs of one project share it concurrently (npm, pnpm, uv, pip, cargo, Go,
  Gradle and Yarn caches are safe for that; Maven and Bundler may race on one artifact, the next install retries). The
  run image has `corepack enable`d pnpm/yarn shims on PATH; the pinned version lands in `COREPACK_HOME`. pnpm imports
  from the store with its `auto` method (hard links need one filesystem; across the two bind mounts it copies). Disk
  GC of inactive projects' caches covers it.
  and `/vibem/account` (rw, the account dir) with `CLAUDE_CONFIG_DIR=/vibem/account/claude` or
  `CODEX_HOME=/vibem/account/codex` — env variables instead of `~` paths, so the session's uid/HOME does not matter.
  Locks: `locks/<account>.lock` (exclusive: device logins, conformance checks; O_EXCL, holder + node pid + the node
  process's incarnation; a lock of a dead node process is stale and taken over — also one with the same pid from an
  earlier process, as in a restarted container where the agent always gets the same pid, VM-2034; a session lease of a
  run kept for re-adoption, VM-1661, stays until the new process re-adopts it) and session leases `locks/<account>.shared/<session>.json` (task 486);
  `acquire` waits FIFO up to a timeout. A mount source that is, contains or lies inside the node user's `~/.claude`,
  `~/.codex` or `~/.claude.json` is refused.
- **vibem CLI in sessions** (task 302): the node copies its own self-contained CLI bundle (`$VIBEM_CLI_BUNDLE`, set to
  `/app/cli/dist/bundle` in the master/node image; the workspace build in development) into `cli/<sha256-16>/` at
  start (the 3 newest are kept) and mounts it read-only at `/vibem/cli`, first on every session's `PATH`, so a run
  uses the CLI matching its node/master even when `vibemachine-run` is older. `Run.stamps.vibem_cli` = that hash
  (`null` = the image's own `vibem`); the session env has `VIBEM_CLI_BUNDLE=<hash>`.
- **Seed catalog** (task 296, decision 49, docs/TOOLS-CATALOG.md): `GET /tools/catalog` lists every entry with category,
  description, source, size, licence, smoke test and the `recommended` flag. Sources: `tool` (npm into `tools/`:
  claude, codex, Playwright with Chromium/Firefox/WebKit, lighthouse, axe), `nix` (the CLI utilities and toolchains,
  pinned by the cluster's nixpkgs revision, §17.32) and `mcp` (MCP catalog servers). The preinstall list may name
  any entry; owners add custom `nix` entries (`tools.custom`, `vibem tool catalog add`). The UI's grouped,
  searchable list (setup wizard, Settings → Tools) comes with M4.
- **Autonomous tool updates** (job `tool_update`): per tool a policy `auto | notify | manual` (default auto for
  claude/codex, notify for MCP servers) and a check interval (default daily). Update = install the new version into
  `tools/<name>/<new>/` → smoke test (`--version`, a no-cost self check; for MCP: start + list tools) → atomically switch
  `current` → keep the previous N older versions for rollback (plus the version that was current before the change; newer versions after a downgrade and non-semver test-kit versions are never pruned, task 284). Running sessions keep the version they started with.
  Projects may **pin** a tool version (config `tools: {claude: "2.1.325"}`); runs record the version used (§17.7).
  Implemented so far (task 211 part 1, node protocol 8): the node's `ToolManager` (`packages/node/src/tools.ts`) with
  `tools.list|update|rollback` over the node channel, `GET /nodes/:id/tools`, `POST …/tools/:name/update|rollback` and
  `vibem tool ls|update|rollback`; installs run npm in a throwaway run-image container (memory-capped, the node's uid;
  the in-process node of a master container has no npm) into `tools/<name>/<version>/`, the smoke test is
  `<bin> --version`; current + 2 previous versions are kept, never a version a live session runs. Session PATHs name
  the version directory (`/vibem/tools/<name>/<version>/bin`), not `current`, so a switch never changes a running
  session's binaries. Scheduled updates (task 279): config `tools {policy {<tool>: auto|notify|manual}, check_interval_hours}`
  (global; default auto for claude/codex, 24 h; unlisted tools are `notify`); every 10 min the master queues a
  `tool_update` job for each connected protocol-8 node whose last check is older than the interval (`POST
  /nodes/:id/tools/check` / `vibem tool check` now). The job asks the registry (npm, `VIBEM_NPM_REGISTRY`) from the
  master: `auto` installs through `tools.update`, `notify` makes the update a line of the updates digest (§4.5, one
  `update` item, task VM-486; its **Update all** = `POST /updates/apply`, job param `apply`), `manual` does nothing;
  Settings › Tools lists the held (`notify`) updates as **Updates waiting for you** (`GET /updates/tools`, one row per
  tool and offered version with its nodes, task VM-1266): **Install on n nodes** installs that version per node
  (`POST /nodes/:id/tools/:name/update`), **Skip <version>** stores it in config `tools.skip {<tool>: "<x.y.z>"}`
  (global), which leaves that version and older ones out of the digest and the row until a newer one is found; the
  catalog's **Updates** chip filters the tools with a held update (pill `update`);
  successful automatic updates go into the day's summary item. An available or installed update is information, never
  a health problem: only failed updates are a problem (task VM-488) — one `health` item per node
  (`tool-update-failed@<node>`) listing what failed, old versions kept, rewritten by each check and resolved by the next
  check without failures. Tools not installed on a node are left to their first use (task 259). Project pins (task 280): config
  `tools.pins {<tool>: "<x.y.z>"}` (any layer); `run.start` carries them, the node installs a missing pinned version
  (smoke-tested, `current` untouched; a run start waits for a running update of that tool) and puts
  `tools/<name>/<pinned>/bin` on the session PATH; the run's `stamps.cli_version` is the pinned version. Updates keep
  every version pinned by the global config or a non-archived project (`tools.update {keep}`).
- **Accounts**: `vibem account login <name> [--node]` runs the provider's login (device-code flow where available) in
  a throwaway container writing into `accounts/<id>/`. Account state (ok/limited/invalid) is detected from adapter errors (e.g. "refresh token already
  used" → `invalid` + inbox item "re-login account X").
- **No provider CLI in any image** (decision 45, task 259): `vibemachine-run` carries no claude/codex. A run whose
  provider has no `tools/<provider>/current` on its node first installs the registry's latest version (smoke-tested,
  made current; the run stays `starting` meanwhile, before taking its account); a failed install fails the run with
  `installing <tool> failed: …` and opens one `node` inbox item per tool and node. Updating claude/codex never needs
  an image rebuild. Optional tools (task 288): the catalog also has `playwright` (npm, then `playwright install
  chromium` into `tools/playwright/<v>/browsers` and a `bin/chromium` link; sessions get
  `PLAYWRIGHT_BROWSERS_PATH=/vibem/tools/playwright/<v>/browsers`) and (task 257 moved chrome-devtools-mcp to the MCP installs). The image keeps only
  Chromium's system libraries/fonts and a `/usr/local/bin/chromium` wrapper that execs the `chromium` of the session
  PATH (the browser MCP configs keep pointing at it) without the entrypoint's nss_wrapper preload (the full Chromium's
  crashpad handler deadlocked with it and the browser hung at launch, task VM-478) and with core dumps off. `run.start.needs` lists the tools a run needs besides its
  provider: config `tools.require` and the `tool` entries of `tools.project` (VM-896) plus the tools of the MCP servers
  it installs (`playwright-mcp` → playwright; `chrome-devtools-mcp` → playwright; `MCP_COMMAND_TOOLS`); the node installs a
  missing one (latest, made current) before the session starts, failing like a provider install. A project's own
  Playwright tests should pin `tools.pins.playwright` to their Playwright version, so the browser revision matches.
  MCP servers are node tools too (`tools/mcp-<name>/<version>/`, §13 Install, task 257).
- **Preinstall list** (decision 45, task 266; planned: the single global tool list of §17.32.1, with `tools.project`
  per project): global config `tools.preinstall` is chosen at owner setup
  (`POST /auth/setup {tools}`: `recommended` = the catalog's pre-selected Claude Code, Codex and Playwright + Chromium;
  `none`; or catalog names; default `VIBEM_SETUP_TOOLS` for non-interactive compose/install starts, else
  `recommended`) and edited later like any global config (Settings → Tools in the UI, M4). Nodes are never asked: when
  a node connects (protocol ≥ 8) and whenever `tools.preinstall`/`tools.exclude` change, the master queues one
  `tool_preinstall` job per connected node that installs every listed tool it lacks (latest, or the global pin) via
  `tools.update`; versions are in the job result, a failure opens one `node` inbox item. `tools.exclude.<node name>`
  excludes tools per node. `GET /tools/catalog` / `vibem tool catalog` show the catalog (package, category,
  recommended) with the list. Tools not on the list are still installed on first use. A master set up before task 266
  has an empty list (nothing changes until the owner sets one). Backups (§15) include `accounts/` (encrypted) and `config/`.

#### 17.30.1 Distributing provider auth to nodes (owner 2026-11-25)
OAuth subscription logins rotate refresh tokens, so one login must never be copied to several nodes. Per type:
- **Claude subscription**: a long-lived token from `claude setup-token`, stored in the master vault and delivered per
  session as `CLAUDE_CODE_OAUTH_TOKEN` (no rotation → usable on every node and in parallel sessions). Fallback: per-node
  OAuth login like Codex.
- **Add account in one step** (task 527): the owner never creates a secret first. The Accounts page's "+ Account"
  wizard asks provider + method (Claude: paste a setup token; Codex: device login on a node; Anthropic/OpenAI API key),
  then name and (Advanced) an existing vault secret, the pool position and allowed projects, then an optional **Test**
  (the limits refresh of task 541: one tiny call, the bars fill from the provider). The token/key is sent as
  `credential` and stored by the master as vault secret `VIBEM_ACCOUNT_<NAME>` (no project scope, so runs never get it
  as a project secret; Settings › Secrets marks it "used by account X"; deleted with the account). A re-login of a vault
  account (inbox item, account menu) pastes a fresh token into the same dialog (`PATCH credential`).
- **Claude "Log in here"** (task 545, the default Claude method in the wizard and the re-login dialog): the master asks
  a connected node (protocol ≥ 23, over TLS or loopback unless `VIBEM_NODE_SECRETS_INSECURE=1`) to run `claude
  setup-token` in a throwaway run-image container — inside a pty from util-linux `script` (the CLI is an Ink app),
  `HOME=/tmp`, no account mounted, 512 MB, at most 3 per node, stopped after 15 min — and relays the authorize URL it
  prints. A node without the Claude CLI installs the latest into its data dir first, like a run's first use (task
  259; the Codex device login below does the same for `codex`; the master waits up to 8 minutes, VM-1851). The owner signs in in a new tab and pastes the code shown; the master checks the target first (a new Claude
  subscription account's name is free, or an existing account is a Claude subscription — the code works only once),
  the node types the code into the CLI and returns the long-lived token **to the master only**, which stores it with
  the `credential` semantics above (new `VIBEM_ACCOUNT_<NAME>`, or the re-login account's own secret keeping its
  scope). The token never reaches the browser, a log, an event or the activity feed. A refused code ends the login
  (400 `bad_code`: start again). "Paste a setup token" stays as the fallback for masters without a suitable node.
- **Codex with ChatGPT login**: **one independent login per node** via device code — owner clicks "Log in account X
  on node Y" (UI/CLI/inbox); the node runs `codex login --device-auth` in a throwaway container writing to
  `accounts/<id>/`; the master relays the verification URL + code to the owner. Single writer per node (locks/).
  The CLI removes the account's existing `auth.json` when the login starts (a re-login replaces the old login even if
  it is abandoned). Login containers are node jobs labelled `vibem.node`: a restarted node removes its leftovers, and
  the master reports logins still pending when their node reconnects as failed (task 285).
- **API keys** (Anthropic/OpenAI): master vault → env per session.
- **Delivery**: secrets travel only over the authenticated node WSS channel; env secrets live in memory/tmpfs of the
  session, never written to node disk; node-local logins are `0600` (optionally encrypted with a node key). Revoking a
  node stops delivery; "wipe accounts" removes its local logins.
- **Account × node state** tracked by the master (ok, expires_at, last_refresh, invalid reason); invalid → inbox item
  "re-login account X on node Y" with a one-click login flow. Usage limits stay per account (shared across nodes).
  Implemented (task 215 part A): `Account.node_states {<node id>: {state: ok|invalid, reason, invalid_at,
  last_ok_at}}`. An auth failure in a run of a **node login** marks only that node's login `invalid` (one urgent
  `blocked` inbox item "Re-login account X on node Y"); placement skips the pair, other nodes keep using the account;
  a run whose session authenticated sets `last_ok_at`. A vault credential is one credential everywhere: its auth
  failure still invalidates the whole account. `PATCH /accounts/:id {state: ok, node}` / `vibem account set X --state ok
  --node Y` clears one node; `{state: ok}` clears the account and every node. Device login (task 281, node protocol 8
  `account.login` → `command.result {url, code, expires_at}`, later `account.login_done {account_id, ok, error?}`):
  `POST /accounts/:id/login {node}` / `vibem account login X --node Y [--wait]`; the node takes the account's
  single-writer lock, runs `codex login --device-auth` in a throwaway run-image container with the account dir and the
  data-dir tools mounted (as a session would), relays URL + code (ANSI stripped) and keeps the container until the CLI
  exits (code expiry 15 min). Success → the node login is `ok` (`last_login_at`), the node joins `nodes[]` and open
  "Re-login account X on node Y" items are resolved; failure → `account.login_failed` activity. Claude subscriptions
  use `claude setup-token` in the vault (400 for vault accounts). Still open: `expires_at`/`last_refresh` read from the
  login files.
- The exact CLI behaviour (setup-token + env var, device auth inside containers) is verified by a spike task before
  building on it; results go to DECISIONS.md.
- Implementation of the delivery (task 214, node protocol 5): right before it starts a session the node sends
  `secrets.request {run_id}`; the master answers `secrets.result {env}` only for a `starting`/`running` run placed on
  that node and only when the channel is TLS (directly or via a trusted proxy) or loopback — otherwise, and on the node
  for an `http://` non-loopback master URL, the request is refused unless the owner sets
  `VIBEM_NODE_SECRETS_INSECURE=1` (trusted LAN/VPN; since task 260 only a fallback). The env is the project-scoped vault secrets (global secrets such
  as the Gitea admin token never leave the master) plus registered sources (account auth, task 215); each delivery is
  audited as `secrets.delivered` with the names. Internal TLS (decision 44, task 260): on first start the master
  creates its own CA in `<data>/tls/` (EC P-256, 10 years, keys 0600) and a server certificate from it (1 year, all
  local names/addresses plus `VIBEM_PUBLIC_HOSTS` and the host of `VIBEM_RUN_MASTER_URL` — IP literals as iPAddress
  SANs, names as dNSName, task VM-81: a master in Docker never sees the host's LAN IP itself; re-issued on start and
  daily when it has < 30 days left or an address is missing). Provisioning tokens list the certificate's names
  (`cert_hosts`) so the Add-node dialog warns when the bootstrap line's address is not covered. It speaks TLS **on its normal port** next to plain HTTP (the first byte of a connection decides), so
  browsers keep `http://<host>:3100` and nodes use `https://<host>:3100`. Join tokens carry the CA fingerprint;
  `vibem-node join --ca-sha256` fetches `GET /nodes/ca`, checks the fingerprint (no trust on first sight) and from
  then on trusts only that CA (host names are not checked — the CA is the master's own). A node channel over that TLS
  is secure, so secrets need no opt-in. Run sessions reach the master's API over that TLS too (task
  VM-34): `VIBEM_API` is the node's https master URL, the CA goes into the session as a file
  (`/tmp/vibem-master-ca.pem`, `VIBEM_CA_FILE`, `NODE_EXTRA_CA_CERTS`) and the vibem CLI (also as MCP server) pins it
  without checking the host name, like the node — so an address outside the certificate (the egress sidecar's TCP
  forward on restricted networks) works. git checks host names, so every master certificate also carries the fixed
  name `vibem-master` (task VM-580; an older certificate is re-issued for it on start) and a run's git fetches the read
  proxy as `https://vibem-master:<port>/git-proxy/…`, trusting the CA for that URL only (`http.<url>.sslCAInfo` in the
  session git config): in restricted runs `vibem-master` is a network alias of the egress sidecar (port 3100, its TCP
  forward to the master; in `NO_PROXY`), in `full` runs an `/etc/hosts` entry for the master's address as the node
  resolves it, in host-runtime runs (no `/etc/hosts` of their own; task VM-660) `http.<url>.curloptResolve` in the
  session git config pinning `vibem-master:<port>` to that address (loopback included: host runs share the host's
  network). The node reads the served certificate's names before a run (cached 10 min) and keeps the plain port of
  the same master — with a line in its log — when the name is missing, a container run's master address is loopback
  or a host run's git (`git --version` on the node) is older than 2.37; join lines and the Add node hint never offer `vibem-master` as an address.
  `VIBEM_RUN_MASTER_URL` (often plain http) still overrides the session URL, without a CA. Client certificates for nodes (mTLS) are not issued yet; `VIBEM_NODE_TLS=0`
  turns the internal TLS off. The node keeps the values in memory and redacts them from the run's
  spool before anything is written. Into the container they never go as Docker `Env` (kept in the container config on
  the node disk until removal; task 252): the docker runtime sets only `VIBEM_SECRETS_STDIN=1` and writes them as the
  first stdin line (base64 of `export NAME='value'` lines); the run image's entrypoint evaluates that line and execs
  the command with the rest of stdin, so the values exist only in the session's process env (images extending
  `vibemachine-run` must keep its entrypoint). `POST /nodes/:id/wipe-accounts` (`vibem node wipe-accounts`) sends
  `accounts.wipe`; the node removes every `accounts/<id>/` not held by a session.

### 17.31 Provider test kit (run without a subscription) (owner 2026-11-25)
All tests of VibeMachine itself run **without provider subscriptions or API keys**:
- **Mock CLIs** `claude` and `codex` (in `packages/agent-adapters/testkit`, installable into run images/the node data
  dir as a tool version `mock`): flag-compatible with the real CLIs for the options the adapters use, emitting the
  **same output formats** (Claude stream-json, Codex `exec --json`), reading stream-json input (controllers, steer),
  supporting resume by session id, and exiting with the same codes.
- **Scenario DSL** (YAML) drives them: turns with assistant text, tool calls that are **really executed** in the
  environment (shell commands, file edits, `git commit`, `vibem …` calls — so the loop, guards, monitor and merges are
  exercised for real), delays, subagent events, usage numbers, and failure injections: usage limit with reset time,
  credit exhaustion, auth invalid / refresh token used, crash, hang/stall, huge output, malformed line.
- **Scenario library** used by integration and e2e tests and milestone acceptance (M2, M3, M5): happy dev session,
  test session verifying/rejecting tasks, stall, limit → wait/fallback, auth invalid → inbox, merge conflict → merge
  run, guard exceeded, steer message, takeover, controller chat that creates tasks/config via vibem-mcp.
  Task 218: the loop part is `packages/master/test/scenarios.e2e.test.ts` with `scenarios-limits.e2e.test.ts` and
  `scenarios-batching.e2e.test.ts` (in the gate, ~20–30 s each, split for the per-file budget, VM-1932; no Docker):
  a real master on a test port with its in-process node running sessions as **local processes** (`ProcessRuntime` in
  `packages/master/test/scenarios/`: mount targets mapped to their host sources) with the mock CLIs and a freshly
  bundled `vibem`, the sample project's remote a bare repo served over smart HTTP, and a git provider that really
  merges in it; the scheduler is driven pass by pass. Scenarios (`testkit/scenarios/loop-*.yaml`): happy dev → test
  verify → done and merged; test reject → retry → done; stall → cooldown → owner resume; limit → wait; limit →
  fallback provider; auth invalid → re-login item; merge conflict → merge task → merge run → both sides on main and
  the run branch deleted; guard exceeded → run stopped + blocked item. Steer, takeover and controller chat follow with
  M5 (task 315).
- **Record & replay** (task 217): a real session can be recorded (transcript + tool effects) and converted to a
  scenario: `node packages/agent-adapters/testkit/mock-cli.mjs record --provider claude|codex [--cwd <dir>] [--name n]
  <transcript.jsonl|->` (or `recordScenario()` of the testkit) prints YAML with the session id, model, per-turn usage,
  text/thinking, tool calls (shell, write, edit, read, MCP, sub-agents) and failures (limit with window and reset,
  credits, auth, API error); tool effects visible in the transcript become the scenario's `files:` (the workspace a
  new session starts with: files the session read or `cat`, the old text of an edit); other events are replayed as
  `raw` lines. Replaying the scenario through the mock gives the same **normalised transcript**
  (`normaliseTranscript()`: ids, uuids, timestamps, durations, costs and informational events dropped, paths below the
  cwd as `<cwd>`), tested for every fixture.
- **Format-drift conformance** (task 217): the mock's output schema per CLI (`OUTPUT_SCHEMAS` /
  `checkConformance(provider, lines)` of `@vibem/agent-adapters`: event types, discriminated variants such as content
  blocks and item types, required fields and their JSON types; extra fields are not drift) is checked against every
  committed fixture and the mock's own output in CI, so a re-recorded fixture with drift fails the conformance test.
  After a tool update (§17.30) of claude/codex the master asks for the check (config `tools.conformance: on|off`,
  default `on`; `tools.update {conformance: true}`): the node makes **one** cheap real call of the new version — the
  run argv with a one-word prompt at effort `low`, in a throwaway run-image container — only with a free node login of
  the provider (`accounts/<a>/<provider>/`; none or all in use → `skipped`, no call), and returns the outcome in
  `NodeToolChange.conformance {status: ok|drift|skipped|failed, account?, events?, drift?[], reason?}`. Drift opens one
  `node` inbox item per tool, version and node ("Format drift: …") with the issues; a call that fails without drift
  (auth, limit, no result) is `failed` and opens none. Real-provider smoke runs remain rare and opt-in (CLAUDE.md
  rule 5).

### 17.32 Packages via Nix in the node data dir (owner 2026-11-26)
Planned (§17.32.1, task VM-865): Tools and Packages merge into one tool list per scope; Nix stays the install
machinery and `packages.shared`/`packages.project` are derived instead of edited.
System-level packages (what one would `apt install`) are installed **without root into the node data dir via Nix**.
- **Store**: single-user Nix owned by the node service; the store lives in `<node-data>/nix` and is mounted at `/nix`
  (compose: volume mount into the node and into sessions; native install: a bind mount set up once by `install.sh`,
  which runs as root). Only the node's install jobs write the store (single writer); sessions get `/nix`
  **read-only** plus the PATH/`LD_LIBRARY_PATH`/`MANPATH` of their profiles.
- **Sources**: the official binary cache (`cache.nixos.org`, signatures verified, no other substituters unless the
  owner adds one); a **pinned nixpkgs revision** per cluster (global setting) with an explicit "update nixpkgs"
  action showing the version diff of installed packages; building from source only as a fallback, resource-limited.
- **Scopes / profiles**: `shared` (node-wide, every project sees it) and `project:<slug>` (only that project);
  a run gets shared + its project profile. Package lists are **declarative and replicated**: global list and per-project
  lists (with the nixpkgs revision = lock) live in the master; every node converges to them (install/remove as jobs),
  so a new node or a project moved to another node gets the same packages.
- **Who installs**: owner (UI/CLI), controllers (vibem-mcp), and agents during a run via `vibem tool add <attr>`
  (since VM-874; `vibem pkg install` is its deprecated alias; the run waits for the job). **Policy for agents**
  (config `tools.agent_policy`, VM-1732; formerly `packages.agent_policy`): `catalog` (packages from the tool catalog install automatically, others need
  approval — default), `ask` (everything needs approval), `allow`.
  Approvals are inbox items with package name, version, size, and the requesting task.
- **Visibility and control** — **Packages UI**, since VM-875 part of the one **Tools** section (§17.32.1: Settings →
  Tools with Tools / Projects / Advanced (Nix), Project → Settings → Tools, the node page's Tools tab; the old Packages
  links redirect there):
  search nixpkgs (name, description, version), installed packages per scope with version, size, who installed it and
  why (task/run), which nodes have it (status per node), install / remove / upgrade / pin, pending approvals, nixpkgs
  revision + "update" with diff preview, store disk usage + "collect garbage" (job). CLI `vibem pkg
  search|ls|install|rm|upgrade|pin|approve|gc`, same tools in vibem-mcp.
  The node page's Tools tab (VM-1267, `GET /nodes/:id/packages`) shows every Nix profile of that node — the shared one
  and each project's — with its generation, state (in sync / syncing n/m / failed / stale) and the versions of the
  project entries, the tools of the node's tool dir that no list names, and Retry (a sync, or an update for a tool) and
  Logs (the last lines of Nix's output; the node keeps what its last converge of each profile failed on in
  `<data>/nix/var/vibem/failures.json`) on a failed row.
  The catalog collapses long groups to the rows that matter (on every node, failed, pinned, open, unsaved) plus a few
  ("Show n more in <category>", only in the unfiltered list), and a tool's drawer shows the registry's newest version,
  when it was checked and Check now (`GET|POST /tools/catalog/:name/latest`, VM-1268).
- **Relation to tools**: agent CLIs (claude, codex) and Playwright browsers keep their official installers (§17.30,
  decision 45); other catalog utilities (ripgrep, jq, ffmpeg, …) may use nixpkgs as their source. Language package
  managers (npm/uv/cargo/go) into `tools/` stay available for language-level tools. Project-specific needs that require
  real apt/root stay in the project `.vibemachine/Dockerfile`.
- **GC**: unused store paths are collected by the node GC (§4.7.1) after profiles change; disk usage counts toward the
  node's disk budget.
- Implemented on the node (task 297, `packages/node/src/nix.ts`; decision log 2026-11-26): every Nix write runs in a
  throwaway run-image container with `<node-data>/nix` mounted read-write at `/nix` as the node's uid, one at a time;
  the node process itself never runs Nix (so the compose master needs no `/nix` volume). First use bootstraps the
  pinned official release (Nix 2.31.2 tarball, sha256 checked, no installer/root/daemon). Layout:
  `/nix/var/vibem/profiles/{shared,project-<project id>}` (+ GC roots in `/nix/var/nix/gcroots/vibem/`),
  config `/nix/var/vibem/etc/nix.conf` (cache.nixos.org only, `require-sigs`, `sandbox = false`, `max-jobs = 1`,
  `cores = 2`), fetcher cache `/nix/var/vibem/cache`. Install = `nix profile add github:NixOS/nixpkgs/<rev>#<attr>`.
  Node protocol 11: `packages.converge {revision, profiles[{scope, project_id?, attrs[]}]}` makes the named profiles
  hold exactly those packages (missing added, extra removed, other revisions re-installed; per-package failures
  reported), `packages.list`, `packages.gc`. Sessions mount `/nix` read-only once Nix is bootstrapped and get the
  project's then the shared profile's `bin` on PATH (after data-dir tools) and `MANPATH`; no `LD_LIBRARY_PATH`. The
  store counts as `disk_usage.nix_mb` and the disk GC's first step `nix_store` collects unreferenced paths.
- Implemented on the master (task 298): the lists are **config** (`packages.shared` global, `packages.project`
  effective per project, the commit pins of `tools.pins`, `packages.nixpkgs`, `packages.channel`, `packages.catalog`,
  `tools.agent_policy`; config §5), so changes have history, undo and `config.changed` audit. A `package_sync` job
  per connected node (protocol ≥ 11) runs on node connect (only when anything is wanted — no Nix bootstrap for
  nothing) and on every `packages.*` change; it converges the shared profile and every live project's profile and
  empties profiles of projects that no longer want packages. Failed packages → one `node` inbox item per node and
  package. `package_gc` jobs collect the store. API `/packages` (API.md), CLI `vibem pkg ls|install|rm|pin|sync|gc`.
  Sessions list both profiles on PATH from the start and see `/nix` live, so a package installed during a run is
  usable at once.
- Agent requests (task 305; since VM-874 `vibem tool add <attr>`, `POST /tools/requests`): `vibem pkg install <attr>`
  inside a run (`VIBEM_RUN_ID` set) calls `POST /packages/requests` and waits (default 30 min) until the packages are
  on the run's node — the session already has the project profile on PATH and `/nix` live, so the run continues
  with them. `tools.agent_policy`: `catalog` (default; packages in
  `packages.catalog` are added at once), `ask`, `allow`; everything else becomes an `approval` inbox item (gate
  `package_install`) whose approval adds the packages to the project list (audited as the answering owner); a
  rejection ends the wait with exit 1. The vibem-mcp tools (`pkg_search`, `pkg_list`, `pkg_install`) come with the
  built-in MCP server (task 144).
- Search and updates (task 304): every channel release publishes `packages.json.br` (attr → version, description;
  ~380 MB of JSON); the master streams it once per revision (`nixpkgs_index` job, never the whole document in memory)
  into `<data>/nixpkgs/index-<rev>.tsv` and answers `vibem pkg search` from it; with the cluster revision indexed,
  installing an unknown attribute is refused with suggestions. "Update nixpkgs" = a `nixpkgs_preview` job (the
  channel's current commit via `channels.nixos.org/<channel>/git-revision`, an older commit's release via the
  release bucket listing) listing version changes of every listed, unpinned package; applying sets
  `packages.nixpkgs`.

#### 17.32.1 One tool list: Tools and Packages merged (owner 2026-12-06, decision 71; planned, task VM-865)
Today a utility can be added twice: as a `nix` catalog entry in `tools.preinstall` (§17.30) and as an attribute in
`packages.shared` / `packages.project` (above). The owner sees both under two pages. The target has **one list per
scope and one way to add a tool**. Nix stays as the install machinery underneath.
- **The lists.** Owners, controllers and agents edit only these:
  - `tools.preinstall` (global layer): what every node has. `tool` entries install as today (`tool_preinstall`);
    `mcp` entries through `mcp.install`; `nix` entries go into every node's shared profile. `tools.exclude.<node>`
    still drops entries per node.
  - `tools.project` (effective per project, any layer from global down, like `packages.project` today): what the
    project's runs have besides the global list. `nix` entries go into the project's profile on every node; `tool`
    entries join `run.start.needs` and `mcp` entries (enabled MCP catalog servers) `run.start.mcp_installs`, so a
    node installs them before the project's run starts there, whether or not `mcp.<mode>` configures the server for
    the session (VM-896). `tools.require` reads as an alias: runs install the union of both until the migration
    moves it. A project-layer value replaces a global-layer one (config arrays are leaves, §5);
    the global-layer value is a default for projects that set none, not a second node-wide list.
  - Entries are catalog names (seed or `tools.custom`) or `nix:<attr>` for a nixpkgs attribute outside the catalog.
    `tools.preinstall` takes up to 500 entries (today 50, the size of `packages.shared`).
- **Adding a package that is not in the catalog.** The owner adding attribute `a` that no catalog entry has (UI, `vibem
  tool add a`) creates a `tools.custom` entry `{attr: a, category, description from the nixpkgs index}` under a name
  derived from the attribute (lower case, `.` → `-`, `-2`, `-3`, … on a collision) and lists that name; so does the
  global controller, which may already add custom entries. A project controller, or an approved agent request, lists
  `nix:a` in the project list instead and leaves the catalog alone: the catalog is global and owner-curated.
- **Derived Nix profiles.** The node's shared profile = the `nix` entries (catalog `attr` or `nix:` value) of
  `tools.preinstall` minus `tools.exclude.<node>`; a project's profile = the `nix` entries of its effective
  `tools.project`. `package_sync` runs on every change of these keys (and of `tools.custom`). `packages.shared` and
  `packages.project` are no longer edited. Until the migration below is applied they are still read and unioned into
  the derived profiles, so an upgrade never removes a package.
- **Agent requests.** `vibem tool add <name|attr…>` inside a run (and `vibem pkg install`, its alias) calls
  `POST /tools/requests` (alias `POST /packages/requests`) and waits as today. The policy key is
  `tools.agent_policy` (owner-only like before; since VM-1732 the only one: `packages.agent_policy` migrated into it): `catalog` adds the packages on the
  agent allowlist `packages.catalog` at once and asks for the rest; `ask`; `allow`. The allowlist stays a list of its
  own and is not the tool catalog: the seed catalog has tools (scanners, SDKs) that agents should not add unasked, so
  the auto-allowed set does not change. An added or approved request lists the packages in the project's
  `tools.project` (as catalog names where a `nix` entry has the attribute, else `nix:<attr>`).
- **What stays Nix machinery** (shown under Tools → Advanced (Nix), keys unchanged): `packages.nixpkgs`,
  `packages.channel`, the agent allowlist `packages.catalog`, update nixpkgs with the version diff, `package_sync`,
  `package_gc`, store usage, and the list of pinned packages. **One pin list** (VM-1732): `tools.pins` holds a tool
  version for `tool` entries and a 40-hex nixpkgs commit for a package's attribute (the value tells which,
  `pinKind`); readers of tool versions ignore commits and the Nix profiles read only commits. `packages.pins` is
  migrated into it.
- **Rights do not change.** Who may patch `packages.shared`/`packages.project` today may edit `tools.preinstall` /
  `tools.project`. Custom catalog entries stay owner-only (`POST /tools/catalog/custom`). `tools.agent_policy` joins
  the owner-only security keys (§5, task 306) in place of `packages.agent_policy`.
- **API and CLI.** `POST /tools/list {add[], remove[], project?}` resolves names and attributes (custom entry or
  `nix:` as above) and patches the right layer in one audited change; `GET /tools/list[?project=]` returns the
  entries with source, catalog data and per-node state (tool version or Nix package version, `ok | pending | missing
  | failed`). CLI: `vibem tool add|rm <name|attr…> [-p <project>]`, `vibem tool ls [-p]`, `vibem tool search <text>`
  (catalog plus nixpkgs index). `vibem pkg install|rm` are deprecated aliases that call the tool commands, with
  the standard warning (removed in v0.6.0 on or after 2027-02-04, `docs/COMPATIBILITY.md`; VM-862, VM-913);
  `vibem pkg ls|search|pin|sync|gc|update-nixpkgs` stay for the machinery. The MCP
  tools follow the API (VM-801 decision: generated, CLI first).
- **UI.** One Tools section (global settings, project settings, the node page's tools tab): the catalog by category on
  top, search and add any nixpkgs package below, per tool its source, version per node, preinstall or on demand
  (project), update policy and pin; Tools → Advanced (Nix) holds the machinery. The Packages pages redirect to it.
  Layout per the design task VM-877.
- **Migration** (`POST /tools/migrate {dry_run}`, `vibem tool migrate [--apply]`; owner only; not automatic). Per
  layer: `packages.shared` attributes not covered by a `nix` entry of `tools.preinstall` join it as the catalog name
  that has the attribute, else as a new custom entry (owner-set list); `packages.project` attributes join that
  layer's `tools.project` as a catalog name or `nix:<attr>` (no new catalog entries from project lists);
  `tools.require` joins the same layer's `tools.project` and is dropped (VM-896; a project layer that sets any of
  these keys gets its effective `tools.require` too, so what its runs install does not change). A project layer's
  `packages.shared` (accepted there but never read: only the global layer's feeds the shared profile) is dropped
  without moving anywhere (VM-916).
  The dry run returns the config diff per layer and the derived profiles per node and project before and after. Apply
  refuses unless every profile is the same set or a superset, writes one config change per layer (history, undo) and
  then drops the legacy keys from those layers. Reading the legacy keys keeps working for the deprecation window.
- **Prompts and docs.** Run and controller prompts, skills and docs name one command for "I need tool X": `vibem
  tool add`.
- Split: contract VM-871 → config model VM-872 → migration VM-873, CLI VM-874, UI VM-875 (design VM-877) → prompts
  and docs VM-876.
- **One agent policy and one pin list (VM-1732).** The startup config sweep (and every patch) migrates per layer:
  `packages.agent_policy` → that layer's `tools.agent_policy` (a value the layer already has there wins; a stored
  `tools.agent_policy: null`, which meant "the older setting", goes, so the layer inherits), `packages.pins` → that
  layer's `tools.pins` (a key it already pins there keeps its value); each change is in the layer's migration notice.
  The effective policy and pins are what they were, so runs get the same tools and packages. `tools.agent_policy` is
  no longer nullable (default `catalog`). `tools.require` stays the only require list (Nix packages have none). The
  legacy package lists keep their owner-run migration below.
- Implemented so far (task VM-872): config `tools.project`, `tools.agent_policy` (then nullable and resolved per
  layer before `packages.agent_policy`; one key since VM-1732), `nix:<attr>`
  entries and 500 entries in `tools.preinstall`; derived shared/project profiles (unioned with the legacy lists) and
  `package_sync` on `tools.project` changes; the `tool_preinstall` job reports `nix:` entries as `packages`;
  `GET`/`POST /tools/list` (`packages/master/src/tools/list.ts`) and `POST /tools/requests`; agent requests and their
  approvals list packages in `tools.project`. The migration is `POST /tools/migrate` (task VM-873,
  `packages/master/src/tools/migrate.ts`; a catalog name a node excludes moves as `nix:<attr>`, since the legacy list
  ignored exclusions). CLI (task VM-874): `vibem tool add|rm|ls|search|migrate` (`tool ls` without `--node` = the
  list; with `--node` the node's installed tools as before); `vibem pkg install|rm` warn on stderr and call the tool
  list (inside a run: `POST /tools/requests`). The UI and prompts follow in VM-875/876.

### 17.33 Any git, no mandatory Gitea (owner 2026-11-26)
Planned (§17.44): git providers become integrations of kind `git`; projects pick one through the `repo_host` role.
Gitea is one optional provider; VibeMachine works with **any git remote**.
- **Providers** (`GitProvider` with capability flags; features degrade gracefully when a capability is missing):
  - `builtin` — **default when nothing else is configured**: bare repos hosted by the master (`<data>/git/`), served
    over smart HTTP at `/git/<slug>/<repo>.git` with VibeMachine tokens (owner, run-scoped read/write to its project,
    node). Zero external dependency; repos are included in backups; can later be pushed/mirrored elsewhere.
    Implemented (task 322): the default of every image (`VIBEM_DATA_DIR` set, no `VIBEM_GITEA_URL`); a checkout without
    a data dir keeps `none`. Repos live in `<data>/git/repos/<slug>-<repo>.git` and are served at `/git/<slug>-<repo>.git`
    (flat provider names as with Gitea, not `/git/<slug>/<repo>.git`); clone URLs use `VIBEM_GIT_BASE_URL`, else
    `VIBEM_RUN_MASTER_URL`, else `http://<VIBEM_HOST>:<port>` (`127.0.0.1` when bound to `0.0.0.0`/`::`). Basic auth with an owner API token (everything) or a scoped
    token the provider issued for a run (its project's repos; read or write); `main`/`merge_to` are protected by a
    pre-receive hook (only the owner/master moves them). Merges and seeding run in the bare repos. Backups (task 101)
    must include `<data>/git`.
  - `generic` — any URL (GitHub, GitLab, Bitbucket, Forgejo, a plain ssh/https server, …) **without** using a provider
    API: credentials from the vault (https token or user/password) or an **SSH deploy key per project** generated by
    the master (public key shown to the owner to add on the remote; `known_hosts` pinned on first connect, changes
    raise an inbox item). No repo creation (the owner gives URLs, or the project uses `builtin`), no scoped tokens (one
    credential per remote, delivered per session), no PR mode. An ssh repo may have a key of its own instead
    (VM-2176): wherever an ssh URL is entered (Add repo, repo settings, New project; `vibem repo add|set`) an "SSH
    key" field offers generating an ed25519 pair (`POST /secrets/ssh-key`: private key in the vault, the public key
    shown with the provider's deploy-key page), pasting/uploading a private key, or an existing vault secret; left
    empty it warns that the project deploy key is used (`ssh_key_missing`, a controller's warning names the
    `vibem chat request secret` that asks the owner). **Test access** (`POST …/repos/:repo/test-access`) runs
    `git ls-remote` from the master with that key against the pinned host keys only; a host not pinned yet (or whose
    key changed) is not connected to but answered with its fingerprints, pinned when the owner sends one back.
    After a successful read it checks push rights without pushing (VM-2184): the `git-receive-pack` ref
    advertisement with the same key or credential (ssh: `git ls-remote --upload-pack=git-receive-pack`; http(s):
    `GET info/refs?service=git-receive-pack`, which hosts answer 401/403 for a credential that cannot write), so a
    read-only token or deploy key shows "read ok · push refused (403): the credential cannot write" instead of
    "Access ok". For a repo the project's git integration hosts (provider access) it also reads `merge_to`'s branch
    protection for the integration's user (Gitea/Forgejo `user_can_push`, GitLab `can_push`; GitHub tells only that
    the branch is protected); a merge target that user may not push to fails the test for `direct` integration.
    Read-only and reference repos are not probed.
    New project › Existing repository and the setup wizard's first project test the remote the same way before they
    create the project (VM-2185, `POST /git/remote-access` with the form's credential or key, never stored; an
    http(s) remote the project's provider hosts with the provider's credential; an ssh remote without a key only for
    its host key, `no_key`): a failure (not found, authentication required, untrusted host, unreachable) is shown
    under the URL with its fix and the button becomes **Create anyway**; a push the remote refuses (VM-2184, the
    same receive-pack probe) blocks the same way, with the fix to give a credential or key write access.
  - `gitea` (existing), `github` / `gitlab` with APIs (repo creation, PR mode, issue sync).
    Implemented (task VM-16): owners add them like Gitea instances (`POST /git/providers {kind: github|gitlab}`,
    Settings › Git, `vibem git provider add --kind`). GitHub: github.com or a GitHub Enterprise Server, a personal
    access token (classic `repo` + `delete_repo`, or fine-grained Administration/Contents/Issues/Pull requests); GitLab:
    gitlab.com or self-managed, a token with the `api` scope, repos in a group (`team/sub`) or the token user's
    namespace. Capabilities: repos, pull requests, branch protection, server merges; **no per-run tokens** (neither
    mints repo-scoped tokens from a personal token): like Gitea's regular mode the node clones, fetches and pushes
    with the provider token (`gitCredential`: the GitHub login / `oauth2` + token), which never enters the container;
    runs fetch through the master's read proxy. Seeding is one commit (GitHub: Git Data API, an empty repo's first
    contents-API commit replaced by a root commit; GitLab: the commits API). Merges: GitHub fast-forwards by moving the
    ref (no force) when `base` is an ancestor of `head`, else a merge commit via the merges API (409 = conflict, files
    from the compare); GitLab merges through a merge request the master opens and merges at once (it has no API to
    move a branch), polled until GitLab has checked it, so fast-forward vs merge commit follows the GitLab project's
    merge method. Branch protection: GitHub one repository ruleset `VibeMachine protected branches` (no deletion, no
    force push; private repos need a paid plan), GitLab protected branches (Maintainers push/merge, no force push).
    PR mode and issue sync (§17.13) poll them like Gitea; GitHub inline review comments are folded into their review
    (their own id sequence), GitLab "approved"/"requested changes" system notes are review verdicts. Webhooks
    (§17.13, task VM-781) make sync immediate: GitHub hooks are signed (`X-Hub-Signature-256`; the token must manage
    repo hooks — classic `admin:repo_hook`, fine-grained Webhooks), GitLab hooks carry the secret as `X-Gitlab-Token`
    (Maintainer access); `push_events` is true for both.
  - **Several at once** (decision 59, task 411): the `git_providers` table lists `none`, `builtin` (with a data dir),
    the env-configured Gitea and plugin providers (seeded at start, `env`) plus Gitea instances the owner adds
    (owner-only API, `GET /git/providers`). One is the **default for new projects** (`VIBEM_GIT_PROVIDER` on a fresh
    install, then the stored choice); `POST /projects {git_provider}` picks another (owner only). Every project records
    its provider (`Project.git_provider`; projects from before are pinned to the provider of then) and keeps it when
    the default changes: repo creation, protection, scoped run tokens, merges, mirrors, memory export and MCP filters
    resolve the provider per project. The built-in hosting is served whenever the master has a data dir.
    Moving a project (task VM-1355): the owner pushes its repos to the new provider and points their remotes there,
    then `POST /projects/:id/git-provider` switches `git_provider` (refused while a repo the old provider still hosts
    is not on the new one); the old provider's PR/issue links are dropped. A provider whose credential expires within
    a session (a GitHub App installation token) serves the node's clones and pushes through the master's git proxy
    (node token, `VIBEM_GIT_NODE_PROXY_REPOS`), never a copy held on the node.
  Implemented (task 332): `repo.credential` names the vault secret of a generic http(s) remote; the master sends it
  to the run's node only (`VIBEM_GIT_REMOTE_CREDS` in the session env, stripped before the container starts — there is
  no read-only variant to give the run), and the node fetches and pushes the run branch with it, scoped to
  the remote's origin. Repos with a credential are never provisioned, protected or given provider tokens; post-run
  merges of them are node-side (task 333).
  Owner keys (task VM-833): on an SSH remote `repo.credential` names a vault secret with the owner's own SSH private
  key (unencrypted OpenSSH or PEM; checked on save), used instead of the project deploy key by the master's SSH bridge
  and master-side merges; like the deploy key it never leaves the master. The Repos page card and `vibem repo show`
  say what such a generic remote authenticates with and what it does not get (pull requests and issue sync, repo
  creation, per-run tokens, branch protection, push events: polled only over http(s) with a credential).
- **Merges without an API**: the node merges in a throwaway repo (fast-forward, else merge commit) and pushes `merge_to`
  with the remote's credential; conflicts → merge task as before.
  Implemented (task 333): node protocol 14 `git.merge` on the **run's node** (it has the credentials) for generic remotes
  with a vault credential; the master sends the credential only over TLS/loopback (like session secrets). SSH remotes
  merge **on the master** (task VM-963): the same steps in a throwaway bare repo under `<data>/ssh-merge/` with the
  deploy key (0600 in a 0700 dir, removed afterwards) and the bridge's locked-down ssh options; `git.merge` has no SSH
  field any more. A `merge_to` that moved between fetch and push is refused
  by the remote (no force) and reported as `run.merge_failed`; an offline node too. Conflict-branch cleanup (task
  300) stays provider-only — on generic remotes the old conflicting branch is kept. PR mode (§17.13) requires a provider with
  `pullRequests`.
- **Events without webhooks**: `generic` remotes are polled (configurable interval) for external pushes.
  Implemented (task 334): the master runs `git ls-remote --heads` with the repo credential every `git.poll_minutes`
  and publishes `repo.pushed` per branch moved/created/deleted outside VibeMachine (run branches and commits of recent
  `task.merged`, `run.merged`, `config.synced` and `memory.exported` events are skipped). Provider repos get the same event from their
  push webhooks (§17.13, task VM-784). The first poll after a master start only records the heads. SSH remotes are polled
  too (VM-964): `git ls-remote` over SSH with the repo's key (its own vault key, else the project's deploy key) and the
  pinned host keys only, from the master like the merges below. Mirror pushes (task 335) fetch an SSH source the same
  way; mirror targets stay http(s) URLs.
- **SSH deploy keys** (implemented, task 323): `GET /projects/:id/deploy-key` (generated on first use, ed25519, private
  part in the vault), `rotate`; host keys pinned on the first run of a project with that host (`ssh-keyscan` from the
  master); only the master connects, strictly against the pinned keys: the git proxy's SSH bridge (fetch and pushes of
  runs and nodes, §4.2 read proxy), the master's merges (VM-963), the remote poller and mirror sources (VM-964). Nodes never get the key or the host keys (task
  VM-963; before it they got both in the session env). A connection that fails with "Host key verification failed"
  makes the master rescan: a different key is stored as pending (`GET /known-hosts`), `known_host.changed` is
  published and an urgent inbox decision asks the owner; accepting (item or `POST /known-hosts/:host/accept`) pins it.
- **Project machine account** (implemented, task VM-795): `GET /projects/:id/git-account` shows the account whose
  per-run scoped tokens runs, terminals and scripts get (`mode: machine`, login `vibem-<slug>`; Gitea admin mode and
  the built-in server), whether it exists yet, its token count where the provider knows it without side effects (the
  built-in server; Gitea would need a password reset to list them) and the project's live runs; `regular` (Gitea
  regular mode, hosted providers: the node uses the provider token) and `none` have no account. There is no long-lived
  project token to show (task 238), so "Re-issue" (`POST …/git-account/reissue`, owner) deletes the account with every
  token it holds after a suspected leak, queued behind the token calls for that principal; the next run creates it
  again. Refused (409) while runs of the project are live and without a machine account. Repos page: a line under the
  provider line; CLI `vibem git account show|reissue`.
- **Mixed projects**: each repo of a project may use a different provider/remote (e.g. workspace on `builtin`, code on
  GitHub via `generic`), and a repo can have extra **mirror remotes** (push-only, gated like `push_public`).
  Implemented (task 335): `repo.mirrors[{name, url, credential, auto}]` (owner-only field, http(s)); pushes are
  `mirror_push` master jobs from a master-side fetch cache, never forced. The owner pushes directly (API/CLI);
  `auto` mirrors follow every merge into `merge_to` (at a run's end or when a task goes to review, VM-2291) through a
  `push_public` approval item when the gate is on.
  Refs pipelines write (VM-1389): a pipeline `git` step that moves a branch (`merge`, e.g. `nightly-promote`'s
  develop → `main`) or creates a tag (`tag`, a release `vX.Y.Z`) pushes that branch or tag to the repo's auto mirrors
  by the same rules (scan, `push_public` for public mirrors); the job's `branch` is then `refs/tags/<name>` for a tag,
  which is never moved on the mirror (a different tag of that name fails the push).
  `public` (task VM-1365, absent = true): `false` marks a private backup mirror (e.g. a self-hosted backup) whose auto
  pushes skip the `push_public` gate — no approval item per merge — while the pre-push scan still runs; only `false` is stored. Repos page: a **Public mirror** switch in the mirror dialog and a `private` pill;
  CLI `vibem repo mirror add … --private`, `repo mirror set … --private|--public`, `repo set --mirror name=url,private`.
  Failures (task VM-59): the job error names the step (fetch from the source / push to the mirror), keeps git's
  `remote:` lines (up to 2000 characters) and adds a hint for the usual causes (credential refused, token without
  write access, non-fast-forward, branch protection/ruleset, GitHub push protection, repo not found). A push that
  fails for good raises a `health` item at once (key `mirror:<repo id>:<mirror>`, with the error and the retry
  command); the mirror's next successful push (`repo.mirrored`) resolves it.
  **Diverged mirrors** (task VM-1561): when the mirror's branch has commits the source lacks (someone pushed to the
  mirror directly), the job fails at once before the scan (result `{status: diverged, mirror_sha, dropped[{sha,
  author, date, subject}] (≤ 50), dropped_count}`; the mirror's branch is fetched into the cache to list them) and opens
  one owner-only approval item per repo/mirror/branch instead of a health item, "Mirror diverged: <repo> <branch> on
  <mirror>" (gate `mirror_reset`, raised by the master only) listing the commits a reset drops, with **Reset mirror to
  source** (pushes again with `reset_from` = the head shown) and **Leave diverged**. `reset_from` (also `vibem repo
  push-mirror … --reset <mirror sha>`) overwrites the mirror's branch with `--force-with-lease` on that head: a mirror
  that moved since is refused with the new list. A one-way mirror (`force: true`, only `true` is stored; Repos page
  **One-way mirror** switch and `one-way` pill, `vibem repo mirror add|set … --force`, `set … --no-force`) resets on
  its own the same way. Every reset is logged as `repo.mirror_reset {repo, mirror, branch, sha, from, dropped,
  dropped_count, job_id}` and the job log lists the dropped commits. Tags are never reset. Setting up a public GitHub mirror:
  `docs/PUBLISHING.md`. Managing mirrors (task VM-870): the Repos page's Mirrors section per repo (owner: add / edit /
  remove, the `auto` switch, credential picked from the vault or pasted, "Push now" with a branch; last scan, last push
  and the last push result per mirror; a note with a link to the gates setting when `push_public` is gated; read-only
  for everybody else) and `vibem repo mirror ls|add|set|rm` change one mirror and send the others back as they are.
  Project settings show `gates` as a checkbox per shipped gate with its description (custom gates stay addable).
  **Pre-push scan** (task VM-869): before every mirror push (auto after a merge, `vibem repo push-mirror`, approved
  items) the job scans the commits the mirror lacks — the branch tip `--not` every mirror head (`git ls-remote`) the
  cache has; the whole history on the first push — with gitleaks (`gitleaks git --log-opts=<range>`, the repo's
  `.gitleaks.toml` at the tip if present, else its default rules), a blob-size limit (`mirrors.max_blob_mb`, default
  50: blobs of the range over it) and denied path patterns (`mirrors.denied_paths`: files the range's commits add or
  change; a pattern without `/` matches the file name). Each finding has a fingerprint `<commit>:<file>:<rule>[:<line>]`
  (gitleaks' own for secrets); fingerprints in `mirrors.scan_allow` (owner-only, `*` as commit = any commit), the
  repo's `.gitleaksignore` at the tip or the job's one-off `allow` list are dropped, and so are secrets on a line with
  `secret-scan: allow` or `gitleaks:allow` (VM-1310). Matches are redacted (first 4
  characters of long secrets + length) everywhere. Without a gitleaks binary on the master (`$VIBEM_GITLEAKS` or
  PATH; the image ships a pinned one) the scan fails closed with a `gitleaks-unavailable` finding. Findings fail the
  job at once (no retry; result `{status: blocked, scan}`) and open one owner-only approval item per repo/mirror/branch,
  "Mirror push blocked: <repo> <branch> to <mirror>" (gate `mirror_scan`, raised by the master only, never answerable
  by a controller even with `allow_approvals`), listing commit, file, rule and redacted match, with the options
  **Fix and retry** (files a prefilled bug task; the next push scans again), **Allow this once** (pushes with exactly
  these fingerprints allowed, audited as `repo.mirror_scan_allowed`), **Mark false positive** (adds the fingerprints —
  denied paths as `*:<file>:denied-path` — to the project's `mirrors.scan_allow`, then pushes again through the gate)
  and **Leave blocked**. Under `push_public` an auto push is first a scan-only job (`await_approval`): a clean scan
  returns `{status: awaiting_approval, scan}` and only then opens the approval, whose card starts with `scan: clean
  (N commits, gitleaks vX, t s)`; approving runs a push job, which scans again (new commits included). Without the
  gate a clean scan pushes straight away. Results (`scan {status, commits, range, gitleaks, duration_ms, findings,
  allowed, at}`) stay on the job (`vibem job logs` has one line per finding and the summary) and the Repos page shows
  the last scan and last push per mirror from the project's `mirror_push` jobs. Merge commits' own changes are not
  path-checked (their blobs are size- and gitleaks-checked).
- **Settings → Git**: list of providers/credentials (builtin, generic remotes, Gitea, …), capability badges per provider,
  "test connection", deploy-key display/copy, known_hosts fingerprints.
- **Commit identity** (task VM-1337, owner request 2026-12-08): config `git.identity.name`/`.email` (default
  `VibeMachine agent <agent@vibemachine.invalid>`, a project layer overrides it; owner-only like the other strict keys,
  so no agent rewrites the author of platform merges) is author and committer of everything VibeMachine commits for a
  project: the session git config's `[user]` and the workshop/WIP auto-commits (run start `git_identity`, written by
  the node; older nodes ignore it and keep the default), platform merge commits (built-in provider, SSH merges on the
  master, node-side merges via `git.merge`'s `git_identity`), config sync, memory export, workspace seeding and folder
  import (the push token carries the project's `identity`). Provider API merges (Gitea, GitHub, …) stay the provider
  account's. The name may not contain control characters, quotes, backslashes or `< >`; the e-mail must be
  `local@dotted.domain`. Read at dispatch and per merge, so a change applies from the next run or merge; running
  sessions keep theirs. The run's system log records `commits as <name> <email>`. UI: the `git.*` rows on
  Integrations › Git (global) and Project › Settings › Git (the project's value with its source).

#### 17.33.1 Dependency vulnerability scan (task VM-1134)
`security.vuln_scan` (global/project, owner-only like every `security.*` key): `off` (default), `weekly` or `daily`.
An hourly check (first run 15 min after the start) queues one `vuln_scan` master job per project repo (not reference
repos, http(s) remotes only) and period (job key `vuln:<repo id>:<YYYY-MM-DD>` or `…:w<Monday>`). A failed or cancelled
job waits for the next period. The job fetches `merge_to` shallowly into `<data>/vuln-scan-cache/<repo id>.git`,
copies the tip's lockfiles (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`, `go.sum`, `go.mod`, `Cargo.lock`,
`poetry.lock`, `Pipfile.lock`, `uv.lock`, `composer.lock`, `Gemfile.lock`, `requirements*.txt`; none under
`node_modules`; at most 200) into a temp dir and runs `trivy fs --scanners vuln --severity <threshold and above>`. The
vulnerability DB lives in `<data>/trivy-cache`: about 1.8 GB after the first download, which is why the scan is off by
default. trivy 0.77.0 is pinned in the image (sha256 per arch, `THIRD_PARTY.md`); it is not in the native bundle.
`VIBEM_TRIVY` points elsewhere, and without trivy the job fails at once. Findings at or above
`security.vuln_severity` (`low|medium|high|critical`, default `high`) are reported per `security.vuln_report`. `inbox`
(default) sends one project notice per scan (§4.5 `notice`, nothing to answer): the packages with their IDs and fixed
versions. `tasks` files one bug task per vulnerable package and lockfile (critical = priority 0, high = 1, medium = 2,
low = 3; labels `security`, `dependencies`), and an open task with the same title is not filed again. Job result
`{repo, branch, sha, lockfiles, scanner, findings, by_severity, report, items}`.

### 17.34 Workshop projects (owner 2026-11-26)
Project `kind: product | workshop`. **Workshop** = ad-hoc / one-off or rarely revisited work (e.g. debloating a TV over
adb, tweaking a tablet), chat-first, no autonomous loop.
- **Defaults**: scheduler off, no milestones/tasks required (optional backlog), one folder of files instead of declared
  repos — silently auto-committed to a `builtin` git repo after each chat turn for history/undo; network + device
  access as configured; same controller, chats, workbench, memory, packages, MCP, skills as products.
- **Quick create**: the global controller creates a workshop from a sentence ("clean up the TCL TV") — name, folder,
  first chat; no setup wizard. UI "New → Workshop".
- **Memory**: every chat gets an automatic summary (what was done, device/system state, open ends, files touched) so a
  visit months later starts with context.
- **Runbooks (recipes)**: the agent (or owner) saves a repeatable procedure from a chat as a runbook (title, steps/
  prompt, required devices/tools, inputs, expected result). Run it on demand (button/CLI/controller) or on a schedule
  (cron, rare: monthly, or trigger "device came online"). **Default for scheduled runbooks: ask first** — an inbox item
  "Run runbook X now?" with Run/Skip/Snooze; per runbook the owner can switch to `auto` (run and report). Result →
  notification + memory entry + artifacts.
- **Devices** are node resources (§4.8, tasks 92/93): adb over network/USB, serial, etc., with `protect` and approvals
  for destructive steps (flash, wipe, uninstall system packages).
- **Sleep**: after N idle days (default 14) a workshop goes dormant (no containers, caches GC'd, files/memory/runbooks
  kept) and wakes on the next message or runbook run; optional TTL → auto-archive.
- **Attached repos**: a workshop may list existing git repos (any provider/URL, §17.33 — e.g. an upstream debloat
  tool) with a target path and ref; they are cloned or fetched (fast-forward) **before every chat session and runbook
  run starts**, so the agent always works with current code; local changes in them are kept on a workshop branch.
  What the fetch brought (task VM-772): the node reports, on the run log's `workspace` step, each non-workspace repo's
  tracked branch (reference: `default_branch`, else `merge_to`), its head before and after and the new commits; the
  master records event `run.repos_fetched {workshop, repos[]}`. The chat transcript shows it as a system tool row
  (`✓ wake  workspace restored · fetched uad (main → 4f1a2c9, 6 new commits)`; `fetch` outside workshops; never folded
  into a group of the agent's tool calls) and the workshop's right column shows each attached repo's head and fetch
  time from the newest such event.
- **Promote** a workshop to a product (adds repos, backlog, loop) with one action; **import** a plain folder (e.g.
  `debloatTV`, `LenovoTabTweaks`) as a workshop — files copied/linked, memory summary generated from README/notes.
- *Implementation (task 328):* `Project.kind` (`product` default | `workshop`, set at `POST /projects`); the folder of
  files is the project's ordinary `workspace` repo (on the project's git provider, `builtin` on a fresh install). The
  scheduler skips workshops; owner "Run now" and chats work as for products. Quick create = `POST /projects
  {kind: workshop}` + `POST /projects/:id/chats` (the global controller may open chats in workshops only; CLI `vibem
  project new <name> --workshop --chat <text>`). `POST /projects/:id/promote` (owner, global controller) turns a
  workshop into a product, one way. **Auto-commit** (task 439): `run.start` of a workshop chat carries `autocommit`;
  after every answered turn the node runs `git add -A` + commit (subject `Workshop chat turn <n>`, body = changed
  paths, author VibeMachine, hooks off, the session's other repos excluded) **inside the run's container** — the
  worktree is the run's, so its git config/hooks/filters never run on the node — and post-run git pushes the chat
  branch as usual. **Chat summaries** (task 440): when a workshop chat ends without a summary of its own, VibeMachine
  writes one from the DB and transcript (no model call): what the owner asked, the answers, where it stopped (the last
  answer) and its commits — `run_summary` memory tagged `chat`, `workshop`; workshop chat prompts carry the last 3
  ("Earlier chats in this workshop"). **Sleep** (task 441): an hourly sweep puts a workshop to sleep after
  `workshop.sleep_after_days` (14) without activity (newest run/task/inbox/memory event or run time; any queued/
  starting/running run keeps it awake): its idle sessions end (their work is pushed and merged as usual), the nodes
  release the worktrees, leftover containers go through the orphan sweep and its caches are disk-GC candidates
  (inactive project); `Project.dormant_since` is set (event `project.dormant`). The next run or chat wakes it
  (`project.woke`). `workshop.archive_after_days` (default null) archives a workshop dormant that long. **Attached
  repos** (task 442): ordinary project repos (`POST /projects/:id/repos` with any remote, `path`, and the ref as
  `default_branch`). Every new session clones them fresh and starts at the upstream head, so each
  chat sees current code (a resumed idle chat keeps its worktree). Upstream tools are attached as `reference` repos —
  read-only, fresh every chat, local changes not kept; repos the owner can push to are `code` repos whose changes go on
  the chat branch and merge like any work. Workshop prompts say so (tweaks belong in the auto-committed workspace).
- *Runbooks (task 456):* `Runbook {name, prompt (the steps, with {{input}} placeholders), inputs [{name, default?,
  description?}], requires {tools, devices, resources?}, expected_result, policy ask|auto, trigger}` per project (`resources`
  = what its test services need beside the run, reserved by placement, VM-860, §17.44.9), saved by the owner or the
  project's controller (a chat agent saves one with `vibem runbook add`). **Run now** (UI, `vibem runbook run <id>
  --input k=v`, controller) opens a chat session whose first message is the prompt with the inputs filled in (defaults
  for missing ones; a required input without value or an unknown one is a 400; saving steps with a `{{placeholder}}`
  that is not a declared input is a 400 too, task 460), the needs and the expected result,
  asking for a closing one-paragraph result. The runbook keeps its newest run (`last_run_id`, `last_run_at` when it
  ended, event `runbook.finished`); that run's summary memory carries the tags `runbook` and `runbook:<name>`.
  **Scheduled runbooks** (task 457): a schedule (§17.38) with the action `runbook {runbook_id, inputs?}`. A runbook with
  policy `auto` runs at once; `ask` (default) opens a non-blocking inbox question "Run runbook X now?" (created by
  `schedule:<id>`, never auto-resolved) with **Run now** (starts it), **Skip this time** (recorded on the schedule as
  skipped) and **Ask again in 24 h** (the schedule's next fire moves to 24 h from now unless its regular time is sooner;
  the cron cadence resumes after it). A fire while the question is still open adds a note to its thread instead of a
  second question. The schedule's inputs are checked like a run when it is saved (400 unknown/missing input) and again
  at every fire (a runbook changed since fails the fire visibly instead of asking); a Run answer that still cannot
  start notes `Runbook start failed: <reason>` in the question's thread (task 460). **Trigger "device came online"**
  (task VM-31): `trigger {kind: device_online, device}` (null = none) fires when a device (§4.8) whose label,
  discovered name, `vendor:product` or `vendor:product:serial` equals `device` (case-insensitive) comes online
  (`device.connected`) and the runbook's project may use it (`all_projects` or listed; exposure is not required),
  at most once per online episode (the next fire needs `device.disconnected` first). Same policy: `auto` starts the
  chat — its first message opens with `The device "<label>" came online on <node>.` — `ask` opens a non-blocking
  question "Run runbook X now?" (created by `runbook:<id>`) with **Run now** / **Skip this time** (no snooze: the
  next episode asks again; one still open gets a note instead of a second question). A triggered runbook needs a
  default for every input (400 on create/patch). Each fire publishes `runbook.triggered` (`outcome
  started|asked|asked_again|failed`, `device {id, name, node}`), a Skip `runbook.skipped`.
- *Import (task 330):* `vibem project import-folder <folder> [--name] [--max-file-mb 10] [--dry-run]` builds the first
  commit from the folder with a temporary git dir (`--work-tree` = the folder, which is never written): the folder's
  `.gitignore` applies, its own `.git` and nested repositories are not imported, symlinks, files over the cap and
  secret-looking files (keystores, private keys, `.env` but not `.env.example`, `*credentials*.json`, …) are skipped
  with a reason. It creates the workshop, gets an owner push token for the workspace repo
  (`POST /projects/:id/repos/:repo/push-token`), pushes the commit (parent = the seeded `merge_to`) to a fresh
  `vibem/import-<time>` branch — `merge_to` is protected — and `DELETE …/push-token?merge=<branch>` merges it and
  revokes the token. A `state` memory entry (tag `import`) records the README/notes start, the layout, file types,
  tool/device hints and what was skipped. The git history of an imported repo is not kept (it is a folder import);
  real repos are added as `code`/`reference` repos instead.

### 17.35 Parallel lanes within a project (owner 2026-11-26)
Default: **one stream** per project (one dev run at a time). The **project controller may split work into lanes**
when parts are independent, and then up to `workflow.max_dev_runs` dev runs of the project run at once.
- **Work cycle** (VM-1723, owner 2026-12-13; it replaces `parallel.dev_runs`, `parallel.tests` and
  `parallel.test_sessions`): `workflow.mode` (config, global/project, `direct` | `parallel`, **default `direct`**),
  `workflow.max_dev_runs` (1–8, default 8) and `workflow.max_merge_test_runs` (1–8, default 2: merge runs and test
  runs of the project at once, each). All three are **owner-only** (Settings or CLI by hand; controllers only under
  `allow_all`, decision 57). **direct** = dev, merge and test take turns: one dev run, or one per open lane (capped by
  `max_dev_runs`; 1 = lanes off), no automatic parallel runs, and a test pass runs alone (dev waits). **parallel** =
  everything at once: dev runs up to `max_dev_runs` (the auto stream below when above 1) with test runs beside them.
  The strict phase order of direct (dev → merge → test, never overlapping) and merge runs beside dev in parallel mode
  are VM-1785/VM-1786. Migration (stored layers, with a notice per change): `parallel.dev_runs` above 1 → mode
  `parallel` and `max_dev_runs` that number, 1 → mode `direct`; `parallel.test_sessions` → `max_merge_test_runs`;
  `parallel.tests` is dropped (the mode decides); a `workflow.*` key set in the same layer wins.
  `workflow.max_review_tasks` (0–500, default 15, 0 = off, owner-only; VM-2126) pauses dev in both modes when that many
  tasks wait in review: no new dev task (409 `review_queue_full`), no dev run starts, test runs start at once (§ the
  review-queue limit under the test loop above).
- **Task footprint** (VM-1643, proposal VM-1592 §4.2; `footprint.ts` in `@vibem/shared`): the path globs a task is
  expected to change, from the first source that gives one — the owned paths of its open lane, its `paths` field
  (`vibem task add|set --paths <glob,…>`, `none` clears; the task form and drawer; MCP `create_task`/`update_task`),
  then the repo paths named in its title, description and acceptance (a token counts when its last segment is a file
  name, it has a wildcard or ends with `/`, or it starts with a usual repo directory such as `packages/`, `docs/`,
  `scripts/`, `e2e/`; URLs, host names, absolute and `..` paths and `a/b` word pairs do not), cut to two directory
  levels below a package root (`packages/<name>`, `apps/<name>`, …; else the repo root):
  `packages/web/src/pages/board/BoardPage.tsx` → `packages/web/src/pages/**`; last, **learned** (VM-1610): the
  files (never their directories, at most 60; VM-1899) that the newest 10 related tasks merged per task changed
  (their `merged.paths`, all repos), related by the closest relation that has such tasks — the same parent (or the
  parent or a subtask itself), else a shared label (a milestone is no relation since VM-1899: its tasks span the
  repo). When nothing is actionable, the reason lists every skipped P0–P1 task's blocker, then five others. **Hot files** are never part of any footprint (lane globs included): lockfiles anywhere, `docs/CONFIG.md`, and
  every file more than 30 % of the last 100 tasks merged per task changed (once 10 have merged; e.g. `docs/SPEC.md`),
  so they never cause an overlap — per-task merges resolve them. Two footprints overlap by the lanes' segment-wise
  glob test (below); a task without a footprint overlaps nothing. The filter reads the project's merge records
  (`tasks.merged`, the 1000 most recently updated tasks with one) once per question. `vibem cycle stats` lists the
  hot files and the prediction quality (§6.5 cycle measures).
- **Auto stream** (VM-1644, proposal VM-1592 §4.2): in `workflow.mode` parallel with `workflow.max_dev_runs` > 1 the main stream holds up to that
  many dev runs (lanes count toward it, lanes start first, one run each). A pass adds at most one auto run, and only
  while no merge run is active and every active main-stream dev run already holds its task — a queued run picks and
  starts its first task at dispatch (VM-1606), so a run that has not yet reserves the next one and N runs never
  overshoot — and while `tasks/next` for the main stream finds a task that may run beside theirs. A main-stream dev
  run's `tasks/next` (and the scheduler's question for the main stream) skips every task linked to a task in progress
  in another active run of the project — by `depends_on`, transitively in either direction, or as parent/subtask — or
  whose footprint overlaps one of theirs; the `explain` reason names it ("VM-12 overlaps VM-9 in progress
  (packages/web/src/pages/** / packages/web/**)", with ", learned from merged tasks" when a learned footprint did). With only such tasks left a run gets none and ends, and the
  scheduler starts nothing new for them until the blocking task leaves `in_progress` (review after its per-task
  merge, VM-1603). The owner's unscoped `vibem next`, lane runs and `max_dev_runs` 1 apply no such filter. The dev harness
  asks runs to give the tasks they file `--paths`. `GET /scheduler` shows the stream as `auto`.
- **Lane** = name + task set (explicit tasks, or milestone/label filter) + **owned paths** (globs) + optional model/
  node preferences. The controller justifies independence (no task deps across lanes, disjoint owned paths from the
  repo map, §17.17) and records it as a decision; overlapping paths are refused.
- Each lane run works in its own worktree/branch (§17.6); merges into `merge_to` are **serialized** by the master;
  a lane run touching paths outside its lane gets a warning in its summary, a conflict → merge task (priority 0) that
  pauses the lanes involved until resolved.
- **Tests beside dev** (`workflow.mode` parallel; was `parallel.tests` beside_dev, VM-1608, and
  `parallel.concurrent_test` of VM-183): the next work cycle (§6.2) fills while the previous one is tested — test
  sessions run beside dev, see "Test sessions beside dev" below; per-task merges (VM-1603) put every review task on
  `merge_to` already, so a pass never waits for a dev run to end. In `direct` a test pass runs alone: no dev run starts
  while it runs. Resource fit, node `max_runs` and `cluster.max_parallel_runs` still decide what starts.
  `workflow.max_merge_test_runs` (default 2; was `parallel.test_sessions`, before that `parallel.max_test_sessions`,
  VM-333) lets several test sessions of a project split one cycle: see "Parallel test sessions" below.
- Scheduler: lanes count toward cluster/node caps and account limits (parallel lanes spend limits faster — the
  dashboard shows lane usage); lanes are closed automatically when their task set is done.
- UI: Board shows lane columns/badges; Runs group shows runs per lane; controller and owner can open/close lanes.
- Rules as built (task 474): a lane's task set = its explicit tasks plus the open tasks its filter matches (milestone
  and/or all of the labels), so new matching tasks join it. Opening or changing a lane is refused (409, `details.reason`)
  when lanes are off (`lanes_disabled`), the owner-set number of open lanes is reached (`lane_limit`), a task is in
  another open lane or owned paths overlap (`lane_overlap`), or an unfinished task depends on one of another lane
  (`lane_dependency`); a new set without open tasks or an unknown/finished task is 400 (a change that keeps the set, such as
  a rename or another model, node or owned paths, is not refused for an idle lane, VM-2079). Path overlap is conservative and compared
  segment by segment (task VM-300): `**` overlaps everything below it; a literal segment meets a wildcard one only when
  it matches (`SearchPage.tsx` vs `NodesPage*` disjoint), two wildcard segments when their literal prefixes are
  compatible (`N*` vs `Nodes*` overlap, `Usage*` vs `Nodes*` not); a glob that ends first overlaps what lies below it
  (`src/a/**` and `src/b/**` are disjoint, `src/**` and `src/a/*.ts` overlap, `*.md` only overlaps root `.md` files). The justification (≥ 10 characters) is kept on the lane and in its `lane.opened` / `lane.updated` events (history),
  not in memory (VM-1595; lanes opened before it carry the old entry as `decision_id`, stale once the lane closed).
  Keys `A`, `B`, … are never reused in a project; closing a lane returns its open tasks to the main stream.
  A lane's task set includes the subtasks of its tasks, recursively — also subtasks filed after it opened (VM-505: a
  parent with open subtasks is a container, so its subtasks are the lane's real work; before, they fell to the main
  stream and the lane sat idle). `lane set --task` may repeat finished tasks the lane already holds. The scheduler
  starts a lane run only when `tasks/next` for that lane (the selection the run's `vibem next` uses) has a task; an
  open, unpaused lane without one carries `idle_reason` (lane card, `vibem lane show`), and `tasks/next` without a task
  says why (`reason`: e.g. "no actionable dev task in this lane: VM-1 waits for VM-270 (waiting)").
  `GET /scheduler` lists per project with open lanes its `streams` (VM-184) — every lane and the main stream with its
  state and reason, also while the project has an active run — so a lane that does not start beside a running one
  says why (e.g. "cannot start: pi: at its run limit (capacity.max_runs 1)", from the last pass); the project header
  line (every project tab) shows the streams that are not running, `vibem run scheduler` one line per stream. A lane
  stream refused for a node's run limit (`capacity.max_runs`, `max_runs_per_mode`) counts as owner-fixable: after
  the stuck delay it raises the "runs cannot start" inbox item (task VM-117), which stays while other streams start.
  A refused start holds back only the starts that would be refused alike — same mode, node (a lane's `node`), task,
  model and run profile (VM-2301): the pass goes on with the others, and the slot of a refused dev start
  (`workflow.max_dev_runs`) goes to the next stream with work. Only a run that fails at its start ends the project's turn.
  `parallel.*` stays owner-only even with the `allow_security_changes` preset on; only the `allow_all` preset (owner,
  time-limited, VM-264) opens it to controllers. Workshops have no lanes.
- **Ordered lanes** (owner 2026-12-06, task VM-863): a lane may be `ordered` — its explicit task list (`task_ids`) is
  then the order its dev runs take the tasks in, instead of priority and age; depends_on chains are no longer needed to
  force an order. The order: the list, each task followed by its subtasks (recursively, in filing order: a container's
  subtasks take its place), then the tasks only the filter matches (priority, then filing order). `tasks/next` for the
  lane walks it and returns the **first task that is not done, cancelled, verified or in review** (review and test of a
  task never hold the next dev task) — unless the lane sets `wait_for_merge`: a task in review whose run's branch has
  not reached the merge branch yet (its run still active, or lost and not merged) then holds the lane whatever the
  policy. When that first task cannot be taken (blocked, waiting, backlog, in progress elsewhere, held by its
  dependencies, devices or placement, or of another kind of work than the asking run's, §6.2.1: with `stop` that run
  gets no task and the lane's next run starts with it, VM-2304), `order_policy` decides: `stop` (default) — the lane
  waits and its `idle_reason` names the task; `skip` — the next task of the order goes, and the lane comes back to the
  first one as soon as it can be taken. A run's own unfinished task still comes first. Order edits (`PATCH`): `tasks` replaces the list (in order),
  `add_tasks {tasks, before?|after?}` inserts (at the end without a position; a task already in the list moves),
  `remove_tasks` drops, `move {task, before|after}` moves one task; positions name tasks of the list. Ordered lanes
  keep the independence rules and run in parallel like any lane (one dev run each, up to `workflow.max_dev_runs`). UI: the
  lane details list the tasks in order with the next one marked, drag (or ↑/↓, Alt+↑/↓) to reorder, add and remove,
  and switch the order, its policy and wait-for-merge; the open-lane dialog takes the tasks in the order ticked.
- Scheduler as built (task 475): runs carry `lane_id` (null = main stream). A project with open lanes gets, per pass,
  a dev run for every unpaused lane without an active run that has a dev task, then one for the main stream (tasks
  of no open lane), together at most `workflow.max_dev_runs` dev runs; a lane run's `vibem next` only offers its lane's
  tasks, a main-stream run skips the lanes' tasks. A merge run starts beside the project's dev runs — the lanes' and a
  main-stream one alike (VM-506: it works on its own branch) — and waits only for an active test session or merge run
  (lanes go on beside it; the main stream's next dev run waits for it). A due
  test session starts only once no other run of the project is active, and nothing starts beside it. Manual starts
  may name a lane (`POST /projects/:id/runs {lane}`, dev only); a task of an open lane implies it. A lane's `node` is
  the run's default node, its `model` applies like a task `model_override` (which still wins). A run-end merge
  conflict (the fallback merge task; never a per-task 409 at review, which the run resolves itself, VM-1605)
  pauses the run's lane and every open lane owning a conflicting file (`lane.paused`) until the branch of the run that
  worked on the merge task lands in its merge branch — every repo merged, no conflict or error — (`lane.resumed`
  "<KEY> merged into main", VM-480; the merge task keeps its review and test verification), or, as a fallback (branch
  merged by hand, task cancelled), until the merge task is done or cancelled. A merge run whose own merge conflicts
  again leaves the lanes paused (the new conflict re-points the lanes it involves to the new merge task). Another
  conflict involving an already paused lane adds its merge task instead (`paused.task_ids`, VM-2042): the lane resumes
  only when every merge task it waits for landed or finished (only a merge run's own re-conflict replaces the merge
  tasks it worked on). A paused
  lane whose merge task no active run holds while it is in `review`, `blocked`, `waiting` or `backlog` is **stuck**
  (VM-632: no merge run picks such a task up): the lane view's `stuck` says why ("its run was lost (VM-628 in
  review)", "its run failed …"), shown by `vibem lane ls/show` and on the Board (red dot, "paused (stuck)", the reason
  in the details, "paused · stuck" in the Lanes view). A merge run whose `tasks/next` finds no merge task while lanes
  are paused gets them in the reason, to report in its summary instead of "no merge requests". When dev is the chosen mode but its work only waits in streams that cannot start
  (paused lanes) and nothing of the project runs, a test session starts instead if there is something to verify
  (tasks in review, dev runs since the last test); otherwise the pass reports why nothing starts (task 478). Parallel
  runs of one project on one node share no repo (VM-955); a session's own staging repo serializes push on demand and post-run git (task 477). The node reports the paths each pushed repo changed (`run.exit.changed_paths`).
  To exclude upstream changes brought into the run branch, the node compares against its merge base with the
  fetched `merge_to` when that advances the session base (VM-2002). Paths
  outside the lane's globs become a `run.lane_warning` event and a warning line in the run's summary.
- Parallel mode (`workflow.mode` parallel; tasks VM-183, VM-1608, VM-1786; `direct` = the phases of §6.2): dev, merge
  and test runs run at once, each as soon as its work is ready and up to its limit, within `cluster.max_parallel_runs`,
  node caps, resource fit and account limits. Per scheduler pass and project:
  - **merge:** a merge run when a merge task is ready, up to `workflow.max_merge_test_runs` merge runs; a further one
    only while every active merge run holds its tasks (a merge run claims every ready merge task at dispatch, VM-327,
    so a second one only takes merge tasks filed after that, VM-787) — "merge waits: merge run … picks its tasks
    first", "merge waits: 2 merge runs active (workflow.max_merge_test_runs 2)";
  - **test:** a test session as soon as a task in review can be verified (or a pre-merge gate waits) — no cycle to
    fill, no threshold —, more up to `workflow.max_merge_test_runs` while the review queue feeds them (VM-333, below);
  - **dev:** lanes, then the main stream (the auto stream, VM-1644), together up to `workflow.max_dev_runs`.
  Merge and test runs start beside each other and beside dev runs (before VM-1786 a merge run never ran beside a test
  session and nothing started beside a merge run); they wait only while a merge of an ended run is in flight (VM-195,
  VM-1141: "merge waits: merges of ended runs are in flight", "test waits: …"). The test session verifies `merge_to` **as of its start**:
  `vibem next` and its run context offer only tasks in `review` that entered review before the session was created
  and whose runs (dev/merge, any run holding the task) had ended by then; tasks reaching review later stay in
  `review` for the next test session. Its prompt gets a block saying dev runs merge meanwhile, to `git pull --rebase`
  before committing fixes and to check newer merges before rejecting; its own branch is merged through the same
  serialized queue (conflict → merge task). The work cycle does not narrow it (VM-1874; VM-1608 held back review
  tasks of a cycle later than the testing one, which deadlocked a full cycle behind a testing cycle left over from a
  missed pass end): a task that reached review before the session started is always eligible; later ones wait
  (`tasks/next` reason "<KEY> waits for the next test pass …"). The scheduler status reads "… — test running beside dev (workflow.mode parallel)"
  while both run.
- A pending merge never stalls the project (VM-506, 2026-12-02; parallel mode since VM-1786: above): the merge comes
  first in the mode choice, so a due test waits behind it, but the merge itself waits only for a test session or merge
  run, never for dev runs (before,
  an owner-started dev run on the main stream held a ready merge for an hour while review stood at its threshold and
  nothing started). Without lanes and in `workflow.mode` direct the project stays one stream (a merge waits for any
  active run). `GET /scheduler` lists per project `waits[]` — why the chosen mode, or a due test behind a pending
  merge, does not start — and appends them to `reason`: "merge waits: test run 3KQ9ZX running", "merge waits: merges
  of ended runs are in flight", "test waits: merge pending (15 tasks in review)", "test waits: merge run 7PQ2RS
  running", "test waits: dev run … running (a test session runs alone)".
- Parallel test sessions (task VM-333, owner 2026-12-01; `workflow.max_merge_test_runs`, config global/project,
  integer 1–8, **default 2** since VM-1723, 1 = one session at a time as above; owner-only like `workflow.max_dev_runs`, controllers only
  under the `allow_all` preset): when a test is due, the scheduler starts up to `test_sessions` test sessions of
  the project, each one counting toward `cluster.max_parallel_runs`, node `max_runs`, resource fit and account limits
  like any run (placement picks a node per session). A session beyond the first starts only while at least
  **2 unclaimed review tasks per session** wait (`target = min(test_sessions, ⌊unclaimed / 2⌋)`, counting the
  sessions already running) — never an empty test run; "unclaimed" = in `review` and held by no active run of the
  project (a test session that took it, a dev or merge run still working on it). Further sessions also start later
  beside running ones, on the same rule, as review tasks arrive. They never start beside a merge run or while a
  merge of an ended run is in flight (the first one neither, beside dev or exclusive; VM-1141). With `exclusive` they
  run only on an otherwise idle project — beside each other but never beside dev runs; with `beside_dev` they run beside dev
  like a single session. The cycle's review tasks are split by **claims**: with `test_sessions` > 1 a test run's
  `vibem next` chooses and claims its task in one database transaction (the task joins the run's `task_ids`), and
  a review task an active test session holds is not offered to another one, not listed in another session's run
  context, and a test run's action on it is refused (409 `taken_by_run`, `claimed_by_test_session` before VM-1772).
  A review task that reached review after a session started (and was not merged before) is not in its checkout: the
  session's `vibem next` does not offer it, and its `verify` or `reject` answers 409 `conflict` (`details.reason:
  not_in_checkout`, VM-1962); a later session verifies it. Since
  VM-1772 every test run's `vibem next` claims (also with one session), and claims cover dev work too: a run's start,
  review or handoff of a task another active work run holds is refused the same way; the holder's repeated review or
  verify answers the task as it is. A task the run filed itself is no exception once another live run holds it
  (VM-1940: the filer gets the same 409); work a run files for itself it starts in the same step (`vibem task add
  --start`, `start: true` on create: created and started in one transaction). Claims last while the holding
  run is active (queued, starting, running, idle); a task it leaves in `review` is free for the next session. The
  as-of-start rule of "Test sessions beside dev" applies to every parallel session. Each test run's prompt gets a
  block saying other test runs share the queue and to take tasks only through `vibem next`. Every session's branch
  goes through the serialized merge queue as usual. The scheduler status groups them — "2 test sessions" (state `running`; the reason names what runs without repeating the state, VM-423),
  `projects[].test_sessions` = the number of active test sessions — and the Runs page lists them like other runs
  of the project.
  **One full gate per pass** (task VM-657, owner 2026-12-03): a pass is the stretch in which test sessions of the
  project overlap. Its first session is the **gate session** (`run.test_role = gate`, shown as a `gate` badge on the
  Runs and run pages and in `vibem run show`): its prompt keeps step 1 (the full suites and quality gate) and says it
  is the gate session; every other session (`test_role = tasks`) gets step 1 as targeted checks (typecheck, unit tests
  of the changed files, the e2e tests the changes affect, the tasks' own integration tests) and a block naming the
  gate session's run, which its handoffs name too. A session that starts while no gate session is active and none
  succeeded since the pass began becomes the gate session; a gate session that ends without succeeding (failed, lost,
  stopped, limited) hands the role to the oldest other active session of the pass (event `run.test_role`; a running
  one is told through a steer message to run the full gate once before it finishes, a queued one gets the gate prompt
  at dispatch). So the gate runs once per pass and at least once. The gate session files what fails on the merge
  branch as tasks. With `test_sessions` = 1 no role is set and the prompt is unchanged.

### 17.36 Adding nodes: manual or autonomous via a bootstrap line (owner 2026-11-27)
"Add node" offers two ways:
- **Manual** — the existing path: the owner installs Docker/Podman and the node (compose profile `node` or `install.sh
  --role node`) and joins with `vibem-node join --master URL --token T` (§3.4, M7).
- **Autonomous (recommended)** — the owner runs one line on a clean machine (full Linux distributions with systemd, server or desktop editions: Debian, Ubuntu, Fedora, Arch, …; immutable/console OSes like SteamOS are not supported):
  `curl -fsSL http://<master>/bootstrap/<one-time-token> | sudo sh`. The script verifies the master's CA fingerprint
  embedded in the token (§ internal TLS, decision 44), installs a minimal **probe** (single static binary, no Docker
  needed) as a systemd unit and connects back over the node channel. The token is single-use, short-lived (1 h) and
  bound to "provisioning". *Implemented (task 420):* tokens live in their own table (hash only; fetching the script
  does not use one up, the probe's registration does — task 503), `vibem node provision` / `POST
  /nodes/provision-tokens` print the line; the script refuses non-root, no systemd, SteamOS-like and ostree systems and
  other CPU architectures, verifies the CA with `base64 -d | sha256sum` (no openssl needed), and talks HTTPS pinned to
  that CA from then on. The plain-HTTP fetch of the script itself is trusted like the rest of the LAN setup. The probe
  build and its systemd end-to-end test are task 504.
  *Probe (task 503):* `vibem-probe` registers once (`POST /probes/register` uses the provisioning token up; its secret
  goes to `/etc/vibemachine/probe.state` 0600 and the token is removed from `probe.env`; a dead token without state
  exits 78, which the unit does not restart). A token in `probe.env` (a bootstrap line ran after the last
  registration) wins over an older state, and the bootstrap line itself stops an earlier probe and removes its state;
  when the master rejects the saved secret the probe registers again with a token, or exits 78 saying a new bootstrap
  line is needed. It never ends by itself while it waits: failed connections are retried with back-off and logged
  (code, reason, error; the same text at most once a minute) — task VM-176. It holds `WS /probes/ws` over the pinned
  CA, reports an inventory (OS,
  kernel, CPU/RAM/swap, filesystems, block devices, GPUs + NVIDIA driver, KVM, desktop (display manager), SSH,
  Docker/Podman/Nix, network) and runs commands as root (argv or `sh -c` script, own process group, killed at the
  timeout, output capped at 256 KiB per stream) **only for a session the master opened on it** — refused on both sides
  otherwise — each audited as `probe.exec`. *Build (task 504):* `packages/node/build-probe.mjs` bundles the probe
  (esbuild, one CommonJS file) into a Node single executable application per architecture, gzipped
  (`vibem-probe-<arch>.gz`, ~43 MB; the other architecture's Node binary comes from nodejs.org, checksum-verified — the
  SEA blob has no snapshot, so no emulation); the master image ships both in `/app/probe`. The probe needs only glibc
  and libstdc++ (present on every full distribution).
- **Provisioning session**: the master starts an agent session (type `provision`, global-controller scope for that node
  only, root on the machine through the probe) that: (1) inspects OS, arch, CPU/RAM, disks, GPU, KVM, network, existing
  software, free space; (2) presents a **plan** in the UI (each step with why/what changes: container runtime, `vibem`
  user, data disk mount, NVIDIA driver + container toolkit, Nix, time sync, swap, sleep off, internal TLS,
  foreign-architecture test containers (QEMU binfmt: `qemu-user-binfmt`, older Debian/Ubuntu `qemu-user-static`, dnf
  `qemu-user-static`, apk `qemu-openrc` + the `qemu-binfmt` service; default on, verified by the `F` flag of the
  foreign binfmt entry and `docker run --platform`; task VM-509), node service, preinstall tools from the master list); (3) after the owner's OK executes it with a live transcript; (4) joins the node,
  runs the node smoke test (mock-provider run, GPU/KVM checks) and reports.
  *Sessions backend (task 509):* `provision_sessions` keep the plan (steps with why/changes/declared dangers/rollback),
  the approvals and each step's progress; `vibem provision …` / `/provisions` (API.md). The master's safety guard runs
  only inspection before the plan is approved, changing commands only inside an approved step, and commands carrying a
  danger (`network`: firewall/network/SSH; `disk`: formatting/partitions/fstab/device mounts; `kernel`:
  kernel/bootloader/drivers/modules/sysctl) only inside a step the owner approved for that danger — the plan approval
  does not cover dangerous steps, each needs its own. A `network` step must carry its rollback. The guard is pattern-based and best effort: it also
  looks inside nested shells (`sh -c "…"`, `su -c`) and counts in-place editors (`perl -i`, `awk -i inplace`,
  `find -delete`), inline interpreter code that writes/deletes/spawns and anything piped into a shell or `eval`ed as
  changing (task 515); command names spelled as `/usr/bin/rm`, `"rm"` or `\rm` and paths with `//` or `/./` are normalized first, running a script file (`bash x.sh`, `python3 x.py`, `./x`) and `kill`/`mount`/`losetup` count as changing, killing or removing SSH/network daemons and `tc`/`ethtool`/`resolvectl` changes are `network`, remounts, bind mounts and unmounting system filesystems are `disk` (task 520). Before approval the guard fails closed: every simple command of the script (pipelines, lists, subshells, `sh -c` bodies, command/process substitutions, here-documents, `find -exec`, `xargs`) must be an allowlisted reading tool in a reading form (`systemctl status`, `docker ps`, `apt list`, `iptables -L`, inline `python3 -c` judged by the patterns above …); unknown programs, script files, `source` (except `/etc/os-release`/`lsb-release`), shells fed from stdin or substitutions (`bash -c "$(curl …)"`, `bash <(curl …)`), dynamic command names and `PATH=`/`LD_PRELOAD=` prefixes are changes (task 520). Danger paths are judged as the shell resolves them: quotes removed, `cd` followed, `..` collapsed, globs matched against the danger paths (`/etc/ss*`), and recursive changes of a parent (`rm -rf /etc`) count; obfuscated text that still gets through after approval carries no detectable danger. The agent is the
  session's run (`run_id`); other run tokens do not see the session.
  *Agent (task 510):* creating a session starts the agent as a chat of the global controller's internal project whose
  first message names the session and carries the built-in skill `node-provision` (a failure — no node or account — is
  the session's `error`; `vibem provision agent <id>` retries; an agent run that ends while the session is open leaves
  `the agent ended (<status>: <reason>)` there, event `provision.agent_ended`; the Add node dialog keeps a session
  whose agent could not start open with the reason, retry and Start anyway — task VM-179). A proposed plan raises an owner-only approval item
  (gate `confirm`) in the global inbox — answering *approve* approves the plan without its dangerous steps (those are
  approved one by one on the session or with `--step`), *reject* sends the note back; a revision replaces the item.
  While the plan executes (VM-204) the owner can **retry a failed step** (`vibem provision retry <id> <step>`: the step
  goes back to approved — for a dangerous step that is its approval — and the agent is told to fix and rerun it), and
  the agent can **revise the plan** (not while a step runs): steps already done or skipped stay, the new steps follow
  with continuing ids, and the revision needs the owner's approval again ("Approve the revised provisioning plan").
  Every answer — plan approved (with the dangerous steps still waiting), a dangerous step approved later, plan rejected
  with its note — is also sent into the agent's session as a message (resuming it when idle; task VM-180), and an agent
  that ended is started again with a first message that fits the session's state (continue executing, wait, revise).
  A failure to reach it is the session's `error`. One call per step (VM-867): `exec … report` marks the step done on exit 0 or failed with the output tail, and `POST /provisions/:id/join` runs the node-service step on the master's side — it mints the join token and runs the script below inside the step, so neither passes through the agent, and marks the step done once the node connected. The node joins through `POST /provisions/:id/join-token`: a single-use join token (redacted) inside a script that
  starts the node container from `VIBEM_NODE_IMAGE` (default `vibemachine:dev`; when the machine lacks it the script
  pulls the master's own published image ref (`ghcr.io/vibemachine-hq/vibemachine:v<version>@sha256:…`, anonymous; `GET /bootstrap/node-registry/<arch>`, VM-1581, §17.40),
  else loads it from the master — `GET /bootstrap/node-image/<arch>`, `docker save` from the master's Docker daemon
  over the pinned TLS, bearer = the join token, not used up; only the daemon's own architecture — else `docker pull`;
  task 514). A machine never builds the node image itself (owner decision 2026-11-30, task VM-181; nor does any node since
  VM-1581): when none of these has an image for its architecture the script stops with "no <arch> node image" (a
  master on a local build: load or pull the image on the machine by hand). The master
  URL comes from the probe's `probe.env`; the node joining with that name links the session. The node container runs
  as the machine's `vibem` user, whatever its uid (task VM-293): before it starts, the script creates the volume
  `vibem-node-data` and chowns it to that uid:gid in a one-shot root container; both mount it `nocopy` (Docker would
  otherwise copy the image's uid-1000 `/data` ownership onto the still empty volume at every mount). The node's
  spool is `/data/spool` in the node role. `vibem-node join` checks that it can write its config, data dir and spool
  before it redeems the join token, so a node that cannot write them fails without using the token up.
  *Removing a machine (task VM-182):* the owner deletes a machine being added (`DELETE /probes/:id`, Nodes › Remove…
  confirmed by typing its name, `vibem probe rm`): its sessions are cancelled and deleted, the probe is revoked and
  deleted, and only the audit event `probe.deleted` remains. With *undo* (the probe must be online) the master first
  runs the `rollback` of every executed step on the machine, newest first, then the probe removes itself (service,
  binary, env, state, CA). Ended sessions can be deleted one by one, and cancelled/failed ones all at once
  (`POST /provisions/clear`); done ones stay as the record of a node's setup. Removing a joined node with keep/wipe of
  its data is VM-193.
  *UI (task 512):* Nodes lists the machines being added (probe online/offline, hardware line, newest session with its
  progress, Start provisioning); `/nodes/provisions/:id` shows the plan (why/changes/rollback, danger badges, step
  states), Approve plan… (dangerous steps opt-in, each on its own — later per step), Reject with a note…, Cancel, the
  machine's inventory, the report and the agent's live transcript.
  *Add node (task 422):* Nodes › **Add node** opens a dialog with two methods — *Autonomous (recommended)*: the
  owner-only prerequisites as a checklist, a one-time bootstrap line (Copy), then the machine as soon as its probe
  registers (hardware line, online/offline) and **Start provisioning**, which opens the session page; *Manual*: a
  single-use join token and the Docker command of docs/INSTALL-NODE.md (pinned to the CA when the master has TLS).
- **Safety rules** (hard, enforced by the probe where possible, plus the skill): never cut remote access (SSH, VPN,
  the master link) — firewall/network/SSH changes and anything that can lock the owner out need explicit approval and
  keep a rollback; disk formatting/partitioning, kernel/bootloader/driver changes need explicit approval per step;
  everything is audited; one-time credentials are deleted after provisioning.
- **Node recipe**: the executed plan is saved as a runbook (§17.34) — re-apply to a similar machine, or periodic
  "re-check & update" of the node (drivers, runtime, OS updates) with ask-first.
  *Re-check (task VM-37, owner decision 2026-11-30: check and report only, no standing root on nodes):* every node
  checks its host read-only every 6 h — `apt list --upgradable` from the host's own package lists (no `apt update`),
  `dnf -C check-update`, `apk version -l '<'`, Debian's `/var/run/reboot-required`; a containerised node runs the same
  script in a throwaway network-less 128 MB run-image container with the host's `/` read-only at `/host` (apt hosts
  only) — and sends it as heartbeat `system.updates {checked_at, manager, source, count, security, packages[≤200],
  reboot_required, error?}`. What is due — OS updates, a reboot, an agent older than the master — is the node's line
  of the updates digest (§4.5, task VM-486; before, one `health` item per node `node-updates:<id>`): it follows later
  checks without a new notification and goes when nothing is due; node setting `maintenance.update_check: false`
  turns it off. A new install's first 24 h after the owner setup open no new digest item (an open one still follows);
  the master looks again when that day ends (VM-1869). An old agent whose last `node.update` to this master build (`target_commit`, else `target_version`)
  failed less than 24 h ago has no line (task VM-1620, VM-1594): the failed-update item covers it, so an item the owner
  closed does not come back for an update known to fail. A newer master build, a new (manual) update job or the end
  of the 24 h brings it back; the node's other parts (OS updates, a reboot) stay. A finished `node.update` job
  refreshes the digest at once.
  *Apply (task VM-196, owner decision 2026-11-30 addition):* the global controller drafts an update plan from the
  report — `POST /nodes/:id/update {reason, downtime, steps[{title, command, timeout_s}], drain_wait_s}` (`vibem node
  update`) — and the owner approves exactly that plan (destructive route: 409 `confirmation_required`, the card shows
  the commands and the downtime; the step rule of fix plans: a remote-access, disk or kernel/bootloader step is a plan
  of its own). Root comes only from a provisioning probe on the machine, which the owner starts with the bootstrap
  line (409 `no_probe` says so); VibeMachine installs no standing root helper. The node is cordoned while the plan runs
  (no new runs); with runs active the call waits up to `drain_wait_s` (≤ 1800) for them, else 409 `runs_active`
  (status restored, the approval stays usable). The steps run in a probe session of their own, stopping at the first
  failure; then the node's read-only update script is re-run through the probe (`updates_after`), the probe uninstalls
  itself and its record is deleted (its secret stops working) whatever happened, and the node gets its status back.
  Each command, its exit and the end of its output are node activity (`node.update.step`, `node.update.cordoned`,
  `node.update.uncordoned`, `node.update.finished` with `node_id`; redacted by the event bus). The node's own check
  reports the new state at its next run (≤ 6 h); the health item follows it.
  *After the join (task 511):* when the agent finishes `done` and the node joined, the master runs the node smoke test
  (node `ready` with the machine's arch; a throwaway container on the machine's Docker via the probe; GPU and KVM when
  the inventory has them — no provider call), saves the steps' successful scripts as the runbook `node-recipe-<node>`
  of the global controller's project (input `session`: re-applying is a new provisioning session with the same
  approvals; the node-service script is kept as its first line), removes the probe from the machine and the master
  (its credentials gone) and opens one `node` inbox item with the result; the session shows it under "After the join".
  A recipe saved before the QEMU binfmt step existed (task VM-509) tells the re-applying agent to add that step to the
  plan; the owner approves the plan as usual (ask-first) or drops the step by rejecting it with a note.
- Owner-only steps stay owner steps (BIOS virtualisation, Secure Boot keys) — the session tells the owner exactly what to do.

**A run's own test machine (task VM-535, §17.43).** A run can provision the test machine it created itself, without the
owner and without a provisioning agent: `POST /runs/:id/test-machines/:tm/bootstrap` gives it a provision token bound
to that run and machine (the probe registered with it shows `test_machine {run_id, id}`, and the run's
`GET /runs/:id/test-machines` shows its id as `probe_id`, task VM-554 — run tokens cannot list probes); the run's token may start a
session only on such a probe of its own (`POST /provisions {probe_id}`, any other probe 404; no agent is started) and
approves the plan itself, every step including the dangerous ones (`approved_by` = `"<run> (test machine)"`). No owner
inbox item is raised (plan approval, joined node), the after-join work skips the node recipe, and the join token's
default name is `tm-<machine id>`. A run token approving, retrying or cancelling any other session gets 403
`owner_only`.

### 17.37 Self-test and agent-assisted diagnostics (owner 2026-11-27)
- **Self-test** (`vibem doctor`, Settings → About/Diagnostics, node pages): checks of master and every node — DB health
  and migrations, disk space/budgets, backups, container runtime, node connectivity/protocol/clock skew, internal TLS
  certs expiry, accounts (state, logins per node), git providers (Test connection), preview DNS, tools/packages
  convergence, scheduler/outbox lag, automation failures, permissions of data dirs. Each check: ok/warn/fail + detail +
  suggested fix. Runs on demand, daily (configurable) and after upgrades; failures create inbox items.
  *Backend (task VM-121):* `packages/master/src/doctor` — checks behind injected facts (fakes in tests), report kept in
  `<data dir>/doctor.json`, `GET /doctor`, `POST /doctor/run`, one `node` inbox item per check and failure episode, a
  daily run and one after an upgrade (stored report from another version); a master without a stored report runs its
  first self-test with trigger `first` ("first start", task VM-415), not `upgrade`. The scheduled look comes 60 s after
  start (`VIBEM_DOCTOR_DELAY_S` changes it, for tests). Clock skew: nodes send their clock in the
  heartbeat `at`, the master stores `clock_skew_ms` (node − master). Task VM-126 added the git provider check (the
  default provider and every provider a project uses, 15 s each), preview DNS (a random name under the preview suffix
  must resolve to the master; `off` is ok; warn otherwise) and node tools (the node's newest `tool_preinstall` job:
  failed tools → warn); the scheduled interval is config `doctor.interval_hours` (default 24). `GET /doctor` serves
  the stored report with newer readings in place (task VM-605): the health watch's last tick and each node's live
  connection and container runtime (heartbeat `docker_ok`), marked `checked_at`; the node page's Health tile also
  turns red on an error problem of the node, so it never says ok while the node page lists "Docker unavailable".
  *Fixes as actions (task VM-2820):* a check whose fix is a `vibem` command carries `action {kind, params, text,
  command}`; Settings → Diagnostics and the node page's Self-test card show it as a button that does it (Uncordon, Back
  up now, Check login), opens its dialog (log in on that node, replace the credential, free disk space, add a node) or
  links to its page, then run the self-test again. The command is a copyable second line in expert mode only. Rights
  and confirmations are those of the routes. Fixes done on the machine itself or with `vibem-master` have no action.
  Accounts › an account's menu and Logins per node: **Mark as working again** sets a login marked invalid back to ok, on
  one node or everywhere, and warns that a broken login fails again.
  *CLI (task VM-122):* `vibem doctor [--last] [--node <name>] [--problems] [--json]` runs it (or shows the last report)
  and exits 1 when a check fails. `vibem-master doctor [--json]` (local admin, inside the master container) runs the
  checks that need no running master — disk, backups, permissions, the database opened read-only (integrity,
  migrations, the stored nodes and accounts), TLS files — next to a running master or with it stopped; it writes
  nothing (`--fix`: see below).
- **"Diagnose with controller"** button on any failing check, node, run or job: starts a diagnostic session of the
  **global controller** (or a node-scoped session) with read access to master/node logs, journal, container logs, run
  transcripts and the self-test results. It explains the cause and proposes a **fix plan**; applying fixes is an
  approval (owner) — commands run through the node probe/host terminal with audit, never touching remote access
  (SSH/VPN/network) or the bootloader without explicit per-step approval. After fixes, the self-test re-runs and the
  result is attached to the session. The master's own failures that prevent sessions (e.g. DB unavailable) fall back to a
  local `vibem-master doctor --fix` CLI with the same checks.
  *Implementation (task VM-30):* \`POST /diagnose {kind: check|node|run|job, id, node_id?, note?}\` (owner; buttons on
  failing checks in Settings → Diagnostics and the node card, the node page, failed runs and failed jobs) sends the
  global controller a brief: the subject, related self-test results, the node's heartbeat facts and probe, recent
  events and the run/job log tail; the chat opens. The controller reads logs through the existing routes and the
  machine through \`POST /diagnostics/inspect\` (reading commands only, as root through the machine's connected probe,
  audited) and applies a plan with \`POST /diagnostics/fix {node|probe, reason, steps[{title, command}]}\`: destructive,
  so the owner approves the exact plan; a step changing remote access, disks or the kernel/bootloader must be a plan of
  its own (one approval per such step). The steps run in order (stop at the first failure), then the self-test re-runs
  (trigger \`fix\`) and is returned to the controller, or posted to its session when the owner applied the plan. CLI:
  \`vibem diagnose\`, \`vibem diag inspect|fix\`. New check \`node.runtime\` (Docker down per heartbeat \`docker_ok\`).
  \`vibem-master doctor --fix\` makes the data dir private again (go-rwx), lists the remaining problems with their hints
  and re-runs the checks.
  *Joined nodes without a probe (task VM-136, owner decision 2026-12-02):* task 511 removes the probe once a machine
  became a node, so \`POST /diagnostics/inspect\` reads such a machine **through its node** instead (\`via: auto\`, the
  default: the probe when the machine has a connected one, else the node; \`via: probe|node\` forces one). The node runs
  the command in a throwaway container of its run image (protocol 34 \`host.inspect\`): the host's \`/\` read-only at
  \`/host\`, user \`nobody\` plus group \`adm\` (gid 4: the journal and \`/var/log\` on Debian-family hosts), no
  capabilities, no new privileges, no network, read-only root filesystem with a 16 MB \`/tmp\`, 128 MB, 64 pids, the
  request's time limit, output cut at 256 KiB per stream; the container is removed afterwards. It can read logs and
  configuration (\`journalctl -D /host/var/log/journal\`, \`cat /host/etc/fstab\`) but not root-only files, and
  \`systemctl\`/\`docker\` do not work there. The same inspection guard applies (reading commands only), every call is
  audited as \`node.inspect\`, and only the owner and the global controller may call it. Fixes still need root: a
  probe (the bootstrap line) — the owner-approved node exec (task VM-347) will be the other way. An offline node
  without a probe answers 409 \`no_probe\`.

- **Health items** (task VM-125, part A): inbox type `health` ("System health"), raised and resolved by code — never by
  an LLM — through one helper (`packages/master/src/inbox/health.ts`): one open item per `dedup_key` (the episode,
  stored on the item), `raise` returns the open one instead of a duplicate, `resolve` closes it with "Recovered after
  <duration>". The self-test raises one urgent item per failing check (`doctor:<check>[@<node>]`) and resolves it when
  the check passes again; "Runs cannot start" (VM-117) uses `placement:<project id>`, a side mode's (VM-770)
  `placement:<project id>:<mode>`, work waiting for a node (VM-948) `placement-wait:<project id>:<mode>[:<lane id>]`. Parts B–E (tick with flapping
  damping, event-driven items and migration of the older scripted items, node watchdog when the master is down, UI and
  notification route) are VM-142..VM-145 (the watchdog: VM-144, below).
  **One live status per cause** (tasks VM-1619, VM-1594; VM-1760): a key that fails again reopens its last item
  instead of raising a new one, however long it was quiet: the latest facts replace its context with a line "Came back
  N× since <first seen>; one item for this cause", the title gets the counter (`… (3×)`), and "Recovered after" then
  counts from the reopen. A reopen less than 6 h (`HEALTH_REOPEN_COOLDOWN_MS`) after the recovery only updates the UI
  (`inbox.updated`); a later one is announced like an opening (`inbox.created`, which pushes). While the item is open, a
  repeat of its check writes the latest facts and a last-seen time quietly (`inbox.updated`; the same facts at most
  every 10 min, `HEALTH_SEEN_EVERY_MS`), and a higher urgency is an **escalation**: the item's urgency rises and it is
  announced once more (`inbox.created`); a lower one never lowers it. So a cause notifies on opening and on
  escalation only. Count, current start, recovery and last seen live in a hidden marker (`<!-- vibem-episode <count>
  <since> <resolved|-> [<last seen>] -->`, `healthEpisode` in `@vibem/shared`); first seen is the item's `created_at`.
  One-shot reports, items the owner closed by hand or answered ("Got it", mutes) raise a new item as before. The
  Dashboard shows a **status strip** of the open causes between the KPI row and the cards (`HealthStrip`: one line per
  cause, most urgent first, with project, how long it lasts, "N× since <date>" and "seen <ago>"; hidden when none is
  open), each line opening its inbox item.
- **Event-driven health items** (task VM-165, part C): a node turning `unreachable` raises its urgent health item at
  once ("Node <name> is offline", key `doctor:node.connection@<node>` — shared with the self-test and the watch, so one
  outage is one item); any later status event of that node resolves it. Its `inbox.created` is not pushed again (the
  `node_offline` push already announces it). Task VM-167 adds, in the same subscriber (`run.ended`, `job.finished`):
  a **run crash loop** — the last 3 ended work runs (dev/test/merge; stopped ones skipped) of a project all failed
  within 60 min → "Runs of <project> keep failing" (`crash-loop:<project>`); an **OOM kill** — a run failing with
  reason `oom…` (a succeeded run with only a child killed for memory raises none, VM-313) → "<project>: a run was killed for using too much memory" with the `resources.limits.memory_mb` fix
  (`oom:<project>`), both resolved by the project's next succeeded work run; a **job crash loop** — 3 failed jobs of
  one kind and project (or global) in a row within 60 min (`job-loop:<kind>@<project|global>`, streak kept in memory),
  resolved by the next succeeded job of that kind (a test-machine script that ran and exited non-zero counts as
  succeeded, VM-2336); a **usage-limit wait** — a work run ending `limited` → low-urgency
  (not pushed) "Runs wait for <provider> usage limits", one item per provider and episode (`limit-wait:<provider>`,
  VM-1672; one per project before: 22 items for a few limit episodes) listing each waiting project with the earliest
  reset of the accounts it may use (the list in a hidden `<!-- vibem-limit-wait … -->` marker); a project is not
  added while the `ask` policy's `limit` question is open for it. A project's next run of that provider that is not
  limited takes it off the list (the item is updated quietly, `inbox.updated`), and the item resolves when none is
  left; an item still open under the old per-project key is resolved the same way. A setup-failure hold (`blocked`, VM-49) may come with a crash-loop
  item: the hold asks to resume, the health item says the project is unwell.
- **Scripted items as health** (task VM-166, part C): the older code-raised items use the helper and type `health`,
  each with a key and, where code can see the recovery, resolving themselves: a run stopped at its disk quota
  (`disk-quota:<run>`) or by a guard (`guard:<run>`); a node's disk budget full after GC (`disk-full:<node>`, resolved
  below the threshold); re-login items (`account:<id>`, `account:<id>@<node>` for a node login; resolved by a fresh
  credential, a device login or `--state ok`); tool items — update available (`tool-update:<tool>@<version>@<node>`,
  low urgency), update failed (`tool-update-failed:…`), format drift (`tool-drift:…`), preinstall failed
  (`tool-preinstall:<tool>@<node>`) and install on first use failed (`tool-install:<tool>@<node>`), the last two
  resolved by a preinstall pass that installs the tool; a preinstall pass whose failures have a node-level cause — no
  Docker, no disk, the node gone, or the same error for several tools — raises one item for the node instead of one
  per tool (`tool-preinstall-node:<node>`, naming the cause and listing the tools; resolved by a pass without such a
  failure, task VM-326); a pass whose helper container finds no run image (a fresh node that has not resolved the
  master's run image yet, VM-314) stops, raises nothing and is deferred, never `succeeded`: the job goes back to
  `queued` (progress `deferred: …`, the result says `deferred`, the attempt does not count) and tries again after 1,
  2, 4 … at most 15 minutes, at once when the node connects again or one of its runs ended (tasks VM-666, VM-1851); MCP check failures (`mcp:<name>@<node>`, resolved by a passing
  check); Nix package install failures (`package:<attr>@<node>@<project id|shared>`, resolved when a sync installs or
  removes it); automation and schedule failures (`failure:<actor>`, still counting repeats, resolved by the next
  success). Items that
  ask the owner a decision whose answer drives code keep their types: `limit` (provider limits and budgets — wait /
  fallback / continue), the project holds (`blocked` stall and setup-failure holds with Resume), task blockers
  (`blocked` with `task_ids`) and approvals; node join/provisioning results stay `node`. Health items push on their
  own: an `inbox.created` of type `health` routes through `notifications.routes.health` (task VM-145, default: web
  push) unless its urgency is `low` (then `inbox_question`).
  Older open items of the previous types are still found by their titles, so an upgrade makes no duplicates.
- **Health watch** (task VM-142, part B): with the scheduler, the cheap checks — disk, backups, nodes (connection,
  version, container runtime, clock), accounts, git providers, outbox lag, automations and the
  job queue — run every
  `doctor.watch.tick_minutes` (default 2, 0 = off) and open / resolve health items within one tick, sharing the
  self-test's `doctor:` keys (one failure, one item). Flap damping: an item opens after `fail_after` (default 2) bad
  ticks in a row — fail = urgent, warn = normal, a warn turning into a fail becomes urgent — and resolves after
  `recover_after` (default 3) good ones; a check that no longer reports (node removed) counts as good. The expensive
  checks (database integrity, permissions, TLS, preview DNS, node tools) stay in the daily self-test, which no longer
  resolves an item whose check still warns. Environment health (VM-164) left with environments (VM-991);
  a pipeline checks its own deploy with an `http` step (§17.45.2). Job queue (`jobs`): runnable queued master jobs (backoff elapsed; node
  jobs wait for their node and do not count) older than 10 min with none running fail ("the job runner is stuck"),
  older than 60 min while others run warn.
- **Master-down watchdog** (task VM-144, part D): the inbox cannot announce the master's own outage, so nodes do it.
  After `welcome` (and on config or device changes, and every 10 min) the master sends each protocol-27 node
  `watchdog.config`: `notifications.watchdog {enabled (default on), after_minutes (default 3)}`, `ui_url` and the
  credentials of the configured channels the notification table names (`notifications.routes`, VM-1734) — ntfy server/topic/token, the
  Telegram bot token and chat, the VAPID keys and the owner's Web Push subscriptions; since VM-1354 the ntfy and
  Telegram ones by name (`integrations: [{name, provider: ntfy, server, topic, authorization} | {name, provider:
  telegram, token, chat_id}]`, in the order of the notification table, at most 20): the built-in channels under
  their channel names and every enabled notify integration the owner added (VM-1352) with its own credentials, so a
  second ntfy server alerts too (a node pushes to exactly these and reports deliveries by name; the per-channel
  `channels.ntfy/telegram` slots stay for older nodes; Discord, Slack, Matrix, email and webhook integrations are not
  handed out) — only over a TLS or loopback
  channel (or with `VIBEM_NODE_SECRETS_INSECURE=1`, like session secrets); otherwise they are withheld and the node
  alerts in its log only. The node keeps them in `<data>/watchdog/` (0700, never mounted into sessions). When its
  channel stays down for `after_minutes` — the master process, the network, or the database (the handshake needs it,
  and a failing database closes the channel) — the node alerts once per outage on every channel it has, urgent, with
  no LLM and no provider, and always appends it to `<data>/watchdog/alerts.log` and its own log (the local fallback);
  quiet hours do not apply. The outage is queued on disk (survives a node restart, at most 100). When the master is
  back the node sends "master reachable again" on the same channels and reports the queue (`watchdog.events`); the
  master turns it into the health item `master-down` ("The master was unreachable for <duration>", one line per node
  and outage, later reports appended to the open item, repeats ignored) and answers `watchdog.ack`, which empties the
  queue. The item is low urgency (no second push) when every report reached a real channel, normal otherwise; the
  outage is over when it appears, so the owner dismisses it. The in-process node of a master+node master has no
  watchdog (it goes down with the master).
- **Health items in the UI, their route and mutes** (task VM-145, part E): the inbox shows health items with a
  heart-pulse icon on their "system health" chip and pill; the shell's top bar carries a red badge with the number of
  open health items (its own count, whatever the inbox filters are) that opens `/inbox?type=health`. In the Archive an
  item that resolved itself says "recovered after <duration>" (from the line the helper appends). Push: their own
  route `notifications.routes.health` (default `['webpush']`); urgent ones bypass quiet hours while
  `notifications.urgent_bypass_quiet` is on, normal ones wait for the digest. **Mute a check**: from a health item
  (open or archived) the owner mutes its key for 1 h / 4 h / 1 day / 7 days (`POST /inbox/:id/mute {minutes}`, at
  most 30 days, owner only; `vibem inbox mute <id> <duration>`): the item is resolved, `muted_until` is stored on it,
  and until then the helper raises nothing for that key (no item, no push; `raise` returns the muted item); the next
  failure after the mute opens a new episode. `minutes: 0` (Unmute) lifts it at once. `vibem inbox ls --type health`
  lists them.
- **Got it** (task VM-447, owner request 2026-12-02): health items are resolved by code (recovered) or acknowledged by
  the owner. Every open health item has a **Got it** button (inbox list row and phone card, item page, Dashboard
  "Needs you"); `POST /inbox/:id/acknowledge` (owner and the global controller) resolves it with `answer.option
  acknowledged` and shows it under Archive as "acknowledged by owner". Several at once: "Got it for all N like this"
  (open health items of the same check family, the `dedup_key` before its first `:`, e.g. every `guard:*`) or `POST
  /inbox/acknowledge {ids}` (all or nothing); CLI `vibem inbox ack <id…>`. A check whose condition still holds does
  not nag: the acknowledged item keeps its key quiet (`muted_until`) until the condition clears — the helper's
  `resolve(key)` lifts it, so the next failure is a new episode — and at most 24 h; an owner's longer mute stays.
  One-shot items with no recovery condition (a run a guard stopped: `HealthRaise.oneShot`) auto-resolve after 7 days as
  resolved with `answer.option expired` by `auto` (pill "expired"); everything else waits for recovery, Got it or a
  mute.

### 17.38 Schedules (task 104)
Cron-like recurring actions, per project or global: "every night at 3 start a test run", "every Monday create a task to
update dependencies", "every Monday at 9 ask me for the weekly review".
- **Expression**: five fields `minute hour day month weekday` (`*`, lists, ranges, steps, `jan`/`mon` names, Sunday
  0 or 7; day-of-month and weekday both restricted = either matches) or `@hourly`/`@daily`/`@weekly`/`@monthly`/
  `@yearly`, evaluated in the owner's timezone (`schedule.timezone`, null = the master host's). A DST gap skips the
  missing minutes; a repeated hour fires once (only a wall-clock time later than the last fire counts, so `*/N`
  schedules skip its second pass too, VM-2039). A timezone change recomputes every next fire.
- **Action** (one): `create_task {title, description?, priority?}`, `inbox {title, context?}`, `start_run {mode?}`,
  `runbook {runbook_id, inputs?}` (ask-first by default,
  §17.34) or `event` (nothing but the event). Project actions need a
  project schedule. Every fire publishes `schedule.fired` (`data.schedule {id, name, cron, action}`), so automation
  rules (§17.11) add scripts or webhooks on top: `when: {events: ["schedule.fired"], if: {"data.schedule.name": "nightly"}}`.
- **Firing**: the master ticks every 30 s and fires each enabled schedule whose `next_run_at` passed **once** — fires
  missed while it was down collapse into one catch-up fire — then moves `next_run_at` to the next time after now. The
  action runs as actor `schedule:<id>`; the outcome is kept on the schedule (`last_run_at`, `last_status`
  succeeded/failed/skipped, `last_error`). A failure publishes `schedule.failed` and keeps one open, non-blocking inbox
  item per schedule ("Schedule x failed (n times)"), resolved by its next success. A project that is done, archived
  or in the trash is skipped (VM-2819); "Run now" fires at once without moving the regular next fire.
- **Who**: the owner manages all schedules; a project controller manages its own project's (it may already create tasks,
  ask the owner and start runs); global schedules are owner-only. API `/schedules`, CLI `vibem schedule`, UI: the
  project's Automations tab and Settings › Automations.

### 17.39 Owner preferences and pinned projects (task 539)
Small UI preferences of the owner are stored on the master, so every device (desktop, phone, another browser) shows the
same: **pinned projects** and the **interface mode** (simple / expert, VM-1779).
- **Store**: table `preferences` (one JSON row, versioned) behind `GET|PATCH /preferences` (owner only, API.md
  "Global"); every change publishes `preferences.changed`, so open UIs on other devices refetch. Per-device view state
  (sidebar rail, theme, board density, recently opened projects) stays in the browser's localStorage.
- **Pinned projects**: an ordered list of project ids (at most 50). Pin/unpin from the pin icon in the project header,
  the Projects list row menu ("⋯"), the sidebar item's context menu (right-click, Shift+F10) and Ctrl K ("Pin project" /
  "Unpin project"). Active, paused and done projects can be pinned; archived and trashed ones drop out automatically
  (left out of the answer at once, removed from the stored list on the next write — a project restored before that
  write shows up pinned again).
- **Sidebar**: a "Pinned" group at the top of the project list in the owner's order — reorder by dragging (pointer,
  long-press on touch, the board's drag & drop) or Alt+↑/↓ / the context menu's Move up/down — each row with status dot,
  the live run's mode and the open-inbox badge. Below it "Recent": the other active/paused projects, recently opened in
  this browser first (as of the page load: navigating never reorders the sidebar, VM-47), then those with a live run,
  then by priority, capped to what fits, plus "All projects (N)". That item expands in place (VM-2155) to the 10 most
  recently active projects (active and paused; the newest time of the project's latest run, else its creation, newest
  first; it replaces Recent) and, with more, "More (N)" opening the Projects page; expanded, the pinned group and that
  list are one area that alone scrolls when it does not fit (the entries above, More and the footer stay in place). Every row pins/unpins from its own button (hover,
  keyboard focus, always on touch) or the context menu (right-click, touch long press). The
  collapsed rail shows the pinned projects as initials with the name as tooltip; they reorder there too by dragging with
  a mouse or pen or Alt+↑/↓ (task VM-40; on touch a long press opens the menu with Unpin and Move up/down, the rail has
  no pin button). CLI: `vibem project pins`, `vibem project pin <project> [--at <n>]` (a pinned project moves),
  `vibem project unpin <project>`. Phones: pinned projects come first in the Projects list (it has no sidebar).
- **Interface mode** (VM-1779, owner request 2026-12-13): `ui_mode` `simple` | `expert`. Simple mode hides the expert
  concepts and shows projects, the board, the controller chat, Needs me and usage: the navigation lists Needs me,
  Controller, Dashboard, Projects, Usage and Settings (Inbox, Nodes, Integrations, Pipelines and Activity · Jobs ·
  History are expert entries, also on the phone's More page); product projects show Controller, Board, Runs and
  Settings (Workbench, Memory, Automation are expert tabs); the Board has no Lanes view or lanes strip; Run now starts
  auto without the mode menu or Choose task, node…; the new-task form asks for title, description, acceptance and
  priority with "More fields" for the rest; Settings lists General, Security, Notifications, Secrets, Updates & backups
  and About (project settings: General, Repos & Git, Secrets, Danger zone), only the Basic keys, no Basic/Advanced
  switch, Advanced section or History & undo link. Expert mode shows everything. Hidden pages still open by link (a
  hidden tab, view or section stays listed while it is open; `?advanced=1` and `?setting=` links show the full view),
  and Ctrl K still finds them. The switch ("Expert mode", a switch) sits next to the theme in the sidebar footer, the
  phone's ⋮ menu and More. A new install starts simple; the data migration `VM-1779-ui-mode` stores `expert` for an
  install from before it (one with a project of its own) whose owner never chose. A master without the field (older
  builds) is shown in expert mode; the browser remembers the last mode it saw so a reload does not flash the other.

### 17.40 Container registry (task VM-206; decisions 2026-11-29, VM-118, and 2026-12-01, VM-292)
Since Settings v2 (VM-1695) the registry is the project role `registry` (`integrations.roles.registry`, global default
→ project override, default `builtin`; null = `none`) naming a registry integration row, which holds the address,
namespace, login and vault secrets; the `registry.*` keys are gone (§17.44.8). Since VM-834 every registry use goes
through the registry facet of the row's provider (§17.44.3). Kinds below are what a row stands for
(`registry/of-row.ts`): the `vibemachine` row = `builtin`, a Gitea's git row (or a Gitea registry row naming a git
provider in `settings.git_provider`) = `gitea`, any other registry row with a URL = `external`.
Where built images live: project run images and the images pipelines build and deploy (VM-208). VibeMachine's own images
(master, node, run) are never built into it: they come only from GHCR, published and digest-pinned (owner decision
2026-12-11, VM-1581). No registry container: VibeMachine has its own **built-in registry served by the master
itself** (kind `builtin`, the default, task VM-292); the owner can connect their own instead (`gitea` = a Gitea's
Packages, `external` = any OCI registry) or opt out (`none`).
- **Built-in registry** (task VM-292): the master serves the OCI distribution API at `/v2/` on its own port — plain
  HTTP and, on the same port, TLS with the internal CA (internal TLS on the normal port, §17.30.1 task 260), so Docker accepts it without
  `insecure-registries` once the CA is in `/etc/docker/certs.d/<host:port>/ca.crt` (read at every pull: no
  daemon.json change, no restart). The subset Docker and BuildKit use: `GET /v2/` (auth check), `GET /v2/_catalog`
  (owner), blobs `GET|HEAD|DELETE /v2/<name>/blobs/<digest>` (one `Range`), uploads `POST /v2/<name>/blobs/uploads/`
  (`?digest=` monolithic, `?mount=&from=` cross-repository mount) and `GET|PATCH|PUT|DELETE …/uploads/<uuid>` (chunked
  with `Content-Range`, a wrong offset is 416, `PUT ?digest=` completes and verifies), manifests `GET|HEAD|PUT|DELETE
  /v2/<name>/manifests/<tag|digest>` (OCI and Docker v2 image manifests and indexes/manifest lists; a manifest whose
  blobs or child manifests are not in the repository is `MANIFEST_BLOB_UNKNOWN`; DELETE by digest drops its tags, by
  tag only the tag), `GET /v2/<name>/tags/list` (`n`/`last`, `Link`); errors in the spec's `{errors: [{code,
  message}]}`; only sha256; no referrers API (clients fall back). Storage `<data dir>/registry`: blobs
  content-addressed (`blobs/sha256/<2>/<hex>`), per-repository links for layers, manifest revisions and tags, uploads
  in progress. **Auth**: HTTP Basic (the username is ignored), no anonymous access — an owner API token (everything),
  a node token (pull and push of every repository, no delete) or a registry token the master signs (`vmreg_…`, HMAC with `<data dir>/registry/token.key`, named
  repositories and actions, an expiry): the registry test gets one for `vibem-registry-test` (15 min), a project one (run-image pulls and image pushes of
  its nodes) for `<ns>/<slug>-*` and `vibemachine-run` (24 h). Nothing to configure: no vault secret; the built-in row's URL
  optionally sets the address nodes reach it by (`https://<host>:<port>`, a name in the master's certificate), else
  the host of `VIBEM_RUN_MASTER_URL` with its port (else the master port), else the first `VIBEM_PUBLIC_HOSTS` entry;
  a join uses the host the machine reached the master by. Its `settings.namespace` defaults to `vibemachine` (both
  edited on the Container registry card; the row is built in otherwise). Available on a master with internal TLS
  (every image); without it (in-memory test masters) kind `builtin` behaves like `none` (`not_configured`). The
  master's own clients (usage, cleanup) reach it in process. Switching registries does not migrate images.
- **Nodes trust it** (task VM-292): `welcome` carries `registry_ca_host` (the built-in registry's `host:port`, only
  while it is the platform registry; older nodes ignore it). A node that pinned the master's CA (every `https://` join,
  and the master's own local node) then writes that CA to the host Docker's `/etc/docker/certs.d/<host:port>/ca.crt`
  through a short helper container (the node's own image — the container it runs in, by image id; the run image only
  for a native install, VM-451: a fresh machine has no run image —, root inside, no network, 32 MB, the directory
  bind-mounted, removed afterwards; unchanged content is left alone), at every connect and again before every such
  registry operation (no per-process cache: a removed directory comes back, VM-451); the in-process node logs it to
  the master log. `registry.test` that targets the built-in registry carries the same `registry_ca_host` (VM-451;
  older nodes ignore it), so a node that connected before the setting named the registry installs the CA right before
  it logs in. A failed install is logged; a login that then fails on the certificate (x509) says
  which file to create (`/etc/docker/certs.d/<host:port>/ca.crt`, CA from `GET /bootstrap/ca.pem`).
- **Setting** `registry` (global, project override like every key; group "Resources and parallelism"):
  `kind` `builtin` (default, above) | `none` (every node keeps the images it builds) | `gitea` | `external`;
  `provider` (gitea: the git provider whose Packages are used, null = the default provider, else the first Gitea);
  `url` (external: the registry's http(s) address, e.g. `https://ghcr.io`); `namespace` (owner/org the images go under;
  gitea: null = the provider's owner); `username` (registry login; gitea: null = the provider's owner); `secret` (the
  vault secret with the token or password, packages read/write; gitea: null = the provider's token); `pull_secret` (a read-only pull token; null = anonymous, VM-268; joins no
  longer use it, VM-1581). Credentials
  are only ever a vault secret name in config. A pasted value is stored as `REGISTRY_TOKEN` (inline secrets,
  VM-65), and the setting is listed in that secret's `used_by`. They never appear in config dumps, logs, events, run
  stamps or image layers.
- **Test** `POST /registry/test {project?, node?}` (owner, global controller; `vibem registry test [--project]
  [--node]`; the Test button of Settings › Registry). The master resolves the effective setting and refuses with 409
  `{reason}`: `not_configured` (kind none), `incomplete` (url/namespace/username missing), `credentials_missing` (no
  secret, or the vault lacks it), `no_gitea_provider`, `node_unavailable` / `node_outdated` (protocol < 29) /
  `insecure` (a plain ws:// node channel; credentials travel only over TLS or loopback unless
  `VIBEM_NODE_SECRETS_INSECURE=1`). Otherwise it sends `registry.test {registry, image, username, password}`
  (protocol 29) to the asked node, else a connected capable node (ready first). The node runs `docker` with a throwaway
  `--config` dir: `login --password-stdin`, build a 1-byte `FROM scratch` image tagged
  `<registry>/<namespace>/vibem-registry-test:latest`, push it, remove the local copy, pull it back, then remove it
  and log out. It answers the three steps (`ok | failed | skipped`, ms, error with the password scrubbed) and a
  verdict: `ok`, `login_failed`, `push_denied`, `unreachable`, `insecure_registry` (the registry answers plain HTTP and
  the daemon refuses it: Settings › Registry warns for an `http://` URL and both name `insecure-registries`, task
  VM-291; for an `http://` URL the master also turns a TLS/x509 failure the node reported as `unreachable` into it,
  since the daemon speaks HTTPS to every untrusted registry) or `failed`. The API result adds kind, registry, image,
  username, the setting's source (`default | global | project`), the node and the time; it never carries a
  credential. One fixed tag, so repeated tests never pile up versions; the test tag stays in the registry.
- **Node image for joining machines** (task VM-268, VM-1581): the node-service script of a provisioned machine
  first asks `GET /bootstrap/node-registry/<arch>` (bearer = its join token, not used up; pinned TLS) for the image
  to pull: the master's own published ref (`VIBEM_IMAGE`, e.g. `ghcr.io/vibemachine-hq/vibemachine:v0.5.1@sha256:…`,
  multi-arch), pulled anonymously — the lines for username, password and CA stay empty; 404 when the master runs a
  local (unpublished) build. It pulls the image and tags it as `VIBEM_NODE_IMAGE`; on a 404 or a failed pull the
  script falls back to the master's own image (task 514) and `docker pull`.
- **Project images** (task VM-208): a project's images are `<registry>/<namespace>/<project slug>-<image>:<tag>` (lower
  case) with the `vibem.*` labels of their build: the run image is `<prefix>run:<cache key>` (§6.1 step 3), deploy
  images are named by the deploying step (§17.12). The master hands the project's access (`RegistryService.imageAccess`: host,
  prefix, the base image `<registry>/<namespace>/vibemachine-run:<version>`, username and the write token) to a node
  only inside the session env of a pipeline `node` step with a docker target, as the node-only `VIBEM_REGISTRY_AUTH` (JSON; protocol 31: such nodes
  strip it before any container starts and log in themselves with a throwaway Docker config, password on stdin). Kind
  `none`, an incomplete setting or a missing secret hand nothing over: every node keeps the images it builds.
- **Cleanup and usage** (task VM-317, backend of VM-209): the master reads every project's effective registry over the
  OCI distribution API (`/v2/_catalog`, `/tags/list`, manifests, the config blob's `created`; bearer-token or Basic auth
  with the write token, which stays on the master) — registry-agnostic, as the built-in registry (VM-292) becomes the
  default. A project owns the repositories `<ns>/<slug>-*` (the longest matching slug wins; `vibemachine`,
  `vibemachine-run` and `vibem-registry-test` are the platform's and never touched). Tags are grouped into versions by
  digest and sorted newest first by `created` (an index — a multi-arch image, or any buildx push with provenance — has the
  date of its first platform image, VM-2262). The policy keeps current + previous per image. An image an index points to
  is part of that version: it takes no place of its own, stays with a kept index and goes after its last one. A version
  whose date cannot be read is never deleted; the job log names it. Job `registry.cleanup`
  (daily at 03:30 owner time zone while a registry is configured; `POST /registry/cleanup`, `vibem registry cleanup`)
  deletes the rest by digest; a registry that cannot delete (GHCR) reports `unsupported`. A global cleanup also prunes
  the platform node image `<ns>/vibemachine` of the platform registry (VM-533): per architecture the build tags
  (`<version>-<sha>-<arch>`) newest first, the master's commit and the newest other build stay, and so does every
  version carrying a tag that is not a build tag (the moving aliases, anything pushed by hand); multi-arch manifests stay
  while their commit is kept and go before their images; without the master's commit nothing goes (old builds only:
  nothing builds node images there since VM-1581). `vibemachine-run`
  and `vibem-registry-test` are not touched. Keeping fewer (keep < 2)
  removes the version a rollback would use, so the master answers 409 `confirmation_required` with the preview until
  the request carries `confirm_prune` (owner; controllers need the destructive-call approval). `GET /registry/usage`
  sums images, versions and bytes per project (cached 5 min); with the built-in registry also `builtin {bytes, blobs}`,
  the store's disk use. On the built-in registry a cleanup ends with a garbage collection: blobs no manifest references
  any more (older than 1 h, so a running push is safe) and abandoned uploads go; the result's `gc_bytes` says what it
  freed. UI (Settings › Registry › Usage and cleanup, the Prune
  dialog): VM-318.
- **Build identity** (task VM-533, owner 2026-12-02): a build is `<version>+<short sha>` (8 hex; `-dirty` when built
  from a dirty tree; `<version>+unknown` without a commit — from sources, or an image built without the build args).
  `GET /version` has it as `build` (beside `version`, `commit`, `dirty`), Settings › About shows it (and "build unknown"
  rather than "current" for a node or master without a commit), `vibem --version` prints the CLI bundle's (stamped at
  `build.mjs` from `scripts/build-info.mjs`), `Node.build` is the connected node's (`vibem_version` + its hello's
  `build_commit`; `vibem node ls`, the Nodes page), run stamps `vibem_version`/`node_version` carry the idents, and
  both images label `org.opencontainers.image.revision` (commit) and `org.opencontainers.image.version` (ident) from
  the build args `VIBEM_BUILD_COMMIT`/`VIBEM_BUILD_VERSION` (`node scripts/build-info.mjs --ident`; compose-smoke,
  the companion deploy scripts and the image workflow pass them). Joins, `node update` and auto-update use the
  digest-pinned published refs the master runs (VM-1581); a local build's images stay with the deploy scripts.

### 17.41 Commands on nodes (task VM-347, owner 2026-12-02)

The owner and the global controller diagnose and fix a node by running commands on it, without a provisioning probe
(the probe of §17.36 is gone once the machine is a node; §17.37's node fallback only reads). Supersedes the open part
of VM-136 (root on joined nodes).

- **API**: `POST /nodes/:id/exec {command, as: node|host (default node), timeout_s (1–600, default 60), memory_mb
  (16–4096, default 512), cwd?, wait?}` → 202 `JobAccepted` of a `node.exec` job (API.md "Nodes"). Scopes O + CG:
  project controllers and run tokens get 403, also under the `allow_all` preset (never-list). The job starts at once
  (no queue, no slot of the master's job concurrency, at most 4 running per node → 409 `busy`) and is never repeated
  on its own: a master shutdown or restart fails it. `wait: true` answers when it ended. Cancel: `POST
  /jobs/:id/cancel` (the node ends the command).
- **Output**: lines stream into the job log as they come — `out| …` (stdout), `err| …` (stderr), plus the command line
  (`$ …`) and the outcome (`exit N after X s`) — redacted twice: the node removes its own token and known secret
  patterns, the master's job log redacts vault values and patterns. Per stream the node keeps 1 MiB (then `… output
  cut`); the job log keeps 2000 lines. The job result is `NodeExecJobResult {exit_code, signal, timed_out, cancelled,
  duration_ms, stdout_bytes, stderr_bytes, truncated, user, error, node_id, node_name, as, stdout_tail, stderr_tail}`
  (tails: last 8 KiB, redacted). Exit 0 → `succeeded`; otherwise `failed` with the outcome as `error` and the result
  kept.
- **`as: node`** (no switch): `sh -c` as the node's own service user in the node's own environment — the node
  container (user `node`) or, for a native install, the node service; a node running as root drops to its host run
  user (`VIBEM_HOST_RUN_USER`, default `vibem`; `nobody` without it). Never root. A clean environment (PATH, HOME, LANG,
  USER — no node token, no `VIBEM_*`), its own process group, the memory limit and the time limit (TERM to the group,
  KILL 5 s later). **Memory limit** (task VM-2235): the node adds up what the command's processes really use (anonymous,
  shared and swapped memory of its session and all descendants, shared pages by share) every 100 ms and kills them all
  past `memory_mb`; the job error is `stopped at its memory limit of N MB (it used M MB); raise it with --memory …`.
  Between two looks a per-process data cap holds (`ulimit -d` = `memory_mb` + 1024 MB; a shell that cannot set it
  refuses with exit 125); a command that fails after such a refused allocation gets an error naming `--memory` too.
  Reserved address space is free, so Node.js, Go and WebAssembly work under the default. Processes still running in the
  background after the command ended keep only the data cap. It can read what the
  node user reads (e.g. the node's data dir); output redaction keeps the node token out of the log.
- **`as: host`** (root on the machine): only when the node's owner-only setting `runtime.allow_host_exec` is on
  (default off; a controller's `PATCH` of it → 403; the owner turns it off per node at any time, refused at once).
  Otherwise 403 `host_exec_not_allowed` — checked before a controller's confirmation is asked. The route is destructive
  for `as: host`: every controller call answers 409 `confirmation_required` and runs once with the owner's approval
  (API.md "Owner confirmation"); the owner's own calls run directly. On the node: a container node starts a short-lived
  privileged helper container of its own image (`vibem-node-exec-*`, labels `vibem.managed`/`vibem.kind=node-exec`)
  that enters PID 1's namespaces (`nsenter -t 1 -m -u -i -n -p`), with a Docker memory limit (`memory_mb`, no swap;
  an OOM kill is named in the job error like above), 512 pids, the time limit (kill) and removal afterwards; a native root node runs it itself; a native non-root node uses
  `sudo -n` in `VIBEM_HOST_RUNTIME=sudo` mode; otherwise the job fails (`no root on this node: …`). The machine's
  admin can refuse root commands on the node itself with `VIBEM_HOST_EXEC=off` (the job fails: `this machine refuses
  root commands`), whatever the master says.
- **Audit**: every command is an Activity event `node.exec` (actor, node, `data {job_id, as, command (redacted, ≤ 500
  characters), exit_code, signal, timed_out, duration_ms, error}`; a root command's summary says `as ROOT`), plus the
  job events.
- **Protocol 35** (`node.exec` / `node.exec_cancel`, `command.progress.stream`): older nodes answer 409
  `node_outdated`; offline 409 `node_unavailable`; a node without the capability fails the job (`not run: …`).
- **Clients**: `vibem node exec <node> [--as node|host] [--timeout s] [--memory mb] [--cwd dir] [--detach] -- <cmd>`
  prints stdout lines to stdout, stderr and the platform's lines to stderr and exits with the command's exit code
  (`--confirm <id>` for a controller's root call); MCP tool `exec_node` (group `nodes`, in
  `vibem_mcp.tools.global_controller`). The global controller's prompt explains both ("Commands on nodes").

### 17.42 The node agent's own log (task VM-470, part 2 of VM-449, owner 2026-12-02)

When a node has a problem the owner reads what the node said, also after it disconnected or was cordoned.

- **On the node**: everything the node daemon (`vibem-node run`, the `vibem-node` container or service) writes to
  stderr also goes into a rolling buffer of the last 500 lines: `NodeLogLine {seq, at, level, text}` — `seq` counts
  from 1 per node process (`boot`, a random id), `at` from the line's own ISO time prefix (else the time it was
  written), `level` `error` / `warn` / `info` from the words of the line (an explicit `error:` / `warn:` prefix wins),
  `text` redacted (token shapes and the node's own token) and cut at 2000 characters.
- **Channel (protocol 36)**: `hello.log` carries the whole buffer `{boot, lines}` (≤ 500), each heartbeat message the
  lines since the last one (`heartbeat.log`, only to masters of protocol ≥ 36; older masters ignore the hello field).
  The master stores the hello's lines **before** the protocol check, so a node refused for a protocol mismatch still
  leaves the lines that say why. `hello.capabilities.node_log: true` = the node can be followed live: master → node
  `logs.open {source: node, tail}` (`container` ignored) answered like a container follow (task 258) with NDJSON
  `NodeLogLine`s on the tunnel stream — the last `tail` lines of the buffer, then each new one; the node ends a
  follower that falls 1 MB behind.
- **Master**: table `node_log_lines`; each `(node, boot, seq)` is stored once (a reconnect re-sends the buffer), the
  text redacted again with the master's redactor (vault values, patterns), at most 500 lines per node and nothing
  older than 24 h (by receipt time); a deleted node drops its lines.
- **API**: `GET /nodes/:id/logs?tail&level` (O + CG) → `NodeLogs {node_id, node_name, lines, connected, live,
  live_reason, received_at}` — the stored lines, oldest first (default 200, at most 500; `level` = that level or
  worse). `follow=true` streams `application/x-ndjson` lines from the connected node, redacted and filtered on the
  master, until the client disconnects; it ends when the node disconnects. 409 `node_unavailable` (not connected) /
  `node_outdated` (protocol < 36 or no capability): older nodes have no log at all.
- **Clients**: node page tab **Logs** — level filter (All / Warnings / Errors), Live (follow; off and explained when the
  node cannot be followed), Download of the shown lines (`<node>-node-<time>.log`, the CLI's line format); a
  disconnected node shows a note that these are the last lines it sent. `vibem node logs <node> [--tail n] [--level
  l] [-f]` prints `<ISO time>  LEVEL  text`; `-f` follows and, when the node cannot be followed, prints the stored
  lines and why (exit 0).
- **Not covered**: the master's in-process node (`master+node`) has no node log of its own (its log is the master's);
  lines a node wrote before `run` started (join) are not in the buffer.

### 17.43 Test machines (task VM-534, owner 2026-12-02)

Runs check machine installs and joins themselves (first: VM-270, a fresh amd64 machine joins the master and pulls its
node image). That needs a throwaway "machine" with systemd as PID 1 and its own dockerd —
a privileged container, which a run may not start (rule 4; the run's Docker proxy refuses privileged creates, §12).
So the **node agent** creates and owns such machines; the run only asks for one and execs scripts in it. These are the
only privileged containers a run can obtain.

- **Opt-ins (both, owner-only)**: the node setting `runtime.allow_test_machines` (default off) and the project config
  `test_machines.enabled` (default off). A controller's change of either → 403, also under the `allow_all` preset,
  `allow_security_changes` or danger mode (`test_machines` is a strict owner path like `full_access`; the node setting
  is in `OWNER_ONLY_NODE_SETTINGS`). While either is off, create and exec answer 403 `test_machines_not_allowed`
  (the message names the switch); list and remove keep working.
- **UI (VM-664)**: the project's Settings → Danger zone has a Test machines card (switch with a confirmation, the
  nodes that allow test machines, a note that both switches must be on); the node switch is Allow test machines in
  Node → Settings → Runtime & isolation.
- **API** (scopes O + R; a run token only for its own run, 403 otherwise; controllers have no access):
  `POST /runs/:id/test-machines {node, memory_mb (512–4096, default 3072), ttl_min (1–240, default the run's time
  left)}` → 201 `TestMachine {id, run_id, node_id, node, arch, status, container, volume, image, memory_mb,
  created_at, expires_at}`; `GET /runs/:id/test-machines` → `{items, errors}` (asked from every connected node);
  `PUT /runs/:id/test-machines/:tm/files?path=<container path>` streams a Docker tar archive into the machine; `GET` streams the archive out as `application/x-tar` (node protocol 46, chunk acknowledgements/backpressure). Both require an active run and a machine owned by it; run tokens are limited to their own run. CLI `vibem test-machine cp <local-file> <id>:/absolute/path` (or reverse) packs/unpacks one regular file as a streamed Docker archive. The destination follows `cp`/`docker cp` (VM-2105): one ending in `/` or naming an existing directory gets the file under its source name; any other is the file's own path, whose parent directory must exist — the same both ways. The CLI tells a machine directory by streaming an empty archive to it first; a `PUT` whose path does not exist answers 404 `path_not_found`, one that is not a directory 409 `not_a_directory`.
  `POST /runs/:id/test-machines/:tm/exec {script, timeout_s (≤ 3600, default 600)}` → 202 `JobAccepted` of a
  `test_machine.exec` job whose log is the output (`out| ` / `err| ` lines, redacted like `node.exec`, §17.41);
  `GET /runs/:id/test-machines/:tm/exec/:job?after=<seq>&wait_s=<0–30>` → `{job, lines, more}` (a run token cannot read jobs
  otherwise; `wait_s` long-polls until new lines, the job's end or the timeout, VM-1562: `vibem test-machine exec` follows
  with 25 s waits and backs off 1 s → 5 s against a master without it; other CLI follow loops poll at 1 s growing to 5 s, so
  a run's `api_calls` guard is not spent on waiting); `DELETE /runs/:id/test-machines/:tm` → `{id, node, container, volume}`. The run must be `starting` or
  `running` (409 `run_not_active`); the node is the one the run names (any node; the run can live elsewhere); one
  machine per run (409 `limit`).
- **Network**: the machine sits on the node's default bridge so it reaches the master over the LAN like a real
  machine — outside any egress policy. A run whose project restricts its mode's network (`network.<mode>.policy` not
  `full`) gets 409 `egress_restricted`.
- **On the node**: image `vibem-test-machine:<first 12 hex of the Dockerfile's sha256>` from
  `images/vibemachine-test-machine/Dockerfile` (debian:bookworm-slim + systemd + docker.io + curl/ca-certificates;
  embedded in the node, a unit test keeps both equal), built natively on first use with the classic builder (memory
  capped at 1 GiB), never pushed. Container `vibem-test-machine-<id>` (`<id>` = the run id's last 8 characters,
  lowercase, `-<n>`) and volume `vibem-test-machine-<id>-docker` at `/var/lib/docker`, both labelled `vibem.managed=true`,
  `vibem.kind=test-machine`, `vibem.run`, `vibem.node`, `vibem.test_machine`, `vibem.expires`; privileged,
  `CgroupnsMode: private`, memory = `memory_mb` with no swap, 4096 pids, restart policy `no`, tmpfs `/run`,
  `/run/lock`, `/tmp`, stop signal `SIGRTMIN+3`. A script runs as root through `docker exec` under coreutils
  `timeout` (exit 124 = timed out; cancel sends TERM).
- **Lifecycle**: removed (container and its volume, nothing else) when the run ends with any status, at its expiry
  (the node checks `vibem.expires` on start and every minute, also while the master is unreachable), and by orphan
  reaping: when a node connects and every 5 min the master sends `test_machine.reap {active_runs}` and the node removes
  the machines of other runs plus test-machine volumes without their container. Every object is checked in code
  (labels, name prefix, own node) before it is touched; Docker's label filter is only a pre-selection — the node's own
  `vibem-node` container and `vibem-node-data` volume can never match.
- **Audit**: Activity events `test_machine.created` / `test_machine.exec` (command redacted, ≤ 500 characters, exit
  code, duration, job) / `test_machine.removed` (reason: request, run status, orphan reaping) carry the run, project
  and node, so they show on the run page and in the node's activity.
- **Protocol 37**: `test_machine.create|list|exec|exec_cancel|remove|reap`, answered by `command.result` (exec output
  as `command.progress` with `stream`). Older nodes → 409 `node_outdated`, offline → 409 `node_unavailable`, a node
  without Docker access → 409 `node_unsupported`.
- **Clients**: `vibem test-machine create --node <n> [--memory-mb] [--ttl]`, `ls`, `exec <id> -- <script>` (or the
  script on stdin; exits with its exit code), `rm <id>`; `--run <id>` outside a run. `probe-it.sh` and
  `compose-smoke.sh` (host-only today) may later run through a test machine.
- **Joining as a node (task VM-535)**: the run may provision its own machine (§17.36) — bootstrap line, probe,
  session, self-approval, join token. The node that joins from it gets the labels `vibem.test-machine=<id>` and
  `vibem.test-run=<run id>` and the taint `vibem.test-machine:NoSchedule`; placement refuses it for every run, even one
  that requires the label. Those labels are reserved: `PATCH /nodes/:id` refuses to add, change or drop them (400
  `reserved_label`), and a test machine's join token joins only as a new node or its own test node again, never by
  the name of another node (409, task VM-556). The run may remove that node (`DELETE /nodes/:id[?wipe=true]`, `vibem node rm --wipe`) and
  no other (403). Removing the machine (request, run end, expiry, reaping seen by the master) also removes its probe,
  its provisioning sessions and the node joined from it. Those records of a run that is no longer queued or active are
  also swept by the master itself at run end, at its start and every 5 min (task VM-555), so they go even when the
  machine's node was offline as it went away and never reports it. The Nodes list, cards and detail show a
  `test machine` pill. **Quiet fixture (VM-667):** a test node gets no tool preinstall pass, no package sync, no tool
  update checks, no OS-update or old-agent offers in the updates digest and no node auto-update, and the health watch
  and the self-test raise no items about it. The Nodes list hides test nodes by default ("Show test machines (n)",
  `?test=1`), and Start run does not offer them; their removal resolves their items (VM-326).
- **Not covered**: QEMU-emulated machines (always the node's native architecture); more than one per run (a config key
  later); a UI beyond the Activity events and the test node's pill.

### 17.44 Integrations (task VM-816, owner 2026-12-06; planned, milestones M13–M20)

Everything VibeMachine talks to outside itself — git hosts, container registries, notification services, AI
providers, issue trackers, deploy targets, secret managers and third-party MCP servers — becomes one entity, the
**integration**, managed in one place (top-level menu **Integrations**). Today these live in five separate models
(`git_providers` §17.33, the `registry.*` setting §17.40, `notifications.*` channels §11, accounts §4.9/§9 and the MCP
catalog §13); this section is the target they move to. Not to be confused with the **integration strategy** of a repo
(§17.13: `repo.integration` direct merge or pull request), which keeps its name.
Implementation: core VM-817 (entity, API, CLI, MCP), VM-818 (project roles), VM-858 (migration safety) → VM-819
(migration and aliases), VM-820 (UI and Settings), VM-821 (agent access, MCP toggle), VM-822 (test kit); provider work
in M14 AI, M15 Git, M16 Registry, M17 Notifications, M18 Trackers, M19 Deploy, M20 Secrets.

**Principles (owner 2026-12-06, decision 70).**
1. The platform core calls provider APIs **directly** from the master (adapters below), never through an agent or an
   MCP server.
2. Agents use integration capabilities **through `vibem`** (CLI, generated MCP tools); the **master executes** the call
   with the integration's credentials. Provider tokens never enter run containers.
3. Third-party MCP servers are an **optional "MCP for agents" toggle** on an integration, fed from the same credentials.
4. One provider fills **several roles with one credential** (GitLab = git + registry + tracker).
5. Projects **pick an integration per role**; Settings keep only global behaviour.

#### 17.44.1 Entity
Implemented in VM-817 (API: `docs/API.md` "Integrations"; agent decisions 2026-12-06 in `DECISIONS.md`).
`integrations {id (ULID), name, version, provider, kinds[], url, auth, settings, capabilities, allowed_projects[],
enabled, mcp, health, source, migrated_from, created_at, updated_at}`.
- `name`: unique across all integrations (case-insensitive), 1–64 characters without `/` (the UI suggests a slug),
  renameable with the usual alias (the old name resolves through the newest `integration.renamed` event, like git
  providers VM-46 and accounts). Names of migrated records are kept (`gitea`, `builtin`, `webpush`, `ntfy`,
  `telegram`, account names), so config values naming them stay valid; a clash between two migrated records (an
  account named like a git provider) gives the later one a `-2` suffix, recorded as a rename so its old API keeps
  resolving it.
- `provider`: the adapter (table below), e.g. `gitea`, `forgejo`, `github`, `gitlab`, `bitbucket`, `vibemachine`
  (built-in git hosting + built-in registry), `oci` (any OCI registry), `harbor`, `ghcr`, `dockerhub`, `webpush`,
  `ntfy`, `telegram`, `discord`, `slack`, `matrix`, `smtp`, `webhook`, `claude`, `codex`, `ollama`, `jira`, `plane`,
  `ssh`, `docker`, `portainer`, `kubernetes`, `vault`, `mcp` (a bare third-party MCP server with credentials).
- `kinds[]`: the roles this integration serves, a non-empty subset of the provider's kinds: `git`, `registry`,
  `notify`, `ai`, `tracker`, `deploy`, `secrets`, `mcp`. Defaults to every kind the provider supports that the
  detected capabilities allow; the owner may narrow it (a GitLab used only as a registry). The UI shows an integration
  under the tab of each of its kinds.
- `url`: the service's base URL (http(s), no user/password, like git providers); presets fill it (`github.com`,
  `gitlab.com`, Codeberg = `forgejo` with `https://codeberg.org`, `ntfy.sh`, Docker Hub, GHCR). Null for providers
  without one (Claude subscription, web push).
- `auth {method, secret, username?, extra?}`: `method` ∈ `token | basic | ssh_key | app (GitHub App id + key) |
  device_login (node-local, Codex) | none`; `secret` is a **secret ref** (§17.44.4), never a value; `username` for
  basic/registry logins; `extra` names further refs (a registry `pull_secret`, a webhook signing secret, a Telegram
  `chat_id` is a setting, not a secret).
- `settings`: provider-specific, validated by the adapter's schema (owner/group or namespace, ntfy topic, Telegram
  chat id, Jira project keys, kube context, …). Never holds a secret (secret-looking literals are refused as in the MCP
  catalog, task 136).
- `capabilities`: the last detection result (§17.44.3) — `[{name, ok, missing_scopes[], detail}]` plus `detected_at`.
- `allowed_projects[]`: project ids that may use it; **empty = all** (the accounts convention, §4.9). A project role
  can only name an allowed integration; runs see only integrations allowed for their project.
- `enabled`: off = kept but unused (roles naming it fall back as if unset, with a warning on the project page);
  separate from `health`, which only checks set.
- `mcp`: the "MCP for agents" toggle (§17.44.6).
- `run_modes` (ai only, task VM-903; owner-only, never opened by permissions): the run modes it may serve; null or
  empty = the provider's default — `claude`, `codex` every session mode; `ollama` chat; any other provider chat, dev
  (never controller, test or merge unless the owner adds them). The modes are the session modes (dev, test, merge,
  controller, chat): research and design tasks run as dev runs (VM-1839/1840), so a written or stored
  `research`/`design` is `dev` (VM-1904; data migration `VM-1904-ai-run-modes` with one owner notice), and a research or
  design run recorded before counts as a dev run. The
  answer carries `allowed_modes` (the effective list; null for other kinds). Enforced twice: a config write that points
  a mode at a provider none of whose enabled ai integrations serves it —
  `task_types.design.variants[].provider` (checked as dev), `model_policy.rules[].set.provider` (for `when.modes`,
  every scheduled mode when absent) — is refused with 400 `validation_failed`, reason `mode_not_allowed` (only problems
  under the paths the write changes, so a narrowed integration never blocks unrelated writes; a provider without any
  enabled ai integration is not restricted); and account selection skips an account whose integration does not serve
  the run's mode (`global_controller` = controller), fallback included, like "no usable account".
- `health {state ok|degraded|failing|unknown, error, checked_at, since, failures, delivery?}` (§17.44.3; `delivery {at, ok, error}` = the last notification sent through a notify integration, VM-2188).
- `source`: `builtin` (always present, not deletable: `builtin` = provider `vibemachine`, `webpush`), `env` (seeded
  from env vars, e.g. `VIBEM_GITEA_URL`; edited through env only, as today), `owner`, `migrated`. `migrated_from {table,
  key}` makes the migration idempotent (§17.44.8).
- Every rule of §17 applies: `version` + `If-Match`, idempotency keys, events in the outbox (`integration.created |
  updated | renamed | deleted | tested | health`), entity history (§17.18). Kind-specific state stays in its own table
  keyed by the integration id (accounts: state, usage windows, node logins, colour, priority; web push: device
  subscriptions; MCP: checks and installs).

#### 17.44.2 Kinds and providers
| Kind | Role in the platform | Providers (milestone) |
| --- | --- | --- |
| `git` | repo hosting: create, protect, clone/push, merge, PRs, webhooks | `vibemachine` (built-in), `gitea`, `forgejo` (+ Codeberg preset), `github`, `gitlab` (cloud + self-managed), `bitbucket` (M15); any other remote stays a per-repo URL with an SSH key or login/password from secrets (VM-833), not an integration |
| `registry` | run and deploy images of projects (§17.40) | `vibemachine` (built-in), `gitea`/`forgejo` packages, `harbor`, `ghcr`, `gitlab`, `dockerhub`, `oci` (M16) |
| `notify` | owner notifications and answers (§11) | `webpush` (built-in), `ntfy`, `telegram` (incl. two-way controller chat), `discord`, `slack`, `matrix`, `smtp`, `webhook` (signed) (M17) |
| `ai` | provider accounts for runs (§9) | `claude`, `codex` (M14 moves them), `ollama` (local, on a node) (M14) |
| `tracker` | issue intake and sync (§17.13) | `github`, `gitlab`, `gitea`/`forgejo` issues, `jira` (Cloud), `plane` (M18) |
| `deploy` | pipeline step targets (§17.45.2) | `ssh` host, `docker` host (SSH or TLS), `portainer`, `kubernetes` (M19); a pipeline's `node` step stays the built-in target |
| `secrets` | secret backend for secret refs | built-in vault (always), `vault` (HashiCorp, M20) |
| `mcp` | a third-party MCP server with credentials and no core adapter | `mcp` (e.g. Sentry, Atlassian before a Jira adapter) |
AI harnesses (VM-823 decision; `HARNESS_OF` in `packages/agent-adapters`): a provider runs on the CLI that fits it —
`claude` and `ollama` on Claude Code, `codex` on Codex. On the node (VM-1154) tools, skills, MCP config and the version
stamp follow the harness CLI, accounts the provider. Gemini and OpenRouter (with the opencode harness) were removed in
VM-1726 (owner 2026-12-13); stored configs, accounts and integrations naming them are migrated with a notice (§17.44.8).
Not planned: storage/backup, network (Tailscale and the like), mobile stores, Gotify/Pushover; later: SSO (after
proper auth); undecided: monitoring (Sentry), Figma (owner 2026-12-06).

#### 17.44.3 Adapters, capabilities and health
- **Adapter** (`IntegrationAdapter` in `packages/shared/src/extensions/`, registered like the other extensions §17.4):
  `{provider, kinds, presets, authMethods, settingsSchema, detect(cfg) → capabilities, test(cfg) → TestResult,
  health(cfg) → HealthResult, ops}` plus one **facet per kind** that reuses the existing interfaces: `git` →
  `GitProvider`, `notify` → `NotificationChannel`, `ai` → `ProviderAdapter` + account handling, `registry` →
  `RegistryAdapter` (login, catalog, tags, delete — today's `RegistryCatalog`/manifest code), `tracker` →
  `TrackerSource` (list/get/comment/close issues, webhooks), `deploy` → `DeployTarget`, `secrets` → `SecretBackend`
  (resolve, list, optional write). Every adapter has a fake for unit tests.
- **Git adapters on the core (M15, task VM-828)**: `vibemachine` (the built-in server; auth `none`; its git facet is
  the registered `builtin` provider, so tokens and merges stay one instance) and `gitea` (auth `token`, setting
  `owner`). The master builds the env Gitea and every Gitea the owner adds through the `gitea` adapter's git facet with
  a vault-backed config (the token is read on every call, rotations apply at once), so runs, per-run credentials,
  merges, pull requests, branch protection, webhooks and issues behave as before. Gitea `detect` changes nothing:
  Gitea checks token scopes before it looks up a target, so probes against the impossible name `vibem~probe` (hooks,
  issues, packages) and empty create bodies (`/user/repos`, `/orgs/<owner>/repos`, `/admin/users`) answer 403 naming
  the missing scope, else 404/422; machine accounts and per-run tokens need a site admin (`/user` `is_admin`). Both
  pass the contract suite (§17.44.9): Gitea on fixtures recorded with `scripts/gitea-it.sh` and live there.
- **Forgejo and the Codeberg preset (task VM-829)**: the `forgejo` adapter shares the Gitea adapter's code (same
  `/api/v1`, same scope probes, the git facet is the Gitea provider) and has its own server check: Forgejo reports
  `<version>+gitea-<compatible Gitea version>` (or answers `/api/forgejo/v1/version`), so Test refuses a Gitea added as
  Forgejo and says to add it as `gitea`. Preset `codeberg` = Forgejo at `https://codeberg.org` (the add dialog and
  `vibem integration add <name> --preset codeberg --token -` ask only for the token). Hosted Forgejo gives no
  site-admin token: machine accounts and per-run tokens show as missing (regular mode). Forgejo counts as the Gitea
  version it names, so commit-status webhooks need a Forgejo that names Gitea ≥ 1.23 (9 and 11 name 1.22). It passes
  the contract suite on fixtures recorded against Forgejo 9 and live against Forgejo 9 and 11
  (`node scripts/it-services.mjs run forgejo -- pnpm vitest run packages/master/test/forgejo.contract.test.ts`), and
  the Gitea provider IT passes against Forgejo 11.
- **GitHub (task VM-830)**: the `github` adapter (kinds git, registry, tracker; URL optional = github.com, a GitHub
  Enterprise Server URL uses `<url>/api/v3`; setting `owner`; preset `github.com`). **Auth: a personal access token**
  (classic or fine-grained), decided over a GitHub App for now: it covers users and organisations without a public
  callback URL or key management. A GitHub App set up beside it (settings `app_id`, extra secret `app_private_key`)
  mints only the per-run tokens of MCP servers in run containers (§17.44.6, VM-1208). **Auth `app`** (VM-1159) makes
  the integration the GitHub App itself: the secret is the App's private key (PEM), settings `app_id` and `owner`
  (required in the dialog; the organisation or user the App is installed on), optional `app_installation_id`. Every
  git call uses an installation token minted from it (all the installation may do, cached in memory until five
  minutes before GitHub's one-hour expiry); nodes clone as `x-access-token`; repos are created only in an
  organisation; `/user` is never called. Test names the App and the installation (`<slug> (App installation <id> on
  <account>)`); capabilities follow `GET /app/installations/:id` permissions (`contents` read/write → repos, push,
  merge; `administration: write` → repo create/delete, rulesets, deploy keys; `pull_requests: write`;
  `repository_hooks: write` → webhooks; `issues`; `actions: write` → CI runs, logs and `vibem ci run`, VM-1470); GHCR is not offered (it takes no installation tokens); health
  mints (or reuses) the installation token, a refused App JWT = revoked. Such a row's git provider record keeps the
  key as its token secret; the provider built from the record reads the row's auth live, and the mirror keeps
  `app` and the row's extra secrets when the record changes. Fixture `github-app.json` (synthetic). Its git facet is the existing GitHub provider (repos, pull requests, merges, rulesets,
  webhooks, issues), and added GitHub hosts are built through it. `detect` makes no changing call: a classic token's
  `X-OAuth-Scopes` on `/user` decide the capabilities (`repo` → repos, push, merge, pull requests, rulesets, deploy
  keys, issues; `delete_repo`; `repo` or `admin:repo_hook` → webhooks; `read|write|delete:packages` → GHCR); a
  fine-grained token has no such header and GitHub cannot list its permissions, so `repos.read` is probed and the
  rest is reported available with a note that GitHub checks them per repo. `scoped_tokens` and `machine_account` are
  never available with a personal token. Test also refuses an owner that does not exist or is another user. Contract
  suite on fixtures (synthetic until re-recorded with a test account: `packages/master/test/github.contract.test.ts`).
- **GitLab (task VM-831)**: the `gitlab` adapter for gitlab.com (default URL, preset `gitlab.com`) and self-managed
  GitLab (`<url>/api/v4`), setting `owner` = group (`group/subgroup`) or user namespace; auth an access token
  (personal, group or project), sent as `PRIVATE-TOKEN`. Its git facet is the existing GitLab provider, and added
  GitLab hosts are built through it. `detect` reads the token's own scopes from `/personal_access_tokens/self` (`api`
  → all API work; `read_api` → reads; `write_repository` → push; `read_registry`/`write_registry` → registry; GitLab
  before 15.5 does not say: capabilities are then reported available, checked on use); `scoped_tokens` and
  `machine_account` are never available. Test reports the version (`/version`), names group/project tokens and refuses
  an owner namespace the token cannot see. Contract suite on fixtures (synthetic until re-recorded) and live against
  GitLab CE (`node scripts/it-services.mjs run gitlab --heavy -- pnpm vitest run
  packages/master/test/gitlab.contract.test.ts`; the kit provisions the tokens and a group) — on demand on a machine
  or from a runbook that fits it, never in the gate (the gate replays the contract fixtures).
- **Bitbucket Cloud (task VM-1160)**: the `bitbucket` adapter (kind git; no URL: api.bitbucket.org/2.0 only, Data
  Center is not supported; setting `owner` = the workspace slug, required). Auth `basic` = the account name (or the
  e-mail of an Atlassian API token) + the app password / API token; auth `token` = a workspace, project or repository
  access token (Bearer). Its git facet is a new Bitbucket provider: repos in the workspace (create, read, delete,
  emptiness), commits through `POST /src` (one multipart request per commit, unchanged files skipped), file reads,
  branch heads, pull requests (open or update, read, list) and their comments plus the participants' verdicts as
  reviews; git over HTTPS as `x-token-auth` (access token), `x-bitbucket-api-token-auth` (an e-mail user) or the
  account name. `detect` changes nothing: a user credential is named by `/user`, an access token (no account) by the
  workspace; when Bitbucket names the scopes (`X-OAuth-Scopes`, classic `repository:write` or API-token
  `write:repository:bitbucket` spelling; admin ⊃ write ⊃ read) the capabilities follow from them, otherwise they are
  reported available, checked on use. Branch restrictions (VM-1161; `repository:admin`): per protected branch a
  glob rule each for `force` and `delete` and, with a user credential, `push` limited to the credential's account
  (`/user` uuid, added to an existing push rule's users); an access token has no account, so it gets no push rule
  (noted in `check()`); existing rules are kept, so it is idempotent. Server-side merges (VM-1161; `repository:write` +
  `pullrequest:write`): Bitbucket cannot move a branch over the API, so the master merges a pull request of `head`
  into `base` (an open one of the repo's own branch is reused) — `fast_forward` when `merge-base` says `base` is an ancestor of `head`, else or
  when that is refused a `merge_commit`; a merge Bitbucket finishes in the background (202) is polled; a missing
  `base` is created at `head`; a conflict declines the pull request the merge opened and changes nothing.
  `deleteMergedBranch` deletes only a branch that `merge-base` shows is contained in `base`. Webhooks (VM-1162;
  scope `webhook`): `ensureWebhook` keeps one repo hook per URL (events `repo:push`, `repo:commit_status_*`,
  `pullrequest:*`, `issue:*`, the project's secret); the master's `/webhooks/bitbucket/:project` checks
  `X-Hub-Signature` (HMAC-SHA256) and maps the event key onto the same handling as the other kinds (a sync pass for
  pull requests and issues, `repo.pushed`/`repo.tagged` per change of a `repo:push`, a FAILED commit status → note
  or CI bug task). Per-run tokens and machine accounts never.
  Bitbucket is an integration only (ops, Test, health), not a legacy `git_providers` kind. Contract suite on fixtures
  (synthetic until re-recorded with a test workspace: `packages/master/test/bitbucket.contract.test.ts`).
- **Registry adapters on the core (M16, task VM-834)**: the `registry` facet (`RegistryFacet` in
  `packages/shared/src/extensions/integration-adapter.ts`) = `host`, `origin`, `namespace`, `login(use)` (the Docker
  login of a node or run for `{sub, repos, pullOnly, ttlMs}`) and the catalog the master reads and cleans up
  (`repositories`, `tags`, `manifest`, `remove` by digest; today's `RegistryCatalog` bound to the integration). Facets:
  `vibemachine` (the built-in registry, §17.40: every login is a token the master signs for the asked repositories,
  pull-only for joining machines; the catalog is read in process), `gitea`/`forgejo` (packages at `<url>/v2/`, images
  under `settings.registry_namespace` else `owner`, login `auth.username` else the owner with `auth.extra.registry`
  else the git token) and the new generic **`oci`** adapter (any OCI registry: registry:2, Zot, a cloud registry
  without an adapter of its own; auth `basic`/`token`/`none`, setting `namespace`; Test and detect follow the
  distribution API's auth flow — `/v2/` with Basic, on a Bearer challenge the realm's token — `registry.catalog` is
  probed; `registry.pull` is checked the way nodes pull (VM-2191: with the pull token, else anonymously; a 401/403 fails
  it with the gap `pull token`, "nodes will not be able to pull: add a pull token", which degrades health like a missing
  scope); `registry.push` is checked by opening a blob upload in `<namespace>/vibem-push-probe` and cancelling it
  (nothing stored; 401/403 = the gap `push`, any other answer `not checked: …`, which fails no role); delete is reported
  as unknown until a cleanup tries). Pulls only
  (`pullOnly`) use `auth.extra.pull_secret` or go anonymous, never the write secret. Every registry use goes through the
  facet of its provider: `RegistryService.facet()` builds the config from the role's row (VM-1695; `registry.*` before)
  and its vault secrets (`builtin` → `vibemachine`, `gitea` → `gitea`, `external`
  → the provider guessed from the host when it has an adapter, else `oci`), so run image pushes, node and join pulls,
  `POST /registry/test` and the registry cleanup answer as before. The catalog caches auth per origin, scope **and
  credential** (two integrations on one registry never share a login). Registry contract suite
  (`packages/master/test/registry-contract.ts`, on top of the adapter contract): push a fixed tiny image with the
  facet's push login, list it, read tag and manifest (digest, size, `created`), delete it by digest (or
  `unsupported`), a rejected login is `unauthorized`, no credential anywhere. Built-in in process; `oci` against
  registry:2, Gitea 1.22/1.24 and Forgejo 9/11 live (`node scripts/it-services.mjs run registry|gitea|forgejo -- pnpm
  vitest run packages/master/test/registry2|gitea|forgejo.contract.test.ts`, `VIBEM_FIXTURES_RECORD=1` re-records)
  and on recorded fixtures in the gate. Harbor (VM-835), GHCR and Docker Hub (VM-836) and the GitLab registry (VM-837)
  below.
- **Harbor (task VM-835)**: the `harbor` registry adapter. Login = a Harbor user or, recommended, a **robot account**
  (`robot$<project>+<name>`, a system robot `robot$<name>`) with its secret (auth `basic`, or `token` = the same
  pair); setting `project` (the images' namespace; `namespace` is accepted, as an external setting on a host named
  `harbor…` migrates with it); a read-only robot for joining machines = setting `pull_robot` + `auth.extra.pull_secret`.
  Test checks the server (`/api/v2.0/systeminfo`: `harbor_version`), the project (a missing project or no access is
  the Test error; it is not created; a robot without `project` `read` — as Harbor's UI creates them — is refused
  `/projects/<name>` and found by the exact name match of `/projects?name=`, VM-1181) and reads the login's rights
  from Harbor's permission API (`/users/current/permissions?scope=/project/<id>&relative=true`: `repository:pull` →
  `registry.pull`, `repository:push` → `registry.push`, `artifact:delete` → `registry.delete`, `repository:list` (or
  `pull`) + `artifact:list` + `artifact:read` → `registry.catalog` — the Harbor API's artifact calls check the
  `artifact` resource, VM-1181 —, a missing one named `<resource>:<action>`); a Harbor that refuses that call
  falls back to listing the project (push assumed, delete unknown). A tag retention policy on the project
  (`metadata.retention_id`) is named on `registry.delete`: Harbor deletes images by it too. The registry facet's
  catalog and the cleanup use the Harbor API, not `/v2/_catalog` (robots cannot list it): repositories of the
  project, artifacts with tags (`extra_attrs.created`; Harbor's artifact size counts the manifest too), delete by
  digest (403 = `unsupported`, naming the artifact delete permission). Contract suites against a fake Harbor over the real
  built-in registry (`packages/master/test/fake-harbor.ts`) in the gate and live against a real Harbor when
  `VIBEM_IT_HARBOR_*` is set (wiring Harbor into the test kit: VM-1177).
- **GHCR and Docker Hub (task VM-836)**: `ghcr` (github.com only; auth a **classic** GitHub token — fine-grained
  tokens cannot use GitHub Packages and Test says so; setting `owner` = user or organisation, default the token's
  login; capabilities from `X-OAuth-Scopes` on `/user`: `read:packages` → pull and catalog, `write:packages` → push
  and pull, `delete:packages` → delete) — the `github` git adapter's registry facet is the same, so one GitHub
  integration serves git and GHCR. ghcr.io has no `/v2/_catalog` and no manifest delete: the facet lists
  `/orgs|users/<owner>/packages?package_type=container` and their versions (a version's `name` = the manifest
  digest, `metadata.container.tags`) and deletes a version there; manifests are read from ghcr.io. `dockerhub` (auth
  the Docker ID + an access token; setting `namespace`, default the Docker ID; images `docker.io/<ns>/…`, the
  registry API at `registry-1.docker.io`): Test logs in at `POST hub.docker.com/v2/auth/token` (401 = rejected) and
  reads pull/push from the actions `auth.docker.io` grants for a probe repository (nothing is written); delete is
  unknown until a cleanup. Repositories and tags come from the Hub API (`/v2/namespaces/<ns>/repositories[/<r>/tags]`),
  manifests from the registry, and a delete removes the version's tags (Docker Hub has no manifest delete); a token
  without the delete permission is `unsupported`. An external setting on `ghcr.io` or a Docker Hub host goes through
  these adapters. Contract suites against fakes of both services over the real built-in registry
  (`packages/master/test/fake-cloud-registries.ts`) in the gate; live with the owner's test accounts
  (`VIBEM_IT_GHCR_TOKEN/OWNER[/SCOPED_TOKEN]`, `VIBEM_IT_DOCKERHUB_USER/TOKEN[/NAMESPACE/SCOPED_TOKEN]`,
  `pnpm vitest run packages/master/test/cloud-registries.contract.test.ts`): an owner check, never the gate.
- **GitLab container registry (task VM-837)**: the `gitlab` git adapter's `registry` facet, so one GitLab integration
  (kinds `git` + `registry`) serves a project as git host and registry with the same access token (`read_registry`
  pulls, `write_registry` pushes, `api` deletes; GitLab ignores the login name for access tokens: `auth.username` or
  `vibemachine`). Address: setting `registry_url` (a self-managed GitLab's registry, e.g.
  `https://gitlab.example.com:5050`), else `registry.gitlab.com` for gitlab.com; a self-managed GitLab without it
  fails with that message. GitLab keeps images inside projects and the platform names its images flat under the
  namespace, so the namespace is a **project path**: setting `registry_namespace` (`group/project`; a group or user
  works too when every image name is a project of it), default `<owner>/vibemachine-images`; the project must exist
  (GitLab creates none on push). A read-only deploy token for joining machines = `auth.extra.pull_secret` + setting
  `pull_username`. The registry's `/v2/_catalog` is admin-only, so the catalog uses the REST API: repositories of the
  project (`/projects/:id/registry/repositories`), else of the group, else of the user's projects; tags of a repository;
  manifests from the registry; a delete by digest deletes every tag on it (`DELETE …/tags/:tag`, 403 = `unsupported`:
  `api` + Maintainer); GitLab's own expiration policies are not touched. The registry role naming a GitLab row is `external`
  with that address, namespace and the row's token (read from the row, VM-1695); an external registry whose URL is a
  GitLab integration's registry (or `registry.gitlab.com`) goes through the adapter with that GitLab's API. Contract
  suites against a fake GitLab over the real built-in registry (`packages/master/test/fake-gitlab-registry.ts`:
  images project, group and user namespaces) in the gate; live with `VIBEM_IT_GITLAB_REGISTRY_TOKEN/PROJECT`
  [`VIBEM_IT_GITLAB_URL`, `VIBEM_IT_GITLAB_REGISTRY_URL`] (`packages/master/test/gitlab-registry.contract.test.ts`):
  gitlab.com test account or a GitLab CE with its registry on, never the gate. The kit's `gitlab` service (VM-1220)
  turns GitLab CE's registry on (plain http next to it, external_url = the tests' address so the token realm is
  reachable), creates `vibem-it/vibemachine-images` and exports these variables: `node scripts/it-services.mjs run
  gitlab --heavy -- pnpm vitest run packages/master/test/gitlab-registry.contract.test.ts` (on demand, heavy).
- **Notification adapters on the core (M16, task VM-838)**: the `notify` facet is a `NotificationChannel`
  (`packages/shared/src/extensions/notification.ts`; a message carries key, title, body, urgency, deep link, answer
  actions with an optional one-tap `url`, emphasised `notes` and provider `hints`; a result may carry provider
  `refs`). Built-in adapters `webpush` (auth `none`, no URL; sends through the push service's subscriptions and VAPID
  keys, at most two answer buttons, gone devices reported as `expired`; Test = VAPID keys readable + devices
  subscribed), `ntfy` (URL, preset ntfy.sh, setting `topic`, auth `none`/`token`/`basic`; one JSON publish with
  priority high 5 / normal 3 / low 2, click URL and up to three `http` actions POSTing the signed answer link) and
  `telegram` (auth `token` = the bot token, setting `chat_id`; one HTML `sendMessage` with one inline button per
  action, `refs` = the message id). The built-in channels of §11 (web push and, since VM-1693, the `ntfy`/`telegram` rows themselves) keep their
  own senders: the push service reads the row's url, settings and auth and sends through the facet, so
  routing, quiet hours, digests, approvals, answer links and the Telegram poll are unchanged. Test delivers nothing:
  ntfy reads `/v1/health`, `/v1/account` (401 = rejected, the user name), `/<topic>/auth` and publishes with an
  invalid priority — ntfy checks write access first (403 → `send` missing `write:<topic>`) and then refuses the
  priority (400 = may write); Telegram calls `getMe` (401 = revoked) and `getChat` (a chat the bot is not in →
  `send` missing `member:<chat>`). Notify contract suite (`packages/master/test/notify-contract.ts`): delivered with
  title, body and buttons, a long body cut to `maxBodyChars`, a rejected credential refused with a short error, no
  credential in results, errors or logs; ntfy on fixtures recorded against the test kit's ntfy (auth on with
  read-write default access, a writer with an access token and a read-only user) and live
  (`node scripts/it-services.mjs run ntfy -- pnpm vitest run packages/master/test/notify.contract.test.ts`), Telegram
  on a fake Bot API, web push on a fake push service.
  `discord` (VM-839; auth `token`; the secret is a channel webhook URL — or its token with setting `webhook_id` — or
  a bot token with setting `channel_id`; one embed per message, `refs` = the message id; no answer buttons, capability
  `actions` not ok). Test delivers nothing: a webhook is read (`GET /webhooks/<id>/<token>`: 401/404 = deleted or wrong:
  revoked), a bot calls `/users/@me` (401 = revoked) and `/channels/<id>` (403/404 → `send` missing
  `view_channel:<id>`). Errors never carry the webhook URL. Telegram and Discord pass both contracts on synthetic
  fixtures recorded from fakes of their APIs (`packages/master/test/fake-chat-apis.ts`,
  `notify-chat.contract.test.ts`); their live suites (`VIBEM_IT_TELEGRAM_TOKEN/CHAT`, `VIBEM_IT_DISCORD_WEBHOOK_URL`
  [`/BOT_TOKEN/CHANNEL`]) are an owner check and do not record (live answers carry chat and guild ids).
  `slack` (VM-840; auth `token`; the secret is an incoming webhook URL or a bot token with setting `channel_id`; extra
  `app_token` = the Socket Mode app token; Block Kit, `refs` = the bot message's `ts`; capability `actions` ok only when
  the app token opens a Socket Mode connection). Test delivers nothing: a bot calls `auth.test` (`invalid_auth`,
  `token_revoked`, `account_inactive` … = revoked; granted scopes from `x-oauth-scopes`: no `chat:write` → `send`
  missing `chat:write`) and `conversations.info` (not found, archived, or the bot not a member without
  `chat:write.public` → `send` missing `member:<channel>`; no `channels:read` = assumed); a webhook gets an empty post
  that a live webhook refuses with 400 `no_text` (403/404/410 = revoked); the app token calls `apps.connections.open`
  (the URL is never connected). `matrix` (VM-840; auth `token`, url = the homeserver, setting `room`; `refs` = the event
  id; no buttons): Test calls `/versions` (version), `whoami` (401 `M_UNKNOWN_TOKEN` = revoked) and `joined_rooms` (the
  room not joined → `send` missing `member:<room>`). Slack passes both contracts on synthetic fixtures from a fake Web
  API (`notify-slack-matrix.contract.test.ts`; live: `VIBEM_IT_SLACK_WEBHOOK_URL` [`/BOT_TOKEN/CHANNEL/APP_TOKEN`], an
  owner check); Matrix on fixtures recorded against a throwaway Conduit
  (`node scripts/it-services.mjs run conduit -- pnpm vitest run packages/master/test/notify-slack-matrix.contract.test.ts`,
  which also runs it live).
  `smtp` (VM-841; url `smtp://` / `smtps://`, auth `basic` or `none`, settings `from`, `to` (array or comma list),
  `security`, `allow_self_signed`; `refs` = the Message-ID): Test delivers nothing — connect, TLS, login (535/534 =
  revoked), MAIL FROM and RCPT TO per recipient, RSET; a refused sender or recipient makes `send` miss `from:<addr>` /
  `rcpt:<addr>`. `webhook` (VM-841; url = the receiver, auth `token` = the signing secret, at least 16 characters;
  `refs` = the delivery id): Test posts a signed `ping` (401/403 = the signature is refused, 404/410 = gone: revoked).
  Both pass the contracts in the gate against in-process servers (`notify-email-webhook.contract.test.ts`: an SMTP
  server with STARTTLS on a throwaway certificate, AUTH and a recipient rule; a receiver that verifies the signature
  itself and 503s first); email also live against Mailpit (`node scripts/it-services.mjs run mailpit -- pnpm vitest
  run packages/master/test/notify-email-webhook.contract.test.ts`, in runs).
- **Capability names** (stable strings, per kind): git `repos.read`, `repos.create`, `repos.delete`, `push`,
  `scoped_tokens`, `branch_protection`, `merge`, `pull_requests`, `webhooks`, `push_events`, `deploy_keys`,
  `machine_account`; registry `registry.pull`, `registry.push`, `registry.delete`, `registry.catalog`; tracker
  `issues.read`, `issues.write`, `comments`, `labels`, `webhooks`; notify `send`, `actions` (answer buttons),
  `two_way`, `attachments`; ai `runs`, `models`, `limits` (provider-reported windows), `device_login`; deploy `deploy`,
  `health`, `logs`, `rollback`; secrets `secrets.read`, `secrets.list`, `secrets.write`. The existing
  `GitProviderInfo.capabilities` booleans map onto the git names. Features check capabilities, never provider names,
  and degrade with a reason when one is missing (as today, §17.33).
- **Test connection** (`POST /integrations/:id/test`, owner; also before create with `dry_run`): reachability, version,
  the identity the credential belongs to, detected capabilities and **missing token scopes** per capability (e.g. "PR
  mode needs `pull_requests: write`"). The result is stored as `capabilities` and `last_test`, published as
  `integration.tested`; it never returns a credential. A passing Test counts as a successful health check; a failing
  one (other than only missing scopes) as a failed one (VM-1341).
- **Health**: a periodic check every `integrations.health_minutes` (default 15; 0 = off) of each enabled integration
  that a role or an allowed project uses — the adapter's cheapest authenticated call. One failure → `degraded`, two in
  a row → `failing`, which raises one `health` inbox item per integration (key `integration:<id>`, the error, the Test
  command, the projects and roles affected) and pushes as `health`; the next success resolves it (`integration.health`
  events on every state change). A provider answer that reveals a revoked or expired credential goes to `failing` at
  once. Accounts keep their own `state` (limited/exhausted/invalid, §9) beside `health`.
- **Role scopes (task VM-2187)**. Each kind's role needs some capabilities (`ROLE_CAPABILITIES`: git `push`, `merge`;
  notify `send`; registry `registry.pull`, `registry.push`). When the stored capabilities (the last passing Test) show
  one of them failing **for missing scopes**, a check or Test that would be `ok` is `degraded` instead with the error
  `missing scope <x> (<capability>, <kind>)`, and one `health` inbox item `integration-scope:<id>` names the scopes, the
  capabilities and where to grant them; a Test that finds them resolves it. Missing scopes no role needs stay on the
  card only, and a needed capability that fails without a named scope (web push with no device yet, a registry
  without a login) is no gap. The Git providers card reads a provider's scope refusal (Gitea `required scope(s): […]`)
  as a yellow "missing scope <x>", not "unreachable".
- **Notification sends are checks too (task VM-2188)**. Every notification sent through a notify integration (a routed
  event, a digest, a channel's Send test) reports its result: a failed send counts as a failed check (`degraded`, then
  `failing` with the `integration:<id>` item, pushed as `health` over the other channels), a later delivered send (or
  a passing Test without missing scopes) resolves it. `health.delivery {at, ok, error}` keeps the last send; while it
  failed, a passing periodic check keeps the state (the service answers, but may still refuse the notifications, e.g.
  an ntfy token that cannot publish). Settings › Notifications shows the last delivery per channel column (web push:
  from its devices) and names failed ones; the integration card shows it as "Last delivery".
- **Events: webhooks or polling (task VM-859, owner 2026-12-06)**. A master on a LAN gets no webhooks from github.com,
  gitlab.com, Bitbucket Cloud or Codeberg, and the owner wants no tunnel. Git integrations of `github`, `gitlab`,
  `bitbucket`, `gitea` and `forgejo` therefore have setting `events`: `webhook` (deliveries only), `poll` (always
  poll) or `auto` (default: webhooks while they arrive — a project whose last authenticated delivery is older than
  24 h, or that has none since the master started, is polled). Every `settings.poll_seconds` (30–86400; default the
  global `integrations.poll_seconds`, 300; 0 = never) the master makes one pass per integration over the repos of the
  projects whose git provider it is: the branch list (paged, at most 10 pages) and the most recently updated
  issue/pull request (GitHub issues; GitLab issues and merge requests; Bitbucket pull requests; Gitea/Forgejo pull
  requests and issues `since` the last check), each a **conditional request** (`If-None-Match`/`If-Modified-Since`; a
  304 answers the cached body and costs no GitHub rate limit). Moved, new or deleted branches become `repo.pushed`
  (`data.via: poll`) like a push webhook — run branches, VibeMachine's own recent merges and a head a webhook already
  reported are skipped; the first pass after a start only records the heads. A changed issue or pull request asks the
  provider sync (§17.13) for a pass soon, as an issue webhook does. Every answer's rate-limit headers (`X-RateLimit-*`,
  `RateLimit-*`, Bitbucket's `X-RateLimit-NearLimit`) are the integration's **budget**, shown on its card and in
  `vibem integration show`; under 10 % left it raises one `health` item `integration-budget:<id>` and polls nothing
  until the reset, leaving the rest for merges and pull requests. A 429 (or a 403 with nothing left) waits for
  `Retry-After` or the reset; other failures double the interval (at most 1 h) until a pass succeeds. Poll state and
  the budget live in memory (a restart begins with a baseline pass). Tracker-only providers (Jira Cloud, VM-846)
  are read by the provider sync's own pass (`git.poll_minutes`), not by this poller.
- **Webhook checks (task VM-2195)**. Installing a project's webhooks (`POST /projects/:id/git/webhooks`, the project's
  Repos & Git page › Install webhooks) sends each installed hook a harmless test delivery (Gitea's test push with
  before = after, GitHub's `ping`; none for GitLab, whose test re-sends a real push, or Bitbucket) and may wait for it
  (`wait_s`): `ping` says whether an authenticated delivery came. The integration's `events` add the last install,
  `no_delivery_since_install` (10 min after an install without a delivery) and the deliveries refused for a bad
  signature or token. `webhook` mode never polls, so a merge VibeMachine pushed to a provider repo of the integration
  that brought no delivery within an hour opens one `health` item `integration-webhook:<id>`; silence alone opens
  nothing (a quiet repo sends nothing either). The next delivery or another mode resolves it. All of it lives in memory
  like the poll state.

#### 17.44.4 Credentials
- Credentials are **secret refs**, never values in the integration row, its API answers, events, logs, audit or the
  activity log. A ref is a vault secret name (`"NAME"` / `{"secret": "NAME"}`); a pasted `{"value": "…"}` is stored as
  an auto-named secret (`INTEGRATION_<NAME>_TOKEN`, `created_for` the integration) like every inline secret (§12), and
  rotated on a new value. With a `secrets` integration (M20) a ref may also name an external secret
  (`{"secret": "vault-main:kv/vibem/github#token"}`), resolved by the master at use time and cached at most
  `integrations.secret_cache_seconds` (default 60; 0 = every use: a value read for a use serves that use's own
  synchronous re-reads for up to 5 s while the last read succeeded; a failed read is never answered with the value
  read before, VM-1285).
- **HashiCorp Vault** (task VM-852): provider `vault`, kind `secrets`. A ref `<integration>:<mount>/<path>#<key>`
  reads key `<key>` of the latest version of the KV v2 secret `<path>` under `<mount>`; the integration name in a ref
  has no spaces, `/` or `#`. Auth from the local vault only (no chains): `token` (a Vault token) or `approle`
  (`auth.username` = role id, `auth.secret` = secret id; the login token is reused until 80 % of its lease and
  replaced after a 403). Settings `namespace` (`X-Vault-Namespace`) and `approle_mount` (default `approle`). Test:
  `sys/health` (sealed, version), login, `auth/token/lookup-self` (identity, policies). External refs are accepted in
  integration credentials (`auth.secret`, `auth.extra`) whose integration is not legacy-backed (accounts and git
  providers keep vault names until their migration); a write naming an unknown or non-`secrets` integration is 400
  (`unknown_reference`, `wrong_kind`), a secrets integration's own credential must be a vault name
  (`external_ref_not_allowed`). Use: the integration must be enabled and, for a project's use, allow the project
  (403). A value younger than the TTL is served from memory; else Vault is read (one read per ref at a time), so a
  rotated value is picked up within the TTL. An expired value is never served while Vault is down: the use fails with
  503 `unavailable`, `details.reason` `secret_backend_unavailable` (unreachable, sealed, 5xx) or
  `secret_backend_denied` (credential or policy refused) and a message naming the ref, the integration and the cause;
  a missing secret or key is 404 (`secret_not_found`). Every failed read counts as a failed health check of the
  integration (a refusal fails it at once), so the second one raises its health item; the next good read resolves it.
  Sync users of the vault (`SecretVault.reveal`) get the cached value or 503 while it is being read; the master reads
  every integration credential that is an external ref at start and every ref used in the last hour again once it is
  half a TTL old (a 15 s pass). Values are registered with the redactor.
  Node env vars (task VM-1221, §4.7.2): `secret` may be an external ref too (checked on write; read with the MCP refs
  before a run's session env is answered, only the ones of the run's scope; left out when it cannot be read).
  MCP servers (task VM-1217): env/header values take `{{secret:<ref>}}` (and `{"secret": ref}`) too, checked on
  write like credentials. A run's refs are read (async, scoped to its project) before its session env is answered and
  delivered under `VIBEM_EXT_<INTEGRATION>_<KEY>_<hash>` (`secretEnvName`); run.start carries that name in place of the
  ref, so nodes render it like any `{{secret:NAME}}`. A ref that cannot be read is left out (logged with the reason, the
  server skipped on the node), never served stale. MCP checks read the entry's refs first.
  Web (task VM-1194): the add/edit dialog's credential field has a fourth source, **Secrets integration** (offered
  when an enabled `secrets` integration exists and the API would take a ref: not for a secrets integration itself or a
  legacy-backed provider): pick the integration, type `mount/path#key` (checked as typed; Add/Save stay off while it is
  malformed). An edit of a ref opens on it ("Read from vault-main at kv/vibem/github#token"); a card shows a ref as a
  **Credential** row (`kv/vibem/github#token from vault-main`), and Remove never offers deleting it from the vault.
- **External refs in pipelines** (task VM-1218): every secret name of a pipeline (`secrets[].secret`, http header
  `{secret}`, ssh `key_secret`/`password_secret`, docker `ca_secret`/`cert_secret`/`key_secret`, a webhook trigger's
  `secret`) may be an external ref. Save checks the integration exists, is of kind `secrets` and allows the project
  (a global pipeline only an integration limited to no project); the 400's `details.reason` is `unknown_reference`
  or `wrong_kind` for the first two. A run reads every ref of its pinned version once, before its first step, with
  the pipeline's project; a failed read fails the run before anything ran, its error naming the ref and the status
  (`503 unavailable` while Vault is down). Values are registered with the run's redactor like vault secrets. A
  webhook trigger reads its ref on each delivery (TTL cache); a ref that cannot be read answers 503 unless another
  trigger verified the request. External refs among the credentials (`auth.secret`, `auth.extra`) of the
  integrations its steps name (docker, portainer, kubernetes) are read in the same pass.
- Resolved values are registered with the redactor for as long as they live (§12).
- **Who holds them**: the master (all provider API calls, principle 1). A node receives a credential only for
  an operation the node itself must perform and only over a secure channel, in the session env stripped before the
  container starts (§17.30.1): git clone/push of regular-mode providers and generic remotes (§17.33), registry
  logins for builds and pulls (§17.40), node-local AI logins (Codex device login stays in `<node data>/accounts/<id>/`).
- **Run containers get no provider credential.** They get only what VibeMachine itself issues and revokes at run end:
  the run's API token, read/push access through the master's git proxy (VM-804/806), built-in registry tokens,
  machine-account scoped tokens. AI credentials are the one existing exception by necessity (the provider CLI runs in
  the container and needs its account, §17.30.1, one session at a time); they stay so. A third-party MCP server that
  cannot run master-side gets a short-lived per-run token (§17.44.6), never the integration's own credential.
- Rotation: `PATCH /integrations/:id {auth: {secret}}` or a new pasted value; the master re-tests at once and
  resolves a `failing` health item when the test passes.

#### 17.44.5 Project roles
Implemented in VM-818 (config `integrations.roles.*`, `GET /projects/:id/integrations`, `vibem integration use|roles`);
the roles are not read by the git, registry, notification and account code until the migration (VM-819) and the provider
milestones; the dedicated Project settings section is VM-820 (until then the keys show in the generic settings).
A project picks one integration per role. Roles are config keys under `integrations.roles.*` with the usual layers
(global default → project override, §5; the effective value and its source are shown), **owner-only** (security keys,
like `notifications.*`: a controller that could re-point a role could route code or approvals elsewhere).
| Role key | Kind | Value | Replaces |
| --- | --- | --- | --- |
| `repo_host` | git | integration name | `Project.git_provider`, the default provider (§17.33) |
| `registry` | registry | name or null (= none); default `builtin` | the retired `registry.*` (§17.40; moved by VM-1695) |
| `issue_sources` | tracker | list of names | `repo.issue_sync` provider (§17.13); per-repo opt-in stays |
| `notify` | notify | list of names | the rows of the notification table `notifications.routes` (§11, VM-1734) |
| `deploy` | deploy | name or null | the deploy integration offered to new pipeline steps (§17.45.2); environments are gone (VM-991) |
- AI integrations have no role (VM-1757): the former `ai` role was never read when a run got its account — the
  account priority and each account's allowed projects decide (§9). The config sweep drops a stored
  `integrations.roles.ai` with a notice; every enabled AI integration allowed for a project serves its runs.
- Where they are edited (VM-1757): the global value of each role is "Used for" on the card of an integration of its
  kind (Integrations page; a single role moves to the checked integration, unchecking leaves it unset); a project's own
  choice is in its Settings › Integrations. The issue intake (`integrations.issue_intake.*`) is on the Trackers tab and
  in the project's Integrations section. Neither is a row of the settings groups any more.
- A role may name only an enabled integration of that kind allowed for the project (else 400 `not_allowed` /
  `wrong_kind`); deleting or narrowing an integration that a role uses is refused (409 with the users), as git
  providers today.
- A repo may override `repo_host` with `repo.host` (mixed projects, §17.33; not implemented yet: one provider per
  project); generic remotes keep `repo.credential`.
- `repo_host` of an existing project is pinned at migration (projects keep their provider, decision 59); changing the
  role later does not move repos (moving stays a manual mirror → push → change remote, then
  `POST /projects/:id/git-provider`, task VM-1355).
- Behaviour stays in its settings: notification routing (`notifications.routes`, now by integration name), quiet
  hours, digest, approvals from notifications (`notifications.approvals.<channel>`), registry cleanup,
  `git.poll_minutes`, model policy and limits behaviour.
- Routing by integration name (VM-1352): the rows of the notification table `notifications.routes.*` hold the built-in
  channel names (aliases of the built-in web push row and the channel rows, VM-1693, which keep
  their own senders) or the name of a notify integration the owner added; a patch naming anything else is refused
  (config refs, kind `notify`), a renamed integration's name follows in every layer and a removed one leaves them. A
  routed event goes through the integration's adapter `notify` facet with the row's own config; ntfy rows get the
  ntfy channel's signed answer buttons (approvals per `notifications.approvals.ntfy`), other providers list the
  options and link to the item. An added integration named like a built-in channel is reached through that channel.
  Until the Settings routing table lists integrations (VM-1353) such a row is marked "not used yet" on its card and in
  the Add dialog, and its name shows as an "unknown to this page" chip.
- The `notify` role switches delivery (VM-1354; the notification table since VM-1734): a config patch that sets
  `integrations.roles.notify` on a layer rewrites that layer's table rows in the same write to what the role names — a
  built-in or migrated row by its channel name (`webpush`, `ntfy`, …), an added notify integration by its own name.
  Each row keeps the named targets it routes; a target no row names yet joins every event already routed somewhere
  (with none routed at all, the events routed by default), so switching it on delivers at once; a target left out of
  the role leaves every row. `null` leaves the table as it is; a patch that sets `notifications.routes` itself is not
  rewritten. The legacy bridge no longer maps the role (VM-819's `rolesToLegacy` keeps `repo_host` and
  `registry`), and the role no longer warns that an added integration is not routed (VM-1249).
- API: `GET /projects/:id/integrations` → per role `{value, effective, source}`; set through config
  (`vibem config set integrations.roles.registry harbor --project p`) or `vibem integration use <name> --role
  registry [--project p]`.

#### 17.44.6 Agent access and "MCP for agents"
Implemented in VM-821 (API: `docs/API.md` "Integrations"): ops (`GET /integrations/:ref/ops`, `POST
/integrations/:ref/ops/:op`, `vibem integration ops|call`), the remote form of "MCP for agents" (`POST
/integrations/:ref/mcp`, `vibem integration mcp`) and the generated MCP entry. The capabilities are
`integrations.ops_read` (default: every role) and `integrations.ops_write` (default: controllers) — separate from
`integrations.read|edit`, which govern the integration records themselves. Until the git code reads the roles, a
project's current git provider counts as named by a role. Friendly commands (VM-1056): `vibem pr ls|show` and
`vibem issue ls|show|comment` — and, for GitHub Actions (VM-1470), `vibem ci ls|run|wait|logs|jobs|checks` over the git ops
`ci.runs`, `ci.run`, `ci.logs` (VM-1382: a run's failed or named jobs with their highlights and last lines), `ci.jobs` and
`ci.checks` (VM-1769: a run's jobs; the checks of a branch, tag or commit), `repo.rulesets` (`vibem repo rulesets`) and
`ci.dispatch` (start a `workflow_dispatch` workflow such as the Nightly on a ref, then follow the run to its
conclusion; a write op, so by default controllers start workflows without an owner approval: it changes no code and
costs only CI minutes; the App needs the repository permission Actions: Read and write) — call the ops on the role (`:ref` = `repo_host` / `issue_sources`, the latter falling back
to the repo host until tracker adapters exist), with `repo` defaulting to the project's only repo on that integration,
else its workspace repo. The stdio form (VM-1058): `mcp.server {transport: stdio, command, args, env, credential_env,
memory_mb, node}` runs the server in the run image in a sidecar container on a node (kind `mcp_sidecar`, memory-capped,
default 256 MB, removed when idle for 10 minutes, when the toggle goes off and when the node restarts) with the
credential in `credential_env` as a session secret; the master forwards each message over the node channel (protocol 43
`mcp.sidecar`) to the toggle's node or a connected one on a secure channel, and the sidecar holds one MCP session for
every caller. The exception's core (VM-1205): `mcp.server {transport: container, command, args, env, token_env,
ttl_minutes}`, allowed only for adapters with a `runTokens` minter and switched on only with the owner's
`confirm_token_in_runs` (kept as `mcp.token_in_runs`); the generated entry runs the command in the run container with
`token_env` = `${VIBEM_MCP_TOKEN_<id>}`, a token the master mints with the run's session secrets (scoped to the
project's repos, read-only unless writes are on and allowed), records in `integration_run_tokens` and revokes at run end
or by the 10-minute sweep. Minters: GitLab project access tokens on the workspace (or first) repo, expiring by day
(VM-1206); Gitea/Forgejo per-run machine accounts (site-admin token; collaborator on the project's repos, read or
write; tokens never expire, so the revoke deletes the account, VM-1207); GitHub App installation tokens (VM-1208: an App
set up beside the personal token — settings `app_id`, optional `app_installation_id`, extra secret `app_private_key`;
one-hour tokens on the project's repos with contents/issues/pull_requests read or write, revoked as themselves and
kept only in the master's memory; a row without the App refuses the form; the add/edit dialog has fields for the App id, installation id and private key — the key a vault secret — and the MCP dialog shows the integration's `run_tokens.problem` on the in-container choice, VM-1210). Not yet: MCP tools generated from the op catalog in vibem-mcp
(follow-up of VM-821).
- **Through vibem, executed by the master.** Each adapter declares **ops** — named, typed operations on a capability:
  `pr.list`, `pr.get`, `pr.comment`, `pr.checks`, `issue.list`, `issue.get`, `issue.comment`, `issue.create`,
  `ci.status`, `ci.logs`, `registry.tags`, `deploy.status`, `deploy.logs`, … with a JSON schema for args and result.
  `GET /integrations/:id/ops` lists them; `POST /integrations/:id/ops/:op {args}` runs one on the master with the
  integration's credentials. CLI `vibem integration ops <name>` and `vibem integration call <name> <op> [--arg k=v |
  --json args]`, with friendly commands for the common ones (`vibem pr ls`, `vibem issue show`); the MCP tools are
  generated from the same op catalog (decision VM-801: CLI first, MCP thin). Results are redacted; text that comes from
  outside (issue bodies, PR comments) is marked untrusted (VM-844).
- **Scope**: a run token may call ops only on integrations its project may use (allowed + named by a role), only on
  the project's own resources (its repos, its registry namespace, its issue sources), and only ops
  its run type's permissions allow (`permissions.<role>` capabilities `integrations.read` / `integrations.write`,
  VM-803 and the permissions decision of 2026-12-06). Controllers follow their scope; the owner may call anything.
  A repo is the project's own on an integration when the integration hosts its remote (same host, owner and name) and
  the owner stands behind it: `provider_access` on the project's git provider, `remote_trusted` on any other (VM-2270).
  Every call is audited (`integration.called {integration, op, actor, run_id, target, status, ms}`, no bodies) and
  rate-limited per run (§17.19).
- **MCP for agents** (`mcp {enabled, server, modes[], tool_allowlist[], write_tools}`): attaches a third-party MCP
  server (e.g. GitHub, Atlassian, Kubernetes) to runs of the integration's allowed projects, fed from the same
  credentials. Preferred form: a **master-side proxy** — the master connects to the server (a remote http server with
  the credential added by the master; a stdio server in a memory-capped sidecar container on a node, outside every run
  container) and exposes it to runs at `/integrations/:id/mcp` (Streamable HTTP, run-token auth), filtering tools by
  the allowlist and the run's permissions and auditing each call like an op. Every message that can bring the server's
  text is such a call (`resources/read`, `prompts/get`, methods the proxy does not know; not connecting, pings,
  notifications and lists); with a tool allowlist only its tools are served. The integration appears in the MCP
  catalog as a generated read-only entry (`source: integration:<name>`) that `mcp.<mode>` selects like any other;
  turning the toggle off removes it from new runs. **Exception**: a server that must run inside the container with the
  token gets a short-lived per-run token minted from the integration (GitHub App installation token, GitLab project
  access token with expiry, Gitea scoped token), revoked at run end, only after the owner confirms the warning on the
  card ("a token enters runs"); providers that cannot mint one cannot use this form. The built-in `gitea` MCP entry
  becomes this toggle on the Gitea integration. A server's answers are untrusted input unless the owner switches on
  `trusted_answers` (VM-1306): a run that called its tools has its merge held for the owner's review (§6.5, VM-856).

#### 17.44.7 UI: Integrations menu and Settings
- **Integrations** (top-level menu) with tabs **Git, Registry, Notifications, AI, Trackers, Deploy, Secrets, MCP**.
  Cards show provider, name, URL, health, capabilities (badges, missing scopes), allowed projects, the roles and
  projects using it, a Test button and the MCP toggle. Add flow per provider with presets. AI: the Accounts page
  moves here unchanged in function (pool, states, reset times, usage charts, login/re-login, refresh limits). MCP: the
  MCP catalog (install, check, context cost, import) moves here as its own tab, including integration-provided entries.
  Notifications: channels and web push devices; routing stays in Settings.
- **Settings** keep only global behaviour: general, runs and modes, limits and model policy, scheduling, notification
  routing/quiet hours/digest, security, secrets vault, backups, API tokens, permissions. Accounts, git providers,
  registry, notification channels and MCP leave Settings; their old sections link to the Integrations tab.
- **Project settings**: an Integrations section with the roles (§17.44.5), effective value and source.
- Old URLs redirect (`/accounts` → `/integrations/ai`, `/settings?section=git|registry|mcp` → the tab, notification
  channel sections → `/integrations/notifications`).

Implemented so far (VM-1037): the page `/integrations/<tab>` (`/integrations` → Git; nav entry Integrations) with the
eight tabs, cards (provider, URL, health, kinds, capability badges with missing scopes, allowed projects, global roles
and the projects whose roles resolve to it, enabled switch, MCP-for-agents state, Test with its result), an add/edit
dialog per provider (presets first: Codeberg = Forgejo at codeberg.org, GitHub, GitLab.com, ntfy.sh, plus adapter
presets; auth token/basic/none with a vault secret field; the provider's settings as text fields — Harbor project, OCI namespace, the git host's owner/group/workspace, from `settings_fields` of `GET /integration-providers`, required ones checked before Add/Save, empty ones not stored, VM-1176; an enum setting with `options` is a select and a refused save's `settings.<key>` problems show under their field, VM-1340; an on/off setting (`boolean`) is a checkbox, and a notify row's dialog offers every value its Settings › Notifications card edits (Telegram chat id and chat with the Controller, Discord channel id, Slack app-level token, email recipients and self-signed certificate), VM-1692; allowed projects) and remove (optionally with its secret).
Built-in, env and settings-mirrored rows say where they are changed instead of offering Edit/Remove. The add flow
reads `GET /integration-providers` (spec providers plus registered adapters). For UI tests the master registers a
test-only adapter `fake` (git, registry, notify) with `VIBEM_TESTING=1` + `VIBEM_TEST_FAKE_INTEGRATIONS=1`.
VM-1038: the tabs host the pages of the legacy records, which stay the source of truth until M14–M17 — Git: git
providers, remote test, SSH host keys and the `git.*` keys; Registry: the registry setting and usage;
Notifications: web push devices, Telegram and ntfy; AI: the Accounts page; MCP: the MCP catalog. Their cards list only
integrations not mirrored from those records ("Other integrations"), except git provider rows whose provider has
further secrets the provider form cannot hold (GitHub: the App's private key, VM-1210): they keep a card too, for the
App fields and MCP for agents ("Integrations"). Settings lost Git, Registry and MCP (old URLs
redirect, query kept); Settings › Notifications keeps routing, approvals and the link target and links to the tab;
`/accounts` redirects to `/integrations/ai`; the sidebar's Accounts entry became Integrations. VM-1039: Project
settings › Integrations lists every role with its effective integrations (linked to their tab), the source (this
project / global default / platform default), the warnings, and a picker (single roles: a select, list roles:
checkboxes) of the integrations of the role's kind that are enabled and allowed for the project; it stages
`integrations.roles.<role>` into the page's Save bar, "Use the default" drops the project override. VM-1057: each
card has an "MCP for agents" section — a switch and a configure dialog (server URL, credential header and prefix when
the integration has a credential, run modes — the session modes dev, test, merge, controller and chat; research and
design tasks run as dev runs, so a stored `research`/`design` is shown and served as `dev` and a one-time data
migration rewrote such rows with a notice, VM-1903 —, tool allowlist, write tools), owner-only (others see it read-only) —
showing the generated entry name `integration-<name>`, the server, modes and tools and that the credential stays on
the master; switching on without a server opens the dialog first. A legacy row whose toggle maps a catalog entry (the
built-in `gitea`) shows the switch only. The MCP tab lists generated entries with a `generated` pill, a locked switch
and a row link to the integration's card (`/integrations/<tab>#integration-<id>`) instead of the edit drawer.

#### 17.44.8 Migration and compatibility
The safety procedure is implemented in VM-858: data migrations in code (`data_migrations`, `vibem-master migrate
status | --dry-run [--db FILE] | rollback <id> | retry <id>`), runbook in `docs/OPERATIONS.md` "Infrastructure
migrations".
Implemented in VM-819 (data migration `VM-819-integrations`, `packages/master/src/integrations/legacy.ts` and
`legacy-bridge.ts`; API.md "Integrations"; agent decisions 2026-12-06 in `DECISIONS.md`). Until the provider milestones
move the adapters, the legacy records stay what the platform runs on: the master **mirrors** them into the integration
rows (at start and after writes through the old paths; a value is re-applied only when its legacy record changed) and
integration writes on legacy-backed rows go **through** to the account / git provider; the global `repo_host` role set
by the owner goes back to the default provider. Settings v2 moved the notification channels' settings (VM-1693) and the
registry setting (VM-1695) onto their rows: data migrations `VM-1693-notify-channels` and `VM-1695-registry` read the raw
stored layers once, put the values on the rows (and the registry role on each layer that set `registry.*`), detach the
mirrored rows (`migrated_from` cleared: the mirror derives no such rows any more) and the config sweep then drops the
keys with one notice per layer. The registry migration: `none` → role null; `builtin` → the built-in row gets the
global URL/namespace, a project with its own gets a `registry-<slug>` built-in row; `gitea` → the Gitea's git row gains
kind `registry` and the global namespace (`settings.registry_namespace`), login (`auth.username`), registry token
(`auth.extra.registry`) and pull token (`auth.extra.pull_secret`), which the mirror keeps from then on; a project with its
own values gets a `registry-<slug>` Gitea registry row (`settings.git_provider`); `external` → the mirrored `registry` /
`registry-<slug>` row (created when missing) with URL, login, secrets and namespace, or the row the layer's role already
names when it means the same registry (a GitLab row). What a git provider record has no column
for stays on the mirrored row and the mirror keeps it: settings beyond the owner (VM-1176), App auth and extra secrets
(VM-1159/VM-1210) and the **allowed projects** (VM-1358: before, a git integration limited to projects was saved and
re-mirrored as every project; the Git providers dialog edits them on the mirrored row, and a provider limited to
projects says so on its row). Aliases follow `docs/COMPATIBILITY.md`
(VM-862): `Deprecation: @<time>` (RFC 9745) + `Sunset` instead of `Deprecation: true`, plus the `Link` header. Not
deprecated in this release (no successor does their job yet): `GET|PATCH /accounts…` and `vibem account ls|show|set`
(state, usage, plan, priority and colour stay in the account table), the git provider, registry and ntfy/Telegram test
routes and `vibem git provider test` / `vibem registry test` (deprecated when their providers get integration adapters,
M15–M17). VM-824: accounts got the `claude`/`codex` integration adapters (Test: account state, node logins, an API
key's model list; health: the account state without network calls and without a second inbox item); the AI tab shows
each account's integration health and Test beside its state. A key the provider refuses (401/403) on a Test makes the
API-key account `invalid` (VM-1351), so runs skip it and its health stays failing until Replace token stores a fresh key
or `vibem account set <name> --state ok`.
Removed providers (VM-1726, owner 2026-12-13): Gemini, OpenRouter and their opencode harness are gone. At master start
the config sweep drops `gemini`/`openrouter` from the stored layers — `modes.*.provider`, `controller.provider`, design
variants, `limits.fallback.*`, model rules, `model_policy.providers.*` — and the whole
`integrations.smoke_spend_cap_usd`, with an owner notice; the infrastructure data migration
`VM-1726-removed-providers` (backup first) deletes their accounts and integrations and tells the owner in a notice. Run
history keeps its old provider values.
Runs once at master start after the migration-safety procedure (VM-858: automatic backup first, dry run on a copy of
the production database with a diff of affected records, dev before prod, tested rollback). Idempotent: every source
record is matched by `migrated_from`, so a rerun is a no-op. Old tables and config keys are **not dropped** in the
same release (rollback = the previous binary on the restored backup); a later release removes them after an owner
decision.
- **Git providers** → integrations kind `git` with the same `name`; `builtin` → the `builtin` integration (provider
  `vibemachine`, kinds git + registry); the env Gitea → `source: env`; Gitea/GitHub/GitLab get the extra kinds their
  token allows (registry, tracker) after the first test. `none` is not an integration: `repo_host` null = generic
  remotes. The default provider → global `integrations.roles.repo_host`; `Project.git_provider` → the project's
  `repo_host` override (pinned, as today). Webhook secrets and machine-account state move with them.
- **Registry setting** (until VM-1695 moved it onto the rows, above) → role `registry`: `builtin` → `builtin`; `gitea` → the Gitea integration named by
  `registry.provider` (gains kind `registry`; `namespace`/`username`/`secret` that differ from the git ones become its
  registry settings/auth); `external` → a new integration `registry` (provider guessed from the host: `ghcr`,
  `dockerhub`, `harbor`, else `oci`) with url, username, secret and `pull_secret`; `none` → null. A project override of
  `registry.*` becomes a project role override (an external one creates `registry-<slug>` allowed to that project).
- **Notification channels** → `webpush` (built-in; device subscriptions unchanged), `ntfy`, `telegram`, `discord` (VM-839),
  `slack` and `matrix` (VM-840; Slack's app token as the extra `app_token`), `smtp` (auth `basic` with the login) and
  `webhook` (VM-841)
  integrations with the same names, so `notifications.routes` and `allow_approvals_channels` keep their values;
  `notifications.channels` → global role `notify` (both retired into the notification table by VM-1734). Answer
  tokens and the Telegram poller keep working.
- **Accounts** → integrations kind `ai` with the **same id** and name (provider `claude`/`codex`, `auth` from
  `secret` or node login, `allowed_projects`, `enabled`); the account table keeps its state, usage, node logins,
  colour and priority keyed by that id. Runs, usage history and `limits.*` config naming accounts stay valid.
- **MCP catalog** stays `mcp_catalog` (its API is unchanged); only its UI moves. The built-in `gitea` entry becomes
  the Gitea integration's MCP toggle (on where it was enabled in any `mcp.<mode>`).
- **Old API and CLI stay as aliases** (VM-819): `/git/provider(s)*`, `/accounts*`, `/registry/test`,
  `/notifications/{ntfy,telegram}/test` and the `notifications.channels` config key keep working (`registry.*` until
  VM-1695),
  translated to integrations; alias answers carry `Deprecation: true` and a `Link: <…/integrations…>;
  rel="successor-version"` header, and `vibem git provider …`, `vibem account add|rm|ls`, `vibem registry test` print
  a one-line deprecation hint on stderr naming the new command and are marked deprecated in help. Kind-specific
  actions that the generic CRUD does not cover stay first-class commands (`vibem account login|setup-token|refresh`,
  `vibem registry usage|cleanup`, `vibem mcp check|install|import`, `vibem git account|webhooks`). Removal of an alias
  needs an owner decision and at least two releases.
- After the migration runs, merges, registry pushes, notifications and account selection behave exactly as before
  (scenario tests, VM-819).

#### 17.44.9 Testing strategy
The kit is implemented in VM-822: the contract suite `packages/master/test/integration-contract.ts`, recorded
fixtures `packages/master/test/http-fixtures.ts`, the services helper `scripts/it-services.mjs` and the live smoke
service `packages/master/src/integrations/live-smoke.ts` (API.md "Integrations"; `docs/EXTENDING.md` has the recipe).
1. **Adapter contract suite** per kind (VM-822): one shared suite (detect, test, health, each op, error mapping,
   missing scopes, no credential in results or logs) that every adapter must pass. The fake adapter runs it in the
   normal gate; real adapters run it on **recorded HTTP fixtures** (record/replay, credentials and personal data scrubbed
   at record time, fixtures covered by the secret scan).
2. **Self-hosted providers in containers** inside test runs (docker_in_run, `scripts/it-docker.sh`, memory-capped,
   `vibem-test-*`): Gitea, Forgejo, `registry:2`, ntfy, Conduit (Matrix), Mailpit (SMTP), Vault dev mode, k3d or kind,
   Portainer CE, sshd, docker-in-docker, Ollama with a tiny model, Plane. Light services run in test runs that touch
   the area; heavy ones (GitLab CE, Harbor: ~4 GB+) only on demand on a node that fits them, with memory and pids
   requests (VM-860). Fixtures for item 1 are recorded against these where possible.
   **Light and heavy (VM-860).** Light = Gitea, Forgejo, `registry:2`, ntfy, Conduit, Mailpit, Vault, Portainer, sshd
   (≤ 512 MB, ≤ 256 pids each): they fit the default `docker_in_run.mem_limit_mb` and may run in any test run or dev run
   that needs them; the gate itself starts none. Heavy = GitLab CE (4 GB, 4096 pids), later Harbor and Plane: never in
   the gate or an ordinary test run (Harbor, 1152 MB, is heavy but fits a 2 GB run budget). They run from a **runbook that reserves them**: `requires.resources`
   (`memory_mb`, `pids`, `cpus`; `vibem runbook add … --reserve-memory 6144 --reserve-pids 4096`) is added to the
   run's requests on top of its own (capped) requests and recorded as `resources.services`, so placement takes only a
   node whose allocatable resources hold the run and its services (otherwise `no_placement` names what is short); an
   idle session keeps the services' share. Dispatch raises the run's Docker-in-run memory budget to the reserved memory
   and its per-container pids cap (default 1024) to the reserved pids (`docker_in_run.max_pids`; the node's
   `runtime.docker_in_run_max_mb` still caps the memory). In a run the node exports the budget as `VIBEM_DOCKER_MEM_MB` / `VIBEM_DOCKER_MAX_PIDS`;
   `it-services.mjs` refuses services that would not fit it (the proxy would refuse the memory, and a pids cap below
   the service's would be lowered silently and end in an unexplained exit 134) and, when a service or the suite fails,
   names a pids limit hit (the cgroup's `pids.events`, or exit 134 = SIGABRT) instead of leaving a bare exit code. The
   run itself reports its own pids limit hits as before (VM-758).
   `scripts/it-services.mjs up|run|down <svc…>` starts them (Gitea, Forgejo, `registry:2` with htpasswd, ntfy,
   Conduit, Mailpit, Vault dev, Portainer CE and sshd in runs; docker-in-docker and kind need a privileged container,
   so they run on a test machine (§17.43); GitLab CE needs `--heavy`; Plane is multi-container and not wired yet).
   **Harbor (VM-1177)** is wired as a heavy multi-container service: Harbor 2.11.2 from its goharbor images without the
   installer — Harbor's own `prepare` writes the configs and secrets into two named volumes, eight components (db,
   redis, registry, registryctl, core, portal, jobservice, proxy) mount their files from them with `volume-subpath`
   (no bind mounts, no privileges) on a network of their own; the proxy is the service's container. The caps add up to
   1152 MB (idle ~180 MB), so it fits a 2 GB Docker-in-run budget; it still needs `--heavy`. Provisioned: project
   `vibem`, robots `rw` (repository pull/push/delete/list, artifact read/list/delete, tag list) and `ro` (pull), both
   with project read; exports `VIBEM_IT_HARBOR_URL`, `_PROJECT`, `_USER`/`_PASSWORD`, `_SCOPED_USER`/`_SCOPED_PASSWORD`,
   `_ADMIN_PASSWORD` for `packages/master/test/harbor.contract.test.ts`. Ollama was dropped from the plan (owner
   2026-12-06).
3. **Live smoke tests** for cloud providers (GitHub/GHCR, GitLab.com, Codeberg (VM-829), Bitbucket, Docker Hub, Jira
   Cloud, Slack, Discord, Telegram) with owner-provided test accounts and tokens under fixed secret names (checklist
   VM-861: `docs/LIVE-SMOKE.md` lists per service the test account, minimal scopes, secret names and what runs). On
   demand or nightly; a missing token skips with one owner-check item. No live smoke check spends money (the paid
   Gemini and OpenRouter checks and their spend caps went with VM-1726).
   Never part of the gate; never spends the owner's main accounts (rule 5).
   The master runs them (principle 1, tokens never enter a run): fixed vault secrets `SMOKE_<PROVIDER>_…`
   (`LIVE_SMOKE_PROVIDERS`), one read-only call each that spends nothing (GitHub `/user`, a GHCR and a Docker Hub
   registry token, GitLab `/user`, Bitbucket `/user`, Jira `/myself`, Slack `auth.test`, Discord `/users/@me`, Telegram
   `getMe`). Missing secrets → the provider is
   skipped and one `owner_task` item (`live-smoke:tokens`) lists the `vibem secret set` commands; a smoke secret equal
   to a secret any integration, provider, account or setting uses is refused (the main-account guard); failures keep
   one `health` item. On demand: `vibem integration smoke`; nightly: a global schedule with action
   `integration_smoke`.
4. **Migration**: tests on a copy of the production DB shape, rerun no-op, dry-run diff, rollback scenario
   (VM-858/819).
5. **Credential isolation**: tests that no provider token appears in run env, files or mounts, API answers, events or
   logs (VM-817/821).
6. **UI**: e2e of the Integrations tabs with a fake provider at 1280 and 390 px, light and dark (VM-820).

### 17.45 Pipelines (task VM-986, owner 2026-12-06; planned, milestone M19)
A **pipeline** connects to a server or an integration and runs commands, triggered by what happens in VibeMachine (a
task verified, a milestone closed, a merge, a tag, a schedule, a webhook, a button). It replaces environments,
deployments and deploy targets (§17.12) and the automation `deploy`/`script` actions (§17.11): there is no prod/dev
split, only pipelines and their rules. The controller plans pipelines with the owner (VM-992). Owner principles:
**scripts first** (command steps are the default in templates, the editor and the planning skill; agent steps only
for checks a script cannot do, VM-993); **approval off by default**, a per-pipeline toggle (the global `deploy` gate
goes away); old commands are **removed, not aliased** (no environment, deployment or deploy automation is configured
in any project, checked 2026-12-06).

#### 17.45.1 Model
`pipeline {id, project_id (null = global, owner-only), name (slug, unique per project), description, enabled,
triggers[], rules, vars {k: v}, secrets [{env, secret}], steps[], rollback_steps[], approval (false), runs_may_run
(false), version}`. Definitions are versioned with history and revert like prompts (§17.18) and can be written as YAML
(`vibem pipeline add|set -f pipeline.yaml`, the controller's drafts):
```yaml
name: deploy-web
triggers: [{type: merge, repo: web}]                  # merge into the repo's merge_to
rules: {concurrency: replace, windows: [{days: mon-fri, from: "08:00", to: "20:00"}]}
approval: false                                       # on: the owner approves each run first
vars: {APP_URL: https://app.example.com}
secrets: [{env: DEPLOY_KEY, secret: WEB_DEPLOY_KEY}]
steps:
  - {name: build, target: {node: {repos: [web], docker_target: web}}, run: "scripts/build.sh", timeout_minutes: 20}
  - {name: deploy, target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: WEB_DEPLOY_KEY}}, run: "./update.sh"}
  - {name: check, target: {http: {method: GET, url: "https://app.example.com/health", expect_status: [200]}}, retries: 3}
rollback_steps:
  - {name: restore, target: {ssh: {host: 192.0.2.10, user: deploy, key_secret: WEB_DEPLOY_KEY}}, run: "./rollback.sh"}
```
**Step** `{name (unique in the pipeline), target, run (command) | request (HTTP) | instruction (agent), env {k: v},
timeout_minutes (15), retries (0) + retry_delay_seconds (30), on_failure stop | continue | rollback (stop),
resume_after_restart (false; VM-1025: a step safe to repeat, see §17.45.5)}`.
**Values reach steps as environment variables, never as text pasted into a command**: `vars`, the pipeline's
`secrets`, the trigger (`VIBEM_TRIGGER_TYPE`, `VIBEM_TRIGGER_REF`, `VIBEM_TRIGGER_SHA`, `VIBEM_TRIGGER_JSON` — event
text is agent-written, so it is never interpolated into shell text), the run (`VIBEM_PIPELINE`, `VIBEM_PIPELINE_RUN`)
and earlier steps' outputs: a step appends `key=value` lines to the file `$VIBEM_OUTPUT`, later steps get them as
`VIBEM_STEP_<STEP>_<KEY>` (at most 64 keys, 4 KiB each). HTTP steps may use `{{vars.x}}`, `{{trigger.ref}}`,
`{{steps.build.outputs.image}}` in the URL (URL-encoded), headers and a JSON body (JSON-escaped). Validation at save
(VM-987) rejects unknown targets and integrations, unknown or unusable secrets (by name; never values), secret-looking
literals in `vars`, `env`, URLs and headers (as integration settings, §17.44.4), invalid triggers and rules, duplicate
step names and placeholders that name no earlier step.

#### 17.45.2 Targets
A target says where a step runs; targets reuse integrations (§17.44, kind `deploy`, facet `DeployTarget`) where one
exists, else take inline settings with secret references. One interface (`PipelineTarget {validate, dryRun, run,
cancel}`, VM-848) serves the executor; every target has a fake for unit tests. *The executor's side (VM-988,
`pipelines/targets.ts`): `run(ctx)` gets the step, its env (values), earlier outputs, `secret(name)` and an
AbortSignal (timeout, cancel, shutdown: cancel is the signal, not a method) and answers `{exit_code, output}` (the
`$VIBEM_OUTPUT` text); `cleanup(runId)` removes what a run's steps shared. VM-848 adds `validate`/`dryRun`.*
- **`node`** (VM-848): a container on a node with a fresh checkout of the project's repos (all, or `repos`) at the
  trigger's commits (`ref`: the trigger's ref and sha, or `branch`/`tag`/`commit`), like the removed deployment job
  (`script.run`, the run image, `memory_mb` 1024, 1 CPU, a read-only git credential per pipeline run, revoked
  after; nothing is pushed). Steps of one pipeline run that use the same node share the checkout (build, then deploy)
  and it is removed when the run ends. `node` picks a node by name, else the first ready one that has what the step
  needs. `docker_target` names a **node deploy target** the owner declared in the node's `deploy-targets.json`
  (§17.12, unchanged and still owner-only on the node): the container gets that target's filtered Docker socket, its
  env and the registry access (§17.12). An instance never deploys itself through its own node (the
  node refuses such a target at load): VibeMachine is updated by the owner on its host
  (§17.45.9, VM-1582) or `vibem self-update` (a native install).
- **`ssh`** (VM-848): `{host, port (22), user, key_secret | password_secret, host_key (SHA256 fingerprint) | null,
  host_public_key (\`<type> <base64>\`) | null, via_node?}`. Connections start from the master (`via_node`: from a
  container on that node, for hosts only it reaches; project pipelines, VM-1151). The host key is **pinned**: the first connection (or the dry-run) records its
  fingerprint and the key itself on the pipeline (an owner-visible change in its history); a different key later
  fails the step with "host key of <host> changed (pinned SHA256:…, …)" before any login. The command runs with `sh -c`; variables go in an `export` preamble with shell-quoted values,
  inside the encrypted channel, never logged.
- **`docker`** (VM-849): a remote Docker engine over TLS (client cert and key from secrets) or SSH (as `ssh`): compose
  up of a file from the checkout, or run an image; the image tags it replaced are recorded so `rollback` redeploys the
  previous tag.
- **`portainer`** (VM-850): a Portainer integration (API token), environment (endpoint) and stack: deploy the stack
  (file from the checkout or a git reference) and roll back to the previous stack version.
- **`kubernetes`** (VM-851): a Kubernetes integration (kubeconfig or service-account token from secrets), namespace:
  apply manifests from the checkout or a Helm chart (`release`, `values`), wait for the rollout (`rollout status`,
  timeout = the step's), roll back with `helm rollback` / `kubectl rollout undo`.
- **`http`** (VM-848): `{method, url, headers (values may be `{secret: NAME}`), body, expect_status ([200]),
  timeout_seconds (30), via_node?}`, sent by the master (`via_node`: from a container on that node, VM-1151);
  redirects are not followed; the status and the first 4 KiB of the (redacted) answer go into the step log.
- **`agent`** (VM-993, the exception): `{mode research|test|chat, instruction, inputs (names of vars/outputs),
  timeout_minutes, token_cap, account?}` starts a run of the project with the instruction and the inputs; the step
  passes when the run ends with a pass verdict, else fails; the run's summary goes into the step log. The editor shows
  the expected token cost; a step whose cap or account headroom is not enough is skipped with a note.
  *Implemented (VM-1190, §17.45.10):* modes `research` (a dev run with the research rules, VM-1905) and `test` in
  project pipelines; `chat`, `account` and global
  pipelines are refused at save; the token cap and headroom skip are VM-1191 (§17.45.10).
- **`git`** (VM-1359, `targets/git.ts`): `{action merge|tag|check_ci|read_file|check_tag|set_version|run_ci|wait_ci,
  repo?, integration?, from, into, message?, fast_forward?, expect?, name, ref, check?, search?, on_not_green?, path,
  field?, version, bump?, files, workflow, inputs?, run_id?, sha?}` (`run_ci`, VM-1563; `wait_ci`, VM-1846), run by the master through the project's repo host: the integration `integration` names (a name or a
  role), default its `repo_host` role, which must be usable by the project (enabled, allowed for it, named by one of
  its roles or its git provider; the same check as integration ops); `repo` a project repo hosted there (default its
  only code repo there, else its workspace repo). The integration's credential never reaches the step's env or log
  (errors are scrubbed of it); nothing is force-pushed, and the host's branch protection and rulesets apply to the
  integration's account (a GitHub App allowed to bypass `main`'s protection merges there; one that is not fails with
  the host's message). `merge`: a **merge commit** of `from` into `into` also where a fast-forward would do (GitHub
  merges API, Gitea pull request `Do: merge`, built-in `commit-tree`, Bitbucket strategy `merge_commit`; GitLab
  follows the project's merge method: the default merge commit, a fast-forward under "fast-forward only"), title
  `message` (default `Merge <from> into <into>`), the project's `git.identity` where the host writes the commit
  itself; `from` already in `into` succeeds without a commit (`merged=false`); a conflict changes nothing and fails
  the step naming the paths `from` changes; outputs `sha`, `merged`. With `fast_forward: true` (VM-1388) the host
  fast-forwards `into` where it can (else the same merge commit); with `expect` (a commit, usually
  `{{steps.<check_ci step>.outputs.sha}}`; a full sha or a prefix of at least 7) exactly that commit of `from` is
  merged: when `from` moved on since (VM-1405), hosts that merge a given commit (`capabilities.mergeCommit`: GitHub —
  the merges API and the ref move take the sha —, GitLab and Bitbucket — through a temporary branch
  `vibem-merge-<sha12>` at the commit, merged by a merge/pull request and removed again (VM-1438) —, built-in) merge it
  if it is one of `from`'s last 100 commits, else the step fails and merges nothing; hosts that merge only branch heads
  (Gitea) fail the step and merge nothing, never the untested head. `tag`: `name` at the commit `ref` (a branch, tag
  or commit) names, annotated with `message`; an existing tag fails the step and is never moved; outputs `tag`, `sha`.
  `check_ci`: every check of the commit `ref` names (GitHub check runs and commit statuses, Gitea commit statuses,
  GitLab commit statuses with its CI jobs — a job allowed to fail counts as green —, Bitbucket build statuses; the
  built-in host has none) is green, else the step fails naming the failing and still running ones (retries with a
  delay wait for running ones); none reported counts as green; outputs `sha`. With `check` (VM-1388) only the checks
  of that name count, and a commit without one fails the step (`no check named …`); GitHub reports a skipped check
  run as green, which is why the nightly gate job is never skipped (§17.45.9). Every run of the named check is read
  (VM-1563; GitHub `filter=all`) and the newest **completed** one decides: a green run counts while a newer run of
  the same check on the commit is still going (a second Nightly started by hand), a red one after a green one is red,
  only running ones are `still running`.
  With `search: N` (1–100, needs `check`; VM-1405) the step looks at the last N commits of the branch `ref`, newest
  first (GitHub's, Gitea's, GitLab's and Bitbucket's commit lists, built-in first parents), and takes the newest whose `check` is green, logging each one
  it passes over (red, running or missing); none green fails the step (`no green <check> on the last N commits (newest
  <sha>; head <sha>: <its verdict> <link to its newest run>): nothing to promote`). `on_not_green: end_run` (VM-1563;
  default `fail`): a commit that is not green (with `search`: none green) ends the run instead — the step succeeds
  without outputs, the later main steps are `skipped` with the reason as their error and the run **succeeds** (no
  failed-pipeline item; nightly-promote on a night without a green gate); outputs `sha` (the green commit), `head` and `behind` (how many commits newer the head is). `read_file` (VM-1361): the file
  `path` (repo-relative) on the branch `ref`; with `field` (a dotted key, `version`, `engines.node`) the value of that
  key of the JSON file, which must be a string, number or boolean, else the whole file, which must be one line (at
  most 1000 characters); outputs `value` and `blob`; a missing file, invalid JSON or a missing field fails the step.
  `check_tag` (VM-1361): fails when the tag `name` exists already (naming its commit), so a release refuses a
  version tagged before it tags anything; outputs `tag`. `set_version {ref, version, bump?, files, message?}`
  (VM-1479): the branch's version is the first file's (a package.json) `version`; every file gets the new one in one
  commit through the repo host (`commitFiles`, never forced; a JSON file its first `"version"`, another file its first
  `VERSION = '…'`, each must hold the current version there, else nothing is written); `bump: patch` = the next patch
  of `version` (a pre-release: its X.Y.Z), nothing written when the branch is there or beyond already; without `bump`
  exactly `version`, refused unless higher than the branch's; outputs `version`, `previous`, `sha`, `changed`.
  `run_ci {workflow, ref, inputs?}` (VM-1563): starts the CI workflow `workflow` (a file name such as `nightly.yml`
  with a manual trigger — GitHub `workflow_dispatch`, the integration needs Actions: Read and write) on the branch
  `ref` with `inputs` (≤ 20 strings); outputs `run_id` (empty when the host does not name the run yet) and `url`;
  hosts without CI dispatch fail the step. `wait_ci {workflow, ref, run_id?, sha?}` (VM-1846): waits until a CI
  workflow run completes — the run `run_id` (digits or a placeholder, usually `{{steps.<run_ci step>.outputs.run_id}}`;
  an unknown run fails the step, one that fills empty too), else the newest run of `workflow` on the branch `ref` (of
  the commit `sha` when given; while none is listed it keeps waiting: the push run of a merge appears seconds later).
  It reads the run every 30 s until the step's `timeout_minutes` ends it (set it: the default 15 is short for a
  Nightly), logs each state change with the run's URL and asks again after a host outage (`unavailable`, at most 10 in
  a row; other errors fail the step); a conclusion other than `success` fails the step with `<workflow> run <id> ended
  <conclusion> (failed: <jobs>): <url>`. Outputs `run_id`, `conclusion`, `url`, `sha` and `tags`: the tags at the
  run's commit, space-separated (`GitProvider.tagsAt`; GitHub: the tag refs, annotated ones dereferenced; empty on
  hosts without it), e.g. the `X.Y.Z-nightly.YYYYMMDD` the Images run of a main push wrote. A safe wait: mark it
  `resume_after_restart`. The
  reference uses (docs/RELEASING.md, VM-1388, VM-1479, VM-1846):
  `docs/pipelines/nightly-promote.yaml` (develop head's `Nightly gate` check green → merge exactly that commit into
  main, fast-forward where possible; schedule, no approval) and `docs/pipelines/release.yaml` (version from
  package.json on main → tag free → CI of main green → tag that checked commit → develop to the next patch; manual,
  approval on) and `docs/pipelines/set-version.yaml` (`VERSION` on develop, a minor or major bump; manual, approval
  on) and `docs/pipelines/release-nightly.yaml` (a forced Nightly on develop → wait for it → the nightly-promote steps
  → wait for the Images run of main's new head; it ends with the pre-release tag in that step's `tags` or fails at
  the step whose CI run is not green, with its URL; manual, no approval, no deploy step). The fields take placeholders
  (`{{vars.X}}`, `{{steps.s.outputs.k}}`), checked at save and filled at run time (a filled value that is no valid
  ref fails the step): `from`, `into`, `name`, `ref`, `message`, `expect`, `version`, `run_id`, `sha`, `check` and
  every value of `inputs` (free text, may fill empty; the dry-run lists the inputs as written) (VM-2318). Project pipelines only; no `run`. Dry-run: resolves the integration and repo and says what
  would be merged or tagged (branch heads, an existing tag is an error), the CI state now, the value `read_file`
  reads now and whether the tag `check_tag` names is free. GitHub reads files through the contents API since
  VM-1361 (also config as code there); the built-in host reads branches only. Providers:
  `createTag`, `tagSha`, `commitChecks` and `MergeBranchInput.noFastForward` (GitHub, Gitea/Forgejo, built-in; GitLab
  and Bitbucket since VM-1367, where the tagger of an annotated tag is the token's account).

*Implemented (VM-848):* `packages/master/src/pipelines/targets/{node,ssh,http}.ts`; a target may add `validate`
(problems at save, answered in the same 400) and `dryRun` (its checks in the plan). Command steps run in a small
wrapper that gives the command `$VIBEM_OUTPUT` and prints the file between a random marker line and an end marker, so
the outputs come back over any transport that returns output; text after the end marker is log (VM-2370). The run
image entrypoint's own `vibem: pids:` / `vibem: oom-kill:` lines are never part of a node step's outputs, wherever the
node's merge of stdout and stderr puts them; the log shows them only for an OOM kill or a refused process. **node**: the node's `script.run` (`AutomationScripts.dispatch`); the
step's env reaches the container as session env (fetched by the node like a run's secrets, never in a message or the
container config) and it is **isolated**: no other project vault secret. The command travels the same way
(`VIBEM_STEP_COMMAND`, unset before it runs). The first node step of a run records the commits it checked out and
later node steps check out the same ones. *VM-1152 (node protocol 42):* the steps of a run without their own `ref`
that check out the same repos on the same node share **one checkout** (`script.run.workspace_key` =
`pipe-<run id>-<digest of the repo set>`): the first one checks out, later ones run in the same directory (files a
step leaves, e.g. a build's output, are there for the next; a later step's own checkout is ignored there). The run's
end (`cleanup`) sends `script.release` to every node it used; a node removes a shared workspace nobody released after
6 h without a script, and at its restart. A cancel (or master shutdown) sends `script.stop`: the node stops the
step's container (grace, then kill) and its result says `stopped`. The step's timeout runs on the master too, from
before the checkout, so it usually ends the step first with the same `script.stop`; on a timeout or cancel the master
waits up to 15 s for that result, logs its output and keeps the rollback point in it before the step ends and a
rollback starts (VM-2259). A master shutdown stops the pipeline jobs before it closes the node connections; when a
connection ends without a stop (a drop, a master crash), the node stops the scripts it got over it itself, as nobody
can receive their result, and a later script of the project waits until they have ended (VM-2258). Older nodes: a fresh checkout per step, and the
container ends at the step's timeout. The node enforces the step's timeout (at most 2 h). A global pipeline has no
node steps (no repos). Without `ref` a tag trigger checks out the tag, a merge with a known repo its commit there,
else the trigger's branch, else the merge branch heads. **ssh**: OpenSSH from the master. The pin is the step's
`host_key`, else what the pipeline pinned for that host and port since, else what an earlier step of the run pinned.
*VM-1203 (OpenSSH >= 9.8 `PerSourcePenalties` counts every connection without a login, e.g. a key scan, against the
master's address, and `MaxStartups` drops parallel ones):* a pin recorded with its key (`host_public_key`) opens **no
extra connection**: `ssh` trusts only that key (`StrictHostKeyChecking=yes`, a known_hosts file of one line) in the
connection that logs in, and a changed key fails there ("… changed (pinned …): Host key verification failed; not
logged in"). Without the key (unpinned, or a fingerprint the owner set) `ssh-keyscan` runs **once per host** per run
or dry-run, one key type per connection (ed25519, then ecdsa, then rsa, the pinned key's type first) until a key fits,
never two scans of a host at once (VM-1204: a key type that gave no answer may be a connection sshd dropped, so a
mismatch with the pinned key's type silent, or any type silent for a fingerprint-only pin, is "could not check the
host key", a warning in the dry-run and a failed step without connecting, not "changed"); the run's later steps and the dry-run's other steps reuse the answer, and the key
is recorded beside the fingerprint (`targets/host-keys.ts`). A first-use pin prefers ed25519, then ecdsa, then rsa,
and is written into every ssh step of the pipeline to that host and port as a new version (event `pipeline.updated`,
actor `pipeline:<id>`); steps pinning that fingerprint get the missing key the same way. The dry-run's key check pins
an unpinned key the same way and checks a pinned one with one scan of its type. A connection sshd closes before any
login (`kex_exchange_identification`, `Connection closed by … port …`) — key scan or login — is retried after 16 s
and 32 s (the default penalty is 15 s), logged with the likely cause (PerSourcePenalties or MaxStartups); nothing ran
on the host then. `ssh` then trusts only that key. Keys (PKCS#8 Ed25519 converted to OpenSSH's format) and passwords (an askpass helper reading a
file) sit in a private temp dir for the attempt. The remote runs `sh -c 'eval "$(cat)"'` and the script (export
preamble, wrapper, `sh -c '<command>'` with stdin at its end) comes on stdin. `integration` is refused at save.
*`via_node` (VM-1151, `targets/via-node.ts`):* ssh and http steps with `via_node` connect from a run-image container
on that node (`script.run` without a checkout: `repos: []`, a scratch workspace of its own, 256 MB, no shared
workspace), so only project pipelines take it (a global pipeline is refused at save, like a master without a node
transport). ssh: the key scans run there too (one `ssh-keyscan` of one key type per container) through the same pin
logic (`HostKeys` with a per-step key scan from the node; pins on the pipeline, first-use pinning, "changed" and
"could not check" as above), then the login trusts only the pinned key; sshd closing before login is retried after
16 s and 32 s in the container. The key or password, the known_hosts line and the remote script (with the step's env
in its export preamble, so the step's env is not in the container's env) come as session env, go to a private dir
and are unset before `ssh` starts; the remote outputs come back after the remote marker into the container's
`$VIBEM_OUTPUT`. The dry-run starts no container: it names the node and the pin. http: the master fills the request
(placeholders, secret headers) and the container sends it with Node's `fetch` (request JSON as session env), with the
same rules (no redirects, 4 KiB of the answer, `status=<code>`, expected statuses); a failed request exits 2 with
why. A via-node step's log comes when its container ends. **docker** (VM-849, `targets/docker.ts`): runs like a node step (a container on a
node with a fresh checkout, so a compose file of the repo is at hand) with the project's tools mounted
(`script.run.tools`, node protocol 40: the docker CLI and compose from the `docker-client` tool) and `DOCKER_HOST` at
the remote engine; the node's own Docker is never reachable. `tcp://` needs TLS (`ca_secret`, `cert_secret`,
`key_secret` as files in a private dir, `DOCKER_TLS_VERIFY=1`; plain tcp is refused); `ssh://user@host[:port]` takes
`key_secret` and the host key pinned exactly like the ssh target (same pins and scans, shared with ssh steps to that
host and port; a pin with its key needs no scan), enforced by an `ssh` wrapper first on PATH (`StrictHostKeyChecking=yes`, one known_hosts line). The private
dir is the first of HOME, the workspace and TMPDIR where a file may execute (/tmp is often noexec). The wrapper lists
the engine's running containers before and after the command: changed or removed ones are output as
`replaced_images` and `previous_image_<name>`, and the target keeps the first image each container had in the run,
so every later docker step of the run, rollback steps after a failed deploy included (whose outputs the executor
drops), gets `VIBEM_PREVIOUS_IMAGE_<NAME>` and `VIBEM_REPLACED_IMAGES` to redeploy it. *Docker-host integrations
(VM-1157):* `integration` names a `docker` integration (kind `deploy`) instead of `url` and secrets (both together are
refused at save): the engine is its `settings.docker_host` (`tcp://host:2376` or `ssh://user@host[:port]`; an
integration's `url` is http(s) only), the SSH key or the TLS client key its `auth.secret`, the TLS CA and client
certificate `auth.extra.ca` and `auth.extra.cert`. It must exist, be enabled and allowed for the project. The rest is
the same transport; host key pins of an ssh:// engine stay on the step (the first use writes them there, as for an
inline url). **portainer** (VM-850, `targets/portainer.ts`): runs like a node step (fresh checkout; `file`,
default `docker-compose.yml`) and calls Portainer's API there with `curl` and `jq` (run image), the integration's
`url` and API token (`auth.secret`, sent as `X-API-Key` from a header file of a private dir, never argv). The
integration must exist, be enabled, allowed for the project and of provider `portainer` with a url and a token.
`endpoint` is the environment's id or name. A stack of that name on the environment is updated with the file
(`prune`, its env kept, `pullImage: false`), else created (standalone compose). The target keeps the version the
first step of the run replaced (the previous stack file, or "created"); a portainer step that runs as a rollback step
for the same integration, environment and stack puts it back (redeploys the previous file, or removes the stack the
run created); without a recorded version a rollback step deploys its file. Outputs `stack_id`, `endpoint_id`. A stack
from a git reference (Portainer's git stacks) is not supported yet. **kubernetes** (VM-851,
`targets/kubernetes.ts`): runs like a node step with the project's tools (`kubectl`, `helm` for charts; protocol 40).
The integration (provider `kubernetes`, enabled, allowed for the project) has a kubeconfig as `auth.secret`, or a
bearer (service-account) token for the API server at `url` with the cluster's CA certificate as `auth.extra.ca`; the
step writes a kubeconfig into a private dir. `manifests` (files or directories of the checkout): `kubectl apply`, then
`kubectl rollout status` of each Deployment, StatefulSet and DaemonSet in them; `helm`: `helm upgrade --install
--wait` (`values` a file of the checkout). The wait's timeout is the step's timeout less 20 s (at least 30 s), one
deadline for all rollout waits of the step together (VM-1286). Before
changing anything the step records each workload's current revision and the release's last deployed revision, or
"created" (only on a real NotFound: `kubectl get --ignore-not-found` empty, helm `release: not found`; on another
error a workload's revision comes from its history, else the step fails before it changes anything, VM-1287); the target keeps the first record per object for the run, and a kubernetes step that runs as a rollback
step in the same namespace puts them back (`kubectl rollout undo --to-revision`, `helm rollback --wait`, deletes or
uninstalls what the run created; manifests steps restore workloads, helm steps their release). Other objects keep
what the deploy applied. Outputs: `applied` (the manifests' objects) or `revision`. *Timeouts (VM-1286):* the
kubernetes, portainer and docker targets record their rollback point on the step's log stream before they change
anything (a `<VIBEM_RECORD marker> key=value` line the target keeps out of the log), so it reaches the master also when
the node kills the step at its timeout; portainer's API calls end within the step (`curl --max-time`: the step's
timeout less 20 s). A docker step killed before its epilogue compared the containers keeps the image every container
had before it (all of them count as replaced for `VIBEM_PREVIOUS_IMAGE_*`/`VIBEM_REPLACED_IMAGES`). **http**: `fetch` with `redirect: manual`, the query left out of the log line, a
header value with a line break fails the step, a body object is sent as JSON (`content-type` default
`application/json`), outputs `status=<code>`.

#### 17.45.3 Triggers
Each trigger fires **once per event** (dedupe key: pipeline, trigger index, event seq or delivery id), from the event
log like automations (§17.11; the consumer starts at the newest event, never replays history):
- `manual` — the UI's Run, `vibem pipeline run <name> [--from-step N] [--var k=v]`, the controller; runs only when
  `runs_may_run` is on (`vibem pipeline run <name> --wait`).
- `task {to: verified|done, labels?, type?, milestone?}` — a task reaches the status (`task.updated` with `data.to`,
  `task.done`).
- `milestone_done {milestone?}` — `milestone.done`.
- `merge {repo?, branch?}` — once per pipeline at `run.integrated` for real moves during review or run end
  (VM-1998). In trigger order, the first matching moved repo satisfying the conditions supplies the new head
  (`VIBEM_TRIGGER_SHA`). Standalone terminal merges use `run.merged`. External pushes use `repo.pushed` on
  `merge_to` unless `branch` overrides it. Pushes from VibeMachine's own merges are excluded.
- `tag {repo?, pattern (glob)}` — a tag was pushed (`repo.tagged`, new with VM-989: the built-in server's hook and the
  provider webhooks report tag refs).
- `schedule {cron}` — the §17.38 cron syntax and timezone, evaluated by the schedules tick (missed fires collapse into
  one); the pipeline owns its cron (no separate schedule row).
- `webhook` — `POST /api/v1/pipelines/:id/hooks` with an HMAC-SHA256 signature of the body (header
  `X-VibeMachine-Signature`, key from the vault, `webhook_secret`); the JSON body is `VIBEM_TRIGGER_JSON` (at most
  64 KiB); a bad signature answers 401 and starts nothing.
- `ci {workflow, branch?, conclusion?}` (VM-1845) — a CI workflow run of the project's repos completed
  (`git.workflow_run`, VM-1421: the host's `workflow_run` webhook, or the Actions API polled every 2.5 min for projects
  whose enabled pipelines have a `ci` trigger, runs since the pipeline's last change and at most 6 h back). Only runs
  trusted under §6.5 qualify, even with an explicit branch filter. Both pipelines and chat follow-ups ignore older
  events without a trust verdict (VM-2016). `workflow`
  is its name (`Nightly`) or file (`nightly.yml`); `branch` and `conclusion` (`success`, `failure`, `cancelled`,
  `timed_out`, …) default to any. `VIBEM_TRIGGER_REF`/`_SHA` are the run's branch and commit; its conclusion and URL
  are in the trigger data. Project pipelines only (a global one has no repos to watch).
Events caused by a pipeline (actor `pipeline:<id>`) never trigger pipelines.

*Implemented (VM-989):* `packages/master/src/pipelines/triggers.ts` and `rules.ts`. A pipeline fires once per event
(not per matching trigger: two triggers matching one event start one run), recorded in `pipeline_fires` with the
outcome (`run`, `conditions`, `throttled`); the loop guard counts fires that started a run. A `run.merged` event
counts only for a real merge (`result.status` merged or fast-forward, not the branch cleanup). A schedule's first
due slot is the first one after the pipeline's last change. Webhook deliveries without `X-VibeMachine-Delivery` are
not deduped. Git webhook redeliveries (VM-1273): the receiver remembers each authentic delivery id
(`X-Gitea-Delivery`, `X-GitHub-Delivery`, `X-Gitlab-Event-UUID`, Bitbucket `X-Request-UUID`) for 24 h per project and
answers a repeat `202 {accepted: false, reason: duplicate}` without publishing anything; `repo.tagged`/`repo.pushed`
carry the id in `data.delivery`, and such events fire on the key `delivery:<type>:<ref>:<id>` instead of the seq, so
a redelivery after a master restart starts nothing either. `repo.tagged` comes from provider push webhooks (GitLab now also subscribes `tag_push_events`), from
the built-in server and from the generic-remote poller (VM-1128): every built-in repo has a `post-receive` hook that
appends a push's ref updates to a per-request file the HTTP handler names (`VIBEM_PUSH_LOG`); after the push the
master publishes `repo.pushed` for branch changes (run branches and its own merge/file commits left out) and
`repo.tagged` for new or moved tags. The poller also lists tags (`git ls-remote --tags`, an annotated tag's peeled
commit; the first poll only records) and publishes `repo.tagged` for new or moved ones. Deleted tags are not
reported. Windows reuse the work-window
matcher; waiting runs are moved on by the same 30 s tick. The approval card is an owner-only `approval` item (gate
`pipeline`) linked to its run by `dedup_key` `pipeline-run:<run id>`.

#### 17.45.4 Rules
- **Conditions** `if {path: value | [values]}` on the trigger's event data, the automations syntax (§17.11).
- **Concurrency** per pipeline: `queue` (default: one run at a time, the next waits), `replace` (a new trigger
  cancels the waiting and the running run, then starts) or `skip` (a trigger while one runs is skipped and recorded).
  With `replace`, a run that does not start replaces no running run (VM-2263): a new run at once cancels only older
  runs that have not started, and the running one when it starts itself (approved, inside the windows). While it waits
  for approval it cancels only older runs that wait for approval too.
- **Windows** `[{days (mon-fri, sat,sun, …), from, to}]` in the owner's timezone (`schedule.timezone`); a trigger
  outside them waits for the next window (`window_policy: wait`, default) or is skipped (`skip`). A run starts only
  inside the windows (VM-2263): one that was queued or approved, and whose turn comes after the window closed, waits for
  the next one (`skip`: a queued run is skipped; with `approval` on it waits). Runs that already run go on after the
  window closes, also one that continues after a master restart.
- **Approval** (`approval`, default false): when on, a run first opens one approval inbox card with the planned steps
  (targets, commands or requests, the resolved commits and trigger); only the owner answers; approved → it runs,
  anything else → `rejected`, also a card closed without an answer (Resolve, Dismiss, bulk; VM-2017). Turning approval off on a pipeline that has it on is owner-only.
- **Loop guard** `max_per_hour` (default 10): more triggers in a rolling hour are skipped and reported once.

#### 17.45.5 Runs
`pipeline_run {id, pipeline_id, pipeline_version, trigger {type, event_seq?, data}, vars, status queued |
waiting_window | waiting_approval | running | succeeded | failed | cancelled | rejected | skipped, steps [{name,
status pending|running|succeeded|failed|skipped|cancelled, attempts, exit_code, started_at, ended_at, outputs}],
rerun_of, from_step, error}`. Each run is a job (`pipeline_run`, §17.20) in a queue of its own, so it does not wait
behind other master jobs; at most `pipelines.max_parallel` (2) run at once on the master.
- Steps run in order. A failed step is retried `retries` times; then `on_failure` decides: `stop` (the run fails),
  `continue` (the next step runs; the run still ends failed) or `rollback` (the `rollback_steps` run with
  `VIBEM_FAILED_STEP`, then the run fails). A step's timeout stops it (container stop, SSH channel close, HTTP abort).
- **Logs**: per step, output tail 256 KiB (job log), secret values and everything the redactor knows replaced before
  anything is stored or streamed; logs never hold credentials.
- **Cancel** stops the current step and runs nothing else (no rollback). **Rerun from a step** starts a new run of the
  same pipeline version with the same trigger, commits and vars, copying earlier steps' outputs.
- **Dry-run** (`vibem pipeline test <name> [--event <seq>|--var k=v]`, the editor's Test): resolves the trigger
  (a sample or a given event), conditions, windows, approval, targets (integration exists and is healthy, a node with
  the deploy target is ready, an SSH host's key compared to the pin by a key-exchange-only connection), secrets (by
  name) and placeholders and shows the plan. Since VM-2192 it also logs in to each target from the master with the
  step's credentials and does nothing else there, each a `login` check: ssh runs `true`; docker asks the engine's
  version (ssh://: `docker version` over the step's ssh login; tcp://: `GET /version` with the client certificate);
  kubernetes sends a SelfSubjectAccessReview (`kubectl auth can-i`) of what the step needs in its namespace (create
  Deployments for manifests — a denial is a `warn`, the manifests may hold none —, create Secrets for Helm — an
  `error`); portainer lists its environments with the token and needs the step's `endpoint` among them. A refused
  login is an `error` naming the fix; a target the master cannot reach, a credential that is an external ref and a
  kubeconfig whose credential is a file or a plugin are a `warn` (not checked: the step itself runs elsewhere). The
  step's command never runs and no deploy changes anything.
- **Results**: events `pipeline.started|succeeded|failed|cancelled` (notifications route them); a failed run keeps one
  open, non-blocking inbox item per pipeline (updated by later failures, resolved by the next success).
- **Deleting a pipeline** (VM-2100): its triggers stop and its waiting or running runs are cancelled; its runs and
  their step logs stay (the deploy record) and are read by id (`GET /pipeline-runs/:id`). They show the pipeline as
  deleted and cannot be rerun. A new pipeline of the same name lists only its own runs. Runs go with their project.

- **Resume after a restart** (VM-1025): a run that a master shutdown or crash interrupts in a step marked
  `resume_after_restart` (a wait or a check, safe to repeat), with every earlier main step succeeded or skipped and no
  rollback started, goes back to `queued` at that step (event `pipeline.resumed`) and continues on the restarted
  master with the earlier results and outputs; any other step still fails the run. Before it fails, a lost run is
  offered to its step targets' `reconcile` (VM-1395): a target that knows from outside the database where the run
  really is (a self-update rollback restored the run's own backup, rewinding its record) names a
  `resume_after_restart` step to continue at and the outputs of the earlier steps, which are then marked `succeeded`
  with a note saying where their result came from.
- **Nodes after a restart** (VM-2261): runs start before the nodes have reconnected. In the first 60 s after the
  master's start, a step that finds no node for its script waits while a node that could take it (the named one, or any;
  not cordoned or draining) has not connected again. The step's timeout starts after this wait. Later, or when every
  such node is back, it fails at once.

*Implemented (VM-988):* `packages/master/src/pipelines/executor.ts`. The pipelines' job queue is a second
`JobService` that takes only `pipeline_run` jobs (`kinds.only`; the main queue leaves them out and hands their cancel
and retry to it); `pipelines.max_parallel` is read on every tick. A pipeline holds one job at a time: the next queued
run gets its job when the running one ends. A `pipeline_run` job has one attempt: a run that a master shutdown or
restart interrupts **fails** ("rerun it from the step") and is never repeated on its own, since a deploy step must not
run twice unasked. A step without a target runner (until VM-848 and later add them) fails with "no <kind> target on
this master yet". Logs are redacted line by line (a value split across output chunks is still caught; multi-line
secrets also line by line) and stored per step at most once a second. Step outputs are stored redacted; later steps
of the same run get them as written, and a rerun copies the stored ones. A failed rollback step stops the rollback
unless it says `continue`. The owner's own manual start of a pipeline with `approval` on is its approval (no card);
others' starts and every trigger wait for the card (VM-989). Also `pipeline.skipped` (a run the `skip` rule refused) and the wait kind
`pipeline_run` (`vibem pipeline wait`, `run --wait`, `POST /wait`).

#### 17.45.6 Security
- **Keys only from secrets**: SSH keys and passwords, TLS client keys, kubeconfigs, Portainer and HTTP tokens are vault
  references (scoped to the project or global; owner-only global ones); a definition never holds a value. A pipeline
  of a project uses its project's secrets and those allowed for it.
- **Host keys pinned** (ssh, docker over SSH), never "accept any".
- **No provider tokens for agents**: pipeline steps never get provider credentials (Claude/Codex accounts, the git
  provider's admin or push tokens; the node-target checkout uses a read-only per-run credential). An agent step's run
  gets the normal run credentials of its mode and none of the pipeline's secrets.
- **Who**: the owner manages every pipeline. A project controller creates, edits, dry-runs and runs its project's
  pipelines when its permissions allow it (`pipelines.edit`, `pipelines.run`, §12 permission matrix, VM-803); it
  cannot turn approval off or `runs_may_run` on. Runs start only `manual` runs of pipelines with `runs_may_run`.
  Global pipelines are owner-only.
- Node deploy targets stay the boundary for host Docker (owner's file on the node, §17.12).

#### 17.45.7 Interfaces
API `/pipelines` (`GET|POST`, `GET|PATCH|DELETE /pipelines/:id`, `/history`, `/revert`, `POST /pipelines/:id/run`,
`/test`, `/hooks`; `GET /pipelines/:id/runs`, `GET /pipeline-runs/:id` with step logs, `POST /pipeline-runs/:id/cancel`,
`/rerun {from_step}`), the generated MCP tools, CLI `vibem pipeline ls|add|set|show|rm|run|test|runs|logs|cancel|rerun`
(VM-987, VM-988), UI: a Pipelines page per project and a global one (list, editor with steps, targets, secrets,
triggers and rules, a YAML view, runs with step logs, Rerun from here, Cancel; VM-990), the controller skill
`vibem:pipeline-planning` (VM-992).
*Implemented (VM-992):* `pipeline-planning` in `packages/master/src/skills/builtin.ts`, a default of
`skills.controller` and of the global controller. There is no dry-run of an unsaved definition: the skill adds the
draft with `enabled: false` (no trigger fires, no manual run) and enables it after the owner's OK. Both controller
harnesses say that deploys and commands on servers are pipelines. *VM-997:* the skill asks choices in a `questions`
window and credentials only through the `secret` window (pasted, picked or a generated SSH key pair whose public key
the owner installs); the YAML names the secret, never a value (scenario `scenarios-pipeline-planning.e2e.test.ts`).
*Implemented (VM-990):* `packages/web/src/pages/pipelines/`. The project tab sits behind More with the other setup
tabs (`/projects/<slug>/pipelines[/<name>[/runs[/<run>]]]`, `_new` for a new one); `/pipelines` (main navigation)
lists every pipeline and edits the global ones. The editor sends every definition field on save (so removing
something removes it); its YAML view (the `yaml` package, loaded on demand) parses into the same draft, a key left out
takes its default. Test and Run use the saved version (disabled while there are unsaved edits). Secrets are picked by
name from the vault (never a value); node and docker-target pickers come from the nodes, portainer/kubernetes from
the integrations. Active runs refresh every 2 s (no per-step event); Rerun from here shows on the main steps of an
ended run whose earlier steps succeeded or were skipped, as the master allows.
*VM-1192:* new steps are command steps (node; ssh in global pipelines); the target picker lists the agent check apart
("Only when a script cannot check it", project pipelines only) and its form opens with a hint, modes test/research,
the instruction, inputs (typed, or picked from the vars and `<step>.` of the steps before it) and a token cap
(200,000 by default). Its note shows the expected cost: the cap and what a typical run of the mode used in the project
over 30 days (`GET /runs/stats?group_by=mode`: input + output + cache writes per ended run), with a warning when that
is above the cap. The `account` field is not offered (refused at save, §17.45.10).

#### 17.45.9 Updating VibeMachine itself (VM-1025, VM-1582)
The master never updates itself (owner decision 2026-12-11, VM-1582): there is no self-update pipeline, no Update now
and no automatic install. The owner updates a master from its host with the installation's own command — the
`install.sh --update` line of an install.sh install (§ `docs/INSTALL.md`), a deployment's own deploy script with the
release's tag — and the master's update check (below) tells the owner when there is something to install and which
command does it. Nodes keep their own update path (§17.12, the node page's Update node, `follow_master`).
*Update check (VM-1334):* the master looks for a newer release of itself every
`updates.interval_hours` (6; config `updates.check` true, `updates.channel` stable|prerelease, `updates.command` null;
global only): the image's tags on GHCR (`ghcr.io/vibemachine-hq/vibemachine`, an anonymous pull token from the
registry's bearer challenge) and the GitHub release notes, no token. `stable` = the newest `vX.Y.Z` above the running
version; `prerelease` (VM-1360; `main`, its old name, is read as it) = the newest by semver of the `vX.Y.Z` tags, the
release candidates `vX.Y.Z-rc.N` and the nightlies `X.Y.Z-nightly.YYYYMMDD[.N]` of develop, so never older than the newest
release (a nightly with a GitHub pre-release, VM-1476: its notes, the changes since the previous pre-release,
VM-1477; a nightly whose pre-release has no notes: its commit = its own git tag `X.Y.Z-nightly.YYYYMMDD`, its notes =
the commit subjects since the running build; the
Updates item and Settings name the nightly's date; the Updates item carries the first 12 lines of the offered
version's notes, Settings and `vibem system update check` all of them). Nightly flow (VM-1386, `docs/RELEASING.md`): no GitHub CI on
develop pushes; `.github/workflows/nightly.yml` (01:00 UTC and by hand) runs the full gate (e2e all, perf off) on the
develop head as the commit check `Nightly gate` until a head passed it (a red head is tested again the next night; on
a night without a gate the job only repeats the earlier result, never skipped, since GitHub reports a skipped check as
green); the `nightly-promote` pipeline (VM-1388, 07:00 owner time) merges exactly that develop commit into main when
its newest `Nightly gate` is green (fast-forward where possible); a release only tags main (`release.yaml`); a push to main (CI runs there) publishes the pre-release images: version = the next
patch of package.json's version (an rc phase: the rc's core) and the date, tagged `main`, `nightly`, the version and
`sha-<short>`, stamped `X.Y.Z-nightly.YYYYMMDD+<sha>`, then the commit gets the git tag of the version and a GitHub
pre-release (VM-1476: never latest, the release files, the notes since the previous pre-release; nightly tags are
immutable, VM-1588: a later main push of the same day is the next `X.Y.Z-nightly.YYYYMMDD.N`, N = 1, 2, …, with its
own image tags, git tag and pre-release, VM-1949, its git tag claimed before the build so overlapping main pushes
never share one, VM-1964; semver orders it after the day's first and before the next day's;
nightlies older than the newest 14 are deleted with their tags,
`scripts/prune-nightlies.sh`; the moving git tag `nightly` is removed). The find is kept in
`<data dir>/update-check.json` (a failed check keeps it and records the error); "available" is recomputed against the
running build on every read, so an updated master stops offering its own version at once. A newer release leads the
Updates digest item (§17.20, VM-486: one calm `update` item, low urgency, no health item) and Settings › Updates &
backups shows it with its notes (`GET /system/update`, Check now = `POST /system/update/check`). Both show the command
that installs it (`how {install, command, source}`, VM-1582): config `updates.command` with `{tag}` replaced by the
release's image tag (e.g. `deploy.sh --tag {tag}`, source `config`), else on an install.sh install (`VIBEM_INSTALL_METHOD`
`install.sh*`, `VIBEM_INSTALL_DIR`) its line `curl -fsSL …/install.sh | sudo sh -s -- --update --version <tag>` (with
`--dir` when not `/opt/vibemachine`; source `install.sh`), else none (the item points at `docs/OPERATIONS.md` Upgrade).
Settings offers it in a field with a copy button, `vibem system update check` prints it. The check records the tag's
manifest digest (VM-62) with the release. Nothing installs by itself; a stored `updates.auto_apply` (older builds) is
dropped when the config is read. Scenario: `packages/master/test/master-update.test.ts`.
*Skip this version (VM-2125):* Skip this version on Settings › Updates & backups and on the Updates inbox item (or
`vibem system update skip [<version>]`) stores the release's version in config `updates.skipped_version` (global,
null = none). While the newest release is not newer than it, `GET /system/update` reports `skipped: true` and the
Updates item has no master line (resolved when nothing else is due); Settings still shows it calmly as
"vX.Y.Z available (skipped)" with its install command and Undo skip (`vibem system update unskip`). A newer release
(a higher version on either channel) notifies again. A master started on the skipped version or a newer one clears the
key (it no longer counts once the running build reached it).

#### 17.45.10 Agent steps (VM-1190)
An `agent` step starts a run of the pipeline's project (`RunService.start`, actor `pipeline`): a `test` step a test
run, a `research` step a dev run (VM-1905: research is a task type of dev runs) whose `pipeline_step.kind: research`
gives it the research rules without a task — `task_types.research` guards, path guard (`write_paths`) and filing
gate, and "a research session" in its prompt. The run carries `run.pipeline_step {pipeline_run_id, pipeline, step,
instruction, inputs, kind?}`: the inputs are the
values of the named vars (the run's vars over the pipeline's) and earlier steps' outputs (`step.key`), never secrets.
Its prompt replaces the mode's harness and task loop with the step (`pipelines/agent-prompt.ts`: do only the
instruction, take no tasks, give a verdict, write a summary): no task, no review queue, no test role, no last-summary
of the mode; `tasks/next` answers such a run no task with the reason; its summary is tagged `pipeline` instead of
the mode, and a test summary's "go on" nudge never applies. The run reports `vibem verdict pass|fail -m <why>`
(`POST /runs/:id/verdict`, its own token only, 409 for any other run or an ended one; stored as `run.verdict
{result, message, at}`, a later one replaces it; event `run.verdict`). The target polls the run until it ends and
passes on `pass` only: `fail`, no verdict and a stopped or failed run fail the step. The step log gets the run id, how
it ended, its summary (`vibem summary` or the generated one) and the verdict; outputs `run_id` and `verdict`
(`pass|fail|none`). Timeout, cancel and shutdown stop the run. Scenario:
`packages/master/test/scenarios-pipeline-agent.e2e.test.ts`.

*Token cap (VM-1191).* Before the start the step is **skipped** with a note (step status `skipped`, the note as its
`error`, the pipeline goes on; a target may answer `skipped` for that) when it has no `token_cap`, when the cap is above
config `pipelines.agent.max_token_cap` (default 2,000,000), or when the account the run would get (a dry start:
placement, model policy, account choice) has less headroom than the cap costs: headroom = the tighter of its 5-hour
and weekly provider windows, capacity × (1 − utilization), the capacity measured (VM-969) or the plan's nominal one
when nothing is measured or the measurement is below 1/5 of it (as in the ranking, VM-1163); the cap's cost = cap ×
the model's input price. API-key accounts and windows never reported are not bounded. During the run its tokens
(input + output + cache writes; cache reads do not count) are watched: past the cap the run is stopped and the step
fails (`token cap reached`); a run that ended past it (the last turn's usage arrives with the end) fails it too. The
dry-run lists `token cap` and `headroom` checks (`warn` when the step would be skipped).

#### 17.45.8 Removal of environments and deploy (VM-991, done)
Removed without aliases once pipelines run (after VM-987, VM-988, VM-989):
- §17.12 environments and deployments: tables `environments`, `deployments` (and their history), `/environments*`
  and `/deployments*` endpoints, the generated MCP tools, `vibem env`, `vibem deploy`, `vibem rollback`, the project
  page's environments card and deploy dialogs, the `deploy` block of dev and test run prompts and
  `environment.runs_may_deploy` (now `runs_may_run`), job kind `deployment`.
- §17.11 automation actions `deploy` and `script`, the template `deploy-dev` (a pipeline template "deploy on merge"
  replaces it), job kind `automation_script`. Automations keep create task, inbox item, start run and webhook.
- §17.38 schedule action `deploy` (a pipeline's own `schedule` trigger replaces it).
- The `deploy` gate in the default `gates` and `gate_hooks.deploy` (the owner changes an existing global `gates`
  value; per-pipeline approval replaces the gate).
- Kept: node deploy targets (`deploy-targets.json`, the deploy Docker proxy, `capabilities.deploy_targets`), the
  node's `script.run` (the `node` target's transport) and runbooks (§17.34).
- The DB migration drops the tables only when they are empty and no automation or schedule has a `deploy`/`script`
  action; otherwise it refuses to start the master with a message naming them and the manual conversion (write a
  pipeline, then delete them).
- Implemented (VM-991): migration `0119_drop_environments` drops `deployments`, `environments`, their entity history
  and `secrets.environment_ids`; its guard (`db/migration-guards.ts`, run before the migration, which then rolls back
  the whole batch) also refuses on secrets scoped to an environment and custom project templates whose bundle has
  environments. `project.yaml`, template bundles and project archives that still carry `environments` are refused
  with a message (400), never dropped silently. A stored permission override of the retired `environments` group is
  ignored. `deployed:<KEY>[@<pipeline>]` follow-ups (§4.3) and controller `deployed` requests wait for a succeeded
  pipeline run. The browser pane's quick links (environment URLs) left too.
- 2026-12-12 (task VM-1707): **pre-merge gate results are not cached.** The task asked for a cache per (`merge_to`
  sha, branch shas). In the hold design (VM-1702/1704) a hold is settled once: a pass merges its branches and a
  failure cancels it, and the next hold comes from a new run with new commits. So the same pair is never checked
  twice, and a cache would only add state to keep consistent. A batch (`--and`) gives the saving the cache was meant
  for: several held branches pay for one run of the commands.
