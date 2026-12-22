# Core bug hunt, 22 December 2026 (VM-2222)

Status: **not finished**. The first run stopped early on the platform's context limit; the next run continues from here.
**2 findings are filed** (0 P1, 1 P2, 1 P3) as bug tasks in M30 with the label `bug-hunt`, **all in the backlog**: the
owner reviews the list before any of them becomes ready (decision of 2026-12-22). **20 more are proven by a failing test
but not yet read a second time or filed** (table "Proven candidates"). No product code was changed.

## Method

- Tree: develop `7355a4834`. Ten reviewer agents, one area each, worked from `reviewer-brief.md`: accounts and limits,
  the node runtime, install and release scripts, the scheduler, the run lifecycle, git, pipelines and integrations,
  rights, config and data, the CLI with the node service. They were stopped after about 15 minutes of a planned two
  hours, so no area is covered completely.
- A candidate counts as proven only with a test in `repro/` that asserts the correct behaviour and fails on its own
  assertion; `tools/file.mjs check <slug>` runs it again and lists similar tasks.
- The reproduction tests of the last round (VM-1993) were run again on this tree: no fixed finding has come back in
  them. The ones that still fail are its unconfirmed suspicions and five tests whose setup the fixes made out of date.

## Findings

| Task | Prio | Area | Finding | Reproduction | Evidence |
|---|---|---|---|---|---|
| VM-2226 | P2 | Chat follow-ups / controller delivery after a master restart | A due chat follow-up or progress card is lost when the sleeping controller session cannot wake (its node is not connected yet), e.g. at every master start | `repro/run-sleeping-session-followup-lost.test.ts` | `01MAEQ5Z2SCNC1PFJ8Z7NVWY13` |
| VM-2227 | P3 | Git webhooks and provider polling | A push the poller already reported is reported again when its webhook delivery arrives late: a merge pipeline deploys the same commit twice | `repro/lead-late-webhook-push-reported-twice.test.ts` | `01MAEQ68FKNCZETAHKWGEKBX5N` |

## Proven candidates (not filed yet)

Each has `candidates/<slug>.json` with every field of the task. The priority is the reviewer's.

| Candidate | Prio | Finding |
|---|---|---|
| `inst-macos-curl-pipe-install-stops` | P1 | install.sh on macOS: the documented `curl … \| sh` stops after "Pulling the images" with exit code 0 and starts nothing, because `docker compose run` eats the rest of the script |
| `integ-history-revert-bypasses-pipeline-rules` | P1 | `POST /history/revert` on a pipeline skips the pipeline rules: the global controller rewrites and re-enables the owner's global pipeline, and a project controller with `pipelines.edit: deny` changes its project's pipeline |
| `rights-packages-query-project-bypass` | P1 | A project controller can change another project's package list: POST /packages and /packages/remove with `?project=<own>` pass the project guard and then act on the `project` in the body |
| `rights-terminal-survives-signout` | P1 | An attached terminal (owner shell, root on a node) stays usable after its session signed out or its API token was revoked: keystrokes still reach the shell and output still streams |
| `git-provider-refusal-taken-as-conflict` | P2 | A merge that GitHub, GitLab or Gitea refuses through its merge API (rulesets, required checks or reviews, branch protection) is not treated as refused: on GitHub it becomes a merge conflict and merge runs repeat, on GitLab and Gitea the unmerged task goes to test runs |
| `inst-rerun-resets-port` | P2 | Running install.sh again without --port moves a master installed on another port back to 3100: the port is not read back from .env, and the busy-port check is skipped because the master runs |
| `integ-health-item-never-resolved-with-scope-gap` | P2 | The "Integration X is failing" inbox item stays open for ever when the integration also lacks a role scope: recovery lands on `degraded`, and only `ok` resolves it |
| `integ-job-cancel-bypasses-global-pipeline-rule` | P2 | The global controller can still stop the owner's global pipeline run: `POST /jobs/:id/cancel` on the run's job skips the owner-only rule VM-1800 added to `/pipeline-runs/:id/cancel` |
| `integ-job-cancel-leaves-pipeline-run-queued` | P2 | Cancelling a waiting pipeline_run job on the Jobs page leaves its pipeline run `queued`; a `concurrency: skip` pipeline then skips every later trigger until the master restarts |
| `integ-secret-rename-breaks-pinned-pipeline-runs` | P2 | Renaming a vault secret makes every waiting pipeline run and every rerun of an earlier run fail with "secret <old name> not found" |
| `node-relay-continuation-no-input` | P2 | Steer messages queued after a Docker session's input closed are dropped when the node resumes the session: the stdin relay's end marker is still there, so the new process gets EOF |
| `rights-confirm-replay-drops-if-match` | P2 | A call the owner approves later is executed without its If-Match: it overwrites a change made between the request and the approval |
| `sched-delete-last-open-subtask` | P2 | Deleting the last open subtask never completes its parent: the finished container goes back to the dev queue as ordinary work |
| `sched-merge-status-cancelled-holds-review` | P2 | Cancelling a merge task by a status edit (vibem task set --status cancelled, PATCH status) keeps it as a dependency of the run's review tasks: no test run ever takes them and a rejected one is no dev work |
| `sched-owner-wait-dependency-deadlock` | P2 | A review task whose dependency waits for the owner (owner check, open approval) still counts as test work: direct mode deadlocks past cycle.max_hours, the review-queue limit pauses dev and pause-after-cycle never ends |
| `sched-recurring-pause-point-restart` | P2 | A recurring pause point pauses the project again after every master restart although its condition never stopped holding |
| `integ-health-old-failed-send-blocks-recovery` | P3 | A notification channel whose failed send was cleared by a passing Test stays degraded (then failing) after any later single failed check, although every following check passes |
| `rights-confirm-running-after-restart` | P3 | An approved call whose execution a master restart interrupts blocks that call for ever: every repeat answers "the owner already approved this call: the master executes it", nothing runs and the owner is never asked again |
| `sched-device-runbook-run-now-paused` | P3 | The owner's Run now on a device-triggered runbook's question is refused in a paused project (VM-2019 fixed only scheduled runbooks) |
| `sched-snooze-lost` | P3 | 'Ask again in 24 h' on a scheduled runbook's question is lost with the next config change or master restart: the question comes back at the next cron time, days later |

## Details

### VM-2226 · P2 · A due chat follow-up or progress card is lost when the sleeping controller session cannot wake (its node is not connected yet), e.g. at every master start

- **Open path or regression of:** VM-2018
- **Impact:** The controller never gets the instruction it asked to be woken with (check the deploy, tell the owner, continue the chain) and the chat card says fired/answered: silent lost work, on every master restart that crosses a due follow-up. Single-node installations hit it every time.
- **How it happens:** 1. A controller (project or global) registers `vibem chat follow-up --when task_done/time/run_ended/...` or posts a progress card, answers, and goes to sleep (idle) as it always does between messages. 2. The master restarts (every update/deploy). What it waited for becomes true while the master is down, or in the seconds before the node agent has reconnected. 3. app.ready(): startFollowUps() and sweepProgress() run at once, no node channel is up yet. 4. checkFollowUp() marks the request answered, deliver() sees an open (idle) session and calls controllerInput -> input -> wakeBlocker 'its node pi is not connected' -> wakeElsewhere -> no other node can take a fresh session -> 409 resume_blocked -> caught and logged. The same happens at any other time while the node of the sleeping session is briefly away (node update) on an installation where no other node/account can take it. Chats (mode chat) lose theirs the same way.
- **Where:** packages/master/src/app.ts:6286-6296 (ChatRequests `deliver`: `if (sessionOpen(run)) return runs.controllerInput(...)` returns before `hold_if_unavailable` is set); packages/master/src/runs/service.ts:2133-2137 input() -> 3758-3786 wakeElsewhere() throws 409 resume_blocked; packages/master/src/runs/chat-requests.ts checkFollowUp()/finishProgress() store `answered` first and only log the failed delivery; app.ts:6349-6358 the onReady sweeps run before any node has reconnected
- **Failing assertion:** AssertionError: follow-up of a sleeping session: expected { state: 'answered', reachedOrHeld: false, logged: ["the session can't wake: its node pi is not connected, and a new session can't start (no node can take the run: pi: not connected); it stays asleep"] } to deeply equal { state: 'answered', reachedOrHeld: true, logged: [] }; progress card: held 0 instead of 1. The control test (same follow-up, ended session) passes: VM-2018 holds it.
- **Expected:** SPEC §4.3 follow-ups and DECISIONS 2026-12-15 (VM-2018): messages nobody sends again are held in controller_pending 'when the controller cannot take them now: its session is queued or starting or a fresh session is refused (a 409/503 such as no node)' and go in once a controller session runs; VM-1002: the master delivers the instruction to the session.
- **Fix hint:** For actor system and a controller session, deliver through controllerSay/controllerSend with hold_if_unavailable (chat = run.chat_id) also when the session is open, instead of controllerInput; and let the queue retry when a node connects (now only run.started, an account change or the 15 min timer). Chats have no queue: keep the follow-up pending (or retry undelivered ones by delivered_to = null) until it reached the session.
- **Verification:** Confirmed, P2 kept. app.ts deliver() returns runs.controllerInput() for any open session (idle included) before hold_if_unavailable is set, so only ended sessions get the VM-2018 queue; startFollowUps() and sweepProgress() run in onReady, before any node channel is up, and the request is already stored as answered when the delivery fails.
- **Duplicate check:** grep follow-up in bugs-dec.txt; vibem task similar: closest VM-2018 (done, fixes only the ended-session branch; its verification note even names 'the onReady sweep after a master restart before nodes reconnect'), VM-2045 (diagnoses), VM-959 (waking elsewhere).

### VM-2227 · P3 · A push the poller already reported is reported again when its webhook delivery arrives late: a merge pipeline deploys the same commit twice

- **Impact:** Every pipeline with a merge trigger on that branch, and every automation on repo.pushed, runs twice for one push. Rare: it needs a delivery that is later than a poll pass.
- **How it happens:** 1. An integration polls: events=poll with webhooks installed too, or events=auto and the project had no delivery in the last 24 h (after a quiet day, or after a master restart, because the last delivery is kept in memory). 2. Somebody pushes to merge_to; the next pass publishes repo.pushed (via poll). 3. The git server's delivery for the same push arrives after that pass: delayed, retried after a failure, or inside the 5 s settle wait of the webhook. 4. GitWebhooks.pushed publishes a second repo.pushed; its delivery id is new, so the duplicate check of VM-1273 does not apply.
- **Where:** packages/master/src/webhooks/git.ts:658 GitWebhooks.pushed (checks only ownMergeShas); the check exists on the other side: packages/master/src/integrations/git-poll.ts:812 IntegrationPoller.reported
- **Failing assertion:** AssertionError: one push, one repo.pushed: expected [ 'main@b', 'main@b' ] to deeply equal [ 'main@b' ]. The control (webhook first, then the poll) passes.
- **Expected:** One push is one repo.pushed: the poller skips pushes a webhook already reported (SPEC §17.44.3 Events, VM-859), and VM-1273 states why a repeated push event is wrong (tag and merge pipelines would deploy twice).
- **Fix hint:** Move IntegrationPoller.reported() next to publishRefUpdates in git/ref-events.ts and call it in GitWebhooks.pushed too (latest repo.pushed of that repo and branch within 24 h already has this head).
- **Verification:** Confirmed with the real poller and webhook handler, P3: it needs a delivery later than a poll pass. Was an unconfirmed suspicion of VM-1993.
- **Duplicate check:** grep twice/repo.pushed/webhook in the December bugs; closest VM-1273 (a redelivery with the same delivery id, done) and VM-1288 (force-push back, done)

## Unconfirmed leads (not filed)

The reviewers' leads, from reading only, are kept per area with what they found sound and what they did not reach:
`parts/notes/<area>-notes.md`. The next run starts there.

## The unconfirmed suspicions of VM-1993, one by one

| Suspicion | Verdict |
|---|---|
| Push webhooks and the poller may report the same push twice | **Confirmed** in one direction (poll first, webhook later): VM-2227 |
| `deployed:<KEY>@<pipeline>` fires on a deploy of an older commit | Dropped: SPEC §4.3 defines it as "a run of the pipeline that started after the task was done" (VM-991). `deployed:<KEY>` without a pipeline does check the commit (VM-1954) |
| A re-run of a CI workflow run is never recorded | Dropped as a defect: VM-1421 records a host run once, by design. Whether a green re-run of a red Nightly should count is a product decision |
| Parallel test sessions count review tasks a running dev run already merged as claimed | Dropped: the docstring of `unclaimedReview` counts dev holders on purpose |
| `verify` checks only the as-of-start half of the `next` filter | Dropped: VM-1962 left the merge half out on purpose |
| A run that ran out of credits is kept for a reset that never comes | Dropped: the kept session moves to another usable account, resumes after a top-up, or ends after 36 h (VM-2030); VM-2032 now tells the owner |
| `untrustedSources` reads a window of 5000 events | Dropped: the query filters by run id in ascending order, and a run makes tens of events |
| The merge secret scan reads its rule file from the branch it scans | Dropped: SPEC §6.5 accepts the branch tip's `.gitleaksignore` and inline markers, so a branch can already allow a finding, and the owner sees the scan result |
| An untrusted run's commits reach `merge_to` through a trusted run that merged its branch | Dropped: no platform path does this; it needs an agent that merges another run's branch by hand |
| The run's commit count includes the review-sync merges | Not checked further: cosmetic |
| Guard holds do not expire while the master is idle | Dropped: `expireHolds` runs on the wake-up timer (30 s), whether or not anything else happens |
| Inbox acknowledge does not check the project | Dropped: the route loads the item with the caller's grant |
| `GET /nodes` shows run rows of other projects | Unchanged: API.md documents the field, a spec question |
| A project controller can create a pipeline with `approval: false` | Unchanged: judged allowed by VM-1721 |
| The owner_action route matcher picks the wrong operation for three paths | Still latent: checked against all 491 routes, the same three (`lookupTasks`, `updateAllNodePackages`, `getNodeCa`), none of them a refused operation |
| History revert of an expired preset marker | Dropped: SPEC says a revert never turns a danger switch on, not even the owner's (403) |
| Revert of `limits.account_order` | Dropped: a retired key; `restoreLayer` runs the same retired-key mapping as a patch and names it in the answer |
| Schedules ignore the project time zone | Dropped: `schedule.timezone` is the owner's time zone; SPEC §17.24 and §8 name no project zone for schedules |
| Pipeline agent steps start in a paused project (VM-1721) | Dropped: SPEC §4.1 lists the starts a pause stops (scheduler, OOM retries, schedules, automations, scheduled runbooks) and says everything else works |

## Coverage

Every area was started and none was finished. What was read, found sound and not reached is in `parts/notes/`.
The VM-1993 suspicions are settled (table above).
