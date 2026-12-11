# VM-1597 — Product improvements, ranked by value and effort

Research task [VM-1597](vibem://task/VM-1597). Owner request 2026-12-11 (global controller chat): "What else can we
improve in the product?" The owner discusses this list with the global controller before anything is filed, so
**this run filed no tasks**. Written 2026-12-11 against `develop` at `94b3a8b9`.

## 1. Question

Rank product improvements for **every** VibeMachine user (not this installation's settings) by value and effort,
each backed by evidence. Already decided or filed today, so not proposed again: M27 workflow v2 (VM-1592, tasks
VM-1600..1611), VM-1593 (nodes follow the master), VM-1594 (less inbox noise), VM-1595 (memory hygiene), VM-1596
(task type vs run mode), VM-1581..1591 (GHCR-only images, retired leftovers), the phone UI design, and release
gating. Items below say where they touch those.

## 2. Evidence base

All numbers are for project vibe-machine, read through the run's own `vibem` access. Runs and inbox cover
2026-11-29 → 2026-12-11; the oldest run kept is from 11-29. Task transitions cover 12-04 → 12-11. `vibem run
stats` is owner-only, so the same groupings were computed from `vibem run ls`.

| Source | What | Size |
|---|---|---|
| `vibem run ls --since 2026-11-27T16:30Z --all --json` | every run: mode, model, status, reason, usage, account, node | 890 runs |
| `vibem inbox ls -p vibe-machine --filter created_at[gt]=…` | every inbox item: type, status, who answered | 510 items |
| `vibem task ls --filter created_at[gt]=…` | tasks filed: type, source, labels, status | 1,611 tasks |
| `vibem activity -t task.updated` (7 days) | status transitions with the acting run | 4,897 events |
| Attachments `global-settings-review.md`, `workflow-review.md` | the controller's settings and cycle reviews | 439 keys |
| Code and docs | onboarding path (install.sh, SetupWizard, README/INSTALL), config schema | file:line below |

Headline numbers:

| Measure | Value |
|---|---|
| Spend (API-equivalent `cost_usd`; subscriptions are limited by windows, not money) | $4,305: dev $3,273 (76 %), research $497, test $289, controller $155, merge $68 |
| Spend on runs that did not succeed | $669 (16 %): dev limited $200, research stopped $191, dev stopped $81, research limited $75, dev lost $41, dev failed $38 |
| Runs ended `limited` (usage window hit) | 59 (dev 38, test 11, research 6, merge 3, design 1); **27 ended within 1 minute** |
| Runs `lost` to a node restart | 16 (dev 11, test 3, merge 2) |
| Codex fallback | 1 run in 12 days (account `…5HY4Z2`), against 59 limited runs |
| Inbox | 510 items: assumption 153, question 123, health 84, owner_task 64, approval 24, proposal 19, notice 15, decision 13, blocked 9, node 6 |
| Top health item | "Runs of VibeMachine wait for claude usage limits" ×22 |
| Owner checks (owner_task) | 64; **13 answered `failed`** (10 tasks) and came back |
| Bugs filed | 714 of 1,611 tasks; 101 flaky-ish (flaky / intermittent / timeout / hang in the title), only 20 labelled `flaky`; 105 bugs cancelled |
| Test verdicts by model (7 days) | Opus low 648 verified / 29 rejected (4.3 %), Sonnet low 107 / 5 (4.5 %); median run $1.36 vs $0.18 |

## 3. Ranked list

Rank = value (how many users, how much time, money or limits it saves) ÷ effort (S ≤ 1 dev run, M 2–4, L 5+).

| # | Improvement | Helps | Size | Value |
|---|---|---|---|---|
| 1 | Limit-aware placement: never start on an account at its limit; pause and resume a run that hits it | everyone on subscriptions | M | high |
| 2 | Graceful stops: guard, budget and controller stops never lose committed-able work | everyone | S | high |
| 3 | Guided first run: wizard to the first finished run, existing repo on the main path | new users | M | high |
| 4 | First-run defaults: time zone and UI URL from the browser, scheduler note, native installer prints the URL and code | new users | S | medium |
| 5 | Model scorecard and size-based routing (Sonnet where verdicts match, Opus where it pays) | everyone, limits | M | high |
| 6 | One model profile per mode instead of five places | everyone | M | medium |
| 7 | Runs survive a node agent restart (re-adopt running containers) | everyone with updates | L | high |
| 8 | Owner checks need run evidence first (Docker, test machine, fixtures) | owners | S | medium |
| 9 | Flaky-test registry: one record per test, quarantine, trend | every project with tests | M | medium |
| 10 | Per-mode copies → one default + exceptions (settings v2) | everyone | L | medium |
| 11 | Native installs run as a system user, not root | new users, security | M | medium |
| 12 | Default MCP servers follow the project's repo host | everyone | S | low–medium |
| 13 | Docs ↔ UI path check in the gate | new users | S | low–medium |

### 3.1 Limit-aware placement; pause and resume at a limit (M)

- **Problem.** 59 runs ended `limited` in 12 days. 27 of them ended within a minute: they started on an account
  that was already at its limit. On 2026-12-03 at 22:47:32 a dev run reported the weekly limit of account `…QSY7X0`.
  Two more dev runs started on the same account at 22:47:42 and 22:47:43 and ended limited at once (runs list,
  created 12-03T22:47:37 / :42). On 12-09 17:12–17:37, 7 runs of dev, research and design hit limits on both claude
  accounts in turn. 28 limited runs had worked ≥ 5 minutes and lost their session mid-task. The inbox got 22
  "Runs … wait for claude usage limits" health items, the most common health item. The configured codex fallback ran
  once (the settings review notes the codex account is logged in on one node only).
- **Change.**
  1. Placement refuses an account with `limited_until` in the future, or with a provider window at `status`
     limited or utilization ≥ 98 %. Check and reserve in one transaction, which closes the race above.
  2. Skip an account whose 5 h window has less estimated capacity left than the run's expected cost. The capacity
     estimates already exist (VM-969/970, SPEC §6.4).
  3. A run that hits a limit mid-task keeps its session (like `idle`). The same provider session resumes after the
     reset, or on the next usable account of the same provider. The task context is kept instead of a new run
     re-reading everything.
  4. Fallback readiness: Settings › Limits warns when the fallback provider's account cannot run on most nodes.
- **Risks.** Resuming on another account of the same provider must keep the one-writer rule (SPEC §17.30). Phase 1
  is 1–2 and the health-item grouping; 3 follows.
- **Touches.** `accounts/limits.ts`, `runs/placement.ts`; VM-1594 (one health item per episode).
- **Measure.** Limited runs per week (59 → < 10); runs ended < 1 min after start.

### 3.2 Graceful stops (S)

- **Problem.** 6 research runs were stopped by the `tasks_created` guard (12-02 ×4, 12-08 ×2). Together they cost
  $191, **with 0 commits**: the proposals they had written were lost (health items "Run stopped by the
  tasks_created guard (limit 10 / 33 / 36)"). Two dev runs were stopped by the `api_calls` guard (12-09, 12-11).
  Self-raise (VM-445) did not prevent the 12-08 stops.
- **Change.**
  - Every stop that is not the owner's "kill" becomes a soft stop: a steer message ("stop now: commit, write the
    handoff, end"), a 2-minute window, then the hard stop. The node pushes what was committed, as at the run
    length (SPEC §6.1 step 7).
  - Guards keep refusing the extra calls. The stop only comes after the soft window.
  - The research harness tells runs to commit the proposal before they file tasks.
  - The run page shows "stopped (guard): N commits saved".
- **Risks.** A runaway agent gets 2 more minutes. That is bounded, and it is the same rule as the time limit.
- **Touches.** Guards (SPEC §17.19), stop paths in `runs/dispatch.ts`.

### 3.3 Guided first run (M)

- **Problem.** A new user goes through 11 steps from install to the first finished run. The setup wizard has 4
  steps and ends at the git provider (`packages/web/src/auth/SetupWizard.tsx:25`, `STEPS = ['Setup code', 'Owner
  password', 'Tools to preinstall', 'Git provider']`). The README promises "provider accounts, git hosting, first
  project" (`README.md:60`), and INSTALL lists account and first project as steps 4–5 (`docs/INSTALL.md:179-181`).
  After the wizard the user lands on the dashboard, whose empty state is one line (`DashboardPage.tsx:96-107`).
  Templates are config presets without sample tasks (`template-builtins.ts:21-196`). New project always creates new
  repos (`ProjectsPage.tsx:525-563`); connecting an existing repo means project Settings › Repos plus a credential
  (`ReposPage.tsx:679-742`).
- **Change.**
  - Wizard steps 5–6: "Add an AI account" (the existing login flow) and "First project" (new, or **existing repo
    URL** with the credential prompt).
  - A dashboard checklist: account → project → task → first run, with a **Start the first run** button and a
    progress line. It hides when done.
  - A template's optional sample task ("Add a README section", "Run the tests and fix one failure").
- **Risks.** Low. The wizard reuses existing dialogs.
- **Measure.** Time from setup to the first succeeded run, recorded once per install (local event, no telemetry).

### 3.4 First-run defaults (S, quick win)

- **Problem.**
  - `schedule.timezone` and `notifications.ui_url` default to null (`packages/shared/src/config/schema.ts:1795`,
    `:1834`). Quiet hours and the digest run in UTC, and notification links can point to the wrong address. The
    settings review found both unset on this install.
  - The native installer prints `Open http://<this machine>:<port>` as a literal placeholder and sends the user to
    `journalctl` for the code (`images/native/install.sh:393`); the Compose path prints both.
  - The scheduler is on with 2 parallel runs by default (`schema.ts:1943`), and setup does not say that runs start
    on their own and spend the subscription.
  - The setup-code hint shows three different commands (`SetupWizard.tsx:300`, `docs/INSTALL.md:150`, `README.md:81`).
- **Change.**
  - Setup stores the browser's time zone and the URL the owner opened as `ui_url`; both are shown and editable.
  - The native installer prints the resolved URL and the code.
  - A one-line scheduler note with an on/off switch in the wizard.
  - One setup-code command per install kind.

### 3.5 Model scorecard and size-based routing (M)

- **Problem.** Limits bind (§3.1), and dev is 76 % of spend. Test runs ran on Opus low for 166 runs (12-02 → 12-09)
  and on Sonnet low for 91 runs. The verdicts are alike: 4.3 % against 4.5 % rejected (7 days, 677 and 112
  verdicts), at a median $1.36 against $0.18 per run. Merge runs on Opus medium cost $0.58 against $0.12 on
  Sonnet low. Dev ran on Sonnet only twice in 413 runs: the `small → sonnet` rule (`schema.ts:1605`) needs a label
  nobody sets. Nobody can see whether a cheaper model would have done, so the safe choice (Opus) wins by default.
- **Change.**
  - A **model scorecard** on Insights: per mode, model and effort, the runs, median cost, share of the 5 h window,
    rejection rate of the work, reopen rate and failed runs. It is computed from runs and task events, with no new
    data.
  - A task **size** (S/M/L, default M, set by whoever files it). Built-in rules: S → the mode's cheaper model,
    L → effort high.
  - The scorecard says when a cheaper profile's verdicts match ("test: Sonnet low rejects as often as Opus low over
    N verdicts, at 13 % of the cost").
- **Risks.** Rejection rate does not show defects that slip through. Pair it with the reopen rate and Nightly
  failures.
- **Touches.** Model policy (SPEC §6.3.1), VM-1600 cycle stats (shared queries), item 6.

### 3.6 One model profile per mode (M)

- **Problem.** Five places decide a run's model: `modes.<mode>`, `controller.*`, `model_policy.providers`,
  `model_policy.rules` and `limits.fallback.<mode>`, plus the task override (settings review §1).
  - One built-in rule is inert ("80 % of the daily budget → sonnet low" with `budget.daily_usd` null).
  - One surprises: "type chore → sonnet low" also catches large chores such as VM-1581..1583.
  - `model_policy.providers.claude` is easy to confuse with `modes.*`.
- **Change.** `profiles.<mode> {primary {provider, model, effort}, fallback {…}}` and one short rules list whose
  actions name a profile change. The run page already stamps the choice; it adds "why this model" with the rule.
  Migration through the VM-1601 framework (notices, no silent change).
- **Touches.** VM-1601 (migration), item 5.

### 3.7 Runs survive a node agent restart (L)

- **Problem.** 16 runs were lost with "the node restarted; the session is gone" (dev 11, test 3, merge 2), and $41 of
  dev spend. Salvage keeps the commits (VM-155), but the agent's session and in-flight work are gone. VM-1593
  ("nodes follow the master") makes node updates automatic, which means more restarts.
- **Change.** At start the node re-adopts containers labelled for itself (`vibem.node`, run id; SPEC §6.1 step 4
  orphan reaper) whose runs the master still lists as active. It re-attaches output, timers and limits, and only
  reaps the rest. Updates then need no drain for Docker runs. Host runs (systemd units) can follow later.
- **Risks.** Output written while the agent was down must be read from the container log since the last offset;
  the run log marks the gap.
- **Touches.** VM-1593 (drain becomes optional), node runtime.

### 3.8 Owner checks need run evidence first (S)

- **Problem.** 64 owner checks in 12 days, and 13 were answered `failed` and came back: VM-181 ×2, VM-298 ×2,
  VM-216 ×2, VM-1, VM-109, VM-291, VM-36, VM-198, VM-451, VM-219. Most were node, registry, foreign-arch or
  install flows. Test machines (VM-534) and QEMU (owner decision 2026-12-02) can now check those inside runs. The
  project rule "verify it yourself before asking the owner" exists only as prompt text.
- **Change.** `vibem task wait-owner` (and the owner-check item) requires two structured fields: `verified_in`
  (docker | test_machine | fixtures | none, with an artifact or run log reference) and `left_for_owner` (real
  hardware, devices, credentials). `none` needs a reason the card shows. Owners see "verified in a test machine;
  left: real Pi" instead of a bare request.
- **Measure.** Owner checks answered `failed` (13/64 → < 5 %).

### 3.9 Flaky-test registry (M)

- **Problem.** 101 of 714 bugs in 12 days are flaky-ish by title (55 filed by test runs, 37 by dev runs). Only 20
  carry the `flaky` label, and the same suites come back (`screens.spec.ts` ×3, `docker-actions.e2e.test.ts` ×2,
  `test-machines.test.ts` ×2). The gate already marks "passed on the rerun = flaky" (CLAUDE.md), but that knowledge
  ends in run logs and free-text tasks.
- **Change.** The master keeps one record per test (project, file, name): occurrences, last seen, runs, linked task.
  Test runs and the gate report flaky results with `vibem test flaky <file> <name>`. A second occurrence opens or
  updates one task (no duplicates). An owner-set quarantine marks a test so the gate reports it but does not fail
  on it. Insights shows the trend.
- **Touches.** Duplicate detection (`duplicates.*`), test harness, Insights.

### 3.10 Per-mode copies → one default + exceptions (L)

- **Problem.** About 85 global keys are copies per mode (settings review §4, §2, §10):
  - `run_as` ×5, `runtime` ×5, `network.<mode>.policy` ×5;
  - `network.<mode>.allow` ×5, the same 9 hosts each time;
  - `placement.<mode>.require/prefer` ×10, `limits.accounts.<mode>` ×8;
  - `guards.run.<mode>.*` 30 numbers, `inbox.auto_resolve_minutes` ×13.

  Together with the leftovers VM-1583 found (`notifications.<channel>.*` 23 keys, `registry.*` 6), the global config
  has 439 keys, and the owner had set 12 of them.
- **Change.** In the schema, `defaults` plus `modes.<mode>` overrides. The UI shows the default and only the modes
  that differ ("+ exception for research"). Guards get a level (normal/strict) plus exceptions. The migration writes
  only the differences (VM-1601 framework). Do it as milestone **"Settings v2"** after M27.
- **Risks.** A large schema change; API clients that read the flat keys need one release of both forms.

### 3.11 Native installs as a system user (M)

- **Problem.** `--user` defaults to `root` for the native services (`docs/INSTALL-NATIVE.md:54`). With
  `--no-docker`, or when the Docker install fails (a printed warning only, `images/native/install.sh:356-359`),
  agents run as host-runtime units on a root-owned install.
- **Change.** Default `--user vibemachine` (created as a system user), with root only for the one-time steps.
  Refuse host runtime under root unless asked for (`--allow-root-runs`).
- **Touches.** VM-1484/1485 (native install, `--update`).

### 3.12 Default MCP servers follow the repo host (S)

- **Problem.** Default `mcp.dev` = `['context7', 'gitea']` and `mcp.test` = `['playwright', 'gitea']`
  (`schema.ts:1702-1703`). A GitHub, GitLab or built-in-git project still gets the Gitea MCP (settings review §5).
- **Change.** The default list resolves `gitea` / `github` / `gitlab` from `integrations.roles.repo_host` and drops
  it when there is no matching integration.

### 3.13 Docs ↔ UI path check (S)

- **Problem.** INSTALL and README name UI paths that moved:
  - "Accounts" (`docs/INSTALL.md:179`) is now Integrations › AI;
  - "Projects › New project" (`:180`) is now "New ▾ › Product / Workshop" (`ProjectsPage.tsx:272-278`);
  - "Settings › Integrations" (`README.md:96`) is now a top-level item;
  - "Settings › History and cleanup" (`README.md:102`) does not exist.
- **Change.** Fix the paths. Add a gate step that checks every `A › B` path in README, INSTALL* and OPERATIONS
  against the navigation and settings section lists (`nav.ts`, `GlobalSettings.tsx`).

## 4. Quick wins (S)

1. Graceful stops (3.2).
2. First-run defaults: time zone, `ui_url`, the native installer's URL and code, the scheduler note, one setup-code
   command (3.4).
3. Owner-check evidence fields (3.8).
4. MCP follows the repo host (3.12).
5. Docs ↔ UI path check and the stale paths (3.13).
6. Remove the inert built-in rule "80 % of the daily budget → sonnet low" while `budget.daily_usd` is null, or show
   it as inactive (3.6).
7. Phase 1 of 3.1, the atomic refusal of a limited account: S on its own, and it removes most of the 27 one-minute
   limited runs.

## 5. Do not do

| Idea | Why not |
|---|---|
| Raise guards on their own when hit | Removes the runaway protection. Soft stops (3.2) fix the lost work instead. |
| Model-predicted file footprints or task sizes | Costs the owner's limits on every pick (hard rule 5). Use history and the filer's size (3.5, VM-1592 §4.2). |
| A "simple mode" that hides settings | Two UIs to maintain. Defaults + exceptions (3.10) remove the keys instead. |
| Postgres or failover now | Owner decision 2026-12-10: triggers not met (write p95 0.68 ms, 216 MB). |
| More integrations before onboarding | Integrations exist for every major forge and registry. The first run (3.3) loses more users. |
| Auto-retry every failed run | Failure diagnosis (`failures.auto_diagnose: act`) already retries flaky causes once. Blind retries spend limits on real bugs. |
| Balancing accounts by default for this install | Owner decision 2026-12-10: `order` is deliberate. 3.1 works with either strategy. |
| Locales | Hard rule 9: English only. |
| Per-test browser component tier | Cancelled (VM-1429). Screen sweeps cover it (e2e decision 2026-12-09). |

## 6. Questions for the owner (to discuss with the global controller)

One per item; option a is recommended in each.

1. **Limits (3.1).** a) phases 1–2 now (refuse limited accounts atomically, capacity check), resume-after-limit
   later · b) all three phases as one milestone · c) only the race fix.
2. **Graceful stops (3.2).** a) soft stop with a 2-minute window for every non-owner stop · b) only for guard stops ·
   c) leave as is.
3. **Guided first run (3.3).** a) wizard steps + dashboard checklist + existing-repo field · b) checklist only ·
   c) docs only.
4. **First-run defaults (3.4).** a) set time zone and `ui_url` from the browser at setup, plus the installer and
   scheduler fixes · b) only show them as suggestions · c) leave as is.
5. **Model scorecard and size (3.5).** a) scorecard + task size with built-in rules · b) scorecard only, decide by
   hand · c) neither.
6. **Model profiles (3.6).** a) profiles per mode, after M27 · b) only remove and clarify the confusing rules ·
   c) leave as is.
7. **Runs survive node restarts (3.7).** a) re-adopt Docker runs, before automatic node updates (VM-1593) ship ·
   b) after VM-1593 · c) rely on drain only.
8. **Owner-check evidence (3.8).** a) required `verified_in` / `left_for_owner` fields · b) optional fields ·
   c) prompt rule only (today).
9. **Flaky registry (3.9).** a) registry + one task per test + quarantine · b) registry and tasks, no quarantine ·
   c) labels only.
10. **Settings v2 (3.10).** a) a milestone after M27 (defaults + exceptions, guard level) · b) only remove VM-1583's
    leftovers · c) leave as is.
11. **Native user (3.11).** a) default system user `vibemachine` · b) keep root, document the risk.
12. **MCP by repo host (3.12).** a) derive from `integrations.roles.repo_host` · b) leave the static default.
13. **Docs path check (3.13).** a) fix the paths + gate check · b) fix the paths only.

## 7. Sources

Inside the repo (develop at `94b3a8b9`):
- `packages/web/src/auth/SetupWizard.tsx:25,245-249,300-301,397-418`, `README.md:46-63,81,96,102`,
  `docs/INSTALL.md:150,177-181,245`, `docs/INSTALL-NATIVE.md:3-4,53-56`, `images/native/install.sh:356-359,393`,
  `install.sh:785-789`.
- Web: `DashboardPage.tsx:96-107`, `BoardPage.tsx:374-377`, `ProjectsPage.tsx:272-278,525-563`,
  `ReposPage.tsx:679-742`, `ProjectPage.tsx:101-104`, `nav.ts:26-43`, `GlobalSettings.tsx:72-86` (all under
  `packages/web/src`).
- Master: `packages/master/src/projects/template-builtins.ts:21-196`.
- `packages/shared/src/config/schema.ts:1605` (small → sonnet rule), `:1702-1703` (mcp defaults),
  `:1795` (timezone null), `:1834` (ui_url null), `:1943` (scheduler on, 2 runs).
- `docs/SPEC.md` §6.1 (lost runs, salvage, orphan reaper `:420-440`), §6.4 (limits, capacity, VM-969/970),
  §17.19 guards (`:1579-1580`, `:4474-4479`), §17.30 accounts.
- `CLAUDE.md` (gate marks flaky reruns; hard rules 5 and 9).
- Attachments of VM-1597: `global-settings-review.md` (controller, 2026-12-11), `workflow-review.md`.
- Memory: decisions "Accounts are used in order, not balanced" (2026-12-10), "Postgres plan approved as (a)"
  (2026-12-10), "e2e suite: ~40 flow tests" (2026-12-09).
- Onboarding walk-through: a read-only code and docs review in this run; every finding above has its path.

Data (VibeMachine API through `vibem`, project vibe-machine):
- Runs: `vibem run ls --since 2026-11-27T16:30:00Z` (890 runs, 11-29 → 12-11). Limited-run bursts:
  12-03T22:19–22:47 (account `…QSY7X0`), 12-09T17:12–17:37 (`…MMSQ6J`, `…QSY7X0`). Guard-stopped research runs:
  `…4K084S`, `…WRWKSB`, `…M2RSHG`, `…N23QY2` (12-02), `…1THEJ2`, `…Q6BP24` (12-08).
- Inbox: `vibem inbox ls -p vibe-machine` (510 items); owner checks listed by title with outcome.
- Tasks: `vibem task ls --filter created_at[gt]=2026-11-27T16:30:00Z` (1,611 tasks).
- Verdicts: `vibem activity -t task.updated --since 2026-12-04T16:30:00Z` joined with the acting test run's model.

No outside sources were needed: every item rests on VibeMachine's own code, docs and data.
