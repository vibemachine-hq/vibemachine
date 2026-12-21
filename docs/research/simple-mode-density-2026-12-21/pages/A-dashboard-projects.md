# A — Dashboard, Projects, New menu, Workshop overview, More (simple mode)

Part of VM-2180. Before material: `../shots/<page>-simple-<w>.webp`, `../text/`, `../metrics-simple.json`. I compared the
expert shots and text with the simple ones. The page content is the same in both modes. The only differences are
timestamps and the "Interface mode set to …" activity event.
Mockup rules: `../mockups/<page>.json`, shown by `node mockup.mjs <page>`. In the annotated shots, red marks expert
only and amber marks on demand. In the mockup shots, both are hidden.

Decisions:

- **keep:** a non-expert needs it for the page's main question.
- **on demand:** behind a "Details" toggle, an expand or a hover, or shown only when it matters.
- **expert only:** hidden in simple mode.

Counts are buttons / links / words inside `main`, before → after. "Before" comes from `metrics-simple.json`. "After"
comes from the mockup script.

Note on the seed: the seeded master is shared with the other analysts. Their mode switches add
`preferences.changed` rows to Recent activity, so the dashboard's activity rows differ between shots. The sidebar in
some mockup shots shows the expert navigation, because the server-side preference was briefly set to expert. That
does not affect the page content judged here.

---

## 1. Dashboard (`/`)

**Main question:** *Is everything working, and does anything need me right now?*

| Before | Annotated | Mockup |
| --- | --- | --- |
| [1280](../shots/dashboard-simple-1280.webp) · [390](../shots/dashboard-simple-390.webp) | [1280](../shots/dashboard-annotated-1280.webp) · [390](../shots/dashboard-annotated-390.webp) | [1280](../shots/dashboard-mockup-1280.webp) · [390](../shots/dashboard-mockup-390.webp) |

Counts:

| Width | Buttons | Links | Words |
| --- | --- | --- | --- |
| 1280 | 2 → 2 | 42 → 30 | 506 → 310 |
| 390 | 2 → 2 | 46 → 30 | 513 → 306 |

| Element | Today | Decision | Reason | Plain wording |
| --- | --- | --- | --- | --- |
| "Scheduler is off" banner (Shell) | `Scheduler is off — runs start only manually (Run now).` + Turn on | keep | Explains why nothing moves; one action | "Automatic work is off — agents start only when you press Run now." |
| KPI Runs | `0` · `running · no node ready · 3 away · 1 session` | keep (tile), reword sub-line | "away" and "session" are internal | "0 working · no machine online · 3 waiting for an offline machine"; drop the session count |
| KPI Needs you | `6` · `3 urgent` | keep | The page's main question | — |
| KPI Tasks done today | `0` · `since midnight` | keep | Progress at a glance | — |
| KPI Tokens today / phone `1.9M tok` | `1.9M` · `$9.00` | expert only | The token count is an expert measure; the Accounts card says how much of the limit is left | If kept: "Spent today: $9.00" |
| Status strip (health causes) | one line per open cause | keep | It answers "is everything working" | — |
| First-run checklist: done steps | 4 done rows with hints (`Signed in as the owner.` …) | on demand | `4 of 5 done` says it; only the open step needs room | — |
| First-run checklist: open step + Open the run | `Ready check and first run · running…` | keep | The next thing to do | — |
| Needs you card | 3 items with Got it | keep | Main question | `global` → "whole system" |
| Live runs: project name, task title, time, progress bar | `Sync Music` · `SM-1 Playlist sync…` · `32 min` | keep | What is being worked on, and for how long | — |
| Live runs: mode pill | `dev` / `test` / `controller` | keep, reword | Tells building from testing | dev → "building", test → "testing", controller → "assistant" |
| Live runs: run id | `run heagzm3x` (already hidden at 390) | expert only | Raw id; the card opens the run (VM-2156) | — |
| Live runs: meta row | node · account · model · `50k tok` · commits | expert only | Infrastructure detail; the run page has it | — |
| Live runs: "node unreachable" note | red line per run | keep | It explains a problem, but group it: four identical lines say one thing | "The machine pi5-master is offline — these runs stop if it does not come back." (once, above the list) |
| Live runs: last tool line | `Bash · 1 min ago` (live runs only) | expert only | Agent internals | — |
| Recent activity: event type chip | `preferences.changed`, `inbox.created` … | expert only | Event names are code; the sentence says it | — |
| Recent activity: system events | `probe.session`, `config.changed`, `node.status`, `integration.health`, `doctor.completed`, `auth.*`, `preferences.*` rows | expert only | Noise for the main question; health causes already sit in the status strip | — |
| Recent activity: actor | `system` / `owner` / `admin:local` | expert only | Mono actor ids | — |
| Recent activity: open → / milestone → links | links | keep | Entity links stay (VM-2156) | — |
| Nodes card: name + state + main problem | `pi5-master` `unreachable` `Offline — no heartbeat` | keep (when there is a problem) | The status strip names it too. Show the card only when a node has a problem, or when there is no node yet (Add node) | Node → "machine"; "no heartbeat" → "not responding" |
| Nodes card: run/session count | `3 runs · 1 session` | expert only | The Runs tile has the total | — |
| Nodes card: CPU / RAM / Temp meters, last seen | 3 meters | expert only | Machine telemetry; the Nodes page is expert-only navigation already | — |
| Nodes card `all` link | → `/nodes` | expert only | Its target is hidden from the simple navigation (`navFor`) | — |
| Accounts card: name, %, bar, `limited until 16:36` | — | keep | "Will my AI account last?" | Title "Accounts · 5 h window" → "AI accounts · usage limit" |
| Accounts card: provider slug | `claude` / `codex` | expert only | Slug next to the name | — |
| Accounts card: `5 h` label + `878k tok · $4.18` | window row value | expert only | Token figures; the bar shows the share | — |
| Accounts card: `5 h lasts until the reset (17:26)` | pace line | keep | Plain answer to "will it last" | "Enough until the limit resets at 17:26" |
| Accounts card: `weekly lasts until ~Tue…` | second pace line | on demand | Matters only near the weekly limit | — |

Source refs:

- `packages/web/src/pages/DashboardPage.tsx`:
  - :269 is the phone glance line.
  - :300–364 are the KPI tiles; Tokens today is at :361.
  - :369 is the health strip.
  - :376 is `FirstRunChecklist`.
  - :391 is the Recent activity card.
  - :500 is `RunCard`, with the mode pill at :552 and the run id at :554.
  - :585–616 is the meta row, and :643 is the last-tool line.
  - :774 is `NodesCard`, with the runs text at :805 and the meters at :809.
  - :858 is `AccountsCard`, with the provider at :905, the `5 h` row at :913–921 and the pace at :926.
- `packages/web/src/pages/FirstRunChecklist.tsx:61-90` holds the steps.
- `packages/web/src/pages/ActivityPage.tsx`: :389 is `ActivityRow`, :425 is the type pill and :451 is the actor.

## 2. Projects (`/projects`)

**Main question:** *Which of my projects is moving, and which one is stuck?*

| Before | Annotated | Mockup |
| --- | --- | --- |
| [1280](../shots/projects-simple-1280.webp) · [390](../shots/projects-simple-390.webp) | [1280](../shots/projects-annotated-1280.webp) · [390](../shots/projects-annotated-390.webp) | [1280](../shots/projects-mockup-1280.webp) · [390](../shots/projects-mockup-390.webp) |

Counts:

| Width | Buttons | Links | Words |
| --- | --- | --- | --- |
| 1280 | 11 → 7 | 4 → 4 | 120 → 78 |
| 390 | 11 → 7 | 4 → 4 | 120 → 72 |

| Element | Today | Decision | Reason | Plain wording |
| --- | --- | --- | --- | --- |
| Summary line | `4 projects · 4 active · 0 paused` | keep | One-line answer | — |
| New button | `+ New ▾` | keep | Main action | — |
| Filter chips All / Active | with counts | keep | — | — |
| Filter chips with 0 (Paused, Done, Archived, Trash) | 4 empty chips | on demand | Show a chip once it has a project; Trash also stays reachable from the row/⋯ menu | — |
| Sort select | `Sort Priority/Name/Newest` | on demand | Few projects; priority itself is not shown in simple mode | Default to "Newest" or "Name" in simple mode |
| Column headers | 6 columns | keep 4 (Project, Status, Current task, Last run) | — | — |
| Key prefix · priority | `SM · P0` | expert only | Internal key and prio | — |
| Kind pill | `workshop` | keep | Says it is chat-first | — |
| Dormant pill | `dormant` | keep, reword | — | "asleep" |
| Status pill + ⋯ menu | `active` | keep | — | — |
| Current task: key | `SM-1` (plain text here, not a link) | expert only | The title says it; the row opens the project | — |
| Current task: title | — | keep | What it is doing | — |
| Milestone column | `no milestone` in every row | expert only when no project has one; keep it when one exists | Empty column | — |
| Last run: mode pill | `design` / `chat` / `dev` | expert only | Internal mode names | — |
| Last run: status + time | `succeeded · 3 h ago` | keep | "Did the last attempt work?" | — |
| Today column | `406k` / `406k tok today` | expert only | Tokens | — |

Source refs (`packages/web/src/pages/ProjectsPage.tsx`):

- :155–163 is the summary and New.
- :164–183 are the chips and Sort.
- :203–213 is the header row.
- :351–353 is key · priority.
- :361–363 is the task key.
- :371–373 is the milestone.
- :374–385 is the last run, with `ModePill` at :377.
- :387–390 is tokens today.
- `KindPill`/`DormantPill` are in `pages/workshop/WorkshopSummary.tsx:61`.

Implementation note: the 6-column grid template (:204, :333) must drop to 4 columns in simple mode. Hiding cells
alone shifts the remaining cells into the wrong columns. The mockup shows the result.

## 3. New menu (`/projects` › New)

**Main question:** *What kind of project do I want to start?*

| Before | Annotated | Mockup |
| --- | --- | --- |
| [1280](../shots/new-project-simple-1280.webp) · [390](../shots/new-project-simple-390.webp) | [1280](../shots/new-project-annotated-1280.webp) · [390](../shots/new-project-annotated-390.webp) | [1280](../shots/new-project-mockup-1280.webp) · [390](../shots/new-project-mockup-390.webp) |

Counts, which include the list below the menu:

| Width | Buttons | Links | Words |
| --- | --- | --- | --- |
| 1280 | 14 → 9 | 4 → 4 | 150 → 89 |
| 390 | 14 → 9 | 4 → 4 | 150 → 83 |

| Element | Today | Decision | Reason | Plain wording |
| --- | --- | --- | --- | --- |
| Product | `repos, backlog, autonomous loop` | keep, reword | Jargon | "Software project — agents plan, build and test it" |
| Workshop | `chat-first, ad-hoc or rare work` | keep, reword | Jargon | "Chat workspace — ask an agent for one-off jobs" |
| Import an archive | `a project exported from a master` | on demand | Moving between installs is rare; "master" is internal | "Restore an exported project…" under a "More options" line |
| CLI hint | `Import a folder as a workshop: vibem project import-folder <folder>` | expert only | A command line in a click menu | — |
| List below | as on Projects | as on Projects | — | — |

Source refs: `packages/web/src/pages/ProjectsPage.tsx:241` (`NewMenu`), :282–288 (items and CLI hint).

## 4. Workshop overview (`/projects/tcl-tv-cleanup`, Chat tab)

**Main question:** *What happened last time, and how do I ask for the next thing?*

| Before | Annotated | Mockup |
| --- | --- | --- |
| [1280](../shots/workshop-simple-1280.webp) · [390](../shots/workshop-simple-390.webp) | [1280](../shots/workshop-annotated-1280.webp) · [390](../shots/workshop-annotated-390.webp) | [1280](../shots/workshop-mockup-1280.webp) · [390](../shots/workshop-mockup-390.webp) |

Counts:

| Width | Buttons | Links | Words |
| --- | --- | --- | --- |
| 1280 | 15 → 10 | 10 → 9 | 232 → 133 |
| 390 | 11 → 7 | 4 → 3 | 208 → 122 |

| Element | Today | Decision | Reason | Plain wording |
| --- | --- | --- | --- | --- |
| Title, rename, pin | — | keep | — | — |
| `dormant` pill | gray pill | keep, reword | — | "asleep" (tooltip: "wakes on your next message") |
| `workshop` pill | teal pill (its own row at 390) | keep at 1280; at 390 put it into the header line | — | — |
| Meta line | `tcl-tv-cleanup · 1 repo · wakes on your next message` | expert only (slug, repo count); move "wakes on your next message" into the pill tooltip | Slug | — |
| Promote to product… | header button (in the ⋮ menu at 390) | on demand (⋯ menu) | One-way, rare | "Turn into a software project…" |
| Where we left off strip + More / All summaries | — | keep | Main question | — |
| Message box, Options…, Send | — | keep | Main action | — |
| `Wakes the workshop · files auto-committed after each turn` | hint under the box | on demand (tooltip on Send) | "auto-committed" is git wording | "Your files are saved after every reply" |
| Chats card + New chat | — | keep | — | — |
| Runbooks: name, Run now, schedule text | — | keep | Plain, actionable | "Runbooks" → "Routines" (glossary) |
| Runbooks: `ask first | auto` switch | per runbook | on demand (Manage) | A setting, not status | "Ask me first / Run by itself" |
| Runbooks: `last run never` | per runbook | on demand | Show only once a runbook ran | — |
| Attached repos: path + `read-only` | `tools/uad` | keep | What the agent can read | "Attached repos" → "Attached code" |
| Attached repos: remote URL | `github.com/…` | expert only | — | — |
| Attached repos: branch + fetch | `main · fetched when a chat starts` | expert only | Git detail | — |
| Memory · chat summaries card | newest 3 summaries | on demand | The newest one repeats the "Where we left off" strip word for word; the strip links All summaries | — |
| Tabs Files / Runbooks / Memory / Terminal / Settings / More | — | nav (out of scope) | VM-1779 decides tabs | — |

Source refs:

- `packages/web/src/pages/ProjectPage.tsx`:
  - :715–725 is the state pill.
  - :726–741 is the meta line (slug, prio, repos, "wakes on your next message").
  - :1092 is `PromoteButton`.
- `packages/web/src/pages/workshop/WorkshopSide.tsx`:
  - :72 is the Runbooks section.
  - :112 is `SideRunbook`, with last run at :143–144.
  - :150 is `ReposSection`, with the remote at ~:202.
  - :215 is `RepoFetchLine`.
  - :241 is `SummariesSection`.
- `packages/web/src/pages/workshop/RunbooksPage.tsx:339-353` is the ask-first/auto switch.
- `packages/web/src/pages/chats/ChatsPage.tsx:403` is the hint under the box.
- `packages/web/src/pages/workshop/WorkshopSummary.tsx:61` is `DormantPill`.

## 5. More (`/more`, phone)

**Main question:** *Where are the pages that are not in the tab bar?*

| Before | Mockup (no rule) |
| --- | --- |
| [1280](../shots/more-simple-1280.webp) · [390](../shots/more-simple-390.webp) | [1280](../shots/more-mockup-1280.webp) · [390](../shots/more-mockup-390.webp) |

Counts are unchanged: 3 buttons, 3 links and 10 words at both widths. Expert mode has 3 buttons, 8 links and 20 words.

The simple page already shows only Usage, Settings, About, Expert mode, theme and Sign out. VM-1779 slimmed it
(`packages/web/src/pages/Pages.tsx:152-199`, `navFor`). `mockups/more.json` is empty, so nothing is hidden.

| Element | Today | Decision | Reason | Plain wording |
| --- | --- | --- | --- | --- |
| Usage, Settings | links | keep | — | — |
| About | link | keep | — | — |
| Expert mode `off` | toggle row | keep | The way back to everything | Consider "Show advanced features · off" |
| System theme, Sign out | — | keep | — | — |

---

## Proposed task

**Title:** Simple mode: slim the Dashboard, Projects list, New menu and workshop overview (keep, on demand, expert only per VM-2180 A)

**Files:**

- `packages/web/src/pages/DashboardPage.tsx`
- `packages/web/src/pages/FirstRunChecklist.tsx`
- `packages/web/src/pages/ActivityPage.tsx`: `ActivityFeed`/`ActivityRow` get a `simple` filter for system event
  domains.
- `packages/web/src/pages/ProjectsPage.tsx`
- `packages/web/src/pages/ProjectPage.tsx`: the header meta line and `PromoteButton`.
- `packages/web/src/pages/workshop/WorkshopSide.tsx`
- `packages/web/src/pages/workshop/WorkshopSummary.tsx`
- `packages/web/src/pages/chats/ChatsPage.tsx`
- `packages/web/src/ui/uiMode.ts`: `useSimple()` exists already.
- Tests: `e2e/screens-shell.spec.ts`, `e2e/screens-project.spec.ts`, `packages/web/src/pages/*.test.tsx`.

**Acceptance criteria:**

1. **Expert mode is unchanged.** Every element in the tables above renders in expert mode as today. The existing
   expert e2e and unit snapshots pass unchanged.
2. **Simple mode hides the "expert only" elements of the four pages.** On the Dashboard:
   - the Tokens tile and the phone token figure;
   - the run id, the meta row and the last tool on live-run cards;
   - event type chips, system-domain events and actors in Recent activity;
   - the node run count, the meters and the `all` link;
   - the provider slug and the tokens · cost row on accounts.

   On Projects: key · prio, the task key, the mode pill, the Today column, and the Milestone column when no project
   has a milestone. The grid then has 4 columns, aligned. In the New menu: the CLI hint. On the workshop overview: the
   slug/repo meta line, and the repo URL and branch/fetch line.
3. **"On demand" elements stay reachable in simple mode with one click or hover.** These are:
   - the done checklist steps (expand under "4 of 5 done");
   - the weekly pace;
   - zero-count filter chips (shown once non-zero);
   - Sort;
   - Import an archive;
   - Promote (⋯ menu);
   - the runbook ask-first/auto switch and last run (Manage);
   - the chat summaries card;
   - the auto-commit hint (Send tooltip).
4. **Simple mode uses the plain wording of the tables.** Examples: "asleep", "building/testing" mode pills, the
   Product/Workshop menu descriptions, the Runs KPI sub-line, "AI accounts · usage limit". Entity links stay
   (VM-2156).
5. **e2e coverage.** A step in `e2e/screens-shell.spec.ts` (Dashboard, Projects, New menu) and in
   `e2e/screens-project.spec.ts` (workshop overview) runs at 1280 and 390 px in both modes. It asserts that the hidden
   elements are absent in simple mode and present in expert mode, and it takes screenshots.
6. **Unit tests.** Vitest component tests cover the logic that decides visibility:
   - the activity filter for simple mode (system domains dropped);
   - the Projects column set (Milestone only when a milestone exists; 4 columns in simple mode);
   - zero-count chips;
   - the Nodes card shown in simple mode only with a problem or without nodes.

   They live in `DashboardPage.test.tsx`, `ProjectsPage.test.tsx` and `ActivityPage.test.tsx`.
7. **Word counts drop by about the measured amounts on the seed.** Expected words inside `main`:
   - Dashboard: under 330 (from about 510).
   - Projects: under 85 (from 120).
   - Workshop: under 140 (from 232).

## Possible duplicates

These `vibem search` queries returned no open task that covers these elements:

- "simple mode dashboard"
- "dashboard live runs card run id node account"
- "projects list milestone column tokens today"
- "workshop attached repos summaries"
- "activity feed system events simple"
- "first run checklist collapse done steps"

`vibem task ls --open` has no open Dashboard, Projects or workshop task other than VM-2180. Related hits:

| Task | Status | Relation |
| --- | --- | --- |
| VM-1779 | done | Simple mode navigation; this task extends it to page content |
| VM-712 | done | Workshop right column: runbooks, attached repos, chat summaries |
| VM-425 | done | Workshop cosmetics |
| VM-2180 | in progress | This research |

VM-1758 (Basic settings v2, in review) does not overlap with these pages.
