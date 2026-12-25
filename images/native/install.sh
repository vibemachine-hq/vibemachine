#!/bin/sh
# VibeMachine native install (SPEC §3.4, task VM-582): installs the release bundle this script ships in, without
# Docker. Run it as root from the unpacked bundle:
#
#   tar -xzf vibemachine-<version>-linux-<arch>.tar.gz && sudo ./vibemachine-<version>-linux-<arch>/install.sh
#
#   install.sh [--role master+node|master|node] [--port 3100] [--user vibemachine|<user>|root] [--allow-root-runs]
#              [--master <url> --token <join token> [--ca-sha256 <fp>] [--name <node name>]]   (role node: join)
#              [--memory-max <size>] [--no-start] [--prefix /opt/vibemachine] [--data /var/lib/vibemachine]
#              [--etc /etc/vibemachine] [--bin /usr/local/bin] [--systemd-dir /etc/systemd/system]
#   install.sh --uninstall [--purge]     remove the app, units and commands; data and config stay unless --purge
#                                        (--purge also removes the --user system user install.sh created).
#                                        The paths come from the install's install.conf (VM-2371); only what the
#                                        installer made in them goes, a directory with other files stays
#
# Layout: the app in <prefix>/releases/<version> with <prefix>/current pointing at it (the previous release is kept
# for a rollback), data in <data>/master and <data>/node, settings in <etc>/vibemachine.env (master) and
# <etc>/vibemachine-node.env (node) — written once, kept on upgrades — the commands vibem, vibem-master and vibem-node
# in <bin>, and the units vibemachine-master.service / vibemachine-node.service. Running a newer bundle's install.sh
# upgrades in place (same options as the first install; the role is read from the existing settings) and restarts
# the units. The bundle carries its own Node.js 22; git, which it needs, is installed with the system's package
# manager when missing (apt-get, dnf, yum, zypper, apk, pacman; else the install stops naming the command, VM-1849).
# After the start it waits up to 3 minutes for the master to become healthy (VIBEM_INSTALL_HEALTH_TIMEOUT=<seconds>; 0 =
# do not wait: `vibem self-update` sets it and waits itself, VM-2378).
# --memory-max caps each unit (systemd MemoryMax: 1536M, 2G, 50%, infinity; default 1G for the master, 512M for a
# node; kept on upgrades).
#
# Service user (VM-1665): a new install runs its services as the system user vibemachine (created here, put in the
# docker group when Docker is installed); root is needed only for this script. An upgrade keeps the install's user;
# --user <user> on an upgrade moves it to that user (its data is chowned). --user root installs run no host-runtime
# sessions (VIBEM_HOST_RUNTIME=off in the settings) unless --allow-root-runs: with root services and no Docker, runs
# would be systemd units started by a root process on this machine.
#
# macOS (VM-2168, a darwin bundle): launchd instead of systemd. As root (sudo) the services are LaunchDaemons
# (/Library/LaunchDaemons/com.vibemachine.{master,node}.plist) running as the hidden system user vibemachine (created
# with dscl) or --user <existing user>; without root they are LaunchAgents of the user running this script
# (~/Library/LaunchAgents) and everything lives in ~/Library/VibeMachine-native/{app,data,etc,bin}; logs in
# <data>/logs. The node's host runtime runs on macOS directly (VM-2167: what macOS cannot isolate is listed on every
# run). --memory-max does not apply (launchd has no memory cap). git comes from the Xcode Command Line Tools
# (xcode-select --install).
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
role=""
port=3100
user=""
allow_root_runs=0
master_url=""
join_token=""
ca_sha=""
node_name=""
memory_max=""
start=1
uninstall=0
purge=0
given=" "
prefix=/opt/vibemachine
data=/var/lib/vibemachine
etc=/etc/vibemachine
bin=/usr/local/bin
unitdir=/etc/systemd/system
sudoersdir=/etc/sudoers.d
# The operating system and user id (test hooks VIBEM_INSTALL_OS, VIBEM_INSTALL_UID: the macOS paths are tested on Linux
# with stand-in commands, scripts/native-macos-check.sh).
os="${VIBEM_INSTALL_OS:-$(uname -s)}"
uid="${VIBEM_INSTALL_UID:-$(id -u)}"
mac=0
if [ "$os" = Darwin ]; then
  mac=1
  if [ "$uid" = 0 ]; then
    unitdir=/Library/LaunchDaemons
  else
    # A LaunchAgent install of this user: no root anywhere.
    [ -n "${HOME:-}" ] || { echo "install.sh: HOME is not set" >&2; exit 1; }
    prefix="$HOME/Library/VibeMachine-native/app"
    data="$HOME/Library/VibeMachine-native/data"
    etc="$HOME/Library/VibeMachine-native/etc"
    bin="$HOME/Library/VibeMachine-native/bin"
    unitdir="$HOME/Library/LaunchAgents"
  fi
fi

die() {
  echo "install.sh: $*" >&2
  exit 1
}
need() { [ $# -ge 2 ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --role) need "$@"; role="$2"; shift 2 ;;
    --port) need "$@"; port="$2"; shift 2 ;;
    --user) need "$@"; user="$2"; shift 2 ;;
    --allow-root-runs) allow_root_runs=1; shift ;;
    --master) need "$@"; master_url="$2"; shift 2 ;;
    --token) need "$@"; join_token="$2"; shift 2 ;;
    --ca-sha256) need "$@"; ca_sha="$2"; shift 2 ;;
    --name) need "$@"; node_name="$2"; shift 2 ;;
    --memory-max) need "$@"; memory_max="$2"; shift 2 ;;
    --no-start) start=0; shift ;;
    --prefix) need "$@"; prefix="$2"; given="${given}prefix "; shift 2 ;;
    --data) need "$@"; data="$2"; given="${given}data "; shift 2 ;;
    --etc) need "$@"; etc="$2"; given="${given}etc "; shift 2 ;;
    --bin) need "$@"; bin="$2"; given="${given}bin "; shift 2 ;;
    --systemd-dir | --launchd-dir) need "$@"; unitdir="$2"; given="${given}unitdir "; shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    --keep-data) shift ;;
    -h | --help)
      sed -n '/^set -eu$/q;2,$p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) die "unknown option $1 (--help lists them)" ;;
  esac
done

# --- lan_address: the same in install.sh and images/native/install.sh (VM-1396, VM-1852; scripts/install-lan-address.test.mjs) ---
# This machine's LAN address: the source address of the default route, else the first of `hostname -I` that is no
# container bridge's (docker0, br-*, veth*, …: its order is not guaranteed). Prints nothing when there is none.
lan_address() {
  _la_addr="$(ip -4 route get 192.0.2.1 2>/dev/null | sed -n 's/.* src \([^ ]*\).*/\1/p' | head -n1)"
  if [ -z "$_la_addr" ]; then
    _la_bridges="$(ip -4 -o addr show 2>/dev/null |
      awk '$2 ~ /^(docker|br-|veth|virbr|cni|flannel|podman|lxcbr|lxdbr)/ { sub(/\/.*/, "", $4); print $4 }')"
    for _la_a in $(hostname -I 2>/dev/null); do
      case "$_la_a" in *:* | 172.17.0.1) continue ;; esac
      printf '%s\n' "$_la_bridges" | grep -qxF "$_la_a" && continue
      _la_addr="$_la_a"
      break
    done
  fi
  printf '%s' "$_la_addr"
}
# --- end lan_address ---
# The Mac's LAN address (VM-2165, as install.sh's): the default route's interface (Wi-Fi or Ethernet), else en0 or en1.
mac_lan_address() {
  _ml_if="$(route -n get default 2>/dev/null | awk '/interface:/ { print $2; exit }')"
  for _ml_i in $_ml_if en0 en1; do
    _ml_a="$(ipconfig getifaddr "$_ml_i" 2>/dev/null || true)"
    [ -z "$_ml_a" ] || { printf '%s' "$_ml_a"; return; }
  done
}
systemd_up() { command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; }
units="vibemachine-master vibemachine-node"
# ── macOS helpers (VM-2168) ──────────────────────────────────────────────────
# launchd labels of the two services; their plists are <unitdir>/<label>.plist.
mac_label() { case "$1" in vibemachine-master) echo com.vibemachine.master ;; *) echo com.vibemachine.node ;; esac; }
# mac_domain <service>: the launchd domain of its job. system for LaunchDaemons; else the one that has the job (an
# install made over SSH stays in user/<uid> after a login, VM-2951), else the user's GUI session, or user/<uid> without
# one. The same rule as launchdDomain in packages/cli/src/self-update.ts.
mac_domain() {
  if [ "$uid" = 0 ]; then
    echo system
    return 0
  fi
  for _md in "gui/$uid" "user/$uid"; do
    if launchctl print "$_md/$(mac_label "$1")" >/dev/null 2>&1; then
      echo "$_md"
      return 0
    fi
  done
  if launchctl print "gui/$uid" >/dev/null 2>&1; then
    echo "gui/$uid"
  else
    echo "user/$uid"
  fi
}
# Stops a service and waits until launchd has let go of it (VM-2173): bootout returns while the job still shuts down
# (the master takes a few seconds after SIGTERM), and a bootstrap of the same label then fails with "5: Input/output
# error".
mac_stop() {
  _ms_t="$(mac_domain "$1")/$(mac_label "$1")"
  launchctl bootout "$_ms_t" >/dev/null 2>&1 || true
  _ms_i=0
  while [ "$_ms_i" -lt 30 ] && launchctl print "$_ms_t" >/dev/null 2>&1; do
    sleep 1
    _ms_i=$((_ms_i + 1))
  done
}
# Bootstraps a plist, retried a few times: launchd can refuse it for a moment after a bootout of the same label.
mac_bootstrap() {
  _mb_i=0
  while ! launchctl bootstrap "$1" "$2"; do
    _mb_i=$((_mb_i + 1))
    [ "$_mb_i" -lt 5 ] || return 1
    echo "launchctl bootstrap $1 $2 failed; retrying in 2 s"
    sleep 2
  done
}
# A hidden system user (and a group of the same name and id) for services or host runs, created with dscl: the first
# free id from 400 down (below 500, so it is no login user).
mac_create_user() {
  _mu_id=400
  while dscl . -list /Users UniqueID 2>/dev/null | awk '{ print $2 }' | grep -qx "$_mu_id" ||
    dscl . -list /Groups PrimaryGroupID 2>/dev/null | awk '{ print $2 }' | grep -qx "$_mu_id"; do
    _mu_id=$((_mu_id - 1))
    [ "$_mu_id" -gt 200 ] || die "no free user id below 400 for $1"
  done
  dscl . -create "/Groups/$1"
  dscl . -create "/Groups/$1" PrimaryGroupID "$_mu_id"
  dscl . -create "/Groups/$1" RealName "VibeMachine ($1)"
  dscl . -create "/Users/$1"
  dscl . -create "/Users/$1" UniqueID "$_mu_id"
  dscl . -create "/Users/$1" PrimaryGroupID "$_mu_id"
  dscl . -create "/Users/$1" UserShell /usr/bin/false
  dscl . -create "/Users/$1" NFSHomeDirectory "$2"
  dscl . -create "/Users/$1" RealName "VibeMachine ($1)"
  dscl . -create "/Users/$1" IsHidden 1
  dscl . -create "/Users/$1" Password '*'
}
mac_delete_user() {
  dscl . -delete "/Users/$1" >/dev/null 2>&1 || return 1
  dscl . -delete "/Groups/$1" >/dev/null 2>&1 || true
}
# Points a symlink at a target in one step where the system can (GNU mv -T), else by replacing it (macOS).
relink() {
  if [ "$mac" = 1 ]; then
    ln -sfn "$1" "$2"
  else
    ln -sfn "$1" "$2.new"
    mv -T "$2.new" "$2"
  fi
}
# Deletes the lines matching a basic regular expression from a file, keeping its owner and mode.
drop_lines() {
  _dl_tmp="$(mktemp)"
  sed -e "/$1/d" "$2" >"$_dl_tmp" && cat "$_dl_tmp" >"$2"
  rm -f "$_dl_tmp"
}

if [ "$uninstall" = 1 ]; then
  # ── Which install (VM-2371) ──
  # The paths are those of the install's install.conf (uninstalled.conf after an uninstall that kept the data); options
  # win over it. It is in the settings directory: the given or default one, else the one that the vibem command or the
  # service file names. With several installs on a machine it must be the one of --prefix or of the app this script is
  # part of.
  is_given() { case "$given" in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
  real_dir() { (cd "$1" 2>/dev/null && pwd -P) || printf '%s\n' "${1%/}"; }
  conf=""
  other_conf=""
  conf_get() { sed -n "s/^VIBEM_INSTALL_$1=//p" "$conf" | head -n1; }
  own_prefix=""
  if is_given prefix; then
    own_prefix="$prefix"
  else
    case "$here" in
      */current | */previous) own_prefix="${here%/*}" ;;
      */releases/*) own_prefix="${here%/releases/*}" ;;
    esac
    [ -z "$own_prefix" ] || [ -L "$own_prefix/current" ] || own_prefix=""
  fi
  try_conf() {
    # try_conf <settings directory>: takes its install.conf when it describes this install
    [ -z "$conf" ] && [ -n "$1" ] || return 0
    for _tc in "$1/install.conf" "$1/uninstalled.conf"; do
      [ -f "$_tc" ] || continue
      conf="$_tc"
      if is_given etc || [ -z "$own_prefix" ] || [ "$(real_dir "$(conf_get PREFIX)")" = "$(real_dir "$own_prefix")" ]; then
        return 0
      fi
      other_conf="$_tc"
      conf=""
    done
  }
  # The settings directory a command wrapper or a unit names.
  named_etc() {
    [ -f "$1" ] || return 0
    _ne="$(sed -n -e "s/^export VIBEM_INSTALL_CONF='\(.*\)'\$/\1/p" -e "s/^if \[ -r '\([^']*\)' \].*/\1/p" \
      -e 's/^EnvironmentFile=//p' "$1" 2>/dev/null | head -n1)"
    [ -z "$_ne" ] || dirname "$_ne"
  }
  try_conf "$etc"
  if ! is_given etc; then
    try_conf "$(named_etc "$bin/vibem")"
    for u in $units; do
      if [ "$mac" = 1 ]; then
        _pl="$unitdir/$(mac_label "$u").plist"
        [ -f "$_pl" ] || continue
        # The job's program is the command wrapper, <bin>/vibem-master or <bin>/vibem-node.
        try_conf "$(named_etc "$(sed -n 's#.*<string>\(/.*/vibem-[a-z]*\)</string>.*#\1#p' "$_pl" | head -n1)")"
      else
        try_conf "$(named_etc "$unitdir/$u.service")"
      fi
    done
  fi
  if [ -n "$conf" ]; then
    etc="$(dirname "$conf")"
    # conf_path <option> <key> <default>: the option, else the path in install.conf
    conf_path() {
      _cp="$(conf_get "$2")"
      if is_given "$1" || [ -z "$_cp" ]; then _cp="$3"; fi
      printf '%s\n' "$_cp"
    }
    prefix="$(conf_path prefix PREFIX "$prefix")"
    data="$(conf_path data DATA "$data")"
    bin="$(conf_path bin BIN "$bin")"
    unitdir="$(conf_path unitdir UNITDIR "$unitdir")"
  elif [ -n "$other_conf" ]; then
    die "$other_conf belongs to another install, not to the one in $own_prefix: give that one's settings directory with --etc <dir>"
  else
    [ -z "$own_prefix" ] || prefix="$own_prefix"
    echo "note: no install.conf in $etc: removing from $prefix, $data, $etc, $bin and $unitdir;" \
      "an install elsewhere needs its --etc <dir> (or --prefix, --data, --bin)"
  fi
  for d in "$prefix" "$data" "$etc" "$bin" "$unitdir"; do
    case "$d" in /*) ;; *) die "not an absolute path: '$d' (give --prefix, --data, --etc and --bin with absolute paths)" ;; esac
  done
  failed=0
  # Removes one thing the installer or the services made.
  remove() {
    if [ -L "$1" ] && [ -d "$1" ]; then echo "note: $1 is a link; what it points to stays: $(readlink "$1")"; fi
    rm -rf "$1" || { echo "warning: could not remove all of $1" >&2; failed=1; }
  }
  # Removes a directory once it is empty; one with anything else in it stays and is named.
  remove_empty() {
    [ -d "$1" ] || return 0
    rmdir "$1" 2>/dev/null && return 0
    _re="$(ls -A "$1" 2>/dev/null | head -n 10 | tr '\n' ' ')"
    [ -z "$_re" ] || echo "kept $1: it still holds ${_re% }"
  }
  # The role says which data directories are this install's.
  inst_role=""
  if [ -n "$conf" ]; then inst_role="$(conf_get ROLE)"; fi
  if [ -z "$inst_role" ] && [ ! -f "$etc/vibemachine.env" ] && [ -f "$etc/vibemachine-node.env" ]; then inst_role=node; fi

  # The node data directories of this install.
  node_dirs() {
    printf '%s\n' "$data/node" "$data/node/data"
    cat "$etc/vibemachine.env" "$etc/vibemachine-node.env" 2>/dev/null | sed -n 's/^VIBEM_NODE_DATA=//p'
  }
  # The state files of its host-runtime sessions, one per line.
  session_files() {
    node_dirs | while IFS= read -r _sf_d; do
      [ -n "$_sf_d" ] || continue
      for _sf_f in "$_sf_d"/runtime/host/units/vibem-run-*.json; do
        [ -f "$_sf_f" ] || continue
        case "$(basename "$_sf_f" .json)" in *[!a-z0-9-]*) ;; *) printf '%s\n' "$_sf_f" ;; esac
      done
    done
  }
  # Stops the host-runtime sessions of this install (VM-2922): transient units vibem-run-* that outlive the services, so
  # that a restarted node takes them over again. Only units with a state file in this install's node data; sessions of
  # another install on the machine go on. By name and ActiveState, not LoadState: after a daemon-reload a running unit
  # can be `error` (VM-2889). The state files stay for a reinstall, whose node then reports how the sessions ended.
  stop_sessions() {
    _ss_units=""
    while IFS= read -r _ss_f; do
      [ -n "$_ss_f" ] || continue
      _ss_u="$(basename "$_ss_f" .json)"
      case " $_ss_units " in *" $_ss_u "*) ;; *) _ss_units="$_ss_units $_ss_u" ;; esac
    done <<EOF
$(session_files)
EOF
    [ -n "$_ss_units" ] || return 0
    _ss_left="$(sessions_running $_ss_units)"
    if [ -n "$_ss_left" ]; then
      echo "stopping the running sessions:$_ss_left"
      for _ss_u in $_ss_left; do systemctl stop --no-block "$_ss_u.service" >/dev/null 2>&1 || true; done
      # 10 s to end by themselves, then SIGKILL.
      _ss_i=0
      while [ "$_ss_i" -lt 20 ]; do
        _ss_left="$(sessions_running $_ss_left)"
        [ -n "$_ss_left" ] || break
        if [ "$_ss_i" -ge 10 ]; then
          for _ss_u in $_ss_left; do
            systemctl kill --signal=SIGKILL "$_ss_u.service" >/dev/null 2>&1 || true
            systemctl stop --no-block "$_ss_u.service" >/dev/null 2>&1 || true
          done
        fi
        sleep 1
        _ss_i=$((_ss_i + 1))
      done
      _ss_left="$(sessions_running $_ss_left)"
      for _ss_u in $_ss_left; do
        echo "warning: the session $_ss_u still runs (systemctl kill --signal=SIGKILL $_ss_u.service)" >&2
        failed=1
      done
    fi
    for _ss_u in $_ss_units; do
      case " $_ss_left " in *" $_ss_u "*) continue ;; esac
      systemctl reset-failed "$_ss_u.service" >/dev/null 2>&1 || true
      # Passwordless sudo of a session with full machine access (VM-36).
      rm -f "$sudoersdir/vibem-full-$_ss_u"
    done
  }
  # Which of the units run; one that systemd gives no answer about counts as running.
  sessions_running() {
    for _sr_u in "$@"; do
      case "$(systemctl show -p ActiveState "$_sr_u.service" 2>/dev/null)" in
        ActiveState=inactive | ActiveState=failed) ;;
        *) printf ' %s' "$_sr_u" ;;
      esac
    done
  }

  # macOS (VM-2937): a session is a process group of its own, which launchd does not end with the service. Its number is
  # in the state file with the boot and start time of its leader, and is trusted only while that process still leads the
  # group: numbers are given out again (the check of ownGroup in packages/node/src/host/darwin.ts).
  group_alive() { kill -s 0 -- "-$1" 2>/dev/null; }
  # group_of <pgid> <boot> <start>: own, other (a later process has the number) or unknown
  group_of() {
    [ -n "$3" ] || { echo unknown; return 0; }
    [ "$(sysctl -n kern.bootsessionuuid 2>/dev/null || true)" = "$2" ] || { echo other; return 0; }
    # shellcheck disable=SC2005,SC2046,SC2116 # squeezes the blanks
    _go_t="$(echo $(LC_ALL=C TZ=UTC ps -o lstart= -p "$1" 2>/dev/null))"
    [ -n "$_go_t" ] || { echo unknown; return 0; }
    _go_t="$(LC_ALL=C TZ=UTC date -j -f '%a %b %d %T %Y' "$_go_t" +%s 2>/dev/null)" || { echo unknown; return 0; }
    # One second of tolerance: some `ps` compute the start time from the uptime.
    _go_d=$((_go_t - $3))
    if [ "$_go_d" -ge -1 ] && [ "$_go_d" -le 1 ]; then echo own; else echo other; fi
  }
  mac_stop_sessions() {
    _mg_own=""
    while IFS= read -r _mg_f; do
      [ -n "$_mg_f" ] || continue
      _mg_u="$(basename "$_mg_f" .json)"
      # The end of the file: "pgid":N[,"leader":{"boot":"…","startedAt":N}]} (the labels come before it).
      _mg_s="$(sed -n -e 's/.*"pgid":\([0-9][0-9]*\)}$/\1||/p' \
        -e 's/.*"pgid":\([0-9][0-9]*\),"leader":{"boot":"\([^"]*\)","startedAt":\([0-9][0-9]*\)}}$/\1|\2|\3/p' "$_mg_f")"
      _mg_g="${_mg_s%%|*}"
      # 0 and 1 are no session: kill would reach this script's own group, or everything.
      if [ -n "$_mg_g" ] && [ "$_mg_g" -gt 1 ] && group_alive "$_mg_g"; then
        _mg_s="${_mg_s#*|}"
        case "$(group_of "$_mg_g" "${_mg_s%%|*}" "${_mg_s#*|}")" in
          own)
            case "$_mg_own " in *" $_mg_u:"*) ;; *) _mg_own="$_mg_own $_mg_u:$_mg_g" ;; esac
            continue
            ;;
          unknown)
            echo "note: process group $_mg_g may be left of the session $_mg_u, but that is not certain: it goes on" \
              "(ps -A -o pgid,pid,command shows it; kill -KILL -- -$_mg_g ends it)"
            continue
            ;;
        esac
      fi
      rm -f "$sudoersdir/vibem-full-$_mg_u" 2>/dev/null || true
    done <<EOF
$(session_files)
EOF
    [ -n "$_mg_own" ] || return 0
    _mg_names=""
    for _mg_e in $_mg_own; do _mg_names="$_mg_names ${_mg_e%:*}"; done
    echo "stopping the running sessions:$_mg_names"
    for _mg_e in $_mg_own; do kill -s INT -- "-${_mg_e#*:}" 2>/dev/null || true; done
    # 10 s to end by themselves, then SIGKILL, also for what an ended session left in its group.
    _mg_left="$_mg_own"
    _mg_i=0
    while [ "$_mg_i" -lt 15 ]; do
      _mg_now=""
      for _mg_e in $_mg_left; do if group_alive "${_mg_e#*:}"; then _mg_now="$_mg_now $_mg_e"; fi; done
      _mg_left="$_mg_now"
      [ -n "$_mg_left" ] || break
      if [ "$_mg_i" -ge 10 ]; then
        for _mg_e in $_mg_left; do kill -s KILL -- "-${_mg_e#*:}" 2>/dev/null || true; done
      fi
      sleep 1
      _mg_i=$((_mg_i + 1))
    done
    for _mg_e in $_mg_own; do
      case "$_mg_left " in
        *" $_mg_e "*)
          echo "warning: the session ${_mg_e%:*} still runs (kill -KILL -- -${_mg_e#*:})" >&2
          failed=1
          ;;
        *) rm -f "$sudoersdir/vibem-full-${_mg_e%:*}" 2>/dev/null || true ;;
      esac
    done
  }

  # The Docker socket the services use: DOCKER_HOST of their settings or plist, else the default one. Not that of the
  # shell this runs in, which may be another machine's.
  service_docker_host() {
    {
      cat "$etc/vibemachine.env" "$etc/vibemachine-node.env" 2>/dev/null | sed -n 's/^DOCKER_HOST=//p'
      if [ "$mac" = 1 ]; then
        for _dh_u in $units; do
          _dh="$unitdir/$(mac_label "$_dh_u").plist"
          if [ -f "$_dh" ] && ! others "$_dh" >/dev/null; then
            sed -n 's#.*<key>DOCKER_HOST</key><string>\(.*\)</string>.*#\1#p' "$_dh"
          fi
        done
      fi
      echo unix:///var/run/docker.sock
    } | sed '/^$/d' | head -n1
  }
  # Which of the containers run (or are paused).
  containers_running() {
    _cr_all=" $(docker ps -q --no-trunc 2>/dev/null | tr '\n' ' ') "
    for _cr_c in "$@"; do
      case "$_cr_all" in *" $_cr_c "*) printf ' %s' "$_cr_c" ;; esac
    done
  }
  # Containers of this install's node outlive the services too (VM-2937): a restarted node takes its runs over again.
  # Only those with this node's id, which is in node.json (a joined node) or node-id (the node in a master); others with
  # VibeMachine's label may be another install's and are named. Without --purge the stopped containers stay for a
  # reinstall, whose node then reports how the runs ended.
  stop_containers() {
    _sc_all="docker ps -a --filter label=vibem.managed=true"
    _sc_ids="$(node_dirs | while IFS= read -r _sc_d; do
      [ -n "$_sc_d" ] || continue
      # printf: a file may end without a newline.
      printf '%s\n' "$(sed -n 's/.*"node_id": *"\([0-9A-Z]*\)".*/\1/p' "$_sc_d/node.json" 2>/dev/null)"
      printf '%s\n' "$(sed -n 's/^\([0-9A-Z]*\)$/\1/p' "$_sc_d/node-id" 2>/dev/null)"
    done | sed '/^$/d' | sort -u)"
    # A master alone starts no containers.
    [ -n "$_sc_ids" ] || [ "$inst_role" != master ] || return 0
    if ! command -v docker >/dev/null 2>&1 || ! docker ps -q >/dev/null 2>&1; then
      if [ -S "${DOCKER_HOST#unix://}" ]; then
        echo "note: could not ask Docker for the run containers that are left: $_sc_all"
      fi
      return 0
    fi
    _sc_own=""
    for _sc_n in $_sc_ids; do
      for _sc_c in $(docker ps -aq --no-trunc --filter label=vibem.managed=true --filter "label=vibem.node=$_sc_n"); do
        # A container also gets the labels of its image: one started by hand from an image that a run built is not the
        # node's. An image that is gone may have been one; only a run's test containers come from such images.
        _sc_i="$(docker inspect -f '{{.Image}}' "$_sc_c" 2>/dev/null)" || continue
        if _sc_l="$(docker image inspect -f '{{index .Config.Labels "vibem.node"}}' "$_sc_i" 2>/dev/null)"; then
          [ -z "$_sc_l" ] || continue
        elif [ "$(docker inspect -f '{{index .Config.Labels "vibem.kind"}}' "$_sc_c" 2>/dev/null)" = test_stack ]; then
          continue
        fi
        _sc_own="$_sc_own $_sc_c"
      done
    done
    if [ -n "$_sc_own" ]; then
      _sc_run="$(containers_running $_sc_own)"
      if [ -n "$_sc_run" ]; then
        echo "stopping the running containers of this node:$(docker inspect -f '{{.Name}}' $_sc_run 2>/dev/null |
          sed 's#^/# #' | tr -d '\n')"
        docker stop -t 10 $_sc_run >/dev/null 2>&1 || true
      fi
      if [ "$purge" = 1 ]; then docker rm -f -v $_sc_own >/dev/null 2>&1 || true; fi
      for _sc_c in $(containers_running $_sc_own); do
        echo "warning: the container $_sc_c still runs (docker rm -f $_sc_c)" >&2
        failed=1
      done
    fi
    if [ -n "$(docker ps -q --filter label=vibem.managed=true 2>/dev/null)" ]; then
      echo "note: other containers with VibeMachine's label still run, maybe another install's: $_sc_all"
    fi
  }

  # A service user this install created goes with --purge (VM-670); a user that existed before is never removed.
  created_user=""
  created_run_user=""
  if [ -n "$conf" ]; then
    if [ "$(conf_get USER_CREATED)" = 1 ]; then created_user="$(conf_get USER)"; fi
    created_run_user="$(conf_get RUN_USER_CREATED)"
  fi
  # Another install on the machine can share the service and command directories (VM-2875): a service or command file is
  # its own when the program it starts is in another app directory. One that names none goes, as an own one.
  # program_of <file>: the program a unit, a command wrapper, or the wrapper a plist runs starts
  program_of() {
    case "$1" in
      *.plist)
        _po="$(sed -n 's#.*<string>\(/.*/vibem-[a-z]*\)</string>.*#\1#p' "$1" | head -n1)"
        if [ -f "$_po" ]; then program_of "$_po"; fi
        ;;
      *) sed -n -e 's/^ExecStart=//p' -e "s/^exec '\([^']*\)'.*/\1/p" "$1" | head -n1 ;;
    esac
  }
  others() {
    [ -f "$1" ] || return 1
    _ot="$(program_of "$1")"
    case "$_ot" in */current/*) _ot="${_ot%%/current/*}" ;; */releases/*) _ot="${_ot%%/releases/*}" ;; *) return 1 ;; esac
    [ "$(real_dir "$_ot")" != "$(real_dir "$prefix")" ] || return 1
    echo "kept $1: it belongs to the install in $_ot"
  }
  # The users the kept services need (VM-2964): the one each runs as and, for a root service with host runs, the
  # host-run user this install created. --purge leaves them.
  kept_users=" "
  keep_users_of() {
    _ku="$(sed -n -e 's/^User=//p' -e 's#.*<key>UserName</key><string>\(.*\)</string>.*#\1#p' "$1" | head -n1)"
    kept_users="$kept_users${_ku:-root} "
    [ "${_ku:-root}" = root ] && [ -n "$created_run_user" ] || return 0
    case "$1" in
      *.plist) _ke="$(named_etc "$(sed -n 's#.*<string>\(/.*/vibem-[a-z]*\)</string>.*#\1#p' "$1" | head -n1)")" ;;
      *) _ke="$(named_etc "$1")" ;;
    esac
    if [ -z "$_ke" ] || ! grep -qs '^VIBEM_HOST_RUNTIME=off' "$_ke/vibemachine.env" "$_ke/vibemachine-node.env"; then
      kept_users="$kept_users$created_run_user "
    fi
  }
  user_stays() {
    case "$kept_users" in *" $1 "*) ;; *) return 1 ;; esac
    echo "kept system user $1: a service of another install needs it; remove it by hand after that one"
  }
  svc_docker="$(service_docker_host)" # before the plists go
  for u in $units; do
    if [ "$mac" = 1 ]; then _uf="$unitdir/$(mac_label "$u").plist"; else _uf="$unitdir/$u.service"; fi
    if others "$_uf"; then
      keep_users_of "$_uf"
      continue
    fi
    if [ "$mac" = 1 ]; then
      mac_stop "$u"
      rm -f "$unitdir/$(mac_label "$u").plist"
      continue
    fi
    if systemd_up && [ -f "$unitdir/$u.service" ]; then
      systemctl disable --now "$u.service" >/dev/null 2>&1 || true
    fi
    rm -f "$unitdir/$u.service"
  done
  # After the services: a running node would start new ones.
  if [ "$mac" = 1 ]; then mac_stop_sessions; elif systemd_up; then stop_sessions; fi
  if ! (
    unset DOCKER_CONTEXT
    export DOCKER_HOST="$svc_docker"
    stop_containers
    [ "$failed" = 0 ]
  ); then failed=1; fi
  if [ "$mac" = 0 ] && systemd_up; then systemctl daemon-reload || true; fi
  for c in vibem vibem-master vibem-node; do
    # Only our own wrappers.
    if [ -f "$bin/$c" ] && grep -q 'VibeMachine native install' "$bin/$c" 2>/dev/null; then
      others "$bin/$c" || rm -f "$bin/$c"
    fi
  done
  # The app: what install.sh and self-update made in <prefix>, by name (VM-2371: it may hold other files, or the data).
  remove "$prefix/releases"
  for l in current previous current.new previous.new; do
    if [ -L "$prefix/$l" ]; then rm -f "$prefix/$l"; fi
  done
  if [ "$purge" = 0 ]; then
    remove_empty "$prefix"
    # The paths stay on record for a later --purge, under a name that no longer says "installed here".
    if [ "$conf" = "$etc/install.conf" ]; then mv -f "$conf" "$etc/uninstalled.conf"; fi
  else
    # Data that the settings file puts elsewhere was moved there by hand: named, not removed.
    for f in "$etc/vibemachine.env" "$etc/vibemachine-node.env"; do
      [ -f "$f" ] || continue
      for d in $(sed -n -e 's/^VIBEM_DATA_DIR=//p' -e 's/^VIBEM_NODE_DATA=//p' "$f"); do
        case "$d" in "$data"/*) ;; *) if [ -e "$d" ]; then echo "note: $f names $d, outside $data: it stays, remove it by hand"; fi ;; esac
      done
    done
    if [ "$inst_role" != node ]; then remove "$data/master"; fi
    remove "$data/node"
    rm -f "$data/logs/vibemachine-master.log" "$data/logs/vibemachine-node.log"
    if [ -d "$data/logs" ]; then rmdir "$data/logs" 2>/dev/null || true; fi
    # <data> is the home of the service user this install created: what its programs keep in a home directory.
    if [ -n "$created_user" ] && [ "$created_user" != root ]; then
      for h in .cache .config .local .npm .docker .gitconfig Library; do
        [ -e "$data/$h" ] || continue
        if [ -n "$(find "$data/$h" -prune -user "$created_user" 2>/dev/null)" ]; then remove "$data/$h"; fi
      done
    fi
    rm -f "$etc/vibemachine.env" "$etc/vibemachine-node.env" "$etc/install.conf" "$etc/uninstalled.conf"
    # Twice: one of them may be inside another.
    for _ in 1 2; do rmdir "$data" "$etc" "$prefix" 2>/dev/null || true; done
    remove_empty "$data"
    remove_empty "$etc"
    remove_empty "$prefix"
    if [ -n "$created_user" ] && user_stays "$created_user"; then created_user=""; fi
    if [ -n "$created_run_user" ] && user_stays "$created_run_user"; then created_run_user=""; fi
    # macOS: the hidden users this install created (the service user, the host-run user vibem).
    if [ "$mac" = 1 ]; then
      for cu in $created_user $created_run_user; do
        { [ "$cu" != root ] && id "$cu" >/dev/null 2>&1; } || continue
        if mac_delete_user "$cu"; then
          echo "removed system user $cu"
        else
          echo "warning: could not remove the system user $cu (dscl . -delete /Users/$cu)" >&2
        fi
      done
      created_user=""
      # A LaunchAgent install's own directory (~/Library/VibeMachine-native): its bin/ and itself once empty.
      if [ "$uid" != 0 ]; then
        rmdir "$bin" 2>/dev/null || true
        rmdir "$HOME/Library/VibeMachine-native" 2>/dev/null || true
      fi
    fi
    # The host-run user (VM-2711), with the home useradd made for it.
    if [ "$mac" = 0 ] && [ -n "$created_run_user" ] && [ "$created_run_user" != root ] &&
      id "$created_run_user" >/dev/null 2>&1; then
      if userdel -r "$created_run_user" 2>/dev/null || ! id "$created_run_user" >/dev/null 2>&1; then
        echo "removed system user $created_run_user"
      else
        echo "warning: could not remove the system user $created_run_user (userdel -r $created_run_user)" >&2
      fi
    fi
    if [ -n "$created_user" ] && [ "$created_user" != root ] && id "$created_user" >/dev/null 2>&1; then
      if { command -v userdel >/dev/null 2>&1 && userdel "$created_user"; } ||
        { command -v deluser >/dev/null 2>&1 && deluser "$created_user" 2>/dev/null; }; then
        # BusyBox (Alpine): the user's own group goes too.
        if grep -q "^$created_user:" /etc/group 2>/dev/null && command -v delgroup >/dev/null 2>&1; then
          delgroup "$created_user" 2>/dev/null || true
        fi
        echo "removed system user $created_user"
      else
        echo "warning: could not remove the system user $created_user (userdel $created_user)" >&2
      fi
    fi
  fi
  [ "$failed" = 0 ] || die "VibeMachine was not removed completely (see the warnings above)"
  if [ "$purge" = 1 ]; then
    echo "VibeMachine removed with its data and settings."
  else
    echo "VibeMachine removed; data in $data and settings in $etc were kept (--purge removes them)."
  fi
  exit 0
fi

# ── Checks ──────────────────────────────────────────────────────────────────
[ -f "$here/VERSION" ] && [ -d "$here/app/master" ] && [ -x "$here/node/bin/node" ] ||
  die "run me from an unpacked VibeMachine bundle (VERSION, app/, node/bin/node next to install.sh)"
version="$(cat "$here/VERSION")"
case "$version" in *[!A-Za-z0-9.+_-]*) die "bad VERSION '$version'" ;; esac
bundle_arch="$(cat "$here/ARCH" 2>/dev/null || echo unknown)"
# Darwin bundles say so in OS (VM-2168); Linux bundles have no such file.
bundle_os="$(cat "$here/OS" 2>/dev/null || echo linux)"
if [ "$mac" = 1 ]; then this_os=darwin; else this_os=linux; fi
[ "$bundle_os" = "$this_os" ] || die "this bundle is for $bundle_os/$bundle_arch, this machine is $this_os: use the $this_os bundle"
case "${VIBEM_INSTALL_MACHINE:-$(uname -m)}" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) arch="$(uname -m)" ;;
esac
[ "$bundle_arch" = "$arch" ] || die "this bundle is for $bundle_os/$bundle_arch, this machine is $this_os/$arch"
"$here/node/bin/node" --version >/dev/null 2>&1 || die "the bundled Node.js does not run here (glibc too old?)"
if [ "$mac" = 1 ] && [ -n "$memory_max" ]; then
  echo "note: --memory-max does not apply on macOS (launchd has no memory cap); ignored"
  memory_max=""
fi
if [ "$mac" = 1 ] && [ "$uid" != 0 ] && [ -n "$user" ] && [ "$user" != "$(id -un)" ]; then
  die "--user $user needs root on macOS (sudo: LaunchDaemons); without root the services run as $(id -un)"
fi
case "$port" in *[!0-9]* | '') die "--port must be a number" ;; esac
health_timeout="${VIBEM_INSTALL_HEALTH_TIMEOUT:-180}"
case "$health_timeout" in *[!0-9]*) die "VIBEM_INSTALL_HEALTH_TIMEOUT must be a number of seconds" ;; esac
if [ -n "$memory_max" ] && ! printf '%s' "$memory_max" | grep -Eqx '[0-9]+[KMGT]?|[0-9]+%|infinity'; then
  die "--memory-max takes a systemd size (1536M, 2G, 50%) or infinity"
fi
if [ "$uid" != 0 ]; then
  for d in "$prefix" "$data" "$etc" "$bin" "$unitdir"; do
    p="$d"
    while [ ! -e "$p" ]; do p="$(dirname "$p")"; done
    [ -w "$p" ] || die "run as root (sudo), or give writable --prefix/--data/--etc/--bin"
  done
fi

# The role of an existing install wins on upgrades (its settings are kept).
existing_role=""
if [ -f "$etc/vibemachine.env" ]; then
  existing_role="$(sed -n 's/^VIBEM_ROLE=//p' "$etc/vibemachine.env" | head -n1)"
elif [ -f "$etc/vibemachine-node.env" ]; then
  existing_role=node
fi
if [ -z "$role" ]; then role="${existing_role:-master+node}"; fi
case "$role" in master | node | master+node) ;; *) die "--role must be master, node or master+node" ;; esac
if [ -n "$existing_role" ] && [ "$existing_role" != "$role" ]; then
  die "this machine is installed as role $existing_role; uninstall first to change it"
fi
if [ "$role" = node ] && [ ! -f "$data/node/node.json" ] && { [ -z "$master_url" ] || [ -z "$join_token" ]; }; then
  die "role node needs --master <url> --token <join token> for the first install"
fi

# ── git (VM-1849) ───────────────────────────────────────────────────────────
# The built-in git provider (master) and every run's clone (node) call git; the bundle does not carry it. Missing:
# installed with the system's package manager, else the install stops and names the command to run.
if [ "$mac" = 1 ]; then
  # /usr/bin/git is a stub until the Xcode Command Line Tools (or Xcode) are installed.
  git --version >/dev/null 2>&1 ||
    die "git is missing: install the Xcode Command Line Tools (xcode-select --install) or Xcode, then run this installer again"
elif ! command -v git >/dev/null 2>&1; then
  git_cmd=""
  if command -v apt-get >/dev/null 2>&1; then
    git_cmd="apt-get install -y git"
    git_install() { DEBIAN_FRONTEND=noninteractive apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends git; }
  elif command -v dnf >/dev/null 2>&1; then
    git_cmd="dnf install -y git"
    git_install() { dnf install -y -q git; }
  elif command -v yum >/dev/null 2>&1; then
    git_cmd="yum install -y git"
    git_install() { yum install -y -q git; }
  elif command -v zypper >/dev/null 2>&1; then
    git_cmd="zypper install -y git"
    git_install() { zypper --non-interactive --quiet install git; }
  elif command -v apk >/dev/null 2>&1; then
    git_cmd="apk add git"
    git_install() { apk add -q git; }
  elif command -v pacman >/dev/null 2>&1; then
    git_cmd="pacman -S --noconfirm git"
    git_install() { pacman -S --noconfirm --needed git; }
  fi
  if [ -n "$git_cmd" ] && [ "$uid" = 0 ]; then
    echo "git is missing (VibeMachine's git provider and the runs' clones need it): installing it ($git_cmd)"
    git_install >/dev/null 2>&1 || true
  fi
  if ! command -v git >/dev/null 2>&1; then
    # No apostrophe inside ${…:-…}: macOS /bin/sh (bash 3.2) reads it as an open quote (VM-2168).
    [ -n "$git_cmd" ] || git_cmd="the package manager's install of git"
    die "git is missing and could not be installed: run $git_cmd as root, then this installer again"
  fi
  echo "installed $(git --version)"
fi

# ── Service user ────────────────────────────────────────────────────────────
# An upgrade keeps the user of this install unless --user says otherwise: its install.conf, else the unit of its own
# role (another role's unit in the same unit dir must not decide it: a node install flipped to root, VM-20). So does an
# install after an --uninstall that kept the data, from uninstalled.conf (VM-2938): the data is that user's, and --purge
# must still know which users install.sh created.
prev_conf="$etc/install.conf"
[ -f "$prev_conf" ] || prev_conf="$etc/uninstalled.conf"
prev_user=""
prev_created=0
if [ -f "$prev_conf" ]; then
  prev_user="$(sed -n 's/^VIBEM_INSTALL_USER=//p' "$prev_conf" | head -n1)"
  [ "$(sed -n 's/^VIBEM_INSTALL_USER_CREATED=//p' "$prev_conf" | head -n1)" = 1 ] && prev_created=1
  # An upgrade keeps an explicit --memory-max of an earlier install (VM-672).
  if [ -z "$memory_max" ]; then memory_max="$(sed -n 's/^VIBEM_INSTALL_MEMORY_MAX=//p' "$prev_conf" | head -n1)"; fi
fi
if [ -z "$user" ]; then user="$prev_user"; fi
# macOS without root: the services are this user's LaunchAgents.
if [ "$mac" = 1 ] && [ "$uid" != 0 ]; then user="$(id -un)"; fi
if [ -z "$user" ]; then
  case "$role" in node) own=vibemachine-node ;; *) own=vibemachine-master ;; esac
  if [ -f "$unitdir/$own.service" ]; then user="$(sed -n 's/^User=//p' "$unitdir/$own.service" | head -n1)"; fi
  # A new install (VM-1665): the system user vibemachine, not root.
  user="${user:-vibemachine}"
fi
if [ "$user" != root ] && ! id "$user" >/dev/null 2>&1; then
  if [ "$mac" = 1 ]; then
    mac_create_user "$user" "$data"
  elif command -v useradd >/dev/null 2>&1; then
    useradd --system --home-dir "$data" --no-create-home --shell /usr/sbin/nologin "$user"
  elif command -v adduser >/dev/null 2>&1; then
    # BusyBox (Alpine): a system user with a group of its own, no home directory created.
    addgroup -S "$user" 2>/dev/null || true
    adduser -S -D -H -h "$data" -s /sbin/nologin -G "$user" "$user"
  else
    die "no useradd or adduser to create the user $user; create it first or pass --user <existing user>"
  fi
  echo "created system user $user"
  user_created=1
fi
# Docker runs (VM-1665): a service user that is not root reaches the Docker socket through the docker group.
if [ "$mac" = 0 ] && [ "$user" != root ] && grep -q '^docker:' /etc/group 2>/dev/null && ! id -nG "$user" | tr ' ' '\n' | grep -qx docker; then
  if command -v usermod >/dev/null 2>&1; then usermod -aG docker "$user"; else addgroup "$user" docker; fi
  echo "added $user to the docker group (runs go into containers)"
fi
# Whether install.sh created the user (kept across upgrades of the same user): --uninstall --purge removes only such a
# user (VM-670).
user_created="${user_created:-0}"
if [ "$user_created" = 0 ] && [ "$prev_created" = 1 ] && [ "$user" = "$prev_user" ]; then user_created=1; fi
group="$(id -gn "$user")"
# An upgrade to another user (VM-1665, e.g. --user vibemachine on a root install): the data moves to it.
if [ -n "$prev_user" ] && [ "$prev_user" != "$user" ]; then
  for d in "$data/master" "$data/node"; do
    if [ -d "$d" ]; then chown -R "$user:$group" "$d"; fi
  done
  echo "moved this install from user $prev_user to $user"
fi

# ── App ─────────────────────────────────────────────────────────────────────
mkdir -p "$prefix/releases"
release="$prefix/releases/$version"
previous="$(readlink "$prefix/current" 2>/dev/null || true)"
staging="$prefix/releases/.$version.new"
rm -rf "$staging"
mkdir -p "$staging"
cp -a "$here/app/." "$staging/"
cp -a "$here/node" "$staging/node"
cp "$here/VERSION" "$here/ARCH" "$staging/"
if [ -f "$here/OS" ]; then cp "$here/OS" "$staging/"; fi
cp "$here/install.sh" "$staging/install.sh"
if [ -d "$release" ] && [ "$previous" != "$release" ]; then rm -rf "$release"; fi
if [ "$previous" = "$release" ]; then
  # Re-installing the running version: swap the directory under the link.
  rm -rf "$release.old"
  mv "$release" "$release.old"
  mv "$staging" "$release"
  rm -rf "$release.old"
else
  mv "$staging" "$release"
fi
relink "releases/$version" "$prefix/current"
if [ -n "$previous" ] && [ "$previous" != "$release" ] && [ "$previous" != "releases/$version" ]; then
  relink "$previous" "$prefix/previous"
fi
# Keep the current and the previous release only.
keep_prev="$(basename "$(readlink "$prefix/previous" 2>/dev/null || echo none)")"
for r in "$prefix"/releases/*; do
  [ -d "$r" ] || continue
  n="$(basename "$r")"
  if [ "$n" != "$version" ] && [ "$n" != "$keep_prev" ]; then rm -rf "$r"; fi
done
app="$prefix/current"
node_bin="$app/node/bin/node"

# ── Data and settings ───────────────────────────────────────────────────────
# Host-runtime sessions of root services only with --allow-root-runs (VM-1665); a service user that is not root has
# none anyway (they need root to start systemd units).
if [ "$user" = root ] && [ "$allow_root_runs" = 0 ]; then
  host_runtime_line="# Root services start no host-runtime runs (install.sh --allow-root-runs allows them, VM-1665).
VIBEM_HOST_RUNTIME=off"
else
  host_runtime_line=""
fi
# macOS root services with host runs (VM-2167): the sessions run as the hidden user vibem, created here.
run_user_created="$(sed -n 's/^VIBEM_INSTALL_RUN_USER_CREATED=//p' "$prev_conf" 2>/dev/null | head -n1)"
if [ "$mac" = 1 ] && [ "$user" = root ] && [ "$allow_root_runs" = 1 ] && ! id vibem >/dev/null 2>&1; then
  mac_create_user vibem /var/empty
  echo "created system user vibem (host runs of root services)"
  run_user_created=vibem
fi
# Linux root services with host runs (VM-2711): the node starts no host run without its run user vibem. One that the
# settings name instead (VIBEM_HOST_RUN_USER) is the owner's.
if [ "$mac" = 0 ] && [ "$user" = root ] && [ "$allow_root_runs" = 1 ] && ! id vibem >/dev/null 2>&1 &&
  ! grep -qs '^VIBEM_HOST_RUN_USER=.' "$etc/vibemachine.env" "$etc/vibemachine-node.env"; then
  if command -v useradd >/dev/null 2>&1; then
    useradd --system --create-home vibem
    echo "created system user vibem (host runs of root services)"
    run_user_created=vibem
  else
    echo "note: no useradd here: create the system user vibem, host runs need it"
  fi
fi
# A Mac's Docker (Docker Desktop, OrbStack, Colima) is reached through the docker context's socket when that is not
# the default /var/run/docker.sock (Colima); the services get it as DOCKER_HOST.
docker_host=""
if [ "$mac" = 1 ]; then
  docker_host="${DOCKER_HOST:-}"
  if [ -z "$docker_host" ] && command -v docker >/dev/null 2>&1; then
    docker_host="$(docker context inspect --format '{{.Endpoints.docker.Host}}' 2>/dev/null || true)"
  fi
  case "$docker_host" in unix:///var/run/docker.sock | *' '*) docker_host="" ;; unix://*) ;; *) docker_host="" ;; esac
fi
# A LaunchAgent keeps the user's HOME (Xcode, simulators and Docker live there); elsewhere the node's data dir is it.
node_home_line="HOME=$data/node"
if [ "$mac" = 1 ] && [ "$uid" != 0 ]; then node_home_line="# HOME stays the user's own (LaunchAgent: Xcode, simulators, Docker)"; fi
mkdir -p "$data" "$etc"
chmod 0755 "$data"
master_role=0
node_role=0
case "$role" in master) master_role=1 ;; node) node_role=1 ;; master+node) master_role=1 ;; esac
if [ "$master_role" = 1 ]; then
  mkdir -p "$data/master" "$data/node"
  chmod 0700 "$data/master"
  chown "$user:$group" "$data/master" "$data/node"
  if [ ! -f "$etc/vibemachine.env" ]; then
    umask 077
    cat >"$etc/vibemachine.env" <<EOF
# VibeMachine master settings (native install). Kept on upgrades; restart after a change:
#   systemctl restart vibemachine-master
VIBEM_ROLE=$role
VIBEM_INSTALL_KIND=native
VIBEM_PORT=$port
VIBEM_HOST=0.0.0.0
VIBEM_DATA_DIR=$data/master
# The in-process node of master+node (accounts, tools, workspaces).
VIBEM_NODE_DATA=$data/node
VIBEM_WEB_DIR=$app/web
VIBEM_PROBE_DIR=$app/probe
VIBEM_CLI_BUNDLE=$app/cli/dist/bundle
VIBEM_LOG_LEVEL=info
$host_runtime_line
EOF
    umask 022
    chmod 0640 "$etc/vibemachine.env"
  fi
  if ! grep -q '^VIBEM_INSTALL_KIND=' "$etc/vibemachine.env"; then
    echo 'VIBEM_INSTALL_KIND=native' >>"$etc/vibemachine.env"
  fi
  # How run containers and other nodes reach the master and its built-in git (VM-2906): without it they are told
  # 127.0.0.1, which in a container is the container. Written once, also into the settings of an older install; a
  # master that listens on one address only names that one itself. A Mac without Docker has host runs only: they keep
  # 127.0.0.1, which survives a change of network.
  if ! grep -q '^VIBEM_RUN_MASTER_URL=' "$etc/vibemachine.env"; then
    run_url="${VIBEM_RUN_MASTER_URL:-}"
    listen="$(sed -n 's/^VIBEM_HOST=//p' "$etc/vibemachine.env" | tail -n1)"
    case "$listen" in '' | 0.0.0.0 | ::) wildcard=1 ;; *) wildcard=0 ;; esac
    if [ -z "$run_url" ] && [ "$wildcard" = 1 ]; then
      if [ "$mac" = 0 ]; then
        run_host="$(lan_address)"
      elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
        run_host="$(mac_lan_address)"
      else
        run_host=""
      fi
      run_port="$(sed -n 's/^VIBEM_PORT=//p' "$etc/vibemachine.env" | tail -n1)"
      if [ -n "$run_host" ]; then
        run_url="http://$run_host:${run_port:-3100}"
      elif [ "$mac" = 0 ]; then
        echo "note: no LAN address found: run containers cannot reach the master until VIBEM_RUN_MASTER_URL=http://<this" \
          "machine's address>:${run_port:-3100} is in $etc/vibemachine.env (then restart the master)."
      fi
    fi
    if [ -n "$run_url" ]; then
      # A settings file edited by hand may end without a newline.
      [ -z "$(tail -c 1 "$etc/vibemachine.env")" ] || echo >>"$etc/vibemachine.env"
      cat >>"$etc/vibemachine.env" <<EOF
# How run containers and other nodes reach this master; change it when this machine's address changes.
VIBEM_RUN_MASTER_URL=$run_url
EOF
      echo "run containers reach the master at $run_url (VIBEM_RUN_MASTER_URL in $etc/vibemachine.env)"
    fi
  fi
fi
if [ "$node_role" = 1 ]; then
  mkdir -p "$data/node"
  chmod 0700 "$data/node"
  chown "$user:$group" "$data/node"
  if [ ! -f "$etc/vibemachine-node.env" ]; then
    umask 077
    cat >"$etc/vibemachine-node.env" <<EOF
# VibeMachine node settings (native install). Kept on upgrades; restart after a change:
#   systemctl restart vibemachine-node
VIBEM_NODE_CONFIG=$data/node/node.json
VIBEM_NODE_DATA=$data/node/data
VIBEM_NODE_SPOOL_DIR=$data/node/spool
VIBEM_CLI_BUNDLE=$app/cli/dist/bundle
$node_home_line
$host_runtime_line
EOF
    umask 022
    chmod 0640 "$etc/vibemachine-node.env"
  fi
fi

# --allow-root-runs on an upgrade lifts the line an earlier root install wrote (VM-1665).
if [ "$allow_root_runs" = 1 ]; then
  for f in "$etc/vibemachine.env" "$etc/vibemachine-node.env"; do
    if [ -f "$f" ] && grep -qx 'VIBEM_HOST_RUNTIME=off' "$f"; then
      drop_lines '^# Root services start no host-runtime runs' "$f"
      drop_lines '^VIBEM_HOST_RUNTIME=off$' "$f"
    fi
  done
fi

# The service user reads the settings through its group (the commands below, and on macOS the services, run as it). On
# every install: an upgrade may have moved it to another user (VM-2379).
for f in "$etc/vibemachine.env" "$etc/vibemachine-node.env"; do
  if [ -f "$f" ]; then
    chown "root:$group" "$f" 2>/dev/null || true
    chmod g+r "$f"
  fi
done

# Where this install lives, for `vibem self-update` (task VM-583); rewritten by every install.
cat >"$etc/install.conf" <<EOF
# VibeMachine native install (written by install.sh, read by vibem self-update). Do not edit.
VIBEM_INSTALL_PREFIX=$prefix
VIBEM_INSTALL_DATA=$data
VIBEM_INSTALL_ETC=$etc
VIBEM_INSTALL_BIN=$bin
VIBEM_INSTALL_UNITDIR=$unitdir
VIBEM_INSTALL_ROLE=$role
VIBEM_INSTALL_USER=$user
VIBEM_INSTALL_USER_CREATED=$user_created
VIBEM_INSTALL_ALLOW_ROOT_RUNS=$allow_root_runs
VIBEM_INSTALL_MEMORY_MAX=$memory_max
VIBEM_INSTALL_ARCH=$arch
VIBEM_INSTALL_VERSION=$version
VIBEM_INSTALL_OS=$this_os
VIBEM_INSTALL_RUN_USER_CREATED=$run_user_created
EOF
chmod 0644 "$etc/install.conf"
rm -f "$etc/uninstalled.conf"

# ── Commands ────────────────────────────────────────────────────────────────
mkdir -p "$bin"
wrapper() {
  # wrapper <name> <env file or -> <script> [<VAR=value> exported]
  {
    echo '#!/bin/sh'
    echo "# VibeMachine native install ($2): $1"
    if [ "$2" != - ]; then
      echo "if [ -r '$2' ]; then set -a; . '$2'; set +a"
      # Without its settings it would look for the data in the wrong place (VM-2379).
      echo "elif [ -e '$2' ]; then echo \"$1: cannot read the settings $2 as \$(id -un): run it as root or as the service user $user\" >&2; exit 1; fi"
    fi
    if [ -n "${4:-}" ]; then echo "export $4"; fi
    echo "exec '$node_bin' '$3' \"\$@\""
  } >"$bin/$1"
  chmod 0755 "$bin/$1"
}
wrapper vibem - "$app/cli/dist/bundle/vibem.mjs" "VIBEM_INSTALL_CONF='$etc/install.conf'"
if [ "$master_role" = 1 ]; then wrapper vibem-master "$etc/vibemachine.env" "$app/master/dist/main.js"; fi
node_entry="$app/master/node_modules/@vibem/node/dist/bin.js"
if [ "$node_role" = 1 ]; then wrapper vibem-node "$etc/vibemachine-node.env" "$node_entry"; fi

# ── Join (role node) ────────────────────────────────────────────────────────
# A kept data dir holds the identity of a node that was removed or moved (VM-2465): another token than the one it came
# from joins again; the same one (a re-run of the install line) goes on. An identity from before VM-2465 names no token.
node_conf="$data/node/node.json"
join=0
if [ "$node_role" = 1 ]; then
  if [ ! -f "$node_conf" ]; then
    join=1
  elif [ -n "$join_token" ]; then
    used="$(sed -n 's/.*"join_token_sha256": *"\([0-9a-f]*\)".*/\1/p' "$node_conf" | head -n1)"
    if command -v sha256sum >/dev/null 2>&1; then
      given="$(printf %s "$join_token" | sha256sum | cut -d' ' -f1)"
    else
      # macOS before 15 has no sha256sum.
      given="$(printf %s "$join_token" | shasum -a 256 | cut -d' ' -f1)"
    fi
    if [ -z "$used" ]; then
      echo "note: going on as the node stored in $node_conf; to join with a new token instead, delete that file and run this again" >&2
    elif [ "$used" != "$given" ]; then
      join=1
      if [ -z "$master_url" ]; then
        master_url="$(sed -n 's/.*"master": *"\([^"]*\)".*/\1/p' "$node_conf" | head -n1)"
      fi
      echo "new join token: joining $master_url again instead of going on as the node stored in $node_conf"
    fi
  fi
fi
if [ "$join" = 1 ]; then
  set -- join --master "$master_url"
  if [ -n "$ca_sha" ]; then set -- "$@" --ca-sha256 "$ca_sha"; fi
  if [ -n "$node_name" ]; then set -- "$@" --name "$node_name"; fi
  if [ "$user" = root ] || [ "$user" = "$(id -un)" ]; then
    VIBEM_JOIN_TOKEN="$join_token" "$bin/vibem-node" "$@"
  elif [ "$mac" = 1 ]; then
    sudo -u "$user" VIBEM_JOIN_TOKEN="$join_token" "$bin/vibem-node" "$@"
  else
    command -v runuser >/dev/null 2>&1 || die "no runuser to join as $user"
    VIBEM_JOIN_TOKEN="$join_token" runuser -u "$user" -- "$bin/vibem-node" "$@"
  fi
fi

# ── systemd units ───────────────────────────────────────────────────────────
# Memory cap of the service itself (VM-672): runs are not in it (Docker containers and host-runtime units have cgroups
# of their own), and Node sizes its heap from it. Defaults: the master (with its in-process node) 1G, a node 512M (its
# compose limit); --memory-max overrides (kept across upgrades), infinity lifts it.
# The master's mirror pre-push scan runs the bundled gitleaks (VM-906); a VIBEM_GITLEAKS in the settings file wins
# (EnvironmentFile overrides Environment).
master_env=""
if [ -x "$app/bin/gitleaks" ]; then master_env="Environment=VIBEM_GITLEAKS=$app/bin/gitleaks"; fi
# The run image of this release (VM-1848): run containers, tool installs and the account logins start from it. Without
# it the node looks for a local vibemachine-run:latest that a native install never has. Published like the compose
# install's (docker-compose.release.yml): ghcr.io/vibemachine-hq/vibemachine-run:vX.Y.Z (or vX.Y.Z-rc.N) for a release,
# :X.Y.Z-nightly.YYYYMMDD[.N] for a nightly (.N: a later one of the same day, VM-1949); a build of another version (a
# local bundle) has none. The unit is regenerated by every install, so an upgrade moves it; VIBEM_RUN_IMAGE at install
# time (or in the settings file, which wins over the unit's Environment=) names another one.
# run_tag_of <version>: the run image tag of a release or nightly version, empty for any other.
run_tag_of() {
  if printf '%s' "${1#v}" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+-nightly\.[0-9]{8}(\.[1-9][0-9]*)?'; then
    printf '%s\n' "${1#v}"
  elif printf '%s' "${1#v}" | grep -Eqx '[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?'; then
    printf 'v%s\n' "${1#v}"
  fi
}
run_image="${VIBEM_RUN_IMAGE:-}"
if [ -z "$run_image" ]; then
  run_tag="$(run_tag_of "$version")"
  if [ -n "$run_tag" ]; then run_image="${VIBEM_REGISTRY:-ghcr.io/vibemachine-hq}/vibemachine-run:$run_tag"; fi
fi
case "$run_image" in *[!A-Za-z0-9./:@_-]*) die "bad run image '$run_image'" ;; esac
run_env=""
if [ -n "$run_image" ]; then run_env="Environment=VIBEM_RUN_IMAGE=$run_image"; fi
if [ -n "$run_env" ]; then master_env="${master_env:+$master_env
}$run_env"; fi
unit() {
  # unit <name> <description> <env file> <entry> <default memory max> [<Environment= lines, newline-separated>]
  mem="${memory_max:-$5}"
  env_line="${6:-}"
  mkdir -p "$unitdir"
  cat >"$unitdir/$1.service" <<EOF
# VibeMachine native install (task VM-582); regenerated by install.sh.
[Unit]
Description=$2
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${env_line:+$env_line
}EnvironmentFile=$3
ExecStart=$node_bin $4
User=$user
Group=$group
Restart=on-failure
RestartSec=5
# Room to close workspace terminals (commit + push) on stop (task 498).
TimeoutStopSec=45
KillMode=mixed
MemoryMax=$mem

[Install]
WantedBy=multi-user.target
EOF
}
# macOS (VM-2168): a launchd job per service, running the command wrapper (which reads the settings file, so it wins
# over the plist's environment as EnvironmentFile wins over Environment= on Linux). KeepAlive restarts it after a
# crash, like Restart=on-failure; output goes to <data>/logs/<service>.log.
xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'; }
plist() {
  # plist <service> <command> [<arg>] — the environment comes from $plist_env (NAME=value lines)
  label="$(mac_label "$1")"
  mkdir -p "$unitdir" "$data/logs"
  {
    echo '<?xml version="1.0" encoding="UTF-8"?>'
    echo '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
    echo '<!-- VibeMachine native install (task VM-2168); regenerated by install.sh. -->'
    echo '<plist version="1.0">'
    echo '<dict>'
    echo "  <key>Label</key><string>$label</string>"
    echo '  <key>ProgramArguments</key>'
    echo '  <array>'
    echo "    <string>$(xml "$2")</string>"
    if [ -n "${3:-}" ]; then echo "    <string>$(xml "$3")</string>"; fi
    echo '  </array>'
    if [ "$uid" = 0 ]; then
      echo "  <key>UserName</key><string>$(xml "$user")</string>"
      echo "  <key>GroupName</key><string>$(xml "$group")</string>"
    fi
    echo '  <key>EnvironmentVariables</key>'
    echo '  <dict>'
    printf '%s\n' "$plist_env" | while IFS= read -r kv; do
      [ -n "$kv" ] || continue
      echo "    <key>$(xml "${kv%%=*}")</key><string>$(xml "${kv#*=}")</string>"
    done
    echo '  </dict>'
    echo "  <key>WorkingDirectory</key><string>$(xml "$data")</string>"
    # Without the key a job is for Aqua (GUI) sessions only, and launchd refuses it in user/<uid> (VM-2951). Not both
    # types: a later login would start a second copy next to the one in user/<uid>.
    case "$(mac_domain "$1")" in
      user/*) echo '  <key>LimitLoadToSessionType</key><string>Background</string>' ;;
    esac
    echo '  <key>RunAtLoad</key><true/>'
    echo '  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>'
    echo '  <key>ThrottleInterval</key><integer>5</integer>'
    echo '  <!-- Room to close workspace terminals (commit + push) on stop (task 498). -->'
    echo '  <key>ExitTimeOut</key><integer>45</integer>'
    echo '  <key>ProcessType</key><string>Standard</string>'
    echo "  <key>StandardOutPath</key><string>$(xml "$data/logs/$1.log")</string>"
    echo "  <key>StandardErrorPath</key><string>$(xml "$data/logs/$1.log")</string>"
    echo '</dict>'
    echo '</plist>'
  } >"$unitdir/$label.plist"
  chmod 0644 "$unitdir/$label.plist"
  if [ "$uid" = 0 ]; then chown root:wheel "$unitdir/$label.plist" 2>/dev/null || true; fi
  chown "$user:$group" "$data/logs" 2>/dev/null || true
}
installed=""
if [ "$mac" = 1 ]; then
  # launchd starts jobs with a bare PATH: Homebrew (both prefixes) and the system's, for git, docker, xcodebuild.
  plist_env="PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  if [ "$uid" = 0 ]; then plist_env="$plist_env
HOME=$data"; fi
  if [ -n "$docker_host" ]; then plist_env="$plist_env
DOCKER_HOST=$docker_host"; fi
  if [ -n "$run_image" ]; then plist_env="$plist_env
VIBEM_RUN_IMAGE=$run_image"; fi
  base_env="$plist_env"
  if [ "$master_role" = 1 ]; then
    if [ -x "$app/bin/gitleaks" ]; then plist_env="$base_env
VIBEM_GITLEAKS=$app/bin/gitleaks"; fi
    plist vibemachine-master "$bin/vibem-master"
    installed="vibemachine-master"
  fi
  if [ "$node_role" = 1 ]; then
    plist_env="$base_env"
    plist vibemachine-node "$bin/vibem-node" run
    installed="$installed vibemachine-node"
  fi
else
  if [ "$master_role" = 1 ]; then
    unit vibemachine-master "VibeMachine master ($role)" "$etc/vibemachine.env" "$app/master/dist/main.js" 1G "$master_env"
    installed="vibemachine-master"
  fi
  if [ "$node_role" = 1 ]; then
    unit vibemachine-node "VibeMachine node" "$etc/vibemachine-node.env" "$node_entry run" 512M "$run_env"
    installed="$installed vibemachine-node"
  fi
fi

# The run image before the services start (VM-1848): the first tool installs and logins need it at once. Like the
# compose install's pull; a failed pull is not fatal (runs pull a published run image themselves).
if [ "$start" = 1 ] && [ -n "$run_image" ] && command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 &&
  ! docker image inspect "$run_image" >/dev/null 2>&1; then
  echo "pulling the run image $run_image (about 1 GB: runs, tool installs and logins start from it)"
  docker pull -q "$run_image" >/dev/null 2>&1 ||
    echo "note: could not pull $run_image now; pull it later with: docker pull $run_image"
fi

# Whether the services start here: systemd, or launchd on macOS.
services_up() { if [ "$mac" = 1 ]; then command -v launchctl >/dev/null 2>&1; else systemd_up; fi; }
if [ "$start" = 1 ] && services_up; then
  if [ "$mac" = 1 ]; then
    for u in $installed; do
      # Before the stop: the domain the plist was written for.
      domain="$(mac_domain "$u")"
      # bootout + bootstrap: starts a new install, restarts an upgraded one on the new release and its new plist.
      mac_stop "$u"
      launchctl enable "$domain/$(mac_label "$u")" >/dev/null 2>&1 || true
      mac_bootstrap "$domain" "$unitdir/$(mac_label "$u").plist" ||
        die "launchctl bootstrap $domain $unitdir/$(mac_label "$u").plist failed"
    done
  else
    systemctl daemon-reload
    for u in $installed; do
      systemctl enable "$u.service" >/dev/null 2>&1
      # restart: starts a new install, restarts an upgraded one on the new release.
      systemctl restart "$u.service"
    done
  fi
  if [ "$master_role" = 1 ]; then
    # The port of the settings file: an upgrade keeps the installed one whatever --port says.
    port="$(sed -n 's/^VIBEM_PORT=//p' "$etc/vibemachine.env" | head -n1)"
    port="${port:-3100}"
    # The first start of a new release may copy and migrate the database before the master listens.
    ok=0
    [ "$health_timeout" != 0 ] || ok=skipped
    waited=0
    while [ "$ok" = 0 ] && [ "$waited" -lt "$health_timeout" ]; do
      if "$node_bin" -e "fetch('http://127.0.0.1:$port/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
        ok=1
        break
      fi
      sleep 1
      waited=$((waited + 1))
    done
    if [ "$ok" = 0 ]; then
      why="the master did not become healthy in $health_timeout s"
      if [ "$mac" = 1 ]; then die "$why (tail $data/logs/vibemachine-master.log)"; fi
      die "$why (journalctl -u vibemachine-master)"
    fi
  fi
  if [ "${ok:-1}" = skipped ]; then
    echo "VibeMachine $version ($role) installed and started."
  else
    echo "VibeMachine $version ($role) installed and running."
  fi
elif [ "$mac" = 1 ]; then
  echo "VibeMachine $version ($role) installed (--no-start):"
  for u in $installed; do
    echo "  start it with: launchctl bootstrap $(mac_domain "$u") $unitdir/$(mac_label "$u").plist"
  done
else
  echo "VibeMachine $version ($role) installed. systemd is not running here (or --no-start):"
  for u in $installed; do echo "  start it with: systemctl enable --now $u   (unit in $unitdir/$u.service)"; done
fi
if [ "$mac" = 1 ] && [ "$uid" != 0 ]; then
  echo "The commands vibem, vibem-master and vibem-node are in $bin: add it to your PATH."
fi
# Where runs can go (VM-1665): Docker for a service user, or host runs for root services that allow them. On macOS
# the node runs host runs itself (VM-2167) and containers where a Docker VM is reachable.
if [ "$mac" = 1 ]; then
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    echo "Docker found: runs go into containers by default; runs with runtime host run directly on this Mac."
  else
    echo "note: no running Docker here: runs need runtime host (they run directly on this Mac, without container" \
      "isolation; see docs/INSTALL-NATIVE.md › macOS), or Docker Desktop, OrbStack or Colima for containers."
  fi
elif ! command -v docker >/dev/null 2>&1; then
  if [ "$user" != root ]; then
    echo "note: no Docker here: runs need Docker Engine (then re-run install.sh to add $user to the docker group);" \
      "host-runtime runs need --user root --allow-root-runs (weaker isolation)."
  elif [ "$allow_root_runs" = 0 ] && grep -qx 'VIBEM_HOST_RUNTIME=off' "$etc/vibemachine.env" "$etc/vibemachine-node.env" 2>/dev/null; then
    echo "note: no Docker here and host-runtime runs are off for root services: install Docker Engine, or re-run" \
      "install.sh with --allow-root-runs."
  elif [ "$role" != master ]; then
    echo "note: no Docker here: only runs with runtime host start (project setting runtime.dev, runtime.test," \
      "runtime.merge); their tools are installed on this machine itself, see docs/INSTALL-NATIVE.md."
  fi
fi
if [ "$master_role" = 1 ] && [ -z "$previous" ]; then
  # A new master (VM-1658): the address to open and its one-time setup code, not placeholders.
  [ -n "$port" ] || port="$(sed -n 's/^VIBEM_PORT=//p' "$etc/vibemachine.env" | head -n1)"
  port="${port:-3100}"
  # How the other machines on the network reach this one: its LAN address (never a container bridge's), else its host
  # name.
  if [ "$mac" = 1 ]; then addr="$(mac_lan_address)"; else addr="$(lan_address)"; fi
  [ -n "$addr" ] || addr="$(hostname 2>/dev/null || echo localhost)"
  code=""
  if [ "$start" = 1 ] && services_up; then
    # The master logs a fresh setup code on every start until the owner password is set.
    for _ in $(seq 10); do
      if [ "$mac" = 1 ]; then
        code="$(tail -n 300 "$data/logs/vibemachine-master.log" 2>/dev/null | sed -n 's/.*Setup code: \([A-Z0-9-]*\).*/\1/p' | tail -n1)"
      else
        code="$(journalctl -u vibemachine-master --no-pager -n 300 2>/dev/null | sed -n 's/.*Setup code: \([A-Z0-9-]*\).*/\1/p' | tail -n1)"
      fi
      [ -n "$code" ] && break
      sleep 1
    done
  fi
  echo "Open http://$addr:$port"
  if [ -n "$code" ]; then
    echo "and enter the setup code $code, then choose the owner password."
  elif [ "$mac" = 1 ]; then
    echo "The one-time setup code is in the master log: grep 'Setup code:' $data/logs/vibemachine-master.log"
  else
    echo "The one-time setup code is in the master log: journalctl -u vibemachine-master | grep 'Setup code:'"
  fi
fi
if [ "$master_role" = 1 ]; then
  # The repair commands for when the web UI is out of reach (VM-2880), as on its "Cannot reach the master" page. They
  # run as the service user: doctor compares the owner of the data with who runs it.
  as=""
  as_user=""
  if [ "$uid" = 0 ]; then
    as="sudo "
    if [ "$user" = root ]; then as_user="sudo "; else as_user="sudo -u $user "; fi
  fi
  echo "If the master does not answer:"
  if [ "$mac" = 1 ]; then
    echo "  read its log:         ${as}tail -n 100 $data/logs/vibemachine-master.log"
  else
    echo "  read its log:         ${as}journalctl -u vibemachine-master -n 100"
  fi
  echo "  check and repair it:  $as_user$bin/vibem-master doctor --fix"
fi
