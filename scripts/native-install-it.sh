#!/usr/bin/env bash
# Native install in clean Debian containers (task VM-582): builds the bundle (scripts/native-bundle.sh) and
#   1. installs it as master (machine a): files, settings, commands, units; the master started with its unit's
#      ExecStart and EnvironmentFile (no systemd in a plain container) becomes healthy;
#   2. installs it as node on machine b with --user vibemachine --master/--token: the system user is created, the node
#      joins as that user, its unit's command connects it and the master gets its heartbeats;
#   3. upgrades machine a with a newer bundle: current moves, the previous release stays, data and settings stay;
#   4. uninstalls: app, units and commands go, data and settings stay; --purge removes them.
# systemd enable/start itself needs a systemd machine (`vibem test-machine` or the owner): not covered here.
#
#   scripts/native-install-it.sh                     # bundle from vibemachine:dev
#   VIBEM_IT_NATIVE_BUNDLE=<tar.gz> …                # an existing bundle
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh

base="${VIBEM_IT_NATIVE_BASE:-debian:bookworm-slim}"
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
net="vibem-test-native${suffix}"
a="vibem-test-native-a${suffix}"
b="vibem-test-native-b${suffix}"
work="$(mktemp -d)"
cleanup() {
  docker rm -f -v "$a" "$b" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
cleanup
work="$(mktemp -d)"
fail() {
  echo "native-install-it: FAIL $*" >&2
  docker exec "$a" sh -c 'tail -n 40 /tmp/master.log' >&2 2>/dev/null || true
  docker exec "$b" sh -c 'tail -n 40 /tmp/node.log' >&2 2>/dev/null || true
  exit 1
}

bundle="${VIBEM_IT_NATIVE_BUNDLE:-}"
if [ -z "$bundle" ]; then bundle="$(scripts/native-bundle.sh --out "$work/out" --version 1.0.0-it)"; fi
name="$(basename "$bundle" .tar.gz)"
docker image inspect "$base" >/dev/null 2>&1 || timeout 600 docker pull -q "$base" >/dev/null

docker network create "$net" >/dev/null
for m in "$a" "$b"; do
  docker create --name "$m" --hostname "$m" --network "$net" --memory 768m --memory-swap 768m --pids-limit 512 \
    "$base" sleep infinity >/dev/null
  docker start "$m" >/dev/null
  docker cp "$bundle" "$m:/tmp/bundle.tar.gz"
  docker exec "$m" sh -c 'cd /tmp && tar -xzf bundle.tar.gz'
done
inside() { docker exec "$1" sh -c "$2"; }
# fetch_json <machine> <url> [token] [method] [body]: JSON via the bundled Node (the slim image has no curl).
fetch_json() {
  docker exec -e U="$2" -e T="${3:-}" -e M="${4:-GET}" -e B="${5:-}" "$1" /opt/vibemachine/current/node/bin/node -e '
    const h = { "content-type": "application/json" };
    if (process.env.T) h.authorization = `Bearer ${process.env.T}`;
    fetch(process.env.U, { method: process.env.M, headers: h, body: process.env.B || undefined })
      .then(async (r) => { const t = await r.text(); if (!r.ok) { console.error(r.status, t); process.exit(1); } console.log(t); })
      .catch((e) => { console.error(String(e)); process.exit(1); });'
}
# start_unit <machine> <unit> <log>: the unit's ExecStart with its EnvironmentFile as its User, in the background.
start_unit() {
  local user
  user="$(docker exec "$1" sed -n 's/^User=//p' "/etc/systemd/system/$2.service")"
  docker exec -d -u "$user" "$1" sh -c "echo \$\$ > /tmp/$2.pid; set -a; . \$(sed -n 's/^EnvironmentFile=//p' /etc/systemd/system/$2.service); \
    set +a; exec \$(sed -n 's/^ExecStart=//p' /etc/systemd/system/$2.service) >$3 2>&1"
}
# stop_unit <machine> <unit>: SIGTERM, then wait until it is gone (no procps in the slim image).
stop_unit() {
  docker exec "$1" sh -c "p=\$(cat /tmp/$2.pid); kill \$p; for i in \$(seq 50); do kill -0 \$p 2>/dev/null || exit 0; sleep 0.2; done; kill -9 \$p"
}

# ── 1. master ──
inside "$a" "/tmp/$name/install.sh --role master --port 3100" | sed 's/^/  a: /' >&2
for f in /opt/vibemachine/current/master/dist/main.js /etc/vibemachine/vibemachine.env /usr/local/bin/vibem \
  /usr/local/bin/vibem-master /etc/systemd/system/vibemachine-master.service; do
  inside "$a" "test -e $f" || fail "missing $f"
done
inside "$a" "grep -q '^VIBEM_DATA_DIR=/var/lib/vibemachine/master' /etc/vibemachine/vibemachine.env" || fail "env file"
inside "$a" "vibem --version" >/dev/null || fail "vibem CLI does not run"
start_unit "$a" vibemachine-master /tmp/master.log
for _ in $(seq 60); do
  fetch_json "$a" http://127.0.0.1:3100/api/v1/health >/dev/null 2>&1 && break
  sleep 1
done
fetch_json "$a" http://127.0.0.1:3100/api/v1/health >/dev/null || fail "master not healthy"
fetch_json "$a" http://127.0.0.1:3100/ >/dev/null 2>&1 || true
inside "$a" "test -f /var/lib/vibemachine/master/vibemachine.db" || fail "no database in the data dir"
token="$(inside "$a" "vibem-master token create --name native-it" 2>/dev/null | tail -n1)"
join="$(fetch_json "$a" http://127.0.0.1:3100/api/v1/tokens "$token" POST '{"scope":"join","name":"native-it"}' |
  node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).secret)')"
echo "native-install-it: master healthy, join token issued" >&2

# ── 2. node ──
inside "$b" "/tmp/$name/install.sh --role node --user vibemachine --master http://$a:3100 --token $join --name native-b" |
  sed 's/^/  b: /' >&2
inside "$b" "test -f /var/lib/vibemachine/node/node.json" || fail "node did not join"
[ "$(inside "$b" 'stat -c %U /var/lib/vibemachine/node/node.json')" = vibemachine ] || fail "node config not owned by the user"
inside "$b" "grep -qx 'User=vibemachine' /etc/systemd/system/vibemachine-node.service" || fail "unit user"
start_unit "$b" vibemachine-node /tmp/node.log
online=""
for _ in $(seq 60); do
  online="$(fetch_json "$a" http://127.0.0.1:3100/api/v1/nodes "$token" 2>/dev/null |
    node -e 'const b=JSON.parse(require("fs").readFileSync(0,"utf8")); const n=(b.items??b).find(x=>x.name==="native-b"); process.stdout.write(n?.last_heartbeat ? n.status : "")' || true)"
  [ "$online" = ready ] && break
  sleep 1
done
[ "$online" = ready ] || fail "node native-b is not ready (status: ${online:-missing})"
echo "native-install-it: node joined, heartbeats arrive (ready)" >&2

# ── 3. upgrade ──
stop_unit "$a" vibemachine-master
inside "$a" "cp -a /tmp/$name /tmp/next && echo 1.0.1-it > /tmp/next/VERSION && /tmp/next/install.sh --port 3999" |
  sed 's/^/  a: /' >&2
[ "$(inside "$a" 'readlink /opt/vibemachine/current')" = releases/1.0.1-it ] || fail "current is not the new release"
[ "$(inside "$a" 'readlink /opt/vibemachine/previous')" = "releases/$(inside "$a" "cat /tmp/$name/VERSION")" ] || fail "previous release not kept"
inside "$a" "grep -q '^VIBEM_PORT=3100' /etc/vibemachine/vibemachine.env" || fail "settings not kept on upgrade"
start_unit "$a" vibemachine-master /tmp/master.log
for _ in $(seq 60); do
  fetch_json "$a" http://127.0.0.1:3100/api/v1/health >/dev/null 2>&1 && break
  sleep 1
done
fetch_json "$a" http://127.0.0.1:3100/api/v1/nodes "$token" | grep -q native-b || fail "data lost on upgrade"
echo "native-install-it: upgrade kept data, settings and the previous release" >&2

# ── 4. uninstall ──
stop_unit "$a" vibemachine-master
inside "$a" "/opt/vibemachine/current/install.sh --uninstall" | sed 's/^/  a: /' >&2
inside "$a" "test ! -e /opt/vibemachine && test ! -e /usr/local/bin/vibem && test ! -e /etc/systemd/system/vibemachine-master.service" ||
  fail "uninstall left the app behind"
inside "$a" "test -f /var/lib/vibemachine/master/vibemachine.db && test -f /etc/vibemachine/vibemachine.env" ||
  fail "uninstall removed data or settings"
inside "$b" "/opt/vibemachine/current/install.sh --uninstall --purge" | sed 's/^/  b: /' >&2
inside "$b" "test ! -e /var/lib/vibemachine && test ! -e /etc/vibemachine" || fail "--purge kept data"
echo "native-install-it: ok — install, master healthy, node joined, upgrade, uninstall (data kept / purged)" >&2
echo "native-install-it: done in ${SECONDS} s" >&2
