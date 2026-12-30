#!/usr/bin/env bash
# Test devices against real daemons (task VM-3120): one throwaway container `vibem-test-devices` (256 MB) with Debian's
# adbd (Android's own ADB daemon) and sshd, then packages/master/test/test-devices.it.test.ts: the master checks both
# devices, a run takes them with the real CLI (adb, ssh) and reads facts, a second run is refused. Needs adb and ssh on
# PATH (`vibem tool add android-tools`). Runs inside runs with docker_in_run only: the daemons are reached by container
# name. This adbd asks for no key, so accepting one and pairing stay a check on a real device.
set -euo pipefail
cd "$(dirname "$0")/.."
# shellcheck source=it-docker.sh
. scripts/it-docker.sh
it_in_run || { echo "test-devices-it: runs inside a VibeMachine run with docker_in_run only" >&2; exit 2; }
for tool in adb ssh ssh-keygen; do
  command -v "$tool" >/dev/null || { echo "no $tool on PATH (vibem tool add android-tools openssh)" >&2; exit 2; }
done
image=vibem-test-devices:dev
it_setup vibem-test-devices "${VIBEM_TEST_DEVICES_PORT:-3115}" 22
if ! docker image inspect "$image" >/dev/null 2>&1; then
  DOCKER_BUILDKIT=0 docker build -q --memory 512m -t "$image" - >/dev/null <<'DOCKERFILE'
FROM debian:trixie-slim
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends adbd openssh-server \
 && rm -rf /var/lib/apt/lists/* && mkdir -p /run/sshd /root/.ssh && chmod 700 /root/.ssh
CMD ["sh", "-c", "ADBD_PORT=5555 /usr/sbin/adbd & exec /usr/sbin/sshd -D -e -p \"$SSH_PORT\""]
DOCKERFILE
fi
keys="$(mktemp -d)"
trap 'it_cleanup; rm -rf "$keys"' EXIT
it_cleanup
it_network
ssh-keygen -q -t ed25519 -N '' -f "$keys/id"
it_run --name "$it_name" --memory 256m --memory-swap 256m --pids-limit 128 -e "SSH_PORT=$it_inner" "${it_publish[@]}" "$image"
docker exec -i "$it_name" sh -c 'cat > /root/.ssh/authorized_keys' < "$keys/id.pub"
VIBEM_IT_DEVICE_HOST="$it_host" VIBEM_IT_DEVICE_SSH_PORT="$it_port" VIBEM_IT_DEVICE_ADB_PORT=5555 \
  VIBEM_IT_DEVICE_KEY="$keys/id" pnpm vitest run packages/master/test/test-devices.it.test.ts
