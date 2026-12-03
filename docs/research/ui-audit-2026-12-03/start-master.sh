#!/bin/bash
# UI audit VM-597: start a throwaway master from this tree's build on a test port (3101-3119).
#   start-master.sh <port> <datadir> [noseed]
# Seeded with scripts/seed-ui.mjs unless `noseed`; role master, scheduler off; owner password audit-owner-password.
set -e
WS="$(cd "$(dirname "$0")/../../.." && pwd)"
PORT=$1; DIR=$2
rm -rf "$DIR"; mkdir -p "$DIR"
[ "$3" = noseed ] || node "$WS/scripts/seed-ui.mjs" "$DIR" >/dev/null
export VIBEM_DATA_DIR=$DIR VIBEM_ROLE=master VIBEM_SCHEDULER=0 VIBEM_LOG_LEVEL=warn
if [ "$3" = noseed ]; then VIBEM_HOST=127.0.0.1 VIBEM_PORT=$PORT node "$WS/packages/master/dist/main.js" & P=$!; for i in $(seq 1 30); do curl -sf http://127.0.0.1:$PORT/api/v1/health >/dev/null && break; sleep 1; done; kill $P; wait $P || true; fi
echo 'audit-owner-password' | node "$WS/packages/master/dist/main.js" reset-password >/dev/null
VIBEM_HOST=127.0.0.1 VIBEM_PORT=$PORT exec node "$WS/packages/master/dist/main.js"
