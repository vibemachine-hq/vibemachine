#!/usr/bin/env bash
# Task 33 acceptance: builds vibemachine-run (native arch) and checks it in a throwaway, memory-capped container
# (vibem-test-run-image): non-root user, every pinned tool answers, MCP servers start, Playwright drives Chromium.
# No provider CLI, Playwright, browser or chrome-devtools-mcp is in the image (decision 45, tasks 259/288): the check
# fails when one is found. Playwright (+ its Chromium) and chrome-devtools-mcp are installed the way a node does it
# (npm + the post-install step of TOOL_CATALOG in packages/node/src/tools.ts, in a throwaway container of the image)
# into a temp node `tools/` dir, mounted read-only at /vibem/tools like in a session.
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

tools=$(mktemp -d /var/tmp/vibem-run-image-tools.XXXXXX)
chmod 755 "$tools" # the image user (uid 1000) reads it; nodes run sessions as their own uid
cleanup() {
  docker rm -f "$name" "$name-install" >/dev/null 2>&1 || true
  rm -rf "$tools"
}
trap cleanup EXIT
docker rm -f "$name" "$name-install" >/dev/null 2>&1 || true

# Node tools as on first use (task 288). Versions: the image's Chromium deps version and the pinned MCP of before.
pw_version=$(docker image inspect "$image" --format '{{index .Config.Labels "io.vibemachine.versions"}}' |
  tr ' ' '\n' | sed -n 's/^chromium-deps=playwright-//p')
cdt_version=1.14.0
mkdir -p "$tools/playwright/$pw_version" "$tools/chrome-devtools-mcp/$cdt_version"
# Same as TOOL_CATALOG.playwright.postInstall (packages/node/src/tools.ts).
post='set -eu
export PLAYWRIGHT_BROWSERS_PATH="$TOOL_DIR/browsers"
"$TOOL_DIR/bin/playwright" install chromium
chrome=$(find "$TOOL_DIR/browsers" -path "*chrome-linux*/chrome" -type f | head -n1)
test -x "$chrome" || { echo "no chrome executable under $TOOL_DIR/browsers" >&2; exit 1; }
ln -sfn "../${chrome#"$TOOL_DIR"/}" "$TOOL_DIR/bin/chromium"
"$TOOL_DIR/bin/chromium" --version'
install_tool() { # <name> <pkg@version> <dir> [post-install]
  docker run --rm --name "$name-install" --memory 1g --memory-swap 1g --pids-limit 512 --user "$(id -u):$(id -g)" \
    -e HOME=/tmp -e npm_config_update_notifier=false -e TOOL_DIR="$3" -e TOOL_PKG="$2" -v "$3:$3" -w /tmp \
    "$image" sh -euc "npm install -g --prefix \"\$TOOL_DIR\" --no-audit --no-fund \"\$TOOL_PKG\" >/dev/null
${4:-true}" | tail -n 3
}
install_tool playwright "playwright@$pw_version" "$tools/playwright/$pw_version" "$post"
install_tool chrome-devtools-mcp "chrome-devtools-mcp@$cdt_version" "$tools/chrome-devtools-mcp/$cdt_version"
printf '%-22s %s MiB\n' "node tools" "$(du -sm "$tools" | cut -f1)"
session_path="/vibem/tools/playwright/$pw_version/bin:/vibem/tools/chrome-devtools-mcp/$cdt_version/bin"

# The checks run as one script inside the container; --network none proves that runs never download the
# preinstalled tools. First without node tools (nothing browser-related may be there), then with them on PATH.
docker run --rm --name "$name" --memory 512m --network none "$image" bash -euo pipefail -c '
for bin in claude codex playwright chrome-devtools-mcp; do
  ! command -v "$bin" >/dev/null || { echo "FAIL: $bin must not be in the image (decision 45): $(command -v "$bin")" >&2; exit 1; }
done
! find / -xdev -path "*chrome-linux*/chrome" -type f 2>/dev/null | grep -q . || { echo "FAIL: a Chromium is in the image" >&2; exit 1; }
out=$(chromium --version 2>&1) && { echo "FAIL: chromium wrapper ran without the playwright tool: $out" >&2; exit 1; }
printf "%-22s %s\n" "image tools" "no provider CLI, Playwright, browser or chrome-devtools-mcp"
printf "%-22s %s\n" "chromium wrapper" "${out:0:60}…"'
docker run --rm --name "$name" --memory 2g --memory-swap 2g --pids-limit 512 --network none --shm-size 256m \
  -v "$tools:/vibem/tools:ro" -e "PATH=$session_path:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  -e "PLAYWRIGHT_BROWSERS_PATH=/vibem/tools/playwright/$pw_version/browsers" -e "PW_DIR=/vibem/tools/playwright/$pw_version" \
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
check vibem vibem --version
check playwright playwright --version
check gitea-mcp gitea-mcp --version
check chromium /usr/local/bin/chromium --version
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
const require = createRequire(process.env.PW_DIR + "/lib/node_modules/");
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
