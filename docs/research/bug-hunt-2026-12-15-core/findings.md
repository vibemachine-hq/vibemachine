# Core bug hunt, 15 December 2026 (VM-1993)

Status: done. **48 confirmed findings** (6 P1, 24 P2, 18 P3) in the master, the node and the CLI, each
with a reproduction test that **fails while the bug is there**. They are filed as bug tasks in M30, label `bug-hunt`:
**VM-1995..VM-2042**. 23 more suspicions (5 with a failing test that may be by design, 18 from code reading only) are listed under "Unconfirmed suspicions", not filed. None of them files a finding of
the earlier rounds again (VM-1721, VM-1958). No product code was changed.

The P1s, in short: a pipeline `ci` trigger runs a fork pull request's commit with the pipeline's secrets (VM-2016); the events WebSocket keeps streaming after its token is revoked (VM-2011); config history revert skips the PATCH /config rules (VM-2025); a master restart drops every active run's git grants, and a re-adopted run loses its committed work (VM-2013); a stale `task_ids` entry counts as a claim, so two runs work one task and an old branch is merged (VM-2021); `vibem task review` of research and design work trips the path guard in a loop (VM-2002).

## Method

- **Tree.** The reviewers read develop `d803b0b7` (dev run `01M9VKHW5HP4WSXXCM5K9PGC2W`). Filing and the re-run
  used develop `1e933aa6` (dev run `01M9VTM40BPZM0E597Q3MT1EVK`). The eight commits in between change only the web UI,
  so the backend code is the same.
- **Reviewers.** Nine reviewer agents, one area each, worked from one brief (`reviewer-brief.md`). The areas were
  races between parallel dev and test runs; restarts in the middle of a step; migrations of old config and data;
  permission and rights checks; the git proxy and merges; the scheduler and cycle state machines; limits and account
  rotation; pipelines and follow-ups; and the CLI and node. They favoured code changed since 2026-12-13: work cycle
  v2, settings v2 migrations, permission presets, the claim guard (VM-1940), kept sessions (VM-1677), soft stops,
  guard holds, Codex limit windows (VM-1984) and the read proxy spool.
- **Proof.** A candidate became a finding only with a test that asserts the *correct* behaviour, so it fails while
  the bug exists. Control tests in the same files pass. The tests live in `repro/`, outside `packages/`, and run with
  their own config, which has no chunk projects, so each file runs once:
  `VIBEM_TEST_WORKERS=1 pnpm exec vitest run -c docs/research/bug-hunt-2026-12-15-core/vitest.config.ts [file]`.
  They use the product's in-process setups: `memoryDb()`, `buildApp()` with `app.inject`, the fake node transport and
  runtimes, the CLI test master, and real `git` in temp dirs. They need no Docker, no provider calls and no network
  services.
- **Re-run before filing.** Each of the 74 files ran alone, in the foreground, on `1e933aa6`. Every file fails, and
  every failure is an `AssertionError`, with no import errors and no timeouts. Across the 74 files, 123 tests fail and 7
  control tests pass; the sanity test passes too. The log of each finding's files is a `test_report` artifact of VM-1993; its id is in
  the tables below.
- **Verification pass.** Six agents then read every finding again, adversarially, before it was filed. They checked
  four things. Can production reach the state the test sets up? Do SPEC, API, DECISIONS or a done task's acceptance
  require the asserted behaviour? Is the location right? Does the priority fit? All 48 held up: 47 as stated and M4 in part. Eleven priorities changed: G5, R1 and S1 went from P1 to P2, and C2, N1, P4, T2, M3, M4, K4 and K5 went from P2 to P3. Most findings got corrected locations, wording or fix hints, for example where a fix hint would break something the code relies on. Each detail section and each task gives the verdict under "Verification".
- **Duplicates.** `vibem task similar` (open tasks, then `--all`) was run on every title. Each finding was also checked
  against the earlier hunts (BACKEND-BUG-HUNT-2026-12-08, VM-1721, VM-1958) and every December bug. Each detail
  section below gives the result. Two findings prove suspicions that VM-1721 listed as unconfirmed and did not file:
  the proxy recording a push the upstream refused (G2), and a review after an earlier review merged HEAD (G3).
- **Grouping.** Findings with the same root cause and the same fix share one task: G4, R2, T1, M1, M2, M4, L1, L2,
  K1, K2, K3, K7 and P3 combine two to five repro files each.
- **Data files.** `findings.json` holds every field of every finding, including the verification verdict. `filed.json`
  maps each finding id to its task key and evidence artifact.

## Findings

| Task | Prio | Area | Finding | Reproduction | Evidence |
|---|---|---|---|---|---|
| VM-2002 | P1 | CLI review sync × path guard (research/design work in dev runs) | vibem task review in a dev run of research or design work merges the moved merge_to into the run branch, so the path guard refuses the run and nothing is merged | `repro/cli-review-research-merge-trips-path-guard.test.ts` | `01M9VW70S1JN9N0NB6R90HCARF` |
| VM-2011 | P1 | Rights / events WebSocket | The events WebSocket keeps streaming after its token is revoked or its run ended | `repro/rights-revoked-token-keeps-event-stream.test.ts` | `01M9VW7T0FXH8RR2N86FCPJM65` |
| VM-2013 | P1 | Restart / git proxy grants and run git credentials | A master restart drops every active run's git grants: the proxy answers 401 to run and node tokens, and a run re-adopted after the restart gets no git credentials | `repro/restart-git-grants-lost.test.ts` | `01M9VW7W8ECD92YF2KP00JCTP4` |
| VM-2016 | P1 | Pipelines / ci trigger and CI trust | A pipeline ci trigger fires on a fork pull request's CI run and its node steps check out and run the fork's commit with the pipeline's env and secrets | `repro/pipe-ci-trigger-fork-run.test.ts` | `01M9VW7Y8ABSA0B4Q9H59GTJ6P` |
| VM-2021 | P1 | Task claims / parallel runs | A run's stale task_ids entry counts as a live claim: after a steer-off, reject or owner release it can still take, review (merging its old branch) or release a task another run holds | `repro/race-stale-claim.test.ts`<br>`repro/race-stale-claim-integrate.test.ts`<br>`repro/race-run-start-for-held-task.test.ts`<br>`repro/race-test-session-stale-own-task.test.ts` (every test except "the old session cannot reject the rework its checkout does not have", which belongs to R2)<br>`repro/race-stale-run-end-reopens-merged.test.ts` | `01M9VW85PSA2Q880GAE8DCYVDK` |
| VM-2025 | P1 | Config history revert (regression of VM-603) | Config history revert skips the PATCH /config rules: old danger switches return as presets without the password, explicit denies and the dangerous-grant confirmation are bypassed | `repro/migr-revert-old-danger-switch.test.ts`<br>`repro/migr-revert-skips-grant-checks.test.ts`<br>`repro/migr-revert-ignores-explicit-deny.test.ts`<br>`repro/migr-revert-event-no-paths.test.ts` | `01M9VW8JFA65AZ0GN3A4PJ7AEZ` |
| VM-1995 | P2 | Git / per-task merge on review | Per-task merge on review merges the run branch tip, not the reviewed commit, on SSH remotes, own-credential remotes and Gitea/Forgejo | `repro/git-generic-review-merges-tip.test.ts` | `01M9VW5QDZS1BRXHE1GDT12M5W` |
| VM-1997 | P2 | Git / review sync (CLI) and per-task merge | Reviewing a task whose commit an earlier review of the same run already merged leaves it without a merged record: hidden from test runs and reopened by a failed run | `repro/git-review-after-merged-head-unmerged.test.ts` | `01M9VW6M13TK46619D0DS5XMFJ` |
| VM-1998 | P2 | Git / pipelines merge trigger and own-merge detection | Per-task merges on review never fire a pipeline merge trigger (built-in repos) and are reported as outside pushes (webhook and polled repos) | `repro/git-merge-trigger-misses-review-merges.test.ts`<br>`repro/pipe-merge-trigger-per-task-merge.test.ts` | `01M9VW6MPM899ACJENP7GR5JDH` |
| VM-1999 | P2 | Git / proxy push force check | After a per-task merge, the git proxy refuses a run's fast-forward to merge_to as a force push, so its later pushes through the proxy fail | `repro/git-proxy-push-ff-after-review-merge.test.ts` | `01M9VW6N9WFDVTGJ88ADHC22EV` |
| VM-2000 | P2 | Git / held run-end merge | A held run-end merge (failed pre-merge gate or the owner's Decline) rejects the run's tasks already merged on review, so merged work is redone | `repro/git-held-merge-rejects-merged-review-tasks.test.ts` | `01M9VW6NZJGTWV7A41NSGZ8NP5` |
| VM-2005 | P2 | CLI / review sync on an empty remote | vibem task review in a dev run fails when the remote has no merge_to branch yet (a new project's first run): the task never reaches review | `repro/cli-review-empty-remote-fails.test.ts` | `01M9VW7355Q5NWYZSXYPX9ZC3T` |
| VM-2008 | P2 | Rights / controller session tokens | A controller session stopped while its node is unreachable keeps a valid controller token for good | `repro/rights-controller-token-survives-stop.test.ts` | `01M9VW74ZXDRCYJPPJAZHZJPBM` |
| VM-2009 | P2 | Rights / exclusive task claims | Block, wait-owner and done skip the claim checks: a dev run parks a task another run holds, and a test run's done or reject passes what verify refuses | `repro/rights-run-blocks-task-another-run-holds.test.ts`<br>`repro/rights-run-wait-owner-on-task-another-run-holds.test.ts`<br>`repro/race-test-done-bypasses-verify-guards.test.ts`<br>`repro/race-test-session-stale-own-task.test.ts` (test "the old session cannot reject the rework its checkout does not have") | `01M9VW75K9F90ND4NYC30G9E80` |
| VM-2010 | P2 | Rights / permission enforcement on bulk task operations | An owner's explicit deny of tasks.create or tasks.delete closes the single routes but not POST /tasks/bulk | `repro/rights-bulk-ops-ignore-route-capability-deny.test.ts` | `01M9VW7SD10HDH5787D3T0BCVW` |
| VM-2012 | P2 | Restart / run-end merge | A master restart before the run-end merge runs loses the merge for good, and test runs then treat the run's tasks as merged | `repro/restart-run-end-merge-lost.test.ts` | `01M9VW7VFNAY6209DF36XD4V91` |
| VM-2014 | P2 | Restart / stop while the node is disconnected | A stop that falls due while the node is only momentarily disconnected ends the run "stopped (node unreachable)" and drops what the node pushes on reconnect | `repro/restart-stop-while-node-away-loses-merge.test.ts` | `01M9VW7X0P4HCPGM3EAXXYD00V` |
| VM-2017 | P2 | Pipelines / approval cards | Resolving a pipeline approval card without an answer leaves the run waiting_approval for ever; with concurrency skip every later run is skipped | `repro/pipe-approval-card-dismissed.test.ts` | `01M9VW7YWJNBDACJYJAGTSFB3W` |
| VM-2018 | P2 | Follow-ups / controller delivery | A fired follow-up's message to the project controller is lost when delivery fails (session queued or starting, start refused): the follow-up shows fired/answered and nothing retries | `repro/pipe-followup-controller-starting-lost.test.ts`<br>`repro/pipe-chat-followup-controller-starting-lost.test.ts` | `01M9VW7ZWB1JZHY1Y4QFPRMB8X` |
| VM-2020 | P2 | Pipelines / task trigger | The pipeline task trigger's milestone filter is never checked: the pipeline starts for tasks of any milestone | `repro/pipe-task-trigger-milestone-ignored.test.ts` | `01M9VW84ZVKE55GK8JVZ2EDSA7` |
| VM-2023 | P2 | Task actions / steering holders | The owner's or a controller's cancel, block and reopen of a task a running run holds do not steer the run off it (only release and status edits do) | `repro/race-owner-action-no-steer.test.ts` | `01M9VW8H7M80WW5ZR160GEA434` |
| VM-2026 | P2 | Danger presets in project import, templates and the settings archive | Danger presets travel through project import, save-as-template and the settings archive (VM-1929 presets are a marker plus allow keys, which these copy paths keep) | `repro/migr-import-danger-preset.test.ts`<br>`repro/migr-template-preset.test.ts`<br>`repro/migr-settings-archive-preset-keys.test.ts` | `01M9VW8K3VTSJV76Y4Y5F0RBD3` |
| VM-2029 | P2 | Kept sessions / resume checks | A run kept on a usage limit is resumed without the start checks: a run pinned to an account without fallback moves to another account, and a kept run resumes during a daily budget hold | `repro/limits-kept-session-ignores-account-pin.test.ts`<br>`repro/limits-kept-session-resumes-in-budget-hold.test.ts` | `01M9VW8SJXTXK6PRSFCQ87E0KS` |
| VM-2030 | P2 | Kept sessions / 36 h end | The 36 h end of a kept session is not enforced: every master restart restarts the clock, and a session whose resume keeps failing is retried every 5 min for ever | `repro/limits-kept-session-36h-reset-by-restart.test.ts`<br>`repro/restart-limit-kept-expiry-restarts.test.ts`<br>`repro/limits-kept-session-failing-resume-never-ends.test.ts` | `01M9VW8T6Z5D7SWNC4N2TDXDY1` |
| VM-2031 | P2 | Accounts / Codex limit windows | A sibling run's re-sent pre-limit Codex windows clear the limit another run just hit, so new runs land on the limited account | `repro/limits-stale-codex-windows-clear-limit.test.ts` | `01M9VW8TXNEYTCB3Y2NZ1NF0Z1` |
| VM-2033 | P2 | Accounts / reset time parsing | A provider reset time that passed seconds ago is read as the same time tomorrow: the account is limited for 24 h | `repro/limits-reset-just-passed-rolls-to-tomorrow.test.ts` | `01M9VW8W6FWDSTW4JAHFARVN1C` |
| VM-2034 | P2 | Node / account locks | Node account locks are judged by pid only: in a restarted node container the agent gets the same pid, so a lock left by a crash never goes stale | `repro/limits-account-lock-stale-same-pid.test.ts` | `01M9VW8WVHCT0S3KSWT76E34WD` |
| VM-2035 | P2 | Scheduler / kept sessions and run slots | Runs kept on a usage limit hold no slot: another dev run starts beside them, pause-after-cycle fires at once, and their resume exceeds cluster.max_parallel_runs | `repro/sched-kept-run-not-counted.test.ts`<br>`repro/sched-drain-ignores-kept-run.test.ts`<br>`repro/limits-kept-session-resume-ignores-run-cap.test.ts` | `01M9VW8XFTN854T58YNKGX7Z6J` |
| VM-2036 | P2 | Scheduler / pipeline agent step runs | Pipeline agent step runs are counted as task-loop and test-pass runs: they stall the project, use up the direct-mode test phase, block auto-stream dev runs and take the test gate role | `repro/sched-pipeline-step-runs-in-loop.test.ts`<br>`repro/sched-pipeline-step-takes-gate-role.test.ts` | `01M9VW8YP0TX7JADT9P7DQBKCJ` |
| VM-2037 | P2 | Cycle gate and pause points | Review tasks no test run can take still count as test work: direct mode deadlocks past cycle.max_hours and pause-after-cycle never ends | `repro/sched-cycle-gate-untestable-review.test.ts`<br>`repro/sched-drain-untestable-review.test.ts` | `01M9VW8ZAMGQ56MQJ48HP3JHRJ` |
| VM-1996 | P3 | Git / proxy push recording | A proxy push the upstream refuses per ref (ng in report-status, HTTP 200) is audited ok and moves run.pushed to a sha the remote lacks | `repro/git-proxy-push-ng-recorded-ok.test.ts` | `01M9VW5ZE6AGWE6MT0HHS5K10M` |
| VM-2001 | P3 | Git / conflict branch cleanup | Conflict branch cleanup asks the master's default git provider, not the project's own integration: stale merge tasks stay ready | `repro/git-conflict-cleanup-wrong-provider.test.ts` | `01M9VW705SYXBKFXS5A4XRKV3G` |
| VM-2003 | P3 | Node / run output loop (clone step markers) | The node treats a clone marker anywhere in any output line as a clone step: transcript lines that quote it are dropped, and a final result quoting it hangs the run | `repro/node-clone-marker-swallows-transcript.test.ts` | `01M9VW71F51CQHQFBKXDHYDVNY` |
| VM-2004 | P3 | CLI / HTTP client retries | The CLI retries PATCH/PUT/DELETE writes without an idempotency key: a lost answer applies the write twice or reports a version conflict for its own write | `repro/cli-patch-retry-applies-twice.test.ts` | `01M9VW72GVB83B8RAG0G8JJ870` |
| VM-2006 | P3 | CLI / call-context header | Inside a run a write with a long non-ASCII argument fails with HTTP 431: the call-context header exceeds the server's header limit | `repro/cli-call-context-header-breaks-writes.test.ts` | `01M9VW73RDWFNKK6MC2WW5TRC1` |
| VM-2007 | P3 | CLI / approve-request --json | vibem approve-request --json prints a plain "approved by" line after the JSON on stdout once the owner approves | `repro/cli-approve-request-json-not-json.test.ts` | `01M9VW74BKKGZ95DQEW7TZQ2GC` |
| VM-2015 | P3 | Restart / salvage tokens | Salvage provider tokens are never revoked when the master restarted between issuing them and run.salvaged | `repro/restart-salvage-token-not-revoked.test.ts` | `01M9VW7XMB9AY31PPMZXEQARZ5` |
| VM-2019 | P3 | Runbooks and schedules / pause | A scheduled (or device-triggered) runbook starts its session in a paused project, while the project's start_run schedule is refused | `repro/pipe-scheduled-runbook-ignores-pause.test.ts` | `01M9VW80J8ECPNJQ4G8962CSJQ` |
| VM-2022 | P3 | Runs / OOM retry | The OOM retry takes the killed run's first task that is not done or cancelled, which can be a task it already reviewed and merged, not the task it was killed on | `repro/race-oom-retry-wrong-task.test.ts` | `01M9VW8GHD6FGZABDE25SJ176E` |
| VM-2024 | P3 | Scheduler / device-task starts | The scheduler's device/GPU task question skips the parallel overlap guard in projects without lanes | `repro/race-device-task-skips-overlap.test.ts` | `01M9VW8HVJTK4T1S2EFP88Z0HG` |
| VM-2027 | P3 | Config migration (VM-1840 side modes) | The side-mode migration writes the built-in model rules into a project layer, so the owner's global model_policy.rules stop applying to that project | `repro/migr-side-mode-rules-override-global.test.ts` | `01M9VW8M6E5XC2XC2YKQEHVSD5` |
| VM-2028 | P3 | Project and settings import of older archives | Imports do not migrate older archives: a pre-VM-1735 settings archive's run instructions are dropped silently, and older project keys lose to newer ones the dry run lists | `repro/migr-import-old-rule-extras.test.ts` (the settings-import test; the project-import test shows the smaller gap under Verification)<br>`repro/migr-import-into-old-keys-lose.test.ts` | `01M9VW8QXJZN9XAWHDZG2W8P24` |
| VM-2032 | P3 | Accounts / credit exhaustion | An account that runs out of credits turns exhausted without an inbox item for the owner | `repro/limits-credits-exhausted-no-inbox-item.test.ts` (test "an account that ran out of credits raises an inbox item for the owner"; the other test is unconfirmed) | `01M9VW8VHWPHY1BZF3QQ6VGJNZ` |
| VM-2038 | P3 | Scheduler / direct mode | The direct-mode fallback test start ("verify instead") skips the direct-mode rules: a profiled dev run starts beside it and it ignores merges in flight | `repro/sched-direct-profile-beside-test.test.ts` | `01M9VW8ZZ1RFKS288VBF6X7YNN` |
| VM-2039 | P3 | Schedules / cron across DST | Cron schedules break across DST: the repeated hour fires twice and a day-restricted midnight fire after a spring-forward day is lost | `repro/sched-cron-dst.test.ts` | `01M9VW90P775T3805Y0P84HZZE` |
| VM-2040 | P3 | Kept sessions / cycles | A resumed kept session gets a new started_at and a second run.started: the direct dev phase clock restarts and a resumed test session ends its own pass | `repro/sched-resume-moves-phase-start.test.ts` | `01M9VWBFQ2NETHGNSVPMBWPPYP` |
| VM-2041 | P3 | Scheduler / design variant placement-wait items | Design variant placement-wait items: the start-up sweep resolves items of variants that still wait, and their fixes act on the retired design mode | `repro/sched-wait-sweep-side-items.test.ts`<br>`repro/sched-variant-wait-fixes-wrong-mode.test.ts` | `01M9VWBGR8GAJDXQR6GGTN29S8` |
| VM-2042 | P3 | Lanes / merge conflict pause | A lane paused on its own merge conflict resumes when a different conflict's merge lands | `repro/sched-lane-pause-repointed-resumes-early.test.ts` | `01M9VWBHZDMDWR6ZE6X68PYYVY` |

## Details

### VM-2002 · P1 · vibem task review in a dev run of research or design work merges the moved merge_to into the run branch, so the path guard refuses the run and nothing is merged

- **Finding / area / severity:** C1 · CLI review sync × path guard (research/design work in dev runs) · P1
- **Symptom:** Every research or design task runs in a dev run since VM-1839. When its review comes after any other task merged (frequent with parallel dev runs and per-task merges), the run fails "dev run of research work refused … not merged" (dispatch.ts:770-773); reopenUnmergedReview sends the task back to ready and the next run trips the same guard, a loop only the owner can break. The same changed_paths raise false run.lane_warning events for every lane dev run whose review merged merge_to.
- **Repro:** `repro/cli-review-research-merge-trips-path-guard.test.ts`. Fails with: expected [ "workspace:packages/app/src/index.ts" ] to deeply equal [] (the guard sees another task's file); control (merge_to did not move) passes
- **Where:** packages/cli/src/commands/tasks.ts:535-541 reviewWithMerge checks only run.mode === "dev"; packages/cli/src/review-sync.ts:114-140 syncRepo merges origin/<merge_to>; packages/node/src/workspace.ts:1380-1382 changedPaths diffs against the session base (runs.ts:4472 postRun); packages/master/src/runs/dispatch.ts:797-813 pathGuard refuses
- **Expected:** DECISIONS 2026-12-13 (VM-1839): the path guard judges the whole run branch at its end; the review of that kind does not merge per task (skipped), the run end merges after the guard; SPEC "Path guard and merge".
- **Fix hint:** Prefer a node-side fix: diff from the merge base with the current merge_to instead of the session base (an agent's own git merge origin/<merge_to> trips the guard too, so a CLI-only skip is not enough); also skip review-sync for research/design work in the CLI (expose the work kind on getRun).
- **Evidence:** test log artifact `01M9VW70S1JN9N0NB6R90HCARF`
- **Verification:** Confirmed, P1 kept: the failed run reopens the task and the next run fails the same way. It contradicts DECISIONS VM-1839 (DECISIONS.md:5217-5224); the research harness tells the run to call plain vibem task review (side-modes.ts:156). No live case yet only because no research or design task has run since VM-1839.
- **Duplicate check:** vibem task similar: none open; VM-223/VM-521/VM-1839 are done features.

### VM-2011 · P1 · The events WebSocket keeps streaming after its token is revoked or its run ended

- **Finding / area / severity:** R4 · Rights / events WebSocket · P1
- **Symptom:** A leaked owner API token revoked by the owner keeps the live event stream of every project (tasks, inbox items with context and answers, run events) until the holder disconnects; run and project tokens keep their project's stream after the run ended; browser sessions signed out elsewhere very likely too (same path, not tested).
- **Repro:** `repro/rights-revoked-token-keeps-event-stream.test.ts`. Fails with: expected [ 'task.created' ] to not include 'task.created' (owner token revoked; REST with it already answers 401); same after the run whose token opened the socket ended
- **Where:** packages/master/src/events/ws.ts:134 resolves the token once at the upgrade (preValidation → subscriptionFor); :159 bus.subscribe sends every later event without re-checking; nothing closes sockets on token.revoked, auth.session_revoked/sessions_revoked or a run end
- **Expected:** API.md DELETE /tokens/:id (revoke); tokens.ts resolve: undefined once revoked or its run is gone; SPEC §11 "Password change and sessions": other sessions are signed out.
- **Fix hint:** Keep sockets by token, session and run id and close them (e.g. 4401) on token deletion, session revocation and run end; or re-resolve the credential on the 30 s ping and terminate when gone.
- **Evidence:** test log artifact `01M9VW7T0FXH8RR2N86FCPJM65`
- **Verification:** Confirmed, P1 kept: a revoked owner token, or a browser session signed out elsewhere, keeps reading every project's events while REST already answers 401. Expired tokens keep streaming the same way. Correction: the run-token sub-case matters little in practice (the run's container usually exits at run end and closes its sockets); it matters when the master ends a run that is still alive (the R1 situation).
- **Duplicate check:** none open or done; VM-1284 (done) is the per-run read filter of /events.

### VM-2013 · P1 · A master restart drops every active run's git grants: the proxy answers 401 to run and node tokens, and a run re-adopted after the restart gets no git credentials

- **Finding / area / severity:** S2 · Restart / git proxy grants and run git credentials · P1
- **Symptom:** Every run active during a master restart: agent pushes and vibem task review fail with 401 for the rest of the run (tasks cannot reach review or the per-task merge); for SSH and GitHub App repos the node's post-run push through the node proxy token fails and the node deletes the session dir (work lost, tasks redone); a re-adopted run (node update after a master update) has no push credentials at all.
- **Repro:** `repro/restart-git-grants-lost.test.ts`. Fails with: re-adopted run env: expected VIBEM_GIT_USER/ORIGIN/PUSH_TOKEN, got only VIBEM_NODE/PROJECT/RUN_ID; node token of an SSH repo: expected 401 not to be 401; run's own push (vibem task review): expected 401 not to be 401
- **Where:** packages/master/src/git/read-proxy.ts:132 grants = new Map (issue :141, issueNode :164, access :190, 401 at :323); app.ts:1375 new GitReadProxy per process; packages/master/src/runs/dispatch.ts:249 gitEnv = new Map filled only by issueGitCredentials (:1018-1038); sessionEnv adopt branch (:966-978) spreads the empty gitEnv; node runs.ts adoption (~3194-3215), postRun (4444-4508), sshProxy (598-620)
- **Expected:** SPEC §4.2: the node token outlives the run's own tokens for post-run git and salvage (6 h); DECISIONS VM-804: the proxy token lives as long as the run; SPEC §6.1 step 4: a re-adopted run gets the run's env and finishes as usual (post-run git).
- **Fix hint:** Store proxy grants (hashed) in the DB with run, project, push branch and expiry; when sessionEnv({adopt}) finds no gitEnv, rebuild it (issueRepoTokens with the run's deterministic names plus readProxyEnv, as RunSalvage.adopt does) or re-issue on node reconnect.
- **Evidence:** test log artifact `01M9VW7W8ECD92YF2KP00JCTP4`; live: 7 live re-adoptions on 2026-12-14 (e.g. runs 01M9T24CH2RG35RW7QG1NYY8FM, 01M9SBZP94EWVQ8K2PFEF7JE91) kept their git env only because the master had not restarted; their env used VIBEM_GIT_NODE_PROXY_REPOS
- **Verification:** Confirmed, P1 kept: every master restart with active runs. With the default follow_master, nodes update right after the master and re-adopt Docker runs (OPERATIONS.md:46-50), which takes the no-credentials path; a failed post-run push only becomes git_errors (node runs.ts:4495-4499) and the session dir is released anyway (:4149-4152), so the committed work is deleted. Breaks SPEC.md:5679 and :671-672. Corrections: on re-adoption SSH and GitHub App repos do get a fresh node token (sshSource runs for adopt, app.ts:2408/2483, session.ts:97-103), so the re-adopted no-credentials case hits plain provider-token repos; the SSH/App loss is the restart without a node restart. Noted but never filed in docs/research/vm-1066/single-master-inventory.md (proxy grants row). VM-1515 (master failover, backlog) depends on a fix. OPERATIONS.md:35 ('active runs end lost … salvaged') describes behaviour that no longer happens.
- **Duplicate check:** none open; VM-1515 (backlog, HA failover design) and the VM-1066 inventory note the memory-only state without a bug task.

### VM-2016 · P1 · A pipeline ci trigger fires on a fork pull request's CI run and its node steps check out and run the fork's commit with the pipeline's env and secrets

- **Finding / area / severity:** P1 · Pipelines / ci trigger and CI trust · P1
- **Symptom:** Anyone who can open a pull request from a fork with a branch named like the trigger branch and a workflow of the trigger's name starts e.g. "deploy when CI on main is green": the node step runs the fork's code with the pipeline's secrets and targets. ci: chat follow-ups fire on such runs too (code read).
- **Repro:** `repro/pipe-ci-trigger-fork-run.test.ts`. Fails with: expected { started: 1, checkouts: [ { commits: { app: "aaaa…" } } ] } to deeply equal { started: +0, checkouts: [] }
- **Where:** packages/master/src/pipelines/service.ts:864 triggerMatches (ci: workflow name, branch name, conclusion only); git/ci-workflow-runs.ts:76 workflowRunOf and :146 fromWebhook keep no event/head repo/fork flag (github.ts:758 poll the same); webhooks/git.ts:528 records workflow_run without trust; git/ci-trust.ts:33 ciRunTrust exists (used for CI failure intake) but not here; pipelines/targets/node.ts:72 stepCheckout checks out trigger.sha
- **Expected:** SPEC §6.5 "Trusted CI output" (VM-1538): fork pull request runs and pull_request*/workflow_run runs stay untrusted; SPEC §17.45.3: VIBEM_TRIGGER_REF/_SHA are the run's branch and commit of this repo.
- **Fix hint:** Minimal: drop fork runs (head_repository != repository, present in both the workflow_run webhook and the actions/runs list) before recording or before the ci trigger matches. The full ciRunTrust would also block triggers on unprotected branches and same-repo pull_request runs (TRUSTED_CI_EVENTS); decide whether that is wanted.
- **Evidence:** test log artifact `01M9VW7Y8ABSA0B4Q9H59GTJ6P`
- **Verification:** Confirmed, P1 kept. The branch only has to match when the trigger names one ("default to any"), so a trigger without branch fires on every green fork PR, and even a PR from a contributor's fork main fires "deploy when CI on main is green". The node fetches the fork sha by id when no branch has it (packages/node/src/workspace.ts:1177-1185). The shipped nightly-promote.yaml is not exposed: it re-checks CI on develop and never uses the trigger sha.
- **Duplicate check:** none open; VM-1538/VM-1845 (done) are the features.

### VM-2021 · P1 · A run's stale task_ids entry counts as a live claim: after a steer-off, reject or owner release it can still take, review (merging its old branch) or release a task another run holds

- **Finding / area / severity:** T1 · Task claims / parallel runs · P1
- **Symptom:** Steered-off runs (rejected, owner release) act on a task another run reworks: wrong merges of old branches, two runs on one task, a test session looping on rework not in its checkout, run-end cleanup of a stale lister reopening merged rework.
- **Repro:** `repro/race-stale-claim.test.ts`, `repro/race-stale-claim-integrate.test.ts`, `repro/race-run-start-for-held-task.test.ts`, `repro/race-test-session-stale-own-task.test.ts` (every test except "the old session cannot reject the rework its checkout does not have", which belongs to R2), `repro/race-stale-run-end-reopens-merged.test.ts`. Fails with: start/review/handoff of a task another run holds: 200 instead of 409 taken_by_run; integrate review by the steered-off run merges its old branch ({ merged_by: <old run>, task: review } instead of 409); run started for a held task gets it as own; stale test session is handed rework not in its checkout; failed old run reopens the merged rework
- **Where:** packages/master/src/tasks/service.ts:2163 checkClaim (run.task_ids.includes → return); :644 select own-task loop; :2129-2131 idempotent start; :2550-2551 doAct adds to task_ids, only the run's own release removes; api/tasks.ts:367 review route; tasks/test-scope.ts:237 claimedByOtherTests; tasks/release.ts:151 heldElsewhere (releaseRunTasks, reopenUnmergedReview, reconcileOrphanTasks); runs/salvage.ts:164,:330-339; runs/service.ts:731-732 start with body.task; runs/dispatch.ts:1752-1755 startNow; the entry goes stale because only the run's own release (service.ts:2213-2217, :2550) and the not-running branch of steerHolders (:2063-2068) remove it, while a reject (:2715-2733) and the steer of a running holder (:2065, a message only) leave it; release.ts:121 is the merged check; salvage.ts:164 writes 'continue from <old run>'s branch' onto the new holder's task
- **Expected:** VM-1772/VM-1893/VM-1895 exclusive claims; checkClaim comment: a steered-off run may not come back; API.md tasks/next (VM-655): a rejected task is ready dev work, not its own; SPEC §4.3 a holder is never orphaned; VM-1789.
- **Fix hint:** Add one 'current holder' check (a listing counts only while no other active run took the task since) and use it in select, idempotent start, checkClaim, claimedByOtherTests, heldElsewhere, reopenUnmergedReview, salvage, runs.start {task} (409 taken_by_run) and dispatch. Prefer it to pruning task_ids: usage/task-costs.ts:112, summaries and run history read that link. SPEC.md:4127 defines own = run.task_ids, so reword it (rule 8).
- **Evidence:** test log artifact `01M9VW85PSA2Q880GAE8DCYVDK`
- **Verification:** Confirmed, P1 kept: parallel dev runs, test rejections and owner or controller releases are normal use, and the result is two runs on one task and a merge of a stale branch. checkClaim returns at :2163 against its own comment (:2174-2175, 'may not come back to it') and DECISIONS.md:5299-5300. A verifier probe showed the simplest case: after the owner releases a task, the same running run's tasks/next takes it straight back (started: true). The runs.start {task} part (runs/service.ts:731-734) and the dispatch window (dispatch.ts:1750-1754, :116-125) would each be P2 alone.
- **Duplicate check:** none open; VM-1940/1772/1893/1895/655/1789 (done) are related.

### VM-2025 · P1 · Config history revert skips the PATCH /config rules: old danger switches return as presets without the password, explicit denies and the dangerous-grant confirmation are bypassed

- **Finding / area / severity:** M1 · Config history revert (regression of VM-603) · P1
- **Symptom:** (a) A revert to a pre-VM-1929 version turns allow_all/allow_approvals on at the next start without the password or danger audit; (b) the global controller bypasses an explicit deny via revert/undo; (c) dangerous grants and full_access return without confirmation or audit; (d) update check, tools preinstall, package sync, budget holds and limit drift miss reverted values.
- **Repro:** `repro/migr-revert-old-danger-switch.test.ts`, `repro/migr-revert-skips-grant-checks.test.ts`, `repro/migr-revert-ignores-explicit-deny.test.ts`, `repro/migr-revert-event-no-paths.test.ts`. Fails with: revert to controllers.allow_approvals/allow_all answers 200 and the next sweep turns on the preset; nodes.host_exec grant restored without 409 dangerous_grant or permissions.changed; full_access on without project.full_access audit; global controller denied config.write_security reverts network to full (200, expected 403); config.changed data { reverted: true } without layer/paths
- **Where:** packages/master/src/history/service.ts:255 apply(): config case :334-353 writer from {owner, globalController} (:341), raw repos.config.put, event {reverted:true}; project case :290-318 raw projects.update; config/service.ts:480 checkConfigLayerWrite -> :439-475 checkDangerPatch checks only danger_mode* and permissions_presets since VM-1929 (719aab6f); the PATCH path (patchGlobal :620, patchProject :844) migrates via deprecatedKeys, confirms dangerous grants (:695-715) and audits (:675-681); api/config.ts:23-46 builds the writer from explicit permissions, api/history.ts:28-37 passes only grant and actor; config/migrate.ts:231-232 runs migrateDangerSwitches before migrateConfigLayer, so a restored controllers.allow_* becomes a 7-day preset at the next start
- **Expected:** DECISIONS 2026-12-03 (VM-603): a history revert of config follows PATCH /config and never turns a danger switch on; SPEC §17.18; SPEC §12 / VM-900 / VM-898; decision 67; API.md PATCH /config event {layer, paths}.
- **Fix hint:** Route revert/undo of config and project.config_overrides through one ConfigService replace-layer method doing what PATCH does (migrate, same writer, owner-only/danger/dangerous-grant checks with a confirm flag, audits, {layer, paths, reverted}); minimal: checkDangerPatch treats any old switch key turning truthy as a switch going on.
- **Evidence:** test log artifact `01M9VW8JFA65AZ0GN3A4PJ7AEZ`
- **Verification:** Confirmed, P1 kept: an agent token gets past an owner's explicit deny (the revert's writer is {owner, globalController}, so the explicit-deny filter at config/service.ts:382 never fires), and the danger-switch part reopens VM-603. Corrections: the danger-switch and dangerous-grant parts need an owner token (controllers.*, permissions*, full_access and permissions_presets are STRICT_OWNER_PATHS, service.ts:216-228) but no password. The fix must run the danger check after the migration (or migrating creates the preset silently), and the history route must build the explicit-permission writer like PATCH /config.
- **Duplicate check:** none open; regression of VM-603 (done, P0) through VM-1929.

### VM-1995 · P2 · Per-task merge on review merges the run branch tip, not the reviewed commit, on SSH remotes, own-credential remotes and Gitea/Forgejo

- **Finding / area / severity:** G1 · Git / per-task merge on review · P2
- **Symptom:** Commits pushed after the reviewed one (the next task's partial work, e.g. pushed while the merge waited behind 503 merge_pending) land on merge_to unreviewed and untested, while task.merged records the older sha.
- **Repro:** `repro/git-generic-review-merges-tip.test.ts`. Fails with: SSH remote: expected { status: 'fast_forward', … } to match { main_is_later: false } (main got the later commit); Gitea: expected [ 'head of vibem/run-…' ] to deeply equal []
- **Where:** packages/master/src/runs/merge.ts:1057 integrate() passes sha only when git.capabilities.mergeCommit or generic; app.ts:3140-3152 nodeMerge drops input.sha; git/ssh-merge.ts:25 SshMergeInput and shared node-protocol.ts:1704 NodeGitMergeMessage have no sha; merge.ts:1102 records task.merged.sha = item.sha anyway
- **Expected:** SPEC §6.5 per-task merge: the master "merges that commit into merge_to" (its tip or an ancestor); DECISIONS VM-1405: hosts that merge only branch heads refuse when the head moved, never an untested commit.
- **Fix hint:** For hosts without mergeCommit, compare the branch head with item.sha and do not merge when they differ (as pipelines/targets/git.ts:295 does); pass sha through SshMerger.merge and the node git.merge and merge that commit after an ancestry check.
- **Evidence:** test log artifact `01M9VW5QDZS1BRXHE1GDT12M5W`
- **Verification:** Confirmed. Damage is P1-class (unreviewed commits on merge_to) but rare: the run-branch head must move between the review's push and the queued merge (a merge queue stuck past the review's 2 min wait times the CLI's 3 tries on 503, api/tasks.ts:37,388-390 and cli context.ts:82-83,304, or a background push). VM-1788's handoff noted that SSH and node-side merges ignore sha, but nobody filed it. Corrections: the task record is merge.ts:1099 (:1102 is the sha in the answer). A new git.merge sha field must be gated on the node protocol or a capability: zod strips unknown keys, so an old node would silently merge the tip. On Gitea a head check before the merge is racy unless the merge call pins the head (head_commit_id); otherwise answer skipped.
- **Duplicate check:** vibem task similar: none open; no match in December bugs (VM-1405/VM-1451 unrelated).

### VM-1997 · P2 · Reviewing a task whose commit an earlier review of the same run already merged leaves it without a merged record: hidden from test runs and reopened by a failed run

- **Finding / area / severity:** G3 · Git / review sync (CLI) and per-task merge · P2
- **Symptom:** Two tasks fixed by one commit (or a task needing no new commit): the second review records no merge although its work is on merge_to; test runs skip it until the run ends and a failed or lost run sends it back to ready, so merged work is redone.
- **Repro:** `repro/git-review-after-merged-head-unmerged.test.ts`. Fails with: expected b_merged_record "fb43…", b_skipped_by_test_runs null, b_after_failed_run "review"; received null, "its run … is still running; its work is merged when the run ends", "ready"
- **Where:** packages/cli/src/review-sync.ts:119 syncRepo (if (!ahead) return nothing) and :229 reviewInRun (review(null): no integrate); consumers tasks/test-scope.ts:171 unmergedReview, tasks/release.ts:121 reopenUnmergedReview
- **Expected:** SPEC §6.5: "a recorded or already contained sha answers up_to_date, so a repeated review is safe"; tasks merged on review are test work at once; a failed run loses at most its current task.
- **Fix hint:** When HEAD is already in origin/<merge_to> and is the pushed tip, still send integrate {repo, sha: HEAD} (the master answers up_to_date and records it); or record merged on a plain review when the pushed tip is contained in merge_to.
- **Evidence:** test log artifact `01M9VW6M13TK46619D0DS5XMFJ`
- **Verification:** Confirmed as a bug, not by design. Deciding line: SPEC §6.5 "A failed run still does not merge, but loses at most its current task" (SPEC.md:2816, also VM-1605's acceptance); SPEC.md:2792 "a recorded or already contained sha answers up_to_date, so a repeated review is safe", and the master does record an already contained sha (merge.ts:1099-1101). DECISIONS VM-1604 (DECISIONS.md:4800-4801, SPEC.md:2803-2804) only decides which repos the CLI names. VM-1721 had called this a design question. Correction: keep the "is the pushed tip" condition; a repo the run never pushed answers error (merge.ts:983-990).
- **Duplicate check:** none open; VM-1721 unconfirmed suspicion (not filed); VM-653 (cancelled) is the merge-task case.

### VM-1998 · P2 · Per-task merges on review never fire a pipeline merge trigger (built-in repos) and are reported as outside pushes (webhook and polled repos)

- **Finding / area / severity:** G4 · Git / pipelines merge trigger and own-merge detection · P2
- **Symptom:** Under work cycle v2 "deploy after merge" pipelines on built-in repos stop deploying; on GitHub/Gitea webhook or polled repos each per-task merge counts as an outside repo.pushed (merge triggers fire per review as outside pushes).
- **Repro:** `repro/git-merge-trigger-misses-review-merges.test.ts`, `repro/pipe-merge-trigger-per-task-merge.test.ts`. Fails with: deploys: expected 1, received 0 (events task.merged, run.merged up_to_date, run.integrated); webhook/poll after a per-task merge: expected 1 to be +0 repo.pushed
- **Where:** packages/master/src/pipelines/triggers.ts:151-157 realMerge drops the run-end run.merged (up_to_date after per-task merges); pipelines/service.ts:846-857 never listens to task.merged; git/ref-events.ts:22-37 ownMergeShas reads run.merged, config.synced, memory.exported but not task.merged
- **Expected:** SPEC §17.45.3: merge fires when "a repo's merge branch moved", VibeMachine's own merges included and left out of repo.pushed; SPEC §6.5 / VM-1603: "deploy after merges" still fires once per run.
- **Fix hint:** Add task.merged shas to ownMergeShas and fire merge triggers on task.merged (or once per run on run.integrated when per-task merges moved merge_to).
- **Evidence:** test log artifact `01M9VW6MPM899ACJENP7GR5JDH`; live: live since 2026-12-14 12:00Z: 25 of 27 run.merged events are up_to_date (e.g. 01M9VKNKYVME0VDXB76ZD4D7KC, 01M9VKNCGQR6NVKFJ9847N3F9J), with 54 task.merged and 27 run.integrated; this project has no merge-triggered pipeline, so no deploy was missed here
- **Verification:** Confirmed. SPEC.md:2800 promises deploy-after-merge fires once per run through run.integrated, but no pipeline trigger listens to run.integrated (pipelines/service.ts:846-856), and realMerge drops the up_to_date run-end run.merged (triggers.ts:151-157). Corrections to the fix: task.merged carries the reviewed sha (merge.ts:1099-1101), not the new merge_to head, so a per-task merge that made a merge commit (result.sha, only in the review answer, :1102) would still be missed by ownMergeShas; decide per-merge versus once-per-run firing (SPEC says once per run).
- **Duplicate check:** none open; VM-1799 and VM-1273 (done) are different.

### VM-1999 · P2 · After a per-task merge, the git proxy refuses a run's fast-forward to merge_to as a force push, so its later pushes through the proxy fail

- **Finding / area / severity:** G5 · Git / proxy push force check · P2
- **Symptom:** A run whose tip was merged on review and that then fast-forwards to merge_to (git pull, git merge or git reset --hard origin/<merge_to> with no own commit since the review) is refused "non-fast-forward: force pushes are not allowed" on every later push through the proxy, vibem task review included. For SSH remotes the node's post-run push goes through the proxy too, so the rest of the run's work cannot reach the remote; elsewhere vibem run push and the post-run push go straight to the host, so the work is delayed, not lost.
- **Repro:** `repro/git-proxy-push-ff-after-review-merge.test.ts`. Fails with: expected { code: 1, refused: true } to deeply equal { code: +0, refused: false }
- **Where:** packages/master/src/git/receive-pack.ts:321-326 checkPush and :219 reaches(): the old tip is looked for only among the pushed commits, but the path new -> … -> old runs through merge_to commits the upstream already has
- **Expected:** DECISIONS 2026-12-06 (VM-806): the force check is exact for every normal push; only a real rewrite is refused.
- **Fix hint:** When new does not reach old within the pack, also accept it when old is an ancestor of the pack's boundary commits the upstream has (merge-base --is-ancestor in the merge-scan mirror), or when old is contained in merge_to.
- **Evidence:** test log artifact `01M9VW6N9WFDVTGJ88ADHC22EV`
- **Verification:** Confirmed with real git through the real proxy. Priority lowered to P2 (P1 only for SSH remotes): only the agent's own fast-forward triggers it, and the node's pushes use the proxy only for SSH remotes (read-proxy.ts:81-85,331); no live occurrence. The proxy does not filter the ref advertisement (it only adds no-thin, read-proxy.ts:377,624), so the client leaves out exactly the merge_to commits on the path new -> old. DECISIONS VM-806 (DECISIONS.md:3071-3072) predates per-task merges. Correction: review-sync never fast-forwards (it answers nothing or makes a merge commit whose first parent, the old tip, is in the pack). The fix hint is sound: the master image has git (images/vibemachine/Dockerfile:124; the "no git binary" comment at receive-pack.ts:2 is stale).
- **Duplicate check:** none open; VM-806 (done) introduced the check.

### VM-2000 · P2 · A held run-end merge (failed pre-merge gate or the owner's Decline) rejects the run's tasks already merged on review, so merged work is redone

- **Finding / area / severity:** G6 · Git / held run-end merge · P2
- **Symptom:** A task whose work is already on merge_to is rejected to ready with a false message and another run redoes it.
- **Repro:** `repro/git-held-merge-rejects-merged-review-tasks.test.ts`. Fails with: expected { a: 'ready', b: 'ready' } to deeply equal { a: 'review', b: 'ready' } (both the failed gate and the Decline test)
- **Where:** packages/master/src/runs/merge.ts:808-824 settleGate (rejects every review/verified task: "the work of run X was not merged") and :875-878 afterHoldAnswer on Decline; merge.ts:559 hold() calls waitForMerge without a repo, so the merged-on-review skip at :1206-1207 never applies and merged tasks also get a dependency on the hold
- **Expected:** SPEC §6.5 "After per-task merges": tasks merged on review are test work at once; a failed run loses at most its current task (VM-1789 fixed the same in reopenUnmergedReview).
- **Fix hint:** In both loops skip tasks with a merged record of this run (the release.ts:121 check) and word the note for the held repos only.
- **Evidence:** test log artifact `01M9VW6NZJGTWV7A41NSGZ8NP5`
- **Verification:** Confirmed. Needs merge.pre_gate (off by default) or untrusted input read after earlier per-task merges. SPEC.md:2846-2848 and DECISIONS VM-1704 (DECISIONS.md:5061-5064) send every review task back "because none of the run's work is on the merge branch"; with per-task merges that premise is false, so the fix needs a DECISIONS entry (rule 8) besides the code change.
- **Duplicate check:** none open; same class as VM-1789 (done, other code path).

### VM-2005 · P2 · vibem task review in a dev run fails when the remote has no merge_to branch yet (a new project's first run): the task never reaches review

- **Finding / area / severity:** C3 · CLI / review sync on an empty remote · P2
- **Symptom:** The first task of a project with an empty remote (onboarding: first project, first run) cannot be reviewed with the documented command; every retry fails the same way unless the agent guesses --no-merge.
- **Repro:** `repro/cli-review-empty-remote-fails.test.ts`. Fails with: expected 'threw: git fetch origin main failed … fatal: couldn't find remote ref refs/heads/main' to be +0
- **Where:** packages/cli/src/review-sync.ts:117 syncRepo runs git fetch origin +refs/heads/<merge_to> through must(), which throws on a missing remote ref; reviewInRun rejects and the command exits 1
- **Expected:** VM-69 / Repo.warnings remote_empty: "the first run starts without history and its merge creates the branch"; git/builtin.ts:382 "the merge creates it at the head".
- **Fix hint:** Treat a missing remote merge_to as nothing to merge: push the run branch and review (integrate creates the branch, or review unmerged so the run-end merge creates it).
- **Evidence:** test log artifact `01M9VW7355Q5NWYZSXYPX9ZC3T`
- **Verification:** Confirmed, P2 kept (workaround: --no-merge, named in the dev prompt, prompts/builder.ts:310). Common: repos created on a provider other than the workspace start empty (git/naming.ts:69 never passes autoInit). Corrections: the impact is wider: the fetch runs for every writable repo before the "ahead" check (review-sync.ts:117-119, loop at :219), so one empty repo the task never touched breaks reviews of commits in other repos, and a non-empty remote without merge_to (branch_missing) breaks the same way. The fix must also handle an unborn HEAD (:118, :138) and should prefer "review unmerged" for that repo: the built-in git creates a missing base on merge (git/builtin.ts:381-387), external providers probably do not.
- **Duplicate check:** none open.

### VM-2008 · P2 · A controller session stopped while its node is unreachable keeps a valid controller token for good

- **Finding / area / severity:** R1 · Rights / controller session tokens · P2
- **Symptom:** A project or global controller session stopped during a node partition leaves a controller:<project> / controller:global token without expiry: whoever holds it (the container on that node, a leaked env) keeps controller rights (create, cancel, steer work, start runs, answer questions).
- **Repro:** `repro/rights-controller-token-survives-stop.test.ts`. Fails with: expected 201 to be 401 (the stopped session's token still files a task)
- **Where:** packages/master/src/runs/service.ts:1218 RunService.stop ends the run "(node unreachable)" without revoking tokens; packages/master/src/auth/tokens.ts:125 grantFor: the controller case never checks the run's status (the run case does); revokeRunTokens (:94) is called only from dispatcher paths
- **Expected:** tokens.ts revokeRunTokens doc: tokens of a run are deleted when the run ends or goes idle, the controller:<project> session token included; API.md: session token "revoked when the session idles or ends".
- **Fix hint:** Revoke a run's tokens on every terminal transition (RunService.end), and let grantFor refuse a controller token named "run <id>" whose run is terminal or idle.
- **Evidence:** test log artifact `01M9VW74ZXDRCYJPPJAZHZJPBM`
- **Verification:** Confirmed, priority lowered to P2: the trigger is narrow (a stop while the node channel is down) and the only holder of the token is the stopped session's own container, which the master kills when the node reconnects (dispatch.ts:906); an outsider needs a separate leak of the container environment. Corrections: the !this.dispatcher branch at service.ts:1200 behaves the same, and any controller run the master ends before its node reports the exit keeps its token (e.g. a start the master timed out but the node ran). The fix hint (revoke in end() plus a status check in grantFor) is sound.
- **Duplicate check:** none open or done.

### VM-2009 · P2 · Block, wait-owner and done skip the claim checks: a dev run parks a task another run holds, and a test run's done or reject passes what verify refuses

- **Finding / area / severity:** R2 · Rights / exclusive task claims · P2
- **Symptom:** Any dev run can park a sibling run's task (blocked, or waiting with an owner check in the owner's inbox for work it does not own) and then holds it too: two holders, the real holder's work stalls. A second test session can close with done a task another session verifies; a session can mark done or reject work its checkout lacks (a reject costs an attempt); UI tasks close without a screenshot.
- **Repro:** `repro/rights-run-blocks-task-another-run-holds.test.ts`, `repro/rights-run-wait-owner-on-task-another-run-holds.test.ts`, `repro/race-test-done-bypasses-verify-guards.test.ts`, `repro/race-test-session-stale-own-task.test.ts` (test "the old session cannot reject the rework its checkout does not have"). Fails with: block: expected { status: 200, task: 'blocked' } to deeply equal { status: 409, task: 'in_progress' }; holders expected [ '<holder>' ] got two; blocking inbox item: expected 'blocked' to be 'in_progress'; wait-owner: { status: 200, task: 'waiting' } instead of 409; test-run done: { status: 200 } instead of 409 holder / 409 not_in_checkout / 409 browser_check_missing; reject of rework not in checkout: 200 instead of 409 not_in_checkout
- **Where:** packages/master/src/tasks/service.ts:2158-2166 checkClaim returns early for every action except verify, reject, start, review, release and handoff (block passes); :2551 doAct claims the task for any run action, so it gets two holders; :3074-3131 waitOwner never calls checkClaim, then claims (:3131); packages/master/src/inbox/service.ts:603-607 InboxService.create blocks linked tasks as a controller actor (controllers skip checkClaim, :2159); tasks/service.ts:2162 checkTestScope (not_in_checkout, VM-1962) runs for verify only, not for reject or done; api/tasks.ts:319-331 browser evidence (VM-161) and checkVerificationReported (VM-1746) apply to verify only although done (review -> done) has the same outcome
- **Expected:** SPEC §12.1: tasks.review = "review / block own"; inbox.create: "an owner check only via tasks.wait_owner on its own task"; DECISIONS 2026-12-14 (VM-1772): a task one active run holds is refused to the others with 409 taken_by_run. VM-333/VM-1772: a review task goes to one session; VM-1962: a session cannot verify a review that arrived after its checkout; API.md footnote 1 (VM-161, VM-1746 gates).
- **Fix hint:** Run the holder check for block and wait_owner before claiming (wait_owner needs its own check). In InboxService.create add only a holder check (skip or refuse tasks another active run holds), not the run role table, or test sessions could no longer block their own review tasks. For a test run's done either apply verify's claim, checkout and evidence gates, or drop done from the test role (the prompts teach only verify and reject, builtin.ts:478-479); the done gates are documented for verify only (API.md:391/409, SPEC.md:859), so update them (rule 8). Add the checkout check to reject.
- **Evidence:** test log artifact `01M9VW75K9F90ND4NYC30G9E80`
- **Verification:** Confirmed, P2 kept: an agent has to act on a task it does not hold, or use done instead of verify; no live evidence. It contradicts SPEC.md:4150 (tasks.review = review / block own, own = run.task_ids, SPEC.md:4127) and SPEC.md:4184 (an owner check only via tasks.wait_owner on its own task). Not by design: the first VM-1772 implementation (45f7cd5c) covered done and block and was lost in merge b0fa8a6b. Corrections: reject is in checkClaim's list, only the checkout check misses it, and its real trigger is T1 (alone it is P3); the inbox path runs as a controller and adds no second holder.
- **Duplicate check:** none open; VM-1772/1893/1895/1940/1960 (done) do not cover block or wait-owner; VM-1510 (backlog) is the data-layer claim CAS.

### VM-2010 · P2 · An owner's explicit deny of tasks.create or tasks.delete closes the single routes but not POST /tasks/bulk

- **Finding / area / severity:** R3 · Rights / permission enforcement on bulk task operations · P2
- **Symptom:** An owner who locks a role out of filing or deleting tasks is bypassed by any token of that role through the bulk route, destructive deletes by a project controller included (likely tasks.edit on bulk updates too, not tested).
- **Repro:** `repro/rights-bulk-ops-ignore-route-capability-deny.test.ts`. Fails with: dev run denied tasks.create: expected { filed: true, tasks: ['Add a sitemap'] } to deeply equal { filed: false, tasks: [] }; project controller denied tasks.delete: expected { deleted: true } to deeply equal { deleted: false, task: 'Checkout page' } (the single routes answer 403 first)
- **Where:** packages/master/src/tasks/service.ts:2982-2994 doBulk create calls this.create without tasks.create; :3005 update and :3008 delete (doDelete :2076) without tasks.edit or tasks.delete (doUpdate resolves only status, allow_tasks, priority and depends_on, :235-240, :1813-1818, so bulk title and description edits skip tasks.edit); the capabilities live only in the route guard (packages/master/src/auth/permission-routes.ts:18, :20, :27); bulkTasks needs only tasks.create_bulk (:19)
- **Expected:** DECISIONS 2026-12-07 (VM-880): bulk create ops are "each checked by the same create path as a single create"; SPEC §12: an explicit deny closes what a role reaches by default.
- **Fix hint:** Apply the single routes' capability per op inside doBulk. Do not put a tasks.delete check inside TaskService.delete: doBulk's rollback of a run's failed creates (service.ts:3031, :3047; runs lack tasks.delete) and history revert (history/service.ts:436) call it.
- **Evidence:** test log artifact `01M9VW7SD10HDH5787D3T0BCVW`
- **Verification:** Confirmed, P2 kept: it needs an explicit, fine-grained owner deny while tasks.create_bulk stays allowed; the default config is not affected and the read-only preset denies create_bulk too (permissions-catalog.ts:602-610). It contradicts VM-880 and VM-898 (DECISIONS.md:2945-2949, :3665-3667).
- **Duplicate check:** none open; VM-1118 (done) unrelated.

### VM-2012 · P2 · A master restart before the run-end merge runs loses the merge for good, and test runs then treat the run's tasks as merged

- **Finding / area / severity:** S1 · Restart / run-end merge · P2
- **Symptom:** A master restart (an upgrade, a crash, an OOM kill, a reboot) between run.exit and the queued merge: the run stays succeeded with branches and commits but is never merged, nothing in the product merges it again, and test runs treat its review tasks as merged and verify tasks whose code is not on merge_to. In workflow v2 dev runs already merge reviewed tasks on review, so the full loss falls on merge, research and chat runs and on held-merge approvals. Same in-memory path: the owner's Merge on a held merge (the hold task is set done first, merge.ts:882-884, then the merge is enqueued in memory, :885-891), a gate settled through the API, 'Allow this once' after a secret-scan block.
- **Repro:** `repro/restart-run-end-merge-lost.test.ts`. Fails with: expected { merged: [], outcomes: [] } to deeply equal { merged: [ 'vibem/run-…' ], outcomes: [ 'run.merged' ] }; control (the restarted master merges the run when asked) passes
- **Where:** packages/master/src/runs/dispatch.ts:787 onExit ends the run then :852 mergeEnded → void merges.afterRun(run); packages/master/src/runs/merge.ts:306 queue (in-memory Map), :336 afterRun, :352 enqueue; dispatch.ts:690 ignores a resent exit of an ended run; app.ts ~2875-2889 recovers queued runs but no pending merges
- **Expected:** SPEC §6.5 / merge.ts header (task 52): after a run ended with work, every project repo with commits on the pushed run branch is merged into its merge_to.
- **Fix hint:** Persist the merge intent with runs.end and before every enqueue (e.g. stamps.merge_pending), and before the hold task is completed; clear it on the outcome event and re-enqueue pending merges at startup (a repeated merge answers up_to_date).
- **Evidence:** test log artifact `01M9VW7VFNAY6209DF36XD4V91`; live: none live: every ended run since 2026-12-13 has a merge event; no work run ended inside the 3 master version changes since then
- **Verification:** Confirmed, priority lowered to P2: silent and with no in-product way to merge again, but it needs a master restart inside the seconds-long window between run.exit and the queued merge, and per-task merges on review already cover most dev work; no live case. onExit writes the end first (dispatch.ts:785) and only then queues the merge in memory (:787, :852-860); graceful close does not drain the queue (server.ts:238-252); startup recovers only queued runs (app.ts:2874-2889); a resent exit of an ended run is dropped (dispatch.ts:690). Correction: the master never updates itself (OPERATIONS.md:61, VM-1582), so 'self-update' is not a trigger.
- **Duplicate check:** none open; VM-1277/1801/1803 (done) are different.

### VM-2014 · P2 · A stop that falls due while the node is only momentarily disconnected ends the run "stopped (node unreachable)" and drops what the node pushes on reconnect

- **Finding / area / severity:** S3 · Restart / stop while the node is disconnected · P2
- **Symptom:** A soft stop (budget, guard, controller, pipeline) due while the node agent restarts for an update, or on the first tick after a master restart before the node reconnected: the run ends stopped, its tasks are released and redone, its pushed branch is never merged; if the node agent restarted, adopt and salvage are refused and the node deletes the committed work.
- **Repro:** `repro/restart-stop-while-node-away-loses-merge.test.ts`. Fails with: expected { merged: [], branches: {} } to deeply equal { branches: { workspace: 'vibem/run-…' }, merged: [ 'vibem/run-…' ] }
- **Where:** packages/master/src/runs/service.ts:1218 stop(): if (!delivered) end(…, "stopped", "(node unreachable)"), reached from finishSoftStops (~1515-1580) on the 30 s tick; NodeService.request rejects at once when not connected; dispatch.ts:897-910 onNodeSessions kills the live session; dispatch.ts:690 onExit drops its exit, so no merge
- **Expected:** SPEC §17.19 soft stops: checked every 30 s so a master restart keeps the deadline; the node interrupts the run, pushes what was committed and reports the exit, and the run merges as usual with the stop's reason.
- **Fix hint:** The stop request is already persisted (setStopRequest, VM-1456): while the node is only disconnected (not past the unreachable grace) keep the run running with the stop pending and deliver it from onNodeSessions; or accept and merge a late exit of a run ended '(node unreachable)'; at least end it lost so salvage keeps the work. Ending at once is documented for an unreachable node (API.md:575, service.ts:1189-1191), so a pending-stop fix updates API.md (rule 8).
- **Evidence:** test log artifact `01M9VW7X0P4HCPGM3EAXXYD00V`; live: none live (39 stopped runs since 2026-12-01, none "node unreachable")
- **Verification:** Confirmed, P2 kept: rare (the stop has to fall due during a disconnect, e.g. a node auto-update or the first 30 s tick after a restart) but the committed work is lost. NodeService.request rejects at once while there is no channel (nodes/service.ts:2087-2091) though the node becomes unreachable only after 60 s (:2937-2960); on reconnect onNodeSessions kills the session (dispatch.ts:901-908) and its exit with the pushed branch is dropped (:690); after a node agent restart adoption and salvage are refused and the node removes the dir. Contradicts SPEC.md:5400-5406.
- **Duplicate check:** none open.

### VM-2017 · P2 · Resolving a pipeline approval card without an answer leaves the run waiting_approval for ever; with concurrency skip every later run is skipped

- **Finding / area / severity:** P2 · Pipelines / approval cards · P2
- **Symptom:** After a Resolve or Dismiss (owner, controller, bulk) there is no card left and the run stays waiting_approval for ever; with concurrency skip every later start of the pipeline is skipped. Queue pipelines are not stuck (dispatch waits only for running runs or queued runs with a job, executor.ts:612-614) and replace cancels the stuck run. Workaround: Cancel on the run.
- **Repro:** `repro/pipe-approval-card-dismissed.test.ts`. Fails with: first "waiting_approval" (expected "rejected"), second "skipped: run … of careful is waiting_approval (concurrency skip)" (expected waiting_approval)
- **Where:** packages/master/src/app.ts:5068 only inbox.answered calls pipelineRuns.decide; inbox/service.ts:1362 resolve() accepts the card and emits only inbox.resolved; pipelines/executor.ts:59 ACTIVE includes waiting_approval and start() :449 counts it
- **Expected:** SPEC §17.45.4: approved → it runs, anything else → rejected (VM-1270 fixed the same class for confirmations).
- **Fix hint:** Treat a resolved pipeline-run:<id> approval card as decide(runId, false) (SPEC §17.45.4: anything else -> rejected), or refuse to resolve such cards without an answer. These cards never expire.
- **Evidence:** test log artifact `01M9VW7YWJNBDACJYJAGTSFB3W`
- **Verification:** Confirmed: only inbox.answered reaches decide (app.ts:5059-5069); resolve() closes the card silently (inbox/service.ts:1362-1381); pipeline cards never auto-resolve and the stale sweep skips them (stale.ts:57).
- **Duplicate check:** none open.

### VM-2018 · P2 · A fired follow-up's message to the project controller is lost when delivery fails (session queued or starting, start refused): the follow-up shows fired/answered and nothing retries

- **Finding / area / severity:** P3 · Follow-ups / controller delivery · P2
- **Symptom:** A condition that comes true while the controller session is queued/starting (or cannot start) never reaches the controller although the follow-up and its chat card say fired: silent lost work.
- **Repro:** `repro/pipe-followup-controller-starting-lost.test.ts`, `repro/pipe-chat-followup-controller-starting-lost.test.ts`. Fails with: run follow-up: { status: "fired", kept: false, logged: ["the controller session is queued; send the message once it runs"] }; chat follow-up: reached false, state "answered", logged ["no nodes have joined this master"]
- **Where:** packages/master/src/tasks/followups.ts:370-376 fire(): void sendController(…).catch(onError) after settling fired; runs/chat-requests.ts:974 checkFollowUp marks answered then deliver, a failure only logs; the 409 controller_starting comes from runs/service.ts:2959-2962 controllerSayNow
- **Expected:** SPEC §4.3: the project controller gets a message (held for its usage limit like any) to do it; VM-1002: the master delivers the instruction; API.md: 409 controller_starting means send again once it runs.
- **Fix hint:** On controller_starting or a refused start hold the text like holdForLimit (controllerPending), or keep the follow-up waiting and retry on the next sweep; guard double delivery with a delivered mark.
- **Evidence:** test log artifact `01M9VW7ZWB1JZHY1Y4QFPRMB8X`
- **Verification:** Confirmed, P2 kept. Realistic triggers: a follow-up firing while the owner's answer resumes the idle controller (starting), or the onReady sweep after a master restart before nodes reconnect. Corrections: the chat repro shows the start-refused case (its queued run is ended lost at startup, VM-1277, so it fails with "no nodes have joined"); the starting path for chat follow-ups is code-read only. At-most-once delivery is deliberate (chat-requests.ts:969-972): redeliver using the existing delivered_to (:1009) rather than adding a mark. Messages held in controllerPending are flushed only by the pending timer or the next message (service.ts:2884-2905), so holding needs a flush once the session runs.
- **Duplicate check:** none open; VM-1792/1793/1298 (done) differ.

### VM-2020 · P2 · The pipeline task trigger's milestone filter is never checked: the pipeline starts for tasks of any milestone

- **Finding / area / severity:** P5 · Pipelines / task trigger · P2
- **Symptom:** Release or deploy pipelines scoped to a milestone run for every task that reaches the status.
- **Repro:** `repro/pipe-task-trigger-milestone-ignored.test.ts`. Fails with: expected { m1: 1, none: 1, m2: 1 } to deeply equal { m1: +0, none: +0, m2: 1 }
- **Where:** packages/master/src/pipelines/service.ts:833-843 triggerMatches task case checks to, task_type, labels, never milestone (schema packages/shared/src/schemas/pipeline.ts:470, editor PipelineEditor.tsx:584 offer it)
- **Expected:** SPEC §17.45.3: task {to, labels?, type?, milestone?}.
- **Fix hint:** Resolve the trigger milestone (key, title or id) and compare with task.milestone_id, like the milestone_done case.
- **Evidence:** test log artifact `01M9VW84ZVKE55GK8JVZ2EDSA7`
- **Verification:** Confirmed: the schema, the editor and SPEC §17.45.3 offer the milestone filter; the dry-run uses the same function and misreports too. Task events carry milestone_id (tasks/service.ts:3380), so pass a milestone resolver like the merge case's mergeTo. No corrections.
- **Duplicate check:** none open.

### VM-2023 · P2 · The owner's or a controller's cancel, block and reopen of a task a running run holds do not steer the run off it (only release and status edits do)

- **Finding / area / severity:** T3 · Task actions / steering holders · P2
- **Symptom:** The run keeps spending on a cancelled or blocked task and its review fails; after a reopen another run gets the task while the old holder works on (with T1 both act on it).
- **Repro:** `repro/race-owner-action-no-steer.test.ts`. Fails with: cancel/block/reopen: steered [] (expected [<run>]); reference test (status edit steers) passes
- **Where:** packages/master/src/tasks/service.ts:2575-2585 steerHolders only for release by owner/controller; status edits steer at :2045
- **Expected:** SPEC §4.3 (VM-344): a run holding the task is never orphaned: a running one is steered off; API.md footnote 1.
- **Fix hint:** Steer only on moves away from in_progress or ready and only the current holders: calling steerHolders blindly would also steer T1's stale listers (the builder of a task the owner rejects from review would be told to stop working on it).
- **Evidence:** test log artifact `01M9VW8H7M80WW5ZR160GEA434`
- **Verification:** Confirmed, P2 kept: the board's Cancel, Block and Reopen buttons call these actions (web pages/board/model.ts:876-886), so ordinary owner and controller moves hit it; the run wastes time and after a reopen a second run can take the task. VM-344 ('a status change never silently orphans a run') and SPEC.md:782 were built for PATCH only and release was wired later on purpose, so this is a gap, not a choice. Nothing else steers on task.updated (steerRun is wired only at app.ts:4302).
- **Duplicate check:** none open; VM-344 (done).

### VM-2026 · P2 · Danger presets travel through project import, save-as-template and the settings archive (VM-1929 presets are a marker plus allow keys, which these copy paths keep)

- **Finding / area / severity:** M2 · Danger presets in project import, templates and the settings archive · P2
- **Symptom:** An imported project gets an active preset without the password: an archive taken during a project preset carries permissions_presets.<switch> and its allow keys, and a pre-VM-1929 archive's controllers.allow_all becomes a 7-day preset at the next start (migrate.ts:231-232). A template saved during a preset drops its whole config on every later use (the owner gets a 'config: …' note), and a settings archive taken during a global preset loses its config part on import ('the config was not imported') while the preset lasts (60 min by default, 7 days at most).
- **Repro:** `repro/migr-import-danger-preset.test.ts`, `repro/migr-template-preset.test.ts`, `repro/migr-settings-archive-preset-keys.test.ts`. Fails with: imported project layer has permissions_presets.allow_all (archive taken during a preset, or pre-VM-1929 controllers.allow_all → preset at the next start); template carries the preset and its whole config is skipped on apply (new project {}); settings archive import drops the whole config ("grants dangerous permissions")
- **Where:** packages/master/src/projects/import.ts:932 verbatim config_overrides (new project), :386-389/:911-916 deepMerge (existing); projects/template-service.ts:37 NOT_COPIED lacks permissions_presets and preset keys (:224 save, :347 apply via patchProject → 403); config/settings-archive.ts:358 withoutDanger keeps permissions/permissions_until of the preset (:99 export, :128 import, :256 patchGlobal)
- **Expected:** SPEC §17.14 / DECISIONS: saving never copies danger switches; SPEC §17.16.1: danger switches never travel, they go on only with the password; SPEC §10.
- **Fix hint:** One shared withoutDangerKeys(layer) (presets, old switches with _until, danger_mode*, and the preset's own keys via syncPresetKeys) used by project export and import, template save and apply and the settings archive, applied at export too (export.ts:143, settings-archive.ts:99), with notes on what was dropped.
- **Evidence:** test log artifact `01M9VW8K3VTSJV76Y4Y5F0RBD3`
- **Verification:** Confirmed, P2 kept: the import turns a preset on without the password, but only through the owner's own import; the template and settings archive losses come with a note. Project import stores the archived config as is (import.ts:932 new project, :386-389 -> :911-916 existing) and export filters no danger keys; SPEC.md:1763 says presets are set only via POST /config/danger with the owner password, and DECISIONS 2026-12-05 (VM-777) says saving never copies danger switches. Template save strips only NOT_COPIED (template-service.ts:37, :224); the settings archive's withoutDanger drops the marker but keeps the preset's permissions and permissions_until (settings-archive.ts:358-370), so its patchGlobal answers 409 dangerous_grant.
- **Duplicate check:** none open; VM-789 (done) differs.

### VM-2029 · P2 · A run kept on a usage limit is resumed without the start checks: a run pinned to an account without fallback moves to another account, and a kept run resumes during a daily budget hold

- **Finding / area / severity:** L1 · Kept sessions / resume checks · P2
- **Symptom:** Pinned runs continue on another account (other quota and model) at every limit; kept runs spend past the daily/cluster budget cap.
- **Repro:** `repro/limits-kept-session-ignores-account-pin.test.ts`, `repro/limits-kept-session-resumes-in-budget-hold.test.ts`. Fails with: pinned run resumed on claude-a (expected no resume); kept session resumed during the budget hold (expected none); control (unpinned run moves) passes
- **Where:** packages/master/src/app.ts:3985 LimitedSessions another = accounts.select without the pin; runs/limit-resume.ts:94,106 tick; runs/service.ts:3250 resumeLimited without budgetHold; usage/budget.ts:249 the hold stops only active runs
- **Expected:** SPEC run profiles (VM-1910/1911): without allow_fallback the run does not fall back; SPEC §6.4 budget hold: active runs stop, scheduler skips, a start gets 409; VM-1803.
- **Fix hint:** Resume a pinned run only on an account its task's or lane's effective profile allows, the way strictPinMet does (tasks/service.ts:740-749, run-profile.ts:83): runs do not store allow_fallback, account_pin is also stamped for allow_fallback profiles whose pinned account could take the run (model-policy.ts:290), and a provider:<p> pin allows any account of that provider. Check the budget hold before resuming and keep the session waiting while the hold lasts.
- **Evidence:** test log artifact `01M9VW8SJXTXK6PRSFCQ87E0KS`
- **Verification:** Confirmed, P2 kept (the pin part; the budget part alone is P3). DECISIONS 2026-12-14 VM-1911: a pin that cannot take the run waits, "never silently elsewhere". Correction: the budget overspend is one turn plus the 2-minute window (the resumed run's first usage record calls BudgetMonitor.check, app.ts:2162, which soft-stops it); the real damage is that the kept session ends stopped instead of waiting for the hold to lift. VM-1803 covers only runs soft-stopped before they were kept.
- **Duplicate check:** none open; VM-1803/1804 (done) related.

### VM-2030 · P2 · The 36 h end of a kept session is not enforced: every master restart restarts the clock, and a session whose resume keeps failing is retried every 5 min for ever

- **Finding / area / severity:** L2 · Kept sessions / 36 h end · P2
- **Symptom:** A weekly-limited run on a master that restarts more often than every 36 h holds its tasks until the provider reset, days later, instead of ending after 36 h. A kept session whose resume keeps failing (in practice "no <provider> adapter", "no host runtime" or repeated start timeouts) is retried every 5 minutes for ever until the owner stops it.
- **Repro:** `repro/limits-kept-session-36h-reset-by-restart.test.ts`, `repro/restart-limit-kept-expiry-restarts.test.ts`, `repro/limits-kept-session-failing-resume-never-ends.test.ts`. Fails with: kept 60 h across two restarts and never ended: expected [] to deeply equal [ "r1" ]; 481 failed resumes over 40 h, never ended
- **Where:** packages/master/src/runs/limit-resume.ts:65,:85 since (in memory, from the first tick of this process); :98-111 the age check runs only when no account is found, a failed resume only sets failed and retries
- **Expected:** SPEC §6.4 kept sessions (VM-1677): a failed resume is retried after 5 min; a run no account could resume within 36 h ends limited (tasks back to the queue); "so a long (weekly) limit does not hold them for days".
- **Fix hint:** Measure the keep age from a dedicated stored stamp (the idle transition, e.g. stamps.limit_kept_at, not updated_at) and check it at the top of each tick for every kept run, before choosing an account or retrying.
- **Evidence:** test log artifact `01M9VW8T6Z5D7SWNC4N2TDXDY1`
- **Verification:** Confirmed, P2 kept when the master restarts at least every ~36 h; the failing-resume part alone is P3. The restart reset was a conscious choice of the implementer (limit-resume.ts:64, "generous, never early", commit 36a3fd07) but is in neither SPEC nor DECISIONS, so SPEC's 36 h (SPEC.md:2616-2617) stands. Correction: most failing-resume examples of the first write-up are not real failing paths (the node resolves the start once the run is registered; a vault failure ends the run through run.exit; issueGitCredentials swallows its errors).
- **Duplicate check:** none open (found by two reviewers).

### VM-2031 · P2 · A sibling run's re-sent pre-limit Codex windows clear the limit another run just hit, so new runs land on the limited account

- **Finding / area / severity:** L3 · Accounts / Codex limit windows · P2
- **Symptom:** Two Codex sessions on one account (task 486): within 5 minutes the limit is undone; placement and LimitedSessions use the account, hit the limit again, and the state flaps.
- **Repro:** `repro/limits-stale-codex-windows-clear-limit.test.ts`. Fails with: expected 'ok' to be 'limited' (run X's 100 % overwritten at 10:05 by run Y's 09:57 snapshot at 96 %, re-sent)
- **Where:** packages/node/src/codex-limits.ts:219 CodexRolloutTail.read re-sends unchanged windows every 5 min without a snapshot time; packages/master/src/accounts/service.ts:1109-1150 recordProviderLimits overwrites windows by name, reportsFreeWindows → clearLimit (:1148-1150)
- **Expected:** VM-1796: evidence from before a limit must not clear it; VM-1459: clear only on free windows the provider reports (a stale snapshot is not one).
- **Fix hint:** On the node: a re-sent unchanged snapshot refreshes updated_at but never counts as a free-windows report. On the master: give the rate_windows event the snapshot's time and ignore free windows older than the limit; the limit time is only in memory today (limitedSince, accounts/service.ts:1012-1016, lost on restart), so it needs a persisted limited-at.
- **Evidence:** test log artifact `01M9VW8TXNEYTCB3Y2NZ1NF0Z1`
- **Verification:** Confirmed, P2 kept (same class as VM-1796, whose guard covers only result events, :1060-1072). It needs two Codex sessions on one account (the default since task 486) and a sibling that makes no model call for up to 5 minutes after the limit (a long build or test); it fixes itself at the sibling's next model call.
- **Duplicate check:** none open; VM-1796/1984/1459 (done) related.

### VM-2033 · P2 · A provider reset time that passed seconds ago is read as the same time tomorrow: the account is limited for 24 h

- **Finding / area / severity:** L5 · Accounts / reset time parsing · P2
- **Symptom:** Seen live: the Codex account was excluded from placement for a day and its kept sessions waited or moved.
- **Repro:** `repro/limits-reset-just-passed-rolls-to-tomorrow.test.ts`. Fails with: resetAt 2026-12-15T21:19:00.000Z read at 21:19:37: expected 86363000 to be less than 3600000 (both the parser and the account test)
- **Where:** packages/agent-adapters/src/limits.ts:77-81 resetFromText picks the first day whose time is strictly later than now; LimitedSessions resumes exactly at limited_until
- **Expected:** SPEC §6.4: limited_until is the provider's reset (VM-738).
- **Fix hint:** Treat a parsed time a few minutes in the past as now plus a short backoff, not tomorrow; resume a little after limited_until.
- **Evidence:** test log artifact `01M9VW8W6FWDSTW4JAHFARVN1C`; live: Codex dev run 01M9TSMA76FVF4FAX3DVF7NKNJ: events 65977 (17:57:56 limited until 2026-12-14T21:19), 66342 (21:19:30 limit_resumed), 66345 (21:19:37 "limited → limited until 2026-12-15T21:19:00.000Z", text "try again at 9:19 PM."), 66349 (23:12:30 resumed)
- **Verification:** Confirmed, P2 kept: the account stays out for 24 h unless someone uses Refresh now or sets it ok, because nothing is placed on it to report free windows, and setState never shortens a stored later reset (accounts/service.ts:1266-1274). Live evidence checked in the activity log. Since VM-1984 a rollout that shows the primary window at 100 % with an exact resets_at holds the account until that second, so the live Codex path now needs a missed 100 % line, an API-key account or clock skew; the parser bug itself remains. Minor: LimitedSessions resumes at the first 60 s tick after usable() turns true, not exactly at limited_until.
- **Duplicate check:** none open; VM-738/1795 (done) related.

### VM-2034 · P2 · Node account locks are judged by pid only: in a restarted node container the agent gets the same pid, so a lock left by a crash never goes stale

- **Finding / area / severity:** L6 · Node / account locks · P2
- **Symptom:** After a node container crash/OOM during a device login every session of that account is refused on that node; after a crash with sessions running, device logins and conformance checks are refused — until the owner deletes the lock files. Native systemd nodes are not affected.
- **Repro:** `repro/limits-account-lock-stale-same-pid.test.ts`. Fails with: expected "leased", received "account … is in use by login-01DEVICE"; expected "locked", received "account … is in use by 01RUNA…"
- **Where:** packages/node/src/data-dir.ts:762 AccountLocks.alive = process.kill(pid, 0) (used :608,:623,:630,:648,:674); nothing cleans locks/ at startup; images/vibemachine/entrypoint.sh:140 exec node under tini gives the same pid on every restart (compose restart: unless-stopped)
- **Expected:** SPEC §17.30: a lock of a dead node process is stale and taken over.
- **Fix hint:** Judge a lock by boot id plus process start time (not a random id per start: re-adopted runs' leases would look stale until re-adoption takes them again, runs.ts:3209-3214), or clear locks/ at node start except the leases of runs being re-adopted.
- **Evidence:** test log artifact `01M9VW8WVHCT0S3KSWT76E34WD`
- **Verification:** Confirmed, P2 kept. tini, the entrypoint and exec node fork in a fixed order (Dockerfile:156, entrypoint.sh:118, :140), so from the second start of a container the agent gets the same pid in each new pid namespace, and nothing cleans locks/ at startup (data-dir.ts:191-206). A leaked lease blocks device login, conformance and Refresh now; a leaked exclusive lock fails every session of that account on that node after 60 s (runs.ts:3428-3433).
- **Duplicate check:** none open.

### VM-2035 · P2 · Runs kept on a usage limit hold no slot: another dev run starts beside them, pause-after-cycle fires at once, and their resume exceeds cluster.max_parallel_runs

- **Finding / area / severity:** K1 · Scheduler / kept sessions and run slots · P2
- **Symptom:** Two main-stream dev runs in direct mode, more than max_dev_runs, more work runs than cluster.max_parallel_runs and node max_runs after a reset; pause after cycle fires while the kept run still holds its task and the run later resumes in the paused project.
- **Repro:** `repro/sched-kept-run-not-counted.test.ts`, `repro/sched-drain-ignores-kept-run.test.ts`, `repro/limits-kept-session-resume-ignores-run-cap.test.ts`. Fails with: a second dev run started beside the kept session (direct and max_dev_runs 1); the pause point fired at once; the kept session resumed beside the running run (cap 1)
- **Where:** packages/master/src/scheduler/service.ts:65 ACTIVE_STATUSES (queued/starting/running) for running lists (directStarts :1197, parallel room) and :326-329 free slots; runs/mode.ts:162 directRuns; projects/pause-points.ts:41 ACTIVE_RUN and :453 drainWaits (idle only with takeover); runs/limit-resume.ts:75/:106 and runs/service.ts:3250 resume without room/pause/slot checks
- **Expected:** SPEC §6.2/§17.35 (one dev run or one per lane in direct; max_dev_runs caps dev runs); SPEC §7 cluster.max_parallel_runs; VM-1677 (a kept session is the same run); VM-945 pause after cycle; precedent VM-1794.
- **Fix hint:** Gate only the resume on cluster and node room, and count kept runs only for the project's own rules (direct phases, max_dev_runs, lanes, drain). Counting them as slots everywhere would let a session waiting up to 36 h block cluster slots and the project stream and defeat on_limit: fallback. Fix together with K2 (same run lists).
- **Evidence:** test log artifact `01M9VW8XFTN854T58YNKGX7Z6J`
- **Verification:** Confirmed, P2 kept. The scheduler ticks every 15 s and LimitedSessions every 60 s, so after a reset a new run usually starts on the freshly usable account before the kept run resumes; direct mode (the default) then runs two dev runs (SPEC.md:2096-2100). Addition: with no dev task left, directChoice can start a merge or test phase beside the kept dev run (mode.ts:124-131).
- **Duplicate check:** none open (found by two reviewers); VM-1794 (done) same class.

### VM-2036 · P2 · Pipeline agent step runs are counted as task-loop and test-pass runs: they stall the project, use up the direct-mode test phase, block auto-stream dev runs and take the test gate role

- **Finding / area / severity:** K2 · Scheduler / pipeline agent step runs · P2
- **Symptom:** Three agent-step checks stall and pause the project; a pipeline test step uses up the review tasks' test phase in direct mode; any active step run blocks every auto-stream dev run; the gate role goes to a step run, or a new pass loses its full gate.
- **Repro:** `repro/sched-pipeline-step-runs-in-loop.test.ts`, `repro/sched-pipeline-step-takes-gate-role.test.ts`. Fails with: three pass verdicts: { stalled: true } (expected false); review task lost its test phase (expected test); parallel: expected [] to deeply equal [ "dev" ]; gate successor "step" (expected "tasks"); first session of a new pass gets "tasks" (expected "gate")
- **Where:** packages/master/src/runs/stall.ts:123-133; runs/mode.ts:162 directRuns and tasks/review-gate.ts:82 devPhaseStart; scheduler/service.ts:1379 mainCanStart (and :988); runs/test-gate.ts:18-39 testRoleFor/gateSuccessor fed from runs/service.ts:1012 and :3393; tasks/cycles.ts:203 cycleRunEvent (code read)
- **Expected:** SPEC §17.45.10 (VM-1190): the step's run has no task, no review queue, no test role; SPEC §17.35 / VM-657: the gate runs once per pass, at least once.
- **Fix hint:** Add !r.pipeline_step to the run lists of stall counting, directRuns/devPhaseStart, mainCanStart, testRoleFor/gateSuccessor and cycleRunEvent.
- **Evidence:** test log artifact `01M9VW8YP0TX7JADT9P7DQBKCJ`
- **Verification:** Confirmed, P2 kept. Step runs count for the stall monitor but never record progress (stall.ts:68-78, 123-133), so three in a row cause a 60-minute cooldown and a blocked card. Corrections: direct is the default mode (schema.ts:1815), and there a research step also blocks main-stream dev starts through busy.has(null) in directStarts (:1222); the gate-role sub-claims are edges; the fix needs pipeline_step in RoleRun's Pick. Fix together with K1, which reads the same run lists.
- **Duplicate check:** none open.

### VM-2037 · P2 · Review tasks no test run can take still count as test work: direct mode deadlocks past cycle.max_hours and pause-after-cycle never ends

- **Finding / area / severity:** K3 · Cycle gate and pause points · P2
- **Symptom:** A review task waiting for a ready dependency (or an offline device, open subtasks) blocks the dev run of that dependency while no test is due: nothing ever starts; pause after cycle waits for ever.
- **Repro:** `repro/sched-cycle-gate-untestable-review.test.ts`, `repro/sched-drain-untestable-review.test.ts`. Fails with: "work cycle full: the dev phase is over…" refuses the dependency the review task waits for (selectMode test_held); drain lists "DRA-2 in review, waits for a test run" for ever
- **Where:** packages/master/src/tasks/review-gate.ts:61 cycleState and :91 closedDevPhase (count every review task; cycleFullReason); projects/pause-points.ts:486 drainWaits
- **Expected:** SPEC §6.2 cycle gate (holds only while a following phase has work); VM-1540 (an untestable review task makes no test due); precedent VM-1873/1874.
- **Fix hint:** Exclude from the cycle gate and from drainWaits only review tasks that wait for dev work (a ready, blocked or backlog dependency, open subtasks); plain testableCount would also skip tasks that are only briefly untestable (run active and unmerged, a merge in flight, a device offline) and let dev phases run past max_hours. In drainWaits count as left over only the tasks the drain itself cannot move.
- **Evidence:** test log artifact `01M9VW8ZAMGQ56MQJ48HP3JHRJ`
- **Verification:** Confirmed (both sub-claims), P2 kept: stuck with workarounds (force a test run, which resets devPhaseStart, or cancel the drain). Reachable: a reject moves review -> ready without touching dependants (tasks/service.ts:2715-2733), dev work can build on a dependency in review (:584), and the test selection refuses X while Y is ready (:765, :796-801). It breaks VM-1874's acceptance: no state where room is 0 and both dev and test have no actionable task.
- **Duplicate check:** none open.

### VM-1996 · P3 · A proxy push the upstream refuses per ref (ng in report-status, HTTP 200) is audited ok and moves run.pushed to a sha the remote lacks

- **Finding / area / severity:** G2 · Git / proxy push recording · P3
- **Symptom:** After a declining pre-receive hook / push protection / ruleset, the run's Branches card shows a sha the remote lacks as pushed, the event log says "agent push ok" and run_pushed chat follow-ups fire.
- **Repro:** `repro/git-proxy-push-ng-recorded-ok.test.ts`. Fails with: expected { audit_ok: true, pushed: 'second (not on the remote)' } to deeply equal { audit_ok: false, pushed: 'first' }
- **Where:** packages/master/src/git/read-proxy.ts:432 done(status === 200, …) and :1125 servePush (report-status not parsed); runs/git-status.ts:131-141 recordProxyPush; app.ts:1427-1440 onPush publishes run.agent_push "agent push ok"
- **Expected:** VM-944 and recordProxyPush doc: "a push through the master's git proxy the upstream took"; the card shows what the remote has.
- **Fix hint:** Parse the upstream report-status (unpack ok, ok/ng per ref, side-band demuxed) before auditing; record only refs reported ok and audit ng as refused with git's reason.
- **Evidence:** test log artifact `01M9VW5ZE6AGWE6MT0HHS5K10M`; live: none live (all run.agent_push events since 12-11 are ok)
- **Verification:** Confirmed. Needs a per-ref refusal from the upstream (a hook, push protection, a ruleset on run branches, a stale old value); the next accepted push repairs the state. Correction: the audit doc itself defines ok as HTTP 200 with per-ref results left in git's report (read-proxy.ts:235), so the defect is in what consumes ok: recordProxyPush (its doc at git-status.ts:126-127 says "the upstream took"), the run_pushed follow-up (chat-follow-ups.ts:131-133) and the "agent push ok" event. Fix by parsing report-status and update that doc. VM-1721 listed this as an unconfirmed suspicion; its guess that a later review would merge a sha the upstream lacks does not hold (the per-task merge reads only the branch name from run.pushed, merge.ts:977).
- **Duplicate check:** none open; VM-1721 listed it as an unconfirmed suspicion (not filed).

### VM-2001 · P3 · Conflict branch cleanup asks the master's default git provider, not the project's own integration: stale merge tasks stay ready

- **Finding / area / severity:** G7 · Git / conflict branch cleanup · P3
- **Symptom:** For projects on their own git integration, merged conflict branches are never deleted and their stale merge tasks stay ready for a merge run; the default host is asked about another host's repo.
- **Repro:** `repro/git-conflict-cleanup-wrong-provider.test.ts`. Fails with: asked_default_host ["deleteMergedBranch:p-workspace:vibem/run-…->main"], deleted_on_project_host [], merge_task "ready" (expected [branch], [], "review")
- **Where:** packages/master/src/runs/merge.ts:1217 cleanupConflictBranches uses this.opts.git while merge() (:396) and integrate() (:959) use gitFor.forProject
- **Expected:** VM-195 (cleanup settles stale merge tasks: "it goes to review for the test run — never to another merge run"); task 411 / VM-1358 per-project providers.
- **Fix hint:** Pass the provider merge() resolved, or use this.opts.gitFor?.forProject(run.project_id) ?? this.opts.git.
- **Evidence:** test log artifact `01M9VW705SYXBKFXS5A4XRKV3G`
- **Verification:** Confirmed: merge() and integrate() use the project's provider (merge.ts:396, 959); only cleanupConflictBranches uses the default provider (merge.ts:1217, app.ts:1176, 3083-3084). No corrections.
- **Duplicate check:** none open.

### VM-2003 · P3 · The node treats a clone marker anywhere in any output line as a clone step: transcript lines that quote it are dropped, and a final result quoting it hangs the run

- **Finding / area / severity:** N1 · Node / run output loop (clone step markers) · P3
- **Symptom:** An agent that cats, greps or tests files containing the marker text (this repo's clone tests, run logs) loses those lines from the transcript and the run gets bogus workspace steps; a final result quoting it never closes stdin, so a Claude run hangs until its time limit and its result/usage/limit detection is skipped.
- **Repro:** `repro/node-clone-marker-swallows-transcript.test.ts`. Fails with: tool_result line kept: expected false to be true; final result ends the turn (stdin closed): expected false to be true; control without a marker passes
- **Where:** packages/node/src/clone-plan.ts:89-91 parseCloneLine (line.indexOf(CLONE_MARKER)); CloneStepTracker.feed ~151-205; packages/node/src/runs.ts:3842 feeds every session line and skips channel.runEvent/tallyEvent/settleInput for a match
- **Expected:** clone-plan.ts / runs.ts comments (VM-951): only the clone step's own marker lines, printed before the agent starts, leave the transcript.
- **Fix hint:** Match the marker only at the start of a line (vibem-clone.mjs:44 prints markers at line start, agent stream lines start with '{'): a plain startsWith(CLONE_MARKER) is enough. Stopping the tracker after the clone step would have to reset per process handle (resumes and continuations start new handles, runs.ts:3935, :3986).
- **Evidence:** test log artifact `01M9VW71F51CQHQFBKXDHYDVNY`
- **Verification:** Confirmed, priority lowered to P3: a line only matches when it literally contains "vibem: clone: started", "warning" or "ok" (the other kinds need a JSON tail that cannot parse inside a JSON-escaped stream line, clone-plan.ts:101,107,114), in practice an agent reading the clone tests or images/vibemachine-run/vibem-clone.mjs; the hang also needs the final result itself to quote a marker. settleInput is the only path that closes a live-input session's stdin and the node has no output-inactivity watchdog, so the run then waits until max_run_minutes.
- **Duplicate check:** none open; VM-1148 (done) unrelated.

### VM-2004 · P3 · The CLI retries PATCH/PUT/DELETE writes without an idempotency key: a lost answer applies the write twice or reports a version conflict for its own write

- **Finding / area / severity:** C2 · CLI / HTTP client retries · P3
- **Symptom:** After a 502/504 or socket reset, --append-description/--append-acc duplicate text, --if-version writes exit 1 on the run's own write, and other non-idempotent PATCH/PUT/DELETE calls run twice.
- **Repro:** `repro/cli-patch-retry-applies-twice.test.ts`. Fails with: task set --append-description: expected 'First part.\n\nSecond part.\n\nSecond…' to be 'First part.\n\nSecond part.'; --if-version: exit 1 'version_conflict: stale version: expected 1, current is 2' although applied
- **Where:** packages/cli/src/context.ts:82-83 RETRY_STATUSES {0,502,503,504}, RETRIES 2, retry at :304; packages/shared/src/client/core.ts:185 idempotency-key only for POST; packages/master/src/api/register.ts:444 idempotencyContext only for POST
- **Expected:** context.ts call() doc: the key is "reused for the retries (network failures, 502–504), so a retry never runs twice"; SPEC §17.2.
- **Fix hint:** Send the key on every write and dedupe non-POST routes too, or do not auto-retry PATCH/PUT/DELETE on 0/502/504.
- **Evidence:** test log artifact `01M9VW72GVB83B8RAG0G8JJ870`
- **Verification:** Confirmed, priority lowered to P3: it needs the answer to be lost after the master committed the write (a socket reset or a proxy 502/504), rare on the direct master URL runs use, and only append_description and append_acceptance duplicate data (other PATCH/PUT calls are idempotent in effect; a retried DELETE exits 1 with 404). Corrections: the master dedupes only POST at api/register.ts:445. The docs promise "never runs twice" for POSTs only (context.ts:273-275, API.md:29), so the expected behaviour is the intent, not the literal contract. Retries on ECONNREFUSED (request never sent) can stay.
- **Duplicate check:** none open; VM-325 and VM-1772 (done) unrelated.

### VM-2006 · P3 · Inside a run a write with a long non-ASCII argument fails with HTTP 431: the call-context header exceeds the server's header limit

- **Finding / area / severity:** C4 · CLI / call-context header · P3
- **Symptom:** A run's task note, handoff, task add -d or memory add with about 1800+ CJK characters is refused before any route runs; the write is lost.
- **Repro:** `repro/cli-call-context-header-breaks-writes.test.ts`. Fails with: expected 'error: http_431: Request Header Fields Too Large' not to match /431|header/i; controls (same note outside a run, short note in a run) pass
- **Where:** packages/cli/src/context.ts:114-125 callContextHeader on every write in a run; packages/shared/src/api/call-context.ts:17,26 caps fields at 2000 characters, then URI-encodes the JSON (9 bytes per CJK character) past node's 16 KiB header limit
- **Expected:** call-context.ts doc (VM-1767): the header is only context for an owner_action card and never makes a write fail.
- **Fix hint:** Cap the header by encoded byte size (truncate fields by encoded length) or drop it when too large.
- **Evidence:** test log artifact `01M9VW73RDWFNKK6MC2WW5TRC1`
- **Verification:** Confirmed: needs roughly 1800+ CJK or emoji characters on one command line (9 bytes each after URI encoding, Node's default 16 KiB header limit, no maxHeaderSize on the master). Minor: the header also goes along on the command's GETs.
- **Duplicate check:** none open.

### VM-2007 · P3 · vibem approve-request --json prints a plain "approved by" line after the JSON on stdout once the owner approves

- **Finding / area / severity:** C5 · CLI / approve-request --json · P3
- **Symptom:** Scripts and agents parsing --json fail right after the approval they waited for.
- **Repro:** `repro/cli-approve-request-json-not-json.test.ts`. Fails with: SyntaxError: Unexpected non-whitespace character after JSON at position 903 (line 45 column 1)
- **Where:** packages/cli/src/commands/inbox.ts:194 waitForApproval uses ctx.out for the approved line (approve-request at :811)
- **Expected:** inbox.ts:183 doc: "Progress goes to stderr so --json output stays the item".
- **Fix hint:** Print the approved line to stderr, as waitForAnswers does.
- **Evidence:** test log artifact `01M9VW74BKKGZ95DQEW7TZQ2GC`
- **Verification:** Confirmed: it contradicts its own doc (inbox.ts:181-183, "--json output stays the item"). Agents check only the exit code (prompts/builder.ts:63), so scripts that parse --json break. Fix note: moving the line to stderr unconditionally changes the plain-text output too; print it to stderr only under --json, or through ctx.print.
- **Duplicate check:** none open.

### VM-2015 · P3 · Salvage provider tokens are never revoked when the master restarted between issuing them and run.salvaged

- **Finding / area / severity:** S4 · Restart / salvage tokens · P3
- **Symptom:** A write-capable machine-account token for the project's repos stays valid at the git provider (no expiry by default).
- **Repro:** `repro/restart-salvage-token-not-revoked.test.ts`. Fails with: expected [ Array(1) ] to include 'revoke alpha vibem-run-…-salvage'
- **Where:** packages/master/src/runs/salvage.ts:64 pending (in-memory Map); adopt (:84-110) issues vibem-run-<id>-salvage; onSalvaged (:129-141) revokes only through pending.get
- **Expected:** API.md run.salvaged and SPEC §3.3 (VM-155): on run.salvaged the master revokes the tokens.
- **Fix hint:** When pending has no entry, derive the slug and salvageTokenName(run.id) from the run row, as endGit does for a run's own tokens after a restart.
- **Evidence:** test log artifact `01M9VW7XMB9AY31PPMZXEQARZ5`
- **Verification:** Confirmed, P3 kept: needs a restart between the salvage secrets.request and run.salvaged; the token is repo-scoped and was only on the node. Token names are deterministic (salvage.ts:61; <name> and <name>-push, dispatch.ts:1208-1224), Gitea scoped tokens have no expiry (gitea.ts:270) and nothing sweeps machine-account tokens; endGit already falls back to the run row after a restart (dispatch.ts:1332-1335). No corrections.
- **Duplicate check:** none open.

### VM-2019 · P3 · A scheduled (or device-triggered) runbook starts its session in a paused project, while the project's start_run schedule is refused

- **Finding / area / severity:** P4 · Runbooks and schedules / pause · P3
- **Symptom:** Pausing a project does not stop its scheduled or device-triggered runbooks: they start sessions that spend provider limits and act on devices.
- **Repro:** `repro/pipe-scheduled-runbook-ignores-pause.test.ts`. Fails with: expected error /project_paused|is paused/, got "no nodes have joined this master" (passed the pause check; the start_run action gets "project shop is paused")
- **Where:** packages/master/src/runs/service.ts:699 start(): pause check only when !interactive && automaticStart(actor); runbook chats are interactive; schedules/service.ts:391 runbook action → runbooks/service.ts:173 run → startChat; runbook:<id> actors (device triggers) are not in automaticStart (:375)
- **Expected:** SPEC §3 (VM-939): paused stops the automatic starts — scheduler, OOM retries, schedules and automations get 409 project_paused.
- **Fix hint:** Refuse interactive starts in a paused project only for the automatic actors schedule:, automation: and runbook: (count runbook: as automatic). Do not refuse actor system: it starts controller sessions for follow-ups, guard-hold asks (app.ts:2858-2862) and wake-ups (app.ts:3910), which VM-939 keeps working while paused.
- **Evidence:** test log artifact `01M9VW80J8ECPNJQ4G8962CSJQ`
- **Verification:** Confirmed, priority lowered to P3: it needs a runbook with an automatic policy on a schedule or device trigger in a paused project; ask-first runbooks only raise a card. SPEC §3 lists schedules among the refused starts; VM-160/VM-939 exempted the owner's and controllers' own conversations. Related open spec question from the 12-13 hunt: pipeline agent steps (actor pipeline) in paused projects.
- **Duplicate check:** none open; VM-939 (done) is the feature.

### VM-2022 · P3 · The OOM retry takes the killed run's first task that is not done or cancelled, which can be a task it already reviewed and merged, not the task it was killed on

- **Finding / area / severity:** T2 · Runs / OOM retry · P3
- **Symptom:** The retry does not continue the killed task, hides merged-on-review work from every test session while queued/running, and a failed retry reopens that merged task (work redone).
- **Repro:** `repro/race-oom-retry-wrong-task.test.ts`. Fails with: retry task [ <T1 review> ] instead of [ <T2 in_progress> ]; test sessions told "ALP-1 is not merged yet: its run <retry> is still queued"; a failed retry sends T1 to ready
- **Where:** packages/master/src/runs/service.ts:3674-3679 startOomRetry (open = first task not done/cancelled); knock-on tasks/test-scope.ts:147 unmergedReview, tasks/release.ts:103 reopenUnmergedReview
- **Expected:** SPEC §4.7.1 (VM-322): the retry runs again with its first open task (salvage.ts:25 OPEN excludes review); VM-1603/1605; VM-1789.
- **Fix hint:** Skip tasks the killed run merged on review, as release.ts:121 and salvage do: dev and merge retries pick the task that was in progress at kill time (it is already released to ready when the retry starts, so remember it), test retries a review task.
- **Evidence:** test log artifact `01M9VW8GHD6FGZABDE25SJ176E`; live: none live (no run.oom_retry since 12-01)
- **Verification:** Confirmed, priority lowered to P3: it needs an OOM kill of a dev run after it merged a task on review (no run.oom_retry since 2026-12-01); the usual effect is delayed test work, and double work needs the retry to fail as well. SPEC.md:1367 'its first open task' dates from VM-322 (2026-12-02), when a failed run's review tasks were never merged; VM-1789 later carved merged review tasks out (release.ts:121) but this code was not updated. While the retry is active, unmergedReview reports the task as held by the queued retry (test-scope.ts:166-171), and a failed retry reopens it.
- **Duplicate check:** none open; VM-1274/1275 concern the reservation.

### VM-2024 · P3 · The scheduler's device/GPU task question skips the parallel overlap guard in projects without lanes

- **Finding / area / severity:** T4 · Scheduler / device-task starts · P3
- **Symptom:** A device task overlapping another run's in-progress task gets its own dev run beside it: conflicts and duplicate work.
- **Repro:** `repro/race-device-task-skips-overlap.test.ts`. Fails with: expected 'P-2' not to be 'P-2' (the same question with {lane: null} answers P-3)
- **Where:** packages/master/src/app.ts:3233-3237 deviceTask asks next(project, "dev", {}) when lane is undefined; scheduler/service.ts:610-613 withDeviceTask; tasks/service.ts:721-726 applies the guard only for context.lane === null
- **Expected:** VM-1644 (tasks/service.ts:719-720 comment): the main-stream question skips tasks linked to or overlapping a task in progress in another run.
- **Fix hint:** Pass {lane: null} for main-stream starts in projects without lanes (deviceTask, withDeviceTask).
- **Evidence:** test log artifact `01M9VW8HVJTK4T1S2EFP88Z0HG`
- **Verification:** Confirmed, P3 kept. Side effect of the fix: with lane: null, next() also filters out profiled tasks (tasks/service.ts:730-737), so profiled device tasks move to profileStarts; consistent with the main-stream question, but it needs a test.
- **Duplicate check:** none open.

### VM-2027 · P3 · The side-mode migration writes the built-in model rules into a project layer, so the owner's global model_policy.rules stop applying to that project

- **Finding / area / severity:** M3 · Config migration (VM-1840 side modes) · P3
- **Symptom:** A project whose own layer set modes.research|design provider, model or effort before VM-1840 gets a full rules array in its layer (the migrated rule plus the built-in rules). Arrays replace whole in the merge, so the global model_policy.rules stop applying to that project and later global edits never reach it; runs change model or effort only where the global rules differ from the built-in ones.
- **Repro:** `repro/migr-side-mode-rules-override-global.test.ts`. Fails with: read path: expected rules to include "ui work: more effort" (global rule); sweep stores [research rule, …4 built-in rules] in the project layer
- **Where:** packages/shared/src/config/merge.ts:1203 migrateSideModes, :1331 rules = [...newRules, ...(rules ?? DEFAULT_CONFIG.model_policy.rules)]; master config/migrate.ts sweepConfigLayers stores it
- **Expected:** merge.ts migrateConfigLayer doc and migrate.ts (VM-1601): each layer is read on its own so inheritance keeps its meaning; nothing is silently reinterpreted.
- **Fix hint:** For a non-global layer map the old model into that layer's models.research|design.<provider> row (VM-1957) instead of a rule, and never seed DEFAULT_CONFIG rules into a non-global layer. Also repair project layers the sweep already rewrote (rules = the migrated rule plus exactly the DEFAULT_CONFIG rules); otherwise the fix only helps future imports and reverts of old layers.
- **Evidence:** test log artifact `01M9VW8M6E5XC2XC2YKQEHVSD5`; live: live project layer has no model_policy.rules (not affected)
- **Verification:** Confirmed, priority lowered to P3: a one-time migration edge (only projects whose own layer set those keys before VM-1840 on 2026-12-13; upgraded installs already ran the sweep). Falling back to the built-in rules is deliberate for the global layer (merge.ts:1199, migrate.test.ts:800) but breaks 'each layer … is read on its own, so inheritance keeps its meaning' (merge.ts:1443-1444) for project layers; neither VM-1840 (DECISIONS.md:5256) nor VM-1957 (:5659) chooses it.
- **Duplicate check:** none open.

### VM-2028 · P3 · Imports do not migrate older archives: a pre-VM-1735 settings archive's run instructions are dropped silently, and older project keys lose to newer ones the dry run lists

- **Finding / area / severity:** M4 · Project and settings import of older archives · P3
- **Symptom:** A settings archive from before VM-1735 (taken 2026-12-11..14) imported now loses its global run instructions without a trace: the import result reports prompt_builder.extra as applied, patchGlobal's deprecatedKeys drops it and the answer that names it is discarded, so nothing is stored or noted. Importing an older project archive into an existing project keeps the project's workflow.* over the archive's parallel.* while the dry run lists the archived keys as changes. A project import of pre-VM-1735 instructions runs without them until the next master start, whose sweep drops them with a 7-day notice that carries the text.
- **Repro:** `repro/migr-import-old-rule-extras.test.ts` (the settings-import test; the project-import test shows the smaller gap under Verification), `repro/migr-import-into-old-keys-lose.test.ts`. Fails with: project import stores prompt_builder.dev.extra, rules.dev undefined; settings import reports prompt_builder.extra applied, global rules undefined; import into a project keeps workflow.mode direct over the archived parallel.dev_runs 3 (dry run listed it)
- **Where:** packages/master/src/projects/import.ts:932 stores the archived config verbatim; :386-389 deepMerge and the dry-run diff on raw old keys; config/settings-archive.ts:256 → config/service.ts:634 deprecatedKeys drops prompt_builder.extra without creating rules (template apply converts: template-service.ts:327 splitRuleExtras); config/settings-archive.ts:128-130 diffs raw keys (so the result lists prompt_builder.extra as applied) and :256 discards patchGlobal's answer that names the dropped key
- **Expected:** SPEC §17.16: the archive wins per key; older archives are supported (VM-1545); template-service.ts:327: pre-VM-1735 instructions become the project's rules.
- **Fix hint:** Normalize the archived config on every import path: run splitRuleExtras before migrateConfigLayer (which drops the instructions first) and store them with putRules as template apply does (template-service.ts:327), run migrateConfigLayer before the merge and the dry-run diff, and list conversions and dropped keys in the import notes.
- **Evidence:** test log artifact `01M9VW8QXJZN9XAWHDZG2W8P24`
- **Verification:** Partly confirmed, priority lowered to P3: only archives from a narrow window are affected (settings archives from VM-1543 to VM-1735, 2026-12-11..14; project archives from VM-23 to VM-1784/VM-1735). Holds for the settings import (lost silently) and for the import into an existing project (SPEC §17.16: the archive wins per key; the dry run, import.ts:396, says otherwise). Does not hold as 'silently lost' for a project import of instructions: a verifier probe showed the next start's sweep drops them with a 7-day notice carrying the full text and pointing to vibem rules set --mode dev, which is the stated intent for an old import (merge.ts:207-209); converting them to rules at import would still be better.
- **Duplicate check:** none open; VM-1545 (done) differs.

### VM-2032 · P3 · An account that runs out of credits turns exhausted without an inbox item for the owner

- **Finding / area / severity:** L4 · Accounts / credit exhaustion · P3
- **Symptom:** API-key accounts only (credits comes from billing_error or "credit balance" text). When another account of the provider is usable, the account leaves the rotation silently. With no other account, the owner gets "Runs cannot start in <project>" after 10 minutes beside a misleading low-urgency "Runs wait for <provider> usage limits" item, and nothing says a top-up is needed.
- **Repro:** `repro/limits-credits-exhausted-no-inbox-item.test.ts` (test "an account that ran out of credits raises an inbox item for the owner"; the other test is unconfirmed). Fails with: expected [] to have a length of 1 but got +0
- **Where:** packages/master/src/accounts/service.ts:1088 observe: reason credits → setState exhausted, no item
- **Expected:** SPEC §6.4: "Spend/credit exhaustion → account exhausted, inbox item".
- **Fix hint:** Raise one item per exhausted account naming the account and the provider message; clear it when usable again.
- **Evidence:** test log artifact `01M9VW8VHWPHY1BZF3QQ6VGJNZ`
- **Verification:** Confirmed: setState raises an item only for invalid (accounts/service.ts:1302-1304); the doctor reports exhausted only as a warning, and warnings raise no item (doctor/checks.ts:421-428, doctor/service.ts:233). It contradicts SPEC §6.4 "Spend/credit exhaustion -> account exhausted, inbox item". The impact was corrected in the verification pass (limitWaitOnly exempts only "limited until", scheduler/service.ts:1566-1576).
- **Duplicate check:** none open.

### VM-2038 · P3 · The direct-mode fallback test start ("verify instead") skips the direct-mode rules: a profiled dev run starts beside it and it ignores merges in flight

- **Finding / area / severity:** K4 · Scheduler / direct mode · P3
- **Symptom:** A profile dev run (VM-1912) runs beside a test session in direct mode; the test session starts on a merge_to the in-flight merges have not reached and rejects work it should verify (the VM-1141 path).
- **Repro:** `repro/sched-direct-profile-beside-test.test.ts`. Fails with: dev and test started together in direct mode; [ "test", "dev" ] includes "test" while merges of ended runs are in flight (VM-1141)
- **Where:** packages/master/src/scheduler/service.ts:1225 directStarts returns a test start while the chosen mode is dev; :399 the in-flight-merges filter checks mode merge|test only; :416-420 profile starts check mode dev and the running list, not the planned test start
- **Expected:** VM-1785 acceptance: dev → merge → test phases never overlap; SPEC §6.2/§17.35 "in direct a test pass runs alone"; VM-1141.
- **Fix hint:** Decide the effective mode before the filters, apply the merging check to every test start, and in direct mode skip profileStarts when a non-dev start is planned.
- **Evidence:** test log artifact `01M9VW8ZZ1RFKS288VBF6X7YNN`
- **Verification:** Confirmed, priority lowered to P3: it needs direct mode with no startable plain dev task (only profiled tasks ready, or every lane paused) plus review tasks and no active run. The same gap exists in the laneStarts fallback (scheduler/service.ts:1179-1180). With per-task merges on review, reviewed work is usually on merge_to already, so a VM-1141 rejection needs work merged only at run end.
- **Duplicate check:** none open.

### VM-2039 · P3 · Cron schedules break across DST: the repeated hour fires twice and a day-restricted midnight fire after a spring-forward day is lost

- **Finding / area / severity:** K5 · Schedules / cron across DST · P3
- **Symptom:** Twice a year schedules in the repeated hour run their start_run/create_task/runbook actions twice; midnight schedules restricted to the day after the change skip a week.
- **Repro:** `repro/sched-cron-dst.test.ts`. Fails with: 30 2 * * * Europe/Berlin fires at 00:30Z and 01:30Z on 2026-10-25; 0 0 * * 1 Europe/Berlin: expected '2027-03-28T22:00:00.000Z', got '2027-04-04T22:00:00.000Z'; New York 0 0 * * 1-5: expected 2027-03-15T04:00Z, got 2027-03-16T04:00Z; ScheduleService tick runs twice
- **Where:** packages/shared/src/config/cron.ts:152 nextCronTime steps absolute time; the next-local-midnight jump at :160 ((23-hour)*60+(60-minute) minutes) is an hour off on DST days; nothing tracks a fired wall-clock minute; master schedules/service.ts:253 tick
- **Expected:** SPEC §17.38 and cron.ts header: "A DST gap skips the missing minutes; a repeated hour fires once".
- **Fix hint:** Walk by local calendar date (next local midnight from the time zone) and only accept candidates whose local date-time is later than that of after.
- **Evidence:** test log artifact `01M9VW90P775T3805Y0P84HZZE`
- **Verification:** Confirmed, priority lowered to P3: each case happens once a year (one duplicate fire in the fall-back hour, one lost midnight fire after spring-forward); a nightly 02:xx start_run in Europe is a realistic victim. SPEC §17.38 and the cron.ts header say a repeated hour fires once. Corrections: only the 23-hour day breaks the midnight jump; a "later local date-time only" rule also silences */N schedules for the whole repeated hour, which matches the SPEC wording but should be stated.
- **Duplicate check:** none open.

### VM-2040 · P3 · A resumed kept session gets a new started_at and a second run.started: the direct dev phase clock restarts and a resumed test session ends its own pass

- **Finding / area / severity:** K6 · Kept sessions / cycles · P3
- **Symptom:** A dev phase that waited for a limit reset gets a fresh cycle.max_hours budget; a resumed test session closes its own cycle as tested and opens a new one.
- **Repro:** `repro/sched-resume-moves-phase-start.test.ts`. Fails with: the dev phase clock restarted at the resume: expected null not to be null; cycles [ "1:done", "2:testing" ] instead of [ "1:testing" ]
- **Where:** packages/master/src/runs/dispatch.ts:582-586 onStatus sets started_at on resume and :618 publishes run.started again; readers tasks/review-gate.ts:82 devPhaseStart, tasks/cycles.ts:203-208 cycleRunEvent
- **Expected:** SPEC §6.2 / VM-1723 (phase measured from its start); VM-1677 (the same run continued); precedent VM-1805 (fixed only in the stall monitor).
- **Fix hint:** Leave started_at alone (VM-1805 keeps it as the segment start; the deadline and the node timer count from it, tasks/deadline.ts:35-48). Give devPhaseStart the first start (a stamp written on the first run.started) and make cycleRunEvent skip a resume's run.started.
- **Evidence:** test log artifact `01M9VWBFQ2NETHGNSVPMBWPPYP`
- **Verification:** Confirmed, P3 kept. The test scope uses created_at (test-scope.ts:48), so the cycle part is bookkeeping only. The cycles location is cycles.ts:203-213.
- **Duplicate check:** none open; VM-1805 (done) same root, other reader.

### VM-2041 · P3 · Design variant placement-wait items: the start-up sweep resolves items of variants that still wait, and their fixes act on the retired design mode

- **Finding / area / severity:** K7 · Scheduler / design variant placement-wait items · P3
- **Symptom:** After a master restart the owner's item for a variant that still cannot be placed closes and comes back later; "Allow design runs" does not help and "Start now" starts a dev run that takes other work.
- **Repro:** `repro/sched-wait-sweep-side-items.test.ts`, `repro/sched-variant-wait-fixes-wrong-mode.test.ts`. Fails with: resolved placement-wait:<p>:design although the variant waits; allow adds [ "design" ] (expected [ "dev" ]); start { mode: "dev" } without task P-1
- **Where:** packages/master/src/scheduler/service.ts:585 settleWaits(false) in the work pass (:466/:535) before the side pass; app.ts:3375 resolves items not live; scheduler/placement-wait-fixes.ts:54 allowMode(node, parsed.mode), :62 configModeOf(parsed.mode) without task; labels from stream.mode in placement-wait.ts
- **Expected:** SchedulerOptions.placementWait: sweep resolves only episodes that ended while the master was down (VM-948); VM-1839/1840 variant runs are dev runs; placement-wait-fixes.ts header.
- **Fix hint:** Sweep after the side pass (or include side waits in live); map the side stream to its run mode (dev) and pass the variant task to start (update placement-wait.test.ts "allow adds the mode").
- **Evidence:** test log artifact `01M9VWBGR8GAJDXQR6GGTN29S8`
- **Verification:** Confirmed (both sub-claims), P3 kept. Correction: the repro builds the item from a single-node "dev runs not allowed" refusal, which in production is owner-fixable (scheduler/service.ts:1543, :1559), so noteWait returns early and the VM-770 side-stuck item covers it; the wrong "Allow design runs" option appears only when two or more nodes refuse for mixed reasons.
- **Duplicate check:** none open.

### VM-2042 · P3 · A lane paused on its own merge conflict resumes when a different conflict's merge lands

- **Finding / area / severity:** K8 · Lanes / merge conflict pause · P3
- **Symptom:** The lane starts its next dev run (and in an ordered lane with wait_for_merge its next task) while its own conflict is unresolved.
- **Repro:** `repro/sched-lane-pause-repointed-resumes-early.test.ts`. Fails with: the lane resumed with its own conflict M1 unresolved: expected null to be '01M86FZDWR…'
- **Where:** packages/master/src/lanes/service.ts:594-621 pauseForConflict overwrites paused.task_id with the newest merge task; :627-649 resumeMerged and :656 refresh check only that task
- **Expected:** SPEC §17.35 lanes (VM-480): a conflict pauses the lane until the branch of the run that worked on the merge task lands (likely bug: the SPEC is silent on a second unrelated conflict).
- **Fix hint:** Keep the set of pending merge tasks per lane and resume only when all landed or finished.
- **Evidence:** test log artifact `01M9VWBHZDMDWR6ZE6X68PYYVY`
- **Verification:** Confirmed, P3 kept. SPEC §17 lanes allow re-pointing only for a merge run's own re-conflict. Frequency: one merge run claims every ready merge task at dispatch (VM-327), so the early resume needs the second merge task to land in a different merge run than the first (the first already claimed by an active merge run, held or sent back).
- **Duplicate check:** none open.

## Unconfirmed suspicions (not filed)

These have a failing test, but the asserted behaviour may be what the spec chose. The log of their files is artifact
`01M9VVAP566J5NPYNEP4MNJRPC`.

- **`deployed:<KEY>@<pipeline>` fires on a deploy of a commit from before the merge**
  (`repro/pipe-deployed-followup-old-commit.test.ts`). A pipeline run that was triggered before the task was done, then
  waited for approval, its window or the queue, or a rerun of an old run, counts once it *starts* after done. The test
  fails, but SPEC §4.3 literally says "a deploy started after done", so this may be by design. It needs a spec decision:
  should the check be "deploys a commit that contains the merge"?
- **A re-run of a CI workflow run is never recorded** (`repro/pipe-ci-rerun-attempt-dropped.test.ts`).
  `CiWorkflowRuns.record` skips a run id it stored before, so the green second attempt of a red Nightly publishes no
  `git.workflow_run`, and `ci` triggers and `ci:` follow-ups never see it. VM-1421 says the result is "recorded once per
  host run", so this follows the documented rule. Whether re-run attempts should count is a product decision.
- **Parallel test sessions count review tasks a dev run already merged on review as claimed**
  (`repro/race-unclaimed-review-counts-dev-held.test.ts`). With long dev runs, a second test session never starts.
  The docstring of `unclaimedReview` counts dev holders on purpose.
- **`verify` checks only the as-of-start half of the `next` filter** (`repro/race-test-verify-unmerged-work.test.ts`).
  A review task whose work is not on merge_to yet is not offered by `vibem next`, but a direct verify marks it done.
  VM-1962 left the merge half out on purpose.
- **A run that ran out of credits is kept idle for a reset that never comes** (the second test of
  `repro/limits-credits-exhausted-no-inbox-item.test.ts`). Whether `keepOnLimit` should look at the limit reason is
  part of the VM-1677 design. The first test of the file, the missing inbox item, is a finding (L4).

From code reading only, with no repro:

- Git and merges: the `untrustedSources` check reads a window of 5000 events, so on a busy master an old untrusted
  push can fall out of it; the merge secret scan reads its gitleaks config from the run branch it scans; an untrusted
  run's commits can reach merge_to through a trusted run that merged that branch; push webhooks and the poller may
  report the same push twice; the run's commit count includes the review-sync merges.
- Restarts: pipeline scripts on nodes are orphaned after a master crash; reports the node queues while disconnected;
  runs in the `starting` state during a master restart; `expireHolds` does not run while the master is idle.
- Rights: the project check of inbox acknowledge; `GET /nodes` shows run rows of other projects to project tokens
  (API.md documents the field for `O C R` without a project filter, so this is a spec question); a project controller
  can create a pipeline with `approval: false` (VM-1721 already judged that controllers may create pipelines); the
  owner_action route matcher can pick the wrong operation for three paths (lookupTasks → getTask,
  updateAllNodePackages → updateNode, getNodeCa → getNode), but no refused operation is shadowed today, so it is latent.
- Migrations: history revert of an expired preset marker; revert of `limits.account_order`.
- Scheduler: schedules ignore the project time zone.
- CLI: it retries a 503 without backoff; `vibem run push` exits 0 when a repo reports `error` (API.md names no exit code
  for per-repo errors).

Sound on reading: owner confirmations (the VM-1035 path) and memory retention.

## Coverage

The reviewers' own coverage notes did not survive the first run's context limit. This table is rebuilt from the
findings, the repro files and that run's handoff.

| Area | Reviewed | Findings | Not proven or not reached |
|---|---|---|---|
| Races between parallel runs | claims (`checkClaim`, `task_ids`, select, idempotent start), test-session scope, OOM retry, steering holders, device-task question | T1, T2, T3, T4, R2 | data-layer claim CAS (VM-1510, backlog) |
| Restarts in the middle of a step | run-end merge, git grants, stop while the node is away, salvage tokens, kept-session expiry timer | S1, S2, S3, S4, L2 | pipeline node scripts, node-side queued reports, `starting` runs, `expireHolds` |
| Migrations of config and data | config history revert, project import, templates, settings archive, VM-1840 side modes, pre-VM-1735 archives | M1, M2, M3, M4 | expired preset marker, `limits.account_order` revert |
| Rights | controller session tokens, bulk task routes, events WebSocket, run actions on tasks other runs hold | R1, R2, R3, R4 | inbox acknowledge, `GET /nodes` rows, controller pipelines; confirmations sound |
| Git proxy and merges | per-task merge on each host kind, proxy force check and `ng` reports, review sync, held merges, conflict cleanup, merge triggers | G1–G7, C1, C3 | untrusted window, gitleaks config, webhook/poll dedupe, commit counts |
| Scheduler and cycles | kept runs in slot counts, pipeline step runs, cycle gate, direct-mode fallback, cron across DST, phase clock, variant waits, lane pauses | K1–K8 | project time zone of schedules |
| Limits and account rotation | kept-session resume checks and 36 h end, Codex windows, credits, reset parsing, node account locks | L1–L6 | credits × kept sessions (design) |
| Pipelines and follow-ups | ci trigger trust, approval cards, controller delivery, runbooks in paused projects, task trigger filter, merge trigger | P1–P5, G4 | deployed follow-up commit, CI re-run attempts (design) |
| CLI and node | HTTP retries, review sync, call-context header, `--json` output, the node's clone markers | C1–C5, N1 | 503 backoff, `run push` exit code |

## Recommendation

Fix the security P1s first: **VM-2016** (a fork pull request's CI run triggers a pipeline that runs the fork's code
with secrets), **VM-2011** (revoked tokens keep the live event stream) and **VM-2025** (config history revert bypasses
the password, explicit denies and the dangerous-grant confirmation). Next fix the P1s that lose or duplicate work:
**VM-2013** (a master restart drops git grants), **VM-2021** (stale claims) and **VM-2002** (research and design reviews
loop on the path guard).

Then fix the P2 clusters together, because they share code:
- Kept sessions: VM-2029, VM-2030, VM-2035 and VM-2036 (run lists shared with K1/K2), plus VM-2040.
- Per-task merges: VM-1995, VM-1997, VM-1998, VM-1999 and VM-2000.
- Restarts: VM-2012 and VM-2014.
- Rights: VM-2008, VM-2009 and VM-2010.
- Pipelines and follow-ups: VM-2017, VM-2018 and VM-2020.
- Account limits: VM-2031, VM-2033 and VM-2034.
- Imports and templates: VM-2026.
- The cycle gate: VM-2037.
- The CLI review sync: VM-2005.

Take the P3s by area. Several fixes change documented behaviour and need SPEC, API or DECISIONS updates under rule 8.
These are VM-2000 (VM-1704's premise), VM-2009 (the done gates), VM-2014 (the stop of an unreachable node), and
VM-2021 (`own = run.task_ids`).
