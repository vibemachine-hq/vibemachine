#!/usr/bin/env bash
# Task 33 acceptance: builds vibemachine-run (native arch) and checks it in a throwaway, memory-capped container
# (vibem-test-run-image): non-root user, every pinned tool answers, Playwright drives Chromium.
# No provider CLI, Playwright, browser or MCP server is in the image (decision 45, tasks 259/288/257/291): the
# check fails when one is found. Playwright (+ its Chromium) is installed the way a node does it (npm + the
# post-install step of TOOL_CATALOG in packages/node/src/tools.ts, in a throwaway container of the image) into a
# throwaway volume `vibem-test-run-image-tools-<pid>` (a named volume, not a host dir: works inside runs too, VM-61),
# mounted read-only at /vibem/tools like the node `tools/` dir in a session. The MCP servers a node installs are covered
# by packages/node/test/mcp-check.it.test.ts (real install, then a check with --network none).
#   scripts/run-image-smoke.sh            build + check
#   scripts/run-image-smoke.sh --no-build check an existing vibemachine-run:dev
#   VIBEM_SMOKE_IMAGE=<ref> … --no-build  check another image (scripts/image-smoke.sh, the GHCR workflow, VM-61)
set -euo pipefail
cd "$(dirname "$0")/.."
image="${VIBEM_SMOKE_IMAGE:-vibemachine-run:dev}"
[[ -z ${VIBEM_SMOKE_IMAGE:-} || ${1:-} == --no-build ]] || { echo "VIBEM_SMOKE_IMAGE needs --no-build" >&2; exit 64; }
name=vibem-test-run-image

if [[ "${1:-}" != "--no-build" ]]; then
  avail=$(df --output=avail -BG / | tail -n1 | tr -dc '0-9')
  if ((avail < 10)); then
    echo "only ${avail} GB free on /; need ≥ 10 GB to build ${image}" >&2
    exit 2
  fi
  docker build -f images/vibemachine-run/Dockerfile -t "$image" -t vibemachine-run:latest .
fi

tools="vibem-test-run-image-tools-$$"
cleanup() {
  docker rm -f "$name" "$name-install" >/dev/null 2>&1 || true
  docker volume rm -f "$tools" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker rm -f "$name" "$name-install" >/dev/null 2>&1 || true

# Playwright as on first use (task 288), at the version of the image's Chromium deps.
pw_version=$(docker image inspect "$image" --format '{{index .Config.Labels "io.vibemachine.versions"}}' |
  tr ' ' '\n' | sed -n 's/^chromium-deps=playwright-//p')
tool_dir="/vibem/tools/playwright/$pw_version"
docker volume create "$tools" >/dev/null
# Owned by the installing uid, readable for all (nodes run sessions as their own uid).
docker run --rm --name "$name-install" --memory 64m --user 0 -v "$tools:/vibem/tools" "$image" \
  sh -euc "mkdir -p '$tool_dir' && chown -R '$(id -u):$(id -g)' /vibem/tools && chmod 755 /vibem/tools"
# Same as TOOL_CATALOG.playwright.postInstall (packages/node/src/tools.ts).
post='set -eu
export PLAYWRIGHT_BROWSERS_PATH="$TOOL_DIR/browsers"
"$TOOL_DIR/bin/playwright" install chromium
chrome=$(find "$TOOL_DIR/browsers" -path "*chrome-linux*/chrome" -type f | head -n1)
test -x "$chrome" || { echo "no chrome executable under $TOOL_DIR/browsers" >&2; exit 1; }
ln -sfn "../${chrome#"$TOOL_DIR"/}" "$TOOL_DIR/bin/chromium"
"$TOOL_DIR/bin/chromium" --version'
install_tool() { # <name> <pkg@version> <dir under /vibem/tools> [post-install]
  docker run --rm --name "$name-install" --memory 1g --memory-swap 1g --pids-limit 512 --user "$(id -u):$(id -g)" \
    -e HOME=/tmp -e npm_config_update_notifier=false -e TOOL_DIR="$3" -e TOOL_PKG="$2" -v "$tools:/vibem/tools" -w /tmp \
    "$image" sh -euc "npm install -g --prefix \"\$TOOL_DIR\" --no-audit --no-fund \"\$TOOL_PKG\" >/dev/null
${4:-true}" | tail -n 3
}
install_tool playwright "playwright@$pw_version" "$tool_dir" "$post"
printf '%-22s %s MiB\n' "node tools" \
  "$(docker run --rm --memory 64m -v "$tools:/vibem/tools:ro" "$image" du -sm /vibem/tools | cut -f1)"
session_path="$tool_dir/bin"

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
# The entrypoint runs these as the run user (VM-1148: an unreadable /usr/local/lib/vibem failed every run).
check "clone step" sh -c "node --check /usr/local/lib/vibem/vibem-clone.mjs && echo readable"
check "e2e guard" sh -c "node --check /usr/local/lib/vibem/e2e-guard.cjs && echo readable"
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
# A session uid without a passwd entry (nodes run sessions as their own uid): the entrypoint appends it to the
# writable /etc/passwd instead of preloading nss_wrapper (VM-752) — every full Chromium build hung at launch under that
# preload (its crashpad handler, VM-478). So the full chrome launched directly (Playwright's executablePath, not the
# `chromium` wrapper, not the headless shell) must render, and whoami/ssh/os.userInfo() must still resolve the uid.
docker run --rm --name "$name" --memory 2g --memory-swap 2g --pids-limit 512 --network none --shm-size 256m \
  --user 4242:4242 -v "$tools:/vibem/tools:ro" \
  -e "PATH=$session_path:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
  -e "PW_DIR=/vibem/tools/playwright/$pw_version" \
  "$image" bash -euo pipefail -c "$(cat scripts/run-image-uid-check.sh)"
size=$(docker image inspect "$image" --format '{{.Size}}')
arch=$(docker image inspect "$image" --format '{{.Architecture}}')
echo "image: ${image} arch=${arch} size=$((size / 1024 / 1024)) MiB"
