#!/bin/sh
# VibeMachine installer (tasks VM-1332, VM-1333): installs a master, or a node that joins one, with Docker Compose
# from the published images.
#
#   curl -fsSL https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh | sh
#   curl -fsSL …/install.sh | sh -s -- --version v0.5.0 --port 3100
#   curl -fsSL …/install.sh | sh -s -- --role node --version v0.5.0 --master https://<master>:3100 --token <join token>
#
# Options:
#   --role master|node  what to install (default master); the master's Nodes › Add node prints the node line
#   --version <tag>   release to install: vX.Y.Z (default: the latest stable release), vX.Y.Z-rc.N, a nightly
#                     X.Y.Z-nightly.YYYYMMDD or nightly (the newest nightly pre-release), or main / sha-<short>;
#                     a node takes its master's (the Add node line pins it)
#   --dir <path>      install directory (default /opt/vibemachine, a node /opt/vibemachine-node): compose files,
#                     .env, the node's data dir
#   --master <url>    node: the master's URL;  --token <t>: the join token;  --ca-sha256 <fp>: the master's CA pin;
#   --name <name>     node: its name on the master (default: the host name)
#   --port <port>     the master's port (default 3100)
#   --host <address>  the address browsers and run containers use to reach the master (default: this machine's
#                     first LAN address)
#   --digest <sha256:…>  pin the master/node image to this digest of --version (the update the owner approved, VM-1393):
#                     refused (exit 3, nothing changed) when the tag points at another image now; a re-run of the same
#                     version keeps the pin, another version drops it
#   --from-source     clone the release with git and build the images on this machine instead of pulling them
#   --native          install standalone as systemd services instead of containers (VM-1484, run it as root, e.g.
#                     `curl … | sudo sh -s -- --native`): downloads the release's bundle for this machine
#                     (vibemachine-<version>-linux-<arch>.tar.gz), checks its .sha256 and runs its own installer;
#                     --role master installs the master with its node (master+node), node a node. Runs go into Docker
#                     containers: Docker Engine is installed for that (apt docker.io) unless it is there or --no-docker
#                     (then runs use the host runtime, systemd units: weaker isolation). --memory-max <size> and
#                     --user <user> go to the bundle's installer; --uninstall [--purge] removes a native install
#   --no-start        only write the files (edit .env, then run install.sh again or docker compose up -d)
#   --uninstall       stop and remove the containers; data stays (--purge: also the data volumes and --dir)
#
# What it does: checks the machine (Linux, amd64/arm64, Docker 23+ with Compose 2.24+, the port, free disk), puts
# docker-compose.yml + docker-compose.release.yml of the release and a .env into --dir, pulls the images, starts the
# master (it is also the first node) and prints its URL and the one-time setup code; a node joins the master instead. It never installs Docker or other
# packages itself. Re-running it is safe: .env and data are kept; --version moves the install to another release.
# Afterwards: cd <dir> && docker compose ps|logs|pull|up -d. Documentation: docs/INSTALL.md in the repo.
set -eu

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
port=3100
host=""
from_source=0
no_start=0
uninstall=0
purge=0
native=0
no_docker=0
memory_max=""
svc_user=""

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
    --native) native=1; shift ;;
    --no-docker) no_docker=1; shift ;;
    --memory-max) need_value "$@"; memory_max="$2"; shift 2 ;;
    --user) need_value "$@"; svc_user="$2"; shift 2 ;;
    --no-start) no_start=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    --purge) purge=1; shift ;;
    -h | --help) sed -n '/^set -eu/q;2,$p' "$0" 2>/dev/null || say "see https://github.com/$REPO/blob/main/install.sh"; exit 0 ;;
    *) die "unknown option $1 (--help lists them)" ;;
  esac
done
case "$port" in '' | *[!0-9]*) die "--port must be a number" ;; esac
case "$role" in
  master) dir="${dir:-/opt/vibemachine}"; PROJECT="${PROJECT:-vibem}" ;;
  node) dir="${dir:-/opt/vibemachine-node}"; PROJECT="${PROJECT:-vibem-node}" ;;
  *) die "--role is master or node" ;;
esac
[ "$purge" = 0 ] || [ "$uninstall" = 1 ] || die "--purge goes with --uninstall"
if [ -n "$digest" ]; then
  printf '%s' "$digest" | grep -Eqx 'sha256:[0-9a-f]{64}' || die "--digest is sha256:<64 hex digits>"
  [ "$from_source" = 0 ] || die "--digest pins a published image: not with --from-source"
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
  if [ "$1" = nightly ]; then
    # VM-1476: no moving `nightly` git tag; GitHub lists releases newest first.
    fetch "$API_URL/releases" "$t" 2>/dev/null || true
    sed -n 's/.*"tag_name": *"\([0-9][0-9.]*-nightly\.[0-9]\{8\}\)".*/\1/p' "$t" | head -n1
  else
    fetch "$API_URL/releases/latest" "$t" 2>/dev/null || true
    sed -n 's/.*"tag_name": *"\([^"]*\)".*/\1/p' "$t" | head -n1
  fi
  rm -f "$t"
}

# ── Native (VM-1484) ─────────────────────────────────────────────────────────
# The release's standalone bundle with its own installer (images/native/install.sh, docs/INSTALL-NATIVE.md).
if [ "$native" = 1 ]; then
  [ "$from_source" = 0 ] && [ -z "$digest" ] || die "--native installs a release bundle: not with --from-source or --digest"
  [ "$(id -u)" = 0 ] || die "--native installs system services: run it as root (curl … | sudo sh -s -- --native …)"
  prefix="${VIBEM_INSTALL_NATIVE_PREFIX:-/opt/vibemachine}"
  if [ "$uninstall" = 1 ]; then
    [ -x "$prefix/current/install.sh" ] || die "no native VibeMachine install in $prefix"
    set -- --uninstall
    [ "$purge" = 0 ] || set -- "$@" --purge
    [ "$prefix" = /opt/vibemachine ] || set -- "$@" --prefix "$prefix"
    exec "$prefix/current/install.sh" "$@"
  fi
  step "Checking this machine"
  [ "$(uname -s)" = Linux ] || die "VibeMachine runs on Linux (this is $(uname -s))"
  case "$(uname -m)" in
    x86_64 | amd64) arch=amd64 ;;
    aarch64 | arm64) arch=arm64 ;;
    *) die "unsupported architecture $(uname -m): the bundles are built for amd64 and arm64" ;;
  esac
  command -v systemctl >/dev/null 2>&1 || say "warning: no systemd here: the services are installed but not started"
  if [ -z "$version" ] || [ "$version" = nightly ]; then
    want="${version:-latest}"
    version="$(release_tag "$want")"
    [ -n "$version" ] || die "could not find the $want release on GitHub; pass --version vX.Y.Z"
  fi
  case "$version" in
    v[0-9]*.[0-9]*.[0-9]* | [0-9]*.[0-9]*.[0-9]*-nightly.[0-9]*) ;;
    *) die "--native installs a release or a nightly (vX.Y.Z, X.Y.Z-nightly.YYYYMMDD), not $version" ;;
  esac
  name="vibemachine-${version#v}-linux-$arch"
  say "VibeMachine $version (native, linux/$arch)"

  # Docker for the runs (isolation): there already, installed now, or the host runtime.
  if command -v docker >/dev/null 2>&1; then
    say "Docker found: runs go into containers."
  elif [ "$no_docker" = 1 ]; then
    say "No Docker (--no-docker): runs use the host runtime (systemd units, weaker isolation than containers)."
  elif command -v apt-get >/dev/null 2>&1; then
    step "Installing Docker Engine for the runs (apt docker.io; --no-docker skips it)"
    if DEBIAN_FRONTEND=noninteractive apt-get update -q >/dev/null &&
      DEBIAN_FRONTEND=noninteractive apt-get install -y -q docker.io >/dev/null; then
      [ "$no_start" = 1 ] || systemctl enable --now docker >/dev/null 2>&1 || true
      say "Docker $(docker --version 2>/dev/null | sed 's/^Docker version //; s/,.*//'): runs go into containers."
    else
      say "warning: installing docker.io failed: runs use the host runtime (systemd units, weaker isolation)."
    fi
  else
    say "No Docker and no apt-get: runs use the host runtime (systemd units, weaker isolation)."
    say "For containers install Docker Engine (https://docs.docker.com/engine/install/) and restart vibemachine-node."
  fi

  step "Downloading $name"
  # Next to the prefix, not in /tmp: the bundle's installer and its Node.js run from here, and /tmp is often noexec.
  mkdir -p "$(dirname "$prefix")"
  work="$(mktemp -d "$(dirname "$prefix")/.vibemachine-install.XXXXXX")"
  trap 'rm -rf "$work"' EXIT
  fetch "$RELEASES_URL/download/$version/$name.tar.gz" "$work/$name.tar.gz" ||
    die "could not download $name.tar.gz of $version (releases before 0.5.1 have no bundles: pass --version)"
  fetch "$RELEASES_URL/download/$version/$name.tar.gz.sha256" "$work/$name.tar.gz.sha256" ||
    die "could not download $name.tar.gz.sha256 of $version"
  (cd "$work" && sha256sum -c "$name.tar.gz.sha256" >/dev/null) || die "$name.tar.gz does not match its checksum: refused"
  tar -C "$work" -xzf "$work/$name.tar.gz"
  say "checksum ok"

  case "$role" in master) nrole="master+node" ;; *) nrole=node ;; esac
  set -- --role "$nrole"
  [ "$nrole" = node ] || set -- "$@" --port "$port"
  [ -z "$svc_user" ] || set -- "$@" --user "$svc_user"
  [ -z "$memory_max" ] || set -- "$@" --memory-max "$memory_max"
  [ -z "$master_url" ] || set -- "$@" --master "$master_url"
  [ -z "$join_token" ] || set -- "$@" --token "$join_token"
  [ -z "$ca_sha" ] || set -- "$@" --ca-sha256 "$ca_sha"
  [ -z "$node_name" ] || set -- "$@" --name "$node_name"
  [ "$no_start" = 0 ] || set -- "$@" --no-start
  [ "$prefix" = /opt/vibemachine ] || set -- "$@" --prefix "$prefix"
  step "Installing ($nrole)"
  sh "$work/$name/install.sh" "$@"
  exit 0
fi

# ── Docker ───────────────────────────────────────────────────────────────────
docker_hint() {
  id=""
  [ -r /etc/os-release ] && id="$(sed -n 's/^ID=//p' /etc/os-release | tr -d '"')"
  say "Install Docker Engine with the Compose plugin first, e.g.:" >&2
  say "  curl -fsSL https://get.docker.com | sh        # Docker's convenience script" >&2
  [ -n "$id" ] && say "  or follow https://docs.docker.com/engine/install/$id/" >&2
  say "then add your user to the docker group (sudo usermod -aG docker \$USER, log in again) and re-run." >&2
}
DOCKER=docker
command -v docker >/dev/null 2>&1 || { docker_hint; die "Docker is not installed"; }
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
[ "$(uname -s)" = Linux ] || die "VibeMachine runs on Linux (this is $(uname -s))"
case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  *) die "unsupported architecture $(uname -m): the images are built for amd64 and arm64" ;;
esac
dv="$($DOCKER version --format '{{.Server.Version}}' 2>/dev/null || true)"
[ -n "$dv" ] || die "cannot read the Docker version"
version_ge "${dv%%[-+]*}" "$MIN_DOCKER" || die "Docker $dv is too old: $MIN_DOCKER or newer is needed"
cv="$($DOCKER compose version --short 2>/dev/null || true)"
[ -n "$cv" ] || { docker_hint; die "the Docker Compose plugin (docker compose) is missing"; }
version_ge "${cv#v}" "$MIN_COMPOSE" || die "Docker Compose $cv is too old: $MIN_COMPOSE or newer is needed"
say "linux/$arch, Docker $dv, Compose ${cv#v}"

port_busy() {
  if command -v ss >/dev/null 2>&1; then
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
if [ "$role" = master ] && [ -z "$running" ] && port_busy "$port"; then
  die "port $port is in use: free it or pick another with --port"
fi

parent="$dir"
while [ ! -d "$parent" ]; do parent="$(dirname "$parent")"; done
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
  [ -n "$version" ] || die "could not find a nightly pre-release on GitHub; pass --version X.Y.Z-nightly.YYYYMMDD"
fi
say "VibeMachine $version"
# The image tag of the version (VM-1403): a branch like feature/x is no Docker tag; [A-Za-z0-9_.-] only, at most 128,
# not starting with . or -. The version itself stays as given (git, the raw URL, VIBEM_INSTALL_VERSION).
tag="$(printf '%s' "$version" | tr -c 'A-Za-z0-9_.-' '-' | cut -c1-128)"
case "$tag" in [.-]*) tag="$(printf 'v%s' "$tag" | cut -c1-128)" ;; esac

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

old() { if [ -f "$dir/.env" ]; then sed -n "s/^$1=//p" "$dir/.env" | head -n1; fi; }
if [ "$role" = node ]; then
  # The join values of a first install; a re-run keeps them (the node joined already: its token is in its volume).
  master_url="${master_url:-$(old VIBEM_MASTER_URL)}"
  join_token="${join_token:-$(old VIBEM_JOIN_TOKEN)}"
  ca_sha="${ca_sha:-$(old VIBEM_JOIN_CA_SHA256)}"
  node_name="${node_name:-$(old VIBEM_NODE_NAME)}"
  node_name="${node_name:-$(hostname 2>/dev/null || echo node)}"
  [ -n "$master_url" ] || die "a node needs --master <url> (Nodes › Add node on the master prints the line)"
  [ -n "$join_token" ] || [ "$installed" = 1 ] || die "a node needs --token <join token> (Nodes › Add node on the master)"
fi
if [ -z "$host" ]; then host="$(old VIBEM_PUBLIC_HOSTS)"; fi
if [ "$role" = master ] && [ -z "$host" ]; then
  # The source address of the default route (VM-1396), else the first of `hostname -I` that is no container bridge's
  # (docker0, br-*, veth*, …: its order is not guaranteed).
  host="$(ip -4 route get 192.0.2.1 2>/dev/null | sed -n 's/.* src \([^ ]*\).*/\1/p' | head -n1)"
  if [ -z "$host" ]; then
    bridges="$(ip -4 -o addr show 2>/dev/null |
      awk '$2 ~ /^(docker|br-|veth|virbr|cni|flannel|podman|lxcbr|lxdbr)/ { sub(/\/.*/, "", $4); print $4 }')"
    for a in $(hostname -I 2>/dev/null); do
      case "$a" in *:* | 172.17.0.1) continue ;; esac
      printf '%s\n' "$bridges" | grep -qxF "$a" && continue
      host="$a"
      break
    done
  fi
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

if [ "$no_start" = 1 ]; then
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
Install the published images instead (without --from-source), add swap, or build on a larger machine."
}
if [ "$from_source" = 1 ]; then
  step "Building the images (this takes a while)"
  mem_mb="$(build_mem_mb)"
  # Below ~6 GB two packages building at once (master's tsc ~1.7 GB next to the web build) get OOM-killed: one at a
  # time with a fixed Node heap, like scripts/image-build.sh inside runs. VIBEM_BUILD_CONCURRENCY/_NODE_OPTIONS win.
  if [ -n "$mem_mb" ] && [ "$mem_mb" -lt 6144 ]; then
    export VIBEM_BUILD_CONCURRENCY="${VIBEM_BUILD_CONCURRENCY:-1}"
    export VIBEM_BUILD_NODE_OPTIONS="${VIBEM_BUILD_NODE_OPTIONS:---max-old-space-size=1792}"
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
# Healthy = the master answers, or the node is connected to its master (the image's HEALTHCHECK).
i=0
while :; do
  state="$($DOCKER inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$main" 2>/dev/null || echo gone)"
  [ "$state" = healthy ] && break
  case "$state" in exited | dead | gone | unhealthy) die "the $role is $state (cd $dir && docker compose logs $role)" ;; esac
  i=$((i + 1))
  [ "$i" -lt 90 ] || die "the $role did not become healthy in 3 minutes (cd $dir && docker compose logs $role)"
  sleep 2
done

if [ "$role" = node ]; then
  say ""
  say "VibeMachine node $node_name ($version) is connected to $master_url: it shows up on the master's Nodes page."
  say "Manage it with: cd $dir && docker compose ps | logs -f node"
  exit 0
fi
master="$main"

# Setup still pending? Asked inside the container (the port may be firewalled from here); the master logs a fresh
# setup code on every start until the owner password is set.
pending="$($DOCKER exec "$master" node -e "fetch('http://127.0.0.1:3100/api/v1/auth/me').then((r) => r.json()).then((b) => console.log(b.setup_required))" 2>/dev/null || echo unknown)"
code=""
[ "$pending" = false ] || code="$(compose logs master 2>/dev/null | sed -n 's/.*setup code \([A-Z0-9-]*\).*/\1/p' | tail -n1)"
say ""
say "VibeMachine $version is running: http://$host:$port"
if [ -n "$code" ]; then
  say "Open it, enter the setup code $code and choose the owner password."
else
  say "Sign in with the owner password (setup was done before)."
fi
say "Manage it with: cd $dir && docker compose ps | logs -f master | pull && docker compose up -d"
