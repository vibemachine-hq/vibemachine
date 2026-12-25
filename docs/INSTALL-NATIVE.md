# Standalone install (native, systemd or launchd services)

The recommended install: VibeMachine as plain systemd services from the release's bundle (SPEC §3.4), the master, a
node, or both on one machine; the Docker Compose install is in [`INSTALL.md`](INSTALL.md). Runs go into Docker
containers when Docker is there (the one line below installs it on Debian and Ubuntu); without Docker they use the
`host` runtime (systemd transient units, weaker isolation). Requirements: Linux `amd64` or `arm64` with systemd and
glibc 2.36 or newer, that of the Debian 12 image the bundle is cut from (Debian 12, Ubuntu 24.04 or newer). On macOS
the services are launchd jobs: see [macOS](#macos).
The release bundle carries its own Node.js 22 and the image's gitleaks (`<prefix>/current/bin/gitleaks`: the master
unit sets `VIBEM_GITLEAKS` to it for the mirror pre-push scan, VM-906; a `VIBEM_GITLEAKS` in `vibemachine.env` wins);
the units also set `VIBEM_RUN_IMAGE` to the release's run image (`ghcr.io/vibemachine-hq/vibemachine-run:vX.Y.Z`, a
nightly's own tag; VM-1848), which install.sh pulls before it starts them when Docker is there; `VIBEM_RUN_IMAGE` at
install time or in the settings file names another one.
It needs `git` (the built-in git provider and the runs' clones): install.sh installs it with the system's package
manager when it is missing (`apt-get`, `dnf`, `yum`, `zypper`, `apk`, `pacman`) or stops and names the command to run
(VM-1849); nothing else is installed. Projects that keep files in Git LFS also need `git-lfs` on their nodes: without it
the node refuses to push a run's branch that adds such files (VM-2410).

## One line (recommended)

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sudo sh -s -- --native
curl -fsSL …/install.sh | sudo sh -s -- --native --role node --master http://192.0.2.10:3100 --token <join token>
```

`install.sh --native` (task VM-1484) installs the latest release (`--version vX.Y.Z`, `X.Y.Z-nightly.YYYYMMDD[.N]` or
`nightly` for another): it downloads the release asset `vibemachine-<version>-linux-<arch>.tar.gz` and its `.sha256`,
refuses a bundle that does not match, and runs the bundle's `install.sh` below. `--role master` (the default) installs
`master+node`, `--role node` a node that joins (`--master`, `--token`, `--ca-sha256`, `--name` as printed by the
master's Nodes › Add node). `--port`, `--user`, `--allow-root-runs`, `--memory-max` and `--no-start` are passed on;
`--native --uninstall [--purge]` runs the installed release's uninstall.

Runs go into Docker containers when Docker is there: without it the one line installs Docker Engine (`apt-get install
docker.io` on Debian and Ubuntu) and says so; `--no-docker` skips that. On other distributions install Docker Engine
first. Without Docker runs need the host runtime (systemd transient units: weaker isolation), which starts units as
root, so it needs `--user root --allow-root-runs` (below); the installer says so. See
[Without Docker](#without-docker).

Every GitHub release and nightly pre-release since v0.5.1 carries the bundles for amd64 and arm64 (their checksums
also in `SHA256SUMS`); `.github/workflows/images.yml` cuts them from the published image (`scripts/release-bundles.sh`).

## Bundle

A bundle per architecture, `vibemachine-<version>-linux-<arch>.tar.gz` with a `.sha256` next to it, is built from the
native `vibemachine` image of that architecture:

```sh
scripts/native-bundle.sh --image vibemachine:dev --out dist-native
```

The image must carry `/usr/local/bin/gitleaks` (images built since VM-869); the script refuses an older one.
`<version>` is the image's build identity (`0.4.0+3ecb144f`: its version label, else the build stamp it carries), the
same build its master and nodes report; `--version` overrides it.

## Install by hand

```sh
sha256sum -c vibemachine-<version>-linux-<arch>.tar.gz.sha256
tar -xzf vibemachine-<version>-linux-<arch>.tar.gz
sudo ./vibemachine-<version>-linux-<arch>/install.sh                      # master + in-process node, port 3100
sudo ./vibemachine-<version>-linux-<arch>/install.sh --role master --port 3100
sudo ./vibemachine-<version>-linux-<arch>/install.sh --role node --master http://192.0.2.10:3100 --token <join token>
```

Options: `--role master+node|master|node` (default `master+node`), `--port` (master, default 3100), `--user <user>`
(the services' user, created as a system user when missing; default `vibemachine`, VM-1665), `--allow-root-runs`
(see *Service user*), `--master/--token/--ca-sha256/--name`
(role `node`: join on the first install; an `https://` master needs the CA fingerprint printed with the join token),
`--memory-max <size>` (the unit's systemd `MemoryMax`: `1536M`, `2G`, `50%` or `infinity`; default `1G` for the
master with its in-process node, `512M` for a node; kept on upgrades and self-updates; Node sizes its heap from it, and
runs are not counted: Docker containers and host-runtime runs have cgroups of their own), `--no-start` (only install),
and `--prefix`, `--data`, `--etc`, `--bin`, `--systemd-dir` to move the paths below.

| What | Where |
| --- | --- |
| App (current release, the previous one kept) | `/opt/vibemachine/releases/<version>`, `/opt/vibemachine/current`, `/opt/vibemachine/previous` |
| Master data (database, vault key, git repos, backups) | `/var/lib/vibemachine/master` |
| Node data (accounts, tools, workspaces, node token) | `/var/lib/vibemachine/node` |
| Settings (`VIBEM_*`, kept on upgrades) | `/etc/vibemachine/vibemachine.env`, `/etc/vibemachine/vibemachine-node.env` |
| Commands | `/usr/local/bin/vibem`, `vibem-master` (local admin with the master's settings), `vibem-node` |
| Services | `vibemachine-master.service`, `vibemachine-node.service` |

### The master's address for run containers

The installer writes `VIBEM_RUN_MASTER_URL=http://<this machine's LAN address>:<port>` into `vibemachine.env` (VM-2906):
run containers and other nodes reach the master and its built-in git there, as `127.0.0.1` in a container is the
container itself. An upgrade adds it to an older install, and the master then moves repos of the built-in git that were
stored with a loopback address to it at its next start. A value that is there is kept: change it and restart the master
when the machine's address changes (better: give the machine a fixed address), or set the variable for `install.sh` to
choose another one at the first install. It is not written when `VIBEM_HOST` names one address (the master uses that
one), nor on a Mac without a running Docker, where host runs use `127.0.0.1`; run `install.sh` again after Docker is
there.

### Without Docker

```sh
curl -fsSL …/install.sh | sudo sh -s -- --native --no-docker --user root --allow-root-runs
```

A Linux machine without Docker runs sessions on the `host` runtime only, so set it for the project: `runtime.dev`,
`runtime.test` and `runtime.merge` = `host` (VM-2711), or once in the global settings, which the global controller
follows too (controllers and chats use `runtime.dev`).

- **Run user:** the sessions run as the system user `vibem`, never as root. `install.sh` creates it with
  `--allow-root-runs` and `--uninstall --purge` removes it; `VIBEM_HOST_RUN_USER` in the settings file names another one.
- **Tools:** Claude Code, Codex and the other tools are installed on the machine itself, into
  `/var/lib/vibemachine/node/tools`, with the npm the bundle carries; nothing goes into the system. The sessions also get
  the bundle's Node.js, after the machine's own one. As soon as Docker is there, installs use the run image again.
- **Browsers:** Playwright's Chromium needs system libraries that a server usually lacks. Its install then fails and
  names the missing library and the command that installs them, for example
  `sudo env PATH="/opt/vibemachine/current/node/bin:$PATH" npm exec --yes -- playwright@<version> install-deps`
  (Debian and Ubuntu). Runs that use no browser do not need it.
- **MCP servers from PyPI** (`uvx`) need `uv`: put its binary into `/usr/local/bin`.
- **Not without Docker:** what runs in containers of its own, such as browser sessions, Nix packages, the sign-in to an
  account from the web UI and the format check after a CLI update (skipped). Use an account with an API key or a token.

### Service user

A new install runs its services as the system user `vibemachine` (VM-1665): `useradd --system` (BusyBox `adduser -S`
on Alpine), home `/var/lib/vibemachine`, no login shell. Root is used only by `install.sh` itself (files, units, the
user). When Docker is installed the user joins the `docker` group, so its runs go into containers; Docker installed
later needs `install.sh` run again (it adds the group then). The host runtime starts systemd units and needs root
services, so a `vibemachine` install has none. `--user root` installs write `VIBEM_HOST_RUNTIME=off` into the
settings: root services start no host-runtime runs unless `--allow-root-runs` (on a first install or an upgrade; it
removes that line and creates the run user `vibem`), for a machine without Docker where weaker isolation is accepted.

Upgrades keep the install's user (`install.conf`): an install made as `root` before VM-1665 stays `root` with its host
runtime as it was. To move it to the system user, run the newer bundle's `install.sh --user vibemachine` (or `--native
--user vibemachine` through the one line): the user is created, `/var/lib/vibemachine/master` and `…/node` are
chowned to it, its group may read the settings files, the units get `User=vibemachine`. Docker runs need the `docker` group (added when Docker is there);
host-runtime runs stop, as a service user cannot start them.

The installer prints the master's address and its one-time setup code; later: `journalctl -u vibemachine-master | grep
'Setup code:'`. Then go on with [First-run setup](INSTALL.md#5-first-run-setup). Change a setting in the settings
file (`/etc/vibemachine/vibemachine.env` or `vibemachine-node.env`), then `systemctl restart vibemachine-master` (or
`vibemachine-node`).

## Upgrade

The one line updates in place: `curl -fsSL …/install.sh | sudo sh -s -- --update [--version vX.Y.Z | --channel
prerelease]` downloads the release's bundle, checks its `.sha256` and runs `vibem self-update` with it (below; a node
never goes ahead of its master, [`INSTALL.md`](INSTALL.md#updating)). By hand: run `install.sh` of the newer bundle (the role and user are read from the installed settings: `install.conf`, else the role's own unit): the new
release becomes `current`, the previous one stays as `previous`, data and settings stay, and the services restart. It
waits up to 3 minutes for the master (`VIBEM_INSTALL_HEALTH_TIMEOUT=<seconds>` changes that).
Back the master up first (`vibem backup --wait`). Going back by hand: `ln -sfn "$(readlink /opt/vibemachine/previous)"
/opt/vibemachine/current && systemctl restart vibemachine-master` — with the backup if migrations ran.

### `vibem self-update`

```sh
sudo vibem self-update --to https://downloads.example.com/vibemachine-<version>-linux-<arch>.tar.gz
sudo vibem self-update --to ./vibemachine-<version>-linux-<arch>.tar.gz [--sha256 <hex>]
sudo vibem self-update [--version <version>]      # a bundle the master serves
```

**Bundles from the master.** Put the bundles of every architecture you run with their `.sha256` files into the
master's bundle directory, `VIBEM_NATIVE_BUNDLE_DIR` in `/etc/vibemachine/vibemachine.env` (default
`/var/lib/vibemachine/master/bundles`; readable by the master's service user). Without `--to`, `vibem self-update` on
the master machine takes the newest bundle of its architecture from there (nothing newer than the running release:
up to date); on a node it asks the master (`GET /api/v1/native-bundles` with the node token of `node.json`, the
master's CA pinned) and installs the bundle of the master's own build, else the newest one. `--version` picks one.
Update the master first, then the nodes: a node follows the master's build.

It does the upgrade above and checks the result: the bundle (URL or file) is downloaded into
`/opt/vibemachine/releases/.update-*` and its sha256 compared with `--sha256` or the `.sha256` file next to it (no
checksum, no update); VERSION and ARCH are checked; a master (roles `master`, `master+node`) is backed up with
`vibem-master backup`; the new bundle's `install.sh` switches `current`, keeps the running release as `previous` and
restarts the units; then it waits up to `--health-timeout` seconds (default 120, at most 3600; raise it when the first
start of a release migrates a large database) for the services: the master's
`/api/v1/health` on its configured port, a node's health file written by an agent started after the restart and
connected to the master. When that fails, `current` goes back to the old release, the failed release is removed,
`previous` points at the release before the old one again (it is set aside during the update, so a second step back
still works),
`install.conf` is restored (its `VIBEM_INSTALL_VERSION` names the old release again), so are the unit files (they name
the release's run image), and the units restart on the old one (exit 1, status `rolled_back`; `rollback_failed` with the backup's path when the old
release is not healthy either — restore it with `vibem-master restore`). Paths come from
`/etc/vibemachine/install.conf` (written by `install.sh`). `--no-restart` only installs (no restart, health check or
rollback), `--force` reinstalls the running version, `--no-backup` skips the backup, `--json` prints the result.
Drain a node with runs first (`vibem node drain <name> --wait 1800`: no new runs, it waits for the active ones to end; add `--finish` to have each running run finish its current task and end instead of working on): the restart ends its sessions.

## macOS

On a Mac (Apple Silicon or Intel, task VM-2168) `--native` installs the release's darwin bundle
(`vibemachine-<version>-darwin-arm64|amd64.tar.gz`, built on macOS from the same commit, with its own Node.js 22 and
gitleaks) as launchd services instead of systemd units. Without `--native`, install.sh runs VibeMachine in Docker
Desktop, OrbStack or Colima ([`INSTALL.md`](INSTALL.md#macos)); that stays the default. Use `--native` when runs
should work on the Mac itself, e.g. Xcode and iOS builds.

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh -s -- --native
curl -fsSL …/install.sh | sudo sh -s -- --native     # system services running as the hidden user vibemachine
```

- **Without root (recommended on a Mac you work on):** LaunchAgents of your user. Everything lives in
  `~/Library/VibeMachine-native` (`app/` with `current` and `previous`, `data/`, `etc/` with the settings and
  `install.conf`, `bin/` with `vibem`, `vibem-master`, `vibem-node`: add it to your `PATH`), the jobs
  `com.vibemachine.master` / `com.vibemachine.node` are in `~/Library/LaunchAgents` and run in your login session
  (`gui/<uid>`). They start at login, not at boot.
- **Without root over SSH, nobody logged in on the Mac:** the jobs go into `user/<uid>` with `LimitLoadToSessionType`
  `Background` (launchd refuses them there otherwise). They keep running after the SSH session ends, and later updates
  leave them in that domain. Whether they come back by themselves after a restart of the Mac has not been checked: for
  a Mac nobody logs in to, install with sudo (starts at boot). To move the jobs into your login session, log in, then
  run `install.sh --uninstall --native` (keeps the data) and install again.
- **With sudo:** LaunchDaemons in `/Library/LaunchDaemons` (domain `system`, start at boot) running as the hidden
  system user `vibemachine` (created with `dscl`, id below 500) or `--user <existing user>`; paths as on Linux
  (`/opt/vibemachine`, `/var/lib/vibemachine`, `/etc/vibemachine`, `/usr/local/bin`). `--user root --allow-root-runs`
  creates the host-run user `vibem`.
- **Logs:** `<data>/logs/vibemachine-master.log` and `vibemachine-node.log` (no journal); a new master's one-time
  setup code is printed by install.sh and stays in that log. `KeepAlive` restarts a service that fails.
- **Docker for container runs:** Docker Desktop's and OrbStack's sockets belong to the logged-in user, so the
  LaunchDaemon user `vibemachine` cannot use them: for container runs install without root (LaunchAgents run as you).
  Colima's socket is found through the docker context and passed as `DOCKER_HOST`. Without a reachable Docker, runs
  use the `host` runtime: they run directly on the Mac as a process group, and what macOS cannot enforce (memory,
  CPU and process limits without cgroups, no `NoNewPrivileges`, the shared network, mapped paths) is listed on every
  run and on the node's System card (VM-2167, [`DECISIONS.md`](DECISIONS.md)). Docker is never installed by install.sh.
- **git** comes from the Xcode Command Line Tools (`xcode-select --install`); `--memory-max` does not apply (launchd
  has no memory cap) and is ignored with a note.
- **Update:** `install.sh --update --native` (with sudo for LaunchDaemons, without for LaunchAgents) downloads the
  darwin bundle, checks its `.sha256` and runs `vibem self-update --to <bundle>`: backup, switch, a restart with
  `launchctl kickstart -k`, health check and rollback as on Linux. The master serves Linux bundles only, so
  `vibem self-update` without `--to` is refused on a Mac.
- **Uninstall:** `install.sh --uninstall --native [--purge]` (sudo for LaunchDaemons) boots the jobs out and removes
  the plists, the app and the commands; `--purge` also removes data, settings and the users the install created.

Checked by the `Native bundle darwin` jobs of `.github/workflows/images.yml` on GitHub's `macos-15` (arm64) and
`macos-15-intel` (amd64) runners: `scripts/native-bundle-darwin.sh` builds the bundle there and
`scripts/native-macos-it.sh` installs it as LaunchAgents (healthy master, `--update` to a second version through
`vibem self-update`, `--uninstall --purge`) and as LaunchDaemons running as `vibemachine` (removed with its user).
On Linux, `scripts/native-macos-check.sh` and `scripts/install-macos-check.sh` cover the macOS paths of both
installers with stand-ins for `launchctl`, `dscl` and the other macOS commands.

## Moving to a new install

Projects and secrets move the same way for Docker and native installs: project exports with `--repos` and an
encrypted secrets file (`vibem secret export|import`), see [`INSTALL.md`](INSTALL.md#moving-to-a-new-install).

## Uninstall

```sh
sudo /opt/vibemachine/current/install.sh --uninstall          # data and settings stay
sudo /opt/vibemachine/current/install.sh --uninstall --purge  # also /var/lib/vibemachine, /etc/vibemachine and the --user it created
```

The paths are the ones the install was made with (`install.conf`), also when they were moved; an option such as `--data`
overrides one. With the settings, the commands and the services all moved, add `--etc <dir>`. Services and commands of another install in
the same directories stay, named in the output, and with `--purge` so do the system users they need. After an `--uninstall`
without `--purge` the paths stay in `/etc/vibemachine/uninstalled.conf`, so a bundle's `install.sh --uninstall --purge`
still finds the data. A new install on that data keeps its user, and a later `--purge` still removes the users the first
install created. Sessions of the host runtime that still run are stopped (10 s to end, then killed), with and
without `--purge`; on macOS only a process group that is provably the session's, any other is named. The containers of
this machine's node are stopped too (they carry its id as the label `vibem.node`), and `--purge` removes them. Other
running containers with VibeMachine's label, for example another install's, go on and the output says how to list them:
`docker ps -a --filter label=vibem.managed=true`. Only what VibeMachine made is removed: a directory that holds other files stays and is named.

## Tests

`scripts/native-install-it.sh` installs a bundle in plain Debian containers: master healthy (its unit's command and
settings), a node with its own user installed through the one line (`install.sh --native` from a release directory,
a bundle with a wrong checksum refused first, VM-1484) joining and sending heartbeats, an upgrade keeping data, settings and the
previous release, `vibem self-update` of the master (from a URL, with a backup; then from its bundle directory) and of
the node (from a file; then from the master with its node token), a
refused checksum, rollbacks of a release whose master and node entry points exit at once, and uninstall with and
without `--purge`. The units are started by a test-only `systemctl` stand-in (`scripts/native-systemctl-shim.sh`,
the unit's `ExecStart` with its `EnvironmentFile` as its `User`); real systemd needs a systemd machine (a test machine
or a real one). The bundle carries this tree's build (`pnpm build` first).

Checked once on real systemd (task VM-20, a `vibem test-machine`, Debian 12 amd64): `master+node` install enabled and
started by systemd and healthy, a node-only install (`--user vibemachine`, its own prefix/data/etc) joined and ready,
`vibem self-update` of both with `systemctl restart`, rollbacks of a broken release, uninstall keeping data and a
reinstall finding it. The check found the node's user flipping to root on upgrades when another role's unit sat in the
same unit dir (fixed: `install.conf` decides).
