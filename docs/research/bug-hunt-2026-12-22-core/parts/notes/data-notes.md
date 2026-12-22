# VM-2222, area `data` (config, migrations, stored data, import and export): notes for the next run

Stopped early at the coordinator's request (about 11:20 UTC instead of 13:20). Seven findings are proven, each with a
`data-*.json` and a repro of the same name. Everything below is NOT proven: it comes from reading only.

## Leads, most promising first
- packages/master/src/history/service.ts:78: a project revert or undo writes `status` directly. Suspect: reverting to a version from the trash puts the project there without purge data, reverting to an old version restarts a paused project, and a controller gets past owner-only trash/archive. Check: does the trash guard (packages/master/src/api/register.ts:250) resolve a target when entity and id are in the body; is restoring the status intended (SPEC 17.18 excepts only a task's status).
- packages/master/src/projects/import.ts:959: a new-project import stores the archived config without validation, and explicit dangerous `permissions` grants without `confirm_danger` or an audit (VM-2026 strips only what the presets wrote). Check: import an archive with such a grant and one with an invalid value; compare with PATCH /projects/:id/config.
- packages/master/src/skills/service.ts, and the raw `skills` inserts of packages/master/src/projects/import.ts and packages/master/src/config/settings-archive.ts: a crafted archive can hold a skill whose name or `files` keys contain `../`. Check: what SkillService refuses that the imports accept, and how the node writes skill files. Severity depends on that second part.
- packages/master/src/projects/config-sync.ts:834: third path of data-explicit-null-lost. An explicit null pushed in project.yaml is applied as "remove the key", and the sync then seems to commit the file back without it. Test with the setup of config-sync.test.ts.
- packages/master/src/schedules/service.ts (about 253-300): imported schedules (project and settings) keep the source's past `next_run_at` and stay enabled. Check whether they fire at once after the import.
- data-import-repo-pull-request-mode: extend the test to a target that has the provider, and to `move-git` after a URL-only import (both read, not tested).
- packages/master/src/app.ts (about 2094, the config service's `restoreLayer` wiring): a restored layer goes through `deprecatedKeys` and `rolePatch`. Check: can it differ from the snapshot; does one refused item abort a whole undo whose preview said `revert`; does a reference to a deleted entity block a revert.
- packages/master/src/projects/import.ts, `fill` (task rows): imported tasks keep `cycle_seq`, `run_wait`, `pre_gate` and `merged.run_id`, though cycles and runs do not travel. Check the counts of GET /projects/:id/cycle after an import into a project with cycles.
- packages/master/src/backups/snapshot.ts:348 and `due()` in packages/master/src/backups/service.ts: partial backups count towards `backups.keep` and as the newest backup, so they may push out or postpone full ones. Read SPEC section 15 "Backups" first: may be intended.
- packages/master/src/backups/snapshot.ts:530: a restore checks only that the database file is missing, not a leftover `-wal`. Check with a stale `-wal` beside a missing file.
- packages/master/src/config/settings-archive.ts (node settings via `repos.nodes.update`): bypasses NodeService. Check whether a connected node learns of the change and whether it is audited.
- packages/master/src/history/service.ts, `apply`: skill revert across a rename (frontmatter name against row name); milestone status after a revert moves a task to another milestone.
- packages/master/src/artifacts/service.ts:249: weak. `gc` reads at most 10,000 expired rows without a cursor; that many kept for open tasks would hide the rest. Check the order in db/repositories/artifacts.ts.

## Reviewed by reading, no defect seen (no tests run on these)
- Concurrent config PATCHes: read, merge and write are synchronous in one transaction (config/service.ts).
- `applyMergePatch` guards prototype keys (shared config/path.ts); config/refs.ts and config/cleanup.ts.
- artifacts/service.ts upload quota with parallel uploads.
- projects/export.ts, projects/trash.ts, projects/service.ts, tasks/cycles.ts, prompts/rules-migration.ts, storage-meter.ts, db/repositories/projects.ts and search.ts: read once, nothing concrete. storage-use.ts only in part.
- By design: undo leaves the backlog status (API.md); a settings import reports a refused config as a note (SPEC 17.16.1).

## Not reached
- db/data-migrations.ts, db/database.ts, the SQL migrations since 2026-12-14, scripts/migrations-check.mjs, config/migrate.ts, auth/presets.ts, config/danger-migration.ts.
- shared config/merge.ts lines 420-1560 (VM-2027 `migrateSideModes`), the model catalog in config (VM-2217, VM-2218).
- dbmaint/* (SQL guard, VACUUM), jobs/gc.ts and the retention jobs, lock.ts, runs/uploads.ts (staged uploads, VM-2106).
- memory/* (FTS quoting, retention, review), skills/service.ts, prompts/* besides the rules migration.
- projects/repos.ts beyond the integration checks, pause-points, workshop, provider-access, secret-needs; VM-2100 (pipeline runs that outlive a pipeline), VM-2190 (secret renames).
- Orphans after deletes: memories.lane_id and until_task_id, lanes.task_ids, preferences.pinned_projects. An import that fails half-way with real git.

## Test hints
- Give the two masters of an import test different clock starts (`memoryDb(start)`): on one epoch the undo case passed by accident, most likely because an archived history row fell into the time range.
- Take times from history rows, not from the project's `updated_at` after an import: it did not follow the test clock.
