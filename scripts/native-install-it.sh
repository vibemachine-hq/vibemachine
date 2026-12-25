#!/usr/bin/env bash
# Native install in clean Debian containers (task VM-582): builds the bundle (scripts/native-bundle.sh) and
#   1. installs it as master (machine a, as the default system user vibemachine, VM-1665): files, settings, commands, units; the master started with its unit's
#      ExecStart, Environment and EnvironmentFile (no systemd in a plain container) becomes healthy and finds the
#      bundled gitleaks (VM-906);
#   2. installs it as node on machine b through the one-liner (`install.sh --native`, VM-1484: the bundle from a release
#      dir, its .sha256 checked, a bad one refused) with --user vibemachine --master/--token: the system user is created, the node
#      joins as that user, its unit's command connects it and the master gets its heartbeats; the installed node finds
#      the clone step script its build ships and clones a repo fresh with it (host runs, VM-972);
#   3. upgrades machine a with a newer bundle: current moves, the previous release stays, data and settings stay;
#   4. `vibem self-update` (task VM-583) with a test-only systemctl (scripts/native-systemctl-shim.sh: the run's
#      Docker proxy cannot boot systemd): the master from a URL (backup, switch, restart, healthy), a bad checksum
#      refused, a release whose master dies rolled back (old release current and healthy again, data kept), the node
#      from a file (healthy = an agent started after the restart connected to the master); without --to (task VM-590)
#      the master from its bundle directory, then up to date, and the node from the master's
#      GET /api/v1/native-bundles with its node token;
#   4b. `install.sh --update` (VM-1485) on both: the master updated, a no-op, a broken release rolled back with the
#      backup restored; the node refused past its master's version, then updated;
#   5. uninstalls: app, units and commands go, data and settings stay; --purge removes them and the system user
#      install.sh created, never a user that existed before (VM-670).
# Real systemd enable/start needs a systemd machine (`vibem test-machine` or the owner): the shim stands in for it.
# The bundle carries this tree's build (dist/ of master, shared, node, agent-adapters and the CLI bundle: `pnpm build`
# first) over the image's, as in backup-it.sh, and this tree's install.sh.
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
arch="${name##*-linux-}"
# This tree's build in the bundle; the bundle's VERSION stays.
[ -f packages/cli/dist/bundle/vibem.mjs ] || { echo "native-install-it: no packages/cli/dist/bundle: pnpm build" >&2; exit 2; }
mkdir -p "$work/tree"
tar -C "$work/tree" -xzf "$bundle"
app="$work/tree/$name/app"
cp -r packages/cli/dist/bundle/. "$app/cli/dist/bundle/"
rm -rf "$app/master/dist" "$app/master/drizzle"
cp -r packages/master/dist packages/master/drizzle "$app/master/"
chmod 755 "$app/master/dist/main.js"
for pkg in shared node agent-adapters; do
  dest="$(readlink -f "$app/master/node_modules/@vibem/$pkg")"
  rm -rf "$dest/dist" && cp -r "packages/$pkg/dist" "$dest/"
  cp "packages/$pkg/package.json" "$dest/" # its exports map may have changed (VM-762)
done
cp images/native/install.sh "$work/tree/$name/install.sh"
bundle="$work/bundle-tree.tar.gz"
tar -C "$work/tree" --owner=0 --group=0 --numeric-owner -czf "$bundle" "$name"
# variant <version> [broken]: a bundle of this release with another VERSION (broken: the master and node entry points
# exit at once), with its .sha256, in $work/srv.
mkdir -p "$work/srv"
variant() {
  local v="$1" top="$work/var/vibemachine-$1-linux-$arch" f
  rm -rf "$work/var" && mkdir -p "$work/var"
  cp -a "$work/tree/$name" "$top"
  echo "$v" >"$top/VERSION"
  if [ "${2:-}" = broken ]; then
    for f in "$top/app/master/dist/main.js" "$top/app/master/node_modules/@vibem/node/dist/bin.js"; do
      rm -f "$f" && printf '#!/usr/bin/env node\nconsole.error("broken release");\nprocess.exit(3);\n' >"$f" && chmod 755 "$f"
    done
  fi
  tar -C "$work/var" --owner=0 --group=0 --numeric-owner -czf "$work/srv/$(basename "$top").tar.gz" "$(basename "$top")"
  (cd "$work/srv" && sha256sum "$(basename "$top").tar.gz" >"$(basename "$top").tar.gz.sha256")
  rm -rf "$work/var"
}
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
# unit_env <unit>: shell lines that load a unit's Environment= and then its EnvironmentFile (the file wins, as in
# systemd), for sh -c inside the machine.
unit_env() {
  echo "set -a; eval \"\$(sed -n 's/^Environment=//p' /etc/systemd/system/$1.service)\"; \
    . \$(sed -n 's/^EnvironmentFile=//p' /etc/systemd/system/$1.service); set +a"
}
# start_unit <machine> <unit> <log>: the unit's ExecStart with its environment as its User, in the background.
start_unit() {
  local user
  user="$(docker exec "$1" sed -n 's/^User=//p' "/etc/systemd/system/$2.service")"
  docker exec -d -u "$user" "$1" sh -c "echo \$\$ > /tmp/$2.pid; $(unit_env "$2"); \
    exec \$(sed -n 's/^ExecStart=//p' /etc/systemd/system/$2.service) >$3 2>&1"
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
# The mirror pre-push scan's gitleaks (VM-906): bundled, named by the master unit, run by the master's own code with
# the unit's environment.
inside "$a" "grep -qx 'Environment=VIBEM_GITLEAKS=/opt/vibemachine/current/bin/gitleaks' \
  /etc/systemd/system/vibemachine-master.service" || fail "master unit without VIBEM_GITLEAKS (VM-906)"
leaks="$(inside "$a" "$(unit_env vibemachine-master); cd /opt/vibemachine/current/master && \
  /opt/vibemachine/current/node/bin/node --input-type=module -e \"
    const m = await import('/opt/vibemachine/current/master/dist/git/mirror-scan.js');
    console.log(await m.hostGitleaks().version() ?? 'none');\"")" || fail "gitleaks check did not run"
case "$leaks" in "gitleaks v"[0-9]*) ;; *) fail "the master finds no bundled gitleaks (got: $leaks)" ;; esac
# Read as the service's own user (VM-1665: vibemachine by default; root without CAP_SYS_PTRACE cannot read it).
docker exec -u "$(inside "$a" "sed -n 's/^User=//p' /etc/systemd/system/vibemachine-master.service")" "$a" sh -c \
  "tr '\\0' '\\n' </proc/\$(cat /tmp/vibemachine-master.pid)/environ | grep -qx 'VIBEM_GITLEAKS=/opt/vibemachine/current/bin/gitleaks'" ||
  fail "the running master has no VIBEM_GITLEAKS"
echo "native-install-it: master runs the bundled $leaks" >&2
token="$(inside "$a" "vibem-master token create --name native-it" 2>/dev/null | tail -n1)"
join="$(fetch_json "$a" http://127.0.0.1:3100/api/v1/tokens "$token" POST '{"scope":"join","name":"native-it"}' |
  node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).secret)')"
echo "native-install-it: master healthy, join token issued" >&2
# git (VM-1849): the slim base has none; install.sh put it in, so the built-in git provider answers and a new project
# gets its repos (before: 'git init failed: spawn git ENOENT', 503).
inside "$a" "git --version >/dev/null" || fail "no git after the install (VM-1849)"
fetch_json "$a" http://127.0.0.1:3100/api/v1/git/providers/builtin/test "$token" POST '{}' |
  node -e 'const b=JSON.parse(require("fs").readFileSync(0,"utf8")); if (!b.ok) { console.error(JSON.stringify(b)); process.exit(1); }' ||
  fail "the built-in git provider is not reachable"
fetch_json "$a" http://127.0.0.1:3100/api/v1/projects "$token" POST '{"name":"Native git"}' >/dev/null ||
  fail "creating a project on the built-in git provider failed"
echo "native-install-it: git installed, the built-in git provider answers, a project was created (VM-1849)" >&2
# Containers reach the master and its built-in git (VM-2906): the settings name machine a's own address, not loopback,
# and git in machine b (another container) reads the new project's repo at the URL the master stored for it.
a_ip="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$a")"
inside "$a" "grep -qx 'VIBEM_RUN_MASTER_URL=http://$a_ip:3100' /etc/vibemachine/vibemachine.env" ||
  fail "vibemachine.env does not name the master's address $a_ip (VM-2906)"
remote="$(fetch_json "$a" http://127.0.0.1:3100/api/v1/projects/native-git/repos "$token" |
  node -e 'const b=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write((b.items??b)[0].remote)')"
[ "$remote" = "http://$a_ip:3100/git/native-git-workspace.git" ] || fail "the built-in repo's remote is $remote (VM-2906)"

# ── 2. node, through the one-liner (VM-1484) ──
# install.sh --native fetches the release's bundle (a file:// release dir here; a curl stand-in that copies, the slim
# image has none), checks its .sha256 and runs the bundle's installer. A bundle that does not match is refused first.
rel="v${name#vibemachine-}"
rel="${rel%-linux-*}"
inside "$b" "mkdir -p /srv/rel/download/$rel /srv/rel/download/v9.9.9"
docker cp "$bundle" "$b:/srv/rel/download/$rel/$name.tar.gz"
inside "$b" "cd /srv/rel/download/$rel && sha256sum $name.tar.gz > $name.tar.gz.sha256"
bad="vibemachine-9.9.9-linux-$arch"
inside "$b" "cp /srv/rel/download/$rel/$name.tar.gz /srv/rel/download/v9.9.9/$bad.tar.gz &&
  echo '0000000000000000000000000000000000000000000000000000000000000000  $bad.tar.gz' > /srv/rel/download/v9.9.9/$bad.tar.gz.sha256"
docker cp install.sh "$b:/tmp/oneliner.sh"
# shellcheck disable=SC2016 # the stand-in's own variables
printf '%s\n' '#!/bin/sh' 'while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; -*) shift ;; *) url="$1"; shift ;; esac; done' \
  'cp "${url#file://}" "$out"' >"$work/curl"
chmod 755 "$work/curl"
docker cp "$work/curl" "$b:/usr/local/bin/curl"
if out="$(inside "$b" "VIBEM_INSTALL_RELEASES_URL=file:///srv/rel sh /tmp/oneliner.sh --native --no-docker --role node --version v9.9.9 --master http://$a:3100 --token x" 2>&1)"; then
  fail "install.sh --native installed a bundle with a wrong checksum"
fi
case "$out" in *"does not match its checksum: refused"*) ;; *) fail "wrong checksum not refused clearly: $out" ;; esac
inside "$b" "test ! -e /opt/vibemachine" || fail "a refused bundle left files"
inside "$b" "VIBEM_INSTALL_RELEASES_URL=file:///srv/rel sh /tmp/oneliner.sh --native --no-docker --role node --version $rel \
  --user vibemachine --master http://$a:3100 --token $join --name native-b" | sed 's/^/  b: /' >&2
echo "native-install-it: install.sh --native installed the $rel bundle (checksum checked, a bad one refused)" >&2
inside "$b" "test -f /var/lib/vibemachine/node/node.json" || fail "node did not join"
[ "$(inside "$b" 'stat -c %U /var/lib/vibemachine/node/node.json')" = vibemachine ] || fail "node config not owned by the user"
inside "$b" "grep -qx 'User=vibemachine' /etc/systemd/system/vibemachine-node.service" || fail "unit user"
inside "$b" "grep -qx 'MemoryMax=512M' /etc/systemd/system/vibemachine-node.service" || fail "node unit without its memory cap (VM-672)"
inside "$a" "grep -qx 'MemoryMax=1G' /etc/systemd/system/vibemachine-master.service" || fail "master unit without its memory cap (VM-672)"
start_unit "$b" vibemachine-node /tmp/node.log
online=""
for _ in $(seq 60); do
  online="$(fetch_json "$a" http://127.0.0.1:3100/api/v1/nodes "$token" 2>/dev/null |
    node -e 'const b=JSON.parse(require("fs").readFileSync(0,"utf8")); const n=(b.items??b).find(x=>x.name==="native-b"); process.stdout.write(n?.last_heartbeat ? n.status : "")' || true)"
  [ "$online" = ready ] && break
  sleep 1
done
[ "$online" = ready ] || fail "node native-b is not ready (status: ${online:-missing})"
# The node reports the build it runs (VM-671): version + commit of the node build in the bundle, the identity a bundle
# cut without --version carries as its VERSION (native-bundle.sh).
want_build="$(node scripts/build-info.mjs --ident-of "$(readlink -f "$app/master/node_modules/@vibem/node")/dist/build-info.json")"
got_build="$(fetch_json "$a" http://127.0.0.1:3100/api/v1/nodes "$token" |
  node -e 'const b=JSON.parse(require("fs").readFileSync(0,"utf8")); process.stdout.write((b.items??b).find(x=>x.name==="native-b")?.build ?? "")')"
[ "$got_build" = "$want_build" ] || fail "node build is '$got_build', the bundle's build is '$want_build'"
echo "native-install-it: node joined, heartbeats arrive (ready)" >&2
docker exec -e T="$token" "$b" sh -c "git -c http.extraHeader=\"Authorization: Basic \$(printf 'owner:%s' \"\$T\" | base64 -w0)\" \
  clone -q '$remote' /tmp/native-git && rm -rf /tmp/native-git" || fail "another container cannot clone $remote (VM-2906)"
echo "native-install-it: another container clones the built-in repo at $remote (VM-2906)" >&2
# Host runs clone themselves from a native install (VM-972): the installed node finds the clone step script its build
# ships (no source tree here) and the script clones a repo with the bundled Node — fresh, no alternates.
clone_script="$(inside "$b" "cd /opt/vibemachine/current/master && /opt/vibemachine/current/node/bin/node --input-type=module -e \"
    const m = await import('/opt/vibemachine/current/master/node_modules/@vibem/node/dist/runs.js');
    console.log(m.hostCloneScript() ?? 'none');\"")" || fail "clone script lookup did not run"
case "$clone_script" in /opt/vibemachine/*/vibem-clone.mjs) ;; *) fail "the installed node finds no clone step script (got: $clone_script)" ;; esac
# A node that runs host sessions has git: install.sh put it in (VM-1849; the slim base has none).
inside "$b" "git --version >/dev/null" || fail "no git on the node after the install (VM-1849)"
inside "$b" "set -e; rm -rf /tmp/vc && mkdir -p /tmp/vc/meta && git init -q --bare -b main /tmp/vc/up.git &&
  git init -q -b main /tmp/vc/seed && cd /tmp/vc/seed && echo hi > a.txt && git add a.txt &&
  git -c user.name=it -c user.email=it@it commit -qm seed && git push -q /tmp/vc/up.git main &&
  printf '%s' '{\"version\":1,\"branch\":\"vibem/run-NATIVE\",\"repos\":[{\"name\":\"workspace\",\"role\":\"workspace\",\"dir\":\"/tmp/vc/ws\",\"remote\":\"/tmp/vc/up.git\",\"track\":\"main\"}]}' > /tmp/vc/meta/clone-plan.json &&
  /opt/vibemachine/current/node/bin/node $clone_script /tmp/vc/meta/clone-plan.json 2>/tmp/vc/clone.log" ||
  fail "the bundled clone step failed: $(inside "$b" 'cat /tmp/vc/clone.log' || true)"
inside "$b" "grep -q '^vibem: clone: ok' /tmp/vc/clone.log && test -f /tmp/vc/ws/a.txt && ! test -e /tmp/vc/ws/.git/objects/info/alternates" ||
  fail "the bundled clone step did not clone fresh: $(inside "$b" 'cat /tmp/vc/clone.log' || true)"
inside "$b" "rm -rf /tmp/vc"
echo "native-install-it: the installed node's clone step script clones fresh (VM-972)" >&2

# ── 3. upgrade ──
stop_unit "$a" vibemachine-master
inside "$a" "cp -a /tmp/$name /tmp/next && echo 1.0.1-it > /tmp/next/VERSION && /tmp/next/install.sh --port 3999 --memory-max 1536M" |
  sed 's/^/  a: /' >&2
[ "$(inside "$a" 'readlink /opt/vibemachine/current')" = releases/1.0.1-it ] || fail "current is not the new release"
[ "$(inside "$a" 'readlink /opt/vibemachine/previous')" = "releases/$(inside "$a" "cat /tmp/$name/VERSION")" ] || fail "previous release not kept"
inside "$a" "grep -q '^VIBEM_PORT=3100' /etc/vibemachine/vibemachine.env" || fail "settings not kept on upgrade"
inside "$a" "grep -qx 'MemoryMax=1536M' /etc/systemd/system/vibemachine-master.service" || fail "--memory-max not applied"
start_unit "$a" vibemachine-master /tmp/master.log
for _ in $(seq 60); do
  fetch_json "$a" http://127.0.0.1:3100/api/v1/health >/dev/null 2>&1 && break
  sleep 1
done
fetch_json "$a" http://127.0.0.1:3100/api/v1/nodes "$token" | grep -q native-b || fail "data lost on upgrade"
echo "native-install-it: upgrade kept data, settings and the previous release" >&2

# ── 4. self-update ──
variant 1.0.2-it
variant 1.0.3-broken broken
variant 1.0.4-it
for m in "$a" "$b"; do
  docker cp scripts/native-systemctl-shim.sh "$m:/usr/local/sbin/systemctl"
  inside "$m" "chmod 755 /usr/local/sbin/systemctl && mkdir -p /run/systemd/system /tmp/srv"
  docker cp "$work/srv/." "$m:/tmp/srv/"
done
# The master's bundles over HTTP (inside machine a).
docker exec -d "$a" /opt/vibemachine/current/node/bin/node -e '
  const fs = require("fs"), path = require("path");
  require("http").createServer((q, r) => {
    const f = path.join("/tmp/srv", path.basename(decodeURIComponent(q.url)));
    if (!fs.existsSync(f)) { r.writeHead(404).end(); return; }
    r.writeHead(200, { "content-length": fs.statSync(f).size }); fs.createReadStream(f).pipe(r);
  }).listen(3105, "127.0.0.1");'
good="vibemachine-1.0.2-it-linux-$arch.tar.gz"
bad="vibemachine-1.0.3-broken-linux-$arch.tar.gz"
# self_update <machine> <args…>: the JSON result in $out, the exit code in $rc.
self_update() {
  local m="$1"
  shift
  rc=0
  docker exec "$m" vibem self-update --json "$@" >"$work/out.json" 2>"$work/err.log" || rc=$?
  sed "s/^/  $(printf '%s' "${m#vibem-test-native-}" | cut -c1): /" "$work/err.log" >&2
  out="$(cat "$work/out.json")"
}
status_of() { node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).status)'; }
self_update "$a" --to "http://127.0.0.1:3105/$good"
[ "$rc" = 0 ] && [ "$(status_of <<<"$out")" = updated ] || fail "self-update of the master: exit $rc $out"
[ "$(inside "$a" 'readlink /opt/vibemachine/current')" = releases/1.0.2-it ] || fail "current is not 1.0.2-it"
[ "$(inside "$a" 'readlink /opt/vibemachine/previous')" = releases/1.0.1-it ] || fail "previous is not 1.0.1-it"
backup="$(node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).backup ?? "")' <<<"$out")"
inside "$a" "test -f '$backup/manifest.json'" || fail "no master backup before the switch ($backup)"
fetch_json "$a" http://127.0.0.1:3100/api/v1/health >/dev/null || fail "master not healthy after self-update"
inside "$a" "test ! -e /opt/vibemachine/releases/.update-*" 2>/dev/null || fail "self-update left its work dir"
inside "$a" "grep -qx 'MemoryMax=1536M' /etc/systemd/system/vibemachine-master.service" || fail "self-update lost --memory-max"
echo "native-install-it: self-update from a URL: backup, switch, restart, healthy" >&2

inside "$a" "cp /tmp/srv/$good /tmp/srv/tampered.tar.gz && echo '$(printf '0%.0s' $(seq 64))  x' > /tmp/srv/tampered.tar.gz.sha256"
self_update "$a" --to /tmp/srv/tampered.tar.gz
[ "$rc" = 1 ] && [ -z "$out" ] || fail "a bad checksum was not refused (exit $rc)"
[ "$(inside "$a" 'readlink /opt/vibemachine/current')" = releases/1.0.2-it ] || fail "a refused bundle changed current"
echo "native-install-it: a bundle with a wrong sha256 is refused, nothing changes" >&2

self_update "$a" --to "/tmp/srv/$bad" --health-timeout 20
[ "$rc" = 1 ] && [ "$(status_of <<<"$out")" = rolled_back ] || fail "broken release not rolled back: exit $rc $out"
[ "$(inside "$a" 'readlink /opt/vibemachine/current')" = releases/1.0.2-it ] || fail "rollback did not restore current"
inside "$a" "test ! -e /opt/vibemachine/releases/1.0.3-broken" || fail "the failed release was kept"
[ "$(inside "$a" 'readlink /opt/vibemachine/previous')" = releases/1.0.1-it ] || fail "rollback lost previous (VM-669)"
inside "$a" "test -f /opt/vibemachine/releases/1.0.1-it/VERSION" || fail "rollback deleted the older release (VM-669)"
inside "$a" "grep -qx 'VIBEM_INSTALL_VERSION=1.0.2-it' /etc/vibemachine/install.conf" || fail "install.conf does not name the restored release after the rollback (VM-668)"
fetch_json "$a" http://127.0.0.1:3100/api/v1/health >/dev/null || fail "master not healthy after the rollback"
fetch_json "$a" http://127.0.0.1:3100/api/v1/nodes "$token" | grep -q native-b || fail "data lost in the rollback"
echo "native-install-it: a release whose master dies is rolled back; the old one is healthy, data kept" >&2

# A root unit of another role in the same unit dir must not take the node's user (VM-20: install.conf decides).
inside "$b" "printf '[Service]\nUser=root\n' > /etc/systemd/system/vibemachine-master.service"
self_update "$b" --to "/tmp/srv/$good"
inside "$b" "rm /etc/systemd/system/vibemachine-master.service"
inside "$b" "grep -qx 'User=vibemachine' /etc/systemd/system/vibemachine-node.service" || fail "node self-update changed the unit's user"
[ "$rc" = 0 ] && [ "$(status_of <<<"$out")" = updated ] || fail "self-update of the node: exit $rc $out"
[ "$(inside "$b" 'readlink /opt/vibemachine/current')" = releases/1.0.2-it ] || fail "node: current is not 1.0.2-it"
[ "$(inside "$b" 'stat -c %U /var/lib/vibemachine/node/node-health.json')" = vibemachine ] || fail "node agent not run as its user"
self_update "$b" --to "/tmp/srv/$bad" --health-timeout 20
[ "$rc" = 1 ] && [ "$(status_of <<<"$out")" = rolled_back ] || fail "broken node release not rolled back: exit $rc $out"
[ "$(inside "$b" 'readlink /opt/vibemachine/current')" = releases/1.0.2-it ] || fail "node rollback did not restore current"
echo "native-install-it: node self-update healthy (agent restarted, connected); a broken one rolled back" >&2

# Without --to (task VM-590): the master's bundle directory, then the node through the master's API.
latest="vibemachine-1.0.4-it-linux-$arch.tar.gz"
self_update "$a"
[ "$rc" = 1 ] && [ -z "$out" ] && grep -q 'no bundle for linux/' "$work/err.log" || fail "an empty bundle dir was not refused (exit $rc)"
inside "$a" "mkdir -p /var/lib/vibemachine/master/bundles && cp /tmp/srv/$latest /tmp/srv/$latest.sha256 /tmp/srv/$good \
  /tmp/srv/$good.sha256 /var/lib/vibemachine/master/bundles/"
listed="$(fetch_json "$a" "http://127.0.0.1:3100/api/v1/native-bundles?filter[arch]=$arch" "$token" |
  node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).items.map((b) => b.version).join(","))')"
[ "$listed" = 1.0.4-it,1.0.2-it ] || fail "the master lists its bundles as '$listed'"
self_update "$a"
[ "$rc" = 0 ] && [ "$(status_of <<<"$out")" = updated ] || fail "self-update of the master from its bundle dir: exit $rc $out"
[ "$(inside "$a" 'readlink /opt/vibemachine/current')" = releases/1.0.4-it ] || fail "master: current is not 1.0.4-it"
grep -q "bundle $latest from /var/lib/vibemachine/master/bundles (the newest)" "$work/err.log" || fail "master: picked bundle not named"
self_update "$a"
[ "$rc" = 0 ] && [ "$(status_of <<<"$out")" = up_to_date ] || fail "master on the newest bundle is not up to date: exit $rc $out"
self_update "$b"
[ "$rc" = 0 ] && [ "$(status_of <<<"$out")" = updated ] || fail "self-update of the node from the master: exit $rc $out"
[ "$(inside "$b" 'readlink /opt/vibemachine/current')" = releases/1.0.4-it ] || fail "node: current is not 1.0.4-it"
grep -q "bundle $latest from the master at http://$a:3100" "$work/err.log" || fail "node: bundle not fetched from the master"
echo "native-install-it: self-update without --to: the master from its bundle dir, the node from the master (node token)" >&2

# ── 4b. install.sh --update (VM-1485) ──
# The one-liner on both machines from a file:// release dir: the master to another release (bundle checked, then
# vibem self-update), the same release again a no-op, a release whose master dies rolled back with the backup
# restored; the node refused past its master's version (the tree's package version), then updated.
pv="$(node -p 'require("./package.json").version')"
up="$pv-it.1"
upbad="$pv-it.2-broken"
variant "$up"
variant "$upbad" broken
docker cp "$work/curl" "$a:/usr/local/bin/curl"
docker cp install.sh "$a:/tmp/oneliner.sh"
for m in "$a" "$b"; do
  for v in "$up" "$upbad"; do
    inside "$m" "mkdir -p /srv/rel/download/v$v"
    docker cp "$work/srv/vibemachine-$v-linux-$arch.tar.gz" "$m:/srv/rel/download/v$v/"
    docker cp "$work/srv/vibemachine-$v-linux-$arch.tar.gz.sha256" "$m:/srv/rel/download/v$v/"
  done
done
# update <machine> <args…>: output in $out, exit code in $rc.
update() {
  local m="$1"
  shift
  rc=0
  out="$(inside "$m" "VIBEM_INSTALL_RELEASES_URL=file:///srv/rel VIBEM_INSTALL_HEALTH_TIMEOUT=20 sh /tmp/oneliner.sh --update $*" 2>&1)" || rc=$?
  printf '%s\n' "$out" | sed "s/^/  $(printf '%s' "${m#vibem-test-native-}" | cut -c1): /" >&2
}
update "$a" --version "v$up"
[ "$rc" = 0 ] && grep -q "Updated: 1.0.4-it → $up" <<<"$out" || fail "install.sh --update of the master: exit $rc"
grep -q "backup: /var/lib/vibemachine/master/backups/" <<<"$out" || fail "install.sh --update took no backup"
[ "$(inside "$a" 'readlink /opt/vibemachine/current')" = "releases/$up" ] || fail "master: current is not $up"
fetch_json "$a" http://127.0.0.1:3100/api/v1/health >/dev/null || fail "master not healthy after install.sh --update"
inside "$a" "! ls -d /opt/.vibemachine-install.* 2>/dev/null" || fail "install.sh --update left its download dir"
update "$a" --version "v$up"
[ "$rc" = 0 ] && grep -q "Already on $up: nothing to do" <<<"$out" || fail "--update to the running release did something: exit $rc"
update "$a" --version "v$upbad"
[ "$rc" = 1 ] && grep -q "restoring the backup /var/lib/vibemachine/master/backups/" <<<"$out" || fail "broken release: exit $rc, no restore"
grep -q "rolled back: $up runs again" <<<"$out" || fail "install.sh --update did not roll the broken release back"
[ "$(inside "$a" 'readlink /opt/vibemachine/current')" = "releases/$up" ] || fail "the rollback did not restore current"
fetch_json "$a" http://127.0.0.1:3100/api/v1/health >/dev/null || fail "master not healthy after the rolled-back update"
fetch_json "$a" http://127.0.0.1:3100/api/v1/nodes "$token" | grep -q native-b || fail "data lost in the rolled-back update"
update "$b" --version v9.9.9
[ "$rc" = 3 ] && grep -q "runs $pv: a node never goes ahead of its master" <<<"$out" || fail "node --update past its master: exit $rc"
[ "$(inside "$b" 'readlink /opt/vibemachine/current')" = releases/1.0.4-it ] || fail "a refused node update changed current"
update "$b" --version "v$up"
[ "$rc" = 0 ] && grep -q "Updated: 1.0.4-it → $up" <<<"$out" || fail "install.sh --update of the node: exit $rc"
[ "$(inside "$b" 'readlink /opt/vibemachine/current')" = "releases/$up" ] || fail "node: current is not $up"
echo "native-install-it: install.sh --update: master updated (backup), no-op, broken release rolled back with the backup; node refused past its master, then updated" >&2

# ── 5. uninstall ──
stop_unit "$a" vibemachine-master
inside "$a" "/opt/vibemachine/current/install.sh --uninstall" | sed 's/^/  a: /' >&2
inside "$a" "test ! -e /opt/vibemachine && test ! -e /usr/local/bin/vibem && test ! -e /etc/systemd/system/vibemachine-master.service" ||
  fail "uninstall left the app behind"
inside "$a" "test -f /var/lib/vibemachine/master/vibemachine.db && test -f /etc/vibemachine/vibemachine.env" ||
  fail "uninstall removed data or settings"
inside "$b" "/opt/vibemachine/current/install.sh --uninstall --purge" | sed 's/^/  b: /' >&2
inside "$b" "test ! -e /var/lib/vibemachine && test ! -e /etc/vibemachine" || fail "--purge kept data"
inside "$b" "! id vibemachine >/dev/null 2>&1" || fail "--purge kept the system user install.sh created (VM-670)"
# A user that existed before the install is never removed, not even by --purge.
inside "$a" "useradd --system --no-create-home --shell /usr/sbin/nologin vmown && /tmp/$name/install.sh --role master --user vmown --no-start" |
  sed 's/^/  a: /' >&2
inside "$a" "grep -qx VIBEM_INSTALL_USER_CREATED=0 /etc/vibemachine/install.conf" || fail "a pre-existing user marked as created"
inside "$a" "/opt/vibemachine/current/install.sh --uninstall --purge" | sed 's/^/  a: /' >&2
inside "$a" "id vmown >/dev/null && test ! -e /etc/vibemachine" || fail "--purge removed a pre-existing user (VM-670)"
echo "native-install-it: ok — install, master healthy, node joined, upgrade, self-update + rollback, uninstall (data kept / purged)" >&2
echo "native-install-it: done in ${SECONDS} s" >&2
