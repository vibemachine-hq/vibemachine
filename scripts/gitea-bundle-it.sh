#!/usr/bin/env bash
# Bundled Gitea profile (task VM-10): `docker compose --profile master --profile gitea up` of this repo's compose file
# as a throwaway project. gitea-init provisions the admin and its token, the master imports the token, uses the
# bundled Gitea as the default git provider of the fresh install and creates a project's repo in it; Gitea Packages
# (the container registry) answers on /v2/. An override drops what the run's Docker proxy refuses or what would touch
# the host (published ports, the Docker socket, the node data bind mount) and runs the master without its node.
# The master runs vibemachine:dev with this tree's build copied into its container before it starts (no image build:
# a run's Docker proxy cannot delete images afterwards).
#
#   scripts/gitea-bundle-it.sh            # builds first (pnpm build)
#   VIBEM_IT_BUNDLE_NO_BUILD=1 …          # reuse the current dist/
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh

base="${VIBEM_IT_BUNDLE_IMAGE:-vibemachine:dev}"
tag="${base#*:}"
if ! command -v docker >/dev/null; then
  echo "no docker CLI on PATH (inside a run: vibem pkg install docker-client)" >&2
  exit 2
fi
docker image inspect "$base" >/dev/null 2>&1 || {
  echo "base image $base not found (build it with scripts/image-build.sh; inside a run it tags vibem-test-vibemachine:<run id>: set VIBEM_IT_BUNDLE_IMAGE to it)" >&2
  exit 2
}
docker image inspect gitea/gitea:1.22 >/dev/null 2>&1 || timeout 600 docker pull -q gitea/gitea:1.22 >/dev/null
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
project="vibem-test-gitea-bundle${suffix}"
work="$(mktemp -d)"
compose() { VIBEM_TAG="$tag" docker compose -p "$project" -f docker-compose.yml -f "$work/override.yml" "$@"; }
cleanup() {
  compose --profile master --profile gitea down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

if [ "${VIBEM_IT_BUNDLE_NO_BUILD:-}" != 1 ]; then pnpm build >/dev/null; fi
# The overlay (as in cluster-it.sh), copied into the created master container before it starts.
real() { docker run --rm --memory 64m --entrypoint readlink "$base" -f "/app/master/node_modules/@vibem/$1"; }
mkdir -p "$work/ctx/root/app/master"
cp -r packages/master/dist packages/master/drizzle "$work/ctx/root/app/master/"
for pkg in shared node agent-adapters; do
  dest="$work/ctx/root$(real "$pkg")"
  mkdir -p "$dest"
  cp -r "packages/$pkg/dist" "$dest/"
  cp "packages/$pkg/package.json" "$dest/" # its exports map may have changed (VM-762)
done
tar -C "$work/ctx/root" -cf "$work/ctx/overlay.tar" .

cat >"$work/override.yml" <<'YAML'
services:
  master:
    build: !reset null
    environment:
      VIBEM_ROLE: master
      VIBEM_SCHEDULER_LOCK: 'off'
      VIBEM_LOG_LEVEL: info
      VIBEM_NODE_DATA: !reset null
    user: !reset null
    group_add: !reset []
    ports: !reset []
    volumes: !override
      - vibem-data:/data
      - vibem-gitea-token:/run/vibem-gitea:ro
    mem_limit: 384m
  gitea:
    ports: !reset []
    environment:
      GITEA__server__ROOT_URL: http://gitea:3000/
YAML

echo "gitea-bundle-it: starting ${project}" >&2
compose --profile master --profile gitea up --no-start gitea gitea-init master >/dev/null 2>&1
docker cp - "$(compose ps -aq master)":/ <"$work/ctx/overlay.tar"
compose --profile master --profile gitea up -d --wait --wait-timeout 180 gitea master 2>&1 | tail -n 5 >&2 || {
  compose --profile master --profile gitea logs --tail 60 >&2
  exit 1
}
fail() {
  echo "gitea-bundle-it: FAIL $*" >&2
  compose --profile master --profile gitea logs --tail 60 >&2
  exit 1
}
master="$(compose ps -q master)"
url="http://$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$master"):3100"
if it_in_run; then url="http://$(docker inspect -f '{{.Name}}' "$master" | tr -d /):3100"; fi
for _ in $(seq 60); do
  curl -sf "$url/api/v1/health" >/dev/null && break
  sleep 1
done
curl -sf "$url/api/v1/health" >/dev/null || fail "master not reachable at $url"
compose logs gitea-init | grep -q 'bundled Gitea provisioned' || fail "gitea-init did not provision"
compose logs master | grep -q 'bundled Gitea admin token stored in the vault' || fail "token not imported"
token="$(compose exec -T master node /app/master/dist/main.js token create --name bundle-it | tail -n1)"
api() { curl -sf -H "authorization: Bearer $token" -H 'content-type: application/json' "$@"; }
providers="$(api "$url/api/v1/git/providers")"
printf '%s' "$providers" | node -e '
  const b = JSON.parse(require("fs").readFileSync(0, "utf8"));
  const d = (b.items ?? b).find((p) => p.is_default);
  if (!d || d.name !== "gitea" || d.url !== "http://gitea:3000") { console.error(JSON.stringify(b)); process.exit(1); }
' || fail "the default git provider is not the bundled Gitea"
api -X POST "$url/api/v1/projects" -d '{"name":"Bundled"}' >/dev/null || fail "project creation failed"
gtoken="$(compose exec -T master cat /run/vibem-gitea/admin-token | tr -d '\r\n')"
repos="$(compose exec -T gitea curl -sf -H "authorization: token ${gtoken}" 'http://localhost:3000/api/v1/repos/search?q=bundled')"
printf '%s' "$repos" | grep -q '"full_name":"vibem-admin/bundled-workspace"' || fail "no bundled-workspace repo in Gitea: $repos"
code="$(compose exec -T gitea curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/v2/)"
[ "$code" = 401 ] || fail "Gitea container registry /v2/ answered $code (expected 401: enabled, needs auth)"
# A second `up` leaves the provisioning alone.
compose --profile master --profile gitea up -d --wait --wait-timeout 120 gitea-init >/dev/null 2>&1 || true
compose logs gitea-init | grep -q 'already provisioned' || fail "gitea-init provisioned again"
echo "gitea-bundle-it: ok — provisioned, token imported, default provider gitea, project repo created, registry on" >&2
echo "gitea-bundle-it: done in ${SECONDS} s" >&2
