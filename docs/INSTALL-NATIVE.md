# Native install (without Docker)

VibeMachine also installs as plain systemd services (SPEC §3.4): the master, a node, or both on one machine. Runs on
such a node use the `host` runtime (systemd transient units, weaker isolation than Docker) unless Docker is present
too. Requirements: Linux `amd64` or `arm64` with systemd and glibc 2.36 or newer (Debian 12, Ubuntu 22.04 or newer).
The release bundle carries its own Node.js 22; nothing else is installed.

## Bundle

A bundle per architecture, `vibemachine-<version>-linux-<arch>.tar.gz` with a `.sha256` next to it, is built from the
native `vibemachine` image of that architecture:

```sh
scripts/native-bundle.sh --image vibemachine:dev --out dist-native
```

## Install

```sh
sha256sum -c vibemachine-<version>-linux-<arch>.tar.gz.sha256
tar -xzf vibemachine-<version>-linux-<arch>.tar.gz
sudo ./vibemachine-<version>-linux-<arch>/install.sh                      # master + in-process node, port 3100
sudo ./vibemachine-<version>-linux-<arch>/install.sh --role master --port 3100
sudo ./vibemachine-<version>-linux-<arch>/install.sh --role node --master http://10.0.1.140:3100 --token <join token>
```

Options: `--role master+node|master|node` (default `master+node`), `--port` (master, default 3100), `--user <user>`
(the services' user, created as a system user when missing; default `root`), `--master/--token/--ca-sha256/--name`
(role `node`: join on the first install; an `https://` master needs the CA fingerprint printed with the join token),
`--no-start` (only install), and `--prefix`, `--data`, `--etc`, `--bin`, `--systemd-dir` to move the paths below.

| What | Where |
| --- | --- |
| App (current release, the previous one kept) | `/opt/vibemachine/releases/<version>`, `/opt/vibemachine/current`, `/opt/vibemachine/previous` |
| Master data (database, vault key, git repos, backups) | `/var/lib/vibemachine/master` |
| Node data (accounts, tools, workspaces, node token) | `/var/lib/vibemachine/node` |
| Settings (`VIBEM_*`, kept on upgrades) | `/etc/vibemachine/vibemachine.env`, `/etc/vibemachine/vibemachine-node.env` |
| Commands | `/usr/local/bin/vibem`, `vibem-master` (local admin with the master's settings), `vibem-node` |
| Services | `vibemachine-master.service`, `vibemachine-node.service` |

The first master start prints the one-time setup code: `journalctl -u vibemachine-master`. Change a setting in the
`.env` file, then `systemctl restart vibemachine-master` (or `vibemachine-node`).

## Upgrade

Run `install.sh` of the newer bundle (the role and user are read from the installed settings and units): the new
release becomes `current`, the previous one stays as `previous`, data and settings stay, and the services restart.
Back the master up first (`vibem backup --wait`). Going back by hand: `ln -sfn "$(readlink /opt/vibemachine/previous)"
/opt/vibemachine/current && systemctl restart vibemachine-master` — with the backup if migrations ran.
`vibem self-update` (download, checksum, swap, rollback on a failed health check) is task VM-583.

## Uninstall

```sh
sudo /opt/vibemachine/current/install.sh --uninstall          # data and settings stay
sudo /opt/vibemachine/current/install.sh --uninstall --purge  # also /var/lib/vibemachine and /etc/vibemachine
```

## Tests

`scripts/native-install-it.sh` installs a bundle in plain Debian containers: master healthy (its unit's command and
settings), a node with its own user joining and sending heartbeats, an upgrade keeping data, settings and the
previous release, and uninstall with and without `--purge`. Starting the units through systemd needs a systemd
machine (a test machine or a real one).
