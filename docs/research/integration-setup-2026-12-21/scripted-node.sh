#!/bin/bash
# VM-2178: joins a scripted replay node (VIBEM_TESTING=1 + VIBEM_TEST_FAKE_RUNTIME=scripted, VM-1546) to the throwaway
# master: sessions are the testkit's mock CLIs as node child processes in really cloned workspaces (clone, commit,
# push through the master's git proxy, vibem task review), so clone/push/merge failures of a half-done setup show up
# the way they would in a real run, without a provider or Docker.  scripted-node.sh <port> <node-home>
set -e
WS="$(cd "$(dirname "$0")/../../.." && pwd)"
PORT=$1; NH=$2; NAME=${3:-scripted}; B=http://127.0.0.1:$PORT/api/v1
rm -rf "$NH"; mkdir -p "$NH"
J="$NH/cookies"
curl -sf -c "$J" -H 'content-type: application/json' -d "{\"password\":\"${OWNER_PASSWORD:-setup-owner-password-2178}\"}" "$B/auth/login" >/dev/null
api() { curl -s -b "$J" -H 'content-type: application/json' -X "$1" ${3:+-H "If-Match: $3"} ${4:+-d "$4"} "$B$2"; }
ver() { api GET "$1" | python3 -Ic 'import json,sys; print(json.load(sys.stdin)["version"])'; }
T=$(api POST /nodes/tokens '' '{"name":"scripted-join"}' | python3 -Ic 'import json,sys; print(json.load(sys.stdin)["secret"])')
export HOME="$NH" VIBEM_NODE_CONFIG="$NH/node.json" VIBEM_NODE_SPOOL_DIR="$NH/spool" VIBEM_NODE_DATA="$NH/data"
export DOCKER_HOST="unix://$NH/no-docker.sock" VIBEM_DOCKER_SOCK="$NH/no-docker.sock"
VIBEM_JOIN_TOKEN=$T node "$WS/packages/node/dist/bin.js" join --master "http://127.0.0.1:$PORT" --name $NAME
api PATCH /nodes/$NAME "$(ver /nodes/$NAME)" '{"settings":{"max_load_per_core":8,"max_runs":4,"max_temp_c":99}}' >/dev/null
export VIBEM_TESTING=1 VIBEM_TEST_FAKE_RUNTIME=scripted VIBEM_TEST_SCRIPTED_DEV=${SCRIPTED_DEV:-replay-dev}
exec node "$WS/packages/node/dist/bin.js" run
