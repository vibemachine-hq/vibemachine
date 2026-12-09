#!/usr/bin/env bash
# The self-update of an install.sh install (task VM-1345) against real Docker: the master's `self` pipeline steps start
# a helper container (docker:27-cli) that runs the release's install.sh on the install; this checks that helper with
# this tree's install.sh and compose files, end to end, inside a throwaway docker:27-dind (1.5 GB) on a test machine:
#
#   VIBEM_IT_TEST_MACHINE=<id> scripts/self-update-install-it.sh     (in a run: vibem test-machine create --node <n>)
#   scripts/self-update-install-it.sh --local                           (a host whose Docker allows --privileged)
#
# In the dind: stand-in master images (alpine with the image's health check: v-old and v-new healthy, v-bad never
# healthy; `vibem-master restore` records what it restored) in a local registry, the tree's install.sh and compose files
# served over http as the "raw" release tree, a real `install.sh --version v-old`, then the helper:
#   1. update to v-new pinned to its digest (DIGEST, VM-1393): exit 0, the master runs
#      localhost:5000/vibemachine:v-new@<digest> (Config.Image), .env says v-new with the pin;
#   2. update to v-bad with v-new's digest (the tag points elsewhere): exit 3, refused, the master still on v-new pinned;
#   3. update to v-bad with its own digest: install.sh fails the health check, the helper puts v-new's files back
#      (--no-start, pinned to v-new's digest again), restores the backup in a one-off master container and starts v-new:
#      exit 1, the master runs v-new@<digest>, the restore ran.
# Needs `pnpm build` (or `tsc -b`) first: the helper script is read from packages/master/dist. Removes the dind after.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=machine
[ "${1:-}" = --local ] && mode=local
helper="$(node -e "import('./packages/master/dist/pipelines/targets/self.js').then((m) => process.stdout.write(m.SELF_UPDATE_HELPER_SCRIPT))")"
[ -n "$helper" ] || { echo "no helper script: build packages/master first (pnpm build)" >&2; exit 2; }
payload="$(tar -czf - install.sh docker-compose.yml docker-compose.release.yml | base64 -w0)"
helper64="$(printf '%s' "$helper" | base64 -w0)"

inner() {
  cat <<EOF
set -eu
PAYLOAD='$payload'
HELPER64='$helper64'
EOF
  cat <<'EOF'
D=vibem-test-selfupd-dind
docker rm -f "$D" >/dev/null 2>&1 || true
cleanup() { docker rm -f "$D" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --privileged --name "$D" --memory 1536m -e DOCKER_TLS_CERTDIR= docker:27-dind >/dev/null
i=0
until docker exec "$D" docker info >/dev/null 2>&1; do
  i=$((i + 1)); [ "$i" -lt 60 ] || { echo "dind did not start" >&2; docker logs --tail 20 "$D" >&2; exit 1; }
  sleep 1
done
echo "$PAYLOAD" | base64 -d | docker exec -i "$D" sh -c 'mkdir -p /tree && tar -xzf - -C /tree'
echo "$HELPER64" | base64 -d | docker exec -i "$D" sh -c 'cat > /helper.sh'
docker exec -i "$D" sh -s <<'IN'
set -eu
say() { echo "self-update-it: $*"; }
fail() { echo "self-update-it: FAIL $*" >&2; exit 1; }
# Stand-in master images: the image's health check reads /etc/healthy; restore records into the data volume.
mkdir -p /img
cat >/img/Dockerfile <<'DF'
FROM alpine:3.20
ARG HEALTHY=1
ARG TAG=v-old
RUN mkdir -p /data && chmod 777 /data && echo "$TAG" >/etc/standin-tag \
 && if [ "$HEALTHY" = 1 ]; then touch /etc/healthy; fi \
 && printf '#!/bin/sh\n[ "$1" = restore ] && echo "restored $2 $3 by $(cat /etc/standin-tag)" >>/data/restores\n' >/usr/local/bin/vibem-master \
 && chmod 755 /usr/local/bin/vibem-master
HEALTHCHECK --interval=2s --timeout=2s --start-period=1s --retries=2 CMD test -f /etc/healthy
CMD ["sleep", "infinity"]
DF
docker run -d --name reg -p 5000:5000 --memory 128m registry:2 >/dev/null
for t in v-old:1 v-new:1 v-bad:0; do
  tag=${t%:*}; healthy=${t#*:}
  docker build -q -t "localhost:5000/vibemachine:$tag" --build-arg TAG="$tag" --build-arg HEALTHY="$healthy" /img >/dev/null
  docker push -q "localhost:5000/vibemachine:$tag" >/dev/null
done
digest_of() { docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "localhost:5000/vibemachine:$1" | sed -n 's#^localhost:5000/vibemachine@##p' | head -n1; }
D_NEW=$(digest_of v-new); D_BAD=$(digest_of v-bad)
[ -n "$D_NEW" ] && [ -n "$D_BAD" ] || fail "no digests of the pushed images"
say "stand-in images pushed (v-new $D_NEW)"
# The "raw" release tree: every tag gets this tree's install.sh and compose files.
for tag in v-old v-new v-bad; do mkdir -p "/raw/$tag" && cp /tree/install.sh /tree/docker-compose.yml /tree/docker-compose.release.yml "/raw/$tag/"; done
docker run -d --name raw -p 8000:8000 -v /raw:/raw:ro --memory 64m python:3.12-alpine python -m http.server -d /raw 8000 >/dev/null
gw=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
RAW="http://$gw:8000"
i=0; until wget -qO /dev/null "$RAW/v-old/install.sh"; do i=$((i + 1)); [ "$i" -lt 30 ] || fail "raw server"; sleep 1; done
# The install: the master of the release overlay without gitea; the run image is a present one.
export VIBEM_INSTALL_RAW_URL="$RAW" VIBEM_REGISTRY=localhost:5000 VIBEM_RUN_IMAGE=alpine:3.20 VIBEM_INSTALL_PROJECT=vibem-test-selfupd
sh /tree/install.sh --dir /inst --version v-old --host 127.0.0.1 --port 3100 >/tmp/install.log 2>&1 || { cat /tmp/install.log; fail "install of v-old"; }
running() { docker inspect "$(cd /inst && docker compose ps -q master)" --format '{{.Config.Image}} {{if .State.Health}}{{.State.Health.Status}}{{end}}'; }
say "installed: $(running)"
helper() { # helper <tag> <previous> [<digest> [<previous digest>]]: the helper as the self target starts it
  docker rm -f vibem-self-update-it >/dev/null 2>&1 || true
  docker run --name vibem-self-update-it --memory 256m -u 0:0 -w /inst \
    -v /var/run/docker.sock:/var/run/docker.sock -v /inst:/inst \
    -e MODE=update -e TAG="$1" -e PREVIOUS="$2" -e DIR=/inst -e METHOD=install.sh -e RAW_URL="$RAW" \
    -e DIGEST="${3:-}" -e PREVIOUS_DIGEST="${4:-}" -e BACKUP=/data/backups/b1 -e SELF_UPDATE_APPLY_DELAY=0 \
    --entrypoint sh docker:27-cli -c "$(cat /helper.sh)" >/tmp/helper.log 2>&1
}
PINNED="localhost:5000/vibemachine:v-new@$D_NEW"
set +e; helper v-new v-old "$D_NEW"; rc=$?; set -e
tail -n 5 /tmp/helper.log
[ "$rc" = 0 ] || { cat /tmp/helper.log; fail "update to v-new exited $rc"; }
running | grep -qx "$PINNED healthy" || fail "not on v-new pinned: $(running)"
grep -q '^VIBEM_TAG=v-new$' /inst/.env || fail ".env not on v-new"
grep -qx "VIBEM_INSTALL_DIGEST=$D_NEW" /inst/.env || fail ".env without the pin"
grep -q '^VIBEM_RUN_IMAGE=alpine:3.20$' /inst/.env || fail ".env lost VIBEM_RUN_IMAGE"
say "1. update to v-new pinned: ok ($(running))"
set +e; helper v-bad v-new "$D_NEW" "$D_NEW"; rc=$?; set -e
tail -n 3 /tmp/helper.log
[ "$rc" = 3 ] || { cat /tmp/helper.log; fail "update to v-bad with v-new's digest exited $rc (want 3: refused)"; }
running | grep -qx "$PINNED healthy" || fail "the refused update changed the master: $(running)"
grep -q '^VIBEM_TAG=v-new$' /inst/.env || fail "the refused update changed .env"
say "2. update to v-bad with another digest: refused, nothing changed ($(running))"
set +e; helper v-bad v-new "$D_BAD" "$D_NEW"; rc=$?; set -e
tail -n 8 /tmp/helper.log
[ "$rc" = 1 ] || { cat /tmp/helper.log; fail "update to v-bad exited $rc (want 1: rolled back)"; }
running | grep -qx "$PINNED healthy" || fail "not back on v-new pinned: $(running)"
grep -q '^VIBEM_TAG=v-new$' /inst/.env || fail ".env not back on v-new"
grep -qx "VIBEM_INSTALL_DIGEST=$D_NEW" /inst/.env || fail ".env lost v-new's pin"
restores=$(docker run --rm -v vibem-test-selfupd_vibem-data:/data alpine:3.20 cat /data/restores 2>/dev/null || true)
echo "$restores" | grep -q '^restored /data/backups/b1 --force by v-new$' || fail "no restore of the backup: '$restores'"
say "3. update to v-bad: rolled back to v-new with the backup restored ($(running))"
say "PASS"
IN
EOF
}

if [ "$mode" = local ]; then
  inner | sh -s
else
  machine="${VIBEM_IT_TEST_MACHINE:?set VIBEM_IT_TEST_MACHINE=<test machine id> (vibem test-machine create --node <node>) or use --local}"
  inner | vibem test-machine exec "$machine" --timeout 1500
fi
