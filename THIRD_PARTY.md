# Third-party code

VibeMachine's dependencies are installed from npm and must be permissively licensed (MIT, Apache-2.0, BSD-2/3-Clause,
ISC, 0BSD; see `scripts/license-policy.json`). `scripts/license-check.mjs` enforces this in the quality gate.

This file lists **code copied into this repository** from third parties (snippets, vendored files). Every entry:
source URL, licence, files in this repo, and the copyright notice required by the licence.

| Source | Licence | Files | Notice |
|---|---|---|---|
| _none yet_ | | | |

## Binaries in the `vibemachine` image (task VM-291)
Not code in this repository: `images/vibemachine/Dockerfile` downloads them at build time, pinned by version and
sha256 per architecture, and copies only these files into the image.

| Binary | Source | Licence | Path in the image |
|---|---|---|---|
| `docker` CLI 29.10.1 | download.docker.com static build (docker/cli) | Apache-2.0 | `/usr/local/bin/docker` |
| `docker-buildx` v0.39.1 | github.com/docker/buildx releases | Apache-2.0 | `/usr/local/lib/docker/cli-plugins/docker-buildx` |
| `gitleaks` 8.30.1 | github.com/gitleaks/gitleaks releases | MIT | `/usr/local/bin/gitleaks` (mirror push scan, VM-869; the native bundle copies it to `app/bin/gitleaks`, VM-906) |
| `trivy` 0.77.0 | github.com/aquasecurity/trivy releases | Apache-2.0 | `/usr/local/bin/trivy` (periodic dependency vulnerability scan, VM-1134; its vulnerability DB is downloaded to `<data>/trivy-cache` on the first scan; not in the native bundle) |

## Fonts (OFL-1.1, decision 62)
OFL-1.1 is allowed for **font assets only**, by package name in `fontAssets` of `scripts/license-policy.json`. The
web UI imports them from npm; Vite bundles the woff2 subsets into `packages/web/dist/assets/` (self-hosted, no
requests to Google Fonts or any CDN). The licence text and copyright notices ship with the UI as
`/licenses/OFL-1.1.txt` (`packages/web/public/licenses/OFL-1.1.txt`).

| Font | Package | Licence | Notice |
|---|---|---|---|
| Inter (variable, `wght`) | `@fontsource-variable/inter` 5.3.0 | OFL-1.1 | Copyright 2016 The Inter Project Authors (https://github.com/rsms/inter) |
| JetBrains Mono (variable, `wght`) | `@fontsource-variable/jetbrains-mono` 5.3.0 | OFL-1.1 | Copyright 2020 The JetBrains Mono Project Authors (https://github.com/JetBrains/JetBrainsMono) |

## Dev-only exceptions
Build-time tools that are never shipped or modified may be allowed by name in `devOnlyExceptions` of
`scripts/license-policy.json`, with a reason. Current exceptions:
- `lightningcss` (MPL-2.0) — CSS tool used by Vite at build time.
