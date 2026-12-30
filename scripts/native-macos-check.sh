#!/bin/sh
# macOS paths of the native installer images/native/install.sh (task VM-2168) from a stub darwin bundle (VERSION, ARCH,
# OS=darwin, app/, a node/bin/node that answers everything with success): run by scripts/native-macos.test.mjs on Linux
# with VIBEM_INSTALL_OS=Darwin and stand-ins for launchctl, dscl, id, chown, route and ipconfig that record their
# calls. The real bundle on real Macs is scripts/native-macos-it.sh (the darwin bundle jobs of images.yml).
#
#   scripts/native-macos-check.sh
#
# Checks: a Linux bundle is refused on macOS; a LaunchAgent install (no root) puts everything under
# ~/Library/VibeMachine-native, writes com.vibemachine.{master,node}.plist to ~/Library/LaunchAgents (the command
# wrappers, no UserName, PATH) and bootstraps them in gui/<uid>; --memory-max is ignored with a note; --user of another
# user needs root; an upgrade switches current and keeps previous; a LaunchDaemon install (root) creates the hidden user
# vibemachine with dscl and puts UserName in the plists; --allow-root-runs with --user root creates the host-run user
# vibem; --uninstall boots the jobs out and keeps the data, --purge removes data and the users it created.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
fails=0
ok() { printf 'ok   %s\n' "$1"; }
bad() {
  printf 'FAIL %s\n' "$1"
  [ ! -f "$tmp/out" ] || sed 's/^/     | /' "$tmp/out"
  fails=$((fails + 1))
}
has() { grep -qF -- "$1" "$tmp/out"; }

# Stand-ins: every call is recorded in $tmp/calls.
mkdir -p "$tmp/stub" "$tmp/users"
export STUB_DIR="$tmp"
# launchctl keeps which labels are loaded, like launchd (VM-2173): a booted-out job still shuts down until the next
# print sees it, and a bootstrap of a label that is still there fails with 5 as on a real Mac. With
# $STUB_DIR/bootstrap-fail-once the next bootstrap fails once anyway. With $STUB_DIR/setup-code the started master logs
# that setup code, as a real one does until the owner password is set.
cat >"$tmp/stub/launchctl" <<'EOF'
#!/bin/sh
echo "launchctl $*" >>"$STUB_DIR/calls"
mkdir -p "$STUB_DIR/loaded"
case "$1" in
  print)
    case "$2" in */com.vibemachine.*) ;; *) exit 0 ;; esac
    l="$STUB_DIR/loaded/${2##*/}"
    [ -e "$l" ] || exit 113
    [ "$(cat "$l")" != draining ] || rm -f "$l"
    exit 0
    ;;
  bootout)
    l="$STUB_DIR/loaded/${2##*/}"
    [ -e "$l" ] || exit 3
    echo draining >"$l"
    ;;
  bootstrap)
    l="$STUB_DIR/loaded/$(basename "$3" .plist)"
    if [ -e "$l" ] || [ -e "$STUB_DIR/bootstrap-fail-once" ]; then
      rm -f "$STUB_DIR/bootstrap-fail-once"
      echo "Bootstrap failed: 5: Input/output error" >&2
      exit 5
    fi
    echo loaded >"$l"
    log="$(sed -n 's/.*<string>\(.*vibemachine-master\.log\)<.*/\1/p' "$3" | head -n1)"
    if [ -n "$log" ] && [ -e "$STUB_DIR/setup-code" ]; then echo "Setup code: $(cat "$STUB_DIR/setup-code")" >>"$log"; fi
    ;;
esac
exit 0
EOF
cat >"$tmp/stub/dscl" <<'EOF'
#!/bin/sh
echo "dscl $*" >>"$STUB_DIR/calls"
case "$2 $3" in
  "-list /Users") for u in "$STUB_DIR"/users/*; do [ -e "$u" ] && echo "$(basename "$u") $(cat "$u")"; done; exit 0 ;;
  "-list /Groups") exit 0 ;;
esac
case "$2" in
  -create) case "$3" in /Users/*) n="${3#/Users/}"; [ "$4" = UniqueID ] && echo "$5" >"$STUB_DIR/users/$n"; [ -e "$STUB_DIR/users/$n" ] || : >"$STUB_DIR/users/$n" ;; esac ;;
  -delete) case "$3" in /Users/*) rm -f "$STUB_DIR/users/${3#/Users/}" ;; esac ;;
esac
EOF
# id: the real one, except for the users dscl created (they exist, with a group of their own name).
real_id="$(command -v id)"
cat >"$tmp/stub/id" <<EOF
#!/bin/sh
last=""
for a in "\$@"; do last="\$a"; done
if [ -n "\$last" ] && [ -e "\$STUB_DIR/users/\$last" ]; then
  case "\$1" in -gn | -un) echo "\$last" ;; -u | -g) cat "\$STUB_DIR/users/\$last" ;; *) echo "uid=1(\$last)" ;; esac
  exit 0
fi
# The users the installer creates do not exist before it does (whatever this machine has).
case "\$last" in vibem | vibemachine) exit 1 ;; esac
exec "$real_id" "\$@"
EOF
cat >"$tmp/stub/chown" <<'EOF'
#!/bin/sh
echo "chown $*" >>"$STUB_DIR/calls"
EOF
# sleep returns at once (VM-3156): the stand-ins change with the calls, not with time, so waiting proves nothing; the
# recorded calls show that the installer waits.
cat >"$tmp/stub/sleep" <<'EOF'
#!/bin/sh
echo "sleep $*" >>"$STUB_DIR/calls"
EOF
printf '#!/bin/sh\nprintf "   route to: default\\n  interface: en0\\n"\n' >"$tmp/stub/route"
# shellcheck disable=SC2016 # expands in the stand-in
printf '#!/bin/sh\n[ "$1 $2" = "getifaddr en0" ] && echo 192.0.2.44\n' >"$tmp/stub/ipconfig"
# No docker here: the installer says runs need the host runtime or a Docker VM.
printf '#!/bin/sh\nexit 1\n' >"$tmp/stub/docker"
chmod +x "$tmp/stub/"*
export PATH="$tmp/stub:$PATH"
export VIBEM_INSTALL_OS=Darwin VIBEM_INSTALL_MACHINE=arm64

# bundle <dir> <version> [<os>]: a stub bundle of that version.
bundle() {
  mkdir -p "$1/app/master/dist" "$1/app/web" "$1/app/cli/dist/bundle" "$1/app/bin" "$1/node/bin"
  echo "$2" >"$1/VERSION"
  echo arm64 >"$1/ARCH"
  [ "${3:-darwin}" = linux ] || echo darwin >"$1/OS"
  printf '#!/bin/sh\n[ "$1" = --version ] && echo v22.0.0\nexit 0\n' >"$1/node/bin/node"
  printf '#!/bin/sh\nexit 0\n' >"$1/app/bin/gitleaks"
  chmod 755 "$1/node/bin/node" "$1/app/bin/gitleaks"
  cp "$ROOT/images/native/install.sh" "$1/install.sh"
}
bundle "$tmp/b1" 1.0.0
bundle "$tmp/b2" 1.0.1
bundle "$tmp/bl" 1.0.0 linux

# ── LaunchAgent install (not root) ───────────────────────────────────────────
export HOME="$tmp/home"
mkdir -p "$HOME/Library"
agent() {
  rc=0
  : >"$tmp/calls"
  b="$1"
  shift
  VIBEM_INSTALL_UID=501 sh "$b/install.sh" "$@" >"$tmp/out" 2>&1 || rc=$?
}
agent "$tmp/bl"
if [ "$rc" != 0 ] && has "this bundle is for linux/arm64, this machine is darwin: use the darwin bundle" &&
  [ ! -e "$HOME/Library/VibeMachine-native" ]; then ok "a Linux bundle is refused on macOS"; else bad "a Linux bundle is refused on macOS"; fi

base="$HOME/Library/VibeMachine-native"
agents="$HOME/Library/LaunchAgents"
echo ABCD-1234 >"$tmp/setup-code"
agent "$tmp/b1" --memory-max 2G
if [ "$rc" = 0 ] && has "VibeMachine 1.0.0 (master+node) installed and running." &&
  [ "$(readlink "$base/app/current")" = releases/1.0.0 ] && [ -f "$base/etc/vibemachine.env" ] &&
  [ -x "$base/bin/vibem-master" ] && has "add it to your PATH"; then
  ok "LaunchAgent install under ~/Library/VibeMachine-native"
else bad "LaunchAgent install under ~/Library/VibeMachine-native"; fi
p="$agents/com.vibemachine.master.plist"
if [ -f "$p" ] && grep -qF "<string>$base/bin/vibem-master</string>" "$p" && ! grep -q UserName "$p" &&
  grep -qF '<key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:' "$p" &&
  grep -qF "<key>VIBEM_GITLEAKS</key><string>$base/app/current/bin/gitleaks</string>" "$p" &&
  grep -qF "<string>$base/data/logs/vibemachine-master.log</string>" "$p" && [ ! -e "$agents/com.vibemachine.node.plist" ]; then
  ok "master plist: the wrapper, no UserName, PATH, gitleaks, log file"
else
  bad "master plist: the wrapper, no UserName, PATH, gitleaks, log file"
  [ ! -f "$p" ] || sed 's/^/     | /' "$p"
fi
if grep -qx "launchctl bootstrap gui/501 $p" "$tmp/calls" && has "--memory-max does not apply on macOS"; then
  ok "bootstrapped in gui/501; --memory-max ignored with a note"
else bad "bootstrapped in gui/501; --memory-max ignored with a note"; cat "$tmp/calls"; fi
if ! grep -q '^HOME=' "$base/etc/vibemachine.env" && has "Open http://192.0.2.44:3100"; then
  ok "the user's HOME is kept; the Mac's LAN address is shown"
else bad "the user's HOME is kept; the Mac's LAN address is shown"; fi
if has "enter the setup code ABCD-1234" && ! grep -q '^sleep' "$tmp/calls"; then
  ok "the setup code of the master log is shown without waiting"
else bad "the setup code of the master log is shown without waiting"; fi
rm -f "$tmp/setup-code"
grep -qx 'VIBEM_INSTALL_OS=darwin' "$base/etc/install.conf" && ok "install.conf names darwin" || bad "install.conf names darwin"

agent "$tmp/b1" --user somebody-else
if [ "$rc" != 0 ] && has "--user somebody-else needs root on macOS"; then ok "--user of another user needs root"; else bad "--user of another user needs root"; fi

agent "$tmp/b2"
if [ "$rc" = 0 ] && [ "$(readlink "$base/app/current")" = releases/1.0.1 ] &&
  [ "$(readlink "$base/app/previous")" = releases/1.0.0 ] &&
  grep -qx "launchctl bootout gui/501/com.vibemachine.master" "$tmp/calls" &&
  grep -qx "launchctl bootstrap gui/501 $p" "$tmp/calls"; then
  ok "an upgrade switches current, keeps previous and restarts the job"
else bad "an upgrade switches current, keeps previous and restarts the job"; cat "$tmp/out"; fi
if grep -qx "launchctl print gui/501/com.vibemachine.master" "$tmp/calls" && grep -qx "sleep 1" "$tmp/calls"; then
  ok "an upgrade waits until launchd has let go of the old job before the bootstrap"
else bad "an upgrade waits until launchd has let go of the old job before the bootstrap"; fi

: >"$tmp/bootstrap-fail-once"
agent "$tmp/b2"
if [ "$rc" = 0 ] && has "failed; retrying in 2 s" && grep -qx "sleep 2" "$tmp/calls" &&
  [ "$(grep -cx "launchctl bootstrap gui/501 $p" "$tmp/calls")" = 2 ]; then
  ok "a refused bootstrap is retried"
else bad "a refused bootstrap is retried"; cat "$tmp/out"; fi

agent "$base/app/current" --uninstall
if [ "$rc" = 0 ] && [ ! -e "$p" ] && [ ! -e "$base/app" ] && [ -d "$base/data/master" ] &&
  grep -qx "launchctl bootout gui/501/com.vibemachine.master" "$tmp/calls"; then
  ok "--uninstall boots the job out and keeps the data"
else bad "--uninstall boots the job out and keeps the data"; fi
agent "$tmp/b1" --uninstall --purge
if [ "$rc" = 0 ] && [ ! -e "$base/data" ] && [ ! -e "$base/etc" ] && [ ! -e "$base" ]; then ok "--purge removes data, settings and ~/Library/VibeMachine-native"; else bad "--purge removes data and settings"; fi

# ── LaunchDaemon install (root; paths under $tmp) ────────────────────────────
r="$tmp/root"
daemon() {
  rc=0
  : >"$tmp/calls"
  b="$1"
  shift
  VIBEM_INSTALL_UID=0 sh "$b/install.sh" --prefix "$r/opt" --data "$r/data" --etc "$r/etc" --bin "$r/bin" \
    --launchd-dir "$r/LaunchDaemons" "$@" >"$tmp/out" 2>&1 || rc=$?
}
daemon "$tmp/b1" --role master
dp="$r/LaunchDaemons/com.vibemachine.master.plist"
if [ "$rc" = 0 ] && has "created system user vibemachine" && [ -e "$tmp/users/vibemachine" ] &&
  grep -q 'dscl . -create /Users/vibemachine UniqueID 400' "$tmp/calls" &&
  grep -q 'dscl . -create /Users/vibemachine IsHidden 1' "$tmp/calls" &&
  grep -qF '<key>UserName</key><string>vibemachine</string>' "$dp" &&
  grep -qF "<key>HOME</key><string>$r/data</string>" "$dp" &&
  grep -qx "launchctl bootstrap system $dp" "$tmp/calls"; then
  ok "LaunchDaemon install: hidden user vibemachine, UserName, system domain"
else
  bad "LaunchDaemon install: hidden user vibemachine, UserName, system domain"
  cat "$tmp/calls"
fi
if has "The one-time setup code is in the master log: grep 'Setup code:' $r/data/logs/vibemachine-master.log" &&
  [ "$(grep -cx "sleep 1" "$tmp/calls")" = 10 ]; then
  ok "without a setup code in the log it waits 10 s, then names the log"
else bad "without a setup code in the log it waits 10 s, then names the log"; fi
daemon "$tmp/b1" --role master --uninstall --purge
if [ "$rc" = 0 ] && [ ! -e "$tmp/users/vibemachine" ] && has "removed system user vibemachine" && [ ! -e "$dp" ]; then
  ok "--purge removes the user it created"
else bad "--purge removes the user it created"; fi

daemon "$tmp/b1" --role master --user root --allow-root-runs
if [ "$rc" = 0 ] && [ -e "$tmp/users/vibem" ] && has "created system user vibem (host runs of root services)" &&
  ! grep -q '^VIBEM_HOST_RUNTIME=off' "$r/etc/vibemachine.env" && grep -qx 'VIBEM_INSTALL_RUN_USER_CREATED=vibem' "$r/etc/install.conf"; then
  ok "--user root --allow-root-runs creates the host-run user vibem"
else bad "--user root --allow-root-runs creates the host-run user vibem"; fi
daemon "$tmp/b1" --role master --uninstall --purge
if [ "$rc" = 0 ] && [ ! -e "$tmp/users/vibem" ]; then ok "--purge removes the host-run user"; else bad "--purge removes the host-run user"; fi

if [ "$fails" -gt 0 ]; then
  echo "$fails native macOS installer check(s) failed"
  exit 1
fi
echo "all native macOS installer checks passed"
