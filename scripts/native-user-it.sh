#!/usr/bin/env bash
# Native install service user (task VM-1665): runs this tree's images/native/install.sh from a stub bundle (VERSION,
# ARCH, app/, a node/bin/node that only answers --version; --no-start, role master: nothing of the app runs) in plain
# Debian and Alpine containers (256 MB each, dpkg cannot unpack git in 128; `vibem-test-native-user-*`, removed
# afterwards) and checks:
#   1. a new install runs as the system user vibemachine (useradd / BusyBox adduser), in the docker group when the
#      machine has one, owning its data; no VIBEM_HOST_RUNTIME line;
#   2. an upgrade without --user keeps the user;
#   3. --user root: VIBEM_HOST_RUNTIME=off in the settings and a note; an upgrade with --allow-root-runs lifts it
#      and makes the host-run user vibem, which --purge removes (VM-2711);
#   4. an upgrade with --user vibemachine moves a root install: data chowned, settings readable by its group, units User=vibemachine;
#   5. --uninstall --purge removes the user it created;
#      and what its programs left in its home (<data>), not the other files there; with the app and the data moved it
#      finds both without options (VM-2371), also after an --uninstall that kept the data, and after a reinstall on
#      that data (VM-2938);
#   6. the units name the release's run image (VM-1848): vX.Y.Z / vX.Y.Z-rc.N for a release, the nightly's own tag,
#      VIBEM_RUN_IMAGE at install time, none for a local build's version.
#   7. git (VM-1849): the plain image has none; with its package mirror gone the install stops naming the command and
#      writes nothing, with it back the install puts git in (the network for the package mirror is needed).
# Runs on the host and inside runs (no ports, no mounts). The full bundle flow is scripts/native-install-it.sh.
#
#   scripts/native-user-it.sh [debian:bookworm-slim alpine:3.20]
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh

images=("$@")
[ ${#images[@]} -gt 0 ] || images=(debian:bookworm-slim alpine:3.20)
suffix=""
if it_in_run; then suffix="-$(printf '%s' "$VIBEM_RUN_ID" | tail -c 8 | tr '[:upper:]' '[:lower:]')"; fi
work="$(mktemp -d)"
names=()
cleanup() {
  for c in "${names[@]}"; do docker rm -f -v "$c" >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT

case "$(uname -m)" in x86_64 | amd64) arch=amd64 ;; aarch64 | arm64) arch=arm64 ;; *) arch="$(uname -m)" ;; esac
stub="$work/vibemachine-1.0.0-it-linux-$arch"
mkdir -p "$stub/app/master/dist" "$stub/app/web" "$stub/app/cli/dist/bundle" "$stub/node/bin"
echo 1.0.0-it >"$stub/VERSION"
echo "$arch" >"$stub/ARCH"
printf '#!/bin/sh\necho v22.0.0\n' >"$stub/node/bin/node"
chmod 755 "$stub/node/bin/node"
cp images/native/install.sh "$stub/install.sh"

fail() {
  echo "native-user-it: FAIL ($1) $2" >&2
  exit 1
}

for image in "${images[@]}"; do
  tag="$(printf '%s' "${image%%:*}" | tr -c 'a-z0-9' '-')"
  c="vibem-test-native-user-${tag%-}${suffix}"
  names+=("$c")
  docker rm -f -v "$c" >/dev/null 2>&1 || true
  docker run -d --name "$c" --memory 256m --platform "linux/$arch" "$image" sleep 600 >/dev/null
  docker cp "$stub" "$c:/tmp/bundle"
  run_in() { docker exec "$c" sh -c "$1"; }
  inst() { run_in "/tmp/bundle/install.sh --role master --no-start $1"; }

  # 7. git (VM-1849): no git and no package mirror → refused with the command; with the mirror → installed.
  run_in "! command -v git >/dev/null" || fail "$image" "the base image already has git"
  run_in "if [ -f /etc/apk/repositories ]; then cp /etc/apk/repositories /tmp/repos && : >/etc/apk/repositories; \
    else mkdir -p /tmp/apt && mv /etc/apt/sources.list.d /tmp/apt/ && mkdir /etc/apt/sources.list.d && \
    { ! test -f /etc/apt/sources.list || mv /etc/apt/sources.list /tmp/apt/; }; fi"
  if out="$(inst "" 2>&1)"; then fail "$image" "installed without git: $out"; fi
  case "$out" in *"git is missing and could not be installed: run apt-get install -y git"* | \
    *"git is missing and could not be installed: run apk add git"*) ;;
  *) fail "$image" "no refusal naming the command: $out" ;;
  esac
  run_in "test ! -e /opt/vibemachine && test ! -e /etc/vibemachine" || fail "$image" "the refused install wrote files"
  run_in "if [ -f /tmp/repos ]; then cp /tmp/repos /etc/apk/repositories; \
    else rm -rf /etc/apt/sources.list.d && mv /tmp/apt/* /etc/apt/; fi"

  # 1. A new install: the system user, the docker group, the data (and git, VM-1849).
  run_in "grep -q '^docker:' /etc/group || (command -v groupadd >/dev/null && groupadd --system docker || addgroup -S docker)"
  out="$(inst "")"
  case "$out" in *"created system user vibemachine"*) ;; *) fail "$image" "no system user created: $out" ;; esac
  case "$out" in *"installed git version"*) ;; *) fail "$image" "git not installed: $out" ;; esac
  run_in "git --version >/dev/null" || fail "$image" "no git after the install"
  case "$out" in *"added vibemachine to the docker group"*) ;; *) fail "$image" "not added to the docker group: $out" ;; esac
  run_in "grep -qx 'User=vibemachine' /etc/systemd/system/vibemachine-master.service" || fail "$image" "unit user"
  run_in "grep -qx VIBEM_INSTALL_USER=vibemachine /etc/vibemachine/install.conf" || fail "$image" "install.conf user"
  run_in "grep -qx VIBEM_INSTALL_USER_CREATED=1 /etc/vibemachine/install.conf" || fail "$image" "user not marked created"
  run_in "id -nG vibemachine | tr ' ' '\n' | grep -qx docker" || fail "$image" "user not in the docker group"
  [ "$(run_in 'stat -c %U /var/lib/vibemachine/master')" = vibemachine ] || fail "$image" "data not owned by the user"
  run_in "! grep -q VIBEM_HOST_RUNTIME /etc/vibemachine/vibemachine.env" || fail "$image" "host runtime line for a service user"
  run_in "id -u vibemachine | grep -vqx 0" || fail "$image" "vibemachine is root"
  case "$out" in *"note: no Docker here"*) ;; *) fail "$image" "no note about the missing Docker: $out" ;; esac

  # 2. An upgrade keeps the user.
  run_in "touch /var/lib/vibemachine/master/kept"
  out="$(inst "")"
  case "$out" in *"created system user"* | *"moved this install"*) fail "$image" "an upgrade changed the user: $out" ;; esac
  run_in "grep -qx 'User=vibemachine' /etc/systemd/system/vibemachine-master.service" || fail "$image" "upgrade unit user"

  # 3. Root services: no host runtime unless --allow-root-runs (first install or upgrade).
  inst "--uninstall --purge" >/dev/null
  run_in "! id vibemachine >/dev/null 2>&1" || fail "$image" "--purge kept the user it created"
  out="$(inst "--user root")"
  run_in "grep -qx VIBEM_HOST_RUNTIME=off /etc/vibemachine/vibemachine.env" || fail "$image" "root install without VIBEM_HOST_RUNTIME=off"
  run_in "grep -qx 'User=root' /etc/systemd/system/vibemachine-master.service" || fail "$image" "root unit user"
  case "$out" in *"host-runtime runs are off for root services"*) ;; *) fail "$image" "no note about root runs: $out" ;; esac
  inst "" >/dev/null
  run_in "grep -qx 'User=root' /etc/systemd/system/vibemachine-master.service" || fail "$image" "an upgrade left root"
  inst "--allow-root-runs" >/dev/null
  run_in "! grep -q VIBEM_HOST_RUNTIME /etc/vibemachine/vibemachine.env" || fail "$image" "--allow-root-runs kept the off line"
  run_in "grep -qx VIBEM_INSTALL_ALLOW_ROOT_RUNS=1 /etc/vibemachine/install.conf" || fail "$image" "allow not recorded"

  # Host runs of root services with an in-process node (VM-2711): the run user vibem, removed by --purge.
  inst "--uninstall --purge" >/dev/null
  out="$(run_in "/tmp/bundle/install.sh --no-start --user root --allow-root-runs")"
  if run_in "command -v useradd >/dev/null"; then
    case "$out" in *"created system user vibem (host runs"*) ;; *) fail "$image" "no host-run user: $out" ;; esac
    case "$out" in *"only runs with runtime host start"*) ;; *) fail "$image" "no note about host runs: $out" ;; esac
    run_in "/tmp/bundle/install.sh --no-start >/dev/null && grep -qx VIBEM_INSTALL_RUN_USER_CREATED=vibem /etc/vibemachine/install.conf" ||
      fail "$image" "an upgrade forgot the host-run user"
    # So does an install after an --uninstall that kept the data (VM-2938).
    inst "--uninstall" >/dev/null
    run_in "/tmp/bundle/install.sh --no-start >/dev/null && grep -qx VIBEM_INSTALL_RUN_USER_CREATED=vibem /etc/vibemachine/install.conf" ||
      fail "$image" "a reinstall forgot the host-run user"
    inst "--uninstall --purge" >/dev/null
    run_in "! id vibem >/dev/null 2>&1 && test ! -e /home/vibem" || fail "$image" "--purge kept the host-run user"
  else
    case "$out" in *"create the system user vibem"*) ;; *) fail "$image" "no note about the host-run user: $out" ;; esac
    inst "--uninstall --purge" >/dev/null
  fi
  inst "--user root --allow-root-runs" >/dev/null

  # 4. Moving a root install to the system user: data chowned, units switched.
  run_in "touch /var/lib/vibemachine/master/root-file /var/lib/vibemachine/node/root-file"
  out="$(inst "--user vibemachine")"
  case "$out" in *"moved this install from user root to vibemachine"*) ;; *) fail "$image" "no move message: $out" ;; esac
  run_in "grep -qx 'User=vibemachine' /etc/systemd/system/vibemachine-master.service" || fail "$image" "moved unit user"
  [ "$(run_in 'stat -c %U /var/lib/vibemachine/master/root-file')" = vibemachine ] || fail "$image" "master data not chowned"
  [ "$(run_in 'stat -c %U /var/lib/vibemachine/node/root-file')" = vibemachine ] || fail "$image" "node data not chowned"
  # The commands run as it (the backup of vibem self-update) and read the settings through its group (VM-2379).
  [ "$(run_in 'stat -c %U:%G:%a /etc/vibemachine/vibemachine.env')" = root:vibemachine:640 ] || fail "$image" "settings not readable after the move"

  # 5. --purge removes the user this install created.
  inst "--uninstall --purge" >/dev/null
  run_in "! id vibemachine >/dev/null 2>&1 && test ! -e /etc/vibemachine" || fail "$image" "purge after the move"
  # Moved app and data on a disk with other files (VM-2371): install.conf names them, only our own things go.
  run_in "mkdir -p /mnt/ssd/photos && echo mine >/mnt/ssd/photos/a.jpg"
  inst "--prefix /srv/vibem --data /mnt/ssd" >/dev/null
  run_in "mkdir /mnt/ssd/.cache /mnt/ssd/.config && chown vibemachine /mnt/ssd/.cache"
  out="$(run_in "/srv/vibem/current/install.sh --uninstall")"
  run_in "test ! -e /srv/vibem && test -d /mnt/ssd/master && test -f /etc/vibemachine/vibemachine.env" ||
    fail "$image" "uninstall of a moved install: $out"
  out="$(inst "--uninstall --purge")"
  run_in "test ! -e /mnt/ssd/master && test ! -e /mnt/ssd/node && test ! -e /mnt/ssd/.cache && test ! -e /etc/vibemachine" ||
    fail "$image" "--purge kept the moved data: $out"
  run_in "test -f /mnt/ssd/photos/a.jpg && test -d /mnt/ssd/.config" || fail "$image" "--purge removed other files: $out"
  case "$out" in *"kept /mnt/ssd: it still holds"*photos*) ;; *) fail "$image" "the kept directory is not named: $out" ;; esac
  run_in "! id vibemachine >/dev/null 2>&1" || fail "$image" "--purge after --uninstall kept the user it created"
  # An install after an --uninstall that kept the data still knows that it created the user (VM-2938).
  inst "" >/dev/null
  inst "--uninstall" >/dev/null
  out="$(inst "")"
  case "$out" in *"created system user"* | *"moved this install"*) fail "$image" "a reinstall changed the user: $out" ;; esac
  run_in "grep -qx VIBEM_INSTALL_USER_CREATED=1 /etc/vibemachine/install.conf" || fail "$image" "a reinstall forgot the user"
  inst "--uninstall --purge" >/dev/null
  run_in "! id vibemachine >/dev/null 2>&1" || fail "$image" "--purge after a reinstall kept the user it created"
  # 6. The run image of the release (VM-1848), moved by an upgrade; none for a local build (VERSION 1.0.0-it).
  unit_img() { run_in "sed -n 's/^Environment=VIBEM_RUN_IMAGE=//p' /etc/systemd/system/vibemachine-master.service"; }
  inst "" >/dev/null
  [ -z "$(unit_img)" ] || fail "$image" "a run image for the local version 1.0.0-it: $(unit_img)"
  run_in "echo 1.0.0 >/tmp/bundle/VERSION"
  inst "" >/dev/null
  [ "$(unit_img)" = ghcr.io/vibemachine-hq/vibemachine-run:v1.0.0 ] || fail "$image" "release run image: $(unit_img)"
  run_in "grep -qx 'Environment=VIBEM_GITLEAKS=.*' /etc/systemd/system/vibemachine-master.service ||
    ! test -x /opt/vibemachine/current/bin/gitleaks" || fail "$image" "the gitleaks line went missing"
  run_in "echo 1.0.1-rc.2 >/tmp/bundle/VERSION"
  inst "" >/dev/null
  [ "$(unit_img)" = ghcr.io/vibemachine-hq/vibemachine-run:v1.0.1-rc.2 ] || fail "$image" "rc run image: $(unit_img)"
  run_in "echo 1.0.1-nightly.20261213 >/tmp/bundle/VERSION"
  inst "" >/dev/null
  [ "$(unit_img)" = ghcr.io/vibemachine-hq/vibemachine-run:1.0.1-nightly.20261213 ] ||
    fail "$image" "nightly run image: $(unit_img)"
  run_in "VIBEM_RUN_IMAGE=registry.example.com/team/run:7 /tmp/bundle/install.sh --role master --no-start" >/dev/null
  [ "$(unit_img)" = registry.example.com/team/run:7 ] || fail "$image" "VIBEM_RUN_IMAGE not used: $(unit_img)"
  inst "--uninstall --purge" >/dev/null
  run_in "echo 1.0.0 >/tmp/bundle/VERSION && /tmp/bundle/install.sh --role node --user root --no-start --master https://master.example.com:3100 --token x 2>&1" >/dev/null
  run_in "grep -qx 'Environment=VIBEM_RUN_IMAGE=ghcr.io/vibemachine-hq/vibemachine-run:v1.0.0' /etc/systemd/system/vibemachine-node.service" ||
    fail "$image" "node unit without the run image"
  inst "--uninstall --purge" >/dev/null
  run_in "echo 1.0.0-it >/tmp/bundle/VERSION"
  echo "native-user-it: $image ok" >&2
done
echo "native-user-it: passed (${images[*]})" >&2
