#!/usr/bin/env bash
# Builds the vibemachine image from this checkout (task VM-920), on a dev machine and inside runs alike:
#   scripts/image-build.sh [-t <tag>]        # default tag vibemachine:dev; in a run vibem-test-vibemachine:<run id>
# The image carries this checkout's build stamp (VIBEM_BUILD_COMMIT/DIRTY/TIME/VERSION and the source label, like
# images.yml; VIBEM_BUILD_PACKAGE_VERSION=0.5.1-nightly.<date> in the env stamps a nightly, VM-1385), so `scripts/image-smoke.sh vibemachine <tag> --commit <sha> --version <ident>` can check it afterwards.
#
# Inside a run (VIBEM_RUN_ID set, or VIBEM_IMAGE_BUILD_CLASSIC=1) the run's Docker proxy allows neither BuildKit
# sessions nor the privileged container of a buildx `docker-container` builder, and it caps a build at
# docker_in_run.mem_limit_mb (2 GB by default; a larger --memory is lowered to it). So the script then
#   - builds with the classic builder (DOCKER_BUILDKIT=0) from a classic copy of the Dockerfile
#     (scripts/lib/classic-dockerfile.sh, written to .vibem-build/ inside the build context),
#   - builds the packages one at a time (VIBEM_BUILD_CONCURRENCY=1: two at once were OOM-killed) with a Node heap that
#     fits the cap (Node sizes its default heap from the cgroup limit, which ran tsc out of heap):
#     VIBEM_IMAGE_BUILD_HEAP_MB, default 1792,
#   - and without the type check (VIBEM_BUILD_NOCHECK=1, scripts/tsc-build.mjs, VM-1933): master's checked tsc -b
#     outgrew the heap (~1.9 GB), the emit alone needs ~0.75 GB; the gate type-checks the tree anyway.
#     VIBEM_IMAGE_BUILD_CHECK=1 keeps the check (with a larger docker_in_run.mem_limit_mb).
# The run default is not vibemachine:dev: that tag is the node's, shared by every run on it, and a run's build would
# replace it under the others. Point the IT scripts at the run's tag: VIBEM_IT_CLUSTER_IMAGE, VIBEM_IT_BACKUP_IMAGE,
# VIBEM_IT_PROXY_IMAGE, VIBEM_IT_BUNDLE_IMAGE, `native-bundle.sh --image` (the script prints them at the end).
# The image is always the engine's own architecture (VM-2915, CLAUDE.md rule 4): `--platform` says so, and when the
# engine's shared base tag is of another one (left by a `--platform` pull) the classic build takes the base from Docker's
# repository of the architecture (amd64/node, arm64v8/node): pulling the shared tag again would swap it under others.
# Outside runs it is a plain BuildKit `docker build` with the Dockerfile's defaults. VIBEM_IMAGE_BUILD_CLASSIC=0 forces
# BuildKit inside a run (e.g. a run whose Docker is not the proxy). Takes ~4 min on an 8-CPU node; `df -h /` first.
set -euo pipefail
cd "$(dirname "$0")/.."

tag=vibemachine:dev
if [[ -n ${VIBEM_RUN_ID:-} ]]; then tag="vibem-test-vibemachine:$(printf '%s' "$VIBEM_RUN_ID" | tr '[:upper:]' '[:lower:]')"; fi
while [[ $# -gt 0 ]]; do
  case $1 in
    -t | --tag) tag=${2:?}; shift 2 ;;
    *) echo "usage: $0 [-t <tag>]" >&2; exit 64 ;;
  esac
done

classic=${VIBEM_IMAGE_BUILD_CLASSIC:-}
if [[ -z $classic ]]; then
  if [[ -n ${VIBEM_RUN_ID:-} ]]; then classic=1; else classic=0; fi
fi

commit=$(git rev-parse HEAD 2>/dev/null || true)
dirty=0
if [[ -n $commit && -n $(git status --porcelain --untracked-files=no 2>/dev/null) ]]; then dirty=1; fi
version=$(node -e "import('./scripts/build-info.mjs').then((m) => console.log(m.buildIdent() ?? ''))")
native=$(docker version --format '{{.Server.Arch}}')
args=(
  --platform "linux/${native}"
  --build-arg "VIBEM_BUILD_COMMIT=${commit}"
  --build-arg "VIBEM_BUILD_DIRTY=${dirty}"
  --build-arg "VIBEM_BUILD_TIME=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  --build-arg "VIBEM_BUILD_VERSION=${version}"
  --build-arg "VIBEM_BUILD_PACKAGE_VERSION=${VIBEM_BUILD_PACKAGE_VERSION:-}"
  --label org.opencontainers.image.source=https://github.com/vibemachine-hq/vibemachine
  -t "$tag"
)

if [[ $classic == 1 ]]; then
  mkdir -p .vibem-build
  # shellcheck source=scripts/lib/classic-dockerfile.sh
  . scripts/lib/classic-dockerfile.sh
  classic_dockerfile images/vibemachine/Dockerfile .vibem-build/vibemachine.Dockerfile
  base=$(sed -n 's/^ARG NODE_IMAGE=//p' images/vibemachine/Dockerfile)
  have=$(docker image inspect --format '{{.Architecture}}' "$base" 2>/dev/null || true)
  if [[ -n $have && $have != "$native" ]]; then
    case $native in
      amd64) own="amd64/${base}" ;;
      arm64) own="arm64v8/${base}" ;;
      *) echo "image-build: ${base} is ${have} here and this engine is ${native}" >&2; exit 1 ;;
    esac
    echo "image-build: ${base} is ${have} here; building from ${own}" >&2
    args+=(--build-arg "NODE_IMAGE=${own}")
  fi
  heap=${VIBEM_IMAGE_BUILD_HEAP_MB:-1792}
  nocheck=1
  if [[ ${VIBEM_IMAGE_BUILD_CHECK:-} == 1 ]]; then nocheck=; fi
  echo "image-build: ${tag} (${version:-unknown}), classic builder, one package at a time, Node heap ${heap} MB," \
    "$([[ -n $nocheck ]] && echo 'no type check' || echo 'type-checked')" >&2
  DOCKER_BUILDKIT=0 docker build -f .vibem-build/vibemachine.Dockerfile "${args[@]}" \
    --build-arg VIBEM_BUILD_CONCURRENCY=1 \
    --build-arg "VIBEM_BUILD_NOCHECK=${nocheck}" \
    --build-arg "VIBEM_BUILD_NODE_OPTIONS=--max-old-space-size=${heap}" .
else
  echo "image-build: ${tag} (${version:-unknown}), BuildKit" >&2
  DOCKER_BUILDKIT=1 docker build -f images/vibemachine/Dockerfile "${args[@]}" .
fi
echo "image-build: built ${tag}" >&2
if [[ $tag != vibemachine:dev ]]; then
  echo "image-build: use it with VIBEM_IT_CLUSTER_IMAGE=${tag} / VIBEM_IT_BACKUP_IMAGE=… / VIBEM_IT_PROXY_IMAGE=… /" \
    "VIBEM_IT_BUNDLE_IMAGE=… or scripts/native-bundle.sh --image ${tag} (a run cannot remove images; the node's image GC does)" >&2
fi
