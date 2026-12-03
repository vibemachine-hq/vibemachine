#!/usr/bin/env bash
# M0 acceptance smoke: builds the vibemachine image, starts the master profile as a throwaway compose project
# (vibem-test-compose, port 3119 by default), waits for /api/v1/health, then tears everything down (incl. volumes).
# Task VM-292: pushes and pulls a tiny image through the master's built-in registry with the host's Docker.
# Task 232: the in-process node gets the Docker socket and a host node data dir at the identical path; the smoke starts
# a short run (mock `claude`, scenario happy, vibemachine-run:dev, memory-capped) through it and waits for its end.
# VIBEM_SMOKE_RUN=0 skips the run (e.g. when vibemachine-run:dev is not built: scripts/run-image-smoke.sh).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=lib/compose-host.sh
. scripts/lib/compose-host.sh
port="${VIBEM_TEST_PORT:-3119}"
project=vibem-test-compose
run_check="${VIBEM_SMOKE_RUN:-1}"
if ss -ltn | grep -q ":${port} \|:${VIBEM_TEST_GIT_PORT:-3117} "; then
  echo "port ${port} or ${VIBEM_TEST_GIT_PORT:-3117} is busy; set VIBEM_TEST_PORT / VIBEM_TEST_GIT_PORT (3101-3119)" >&2
  exit 2
fi
if [[ $run_check == 1 ]] && ! docker image inspect vibemachine-run:dev >/dev/null 2>&1; then
  echo "vibemachine-run:dev is missing (scripts/run-image-smoke.sh builds it); run check skipped" >&2
  run_check=0
fi
node_dir=$(mktemp -d /var/tmp/vibem-test-compose-node.XXXXXX)
compose_host_env "$node_dir"
# The host address run containers use to reach the master; VIBEM_SMOKE_HOST_IP overrides (no `hostname -I` off Linux).
host_ip="${VIBEM_SMOKE_HOST_IP:-$(hostname -I 2>/dev/null | awk '{print $1}')}"
[ -n "$host_ip" ] || { echo "set VIBEM_SMOKE_HOST_IP to this host's LAN address" >&2; exit 2; }
export VIBEM_PORT="$port" VIBEM_RUN_IMAGE=vibemachine-run:dev VIBEM_RUN_MASTER_URL="http://${host_ip}:${port}"
compose=(docker compose -p "$project" --profile master)
git_port="${VIBEM_TEST_GIT_PORT:-3117}"
git_pid=
run_id=
reg_config=
reg_certs=
reg_images=()
cleanup() {
  [[ -z $git_pid ]] || kill "$git_pid" 2>/dev/null || true
  for img in "${reg_images[@]}"; do docker rmi -f "$img" >/dev/null 2>&1 || true; done
  [[ -z $reg_config ]] || rm -rf "$reg_config"
  [[ -z $reg_certs ]] || sudo -n rm -rf "$reg_certs" || true
  rm -rf "${node_dir}-git"
  [[ -z ${run_id:-} ]] || docker ps -aq --filter "label=vibem.run=${run_id}" | xargs -r docker rm -f >/dev/null 2>&1 || true
  "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$node_dir"
}
trap cleanup EXIT

# Mock claude as tool version `mock` in the node data dir (SPEC §17.31); never a real provider here.
if [[ $run_check == 1 ]]; then
  node packages/agent-adapters/testkit/install.mjs "$node_dir/tools/claude/mock" claude --scenario happy >/dev/null
  ln -s mock "$node_dir/tools/claude/current"
fi

export VIBEM_BUILD_COMMIT="$(git rev-parse HEAD)"
export VIBEM_BUILD_DIRTY="$([ -n "$(git status --porcelain --untracked-files=no)" ] && echo 1 || echo 0)"
export VIBEM_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%S.000Z)"
export VIBEM_BUILD_VERSION="$(node scripts/build-info.mjs --ident)"
"${compose[@]}" build master
compose_host_chown_data "${compose[@]}"
"${compose[@]}" up -d master

healthy=no
for _ in $(seq 60); do
  if body=$(curl -sf "http://127.0.0.1:${port}/api/v1/health"); then
    echo "health: ${body}"
    healthy=yes
    break
  fi
  sleep 1
done
if [[ $healthy != yes ]]; then
  echo "master did not become healthy" >&2
  "${compose[@]}" logs --tail 50 >&2
  exit 1
fi

# master+node (task 32): the master's own node connects over loopback. Logs are captured first: `grep -q` on a pipe
# would end it early and fail the pipeline under pipefail.
connected=no
for _ in $(seq 20); do
  logs=$("${compose[@]}" logs master 2>/dev/null || true)
  if grep -q '"state":"connected".*local node state' <<<"$logs"; then
    connected=yes
    break
  fi
  sleep 1
done
[[ $connected == yes ]] || { echo "local node did not connect" >&2; exit 1; }
# Build stamp (task 371): /version names the commit the image was built from.
version=$(curl -sf "http://127.0.0.1:${port}/api/v1/version")
echo "version: ${version}"
grep -q "\"commit\":\"${VIBEM_BUILD_COMMIT}\"" <<<"$version" || { echo "version has no build stamp" >&2; exit 1; }
# Build identity (task VM-533): /version and the image label say `<version>+<short sha>`.
grep -q "\"build\":\"${VIBEM_BUILD_VERSION}\"" <<<"$version" || { echo "version has no build identity" >&2; exit 1; }
label=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.version"}}' "vibemachine:${VIBEM_TAG:-dev}")
[[ $label == "$VIBEM_BUILD_VERSION" ]] || { echo "image label version '${label}' != ${VIBEM_BUILD_VERSION}" >&2; exit 1; }
echo "local node: connected"
# The in-process node prepares workspaces with git inside the image (task 205).
git_version=$("${compose[@]}" exec -T master git --version)
echo "git: ${git_version}"
# The node runs the docker CLI with buildx for registry tests and node image builds (task VM-291: it had none).
docker_cli=$("${compose[@]}" exec -T master docker version --format '{{.Client.Version}}' 2>/dev/null | head -n1)
[[ -n $docker_cli ]] || { echo "no docker CLI in the image" >&2; exit 1; }
buildx=$("${compose[@]}" exec -T master docker buildx version) || { echo "no buildx plugin in the image" >&2; exit 1; }
echo "docker CLI: ${docker_cli}; ${buildx}"
arch=$(docker image inspect vibemachine:dev --format '{{.Architecture}}')
size=$(docker image inspect vibemachine:dev --format '{{.Size}}')
echo "image: vibemachine:dev arch=${arch} size=$((size / 1024 / 1024)) MB"

token=$("${compose[@]}" exec -T master vibem-master token create --name compose-smoke | tail -n1)

# Built-in registry (task VM-292): push and pull a tiny image through the master with the real Docker client. By
# default at 127.0.0.1:<port> (Docker's loopback exemption: no host change); VIBEM_SMOKE_REGISTRY_CERTS=1 uses the
# LAN address with the master's CA in /etc/docker/certs.d/<host:port>/ca.crt (needs sudo -n; removed afterwards), the
# way joining machines trust it.
registry="127.0.0.1:${port}"
if [[ ${VIBEM_SMOKE_REGISTRY_CERTS:-0} == 1 ]]; then
  registry="${host_ip}:${port}"
  reg_certs="/etc/docker/certs.d/${registry}"
  sudo -n install -d "$reg_certs"
  curl -sf "http://127.0.0.1:${port}/bootstrap/ca.pem" | sudo -n tee "$reg_certs/ca.crt" >/dev/null
fi
reg_config=$(mktemp -d)
mkdir "$reg_config/ctx"
printf 'built-in registry smoke %s\n' "$VIBEM_BUILD_TIME" >"$reg_config/ctx/smoke.txt"
printf 'FROM scratch\nCOPY smoke.txt /smoke.txt\n' >"$reg_config/ctx/Dockerfile"
smoke_image="${registry}/vibemachine/vibem-smoke:1"
reg_images+=("$smoke_image")
printf '%s\n' "$token" | docker --config "$reg_config" login --username vibem --password-stdin "$registry" >/dev/null
docker build -q -t "$smoke_image" "$reg_config/ctx" >/dev/null
docker --config "$reg_config" push -q "$smoke_image" >/dev/null || { echo "push to the built-in registry failed" >&2; exit 1; }
pushed=$(docker image inspect --format '{{.Id}}' "$smoke_image")
docker rmi -f "$smoke_image" >/dev/null
docker --config "$reg_config" pull -q "$smoke_image" >/dev/null || { echo "pull from the built-in registry failed" >&2; exit 1; }
[[ $(docker image inspect --format '{{.Id}}' "$smoke_image") == "$pushed" ]] || { echo "pulled image differs" >&2; exit 1; }
# No anonymous access.
anon=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:${port}/v2/vibemachine/vibem-smoke/tags/list")
[[ $anon == 401 ]] || { echo "the registry answered ${anon} without credentials" >&2; exit 1; }
docker --config "$reg_config" logout "$registry" >/dev/null 2>&1 || true
echo "built-in registry: pushed and pulled ${smoke_image}"

# The master's build context (task VM-298): the in-process node builds the node image and the run image from the
# served tarball (GET /nodes/source.tar.gz) exactly as a node of another architecture would, without pushing. Both
# Dockerfiles must find everything they copy in it. VIBEM_SMOKE_CONTEXT_BUILD=run builds only the run image, 0 skips.
context_build="${VIBEM_SMOKE_CONTEXT_BUILD:-all}"
if [[ $context_build != 0 ]]; then
  local_node=$("${compose[@]}" exec -T -e VIBEM_TOKEN="$token" master vibem node ls --json |
    node -e 'const n=JSON.parse(require("fs").readFileSync(0,"utf8"));const l=(n.items??n)[0];process.stdout.write(l?.name??"")')
  [[ -n $local_node ]] || { echo "no local node to build on" >&2; exit 1; }
  targets=(--run)
  [[ $context_build == run ]] || targets+=(node)
  for target in "${targets[@]}"; do
    flags=(--no-push --wait --timeout 3600)
    [[ $target == node ]] || flags+=(--run)
    out=$("${compose[@]}" exec -T -e VIBEM_TOKEN="$token" master vibem node image build "$local_node" "${flags[@]}") || {
      echo "$out" >&2
      echo "building the ${target#--} image from the master's build context failed" >&2
      exit 1
    }
    built=$(awk '$1 == "built" { print $2; exit }' <<<"$out")
    [[ -n $built ]] || { echo "$out" >&2; echo "the build named no image" >&2; exit 1; }
    reg_images+=("$built")
    echo "build context: ${built} built on ${local_node}"
  done
fi

if [[ $run_check == 1 ]]; then
  api() {
    local method=$1 path=$2 body=${3:-}
    curl -sf -X "$method" "http://127.0.0.1:${port}/api/v1${path}" -H "authorization: Bearer ${token}" \
      ${body:+-H 'content-type: application/json' --data "$body"}
  }
  # Sample repo served read-only over git's dumb HTTP protocol (nodes accept only http(s) remotes; the happy
  # scenario changes nothing, so nothing is pushed).
  (
    seed="${node_dir}-git"
    mkdir -p "$seed" && cd "$seed"
    git init -q -b main src && echo '# Smoke' >src/README.md
    git -C src add -A && git -C src -c user.name=smoke -c user.email=smoke@local commit -qm seed
    git clone -q --bare src smoke.git && git -C smoke.git update-server-info
  )
  git_root="${node_dir}-git"
  python3 -m http.server "$git_port" --bind "$host_ip" --directory "$git_root" >/dev/null 2>&1 &
  git_pid=$!
  api POST /projects '{"name":"Smoke","key_prefix":"SMK"}' >/dev/null
  api PATCH /projects/smoke/repos/workspace "{\"remote\":\"http://${host_ip}:${git_port}/smoke.git\"}" >/dev/null
  # No MCP servers: run-start MCP installs (task 257) download packages; packages/node/test/mcp-check.it.test.ts covers them.
  api PATCH /projects/smoke/config \
    '{"modes":{"dev":{"provider":"claude","model":"mock","effort":"low","max_run_minutes":3}},"mcp":{"dev":[]},"resources":{"mem_limit_mb":512,"cpus":1,"pids":256}}' \
    >/dev/null
  api POST /secrets '{"name":"SMOKE_CLAUDE_TOKEN","value":"smoke-not-a-real-token","project_ids":["smoke"]}' >/dev/null
  api POST /accounts '{"provider":"claude","name":"claude-smoke","kind":"subscription","secret":"SMOKE_CLAUDE_TOKEN"}' \
    >/dev/null
  run=$(api POST /projects/smoke/runs '{"mode":"dev"}')
  run_id=$(sed -n 's/.*"id":"\([0-9A-Z]*\)".*/\1/p' <<<"$run" | head -n1)
  echo "run: ${run_id} started"
  status=
  for _ in $(seq 120); do
    show=$(api GET "/runs/${run_id}")
    status=$(sed -n 's/.*"status":"\([a-z_]*\)".*/\1/p' <<<"$show" | head -n1)
    case $status in queued | starting | running) sleep 1 ;; *) break ;; esac
  done
  echo "run: ${run_id} ${status}"
  if [[ $status != succeeded ]] || ! grep -q '"reason":"agent finished"' <<<"$show"; then
    echo "$show" >&2
    "${compose[@]}" logs --tail 80 master >&2
    exit 1
  fi
  left=$(docker ps -aq --filter "label=vibem.run=${run_id}")
  [[ -z $left ]] || { echo "run container left behind: ${left}" >&2; exit 1; }
  echo "run container: started through the in-process node and removed"
fi
exit 0
