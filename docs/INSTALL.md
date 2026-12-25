# Installing the master

Two ways, both one line on Linux (amd64 or arm64). On a Mac (Apple Silicon or Intel) the Docker Compose line works
with Docker Desktop, OrbStack or Colima: see [macOS](#macos).

**Standalone (recommended, VM-1484):** the master as systemd services, runs in Docker containers.

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sudo sh -s -- --native
```

It downloads the release's bundle for this machine (`vibemachine-<version>-linux-<arch>.tar.gz`, its own Node.js
inside), checks its `.sha256`, installs Docker Engine for the run containers (Debian/Ubuntu `docker.io`; `--no-docker`
skips it: runs then use the host runtime, systemd units with weaker isolation) and installs and starts
`vibemachine-master` (the master with its in-process node, port 3100), then prints its address and the one-time setup
code (later: `journalctl -u vibemachine-master | grep 'Setup code:'`). Options, paths, upgrades and `vibem self-update`:
[`INSTALL-NATIVE.md`](INSTALL-NATIVE.md). Releases carry bundles since v0.5.1.

**With Docker Compose:** the master and its node as containers, from the published images.

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh
```

The one line installs the latest release on a Linux machine with Docker (amd64 or arm64): it checks the machine
(Docker 23+ with Compose 2.24+, the port, free disk), puts the release's compose files and a `.env` into
`/opt/vibemachine`, pulls the images from GHCR, starts the master and prints its URL and the one-time setup code. It
never installs Docker itself; without it, it prints how (or points at the standalone install).
[`install.sh`](../install.sh) is short and commented: read it first if you like (`--help` lists its options). Options
(after `sh -s --`):
`--version vX.Y.Z` (also `X.Y.Z-nightly.YYYYMMDD[.N]`, `nightly` or `main`), `--dir`, `--port`, `--host` (the address
browsers and run containers use), `--from-source` (clone the tag and build the images here), `--no-start` (write the
files only), `--dry-run` (check the machine and print what would be installed where; writes nothing),
`--digest sha256:<hex>` (pin the image to that digest of `--version`; refused when the tag points
elsewhere now; `--update` pins it by itself), `--uninstall` (data stays) and `--uninstall --purge`; `--role node`
installs a node instead ([`INSTALL-NODE.md`](INSTALL-NODE.md): the master prints that line). Re-running it is safe:
`.env` (lines below its marker are yours) and the data are kept, so it also repairs or moves an install to another
`--version`. The port, the address, a registry mirror (`VIBEM_REGISTRY`), an own run image (`VIBEM_RUN_IMAGE`), extra
compose files and `--from-source` stay as installed unless you give them again; `--published` goes back from
`--from-source` to the published images, an empty `VIBEM_REGISTRY=` or `VIBEM_RUN_IMAGE=` to the default. A new `--port`
must be free. Afterwards manage it with `cd /opt/vibemachine && docker compose ps|logs|pull|up -d`.

Either way, go on with [5. First-run setup](#5-first-run-setup). The master tells you about a newer release (Settings ›
Updates & backups and the Updates inbox item, checked on GHCR every 6 hours) with the line to run:
`install.sh --update --version <tag>` backs the master up, installs the release and rolls back if the new version does
not become healthy, for either kind of install ([Updating](#updating)). The master never updates itself
([`OPERATIONS.md`](OPERATIONS.md) "Knowing when to upgrade").

The numbered sections below install the master with Docker Compose by hand, with every setting explained; sections 5
and 6 apply to both kinds of install. The master runs in the `master+node` role: it is also the first node, so agent
runs start on the same machine. More machines join later as nodes ([`INSTALL-NODE.md`](INSTALL-NODE.md)). Day-two
topics — upgrades, backups, troubleshooting — are in [`OPERATIONS.md`](OPERATIONS.md); every setting is in
[`CONFIG.md`](https://github.com/vibemachine-hq/vibemachine/releases/latest/download/CONFIG.md).

## macOS

The Docker Compose line installs the master (or with `--role node … --master … --token …` a node) on a Mac too, Apple
Silicon or Intel (VM-2165), as your user without `sudo`:

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh
```

- **A Docker runtime first.** VibeMachine runs in the Linux VM of Docker Desktop, OrbStack or Colima. install.sh finds
  the one that answers (the docker context and the daemon) and names it; it never installs one. Without Docker, or with
  its VM stopped, it installs nothing, exits 1 and prints the three choices:
  - Docker Desktop: <https://docs.docker.com/desktop/setup/install/mac-install/>
  - OrbStack: <https://orbstack.dev> (or `brew install orbstack`)
  - Colima: `brew install colima docker docker-compose && colima start --memory 6 --cpu 4`; Homebrew's Compose plugin
    also needs `"cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]` (Intel: `/usr/local/lib/…`) in
    `~/.docker/config.json`, install.sh prints the line when `docker compose` is missing.
- **Images.** The same published images as on Linux: `linux/arm64` on Apple Silicon, `linux/amd64` on Intel. The
  Docker VM's architecture decides, so a terminal under Rosetta changes nothing.
- **Where.** `~/Library/VibeMachine` (a node `~/Library/VibeMachine-node`): compose files, `.env` and the node's data
  dir `node/`. It is inside your home directory, which all three runtimes share with their VM by default, and has no
  space in its path (`Application Support` would break the bind mounts). Another `--dir` must be shared with the VM too
  (Docker Desktop: Settings → Resources → File sharing; Colima: `colima start --mount <path>:w`; OrbStack shares the
  whole Mac) and must not contain spaces.
- **Bind mounts.** The node's data dir is bind-mounted at the same path into the master (or node) container and from
  there into each run container, through the runtime's file sharing. The Docker socket the containers get is the VM's
  `/var/run/docker.sock`; install.sh reads its group inside the VM (the Mac cannot) and writes it to `.env`.
- **Start on login.** The containers restart with the Docker VM (`restart: unless-stopped`), so the runtime must start
  when you sign in: Docker Desktop: Settings → General → "Start Docker Desktop when you sign in"; OrbStack: Settings →
  "Start at login"; Colima: `brew services start colima`.
- **Sleep.** A sleeping Mac pauses the VM and every run in it, and the master drops the node after a while. Keep it
  awake while runs work, like the Linux nosleep step: System Settings → Energy (a laptop: Battery → Options) →
  "Prevent automatic sleeping when the display is off", or `caffeinate -s` in a terminal (on power, as long as it runs).
- **Memory and CPUs.** The node's capacity (the Nodes page and run placement) is the Docker VM's memory and CPUs, not
  the Mac's: the node reads them inside its container. install.sh prints them and warns below about 4 GB. Raise them
  in Docker Desktop: Settings → Resources; OrbStack: Settings → System → Memory limit; Colima:
  `colima stop && colima start --memory 8 --cpu 4`.
- **Address.** The master's URL uses the Mac's LAN address (the default route's interface, Wi-Fi or Ethernet); run
  containers and other nodes reach the master there. A laptop that moves between networks gets another address: pass a
  stable one with `--host` (a DHCP reservation, a VPN address) and re-run install.sh after it changes.
  `host.docker.internal` reaches the Mac only from containers on it, not from browsers or other nodes, so install.sh
  does not use it.
- **Afterwards.** `cd ~/Library/VibeMachine && docker compose ps|logs -f master`; `install.sh --update`,
  `--uninstall [--purge]` and `--dry-run` work as on Linux (`--update` finds the install in `~/Library`).
- **Native.** `--native` installs launchd services from the release's darwin bundle instead, with runs directly on the
  Mac (e.g. Xcode builds) or in Docker: see [`INSTALL-NATIVE.md`](INSTALL-NATIVE.md#macos) (VM-2168).

The CI job `macOS installer` runs install.sh's macOS paths on Apple Silicon and Intel runners (no Docker there: the
missing-Docker guide, and with a stand-in docker CLI the dry run per runtime, `--no-start` and the whole `… | sh` line up to the running master;
`scripts/install-macos-check.sh`).

## Requirements (Docker Compose)

- Linux on `amd64` or `arm64` (a Raspberry Pi 5 with 8 GB works) with Docker Engine and the Compose v2 plugin
  (`docker compose version`, 2.24 or newer). Building from source also needs git and BuildKit: Docker 23 or newer
  uses it by default; with an older Docker (Debian 12's `docker.io` is 20.10) install the buildx plugin and
  `export DOCKER_BUILDKIT=1` before building, else the build stops with "the --mount option requires BuildKit".
- About 2 GB of free memory for the master and one run, more for parallel runs; 15 GB of free disk for the two images
  (`df -h /`).
- Building from source (`install.sh --from-source` or `docker compose build`) needs about 3 GB of free memory: the
  master's type-checked TypeScript build alone peaks near 1.9 GB. With less than 6 GB `install.sh --from-source` builds
  one package at a time with a fixed Node heap and without the type check (`VIBEM_BUILD_CONCURRENCY=1`,
  `VIBEM_BUILD_NODE_OPTIONS=--max-old-space-size=1792`, `VIBEM_BUILD_NOCHECK=1`: the emit alone needs about 0.75 GB;
  set them yourself for `docker compose build`); a build the kernel kills for memory says so. Below 3 GB install the
  published images or add swap.
- A Claude (Claude Code) or Codex subscription or API key for the agents. You connect it in the web UI after the
  install; credentials stay on the node's data directory and are never put into images.
- Your user in the `docker` group (or `sudo` for the docker commands below).

If the installer finds an older Docker Engine or Compose plugin, upgrade from Docker's official packages at
[`docs.docker.com/engine/install`](https://docs.docker.com/engine/install/) (remove conflicting distro packages such
as `docker.io` first), then re-run it. Or install the standalone bundle with `--native` as shown above.

## 1. Released images or the source

There are two ways to run VibeMachine with Compose; the sections below show both where they differ.

**Released images** (recommended for Compose; what `install.sh` does): the published multi-arch images `ghcr.io/vibemachine-hq/vibemachine` and
`ghcr.io/vibemachine-hq/vibemachine-run` of a release, nothing to build. You need only the two compose files of that
release: `docker-compose.yml` and the overlay `docker-compose.release.yml`, which swaps the images for the published
ones (and pulls the run image runs start on):

```sh
mkdir -p vibemachine && cd vibemachine
VIBEM_TAG=v0.5.2   # a release (see the GitHub releases); also latest, main, nightly, X.Y.Z-nightly.YYYYMMDD[.N] or sha-<short>
for f in docker-compose.yml docker-compose.release.yml; do
  curl -fsSLO "https://raw.githubusercontent.com/vibemachine-hq/vibemachine/$VIBEM_TAG/$f"
done
printf 'COMPOSE_FILE=docker-compose.yml:docker-compose.release.yml\nVIBEM_TAG=%s\n' "$VIBEM_TAG" > .env
```

`COMPOSE_FILE` in `.env` makes every `docker compose` command in this directory use both files. `VIBEM_REGISTRY`
points at a mirror of the images instead of `ghcr.io/vibemachine-hq`.

To run exactly the image you checked, pin it by digest: `VIBEM_IMAGE` (and `VIBEM_RUN_IMAGE` for the run image) take
a whole image reference and replace `VIBEM_TAG`'s, e.g.

```sh
docker pull ghcr.io/vibemachine-hq/vibemachine:v0.5.2
docker image inspect ghcr.io/vibemachine-hq/vibemachine:v0.5.2 --format '{{index .RepoDigests 0}}'
# → ghcr.io/vibemachine-hq/vibemachine@sha256:…; in .env:
# VIBEM_IMAGE=ghcr.io/vibemachine-hq/vibemachine:v0.5.2@sha256:…
```

The tag stays readable (Settings › About, node updates), the digest decides what runs. Upgrading means changing the
references (or `VIBEM_TAG`) and `docker compose up -d`; the previous image stays on the machine, so going
back is the same with the old reference. The node's disk cleanup removes images of older releases when its disk budget
is nearly used up, and the previous one only when that and the caches were not enough (Docker then pulls it again).

**From source**: clone the repo and build the images on this machine, natively for its architecture (also the way to
run an unreleased commit or your own changes):

```sh
git clone https://github.com/vibemachine-hq/vibemachine.git
cd vibemachine
```

## 2. Prepare the environment

The master container runs as your user and starts run containers through the host's Docker socket. Set these in the
shell (or put them in a `.env` file next to `docker-compose.yml`, `KEY=value` per line):

```sh
export VIBEM_UID=$(id -u) VIBEM_GID=$(id -g)
export VIBEM_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
export VIBEM_NODE_DATA_DIR=$HOME/.local/share/vibemachine/node
export VIBEM_RUN_MASTER_URL=http://192.0.2.10:3100   # this machine's LAN address: how run containers reach the master
mkdir -p "$VIBEM_NODE_DATA_DIR" && chmod 700 "$VIBEM_NODE_DATA_DIR"
```

`VIBEM_NODE_DATA_DIR` is the in-process node's data directory (provider accounts, tools, workspaces, caches). It is
bind-mounted at the same path inside the container because Docker resolves the run containers' mounts on the host,
so it must be a real host directory owned by `VIBEM_UID`. `VIBEM_RUN_MASTER_URL` must be an address containers can
reach — not `localhost`.

## 3. The run image

Agent sessions run in the run image (Node, git, Python, the provider CLIs' runtime, a headless Chromium).

**Released images**: nothing to do. The release overlay sets `VIBEM_RUN_IMAGE` to
`ghcr.io/vibemachine-hq/vibemachine-run:$VIBEM_TAG`, and its `run-image` service pulls that image with the master's and
exits at once (its stopped container keeps the image referenced).

**From source**: build `vibemachine-run:latest` once per machine (it takes a while; nodes need it too):

```sh
docker build -t vibemachine-run:latest -f images/vibemachine-run/Dockerfile .
```

A deploy script of your own may tag it per commit instead and pass the tag as `VIBEM_RUN_IMAGE` (see
`scripts/lib/run-image.sh`).

## 4. Start the master

Released images (pulls the images of `VIBEM_TAG`, builds nothing):

```sh
docker compose -p vibem --profile master up -d
docker logs vibem-master-1 2>&1 | grep 'Setup code:'
```

From source (builds the `vibemachine:dev` image first):

```sh
docker compose -p vibem --profile master up -d --build
docker logs vibem-master-1 2>&1 | grep 'Setup code:'
```

Either way the container is `vibem-master-1` (memory limit 512 MB, `VIBEM_MEM_LIMIT`). The log line shows the one-time
setup code. Check that it answers:

```sh
curl -s http://localhost:3100/api/v1/health    # {"status":"ok",…}
```

If your user id is not 1000, hand the data volume to it once: stop the master, run
`docker run --rm -v vibem_vibem-data:/data alpine chown -R "$VIBEM_UID:$VIBEM_GID" /data`, start it again
(`scripts/lib/compose-host.sh`, `compose_host_chown_data`, does the same).

## 5. First-run setup

Open `http://<this machine>:3100` in a browser (a phone on the same network works too) and follow the setup:

1. **Code and password**: enter the setup code and choose the owner password (the time zone and this address are
   taken from the browser; the scheduler switch is there too). Tools and git hosting are not asked: every node
   installs the recommended tools in the background (Settings › Tools changes the list), and projects keep their
   repositories on the built-in git server (or the provider the installer set; Integrations adds GitHub, Gitea and
   others later).
2. **AI account**: sign in with a Claude or Codex subscription in the browser, or paste an API key. Skippable: later
   in Integrations › AI.
3. **First project**: from a description (say what it should do; the first run plans it), new and empty, or an
   existing repository URL with its credential. Skippable: later in Projects.
4. **First task**: one line, prefilled with a sample task. Skippable: later on the project's board.
5. **Ready check**: lists what the first run still needs — an AI account, a ready node, working git, the project and
   task, and whether the run can be placed — each with a fix button, and **Start the first run** starts it at once.
   **Finish later** goes to the dashboard, whose checklist shows the same steps and ready check (and "A machine"
   while no node is online) until the first run reaches review.

The `vibem` CLI comes with the master. Standalone it is `/usr/local/bin/vibem`: `vibem login` (reads the owner
password; it talks to `localhost:3100` by default), then for example `vibem node ls`. With Docker it is in the image:
`docker exec -it vibem-master-1 vibem login`, then for example `docker exec vibem-master-1 vibem node ls`. On another machine, install the CLI from a checkout
(`pnpm install && pnpm build`, then `node packages/cli/dist/bundle/vibem.mjs`) and point it at the master with
`VIBEM_API=http://<master>:3100 vibem login`.

## 6. Check the install

```sh
vibem doctor                                # standalone: self-test of the master and its node (ok/warn/fail + fix)
docker exec vibem-master-1 vibem doctor     # the same with Docker
```

Settings › Diagnostics shows the same report. The node `master` should be `ready` (`vibem node ls`, or Nodes in the
UI) with the run image present.

## 7. HTTPS (optional)

The master speaks plain HTTP on `VIBEM_PORT` (fine on a LAN or behind a VPN). For HTTPS with Docker Compose, start
the bundled Caddy proxy with the override file `docker-compose.proxy.yml` (task VM-13) in the same compose project
(`-p vibem`; without it compose takes the file's own project name):

```sh
VIBEM_PROXY_DOMAIN=192.0.2.10 docker compose -p vibem -f docker-compose.yml -f docker-compose.proxy.yml --profile master up -d
```

The proxy mounts `images/proxy/Caddyfile` from the compose directory, so this works in a checkout. With released
images put `docker-compose.proxy.yml` and `images/proxy/Caddyfile` of the same tag next to the compose files and add
`-f docker-compose.release.yml` before the proxy file (`-f` replaces `COMPOSE_FILE` of `.env`).

- `VIBEM_PROXY_DOMAIN` — the host name or IP browsers use (several: comma-separated; default `localhost`).
- `VIBEM_PROXY_TLS` — `internal` (default): Caddy's own CA, for LAN/VPN names and IPs. Install its root certificate
  once per device: `docker compose -p vibem -f docker-compose.yml -f docker-compose.proxy.yml cp
  proxy:/data/caddy/pki/authorities/local/root.crt .`. An e-mail address instead gets Let's Encrypt certificates for a
  public name (ports 80 and 443 must be reachable from the internet).
- `VIBEM_PROXY_HTTPS_PORT` / `VIBEM_PROXY_HTTP_PORT` — host ports (`443` / `80`; HTTP only redirects to HTTPS).

The proxy sends HSTS, passes WebSockets and live streams through, and sits at a fixed address on a network of its own
(`VIBEM_PROXY_SUBNET` `172.30.250.0/29`, `VIBEM_PROXY_IP` `172.30.250.6`; change both if the subnet is taken). The
override sets `VIBEM_TRUSTED_PROXIES` to that address, so the master takes the client address and `https` from the
proxy: the session cookie is `Secure`, and trusted networks (`VIBEM_TRUSTED_CIDRS`) see the browser's real address.
Outside them the owner password is required as always. If you set `VIBEM_TRUSTED_PROXIES` yourself, include the
proxy's address. Nodes and run containers use `VIBEM_PORT`, not the proxy (nodes speak the master's internal TLS there;
Nodes › Add node names that address also when you opened it through the proxy: set `VIBEM_RUN_MASTER_URL`),
and app previews stay on the master's port. `scripts/proxy-it.sh` checks this setup in throwaway containers.

### The app on a phone

Over HTTPS the browser offers to install VibeMachine as an app (Settings › About shows the state). The installed app
gets push notifications and appears in the phone's share sheet (task VM-1780): share a screenshot, text or a link from
any app to **VibeMachine**, pick a project, and send it as a **task draft** (a backlog task: the title from the text, the
images attached) or as a **message to the project's controller** with the images attached.

| Platform | Install | Share to VibeMachine |
| --- | --- | --- |
| Android: Chrome (other Chromium browsers may differ) | Install app | Yes: text, links and images (up to 10 per share) |
| Desktop Chrome / Edge | Install app | Where the OS has a share sheet for apps (ChromeOS, Windows); not macOS or Linux |
| iOS / iPadOS (Safari, Add to Home Screen) | Yes | No: iOS does not support Web Share Target. A Shortcut can open `https://<master>/share?text=<text>&url=<link>` (text and links, no files); attach screenshots in the sheet with the photo button |
| Firefox | Android: Add to Home Screen | No |

A share needs the installed app to have been opened once (its service worker takes the share); a share that reaches
the master before that says so and asks to share again. Shared content waits in the app for a day.

## Environment variables

Set in the shell or `.env` before `docker compose up`; the compose file passes them to the containers. A standalone
install reads the master's variables (`VIBEM_PORT`, `VIBEM_PUBLIC_HOSTS`, `VIBEM_TRUSTED_CIDRS`, …) from
`/etc/vibemachine/vibemachine.env` instead ([`INSTALL-NATIVE.md`](INSTALL-NATIVE.md)); the image, user and container
settings below are Docker only. Settings that can change at runtime live in the configuration instead ([`CONFIG.md`](https://github.com/vibemachine-hq/vibemachine/releases/latest/download/CONFIG.md)).

<!-- server-env:start (generated: VIBEM_UPDATE_SERVER_ENV_DOCS=1 pnpm vitest run packages/shared/src/schemas/server-env.test.ts) -->

| Variable | Default | Meaning |
| --- | --- | --- |
| `VIBEM_PORT` | `3100` | Port of the web UI and API on this machine. |
| `VIBEM_HOST` | `0.0.0.0` | Address the master listens on; the default is every address of the machine. Standalone only. |
| `VIBEM_RUN_MASTER_URL` | — | URL run containers use to reach the master, e.g. `http://192.0.2.10:3100`. |
| `VIBEM_PUBLIC_HOSTS` | — | Host names / IPs the master is reached by (e.g. `myagent.local,192.0.2.10`); they go into the node TLS certificate and allow trusted-network sign-in. |
| `VIBEM_TRUSTED_CIDRS` | — | Addresses whose browsers are signed in as the owner without a password (e.g. `192.0.2.20/32`); empty = always ask. |
| `VIBEM_TRUSTED_PROXIES` | — | Reverse proxies whose `X-Forwarded-For`/`-Proto` are honoured (a TLS proxy's address; the proxy override sets the bundled one's). |
| `VIBEM_ALLOWED_ORIGINS` | — | Extra browser origins allowed to use the API with cookies (a UI dev server). |
| `VIBEM_PREVIEW_HOST` | — | Wildcard DNS name for app previews ([`PREVIEW-DNS.md`](PREVIEW-DNS.md)); empty = `<master ip>.sslip.io`. The setting `preview.host` wins over it. |
| `VIBEM_NODE_SECRETS_INSECURE` | — | `1` sends session secrets also to nodes joined over plain `http://` (a trusted LAN or VPN only); needed on both sides. |
| `VIBEM_PROXY_DOMAIN` | `localhost` | HTTPS proxy (`docker-compose.proxy.yml`, section 7): host name or IP browsers use, several with commas. Docker only. |
| `VIBEM_PROXY_TLS` | `internal` | HTTPS proxy: `internal` (Caddy's own CA) or a Let's Encrypt e-mail. Docker only. |
| `VIBEM_PROXY_HTTPS_PORT` | `443` | HTTPS proxy: its HTTPS port on this machine. Docker only. |
| `VIBEM_PROXY_HTTP_PORT` | `80` | HTTPS proxy: its HTTP port on this machine; it only redirects to HTTPS. Docker only. |
| `VIBEM_PROXY_SUBNET` | `172.30.250.0/29` | HTTPS proxy: subnet of its network with the master; change it together with `VIBEM_PROXY_IP` when it is taken. Docker only. |
| `VIBEM_PROXY_IP` | `172.30.250.6` | HTTPS proxy: its address in that subnet, which the master trusts. Docker only. |
| `VIBEM_ROLE` | `master+node` | `master` alone runs no sessions on this machine. |
| `VIBEM_NODE_NAME` | `master` | Name of the master's own node; a standalone install takes the machine's name. |
| `VIBEM_NODE_DATA_DIR` | `/var/lib/vibemachine/node` | Host directory of the in-process node (accounts, tools, workspaces, caches). Docker only. |
| `VIBEM_MEM_LIMIT` | `512m` | Memory limit of the master container (master + in-process node; the JavaScript heap follows it). Docker only. |
| `VIBEM_UID` | `1000` | User the master (and its runs) run as; owner of the node data directory. Any uid works: the image adds a passwd entry for it (needed by ssh). Docker only. |
| `VIBEM_GID` | `1000` | Group the master (and its runs) run as. Docker only. |
| `VIBEM_DOCKER_GID` | `0` | Group id of `/var/run/docker.sock` on the host (`stat -c %g /var/run/docker.sock`). Docker only. |
| `VIBEM_HOST_RUNTIME` | `auto` | `off` = no runs directly on this machine; `auto` offers them where the service may start them. Standalone only. |
| `VIBEM_HOST_RUN_USER` | `vibem` | System user of runs directly on this machine, when the service runs as root. Standalone only. |
| `VIBEM_TAG` | `dev` | Tag of the `vibemachine` image the compose file builds and runs; required with `docker-compose.release.yml`, there the published tag to pull (`vX.Y.Z`, `latest`, `main`, `nightly`, `X.Y.Z-nightly.YYYYMMDD[.N]`, `sha-<short>`), for the run image too. Docker only. |
| `VIBEM_REGISTRY` | `ghcr.io/vibemachine-hq` | Release overlay only: where the `vibemachine` and `vibemachine-run` images are pulled from (a mirror). Docker only. |
| `VIBEM_IMAGE` | `<VIBEM_REGISTRY>/vibemachine:<VIBEM_TAG>` | Release overlay only: the whole master/node image reference, e.g. pinned by digest (`…/vibemachine:v0.5.2@sha256:…`). Docker only. |
| `VIBEM_RUN_IMAGE` | `vibemachine-run:latest` | Run image of the sessions; released versions use `ghcr.io/vibemachine-hq/vibemachine-run` of their own version. |
| `VIBEM_MASTER_KEY_FILE` | `<data dir>/master.key` | Secrets vault key file (generated on first start; `/data/master.key` in Docker); keep a copy when you supply your own. |
| `VIBEM_MASTER_KEY` | — | The vault key itself (32 bytes, hex or base64) instead of a file; the file is safer, as the environment shows in `docker inspect`. |
| `VIBEM_SETUP_CODE` | — | One-time code of the first-run setup (12+ characters); without it the master makes one and prints it in its log. |
| `VIBEM_SETUP_TOOLS` | `recommended` | Tools every node preinstalls, unless the setup chooses: `recommended`, `none` or a list such as `codex,playwright`. |
| `VIBEM_SCHEDULER` | `1` | `0` starts a fresh install with the scheduler off (Settings wins afterwards). |
| `VIBEM_SCHEDULER_LOCK` | — | `off` keeps the scheduler off, whatever Settings says. |
| `VIBEM_NODE_LOST_AFTER_S` | `600` | Seconds a node may be unreachable before its runs are given up and their tasks go back to ready (at least 30). |
| `VIBEM_GITEA_URL` | — | An existing Gitea for project repos; its admin token is the vault secret `GITEA_ADMIN_TOKEN` (`vibem secret set GITEA_ADMIN_TOKEN`). |
| `VIBEM_GITEA_OWNER` | — | Owner of the repos on that Gitea; empty = the admin token's user. |
| `VIBEM_GITLEAKS` | `gitleaks` | The gitleaks program that scans mirrors before a push; the services set the one the release brings. Standalone only. |
| `VIBEM_NATIVE_BUNDLE_DIR` | `<data dir>/bundles` | Release bundles the master serves to `vibem self-update` of its nodes. Standalone only. |
| `VIBEM_LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |
| `VIBEM_DB_TIMING` | `1` | `0` turns off the master's database query timing (write/read latency, slow statements in `vibem admin db stats`). |

<!-- server-env:end -->

Node containers ([`INSTALL-NODE.md`](INSTALL-NODE.md)) take `VIBEM_MASTER_URL`, `VIBEM_JOIN_TOKEN`,
`VIBEM_JOIN_CA_SHA256`, `VIBEM_NODE_NAME`, `VIBEM_NODE_DATA_DIR` and `VIBEM_NODE_MEM_LIMIT` (`512m`).

## Updating

`install.sh --update` updates an existing install in place, standalone or Docker, master or node (VM-1485; a
standalone install updates as root, a Docker one as a user who may run `docker`):

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sudo sh -s -- --update
curl -fsSL …/install.sh | sudo sh -s -- --update --version v0.5.2        # a given release (or X.Y.Z-nightly.YYYYMMDD[.N])
curl -fsSL …/install.sh | sudo sh -s -- --update --channel prerelease    # the newest nightly or release candidate too
```

It finds the install from what is on the machine: a standalone install by `/etc/vibemachine/install.conf`, a Docker
one by `/opt/vibemachine/.env` or `/opt/vibemachine-node/.env` (`--native` or `--dir <dir>` pick one when there are
several), and reads the role (master, master+node or node) from it. Without `--version` the target is the newest
release of `--channel stable` (default). It prints `from → to` first; already on the target, it does nothing (Docker:
the running container decides, so an update that was cut off half-way can be repeated). A release it picks itself is
never older than the installed version: on a nightly or release candidate that is ahead of the last stable release it
says so and changes nothing. Only `--version vX.Y.Z` goes back; the older master then runs on the newer database, which
its backup command refuses once the newer version has migrated it, and later updates stop there.

- **Docker:** pulls the target image and pins it to the digest its tag has now, gets the release's files and other
  images with its install.sh (from source: builds them) while the old version works on, backs the master up
  (`vibem-master backup`, the path is printed, inside the data volume), starts the new version (your `.env` lines,
  port, registry and extra compose files are kept) and waits for it to become healthy. When the new version was never
  started, for example because a download failed, the old one keeps running with all its data; run the same command
  again. When it started and does not become healthy, the previous version is installed again (its `.env` and compose
  files from a local copy, its image is still here: no network needed), the backup restored and the master started.
  Settings › Updates & backups shows this line with the available release's tag.
- **Standalone:** downloads the release's bundle for this machine, checks its `.sha256`, then runs
  [`vibem self-update`](INSTALL-NATIVE.md#vibem-self-update): backup, the new release next to the old one in
  `/opt/vibemachine/releases/` (`current` switched, `previous` kept), units restarted, health check; a failure points
  `current` back, restores the backup and restarts the old release. Run it as root.
- **Nodes** keep their join settings (`.env`, `node.json`). A node never goes ahead of its master: it reads the
  master's version (`GET /api/v1/version`) and stops with a message when the target is newer; update the master first.
  `--force` skips that check and re-installs the version that already runs.

Exit codes: `0` updated (or nothing to do), `1` the update failed and the previous version runs (with the backup
restored if the new version had started), `2` failed (see the output; the backup path is printed), `3` refused, nothing changed (a node
ahead of its master, an image that cannot be pulled or moved during the update).

## Upgrading from the bundled Gitea

Releases after 0.5.0 no longer ship the `gitea` compose profile (services `gitea` and `gitea-init`, VM-1453): the
master's built-in git server is the bundled git host. An install that ran the profile keeps its repos:

- The update leaves the old Gitea alone. `docker compose up -d` (without `--remove-orphans`) keeps its container
  running as an orphan of the project, and its volumes (`<project>_vibem-gitea-data`, `<project>_vibem-gitea-token`)
  stay. The admin token is in the vault already (`GITEA_ADMIN_TOKEN`).
- On its first start without the profile the master turns the `gitea` git provider into an added, external Gitea with
  the same URL (`http://gitea:3000`), owner and token secret. Projects on it and the default provider stay as they
  were; Integrations › Git shows it.
- Keep Gitea: give it a home of its own, so a `docker compose down` cannot take its network away — stop the orphan
  (`docker stop <project>-gitea-1`), start Gitea from the same data volume as a container or compose project of your
  own with a memory limit and a published port, and set the provider's URL to that address in
  Integrations › Git (or `vibem git provider set gitea --url http://<host>:<port>`).
- Or move to the built-in server: for each project push its repos to the built-in server, point their remotes there
  (`vibem repo set <repo> --remote …`), then `vibem project move-git <project> --to builtin` (`--dry-run` first)
  or "Move to another provider…" on the project's Repos & Git settings;
  make it the default with `vibem git provider default builtin`. When no project uses `gitea` any more, remove the
  provider, the container (`docker rm -f <project>-gitea-1`) and, after a backup, its volumes.

## Moving to a new install

A fresh install (another machine, or the same one after a new OS) starts empty. A full backup
([`OPERATIONS.md`](OPERATIONS.md)) restores only as a whole master; to start clean and take projects and secrets
along, export them on the old master and import them on the new one (owner token: `vibem login`):

1. **Projects** (old master), one archive each, with the history of the repos the built-in git hosts:
   `vibem project export <project> --repos -o <project>.vibem-project.json.gz`. External repos (GitHub, your own
   Gitea, …) are not bundled; import connects them again by their remote. The global controller's workspace too:
   `vibem project export global-controller --repos -o global-controller.vibem-project.json.gz` (its import goes into
   the new master's global controller). Parts only: `--only settings,prompts` or `--skip history` (`--open-tasks`
   leaves finished tasks behind); `vibem project import <file> --into <project>` adds an archive to an existing
   project (its config merges, `--settings replace` replaces it; what it has already stays; `--dry-run` first).
2. **Secrets** (old master): `vibem secret export -o secrets.vibem-secrets` reads a passphrase (at least 12
   characters) from stdin (or `--passphrase-file`) and writes every vault secret — values and project scopes —
   encrypted with it (scrypt + AES-256-GCM; file mode 0600). Settings › Secrets › Export does the same in the browser.
   Without the passphrase the file shows nothing, not even the names. Keep the passphrase apart from the file; never
   attach the file to a task or paste it into a chat. The master's own generated keys (notification answer buttons,
   Web Push) stay behind: the new master makes new ones, so devices enable notifications again.
3. **New master**: install it as above, then import the projects first —
   `vibem project import <project>.vibem-project.json.gz` (`--dry-run` shows the plan) — so the secrets find them.
4. **Secrets** (new master): `vibem secret import secrets.vibem-secrets --dry-run` lists what would be created,
   which names exist already (skipped; `--replace` overwrites them) and which projects are missing (matched by slug;
   the secret is stored without them). Then the same without `--dry-run`. A project imported later: run the import
   again with `--replace` to scope its secrets. SSH deploy keys go to the project of the same slug, so the remotes keep
   working; one whose project is missing is left out until you import again after the project, and one the project has
   already generated here is kept unless you pass `--replace`. Do not run `vibem secret cleanup` before the settings
   import (step 5): until then nothing uses the imported secrets. Projects whose secrets are still missing say so on import.
5. **Settings** (old master → new master): `vibem settings export -o vibemachine.vibem-settings.json` carries the
   global config, integrations and AI accounts (secret names only), global prompts, skills, MCP servers, automations,
   schedules, pipelines and node settings. On the new master, after the secrets: `vibem settings import
   vibemachine.vibem-settings.json --dry-run`, then without `--dry-run`. Integrations restricted to projects arrive
   disabled until those projects exist; node settings wait for the node to join: run the same import again after the
   project imports and the node joins (what exists is kept). In the browser: Settings › Updates & backups, card Move to
   another master (expert mode), which shows the plan before it imports. `vibem integration test <name>` shows that an imported
   secret works.
6. **Projects on an external git provider** (a Gitea or GitHub integration): import links their repos by URL. With the
   integration of that name here (settings import first) they are connected at once; without it the project names
   the missing provider and its runs are held (inbox item "needs secrets"). Add the integration, then connect the
   repos: `vibem project move-git <project> --to <integration> --dry-run`, then without `--dry-run`. Resume such a
   project only after that.
7. Delete the secrets file when the new master runs.

Task notes, project pipelines (they arrive disabled: enable each with `vibem pipeline set <name> --enable` once its
secrets and targets are there) and waiting follow-ups travel in the archive. A project's archive must
stay below the import limit of 64 MiB: without `--transcripts` it is much smaller.

Both secret calls are owner-only (controllers and runs get 403) and recorded in the activity log by name
(`secret.exported`, `secret.imported`).

## Next steps

- More machines: [`INSTALL-NODE.md`](INSTALL-NODE.md).
- Upgrades, backups and restore, troubleshooting: [`OPERATIONS.md`](OPERATIONS.md).
- What is protected how: [`SECURITY.md`](SECURITY.md).
