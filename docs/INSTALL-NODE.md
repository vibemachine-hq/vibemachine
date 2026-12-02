# Adding a node

A node is a machine that runs agent sessions for the master: another Pi, an x86 PC, a server on the LAN or behind a
VPN. It runs the same `vibemachine` image in the `node` role and keeps one outgoing connection to the master (no ports
to open on the node). This page covers the Docker install; the native install bundle without Docker is task 141.

## One line

On the master (or any machine with `vibem` pointed at it):

```sh
vibem node token create --name x86
```

It prints a single-use join token (1 hour by default) and the commands for the node, e.g.

```text
on the node: vibem-node join --master https://10.0.1.140:3100 --token <token> --ca-sha256 sha256:3f…
or with Docker: VIBEM_MASTER_URL=https://10.0.1.140:3100 VIBEM_JOIN_TOKEN=<token> VIBEM_JOIN_CA_SHA256=sha256:3f… docker compose -p vibem-node --profile node up -d --build
```

On the node, in a checkout of this repository (the image builds natively for the node's architecture — `arm64` on a
Pi, `amd64` on a PC):

```sh
sudo install -d -o 1000 -g 1000 /var/lib/vibemachine/node   # the node data dir (see below)
export VIBEM_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
VIBEM_MASTER_URL=https://10.0.1.140:3100 VIBEM_JOIN_TOKEN=<token> VIBEM_JOIN_CA_SHA256=sha256:3f… \
  docker compose -p vibem-node --profile node up -d --build
```

The first start joins (the node token is kept in the `vibem-node-data` volume; the join token is used up), later
starts just connect. `vibem node ls` on the master shows the node as `ready` within a few seconds, with its CPU, RAM,
disk, temperature and installed CLIs from the first heartbeat.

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
| `VIBEM_NODE_MEM_LIMIT` | `256m` | Memory limit of the node agent itself (runs get their own limits from the project config). |
| `VIBEM_RUN_MASTER_URL` | from `VIBEM_MASTER_URL` | The master URL run sessions use for the `vibem` CLI. With the internal TLS it is the same address over plain HTTP (sessions do not know the private CA; task 470). |

## LAN and VPN

- The node needs to reach the master's port (3100) and the git provider; the master never connects to the node.
- Over a VPN (WireGuard, Tailscale, ZeroTier) use the master's VPN address in `VIBEM_MASTER_URL`. The pinned CA does
  not depend on the address, so a master reached under another name or IP still verifies.
- Session secrets (provider tokens, git credentials) are delivered only over TLS (`https://`) or loopback. A node
  joined with an `http://` master URL gets them only with `VIBEM_NODE_SECRETS_INSECURE=1` on both sides — for a
  trusted network you control; prefer `https://`.
- A node joined over `http://` before the master had its internal TLS keeps that URL: re-join it with a new token and
  `https://` + the fingerprint (delete the `vibem-node-data` volume or `/data/node.json` first).

## The master's address and its certificate

The pinned CA does not depend on the address for `vibem-node join`, but the **bootstrap line** of Nodes › Add node
(`curl -fsSL http://<master>/bootstrap/<token> | sudo sh`) downloads the probe with `curl --cacert`, which also checks
that the address is in the master's server certificate. The certificate holds the master's own names and addresses,
every entry of `VIBEM_PUBLIC_HOSTS` (IP literals as IP addresses, names as DNS names) and the host of
`VIBEM_RUN_MASTER_URL` (task VM-81). A master in Docker sees only its container addresses, so:

- Set `VIBEM_RUN_MASTER_URL=http://<host LAN IP>:<port>` (deploy scripts usually do), which puts the LAN IP in the
  certificate; also set `VIBEM_PUBLIC_HOSTS` to every name/IP nodes and browsers use
  (e.g. `VIBEM_PUBLIC_HOSTS=10.0.1.185,vibem.lan`).
- The certificate is re-issued on the next start when an address is missing; the CA stays, so joined nodes keep working.
- The Add-node dialog warns when the address it shows is not in the certificate; open VibeMachine by one of the listed
  addresses or add yours as above. Check with
  `openssl s_client -connect <ip>:<port> </dev/null 2>/dev/null | openssl x509 -noout -ext subjectAltName`.

## Checking and removing

- `vibem node show <name>` — state, heartbeat, runtimes, resources; `docker compose -p vibem-node logs -f node` on the
  node for its log.
- `docker ps` on the node shows the container `(healthy)` while its agent is connected to the master (or reconnecting
  for at most 5 minutes) and reaches Docker; `docker inspect -f '{{json .State.Health}}' <container>` says why not
  (the same as `vibem-healthcheck` inside the container).
- Stopping a node: `docker compose -p vibem-node --profile node down` on the node (add `-v` to forget its node token;
  it then needs a new join). A stopped node shows as unreachable and placement skips it.
- Removing a node: `vibem node rm <name> --confirm-name <name>` (or "Remove node…" on its page) keeps its data on the
  machine; add `--wipe` (or choose "Wipe the machine") and an online node deletes its data dir, config and container
  itself (tasks VM-274/VM-275).
