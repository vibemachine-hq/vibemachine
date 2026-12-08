#!/usr/bin/env bash
# Release compose (task VM-1331): docker-compose.yml + docker-compose.release.yml start a master from the published
# images of VIBEM_TAG without a build step, and the run image of the same tag is pulled for runs. A throwaway project
# `vibem-test-release[-<run>]`; an override drops what the run's Docker proxy refuses or what would touch the host
# (published ports, the Docker socket, the node data bind mount) and runs the master without its node.
#
#   scripts/release-compose-it.sh                       # GHCR: the images of v<package.json version>
#   VIBEM_IT_RELEASE_TAG=main …                         # another published tag
#   VIBEM_IT_RELEASE_IMAGE=<local master image> \
#   VIBEM_IT_RELEASE_RUN_IMAGE=<image> …                # before the images are published, or without network
#
# With VIBEM_IT_RELEASE_IMAGE the local image is tagged as vibem-test-release/vibemachine:<tag> and the compose runs
# with VIBEM_REGISTRY=vibem-test-release (pull_policy missing: present, so not pulled). VIBEM_IT_RELEASE_RUN_IMAGE
# replaces the run image (VIBEM_RUN_IMAGE); a small public image (alpine:3.20) checks that `up` pulls a missing one.
# Checks: no service has a build section, `up --no-build` starts a healthy master, /version names the release image,
# the master's VIBEM_RUN_IMAGE is the run image of the tag, the run-image service pulled it and exited 0.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh
if ! command -v docker >/dev/null; then
  echo "no docker CLI on PATH (inside a run: vibem tool add docker-client)" >&2
  exit 2
fi
version="$(node -p 'require("./package.json").version')"
tag="${VIBEM_IT_RELEASE_TAG:-v${version}}"
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
project="vibem-test-release${suffix}"
registry="ghcr.io/vibemachine-hq"
tagged=()
if [ -n "${VIBEM_IT_RELEASE_IMAGE:-}" ]; then
  registry="vibem-test-release${suffix}"
  docker image inspect "$VIBEM_IT_RELEASE_IMAGE" >/dev/null 2>&1 || {
    echo "release-compose-it: $VIBEM_IT_RELEASE_IMAGE not found" >&2
    exit 2
  }
  docker tag "$VIBEM_IT_RELEASE_IMAGE" "$registry/vibemachine:$tag"
  tagged+=("$registry/vibemachine:$tag")
fi
run_image="${VIBEM_IT_RELEASE_RUN_IMAGE:-$registry/vibemachine-run:$tag}"
work="$(mktemp -d)"
compose() {
  env VIBEM_TAG="$tag" VIBEM_REGISTRY="$registry" ${VIBEM_IT_RELEASE_RUN_IMAGE:+"VIBEM_RUN_IMAGE=$run_image"} \
    docker compose -p "$project" -f docker-compose.yml -f docker-compose.release.yml -f "$work/override.yml" "$@"
}
cleanup() {
  compose --profile master down -v --remove-orphans >/dev/null 2>&1 || true
  # In a run the run container is attached to the project's network, so `down` cannot remove it.
  docker network rm "${project}_default" >/dev/null 2>&1 || true
  for t in "${tagged[@]}"; do docker rmi "$t" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
fail() {
  echo "release-compose-it: FAIL $*" >&2
  compose --profile master logs --tail 60 >&2 || true
  exit 1
}
cat >"$work/override.yml" <<'YAML'
services:
  master:
    environment:
      VIBEM_ROLE: master
      VIBEM_SCHEDULER_LOCK: 'off'
      VIBEM_NODE_DATA: !reset null
    user: !reset null
    group_add: !reset []
    ports: !reset []
    volumes: !override
      - vibem-data:/data
      - vibem-gitea-token:/run/vibem-gitea:ro
    mem_limit: 384m
YAML

# 1. Nothing is built: no service of the release compose keeps a build section.
config="$(compose --profile master --profile node --profile gitea --profile ntfy config --format json)"
printf '%s' "$config" | node -e '
  const c = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const built = Object.entries(c.services).filter(([, s]) => s.build).map(([n]) => n);
  if (built.length) { console.error(`services with a build section: ${built.join(", ")}`); process.exit(1); }
' || fail "the release compose still builds"

# 2. `up --no-build` (as a user runs it: every service of the profile) pulls what is missing and starts the master;
# the run-image service exits at once. Detached: an attached `up` follows events through a filter the run's Docker
# proxy refuses.
echo "release-compose-it: starting ${project} (${registry}/vibemachine:${tag}, run image ${run_image})" >&2
compose --profile master up -d --no-build 2>&1 | tail -n 5 >&2 || fail "compose up failed"
code="$(docker wait "$(compose ps -aq run-image)")"
[ "$code" = 0 ] || fail "the run-image service exited $code"
master="$(compose ps -q master)"
get() { docker exec "$master" node -e "fetch('http://127.0.0.1:3100$1').then(async (r) => { if (!r.ok) process.exit(1); process.stdout.write(await r.text()); })"; }
for _ in $(seq 90); do
  get /api/v1/health >/dev/null 2>&1 && break
  sleep 1
done
get /api/v1/health >/dev/null || fail "master not healthy"

# 3. The master runs the release image and hands its runs the release run image.
image="$(get /api/v1/version | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).image')"
[ "$image" = "$registry/vibemachine:$tag" ] || fail "/version image is $image, expected $registry/vibemachine:$tag"
actual="$(docker exec "$master" printenv VIBEM_RUN_IMAGE)"
[ "$actual" = "$run_image" ] || fail "the master's VIBEM_RUN_IMAGE is $actual, expected $run_image"
docker image inspect "$run_image" >/dev/null 2>&1 || fail "run image $run_image was not pulled"
echo "release-compose-it: ok — no build, master healthy on $image, runs on $run_image" >&2
echo "release-compose-it: done in ${SECONDS} s" >&2
