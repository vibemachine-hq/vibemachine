# Third-party code

VibeMachine's dependencies are installed from npm and must be permissively licensed (MIT, Apache-2.0, BSD-2/3-Clause,
ISC, 0BSD; see `scripts/license-policy.json`). `scripts/license-check.mjs` enforces this in the quality gate.

This file lists **code copied into this repository** from third parties (snippets, vendored files). Every entry:
source URL, licence, files in this repo, and the copyright notice required by the licence.

| Source | Licence | Files | Notice |
|---|---|---|---|
| _none yet_ | | | |

## Dev-only exceptions
Build-time tools that are never shipped or modified may be allowed by name in `devOnlyExceptions` of
`scripts/license-policy.json`, with a reason. Current exceptions:
- `lightningcss` (MPL-2.0) — CSS tool used by Vite at build time.
