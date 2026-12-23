# cfgx: configuration, projects, tasks, database layer and maintenance, shared schemas

Findings (cfgx-*): global-automation-secret-holds-all (2) and disabled-needs-secrets (3), filed together as
needs-secrets-holds-too-much; owner-check-build-repos, sql-dry-run-cascade, failed-db-copy-kept,
node-research-limits-dead, node-stale-max-blocks-resources, node-taint-not-checked, integration-rm-account-crash (all 3).

## Read, no defect found

In full, by reading (the findings and leads are the exceptions):

packages/master/src/config/index.ts
packages/master/src/config/service.ts
packages/master/src/config/migrate.ts
packages/master/src/config/refs.ts
packages/master/src/config/cleanup.ts
packages/master/src/config/rename-refs.ts
packages/master/src/config/verification-level-migration.ts
packages/master/src/db/ids.ts
packages/master/src/db/keys.ts
packages/master/src/db/scrub.ts
packages/master/src/db/timing.ts
packages/master/src/db/repositories/prompts.ts
packages/master/src/db/repositories/run-log.ts
packages/master/src/dbmaint/service.ts
packages/master/src/dbmaint/stats.ts
packages/master/src/dbmaint/sql-guard.ts
packages/master/src/memory/index.ts
packages/master/src/milestones/index.ts
packages/master/src/runs/limit-drift.ts
packages/master/src/projects/index.ts
packages/master/src/projects/repo-secrets.ts
packages/master/src/projects/secret-needs.ts
packages/master/src/projects/slug.ts
packages/master/src/projects/template-builtins.ts
packages/master/src/tasks/browser-gate.ts
packages/master/src/tasks/duplicate-notice.ts
packages/master/src/tasks/owner-check-build.ts
packages/master/src/tasks/path-checks.ts
packages/master/src/tasks/verification-gate.ts
packages/shared/src/build-ident.ts
packages/shared/src/deprecation.ts
packages/shared/src/inbox-questions.ts
packages/shared/src/inbox-reasons.ts
packages/shared/src/light.ts
packages/shared/src/config/index.ts
packages/shared/src/config/schema.ts
packages/shared/src/config/merge.ts
packages/shared/src/config/path.ts
packages/shared/src/config/danger.ts
packages/shared/src/config/enums.ts
packages/shared/src/config/full-access.ts
packages/shared/src/config/merge-gate.ts
packages/shared/src/config/mode-defaults.ts
packages/shared/src/config/network.ts
packages/shared/src/config/network-fold.ts
packages/shared/src/config/path-checks.ts
packages/shared/src/config/run-access.ts
packages/shared/src/extensions/index.ts
packages/shared/src/extensions/integration-adapter.ts
packages/shared/src/extensions/provider-adapter.ts
packages/shared/src/extensions/trigger.ts
packages/shared/src/openapi/build.ts
packages/shared/src/openapi/write.ts
packages/shared/src/schemas/archive-parts.ts
packages/shared/src/schemas/attachment-limits.ts
packages/shared/src/schemas/browser.ts
packages/shared/src/schemas/chat-request-data.ts
packages/shared/src/schemas/chat-request-diff.ts
packages/shared/src/schemas/chat-request-files.ts
packages/shared/src/schemas/chat-request-follow-up.ts
packages/shared/src/schemas/chat-request-forms.ts
packages/shared/src/schemas/chat-request-login.ts
packages/shared/src/schemas/chat-request-owner-action.ts
packages/shared/src/schemas/chat-request-plan.ts
packages/shared/src/schemas/chat-request-progress.ts
packages/shared/src/schemas/common.ts
packages/shared/src/schemas/config-doc.ts
packages/shared/src/schemas/container-registry.ts
packages/shared/src/schemas/cycle.ts
packages/shared/src/schemas/db-stats.ts
packages/shared/src/schemas/device.ts
packages/shared/src/schemas/doctor.ts
packages/shared/src/schemas/error.ts
packages/shared/src/schemas/event.ts
packages/shared/src/schemas/event-payloads.ts
packages/shared/src/schemas/follow-up-when.ts
packages/shared/src/schemas/index.ts
packages/shared/src/schemas/job.ts
packages/shared/src/schemas/master-release.ts
packages/shared/src/schemas/master-update.ts
packages/shared/src/schemas/misc.ts
packages/shared/src/schemas/node-log-rules.ts
packages/shared/src/schemas/node-mounts.ts
packages/shared/src/schemas/node-mounts-rules.ts
packages/shared/src/schemas/node-reserve.ts
packages/shared/src/schemas/node-resource-history.ts
packages/shared/src/schemas/node-resource-history-rules.ts
packages/shared/src/schemas/node-settings.ts
packages/shared/src/schemas/node-settings-meta.ts
packages/shared/src/schemas/node-usage.ts
packages/shared/src/schemas/owner-check.ts
packages/shared/src/schemas/project.ts
packages/shared/src/schemas/provision-session.ts
packages/shared/src/schemas/push.ts
packages/shared/src/schemas/run-profile-core.ts
packages/shared/src/schemas/runbook.ts
packages/shared/src/schemas/secret-ref.ts
packages/shared/src/schemas/task.ts
packages/shared/src/schemas/task-actions.ts
packages/shared/src/schemas/template-files.ts
packages/shared/src/schemas/usage-groups.ts

In part (lines or topic): packages/master/src/ projects/workshop.ts (sweep), projects/trash.ts (95-240),
tasks/review-watchdog.ts (sweep), jobs/gc.ts (60-150), doctor/watch.ts (timer), storage-use.ts (1-130), nodes/service.ts
(patch), runs/placement.ts (limits, taints), integrations/legacy-bridge.ts, integrations/service.ts (patch, delete),
events/bus.ts, api/register.ts; packages/shared/src/schemas/node.ts (patch, resources).

By running (no test kept): answers against `route.response` for 349 of 492 operations, only the integration removal is
refused; 2335 events of 62 types against `EVENT_PAYLOADS` (lead 5); a default set explicitly changes nothing, another
value only its own path, set then unset leaves nothing; PATCH of one field changes no other (project, task, milestone,
repo, runbook, schedule, automation, MCP server, lane, skill).

## Refuted

- Layers written by v0.5.0 to v0.5.3 and 2026-11-25 to 2026-12-09 stay valid today, but two forms nobody stores.
- Event types without a payload schema (77 seen): decided in DECISIONS.md (task 174), though API.md says "each type".
- PATCH /integrations/:ref {settings} drops keys left out: decided (VM-1176). An empty global record: documented.
- `RETURNING` through `/admin/db/sql` works; `setNodeStatus` clears `cordon_reason`; no config rule spans two keys.

## Leads (none proven)

1. `config/verification-level-migration.ts`, `config/migrate.ts`: one invalid stored layer stops the start or the sweep; no
   way to such a layer found. `config/service.ts` `revertExpired*`: a project that throws ends the pass (small effect).
2. `runs/merge.ts:1440`: `run.merged` with `branch_deleted` and no sha rewrites the owner check's "Now in main at <sha>".
3. `db/database.ts:304` `backupBeforeMigrations`: a failed copy keeps its final name, as in cfgx-failed-db-copy-kept.
4. `dbmaint/stats.ts`: a restart inside a 15-minute bucket may overwrite the stored part of its timing.
5. `inbox.message` of a mute (`inbox/service.ts:1414`, `:1428`) lacks `message`; `account.state` after a node login
   (`accounts/service.ts:519`) lacks `reason`: both miss their published schema. No reader fails on it.
6. `ProjectSecretNeeds.reconcile` raises its card for an archived project too.

## Not reached

packages/shared/src/config/shape.ts after line 80 (generated); the answers of 143 operations (previews, tool updates,
sign-in, among others); `verification.level` values in the config test.
