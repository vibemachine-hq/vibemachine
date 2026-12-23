#!/bin/bash
# UI bug hunt VM-2223: joins a replay node to a running throwaway master (start-master.sh) so real runs start and end
# while pages are open. Research tool, no Docker: DOCKER_HOST points at a missing socket. The node replays a recorded
# Claude transcript (VIBEM_TESTING=1 + VIBEM_TEST_FAKE_RUNTIME, task VM-266): 20 s before output, 5 s per line, so a run
# lasts about 50 s and succeeds. Runs then start with POST /projects/<slug>/runs {"mode":"dev","node":"hunt-live"}.
#   live-node.sh <port> <node-home> [node-name]     (start it as a background job; it ends with the node agent)
# TRANSCRIPT=scripted runs the mock CLIs in real clones instead. Always with a NEW node home: a home of the replay mode
# has only a version stamp, and the session then starts the claude found on PATH. Directories with a real provider CLI
# are taken off PATH here for that reason.
# Setup it does once: a join token, the join, MCP servers off for dev/test (their install fails without the tools),
# node settings max_load_per_core 8 (a busy shared host reads as overloaded otherwise) and max_runs 4.
set -e
WS="$(cd "$(dirname "$0")/../../.." && pwd)"
PORT=$1; NH=$2; NAME=${3:-hunt-live}; B=http://127.0.0.1:$PORT/api/v1
rm -rf "$NH"; mkdir -p "$NH"
PATH=$(echo "$PATH" | tr ':' '\n' | while read -r d; do [ -x "$d/claude" ] || [ -x "$d/codex" ] || echo "$d"; done | paste -sd:)
export PATH
J="$NH/cookies"
curl -sf -c "$J" -H 'content-type: application/json' -d '{"password":"hunt-owner-password"}' "$B/auth/login" >/dev/null
api() { curl -s -b "$J" -H 'content-type: application/json' -X "$1" ${3:+-H "If-Match: $3"} ${4:+-d "$4"} "$B$2"; }
ver() { api GET "$1" | python3 -Ic 'import json,sys; print(json.load(sys.stdin)["version"])'; }
T=$(api POST /nodes/tokens '' '{"name":"'"$NAME"'-join"}' | python3 -Ic 'import json,sys; print(json.load(sys.stdin)["secret"])')
export HOME="$NH" VIBEM_NODE_CONFIG="$NH/node.json" VIBEM_NODE_SPOOL_DIR="$NH/spool" VIBEM_NODE_DATA="$NH/data"
export DOCKER_HOST="unix://$NH/no-docker.sock" VIBEM_DOCKER_SOCK="$NH/no-docker.sock"
VIBEM_JOIN_TOKEN=$T node "$WS/packages/node/dist/bin.js" join --master "http://127.0.0.1:$PORT" --name "$NAME"
api PATCH /config "$(ver /config)" '{"mcp":{"dev":[],"test":[]}}' >/dev/null
api PATCH /nodes/$NAME "$(ver /nodes/$NAME)" '{"settings":{"max_load_per_core":8}}' >/dev/null
api PATCH /nodes/$NAME "$(ver /nodes/$NAME)" '{"settings":{"max_runs":4}}' >/dev/null
export VIBEM_TESTING=1 VIBEM_TEST_FAKE_RUNTIME="${TRANSCRIPT:-$WS/packages/agent-adapters/test/fixtures/claude/tool-call.jsonl}"
export VIBEM_TEST_FAKE_RUNTIME_DELAY_MS=${DELAY_MS:-20000} VIBEM_TEST_FAKE_RUNTIME_LINE_MS=${LINE_MS:-5000}
exec node "$WS/packages/node/dist/bin.js" run
