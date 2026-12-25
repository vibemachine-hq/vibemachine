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
#   3. install.sh --uninstall --purge --native: the job is gone, the port free, ~/Library/VibeMachine-native removed,
#      a session of the host runtime ended (VM-2937);
#   4. LaunchDaemon (sudo): the same install as root on port 3102 runs as the hidden user vibemachine in the system
#      domain; --uninstall --purge removes it and the user;
#   5. LaunchAgent over SSH without a login (VM-2951): a throwaway user (vibemssh) that never logged in installs through
#      `ssh localhost` on port 3103: the job is in user/<uid> and outlives the SSH session, an update to a master that
#      does not start rolls back, a good update and --uninstall --purge work. Remote Login is switched on for it when it
#      is off, and off again.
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
ssh_user=vibemssh
ssh_made=0
ssh_on=0
ssh_dir=/private/var/tmp/vibem-native-macos-it
cleanup() {
  if [ "$ssh_made" = 1 ]; then
    ssh_uid="$(id -u "$ssh_user" 2>/dev/null || true)"
    if [ -n "$ssh_uid" ]; then
      sudo launchctl bootout "user/$ssh_uid/com.vibemachine.master" >/dev/null 2>&1 || true
      sudo sysadminctl -deleteUser "$ssh_user" >/dev/null 2>&1 || true
    fi
    sudo rm -rf "/Users/$ssh_user" "$ssh_dir"
  fi
  if [ "$ssh_on" = 1 ]; then sudo launchctl bootout system/com.openssh.sshd >/dev/null 2>&1 || true; fi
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
  if [ "$ssh_made" = 1 ]; then
    sudo tail -n 40 "/Users/$ssh_user/Library/VibeMachine-native/data/logs/vibemachine-master.log" >&2 || true
  fi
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

step "3. --uninstall --purge --native (LaunchAgent), with a session of the host runtime running"
# A process group of its own with the state file that DarwinHostRuntime writes (VM-2937); a second one whose number was
# given out again (another start time) goes on.
session() {
  set -m
  sleep 600 >/dev/null 2>&1 &
  set +m
  started="$(LC_ALL=C TZ=UTC ps -o lstart= -p "$!" | xargs)"
  started="$(LC_ALL=C TZ=UTC date -j -f '%a %b %d %T %Y' "$started" +%s)"
  mkdir -p "$NAT/data/node/runtime/host/units"
  printf '{"runId":"%s","labels":{},"pgid":%s,"leader":{"boot":"%s","startedAt":%s}}' "$1" "$!" \
    "$(sysctl -n kern.bootsessionuuid)" "$((started + $2))" >"$NAT/data/node/runtime/host/units/vibem-run-$1.json"
}
session itown 0
own_session=$!
session itother -60
other_session=$!
sh "$ROOT/install.sh" --uninstall --purge --native
! kill -0 "$own_session" 2>/dev/null || fail "the session of the host runtime still runs"
kill -0 "$other_session" 2>/dev/null || fail "a process that is not the session's was killed"
kill "$other_session"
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

step "5. LaunchAgent install over SSH without a login (user/<uid>)"
! id "$ssh_user" >/dev/null 2>&1 || fail "the user $ssh_user exists already: remove it first"
ssh_made=1
sudo sysadminctl -addUser "$ssh_user" -password "$(uuidgen)" -home "/Users/$ssh_user" 2>&1 | sed 's/^/  /'
sudo createhomedir -c -u "$ssh_user" >/dev/null 2>&1 || true
ssh_uid="$(id -u "$ssh_user")"
ssh-keygen -q -t ed25519 -N '' -f "$tmp/key"
sudo mkdir -p "/Users/$ssh_user/.ssh"
sudo cp "$tmp/key.pub" "/Users/$ssh_user/.ssh/authorized_keys"
sudo chown -R "$ssh_user:staff" "/Users/$ssh_user/.ssh"
sudo chmod 700 "/Users/$ssh_user/.ssh"
sudo chmod 600 "/Users/$ssh_user/.ssh/authorized_keys"
# Only the members of this group may log in where Remote Login is limited to some users.
sudo dseditgroup -o edit -a "$ssh_user" -t user com.apple.access_ssh >/dev/null 2>&1 || true
if ! nc -z 127.0.0.1 22 >/dev/null 2>&1; then
  ssh_on=1
  sudo launchctl enable system/com.openssh.sshd
  sudo launchctl bootstrap system /System/Library/LaunchDaemons/ssh.plist
fi
# The release and install.sh where the other user can read them, and a third version whose master does not start.
sudo rm -rf "$ssh_dir"
mkdir -p "$ssh_dir" "$tmp/x"
cp -R "$tmp/rel" "$ssh_dir/rel"
cp "$ROOT/install.sh" "$ssh_dir/install.sh"
name3="vibemachine-$version.it3-darwin-$arch"
tar -xzf "$bundle" -C "$tmp/x"
mv "$tmp/x/$name" "$tmp/x/$name3"
echo "$version.it3" >"$tmp/x/$name3/VERSION"
echo 'console.error("broken on purpose"); process.exit(1);' >"$tmp/x/$name3/app/master/dist/main.js"
mkdir -p "$ssh_dir/rel/download/v$version.it3"
COPYFILE_DISABLE=1 tar -C "$tmp/x" -czf "$ssh_dir/rel/download/v$version.it3/$name3.tar.gz" "$name3"
(cd "$ssh_dir/rel/download/v$version.it3" && shasum -a 256 "$name3.tar.gz" >"$name3.tar.gz.sha256")
rm -rf "$tmp/x"
chmod -R a+rX "$ssh_dir"
over_ssh() {
  ssh -n -i "$tmp/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no \
    -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR "$ssh_user@127.0.0.1" "$@"
}
ssh_install() { over_ssh "VIBEM_INSTALL_RELEASES_URL=file://$ssh_dir/rel VIBEM_INSTALL_HEALTH_TIMEOUT=60 sh $ssh_dir/install.sh $*"; }
snat="/Users/$ssh_user/Library/VibeMachine-native"
sversion() { over_ssh "cat $snat/app/current/VERSION"; }
sjob="user/$ssh_uid/com.vibemachine.master"
over_ssh true || fail "no SSH login as $ssh_user"
! over_ssh "launchctl print gui/$ssh_uid" >/dev/null 2>&1 || fail "$ssh_user has a login session: this checks nothing"
# What launchd does with each session type here (for the log; VM-2951).
for t in none Aqua Background; do
  key=""
  [ "$t" = none ] || key="<key>LimitLoadToSessionType</key><string>$t</string>"
  printf '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>vibem.probe.%s</string>%s<key>ProgramArguments</key><array><string>/bin/sleep</string><string>60</string></array><key>RunAtLoad</key><true/></dict></plist>\n' \
    "$t" "$key" >"$ssh_dir/$t.plist"
  chmod 644 "$ssh_dir/$t.plist"
  over_ssh "cp $ssh_dir/$t.plist ~/probe-$t.plist; launchctl bootstrap user/$ssh_uid ~/probe-$t.plist; echo \"probe: LimitLoadToSessionType $t: bootstrap exit \$?\"; launchctl print user/$ssh_uid/vibem.probe.$t 2>&1 | grep -E 'state =|Could not' | head -n1; launchctl bootout user/$ssh_uid/vibem.probe.$t 2>/dev/null; true"
done
ssh_install --native --version "v$version" --port 3103 || fail "the install over SSH failed"
over_ssh "launchctl print $sjob" >/dev/null 2>&1 || fail "com.vibemachine.master is not loaded in user/$ssh_uid"
sleep 20
healthy 3103 || fail "the master on 3103 is not healthy after the SSH session ended"
echo "ok: healthy in user/$ssh_uid after the SSH session ended"
! ssh_install --update --native --version "v$version.it3" || fail "the update to a broken master succeeded"
[ "$(sversion)" = "$version" ] || fail "current is not $version after the rollback"
over_ssh "launchctl print $sjob" >/dev/null 2>&1 || fail "the job is not loaded after the rollback"
healthy 3103 || fail "the master is not healthy after the rollback"
echo "ok: a failed update rolled back"
ssh_install --update --native --version "v$version.it2" || fail "the update over SSH failed"
[ "$(sversion)" = "$version.it2" ] || fail "current is not $version.it2 after the update over SSH"
healthy 3103 || fail "the master is not healthy after the update over SSH"
ssh_install --uninstall --purge --native || fail "the uninstall over SSH failed"
! over_ssh "launchctl print $sjob" >/dev/null 2>&1 || fail "the job is still loaded in user/$ssh_uid"
! over_ssh "test -e $snat" || fail "$snat is still there"
for _ in $(seq 20); do port_free 3103 && break; sleep 1; done
port_free 3103 || fail "port 3103 is still in use"
echo "ok: updated and removed over SSH"

echo
echo "native-macos-it: all checks passed ($version, darwin/$arch)"
