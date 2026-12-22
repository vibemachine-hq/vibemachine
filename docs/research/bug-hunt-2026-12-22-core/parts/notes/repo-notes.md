# repo: data layer, schedules, automations, runbooks, memory, prompts, jobs

Findings: repo-schedule-tick-overlap (VM-2402), repo-pause-point-review-verified (VM-2411), repo-job-queue-busy-loop,
repo-milestone-revert-keeps-check, repo-imported-schedule-fires-at-once, repo-job-error-after-success,
repo-transcript-torn-line.

## Read, no defect found

By reading, no tests of mine. The findings and leads are the exceptions.

- `db/repositories/`: runbooks, schedules (with the MCP catalog and checks), idempotency, confirmations, followups,
  pause-points, milestones, task-notes, integration-run-tokens, git-grants, inbox, usage, jobs, skills, tasks, runs,
  automations, usage-insights, history, cycle-stats, context, db-samples, prompts, flaky-tests; most of search, memory.
- Services: runbooks, schedules, automations, transcripts (service, store, retention), memory (service, export,
  retention), jobs/service, dbmaint/service, history, milestones, tasks/followups, tasks/flaky-tests, prompts/service,
  prompts/diff, prompts/preview; most of dbmaint/stats, skills, usage (service, insights, budget), pause-points.
- Repositories chat-requests, controller-chats, git-links, lanes, master-samples, master-updates, nodes, pipeline-runs,
  projects, repos, system, account-samples, accounts, auth, controller-pending, cycles, diagnoses, git-providers,
  integrations, pipelines. `tasks/duplicates.ts` 1-260. `prompts/builder.ts`, `jobs/gc.ts`, `dbmaint/health.ts`, `dbmaint/sql-guard.ts`,
  `memory/review.ts`, `memory/stale.ts`, `integrations/mcp-run-tokens.ts`, `events/outbox.ts`, `runs/test-gate.ts`,
  `runs/test-continuation.ts`; `projects/template-service.ts` 1-400.
- `scripts/migrations-check.mjs`, `packages/shared/src/config/cron.ts`, `api/list.ts`, the idempotency part of
  `api/register.ts`, `nodes/devices.ts` sync().
- In part: `projects/import.ts` 640-985, `config/settings-archive.ts` 200-330.

## Refuted

- sched-notes lead 7: `countSince` counts running, succeeded and failed executions, not skipped ones.
- A device runbook firing again after a master restart: `DeviceService.sync` publishes `device.connected` only when the
  stored flag changes or the device is new.
- `taskTransitions` losing the previous status through retention: `history.purge` keeps each entity's newest record.
- A scheduled `start_run` or runbook failing with 409 in a paused project: intended (VM-2019, VM-939).
- A recurring pause point that fires again after a master restart: true, but filed already (VM-2244).

## Leads

None proven.

1. `jobs/service.ts` finish(): with the abort reason `shutdown` the outcome is ignored, so a job that finished during the
   shutdown runs again. Needs a job kind where repeating does harm.
2. `memory/service.ts` delete(): with A superseded by B and B by C, deleting B makes A current again although C replaced
   B; `memory/retention.ts` marks such an entry stale instead. P3.
3. `memory/export.ts`: ADR numbers shift once retention deletes old retired decisions; stale decisions are exported
   without a mark.
4. Runbooks: `byRun` knows only a runbook's newest run, so with two overlapping runs the end of the first gives no
   `runbook.finished`. The file comment suggests it may be intended.
5. Automations: a master crash during a webhook or `start_run` action leaves the execution `running`. After the restart
   the outbox delivers the event again, `claim()` refuses it as handled, and a grep found nothing that sweeps such rows:
   the action is lost without an inbox item (SPEC 17.11: "failures create inbox items"). A graceful stop waits for the
   handler. No test written; `vibem task similar` found nothing on it. Probably P3.
6. Imported schedules keep a future `next_run_at` computed in the source's time zone until the next `config.changed` or
   restart.
7. Weak: a schedule fire and a runbook start bump `version`, so an open edit with If-Match conflicts. Job log lines stop
   for good after 2000 per job, later attempts included.

## Not reached

- `prompts/harness.ts` (first 150 lines read), `skills/builtin.ts`, the rest of `tasks/duplicates.ts` and
  `projects/template-service.ts`, the git-grants caller `git/read-proxy.ts`, repository run-log.
- `inbox/service.ts` and `confirmations/service.ts`: not read here, see gchat-notes.
