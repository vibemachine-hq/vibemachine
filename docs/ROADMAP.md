# VibeMachine — roadmap

**MVP = M0–M5.5** (owner 2026-11-25): everything up to the owner checkpoint and dogfooding; M6–M8 = "v1 complete"; M9 = later.

Milestones in order. Each has one acceptance check a testing session can run. Tasks live in VibeMachine itself (`VM-<n>`).
VibeMachine runs beside the host's other services (port 3100, own data dir, own compose project) and must not touch
them.

| M | Title | Acceptance |
|---|---|---|
| M0 | Foundations | `pnpm build && pnpm test` green on arm64; `docker compose --profile master up` starts the `vibemachine` image (arm64) and `/api/v1/health` answers; CI-style lint/typecheck script exists. |
| M1 | Core domain + API + CLI | With only the master running: create a project by name (repos auto-created in Gitea; today on the master's built-in git server), add/edit/move tasks through all statuses, create/answer inbox items, write/search memory, layered config with `--explain` — all via `vibem` and API, covered by integration tests; auth (password, trusted CIDR auto-login, scoped tokens) enforced. |
| M2 | Node + Docker runtime + adapters | Master+node on the Pi: `vibem run start --mode dev` on a sample project starts a container from `vibemachine-run`, Claude Code (and Codex) does a small task, commits to `vibem/run-<id>`, the branch is pushed, transcript is streamed and stored, usage recorded. |
| M3 | Autonomous loop | A sample project with 5 tasks reaches all `done` unattended: dev/test alternation, test verification, stall cooldown, limit handling (simulated), merge run on a forced conflict, gated action creates an approval and waits. |
| M4 | Web UI core | All screens of SPEC §14 except controller/chat work at 1280 px and 390 px with live updates; Playwright e2e suite green with screenshots reviewed. |
| M5 | Controllers and chats | Owner creates a project from the global controller by description; project controller plans milestones/tasks via `vibem`; manual chat and takeover/release work; controller refresh keeps working state. |
| **M5.5** | **Owner checkpoint + dogfooding** | After M5 acceptance the agent stops; the owner tests by hand following a manual test guide and files feedback. Only after the owner's OK: a stable **prod** instance (port 3200) takes over VibeMachine's own development — moved **by hand** (project created by name, repos linked, backlog via `vibem task bulk`); the dev instance (3100) stays the deploy target; the previous supervisor's agent is paused (kept as fallback). |
| M6 | Notifications and PWA | PWA installable; web push arrives for urgent inbox items; quiet hours + digest; optional Telegram answers an inbox item with a button. |
| M7 | Cluster | An x86_64 node joins over LAN/VPN with a token; placement honours require/prefer/taints/capacity/temperature; a device is discovered, exposed and locked to a run; node offline → runs `lost` and recovered; node update from UI. |
| M8 | Migration and operations | backups/restore tested; transcript retention; metrics page; schedules; global search; bundled Gitea profile (removed again by VM-1453: the built-in git server replaced it); install docs; VibeMachine deployed as its own compose project on the Pi. |
| M9 | Later | TLS proxy profile, external triggers (Gitea webhooks/CI), retrospectives, GitHub provider, parallel runs per project. All in place since: `docker-compose.proxy.yml` (VM-13), `vibem git webhooks install` and `vibem ci …`, `retrospective.every_tasks` (VM-15), the `github` integration (VM-830), `workflow.mode: parallel`. |
