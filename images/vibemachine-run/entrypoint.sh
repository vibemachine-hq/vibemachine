#!/bin/sh
# Entrypoint of run containers (task 207). The node starts runs as its own uid:gid so the run can write its session
# repos; that uid usually has no entry in /etc/passwd here. Give it one (ssh, whoami, getpwuid() and Node's
# os.userInfo() need it) and a writable HOME, then exec the command.
# The entry is appended to /etc/passwd and /etc/group, which the image leaves writable (task VM-752): runs have
# no-new-privileges and no capabilities, so a forged entry gains nothing. nss_wrapper (an LD_PRELOAD) is only the
# fallback for an image or container where they are not writable: with it preloaded, every full Chromium build hangs at
# launch (its crashpad handler deadlocks on a futex; nss_wrapper 1.1.16 does too).
uid=$(id -u)
gid=$(id -g)
entry=$(getent passwd "$uid" 2>/dev/null)
# Also for the run user added by an earlier start (a terminal shell execs through here again with a fresh env).
if [ -z "$entry" ] || [ "${entry%%:*}" = vibem-run ]; then
  if [ -z "$HOME" ] || [ "$HOME" = / ] || ! [ -w "$HOME" ]; then
    HOME=/home/vibem
    [ -w "$HOME" ] || HOME=/tmp/vibem-home
  fi
  mkdir -p "$HOME" 2>/dev/null
  if [ -n "$entry" ]; then
    :
  elif [ -w /etc/passwd ] && [ -w /etc/group ]; then
    echo "vibem-run:x:${uid}:${gid}:VibeMachine run:${HOME}:/bin/bash" >>/etc/passwd
    getent group "$gid" >/dev/null 2>&1 || echo "vibem-run:x:${gid}:" >>/etc/group
  else
    nss=$(mktemp -d /tmp/vibem-nss.XXXXXX)
    { cat /etc/passwd; echo "vibem-run:x:${uid}:${gid}:VibeMachine run:${HOME}:/bin/bash"; } >"$nss/passwd"
    { cat /etc/group; getent group "$gid" >/dev/null 2>&1 || echo "vibem-run:x:${gid}:"; } >"$nss/group"
    lib=$(find /usr/lib -name libnss_wrapper.so -print -quit 2>/dev/null)
    if [ -n "$lib" ]; then
      export LD_PRELOAD="${LD_PRELOAD:+$LD_PRELOAD:}$lib" NSS_WRAPPER_PASSWD="$nss/passwd" NSS_WRAPPER_GROUP="$nss/group"
    fi
  fi
  export HOME USER=vibem-run LOGNAME=vibem-run
fi
# Session secrets (task 252): the node sends them as the first stdin line (base64 of `export NAME='value'` lines) instead
# of Docker Env, which Docker keeps in the container config on disk. They end up only in this process env; the rest of
# stdin stays for the command (dash's `read` takes one line from a pipe and leaves the rest).
if [ "${VIBEM_SECRETS_STDIN:-}" = 1 ]; then
  unset VIBEM_SECRETS_STDIN
  IFS= read -r vibem_secrets || true
  if [ -n "$vibem_secrets" ]; then
    vibem_script=$(printf '%s' "$vibem_secrets" | base64 -d) || { echo "vibem: unreadable session secrets" >&2; exit 125; }
    eval "$vibem_script"
  fi
  unset vibem_secrets vibem_script
fi
# Dev runs verify without e2e (task VM-1031): with VIBEM_E2E_GUARD=1 (the master's session env of a dev run, unless the
# owner set prompt_builder.dev.verification full) every Node process preloads the guard, which ends `playwright test` and
# `cypress run|open` with a message. An image without the guard file runs as before.
guard=${VIBEM_E2E_GUARD_FILE:-/usr/local/lib/vibem/e2e-guard.cjs}
if [ "${VIBEM_E2E_GUARD:-}" = 1 ] && [ -r "$guard" ]; then
  export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--require $guard"
fi
unset guard
# OOM report (task 368): Docker does not always publish the cgroup's oom event when the container exits right after the
# kill (a build/test child killed, the command exits 137), so the node would report a plain exit 137. While the
# container still lives, the cgroup's own `oom_kill` counter is exact: the command runs as a foreground child (same
# stdin, default signal dispositions; tini -g delivers the node's SIGINT to the whole process group, this shell only
# notes it) and a kill during the run is reported on stderr with the marker the node looks for. Without a readable
# cgroup v2 `memory.events` the command is exec'd as before.
events=/sys/fs/cgroup/memory.events
# Terminal shells (task 494) exec through here for the passwd entry and HOME only: no OOM wrapper (its signal traps
# would keep the shell alive when the node hangs the terminal up).
if [ "${VIBEM_ENTRYPOINT_EXEC:-}" = 1 ]; then
  unset VIBEM_ENTRYPOINT_EXEC
  exec "$@"
fi
# Clone step (task VM-951, VM-805): the run clones its repos itself before the command, from the plan the node wrote
# into the read-only meta dir; credentials come from the session git config and the secrets above, never from disk. A
# resumed session keeps the repos it has. A failed clone ends the container with the script's exit code and markers.
if [ -n "${VIBEM_CLONE_PLAN:-}" ]; then
  node /usr/local/lib/vibem/vibem-clone.mjs "$VIBEM_CLONE_PLAN" || exit $?
  unset VIBEM_CLONE_PLAN
fi
oom_kills() {
  while read -r k v; do [ "$k" = oom_kill ] && { echo "$v"; return; }; done <"$events"
  echo 0
}
# Pids report (task VM-758): the cgroup pids controller counts threads too; at its limit a new process or thread fails
# (Node aborts with exit 134). After the command: the high-water mark, the limit and how often it refused one, as one
# marker line the node parses (peak `-` where the kernel has no pids.peak, limit `max` = none).
pids_report() {
  [ -r /sys/fs/cgroup/pids.events ] || return 0
  refused=0
  while read -r k v; do [ "$k" = max ] && refused=$v; done </sys/fs/cgroup/pids.events
  peak=-
  [ -r /sys/fs/cgroup/pids.peak ] && peak=$(cat /sys/fs/cgroup/pids.peak)
  limit=$(cat /sys/fs/cgroup/pids.max 2>/dev/null || echo max)
  echo "vibem: pids: peak=$peak limit=$limit refused=$refused" >&2
}
if [ -r "$events" ]; then
  oom_before=$(oom_kills)
  trap : INT TERM HUP
  "$@"
  status=$?
  oom_after=$(oom_kills)
  if [ "$oom_after" -gt "$oom_before" ]; then
    echo "vibem: oom-kill: $((oom_after - oom_before)) process(es) killed by the OOM killer (container memory limit)" >&2
  fi
  pids_report
  exit "$status"
fi
exec "$@"
