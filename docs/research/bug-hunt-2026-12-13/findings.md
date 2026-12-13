# Bug hunt 2026-12-13: master, node, CLI and runs (VM-1721)

Status: done (dev run 01M9QXAHV2507CYGCC6PK47HSW, 2026-12-13). **21 confirmed findings** (1 P1, 13 P2, 7 P3), each
with a reproduction test that **fails while the bug is there**. 20 are filed as bug tasks in M30 (**VM-1788..VM-1807**,
label `bug-hunt`); 1 went as evidence to the open task that covers its symptom (VM-1772). Evidence was also added to
VM-1767 and VM-1759. No product code was changed.

## Method

- Tree: this run's branch, at develop `ced420c4` plus the hunt files.
- Leads from the live master, read with the run token: `run.ended` events of the last 7 days (508 runs: 17 failed,
  5 lost, 21 limited, 16 stopped), `inbox.created` events since 2026-12-10, `git.workflow_run` events, the CI run list,
  and the controller notes on VM-1721. A dev-run token cannot list other runs or read their logs, the project inbox or
  the master's own logs. So transcripts and per-run system logs were not read, and the leads were matched to code.
- Eight reviewer agents in two waves, one area each, all using one brief (`reviewer-brief.md`). Wave 2 covered what
  wave 1 had not reached, with wave 1's results listed as known (`known.md`). Each candidate had to be proven by a test
  that asserts the correct behaviour. Candidates that could not be proven are listed below, not filed.
- Reproductions live in `repro/` (outside `packages/`) and run with their own config. The config has no chunk
  projects, so each file runs once:
  `VIBEM_TEST_WORKERS=1 pnpm vitest run -c docs/research/bug-hunt-2026-12-13/vitest.config.ts [file]`.
  They use the product's in-process setups (`memoryDb()`, `buildApp`, fake node transport and runtimes, real `git` in
  temp dirs). No Docker, no provider calls, no network services.
- The lead re-ran every file before filing. Of 20 files, **19 fail as quoted, with 26 failing tests**. 4 tests pass: 1
  sanity test, and the 3 tests of `cfg-update-check-nightly-order.test.ts`, which documents correct behaviour (see
  below).
- Duplicates: `vibem task similar` was run on every title, by the reviewer and again by the lead before filing.
- Data files: `findings.json` (all fields) and `filed.json` (finding id → task key).

## Findings

| Task | Prio | Area | Finding | Reproduction |
|---|---|---|---|---|
| VM-1788 | P1 | Git / per-task merge on review | Per-task merge on review merges any commit named in the request, not only one on the run branch: bypasses the untrusted hold and the merge secret scan | `repro/git-integrate-foreign-sha.test.ts` |
| VM-1789 | P2 | Runs / run end after per-task merges | A failed or lost dev run sends its tasks already merged on review back to ready, so merged work is redone | `repro/runs-failed-run-reopens-merged-review-tasks.test.ts` |
| VM-1772 (note) | P2 | Runs / task review (per-task merge) | Review before the run's first push moves the task to review unmerged; the advised 'vibem run push, then review again' is refused with 409 | `repro/runs-review-before-push-cannot-retry.test.ts` |
| VM-1790 | P2 | Chat follow-ups | Chat follow-up merged:<KEY> ignores the per-task merge on review: it fires only at run end or when the task is verified | `repro/inbox-followup-merged-on-review.test.ts` |
| VM-1792 | P2 | Run follow-ups (vibem followup) | Run follow-ups are never cancelled: the controller is told 'Do it now' for a follow-up task the owner cancelled | `repro/inbox-followup-never-cancelled.test.ts (test 1)` |
| VM-1794 | P2 | CLI / wait contract | vibem run wait, POST /wait and run log -f treat a work run kept on a usage limit (idle) as ended | `repro/cli-run-wait-limit-kept-idle.test.ts` |
| VM-1795 | P2 | Accounts / usage limits | Claude's 'You've hit your 5-hour limit' text is not recognised: the account is limited +1 h instead of until its reset, and runs keep landing on it | `repro/sched-account-limits.test.ts (describe "Claude 5-hour limit wording")` |
| VM-1796 | P2 | Accounts / limited handling | A successful result of another run on the same account clears a limit that was just learnt, so the next run is placed on the limited account | `repro/sched-account-limits.test.ts (describe "limit learnt by one run is undone by a sibling run")` |
| VM-1798 | P2 | Pipelines / nodes (orphan auto-stop) | A pipeline step running on a node is stopped as an orphan (run_unknown) after 10 minutes and fails with exit 143 | `repro/pipe2-script-container-orphan-stopped.test.ts` |
| VM-1799 | P2 | Pipelines / triggers | A merge trigger without branch ignores the repo's merge_to: it never fires on pushes to develop and fires on pushes to main | `repro/pipe2-merge-trigger-ignores-merge-to.test.ts` |
| VM-1800 | P2 | Pipelines / rights | Cancelling a run of a global pipeline is not owner-only: the global controller cancels owner release/promotion runs it may not start | `repro/pipe2-global-run-cancel-not-owner-only.test.ts` |
| VM-1801 | P2 | Nodes / auto-update | A node cordoned for an automatic update stays cordoned for ever when the master restarts during the update | `repro/node2-auto-update-cordon-lost-on-master-restart.test.ts` |
| VM-1803 | P2 | Runs / soft stop × kept limited sessions | A soft stop (budget, guard, controller, pipeline) is lost when the run hits a usage limit inside its 2-minute window: the run is kept idle and resumed later | `repro/runs2-soft-stop-limit-kept.test.ts` |
| VM-1806 | P2 | Runs / owner gates (setup hold, stall pause) | A setup-failure hold and a stall pause are raised for the same runs, and the owner's Resume on the hold does not resume | `repro/inbox2-setup-hold-plus-stall-item.test.ts` |
| VM-1791 | P3 | Chat follow-ups / CI | A ci:<file> follow-up never fires for a run first recorded without its workflow file: the run is never re-recorded | fixed; test in `packages/master/test/ci-follow-ups.test.ts` |
| VM-1793 | P3 | Run follow-ups (vibem followup) | Run follow-ups wait for ever when their trigger task is cancelled or deleted | `repro/inbox-followup-never-cancelled.test.ts (test 2)` |
| VM-1797 | P3 | Git read proxy / traces | Read proxy counts a cut and retried upload-pack attempt's bytes as sent: traces and limiter stats overstate 'down' | fixed; test in `packages/master/src/git/read-proxy-upload-pack.test.ts` |
| VM-1802 | P3 | Pipelines | Rerun starts runs of a disabled pipeline | `repro/pipe2-rerun-of-disabled-pipeline.test.ts` |
| VM-1804 | P3 | Runs / time limits × kept sessions | Resuming a kept session sends the config time limit, dropping the owner's live change and the limit fixed at start | `repro/runs2-limit-resume-time-limit.test.ts` |
| VM-1805 | P3 | Runs / stall monitor × kept sessions | A resumed kept run loses the progress it made before its usage limit and can count as a run without progress | `repro/runs2-limit-resume-progress.test.ts` |
| VM-1807 | P3 | Inbox / stale sweep and gates | The stale sweep resolves an approval whose gate has a hook one hour after its run ended, so the owner can no longer approve it | `repro/inbox2-stale-resolves-hooked-approval.test.ts` |

## Leads from the owner and the controller

- **CI follow-up 01M9QKD3S9SD10DZYYE1ZS3VYJ did not fire.** The follow-up was `ci:nightly.yml@develop#vibe-machine`,
  set at 11:42:56Z. Nightly run 49105275599 succeeded at 11:52:02Z. The master recorded that run at 11:54:13Z as event
  `git.workflow_run` #59808 (`01M9QM1RTNE5GMTHDZQBDW9PNP`) with `workflow: "Nightly"` and no `workflow_file`, which
  means the master was running a build from before VM-1710. In that build only the name could match, and `nightly.yml`
  is not `Nightly`. After the upgrade the follow-up still cannot fire: the run is already recorded and is never
  recorded again with its file. → **VM-1791**.
- **The global controller's `config set parallel.dev_runs … --why` did not become an owner_action card.** The cause is
  that handler-level owner-only 403s carry no `details.reason=owner_only`. This is the scope of VM-1767; the root cause
  and the file list were added there as a note.
- **The update check ranks `0.5.2` above `0.5.2-nightly.*`.** The comparison works: an older nightly is offered a newer
  nightly of the same base. Only a plain `X.Y.Z+sha` build (built locally from develop) is never offered same-base
  nightlies. SPEC §17.45.9 chooses this: newer means a higher version, and build metadata is ignored. Published images
  always carry the nightly or release stamp. No bug; it would be a spec change if wanted.
  `repro/cfg-update-check-nightly-order.test.ts` documents it and passes.
- **"Run pushed no branch" at review.** VM-1715 fixed the plain `git push` case. A review that arrives before any push
  is still broken (moved to review unmerged, and the retry gets 409). Evidence added to **VM-1772**.
- **14 dev runs ended `limited` in clusters.** Three causes were found: the Claude "5-hour limit" text is not parsed
  (**VM-1795**), a sibling run's result clears a fresh limit (**VM-1796**), and the room check ignores runs in flight
  (evidence on **VM-1759**).
- **"3 runs without progress" blocked items listing test runs that found nothing to do.** These match VM-1540 (fixed
  2026-12-11 02:06Z; `runs/mode.ts` `heldReview`/`testHeld` and its test). The items seen predate the fix or its
  deploy. The same items also show the double card (setup hold + stall) for clone-stall runs → **VM-1806**.

## Details

### VM-1788 — Per-task merge on review merges any commit named in the request, not only one on the run branch: bypasses the untrusted hold and the merge secret scan

- **Area / severity:** Git / per-task merge on review, P1
- **Symptom and evidence:** A dev-run token lands any upstream commit on merge_to with one POST /tasks/:id/review {integrate:[{repo, sha}]}: another run's unreviewed branch, an untrusted run held for the owner (VM-856), a branch the merge secret scan blocked (VM-1133). A prompt-injected agent in any trusted dev run can do it.
- **Where:** packages/master/src/runs/merge.ts:951 MergeService.integrate (item.sha from the request body goes to mergeBranch/nodeMerge unchecked; the secret scan and untrustedSources look only at the run's own branch); providers resolve any commit: git/builtin.ts:369 commitOf, github.ts:524, gitlab.ts:331, bitbucket.ts:564
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/git-integrate-foreign-sha.test.ts` — fails with: expected 'd1fc09d2…' to be 'd6e8014c…' (main moved to another run's commit; the scan saw only run A's clean branch)
- **Expected:** SPEC §6.5 per-task merge on review: the review names the commit of the run branch; the untrusted hold and the merge secret scan apply to what lands.
- **Fix hint:** Refuse (status error) unless item.sha is the run branch tip or an ancestor of it (git merge-base --is-ancestor in the merge-scan fetch); better, make mergeBranch enforce "a commit of head" when sha is given.

### VM-1789 — A failed or lost dev run sends its tasks already merged on review back to ready, so merged work is redone

- **Area / severity:** Runs / run end after per-task merges, P2
- **Symptom and evidence:** Every failed/lost dev run that merged tasks on review: those tasks, already in merge_to, go back to ready with a "work is not in the merge branch" note; the next dev run redoes them and test runs never verify them. More common with several tasks per run.
- **Where:** packages/master/src/tasks/release.ts:105-152 reopenUnmergedReview (called from RunService.endRecord, runs/service.ts:3418, for every failed/lost dev/merge run) reopens every review task of the run without checking task.merged[repo].run_id; salvage.ts:330 skips them (mergedIds), so nothing restores review
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/runs-failed-run-reopens-merged-review-tasks.test.ts` — fails with: expected 'ready' to be 'review' (failed and lost cases)
- **Expected:** SPEC §6.5 "After per-task merges (VM-1605)": a failed run loses at most its current task; its tasks merged on review are test work at once.
- **Fix hint:** In reopenUnmergedReview skip a task with a merged record from this run for every repo the run pushed (or reopen only when the run has commits after the merged sha).

### VM-1772 (note) — Review before the run's first push moves the task to review unmerged; the advised 'vibem run push, then review again' is refused with 409

- **Area / severity:** Runs / task review (per-task merge), P2
- **Symptom and evidence:** Seen live: inbox 01M9PBH99P4KXJS54PPXHBC10M (two runs: 'the run pushed no branch … yet' after a git push, task moved to review anyway) and run 01M9PSN3's summary. The task sits in review with no merged record; test runs skip it until the run ends (VM-529), and the agent's retry fails with a confusing 409.
- **Where:** packages/master/src/api/tasks.ts:286-330 reviewTask: MergeService.integrate (runs/merge.ts ~975) answers error "VibeMachine has seen no push … then review again", the route throws only on conflict and moves the task to review; the retry skips integrate (task no longer in_progress) and the plain review answers 409. CLI review-sync.ts:207-225 prints the error and exits 0
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/runs-review-before-push-cannot-retry.test.ts` — fails with: expected { status: 409, merged: null } to match { status: 200, merged: { workspace: { sha } } }
- **Expected:** SPEC §6.5: the error names vibem run push so the run can recover; the message promises "then review again".
- **Fix hint:** Treat "no push seen" like a conflict: 409 not_pushed and keep the task in_progress; or let integrate on a review task of the same active run merge and record it.

### VM-1790 — Chat follow-up merged:<KEY> ignores the per-task merge on review: it fires only at run end or when the task is verified

- **Area / severity:** Chat follow-ups, P2
- **Symptom and evidence:** Under work cycle v2 the work reaches merge_to at vibem task review; a controller waiting on merged:KEY (to deploy or start dependent work) is woken only hours later at run end or on verify.
- **Where:** packages/master/src/runs/chat-follow-ups.ts:140-151 (task_merged), :200-215 mergedSince (only run.merged events), :64-77 FOLLOW_UP_TRIGGER_TYPES (no task.merged); the per-task merge (runs/merge.ts:1112-1130) writes task.merged and publishes task.merged, never run.merged
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/inbox-followup-merged-on-review.test.ts` — fails with: expected 'pending' to be 'answered'
- **Expected:** SPEC §10 Follow-ups: merged:<KEY> fires on a merge of the task after it was registered (VM-1603 made the review merge the task's merge; SPEC text still says run.merged).
- **Fix hint:** Fire on task.merged entries/events at or after createdAt and add task.merged to FOLLOW_UP_TRIGGER_TYPES; update SPEC §10.

### VM-1792 — Run follow-ups are never cancelled: the controller is told 'Do it now' for a follow-up task the owner cancelled

- **Area / severity:** Run follow-ups (vibem followup), P2
- **Symptom and evidence:** The owner drops follow-up work by cancelling its task and the project controller is later told to do it anyway (a controller turn, possibly redone rejected work).
- **Where:** packages/master/src/tasks/followups.ts:203-268 (holds never looks at the follow-up's own task; fire() sends the controller message whenever it settles; followups.settle(…, 'cancelled') is called nowhere)
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/inbox-followup-never-cancelled.test.ts (test 1)` — fails with: expected [ Array(1) ] to deeply equal [] — received "[VibeMachine] Follow-up P-2 fired: P-1 is merged (done). Do it now: …"
- **Expected:** SPEC §4.3 Follow-ups and API.md list the status cancelled; a cancelled task is not acted on.
- **Fix hint:** Settle the follow-up cancelled when its task is cancelled (cancel path hook, or a status check in check()); never sendController for a task no longer in backlog.

### VM-1794 — vibem run wait, POST /wait and run log -f treat a work run kept on a usage limit (idle) as ended

- **Area / severity:** CLI / wait contract, P2
- **Symptom and evidence:** Since VM-1677 every work run that hits a usage limit goes idle and resumes later; a controller or script waiting on it gets exit 0 "ended" although the run holds its tasks and merged nothing; --until running exits 1 for a session that will resume.
- **Where:** packages/shared/src/wait.ts:12 RUN_ENDED_STATUSES includes 'idle' (checkWait case run ~:111); packages/cli/src/commands/runs.ts:1262 follow loop has its own list with idle; the master's ENDED_RUN_STATUSES (runs/service.ts:144) correctly leaves idle out
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/cli-run-wait-limit-kept-idle.test.ts` — fails with: expected 'reached' to be 'pending'; --until running: expected 'never' to be 'pending'
- **Expected:** SPEC "Kept sessions on a limit (VM-1677)": the run stays idle with its tasks and resumes after the reset; it ends limited after 36 h or on stop/loss.
- **Fix hint:** Count idle as ended only for interactive sessions (controller/chat; isLimitKept rule) in one shared helper used by checkWait and run log -f.

### VM-1795 — Claude's 'You've hit your 5-hour limit' text is not recognised: the account is limited +1 h instead of until its reset, and runs keep landing on it

- **Area / severity:** Accounts / usage limits, P2
- **Symptom and evidence:** Live: 14 dev runs ended limited with exactly this text in 7 days, in clusters on the same reset (2026-12-09 17:20-17:31Z, 2026-12-10 16:19-16:29Z; e.g. runs 01M9G711XXE44WZ491Y84JDC7G, 01M9G712V4W0QN0MC3K7JXMG04, 01M9GBHJ6HS564QAEXSJQ98EZS). With no resetAt, AccountService.observe falls back to DEFAULT_LIMIT_BACKOFF_MS; after the hour the account looks usable and the next runs hit the limit again.
- **Where:** packages/agent-adapters/src/limits.ts:15 limitFromText (regex allows session|weekly|opus|sonnet|usage but not 5-hour); used by agent-adapters/src/claude.ts:262-267
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/sched-account-limits.test.ts (describe "Claude 5-hour limit wording")` — fails with: expected null to deeply equal { reason: usage, … }; Expected "2026-12-10T19:00:00.000Z" Received "2026-12-10T17:00:00.000Z"
- **Expected:** SPEC §6.4: reset times are read from the provider limit message (resetFromText already parses "resets 7pm (UTC)").
- **Fix hint:** Accept "hit your [\w-]+ limit" (e.g. 5-hour) and add the wording to the Claude fixtures.

### VM-1796 — A successful result of another run on the same account clears a limit that was just learnt, so the next run is placed on the limited account

- **Area / severity:** Accounts / limited handling, P2
- **Symptom and evidence:** With parallel dev runs, test sessions or a controller on the same account, a turn that finished just before the limit wipes it; the scheduler starts more runs that end limited within minutes on the same reset (shape of the live clusters above). The VM-738 guard needs provider_limits, which a rejected rate_limit_event without unifiedWindows never fills.
- **Where:** packages/master/src/accounts/service.ts:1166-1173 AccountService.observe, result branch → clearLimit (any run's ok result, also one whose turn ended before the limit)
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/sched-account-limits.test.ts (describe "limit learnt by one run is undone by a sibling run")` — fails with: select() should return nothing: expected { …(19) } to be undefined
- **Expected:** SPEC §9: a run that hits a limit marks the account limited_until; the next run picks the next account. VM-452 "a successful result proves the limit is gone" should count only a turn that started after the limit.
- **Fix hint:** Store limited_at and clear on result only when the result's run/turn started after it (or only from the run that hit it, unless newer free windows are reported).

### VM-1798 — A pipeline step running on a node is stopped as an orphan (run_unknown) after 10 minutes and fails with exit 143

- **Area / severity:** Pipelines / nodes (orphan auto-stop), P2
- **Symptom and evidence:** Every node/docker/portainer/kubernetes pipeline step runs as a node script; one longer than the 10-minute orphan grace gets docker stop on its live container (default step timeout 15 min): long deploys, builds and rollout waits die mid-way.
- **Where:** packages/master/src/nodes/orphans.ts:95-99 OrphanTracker.reason; cause on the node: packages/node/src/runs.ts:1792 runScript sets runId: spec.id, docker/runtime.ts:179 + runLabel() :828 label the script container vibem.run=<script id> (no run row)
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/pipe2-script-container-orphan-stopped.test.ts` — fails with: "orphan": "run_unknown", "stopped": ["step"] (expected null, [])
- **Expected:** SPEC §17.28 / task 234: an orphan is a container whose run ended or is unknown; VM-1568 acceptance: live helper containers are no longer stopped as run_unknown (scripts were left out).
- **Fix hint:** Skip kind=job containers whose vibem.job is an active script in reason(), or stop putting the script id in vibem.run.

### VM-1799 — A merge trigger without branch ignores the repo's merge_to: it never fires on pushes to develop and fires on pushes to main

- **Area / severity:** Pipelines / triggers, P2
- **Symptom and evidence:** Any repo whose merge_to is not main (this project's workspace merges into develop): merge-triggered pipelines never start on the merge branch and start wrongly on main.
- **Where:** packages/master/src/pipelines/service.ts:828 triggerMatches compares data.merge_to, which no repo.pushed publisher sets (git/ref-events.ts:97, webhooks/git.ts:656, integrations/git-poll.ts:690), so only the hard-coded 'main' fallback matches
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/pipe2-merge-trigger-ignores-merge-to.test.ts` — fails with: expected { develop: 0, main: 1 } to deeply equal { develop: 1, main: 0 }
- **Expected:** SPEC §17.45.3: merge {repo?, branch?} fires on repo.pushed on merge_to; branch overrides merge_to.
- **Fix hint:** Look up the repo's merge_to by data.repo_id/repo (or add merge_to to the event data) and drop the unconditional 'main' fallback.

### VM-1800 — Cancelling a run of a global pipeline is not owner-only: the global controller cancels owner release/promotion runs it may not start

- **Area / severity:** Pipelines / rights, P2
- **Symptom and evidence:** The global controller (pipelines.run granted by default) can cancel a running global pipeline such as a release or nightly promotion. A missing permission check (P2: the caller is already the privileged global controller and gains no data).
- **Where:** packages/master/src/pipelines/executor.ts:666-677 PipelineRunService.cancel (checks only runs_may_run for runs; never mayRun, which manual and rerun use; kind other is not refused either)
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/pipe2-global-run-cancel-not-owner-only.test.ts` — fails with: manual() → 403 as expected, cancel() → "cancelled" (expected 403)
- **Expected:** SPEC §17.45.6 "Global pipelines are owner-only"; API.md: cancel/rerun follow the same rules as start.
- **Fix hint:** In cancel reuse mayRun's checks: refuse kind other and non-owners on project_id null.

### VM-1801 — A node cordoned for an automatic update stays cordoned for ever when the master restarts during the update

- **Area / severity:** Nodes / auto-update, P2
- **Symptom and evidence:** A master restart within a node's 10-minute update window leaves the node taking no runs until the owner uncordons it by hand, while the node page says it will be uncordoned; a node that never comes back raises no failure item either.
- **Where:** packages/master/src/nodes/auto-updater.ts:177 cordons with cordon_reason auto_update; the update in flight lives only in memory (pending map :79); after a restart settle() loops over nothing, maybeUpdate() skips non-ready nodes (:156) and nothing clears an auto_update cordon
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/node2-auto-update-cordon-lost-on-master-restart.test.ts` — fails with: "status": "cordoned" (expected "ready") after the node is back on the target build
- **Expected:** auto-updater header (VM-440): back on the target → uncordoned; not back within 10 min → uncordoned, recorded failed.
- **Fix hint:** Rebuild pending at start from nodes with cordon_reason auto_update, or treat such a node with no pending entry as finished (live build = target) or failed in settle/tick.

### VM-1803 — A soft stop (budget, guard, controller, pipeline) is lost when the run hits a usage limit inside its 2-minute window: the run is kept idle and resumed later

- **Area / severity:** Runs / soft stop × kept limited sessions, P2
- **Symptom and evidence:** A non-owner stop of a work run whose account reaches its limit within the window is dropped: the tasks stay held up to the reset and the session then resumes and spends usage again — a budget stop is defeated.
- **Where:** packages/master/src/runs/service.ts:1428 finishSoftStops lists only running runs; runs/dispatch.ts:741 onExit keeps the run idle on session_kept without looking at stamps.soft_stop; runs/limit-resume.ts LimitedSessions.tick resumes any isLimitKept run; node keepOnLimit (packages/node/src/runs.ts:4699) checks only its own stopReason
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/runs2-soft-stop-limit-kept.test.ts` — fails with: expected 'idle' to be 'stopped'
- **Expected:** SPEC §17.19 soft stops: 2 minutes later the master stops it through its node like any stop; VM-1677: stopping a kept session ends it like any idle run.
- **Fix hint:** In onExit end a run with stamps.soft_stop (or a pending stop) instead of keeping it; or let finishSoftStops also end idle kept runs past their window and LimitedSessions skip them.

### VM-1806 — A setup-failure hold and a stall pause are raised for the same runs, and the owner's Resume on the hold does not resume

- **Area / severity:** Runs / owner gates (setup hold, stall pause), P2
- **Symptom and evidence:** Live: both items for the same clone-stall runs, e.g. 2026-12-13 00:31:56Z "runs fail before the agent starts" (inbox 01M9PD0FKJ8MFJH7SFHHGY3NZG) and 00:32:36Z "3 runs without progress" (01M9PD1Q2DPQ5HS1DR6QHGHAH9), again 01:10/01:16Z (01M9PF781DZJ8D1HRYSBYRYFFH, 01M9PFJKYS9AG9XV3N8TR4PVW9). The owner gets two cards; Resume on the hold leaves the 60-min stall cooldown in force.
- **Where:** packages/master/src/app.ts:2718 afterEnd (if !setupHold.check(run).held → stallMonitor.check); runs/setup-hold.ts:108 returns held:false while a hold is already active; runs/stall.ts:102 counts since the last stall only, not the last setup hold
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/inbox2-setup-hold-plus-stall-item.test.ts` — fails with: expected [ …(2) ] to deeply equal [ Array(1) ] + "Loop: 3 runs without progress"; after Resume: expected 1797177091056 to be null (cooldown still set)
- **Expected:** app.ts comment "One inbox item per cause"; setup-hold.test.ts "while held: no second item"; SPEC §6.4 the hold ends when the owner answers.
- **Fix hint:** Skip the stall check for setup failures (isSetupFailure) or while a hold is active, and count stalls only after the last project.setup_held.

### VM-1791 — A ci:<file> follow-up never fires for a run first recorded without its workflow file: the run is never re-recorded

- **Area / severity:** Chat follow-ups / CI, P3
- **Symptom and evidence:** Live: follow-up 01M9QKD3S9SD10DZYYE1ZS3VYJ (ci:nightly.yml@develop#vibe-machine, set 11:42:56Z) did not fire for Nightly 49105275599 (success 11:52:02Z). Event git.workflow_run #59808 (01M9QM1RTNE5GMTHDZQBDW9PNP, 11:54:13Z) has workflow "Nightly" and no workflow_file: the master ran a build before VM-1710 then. After the upgrade the follow-up still never matches and waits until it expires (7 days). Same for any recorded run whose path was missing.
- **Where:** packages/master/src/git/ci-workflow-runs.ts:103-112 CiWorkflowRuns.record (skips a host_run_id already recorded, so a later poll that has the file never adds it); matchesWorkflow needs workflow_file to match nightly.yml
- **Repro:** fixed by VM-1791; the test moved to `packages/master/test/ci-follow-ups.test.ts` ("first recorded without its workflow file")
- **Expected:** VM-1710 acceptance: ci: follow-ups match the workflow file name.
- **Fix hint:** In record(), update the stored event when the new report adds workflow_file (or dedup on host_run_id but merge fields); or let matchesWorkflow fall back to the host when workflow_file is absent.

### VM-1793 — Run follow-ups wait for ever when their trigger task is cancelled or deleted

- **Area / severity:** Run follow-ups (vibem followup), P3
- **Symptom and evidence:** Backlog follow-up tasks pile up and are re-checked on every project event and the 5-minute sweep for good. A gone inbox item does the opposite (fires "is gone" and a dev follow-up goes ready).
- **Where:** packages/master/src/tasks/followups.ts:214-215 holds (null for any trigger task not done or missing; a cancelled trigger is refused only at create time)
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/inbox-followup-never-cancelled.test.ts (test 2)` — fails with: expected 'waiting' not to be 'waiting'
- **Expected:** As chat follow-ups (SPEC §10): a condition that can no longer hold ends the follow-up; creation already refuses a cancelled task.
- **Fix hint:** Settle cancelled (with a note on its task) when the trigger task is cancelled/gone; for a gone or closed-unanswered inbox item cancel instead of firing.

### VM-1797 — Read proxy counts a cut and retried upload-pack attempt's bytes as sent: traces and limiter stats overstate 'down'

- **Area / severity:** Git read proxy / traces, P3
- **Symptom and evidence:** The run system-log trace "upload-pack ended: ok … N MiB down" (VM-1570) and limiter bytes_down overcount by every cut try (up to 3 tries: a 50 MiB clone shows ~140 MiB) — the numbers used to classify clone stalls (VM-1717 had to reason around it).
- **Where:** packages/master/src/git/read-proxy.ts:943 forwardUploadPack (ures.on data → slot.bytes("down") for every upstream try, including discarded ones)
- **Repro:** fixed by VM-1797; the test moved to `packages/master/src/git/read-proxy-upload-pack.test.ts` ("counts the bytes down the client got once")
- **Expected:** proxy-limiter.ts:45 GitProxySlot.bytes: "Bytes sent to the client (down)".
- **Fix hint:** Count down where bytes are written to the client (spooled res.end and streamed chunks); keep upstream reads in the view only.

### VM-1802 — Rerun starts runs of a disabled pipeline

- **Area / severity:** Pipelines, P3
- **Symptom and evidence:** After the owner disables a deploy pipeline (or a controller adds a draft disabled), a controller or a run with runs_may_run can still start it by rerunning an old run.
- **Where:** packages/master/src/pipelines/executor.ts:603 rerun (no pipeline.enabled check, unlike manual at :378)
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/pipe2-rerun-of-disabled-pipeline.test.ts` — fails with: "runs": 2, "status": undefined (expected 1 run and 409)
- **Expected:** SPEC §17.45.7 enabled: false = no trigger fires, no manual run; API.md 409 for a disabled pipeline.
- **Fix hint:** Throw 409 in rerun when !pipeline.enabled, like manual.

### VM-1804 — Resuming a kept session sends the config time limit, dropping the owner's live change and the limit fixed at start

- **Area / severity:** Runs / time limits × kept sessions, P3
- **Symptom and evidence:** An owner who extended a run's limit sees the resumed segment killed early; the run page and too_late_in_run disagree with what the node enforces; a config change since the start silently applies.
- **Where:** packages/master/src/runs/dispatch.ts:1487 payload() takes max_run_minutes from config; resume() (:454) reuses payload() unchanged; the master deadline uses control ?? stamps ?? config (tasks/deadline.ts:46)
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/runs2-limit-resume-time-limit.test.ts` — fails with: expected 120 to be 240 (runDeadline says 240)
- **Expected:** VM-171 (limit-drift.ts): the limit is fixed at start; only the owner's live time_limit moves it.
- **Fix hint:** In resume() set max_run_minutes (and warn_before_minutes) by the runDeadline rule.

### VM-1805 — A resumed kept run loses the progress it made before its usage limit and can count as a run without progress

- **Area / severity:** Runs / stall monitor × kept sessions, P3
- **Symptom and evidence:** Test runs (no commits) that were kept on a limit and resumed count as runs without progress; three in a row pause the project 60 min with a blocked item.
- **Where:** packages/master/src/runs/dispatch.ts:569 onStatus overwrites started_at on every move to running (also resumes); runs/stall.ts:62 recordProgress counts task/memory events since started_at only
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/runs2-limit-resume-progress.test.ts` — fails with: expected false to be true
- **Expected:** SPEC §6.4 / task 49: progress = the run changed tasks; VM-1677: the transcript continues, it is the same run.
- **Fix hint:** Keep the first started_at on resume (segment start stored separately) or let recordProgress use the first start.

### VM-1807 — The stale sweep resolves an approval whose gate has a hook one hour after its run ended, so the owner can no longer approve it

- **Area / severity:** Inbox / stale sweep and gates, P3
- **Symptom and evidence:** With inbox.stale auto and stale_resolve_minutes 60, a hooked gated action (publish, deploy) can be approved only within an hour of the run end; then the gate_action job can never be queued.
- **Where:** packages/master/src/inbox/stale.ts:56 staleReason ("the run that asked ended without the answer", approval is a stale-able type :20); InboxService.sweepStale (inbox/service.ts ~234) auto-resolves; contradicts gates/service.ts:62 GateHooks note "Approving still calls the <gate> hook"
- **Repro:** `docs/research/bug-hunt-2026-12-13/repro/inbox2-stale-resolves-hooked-approval.test.ts` — fails with: expected 'resolved' to be 'open'; expected 409 to be 200 (answer approve)
- **Expected:** Task 314 / GateHooks: approving after the run ended still calls the hook (SPEC §17, task 53).
- **Fix hint:** Do not apply the run-ended rule to approval items whose gate has a gate_hooks entry (or to gated approvals at all).

## Unconfirmed suspicions (not filed)

- **"clone failed: the clone step exited with 143" (8 runs, 2026-12-11..12).** The current `cloneExitReason`
  (`packages/node/src/clone-plan.ts:213`, VM-1568, 2026-12-11) gives 143/137 another message, so these runs most likely
  ran older node code; the likely killer was the orphan auto-stop that VM-1568 fixed. Not provable with a run token
  (other runs' logs are not readable). VM-1744 covers retrying such setup failures. A related live defect was proven
  for pipeline scripts → VM-1798.
- **"HTTP 502 … expected flush after ref listing" (run 01M9HDPPZT2T8Q12B4YFHMS26M, 2026-12-11).** Fits the old
  `forward()` 502 path that VM-1716 replaced; the code is gone.
- **The proxy records `run.pushed` on HTTP 200 even when the upstream refuses the ref (`ng`)** (`read-proxy.ts`
  `forward` → `recordProxyPush`). A later review would merge a sha the upstream lacks. Read in code, not tested.
- **A later review after an earlier review already merged HEAD** answers `nothing` and leaves the task unmerged
  (hidden from test runs until run end). This is a design question.
- **`limit: 500` event scans** (`ci-workflow-runs.ts` `record()`, `chat-follow-ups.ts`). No defect was proven; the
  12-08 hunt listed the same.
- **Pipeline agent steps start with actor `pipeline`, which is not in `automaticStart`**, so they start in a paused
  project. Whether that is an "automatic run" (VM-939) is a spec question.
- **Test-mode asymmetry.** `testRunScope` drops next-cycle review tasks, but the scheduler's `testableCount` does not,
  so a test session could start with nothing to do. Not built.
- **`reportsFreeWindows` treats status `limited` as free, while `providerNearLimit` treats it as limited.** An edge
  case.
- **A re-adopted run after a node and master restart** gets no git credentials for its post-run git (`gitEnv` lives in
  memory). Not tested.
- **The time limit restarts per segment** for kept sessions; **a Finish-and-stop across a limit** is soft-stopped at
  once on resume; **two concurrent soft stops** steer twice; **wind-down guard state** is lost on a master restart.
  Each is a design edge or untested.
- **Repeated run requests with the same title go stale as twins** within 60 minutes while the controller acts on them.
  Possibly by design.
- **"Keep holding" on a setup-hold card** makes a later "Resume" answer 409; dismissing works. A UX edge.
- **A project controller can delete and recreate a pipeline without approval.** Not a finding: controllers may create
  pipelines without approval anyway.
- **The CLI does not retry `429 rate_limited`** although the master sends `Retry-After`. Runs whose sub-agents share
  the token (300/min) see errors. Not a spec contradiction; a robustness idea.

## Coverage

| Area | Reviewed | Found sound | Not reached |
|---|---|---|---|
| Run lifecycle | reviewTask integrate path, `MergeService.integrate`, review-sync (CLI), proxy push recording, dispatch exit, `end`/`endRecord`/`resumeLimited`/`endLimitKept`, `tasks/release.ts`, salvage, clone watchdog | VM-1715 plain-push case, `merge_pending` 503 retry, OOM retry and gate hand-over order, node refuses to keep a session it was told to stop | node wrap-up + soft stop timing, re-adoption × time limit, drain `?finish=1` |
| Git | read proxy (serve, forward, upload-pack spool and retry), limiter, node clone step, per-task merge, merge-scan, builtin/GitHub mergeBranch | slot release idempotent, retry only before any byte reaches the client, spool deadline under the 120 s watchdog, a run token pushes only its own run | webhooks/git-poll (unchanged since 12-08), receive-pack, nodeMerge, ssh bridge |
| Scheduler, accounts, limits | `accounts/service.ts` usable/choose/withRoom/observe, limit-resume, scheduler passes, `runs/mode.ts`, `tasks.select`, drain/pause gates, Claude adapter limits | pause and drain respected by every starter | placement/resources in depth, budgets, Codex limit parsing; `workflow.mode` is not in this tree yet (VM-1723 in progress) |
| Inbox, follow-ups, chats | owner-only 403 → card path, chat follow-ups, run follow-ups, ci-workflow-runs, chat-requests apply, `inbox/service.ts`, stale, controller requests, chat-progress, owner actions, setup hold, stall | owner-action route matching and `..` normalisation, bulk never approves gates, owner checks never auto-resolve, retry keeps job id | confirmations internals, live-answers, morning digest |
| Pipelines, config, CLI, node | executor (concurrency, approvals, cancel, recover, rerun), triggers, git target incl. set_version, auto-updater, disk GC, orphans, config migration, update check, CLI wait/help samples, node adoption | config migration, set_version, update-check ordering | via_node internals, node reconnect/exit resend, http/ssh/kubernetes targets |

## Recommendation

Fix **VM-1788** first: it is a P1 that lets any dev run bypass the untrusted hold and the merge secret scan. Next, the
work-cycle-v2 P2s that lose or redo work: VM-1789 (failed run reopens merged tasks), VM-1772 (review before push),
VM-1790 (merged follow-up), VM-1803 (soft stop lost on a limit). Then the limit cluster (VM-1795, VM-1796, VM-1759),
which drives the `limited` run clusters, and VM-1798 (pipeline steps killed after 10 minutes). Then the rest by area.
