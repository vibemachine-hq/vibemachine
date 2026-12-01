#!/bin/sh
# Starts VibeMachine in the role given by VIBEM_ROLE (master | node | master+node).
# Any arguments replace the default command (e.g. `docker run … vibemachine vibem --version`).
set -eu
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
    if [ ! -f "$VIBEM_NODE_CONFIG" ]; then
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
