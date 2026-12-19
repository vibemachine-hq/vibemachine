#!/usr/bin/env bash
# The darwin bundle on a real Mac (task VM-2168): run by the darwin bundle jobs of .github/workflows/images.yml on
# macos-15 (arm64) and macos-15-intel (amd64) right after scripts/native-bundle-darwin.sh. GitHub's macOS runners
# have a logged-in user (a gui/<uid> launchd domain) and passwordless sudo; nothing here needs Docker.
#
#   scripts/native-macos-it.sh <bundle.tar.gz>
#
# Through the top-level install.sh with the bundle in a file:// release (VIBEM_INSTALL_RELEASES_URL):
#   1. LaunchAgent (no root): install.sh --native → com.vibemachine.master in ~/Library/LaunchAgents, loaded in
#      gui/<uid>, the master healthy on port 3101, the setup code printed, vibem in ~/Library/VibeMachine-native/bin;
#   2. install.sh --update --native to a second version of the same bundle (VERSION + ".it2"): vibem self-update
#      switches, restarts through launchctl and waits for health; previous = the first release;
#   3. install.sh --uninstall --purge --native: the job is gone, the port free, ~/Library/VibeMachine-native removed;
#   4. LaunchDaemon (sudo): the same install as root on port 3102 runs as the hidden user vibemachine in the system
#      domain; --uninstall --purge removes it and the user.
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

bundle="$(cd "$(dirname "${1:?usage: native-macos-it.sh <bundle.tar.gz>}")" && pwd)/$(basename "$1")"
[ "$(uname -s)" = Darwin ] || { echo "native-macos-it: run it on macOS" >&2; exit 2; }
file="$(basename "$bundle")"
name="${file%.tar.gz}"
version="${name#vibemachine-}"
version="${version%-darwin-*}"
arch="${name##*-}"

tmp="$(mktemp -d)"
uid="$(id -u)"
NAT="$HOME/Library/VibeMachine-native"
cleanup() {
  # Whatever a failed step left behind.
  launchctl bootout "gui/$uid/com.vibemachine.master" >/dev/null 2>&1 || true
  launchctl bootout "gui/$uid/com.vibemachine.node" >/dev/null 2>&1 || true
  rm -f "$HOME/Library/LaunchAgents/com.vibemachine."*.plist
  rm -rf "$NAT"
  if [ -x /opt/vibemachine/current/install.sh ]; then sudo /opt/vibemachine/current/install.sh --uninstall --purge || true; fi
  rm -rf "$tmp"
}
trap cleanup EXIT

step() { printf '\n==> %s\n' "$*"; }
fail() {
  echo "native-macos-it: FAIL $*" >&2
  for f in "$NAT/data/logs/"*.log /var/lib/vibemachine/logs/*.log; do
    [ -r "$f" ] || continue
    echo "--- $f" >&2
    tail -n 40 "$f" >&2
  done
  exit 1
}
healthy() { curl -fsS --max-time 5 "http://127.0.0.1:$1/api/v1/health" >/dev/null 2>&1; }
port_free() { ! sudo lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; }

# A file:// release with the bundle and a second version of it (for --update).
rel="$tmp/rel/download"
mkdir -p "$rel/v$version" "$rel/v$version.it2" "$tmp/x"
cp "$bundle" "$rel/v$version/"
(cd "$rel/v$version" && shasum -a 256 "$file" >"$file.sha256")
tar -xzf "$bundle" -C "$tmp/x"
name2="vibemachine-$version.it2-darwin-$arch"
mv "$tmp/x/$name" "$tmp/x/$name2"
echo "$version.it2" >"$tmp/x/$name2/VERSION"
COPYFILE_DISABLE=1 tar -C "$tmp/x" -czf "$rel/v$version.it2/$name2.tar.gz" "$name2"
(cd "$rel/v$version.it2" && shasum -a 256 "$name2.tar.gz" >"$name2.tar.gz.sha256")
rm -rf "$tmp/x"
export VIBEM_INSTALL_RELEASES_URL="file://$tmp/rel"

step "1. LaunchAgent install of $version (darwin/$arch, no root)"
sh "$ROOT/install.sh" --native --version "v$version" --port 3101 | tee "$tmp/out"
[ -f "$HOME/Library/LaunchAgents/com.vibemachine.master.plist" ] || fail "no LaunchAgent plist"
launchctl print "gui/$uid/com.vibemachine.master" >/dev/null 2>&1 || fail "com.vibemachine.master is not loaded in gui/$uid"
healthy 3101 || fail "the master on 3101 is not healthy"
grep -q 'Setup code\|setup code' "$tmp/out" || fail "no setup code hint"
"$NAT/bin/vibem" --version || fail "vibem does not run"
[ "$(cat "$NAT/app/current/VERSION")" = "$version" ] || fail "current is not $version"
# The darwin tools of host runs install with the bundle's npm (VM-2169), as the node's nativeToolInstaller runs it.
nb="$NAT/app/current/node"
PATH="$nb/bin:/usr/bin:/bin:/usr/sbin:/sbin" HOME="$tmp/npm-home" npm_config_cache="$tmp/npm-home/.npm" \
  "$nb/bin/node" "$nb/lib/node_modules/npm/bin/npm-cli.js" install -g --prefix "$tmp/tool" --no-audit --no-fund \
  semver@7.6.3 >/dev/null || fail "the bundle's npm cannot install a package"
PATH="$nb/bin:/usr/bin:/bin" "$tmp/tool/bin/semver" 1.2.3 >/dev/null || fail "an npm-installed bin does not run"
echo "ok: LaunchAgent install healthy (its npm installs darwin tools)"

step "2. --update --native to $version.it2"
sh "$ROOT/install.sh" --update --native --version "v$version.it2" || fail "the update failed"
[ "$(cat "$NAT/app/current/VERSION")" = "$version.it2" ] || fail "current is not $version.it2 after the update"
[ "$(cat "$NAT/app/previous/VERSION")" = "$version" ] || fail "previous is not $version"
grep -qx "VIBEM_INSTALL_VERSION=$version.it2" "$NAT/etc/install.conf" || fail "install.conf does not name $version.it2"
healthy 3101 || fail "the master is not healthy after the update"
echo "ok: updated through vibem self-update and launchctl"

step "3. --uninstall --purge --native (LaunchAgent)"
sh "$ROOT/install.sh" --uninstall --purge --native
! launchctl print "gui/$uid/com.vibemachine.master" >/dev/null 2>&1 || fail "com.vibemachine.master still loaded"
[ ! -e "$HOME/Library/LaunchAgents/com.vibemachine.master.plist" ] || fail "the plist is still there"
[ ! -e "$NAT" ] || fail "$NAT is still there"
for _ in $(seq 20); do port_free 3101 && break; sleep 1; done
port_free 3101 || fail "port 3101 is still in use"
echo "ok: LaunchAgent install removed"

step "4. LaunchDaemon install (sudo) and its removal"
sudo env VIBEM_INSTALL_RELEASES_URL="$VIBEM_INSTALL_RELEASES_URL" sh "$ROOT/install.sh" --native --version "v$version" --port 3102
[ -f /Library/LaunchDaemons/com.vibemachine.master.plist ] || fail "no LaunchDaemon plist"
sudo launchctl print system/com.vibemachine.master >/dev/null 2>&1 || fail "com.vibemachine.master is not loaded in system"
healthy 3102 || fail "the master on 3102 is not healthy"
id vibemachine >/dev/null 2>&1 || fail "no user vibemachine"
owner="$(ps -o uid= -p "$(sudo lsof -tnP -iTCP:3102 -sTCP:LISTEN | head -n1)" | tr -d ' ')"
[ "$owner" = "$(id -u vibemachine)" ] || fail "the master runs as uid '$owner', not vibemachine ($(id -u vibemachine))"
sudo sh "$ROOT/install.sh" --uninstall --purge --native
[ ! -e /Library/LaunchDaemons/com.vibemachine.master.plist ] || fail "the daemon plist is still there"
! id vibemachine >/dev/null 2>&1 || fail "the user vibemachine is still there"
for _ in $(seq 20); do port_free 3102 && break; sleep 1; done
port_free 3102 || fail "port 3102 is still in use"
echo "ok: LaunchDaemon install as vibemachine, removed with its user"

echo
echo "native-macos-it: all checks passed ($version, darwin/$arch)"
