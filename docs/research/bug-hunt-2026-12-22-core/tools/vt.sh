#!/bin/bash
# vt.sh [-t <name>] <file>...: each file is its own vitest process (1 worker), all at the same time, but at most 4
# across every caller (slots) and only while the container has memory to spare (four large parts together hit the 7 GiB
# limit of this run), 120 s each. Prints a short result per file; the full log is kept in /tmp/hunt/logs/.
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)" || exit 2
mkdir -p /tmp/hunt/logs
args=(); files=()
while [ $# -gt 0 ]; do case "$1" in -t) args+=(-t "$2"); shift 2;; *) files+=("$1"); shift;; esac; done
room() { [ "$(awk '/^anon /{print int($2/1048576)}' /sys/fs/cgroup/memory.stat 2>/dev/null || echo 0)" -lt 4200 ]; }
one() {
  local f="$1" cfg=() i rc log
  log="/tmp/hunt/logs/$(basename "$f" .test.ts).log"
  case "$f" in docs/research/*/repro/* | docs/research/*/private/*) cfg=(-c "$(dirname "$(dirname "$f")")/vitest.config.ts");; esac
  while :; do
    if room; then for i in 1 2 3 4; do
      exec 9>"/tmp/hunt/slot.$i"
      if flock -n 9; then
        VIBEM_TEST_WORKERS=1 timeout 120 node_modules/.bin/vitest run "${cfg[@]}" "${args[@]}" "$f" >"$log" 2>&1
        rc=$?; flock -u 9; break 2
      fi
    done; fi
    sleep 0.3
  done
  { echo "=== $f  exit=$rc  log=$log"; sed 's/\x1b\[[0-9;]*m//g' "$log" | tail -"${VT_LINES:-45}"; } >"$log.out"
  return $rc
}
pids=(); for f in "${files[@]}"; do one "$f" & pids+=($!); done
st=0; for p in "${pids[@]}"; do wait "$p" || st=1; done
for f in "${files[@]}"; do cat "/tmp/hunt/logs/$(basename "$f" .test.ts).log.out"; done
exit $st
