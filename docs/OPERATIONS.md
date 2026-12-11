# Operating VibeMachine

Upgrades, backups and restore, troubleshooting and removal of a Docker Compose install
([`INSTALL.md`](INSTALL.md)). The native install has its own commands ([`INSTALL-NATIVE.md`](INSTALL-NATIVE.md));
the concepts are the same. Commands assume the compose project `vibem` (`-p vibem`) and its master container
`vibem-master-1`; run them in the checkout you installed from, with the same environment (`.env`).

## Upgrade

VibeMachine is pre-1.0: the database, the API and the configuration may change between versions. Migrations ship with
each version and apply when the new master starts, but take a backup first.

The short way for an install.sh install: `curl -fsSL …/install.sh | sh -s -- --update` (backup, pinned image, health
check, automatic rollback; [`INSTALL.md`](INSTALL.md#updating)).

By hand with the released images (`docker-compose.release.yml`, [`INSTALL.md`](INSTALL.md) §1), set the new tag and pull:

```sh
docker exec vibem-master-1 vibem backup --wait          # a backup in /data/backups (see below)
sed -i 's/^VIBEM_TAG=.*/VIBEM_TAG=v0.5.1/' .env         # the new release; fetch its two compose files too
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

Upgrade when no runs are active (or accept that active runs end as `lost`; their tasks go back to the queue and their
work branches are salvaged by the node). Rebuild the run image with every upgrade: runs use the tools and helpers of the
version that built it. Nodes in containers are upgraded the same way on their machine
(`docker compose -p vibem-node --profile node up -d --build`), or from the master: the node's page › Update node (on a master that runs published images the node pulls the
same images and swaps its container; a master on a local build updates its nodes with the deploy scripts only). A master
accepts nodes one protocol version older; a node too old is cordoned with a "protocol mismatch" problem until it is
updated.

Nodes follow a master on published images by themselves (node setting `maintenance.auto_update: follow_master`, the
default): after the master's version changes, each node is cordoned (no new runs), waits for its active runs, pulls the
master's images, swaps its container and is smoke-tested; a failed smoke restores the old container and opens one
inbox item ("Automatic update of <node> to <version> failed") with the job. That build is not tried again by itself:
update the node by hand to retry, or it tries with the next master version. A node whose update waits more than 2 h
for its runs shows "Behind the master". Set `maintenance.auto_update` to `off` on a node to update it only by hand
(`vibem node set <node> --set maintenance.auto_update=off`); a master built from source updates no node.

To go back, check out the previous version, rebuild and start it, and restore the backup taken before the upgrade:
a database migrated by a newer version is not supported by an older one.

### Upgrade through a pipeline

**Installed with install.sh?** Then there is nothing to set up (task VM-1345): the master creates a global
`self-update` pipeline at its first start whose steps work on its own install through the Docker socket — a backup,
the release's `install.sh --version <tag>` in a helper container (`docker:27-cli`, pulled once), a health check, and a
rollback to the backup and the previous version when the new one does not become healthy. Settings › Updates & backups
› **Update now** runs it; so does `vibem system update apply`. The steps below are for other installs (SSH to the host).

The same upgrade as a pipeline (task VM-1025), so an update is one button with a backup first, a health and smoke
check after and an automatic rollback: [`docs/pipelines/self-update.yaml`](pipelines/self-update.yaml) runs
[`scripts/self-update.sh`](../scripts/self-update.sh) on the master's host over SSH.

1. On the host: a user that may run `docker` (and `docker compose`) with an SSH key for the master; the script from
   this repo at a fixed path (`SELF_UPDATE_SCRIPT`).
2. In the vault (global, owner only): `SELF_UPDATE_SSH_KEY` (the SSH key; a controller's secret window can generate the pair)
   and `SELF_UPDATE_TOKEN` (an owner API token, `vibem token create`, for the backup).
3. Edit the template's host, user, URLs and vars (`SELF_UPDATE_CONTAINER`, `SELF_UPDATE_URL`,
   `SELF_UPDATE_PULL_IMAGE`: a registry image per tag, or empty for an image built on the host), then
   `vibem pipeline add -f self-update.yaml --global` and `vibem pipeline test self-update --global --var TAG=<tag>`.
4. Update: `vibem pipeline run self-update --global --var TAG=<tag>` (or Run on the Pipelines page). Approval is on:
   the run waits for the owner's card unless the owner starts it.
5. Or let the master tell you (task VM-1334): it checks GHCR for a newer release every 6 hours (Settings › Updates &
   backups; `updates.check`, `updates.channel` stable|prerelease, `updates.interval_hours`) and puts "VibeMachine vX.Y.Z" in
   the Updates inbox item. **Update now** there (or `vibem system update apply`) runs this pipeline with that tag and
   its image digest (`DIGEST`: the pull is pinned to the image the check found, VM-62);
   `vibem system update check` checks at once. Nothing updates by itself unless `updates.auto_apply` is on.

What it does: `backup` (through the API, waits for the job); `update` records the running tag and starts the update
detached (pull, `docker compose up -d` with `VIBEM_TAG=<tag>`, then the container's health check must pass within
`SELF_UPDATE_HEALTH_TIMEOUT`, 180 s); the master restarts here, and the `wait` step (marked
`resume_after_restart`) continues on the new master. An unhealthy start rolls back by itself: the backup goes back
(`vibem-master restore --force`; an older version cannot read a database a newer one migrated) and the previous tag
starts. A failed `health` or `web` check after a healthy start runs the `restore` rollback step, which does the same.
The state and the log of each update are in `/var/tmp/vibem-self-update/<pipeline run>/` on the host.
`SELF_UPDATE_UPDATE_CMD` and `SELF_UPDATE_ROLLBACK_CMD` replace the pull/compose and restore commands for an
installation that builds its own images. Nodes in containers update from the master as before (the node's page ›
Update node).

## Backups

The master backs itself up every 24 h into `/data/backups` inside its data volume and keeps the newest 7. Change that in
Settings › History and cleanup (`backups.interval_hours`, `backups.keep`, `backups.path`; [`CONFIG.md`](CONFIG.md)).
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
   (same id); `config` and `projects` change only under `integrations.roles`; no legacy table loses a row.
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

Old tables and settings are not dropped in the release that migrates them, so the previous version also works on the
restored backup.

## Troubleshooting

Start with the self-test: `docker exec vibem-master-1 vibem doctor` (Settings › Diagnostics in the UI). Each failing
check says what to fix, and "Diagnose with controller" lets the global controller look into logs and propose a fix
plan. When the master does not start at all, `docker compose -p vibem --profile master run --rm --no-deps master
vibem-master doctor` checks the data volume (disk, permissions, database, TLS) without a running master;
`--fix` repairs the data directory's permissions.

| Symptom | Cause and fix |
| --- | --- |
| No setup code in the log | The code is printed only while no owner password exists. Lost it: `docker compose -p vibem restart master` prints a new one, or set `VIBEM_SETUP_CODE` (12+ characters). |
| Owner password forgotten | `docker exec -i vibem-master-1 vibem-master reset-password` and type the new password (signs out every browser session). |
| The container restarts, log says `EACCES` / permission denied on `/data` | The data volume belongs to another user: `vibem-master doctor --fix` (see above), or chown it to `VIBEM_UID:VIBEM_GID` as in [`INSTALL.md`](INSTALL.md). |
| Runs fail at start: image not found | The run image is missing on that node: build `vibemachine-run:latest` there ([`INSTALL.md`](INSTALL.md) step 3) or set `VIBEM_RUN_IMAGE`. The node page shows the run image state. |
| Node `master` shows "Docker unavailable" | The container cannot use the Docker socket: `VIBEM_DOCKER_GID` must be the socket's group (`stat -c %g /var/run/docker.sock`); recreate with `up -d`. |
| Runs cannot reach the master (`vibem` in a run fails to connect) | `VIBEM_RUN_MASTER_URL` is unset or `localhost`: set it to the machine's LAN address and recreate the master. |
| A node is `unreachable` | No heartbeat for 60 s. Check the node container (`docker logs vibem-node-node-1` on the node), its network path to the master and its clock; it reconnects on its own. Its runs end as `lost` after 10 minutes offline and their tasks go back to the queue. |
| "Node agent memory high" / heap warnings | The master or node container is near its memory limit: raise `VIBEM_MEM_LIMIT` (master) or `VIBEM_NODE_MEM_LIMIT` (node) and recreate the container when no runs are active. A live heap that keeps rising over hours on the node page is a leak: file a bug with the log. |
| Runs wait and never start | The scheduler is off (Settings), every node is cordoned or full, or the project is paused. The project page's state line says why. |
| Disk filling up | Settings › History and cleanup (retention of transcripts, artifacts, backups); the node page's Disk card shows what uses the node's disk; old images: `docker image prune`. |

Logs: `docker compose -p vibem logs -f master` (the master and the in-process node), a run's transcript on its run
page, node agent logs on the node page (Logs) or `vibem node logs <node> -f`.

## Removing VibeMachine

```sh
docker compose -p vibem --profile master down        # containers and network; data volumes stay
docker compose -p vibem --profile master down -v     # also the data volumes: projects, tasks, secrets, backups
rm -rf "$VIBEM_NODE_DATA_DIR"                        # the in-process node's accounts, workspaces and caches
docker image rm vibemachine:dev vibemachine-run:latest
```

Run containers left behind (`docker ps -a --filter label=vibem.managed=true`) are removed by the node on its next
start; remove them by hand after an uninstall.
