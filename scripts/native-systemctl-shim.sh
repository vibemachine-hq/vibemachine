#!/bin/sh
# Test-only `systemctl` for scripts/native-install-it.sh (task VM-583): the run's Docker proxy cannot boot systemd in a
# container, so install.sh and `vibem self-update` drive the units through this stand-in instead. It understands what
# they call — daemon-reload, enable, disable [--now], restart, stop, start, is-active — and runs a unit's ExecStart with
# its EnvironmentFile as its User in the background (pid in /tmp/<unit>.pid, output appended to /tmp/<master|node>.log,
# the files native-install-it.sh's own start_unit/stop_unit use). Never installed outside test containers.
set -u
unitdir=/etc/systemd/system
cmd=""
units=""
now=0
for a in "$@"; do
  case "$a" in
    --now) now=1 ;;
    -*) ;;
    *) if [ -z "$cmd" ]; then cmd="$a"; else units="$units ${a%.service}"; fi ;;
  esac
done
log() { echo "/tmp/${1#vibemachine-}.log"; }
running() { [ -f "/tmp/$1.pid" ] && kill -0 "$(cat "/tmp/$1.pid")" 2>/dev/null; }
stop() {
  running "$1" || { rm -f "/tmp/$1.pid"; return 0; }
  p="$(cat "/tmp/$1.pid")"
  kill "$p" 2>/dev/null
  i=0
  while kill -0 "$p" 2>/dev/null && [ "$i" -lt 100 ]; do sleep 0.2; i=$((i + 1)); done
  kill -9 "$p" 2>/dev/null
  rm -f "/tmp/$1.pid"
}
start() {
  f="$unitdir/$1.service"
  [ -f "$f" ] || { echo "systemctl (shim): no unit $1" >&2; return 5; }
  user="$(sed -n 's/^User=//p' "$f")"
  envf="$(sed -n 's/^EnvironmentFile=//p' "$f")"
  execs="$(sed -n 's/^ExecStart=//p' "$f")"
  # The pid and log files are opened by the unit's user: /tmp is sticky, so root may not reopen a user's file there.
  rm -f "/tmp/$1.pid"
  script="echo \$\$ > /tmp/$1.pid; set -a; . '$envf'; set +a; exec $execs >>'$(log "$1")' 2>&1"
  if [ "${user:-root}" = root ]; then
    setsid sh -c "$script" </dev/null >/dev/null 2>&1 &
  else
    setsid runuser -u "$user" -- sh -c "$script" </dev/null >/dev/null 2>&1 &
  fi
  # Until the unit's process wrote its pid.
  i=0
  while ! running "$1" && [ "$i" -lt 50 ]; do sleep 0.1; i=$((i + 1)); done
}
rc=0
case "$cmd" in
  daemon-reload | enable) ;;
  disable) if [ "$now" = 1 ]; then for u in $units; do stop "$u"; done; fi ;;
  stop) for u in $units; do stop "$u"; done ;;
  start) for u in $units; do running "$u" || start "$u" || rc=$?; done ;;
  restart) for u in $units; do stop "$u"; start "$u" || rc=$?; done ;;
  is-active) for u in $units; do running "$u" || rc=3; done ;;
  *) echo "systemctl (shim): $cmd not supported" >&2; rc=1 ;;
esac
exit "$rc"
