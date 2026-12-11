#!/usr/bin/env bash
# Cluster integration test (task VM-265, part 1 of VM-197): a throwaway master and two nodes from this tree, joined
# with the CA pin; runs packages/master/test/cluster.it.test.ts against them and removes everything on exit.
#
# No image build: the containers start from an existing base image (VIBEM_IT_CLUSTER_IMAGE, default vibemachine:dev —
# tini, the entrypoint, Node and the /app layout; a run builds a fresh one with scripts/image-build.sh, task VM-920,
# ~4 min) and this tree's fresh build (pnpm build) is copied over it with `docker cp` before they start (no bind
# mounts: the proxy refuses them). The base image must be close to this tree's dependencies (an image of a recent main).
#
# Names: vibem-test-cluster-master / -node-1 / -node-2 on the network vibem-test-cluster; inside a run each gets the
# run id's suffix (scripts/it-docker.sh) and the test reaches the master by container name. On the host the master
# also publishes 127.0.0.1:${VIBEM_TEST_CLUSTER_PORT:-3114}. Memory: master 384 MB, nodes 256 MB each.
#
# Node update (task VM-466): the master runs with VIBEM_TESTING=1 + VIBEM_TEST_NODE_UPDATE_IMAGES=present (the images
# count as in the registry: no node here can build or pull them); the update scenario's node claims protocol 30
# (VIBEM_TEST_PROTOCOL) and fakes the container swap (VIBEM_TEST_FAKE_SELF_UPDATE); the test restarts its container.
# Build-only connection (task VM-531): VIBEM_TEST_NODE_UPDATE_MISSING_ARCH=s390x makes the images of that arch missing;
# the scenario's node claims s390x (VIBEM_TEST_ARCH, so no other node can build them) and fakes the build
# (VIBEM_TEST_FAKE_IMAGE_BUILD): refused for its protocol, it builds its own image over the build-only connection.
# Prebuild (task VM-553): the test turns the automatic prebuild off (registry.prebuild_node_images) and runs a pass by
# hand (`vibem node image build --all-arches`) with a riscv64 node (VIBEM_TEST_ARCH) that fakes the build.
#
# Runtime: the nodes have no Docker. Their runs use the node's test-only replay mode (VIBEM_TESTING=1 +
# VIBEM_TEST_FAKE_RUNTIME=/app/test-fixtures/codex.jsonl, task VM-266): each session replays a recorded Codex
# transcript from packages/agent-adapters/test/fixtures in an empty workspace — no provider CLI, no limits spent.
# The scripted node (VIBEM_TEST_FAKE_RUNTIME=scripted, task VM-1546) runs the mock CLIs of agent-adapters/testkit as
# child processes in real cloned workspaces: its dev run commits, pushes through the git proxy and sends the task to
# review, the master merges, a test run verifies — dev → merge → test on a joined node without a provider.
#
# Foreign-arch scenario (task VM-198): VIBEM_IT_FOREIGN_ARCH=amd64 (or arm64) adds a node of that architecture
# (vibem-test-cluster-node-<arch>, 384 MB) that joins with the CA pin and takes a replayed run. On an arm64 host it runs
# under QEMU user emulation — allowed for these tests only (CLAUDE.md rule 4, DECISIONS.md 2026-12-02); the owner
# registers it once on the host (qemu-user-binfmt), runs never do. No image is built: the node role is pure JS, so the
# node is a plain <arch> ${VIBEM_IT_FOREIGN_BASE:-node:22-bookworm-slim} container with the base image's /app/master
# (its master-only native modules are never loaded) and this tree's overlay copied in before it starts. The <arch>
# base image is pulled once and kept for later runs. Emulation is probed through Docker (`uname -m` in that image;
# /proc/sys/fs/binfmt_misc is empty inside run containers); without it, or without the containerd image store when a
# pull of a foreign platform would replace the native tag, the scenario is skipped with a message and the rest runs.
#
#   scripts/cluster-it.sh                  # build, start, test, tear down
#   VIBEM_IT_CLUSTER_NO_BUILD=1 scripts/cluster-it.sh   # reuse the current dist/ dirs
#   VIBEM_IT_FOREIGN_ARCH=amd64 scripts/cluster-it.sh   # plus the amd64 node (QEMU on an arm64 host)
# Platforms (task VM-509): node 1 reads a fixture binfmt_misc (VIBEM_BINFMT_DIR) and reports the foreign platform as
# QEMU-emulated; node 2 (no binfmt_misc, no Docker) reports its native platform and why emulation is unknown.
#
#   VIBEM_IT_CLUSTER_FILTER=foreign …      # only the tests whose name matches (vitest -t)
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
  echo "base image $image not found (build it with scripts/image-build.sh; inside a run it tags vibem-test-vibemachine:<run id>: set VIBEM_IT_CLUSTER_IMAGE to it)" >&2
  exit 2
}
# The overlay below replaces only dist/: the base image's node_modules must already hold every runtime dependency of
# this tree (VM-796). Prints the missing `pkg: dep` pairs of image $1 (none = it fits).
tree_deps() {
  # shellcheck disable=SC2016 # JavaScript, not shell
  node -e '
    const fs = require("node:fs");
    const out = {};
    for (const p of ["master", "shared", "node", "agent-adapters"]) {
      const deps = JSON.parse(fs.readFileSync(`packages/${p}/package.json`, "utf8")).dependencies ?? {};
      out[p] = Object.entries(deps).filter(([, v]) => !String(v).startsWith("workspace:")).map(([k]) => k);
    }
    process.stdout.write(JSON.stringify(out));'
}
missing_deps() {
  # shellcheck disable=SC2016 # JavaScript, not shell
  docker run --rm --memory 128m --network none -e "DEPS=$(tree_deps)" --entrypoint node "$1" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const deps = JSON.parse(process.env.DEPS);
    const dirOf = (p) => (p === "master" ? "/app/master" : fs.realpathSync(`/app/master/node_modules/@vibem/${p}`));
    const found = (dir, dep) => {
      for (let d = dir; ; d = path.dirname(d)) {
        if (fs.existsSync(path.join(d, "node_modules", dep, "package.json"))) return true;
        if (d === path.dirname(d)) return false;
      }
    };
    const miss = [];
    for (const [p, list] of Object.entries(deps)) {
      let dir;
      try { dir = dirOf(p); } catch { miss.push(`${p}: (package missing)`); continue; }
      for (const dep of list) if (!found(dir, dep)) miss.push(`${p}: ${dep}`);
    }
    process.stdout.write(miss.join(", "));' 2>&1
}
missing="$(missing_deps "$image")"
if [ -n "$missing" ]; then
  # The newest other local VibeMachine image that has them, as a hint (a run builds its own with scripts/image-build.sh).
  hint=""
  for cand in $(docker images --format '{{.CreatedAt}}\t{{.Repository}}:{{.Tag}}' | sort -r | cut -f2 \
    | grep -E '(^|/|vibem-test-)vibemachine:' | grep -vx "$image" | head -10); do
    if [ -z "$(missing_deps "$cand")" ]; then hint="$cand"; break; fi
  done
  echo "cluster-it: base image $image is older than this tree: its node_modules lack ${missing}." >&2
  if [ -n "$hint" ]; then
    echo "cluster-it: the newest local image that has them: VIBEM_IT_CLUSTER_IMAGE=$hint scripts/cluster-it.sh" >&2
  else
    echo "cluster-it: rebuild it with scripts/image-build.sh (in a run: vibem-test-vibemachine:<run id>) and set VIBEM_IT_CLUSTER_IMAGE" >&2
  fi
  exit 2
fi
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
net="vibem-test-cluster${suffix}"
master="vibem-test-cluster-master${suffix}"
prefix="vibem-test-cluster-node"
work=""
foreign="${VIBEM_IT_FOREIGN_ARCH:-}"
foreign_base="${VIBEM_IT_FOREIGN_BASE:-node:22-bookworm-slim}"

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

# Preflight of the foreign-arch scenario: prints why it is skipped and clears $foreign, or leaves it set.
foreign_skip() {
  echo "cluster-it: SKIP foreign-arch scenario (${foreign}): $*" >&2
  foreign=""
}
foreign_probe() {
  timeout 120 docker run --rm --pull never --platform "linux/${foreign}" --memory 64m --network none \
    --entrypoint uname "$foreign_base" -m 2>&1 || true
}
if [ -n "$foreign" ]; then
  case "$foreign" in
    amd64) want=x86_64 ;;
    arm64) want=aarch64 ;;
    *) echo "VIBEM_IT_FOREIGN_ARCH must be amd64 or arm64 (got '${foreign}')" >&2; exit 2 ;;
  esac
  avail_mb="$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)"
  echo "cluster-it: foreign-arch ${foreign}: ${avail_mb} MB available; disk: $(df -h / | awk 'NR == 2 { print $4 " free of " $2 }')" >&2
  if [ "${avail_mb:-0}" -lt 1536 ]; then
    foreign_skip "only ${avail_mb} MB memory available (needs 1536 MB beside the cluster)"
  elif [ "$(df -Pk / | awk 'NR == 2 { print $4 }')" -lt 2097152 ]; then
    foreign_skip "less than 2 GB free on /"
  fi
fi
# Emulated, Node.js needs 4 KiB pages: on a 16 KiB-page arm64 kernel (the Raspberry Pi 5 default) qemu-user cannot
# honour V8's 4 KiB mprotect calls and node aborts in OS::SetPermissions (owner check of VM-198, 2026-12-02). The
# kernel is shared with every container, so the page size read here is the one the emulated node would get.
if [ -n "$foreign" ]; then
  native="$(docker info --format '{{.Architecture}}' 2>/dev/null || true)"
  pagesize="$(getconf PAGESIZE 2>/dev/null || echo 4096)"
  if [ "$native" != "$want" ] && [ "$pagesize" != 4096 ] && [ "${VIBEM_IT_FOREIGN_FORCE:-}" != 1 ]; then
    foreign_skip "the kernel uses ${pagesize}-byte pages; Node.js under qemu-user ${foreign} needs 4096 (V8 aborts in SetPermissions) — run it on a 4 KiB-page kernel (Pi 5: kernel=kernel8.img in config.txt) or check ${foreign} on a real ${foreign} node; VIBEM_IT_FOREIGN_FORCE=1 tries anyway"
  fi
fi
if [ -n "$foreign" ]; then
  out="$(foreign_probe)"
  if [ "$out" != "$want" ]; then
    if [ "$native" != "$want" ] && ! docker info --format '{{.DriverStatus}}' 2>/dev/null | grep -q containerd.snapshotter; then
      # The classic image store keeps one platform per tag: a pull would replace the host's native image.
      foreign_skip "${foreign_base} for linux/${foreign} is not cached and Docker does not use the containerd image store (a pull would replace the host's native tag); point VIBEM_IT_FOREIGN_BASE at a linux/${foreign} Node 22 image under a tag of its own"
    else
      echo "cluster-it: pulling ${foreign_base} for linux/${foreign} (once; kept for later runs)" >&2
      timeout 900 docker pull -q --platform "linux/${foreign}" "$foreign_base" >/dev/null || true
      out="$(foreign_probe)"
    fi
  fi
  if [ -n "$foreign" ] && [ "$out" != "$want" ]; then
    foreign_skip "no ${foreign} emulation through Docker (uname -m in ${foreign_base} for linux/${foreign} gave: ${out:-nothing}). On an arm64 Debian host the owner enables it once: sudo apt install qemu-user-binfmt (CONTRIBUTING.md, "amd64 node test under QEMU")"
  fi
fi

if [ "${VIBEM_IT_CLUSTER_NO_BUILD:-}" != 1 ]; then pnpm build >/dev/null; fi

# The overlay: this tree's dist/ dirs at the real paths of the base image (its @vibem packages are pnpm-injected).
real() { docker run --rm --memory 64m --entrypoint readlink "$image" -f "/app/master/node_modules/@vibem/$1"; }
mkdir -p "$work/root/app/master" "$work/root/usr/local/bin"
cp -r packages/master/dist packages/master/drizzle "$work/root/app/master/"
for pkg in shared node agent-adapters; do
  dest="$work/root$(real "$pkg")"
  mkdir -p "$dest"
  cp -r "packages/$pkg/dist" "$dest/"
  cp "packages/$pkg/package.json" "$dest/" # its exports map may have changed (VM-762)
done
# The mock provider CLIs and their scenarios (replay-dev/replay-test) of the scripted replay mode (VM-1546).
cp -r packages/agent-adapters/testkit "$work/root$(real agent-adapters)/"
# This tree's vibem CLI: what the scripted sessions call (`vibem next`, `task review`, `task verify`).
mkdir -p "$work/root/app/cli/dist"
cp -r packages/cli/dist/bundle "$work/root/app/cli/dist/"
cp images/vibemachine/entrypoint.sh "$work/root/usr/local/bin/vibem-entrypoint"
# The role-aware healthcheck (task VM-454); the nodes run it with a short interval (cluster.it.test.ts).
cp images/vibemachine/healthcheck.sh "$work/root/usr/local/bin/vibem-healthcheck"
# The recorded provider transcript the nodes' runs replay (VIBEM_TEST_FAKE_RUNTIME, task VM-266).
mkdir -p "$work/root/app/test-fixtures"
cp packages/agent-adapters/test/fixtures/codex/recorded-tool-call.jsonl "$work/root/app/test-fixtures/codex.jsonl"
# A poison variant (VM-630): the vault secret `nVm630PoisonValue` (synthetic) in the tool output and, in the agent's
# message, `Vm630PoisonValue` right after a `\n` escape — the serialized JSON then reads `\nVm630PoisonValue`, which
# the old master redacted into broken JSON and the channel died on.
sed -e 's/the secret word is mango/the secret word is nVm630PoisonValue/' \
  -e 's/"text":"mango"/"text":"word:\\nVm630PoisonValue"/' \
  packages/agent-adapters/test/fixtures/codex/recorded-tool-call.jsonl >"$work/root/app/test-fixtures/codex-poison.jsonl"
# A binfmt_misc fixture with QEMU entries (VIBEM_BINFMT_DIR of node 1: the platforms report, task VM-509).
mkdir -p "$work/root/app/test-fixtures/binfmt"
printf 'enabled\n' >"$work/root/app/test-fixtures/binfmt/status"
for cpu in x86_64 aarch64; do
  printf 'enabled\ninterpreter /usr/libexec/qemu-binfmt/%s-binfmt-P\nflags: POCF\noffset 0\n' "$cpu" \
    >"$work/root/app/test-fixtures/binfmt/qemu-$cpu"
done
chmod 755 "$work/root/usr/local/bin/vibem-entrypoint" "$work/root/usr/local/bin/vibem-healthcheck"
tar -C "$work/root" -cf "$work/overlay.tar" .

# The foreign node's tree: the base image's /app/master (pure JS for the node role) under this tree's overlay, owned by
# the image's node user (uid 1000), plus its /data.
if [ -n "$foreign" ]; then
  mkdir -p "$work/foreign/app" "$work/foreign/data"
  cid="$(docker create --memory 64m "$image")"
  docker cp "$cid:/app/master" - | tar -C "$work/foreign/app" -xf -
  docker rm -f "$cid" >/dev/null
  tar -C "$work/foreign" -xf "$work/overlay.tar"
  tar -C "$work/foreign" --owner=1000 --group=1000 --numeric-owner -cf "$work/foreign.tar" .
  rm -rf "$work/foreign"
fi

docker network create "$net" >/dev/null
publish=()
if ! it_in_run; then
  if command -v ss >/dev/null && ss -ltn | grep -q ":${port} "; then
    echo "port ${port} is busy; pick a free port in 3101-3119 (VIBEM_TEST_CLUSTER_PORT)" >&2
    exit 2
  fi
  publish=(-p "127.0.0.1:${port}:3100")
fi
# VIBEM_GIT_BASE_URL: the built-in git's clone URLs name the master on the cluster network, which the nodes (and the
# scripted replay's sessions, VM-1546) reach; the default 127.0.0.1 is the node container itself.
id="$(docker create --name "$master" --network "$net" --label "it.cluster=vibem${suffix}" \
  --memory 384m --memory-swap 384m --pids-limit 256 "${publish[@]}" \
  -e VIBEM_ROLE=master -e VIBEM_SCHEDULER_LOCK=off -e VIBEM_LOG_LEVEL=warn \
  -e VIBEM_NODE_LOST_AFTER_S=30 -e VIBEM_TESTING=1 -e VIBEM_TEST_NODE_UPDATE_IMAGES=present \
  -e VIBEM_TEST_NODE_UPDATE_MISSING_ARCH=s390x -e "VIBEM_GIT_BASE_URL=http://${master}:3100" "$image")"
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
  VIBEM_IT_CLUSTER_FOREIGN_ARCH="$foreign" VIBEM_IT_CLUSTER_FOREIGN_IMAGE="$foreign_base" \
  VIBEM_IT_CLUSTER_FOREIGN_OVERLAY="${foreign:+$work/foreign.tar}" VIBEM_IT_CLUSTER_REPORT="$work/report.txt" \
  pnpm vitest run packages/master/test/cluster.it.test.ts ${VIBEM_IT_CLUSTER_FILTER:+-t "$VIBEM_IT_CLUSTER_FILTER"}
if [ -s "$work/report.txt" ]; then sed 's/^/cluster-it: /' "$work/report.txt"; fi
echo "cluster-it: done in ${SECONDS} s" >&2
