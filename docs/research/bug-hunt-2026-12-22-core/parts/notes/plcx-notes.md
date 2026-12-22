# plcx: placement and limits of parallel runs, and what watches over them

## Read, no defect found

Paths below `packages/master/src/` unless given. In full:

- `runs/`: placement.ts, node-ceilings.ts, resources.ts, memory-window.ts, oom-retry.ts (findings), limit-resume.ts,
  limited-runs.ts, setup-retry.ts, setup-hold.ts, stall.ts, side-modes.ts, push-denied.ts, diagnoses.ts, context.ts
- `scheduler/`: placement-wait.ts, placement-wait-fixes.ts, side-stuck.ts, device-task.ts
- `guards/service.ts`, `milestones/service.ts`
- `tasks/`: followups.ts, review-watchdog.ts, deadline.ts, retrospective.ts
- `packages/shared/src/lanes.ts`

In part: `packages/shared/src/footprint.ts` (nearly all), `tasks/duplicates.ts` (all but lines 20-60),
`runs/summary.ts` (1-470), `scheduler/service.ts` (60-205, 280-1560), `runs/service.ts` (455-560, 582-1240, 1660-1990,
2726-2836, 3480-3760, 3930-4420), `runs/mode.ts` (180-300), `runs/dispatch.ts` (1035-1110), `tasks/service.ts` (109-148,
690-800, 1015-1125), `tasks/review-gate.ts` (1-190), `tasks/claims.ts` (1-33), `pipelines/targets/agent.ts` (60-330),
`inbox/health-events.ts` (100-175), `auth/tokens.ts` (10-60, 130-200), the wiring in `app.ts` (3020-3053, 3330-3575,
4095-4140, 4907-4947).

`tasks/footprints.ts` does not exist: the check is `parallelGuard` in `tasks/service.ts`.

## Refuted

- Two starts for one free slot: `RunService.start` has no await between the holder check and creating the run.
- Kept runs missing from the overlap check: `parallelGuard`'s ACTIVE_RUN includes `idle`.
- Controller follow-ups lost at a master start: wired with `hold_if_unavailable` (VM-2018).
- Retrospective cut off by an event list limit: the repository's `list` has no default limit.
- `raise()` after a guard decision in the wrong order: not reachable.

## Leads

## Not reached
