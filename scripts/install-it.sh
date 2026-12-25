#!/usr/bin/env bash
# The one-line installer (task VM-1332): runs ./install.sh against this tree's compose files (file://) as a throwaway
# install in a temp dir with compose project `vibem-test-install[-<run>]`, never `vibem`. An extra compose file
# (VIBEM_INSTALL_EXTRA_COMPOSE) drops what the run's Docker proxy refuses or what would touch the host (published
# ports, the Docker socket, the node data bind mount) and runs the master without its node.
#
#   scripts/install-it.sh                                  # GHCR images of v<package.json version>
#   VIBEM_IT_INSTALL_IMAGE=<local master image> \
#   VIBEM_IT_INSTALL_RUN_IMAGE=<present image> …           # before the images are published, or without network
#
# Checks (also VM-1333: a node of the release joins the installed master with --role node): clear errors (unknown option, unsupported arch, no Docker, busy port, low disk); an install prints the URL and
# a setup code and writes .env (install method, run image); a re-run keeps the user's .env lines; after the owner
# setup a re-run says so; --uninstall keeps the data (a new install is still set up); --uninstall --purge removes
# volume and dir; --from-source --no-start clones the tag (a local bare repo) and points compose at its build.
# --update (VM-1485): a node never goes ahead of its master (refused, exit 3); the master moves to another release
# (backup, pinned image, healthy, data kept), the same release again is a no-op, and a release whose master does not
# start is rolled back (exit 1: the previous version runs with the backup restored), without the old release's files on
# the server; a release whose images cannot be pulled leaves the running master alone (VM-2389).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh
command -v docker >/dev/null || {
  echo "no docker CLI on PATH (inside a run: vibem tool add docker-client)" >&2
  exit 2
}
repo="$(pwd -P)"
version="v$(node -p 'require("./package.json").version')"
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
project="vibem-test-install${suffix}"
registry=""
tagged=()
if [ -n "${VIBEM_IT_INSTALL_IMAGE:-}" ]; then
  registry="vibem-test-install${suffix}"
  docker tag "$VIBEM_IT_INSTALL_IMAGE" "$registry/vibemachine:$version"
  tagged+=("$registry/vibemachine:$version")
fi
work="$(mktemp -d)"
dir="$work/inst"
ndir="$work/node"
port=3109
# The master's address for browsers, run containers and the node: its container name on the project network, so it
# is in the master's TLS certificate (VIBEM_PUBLIC_HOSTS) and the node reaches it.
mhost="${project}-master-1"
cleanup() {
  if [ -f "$ndir/.env" ]; then (cd "$ndir" && docker compose down -v --remove-orphans >/dev/null 2>&1) || true; fi
  if [ -f "$dir/.env" ]; then (cd "$dir" && docker compose down -v --remove-orphans >/dev/null 2>&1) || true; fi
  docker volume rm "${project}_vibem-data" "${project}_vibem-node-data" >/dev/null 2>&1 || true
  # In a run the run container is attached to the project's network, so `down` cannot remove it.
  docker network rm "${project}_default" "${project}-node_default" >/dev/null 2>&1 || true
  for t in "${tagged[@]}"; do docker rmi "$t" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
fail() {
  echo "install-it: FAIL $*" >&2
  [ -f "$dir/.env" ] && (cd "$dir" && docker compose logs --tail 40 master >&2) || true
  exit 1
}
mkdir -p "$work/raw/$version" "$work/bin"
cp docker-compose.yml docker-compose.release.yml install.sh "$work/raw/$version/"
cat >"$work/override.yml" <<YAML
services:
  master:
    environment:
      VIBEM_ROLE: master
      VIBEM_SCHEDULER_LOCK: 'off'
      VIBEM_NODE_DATA: !reset null
    group_add: !reset []
    ports: !reset []
    volumes: !override
      - vibem-data:/data
    mem_limit: ${VIBEM_IT_INSTALL_MASTER_MEM:-384m}
YAML
inst() {
  env VIBEM_INSTALL_RAW_URL="file://$work/raw" VIBEM_INSTALL_EXTRA_COMPOSE="$work/override.yml" \
    VIBEM_INSTALL_PROJECT="$project" ${registry:+"VIBEM_REGISTRY=$registry"} \
    ${VIBEM_IT_INSTALL_RUN_IMAGE:+"VIBEM_RUN_IMAGE=$VIBEM_IT_INSTALL_RUN_IMAGE"} \
    sh ./install.sh --dir "$dir" --port "$port" --host "$mhost" "$@"
}
expect_fail() { # expect_fail <message part> <cmd…>
  local want=$1 out
  shift
  if out="$("$@" 2>&1)"; then fail "expected a failure with '$want', it succeeded: $out"; fi
  printf '%s' "$out" | grep -q -- "$want" || fail "expected '$want', got: $out"
}

# 1. Clear errors.
expect_fail "unknown option --bogus" inst --bogus
printf '#!/bin/sh\n[ "$1" = -m ] && echo mips64 || exec /bin/uname "$@"\n' >"$work/bin/uname"
chmod +x "$work/bin/uname"
expect_fail "unsupported architecture mips64" env PATH="$work/bin:$PATH" sh ./install.sh --dir "$dir" --version "$version"
nodocker="$work/nodocker"
mkdir -p "$nodocker"
for t in sh sed awk grep id uname printf cat tr; do ln -sf "$(command -v "$t")" "$nodocker/$t" 2>/dev/null || true; done
expect_fail "Docker is not installed" env PATH="$nodocker" sh ./install.sh --dir "$dir" --version "$version"
node -e "require('net').createServer().listen($port, '0.0.0.0', () => console.log('listening'))" >"$work/listen.log" &
listener=$!
for _ in $(seq 50); do grep -q listening "$work/listen.log" 2>/dev/null && break; sleep 0.1; done
expect_fail "port $port is in use" inst --version "$version"
kill "$listener"
wait "$listener" 2>/dev/null || true
expect_fail "at least 999999 GB are needed" env VIBEM_INSTALL_MIN_DISK_GB=999999 sh ./install.sh --dir "$dir" --version "$version"
[ ! -e "$dir/.env" ] || fail "a failed check left $dir/.env"

# 1b. The master's address without --host (VM-1396): the default route's source address, else the first address of
# `hostname -I` that is no container bridge's — never docker0's 172.17.0.1 because it is listed first.
addr_of() { # addr_of <ip route get output>: --no-start install without --host, prints the picked address
  local bin="$work/addr-bin" adir="$work/addr"
  rm -rf "$bin" "$adir" && mkdir -p "$bin"
  # shellcheck disable=SC2016 # expanded by the fake hostname
  printf '#!/bin/sh\n[ "$1" = -I ] && echo "172.17.0.1 172.18.0.1 10.0.1.20 fd00::5" || exec /bin/hostname "$@"\n' >"$bin/hostname"
  # shellcheck disable=SC2016 # expanded by the fake ip
  printf '#!/bin/sh\ncase "$*" in\n  *"route get"*) [ -n "$ROUTE" ] && echo "$ROUTE" ;;\n  *"addr show"*) printf "%%s\\n" "3: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0" "4: br-1a2b    inet 172.18.0.1/16 scope global br-1a2b" "2: eth0    inet 10.0.1.20/24 scope global eth0" ;;\nesac\n' >"$bin/ip"
  chmod +x "$bin/hostname" "$bin/ip"
  env PATH="$bin:$PATH" ROUTE="$1" VIBEM_INSTALL_RAW_URL="file://$work/raw" VIBEM_INSTALL_PROJECT="$project-addr" \
    sh ./install.sh --dir "$adir" --port "$port" --version "$version" --no-start >/dev/null 2>&1 || fail "--no-start install without --host failed"
  sed -n 's/^VIBEM_PUBLIC_HOSTS=//p' "$adir/.env"
  rm -rf "$adir"
}
[ "$(addr_of '192.0.2.1 via 10.0.1.1 dev eth0 src 10.0.1.30 uid 1000')" = 10.0.1.30 ] || fail "the default route's address was not picked"
[ "$(addr_of '')" = 10.0.1.20 ] || fail "without a route the bridge addresses of hostname -I were not skipped: $(addr_of '')"

# 2. Install.
out="$(inst --version "$version" 2>&1)" || fail "install failed: $out"
printf '%s' "$out" | grep -q "is running: http://$mhost:$port" || fail "no URL in: $out"
code="$(printf '%s' "$out" | sed -n 's/.*setup code \([A-Z0-9-]*\).*/\1/p')"
[ -n "$code" ] || fail "no setup code in: $out"
# The repair commands at its end (VM-2880) run as printed.
for what in 'read its log' 'check and repair it'; do
  cmd="$(printf '%s' "$out" | sed -n "s/^  $what: *//p")"
  [ -n "$cmd" ] || fail "no '$what' command in: $out"
  rout="$(sh -c "$cmd" 2>&1)" || fail "'$cmd' failed: $rout"
done
grep -qx "VIBEM_INSTALL_METHOD=install.sh" "$dir/.env" || fail ".env: no install method"
grep -qx "COMPOSE_PROJECT_NAME=$project" "$dir/.env" || fail ".env: wrong project"
[ "$(stat -c %a "$dir/.env")" = 600 ] || fail ".env is not 0600"
master="$(cd "$dir" && docker compose ps -q master)"
[ "$(docker exec "$master" printenv VIBEM_INSTALL_METHOD)" = install.sh ] || fail "master has no VIBEM_INSTALL_METHOD"
want_run="${VIBEM_IT_INSTALL_RUN_IMAGE:-${registry:-ghcr.io/vibemachine-hq}/vibemachine-run:$version}"
[ "$(docker exec "$master" printenv VIBEM_RUN_IMAGE)" = "$want_run" ] || fail "master's run image is not $want_run"

# 3. Re-run: the user's lines below the marker stay; the owner setup is noticed.
echo "VIBEM_LOG_LEVEL=debug" >>"$dir/.env"
api() { docker exec "$master" node -e "fetch('http://127.0.0.1:3100/api/v1$1', { method: '$2', headers: { 'content-type': 'application/json' }, body: process.argv[1] || undefined }).then(async (r) => { console.log(r.status); })" "${3:-}"; }
[ "$(api /auth/setup POST "{\"password\":\"install-it-owner-pw\",\"setup_code\":\"$code\"}")" = 201 ] || fail "owner setup with the printed code failed"
# Without the first install's options and variables: port, address, registry and extra compose file come from .env
# (VM-2238).
out="$(env VIBEM_INSTALL_RAW_URL="file://$work/raw" VIBEM_INSTALL_PROJECT="$project" sh ./install.sh --dir "$dir" 2>&1)" ||
  fail "re-run failed: $out"
printf '%s' "$out" | grep -q "is running: http://$mhost:$port" || fail "re-run changed the master's URL: $out"
grep -qx "VIBEM_LOG_LEVEL=debug" "$dir/.env" || fail "re-run dropped the user's .env line"
printf '%s' "$out" | grep -q "setup was done before" || fail "re-run did not notice the setup: $out"

# 3b. A node of the same release joins with the one-line install (VM-1333): --role node with the master's join
# token, started on the master's network (its own override: no socket, so not the script's health wait).
master="$(cd "$dir" && docker compose ps -q master)" # the re-run recreated it (.env changed)
otoken="$(docker exec "$master" node /app/master/dist/main.js token create --name install-it | tail -n1)"
authed() { docker exec "$master" node -e "fetch('http://127.0.0.1:3100/api/v1$1', { method: '$2', headers: { 'content-type': 'application/json', authorization: 'Bearer $otoken' }, body: process.argv[1] || undefined }).then(async (r) => { process.stdout.write(await r.text()); })" "${3:-}"; }
join="$(authed /nodes/tokens POST '{"name":"install-it"}')"
jsecret="$(printf '%s' "$join" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).secret')"
jca="$(printf '%s' "$join" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).ca_fingerprint')"
cat >"$work/node-override.yml" <<YAML
services:
  node:
    environment:
      VIBEM_NODE_DATA: !reset null
    group_add: !reset []
    # --no-start skips the script's hand-over of the volume to VIBEM_UID: the image's own user owns it.
    user: '1000:1000'
    volumes: !override
      - vibem-node-data:/data
    mem_limit: ${VIBEM_IT_INSTALL_NODE_MEM:-256m}
YAML
env VIBEM_INSTALL_RAW_URL="file://$work/raw" VIBEM_INSTALL_EXTRA_COMPOSE="$work/node-override.yml" \
  VIBEM_INSTALL_PROJECT="${project}-node" ${registry:+"VIBEM_REGISTRY=$registry"} \
  ${VIBEM_IT_INSTALL_RUN_IMAGE:+"VIBEM_RUN_IMAGE=$VIBEM_IT_INSTALL_RUN_IMAGE"} \
  sh ./install.sh --role node --dir "$ndir" --version "$version" --master "https://$mhost:3100" --token "$jsecret" \
  --ca-sha256 "$jca" --name install-it-node --no-start >/dev/null || fail "node install (--no-start) failed"
grep -qx "COMPOSE_PROFILES=node" "$ndir/.env" || fail "node .env: not the node profile"
grep -qx "VIBEM_NODE_NAME=install-it-node" "$ndir/.env" || fail "node .env: no node name"
# Created first and put onto the master's network (an external network in compose needs a lookup the run's Docker
# proxy refuses), then started: a node whose first join cannot resolve the master exits, and inside runs nothing
# restarts it (a race a slow client, e.g. under QEMU, lost; VM-1336).
out="$(cd "$ndir" && docker compose up --no-start --no-build 2>&1)" || fail "the node was not created: $out"
nnode="$(cd "$ndir" && docker compose ps -aq node)"
[ -n "$nnode" ] || fail "no node container after create: $out"
docker network connect "${project}_default" "$nnode" || fail "could not connect the node to the master's network"
out="$(cd "$ndir" && docker compose up -d --no-build 2>&1)" || fail "the node did not start: $out"
[ -n "$(cd "$ndir" && docker compose ps -q node)" ] || {
  (cd "$ndir" && docker compose ps -a && docker compose logs --tail 30 node) >&2 || true
  fail "the node is not running after the start: $out"
}
[ "$(docker exec "$nnode" printenv VIBEM_RUN_IMAGE)" = "$want_run" ] || fail "the node's run image is not $want_run"
joined=""
for _ in $(seq 60); do
  joined="$(authed /nodes GET | node -p 'const b = JSON.parse(require("fs").readFileSync(0, "utf8")); const n = (b.items ?? b).find((x) => x.name === "install-it-node"); n && n.protocol ? "yes" : ""')"
  [ "$joined" = yes ] && break
  sleep 2
done
[ "$joined" = yes ] || { (cd "$ndir" && docker compose logs --tail 30 node >&2); fail "the node did not join the master"; }
# 3c. --update of the node to a release newer than its master: refused before anything changes (VM-1485). The master's
# name resolves only on the project network (inside runs the run container is on it).
nupd() {
  env VIBEM_INSTALL_RAW_URL="file://$work/raw" sh ./install.sh --update --dir "$ndir" "$@"
}
before="$(cat "$ndir/.env")"
rc=0
out="$(nupd --version v9.9.9 2>&1)" || rc=$?
if it_in_run; then
  if [ "$rc" != 3 ] || ! printf '%s' "$out" | grep -q "never goes ahead of its master"; then
    fail "node --update past its master: exit $rc $out"
  fi
else
  [ "$rc" != 0 ] || fail "node --update past its master went ahead: $out"
fi
[ "$(cat "$ndir/.env")" = "$before" ] || fail "a refused node --update changed .env"
(cd "$ndir" && docker compose down -v --remove-orphans >/dev/null 2>&1) || true
rm -rf "$ndir"

# 3d. --update of the master (VM-1485): another release (the same image under a new tag), then the same one again, then
# one whose master exits at start.
repo_img="${registry:-ghcr.io/vibemachine-hq}/vibemachine"
v2="$version-it.2"
bad="$version-it.3-broken"
for v in "$v2" "$bad"; do
  mkdir -p "$work/raw/$v"
  cp docker-compose.yml docker-compose.release.yml install.sh "$work/raw/$v/"
  if [ -z "${VIBEM_IT_INSTALL_RUN_IMAGE:-}" ]; then
    docker tag "$want_run" "${want_run%:*}:$v"
    tagged+=("${want_run%:*}:$v")
  fi
done
docker tag "$repo_img:$version" "$repo_img:$v2"
tagged+=("$repo_img:$v2")
# The classic builder (a run's Docker proxy allows no BuildKit session and no commit), a context of nothing but the
# Dockerfile on stdin.
printf 'FROM %s\nENTRYPOINT ["sh", "-c", "echo broken release >&2; exit 3"]\nCMD []\n' "$repo_img:$version" |
  DOCKER_BUILDKIT=0 docker build -q -t "$repo_img:$bad" - >/dev/null 2>&1 || fail "could not build the broken image"
tagged+=("$repo_img:$bad")
setup_done() { # the owner setup is still there (data kept)
  local m
  m="$(cd "$dir" && docker compose ps -q master)"
  [ -n "$m" ] && [ "$(docker exec "$m" node -e "fetch('http://127.0.0.1:3100/api/v1/auth/me').then((r) => r.json()).then((b) => console.log(b.setup_required))")" = false ]
}
rc=0
out="$(inst --update --version "$v2" 2>&1)" || rc=$?
[ "$rc" = 0 ] || fail "master --update to $v2: exit $rc $out"
printf '%s' "$out" | grep -q "Updated: $version → $v2" || fail "no 'Updated' line: $out"
printf '%s' "$out" | grep -q "^Backup: /" || fail "no backup before the update: $out"
grep -qx "VIBEM_INSTALL_VERSION=$v2" "$dir/.env" || fail ".env does not name $v2 after the update"
grep -qx "VIBEM_PORT=$port" "$dir/.env" || fail "the update lost the master's port"
grep -qx "VIBEM_LOG_LEVEL=debug" "$dir/.env" || fail "the update dropped the user's .env line"
setup_done || fail "data lost in the update"
out="$(inst --update --version "$v2" 2>&1)" || fail "--update to the running version failed: $out"
printf '%s' "$out" | grep -q "Already on $v2: nothing to do" || fail "--update to the running version did something: $out"
# A release whose other image cannot be pulled (VM-2389): the same master container works on, nothing is restored.
nopull="$version-it.4-nopull"
mkdir -p "$work/raw/$nopull"
cp docker-compose.yml install.sh "$work/raw/$nopull/"
sed '/^  run-image:/,$ s#^    image: .*#    image: vibem-test-install-missing.invalid/run:1#' docker-compose.release.yml \
  >"$work/raw/$nopull/docker-compose.release.yml"
docker tag "$repo_img:$version" "$repo_img:$nopull"
tagged+=("$repo_img:$nopull")
master_id() { (cd "$dir" && docker compose ps -q master); }
before="$(cat "$dir/.env")"
was="$(master_id)"
for _ in 1 2; do # the second try is no "Already on"
  rc=0
  out="$(inst --update --version "$nopull" 2>&1)" || rc=$?
  [ "$rc" = 1 ] || fail "an update without its images: exit $rc $out"
  printf '%s' "$out" | grep -q "$nopull never started: $v2 stays" || fail "no 'never started' line: $out"
  if printf '%s' "$out" | grep -q "^Restoring"; then fail "a failed download restored the backup: $out"; fi
  [ "$(master_id)" = "$was" ] || fail "a failed download replaced the master container"
  [ "$(cat "$dir/.env")" = "$before" ] || fail "a failed download changed .env"
  cmp -s docker-compose.release.yml "$dir/docker-compose.release.yml" || fail "a failed download left its compose file"
done
setup_done || fail "the master is not healthy after a failed download"
mv "$work/raw/$v2" "$work/raw/gone" # like a pruned nightly: the rollback needs only what is on this machine
rc=0
out="$(inst --update --version "$bad" 2>&1)" || rc=$?
[ "$rc" = 1 ] || fail "a broken release was not rolled back (exit $rc): $out"
printf '%s' "$out" | grep -q "Restoring /" || fail "the rollback restored no backup: $out"
printf '%s' "$out" | grep -q "Rolled back: $v2 runs again" || fail "no rollback line: $out"
grep -qx "VIBEM_INSTALL_VERSION=$v2" "$dir/.env" || fail ".env does not name $v2 after the rollback"
setup_done || fail "data lost in the rollback"
mv "$work/raw/gone" "$work/raw/$v2"
echo "install-it: --update: a node never past its master, the master updated (backup, data kept), no-op, a failed download changes nothing, a broken release rolled back" >&2

# 4. --uninstall keeps the data; a new install is still set up.
inst --uninstall >/dev/null 2>&1 || fail "--uninstall failed"
[ -z "$(cd "$dir" && docker compose ps -aq)" ] || fail "containers left after --uninstall"
docker volume inspect "${project}_vibem-data" >/dev/null 2>&1 || fail "--uninstall removed the data volume"
out="$(inst 2>&1)" || fail "install after --uninstall failed: $out"
printf '%s' "$out" | grep -q "setup was done before" || fail "data lost across --uninstall: $out"

# 5. --uninstall --purge removes volume and dir.
out="$(inst --uninstall --purge 2>&1)" || fail "--uninstall --purge failed: $out"
docker volume inspect "${project}_vibem-data" >/dev/null 2>&1 && fail "--purge kept the data volume"
[ ! -e "$dir" ] || fail "--purge kept $dir"

# 6. --from-source --no-start: a clone of the tag, compose pointing at its build.
git clone -q --bare "$repo" "$work/src.git"
git -C "$work/src.git" tag -f "$version" HEAD >/dev/null
VIBEM_INSTALL_GIT_URL="file://$work/src.git" VIBEM_INSTALL_PROJECT="$project" \
  sh ./install.sh --dir "$dir" --port "$port" --host "$mhost" --version "$version" --from-source --no-start >/dev/null ||
  fail "--from-source --no-start failed"
[ -f "$dir/src/images/vibemachine/Dockerfile" ] || fail "no source checkout in $dir/src"
grep -qx "COMPOSE_FILE=src/docker-compose.yml" "$dir/.env" || fail ".env does not use the source compose file"
grep -qx "VIBEM_RUN_IMAGE=vibemachine-run:$version" "$dir/.env" || fail ".env has no local run image"
ctx="$(cd "$dir" && docker compose config --format json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).services.master.build.context')"
[ "$ctx" = "$dir/src" ] || fail "build context is $ctx, expected $dir/src"
# 6b. A branch with '/' (VM-1403): git gets the branch, the images a valid tag.
rm -rf "$dir"
git -C "$work/src.git" branch -f feature/x-1 HEAD >/dev/null
VIBEM_INSTALL_GIT_URL="file://$work/src.git" VIBEM_INSTALL_PROJECT="$project" \
  sh ./install.sh --dir "$dir" --port "$port" --host "$mhost" --version feature/x-1 --from-source --no-start >/dev/null ||
  fail "--from-source --version feature/x-1 failed"
grep -qx "VIBEM_INSTALL_VERSION=feature/x-1" "$dir/.env" || fail ".env lost the branch name"
grep -qx "VIBEM_TAG=feature-x-1" "$dir/.env" || fail ".env has no valid image tag for feature/x-1"
grep -qx "VIBEM_RUN_IMAGE=vibemachine-run:feature-x-1" "$dir/.env" || fail ".env has no valid run image tag"
img="$(cd "$dir" && docker compose config --format json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).services.master.image')"
[ "$img" = vibemachine:feature-x-1 ] || fail "master image is $img, expected vibemachine:feature-x-1"
echo "install-it: ok — errors, master address, install with URL + setup code, re-run, a node joins, --update (+ rollback), uninstall keeps data, purge, from-source (also a slashed branch)" >&2
echo "install-it: done in ${SECONDS} s" >&2
