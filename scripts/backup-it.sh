#!/usr/bin/env bash
# Backup/restore in containers (task VM-6): a master from vibemachine:dev with this tree's build copied in gets a
# project with a commit in its built-in git repo, a task and a secret, and takes a backup (`POST /backup`). A second,
# fresh container restores that backup (`vibem-master restore`) into its empty /data and starts; the script checks
# the project, the task, the old owner token and that the built-in repo has the same refs (clone over HTTP).
# No bind mounts or named volumes (the run's Docker proxy refuses host paths): files move with `docker cp`.
#
#   scripts/backup-it.sh            # builds first (pnpm build)
#   VIBEM_IT_BACKUP_NO_BUILD=1 …    # reuse the current dist/
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh

image="${VIBEM_IT_BACKUP_IMAGE:-vibemachine:dev}"
port="${VIBEM_TEST_BACKUP_PORT:-3113}"
if ! command -v docker >/dev/null; then
  echo "no docker CLI on PATH (inside a run: vibem pkg install docker-client)" >&2
  exit 2
fi
docker image inspect "$image" >/dev/null 2>&1 || {
  echo "base image $image not found (build it with scripts/image-build.sh; inside a run it tags vibem-test-vibemachine:<run id>: set VIBEM_IT_BACKUP_IMAGE to it)" >&2
  exit 2
}
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
net="vibem-test-backup${suffix}"
a="vibem-test-backup-a${suffix}"
b="vibem-test-backup-b${suffix}"
work=""
cleanup() {
  docker rm -f -v "$a" "$b" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  if [ -n "$work" ]; then rm -rf "$work"; fi
}
trap cleanup EXIT
cleanup
work="$(mktemp -d)"

if [ "${VIBEM_IT_BACKUP_NO_BUILD:-}" != 1 ]; then pnpm build >/dev/null; fi
# The overlay (as in cluster-it.sh): this tree's dist/ dirs at the real paths of the base image.
real() { docker run --rm --memory 64m --entrypoint readlink "$image" -f "/app/master/node_modules/@vibem/$1"; }
mkdir -p "$work/root/app/master"
cp -r packages/master/dist packages/master/drizzle "$work/root/app/master/"
for pkg in shared node agent-adapters; do
  dest="$work/root$(real "$pkg")"
  mkdir -p "$dest"
  cp -r "packages/$pkg/dist" "$dest/"
  cp "packages/$pkg/package.json" "$dest/" # its exports map may have changed (VM-762)
done
tar -C "$work/root" -cf "$work/overlay.tar" .

docker network create "$net" >/dev/null
# start <name> [command…]: a master container (master role, scheduler off) on the network, overlay copied in.
create() {
  local name="$1" publish=()
  shift
  if ! it_in_run; then publish=(-p "127.0.0.1:${port}:3100"); fi
  docker create --name "$name" --network "$net" --memory 384m --memory-swap 384m --pids-limit 256 "${publish[@]}" \
    -e VIBEM_ROLE=master -e VIBEM_SCHEDULER_LOCK=off -e VIBEM_LOG_LEVEL=warn \
    -e VIBEM_GIT_BASE_URL="http://${name}:3100" "$image" "$@" >/dev/null
  docker cp - "$name:/" <"$work/overlay.tar"
}
url_of() { if it_in_run; then echo "http://$1:3100"; else echo "http://127.0.0.1:${port}"; fi; }
wait_healthy() {
  local url="$1" name="$2"
  for _ in $(seq 60); do
    curl -sf "${url}/api/v1/health" >/dev/null && return 0
    sleep 1
  done
  docker logs --tail 80 "$name" >&2
  return 1
}
api() { curl -sf -H "authorization: Bearer $token" -H 'content-type: application/json' "$@"; }
gitc() { git -c credential.helper= -c protocol.version=2 "$@"; }

create "$a"
docker start "$a" >/dev/null
url="$(url_of "$a")"
wait_healthy "$url" "$a"
token="$(docker exec "$a" node /app/master/dist/main.js token create --name backup-it | tail -n1)"
project="$(api -X POST "$url/api/v1/projects" -d '{"name":"Alpha"}')"
pid="$(printf '%s' "$project" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).id)')"
api -X POST "$url/api/v1/projects/$pid/tasks" -d '{"title":"Survives the restore"}' >/dev/null
api -X POST "$url/api/v1/secrets" -d '{"name":"BACKUP_IT","value":"restore-me"}' >/dev/null
remote() { echo "http://x:${token}@${1#http://}/git/alpha-workspace.git"; }
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
gitc clone -q "$(remote "$url")" "$work/work"
git -C "$work/work" checkout -q -b feature
git -C "$work/work" -c user.name=t -c user.email=t@t commit -q --allow-empty -m kept
gitc -C "$work/work" push -q origin feature
refs_a="$(gitc ls-remote "$(remote "$url")")"

job="$(api -X POST "$url/api/v1/backup" -d '{}' | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).job_id)')"
status=""
for _ in $(seq 120); do
  status="$(api "$url/api/v1/jobs/$job" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).status)')"
  [ "$status" = succeeded ] || [ "$status" = failed ] && break
  sleep 0.5
done
[ "$status" = succeeded ] || { echo "backup job $job: $status" >&2; api "$url/api/v1/jobs/$job" >&2; exit 1; }
path="$(api "$url/api/v1/backups" | node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync(0,"utf8")).items[0].path)')"
echo "backup-it: backup $path" >&2
docker cp "$a:$path" - >"$work/backup.tar"
docker stop "$a" >/dev/null

# A fresh instance: restore into its empty /data, then start the master in the same container (`node …/main.js`, as
# the overlay drops the exec bit the image gives the `vibem-master` link target).
create "$b" sh -c "node /app/master/dist/main.js restore /tmp/$(basename "$path") && exec node /app/master/dist/main.js"
docker cp - "$b:/tmp" <"$work/backup.tar"
docker start "$b" >/dev/null
url="$(url_of "$b")"
wait_healthy "$url" "$b"
docker logs "$b" 2>&1 | grep -q 'restored vibem-backup-' || { docker logs "$b" >&2; exit 1; }

fail() {
  echo "backup-it: FAIL $*" >&2
  exit 1
}
api "$url/api/v1/projects/alpha" | grep -q "\"id\":\"$pid\"" || fail "project alpha not restored"
api "$url/api/v1/projects/$pid/tasks" | grep -q 'Survives the restore' || fail "task not restored"
api "$url/api/v1/secrets" | grep -q '"name":"BACKUP_IT"' || fail "secret not restored"
refs_b="$(gitc ls-remote "$(remote "$url")")"
[ "$refs_a" = "$refs_b" ] || fail "refs differ: before ${refs_a} / after ${refs_b}"
gitc clone -q --branch feature "$(remote "$url")" "$work/clone"
[ "$(git -C "$work/clone" log -1 --format=%s)" = kept ] || fail "clone of the restored repo lacks the commit"
docker logs "$b" 2>&1 | grep -qi 'cannot be decrypted' && fail "secrets do not decrypt after the restore"
echo "backup-it: ok — project, task, secret, owner token and built-in git refs survived ($(echo "$refs_b" | wc -l) refs)" >&2
echo "backup-it: done in ${SECONDS} s" >&2
