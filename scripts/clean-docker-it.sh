#!/usr/bin/env bash
# Clean-OS check of the install path in plain Docker containers (task VM-1336, owner 2026-12-09: no test machines, no
# privileged containers). For each OS (default debian:trixie and ubuntu:24.04) a fresh container
# `vibem-test-clean-<os>[-<run>]` (memory-capped, removed afterwards) gets what a user adds to a clean server: curl, git,
# iproute2 and Docker's own CLI + Compose plugin from download.docker.com. Docker is the engine this script talks to
# (inside a run the run's filtered socket, reached through a small TCP forwarder on a network of the run's own; on a
# host the host's socket). Inside it then run, from a copy of this tree:
#   - scripts/install-it.sh: install.sh errors, install with URL + setup code, first-run setup with that code, re-run,
#     a node joining with the one line (CA pin), --uninstall keeps the data, --purge, --from-source (--no-start);
#   - scripts/self-update-it.sh: the self-update script's healthy update, a bad image rolled back automatically (backup
#     restored, previous tag), a rollback.
#
#   VIBEM_IT_INSTALL_IMAGE=<master image> VIBEM_IT_INSTALL_RUN_IMAGE=<run image> scripts/clean-docker-it.sh [os…]
#
# VIBEM_IT_CLEAN_LOGS=<dir> keeps the logs (<container>.prep|install-it|self-update-it.log); VIBEM_IT_CLEAN_KEEP=1
# keeps the OS containers (remove them with docker rm -f; the network goes when the run ends).
# Without VIBEM_IT_INSTALL_IMAGE the install pulls the GHCR images of v<package.json version> (once published).
# VIBEM_IT_CLEAN_PLATFORM=linux/arm64 runs the OS containers for that platform (QEMU when foreign; the images the
# install starts still run natively on the engine). DOCKER_DEFAULT_PLATFORM=linux/arm64 is handed to the suites: the
# install then pulls and starts that platform's images too (the published multi-arch images' arm64 variant under QEMU,
# VM-1399; give the emulated master and node more memory: VIBEM_IT_INSTALL_MASTER_MEM=640m VIBEM_IT_INSTALL_NODE_MEM=384m,
# install-it's 384m master is OOM-killed under QEMU). A tag the engine already holds in the other architecture is not
# pulled again ("does not match the specified platform"): pull the arm64 variant (`docker pull --platform linux/arm64`),
# tag it `vibem-test-…` and pass those tags as VIBEM_IT_INSTALL_IMAGE/_RUN_IMAGE; then pull the native variant again so
# the shared tag stays native for other runs. The exit code is the number of failed OS×suite checks.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v docker >/dev/null || {
  echo "no docker CLI on PATH" >&2
  exit 2
}
oses=("$@")
[ ${#oses[@]} -gt 0 ] || oses=(debian:trixie ubuntu:24.04)
platform=${VIBEM_IT_CLEAN_PLATFORM:-}
suffix=""
in_run=""
if [ -n "${VIBEM_RUN_ID:-}" ] && [ "${DOCKER_HOST:-}" = "unix:///var/run/docker.sock" ]; then
  in_run=1
  suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"
fi
net="vibem-test-clean${suffix}"
work="$(mktemp -d)"
logs="${VIBEM_IT_CLEAN_LOGS:-$work}" # every machine's prep and suite logs
mkdir -p "$logs"
fwd=""
containers=()
cleanup() {
  [ "${VIBEM_IT_CLEAN_KEEP:-0}" = 1 ] || for c in "${containers[@]}"; do docker rm -f -v "$c" >/dev/null 2>&1 || true; done
  [ -z "$fwd" ] || kill "$fwd" 2>/dev/null || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

docker network inspect "$net" >/dev/null 2>&1 || docker network create "$net" >/dev/null
if [ -n "$in_run" ]; then
  # The node attaches the run container to every network the run creates: forward a port on that address to the run's
  # socket (its policy still applies to every call). 3108 is a test port; it listens on the run's own network only.
  addr=""
  for _ in $(seq 30); do
    addr="$(docker network inspect "$net" --format '{{range .Containers}}{{.Name}}={{.IPv4Address}} {{end}}' |
      tr ' ' '\n' | sed -n 's/^vibem-run-[^=]*=\([0-9.]*\)\/.*/\1/p' | head -n1)"
    [ -n "$addr" ] && break
    sleep 1
  done
  [ -n "$addr" ] || {
    echo "clean-docker-it: the run container did not join $net" >&2
    exit 2
  }
  node -e "
    const net = require('node:net');
    net.createServer({ allowHalfOpen: true }, (c) => { const s = net.connect({ path: '/var/run/docker.sock', allowHalfOpen: true }); c.pipe(s).pipe(c);
      c.on('error', () => s.destroy()); s.on('error', () => c.destroy()); })
      .listen(3108, '$addr', () => console.log('forwarding'));" >"$work/fwd.log" 2>&1 &
  fwd=$!
  for _ in $(seq 50); do grep -q forwarding "$work/fwd.log" && break; sleep 0.1; done
  docker_host="tcp://$addr:3108"
  sock=()
else
  docker_host="unix:///var/run/docker.sock"
  sock=(-v /var/run/docker.sock:/var/run/docker.sock)
fi

# The tree as a git repository (install-it's --from-source clones it): committed files plus uncommitted changes.
git ls-files -co --exclude-standard -z | grep -zv '^internal/' | tar --null -T - -cf "$work/tree.tar"

failed=0
for os in "${oses[@]}"; do
  name="vibem-test-clean-$(printf '%s' "$os" | tr -c 'a-z0-9\n' '-')${suffix}"
  containers+=("$name")
  docker rm -f -v "$name" >/dev/null 2>&1 || true
  echo "clean-docker-it: === $os${platform:+ ($platform)} as $name"
  docker create --name "$name" --network "$net" -m 512m --pids-limit 1024 ${platform:+--platform "$platform"} \
    "${sock[@]}" -e DOCKER_HOST="$docker_host" "$os" sleep infinity >/dev/null
  docker start "$name" >/dev/null
  # What a user installs on a clean server before the one line: Docker's CLI + Compose from Docker's apt repository
  # (the engine is the one this script talks to), curl, git; nodejs + bash for the IT scripts themselves.
  if ! docker exec -i "$name" sh -s >"$logs/$name.prep.log" 2>&1 <<'EOF'; then
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl git iproute2 nodejs bash >/dev/null
. /etc/os-release
install -m 0755 -d /etc/apt/keyrings
curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" >/etc/apt/sources.list.d/docker.list
apt-get update -qq
apt-get install -y -qq docker-ce-cli docker-compose-plugin docker-buildx-plugin >/dev/null
echo "os: $PRETTY_NAME $(uname -m)"
docker version --format 'docker: client {{.Client.Version}}, engine {{.Server.Version}} {{.Server.Arch}}'
docker compose version
EOF
    tail -n 20 "$logs/$name.prep.log" >&2
    echo "clean-docker-it: FAIL $os: preparing the machine" >&2
    failed=$((failed + 1))
    continue
  fi
  grep -E '^(os|docker):|Compose version' "$logs/$name.prep.log" | sed 's/^/clean-docker-it:   /'
  docker exec "$name" mkdir -p /src
  docker exec -i "$name" tar -xf - -C /src <"$work/tree.tar"
  docker exec "$name" sh -c 'cd /src && git init -q && git add -A && git -c user.name=it -c user.email=it@example.com commit -qm tree' >/dev/null
  for suite in install-it self-update-it; do
    start=$SECONDS
    if docker exec -e VIBEM_IT_INSTALL_IMAGE="${VIBEM_IT_INSTALL_IMAGE:-}" \
      -e VIBEM_IT_INSTALL_RUN_IMAGE="${VIBEM_IT_INSTALL_RUN_IMAGE:-}" -e DOCKER_BUILDKIT=0 \
      ${DOCKER_DEFAULT_PLATFORM:+-e DOCKER_DEFAULT_PLATFORM="$DOCKER_DEFAULT_PLATFORM"} \
      -e VIBEM_IT_INSTALL_MASTER_MEM="${VIBEM_IT_INSTALL_MASTER_MEM:-}" -e VIBEM_IT_INSTALL_NODE_MEM="${VIBEM_IT_INSTALL_NODE_MEM:-}" \
      "$name" bash "/src/scripts/$suite.sh" >"$logs/$name.$suite.log" 2>&1; then
      echo "clean-docker-it: PASS $os $suite ($((SECONDS - start)) s): $(grep -E 'ok|OK|pass' "$logs/$name.$suite.log" | tail -n1)"
    else
      echo "clean-docker-it: FAIL $os $suite ($((SECONDS - start)) s)" >&2
      tail -n 30 "$logs/$name.$suite.log" >&2
      failed=$((failed + 1))
    fi
  done
  [ "${VIBEM_IT_CLEAN_KEEP:-0}" = 1 ] || docker rm -f -v "$name" >/dev/null 2>&1 || true
done
echo "clean-docker-it: done in ${SECONDS} s, $failed failed"
exit "$failed"
