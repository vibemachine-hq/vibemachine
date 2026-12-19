#!/usr/bin/env bash
# Native bundles of a published release (task VM-1484, docs/RELEASING.md, docs/INSTALL-NATIVE.md).
#   scripts/release-bundles.sh build <image ref> <version> <out dir> [arch…]
#       `vibemachine-<version>-linux-<arch>.tar.gz` + `.sha256` per arch (default amd64 arm64) from the published
#       multi-arch image: each arch's image is pulled (`--platform`, nothing runs: scripts/native-bundle.sh only
#       copies files out of a created container) and cut with scripts/native-bundle.sh, so one runner makes both.
#   scripts/release-bundles.sh sums <assets dir>
#       Adds every bundle in <dir> (linux and darwin, VM-2168) to <dir>/SHA256SUMS (once), next to install.sh and the
#       compose files. The darwin bundles are built on macOS runners (scripts/native-bundle-darwin.sh, images.yml).
set -euo pipefail
here="$(pwd)"
cd "$(dirname "$0")/.."
abs() { case "$1" in /*) printf '%s' "$1" ;; *) printf '%s/%s' "$here" "$1" ;; esac; }

cmd="${1:-}"
case "$cmd" in
  build)
    ref="${2:?usage: release-bundles.sh build <image ref> <version> <out dir> [arch…]}"
    version="${3:?version}"
    out="$(abs "${4:?out dir}")"
    shift 4
    arches=("$@")
    [ "${#arches[@]}" -gt 0 ] || arches=(amd64 arm64)
    mkdir -p "$out"
    # A local copy of the ref (a shared Docker) points at the host's arch again afterwards.
    had=0
    docker image inspect "$ref" >/dev/null 2>&1 && had=1
    for arch in "${arches[@]}"; do
      local_ref="vibem-bundle-src:${arch}"
      docker pull -q --platform "linux/${arch}" "$ref" >/dev/null
      docker tag "$ref" "$local_ref"
      got="$(docker image inspect -f '{{.Architecture}}' "$local_ref")"
      [ "$got" = "$arch" ] || { echo "release-bundles: $ref for linux/$arch is $got" >&2; exit 1; }
      # A release (X.Y.Z, X.Y.Z-rc.N) is its main build retagged: the bundle is stamped with it (VM-1589).
      stamp=()
      [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?$ ]] && stamp=(--release)
      file="$(scripts/native-bundle.sh --image "$local_ref" --version "$version" "${stamp[@]}" --out "$out" | tail -n1)"
      docker image rm "$local_ref" >/dev/null 2>&1 || true
      echo "release-bundles: $file ($(du -h "$file" | cut -f1))"
    done
    if [ "$had" = 1 ]; then docker pull -q "$ref" >/dev/null; else docker image rm "$ref" >/dev/null 2>&1 || true; fi
    ;;
  sums)
    dir="$(abs "${2:?usage: release-bundles.sh sums <assets dir>}")"
    sums="$dir/SHA256SUMS"
    touch "$sums"
    for f in "$dir"/vibemachine-*-linux-*.tar.gz "$dir"/vibemachine-*-darwin-*.tar.gz; do
      [ -e "$f" ] || continue
      name="$(basename "$f")"
      grep -q "  $name\$" "$sums" || (cd "$dir" && sha256sum "$name") >>"$sums"
    done
    ;;
  *)
    echo "usage: release-bundles.sh build <image ref> <version> <out dir> [arch…] | sums <assets dir>" >&2
    exit 64
    ;;
esac
