# cfgx: configuration, projects, tasks, database layer and maintenance, shared schemas

Findings: cfgx-global-automation-secret-holds-all (2), cfgx-disabled-needs-secrets (3),
cfgx-owner-check-build-repos (3), cfgx-sql-dry-run-cascade (3), cfgx-failed-db-copy-kept (3).

## Read, no defect found

By reading, no tests of mine; the findings and leads are the exceptions.

- `packages/master/src`: `config/rename-refs`, `config/verification-level-migration`, `config/service`, `config/migrate`,
  `config/refs`, `config/cleanup`, `db/ids`, `db/keys`, `db/scrub`, `db/timing`, `db/repositories/prompts`,
  `db/repositories/run-log`, `dbmaint/service`, `dbmaint/stats`, `dbmaint/sql-guard`, `projects/repo-secrets`,
  `projects/secret-needs`, `projects/slug`, `projects/workshop` (sweep), `tasks/browser-gate`, `tasks/duplicate-notice`,
  `tasks/owner-check-build`, `tasks/path-checks`, `tasks/verification-gate`, `tasks/review-watchdog` (sweep),
  `runs/limit-drift`, `jobs/gc` (60-150), `doctor/watch` (timer), `storage-use` (1-130), `projects/trash` (95-240).
- `packages/shared/src`: `build-ident`, `deprecation`, `inbox-questions`, `inbox-reasons`, `light`, `extensions/trigger`,
  `config/merge`, `config/path`, `config/schema` (not 440-480), `config/{danger,enums,full-access,merge-gate,
  mode-defaults,network-fold,network,path-checks,run-access}`; `config/shape` first 80 lines (the rest is generated).
- `packages/shared/src/schemas`: task, misc, common, follow-up-when, runbook, project, cycle, node-settings-meta,
  node-settings (from line 60), node-reserve, node-usage, task-actions, template-files, usage-groups, owner-check,
  secret-ref, archive-parts, attachment-limits, container-registry, job, doctor, error, db-stats (1-140).
- Checked across the code: `.default(…)` in request schemas (no patch schema has one that overwrites a stored value);
  every setting in the default config is read somewhere; units of the `*_minutes|_hours|_days|_s|_mb` settings at their
  readers; null of the nullable settings with a default (retention, stale review, workshop sleep); caught config errors
  that return a number return the default; bounded maps in the master (all are caches that are filled again).

## Refuted

- One-key layers written by the shared package of v0.5.0 to v0.5.3 and of 2026-11-25 to 2026-12-09, read by today's
  migration (explored with a test, no repro kept): all stay valid but two forms. `controller.refresh_after(_tokens)`
  above 1 and below 1000 becomes a context warning below the minimum (nobody sets so few tokens), and
  `permissions.research|design: {}` stays an unknown key (every write path drops empty objects, so it is not stored).
  The first form was not checked for v0.5.1 to v0.5.3.
- A write with `RETURNING` through `/admin/db/sql`: `run()` accepts it, dry run and count work (tried).
- `setNodeStatus` leaving an old `cordon_reason`: the repository clears it (existing test).
- A project cannot replace a global record (`tools.pins`, …) by an empty one: documented (API.md, "objects left empty are
  dropped").
- Resetting one mode while the layer has the group's `default`: the default still applies, as API.md says.
- Global patch that breaks a project's effective config: the config schema has no rules across keys, so two valid layers
  stay valid together.
- The "needs secrets" item staying open when the git provider comes as an integration: it publishes
  `git_provider.created`, which the subscription in `app.ts` matches.

## Leads

None proven.

1. `config/verification-level-migration.ts` and `config/migrate.ts`: one stored layer that no longer validates makes the
   data migration throw (the master does not start) or ends the start sweep for all layers (logged only). No realistic
   way to such a layer found, see Refuted.
2. `config/service.ts` `revertExpiredPermissions` / `revertExpiredDanger`: a project whose patch throws stops the pass, so
   the projects after it keep expired keys in storage. The resolver ignores expired keys, so the effect is small.
3. `runs/merge.ts:1440`: the cleanup of an old conflict branch publishes `run.merged` with `branch_deleted` and no sha for
   the merging run; `OwnerCheckBuilds.onMerged` then rewrites "Now in main at <sha>" without the sha. Fix it with
   cfgx-owner-check-build-repos.
4. `dbmaint/stats.ts`: the timing of the running 15-minute bucket is in memory only; a restart inside a bucket may
   overwrite the stored part.
5. `db/database.ts:304` `backupBeforeMigrations`: same pattern as cfgx-failed-db-copy-kept (final name, no cleanup).
