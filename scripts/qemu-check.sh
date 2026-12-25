#!/usr/bin/env bash
# Prints whether containers of a platform run on this Docker host (natively or under QEMU/binfmt).
# Usage: scripts/qemu-check.sh <linux/amd64|linux/arm64|amd64|arm64> [image]
# Exit 0 = runs ("ok <platform> <uname -m>"), 1 = does not run ("no <platform>: <reason>").
# Probed through Docker (uname -m), not /proc/sys/fs/binfmt_misc, which is empty inside run containers.
# Without an image it probes with Docker's node image of the architecture (arm64v8/node, amd64/node): `--platform` on the
# shared node:22-bookworm-slim would pull it over the engine's native one (VM-2915).
# Never registers binfmt or starts privileged containers (CLAUDE.md rule 4). Source it for qemu_platform_runs().
qemu_platform_runs() {
  local platform="$1" image="${2:-${VIBEM_QEMU_CHECK_IMAGE:-}}" want out
  case "$platform" in amd64|arm64) platform="linux/$platform" ;; esac
  case "$platform" in
    linux/amd64) want=x86_64; image="${image:-amd64/node:22-bookworm-slim}" ;;
    linux/arm64) want=aarch64; image="${image:-arm64v8/node:22-bookworm-slim}" ;;
    *) echo "no ${platform}: unsupported platform"; return 1 ;;
  esac
  command -v docker >/dev/null 2>&1 || { echo "no ${platform}: docker CLI missing"; return 1; }
  out="$(timeout 120 docker run --rm --platform "$platform" --memory 64m --entrypoint uname "$image" -m 2>/dev/null || true)"
  if [ "$out" = "$want" ]; then echo "ok ${platform} ${out}"; return 0; fi
  echo "no ${platform}: uname -m in ${image} gave '${out:-nothing}' (image not cached, or no binfmt/qemu-user on the host: CONTRIBUTING.md, \"Foreign-architecture tests under QEMU\")"
  return 1
}
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  [ $# -ge 1 ] || { echo "usage: $0 <platform> [image]" >&2; exit 2; }
  qemu_platform_runs "$@"
fi
