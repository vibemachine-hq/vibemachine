# VM-803 — Rights of every run type: what runs need so they stop sending Run requests

Research run `01M94X575XEHP2XDGPEN43E414`, 2026-12-06. Task: VM-803 (M5, P1, owner request 2026-12-06, lane R).
Tools and raw results: [`docs/research/vm-803/`](../research/vm-803/) — the rights probe
(moved by VM-878 into the gate as `packages/master/test/rights.e2e.test.ts`, output
[`rights-probe.out.md`](../research/vm-803/rights-probe.out.md)) and the classification of every Run request
([`run-requests.md`](../research/vm-803/run-requests.md)).

## 1. Question

Runs ask the project controller for what they cannot do with `vibem controller request` (an inbox `question` item
plus a controller turn, VM-244, `packages/master/src/inbox/controller-requests.ts:66`). By 2026-12-06 there were 47
such items in vibe-machine (dev 28, test 10, research 5, merge 4). Each one costs a controller turn and owner
attention, and blocks or slows the run. The owner asked for a review of what every run type — dev, test, merge,
research, design, parallel test, chat and both controllers — may do, so that runs get what their job needs. The
task's scope:

1. A rights matrix, run type × capability, showing current vs target with a reason for each change, in SPEC and the
   handoff.
2. The category A rights: implemented with tests and audit, or rejected with a reason. A run must not be able to touch
   other runs' work destructively, and owner-only actions stay owner-only.
3. The category B bugs that are not already covered get filed, plus the category C mechanisms: a non-blocking
   notice, and "do X when Y merges/deploys" follow-ups.
4. New Run requests get tagged by cause, and they are reviewed again after a week.

This is a research run. It writes only under `docs/proposals/**` and `docs/research/**` and changes no product code,
SPEC included. Therefore:

- the matrix below is written to be pasted into SPEC §12 (task T-spec, §5);
- the rights are proposed as small backlog tasks;
- the owner-only proof is a probe test in `docs/research/vm-803/` (green), which T-spec moves into the gate.

Since VM-803 was filed, the owner decided that permissions become configurable per role (memory "Run and controller
permissions are configurable; only the owner changes them", task VM-864, which depends on VM-803). The target matrix
here is VM-864's shipped default. Git rights are already decided and filed (VM-804 clone/fetch/commit for every type,
VM-805 fresh clones, VM-806 push to the own run branch, VM-857 proxy load). This proposal only places them in the
matrix.

## 2. Current state

### 2.1 Who is who to the API

- **Tokens.** The dispatcher mints one token per session (`packages/master/src/runs/dispatch.ts:778-790`):
  - `controller:global` for the global controller;
  - `controller:<project>` for a project controller;
  - `run:<id>` for every other mode: dev, test, merge, research, design and **chat**.
  A parallel test session is an ordinary test run. It differs only in the claim rules (`checkTestClaim`,
  `packages/master/src/tasks/service.ts:1358`).
- **Route scopes.** Every route lists the scopes it accepts (`packages/shared/src/api/routes.ts`, letters O, C,
  C(global), R, N). The guard (`packages/master/src/auth/authorize.ts`) enforces them and confines run and project
  tokens to their own project.
- **Finer rules for run tokens** sit in the services:
  - Task actions: dev `start/review/block`, test `verify/done/reject`, and every other mode gets dev's list
    (`RUN_ACTIONS`, `packages/master/src/tasks/service.ts:121-124`, `checkAction` :1410-1416).
  - Run-locked fields (`RUN_LOCKED_FIELDS`, :176-190): `owner_review`, `max_attempts`, `mode`, `model_override`,
    `requirements`, `allow_tasks`, `status`, `reason`, `source`, `attempts`.
  - Cancelling a task as a duplicate: only tasks that a run of the project created (VM-243, `checkRunCancel`
    :1381).
  - Research and design runs file other types only with `allow_tasks`, and always as `backlog` (VM-225,
    `sideRunGate` :2064).
  - Inbox types a run may create: everything except `owner_task` (:107-111). A run sees only its own items and items
    that link a task (:265).
  - Approvals are owner-only unless danger switch 51 is on (`packages/master/src/inbox/service.ts:486-499`).
  - Docker actions through the API: a run may act on its own run's containers only, never on images or volumes
    (`packages/master/src/nodes/docker-actions.ts:7`, :215-224).
  - The run's Docker socket proxy: images are "shared by the node", so pull, inspect and tag only
    (`packages/node/src/docker/proxy-policy.ts:130-134`). Builds are labelled with the run (`withRunLabels` :61), but
    the cleanup at run end removes only containers, networks and volumes, not images
    (`packages/node/src/docker/socket-proxy.ts:97-139`).

### 2.2 Measured: the current matrix

The probe starts an in-memory master. It mints the nine tokens exactly as the dispatcher does and makes about 60
representative calls per role. Columns: `ptest` = parallel test session, `pctl` = project controller, `gctl` =
global controller. `ok` = 2xx; a number = the refusal status. 409s caused by the fixture rather than by rights (no
node connected, lanes off) are listed under the table in
[`rights-probe.out.md`](../research/vm-803/rights-probe.out.md).

| capability | dev | test | ptest | merge | research | design | chat | pctl | gctl |
|---|---|---|---|---|---|---|---|---|---|
| task: list project tasks | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: read a task of another project | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok |
| task: edit another's task description (overwrite) | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | ok | ok |
| task: edit another's acceptance (overwrite) | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | ok | ok |
| task: set another's priority | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | ok | ok |
| task: add a dependency to another's task | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | ok | ok |
| task: set another's status (PATCH status) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: overwrite another task's handoff | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | **ok** | ok | ok |
| task: start a ready task it does not hold | ok | 403 | 403 | **ok** | **ok** | **ok** | ok | ok | ok |
| task: verify a review task | 403 | ok | ok | 403 | 403 | 403 | 403 | ok | ok |
| task: cancel a run-filed duplicate | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| task: cancel an owner-filed duplicate | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: reopen a task | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: file a feature / a P0 bug | ok | ok | ok | ok | 403 | 403 | ok | ok | ok |
| task: bulk file | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| task: history revert | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| scheduler: next in another mode | 403 | 403 | 403 | ok¹ | 403 | 403 | 403 | ok | ok |
| runs: list / show another run / its transcript | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| runs: system log of its **own** run | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| runs: start, stop or steer a run | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| memory: search, add | ok | ok | ok | ok | ok | ok | ok | ok | ok |
| memory: replace the project state | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| inbox: ask a question / file an `owner_task` | ok / 403 | ok / 403 | ok / 403 | ok / 403 | ok / 403 | ok / 403 | ok / 403 | ok | ok |
| inbox: read an item it did not create | 404 | 404 | 404 | 404 | 404 | 404 | 404 | ok | ok |
| search / activity of the project | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| config: read project / change project / read global | ok/403/403 | ok/403/403 | ok/403/403 | ok/403/403 | ok/403/403 | ok/403/403 | ok/403/403 | ok/ok/403 | ok/ok/ok |
| prompts: edit a prompt that is not agent-editable | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| nodes: list | ok | ok | ok | ok | ok | ok | ok | 403 | ok |
| nodes: remove an image / a volume | 403 | 403 | 403 | 403 | 403 | 403 | 403 | own project² | ok² |
| git: project repos (API) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | ok | ok |
| **owner-only** (14 rows: secrets, API tokens, inbox secret values, danger switches, `controllers.allow_all`, gates, gate approvals, host exec, node runtime switches) | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403 | 403³ |

¹ A merge run asking for its own mode. ² Volume removal by a controller needs the owner's confirmation (destructive
route). ³ Host exec of the global controller: 409 because the node is not connected. The owner-only part is the
node's `runtime.allow_host_exec`, which the global controller cannot set (403).

### 2.3 What the evidence shows

1. **Some "missing" rights are not missing.** Every run type can already overwrite the description, acceptance,
   priority and dependencies of *any* task in its project, and overwrite *any* task's handoff (bold cells). The shared
   prompt tells runs not to: "Others' tasks, merges, settings and every 'needs you' point: `vibem controller
   request`" (`packages/master/src/prompts/builder.ts:42`). So #6, #12, #15 and #22 went to the controller although
   the API would have accepted them, and #45 is what an unscoped overwrite does: a test run overwrote VM-26's dev
   handoff and had to ask the controller to revert it.
2. **The right that is too wide is the destructive one.** Overwrites are unscoped. Tasks have no notes or comment
   thread (DECISIONS 2026-12-02, VM-225: findings are copied into the handoff "not as a comment (tasks have no
   comment thread)"). So a run that wants to add evidence must either rewrite someone else's text or ask.
3. **Non-dev runs inherit dev's actions.** Merge, research, design and chat runs can `start` any ready task
   (`RUN_ACTIONS[mode === 'test' ? 'test' : 'dev']`, `packages/master/src/tasks/service.ts:1412`). A merge run can
   claim a feature task. None of them can give a task back: `reopen` is controller-only, which is why #41 asked to set
   VM-785 back to `ready`.
4. **Runs are blind to runs.** No run can read its own system log, list runs, read a transcript, search or see
   activity (`routes.ts:1596`, :1777, :1976-2024 are O/C). Research needs this for investigations (#47, VM-801's
   scan). The chat MCP allowlist promises `search` and `runs` to a token that cannot use them (VM-801 F-P3, VM-813).
5. **Runs can make node objects they cannot remove.** Images built through the run's Docker proxy carry the run's
   label, but neither the proxy, the run-end cleanup nor the API lets anyone but a controller or the owner remove them
   (#21, #36, #38: about 7.5 GB on one node over three requests).
6. **Research filing is gated twice.** First by `allow_tasks`, which only a controller can set (#14, #20). Then by
   the `tasks_created` guard (#8, #25; VM-445's self-raise, done 2026-12-02, fixed the guard part). Runs also cannot
   use `POST /tasks/bulk`.
7. **Platform bugs are mostly fixed.** 14 of the 16 category B items are covered by tasks that are already done
   (VM-313, VM-467, VM-505, VM-529, VM-632, VM-654, VM-655, VM-787), or by VM-804 for fetching branches pushed after
   the session started. The two left are the same new bug. A dev run that filed and fixed a flaky test could not move
   it to review because the review gate exempts only tasks in `run.task_ids`, not tasks the run filed
   (`packages/master/src/tasks/review-gate.ts:45-60`; #27, #34).
8. **A third of the requests are not requests.**
   - 3 are heads-ups or information that the controller only acknowledged ("Noted, no action needed": #31, #39,
     #42).
   - 5 are "do X after Y merges/deploys/is answered" (#5, #14, #23, #30, #48). The controller could only file a note
     or wait.
   - Real decisions and configuration remain: owner decisions (#32/#33, #37, #44), project config and prompts (#3,
     #18, #30, #35), host changes (#23) and triage (#24).

The full classification with inbox ids is in [`run-requests.md`](../research/vm-803/run-requests.md). Items 1–47: A 16,
B 16, C 15. Items 48–49 came later: one A, one C.

## 3. Options

**Option 1 — Prompt only.** Change the protocol line so runs use the rights they already have (edit others' tasks,
file follow-ups). It is cheap, but it leaves the real gaps open (notes, reads, images, research filing, release, the
review-gate bug). Worse, it *encourages* the unscoped overwrites behind #45. Rejected.

**Option 2 — Targeted rights now, configurable later (recommended).**
- Each category A right is its own small task with the usual hard-coded check (in the style of `RUN_ACTIONS`,
  `RUN_LOCKED_FIELDS` and `sideRunGate`). Each check is named by a capability id from the matrix below.
- The two mechanisms (notices, follow-ups) and the bug are separate tasks.
- VM-864 later moves the checks behind `permissions.<role>` with this matrix as the default, mapping each id 1:1.
- Cost: about 10 small-to-medium tasks; each ships alone and lowers the request count right away.
- Risk: low. Every widened right is project-scoped, append-only or limited to the run's own objects, and audited.
  The one narrowing (task overwrites, T-scope) is guarded by the probe.
- Fit with DECISIONS:
  - It extends VM-243 (run cancels), VM-225 (side-run filing, still forced to `backlog`) and VM-244 (requests stay
    for real decisions).
  - It keeps decisions 51 and VM-346 (owner-only approvals, standing rights of the global controller) untouched.
- No new dependency. Migrations are needed for task notes, follow-up triggers and the request cause, which is normal
  dev-run work.

**Option 3 — Capability registry first.** Build VM-864's model (one `can(role, capability, target)` check, config
layers, presets, UI) before changing any right, and ship the target matrix as its default.
- Cleanest end state, and nothing is done twice.
- But every gain waits for the largest task of lane R, and the requests keep coming meanwhile. VM-864's own
  acceptance (UI matrix, presets, 'ask' cards, expiry) is several days of work.

## 4. Recommendation

**Option 2.**

**Order.** Ship the cheap, high-yield items first: the prompt line plus task notes, research filing, the review-gate
bug and notices. They cover 13 of the 47 items. Then reads, image cleanup and task actions; then follow-ups,
narrowing and the cause tag. Each check carries its capability id, so VM-864 turns the matrix into configuration
without re-deciding it.

**Rejected rights, each with a reason:**
- runs answering inbox items;
- runs changing project config or prompts that are not agent-editable;
- runs setting `allow_tasks`, `status` or `source` on others' tasks;
- runs reprioritising tasks they did not file;
- runs starting, stopping or steering other runs.

These are planning or owner decisions; for them a request is the right tool.

### 4.1 Target matrix (for SPEC §12, "Rights of run types and controllers")

Notation:
- **✓** allowed; **✗** refused.
- **own**: the run's own objects (its run, its branch, the tasks it holds = `run.task_ids`, node objects labelled with
  its run).
- **related**: tasks it holds or filed, plus their parent, subtasks and asking task (`for_task_id`).
- **proj**: anything in its own project; **all**: every project.
- **a → b**: changes from a (today) to b. Unchanged cells show one value.
- **?**: not checked yet (VM-804 measures it).

Columns: D dev · T test (incl. parallel test) · M merge · R research · Ds design · Ch chat · PC project controller ·
GC global controller. Capability ids in `code` are VM-864's keys.

**Tasks**

| capability | D | T | M | R | Ds | Ch | PC | GC | reason for a change |
|---|---|---|---|---|---|---|---|---|---|
| `task.read` | proj | proj | proj | proj | proj | proj | proj | all | — |
| `task.note` (append a note to any task) | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✓ | ✓ | Notes are append-only, signed and audited, and cannot destroy anything. Six requests were notes or evidence (#1, #12, #15, #22, parts of #3 and #6). |
| `task.edit` (title, description, acceptance, type, labels) | proj → related | proj → related | proj → related | proj → related | proj → related | proj → related | ✓ | ✓ | Today a run can rewrite any task. A run edits what it works on; for anything else it writes a note. Owner-filed tasks keep their wording. |
| `task.priority` | proj → filed by it | proj → filed by it | proj → filed by it | proj → filed by it | proj → filed by it | proj → filed by it | ✓ | ✓ | The finder triages its own find (#24). Reprioritising others' work is planning. |
| `task.depends_on` | proj → related | proj → related | proj → related | proj → related | proj → related | proj → related | ✓ | ✓ | A run may make its own task wait on another, but not change someone else's plan. |
| `task.handoff` (replace) | proj → own; appends when another run wrote it | same | same | same | same | same | ✓ | ✓ | #45: a test run overwrote a dev handoff. Replacing is only for the run's own text; otherwise the write appends a signed section. |
| `task.revert_own` (undo its own last write on a task) | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✓ (any) | ✓ (any) | #45: the run could have undone its own mistake. |
| `task.start` | proj → its mode's tasks | ✗ | proj → merge tasks | proj → its types | proj → its types | proj | ✓ | ✓ | A merge, research or design run must not claim dev work. Chat stays owner-driven. |
| `task.review` / `task.block` (own) | ✓ | ✗ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — (review-gate bug T-gate: a task it filed counts as its own) |
| `task.verify` / `done` / `reject` | ✗ | ✓ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | — |
| `task.release` (own `in_progress` → `ready`, with a note) | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✓ | ✓ | #41. Today only the run's end releases its tasks (VM-128). |
| `task.cancel_duplicate` | run-filed → backlog/ready tasks not held by another run | same | same | same | same | same | ✓ | ✓ | #46. Extends VM-243. Needs a `duplicate_of` that is open or done. Sends a notice to the owner with one-click reopen. |
| `task.reopen` / `unready` / status via PATCH / `allow_tasks` / `source` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | Planning; `allow_tasks` widens rights (VM-225). |
| `task.create` | ✓ | ✓ | ✓ | own types; others with `allow_tasks` → any type, always `backlog` | same as R | ✓ | ✓ | ✓ | #8, #20, #25. `backlog` is the real protection (VM-225). Requiring a controller to set `allow_tasks` first adds a round-trip and no safety. |
| `task.create_bulk` (creates only, counted by `tasks_created`) | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✓ | ✓ | #25. Same per-task checks, one call. |
| `task.history_revert` (others' writes) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | — |

**Runs, scheduler, lanes**

| capability | D | T | M | R | Ds | Ch | PC | GC | reason for a change |
|---|---|---|---|---|---|---|---|---|---|
| `runs.read_own` (its own run and system log) | run only → + log | run only → + log | run only → + log | run only → + log | run only → + log | run only → + log | proj | all | A run debugging its own setup step cannot read its own log today (`GET /runs/:id/log` is O/C). |
| `runs.read` (show, transcript, log of other runs) | ✗ → related runs | ✗ → related runs | ✗ → related runs | ✗ → proj | ✗ → proj | ✗ → proj | proj | all | #47, #11. **Related runs** are the earlier runs of the tasks it holds: the dev run a test verifies, the branch a merge run merges, an earlier attempt. Transcripts are redacted on write. Runs of untrusted tasks (VM-844) are marked as data. |
| `search.project`, `activity.project` | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✗ → ✓ | ✓ | ✓ | Read-only. VM-801 F-P3: the chat allowlist promises search. |
| `scheduler.next` | own mode | own mode | own mode | own mode | own mode | own mode | any | any | — |
| `runs.start` / `stop` / `steer` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | The scheduler's and controllers' job. |
| `lanes.read` / `lanes.edit` | ✓ / ✗ | ✓ / ✗ | ✓ / ✗ | ✓ / ✗ | ✓ / ✗ | ✓ / ✗ | ✓ / ✓ | ✓ / ✓ | Subtasks join their lane automatically (VM-505), so #4 needs no right. |

**Memory, inbox, artifacts**

| capability | D | T | M | R | Ds | Ch | PC | GC | reason for a change |
|---|---|---|---|---|---|---|---|---|---|
| `memory.search` / `memory.add` | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `memory.state` / edit or delete entries | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | ✓ | — |
| `inbox.create` (question, decision, approval, proposal, blocked; `owner_task` via `wait-owner` on its own task) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |
| `inbox.read` | own + task-linked | same | same | own + task-linked → proj | same as R | own + task-linked → proj | proj | all | #49: research could not see 46 of the 49 items it was asked to classify. Secret answers stay hidden (`GET /inbox/:id/secret` is owner-only). |
| `inbox.answer` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | questions | questions | Approvals stay owner-only (decision 51). |
| `notice.create` (non-blocking, nobody answers) | new ✓ | new ✓ | new ✓ | new ✓ | new ✓ | new ✓ | ✓ | ✓ | #31, #39, #42; T-notices. |
| `followup.create` (when merged / deployed / answered) | new ✓ | new ✓ | new ✓ | new ✓ | new ✓ | new ✓ | ✓ | ✓ | #5, #14, #23, #30, #48; T-followups. |
| `controller.request` | ✓ (+ cause) | ✓ | ✓ | ✓ | ✓ | ✓ | — | — | Scope 4: every request names its cause (T-cause). |
| `artifacts.add` (own run) / `artifacts.read` (proj) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | — |

**Nodes, git, config**

| capability | D | T | M | R | Ds | Ch | PC | GC | reason for a change |
|---|---|---|---|---|---|---|---|---|---|
| `nodes.read` (list, show) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ (VM-815) | ✓ | — |
| `node.containers` (logs, stop, rm) | own | own | own | own | own | own | proj | all | — |
| `node.images.rm` / `node.volumes.rm` | ✗ → own + ended runs of proj | same | same | same | same | ✗ → own | proj (volumes ‡) | all | #21, #36, #38. Removal through the run's proxy and the API. The run's end removes what it built unless it is labelled to keep. Images of ended runs of the project are fair game; those of running runs are not. |
| `node.exec` (node user) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✓ | — |
| `git.clone` / `git.fetch` (also later branches) | session-start refs → ✓ proj | same | same | same | same | same | proj → ✓ proj | own → all projects | Owner decision 2026-12-06, VM-804. #7, #11, #40, #43. |
| `git.commit` (own run branch) | ✓ | ? → ✓ | ✓ | ✓ | ✓ | ? → ✓ | ? → ✓ | ? → ✓ | VM-804. |
| `git.push_own_branch` | via node (`vibem run push`) → proxy | same | same | same | same | same | same | same | Owner decision 2026-12-06, VM-806. |
| `git.push_other` (main, other branches, force, tags) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | Platform merge only (VM-806). |
| `config.read` | proj | proj | proj | proj | proj | proj | proj | all | — |
| `config.write` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | proj (not owner keys) | all (not owner keys) | #3, #18, #30, #35 stay requests. |
| `prompts.write` | agent-editable | same | same | same | same | same | ✓ | ✓ | — |
| `permissions.*` (VM-864) | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | Owner only, no self-escalation (VM-864). |

**Owner-only (unchanged; proven by the probe for all nine roles):** secrets (list, write, value),
API tokens, inbox secret answers, danger switches (`POST /config/danger`), `controllers.*`, gates and gate hooks,
answering gate approvals, host exec (`runtime.allow_host_exec`), node runtime switches (`allow_full_access`,
`allow_test_machines`), strict owner keys (`parallel.*`, `test_machines.enabled`, `full_access`, backups), and from
VM-864 `permissions.*`.

**Audit.** Every widened right writes an event:
- `task.note`;
- `task.updated`, with the run as actor (already today);
- `task.released`;
- `task.cancelled` with `duplicate_of` and the notice id;
- `run.read`, for transcripts read by another run (rate-limited, one event per run pair);
- `docker.action`, already used for container actions, now also for image and volume removals by runs;
- `notice.created`;
- `followup.fired`.

Activity filters by actor, so "what did run X do to others' tasks" is a single query.

## 5. Phased plan

Each step ships alone. The tasks are filed as `backlog` (M5, label `rights`) with this proposal as their reference:
VM-878 to VM-889. Lane placement is the controller's call.

**Phase 0 — the contract**
- **T-spec** (VM-878) — Put the target matrix of §4.1 into SPEC §12 as "Rights of run types and controllers" (API.md footnote
  1 updated, DECISIONS entry). Move `docs/research/vm-803/rights-probe.test.ts` into `packages/master/test/` as a
  permanent rights test that runs in the gate. Its owner-only block must stay green for all nine roles. Each later
  task flips its rows in that test.

**Phase 1 — cheap, high yield (#1, #6, #8, #12, #15, #20, #22, #25, #27, #31, #34, #39, #42; plus #24's priority
part)**
- **T-notes** (VM-879) — Task notes:
  - `POST /tasks/:id/notes {text}`, `vibem task note <KEY> "<text>"`, MCP `add_task_note`;
  - append-only, signed with the run and time, shown in `task show` and `next`, audited;
  - every run type, project-scoped.
  - Protocol line `builder.ts:42` becomes: "notes and evidence on any task: `vibem task note`; edits only on tasks you
    work on or filed; `vibem controller request` only for what you may not do (planning, config, owner decisions)".
    Harness fingerprints are updated.
- **T-filing** (VM-880) — Research and design runs file implementation tasks without `allow_tasks`, always as `backlog`
  (VM-225 amended in DECISIONS). Run tokens may use `POST /tasks/bulk` for creates, each op counted by
  `tasks_created`. A run sets the priority of tasks it files. `allow_tasks` keeps only one meaning: a research task may
  file `ready` follow-ups (or is retired — owner question Q5).
- **T-gate** (VM-881) (bug) — The review gate (`review-gate.ts:45`) treats a task the dev run filed as its own:
  - `start` → `review` of a fix it already committed is not refused with `review_queue_full`;
  - a new unrelated task still is.
- **T-notices** (VM-882) — Non-blocking notices: `vibem notice "<text>" [--lane L] [--task KEY]`.
  - An inbox item of a new kind (or `proposal` with a single OK at low urgency, as VM-445's info item) that
    auto-resolves.
  - It is never sent into a controller session.
  - A notice with `--lane` is shown in the run context of that lane's next dev run; with `--task` it also becomes a
    task note.
  - The protocol says heads-ups are notices.

**Phase 2 — reads, cleanup, actions (#21, #36, #38, #41, #46, #47, #49)**
- **T-reads** (VM-883) — Read access for run tokens:
  - every run: its own run's system log;
  - work runs: related runs (show, transcript, log);
  - research, design and chat: every run of the project and the project inbox (no secret values);
  - every run: project search and activity.
  - Transcript reads by another run are audited. VM-855 and VM-801 Q3 are then answered.
- **T-images** (VM-884) — Image and volume cleanup by the run itself:
  - the run's Docker proxy allows removing images labelled with the run and tags the run created (the proxy records
    them);
  - the run's end removes its images unless they carry `vibem.keep=true`;
  - the node removes kept images of ended runs after `runtime.run_image_ttl_hours` (default 72) when unused;
  - `DELETE /nodes/:id/images|volumes/:x` accepts run tokens for objects of their own run or of ended runs of their
    project (audited `docker.action`).
- **T-actions** (VM-885) — Task actions:
  - `release` (own `in_progress` → `ready`, note required);
  - `start` limited to the tasks the scheduler would give the run's mode (merge: merge tasks; research/design: their
    types; dev and chat unchanged);
  - `cancel --duplicate-of` for backlog/ready tasks not held by another run, whoever filed them, with an owner notice
    and one-click reopen.

**Phase 3 — narrowing, follow-ups, measurement (#5, #14, #23, #30, #45, #48)**
- **T-scope** (VM-886) — Narrow run edits to related tasks:
  - `task.edit`, `task.depends_on` and `task.priority` per §4.1;
  - a handoff written by another run is appended to, not replaced;
  - `vibem task revert <KEY>` undoes the run's own last write on a task (history, limited to versions it wrote).
  - The probe's bold cells become refusals with a hint to use `vibem task note`.
- **T-followups** (VM-887) — Deferred follow-ups: `vibem followup "<what>" --when merged:VM-303|deployed:VM-657[@env]|answered:<inbox id>
  [--for controller|dev]`.
  - When the condition holds (the task is done and its merge commit is on `merge_to`; the environment's deployment,
    or the master's own build for the platform itself, contains it; the inbox item is answered), the follow-up
    becomes a `ready` task, or a queued controller message for `--for controller`.
  - Nothing reaches anyone before then.
- **T-cause** (VM-888) — Run requests carry `cause: missing_right | platform | decision | config | other`. The CLI and MCP ask
  for it and the prompt explains it. The inbox shows and filters it. A weekly count per cause goes into the controller
  digest.
- **T-review** (VM-889) (research, after T-cause has run 7 days) — Classify the new Run requests again by cause. File what is
  still a missing right or a bug, and compare with the 47 here (target: no A and no B left, notices and follow-ups out
  of the request path).

**Then:** VM-864 moves these checks behind `permissions.<role>` (defaults = §4.1, ids as above). VM-804/805/806/857
deliver the git rows.

**Expected effect on the 47.**
- **B (16):** 14 are fixed already (done tasks; VM-804 for late branches). T-gate fixes the other 2.
- **A (16):** phases 1–2 make 14 of them the run's own action. #7 is done (VM-237). #45 needs T-scope.
- **C (15):**
  - 3 become notices (phase 1).
  - 4 become follow-ups (#5, #14, #23, #30; phase 3). The controller still makes the change, but when the follow-up
    fires, not as a request now.
  - 8 stay requests, because they are real decisions or configuration: #3, #18, #24, #32, #33, #35, #37, #44.

That is 8 of 47 left. At the current pace (47 in about 5.5 days, roughly 8 a day) that is 1–2 requests a day, each
tagged with its cause (T-cause).

## 6. Open questions (for the owner)

The owner gets one inbox decision with this proposal's path. Its default is "as recommended".

- **Q1 — Cancelling owner-filed duplicates** (T-actions). Recommended: allowed for backlog/ready tasks, with a notice
  and one-click reopen. The alternative keeps it with the controller, as today.
- **Q2 — Narrowing today's unscoped task edits** (T-scope). Recommended: yes, related tasks only; notes for the rest.
  The alternative keeps the current behaviour and relies on the prompt.
- **Q3 — Transcript reads by work runs** (T-reads). Recommended: related runs only for dev, test and merge, and the
  whole project for research, design and chat. The alternatives are the whole project for everyone, or research and
  chat only.
- **Q4 — Images a run built** (T-images). Recommended: removed at run end unless labelled `vibem.keep=true`, with kept
  ones removed after 72 h unused.
- **Q5 — `allow_tasks` after T-filing.** Recommended: it keeps one meaning, "may file `ready` follow-ups". The
  alternative retires it.

## 7. Sources

Inside facts (paths at commit `f5dc8437`, this run's base):
- `packages/master/src/runs/dispatch.ts:778-790` — session tokens per mode.
- `packages/master/src/auth/tokens.ts:15-21`, `packages/master/src/auth/authorize.ts` — grants, scopes, project
  confinement.
- `packages/shared/src/api/routes.ts` — route scopes: tasks :1102-1290, inbox :1458-1600, activity :1596, search :1777,
  runs :1976-2050, config :3050-3090, node objects :3320-3400, secrets :4361-4400.
- `packages/master/src/tasks/service.ts` — `RUN_ACTIONS` :121, `RUN_LOCKED_FIELDS` :176, `doUpdate` :1153,
  `checkRunCancel` :1381, `checkAction` :1410, `doHandoff` :1729, `sideRunGate` :2064.
- `packages/master/src/tasks/review-gate.ts:45-60` — the review gate.
- `packages/master/src/inbox/service.ts` — `CREATABLE` :107, run visibility :239/:265, approvals :486-499.
- `packages/master/src/inbox/controller-requests.ts` — Run requests (VM-244).
- `packages/master/src/prompts/builder.ts:42` — the protocol line that sends others' tasks to the controller.
- `packages/master/src/nodes/docker-actions.ts:1-8, 190-224` — Docker action rules.
- `packages/node/src/docker/proxy-policy.ts:61-71, 130-134`, `packages/node/src/docker/socket-proxy.ts:97-139` — the
  run's Docker proxy and its run-end cleanup.
- `docs/API.md:261, 267, 277, 555`; `docs/SPEC.md` §12 (line 2225); `docs/DECISIONS.md` entries 2026-12-01 (VM-244),
  2026-12-02 (VM-225, VM-346, VM-445).
- Probe: `docs/research/vm-803/rights-probe.test.ts` (commit `2766d81b`), output `rights-probe.out.md`.
- Run request export: artifact `01M94X8Z7F6ACKVX10SB4X59CM` on VM-803 (49 items, 2026-12-06 05:29Z), classified in
  `docs/research/vm-803/run-requests.md`.
- Tasks: VM-243, VM-225, VM-244, VM-305, VM-313, VM-445, VM-467, VM-505, VM-529, VM-632, VM-654, VM-655, VM-787
  (done); VM-804, VM-805, VM-806, VM-813, VM-815, VM-844, VM-855, VM-856, VM-857, VM-864 (open).
- Memory: owner decisions of 2026-12-06 on configurable permissions (VM-864), git rights (VM-804), push to the own
  branch (VM-806), fresh clones (VM-805), lane R.
- VM-801 proposal `docs/proposals/VM-801-controller-interface.md` (findings F-P3, Q3).

No outside sources were needed: the question is about this codebase and its own records.
