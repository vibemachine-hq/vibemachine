#!/bin/sh
# macOS paths of install.sh (task VM-2165) without a Docker VM: run by the `macOS installer` CI job on Apple Silicon
# and Intel runners (GitHub's macOS runners have no Docker) and by scripts/install-macos.test.mjs on Linux, where it
# stands in for the macOS commands (route, ipconfig, scutil, sw_vers, lsof) and sets VIBEM_INSTALL_OS=Darwin.
#
#   scripts/install-macos-check.sh
#
# Checks: without Docker nothing is installed, exit != 0, the three runtimes and the Colima brew line are named; a
# stopped Docker VM is told apart; --dry-run with Docker Desktop / OrbStack / Colima (a stand-in docker CLI) names the
# runtime, the VM's memory and CPUs, the default ~/Library directory and writes nothing; --no-start writes the files
# for the user (no root); a node dry-run; a directory with spaces is refused. --native (VM-2168, a stub darwin bundle in
# a file:// release): without root a LaunchAgent install, as root (VIBEM_INSTALL_UID=0) a LaunchDaemon one, a wrong
# checksum refused; --update --native finds the LaunchAgent install's install.conf and hands the darwin bundle to
# vibem self-update; --uninstall --purge --native runs the installed bundle's installer. Last the documented
# `… | sh` through a pipe up to the running master, with a stand-in docker whose `compose run` reads its stdin (VM-2231).
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INSTALL="$ROOT/install.sh"
VERSION=v0.0.0-macos-check
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
export HOME="$tmp/home"
mkdir -p "$HOME/Library" "$tmp/stub" "$tmp/no-docker" "$tmp/raw/$VERSION"
cp "$ROOT/docker-compose.yml" "$ROOT/docker-compose.release.yml" "$tmp/raw/$VERSION/"
export VIBEM_INSTALL_RAW_URL="file://$tmp/raw"
# Never the network: every case passes --version.
export VIBEM_INSTALL_API_URL="file://$tmp/no-api"

fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() {
  printf 'FAIL %s\n' "$1"
  [ ! -f "$tmp/out" ] || sed 's/^/     | /' "$tmp/out"
  fails=$((fails + 1))
}
# run <path> <args…>: install.sh with that PATH, output (stdout + stderr) in $tmp/out, exit code in $rc.
# `NAME=value run …` keeps NAME set after the call in macOS /bin/sh (bash 3.2 in POSIX mode: assignments before a
# function persist), so every such call is followed by an unset (VM-2168).
run() {
  p="$1"
  shift
  rc=0
  PATH="$p" sh "$INSTALL" "$@" >"$tmp/out" 2>&1 || rc=$?
}
has() { grep -qF -- "$1" "$tmp/out"; }
nothing_installed() { [ ! -e "$HOME/Library/VibeMachine" ] && [ ! -e "$HOME/Library/VibeMachine-node" ]; }

# Stand-ins for the macOS commands when this is not a Mac.
if [ "$(uname -s)" != Darwin ]; then
  export VIBEM_INSTALL_OS=Darwin
  printf '#!/bin/sh\nprintf "   route to: default\\ndestination: default\\n  interface: en0\\n"\n' >"$tmp/stub/route"
  # shellcheck disable=SC2016 # expands in the stand-in
  printf '#!/bin/sh\n[ "$1 $2" = "getifaddr en0" ] && echo 192.0.2.44\n' >"$tmp/stub/ipconfig"
  printf '#!/bin/sh\necho test-mac\n' >"$tmp/stub/scutil"
  printf '#!/bin/sh\necho 15.2\n' >"$tmp/stub/sw_vers"
  printf '#!/bin/sh\nexit 1\n' >"$tmp/stub/lsof"
fi
# A docker CLI that answers like the runtime in $STUB_RUNTIME (desktop, orbstack, colima, stopped, nocompose).
cat >"$tmp/stub/docker" <<'EOF'
#!/bin/sh
rt="${STUB_RUNTIME:-desktop}"
case "$*" in
  info | "info --format "*) [ "$rt" != stopped ] || { echo "Cannot connect to the Docker daemon" >&2; exit 1; } ;;
esac
case "$*" in
  "context show") case "$rt" in desktop) echo desktop-linux ;; orbstack) echo orbstack ;; colima | nocompose) echo colima ;; *) echo default ;; esac ;;
  "info --format {{.OperatingSystem}}") case "$rt" in desktop) echo "Docker Desktop" ;; orbstack) echo OrbStack ;; *) echo "Ubuntu 24.04 LTS" ;; esac ;;
  "info --format {{.Architecture}}") echo "${STUB_ARCH:-aarch64}" ;;
  "info --format {{.MemTotal}}") echo 4100980736 ;;
  "info --format {{.NCPU}}") echo 4 ;;
  "info --format {{.DockerRootDir}}") echo /var/lib/docker ;;
  info) ;;
  "version --format {{.Server.Version}}") echo 27.4.0 ;;
  "compose version --short") [ "$rt" != nocompose ] || exit 1; echo 2.31.0 ;;
  # The start (only with $STUB_UP, the file that says the master runs). `compose run` without -d forwards stdin like
  # the real one, so it eats a script that sh is still reading from a pipe.
  "compose pull" | "compose up -d "* | "compose run "* | "compose ps -q master" | "compose logs master" | "inspect "* | "wait "* | "rm "* | "exec "*)
    [ -n "${STUB_UP:-}" ] || { echo "docker stand-in: unexpected call: $*" >&2; exit 1; }
    case "$*" in
      "compose run -d "*) echo cid ;;
      "compose run "*) cat >/dev/null; echo 991 ;;
      "compose up "*) : >"$STUB_UP" ;;
      "compose ps "*) [ ! -e "$STUB_UP" ] || echo cid ;;
      "compose logs "*) echo "Setup code: ABCD-1234" ;;
      "inspect "*) echo healthy ;;
      "wait "*) echo 0 ;;
      "exec "*) echo true ;;
    esac
    ;;
  *) echo "docker stand-in: unexpected call: $*" >&2; exit 1 ;;
esac
EOF
chmod +x "$tmp/stub/"*

# A PATH with every command of this one except docker (the stand-ins first).
IFS=:
for d in "$tmp/stub" $PATH; do
  [ -d "$d" ] || continue
  for f in "$d"/*; do
    n="${f##*/}"
    [ "$n" != docker ] && [ -x "$f" ] && [ ! -d "$f" ] && [ ! -e "$tmp/no-docker/$n" ] || continue
    ln -s "$f" "$tmp/no-docker/$n"
  done
done
unset IFS
WITH="$tmp/stub:$PATH"
NO="$tmp/no-docker"

# 1. No Docker: nothing installed, the three options and the brew line.
run "$NO" --version "$VERSION"
if [ "$rc" != 0 ] && has "Docker Desktop" && has OrbStack && has "brew install colima docker" && has "colima start" &&
  has "Docker is not installed" && nothing_installed; then ok "no Docker: exit $rc, the three runtimes named, nothing installed"
else bad "no Docker (exit $rc)"; fi

# 2. Docker installed but its VM stopped.
STUB_RUNTIME=stopped run "$WITH" --version "$VERSION"
unset STUB_RUNTIME
if [ "$rc" != 0 ] && has "cannot talk to Docker" && has "colima start" && nothing_installed; then
  ok "stopped Docker VM: exit $rc, told to start it"
else bad "stopped Docker VM (exit $rc)"; fi

# 3. Compose missing (Colima without docker-compose).
STUB_RUNTIME=nocompose run "$WITH" --version "$VERSION" --dry-run
unset STUB_RUNTIME
if [ "$rc" != 0 ] && has "brew install docker-compose" && has cliPluginsExtraDirs; then ok "Colima without Compose: how to add it"
else bad "Colima without Compose (exit $rc)"; fi

# 4. Dry runs per runtime and architecture: nothing written.
for c in "desktop:Docker Desktop:aarch64:arm64" "orbstack:OrbStack:aarch64:arm64" "colima:Colima:x86_64:amd64"; do
  rt="${c%%:*}"
  rest="${c#*:}"
  name="${rest%%:*}"
  rest="${rest#*:}"
  STUB_RUNTIME="$rt" STUB_ARCH="${rest%%:*}" run "$WITH" --version "$VERSION" --dry-run
  unset STUB_RUNTIME STUB_ARCH
  if [ "$rc" = 0 ] && has "$name: linux/${rest#*:} VM with 3911 MiB and 4 CPUs" && has "directory:  $HOME/Library/VibeMachine (new)" &&
    has "vibemachine:$VERSION (linux/${rest#*:})" && grep -q '^master URL: http://[^:]\{1,\}:3100$' "$tmp/out" && nothing_installed; then
    ok "dry run on $name (linux/${rest#*:}): runtime, VM memory/CPUs, ~/Library/VibeMachine, nothing written"
  else bad "dry run on $name (exit $rc)"; fi
done

# 5. A node dry run.
run "$WITH" --version "$VERSION" --dry-run --role node --master https://192.0.2.10:3100 --token tok-fake # secret-scan: allow (fake)
if [ "$rc" = 0 ] && has "directory:  $HOME/Library/VibeMachine-node (new)" && has "joins https://192.0.2.10:3100" && nothing_installed; then
  ok "node dry run: ~/Library/VibeMachine-node, joins the master"
else bad "node dry run (exit $rc)"; fi

# 6. --native: the darwin bundle (a stub whose install.sh records its arguments) from a file:// release.
NV="${VERSION#v}"
BN="vibemachine-$NV-darwin-arm64"
mkdir -p "$tmp/rel/download/$VERSION" "$tmp/bundle/$BN"
cat >"$tmp/bundle/$BN/install.sh" <<'EOF'
#!/bin/sh
echo "bundle install.sh $*" >>"$STUB_CALLS"
EOF
(cd "$tmp/bundle" && tar -czf "$tmp/rel/download/$VERSION/$BN.tar.gz" "$BN")
sha_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | awk '{ print $1 }'; }
echo "$(sha_of "$tmp/rel/download/$VERSION/$BN.tar.gz")  $BN.tar.gz" >"$tmp/rel/download/$VERSION/$BN.tar.gz.sha256"
export VIBEM_INSTALL_RELEASES_URL="file://$tmp/rel" VIBEM_INSTALL_MACHINE=arm64 STUB_CALLS="$tmp/calls"
: >"$tmp/calls"
run "$WITH" --version "$VERSION" --native
if [ "$rc" = 0 ] && has "native, darwin/arm64" && has "LaunchAgents" && has "checksum ok" &&
  grep -qx "bundle install.sh --role master+node --port 3100" "$tmp/calls" && [ -d "$HOME/Library/VibeMachine-native" ] &&
  [ -z "$(find "$HOME/Library/VibeMachine-native" -name '.vibemachine-install.*')" ] && nothing_installed; then
  ok "--native without root: the darwin bundle, its installer as LaunchAgents, no --prefix"
else bad "--native without root (exit $rc)"; fi
: >"$tmp/calls"
VIBEM_INSTALL_UID=0 VIBEM_INSTALL_NATIVE_PREFIX="$tmp/opt/vibemachine" run "$WITH" --version "$VERSION" --native --role node \
  --master https://192.0.2.10:3100 --token tok-fake # secret-scan: allow (fake)
unset VIBEM_INSTALL_UID VIBEM_INSTALL_NATIVE_PREFIX
if [ "$rc" = 0 ] && has "LaunchDaemons" && has "the hidden user vibemachine" &&
  grep -qx "bundle install.sh --role node --master https://192.0.2.10:3100 --token tok-fake --prefix $tmp/opt/vibemachine" "$tmp/calls"; then # secret-scan: allow (fake)
  ok "--native as root: LaunchDaemons, a node joining, the prefix passed on"
else bad "--native as root (exit $rc)"; fi
cp "$tmp/rel/download/$VERSION/$BN.tar.gz.sha256" "$tmp/sha.keep"
echo "0000000000000000000000000000000000000000000000000000000000000000  $BN.tar.gz" >"$tmp/rel/download/$VERSION/$BN.tar.gz.sha256"
: >"$tmp/calls"
run "$WITH" --version "$VERSION" --native
if [ "$rc" != 0 ] && has "does not match its checksum" && [ ! -s "$tmp/calls" ]; then ok "--native: a wrong checksum is refused"
else bad "--native wrong checksum (exit $rc)"; fi
cp "$tmp/sha.keep" "$tmp/rel/download/$VERSION/$BN.tar.gz.sha256"
# --update --native of a LaunchAgent install: its install.conf in ~/Library, the darwin bundle to vibem self-update.
NAT="$HOME/Library/VibeMachine-native"
mkdir -p "$NAT/etc" "$NAT/bin" "$NAT/app/current"
printf '%s\n' "VIBEM_INSTALL_PREFIX=$NAT/app" "VIBEM_INSTALL_DATA=$NAT/data" "VIBEM_INSTALL_BIN=$NAT/bin" \
  VIBEM_INSTALL_ROLE=master+node VIBEM_INSTALL_ARCH=arm64 VIBEM_INSTALL_VERSION=0.0.0-old VIBEM_INSTALL_OS=darwin \
  >"$NAT/etc/install.conf"
# shellcheck disable=SC2016 # expands in the stand-ins
printf '#!/bin/sh\necho "vibem $*" >>"$STUB_CALLS"\n' >"$NAT/bin/vibem"
# shellcheck disable=SC2016
printf '#!/bin/sh\necho "installed install.sh $*" >>"$STUB_CALLS"\n' >"$NAT/app/current/install.sh"
chmod +x "$NAT/bin/vibem" "$NAT/app/current/install.sh"
: >"$tmp/calls"
run "$WITH" --update --native --version "$VERSION"
if [ "$rc" = 0 ] && has "(native, darwin/arm64): 0.0.0-old → $NV" &&
  grep -q "^vibem self-update --to $NAT/\.vibemachine-install\.[^/]*/$BN\.tar\.gz --sha256 [0-9a-f]\{64\}$" "$tmp/calls"; then
  ok "--update --native: the LaunchAgent install's conf, the darwin bundle to vibem self-update (no root)"
else
  bad "--update --native (exit $rc)"
  sed 's/^/     calls| /' "$tmp/calls"
fi
: >"$tmp/calls"
run "$WITH" --uninstall --purge --native
if [ "$rc" = 0 ] && grep -qx "installed install.sh --uninstall --purge" "$tmp/calls"; then
  ok "--uninstall --purge --native: the installed bundle's installer, no --prefix"
else bad "--uninstall --native (exit $rc)"; fi
rm -rf "$NAT"
unset VIBEM_INSTALL_RELEASES_URL VIBEM_INSTALL_MACHINE

# 6b. Refused: a directory with spaces.
run "$WITH" --version "$VERSION" --dir "$HOME/Library/Application Support/VibeMachine"
if [ "$rc" != 0 ] && has "must not contain spaces"; then ok "a directory with spaces refused"; else bad "directory with spaces (exit $rc)"; fi

# 7. --no-start writes the files as this user (no sudo on PATH: none needed).
run "$WITH" --version "$VERSION" --no-start --host 192.0.2.44
env_file="$HOME/Library/VibeMachine/.env"
if [ "$rc" = 0 ] && [ -f "$env_file" ] && grep -qx "VIBEM_INSTALL_DIR=$HOME/Library/VibeMachine" "$env_file" &&
  grep -qx "VIBEM_NODE_DATA_DIR=$HOME/Library/VibeMachine/node" "$env_file" && grep -qx "VIBEM_UID=$(id -u)" "$env_file" &&
  grep -qx "VIBEM_RUN_MASTER_URL=http://192.0.2.44:3100" "$env_file" && [ -f "$HOME/Library/VibeMachine/docker-compose.yml" ] &&
  [ "$(find "$HOME/Library/VibeMachine" ! -user "$(id -u)" | wc -l | tr -d ' ')" = 0 ]; then
  ok "--no-start: compose files and .env in ~/Library/VibeMachine, owned by this user"
else bad "--no-start (exit $rc)"; fi

# 8. The documented line: the script on stdin, through to the running master.
rm -rf "$HOME/Library/VibeMachine"
rc=0
# macOS's sh is bash, which reads a piped script line by line; dash reads ahead and would hide a command eating it.
piped="sh"
[ "$(uname -s)" = Darwin ] || ! command -v bash >/dev/null 2>&1 || piped="bash --posix"
# shellcheck disable=SC2002,SC2086 # $piped split on purpose; a pipe like curl's, not a file as stdin (a shell can seek back in a file)
cat "$INSTALL" | STUB_UP="$tmp/up" PATH="$WITH" $piped -s -- --version "$VERSION" --host 192.0.2.44 >"$tmp/out" 2>&1 || rc=$?
if [ "$rc" = 0 ] && [ -e "$tmp/up" ] && has "VibeMachine $VERSION is running: http://192.0.2.44:3100" && has "setup code ABCD-1234" &&
  grep -qx "VIBEM_DOCKER_GID=991" "$env_file"; then
  ok "… | sh: the whole script runs, the master starts, URL and setup code printed"
else bad "… | sh (exit $rc)"; fi

if [ "$fails" != 0 ]; then
  echo "$fails macOS installer check(s) failed"
  exit 1
fi
echo "all macOS installer checks passed"
