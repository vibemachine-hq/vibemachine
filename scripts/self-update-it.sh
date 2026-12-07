#!/usr/bin/env bash
# scripts/self-update.sh against real Docker (task VM-1025): a throwaway compose project `vibem-test-selfupdate`
# (busy-waiting alpine images `vibem-test-selfupdate:old|new|bad` with a real HEALTHCHECK, 32 MB each, a
# `vibem-master` stand-in that records restores into the data volume) is updated by the script: a healthy update,
# an unhealthy image (automatic restore of the backup + previous tag) and a rollback after a healthy update. The
# compose project, directory and files come from the container's labels as on a real install. Runs inside runs too
# (no published ports, no bind mounts); removes everything on exit.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
p=vibem-test-selfupdate
container=$p-master-1
work=$(mktemp -d /tmp/vibem-self-update-it.XXXXXX)

cleanup() {
  docker compose -p "$p" --project-directory "$work" -f "$work/compose.yml" --profile master down -v >/dev/null 2>&1 || true
  docker rmi "$p:old" "$p:new" "$p:bad" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }

cat >"$work/Dockerfile" <<'EOF'
FROM alpine:3.20
ARG HEALTHY=1
RUN printf '#!/bin/sh\necho "$@" >>/data/restore.log\n' >/usr/local/bin/vibem-master && chmod +x /usr/local/bin/vibem-master \
  && if [ "$HEALTHY" = 1 ]; then touch /ok; fi
HEALTHCHECK --interval=1s --timeout=2s --start-period=1s --retries=2 CMD test -f /ok
CMD ["sh", "-c", "trap 'exit 0' TERM; while :; do sleep 1; done"]
EOF
docker build -q -t "$p:old" "$work" >/dev/null
docker tag "$p:old" "$p:new"
docker build -q --build-arg HEALTHY=0 -t "$p:bad" "$work" >/dev/null
cat >"$work/compose.yml" <<EOF
services:
  master:
    image: $p:\${VIBEM_TAG:-old}
    container_name: $container
    profiles: [master]
    mem_limit: 32m
    volumes: [data:/data]
volumes:
  data:
    name: $p-data
EOF
VIBEM_TAG=old docker compose -p "$p" --project-directory "$work" -f "$work/compose.yml" --profile master up -d >/dev/null

export SELF_UPDATE_CONTAINER=$container SELF_UPDATE_DIR=$work/state SELF_UPDATE_APPLY_DELAY=0 \
  SELF_UPDATE_HEALTH_TIMEOUT=20 SELF_UPDATE_HEALTH_POLL=0.5 SELF_UPDATE_WAIT_POLL=0.5
image() { docker inspect "$container" --format '{{.Config.Image}}'; }
health() { docker inspect "$container" --format '{{.State.Health.Status}}'; }
for _ in $(seq 30); do [ "$(health)" = healthy ] && break; sleep 1; done
[ "$(health)" = healthy ] || fail "the old container never became healthy"

# 1. A healthy update: start returns at once with previous=old, wait says succeeded.
export VIBEM_PIPELINE_RUN=it-ok VIBEM_OUTPUT=$work/out-ok
"$here/self-update.sh" start new
grep -qx previous=old "$work/out-ok" || fail "start did not output previous=old"
"$here/self-update.sh" wait || fail "a healthy update failed: $(cat "$work/state/it-ok/apply.log")"
[ "$(image)" = "$p:new" ] || fail "runs $(image), expected $p:new"
echo "ok: healthy update old -> new"

# 2. An unhealthy image: the script restores the backup with the previous tag and starts it; wait exits 1.
export VIBEM_PIPELINE_RUN=it-bad VIBEM_OUTPUT=$work/out-bad
mkdir -p "$work/state/it-bad" && echo /data/backups/vibem-backup-it >"$work/state/it-bad/backup"
"$here/self-update.sh" start bad
if "$here/self-update.sh" wait; then fail "an unhealthy update passed"; fi
[ "$(cat "$work/state/it-bad/result")" = rolled_back ] || fail "result $(cat "$work/state/it-bad/result")"
[ "$(image)" = "$p:new" ] || fail "runs $(image) after the rollback, expected $p:new"
docker exec "$container" cat /data/restore.log | grep -qx 'restore /data/backups/vibem-backup-it --force' ||
  fail "no restore of the backup: $(docker exec "$container" cat /data/restore.log 2>&1)"
echo "ok: unhealthy bad -> backup restored, back on new"

# 3. A rollback after a healthy update (a failed smoke check): the previous tag comes back, detached.
export VIBEM_PIPELINE_RUN=it-smoke VIBEM_OUTPUT=$work/out-smoke
"$here/self-update.sh" start old
"$here/self-update.sh" wait || fail "the update to old failed"
"$here/self-update.sh" rollback
for _ in $(seq 60); do [ -f "$work/state/it-smoke/result" ] && break; sleep 0.5; done
[ "$(cat "$work/state/it-smoke/result" 2>/dev/null)" = rolled_back ] || fail "rollback result: $(cat "$work/state/it-smoke/apply.log")"
[ "$(image)" = "$p:new" ] || fail "runs $(image) after the rollback, expected $p:new"
echo "ok: rollback after a healthy update -> back on new"
echo "self-update IT passed"
