# shellcheck shell=bash
# The run image per instance (VM-116): deploy scripts build `vibemachine-run:<instance>-<sha>` from the commit they
# deploy and start the master with VIBEM_RUN_IMAGE pointing to it, so image changes reach runs and two instances on one
# host (dev, prod) never share — or silently change — each other's run image. Source it from the repo root.
#
#   run_image_inputs [<commit>]                   prints a 16-hex hash of the run image's inputs: their git trees at
#                                                 <commit>; without one, HEAD plus uncommitted changes of those paths
#   run_image_ensure <instance> <sha> <inputs> [<build context>]
#                                                 prints vibemachine-run:<instance>-<sha> after making sure it exists:
#                                                 an image built from the same inputs is retagged (no rebuild),
#                                                 otherwise it is built (native arch; RUN_IMAGE_DOCKERFILE overrides
#                                                 the Dockerfile, e.g. a classic-builder copy, VM-232)
#   run_image_of <container>                      the VIBEM_RUN_IMAGE a (master) container was started with, if any
#   run_image_prune <instance> <keep tag>...      removes the instance's other run image tags (images still used by a
#                                                 running session stay: Docker refuses to remove them)
#
# Projects' images (vibem-project-<slug>:<key>) rebuild on their own: their cache key includes the base image's id.

RUN_IMAGE_REPO=vibemachine-run
# Image label with the inputs hash (not `vibem.*`: those are VibeMachine's managed-object labels).
RUN_IMAGE_INPUTS_LABEL=org.vibemachine.run-image.inputs
# What images/vibemachine-run/Dockerfile copies from the repo.
RUN_IMAGE_PATHS=(images/vibemachine-run package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json
  tsconfig.json packages/shared packages/cli)
# Free disk (GB) a run image build needs; checked with `df` first (CLAUDE.md: big builds check the disk).
RUN_IMAGE_MIN_FREE_GB=${RUN_IMAGE_MIN_FREE_GB:-3}

run_image_inputs() {
  local commit=${1:-} p
  {
    for p in "${RUN_IMAGE_PATHS[@]}"; do
      printf '%s %s\n' "$p" "$(git rev-parse --verify -q "${commit:-HEAD}:$p" || echo missing)"
    done
    if [ -z "$commit" ]; then
      # Uncommitted work is deployed too (deploy-dev warns about it): it belongs to the inputs.
      git diff HEAD -- "${RUN_IMAGE_PATHS[@]}"
      git ls-files --others --exclude-standard -z -- "${RUN_IMAGE_PATHS[@]}" | xargs -0 -r git hash-object --
    fi
  } | sha256sum | cut -c1-16
}

run_image_ensure() {
  local instance=$1 sha=$2 inputs=$3 context=${4:-.} tag existing avail
  tag="${RUN_IMAGE_REPO}:${instance}-${sha}"
  existing=$(docker images --filter "label=${RUN_IMAGE_INPUTS_LABEL}=${inputs}" --format '{{.ID}}' "$RUN_IMAGE_REPO" |
    head -n 1)
  if [ -n "$existing" ]; then
    docker tag "$existing" "$tag" >&2
    echo "run image: ${tag} = ${existing} (inputs ${inputs} unchanged, no rebuild)" >&2
  else
    df -h / >&2
    avail=$(df -Pk / | awk 'NR == 2 {print int($4 / 1048576)}')
    if [ "${avail:-0}" -lt "$RUN_IMAGE_MIN_FREE_GB" ]; then
      echo "run image: only ${avail} GB free on /; ${RUN_IMAGE_MIN_FREE_GB} GB needed for the build" >&2
      return 1
    fi
    echo "run image: building ${tag} (inputs ${inputs})" >&2
    docker build -f "${RUN_IMAGE_DOCKERFILE:-${context}/images/vibemachine-run/Dockerfile}" \
      --label "${RUN_IMAGE_INPUTS_LABEL}=${inputs}" -t "$tag" "$context" >&2 || return 1
  fi
  echo "$tag"
}

run_image_of() {
  # No such container (a first deploy) prints nothing and is no error, also under pipefail.
  { docker inspect "$1" --format '{{range .Config.Env}}{{println .}}{{end}}' 2>/dev/null || true; } |
    sed -n 's/^VIBEM_RUN_IMAGE=//p' | head -n 1
}

run_image_prune() {
  local instance=$1 t keep
  shift
  # No match is fine (an installation on published images has no local ones): grep's 1 would fail a pipefail caller.
  docker images "$RUN_IMAGE_REPO" --format '{{.Repository}}:{{.Tag}}' |
    { grep "^${RUN_IMAGE_REPO}:${instance}-" || true; } |
    while read -r t; do
      for keep in "$@"; do [ "$t" = "$keep" ] && continue 2; done
      docker rmi "$t" >/dev/null 2>&1 || true
    done
}
