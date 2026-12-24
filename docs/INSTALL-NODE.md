# Adding a node

A node is a machine that runs agent sessions for the master: another Pi, an x86 PC, a server on the LAN or behind a
VPN. It runs the same `vibemachine` image in the `node` role and keeps one outgoing connection to the master (no ports
to open on the node). This page covers the Docker install; the standalone install (systemd services, runs in Docker
containers) is the same line with `--native` (below, and [`INSTALL-NATIVE.md`](INSTALL-NATIVE.md)).

## One line

On the master: **Nodes › Add node › Manual**, or with the CLI (on the master, or any machine with `vibem` pointed at
it):

```sh
vibem node token create --name x86
```

It creates a single-use join token (1 hour by default) and prints the line for the node. When the master runs a
published release (installed with `install.sh` or the release compose, `ghcr.io/vibemachine-hq/vibemachine:<tag>`),
that is one line with the master's own version:

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | \
  sh -s -- --role node --version v0.5.2 --master https://192.0.2.10:3100 --token <token> --ca-sha256 sha256:3f…
```

On the node (Docker 23+ with Compose 2.24+, `amd64` or `arm64`) it installs into `/opt/vibemachine-node`: the release's
compose files and a `.env` (master URL, join token, CA pin, the node name — `--name`, default the host name), pulls
`ghcr.io/vibemachine-hq/vibemachine:<version>` and the run image `ghcr.io/vibemachine-hq/vibemachine-run:<version>`
(multi-arch: the node's architecture is picked by Docker), starts the node and waits until it is connected to the
master. The first start joins (the node token is kept in the `vibem-node-data` volume; the join token is used up),
later starts just connect. `vibem node ls` on the master shows the node as `ready` within a few seconds, with its CPU,
RAM, disk, temperature and installed CLIs from the first heartbeat. Manage it with
`cd /opt/vibemachine-node && docker compose ps|logs -f node`; `install.sh --role node --uninstall [--purge]` removes it.

On a Mac (Apple Silicon or Intel, VM-2165) the same line installs the node into `~/Library/VibeMachine-node`, as your
user, in the VM of Docker Desktop, OrbStack or Colima; its capacity is that VM's memory and CPUs. See
[`INSTALL.md` › macOS](INSTALL.md#macos) for file sharing, start on login and sleep.

Standalone instead (VM-1484): the same line as root with `--native` installs the release's bundle as the systemd
service `vibemachine-node` (runs in Docker containers; Docker Engine is installed on Debian and Ubuntu unless
`--no-docker`), see [`INSTALL-NATIVE.md`](INSTALL-NATIVE.md):

```sh
curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | \
  sudo sh -s -- --native --role node --version v0.5.2 --master https://192.0.2.10:3100 --token <token> --ca-sha256 sha256:3f…
```

A master built from source (no published image) prints the `vibem-node join` line and the compose command for a
checkout of this repository instead (the image builds natively for the node's architecture — `arm64` on a Pi, `amd64`
on a PC):

```sh
sudo install -d -o 1000 -g 1000 /var/lib/vibemachine/node   # the node data dir (see below)
export VIBEM_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
VIBEM_MASTER_URL=https://192.0.2.10:3100 VIBEM_JOIN_TOKEN=<token> VIBEM_JOIN_CA_SHA256=sha256:3f… \
  docker compose -p vibem-node --profile node up -d --build
```

## Images and versions

A node runs the master's version. With a master on published images:

- **Runs** start on the master's run image `ghcr.io/vibemachine-hq/vibemachine-run:<version>`. A node pulls it from
  GHCR. Without it the run starts on the node's own run image and the run log says why.
- **Updates**: after the master moved to a new release, *Update node* on the node's page (`vibem node update <node>`)
  moves the node to the master's published image — nothing to build, nothing in the registry needed. With the node's
  auto-update channel (`maintenance.auto_update`: `stable` or `latest`) the node does that by itself while idle in its
  window. A node left on another version shows the problem **Behind the master** on the Nodes page and in
  `vibem node show`, with why it is not updated (e.g. auto-update off) and how. On the node itself,
  `curl -fsSL …/install.sh | sudo sh -s -- --update` updates a Docker or standalone node in place, keeping its join
  settings; it refuses a version newer than its master's ([`INSTALL.md`](INSTALL.md#updating)).

A master built from source (a local build) updates no node: *Update node* answers that nodes are updated with the
deploy scripts, and nothing is built on nodes.

## Optional: foreign-architecture test containers (QEMU binfmt)

Recommended (on by default for provisioned nodes, task VM-509): with QEMU user emulation registered on the host, runs
on this node can test `--platform linux/amd64` containers on an arm64 machine (and `linux/arm64` on amd64). It is for
**test containers only**: production, run and node images stay native (CLAUDE.md rule 4), and runs never register
binfmt themselves. One command on the host, per distribution:

| Distribution | Command |
|---|---|
| Debian 13+, Ubuntu 24.04+ | `sudo apt-get install -y qemu-user-binfmt` |
| Older Debian/Ubuntu | `sudo apt-get install -y qemu-user-static` |
| Fedora, RHEL (dnf) | `sudo dnf install -y qemu-user-static && sudo systemctl restart systemd-binfmt` |
| Alpine (apk) | `sudo apk add qemu-openrc qemu-x86_64 qemu-aarch64 && sudo rc-update add qemu-binfmt default && sudo rc-service qemu-binfmt start` |
| Arch (pacman) | `sudo pacman -S --needed qemu-user-static qemu-user-static-binfmt` |

Check (the foreign entry needs `F` in its flags: only those work inside containers):

```sh
grep -H '^flags' /proc/sys/fs/binfmt_misc/qemu-*          # e.g. .../qemu-x86_64:flags: POCF
docker run --rm --platform linux/amd64 alpine uname -m     # x86_64 (on an arm64 host; linux/arm64 → aarch64)
docker pull -q alpine                                     # restores the native tag (see below)
```

On Docker's classic image store (no containerd snapshotter) a `--platform` pull replaces the native tag of that
image, so pull it again afterwards, or check with an image of its own.

The node reports what it runs within 10 minutes (no restart needed): `platforms` in `vibem node show <name>` and
"Platforms" in the node page's System card, e.g. `linux/arm64 (native), linux/amd64 (QEMU)`, or `no emulation` with
why. Runs see it in their run context. In a checkout, `scripts/qemu-check.sh linux/amd64` does the same check.

## Settings (environment)

| Variable | Default | Meaning |
|---|---|---|
| `VIBEM_MASTER_URL` | — | How the node reaches the master. `https://` uses the master's internal TLS on the same port (recommended; needs the fingerprint), `http://` works on a trusted LAN only. |
| `VIBEM_JOIN_TOKEN` | — | The single-use token from `vibem node token create` (first start only). |
| `VIBEM_JOIN_CA_SHA256` | — | The CA fingerprint printed with the token. The node checks the master's CA against it and trusts nothing else; a wrong value refuses the join. |
| `VIBEM_NODE_NAME` | host name | The node's name on the master. |
| `VIBEM_NODE_DATA_DIR` | `/var/lib/vibemachine/node` | Node data dir (tools, accounts, caches, workspaces). It is mounted at the **same path** inside the container because the Docker daemon resolves run-container mounts on the host; create it owned by `VIBEM_UID:VIBEM_GID`. |
| `VIBEM_UID`, `VIBEM_GID` | `1000` | User of the node process (owner of the data dir). |
| `VIBEM_DOCKER_GID` | `0` | Group of `/var/run/docker.sock` on the host (`stat -c %g /var/run/docker.sock`). |
| `VIBEM_NODE_MEM_LIMIT` | `512m` | Memory limit of the node agent itself (runs get their own limits from the project config). The agent's JavaScript heap follows it (task VM-592): the image's entrypoint sets `--max-old-space-size` to the limit minus a quarter (at least 96 MB headroom), e.g. 384 MB in 512 MB; `VIBEM_HEAP_MB` overrides it. The node reports its memory and its heap against their limits in every heartbeat (node page › System › Node agent); at 80 % of either it shows a problem and raises a health item — then raise this limit and recreate the node container while no runs are active (at the container limit the kernel kills the agent, at the heap limit it aborts with "JavaScript heap out of memory"; either way every run on the node is lost). Measured (VM-551): about 50 MB in use joined and replaying runs, plus about 20 MB for git preparing a 127 MB workspace; 512 MB (default since VM-592, was 256 MB) leaves room for many concurrent runs, big transcripts and the transcript spool's 16 MB in-memory budget. Existing nodes keep the limit they were created with until their container is recreated. |
| `VIBEM_BINFMT_DIR` | `/proc/sys/fs/binfmt_misc` | Where the node reads QEMU binfmt entries for its platforms report (tests). A node in a container, which has none of its own, reads the host's through a read-only inspection container (task VM-136). |
| `VIBEM_RUN_MASTER_URL` | from `VIBEM_MASTER_URL` | The master URL run sessions use for the `vibem` CLI. With the internal TLS it is the same address over plain HTTP (sessions do not know the private CA; task 470). |

## LAN and VPN

- The node needs to reach the master's port (3100) and the git provider; the master never connects to the node.
- Over a VPN (WireGuard, Tailscale, ZeroTier) use the master's VPN address in `VIBEM_MASTER_URL`. The pinned CA does
  not depend on the address, so a master reached under another name or IP still verifies.
- Session secrets (provider tokens, git credentials) are delivered only over TLS (`https://`) or loopback. A node
  joined with an `http://` master URL gets them only with `VIBEM_NODE_SECRETS_INSECURE=1` on both sides — for a
  trusted network you control; prefer `https://`.
- A node joined over `http://` before the master had its internal TLS keeps that URL: re-join it with a new token and
  `https://` + the fingerprint (see the next point).
- A machine that was a node before (removed on the master, or moved to a new master) keeps that node's identity in
  `node.json`. Give it a new join token (`VIBEM_JOIN_TOKEN`, or `--token` of the installer) and it joins again; with the
  same token it goes on as it was. A node that joined with a release from before this (VM-2465) does not know its token:
  delete `/data/node.json` in the `vibem-node-data` volume (native: `/var/lib/vibemachine/node/node.json`) first. Nodes ›
  Add node with the bootstrap line needs none of this.

## The master's address and its certificate

The pinned CA does not depend on the address for `vibem-node join`, but the **bootstrap line** of Nodes › Add node
(`curl -fsSL http://<master>/bootstrap/<token> | sudo sh`) downloads the probe with `curl --cacert`, which also checks
that the address is in the master's server certificate. The certificate holds the master's own names and addresses,
every entry of `VIBEM_PUBLIC_HOSTS` (IP literals as IP addresses, names as DNS names) and the host of
`VIBEM_RUN_MASTER_URL` (task VM-81). A master in Docker sees only its container addresses, so:

- Set `VIBEM_RUN_MASTER_URL=http://<host LAN IP>:<port>` (deploy scripts usually do), which puts the LAN IP in the
  certificate; also set `VIBEM_PUBLIC_HOSTS` to every name/IP nodes and browsers use
  (e.g. `VIBEM_PUBLIC_HOSTS=192.0.2.10,vibem.lan`).
- The certificate is re-issued on the next start when an address is missing; the CA stays, so joined nodes keep working.
- The Add-node dialog warns when the address it shows is not in the certificate; open VibeMachine by one of the listed
  addresses or add yours as above. Check with
  `openssl s_client -connect <ip>:<port> </dev/null 2>/dev/null | openssl x509 -noout -ext subjectAltName`.

## When the join fails

`vibem-node join` (the node container's log: `docker compose -p vibem-node logs node`) names the master URL, the cause
and the next step (task VM-2196); a join that failed before it reached the master leaves the token unused, so the
same line works again once the cause is fixed:

| Cause | Next step |
| --- | --- |
| `refused` | Nothing listens at that address and port: the master is down, the port is not the master's, or a firewall rejects it. |
| `timeout`, `unreachable` | The machine does not reach the master (another network, NAT, a VPN that is down, a firewall that drops). `curl -sSk <master>/api/v1/health` must answer on the machine. |
| `reset` | The connection was closed. In the middle of the master's answer: it restarted or the network dropped; when that was the answer to the join itself, the token is probably used up, so create a new one and join again under the same name. Otherwise something other than the master may answer there (a proxy, `http://` to an `https://` master). |
| `dns` | The name does not resolve on the machine: use the master's IP address or a name its DNS knows. |
| `tls`, `ca_pin` (`ca_mismatch`) | Copy the join line again, whole: `https://` with its `VIBEM_JOIN_CA_SHA256` for a master with internal TLS. |
| `token` | The token was used, revoked or expired: create a new one. |

When the address in the line is not one the machine can use, set `VIBEM_PUBLIC_HOSTS` (or `VIBEM_RUN_MASTER_URL`) on
the master as above, restart it and create a new join line. Nodes › Add node and the Join tokens card show a token
still unused after five minutes as **not joined yet** with these hints.

## Checking and removing

- `vibem node show <name>` — state, heartbeat, runtimes, resources, container platforms; `docker compose -p vibem-node logs -f node` on the
  node for its log.
- `docker ps` on the node shows the container `(healthy)` while its agent is connected to the master (or reconnecting
  for at most 5 minutes) and reaches Docker; `docker inspect -f '{{json .State.Health}}' <container>` says why not
  (the same as `vibem-healthcheck` inside the container).
- Stopping a node: `docker compose -p vibem-node --profile node down` on the node (add `-v` to forget its node token;
  it then needs a new join). A stopped node shows as unreachable and placement skips it.
- Removing a node: `vibem node rm <name> --confirm-name <name>` (or "Remove node…" on its page) keeps its data on the
  machine; add `--wipe` (or choose "Wipe the machine") and an online node deletes its data dir, config and container
  itself (tasks VM-274/VM-275).
