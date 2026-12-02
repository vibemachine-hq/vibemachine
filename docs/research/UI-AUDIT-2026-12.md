# UI audit, December 2026 (VM-350)

Status: audit complete. **50 findings are filed as tasks** (VM-352..VM-408). Another **26 deduplicated findings** are
ready to file as one `vibem task bulk` file for the controller (see "Batch" below). Runs 01M8T5NM, 01M8T7ST, 01M8TA32,
01M8TB1F and 01M8TDH4 (2026-12-02) did the work. The last run merged the two parallel branches of the runs before it,
re-verified every finding it filed on tree `cd9b4059` and wrote this report.

> Path: the task asks for `docs/design/UI-AUDIT-2026-12.md`. Research runs may only write under `docs/research/**`
> and `docs/proposals/**`, so the report lives here (assumption recorded on VM-350). A dev run can move it next to
> `CLICK-QA.md` and `CONFORMANCE.md`.

> **Run guard.** The config gives research runs `guards.run.research.tasks_created = 10` and `inbox_items = 5`
> (controllers: 500 / 50). The 11th `vibem task add` fails with `guard_exceeded` and revokes the run's API token, and
> after that no handoff, artifact or summary can be written. This audit had about 75 findings, so each run filed 10 and
> the rest went into git. A run that is asked to file many tasks needs a higher guard, or it should hand a bulk file
> to the controller, as this run did.

## Method

- Trees `6b537cb1` (run 01M8TA32) and `b43be973` (run 01M8TB1F), re-check on `cd9b4059` (run 01M8TDH4); `pnpm build`, seeded with `scripts/seed-ui.mjs` into a throwaway data dir, master
  on test port 3113 (role `master`, scheduler off), the same setup as `e2e/global-setup.ts`.
- A Playwright pass (Chromium headless shell 1255, the run container's) over every nav screen, project tab, settings
  section and run page of the seed (the 61 screens of `e2e/screens.spec.ts` plus board List view, the remaining
  settings sections, project settings sections, Workbench sub-tabs, Runbooks, other projects' tabs and all 15 seeded
  runs) at 1280 × 800 and 390 × 844 (touch), light and dark, locale en-GB. For each page it saves a full-page
  screenshot and records: console errors and page errors, HTTP responses ≥ 400, horizontal page overflow, text cut
  by `overflow: hidden` without an ellipsis, ellipsised text, overlapping controls and text past the viewport edge.
- A second throwaway master with an empty data dir (no node, no account, no runs, one blank project) on port 3112,
  with the same pass over 33 screens, covered the empty states.
- Seven reviewer agents, one per screen group, compared every screenshot (light/dark × 1280/390) with DESIGN.md and
  CONFORMANCE.md. They also drove the interactive states on the live seeded master, with every non-GET request
  blocked: drawers, dialogs (opened, then Cancel/Esc), menus, the palette, filters, hover readouts, a Settings edit
  that was then discarded, and not-found URLs. They also took 1440 × 900 and 1920 × 1080 shots of the wide pages.
  Each finding was then checked against the source (`file:line` in the task) and against the open tasks.
- Screenshots: `/var/tmp/VibeMachine-shots/audit*/` (not in git); the ones that show a finding are attached to its
  task (`vibem artifact ls --task <KEY>`), or for unfiled findings committed under `ui-audit-2026-12/`.
- Expected behaviour is cited from `docs/DESIGN.md` (which wins over the mockups) and `docs/design/CONFORMANCE.md`. The
  exported mockups in `docs/design/mockups/project/*.dc.html` are uncompiled templates: opened in a browser they show
  `{{r.name}}` placeholders, so they served only as markup reference.
- Run 01M8TDH4 re-verified every finding it filed with `ui-audit-2026-12/verify.mjs` (one check per finding: it
  measures the DOM, e.g. button bounds, scroll offsets, `aria-checked`, hint text and what Enter does, and takes
  1280/390 light/dark screenshots). It used a fresh seeded master on :3113 and an empty master on :3112 (one blank
  project, no node) built from this tree. Interactions that change data (a long API token, a danger switch, a staged
  Settings edit) were done only on these throwaway masters.

## Findings filed as tasks

| # | Screen | Finding | Kind | Task |
|---|---|---|---|---|
| 1 | Activity / Inbox / Dashboard | 'Node is offline' health item resolved by a stale self-test while the node is still down | bug P1 | VM-352 |
| 2 | Project tabs (all) | last tab hard-cut at 1280 px, active tab scrolled out of view | bug P2 | VM-353 |
| 3 | Board · Kanban | task key wraps, source tag cut when the card has a lane badge | bug P2 | VM-354 |
| 4 | Settings · General / Project General | quiet-hours inputs too narrow ('11:00 PI') | bug P2 | VM-355 |
| 5 | Settings · Tools | filter chips run under 'Check for updates' | bug P2 | VM-356 |
| 6 | Controller / Chats (phone) | red 'node offline' pill clipped | bug P2 | VM-357 |
| 7 | Nodes | '4/1 run slots' counts the controller session | bug P2 | VM-358 |
| 8 | Search | Markdown bold highlighted like a match | bug P2 | VM-359 |
| 9 | Settings · Notifications | 8 settings shown twice with different labels | bug P2 | VM-360 |
| 10 | Settings · All keys | two account-order editors that disagree | bug P2 | VM-361 |
| 11 | Accounts / Dashboard / Automations / Add node | 12 h AM/PM times while the rest is 24 h | bug P2 | VM-365 |
| 12 | Usage | Tokens tile sub line does not add up to the total | bug P2 | VM-366 |
| 13 | Phone, many screens | touch targets under 44 px | bug P2 | VM-367 |
| 14 | Transcript | owner chat messages styled as steer events | bug P2 | VM-368 |
| 15 | Run Log / runs list / Diagnostics | raw Markdown backticks in fix hints | bug P2 | VM-369 |
| 16 | Skills preview | nested lists and soft breaks rendered wrong | bug P3 | VM-370 |
| 17 | Run page | empty Log/Transcript/Artifacts texts ignore the run status | bug P2 | VM-371 |
| 18 | Run page | read-only banner names a missing Take over button, grey not blue | bug P2 | VM-372 |
| 19 | Run · Live | disconnected node shows 'CPU 0%' | bug P3 | VM-373 |
| 20 | Run page | `?tab=live` of an ended run highlights no tab | bug P3 | VM-374 |
| 21 | Inbox detail (phone) | "Tap an option to answer right away" on items without options | bug P2 | VM-376 |
| 22 | Dashboard | `limited` account pill yellow (red elsewhere, DESIGN §2) | bug P2 | VM-377 |
| 23 | Memory / Search | run summary title "refreshed (refreshed (by owner))" | bug P3 | VM-378 |
| 24 | Search | phone titles truncated, orange inbox pill, raw Markdown snippets | cosmetics P3 | VM-379 |
| 25 | History & undo | mid-word breaks, literal `\n`, uppercased titles, prose in mono | cosmetics P3 | VM-380 |
| 26 | Activity | config rows without History/undo link | bug P3 | VM-381 |
| 27 | Command palette | orange action icons, dialog actions hinted `page` | cosmetics P3 | VM-382 |
| 28 | Dashboard | meter label wraps, `16 %` vs `43%`, phone run meta wraps | cosmetics P3 | VM-383 |
| 29 | Projects | short name truncated by its pills, cramped columns | cosmetics P3 | VM-384 |
| 30 | Transcript | usage line without separators | cosmetics P3 | VM-385 |
| 31 | Shell, 1920 px | content width differs per page (Activity/Global controller full width, rest 1240 px) | cosmetics P3 | VM-386 |
| 32 | run-dev-running (Live tab) | Run › Live: 'Take over' disappears; it cannot be reached from the Live tab | bug P2 | VM-389 |
| 33 | shop-runs (failed row expanded) / run-controller-failed | 'Why it failed' says only 'No system log for this run.' when the run's failure reason is known | bug P2 | VM-390 |
| 34 | long-runs / run-dev-failed | A run that failed before its agent started reads 'queued 4 min ago' (list) and 'queued 5 min ago' (run meta) | bug P3 | VM-391 |
| 35 | run-test-running (default + Live) | Run past its time limit: time bar says '107 / 60 min · ends 02:20' with the end time already in the past | bug P3 | VM-392 |
| 36 | Run page | Run page: cosmetics — Details numbers in Inter, zero stats over empty transcript, chat/controller runs dead end, Stop dialog without Cancel, compare panes unmarked, no lane badge | cosmetics P3 | VM-393 |
| 37 | Runs tab of a workshop | Runs tab: workshop empty state names the scheduler and Run now | cosmetics P3 | VM-394 |
| 38 | board-lanes | Lanes view drops blocked, waiting, verified and backlog tasks; with the 'Blocked / waiting' chip on, the swimlane grid is empty | bug P2 | VM-395 |
| 39 | board | Kanban with the Cancelled column or the Classic column set scrolls sideways: the 5th+ columns are cut off at the board's right edge | bug P2 | VM-396 |
| 40 | board | Kanban and List cards do not show that a run is working on the task (no run/live marker or meta line) | bug P2 | VM-397 |
| 41 | Run page / Chats | opening a live run or a long chat scrolls the run header, Stop/Take over (or the chat title) out of view | bug P2 | VM-399 |
| 42 | Runs list / run page | a `lost` run looks like a neutral end (grey pill, no 'Why it failed', no Diagnose) | bug P2 | VM-400 |
| 43 | Workbench / Accounts | 'Open terminal', 'Open browser', Claude 'Log in here' › Start enabled with no ready node | bug P2 | VM-401 |
| 44 | Chats | unknown chat id renders a live chat with a working composer | bug P2 | VM-402 |
| 45 | Every composer (phone) | hint says 'Enter sends' although Enter inserts a new line on touch | bug P2 | VM-403 |
| 46 | Settings · MCP / Skills | research mode missing from the MCP × mode matrix and Skills; phone chat column off-screen | bug P2 | VM-404 |
| 47 | Settings (grouped sections) | every setting label is a fake button that does nothing | bug P2 | VM-405 |
| 48 | Settings · All keys | nullable switches show off while the effective value is on | bug P2 | VM-406 |
| 49 | Settings (phone) | Save bar 79 px above the tab bar; long token/secret names push actions off the card; danger time over the key | bug P2 | VM-407 |
| 50 | Add node › Manual | join command uses the browser's loopback origin | bug P2 | VM-408 |

Each task has the screen and URL, viewport/theme, what is wrong, what is expected (cited from DESIGN.md / the
mockups), the likely cause (`file:line`) and e2e acceptance at 1280/390. Screenshots: `vibem artifact ls --task <KEY>`.

More evidence added to open tasks instead of new ones (run 01M8TDH4):

| Task | Added |
|---|---|
| VM-352 | Diagnostics shows the stale self-test ("Node connection ok") while the node is unreachable (screenshots) |
| VM-353 | the same scroll-into-view bug on the phone Settings section strip |
| VM-363 | node Settings "Cordon / Drain above" with no such buttons; task key "VM-199" in help text (still present after VM-362) |
| VM-379 | Search "Files" chip without a count |
| VM-390, VM-397 | screenshots |
| VM-393 | four more run-page items ("No task linked" on test/controller runs, side-card titles without tooltip, tab count style, "0 / 0" tokens of a run that never started) |

## Batch: findings ready to file (controller)

**Filed** by the project controller on 2026-12-02 as VM-409..VM-434 (B1 = VM-409 … B26 = VM-434; the Task column
below names each key, checked by title in test run 01M8TYQV). The rest of this section is kept for the record.

These 26 were verified by the earlier runs (code `file:line` and screenshots). They are deduplicated against each
other and against the open tasks, and grouped as VM-350 asks: bugs one each, cosmetics one task per screen with a
checklist. `ui-audit-2026-12/build-batch.py` builds them from the two earlier runs' notes
(`UI-AUDIT-2026-12-pending.md`, `ui-audit-2026-12/pending/tasks-*.json`):

- `ui-audit-2026-12/pending/bulk-batch.json`: `vibem task bulk -f docs/research/ui-audit-2026-12/pending/bulk-batch.json`
  creates all 26 as backlog tasks with milestone, labels, priority and acceptance. Validated against
  `TaskBulkRequest`.
- `ui-audit-2026-12/pending/tasks-batch.json` + `python3 docs/research/ui-audit-2026-12/file.py <it>` (run from the
  repo root): files them one by one and attaches the screenshots committed under `ui-audit-2026-12/` and
  `ui-audit-2026-12/batch/` (B6 and B11 have none: a console error and a menu on a live chat). Use one of the two, not
  both.

| # | Finding | Kind | Task |
|---|---|---|---|
| B1 | Dashboard on a fresh instance: empty Nodes/Accounts cards offer no action; Live runs text contradicts 'Scheduler is off' | bug P2 · M5 | VM-409 |
| B2 | Usage KPIs disagree: 'Succeeded' counts stopped chat/controller sessions as failed runs, and the two tiles count 'ended runs' differently | bug P2 · M8 | VM-410 |
| B3 | Repos: the workspace repo card offers a Remove (trash) button that the master always refuses | bug P2 · M5 | VM-411 |
| B4 | Containers: 'No containers … on any node right now' while the project's run is active and its only node is unreachable (and with no node at all) | bug P3 · M5 | VM-412 |
| B5 | Not-found states are inconsistent: node, task and run 404s, an unknown settings section or ?setting= key | bug P3 · M5 | VM-413 |
| B6 | Global controller without a session logs a failed request (404 GET /api/v1/controller) on every visit | bug P3 · M5 | VM-414 |
| B7 | First self-test of a fresh install is labelled '(upgrade)'; '1 warnings'; outbox lag '— 0 events behind'; raw ISO times in Diagnostics | bug P3 · M8 | VM-415 |
| B8 | Project header on an empty project blames the scheduler and offers Run now although nothing can start | bug P3 · M5 | VM-416 |
| B9 | Automations execution log: the failure reason is truncated with no tooltip ('…answe' hides 'answered 502') | bug P3 · M5 | VM-417 |
| B10 | New task: submitting without a title shows the error at the bottom only; the Title field is not marked or focused | bug P3 · M5 | VM-418 |
| B11 | Slash menu: the reason a command is unavailable is cut off by the description ellipsis (only a hover title, nothing on phones) | bug P3 · M5 | VM-419 |
| B12 | Add account method choices are <button role="listitem">: not exposed as buttons | bug P3 · M5 | VM-420 |
| B13 | Git providers: 'builtin' shows 5 projects although there are 4 — the hidden global-controller project is counted | bug P3 · M5 | VM-421 |
| B14 | Settings: small bugs — Tools 'Check for updates' disabled without a reason, Skills list a 300 px inner scroller on phones, MCP drawer disabled selects look editable and the drawer is not a dialog | bug P3 · M5 | VM-422 |
| B15 | Project header: cosmetics (every project tab) | cosmetics P3 · M5 | VM-423 |
| B16 | Board and Milestones: cosmetics (toolbar, Lanes panel on phones, List, drawer, milestone cards, dialog buttons) | cosmetics P3 · M5 | VM-424 |
| B17 | Controller, Chats, workshop chat and Workbench files/repos: cosmetics | cosmetics P3 · M5 | VM-425 |
| B18 | Automations tab (rules, schedules, environments): cosmetics | cosmetics P3 · M5 | VM-426 |
| B19 | Project Settings: cosmetics (MCP context, danger zone, setting rows, secrets, delete dialog, search placeholder) | cosmetics P3 · M5 | VM-427 |
| B20 | Memory: cosmetics (orange decision tag, phone chip row) | cosmetics P3 · M5 | VM-428 |
| B21 | Workshop Runbooks: cards stretch to the tallest, schedule policy shown for on-demand runbooks | cosmetics P3 · M5 | VM-429 |
| B22 | Global Settings sections: cosmetics (All keys, Automations, Skills, Notifications, Diagnostics, Packages, Prompt builder, MCP, Preview DNS, General, Git, Security, Registry, Tools) | cosmetics P3 · M5 | VM-430 |
| B23 | Nodes, node page and Add node dialog: cosmetics | cosmetics P3 · M7 | VM-431 |
| B24 | Jobs: cosmetics (light log panel, phone cards, table headers, progress text) | cosmetics P3 · M8 | VM-432 |
| B25 | Usage and Accounts: cosmetics (expensive runs columns, chart labels, mono ids, project select, limit cells, secret names) | cosmetics P3 · M8 | VM-433 |
| B26 | UI audit follow-up: states the VM-350 audit could not cover (live node, Workbench files, setup wizard, PWA, long lists, 1440 px) | research P3 · M5 | VM-434 |

Automated checks over all 264 seeded and 132 empty page loads found **no console errors** except two expected 404s
(unknown project; the global controller before its first session, which is B6). They also found **no horizontal page
scroll at 390 px** and no text hard-cut outside screen-reader-only spans. The findings above come from the visual
review and the interactive passes.

Known issues seen again (no new task): VM-249, VM-330, VM-352, VM-353, VM-354, VM-355, VM-356, VM-357, VM-358, VM-359,
VM-360, VM-365, VM-366, VM-367, VM-368, VM-369, VM-370, VM-371, VM-372, VM-373, VM-374, VM-334, VM-262, VM-210.

## Coverage

| Area | Screens | 1280 / 390 · light / dark | 1440 / 1920 | Interactive | Empty / error |
|---|---|---|---|---|---|
| Dashboard | `/` | yes | yes | — | yes |
| Inbox | `/inbox`, archive, item detail of every kind | yes | — | yes | yes |
| Activity | `/activity`, type chips | yes | — | yes | yes |
| Projects | `/projects`, New menu/dialog | yes | — | yes | yes |
| Project · Controller | shop, sync-music, long name; slash menu | yes | — | yes | yes |
| Project · Board | Kanban, Lanes, List (3 projects); drawer, ⋮ menu, Board settings, Run now ▾, phone switcher | yes | 1920 | yes | yes |
| Project · Milestones | shop, sync-music (seed has no milestones) | yes | — | link only | yes |
| Project · Runs + run page | 4 lists, 15 runs (all modes/statuses), tabs Transcript/Log/Artifacts/Details/Live, Stop dialog | yes | — | yes | yes |
| Project · Chats | list, New chat dialog, unknown id | yes | — | yes | yes |
| Project · Workbench | Files, Browser, Terminal | yes | — | partly | yes |
| Project · Containers, Memory, Repos | incl. Add repo dialog, memory item | yes | — | yes | yes |
| Project · Automations (+ Schedules, Environments) | rule/schedule/environment dialogs | yes | — | yes | yes |
| Project · Runbooks | shop, workshop | yes | — | — | yes |
| Project · Settings | General, MCP, Skills, Prompts, Packages, Registry, Secrets, Danger zone; 3 projects | yes | — | yes | yes |
| Global controller | `/controller` | yes | — | — | yes |
| Nodes, node page | list, Add node dialog, node Settings sub-tabs | yes | yes | yes | yes |
| Accounts | pool, Add account dialog, Logins per node | yes | yes | yes | yes |
| Jobs | list, drawer (running, failed) | yes | yes | yes | yes |
| Usage | 5 variants, chart hover | yes | yes | yes | yes |
| Search | 6 queries | yes | — | — | yes |
| History | config, project, task | yes | — | yes | yes |
| Settings (global) | all 17 sections + All keys, save bar | yes | yes | yes | partly |
| More, Not found | `/more`, unknown route/project/node/task/run/section | yes | — | — | yes |

Run 01M8TB1F added a 1920 px dark pass of 27 screens and interactive passes on its own throwaway masters: drawers,
dialogs, menus, long names, a danger switch on, staged Settings edits and 404 URLs. Run 01M8TDH4 re-checked the 10
findings it filed (see Method).

## Not covered

- **Workbench Files tree and file viewer.** No seeded project has a repo, so only the empty "No repositories" state
  was seen.
- **Live states that need a node.** The seeded node turns `unreachable` about a minute after the start (no node agent),
  so running runs became `lost` mid-audit. The Live tab, Take over, the Terminal and the Browser streams could only be
  checked with a route-mocked copy of a running run, or not at all.
- **Custom/override skills.** The seed has none (milestone cards were checked on run 01M8TB1F's own throwaway data).
- **Login, the first-run setup wizard and the PWA/notification permission flows.** These were not part of this pass.
- **Very long lists** (hundreds of tasks, runs or inbox items) and very long free-text values in every field. Only the
  seed's long Cyrillic names were covered.
- 1440 px only for the wide pages (Dashboard, board, Nodes, Accounts, Jobs, Usage, Settings); 1920 mostly in dark.

These gaps are batch item B26, a follow-up research task.
