#!/usr/bin/env bash
# Task 33 acceptance: builds vibemachine-run (native arch) and checks it in a throwaway, memory-capped container
# (vibem-test-run-image): non-root user, every pinned tool answers, MCP servers start, Playwright drives Chromium.
# No provider CLI is in the image (decision 45, task 259): the check fails when `claude` or `codex` is found.
#   scripts/run-image-smoke.sh            build + check
#   scripts/run-image-smoke.sh --no-build check an existing vibemachine-run:dev
set -euo pipefail
cd "$(dirname "$0")/.."
image=vibemachine-run:dev
name=vibem-test-run-image

if [[ "${1:-}" != "--no-build" ]]; then
  avail=$(df --output=avail -BG / | tail -n1 | tr -dc '0-9')
  if ((avail < 10)); then
    echo "only ${avail} GB free on /; need ≥ 10 GB to build ${image}" >&2
    exit 2
  fi
  docker build -f images/vibemachine-run/Dockerfile -t "$image" -t vibemachine-run:latest .
fi

cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
cleanup

# The checks run as one script inside the container; --network none proves that runs never download the
# preinstalled tools.
docker run --rm --name "$name" --memory 2g --memory-swap 2g --pids-limit 512 --network none --shm-size 256m \
  "$image" bash -euo pipefail -c '
fail() { echo "FAIL: $*" >&2; exit 1; }
check() { local label=$1; shift; local out; out=$("$@" 2>&1 | head -n1) || fail "$label: $out"; printf "%-22s %s\n" "$label" "$out"; }
[ "$(id -u)" != 0 ] || fail "runs as root"
printf "%-22s %s\n" user "$(id -un) ($(id -u)) home=$HOME"
printf "%-22s %s\n" arch "$(uname -m)"
check node node --version
check git git --version
check python3 python3 --version
check uv uv --version
for bin in claude codex; do
  ! command -v "$bin" >/dev/null || fail "$bin must not be in the image (decision 45): $(command -v "$bin")"
done
printf "%-22s %s\n" "provider CLIs" "none (installed per node on first use)"
check vibem vibem --version
check playwright playwright --version
check gitea-mcp gitea-mcp --version
check chromium chromium --version
for bin in playwright-mcp chrome-devtools-mcp context7-mcp mcp-server-fetch gitea-mcp; do
  command -v "$bin" >/dev/null || fail "$bin missing"
done
# Each stdio MCP server answers an MCP initialize + tools/list (no keys, no network).
mcp() {
  local label=$1; shift
  local req='"'"'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}'"'"'
  local out
  out=$( (printf "%s\n" "$req"; sleep 8) | timeout 30 "$@" 2>/dev/null | grep -m1 "\"id\":2" ) || true
  local n
  n=$(printf "%s" "$out" | node -e "let s=\"\";process.stdin.on(\"data\",d=>s+=d).on(\"end\",()=>{try{console.log(JSON.parse(s).result.tools.length)}catch{console.log(0)}})")
  [ "$n" -gt 0 ] || fail "$label: no tools/list answer"
  printf "%-22s %s tools\n" "mcp $label" "$n"
}
mcp playwright playwright-mcp --headless --isolated --executable-path /usr/local/bin/chromium
mcp chrome-devtools chrome-devtools-mcp --headless --isolated --executablePath /usr/local/bin/chromium
mcp context7 context7-mcp
mcp fetch mcp-server-fetch
mcp gitea gitea-mcp -t stdio --host http://127.0.0.1:9 --token smoke
# Playwright drives Chromium on a local page.
cd "$(mktemp -d)"
cat > pw.mjs <<EOF
import { createRequire } from "node:module";
const require = createRequire("/usr/local/lib/node_modules/");
const { chromium } = require("playwright");
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent("<title>vibem smoke</title><p id=x>ok</p>");
console.log(await page.title(), await page.textContent("#x"));
await browser.close();
EOF
check "playwright chromium" node pw.mjs
echo "all checks passed"
'
size=$(docker image inspect "$image" --format '{{.Size}}')
arch=$(docker image inspect "$image" --format '{{.Architecture}}')
echo "image: ${image} arch=${arch} size=$((size / 1024 / 1024)) MiB"
