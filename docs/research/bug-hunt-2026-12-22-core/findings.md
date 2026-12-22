# Core bug hunt, 22 December 2026 (VM-2222)

Status: **not finished**. The first run stopped early on the platform's context limit; the next run continues from here.
**24 findings are filed** (6 P1, 17 P2, 1 P3) as bug tasks in M30 with the label `bug-hunt`, **all in the backlog**: the
owner reviews the list before any of them becomes ready (decision of 2026-12-22). **69 more are proven by a failing test
but not yet read a second time or filed** (table "Proven candidates"). No product code was changed.

## Method

- Tree: develop `7355a4834`. Ten reviewer agents, one area each, worked from `reviewer-brief.md`: accounts and limits,
  the node runtime, install and release scripts, the scheduler, the run lifecycle, git, pipelines and integrations,
  rights, config and data, the CLI with the node service. They were stopped after at most 14 minutes of a planned
  two hours, so no area is covered completely.
- A candidate counts as proven only with a test in `repro/` that asserts the correct behaviour and fails on its own
  assertion; `tools/file.mjs check <slug>` runs it again and lists similar tasks.
- The reproduction tests of the last round (VM-1993) were run again on this tree: no fixed finding has come back in
  them. The ones that still fail are its unconfirmed suspicions and five tests whose setup the fixes made out of date.

## Findings

| Task | Prio | Area | Finding | Reproduction | Evidence |
|---|---|---|---|---|---|
| VM-2228 | P1 | security | Security finding, details only in the task until it is fixed | attached to the task | in the task |
| VM-2229 | P1 | security | Security finding, details only in the task until it is fixed | attached to the task | in the task |
| VM-2230 | P1 | security | Security finding, details only in the task until it is fixed | attached to the task | in the task |
| VM-2231 | P1 | Installer (macOS, Docker Compose) | install.sh on macOS: the documented curl \| sh stops after 'Pulling the images' with exit code 0 and starts nothing, because docker compose run reads the rest of the script | `repro/inst-macos-curl-pipe-install-stops.test.ts` | `01MAEQGTKYX5EE6CS7SRC5Q6XN` |
| VM-2254 | P1 | security | Security finding, details only in the task until it is fixed | attached to the task | in the task |
| VM-2255 | P1 | security | Security finding, details only in the task until it is fixed | attached to the task | in the task |
| VM-2226 | P2 | Chat follow-ups / controller delivery after a master restart | A due chat follow-up or progress card is lost when the sleeping controller session cannot wake (its node is not connected yet), e.g. at every master start | `repro/run-sleeping-session-followup-lost.test.ts` | `01MAEQ5Z2SCNC1PFJ8Z7NVWY13` |
| VM-2237 | P2 | cli | vibem run push exits 0 although a repo's push was refused; eleven more commands (git sync, node gc, registry cleanup and others) also hide a failure from the exit code | `repro/cli-failed-repo-exits-zero.test.ts`<br>`repro/cli-json-hides-failed-items.test.ts` | `01MAET2M7B629PSCN45QD1XFJX` |
| VM-2238 | P2 | Installer (Docker Compose) | Running install.sh again without --port moves a master from its own port back to 3100, so joined nodes, webhooks and bookmarks no longer reach it | `repro/inst-rerun-resets-port.test.ts` | `01MAET2M68AE6S228FNJTBYCX8` |
| VM-2239 | P2 | node / work sessions (background hold) | A session waiting for its background subagents is stopped after 10 minutes, with their work, when it also left a background command running | `repro/node-hold-stops-running-subagents.test.ts` | `01MAET2M4GFRJQRWSG52CHGZZD` |
| VM-2240 | P2 | security | Security finding, details only in the task until it is fixed | attached to the task | in the task |
| VM-2241 | P2 | Tasks / merge tasks | Cancelling a merge task by editing its status leaves the run's finished tasks waiting for it: no test run takes them, and a rejected one is no dev work | `repro/sched-merge-status-cancelled-holds-review.test.ts` | `01MAETJEMHQS0QXHDGZ7NNQCHX` |
| VM-2242 | P2 | Tasks / parent tasks | Deleting the last open subtask does not complete its parent: the finished parent goes back to the dev queue and a dev run is spent on it | `repro/sched-delete-last-open-subtask.test.ts` | `01MAETJF0PYEADMJFF2QDX8KKB` |
| VM-2243 | P2 | Work cycle / dev gate / pause after cycle | Tasks in review behind a task that waits for the owner count as test work: direct mode can stand still, and a pause after cycle cannot finish, until the owner answers | `repro/sched-owner-wait-dependency-deadlock.test.ts` | `01MAETJEX37NP7CHAYQJ12KHE8` |
| VM-2244 | P2 | Pause points | A recurring pause point pauses the project again after every master restart although its condition held all along | `repro/sched-recurring-pause-point-restart.test.ts` | `01MAETJSFNX9EN6XY4BSC9DGHF` |
| VM-2245 | P2 | config, migrations, stored data, import and export | A project import drops each repo's pull request mode and issue sync: work that needed a pull request is then merged directly, and no note says so | `repro/data-import-repo-pull-request-mode.test.ts` | `01MAETPC2JCVMKAEF4GW1MSG71` |
| VM-2246 | P2 | config, migrations, stored data, import and export | A setting switched off or set to "no limit" is lost by a settings import, a project template and config sync: the default or the global value applies again | `repro/data-explicit-null-lost.test.ts` | `01MAETPCE82EGJ4VDVTX3CYJ33` |
| VM-2247 | P2 | security | Security finding, details only in the task until it is fixed | attached to the task | in the task |
| VM-2248 | P2 | config, migrations, stored data, import and export | A project import writes settings and old versions past the version history: a later revert or undo wipes the imported settings or turns the project into the archived one | `repro/data-import-history-versions.test.ts`<br>`repro/data-import-into-config-no-history.test.ts` | `01MAETPCPGK0D93ET0J96JNJ5A` |
| VM-2249 | P2 | AI accounts, models, limits and usage | After the owner stores a fresh credential, a session still running with the old one marks the account invalid again and asks for another re-login | `repro/acct-stale-auth-error-new-credential.test.ts` | `01MAETS5XQEK5RPX32X8FXX66M` |
| VM-2250 | P2 | git providers / run-end merges | A merge that GitHub refuses by branch protection is taken for a merge conflict, and merge runs repeat for nothing; on GitLab and Gitea the unmerged task goes to test runs | `repro/git-provider-refusal-taken-as-conflict.test.ts` | `01MAETS64KXBZ0Y4AB6P7VQR2E` |
| VM-2251 | P2 | node agent run runtime (stdin relay, steer continuation) | A steer message queued after a Docker session's input closed never reaches the agent when the node resumes the session; the run still ends as succeeded | `repro/node-relay-continuation-no-input.test.ts` | `01MAETS6ACE5SD7A7R6XWMWGRQ` |
| VM-2252 | P2 | AI accounts, models, limits and usage | Each resumed Codex session counts all its earlier turns again: token usage grows far beyond what was spent, and a Codex controller is restarted with a summary much too early | `repro/acct-codex-resume-usage-cumulative.test.ts` | `01MAETS6A7P8F326PEDJV72C2N` |
| VM-2227 | P3 | Git webhooks and provider polling | A push the poller already reported is reported again when its webhook delivery arrives late: a merge pipeline deploys the same commit twice | `repro/lead-late-webhook-push-reported-twice.test.ts` | `01MAEQ68FKNCZETAHKWGEKBX5N` |

## Candidates not filed yet

69 candidates wait for their second read or for filing (artifacts of VM-2222).

## Details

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

### VM-2237 · P2 · vibem run push exits 0 although a repo's push was refused; eleven more commands (git sync, node gc, registry cleanup and others) also hide a failure from the exit code

- **Impact:** A run that saves its work with `vibem run push && ...` goes on as if it were pushed. The node pushes again at the end of the run, so the work is lost only if the run or its node dies before that. A nightly script around `vibem admin db integrity`, `git sync` or `registry cleanup` reports success although the database is damaged or items failed. The printed text or JSON names the failure in every command but one (registry cleanup --wait does not list what it could not delete), so a reader can notice; a script cannot.
- **How it happens:** The master answers these calls with success and one result per item; a refused push is an item with the status "error". The commands print the items and end without looking at them, so the exit code is 0. Each command works out its exit code by hand. Two of them get it right in plain text and lose it with --json, because the check sits in the code that prints the text.
- **Where:** packages/cli/src/commands/: runs.ts:1143 (run push); admin.ts:1070 (git sync) and 1085 (git webhooks install); nodes.ts:868 (node gc --apply), 913 (registry test) and 954 (registry cleanup --wait); provisions.ts:406 (probe rm --undo); project-config-sync.ts:29 (project config-sync --now); system.ts:119 (system update check); dbmaint.ts:137 (admin db integrity). Only with --json: nodes.ts:195 followPackageJobs (node update-packages --wait) and ops.ts:432 (container prune --apply)
- **Failing assertion:** All 13 failing tests: AssertionError: expected +0 to be 1. run push (plain and --json), the nine commands of the table, node update-packages --wait --json, container prune --apply --json. The three controls pass: a push that worked exits 0, and the last two commands exit 1 without --json.
- **Expected:** docs/API.md:41: "Exit codes: 0 ok, 1 error from the master or network". For task bulk the document says "exit 1 when an op failed" (API.md:405), and repo test, git provider test, integration test and doctor behave that way. --json changes the output, not the exit code.
- **Fix hint:** Return 1 when an item failed (status error or failed, a verdict other than ok, failed entries in a job's result), worked out before anything is printed, so --json gives the same code. One small shared helper keeps the next command from forgetting it. registry cleanup --wait should also list what it could not delete. Leave alone what is intended: account check and account refresh with --json (code comments, VM-2209), tool update with one failed set (packages/node/src/tools.ts), task review when the task is in review but its merge did not work (review-sync.ts), lists that show an unreachable node. By reading only, not judged: task pre-gate prints the state of the merges it started and exits 0 whatever it is.
- **Verification:** I read each command, the route or job behind it and how a failure looks there, and searched all CLI commands for answers that carry failed items. Twelve commands are tested: each test first sees the failure in the output (registry cleanup prints none) and then fails on the exit code only. I tried the objection that exit 0 is intended: the API document and four sister commands say otherwise, and the places where a comment or an earlier task makes it deliberate are left out. The candidate cli-json-hides-failed-items had the same cause and the same fix and is merged into this one.
- **Duplicate check:** grep of /tmp/hunt/bugs-dec.txt and `vibem task similar --all`: "run push", "exit", "run push exits 0 when push failed", "json", "prune", "CLI --json exit code failed job"; none. VM-131 (doctor --node exits 0) is another command, done. The former candidate cli-json-hides-failed-items is part of this one.

### VM-2238 · P2 · Running install.sh again without --port moves a master from its own port back to 3100, so joined nodes, webhooks and bookmarks no longer reach it

- **Impact:** The master comes back on port 3100. Joined nodes, webhooks and bookmarks still point at the old port until the owner notices and runs it again with --port. When another service holds 3100, a usual reason for --port, the installer does not notice, rewrites .env and starts the container on the busy port; that Docker then refuses it is by reading, the test uses a stand-in for Docker. A registry mirror and an extra compose file are lost the same way (tested), an own run image and --from-source too (by reading).
- **How it happens:** 1. A master was installed with `--port 3107`. 2. install.sh runs again as the documentation describes it, without the port: to repair, to move to another `--version`, or with `--host` after an address change. 3. .env is written anew from the options' defaults. `--update` is not affected: it passes the port itself (install.sh:566).
- **Where:** install.sh:83 (3100 is the option's default), 906-908 (.env is written from it), 717 (the check for a busy port is skipped while the master runs), 797 (the dry run prints it); the address next to it is read back from the old .env (line 874)
- **Failing assertion:** Five tests: a plain re-run and a re-run with a new --host write port 3100 instead of 3107; the dry run names http://192.0.2.10:3100; --port 3100, held by another service, is written to .env instead of refused; the registry and the extra compose file of the first install are gone from .env. (control: a re-run that repeats --port keeps everything, passes)
- **Expected:** docs/INSTALL.md:36: "Re-running it is safe: `.env` (lines below its marker are yours) and the data are kept, so it also repairs or moves an install to another `--version`"; line 91 tells the owner to run it again after an address change. The dry run says "a re-run keeps .env and the data". The native installer states the rule: "an upgrade keeps the installed one whatever --port says".
- **Fix hint:** Leave the port empty by default; for a master take --port, else the port in .env, else 3100, before the port check and the dry run. Check for a busy port also when the new port differs from the running master's. Read the registry, the run image, the extra compose file and --from-source back the same way, as --update does.
- **Verification:** I read install.sh from the options to the start of the containers and compared it with its --update branch and with the native installer; both keep the port. The test runs the real script with stand-ins for docker and ss, and only the port differs from the control. I looked for a hint that the port must be repeated: the documentation, the script's header and its own dry run say the opposite. New tests cover the dry run, a busy port, and the registry and extra compose file.
- **Duplicate check:** grep -i 'install.sh|re-run|port' in bugs-dec.txt; vibem task similar "install.sh re-run port" --all: closest VM-1332 (the installer) and VM-1396 (LAN address), both different

### VM-2239 · P2 · A session waiting for its background subagents is stopped after 10 minutes, with their work, when it also left a background command running

- **Open path or regression of:** VM-1501
- **Impact:** The run ends as finished while its subagents are still working: their edits and findings are lost, and the turn that would have collected them never starts. It happens in every run that waits for subagents longer than 10 minutes next to one forgotten or long background command.
- **How it happens:** An unattended run starts subagents (they run in the background by default), also starts a command with `run_in_background` (a dev server, a test watcher, a long suite) and ends its turn to wait for the subagents' notifications. 10 minutes later (`BACKGROUND_HOLD_MINUTES`) the hold timer finds one subagent and one command, takes the branch for plain commands and stops the container.
- **Where:** packages/node/src/runs.ts:2955-2977, the `expire` timer of the hold after a result: it re-arms only when `agents > 0 && agents === jobs`. The sibling timer after the final result, `stopLeftover` (runs.ts:3107), waits whenever `agents > 0`.
- **Failing assertion:** AssertionError: expected [ Array(1) ] to deeply equal [] (received "stopping the session and its background processes"; the subagent is still running)
- **Expected:** While a background subagent runs, the session is held for another period, whatever else is open (the intent stated in the code comment of VM-1501 at the hold timer: "Background subagents report their end and wake the session: hold on for them"); only the run's time limit bounds it. Plain background commands alone still end the hold after 10 minutes (VM-338, VM-596).
- **Fix hint:** Test `agents > 0` instead of `agents > 0 && agents === jobs` in the hold timer, as `stopLeftover` does. When the last subagent has reported, the usual 10 minutes for the remaining command apply.
- **Verification:** Found and checked by the lead of the second run while reading how this run waits for its own reviewers. The two controls pass: with only a subagent open the session is held, and a background command started by the subagent itself does not end the hold. Only a command of the session itself does. The sibling timer after the final result waits for subagents in the same situation, so stopping here is not a rule but an oversight.
- **Duplicate check:** vibem task similar and the December bug list: VM-338, VM-596, VM-966 and VM-1501 (all done) cover commands alone or subagents alone, none the mix

### VM-2241 · P2 · Cancelling a merge task by editing its status leaves the run's finished tasks waiting for it: no test run takes them, and a rejected one is no dev work

- **Open path or regression of:** VM-661
- **Impact:** The run's finished tasks stay in review and no test run can take them. After a reject they are no dev work either. The owner has to find the reason and edit the dependencies by hand. In direct mode the stuck task also keeps counting as test work. A smaller effect of the same gap: a task cancelled by a status edit stays listed in its work cycle.
- **How it happens:** 1. The branch of a dev run needs a merge task: after a conflict, after a salvage, or filed by hand. The run's tasks in review then wait for that merge task. 2. The owner or a controller cancels the merge task by editing its status, for example because the branch was merged by hand: `vibem task set <KEY> --status cancelled`, the API, or the controller's task tool. The web UI uses the cancel action and is not affected. 3. The edit skips the step that takes the cancelled task out of the others' dependencies. A cancelled merge task never counts as met, so they wait for good.
- **Where:** packages/master/src/tasks/service.ts:2016 (setStatus); the cancel action does the missing steps at :2656 (releaseCancelledMerge) and :2614 (cycleMoved)
- **Failing assertion:** AssertionError: expected { next: null, …(1) } to deeply equal { next: 'SHO-1', reason: undefined }, reason "no actionable test task: SHO-1 waits for SHO-2 (cancelled)", and after a reject "no actionable dev task: SHO-1 waits for SHO-2 (cancelled)". Also: the stuck task still counts as test work, and a dev task cancelled by a status edit keeps cycle_seq 1. The same tests with the cancel action pass.
- **Expected:** SPEC §6.5 (VM-661): cancelling such a merge task "drops it from those tasks' `depends_on` again". SPEC §4.3 (VM-344): after a status edit "the status bookkeeping follows the target". SPEC §6.2 (VM-1607): a cancelled task leaves the filling work cycle.
- **Fix hint:** Use one shared function for the follow-up steps of status edits and status actions: release a cancelled merge task, update the work cycle, settle the parent, release waiters. At the least, call the first two in the status edit.
- **Verification:** Read both paths side by side and ran the repro on the real task service: with the cancel action everything passes, with the status edit four tests fail. Looked for another way out: the dependency counts as met only when another merge task of the same branch got through, and no timer repairs it. The work cycle test is one I added. Priority as VM-661, the same stuck state on the other path.
- **Duplicate check:** `vibem task similar` over all tasks and the December bug list: VM-661 (done) fixed the cancel action only, VM-2175 (done) keeps a cancelled merge dependency unmet on purpose, VM-344 (done) added the status edit. No open task.

### VM-2242 · P2 · Deleting the last open subtask does not complete its parent: the finished parent goes back to the dev queue and a dev run is spent on it

- **Open path or regression of:** VM-1312
- **Impact:** A dev run is spent on a task whose work is already done, and may do it again. Until then the tasks that depend on the parent, and its milestone, wait for it.
- **How it happens:** 1. A parent task has subtasks; all but one are done. 2. The owner or a controller deletes the last open one, for example a duplicate or a dropped idea: on the task page, with `vibem task rm`, in a bulk delete, or by undoing its creation. 3. The parent has no open subtask left, so it counts as ordinary work again. It is still ready, and the next dev run gets it.
- **Where:** packages/master/src/tasks/service.ts:2104 (doDelete does not look at the parent); :2491 settleParent runs when the last subtask is finished, cancelled, detached or moved
- **Failing assertion:** AssertionError: expected { parent: 'ready', dev_gets_parent: true } to deeply equal { parent: 'done', dev_gets_parent: false }. A single delete and a bulk delete both fail; the same test with the subtask cancelled or detached passes.
- **Expected:** SPEC §4.3 Parent tasks: the parent completes when its last live subtask settles, and "the same holds when its last open subtask leaves it" (VM-1312). The text names detaching and moving. Deleting is the third way to leave it, and nothing excludes it.
- **Fix hint:** After the delete, in the same transaction, settle the parent as for a detached subtask, with a note that says the subtask was deleted.
- **Verification:** Read the delete path, its callers (single delete, bulk delete, history undo) and the rules for parents, and ran the repro on the real task service: cancelling or detaching the subtask completes the parent, a single or bulk delete does not (the undo was read, not run). Objections tried: no later sweep settles parents, and no text excludes a delete. Priority as VM-1312, the same defect for detached subtasks.
- **Duplicate check:** `vibem task similar` over all tasks and the December bug list: VM-1312 (done) covers detaching and moving, VM-108 and VM-247 (done) the other ways. No open task. The candidate plc-delete-held-task-no-steer is about another step the same delete skips; one change can fix both.

### VM-2243 · P2 · Tasks in review behind a task that waits for the owner count as test work: direct mode can stand still, and a pause after cycle cannot finish, until the owner answers

- **Open path or regression of:** VM-2037
- **Impact:** (a) The project stands still, with no dev and no test run, although other dev tasks are ready, until the owner answers or starts a run by hand. (b) Dev pauses earlier than the limit means; it stops completely only when all counted tasks wait for the owner. (c) The project takes no new dev work and does not pause until the owner answers.
- **How it happens:** Task B builds on task A, and both are in review. A test run sends A to the owner: as an owner check (waiting) or for approval (verified). No test run can take B until A is settled, but B still counts as work for a test run. Then: (a) Direct mode: the dev phase has lasted `cycle.max_hours` (4 hours by default) and there is nothing else to test or merge. Dev waits for the test of B, and no test run starts. (b) Such tasks take up places in the limit of the review queue (`workflow.max_review_tasks`, 15 by default). (c) The owner asks for a pause after the cycle: it waits for the test of B.
- **Where:** packages/master/src/tasks/review-gate.ts:62 (only ready, blocked and backlog blockers are left out; used at :87 for the dev gate and the review queue limit); packages/master/src/projects/pause-points.ts:495 (pause after cycle)
- **Failing assertion:** Six tests fail, two for each effect (owner check, owner approval). (a) "no run starts, also not a day later: expected { started: [], …(1) } to deeply equal { started: [ 'dev' ], refused: [] }", refused with "work cycle full: the dev phase is over …". (b) expected { review: 1, limit: 1 } to be null. (c) expected [ Array(1) ] to not include 'SHO-2 in review, waits for a test run'. The control of each effect, the same task behind a ready one, passes.
- **Expected:** SPEC §6.2 (VM-2126): the queue leaves such tasks out "so the pause never waits for work only dev or the owner moves". VM-2037 decided the same for the dev gate and the pause after cycle, but its list of blockers names only ready, blocked and backlog, although its own comment says "only dev work (or the owner) moves".
- **Fix hint:** Treat dependencies and open subtasks that are waiting or verified like those that are ready, blocked or in the backlog. Best use the same rule as the selection of test tasks, so that the two cannot differ again.
- **Verification:** Checked each effect on its own, with its own test and control: the scheduler starts neither dev nor test, also not a day later; the queue limit counts the task; the pause after cycle keeps waiting. Found no text that intends any of the three; the spec says the opposite for (b). The tests put A and B into review directly and send A to the owner by a call instead of a test run; selection, gate, scheduler and pause are the product's own code. Impact corrected: (a) needs a full dev phase and nothing else to test or merge, (b) matters only with many such tasks.
- **Duplicate check:** `vibem task similar` over all tasks and the December bug list: VM-2037 (done) covers ready, blocked and backlog blockers only; VM-1540, VM-2126 and VM-2175 (done) are its neighbours. No open task.

### VM-2244 · P2 · A recurring pause point pauses the project again after every master restart although its condition held all along

- **Impact:** After each restart the project pauses itself: no automatic run starts, and a new question "Paused: … check and resume" opens, until the owner resumes. If nobody is there, for example overnight, the work stops for that time.
- **How it happens:** 1. The owner sets a pause point "every time it happens", for example after a milestone. 2. It fires, and the owner resumes the project. The tasks of the milestone are still done. 3. The master restarts, as with every update. It no longer knows that the condition already held. 4. The next change to any task or milestone of the project fires the point again. The same happens with a point that was added when its condition already held and that should wait for the next time.
- **Where:** packages/master/src/projects/pause-points.ts:73 (which conditions already hold is kept in memory only), :226 (check)
- **Failing assertion:** AssertionError: the milestone was done before the restart and nothing changed in it: expected 'paused' to be 'active'. AssertionError: expected { status: 'paused', …(1) } to deeply equal { status: 'active', fired: [ null ] } (a point added while its condition already holds). The same steps without a restart pass.
- **Expected:** The comments in the pause point code: recurring points "fire again the next time the condition turns true", and "only after it stops holding". SPEC §6.2 names recurring as the only exception to firing once. A restart is not one.
- **Fix hint:** Work out for all recurring points whether their condition holds when the master starts, before the first event is handled. Or store it with the pause point.
- **Verification:** Ran the repro through the API of a real master that is closed and started again on the same database: the project pauses again, without a restart it does not. Added the case of a point created while its condition already holds. Read the start-up code: nothing restores the list. It is the only state this service keeps in memory.
- **Duplicate check:** `vibem task similar` over all tasks and the December bug list: only VM-95, VM-174 and VM-175 (done), which built pause points. No open task.

### VM-2245 · P2 · A project import drops each repo's pull request mode and issue sync: work that needed a pull request is then merged directly, and no note says so

- **Impact:** The review step of a pull request is gone without a word: agents' work lands on the merge branch directly. Issues of the repo no longer become tasks and are no longer closed with them. The archive holds both values, so the owner has no reason to check. Affects every import of a project on Gitea, Forgejo, GitHub, GitLab or Bitbucket that uses one of the two.
- **How it happens:** A project whose repo is on an external git provider works through pull requests or syncs issues. Export it (Settings › Export, `vibem project export`) and import it as a new project, on this master or another one. Resume it: the next finished run is merged straight into the merge branch.
- **Where:** packages/master/src/projects/import.ts:660 (`planRepos` builds the repo without `integration` and `issue_sync`); defaults in packages/master/src/db/repositories/repos.ts:80. packages/master/src/projects/service.ts `moveGitProvider` sets only the access. Read by packages/master/src/runs/merge.ts:515 and packages/master/src/git/provider-sync.ts.
- **Failing assertion:** Provider present on the target: expected { integration: 'pull_request', issue_sync: true }, received { integration: 'direct', issue_sync: false }, with the repo connected (provider_access true). Provider added later and repos connected: the same values, and none of the import's notes names them. Provider missing: the same values. merge_to of the same repo travels.
- **Expected:** SPEC 17.16: external remotes stay, and the issue links of kept repos travel, "else the issue intake would take their open issues again as new tasks", which presumes that issue sync goes on. API.md, repos: `direct` means merged after the run, `pull_request` waits for the pull request.
- **Fix hint:** Carry both fields for repos that stay on their remote. When the provider is missing or has no pull requests, keep them for later like the missing credential (set after creation, so the project waits for its provider) or name them in the notes.
- **Verification:** I read the import, the repo service, the git provider move, the merge step and the issue sync, and ran the test: 3 of 3 cases fail on the two fields. The limit of the first proof is gone: with the same git provider on the target the repo is connected at once and still arrives as direct; with the provider added later, connecting the repos (`move-git`) does not bring the mode back either, and no note names it. I filled every column of 17 tables with other than default values, exported and imported them: these two are the only settings lost (everything else that changes is meant to). Objection tried: the target provider may have no pull requests; then the mode cannot stay, but the import must say so.
- **Duplicate check:** grep of /tmp/hunt/bugs-dec.txt for import, archive, issue sync; `vibem task similar "project import drops pull request mode and issue sync of a repo" --all`. Closest: VM-21 and VM-775 (done, the features), VM-1541 (done, what travels), VM-1519/VM-1544 (done, external providers).

### VM-2246 · P2 · A setting switched off or set to "no limit" is lost by a settings import, a project template and config sync: the default or the global value applies again

- **Impact:** What was switched off is on again and nobody is told: scheduled backups run, a lifted project budget is replaced by the global one and holds work, "keep for ever" becomes a deadline after which the daily cleanup deletes activity, transcripts or task history. With config sync the owner's own line also disappears from the file in git. The dry run of the settings import promises the opposite.
- **How it happens:** The owner sets a nullable setting to off in the UI or CLI (stored as null). 1. Settings › Export, then import on another master. 2. Save the project as a template, then create a project from it. 3. Config sync on: write `daily_usd: null` into the file (or change it there) and approve the change.
- **Where:** packages/master/src/config/settings-archive.ts:272 (settings import), packages/master/src/projects/template-service.ts:356 (`apply`), packages/master/src/projects/config-sync.ts:621 (`apply`): a stored null is passed on as a merge-patch null, which means "remove the key". packages/master/src/tools/migrate.ts:246 uses a similar patch for the tool lists (no nullable setting there).
- **Failing assertion:** Settings import: backups expected { interval_hours: null, keep: 3 }, received { keep: 3 }; transcripts expected { keep_per_mode: null }, received undefined, although the dry run announced "→ null". Template: budget expected { daily_usd: null }, received undefined. Config sync after the approval: stored budget and budget in the file expected { daily_usd: null }, received undefined for both.
- **Expected:** SPEC 17.16.1: the config merges into this master's, the archive wins per key, and the dry run reports the same changes. SPEC 17.25: an edit pushed to the file is applied. packages/shared/src/config/merge.ts: a stored null replaces the value ("budget.daily_usd: null removes a budget").
- **Fix hint:** Where a stored layer is used as a patch, write its nulls in the form that keeps them (`{"$null": true}`); one shared helper for the three places, used only for values, not for keys that were removed.
- **Verification:** I read the three writers, the merge rules of the config and the history revert (which was given a way to keep such values with VM-2025), and ran the test: 3 of 3 cases fail. The third way was only suspected before and is proven now: the owner lifts a budget in `.vibemachine/project.yaml` and approves the change; the budget line is dropped instead, the global budget applies, and the sync writes the file back without the line. Objections tried: a plain null in a PATCH does mean "remove the key" (that is right for a caller, not for a stored value); a project import keeps such values, so the rule is not intended to differ. P2 kept: several of these settings mean "keep for ever" (activity 180 days, transcripts 100 per mode, task history 90 days, retired memory 90 days), so the default deletes data the owner wanted to keep.
- **Duplicate check:** grep of /tmp/hunt/bugs-dec.txt for null, template, config sync, archive; `vibem task similar "explicit null setting lost by settings import, template or config sync" --all`. Closest: VM-2025 (done; the history revert, fixed there only), VM-2026 and VM-2028 (done, other parts of imports), VM-1290 (done, config sync overwriting an edit).

### VM-2248 · P2 · A project import writes settings and old versions past the version history: a later revert or undo wipes the imported settings or turns the project into the archived one

- **Impact:** The owner loses settings without a word: the call answers 200. A new project falls back to empty settings, its gates and limits included. An existing project takes over the name, description, definition of done and settings of another project. A pipeline that arrives switched off, so that a copy beside its source never deploys twice, runs on its own again. The History page shows the settings from before the import as the current ones, the next editor is named for the changes of the import, and a settings page that was open since before saves over the import without a conflict. The text of an imported global skill is gone after the first edit. For a project the way back is narrow: versions with the same number hide each other, so a revert reaches the imported settings only by a number of the archive that the project itself has not used yet; else only the archive file has them.
- **How it happens:** 1. New project: import an archive (UI, `vibem project import`), edit anything on the project, then revert to the version before (History › Revert, `vibem history revert`) or undo that edit by actor and time. 2. Existing project: import another project's archive into it (Import dialog "Import into", `--into`) that has no name in common with it (task title, milestone, lane, prompt, memory …), then revert the project to any version it had. 3. A project with a pipeline: import it, edit the pipeline, revert the edit. 4. Import a settings archive with a global skill or pipeline, edit it, revert the edit.
- **Where:** packages/master/src/projects/import.ts `fill`: raw UPDATE of config and definition of done at :945 (existing project) and :959 (new project); archived project versions stored under the target's id at :823, dropped only inside `if (skip?.size)` at :860; pipelines switched off without a version at :807. Sibling: packages/master/src/config/settings-archive.ts:247 inserts global skills and pipelines without a history entry. Read back by packages/master/src/db/repositories/history.ts:66 (`get` takes the newest entry of a version number).
- **Failing assertion:** New project: a revert to the version before the first edit gives an empty config and definition of done instead of the imported ones; undo of that edit: the same loss; history versions [3, 2, 1, 1] instead of [3, 2, 1]. Existing project: a revert to its own version gives name 'Other', the other project's definition of done and config (expected 'Mine' and its own). Pipeline that arrived switched off: enabled true after a revert of its first edit (expected false). Import into an existing project (replace and merge): the newest recorded version still holds the old settings; a PATCH with the If-Match of before the import answers 200 (expected 409); no config.changed event; settings with a wrong type are stored (201) and GET config then answers 500. Settings import: a revert of the first edit of an imported global skill answers 404 "version 1 not found", expected 200 and the imported text.
- **Expected:** SPEC 17.18: every version of config layers and project settings is kept, "written in the same transaction as the change"; a revert applies that version; undo goes back to the state before the actor's change. SPEC 17.1: a stale If-Match answers 409. SPEC 17.16: imported pipelines arrive disabled "so a copy beside its source never deploys twice — the owner enables them". Controls in the tests: the same revert on the source project keeps the settings; the same wrong settings by PATCH answer 400.
- **Fix hint:** Write the imported settings through the config service instead of a raw UPDATE; since VM-2025 it can already replace a whole layer together with the definition of done in one new version (validation, history entry and change event included). For a new project give that version a number above the archived ones and drop the entry of its creation, so that no number exists twice. Never store the archive's own project versions under the id of an existing project (or of the global controller's project). Record the switched-off state of an imported pipeline as a new version too, and the skills and pipelines of a settings import as their first version.
- **Verification:** I read the import, the history service, the history table access and the config service, and ran both test files: 5 and 6 cases fail on the defect, the control passes. Merged from two candidates (the second was data-import-into-config-no-history): one cause (the import changes rows past the version history) and one fix (write the change as a normal new version). Objections tried: the archive is meant to travel "with versions" (true for its tasks, but a project keeps its own version numbers); the history lookup takes the newest entry of a number because "ids prevent" repeats (this import breaks exactly that assumption); the filter that drops the archived project's versions exists, but it only runs when archive and project share at least one row. New in the tests: an existing project becomes the archived one, name included; an imported pipeline is switched on again; no change event; settings of an unknown shape make the settings page answer 500; and a direct sibling, a global skill from a settings import has no recorded first version. Corrected: after an import into an existing project its former settings are still listed in the history; a revert reaches them as long as the archive brought no version of the same number.
- **Duplicate check:** grep of /tmp/hunt/bugs-dec.txt for import, archive, revert, undo, template; `vibem task similar` for both titles with --all. Closest: VM-1487 and VM-23 (done, the features), VM-2028 (done, older archives), VM-1289 (done, history retention).

### VM-2249 · P2 · After the owner stores a fresh credential, a session still running with the old one marks the account invalid again and asks for another re-login

- **Impact:** The account has a working credential and is out of use again: no new run starts on it, and a new urgent item asks for what the owner has just done. Sessions that work with the new credential do not clear the mark, only the owner can. It can happen once more for each old session that is still running. With a single account all work waits.
- **How it happens:** Accounts whose credential is in the vault: Claude setup tokens and API keys. A session gets the credential when it starts and keeps it. The owner replaces a token that expired, or changes a key and revokes the old one, while several sessions run. Each of them is refused at its next call and marks the account again. A login check that was under way during the change does the same, but that is rare. Logins kept on a node are not affected.
- **Where:** packages/master/src/accounts/service.ts:1150 (observe: a refused session of an account with a credential in the vault marks it invalid, whichever credential it ran with); :1233 (recordLoginCheck: the same for a check that was under way)
- **Failing assertion:** 2 failed, 1 passed (the control: a run that started with the new credential and is refused marks the account invalid) a second session of the old credential is refused after the owner stored a new one: expected { state: 'ok', open: 0 }, received { state: 'invalid', open: 1 } a login check of the old credential that ends after that: the same
- **Expected:** Storing a fresh credential sets the account back to ok. What happens to the old one afterwards says nothing about the new one. For usage limits this rule exists already: only a run that started after the limit counts (VM-1796).
- **Fix hint:** Remember when the credential was last replaced, and ignore refusals of sessions that started before that. In the login check, compare the credential that was tested with the stored one before a refusal is recorded.
- **Verification:** I read every place that marks an account invalid: none asks which credential the refused session used, although a session gets it once, at its start. I ran the test: a second session of the old token takes the fresh one out of use, and so does a login check that was under way; a refused run that started with the new token rightly does. I looked for something that heals it: later successful sessions leave the mark, and the periodic check skips invalid accounts. The first version named only an expired token; changing a key while sessions run leads to the same, so I added it.
- **Duplicate check:** grep invalid|re-login|credential in bugs-dec.txt and known-1993.txt; `vibem task similar --all`: nothing for this. Related, done: VM-1796 and VM-2031 (late reports about limits, not logins).

### VM-2250 · P2 · A merge that GitHub refuses by branch protection is taken for a merge conflict, and merge runs repeat for nothing; on GitLab and Gitea the unmerged task goes to test runs

- **Open path or regression of:** VM-2183
- **Impact:** GitHub: a merge task is filed for a conflict that does not exist. A merge run takes it, its own merge is refused as well, and the next merge task follows. Every such run costs provider usage, nothing gets merged, and no message names the protection. The merge when a task is handed over fails with the same false conflict three times, then the task goes to review unmerged. GitLab and Gitea: the task is offered to test runs although its work is not on the merge branch, so they test code without it. The only trace is a failed merge in the run log.
- **How it happens:** 1. The repository is on GitHub, GitLab or Gitea, and VibeMachine merges directly, without pull requests. 2. The merge branch is protected: required checks or approvals, a ruleset, or a list of users who may merge without VibeMachine's user on it. 3. A run ends with work, and the server refuses the merge. On GitLab a missing right is recognised already, a missing approval or pipeline is not. The access test of a repository warns about a protected merge branch (VM-2184), so it mostly hits a protection that was added later or a warning that was ignored.
- **Where:** packages/master/src/git/github.ts:568 (every 409 of the merges API is a conflict, its message is not read; the 422 of the ref move at :555 is dropped too); packages/master/src/git/gitlab.ts:387 and packages/master/src/git/gitea.ts:774 (a refusal ends as 'did not merge'); packages/master/src/runs/merge.ts:576 and :1705 (mergeRefusedByRemote knows none of these texts); same false conflict: packages/master/src/runs/merge.ts:1169 (merge on review), packages/master/src/pipelines/targets/git.ts:325 (merge step of a pipeline)
- **Failing assertion:** 7 failed, 1 passed (the control: a real 409 'Merge conflict' still files a ready merge task) GitHub, two rulesets and required checks: expected a blocked merge task in the backlog and one inbox item, received { merge: [{ status: 'ready', blocked: false }], inbox: [] } GitHub, after three merge runs: expected no merge task outside the backlog, received 4 GitHub, merge on review: expected status 'error' with the server's text, received 'conflict' GitLab and Gitea: expected a blocked merge task, one inbox item and nothing to test, received { merge: [], inbox: [], testable: 1 }
- **Expected:** SPEC 6.5 (VM-2183): when the remote refuses a merge, a blocked merge task is filed, the run's tasks wait for it, and one inbox item per repository shows the server's message and what to do.
- **Fix hint:** Let each provider report a refused merge as a result of its own, with the server's text. On GitHub only the message "Merge conflict" is a conflict. On GitLab and Gitea stop waiting when the answer is final (approval missing, pipeline required, not allowed to merge). Use the new result in the merge at the end of a run, in the merge on review and in the merge step of pipelines. Look at Bitbucket too: its refusals are not recognised either, but what it answers was not checked.
- **Verification:** I read the three adapters and the merge service and ran the test: a refusal by GitHub becomes a conflict, one by GitLab or Gitea an unknown error, while a real conflict is still handled right. The scripted answers were the weak point, so I backed each one with a public source and replaced one GitHub text by a reported one. I looked for a guard: nothing keeps a merge run whose own merge is refused from filing the next merge task, and VM-2183 recognises only the texts of refused git pushes. Two more places take the refusal for a conflict and now belong to this finding: the merge on review (tested) and the merge step of pipelines (read). Bitbucket is not part of the claim: I found no evidence of what it answers.
- **Duplicate check:** grep 409, ruleset, rule violation, protected, branch protection, merge in bugs-dec.txt and known-1993.txt; `vibem task similar --all`: no open task. Closest, done: VM-2183 (its handoff says "Live Gitea check not run", its test uses a fake provider), VM-2184 (the warning at setup), VM-1359, VM-1161.

### VM-2251 · P2 · A steer message queued after a Docker session's input closed never reaches the agent when the node resumes the session; the run still ends as succeeded

- **Open path or regression of:** VM-527
- **Impact:** The message is lost, although the run log says that the session is resumed for it. Nobody is told: the run ends as succeeded without what was asked for. An interrupted session is not told to go on either and ends as succeeded with its work half done.
- **How it happens:** Claude work runs in Docker containers on Linux nodes. There the session gets its input through a relay, on by default since VM-1673 (2026-12-21). 1. The agent ends its turn and its input is closed. 2. The process works on, for example because a background job has finished. 3. The owner or a controller sends a message, and the node queues it. 4. The process ends, and the node resumes the session with the message. The new process finds the marker "input is over" of the first one and reads nothing. A session that is interrupted after its input was closed is hit the same way. Runs directly on the host and in shared containers are not affected.
- **Where:** packages/node/src/runs.ts:4193 (resume for queued messages) and :4142 (resume of an interrupted session): both start the process again with the input directory of the first one, which is prepared only once, at :3806; packages/node/src/stdin-relay.ts:113 (the old end marker means the input is over); packages/node/src/docker/runtime.ts:1400 (withRelayInput ignores that the first message could not be written)
- **Failing assertion:** 2 failed, 3 passed (the controls: the same sessions without the relay, and the real container body mounts the same directory) queued message: expected the resumed process to read 'do VM-515 then end' from an open input, received '' from an input that is over; the run ends succeeded interrupted session whose input had closed: expected the note 'interrupted in the middle of a tool call', received ''; the run ends succeeded, 'agent finished'
- **Expected:** SPEC 17.29 (VM-527): the resumed process gets the queued messages as its input, and its input is open again.
- **Fix hint:** Prepare the input directory again before every restart in the same container, in both places. Treat it as an error when the first message cannot be written, instead of going on without it.
- **Verification:** I compared the stand-in container of the test with production: the restarted container mounts the same directory and runs the same relay command, and the end marker of the first process is still there. The real Claude CLI, run without a network, ends silently and with success on an empty input, just as the script in the test does. I ran the test: with the relay the message is lost, without it it arrives. I looked for a guard: the failed first write is ignored, and the queue is already empty, so no "not delivered" event is written. The resume of interrupted sessions (VM-1774) has the same defect; I added a test for it.
- **Duplicate check:** grep steer|stdin|relay|adopt|restart in bugs-dec.txt; `vibem task similar --all`: none describes this. Closest, all done: VM-527 (the feature this breaks), VM-1673 (brought the relay), VM-1297 (messages held on the master during a resume), VM-213.

### VM-2252 · P2 · Each resumed Codex session counts all its earlier turns again: token usage grows far beyond what was spent, and a Codex controller is restarted with a summary much too early

- **Impact:** Codex reports the total of the whole conversation at the end of each process. The master adds that total as if it were new. After ten messages of equal size the counts are 5.5 times the real ones, and the factor grows with every message. Wrong are the run's tokens, the Usage page and the account's usage windows. The master also estimates from these counts how full a Codex controller's context is, so it ends the session and starts a fresh one with a summary long before the context is full: after 9 messages of 5,000 new tokens instead of 44. Costs are not affected today, because Codex models have no price in the price table.
- **How it happens:** Every Codex session that goes on in a new process. A Codex controller or chat starts one process per message (codex exec resume). A work run that was kept at a usage limit is resumed the same way when the limit is over. Runs that end in their first process count right.
- **Where:** packages/agent-adapters/src/codex.ts:95 (the total Codex reports at the end of a process is passed on as one turn's usage); packages/master/src/usage/service.ts:69 (record adds it to the run, the usage series and the account windows); packages/master/src/runs/service.ts:3163 (a controller's context size is estimated from the same sums, sessionContextTokens :296); packages/agent-adapters/testkit/codex.mjs:206 (the mock CLI reports per-turn figures, which hides it)
- **Failing assertion:** 4 failed, 2 passed (the controls: the first turn alone counts right; a Codex controller goes on after 2 messages) run usage after the recorded resume: expected { input: 3723, cache_read: 41088, output: 47 }, received { input: 7193, cache_read: 67456, output: 88 } the same on the account's five hour window, although the live figures just before were right size of the session's context: expected 3770, received 7281 controller after 9 messages of 5,000 new tokens each, next message: expected the session to go on, received status 'stopped', reason 'refreshed (automatic: ~225000 context tokens ≥ 217600)'
- **Expected:** A run's usage is what its conversation spent, each turn counted once. The live figures of the same calls (VM-1984, SPEC 6.4) are right until the total is added on top. For Claude the same trap is avoided on purpose (DECISIONS: usage per turn, because the totals are cumulative over a resumed session).
- **Fix hint:** Remember the last total of each conversation and add only the difference. Or let the node read the total in the session file when it resumes, and subtract it. Decide what a total lower than the remembered one means (a new conversation, a compaction). Let the mock Codex CLI report running totals like the real one, so that tests see this.
- **Verification:** I followed the figures from the CLI's line to the run, the account windows and the controller's context limit, and ran the test with the two recorded sessions of one thread: all are too high, the first turn alone is right. The claim rests on what Codex reports, so I also ran the real CLI (0.179.0) against a local stand-in server: a resumed process ends with the total of the whole thread, as the recordings of 0.172 show. The product has no other way to run Codex (no app server), so nothing else feeds these counts. I corrected the first version: costs are not wrong, because Codex models have no price here. New is the effect on controllers, now part of the test: a session with 45,000 tokens in its context is ended as if it had 225,000.
- **Duplicate check:** grep codex|usage|token|cumulative in bugs-dec.txt and known-1993.txt; `vibem task similar` with --all: nothing for this. Related, all done, other causes: VM-1984 (live Codex usage and windows), VM-1291 (live figures kept beside the exact ones after a master restart), VM-938 (usage only at the end).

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

A leftover in the docs, not filed: SPEC §17.38 still says a null `schedule.timezone` means the master host's zone. §17.24,
API.md and the VM-1736 decision say UTC.

## The unconfirmed suspicions of VM-1993, one by one

| Suspicion | Verdict |
|---|---|
| Push webhooks and the poller may report the same push twice | **Confirmed** in one direction (poll first, webhook later): VM-2227 |
| `deployed:<KEY>@<pipeline>` fires on a deploy of an older commit | Dropped: SPEC §4.3 defines it as "a run of the pipeline that started after the task was done" (VM-991). `deployed:<KEY>` without a pipeline does check the commit (VM-1954) |
| A re-run of a CI workflow run is never recorded | Dropped as a defect: VM-1421 records a host run once, by design. Whether a green re-run of a red Nightly should count is a product decision |
| Parallel test sessions count review tasks a running dev run already merged as claimed | Dropped: the docstring of `unclaimedReview` counts dev holders on purpose |
| `verify` checks only the as-of-start half of the `next` filter | Dropped: VM-1962 left the merge half out on purpose |
| A run that ran out of credits is kept for a reset that never comes | Dropped: the kept session moves to another usable account, resumes after a top-up, or ends after 36 h (VM-2030); VM-2032 now tells the owner |
| The run's commit count includes the review-sync merges | Not checked further: cosmetic |
| Guard holds do not expire while the master is idle | Dropped: `expireHolds` runs on the wake-up timer (30 s), whether or not anything else happens |
| Inbox acknowledge does not check the project | Dropped: the route loads the item with the caller's grant |
| History revert of an expired preset marker | Dropped: SPEC says a revert never turns a danger switch on, not even the owner's (403) |
| Revert of `limits.account_order` | Dropped: a retired key; `restoreLayer` runs the same retired-key mapping as a patch and names it in the answer |
| Schedules ignore the project time zone | Dropped: `schedule.timezone` is the owner's time zone; SPEC §17.24 and §17.38 name no project zone for schedules |
| Pipeline agent steps start in a paused project (VM-1721) | Dropped: SPEC §4.1 lists the starts a pause stops (scheduler, OOM retries, schedules, automations, scheduled runbooks) and says everything else works |
| `vibem run push` exits 0 when a repo reports an error | **Confirmed** by a failing test, not filed yet: candidate `cli-failed-repo-exits-zero` |
| The CLI retries a 503 without waiting | Seen in the code (`packages/cli/src/context.ts:299`: 0, 502, 503 and 504 are tried twice more at once). No test, not filed |
| Pipeline scripts on nodes are orphaned after a master crash | **Confirmed** by failing tests: nothing stops the script after a crash, a shutdown or a lost connection; it runs to its own time limit, and with `retries` a deploy runs twice |
| Reports a node queues while it is disconnected | **Confirmed in part**: transcripts are on disk and arrive; the end report of a run is kept in memory and lost when the node stops too; status, step and salvage reports are lost in a half-open connection |
| Runs in `starting` during a master restart | Dropped, by reading: such a run ends `lost` or `failed` and frees its tasks, or goes on when its node has it; no run was started twice and no container is without an owner |

## Coverage

Every area below was started and none was finished: the lists are the reviewers' own, from reading only unless they name a
test. The second run went to what the first had not reached. All suspicions of VM-1993 have a verdict (table above).

**The probes of VM-1958** (`docs/research/bug-hunt-2026-12-14-core/repro.patch`, a passing probe reproduces the defect)
ran on this tree in the second run: 14 of 16 no longer reproduce. The other two pass by design: `L1` tests the pure tag
calculation while VM-1964 fixed the race in the claim step, and `N1` expects the command to end behind a stalled reader,
which is right since VM-1673 keeps the output of host runs in files instead of memory.

| Area | Filed | Proven, not filed | Leads and notes |
|---|---|---|---|
| Accounts, models, limits | VM-2249, VM-2252 | 1 | `parts/notes/acct-notes.md` |
| Node runtime | VM-2239, VM-2251 | 0 | `parts/notes/node-notes.md` |
| Install, macOS, release scripts | VM-2231, VM-2238 | 0 | `parts/notes/inst-notes.md` |
| Scheduler, tasks, lanes | VM-2241, VM-2242, VM-2243, VM-2244 | 2 | `parts/notes/sched-notes.md` |
| Run lifecycle | VM-2226 | 1 | `parts/notes/run-notes.md` |
| Git, merges, webhooks | VM-2250, VM-2227 | 1 | `parts/notes/git-notes.md` |
| Pipelines, integrations, secrets | none | 2 | `parts/notes/integ-notes.md` |
| Rights, inbox, events | none | 1 | `parts/notes/rights-notes.md` |
| Config, data, import and export | VM-2245, VM-2246, VM-2248 | 2 | `parts/notes/data-notes.md` |
| CLI and node service | VM-2237 | 1 | `parts/notes/cli-notes.md` |
| Restarts and reconnects (second run) | none | 14 | `parts/notes/rst-notes.md` |
| Node containers, workspace, files (second run) | none | 1 | `parts/notes/nrt-notes.md` |
| Pipeline targets, registry, MCP (second run) | none | 11 | `parts/notes/pipe-notes.md` |
| Models, usage, account rotation (second run) | none | 9 | `parts/notes/mdl-notes.md` |

### Accounts, models, limits

**Reviewed, looked sound**

- Locks between login check, probe, device login and sessions; stale locks by incarnation (packages/node/src/data-dir.ts).
- LimitedSessions: overlapping ticks, holds, expiry (runs/limit-resume.ts). CodexRolloutTail: turnStarted, settle, fromEnd (codex-limits.ts).
- mergeModelCatalog new-model logic and ProviderModels refresh. resetFromText just after the reset. Credential delivery for probes.
- A 401 on an unexpired node login counts as refused by design (VM-2208).
- Read in full without a further finding: accounts/{probe,pacing,strategy}.ts, runs/model-policy.ts, usage/{period,task-costs}.ts, api/accounts.ts, shared config/{model-catalog,controls}.ts.

**Not reached**

- accounts/{setup-token,history}.ts, usage/{budget,insights,nodes}.ts and the usage repositories.
- The account re-check in the dispatch start transaction, account order with 5 parallel dev runs, copyProviderSession, run-profile helpers.
- Diffs of VM-2217, VM-2218, VM-2189 (git show 1e0758d97 d8701ea4c a024814c9 32a4ca929 ac4096554 050f46e59); retired model rules.
- Secrets in logs, events and API answers: only seen in passing. packages/node/src/{mcp,conformance}.ts.

### Node runtime

**Refuted**

- spool.ts scanFile does not break at U+2028/U+2029 (Node 22 readline tried).
- SIGINT reaches the CLI behind the stdin relay in Docker (tini `-g` in the run image; by reading).
- A lease lost to a login during re-adoption is intended (`adopt.leaseKey`, DECISIONS.md ~5873).

**Read, nothing found beyond the leads (reading only, no tests)**

runs.ts, stdin-relay.ts, spool.ts, lines.ts, docker/runtime.ts, host/runtime.ts in full; agent.ts 500-700 and 1420-1877; main.ts 440-660. Master side only where the node calls it: secrets/session.ts, runs/salvage.ts, parts of runs/dispatch.ts, runs/service.ts and nodes/service.ts. The shared container's join/leave race (VM-2121) looked sound.

**Not reached**

docker/engine.ts, socket-proxy.ts, proxy-policy.ts, deploy-proxy.ts; workspace.ts, clone-plan.ts, clone-snapshot.ts; attachments.ts (VM-2106), files.ts; terminals.ts, node-exec.ts, tunnel.ts, test-machines.ts; images.ts, disk.ts, purge.ts, egress/; host/setup.ts, host/detect.ts; codex-limits.ts (VM-1984); data-dir.ts locks (VM-2034); node-protocol.ts; agent.ts 700-1420. Clock jumps and binary/partial UTF-8 output were not tested.

### Install, macOS, release scripts

**Reviewed, found sound (by reading, not by test)**

- scripts/image-retag.mjs (digest, arch and commit checks, bounded verify); version ordering (`ver_gt`, compareVersions: `.N` nightlies, multi-digit patches); claimRelease/sameDayTag for the same day; mandatory checksums in get_bundle and self-update; the parked `previous` release (VM-669); run image prune with nothing to prune (VM-2221); install.sh's `--update` rollback block through a pipe.
- Read in full: install.sh, images/native/install.sh, self-update.ts and its command, release.mjs, image-release.mjs, nightly.mjs, github-release.sh, release-bundles.sh, prune-nightlies.sh, changelog-develop.sh, release/images/nightly workflows, the macOS check scripts, docker-compose*.yml, internal/deploy lib/images/deploy scripts. packages/node/src/tools.ts up to about line 700 (`ToolSets.update` onwards not read).

**Not reached**

- packages/node/src: rest of tools.ts, host/darwin.ts, macos.ts, nix.ts, join.ts (VM-2196), data-dir.ts, capabilities.ts, catalog.ts, platforms.ts, arch.ts; nodeLabels without os (VM-2171).
- packages/master/src: updates/ (skip version, VM-2125), nodes/node-update.ts and auto-updater.ts (nodes with active runs), tools/, packages/; packages/shared/src/native-bundles.ts.
- scripts: native-bundle.sh, native-bundle-darwin.sh, migrations-check.mjs, gate.sh, test-rerun.mjs, e2e-select.mjs, vitest-sequencer.mjs, known-slow.mjs (VM-2154); the run image's Dockerfile and entrypoints; ci.yml.

### Scheduler, tasks, lanes

**Reviewed and found sound (reading only, unless a control is named)**

- `runs/service.ts` start(): no await between the `taken_by_run` check and creating the run; dispatch starts a dev run's
  first task synchronously; `next` for test runs claims in a transaction.
- Flaky cap: rolling 24 h window on ISO timestamps, so midnight and time zones do not matter.
- Schedules claim before they fire and missed fires collapse into one; automations run at most once per event seq.
- `packages/shared/src/config/cron.ts` across DST (VM-2039); lane pause and resume with several conflicts (VM-2042, except
  lead 6); kept and pipeline runs in the phase logic (VM-2035, VM-2036); rollback of a bulk create.
- Controls that passed: the `cancel` action of a merge task (VM-661), cancelling or detaching the last subtask
  (VM-108, VM-1312), a snooze without a recompute, a recurring point without a restart, a review task behind a `ready`
  dependency (VM-2037).

**Read**

- In full: `scheduler/service.ts`, `runs/mode.ts`, `tasks/` service, claims, cycles, review-gate, test-scope, release,
  design-review, flaky-tests; `lanes/service.ts`, `schedules/service.ts`, `automations/service.ts`,
  `runbooks/service.ts`, `projects/pause-points.ts`, `packages/shared/src/config/cron.ts`,
  `packages/shared/src/schemas/flaky.ts`.
- In part: `runs/dispatch.ts` (1-1400, 1470-1990), `runs/service.ts` (start(), 636-1240), `app.ts` (3340-3560).

**Not reached**

- `runs/`: placement, resources, node-ceilings, oom-retry, limit-resume, limited-runs, setup-retry, stall, and merge.ts
  around waitForMerge. So project, lane, node and cluster limits together are not checked.
- `guards/service.ts`, `milestones/service.ts`; `tasks/`: duplicates, followups, review-watchdog, deadline,
  retrospective, footprints, similar search; `scheduler/`: placement-wait, side-stuck, device-task; `api/tasks.ts`.
- `packages/shared/src/footprint.ts` and `lanes.ts`: whether parallel dev runs can take tasks with overlapping paths.
- Keeping attempts, handoffs and lane order when tasks move between projects, lanes or milestones.
- The diffs of the listed commits: only `--stat` of 6e5437557, 566375300, 120ac36d7, ef985bfb3, 4fe8e828a, 6118fb83a and
  bb27e5256; none of 3bdc1def3, 4d0a00ba9, 5fd71a747, 18dd0b28b, 68975b9cb, 5b1ca89a7, d24a2d3f7, 2a11ce84e.

### Run lifecycle

**Read, no defect found (reading only, no tests of mine)**

- D all; S all but place() (~4150-4346) and the tail; global-controller, controller-queue, chat-requests, chat-follow-ups,
  limit-resume, limited-runs, wakeups, resume-block (all in runs/); repositories runs, controller-pending,
  controller-chats, followups. The leads above are the exceptions.
- app.ts 2155-2260, 2480-2640, 2960-3860, 4040-4330, 6230-6420; nodes/service.ts 1440-1660, 2640-2760, 2880-3200.
- secrets/session.ts: secrets only for starting/running runs on their own node. Messages, stop, refresh and held messages
  per global chat are covered by the existing global-controller-chats.test.ts.
- Documented as intended: a master restart forgets in-memory held messages; a failed wake-up resume is only logged; a node
  past the unreachable grace loses its runs; queued messages are joined by `---`.

**Not reached**

- runs/: salvage, summary, context, diagnoses, attachments, uploads, test-machines, side-modes,
  chat-progress, chat-files, stall, setup-hold, setup-retry, push-denied, owner-only-cards; api/runs.ts; transcripts/;
  tasks/followups.ts; auth/tokens.ts.
- `git show` of VM-2008, 2012, 2013, 2015, 2045, 2047, 2051, 2106, 2121, 2182, 1970; the "unconfirmed" lists of the
  earlier hunts; summaries and costs of resumed runs.

### Git, merges, webhooks

**Read and found sound (reading only)**

- Proxy path parsing and scoping: 404 for repos of other projects, a push limited to the run's own project and branch, no deletes, force pushes or tags, thin deltas refused.
- SSH command options and quoting, masking of credentials in access test answers.
- Built-in merges: compare-and-swap on the ref, one at a time.
- Per-task merges pinned to the reviewed commit on GitHub, GitLab, Bitbucket, SSH and node merges; path guard for research and design on review.

**Not reached**

- `webhooks/git.ts` (signatures, dedupe, repo matching, VM-2195), `api/git-links.ts`, `integrations/git-poll.ts`, `git/poll.ts`.
- `git/provider-sync.ts`, `mirrors.ts`, `mirror-scan.ts`, `ci-*.ts` (VM-2016, VM-1963, VM-1967, VM-1968), `ref-events.ts`, `github-app.ts`, `protect.ts`, `providers.ts`.
- `git/pack-spool.ts`, `proxy-limiter.ts`, `proxy-view.ts`, `proxy-trace.ts`, the built-in git HTTP handler and hooks.
- `packages/shared/src/schemas/repo.ts` (URL validation), `projects/repos.ts`, the SSH key generation route, the parts of `gitea.ts`, `gitlab.ts` and `bitbucket.ts` outside merging.

### Pipelines, integrations, secrets

**Read, nothing wrong found beyond the findings and leads**

Read in full, not tested unless a finding says so: `pipelines/executor.ts`, `service.ts`, `triggers.ts`, `rules.ts`, `secret-uses.ts`, `targets/{ssh,docker,http,login-http,host-keys,shell}.ts`; `integrations/service.ts`, `legacy-bridge.ts`; `inbox/health.ts`; `push/service.ts`, `ntfy.ts`, `telegram.ts`, `slack.ts`, `discord.ts`, `matrix.ts`, `deliver-channel.ts`, `integration-channel.ts`, `channel-rows.ts`, `answer-links.ts`; `secrets/{vault,renamed,inline,external}.ts`; `jobs/service.ts`; `history/service.ts`; `api/{pipelines,secrets,jobs,push,history}.ts`.
- ssh/docker: strict pinned host key, credentials in 0700 temp dirs removed afterwards, plain tcp refused; the dry-run runs only `true` / `docker version` / `GET /version`.
- http: redirects not followed, no credentials in URLs, answer redacted before the cut. login-http: certificates verified unless the kubeconfig itself says insecure.
- Telegram, Slack: presses from another chat or channel are refused, approvals are checked again on the press.

**Not reached**

`pipelines/targets/{kubernetes,portainer,via-node,node,agent,git}.ts` (portainer: header comment only), `pipelines/node-scripts.ts`; `integrations/` ops, mcp-proxy, mcp-run-tokens, issue-intake, live-smoke, tracker-*, notify-*, smtp-client, legacy.ts, registry-migration; `secrets/session.ts`, `transfer.ts`; all of `registry/`, `mcp/`, `gates/`, `preview/`; `api/{integrations,mcp,preview}.ts`; `packages/node/src/mcp-check.ts`, `mcp-sidecar.ts`. So VM-2191 (registry test), VM-2193 (MCP re-check) and the kubernetes/portainer half of VM-2192 were not hunted.

### Rights, inbox, events

**Read and found sound (by reading, not by tests)**

- auth: login, setup and password flow, rate limiter, origin/host/trusted-network checks, bearer before cookie, session expiry, token resolution and revocation at run end, permission resolution and presets.
- api/register.ts: idempotency is keyed per credential. Confirmations: fingerprint, actor binding, one winner for pending → running, replay nonce of one use.
- events/ws.ts: credential recheck before replay, on delivery, on ping and on sign-out.
- inbox: a second answer gets 409, approvals are owner-only, the `confirm` gate cannot be created by callers; bulk and clear-stale stay in the caller's project.

**Not reached**

- Rest of `api/`: accounts, activity, automations, chat-requests, config, dbmaint, files, flaky-tests, git, git-links, history, integrations, lanes, list (cursors), memory, milestones, native-bundles, permissions, preferences, project-archive, projects, prompts, push, repos, runbooks, runs, search, secrets, templates, token-inbox, vibem-mcp.
- events/outbox.ts, security/, preferences/, artifacts/, memory/, jobs/, most of server.ts.
- Inbox: answer links, live answers, owner actions, follow-ups to chats; morning digest and weekly report across time zones and DST.
- Chat requests, follow-ups and chat files; provision and node container routes.
- Documented answers (status, codes, paging, `next_cursor`) against the code: not compared systematically.

### Config, data, import and export

**Reviewed by reading, no defect seen (no tests run on these)**

- Concurrent config PATCHes: read, merge and write are synchronous in one transaction (config/service.ts).
- `applyMergePatch` guards prototype keys (shared config/path.ts); config/refs.ts and config/cleanup.ts.
- artifacts/service.ts upload quota with parallel uploads.
- projects/export.ts, projects/trash.ts, projects/service.ts, tasks/cycles.ts, prompts/rules-migration.ts, storage-meter.ts, db/repositories/projects.ts and search.ts: read once, nothing concrete. storage-use.ts only in part.
- By design: undo leaves the backlog status (API.md); a settings import reports a refused config as a note (SPEC 17.16.1).

**Not reached**

- db/data-migrations.ts, db/database.ts, the SQL migrations since 2026-12-14, scripts/migrations-check.mjs, config/migrate.ts, auth/presets.ts, config/danger-migration.ts.
- shared config/merge.ts lines 420-1560 (VM-2027 `migrateSideModes`), the model catalog in config (VM-2217, VM-2218).
- dbmaint/* (SQL guard, VACUUM), jobs/gc.ts and the retention jobs, lock.ts, runs/uploads.ts (staged uploads, VM-2106).
- memory/* (FTS quoting, retention, review), skills/service.ts, prompts/* besides the rules migration.
- projects/repos.ts beyond the integration checks, pause-points, workshop, provider-access, secret-needs; VM-2100 (pipeline runs that outlive a pipeline), VM-2190 (secret renames).
- Orphans after deletes: memories.lane_id and until_task_id, lanes.task_ids, preferences.pinned_projects. An import that fails half-way with real git.

### CLI and node service

**Read, no defect found**

- CLI: command.ts, http.ts, io.ts, attachments.ts, index.ts, raw.ts, bin.ts, settings.ts, shared client core; commands waits, test-machines, doctor, core, system, chat-requests, registry, containers, knowledge. Intended, not bugs: EPIPE exits 0; `account check/refresh --json` exits 0 on a refusal (VM-2209); `pipeline wait` exits 1 only on a timeout; `node logs -f` on a node that cannot be followed exits 0 (DECISIONS:2115).
- `nodes/service.ts`: requests time out and are rejected when the socket closes; silent sockets are closed; a join token is deleted in the join transaction (expiry is in `tokens.resolve`, not read); a test machine's token cannot take over another node; cordon, drain and uncordon agree with the repository's rule for clearing the reason; attachment streams have a window and an ack timeout; liveness uses receipt time, so a node's clock does not matter.

**Not reached**

- CLI: packages, tools, dbmaint (output was cut), integrations, lanes, schedules, runbooks, automations, skills, mcp, permissions, project-archive, project-template, project-config-sync, project-pins, usage, flaky, cycle, browsers, terminals, diagnoses, slugs, run-profile; src/{mcp,repo-git,import-folder,tar-stream,resolve,suggest}.ts; shared wait.ts.
- Node service: node-update.ts from line 330, auto-updater, update-plan, updates, provision-*, probes, devices, problems, orphans, disk, exec, tunnel, prune, packages-update, vram, thermal, local; tls/, doctor/, observability/, browsers/, lock.ts; node agent.ts and hello.ts.
- The four earlier hunts' "unconfirmed" lists were not read.

### Restarts and reconnects (second run)

**Read, no defect found**

- Node: spool.ts, node-exec.ts; A:500-1010, 1280-1877; main.ts:520-646; R:905-1480, 1795-2070, 2500-2690, 2860-3175,
  3930-4400, 4651-4716, 4855-4930; workspace.ts:1220-1480; self-update.ts.
- Master: jobs/service.ts:200-620; pipelines executor, node-scripts, targets node/via-node/shell; nodes orphans,
  node-update, auto-updater; N:1440-1560, 1690-1725, 2520-3215; D:1-1130, 1325-1433; S:1040-1290, 1480-1835, 2090-2330,
  3505-3620; runs/salvage, push-denied; merge.ts:335-900, 1085-1215, 1335-1405, 1642-1735; the onReady/onClose hooks of
  app.ts. The findings and leads are the exceptions.

**Refuted**

- A repeated recovery of a conflict merge opens no second merge task (found by title).
- Crash between the end of a run and its merge mark: the 48 h scan for unmarked runs covers it.
- `dispatchSetupRetries` claim + crash: `lost` at start, the task is free again.
- Shutdown requeue of a `resume_after_restart` step works for steps on the master (loopback).
- `run.start` is answered at once, so the window for a lost answer is small (lead 5).
- An idle interactive session keeps its directory after a failed push.
- The Docker update helper does not check the connection to the master; it does not trigger rst-node-stop-during-adoption.

**Not reached**

Pipeline steps that start agent runs at a master restart, device leases, test machines, workspace terminals on a drop,
takeover + node restart, VM-2220 in depth, tool installs cut by a node restart, git grants sealed without a vault key, the
order of exit and transcript replay after `welcome`.

### Node containers, workspace, files (second run)

**Read, no defect found**

- data-dir.ts account locks (VM-2034): incarnation vs pid logic sound; shared/exclusive TOCTOU handled; no sibling.
- disk.ts GC, purge.ts, images.ts: sound. (Minor perf-only: disk GC "newest per project" can keep a test_stack image
  and treat the real run image as old_run_image -> next run rebuilds. Not data loss; not filed.)
- egress/script.ts: hostAllowed wildcard (`*.x` subdomains only) and CIDR sound; quiet()/keepAlive/timeouts ok.
- clone-plan.ts / clone-snapshot.ts: parsers/diagnostics; cloneMarkerAt hardened (VM-2003); nothing unsafe.
- tunnel.ts: TUNNEL_MAX_STREAMS cap, per-stream idle timeout, WS message size cap — well bounded.
- terminals.ts: scrollback is byte-transparent (no UTF-8 decode), reap/close/closeAll lifecycle sound.
- workspace.ts: assertPlainGitDir/assertNoLinks guard the session .git on import.

**Not reached**

engine.ts internals; host/* (setup/detect/pty); self-update/self-remove; browsers/mcp-sidecar; codex-limits;
clone salvage of uncommitted work / submodules / LFS / default-branch change / disk-full in workspace.ts prepare.

### Pipeline targets, registry, MCP (second run)

**Read, no defect found**

- `pipelines/executor.ts` (order of steps, conditions, retries, `concurrency` queue/cancel/skip, cancel, outputs, masks), `node-scripts.ts`, `targets/{login-http,node,shell,via-node,agent,http}.ts`; `expect` of a git `merge` that fills empty fails the step (it never merges the untested head).
- `registry/builtin/{store,http,auth}.ts`: digest checks, chunk ranges, upload sessions; `facet.ts`, `catalog.ts`, `oci-adapter.ts`.
- `integrations/{smtp-client,notify-smtp,notify-webhook,issue-intake,live-smoke,secrets-vault,legacy-bridge}.ts`: line breaks in headers, dot stuffing, STARTTLS, replies split over packets.
- `secrets/session.ts`, `secrets/transfer.ts`, `preview/host.ts`, `gates/service.ts` (expiry), `api/{integrations,mcp,preview}.ts`.

**Refuted**

- `McpRunTokens.serving` compares the raw `mode`: only retired modes differ.

### Models, usage, account rotation (second run)

**Read, no defect found**

- `packages/shared/src/config/model-catalog.ts`, `controls.ts` (catalog, retired models), `merge.ts` (built-in rule versions of VM-2217, VM-2027 repair)
- `packages/master/src/integrations/model-catalog.ts`, `runs/model-policy.ts`, `runs/limit-resume.ts`
- `packages/master/src/accounts/{service,history,setup-token,probe}.ts`; `usage/{budget,period,service,insights,task-costs,nodes}.ts` apart from the findings
- node `setup-token.ts`, `login.ts`, `session-copy.ts`, `codex-limits.ts`; adapters `claude.ts`, `codex.ts`, `limits.ts`, `pricing.ts`, `context-window.ts`
- `RunService.resumeLimited`: a refused resume puts account, status and reason back

**Refuted**

- A failed move of a kept session leaves the run on the new account without its files: the master resets `account_id` when the node refuses.

**Not reached**

(see the end of the run)

## Next run

Run everything from the repo root; `T` stands for `docs/research/bug-hunt-2026-12-22-core/tools`.

1. `pnpm install --frozen-lockfile`, then `sh T/setup.sh` (writes the lists the reviewer brief names to `/tmp/hunt/`).
2. File the proven candidates. For each: `node T/file.mjs check <slug>` runs its test again and lists similar tasks; read
   the code behind it once more and try to refute it; set `title` (at most 195 characters) and `verification` in
   `candidates/<slug>.json`; then `node T/file.mjs file <slug>`. That attaches the test log, files the task as **backlog**
   and moves the candidate into `findings.json`.
3. Check these before filing: `run-pending-stop-drops-queued-exit` fails only when the test drives the dispatcher
   directly (with a real master and node agent the branch merged in 3 of 3 runs); `git-provider-refusal-taken-as-conflict`
   uses scripted provider answers; `node-relay-continuation-no-input` uses a stand-in CLI, not a container.
4. Settle the three VM-1993 suspicions that are still open, then continue the hunt from `parts/notes/`, first where nothing was reached: the master's node service, `workspace.ts` and
   the Docker socket proxy on the node, registry and MCP, kubernetes and portainer targets, webhooks and provider sync,
   placement and resources, the model catalog diffs (VM-2217, VM-2218).
5. `node T/render.mjs` rebuilds `findings.md`. Start three or four reviewers at a time, not ten: this run
   reached its context warning (300k tokens) nine minutes after it had started ten.
