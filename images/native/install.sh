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
#                                        (--purge also removes the --user system user install.sh created)
#
# Layout: the app in <prefix>/releases/<version> with <prefix>/current pointing at it (the previous release is kept
# for a rollback), data in <data>/master and <data>/node, settings in <etc>/vibemachine.env (master) and
# <etc>/vibemachine-node.env (node) — written once, kept on upgrades — the commands vibem, vibem-master and vibem-node
# in <bin>, and the units vibemachine-master.service / vibemachine-node.service. Running a newer bundle's install.sh
# upgrades in place (same options as the first install; the role is read from the existing settings) and restarts
# the units. The bundle carries its own Node.js 22; git, which it needs, is installed with the system's package
# manager when missing (apt-get, dnf, yum, zypper, apk, pacman; else the install stops naming the command, VM-1849).
# --memory-max caps each unit (systemd MemoryMax: 1536M, 2G, 50%, infinity; default 1G for the master, 512M for a
# node; kept on upgrades).
#
# Service user (VM-1665): a new install runs its services as the system user vibemachine (created here, put in the
# docker group when Docker is installed); root is needed only for this script. An upgrade keeps the install's user;
# --user <user> on an upgrade moves it to that user (its data is chowned). --user root installs run no host-runtime
# sessions (VIBEM_HOST_RUNTIME=off in the settings) unless --allow-root-runs: with root services and no Docker, runs
# would be systemd units started by a root process on this machine.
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
prefix=/opt/vibemachine
data=/var/lib/vibemachine
etc=/etc/vibemachine
bin=/usr/local/bin
unitdir=/etc/systemd/system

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
    --prefix) need "$@"; prefix="$2"; shift 2 ;;
    --data) need "$@"; data="$2"; shift 2 ;;
    --etc) need "$@"; etc="$2"; shift 2 ;;
    --bin) need "$@"; bin="$2"; shift 2 ;;
    --systemd-dir) need "$@"; unitdir="$2"; shift 2 ;;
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
systemd_up() { command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; }
units="vibemachine-master vibemachine-node"

if [ "$uninstall" = 1 ]; then
  # A service user this install created goes with --purge (VM-670); a user that existed before is never removed.
  created_user=""
  if [ -f "$etc/install.conf" ] && [ "$(sed -n 's/^VIBEM_INSTALL_USER_CREATED=//p' "$etc/install.conf" | head -n1)" = 1 ]; then
    created_user="$(sed -n 's/^VIBEM_INSTALL_USER=//p' "$etc/install.conf" | head -n1)"
  fi
  for u in $units; do
    if systemd_up && [ -f "$unitdir/$u.service" ]; then
      systemctl disable --now "$u.service" >/dev/null 2>&1 || true
    fi
    rm -f "$unitdir/$u.service"
  done
  if systemd_up; then systemctl daemon-reload || true; fi
  for c in vibem vibem-master vibem-node; do
    # Only our own wrappers.
    if [ -f "$bin/$c" ] && grep -q 'VibeMachine native install' "$bin/$c" 2>/dev/null; then rm -f "$bin/$c"; fi
  done
  rm -rf "$prefix"
  rm -f "$etc/install.conf"
  if [ "$purge" = 1 ]; then
    rm -rf "$data" "$etc"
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
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) arch="$(uname -m)" ;;
esac
[ "$bundle_arch" = "$arch" ] || die "this bundle is for linux/$bundle_arch, this machine is linux/$arch"
"$here/node/bin/node" --version >/dev/null 2>&1 || die "the bundled Node.js does not run here (glibc too old?)"
case "$port" in *[!0-9]* | '') die "--port must be a number" ;; esac
if [ -n "$memory_max" ] && ! printf '%s' "$memory_max" | grep -Eqx '[0-9]+[KMGT]?|[0-9]+%|infinity'; then
  die "--memory-max takes a systemd size (1536M, 2G, 50%) or infinity"
fi
if [ "$(id -u)" != 0 ]; then
  for d in "$prefix" "$data" "$etc" "$bin"; do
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
if ! command -v git >/dev/null 2>&1; then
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
  if [ -n "$git_cmd" ] && [ "$(id -u)" = 0 ]; then
    echo "git is missing (VibeMachine's git provider and the runs' clones need it): installing it ($git_cmd)"
    git_install >/dev/null 2>&1 || true
  fi
  command -v git >/dev/null 2>&1 ||
    die "git is missing and could not be installed: run ${git_cmd:-your package manager's install of git} as root, then this installer again"
  echo "installed $(git --version)"
fi

# ── Service user ────────────────────────────────────────────────────────────
# An upgrade keeps the user of this install unless --user says otherwise: its install.conf, else the unit of its own
# role (another role's unit in the same unit dir must not decide it: a node install flipped to root, VM-20).
prev_user=""
prev_created=0
if [ -f "$etc/install.conf" ]; then
  prev_user="$(sed -n 's/^VIBEM_INSTALL_USER=//p' "$etc/install.conf" | head -n1)"
  [ "$(sed -n 's/^VIBEM_INSTALL_USER_CREATED=//p' "$etc/install.conf" | head -n1)" = 1 ] && prev_created=1
  # An upgrade keeps an explicit --memory-max of an earlier install (VM-672).
  if [ -z "$memory_max" ]; then memory_max="$(sed -n 's/^VIBEM_INSTALL_MEMORY_MAX=//p' "$etc/install.conf" | head -n1)"; fi
fi
if [ -z "$user" ]; then user="$prev_user"; fi
if [ -z "$user" ]; then
  case "$role" in node) own=vibemachine-node ;; *) own=vibemachine-master ;; esac
  if [ -f "$unitdir/$own.service" ]; then user="$(sed -n 's/^User=//p' "$unitdir/$own.service" | head -n1)"; fi
  # A new install (VM-1665): the system user vibemachine, not root.
  user="${user:-vibemachine}"
fi
if [ "$user" != root ] && ! id "$user" >/dev/null 2>&1; then
  if command -v useradd >/dev/null 2>&1; then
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
if [ "$user" != root ] && grep -q '^docker:' /etc/group 2>/dev/null && ! id -nG "$user" | tr ' ' '\n' | grep -qx docker; then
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
ln -sfn "releases/$version" "$prefix/.current.new"
mv -T "$prefix/.current.new" "$prefix/current"
if [ -n "$previous" ] && [ "$previous" != "$release" ] && [ "$previous" != "releases/$version" ]; then
  ln -sfn "$previous" "$prefix/.previous.new"
  mv -T "$prefix/.previous.new" "$prefix/previous"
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
    chown "root:$group" "$etc/vibemachine.env" 2>/dev/null || true
    chmod 0640 "$etc/vibemachine.env"
  fi
  if ! grep -q '^VIBEM_INSTALL_KIND=' "$etc/vibemachine.env"; then
    echo 'VIBEM_INSTALL_KIND=native' >>"$etc/vibemachine.env"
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
HOME=$data/node
$host_runtime_line
EOF
    umask 022
    chown "root:$group" "$etc/vibemachine-node.env" 2>/dev/null || true
    chmod 0640 "$etc/vibemachine-node.env"
  fi
fi

# --allow-root-runs on an upgrade lifts the line an earlier root install wrote (VM-1665).
if [ "$allow_root_runs" = 1 ]; then
  for f in "$etc/vibemachine.env" "$etc/vibemachine-node.env"; do
    if [ -f "$f" ] && grep -qx 'VIBEM_HOST_RUNTIME=off' "$f"; then
      sed -i -e '/^# Root services start no host-runtime runs/d' -e '/^VIBEM_HOST_RUNTIME=off$/d' "$f"
    fi
  done
fi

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
EOF
chmod 0644 "$etc/install.conf"

# ── Commands ────────────────────────────────────────────────────────────────
mkdir -p "$bin"
wrapper() {
  # wrapper <name> <env file or -> <script> [<VAR=value> exported]
  {
    echo '#!/bin/sh'
    echo "# VibeMachine native install ($2): $1"
    if [ "$2" != - ]; then echo "if [ -r '$2' ]; then set -a; . '$2'; set +a; fi"; fi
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
if [ "$node_role" = 1 ] && [ ! -f "$data/node/node.json" ]; then
  set -- join --master "$master_url"
  if [ -n "$ca_sha" ]; then set -- "$@" --ca-sha256 "$ca_sha"; fi
  if [ -n "$node_name" ]; then set -- "$@" --name "$node_name"; fi
  if [ "$user" = root ]; then
    VIBEM_JOIN_TOKEN="$join_token" "$bin/vibem-node" "$@"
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
installed=""
if [ "$master_role" = 1 ]; then
  unit vibemachine-master "VibeMachine master ($role)" "$etc/vibemachine.env" "$app/master/dist/main.js" 1G "$master_env"
  installed="vibemachine-master"
fi
if [ "$node_role" = 1 ]; then
  unit vibemachine-node "VibeMachine node" "$etc/vibemachine-node.env" "$node_entry run" 512M "$run_env"
  installed="$installed vibemachine-node"
fi

# The run image before the services start (VM-1848): the first tool installs and logins need it at once. Like the
# compose install's pull; a failed pull is not fatal (runs pull a published run image themselves).
if [ "$start" = 1 ] && [ -n "$run_image" ] && command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 &&
  ! docker image inspect "$run_image" >/dev/null 2>&1; then
  echo "pulling the run image $run_image (about 1 GB: runs, tool installs and logins start from it)"
  docker pull -q "$run_image" >/dev/null 2>&1 ||
    echo "note: could not pull $run_image now; pull it later with: docker pull $run_image"
fi

if [ "$start" = 1 ] && systemd_up; then
  systemctl daemon-reload
  for u in $installed; do
    systemctl enable "$u.service" >/dev/null 2>&1
    # restart: starts a new install, restarts an upgraded one on the new release.
    systemctl restart "$u.service"
  done
  if [ "$master_role" = 1 ]; then
    # The port of the settings file: an upgrade keeps the installed one whatever --port says.
    port="$(sed -n 's/^VIBEM_PORT=//p' "$etc/vibemachine.env" | head -n1)"
    port="${port:-3100}"
    ok=0
    for _ in $(seq 60); do
      if "$node_bin" -e "fetch('http://127.0.0.1:$port/api/v1/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"; then
        ok=1
        break
      fi
      sleep 1
    done
    [ "$ok" = 1 ] || die "the master did not become healthy (journalctl -u vibemachine-master)"
  fi
  echo "VibeMachine $version ($role) installed and running."
else
  echo "VibeMachine $version ($role) installed. systemd is not running here (or --no-start):"
  for u in $installed; do echo "  start it with: systemctl enable --now $u   (unit in $unitdir/$u.service)"; done
fi
# Where runs can go (VM-1665): Docker for a service user, or host runs for root services that allow them.
if ! command -v docker >/dev/null 2>&1; then
  if [ "$user" != root ]; then
    echo "note: no Docker here: runs need Docker Engine (then re-run install.sh to add $user to the docker group);" \
      "host-runtime runs need --user root --allow-root-runs (weaker isolation)."
  elif [ "$allow_root_runs" = 0 ] && grep -qx 'VIBEM_HOST_RUNTIME=off' "$etc/vibemachine.env" "$etc/vibemachine-node.env" 2>/dev/null; then
    echo "note: no Docker here and host-runtime runs are off for root services: install Docker Engine, or re-run" \
      "install.sh with --allow-root-runs."
  fi
fi
if [ "$master_role" = 1 ] && [ -z "$previous" ]; then
  # A new master (VM-1658): the address to open and its one-time setup code, not placeholders.
  port="${port:-$(sed -n 's/^VIBEM_PORT=//p' "$etc/vibemachine.env" | head -n1)}"
  port="${port:-3100}"
  # How the other machines on the network reach this one: its LAN address (never a container bridge's), else its host
  # name.
  addr="$(lan_address)"
  [ -n "$addr" ] || addr="$(hostname 2>/dev/null || echo localhost)"
  code=""
  if [ "$start" = 1 ] && systemd_up; then
    # The master logs a fresh setup code on every start until the owner password is set.
    for _ in $(seq 10); do
      code="$(journalctl -u vibemachine-master --no-pager -n 300 2>/dev/null | sed -n 's/.*Setup code: \([A-Z0-9-]*\).*/\1/p' | tail -n1)"
      [ -n "$code" ] && break
      sleep 1
    done
  fi
  echo "Open http://$addr:$port"
  if [ -n "$code" ]; then
    echo "and enter the setup code $code, then choose the owner password."
  else
    echo "The one-time setup code is in the master log: journalctl -u vibemachine-master | grep 'Setup code:'"
  fi
fi
