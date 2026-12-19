#!/usr/bin/env bash
# macOS native bundle (task VM-2168): `vibemachine-<version>-darwin-<arch>.tar.gz` (+ `.sha256`) built from this
# checkout on a Mac of that architecture (the darwin bundle jobs of .github/workflows/images.yml: macos-15 for arm64,
# macos-15-intel for amd64). The Linux bundles are cut from the published images (scripts/native-bundle.sh); there is
# no macOS image, so this builds what images/vibemachine/Dockerfile builds, natively:
#   pnpm install --frozen-lockfile, pnpm -r build (the build stamp from VIBEM_BUILD_* like the image's build args),
#   pnpm deploy of the master and the CLI (+ prune-deploy.sh: better-sqlite3 keeps the darwin binary), the web dist and
#   the provisioning probe (Linux executables for the machines a master provisions);
#   node/bin/node: the official darwin Node.js of the same version as the build's `node` (the native modules were built
#   for its ABI), from nodejs.org, checked against its SHASUMS256.txt, with its npm (node/lib/node_modules/npm,
#   node/bin/npm): the node installs the darwin tools of macOS host runs with it (task VM-2169; Linux bundles have none,
#   their tools install in run-image containers);
#   app/bin/gitleaks: gitleaks darwin, pinned by sha256 like the image's Linux one (MIT, THIRD_PARTY.md);
#   images/native/install.sh, VERSION, ARCH and OS (= darwin: the installer refuses a bundle of the other OS).
#
#   scripts/native-bundle-darwin.sh [--out dist-native] [--version <v>] [--release] [--no-build]
#
# --version defaults to `node scripts/build-info.mjs --ident` of this checkout. --release (with --version X.Y.Z[-rc.N])
# stamps every dist/build-info.json as that release, like scripts/native-bundle.sh --release. --no-build reuses the
# packages' dist/ (a build done before, e.g. by the CI job's own step).
set -euo pipefail
cd "$(dirname "$0")/.."

out=dist-native
version=""
release=0
build=1
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    --version) version="$2"; shift 2 ;;
    --release) release=1; shift ;;
    --no-build) build=0; shift ;;
    *) echo "usage: $0 [--out <dir>] [--version <v>] [--release] [--no-build]" >&2; exit 2 ;;
  esac
done
[ "$(uname -s)" = Darwin ] || { echo "native-bundle-darwin: build it on macOS (this is $(uname -s))" >&2; exit 2; }
case "$(uname -m)" in
  arm64) arch=arm64; node_arch=arm64; g_arch=arm64; g_sha=b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5 ;;
  x86_64) arch=amd64; node_arch=x64; g_arch=x64; g_sha=dfe101a4db2255fc85120ac7f3d25e4342c3c20cf749f2c20a18081af1952709 ;;
  *) echo "native-bundle-darwin: unsupported architecture $(uname -m)" >&2; exit 2 ;;
esac
# The same gitleaks as images/vibemachine/Dockerfile.
GITLEAKS_VERSION=8.30.1
[ "$(node -p process.arch)" = "$node_arch" ] ||
  { echo "native-bundle-darwin: node is $(node -p process.arch), this Mac is $node_arch (Rosetta?)" >&2; exit 2; }
node_version="$(node -p process.version)"
case "$node_version" in v22.*) ;; *) echo "native-bundle-darwin: the bundle carries Node.js 22, this node is $node_version" >&2; exit 2 ;; esac

if [ -z "$version" ]; then version="$(node scripts/build-info.mjs --ident 2>/dev/null || true)"; fi
if [ -z "$version" ]; then version="$(node -p 'require("./package.json").version')"; fi
version="${version//[^A-Za-z0-9.+_-]/-}"
name="vibemachine-${version}-darwin-${arch}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
root="$work/$name"
mkdir -p "$root/app/bin" "$root/node/bin"

if [ "$build" = 1 ]; then
  echo "native-bundle-darwin: building $version (darwin/$arch)"
  pnpm install --frozen-lockfile
  pnpm -r --workspace-concurrency=2 build
  node scripts/latin1-dist.mjs packages/shared/dist packages/agent-adapters/dist packages/master/dist packages/node/dist
fi
[ -f packages/master/dist/main.js ] && [ -d packages/web/dist ] ||
  { echo "native-bundle-darwin: no build in packages/*/dist (drop --no-build)" >&2; exit 2; }

# The app as the image has it (/app/master, /app/cli, /app/web, /app/probe).
pnpm --filter @vibem/master --prod deploy --legacy "$root/app/master"
test -f "$root/app/master/drizzle/meta/_journal.json"
sh images/vibemachine/prune-deploy.sh "$root/app/master"
pnpm --filter @vibem/cli --prod deploy --legacy "$root/app/cli"
cp -R packages/web/dist "$root/app/web"
# Linux probes (the master serves them to the Linux machines it provisions); the official Linux Node.js of both arches.
node packages/node/build-probe.mjs "$root/app/probe" --arch arm64,amd64

# Node.js: the official darwin build of this version.
nbase="https://nodejs.org/dist/$node_version"
nname="node-$node_version-darwin-$node_arch"
curl -fsSLo "$work/SHASUMS256.txt" "$nbase/SHASUMS256.txt"
curl -fsSLo "$work/$nname.tar.gz" "$nbase/$nname.tar.gz"
want="$(awk -v f="$nname.tar.gz" '$2 == f { print $1 }' "$work/SHASUMS256.txt")"
[ -n "$want" ] || { echo "native-bundle-darwin: no checksum for $nname.tar.gz" >&2; exit 1; }
(cd "$work" && echo "$want  $nname.tar.gz" | shasum -a 256 -c - >/dev/null) ||
  { echo "native-bundle-darwin: $nname.tar.gz does not match its checksum" >&2; exit 1; }
tar -xzf "$work/$nname.tar.gz" -C "$work" "$nname/bin/node" "$nname/lib/node_modules/npm"
mv "$work/$nname/bin/node" "$root/node/bin/node"
mkdir -p "$root/node/lib/node_modules"
mv "$work/$nname/lib/node_modules/npm" "$root/node/lib/node_modules/npm"
ln -s ../lib/node_modules/npm/bin/npm-cli.js "$root/node/bin/npm"
rm -rf "${work:?}/$nname" "$work/$nname.tar.gz" "$work/SHASUMS256.txt"

# gitleaks darwin, pinned.
curl -fsSLo "$work/gitleaks.tgz" \
  "https://github.com/gitleaks/gitleaks/releases/download/v${GITLEAKS_VERSION}/gitleaks_${GITLEAKS_VERSION}_darwin_${g_arch}.tar.gz"
(cd "$work" && echo "$g_sha  gitleaks.tgz" | shasum -a 256 -c - >/dev/null) ||
  { echo "native-bundle-darwin: gitleaks does not match its pinned sha256" >&2; exit 1; }
tar -xzf "$work/gitleaks.tgz" -C "$root/app/bin" gitleaks
rm -f "$work/gitleaks.tgz"

if [ "$release" = 1 ]; then
  stamped=0
  while IFS= read -r f; do
    node scripts/build-info.mjs --restamp "$f" "$version"
    stamped=$((stamped + 1))
  done < <(find "$root/app" -type f -path '*/dist/build-info.json')
  [ "$stamped" -gt 0 ] || { echo "native-bundle-darwin: no dist/build-info.json to stamp as $version" >&2; exit 2; }
fi
chmod 755 "$root/node/bin/node" "$root/app/master/dist/main.js" "$root/app/bin/gitleaks" "$root/app/cli/dist/bundle/vibem.mjs"
"$root/node/bin/node" --version >/dev/null
"$root/node/bin/node" "$root/node/lib/node_modules/npm/bin/npm-cli.js" --version >/dev/null
"$root/app/bin/gitleaks" version >/dev/null
cp images/native/install.sh "$root/install.sh"
chmod 755 "$root/install.sh"
printf '%s\n' "$version" >"$root/VERSION"
printf '%s\n' "$arch" >"$root/ARCH"
printf 'darwin\n' >"$root/OS"
mkdir -p "$out"
# No AppleDouble (._*) files, root-owned entries like the Linux bundles.
COPYFILE_DISABLE=1 tar -C "$work" --uid 0 --gid 0 -czf "$out/$name.tar.gz" "$name"
(cd "$out" && shasum -a 256 "$name.tar.gz" >"$name.tar.gz.sha256")
echo "$out/$name.tar.gz"
