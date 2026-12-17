# VibeMachine

[![CI](https://github.com/vibemachine-hq/vibemachine/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/vibemachine-hq/vibemachine/actions/workflows/ci.yml)

VibeMachine is a self-hosted platform for autonomous software development by coding agents (Claude Code and Codex)
on your own machines. A **master** keeps projects, tasks, memory, an inbox for your decisions and the web UI; **nodes**
(the master's own machine, other PCs, small arm64 boards, servers) run agent sessions in Docker containers or as host
services. Agents work on a task backlog in development, testing and controller runs, commit to their own branches,
ask you only when they cannot continue, and VibeMachine merges and verifies their work.

<picture>
  <source media="(prefers-color-scheme: light)" srcset="docs/images/board-desktop-light.png">
  <img src="docs/images/board-desktop.png" alt="A project board: tasks in every state, parallel lanes and a live run">
</picture>

<p align="center">
  <img src="docs/images/run-desktop.png" alt="A run: the agent's transcript, its task and the run's resources" width="49%">
  <img src="docs/images/controller-desktop.png" alt="The global controller's chat with a chart, a table and a questions window" width="49%">
  <img src="docs/images/inbox-desktop.png" alt="The inbox: questions, approvals and health items waiting for the owner" width="49%">
  <img src="docs/images/dashboard-desktop.png" alt="The dashboard: live runs, what needs you, nodes and account usage" width="49%">
</p>

Dark is the default theme; the board above follows your GitHub theme, and the UI has a full light theme too. More
screens, phone width and light: [docs/SCREENSHOTS.md](docs/SCREENSHOTS.md).

## Features

- **Projects and a task board**: several repos per project, tasks with acceptance criteria, handoffs, assumptions and
  structured memory, milestones and lanes
- **Autonomous runs** in isolated containers: resource limits, a git branch and credentials per run, usage-limit
  handling and account rotation across Claude and Codex accounts; development, testing and controller runs
- **An inbox** for questions, approvals and health problems, with push notifications (Web Push, ntfy, Telegram)
- **Controllers you can chat with**, per project and global, that plan work and set up projects
- **A workbench in the browser**: transcripts, terminals, diffs, app previews and a built-in Chromium per project
- **A cluster**: join more machines as nodes (PCs, servers, small arm64 boards), placement by labels and resources,
  devices (USB, adb, GPU)
- **Your network, your data**: plain HTTP on a LAN works (a phone on the same network is a first-class client), TLS
  between master and nodes, built-in git hosting or your own Gitea/GitHub/GitLab, daily backups

## Status

Pre-1.0 and under active development (version `0.5.x`). The core (projects, tasks, runs, controllers, inbox, web UI,
cluster) works and VibeMachine develops itself with it. APIs, the database schema and the configuration can still
change between versions; migrations are shipped, but take a backup before upgrading (`vibem backup`; restore with
`vibem-master restore`, see [`docs/OPERATIONS.md`](docs/OPERATIONS.md)). See [`docs/ROADMAP.md`](docs/ROADMAP.md) for
milestones.

## Quick start

Requirements: Linux (`amd64` or `arm64`), 2 GB free memory, and a Claude or Codex subscription or API key for the
agents. Install the master with one line, standalone as systemd services (runs in Docker containers, which it
installs on Debian and Ubuntu):

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sudo sh -s -- --native
```

or with Docker Compose (Docker with Compose v2 installed):

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh
```

The script is short and commented: read it first if you like
([`install.sh`](https://github.com/vibemachine-hq/vibemachine/blob/main/install.sh)). It installs the latest release
(its checksummed bundle, or its images from GHCR), starts the master on port 3100 and prints its URL and a setup code
(standalone: also `journalctl -u vibemachine-master | grep 'Setup code:'`). Open the URL, enter the
setup code, choose the owner password and follow the five-screen setup (AI account, first project, first task, a ready
check that starts the first run).

- Installing step by step, from source and every environment variable: [`docs/INSTALL.md`](docs/INSTALL.md)
- More machines as nodes: [`docs/INSTALL-NODE.md`](docs/INSTALL-NODE.md); without Docker (systemd, release bundle):
  [`docs/INSTALL-NATIVE.md`](docs/INSTALL-NATIVE.md)
- Upgrades, backups and troubleshooting: [`docs/OPERATIONS.md`](docs/OPERATIONS.md); every setting:
  [`CONFIG.md`](https://github.com/vibemachine-hq/vibemachine/releases/latest/download/CONFIG.md) (a release file); preview URLs for apps under development: [`docs/PREVIEW-DNS.md`](docs/PREVIEW-DNS.md)

### From source

To build the images yourself from a checkout instead (also the way to run an unreleased `main`):

```sh
git clone https://github.com/vibemachine-hq/vibemachine.git
cd vibemachine
export VIBEM_UID=$(id -u) VIBEM_GID=$(id -g) VIBEM_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
export VIBEM_NODE_DATA_DIR=$HOME/.local/share/vibemachine/node
export VIBEM_RUN_MASTER_URL=http://<this machine's LAN IP>:3100   # how run containers reach the master
mkdir -p "$VIBEM_NODE_DATA_DIR" && chmod 700 "$VIBEM_NODE_DATA_DIR"
docker build -t vibemachine-run:latest -f images/vibemachine-run/Dockerfile .   # the run image agents work in
docker compose -p vibem --profile master up -d --build
docker logs vibem-master-1 2>&1 | grep 'Setup code:'
```

If your user id is not 1000, hand the data volume to it once as `scripts/lib/compose-host.sh`
(`compose_host_chown_data`) shows. Details: [`docs/INSTALL.md`](docs/INSTALL.md).

Runs use the run image `vibemachine-run` (`VIBEM_RUN_IMAGE`, default `vibemachine-run:latest`). A deploy script of your
own should build it from the commit it deploys and pass it to the master, as `scripts/lib/run-image.sh` does
(`vibemachine-run:<instance>-<sha>`, retagged instead of rebuilt when its inputs did not change), so changes to the run
image reach runs and two instances on one host never share one.

## Git hosting

Projects get git repos from the master's built-in git server (`http://<master>/git/…`, with a container registry); no
separate git service is needed. Gitea, Forgejo, GitHub, GitLab and Bitbucket can be added as git integrations
(Integrations › Git, or `VIBEM_GITEA_URL` for an external Gitea). The bundled Gitea compose profile is gone
(VM-1453); an install that ran it keeps working — see "Upgrading from the bundled Gitea" in
[`docs/INSTALL.md`](docs/INSTALL.md).

## Backups

The master backs itself up every 24 h into `/data/backups` and keeps the newest 7 (Settings › General › History and
cleanup: `backups.interval_hours`, `backups.keep`, `backups.path` — mount another disk there for a copy off the data
volume).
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
- [`docs/GLOSSARY.md`](docs/GLOSSARY.md) — plain-language explanations for product terms, shared with the web UI
- [`docs/SECURITY.md`](docs/SECURITY.md) — threat model, controls and security testing
- [`docs/EXTENDING.md`](docs/EXTENDING.md) — adapters, skills, MCP servers and tools
- [`docs/INSTALL.md`](docs/INSTALL.md) — installing the master; [`docs/OPERATIONS.md`](docs/OPERATIONS.md) — upgrades,
  backups and restore, troubleshooting; [`CONFIG.md`](https://github.com/vibemachine-hq/vibemachine/releases/latest/download/CONFIG.md) — every setting (generated by `pnpm docs:config`, attached to every release)
- [`docs/INSTALL-NODE.md`](docs/INSTALL-NODE.md), [`docs/INSTALL-NATIVE.md`](docs/INSTALL-NATIVE.md) (without Docker),
  [`docs/PREVIEW-DNS.md`](docs/PREVIEW-DNS.md),
  [`docs/TOOLS-CATALOG.md`](docs/TOOLS-CATALOG.md)

## Development

Node 22 and pnpm (via corepack). `pnpm install`, then `pnpm build`, `pnpm test`, `pnpm lint`, `pnpm typecheck`; the
full quality gate is `scripts/gate.sh`. Rules for contributors and coding agents: [`CONTRIBUTING.md`](CONTRIBUTING.md)
and [`CLAUDE.md`](CLAUDE.md) (`AGENTS.md` for Codex).

## Contributing, contact and security

Bug reports and feature requests: [GitHub issues](https://github.com/vibemachine-hq/vibemachine/issues); pull requests
are welcome, see [`CONTRIBUTING.md`](CONTRIBUTING.md) and the [code of conduct](CODE_OF_CONDUCT.md). Questions:
**vibemachinehq@gmail.com**. Vulnerabilities privately to the same address, never in a public issue (see
[`docs/SECURITY.md`](docs/SECURITY.md#reporting-a-vulnerability)).

## Licence

[MIT](LICENSE) © VibeMachine contributors. Third-party notices: [`THIRD_PARTY.md`](THIRD_PARTY.md).
