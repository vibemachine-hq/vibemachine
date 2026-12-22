# Core bug hunt, 22 December 2026 (VM-2222)

Status: **not finished**. The first run stopped early on the platform's context limit; the next run continues from here.
**6 findings are filed** (4 P1, 1 P2, 1 P3) as bug tasks in M30 with the label `bug-hunt`, **all in the backlog**: the
owner reviews the list before any of them becomes ready (decision of 2026-12-22). **33 more are proven by a failing test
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
| VM-2228 | P1 | rights / project isolation | A project controller can change another project's package list: with ?project=<own> the route guard checks the query, but the handler acts on the project in the body | `repro/rights-packages-query-project-bypass.test.ts` | `01MAEQGR16E7B6MDSAJ2WTVYGG` |
| VM-2229 | P1 | rights / terminals | An attached terminal (owner shell, root on a node) stays usable after its session signed out or its token was revoked | `repro/rights-terminal-survives-signout.test.ts` | `01MAEQGTKS10EB7CRF5EVSMPQW` |
| VM-2230 | P1 | pipelines / permissions / history | POST /history/revert on a pipeline skips the pipeline rules: the global controller can rewrite and re-enable the owner's global pipeline | `repro/integ-history-revert-pipeline-rights.test.ts (2 failing tests; control: the owner's revert passes)` | `01MAEQGTCJ8TAS09EZQ6N78QE7` |
| VM-2231 | P1 | Installer (macOS, Docker Compose) | install.sh on macOS: the documented curl \| sh stops after 'Pulling the images' with exit code 0 and starts nothing, because docker compose run reads the rest of the script | `repro/inst-macos-curl-pipe-install-stops.test.ts` | `01MAEQGTKYX5EE6CS7SRC5Q6XN` |
| VM-2226 | P2 | Chat follow-ups / controller delivery after a master restart | A due chat follow-up or progress card is lost when the sleeping controller session cannot wake (its node is not connected yet), e.g. at every master start | `repro/run-sleeping-session-followup-lost.test.ts` | `01MAEQ5Z2SCNC1PFJ8Z7NVWY13` |
| VM-2227 | P3 | Git webhooks and provider polling | A push the poller already reported is reported again when its webhook delivery arrives late: a merge pipeline deploys the same commit twice | `repro/lead-late-webhook-push-reported-twice.test.ts` | `01MAEQ68FKNCZETAHKWGEKBX5N` |

## Proven candidates (not filed yet)

Each has `candidates/<slug>.json` with every field of the task. The priority is the reviewer's.

| Candidate | Prio | Finding |
|---|---|---|
| `acct-codex-resume-usage-cumulative` | P2 | Every resumed Codex process counts all earlier turns of its thread again: turn.completed reports the thread total, the master adds it as one turn |
| `acct-login-check-403-api-key` | P2 | The periodic login check turns an API-key account invalid on HTTP 403, although only a 401 may do that |
| `acct-stale-auth-error-new-credential` | P2 | A refusal of the old credential marks the account invalid again after the owner stored a fresh one |
| `cli-failed-repo-exits-zero` | P2 | vibem run push exits 0 when the push of a repo failed; git webhooks install and registry test also report a failure with exit 0 |
| `cli-provision-exec-quoting` | P2 | vibem provision exec joins its words without quoting, so an argument with a space runs as a different root command |
| `cli-terminal-escapes` | P2 | vibem issue show and run log print outside text with raw terminal escape codes |
| `data-explicit-null-lost` | P2 | Settings switched off with an explicit null (scheduled backups, a lifted budget) are lost by a settings import and by a project template: the key is removed, so the default or the global value applies again |
| `data-import-into-config-no-history` | P2 | Importing an archive into an existing project overwrites its config and definition of done without a new version or history entry: the old settings cannot be brought back and a stale edit is accepted |
| `data-import-repo-pull-request-mode` | P2 | A project import drops each repo's pull request mode and issue sync: a kept repo arrives as `direct` with issue sync off, and no note says so |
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
| `acct-failed-session-proves-login` | P3 | A session that failed without reaching the provider counts as proof of the login (checked_at / last_ok_at) |
| `cli-account-login-wait-json` | P3 | vibem account login --wait --json prints a plain "Logged in" line after the JSON, so stdout is not JSON |
| `cli-empty-number-is-zero` | P3 | An empty value of a number option counts as 0: task set --attempts "" resets the count, and node set --max-runs "" uses the same parser |
| `cli-json-hides-failed-items` | P3 | With --json, node update-packages --wait and container prune --apply exit 0 although the work failed; without --json they exit 1 |
| `cli-milestone-check-note-dropped` | P3 | vibem milestone check --note is accepted as "same as -m" but the note is silently dropped |
| `cli-repeated-filter-last-wins` | P3 | Two --filter options on one field silently keep only the last: --filter status=ready --filter status=backlog lists backlog only |
| `data-revert-task-cycle` | P3 | Reverting a task to an older version can make two tasks depend on each other, or be each other's parent |
| `integ-health-old-failed-send-blocks-recovery` | P3 | A notification channel whose failed send was cleared by a passing Test stays degraded (then failing) after any later single failed check, although every following check passes |
| `rights-confirm-running-after-restart` | P3 | An approved call whose execution a master restart interrupts blocks that call for ever: every repeat answers "the owner already approved this call: the master executes it", nothing runs and the owner is never asked again |
| `run-pending-stop-drops-queued-exit` | P3 | A stop pending from a disconnect can end a run before its queued exit is read: the branch the node pushed is never merged |
| `sched-device-runbook-run-now-paused` | P3 | The owner's Run now on a device-triggered runbook's question is refused in a paused project (VM-2019 fixed only scheduled runbooks) |
| `sched-snooze-lost` | P3 | 'Ask again in 24 h' on a scheduled runbook's question is lost with the next config change or master restart: the question comes back at the next cron time, days later |

## Details

### VM-2228 · P1 · A project controller can change another project's package list: with ?project=<own> the route guard checks the query, but the handler acts on the project in the body

- **Open path or regression of:** VM-895
- **Impact:** A controller confined to one project adds packages to, or removes them from, `packages.project` of any other project. The control test without the query gets 403, so the isolation is meant to hold here.
- **How it happens:** 1. A `controller:<shop>` token (every project controller session has one). 2. It sends POST /api/v1/packages?project=shop with body {attrs, project: "blog"}. The route has no query schema, so the extra parameter is not refused. 3. The guard resolves the target from the query (its own project) and lets the call through. 4. The handler uses the body's project. The CLI never sends the query, so this takes a hand-made request (an agent with curl, or one steered by untrusted content).
- **Where:** packages/master/src/auth/authorize.ts:99 `resolveTarget()` (`?project=` wins over the body's project, also on routes that define no query) with packages/master/src/api/packages.ts:28 `listProject()` and :93, :96 (trust the guard and pass `body.project` on) → packages/master/src/packages/service.ts:949 `edit()`, :961 `config.patchProject()`, no caller check
- **Failing assertion:** AssertionError: expected { status: 200, …(1) } to deeply equal { status: 403, blog: [ 'ripgrep' ] } - Expected + Received   {     "blog": [       "ripgrep", +     "jq",     ], -   "status": 403, +   "status": 200,   } --- AssertionError: expected { status: 200, blog: [] } to deeply equal { status: 403, blog: [ 'ripgrep' ] } - Expected + Received   { -   "blog": [ -     "ripgrep", -   ], -   "status": 403, +   "blog": [], +   "status": 200,   }
- **Expected:** docs/API.md, scopes: a controller:<project> token reaching another project's object (path `:id`, `?project=`, body) is refused with 403; comment of `listProject` (VM-895): "Naming another project is refused by the route guard."
- **Fix hint:** In resolveTarget() check every project a request names (path, query, body) and refuse when one is not the caller's; besides, let listProject() compare the resolved project with grant.project. createSchedule, createPipeline and callIntegrationOp also take a project in the body and were not checked for the same hole.
- **Verification:** Confirmed in code, P1 kept (cross-project write). auth/authorize.ts:99 takes the query's project before the body's, POST /packages and /packages/remove declare no query and act on body.project, and packages/service.ts edit() checks no caller. The root cause is the guard, so other routes that name their project in the body may share it (leads in parts/notes/rights-notes.md: schedules, pipelines, integration ops); check them in the same fix.
- **Duplicate check:** grep -i 'package|tool list' in bugs-dec.txt and vibem task similar "project controller edits another project's package list" --all: closest VM-895 (the shared list without a project, done)

### VM-2229 · P1 · An attached terminal (owner shell, root on a node) stays usable after its session signed out or its token was revoked

- **Open path or regression of:** VM-2011
- **Impact:** Signing out a lost or shared device, or revoking a leaked owner token, does not take away its open shell: whoever holds it keeps a root-capable shell on the node or in a container for as long as the socket lives, while the UI and every REST call say the credential is dead. The owner has no sign that the shell is still held.
- **How it happens:** 1. The owner opens a terminal (Workbench, node or container shell) in a browser, or a client attaches with an owner token. 2. That login ends: "Sign out" of the session or of the others in Settings > Security, a password change, logout, a revoked or expired token. 3. GET /terminals/:id/attach checked the owner only at the WebSocket upgrade; the socket has no recheck on input, output or ping and is not in the list `onSessionsEnded` closes. Tested: DELETE /tokens/:id and logout. Token expiry, a password change and signing out other sessions follow from the code (no recheck anywhere), not from a test.
- **Where:** packages/master/src/api/terminals.ts:33-101 (`owner` preValidation runs once at the upgrade; `attach` never rechecks) and packages/master/src/terminals/service.ts (`attach().input`); nobody listens to `AuthService.onSessionsEnded` except packages/master/src/events/ws.ts:134
- **Failing assertion:** AssertionError: expected { closed: false, reachedShell: true } to deeply equal { closed: true, reachedShell: false } (owner token deleted with DELETE /tokens/:id: REST with it answers 401, the typed line still reaches the shell; the same after POST /auth/logout of the browser session)
- **Expected:** docs/DECISIONS.md VM-2011 ("a dead credential closes the stream with code 4401") and VM-2089 (a session sign-out ends its open sockets at once); docs/SPEC.md section 12: a signed-out session or a deleted token no longer has access.
- **Fix hint:** Move the recheck of events/ws.ts (`authenticated()` by token or session id, `onSessionsEnded`, a 30 s ping) into a shared helper and use it for the terminal attach socket (before each input frame and on the ping, close with 4401). The browser CDP proxy (`/browsers/:id/cdp`) and the preview WebSocket proxy (packages/master/src/api/preview.ts `ws`) check only at the upgrade in the same way (read, not tested) and should use it too.
- **Verification:** Confirmed in code, P1 kept. api/terminals.ts checks the owner once in preValidation of the upgrade; attach() never looks again, and only events/ws.ts listens to onSessionsEnded. VM-2011 was P1 for the read-only event stream; this one also accepts keystrokes.
- **Duplicate check:** grep -i 'terminal|sign.out|session.*revok|signed out|token.*revok' in bugs-dec.txt: VM-2011 and VM-2089 (events WebSocket only), VM-401 and VM-1296 (unrelated); vibem task show VM-2011, VM-2089: neither names terminals

### VM-2230 · P1 · POST /history/revert on a pipeline skips the pipeline rules: the global controller can rewrite and re-enable the owner's global pipeline

- **Open path or regression of:** VM-2025
- **Impact:** An agent can switch a global pipeline the owner disabled back on, with older steps, secrets and triggers, so the next trigger deploys with the owner's global secrets. Limit: only versions that existed can be restored, and `approval`/`runs_may_run` are not restored (documented in RESTORED). An explicit owner deny of `pipelines.edit` has no effect on this path.
- **How it happens:** 1. The owner has a global pipeline and changes or disables it (each write is a version). 2. The global controller calls `vibem history revert pipeline <id> <version>` (route scope O C, permission `tasks.history_revert`, which it has by default); HistoryService.resolve() only confines project controllers to their project. 3. apply() restores description, enabled, triggers, rules, vars, secrets, steps and rollback_steps of the old version. The same call by a project controller whose `pipelines.edit` the owner denied changes its project's pipeline. In both tests PATCH /pipelines/:id by the same token answers 403 just before.
- **Where:** packages/master/src/history/service.ts:363 (apply(), case 'pipeline': writes `repos.pipelines.update(id, values)` with no caller rule); route permission is only `tasks.history_revert` (packages/master/src/auth/permission-routes.ts:28), while PATCH goes through PipelineService.mayWrite (packages/master/src/pipelines/service.ts:143) and `pipelines.edit`
- **Failing assertion:** AssertionError: expected { status: 200, …(2) } to deeply equal { status: 403, …(2) } -   "enabled": false, "status": 403, "url": "https://app.example.com/new" +   "enabled": true, "status": 200, "url": "https://app.example.com/old" AssertionError: expected { status: 200, …(1) } to deeply equal { status: 403, …(1) }
- **Expected:** SPEC §17.45.6: "Global pipelines are owner-only"; a project controller edits its pipelines "when its permissions allow it (`pipelines.edit`)". Config reverts already follow the PATCH rules (VM-603, VM-2025).
- **Fix hint:** In HistoryService.revert/undo route a pipeline through the PipelineService's write rule (mayWrite with the caller) and check `pipelines.edit` for it, as restoreLayer does for config.
- **Verification:** Confirmed in code, P1 kept (authorization bypass). history/service.ts apply() writes repos.pipelines.update() for a pipeline without PipelineService.mayWrite(), which refuses global pipelines to everyone but the owner; the route only asks for tasks.history_revert. VM-2025 closed the same path for config layers only.
- **Duplicate check:** grep bugs-dec.txt and the earlier findings.md for revert: closest VM-2025 and VM-603 (config layers only). No vibem task similar search was run for this one

### VM-2231 · P1 · install.sh on macOS: the documented curl | sh stops after 'Pulling the images' with exit code 0 and starts nothing, because docker compose run reads the rest of the script

- **Impact:** The documented install on a Mac ends silently and successfully after the pull: .env and the compose files are written, the containers are never started, no URL and no setup code are printed, and scripts see exit 0. The same for a node's join line: it never joins, and its join token stays in .env. Running the line again does the same. Only downloading the script and running it as a file works, which is what CI does (scripts/install-macos-check.sh with a stub docker that does not read stdin), so CI does not see it.
- **How it happens:** 1. A Mac with Docker Desktop, OrbStack or Colima. 2. The one line of README / docs/INSTALL.md › macOS: `curl -fsSL …/install.sh | sh` (also `| sh -s -- --role node --master … --token …` from Nodes › Add node). 3. sh reads the script from the pipe piece by piece; `compose run` has `--interactive` on by default (-T only drops the TTY), so it forwards the shell's stdin, which is the unread rest of install.sh, to the container. 4. sh then reads end of file and leaves with status 0. Linux does not go through this line (the group is read with stat on the host; the chown step uses `run -d`, which does not attach).
- **Where:** install.sh:969 (macOS step: `sg="$(compose run --rm --no-deps -T --user 0:0 --entrypoint sh "$role" -c 'stat -c %g /var/run/docker.sock' …)"`, no </dev/null) and install.sh:521 compose()
- **Failing assertion:** AssertionError: expected { status: +0, started: false, …(1) } to match object { status: +0, started: true } - "started": true, + "started": false The control (the same install.sh run from a file with the same stubs) passes. Checked with the real client too: docker-compose 5.6.1 against a fake Docker API on a private unix socket creates the container with OpenStdin=true AttachStdin=true, and 400 script lines waiting on stdin are all gone after `compose run --rm --no-deps -T … -c 'stat …'` (0 left).
- **Expected:** docs/INSTALL.md › macOS and the acceptance of VM-2165 ("`curl … install.sh | sh` works on macOS"); install.sh's header gives the pipe as its usage.
- **Fix hint:** Give the call `</dev/null` (or `--interactive=false`), best in compose() and for every $DOCKER call; and wrap the script in `main() { …; }; main "$@"` so that sh has read all of it before anything runs (also covers a download cut half-way). Let install-macos-check.sh and install-macos.test.mjs run the script through a pipe with a stub docker that reads its stdin on `compose run`.
- **Verification:** Confirmed in code, P1 kept: the documented macOS install does nothing and reports success. install.sh:969 runs compose run -T without </dev/null while sh still reads the script from the same pipe. The repro uses a stand-in docker that reads stdin as compose run does by default (--interactive is on); not observed on a real Mac. Workaround: download install.sh and run it as a file.
- **Duplicate check:** grep -i 'install.sh|macos|stdin|pipe' in bugs-dec.txt; vibem task similar "install.sh macOS curl pipe stdin" --all: closest VM-2165 (the macOS installer itself, done; the owner's note there says it works, but the real-Docker check in its handoff ran the script from a file)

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

## Next run

1. `pnpm install --frozen-lockfile`, then `tools/setup.sh`.
2. File the proven candidates. For each: read the code behind it once more and try to refute it, set `title` (short) and
   `verification` in `candidates/<slug>.json`, then `node tools/file.mjs file <slug>` from the repo root. It attaches the
   test log, files the task as **backlog** and moves the candidate into `findings.json`.
3. Check these before filing: `run-pending-stop-drops-queued-exit` fails only when the test drives the dispatcher
   directly (with a real master and node agent the branch merged in 3 of 3 runs); `git-provider-refusal-taken-as-conflict`
   uses scripted provider answers; `node-relay-continuation-no-input` uses a stand-in CLI, not a container.
4. Continue the hunt from `parts/notes/`, first where nothing was reached: the master's node service, `workspace.ts` and
   the Docker socket proxy on the node, registry and MCP, kubernetes and portainer targets, webhooks and provider sync,
   placement and resources, the model catalog diffs (VM-2217, VM-2218).
5. `node tools/render.mjs` rebuilds `findings.md`. Prefer three or four reviewers at a time to ten: ten used up one
   run's context in 15 minutes.
