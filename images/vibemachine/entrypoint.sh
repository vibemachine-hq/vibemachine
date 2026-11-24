#!/bin/sh
# Starts VibeMachine in the role given by VIBEM_ROLE (master | node | master+node).
# Any arguments replace the default command (e.g. `docker run … vibemachine vibem --version`).
set -eu
if [ "$#" -gt 0 ]; then
  exec "$@"
fi
case "${VIBEM_ROLE:-master+node}" in
  master | master+node)
    # The node daemon runs inside the master process once packages/node implements it (M2).
    exec node /app/master/dist/main.js
    ;;
  node)
    echo "vibemachine: role 'node' is not implemented yet (M2)" >&2
    exit 64
    ;;
  *)
    echo "vibemachine: unknown VIBEM_ROLE '${VIBEM_ROLE}' (expected master, node or master+node)" >&2
    exit 64
    ;;
esac
