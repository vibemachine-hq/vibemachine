#!/bin/bash
# UI audit VM-434: joins a live node in the VM-266 replay mode to a running throwaway master (start-master.sh), gives
# it a repo mirror (make-repo.sh) and starts a run on it. Research tool, no Docker: DOCKER_HOST / VIBEM_DOCKER_SOCK point
# at a missing socket, so the node reports Docker down and never creates a container.
#   live-node.sh <port> <node-home>      (runs the node agent in the foreground; Ctrl-C / kill stops it)
set -e
WS="$(cd "$(dirname "$0")/../../.." && pwd)"
PORT=$1; NH=$2; B=http://127.0.0.1:$PORT/api/v1
rm -rf "$NH"; mkdir -p "$NH"
J="$NH/cookies"
curl -sf -c "$J" -H 'content-type: application/json' -d '{"password":"audit-owner-password"}' "$B/auth/login" >/dev/null
api() { curl -s -b "$J" -H 'content-type: application/json' -X "$1" "$B$2" ${3:+-d "$3"}; }
TOK=$(api POST /nodes/tokens '{"name":"audit-live-join"}')
T=$(echo "$TOK" | python3 -Ic 'import json,sys; print(json.load(sys.stdin)["secret"])')
CA=$(echo "$TOK" | python3 -Ic 'import json,sys; print(json.load(sys.stdin)["ca_fingerprint"])')
export HOME="$NH" VIBEM_NODE_CONFIG="$NH/node.json" VIBEM_NODE_SPOOL_DIR="$NH/spool" VIBEM_NODE_DATA="$NH/data"
export DOCKER_HOST="unix://$NH/no-docker.sock" VIBEM_DOCKER_SOCK="$NH/no-docker.sock"
export VIBEM_TESTING=1 VIBEM_TEST_FAKE_RUNTIME="$WS/packages/agent-adapters/test/fixtures/codex/recorded-tool-call.jsonl"
export VIBEM_TEST_FAKE_RUNTIME_DELAY_MS=${DELAY_MS:-1500000}
VIBEM_JOIN_TOKEN=$T VIBEM_JOIN_CA_SHA256=$CA node "$WS/packages/node/dist/bin.js" join --master "https://127.0.0.1:$PORT" --name audit-live
bash "$WS/docs/research/ui-audit-vm-434/make-repo.sh" "$VIBEM_NODE_DATA" shop storefront >/dev/null
api POST /projects/shop/repos '{"name":"storefront","remote":"https://gitea.example.com/shop/storefront.git","default_branch":"main"}' >/dev/null
api PATCH /projects/shop/config '{"mcp":{"dev":[],"research":[]},"modes":{"dev":{"provider":"codex","model":"gpt-5-codex"}}}' >/dev/null
api POST /accounts '{"provider":"codex","name":"codex-replay","kind":"api_key","credential":"replay-not-a-real-key"}' >/dev/null
( sleep 12; api POST /projects/shop/runs '{"mode":"dev","node":"audit-live"}' > "$NH/run.json" ) &
exec node "$WS/packages/node/dist/bin.js" run
