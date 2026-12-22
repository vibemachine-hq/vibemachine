# plcx: placement and limits of parallel runs, and what watches over them

Twelve findings: eight are filed (`findings.json`: VM-2478, VM-2480, VM-2481, VM-2485), four are in `candidates/plcx-*.json`.
A file named here may hold one of them; the rest of it looked sound.

## Read, no defect found

In full:

- packages/master/src/runs/placement.ts
- packages/master/src/runs/resources.ts
- packages/master/src/runs/node-ceilings.ts
- packages/master/src/runs/memory-window.ts
- packages/master/src/runs/memory-stats.ts
- packages/master/src/runs/oom-retry.ts
- packages/master/src/runs/limit-resume.ts
- packages/master/src/runs/limited-runs.ts
- packages/master/src/runs/setup-retry.ts
- packages/master/src/runs/setup-hold.ts
- packages/master/src/runs/stall.ts
- packages/master/src/runs/side-modes.ts
- packages/master/src/runs/push-denied.ts
- packages/master/src/runs/diagnoses.ts
- packages/master/src/runs/summary.ts
- packages/master/src/runs/context.ts
- packages/master/src/scheduler/placement-wait.ts
- packages/master/src/scheduler/placement-wait-fixes.ts
- packages/master/src/scheduler/side-stuck.ts
- packages/master/src/scheduler/device-task.ts
- packages/master/src/guards/service.ts
- packages/master/src/milestones/service.ts
- packages/master/src/tasks/duplicates.ts
- packages/master/src/tasks/followups.ts
- packages/master/src/tasks/review-watchdog.ts
- packages/master/src/tasks/deadline.ts
- packages/master/src/tasks/retrospective.ts
- packages/shared/src/lanes.ts

In part (lines read):

- packages/shared/src/footprint.ts (all but a few lines around 120-128)
- packages/master/src/runs/summary-migration.ts (1-80)
- packages/master/src/runs/resume-block.ts (1-80, 145-185)
- packages/master/src/runs/mode.ts (180-330)
- packages/master/src/runs/dispatch.ts (565-680, 1035-1110)
- packages/master/src/runs/service.ts (455-560, 582-1420, 1660-1990, 2726-2836, 3480-3900, 3930-4449)
- packages/master/src/scheduler/service.ts (60-205, 280-1560)
- packages/master/src/tasks/service.ts (109-148, 690-800, 1015-1125, 1870-1900, 2868-2910)
- packages/master/src/tasks/review-gate.ts (1-190)
- packages/master/src/tasks/claims.ts (1-33)
- packages/master/src/tasks/cycles.ts (170-235)
- packages/master/src/lanes/service.ts (175-300, 445-475)
- packages/master/src/pipelines/targets/agent.ts (60-330)
- packages/master/src/inbox/health-events.ts (100-175)
- packages/master/src/auth/tokens.ts (10-60, 130-200)
- packages/master/src/app.ts (3020-3053, 3330-3575, 4095-4140, 4907-4947)

`packages/master/src/tasks/footprints.ts` does not exist: the check is `parallelGuard` in `tasks/service.ts`.

## Refuted

By reading only, no test:

- Two starts for one free slot: `RunService.start` has no await between the holder check and creating the run.
- Kept runs missing from the overlap check: `parallelGuard`'s ACTIVE_RUN includes `idle`.
- Limit pacing bypassed when a profile start is refused and planned again: one replacement per refused start.
- Kept test run that resumes starts a new test pass: `cycleRunEvent` compares `first_started_at` (VM-2040).
- Setup retry on another node loses services, account pin or a named node: `retryResources`, `account_pin`, `node_pinned`.
- Controller follow-ups lost at a master start: wired with `hold_if_unavailable` (VM-2018).
- Retrospective cut off by an event list limit: the repository's `list` has no default limit.
- `raise()` after a guard decision in the wrong order: not reachable.
- Attempts and handoffs lost when a task moves to another project: docs/API.md has no such move.

## Leads

None of these has a test.

1. Guard hold on a session that goes idle: `GuardService.expireHolds` looks only at `running` runs. A chat asleep (auto
   sleep below 15 min, or by hand) or a dev run kept on a limit with a hold past its time is stopped as "timeout" at the
   first tick after it wakes, even right after the owner's message. Missing: a test with `idle`, then `running`.
2. OOM retry of a lane's run that had claimed no task yet: `startOomRetry` passes neither lane nor task, so the retry
   starts in the main stream. Rare. It also passes no service reservation (`opts.services`) of a runbook's run.
3. `movedForRetry` when no other node fits: the run keeps its account without a look at whether that is limited by now.
   Unknown: how the dispatcher reacts to it.
4. `runs/context.ts`: tasks of a merge run's batch that do not fit the prompt budget are left out of the prompt although
   the run holds them. `vibem next` may well return them; not checked.
5. Review watchdog: test runs that ended `limited` or `lost` count as "looked at it without verify or reject". Two of
   them raise the item early. The header comment may mean it so.
6. `runCounters` in `runs/mode.ts` takes a test run's `started_at`, new after a usage limit, as the last test: dev runs
   that ended in between look tested. It seems to feed only the numbers in the status (`inputs`).
7. Placement wait: while the cluster is full a pass ends before `settleWaits`, so an old episode keeps its `since` and the
   item can come up at once with a time that includes the wait for a slot. Near VM-2309.
8. `globsOverlap` with a task path of `.`: not tried.

## Not reached

- Task order and `position` when a task moves between lanes or milestones: only the lane views were read, no write path.
- Project, lane, node and cluster limits together with five parallel dev runs: read in the scheduler and placement, but no
  test runs a whole pass with all four limits set. `plcx-profile-starts-overlap` covers one pass with five dev slots.
- Waking a sleeping chat or controller on a node without memory left (the kept work run has a finding; this has not).
- The node's side of limits and memory reports.
