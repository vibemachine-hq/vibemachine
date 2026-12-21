#!/bin/bash
# VM-2178: a fresh throwaway master from this tree's build on a test port (3101-3119), no seed (setup wizard).
# Scheduler on (health ticks, inbox items), test-only flags so a replay node can join. Foreground; start as a job.
#   start-master.sh <port> <datadir>
set -e
WS="$(cd "$(dirname "$0")/../../.." && pwd)"
PORT=$1; DIR=$2
rm -rf "$DIR"; mkdir -p "$DIR"
export VIBEM_DATA_DIR=$DIR VIBEM_ROLE=master VIBEM_LOG_LEVEL=warn VIBEM_NODE_LOST_AFTER_S=86400 VIBEM_TESTING=1
VIBEM_HOST=0.0.0.0 VIBEM_PORT=$PORT exec node "$WS/packages/master/dist/main.js"
