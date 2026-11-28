#!/usr/bin/env bash
# ntfy integration test (task 289): starts a throwaway ntfy server (vibem-test-ntfy, 64 MB, port 3116 by default),
# runs packages/master/test/ntfy.it.test.ts against it and removes the container.
set -euo pipefail
cd "$(dirname "$0")/.."
port="${VIBEM_TEST_NTFY_PORT:-3116}"
name=vibem-test-ntfy
image="${VIBEM_TEST_NTFY_IMAGE:-binwiederhier/ntfy:v2.11.0}"
if ss -ltn | grep -q ":${port} "; then
  echo "port ${port} is busy; set VIBEM_TEST_NTFY_PORT to a free port in 3101-3119" >&2
  exit 2
fi
cleanup() { docker rm -f -v "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker run -d --name "$name" --memory 64m --memory-swap 64m --pids-limit 64 \
  -p "127.0.0.1:${port}:80" "$image" serve >/dev/null
url="http://127.0.0.1:${port}"
for _ in $(seq 30); do
  curl -sf "${url}/v1/health" >/dev/null && break
  sleep 1
done
curl -sf "${url}/v1/health" >/dev/null || { docker logs --tail 50 "$name" >&2; exit 1; }
VIBEM_IT_NTFY_URL="$url" pnpm vitest run packages/master/test/ntfy.it.test.ts
