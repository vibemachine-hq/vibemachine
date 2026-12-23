# Notes, area `mig`: migrations, backups, retention, memory, prompts and skills (third run)

The hunter was cut off by the account's usage limit before it wrote its notes. The lists below come from its commands.

## Read, as far as its commands show

"Opened" does not mean "finished": treat these files as started.

- `packages/master/src/db`: data-migrations, database, migration-guards, schema, scrub
- `packages/master/src/db/repositories`: artifacts, history, jobs, lanes, memory, projects, search, system
- `packages/master/src/backups`: service, snapshot
- `packages/master/src/dbmaint`: health, service, sql-guard
- `packages/master/src/jobs`: gc, service
- `packages/master/src/memory`: retention, review, service, stale
- `packages/master/src/skills`: service
- `packages/master/src/prompts`: builder, rules-migration, service
- `packages/master/src/history`: service
- `packages/master/src/transcripts`: retention, service, store
- `packages/master/src/config`: migrate, danger-migration
- `packages/master/src/auth`: presets
- `packages/master/src`: admin, storage-use, lock
- `packages/master/src/runs`: uploads
- `packages/shared/src/config`: merge

## Not reached

Files of the area its commands never opened:

- `packages/master/src/db`: ids, index, keys, timing
- `packages/master/src/db/repositories`: account-samples, accounts, auth, automations, chat-requests, confirmations, context, controller-chats, controller-pending, cycle-stats, cycles, db-samples, diagnoses, flaky-tests, followups, git-grants, git-links, git-providers, idempotency, inbox, integration-run-tokens, integrations, master-samples, master-updates, milestones, nodes, pause-points, pipeline-runs, pipelines, prompts, repos, run-log, runbooks, runs, schedules, skills, task-notes, tasks, usage-insights, usage
- `packages/master/src/dbmaint`: stats
- `packages/master/src/jobs`: index
- `packages/master/src/memory`: export, index
- `packages/master/src/skills`: builtin
- `packages/master/src/prompts`: diff, harness, index, preview
- `packages/master/src/history`: index
- `packages/master/src/transcripts`: index
- `scripts`: migrations-check.mjs
