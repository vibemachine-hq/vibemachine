# sched: scheduler, work cycle, tasks, lanes, planned work (VM-2222) - notes for a later run

Stopped early on 2026-12-22 on the lead's word (planned until 13:20 UTC). Paths are relative to `packages/master/src/`
unless they start with `packages/`. Line numbers are of commit cec7f7cf8.

## Proven (JSON + failing repro, controls pass)

- `sched-owner-wait-dependency-deadlock` P2, regression_of VM-2037
- `sched-merge-status-cancelled-holds-review` P2, regression_of VM-661
- `sched-delete-last-open-subtask` P2, regression_of VM-1312
- `sched-recurring-pause-point-restart` P2
- `sched-snooze-lost` P3
- `sched-device-runbook-run-now-paused` P3, regression_of VM-2019 (startChat is a stub with the product's `automaticSession()`)

## Leads (from reading only: no test written, none confirmed)

Most promising first.

1. `tasks/service.ts:3320` resolveDeps, `:3336` reaches, `:3351` resolveParent: `reaches` follows only `depends_on`,
   `resolveParent` only `parent_id`. A subtask that depends on its own parent (or on a task behind it) is accepted; the
   parent is a container while the subtask is open, the subtask waits for the parent, both wait for ever. API.md:459
   says "no cycles -> 400". Check: create `{parent_id: X, depends_on: [X]}`; PATCH `parent_id` of a task that depends on X.
2. `tasks/service.ts:1431` waitForDesign and `:1388` waitForMerge add a dependency without a cycle check.
   (a) A design filed `for X` with `depends_on: [X]`: X and the design wait for each other.
   (b) A merge task for a run's branch filed with `depends_on: [<review task of that run>]`: merge selection wants
   dependencies `done` (`:594`), the review task now waits for the merge. Check both with `next()` in each mode.
3. `runs/dispatch.ts:510` resume() calls payload() again -> context() (`:1524`) -> claimMergeBatch (`:1722`, called at
   `:1907`), which starts ready merge tasks with no `created_at` cutoff. resume() uses only `payload`, so a kept or
   taken-over merge session may hold merge tasks its prompt never named (against VM-237/VM-787). Check: does the resume
   prompt name the queue; does `startTask` refuse for a resumed run; test with a kept merge run and a newer merge task.
4. `scheduler/service.ts:16-19` says design variant runs do not count against `cluster.max_parallel_runs` nor make the
   project busy; they are mode `dev` since VM-1839 and I suspect the active/direct run counts include them. Check: SPEC
   §6.2.1, use of `variantRuns` (`:81`), one active variant run with `max_parallel_runs: 1`.
5. `tasks/service.ts:2104` doDelete does not steer or release the run holding the task (sibling of VM-2023). Check:
   `api/tasks.ts:291` deleteTask, a queued run whose only task was deleted, a running one calling review.
6. `lanes/service.ts:196` stuckReason reads only `paused.task_id`, not `task_ids` (several conflicts, VM-2042), and raw
   run `task_ids` instead of claims (VM-2021). Check: a lane paused by two merge tasks, the first done, the second stuck.
7. `automations/service.ts:309` countSince (`db/repositories/automations.ts:146`): if `skipped` executions count towards
   `max_per_hour`, a rule over its limit keeps itself there. Check the SQL and what is stored for a skipped execution.
8. `tasks/flaky-tests.ts:319` filedToday and `:293` joinGroup match any task with source `test` and label `flaky`; test
   runs file such tasks by hand too, so they may use up the daily cap or be joined. Check what marks a registry task.
9. `tasks/service.ts:2016` setStatus never calls cycleMoved (doAct does, `:2614`). Check whether a stored cycle
   (VM-1607) then never ends or only its statistics are off.
10. `tasks/review-gate.ts:227` isRunsOwnTask uses `task_ids`, not claims (VM-2021): a task withdrawn from a run still
    passes the full gate for it. Check whether the claim check in `start` refuses it anyway.
11. `tasks/service.ts:1649` designReviewed(approve false) does not withdraw active holders. Check whether a run can
    still hold the design at that point.
12. `tasks/service.ts:594` dev selection accepts dependencies in done/review but not `verified`, so work that could start
    while A was in review cannot once A waits for the owner's approval. SPEC §4.3 literally says done or review: probably
    intended, look for a decision first.
13. `/tmp/hunt/logs/sched-drain-untestable-review.log` (not my run, not read) shows an AssertionError. If it is the
    2026-12-15 repro of VM-2037, check whether that fix still holds.

## Reviewed and found sound (reading only, unless a control is named)

- `runs/service.ts` start(): no await between the `taken_by_run` check and creating the run; dispatch starts a dev run's
  first task synchronously; `next` for test runs claims in a transaction.
- Flaky cap: rolling 24 h window on ISO timestamps, so midnight and time zones do not matter.
- Schedules claim before they fire and missed fires collapse into one; automations run at most once per event seq.
- `packages/shared/src/config/cron.ts` across DST (VM-2039); lane pause and resume with several conflicts (VM-2042, except
  lead 6); kept and pipeline runs in the phase logic (VM-2035, VM-2036); rollback of a bulk create.
- Controls that passed: the `cancel` action of a merge task (VM-661), cancelling or detaching the last subtask
  (VM-108, VM-1312), a snooze without a recompute, a recurring point without a restart, a review task behind a `ready`
  dependency (VM-2037).

## Read

- In full: `scheduler/service.ts`, `runs/mode.ts`, `tasks/` service, claims, cycles, review-gate, test-scope, release,
  design-review, flaky-tests; `lanes/service.ts`, `schedules/service.ts`, `automations/service.ts`,
  `runbooks/service.ts`, `projects/pause-points.ts`, `packages/shared/src/config/cron.ts`,
  `packages/shared/src/schemas/flaky.ts`.
- In part: `runs/dispatch.ts` (1-1400, 1470-1990), `runs/service.ts` (start(), 636-1240), `app.ts` (3340-3560).

## Not reached

- `runs/`: placement, resources, node-ceilings, oom-retry, limit-resume, limited-runs, setup-retry, stall, and merge.ts
  around waitForMerge. So project, lane, node and cluster limits together are not checked.
- `guards/service.ts`, `milestones/service.ts`; `tasks/`: duplicates, followups, review-watchdog, deadline,
  retrospective, footprints, similar search; `scheduler/`: placement-wait, side-stuck, device-task; `api/tasks.ts`.
- `packages/shared/src/footprint.ts` and `lanes.ts`: whether parallel dev runs can take tasks with overlapping paths.
- Keeping attempts, handoffs and lane order when tasks move between projects, lanes or milestones.
- The diffs of the listed commits: only `--stat` of 6e5437557, 566375300, 120ac36d7, ef985bfb3, 4fe8e828a, 6118fb83a and
  bb27e5256; none of 3bdc1def3, 4d0a00ba9, 5fd71a747, 18dd0b28b, 68975b9cb, 5b1ca89a7, d24a2d3f7, 2a11ce84e.
