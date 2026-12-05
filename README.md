# VibeMachine

[![CI](https://github.com/vibemachine-hq/vibemachine/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/vibemachine-hq/vibemachine/actions/workflows/ci.yml)

VibeMachine is a self-hosted platform for autonomous software development by coding agents (Claude Code and Codex)
on your own machines. A **master** keeps projects, tasks, memory, an inbox for your decisions and the web UI; **nodes**
(the master's own machine, other PCs, small arm64 boards, servers) run agent sessions in Docker containers or as host
services. Agents work on a task backlog in development, testing and controller runs, commit to their own branches,
ask you only when they cannot continue, and VibeMachine merges and verifies their work.

Highlights:

- Projects with several repos, a task board, handoffs, assumptions and structured memory per project
- Runs in isolated containers with resource limits, per-run git branches and credentials, usage-limit handling and
  account rotation across providers
- An inbox for questions, approvals and health problems, with push notifications (Web Push, ntfy, Telegram)
- Project and global controllers you can chat with, which plan work and set up projects
- A workbench in the browser: transcripts, terminals, diffs, app previews and a built-in Chromium per project
- A cluster: join more machines as nodes, placement by labels and resources, devices (USB, adb, GPU)
- Plain HTTP on a LAN works (a phone on the same network is a first-class client); TLS between master and nodes

## Status

Pre-1.0 and under active development (version `0.4.x`). The core (projects, tasks, runs, controllers, inbox, web UI,
cluster) works and VibeMachine develops itself with it. APIs, the database schema and the configuration can still
change between versions; migrations are shipped, but take a backup before upgrading (`vibem backup`; restore with
`vibem-master restore`, see `docs/SPEC.md` §15). See
[`docs/ROADMAP.md`](docs/ROADMAP.md) for milestones.

## Quick start

Requirements: Linux with Docker (Compose v2), 2 GB free memory, `amd64` or `arm64`, and a Claude or Codex
subscription or API key for the agents.

```sh
git clone https://github.com/vibemachine-hq/vibemachine.git
cd vibemachine
export VIBEM_UID=$(id -u) VIBEM_GID=$(id -g) VIBEM_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
export VIBEM_NODE_DATA_DIR=$HOME/.local/share/vibemachine/node
export VIBEM_RUN_MASTER_URL=http://<this machine's LAN IP>:3100   # how run containers reach the master
mkdir -p "$VIBEM_NODE_DATA_DIR" && chmod 700 "$VIBEM_NODE_DATA_DIR"
docker build -t vibemachine-run:latest -f images/vibemachine-run/Dockerfile .   # the run image agents work in
docker compose -p vibem --profile master up -d --build
docker logs vibem-master-1 2>&1 | grep 'setup code'
```

Open `http://<this machine>:3100`, enter the setup code, choose the owner password and follow the setup (provider
accounts, git provider, first project). The full walk-through, with every environment variable:
[`docs/INSTALL.md`](docs/INSTALL.md); upgrades, backups and troubleshooting: [`docs/OPERATIONS.md`](docs/OPERATIONS.md);
every setting: [`docs/CONFIG.md`](docs/CONFIG.md). If your user id is not 1000, hand the data volume to it once as
`scripts/lib/compose-host.sh` (`compose_host_chown_data`) shows. More machines join as nodes:
[`docs/INSTALL-NODE.md`](docs/INSTALL-NODE.md). Preview URLs for apps under development:
[`docs/PREVIEW-DNS.md`](docs/PREVIEW-DNS.md).

Runs use the run image `vibemachine-run` (`VIBEM_RUN_IMAGE`, default `vibemachine-run:latest`). A deploy script of your
own should build it from the commit it deploys and pass it to the master, as `scripts/lib/run-image.sh` does
(`vibemachine-run:<instance>-<sha>`, retagged instead of rebuilt when its inputs did not change), so changes to the run
image reach runs and two instances on one host never share one.

## Bundled Gitea

Projects get git repos from the master's built-in git hosting by default. For a full Gitea (web UI, pull requests,
packages) next to VibeMachine, start the `gitea` profile with the master on a fresh install:

```sh
VIBEM_GITEA_ROOT_URL=http://<this host>:3120/ docker compose --profile master --profile gitea up -d
```

`gitea-init` creates the admin `vibem-admin` and a token on the first start; the master stores the token in its vault
and uses this Gitea for new projects. The admin password is in the `vibem-gitea-token` volume (`admin-password`). An
existing Gitea instead: set `VIBEM_GITEA_URL` and `vibem secret set GITEA_ADMIN_TOKEN`.

## Backups

The master backs itself up every 24 h into `/data/backups` and keeps the newest 7 (Settings › History and cleanup:
`backups.interval_hours`, `backups.keep`, `backups.path` — mount another disk there for a copy off the data volume).
`vibem backup --wait` takes one now, `vibem backup ls` lists them. A backup holds the database, the vault key (unless
you supply it as `VIBEM_MASTER_KEY_FILE` — then keep that file yourself), the internal CA, the built-in git repos,
artifacts and transcripts. To restore, stop the master and run the restore with the image's admin command:

```sh
docker compose -p vibem --profile master stop master
docker compose -p vibem --profile master run --rm --no-deps master \
  vibem-master restore /data/backups/vibem-backup-<time> --force   # --force: move the current state aside
docker compose -p vibem --profile master start master
```

More in [`docs/OPERATIONS.md`](docs/OPERATIONS.md) (restoring on a new machine, what a backup holds).

## Documentation

- [`docs/SPEC.md`](docs/SPEC.md) — specification: concepts, architecture, data model, runs, scheduler, security, UI
- [`docs/API.md`](docs/API.md) — REST/WebSocket API and the `vibem` CLI
- [`docs/ROADMAP.md`](docs/ROADMAP.md) — milestones and their acceptance checks
- [`docs/DECISIONS.md`](docs/DECISIONS.md) — design decisions and their reasons
- [`docs/DESIGN.md`](docs/DESIGN.md) — UI design system and screens ([`docs/design/`](docs/design/) mockups)
- [`docs/SECURITY.md`](docs/SECURITY.md) — threat model, controls and security testing
- [`docs/EXTENDING.md`](docs/EXTENDING.md) — adapters, skills, MCP servers and tools
- [`docs/INSTALL.md`](docs/INSTALL.md) — installing the master; [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — upgrades,
  backups and restore, troubleshooting; [`docs/CONFIG.md`](docs/CONFIG.md) — every setting (generated)
- [`docs/INSTALL-NODE.md`](docs/INSTALL-NODE.md), [`docs/INSTALL-NATIVE.md`](docs/INSTALL-NATIVE.md) (without Docker),
  [`docs/PREVIEW-DNS.md`](docs/PREVIEW-DNS.md),
  [`docs/TOOLS-CATALOG.md`](docs/TOOLS-CATALOG.md)

## Development

Node 22 and pnpm (via corepack). `pnpm install`, then `pnpm build`, `pnpm test`, `pnpm lint`, `pnpm typecheck`; the
full quality gate is `scripts/gate.sh`. Rules for contributors and coding agents: [`CONTRIBUTING.md`](CONTRIBUTING.md)
and [`CLAUDE.md`](CLAUDE.md) (`AGENTS.md` for Codex).

## Contact and security

Questions and vulnerability reports: **vibemachinehq@gmail.com** (see [`docs/SECURITY.md`](docs/SECURITY.md) for
reporting vulnerabilities).

## Licence

[MIT](LICENSE) © VibeMachine contributors. Third-party notices: [`THIRD_PARTY.md`](THIRD_PARTY.md).
