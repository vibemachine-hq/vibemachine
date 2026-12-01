# shellcheck shell=bash
# Host settings for a compose master+node whose in-process node starts run containers (task 232). Sourced by
# scripts/compose-smoke.sh and deploy scripts (e.g. an operator's own dev-instance deploy).
#
#   compose_host_env <node-data-dir>      exports VIBEM_UID/VIBEM_GID (current user), VIBEM_DOCKER_GID (socket group)
#                                         and VIBEM_NODE_DATA_DIR, and creates the node data dir (owned by the user)
#   compose_host_chown_data <compose…>    gives the master's /data volume to VIBEM_UID:VIBEM_GID (one-off root
#                                         detached `compose run` of the master service; a no-op when it already is)

compose_host_env() {
  local dir=$1
  export VIBEM_UID VIBEM_GID VIBEM_DOCKER_GID VIBEM_NODE_DATA_DIR
  VIBEM_UID=$(id -u)
  VIBEM_GID=$(id -g)
  VIBEM_DOCKER_GID=$(stat -c %g /var/run/docker.sock)
  mkdir -p "$dir"
  chmod 700 "$dir"
  VIBEM_NODE_DATA_DIR=$(cd "$dir" && pwd -P)
}

compose_host_chown_data() {
  # Detached (`run -d`, then wait/logs/rm), not attached: a deploy container's Docker socket (the node's deploy proxy,
  # VM-232) refuses attach. The script is the same either way.
  local cid code
  cid=$("$@" run -d --no-deps -T --user 0:0 --entrypoint sh master -c \
    'owner=$(stat -c %u:%g /data); [ "$owner" = "$1" ] || chown -R "$1" /data
     # Docker copies the image'"'"'s /data (and its owner) into an empty volume on every mount; a file keeps it.
     [ -e /data/.owner ] || { echo "$1" >/data/.owner && chown "$1" /data/.owner; }' sh "${VIBEM_UID}:${VIBEM_GID}") ||
    return 1
  code=$(docker wait "$cid") || code=1
  [ "$code" = 0 ] || docker logs "$cid" >&2 || true
  docker rm "$cid" >/dev/null 2>&1 || true
  [ "$code" = 0 ]
}
