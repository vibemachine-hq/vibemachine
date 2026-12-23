#!/bin/bash
# UI bug hunt VM-2223: a Playwright server with Firefox and WebKit in Docker (the run container lacks their system libraries).
#   ./engines.sh up      prints the HUNT_PW_WS address; then e.g.
#     HUNT_ENGINE=webkit HUNT_PW_WS=<address> node drive.mjs 4104 3102 phone dark
#   ./engines.sh down    removes the container and its network (the image, 2 GB, stays: a run may not delete it)
# HUNT_SAFARI_FOCUS=1 adds Safari's focus rule (lib.mjs). The run's Docker budget of 2 GB holds one Firefox and one WebKit.
set -e
V=$(node -p "require('@playwright/test/package.json').version")
N=vibem-test-browsers-$(printf '%s' "${VIBEM_RUN_ID:-host}" | tail -c 8 | tr '[:upper:]' '[:lower:]')
docker rm -f "$N" >/dev/null 2>&1 || true
if [ "$1" = down ]; then docker network rm "$N" >/dev/null; exit; fi
docker network create "$N" >/dev/null 2>&1 || true
docker create --name "$N" --network "$N" --memory 2000m --shm-size 700m --pids-limit 800 --init \
  "mcr.microsoft.com/playwright:v$V-noble" npx -y "playwright@$V" run-server --port 3000 --host 0.0.0.0 >/dev/null
docker start "$N" >/dev/null
for _ in $(seq 60); do docker logs "$N" 2>&1 | grep -q Listening && break; sleep 0.5; done
echo "ws://$N:3000/"
