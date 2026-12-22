# runx: unread parts of runs, scheduler, pipelines, packages, prompts; the rest of the CLI (2026-12-22)

Findings (7, each with a failing repro): runx-peak-memory-of-resumed-work-run (P2), runx-agent-step-run-survives-crash
(P2, step lead 1), runx-takeover-reply-unpauses-loop (P3, step lead 2), runx-automation-action-lost-in-crash (P3, repo
lead 5), runx-nixpkgs-index-full-disk-crash (P3), runx-artifact-cut-short-on-full-disk (P3),
runx-failed-resume-keeps-device (P3, what is left of step lead 4). All but the agent step one have a passing control.
The draft of the fifth run is replaced by `repro/runx-agent-step-run-survives-crash.test.ts`.

## Read, no defect found

By reading only; the findings and leads are the exceptions. Whole files:

- `packages/master/src`: artifacts/index, artifacts/local-store, automations/index, jobs/script-exit, packages/nixpkgs,
  pipelines/targets/shell, prompts/diff, runs/danger-repos, git-status, host-admin, limit-drift, memory-stats,
  memory-window, model-scorecard, permissions-summary, read-scope, stamps, summary-migration, task-files,
  scheduler/device-task, scheduler/placement-wait-fixes, tools/latest, git/github-adapter, git/github-permissions,
  runs/limit-resume, events/outbox, prompts/index.
- `packages/cli/src`: command-lint, commands/by-name, cycle, doctor, forge, index, slugs, waits; resolve, suggest.
- `packages/shared/src/format`: doctor, generic-remote, index, markers, next, node-install, run-log, slug, task-route,
  ui-shots.
- `scripts/lib`: classic-dockerfile.sh, compose-host.sh, run-image.sh; `.github/actions/setup/action.yml`,
  `.github/ISSUE_TEMPLATE/` (the end of feature_request.yml excepted).

In part, for the callers: pipelines/targets/agent 60-end, ssh 60-330; pipelines/executor 735-830 and 1040-1185;
runs/dispatch 300-550, 690-840, 955-1000; runs/service 480-560, 800-850, 1600-1900, 2095-2150, 3225-3295, 3435-3600;
scheduler/service 325-420, 635-700, 785-815, 1385-1420; automations/service 1-140, 285-420; nodes/devices 60-140, 200-390;
jobs/service 335-372; packages/service 325-415, 635-670; scheduler/placement-wait 1-140; node `attachments.ts` 85-125.

## Refuted

- **Step lead 4, as it was written** (a device stays locked on the first node after a setup retry): when a setup fails
  on the node, its `run.exit` releases the devices (`dispatch.ts` 795) before the retry moves the run. A first dispatch
  that fails ends the run at once, and the lock of an ended run is stale. By reading, one way is left: a retry whose
  dispatch fails on the second node and then moves to a third one. Same cause as runx-failed-resume-keeps-device.
- The task files of a run that cannot be read: `loadTaskFiles` logs it, the run starts without them.

## Leads (none proven)

1. `git/github-adapter.ts` `health()` of a GitHub App asks for an installation token, which is cached for up to an hour:
   an App removed on GitHub may look healthy that long. Not followed into `github-app.ts`.
2. Step lead 3: an agent step that times out gets a soft stop of 2 min, its retry starts after 30 s by default. True by
   reading (`executor.ts` 1164, `agent.ts`), needs `retries` on the step; the overlap is about 90 s. Weak.
3. `memory-stats.ts` `measuredMemory()`: five measured runs are enough for a default limit, and runs that ended early
   (limited, failed after a minute) count. A young project whose first runs all ended early could get 256 MB. Missing:
   whether so short runs are measured at all (samples every 30 s). SPEC names the five runs, so perhaps intended.
4. `summary-migration.ts`: a worker run's only summary that is marked stale is deleted without being moved to the run.
   Runs once, at the upgrade over VM-1925. Is it meant?
5. `model-scorecard.ts`: a review without a run (by the owner) leaves the run before it as the one that is judged.
6. `slug.ts`: `ї` and `ё` are decomposed by NFKD before the table is read, so they give `i` and `e`, not `yi` and `yo`
   (seen by running it). Cosmetic.
7. `run-image.sh` `run_image_ensure`: a failed `docker tag` is not checked, the tag is printed as if it existed.
8. `forge.ts` `issue ls`: filters by state after the master read at most 10 pages of all issues, so old open issues of a
   large repo are missing without a word. Not tested; see the `listIssues` lead in prov-notes.

## Not reached

- `pipelines/targets` other than agent and ssh, `prompts/harness.ts`; whether other CLI commands than those above exit 0
  after a failure (cli and clib have most of them).
- A second look at the callers of `danger-repos.ts` and `host-admin.ts` (the danger session's credentials).
