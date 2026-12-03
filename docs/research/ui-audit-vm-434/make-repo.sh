#!/bin/bash
# UI audit VM-434: builds a synthetic repo for Workbench › Files and lays it out as a node mirror
# (<node data>/workspaces/<slug>/mirrors/<repo>.git, remote branches as refs/remotes/origin/*, like
# WorkspaceManager.syncMirror). Research tool.   make-repo.sh <node-data-dir> <project-slug> <repo-name>
set -e
DATA=$1; SLUG=$2; NAME=$3
SRC=$(mktemp -d); cd "$SRC"
git init -q -b main . && git config user.email audit@example.com && git config user.name audit
png() { # png <file> <w> <h> <r> <g> <b>  — solid PNG via python stdlib
  python3 -I - "$@" <<'PY'
import sys, zlib, struct
f, w, h, r, g, b = sys.argv[1], *map(int, sys.argv[2:])
raw = b''.join(b'\x00' + bytes([r, g, b]) * w for _ in range(h))
def chunk(t, d): return struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
open(f, 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))
PY
}
mkdir -p src/checkout/vat src/components/cart docs/screenshots public assets/fonts \
  "src/a/very/deeply/nested/directory/structure/that/goes/on/for/a/while/and/then/some/more"
cat > README.md <<'MD'
# Storefront

A demo shop for the UI audit. **Markdown** with a table:

| Country | VAT |
|---|---|
| DE | 19 % |
| UA | 20 % |

```ts
export const vat = (net: number, rate: number) => Math.round(net * rate) / 100;
```
MD
for i in $(seq 1 180); do echo "export const item$i = $i;" > "src/components/cart/Item$i.tsx"; done
printf 'export function vat(net: number, rate: number): number {\n  return Math.round(net * rate) / 100;\n}\n' > src/checkout/vat/index.ts
python3 -I -c "print('const x = \"' + 'y' * 5000 + '\";')" > src/checkout/very-long-line.ts
python3 -I -c "
for i in range(4000): print(f'line {i}: some log text that repeats to make a long file')" > docs/long-file.txt
echo 'deep' > "src/a/very/deeply/nested/directory/structure/that/goes/on/for/a/while/and/then/some/more/file-with-a-very-long-name-for-the-layout-check-of-the-tree-and-the-viewer-header.ts"
png docs/screenshots/cart-desktop.png 1280 800 240 240 250
png docs/screenshots/cart-phone.png 390 844 240 240 250
head -c 3000000 /dev/urandom > assets/big-video.bin
head -c 2048 /dev/urandom > assets/fonts/inter.woff2
printf '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><circle cx="32" cy="32" r="30" fill="#6b5"/></svg>' > public/logo.svg
ln -s ../README.md docs/readme-link.md
echo '{"name":"storefront","version":"1.0.0"}' > package.json
git add -A && git commit -qm 'initial storefront'
git checkout -qb vibem/run-01M8AUDITRUN000000000000
printf 'export function vat(net: number, rate: number, reverseCharge = false): number {\n  if (reverseCharge) return 0;\n  return Math.round(net * rate) / 100;\n}\n' > src/checkout/vat/index.ts
png docs/screenshots/cart-desktop.png 1280 800 200 230 255
png docs/screenshots/cart-new.png 800 600 255 220 200
git rm -q src/components/cart/Item1.tsx
git mv src/components/cart/Item2.tsx src/components/cart/ItemRenamed.tsx
for i in $(seq 3 40); do echo "export const item$i = $i * 2;" > "src/components/cart/Item$i.tsx"; done
git add -A && git commit -qm 'checkout: reverse charge, new cart screenshots'
git checkout -q main
M="$DATA/workspaces/$SLUG/mirrors/$NAME.git"; rm -rf "$M"; mkdir -p "$(dirname "$M")"
git clone -q --bare "$SRC" "$M"
git -C "$M" config remote.origin.fetch '+refs/heads/*:refs/remotes/origin/*'
git -C "$M" fetch -q origin
git -C "$M" for-each-ref --format='%(refname)' refs/heads | while read -r r; do git -C "$M" update-ref -d "$r"; done
git -C "$M" for-each-ref --format='%(refname)'
rm -rf "$SRC"
