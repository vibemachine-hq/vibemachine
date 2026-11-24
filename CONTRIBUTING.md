# Contributing to VibeMachine

## Licence rules
- VibeMachine's licence is the owner's choice; `LICENSE` holds the current placeholder (MIT). To keep every licence
  option open, **all dependencies must be permissive** (MIT / Apache-2.0 / BSD / ISC / 0BSD). The gate runs
  `node scripts/license-check.mjs` and fails on anything else (GPL/AGPL always fail).
- **No AgentWebUI code.** AgentWebUI is AGPL-3.0. It may be read for ideas and behaviour only; never copy, translate or
  closely paraphrase its code.
- Copied third-party snippets must be permissive and are attributed in `THIRD_PARTY.md`.

## Development
- pnpm via corepack (`corepack enable --install-directory ~/.local/bin`), Node 22.
- `pnpm build`, `pnpm test`, `pnpm lint`, `pnpm typecheck`, `pnpm license:check`; the full gate is `scripts/gate.sh`.
- Project rules for agents (ports, names, host limits): `CLAUDE.md`.
