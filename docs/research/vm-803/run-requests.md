# VM-803 — Classification of every "Run request" so far

Source: artifact `01M94X8Z7F6ACKVX10SB4X59CM` on VM-803, an export of every vibe-machine inbox item titled
`Run request` made by the project controller on 2026-12-06 05:29Z (49 items; a run token sees only 3 of them, see
`packages/master/src/inbox/service.ts:265`). Items 1–47 are the 47 the task counted; 48 and 49 came later (49 is this
run's own export request). The raw export is not committed: item contexts can name hosts of the installation.

Classes:

- **A — missing right:** the run could have done it itself, scoped to its own work. Some of these rights exist in the
  API already and only the prompt sent the run to the controller (see the proposal, §2.3).
- **B — platform bug:** no right would have helped; the platform should not have needed a request.
- **C — legitimate decision:** owner decisions, project/host configuration, planning. Some are not requests at all
  (heads-ups, information) or are requests for later ("when X merges/deploys"): these need the notice and follow-up
  mechanisms of the proposal, not a controller turn now.

Targets (`T-…`) are the backlog tasks of the proposal's phased plan: T-spec VM-878, T-notes VM-879, T-filing
VM-880, T-gate VM-881, T-notices VM-882, T-reads VM-883, T-images VM-884, T-actions VM-885, T-scope VM-886,
T-followups VM-887, T-cause VM-888, T-review VM-889
([`docs/proposals/VM-803-run-rights.md`](../../proposals/VM-803-run-rights.md), §5).

| # | inbox id | date | run | request | class | cause | covered by / target |
|---|---|---|---|---|---|---|---|
| 1 | `01M8SJRH9CXJCX4SQAR739VMHG` | 2026-12-01 | dev | VM-231: pass the project's registry access to the deploy-target socket | A | task note on another task (also: a dev run may file the follow-up itself) | T-notes; right to file exists today (prompt sent it to the controller) |
| 2 | `01M8SKMQ8Y17BZF27K2GQNW0BS` | 2026-12-01 | test | VM-231 and VM-293 are in review but not merged into main | B | unmerged review work of a run killed after finishing | VM-313, VM-312, VM-529 (done) |
| 3 | `01M8SMKZ628QP2YZSW787H0R0A` | 2026-12-01 | dev | Add the cluster-it gating to VibeMachine's test prompt; extend cluster-it with cordon/drain … | C | project prompt config (prompt_builder.test.extra) + note on VM-5 | config stays controller/owner; note part: T-notes |
| 4 | `01M8SMNCRZK2B05TB1JSDYSMG5` | 2026-12-01 | dev | Add VM-317/VM-318 (subtasks of VM-209) to lane D | B | split subtasks are not lane members | VM-505 (done) |
| 5 | `01M8SMV5BQGY8DZBMW50WCQWBS` | 2026-12-01 | dev | After VM-303 merges: drop VibeMachine's resources.limits.memory_mb = 8192 workaround | C | deferred config change after a merge/deploy | T-followups |
| 6 | `01M8T3EBYZSH5DEXVS511CXWRD` | 2026-12-02 | dev | Re-word VM-198 acceptance: amd64 node image no longer built from master sources | A | edit acceptance of a task the run worked on (+ internal HOST-RULES change) | right exists (PATCH), prompt forbade it: T-notes prompt line, T-scope (related tasks) |
| 7 | `01M8T554QYNG8R24HJWB4Y6QQ6` | 2026-12-02 | merge | Merge runs cannot git fetch origin (no read credentials) | A | git read credentials for merge runs | VM-237 (done); every run type: VM-804 |
| 8 | `01M8TEW99TH88PDP4YAE9J4965` | 2026-12-02 | research | File the 26 remaining VM-350 UI audit findings (bulk file ready) | A | file tasks beyond the research guard | VM-445 guard raise (done) + T-filing (bulk for runs) |
| 9 | `01M8V6NN411AXY1K2EG7NFS72H` | 2026-12-02 | test | Test run 01M8V6N8 was handed a ready feature (VM-458) by vibem next | B | vibem next hands a test run a ready feature | VM-467 (done) |
| 10 | `01M8V9KAX01RQDDCEJ6WXTSW2F` | 2026-12-02 | test | Close VM-162 (browser pass of VM-76..79): done by test run 01M8V8BY | B | test run handed a ready test task it cannot finish | VM-467 case 2 (done) |
| 11 | `01M8VDXJPBTDBWXBKH3NKE8TWJ` | 2026-12-02 | test | Merge the tip 9f22a5ff of vibem/run-01M8V4M02DQD7MRM0DE0RCJA3N into main (VM-442 missing) | B | merge run merged a stale tip (could not fetch the newer push) | VM-787 (done), VM-804 (fetch after session start) |
| 12 | `01M8VDXTND7SMGQ5H7QYHQPY0V` | 2026-12-02 | dev | VM-136: note that its open root part is covered by VM-347 | A | note on another task (scope of VM-136) | T-notes |
| 13 | `01M8VH1246W4Y88DTW2HBFV11D` | 2026-12-02 | test | vibem next in a test run hands out a ready (development) task | B | vibem next hands a parallel test run ready work | VM-467 case 3 (done) |
| 14 | `01M8VT9JYK9PT2PNQG28KKN5C4` | 2026-12-02 | dev | After VM-225 merges: set allow_tasks on VM-434 (research audit that files tasks) | C | allow_tasks widens a task's rights (+ deferred until VM-225 merges) | stays controller/owner; moot with T-filing; deferral: T-followups |
| 15 | `01M8VTX8YABRZJR6Z5F28XVPR7` | 2026-12-02 | dev | Add VM-262's design follow-up to VM-217's acceptance | A | add an acceptance criterion to another task | T-notes (proposed acceptance as a note the task's next run reads) |
| 16 | `01M8W0PA4VKT6CXJX1YEMJ5HH6` | 2026-12-02 | dev | Dev run 01M8W0NF got no task from vibem next while 102 tasks are ready | B | lane runs start without work | VM-505 (done) |
| 17 | `01M8W0PHFVV065G47RHF8SSFN4` | 2026-12-02 | dev | Dev runs start with no actionable task while the review queue holds 14 tasks | B | dev runs start with nothing actionable | VM-505 (done) |
| 18 | `01M8W2P98AG5YNKA3QPBYB2YP5` | 2026-12-02 | dev | Flaky-tests run blocked: review queue full (18 > 15), cannot start VM-168 | C | raise alternation.test_review_threshold for a planned batch | config stays controller/owner; VM-305 switch (done) |
| 19 | `01M8WCC343SXGB6MRH57H2ZRPX` | 2026-12-02 | test | Test run 01M8WCAN is stuck on VM-511 (unmerged, VM-526 in progress) | B | test run stuck on an unmerged review task | VM-529 (done) |
| 20 | `01M8WHW5NRQAKZH8V7BAY6JBZX` | 2026-12-02 | research | File a dev task: SPEC §6.2.1 + design harness text from VM-524's findings | A | research run files a dev task (no allow_tasks) | T-filing |
| 21 | `01M8XMJTTCFNMA7YA5KFBGKT8A` | 2026-12-03 | dev | Remove leftover image tag vibemachine:vibem-test-bundle on node steamdeck | A | remove an image tag the run created | T-images |
| 22 | `01M8XPGACX3X4E48B2EASGEDD0` | 2026-12-03 | dev | Add to VM-560: full e2e (8 workers) in run 01M8XJNHPPP905T12JZWAPQ845 had 9 flaky + 3 load-o… | A | append test evidence to another task | T-notes |
| 23 | `01M8XXWGHWS2SNT59MAXFVCQAH` | 2026-12-03 | dev | Recreate the steamdeck node container with --memory 512m after VM-592 is deployed | C | node container memory change on the host, after a deploy | owner (node/host); deferral: T-followups |
| 24 | `01M8XY891WZ5BFJJXSG1NDH5DP` | 2026-12-03 | research | Triage P1 security bug VM-603 (history revert bypasses danger-switch password and owner-only… | C | triage: backlog to ready and priority of a P1 security bug | stays controller; T-filing lets the finder set priority, T-notices sends a triage notice instead of a request |
| 25 | `01M8XZCCT5ZPFT147XZ3X6TAV7` | 2026-12-03 | research | File 19 more UI-audit bugs from VM-597 with one vibem task bulk | A | bulk filing of 19 research findings | T-filing (bulk create for run tokens) |
| 26 | `01M8Y8MZVNGKVC9S5S2TPE12M7` | 2026-12-03 | dev | Merge the lost run's branch vibem/run-01M8XVR0ENRF09YZW95BXD8277 into main (9 commits: VM-46… | B | lost run's branch never merged | VM-632, VM-646 (done) |
| 27 | `01M8Y9T89T674TCS7D3XCT8G11` | 2026-12-03 | dev | Move VM-564 to review with VM-560 | B | review gate refuses moving a task the run already fixed | T-gate (new bug) |
| 28 | `01M8YDQBKWKKYND9YNYNEKK3GJ` | 2026-12-03 | test | Release VM-460/461/462/557/603/325/326 for testing: their branch is on main | B | lost-run guard ignores a hand-filed merge | VM-654 (done) |
| 29 | `01M8YDXDH155ZZN4TH23YFRHM3` | 2026-12-03 | test | Test run 01M8YDRX stuck: vibem next keeps returning rejected VM-461 (ready/dev) | B | vibem next returns the task a test run rejected | VM-655 (done) |
| 30 | `01M8YJXN0HDKESVMPA6Z0CQZ95` | 2026-12-03 | dev | Remove the interim 'One full gate per test pass' paragraph from prompt_builder.test.extra on… | C | remove an interim prompt paragraph once VM-657 is deployed | config stays controller; deferral: T-followups |
| 31 | `01M8YNG8NR3G20HAJ299ZAZ5HG` | 2026-12-03 | dev | VM-270 passed: amd64 join via registry verified; VM-181 owner check (inbox 01M8S8YSCC7KAEWRA… | C | information only: evidence for an owner check (already resolved) | T-notices (no answer needed) |
| 32 | `01M8YSTN0MVDW2WH5SX3MHBXQF` | 2026-12-03 | test | Purge core.38601 (2.3 GB core dump) from main's history before any publish | C | owner decision: history rewrite (duplicate of #33) | owner |
| 33 | `01M8YT8Z4KENJXR8QPFB1CKPZW` | 2026-12-03 | dev | Owner decision: rewrite main's history to drop core.38601 (VM-678) before any public push | C | owner decision: history rewrite to drop a core dump | owner |
| 34 | `01M929RZWD0MZTV32WZ5YNJ3TQ` | 2026-12-05 | dev | Move VM-760 to review (fix committed 0e3d010c on run 01M928G4) | B | review gate refuses moving a task the run filed and fixed | T-gate (new bug) |
| 35 | `01M92FX10D5HXYC1KCJ7XPHMGR` | 2026-12-05 | dev | Check placement: project resources.limits.pids 4096 also reserves 4096 pids per run until VM… | C | project resources config (requests.pids) | config stays controller/owner |
| 36 | `01M92NJQ41065ECPS5E8V6J6QH` | 2026-12-05 | dev | Remove test images vibem-test-vm752:dev and :ctl on node steamdeck | A | remove test images the run built | T-images |
| 37 | `01M93DTPNSXBTR23XPQXPQ16ZJ` | 2026-12-05 | dev | Place VM-781 (GitHub/GitLab webhooks) or hold it for the integration rework | C | planning: place a task in a lane or hold it | controller/owner |
| 38 | `01M93EZRH6GNDRKQZHD459XDJ3` | 2026-12-05 | dev | Remove 4 test images on node steamdeck: vibem-test-tpl-{node-ts,python-uv,rust,android}:dev … | A | remove test images the run built (~5.5 GB) | T-images |
| 39 | `01M93F3JWY4B6S2GAPK6WC7FPE` | 2026-12-05 | dev | Main-stream run 01M93CF3 touched lane H paths | C | heads-up: a run touched another lane's paths | T-notices |
| 40 | `01M93FD2G67VTMG3A3GBJQAVWB` | 2026-12-05 | merge | VM-785 needs a fresh merge run | B | merge task filed mid-run needs a fresh merge run | VM-787 (done; the scheduler restarted it on its own) |
| 41 | `01M93FD8Y9R5ZPZK0275WDMYHE` | 2026-12-05 | merge | VM-785 is stuck in_progress: please set it back to ready | A | give back a task the run started but could not do | T-actions (release own task) |
| 42 | `01M93FZAC4J44ZVRBKXNMS0YPC` | 2026-12-05 | dev | Heads-up: VM-59 (lane N) touched test fixtures in lane P/M paths | C | heads-up: a run touched another lane's paths | T-notices |
| 43 | `01M93G5WT0TBM1R788AMRNXW12` | 2026-12-05 | merge | VM-788 needs a fresh merge run | B | merge task filed mid-run: branch not fetchable | VM-787 (done), VM-804 |
| 44 | `01M940X8SP7ECYC9CE07V79J2B` | 2026-12-05 | dev | VM-795: build the Repos page machine account / token panel now, or wait for the integration … | C | owner decision: build now or wait for the integration rework | owner |
| 45 | `01M945Z5BBS7H9F7YD8AJ71G9R` | 2026-12-05 | test | Revert VM-26 handoff to its previous version | A | undo its own mistaken overwrite of another run's handoff | T-scope (handoff appends; a run reverts its own write) |
| 46 | `01M949AW32182KEVXRR96W62NE` | 2026-12-05 | dev | Cancel VM-799 as duplicate of VM-800 | A | cancel an owner-filed duplicate | T-actions (cancel duplicates beyond run-filed ones) |
| 47 | `01M94T3DSV2EAASPV4VMVNAA70` | 2026-12-06 | research | VM-801: run the controller transcript scan over all controller/chat runs and attach the report | A | research reads runs and transcripts | T-reads |
| 48 | `01M94V7T17FGFQ7DWVDF47P18Q` | 2026-12-06 | research | VM-801: once the primary-interface question is answered, record the decision as project memory | C | do X when an inbox item is answered (record a decision) | T-followups |
| 49 | `01M94X8K9XPRM114J4JVT1P2A1` | 2026-12-06 | research | VM-803: attach an export of all 'Run request' inbox items to VM-803 | A | research reads the project inbox (this run's export) | T-reads |

## Counts

| | A missing right | B platform bug | C decision | total |
|---|---|---|---|---|
| dev | 9 | 6 | 13 | 28 |
| test | 1 | 8 | 1 | 10 |
| merge | 2 | 2 | 0 | 4 |
| research | 4 | 0 | 1 | 5 |
| **items 1–47** | **16** | **16** | **15** | **47** |
| items 48–49 | 1 | 0 | 1 | 2 |

- **B:** 14 of the 16 are covered by tasks that are done (VM-313, VM-467, VM-505, VM-529, VM-632, VM-654, VM-655,
  VM-787), or by VM-804 for fetching branches pushed after the session started. The two left (#27, #34: the review
  gate refuses to move a task the run has already fixed) are new and filed as T-gate.
- **C:** 3 are only information or heads-ups (#31, #39, #42) and need a notice nobody has to answer. 5 are deferred
  ("after X merges/deploys/is answered": #5, #14, #23, #30, #48) and need a follow-up trigger. The rest are real
  decisions or configuration: #3, #18, #24, #32 (a duplicate of #33), #33, #35, #37, #44, plus the configuration
  part of #14, #23 and #30.
- **A** (17 of 49): 6 are notes or edits on other tasks (#1, #6, #12, #15, #22, #45), 3 are task filing (#8, #20,
  #25), 3 are image cleanup (#21, #36, #38), 2 are task actions (#41, #46), 2 are read access (#47,
  #49), and 1 is git credentials (#7, already fixed by VM-237 and extended to every run type by VM-804).
