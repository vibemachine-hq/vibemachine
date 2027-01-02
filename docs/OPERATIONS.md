# Operating VibeMachine

Upgrades, backups and restore, troubleshooting and removal of a Docker Compose install
([`INSTALL.md`](INSTALL.md)). The native install has its own commands ([`INSTALL-NATIVE.md`](INSTALL-NATIVE.md));
the concepts are the same. Commands assume the compose project `vibem` (`-p vibem`) and its master container
`vibem-master-1`; run them in the checkout you installed from, with the same environment (`.env`).

## Upgrade

VibeMachine is pre-1.0: the database, the API and the configuration may change between versions. Migrations ship with
each version and apply when the new master starts, but take a backup first.

The short way for an install.sh install: `curl -fsSL …/install.sh | sh -s -- --update` (backup, pinned image, health
check, automatic rollback; [`INSTALL.md`](INSTALL.md#updating)). On a nightly or release candidate add
`--channel prerelease`: without it the newest stable release is the target, and an older one is never installed.

By hand with the released images (`docker-compose.release.yml`, [`INSTALL.md`](INSTALL.md) §1), set the new tag and pull:

```sh
docker exec vibem-master-1 vibem backup --wait          # a backup in /data/backups (see below)
sed -i 's/^VIBEM_TAG=.*/VIBEM_TAG=v0.5.2/' .env         # the new release; fetch its two compose files too
docker compose -p vibem --profile master pull
docker compose -p vibem --profile master up -d
docker exec vibem-master-1 vibem doctor
```

From source:

```sh
docker exec vibem-master-1 vibem backup --wait          # a backup in /data/backups (see below)
git pull
docker build -t vibemachine-run:latest -f images/vibemachine-run/Dockerfile .   # the run image of this version
docker compose -p vibem --profile master up -d --build
docker exec vibem-master-1 vibem doctor
```

For the first upgrade to a build with VM-2013, let active runs finish first. Older masters kept Git grants only in
memory. Subsequent restarts preserve active runs' Git grants when the database and master key are retained.
A restart of a node agent (an update, a crash) keeps its Docker runs:
the new process re-adopts their containers and the runs finish normally, as long as the master still lists them
(it gives a node's runs up after it was unreachable for the grace, `VIBEM_NODE_LOST_AFTER_S`). Rebuild the run image with every upgrade: runs use the tools and helpers of the
version that built it. Nodes in containers are upgraded the same way on their machine
(`docker compose -p vibem-node --profile node up -d --build`), or from the master: the node's page › Update node (on a master that runs published images the node pulls the
same images and swaps its container; a master on a local build updates its nodes with the deploy scripts only). A master
accepts nodes one protocol version older; a node too old is cordoned with a "protocol mismatch" problem until it is
updated, which it does by itself when it follows the master (below).

Nodes follow a master on published images by themselves (node setting `maintenance.auto_update: follow_master`, the
default): after the master's version changes, each node is cordoned (no new runs), waits for its active runs, pulls the
master's images, swaps its container and is smoke-tested. Docker runs do not hold an update back: the restarted node
re-adopts their containers and they continue (the run log marks the restart; such a session takes no steer afterwards).
Only host runs, chat/controller sessions and runs with a browser session are waited for; a failed smoke restores the old container and opens one
inbox item ("Automatic update of <node> to <version> failed") with the job. That build is not tried again by itself:
update the node by hand to retry, or it tries with the next master version. A node whose update waits more than 2 h
for its runs shows "Behind the master". Set `maintenance.auto_update` to `off` on a node to update it only by hand
(`vibem node set <node> --set maintenance.auto_update=off`); a master built from source updates no node.

To go back, check out the previous version, rebuild and start it, and restore the backup taken before the upgrade:
a database migrated by a newer version is not supported by an older one.

### Knowing when to upgrade

The master never updates itself (owner decision 2026-12-11, VM-1582: no self-update pipeline, no Update now button,
no automatic install). It tells you when there is something to install (task VM-1334): it checks GHCR for a newer
release every 6 hours (Settings › Updates & backups; `updates.check`, `updates.channel` stable|prerelease,
`updates.interval_hours`; `vibem system update check` checks at once) and puts "VibeMachine vX.Y.Z" with its notes in
the Updates inbox item, together with the command that installs it:

- an install.sh install: its own line, `curl -fsSL …/install.sh | sudo sh -s -- --update --version vX.Y.Z` (backup
  first, the image pinned by digest, the previous version and the backup back when the new one is not healthy;
  [`INSTALL.md`](INSTALL.md));
- any other install: set the command once with `updates.command` (Settings › Updates & backups, or
  `vibem config set --global updates.command 'deploy.sh --tag {tag}'`); `{tag}` stands for the release's image tag.
  Without it the item points here.

Run the command on the host; take a backup first when your command does not. Nodes in containers follow the master
by themselves (above).

On the `prerelease` channel the master also offers nightlies: `X.Y.Z-nightly.YYYYMMDD` is the first pre-release of a
day, and a later one of the same day is `X.Y.Z-nightly.YYYYMMDD.N` (N = 1, 2, …; VM-1949). A `.N` nightly is newer
than that day's first and older than the next day's, so `--update --version 0.5.2-nightly.20261214.1` and
`--update --version nightly` (the newest nightly) work like any other version ([`RELEASING.md`](RELEASING.md)).

## Backups

The master backs itself up every 24 h into `/data/backups` inside its data volume and keeps the newest 7. Backups of
chosen parts (`vibem backup --only …`) are counted apart: they neither delay a scheduled backup nor push out older full
ones. Change that in
Settings › General › Storage and retention (`backups.interval_hours`, `backups.keep`, `backups.path`; [`CONFIG.md`](https://github.com/vibemachine-hq/vibemachine/releases/latest/download/CONFIG.md)).
A copy on the same volume does not survive the loss of the disk: mount another disk at the path you set in
`backups.path`, or copy the directories off the machine regularly.

```sh
docker exec vibem-master-1 vibem backup --wait    # one now, as a job
docker exec vibem-master-1 vibem backup ls        # the backups, newest first, and the settings
```

A backup is a directory `vibem-backup-<time>` holding the database (an online backup, safe next to a running master),
the vault key (unless you supply it as `VIBEM_MASTER_KEY_FILE` — then keep that file yourself), the internal CA and
TLS files, the built-in git repos, artifacts, transcripts and the in-process node's settings. It does not hold provider
credentials (they stay in each node's data directory), node workspaces or package caches.

## Restore

Restore into a stopped master; the command refuses a data volume that already holds state unless `--force`, which moves
that state to `/data/pre-restore-<time>/`:

```sh
docker compose -p vibem --profile master stop master
docker compose -p vibem --profile master run --rm --no-deps master \
  vibem-master restore /data/backups/vibem-backup-<time> --force
docker compose -p vibem --profile master start master
```

On a new machine: install as in [`INSTALL.md`](INSTALL.md) but do not open the setup; copy the backup directory into
the new data volume (for example `docker cp vibem-backup-<time> vibem-master-1:/data/backups/`), then run the three
commands above. Projects, tasks, memory, secrets, tokens, nodes and the built-in git repos come back; nodes reconnect
with their own tokens (the CA is part of the backup). Sign in to the provider accounts again on the master's node.

## Infrastructure migrations

Some upgrades rewrite records the platform itself depends on — git providers, the registry, notification channels and
accounts becoming integrations (SPEC §17.44.8). These run as **data migrations** marked `infrastructure` when the new
master starts, after the schema migrations, once each. A broken one could break the platform that has to ship the
fix, so they follow this procedure (task VM-858):

1. **Dry run on a copy of production.** Copy the production database and run the new version's pending data
   migrations on the copy; the command prints every record they would add (`+`), remove (`-`) and change (`~`), with
   encrypted secret values and hashes masked. Nothing is written to either file.

   ```sh
   docker exec vibem-master-1 vibem backup --wait                     # a consistent copy of production
   docker run --rm -v vibem_vibem-data:/data --memory 512m vibemachine:<new version> \
     vibem-master migrate --dry-run --db /data/backups/vibem-backup-<time>/vibemachine.db
   ```

   Read the diff: every source record must appear once, nothing unexpected may be removed. For
   `VM-819-integrations` (integrations): one `integrations` row per git provider except `none`, plus `builtin` and
   `webpush`, ntfy/Telegram when configured, `registry`/`registry-<slug>` for external registries and one per account
   (same id); `config` and `projects` change only under `integrations.roles`. For `VM-3179-git-hosts` (git hosts are
   integrations only): every row of `legacy_git_providers` goes away and its `integrations` row holds the same address,
   owner and token secret; projects and repos change only where a host's name did.
2. **Dev before prod.** Deploy the version to the dev instance first (its own data, e.g. a restored copy of a
   production backup) and check it: `vibem-master migrate status`, `vibem doctor`, then the affected pages and a run
   that merges, pushes an image and notifies.
3. **Backup first, automatically.** On start, before the first infrastructure migration, the master writes a full
   backup (like `vibem-master backup`, into `backups.path`) and records its path with the migration. When it cannot
   write one (disk full, path missing) the migration does not run and the master does not start: free space or fix
   `backups.path`, then start again. `vibem-master migrate status` lists what ran, with each backup. A fresh install
   (no project, account, added git provider or saved setting yet) has nothing to convert: the migration is recorded
   without a backup (`backup` empty in the status).
4. **Rollback.** If production misbehaves after the migration, stop the master and roll back to the backup taken
   before it; the current state moves to `/data/pre-restore-<time>/` (work done since the migration is in there, not
   lost):

   ```sh
   docker compose -p vibem --profile master stop master
   docker compose -p vibem --profile master run --rm --no-deps master vibem-master migrate rollback <id>
   docker compose -p vibem --profile master start master        # or start the previous version
   ```

   The rolled-back migration is **held**: the same version starts without applying it again, so you can keep running
   it while the fix is made. Once a fixed version is deployed, release it with `vibem-master migrate retry <id>` (or
   the new version ships it under a new id); the next start takes a new backup and applies it.

Old tables and settings are not dropped in the release that migrates them (`VM-3179-git-hosts` drops the git provider
table, which an earlier release migrated), so the previous version also works on the restored backup.

## Terminals

A project's Workbench opens shells in the browser. They keep running on their node when you leave the page.

- **Workspace**: a fresh checkout on a branch of its own, in the project's run image with its tools and secrets. When
  it ends, leftover changes are committed and the branch is merged; with the project setting `terminal.merge: manual`
  it is only pushed.
- **Run**: the container of a live run, read-only until you take the run over.
- **Container**: a running container of the project.
- **Node shell**: a shell on the node's host.

Opening and closing a terminal is recorded in Activity.

## Troubleshooting

Start with the self-test: `docker exec vibem-master-1 vibem doctor` (Settings › Diagnostics in the UI). Each failing
check says what to fix, and "Diagnose with controller" lets the global controller look into logs and propose a fix
plan. The master's own log is on the same page (Master log: level filter, live, download) and in `vibem system logs`; it
starts anew with the master, older lines are in `docker logs vibem-master-1`. When the master does not start at all, `docker compose -p vibem --profile master run --rm --no-deps master
vibem-master doctor` checks the data volume (disk, permissions, database, TLS) without a running master;
`--fix` repairs the data directory's permissions. A standalone install: `sudo -u vibemachine vibem-master doctor [--fix]`
(as the service user, else it reports the owner of the data as wrong) and `sudo journalctl -u vibemachine-master -n 100`.
install.sh prints these commands at its end, and the web UI's "Cannot reach the master" page and the sign-in card's
"Forgot the password?" show the ones for both kinds of install.

| Symptom | Cause and fix |
| --- | --- |
| No setup code in the log | The code is printed only while no owner password exists. Lost it: `docker compose -p vibem restart master` prints a new one, or set `VIBEM_SETUP_CODE` (12+ characters). |
| Owner password forgotten | `docker exec -it vibem-master-1 vibem-master reset-password` (standalone: `sudo -u vibemachine vibem-master reset-password`), type the new password and press Enter (signs out every browser session). `vibem-master token create`, run the same way, prints an owner token for the CLI and the API. |
| The container restarts, log says `EACCES` / permission denied on `/data` | The data volume belongs to another user: `vibem-master doctor --fix` (see above), or chown it to `VIBEM_UID:VIBEM_GID` as in [`INSTALL.md`](INSTALL.md). |
| Runs fail at start: image not found | The run image is missing on that node: build `vibemachine-run:latest` there ([`INSTALL.md`](INSTALL.md) step 3) or set `VIBEM_RUN_IMAGE`. The node page shows the run image state. |
| Node `master` shows "Docker unavailable" | The container cannot use the Docker socket: `VIBEM_DOCKER_GID` must be the socket's group (`stat -c %g /var/run/docker.sock`); recreate with `up -d`. |
| Runs cannot reach the master (`vibem` in a run fails to connect) | `VIBEM_RUN_MASTER_URL` is unset or `localhost`: set it to the machine's LAN address and recreate the master. |
| A node is `unreachable` | No heartbeat for 60 s. Check the node container (`docker logs vibem-node-node-1` on the node), its network path to the master and its clock; it reconnects on its own. Its runs end as `lost` after 10 minutes offline and their tasks go back to the queue. |
| "Node agent memory high" / heap warnings | The master or node container is near its memory limit: raise `VIBEM_MEM_LIMIT` (master) or `VIBEM_NODE_MEM_LIMIT` (node) and recreate the container when no runs are active. A live heap that keeps rising over hours on the node page is a leak: file a bug with the log. |
| Runs wait and never start | The scheduler is off (Settings), every node is cordoned or full, or the project is paused. The project page's state line says why. |
| Disk filling up | Settings › General › Storage and retention (how long the activity log, history, transcripts and deleted projects are kept; backups; Clean up now applies lower limits at once); the node page's Disk card (Resources tab) shows what uses the node's disk, and **Free disk space…** there lists what can go before it deletes anything (CLI: `vibem node gc <node>`); this also removes the images of earlier VibeMachine releases, the previous one only when nothing else but workspaces is left to free. `docker image prune` does not: it removes only images without a tag. **Docker leftovers** in the same dialog (`vibem node gc <node> --leftovers images,build_cache,containers,volumes`) lists what has no VibeMachine label, with sizes, and deletes only the kinds you pick. |

Logs: `docker compose -p vibem logs -f master` (the master and the in-process node), a run's transcript on its run
page, node agent logs on the node page (Node log) or `vibem node logs <node> -f`.

## Removing VibeMachine

An install.sh install: `curl -fsSL …/install.sh | sh -s -- --uninstall` stops and removes the containers and keeps the
data; `--uninstall --purge` also removes the data volumes and the install directory. By hand:

```sh
docker compose -p vibem --profile master down        # containers and network; data volumes stay
docker compose -p vibem --profile master down -v     # also the data volumes: projects, tasks, secrets, backups
rm -rf "$VIBEM_NODE_DATA_DIR"                        # the in-process node's accounts, workspaces and caches
docker image rm vibemachine:dev vibemachine-run:latest   # from source; released images: ghcr.io/vibemachine-hq/*
```

Run containers left behind (`docker ps -a --filter label=vibem.managed=true`) are removed by the node on its next
start; remove them by hand after an uninstall.
