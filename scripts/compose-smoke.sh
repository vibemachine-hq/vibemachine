#!/usr/bin/env bash
# M0 acceptance smoke: builds the vibemachine image, starts the master profile as a throwaway compose project
# (vibem-test-compose, port 3119 by default), waits for /api/v1/health, then tears everything down (incl. volumes).
set -euo pipefail
cd "$(dirname "$0")/.."
port="${VIBEM_TEST_PORT:-3119}"
project=vibem-test-compose
if ss -ltn | grep -q ":${port} "; then
  echo "port ${port} is busy; set VIBEM_TEST_PORT to a free port in 3101-3119" >&2
  exit 2
fi
cleanup() { VIBEM_PORT="$port" docker compose -p "$project" --profile master down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT
VIBEM_PORT="$port" docker compose -p "$project" --profile master up -d --build
for _ in $(seq 60); do
  if body=$(curl -sf "http://127.0.0.1:${port}/api/v1/health"); then
    echo "health: ${body}"
    arch=$(docker image inspect vibemachine:dev --format '{{.Architecture}}')
    size=$(docker image inspect vibemachine:dev --format '{{.Size}}')
    echo "image: vibemachine:dev arch=${arch} size=$((size / 1024 / 1024)) MB"
    exit 0
  fi
  sleep 1
done
echo "master did not become healthy" >&2
VIBEM_PORT="$port" docker compose -p "$project" --profile master logs --tail 50 >&2
exit 1
