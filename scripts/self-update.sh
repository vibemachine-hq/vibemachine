#!/usr/bin/env bash
# Updates a Docker compose install of VibeMachine from a pipeline (task VM-1025, SPEC §17.45.9). It runs on the host
# that runs the master's container, called by the `ssh` steps of the self-update pipeline (docs/pipelines/
# self-update.yaml); the master restarts during the update, so the update itself runs detached and the pipeline's
# `wait` step (resume_after_restart) picks up its result after the restart.
#
#   self-update.sh backup          a backup through the master's API, waits for it (SELF_UPDATE_URL, SELF_UPDATE_TOKEN)
#   self-update.sh start <tag>     records the running tag, starts the update to <tag> detached, returns at once
#   self-update.sh wait            waits for the update's result: exit 0 healthy on <tag>, 1 rolled back or failed
#   self-update.sh rollback        puts the backup and the previous tag back (detached; the master restarts again)
#
# The update: [pull SELF_UPDATE_PULL_IMAGE and tag it as the compose image], `docker compose up -d` of the master service
# with VIBEM_TAG=<tag>, then the container's own health check must say healthy within SELF_UPDATE_HEALTH_TIMEOUT seconds
# (180); else the backup goes back (`vibem-master restore`) and the previous tag starts again (automatic rollback).
# SELF_UPDATE_UPDATE_CMD replaces the pull and compose steps with an installation's own command (it gets VIBEM_TAG);
# SELF_UPDATE_ROLLBACK_CMD replaces the restore and the start of the previous tag (VIBEM_TAG = the previous tag,
# SELF_UPDATE_BACKUP = the backup's path in the master's data volume).
#
# Environment (the pipeline's vars and secrets):
#   SELF_UPDATE_CONTAINER         the master's container (default vibemachine-master-1)
#   SELF_UPDATE_COMPOSE_PROJECT   compose project (default: the container's com.docker.compose.project label)
#   SELF_UPDATE_COMPOSE_DIR       directory with the compose files (default: the container's working_dir label)
#   SELF_UPDATE_COMPOSE_FILES     compose files, colon-separated (default: the container's config_files label)
#   SELF_UPDATE_COMPOSE_PROFILE   compose profile (default master), SELF_UPDATE_SERVICE the service (default master)
#   SELF_UPDATE_PULL_IMAGE        a registry image to pull for <tag> (`{tag}` is replaced), e.g.
#                           ghcr.io/vibemachine-hq/vibemachine:{tag}; it is tagged as the compose image's name:<tag>
#   DIGEST                  the image digest the owner approved (sha256:<hex>; Update now passes the one the update
#                           check found, VM-62): the pull is pinned to it, so a tag that moved since is refused; an
#                           installation's own SELF_UPDATE_UPDATE_CMD gets it as VIBEM_DIGEST. Never used for a rollback.
#   SELF_UPDATE_URL, SELF_UPDATE_TOKEN  the master's URL and an owner API token (backup only; the token from the vault)
#   SELF_UPDATE_DIR   state directory (default /var/tmp/vibem-self-update); one subdirectory per pipeline run
#   VIBEM_PIPELINE_RUN      the pipeline run (set by the pipeline; keys the state directory)
#   VIBEM_OUTPUT            the pipeline's output file: start writes previous=<tag>, backup backup=<path>
set -euo pipefail

container=${SELF_UPDATE_CONTAINER:-vibemachine-master-1}
service=${SELF_UPDATE_SERVICE:-master}
profile=${SELF_UPDATE_COMPOSE_PROFILE:-master}
health_timeout=${SELF_UPDATE_HEALTH_TIMEOUT:-180}
wait_timeout=${SELF_UPDATE_WAIT_TIMEOUT:-1800}
state_root=${SELF_UPDATE_DIR:-/var/tmp/vibem-self-update}
run_id=${VIBEM_PIPELINE_RUN:-manual}
case "$run_id" in *[!A-Za-z0-9_-]*) echo "bad VIBEM_PIPELINE_RUN: $run_id" >&2; exit 2 ;; esac
state=$state_root/$run_id
self=$(cd "$(dirname "$0")" && pwd)/$(basename "$0")

say() { echo "self-update: $*"; }
output() { if [ -n "${VIBEM_OUTPUT:-}" ]; then echo "$1" >>"$VIBEM_OUTPUT"; fi; }
label() { docker inspect "$container" --format "{{index .Config.Labels \"$1\"}}" 2>/dev/null || true; }
image_of() { docker inspect "$container" --format '{{.Config.Image}}'; }

compose() {
  local project dir files args=()
  project=${SELF_UPDATE_COMPOSE_PROJECT:-$(label com.docker.compose.project)}
  dir=${SELF_UPDATE_COMPOSE_DIR:-$(label com.docker.compose.project.working_dir)}
  files=${SELF_UPDATE_COMPOSE_FILES:-$(label com.docker.compose.project.config_files)}
  [ -n "$project" ] && [ -n "$dir" ] || { echo "no compose project or directory for $container" >&2; return 1; }
  local IFS=:,
  for f in $files; do args+=(-f "$f"); done
  docker compose -p "$project" --project-directory "$dir" "${args[@]}" --profile "$profile" "$@"
}

# Starts <tag> [pinned to <digest>]: the installation's command, or pull + compose up.
deploy() {
  local tag=$1 cmd=$2 digest=${3:-}
  if [ -n "$cmd" ]; then
    VIBEM_TAG=$tag VIBEM_DIGEST=$digest sh -c "$cmd"
    return
  fi
  if [ -n "${SELF_UPDATE_PULL_IMAGE:-}" ]; then
    local ref=${SELF_UPDATE_PULL_IMAGE//\{tag\}/$tag} name
    name=$(image_of)
    name=${name%%@*}
    name=${name%:*}
    # Pinned: exactly the approved image (a tag that moved since fails the pull).
    [ -z "$digest" ] || ref="$ref@$digest"
    docker pull "$ref"
    docker tag "$ref" "$name:$tag"
  elif [ -n "$digest" ]; then
    say "warning: DIGEST $digest is not checked without SELF_UPDATE_PULL_IMAGE or SELF_UPDATE_UPDATE_CMD"
  fi
  VIBEM_TAG=$tag compose up -d --no-build "$service"
}

healthy() {
  local deadline=$((SECONDS + health_timeout)) status
  while [ "$SECONDS" -lt "$deadline" ]; do
    status=$(docker inspect "$container" --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' 2>/dev/null || echo missing)
    case "$status" in
      healthy) return 0 ;;
      none) echo "the container has no health check" >&2; return 1 ;;
    esac
    sleep "${SELF_UPDATE_HEALTH_POLL:-2}"
  done
  echo "not healthy after ${health_timeout} s (last: $status)" >&2
  return 1
}

# The running image's tag; a reference pinned by digest (`name:tag@sha256:<hex>`, VM-62) keeps its tag.
tag_of() { local i; i=$(image_of); i=${i%%@*}; echo "${i##*:}"; }

# Rolling back to <tag> after a failed update: the new version may have migrated the database, which an older one
# does not read, so the backup taken before the update goes back first (`vibem-master restore --force` keeps the
# replaced state in /data/pre-restore-<time>/). Without a recorded backup (or SELF_UPDATE_RESTORE_ON_ROLLBACK=0) only the
# image goes back. SELF_UPDATE_ROLLBACK_CMD replaces all of it.
restore_and_deploy() {
  local tag=$1 backup=""
  if [ -n "${SELF_UPDATE_ROLLBACK_CMD:-}" ]; then
    SELF_UPDATE_BACKUP=$(cat "$state/backup" 2>/dev/null || true) deploy "$tag" "$SELF_UPDATE_ROLLBACK_CMD"
    return
  fi
  [ "${SELF_UPDATE_RESTORE_ON_ROLLBACK:-1}" = 0 ] || backup=$(cat "$state/backup" 2>/dev/null || true)
  if [ -n "$backup" ] && [ -z "${SELF_UPDATE_UPDATE_CMD:-}" ]; then
    say "restoring $backup with $tag"
    VIBEM_TAG=$tag compose stop "$service"
    VIBEM_TAG=$tag compose run --rm --no-deps "$service" vibem-master restore "$backup" --force
  fi
  deploy "$tag" "${SELF_UPDATE_UPDATE_CMD:-}"
}

case "${1:-}" in
  backup)
    : "${SELF_UPDATE_URL:?SELF_UPDATE_URL is required}" "${SELF_UPDATE_TOKEN:?SELF_UPDATE_TOKEN is required (an owner API token from the vault)}"
    auth=(-H "authorization: Bearer $SELF_UPDATE_TOKEN")
    job=$(curl -fsS "${auth[@]}" -H 'content-type: application/json' -X POST \
      -d "{\"key\":\"self-update-$run_id\"}" "$SELF_UPDATE_URL/api/v1/backup" | jq -r .job_id)
    say "backup job $job"
    deadline=$((SECONDS + ${SELF_UPDATE_BACKUP_TIMEOUT:-1800}))
    while :; do
      body=$(curl -fsS "${auth[@]}" "$SELF_UPDATE_URL/api/v1/jobs/$job")
      status=$(jq -r .status <<<"$body")
      case "$status" in
        succeeded)
          path=$(jq -r '.result.path // empty' <<<"$body")
          say "backup done: ${path:-?}"
          output "backup=${path}"
          if [ -n "$path" ]; then mkdir -p "$state" && echo "$path" >"$state/backup"; fi
          exit 0
          ;;
        failed | cancelled)
          echo "backup $status: $(jq -r '.error // empty' <<<"$body")" >&2
          exit 1
          ;;
      esac
      [ "$SECONDS" -lt "$deadline" ] || { echo "backup still $status after the timeout" >&2; exit 1; }
      sleep "${SELF_UPDATE_BACKUP_POLL:-2}"
    done
    ;;
  start)
    tag=${2:?usage: self-update.sh start <tag>}
    case "$tag" in *[!A-Za-z0-9_.+-]*) echo "bad tag: $tag" >&2; exit 2 ;; esac
    case "${DIGEST:-}" in '' | sha256:[0-9a-f]*) ;; *) echo "bad DIGEST: $DIGEST" >&2; exit 2 ;; esac
    mkdir -p "$state"
    printf '%s\n' "${DIGEST:-}" >"$state/digest"
    if [ -f "$state/previous" ]; then
      previous=$(cat "$state/previous") # a retried start keeps the first record
    else
      previous=$(tag_of)
      echo "$previous" >"$state/previous"
    fi
    echo "$tag" >"$state/target"
    rm -f "$state/result"
    output "previous=$previous"
    say "updating $container from $previous to $tag${DIGEST:+ ($DIGEST)} (detached; log $state/apply.log)"
    # Its own session: the master's restart ends this SSH connection, not the update.
    setsid "$self" apply </dev/null >"$state/apply.log" 2>&1 &
    exit 0
    ;;
  apply)
    tag=$(cat "$state/target")
    previous=$(cat "$state/previous")
    digest=$(cat "$state/digest" 2>/dev/null || true)
    # A moment for the pipeline to record the start step before the master restarts (a pull or build takes longer).
    sleep "${SELF_UPDATE_APPLY_DELAY:-5}"
    say "deploying $tag${digest:+ ($digest)}"
    if deploy "$tag" "${SELF_UPDATE_UPDATE_CMD:-}" "$digest" && healthy; then
      say "healthy on $tag"
      echo succeeded >"$state/result"
      exit 0
    fi
    if [ "$tag" = "$previous" ]; then
      echo failed >"$state/result" # a rollback that failed: nothing older to go back to
      exit 1
    fi
    say "update to $tag failed: rolling back to $previous"
    if restore_and_deploy "$previous" && healthy; then
      echo rolled_back >"$state/result"
    else
      echo failed >"$state/result"
    fi
    exit 1
    ;;
  restore)
    previous=$(cat "$state/previous")
    sleep "${SELF_UPDATE_APPLY_DELAY:-5}"
    if restore_and_deploy "$previous" && healthy; then
      echo rolled_back >"$state/result"
      exit 0
    fi
    echo failed >"$state/result"
    exit 1
    ;;
  wait)
    [ -f "$state/target" ] || { echo "no update started for run $run_id" >&2; exit 1; }
    deadline=$((SECONDS + wait_timeout))
    until [ -f "$state/result" ]; do
      [ "$SECONDS" -lt "$deadline" ] || { echo "the update did not finish within ${wait_timeout} s" >&2; exit 1; }
      sleep "${SELF_UPDATE_WAIT_POLL:-2}"
    done
    tail -n 40 "$state/apply.log" || true
    result=$(cat "$state/result")
    say "result: $result (running $(tag_of))"
    [ "$result" = succeeded ]
    ;;
  rollback)
    [ -f "$state/previous" ] || { echo "no recorded previous tag for run $run_id" >&2; exit 1; }
    previous=$(cat "$state/previous")
    if [ "$(cat "$state/result" 2>/dev/null)" = rolled_back ] && [ "$(tag_of)" = "$previous" ]; then
      say "already rolled back to $previous"
      exit 0
    fi
    echo "$previous" >"$state/target"
    rm -f "$state/result"
    say "rolling back $container to $previous (detached; log $state/apply.log)"
    setsid "$self" restore </dev/null >"$state/apply.log" 2>&1 &
    exit 0
    ;;
  *)
    sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
    exit 2
    ;;
esac
