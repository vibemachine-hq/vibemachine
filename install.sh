#!/bin/sh
# VibeMachine installer (tasks VM-1332, VM-1333): installs a master, or a node that joins one, with Docker Compose
# from the published images.
#
#   curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh
#   curl -fsSL …/install.sh | sh -s -- --version v0.5.2 --port 3100
#   curl -fsSL …/install.sh | sh -s -- --role node --version v0.5.2 --master https://<master>:3100 --token <join token>
#
# Options:
#   --role master|node  what to install (default master); the master's Nodes › Add node prints the node line
#   --version <tag>   release to install: vX.Y.Z (default: the latest stable release), vX.Y.Z-rc.N, a nightly
#                     X.Y.Z-nightly.YYYYMMDD[.N] or nightly (the newest nightly pre-release), or main / sha-<short>;
#                     a node takes its master's (the Add node line pins it)
#   --dir <path>      install directory (default /opt/vibemachine, a node /opt/vibemachine-node; on macOS
#                     ~/Library/VibeMachine and ~/Library/VibeMachine-node): compose files, .env, the node's data dir
#   --master <url>    node: the master's URL;  --token <t>: the join token;  --ca-sha256 <fp>: the master's CA pin;
#   --name <name>     node: its name on the master (default: the host name)
#   --port <port>     the master's port (default: the installed master's, else 3100)
#   --host <address>  the address browsers and run containers use to reach the master (default: the installed
#                     master's, else this machine's first LAN address)
#   --digest <sha256:…>  pin the master/node image to this digest of --version (the update the owner approved, VM-1393):
#                     refused (exit 3, nothing changed) when the tag points at another image now; a re-run of the same
#                     version keeps the pin, another version drops it
#   --from-source     clone the release with git and build the images on this machine instead of pulling them; a re-run
#                     stays with it until --published
#   --published       go back from --from-source to the published images
#   --native          install standalone as systemd services instead of containers (VM-1484, run it as root, e.g.
#                     `curl … | sudo sh -s -- --native`): downloads the release's bundle for this machine
#                     (vibemachine-<version>-linux-<arch>.tar.gz), checks its .sha256 and runs its own installer;
#                     --role master installs the master with its node (master+node), node a node. Runs go into Docker
#                     containers: Docker Engine is installed for that (apt docker.io) unless it is there or --no-docker
#                     (then runs need the host runtime: systemd units started by root services, weaker isolation,
#                     only with --user root --allow-root-runs). The services run as the system user vibemachine
#                     (VM-1665); --memory-max <size>, --user <user> and --allow-root-runs go to the bundle's installer;
#                     --uninstall [--purge] removes a native install. macOS (VM-2168): the darwin bundle
#                     (vibemachine-<version>-darwin-<arch>.tar.gz) as launchd services: without root LaunchAgents of
#                     your user (everything in ~/Library/VibeMachine-native), with sudo LaunchDaemons running as the
#                     hidden user vibemachine; Docker is never installed there (docs/INSTALL-NATIVE.md › macOS)
#   --update          update the install on this machine in place (VM-1485), Docker or native, master or node: found
#                     from what is installed (--dir or --native pick one). To --version, else the newest release of
#                     --channel stable (default) or prerelease (nightlies and release candidates too), never to an
#                     older one than installed (only --version vX.Y.Z goes back). Docker: the
#                     target image pinned by its digest, a master backup, the target release's install.sh, health
#                     check; a failure rolls back (a version that started: the backup is restored). Native: the bundle
#                     checked against its .sha256, then `vibem self-update` (backup, switch, restart, health check,
#                     rollback). A node never goes ahead of its master's version; already on the target = nothing to
#                     do. Exit 0 updated, 1 failed and the previous version runs, 2 failed, 3 refused (nothing changed).
#                     --force skips the master check and re-installs the same version
#   --no-start        only write the files (edit .env, then run install.sh again or docker compose up -d)
#   --dry-run         check this machine and print what would be installed where; writes and starts nothing
#   --uninstall       stop and remove the containers; data stays (--purge: also the data volumes and --dir)
#
# macOS (VM-2165): the same container install on Apple Silicon and Intel Macs with Docker Desktop, OrbStack or Colima
# (detected from the docker context; never installed by this script), as your user, no root: the linux/arm64 or
# linux/amd64 images run in that runtime's Linux VM. Docs: docs/INSTALL.md › macOS. --native installs launchd services
# from the darwin bundle instead (see --native).
#
# What it does: checks the machine (Linux or macOS, amd64/arm64, Docker 23+ with Compose 2.24+, the port, free disk), puts
# docker-compose.yml + docker-compose.release.yml of the release and a .env into --dir, pulls the images, starts the
# master (it is also the first node) and prints its URL and the one-time setup code; a node joins the master instead. It never installs Docker or other
# packages itself (--native installs Docker Engine for the runs, see above). Re-running it is safe: .env and data are kept, and so are the
# port, address, registry (VIBEM_REGISTRY), run image (VIBEM_RUN_IMAGE), extra compose files and --from-source of the
# install unless given again (an empty VIBEM_REGISTRY= or VIBEM_RUN_IMAGE= goes back to the default); --version moves
# the install to another release.
# Afterwards: cd <dir> && docker compose ps|logs|pull|up -d. Documentation: docs/INSTALL.md in the repo.
set -eu

# All of the script is one function, called on its last line (VM-2231): in `curl … | sh` the script itself is on stdin,
# so sh must have read all of it before a command runs that reads stdin too (`docker compose run` forwards it to the
# container). A download cut half-way runs nothing. Not indented: the tests pick functions out by their first column.
main() {

REPO=vibemachine-hq/vibemachine
# Where a release's files are (`<url>/download/<tag>/<file>`, file:// works in tests).
RELEASES_URL="${VIBEM_INSTALL_RELEASES_URL:-https://github.com/$REPO/releases}"
# Test hooks: where the compose files and the release list come from (file:// works), an extra compose file and the
# compose project name (a test must never touch a real `vibem` project on the same Docker).
RAW_URL="${VIBEM_INSTALL_RAW_URL:-https://raw.githubusercontent.com/$REPO}"
API_URL="${VIBEM_INSTALL_API_URL:-https://api.github.com/repos/$REPO}"
GIT_URL="${VIBEM_INSTALL_GIT_URL:-https://github.com/$REPO.git}"
PROJECT="${VIBEM_INSTALL_PROJECT:-}"
MIN_DOCKER=23
MIN_COMPOSE=2.24
MIN_DISK_GB="${VIBEM_INSTALL_MIN_DISK_GB:-5}"

role=master
version=""
digest=""
dir=""
master_url=""
join_token=""
ca_sha=""
node_name=""
port=""
host=""
from_source=0
published=0
no_start=0
uninstall=0
purge=0
native=0
no_docker=0
memory_max=""
svc_user=""
allow_root_runs=0
update=0
channel=""
force=0
dry_run=0
# The operating system (test hook VIBEM_INSTALL_OS: the macOS paths are tested on Linux with stand-in commands).
os="${VIBEM_INSTALL_OS:-$(uname -s)}"
mac=0
[ "$os" != Darwin ] || mac=1
# This user's id (test hook VIBEM_INSTALL_UID: a macOS LaunchDaemon install is tested on Linux without root).
my_uid="${VIBEM_INSTALL_UID:-$(id -u)}"
# A native macOS install without root is one of LaunchAgents in the user's Library (VM-2168).
mac_agent=0
[ "$mac" = 0 ] || [ "$my_uid" = 0 ] || mac_agent=1

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$*"; }
die() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}
need_value() { [ $# -ge 2 ] && [ -n "$2" ] || die "$1 needs a value"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --role) need_value "$@"; role="$2"; shift 2 ;;
    --version) need_value "$@"; version="$2"; shift 2 ;;
    --digest) need_value "$@"; digest="$2"; shift 2 ;;
    --master) need_value "$@"; master_url="$2"; shift 2 ;;
    --token) need_value "$@"; join_token="$2"; shift 2 ;;
    --ca-sha256) need_value "$@"; ca_sha="$2"; shift 2 ;;
    --name) need_value "$@"; node_name="$2"; shift 2 ;;
    --dir) need_value "$@"; dir="$2"; shift 2 ;;
    --port) need_value "$@"; port="$2"; shift 2 ;;
    --host) need_value "$@"; host="$2"; shift 2 ;;
    --from-source) from_source=1; shift ;;
    --published) published=1; shift ;;
    --native) native=1; shift ;;
    --no-docker) no_docker=1; shift ;;
    --memory-max) need_value "$@"; memory_max="$2"; shift 2 ;;
    --user) need_value "$@"; svc_user="$2"; shift 2 ;;
    --allow-root-runs) allow_root_runs=1; shift ;;
    --no-start) no_start=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    --update) update=1; shift ;;
    --channel) need_value "$@"; channel="$2"; shift 2 ;;
    --force) force=1; shift ;;
    -h | --help) sed -n '/^set -eu/q;2,$p' "$0" 2>/dev/null || say "see https://github.com/$REPO/blob/main/install.sh"; exit 0 ;;
    *) die "unknown option $1 (--help lists them)" ;;
  esac
done
case "$port" in *[!0-9]*) die "--port must be a number" ;; esac
dir_given="$dir"
# Default install directories: /opt on Linux; on macOS under the user's Library (VM-2165: no root, inside the home
# directory every Mac Docker runtime shares with its VM by default, no space in the path for the bind mounts).
if [ "$mac" = 1 ]; then
  [ -n "${HOME:-}" ] || die "HOME is not set"
  default_dirs="$HOME/Library/VibeMachine $HOME/Library/VibeMachine-node"
else
  default_dirs="/opt/vibemachine /opt/vibemachine-node"
fi
case "$role" in
  master) dir="${dir:-${default_dirs%% *}}"; PROJECT="${PROJECT:-vibem}" ;;
  node) dir="${dir:-${default_dirs#* }}"; PROJECT="${PROJECT:-vibem-node}" ;;
  *) die "--role is master or node" ;;
esac
if [ "$dry_run" = 1 ] && { [ "$uninstall" = 1 ] || [ "$update" = 1 ]; }; then
  die "--dry-run goes without --uninstall and --update"
fi
if [ "$mac" = 1 ]; then
  case "$dir" in *' '*) die "--dir must not contain spaces on macOS (Docker bind mounts of the node's data dir): $dir" ;; esac
fi
[ "$purge" = 0 ] || [ "$uninstall" = 1 ] || die "--purge goes with --uninstall"
case "$channel" in '' | stable | prerelease) ;; *) die "--channel is stable or prerelease" ;; esac
if [ "$update" = 1 ]; then
  [ "$uninstall" = 0 ] && [ -z "$digest" ] && [ "$no_start" = 0 ] ||
    die "--update goes without --uninstall, --digest (it pins the target's digest itself) and --no-start"
  [ -z "$version" ] || [ -z "$channel" ] || die "--update takes --version or --channel, not both"
else
  [ -z "$channel" ] && [ "$force" = 0 ] || die "--channel and --force go with --update"
fi
if [ -n "$digest" ]; then
  printf '%s' "$digest" | grep -Eqx 'sha256:[0-9a-f]{64}' || die "--digest is sha256:<64 hex digits>"
  [ "$from_source" = 0 ] || die "--digest pins a published image: not with --from-source"
fi

if [ "$published" = 1 ]; then
  [ "$from_source" = 0 ] || die "--published and --from-source exclude each other"
  [ "$native" = 0 ] && [ "$update" = 0 ] || die "--published goes without --native and --update"
fi

# Root for what needs it (the install directory under /opt), sudo otherwise.
SUDO=""
[ "$(id -u)" = 0 ] || SUDO=sudo
as_root() {
  if [ -z "$SUDO" ]; then "$@"; else
    command -v sudo >/dev/null 2>&1 || die "need root for: $* (run as root or install sudo)"
    sudo "$@"
  fi
}

fetch() { # fetch <url> <file>
  if command -v curl >/dev/null 2>&1; then curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then wget -qO "$2" "$1"
  else die "need curl or wget"; fi
}

# version_ge <a> <b>: a >= b for dotted numbers (23.0.1, 2.24).
version_ge() {
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -t. -k1,1n -k2,2n -k3,3n | head -n1)" = "$2" ]
}

# The newest release (`releases/latest`), or with `nightly` the newest nightly pre-release; empty when none is found.
release_tag() {
  t="$(mktemp)"
  if [ "$1" = prerelease ]; then
    # The newest release of any kind (GitHub lists them newest first): a nightly, a candidate or a release.
    fetch "$API_URL/releases" "$t" 2>/dev/null || true
    sed -n 's/.*"tag_name": *"\(v\{0,1\}[0-9][0-9.]*[^"]*\)".*/\1/p' "$t" | head -n1
  elif [ "$1" = nightly ]; then
    # VM-1476: no moving `nightly` git tag; GitHub lists releases newest first.
    fetch "$API_URL/releases" "$t" 2>/dev/null || true
    # A later pre-release of the same day is X.Y.Z-nightly.YYYYMMDD.N (VM-1949).
    sed -n 's/.*"tag_name": *"\([0-9][0-9.]*-nightly\.[0-9]\{8\}\(\.[1-9][0-9]*\)\{0,1\}\)".*/\1/p' "$t" | head -n1
  else
    fetch "$API_URL/releases/latest" "$t" 2>/dev/null || true
    sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' "$t" | head -n1
  fi
  rm -f "$t"
}

# ver_gt <a> <b>: version a is newer than b (X.Y.Z[-pre], a leading v ignored; a pre-release such as a nightly is older
# than its release; pre-releases of one version compare by semver's dot-separated parts, numbers as numbers:
# nightly.20261214 < nightly.20261214.1 < nightly.20261214.10 < nightly.20261215, VM-1949).
ver_gt() {
  awk -v a="${1#v}" -v b="${2#v}" '
    function core(s) { sub(/[-+].*/, "", s); return s }
    function pre(s) { sub(/[+].*/, "", s); return index(s, "-") ? substr(s, index(s, "-") + 1) : "" }
    function num(s) { return s ~ /^[0-9]+$/ }
    BEGIN {
      split(core(a), x, "."); split(core(b), y, ".")
      for (i = 1; i <= 3; i++) { if (x[i] + 0 > y[i] + 0) exit 0; if (x[i] + 0 < y[i] + 0) exit 1 }
      pa = pre(a); pb = pre(b)
      if (pa == pb) exit 1
      if (pa == "") exit 0
      if (pb == "") exit 1
      n = split(pa, p, "."); m = split(pb, q, ".")
      for (i = 1; i <= n && i <= m; i++) {
        if (p[i] == q[i]) continue
        if (num(p[i]) && num(q[i])) exit !(p[i] + 0 > q[i] + 0)
        if (num(p[i]) != num(q[i])) exit num(p[i])
        exit !(p[i] > q[i])
      }
      exit !(n > m)
    }'
}
is_semver() { printf '%s' "${1#v}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+([-+].*)?$'; }

# master_version <url> [<node binary>]: the version the master's public GET /api/v1/version names, empty when it does
# not answer. Only that public version is read, nothing is sent: the internal CA is not checked for it (the join pin
# guards the node's own connection).
master_version() {
  if [ -n "${2:-}" ] && [ -x "$2" ]; then
    NODE_TLS_REJECT_UNAUTHORIZED=0 "$2" -e "fetch(process.argv[1] + '/api/v1/version', { signal: AbortSignal.timeout(10000) })
      .then((r) => r.json()).then((b) => console.log(b.version ?? ''), () => {})" "${1%/}" 2>/dev/null || true
    return
  fi
  t="$(mktemp)"
  if command -v curl >/dev/null 2>&1; then curl -fsSk --max-time 10 "${1%/}/api/v1/version" -o "$t" 2>/dev/null || true
  elif command -v wget >/dev/null 2>&1; then wget -q --no-check-certificate -T 10 -O "$t" "${1%/}/api/v1/version" 2>/dev/null || true; fi
  sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' "$t" | head -n1
  rm -f "$t"
}
# check_master <url> [<node binary>]: a node never goes ahead of its master (--force skips the check).
check_master() {
  [ "$force" = 0 ] || return 0
  is_semver "$version" || { say "warning: $version is no release version: not compared with the master's"; return 0; }
  mv="$(master_version "$@")"
  [ -n "$mv" ] || die "cannot read the master's version at $1/api/v1/version (update the master first; --force skips the check)"
  if ver_gt "$version" "$mv"; then
    printf 'install.sh: the master at %s runs %s: a node never goes ahead of its master. Update the master first (or --version v%s). Nothing changed.\n' \
      "$1" "$mv" "${mv#v}" >&2
    exit 3
  fi
  say "Master at $1 runs $mv."
}

# get_bundle <prefix>: downloads $name.tar.gz of $version and its .sha256 into $work (next to <prefix>, not in /tmp:
# the bundle's installer and its Node.js run from there, and /tmp is often noexec) and checks it.
get_bundle() {
  step "Downloading $name"
  mkdir -p "$(dirname "$1")"
  work="$(mktemp -d "$(dirname "$1")/.vibemachine-install.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  fetch "$RELEASES_URL/download/$version/$name.tar.gz" "$work/$name.tar.gz" ||
    die "could not download $name.tar.gz of $version (releases before 0.5.1 have no bundles: pass --version)"
  fetch "$RELEASES_URL/download/$version/$name.tar.gz.sha256" "$work/$name.tar.gz.sha256" ||
    die "could not download $name.tar.gz.sha256 of $version"
  if command -v sha256sum >/dev/null 2>&1; then
    (cd "$work" && sha256sum -c "$name.tar.gz.sha256" >/dev/null) || die "$name.tar.gz does not match its checksum: refused"
  else
    # macOS before 15 has no sha256sum.
    (cd "$work" && shasum -a 256 -c "$name.tar.gz.sha256" >/dev/null) || die "$name.tar.gz does not match its checksum: refused"
  fi
  say "checksum ok"
}

# ── Update (VM-1485) ─────────────────────────────────────────────────────────
# Which install: --native, --dir, or what this machine has (a native install.conf, a Docker install's .env).
kind=""
if [ "$update" = 1 ]; then
  # A macOS LaunchAgent install keeps its settings in the user's Library (images/native/install.sh).
  if [ "$mac_agent" = 1 ]; then
    conf="${VIBEM_INSTALL_CONF:-$HOME/Library/VibeMachine-native/etc/install.conf}"
    if [ "$native" = 1 ] && [ ! -f "$conf" ] && [ -f /etc/vibemachine/install.conf ]; then
      die "the native install here runs as LaunchDaemons: update it with sudo (curl … | sudo sh -s -- --update --native)"
    fi
  else
    conf="${VIBEM_INSTALL_CONF:-/etc/vibemachine/install.conf}"
  fi
  if [ "$native" = 1 ]; then
    kind=native
  elif [ -n "$dir_given" ]; then
    kind=docker
  else
    [ ! -f "$conf" ] || kind=native
    for d in $default_dirs; do
      [ -f "$d/.env" ] || continue
      [ -z "$kind" ] || die "more than one install here ($([ "$kind" = native ] && echo "$conf" || echo "$dir/.env"), $d/.env): pass --native or --dir <dir>"
      kind=docker
      dir="$d"
    done
  fi
  # shellcheck disable=SC2086 # the two default directories, split on purpose
  [ -n "$kind" ] || die "no VibeMachine install found ($conf, $(printf '%s/.env, ' $default_dirs | sed 's/, $//')): pass --dir <dir> or --native"
  # The target picked here, not by the owner: it never goes back to an older version (VM-2390).
  picked=""
  if [ -z "$version" ]; then
    picked="${channel:-stable}"
    version="$(release_tag "${channel:-latest}")"
    [ -n "$version" ] || die "could not find the newest ${channel:-stable} release on GitHub; pass --version vX.Y.Z"
  elif [ "$version" = nightly ]; then
    picked=nightly
    version="$(release_tag nightly)"
    [ -n "$version" ] || die "could not find a nightly pre-release on GitHub; pass --version X.Y.Z-nightly.YYYYMMDD[.N]"
  fi
fi
# stay_on_newer <install>: ends an update whose picked target is older than $current. The older master would run on a
# database the newer one migrated, and its backup, which every update needs, refuses that one.
stay_on_newer() {
  [ -n "$picked" ] && is_semver "$current" && is_semver "$version" && ver_gt "$current" "$version" || return 0
  say "$1: $current is newer than the newest $picked release ($version): nothing to do."
  [ "$picked" != stable ] || say "--channel prerelease updates to the newest nightly or release candidate."
  say "--version $version goes back to it on purpose."
  exit 0
}
if [ "$kind" = native ]; then
  [ "$my_uid" = 0 ] || [ "$mac_agent" = 1 ] || die "a native install updates as root (curl … | sudo sh -s -- --update)"
  [ -f "$conf" ] || die "no native VibeMachine install here ($conf is missing)"
  cv() { sed -n "s/^$1=//p" "$conf" | head -n1; }
  nos="$(cv VIBEM_INSTALL_OS)"
  nos="${nos:-linux}"
  prefix="$(cv VIBEM_INSTALL_PREFIX)"
  current="$(cv VIBEM_INSTALL_VERSION)"
  nrole="$(cv VIBEM_INSTALL_ROLE)"
  arch="$(cv VIBEM_INSTALL_ARCH)"
  nbin="$(cv VIBEM_INSTALL_BIN)"
  [ -n "$prefix" ] && [ -n "$arch" ] && [ -x "${nbin:-/usr/local/bin}/vibem" ] || die "$conf does not describe a working install"
  case "$version" in
    v[0-9]*.[0-9]*.[0-9]* | [0-9]*.[0-9]*.[0-9]*-nightly.[0-9]*) ;;
    *) die "a native install updates to a release or a nightly (vX.Y.Z, X.Y.Z-nightly.YYYYMMDD[.N]), not $version" ;;
  esac
  stay_on_newer "VibeMachine $nrole (native, $nos/$arch)"
  say "VibeMachine $nrole (native, $nos/$arch): ${current:-?} → ${version#v}"
  if [ "${current#v}" = "${version#v}" ] && [ "$force" = 0 ]; then
    say "Already on ${version#v}: nothing to do."
    exit 0
  fi
  if [ "$nrole" = node ]; then
    ndata="$(cv VIBEM_INSTALL_DATA)"
    murl="$(sed -n 's/.*"master": *"\([^"]*\)".*/\1/p' "${ndata:-/var/lib/vibemachine}/node/node.json" 2>/dev/null | head -n1)"
    [ -n "$murl" ] || die "no master URL in ${ndata:-/var/lib/vibemachine}/node/node.json"
    check_master "$murl" "$prefix/current/node/bin/node"
  fi
  name="vibemachine-${version#v}-$nos-$arch"
  get_bundle "$prefix"
  sum="$(awk '{ print $1; exit }' "$work/$name.tar.gz.sha256")"
  step "Updating (vibem self-update: backup, switch, restart, health check, rollback on a failure)"
  set -- self-update --to "$work/$name.tar.gz" --sha256 "$sum"
  [ "$force" = 0 ] || set -- "$@" --force
  # Test hook: a shorter wait for health than self-update's 120 s.
  [ -z "${VIBEM_INSTALL_HEALTH_TIMEOUT:-}" ] || set -- "$@" --health-timeout "$VIBEM_INSTALL_HEALTH_TIMEOUT"
  rc=0
  "${nbin:-/usr/local/bin}/vibem" "$@" || rc=$?
  case "$rc" in
    0) say "Updated: ${current:-?} → ${version#v} (the previous release stays in $prefix/previous)." ;;
    *) say "The update to ${version#v} did not go through (exit $rc): see above; ${current:-the previous release} runs (vibem self-update rolls back a failed start)." ;;
  esac
  exit "$rc"
fi

# ── Native (VM-1484) ─────────────────────────────────────────────────────────
# The release's standalone bundle with its own installer (images/native/install.sh, docs/INSTALL-NATIVE.md).
if [ "$native" = 1 ]; then
  [ "$from_source" = 0 ] && [ -z "$digest" ] || die "--native installs a release bundle: not with --from-source or --digest"
  # The bundle installer's default prefix: /opt/vibemachine, a macOS LaunchAgent install's in the user's Library.
  if [ "$mac_agent" = 1 ]; then
    [ -n "${HOME:-}" ] || die "HOME is not set"
    default_prefix="$HOME/Library/VibeMachine-native/app"
  else
    [ "$my_uid" = 0 ] || die "--native installs system services: run it as root (curl … | sudo sh -s -- --native …)"
    default_prefix=/opt/vibemachine
  fi
  prefix="${VIBEM_INSTALL_NATIVE_PREFIX:-$default_prefix}"
  if [ "$uninstall" = 1 ]; then
    if [ ! -x "$prefix/current/install.sh" ] && [ "$mac_agent" = 1 ] && [ -x /opt/vibemachine/current/install.sh ]; then
      die "the native install here runs as LaunchDaemons: uninstall it with sudo"
    fi
    [ -x "$prefix/current/install.sh" ] || die "no native VibeMachine install in $prefix"
    set -- --uninstall
    [ "$purge" = 0 ] || set -- "$@" --purge
    [ "$prefix" = "$default_prefix" ] || set -- "$@" --prefix "$prefix"
    exec "$prefix/current/install.sh" "$@"
  fi
  step "Checking this machine"
  case "$os" in
    Linux) nos=linux ;;
    Darwin) nos=darwin ;;
    *) die "VibeMachine runs on Linux and macOS (this is $os)" ;;
  esac
  case "${VIBEM_INSTALL_MACHINE:-$(uname -m)}" in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) die "unsupported architecture $(uname -m): the bundles are built for amd64 and arm64" ;;
  esac
  if [ "$mac" = 1 ]; then
    if [ "$mac_agent" = 1 ]; then
      say "No root: launchd services of your user (LaunchAgents, everything in ~/Library/VibeMachine-native)."
    else
      say "Root: system launchd services (LaunchDaemons) running as ${svc_user:-the hidden user vibemachine}."
    fi
  else
    command -v systemctl >/dev/null 2>&1 || say "warning: no systemd here: the services are installed but not started"
  fi
  if [ -z "$version" ] || [ "$version" = nightly ]; then
    want="${version:-latest}"
    version="$(release_tag "$want")"
    [ -n "$version" ] || die "could not find the $want release on GitHub; pass --version vX.Y.Z"
  fi
  case "$version" in
    v[0-9]*.[0-9]*.[0-9]* | [0-9]*.[0-9]*.[0-9]*-nightly.[0-9]*) ;;
    *) die "--native installs a release or a nightly (vX.Y.Z, X.Y.Z-nightly.YYYYMMDD[.N]), not $version" ;;
  esac
  name="vibemachine-${version#v}-$nos-$arch"
  say "VibeMachine $version (native, $nos/$arch)"

  # Docker for the runs (isolation): there already, installed now, or the host runtime. On macOS it is never installed
  # here (the bundle's installer tells what runs can use).
  if [ "$mac" = 1 ]; then
    :
  elif command -v docker >/dev/null 2>&1; then
    say "Docker found: runs go into containers."
  elif [ "$no_docker" = 1 ]; then
    say "No Docker (--no-docker): runs need the host runtime (--user root --allow-root-runs; weaker isolation)."
  elif command -v apt-get >/dev/null 2>&1; then
    step "Installing Docker Engine for the runs (apt docker.io; --no-docker skips it)"
    if DEBIAN_FRONTEND=noninteractive apt-get update -q >/dev/null &&
      DEBIAN_FRONTEND=noninteractive apt-get install -y -q docker.io >/dev/null; then
      [ "$no_start" = 1 ] || systemctl enable --now docker >/dev/null 2>&1 || true
      say "Docker $(docker --version 2>/dev/null | sed 's/^Docker version //; s/,.*//'): runs go into containers."
    else
      say "warning: installing docker.io failed: runs need Docker, or the host runtime (--user root --allow-root-runs)."
    fi
  else
    say "No Docker and no apt-get: runs need Docker, or the host runtime (--user root --allow-root-runs)."
    say "For containers install Docker Engine (https://docs.docker.com/engine/install/) and run this installer again (it adds the service user to the docker group)."
  fi

  get_bundle "$prefix"
  tar -C "$work" -xzf "$work/$name.tar.gz"

  case "$role" in master) nrole="master+node" ;; *) nrole=node ;; esac
  set -- --role "$nrole"
  [ "$nrole" = node ] || set -- "$@" --port "${port:-3100}"
  [ -z "$svc_user" ] || set -- "$@" --user "$svc_user"
  [ "$allow_root_runs" = 0 ] || set -- "$@" --allow-root-runs
  [ -z "$memory_max" ] || set -- "$@" --memory-max "$memory_max"
  [ -z "$master_url" ] || set -- "$@" --master "$master_url"
  [ -z "$join_token" ] || set -- "$@" --token "$join_token"
  [ -z "$ca_sha" ] || set -- "$@" --ca-sha256 "$ca_sha"
  [ -z "$node_name" ] || set -- "$@" --name "$node_name"
  [ "$no_start" = 0 ] || set -- "$@" --no-start
  [ "$prefix" = "$default_prefix" ] || set -- "$@" --prefix "$prefix"
  step "Installing ($nrole)"
  sh "$work/$name/install.sh" "$@"
  exit 0
fi

# ── Docker ───────────────────────────────────────────────────────────────────
# macOS (VM-2165): Docker runs in a Linux VM of one of these apps; install.sh never installs one itself.
mac_docker_hint() {
  say "VibeMachine runs in Docker on macOS. Install and start one of these, then run the install line again:" >&2
  say "  Docker Desktop  https://docs.docker.com/desktop/setup/install/mac-install/" >&2
  say "  OrbStack        https://orbstack.dev  (or: brew install orbstack)" >&2
  say "  Colima          brew install colima docker docker-compose && colima start --memory 6 --cpu 4" >&2
  say "Make it start on login (Docker Desktop/OrbStack: their settings; Colima: brew services start colima)." >&2
}
docker_hint() {
  [ "$mac" = 0 ] || { mac_docker_hint; return; }
  id=""
  [ -r /etc/os-release ] && id="$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"')"
  # Each "or" follows a real first option (VM-2115: the example line had gone missing after "e.g.:").
  say "Install Docker Engine with the Compose plugin first, e.g.:" >&2
  say "  curl -fsSL https://get.docker.com | sh   # Docker's convenience script" >&2
  [ -n "$id" ] && say "  or follow https://docs.docker.com/engine/install/$id/" >&2
  say "  or use the standalone install: curl -fsSL https://github.com/$REPO/releases/latest/download/install.sh | sudo sh -s -- --native" >&2
  say "then add your user to the docker group (sudo usermod -aG docker \$USER, log in again) and re-run." >&2
}
docker_upgrade_hint() {
  if [ "$mac" = 1 ]; then
    say "Update Docker Desktop, OrbStack or Colima (brew upgrade colima docker docker-compose), then re-run this installer." >&2
    return
  fi
  id=""
  [ -r /etc/os-release ] && id="$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"')"
  say "Upgrade Docker Engine and its Compose plugin from Docker's official packages:" >&2
  [ -n "$id" ] && say "  https://docs.docker.com/engine/install/$id/" >&2
  say "  remove conflicting distro packages such as docker.io first, then re-run this installer." >&2
  say "Or use the standalone install: curl -fsSL https://github.com/$REPO/releases/latest/download/install.sh | sudo sh -s -- --native" >&2
}
DOCKER=docker
command -v docker >/dev/null 2>&1 || { docker_hint; die "Docker is not installed"; }
if [ "$mac" = 1 ] && ! docker info >/dev/null 2>&1; then
  # No sudo on a Mac: the Docker VM is not running (or the docker context points at a stopped one).
  mac_docker_hint
  ctx="$(docker context show 2>/dev/null || true)"
  die "cannot talk to Docker${ctx:+ (context $ctx)}: start Docker Desktop, OrbStack or Colima (colima start), or switch the context (docker context use <name>)"
fi
if ! docker info >/dev/null 2>&1; then
  # Not in the docker group: use sudo (asks for the password once) rather than failing.
  if [ -n "$SUDO" ] && command -v sudo >/dev/null 2>&1 && sudo docker info >/dev/null 2>&1; then
    DOCKER="sudo docker"
    say "Using sudo for docker (add your user to the docker group to avoid it)."
  else
    die "cannot talk to the Docker daemon (is it running? is your user in the docker group?)"
  fi
fi
compose() { (cd "$dir" && $DOCKER compose "$@"); }
# wait_healthy <container>: healthy = the master answers, or the node is connected to its master (the image's
# HEALTHCHECK). Fails with a message.
wait_healthy() {
  i=0
  while :; do
    state="$($DOCKER inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo gone)"
    [ "$state" != healthy ] || return 0
    case "$state" in
      exited | dead | gone | unhealthy)
        say "install.sh: the $role is $state (cd $dir && docker compose logs $role)" >&2
        return 1
        ;;
    esac
    i=$((i + 1))
    if [ "$i" -ge 90 ]; then
      say "install.sh: the $role did not become healthy in 3 minutes (cd $dir && docker compose logs $role)" >&2
      return 1
    fi
    sleep 2
  done
}

# mac_runtime: which Mac Docker runtime answers (VM-2165), from the docker context and the daemon's OS name.
mac_runtime() {
  _mr_ctx="$($DOCKER context show 2>/dev/null || true)"
  _mr_os="$($DOCKER info --format '{{.OperatingSystem}}' 2>/dev/null || true)"
  case "$_mr_os" in
    *"Docker Desktop"*) say "Docker Desktop" ;;
    *OrbStack* | *orbstack*) say OrbStack ;;
    *)
      case "$_mr_ctx" in
        colima*) say Colima ;;
        orbstack) say OrbStack ;;
        desktop-linux) say "Docker Desktop" ;;
        *) say "Docker (context ${_mr_ctx:-default}, ${_mr_os:-unknown OS})" ;;
      esac
      ;;
  esac
}

# ── Update of a Docker install (VM-1485) ─────────────────────────────────────
# The target release's install.sh on this install (pinned to the digest its tag has now), twice: first it only gets the
# files and images while the old version works on, then, after a master backup, it starts them. Until the container is
# replaced, a failure only puts .env and the compose files back; after that the old version is started again from those
# copies with the backup restored. Neither needs the network (VM-2389).
# The master's update notice shows this line with the release's tag (VM-1582: the master never updates itself).
if [ "$update" = 1 ]; then
  [ -f "$dir/.env" ] || die "no VibeMachine install in $dir (--dir points at another one)"
  envv() { sed -n "s/^$1=//p" "$dir/.env" | head -n1; }
  role="$(envv COMPOSE_PROFILES)"
  case "$role" in master | node) ;; *) die "$dir/.env names no role (COMPOSE_PROFILES=$role)" ;; esac
  PROJECT="$(envv COMPOSE_PROJECT_NAME)"
  current="$(envv VIBEM_INSTALL_VERSION)"
  # install.sh as the install's own user, project, registry, run image and extra compose files.
  SUDO_UID="$(envv VIBEM_UID)"
  SUDO_GID="$(envv VIBEM_GID)"
  export SUDO_UID="${SUDO_UID:-1000}" SUDO_GID="${SUDO_GID:-1000}" VIBEM_INSTALL_PROJECT="$PROJECT"
  reg="$(envv VIBEM_REGISTRY)"
  [ -z "$reg" ] || export VIBEM_REGISTRY="$reg"
  extra="$(envv COMPOSE_FILE | sed -e 's#^docker-compose.yml:docker-compose.release.yml:\{0,1\}##' -e 's#^src/docker-compose.yml:\{0,1\}##')"
  [ -z "$extra" ] || export VIBEM_INSTALL_EXTRA_COMPOSE="$extra"
  src=""
  [ "$(envv VIBEM_INSTALL_METHOD)" != install.sh-source ] || src=--from-source
  # A source install's run image is built per version: exported, the old one would win over the new .env.
  run="$(envv VIBEM_RUN_IMAGE)"
  [ -z "$run" ] || [ -n "$src" ] || export VIBEM_RUN_IMAGE="$run"
  # What runs decides, not only .env: an update cut off half-way leaves the new version in .env and the old one running.
  old_c="$(compose ps -aq "$role" 2>/dev/null | head -n1 || true)"
  drift=""
  if [ -n "$old_c" ]; then
    runs="$($DOCKER inspect -f '{{.Config.Image}}' "$old_c" 2>/dev/null || true)"
    wants="$(compose config --images "$role" 2>/dev/null || true)"
    if [ -n "$runs" ] && [ -n "$wants" ] && ! printf '%s\n' "$wants" | grep -qxF -- "$runs"; then
      r="${runs%@*}"
      # Only an image of this install's own name tells the version (not one the user set below the marker).
      case "$r" in
        "${reg:-ghcr.io/vibemachine-hq}/vibemachine:"* | vibemachine:*) drift="$runs"; current="${r##*:}" ;;
      esac
    fi
  fi
  set --
  [ "$role" != master ] || set -- --port "$(envv VIBEM_PORT)"
  stay_on_newer "VibeMachine $role (Docker, $dir)"
  say "VibeMachine $role (Docker, $dir): ${current:-?} → $version"
  [ -z "$drift" ] || say "$dir/.env names another version than the one that runs (an update that was cut off)."
  if [ "$current" = "$version" ] && [ -z "$drift" ] && [ "$force" = 0 ]; then
    say "Already on $version: nothing to do."
    exit 0
  fi
  [ "$role" != node ] || check_master "$(envv VIBEM_MASTER_URL)"

  # The target image, pinned to the digest its tag has now (a published image; a local one is not pinned).
  pin=""
  if [ -z "$src" ]; then
    tag="$(printf '%s' "$version" | tr -c 'A-Za-z0-9_.-' '-' | cut -c1-128)"
    case "$tag" in [.-]*) tag="$(printf 'v%s' "$tag" | cut -c1-128)" ;; esac
    image_name="${VIBEM_REGISTRY:-ghcr.io/vibemachine-hq}/vibemachine"
    step "Pulling $image_name:$tag"
    if ! $DOCKER pull -q "$image_name:$tag" >/dev/null 2>&1; then
      $DOCKER image inspect "$image_name:$tag" >/dev/null 2>&1 || {
        printf 'install.sh: could not pull %s: nothing changed\n' "$image_name:$tag" >&2
        exit 3
      }
      say "Not in the registry: the local $image_name:$tag is used."
    fi
    new_digest="$($DOCKER image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image_name:$tag" |
      sed -n "s#^$image_name@##p" | head -n1)"
    if [ -n "$new_digest" ]; then pin="$new_digest"; say "Pinned to $pin."; else say "No registry digest (a local image): not pinned."; fi
  fi

  if [ "$role" = master ]; then
    old_c="$(compose ps -q master 2>/dev/null || true)"
    [ -n "$old_c" ] || die "the master is not running: start it first (cd $dir && docker compose up -d), then update"
  fi
  was_running="$($DOCKER inspect -f '{{.State.Running}}' "$old_c" 2>/dev/null || true)"

  # The way back: copies of what the new install.sh rewrites (the images of the old version are on this machine).
  utmp="$(mktemp -d)"
  for f in .env docker-compose.yml docker-compose.release.yml; do
    [ ! -f "$dir/$f" ] || cp -p "$dir/$f" "$utmp/$f"
  done
  src_head=""
  [ -z "$src" ] || src_head="$(git -C "$dir/src" rev-parse HEAD 2>/dev/null || true)"
  if [ -n "$drift" ]; then
    # .env already names a version that never started: the copy names the one that runs.
    d=""
    case "$drift" in *@*) d="${drift#*@}" ;; esac
    awk -v v="$current" -v d="$d" -v img="$drift" '
      /^# --- your settings below/ { below = 1 }
      !below && /^VIBEM_(INSTALL_DIGEST|IMAGE)=/ { next }
      !below && /^VIBEM_INSTALL_VERSION=/ { print "VIBEM_INSTALL_VERSION=" v; next }
      !below && /^VIBEM_TAG=/ {
        print "VIBEM_TAG=" v
        if (d != "") { print "VIBEM_INSTALL_DIGEST=" d; print "VIBEM_IMAGE=" img }
        next
      }
      !below && /^VIBEM_RUN_IMAGE=vibemachine-run:/ { print "VIBEM_RUN_IMAGE=vibemachine-run:" v; next }
      { print }' "$dir/.env" >"$utmp/.env"
  fi
  put_back() {
    for f in .env docker-compose.yml docker-compose.release.yml; do
      [ -f "$utmp/$f" ] || continue
      # Next to the target first: a full disk must not leave half a file.
      cp -p "$utmp/$f" "$dir/$f.tmp" && mv "$dir/$f.tmp" "$dir/$f" || return 1
    done
    [ -z "$src_head" ] || git -C "$dir/src" checkout -q "$src_head"
  }
  # The new version took the old container's place (compose removes the old one before it starts the new one).
  replaced() { [ -z "$old_c" ] || ! $DOCKER inspect "$old_c" >/dev/null 2>&1; }
  # Every way out before the new version starts leaves the old files, also Ctrl-C. phase: get | start | "" (settled).
  phase="get"
  # shellcheck disable=SC2329 # the EXIT trap
  update_exit() {
    if [ "$phase" = get ] || { [ "$phase" = start ] && ! replaced; }; then
      put_back || say "could not put the files of ${current:-the previous version} back into $dir" >&2
    fi
    rm -rf "$utmp"
  }
  trap update_exit EXIT
  trap 'exit 130' HUP INT TERM

  installer() { # installer [args]: install.sh of the target release on this install
    f="$utmp/install.sh"
    [ -s "$f" ] || fetch "$RAW_URL/$version/install.sh" "$f" || {
      rm -f "$f"
      say "could not download install.sh of $version from $RAW_URL" >&2
      return 1
    }
    # shellcheck disable=SC2086 # empty or one option
    sh "$f" --dir "$dir" --role "$role" --version "$version" $src ${pin:+--digest "$pin"} "$@"
  }
  # update_failed <exit code>: ends an update whose new version never started; the old one keeps its data.
  update_failed() {
    if [ "$1" = 3 ]; then
      say "Refused: $image_name:$tag is not $pin any more (it moved during the update); nothing changed." >&2
    else
      say "" >&2
      say "The update to $version failed (exit $1)." >&2
    fi
    put_back || { say "could not put the files of ${current:-the previous version} back into $dir" >&2; exit 2; }
    if [ "$was_running" = true ] && [ "$($DOCKER inspect -f '{{.State.Running}}' "$old_c" 2>/dev/null || true)" = false ]; then
      # Stopped for the switch, which then did not happen: it goes on with the data it has.
      start_old || exit 2
    fi
    [ "$1" != 3 ] || exit 3
    say "$version never started: ${current:-the previous version} stays, with all its data. Run the same command again to retry." >&2
    exit 1
  }
  start_old() {
    compose up -d --no-build --remove-orphans && o="$(compose ps -q "$role")" && [ -n "$o" ] && wait_healthy "$o" && return 0
    say "${current:-the previous version} did not start again: see above${backup:+; the backup: $backup}" >&2
    return 1
  }

  backup=""
  # Files and images first: the old version works on meanwhile, and the backup after it is fresh. (A release from
  # before VM-2389 only writes its files here and gets the images below.)
  step "Getting $version"
  rc=0
  VIBEM_INSTALL_PREPARE=1 installer "$@" --no-start || rc=$?
  unset VIBEM_INSTALL_PREPARE
  [ "$rc" = 0 ] || update_failed "$rc"
  if [ "$role" = master ]; then
    step "Backing up the master"
    backup="$($DOCKER exec "$old_c" vibem-master backup | tail -n1)" || die "the master backup failed: nothing changed"
    [ -n "$backup" ] || die "the master backup printed no path: nothing changed"
    say "Backup: $backup (in the master's data volume)"
  fi

  step "Updating to $version"
  phase=start
  rc=0
  installer "$@" || rc=$?
  if [ "$rc" = 0 ]; then
    phase=""
    say ""
    say "Updated: ${current:-?} → $version.${backup:+ The backup from before: $backup.}"
    exit 0
  fi
  replaced || update_failed "$rc"
  phase=""
  say "" >&2
  say "The update to $version failed (exit $rc)." >&2
  # The same version installed again (--force): there is no other one to go back to.
  [ "$current" != "$version" ] || [ -n "$drift" ] || exit 2
  step "Rolling back to ${current:-the previous version}"
  put_back || { say "the rollback failed: see above${backup:+; the backup: $backup}" >&2; exit 2; }
  if [ -n "$backup" ]; then
    say "Restoring $backup"
    compose stop master >/dev/null 2>&1 || true
    compose run --rm --no-deps -T master vibem-master restore "$backup" --force ||
      { say "restoring the backup failed: see above (the backup: $backup)" >&2; exit 2; }
  fi
  start_old || exit 2
  say "Rolled back: ${current:-the previous version} runs again${backup:+ with the backup from before the update restored}."
  exit 1
fi

# ── Uninstall ────────────────────────────────────────────────────────────────
if [ "$uninstall" = 1 ]; then
  [ -f "$dir/.env" ] || die "no VibeMachine install in $dir (--dir points at another one)"
  step "Stopping VibeMachine in $dir"
  if [ "$purge" = 1 ]; then compose down -v --remove-orphans; else compose down --remove-orphans; fi
  if [ "$purge" = 1 ]; then
    rm -rf "$dir" 2>/dev/null || as_root rm -rf "$dir"
    say "Removed $dir and the data volumes."
  else
    say "Containers removed; data kept (the ${PROJECT}_* volumes and $dir). --uninstall --purge removes them."
  fi
  say "Run containers a node left behind: docker ps -a --filter label=vibem.managed=true"
  exit 0
fi

# ── Checks ───────────────────────────────────────────────────────────────────
step "Checking this machine"
case "$os" in
  Linux) machine="$(uname -m)" ;;
  # The images run in the Docker VM: its architecture decides (a shell under Rosetta says x86_64 on Apple Silicon).
  Darwin) machine="$($DOCKER info --format '{{.Architecture}}' 2>/dev/null || true)"; machine="${machine:-$(uname -m)}" ;;
  *) die "VibeMachine runs on Linux or macOS (this is $os)" ;;
esac
case "$machine" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "unsupported architecture $machine: the images are built for amd64 and arm64" ;;
esac
dv="$($DOCKER version --format '{{.Server.Version}}' 2>/dev/null || true)"
[ -n "$dv" ] || die "cannot read the Docker version"
if ! version_ge "${dv%%[-+]*}" "$MIN_DOCKER"; then
  docker_upgrade_hint
  die "Docker $dv is too old: $MIN_DOCKER or newer is needed"
fi
cv="$($DOCKER compose version --short 2>/dev/null || true)"
if [ -z "$cv" ] && [ "$mac" = 1 ]; then
  say "Docker Compose is missing: Docker Desktop and OrbStack bring it; with Colima: brew install docker-compose and" >&2
  say "  add \"cliPluginsExtraDirs\": [\"$(brew --prefix 2>/dev/null || echo /opt/homebrew)/lib/docker/cli-plugins\"] to ~/.docker/config.json" >&2
  die "the Docker Compose plugin (docker compose) is missing"
fi
[ -n "$cv" ] || { docker_hint; die "the Docker Compose plugin (docker compose) is missing"; }
if ! version_ge "${cv#v}" "$MIN_COMPOSE"; then
  docker_upgrade_hint
  die "Docker Compose $cv is too old: $MIN_COMPOSE or newer is needed"
fi
if [ "$mac" = 1 ]; then
  # The node's capacity is the Docker VM's memory and CPUs (os.totalmem()/cpus() in its container), not the Mac's.
  runtime="$(mac_runtime)"
  vm_mem="$($DOCKER info --format '{{.MemTotal}}' 2>/dev/null || true)"
  case "$vm_mem" in '' | *[!0-9]*) vm_mb="" ;; *) vm_mb=$((vm_mem / 1048576)) ;; esac
  vm_cpus="$($DOCKER info --format '{{.NCPU}}' 2>/dev/null || true)"
  say "macOS ($(sw_vers -productVersion 2>/dev/null || echo '?')), $runtime: linux/$arch VM with ${vm_mb:-?} MiB and ${vm_cpus:-?} CPUs, Docker $dv, Compose ${cv#v}"
  if [ -n "$vm_mb" ] && [ "$vm_mb" -lt 3800 ]; then
    say "warning: the Docker VM has ${vm_mb} MiB: the master and one run need about 4 GB, parallel runs more. Raise it in"
    say "  Docker Desktop: Settings › Resources; OrbStack: Settings › System › Memory limit; Colima: colima stop && colima start --memory 6"
  fi
else
  say "linux/$arch, Docker $dv, Compose ${cv#v}"
fi

port_busy() {
  if [ "$mac" = 1 ]; then
    lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  elif command -v ss >/dev/null 2>&1; then
    ss -ltnH 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$1\$"
  else
    hex="$(printf '%04X' "$1")"
    cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v p=":$hex" '$4 == "0A" && substr($2, length($2) - 4) == p { f = 1 } END { exit !f }'
  fi
}
installed=0
[ -f "$dir/.env" ] && installed=1
running=""
[ "$installed" = 1 ] && running="$(compose ps -q "$role" 2>/dev/null || true)"
# What the last install wrote to .env (above the marker: the user's own lines stay theirs) is this one's default
# (VM-2238): a re-run changes only what it is told to.
old() { if [ -f "$dir/.env" ]; then sed -n -e '/^# --- your settings below/q' -e "s/^$1=//p" "$dir/.env" | head -n1; fi; }
old_port="$(old VIBEM_PORT)"
port="${port:-${old_port:-3100}}"
case "$port" in *[!0-9]*) die "VIBEM_PORT in $dir/.env is no number: pass --port" ;; esac
if [ "$(old VIBEM_INSTALL_METHOD)" = install.sh-source ]; then
  # --digest pins a published image. The run image of a source install is its own build: not kept for published ones.
  [ "$published" = 1 ] || [ -n "$digest" ] || from_source=1
else
  VIBEM_RUN_IMAGE="${VIBEM_RUN_IMAGE-$(old VIBEM_RUN_IMAGE)}"
fi
VIBEM_REGISTRY="${VIBEM_REGISTRY-$(old VIBEM_REGISTRY)}"
VIBEM_INSTALL_EXTRA_COMPOSE="${VIBEM_INSTALL_EXTRA_COMPOSE-$(old COMPOSE_FILE |
  sed -e 's#^docker-compose.yml:docker-compose.release.yml:\{0,1\}##' -e 's#^src/docker-compose.yml:\{0,1\}##')}"
# A running master holds its own port; another one must be free.
if [ "$role" = master ] && { [ -z "$running" ] || [ "$port" != "${old_port:-3100}" ]; } && port_busy "$port"; then
  die "port $port is in use: free it or pick another with --port"
fi

parent="$dir"
while [ ! -d "$parent" ]; do parent="$(dirname "$parent")"; done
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
# The Mac's LAN address (VM-2165): the default route's interface (Wi-Fi or Ethernet), else en0 or en1.
mac_lan_address() {
  _ml_if="$(route -n get default 2>/dev/null | awk '/interface:/ { print $2; exit }')"
  for _ml_i in $_ml_if en0 en1; do
    _ml_a="$(ipconfig getifaddr "$_ml_i" 2>/dev/null || true)"
    [ -z "$_ml_a" ] || { printf '%s' "$_ml_a"; return; }
  done
}
free_gb() { df -Pk "$1" 2>/dev/null | awk 'NR == 2 { printf "%d", $4 / 1048576 }'; }
root_dir="$($DOCKER info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
for d in "$parent" ${root_dir:+"$root_dir"}; do
  [ -d "$d" ] || continue
  gb="$(free_gb "$d")"
  [ -z "$gb" ] && continue
  [ "$gb" -ge "$MIN_DISK_GB" ] || die "only ${gb} GB free on $d: at least $MIN_DISK_GB GB are needed for the images"
  [ "$gb" -ge 15 ] || say "warning: ${gb} GB free on $d; runs and their images need more over time (15 GB+)"
done

# ── Version ──────────────────────────────────────────────────────────────────
if [ -z "$version" ] && [ "$installed" = 1 ]; then
  version="$(sed -n 's/^VIBEM_INSTALL_VERSION=//p' "$dir/.env")"
fi
if [ -z "$version" ]; then
  version="$(release_tag latest)"
  [ -n "$version" ] || die "could not find the latest release on GitHub; pass --version vX.Y.Z (or main)"
fi
if [ "$version" = nightly ]; then
  version="$(release_tag nightly)"
  [ -n "$version" ] || die "could not find a nightly pre-release on GitHub; pass --version X.Y.Z-nightly.YYYYMMDD[.N]"
fi
say "VibeMachine $version"
# The image tag of the version (VM-1403): a branch like feature/x is no Docker tag; [A-Za-z0-9_.-] only, at most 128,
# not starting with . or -. The version itself stays as given (git, the raw URL, VIBEM_INSTALL_VERSION).
tag="$(printf '%s' "$version" | tr -c 'A-Za-z0-9_.-' '-' | cut -c1-128)"
case "$tag" in [.-]*) tag="$(printf 'v%s' "$tag" | cut -c1-128)" ;; esac

# The host's own address and node name (VM-2165: macOS has neither `ip` nor `hostname -I`).
this_address() { if [ "$mac" = 1 ]; then mac_lan_address; else lan_address; fi; }
this_name() {
  if [ "$mac" = 1 ]; then scutil --get LocalHostName 2>/dev/null || hostname -s 2>/dev/null || echo node
  else hostname 2>/dev/null || echo node; fi
}

# ── Dry run ──────────────────────────────────────────────────────────────────
# What a real run would do with these options; nothing is written, pulled or started.
if [ "$dry_run" = 1 ]; then
  step "Dry run: nothing is written, pulled or started"
  say "role:       $role (compose project $PROJECT)"
  if [ "$installed" = 1 ]; then say "directory:  $dir (installed: a re-run keeps .env and the data)"; else say "directory:  $dir (new)"; fi
  if [ "$from_source" = 1 ]; then say "images:     built here from $GIT_URL at $version"
  else say "image:      ${VIBEM_REGISTRY:-ghcr.io/vibemachine-hq}/vibemachine:$tag${digest:+@$digest} (linux/$arch)"; fi
  if [ "$role" = master ]; then
    dh="${host:-$(old VIBEM_PUBLIC_HOSTS)}"
    dh="${dh:-$(this_address)}"
    [ -n "$dh" ] || die "could not find this machine's LAN address: pass --host <address>"
    say "master URL: http://$dh:$port"
  else
    dm="${master_url:-$(old VIBEM_MASTER_URL)}"
    [ -n "$dm" ] || die "a node needs --master <url> (Nodes › Add node on the master prints the line)"
    [ -n "$join_token" ] || [ "$installed" = 1 ] || die "a node needs --token <join token> (Nodes › Add node on the master)"
    dn="${node_name:-$(old VIBEM_NODE_NAME)}"
    say "node:       ${dn:-$(this_name)}, joins $dm"
  fi
  say "Run it again without --dry-run to install."
  exit 0
fi

# ── Digest pin (VM-1393) ─────────────────────────────────────────────────────
image_name="${VIBEM_REGISTRY:-ghcr.io/vibemachine-hq}/vibemachine"
if [ -n "$digest" ]; then
  # The tag must still be the approved image (VIBEM_INSTALL_VERIFY_DIGEST=0: a rollback to a reference that ran).
  if [ "${VIBEM_INSTALL_VERIFY_DIGEST:-1}" != 0 ]; then
    step "Checking that $image_name:$tag is $digest"
    $DOCKER pull -q "$image_name:$tag" >/dev/null || die "could not pull $image_name:$tag"
    if ! $DOCKER image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image_name:$tag" |
      grep -qx "$image_name@$digest"; then
      printf 'install.sh: %s now points at another image than %s: refused, nothing changed\n' \
        "$image_name:$tag" "$digest" >&2
      exit 3
    fi
  fi
elif [ "$installed" = 1 ] && [ "$from_source" = 0 ] &&
  [ "$version" = "$(sed -n 's/^VIBEM_INSTALL_VERSION=//p' "$dir/.env")" ]; then
  # A re-run of the same version keeps its pin; another version drops it.
  digest="$(sed -n 's/^VIBEM_INSTALL_DIGEST=//p' "$dir/.env" | head -n1)"
fi

# ── Files ────────────────────────────────────────────────────────────────────
step "Preparing $dir"
uid="${SUDO_UID:-$(id -u)}"
gid="${SUDO_GID:-$(id -g)}"
# Never run the master as root: as root without sudo, use the image's own user.
[ "$uid" != 0 ] || { uid=1000; gid=1000; }
mkdir -p "$dir" 2>/dev/null || as_root mkdir -p "$dir"
[ -w "$dir" ] || as_root chown "$(id -u):$(id -g)" "$dir"
node_data="$dir/node"
mkdir -p "$node_data"
chmod 700 "$node_data"
[ "$(id -u)" != 0 ] || chown "$uid:$gid" "$node_data"

if [ "$from_source" = 1 ]; then
  command -v git >/dev/null 2>&1 || die "--from-source needs git"
  if [ -d "$dir/src/.git" ]; then
    git -C "$dir/src" fetch --depth 1 origin "$version"
    git -C "$dir/src" checkout -q FETCH_HEAD
  else
    git clone -q --depth 1 --branch "$version" "$GIT_URL" "$dir/src"
  fi
  compose_file="src/docker-compose.yml"
  run_image="vibemachine-run:$tag"
else
  for f in docker-compose.yml docker-compose.release.yml; do
    fetch "$RAW_URL/$version/$f" "$dir/$f.tmp" || die "could not download $f of $version"
    mv "$dir/$f.tmp" "$dir/$f"
  done
  compose_file="docker-compose.yml:docker-compose.release.yml"
  # Empty = the release's run image (docker-compose.release.yml); an explicit VIBEM_RUN_IMAGE is kept in .env.
  run_image="${VIBEM_RUN_IMAGE:-}"
fi
[ -z "${VIBEM_INSTALL_EXTRA_COMPOSE:-}" ] || compose_file="$compose_file:$VIBEM_INSTALL_EXTRA_COMPOSE"

if [ "$role" = node ]; then
  # The join values of a first install; a re-run keeps them (the node joined already: its token is in its volume). A new
  # --token makes the container join again (VM-2465, images/vibemachine/entrypoint.sh).
  master_url="${master_url:-$(old VIBEM_MASTER_URL)}"
  join_token="${join_token:-$(old VIBEM_JOIN_TOKEN)}"
  ca_sha="${ca_sha:-$(old VIBEM_JOIN_CA_SHA256)}"
  node_name="${node_name:-$(old VIBEM_NODE_NAME)}"
  node_name="${node_name:-$(this_name)}"
  [ -n "$master_url" ] || die "a node needs --master <url> (Nodes › Add node on the master prints the line)"
  [ -n "$join_token" ] || [ "$installed" = 1 ] || die "a node needs --token <join token> (Nodes › Add node on the master)"
fi
if [ -z "$host" ]; then host="$(old VIBEM_PUBLIC_HOSTS)"; fi
if [ "$role" = master ] && [ -z "$host" ]; then
  host="$(this_address)"
  [ -n "$host" ] || die "could not find this machine's LAN address: pass --host <address>"
  say "Master address: $host (pass --host <address> for another one)"
fi

# .env: everything compose needs, rewritten on every run from the values above (settings of the running master live
# in its database, not here). Lines below the marker are yours and are kept.
keep=""
[ -f "$dir/.env" ] && keep="$(sed -n '/^# --- your settings below/,$p' "$dir/.env" | sed 1d)"
{
  say "# VibeMachine install (written by install.sh; edit below the marker, re-run install.sh to apply)."
  say "COMPOSE_PROJECT_NAME=$PROJECT"
  say "COMPOSE_FILE=$compose_file"
  say "COMPOSE_PROFILES=$role"
  say "VIBEM_INSTALL_METHOD=$([ "$from_source" = 1 ] && echo install.sh-source || echo install.sh)"
  say "VIBEM_INSTALL_KIND=compose"
  say "VIBEM_INSTALL_DIR=$dir"
  say "VIBEM_INSTALL_VERSION=$version"
  say "VIBEM_TAG=$tag"
  if [ -n "$digest" ]; then
    say "VIBEM_INSTALL_DIGEST=$digest"
    say "VIBEM_IMAGE=$image_name:$tag@$digest"
  fi
  [ -z "${VIBEM_REGISTRY:-}" ] || say "VIBEM_REGISTRY=$VIBEM_REGISTRY"
  [ -z "$run_image" ] || say "VIBEM_RUN_IMAGE=$run_image"
  say "VIBEM_UID=$uid"
  say "VIBEM_GID=$gid"
  say "VIBEM_DOCKER_GID=$(stat -c %g /var/run/docker.sock 2>/dev/null || echo 0)"
  say "VIBEM_NODE_DATA_DIR=$node_data"
  if [ "$role" = master ]; then
    say "VIBEM_PORT=$port"
    say "VIBEM_PUBLIC_HOSTS=$host"
    say "VIBEM_RUN_MASTER_URL=http://$host:$port"
  else
    say "VIBEM_MASTER_URL=$master_url"
    say "VIBEM_JOIN_TOKEN=$join_token"
    say "VIBEM_JOIN_CA_SHA256=$ca_sha"
    say "VIBEM_NODE_NAME=$node_name"
  fi
  say "# --- your settings below (kept by install.sh) ---"
  [ -z "$keep" ] || say "$keep"
} >"$dir/.env.tmp"
mv "$dir/.env.tmp" "$dir/.env"
chmod 600 "$dir/.env"

# With VIBEM_INSTALL_PREPARE=1 (--update, VM-2389) --no-start also gets the images, then stops.
prepare=0
[ "$no_start" = 0 ] || [ "${VIBEM_INSTALL_PREPARE:-0}" != 1 ] || prepare=1
if [ "$no_start" = 1 ] && [ "$prepare" = 0 ]; then
  say "Files written to $dir (--no-start): edit $dir/.env below the marker, then run install.sh again."
  exit 0
fi

# ── Images and start ─────────────────────────────────────────────────────────
# Memory for a build (VM-1392): the smallest of this machine's RAM, its cgroup limit (a VM or container) and what the
# Docker daemon reports, in MiB; empty when none is readable.
build_mem_mb() {
  {
    awk '/^MemTotal:/ { printf "%d\n", $2 / 1024 }' /proc/meminfo 2>/dev/null
    for f in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
      v="$(cat "$f" 2>/dev/null || true)"
      case "$v" in '' | max | *[!0-9]*) ;; *) echo $((v / 1048576)) ;; esac
    done
    v="$($DOCKER info --format '{{.MemTotal}}' 2>/dev/null || true)"
    case "$v" in '' | *[!0-9]*) ;; *) echo $((v / 1048576)) ;; esac
  } | awk '$1 > 0 && (m == "" || $1 < m) { m = $1 } END { if (m != "") print m }'
}
build_failed() {
  die "building the images failed (exit $1). If the log above says 'Killed', 'exit code: 137' or 'out of memory', \
this machine ran out of memory while building: it needs about 3 GB free for the build (${mem_mb:-?} MiB found). \
Install the published images instead (--published), add swap, or build on a larger machine."
}
if [ "$from_source" = 1 ]; then
  step "Building the images (this takes a while)"
  mem_mb="$(build_mem_mb)"
  # Below ~6 GB two packages building at once (master's tsc ~1.7 GB next to the web build) get OOM-killed: one at a
  # time with a fixed Node heap, like scripts/image-build.sh inside runs. VIBEM_BUILD_CONCURRENCY/_NODE_OPTIONS win.
  if [ -n "$mem_mb" ] && [ "$mem_mb" -lt 6144 ]; then
    export VIBEM_BUILD_CONCURRENCY="${VIBEM_BUILD_CONCURRENCY:-1}"
    export VIBEM_BUILD_NODE_OPTIONS="${VIBEM_BUILD_NODE_OPTIONS:---max-old-space-size=1792}"
    # Master's type check alone outgrew that heap (VM-1933): the released tree was checked, so the build only emits.
    export VIBEM_BUILD_NOCHECK="${VIBEM_BUILD_NOCHECK:-1}"
    say "${mem_mb} MiB of memory: building one package at a time (VIBEM_BUILD_CONCURRENCY=$VIBEM_BUILD_CONCURRENCY)"
    [ "$mem_mb" -ge 2900 ] || say "warning: building needs about 3 GB of memory; this may fail (add swap or install the published images)"
  fi
  rc=0
  $DOCKER build -t "$run_image" -t vibemachine-run:latest -f "$dir/src/images/vibemachine-run/Dockerfile" "$dir/src" || rc=$?
  [ "$rc" = 0 ] || build_failed "$rc"
  compose build "$role" || build_failed "$?"
else
  step "Pulling the images of $version"
  compose pull
fi
if [ "$prepare" = 1 ]; then
  say "The files and images of $version are here."
  exit 0
fi
# macOS (VM-2165): the socket the containers get is the Docker VM's, whose group the Mac cannot stat: ask a container.
if [ "$mac" = 1 ]; then
  # shellcheck disable=SC2016 # the inner script runs in the container
  sg="$(compose run --rm --no-deps -T --user 0:0 --entrypoint sh "$role" -c 'stat -c %g /var/run/docker.sock' 2>/dev/null | tr -d '\r' | tail -n1 || true)"
  case "$sg" in
    '' | *[!0-9]*) say "warning: could not read the group of the Docker socket in the VM: the $role may not reach Docker" ;;
    *)
      sed "s/^VIBEM_DOCKER_GID=.*/VIBEM_DOCKER_GID=$sg/" "$dir/.env" >"$dir/.env.tmp" && mv "$dir/.env.tmp" "$dir/.env" && chmod 600 "$dir/.env"
      ;;
  esac
fi
# The data volume belongs to the container's user (the image's default user is 1000).
if [ "$uid" != 1000 ]; then
  # shellcheck disable=SC2016 # the inner script expands $1 in the container
  cid="$(compose run -d --no-deps -T --user 0:0 --entrypoint sh "$role" -c \
    '[ "$(stat -c %u:%g /data)" = "$1" ] || chown -R "$1" /data; [ -e /data/.owner ] || { echo "$1" >/data/.owner && chown "$1" /data/.owner; }' \
    sh "$uid:$gid")"
  [ "$($DOCKER wait "$cid")" = 0 ] || die "could not hand the data volume to $uid:$gid"
  $DOCKER rm "$cid" >/dev/null 2>&1 || true
fi

step "Starting VibeMachine"
compose up -d --no-build --remove-orphans
main="$(compose ps -q "$role")"
[ -n "$main" ] || die "the $role container did not start (cd $dir && docker compose logs $role)"
wait_healthy "$main" || exit 1

# macOS (VM-2165): the containers restart with the Docker VM (restart: unless-stopped); the VM and the Mac must stay up.
mac_notes() {
  [ "$mac" = 1 ] || return 0
  say ""
  case "$runtime" in "Docker Desktop" | OrbStack | Colima) rt="$runtime" ;; *) rt="your Docker runtime" ;; esac
  say "On this Mac: make $rt start on login (the containers restart with it), and keep the Mac awake while runs"
  say "work: System Settings › Energy (or Battery › Options) › Prevent automatic sleeping, or run caffeinate -s."
}
if [ "$role" = node ]; then
  say ""
  say "VibeMachine node $node_name ($version) is connected to $master_url: it shows up on the master's Nodes page."
  say "Manage it with: cd $dir && docker compose ps | logs -f node"
  mac_notes
  exit 0
fi
master="$main"

# Setup still pending? Asked inside the container (the port may be firewalled from here); the master logs a fresh
# setup code on every start until the owner password is set.
pending="$($DOCKER exec "$master" node -e "fetch('http://127.0.0.1:3100/api/v1/auth/me').then((r) => r.json()).then((b) => console.log(b.setup_required))" 2>/dev/null || echo unknown)"
code=""
[ "$pending" = false ] || code="$(compose logs master 2>/dev/null | sed -n 's/.*Setup code: \([A-Z0-9-]*\).*/\1/p' | tail -n1)"
say ""
say "VibeMachine $version is running: http://$host:$port"
if [ -n "$code" ]; then
  say "Open it, enter the setup code $code and choose the owner password."
else
  say "Sign in with the owner password (setup was done before)."
fi
say "Manage it with: cd $dir && docker compose ps | logs -f master | pull && docker compose up -d"
mac_notes
# The repair commands for when the web UI is out of reach (VM-2880), as on its "Cannot reach the master" page.
say ""
say "If the master does not answer:"
say "  read its log:         cd $dir && docker compose logs --tail 100 master"
say "  check and repair it:  cd $dir && docker compose run --rm --no-deps master vibem-master doctor --fix"
}

# Nothing here asks on stdin (sudo asks on the terminal), so no command gets it.
main "$@" </dev/null
