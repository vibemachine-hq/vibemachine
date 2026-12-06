#!/usr/bin/env bash
# TLS proxy profile (task VM-13): Caddy (images/proxy/Caddyfile, caddy:2.8.4-alpine) in front of a fresh master from
# vibemachine:dev on a network of its own, the proxy at a fixed address the master trusts (VIBEM_TRUSTED_PROXIES), as
# docker-compose.proxy.yml sets it up. scripts/proxy-check.mjs then checks from a third container: http → https,
# HSTS, login required, a Secure session cookie over the proxy (none over plain http), the client address behind the
# proxy and a WebSocket upgrade. No bind mounts or published ports (works inside runs); everything is removed after.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh

image="${VIBEM_IT_PROXY_IMAGE:-vibemachine:dev}"
caddy="${VIBEM_IT_CADDY_IMAGE:-caddy:2.8.4-alpine}"
subnet="${VIBEM_IT_PROXY_SUBNET:-172.30.251.0/29}"
proxy_ip="${subnet%.*}.6" # the top of the /29: the master, started first, gets a low address
if ! command -v docker >/dev/null; then
  echo "no docker CLI on PATH (inside a run: vibem pkg install docker-client)" >&2
  exit 2
fi
docker image inspect "$image" >/dev/null 2>&1 || {
  echo "base image $image not found (build it with scripts/image-build.sh; inside a run it tags vibem-test-vibemachine:<run id>: set VIBEM_IT_PROXY_IMAGE to it)" >&2
  exit 2
}
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
net="vibem-test-proxy${suffix}"
master="vibem-test-proxy-master${suffix}"
proxy="vibem-test-proxy-caddy${suffix}"
checker="vibem-test-proxy-check${suffix}"
cleanup() {
  docker rm -f -v "$checker" "$proxy" "$master" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
}
trap cleanup EXIT
cleanup
code="$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"

docker network create --subnet "$subnet" "$net" >/dev/null
docker create --name "$master" --network "$net" --memory 384m --memory-swap 384m --pids-limit 256 \
  -e VIBEM_ROLE=master -e VIBEM_SCHEDULER_LOCK=off -e VIBEM_LOG_LEVEL=warn -e VIBEM_SETUP_CODE="$code" \
  -e VIBEM_TRUSTED_PROXIES="${proxy_ip}/32" -e VIBEM_PUBLIC_HOSTS="$proxy" "$image" >/dev/null
docker start "$master" >/dev/null
docker create --name "$proxy" --network "$net" --ip "$proxy_ip" --memory 64m --memory-swap 64m --pids-limit 128 \
  -e VIBEM_PROXY_DOMAIN="$proxy" -e VIBEM_PROXY_TLS=internal -e VIBEM_PROXY_UPSTREAM="${master}:3100" "$caddy" >/dev/null
docker cp images/proxy/Caddyfile "$proxy:/etc/caddy/Caddyfile"
docker start "$proxy" >/dev/null
# The checker trusts any certificate: Caddy's internal CA is generated at its first start.
docker create --name "$checker" --network "$net" --memory 128m --memory-swap 128m --entrypoint node \
  -e NODE_TLS_REJECT_UNAUTHORIZED=0 "$image" /tmp/proxy-check.mjs "$proxy" "$master" "$code" >/dev/null
docker cp scripts/proxy-check.mjs "$checker:/tmp/proxy-check.mjs"
if ! docker start -a "$checker"; then
  echo "--- proxy log" >&2
  docker logs --tail 40 "$proxy" >&2 || true
  echo "--- master log" >&2
  docker logs --tail 40 "$master" >&2 || true
  exit 1
fi
echo "proxy-it: all checks passed"
