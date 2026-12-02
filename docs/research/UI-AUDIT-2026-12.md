# UI audit, December 2026 (VM-350)

Status: in progress (run 01M8TA32, 2026-12-02). Earlier runs 01M8T5NM and 01M8T7ST filed the first 20 findings, but
their report and screenshots were lost when those runs stopped. This file rebuilds the report and adds the findings of
this run.

> Path: the task asks for `docs/design/UI-AUDIT-2026-12.md`. Research runs may only write under `docs/research/**`
> and `docs/proposals/**`, so the report lives here. A later dev run can move it next to `CLICK-QA.md` and
> `CONFORMANCE.md` if the owner wants it there.

> **Run guard (found by run 01M8TB1F, 2026-12-02 03:21Z)**: a research run may create at most **10 tasks**
> (`guard_exceeded: run guard tasks_created exceeded (limit 10)`); right after the 11th attempt the run's API token
> stops working (`unauthorized: invalid or expired API token`) and the run is effectively over. This is why runs
> 01M8T5NM, 01M8T7ST and 01M8TA32 each ended after ~10 tasks. Each run of this audit must therefore file at most 10
> tasks (group cosmetics more, attach evidence to existing tasks) and commit before the 10th. Unfiled findings of
> run 01M8TB1F are in `docs/research/ui-audit-2026-12/pending/` (`tasks-*.json` = ready-to-file items for
> `file.py`, items without `key` are not filed; `findings-*.json` = raw reviewer findings; screenshot paths under
> `/tmp` and `/var/tmp` are gone with the run — reshoot with `shoot.mjs`).

## Method

- Tree at `6b537cb1` (main + VM-290), `pnpm build`, seeded with `scripts/seed-ui.mjs` into a throwaway data dir, master
  on test port 3113 (role `master`, scheduler off), the same setup as `e2e/global-setup.ts`.
- A Playwright pass (Chromium headless shell 1255, the run container's) over every nav screen, project tab, settings
  section and run page of the seed (the 61 screens of `e2e/screens.spec.ts` plus board List view, the remaining
  settings sections, project settings sections, Workbench sub-tabs, Runbooks, other projects' tabs and all 15 seeded
  runs) at 1280 × 800 and 390 × 844 (touch), light and dark, locale en-GB. For each page it saves a full-page
  screenshot and records: console errors and page errors, HTTP responses ≥ 400, horizontal page overflow, text cut
  by `overflow: hidden` without an ellipsis, ellipsised text, overlapping controls and text past the viewport edge.
- Screenshots: `/var/tmp/VibeMachine-shots/audit/<theme>-<d|p>/<screen>.png` (not in git); the ones that show a
  finding are attached to its task (`vibem artifact ls --task <KEY>`).
- Expected behaviour is cited from `docs/DESIGN.md` (which wins over the mockups) and `docs/design/mockups/project/`.

## Findings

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

## Pending findings (verified, not yet filed)

Run 01M8TB1F lost its API token at the run guard before it could file these (34 items). Each is a ready task in
`docs/research/ui-audit-2026-12/pending/tasks-<group>.json` (title, type, priority, milestone, labels, description
with screen, viewports, what is wrong, expected with DESIGN.md/mockup reference, likely cause, acceptance with e2e at
1280/390). File with `python3 docs/research/ui-audit-2026-12/file.py <file>` (writes the key back; at most 10 tasks per
run), reshoot the screenshots with `shoot.mjs` (screen names are in each description) and attach them with
`vibem artifact add … --task <KEY>`. `pending/evidence-existing.json` lists more evidence for open tasks (VM-249,
VM-282, VM-352, VM-353, VM-358, VM-365, VM-369, VM-386).

| # | Group | Finding | Kind | Milestone |
|---|---|---|---|---|
| P1 | B | New task: submitting without a title shows the error at the bottom only; the Title field is not marked or focused | bug P3 | M5 |
| P2 | B | Board (phone and lanes projects): lanes panel fills the first screen, + Task on its own row, no empty state in Lanes, keyboard-only hints on touch | cosmetics P2 | M5 |
| P3 | B | Project header: "Running: dev run running" and rename/pin icons far from a wrapped long name | cosmetics P3 | M5 |
| P4 | B | Milestones and dialogs: progress bars do not line up, two different Cancel button styles | cosmetics P3 | M5 |
| P5 | D | Chats: opening a long chat scrolls the chat list and the chat title out of view, and transcript text shows through a gap above the sticky status bar | bug P2 | M5 |
| P6 | D | Containers: says 'No containers … on any node right now' while the project's dev run is running and its only node is unreachable | bug P2 | M5 |
| P7 | D | Repos: the workspace repo card offers a Remove (trash) button that the master always refuses | bug P2 | M5 |
| P8 | D | Phone: the composer hint says 'Enter sends' although on touch devices Enter inserts a new line | bug P2 | M5 |
| P9 | D | Workbench Terminal/Browser: 'Open' is enabled with no ready node, then fails with protocol jargon | bug P2 | M5 |
| P10 | D | Global controller without a session logs a failed request (404 GET /api/v1/controller) on every visit | bug P3 | M5 |
| P11 | D | Slash menu: the reason a command is unavailable is cut off by the description ellipsis (only a hover title, nothing on phones) | bug P3 | M5 |
| P12 | D | Workshop: green "active" pill beside "dormant", Chat tab without the mockup's right column and Terminal tab | cosmetics P3 | M5 |
| P13 | D | Controller, chats and Workbench: composer before the first message, New chat dialog field styles, repo URLs broken mid-word, code viewer header | cosmetics P3 | M5 |
| P14 | E | Settings: every setting label is a fake button (pointer, hover underline, aria-expanded, tooltip 'where the value comes from') that does nothing | bug P2 | M5 |
| P15 | E | MCP per-mode matrix and Skills 'Enabled for' leave out the research mode, so mcp.research / skills.research cannot be seen or edited there | bug P2 | M5 |
| P16 | E | Phone: the MCP matrix's 'chat' column is fully outside the card in a sideways-scrolling table with no cue | bug P2 | M5 |
| P17 | E | Project Settings: MCP context ~0 for unchecked servers, danger-zone hint squeezed on phone, grey vs white inputs, default-blue checkbox, "Advanced · Advanced", wrapping pills, silent invalid secret name, delete dialog wording, weak danger card, unknown ?setting=, cut search placeholder | cosmetics P3 | M5 |
| P18 | F | Usage 'Succeeded' counts chat/controller sessions that were stopped as failed runs (Shop 0 %, KPI 44 %) | bug P2 | M8 |
| P19 | F | Add node › Manual join command uses the browser's origin (127.0.0.1 behind an SSH tunnel) with no warning | bug P2 | M7 |
| P20 | F | 'Claude subscription — Log in here (recommended)' offers Start with no ready node, then fails with 409 | bug P3 | M5 |
| P21 | F | Add account method choices are <button role="listitem">: not exposed as buttons | bug P3 | M5 |
| P22 | F | Nodes and node page: meter lengths, System card layout and TB sizes, phone header/tiles, raw ISO time in self-test, three names for one state, Add node dialog text, GPU name in device dialog | cosmetics P3 | M7 |
| P23 | F | Jobs: light log panel in the light theme, phone cards without time/attempts/actions, uppercase table headers | cosmetics P3 | M8 |
| P24 | F | Usage: most expensive runs not in columns and indistinguishable, project select width | cosmetics P3 | M8 |
| P25 | F | Accounts: limit cells wrap into ragged lines, vault secret name cut, phone row number above the name | cosmetics P3 | M5 |
| P26 | G | Diagnostics shows 'Node connection ok — pi5-master is ready' and '0 failing' while the node is unreachable and an urgent 'Node connection (pi5-master): failing' health item is open | bug P2 | M8 |
| P27 | G | Phone: a long API token or secret name pushes Rename/Revoke (Replace/Delete) off the card — the row overflows instead of truncating | bug P2 | M5 |
| P28 | G | Phone, Danger zone with a switch on: the remaining-time text 'on · 1 h 0 min left' is drawn over the config key 'controllers.allow_approvals' | bug P2 | M5 |
| P29 | G | Phone: the sticky Save bar floats ~80 px above the tab bar and covers the end of the page even at the bottom of the scroll | bug P2 | M5 |
| P30 | G | Git providers: 'builtin' shows 5 projects although there are 4 — the hidden global-controller project is counted | bug P3 | M5 |
| P31 | G | An unknown settings section URL silently renders General while the URL keeps the bogus section | bug P3 | M5 |
| P32 | G | Settings › Security: Danger banner not a solid red bar, danger hint squeezed on phone, this-device session not first | cosmetics P3 | M5 |
| P33 | G | Settings content: stale "(All keys)" link, "(M9)" jargon, raw ISO dates in Diagnostics, registry error three times, registry token row, Packages raw enum pill | cosmetics P3 | M8 |
| P34 | G | Settings layout: mixed link colours, two primary buttons per view, MCP drawer inputs, MCP intro grammar, Advanced key column, model-policy select, Related keys not links, prompt preview edges, phone section nav, skills inner scroller | cosmetics P3 | M5 |

## Coverage

Run 01M8TA32 (group A, filed): Dashboard, Inbox (list, detail, phone), Activity, Memory, Search, History & undo,
Command palette, Projects, Transcript rendering — 1280/390, light/dark.

Run 01M8TB1F (tree `b43be973` + merge of 01M8TA32; `shoot.mjs` over a seeded master and an empty master, 150 seeded
screens × light/dark × 1280/390 plus 75 empty-master screens × 4, 27 screens at 1920 dark; six reviewer passes with
their own Playwright scripts for drawers, dialogs, menus and edge data on throwaway copies of the seed):

| Group | Screens | State |
|---|---|---|
| B | Board Kanban / Lanes / List (shop, sync-music, long Cyrillic name, workshop), task drawer, New task, filters, Board popover, Milestones (+ `?m=`), New milestone | reviewed; VM-395..397 filed, 4 items pending |
| C | Runs list (4 projects), every run kind × status × tab, Stop / Take over / Limits / Kill dialogs, Run now menu, artifacts compare | reviewed; VM-389..394 filed |
| D | Project and Global controller, Chats, Workshop home/chat, Workbench Files/Browser/Terminal, Runbooks, Containers, Repos | see pending/ |
| E | Project Settings (General, MCP, Skills, Prompts, Packages, Registry, Secrets, Danger zone), Automations + Schedules + Environments | see pending/ |
| F | Nodes, node page (6 tabs), Accounts (+ logins), Jobs, Usage (3 views), 1920 | see pending/ |
| G | Global Settings (18 sections incl. Registry, Diagnostics, Updates, All keys), More, Not found, empty first-run states, 1920 | see pending/ |
| Lead | Login (wrong password, light/dark, 1280/390): fine; 1920 px pass of the main screens | VM-386 filed |

## Not covered

- Live updates over time (WS events fading in, reorder under the cursor), PWA install/push (M6 owner acceptance),
  real terminals/browser panes with a running workspace (the seed has no live container), the setup wizard on a
  fresh install (only reachable before the owner password is set), drag and drop on the board, provisioning session
  pages with a real probe.
- 1440 px was not shot separately (1280 and 1920 bracket it); 1920 only in dark.
- Findings of groups D–G and four of group B could not be filed by run 01M8TB1F (run guard, see above): they are in
  `pending/` for the next run.
