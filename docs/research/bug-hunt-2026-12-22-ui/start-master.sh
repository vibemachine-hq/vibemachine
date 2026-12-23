#!/bin/bash
# UI bug hunt VM-2223: start a throwaway master from this tree's build on a test port (3101-3119).
#   start-master.sh <port> <datadir> [seed|bulk|noseed]
# seed = scripts/seed-ui.mjs (the e2e seed); bulk = seed + seed-bulk.mjs (project `bulk`: 150+ tasks and runs, long and
# non-Latin text); noseed = a fresh install (setup wizard). Role master, scheduler off, the e2e test-only integration
# adapter, the seeded node kept for a day (as e2e/fixtures.ts). Owner password: hunt-owner-password (not for noseed).
# Runs in the foreground (start it as a background job and stop it at the end).
set -e
WS="$(cd "$(dirname "$0")/../../.." && pwd)"
PORT=$1; DIR=$2; MODE=${3:-seed}
rm -rf "$DIR"; mkdir -p "$DIR"
[ "$MODE" = noseed ] || node "$WS/scripts/seed-ui.mjs" "$DIR" >/dev/null
[ "$MODE" = bulk ] && node "$WS/docs/research/bug-hunt-2026-12-22-ui/seed-bulk.mjs" "$DIR"
export VIBEM_DATA_DIR=$DIR VIBEM_ROLE=master VIBEM_SCHEDULER=${SCHED:-0} VIBEM_LOG_LEVEL=warn VIBEM_NODE_LOST_AFTER_S=86400
export VIBEM_TESTING=1 VIBEM_TEST_FAKE_INTEGRATIONS=1
[ "$MODE" = noseed ] || echo 'hunt-owner-password' | node "$WS/packages/master/dist/main.js" reset-password >/dev/null
VIBEM_HOST=127.0.0.1 VIBEM_PORT=$PORT exec node "$WS/packages/master/dist/main.js"
