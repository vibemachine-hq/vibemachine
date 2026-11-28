#!/usr/bin/env bash
# Provisioning probe end to end (tasks 420/503/504): builds the probe for this machine's architecture
# (packages/node/build-probe.mjs → /var/tmp/vibem-probe-it), the systemd test image vibem-test-systemd:dev (from
# debian:bookworm-slim; kept for the next run, `docker rmi vibem-test-systemd:dev` removes it), then runs
# packages/master/test/probe-systemd.it.test.ts, which starts and removes the container vibem-test-probe (256 MB).
set -euo pipefail
cd "$(dirname "$0")/.."
out=/var/tmp/vibem-probe-it
image=vibem-test-systemd:dev
arch=$(uname -m)
case "$arch" in aarch64|arm64) arch=arm64 ;; x86_64|amd64) arch=amd64 ;; *) echo "unsupported arch $arch" >&2; exit 2 ;; esac
node packages/node/build-probe.mjs "$out" --arch "$arch" >/dev/null
if ! docker image inspect "$image" >/dev/null 2>&1; then
  docker build -q -t "$image" - >/dev/null <<'DOCKERFILE'
FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends systemd systemd-sysv curl ca-certificates gzip util-linux \
 && rm -rf /var/lib/apt/lists/* \
 && systemctl mask systemd-logind.service getty.target console-getty.service systemd-udevd.service \
    systemd-networkd.service systemd-resolved.service
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
DOCKERFILE
fi
trap 'docker rm -f vibem-test-probe >/dev/null 2>&1 || true' EXIT
VIBEM_IT_PROBE_DIR="$out" pnpm vitest run packages/master/test/probe-systemd.it.test.ts
