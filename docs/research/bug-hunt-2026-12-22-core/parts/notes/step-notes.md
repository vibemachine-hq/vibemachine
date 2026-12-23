# Notes, area `step` (2026-12-22, stopped early by the lead)

Pipeline steps that start runs or wait, device leases, test machines, chat extras, takeover. Paths are under
`packages/master/src`; S = `runs/service.ts`. Findings: `candidates/step-*.json` (2), each with a failing repro and a
passing control. In the archived-project finding the schedule and the window are tested; its webhook and event triggers
are from reading (same `fire()`). In the takeover finding the test sees the stop sent to the node; that the node then
deletes the directory is from reading (`packages/node/src/runs.ts` `stop` -> `releaseKept` -> `workspace.ts` `release`).

## Read, no defect found (reading only, no tests)

- `pipelines/executor.ts`, `triggers.ts`, `rules.ts`, `targets.ts`, `targets/agent.ts`, `agent-prompt.ts`; the wiring of
  pipelines and approval cards in `app.ts` 5195-5390. The findings and leads are the exceptions.
- `nodes/devices.ts`; `runs/dispatch.ts` 255-1000; `runs/test-machines.ts` (master side).
- S 690-1340, 1575-1835, 2095-2330, 3225-3290, 3500-3640, 3700-3900; `runs/limit-resume.ts`, `runs/setup-retry.ts`.
- `runs/chat-files.ts`, `runs/chat-logins.ts`, `api/chat-requests.ts`.

## Refuted

- Lead 10 of `run-notes.md` (devices stay locked when a run ends without an exit report): a lock of an ended run counts
  as stale in `pickDevices` / `pickGpus`, so the next run takes the device.
- An approval card closed by archiving the project leaves its run waiting: `closeForProject` publishes `inbox.resolved`,
  which rejects the run.
- Agent runs taken for runs of the project's loop: `mode.ts`, `stall.ts`, `test-gate.ts`, `cycles.ts`, `review-gate.ts`
  and the scheduler leave `pipeline_step` runs out.

## Leads (from reading, none proven)

1. **A master crash leaves the run of an agent step behind.** `PipelineRunService.recover()` ends or requeues the
   pipeline run; nothing I found stops the agent run (no other use of `run.pipeline_step` does). It would go on without
   its token cap being watched, and a rerun or a `resume_after_restart` step would start a second one. SPEC §17.45.10:
   timeout, cancel and shutdown stop the run; a crash is not named. A draft repro was written but **never ran**: it
   stopped at `import 'pino'`, which does not resolve from `repro/`. Draft: `private/step-master-crash-orphans-agent-step.draft.ts (snapshot artifact)`.
2. **A taken-over run does not pause the loop while it answers.** `scheduler/service.ts` 349 (also 650 and 800) looks for
   `takeover` only among `idle` runs, though the comment says "idle or not". Suspected: in `workflow.mode: parallel`, or
   with lanes, other runs start during the owner's turns. Check: the lanes setup of `scheduler/service.test.ts` with a
   taken-over run in status `running`.
3. `targets/agent.ts`: at a timeout the run gets a soft stop (2 min), but the retry starts after 30 s: two runs of one step.
4. `runs/dispatch.ts` `attachDevices`: a run moved to another node by a setup retry seems to keep its device lock on the
   first node until it ends. Two starts at once for one device: placement reserves nothing, the second fails at dispatch.
5. `nodes/devices.ts` `acquire`: a shared GPU asked for by its label is not counted in `shared_run_ids`.
6. A crash between the owner's answer to an approval card and `decide()` leaves the run in `waiting_approval`; `recover()`
   does not look at the card. The window is one tick.

## Not reached

Test machines on the node (`packages/node/src`), a node restart during a takeover, `chat-data.ts`, `chat-forms.ts`,
`chat-secrets.ts`, `chat-owner-actions.ts`, `chat-progress.ts`, controllers of paused, archived and deleted projects,
login cards in `chat-requests.ts`. Pipelines have no step that calls another pipeline that I saw in `targets/`.
