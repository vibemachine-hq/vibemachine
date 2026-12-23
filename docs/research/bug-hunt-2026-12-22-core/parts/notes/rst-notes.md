# VM-2222, reviewer `rst`: restarts and reconnects (2026-12-22, second run)

A = packages/node/src/agent.ts, R = packages/node/src/runs.ts, D = packages/master/src/runs/dispatch.ts,
S = packages/master/src/runs/service.ts, N = packages/master/src/nodes/service.ts.

## The three suspicions of VM-1993
1. **Pipeline scripts orphaned on nodes: confirmed** (rst-shutdown-node-step, rst-queued-pipeline-run-fails-at-start).
   Nobody stops the script after a crash, a shutdown or a drop: the shutdown closes the node sockets before it aborts the
   jobs, a drop does not abort the step's signal, the hello has no script reconciliation, nodes/orphans.ts leaves scripts
   alone (VM-1798). It runs to its own timeout (up to 2 h). With `retries` the deploy runs twice in one checkout. Only a
   restart of the node reaps scripts.
2. **Reports queued while disconnected: confirmed in part** (rst-exit-lost-in-node-stop, and lead 1).
   Transcripts: on disk, acked, replayed, survive a node restart. `run.exit`: in memory, listed in the hello, sent again
   until a later heartbeat ack (10 min), lost with a node stop. `run.status`, `run.step`, `run.salvaged`: in memory while
   disconnected, lost in a half-open socket or with a restart. `account.login_done`: dropped when not connected, the
   master fails pending logins at the next hello. `command.result`: dropped when the connection changed. On the master:
   status and exit of an ended or foreign run are ignored, `run.step` is still taken.
3. **Runs in `starting` at a master restart: dropped (reading).** Crash after `starting`, before `run.start`: the next
   hello lacks the run, it ends `lost`, its tasks are released (D:949-1000). Accepted by the node: listed, kept. Ended
   run still live on the node: killed at the hello. Node never back: `lost` after the grace. `queued`: `lost` at startup,
   setup retries kept. Graceful shutdown: `failed`, "dispatch failed". Interactive resume: back to `idle`. No run was
   started twice, no container without an owner. Exceptions are leads 4-6.

## Read, no defect found
- Node: spool.ts, node-exec.ts; A:500-1010, 1280-1877; main.ts:520-646; R:905-1480, 1795-2070, 2500-2690, 2860-3175,
  3930-4400, 4651-4716, 4855-4930; workspace.ts:1220-1480; self-update.ts.
- Master: jobs/service.ts:200-620; pipelines executor, node-scripts, targets node/via-node/shell; nodes orphans,
  node-update, auto-updater; N:1440-1560, 1690-1725, 2520-3215; D:1-1130, 1325-1433; S:1040-1290, 1480-1835, 2090-2330,
  3505-3620; runs/salvage, push-denied; merge.ts:335-900, 1085-1215, 1335-1405, 1642-1735; the onReady/onClose hooks of
  app.ts. The findings and leads are the exceptions.

## Refuted
- A repeated recovery of a conflict merge opens no second merge task (found by title).
- Crash between the end of a run and its merge mark: the 48 h scan for unmarked runs covers it.
- `dispatchSetupRetries` claim + crash: `lost` at start, the task is free again.
- Shutdown requeue of a `resume_after_restart` step works for steps on the master (loopback).
- `run.start` is answered at once, so the window for a lost answer is small (lead 5).
- An idle interactive session keeps its directory after a failed push.
- The Docker update helper does not check the connection to the master; it does not trigger rst-node-stop-during-adoption.

## Leads (from reading, no repro)
1. A:1740 `sendReport` keeps only `run.exit`: `run.salvaged` and `run.status` sent into a dead socket are lost. Salvaged
   branch without merge task and note; a run stays `starting` for its whole life (soft stops skip it, a later failure
   counts as setup failure). Check: copy packages/node/src/agent-exit-resend.test.ts.
2. merge.ts:556-561: a run-end merge that fails for a transient provider error (Git server restart) gives only
   `run.merge_failed`; nothing tries it again.
3. R:1341-1363 `salvageLostRun`: any refusal other than the known ones drops the session dir after one attempt.
4. D `onNodeSessions`: a limit-kept dev run being resumed at a master crash ends `lost` without `mergeEnded`, unlike
   `onNodeUnreachable`.
5. D `startOnNode` catch: a drop between `run.start` and its answer on a resume revokes the git credentials while the node
   runs the session; `onNodeSessions` skips live runs that are `idle` or `queued`.
6. S:1268: a stop of a `starting` run whose node is away ends it without merging what an earlier segment pushed.
7. Proven by the second reader, now part of rst-node-update-cordon-after-master-restart: the `update_plan` cordon.
8. Node jobs with `max_attempts: 1` requeued by a shutdown start before nodes connect: tools/updates.ts:391,
   nodes/packages-update.ts:35, gates/service.ts:82, api/mcp.ts:50, docker.prune (app.ts:3818), registry/cleanup.ts:378.
9. SPEC §17.45.5 describes `reconcile` (VM-1395); `recover()` has none.

10. docker/runtime.ts `handle()`: `done` reads only `StatusCode` of `POST /containers/<id>/wait`. After a cut connection
   (or an `Error` in the answer) the run ends while its container may still run (Docker `live-restore`), on a session dir
   that is being removed. No repro.

## Second reading (merges)
- rst-push-failed-work-deleted now has rst-returning-node-loses-work; rst-reboot-drops-uncommitted-work has
  rst-reboot-host-run-succeeds; rst-node-stop-during-adoption has rst-pending-stop-node-restart-no-exit;
  rst-adopted-session-forgets-jobs has rst-paused-run-frozen-after-node-restart. All repro files stay.
- Refuted: "a stop hits a frozen agent" (paused run): Docker resumes a paused container it sends a signal to.
- New, not read twice yet: rst-refused-node-not-auto-updated.

## Not reached
Pipeline steps that start agent runs at a master restart, device leases, test machines, workspace terminals on a drop,
takeover + node restart, VM-2220 in depth, tool installs cut by a node restart, git grants sealed without a vault key, the
order of exit and transcript replay after `welcome`.
