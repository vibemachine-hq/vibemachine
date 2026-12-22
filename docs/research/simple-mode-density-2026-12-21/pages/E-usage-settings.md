# E: Usage, AI accounts, Settings › General, Project settings › General (simple mode)

Scope: the page content. The project header on project settings belongs to another analyst, and the mockups leave it
as it is. Before shots are simple mode. The content of these four pages is the same in expert mode, except that
Settings › General shows the Basic/Advanced switch and the "All settings ›" links there (`SettingsGroups.tsx:404-424`,
`:533`, `:546`).

Mockup rules:
- [`../mockups/usage.json`](../mockups/usage.json)
- [`../mockups/accounts.json`](../mockups/accounts.json)
- [`../mockups/settings.json`](../mockups/settings.json)
- [`../mockups/project-settings.json`](../mockups/project-settings.json)

In the annotated shots, red means expert only and amber means on demand. Source paths are under `packages/web/src/`.

Decision key:
- **keep**: a non-expert needs it to answer the page's main question.
- **on demand**: behind Details, a fold, "Show all" or a menu.
- **expert only**: hidden in simple mode.

**Counts.** All counts below are of `main`, measured the way `mockup.mjs` measures them (buttons / links / words). The
before figures were measured with the same function in simple mode, so they differ from the page-wide figures in
`metrics-simple.json`. On the two settings pages, the word count includes the ~420 option names of the hidden
timezone `<select>` both before and after.

**Tool caveat.** At 1280, the notification table re-renders after the mockup hides its rows. So in
`settings-mockup-1280.webp` and `project-settings-mockup-1280.webp`, the five "on demand" notification rows still show.
The annotated shots and the 390 mockups show the intended result.

---

## 1. Usage (`/usage`, `pages/UsagePage.tsx`, `pages/usage/*`)

**Main question:** how much have I spent, and am I near my AI accounts' limits?

**Images:**
- Before: [1280](../shots/usage-simple-1280.webp), [390](../shots/usage-simple-390.webp).
- Annotated: [1280](../shots/usage-annotated-1280.webp), [390](../shots/usage-annotated-390.webp).
- Mockup: [1280](../shots/usage-mockup-1280.webp), [390](../shots/usage-mockup-390.webp).

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Period chips + Custom range (`UsagePage.tsx:423-458`) | Today … Custom | keep | Frames every figure | n/a |
| Project filter (`ProjectScope`, `:308`, `:459`) | All projects | keep | "What did project X cost" | n/a |
| Period line "Last 7 days · changes compared with…" (`:467`) | text | keep | Explains the ▲ marks | n/a |
| KPI Cost (`:482`) | `$9.00 ▲ new`, "priced usage" | keep | Answers spend | "priced usage" → drop |
| KPI Tokens (`:488-512`) | `1.9M`, `450k in · 90k out · 1.4M cache` | on demand | Token splits are provider accounting. For subscriptions, the limit bars answer "how much is left" | n/a |
| KPI Runs (`:514-533`) | `19`, "67% of 9 succeeded · 2.5 tasks per test run" | keep, shorter | How much work happened | Drop "tasks per test run" |
| KPI Average run (`:535-553`) | `18m`, "11 timed runs" | expert only | Duration statistic, tuning data | n/a |
| Cost per day chart (`UsageChart`, `:616`, title `:667`) | bars, Cost/Tokens | keep | Spend over time | n/a |
| Chart "By account" split | toggle | on demand | The Accounts card below answers per account | n/a |
| Every **CSV** button (`ui/csv.tsx`, e.g. `AccountsSection.tsx:418`, `NodesSection.tsx:515`, `SpendSection.tsx:201`) | 10 buttons | expert only | Analyst export | n/a |
| Accounts card (`AccountsSection.tsx:404`): name, plan, limited-until pill, 5 h / weekly bars, reset time, "At this pace it runs out Tue 16:46" (`:59-63`) | per account | **keep** | The core of "am I near my limits" | "5 h window" → "5-hour limit", "Weekly window" → "Weekly limit" |
| Accounts card subtitle "limit windows as the provider reports them" (`:417`) | text | expert only | Note on where the figures come from | n/a |
| "$4.18 via VibeMachine · holds about $26" (`:103`) | per window | on demand | A capacity estimate, secondary to the % | "about $26 fits in this limit" |
| Per-account history chart + legend (`:236-300`) | SVG with 5 h/weekly lines, limit bands | on demand ("History") | A trend, not the current answer | "Never at its limit in this range" can stay as one line |
| **Nodes** section (`NodesSection.tsx:500`, `UsagePage.tsx:567`) | CPU, memory used vs reserved, disk, runs at once, run list per bucket | expert only | Machine administration, not usage. A node problem already shows in the health badge and on Nodes | n/a |
| Breakdown › Projects (`UsagePage.tsx:807`, `:879`) | table | keep (runs + cost only) | "Which project costs what" | n/a |
| Breakdown "4 groups" + tabs Models / Accounts / Tasks (`:925`) | chips | expert only | Models are tuning. Accounts are answered above, tasks below | n/a |
| Breakdown columns Succeeded, Tokens, Change, Avg time (`:946`) | 7 columns | expert only (Runs + Cost stay) | Analytics | n/a |
| Project slug under the name (`sync-music`) | mono line | expert only | Internal id; the name links | n/a |
| Most expensive runs (`TopRuns`, `UsagePage.tsx:1023`) | 10 rows: mode pill, project, model, duration, tokens, cost, status | expert only | **Duplicate** of "Top runs by cost in the range". Run-level detail | n/a |
| Where the money goes (`SpendSection.tsx:133`, `:197`) | worker vs controller bar, Projects/Modes/Lanes/Milestones × All/Worker/Controllers, table | expert only | **Second per-project cost table** with the same numbers as Breakdown. Lanes/modes are expert concepts | n/a |
| Most expensive tasks (`SpendSection.tsx:409`) | 6 tasks with key, title, tokens, cost | keep | "What did my money buy". Tasks are the user's own words | tokens → on demand |
| Top runs by cost in the range (`SpendSection.tsx:487`) | 10 runs: id suffix, lane, account | expert only | Run ids and lanes | n/a |
| Cache reads tile (`EfficiencySection.tsx:139`) | `75% · $5.13 saved` | expert only | Prompt-cache internals | n/a |
| Wasted spend tile (`:153`) + Wasted spend card (`:409`) | `$1.28`, list of failed runs | on demand | Useful, but a second-level question | "Spent on failed work" |
| Cost per finished task tile (`:164`) | median/mean | on demand | Unit economics | "Average cost of a finished task" |
| Tasks done tile (`:187`) | `1 · 0 verified · 1 merged` | keep | Outcome of the spend | "verified/merged" → "checked / added to the code" |
| Per day card (`:246`) | tasks done + cost per task chart, by-type table | on demand | Second chart | n/a |
| Run ends (`:520`) | status × reason table | expert only | Diagnostics | n/a |

**Counts before → after:**
- 1280: buttons 29 → 8, links 59 → 12, words 853 → 252.
- 390: buttons 29 → 9, links 59 → 12, words 717 → 252.
- Page height at 1280: 3878 → ~1550 px.

**Finding:** besides density, the page lists the same thing twice in two places:
- Two cost-by-project tables (Breakdown › Projects and Where the money goes).
- Two most-expensive-run lists (`TopRuns` and `SpendSection` "Top runs by cost").

Expert mode could merge them too, but that is out of scope here.

## 2. AI accounts (`/integrations/ai`, `pages/AccountsPage.tsx`)

**Main question:** are my AI accounts working, and how much of their limits is left?

**Images:**
- Before: [1280](../shots/accounts-simple-1280.webp), [390](../shots/accounts-simple-390.webp).
- Annotated: [1280](../shots/accounts-annotated-1280.webp), [390](../shots/accounts-annotated-390.webp).
- Mockup: [1280](../shots/accounts-mockup-1280.webp), [390](../shots/accounts-mockup-390.webp).

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Integration tabs Git, Notifications, AI, Secrets | tabs | keep | Setup a simple install needs | n/a |
| Tabs Registry, Trackers, Deploy, MCP | tabs | expert only (open by link) | Image registry, issue trackers, deploy targets and MCP servers are expert setups. This follows VM-1779's rule for navigation | n/a |
| Intro "Model providers and accounts that runs use." + Add integration + **+ Account** | text, 2 buttons | keep | Entry points | n/a |
| "pool: 2 accounts · 2 providers" (`:399`) | text | expert only | Repeats the table | n/a |
| Limits view / Logins per node switch (`:402-408`) | segmented | expert only | The per-node login matrix is node admin. A login problem on a node must show in State instead (below) | n/a |
| Account pool header "by priority, then headroom" (`:265`, `:430`) | text | expert only | Selection rule; the order arrows say it | n/a |
| Rank + up/down arrows (`OrderButtons`, `:508`) | `1 ↑ ↓` | keep | Which account goes first | "Used first" tooltip |
| Name, edit pencil, provider · plan | `claude-max`, `claude · Max 20x` | keep | Identity | n/a |
| Refresh limits (`:761-805`) | button per account | on demand (account menu) | Spends a provider call, and limits refresh by themselves | n/a |
| Replace token / Re-login (`:804`) | button | keep | The fix when an account breaks | n/a |
| On/off switch + state pill + "until 16:36" (`AccountState`, `:633-675`) | `ok` / `limited` | keep | "Is it working" | n/a |
| "health ok" pill + Test (`AccountIntegration`) | pill + button | on demand | "health ok" repeats the green `ok`. A failing health check must stay visible. Test moves to the account menu (see VM-2189: API-key accounts show "not checked") | n/a |
| 5 h / Weekly bar, %, "resets 17:26" (`WindowBar`, `:525-596`) | bars | keep | The limits answer | "5-hour limit", "Weekly limit" |
| "from provider · 4 min ago" (`:583`) | per bar | expert only | Report age | n/a |
| "878k tok via VibeMachine" (`:586`) | per bar | expert only | Token count | n/a |
| "holds about $26" (`:593`) | per bar | on demand (tooltip) | Capacity estimate | n/a |
| Nodes column: "vault · all nodes" + `CLAUDE_SETUP_TOKEN`, or node pills with ✕ (`NodeList`, `:677`) | column | expert only | Secret name and per-node logins. **But** a node whose login is invalid (`pi5-master ✕`) is a real problem, so State must show "login invalid on 1 machine" when this column is hidden | n/a |
| Projects column "all" (`ProjectList`, `:701`) | column | expert only | Restricting an account to projects is an expert setup | n/a |
| Today column `1.9M` | column | expert only | Tokens; the bars answer it | n/a |
| Phone card rows Nodes / Projects / Today (`AccountCard`, `:886`) | dl rows | expert only | Same as the columns | n/a |
| "When an account hits its limit" card: wait / fallback / ask + one-line explanation (`OnLimitCard`, `:1018`) | card | keep | The one decision about limits. It is the same control as Settings › General "When a usage limit is hit" | "wait" → "Wait for the reset", "fallback" → "Use the other provider", "ask" → "Ask me" |
| Header key `limits.on_limit` | mono | expert only | Raw key | n/a |
| Fallback `models.<mode>` / Wait "up to 6 h, then ask" dl (`:1047-1058`) | 2 rows | on demand | Detail of the choice | "Fallback: the other provider's model" |
| "Global setting; projects may override it…" (`:1060`) | note | expert only | Layering | n/a |
| Tokens per day · 14 days (`DailyTokens`, `:944`) | stacked bars | on demand | Usage has spend over time | n/a |

**Counts before → after:**
- 1280: buttons 20 → 14, links 9 → 4, words 196 → 75. Table columns 8 → 5.
- 390: buttons 20 → 14, links 9 → 4, words 204 → 77.

## 3. Settings › General (`/settings`, `pages/settings/GeneralSettings.tsx`, `SettingsGroups.tsx`)

**Main question:** what can I change about how my agents work, and what is it set to now?

**What VM-1758 (Basic settings v2, merged as `e7db5820` + `43bfcdf4`; it is the page shot here) already covers.** It
chooses *which* controls show: the work cycle, the model table, the limit policy, the daily budget, the run access
ladder, the verification and guard levels, the timezone, quiet hours and the notification table. Every other group is
left out. In expert Basic each group links to its full section, and presets and account priority are Advanced only
(`SettingsGroups.tsx:479-563`, `GeneralSettings.tsx:161-178`). The selection is fine, and **this report does not
propose more or fewer controls**.

**What remains is the chrome around each control.** The page is still 1,643 words: about 1,200 after the timezone
options are subtracted. Most of it is raw keys, provenance badges, group descriptions that name things not on the
page, and the full 7×2 model grid.

**Images:**
- Before: [1280](../shots/settings-simple-1280.webp), [390](../shots/settings-simple-390.png).
- Annotated: [1280](../shots/settings-annotated-1280.webp), [390](../shots/settings-annotated-390.png).
- Mockup: [1280](../shots/settings-mockup-1280.webp), [390](../shots/settings-mockup-390.webp).

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Section nav General · Security · Notifications · Secrets · Updates & backups · About (VM-1779 `simpleKeys`, `GlobalSettings.tsx:146`, `:252`) | nav | keep | n/a | n/a |
| "3 overrides" badge on General | count | expert only | Layering concept | n/a |
| Search settings | input | keep | Finds every key, including hidden ones | n/a |
| "The 7 settings most owners change. Expert mode shows every setting." (`SettingsGroups.tsx:406`) | line | keep | Explains the slim page | n/a |
| **Raw key under every label** (`workflow.mode`, `limits.on_limit`, `schedule.quiet_hours`…, `ui/SettingField.tsx:1843-1851`) | mono line per row | expert only | Config paths mean nothing to a non-expert. The label tooltip and search keep them | n/a |
| Provenance badge `DEFAULT` / `GLOBAL` (`ProvenanceBadge`, `SettingField.tsx:1668`, `:1878`) | per row | expert only | Where the value comes from | n/a |
| Risk pill `careful` (`:1872-1876`) | per row | expert only | Every Basic row is "careful". The pill says nothing | n/a |
| Risk pill `dangerous` (daily budget) | per row | keep | A real warning | "check first" |
| Reset / Undo per row | button | keep | Needed to back out | n/a |
| **Models and effort** card (`ModelTable.tsx:161`) | 7 rows × Claude/Codex, each a model select + effort select = 28 controls | keep Dev runs, Test runs, Controller. Research, Design, Merge and Chats are on demand ("More kinds of work") | Most owners change only what builds and what checks | "effort" → "thinking depth". "Dev runs" → "Building", "Test runs" → "Checking", "Merge runs" → "Merging" |
| Header key `models` (`:177`) | mono | expert only | Raw key | n/a |
| Model card description (`:180-183`) | 3 lines about provider columns and fallback | on demand (help icon) | The rule matters only with two providers | n/a |
| "from built-in" source label on task-type cells (`showSource`) | per cell | expert only | Provenance | n/a |
| "4 model rules adjust single runs…" + Model rules link (`:231-238`) | footer | expert only | Model rules are an expert feature | n/a |
| Effort option lists (`low … max`, `none … ultra`) | per select | keep, but explain the chosen value in plain words | n/a | "low = quick and cheap … max = deepest, slowest" |
| Work cycle group description "How work flows: direct or parallel, …, review and merge. Also: Prompt builder." | 3 lines | expert only | Names ten things Basic does not show | n/a |
| Cycle subgroup title + note "Lanes (optional…) … Cluster cap: 2 runs at once" (`GeneralSettings.tsx:159`, `ParallelismNote`) | 2 lines | expert only | Lanes and the cluster cap are expert concepts. VM-1779 hides lanes | n/a |
| Work cycle Direct / Parallel + their two lines | segmented | keep | A Basic control | "Work cycle" → "How work runs". Direct → "One step at a time", Parallel → "All at once" |
| VERIFICATION subgroup title + "The level sets how strictly … exceptions a layer sets" | title + 2 lines | expert only | Talks about hidden exception keys | n/a |
| Verification level Quick / Standard / Thorough + lines | segmented | keep | A Basic control | "How carefully work is checked". Drop "quality gate with e2e" → "all tests, including browser tests" |
| Limits group: description, "When a usage limit is hit" wait/fallback/ask, Daily budget | rows | keep | Basic controls | as on Accounts |
| Run access ladder (`RunAccessLadder.tsx:56`) | 5 steps, each with a "Needs the node setting … — 0 of 1 node have it" line | keep steps 1–2 and the step in use. Steps 3–5 (test machines, host, full access: owner only, node opt-in) are on demand ("More access levels") | Most installs stay on container or Docker | "Run access" → "What runs may use" |
| "Needs the node setting …" lines (`:145`) | per step | on demand (shown when the step is picked) | Prerequisites | n/a |
| "Details: runtime per mode, container user, memory limit…, host setup scripts" (`:169`) | expander | expert only | Expert runtime options | n/a |
| "Nodes decide too: … controllers cannot change them." (`:174`) | note | expert only | Rights note | n/a |
| Safety group description "Run access (one ladder…), network access, approvals, gates, runaway guards, … scans" | 2 lines | expert only | Names hidden things | n/a |
| Guard level normal / strict / loose | segmented | keep | A Basic control | "Guard level" → "Safety checks" |
| Schedule: description, TIMES OF DAY title, timezone, quiet hours, zone hints | rows | keep the rows and hints. Subgroup title expert only | A single subgroup needs no title | n/a |
| Notification table (`NotificationTableCard`, `NotificationsSettings.tsx:382`) | 11 events × channels | keep 6 rows (blocking/urgent, approval, question, run failed, account login invalid, morning digest). Agent decision, Milestone done, Node offline, System health and Approve from here are on demand ("More events") | Defaults suit most. "Approve from here" stays reachable with its warning | "Inbox · agent decision" → "An agent made an assumption" |
| Web push approval warning (`:366`) | yellow box | keep | Security | n/a |
| "A channel is on where a row ticks it…" (`:579`) | 3 lines | expert only | How the table works | n/a |
| Trusted networks card (`GeneralSettings.tsx:182-193`) | `VIBEM_TRUSTED_CIDRS`, `X-Forwarded-For` | expert only | Environment variables, nothing to change here | n/a |
| "Every change is versioned — see Activity and History & undo" (`:195-205`) | line | expert only | Both targets are hidden in simple mode | n/a |
| Recent changes (`ui/ConfigChanges.tsx:223`, `GlobalSettings.tsx:207`) | list with raw keys, "not set in this layer → Built-in", Revert | on demand | Change log. Keep a "Recent changes" link | n/a |

**Counts before → after:**
- 1280: buttons 53 → 38, links 7 → 0, words 1643 → 910.
- 390: buttons 47 → 32, links 7 → 0, words 1674 → 926.
- Without the ~420 timezone option names, the words drop from ~1,220 to ~490.

## 4. Project settings › General (`/projects/shop/settings`, `pages/settings/ProjectSettings.tsx`)

**Main question:** what is set differently for this project, and what can I change?

The groups below the project cards are the same `SettingsGroups` as on Settings › General, with the project layer. So
the Settings rules above apply unchanged, with two exceptions: the "overridden here" / "inherited from platform →" line
stays, because it is the project-level answer (`SettingField.tsx:1853-1866`); and "Trusted networks" and "Every change
is versioned" are not on this page.

**Images:**
- Before: [1280](../shots/project-settings-simple-1280.webp), [390](../shots/project-settings-simple-390.png).
- Annotated: [1280](../shots/project-settings-annotated-1280.webp), [390](../shots/project-settings-annotated-390.png).
- Mockup: [1280](../shots/project-settings-mockup-1280.webp), [390](../shots/project-settings-mockup-390.webp).

| Element | Today | Decision | Reason | Plain wording |
|---|---|---|---|---|
| Section nav General · Repos & Git · Secrets · Danger zone (`:99`) and the override count "1" | nav | keep the nav. The count is expert only | n/a | n/a |
| Project card: Name, Status, Created (`:340-353`) | facts | keep | Identity | n/a |
| Slug · key prefix `shop · SHO` (`:343-345`) | mono | expert only | The URL slug is internal, and the task keys show the prefix | n/a |
| Overridden here `integrations.roles.repo_host = Built-in` (`:362-381`) | raw key = value links | expert only. Simple shows "1 setting differs from the platform" with a link that jumps to it | Raw config paths | "Set for this project" |
| Memory from data (`MemoryStatsCard.tsx:148`, `:384`) | peak memory, request/limit | expert only | Container sizing | n/a |
| Save as template (`templates/Templates.tsx:359-379`) | card + button | on demand (project menu / a "More" line) | An occasional action | n/a |
| Export (`projects/ProjectArchive.tsx:92-140`) | 6-line description + 16 part checkboxes + button | on demand: one "Export…" button that opens the parts in a dialog | 16 checkboxes on the main settings page | n/a |
| Cycle live line "No cycle yet: the first dev start opens cycle 1." (`CycleLiveLine`) + Lanes note | 2 lines | expert only | Cycles and lanes are expert concepts | n/a |
| Model table, work cycle, verification, limits, run access, guard level, schedule, notifications | as Settings › General | as Settings › General | Same component | as above |
| Recent changes (`:146`, `:226`) | raw keys + Revert | on demand | as above | n/a |

**Counts before → after:**
- 1280: buttons 56 → 40, links 12 → 5, words 1832 → 970.
- 390: buttons 52 → 36, links 7 → 0, words 1803 → 924.

---

## Proposed task(s)

### Task 1: Usage and AI accounts show limits and spend only in simple mode

**Files:**
- `packages/web/src/pages/UsagePage.tsx`
- `pages/usage/AccountsSection.tsx`, `NodesSection.tsx`, `SpendSection.tsx`, `EfficiencySection.tsx`
- `pages/AccountsPage.tsx`
- `ui/csv.tsx` (a simple-mode guard)
- The integrations tab strip
- `e2e/screens-shell.spec.ts` (the "nodes, accounts and usage" sweep), or a new `e2e/screens-usage.spec.ts`

**Acceptance criteria:**
1. In simple mode, Usage shows:
   - the period and the project filter;
   - the Cost, Runs and Tasks done figures;
   - the cost chart without the account split;
   - the Accounts limits card (bars, reset times, run-out forecast);
   - Breakdown by project with runs and cost only;
   - Most expensive tasks;
   - one "Details" fold holding Tokens, Wasted spend, Cost per finished task and Per day.

   These are hidden in simple mode:
   - Nodes, Average run and Cache reads;
   - Most expensive runs, Where the money goes and Top runs by cost;
   - Run ends;
   - the Breakdown Models/Accounts/Tasks tabs and the CSV buttons.
2. In simple mode, the AI accounts page has:
   - no Logins per node switch, pool line, "from provider", "tok via VibeMachine", Nodes / Projects / Today
     columns or rows, `limits.on_limit` key, layering note or Tokens per day chart (the last two are on demand);
   - Refresh limits and Test in a per-account menu;
   - a "login invalid on N machines" state when a node login is invalid, because the Nodes column is gone.
3. The Registry, Trackers, Deploy and MCP integration tabs are hidden in simple mode and still open by URL.
4. Expert mode is unchanged: the same sections, columns and buttons as today at 1280 and 390.
5. An e2e `test.step` in `e2e/screens-shell.spec.ts` (or `screens-usage.spec.ts`) checks both pages in simple and
   expert mode at 1280 and 390: the listed sections are absent or present, and a screenshot is taken.
6. Vitest component tests cover:
   - `UsagePage` / `AccountsPage` with `useSimple()` mocked true and false (which sections and columns render);
   - the "login invalid on N machines" state derivation.

### Task 2: Settings and Project settings › General: plain rows in simple mode (complements VM-1758)

VM-1758 chose the controls. This task trims what surrounds them.

**Files:**
- `packages/web/src/ui/SettingField.tsx` (key line, provenance badge, `careful` pill)
- `pages/settings/SettingsGroups.tsx` (group descriptions, subgroup titles and notes)
- `pages/settings/ModelTable.tsx` (rows on demand, description, `models` key, rules footer, "from built-in")
- `pages/settings/RunAccessLadder.tsx` (steps 3–5 on demand, Details and the nodes note)
- `pages/settings/NotificationsSettings.tsx` (5 rows on demand, the how-it-works note)
- `pages/settings/GeneralSettings.tsx` (Trusted networks, the versioned line)
- `ui/ConfigChanges.tsx` (Recent changes collapsed)
- `pages/settings/ProjectSettings.tsx` (slug, overridden list → a count line, Memory from data, Save as template and
  Export folded)
- `e2e/screens-settings.spec.ts`

**Acceptance criteria:**
1. In simple mode, no setting row shows its raw key, its `DEFAULT`/`GLOBAL` badge or a `careful` pill. These stay:
   - `dangerous`;
   - "overridden here" / "inherited from platform";
   - Reset and Undo;
   - search by key.
2. The model table in simple mode shows Dev, Test and Controller rows. Research, Design, Merge and Chats sit behind
   "More kinds of work" and open on their own when one of them is set at this layer. It has no `models` key, no
   "from built-in" labels and no model-rules footer, and "effort" reads "thinking depth".
3. In simple mode, these are hidden:
   - group descriptions that name hidden settings (Work cycle, Safety);
   - single-row subgroup titles (Cycle, Verification, Times of day);
   - the lanes / cluster-cap / cycle notes;
   - the ladder's "Details…" and "Nodes decide too";
   - the notification "A channel is on…" note;
   - Trusted networks;
   - the "Every change is versioned" line.

   Run access steps 3–5 and five notification rows are on demand. The step or row in use always shows.
4. Project settings › General in simple mode:
   - shows Name, Status and Created;
   - replaces the slug and the raw override list with "N settings set for this project" (a link);
   - hides Memory from data;
   - folds Save as template and Export into one "More" line (Export opens its parts in a dialog);
   - collapses Recent changes on both pages.
5. Expert mode is unchanged: Basic and Advanced views show every element they show today at 1280 and 390.
6. An e2e `test.step` in `e2e/screens-settings.spec.ts` checks Settings › General and Project settings › General in
   simple and expert mode at 1280 and 390 (no raw key text in simple, keys present in expert), with screenshots.
7. Vitest component tests cover:
   - `SettingField` (key, badge and pill hidden when simple);
   - `ModelTable` (on-demand rows; a row set at this layer stays open);
   - `RunAccessLadder` (the current step stays visible when it is 3–5);
   - `NotificationTableCard` (a ticked on-demand row stays visible).

## Possible duplicates (`vibem search`)

- "simple mode usage page":
  - VM-1779 (done): introduced simple mode; navigation only.
  - VM-2180 (in progress): this research.
  - VM-2178 (done, research): notes the Usage Nodes section in simple mode but files no task for it.
- "usage nodes section": VM-133 (done, node info page; unrelated).
- "accounts page simple": VM-452 (done, limited state; unrelated). Related, but no duplicate: VM-2189 (API-key
  accounts show "not checked" instead of "ok"). It touches the same State cell as the "health ok" decision.
- "simple mode settings config key", "model table effort simple", "hide config key path": no task hits.
- VM-1758 (review, merged): Basic settings v2. It decides which controls show; the tasks above do not repeat it.
