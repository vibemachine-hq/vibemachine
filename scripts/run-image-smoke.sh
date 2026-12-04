#!/usr/bin/env bash
# Task 33 acceptance: builds vibemachine-run (native arch) and checks it in a throwaway, memory-capped container
# (vibem-test-run-image): non-root user, every pinned tool answers, Playwright drives Chromium.
# No provider CLI, Playwright, browser or MCP server is in the image (decision 45, tasks 259/288/257/291): the
# check fails when one is found. Playwright (+ its Chromium) is installed the way a node does it (npm + the
# post-install step of TOOL_CATALOG in packages/node/src/tools.ts, in a throwaway container of the image) into a temp
# node `tools/` dir, mounted read-only at /vibem/tools like in a session. The MCP servers a node installs are covered
# by packages/node/test/mcp-check.it.test.ts (real install, then a check with --network none).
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

# Playwright as on first use (task 288), at the version of the image's Chromium deps.
pw_version=$(docker image inspect "$image" --format '{{index .Config.Labels "io.vibemachine.versions"}}' |
  tr ' ' '\n' | sed -n 's/^chromium-deps=playwright-//p')
mkdir -p "$tools/playwright/$pw_version"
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
printf '%-22s %s MiB\n' "node tools" "$(du -sm "$tools" | cut -f1)"
session_path="/vibem/tools/playwright/$pw_version/bin"

# The checks run as one script inside the container; --network none proves that runs never download the
# preinstalled tools. First without node tools (nothing browser-related may be there), then with them on PATH.
docker run --rm --name "$name" --memory 512m --network none "$image" bash -euo pipefail -c '
for bin in claude codex playwright chrome-devtools-mcp playwright-mcp context7-mcp mcp-server-fetch gitea-mcp; do
  ! command -v "$bin" >/dev/null || { echo "FAIL: $bin must not be in the image (decision 45): $(command -v "$bin")" >&2; exit 1; }
done
! find / -xdev -path "*chrome-linux*/chrome" -type f 2>/dev/null | grep -q . || { echo "FAIL: a Chromium is in the image" >&2; exit 1; }
out=$(chromium --version 2>&1) && { echo "FAIL: chromium wrapper ran without the playwright tool: $out" >&2; exit 1; }
printf "%-22s %s\n" "image tools" "no provider CLI, Playwright, browser or MCP server"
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
check chromium /usr/local/bin/chromium --version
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
# A session uid without a passwd entry (nodes run sessions as their own uid): the entrypoint preloads nss_wrapper, and
# the wrapper must keep it away from Chromium — the full build hung at launch with it (VM-478). Its crashpad handler
# is the part that hung, so this uses the real `chromium` (not Playwright's headless shell) like the browser MCPs.
docker run --rm --name "$name" --memory 2g --memory-swap 2g --pids-limit 512 --network none --shm-size 256m \
  --user 4242:4242 -v "$tools:/vibem/tools:ro" \
  -e "PATH=$session_path:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  "$image" bash -euo pipefail -c '
fail() { echo "FAIL: $*" >&2; exit 1; }
[ -n "${NSS_WRAPPER_PASSWD:-}" ] || fail "no nss_wrapper for uid $(id -u): the check would not cover VM-478"
getent passwd "$(id -u)" >/dev/null || fail "no passwd entry for uid $(id -u)"
cd "$(mktemp -d)"
out=$(timeout 60 chromium --headless --no-sandbox --dump-dom "data:text/html,<p>ok</p>" 2>/dev/null) ||
  fail "chromium as uid $(id -u) (nss_wrapper): exit $? (124 = hung)"
case $out in *"<p>ok</p>"*) ;; *) fail "chromium as uid $(id -u): unexpected output ${out:0:80}" ;; esac
! ls core core.* >/dev/null 2>&1 || fail "core dump in the working directory"
printf "%-22s %s\n" "chromium, other uid" "renders with nss_wrapper in the session"'
size=$(docker image inspect "$image" --format '{{.Size}}')
arch=$(docker image inspect "$image" --format '{{.Architecture}}')
echo "image: ${image} arch=${arch} size=$((size / 1024 / 1024)) MiB"
