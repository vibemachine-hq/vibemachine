# VibeMachine

Self-hosted platform for autonomous software development by Claude Code and Codex agents on a cluster of the
owner's machines (master + nodes, Docker runtime). Successor of AgentWebUI + LegacyAgent on this host.

Status: **MVP up to the owner checkpoint (M0–M5) implemented and verified**; M6 (notifications, PWA) and M7 (cluster,
devices, provisioning) are largely implemented; M8 (migration, operations) is in progress. Version 0.4.0.

- `docs/MANUAL-TEST.md` — owner's manual test guide for the M5.5 checkpoint (dev instance on port 3100)
- `docs/INSTALL-NODE.md` — joining another machine as a node
- `docs/SPEC.md` — specification (concepts, architecture, data model, runs, scheduler, security, UI)
- `docs/API.md` — REST/WS API and the `vibem` CLI
- `docs/ROADMAP.md` — milestones M0–M9 with acceptance checks
- `docs/tasks.yaml` — full development backlog
