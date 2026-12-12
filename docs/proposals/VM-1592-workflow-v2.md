# VM-1592 — Workflow v2: merge per task, cycle size, automatic parallelism, fewer settings

Research task [VM-1592](vibem://task/VM-1592), milestone M27 "Workflow v2: simpler work cycle". Owner request
2026-12-11 (global controller chat); starting point: the controller's review of the current cycle (attached to the
task as `workflow-review.md`). Written 2026-12-11 against `develop` at `94b3a8b9`.

## 1. Question

Design the next version of the work cycle (dev → review → merge → test) for **every** VibeMachine user. It should
have fewer settings and give faster feedback. The owner fixed four decisions (§4.1–4.4) and asked for an
evaluation and design of a fifth idea, the **cycle size** (§4.5). A later note (2026-12-11 16:20) also approved the
**verification levels** as a decision (§4.6). Deliverables: this proposal, and ordered dev tasks in M27 with
acceptance and migration (§9).

## 2. Current cycle in short

```
task:  backlog → ready → in_progress → review → verified → done        (reject: review → ready)

scheduler (every 15 s, per project): one work run at a time, plus lanes and side modes
  mode choice  merge task waiting?                                      → merge
               test due? (forced / every N dev runs / test_max_hours /
                          ≥ test_review_threshold in review / no dev work) → test
               otherwise                                                → dev
dev run:   branch vibem/run-<id> from merge_to → takes tasks with `vibem next` (≤ dev.max_tasks)
           → targeted checks → commit → task to review → … → ends at run length, max_tasks or the review gate
after run: master merges the WHOLE run branch into merge_to (ff, else merge commit; secret scan; untrusted hold)
           conflict → merge task P0 → a separate merge run (new container, fresh clone)
test run:  exclusive by default (dev waits); verifies review tasks that are already merged (≤ test.max_tasks)
lanes:     up to parallel.max_lanes dev streams, each opened by hand by a controller with owned paths
```

Where this lives:

| Piece | Code | Spec |
|---|---|---|
| Mode choice (rule table, counters) | `packages/master/src/runs/mode.ts:78-138` (`chooseMode`, `chooseUnheld`), `:143` (`runCounters`) | SPEC §6.2 (`docs/SPEC.md:1792-1836`) |
| Review-queue gate (409 `review_queue_full`) | `packages/master/src/tasks/review-gate.ts:22-63` | SPEC §6.2 "Review-queue gate" (`docs/SPEC.md:1829-1836`) |
| Post-run merge (whole run branch) | `packages/master/src/runs/merge.ts:243` (`afterRun`), `:282-390` (`merge`), called from `packages/master/src/runs/dispatch.ts:775` (`mergeEnded`) | SPEC §6.5 (`docs/SPEC.md:2221-2259`) |
| Test runs only get merged work (VM-529) | `packages/master/src/tasks/service.ts:462`, `:511`, `:599` | SPEC §6.5 (`docs/SPEC.md:2231-2242`) |
| Agents push their own run branch (VM-806) | git proxy, `run.agent_push` | SPEC §4.2 (`docs/SPEC.md:667-680`) |
| Lanes, tests beside dev, parallel test sessions | `packages/master/src/scheduler/service.ts:312`, `:1046`, `:1101`, `:1133` | SPEC §17.35 (`docs/SPEC.md:5466-5602`) |
| Pause after cycle (drain) | `packages/master/src/projects/pause-points.ts:11-174` | SPEC §6.2 (`docs/SPEC.md:1838-1849`) |
| Prompt blocks for verification and task limits | `packages/master/src/prompts/builder.ts:190-237` (dev), `:284-300` (test) | SPEC §6.3.1 (`docs/SPEC.md:2013-2049`) |
| e2e guard in dev containers (VM-1031) | `packages/master/src/runs/dispatch.ts:905` (`VIBEM_E2E_GUARD`) | SPEC §6.3.1 (`docs/SPEC.md:2040-2046`) |
| Read-time mapping of legacy config keys | `packages/shared/src/config/merge.ts:60-98` (`normalizeConfigLayer`) | — |
| Mode timing (`too_late_in_run`) | `packages/master/src/tasks/deadline.ts:50-80` | SPEC §6.4 |

### 2.1 What the current cycle costs (measured)

Project vibe-machine, the 7 days to 2026-12-11 16:30Z (`vibem run ls --mode dev,test,merge --since …`,
`vibem activity -t run.merged,run.merge_conflict`, `vibem activity -t task.updated`; analysis scripts were run in
the research run, not kept):

| Measure | Value |
|---|---|
| Work runs | 452: 230 dev (140 in lanes), 150 test, 65 merge |
| Dev run length | median 28 min, p90 70 min; tasks per dev run: median 2, mean 3.3, max 12; 16 runs hit `max_tasks` (10) |
| Branch merges after runs | 329 attributed to a run, **66 conflicts (20 %)**: dev branches 29 %, lane dev branches 34 %, main-stream dev 21 %, test 2 %, merge 2 % |
| Conflict rate by dev run length | < 20 min: **13 %** · 20–40 min: 37 % · 40–80 min: 36 % · > 80 min: **53 %** |
| Merge runs | **65 per week**, median 6 min, 1.1 merge tasks each |
| Review → verified | 746 tasks verified, 41 rejected (5 %); median **1.0 h**, p75 1.6 h, p90 2.4 h |
| Dev context use at the end of the run | ≤ 37 % of the 1M window even at 8+ tasks (median 24 %) |

The longer a run branch lives, the more likely it conflicts: 13 % below 20 minutes against 53 % above 80 minutes.
Merge runs (65 per week) are the direct cost of that. Per-task merging keeps every branch short-lived.

## 3. Options considered

The owner fixed the direction (§4.1–4.4), so the options here cover *how*, not *whether*.

| Topic | Option | Trade-offs | Verdict |
|---|---|---|---|
| Who merges a task | **A1** dev run brings in `merge_to`, pushes, master merges at `task review` | Uses VM-806 agent push and the existing merge queue; the dev run resolves conflicts in its own context; small diffs | **chosen** |
| | A2 master rebases the task's commits on `merge_to` | No agent time, but rebase means force-pushes (forbidden, VM-806) and the master cannot resolve conflicts | rejected |
| | A3 one branch per task (`vibem/task-<key>`) | Clean history, but N branches per run, a new branch protocol and proxy rules (VM-806: one branch per run, owner-confirmed) | rejected |
| Cycle bookkeeping | **B1** explicit cycle record (`cycles` table, `tasks.cycle_seq`) | Needs a migration; gives the UI, pause-after-cycle and metrics one shared object | **chosen** |
| | B2 derive a cycle from timestamps (as-of-start rule) | No migration, but the UI and metrics need to re-derive it everywhere, and pause-after-cycle stays a separate idea | rejected |
| Room for parallel dev runs | **C1** reserve when a task starts, in one DB transaction; the scheduler starts a dev run's first task at dispatch | No overshoot; same pattern as test claims (VM-333) and merge runs' tasks at dispatch (§6.5) | **chosen** |
| | C2 count active dev runs as "1 each" | Over- or under-reserves when a run does several tasks | rejected |
| Picking parallel tasks | **D1** footprint (path prefixes) from lane globs, an optional `paths` field, paths in the text, and paths changed by related merged tasks; overlap test reused from lanes (VM-300) | Cheap, no model calls, gets better as per-task merges record exact paths | **chosen** |
| | D2 ask a model to predict files | Costs the owner's limits for every pick (hard rule 5) | rejected |

## 4. The new cycle

### 4.1 Merge per task (owner decision 1)

**Flow** (dev runs, `integration: direct` repos):

1. The agent commits the task's work.
2. `vibem task review <KEY>` (CLI, inside a run that has `VIBEM_GIT_PUSH_BRANCH`) does, for each writable repo with
   commits since its last integration:
   - `git fetch origin <merge_to>`. If `origin/<merge_to>` is already in `HEAD`, go on.
   - Otherwise `git merge --no-edit origin/<merge_to>`. If the merge is clean **and** no file was changed on both
     sides, go on. If it conflicts, or both sides touched the same files, stop with exit 3 `behind_merge_to`: the
     files, "resolve, re-run the tests of the touched files, commit, then `vibem task review <KEY>` again". The
     agent knows its own change, so it resolves the conflict in the same context, with no new container or clone.
   - `git push` of the run's own branch (VM-806 proxy rules: own branch, no force).
3. `POST /tasks/:id/review` with `integrate: [{repo, sha}]`. The master puts the merge in the project's merge queue
   (`MergeService.queue`, `merge.ts:213`), runs the secret scan (VM-1133) and merges `sha` into `merge_to`:
   fast-forward, else a clean merge commit when `merge_to` moved in the meantime. It **does not delete** the run
   branch while the run is active. The answer waits for the result (≤ 2 min):
   - merged → the task goes to `review` with `merged: {<repo>: {sha, at}}`, and event `task.merged`.
   - conflict (another task merged in between) → 409 `merge_conflict {repo, files}`; the task stays
     `in_progress` and the agent repeats step 2.
   - After 3 failed attempts on one task, or with `--no-merge`, the task goes to `review` **unmerged**. The run's
     end merge and, on conflict, a merge task handle it (today's path, VM-529 dependency).
4. The run takes the next task, still on the same branch, which now equals (or contains) `merge_to`.

**What stays as it is:**
- The post-run merge (`mergeEnded`, `dispatch.ts:775`) still runs at the end of the run. It merges only the
  **leftovers**: commits after the last per-task merge (handoff edits, a stopped or limited run's partial work, as
  today). It also deletes the run branch. Failed runs still do not merge, but they now lose at most their current task.
- **Untrusted runs** (VM-856): no per-task merge. `task review` answers "held for the owner: merges after approval"
  and the run-end hold applies unchanged.
- **`integration: pull_request`** repos keep one pull request per run in phase 1 (§8, open question 3).
- **Test, merge, research and design runs** keep the run-end merge (their conflict rate is 2 %, see §2.1).
- **Merge runs** remain the fallback for what a dev run could not merge: tasks that stayed unmerged, lost runs'
  salvaged branches (VM-528), terminals, and held merges. Their prompt, `merge-rules` and batching (VM-327) do not
  change.
- **Lanes** pause only on a fallback merge task, as today. A per-task conflict is resolved inside the run and never
  pauses a lane.

**Test runs see each task as soon as it is in review.** The VM-529 rule ("skip a review task whose run is still
active") becomes "skip a review task without a `merged` record that covers its repos". A task merged per task is
test work while its dev run goes on.

**Multi-repo tasks** (workspace + internal): each repo merges on its own, in the project's queue. A conflict in one
repo answers 409 for that repo only; repos already merged stay recorded, so the retry only redoes the rest.
Idempotence: when the answer is lost and the agent repeats, a `sha` already contained in `merge_to` is
`up_to_date`.

**History:** the agent's `git merge origin/<merge_to>` adds "Merge branch 'develop' into vibem/run-…" commits when
`merge_to` moved. That is the price of no force-pushes. The master's own merge is then nearly always a
fast-forward.

### 4.2 Automatic parallelism (owner decision 2)

One owner-only setting **`parallel.dev_runs`** (1–8, default 1) replaces `parallel.max_lanes`. It is the total
number of dev runs of a project, lanes included.

**Scheduler.** Per pass, while active dev runs < `parallel.dev_runs` and the filling cycle has room (§4.5): pick a
candidate task and start a dev run **with that task started at dispatch** (as merge runs do today, §6.5). The
reservation happens in the same transaction as the room check, so N runs never overshoot. Lanes first (one run each,
their own tasks, as today); then the **auto stream** gets the rest of the N runs.

**Candidate task** = the first actionable dev task (priority, then age) that:
1. is not linked by `depends_on` (either direction, transitively) or by parent/child to a task in progress in another
   run (actionability already covers its own dependencies, VM-923); and
2. has a **footprint** that overlaps no footprint of a task in progress in another run.

**Footprint** = a set of path globs, from the first source that gives one:
1. the owned paths of the task's lane;
2. a new optional task field `paths` (globs; `vibem task add --paths`, UI, controllers; runs that file tasks are
   asked to set it);
3. repo-relative paths and file names named in the title, description or acceptance (regex, cut to two directory
   levels below a package root, e.g. `packages/web/src/pages/**`);
4. **learned**: the directories that merged tasks sharing the parent, milestone or a label changed. Per-task merges
   record each task's exact changed paths (§4.1), so this source keeps getting better.

Overlap uses the lanes' conservative segment-by-segment glob test (VM-300, SPEC §17.35 `docs/SPEC.md:5492-5495`).
**Hot files** are not part of any footprint: lockfiles, generated docs (`docs/CONFIG.md`), and files that more than
30 % of the last 100 merged tasks changed (in this repo, e.g. `docs/SPEC.md`). Per-task merges resolve those. A task
with **no** footprint is allowed beside others. The metrics in §7 tell whether that needs tightening.

**Inside a run** the same filter applies: `vibem next` of an auto-stream dev run skips tasks that overlap or depend on
another run's task in progress. The reason names the overlap: "VM-12 overlaps VM-9 in progress (packages/web/src/pages)".
When only such tasks are left, the run ends with that reason, and the scheduler starts nothing new for them until the
blocking task is merged.

**Manual lanes stay** as an option for power users (owned paths, ordered lanes, `wait_for_merge`, model/node per
lane). A controller opens them as today, up to `parallel.dev_runs`. Workshops keep one stream.

### 4.3 Tests beside dev: one setting (owner decision 3)

**`parallel.tests`**: `beside_dev` | `exclusive`, owner-only. It replaces `parallel.concurrent_test`.
**`parallel.test_sessions`** (1–8) is `parallel.max_test_sessions` renamed; the rule "2 unclaimed tasks per extra
session" stays.

**Default: `beside_dev`.** With per-task merges every review task is already on `merge_to`, so a test pass never
waits for a run to end, and the reason `exclusive` exists today (tests must see merged `main`, SPEC §17.35
`docs/SPEC.md:5479`) disappears. The as-of-start rule (a pass verifies `merge_to` as it was when the session
started; fixes `git pull --rebase`) and "one full gate per pass" (VM-657) stay. `exclusive` stays for small single
nodes where a test run beside a dev run does not fit. Resource fit, node `max_runs` and `cluster.max_parallel_runs`
still decide what actually starts.

### 4.4 Removed, derived and internal settings (owner decision 4)

- **Removed:** `alternation.test_every_runs` (off since task 532, nobody uses it). `alternation.review_gate`: the
  gate is now always on (§4.5, "cycle full"). `schedule.mode_windows.{dev,test,merge}`: use `schedule.work_windows`.
- **Derived from `modes.<m>.max_run_minutes`** for all five modes:
  `min_minutes_for_new_task = min(30, ⌊max_run_minutes / 4⌋)`, `warn_before_minutes = min(15, ⌊max_run_minutes / 4⌋)`.
  This equals today's defaults for dev (120 → 30/15) and test (60 → 15/15). Small changes: merge 30 → 7/7 (was
  0/15; a merge run takes its tasks at dispatch, VM-327, so this does not matter), research/design 90 → 22/15 (was
  20/15). The prompt preview and the Settings page show the derived values.
- **Internal constants:** `duplicates.window_minutes` = 10, `runs.background_hold_minutes` = 10,
  `runs.leftover_grace_minutes` = 5, `failures.diagnoses_per_hour` = 6 (today's defaults), in
  `packages/shared/src/constants`.

Migration of set values: §6.

### 4.5 Cycle size (the owner's idea, evaluated and designed)

**Verdict: adopt.** One setting, **`cycle.size`** (default 10), replaces `prompt_builder.dev.max_tasks`,
`prompt_builder.test.max_tasks` and `alternation.test_review_threshold`. `alternation.test_max_hours` becomes
**`cycle.max_hours`** (default 4). The whole `alternation` namespace goes.

**One term: "cycle".** A cycle is a numbered batch of at most `cycle.size` tasks that dev runs take and one test pass
verifies. The same object backs the review gate, the test trigger, pause after cycle, the UI and the metrics.

```
cycle states:  filling ──(size reached / closed early)──▶ full ──(nothing in progress)──▶ testing ──▶ done
               │ dev takes tasks into it                       test pass verifies its review tasks
closed early:  cycle.max_hours since its first task reached review · no dev work left · pause after cycle
```

- **Joining.** A task joins the filling cycle when a dev run starts it (`tasks.cycle_seq`). It leaves while the
  cycle is still filling if it goes back to `ready`, `blocked`, `waiting` or `backlog`. **Room** = `cycle.size` −
  tasks in the filling cycle. Room is checked and the task started in one DB transaction (`tasks/next`,
  `tasks/:id/start`, and the scheduler's start at dispatch). That is how N parallel runs share one cycle without
  overshooting (§4.2): a queued dev run already holds its slot.
- **Full.** With no room, `tasks/next` and `start` of another task answer 409 **`cycle_full`** (`review_queue_full`
  stays as an alias for one release). The prompt says: finish the current task, hand it over, end the run. That is
  today's review gate, always on. A run's own unfinished task and tasks it filed itself (VM-881) stay allowed.
- **Testing.** A test pass starts for a full cycle once none of its tasks is in progress, or at once when the cycle
  was closed early (its tasks still in progress move to the next cycle). It verifies the cycle's review tasks,
  oldest first: **at most `cycle.size`** by construction. Parallel test sessions split the cycle by claims
  (VM-333). A cycle task that is still unmerged (fallback merge task) does not hold the pass; when the pass ends it
  moves to the next cycle.
- **Rejected tasks** go back to `ready`, leave the cycle and join a later one when a dev run takes them again.
- **Next cycle.** `parallel.tests: exclusive`: the next cycle opens when the previous one is done (dev waits while
  tests run, as today). `beside_dev`: it opens as soon as the previous one is full, so at most one cycle is filling
  and one is testing. Unverified work is therefore at most 2 × `cycle.size`.
- **Side-mode and merge tasks** in review (research, design, merge tasks) ride along with the next test pass but do
  not take dev room. Designs waiting for their review item and tasks behind an owner's merge hold (VM-856, VM-1540)
  count for neither, as today (`review-gate.ts:38-39`).
- **`require_test_verification: false`**: no test runs, so cycles have no limit and `cycle.size` is hidden in the UI.

**Mode choice v2** (replaces `chooseUnheld`, `mode.ts:102-138`):

```
merge task actionable                                    → merge (beside dev, unchanged, VM-506)
a cycle is ready to test (full & nothing in progress,
  or closed early) and tests may start (§4.3)            → test (up to parallel.test_sessions)
filling cycle has room and a dev task is actionable      → dev  (up to parallel.dev_runs, §4.2)
```

The time trigger counts from the oldest unverified review task, not from the end of a run (VM-771's "untested work
is never older than max_hours", now per task).

**The owner's open questions, answered:**

1. *Context window and run length without a per-run task limit.* The run length stays the hard limit, together with
   `too_late_in_run` (derived, §4.4). Data (§2.1): even runs with 8+ tasks end at ≤ 37 % of a 1M window; Claude
   Code and Codex compact on their own. A dev run can take at most `cycle.size` tasks of one cycle, and with
   `beside_dev` the next cycle's room frees only after a test pass. **No user-facing per-run cap.** Instead an
   internal guard: when the run's last reported `context_tokens` exceeds 60 % of its `context_window`, `vibem next`
   answers `context_full` (finish, hand over, end). It never triggered in last week's data, so it is a safety net,
   not a setting.
2. *Several parallel dev runs sharing one cycle.* Room is a reservation taken when a task starts, in one transaction,
   and the scheduler starts each new dev run's first task at dispatch. With room 1 and 3 idle streams, exactly one
   run starts. A run that asks for its next task after another run took the last slot gets `cycle_full` and ends
   after its current task.
3. *Interaction with merge per task.* Per-task merges are what make `beside_dev` safe and the cycle meaningful: a
   cycle task in review is on `merge_to` at once, so a test pass can start the moment the cycle is full instead of
   waiting for runs to end.
4. *Interaction with parallel test sessions.* Sessions split one cycle by claims; the first session is the gate
   session (VM-657). A cycle smaller than 2 × sessions starts fewer sessions (existing rule).
5. *Interaction with pause after cycle.* It now means "pause after **this** cycle": the filling cycle is closed at
   once (no new tasks), the point fires when the closed cycle (and one still testing) is done and no merge is in
   flight. `fixups: include` lets dev runs take the cycle's rejected tasks before it fires, as today (VM-945). The
   drain logic in `pause-points.ts` keeps its trigger and reads the cycle instead of collecting ids.

### 4.6 Verification levels (owner decision, note of 2026-12-11 16:20)

**Dev — `prompt_builder.dev.verification`: `minimal | targeted | full`** (the key stays; its value set changes).
`prompt_builder.dev.ui_checks` (`changed_pages | off`) stays separate.

| Level | Before each task's merge (`task review`) | e2e guard (VM-1031) |
|---|---|---|
| `minimal` | Typecheck/build of the touched packages and lint of the changed files; only tests the task added or changed | on |
| `targeted` (default) | `minimal` + the tests covering the touched files and packages, one test command at a time | on |
| `full` | `targeted` + the project's full quality gate (skipped for docs-only changes), including e2e | **off** (open question 1) |

**Test — `prompt_builder.test.verification`: `queue | full`** (new key).

| Level | What one test pass runs |
|---|---|
| `queue` | Per cycle task: its acceptance by hand, the tests covering its changed files, the e2e specs its handoff names plus the affected tier (`scripts/e2e-select.mjs`-style), browser checks of the pages it changed. No full suites, no exploration. |
| `full` (default) | `queue` + the full suites and quality gate once per pass (the gate session, VM-657), browser checks of the app, exploration of `prompt_builder.test.focus`. |

Browser checks are part of the level. A project with no web UI skips them (the harness says so), which replaces
`browser_checks: never`.

**Mapping of today's keys** (per layer; the strongest setting wins):

| Today | New |
|---|---|
| `dev.allow_e2e: true`, or `dev.full_gate: always \| if_code_changed` | `dev.verification: full` |
| `dev.verification: full` (unit suite once, no e2e) | `full` (note: now the full gate including e2e, per task) |
| `dev.targeted_tests: false` | `minimal` |
| `targeted_tests: true`, `verification: targeted`, `full_gate: never`, `allow_e2e: false` | `targeted` |
| `test.full_suite: every_session \| when_review`, `test.browser_checks: always` | `test.verification: full` (a test pass always has a cycle now, so `when_review` equals `every_session`) |
| `test.browser_checks: never` | `full` (note: browser checks run only when the project has a UI) |

## 5. Settings: old → new

Every key the review lists (attachment §2), plus the side-mode, cap and run-length keys of the same cycle.
Fates: **keep**, **rename**, **merge into** (several become one), **derive**, **internal** (a constant, no
setting), **remove**.

| Group | Key today | Default today | Fate | New key / rule |
|---|---|---|---|---|
| Statuses | `require_test_verification` | true | keep | — |
| Statuses | `review.complete_parent_on` | done | keep | — |
| Statuses | `review.stale_after_hours` | 6 | keep | — |
| Test choice | `alternation.test_review_threshold` | 10 | merge into | `cycle.size` (10) |
| Test choice | `alternation.test_max_hours` | 4 | rename | `cycle.max_hours` (4) |
| Test choice | `alternation.test_every_runs` | null | remove | — |
| Test choice | `alternation.review_gate` | true | remove (behaviour) | `cycle_full` is always on |
| Parallelism | `parallel.max_lanes` | 1 | merge into | `parallel.dev_runs` (1; total dev runs, lanes included) |
| Parallelism | `parallel.concurrent_test` | false | merge into | `parallel.tests` (`beside_dev` default \| `exclusive`) |
| Parallelism | `parallel.max_test_sessions` | 1 | rename | `parallel.test_sessions` (1) |
| Parallelism | `modes.research.concurrency`, `modes.design.concurrency` | 1 | keep | shown in the Parallelism group |
| Parallelism | `cluster.max_parallel_runs` | 2 | keep | cluster cap, linked read-only from the section |
| Parallelism | `cluster.slice_hours` | 4 | keep | — |
| Dev | `prompt_builder.dev.max_tasks` | 10 | merge into | `cycle.size` (+ internal `context_full` guard) |
| Dev | `prompt_builder.dev.targeted_tests` | true | merge into | `prompt_builder.dev.verification` |
| Dev | `prompt_builder.dev.verification` | targeted | keep (values `minimal \| targeted \| full`) | — |
| Dev | `prompt_builder.dev.full_gate` | never | merge into | `prompt_builder.dev.verification` |
| Dev | `prompt_builder.dev.allow_e2e` | false | merge into | `prompt_builder.dev.verification` (guard on below `full`) |
| Dev | `prompt_builder.dev.ui_checks` | changed_pages | keep | — |
| Dev | `prompt_builder.dev.subagents` | null | keep | — |
| Test | `prompt_builder.test.max_tasks` | 10 | merge into | `cycle.size` |
| Test | `prompt_builder.test.full_suite` | every_session | merge into | `prompt_builder.test.verification` (`queue \| full`, default full) |
| Test | `prompt_builder.test.browser_checks` | always | merge into | `prompt_builder.test.verification` |
| Test | `prompt_builder.test.may_write_tests` | true | keep | — |
| Test | `prompt_builder.test.focus` | [] | keep | — |
| Merge | `prompt_builder.merge.max_tasks` | 20 | keep | — |
| Merge | `prompt_builder.merge.ask_owner` | product_decisions | keep | — |
| Side modes | `modes.research.max_tasks`, `modes.design.max_tasks` | 3 | keep | (side runs have no cycle) |
| Time ×5 | `modes.<m>.max_run_minutes` | 120/60/30/90/90 | keep | — |
| Time ×5 | `modes.<m>.min_minutes_for_new_task` | 30/15/0/20/20 | derive | `min(30, ⌊max_run_minutes/4⌋)` |
| Time ×5 | `modes.<m>.warn_before_minutes` | 15 | derive | `min(15, ⌊max_run_minutes/4⌋)` |
| Windows | `schedule.work_windows` | [] | keep | — |
| Windows | `schedule.mode_windows.dev/test/merge` | [] | remove | — |
| Pause | pause points / pause after cycle / project pause | — | keep | "after cycle" = after **this** cycle (§4.5) |
| Guards | `stall.limit`, `stall.cooldown_minutes` | 3 / 60 | keep | — |
| Guards | `failures.auto_diagnose` | act | keep | — |
| Guards | `failures.diagnoses_per_hour` | 6 | internal | 6 |
| Guards | `duplicates.enabled`, `duplicates.threshold` | true / 0.85 | keep | — |
| Guards | `duplicates.window_minutes` | 10 | internal | 10 |
| Runs | `runs.background_hold_minutes` | 10 | internal | 10 |
| Runs | `runs.leftover_grace_minutes` | 5 | internal | 5 |
| Repos | `merge_to`, `default_branch`, `integration`, `agent_branch_pattern`, `push_allow`, `push_deny` | — | keep | — |
| Terminal | `terminal.merge` | auto | keep | — |
| Other | `retrospective.every_tasks` | off | keep | — |

**Counts:** 17 keys of the cycle's own groups go away for users (`test_every_runs`, `review_gate`, 3 mode windows, 4
internals, `dev.max_tasks`, `test.max_tasks`, `targeted_tests`, `full_gate`, `allow_e2e`, `full_suite`,
`browser_checks`, `test_review_threshold`). The 10 per-mode timing keys become derived. 4 keys are renamed or merged
(`max_hours`, `dev_runs`, `tests`, `test_sessions`) and 2 are new (`cycle.size`, `test.verification`). Owner-only
stays as it is: everything under `parallel.*` (SPEC §17.35 `docs/SPEC.md:5509`); `cycle.*` is open to controllers,
as `alternation.*` is today.

## 6. Migration of existing configs

**Principle (owner): migrated or dropped with a note, never silently reinterpreted.**

1. **Read-time mapping** in `normalizeConfigLayer` (`packages/shared/src/config/merge.ts:68`), the mechanism that
   already maps `resources.mem_limit_mb` and `updates.channel: main` and drops `registry.prebuild_node_images`. It
   maps each layer on its own (global, project, mode and task overrides), so inheritance keeps its meaning. An
   explicit new key in the same layer wins.
2. **One-time sweep at master start** (`config.migrated` event): rewrites every stored layer to the new keys as a new
   config **version** (history and revert work as for any change), then sends **one low-urgency notice per layer**
   that lists every change:
   - "`alternation.test_review_threshold` 20 → `cycle.size` 20"
   - "`prompt_builder.test.max_tasks` 100 dropped: a test pass verifies one cycle (`cycle.size` 20)"
   - "`schedule.mode_windows.test` 22:00-06:00 dropped: mode windows are gone; `schedule.work_windows` still applies"
   - "`runs.background_hold_minutes` 20 dropped: now fixed at 10"
   - "`alternation.review_gate` false dropped: dev runs always stop at a full cycle"
   - "default changed: tests now run beside dev (`parallel.tests: beside_dev`); set `exclusive` to keep the old way"
     (only for layers that never set `concurrent_test`; a layer that set `false` gets `exclusive` written)
   - "`modes.merge.min_minutes_for_new_task` 0 dropped: derived from the run length (now 22)"
3. **Old keys in patches** (old CLI, controller prompts, scripts): accepted and mapped for one release, with
   `deprecated: [{key, use}]` in the answer (the CLI prints it). After that they are refused with 400
   `validation_failed` and "renamed to `<key>`".
4. **Edited mode prompts** (prompt store hash not a known default) keep their text. The sweep's notice names the
   projects whose dev or test prompt was edited and does not mention per-task merge or cycles.
5. **API.** `next-mode` / `GET /scheduler` `inputs.alternation` becomes `inputs.cycle {seq, state, size, tasks,
   room}`; `review_queue_full` stays an alias of `cycle_full` for one release.

**vibe-machine after the sweep** (values from `vibem config get … --explain`, 2026-12-11): `cycle.size` 20 (from the
threshold), `cycle.max_hours` 2, `parallel.dev_runs` 8 (from `max_lanes`, open question 2), `parallel.tests`
beside_dev (default change, noted), `parallel.test_sessions` 2, `prompt_builder.dev.verification` targeted (from an
explicit `full_gate: never`), `prompt_builder.test.max_tasks` 100 and `alternation.review_gate` true dropped with
notes. Run lengths unchanged; derived: test runs take no new task in their last 30 min (was 15).

## 7. UI: section "Work cycle"

**Settings** (global and project) gets one section, **Work cycle**, which replaces "Testing and merging cadence" and
takes the cycle keys out of "How agents work" and "Resources and parallelism" (`docs/CONFIG.md:97`, `:265`):

| Group | Controls |
|---|---|
| **Cycle** | Cycle size (Basic), Test at least every (h); a live line: "Cycle 14 · filling 6/10 (3 in progress, 3 in review) · cycle 13 testing (2 sessions)" |
| **Tests** | Tasks need a test run (require_test_verification) · Test verification (queue/full) · Tests run beside dev / exclusive (owner-only) · Test sessions (owner-only) · May write tests · Focus |
| **Dev** | Dev verification (minimal/targeted/full) · Browser checks in dev · Subagents |
| **Parallelism** | Dev runs (owner-only) · Lanes (link to Board › Lanes; "optional: fix owned paths or an order") · Research/design runs at once · Cluster cap (read-only, link) |
| **Time** | Run length per mode; under each the derived "no new task in the last 30 min, warning 15 min before the end" |
| **Review and merge** | Complete parent on · Stuck-in-review after (h) · Merge tasks per merge run · Ask you about merge conflicts |

Elsewhere:
- **Project header**: a cycle pill ("Cycle 14 · 6/10"); the Pause menu entry is renamed **Pause after this cycle**.
- **Board**: review cards show `merged` (with the short sha) or `not merged yet`; a cycle filter.
- **Run page**: per-task merges in the Branches card (VM-944) and in the run log (`merge` steps per task).
- **Insights**: the metrics card (§8).

## 8. Risks and how each is measured

Baseline: §2.1. A cycle stats endpoint is the first task (§9, T1), so "before" is recorded with the same code that
measures "after".

| Risk | Measure (from `GET /projects/:id/cycle/stats?days=7`, `vibem cycle stats`) | Baseline | Target after rollout |
|---|---|---|---|
| Merge work does not shrink | merge runs per week; fallback merge tasks per week | 65 merge runs | ≤ 15 |
| Conflicts stay | conflicts per merge (run-end and per task); per-task attempts > 1 | 20 % of run merges | ≤ 5 % reaching a merge task |
| Slower feedback | review → verified (median, p90); cycle time (first start → done) | 1.0 h / 2.4 h | ≤ 1.0 h / ≤ 2.0 h |
| Dev time lost syncing | minutes between the first `task review` call and `task.merged`, per task | — | median ≤ 3 min |
| `merge_to` breaks more often (tasks merge before a test pass) | gate-session failures per week; Nightly red days | measure in T1 | not worse than baseline |
| Parallel picks collide | overlap of actually changed paths between parallel tasks; conflicts on auto-stream per-task merges | lanes: 34 % run-merge conflicts | ≤ 10 % per-task |
| Dev runs idle on a full cycle | minutes with ready dev work, room 0 and no test pass running | — | ≈ 0 with `beside_dev` |
| `beside_dev` overloads small nodes | OOM retries, test-run duration p90, placement refusals for resources | from run history | not worse |
| Migration surprises | owner reverts of migrated keys (config history); notices left unread | — | 0 reverts |
| Context grows without `max_tasks` | `context_tokens / context_window` at the end of dev runs; `context_full` answers | ≤ 37 % | ≤ 60 % (guard) |
| Failed runs lose work | tasks back to ready after a failed or lost run, per failed run | whole run (mean 3.3 tasks) | ≤ 1 |

## 9. Phased plan (M27 dev tasks, ordered)

Each step ships on its own and is sized for one dev run. Docs (SPEC, API, CONFIG via `pnpm docs:config`,
DECISIONS) are part of the task that changes behaviour. All twelve are filed in M27 (`backlog`, label `workflow-v2`) with acceptance and `depends_on` as below.

| # | Key | Task | Depends on |
|---|---|---|---|
| T1 | VM-1600 | Cycle metrics: `GET /projects/:id/cycle/stats`, `vibem cycle stats`, baseline numbers | — |
| T2 | VM-1601 | Config cleanup: remove `test_every_runs`, `review_gate` (behaviour), `mode_windows`; derive the timing keys; internal constants; migration framework (read-time mapping, start sweep with notices and versions, `deprecated` answers) | — |
| T3 | VM-1602 | Verification levels: dev `minimal\|targeted\|full`, test `queue\|full`, e2e guard by level, migration rows | T2 (VM-1601) |
| T4 | VM-1603 | Per-task merge, master: `integrate` on review, queue, `merged` record + `task.merged`, branch kept while active, test selection by merge record, 409 `merge_conflict` | T1 (VM-1600) |
| T5 | VM-1604 | Per-task merge, CLI and harness: `vibem task review` sync/push/integrate loop, 3 attempts, `--no-merge`, dev prompt steps | T4 (VM-1603) |
| T6 | VM-1605 | Leftovers: run-end merge only after the last per-task merge, lanes pause only on fallback merge tasks, salvage and lost runs, untrusted and pull-request paths unchanged | T5 (VM-1604) |
| T7 | VM-1606 | Cycle accounting: `cycle.size`, `cycle.max_hours`, room reservation (transaction, start at dispatch), 409 `cycle_full`, mode choice v2, migration of threshold and `max_tasks`, `alternation` gone | T2 (VM-1601), T5 (VM-1604) |
| T8 | VM-1607 | Cycle record and pause after this cycle: `cycles` table + `tasks.cycle_seq`, states, `GET /projects/:id/cycle`, header pill, `pause-points` on cycles, `context_full` guard | T7 (VM-1606) |
| T9 | VM-1608 | Tests beside dev: `parallel.tests` + `parallel.test_sessions`, default `beside_dev`, test passes take their cycle, migration | T7 (VM-1606), T6 (VM-1605) |
| T10 | VM-1609 | Automatic parallelism (scheduler): `parallel.dev_runs` replaces `max_lanes`, auto stream, dependency + footprint filter from lane globs, `paths` field and text paths, overlap reason in `vibem next` | T8 (VM-1607) |
| T11 | VM-1610 | Learned footprints: changed paths per merged task, learned directories by parent/milestone/label, hot-file exclusion, overlap metric | T10 (VM-1609) |
| T12 | VM-1611 | UI "Work cycle" section, Board merged badges and cycle filter, run page per-task merges, Insights card | T3 (VM-1602), T8 (VM-1607), T9 (VM-1608), T10 (VM-1609) |

Rollout: T1–T6 deliver decision 1 and its savings without touching cycles; T7–T9 deliver the cycle and decision 3;
T10–T11 decision 2; T12 the UI. Each task has its own acceptance; the metrics of T1 are compared after T6, T9 and
T11.

## 10. Open questions (owner)

1. **Dev `full` and e2e.** Should `prompt_builder.dev.verification: full` lift the e2e guard (VM-1031) and run e2e
   per task? Recommended: yes. `full` is for projects without test runs or owners who want dev to prove everything;
   `minimal` and `targeted` keep the guard as behaviour. (Asked: inbox 01M9JZSSKT5RVD8NNDGR1AZDFX, group `VM-1592-cycle`, default a.)
2. **`parallel.max_lanes` → `parallel.dev_runs` for vibe-machine.** The rule maps the value as it is (8). With
   automatic parallelism that means up to 8 auto dev runs, capped today by node capacity (about 5 dev runs at 3 GB:
   steamdeck 4, master 1) and `cluster.max_parallel_runs` 8. Recommended: keep the rule for every user, and set
   vibe-machine to 4 for the first week of T10, then raise it on the overlap metric. (Asked: inbox 01M9JZSSRAS5KVJ3BSP0995EMR, same group, default a.)
3. **Pull-request projects.** Keep one pull request per run in phase 1 (recommended), or open one pull request per
   task later (a follow-up after T6)?

## 11. Sources

Inside the repo (develop at `94b3a8b9`):
- `docs/SPEC.md` §6.1–6.5 (`:1638-2291`), §7 (`:2301-2355`), §17.35 (`:5466-5602`), VM-806 agent push (`:667-680`).
- `docs/CONFIG.md:97-119` (testing and merging cadence), `:22-91` (modes, prompt builder), `:306-310` (parallel,
  cluster), `:371-373` (mode windows).
- `packages/master/src/runs/mode.ts`, `packages/master/src/tasks/review-gate.ts`, `packages/master/src/runs/merge.ts`,
  `packages/master/src/runs/dispatch.ts:775,905`, `packages/master/src/scheduler/service.ts:312,1046,1101,1133`,
  `packages/master/src/tasks/service.ts:462,511,599,1755`, `packages/master/src/tasks/deadline.ts:50-80`,
  `packages/master/src/projects/pause-points.ts`, `packages/master/src/prompts/builder.ts:190-300`,
  `packages/shared/src/config/merge.ts:60-98`, `packages/shared/src/config/schema.ts:253-258,341-392,1381-1391,1495-1557,1942`.
- `docs/DECISIONS.md`: task 532 batching (`:1207`), VM-1031 dev verifies only what it changed, VM-806 agent push.
- Attachment `workflow-review.md` (controller's review, 2026-12-11) and the owner's note on VM-1592 (2026-12-11 16:20).
- Memory: "Workflow v2 direction (owner 2026-12-11)"; "Lanes W/X/Y/Z by code area, max_lanes stays 5" (node
  capacity: dev run requests 3 GB, steamdeck 4, master 1).

Measurements (§2.1): VibeMachine API through the `vibem` CLI, project vibe-machine, window 2026-12-04T16:30Z →
2026-12-11T16:30Z: `vibem run ls --mode dev,test,merge --since … --all --json` (452 runs),
`vibem activity -t run.merged,run.merge_conflict,run.merge_failed --since …` (348 events),
`vibem activity -t task.updated --since … --fields ts,summary,actor` (4,897 events).

No outside sources: the design relies only on VibeMachine's own code, docs and data.
