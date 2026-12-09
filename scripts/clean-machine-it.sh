#!/usr/bin/env bash
# Clean-machine check of the public install path (task VM-1336): install.sh, first-run setup, a node joining with the
# one line, a dev run on it, the one-click update and its automatic rollback, --from-source, --uninstall/--purge — on
# Debian 13 and Ubuntu 24.04 "machines" with Docker from get.docker.com. Needs a run's test machine (VM-534):
#
#   vibem test-machine create --node <n> --memory-mb 4096        # amd64 node = amd64; an arm64 node = arm64
#   VIBEM_IT_TEST_MACHINE=<id> scripts/clean-machine-it.sh        # ~20 min (the source build ~10 of them)
#
# The test machine itself (Debian 12, Docker 20.10) is too old to be the clean machine: it hosts two privileged nested
# machines on a network of their own, `vibem-deb13` (debian:trixie) and `vibem-ubu24` (ubuntu:24.04), each with
# docker-ce from get.docker.com. Their dockerd gets the cgroup v2 delegation docker:dind does (before its first start:
# otherwise every container fails with "cannot enter cgroupv2 … threaded").
#
# Two modes:
# - Stand-in (default; no published images needed): `--from-source` of VIBEM_IT_CLEAN_REF (default develop) from
#   GitHub builds the images on vibem-deb13; they are restamped as three releases (OLD, NEW and BAD, whose health check
#   always fails) in a TLS registry `reg.test:5443` (the GHCR stand-in; its CA in certs.d and NODE_EXTRA_CA_CERTS), and
#   nginx on :8088 serves `<tag>/install.sh` + compose files and `api/releases/latest` (the raw.githubusercontent and
#   GitHub API stand-ins), all through install.sh's own hooks (VIBEM_INSTALL_RAW_URL/_API_URL, VIBEM_REGISTRY,
#   VIBEM_INSTALL_EXTRA_COMPOSE → VIBEM_UPDATE_IMAGE, VIBEM_SELF_UPDATE_RAW_URL).
# - GHCR (VIBEM_IT_CLEAN_GHCR_OLD=<tag> VIBEM_IT_CLEAN_GHCR_NEW=<tag>, both published): no build and no stand-ins; the
#   master installs OLD from ghcr.io with the real one-liner, the node joins, and Update now goes to NEW (channel
#   prerelease when NEW is an rc or a nightly). The bad-image rollback needs a release that never gets healthy, so it
#   runs only in the stand-in mode.
#
# Phases (VIBEM_IT_CLEAN_PHASES, comma list, default all of the mode): machines source mirror release node run update
# rollback ubuntu cleanup. Every check prints `clean-it: PASS|FAIL <what>`; the exit code is the number of FAILs (capped
# at 100). VIBEM_IT_CLEAN_KEEP=1 keeps the nested machines (cleanup skipped). The Codex account of the dev run has a
# dummy key: the run goes through placement, workspace, tools and the run container on the node and ends at the
# provider's 401, so no provider limits are used.
set -euo pipefail
cd "$(dirname "$0")/.."
tm=${VIBEM_IT_TEST_MACHINE:?set VIBEM_IT_TEST_MACHINE to a test machine id (vibem test-machine create --node <n>)}
ref=${VIBEM_IT_CLEAN_REF:-develop}
gh_old=${VIBEM_IT_CLEAN_GHCR_OLD:-}
gh_new=${VIBEM_IT_CLEAN_GHCR_NEW:-}
if [ -n "$gh_old$gh_new" ] && { [ -z "$gh_old" ] || [ -z "$gh_new" ]; }; then
  echo "clean-machine-it: the GHCR mode needs both VIBEM_IT_CLEAN_GHCR_OLD and VIBEM_IT_CLEAN_GHCR_NEW" >&2
  exit 2
fi
if [ -n "$gh_old" ]; then
  mode=ghcr
  default_phases=machines,release,node,run,update,ubuntu,cleanup
else
  mode=standin
  default_phases=machines,source,mirror,release,node,run,update,rollback,ubuntu,cleanup
fi
phases=${VIBEM_IT_CLEAN_PHASES:-$default_phases}
[ "${VIBEM_IT_CLEAN_KEEP:-0}" = 1 ] && phases=${phases//,cleanup/}

# Settings every phase script gets (sh variables at the top of the script sent to the test machine).
preamble() {
  cat <<EOF
set -u
MODE='$mode'
REF='$ref'
OLD='${gh_old:-v0.90.0}'
NEW='${gh_new:-v0.90.1}'
BAD='v0.90.2'
EOF
  cat <<'EOF'
RAW_GH=https://raw.githubusercontent.com/vibemachine-hq/vibemachine
pass() { echo "clean-it: PASS $*"; }
fail() { echo "clean-it: FAIL $*"; }
check() { # check <what> <command…>: PASS when the command succeeds
  what=$1; shift
  if "$@" >/dev/null 2>&1; then pass "$what"; else fail "$what"; fi
}
# on <machine> <script on stdin>: run sh inside a nested machine with the same settings.
on() { m=$1; { declare_settings; cat; } | docker exec -i "$m" sh -s; }
declare_settings() {
  printf "set -u\nMODE='%s'\nREF='%s'\nOLD='%s'\nNEW='%s'\nBAD='%s'\nRAW_GH='%s'\n" "$MODE" "$REF" "$OLD" "$NEW" "$BAD" "$RAW_GH"
  cat <<'IN'
pass() { echo "clean-it: PASS $*"; }
fail() { echo "clean-it: FAIL $*"; }
A=http://127.0.0.1:3100/api/v1
api() { m=$1; p=$2; shift 2; curl -sS -m 20 -b /root/cj -X "$m" -H 'content-type: application/json' "$A$p" "$@"; }
login() { curl -sS -m 10 -c /root/cj -o /dev/null -w '%{http_code}' -H 'content-type: application/json' -d "{\"password\":\"$(cat /root/owner-pw)\"}" "$A/auth/login"; }
setup() { # setup <install log>: first-run setup with the code the log printed
  code=$(sed -n 's/.*setup code \([A-Z0-9-]*\) and.*/\1/p' "$1" | tail -n1)
  [ -f /root/owner-pw ] || { echo "clean-it-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')" >/root/owner-pw; chmod 600 /root/owner-pw; }
  curl -sS -m 20 -c /root/cj -o /dev/null -w '%{http_code}' -H 'content-type: application/json' \
    -d "{\"password\":\"$(cat /root/owner-pw)\",\"setup_code\":\"$code\",\"tools\":\"none\",\"git\":{\"kind\":\"builtin\"}}" "$A/auth/setup"
}
json() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" | head -n1; }
quiet() { grep -v 'Pull\|Download\|Extract\|Waiting\|Verifying\|Digest\|Status:\|Already\|Skipped\| Volume \| Network \|^#'; }
# wait_update <seconds>: polls /system/update until the apply run ends (re-login across master restarts); prints it.
wait_update() {
  i=0; s=''
  while [ $i -lt "$1" ]; do
    sleep 5; i=$((i + 5))
    s=$(api GET /system/update 2>/dev/null || true)
    case "$s" in *'"current"'*) ;; *) login >/dev/null 2>&1 || true; continue ;; esac
    echo "$s" | grep -q '"run":{[^}]*"status":"\(succeeded\|failed\|cancelled\)' && break
  done
  echo "$s"
}
IN
}
EOF
}

# phase <name> <script>: sends the preamble + script to the test machine, echoes the output and counts FAILs.
fails=0
phase() {
  local name=$1 out
  case ",$phases," in *",$name,"*) ;; *) return 0 ;; esac
  echo "== clean-it phase $name ($(date -u +%H:%M:%S))"
  out=$({ preamble; cat; echo 'echo clean-it: phase-end'; } | vibem test-machine exec "$tm" --timeout 3000 2>&1 | grep -v '^vibem:' || true)
  printf '%s\n' "$out"
  fails=$((fails + $(printf '%s\n' "$out" | grep -c '^clean-it: FAIL' || true)))
  # A phase that broke off (syntax error, set -u, a killed exec) is a failure too.
  if ! printf '%s\n' "$out" | grep -q '^clean-it: phase-end$'; then
    echo "clean-it: FAIL phase $name did not finish"
    fails=$((fails + 1))
  fi
}

phase machines <<'EOF'
docker network inspect vibem-lan >/dev/null 2>&1 || docker network create vibem-lan >/dev/null
mk() { # mk <name> <image> <memory>
  docker rm -f "$1" >/dev/null 2>&1 || true
  docker volume rm "$1-docker" >/dev/null 2>&1 || true
  docker run -d --privileged --cgroupns private --name "$1" --hostname "$1" --network vibem-lan --memory "$3" \
    --memory-swap "$3" -v "$1-docker:/var/lib/docker" "$2" sleep infinity >/dev/null
  docker exec -i "$1" sh -s <<'M'
mkdir -p /sys/fs/cgroup/init
xargs -rn1 </sys/fs/cgroup/cgroup.procs >/sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
for c in $(cat /sys/fs/cgroup/cgroup.controllers); do echo "+$c" >/sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || :; done
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update >/dev/null && apt-get -qq install -y curl ca-certificates iproute2 procps openssl >/dev/null 2>&1
curl -fsSL https://get.docker.com | sh >/tmp/get-docker.log 2>&1 || tail -n 5 /tmp/get-docker.log
M
  docker exec -d "$1" sh -c 'dockerd >/var/log/dockerd.log 2>&1'
  i=0
  until docker exec "$1" docker info >/dev/null 2>&1; do
    i=$((i + 1)); [ $i -lt 60 ] || { docker exec "$1" tail -n 20 /var/log/dockerd.log; break; }; sleep 1
  done
  docker exec "$1" sh -c '. /etc/os-release; echo "$PRETTY_NAME $(uname -m), Docker $(docker version --format {{.Server.Version}}), Compose $(docker compose version --short)"'
  if docker exec "$1" docker run --rm --memory 64m alpine:3.20 true >/dev/null 2>&1; then
    pass "$1: Docker runs memory-capped containers"
  else
    fail "$1: Docker runs memory-capped containers"
  fi
}
# The source build needs the memory first (VM-1392); the Ubuntu machine is made in the node phase.
mk vibem-deb13 debian:trixie 3800m
EOF

phase source <<'EOF'
on vibem-deb13 <<'S'
cd /root
curl -fsSL "$RAW_GH/$REF/install.sh" | sh -s -- --from-source --version "$REF" >/root/source.log 2>&1
rc=$?; quiet </root/source.log | tail -n 6
[ $rc = 0 ] && pass "--from-source $REF: exit 0" || fail "--from-source $REF: exit $rc (see /root/source.log)"
grep -q 'setup code' /root/source.log && pass "--from-source: setup code shown" || fail "--from-source: setup code shown"
case "$(curl -sS -m 10 $A/health)" in *'"status":"ok"'*) pass "--from-source: health ok" ;; *) fail "--from-source: health ok" ;; esac
[ "$(setup /root/source.log)" = 201 ] && pass "first-run setup (201)" || fail "first-run setup"
api GET /system/update | grep -q '"configured":true' && pass "self-update pipeline configured (install.sh-source)" || fail "self-update pipeline configured"
curl -fsSL "$RAW_GH/$REF/install.sh" | sh -s -- --uninstall >/root/uninstall.log 2>&1
[ -z "$(docker ps -aq --filter label=com.docker.compose.project=vibem)" ] && pass "--uninstall: containers removed" || fail "--uninstall: containers removed"
docker volume inspect vibem_vibem-data >/dev/null 2>&1 && [ -f /opt/vibemachine/.env ] && pass "--uninstall: data volume and dir kept" || fail "--uninstall: data volume and dir kept"
curl -fsSL "$RAW_GH/$REF/install.sh" | sh -s -- --from-source --version "$REF" >/root/source2.log 2>&1
grep -q 'setup was done before' /root/source2.log && [ "$(login)" = 200 ] && pass "re-install on the kept data: setup done, old password signs in" || fail "re-install on the kept data"
S
EOF

phase mirror <<'EOF'
on vibem-deb13 <<'S'
set -e
mkdir -p /root/reg && cd /root/reg
if [ ! -f reg.crt ]; then
  openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=vibem-clean-it-ca -keyout ca.key -out ca.crt 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -subj /CN=reg.test -keyout reg.key -out reg.csr 2>/dev/null
  printf 'subjectAltName=DNS:reg.test\n' >san.ext
  openssl x509 -req -in reg.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 2 -extfile san.ext -out reg.crt 2>/dev/null
fi
grep -q reg.test /etc/hosts || echo '127.0.0.1 reg.test' >>/etc/hosts
mkdir -p /etc/docker/certs.d/reg.test:5443 && cp ca.crt /etc/docker/certs.d/reg.test:5443/ca.crt
docker rm -f vibem-test-reg vibem-test-raw >/dev/null 2>&1 || true
docker run -d --name vibem-test-reg --memory 256m --restart no -p 5443:5443 -v /root/reg:/certs:ro -v vibem-test-regdata:/var/lib/registry \
  -e REGISTRY_HTTP_ADDR=0.0.0.0:5443 -e REGISTRY_HTTP_TLS_CERTIFICATE=/certs/reg.crt -e REGISTRY_HTTP_TLS_KEY=/certs/reg.key registry:2 >/dev/null
gw=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
echo "$gw" >/root/gw
for t in "$OLD" "$NEW" "$BAD"; do
  mkdir -p "/root/raw/$t"
  cp /opt/vibemachine/src/install.sh /opt/vibemachine/src/docker-compose.yml /opt/vibemachine/src/docker-compose.release.yml "/root/raw/$t/"
done
mkdir -p /root/raw/api/releases && printf '{"tag_name": "%s"}\n' "$OLD" >/root/raw/api/releases/latest
docker run -d --name vibem-test-raw --memory 64m --restart no -p 8088:80 -v /root/raw:/usr/share/nginx/html:ro nginx:alpine >/dev/null
# Releases: the source build restamped (the master's build-info version); BAD never gets healthy.
mkdir -p /root/stamp && cd /root/stamp
cat >Dockerfile <<DF
FROM vibemachine:$REF
ARG V
ARG BAD=0
USER root
RUN node -e "const f='/app/master/dist/build-info.json';const fs=require('fs');const j=JSON.parse(fs.readFileSync(f,'utf8'));j.version=process.argv[1];j.release=true;fs.writeFileSync(f,JSON.stringify(j))" "\$V" \\
 && if [ "\$BAD" = 1 ]; then printf '#!/bin/sh\nexit 1\n' >/usr/local/bin/vibem-healthcheck; fi
USER node
DF
sleep 2
for t in "$OLD" "$NEW"; do
  docker build -q --build-arg "V=${t#v}" -t "reg.test:5443/vibemachine-hq/vibemachine:$t" . >/dev/null
  docker tag "vibemachine-run:$REF" "reg.test:5443/vibemachine-hq/vibemachine-run:$t"
  docker push -q "reg.test:5443/vibemachine-hq/vibemachine:$t" >/dev/null
  docker push -q "reg.test:5443/vibemachine-hq/vibemachine-run:$t" >/dev/null
done
# Pulls must be real: no local copy of NEW (BAD is built and pushed in the rollback phase).
docker rmi "reg.test:5443/vibemachine-hq/vibemachine:$NEW" "reg.test:5443/vibemachine-hq/vibemachine-run:$NEW" >/dev/null
tags=$(curl -sS --cacert /root/reg/ca.crt https://reg.test:5443/v2/vibemachine-hq/vibemachine/tags/list)
echo "$tags"
case "$tags" in *"$OLD"*"$NEW"* | *"$NEW"*"$OLD"*) pass "stand-in registry holds $OLD and $NEW" ;; *) fail "stand-in registry holds $OLD and $NEW" ;; esac
curl -fsS -o /dev/null "http://$gw:8088/$NEW/install.sh" && pass "raw stand-in serves $NEW/install.sh" || fail "raw stand-in"
# The source install's data goes; the release install starts fresh.
curl -fsSL "$RAW_GH/$REF/install.sh" | sh -s -- --uninstall --purge >/root/purge.log 2>&1
[ ! -d /opt/vibemachine ] && ! docker volume inspect vibem_vibem-data >/dev/null 2>&1 && pass "--uninstall --purge: dir and volumes removed" || fail "--uninstall --purge"
S
EOF

phase release <<'EOF'
on vibem-deb13 <<'S'
cd /root
lan=$(ip -4 -o addr show eth0 | awk '{print $4}' | cut -d/ -f1); echo "$lan" >/root/lan
if [ "$MODE" = standin ]; then
  gw=$(cat /root/gw)
  mkdir -p /opt/vibemachine
  cat >/opt/vibemachine/test-mirror.yml <<YML
# clean-machine-it.sh: the GHCR / raw.githubusercontent stand-ins of this machine.
services:
  master:
    environment:
      VIBEM_UPDATE_IMAGE: reg.test:5443/vibemachine-hq/vibemachine
      VIBEM_SELF_UPDATE_RAW_URL: http://$gw:8088
      NODE_EXTRA_CA_CERTS: /run/vibem-test-ca.pem
    extra_hosts: ['reg.test:host-gateway']
    volumes: ['/root/reg/ca.crt:/run/vibem-test-ca.pem:ro']
YML
  export VIBEM_INSTALL_RAW_URL="http://$gw:8088" VIBEM_INSTALL_API_URL="http://$gw:8088/api" \
    VIBEM_REGISTRY=reg.test:5443/vibemachine-hq VIBEM_INSTALL_EXTRA_COMPOSE=test-mirror.yml
  # No --version: the latest release, from the releases API stand-in.
  curl -fsSL "$VIBEM_INSTALL_RAW_URL/$OLD/install.sh" | sh -s -- --host "$lan" >/root/release.log 2>&1
else
  curl -fsSL "$RAW_GH/main/install.sh" | sh -s -- --version "$OLD" --host "$lan" >/root/release.log 2>&1
fi
rc=$?; quiet </root/release.log | tail -n 5
[ $rc = 0 ] && pass "install $OLD: exit 0" || fail "install $OLD: exit $rc"
grep -q "VibeMachine $OLD is running: http://$lan:3100" /root/release.log && pass "install $OLD: URL on the LAN address" || fail "install $OLD: URL on the LAN address"
grep -q 'setup code' /root/release.log && pass "install $OLD: setup code shown" || fail "install $OLD: setup code shown"
case "$(curl -sS -m 10 $A/health)" in *'"status":"ok"'*) pass "install $OLD: health ok" ;; *) fail "install $OLD: health ok" ;; esac
[ "$(setup /root/release.log)" = 201 ] && pass "install $OLD: first-run setup (201)" || fail "install $OLD: first-run setup"
case "$NEW" in v[0-9]*.[0-9]*.[0-9]*-* | *nightly*) api PATCH /config -d '{"updates":{"channel":"prerelease"}}' >/dev/null ;; esac
s=$(api POST /system/update/check -d '{}'); echo "$s" | head -c 600; echo
echo "$s" | grep -q "\"image\":\"[^\"]*vibemachine:$OLD\"" && pass "master runs the $OLD image" || fail "master runs the $OLD image"
echo "$s" | grep -q "\"latest\":{\"version\":\"[^\"]*\",\"tag\":\"$NEW\"" && echo "$s" | grep -q '"available":true' && pass "update check: $NEW available" || fail "update check: $NEW available"
echo "$s" | grep -q '"configured":true' && pass "self-update pipeline configured" || fail "self-update pipeline configured"
S
EOF

phase node <<'EOF'
lan=$(docker exec vibem-deb13 cat /root/lan)
docker update --memory 2600m --memory-swap 2600m vibem-deb13 >/dev/null
docker rm -f vibem-ubu24 >/dev/null 2>&1 || true
docker volume rm vibem-ubu24-docker >/dev/null 2>&1 || true
docker run -d --privileged --cgroupns private --name vibem-ubu24 --hostname vibem-ubu24 --network vibem-lan --memory 1300m \
  --memory-swap 1300m -v vibem-ubu24-docker:/var/lib/docker ubuntu:24.04 sleep infinity >/dev/null
docker exec -i vibem-ubu24 sh -s <<'M'
mkdir -p /sys/fs/cgroup/init
xargs -rn1 </sys/fs/cgroup/cgroup.procs >/sys/fs/cgroup/init/cgroup.procs 2>/dev/null || :
for c in $(cat /sys/fs/cgroup/cgroup.controllers); do echo "+$c" >/sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || :; done
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update >/dev/null && apt-get -qq install -y curl ca-certificates iproute2 procps >/dev/null 2>&1
curl -fsSL https://get.docker.com | sh >/tmp/get-docker.log 2>&1 || tail -n 5 /tmp/get-docker.log
M
docker exec -d vibem-ubu24 sh -c 'dockerd >/var/log/dockerd.log 2>&1'
i=0; until docker exec vibem-ubu24 docker info >/dev/null 2>&1; do i=$((i + 1)); [ $i -lt 60 ] || break; sleep 1; done
docker exec vibem-ubu24 sh -c '. /etc/os-release; echo "$PRETTY_NAME $(uname -m), Docker $(docker version --format {{.Server.Version}}), Compose $(docker compose version --short)"'
if [ "$MODE" = standin ]; then
  docker exec vibem-ubu24 sh -c "mkdir -p /etc/docker/certs.d/reg.test:5443; echo '$lan reg.test' >>/etc/hosts"
  docker exec vibem-deb13 cat /root/reg/ca.crt | docker exec -i vibem-ubu24 sh -c 'cat >/etc/docker/certs.d/reg.test:5443/ca.crt; cp /etc/docker/certs.d/reg.test:5443/ca.crt /root/ca.crt'
fi
tok=$(docker exec vibem-deb13 sh -c "curl -sS -b /root/cj -H 'content-type: application/json' -d '{\"name\":\"vibem-ubu24\"}' http://127.0.0.1:3100/api/v1/nodes/tokens")
j() { echo "$tok" | sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p" | head -n1; }
[ "$(j release_tag)" = "$OLD" ] && pass "join token: release_tag $OLD" || fail "join token: release_tag $OLD (got '$(j release_tag)')"
[ "$(j master_url)" = "https://$lan:3100" ] && pass "join token: master_url https://$lan:3100" || fail "join token: master_url (got '$(j master_url)')"
# The one line as Nodes › Add node prints it (nodeInstallCommand).
line="curl -fsSL $RAW_GH/main/install.sh | sh -s -- --role node --version $(j release_tag) --master $(j master_url) --token $(j secret) --ca-sha256 $(j ca_fingerprint)"
env=""
[ "$MODE" = standin ] && env="export VIBEM_INSTALL_RAW_URL=http://$lan:8088 VIBEM_REGISTRY=reg.test:5443/vibemachine-hq;"
docker exec vibem-ubu24 sh -c "$env $line >/root/node.log 2>&1"; rc=$?
docker exec vibem-ubu24 sh -c "grep -v 'Pull\|Download\|Extract\|Waiting\|Verifying\|Digest\|Status:' /root/node.log | tail -n 3"
[ $rc = 0 ] && pass "node one-liner: exit 0" || fail "node one-liner: exit $rc"
docker exec vibem-ubu24 grep -q 'is connected to' /root/node.log && pass "node one-liner: connected" || fail "node one-liner: connected"
sleep 5
docker exec vibem-deb13 sh -c "curl -sS -b /root/cj http://127.0.0.1:3100/api/v1/nodes" | grep -q '"name":"vibem-ubu24","status":"ready"' \
  && pass "master lists vibem-ubu24 ready" || fail "master lists vibem-ubu24 ready"
EOF

phase run <<'EOF'
on vibem-deb13 <<'S'
api POST /projects -d '{"name":"Clean check","key_prefix":"CC"}' >/dev/null
api PATCH /projects/clean-check/config -d '{"modes":{"dev":{"provider":"codex","effort":"low","max_run_minutes":5}},"resources":{"requests":{"cpus":0.1,"memory_mb":64},"limits":{"cpus":1,"memory_mb":512}}}' >/dev/null
api POST /accounts -d '{"provider":"codex","name":"codex-dummy","kind":"api_key","credential":"sk-clean-it-dummy-not-a-key"}' >/dev/null # secret-scan: allow (fake)
api POST /projects/clean-check/tasks -d '{"title":"Add a README line","description":"clean-machine-it"}' >/dev/null
id=$(api POST /projects/clean-check/runs -d '{"mode":"dev","node":"vibem-ubu24"}' | json id)
[ -n "$id" ] && pass "dev run placed on vibem-ubu24" || fail "dev run placed on vibem-ubu24"
i=0
while [ $i -lt 240 ]; do
  sleep 5; i=$((i + 5))
  api GET "/runs/$id" | grep -q '"status":"\(succeeded\|failed\|cancelled\|lost\)"' && break
done
log=$(api GET "/runs/$id/log?format=text")
echo "$log" | grep -o '[0-9:TZ.-]*  [a-z]* [a-z]* .*' | cut -c1-200 | grep 'placement\|workspace\|container\|agent started\|end' | head -n 8
echo "$log" | grep -q 'placement ok  *node vibem-ubu24' && pass "run: placed on vibem-ubu24" || fail "run: placed on vibem-ubu24"
echo "$log" | grep -q 'workspace ok' && pass "run: workspace cloned on the node" || fail "run: workspace cloned on the node"
echo "$log" | grep -q 'container ok' && pass "run: run container started on the node" || fail "run: run container started on the node"
echo "$log" | grep -q 'agent started' && pass "run: agent started (ends at the dummy key's 401)" || fail "run: agent started"
S
EOF

phase update <<'EOF'
on vibem-deb13 <<'S'
r=$(api POST /system/update/apply -d '{}'); echo "$r" | head -c 200; echo
s=$(wait_update 300)
echo "$s" | grep -o '"current":{[^}]*}\|"run":{[^}]*}'
echo "$s" | grep -q '"run":{[^}]*"status":"succeeded"' && pass "Update now $OLD → $NEW: pipeline succeeded" || fail "Update now $OLD → $NEW: pipeline succeeded"
echo "$s" | grep -q "\"current\":{[^}]*\"tag\":\"$NEW\"" && pass "master runs $NEW" || fail "master runs $NEW"
grep -q "^VIBEM_INSTALL_VERSION=$NEW\$" /opt/vibemachine/.env && pass ".env says $NEW" || fail ".env says $NEW"
echo "$s" | grep -q '"available":false' && pass "no update offered after it" || fail "no update offered after it"
S
EOF

phase rollback <<'EOF'
on vibem-deb13 <<'S'
cd /root/stamp
docker build -q --build-arg "V=${BAD#v}" --build-arg BAD=1 -t "reg.test:5443/vibemachine-hq/vibemachine:$BAD" . >/dev/null
docker tag "vibemachine-run:$REF" "reg.test:5443/vibemachine-hq/vibemachine-run:$BAD"
docker push -q "reg.test:5443/vibemachine-hq/vibemachine:$BAD" >/dev/null; docker push -q "reg.test:5443/vibemachine-hq/vibemachine-run:$BAD" >/dev/null
docker rmi "reg.test:5443/vibemachine-hq/vibemachine:$BAD" >/dev/null
api POST /system/update/check -d '{}' | grep -q "\"tag\":\"$BAD\"" && pass "bad release $BAD offered" || fail "bad release $BAD offered"
api POST /system/update/apply -d '{}' >/dev/null
s=$(wait_update 480)
echo "$s" | grep -o '"current":{[^}]*}\|"run":{[^}]*}'
echo "$s" | grep -q "\"current\":{[^}]*\"tag\":\"$NEW\"" && pass "rolled back: master runs $NEW" || fail "rolled back: master runs $NEW"
grep -q "^VIBEM_INSTALL_VERSION=$NEW\$" /opt/vibemachine/.env && pass "rolled back: .env says $NEW" || fail "rolled back: .env says $NEW"
helper=$(docker ps -a --format '{{.Names}}' | grep '^vibem-self-update-' | grep -v rollback | head -n1)
docker logs "$helper" 2>&1 | grep 'self-update:\|restored ' | tail -n 4
docker logs "$helper" 2>&1 | grep -q 'restored vibem-backup-' && pass "rolled back: backup restored" || fail "rolled back: backup restored"
docker logs "$helper" 2>&1 | grep -q "rolled back to $NEW" && pass "rolled back: helper reports it" || fail "rolled back: helper reports it"
api GET /projects | grep -q '"slug":"clean-check"' && pass "rolled back: data intact" || fail "rolled back: data intact"
# What the owner sees: the run must say it rolled back, not that a restart interrupted it (VM-1395).
echo "$s" | grep -q '"run":{[^}]*"status":"\(failed\|cancelled\)"' && ! echo "$s" | grep -q 'interrupted by a master restart' \
  && pass "the update run records the rollback" || fail "the update run records the rollback (VM-1395)"
S
EOF

phase ubuntu <<'EOF'
lan=$(docker exec vibem-deb13 cat /root/lan)
on vibem-ubu24 <<'S'
curl -fsSL "$RAW_GH/main/install.sh" | sh -s -- --role node --uninstall >/root/node-uninstall.log 2>&1
[ -z "$(docker ps -q)" ] && docker volume inspect vibem-node_vibem-node-data >/dev/null 2>&1 && pass "node --uninstall: containers gone, data kept" || fail "node --uninstall"
curl -fsSL "$RAW_GH/main/install.sh" | sh -s -- --role node --uninstall --purge >/root/node-purge.log 2>&1
! docker volume inspect vibem-node_vibem-node-data >/dev/null 2>&1 && [ ! -d /opt/vibemachine-node ] && pass "node --purge: data removed" || fail "node --purge"
left=$(docker volume ls -q --filter dangling=true | wc -l)
[ "$left" = 0 ] && pass "no anonymous volumes left behind" || fail "no anonymous volumes left behind ($left, VM-1397)"
docker volume prune -af >/dev/null 2>&1 || true
S
docker exec -i vibem-ubu24 sh -s <<S2
lan=\$(ip -4 -o addr show eth0 | awk '{print \$4}' | cut -d/ -f1)
mkdir -p /opt/vibemachine
if [ '$MODE' = standin ]; then
cat >/opt/vibemachine/test-mirror.yml <<YML
services:
  master:
    environment:
      VIBEM_UPDATE_IMAGE: reg.test:5443/vibemachine-hq/vibemachine
      NODE_EXTRA_CA_CERTS: /run/vibem-test-ca.pem
    extra_hosts: ['reg.test:$lan']
    volumes: ['/root/ca.crt:/run/vibem-test-ca.pem:ro']
YML
export VIBEM_INSTALL_RAW_URL=http://$lan:8088 VIBEM_REGISTRY=reg.test:5443/vibemachine-hq VIBEM_INSTALL_EXTRA_COMPOSE=test-mirror.yml
fi
curl -fsSL https://raw.githubusercontent.com/vibemachine-hq/vibemachine/main/install.sh | sh -s -- --version '$NEW' --host "\$lan" >/root/master.log 2>&1
echo "rc=\$?" >>/root/master.log
S2
on vibem-ubu24 <<'S'
grep -E '^linux|Pulled|is running|setup code|^rc=' /root/master.log | sed 's/setup code [A-Z0-9-]*/setup code <shown>/'
grep -q '^rc=0' /root/master.log && pass "Ubuntu 24.04 master install $NEW: exit 0" || fail "Ubuntu 24.04 master install $NEW"
grep -q 'Pulled' /root/master.log && pass "Ubuntu 24.04: images pulled from the registry" || fail "Ubuntu 24.04: images pulled"
case "$(curl -sS -m 10 $A/health)" in *'"status":"ok"'*) pass "Ubuntu 24.04: health ok" ;; *) fail "Ubuntu 24.04: health ok" ;; esac
[ "$(setup /root/master.log)" = 201 ] && pass "Ubuntu 24.04: first-run setup (201)" || fail "Ubuntu 24.04: first-run setup"
S
EOF

phase cleanup <<'EOF'
docker rm -f vibem-deb13 vibem-ubu24 >/dev/null 2>&1 || true
docker volume rm vibem-deb13-docker vibem-ubu24-docker >/dev/null 2>&1 || true
docker network rm vibem-lan >/dev/null 2>&1 || true
pass "nested machines removed"
EOF

echo "clean-machine-it: $fails FAIL(s) (mode $mode, phases $phases)"
exit $((fails > 100 ? 100 : fails))
