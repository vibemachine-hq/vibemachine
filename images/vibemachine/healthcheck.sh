#!/bin/sh
# The image's HEALTHCHECK (task VM-454), by VIBEM_ROLE like the entrypoint:
#   master | master+node  the master's HTTP health endpoint on VIBEM_PORT;
#   node                  `vibem-node health`: the node agent's health file (connected to the master, or reconnecting
#                         for at most 5 min, and Docker reachable). Nothing listens on a port in the node role.
set -eu
case "${VIBEM_ROLE:-master+node}" in
  node)
    # The same default as the entrypoint: the health file lives next to the node config.
    export VIBEM_NODE_CONFIG="${VIBEM_NODE_CONFIG:-/data/node.json}"
    exec node /app/master/node_modules/@vibem/node/dist/bin.js health
    ;;
  *)
    exec node -e "fetch('http://127.0.0.1:'+(process.env.VIBEM_PORT||3100)+'/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
    ;;
esac
