# Contributing to VibeMachine

## Licence rules
- VibeMachine is MIT-licensed (`LICENSE`, © VibeMachine contributors); contributions are accepted under the same
  licence. **All dependencies must be permissive** (MIT / Apache-2.0 / BSD / ISC / 0BSD). The gate runs
  `node scripts/license-check.mjs` and fails on anything else (GPL/AGPL always fail).
- **No copyleft code.** Other tools (including AGPL-licensed ones) may be read for ideas and behaviour only; never
  copy, translate or closely paraphrase their code.
- Copied third-party snippets must be permissive and are attributed in `THIRD_PARTY.md`.

## Development
- pnpm via corepack (`corepack enable --install-directory ~/.local/bin`), Node 22.
- `pnpm build`, `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm license:check`; the full gate is `scripts/gate.sh`.
- The gate also runs:
  - **secrets** — `node scripts/secret-scan.mjs --staged` scans every `fixtures/`, `__fixtures__/` and `recordings/`
    directory under `packages/` plus the files staged in git for secret-looking values (the `Redactor` token shapes:
    provider/GitHub/VibeMachine tokens, `Bearer …`, JWTs, PEM private keys, 40-hex tokens next to a token key,
    passwords in URLs, `*_TOKEN=…`). A hit **fails** the gate; the report shows `file:line pattern-name` and a masked
    value (first 4 characters and the length), never the value. Run it on its own as
    `node scripts/secret-scan.mjs [--staged] [paths…]`. Re-record or redact real values; for a known-fake test value
    put `secret-scan: allow` in a comment on that line, or (for files without comments, e.g. JSONL fixtures) add
    `{ "path": "<glob>", "pattern": "<name>", "reason": "…" }` to `scripts/secret-scan-allowlist.json`. Do not write
    the fake value itself into the allowlist reason.
  - **audit** — `pnpm audit --prod` on production dependencies. Warn-only: advisories show as
    `warn audit: N vulnerabilities found`, a missing network as `warn audit: unavailable`; it never fails the gate.
    Skip it with `VIBEM_GATE_AUDIT=0`.
  - **public tree** — `node scripts/public-tree-check.mjs` scans every tracked file for values that must not be
    published (personal emails, private LAN addresses and host names of real installations, paths of private
    tooling). The deny-list is stored only as salted SHA-256 hashes in `scripts/public-tree-denylist.json`, so the
    check does not publish what it protects; a hit prints `file:line` and the entry's label, never the value.
    Maintainers regenerate the hashes from a private plain-text list with
    `node scripts/public-tree-check.mjs --hash <list.txt>`. A deliberate generic mention can carry
    `public-tree: allow` on its line.
- Project rules for agents (ports, names, host limits): `CLAUDE.md`.

## Contact
Questions and security reports: **vibemachinehq@gmail.com** (vulnerabilities privately, see `docs/SECURITY.md`).
