#!/usr/bin/env bash
# Cluster integration test (task VM-265, part 1 of VM-197): a throwaway master and two nodes from this tree, joined
# with the CA pin; runs packages/master/test/cluster.it.test.ts against them and removes everything on exit.
#
# No image build: inside a run the Docker proxy forces the classic builder, which cannot build
# images/vibemachine/Dockerfile (COPY --chmod). Instead the containers start from an existing base image
# (VIBEM_IT_CLUSTER_IMAGE, default vibemachine:dev — tini, the entrypoint, Node and the /app layout) and this tree's
# fresh build (pnpm build) is copied over it with `docker cp` before they start (no bind mounts: the proxy refuses
# them). The base image must be close to this tree's dependencies (an image of a recent main).
#
# Names: vibem-test-cluster-master / -node-1 / -node-2 on the network vibem-test-cluster; inside a run each gets the
# run id's suffix (scripts/it-docker.sh) and the test reaches the master by container name. On the host the master
# also publishes 127.0.0.1:${VIBEM_TEST_CLUSTER_PORT:-3114}. Memory: master 384 MB, nodes 256 MB each.
#
# Runtime: the nodes have no Docker. Their runs use the node's test-only replay mode (VIBEM_TESTING=1 +
# VIBEM_TEST_FAKE_RUNTIME=/app/test-fixtures/codex.jsonl, task VM-266): each session replays a recorded Codex
# transcript from packages/agent-adapters/test/fixtures in an empty workspace — no provider CLI, no limits spent.
#
#   scripts/cluster-it.sh                  # build, start, test, tear down
#   VIBEM_IT_CLUSTER_NO_BUILD=1 scripts/cluster-it.sh   # reuse the current dist/ dirs
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh

image="${VIBEM_IT_CLUSTER_IMAGE:-vibemachine:dev}"
port="${VIBEM_TEST_CLUSTER_PORT:-3114}"
if ! command -v docker >/dev/null; then
  echo "no docker CLI on PATH (inside a run: vibem pkg install docker-client)" >&2
  exit 2
fi
docker image inspect "$image" >/dev/null 2>&1 || {
  echo "base image $image not found (build it on the host: docker build -f images/vibemachine/Dockerfile -t vibemachine:dev .)" >&2
  exit 2
}
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
net="vibem-test-cluster${suffix}"
master="vibem-test-cluster-master${suffix}"
prefix="vibem-test-cluster-node"
work=""

cleanup() {
  local ids
  ids="$(docker ps -aq --filter "label=it.cluster=vibem${suffix}" 2>/dev/null || true)"
  # shellcheck disable=SC2086 # one id per word
  if [ -n "$ids" ]; then docker rm -f -v $ids >/dev/null 2>&1 || true; fi
  docker network rm "$net" >/dev/null 2>&1 || true
  if [ -n "$work" ]; then rm -rf "$work"; fi
}
trap cleanup EXIT
cleanup
work="$(mktemp -d)"

if [ "${VIBEM_IT_CLUSTER_NO_BUILD:-}" != 1 ]; then pnpm build >/dev/null; fi

# The overlay: this tree's dist/ dirs at the real paths of the base image (its @vibem packages are pnpm-injected).
real() { docker run --rm --memory 64m --entrypoint readlink "$image" -f "/app/master/node_modules/@vibem/$1"; }
mkdir -p "$work/root/app/master" "$work/root/usr/local/bin"
cp -r packages/master/dist packages/master/drizzle "$work/root/app/master/"
for pkg in shared node agent-adapters; do
  dest="$work/root$(real "$pkg")"
  mkdir -p "$dest"
  cp -r "packages/$pkg/dist" "$dest/"
done
cp images/vibemachine/entrypoint.sh "$work/root/usr/local/bin/vibem-entrypoint"
# The recorded provider transcript the nodes' runs replay (VIBEM_TEST_FAKE_RUNTIME, task VM-266).
mkdir -p "$work/root/app/test-fixtures"
cp packages/agent-adapters/test/fixtures/codex/recorded-tool-call.jsonl "$work/root/app/test-fixtures/codex.jsonl"
chmod 755 "$work/root/usr/local/bin/vibem-entrypoint"
tar -C "$work/root" -cf "$work/overlay.tar" .

docker network create "$net" >/dev/null
publish=()
if ! it_in_run; then
  if command -v ss >/dev/null && ss -ltn | grep -q ":${port} "; then
    echo "port ${port} is busy; pick a free port in 3101-3119 (VIBEM_TEST_CLUSTER_PORT)" >&2
    exit 2
  fi
  publish=(-p "127.0.0.1:${port}:3100")
fi
id="$(docker create --name "$master" --network "$net" --label "it.cluster=vibem${suffix}" \
  --memory 384m --memory-swap 384m --pids-limit 256 "${publish[@]}" \
  -e VIBEM_ROLE=master -e VIBEM_SCHEDULER_LOCK=off -e VIBEM_LOG_LEVEL=warn \
  -e VIBEM_NODE_LOST_AFTER_S=30 "$image")"
docker cp - "$id:/" <"$work/overlay.tar"
docker start "$id" >/dev/null

if it_in_run; then url="http://${master}:3100"; else url="http://127.0.0.1:${port}"; fi
for _ in $(seq 60); do
  curl -sf "${url}/api/v1/health" >/dev/null && break
  sleep 1
done
curl -sf "${url}/api/v1/health" >/dev/null || { docker logs --tail 80 "$master" >&2; exit 1; }
# `node …/main.js`, not the `vibem-master` link: older base images have none.
token="$(docker exec "$master" node /app/master/dist/main.js token create --name cluster-it | tail -n1)"

VIBEM_IT_CLUSTER=1 VIBEM_IT_CLUSTER_URL="$url" VIBEM_IT_CLUSTER_TOKEN="$token" \
  VIBEM_IT_CLUSTER_MASTER="$master" VIBEM_IT_CLUSTER_NET="$net" VIBEM_IT_CLUSTER_IMAGE="$image" \
  VIBEM_IT_CLUSTER_OVERLAY="$work/overlay.tar" VIBEM_IT_CLUSTER_LABEL="it.cluster=vibem${suffix}" \
  VIBEM_IT_CLUSTER_NODE_PREFIX="$prefix" VIBEM_IT_CLUSTER_SUFFIX="$suffix" \
  pnpm vitest run packages/master/test/cluster.it.test.ts
