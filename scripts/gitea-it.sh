#!/usr/bin/env bash
# Git provider integration test (task 14): starts a throwaway Gitea (container vibem-test-gitea, memory capped,
# port 3118 by default), creates an admin + token + organisation and a regular (non-admin) user + token, runs
# packages/master/test/gitea.it.test.ts and the gitea adapter contract (gitea.contract.test.ts, VM-828) against it and
# removes it (no volume: data lives in the container only).
# The regular user also covers run access in regular mode end to end: a clone through the master's read proxy (VM-238).
#
# Without Docker (run containers, task VM-178): VIBEM_TEST_GITEA_BIN=<path to a gitea binary> runs the binary
# instead, with its data in a temporary directory that is removed afterwards.
#
# Inside a run with Docker-in-run (task VM-109) the container listens on the test port on a network of its own and is
# reached by container name (scripts/it-docker.sh); on the host it publishes 127.0.0.1:<port> as before.
set -euo pipefail
cd "$(dirname "$0")/.."
port="${VIBEM_TEST_GITEA_PORT:-3118}"
image="${VIBEM_TEST_GITEA_IMAGE:-gitea/gitea:1.22}"
bin="${VIBEM_TEST_GITEA_BIN:-}"
if [ -n "$bin" ]; then
  if command -v ss >/dev/null && ss -ltn | grep -q ":${port} "; then
    echo "port ${port} is busy; set VIBEM_TEST_GITEA_PORT to a free port in 3101-3119" >&2
    exit 2
  fi
  url="http://127.0.0.1:${port}"
  work="$(mktemp -d /tmp/vibem-test-gitea.XXXXXX)"
  pid=""
  cleanup() {
    if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
    rm -rf "$work"
  }
  trap cleanup EXIT
  mkdir -p "$work/custom/conf"
  cat >"$work/custom/conf/app.ini" <<EOF
RUN_MODE = prod
[security]
INSTALL_LOCK = true
[database]
DB_TYPE = sqlite3
PATH = $work/gitea.db
[repository]
ROOT = $work/repos
[server]
HTTP_ADDR = 127.0.0.1
HTTP_PORT = ${port}
ROOT_URL = ${url}/
DISABLE_SSH = true
APP_DATA_PATH = $work/data
[service]
DISABLE_REGISTRATION = true
[mailer]
ENABLED = false
[webhook]
ALLOWED_HOST_LIST = *
[log]
LEVEL = Warn
ROOT_PATH = $work/log
EOF
  # Gitea writes its own git config: a home of its own, not the caller's (read-only in runs) global config.
  gitea() { env -u GIT_CONFIG_GLOBAL HOME="$work" GITEA_WORK_DIR="$work" "$bin" --config "$work/custom/conf/app.ini" "$@"; }
  # exec: $! is the server itself, so the cleanup's kill reaches it (not just a subshell).
  (exec env -u GIT_CONFIG_GLOBAL HOME="$work" GITEA_WORK_DIR="$work" "$bin" --config "$work/custom/conf/app.ini" web) \
    >"$work/web.log" 2>&1 &
  pid=$!
else
  # shellcheck source=it-docker.sh
  . scripts/it-docker.sh
  it_setup vibem-test-gitea "$port" 3000
  name="$it_name"
  url="http://${it_host}:${it_port}"
  trap it_cleanup EXIT
  it_cleanup
  it_network
  it_run --name "$name" --memory 512m --memory-swap 512m --pids-limit 256 "${it_publish[@]}" \
    -e GITEA__security__INSTALL_LOCK=true \
    -e GITEA__database__DB_TYPE=sqlite3 \
    -e GITEA__server__HTTP_PORT="$it_inner" \
    -e GITEA__server__ROOT_URL="${url}/" \
    -e GITEA__server__DISABLE_SSH=true \
    -e GITEA__service__DISABLE_REGISTRATION=true \
    -e GITEA__mailer__ENABLED=false \
    -e GITEA__log__LEVEL=Warn \
    -e GITEA__webhook__ALLOWED_HOST_LIST='*' \
    -e GITEA__webhook__DELIVER_TIMEOUT=10 \
    "$image" >/dev/null
  gitea() { docker exec -u git "$name" gitea "$@"; }
fi
for _ in $(seq 90); do
  curl -sf "${url}/api/v1/version" >/dev/null && break
  sleep 1
done
if ! curl -sf "${url}/api/v1/version" >/dev/null; then
  if [ -n "$bin" ]; then tail -n 50 "$work/web.log" >&2; else docker logs --tail 50 "$name" >&2; fi
  exit 1
fi
admin_pw="$(head -c 18 /dev/urandom | base64 | tr -d '/+=')Aa1"
gitea admin user create --admin --username vibem-admin --password "$admin_pw" \
  --email admin@vibemachine.invalid --must-change-password=false >/dev/null
token=$(gitea admin user generate-access-token --username vibem-admin --token-name it --scopes all --raw)
curl -sf -X POST "${url}/api/v1/orgs" -H "authorization: token ${token}" -H 'content-type: application/json' \
  -d '{"username":"vibem-it","visibility":"private"}' >/dev/null
# A regular (non-admin) user owning its repos (Gitea regular mode, tasks VM-64/VM-178).
gitea admin user create --username vibem-user --password "$admin_pw" \
  --email user@vibemachine.invalid --must-change-password=false >/dev/null
user_token=$(gitea admin user generate-access-token --username vibem-user --token-name it --raw \
  --scopes write:repository,write:user,write:issue)
# A token lacking scopes for the adapter contract's missing_scopes scenario (task VM-828).
scoped_token=$(gitea admin user generate-access-token --username vibem-user --token-name it-scoped --raw \
  --scopes read:repository,read:user)
# Where Gitea delivers webhooks to the test's master (task VM-14): this container's address on the service network
# in a run, 127.0.0.1 with the binary; empty on the host with Docker (the webhook scenario is skipped there).
callback=""
if [ -n "$bin" ]; then
  callback=127.0.0.1
elif [ -n "${it_net:-}" ]; then
  callback=$(docker network inspect "$it_net" \
    -f '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{"\n"}}{{end}}' | awk -v n="$name" '$1 != n && $2 != "" {sub(/\/.*/, "", $2); print $2; exit}')
fi
VIBEM_IT_GITEA_CALLBACK_HOST="$callback" \
VIBEM_IT_GITEA_URL="$url" VIBEM_IT_GITEA_TOKEN="$token" VIBEM_IT_GITEA_OWNER=vibem-it \
  VIBEM_IT_GITEA_USER_TOKEN="$user_token" VIBEM_IT_GITEA_SCOPED_TOKEN="$scoped_token" \
  pnpm vitest run packages/master/test/gitea.it.test.ts packages/master/test/gitea.contract.test.ts "$@"
