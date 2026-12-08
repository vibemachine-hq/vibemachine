#!/bin/bash
# UI audit VM-1222 (copied from VM-434): start a throwaway master from this tree's build on a test port (3101-3119).
#   start-master.sh <port> <datadir> [seed|bulk|noseed]
# seed = scripts/seed-ui.mjs; bulk = seed + seed-bulk.mjs (long lists, long texts); noseed = fresh install with the
# owner password set. Role master, scheduler off; owner password audit-owner-password. Runs in the foreground.
set -e
WS="$(cd "$(dirname "$0")/../../.." && pwd)"
PORT=$1; DIR=$2; MODE=${3:-seed}
rm -rf "$DIR"; mkdir -p "$DIR"
[ "$MODE" = noseed ] || node "$WS/scripts/seed-ui.mjs" "$DIR" >/dev/null
[ "$MODE" = bulk ] && node "$WS/docs/research/ui-audit-vm-434/seed-bulk.mjs" "$DIR"
export VIBEM_DATA_DIR=$DIR VIBEM_ROLE=master VIBEM_SCHEDULER=0 VIBEM_LOG_LEVEL=warn
if [ "$MODE" = noseed ]; then VIBEM_HOST=127.0.0.1 VIBEM_PORT=$PORT node "$WS/packages/master/dist/main.js" & P=$!; for i in $(seq 1 30); do curl -sf http://127.0.0.1:$PORT/api/v1/health >/dev/null && break; sleep 1; done; kill $P; wait $P || true; fi
echo 'audit-owner-password' | node "$WS/packages/master/dist/main.js" reset-password >/dev/null
VIBEM_HOST=127.0.0.1 VIBEM_PORT=$PORT exec node "$WS/packages/master/dist/main.js"
