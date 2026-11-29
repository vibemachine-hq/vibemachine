# CLAUDE.md — VibeMachine (rules for agents building it)

> **Running under VibeMachine (since 2026-11-29).** This project moved from LegacyAgent to VibeMachine. Use `vibem`
> (tasks, inbox, memory, handoff) for the backlog and questions. Ignore the LegacyAgent-specific parts below:
> `PROGRESS.md` protocol (Owner notes/Blocked/Log), Task Master (`task-master`, `.taskmaster/`, `tm.py`), `.legacyagent/`
> control files, `tm-request`. Project rules, safety rules and commands below still apply.

## What this is
VibeMachine: self-hosted platform for autonomous development by Claude Code and Codex agents on the owner's
machines (master + nodes, Docker runtime, inbox, controllers). Read in this order: `README.md`, `docs/SPEC.md`,
`docs/ROADMAP.md`, `docs/API.md`, `docs/DECISIONS.md`, and for UI work `docs/DESIGN.md`.
Backlog: Task Master (`.taskmaster/`); task N = `VM-N` in `docs/tasks.yaml` (titles prefixed `[M<k>]`).

## Layout (target, created in M0)
```
packages/shared  packages/master  packages/node  packages/cli (bin: vibem)  packages/web  packages/agent-adapters
images/vibemachine  images/vibemachine-run  docker-compose.yml  scripts/gate.sh  docs/
```

## Commands
- pnpm via corepack (on PATH in the `vibemachine-run` image since task VM-89; elsewhere `corepack enable --install-directory ~/.local/bin` if `pnpm` is missing; no sudo needed). Node 22. Package caches persist per project in `/vibem/cache` inside runs.
- Quality gate: `scripts/gate.sh` = install (frozen lockfile) + prettier check + lint + typecheck + unit tests +
  licence check + build (`--fast` skips the build) + performance budgets (`pnpm perf`, warns only on > 20 %
  regressions vs `perf/baseline.json`; update with `pnpm perf --fast --update-baseline` and give the reason in the
  commit). It runs every step and prints a summary; must be green before push.
- UI e2e (task 73): `pnpm e2e` (after `pnpm build`) — Playwright (`e2e/`, pinned 1.64.1 = the host's cached headless
  Chromium 1248, no download) over every M4 screen at 1280/390 px against a seeded throwaway master on a 3101–3119 port;
  screenshots in `/var/tmp/VibeMachine-shots/e2e/`. Part of the full gate (`VIBEM_GATE_E2E=0` skips it). Without the
  pinned Chromium (run containers) it uses the newest cached one from the node's Playwright tools; `VIBEM_E2E_CHROMIUM`
  overrides (task VM-92).
- Single steps: `pnpm build` · `pnpm test` (vitest, root `vitest.config.ts`) · `pnpm lint` · `pnpm typecheck` ·
  `pnpm format` / `pnpm format:check` · `pnpm license:check`.
- Image/compose smoke (M0 acceptance): `scripts/compose-smoke.sh` builds `vibemachine:dev`, starts the master
  profile as `vibem-test-compose` on port 3119, checks `/api/v1/health` and tears it down.
- Git provider integration (task 14): `scripts/gitea-it.sh` starts a throwaway `vibem-test-gitea` (512 MB, port 3118),
  runs `packages/master/test/gitea.it.test.ts` against it and removes it.
- SSH remotes (task 323): `scripts/ssh-it.sh` builds `vibem-test-sshgit:dev` (alpine sshd + git), starts a throwaway
  `vibem-test-ssh` (64 MB, port 3117), runs `packages/node/test/ssh.it.test.ts` against it and removes it.
- Host runtime (task 466): `scripts/host-it.sh` runs `packages/node/test/host.it.test.ts` against the Pi's real systemd
  (needs `sudo -n`; units `vibem-run-it-*`, 48–128 MB, stopped and reset afterwards).
- Provisioning probe (tasks 420/503/504): `scripts/probe-it.sh` builds the probe for this arch and
  `vibem-test-systemd:dev` (Debian + systemd), boots `vibem-test-probe` (256 MB, private cgroup namespace) and runs
  `packages/master/test/probe-systemd.it.test.ts` (bootstrap line → probe service → session-bound root commands);
  `VIBEM_IT_DOCKER=1` also enables `packages/master/test/bootstrap.it.test.ts` (the script in a plain container).
- ntfy channel (task 289): `scripts/ntfy-it.sh` starts a throwaway `vibem-test-ntfy` (64 MB, port 3116), runs
  `packages/master/test/ntfy.it.test.ts` against it and removes it.
- Targeted tests before each commit (`pnpm vitest run packages/<pkg>` or a single file), full gate once at the end of
  a session.

## Development rules
- TypeScript strict, ESM, `NodeNext` modules (relative imports end in `.js`). Packages export a `@vibem/source`
  condition pointing at `src/index.ts`, so vitest/vite run on sources without a build; `tsc -b` uses `dist/`.
- Tests live next to the code (`src/**/*.test.ts`); helpers for tests in `packages/<pkg>/test/`.
- Every external dependency (Docker, git provider, provider CLIs, clock, node transport) sits behind an interface
  with a fake for unit tests. Tests never spend provider limits.
- Servers in tests bind ports 3101–3119 only (`freeTestPort()` in `packages/master/test/ports.ts`).
- Pi limits: builds with `-j2` / `--workspace-concurrency=2`, vitest at most 3 workers, memory limit on every
  container, tear test stacks down, `df -h /` before big image builds.
- New dependencies must be permissive (see `scripts/license-policy.json`, `CONTRIBUTING.md`).
- `AGENTS.md` is a symlink to this file (for Codex).

## Hard rules
1. **Coexistence.** AgentWebUI (`agentwebui.service`, port 3001) and LegacyAgent (`legacyagent*` units,
   `/home/user/projects/LegacyAgent`) are how the owner reaches this host and how *you* are running. Never stop,
   restart, reconfigure or modify them, and never touch other projects in `/home/user/projects/`.
2. **Ports and names.** VibeMachine dev instance: port **3100**; tests use 3101–3119 (check the port is free).
   Docker compose project names, container names, networks and volumes start with `vibem-` (e.g. `vibem-dev`,
   `vibem-test-<suite>`). Never touch containers/volumes without that prefix.
3. **No AgentWebUI code.** AgentWebUI is AGPL-3.0: read it only for ideas/behaviour
   (`/home/agent/.npm-global/lib/node_modules/@agentwebui/agentwebui`), never copy code. Dependencies must be
   permissive (MIT/Apache-2.0/BSD/ISC/0BSD); the licence check in the gate enforces it. Copied third-party snippets
   (permissive only) are attributed in `THIRD_PARTY.md`.
4. **Host limits (Raspberry Pi 5, 8 GB, arm64).** Every container you start has a memory limit; tear test stacks
   down; builds with `-j2`; `df -h /` before big image builds/downloads. Images are built natively for arm64 (no
   QEMU emulation of amd64 on the Pi; the amd64 build is verified later on an x86 node).
5. **Provider usage costs the owner's limits.** Tests use the fake provider / recorded fixtures. Real Claude/Codex
   smoke runs inside containers: only when a task's acceptance requires it, small prompt, low effort, at most a few
   per session. Never bake credentials into images, git, logs or fixtures. Credentials live in the node data dir
   (`accounts/<id>/`, SPEC §17.30), mounted read-write into **one session at a time**; never mount the host's own
   `~/.claude` / `~/.codex` into containers (a read-only mount burnt the Codex refresh token, task 209).
6. **Gitea.** Integration tests of the git provider use a throwaway Gitea container (`vibem-test-gitea`, memory
   capped). The owner's Gitea (`http://10.0.1.185:8085`, ssh `gitea.example.com:2222`) is used only as this repo's
   remote — never create/delete repos or tokens there from tests.
7. **Git.** Work on `main`; conventional commits referencing the task (`feat(master): tasks API (task 19)`);
   at the end of a session with a green gate: `git push origin main`.
8. **Spec is the contract.** If reality forces a change, update `docs/SPEC.md`/`API.md` in the same commit and add
   an entry to `docs/DECISIONS.md`. Owner decisions in `DECISIONS.md` are not reversed.
9. Everything in English: docs, code comments, agent prompts and the UI (English-only, no locales).
10. No long-lived processes via nohup; a dev instance you leave running must be a compose project `vibem-dev`
    with a memory limit (systemd units only when a task says so, and logged in `~/CHANGELOG.md`).
