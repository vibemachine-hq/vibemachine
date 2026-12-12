#!/usr/bin/env bash
# Native release bundle (SPEC §3.4, task VM-582): `vibemachine-<version>-linux-<arch>.tar.gz` (+ `.sha256`) from a
# built vibemachine image of that architecture — its /app (master with production node_modules, CLI, web UI, probes),
# its Node.js 22 binary and its gitleaks (app/bin, VM-906) — plus images/native/install.sh. The image is built
# natively per arch (CLAUDE.md rule 4), so the native modules in the bundle match; the bundle needs glibc ≥ the
# image's (Debian bookworm).
#
#   scripts/native-bundle.sh [--image vibemachine:dev] [--out dist-native] [--version <v>] [--release]
#
# --release (VM-1589, with --version X.Y.Z[-rc.N]): the image is a release, i.e. the main build of the tagged commit
# with its nightly stamp; every dist/build-info.json in the bundle is stamped as that release (version, release=true),
# so the native master and node report it.
# --version defaults to the image's version label, else the identity of the image's build stamp
# (`/app/master/dist/build-info.json`: `<version>+<sha>`, what its master and nodes report as their build), else
# `node scripts/build-info.mjs --ident` of this checkout.
set -euo pipefail
cd "$(dirname "$0")/.."

image=vibemachine:dev
out=dist-native
version=""
release=0
while [ $# -gt 0 ]; do
  case "$1" in
    --image) image="$2"; shift 2 ;;
    --out) out="$2"; shift 2 ;;
    --version) version="$2"; shift 2 ;;
    --release) release=1; shift ;;
    *) echo "usage: $0 [--image <image>] [--out <dir>] [--version <v>] [--release]" >&2; exit 2 ;;
  esac
done
command -v docker >/dev/null || { echo "no docker CLI on PATH" >&2; exit 2; }
docker image inspect "$image" >/dev/null 2>&1 || { echo "image $image not found" >&2; exit 2; }
arch="$(docker image inspect -f '{{.Architecture}}' "$image")"

work="$(mktemp -d)"
cid=""
cleanup() {
  if [ -n "$cid" ]; then docker rm -f "$cid" >/dev/null 2>&1 || true; fi
  rm -rf "$work"
}
trap cleanup EXIT
cid="$(docker create --memory 64m "$image")"
# The image's own build identity: its version label (set by deploy builds, task VM-533), else the build stamp the image
# carries (dist/build-info.json: the same version and commit its master and node report, VM-671), else this checkout's.
if [ -z "$version" ]; then
  version="$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' "$image" 2>/dev/null || true)"
fi
if [ "$version" = "<no value>" ]; then version=""; fi
if [ -z "$version" ] && docker cp "$cid:/app/master/dist/build-info.json" "$work/build-info.json" 2>/dev/null; then
  version="$(node scripts/build-info.mjs --ident-of "$work/build-info.json" 2>/dev/null || true)"
fi
if [ -z "$version" ]; then version="$(node scripts/build-info.mjs --ident 2>/dev/null || true)"; fi
if [ -z "$version" ]; then version="$(node -p 'require("./package.json").version')"; fi
version="${version//[^A-Za-z0-9.+_-]/-}"
name="vibemachine-${version}-linux-${arch}"
root="$work/$name"
mkdir -p "$root/app" "$root/node/bin"
for d in master cli web probe; do docker cp "$cid:/app/$d" - | tar -C "$root/app" -xf -; done
if [ "$release" = 1 ]; then
  stamped=0
  while IFS= read -r f; do
    node scripts/build-info.mjs --restamp "$f" "$version"
    stamped=$((stamped + 1))
  done < <(find "$root/app" -type f -path '*/dist/build-info.json')
  [ "$stamped" -gt 0 ] || { echo "image $image has no dist/build-info.json to stamp as $version" >&2; exit 2; }
fi
docker cp -L "$cid:/usr/local/bin/node" - | tar -C "$root/node/bin" -xf -
# gitleaks for the master's mirror pre-push scan (VM-869/VM-906): the image's pinned, checksum-checked binary
# (images/vibemachine/Dockerfile, MIT, THIRD_PARTY.md); install.sh points the master unit's VIBEM_GITLEAKS at it.
mkdir -p "$root/app/bin"
docker cp -L "$cid:/usr/local/bin/gitleaks" - 2>/dev/null | tar -C "$root/app/bin" -xf - 2>/dev/null ||
  { echo "image $image has no /usr/local/bin/gitleaks (built before VM-869?): rebuild it" >&2; exit 2; }
chmod 755 "$root/node/bin/node" "$root/app/master/dist/main.js" "$root/app/bin/gitleaks"
cp images/native/install.sh "$root/install.sh"
chmod 755 "$root/install.sh"
printf '%s\n' "$version" >"$root/VERSION"
printf '%s\n' "$arch" >"$root/ARCH"
mkdir -p "$out"
tar -C "$work" --owner=0 --group=0 --numeric-owner -czf "$out/$name.tar.gz" "$name"
(cd "$out" && sha256sum "$name.tar.gz" >"$name.tar.gz.sha256")
echo "$out/$name.tar.gz"
