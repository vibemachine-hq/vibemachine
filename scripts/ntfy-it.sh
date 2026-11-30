#!/usr/bin/env bash
# ntfy integration test (task 289): starts a throwaway ntfy server (vibem-test-ntfy, 64 MB, port 3116 by default),
# runs packages/master/test/ntfy.it.test.ts against it and removes the container. Inside a run with Docker-in-run
# the server is reached by container name on a network of its own (scripts/it-docker.sh, task VM-109).
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh
image="${VIBEM_TEST_NTFY_IMAGE:-binwiederhier/ntfy:v2.11.0}"
it_setup vibem-test-ntfy "${VIBEM_TEST_NTFY_PORT:-3116}" 80
trap it_cleanup EXIT
it_cleanup
it_network
docker run -d --name "$it_name" --memory 64m --memory-swap 64m --pids-limit 64 "${it_publish[@]}" \
  "$image" serve --listen-http ":${it_inner}" >/dev/null
url="http://${it_host}:${it_port}"
for _ in $(seq 30); do
  curl -sf "${url}/v1/health" >/dev/null && break
  sleep 1
done
curl -sf "${url}/v1/health" >/dev/null || { docker logs --tail 50 "$it_name" >&2; exit 1; }
VIBEM_IT_NTFY_URL="$url" pnpm vitest run packages/master/test/ntfy.it.test.ts
