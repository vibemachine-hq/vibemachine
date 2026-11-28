#!/usr/bin/env bash
# Host runtime integration test (task 466): runs packages/node/test/host.it.test.ts against the node's real systemd.
# Needs root or passwordless `sudo -n` (systemd-run of system services). Units are vibem-run-it-*; leftovers are stopped
# and reset afterwards, and the empty /vibem mount root the units create is removed again when nothing uses it.
set -euo pipefail
cd "$(dirname "$0")/.."
if [ "$(id -u)" -ne 0 ] && ! sudo -n true 2>/dev/null; then
  echo "host-it needs root or passwordless sudo" >&2
  exit 2
fi
command -v systemd-run >/dev/null || { echo "systemd-run is missing" >&2; exit 2; }
run_root() { if [ "$(id -u)" -eq 0 ]; then "$@"; else sudo -n "$@"; fi; }
had_vibem=0
[ -e /vibem ] && had_vibem=1
cleanup() {
  for u in $(systemctl list-units --all --plain --no-legend 'vibem-run-it-*' | awk '{print $1}'); do
    run_root systemctl stop "$u" >/dev/null 2>&1 || true
    run_root systemctl reset-failed "$u" >/dev/null 2>&1 || true
  done
  if [ "$had_vibem" -eq 0 ] && [ -d /vibem ]; then run_root rmdir /vibem 2>/dev/null || true; fi
}
trap cleanup EXIT
VIBEM_IT_HOST=1 pnpm vitest run packages/node/test/host.it.test.ts
