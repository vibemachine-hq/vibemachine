# Changelog

All notable changes of VibeMachine, newest first. Versions follow `vX.Y.Z` tags; each section is the release notes of
its GitHub Release. Sections are generated with `node scripts/release.mjs changelog` and edited by hand before a
release (docs/RELEASING.md).

## Unreleased

### Removed

- **Bundled Gitea compose profile** (`gitea`, `gitea-init`, `VIBEM_GITEA_BUNDLED_URL`, `VIBEM_GITEA_TOKEN_FILE`,
  `VIBEM_GITEA_ROOT_URL`, `VIBEM_GITEA_PORT`, `VIBEM_GITEA_ADMIN`; VM-1453): the master's built-in git server is the
  bundled git host. Gitea stays supported as an external git integration. Installs that ran the profile keep their
  repos: the update leaves the Gitea container and volumes alone and the master keeps using it as an external Gitea;
  to keep it for good or move the repos to the built-in server see "Upgrading from the bundled Gitea" in
  docs/INSTALL.md.

## 0.5.0 — 2026-12-08

First public release. VibeMachine is pre-1.0: APIs, the database schema and the configuration can still change between
versions; migrations are shipped, but take a backup before an upgrade.

### Features

- **Projects and tasks**: projects with several repos, a task board with acceptance criteria, handoffs, assumptions,
  structured memory, milestones and lanes, all through the web UI, the REST API and the `vibem` CLI.
- **Autonomous runs** of Claude Code and Codex in isolated containers (or as host services): resource limits, a git
  branch and credentials per run, usage-limit handling and account rotation; development, testing and merge runs that
  carry a backlog to done unattended.
- **Controllers and chats**: a global and a per-project controller you can talk to, that plan milestones and tasks and
  set up projects; manual chats with takeover and release.
- **Inbox and notifications**: questions, approvals and health items, with Web Push, ntfy and Telegram, quiet hours and
  digests; an installable PWA that works on a phone in the same network.
- **Web workbench**: live transcripts, terminals, diffs, app previews and a built-in Chromium per project, at desktop
  and phone width.
- **Cluster**: join more machines as nodes (amd64 and arm64) with a CA-pinned token; placement by labels, resources and
  temperature; devices (USB, adb, GPU) locked to a run; lost nodes recovered; node updates from the UI.
- **Git and integrations**: built-in git hosting or Gitea, Forgejo, GitHub, GitLab and Bitbucket; webhooks and commit
  statuses; pipelines with SSH, HTTP, Docker, Portainer and Kubernetes targets and rollback.
- **Operations**: daily backups and `vibem-master restore`, metrics, schedules, global search, transcript retention, a
  TLS proxy profile.
- **Install and updates**: multi-arch images on GHCR (`ghcr.io/vibemachine-hq/vibemachine`, `vibemachine-run`),
  a one-line `install.sh` for the master and for nodes, a native (non-Docker) bundle; an update check against GHCR
  with one-click Update now (backup, update, health check, automatic rollback) for install.sh installs.

### Security

- Password login with trusted-CIDR auto-login, scoped API tokens, TLS between master and nodes with a pinned CA,
  secrets in an encrypted vault, redaction of secrets in logs and transcripts, provisioning guard for root commands on
  nodes, owner approval for gated actions.
