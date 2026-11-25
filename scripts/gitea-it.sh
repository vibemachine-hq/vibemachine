#!/usr/bin/env bash
# Git provider integration test (task 14): starts a throwaway Gitea container (vibem-test-gitea, memory capped,
# port 3118 by default), creates an admin + token + organisation, runs packages/master/test/gitea.it.test.ts against
# it and removes the container (no volume: data lives in the container only).
set -euo pipefail
cd "$(dirname "$0")/.."
port="${VIBEM_TEST_GITEA_PORT:-3118}"
name=vibem-test-gitea
image="${VIBEM_TEST_GITEA_IMAGE:-gitea/gitea:1.22}"
if ss -ltn | grep -q ":${port} "; then
  echo "port ${port} is busy; set VIBEM_TEST_GITEA_PORT to a free port in 3101-3119" >&2
  exit 2
fi
cleanup() { docker rm -f -v "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup
docker run -d --name "$name" --memory 512m --memory-swap 512m --pids-limit 256 \
  -p "127.0.0.1:${port}:3000" \
  -e GITEA__security__INSTALL_LOCK=true \
  -e GITEA__database__DB_TYPE=sqlite3 \
  -e GITEA__server__ROOT_URL="http://127.0.0.1:${port}/" \
  -e GITEA__server__DISABLE_SSH=true \
  -e GITEA__service__DISABLE_REGISTRATION=true \
  -e GITEA__mailer__ENABLED=false \
  -e GITEA__log__LEVEL=Warn \
  "$image" >/dev/null
url="http://127.0.0.1:${port}"
for _ in $(seq 90); do
  curl -sf "${url}/api/v1/version" >/dev/null && break
  sleep 1
done
curl -sf "${url}/api/v1/version" >/dev/null || { docker logs --tail 50 "$name" >&2; exit 1; }
admin_pw="$(head -c 18 /dev/urandom | base64 | tr -d '/+=')Aa1"
docker exec -u git "$name" gitea admin user create --admin --username vibem-admin --password "$admin_pw" \
  --email admin@vibemachine.invalid --must-change-password=false >/dev/null
token=$(docker exec -u git "$name" gitea admin user generate-access-token --username vibem-admin \
  --token-name it --scopes all --raw)
curl -sf -X POST "${url}/api/v1/orgs" -H "authorization: token ${token}" -H 'content-type: application/json' \
  -d '{"username":"vibem-it","visibility":"private"}' >/dev/null
VIBEM_IT_GITEA_URL="$url" VIBEM_IT_GITEA_TOKEN="$token" VIBEM_IT_GITEA_OWNER=vibem-it \
  pnpm vitest run packages/master/test/gitea.it.test.ts
