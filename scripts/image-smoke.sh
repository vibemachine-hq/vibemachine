#!/usr/bin/env bash
# Smoke check of one built image, per architecture (task VM-61: .github/workflows/images.yml runs it on the native
# amd64 and arm64 runners before anything is pushed; it works the same on a dev machine or inside a run).
#   scripts/image-smoke.sh vibemachine     <image> [--arch amd64|arm64] [--commit <sha>] [--version <ident>]
#   scripts/image-smoke.sh vibemachine-run <image> [--arch …] [--commit …] [--version …]
# Both: the image's architecture and its OCI labels (revision = the commit, version = the build identity
# `<version>+<short sha>` of scripts/build-info.mjs, source set). vibemachine: a throwaway memory-capped container
# (vibem-test-image-smoke-<pid>, default role master+node, no Docker socket, no published port) must answer
# GET /api/v1/health, /api/v1/version must carry the same commit and identity, and git, the docker CLI + buildx and
# `vibem` must be in the image, an unknown uid gets a passwd entry ssh accepts (VM-1325) (the rest of compose-smoke.sh needs the host's Docker socket and stays there).
# vibemachine-run: scripts/run-image-smoke.sh --no-build on the image (tools, Playwright drives Chromium, any uid).
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
  echo "usage: $0 vibemachine|vibemachine-run <image> [--arch <arch>] [--commit <sha>] [--version <ident>]" >&2
  exit 64
}
[[ $# -ge 2 ]] || usage
kind=$1 image=$2
shift 2
arch='' commit='' version=''
while [[ $# -gt 0 ]]; do
  case $1 in
    --arch) arch=${2:?}; shift 2 ;;
    --commit) commit=${2:?}; shift 2 ;;
    --version) version=${2:?}; shift 2 ;;
    *) usage ;;
  esac
done
case $kind in vibemachine | vibemachine-run) ;; *) usage ;; esac

fail() {
  echo "FAIL: $*" >&2
  exit 1
}
label() { docker image inspect --format "{{index .Config.Labels \"$1\"}}" "$image"; }

docker image inspect "$image" >/dev/null 2>&1 || fail "image ${image} not found"
got_arch=$(docker image inspect --format '{{.Architecture}}' "$image")
[[ -z $arch || $got_arch == "$arch" ]] || fail "image arch ${got_arch}, expected ${arch}"
revision=$(label org.opencontainers.image.revision)
ident=$(label org.opencontainers.image.version)
source=$(label org.opencontainers.image.source)
[[ -n $revision && -n $ident ]] || fail "labels without revision/version: revision='${revision}' version='${ident}'"
[[ -z $commit || $revision == "$commit" ]] || fail "label revision ${revision}, expected ${commit}"
[[ -z $version || $ident == "$version" ]] || fail "label version ${ident}, expected ${version}"
[[ -n $source ]] || fail "label org.opencontainers.image.source is empty"
printf '%-12s %s\n' image "$image" arch "$got_arch" revision "$revision" version "$ident" source "$source"

if [[ $kind == vibemachine-run ]]; then
  VIBEM_SMOKE_IMAGE="$image" scripts/run-image-smoke.sh --no-build
  exit 0
fi

name="vibem-test-image-smoke-$$"
cleanup() { docker rm -f "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker run -d --name "$name" --memory 1g --memory-swap 1g --pids-limit 1024 \
  -e VIBEM_SETUP_TOOLS=none -e VIBEM_SCHEDULER=0 "$image" >/dev/null
# Through the container itself (Node's fetch), so no published port is needed (inside runs those bind to the host).
get() {
  docker exec "$name" node -e "fetch('http://127.0.0.1:'+(process.env.VIBEM_PORT||3100)+'$1')
    .then(async r=>{const t=await r.text();if(!r.ok)process.exit(1);process.stdout.write(t)},()=>process.exit(1))"
}
health=
for _ in $(seq 90); do
  [[ $(docker inspect --format '{{.State.Running}}' "$name" 2>/dev/null) == true ]] || {
    docker logs --tail 80 "$name" >&2 || true
    fail "the container exited"
  }
  if health=$(get /api/v1/health 2>/dev/null); then break; fi
  health=
  sleep 1
done
[[ -n $health ]] || {
  docker logs --tail 80 "$name" >&2 || true
  fail "/api/v1/health did not answer within 90 s"
}
echo "health: ${health}"
ver=$(get /api/v1/version) || fail "/api/v1/version did not answer"
echo "version: ${ver}"
grep -q "\"commit\":\"${revision}\"" <<<"$ver" || fail "/version has no commit ${revision}"
grep -q "\"build\":\"${ident}\"" <<<"$ver" || fail "/version has no build identity ${ident}"
check() {
  local what=$1 out
  shift
  out=$(docker exec "$name" "$@" 2>&1 | head -n1) || fail "${what}: ${out}"
  printf '%-12s %s\n' "$what" "$out"
}
check git git --version
check docker docker --version
check buildx docker buildx version
check vibem vibem --version
[[ $(docker exec "$name" vibem --version) == *"${ident%%+*}"* ]] || fail "vibem --version does not name ${ident%%+*}"
[[ $(docker exec "$name" id -u) != 0 ]] || fail "the master runs as root"
# A uid the image does not know (compose's VIBEM_UID, task VM-1325): the entrypoint gives it a passwd entry, so
# OpenSSH's ssh starts ("No user exists for uid …" otherwise); no setuid/setgid binary is left in the image.
uidcheck=$(docker run --rm --memory 128m --user 4242:4243 -e VIBEM_SETUP_TOOLS=none "$image" \
  sh -c 'getent passwd "$(id -u)" && ssh -T -G example.com >/dev/null 2>&1 && echo ssh-ok') ||
  fail "an arbitrary uid gets no passwd entry or ssh refuses it: ${uidcheck}"
[[ $uidcheck == *ssh-ok* ]] || fail "ssh does not start as uid 4242: ${uidcheck}"
printf '%-12s %s\n' uid-4242 "${uidcheck%%$'\n'*}"
suid=$(docker run --rm --memory 128m --entrypoint find "$image" / -xdev -type f -perm /6000 2>/dev/null || true)
[[ -z $suid ]] || fail "setuid/setgid binaries in the image (its /etc/passwd is writable): ${suid}"
size=$(docker image inspect --format '{{.Size}}' "$image")
echo "image smoke passed: ${image} (${got_arch}, $((size / 1024 / 1024)) MiB)"
