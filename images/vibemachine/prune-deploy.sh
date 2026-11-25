#!/bin/sh
# Trims a `pnpm deploy` bundle for the runtime image (keeps it lean; no hard size budget since decision 35):
# - better-sqlite3: drop the SQLite C sources and the prebuilt binaries of other platforms;
# - drizzle-orm: drop source maps, CommonJS builds and type declarations (the master runs ESM JS only).
# Usage: prune-deploy.sh <deploy dir>
set -eu
dir=$1
platform=$(node -p 'process.platform + "-" + process.arch')
for d in "$dir"/node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3; do
  [ -d "$d" ] || continue
  rm -rf "$d/deps" "$d/src"
  if [ -d "$d/prebuilds" ]; then
    find "$d/prebuilds" -type f ! -name "$platform.node" -delete
  fi
done
for d in "$dir"/node_modules/.pnpm/drizzle-orm@*/node_modules/drizzle-orm; do
  [ -d "$d" ] || continue
  find "$d" -type f \( -name '*.map' -o -name '*.cjs' -o -name '*.d.ts' -o -name '*.d.cts' \) -delete
done
