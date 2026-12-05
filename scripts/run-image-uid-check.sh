#!/usr/bin/env bash
# Runs inside a vibemachine-run container started as a uid without a passwd entry (task VM-752; called by
# scripts/run-image-smoke.sh). The entrypoint appends that uid to the writable /etc/passwd instead of preloading
# nss_wrapper, under which every full Chromium build hung at launch (its crashpad handler deadlocked, VM-478). Checks:
# no nss_wrapper preload, whoami / ssh / os.userInfo() resolve the uid, and the full chrome (the target of the
# session's `chromium` link — not the wrapper, not the headless shell) renders when launched directly and through
# Playwright's chromium.launch({executablePath}). Needs PW_DIR (the playwright tool dir) and chromium on PATH.
set -euo pipefail
fail() {
  echo "FAIL: $*" >&2
  exit 1
}
for f in /etc/passwd /etc/group; do
  [ "$(stat -c %a "$f")" = 666 ] || fail "$f is mode $(stat -c %a "$f"), not 666 (the entrypoint falls back to nss_wrapper)"
done
case "${LD_PRELOAD:-}" in *libnss_wrapper*) fail "nss_wrapper is preloaded for uid $(id -u)" ;; esac
[ "$(whoami)" = vibem-run ] || fail "whoami: $(whoami 2>&1)"
getent passwd "$(id -u)" >/dev/null || fail "no passwd entry for uid $(id -u)"
ssh -G example.com 2>/dev/null | grep -qx "user vibem-run" || fail "ssh does not resolve uid $(id -u)"
[ "$(node -p 'require("os").userInfo().username')" = vibem-run ] || fail "os.userInfo() does not resolve uid $(id -u)"
chrome=$(readlink -f "$(command -v chromium)")
case $chrome in /usr/local/bin/*) fail "no session chromium on PATH (only the wrapper)" ;; esac
cd "$(mktemp -d)"
out=$(timeout 60 "$chrome" --headless --no-sandbox --dump-dom "data:text/html,<p>ok</p>" 2>/dev/null) ||
  fail "full chrome as uid $(id -u): exit $? (124 = hung)"
case $out in *"<p>ok</p>"*) ;; *) fail "full chrome as uid $(id -u): unexpected output ${out:0:80}" ;; esac
cat >pw.mjs <<'EOF'
import { createRequire } from 'node:module';
const require = createRequire(process.env.PW_DIR + '/lib/node_modules/');
const { chromium } = require('playwright');
const browser = await chromium.launch({ executablePath: process.argv[2], timeout: 60000 });
const page = await browser.newPage();
await page.setContent('<p id=x>ok</p>');
console.log(await page.textContent('#x'));
await browser.close();
EOF
[ "$(timeout 90 node pw.mjs "$chrome")" = ok ] || fail "Playwright chromium.launch of the full chrome as uid $(id -u)"
! ls core core.* >/dev/null 2>&1 || fail "core dump in the working directory"
printf "%-22s %s\n" "chrome, other uid" "full build renders directly and via Playwright; whoami, ssh, os.userInfo resolve"
