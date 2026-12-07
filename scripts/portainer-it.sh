#!/usr/bin/env bash
# Pipeline portainer steps against a real Portainer CE (task VM-850). Inside a run whose project and node allow test
# machines (SPEC §17.43): creates the run's test machine (or uses VIBEM_IT_TEST_MACHINE), starts
# `portainer/portainer-ce:2.21.5` in it (512 MB, 127.0.0.1:9000, the machine's Docker socket), initialises a throwaway
# admin, an API token (in /root/vibem-portainer-token, root only) and the local environment, pulls busybox for the
# stacks, runs packages/master/test/pipeline-portainer.it.test.ts and removes Portainer and the stacks' containers (and
# the test machine when this script created it). The test machine is not reachable from the run's network, so the
# test runs the portainer target's commands in it with `vibem test-machine exec`.
set -euo pipefail
cd "$(dirname "$0")/.."
node_name="${VIBEM_IT_NODE:-}"
created=''
machine="${VIBEM_IT_TEST_MACHINE:-}"
if [ -z "$machine" ]; then
  if [ -z "$node_name" ]; then
    echo "set VIBEM_IT_NODE=<node> (a node with runtime.allow_test_machines) or VIBEM_IT_TEST_MACHINE=<id>" >&2
    exit 2
  fi
  machine="$(vibem test-machine create --node "$node_name" --memory-mb 2048 --ttl 60 --json | node -e \
    'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).id))')"
  created="$machine"
fi
tm() { vibem test-machine exec "$machine" -- "$1"; }
cleanup() {
  tm 'docker rm -f vibem-portainer $(docker ps -aq --filter name=vibem-pt-) >/dev/null 2>&1; rm -f /root/vibem-portainer-token; true' >/dev/null 2>&1 || true
  if [ -n "$created" ]; then vibem test-machine rm "$created" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT
tm 'command -v jq >/dev/null && command -v curl >/dev/null || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl jq >/dev/null)'
tm 'set -e
docker rm -f vibem-portainer $(docker ps -aq --filter name=vibem-pt-) >/dev/null 2>&1 || true
docker volume rm vibem-portainer-data >/dev/null 2>&1 || true
docker pull -q busybox:stable >/dev/null
docker run -d --name vibem-portainer --memory 512m -p 127.0.0.1:9000:9000 -v /var/run/docker.sock:/var/run/docker.sock \
  -v vibem-portainer-data:/data portainer/portainer-ce:2.21.5 >/dev/null
P=http://127.0.0.1:9000/api
for i in $(seq 60); do curl -sf $P/system/status >/dev/null && break; sleep 1; done
PW="$(head -c 18 /dev/urandom | base64 | tr -d "/+=")Aa1!"
body="$(jq -n --arg p "$PW" "{Username: \"admin\", Password: \$p}")"
curl -sf -X POST $P/users/admin/init -H "Content-Type: application/json" -d "$body" >/dev/null
jwt="$(curl -sf -X POST $P/auth -H "Content-Type: application/json" -d "$body" | jq -r .jwt)"
(umask 077; curl -sf -X POST $P/users/1/tokens -H "Authorization: Bearer $jwt" -H "Content-Type: application/json" \
  -d "$(jq -n --arg p "$PW" "{description: \"vibem-it\", password: \$p}")" | jq -r .rawAPIKey > /root/vibem-portainer-token)
curl -sf -X POST $P/endpoints -H "X-API-Key: $(cat /root/vibem-portainer-token)" -F Name=local -F EndpointCreationType=1 >/dev/null
echo "portainer ready"'
VIBEM_IT_TEST_MACHINE="$machine" pnpm vitest run packages/master/test/pipeline-portainer.it.test.ts
