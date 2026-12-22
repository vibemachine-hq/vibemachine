#!/bin/bash
# vt.sh [-t <name>] <file>...: runs the files in one vitest process with a fresh worker process per file. The workers
# are slots shared by every caller (6 in all, VT_WORKERS = at most 4 of them per call), taken only while the container
# has memory to spare (four large vitest runs together hit its 7 GiB limit). One process for all files is what makes it
# fast: 60 files take 78 s instead of 137 s with a vitest start per file. A test fails after 120 s, the call after 280 s.
# Prints a short result per file; the full log of each is /tmp/hunt/logs/<file>.log (vt-log.mjs writes it).
cd "$(git -C "$(dirname "$0")" rev-parse --show-toplevel)" || exit 2
D=docs/research/bug-hunt-2026-12-22-core
mkdir -p /tmp/hunt/logs
args=(); own=(); other=()
while [ $# -gt 0 ]; do case "$1" in
  -t) args+=(-t "$2"); shift 2;;
  "$D"/*) own+=("$1"); shift;;
  *) other+=("$1"); shift;;
esac; done
room() { [ "$(awk '/^anon /{print int($2/1048576)}' /sys/fs/cgroup/memory.stat 2>/dev/null || echo 0)" -lt 4200 ]; }
# batch <config or ""> <file>...: takes 1 to VT_WORKERS free slots (at least one; no more than files) and runs them.
batch() {
  local cfg=() want=${VT_WORKERS:-4} fds=() fd i json rc
  [ -n "$1" ] && cfg=(-c "$1"); shift
  [ $# -lt "$want" ] && want=$#
  while [ ${#fds[@]} -eq 0 ]; do
    if room; then for i in 1 2 3 4 5 6; do
      [ ${#fds[@]} -ge "$want" ] && break
      exec {fd}>"/tmp/hunt/slot.$i"
      if flock -n "$fd"; then fds+=("$fd"); else exec {fd}>&-; fi
    done; fi
    [ ${#fds[@]} -eq 0 ] && sleep 0.3
  done
  json=$(mktemp /tmp/hunt/vt.XXXXXX.json)
  timeout 280 node_modules/.bin/vitest run "${cfg[@]}" "${args[@]}" --maxWorkers=${#fds[@]} --reporter=default \
    --reporter=json --outputFile.json="$json" "$@" >"$json.out" 2>&1
  rc=$?
  for fd in "${fds[@]}"; do exec {fd}>&-; done
  node "$D/tools/vt-log.mjs" "$json" "$json.out" "$rc" "$@"
  rm -f "$json" "$json.out"
  return $rc
}
st=0; pids=()
[ ${#own[@]} -gt 0 ] && { batch "$D/vitest.config.ts" "${own[@]}" & pids+=($!); }
# Product tests and the repros of older hunts, by their own config.
declare -A groups=()
for f in "${other[@]}"; do
  case "$f" in docs/research/*/repro/*) c="$(dirname "$(dirname "$f")")/vitest.config.ts";; *) c="";; esac
  groups["${c:-none}"]+="$f "
done
for c in "${!groups[@]}"; do batch "${c#none}" ${groups[$c]} & pids+=($!); done
for p in "${pids[@]}"; do wait "$p" || st=1; done
exit $st
