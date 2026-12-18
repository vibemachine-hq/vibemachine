# Contributing to VibeMachine

## Issues and pull requests
- **Bugs and feature requests**: open an issue on GitHub with the bug or feature template. Search first, include the
  version and install method, and redact tokens, private addresses and host names from logs.
- **Security vulnerabilities**: never in a public issue. Email **vibemachinehq@gmail.com**, see
  [`docs/SECURITY.md`](docs/SECURITY.md#reporting-a-vulnerability).
- **Pull requests**: small and focused, one topic each, against `develop`. Discuss larger changes in an issue first.
  Write conventional commit messages (`fix(master): …`, `feat(web): …`), add tests next to the code, update
  `docs/SPEC.md` / `docs/API.md` when behaviour changes (with an entry in `docs/DECISIONS.md`), and keep
  `scripts/gate.sh` green (CI runs it on every pull request). The pull request template lists the checks.
- **Public tree**: this repo is public. Examples and tests use placeholders: `example.com` / `gitea.example.com`
  names, `192.0.2.x` addresses in docs, `10.0.1.x` where a test needs a private address. No personal names, e-mails
  or real host names.
- Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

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
  `pnpm typecheck` builds the packages (`tsc -b`) before it checks the tests: `tsconfig.tests.json` references the
  packages, so a test's `../src/…` import reads the built declarations instead of re-checking every source (VM-1061:
  2.1 GB heap instead of 3.2 GB). Run `tsc -p tsconfig.tests.json` alone only after `tsc -b`.
- The gate also runs:
  - **secrets** — `node scripts/secret-scan.mjs --staged` scans every `fixtures/`, `__fixtures__/` and `recordings/`
    directory under `packages/` plus the files staged in git for secret-looking values (the `Redactor` token shapes:
    provider/GitHub/VibeMachine tokens, `Bearer …`, JWTs, PEM private keys, 40-hex tokens next to a token key,
    passwords in URLs, `*_TOKEN=…`). A hit **fails** the gate; the report shows `file:line pattern-name` and a masked
    value (first 4 characters and the length), never the value. Run it on its own as
    `node scripts/secret-scan.mjs [--staged] [paths…]`. Re-record or redact real values; for a known-fake test value
    put `secret-scan: allow` in a comment on that line (the master's merge and mirror scans honour it too), or (for files without comments, e.g. JSONL fixtures) add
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
  - **files** — `node scripts/tree-files-check.mjs` (task VM-678) fails on a core dump (`core`, `core.<pid>` or any
    ELF core file), Python bytecode (`__pycache__`, `*.pyc`, VM-636), a committed copy of the generated
    `docs/CONFIG.md` (VM-1742) or a file above 5 MiB among the tracked and untracked-not-ignored files. Run containers and host
    units have core dumps off (`--ulimit core=0`, `LimitCORE=0`); a deliberate large asset needs a decision and a
    higher `VIBEM_TREE_MAX_MB` in `scripts/gate.sh`.
  - **docs-paths** — `node scripts/docs-ui-paths.mjs` (task VM-1667) checks every `A › B` UI path in `README.md`,
    `docs/INSTALL*.md` and `docs/OPERATIONS.md`: the capitalized word before the first `›` must be a navigation entry
    (`packages/web/src/shell/nav.ts`), and after `Settings ›` / `Integrations ›` a settings section (`SETTINGS_NAV`) or
    integrations tab (`INTEGRATION_TABS`) must follow. A stale one fails with `file:line`. When a page or section is
    renamed or moved, fix the docs in the same change.
- **CI** — `.github/workflows/ci.yml` runs the gate on GitHub for every push to `main` and every pull request, as
  `VIBEM_GATE_CI=1 scripts/gate.sh`: the same steps, except the UI e2e suite and the performance budgets (measured
  against the reference arm64 board), which stay off unless `VIBEM_GATE_E2E` / `VIBEM_GATE_PERF` ask for them; each
  step is a collapsible log group and the summary lands in the job summary. Its static checks + build and its unit tests
  run as parallel jobs (`VIBEM_GATE_STEPS` picks each job's steps); the final job `Gate` is the check. The host/Docker integration suites
  (`scripts/*-it.sh`) are not part of it. Actions are pinned by commit SHA (tag in a comment; bump both together) and
  the workflow needs no secrets.
- Project rules for agents (ports, names, host limits): `CLAUDE.md`.

### Foreign-architecture tests under QEMU (tasks VM-198, VM-508)
Tests may run containers of the other architecture under QEMU user emulation (`CLAUDE.md` rule 4) — both directions: an
arm64 host runs `linux/amd64`, an amd64 host (e.g. a Steam Deck-class machine) needs the same package for `linux/arm64`.
Check which platforms run: `scripts/qemu-check.sh linux/amd64` / `scripts/qemu-check.sh linux/arm64` (prints `ok …` or
`no …: reason`; equivalent to `docker run --rm --platform <p> --memory 64m node:22-bookworm-slim uname -m`).
Setup is the same for both: `sudo apt install qemu-user-binfmt` (registers `qemu-x86_64` and `qemu-aarch64`).

### amd64 node test under QEMU (task VM-198)
`VIBEM_IT_FOREIGN_ARCH=amd64 scripts/cluster-it.sh` adds an amd64 node to the cluster test. On an amd64 host it runs
natively; on an arm64 host (the reference dev board) it runs under QEMU user emulation — allowed for these tests only
(`CLAUDE.md` rule 4); every image VibeMachine ships or runs stays natively built.

- **One-time host setup (owner, Debian/Ubuntu):** `sudo apt install qemu-user-binfmt` (on older releases
  `qemu-user-static`, which ships the binfmt entries too). It registers the `qemu-x86_64` handler with the kernel's
  binfmt_misc, so Docker can start `--platform linux/amd64` containers. Check: `docker run --rm --platform
  linux/amd64 --memory 64m node:22-bookworm-slim uname -m` prints `x86_64`. Remove: `sudo apt purge qemu-user-binfmt`
  (the package unregisters its handlers; `ls /proc/sys/fs/binfmt_misc` then lists no `qemu-*`). Runs never register
  binfmt or start privileged containers to do it.
- **Image store:** a foreign platform of a tag can sit beside the native one only on Docker's containerd image store
  (the default of fresh Docker 29 installs; `docker info` shows `driver-type io.containerd.snapshotter.v1`). On the classic store a pull would replace the host's native
  `node:22-bookworm-slim`, so the script skips instead; point `VIBEM_IT_FOREIGN_BASE` at an amd64 Node 22 image under a
  tag of its own there.
- **Preflight:** ≥ 1.5 GB available memory and ≥ 2 GB free on `/`; emulation is probed through Docker (`uname -m` in
  the amd64 base image — `/proc/sys/fs/binfmt_misc` is empty inside run containers). Missing emulation, memory or disk
  skips the scenario with a `cluster-it: SKIP foreign-arch scenario …` line; the rest of the suite still runs.
- **16 KiB pages (Raspberry Pi 5):** Node.js does not run under qemu-user amd64 on a kernel with 16 KiB pages — the
  Pi 5's default kernel (`kernel_2712.img`, `getconf PAGESIZE` = 16384). qemu cannot honour V8's 4 KiB `mprotect`
  calls: node aborts with `Check failed: 0 == ret` in `v8::base::OS::SetPermissions` and `qemu: uncaught target signal
  5` (owner check, 2026-12-02; a plain `docker run --platform linux/amd64 node:22-bookworm-slim node -e …` fails the
  same way; `--jitless` did not finish within 5 min). So an emulated run on a kernel whose page size is not 4096 skips
  the scenario with a `SKIP` line (`VIBEM_IT_FOREIGN_FORCE=1` tries anyway). Options: boot the Pi 5 with its 4 KiB-page
  kernel (`kernel=kernel8.img` in `/boot/firmware/config.txt`, a reboot; the owner's call), or check amd64 on a real
  amd64 node — the reference amd64 node (a Steam Deck) runs the scenario natively.
- **Cost:** the amd64 base (`node:22-bookworm-slim`, ~230 MB) is pulled once and kept; no image is built and nothing
  else is downloaded. The script prints the node's time to `ready`, the run's duration and the container's memory peak.
  Measured on an amd64 node (native, 2026-12-02): ready after 2 s, the replayed run done after 21 s (20 s of it the
  replay's fixed hold), memory peak 44 MB; the whole suite with the scenario 141 s. On the Pi 5 (16 KiB pages, 3.6 GB
  available) the emulated node never got ready (the abort above; the test timed out after 482 s) — no numbers under
  QEMU yet; they need a 4 KiB-page arm64 kernel.

## Contact
Questions and security reports: **vibemachinehq@gmail.com** (vulnerabilities privately, see `docs/SECURITY.md`).
