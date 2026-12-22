# repo: data layer, schedules, automations, runbooks, memory, prompts, jobs

Findings: repo-schedule-tick-overlap (VM-2402), repo-pause-point-review-verified, repo-job-queue-busy-loop,
repo-milestone-revert-keeps-check, repo-imported-schedule-fires-at-once.

## Read, no defect found

By reading, no tests of mine. The findings and leads are the exceptions.

- `db/repositories/`: runbooks, schedules (with the MCP catalog and checks), idempotency, confirmations, followups,
  pause-points, milestones, task-notes, integration-run-tokens, git-grants, inbox, usage, jobs, skills, tasks, runs,
  automations, usage-insights, history, cycle-stats, context, db-samples, prompts, flaky-tests; most of search, memory.
- Services: runbooks, schedules, automations, transcripts (service, store, retention), memory (service, export,
  retention), jobs/service, dbmaint/service, history, milestones, tasks/followups, tasks/flaky-tests, prompts/service,
  prompts/diff, prompts/preview; most of dbmaint/stats, skills, usage (service, insights, budget), pause-points.
- `scripts/migrations-check.mjs`, `packages/shared/src/config/cron.ts`, `api/list.ts`, the idempotency part of
  `api/register.ts`, `nodes/devices.ts` sync().
- In part: `projects/import.ts` 640-985, `config/settings-archive.ts` 200-330.

## Refuted

- sched-notes lead 7: `countSince` counts running, succeeded and failed executions, not skipped ones.
- A device runbook firing again after a master restart: `DeviceService.sync` publishes `device.connected` only when the
  stored flag changes or the device is new.
- `taskTransitions` losing the previous status through retention: `history.purge` keeps each entity's newest record.
- A scheduled `start_run` or runbook failing with 409 in a paused project: intended (VM-2019, VM-939).

## Leads

None proven.

1. `jobs/service.ts` finish()/execute() never clear `error`: a job that succeeds on its second attempt keeps the first
   attempt's error. `runs/chat-follow-ups.ts:172` and `JobsPage.tsx:551` would show it. API.md does not say what `error`
   means then.
2. `jobs/service.ts` finish(): with the abort reason `shutdown` the outcome is ignored, so a job that finished during the
   shutdown runs again. Needs a job kind where repeating does harm.
3. `transcripts/store.ts` append(): after a crash in the middle of an append the replayed entry is written right behind
   the torn line; both become unreadable, against the comment in readAll(). P3.
4. `memory/service.ts` delete(): with A superseded by B and B by C, deleting B makes A current again although C replaced
   B; `memory/retention.ts` marks such an entry stale instead. P3.
5. `memory/export.ts`: ADR numbers shift once retention deletes old retired decisions; stale decisions are exported
   without a mark.
6. Runbooks: `byRun` knows only a runbook's newest run, so with two overlapping runs the end of the first gives no
   `runbook.finished`. The file comment suggests it may be intended.
7. Automations: an execution row left `running` by a master crash; whether something sweeps it was not checked.
8. Imported schedules keep a future `next_run_at` computed in the source's time zone until the next `config.changed` or
   restart.
9. Weak: a schedule fire and a runbook start bump `version`, so an open edit with If-Match conflicts. Job log lines stop
   for good after 2000 per job, later attempts included.

## Not reached

- `prompts/harness.ts`, `prompts/builder.ts`, `jobs/gc.ts`, `dbmaint/health.ts`, `dbmaint/sql-guard.ts`,
  `memory/review.ts`, `memory/stale.ts`, `skills/builtin.ts`, `confirmations/service.ts`, `inbox/service.ts`,
  `tasks/duplicates.ts` (start only), the callers of integration-run-tokens and git-grants.
- Repositories account-samples, accounts, auth, chat-requests, controller-chats, controller-pending, cycles, diagnoses,
  git-links, git-providers, integrations, lanes, master-samples, master-updates, nodes, pipeline-runs, pipelines,
  projects, repos, run-log, system.
