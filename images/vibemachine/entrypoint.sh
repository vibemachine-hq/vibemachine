#!/bin/sh
# Starts VibeMachine in the role given by VIBEM_ROLE (master | node | master+node).
# Any arguments replace the default command (e.g. `docker run … vibemachine vibem --version`).
set -eu

# V8 heap limit from the container's memory limit (task VM-592). Node 22 sizes its heap from the cgroup limit but never
# below ~259 MB, so in a 256 MB node container the heap could outgrow the container (the steamdeck node swapped until V8
# aborted with "JavaScript heap out of memory"), and a 1 GB container still got only a quarter of it as heap. The old
# space gets the limit minus headroom for the young generation and native memory (code, buffers, sockets, pipes; a
# fresh agent has ~50 MB outside its heap): a quarter of the limit, at least 96 MB; at least 64 MB old space.
# `VIBEM_HEAP_MB` overrides it, a `--max-old-space-size` already in NODE_OPTIONS wins, and without a limit Node keeps
# its default.
vibem_heap_mb() {
  if [ -n "${VIBEM_HEAP_MB:-}" ]; then
    echo "$VIBEM_HEAP_MB"
    return 0
  fi
  root="${VIBEM_CGROUP_ROOT:-/sys/fs/cgroup}"
  limit=""
  if [ -r "$root/memory.max" ]; then
    limit="$(cat "$root/memory.max")"
  elif [ -r "$root/memory/memory.limit_in_bytes" ]; then
    limit="$(cat "$root/memory/memory.limit_in_bytes")"
  fi
  case "$limit" in '' | *[!0-9]*) return 0 ;; esac
  # cgroup v1 says "unlimited" with a huge number; nothing above 1 TiB is a real container limit.
  [ "${#limit}" -le 13 ] || return 0
  mb=$((limit / 1048576))
  [ "$mb" -le 1048576 ] || return 0
  headroom=$((mb / 4))
  [ "$headroom" -ge 96 ] || headroom=96
  heap=$((mb - headroom))
  [ "$heap" -ge 64 ] || heap=64
  # The container size the heap was sized for (task VM-686): the agent reports it, so a container resized later
  # without a restart (`docker update --memory`) shows up as a heap limit that no longer matches.
  echo "$heap $mb"
}
case " ${NODE_OPTIONS:-} " in
  *--max-old-space-size* | *--max_old_space_size*) ;;
  *)
    sized="$(vibem_heap_mb)"
    heap="${sized%% *}"
    if [ -n "$heap" ]; then
      NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--max-old-space-size=$heap"
      export NODE_OPTIONS
      case "$sized" in
        *" "*)
          VIBEM_HEAP_SIZED_FOR_MB="${sized#* }"
          export VIBEM_HEAP_SIZED_FOR_MB
          ;;
      esac
    fi
    ;;
esac

# The node's diagnostic report on a fatal error (task VM-602) must not hold the environment: the runtime setting is
# ignored on that path in Node 22, the flag is not.
case " ${NODE_OPTIONS:-} " in
  *--report-exclude-env*) ;;
  *)
    NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--report-exclude-env"
    export NODE_OPTIONS
    ;;
esac

# A uid without a passwd entry (task VM-1325): compose runs the container as the host user (VIBEM_UID:VIBEM_GID, e.g.
# 1001:1002), which the image does not know. OpenSSH's ssh refuses to start without an entry ("No user exists for uid
# 1001"), so every pipeline ssh step, the docker-over-ssh target and SSH git remotes from the master failed. Like the
# run image (VM-752): /etc/passwd and /etc/group are writable for any uid and get a `vibem` entry for it, with a
# writable HOME (the given one, else the data dir /data, else /tmp/vibem-home). The image has no setuid/setgid binaries, so a
# forged entry gains nothing. VIBEM_PASSWD_FILE/VIBEM_GROUP_FILE stand in for both files in tests.
vibem_passwd_entry() {
  pw="${VIBEM_PASSWD_FILE:-/etc/passwd}"
  gr="${VIBEM_GROUP_FILE:-/etc/group}"
  uid="$(id -u)"
  gid="$(id -g)"
  if [ -n "${VIBEM_PASSWD_FILE:-}" ]; then
    has_user() { grep -q "^[^:]*:[^:]*:$1:" "$pw"; }
    has_group() { grep -q "^[^:]*:[^:]*:$1:" "$gr"; }
    has_name() { grep -q "^$1:" "$2"; }
  else
    has_user() { getent passwd "$1" >/dev/null 2>&1; }
    has_group() { getent group "$1" >/dev/null 2>&1; }
    has_name() { if [ "$2" = "$pw" ]; then getent passwd "$1" >/dev/null 2>&1; else getent group "$1" >/dev/null 2>&1; fi; }
  fi
  has_user "$uid" && return 0
  if [ -z "${HOME:-}" ] || [ "$HOME" = / ] || [ ! -w "$HOME" ]; then
    if [ -w "${VIBEM_DATA_DIR:-/data}" ]; then
      HOME="${VIBEM_DATA_DIR:-/data}"
    else
      HOME=/tmp/vibem-home
      mkdir -p "$HOME" 2>/dev/null || true
    fi
    export HOME
  fi
  if [ ! -w "$pw" ] || [ ! -w "$gr" ]; then
    echo "vibemachine: uid $uid has no passwd entry and $pw is not writable: ssh will refuse to start" >&2
    return 0
  fi
  name=vibem
  has_name "$name" "$pw" && name="vibem-$uid"
  echo "$name:x:$uid:$gid:VibeMachine:$HOME:/bin/sh" >>"$pw"
  if ! has_group "$gid"; then
    gname=vibem
    has_name "$gname" "$gr" && gname="vibem-$gid"
    echo "$gname:x:$gid:" >>"$gr"
  fi
  export USER="$name" LOGNAME="$name"
}
vibem_passwd_entry

if [ "$#" -gt 0 ]; then
  exec "$@"
fi
case "${VIBEM_ROLE:-master+node}" in
  master | master+node)
    # master+node: the node agent runs inside the master process and joins it over loopback (task 32).
    exec node /app/master/dist/main.js
    ;;
  node)
    # A node container: join once with VIBEM_MASTER_URL + VIBEM_JOIN_TOKEN (node token kept in /data), then run.
    bin=/app/master/node_modules/@vibem/node/dist/bin.js
    # A uid without a passwd entry in the image (the machine's own vibem user, task VM-297) gets HOME=/: the node's
    # state (spool, tools' caches) then goes to the data volume instead.
    if [ -z "${HOME:-}" ] || [ "$HOME" = / ] || [ ! -w "$HOME" ]; then
      if [ -w /data ]; then export HOME=/data; fi
    fi
    export VIBEM_NODE_CONFIG="${VIBEM_NODE_CONFIG:-/data/node.json}"
    # The spool in the volume too (task VM-293): run as a uid without a passwd entry (the machine's vibem user) the
    # container's HOME is /, which that user cannot write.
    export VIBEM_NODE_SPOOL_DIR="${VIBEM_NODE_SPOOL_DIR:-/data/spool}"
    # The data volume outlives the node (VM-2465): one that was removed, or moved to a new master, left its identity
    # here. Another join token than the one that identity came from means: join again. A plain restart has the same one.
    # An identity from before VM-2465 does not name its token: only VIBEM_JOIN_NEW=1 (the provisioning's node-service
    # step, whose token is always new) replaces it.
    join=0
    if [ ! -f "$VIBEM_NODE_CONFIG" ]; then
      join=1
    elif [ -n "${VIBEM_MASTER_URL:-}" ] && [ -n "${VIBEM_JOIN_TOKEN:-}" ]; then
      used="$(sed -n 's/.*"join_token_sha256": *"\([0-9a-f]*\)".*/\1/p' "$VIBEM_NODE_CONFIG" | head -n1)"
      given="$(printf %s "$VIBEM_JOIN_TOKEN" | sha256sum | cut -d' ' -f1)"
      if [ -n "$used" ]; then
        [ "$used" = "$given" ] || join=1
      elif [ "${VIBEM_JOIN_NEW:-}" = 1 ]; then
        join=1
      else
        echo "vibemachine: going on as the node stored in $VIBEM_NODE_CONFIG; to join with a new token instead, delete that file" >&2
      fi
      [ "$join" = 0 ] || echo "vibemachine: new join token: joining $VIBEM_MASTER_URL again instead of going on as the node stored in $VIBEM_NODE_CONFIG" >&2
    fi
    if [ "$join" = 1 ]; then
      if [ -z "${VIBEM_MASTER_URL:-}" ] || [ -z "${VIBEM_JOIN_TOKEN:-}" ]; then
        echo "vibemachine: role 'node' needs VIBEM_MASTER_URL and VIBEM_JOIN_TOKEN for the first start" >&2
        exit 64
      fi
      # An https:// master is pinned by VIBEM_JOIN_CA_SHA256 (read by the join command, task 260).
      node "$bin" join --master "$VIBEM_MASTER_URL" ${VIBEM_NODE_NAME:+--name "$VIBEM_NODE_NAME"}
    fi
    exec node "$bin" run
    ;;
  *)
    echo "vibemachine: unknown VIBEM_ROLE '${VIBEM_ROLE}' (expected master, node or master+node)" >&2
    exit 64
    ;;
esac
